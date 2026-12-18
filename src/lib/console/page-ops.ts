/*
 * Transactional page operations for the documentation console.
 *
 * Every function reads fresh GitHub state before planning a mutation, validates
 * the complete set of changes, and writes them as one commit with an
 * `expectedShas` entry for every touched path. Node tests drive these functions
 * against the in-memory fake GitHub API; the browser console only renders the
 * dialogs around them.
 */
import {
  GitHubClient,
  GitHubError,
  type CommitFile,
  type CommitRequest,
  type CommitResult,
} from '../editor/github.ts';
import { findPageCollision, normalizePageRelPath, projectDirectory, projectSlugFromContentPath, validateProjectSlug } from './page-paths.ts';
import { isAssetRepoPath } from './assets.ts';
import { planLinkRewrites, rewritePageForNewLocation, type LinkRewritePlan, type LinkRewriteSkip } from './link-rewrite.ts';

export interface OpsConfig {
  contentRoot: string;
  siteBase: string;
}

export interface RemotePageEntry {
  path: string;
  name: string;
  sha: string;
}

export interface RemotePageFile extends RemotePageEntry {
  text: string;
}

export interface PageMutationResult {
  commitSha: string;
  commitUrl: string;
  files: string[];
  deleted: string[];
  warnings: string[];
}

export interface DuplicateRequest {
  source: string;
  target: string;
}

export interface DuplicateResult extends PageMutationResult {
  duplicates: Array<{ source: string; target: string }>;
}

export interface MoveRequest {
  from: string;
  to: string;
}

export interface MovePreparation {
  moves: Array<{ from: string; to: string }>;
  /** Branch head read before the fresh page listing; the commit is pinned to it. */
  headSha: string;
  /** Fresh text of every page under the content root at preparation time. */
  pages: RemotePageFile[];
  /** Fresh pages keyed by repository path (used for expected SHAs). */
  remoteByPath: Map<string, RemotePageFile>;
  linkPlan: LinkRewritePlan;
  warnings: string[];
  contentRoot: string;
  siteBase: string;
}

export interface MoveCommitPlan {
  request: CommitRequest;
  moves: Array<{ from: string; to: string }>;
  rewrittenPages: number;
  inboundPages: number;
  inboundLinks: number;
  selfLinks: number;
  skipped: LinkRewriteSkip[];
  warnings: string[];
}

export interface MoveResult extends PageMutationResult {
  moves: Array<{ from: string; to: string }>;
  rewrittenPages: number;
  inboundPages: number;
  inboundLinks: number;
  selfLinks: number;
  skipped: LinkRewriteSkip[];
}

function validationError(message: string): GitHubError {
  return new GitHubError('validation', 0, message);
}

function conflictError(message: string): GitHubError {
  return new GitHubError('conflict', 409, message);
}

function normaliseSlashes(path: string): string {
  return path.replace(/\/+$/, '');
}

async function mapLimit<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

/** All `.md` / `.mdx` files under a repository directory, recursively. */
export async function listPagesUnder(client: GitHubClient, dir: string, maxDepth = 6): Promise<RemotePageEntry[]> {
  const found: RemotePageEntry[] = [];
  const visit = async (path: string, depth: number): Promise<void> => {
    const entries = await client.listDir(path);
    const children: string[] = [];
    for (const entry of entries) {
      if (entry.type === 'dir') {
        if (depth > 0) children.push(entry.path);
      } else if (/\.mdx?$/i.test(entry.name)) {
        found.push({ path: entry.path, name: entry.name, sha: entry.sha });
      }
    }
    for (const child of children) await visit(child, depth - 1);
  };
  await visit(normaliseSlashes(dir), maxDepth);
  found.sort((a, b) => a.path.localeCompare(b.path));
  return found;
}

/** Every page under the configured content root. */
export async function listContentPages(
  client: GitHubClient,
  contentRoot: string,
  maxDepth = 6
): Promise<RemotePageEntry[]> {
  return listPagesUnder(client, contentRoot, maxDepth);
}

