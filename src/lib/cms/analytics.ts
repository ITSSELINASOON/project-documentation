/*
 * Read-only analytics adapters for the documentation CMS (Phase 11).
 *
 * Every provider call uses the injected `fetchImpl`; credentials are supplied
 * by the caller (kept in browser session storage, never written to repository
 * settings) and are only ever sent in the Authorization header. No function in
 * this module logs credentials, embeds them in URLs or error messages, or
 * invents missing metrics: absent response fields stay undefined and missing
 * rows stay empty. HTTP 401/403 becomes status 'permission'; other failures
 * become status 'error' with the token scrubbed from the message.
 *
 * Adapter behaviour (current documented APIs, clearly marked so a future API
 * change is easy to spot):
 *
 * - Plausible: GET {endpoint}/api/v2/stats/aggregate, /breakdown and
 *   /timeseries with `site_id`, `period=custom&date=from,to` and metrics
 *   `visitors,pageviews,bounce_rate,visit_duration`. Token: API key as Bearer.
 *   Bounce rate is converted from Plausible's percentage to a 0..1 fraction.
 *   Default endpoint https://plausible.io. No search-query data is available.
 *
 * - Umami: self-hosted style routes GET {endpoint}/api/websites/{siteId}/stats
 *   and /metrics with millisecond `startAt`/`endAt` timestamps. The endpoint
 *   must be configured (an HTTPS origin explicitly trusted via allowedOrigins
 *   or a root-relative same-origin proxy path that serves those paths); there
 *   is no default. Token: API key / login token as Bearer.
 *
 * Endpoint trust: default Plausible/GA4 origins are always trusted; every
 * custom absolute endpoint must be HTTPS on an explicitly allowed origin (no
 * wildcards, credentials, query or fragment), while root-relative same-origin
 * proxy paths are covered by CSP 'self'. Analytics fetches use
 * `redirect: 'error'` so credentials cannot follow a redirect to another origin.
 *   Pages use `type=path` (current API; older releases used `type=url`), then
 *   `type=referrer`, `type=device`, `type=country`. The stats response may be
 *   the current flat numbers or the older `{ value }` wrappers. No trend or
 *   search-query data is read.
 *
 * - GA4: POST runReport bodies to
 *   https://analyticsdata.googleapis.com/v1beta/properties/{propertyId}:runReport
 *   with an OAuth access token, or, when a custom endpoint is configured, POST
 *   the same bodies to `{endpoint}?property={propertyId}` (a token-holding
 *   proxy that forwards to the Data API and returns the runReport JSON shape).
 *   Supports totals, top pages and trend only; sources/devices/countries and
 *   search queries are reported as unsupported via `capabilities` and empty
 *   arrays.
 */
import type {
  AnalyticsConfig,
  AnalyticsCredentials,
  AnalyticsProviderId,
  AnalyticsRow,
  AnalyticsSnapshot,
  AnalyticsTrendPoint,
} from './models.ts';

export const ANALYTICS_PROVIDERS: ReadonlyArray<AnalyticsProviderId> = ['plausible', 'umami', 'ga4'];
export const ANALYTICS_CAPABILITIES: ReadonlyArray<string> = ['totals', 'topPages', 'sources', 'devices', 'countries', 'queries', 'trend'];

const PLAUSIBLE_DEFAULT_ENDPOINT = 'https://plausible.io';
const GA4_DEFAULT_ENDPOINT = 'https://analyticsdata.googleapis.com';

/* ------------------------------------------------- trusted origins & CSP */

/** Build-time env var holding extra trusted analytics origins (comma or space separated). */
export const ANALYTICS_ORIGINS_ENV = 'CMS_ANALYTICS_ORIGINS';
/** Meta tag the admin page emits with the effective trusted analytics origins. */
export const ANALYTICS_ALLOWED_ORIGINS_META = 'cms-analytics-allowed-origins';
/** Provider origins trusted without extra configuration. */
export const ANALYTICS_DEFAULT_ORIGINS: ReadonlyArray<string> = [PLAUSIBLE_DEFAULT_ENDPOINT, GA4_DEFAULT_ENDPOINT];
/** GitHub API origin the admin console always needs in connect-src. */
export const ANALYTICS_GITHUB_ORIGIN = 'https://api.github.com';
export const MAX_ANALYTICS_EXTRA_ORIGINS = 16;
export const MAX_ANALYTICS_ALLOWED_ORIGINS = ANALYTICS_DEFAULT_ORIGINS.length + MAX_ANALYTICS_EXTRA_ORIGINS;

export type AnalyticsOriginResult = { ok: true; value: string } | { ok: false; error: string };

/** Strictly validate one HTTPS origin: no wildcards, credentials, path, query, fragment or controls. */
export function normalizeAnalyticsOrigin(raw: string): AnalyticsOriginResult {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { ok: false, error: 'Missing origin.' };
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return { ok: false, error: 'The origin cannot contain spaces or control characters.' };
  if (value.includes('*')) return { ok: false, error: 'The origin must not contain wildcards.' };
  if (!/^https:\/\//i.test(value)) return { ok: false, error: 'The origin must start with https://.' };
  if (value.includes('?') || value.includes('#')) return { ok: false, error: 'The origin must not have a query string or fragment.' };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: 'The origin is not a valid URL.' };
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) return { ok: false, error: 'The origin must be an https:// origin with a host name.' };
  if (parsed.username || parsed.password) return { ok: false, error: 'The origin must not embed usernames or passwords.' };
  if (parsed.pathname !== '/' && parsed.pathname !== '') return { ok: false, error: 'The origin must not include a path.' };
  const authority = value.slice('https://'.length).replace(/\/+$/, '');
  if (!authority || authority.includes('/') || authority.includes('\\')) {
    return { ok: false, error: 'The origin must not include a path.' };
  }
  return { ok: true, value: parsed.origin };
}

/** Parse a raw origin list into normalized, deduped HTTPS origins up to `limit`. */
export function parseAnalyticsOrigins(
  raw: string | ReadonlyArray<string> | null | undefined,
  limit: number = MAX_ANALYTICS_EXTRA_ORIGINS
): { origins: string[]; rejected: string[] } {
  const tokens: string[] = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string')
    : typeof raw === 'string'
      ? raw.split(/[\s,]+/)
      : [];
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  const origins: string[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const text = token.trim();
    if (!text) continue;
    const check = normalizeAnalyticsOrigin(text);
    if (!check.ok) {
      rejected.push(text);
      continue;
    }
    if (seen.has(check.value)) continue;
    if (origins.length >= max) {
      rejected.push(text);
      continue;
    }
    seen.add(check.value);
    origins.push(check.value);
  }
  return { origins, rejected };
}

