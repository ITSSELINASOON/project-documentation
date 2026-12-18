/*
 * Redirect rules, static redirect pages, sitemap inspection and navigation
 * checks for the documentation CMS (Phase 10).
 *
 * GitHub Pages (without a custom server) cannot emit HTTP 301/302 responses
 * from repository files, so an enabled redirect is built as a small static
 * HTML page at the source path containing a meta refresh, a script
 * `location.replace`, a canonical link and a visible fallback link. That page
 * is served with HTTP 200 by the host; the rule's `status` is kept as intent
 * for future HTTP-level hosting.
 *
 * Pure functions only: no DOM, no filesystem. Callers pass repository contents
 * and write the files returned by buildRedirectFiles during the build.
 */
import type { RedirectRule, RedirectsData } from './models.ts';
import { RESERVED_ROUTE_SEGMENTS } from '../console/page-paths.ts';
import { emptyMeta, readMeta, splitPage, validateFrontmatterText } from '../editor/frontmatter.ts';
import { liveUrlForPage } from '../editor/page.ts';
import { compactUrl, isProtocolRelative, schemeOf } from '../editor/url-policy.ts';

export const REDIRECTS_FALLBACK: RedirectsData = { version: 1, redirects: [] };

/** Top-level routes that must never be redirected: pages tooling routes plus API routes. */
export const RESERVED_REDIRECT_SEGMENTS: ReadonlySet<string> = new Set([...RESERVED_ROUTE_SEGMENTS, 'api', '_image']);

const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;
const SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;
const SAFE_PATH_RE = /^\/[A-Za-z0-9][A-Za-z0-9._~\/-]*$/;
const SUFFIX_RE = /^[?#][A-Za-z0-9._~\-/=&%+?#]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/* ----------------------------------------------------------- data validation */

/**
 * Structural validation for `.docs-cms/redirects.json`. Throws clear errors for
 * corrupt shapes so the store never silently overwrites a broken file. URL
 * safety, collisions and loops are checked separately by validateRedirectRules
 * so a loaded file with a bad path can still be opened and repaired in the UI.
 */
export function validateRedirectsData(value: unknown): RedirectsData {
  if (!isRecord(value)) throw new Error('Redirects must be a JSON object.');
  if (value.version !== 1) throw new Error('Redirects have an unsupported version (expected 1).');
  if (!Array.isArray(value.redirects)) throw new Error('Redirects must include a redirects list.');
  const seen = new Set<string>();
  const redirects: RedirectRule[] = value.redirects.map((entry, index) => {
    const label = 'Redirect ' + (index + 1);
    if (!isRecord(entry)) throw new Error(label + ' must be an object.');
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id) throw new Error(label + ' needs a non-empty id.');
    if (seen.has(id)) throw new Error('Duplicate redirect id "' + id + '".');
    seen.add(id);
    if (typeof entry.source !== 'string' || !entry.source.trim()) throw new Error(label + ' needs a source path.');
    if (typeof entry.destination !== 'string' || !entry.destination.trim()) {
      throw new Error(label + ' needs a destination URL or path.');
    }
    if (entry.status !== 301 && entry.status !== 302 && entry.status !== 307 && entry.status !== 308) {
      throw new Error(label + ' has an unsupported status (expected 301, 302, 307 or 308).');
    }
    if (typeof entry.enabled !== 'boolean') throw new Error(label + ' must say whether it is enabled (true or false).');
    const rule: RedirectRule = {
      id,
      source: entry.source.trim(),
      destination: entry.destination.trim(),
      status: entry.status,
      enabled: entry.enabled,
    };
    for (const key of ['note', 'createdAt', 'updatedAt'] as const) {
      if (entry[key] === undefined) continue;
      if (typeof entry[key] !== 'string') throw new Error(label + ' has an invalid ' + key + '.');
      rule[key] = entry[key];
    }
    return rule;
  });
  return { version: 1, redirects };
}

/* -------------------------------------------------------------- normalization */

export type RedirectFailureCode = 'invalid-source' | 'reserved-source' | 'invalid-destination';

export type RedirectNormalizeResult =
  | { ok: true; value: string }
  | { ok: false; error: string; code: RedirectFailureCode };

function normalizeBasePath(siteBase: string | undefined): string {
  const raw = (siteBase ?? '').trim();
  if (!raw) return '';
  let path = raw;
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return '';
    }
  }
  path = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!path.startsWith('/')) path = '/' + path;
  path = path.replace(/\/+$/, '');
  return path;
}

function stripSiteBase(path: string, base: string): string {
  if (!base || base === '/') return path;
  if (path === base) return '/';
  if (path.startsWith(base + '/')) return path.slice(base.length) || '/';
  return path;
}