/** Read the fresh text and SHA for each listed page. */
export async function readRemotePages(
  client: GitHubClient,
  entries: readonly RemotePageEntry[]
): Promise<RemotePageFile[]> {
  return mapLimit(entries, 6, async (entry) => {
    const file = await client.readText(entry.path);
    if (!file) {
      throw conflictError(entry.path + ' no longer exists on GitHub. Reload and try again.');
    }
    if (entry.sha && file.sha && entry.sha !== file.sha) {
      throw conflictError(entry.path + ' changed on GitHub while it was being read. Try again.');
    }
    return { path: entry.path, name: entry.name, sha: file.sha || entry.sha, text: file.text };
  });
}

function projectForPage(path: string, contentRoot: string): { slug: string; dir: string } {
  const slug = projectSlugFromContentPath(path, contentRoot);
  if (!slug) {
    throw validationError('Only pages inside a project folder can be moved or duplicated: ' + path);
  }
  return { slug, dir: projectDirectory(contentRoot, slug) };
}

/** Validate and normalise a destination path inside one project folder. */
function normaliseProjectTarget(contentRoot: string, projectSlug: string, target: string): string {
  const dir = projectDirectory(contentRoot, projectSlug) + '/';
  const raw = String(target ?? '').trim();
  if (!raw.startsWith(dir)) {
    throw validationError('The destination must stay inside the project folder ' + projectSlug + '/.');
  }
  if (raw.includes('\\')) {
    throw validationError('Use forward slashes in page paths.');
  }
  const result = normalizePageRelPath(raw.slice(dir.length));
  if (!result.ok) throw validationError(result.error);
  return dir + result.rel;
}

function ensureContentPagePath(contentRoot: string, path: string): void {
  const prefix = normaliseSlashes(contentRoot) + '/';
  if (!path.startsWith(prefix)) {
    throw validationError('Page path must live under ' + contentRoot + ': ' + path);
  }
  if (!/\.mdx?$/i.test(path)) {
    throw validationError('Only Markdown/MDX pages can be changed here: ' + path);
  }
}

function pageProjectMap(
  pages: readonly RemotePageFile[],
  contentRoot: string
): Map<string, RemotePageFile> {
  const map = new Map<string, RemotePageFile>();
  for (const page of pages) map.set(page.path, page);
  return map;
}

/**
 * Duplicate one or more pages into fresh destination paths in one commit.
 * Collisions are checked against the freshly listed remote tree, never just
 * the browser's local page list.
 */
export async function duplicatePages(
  client: GitHubClient,
  config: OpsConfig,
  requests: readonly DuplicateRequest[],
  options: { message?: string } = {}
): Promise<DuplicateResult> {
  if (!requests.length) throw validationError('Select at least one page to duplicate.');
  // Read the branch head before the fresh listing and pin the commit to it.
  const headSha = await client.resolveHead();
  const freshPages = await listContentPages(client, config.contentRoot);
  const freshByPath = new Map(freshPages.map((page) => [page.path, page]));
  const prepared: Array<{ source: string; target: string; text: string }> = [];
  const seenTargets = new Set<string>();
  const seenSources = new Set<string>();

  for (const request of requests) {
    ensureContentPagePath(config.contentRoot, request.source);
    if (!freshByPath.has(request.source)) {
      throw conflictError(request.source + ' no longer exists on GitHub. Reload and try again.');
    }
    if (seenSources.has(request.source)) {
      throw validationError('The same page was selected more than once: ' + request.source);
    }
    seenSources.add(request.source);
    const { slug } = projectForPage(request.source, config.contentRoot);
    const target = normaliseProjectTarget(config.contentRoot, slug, request.target);
    if (target === request.source) {
      throw validationError('Choose a different path for the copy.');
    }
    const lowerTarget = target.toLowerCase();
    if (seenTargets.has(lowerTarget)) {
      throw validationError('Two copies cannot use the same destination: ' + target);
    }
    seenTargets.add(lowerTarget);
    const collision = findPageCollision(freshPages, target, config.contentRoot);
    if (collision) throw validationError(collision);
    const file = await client.readText(request.source);
    if (!file) {
      throw conflictError(request.source + ' no longer exists on GitHub. Reload and try again.');
    }
    prepared.push({ source: request.source, target, text: file.text });
  }

  const allPagePaths = freshPages.map((page) => page.path);
  const files: CommitFile[] = [];
  const warnings: string[] = [];
  const expectedShas: Record<string, string | null> = {};
  const duplicates: Array<{ source: string; target: string }> = [];

  for (const item of prepared) {
    const rewrite = rewritePageForNewLocation(
      { path: item.source, text: item.text },
      item.target,
      allPagePaths,
      config.contentRoot,
      config.siteBase
    );
    warnings.push(...rewrite.warnings);
    files.push({ path: item.target, content: rewrite.text });
    expectedShas[item.target] = null;
    duplicates.push({ source: item.source, target: item.target });
  }

  const message =
    options.message?.trim() ||
    (duplicates.length === 1
      ? 'docs: duplicate ' + pageLabelForMessage(duplicates[0].source, config.contentRoot) + ' to ' + pageLabelForMessage(duplicates[0].target, config.contentRoot)
      : 'docs: duplicate ' + duplicates.length + ' pages');
  const result = await client.commitFiles({ message, files, expectedShas, expectedHeadSha: headSha });
  return {
    commitSha: result.commitSha,
    commitUrl: result.commitUrl,
    files: result.files,
    deleted: result.deleted,
    warnings,
    duplicates,
  };
}

