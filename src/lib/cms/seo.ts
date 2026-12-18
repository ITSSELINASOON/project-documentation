/*
 * Starlight-compatible SEO fields stored in page frontmatter (Phase 10).
 *
 * Starlight has no dedicated og/twitter/canonical frontmatter keys. Extra tags
 * belong in the `head` array (`{ tag: 'meta', attrs: { ... } }` and
 * `{ tag: 'link', attrs: { ... } }`), so this module only edits the managed
 * entries inside that array and leaves every other frontmatter key and head
 * entry (custom meta, preloads, scripts, strings) untouched.
 *
 * Pure functions only: no DOM and no network. Validation separates hard errors
 * (missing title, unsafe URLs) from warnings and from generic display
 * recommendations, which are explicitly not search-ranking rules.
 */
import { isMap, isSeq, parseDocument } from 'yaml';
import type { SeoFields, SeoInspection, SeoIssue, SeoSeverity } from './models.ts';
import { splitPage, validateFrontmatterText } from '../editor/frontmatter.ts';
import { liveUrlForPage } from '../editor/page.ts';
import { pageRoute } from '../editor/routes.ts';
import { compactUrl, isProtocolRelative, schemeOf } from '../editor/url-policy.ts';

export const SEO_FIELD_KEYS: ReadonlyArray<keyof SeoFields> = [
  'title',
  'description',
  'canonicalUrl',
  'ogTitle',
  'ogDescription',
  'ogImage',
  'robots',
  'twitterCard',
  'twitterTitle',
  'twitterDescription',
  'twitterImage',
];

export function emptySeoFields(): SeoFields {
  return {
    title: '',
    description: '',
    canonicalUrl: '',
    ogTitle: '',
    ogDescription: '',
    ogImage: '',
    robots: '',
    twitterCard: '',
    twitterTitle: '',
    twitterDescription: '',
    twitterImage: '',
  };
}

interface ManagedHeadDefinition {
  tag: 'meta' | 'link';
  /** Attribute that identifies the entry, e.g. `property` for og:title. */
  attr: 'property' | 'name' | 'rel';
  /** Canonical value of the identifying attribute. */
  key: string;
  /** Attribute that carries the value. */
  valueAttr: 'content' | 'href';
  field: keyof SeoFields;
}

/**
 * Managed head entries in the deterministic order applySeo writes them.
 * Meta keys are matched case-insensitively on read and on cleanup so a
 * hand-written `property: OG:Title` is still treated as managed.
 */
const MANAGED_HEAD: ReadonlyArray<ManagedHeadDefinition> = [
  { tag: 'link', attr: 'rel', key: 'canonical', valueAttr: 'href', field: 'canonicalUrl' },
  { tag: 'meta', attr: 'name', key: 'robots', valueAttr: 'content', field: 'robots' },
  { tag: 'meta', attr: 'property', key: 'og:title', valueAttr: 'content', field: 'ogTitle' },
  { tag: 'meta', attr: 'property', key: 'og:description', valueAttr: 'content', field: 'ogDescription' },
  { tag: 'meta', attr: 'property', key: 'og:image', valueAttr: 'content', field: 'ogImage' },
  { tag: 'meta', attr: 'name', key: 'twitter:card', valueAttr: 'content', field: 'twitterCard' },
  { tag: 'meta', attr: 'name', key: 'twitter:title', valueAttr: 'content', field: 'twitterTitle' },
  { tag: 'meta', attr: 'name', key: 'twitter:description', valueAttr: 'content', field: 'twitterDescription' },
  { tag: 'meta', attr: 'name', key: 'twitter:image', valueAttr: 'content', field: 'twitterImage' },
];

