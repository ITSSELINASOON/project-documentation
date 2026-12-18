/*
 * Global search for the documentation studio (Phase 15).
 *
 * Search runs entirely in the browser over a flat SearchDoc index built from
 * summaries the admin shell already holds (pages, assets, CMS records, review
 * and activity data). No extra repository reads or server search service are
 * needed, and every helper here is pure and deterministic.
 */
import type {
  ActivityEvent,
  CmsSnippet,
  CmsTemplate,
  DocumentComment,
  RedirectRule,
  ReusableBlock,
  ReviewRequest,
  SearchDoc,
  SearchFilters,
  SearchResult,
} from './models.ts';

export interface SearchIndexPage {
  path: string;
  title?: string;
  text: string;
  project?: string;
  updatedAt?: string;
}

export interface SearchIndexAsset {
  path: string;
  name?: string;
  sha?: string;
  updatedAt?: string;
}

export interface SearchIndexHealth {
  errors?: number;
  warnings?: number;
}

export interface SearchIndexInput {
  pages: Array<SearchIndexPage>;
  assets?: Array<SearchIndexAsset>;
  templates?: Array<CmsTemplate>;
  snippets?: Array<CmsSnippet>;
  blocks?: Array<ReusableBlock>;
  comments?: Array<DocumentComment>;
  reviews?: Array<ReviewRequest>;
  activity?: Array<ActivityEvent>;
  redirects?: Array<RedirectRule>;
  /** Page health keyed by page path; a page gets health 'issues' when errors or warnings > 0. */
  healthByPath?: Record<string, SearchIndexHealth>;
}

export interface SearchOptions {
  /** Maximum results to return (default 50); total still reports every match. */
  limit?: number;
  /** Reserved for callers that share a reference clock; sorting uses each doc's own updatedAt. */
  now?: string;
}

export interface SearchResponse {
  results: SearchResult[];
  total: number;
}

const SNIPPET_LENGTH = 160;
const DEFAULT_LIMIT = 50;

/* ------------------------------------------------------------ text helpers */

function collapseWhitespace(value: string): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeSlashes(value: string): string {
  return String(value ?? '').replace(/\\/g, '/');
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return value.slice(1, -1);
  }
  return value;
}

function baseName(path: string): string {
  const parts = normalizeSlashes(path).split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

function latestTimestamp(values: ReadonlyArray<string | undefined>): string | undefined {
  let best: string | undefined;
  let bestTime = -Infinity;
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue;
    const time = Date.parse(value);
    if (Number.isNaN(time)) {
      if (best === undefined) best = value;
      continue;
    }
    if (time > bestTime) {
      bestTime = time;
      best = value;
    }
  }
  return best;
}

/** Read only top-level `title` and `description` from YAML frontmatter without a YAML parser. */
function readFrontmatterFields(text: string): { title?: string; description?: string } {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return {};
  const fields: { title?: string; description?: string } = {};
  for (const line of match[1].split(/\r?\n/)) {
    const entry = /^\s*(title|description)\s*:\s*(.*?)\s*$/.exec(line);
    if (!entry) continue;
    const raw = entry[2];
    // Block scalars (|, >) span lines; leave them to the body text instead of indexing a marker.
    if (!raw || /^[|>][+-]?\d*$/.test(raw)) continue;
    const value = collapseWhitespace(stripQuotes(raw));
    if (!value) continue;
    if (entry[1] === 'title') fields.title = value;
    else fields.description = value;
  }
  return fields;
}

