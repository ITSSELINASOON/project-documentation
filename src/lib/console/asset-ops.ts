/*
 * Transactional asset operations for the documentation console.
 *
 * Assets live in the repository itself, in `images/` folders next to pages
 * (or project-wide). Every mutation reads the directory fresh immediately
 * before writing and commits as one commit with an `expectedShas` entry for
 * every touched file. A failed directory listing is an error, never an empty
 * inventory: the UI only shows "no images" after a successful empty listing.
 */
import {
  GitHubClient,
  GitHubError,
  assertRepoPath,
  type CommitFile,
  type CommitResult,
} from '../editor/github.ts';
import {
  assetExtension,
  assetReferenceIndex,
  assetUncertainReferences,
  imageExtensionForMime,
  isAssetRepoPath,
  mimeForAssetExtension,
  resolveAssetFileName,
  validateImageFile,
  type UncertainAssetReference,
} from './assets.ts';
import { listContentPages, readRemotePages, type OpsConfig } from './page-ops.ts';
import { projectDirectory } from './page-paths.ts';

export interface AssetEntry {
  path: string;
  name: string;
  directory: string;
  sha: string;
  size?: number;
}

export interface AssetInventory {
  assets: AssetEntry[];
  /** Every `images/` directory found under the scope, whether or not it has files. */
  directories: string[];
  /** Fresh text of every page under the content root, for reference checks. */
  pages: Array<{ path: string; text: string }>;
  /** Confirmed references: pages whose static reference resolves to the asset. */
  references: Map<string, string[]>;
  /** Pages with dynamic, absolute or unresolved syntax that may reference the asset. */
  uncertainReferences: Map<string, UncertainAssetReference[]>;
}

export interface UploadAssetInput {
  name: string;
  type: string;
  size: number;
  base64: string;
}

export interface UploadAssetsRequest {
  slug: string | null;
  files: readonly UploadAssetInput[];
  directory?: string;
}

export interface AssetMutationResult {
  commitSha: string;
  commitUrl: string;
  files: string[];
  deleted: string[];
}

function normalise(path: string): string {
  return path.replace(/\/+$/, '');
}

function validationError(message: string): GitHubError {
  return new GitHubError('validation', 0, message);
}

function conflictError(message: string): GitHubError {
  return new GitHubError('conflict', 409, message);
}