function normalizeInternalPath(
  rawPath: string,
  siteBase: string | undefined,
  kind: 'source' | 'destination'
): RedirectNormalizeResult {
  const failCode: RedirectFailureCode = kind === 'source' ? 'invalid-source' : 'invalid-destination';
  const fail = (error: string, code: RedirectFailureCode = failCode): RedirectNormalizeResult => ({
    ok: false,
    error,
    code,
  });
  const label = kind === 'source' ? 'Redirect source' : 'Redirect destination';
  let path = rawPath.trim();
  if (!path) {
    return fail(kind === 'source' ? 'Enter a redirect source path, such as /old-page/.' : 'Enter a redirect destination URL or path.');
  }
  if (CONTROL_OR_SPACE_RE.test(path)) return fail(label + ' cannot contain spaces or control characters.');
  if (path.includes('\\')) return fail(label + ' cannot contain backslashes; use forward slashes.');
  if (!path.startsWith('/')) {
    return fail(label + (kind === 'source' ? ' must start with /.' : ' must start with a site path such as /new-page/.'));
  }
  if (kind === 'source' && /[?#]/.test(path)) {
    return fail('Redirect source cannot include a query string or #fragment.');
  }
  if (path.startsWith('//')) {
    return fail(
      kind === 'source'
        ? 'Redirect source must be a site path, not a protocol-relative URL.'
        : 'Protocol-relative destinations starting with // are not allowed.'
    );
  }

  path = path.replace(/\/{2,}/g, '/');
  path = stripSiteBase(path, normalizeBasePath(siteBase));
  if (path.length > 1) path = path.replace(/\/+$/, '');
  if (!path) path = '/';

  if (path === '/') {
    if (kind === 'source') return fail('The site root cannot be a redirect source.');
    return { ok: true, value: '/' };
  }
  const segments = path.slice(1).split('/');
  const decoded: string[] = [];
  for (const segment of segments) {
    if (!segment) return fail(label + ' cannot contain empty path segments.');
    let value = segment;
    if (value.includes('%')) {
      try {
        value = decodeURIComponent(value);
      } catch {
        return fail(label + ' contains invalid percent-encoding.');
      }
    }
    if (value === '.' || value === '..') return fail(label + ' cannot contain . or .. path segments.');
    if (!SEGMENT_RE.test(value)) {
      return fail(label + ' may only contain letters, numbers, dots, dashes, underscores and tildes.');
    }
    decoded.push(value);
  }
  const normalized = '/' + decoded.join('/');
  if (kind === 'source') {
    const first = decoded[0].toLowerCase();
    if (RESERVED_REDIRECT_SEGMENTS.has(first)) {
      return fail('/' + first + ' is a reserved site route and cannot be used as a redirect source.', 'reserved-source');
    }
  }
  if (!SAFE_PATH_RE.test(normalized)) {
    return fail(label + ' must start with a letter or number and use only URL-safe characters.');
  }
  return { ok: true, value: normalized };
}

/**
 * Normalize and validate a redirect source. Requires a leading `/`, strips a
 * configured site base, collapses duplicate slashes, removes a trailing slash,
 * decodes percent-encoded segments and rejects queries/hashes, dot segments,
 * backslashes, whitespace, protocol-relative forms, the root path and reserved
 * site routes (`/admin`, `/api`, `/_astro`, ...).
 */
export function normalizeRedirectSource(source: string, siteBase = ''): RedirectNormalizeResult {
  return normalizeInternalPath(source, siteBase, 'source');
}

/**
 * Normalize and validate a redirect destination. External destinations must be
 * complete http(s) URLs and are kept as written. Internal destinations must
 * be absolute site paths, may carry a URL-safe `?query`/`#fragment`, have the
 * site base stripped and are normalized like sources (the root `/` is allowed).
 */
export function normalizeRedirectDestination(destination: string, siteBase = ''): RedirectNormalizeResult {
  const fail = (error: string): RedirectNormalizeResult => ({ ok: false, error, code: 'invalid-destination' });
  const raw = (typeof destination === 'string' ? destination : '').trim();
  if (!raw) return fail('Enter a redirect destination URL or path.');
  if (CONTROL_OR_SPACE_RE.test(raw)) return fail('Redirect destination cannot contain spaces or control characters.');
  if (raw.includes('\\')) return fail('Redirect destination cannot contain backslashes; use forward slashes.');

  const compact = compactUrl(raw);
  const scheme = schemeOf(compact);
  if (scheme) {
    if (scheme !== 'http' && scheme !== 'https') {
      return fail('Redirect destination must be an http(s) URL or a site path; ' + scheme + ': is not allowed.');
    }
    if (!/^https?:\/\//i.test(compact)) return fail('Enter a complete http:// or https:// destination URL.');
    try {
      const parsed = new URL(raw);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
        return fail('Enter a complete http:// or https:// destination URL with a host name.');
      }
    } catch {
      return fail('Enter a valid http:// or https:// destination URL.');
    }
    return { ok: true, value: raw };
  }
  if (isProtocolRelative(compact)) return fail('Protocol-relative destinations starting with // are not allowed.');
  if (!raw.startsWith('/')) return fail('Redirect destination must start with / or be an http(s) URL.');

  const marker = /[?#]/.exec(raw);
  const pathPart = marker ? raw.slice(0, marker.index) : raw;
  const suffix = marker ? raw.slice(marker.index) : '';
  if (suffix) {
    if (!SUFFIX_RE.test(suffix)) return fail('Redirect destination query strings and fragments may only contain URL-safe characters.');
    let decodedSuffix: string;
    try {
      decodedSuffix = decodeURIComponent(suffix);
    } catch {
      return fail('Redirect destination contains invalid percent-encoding.');
    }
    if (/[\u0000-\u001f\u007f\s<>"'`\\]/.test(decodedSuffix)) {
      return fail('Redirect destination query strings and fragments may only contain URL-safe characters.');
    }
  }
  if (!pathPart.startsWith('/')) return fail('Redirect destination must start with a site path such as /new-page/.');
  const normalizedPath = normalizeInternalPath(pathPart, siteBase, 'destination');
  if (!normalizedPath.ok) return normalizedPath;
  return { ok: true, value: normalizedPath.value + suffix };
}

function internalDestinationPath(destination: string): string | null {
  if (!destination.startsWith('/')) return null;
  const marker = destination.search(/[?#]/);
  const path = marker === -1 ? destination : destination.slice(0, marker);
  return path || '/';
}

/* ----------------------------------------------------------- rule validation */

export interface RedirectValidationOptions {
  /** Site base path (for example `/project-documentation`) stripped from internal paths. */
  siteBase?: string;
  /** Existing page routes, with or without a trailing slash (for example `/voxelworld/blocks/`). */
  existingRoutes?: string[];
  /** Extra protected path prefixes (for example `/api/v2`). */
  reservedPrefixes?: string[];
}

export interface RedirectValidationError {
  code: string;
  message: string;
  index: number;
  redirectId?: string;
  field?: 'id' | 'source' | 'destination' | 'status' | 'rule';
}

export interface RedirectWarning {
  code: string;
  message: string;
  index: number;
  redirectId?: string;
  field?: 'source' | 'destination';
}

export interface RedirectValidationResult {
  errors: RedirectValidationError[];
  warnings: RedirectWarning[];
  /**
   * Copies of the rules that passed every check, with normalized source and
   * destination. Rules with errors are excluded; disabled valid rules are kept.
   */
  normalized: RedirectRule[];
}

interface CompiledRule {
  source?: string;
  destination?: string;
  destPath: string | null;
  internalDest: boolean;
}

function existingRouteKey(route: string, siteBase: string): string | null {
  let path = route.trim();
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return null;
    }
  }
  path = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!path.startsWith('/')) path = '/' + path;
  path = stripSiteBase(path, normalizeBasePath(siteBase));
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return path.toLowerCase();
}

function normalizeReservedPrefix(prefix: string): string {
  let value = prefix.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase();
  if (!value) return '';
  if (!value.startsWith('/')) value = '/' + value;
  value = value.replace(/\/+$/, '');
  return value === '/' ? '' : value;
}

/**
 * Validate redirect rules and return structured errors, warnings and the clean
 * normalized rules. Errors cover invalid/reserved sources, invalid/unsafe
 * destinations, duplicate ids, duplicate sources, self-redirects, collisions
 * with existing page routes, reserved prefixes and enabled redirect loops.
 * Warnings cover non-looping chains between enabled rules. Loops are followed
 * only through enabled rules; duplicate/collision checks look at every rule so
 * a disabled draft cannot silently conflict once enabled.
 */
export function validateRedirectRules(
  rules: ReadonlyArray<RedirectRule>,
  options: RedirectValidationOptions = {}
): RedirectValidationResult {
  const siteBase = options.siteBase ?? '';
  const reservedPrefixes = (options.reservedPrefixes ?? []).map(normalizeReservedPrefix).filter(Boolean);
  const existingRoutes = new Map<string, string>();
  for (const route of options.existingRoutes ?? []) {
    const key = existingRouteKey(route, siteBase);
    if (key && !existingRoutes.has(key)) existingRoutes.set(key, route);
  }

  const errorsByIdx: RedirectValidationError[][] = rules.map(() => []);
  const warningsByIdx: RedirectWarning[][] = rules.map(() => []);
  const compiled: CompiledRule[] = rules.map(() => ({ destPath: null, internalDest: false }));
  const seenIds = new Map<string, number>();
  const seenSources = new Map<string, number>();

  const addError = (
    index: number,
    field: RedirectValidationError['field'],
    code: string,
    message: string
  ): void => {
    const id = (rules[index]?.id ?? '').trim();
    errorsByIdx[index].push({ code, message, field, index, ...(id ? { redirectId: id } : {}) });
  };
  const addWarning = (index: number, field: RedirectWarning['field'], code: string, message: string): void => {
    const id = (rules[index]?.id ?? '').trim();
    warningsByIdx[index].push({ code, message, field, index, ...(id ? { redirectId: id } : {}) });
  };
  const idLabel = (index: number): string => {
    const id = (rules[index]?.id ?? '').trim();
    return id ? '"' + id + '"' : '#' + (index + 1);
  };

  rules.forEach((rule, index) => {
    const id = typeof rule.id === 'string' ? rule.id.trim() : '';
    if (!id) addError(index, 'id', 'invalid-id', 'Redirect needs a non-empty id.');
    else if (seenIds.has(id)) addError(index, 'id', 'duplicate-id', 'Redirect id "' + id + '" is already used by ' + idLabel(seenIds.get(id)!) + '.');
    else seenIds.set(id, index);

    if (rule.status !== 301 && rule.status !== 302 && rule.status !== 307 && rule.status !== 308) {
      addError(index, 'status', 'invalid-status', 'Redirect status must be 301, 302, 307 or 308.');
    }

    const sourceResult = normalizeRedirectSource(typeof rule.source === 'string' ? rule.source : '', siteBase);
    if (!sourceResult.ok) {
      addError(index, 'source', sourceResult.code, sourceResult.error);
    } else {
      compiled[index].source = sourceResult.value;
      const sourceLower = sourceResult.value.toLowerCase();
      for (let p = 0; p < reservedPrefixes.length; p += 1) {
        const prefix = reservedPrefixes[p];
        if (sourceLower === prefix || sourceLower.startsWith(prefix + '/')) {
          addError(index, 'source', 'reserved-source', 'Redirect source "' + sourceResult.value + '" is inside the reserved path "' + prefix + '".');
          break;
        }
      }
      const route = existingRoutes.get(sourceLower);
      if (route !== undefined) {
        addError(index, 'source', 'source-conflict', 'Redirect source "' + sourceResult.value + '" conflicts with the existing page route "' + route + '".');
      }
    }

    const destResult = normalizeRedirectDestination(typeof rule.destination === 'string' ? rule.destination : '', siteBase);
    if (!destResult.ok) {
      addError(index, 'destination', destResult.code, destResult.error);
    } else {
      compiled[index].destination = destResult.value;
      const destPath = internalDestinationPath(destResult.value);
      compiled[index].destPath = destPath;
      compiled[index].internalDest = destPath !== null;
    }

    if (compiled[index].source && compiled[index].internalDest && compiled[index].destPath === compiled[index].source) {
      addError(index, 'destination', 'self-redirect', 'Redirect source "' + compiled[index].source + '" points to itself.');
    }

    const source = compiled[index].source;
    if (source) {
      const first = seenSources.get(source);
      if (first !== undefined) {
        addError(index, 'source', 'duplicate-source', 'Redirect source "' + source + '" is already used by redirect ' + idLabel(first) + '.');
      } else {
        seenSources.set(source, index);
      }
    }
  });

  // Enabled-rule graph for chain and loop detection. The first rule for a
  // source owns the edge (later duplicates are already errors) and self-loops
  // are excluded because they carry their own error.
  const enabledBySource = new Map<string, number>();
  rules.forEach((rule, index) => {
    const entry = compiled[index];
    if (!rule.enabled || !entry.source || !entry.destination) return;
    if (entry.internalDest && entry.destPath === entry.source) return;
    if (!enabledBySource.has(entry.source)) enabledBySource.set(entry.source, index);
  });
  const nextEnabledSource = (source: string): string | undefined => {
    const index = enabledBySource.get(source);
    if (index === undefined) return undefined;
    const entry = compiled[index];
    if (!entry.internalDest || !entry.destPath) return undefined;
    if (entry.destPath === entry.source) return undefined;
    return enabledBySource.has(entry.destPath) ? entry.destPath : undefined;
  };

  const loopMessages = new Map<string, string>();
  const resolvedOk = new Set<string>();
  for (const startKey of enabledBySource.keys()) {
    if (loopMessages.has(startKey) || resolvedOk.has(startKey)) continue;
    const pathKeys: string[] = [];
    const position = new Map<string, number>();
    let current: string | undefined = startKey;
    let outcome:
      | { kind: 'ok' }
      | { kind: 'new-loop'; chain: string[]; cycleStart: number }
      | { kind: 'known-loop'; message: string } = { kind: 'ok' };
    while (current !== undefined) {
      if (position.has(current)) {
        outcome = { kind: 'new-loop', chain: [...pathKeys, current], cycleStart: position.get(current)! };
        break;
      }
      if (loopMessages.has(current)) {
        outcome = { kind: 'known-loop', message: loopMessages.get(current)! };
        break;
      }
      if (resolvedOk.has(current)) {
        outcome = { kind: 'ok' };
        break;
      }
      position.set(current, pathKeys.length);
      pathKeys.push(current);
      current = nextEnabledSource(current);
    }
    if (outcome.kind === 'ok') {
      for (const key of pathKeys) resolvedOk.add(key);
    } else if (outcome.kind === 'new-loop') {
      for (let i = 0; i < pathKeys.length; i += 1) {
        const chain = outcome.chain.slice(i);
        // For rules that sit on the cycle itself, show the step that returns to them.
        if (i >= outcome.cycleStart && chain[chain.length - 1] !== pathKeys[i]) chain.push(pathKeys[i]);
        loopMessages.set(pathKeys[i], 'Redirect loop detected: ' + chain.join(' → ') + '.');
      }
    } else {
      for (const key of pathKeys) loopMessages.set(key, outcome.message);
    }
  }
  for (const [sourceKey, message] of loopMessages) {
    const index = enabledBySource.get(sourceKey);
    if (index !== undefined) addError(index, 'destination', 'redirect-loop', message);
  }

  // Non-looping chains through another enabled redirect are a warning.
  for (const [sourceKey, index] of enabledBySource) {
    if (loopMessages.has(sourceKey)) continue;
    const next = nextEnabledSource(sourceKey);
    if (next === undefined) continue;
    const targetIndex = enabledBySource.get(next)!;
    if (targetIndex === index) continue;
    addWarning(
      index,
      'destination',
      'redirect-chain',
      'Redirect "' + sourceKey + '" chains through "' + next + '"; point it directly at the final destination.'
    );
  }

  const normalized: RedirectRule[] = [];
  rules.forEach((rule, index) => {
    if (errorsByIdx[index].length > 0) return;
    const entry = compiled[index];
    if (!entry.source || !entry.destination) return;
    normalized.push({
      ...rule,
      id: rule.id.trim(),
      source: entry.source,
      destination: entry.destination,
    });
  });

  return {
    errors: rules.flatMap((_, index) => errorsByIdx[index]),
    warnings: rules.flatMap((_, index) => warningsByIdx[index]),
    normalized,
  };
}

/* --------------------------------------------------------------- build output */

/** `dist`-relative output file for a redirect source, e.g. `/voxelworld/blocks` → `voxelworld/blocks/index.html`. */
export function redirectOutputPath(source: string): string {
  const result = normalizeRedirectSource(source);
  if (!result.ok) throw new Error(result.error);
  return result.value.slice(1) + '/index.html';
}

export interface RedirectChainStep {
  id: string;
  source: string;
  destination: string;
  enabled: boolean;
}

export interface RedirectChainOptions {
  siteBase?: string;
  includeDisabled?: boolean;
}

/**
 * Follow a source through internal redirect rules (first matching rule per
 * source wins). Stops at an external destination, a missing rule or a cycle
 * (a repeated source is not appended twice). Disabled rules are skipped unless
 * includeDisabled is set.
 */
export function redirectChain(
  rules: ReadonlyArray<RedirectRule>,
  source: string,
  options: RedirectChainOptions = {}
): RedirectChainStep[] {
  const siteBase = options.siteBase ?? '';
  const start = normalizeRedirectSource(source, siteBase);
  if (!start.ok) return [];
  const bySource = new Map<string, RedirectRule>();
  for (const rule of rules) {
    if (!rule.enabled && !options.includeDisabled) continue;
    const normalized = normalizeRedirectSource(rule.source, siteBase);
    if (!normalized.ok || bySource.has(normalized.value)) continue;
    bySource.set(normalized.value, rule);
  }
  const steps: RedirectChainStep[] = [];
  const visited = new Set<string>();
  let current: string | undefined = start.value;
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    const rule = bySource.get(current);
    if (!rule) break;
    const dest = normalizeRedirectDestination(rule.destination, siteBase);
    const destination = dest.ok ? dest.value : rule.destination.trim();
    steps.push({ id: rule.id, source: current, destination, enabled: rule.enabled });
    if (!dest.ok) break;
    const destPath = internalDestinationPath(destination);
    if (destPath === null) break;
    current = destPath;
  }
  return steps;
}

export interface RedirectHtmlOptions {
  /** Site base path stripped from stored internal destinations before rendering. */
  siteBase?: string;
  /** Public prefix prepended to internal destinations (for example `https://example.com/project-documentation`). Defaults to siteBase. */
  hrefBase?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeScriptJson(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Render a self-contained static redirect page for one rule. The destination
 * is validated (unsafe schemes throw); every interpolation is HTML-escaped and
 * the script target is JSON-encoded with `<`, `>`, `&` and line separators
 * escaped so a hostile path cannot break out of the attribute or script tag.
 */
export function renderRedirectHtml(rule: Pick<RedirectRule, 'source' | 'destination'>, options: RedirectHtmlOptions = {}): string {
  const siteBase = options.siteBase ?? '';
  const dest = normalizeRedirectDestination(rule.destination, siteBase);
  if (!dest.ok) throw new Error('Cannot render redirect HTML: ' + dest.error);
  let target: string;
  if (/^https?:\/\//i.test(dest.value)) {
    target = dest.value;
  } else {
    const prefixRaw = options.hrefBase !== undefined ? options.hrefBase : siteBase;
    const prefixTrimmed = prefixRaw.trim();
    if (prefixTrimmed && CONTROL_OR_SPACE_RE.test(prefixTrimmed)) {
      throw new Error('Cannot render redirect HTML: hrefBase contains spaces or control characters.');
    }
    let prefix = prefixTrimmed.replace(/\/+$/, '');
    if (prefix === '/') prefix = '';
    if (prefix && !prefix.startsWith('/') && !/^https?:\/\//i.test(prefix)) {
      throw new Error('Cannot render redirect HTML: hrefBase must be an http(s) URL or a site path.');
    }
    target = prefix + dest.value;
  }
  const attrTarget = escapeHtml(target);
  const jsTarget = escapeScriptJson(target);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<!-- Static HTML redirect page (meta refresh + script), not an HTTP 301/302 redirect. -->',
    '<meta name="robots" content="noindex">',
    '<link rel="canonical" href="' + attrTarget + '">',
    '<meta http-equiv="refresh" content="0; url=' + attrTarget + '">',
    '<title>Redirecting</title>',
    '<script>location.replace(' + jsTarget + ');</script>',
    '</head>',
    '<body>',
    '<p>This page has moved to <a href="' + attrTarget + '">' + attrTarget + '</a>.</p>',
    '<p>If you are not redirected automatically, follow the link above.</p>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export interface RedirectBuildOptions extends RedirectValidationOptions, RedirectHtmlOptions {}

/**
 * Build output files for enabled rules that pass validateRedirectRules. Rules
 * with errors are skipped (run validateRedirectRules for diagnostics); callers
 * such as the Astro build integration write these files into `dist`.
 */
export function buildRedirectFiles(
  rules: ReadonlyArray<RedirectRule>,
  options: RedirectBuildOptions = {}
): Array<{ path: string; html: string }> {
  const validation = validateRedirectRules(rules, {
    siteBase: options.siteBase,
    existingRoutes: options.existingRoutes,
    reservedPrefixes: options.reservedPrefixes,
  });
  return validation.normalized
    .filter((rule) => rule.enabled)
    .map((rule) => ({
      path: redirectOutputPath(rule.source),
      html: renderRedirectHtml(rule, { siteBase: options.siteBase, hrefBase: options.hrefBase }),
    }));
}

/* ------------------------------------------------------------ sitemap checks */

export interface SitemapInspection {
  /** Unique `<loc>` URLs in document order. */
  listed: string[];
  /** Expected URLs with no matching `<loc>` entry, in expected order. */
  missing: string[];
  /** Listed URLs that do not match any expected URL, in document order. */
  stale: string[];
  /** Listed URLs that appear more than once (one entry per duplicated URL). */
  duplicates: string[];
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#(?:[xX][0-9a-fA-F]+|[0-9]+)|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        break;
    }
    try {
      const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      return String.fromCodePoint(code);
    } catch {
      return match;
    }
  });
}

/** Extract decoded `<loc>` values from sitemap XML without a DOM parser. */
export function parseSitemapUrls(sitemapXml: string): string[] {
  const withoutComments = sitemapXml.replace(/<!--[\s\S]*?-->/g, '');
  const urls: string[] = [];
  const locRe = /<(?:[A-Za-z_][\w.-]*:)?loc(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?loc\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = locRe.exec(withoutComments)) !== null) {
    let raw = match[1].trim();
    const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw);
    if (cdata) raw = cdata[1].trim();
    else raw = decodeXmlEntities(raw).trim();
    if (raw) urls.push(raw);
  }
  return urls;
}