const META_KEY_TO_FIELD: ReadonlyMap<string, keyof SeoFields> = new Map(
  MANAGED_HEAD.filter((definition) => definition.tag === 'meta').map((definition) => [definition.key, definition.field])
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scalarText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function normalizeSeoFields(input: Partial<SeoFields> | null | undefined): SeoFields {
  const out = emptySeoFields();
  if (!input) return out;
  for (const key of SEO_FIELD_KEYS) {
    const value = input[key];
    out[key] = typeof value === 'string' ? value.trim() : '';
  }
  return out;
}

/** Managed field for a Starlight head entry, or null when the entry is unmanaged. */
function managedFieldOf(entry: unknown): keyof SeoFields | null {
  if (!isRecord(entry)) return null;
  const tag = typeof entry.tag === 'string' ? entry.tag.trim().toLowerCase() : '';
  if (!isRecord(entry.attrs)) return null;
  const attrs = entry.attrs;
  if (tag === 'link') {
    const rel = typeof attrs.rel === 'string' ? attrs.rel.trim().toLowerCase() : '';
    return rel === 'canonical' ? 'canonicalUrl' : null;
  }
  if (tag === 'meta') {
    // Open Graph tags are conventionally `property`, Twitter/robots `name`,
    // but either attribute is honoured when reading and de-duplicating.
    const rawKey =
      typeof attrs.property === 'string'
        ? attrs.property
        : typeof attrs.name === 'string'
          ? attrs.name
          : '';
    return META_KEY_TO_FIELD.get(rawKey.trim().toLowerCase()) ?? null;
  }
  return null;
}

/**
 * Read Starlight-compatible SEO fields from raw frontmatter.
 *
 * Never throws: malformed YAML, non-mapping frontmatter and malformed head
 * entries all fall back to empty fields. URLs are returned as written;
 * validation is a separate step (validateSeoFields / applySeo).
 */
export function readSeo(frontmatter: string): SeoFields {
  const fields = emptySeoFields();
  if (!frontmatter.trim()) return fields;
  let doc: ReturnType<typeof parseDocument>;
  try {
    doc = parseDocument(frontmatter);
  } catch {
    return fields;
  }
  if (doc.errors.length) return fields;
  let data: unknown;
  try {
    data = doc.toJS();
  } catch {
    return fields;
  }
  if (!isRecord(data)) return fields;

  fields.title = scalarText(data.title);
  fields.description = scalarText(data.description);
  if (!Array.isArray(data.head)) return fields;
  const valueAttrByField = new Map<keyof SeoFields, 'content' | 'href'>(
    MANAGED_HEAD.map((definition) => [definition.field, definition.valueAttr])
  );
  for (const entry of data.head) {
    const field = managedFieldOf(entry);
    if (!field) continue;
    const attrs = (entry as Record<string, unknown>).attrs as Record<string, unknown>;
    const value = scalarText(attrs[valueAttrByField.get(field) ?? 'content']);
    // Later duplicate managed entries win, matching how applySeo collapses
    // them into a single entry.
    if (value) fields[field] = value;
  }
  return fields;
}

/** Trimmed managed fields; throws when a non-empty canonical/image URL is unsafe. */
function validateAndNormalizeForApply(next: SeoFields): SeoFields {
  const desired = normalizeSeoFields(next);
  if (!desired.title) throw new Error('A page needs a title.');

  const urlChecks: ReadonlyArray<[keyof SeoFields, SeoUrlKind, string]> = [
    ['canonicalUrl', 'canonical', 'Canonical URL'],
    ['ogImage', 'image', 'Open Graph image URL'],
    ['twitterImage', 'image', 'Twitter image URL'],
  ];
  for (const [field, kind, label] of urlChecks) {
    if (!desired[field]) continue;
    const check = checkSeoUrl(desired[field], kind);
    if (!check.ok) throw new Error(label + ' is not allowed: ' + check.reason);
  }
  return desired;
}

function buildManagedHeadEntries(fields: SeoFields): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  for (const definition of MANAGED_HEAD) {
    const value = fields[definition.field];
    if (!value) continue;
    entries.push({
      tag: definition.tag,
      attrs: { [definition.attr]: definition.key, [definition.valueAttr]: value },
    });
  }
  return entries;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => deepEqual(value, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function nodeToJs(node: unknown, doc: ReturnType<typeof parseDocument>): unknown {
  if (node && typeof node === 'object' && 'toJS' in node) {
    const toJS = (node as { toJS?: unknown }).toJS;
    if (typeof toJS === 'function') {
      try {
        return (toJS as (this: unknown, doc: unknown) => unknown).call(node, doc);
      } catch {
        return node;
      }
    }
  }
  return node;
}

/**
 * Replace the managed entries in the YAML `head` sequence while keeping the
 * existing node objects for unmanaged entries (so their comments survive).
 * Falls back to replacing the whole list when the existing nodes cannot be
 * mapped back to the parsed data.
 */
function writeHead(doc: ReturnType<typeof parseDocument>, existingHead: unknown[], newHead: unknown[]): void {
  if (newHead.length === 0) {
    doc.delete('head');
    return;
  }
  const managedEntries = newHead.filter((entry) => managedFieldOf(entry) !== null);
  const keptCount = newHead.length - managedEntries.length;
  const existingNode = existingHead.length > 0 ? (doc.get('head', true) as unknown) : undefined;
  if (keptCount > 0 && existingNode !== undefined && isSeq(existingNode) && existingNode.items.length === existingHead.length) {
    const items = existingNode.items as unknown[];
    const keptItems = items.filter((item) => managedFieldOf(nodeToJs(item, doc)) === null);
    if (keptItems.length === keptCount) {
      const managedSeq = doc.createNode(managedEntries);
      const managedItems = isSeq(managedSeq) ? (managedSeq.items as unknown[]) : [];
      existingNode.items = [...keptItems, ...managedItems] as typeof existingNode.items;
      return;
    }
  }
  doc.set('head', newHead);
}

/**
 * Apply SEO edits to raw frontmatter, preserving unknown keys, comments, YAML
 * formatting and unmanaged head entries. Returns the original string untouched
 * when nothing would change.
 *
 * Managed head entries are de-duplicated, moved after the unmanaged entries in
 * the fixed MANAGED_HEAD order, and deleted when their field is emptied.
 */
export function applySeo(frontmatter: string, next: SeoFields): string {
  const desired = validateAndNormalizeForApply(next);
  const doc = parseDocument(frontmatter.trim() ? frontmatter : '');
  if (doc.errors.length) {
    throw new Error('Page frontmatter is not valid YAML: ' + doc.errors[0].message);
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error('Frontmatter must be a YAML mapping of key: value pairs.');
  }
  let data: unknown;
  try {
    data = doc.toJS();
  } catch {
    data = null;
  }
  if (data !== null && data !== undefined && !isRecord(data)) {
    throw new Error('Frontmatter must be a YAML mapping of key: value pairs.');
  }
  const record = isRecord(data) ? data : {};

  const prev = readSeo(frontmatter);
  let existingHead: unknown[] = [];
  if (Object.prototype.hasOwnProperty.call(record, 'head') && record.head !== null && record.head !== undefined) {
    if (!Array.isArray(record.head)) {
      throw new Error('Page head must be a list of Starlight head entries.');
    }
    existingHead = record.head;
  }

  const kept = existingHead.filter((entry) => managedFieldOf(entry) === null);
  const newHead = [...kept, ...buildManagedHeadEntries(desired)];

  const titleChanged = desired.title !== prev.title;
  const descriptionChanged = desired.description !== prev.description;
  const headChanged = !deepEqual(existingHead, newHead);

  if (!titleChanged && !descriptionChanged && !headChanged) return frontmatter;

  if (titleChanged) doc.set('title', desired.title);
  if (descriptionChanged) {
    if (desired.description) doc.set('description', desired.description);
    else doc.delete('description');
  }
  if (headChanged) writeHead(doc, existingHead, newHead);

  return doc.toString({ lineWidth: 0 }).trimEnd();
}

/* ------------------------------------------------------------ URL checks */

export type SeoUrlKind = 'canonical' | 'image';

export interface SeoUrlCheck {
  ok: boolean;
  /** Trimmed URL when allowed, '' when the input was empty. */
  url: string | null;
  reason: string;
}

const URL_WHITESPACE_RE = /[\s\u0000-\u001f\u007f]/;

/**
 * Conservative check for SEO URLs. Allowed: absolute http(s) URLs with a host,
 * and relative or root-relative site paths. Rejected: every other scheme
 * (javascript:, data:, mailto:, ...), protocol-relative `//host`, backslashes,
 * whitespace/control characters and malformed absolute URLs.
 */
export function checkSeoUrl(value: unknown, kind: SeoUrlKind = 'canonical'): SeoUrlCheck {
  const invalid = (reason: string): SeoUrlCheck => ({ ok: false, url: null, reason });
  if (typeof value !== 'string') return invalid('Enter a URL or site path.');
  const raw = value.trim();
  if (!raw) return { ok: true, url: '', reason: '' };
  if (URL_WHITESPACE_RE.test(raw)) return invalid('URLs cannot contain spaces or control characters.');
  if (raw.includes('\\')) return invalid('URLs cannot contain backslashes; use forward slashes.');

  const compact = compactUrl(raw);
  const scheme = schemeOf(compact);
  if (scheme) {
    if (scheme !== 'http' && scheme !== 'https') {
      return invalid('Only http:// and https:// URLs are allowed; ' + scheme + ': is not safe here.');
    }
    if (!/^https?:\/\//i.test(compact)) return invalid('Enter a complete http:// or https:// URL.');
    try {
      const parsed = new URL(raw);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
        return invalid('Enter a complete http:// or https:// URL with a host name.');
      }
    } catch {
      return invalid('Enter a valid http:// or https:// URL.');
    }
    return { ok: true, url: raw, reason: '' };
  }

  if (isProtocolRelative(compact)) return invalid('Protocol-relative URLs starting with // are not allowed.');
  const firstSegment = compact.split(/[/?#]/, 1)[0] ?? '';
  if (firstSegment.includes(':')) return invalid('Enter an http(s) URL or a relative site path.');
  if (compact.startsWith('#') || compact.startsWith('?')) {
    return invalid(
      kind === 'canonical'
        ? 'Enter an http(s) URL or an absolute or relative page path, not a fragment or query.'
        : 'Enter an http(s) URL or a path to an image, not a fragment or query.'
    );
  }
  return { ok: true, url: raw, reason: '' };
}

/* -------------------------------------------------------------- validation */

export interface SeoValidationContext {
  /** Repository path of the page, copied onto every issue. */
  path?: string;
  /** Expected live URL of the page; used to flag a mismatched canonical link. */
  expectedUrl?: string;
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

/**
 * True when a canonical URL points at the expected live URL. A root-relative
 * expected URL (site base only, no origin) is matched against the canonical
 * URL's path and query because the origin is not known to the caller.
 */
export function canonicalMatchesExpected(canonical: string, expected: string): boolean {
  const c = canonical.trim();
  const e = expected.trim();
  if (!c || !e) return false;
  if (stripTrailingSlashes(c) === stripTrailingSlashes(e)) return true;
  if (/^https?:\/\//i.test(c) && e.startsWith('/')) {
    try {
      const canonicalUrl = new URL(c);
      const expectedUrl = new URL(e, 'https://expected.invalid');
      return (
        stripTrailingSlashes(canonicalUrl.pathname + canonicalUrl.search) ===
        stripTrailingSlashes(expectedUrl.pathname + expectedUrl.search)
      );
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Validate SEO fields and return issues with explicit severities:
 * - error: missing title, unsafe/invalid canonical or image URL;
 * - warning: missing description, missing Open Graph fields/twitter card,
 *   canonical mismatch, robots noindex;
 * - recommendation: length guidance and absolute-image advice. These are
 *   generic display recommendations for this site, not ranking rules.
 */
export function validateSeoFields(fields: SeoFields, context: SeoValidationContext = {}): SeoIssue[] {
  const issues: SeoIssue[] = [];
  const path = context.path;
  const add = (severity: SeoSeverity, code: string, message: string): void => {
    if (path !== undefined) issues.push({ severity, code, message, path });
    else issues.push({ severity, code, message });
  };

  const title = (fields.title ?? '').trim();
  const description = (fields.description ?? '').trim();
  const canonicalUrl = (fields.canonicalUrl ?? '').trim();
  const ogTitle = (fields.ogTitle ?? '').trim();
  const ogDescription = (fields.ogDescription ?? '').trim();
  const ogImage = (fields.ogImage ?? '').trim();
  const robots = (fields.robots ?? '').trim();
  const twitterCard = (fields.twitterCard ?? '').trim();
  const twitterImage = (fields.twitterImage ?? '').trim();

  if (!title) {
    add('error', 'missing-title', 'A page needs a title.');
  } else if (title.length > 60) {
    add(
      'recommendation',
      'title-length',
      'Title is ' + title.length + ' characters; 60 or fewer avoids truncation in search results (a display recommendation, not a ranking rule).'
    );
  }

  if (!description) {
    add('warning', 'missing-description', 'Add a meta description so search results and social previews have a summary.');
  } else if (description.length < 50 || description.length > 160) {
    add(
      'recommendation',
      'description-length',
      'Description is ' +
        description.length +
        ' characters; 50–160 characters stays readable in search results (a general recommendation, not a ranking rule).'
    );
  }

  if (canonicalUrl) {
    const check = checkSeoUrl(canonicalUrl, 'canonical');
    if (!check.ok) {
      add('error', 'invalid-canonical-url', 'Canonical URL is not allowed: ' + check.reason);
    } else if (context.expectedUrl && !canonicalMatchesExpected(canonicalUrl, context.expectedUrl)) {
      add(
        'warning',
        'canonical-mismatch',
        'Canonical URL (' + canonicalUrl + ') differs from this page’s live URL (' + context.expectedUrl + ').'
      );
    }
  }

  if (!ogTitle) {
    add('warning', 'missing-og-title', 'Add an Open Graph title (og:title) so social previews show a useful heading.');
  }
  if (!ogDescription) {
    add('warning', 'missing-og-description', 'Add an Open Graph description (og:description) for social previews.');
  }
  if (!ogImage) {
    add('warning', 'missing-og-image', 'Add an Open Graph image (og:image) for social previews.');
  } else {
    const check = checkSeoUrl(ogImage, 'image');
    if (!check.ok) {
      add('error', 'invalid-og-image-url', 'Open Graph image URL is not allowed: ' + check.reason);
    } else if (!/^https?:\/\//i.test(ogImage)) {
      add(
        'recommendation',
        'relative-og-image',
        'Open Graph image is a relative path; an absolute http(s) URL works best because social sites fetch it without page context.'
      );
    }
  }

  if (!twitterCard) {
    add('warning', 'missing-twitter-card', 'Add a twitter:card value (for example summary or summary_large_image) for X/Twitter previews.');
  }

  if (twitterImage) {
    const check = checkSeoUrl(twitterImage, 'image');
    if (!check.ok) {
      add('error', 'invalid-twitter-image-url', 'Twitter image URL is not allowed: ' + check.reason);
    } else if (!/^https?:\/\//i.test(twitterImage)) {
      add(
        'recommendation',
        'relative-twitter-image',
        'Twitter image is a relative path; an absolute http(s) URL works best because social sites fetch it without page context.'
      );
    }
  }

  if (/\bnoindex\b/i.test(robots)) {
    add('warning', 'noindex', 'robots contains "noindex", so search engines are asked not to index this page.');
  }

  return issues;
}

/* ------------------------------------------------------ repository checks */

export interface SeoRepositoryOptions {
  contentRoot: string;
  /**
   * Path base (for example `/project-documentation`) or full site URL used to
   * build each page's expected live URL.
   */
  siteBase: string;
  /**
   * Optional list of local image files known to exist (for example
   * `public/images/og.png` or `/images/og.png`). When provided, local
   * ogImage/twitterImage references that are not in this list are reported as
   * `missing-social-image` warnings. Remote http(s) images are not checked.
   */
  pingImagePaths?: string[];
}

export interface SeoRepositorySummary {
  errors: number;
  warnings: number;
  recommendations: number;
  pages: number;
}

export interface SeoRepositoryResult {
  pages: SeoInspection[];
  /** Repository-level issues (duplicates, missing local social images); each also appears on its page. */
  issues: SeoIssue[];
  summary: SeoRepositorySummary;
}

function normalizeDuplicateText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function pageRouteSafe(pagePath: string, contentRoot: string): string {
  const prefix = contentRoot.replace(/\/+$/, '') + '/';
  return pagePath.startsWith(prefix) ? pageRoute(pagePath, contentRoot) : '/';
}

function normalizeImageKey(value: string): string {
  let key = value.trim().replace(/\\/g, '/').split(/[?#]/, 1)[0] ?? '';
  key = key.replace(/\/{2,}/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/^public\//i, '');
  try {
    key = decodeURIComponent(key);
  } catch {
    // Keep the raw key when it is not valid percent-encoding.
  }
  return key;
}

/** Repository public-file key (`images/og.png`) for a local image reference, or null when it is remote/invalid. */
function localImageKey(reference: string, route: string, siteBase: string): string | null {
  const raw = reference.trim();
  if (!raw || /^https?:\/\//i.test(raw) || raw.startsWith('//')) return null;
  if (URL_WHITESPACE_RE.test(raw) || raw.includes('\\')) return null;
  let pathOnly = raw.split(/[?#]/, 1)[0] ?? '';
  if (!pathOnly) return null;
  const base = siteBase.trim().replace(/\/+$/, '');
  let basePath = base;
  if (/^https?:\/\//i.test(base)) {
    try {
      basePath = new URL(base).pathname.replace(/\/+$/, '');
    } catch {
      basePath = '';
    }
  }
  if (pathOnly.startsWith('/') && basePath && basePath !== '/' && basePath.startsWith('/')) {
    if (pathOnly === basePath) pathOnly = '/';
    else if (pathOnly.startsWith(basePath + '/')) pathOnly = pathOnly.slice(basePath.length);
  }
  try {
    const origin = 'https://seo.invalid';
    const documentUrl = new URL(route.startsWith('/') ? route : '/' + route, origin);
    if (!documentUrl.pathname.endsWith('/')) documentUrl.pathname += '/';
    const resolved = new URL(pathOnly, documentUrl);
    if (resolved.origin !== origin) return null;
    return normalizeImageKey(resolved.pathname);
  } catch {
    return null;
  }
}

/**
 * Inspect every content page's SEO fields plus repository-level concerns:
 * pages that fail to parse (invalid-frontmatter errors, never a crash),
 * duplicate titles (`duplicate-title`), duplicate descriptions
 * (`duplicate-description`) and, when pingImagePaths is supplied, local
 * social images that do not exist (`missing-social-image`).
 */
export function inspectRepositorySeo(
  pages: ReadonlyArray<{ path: string; text: string }>,
  options: SeoRepositoryOptions
): SeoRepositoryResult {
  const contentPrefix = options.contentRoot.replace(/\/+$/, '') + '/';
  const existingImages =
    options.pingImagePaths === undefined ? null : new Set(options.pingImagePaths.map(normalizeImageKey));
  const empty = emptySeoFields();

  interface WorkItem {
    index: number;
    path: string;
    fields: SeoFields;
    baseIssues: SeoIssue[];
    valid: boolean;
  }

  const items: WorkItem[] = pages.map((page, index) => {
    const { frontmatter } = splitPage(page.text);
    const yamlError = validateFrontmatterText(frontmatter);
    if (yamlError) {
      return {
        index,
        path: page.path,
        fields: { ...empty },
        baseIssues: [{ severity: 'error', code: 'invalid-frontmatter', message: yamlError, path: page.path }],
        valid: false,
      };
    }
    const fields = readSeo(frontmatter);
    const expectedUrl = page.path.startsWith(contentPrefix)
      ? liveUrlForPage(page.path, options.contentRoot, options.siteBase)
      : undefined;
    const issues = validateSeoFields(fields, expectedUrl ? { path: page.path, expectedUrl } : { path: page.path });
    return { index, path: page.path, fields, baseIssues: issues, valid: true };
  });

  const extraByIndex = new Map<number, SeoIssue[]>();
  const addExtra = (index: number, issue: SeoIssue): void => {
    const list = extraByIndex.get(index);
    if (list) list.push(issue);
    else extraByIndex.set(index, [issue]);
  };

  // Duplicate titles: case-insensitive, collapsed whitespace.
  const titleGroups = new Map<string, WorkItem[]>();
  for (const item of items) {
    if (!item.valid) continue;
    const key = normalizeDuplicateText(item.fields.title);
    if (!key) continue;
    const group = titleGroups.get(key);
    if (group) group.push(item);
    else titleGroups.set(key, [item]);
  }
  for (const item of items) {
    if (!item.valid) continue;
    const key = normalizeDuplicateText(item.fields.title);
    const group = key ? titleGroups.get(key) : undefined;
    if (!group || group.length < 2) continue;
    const others = group.filter((other) => other.index !== item.index).map((other) => other.path);
    addExtra(item.index, {
      severity: 'warning',
      code: 'duplicate-title',
      message:
        'Title “' +
        item.fields.title +
        '” is also used by ' +
        others.join(', ') +
        '. Make titles unique so bookmarks and search results are distinguishable.',
      path: item.path,
    });
  }

  // Duplicate descriptions.
  const descriptionGroups = new Map<string, WorkItem[]>();
  for (const item of items) {
    if (!item.valid) continue;
    const key = normalizeDuplicateText(item.fields.description);
    if (!key) continue;
    const group = descriptionGroups.get(key);
    if (group) group.push(item);
    else descriptionGroups.set(key, [item]);
  }
  for (const item of items) {
    if (!item.valid) continue;
    const key = normalizeDuplicateText(item.fields.description);
    const group = key ? descriptionGroups.get(key) : undefined;
    if (!group || group.length < 2) continue;
    const others = group.filter((other) => other.index !== item.index).map((other) => other.path);
    addExtra(item.index, {
      severity: 'warning',
      code: 'duplicate-description',
      message: 'Description duplicates the one used by ' + others.join(', ') + '. Write a unique summary for each page.',
      path: item.path,
    });
  }

  // Missing local social images, when the caller supplied the available files.
  if (existingImages) {
    for (const item of items) {
      if (!item.valid) continue;
      const route = pageRouteSafe(item.path, options.contentRoot);
      const references: Array<[string, string]> = [
        ['ogImage', item.fields.ogImage],
        ['twitterImage', item.fields.twitterImage],
      ];
      for (const [label, reference] of references) {
        if (!reference) continue;
        const key = localImageKey(reference, route, options.siteBase);
        if (key === null) continue; // remote or invalid; handled elsewhere
        if (existingImages.has(key)) continue;
        addExtra(item.index, {
          severity: 'warning',
          code: 'missing-social-image',
          message:
            'Social image (' + label + ') “' +
            reference +
            '” references a local file that was not found' +
            (key ? ' (looked for “' + key + '”).' : '.'),
          path: item.path,
        });
      }
    }
  }

  const inspections: SeoInspection[] = items.map((item) => ({
    path: item.path,
    fields: item.fields,
    issues: [...item.baseIssues, ...(extraByIndex.get(item.index) ?? [])],
  }));
  const issues = items.flatMap((item) => extraByIndex.get(item.index) ?? []);

  const summary: SeoRepositorySummary = { errors: 0, warnings: 0, recommendations: 0, pages: inspections.length };
  for (const inspection of inspections) {
    for (const issue of inspection.issues) {
      if (issue.severity === 'error') summary.errors += 1;
      else if (issue.severity === 'warning') summary.warnings += 1;
      else summary.recommendations += 1;
    }
  }
  return { pages: inspections, issues, summary };
}