/** First directory under `content/docs/` in a page path, e.g. `src/content/docs/voxelworld/a.md` -> `voxelworld`. */
function deriveProjectFromPath(path: string): string | undefined {
  const normalized = normalizeSlashes(path).replace(/^\.?\//, '');
  const marker = 'content/docs/';
  const at = normalized.indexOf(marker);
  if (at < 0) return undefined;
  const rest = normalized.slice(at + marker.length);
  if (!rest.includes('/')) return undefined;
  const segment = rest.split('/')[0];
  return segment || undefined;
}

/** Console-style page path relative to the content root, without extension or trailing /index. */
function pageDisplayPath(path: string): string {
  let rel = normalizeSlashes(path).replace(/^\.?\//, '');
  const marker = 'content/docs/';
  const at = rel.indexOf(marker);
  if (at >= 0) rel = rel.slice(at + marker.length);
  rel = rel.replace(/\.mdx?$/i, '');
  if (/^index$/i.test(rel)) rel = '';
  else if (/\/index$/i.test(rel)) rel = rel.slice(0, -'/index'.length);
  return rel;
}

function pageFallbackTitle(path: string): string {
  const parts = normalizeSlashes(path).split('/').filter(Boolean);
  let stem = (parts.pop() ?? String(path)).replace(/\.mdx?$/i, '');
  if (/^index$/i.test(stem) && parts.length > 0) stem = parts[parts.length - 1];
  const words = stem.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : String(path);
}

/** Copy a doc while dropping undefined optional fields so stored objects stay clean. */
function cleanDoc(doc: SearchDoc): SearchDoc {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) {
    if (value !== undefined) out[key] = value;
  }
  return out as unknown as SearchDoc;
}

function joinText(parts: ReadonlyArray<string | undefined | null>): string {
  return parts.filter((part): part is string => typeof part === 'string' && part.length > 0).join('\n');
}

function stringifyFrontmatter(frontmatter: Record<string, unknown> | undefined): string {
  if (!frontmatter) return '';
  try {
    return JSON.stringify(frontmatter) ?? '';
  } catch {
    return '';
  }
}

/* ---------------------------------------------------------- index building */

/**
 * Build the flat search index. Pages keep their raw text (frontmatter,
 * headings, body and code blocks) so every part of the document is
 * searchable; page titles come from the explicit title, then frontmatter
 * `title`, then a humanized file name.
 */
export function buildSearchIndex(input: SearchIndexInput): SearchDoc[] {
  const docs: SearchDoc[] = [];
  const healthByPath = input.healthByPath;
  const hasOwn = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

  for (const page of input.pages ?? []) {
    const path = String(page.path ?? '');
    const rawText = typeof page.text === 'string' ? page.text : '';
    const frontmatter = readFrontmatterFields(rawText);
    const explicitTitle = typeof page.title === 'string' ? collapseWhitespace(page.title) : '';
    const title = explicitTitle || frontmatter.title || pageFallbackTitle(path);
    const explicitProject = typeof page.project === 'string' ? collapseWhitespace(page.project) : '';
    const project = explicitProject || deriveProjectFromPath(path);
    const description = frontmatter.description || pageDisplayPath(path) || path;
    let health: SearchDoc['health'];
    if (healthByPath && hasOwn(healthByPath, path)) {
      const counts = healthByPath[path];
      const errors = Number(counts?.errors) || 0;
      const warnings = Number(counts?.warnings) || 0;
      health = errors > 0 || warnings > 0 ? 'issues' : 'healthy';
    }
    docs.push(
      cleanDoc({
        id: 'page:' + path,
        kind: 'page',
        title,
        subtitle: description,
        path,
        project,
        category: project,
        status: undefined,
        updatedAt: typeof page.updatedAt === 'string' && page.updatedAt ? page.updatedAt : undefined,
        health,
        text: rawText,
      })
    );
  }

  for (const asset of input.assets ?? []) {
    const path = String(asset.path ?? '');
    const name = typeof asset.name === 'string' ? collapseWhitespace(asset.name) : '';
    const sha = typeof asset.sha === 'string' ? asset.sha.trim() : '';
    docs.push(
      cleanDoc({
        id: 'asset:' + path,
        kind: 'asset',
        title: name || baseName(path),
        subtitle: path,
        path,
        project: undefined,
        category: undefined,
        status: undefined,
        updatedAt: typeof asset.updatedAt === 'string' && asset.updatedAt ? asset.updatedAt : undefined,
        health: undefined,
        text: joinText([name, path, sha]),
      })
    );
  }

  for (const template of input.templates ?? []) {
    const name = collapseWhitespace(template.name ?? '');
    const description = collapseWhitespace(template.description ?? '');
    const category = collapseWhitespace(template.category ?? '');
    docs.push(
      cleanDoc({
        id: 'template:' + template.id,
        kind: 'template',
        title: name || template.id,
        subtitle: description || category || 'Template',
        path: undefined,
        project: undefined,
        category: category || undefined,
        status: undefined,
        updatedAt: typeof template.updatedAt === 'string' && template.updatedAt ? template.updatedAt : undefined,
        health: undefined,
        text: joinText([name, description, category, stringifyFrontmatter(template.frontmatter), template.body]),
      })
    );
  }

  for (const snippet of input.snippets ?? []) {
    const name = collapseWhitespace(snippet.name ?? '');
    const description = collapseWhitespace(snippet.description ?? '');
    const category = collapseWhitespace(snippet.category ?? '');
    const language = collapseWhitespace(snippet.language ?? '');
    const tags = Array.isArray(snippet.tags) ? snippet.tags.map((tag) => collapseWhitespace(tag)).filter(Boolean) : [];
    docs.push(
      cleanDoc({
        id: 'snippet:' + snippet.id,
        kind: 'snippet',
        title: name || snippet.id,
        subtitle: description || [category, language].filter(Boolean).join(' · ') || 'Snippet',
        path: undefined,
        project: undefined,
        category: category || undefined,
        status: undefined,
        updatedAt: typeof snippet.updatedAt === 'string' && snippet.updatedAt ? snippet.updatedAt : undefined,
        health: undefined,
        text: joinText([name, description, category, language, tags.join(' '), snippet.content]),
      })
    );
  }

  for (const block of input.blocks ?? []) {
    const name = collapseWhitespace(block.name ?? '');
    const description = collapseWhitespace(block.description ?? '');
    docs.push(
      cleanDoc({
        id: 'block:' + block.id,
        kind: 'block',
        title: name || block.id,
        subtitle: description || 'Reusable block',
        path: undefined,
        project: undefined,
        category: undefined,
        status: undefined,
        updatedAt: typeof block.updatedAt === 'string' && block.updatedAt ? block.updatedAt : undefined,
        health: undefined,
        text: joinText([name, description, block.content, block.updatedBy]),
      })
    );
  }

  for (const comment of input.comments ?? []) {
    const path = String(comment.path ?? '');
    const heading = collapseWhitespace(comment.heading ?? '');
    const replies = Array.isArray(comment.replies) ? comment.replies : [];
    const title = heading ? 'Comment on ' + heading : 'Comment on ' + baseName(path);
    const updatedAt = latestTimestamp([
      comment.createdAt,
      comment.resolvedAt,
      ...replies.map((reply) => reply.createdAt),
    ]);
    docs.push(
      cleanDoc({
        id: 'comment:' + comment.id,
        kind: 'comment',
        title,
        subtitle: [comment.author, path].filter(Boolean).join(' · '),
        path,
        project: undefined,
        category: undefined,
        status: comment.resolved ? 'resolved' : 'open',
        updatedAt,
        health: undefined,
        text: joinText([
          comment.body,
          comment.heading,
          comment.section,
          path,
          comment.author,
          comment.resolved ? 'resolved by ' + (comment.resolvedBy ?? '') : 'open',
          ...replies.map((reply) => joinText([reply.author, reply.body])),
        ]),
      })
    );
  }

  for (const review of input.reviews ?? []) {
    const title = collapseWhitespace(review.title ?? '') || 'Review ' + review.id;
    const reviewers = Array.isArray(review.reviewers) ? review.reviewers : [];
    const decisions = Array.isArray(review.decisions) ? review.decisions : [];
    docs.push(
      cleanDoc({
        id: 'review:' + review.id,
        kind: 'review',
        title,
        subtitle: [review.author, review.path].filter(Boolean).join(' · '),
        path: review.path,
        project: undefined,
        category: undefined,
        status: review.status,
        updatedAt: latestTimestamp([review.updatedAt, review.createdAt]),
        health: undefined,
        text: joinText([
          review.title,
          review.summary,
          review.author,
          review.path,
          review.status,
          reviewers.join(' '),
          ...decisions.map((decision) => joinText([decision.reviewer, decision.decision, decision.note])),
        ]),
      })
    );
  }

  for (const event of input.activity ?? []) {
    const metadata = event.metadata
      ? Object.keys(event.metadata)
          .sort()
          .map((key) => key + ': ' + String(event.metadata?.[key] ?? ''))
          .join(' ')
      : '';
    docs.push(
      cleanDoc({
        id: 'activity:' + event.id,
        kind: 'activity',
        title: collapseWhitespace(event.summary ?? '') || event.type,
        subtitle: [event.actor, event.type].filter(Boolean).join(' · '),
        path: event.targetPath,
        project: undefined,
        category: undefined,
        status: undefined,
        updatedAt: typeof event.at === 'string' && event.at ? event.at : undefined,
        health: undefined,
        text: joinText([event.summary, event.actor, event.type, event.targetPath, event.commitSha, metadata]),
      })
    );
  }

  for (const redirect of input.redirects ?? []) {
    const note = collapseWhitespace(redirect.note ?? '');
    docs.push(
      cleanDoc({
        id: 'redirect:' + redirect.id,
        kind: 'redirect',
        title: redirect.source + ' → ' + redirect.destination,
        subtitle: note || redirect.status + ' redirect',
        path: redirect.source,
        project: undefined,
        category: undefined,
        status: redirect.enabled ? 'enabled' : 'disabled',
        updatedAt: latestTimestamp([redirect.updatedAt, redirect.createdAt]),
        health: undefined,
        text: joinText([
          redirect.source,
          redirect.destination,
          note,
          String(redirect.status),
          redirect.enabled ? 'enabled' : 'disabled',
        ]),
      })
    );
  }

  return docs;
}

/* ------------------------------------------------------- querying & snippets */

/**
 * Split a query into lowercase terms. Quoted phrases stay together as one
 * term ("ray casting" must match contiguously); duplicate terms are removed
 * while preserving order. An unclosed quote degrades to plain words.
 */
export function tokenizeQuery(query: string): string[] {
  if (typeof query !== 'string' || !query.trim()) return [];
  const terms: string[] = [];
  const pattern = /"([^"]*)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(query)) !== null) {
    const raw = match[1] !== undefined ? match[1] : (match[2] ?? '').replace(/^"+|"+$/g, '');
    const term = collapseWhitespace(raw).toLowerCase();
    if (term && !terms.includes(term)) terms.push(term);
  }
  return terms;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    count += 1;
    from = at + needle.length;
  }
  return count;
}