/** Effective analytics origins the browser may send tokens to: provider defaults + trusted extras. */
export function buildAnalyticsAllowedOrigins(extraRaw?: string | ReadonlyArray<string> | null): string[] {
  const allowed = [...ANALYTICS_DEFAULT_ORIGINS];
  const seen = new Set<string>(allowed);
  for (const origin of parseAnalyticsOrigins(extraRaw, MAX_ANALYTICS_EXTRA_ORIGINS).origins) {
    if (seen.has(origin)) continue;
    seen.add(origin);
    allowed.push(origin);
  }
  return allowed;
}

/** Exact connect-src source expression for the admin page CSP (no wildcard origins). */
export function buildAnalyticsConnectSrc(extraRaw?: string | ReadonlyArray<string> | null): string {
  const origins = ["'self'", ANALYTICS_GITHUB_ORIGIN];
  const seen = new Set<string>([ANALYTICS_GITHUB_ORIGIN]);
  for (const origin of buildAnalyticsAllowedOrigins(extraRaw)) {
    if (seen.has(origin)) continue;
    seen.add(origin);
    origins.push(origin);
  }
  return origins.join(' ');
}
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86400000;

type ProviderLabel = 'Plausible' | 'Umami' | 'Google Analytics 4';

function providerLabel(provider: AnalyticsProviderId | ''): string {
  if (provider === 'plausible') return 'Plausible';
  if (provider === 'umami') return 'Umami';
  if (provider === 'ga4') return 'Google Analytics 4';
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/* ------------------------------------------------------------- date ranges */

function parseIsoDate(value: string): { year: number; month: number; day: number } | null {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return { year, month, day };
}

function utcStartMs(value: string): number {
  const parts = parseIsoDate(value);
  if (!parts) throw new Error('Invalid start date.');
  return Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0);
}

function utcEndMs(value: string): number {
  const parts = parseIsoDate(value);
  if (!parts) throw new Error('Invalid end date.');
  return Date.UTC(parts.year, parts.month - 1, parts.day, 23, 59, 59, 999);
}

/**
 * Inclusive UTC date range for a preset ending today: 7d returns 7 dates
 * (today and the six days before it), 30d returns 30 dates, 90d returns 90.
 */
export function resolveDateRange(preset: '7d' | '30d' | '90d', now: Date = new Date()): { from: string; to: string } {
  const days = preset === '7d' ? 7 : preset === '30d' ? 30 : preset === '90d' ? 90 : 30;
  const base = Number.isFinite(now.getTime()) ? now : new Date();
  const toMs = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate());
  const fromMs = toMs - (days - 1) * DAY_MS;
  return { from: new Date(fromMs).toISOString().slice(0, 10), to: new Date(toMs).toISOString().slice(0, 10) };
}

/* ------------------------------------------------------------- error helpers */

class AnalyticsRequestError extends Error {
  readonly kind: 'permission' | 'error';
  constructor(kind: 'permission' | 'error', message: string) {
    super(message);
    this.name = 'AnalyticsRequestError';
    this.kind = kind;
  }
}

/** Remove credentials and control characters from any message shown to the user. */
export function sanitizeAnalyticsMessage(message: string, secrets: ReadonlyArray<string> = []): string {
  let text = typeof message === 'string' ? message : String(message ?? '');
  for (const secret of secrets) {
    const value = typeof secret === 'string' ? secret.trim() : '';
    if (!value) continue;
    text = text.split(value).join('[redacted]');
    let encoded = '';
    try {
      encoded = encodeURIComponent(value);
    } catch {
      encoded = '';
    }
    if (encoded && encoded !== value) text = text.split(encoded).join('[redacted]');
  }
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length > 300) text = text.slice(0, 297).trimEnd() + '...';
  return text;
}

function defaultEmptyMessage(
  status: AnalyticsSnapshot['status'],
  provider: AnalyticsProviderId | '',
  config: AnalyticsConfig | null | undefined
): string {
  const label = providerLabel(provider);
  if (status === 'unconfigured') {
    if (!provider) return 'Analytics is not configured. Choose Plausible, Umami or GA4 in settings.';
    const readyInRepo = Boolean(
      config &&
        config.provider === provider &&
        typeof config.siteId === 'string' &&
        config.siteId.trim() &&
        config.configured !== false
    );
    return readyInRepo
      ? 'Analytics is not connected in this browser session yet. Enter an API token to load data.'
      : 'Analytics is not configured. Choose a provider and site ID in settings.';
  }
  if (status === 'permission') {
    return label + ' denied access. Check that the token has permission to read analytics for this site.';
  }
  if (status === 'error') return 'Analytics data could not be loaded' + (label ? ' from ' + label : '') + '.';
  return '';
}

/**
 * Empty snapshot with no fabricated metrics. `configured` is false only for
 * status 'unconfigured'; permission and error snapshots come from a configured
 * provider attempt. `provider` falls back to `config.provider` when empty.
 */
export function emptyAnalyticsSnapshot(
  provider: AnalyticsProviderId | '',
  config: AnalyticsConfig | null | undefined,
  range: { from: string; to: string },
  status: AnalyticsSnapshot['status'] = 'unconfigured',
  message = '',
  fetchedAt: string = new Date().toISOString()
): AnalyticsSnapshot {
  const resolvedProvider: AnalyticsProviderId | '' =
    provider || (config && (config.provider === 'plausible' || config.provider === 'umami' || config.provider === 'ga4') ? config.provider : '');
  return {
    provider: resolvedProvider,
    configured: status !== 'unconfigured',
    status,
    message: message || defaultEmptyMessage(status, resolvedProvider, config),
    range: { from: range?.from ?? '', to: range?.to ?? '' },
    topPages: [],
    sources: [],
    devices: [],
    countries: [],
    queries: [],
    trend: [],
    fetchedAt,
    capabilities: [],
  };
}

