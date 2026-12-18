/*
 * Phase 9 documentation intelligence engine.
 *
 * Pure, deterministic, synchronous functions over plain page snapshots
 * (`{ path, text }`). No DOM, network, AI or repository writes happen here.
 *
 * The engine builds on the editor's existing parser, route resolver, URL
 * policy, frontmatter helpers and validator instead of re-implementing their
 * rules. Raw MDX/HTML blocks that the editor preserves verbatim are scanned
 * conservatively for links, reference definitions and attribute targets, while
 * fenced code, inline code and HTML comments are masked so examples never turn
 * into links or consistency findings.
 *
 * Health checks only *describe* suggested resolutions. A `fix` descriptor is
 * advisory metadata; nothing in this module edits a page or an asset.
 *
 * Scoping: `runHealthChecks(..., { projectSlug })` still analyses every
 * supplied page so internal links, routes, backlinks and orphan detection see
 * the whole corpus, but reported issues, duplicate-content groups, consistency
 * findings and unused-asset issues are limited to the requested project.
 */

import { parseBody } from '../editor/parse.ts';
import { emptyBody, parsePage } from '../editor/page.ts';
import {
  emptyMeta,
  parseFrontmatter,
  splitPage,
  validateFrontmatterText,
  type SplitPageResult,
} from '../editor/frontmatter.ts';
import { pageRoute, resolveInternalRoute } from '../editor/routes.ts';
import { checkImageSrc, checkLinkHref, compactUrl, schemeOf } from '../editor/url-policy.ts';
import { MARK, NODE, plainText, type DocNode, type EditorDocument, type PageMeta } from '../editor/types.ts';
import {
  collectOutlineHeadings,
  computeDocumentStats,
  headingSlug,
  type OutlineHeading,
} from '../editor/document-stats.ts';
import { validatePage, type Issue as ValidationIssue } from '../editor/validation.ts';
import { repoPathForAsset } from '../editor/github.ts';
import { projectSlugFromContentPath } from '../console/page-paths.ts';
import { assetReferenceIndex, assetUncertainReferences } from '../console/assets.ts';

/* ------------------------------------------------------------------ inputs */

export interface IntelligencePage {
  path: string;
  text: string;
  sha?: string;
}

export interface GraphOptions {
  contentRoot: string;
  siteBase: string;
  projectOf?: (path: string) => string | null;
  /** Known repository image paths; when supplied, relative image edges not in this list get `missing: true`. */
  imagePaths?: string[];
}

/* ------------------------------------------------------------------- graph */

export interface GraphHeading {
  level: number;
  text: string;
}

export interface GraphNode {
  /** Stable id; currently identical to the repository page path. */
  id: string;
  path: string;
  title: string;
  description: string;
  project: string;
  /** Repository-relative directory of the page file. */
  folder: string;
  /** Incoming edges from other pages that resolve to this node (self-links excluded). */
  inbound: number;
  /** All outgoing internal edges from this page (links, references, broken links, images). */
  outbound: number;
  words: number;
  issues: number;
  route: string;
  headings: GraphHeading[];
  /** Outgoing links/images with an http(s) scheme; counted separately from internal edges. */
  externalOutbound?: number;
}

export type GraphEdgeKind = 'link' | 'image' | 'reference' | 'broken';

export interface GraphEdge {
  id: string;
  source: string;
  /** Target page path, repository asset path, or '' for a broken internal link. */
  target: string;
  targetRaw: string;
  kind: GraphEdgeKind;
  line?: number;
  section?: string;
  external: false;
  /** True for an image edge known to be unresolvable or (when imagePaths is supplied) absent. */
  missing?: boolean;
}

export interface ExternalGraphLink {
  id: string;
  source: string;
  /** Normalised http(s) URL. */
  target: string;
  targetRaw: string;
  kind: 'link' | 'image';
  line?: number;
  section?: string;
  external: true;
}

export interface DocumentGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** http(s) links and remote images, kept apart from internal edges. */
  externalLinks?: ExternalGraphLink[];
  /** Shared-content block ids (`data-shared-block="id"`) mapped to embedding page paths. */
  sharedBlocks?: Record<string, string[]>;
  generatedAt?: string;
}

/* ------------------------------------------------------------------ health */

export type HealthSeverity = 'error' | 'warning' | 'info';

export type HealthFixKind =
  | 'add-title'
  | 'add-description'
  | 'fix-link'
  | 'fix-image'
  | 'fix-heading'
  | 'fix-frontmatter'
  | 'fix-sidebar-order'
  | 'shorten-description'
  | 'remove-empty-paragraph'
  | 'relink-page'
  | 'review';

export interface HealthFix {
  kind: HealthFixKind;
  description: string;
}

export interface HealthIssue {
  id: string;
  severity: HealthSeverity;
  code: string;
  message: string;
  path: string;
  line?: number;
  section?: string;
  suggestion: string;
  fixable?: boolean;
  fix?: HealthFix;
}

export interface HealthCounts {
  total: number;
  errors: number;
  warnings: number;
  info: number;
  byCode: Record<string, number>;
}

export interface DuplicateGroup {
  id: string;
  kind: 'exact' | 'near';
  paths: string[];
  similarity: number;
  words: number;
  snippet: string;
}

export interface DuplicateParagraphGroup {
  id: string;
  snippet: string;
  paths: string[];
  count: number;
  occurrences: Array<{ path: string; line?: number }>;
}

export interface ConsistencyFinding {
  code: string;
  severity: 'info' | 'warning';
  classification: 'confirmed' | 'suggestion';
  message: string;
  paths: string[];
  details?: string;
}

export interface AssetsInventoryInput {
  paths: string[];
  referenced: Set<string> | string[];
  uncertain?: Array<{ path: string; pages: string[] }>;
}

export interface HealthCheckOptions {
  contentRoot: string;
  siteBase: string;
  projectSlug?: string | null;
  imagePaths?: string[];
  assetsInventory?: AssetsInventoryInput;
}

export interface HealthCheckResult {
  issues: HealthIssue[];
  summary: HealthCounts & { scannedAt: string; pages: number };
  graph: DocumentGraph;
  duplicateContentGroups: DuplicateGroup[];
  duplicateParagraphs: DuplicateParagraphGroup[];
  consistency: ConsistencyFinding[];
}

export interface ConsistencyOptions {
  contentRoot?: string;
  siteBase?: string;
}

export const DUPLICATE_PARAGRAPH_MIN_LENGTH = 120;
export const DUPLICATE_CONTENT_MIN_LENGTH = 200;
export const NEAR_DUPLICATE_JACCARD = 0.8;
const SNIPPET_LENGTH = 140;

/**
 * Documented terminology pairs checked by `checkConsistency`. The first entry
 * of each list is the preferred spelling; findings are suggestions only.
 */
export const TERMINOLOGY_VARIANTS: ReadonlyArray<{
  id: string;
  variants: readonly string[];
  preferred: string;
}> = [
  { id: 'email', variants: ['email', 'e-mail'], preferred: 'email' },
  { id: 'website', variants: ['website', 'web site', 'web-site'], preferred: 'website' },
  { id: 'frontend', variants: ['frontend', 'front-end', 'front end'], preferred: 'frontend' },
  { id: 'backend', variants: ['backend', 'back-end', 'back end'], preferred: 'backend' },
  { id: 'filename', variants: ['filename', 'file name'], preferred: 'filename' },
  { id: 'plugin', variants: ['plugin', 'plug-in'], preferred: 'plugin' },
  { id: 'dropdown', variants: ['dropdown', 'drop-down'], preferred: 'dropdown' },
  { id: 'checkbox', variants: ['checkbox', 'check box'], preferred: 'checkbox' },
  { id: 'hostname', variants: ['hostname', 'host name'], preferred: 'hostname' },
  { id: 'runtime', variants: ['runtime', 'run time'], preferred: 'runtime' },
];

const API_NAMING_VARIANTS: ReadonlyArray<{
  preferred: string;
  variant: string;
  pattern: RegExp;
  preferredPattern: RegExp;
}> = [
  { preferred: 'VoxelWorld', variant: 'Voxel World', pattern: /\bVoxel[ \t]+World\b/g, preferredPattern: /\bVoxelWorld\b/g },
  { preferred: 'VoxelWorld', variant: 'Voxelworld', pattern: /\bVoxelworld\b/g, preferredPattern: /\bVoxelWorld\b/g },
  { preferred: 'GitHub', variant: 'Github', pattern: /\bGithub\b/g, preferredPattern: /\bGitHub\b/g },
];

const VERSION_PATTERNS: readonly RegExp[] = [
  /\bv(\d+\.\d+(?:\.\d+)?)\b/gi,
  /\bversion[ \t]+(\d+(?:\.\d+)*)\b/gi,
];

/* -------------------------------------------------------- internal analysis */

interface EdgeDraft {
  target: string;
  targetRaw: string;
  kind: GraphEdgeKind;
  line?: number;
  section?: string;
  missing?: boolean;
}

interface ExternalDraft {
  target: string;
  targetRaw: string;
  kind: 'link' | 'image';
  line?: number;
  section?: string;
}

interface LinkFinding {
  code: 'broken-link' | 'unsafe-link';
  raw: string;
  line?: number;
  section?: string;
}

interface ImageFinding {
  code: 'broken-image' | 'unsafe-image';
  raw: string;
  line?: number;
  section?: string;
  reason?: 'unresolved' | 'missing' | 'empty';
  repoPath?: string;
}

interface HeadingLine extends OutlineHeading {
  line?: number;
}

interface AnalysisContext {
  contentRoot: string;
  siteBase: string;
  routeToPath: Map<string, string>;
  knownImagePaths: Set<string> | null;
}

interface PageAnalysis {
  page: IntelligencePage;
  path: string;
  split: SplitPageResult;
  document: EditorDocument;
  meta: PageMeta;
  title: string;
  description: string;
  displayTitle: string;
  titleInvalid: boolean;
  descriptionInvalid: boolean;
  frontmatterError: string | null;
  headings: HeadingLine[];
  words: number;
  hasBodyContent: boolean;
  edges: EdgeDraft[];
  externalLinks: ExternalDraft[];
  linkFindings: LinkFinding[];
  imageFindings: ImageFinding[];
  sharedBlocks: string[];
  proseText: string;
  validationIssues: ValidationIssue[];
  defaultProject: string;
  folder: string;
  route: string;
  rawLines: string[];
  bodyStartLine: number;
}

interface IssueDraft {
  severity: HealthSeverity;
  code: string;
  message: string;
  path: string;
  line?: number;
  section?: string;
  suggestion: string;
  fixable?: boolean;
  fix?: HealthFix;
}

/* --------------------------------------------------------------- primitives */

function errorMessage(err: unknown): string {
  return err instanceof Error && err.message ? err.message : String(err);
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max).trimEnd() + '…' : value;
}

function normalizeRepoKey(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/^\.?\//, '');
}

function normalizeReferenceId(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countPattern(text: string, pattern: RegExp): number {
  const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
  const re = new RegExp(pattern.source, flags);
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    count += 1;
    if (match[0] === '') re.lastIndex += 1;
  }
  return count;
}

function variantPattern(variant: string): RegExp {
  return new RegExp('\\b' + escapeRegExp(variant).replace(/ /g, '\\s+') + '\\b', 'gi');
}

function collectVersions(text: string): string[] {
  const found: string[] = [];
  for (const pattern of VERSION_PATTERNS) {
    const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
    const re = new RegExp(pattern.source, flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(text))) {
      if (match[1]) found.push(match[1]);
    }
  }
  return found;
}