/**
 * Collapse whitespace and return a plain-text window of at most `maxLength`
 * characters around the earliest term occurrence, with '…' where text was cut.
 * Case is preserved and no HTML is produced. Without a match (or terms) the
 * window starts at the beginning of the text.
 */
export function buildSnippet(text: string, terms: readonly string[], maxLength = SNIPPET_LENGTH): string {
  const base = typeof text === 'string' ? collapseWhitespace(text) : '';
  const budget = Math.floor(Number(maxLength));
  if (!base || !Number.isFinite(budget) || budget <= 0) return '';
  if (base.length <= budget) return base;

  const lower = base.toLowerCase();
  let first = -1;
  for (const raw of terms) {
    const term = collapseWhitespace(raw ?? '').toLowerCase();
    if (!term) continue;
    const at = lower.indexOf(term);
    if (at >= 0 && (first < 0 || at < first)) first = at;
  }

  if (first < 0) return base.slice(0, budget - 1).trimEnd() + '…';
  // Degenerate budgets cannot fit ellipses; return a hard window around the match.
  if (budget <= 3) {
    const start = Math.min(first, Math.max(0, base.length - budget));
    return base.slice(start, start + budget).trim();
  }

  // Reserve one character per ellipsis where text will be cut, then show about
  // a third of the window as leading context so the match stays visible.
  const leading = first > 0 ? 1 : 0;
  const maxContent = Math.max(1, budget - leading - 1);
  const context = Math.min(first, Math.floor(maxContent / 3));
  let start = first - context;
  let contentLength = start === 0 ? Math.max(1, budget - 1) : maxContent;
  let end = start + contentLength;
  if (end >= base.length) {
    end = base.length;
    start = Math.max(0, end - (budget - (start > 0 ? 1 : 0)));
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < base.length ? '…' : '';
  return prefix + base.slice(start, end).trim() + suffix;
}

/* ------------------------------------------------------------ search scoring */

interface LowerDoc {
  doc: SearchDoc;
  title: string;
  subtitle: string;
  path: string;
  category: string;
  text: string;
}

interface ScoredDoc {
  lower: LowerDoc;
  score: number;
  matches: number;
  time: number | null;
}

interface MatchWeights {
  exact: number;
  prefix: number;
  word: number;
  substring: number;
}

const TITLE_WEIGHTS: MatchWeights = { exact: 140, prefix: 100, word: 75, substring: 50 };
const PATH_WEIGHTS: MatchWeights = { exact: 80, prefix: 60, word: 40, substring: 25 };
const CATEGORY_WEIGHTS: MatchWeights = { exact: 45, prefix: 35, word: 25, substring: 15 };
const SUBTITLE_WEIGHTS: MatchWeights = { exact: 35, prefix: 28, word: 20, substring: 12 };

function fieldMatchScore(haystack: string, needle: string, weights: MatchWeights): number {
  if (!haystack || !needle) return 0;
  if (haystack === needle) return weights.exact;
  if (haystack.startsWith(needle)) return weights.prefix;
  let matched = false;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    matched = true;
    // A word start is an occurrence at the beginning or after a non-alphanumeric character.
    if (at === 0 || !/[a-z0-9]/.test(haystack[at - 1])) return weights.word;
    from = at + 1;
  }
  return matched ? weights.substring : 0;
}