function expectRecord(payload: unknown, label: ProviderLabel): Record<string, unknown> {
  if (!isRecord(payload)) throw new AnalyticsRequestError('error', label + ' returned an unexpected response shape.');
  return payload;
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  label: ProviderLabel
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, redirect: 'error' });
  } catch (err) {
    const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
    throw new AnalyticsRequestError('error', 'Could not reach ' + label + (detail ? ': ' + detail : '.'));
  }
  if (!response || typeof response !== 'object') {
    throw new AnalyticsRequestError('error', label + ' returned an unexpected response.');
  }
  const status = typeof response.status === 'number' ? response.status : 0;
  const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
  if (status === 401 || status === 403) {
    throw new AnalyticsRequestError(
      'permission',
      status === 401
        ? label + ' rejected the API token (HTTP 401). Check that the token is valid and has not expired.'
        : label + ' denied access (HTTP 403). Check that the token has permission to read analytics for this site.'
    );
  }
  if (!ok) {
    const statusText = typeof response.statusText === 'string' ? response.statusText.trim().slice(0, 60) : '';
    throw new AnalyticsRequestError(
      'error',
      label + ' returned HTTP ' + (status || 'error') + (statusText ? ' (' + statusText + ')' : '') + '.'
    );
  }
  try {
    return await response.json();
  } catch {
    throw new AnalyticsRequestError('error', label + ' returned a response that was not valid JSON.');
  }
}

/* --------------------------------------------------------- configuration */

type EndpointSyntax =
  | { ok: true; value: string; origin: string | null; relative: boolean }
  | { ok: false; error: string };

export type AnalyticsEndpointValidation =
  | { ok: true; value: string; origin: string | null; relative: boolean }
  | { ok: false; code: 'invalid' | 'untrusted'; error: string };

export interface AnalyticsEndpointOptions {
  /** Extra trusted HTTPS origins (for example operator-configured origins from the page meta tag). */
  allowedOrigins?: ReadonlyArray<string> | null;
}

function normalizeEndpointSyntax(raw: string): EndpointSyntax {
  const value = raw.trim();
  if (!value) return { ok: false, error: 'Missing API endpoint.' };
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, error: 'The API endpoint cannot contain spaces or control characters.' };
  }
  if (value.startsWith('/')) {
    if (value.startsWith('//')) return { ok: false, error: 'The API proxy path must start with a single / (not //).' };
    if (value.includes('\\')) return { ok: false, error: 'The API proxy path must not contain backslashes.' };
    if (value.includes('?') || value.includes('#')) {
      return { ok: false, error: 'The API endpoint must be a base URL without a query string or fragment.' };
    }
    let parsed: URL;
    try {
      parsed = new URL(value, 'https://analytics-proxy.invalid');
    } catch {
      return { ok: false, error: 'The API endpoint is not a valid URL.' };
    }
    if (parsed.origin !== 'https://analytics-proxy.invalid') {
      return { ok: false, error: 'The API proxy path must be a root-relative same-origin path.' };
    }
    const rawSegments = value.split('/');
    if (rawSegments.some((segment) => segment === '.' || segment === '..' || /^%2e{1,2}$/i.test(segment))) {
      return { ok: false, error: 'The API proxy path must not contain dot segments.' };
    }
    const path = parsed.pathname.replace(/\/+$/, '');
    if (!path || path === '/') {
      return { ok: false, error: 'The API proxy path must include a prefix such as /analytics/umami.' };
    }
    return { ok: true, value: path, origin: null, relative: true };
  }
  if (value.includes('*')) return { ok: false, error: 'The API endpoint must not contain wildcards.' };
  if (!/^https:\/\//i.test(value)) {
    return {
      ok: false,
      error: 'The API endpoint must use https:// or be a root-relative same-origin path such as /analytics/umami.',
    };
  }
  if (value.includes('\\')) return { ok: false, error: 'The API endpoint must not contain backslashes.' };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: 'The API endpoint is not a valid URL.' };
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    return { ok: false, error: 'The API endpoint must be an https:// URL with a host name.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'The API endpoint must not embed usernames or passwords; tokens are sent separately.' };
  }
  if (parsed.search || parsed.hash || value.includes('?') || value.includes('#')) {
    return { ok: false, error: 'The API endpoint must be a base URL without a query string or fragment.' };
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  const normalizedPath = path === '/' || path === '' ? '' : path;
  return { ok: true, value: parsed.origin + normalizedPath, origin: parsed.origin, relative: false };
}

/**
 * Validate an endpoint and enforce the trusted-origin policy: provider default
 * origins are always allowed, custom absolute endpoints must be HTTPS and on an
 * explicitly allowed origin, and root-relative same-origin proxy paths are
 * allowed because CSP 'self' covers them.
 */
export function validateAnalyticsEndpoint(raw: string, options: AnalyticsEndpointOptions = {}): AnalyticsEndpointValidation {
  const syntax = normalizeEndpointSyntax(raw);
  if (!syntax.ok) return { ok: false, code: 'invalid', error: syntax.error };
  if (syntax.relative) return syntax;
  const trusted = new Set<string>(ANALYTICS_DEFAULT_ORIGINS);
  for (const origin of parseAnalyticsOrigins(options.allowedOrigins ?? [], MAX_ANALYTICS_ALLOWED_ORIGINS).origins) {
    trusted.add(origin);
  }
  if (!trusted.has(syntax.origin as string)) {
    return {
      ok: false,
      code: 'untrusted',
      error:
        'The analytics endpoint origin ' +
        syntax.origin +
        ' is not trusted by this deployment. Use a root-relative same-origin proxy path such as /analytics/umami, or add the HTTPS origin to CMS_ANALYTICS_ORIGINS at build time (CSP connect-src).',
    };
  }
  return syntax;
}

function firstNonEmpty(...values: Array<string | undefined | null>): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/* ------------------------------------------------------------- Plausible */

const PLAUSIBLE_CAPABILITIES = ['totals', 'topPages', 'sources', 'devices', 'countries', 'trend'];

interface BreakdownEntry {
  label: string;
  values: Record<string, number | undefined>;
}

function plausibleAggregate(payload: Record<string, unknown>, metricOrder: string[]): Record<string, number | undefined> {
  const out: Record<string, number | undefined> = {};
  const results = payload.results;
  if (isRecord(results)) {
    for (const name of metricOrder) {
      const raw = results[name];
      const value = finiteNumber(raw) ?? (isRecord(raw) ? finiteNumber(raw.value) : undefined);
      if (value !== undefined) out[name] = value;
    }
    return out;
  }
  if (Array.isArray(results) && results.length > 0 && isRecord(results[0]) && Array.isArray(results[0].metrics)) {
    // Query-style response: rows carry metrics in the order requested.
    const queryMetrics =
      isRecord(payload.query) && Array.isArray(payload.query.metrics)
        ? payload.query.metrics.filter((name): name is string => typeof name === 'string')
        : metricOrder;
    const values = results[0].metrics as unknown[];
    queryMetrics.forEach((name, index) => {
      const value = finiteNumber(values[index]);
      if (value !== undefined) out[name.toLowerCase()] = value;
    });
  }
  return out;
}