interface UrlKey {
  origin: string | null;
  path: string;
  full: string | null;
}

function stripTrailingPath(value: string): string {
  if (value === '/') return '/';
  const stripped = value.replace(/\/+$/, '');
  return stripped || '/';
}

function urlKey(raw: string): UrlKey | null {
  const value = raw.trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      const path = stripTrailingPath(parsed.pathname) + parsed.search;
      return { origin: parsed.origin, path, full: parsed.origin + path };
    } catch {
      return null;
    }
  }
  try {
    const candidate = value.startsWith('//')
      ? 'https:' + value
      : value.startsWith('/')
        ? value
        : '/' + value;
    const parsed = new URL(candidate, 'https://relative.invalid');
    return { origin: null, path: stripTrailingPath(parsed.pathname) + parsed.search, full: null };
  } catch {
    return null;
  }
}

interface SiteBaseInfo {
  origin: string | null;
  basePath: string;
}

function siteBaseInfo(siteBase: string): SiteBaseInfo {
  const raw = siteBase.trim();
  if (!raw) return { origin: null, basePath: '' };
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const basePath = parsed.pathname.replace(/\/+$/, '');
      return { origin: parsed.origin, basePath: basePath === '/' ? '' : basePath };
    } catch {
      return { origin: null, basePath: '' };
    }
  }
  return { origin: null, basePath: normalizeBasePath(raw) };
}