function lowerDoc(doc: SearchDoc): LowerDoc {
  return {
    doc,
    title: String(doc.title ?? '').toLowerCase(),
    subtitle: String(doc.subtitle ?? '').toLowerCase(),
    path: String(doc.path ?? '').toLowerCase(),
    category: String(doc.category ?? '').toLowerCase(),
    text: String(doc.text ?? '').toLowerCase(),
  };
}

function scoreTerm(doc: LowerDoc, term: string): { score: number; matches: number } {
  const titleScore = fieldMatchScore(doc.title, term, TITLE_WEIGHTS);
  const pathScore = fieldMatchScore(doc.path, term, PATH_WEIGHTS);
  const categoryScore = fieldMatchScore(doc.category, term, CATEGORY_WEIGHTS);
  const subtitleScore = fieldMatchScore(doc.subtitle, term, SUBTITLE_WEIGHTS);
  const bodyHits = countOccurrences(doc.text, term);
  // Body hits stay below every title match and below path/category word starts.
  const bodyScore = bodyHits > 0 ? 8 + 2 * Math.min(bodyHits - 1, 4) : 0;
  const bestField = Math.max(titleScore, pathScore, categoryScore, subtitleScore);
  if (bestField === 0 && bodyHits === 0) return { score: 0, matches: 0 };
  const matches =
    countOccurrences(doc.title, term) +
    countOccurrences(doc.path, term) +
    countOccurrences(doc.category, term) +
    countOccurrences(doc.subtitle, term) +
    bodyHits;
  return { score: bestField + bodyScore, matches };
}