function plausibleBreakdown(payload: Record<string, unknown>, dimensionKey: string, metricOrder: string[]): BreakdownEntry[] {
  const results = payload.results;
  if (!Array.isArray(results)) return [];
  const entries: BreakdownEntry[] = [];
  for (const row of results) {
    if (!isRecord(row)) continue;
    let label = '';
    const values: Record<string, number | undefined> = {};
    if (Array.isArray(row.metrics) || Array.isArray(row.dimensions)) {
      const dimensions = Array.isArray(row.dimensions) ? row.dimensions : [];
      const firstDim = dimensions[0];
      label = typeof firstDim === 'string' ? firstDim : firstDim === undefined || firstDim === null ? '' : String(firstDim);
      const metrics = Array.isArray(row.metrics) ? (row.metrics as unknown[]) : [];
      metricOrder.forEach((name, index) => {
        const value = finiteNumber(metrics[index]);
        if (value !== undefined) values[name] = value;
      });
    } else {
      const rawLabel = row[dimensionKey];
      label = typeof rawLabel === 'string' ? rawLabel : rawLabel === undefined || rawLabel === null ? '' : String(rawLabel);
      for (const name of metricOrder) {
        const raw = row[name];
        const value = finiteNumber(raw) ?? (isRecord(raw) ? finiteNumber(raw.value) : undefined);
        if (value !== undefined) values[name] = value;
      }
    }
    label = label.trim();
    if (!label) continue;
    entries.push({ label, values });
  }
  return entries;
}

function plausibleTimeseries(payload: Record<string, unknown>): AnalyticsTrendPoint[] {
  const results = payload.results;
  if (!Array.isArray(results)) return [];
  const points: AnalyticsTrendPoint[] = [];
  for (const row of results) {
    if (!isRecord(row)) continue;
    let date = '';
    let visitors: number | undefined;
    let pageviews: number | undefined;
    if (Array.isArray(row.metrics) || Array.isArray(row.dimensions)) {
      const dimensions = Array.isArray(row.dimensions) ? row.dimensions : [];
      date = typeof dimensions[0] === 'string' ? dimensions[0] : '';
      const metrics = Array.isArray(row.metrics) ? (row.metrics as unknown[]) : [];
      visitors = finiteNumber(metrics[0]);
      pageviews = finiteNumber(metrics[1]);
    } else {
      date = typeof row.date === 'string' ? row.date : '';
      visitors = finiteNumber(row.visitors) ?? (isRecord(row.visitors) ? finiteNumber(row.visitors.value) : undefined);
      pageviews = finiteNumber(row.pageviews) ?? (isRecord(row.pageviews) ? finiteNumber(row.pageviews.value) : undefined);
    }
    date = date.trim();
    if (!date || pageviews === undefined) continue;
    points.push(visitors === undefined ? { date, pageviews } : { date, pageviews, visitors });
  }
  points.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return points;
}

interface AdapterInput {
  siteId: string;
  endpoint: string;
  token: string;
  range: { from: string; to: string };
  fetchImpl: typeof fetch;
  fetchedAt: string;
}

async function fetchPlausible(input: AdapterInput): Promise<AnalyticsSnapshot> {
  const { siteId, endpoint, token, range, fetchImpl, fetchedAt } = input;
  const label: ProviderLabel = 'Plausible';
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
  const common = { site_id: siteId, period: 'custom', date: range.from + ',' + range.to };
  const get = (path: string, params: Record<string, string>): Promise<unknown> =>
    requestJson(fetchImpl, endpoint + path + '?' + new URLSearchParams(params).toString(), { method: 'GET', headers }, label);
  const breakdown = (property: string, metrics: string): Promise<unknown> =>
    get('/api/v2/stats/breakdown', { ...common, property, limit: '10', metrics });

  const [aggregateRaw, pagesRaw, sourcesRaw, devicesRaw, countriesRaw, trendRaw] = await Promise.all([
    get('/api/v2/stats/aggregate', { ...common, metrics: 'visitors,pageviews,bounce_rate,visit_duration' }),
    breakdown('event:page', 'visitors,pageviews'),
    breakdown('visit:source', 'visitors'),
    breakdown('visit:device', 'visitors'),
    breakdown('visit:country', 'visitors'),
    get('/api/v2/stats/timeseries', { ...common, metrics: 'visitors,pageviews' }),
  ]);

  const aggregate = expectRecord(aggregateRaw, label);
  const pages = expectRecord(pagesRaw, label);
  const sources = expectRecord(sourcesRaw, label);
  const devices = expectRecord(devicesRaw, label);
  const countries = expectRecord(countriesRaw, label);
  const trend = expectRecord(trendRaw, label);

  const totals = plausibleAggregate(aggregate, ['visitors', 'pageviews', 'bounce_rate', 'visit_duration']);
  const topPages: AnalyticsRow[] = [];
  for (const entry of plausibleBreakdown(pages, 'page', ['visitors', 'pageviews'])) {
    const pageviews = entry.values.pageviews;
    if (pageviews === undefined) continue; // no primary metric → omit instead of inventing 0
    const visitors = entry.values.visitors;
    topPages.push(visitors === undefined ? { label: entry.label, value: pageviews } : { label: entry.label, value: pageviews, secondary: String(visitors) });
  }
  const visitorsRows = (payload: Record<string, unknown>, dimensionKey: string): AnalyticsRow[] => {
    const rows: AnalyticsRow[] = [];
    for (const entry of plausibleBreakdown(payload, dimensionKey, ['visitors'])) {
      const visitors = entry.values.visitors;
      if (visitors === undefined) continue;
      rows.push({ label: entry.label, value: visitors });
    }
    return rows;
  };

  const snapshot = emptyAnalyticsSnapshot('plausible', null, range, 'ok', '', fetchedAt);
  const bounce = totals.bounce_rate;
  return {
    ...snapshot,
    capabilities: [...PLAUSIBLE_CAPABILITIES],
    ...(totals.pageviews !== undefined ? { pageviews: totals.pageviews } : {}),
    ...(totals.visitors !== undefined ? { visitors: totals.visitors } : {}),
    // Plausible reports bounce_rate as a percentage (53.0 = 53%); snapshots use a 0..1 fraction.
    ...(bounce !== undefined ? { bounceRate: bounce / 100 } : {}),
    ...(totals.visit_duration !== undefined ? { durationSeconds: totals.visit_duration } : {}),
    topPages,
    sources: visitorsRows(sources, 'source'),
    devices: visitorsRows(devices, 'device'),
    countries: visitorsRows(countries, 'country'),
    queries: [],
    trend: plausibleTimeseries(trend),
  };
}