function pageLabelForMessage(path: string, contentRoot: string): string {
  const prefix = normaliseSlashes(contentRoot) + '/';
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * Freshly fetch every page, validate a rename/move (or a bulk move) against the
 * remote tree, and prepare the link-rewrite plan. Nothing is written yet; the
 * UI uses this to ask for explicit confirmation before rewriting links.
 */
export async function prepareMove(
  client: GitHubClient,
  config: OpsConfig,
  requests: readonly MoveRequest[]
): Promise<MovePreparation> {
  if (!requests.length) throw validationError('Select at least one page to move.');
  // Capture the head before any remote read. executeMove pins the commit to it,
  // so any upstream change during the link-rewrite confirmation (including a
  // new page with a link to the old path) conflicts instead of being missed.
  const headSha = await client.resolveHead();
  const freshEntries = await listContentPages(client, config.contentRoot);
  const freshByPath = new Map(freshEntries.map((entry) => [entry.path, entry]));

  const rawMoves: Array<{ from: string; to: string }> = [];
  const seenSources = new Set<string>();
  let projectSlug: string | null = null;

  for (const request of requests) {
    ensureContentPagePath(config.contentRoot, request.from);
    if (seenSources.has(request.from)) {
      throw validationError('The same page was selected more than once: ' + request.from);
    }
    seenSources.add(request.from);
    const project = projectForPage(request.from, config.contentRoot);
    if (projectSlug === null) projectSlug = project.slug;
    else if (projectSlug !== project.slug) {
      throw validationError('Move pages within one project at a time.');
    }
    const target = normaliseProjectTarget(config.contentRoot, project.slug, request.to);
    if (target === request.from) continue; // unchanged in a bulk move
    rawMoves.push({ from: request.from, to: target });
  }

  if (!rawMoves.length) {
    throw validationError('That page already lives at that path. Choose a different path.');
  }
  for (const move of rawMoves) {
    if (!freshByPath.has(move.from)) {
      throw conflictError(move.from + ' no longer exists on GitHub. Reload and try again.');
    }
  }

  const seenTargets = new Map<string, string>();
  for (const move of rawMoves) {
    const existingFrom = seenTargets.get(move.to.toLowerCase());
    if (existingFrom !== undefined) {
      throw validationError('Two pages cannot move to the same destination: ' + move.to);
    }
    seenTargets.set(move.to.toLowerCase(), move.from);
  }

  const sourcePaths = new Set(rawMoves.map((move) => move.from));
  for (const move of rawMoves) {
    // A destination that is itself being moved away is allowed (for example a
    // swap or a chain); collision checking ignores all freed source paths.
    const collision = findPageCollision(freshEntries, move.to, config.contentRoot, sourcePaths);
    if (collision) throw validationError(collision);
  }

  // Read every page so inbound links anywhere under the content root can be
  // rewritten, and so every touched file has a fresh expected SHA.
  const pages = await readRemotePages(client, freshEntries);
  const remoteByPath = pageProjectMap(pages, config.contentRoot);
  for (const move of rawMoves) {
    if (!remoteByPath.has(move.from)) {
      throw conflictError(move.from + ' no longer exists on GitHub. Reload and try again.');
    }
  }
  const moveMap = new Map(rawMoves.map((move) => [move.from, move.to]));
  const linkPlan = planLinkRewrites(
    pages.map((page) => ({ path: page.path, text: page.text })),
    moveMap,
    config.contentRoot,
    config.siteBase
  );

  return {
    moves: rawMoves,
    headSha,
    pages,
    remoteByPath,
    linkPlan,
    warnings: linkPlan.warnings.slice(),
    contentRoot: config.contentRoot,
    siteBase: config.siteBase,
  };
}

/** Build the single commit request for a prepared move, with link rewriting on or off. */
export function buildMoveCommit(prepared: MovePreparation, rewriteLinks: boolean, message?: string): MoveCommitPlan {
  const moveMap = new Map(prepared.moves.map((move) => [move.from, move.to]));
  const finalText = new Map<string, string>();
  const updatedByFrom = new Map(prepared.linkPlan.updates.map((update) => [update.fromPath, update]));

  for (const move of prepared.moves) {
    const page = prepared.remoteByPath.get(move.from);
    if (!page) throw conflictError(move.from + ' is no longer available for the move.');
    const rewrite = rewriteLinks ? updatedByFrom.get(move.from) : undefined;
    finalText.set(move.to, rewrite ? rewrite.text : page.text);
  }
  if (rewriteLinks) {
    for (const update of prepared.linkPlan.updates) {
      if (moveMap.has(update.fromPath)) continue; // already placed at its new path
      finalText.set(update.path, update.text);
    }
  }

  const files: CommitFile[] = [...finalText.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((path) => ({ path, content: finalText.get(path) as string }));
  // Old paths are deleted unless another moved page now occupies that path.
  const deletions = prepared.moves
    .map((move) => move.from)
    .filter((path) => !finalText.has(path))
    .sort((a, b) => a.localeCompare(b));

  const expectedShas: Record<string, string | null> = {};
  for (const file of files) {
    const existing = prepared.remoteByPath.get(file.path);
    expectedShas[file.path] = existing ? existing.sha : null;
  }
  for (const path of deletions) {
    const existing = prepared.remoteByPath.get(path);
    if (existing) expectedShas[path] = existing.sha;
  }

  const defaultMessage =
    prepared.moves.length === 1
      ? 'docs: move ' +
        pageLabelForMessage(prepared.moves[0].from, prepared.contentRoot) +
        ' to ' +
        pageLabelForMessage(prepared.moves[0].to, prepared.contentRoot)
      : 'docs: move ' + prepared.moves.length + ' pages';
  const request: CommitRequest = {
    message: message?.trim() || defaultMessage,
    files,
    deletions,
    expectedShas,
    expectedHeadSha: prepared.headSha,
  };
  return {
    request,
    moves: prepared.moves.slice(),
    rewrittenPages: rewriteLinks ? prepared.linkPlan.updates.length : 0,
    inboundPages: rewriteLinks ? prepared.linkPlan.inboundPages : 0,
    inboundLinks: rewriteLinks ? prepared.linkPlan.inboundLinks : 0,
    selfLinks: rewriteLinks ? prepared.linkPlan.selfLinks : 0,
    skipped: prepared.linkPlan.skipped.slice(),
    warnings: prepared.warnings.slice(),
  };
}

/** Execute a previously prepared move as one commit. */
export async function executeMove(
  client: GitHubClient,
  prepared: MovePreparation,
  rewriteLinks: boolean,
  message?: string
): Promise<MoveResult> {
  const plan = buildMoveCommit(prepared, rewriteLinks, message);
  const result = await client.commitFiles(plan.request);
  return {
    commitSha: result.commitSha,
    commitUrl: result.commitUrl,
    files: result.files,
    deleted: result.deleted,
    warnings: plan.warnings,
    moves: plan.moves,
    rewrittenPages: plan.rewrittenPages,
    inboundPages: plan.inboundPages,
    inboundLinks: plan.inboundLinks,
    selfLinks: plan.selfLinks,
    skipped: plan.skipped,
  };
}

/**
 * Delete one or more pages in one commit. Fresh SHAs are read immediately
 * before the commit so a concurrent edit makes the delete conflict instead of
 * silently deleting a version the user never saw.
 */
export async function deletePages(
  client: GitHubClient,
  config: OpsConfig,
  paths: readonly string[],
  options: { message?: string } = {}
): Promise<PageMutationResult> {
  if (!paths.length) throw validationError('Select at least one page to delete.');
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    ensureContentPagePath(config.contentRoot, path);
    if (seen.has(path)) continue;
    seen.add(path);
    unique.push(path);
  }
  const headSha = await client.resolveHead();
  const freshPages = await listContentPages(client, config.contentRoot);
  const freshByPath = new Map(freshPages.map((page) => [page.path, page]));
  const expectedShas: Record<string, string | null> = {};
  for (const path of unique) {
    const entry = freshByPath.get(path);
    if (!entry) {
      throw conflictError(path + ' no longer exists on GitHub. Reload the pages and try again.');
    }
    expectedShas[path] = entry.sha;
  }
  const message =
    options.message?.trim() ||
    (unique.length === 1
      ? 'docs: delete ' + pageLabelForMessage(unique[0], config.contentRoot)
      : 'docs: delete ' + unique.length + ' pages');
  const result = await client.commitFiles({
    message,
    deletions: unique,
    expectedShas,
    expectedHeadSha: headSha,
  });
  return {
    commitSha: result.commitSha,
    commitUrl: result.commitUrl,
    files: result.files,
    deleted: result.deleted,
    warnings: [],
  };
}

export interface ProjectFileEntry {
  path: string;
  name: string;
  sha: string;
  size?: number;
}

/** Every file under a repository directory, recursively (pages, images and anything else). */
export async function listFilesUnder(client: GitHubClient, dir: string, maxDepth = 6): Promise<ProjectFileEntry[]> {
  const found: ProjectFileEntry[] = [];
  const visit = async (path: string, depth: number): Promise<void> => {
    const entries = await client.listDir(path);
    const children: string[] = [];
    for (const entry of entries) {
      if (entry.type === 'dir') {
        if (depth > 0) {
          children.push(entry.path);
        } else {
          // Never silently omit a deeper folder from a deletion/listing scope.
          throw validationError(
            'Folder ' +
              entry.path +
              ' is nested more than ' +
              maxDepth +
              ' levels deep, so its files cannot be listed safely. Nothing was changed.'
          );
        }
      } else {
        found.push({
          path: entry.path,
          name: entry.name,
          sha: entry.sha,
          ...(typeof entry.size === 'number' ? { size: entry.size } : {}),
        });
      }
    }
    for (const child of children) await visit(child, depth - 1);
  };
  await visit(normaliseSlashes(dir), maxDepth);
  found.sort((a, b) => a.path.localeCompare(b.path));
  return found;
}

/** Remove one project entry from fresh `projects.json` text, preserving unknown entries. */
export function removeProjectFromProjectsJson(text: string, slug: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text || '[]');
  } catch {
    throw validationError('projects.json is not valid JSON. Fix it before deleting a project.');
  }
  if (!Array.isArray(parsed)) {
    throw validationError('projects.json must be a JSON array before a project can be deleted.');
  }
  const remaining = parsed.filter((entry) => {
    if (!entry || typeof entry !== 'object') return true;
    return (entry as { slug?: unknown }).slug !== slug;
  });
  return JSON.stringify(remaining, null, 2) + '\n';
}