function parseTimestamp(value: string | undefined): number | null {
  if (typeof value !== 'string' || !value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/** Inclusive date bound; a date-only upper bound ("2026-12-18") covers that whole UTC day. */
function parseDateBound(value: string | undefined, endOfDay: boolean): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  const time = Date.parse(trimmed);
  if (Number.isNaN(time)) return null;
  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return time + 86_400_000 - 1;
  return time;
}

function normalizeFolder(folder: string): string {
  return normalizeSlashes(folder.trim()).replace(/^\.?\//, '').replace(/\/+$/, '');
}

function passesFilters(doc: SearchDoc, filters: SearchFilters, folder: string): boolean {
  if (Array.isArray(filters.kinds) && filters.kinds.length > 0 && !filters.kinds.includes(doc.kind)) return false;
  if (filters.project !== undefined && filters.project !== '' && doc.project !== filters.project) return false;
  if (folder) {
    if (!doc.path) return false;
    const docPath = normalizeSlashes(doc.path).replace(/^\.?\//, '');
    if (docPath !== folder && !docPath.startsWith(folder + '/')) return false;
  }
  if (filters.status !== undefined && filters.status !== '' && doc.status !== filters.status) return false;
  if (filters.health !== undefined && doc.health !== filters.health) return false;
  if (filters.dateFrom !== undefined || filters.dateTo !== undefined) {
    const from = parseDateBound(filters.dateFrom, false);
    const to = parseDateBound(filters.dateTo, true);
    if (from !== null || to !== null) {
      const time = parseTimestamp(doc.updatedAt);
      if (time === null) return false;
      if (from !== null && time < from) return false;
      if (to !== null && time > to) return false;
    }
  }
  return true;
}

function compareText(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al !== bl) return al < bl ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareScored(a: ScoredDoc, b: ScoredDoc): number {
  if (a.score !== b.score) return b.score - a.score;
  const at = a.time ?? -Infinity;
  const bt = b.time ?? -Infinity;
  if (at !== bt) return bt - at;
  return compareText(a.lower.doc.title, b.lower.doc.title) || compareText(a.lower.doc.id, b.lower.doc.id);
}

/**
 * Search indexed docs. All terms must match (AND). With an empty query the
 * function browses: every doc passing the filters is returned with score 0,
 * newest first. Results sort by score descending, then updatedAt descending,
 * then title; `total` counts every match while `results` honours `limit`.
 */
export function searchDocuments(
  docs: readonly SearchDoc[],
  query: string,
  filters: SearchFilters = {},
  options: SearchOptions = {}
): SearchResponse {
  const terms = tokenizeQuery(query);
  const folder = typeof filters.folder === 'string' && filters.folder.trim() ? normalizeFolder(filters.folder) : '';
  const rawLimit = options.limit;
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : DEFAULT_LIMIT;

  const scored: ScoredDoc[] = [];
  for (const doc of docs) {
    if (!doc) continue;
    if (!passesFilters(doc, filters, folder)) continue;
    const lower = lowerDoc(doc);
    let score = 0;
    let matches = 0;
    if (terms.length > 0) {
      let matchedAll = true;
      for (const term of terms) {
        const result = scoreTerm(lower, term);
        if (result.score === 0) {
          matchedAll = false;
          break;
        }
        score += result.score;
        matches += result.matches;
      }
      if (!matchedAll) continue;
    }
    scored.push({ lower, score, matches, time: parseTimestamp(doc.updatedAt) });
  }

  scored.sort(compareScored);
  const total = scored.length;
  const results: SearchResult[] = scored.slice(0, limit).map((entry) => ({
    doc: entry.lower.doc,
    score: entry.score,
    snippet: buildSnippet(entry.lower.doc.text, terms, SNIPPET_LENGTH),
    matches: entry.matches,
  }));
  return { results, total };
}