/* ----------------------------------------------------------------- Umami */

const UMAMI_CAPABILITIES = ['totals', 'topPages', 'sources', 'devices', 'countries'];

function umamiNumber(value: unknown): number | undefined {
  const direct = finiteNumber(value);
  if (direct !== undefined) return direct;
  if (isRecord(value)) return finiteNumber(value.value);
  return undefined;
}

function umamiMetricRows(payload: unknown, dimensionType: string): AnalyticsRow[] {
  let list: unknown[] = [];
  if (Array.isArray(payload)) list = payload;
  else if (isRecord(payload)) {
    const candidates = [payload[dimensionType], payload.data, payload.metrics, payload.results];
    for (const candidate of candidates) {
      if (Array.isArray(candidate)) {
        list = candidate;
        break;
      }
    }
    if (list.length === 0) {
      for (const value of Object.values(payload)) {
        if (Array.isArray(value)) {
          list = value;
          break;
        }
      }
    }
  }
  const rows: AnalyticsRow[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const rawLabel = item.x ?? item.label ?? item.name ?? item.url ?? item.path ?? item.referrer ?? item.device ?? item.country ?? null;
    const rawValue = item.y ?? item.value ?? item.count ?? item.total ?? item.pageviews ?? null;
    const numericValue =
      finiteNumber(rawValue) ??
      (typeof rawValue === 'string' && rawValue.trim() !== '' ? finiteNumber(Number(rawValue)) : undefined);
    if (numericValue === undefined) continue;
    const label =
      typeof rawLabel === 'string' ? rawLabel.trim() : typeof rawLabel === 'number' ? String(rawLabel) : '';
    rows.push({ label: label || '(not set)', value: numericValue });
  }
  return rows;
}

async function fetchUmami(input: AdapterInput): Promise<AnalyticsSnapshot> {
  const { siteId, endpoint, token, range, fetchImpl, fetchedAt } = input;
  const label: ProviderLabel = 'Umami';
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
  const startAt = String(utcStartMs(range.from));
  const endAt = String(utcEndMs(range.to));
  const base = endpoint + '/api/websites/' + encodeURIComponent(siteId);
  const statsUrl = base + '/stats?' + new URLSearchParams({ startAt, endAt }).toString();
  const metricUrl = (type: string): string =>
    base + '/metrics?' + new URLSearchParams({ startAt, endAt, type, limit: '10' }).toString();
  const get = (url: string): Promise<unknown> => requestJson(fetchImpl, url, { method: 'GET', headers }, label);

  const [statsRaw, pagesRaw, sourcesRaw, devicesRaw, countriesRaw] = await Promise.all([
    get(statsUrl),
    get(metricUrl('path')),
    get(metricUrl('referrer')),
    get(metricUrl('device')),
    get(metricUrl('country')),
  ]);
  const stats = expectRecord(statsRaw, label);

  const pageviews = umamiNumber(stats.pageviews);
  const visitors = umamiNumber(stats.visitors);
  const visits = umamiNumber(stats.visits);
  const bounces = umamiNumber(stats.bounces);
  const totaltime = umamiNumber(stats.totaltime);
  // Bounce rate is only derived when both bounces and visits are present and visits > 0.
  const bounceRate = bounces !== undefined && visits !== undefined && visits > 0 ? bounces / visits : undefined;

  const snapshot = emptyAnalyticsSnapshot('umami', null, range, 'ok', '', fetchedAt);
  return {
    ...snapshot,
    capabilities: [...UMAMI_CAPABILITIES],
    ...(pageviews !== undefined ? { pageviews } : {}),
    ...(visitors !== undefined ? { visitors } : {}),
    ...(bounceRate !== undefined ? { bounceRate } : {}),
    ...(totaltime !== undefined ? { durationSeconds: totaltime } : {}),
    topPages: umamiMetricRows(pagesRaw, 'path'),
    sources: umamiMetricRows(sourcesRaw, 'referrer'),
    devices: umamiMetricRows(devicesRaw, 'device'),
    countries: umamiMetricRows(countriesRaw, 'country'),
    queries: [],
    trend: [],
  };
}

/* ------------------------------------------------------------------- GA4 */

const GA4_CAPABILITIES = ['totals', 'topPages', 'trend'];

interface Ga4Row {
  dimensions: string[];
  metrics: Array<number | undefined>;
}

function ga4Rows(payload: unknown, label: ProviderLabel): Ga4Row[] {
  const record = expectRecord(payload, label);
  if (record.rows === undefined || record.rows === null) return [];
  if (!Array.isArray(record.rows)) throw new AnalyticsRequestError('error', label + ' returned an unexpected response shape.');
  const rows: Ga4Row[] = [];
  for (const row of record.rows) {
    if (!isRecord(row)) continue;
    const dimensions = Array.isArray(row.dimensionValues)
      ? row.dimensionValues.map((value) => {
          if (!isRecord(value)) return '';
          if (typeof value.value === 'string') return value.value;
          if (typeof value.value === 'number' || typeof value.value === 'boolean') return String(value.value);
          return '';
        })
      : [];
    const metrics = Array.isArray(row.metricValues)
      ? row.metricValues.map((value) => {
          if (!isRecord(value)) return undefined;
          const raw = value.value;
          if (typeof raw === 'number') return finiteNumber(raw);
          if (typeof raw === 'string' && raw.trim() !== '') return finiteNumber(Number(raw));
          return undefined;
        })
      : [];
    rows.push({ dimensions, metrics });
  }
  return rows;
}

function ga4Date(value: string): string {
  const raw = value.trim();
  if (/^\d{8}$/.test(raw)) return raw.slice(0, 4) + '-' + raw.slice(4, 6) + '-' + raw.slice(6, 8);
  return raw;
}