function expectedMatchesListed(expected: UrlKey, listed: UrlKey, base: SiteBaseInfo): boolean {
  if (expected.origin !== null) {
    if (listed.origin !== null) return expected.full === listed.full;
    return expected.path === listed.path;
  }
  if (base.origin !== null && listed.origin !== null && listed.origin !== base.origin) return false;
  const candidates = new Set<string>([expected.path]);
  if (base.basePath) {
    const joined = expected.path === '/' ? base.basePath : base.basePath + expected.path;
    candidates.add(stripTrailingPath(joined));
  }
  return candidates.has(listed.path);
}

/**
 * Compare sitemap XML against the URLs pages are expected to have.
 * `siteBase` may be empty, a path base (`/project-documentation`) or a full
 * site URL (`https://example.com/project-documentation`):
 * - absolute and root-relative URLs are matched by path (and origin when known);
 * - a relative expected URL is also tried with the site base path prepended;
 * - trailing slashes are ignored for comparison, but returned strings are the
 *   original values from the inputs.
 */
export function inspectSitemap(sitemapXml: string, expectedUrls: string[], siteBase: string): SitemapInspection {
  const base = siteBaseInfo(siteBase);
  const locations = parseSitemapUrls(sitemapXml);
  const counts = new Map<string, number>();
  const listed: string[] = [];
  for (const url of locations) {
    const count = (counts.get(url) ?? 0) + 1;
    counts.set(url, count);
    if (count === 1) listed.push(url);
  }
  const duplicates = [...counts.entries()].filter(([, count]) => count > 1).map(([url]) => url);
  const listedKeys = listed.map((url) => urlKey(url));
  const expectedKeys = expectedUrls.map((url) => urlKey(url));

  const missing = expectedUrls.filter((raw, index) => {
    const key = expectedKeys[index];
    if (!key) return true;
    return !listedKeys.some((entry) => entry !== null && expectedMatchesListed(key, entry, base));
  });
  const stale = listed.filter((_, index) => {
    const entry = listedKeys[index];
    if (!entry) return true;
    return !expectedKeys.some((key) => key !== null && expectedMatchesListed(key, entry, base));
  });
  return { listed, missing, stale, duplicates };
}