export interface ProjectDeletionPreparation {
  slug: string;
  directory: string;
  /** Branch head read before the project list and folder listing; the commit is pinned to it. */
  headSha: string;
  files: ProjectFileEntry[];
  pages: number;
  images: number;
  others: number;
  projectsFile: string;
  projectsFileSha: string;
  /** Fresh expected SHA for the project list and every file in the project folder. */
  expectedShas: Record<string, string>;
}

/**
 * Read fresh remote state for a project deletion: the project list file and
 * every file inside the project directory (pages, images and anything else).
 * Nothing is written here; the UI uses the counts for its explicit warning.
 */
export async function prepareProjectDeletion(
  client: GitHubClient,
  config: OpsConfig & { projectsFile: string },
  slug: string
): Promise<ProjectDeletionPreparation> {
  const slugCheck = validateProjectSlug(slug);
  if (!slugCheck.ok) throw validationError(slugCheck.error);
  // Pin the snapshot to the branch head observed before any listing, so a new
  // nested file added before the commit conflicts instead of being left behind.
  const headSha = await client.resolveHead();
  const projects = await client.readText(config.projectsFile);
  if (!projects) {
    throw conflictError(config.projectsFile + ' no longer exists on GitHub. Reload projects and try again.');
  }
  removeProjectFromProjectsJson(projects.text, slug);
  const directory = projectDirectory(config.contentRoot, slug);
  const files = await listFilesUnder(client, directory, 6);
  const pages = files.filter((file) => /\.mdx?$/i.test(file.path)).length;
  const images = files.filter((file) => isAssetRepoPath(file.path)).length;
  const expectedShas: Record<string, string> = { [config.projectsFile]: projects.sha };
  for (const file of files) expectedShas[file.path] = file.sha;
  return {
    slug,
    directory,
    headSha,
    files,
    pages,
    images,
    others: files.length - pages - images,
    projectsFile: config.projectsFile,
    projectsFileSha: projects.sha,
    expectedShas,
  };
}