async function fetchGa4(input: AdapterInput): Promise<AnalyticsSnapshot> {
  const { siteId, endpoint, token, range, fetchImpl, fetchedAt } = input;
  const label: ProviderLabel = 'Google Analytics 4';
  const propertyId = siteId.replace(/^properties\//i, '').trim();
  const direct = endpoint === GA4_DEFAULT_ENDPOINT;
  const reportUrl = direct
    ? endpoint + '/v1beta/properties/' + encodeURIComponent(propertyId) + ':runReport'
    : endpoint + '?property=' + encodeURIComponent(propertyId);
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Content-Type': 'application/json' };
  const dateRanges = [{ startDate: range.from, endDate: range.to }];
  const post = (body: unknown): Promise<unknown> =>
    requestJson(fetchImpl, reportUrl, { method: 'POST', headers, body: JSON.stringify(body) }, label);

  const [totalsRaw, pagesRaw, trendRaw] = await Promise.all([
    post({
      dateRanges,
      metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }, { name: 'bounceRate' }, { name: 'averageSessionDuration' }],
    }),
    post({
      dateRanges,
      dimensions: [{ name: 'pagePath' }],
      metrics: [{ name: 'screenPageViews' }],
      limit: '10',
    }),
    post({
      dateRanges,
      dimensions: [{ name: 'date' }],
      metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }],
    }),
  ]);

  const totalRow = ga4Rows(totalsRaw, label)[0];
  const totalMetrics = totalRow?.metrics ?? [];
  const pageviews = totalMetrics[0];
  const visitors = totalMetrics[1];
  const bounceRate = totalMetrics[2];
  const durationSeconds = totalMetrics[3];

  const topPages: AnalyticsRow[] = [];
  for (const row of ga4Rows(pagesRaw, label)) {
    const pagePath = (row.dimensions[0] ?? '').trim();
    const views = row.metrics[0];
    if (!pagePath || views === undefined) continue;
    topPages.push({ label: pagePath, value: views });
  }

  const trend: AnalyticsTrendPoint[] = [];
  for (const row of ga4Rows(trendRaw, label)) {
    const date = ga4Date(row.dimensions[0] ?? '');
    const views = row.metrics[0];
    if (!date || views === undefined) continue;
    const trendVisitors = row.metrics[1];
    trend.push(trendVisitors === undefined ? { date, pageviews: views } : { date, pageviews: views, visitors: trendVisitors });
  }
  trend.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const snapshot = emptyAnalyticsSnapshot('ga4', null, range, 'ok', '', fetchedAt);
  return {
    ...snapshot,
    capabilities: [...GA4_CAPABILITIES],
    ...(pageviews !== undefined ? { pageviews } : {}),
    ...(visitors !== undefined ? { visitors } : {}),
    ...(bounceRate !== undefined ? { bounceRate } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    topPages,
    sources: [],
    devices: [],
    countries: [],
    queries: [],
    trend,
  };
}

/* --------------------------------------------------------------- entry point */

export interface AnalyticsFetchOptions {
  /** Inclusive start date (YYYY-MM-DD). */
  from: string;
  /** Inclusive end date (YYYY-MM-DD). */
  to: string;
  fetchImpl: typeof fetch;
  /** Optional API base override; takes precedence over config.endpoint and credentials.endpoint. */
  endpoint?: string;
  /** Explicit trusted custom endpoint origins; required for any custom absolute endpoint outside provider defaults. */
  allowedOrigins?: ReadonlyArray<string>;
}

/**
 * Fetch a normalized analytics snapshot. Never throws for provider, network,
 * permission or response failures: those resolve to a snapshot with status
 * 'unconfigured' | 'permission' | 'error', empty data arrays and a message that
 * has the token scrubbed out. Status 'ok' carries only values the provider
 * actually returned.
 */
export async function fetchAnalytics(
  config: AnalyticsConfig,
  credentials: AnalyticsCredentials,
  options: AnalyticsFetchOptions
): Promise<AnalyticsSnapshot> {
  const fetchedAt = new Date().toISOString();
  const rawRange = {
    from: typeof options?.from === 'string' ? options.from.trim() : '',
    to: typeof options?.to === 'string' ? options.to.trim() : '',
  };
  const rawProvider = config && typeof config.provider === 'string' ? config.provider : '';
  if (rawProvider !== 'plausible' && rawProvider !== 'umami' && rawProvider !== 'ga4') {
    return emptyAnalyticsSnapshot('', null, rawRange, 'unconfigured', '', fetchedAt);
  }
  const provider: AnalyticsProviderId = rawProvider;
  const label = providerLabel(provider);

  const siteId =
    firstNonEmpty(config.siteId) || firstNonEmpty(credentials?.siteId);
  if (!siteId) {
    const what = provider === 'plausible' ? 'Plausible domain' : provider === 'umami' ? 'Umami website ID' : 'GA4 property ID';
    return emptyAnalyticsSnapshot(
      provider,
      config,
      rawRange,
      'unconfigured',
      'Analytics is not configured. Add your ' + what + ' as the site ID.',
      fetchedAt
    );
  }

  const configuredEndpoint = firstNonEmpty(options?.endpoint, config.endpoint, credentials?.endpoint);
  let endpoint: string;
  if (provider === 'umami' && !configuredEndpoint) {
    return emptyAnalyticsSnapshot(
      provider,
      config,
      rawRange,
      'unconfigured',
      'Umami needs an API endpoint. Add your Umami origin (or a proxy that serves its API) to connect analytics.',
      fetchedAt
    );
  }
  const endpointRaw =
    configuredEndpoint || (provider === 'plausible' ? PLAUSIBLE_DEFAULT_ENDPOINT : GA4_DEFAULT_ENDPOINT);
  const endpointCheck = validateAnalyticsEndpoint(endpointRaw, { allowedOrigins: options?.allowedOrigins });
  if (!endpointCheck.ok) {
    if (endpointCheck.code === 'untrusted') {
      return emptyAnalyticsSnapshot(provider, config, rawRange, 'error', endpointCheck.error, fetchedAt);
    }
    return emptyAnalyticsSnapshot(
      provider,
      config,
      rawRange,
      'unconfigured',
      endpointCheck.error + ' Check the ' + label + ' API endpoint.',
      fetchedAt
    );
  }
  endpoint = endpointCheck.value;

  const token = firstNonEmpty(credentials?.token);
  if (!token) {
    const what = provider === 'plausible' ? 'a Plausible API token' : provider === 'umami' ? 'a Umami API token' : 'a GA4 access token or proxy token';
    return emptyAnalyticsSnapshot(
      provider,
      config,
      rawRange,
      'unconfigured',
      'Analytics is not connected. Enter ' + what + ' in this browser session; tokens are never saved to the repository.',
      fetchedAt
    );
  }

  const fromParts = parseIsoDate(rawRange.from);
  const toParts = parseIsoDate(rawRange.to);
  if (!fromParts || !toParts || rawRange.from > rawRange.to) {
    return emptyAnalyticsSnapshot(
      provider,
      config,
      rawRange,
      'error',
      'The analytics date range is invalid. Use YYYY-MM-DD dates with the start on or before the end.',
      fetchedAt
    );
  }

  const range = { from: rawRange.from, to: rawRange.to };
  const fetchImpl = options.fetchImpl;
  if (typeof fetchImpl !== 'function') {
    return emptyAnalyticsSnapshot(provider, config, range, 'error', 'Analytics could not be loaded because no fetch implementation was provided.', fetchedAt);
  }

  try {
    const input: AdapterInput = { siteId, endpoint, token, range, fetchImpl, fetchedAt };
    if (provider === 'plausible') return await fetchPlausible(input);
    if (provider === 'umami') return await fetchUmami(input);
    return await fetchGa4(input);
  } catch (err) {
    const secrets = [token];
    if (err instanceof AnalyticsRequestError) {
      return emptyAnalyticsSnapshot(
        provider,
        config,
        range,
        err.kind,
        sanitizeAnalyticsMessage(err.message, secrets),
        fetchedAt
      );
    }
    const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
    const message = 'Analytics data could not be loaded' + (detail ? ': ' + detail : '.');
    return emptyAnalyticsSnapshot(provider, config, range, 'error', sanitizeAnalyticsMessage(message, secrets), fetchedAt);
  }
}