/* --------------------------------------------------------- navigation checks */

export type NavigationSeverity = 'error' | 'warning' | 'info';

export interface NavigationIssue {
  severity: NavigationSeverity;
  code: string;
  message: string;
  path?: string;
}

export interface NavigationRoute {
  path: string;
  url: string;
  hidden: boolean;
  project: string;
}

export interface NavigationInspectionOptions {
  contentRoot: string;
  /** Restrict checks to a single project folder (first directory under contentRoot). */
  projectSlug?: string;
  /** Optional site base path for route URLs; defaults to '' (site-relative routes). */
  siteBase?: string;
}

export interface NavigationInspection {
  issues: NavigationIssue[];
  routes: NavigationRoute[];
  /** Live URLs produced by more than one page (for example blocks.mdx and blocks/index.mdx). */
  duplicates: string[];
}

interface NavigationEntry {
  index: number;
  path: string;
  url: string;
  project: string;
  /** Folder relative to the project (or to contentRoot for site-level pages); '.' for the project/root itself. */
  dirRel: string;
  hidden: boolean;
  order: number | null;
  invalid: boolean;
}

/**
 * Inspect sidebar navigation metadata across content pages. Starlight
 * autogenerates navigation from folders, so every page appears unless it sets
 * `sidebar.hidden: true`. Deterministic checks:
 * - invalid frontmatter (warning; navigation defaults are assumed);
 * - hidden pages (info);
 * - pages that build to the same URL (warning; also returned in `duplicates`);
 * - duplicate `sidebar.order` among visible pages in the same folder (warning);
 * - projects and subfolders without an index overview page (info suggestion).
 * Pass projectSlug to limit route output and checks to one project folder.
 */