/* ----------------------------------------------------------- masking helpers */

function blankSegment(segment: string): string {
  // Preserve newlines (and UTF-16 length) so offsets and line numbers stay aligned.
  return segment.replace(/[^\n]/g, ' ');
}

/** Blank fenced code blocks, inline code spans and HTML comments while keeping exact offsets. */
function maskCodeAndComments(source: string): string {
  const lines = source.split('\n');
  const maskedLines: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of lines) {
    if (fence) {
      maskedLines.push(' '.repeat(line.length));
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closing && closing[1][0] === fence.char && closing[1].length >= fence.length) fence = null;
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (opening) {
      fence = { char: opening[1][0], length: opening[1].length };
      maskedLines.push(' '.repeat(line.length));
      continue;
    }
    maskedLines.push(line);
  }
  const text = maskedLines.join('\n');
  let out = '';
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch === '\\' && index + 1 < text.length) {
      out += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (text[index + run] === '`') run += 1;
      let cursor = index + run;
      let close = -1;
      while (cursor < text.length) {
        if (text[cursor] === '`') {
          let otherRun = 1;
          while (text[cursor + otherRun] === '`') otherRun += 1;
          if (otherRun === run) {
            close = cursor;
            break;
          }
          cursor += otherRun;
          continue;
        }
        cursor += 1;
      }
      if (close >= 0) {
        out += blankSegment(text.slice(index, close + run));
        index = close + run;
        continue;
      }
      out += text.slice(index, index + run);
      index += run;
      continue;
    }
    if (text.startsWith('<!--', index)) {
      const close = text.indexOf('-->', index + 4);
      if (close >= 0) {
        out += blankSegment(text.slice(index, close + 3));
        index = close + 3;
        continue;
      }
      out += blankSegment(text.slice(index));
      break;
    }
    out += ch;
    index += 1;
  }
  return out;
}

function maskSpans(text: string, spans: ReadonlyArray<{ start: number; end: number }>): string {
  if (!spans.length) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const span of sorted) {
    if (span.start < cursor) continue;
    out += text.slice(cursor, span.start) + blankSegment(text.slice(span.start, span.end));
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

/* ----------------------------------------------------------- prose helpers */

function stripRawForProse(source: string): string {
  let text = maskCodeAndComments(source);
  text = text.replace(/^[ \t]*\[[^\]]+\]:[^\n]*$/gm, ' ');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  text = text.replace(/<[^>]*>/g, ' ');
  text = text.replace(/https?:\/\/\S+/gi, ' ');
  return text;
}

function collectProseText(nodes: DocNode[] | undefined, out: string[]): void {
  for (const node of nodes ?? []) {
    if (
      node.type === NODE.codeBlock ||
      node.type === NODE.mdxImport ||
      node.type === NODE.image ||
      node.type === NODE.horizontalRule
    ) {
      continue;
    }
    if (node.type === NODE.text) {
      if ((node.marks ?? []).some((mark) => mark.type === MARK.code)) continue;
      if (typeof node.text === 'string') out.push(node.text);
      continue;
    }
    if (node.type === NODE.mdxBlock) {
      const source = typeof node.attrs?.source === 'string' ? node.attrs.source : '';
      out.push(stripRawForProse(source));
      continue;
    }
    if (node.type === NODE.hardBreak) {
      out.push(' ');
      continue;
    }
    if (node.content?.length) collectProseText(node.content, out);
  }
}

function collectParagraphTexts(nodes: DocNode[] | undefined, out: string[]): void {
  for (const node of nodes ?? []) {
    if (node.type === NODE.paragraph) {
      out.push(plainText(node));
      continue;
    }
    if (node.content?.length) collectParagraphTexts(node.content, out);
  }
}

function hasBodyContent(document: EditorDocument): boolean {
  let found = false;
  const visit = (nodes: DocNode[] | undefined): void => {
    for (const node of nodes ?? []) {
      if (found) return;
      if (node.type === NODE.text) {
        if ((node.text ?? '').trim()) found = true;
      } else if (node.type === NODE.image || node.type === NODE.horizontalRule) {
        found = true;
      } else if (node.type === NODE.codeBlock) {
        if (plainText(node).trim()) found = true;
      } else if (node.type === NODE.mdxImport) {
        continue;
      } else if (node.type === NODE.mdxBlock) {
        const source = typeof node.attrs?.source === 'string' ? node.attrs.source : '';
        if (source.replace(/<!--[\s\S]*?-->/g, '').trim()) found = true;
      } else if (node.content?.length) {
        visit(node.content);
      }
    }
  };
  visit(document.content);
  return found;
}

function fallbackScalar(frontmatter: string, key: string): string {
  const match = new RegExp('^' + escapeRegExp(key) + ':[ \\t]*(.*)$', 'm').exec(frontmatter);
  if (!match) return '';
  let value = match[1].trim();
  if (!value || /^[|>][+-]?\d*$/.test(value)) return '';
  const quoted =
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")));
  if (!quoted) value = value.replace(/\s+#.*$/, '').trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1);
  }
  return value;
}

/* --------------------------------------------------------------- path utils */

function resolveRepoAsset(pagePath: string, src: string): string | null {
  const raw = src.trim();
  if (!raw) return null;
  const unwrapped = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1).trim() : raw;
  const suffixIndex = unwrapped.search(/[?#]/);
  const rawPath = suffixIndex >= 0 ? unwrapped.slice(0, suffixIndex) : unwrapped;
  if (!rawPath || rawPath.startsWith('/')) return null;
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  return repoPathForAsset(pagePath, decoded);
}

function folderOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index > 0 ? path.slice(0, index) : '';
}

function baseName(path: string): string {
  const index = path.lastIndexOf('/');
  return index >= 0 ? path.slice(index + 1) : path;
}

function titleFallback(path: string): string {
  const name = baseName(path).replace(/\.(mdx?|markdown)$/i, '');
  return name || path;
}

/** True for directory index pages and top-level root pages (site home / single-segment routes). */
export function isIndexOrRootNode(node: Pick<GraphNode, 'path' | 'route'>): boolean {
  if (/^index\.(mdx?|markdown)$/i.test(baseName(node.path))) return true;
  const route = node.route || '';
  if (route === '' || route === '/') return true;
  return /^\/[^/]+\/$/.test(route);
}

function buildRouteMap(pages: readonly IntelligencePage[], contentRoot: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const page of pages) {
    const route = pageRoute(page.path, contentRoot).toLowerCase();
    if (!map.has(route)) map.set(route, page.path);
  }
  return map;
}

/* ------------------------------------------------------------- page analysis */

const NON_IMAGE_SRC_TAGS = new Set(['iframe', 'video', 'audio', 'source', 'script', 'link', 'embed', 'object', 'track']);