/* --------------------------------------------------- content performance join */

export interface ContentHealthInput {
  path: string;
  issues: ReadonlyArray<{ severity: string }>;
}

export interface ContentPageInput {
  path: string;
  title: string;
  words?: number;
}

export type ContentPerformancePriority = 'high' | 'review' | 'healthy' | 'low';

export interface ContentPerformanceRow {
  path: string;
  title: string;
  /** Pageviews recorded in the analytics report for this range; 0 when the page has no recorded pageviews. */
  pageviews: number;
  /** Visitors when the provider (or joined row) reported them; omitted otherwise, never invented. */
  visitors?: number;
  /** Total health issues recorded for the page (all severities). */
  healthIssues: number;
  /** Subset of healthIssues with severity 'error'. */
  healthErrors: number;
  priority: ContentPerformancePriority;
  reason: string;
}

export interface ContentPerformanceOptions {
  /** Repository content root used to map page files to URL paths. Defaults to `src/content/docs`. */
  contentRoot?: string;
  /**
   * Site base path or full base URL (for example `/project-documentation`).
   * When omitted, pageview paths are also matched by URL suffix against page routes.
   */
  siteBase?: string;
}

function normalizeRepoPath(value: string): string {
  return value
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function canonicalRoute(path: string): string {
  let value = path.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!value.startsWith('/')) value = '/' + value;
  value = value.replace(/\/+$/, '');
  return value === '' ? '/' : value;
}

function siteBasePath(siteBase: string): string {
  const raw = siteBase.trim();
  if (!raw) return '';
  let path = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      path = new URL(raw).pathname;
    } catch {
      return '';
    }
  }
  path = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!path.startsWith('/')) path = '/' + path;
  path = path.replace(/\/+$/, '');
  return path === '/' ? '' : path;
}

/** Canonical lowercase URL path (leading slash, no trailing slash except root, query/hash/site base removed). */
function analyticsPathKey(label: string, siteBase: string): string | null {
  const raw = label.trim();
  if (!raw) return null;
  let path = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      path = new URL(raw).pathname;
    } catch {
      return null;
    }
  } else {
    path = raw.split(/[?#]/, 1)[0] ?? '';
    if (!path) return null;
  }
  path = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!path.startsWith('/')) path = '/' + path;
  const base = siteBasePath(siteBase);
  if (base) {
    if (path === base) path = '/';
    else if (path.startsWith(base + '/')) path = path.slice(base.length);
  }
  try {
    path = new URL(path, 'https://perf.invalid').pathname;
  } catch {
    return null;
  }
  path = path.replace(/\/+$/, '');
  return (path === '' ? '/' : path).toLowerCase();
}

function routeFromRepoPath(repoPath: string, contentRoot: string): string {
  const rootPrefix = contentRoot.toLowerCase() + '/';
  let rel = repoPath;
  if (repoPath.toLowerCase().startsWith(rootPrefix)) {
    rel = repoPath.slice(contentRoot.length + 1);
  } else {
    rel = repoPath;
  }
  rel = rel.replace(/\.mdx?$/i, '');
  if (rel.toLowerCase() === 'index') return '/';
  if (rel.toLowerCase().endsWith('/index')) rel = rel.slice(0, -'/index'.length);
  return canonicalRoute('/' + rel).toLowerCase();
}

interface HealthCounts {
  total: number;
  errors: number;
}

function addHealthCounts(map: Map<string, HealthCounts>, key: string, issues: ReadonlyArray<{ severity: string }>): void {
  const current = map.get(key) ?? { total: 0, errors: 0 };
  current.total += issues.length;
  current.errors += issues.filter((issue) => issue.severity === 'error').length;
  map.set(key, current);
}

/**
 * Join an analytics snapshot with page health and page titles into a ranked
 * content-performance table. Returns [] when the snapshot is not 'ok' (no
 * traffic data → nothing to rank, and no zeros are invented). Analytics page
 * labels may be URL paths, full URLs or paths carrying the site base; they are
 * normalized (query/hash, trailing slash, backslashes, case) and mapped to
 * repository page paths via `routeFromRepoPath`/`liveUrlForPage` rules, with a
 * longest-suffix fallback when the site base was not supplied. Pages without a
 * matching analytics row keep pageviews 0 ("no pageviews recorded in the
 * report"); rows with no matching page are kept with their raw path/title.
 *
 * Priority: high traffic = at least 25% of the busiest row's pageviews; low
 * traffic = 0 pageviews or under 5% of the busiest row. Issues + high traffic
 * → 'high'; issues + moderate traffic → 'review'; issues + low/no traffic →
 * 'low'; no issues + moderate/high traffic → 'healthy'; no issues + low/no
 * traffic → 'low'. Rows are ordered by pageviews descending, then priority,
 * then path.
 */