export function inspectNavigation(
  pages: ReadonlyArray<{ path: string; text: string }>,
  options: NavigationInspectionOptions
): NavigationInspection {
  const contentRoot = options.contentRoot.replace(/\/+$/, '');
  const prefix = contentRoot + '/';
  const scope = options.projectSlug?.trim() ?? '';
  const siteBase = options.siteBase ?? '';

  const entries: NavigationEntry[] = [];
  pages.forEach((page, index) => {
    if (!page.path.startsWith(prefix)) return;
    const rel = page.path.slice(prefix.length).replace(/\\/g, '/');
    const segments = rel.split('/');
    if (segments.some((segment) => !segment)) return;
    const project = segments.length < 2 ? '' : segments[0];
    if (scope && project !== scope) return;
    const dirRel = segments.length < 2 ? '.' : segments.slice(1, -1).join('/') || '.';
    const route = liveUrlForPage(page.path, contentRoot, siteBase);
    const { frontmatter } = splitPage(page.text);
    const invalid = validateFrontmatterText(frontmatter) !== null;
    let meta = emptyMeta();
    if (!invalid) {
      try {
        meta = readMeta(frontmatter);
      } catch {
        meta = emptyMeta();
      }
    }
    entries.push({
      index,
      path: page.path,
      url: route,
      project,
      dirRel,
      hidden: meta.sidebarHidden,
      order: meta.sidebarOrder,
      invalid,
    });
  });

  const baseIssues: NavigationIssue[] = [];
  const extraByEntry = new Map<number, NavigationIssue[]>();
  const addExtra = (entryIndex: number, issue: NavigationIssue): void => {
    const list = extraByEntry.get(entryIndex);
    if (list) list.push(issue);
    else extraByEntry.set(entryIndex, [issue]);
  };

  // Duplicate output routes (for example blocks.mdx and blocks/index.mdx).
  const routeGroups = new Map<string, NavigationEntry[]>();
  for (const entry of entries) {
    const key = entry.url.toLowerCase();
    const group = routeGroups.get(key);
    if (group) group.push(entry);
    else routeGroups.set(key, [entry]);
  }
  const duplicates: string[] = [];
  for (const group of routeGroups.values()) {
    if (group.length < 2) continue;
    duplicates.push(group[0].url);
    for (const entry of group) {
      const others = group.filter((other) => other.index !== entry.index).map((other) => other.path);
      addExtra(entry.index, {
        severity: 'warning',
        code: 'duplicate-route',
        message: 'This page builds to the same URL as ' + others.join(', ') + ' (' + entry.url + ').',
        path: entry.path,
      });
    }
  }

  // Duplicate sidebar.order among visible pages in the same folder.
  const orderGroups = new Map<string, NavigationEntry[]>();
  for (const entry of entries) {
    if (entry.hidden || entry.order === null) continue;
    const key = entry.project + '\u0000' + entry.dirRel + '\u0000' + String(entry.order);
    const group = orderGroups.get(key);
    if (group) group.push(entry);
    else orderGroups.set(key, [entry]);
  }
  for (const entry of entries) {
    if (entry.hidden || entry.order === null) continue;
    const group = orderGroups.get(entry.project + '\u0000' + entry.dirRel + '\u0000' + String(entry.order));
    if (!group || group.length < 2) continue;
    const others = group.filter((other) => other.index !== entry.index).map((other) => other.path);
    const folder = entry.dirRel === '.' ? entry.project : entry.project ? entry.project + '/' + entry.dirRel : entry.dirRel;
    addExtra(entry.index, {
      severity: 'warning',
      code: 'duplicate-order',
      message:
        'Sidebar order ' +
        entry.order +
        ' is also used by ' +
        others.join(', ') +
        ' in ' +
        (folder ? '“' + folder + '”' : 'the site root') +
        '.',
      path: entry.path,
    });
  }

  // Missing index overview pages per project and per subfolder.
  const folderIssues: NavigationIssue[] = [];
  const projectHasIndex = new Map<string, boolean>();
  const folderHasIndex = new Map<string, boolean>();
  for (const entry of entries) {
    const rel = entry.path.slice(prefix.length).replace(/\\/g, '/');
    const fileName = rel.slice(rel.lastIndexOf('/') + 1);
    if (!/^index\.mdx?$/i.test(fileName)) continue;
    if (entry.project && entry.dirRel === '.') projectHasIndex.set(entry.project, true);
    if (entry.dirRel !== '.') folderHasIndex.set(entry.project + '/' + entry.dirRel, true);
  }
  const seenProjects = new Set<string>();
  const seenFolders = new Set<string>();
  for (const entry of entries) {
    if (entry.project && !seenProjects.has(entry.project)) {
      seenProjects.add(entry.project);
      if (!projectHasIndex.get(entry.project)) {
        folderIssues.push({
          severity: 'info',
          code: 'missing-project-index',
          message: 'Project “' + entry.project + '” has no index page; add ' + entry.project + '/index.mdx so the project has a landing page.',
          path: prefix + entry.project + '/index.mdx',
        });
      }
    }
    if (entry.dirRel !== '.') {
      const folderKey = entry.project + '/' + entry.dirRel;
      if (!seenFolders.has(folderKey)) {
        seenFolders.add(folderKey);
        if (!folderHasIndex.get(folderKey)) {
          folderIssues.push({
            severity: 'info',
            code: 'missing-folder-index',
            message: 'Folder “' + folderKey + '” has no index page; add an overview page if readers should land there from the sidebar.',
            path: prefix + folderKey + '/index.mdx',
          });
        }
      }
    }
  }
  folderIssues.sort((a, b) => (a.path ?? '').localeCompare(b.path ?? '') || a.code.localeCompare(b.code));

  const routes: NavigationRoute[] = entries.map((entry) => ({
    path: entry.path,
    url: entry.url,
    hidden: entry.hidden,
    project: entry.project,
  }));

  for (const entry of entries) {
    if (entry.invalid) {
      baseIssues.push({
        severity: 'warning',
        code: 'invalid-frontmatter',
        message: 'Frontmatter could not be parsed; navigation checks assume default sidebar settings.',
        path: entry.path,
      });
    }
    if (entry.hidden) {
      baseIssues.push({
        severity: 'info',
        code: 'hidden-page',
        message: 'Page is hidden from the sidebar (sidebar.hidden: true).',
        path: entry.path,
      });
    }
    baseIssues.push(...(extraByEntry.get(entry.index) ?? []));
  }

  return { issues: [...baseIssues, ...folderIssues], routes, duplicates };
}