export interface ProjectDeletionResult {
  result: CommitResult;
  files: ProjectFileEntry[];
  pages: number;
  images: number;
  others: number;
  projectsContent: string;
}

/**
 * Delete a project folder (all pages, images and other files) and remove its
 * entry from `projects.json` in one commit. Expected SHAs cover the projects
 * file and every file under the project directory, and the commit is pinned to
 * the head read before the listing so a concurrently added file conflicts
 * instead of being silently left behind as an orphan.
 */
export async function deleteProjectTree(
  client: GitHubClient,
  config: OpsConfig & { projectsFile: string },
  slug: string,
  options: { message?: string; prepared?: ProjectDeletionPreparation } = {}
): Promise<ProjectDeletionResult> {
  // The UI passes the preparation whose counts were shown in the confirmation
  // dialog, so the deletion set and the displayed counts are the same snapshot.
  // Without it (direct callers) a fresh preparation is read here. Either way
  // the commit is pinned to that snapshot's branch head and expected SHAs: any
  // concurrent addition or edit conflicts instead of deleting a file the user
  // did not see counted (or leaving a newly added file orphaned).
  let prepared: ProjectDeletionPreparation;
  if (options.prepared) {
    prepared = options.prepared;
    if (prepared.slug !== slug) {
      throw validationError('The prepared deletion does not match the project ' + slug + '.');
    }
    if (prepared.projectsFile !== config.projectsFile) {
      throw validationError('The prepared deletion does not match the configured project list file.');
    }
  } else {
    prepared = await prepareProjectDeletion(client, config, slug);
  }
  const freshProjects = await client.readText(config.projectsFile);
  if (!freshProjects || freshProjects.sha !== prepared.projectsFileSha) {
    throw conflictError(config.projectsFile + ' changed on GitHub. Reload and try again.');
  }
  const projectsContent = removeProjectFromProjectsJson(freshProjects.text, slug);
  const result = await client.commitFiles({
    message: options.message?.trim() || 'docs: remove project ' + slug,
    files: [{ path: config.projectsFile, content: projectsContent }],
    deletions: prepared.files.map((file) => file.path),
    expectedShas: prepared.expectedShas,
    expectedHeadSha: prepared.headSha,
  });
  return {
    result,
    files: prepared.files,
    pages: prepared.pages,
    images: prepared.images,
    others: prepared.others,
    projectsContent,
  };
}