export function buildContentPerformance(
  snapshot: AnalyticsSnapshot,
  health: ReadonlyArray<ContentHealthInput>,
  pages: ReadonlyArray<ContentPageInput>,
  options: ContentPerformanceOptions = {}
): ContentPerformanceRow[] {
  if (!snapshot || snapshot.status !== 'ok') return [];
  const contentRoot = (options.contentRoot ?? 'src/content/docs').replace(/\\/g, '/').replace(/\/+$/, '');
  const siteBase = options.siteBase ?? '';

  interface PageRecord {
    key: string;
    path: string;
    title: string;
    routeKey: string;
    pageviews: number;
    visitors?: number;
  }
  const pageRecords = new Map<string, PageRecord>();
  const routeToPage = new Map<string, string>();
  for (const page of pages) {
    if (!page || typeof page.path !== 'string') continue;
    const repoPath = normalizeRepoPath(page.path);
    if (!repoPath) continue;
    const key = repoPath.toLowerCase();
    if (pageRecords.has(key)) continue;
    const routeKey = routeFromRepoPath(repoPath, contentRoot);
    const record: PageRecord = {
      key,
      path: repoPath,
      title: typeof page.title === 'string' && page.title.trim() ? page.title.trim() : repoPath,
      routeKey,
      pageviews: 0,
    };
    pageRecords.set(key, record);
    if (!routeToPage.has(routeKey)) routeToPage.set(routeKey, key);
  }
  const suffixRoutes = [...routeToPage.keys()].filter((route) => route !== '/').sort((a, b) => b.length - a.length);

  const healthByRepo = new Map<string, HealthCounts>();
  const healthByRoute = new Map<string, HealthCounts>();
  for (const item of health) {
    if (!item || typeof item.path !== 'string') continue;
    const rawPath = item.path;
    const issues = Array.isArray(item.issues) ? item.issues : [];
    addHealthCounts(healthByRepo, normalizeRepoPath(rawPath).toLowerCase(), issues);
    let route: string | null = null;
    if (/^https?:\/\//i.test(rawPath.trim()) || rawPath.trim().startsWith('/')) route = analyticsPathKey(rawPath, siteBase);
    else route = routeFromRepoPath(normalizeRepoPath(rawPath), contentRoot);
    if (route) addHealthCounts(healthByRoute, route, issues);
  }

  interface UnmatchedRecord {
    path: string;
    title: string;
    pageviews: number;
    visitors?: number;
  }
  const unmatched = new Map<string, UnmatchedRecord>();

  for (const row of Array.isArray(snapshot.topPages) ? snapshot.topPages : []) {
    if (!row || typeof row.label !== 'string') continue;
    const label = row.label.trim();
    const value = finiteNumber(row.value);
    if (!label || value === undefined) continue;
    let visitors: number | undefined;
    if (typeof row.secondary === 'string' && row.secondary.trim() !== '') visitors = finiteNumber(Number(row.secondary));
    else if (typeof row.secondary === 'number') visitors = finiteNumber(row.secondary);

    const pathKey = analyticsPathKey(label, siteBase);
    let matchedKey: string | undefined;
    if (pathKey !== null) {
      if (routeToPage.has(pathKey)) matchedKey = routeToPage.get(pathKey);
      else if (pathKey !== '/') {
        // Longest route suffix match handles a site base the caller did not pass.
        // Routes start with '/', so endsWith implies a segment boundary.
        for (const route of suffixRoutes) {
          if (pathKey.endsWith(route)) {
            matchedKey = routeToPage.get(route);
            break;
          }
        }
      }
    }
    if (matchedKey) {
      const record = pageRecords.get(matchedKey)!;
      record.pageviews += value;
      if (visitors !== undefined) record.visitors = (record.visitors ?? 0) + visitors;
    } else {
      const existing = unmatched.get(label);
      if (existing) {
        existing.pageviews += value;
        if (visitors !== undefined) existing.visitors = (existing.visitors ?? 0) + visitors;
      } else {
        unmatched.set(label, visitors === undefined ? { path: label, title: label, pageviews: value } : { path: label, title: label, pageviews: value, visitors });
      }
    }
  }

  const zero: HealthCounts = { total: 0, errors: 0 };
  const lookupHealth = (record: PageRecord): HealthCounts =>
    healthByRepo.get(record.key) ?? healthByRoute.get(record.routeKey) ?? zero;

  const candidates: Array<{
    path: string;
    title: string;
    pageviews: number;
    visitors?: number;
    counts: HealthCounts;
  }> = [];
  for (const record of pageRecords.values()) {
    candidates.push({ path: record.path, title: record.title, pageviews: record.pageviews, ...(record.visitors !== undefined ? { visitors: record.visitors } : {}), counts: lookupHealth(record) });
  }
  for (const record of unmatched.values()) {
    candidates.push({ path: record.path, title: record.title, pageviews: record.pageviews, ...(record.visitors !== undefined ? { visitors: record.visitors } : {}), counts: zero });
  }

  let maxPageviews = 0;
  for (const candidate of candidates) if (candidate.pageviews > maxPageviews) maxPageviews = candidate.pageviews;

  const describeHealth = (counts: HealthCounts): string =>
    counts.total +
    ' health issue' +
    (counts.total === 1 ? '' : 's') +
    (counts.errors > 0 ? ' (' + counts.errors + ' error' + (counts.errors === 1 ? '' : 's') + ')' : '');

  const rows: ContentPerformanceRow[] = candidates.map((candidate) => {
    const { pageviews, counts } = candidate;
    const share = maxPageviews > 0 ? pageviews / maxPageviews : 0;
    const highTraffic = pageviews > 0 && share >= 0.25;
    const lowTraffic = pageviews <= 0 || share < 0.05;
    let priority: ContentPerformancePriority;
    let reason: string;
    if (counts.total > 0) {
      if (highTraffic) {
        priority = 'high';
        reason = 'High traffic (' + pageviews + ' pageviews, ' + Math.round(share * 100) + '% of the busiest page) and ' + describeHealth(counts) + ' need attention.';
      } else if (lowTraffic) {
        priority = 'low';
        reason = 'Little or no traffic recorded in this range (' + pageviews + ' pageviews), but ' + describeHealth(counts) + ' remain.';
      } else {
        priority = 'review';
        reason = 'Moderate traffic (' + pageviews + ' pageviews) with ' + describeHealth(counts) + '; review and fix.';
      }
    } else if (lowTraffic) {
      priority = 'low';
      reason = pageviews > 0 ? 'Low traffic (' + pageviews + ' pageviews) and no health issues.' : 'No pageviews recorded in this range and no health issues.';
    } else {
      priority = 'healthy';
      reason = 'Performing page (' + pageviews + ' pageviews) with no health issues.';
    }
    return {
      path: candidate.path,
      title: candidate.title,
      pageviews,
      ...(candidate.visitors !== undefined ? { visitors: candidate.visitors } : {}),
      healthIssues: counts.total,
      healthErrors: counts.errors,
      priority,
      reason,
    };
  });

  const rank: Record<ContentPerformancePriority, number> = { high: 0, review: 1, healthy: 2, low: 3 };
  rows.sort((a, b) => {
    if (a.pageviews !== b.pageviews) return b.pageviews - a.pageviews;
    if (rank[a.priority] !== rank[b.priority]) return rank[a.priority] - rank[b.priority];
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  return rows;
}