function displayPath(path: string, contentRoot: string): string {
  const prefix = normalise(contentRoot) + '/';
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function scopeRoot(config: OpsConfig, slug: string | null): string {
  return slug ? projectDirectory(config.contentRoot, slug) : normalise(config.contentRoot);
}

/**
 * Fresh inventory of image assets in one project (or the whole content root
 * when `slug` is null), together with every page under the content root so
 * references from any project block deletion.
 *
 * Failures propagate: callers must not catch a failed listing and present it
 * as an empty library.
 */
export async function collectAssetInventory(
  client: GitHubClient,
  config: OpsConfig,
  slug: string | null
): Promise<AssetInventory> {
  const root = scopeRoot(config, slug);
  const directories: string[] = [];
  const assets: AssetEntry[] = [];

  const visit = async (dir: string, depth: number): Promise<void> => {
    const entries = await client.listDir(dir);
    for (const entry of entries) {
      if (entry.type !== 'dir') continue;
      if (entry.name === 'images') {
        directories.push(entry.path);
        const files = await client.listDir(entry.path);
        for (const file of files) {
          if (file.type !== 'file' || !isAssetRepoPath(file.path)) continue;
          assets.push({
            path: file.path,
            name: file.name,
            directory: entry.path,
            sha: file.sha,
            ...(typeof file.size === 'number' ? { size: file.size } : {}),
          });
        }
      } else if (depth > 0) {
        await visit(entry.path, depth - 1);
      }
    }
  };
  await visit(root, 5);

  const entries = await listContentPages(client, config.contentRoot, 6);
  const pages = (await readRemotePages(client, entries)).map((page) => ({ path: page.path, text: page.text }));
  const references = assetReferenceIndex(pages);
  assets.sort((a, b) => a.path.localeCompare(b.path));
  directories.sort((a, b) => a.localeCompare(b));
  const uncertainReferences = assetUncertainReferences(
    pages,
    assets.map((asset) => asset.path)
  );
  return { assets, directories: [...new Set(directories)], pages, references, uncertainReferences };
}

/** Directory where asset-manager uploads go by default: a project-shared images/ folder. */
export function sharedAssetDirectory(contentRoot: string, slug: string | null): string {
  return scopeRoot({ contentRoot, siteBase: '' }, slug) + '/images';
}

function validateTargetDirectory(config: OpsConfig, slug: string | null, requested?: string): string {
  const root = scopeRoot(config, slug);
  const directory = normalise((requested ?? '').trim() || root + '/images');
  if (!directory.startsWith(root + '/')) {
    throw validationError('Images must be uploaded inside ' + displayPath(root, config.contentRoot) + '/.');
  }
  try {
    assertRepoPath(directory + '/image.png');
  } catch (err) {
    throw validationError(err instanceof Error ? err.message : 'That images folder is not a valid repository path.');
  }
  if (!directory.endsWith('/images')) {
    throw validationError('Uploaded images must be stored in a folder named images/.');
  }
  return directory;
}

/**
 * Upload one or more validated images in a single commit.
 *
 * Names are chosen deterministically against a fresh listing: `name.ext`,
 * then `name-2.ext`, `name-3.ext`, and so on, including collisions between
 * files in the same batch. Every new file is guarded with `expectedShas: null`.
 */
export async function uploadAssets(
  client: GitHubClient,
  config: OpsConfig,
  request: UploadAssetsRequest,
  options: { message?: string } = {}
): Promise<AssetMutationResult & { uploaded: string[] }> {
  if (!request.files.length) throw validationError('Choose at least one image to upload.');
  for (const file of request.files) {
    const error = validateImageFile(file);
    if (error) throw validationError((file.name ? file.name + ': ' : '') + error);
    if (typeof file.base64 !== 'string' || !file.base64.trim()) {
      throw validationError('The image data for ' + (file.name || 'upload') + ' is empty.');
    }
  }
  const directory = validateTargetDirectory(config, request.slug, request.directory);
  const headSha = await client.resolveHead();
  const existing = await client.listDir(directory);
  const used = new Set<string>();
  for (const entry of existing) if (entry.type === 'file') used.add(entry.name.toLowerCase());

  const files: CommitFile[] = [];
  const uploaded: string[] = [];
  const expectedShas: Record<string, string | null> = {};
  for (const file of request.files) {
    const mime = file.type.toLowerCase();
    const resolved = resolveAssetFileName(used, file.name || 'image', mime);
    used.add(resolved.name.toLowerCase());
    const path = directory + '/' + resolved.name;
    files.push({ path, content: { base64: file.base64.replace(/\s+/g, '') }, encoding: 'base64' });
    expectedShas[path] = null;
    uploaded.push(path);
  }

  const label = displayPath(directory, config.contentRoot);
  const message =
    options.message?.trim() ||
    (uploaded.length === 1
      ? 'docs: upload ' + uploaded[0].slice(uploaded[0].lastIndexOf('/') + 1) + ' to ' + label
      : 'docs: upload ' + uploaded.length + ' images to ' + label);
  const result = await client.commitFiles({ message, files, expectedShas, expectedHeadSha: headSha });
  return {
    commitSha: result.commitSha,
    commitUrl: result.commitUrl,
    files: result.files,
    deleted: result.deleted,
    uploaded,
  };
}

export interface ReplaceAssetRequest {
  path: string;
  /** Original filename; used only for validation messages. */
  name: string;
  type: string;
  size: number;
  base64: string;
}

/**
 * Replace one existing image in place (same repository path) in one commit.
 * The replacement must have the same image format as the file extension so
 * Markdown sources keep working, and the fresh blob SHA guards the write.
 */
export async function replaceAsset(
  client: GitHubClient,
  config: OpsConfig,
  request: ReplaceAssetRequest,
  options: { message?: string } = {}
): Promise<AssetMutationResult> {
  if (!isAssetRepoPath(request.path)) {
    throw validationError('Only files inside an images/ folder can be replaced here.');
  }
  const error = validateImageFile(request);
  if (error) throw validationError(error);
  const mime = request.type.toLowerCase();
  if (!imageExtensionForMime(mime)) throw validationError('Use a PNG, JPEG, WebP, GIF or AVIF image.');
  const extension = assetExtension(request.path);
  const expectedMime = extension ? mimeForAssetExtension(extension) : '';
  if (!expectedMime || expectedMime !== mime) {
    throw validationError(
      'Choose a ' +
        (extension || 'supported') +
        ' image to replace ' +
        request.path.slice(request.path.lastIndexOf('/') + 1) +
        '.'
    );
  }

  const headSha = await client.resolveHead();
  const directory = request.path.slice(0, request.path.lastIndexOf('/'));
  const entries = await client.listDir(directory);
  const existing = entries.find((entry) => entry.type === 'file' && entry.path === request.path);
  if (!existing) {
    throw conflictError(request.path + ' no longer exists on GitHub. Reload the asset library and try again.');
  }

  const result = await client.commitFiles({
    message: options.message?.trim() || 'docs: replace image ' + displayPath(request.path, config.contentRoot),
    files: [{ path: request.path, content: { base64: request.base64.replace(/\s+/g, '') }, encoding: 'base64' }],
    expectedShas: { [request.path]: existing.sha },
    expectedHeadSha: headSha,
  });
  return {
    commitSha: result.commitSha,
    commitUrl: result.commitUrl,
    files: result.files,
    deleted: result.deleted,
  };
}

/**
 * Delete one image in one commit. Fresh pages are scanned first: if any page
 * (including a raw MDX/HTML block) still references the image, deletion is
 * blocked with the list of pages. The fresh directory listing supplies the
 * expected SHA so a concurrent replacement conflicts instead of being lost.
 */
export async function deleteAsset(
  client: GitHubClient,
  config: OpsConfig,
  path: string,
  options: { message?: string } = {}
): Promise<AssetMutationResult> {
  if (!isAssetRepoPath(path)) {
    throw validationError('Only files inside an images/ folder can be deleted here.');
  }
  const headSha = await client.resolveHead();
  const directory = path.slice(0, path.lastIndexOf('/'));
  const entries = await client.listDir(directory);
  const existing = entries.find((entry) => entry.type === 'file' && entry.path === path);
  if (!existing) {
    throw conflictError(path + ' no longer exists on GitHub. Reload the asset library and try again.');
  }

  const pageEntries = await listContentPages(client, config.contentRoot, 6);
  const pages = await readRemotePages(client, pageEntries);
  const referencedBy = assetReferenceIndex(pages).get(path) ?? [];
  if (referencedBy.length) {
    throw validationError(
      'Cannot delete ' +
        displayPath(path, config.contentRoot) +
        ': it is still referenced by ' +
        pageNames(referencedBy, config.contentRoot) +
        '. Remove those references first.'
    );
  }
  const uncertainBy = assetUncertainReferences(pages, [path]).get(path) ?? [];
  if (uncertainBy.length) {
    const shown = uncertainBy
      .slice(0, 4)
      .map((entry) => displayPath(entry.pagePath, config.contentRoot) + ' (' + entry.reason + ')');
    const extra = uncertainBy.length - shown.length;
    throw validationError(
      'Cannot delete ' +
        displayPath(path, config.contentRoot) +
        ': usage is uncertain — ' +
        shown.join('; ') +
        (extra > 0 ? ' and ' + extra + ' more' : '') +
        '. Remove or simplify that reference first.'
    );
  }

  const result = await client.commitFiles({
    message: options.message?.trim() || 'docs: delete image ' + displayPath(path, config.contentRoot),
    deletions: [path],
    expectedShas: { [path]: existing.sha },
    expectedHeadSha: headSha,
  });
  return {
    commitSha: result.commitSha,
    commitUrl: result.commitUrl,
    files: result.files,
    deleted: result.deleted,
  };
}

function pageNames(paths: readonly string[], contentRoot: string): string {
  const shown = paths.slice(0, 4).map((path) => displayPath(path, contentRoot));
  const extra = paths.length - shown.length;
  return shown.join(', ') + (extra > 0 ? ' and ' + extra + ' more' : '');
}
