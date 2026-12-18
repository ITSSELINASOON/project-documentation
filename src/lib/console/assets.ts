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
import { MARK, NODE, type DocNode } from '../editor/types.ts';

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

/* Conservative raw scanning: inline Markdown links/images, attributes on
 * HTML/MDX components, quoted string literals (including JSX expressions),
 * reference definitions, template strings and simple YAML path values. */
const MARKDOWN_LINK_OR_IMAGE_RE =
  /!?\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const ATTRIBUTE_RE = /\b([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const QUOTED_VALUE_RE = /(["'`])([^"'`\r\n]+)\1/g;
const REFERENCE_DEFINITION_TARGET_RE = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))/gm;
const YAML_PATH_VALUE_RE =
  /^[ \t]*(?:-[ \t]+)?[A-Za-z0-9_.-]+:[ \t]*[>|]?[ \t]*["']?((?:\.{1,2}\/|\/)[^\s"'#]+)["']?[ \t]*(?:#.*)?$/gm;
const DYNAMIC_ATTRIBUTE_RE = /\b([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*\{([^{}\r\n]*)\}/g;
const ASSET_ATTRIBUTE_NAMES = new Set([
  'src',
  'srcset',
  'imagesrcset',
  'poster',
  'image',
  'images',
  'icon',
  'logo',
  'avatar',
  'background',
  'cover',
  'thumb',
  'thumbnail',
  'file',
  'path',
]);

function looksAssetShaped(value: string): boolean {
  return (
    /(^|\/)images\//i.test(value) ||
    /\.(png|jpe?g|webp|gif|avif|svg|ico|bmp|tiff?|pdf)(?:[?#]|$)/i.test(value)
  );
}

function isSpecialOrExternal(value: string): boolean {
  const raw = value.trim();
  if (!raw) return true;
  if (raw.startsWith('#')) return true;
  if (raw.startsWith('//')) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return true;
  return false;
}

function collectAttributeValues(raw: string, out: string[]): void {
  ATTRIBUTE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTRIBUTE_RE.exec(raw))) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? '';
    if (name === 'srcset' || name === 'imagesrcset') {
      for (const part of value.split(',')) {
        const candidate = part.trim().split(/\s+/)[0];
        if (candidate) out.push(candidate);
      }
    } else if (value.trim() && !/\s/.test(value.trim())) {
      // A single token only: multi-token values (srcset lists, prose) are not
      // paths and would otherwise resolve to bogus repository paths.
      out.push(value.trim());
    }
  }
}

function collectRawImageCandidates(raw: string): string[] {
  const found: string[] = [];
  let match: RegExpExecArray | null;
  MARKDOWN_LINK_OR_IMAGE_RE.lastIndex = 0;
  while ((match = MARKDOWN_LINK_OR_IMAGE_RE.exec(raw))) {
    const target = match[1] ?? match[2];
    if (target) found.push(target);
  }
  collectAttributeValues(raw, found);
  QUOTED_VALUE_RE.lastIndex = 0;
  while ((match = QUOTED_VALUE_RE.exec(raw))) {
    if (match[2] && !/\s/.test(match[2])) found.push(match[2]);
  }
  REFERENCE_DEFINITION_TARGET_RE.lastIndex = 0;
  while ((match = REFERENCE_DEFINITION_TARGET_RE.exec(raw))) {
    const target = match[2] ?? match[3];
    if (target) found.push(target);
  }
  YAML_PATH_VALUE_RE.lastIndex = 0;
  while ((match = YAML_PATH_VALUE_RE.exec(raw))) {
    if (match[1]) found.push(match[1]);
  }
  return found;
}

function collectDocImageSources(nodes: DocNode[] | undefined, out: string[]): void {
  for (const node of nodes ?? []) {
    if (node.type === NODE.image) {
      const src = typeof node.attrs?.src === 'string' ? node.attrs.src : '';
      if (src) out.push(src);
    }
    for (const mark of node.marks ?? []) {
      if (mark.type !== MARK.link) continue;
      const href = typeof mark.attrs?.href === 'string' ? mark.attrs.href : '';
      if (href) out.push(href);
    }
    if (node.content?.length) collectDocImageSources(node.content, out);
  }
}

type AssetCandidateResult =
  | { kind: 'asset'; path: string }
  | { kind: 'absolute'; value: string }
  | { kind: 'unresolved'; value: string; reason: string }
  | { kind: 'ignore' };

function resolveAssetCandidate(pagePath: string, value: string): AssetCandidateResult {
  const trimmed = value.trim();
  if (isSpecialOrExternal(trimmed)) return { kind: 'ignore' };
  const unwrapped =
    trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1).trim() : trimmed;
  const suffixIndex = unwrapped.search(/[?#]/);
  const rawPath = suffixIndex >= 0 ? unwrapped.slice(0, suffixIndex) : unwrapped;
  if (!rawPath) return { kind: 'ignore' };
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    if (looksAssetShaped(rawPath)) {
      return { kind: 'unresolved', value: rawPath, reason: 'invalid percent-encoding' };
    }
    return { kind: 'ignore' };
  }
  if (decodedPath.startsWith('/')) {
    const segments = decodedPath.split('/').filter(Boolean);
    // Absolute site paths cannot be mapped to a repository file without the
    // site base; remember image-like ones as uncertain usage hints instead.
    if (segments.slice(0, -1).includes('images')) {
      return { kind: 'absolute', value: decodedPath };
    }
    return { kind: 'ignore' };
  }
  const repoPath = repoPathForAsset(pagePath, decodedPath);
  if (repoPath) {
    return isAssetRepoPath(repoPath) ? { kind: 'asset', path: repoPath } : { kind: 'ignore' };
  }
  if (looksAssetShaped(decodedPath)) {
    return { kind: 'unresolved', value: decodedPath, reason: 'relative path does not resolve to a repository file' };
  }
  return { kind: 'ignore' };
}

export interface PageAssetHints {
  /** Absolute site paths that look like image asset locations. */
  absolute: string[];
  /** Unresolved relative paths that still look asset-shaped. */
  unresolved: Array<{ value: string; reason: string }>;
  /** JSX/MDX attribute expressions that could not be resolved statically. */
  dynamic: string[];
  /** Dynamic expressions that build an images/ path and may reference any asset. */
  wildcard: string[];
}

function emptyHints(): PageAssetHints {
  return { absolute: [], unresolved: [], dynamic: [], wildcard: [] };
}

function dedupeStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function collectDynamicHints(raw: string, hints: PageAssetHints): void {
  const expressions: string[] = [];
  DYNAMIC_ATTRIBUTE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DYNAMIC_ATTRIBUTE_RE.exec(raw))) {
    const name = match[1].toLowerCase();
    const expression = match[2].trim();
    if (!expression) continue;
    if (ASSET_ATTRIBUTE_NAMES.has(name) || looksAssetShaped(expression) || expression.includes('images/')) {
      expressions.push(expression);
    }
  }
  // Template/string values with interpolation, e.g. `/images/${name}.png` or
  // `./images/${slug}.webp`, are already seen as raw candidates but cannot be
  // tied to one specific file.
  QUOTED_VALUE_RE.lastIndex = 0;
  while ((match = QUOTED_VALUE_RE.exec(raw))) {
    const value = match[2] ?? '';
    if (value.includes('${') && looksAssetShaped(value)) expressions.push(value);
  }
  for (const expression of dedupeStrings(expressions)) {
    const imagePaths = expression.match(/images\/[^\s"'`)]*/gi) ?? [];
    const dynamicPath = imagePaths.some(
      (part) => /\$\{/.test(part) || /\+/.test(part) || !/\.[a-z0-9]{2,5}(?:[?#]|$)/i.test(part)
    );
    // A ternary/concatenation with concrete quoted paths is tied to those
    // files by the normal candidate scan; only truly open constructions are
    // wildcard uncertainty.
    const concreteQuoted = /["'`][^"'`]*images\/[^"'`]*\.[a-z0-9]{2,5}["'`]/i.test(expression);
    if (dynamicPath && !concreteQuoted) hints.wildcard.push(expression);
    else hints.dynamic.push(expression);
  }
  hints.dynamic = dedupeStrings(hints.dynamic);
  hints.wildcard = dedupeStrings(hints.wildcard);
}

function scanPageAssetUsage(pagePath: string, raw: string): { confirmed: string[]; hints: PageAssetHints } {
  const sources: string[] = [];
  try {
    const snapshot = parsePage(raw);
    collectDocImageSources(snapshot.document.content, sources);
  } catch {
    /* malformed page: raw scan below still protects references */
  }
  sources.push(...collectRawImageCandidates(raw));
  const confirmed = new Set<string>();
  const hints = emptyHints();
  for (const source of sources) {
    const result = resolveAssetCandidate(pagePath, source);
    if (result.kind === 'asset') confirmed.add(result.path);
    else if (result.kind === 'absolute') hints.absolute.push(result.value);
    else if (result.kind === 'unresolved') hints.unresolved.push({ value: result.value, reason: result.reason });
  }
  hints.absolute = dedupeStrings(hints.absolute);
  const seenUnresolved = new Set<string>();
  hints.unresolved = hints.unresolved.filter((entry) => {
    const key = entry.value + '\n' + entry.reason;
    if (seenUnresolved.has(key)) return false;
    seenUnresolved.add(key);
    return true;
  });
  collectDynamicHints(raw, hints);
  return { confirmed: [...confirmed].sort(), hints };
}

/**
 * Repository paths referenced as assets by one page.
 *
 * Parsed image nodes, links to assets, inline Markdown images/links, reference
 * definitions, HTML/MDX attributes (including srcset), quoted string literals
 * and simple YAML path values are scanned. URL encoding is decoded before
 * comparison with repository paths; query strings and fragments are ignored.
 * Raw scanning also covers preserved raw-MDX blocks, code samples and
 * frontmatter, so uncertain syntax is never silently treated as no reference.
 */
export function collectAssetReferences(pagePath: string, raw: string): string[] {
  return scanPageAssetUsage(pagePath, raw).confirmed;
}

function normalizeCompact(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function pathHintMatchesAsset(candidate: string, assetPath: string): boolean {
  const parts = candidate
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter((part) => part && part !== '.');
  if (!parts.length) return false;
  const assetParts = assetPath.toLowerCase().split('/');
  const assetName = assetParts[assetParts.length - 1];
  const lowerParts = parts.map((part) => part.toLowerCase());
  if (lowerParts[lowerParts.length - 1] !== assetName) return false;
  const imagesIndex = lowerParts.lastIndexOf('images');
  if (imagesIndex >= 0) {
    const suffix = lowerParts.slice(imagesIndex);
    return assetParts.slice(-suffix.length).join('/') === suffix.join('/');
  }
  // An unresolved path with no images/ segment (for example a traversal that
  // escapes the repository root) is matched conservatively by file name.
  return true;
}

function dynamicHintMatchesAsset(expression: string, assetPath: string): boolean {
  const assetName = assetPath.slice(assetPath.lastIndexOf('/') + 1).toLowerCase();
  const lower = expression.toLowerCase();
  if (lower.includes(assetName)) return true;
  const decoded = (() => {
    try {
      return decodeURIComponent(lower);
    } catch {
      return lower;
    }
  })();
  if (decoded.includes(assetName)) return true;
  const stem = assetName.replace(/\.[^.]+$/, '');
  const compactStem = normalizeCompact(stem);
  if (compactStem.length < 3) return false;
  return normalizeCompact(decoded).includes(compactStem);
}

export interface UncertainAssetReference {
  pagePath: string;
  reason: string;
}

/**
 * Per-asset pages whose syntax could reference the asset but cannot be resolved
 * statically (absolute site paths, unresolved/encoded paths, dynamic MDX
 * expressions). Pages with a confirmed reference are not repeated here.
 */
export function assetUncertainReferences(
  pages: readonly PageWithText[],
  assetPaths: readonly string[]
): Map<string, UncertainAssetReference[]> {
  const result = new Map<string, UncertainAssetReference[]>();
  if (!assetPaths.length) return result;
  const scans = pages.map((page) => ({ page, ...scanPageAssetUsage(page.path, page.text) }));
  for (const assetPath of assetPaths) {
    const entries: UncertainAssetReference[] = [];
    for (const scan of scans) {
      if (scan.confirmed.includes(assetPath)) continue;
      let reason = '';
      if (scan.hints.wildcard.length) {
        reason = 'dynamic image path expression (' + scan.hints.wildcard[0].slice(0, 80) + ')';
      }
      if (!reason) {
        const absolute = scan.hints.absolute.find((value) => pathHintMatchesAsset(value, assetPath));
        if (absolute) reason = 'absolute site path ' + absolute;
      }
      if (!reason) {
        const unresolved = scan.hints.unresolved.find((entry) => pathHintMatchesAsset(entry.value, assetPath));
        if (unresolved) reason = 'unresolved reference ' + unresolved.value + ' (' + unresolved.reason + ')';
      }
      if (!reason) {
        const dynamic = scan.hints.dynamic.find((expression) => dynamicHintMatchesAsset(expression, assetPath));
        if (dynamic) reason = 'dynamic expression may reference it (' + dynamic.slice(0, 80) + ')';
      }
      if (reason) entries.push({ pagePath: scan.page.path, reason });
    }
    if (entries.length) {
      entries.sort((a, b) => a.pagePath.localeCompare(b.pagePath));
      result.set(assetPath, entries);
    }
  }
  return result;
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
