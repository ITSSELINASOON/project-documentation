/*
 * Image/asset helpers shared by the editor upload path and the asset manager.
 *
 * Convention: assets live in an `images/` folder next to a page directory
 * (`<contentRoot>/<project>/images/` for project-wide assets, or
 * `<contentRoot>/<project>/<section>/images/` for section assets). Markdown
 * references them with a relative path (`./images/shot.png`,
 * `../images/shot.png`), which keeps them colocated for Astro's image
 * pipeline and avoids a second URL scheme. Pure functions only.
 */
import { repoPathForAsset } from '../editor/github.ts';
import { parsePage } from '../editor/page.ts';
import { NODE, type DocNode } from '../editor/types.ts';

export const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export const ALLOWED_IMAGE_TYPES = Object.freeze(Object.keys(IMAGE_EXTENSIONS));

/** Canonical lowercase extension for a supported image MIME type, or ''. */
export function imageExtensionForMime(mime: unknown): string {
  const value = typeof mime === 'string' ? mime.trim().toLowerCase() : '';
  return IMAGE_EXTENSIONS[value] ?? '';
}

/** Extension (without the dot) of an asset path, lowercased. */
export function assetExtension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** MIME type expected for an asset extension, or '' when unsupported. */
export function mimeForAssetExtension(ext: string): string {
  const wanted = ext.toLowerCase();
  for (const [mime, mapped] of Object.entries(IMAGE_EXTENSIONS)) {
    if (mapped === wanted) return mime;
  }
  if (wanted === 'jpeg') return 'image/jpeg';
  return '';
}

export interface ImageValidationInput {
  name: string;
  type: string;
  size: number;
}

/** Validate a browser File-like object before reading or uploading it. */
export function validateImageFile(file: ImageValidationInput): string | null {
  const mime = (file.type || '').toLowerCase();
  if (!IMAGE_EXTENSIONS[mime]) {
    return 'Use a PNG, JPEG, WebP, GIF or AVIF image.';
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return 'That image file is empty.';
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return 'That image is ' + formatByteSize(file.size) + '; the limit is ' + formatByteSize(MAX_IMAGE_BYTES) + '.';
  }
  return null;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

/** Filename stem normalised to lowercase letters, numbers, dots, dashes and underscores. */
export function imageStem(name: string): string {
  const base = name.replace(/\.[^.]+$/, '');
  const clean = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/[-_.]{2,}/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 48);
  return clean || 'image';
}

/**
 * Deterministically pick a free filename in one folder: `<stem>.<ext>`, then
 * `<stem>-2.<ext>`, `<stem>-3.<ext>`, and so on (compared case-insensitively).
 */
export function resolveAssetFileName(
  existingNames: Iterable<string>,
  originalName: string,
  mime: string
): { name: string; stem: string; extension: string } {
  const extension = imageExtensionForMime(mime) || (IMAGE_EXTENSIONS['image/png'] as string);
  if (!imageExtensionForMime(mime)) throw new Error('Unsupported image type: ' + (mime || 'unknown') + '.');
  const used = new Set<string>();
  for (const name of existingNames) used.add(String(name).toLowerCase());
  const stem = imageStem(originalName || 'image');
  let name = stem + '.' + extension;
  let counter = 2;
  while (used.has(name.toLowerCase())) {
    name = stem + '-' + counter + '.' + extension;
    counter += 1;
  }
  return { name, stem, extension };
}

/** True when a repository path sits inside an `images/` folder. */
export function isAssetRepoPath(path: string): boolean {
  const segments = path.split('/');
  return segments.length > 1 && segments.slice(0, -1).includes('images');
}

/** The `images` directory a new asset should be uploaded into for a page. */
export function assetDirectoryForPage(pagePath: string): string {
  const index = pagePath.lastIndexOf('/');
  return (index < 0 ? '' : pagePath.slice(0, index)) + '/images';
}

const IMAGE_SRC_RE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const HTML_SRC_RE = /\bsrc\s*=\s*["']([^"']+)["']/gi;

function collectRawImageCandidates(raw: string): string[] {
  const found: string[] = [];
  let match: RegExpExecArray | null;
  IMAGE_SRC_RE.lastIndex = 0;
  while ((match = IMAGE_SRC_RE.exec(raw))) found.push(match[1]);
  HTML_SRC_RE.lastIndex = 0;
  while ((match = HTML_SRC_RE.exec(raw))) found.push(match[1]);
  return found;
}

function collectDocImageSources(nodes: DocNode[] | undefined, out: string[]): void {
  for (const node of nodes ?? []) {
    if (node.type === NODE.image) {
      const src = typeof node.attrs?.src === 'string' ? node.attrs.src : '';
      if (src) out.push(src);
    }
    if (node.content?.length) collectDocImageSources(node.content, out);
  }
}

/**
 * Repository paths referenced as images by one page.
 *
 * Both parsed image nodes and raw Markdown/HTML image syntax are scanned, so a
 * reference inside a preserved raw-MDX block still blocks asset deletion.
 */
export function collectAssetReferences(pagePath: string, raw: string): string[] {
  const sources: string[] = [];
  try {
    const snapshot = parsePage(raw);
    collectDocImageSources(snapshot.document.content, sources);
  } catch {
    /* malformed page: raw scan below still protects references */
  }
  sources.push(...collectRawImageCandidates(raw));
  const referenced = new Set<string>();
  for (const src of sources) {
    const repoPath = repoPathForAsset(pagePath, src);
    if (repoPath) referenced.add(repoPath);
  }
  return [...referenced].sort();
}

export interface PageWithText {
  path: string;
  text: string;
}

/** Map repository asset path -> page paths that reference it. */
export function assetReferenceIndex(pages: readonly PageWithText[]): Map<string, string[]> {
  const index = new Map<string, Set<string>>();
  for (const page of pages) {
    for (const assetPath of collectAssetReferences(page.path, page.text)) {
      let set = index.get(assetPath);
      if (!set) {
        set = new Set();
        index.set(assetPath, set);
      }
      set.add(page.path);
    }
  }
  const out = new Map<string, string[]>();
  for (const [assetPath, set] of index) out.set(assetPath, [...set].sort());
  return out;
}

/** Pages that reference one asset path, from a fresh page snapshot. */
export function pagesReferencingAsset(pages: readonly PageWithText[], assetPath: string): string[] {
  return assetReferenceIndex(pages).get(assetPath) ?? [];
}

/** Relative Markdown src for an asset from a page path, e.g. `../images/shot.png`. */
export function assetSrcForPage(fromPagePath: string, assetPath: string): string {
  const fromDir = fromPagePath.split('/').slice(0, -1);
  const target = assetPath.split('/').filter(Boolean);
  let common = 0;
  while (common < fromDir.length && common < target.length && fromDir[common] === target[common]) common += 1;
  const up = fromDir.length - common;
  return (up > 0 ? '../'.repeat(up) : './') + target.slice(common).join('/');
}