function analyzePage(page: IntelligencePage, ctx: AnalysisContext, collectHealth: boolean): PageAnalysis {
  const path = page.path;
  const rawText = typeof page.text === 'string' ? page.text : '';
  const split = splitPage(rawText);
  const withoutBom = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const normalizedText = withoutBom.replace(/\r\n/g, '\n');
  const rawLines = normalizedText.split('\n');
  const bodyStartLine = split.hasFrontmatter
    ? 2 + (split.frontmatter ? split.frontmatter.split('\n').length : 0) + 1
    : 1;
  const bodyText = split.body;
  const bodyLineStarts: number[] = [0];
  for (let index = 0; index < bodyText.length; index += 1) {
    if (bodyText[index] === '\n') bodyLineStarts.push(index + 1);
  }
  const lineForBodyOffset = (offset: number): number => {
    let low = 0;
    let high = bodyLineStarts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (bodyLineStarts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return bodyStartLine + low;
  };
  const findLine = (needle: string): number | undefined => {
    const want = needle.trim();
    if (!want) return undefined;
    for (let index = Math.max(0, bodyStartLine - 1); index < rawLines.length; index += 1) {
      if (rawLines[index].includes(want)) return index + 1;
    }
    return undefined;
  };

  let document: EditorDocument = emptyBody(split.eol);
  let meta: PageMeta = emptyMeta();
  let frontmatterError: string | null = null;
  let frontmatterData: Record<string, unknown> = {};
  let titleInvalid = false;
  let descriptionInvalid = false;
  let parsed = false;

  if (collectHealth && split.hasFrontmatter) {
    const problem = validateFrontmatterText(split.frontmatter);
    if (problem) frontmatterError = problem;
  }
  if (!frontmatterError) {
    try {
      const snapshot = parsePage(rawText);
      document = snapshot.document;
      meta = snapshot.meta;
      parsed = true;
    } catch (err) {
      frontmatterError = errorMessage(err);
    }
  }
  if (parsed && collectHealth && split.hasFrontmatter && split.frontmatter.trim()) {
    try {
      frontmatterData = parseFrontmatter(split.frontmatter);
    } catch (err) {
      frontmatterError = errorMessage(err);
      parsed = false;
    }
  }
  if (!parsed) {
    if (!frontmatterError) frontmatterError = 'Frontmatter could not be parsed.';
    try {
      document = parseBody(split.body, split.eol);
    } catch {
      document = emptyBody(split.eol);
    }
    meta = {
      ...emptyMeta(),
      title: fallbackScalar(split.frontmatter, 'title'),
      description: fallbackScalar(split.frontmatter, 'description'),
    };
    frontmatterData = {};
  } else if (collectHealth) {
    for (const key of ['title', 'description'] as const) {
      if (!Object.prototype.hasOwnProperty.call(frontmatterData, key)) continue;
      const value = frontmatterData[key];
      if (value === null || value === undefined) continue;
      if (!(typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) {
        if (key === 'title') titleInvalid = true;
        else descriptionInvalid = true;
      }
    }
  }

  const title = meta.title.trim();
  const description = meta.description.trim();
  const displayTitle = title || titleFallback(path);
  const route = pageRoute(path, ctx.contentRoot);
  const folder = folderOf(path);
  const defaultProject = projectSlugFromContentPath(path, ctx.contentRoot) ?? '';
  const headings = collectOutlineHeadings(document);
  const words = computeDocumentStats(document).words;
  const hasContent = hasBodyContent(document);

  // Heading line numbers (search the raw body, matching parsed headings in order).
  const headingLines: HeadingLine[] = [];
  {
    let cursor = bodyStartLine - 1;
    const used = new Set<number>();
    for (const heading of headings) {
      let found: number | undefined;
      const wanted = normalizeWhitespace(heading.text);
      for (let pass = 0; pass < 2 && found === undefined; pass += 1) {
        const start = pass === 0 ? cursor : Math.max(0, bodyStartLine - 1);
        for (let index = start; index < rawLines.length; index += 1) {
          if (used.has(index)) continue;
          const line = rawLines[index];
          if (pass === 0) {
            const match = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(line);
            if (!match) continue;
            const lineText = match[2].replace(/[ \t]+#+[ \t]*$/, '').trim();
            if (
              lineText === heading.text ||
              normalizeWhitespace(lineText.replace(/[*_`~]/g, '')) === wanted ||
              (wanted !== '' && normalizeWhitespace(lineText).includes(wanted))
            ) {
              found = index;
              break;
            }
          } else if (wanted !== '' && line.includes(heading.text)) {
            found = index;
            break;
          }
        }
      }
      if (found !== undefined) {
        used.add(found);
        cursor = found + 1;
      }
      headingLines.push({ ...heading, ...(found !== undefined ? { line: found + 1 } : {}) });
    }
  }

  const sectionAtLine = (line: number | undefined): string | undefined => {
    if (line === undefined) return undefined;
    let section: string | undefined;
    for (const heading of headingLines) {
      if (heading.line === undefined) continue;
      if (heading.line <= line) section = heading.text;
      else break;
    }
    return section;
  };

  const edges: EdgeDraft[] = [];
  const externalLinks: ExternalDraft[] = [];
  const linkFindings: LinkFinding[] = [];
  const imageFindings: ImageFinding[] = [];
  const seenLinkFindings = new Set<string>();
  const seenImageFindings = new Set<string>();

  const addLinkFinding = (code: LinkFinding['code'], raw: string, line?: number, section?: string): void => {
    const key = code + '\u0000' + raw;
    if (seenLinkFindings.has(key)) return;
    seenLinkFindings.add(key);
    const finding: LinkFinding = { code, raw };
    if (line !== undefined) finding.line = line;
    if (section) finding.section = section;
    linkFindings.push(finding);
  };
  const addImageFinding = (finding: ImageFinding): void => {
    const key = finding.code + '\u0000' + finding.raw + '\u0000' + (finding.reason ?? '');
    if (seenImageFindings.has(key)) return;
    seenImageFindings.add(key);
    imageFindings.push(finding);
  };
  const edgeLocation = (line?: number, section?: string): { line?: number; section?: string } => {
    const out: { line?: number; section?: string } = {};
    if (line !== undefined) out.line = line;
    if (section) out.section = section;
    return out;
  };

  const handleLinkTarget = (
    rawHref: string,
    section: string | undefined,
    origin: 'link' | 'reference',
    explicitLine?: number
  ): void => {
    const href = rawHref.trim();
    if (!href) return;
    const line = explicitLine ?? findLine(href);
    const check = checkLinkHref(href);
    if (!check.href) {
      addLinkFinding('unsafe-link', href, line, section);
      return;
    }
    const compact = compactUrl(href);
    const scheme = schemeOf(compact);
    if (scheme === 'http' || scheme === 'https') {
      externalLinks.push({ target: href, targetRaw: href, kind: 'link', ...edgeLocation(line, section) });
      return;
    }
    if (scheme) return; // mailto: and tel: are allowed by policy but are not graph edges.
    if (compact.startsWith('#') || compact.startsWith('?')) return;
    const targetRoute = resolveInternalRoute(href, route, ctx.siteBase);
    if (targetRoute) {
      const targetPath = ctx.routeToPath.get(targetRoute.toLowerCase());
      if (targetPath) {
        edges.push({
          kind: origin === 'reference' ? 'reference' : 'link',
          target: targetPath,
          targetRaw: href,
          ...edgeLocation(line, section),
        });
      } else {
        edges.push({ kind: 'broken', target: '', targetRaw: href, ...edgeLocation(line, section) });
        addLinkFinding('broken-link', href, line, section);
      }
      return;
    }
    const repoPath = resolveRepoAsset(path, href);
    if (repoPath) {
      edges.push({
        kind: origin === 'reference' ? 'reference' : 'link',
        target: repoPath,
        targetRaw: href,
        ...edgeLocation(line, section),
      });
    }
  };

  const handleImage = (rawSrc: string, section: string | undefined, explicitLine?: number): void => {
    const src = rawSrc.trim();
    if (!src) return;
    const line = explicitLine ?? findLine(src);
    const check = checkImageSrc(src);
    if (check.kind === 'empty') {
      addImageFinding({ code: 'broken-image', raw: src, reason: 'empty', ...edgeLocation(line, section) });
      return;
    }
    if (check.kind === 'blocked' || check.kind === 'protocol-relative') {
      addImageFinding({ code: 'unsafe-image', raw: src, ...edgeLocation(line, section) });
      return;
    }
    if (check.kind === 'remote') {
      externalLinks.push({ target: src, targetRaw: src, kind: 'image', ...edgeLocation(line, section) });
      return;
    }
    if (check.kind === 'absolute') {
      edges.push({ kind: 'image', target: src, targetRaw: src, ...edgeLocation(line, section) });
      return;
    }
    const repoPath = resolveRepoAsset(path, src);
    if (!repoPath) {
      edges.push({ kind: 'image', target: '', targetRaw: src, missing: true, ...edgeLocation(line, section) });
      addImageFinding({ code: 'broken-image', raw: src, reason: 'unresolved', ...edgeLocation(line, section) });
      return;
    }
    const missing = ctx.knownImagePaths !== null && !ctx.knownImagePaths.has(normalizeRepoKey(repoPath));
    edges.push({
      kind: 'image',
      target: repoPath,
      targetRaw: src,
      ...(missing ? { missing: true } : {}),
      ...edgeLocation(line, section),
    });
    if (missing) {
      addImageFinding({
        code: 'broken-image',
        raw: src,
        reason: 'missing',
        repoPath,
        ...edgeLocation(line, section),
      });
    }
  };

  const handleRawBlock = (source: string, section: string | undefined): void => {
    const masked = maskCodeAndComments(source);
    const imageSpans: Array<{ start: number; end: number }> = [];
    // Destination allows one level of balanced parentheses, e.g. javascript:alert(1).
    const imageRe = /!\[[^\]]*\]\(\s*(?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
    let match: RegExpExecArray | null;
    while ((match = imageRe.exec(masked))) {
      const target = (match[1] ?? match[2] ?? '').trim();
      imageSpans.push({ start: match.index, end: imageRe.lastIndex });
      if (target) handleImage(target, section);
    }
    const withoutImages = maskSpans(masked, imageSpans);
    const linkRe = /\[([^\]]*)\]\(\s*(?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
    while ((match = linkRe.exec(withoutImages))) {
      const target = (match[2] ?? match[3] ?? '').trim();
      if (target) handleLinkTarget(target, section, 'link');
    }
    const attrRe = /\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    while ((match = attrRe.exec(withoutImages))) {
      const name = match[1].toLowerCase();
      const value = (match[2] ?? match[3] ?? '').trim();
      if (!value) continue;
      if (name === 'src') {
        const before = withoutImages.slice(Math.max(0, match.index - 240), match.index);
        const tagMatch = /<\s*([A-Za-z][\w.:-]*)\b[^<>]*$/.exec(before);
        const tag = tagMatch ? tagMatch[1].toLowerCase() : '';
        if (NON_IMAGE_SRC_TAGS.has(tag)) continue;
        handleImage(value, section);
      } else {
        handleLinkTarget(value, section, 'link');
      }
    }
  };

  const seenMarkObjects = new WeakSet<object>();
  const visitNode = (node: DocNode, section: string | undefined): void => {
    if (node.type === NODE.image) {
      const src = typeof node.attrs?.src === 'string' ? node.attrs.src.trim() : '';
      if (src) handleImage(src, section);
      return;
    }
    if (node.type === NODE.mdxBlock) {
      const source = typeof node.attrs?.source === 'string' ? node.attrs.source : '';
      if (source) handleRawBlock(source, section);
      return;
    }
    if (node.type === NODE.mdxImport || node.type === NODE.codeBlock) return;
    if (node.type === NODE.text) {
      for (const mark of node.marks ?? []) {
        if (mark.type !== MARK.link || seenMarkObjects.has(mark)) continue;
        seenMarkObjects.add(mark);
        const href = typeof mark.attrs?.href === 'string' ? mark.attrs.href.trim() : '';
        if (href) handleLinkTarget(href, section, 'link');
      }
      return;
    }
    for (const child of node.content ?? []) visitNode(child, section);
  };

  let currentSection: string | undefined;
  for (const block of document.content ?? []) {
    if (block.type === NODE.heading) {
      const text = normalizeWhitespace(plainText(block));
      if (text) currentSection = text;
    }
    visitNode(block, currentSection);
  }

  // Reference-style links/images, including definitions preserved inside raw MDX blocks.
  {
    const maskedBody = maskCodeAndComments(bodyText);
    const definitions = new Map<string, string>();
    const definitionSpans: Array<{ start: number; end: number }> = [];
    const defRe = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))/gm;
    let match: RegExpExecArray | null;
    while ((match = defRe.exec(maskedBody))) {
      const id = normalizeReferenceId(match[1]);
      const target = (match[2] ?? match[3] ?? '').trim();
      if (id && target && !definitions.has(id)) definitions.set(id, target);
      definitionSpans.push({ start: match.index, end: defRe.lastIndex });
    }
    if (definitions.size) {
      const scan = maskSpans(maskedBody, definitionSpans);
      const fullRe = /(!?)\[([^\]]*)\]\[([^\]]*)\]/g;
      while ((match = fullRe.exec(scan))) {
        const target = definitions.get(normalizeReferenceId(match[3] || match[2]));
        if (!target) continue;
        const line = lineForBodyOffset(match.index);
        const section = sectionAtLine(line);
        if (match[1] === '!') handleImage(target, section, line);
        else handleLinkTarget(target, section, 'reference', line);
      }
      const shortcutRe = /(?<![!\\\]\[])\[([^\]\n]+)\](?![(\[:])/g;
      while ((match = shortcutRe.exec(scan))) {
        const target = definitions.get(normalizeReferenceId(match[1]));
        if (!target) continue;
        const line = lineForBodyOffset(match.index);
        handleLinkTarget(target, sectionAtLine(line), 'reference', line);
      }
      const imageShortcutRe = /!\[([^\]\n]+)\](?![(\[:])/g;
      while ((match = imageShortcutRe.exec(scan))) {
        const target = definitions.get(normalizeReferenceId(match[1]));
        if (!target) continue;
        const line = lineForBodyOffset(match.index);
        handleImage(target, sectionAtLine(line), line);
      }
    }
  }

  const sharedBlocks: string[] = [];
  {
    const seen = new Set<string>();
    const sharedRe = /data-shared-block[ \t]*=[ \t]*["']([^"']+)["']/g;
    let match: RegExpExecArray | null;
    while ((match = sharedRe.exec(normalizedText))) {
      const id = match[1].trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        sharedBlocks.push(id);
      }
    }
  }

  const proseParts: string[] = [];
  collectProseText(document.content, proseParts);

  let validationIssues: ValidationIssue[] = [];
  if (collectHealth) {
    try {
      validationIssues = validatePage(document, meta);
    } catch (err) {
      validationIssues = [{ level: 'error', message: 'Validation failed: ' + errorMessage(err) }];
    }
  }

  return {
    page,
    path,
    split,
    document,
    meta,
    title,
    description,
    displayTitle,
    titleInvalid,
    descriptionInvalid,
    frontmatterError,
    headings: headingLines,
    words,
    hasBodyContent: hasContent,
    edges,
    externalLinks,
    linkFindings,
    imageFindings,
    sharedBlocks,
    proseText: proseParts.join('\n'),
    validationIssues,
    defaultProject,
    folder,
    route,
    rawLines,
    bodyStartLine,
  };
}

/* -------------------------------------------------------------- graph build */

function buildGraphFromAnalyses(
  analyses: readonly PageAnalysis[],
  options: { projectOf?: (path: string) => string | null }
): DocumentGraph {
  const nodes: GraphNode[] = [];
  const nodeByPath = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const externalLinks: ExternalGraphLink[] = [];
  const sharedBlockMap = new Map<string, string[]>();
  let edgeSeq = 0;
  let externalSeq = 0;

  for (const analysis of analyses) {
    const project = options.projectOf
      ? (options.projectOf(analysis.path) ?? '')
      : analysis.defaultProject;
    const node: GraphNode = {
      id: analysis.path,
      path: analysis.path,
      title: analysis.displayTitle,
      description: analysis.description,
      project,
      folder: analysis.folder,
      inbound: 0,
      outbound: 0,
      words: analysis.words,
      issues: 0,
      route: analysis.route,
      headings: analysis.headings.map((heading) => ({ level: heading.level, text: heading.text })),
      externalOutbound: analysis.externalLinks.length,
    };
    nodes.push(node);
    nodeByPath.set(analysis.path, node);

    for (const draft of analysis.edges) {
      edgeSeq += 1;
      edges.push({
        id: analysis.path + '#e' + edgeSeq,
        source: analysis.path,
        target: draft.target,
        targetRaw: draft.targetRaw,
        kind: draft.kind,
        ...(draft.line !== undefined ? { line: draft.line } : {}),
        ...(draft.section ? { section: draft.section } : {}),
        external: false,
        ...(draft.missing ? { missing: true } : {}),
      });
    }
    for (const external of analysis.externalLinks) {
      externalSeq += 1;
      externalLinks.push({
        id: analysis.path + '#x' + externalSeq,
        source: analysis.path,
        target: external.target,
        targetRaw: external.targetRaw,
        kind: external.kind,
        ...(external.line !== undefined ? { line: external.line } : {}),
        ...(external.section ? { section: external.section } : {}),
        external: true,
      });
    }
    for (const blockId of analysis.sharedBlocks) {
      const pages = sharedBlockMap.get(blockId);
      if (pages) pages.push(analysis.path);
      else sharedBlockMap.set(blockId, [analysis.path]);
    }
  }

  const outCounts = new Map<string, number>();
  const inCounts = new Map<string, number>();
  for (const edge of edges) {
    outCounts.set(edge.source, (outCounts.get(edge.source) ?? 0) + 1);
    if (edge.target && edge.target !== edge.source && nodeByPath.has(edge.target)) {
      inCounts.set(edge.target, (inCounts.get(edge.target) ?? 0) + 1);
    }
  }
  for (const node of nodes) {
    node.outbound = outCounts.get(node.path) ?? 0;
    node.inbound = inCounts.get(node.path) ?? 0;
  }

  const sharedBlocks: Record<string, string[]> = {};
  for (const blockId of [...sharedBlockMap.keys()].sort((a, b) => a.localeCompare(b))) {
    sharedBlocks[blockId] = (sharedBlockMap.get(blockId) ?? []).slice().sort((a, b) => a.localeCompare(b));
  }

  return { nodes, edges, externalLinks, sharedBlocks };
}

export function buildDocumentGraph(pages: IntelligencePage[], options: GraphOptions): DocumentGraph {
  const sorted = [...pages].sort((a, b) => a.path.localeCompare(b.path));
  const routeToPath = buildRouteMap(sorted, options.contentRoot);
  const knownImagePaths = options.imagePaths ? new Set(options.imagePaths.map(normalizeRepoKey)) : null;
  const ctx: AnalysisContext = {
    contentRoot: options.contentRoot,
    siteBase: options.siteBase,
    routeToPath,
    knownImagePaths,
  };
  const analyses = sorted.map((page) => analyzePage(page, ctx, false));
  return buildGraphFromAnalyses(analyses, options.projectOf ? { projectOf: options.projectOf } : {});
}

/* ----------------------------------------------------------- graph queries */

export type Backlink = GraphEdge & { sourceTitle: string };

/** Incoming edges that resolve to `path` from other pages, annotated with source titles. */
export function getBacklinks(graph: DocumentGraph, path: string): Backlink[] {
  const titles = new Map(graph.nodes.map((node) => [node.path, node.title]));
  return graph.edges
    .filter((edge) => edge.target === path && edge.source !== path)
    .map((edge) => ({ ...edge, sourceTitle: titles.get(edge.source) ?? edge.source }))
    .sort((a, b) => a.source.localeCompare(b.source) || (a.line ?? 0) - (b.line ?? 0));
}

/** All internal edges originating from `path` (links, references, broken links, images). */
export function getOutgoing(graph: DocumentGraph, path: string): GraphEdge[] {
  return graph.edges.filter((edge) => edge.source === path);
}

/** Nodes with no inbound links; index and top-level root pages are excluded unless `includeIndex` is true. */
export function getOrphanNodes(graph: DocumentGraph, includeIndex = false): GraphNode[] {
  return graph.nodes
    .filter((node) => node.inbound === 0 && (includeIndex || !isIndexOrRootNode(node)))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export interface RelatedDocument {
  path: string;
  title: string;
  score: number;
  /** True when this related page links to the requested page. */
  inbound: boolean;
  /** True when the requested page links to this related page. */
  outbound: boolean;
  sharedTargets: string[];
  reasons: string[];
}

/**
 * Documents related to `path`: direct inbound/outbound links, pages sharing
 * outbound targets (pages or assets), and pages co-linked from the same source.
 */
export function getRelatedDocuments(graph: DocumentGraph, path: string): RelatedDocument[] {
  const nodeByPath = new Map(graph.nodes.map((node) => [node.path, node]));
  const edges = graph.edges ?? [];
  const outboundTargets = new Map<string, Set<string>>();
  const inboundSources = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (!edge.target || edge.target === edge.source) continue;
    let targets = outboundTargets.get(edge.source);
    if (!targets) {
      targets = new Set<string>();
      outboundTargets.set(edge.source, targets);
    }
    targets.add(edge.target);
    if (nodeByPath.has(edge.target)) {
      let sources = inboundSources.get(edge.target);
      if (!sources) {
        sources = new Set<string>();
        inboundSources.set(edge.target, sources);
      }
      sources.add(edge.source);
    }
  }
  const myTargets = outboundTargets.get(path) ?? new Set<string>();
  const myInbound = inboundSources.get(path) ?? new Set<string>();

  interface Entry {
    path: string;
    title: string;
    score: number;
    inbound: boolean;
    outbound: boolean;
    sharedTargets: Set<string>;
    sharedInbound: Set<string>;
    reasons: string[];
  }
  const entries = new Map<string, Entry>();
  const ensure = (candidate: string): Entry => {
    let entry = entries.get(candidate);
    if (!entry) {
      entry = {
        path: candidate,
        title: nodeByPath.get(candidate)?.title ?? titleFallback(candidate),
        score: 0,
        inbound: false,
        outbound: false,
        sharedTargets: new Set<string>(),
        sharedInbound: new Set<string>(),
        reasons: [],
      };
      entries.set(candidate, entry);
    }
    return entry;
  };

  for (const target of myTargets) {
    if (target === path || !nodeByPath.has(target)) continue;
    const entry = ensure(target);
    if (!entry.outbound) {
      entry.outbound = true;
      entry.score += 3;
      entry.reasons.push('Linked from this page');
    }
  }
  for (const source of myInbound) {
    if (source === path) continue;
    const entry = ensure(source);
    if (!entry.inbound) {
      entry.inbound = true;
      entry.score += 3;
      entry.reasons.push('Links to this page');
    }
  }
  for (const node of graph.nodes) {
    const candidate = node.path;
    if (candidate === path) continue;
    const candidateTargets = outboundTargets.get(candidate) ?? new Set<string>();
    const candidateInbound = inboundSources.get(candidate) ?? new Set<string>();
    const entry = ensure(candidate);
    const sharedTargets: string[] = [];
    for (const target of myTargets) {
      if (target === candidate || target === path) continue;
      if (candidateTargets.has(target)) sharedTargets.push(target);
    }
    if (sharedTargets.length) {
      for (const target of sharedTargets) entry.sharedTargets.add(target);
      entry.score += sharedTargets.length;
      entry.reasons.push('Shares ' + sharedTargets.length + ' target(s)');
    }
    let sharedInboundCount = 0;
    for (const source of myInbound) {
      if (source === candidate || source === path) continue;
      if (candidateInbound.has(source)) sharedInboundCount += 1;
    }
    if (sharedInboundCount > 0) {
      entry.score += 2 * sharedInboundCount;
      entry.reasons.push('Co-linked from ' + sharedInboundCount + ' page(s)');
    }
  }

  return [...entries.values()]
    .filter((entry) => entry.score > 0)
    .map((entry) => ({
      path: entry.path,
      title: entry.title,
      score: entry.score,
      inbound: entry.inbound,
      outbound: entry.outbound,
      sharedTargets: [...entry.sharedTargets].sort((a, b) => a.localeCompare(b)),
      reasons: entry.reasons,
    }))
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
}

export interface GraphFilter {
  query?: string;
  project?: string;
  folder?: string;
  edgeKind?: GraphEdgeKind | 'all';
  orphansOnly?: boolean;
  limit?: number;
}

/**
 * Filter the graph for search/browsing. Node filters are combined with AND.
 * When `edgeKind` is given, nodes are limited to those incident to an edge of
 * that kind and only matching edges (and external links of a matching kind) are
 * returned. `limit` applies to the sorted node list after all other filters.
 */
export function filterGraph(graph: DocumentGraph, filter: GraphFilter = {}): DocumentGraph {
  const query = (filter.query ?? '').trim().toLowerCase();
  const tokens = query.split(/\s+/).filter(Boolean);
  const project = filter.project?.trim();
  const folder = filter.folder?.trim().replace(/\/+$/, '');
  const edgeKind = filter.edgeKind && filter.edgeKind !== 'all' ? filter.edgeKind : undefined;
  const edges = graph.edges ?? [];
  const allNodePaths = new Set(graph.nodes.map((node) => node.path));
  const orphanSet = filter.orphansOnly ? new Set(getOrphanNodes(graph).map((node) => node.path)) : null;
  let incident: Set<string> | null = null;
  if (edgeKind) {
    incident = new Set<string>();
    for (const edge of edges) {
      if (edge.kind !== edgeKind) continue;
      incident.add(edge.source);
      if (edge.target) incident.add(edge.target);
    }
  }

  let nodes = graph.nodes.filter((node) => {
    if (project && node.project !== project) return false;
    if (folder && !(node.folder === folder || node.folder.startsWith(folder + '/'))) return false;
    if (orphanSet && !orphanSet.has(node.path)) return false;
    if (incident && !incident.has(node.path)) return false;
    if (tokens.length) {
      const haystack = [
        node.title,
        node.path,
        node.description,
        node.route,
        node.project,
        node.folder,
        ...node.headings.map((heading) => heading.text),
      ]
        .join('\n')
        .toLowerCase();
      if (!tokens.every((token) => haystack.includes(token))) return false;
    }
    return true;
  });
  nodes = nodes.sort((a, b) => a.path.localeCompare(b.path));
  if (typeof filter.limit === 'number' && Number.isFinite(filter.limit)) {
    nodes = nodes.slice(0, Math.max(0, Math.floor(filter.limit)));
  }
  const kept = new Set(nodes.map((node) => node.path));
  const filteredEdges = edges.filter(
    (edge) =>
      kept.has(edge.source) &&
      (!edgeKind || edge.kind === edgeKind) &&
      (!allNodePaths.has(edge.target) || kept.has(edge.target))
  );
  const externalLinks = (graph.externalLinks ?? []).filter(
    (link) => kept.has(link.source) && (!edgeKind || link.kind === edgeKind)
  );
  const sharedBlocks: Record<string, string[]> = {};
  for (const [blockId, pages] of Object.entries(graph.sharedBlocks ?? {})) {
    const keptPages = pages.filter((pagePath) => kept.has(pagePath));
    if (keptPages.length) sharedBlocks[blockId] = keptPages;
  }
  return {
    nodes,
    edges: filteredEdges,
    externalLinks,
    sharedBlocks,
    ...(graph.generatedAt !== undefined ? { generatedAt: graph.generatedAt } : {}),
  };
}

export interface ProjectGraphStats {
  pages: number;
  words: number;
  orphans: number;
  brokenLinks: number;
}

export interface GraphStats {
  pages: number;
  edges: number;
  links: number;
  references: number;
  images: number;
  brokenLinks: number;
  externalLinks: number;
  orphans: number;
  projects: number;
  folders: number;
  words: number;
  byProject: Record<string, ProjectGraphStats>;
}

export function graphStats(graph: DocumentGraph): GraphStats {
  const nodes = graph.nodes;
  const edges = graph.edges ?? [];
  const counts: Record<GraphEdgeKind, number> = { link: 0, image: 0, reference: 0, broken: 0 };
  for (const edge of edges) counts[edge.kind] += 1;
  const orphanPaths = new Set(getOrphanNodes(graph).map((node) => node.path));
  const projectByPath = new Map(nodes.map((node) => [node.path, node.project]));
  const projects = new Map<string, ProjectGraphStats>();
  let words = 0;
  for (const node of nodes) {
    words += node.words;
    let entry = projects.get(node.project);
    if (!entry) {
      entry = { pages: 0, words: 0, orphans: 0, brokenLinks: 0 };
      projects.set(node.project, entry);
    }
    entry.pages += 1;
    entry.words += node.words;
    if (orphanPaths.has(node.path)) entry.orphans += 1;
  }
  for (const edge of edges) {
    if (edge.kind !== 'broken') continue;
    const entry = projects.get(projectByPath.get(edge.source) ?? '');
    if (entry) entry.brokenLinks += 1;
  }
  const byProject: Record<string, ProjectGraphStats> = {};
  for (const key of [...projects.keys()].sort((a, b) => a.localeCompare(b))) {
    byProject[key] = projects.get(key) as ProjectGraphStats;
  }
  return {
    pages: nodes.length,
    edges: edges.length,
    links: counts.link,
    references: counts.reference,
    images: counts.image,
    brokenLinks: counts.broken,
    externalLinks: (graph.externalLinks ?? []).length,
    orphans: orphanPaths.size,
    projects: projects.size,
    folders: new Set(nodes.map((node) => node.folder)).size,
    words,
    byProject,
  };
}

/* ------------------------------------------------------------ health checks */

export function severityRank(severity: HealthSeverity): number {
  return severity === 'error' ? 0 : severity === 'warning' ? 1 : 2;
}

export function healthSummary(issues: readonly HealthIssue[]): HealthCounts {
  let errors = 0;
  let warnings = 0;
  let info = 0;
  const byCode: Record<string, number> = {};
  for (const issue of issues) {
    if (issue.severity === 'error') errors += 1;
    else if (issue.severity === 'warning') warnings += 1;
    else info += 1;
    byCode[issue.code] = (byCode[issue.code] ?? 0) + 1;
  }
  const sortedCodes: Record<string, number> = {};
  for (const code of Object.keys(byCode).sort((a, b) => a.localeCompare(b))) sortedCodes[code] = byCode[code];
  return { total: issues.length, errors, warnings, info, byCode: sortedCodes };
}

function frontmatterKeyLine(analysis: Pick<PageAnalysis, 'rawLines' | 'bodyStartLine'>, key: string): number | undefined {
  const pattern = new RegExp('^[ \\t]*' + escapeRegExp(key) + '[ \\t]*:');
  const limit = Math.min(analysis.rawLines.length, Math.max(0, analysis.bodyStartLine - 1));
  for (let index = 0; index < limit; index += 1) {
    if (pattern.test(analysis.rawLines[index])) return index + 1;
  }
  return undefined;
}

interface ValidationMapping {
  code: string;
  suggestion: string;
  fixable?: boolean;
  fix?: HealthFix;
}

/** Map a validatePage message to a health code; null means this module already reports it. */
function classifyValidationMessage(message: string): ValidationMapping | null {
  if (message === 'A page needs a title.' || message === 'The document is empty.') return null;
  if (message.startsWith('A Heading 1 inside the page body')) return null;
  if (message.startsWith('Image source uses a blocked scheme') || message.startsWith('Image source uses a protocol-relative URL')) return null;
  if (message.startsWith('Link target is empty or uses a blocked scheme')) return null;
  if (message.startsWith('Description is longer than 200 characters')) {
    return {
      code: 'description-too-long',
      suggestion: 'Shorten the description to 200 characters or fewer so search results do not truncate it.',
      fixable: true,
      fix: { kind: 'shorten-description', description: 'Shorten the frontmatter description to 200 characters or fewer.' },
    };
  }
  if (message.startsWith('Sidebar order must be a whole number')) {
    return {
      code: 'invalid-sidebar-order',
      suggestion: 'Set sidebar.order to a whole number (for example 1) or remove it.',
      fixable: true,
      fix: { kind: 'fix-sidebar-order', description: 'Use a whole number for sidebar.order or delete the field.' },
    };
  }
  if (message.startsWith('Splash pages usually define a hero title and tagline')) {
    return {
      code: 'splash-hero-missing',
      suggestion: 'Add hero.title and hero.tagline to the frontmatter, or remove template: splash.',
      fixable: false,
    };
  }
  if (message.startsWith('Unknown callout kind:')) {
    return { code: 'invalid-callout', suggestion: 'Use one of the supported callout kinds: note, tip, caution or danger.', fixable: false };
  }
  if (message.startsWith('An embedded MDX block has no source')) {
    return { code: 'invalid-mdx-block', suggestion: 'Recreate the block in the source editor or remove it.', fixable: false };
  }
  if (message === 'An image has no source.') {
    return {
      code: 'image-missing-source',
      suggestion: 'Set a repository-relative src on the image or remove the image.',
      fixable: true,
      fix: { kind: 'fix-image', description: 'Add a valid image src.' },
    };
  }
  if (message.startsWith('Image is loaded from another site')) {
    return {
      code: 'remote-image',
      suggestion: 'Upload the image into the repository and reference it with a relative path so the site does not depend on another host.',
      fixable: false,
    };
  }
  if (message.startsWith('Image uses a public absolute path')) {
    return {
      code: 'absolute-image',
      suggestion: 'Move the image next to the page in an images/ folder and use a relative path such as ./images/name.png.',
      fixable: false,
    };
  }
  if (message.startsWith('Table rows have different column counts')) {
    return { code: 'table-columns', suggestion: 'Pad or remove cells so every table row has the same number of columns.', fixable: false };
  }
  if (message.startsWith('Merged table cells cannot be represented')) {
    return { code: 'table-merged-cells', suggestion: 'Use separate rows and columns instead of merged table cells.', fixable: false };
  }
  if (message.startsWith('Text colour is not a plain six-digit hex value')) {
    return { code: 'invalid-text-color', suggestion: 'Use a six-digit hex colour such as #112233, or remove the colour.', fixable: false };
  }
  if (message.startsWith('Save blocked:')) {
    return {
      code: 'roundtrip-failure',
      suggestion: 'Edit the affected block in the source editor so the Markdown round trip is lossless.',
      fixable: false,
    };
  }
  return { code: 'validation', suggestion: 'Review this page in the editor and resolve the validation message.', fixable: false };
}

function pageIssueDrafts(analysis: PageAnalysis): IssueDraft[] {
  const drafts: IssueDraft[] = [];
  const push = (draft: IssueDraft): void => {
    drafts.push(draft);
  };
  const path = analysis.path;

  if (analysis.frontmatterError) {
    push({
      severity: 'error',
      code: 'invalid-frontmatter',
      message: analysis.frontmatterError,
      path,
      line: 1,
      suggestion:
        'Fix the YAML inside the --- frontmatter fences (check quotes, colons and indentation), or rewrite the frontmatter in the source editor.',
      fixable: false,
    });
  }
  if (analysis.titleInvalid) {
    push({
      severity: 'error',
      code: 'invalid-frontmatter',
      message: 'Frontmatter "title" must be a single text value, not a list or mapping.',
      path,
      line: frontmatterKeyLine(analysis, 'title'),
      suggestion: 'Replace the title with a single line of text, for example: title: Getting started.',
      fixable: false,
    });
  }
  if (analysis.descriptionInvalid) {
    push({
      severity: 'error',
      code: 'invalid-frontmatter',
      message: 'Frontmatter "description" must be a single text value, not a list or mapping.',
      path,
      line: frontmatterKeyLine(analysis, 'description'),
      suggestion: 'Replace the description with a single sentence of text.',
      fixable: false,
    });
  }
  if (!analysis.title && !analysis.titleInvalid) {
    push({
      severity: 'error',
      code: 'missing-title',
      message: 'A page needs a title.',
      path,
      line: frontmatterKeyLine(analysis, 'title'),
      suggestion: 'Add a title field to the frontmatter, for example: title: Getting started.',
      fixable: true,
      fix: { kind: 'add-title', description: 'Add a unique title to the frontmatter.' },
    });
  }
  if (!analysis.description && !analysis.descriptionInvalid) {
    push({
      severity: 'warning',
      code: 'missing-description',
      message: 'The page has no description.',
      path,
      line: frontmatterKeyLine(analysis, 'description'),
      suggestion: 'Add a short description field to the frontmatter summarising what this page covers.',
      fixable: true,
      fix: { kind: 'add-description', description: 'Add a one-sentence description to the frontmatter.' },
    });
  }
  if (!analysis.hasBodyContent) {
    push({
      severity: 'warning',
      code: 'empty-page',
      message: 'The page has no body content.',
      path,
      suggestion: 'Add content to the page, or delete it if it is not needed.',
      fixable: true,
      fix: {
        kind: 'remove-empty-paragraph',
        description: 'Remove the placeholder paragraph and add real content, or delete the page if it is unused.',
      },
    });
  }

  let previousLevel = 1;
  for (const heading of analysis.headings) {
    if (heading.level === 1) {
      push({
        severity: 'warning',
        code: 'heading-level-1',
        message: 'A Heading 1 inside the page body duplicates the page title Starlight renders from frontmatter.',
        path,
        line: heading.line,
        section: heading.text,
        suggestion: 'Use Heading 2 for top-level sections; the page title is rendered from frontmatter.',
        fixable: true,
        fix: { kind: 'fix-heading', description: 'Change this Heading 1 to Heading 2.' },
      });
    }
    if (heading.level > previousLevel + 1) {
      push({
        severity: 'warning',
        code: 'heading-skip',
        message: 'Heading level jumps from H' + previousLevel + ' to H' + heading.level + ' at "' + heading.text + '".',
        path,
        line: heading.line,
        section: heading.text,
        suggestion: 'Use H' + (previousLevel + 1) + ' here or add the missing intermediate heading levels.',
        fixable: true,
        fix: { kind: 'fix-heading', description: 'Change this heading to H' + (previousLevel + 1) + ' or add the missing heading levels.' },
      });
    }
    previousLevel = heading.level;
  }

  const slugGroups = new Map<string, HeadingLine[]>();
  for (const heading of analysis.headings) {
    const slug = headingSlug(heading.text);
    const list = slugGroups.get(slug);
    if (list) list.push(heading);
    else slugGroups.set(slug, [heading]);
  }
  for (const [slug, list] of slugGroups) {
    if (list.length < 2) continue;
    push({
      severity: 'warning',
      code: 'duplicate-heading-id',
      message:
        'Duplicate heading id "' + slug + '" (' + list.length + ' headings share the text "' + list[0].text + '"). Rename one so anchors stay unambiguous.',
      path,
      line: list[1].line,
      section: list[0].text,
      suggestion: 'Rename one of the duplicate headings so their texts and anchor ids are unique.',
      fixable: true,
      fix: { kind: 'fix-heading', description: 'Rename one of the duplicate headings.' },
    });
  }

  for (const finding of analysis.linkFindings) {
    if (finding.code === 'unsafe-link') {
      push({
        severity: 'error',
        code: 'unsafe-link',
        message: 'Link target is empty or uses a blocked scheme: ' + finding.raw,
        path,
        line: finding.line,
        section: finding.section,
        suggestion:
          'Replace the link target with an https:// URL, a mailto:/tel: link or a relative path; javascript:, data:, file: and protocol-relative (//) targets are not allowed.',
        fixable: true,
        fix: { kind: 'fix-link', description: 'Replace the blocked link target with a safe https:// URL or a relative path.' },
      });
    } else {
      push({
        severity: 'error',
        code: 'broken-link',
        message: 'Internal link points to a page that does not exist: ' + finding.raw,
        path,
        line: finding.line,
        section: finding.section,
        suggestion: 'Point the link at an existing page route, fix the relative path, or create the missing page.',
        fixable: true,
        fix: { kind: 'fix-link', description: 'Update the href to an existing page or create the target page.' },
      });
    }
  }

  for (const finding of analysis.imageFindings) {
    if (finding.code === 'unsafe-image') {
      push({
        severity: 'error',
        code: 'unsafe-image',
        message: 'Image source uses a blocked scheme or protocol-relative URL: ' + finding.raw,
        path,
        line: finding.line,
        section: finding.section,
        suggestion:
          'Use a relative image path inside the repository (for example ./images/name.png) or an https:// URL; data:, javascript: and protocol-relative (//) sources are not allowed.',
        fixable: true,
        fix: { kind: 'fix-image', description: 'Replace the image source with a repository-relative path or an https:// URL.' },
      });
      continue;
    }
    let message: string;
    let suggestion: string;
    if (finding.reason === 'missing' && finding.repoPath) {
      message = 'Image reference not found in the repository: ' + finding.raw + ' (expected at ' + finding.repoPath + ').';
      suggestion = 'Upload the image to ' + finding.repoPath + ' or update src to an existing image.';
    } else if (finding.reason === 'empty') {
      message = 'Image has no usable source: ' + finding.raw;
      suggestion = 'Set a repository-relative image path (for example ./images/name.png) or remove the image.';
    } else {
      message = 'Image reference could not be resolved to a repository path: ' + finding.raw;
      suggestion = 'Use a relative path that stays inside the repository (for example ./images/name.png).';
    }
    push({
      severity: 'error',
      code: 'broken-image',
      message,
      path,
      line: finding.line,
      section: finding.section,
      suggestion,
      fixable: true,
      fix: { kind: 'fix-image', description: 'Upload the image to the expected repository path or update src to an existing image.' },
    });
  }

  for (const issue of analysis.validationIssues) {
    const mapped = classifyValidationMessage(issue.message);
    if (!mapped) continue;
    let line: number | undefined;
    if (mapped.code === 'description-too-long') line = frontmatterKeyLine(analysis, 'description');
    else if (mapped.code === 'invalid-sidebar-order') {
      line = frontmatterKeyLine(analysis, 'order') ?? frontmatterKeyLine(analysis, 'sidebar');
    }
    const draft: IssueDraft = {
      severity: issue.level === 'error' ? 'error' : 'warning',
      code: mapped.code,
      message: issue.message,
      path,
      suggestion: mapped.suggestion,
      fixable: mapped.fixable ?? false,
    };
    if (line !== undefined) draft.line = line;
    if (mapped.fix) draft.fix = mapped.fix;
    push(draft);
  }

  return drafts;
}

function duplicateMetaDrafts(scoped: readonly PageAnalysis[]): IssueDraft[] {
  const drafts: IssueDraft[] = [];
  const titles = new Map<string, PageAnalysis[]>();
  const descriptions = new Map<string, PageAnalysis[]>();
  for (const analysis of scoped) {
    if (analysis.title) {
      const key = normalizeWhitespace(analysis.title).toLowerCase();
      const list = titles.get(key);
      if (list) list.push(analysis);
      else titles.set(key, [analysis]);
    }
    if (analysis.description) {
      const key = normalizeWhitespace(analysis.description).toLowerCase();
      const list = descriptions.get(key);
      if (list) list.push(analysis);
      else descriptions.set(key, [analysis]);
    }
  }
  for (const list of titles.values()) {
    if (list.length < 2) continue;
    for (const analysis of list) {
      const others = list
        .filter((other) => other.path !== analysis.path)
        .map((other) => other.path)
        .sort((a, b) => a.localeCompare(b));
      drafts.push({
        severity: 'warning',
        code: 'duplicate-title',
        message: 'Duplicate title "' + analysis.title + '" is also used by: ' + others.join(', ') + '.',
        path: analysis.path,
        line: frontmatterKeyLine(analysis, 'title'),
        suggestion: 'Give each page a unique title so navigation, search results and links stay unambiguous.',
        fixable: false,
      });
    }
  }
  for (const list of descriptions.values()) {
    if (list.length < 2) continue;
    for (const analysis of list) {
      const others = list
        .filter((other) => other.path !== analysis.path)
        .map((other) => other.path)
        .sort((a, b) => a.localeCompare(b));
      drafts.push({
        severity: 'info',
        code: 'duplicate-description',
        message: 'Duplicate description is shared with: ' + others.join(', ') + '.',
        path: analysis.path,
        line: frontmatterKeyLine(analysis, 'description'),
        suggestion: 'Write a unique description for this page so search results and previews distinguish it.',
        fixable: false,
      });
    }
  }
  return drafts;
}

function orphanDrafts(scoped: readonly PageAnalysis[], graph: DocumentGraph): IssueDraft[] {
  const nodeByPath = new Map(graph.nodes.map((node) => [node.path, node]));
  const drafts: IssueDraft[] = [];
  for (const analysis of scoped) {
    const node = nodeByPath.get(analysis.path);
    if (!node || node.inbound > 0 || isIndexOrRootNode(node)) continue;
    drafts.push({
      severity: 'warning',
      code: 'orphan-page',
      message: 'Page has no inbound links from other documents (orphan).',
      path: analysis.path,
      suggestion: 'Link to this page from a relevant guide, index or navigation section, or remove it if it is obsolete.',
      fixable: true,
      fix: { kind: 'relink-page', description: 'Add a link to this page from a related document or index.' },
    });
  }
  return drafts;
}

function unusedAssetDrafts(
  analyses: readonly PageAnalysis[],
  options: HealthCheckOptions,
  scopeSlug: string | null
): IssueDraft[] {
  const inventory = options.assetsInventory;
  const imagePaths = options.imagePaths;
  if (!inventory && !imagePaths) return [];
  const root = options.contentRoot.replace(/\/+$/, '');
  const scopePrefix = scopeSlug ? root + '/' + scopeSlug + '/' : null;
  const inScope = (assetPath: string): boolean => !scopePrefix || assetPath.startsWith(scopePrefix);
  let assetPaths: string[];
  let isReferenced: (assetPath: string) => boolean;
  let isUncertain: (assetPath: string) => boolean;

  if (inventory) {
    assetPaths = [...new Set(inventory.paths.map(normalizeRepoKey).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const referenced = new Set<string>();
    for (const entry of Array.from(inventory.referenced)) referenced.add(normalizeRepoKey(entry));
    const uncertain = new Set<string>();
    for (const entry of inventory.uncertain ?? []) {
      const key = normalizeRepoKey(entry.path);
      if (key) uncertain.add(key);
    }
    isReferenced = (assetPath) => referenced.has(assetPath);
    isUncertain = (assetPath) => uncertain.has(assetPath);
  } else {
    assetPaths = [...new Set((imagePaths ?? []).map(normalizeRepoKey).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const pagesForIndex = analyses.map((analysis) => ({ path: analysis.path, text: analysis.page.text }));
    const references = assetReferenceIndex(pagesForIndex);
    const uncertainMap = assetUncertainReferences(pagesForIndex, assetPaths);
    isReferenced = (assetPath) => references.has(assetPath);
    isUncertain = (assetPath) => uncertainMap.has(assetPath);
  }

  const drafts: IssueDraft[] = [];
  for (const assetPath of assetPaths) {
    if (!inScope(assetPath)) continue;
    if (isReferenced(assetPath) || isUncertain(assetPath)) continue;
    drafts.push({
      severity: 'info',
      code: 'unused-asset',
      message: 'Asset is not referenced by any scanned page: ' + assetPath,
      path: assetPath,
      suggestion: 'Link the asset from a page, or delete it if it is no longer needed.',
      fixable: false,
    });
  }
  return drafts;
}

function finalizeIssues(drafts: readonly IssueDraft[]): HealthIssue[] {
  const seen = new Set<string>();
  const unique: IssueDraft[] = [];
  for (const draft of drafts) {
    const key = [draft.path, draft.code, draft.message, draft.line ?? '', draft.section ?? ''].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(draft);
  }
  unique.sort(
    (a, b) =>
      severityRank(a.severity) - severityRank(b.severity) ||
      a.path.localeCompare(b.path) ||
      (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER) ||
      a.code.localeCompare(b.code) ||
      a.message.localeCompare(b.message)
  );
  const counters = new Map<string, number>();
  return unique.map((draft) => {
    const base = draft.path + '#' + draft.code;
    const n = (counters.get(base) ?? 0) + 1;
    counters.set(base, n);
    const issue: HealthIssue = {
      id: base + '#' + n,
      severity: draft.severity,
      code: draft.code,
      message: draft.message,
      path: draft.path,
      suggestion: draft.suggestion,
    };
    if (draft.line !== undefined) issue.line = draft.line;
    if (draft.section) issue.section = draft.section;
    if (draft.fixable !== undefined) issue.fixable = draft.fixable;
    if (draft.fix) issue.fix = draft.fix;
    return issue;
  });
}

/* ------------------------------------------ consistency & duplicate content */

interface ConsistencyAnalysis {
  findings: ConsistencyFinding[];
  duplicateParagraphs: DuplicateParagraphGroup[];
}

function analyzeConsistency(analyses: readonly PageAnalysis[]): ConsistencyAnalysis {
  const findings: ConsistencyFinding[] = [];

  // Repeated long paragraphs (across and within pages).
  const paragraphGroups = new Map<string, { original: string; occurrences: Array<{ path: string }> }>();
  for (const analysis of analyses) {
    const paragraphs: string[] = [];
    collectParagraphTexts(analysis.document.content, paragraphs);
    for (const text of paragraphs) {
      const normalized = normalizeWhitespace(text).toLowerCase();
      if (normalized.length <= DUPLICATE_PARAGRAPH_MIN_LENGTH) continue;
      const existing = paragraphGroups.get(normalized);
      if (existing) existing.occurrences.push({ path: analysis.path });
      else {
        paragraphGroups.set(normalized, {
          original: normalizeWhitespace(text),
          occurrences: [{ path: analysis.path }],
        });
      }
    }
  }
  const duplicateEntries = [...paragraphGroups.values()].filter((group) => group.occurrences.length >= 2);
  duplicateEntries.sort(
    (a, b) =>
      (a.occurrences[0]?.path ?? '').localeCompare(b.occurrences[0]?.path ?? '') ||
      a.original.localeCompare(b.original)
  );
  const duplicateParagraphs: DuplicateParagraphGroup[] = duplicateEntries.map((group, index) => ({
    id: 'dup-paragraph-' + (index + 1),
    snippet: truncate(group.original, SNIPPET_LENGTH),
    paths: [...new Set(group.occurrences.map((entry) => entry.path))].sort((a, b) => a.localeCompare(b)),
    count: group.occurrences.length,
    occurrences: group.occurrences.map((entry) => ({ path: entry.path })),
  }));
  for (const group of duplicateParagraphs) {
    findings.push({
      code: 'duplicate-paragraphs',
      severity: 'warning',
      classification: 'confirmed',
      message:
        'Repeated paragraph (' + group.count + 'x across ' + group.paths.length + ' page(s)): "' + group.snippet + '"',
      paths: group.paths.slice(),
      details: 'Exact normalised match; ' + group.count + ' occurrence(s).',
    });
  }

  // Terminology pairs.
  for (const pair of TERMINOLOGY_VARIANTS) {
    const counts = new Map<string, Map<string, number>>();
    for (const variant of pair.variants) {
      const pattern = variantPattern(variant);
      const perPage = new Map<string, number>();
      for (const analysis of analyses) {
        const count = countPattern(analysis.proseText, pattern);
        if (count > 0) perPage.set(analysis.path, count);
      }
      if (perPage.size) counts.set(variant, perPage);
    }
    if (counts.size < 2) continue;
    const present = pair.variants.filter((variant) => counts.has(variant));
    const paths = [
      ...new Set(present.flatMap((variant) => [...(counts.get(variant)?.keys() ?? [])])),
    ].sort((a, b) => a.localeCompare(b));
    const summaryParts = present.map((variant) => {
      const perPage = counts.get(variant) as Map<string, number>;
      const total = [...perPage.values()].reduce((sum, count) => sum + count, 0);
      return '"' + variant + '" (' + total + ')';
    });
    const detailParts = present.map((variant) => {
      const perPage = counts.get(variant) as Map<string, number>;
      const pages = [...perPage.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([pagePath, count]) => pagePath + ' (' + count + ')')
        .join(', ');
      return '"' + variant + '": ' + pages;
    });
    findings.push({
      code: 'terminology',
      severity: 'info',
      classification: 'suggestion',
      message: 'Terminology varies: ' + summaryParts.join(' vs ') + '. Prefer "' + pair.preferred + '".',
      paths,
      details: detailParts.join('; '),
    });
  }

  // Product / API naming variants.
  for (const term of API_NAMING_VARIANTS) {
    const variantPages = new Map<string, number>();
    const preferredPages = new Map<string, number>();
    for (const analysis of analyses) {
      const variantCount = countPattern(analysis.proseText, term.pattern);
      if (variantCount > 0) variantPages.set(analysis.path, variantCount);
      const preferredCount = countPattern(analysis.proseText, term.preferredPattern);
      if (preferredCount > 0) preferredPages.set(analysis.path, preferredCount);
    }
    if (!variantPages.size) continue;
    const paths = [...variantPages.keys()].sort((a, b) => a.localeCompare(b));
    const variantTotal = [...variantPages.values()].reduce((sum, count) => sum + count, 0);
    const preferredTotal = [...preferredPages.values()].reduce((sum, count) => sum + count, 0);
    findings.push({
      code: 'api-naming',
      severity: 'info',
      classification: 'suggestion',
      message:
        'Naming varies: use "' + term.preferred + '" instead of "' + term.variant + '" (' + variantTotal + ' occurrence(s) in ' + paths.length + ' page(s)).',
      paths,
      details:
        '"' + term.variant + '": ' + variantTotal + ' in ' + paths.join(', ') + '; "' + term.preferred + '": ' + preferredTotal + ' in ' + preferredPages.size + ' page(s).',
    });
  }

  // Version references across pages.
  const versions = new Map<string, Map<string, number>>();
  for (const analysis of analyses) {
    for (const token of collectVersions(analysis.proseText)) {
      let perPage = versions.get(token);
      if (!perPage) {
        perPage = new Map<string, number>();
        versions.set(token, perPage);
      }
      perPage.set(analysis.path, (perPage.get(analysis.path) ?? 0) + 1);
    }
  }
  if (versions.size > 1) {
    const tokens = [...versions.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const paths = [...new Set(tokens.flatMap((token) => [...(versions.get(token)?.keys() ?? [])]))].sort((a, b) =>
      a.localeCompare(b)
    );
    const detailParts = tokens.map((token) => {
      const perPage = versions.get(token) as Map<string, number>;
      return (
        token +
        ': ' +
        [...perPage.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([pagePath, count]) => pagePath + ' (' + count + ')')
          .join(', ')
      );
    });
    findings.push({
      code: 'version-reference',
      severity: 'info',
      classification: 'suggestion',
      message:
        'Pages reference different version numbers (' + tokens.join(', ') + '); confirm the version references are intentional and consistent.',
      paths,
      details: detailParts.join('; '),
    });
  }

  return { findings, duplicateParagraphs };
}

function findDuplicateContent(pages: readonly IntelligencePage[]): DuplicateGroup[] {
  interface Entry {
    path: string;
    normalized: string;
    rawCollapsed: string;
    lineSet: Set<string>;
    words: number;
  }
  const entries: Entry[] = [...pages]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((page) => {
      const split = splitPage(page.text ?? '');
      const normalized = normalizeWhitespace(split.body).toLowerCase();
      const rawCollapsed = normalizeWhitespace(split.body);
      const lineSet = new Set(
        split.body
          .split('\n')
          .map((line) => normalizeWhitespace(line).toLowerCase())
          .filter(Boolean)
      );
      return {
        path: page.path,
        normalized,
        rawCollapsed,
        lineSet,
        words: normalized ? normalized.split(' ').length : 0,
      };
    })
    .filter((entry) => entry.normalized.length > DUPLICATE_CONTENT_MIN_LENGTH);

  const groups: DuplicateGroup[] = [];
  const exactMap = new Map<string, Entry[]>();
  for (const entry of entries) {
    const list = exactMap.get(entry.normalized);
    if (list) list.push(entry);
    else exactMap.set(entry.normalized, [entry]);
  }
  const inExact = new Set<string>();
  for (const list of exactMap.values()) {
    if (list.length < 2) continue;
    for (const entry of list) inExact.add(entry.path);
    const first = list[0];
    groups.push({
      id: '',
      kind: 'exact',
      paths: list.map((entry) => entry.path),
      similarity: 1,
      words: first.words,
      snippet: truncate(first.rawCollapsed, SNIPPET_LENGTH),
    });
  }
  groups.sort((a, b) => a.paths[0].localeCompare(b.paths[0]));
  groups.forEach((group, index) => {
    group.id = 'exact-' + (index + 1);
  });

  const remaining = entries.filter((entry) => !inExact.has(entry.path));
  const parent = remaining.map((_, index) => index);
  const find = (value: number): number => {
    let root = value;
    while (parent[root] !== root) root = parent[root];
    let cursor = value;
    while (parent[cursor] !== root) {
      const next = parent[cursor];
      parent[cursor] = root;
      cursor = next;
    }
    return root;
  };
  const componentMin = remaining.map(() => 1);
  const nearEdges: Array<{ i: number; j: number; similarity: number }> = [];
  for (let i = 0; i < remaining.length; i += 1) {
    for (let j = i + 1; j < remaining.length; j += 1) {
      const a = remaining[i];
      const b = remaining[j];
      const maxSize = Math.max(a.lineSet.size, b.lineSet.size);
      const minSize = Math.min(a.lineSet.size, b.lineSet.size);
      if (minSize < 2 || minSize / maxSize < NEAR_DUPLICATE_JACCARD) continue;
      const [small, large] = a.lineSet.size <= b.lineSet.size ? [a.lineSet, b.lineSet] : [b.lineSet, a.lineSet];
      let intersection = 0;
      for (const line of small) if (large.has(line)) intersection += 1;
      if (intersection === 0) continue;
      const similarity = intersection / (a.lineSet.size + b.lineSet.size - intersection);
      if (similarity >= NEAR_DUPLICATE_JACCARD) nearEdges.push({ i, j, similarity });
    }
  }
  for (const edge of nearEdges) {
    const rootI = find(edge.i);
    const rootJ = find(edge.j);
    if (rootI === rootJ) {
      componentMin[rootI] = Math.min(componentMin[rootI], edge.similarity);
      continue;
    }
    const merged = Math.min(componentMin[rootI], componentMin[rootJ], edge.similarity);
    parent[rootJ] = rootI;
    componentMin[rootI] = merged;
  }
  const components = new Map<number, number[]>();
  remaining.forEach((_, index) => {
    const root = find(index);
    const list = components.get(root);
    if (list) list.push(index);
    else components.set(root, [index]);
  });
  const nearGroups: DuplicateGroup[] = [];
  for (const indexes of components.values()) {
    if (indexes.length < 2) continue;
    const members = indexes.map((index) => remaining[index]).sort((a, b) => a.path.localeCompare(b.path));
    const root = find(indexes[0]);
    nearGroups.push({
      id: '',
      kind: 'near',
      paths: members.map((member) => member.path),
      similarity: Math.round((componentMin[root] ?? NEAR_DUPLICATE_JACCARD) * 1000) / 1000,
      words: members[0].words,
      snippet: truncate(members[0].rawCollapsed, SNIPPET_LENGTH),
    });
  }
  nearGroups.sort((a, b) => a.paths[0].localeCompare(b.paths[0]));
  nearGroups.forEach((group, index) => {
    group.id = 'near-' + (index + 1);
  });
  return [...groups, ...nearGroups];
}

/** Deterministic consistency findings over the supplied pages (no health issues are produced here). */
export function checkConsistency(pages: IntelligencePage[], options: ConsistencyOptions = {}): ConsistencyFinding[] {
  const sorted = [...pages].sort((a, b) => a.path.localeCompare(b.path));
  const ctx: AnalysisContext = {
    contentRoot: options.contentRoot ?? '',
    siteBase: options.siteBase ?? '',
    routeToPath: new Map<string, string>(),
    knownImagePaths: null,
  };
  const analyses = sorted.map((page) => analyzePage(page, ctx, false));
  return analyzeConsistency(analyses).findings;
}

export function runHealthChecks(pages: IntelligencePage[], options: HealthCheckOptions): HealthCheckResult {
  const sorted = [...pages].sort((a, b) => a.path.localeCompare(b.path));
  const routeToPath = buildRouteMap(sorted, options.contentRoot);
  const knownImagePaths = options.imagePaths ? new Set(options.imagePaths.map(normalizeRepoKey)) : null;
  const ctx: AnalysisContext = {
    contentRoot: options.contentRoot,
    siteBase: options.siteBase,
    routeToPath,
    knownImagePaths,
  };
  const analyses = sorted.map((page) => analyzePage(page, ctx, true));
  const fullGraph = buildGraphFromAnalyses(analyses, {});
  const scopeSlug =
    typeof options.projectSlug === 'string' && options.projectSlug.trim() ? options.projectSlug.trim() : null;
  const scoped = scopeSlug === null ? analyses : analyses.filter((analysis) => analysis.defaultProject === scopeSlug);

  const duplicateContentGroups = findDuplicateContent(scoped.map((analysis) => analysis.page));
  const consistencyAnalysis = analyzeConsistency(scoped);
  const drafts: IssueDraft[] = [];
  for (const analysis of scoped) drafts.push(...pageIssueDrafts(analysis));
  drafts.push(...duplicateMetaDrafts(scoped));
  drafts.push(...orphanDrafts(scoped, fullGraph));
  drafts.push(...unusedAssetDrafts(analyses, options, scopeSlug));
  const issues = finalizeIssues(drafts);

  const issueCounts = new Map<string, number>();
  for (const issue of issues) issueCounts.set(issue.path, (issueCounts.get(issue.path) ?? 0) + 1);
  const scannedAt = new Date().toISOString();
  const graph: DocumentGraph = {
    ...fullGraph,
    nodes: fullGraph.nodes.map((node) => ({ ...node, issues: issueCounts.get(node.path) ?? 0 })),
    generatedAt: scannedAt,
  };
  const summary = { ...healthSummary(issues), scannedAt, pages: scoped.length };
  return {
    issues,
    summary,
    graph,
    duplicateContentGroups,
    duplicateParagraphs: consistencyAnalysis.duplicateParagraphs,
    consistency: consistencyAnalysis.findings,
  };
}

/* --------------------------------------------------- dependency / impact analysis */

export type DependencyOperation =
  | 'move'
  | 'delete'
  | 'rename'
  | 'replace-asset'
  | 'edit-shared-content'
  | 'navigation';

export interface DependencyExtra {
  /** Old repository path -> new repository path for move/rename. */
  map?: Record<string, string>;
  /** Repository asset path for replace-asset (falls back to a single non-page path). */
  assetPath?: string;
  /** Shared block id for edit-shared-content (falls back to a single path). */
  blockId?: string;
  /** Folder for navigation (combined with `paths`). */
  folder?: string;
}

export interface DependencyAffected {
  path: string;
  title: string;
  reasons: string[];
  severity: 'error' | 'warning' | 'info';
}

export interface DependencyImpact {
  operation: DependencyOperation;
  paths: string[];
  affected: DependencyAffected[];
  summary: {
    affectedDocuments: number;
    brokenLinks: number;
    brokenImages: number;
    warnings: number;
  };
  safe: boolean;
}

function uniqueRawTargets(edges: readonly GraphEdge[]): string[] {
  return [...new Set(edges.map((edge) => edge.targetRaw))];
}

/**
 * Estimate which documents an operation affects. `brokenLinks` and
 * `brokenImages` count references that remain broken after the planned
 * operation (so a move/rename with a complete `extra.map` counts 0 because
 * links are expected to be rewritten); `safe` is true when both are 0.
 */
export function analyzeDependencies(
  graph: DocumentGraph,
  paths: string[],
  operation: DependencyOperation,
  extra: DependencyExtra = {}
): DependencyImpact {
  const uniquePaths = [...new Set(paths)];
  const nodeByPath = new Map(graph.nodes.map((node) => [node.path, node]));
  const edges = graph.edges ?? [];
  const titleOf = (path: string): string => nodeByPath.get(path)?.title ?? titleFallback(path);
  const bucket = new Map<string, DependencyAffected>();
  const add = (path: string, reason: string, severity: DependencyAffected['severity']): void => {
    const existing = bucket.get(path);
    if (existing) {
      if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
      if (severityRank(severity) < severityRank(existing.severity)) existing.severity = severity;
      return;
    }
    bucket.set(path, { path, title: titleOf(path), reasons: [reason], severity });
  };
  let brokenLinks = 0;
  let brokenImages = 0;

  if (operation === 'delete') {
    const deleted = new Set(uniquePaths);
    const inbound = edges.filter(
      (edge) => edge.target !== '' && edge.source !== edge.target && deleted.has(edge.target) && !deleted.has(edge.source)
    );
    const bySource = new Map<string, GraphEdge[]>();
    for (const edge of inbound) {
      const list = bySource.get(edge.source);
      if (list) list.push(edge);
      else bySource.set(edge.source, [edge]);
    }
    for (const [source, list] of bySource) {
      const byTarget = new Map<string, GraphEdge[]>();
      for (const edge of list) {
        const targetList = byTarget.get(edge.target);
        if (targetList) targetList.push(edge);
        else byTarget.set(edge.target, [edge]);
      }
      for (const [target, group] of byTarget) {
        const samples = uniqueRawTargets(group)
          .slice(0, 3)
          .map((raw) => '"' + raw + '"')
          .join(', ');
        const imageCount = group.filter((edge) => edge.kind === 'image').length;
        const linkCount = group.length - imageCount;
        brokenImages += imageCount;
        brokenLinks += linkCount;
        const label = imageCount === group.length ? 'image reference' : 'internal link';
        add(
          source,
          group.length +
            ' ' +
            label +
            '(s) (' +
            samples +
            ') to "' +
            titleOf(target) +
            '" (' +
            target +
            ') will break because the target is being deleted.',
          'error'
        );
      }
    }
    for (const path of uniquePaths) {
      if (!nodeByPath.has(path)) {
        add(path, 'No document at this path was found in the document graph.', 'info');
        continue;
      }
      const remainingInbound = edges.some(
        (edge) => edge.target === path && edge.source !== path && !deleted.has(edge.source)
      );
      if (!remainingInbound) {
        add(path, 'No other remaining document links to this page (orphan), so deleting it will not break links.', 'info');
      }
    }
  } else if (operation === 'move' || operation === 'rename') {
    const map = extra.map ?? {};
    const movedSet = new Set(uniquePaths);
    const isRootRelative = (raw: string): boolean => raw.trim().startsWith('/');

    for (const path of uniquePaths) {
      const node = nodeByPath.get(path);
      if (!node) {
        add(path, 'No document at this path was found in the document graph.', 'info');
        continue;
      }
      const destRaw = typeof map[path] === 'string' ? map[path].trim() : '';
      if (destRaw === path) continue; // identity mapping: nothing moves
      const dest = destRaw || undefined;

      // Inbound links from other pages (including other pages that move in the same plan).
      const inbound = edges.filter(
        (edge) => edge.target === path && edge.source !== path && (edge.kind === 'link' || edge.kind === 'reference')
      );
      const bySource = new Map<string, GraphEdge[]>();
      for (const edge of inbound) {
        const list = bySource.get(edge.source);
        if (list) list.push(edge);
        else bySource.set(edge.source, [edge]);
      }
      for (const [source, list] of bySource) {
        const samples = uniqueRawTargets(list)
          .slice(0, 3)
          .map((raw) => '"' + raw + '"')
          .join(', ');
        const hasReference = list.some((edge) => edge.kind === 'reference');
        if (dest) {
          add(
            source,
            list.length +
              ' internal link(s) (' +
              samples +
              ') to "' +
              node.title +
              '" (' +
              path +
              ') need rewriting to ' +
              dest +
              '.' +
              (hasReference ? ' Reference-style links are not rewritten automatically.' : ''),
            'warning'
          );
        } else {
          brokenLinks += list.length;
          add(
            source,
            list.length +
              ' internal link(s) (' +
              samples +
              ') to "' +
              node.title +
              '" (' +
              path +
              ') will break because no new path was provided.',
            'error'
          );
        }
      }

      // The moved page's own relative references.
      const outgoing = edges.filter(
        (edge) =>
          edge.source === path &&
          edge.target !== '' &&
          (edge.kind === 'link' || edge.kind === 'reference' || edge.kind === 'image')
      );
      const relLinks = outgoing.filter(
        (edge) =>
          (edge.kind === 'link' || edge.kind === 'reference') &&
          !isRootRelative(edge.targetRaw) &&
          !movedSet.has(edge.target)
      );
      const relImages = outgoing.filter(
        (edge) => edge.kind === 'image' && !isRootRelative(edge.targetRaw) && !movedSet.has(edge.target)
      );
      if (dest) {
        if (relLinks.length) {
          const hasReference = relLinks.some((edge) => edge.kind === 'reference');
          add(
            path,
            relLinks.length +
              ' relative link(s) on this page must be rewritten for its new location (' +
              dest +
              ').' +
              (hasReference ? ' Reference-style links are not rewritten automatically.' : ''),
            'warning'
          );
        }
        if (relImages.length) {
          add(
            path,
            relImages.length + ' relative image reference(s) on this page must be rewritten for its new location (' + dest + ').',
            'warning'
          );
        }
      } else {
        if (relLinks.length) {
          brokenLinks += relLinks.length;
          add(
            path,
            relLinks.length + ' relative link(s) on this page will break when it moves without a destination in the move map.',
            'error'
          );
        }
        if (relImages.length) {
          brokenImages += relImages.length;
          add(
            path,
            relImages.length +
              ' relative image reference(s) on this page will break when it moves without a destination in the move map.',
            'error'
          );
        }
        if (!relLinks.length && !relImages.length) {
          add(path, 'No new path was provided in the move map; verify navigation and links after moving.', 'warning');
        }
      }
    }
  } else if (operation === 'replace-asset') {
    const assetRaw = (
      extra.assetPath ?? (uniquePaths.length === 1 && !nodeByPath.has(uniquePaths[0]) ? uniquePaths[0] : '')
    ).trim();
    const assetKey = normalizeRepoKey(assetRaw);
    if (assetKey) {
      const bySource = new Map<string, GraphEdge[]>();
      for (const edge of edges) {
        if (!edge.target) continue;
        if (edge.kind !== 'image' && edge.kind !== 'link' && edge.kind !== 'reference') continue;
        if (normalizeRepoKey(edge.target) !== assetKey) continue;
        const list = bySource.get(edge.source);
        if (list) list.push(edge);
        else bySource.set(edge.source, [edge]);
      }
      for (const [source, list] of bySource) {
        const samples = uniqueRawTargets(list)
          .slice(0, 3)
          .map((raw) => '"' + raw + '"')
          .join(', ');
        add(
          source,
          'References asset "' +
            assetRaw +
            '" via ' +
            list.length +
            ' reference(s) (' +
            samples +
            '); verify or update after replacing the asset.',
          'warning'
        );
      }
    }
  } else if (operation === 'edit-shared-content') {
    const blockId = (extra.blockId ?? (uniquePaths.length === 1 ? uniquePaths[0] : '')).trim();
    if (blockId) {
      const shared = graph.sharedBlocks ?? {};
      let pages = [...new Set(shared[blockId] ?? [])].sort((a, b) => a.localeCompare(b));
      if (!pages.length) pages = uniquePaths.filter((path) => nodeByPath.has(path));
      for (const page of pages) {
        add(
          page,
          'Embeds shared block "' +
            blockId +
            '" (data-shared-block); editing the block changes this page\'s content, so review it after the edit.',
          'warning'
        );
      }
    }
  } else if (operation === 'navigation') {
    const folders = [...uniquePaths, ...(extra.folder ? [extra.folder] : [])]
      .map((folder) => folder.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    if (folders.length) {
      for (const node of graph.nodes) {
        const matched = folders.find(
          (folder) => node.folder === folder || node.folder.startsWith(folder + '/') || node.path.startsWith(folder + '/')
        );
        if (!matched) continue;
        add(
          node.path,
          'Page is in navigation folder "' +
            matched +
            '"; reordering navigation may change sidebar order, previous/next links or menu entries.',
          'info'
        );
      }
    }
  }

  const affected = [...bucket.values()].sort(
    (a, b) => severityRank(a.severity) - severityRank(b.severity) || a.path.localeCompare(b.path)
  );
  const summary = {
    affectedDocuments: affected.length,
    brokenLinks,
    brokenImages,
    warnings: affected.filter((entry) => entry.severity === 'warning').length,
  };
  return {
    operation,
    paths: uniquePaths,
    affected,
    summary,
    safe: brokenLinks === 0 && brokenImages === 0,
  };
}
