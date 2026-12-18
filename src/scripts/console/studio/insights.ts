/*
 * Studio module: Insights & reports (Phase 11).
 *
 * Three sections backed by real data only:
 * - Overview: documentation statistics computed from the repository snapshot
 *   (parsePage, computeDocumentStats, validatePage, readSeo, validateSeoFields),
 *   health checks, collaboration counts, browser-local drafts and content
 *   performance. Traffic figures appear only after a live analytics fetch.
 * - Analytics providers: repository-backed provider settings in
 *   `.docs-cms/settings.json` plus a real read-only fetch through
 *   `fetchAnalytics`. API tokens stay in this module's memory only and are
 *   never persisted, logged or echoed.
 * - Reports & exports: pure report builders and serializers (CSV, Excel XML,
 *   printable HTML and PDF) with a bounded preview and local downloads.
 */
import type { StudioContext, StudioSnapshot } from './types.ts';
import {
  button,
  downloadBlob,
  downloadText,
  el,
  emptyState,
  errorState,
  field,
  formatBytes,
  formatDate,
  loadingState,
  moduleHeader,
  notice,
  panel,
  pill,
  selectInput,
  shortSha,
  slugify,
  table,
  textInput,
  type Tone,
} from './ui.ts';
import {
  createStore,
  permissionDeniedMessage,
  permissionIssue,
  readActivity,
  readCollaboration,
  readSettings,
  readSnippets,
  readTemplates,
  safeCall,
  settingsFallback,
  studioErrorMessage,
} from './data.ts';
import {
  CMS_PATHS,
  type AnalyticsConfig,
  type AnalyticsProviderId,
  type AnalyticsSnapshot,
  type AnalyticsTrendPoint,
  type CmsSettings,
  type PagesBuildInfo,
  type WorkflowRunInfo,
} from '../../../lib/cms/models.ts';
import {
  ANALYTICS_ALLOWED_ORIGINS_META,
  ANALYTICS_DEFAULT_ORIGINS,
  ANALYTICS_PROVIDERS,
  MAX_ANALYTICS_ALLOWED_ORIGINS,
  buildContentPerformance,
  emptyAnalyticsSnapshot,
  fetchAnalytics,
  parseAnalyticsOrigins,
  resolveDateRange,
  sanitizeAnalyticsMessage,
  validateAnalyticsEndpoint,
  type ContentPerformancePriority,
  type ContentPerformanceRow,
} from '../../../lib/cms/analytics.ts';
import {
  buildActivityReport,
  buildContentPerformanceReport,
  buildDeploymentReport,
  buildHealthReport,
  buildOverviewReport,
  reportToCsv,
  reportToExcelXml,
  reportToHtml,
  reportToPdf,
  type DeploymentInfoInput,
  type PagesBuildInput,
  type ReportDocument,
  type ReportPublishingInput,
  type WorkflowRunInput,
} from '../../../lib/cms/reporting.ts';
import { readSeo, validateSeoFields } from '../../../lib/cms/seo.ts';
import { runHealthChecks, type HealthCheckResult } from '../../../lib/cms/intelligence.ts';
import { splitPage } from '../../../lib/editor/frontmatter.ts';
import { liveUrlForPage, parsePage } from '../../../lib/editor/page.ts';
import { pageRoute } from '../../../lib/editor/routes.ts';
import { validatePage } from '../../../lib/editor/validation.ts';
import { computeDocumentStats } from '../../../lib/editor/document-stats.ts';
import type { CommitSummary } from '../../../lib/editor/github.ts';
import { DRAFT_PREFIX } from '../../../lib/console/drafts.ts';
import { projectDirectory, projectSlugFromContentPath } from '../../../lib/console/page-paths.ts';

/* ------------------------------------------------------------------ types */

type InsightsTab = 'overview' | 'analytics' | 'reports';
type ReportType = 'overview' | 'health' | 'performance' | 'deployment' | 'activity';
type ReportFormat = 'csv' | 'excel' | 'html' | 'pdf';
type ScopeMode = 'project' | 'all';
type RangePreset = '7d' | '30d' | '90d';

const REPORT_TYPES: ReportType[] = ['overview', 'health', 'performance', 'deployment', 'activity'];
const ANALYTICS_ERROR_GUIDANCE =
  ' Check the provider endpoint and token. Browser requests must target an origin trusted by this page’s Content-Security-Policy connect-src and the deployment’s analytics allowlist, and the provider must allow CORS. Default Plausible (https://plausible.io) and GA4 (https://analyticsdata.googleapis.com) origins are trusted. For Umami or a custom proxy, use a same-origin proxy path such as /analytics/umami or add the HTTPS origin to CMS_ANALYTICS_ORIGINS before building the site. Tokens are never stored in the repository or browser storage.';

const SVG_NS = 'http://www.w3.org/2000/svg';

interface PageStats {
  path: string;
  title: string;
  words: number;
  characters: number;
  headings: number;
  readingMinutes: number;
  validationErrors: number;
  validationWarnings: number;
  seoErrors: number;
  seoWarnings: number;
  seoRecommendations: number;
  missingDescription: boolean;
}

interface AnalyticsFormResult {
  ok: boolean;
  config?: AnalyticsConfig;
  error?: string;
}

/* --------------------------------------------------------------- utilities */

function providerLabel(provider: AnalyticsProviderId | '' | string): string {
  if (provider === 'plausible') return 'Plausible';
  if (provider === 'umami') return 'Umami';
  if (provider === 'ga4') return 'Google Analytics 4';
  return '';
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.round(seconds);
  if (total < 60) return total + ' s';
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes < 60) return minutes + 'm ' + rest + 's';
  return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
}

function formatPercent(fraction: number): string {
  return Number.isFinite(fraction) ? (fraction * 100).toFixed(1) + '%' : '—';
}

function formatMinutes(totalMinutes: number): string {
  if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) return '0 min';
  if (totalMinutes < 60) return totalMinutes + ' min';
  return Math.floor(totalMinutes / 60) + 'h ' + (totalMinutes % 60) + 'm';
}

function sum(values: number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

function titleFromPath(path: string): string {
  const file = path.slice(path.lastIndexOf('/') + 1).replace(/\.(mdx?|markdown)$/i, '');
  return file || path;
}

function normalizeReportType(value: string): ReportType {
  return (REPORT_TYPES as string[]).includes(value) ? (value as ReportType) : 'overview';
}

function reportTypeLabel(type: ReportType): string {
  if (type === 'overview') return 'Documentation overview';
  if (type === 'health') return 'Content health';
  if (type === 'performance') return 'Content performance';
  if (type === 'deployment') return 'Publishing & deployments';
  return 'Activity log';
}

function formatLabel(format: ReportFormat): string {
  if (format === 'csv') return 'CSV';
  if (format === 'excel') return 'Excel XML';
  if (format === 'html') return 'HTML';
  return 'PDF';
}

function statCard(value: string, label: string, note: string, testid?: string): HTMLElement {
  return el(
    'div',
    { class: 'ad-studio-stat', 'data-testid': testid ?? null },
    el('span', { class: 'ad-studio-stat-value', text: value }),
    el('span', { class: 'ad-studio-stat-label', text: label }),
    el('span', { class: 'ad-studio-stat-note', text: note })
  );
}

function fieldWithHint(labelText: string, control: HTMLElement, hintText: string): { wrapper: HTMLElement; hint: HTMLElement } {
  const hint = el('span', { class: 'ad-studio-field-hint', text: hintText });
  const wrapper = el('label', { class: 'ad-field ad-studio-field' }, el('span', { text: labelText }), control, hint);
  return { wrapper, hint };
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  text?: string
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}

function toneFill(tone?: Tone): string {
  if (tone === 'err') return 'var(--ad-error-text, #c0392b)';
  if (tone === 'warn') return 'var(--ad-warn-text, #b7791f)';
  if (tone === 'info') return 'var(--ad-info-text, #1f4fa8)';
  if (tone === 'neutral') return 'var(--vw-ink-3, #8a948f)';
  return 'var(--vw-accent, #2f7d5b)';
}

async function settle<T>(
  scope: string,
  run: () => T | Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await run() };
  } catch (err) {
    return { ok: false, error: studioErrorMessage(err, scope) };
  }
}

function siteUrlFor(ctx: StudioContext): string {
  const base = ctx.config.siteBase.trim().replace(/^\/+|\/+$/g, '');
  return ctx.siteUrl.replace(/\/+$/, '') + (base ? '/' + base : '') + '/';
}

function distinctProjectCount(snapshot: StudioSnapshot, contentRoot: string): number {
  const set = new Set<string>();
  for (const page of snapshot.pages) {
    const slug = projectSlugFromContentPath(page.path, contentRoot);
    if (slug) set.add(slug);
  }
  return set.size;
}

/* ------------------------------------------------------- analytics config */

function readTrustedAnalyticsOrigins(): string[] {
  let raw = '';
  try {
    if (typeof document !== 'undefined') {
      const meta = document.querySelector('meta[name="' + ANALYTICS_ALLOWED_ORIGINS_META + '"]');
      raw = meta?.getAttribute('content') ?? '';
    }
  } catch {
    raw = '';
  }
  const trusted = [...ANALYTICS_DEFAULT_ORIGINS];
  const seen = new Set<string>(trusted);
  for (const origin of parseAnalyticsOrigins(raw, MAX_ANALYTICS_ALLOWED_ORIGINS).origins) {
    if (seen.has(origin)) continue;
    seen.add(origin);
    trusted.push(origin);
  }
  return trusted;
}

function validateEndpointInput(
  raw: string,
  allowedOrigins: ReadonlyArray<string>
): { ok: true; value: string } | { ok: false; error: string } {
  const value = raw.trim();
  if (!value) return { ok: true, value: '' };
  const check = validateAnalyticsEndpoint(value, { allowedOrigins });
  if (!check.ok) return { ok: false, error: check.error };
  return { ok: true, value: check.value };
}

function validateAnalyticsForm(
  providerRaw: string,
  siteIdRaw: string,
  endpointRaw: string,
  allowedOrigins: ReadonlyArray<string>
): AnalyticsFormResult {
  const provider = (ANALYTICS_PROVIDERS as ReadonlyArray<string>).includes(providerRaw)
    ? (providerRaw as AnalyticsProviderId)
    : '';
  if (!provider) return { ok: true, config: { provider: '', siteId: '' } };
  const siteId = siteIdRaw.trim();
  if (!siteId) {
    const what = provider === 'plausible' ? 'Plausible domain' : provider === 'umami' ? 'Umami website ID' : 'GA4 property ID';
    return { ok: false, error: 'Enter the ' + what + ' for ' + providerLabel(provider) + '.' };
  }
  if (siteId.length > 200) return { ok: false, error: 'The site ID must be 200 characters or fewer.' };
  if (/[\s\u0000-\u001f\u007f]/.test(siteId)) {
    return { ok: false, error: 'The site ID must not contain spaces or control characters.' };
  }
  const rawEndpoint = endpointRaw.trim();
  if (!rawEndpoint && provider === 'umami') {
    return {
      ok: false,
      error:
        'Umami needs an API endpoint: an HTTPS origin trusted by this deployment or a same-origin proxy path such as /analytics/umami.',
    };
  }
  if (rawEndpoint.length > 300) return { ok: false, error: 'The API endpoint must be 300 characters or fewer.' };
  let endpoint = '';
  if (rawEndpoint) {
    const check = validateEndpointInput(rawEndpoint, allowedOrigins);
    if (!check.ok) return { ok: false, error: check.error };
    endpoint = check.value;
  }
  return {
    ok: true,
    config: { provider, siteId, ...(endpoint ? { endpoint } : {}), configured: true },
  };
}

/** Mirrors the settings validation in data.ts so CmsStore.updateJson reads/writes the same shape. */
function validateSettingsLocal(value: unknown): CmsSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Settings must be a JSON object.');
  const record = value as Record<string, unknown>;
  if (record.version !== 1) throw new Error('Settings has an unsupported version.');
  const analytics =
    record.analytics && typeof record.analytics === 'object' && !Array.isArray(record.analytics)
      ? (record.analytics as Record<string, unknown>)
      : {};
  const rawProvider = String(analytics.provider);
  const provider = (['', 'plausible', 'umami', 'ga4'] as string[]).includes(rawProvider)
    ? (rawProvider as CmsSettings['analytics']['provider'])
    : '';
  const siteId = typeof analytics.siteId === 'string' ? analytics.siteId.trim().slice(0, 200) : '';
  const endpoint = typeof analytics.endpoint === 'string' ? analytics.endpoint.trim().slice(0, 300) : undefined;
  return {
    version: 1,
    analytics: {
      provider,
      siteId,
      ...(endpoint ? { endpoint } : {}),
      ...(typeof analytics.configured === 'boolean' ? { configured: analytics.configured } : {}),
    },
    ...(record.workspace && typeof record.workspace === 'object'
      ? { workspace: record.workspace as CmsSettings['workspace'] }
      : {}),
  };
}

function isAnalyticsConfigured(analytics: AnalyticsConfig | null): boolean {
  if (!analytics || !analytics.provider) return false;
  if (!analytics.siteId.trim()) return false;
  if (analytics.provider === 'umami' && !(analytics.endpoint ?? '').trim()) return false;
  return true;
}

function endpointSummary(analytics: AnalyticsConfig | null): string {
  if (!analytics || !analytics.provider) return '—';
  if (analytics.endpoint) return analytics.endpoint;
  if (analytics.provider === 'plausible') return 'Default: https://plausible.io';
  if (analytics.provider === 'ga4') return 'Default: https://analyticsdata.googleapis.com';
  return 'Not set (required for Umami)';
}

function siteIdPlaceholder(provider: AnalyticsProviderId | ''): string {
  if (provider === 'plausible') return 'docs.example.com';
  if (provider === 'umami') return 'Umami website ID';
  if (provider === 'ga4') return 'GA4 property ID (e.g. 123456789)';
  return 'Choose a provider first';
}

function siteIdLabel(provider: AnalyticsProviderId | ''): string {
  if (provider === 'plausible') return 'Plausible domain';
  if (provider === 'umami') return 'Umami website ID';
  if (provider === 'ga4') return 'GA4 property ID';
  return 'Site ID / domain';
}

function siteIdHint(provider: AnalyticsProviderId | ''): string {
  if (provider === 'plausible') return 'The domain configured in Plausible (for example docs.example.com).';
  if (provider === 'umami') return 'The website ID from your Umami dashboard.';
  if (provider === 'ga4') return 'The numeric GA4 property ID (a “properties/” prefix is stripped by the adapter).';
  return 'Select Plausible, Umami or GA4 to configure a site ID.';
}

function endpointPlaceholder(provider: AnalyticsProviderId | ''): string {
  if (provider === 'plausible') return 'Optional — defaults to https://plausible.io';
  if (provider === 'umami') return 'Required — e.g. https://umami.example.com or /analytics/umami';
  if (provider === 'ga4') return 'Optional proxy — defaults to https://analyticsdata.googleapis.com';
  return 'Optional HTTPS API base URL or same-origin proxy path';
}

function endpointHintText(provider: AnalyticsProviderId | ''): string {
  if (provider === 'umami') {
    return 'Required for Umami: an HTTPS origin trusted by this deployment (listed in CMS_ANALYTICS_ORIGINS at build time) or a root-relative same-origin proxy path such as /analytics/umami that serves the Umami API routes, with no credentials, query string or fragment.';
  }
  if (provider === 'ga4') {
    return 'Optional: leave empty to call the Google Analytics Data API directly, or enter an HTTPS proxy origin trusted by this deployment (listed in CMS_ANALYTICS_ORIGINS at build time) or a same-origin proxy path (requests are POSTed to {endpoint}?property={propertyId}).';
  }
  return 'Optional HTTPS API base URL or same-origin proxy path trusted by this deployment (no credentials, query string or fragment). Custom HTTPS origins must be listed in CMS_ANALYTICS_ORIGINS at build time. Empty uses the provider default where one exists.';
}

/* ------------------------------------------------------ documentation data */

function computePageStats(snapshot: StudioSnapshot, contentRoot: string, siteBase: string): PageStats[] {
  const contentPrefix = contentRoot.replace(/\/+$/, '') + '/';
  return snapshot.pages.map((page) => {
    const fallbackTitle = titleFromPath(page.path);
    const split = splitPage(page.text);
    const seo = readSeo(split.frontmatter);
    const expectedUrl = page.path.startsWith(contentPrefix) ? liveUrlForPage(page.path, contentRoot, siteBase) : undefined;
    const seoIssues = validateSeoFields(seo, expectedUrl ? { path: page.path, expectedUrl } : { path: page.path });
    let title = seo.title.trim() || fallbackTitle;
    let words = 0;
    let characters = 0;
    let headings = 0;
    let readingMinutes = 0;
    let validationErrors = 0;
    let validationWarnings = 0;
    try {
      const compiled = parsePage(page.text);
      title = compiled.meta.title.trim() || title;
      const stats = computeDocumentStats(compiled.document);
      words = stats.words;
      characters = stats.characters;
      headings = stats.headings;
      readingMinutes = stats.readingMinutes;
      for (const issue of validatePage(compiled.document, compiled.meta)) {
        if (issue.level === 'error') validationErrors += 1;
        else validationWarnings += 1;
      }
    } catch {
      validationErrors = 1;
    }
    return {
      path: page.path,
      title,
      words,
      characters,
      headings,
      readingMinutes,
      validationErrors,
      validationWarnings,
      seoErrors: seoIssues.filter((issue) => issue.severity === 'error').length,
      seoWarnings: seoIssues.filter((issue) => issue.severity === 'warning').length,
      seoRecommendations: seoIssues.filter((issue) => issue.severity === 'recommendation').length,
      missingDescription: !seo.description.trim(),
    };
  });
}

function countLocalDrafts(ctx: StudioContext): { count: number | null } {
  try {
    if (typeof localStorage === 'undefined') return { count: null };
    const prefix = DRAFT_PREFIX + encodeURIComponent(ctx.config.repo) + ':' + encodeURIComponent(ctx.config.branch) + ':';
    let count = 0;
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && key.startsWith(prefix)) count += 1;
    }
    return { count };
  } catch {
    return { count: null };
  }
}

function healthInputsFor(
  stats: PageStats[],
  health: HealthCheckResult | null
): Array<{ path: string; issues: Array<{ severity: string }> }> {
  if (!health) {
    const fallback = stats.map((s) => ({
      path: s.path,
      issues: [
        ...Array.from({ length: s.validationErrors }, () => ({ severity: 'error' })),
        ...Array.from({ length: s.validationWarnings }, () => ({ severity: 'warning' })),
      ],
    }));
    return fallback;
  }
  const byPath = new Map<string, Array<{ severity: string }>>();
  for (const issue of health.issues) {
    if (!issue.path) continue;
    const list = byPath.get(issue.path);
    if (list) list.push({ severity: issue.severity });
    else byPath.set(issue.path, [{ severity: issue.severity }]);
  }
  return stats.map((s) => ({ path: s.path, issues: byPath.get(s.path) ?? [] }));
}

function siteBasePathOf(siteBase: string): string {
  let raw = siteBase.trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      raw = new URL(raw).pathname;
    } catch {
      return '';
    }
  }
  raw = raw.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!raw.startsWith('/')) raw = '/' + raw;
  raw = raw.replace(/\/+$/, '');
  return raw === '/' ? '' : raw;
}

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
  const base = siteBasePathOf(siteBase);
  if (base) {
    if (path === base) path = '/';
    else if (path.startsWith(base + '/')) path = path.slice(base.length);
  }
  path = path.replace(/\/+$/, '');
  return (path === '' ? '/' : path).toLowerCase();
}

function resolveAnalyticsPage(
  label: string,
  pages: ReadonlyArray<{ path: string }>,
  contentRoot: string,
  siteBase: string
): string | null {
  const key = analyticsPathKey(label, siteBase);
  if (key === null) return null;
  const routeToPath = new Map<string, string>();
  for (const page of pages) {
    const route = analyticsPathKey(pageRoute(page.path, contentRoot), '');
    if (route !== null && !routeToPath.has(route)) routeToPath.set(route, page.path);
  }
  const exact = routeToPath.get(key);
  if (exact) return exact;
  if (key === '/') return null;
  const routes = [...routeToPath.keys()].filter((route) => route !== '/').sort((a, b) => b.length - a.length);
  for (const route of routes) {
    if (key.endsWith(route) && key.length > route.length && key.charAt(key.length - route.length - 1) === '/') {
      return routeToPath.get(route) ?? null;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ charts */

function barChart(
  entries: Array<{ label: string; value: number; tone?: Tone }>,
  options: { ariaLabel: string; testid?: string; maxBars?: number }
): HTMLElement {
  const wrap = el('div', { class: 'ad-studio-stack', 'data-testid': options.testid ?? null });
  const clean = entries.filter((entry) => Number.isFinite(entry.value) && entry.value >= 0);
  if (!clean.length) {
    wrap.append(emptyState('No chart data', 'Nothing to plot for this selection.', [], 'insights-chart-empty'));
    return wrap;
  }
  const maxBars = options.maxBars ?? 8;
  const shown = clean.slice(0, maxBars);
  const maxValue = Math.max(1, ...shown.map((entry) => entry.value));
  const width = 560;
  const labelW = 150;
  const barX = labelW + 8;
  const valueW = 64;
  const barMax = width - barX - valueW - 6;
  const rowH = 26;
  const top = 4;
  const height = top + shown.length * rowH + 4;
  const svg = svgEl('svg', {
    viewBox: '0 0 ' + width + ' ' + height,
    role: 'img',
    'aria-label': options.ariaLabel,
    focusable: 'false',
  });
  svg.style.display = 'block';
  svg.style.width = '100%';
  svg.style.height = 'auto';
  svg.append(svgEl('title', {}, options.ariaLabel));
  shown.forEach((entry, index) => {
    const y = top + index * rowH;
    const shortLabel = entry.label.length > 23 ? entry.label.slice(0, 22) + '…' : entry.label;
    const label = svgEl(
      'text',
      { x: 0, y: y + 17, 'font-size': 11, fill: 'var(--vw-ink-2, #3a4340)' },
      shortLabel
    );
    label.append(svgEl('title', {}, entry.label));
    svg.append(label);
    svg.append(svgEl('rect', { x: barX, y: y + 5, width: barMax, height: 12, rx: 3, fill: 'var(--vw-surface-2, #eef1ef)' }));
    const w = entry.value > 0 ? Math.max(2, (entry.value / maxValue) * barMax) : 0;
    if (w > 0) {
      svg.append(
        svgEl('rect', {
          x: barX,
          y: y + 5,
          width: Math.round(w * 100) / 100,
          height: 12,
          rx: 3,
          fill: toneFill(entry.tone),
        })
      );
    }
    svg.append(
      svgEl(
        'text',
        { x: barX + barMax + 6, y: y + 17, 'font-size': 11, fill: 'var(--vw-ink, #14181a)' },
        entry.value.toLocaleString('en-US')
      )
    );
  });
  wrap.append(svg);
  if (clean.length > shown.length) {
    wrap.append(
      el('p', {
        class: 'ad-studio-muted',
        text: 'Showing top ' + shown.length + ' of ' + clean.length + ' entries; the table below lists all values.',
      })
    );
  }
  const details = el('details', { class: 'ad-studio-muted' });
  details.append(el('summary', { text: 'View chart data (' + clean.length + ' row' + (clean.length === 1 ? '' : 's') + ')' }));
  details.append(
    table(
      ['Label', 'Value'],
      clean.map((entry) => [el('span', { text: entry.label }), el('span', { text: entry.value.toLocaleString('en-US') })]),
      { testid: options.testid ? options.testid + '-table' : undefined }
    )
  );
  wrap.append(details);
  return wrap;
}

function buildTrendChart(points: AnalyticsTrendPoint[]): HTMLElement {
  const wrap = el('div', { class: 'ad-studio-stack', 'data-testid': 'analytics-trend-chart' });
  const first = points[0];
  const last = points[points.length - 1];
  const width = 640;
  const height = 190;
  const left = 46;
  const right = 12;
  const topPad = 14;
  const bottom = 34;
  const plotW = width - left - right;
  const plotH = height - topPad - bottom;
  const maxValue = Math.max(1, ...points.map((point) => Math.max(point.pageviews, point.visitors ?? 0)));
  const hasVisitors = points.some((point) => point.visitors !== undefined);
  const peak = points.reduce((best, point) => (point.pageviews > best.pageviews ? point : best), first);
  const ariaLabel =
    'Traffic trend from ' +
    first.date +
    ' to ' +
    last.date +
    ': peak ' +
    peak.pageviews.toLocaleString('en-US') +
    ' pageviews on ' +
    peak.date +
    (hasVisitors ? ', with a visitors line' : '') +
    '.';
  const svg = svgEl('svg', {
    viewBox: '0 0 ' + width + ' ' + height,
    role: 'img',
    'aria-label': ariaLabel,
    focusable: 'false',
  });
  svg.style.display = 'block';
  svg.style.width = '100%';
  svg.style.height = 'auto';
  svg.append(svgEl('title', {}, ariaLabel));
  for (const fraction of [0, 0.5, 1]) {
    const y = topPad + plotH * (1 - fraction);
    svg.append(
      svgEl('line', {
        x1: left,
        x2: left + plotW,
        y1: y,
        y2: y,
        stroke: 'var(--sl-color-hairline-light, #d9dedb)',
        'stroke-width': 1,
        ...(fraction === 0 ? {} : { 'stroke-dasharray': '3 3' }),
      })
    );
    svg.append(
      svgEl(
        'text',
        { x: left - 6, y: y + 3, 'text-anchor': 'end', 'font-size': 10, fill: 'var(--vw-ink-3, #6a7571)' },
        Math.round(maxValue * fraction).toLocaleString('en-US')
      )
    );
  }
  const n = points.length;
  const slot = plotW / n;
  const barW = Math.max(1, Math.min(18, slot * 0.62));
  const centerX = (index: number): number => left + slot * index + slot / 2;
  const yFor = (value: number): number => topPad + plotH - (value / maxValue) * plotH;
  points.forEach((point, index) => {
    const x = centerX(index) - barW / 2;
    const y = yFor(point.pageviews);
    const h = Math.max(0, topPad + plotH - y);
    const rect = svgEl('rect', {
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
      width: Math.round(barW * 100) / 100,
      height: Math.round(h * 100) / 100,
      rx: n > 45 ? 0 : 1.5,
      fill: 'var(--vw-accent, #2f7d5b)',
    });
    rect.append(
      svgEl(
        'title',
        {},
        point.date +
          ': ' +
          point.pageviews.toLocaleString('en-US') +
          ' pageviews' +
          (point.visitors !== undefined ? ', ' + point.visitors.toLocaleString('en-US') + ' visitors' : '')
      )
    );
    svg.append(rect);
  });
  if (hasVisitors) {
    const visitorPoints = points.map((point, index) => ({ point, index })).filter(({ point }) => point.visitors !== undefined);
    if (visitorPoints.length > 1) {
      svg.append(
        svgEl('polyline', {
          points: visitorPoints
            .map(({ point, index }) => centerX(index).toFixed(1) + ',' + yFor(point.visitors as number).toFixed(1))
            .join(' '),
          fill: 'none',
          stroke: 'var(--ad-info-text, #1f4fa8)',
          'stroke-width': 1.6,
        })
      );
    }
    for (const { point, index } of visitorPoints) {
      const dot = svgEl('circle', {
        cx: centerX(index).toFixed(1),
        cy: yFor(point.visitors as number).toFixed(1),
        r: n > 45 ? 1.2 : 2.2,
        fill: 'var(--ad-info-text, #1f4fa8)',
      });
      dot.append(svgEl('title', {}, point.date + ': ' + (point.visitors ?? 0).toLocaleString('en-US') + ' visitors'));
      svg.append(dot);
    }
  }
  const labelIndexes = n <= 2 ? points.map((_, index) => index) : [0, Math.floor((n - 1) / 2), n - 1];
  for (const index of [...new Set(labelIndexes)]) {
    const anchor = n <= 2 ? 'middle' : index === 0 ? 'start' : index === n - 1 ? 'end' : 'middle';
    svg.append(
      svgEl(
        'text',
        { x: centerX(index), y: height - 12, 'text-anchor': anchor, 'font-size': 10, fill: 'var(--vw-ink-3, #6a7571)' },
        points[index].date
      )
    );
  }
  wrap.append(svg);
  wrap.append(
    el(
      'div',
      { class: 'ad-studio-row ad-studio-muted' },
      el('span', { text: 'Bars: pageviews (peak ' + peak.pageviews.toLocaleString('en-US') + ' on ' + peak.date + ')' }),
      hasVisitors ? el('span', { text: 'Line / dots: visitors' }) : null
    )
  );
  const details = el('details', { class: 'ad-studio-muted' });
  details.append(el('summary', { text: 'View trend data (' + n + ' point' + (n === 1 ? '' : 's') + ')' }));
  details.append(
    table(
      ['Date', 'Pageviews', 'Visitors'],
      points.map((point) => [
        el('span', { text: point.date }),
        el('span', { text: point.pageviews.toLocaleString('en-US') }),
        el('span', { text: point.visitors === undefined ? '—' : point.visitors.toLocaleString('en-US') }),
      ]),
      { testid: 'analytics-trend-table' }
    )
  );
  wrap.append(details);
  return wrap;
}

/* ---------------------------------------------------- report input helpers */

interface PublishingFacts {
  commit?: CommitSummary | null;
  run?: WorkflowRunInfo | null;
  build?: PagesBuildInfo | null;
}

function buildPublishingInput(
  ctx: StudioContext,
  snapshot: StudioSnapshot,
  draftCount: number | null,
  pendingReviews: number | null,
  facts: PublishingFacts
): ReportPublishingInput {
  const publishing: ReportPublishingInput = { branch: ctx.config.branch, siteUrl: siteUrlFor(ctx) };
  if (snapshot.headSha) publishing.latestCommit = snapshot.headSha;
  if (facts.commit) {
    const firstLine = facts.commit.message.split(/\r?\n/, 1)[0]?.trim() ?? '';
    if (firstLine) publishing.latestCommitMessage = firstLine.slice(0, 300);
    if (facts.commit.date) publishing.latestCommitAt = facts.commit.date;
  }
  const status = facts.run ? facts.run.conclusion || facts.run.status : facts.build ? facts.build.status : '';
  if (status) publishing.status = status;
  if (facts.run?.htmlUrl) publishing.workflowRunUrl = facts.run.htmlUrl;
  const lastPublished =
    facts.build && facts.build.status === 'success' && facts.build.updatedAt
      ? facts.build.updatedAt
      : facts.run && facts.run.conclusion === 'success' && facts.run.updatedAt
        ? facts.run.updatedAt
        : '';
  if (lastPublished) publishing.lastPublishedAt = lastPublished;
  if (draftCount !== null) publishing.pendingDrafts = draftCount;
  if (pendingReviews !== null) publishing.pendingReviews = pendingReviews;
  return publishing;
}

/* ------------------------------------------------------------------ render */

export async function render(host: HTMLElement, ctx: StudioContext): Promise<void> {
  host.replaceChildren(loadingState('Loading documentation insights…', 'insights-loading'));

  let snapshot: StudioSnapshot;
  try {
    snapshot = await ctx.getSnapshot();
  } catch (err) {
    host.replaceChildren(
      errorState(studioErrorMessage(err, 'Insights & reports'), () => void render(host, ctx), 'insights-error')
    );
    return;
  }

  const [settingsRead, collabRead, activityRead] = await Promise.all([
    safeCall(readSettings(ctx), 'Read analytics settings'),
    safeCall(readCollaboration(ctx), 'Read collaboration'),
    safeCall(readActivity(ctx), 'Read activity log'),
  ]);

  const contentRoot = ctx.config.contentRoot;
  const siteBase = ctx.config.siteBase;
  const allPageStats = computePageStats(snapshot, contentRoot, siteBase);
  const pageStatsByPath = new Map(allPageStats.map((stats) => [stats.path, stats]));
  const snapshotPagePaths = new Set(snapshot.pages.map((page) => page.path));
  const draftInfo = countLocalDrafts(ctx);
  const collab = collabRead.ok ? collabRead.value.data : null;
  const activity = activityRead.ok ? activityRead.value.data : null;

  /* ------------------------------------------------------------ local state */

  let activeTab: InsightsTab = 'overview';
  let scope: ScopeMode = ctx.project ? 'project' : 'all';
  let busy = false;
  let settingsState: { data: CmsSettings; sha: string | null; exists: boolean } | null = settingsRead.ok
    ? settingsRead.value
    : null;
  let settingsError: string | null = settingsRead.ok ? null : settingsRead.error;
  const initialAnalytics = settingsState?.data.analytics ?? settingsFallback.analytics;
  let formProvider: AnalyticsProviderId | '' = initialAnalytics.provider;
  let formSiteId = initialAnalytics.siteId;
  let formEndpoint = initialAnalytics.endpoint ?? '';
  let rangePreset: RangePreset = '30d';
  const trustedAnalyticsOrigins = readTrustedAnalyticsOrigins();
  let sessionToken = '';
  let analyticsSnapshot: AnalyticsSnapshot | null = null;
  let analyticsSoftError: string | null = null;
  let analyticsFetching = false;
  let reportType: ReportType = 'overview';
  let currentReport: ReportDocument | null = null;
  let currentReportType: ReportType | null = null;
  let lastExport: { format: string; files: Array<{ name: string; size: number }> } | null = null;
  const perfFilter = { search: '', filter: 'all', sort: 'default' };

  function syncFormFromSettings(): void {
    const analytics = settingsState?.data.analytics ?? settingsFallback.analytics;
    formProvider = analytics.provider;
    formSiteId = analytics.siteId;
    formEndpoint = analytics.endpoint ?? '';
  }

  function invalidateReport(): void {
    currentReport = null;
    currentReportType = null;
  }

  /* -------------------------------------------------------- scope & health */

  const healthCache = new Map<string, { result: HealthCheckResult | null; error: string | null }>();

  function healthKey(): string {
    return scope === 'project' && ctx.project ? 'project:' + ctx.project.slug : 'all';
  }

  function getHealth(): HealthCheckResult | null {
    const key = healthKey();
    const cached = healthCache.get(key);
    if (cached) return cached.result;
    try {
      const result = runHealthChecks(snapshot.pages, {
        contentRoot,
        siteBase,
        projectSlug: scope === 'project' && ctx.project ? ctx.project.slug : null,
        imagePaths: snapshot.imagePaths,
      });
      healthCache.set(key, { result, error: null });
      return result;
    } catch (err) {
      healthCache.set(key, { result: null, error: studioErrorMessage(err, 'Run health checks') });
      return null;
    }
  }

  function scopePrefix(): string | null {
    return scope === 'project' && ctx.project ? projectDirectory(contentRoot, ctx.project.slug) + '/' : null;
  }

  function scopedStats(): PageStats[] {
    const prefix = scopePrefix();
    return prefix ? allPageStats.filter((stats) => stats.path.startsWith(prefix)) : allPageStats;
  }

  function scopeLabel(): string {
    return scope === 'project' && ctx.project ? ctx.project.name + ' (project)' : 'All documentation';
  }

  function scopedImagePaths(): string[] {
    const prefix = scopePrefix();
    const paths = snapshot.images.length ? snapshot.images.map((image) => image.path) : snapshot.imagePaths;
    return prefix ? paths.filter((path) => path.startsWith(prefix)) : paths;
  }

  function openReviewsInScope(): Array<{ status: string; path: string }> {
    if (!collab) return [];
    const prefix = scopePrefix();
    return collab.reviews.filter(
      (review) => (review.status === 'open' || review.status === 'changes_requested') && (!prefix || review.path.startsWith(prefix))
    );
  }

  function unresolvedCommentsInScope(): Array<{ resolved: boolean; path: string }> {
    if (!collab) return [];
    const prefix = scopePrefix();
    return collab.comments.filter((comment) => !comment.resolved && (!prefix || comment.path.startsWith(prefix)));
  }

  /* ------------------------------------------------------------- shell DOM */

  const statusHost = el('div', {
    class: 'ad-studio-muted',
    'data-testid': 'insights-status',
    role: 'status',
    'aria-live': 'polite',
  });
  const bodyHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'insights-body' });
  const tabsBar = el('div', { class: 'ad-studio-tabs', role: 'tablist', 'aria-label': 'Insights sections' });
  const tabButtons = {} as Record<InsightsTab, HTMLButtonElement>;
  const tabDefs: Array<[InsightsTab, string, string]> = [
    ['overview', 'Overview', 'Documentation statistics and content performance'],
    ['analytics', 'Analytics providers', 'Configure a provider and fetch real traffic data'],
    ['reports', 'Reports & exports', 'Generate report previews and export files'],
  ];
  for (const [id, label, title] of tabDefs) {
    const tabButton = el('button', {
      type: 'button',
      class: 'ad-studio-tab',
      role: 'tab',
      'aria-selected': 'false',
      title,
      'data-testid': 'insights-tab-' + id,
    });
    tabButton.append(el('span', { class: 'ad-studio-tab-dot', 'aria-hidden': 'true' }), el('span', { text: label }));
    tabButton.addEventListener('click', () => {
      if (activeTab === id) return;
      activeTab = id;
      renderActiveTab();
    });
    tabButtons[id] = tabButton;
    tabsBar.append(tabButton);
  }

  function setStatusText(text: string, kind: 'idle' | 'ok' | 'warn' | 'err' = 'idle', href?: string): void {
    statusHost.textContent = text;
    if (host.isConnected) ctx.setStatus(kind, text, href);
  }

  function switchTab(tab: InsightsTab): void {
    activeTab = tab;
    if (host.isConnected) renderActiveTab();
  }

  function renderActiveTab(): void {
    for (const id of Object.keys(tabButtons) as InsightsTab[]) {
      const selected = id === activeTab;
      tabButtons[id].classList.toggle('is-active', selected);
      tabButtons[id].setAttribute('aria-selected', selected ? 'true' : 'false');
      tabButtons[id].tabIndex = selected ? 0 : -1;
    }
    let panelNode: HTMLElement;
    if (activeTab === 'analytics') panelNode = buildAnalyticsPanel();
    else if (activeTab === 'reports') panelNode = buildReportsPanel();
    else panelNode = buildOverviewPanel();
    bodyHost.replaceChildren(panelNode);
  }

  /* -------------------------------------------------------- overview panel */

  function buildOverviewPanel(): HTMLElement {
    const wrap = el('div', {
      class: 'ad-studio-stack',
      role: 'tabpanel',
      'aria-label': 'Documentation statistics and content performance',
      'data-testid': 'insights-panel-overview',
    });
    const stats = scopedStats();
    const health = getHealth();
    const healthError = healthCache.get(healthKey())?.error ?? null;
    const pageCount = stats.length;
    const words = sum(stats.map((s) => s.words));
    const headings = sum(stats.map((s) => s.headings));
    const reading = sum(stats.map((s) => s.readingMinutes));
    const validationErrors = sum(stats.map((s) => s.validationErrors));
    const validationWarnings = sum(stats.map((s) => s.validationWarnings));
    const seoErrors = sum(stats.map((s) => s.seoErrors));
    const seoWarnings = sum(stats.map((s) => s.seoWarnings));
    const seoRecommendations = sum(stats.map((s) => s.seoRecommendations));
    const missingDescriptions = stats.filter((s) => s.missingDescription).length;
    const noHeadings = stats.filter((s) => s.headings === 0).length;
    const images = scopedImagePaths();
    const openReviewCount = openReviewsInScope().length;
    const unresolvedCount = unresolvedCommentsInScope().length;
    const liveSnapshot = analyticsSnapshot && analyticsSnapshot.status === 'ok' ? analyticsSnapshot : null;

    const scopeSelect = selectInput(
      ctx.project
        ? [
            ['project', 'This project — ' + ctx.project.name],
            ['all', 'All documentation (' + allPageStats.length + ' pages)'],
          ]
        : [['all', 'All documentation (' + allPageStats.length + ' pages)']],
      { value: scope, testid: 'insights-scope', label: 'Documentation scope' }
    );
    if (!ctx.project) scopeSelect.disabled = true;
    scopeSelect.addEventListener('change', () => {
      scope = scopeSelect.value === 'project' && ctx.project ? 'project' : 'all';
      perfFilter.filter = 'all';
      perfFilter.sort = 'default';
      invalidateReport();
      renderActiveTab();
    });

    const activityNote = activity
      ? activity.events.length + ' activity event(s) recorded in the repository log'
      : 'activity log unavailable' + (activityRead.ok ? '' : ' (' + activityRead.error + ')');
    wrap.append(
      el(
        'div',
        { class: 'ad-studio-toolbar', 'data-testid': 'overview-scope-row' },
        field(
          'Scope',
          scopeSelect,
          ctx.project
            ? 'Defaults to the current project; switch to all documentation to compare.'
            : 'No project is selected; showing all documentation.'
        ),
        el('span', {
          class: 'ad-studio-muted',
          text:
            'Snapshot ' +
            formatDate(snapshot.loadedAt) +
            ' · head ' +
            shortSha(snapshot.headSha) +
            ' · ' +
            activityNote,
        })
      )
    );
    if (!collabRead.ok) {
      wrap.append(
        notice(
          'Collaboration data could not be loaded (' + collabRead.error + '). Review and comment counts show “—”.',
          'warn',
          'overview-collab-error'
        )
      );
    }

    const avgWords = pageCount ? Math.round(words / pageCount).toLocaleString('en-US') : '0';
    wrap.append(
      el(
        'div',
        { class: 'ad-studio-stats', 'data-testid': 'overview-kpi' },
        statCard(pageCount.toLocaleString('en-US'), 'Pages', scopeLabel() + ' in this snapshot', 'overview-stat-pages'),
        statCard(words.toLocaleString('en-US'), 'Words', 'Across ' + scopeLabel().toLowerCase(), 'overview-stat-words'),
        statCard(avgWords, 'Avg words / page', pageCount ? 'Words ÷ pages' : 'No pages in scope', 'overview-stat-avg-words'),
        statCard(headings.toLocaleString('en-US'), 'Headings', 'Outline headings in page bodies', 'overview-stat-headings'),
        statCard(formatMinutes(reading), 'Reading time', 'Sum of per-page estimates (200 wpm)', 'overview-stat-reading'),
        statCard(
          images.length.toLocaleString('en-US'),
          'Images / assets',
          scopePrefix()
            ? 'Image files under this project folder (sizes not listed)'
            : 'Image files found in the content tree (sizes not listed)',
          'overview-stat-assets'
        ),
        statCard(
          draftInfo.count === null ? '—' : String(draftInfo.count),
          'Local drafts',
          draftInfo.count === null ? 'Browser storage unavailable' : 'In this browser for this repo/branch only',
          'overview-stat-drafts'
        ),
        statCard(
          collab ? String(openReviewCount) : '—',
          'Open reviews',
          collab ? 'Open or changes requested, in scope' : 'Collaboration data unavailable',
          'overview-stat-reviews'
        ),
        statCard(
          collab ? String(unresolvedCount) : '—',
          'Unresolved comments',
          collab ? 'Document comments not resolved, in scope' : 'Collaboration data unavailable',
          'overview-stat-comments'
        ),
        statCard(validationErrors.toLocaleString('en-US'), 'Validation errors', 'validatePage errors in scope', 'overview-stat-errors'),
        statCard(validationWarnings.toLocaleString('en-US'), 'Validation warnings', 'validatePage warnings in scope', 'overview-stat-warnings'),
        statCard(String(missingDescriptions), 'Missing descriptions', 'Pages with no frontmatter description', 'overview-stat-missing-desc'),
        statCard(String(noHeadings), 'No headings', 'Pages with no body outline headings', 'overview-stat-no-headings')
      )
    );

    wrap.append(
      el(
        'div',
        { class: 'ad-studio-row', 'data-testid': 'overview-seo-summary' },
        el('span', { class: 'ad-studio-muted', text: 'SEO metadata checks (readSeo + validateSeoFields):' }),
        pill(seoErrors + ' error' + (seoErrors === 1 ? '' : 's'), seoErrors ? 'err' : 'ok'),
        pill(seoWarnings + ' warning' + (seoWarnings === 1 ? '' : 's'), seoWarnings ? 'warn' : 'ok'),
        pill(seoRecommendations + ' recommendation' + (seoRecommendations === 1 ? '' : 's'), 'info')
      )
    );
    if (healthError) {
      wrap.append(
        notice('Health checks could not be computed: ' + healthError, 'err', 'overview-health-error')
      );
    }

    /* charts */
    const byProject = new Map<string, { pages: number; words: number }>();
    for (const item of allPageStats) {
      const slug = projectSlugFromContentPath(item.path, contentRoot) ?? '(unassigned)';
      const entry = byProject.get(slug) ?? { pages: 0, words: 0 };
      entry.pages += 1;
      entry.words += item.words;
      byProject.set(slug, entry);
    }
    const projectName = (slug: string): string =>
      slug === '(unassigned)' ? 'Unassigned' : ctx.projects.find((project) => project.slug === slug)?.name ?? slug;
    const projectRows = [...byProject.entries()]
      .map(([slug, entry]) => ({ label: projectName(slug), pages: entry.pages, words: entry.words }))
      .sort((a, b) => b.words - a.words || a.label.localeCompare(b.label));
    const pagesChart = barChart(
      projectRows.map((row) => ({ label: row.label, value: row.pages })),
      { ariaLabel: 'Pages per project across all documentation', testid: 'overview-chart-projects-pages-chart' }
    );
    const wordsChart = barChart(
      projectRows.map((row) => ({ label: row.label, value: row.words })),
      { ariaLabel: 'Words per project across all documentation', testid: 'overview-chart-projects-words-chart' }
    );
    const issuesChart = health
      ? barChart(
          [
            { label: 'Errors', value: health.summary.errors, tone: 'err' as Tone },
            { label: 'Warnings', value: health.summary.warnings, tone: 'warn' as Tone },
            { label: 'Info / recommendations', value: health.summary.info, tone: 'info' as Tone },
          ],
          { ariaLabel: 'Health issues by severity for ' + scopeLabel(), testid: 'overview-chart-issues-chart' }
        )
      : notice('Health check summary unavailable: ' + (healthError ?? 'unknown error'), 'warn');
    const topPagesChart = liveSnapshot
      ? liveSnapshot.topPages.length
        ? barChart(
            liveSnapshot.topPages.slice(0, 8).map((row) => ({ label: row.label, value: row.value })),
            {
              ariaLabel: 'Top pages by pageviews from ' + providerLabel(liveSnapshot.provider),
              testid: 'overview-chart-top-pages-chart',
            }
          )
        : emptyState(
            'No top pages returned',
            'The analytics provider returned no page rows for this range.',
            [],
            'overview-chart-top-pages-empty'
          )
      : emptyState(
          'Analytics not loaded in this session',
          'Traffic charts appear only after a real provider fetch in the Analytics tab.',
          [button('Open analytics', () => switchTab('analytics'), { variant: 'ghost', testid: 'overview-open-analytics' })],
          'overview-chart-top-pages-empty'
        );
    wrap.append(
      el(
        'div',
        { class: 'ad-studio-grid cols-2' },
        panel('Pages per project', [pagesChart], {
          subtitle: 'All documentation grouped by project folder',
          testid: 'overview-chart-projects-pages',
        }),
        panel('Words per project', [wordsChart], {
          subtitle: 'All documentation grouped by project folder',
          testid: 'overview-chart-projects-words',
        }),
        panel('Health issues by severity', [issuesChart], {
          subtitle: health
            ? 'runHealthChecks for ' + scopeLabel() + ' (' + health.summary.pages + ' page(s), ' + health.summary.total + ' issue(s))'
            : 'Health checks unavailable',
          testid: 'overview-chart-issues',
        }),
        panel('Top pages by pageviews', [topPagesChart], {
          subtitle: liveSnapshot
            ? 'Live ' +
              providerLabel(liveSnapshot.provider) +
              ' snapshot · ' +
              liveSnapshot.range.from +
              ' to ' +
              liveSnapshot.range.to +
              ' · fetched ' +
              formatDate(liveSnapshot.fetchedAt)
            : 'No analytics snapshot loaded — traffic numbers are never invented',
          testid: 'overview-chart-top-pages',
        })
      )
    );

    /* content performance */
    const mode: 'analytics' | 'docs' = liveSnapshot ? 'analytics' : 'docs';
    const validFilters = mode === 'analytics' ? ['all', 'high', 'review', 'healthy', 'low'] : ['all', 'attention', 'review', 'ok'];
    const validSorts = mode === 'analytics' ? ['default', 'priority', 'issues', 'words', 'title'] : ['default', 'issues', 'words', 'headings', 'title'];
    if (!validFilters.includes(perfFilter.filter)) perfFilter.filter = 'all';
    if (!validSorts.includes(perfFilter.sort)) perfFilter.sort = 'default';

    let perfRows: ContentPerformanceRow[] = [];
    let perfError: string | null = null;
    if (liveSnapshot) {
      try {
        perfRows = buildContentPerformance(
          liveSnapshot,
          healthInputsFor(stats, health),
          stats.map((s) => ({ path: s.path, title: s.title, words: s.words })),
          { contentRoot, siteBase }
        );
      } catch (err) {
        perfError = studioErrorMessage(err, 'Build content performance');
      }
    }

    function docStatus(stats: PageStats): 'attention' | 'review' | 'ok' {
      if (stats.validationErrors > 0 || stats.seoErrors > 0) return 'attention';
      if (stats.validationWarnings > 0 || stats.missingDescription || stats.headings === 0) return 'review';
      return 'ok';
    }

    const perfHead = el('div', { class: 'ad-studio-stack' });
    const searchInput = textInput({
      value: perfFilter.search,
      placeholder: 'Search pages, titles or reasons…',
      testid: 'performance-search',
      label: 'Search content performance',
    });
    const filterSelect = selectInput(
      mode === 'analytics'
        ? [
            ['all', 'All priorities'],
            ['high', 'High'],
            ['review', 'Review'],
            ['healthy', 'Healthy'],
            ['low', 'Low'],
          ]
        : [
            ['all', 'All pages'],
            ['attention', 'Needs attention (errors)'],
            ['review', 'Review (warnings / SEO / no headings)'],
            ['ok', 'OK'],
          ],
      { value: perfFilter.filter, testid: 'performance-filter', label: 'Filter content performance' }
    );
    const sortSelect = selectInput(
      mode === 'analytics'
        ? [
            ['default', 'Provider rank (pageviews)'],
            ['priority', 'Priority'],
            ['issues', 'Health issues'],
            ['words', 'Words'],
            ['title', 'Title A–Z'],
          ]
        : [
            ['default', 'Most issues first'],
            ['issues', 'Errors + warnings'],
            ['words', 'Words'],
            ['headings', 'Headings'],
            ['title', 'Title A–Z'],
          ],
      { value: perfFilter.sort, testid: 'performance-sort', label: 'Sort content performance' }
    );

    function renderPerfTable(): Node {
      if (perfError) return notice(perfError, 'err', 'performance-error');
      const query = perfFilter.search.trim().toLowerCase();
      if (mode === 'analytics' && liveSnapshot) {
        const rank: Record<ContentPerformancePriority, number> = { high: 0, review: 1, healthy: 2, low: 3 };
        let rows = perfRows.filter((row) => {
          if (perfFilter.filter !== 'all' && row.priority !== perfFilter.filter) return false;
          if (
            query &&
            !(row.title.toLowerCase().includes(query) || row.path.toLowerCase().includes(query) || row.reason.toLowerCase().includes(query))
          ) {
            return false;
          }
          return true;
        });
        if (perfFilter.sort === 'priority') {
          rows = [...rows].sort(
            (a, b) => rank[a.priority] - rank[b.priority] || b.pageviews - a.pageviews || a.path.localeCompare(b.path)
          );
        } else if (perfFilter.sort === 'issues') {
          rows = [...rows].sort(
            (a, b) => b.healthIssues - a.healthIssues || b.pageviews - a.pageviews || a.path.localeCompare(b.path)
          );
        } else if (perfFilter.sort === 'words') {
          rows = [...rows].sort(
            (a, b) =>
              (pageStatsByPath.get(b.path)?.words ?? 0) - (pageStatsByPath.get(a.path)?.words ?? 0) ||
              b.pageviews - a.pageviews ||
              a.path.localeCompare(b.path)
          );
        } else if (perfFilter.sort === 'title') {
          rows = [...rows].sort((a, b) => a.title.localeCompare(b.title));
        }
        const shown = rows.slice(0, 100);
        const tableRows = shown.map((row) => {
          const pageStats = pageStatsByPath.get(row.path);
          const exists = snapshotPagePaths.has(row.path);
          const tone: Tone =
            row.priority === 'high' ? 'err' : row.priority === 'review' ? 'warn' : row.priority === 'healthy' ? 'ok' : 'neutral';
          return [
            el(
              'div',
              { class: 'ad-studio-stack' },
              el('span', { text: row.title }),
              el(
                'div',
                { class: 'ad-studio-row' },
                el('span', { class: 'ad-studio-path', text: row.path }),
                exists
                  ? (() => {
                      const openBtn = button('Open', () => void ctx.openPage(row.path), {
                        variant: 'ghost',
                        testid: 'performance-open-page',
                        title: 'Open ' + row.path,
                      });
                      openBtn.setAttribute('aria-label', 'Open ' + row.path + ' in the editor');
                      return openBtn;
                    })()
                  : null
              )
            ),
            pill(row.priority, tone),
            el('span', { text: formatNumber(row.pageviews) }),
            el('span', { text: row.visitors === undefined ? '—' : formatNumber(row.visitors) }),
            el('span', {
              text: row.healthIssues
                ? row.healthIssues + ' (' + row.healthErrors + ' error' + (row.healthErrors === 1 ? '' : 's') + ')'
                : '0',
            }),
            el('span', { text: pageStats ? formatNumber(pageStats.words) : '—' }),
            el('span', { text: row.reason }),
          ];
        });
        const fragment = document.createDocumentFragment();
        fragment.append(
          table(['Page', 'Priority', 'Pageviews', 'Visitors', 'Health issues', 'Words', 'Reason'], tableRows, {
            testid: 'performance-table',
            empty: 'No pages match the current filters.',
          })
        );
        if (rows.length > shown.length) {
          fragment.append(
            el('p', {
              class: 'ad-studio-muted',
              text: 'Showing first ' + shown.length + ' of ' + rows.length + ' matching row(s); narrow the search to see others.',
            })
          );
        }
        return fragment;
      }

      const issueScore = (stats: PageStats): number =>
        stats.validationErrors * 2 + stats.validationWarnings + stats.seoErrors;
      let rows = stats.filter((item) => {
        const status = docStatus(item);
        if (perfFilter.filter !== 'all' && status !== perfFilter.filter) return false;
        if (query && !(item.title.toLowerCase().includes(query) || item.path.toLowerCase().includes(query))) return false;
        return true;
      });
      if (perfFilter.sort === 'issues') {
        rows = [...rows].sort((a, b) => issueScore(b) - issueScore(a) || a.title.localeCompare(b.title));
      } else if (perfFilter.sort === 'words') {
        rows = [...rows].sort((a, b) => b.words - a.words || a.title.localeCompare(b.title));
      } else if (perfFilter.sort === 'headings') {
        rows = [...rows].sort((a, b) => b.headings - a.headings || a.title.localeCompare(b.title));
      } else if (perfFilter.sort === 'title') {
        rows = [...rows].sort((a, b) => a.title.localeCompare(b.title));
      } else {
        rows = [...rows].sort((a, b) => issueScore(b) - issueScore(a) || b.words - a.words || a.title.localeCompare(b.title));
      }
      const shown = rows.slice(0, 100);
      const tableRows = shown.map((item) => {
        const status = docStatus(item);
        const statusLabel = status === 'attention' ? 'Needs attention' : status === 'review' ? 'Review' : 'OK';
        const tone: Tone = status === 'attention' ? 'err' : status === 'review' ? 'warn' : 'ok';
        const openBtn = button('Open', () => void ctx.openPage(item.path), {
          variant: 'ghost',
          testid: 'performance-open-page',
          title: 'Open ' + item.path,
        });
        openBtn.setAttribute('aria-label', 'Open ' + item.path + ' in the editor');
        return [
          el(
            'div',
            { class: 'ad-studio-stack' },
            el('span', { text: item.title }),
            el('div', { class: 'ad-studio-row' }, el('span', { class: 'ad-studio-path', text: item.path }), openBtn)
          ),
          pill(statusLabel, tone),
          el('span', { text: formatNumber(item.words) }),
          el('span', { text: String(item.headings) }),
          el('span', { text: item.validationErrors + ' / ' + item.validationWarnings }),
          el('span', { text: item.missingDescription ? 'Missing' : 'Set' }),
        ];
      });
      const fragment = document.createDocumentFragment();
      fragment.append(
        table(['Page', 'Documentation status', 'Words', 'Headings', 'Errors / warnings', 'Description'], tableRows, {
          testid: 'performance-table',
          empty: stats.length ? 'No pages match the current filters.' : 'No pages in this scope.',
        })
      );
      if (rows.length > shown.length) {
        fragment.append(
          el('p', {
            class: 'ad-studio-muted',
            text: 'Showing first ' + shown.length + ' of ' + rows.length + ' matching page(s); narrow the search to see others.',
          })
        );
      }
      return fragment;
    }

    const perfSubtitle =
      mode === 'analytics' && liveSnapshot
        ? 'Traffic from ' +
          providerLabel(liveSnapshot.provider) +
          ' (' +
          liveSnapshot.range.from +
          ' to ' +
          liveSnapshot.range.to +
          ', fetched ' +
          formatDate(liveSnapshot.fetchedAt) +
          ') joined with page health and priority rules.'
        : 'No analytics snapshot is loaded in this session, so traffic columns are unavailable. Documentation signals (words, headings, validation and SEO checks) are shown instead — numbers are never invented.';
    const perfPanel = panel(
      'Content performance',
      [
        mode === 'analytics'
          ? notice(
              'Traffic columns come from the live analytics snapshot in this tab. Pageviews and visitors are only shown when the provider returned them; missing visitor counts stay “—”.',
              'info',
              'performance-analytics-note'
            )
          : notice(
              'Traffic data unavailable: connect an analytics provider in the Analytics tab and fetch a snapshot to see pageviews, visitors and priority badges. Documentation signals are shown below instead; nothing is fabricated.',
              'info',
              'performance-analytics-note'
            ),
        el('div', { class: 'ad-studio-toolbar' }, field('Search', searchInput), field('Filter', filterSelect), field('Sort', sortSelect)),
        perfHead,
      ],
      { subtitle: perfSubtitle, testid: 'overview-content-performance' }
    );
    searchInput.addEventListener('input', () => {
      perfFilter.search = searchInput.value;
      perfHead.replaceChildren(renderPerfTable());
    });
    filterSelect.addEventListener('change', () => {
      perfFilter.filter = filterSelect.value;
      perfHead.replaceChildren(renderPerfTable());
    });
    sortSelect.addEventListener('change', () => {
      perfFilter.sort = sortSelect.value;
      perfHead.replaceChildren(renderPerfTable());
    });
    perfHead.replaceChildren(renderPerfTable());
    wrap.append(perfPanel);

    return wrap;
  }

  /* ------------------------------------------------------- analytics panel */

  function buildAnalyticsPanel(): HTMLElement {
    const wrap = el('div', {
      class: 'ad-studio-stack',
      role: 'tabpanel',
      'aria-label': 'Analytics providers',
      'data-testid': 'insights-panel-analytics',
    });
    const savedAnalytics = settingsState?.data.analytics ?? null;
    const configured = isAnalyticsConfigured(savedAnalytics);
    const range = resolveDateRange(rangePreset);
    const providerName = providerLabel(savedAnalytics?.provider ?? '');

    /* status panel */
    const configuredPill = !settingsState && settingsError
      ? pill('Settings unavailable', 'err', 'analytics-configured-pill')
      : pill(
          configured ? 'Configured in repository: ' + providerName : 'Not configured in repository',
          configured ? 'ok' : 'warn',
          'analytics-configured-pill'
        );
    const snapshotPill = analyticsSnapshot
      ? pill(
          'Snapshot: ' +
            analyticsSnapshot.status +
            (analyticsSnapshot.provider ? ' (' + providerLabel(analyticsSnapshot.provider) + ')' : ''),
          analyticsSnapshot.status === 'ok'
            ? 'ok'
            : analyticsSnapshot.status === 'unconfigured'
              ? 'warn'
              : 'err'
        )
      : analyticsFetching
        ? pill('Fetching snapshot…', 'info')
        : pill('No snapshot loaded in this session', 'neutral');
    const statusPanel = panel(
      'Analytics status',
      [
        el('div', { class: 'ad-studio-row' }, configuredPill, snapshotPill),
        el(
          'dl',
          { class: 'ad-studio-kv' },
          el('dt', { text: 'Saved provider' }),
          el('dd', { text: settingsState ? providerName || 'None' : settingsError ? 'Unavailable — settings could not be read' : 'None' }),
          el('dt', { text: 'Site ID / domain' }),
          el('dd', { text: savedAnalytics?.siteId || '—' }),
          el('dt', { text: 'API endpoint' }),
          el('dd', { text: endpointSummary(savedAnalytics) }),
          el('dt', { text: 'Session token' }),
          el('dd', {
            text: sessionToken
              ? 'Entered in this tab only — kept in page memory, never saved, logged or echoed'
              : 'Not entered — tokens are held in page memory only for fetch requests',
          }),
          el('dt', { text: 'Selected range' }),
          el('dd', { text: rangePreset + ' (' + range.from + ' to ' + range.to + ' UTC)' })
        ),
        notice(
          'Honest status: no analytics data is mocked or synthesised. Live numbers appear only after a real provider response; metrics the provider does not return stay “Not reported” and unsupported sections are marked “Not supported”.',
          'info',
          'analytics-status-note'
        ),
      ],
      {
        subtitle: 'Repository settings (.docs-cms/settings.json) and the in-memory snapshot for this browser session.',
        testid: 'analytics-status',
      }
    );
    wrap.append(statusPanel);
    wrap.append(
      notice(
        'Trusted analytics origins: this page’s Content-Security-Policy connect-src and allowlist permit these origins: ' +
          trustedAnalyticsOrigins.join(', ') +
          ', plus root-relative same-origin proxy paths such as /analytics/umami. Default Plausible and GA4 endpoints are trusted. Umami and custom proxies must use an HTTPS origin listed in CMS_ANALYTICS_ORIGINS at build time (or a same-origin proxy path) and allow CORS. A custom endpoint sends the session token only after you confirm the exact destination origin. API tokens are never stored in the repository or browser storage.',
        'warn',
        'analytics-csp-note'
      )
    );

    /* settings form */
    const settingsErrorHost = el('div', { 'data-testid': 'analytics-settings-error', role: 'alert', 'aria-live': 'assertive' });
    const permIssue = permissionIssue(ctx, 'manage_config');
    const providerSelect = selectInput(
      [
        ['', 'None (analytics disabled)'],
        ['plausible', 'Plausible'],
        ['umami', 'Umami'],
        ['ga4', 'Google Analytics 4'],
      ],
      { value: formProvider, testid: 'analytics-provider', label: 'Analytics provider' }
    );
    const siteIdInput = textInput({
      value: formSiteId,
      placeholder: siteIdPlaceholder(formProvider),
      testid: 'analytics-site-id',
      label: siteIdLabel(formProvider),
    });
    const endpointInput = textInput({
      value: formEndpoint,
      placeholder: endpointPlaceholder(formProvider),
      testid: 'analytics-endpoint',
      label: 'Analytics API endpoint',
    });
    const siteField = fieldWithHint('Site ID / domain', siteIdInput, siteIdHint(formProvider));
    const endpointField = fieldWithHint('API endpoint (optional except Umami)', endpointInput, endpointHintText(formProvider));

    let fetchBtn: HTMLButtonElement | null = null;
    let endpointIssueHost: HTMLElement | null = null;

    function updateFetchEnabled(): void {
      if (!fetchBtn) return;
      const check = validateAnalyticsForm(formProvider, formSiteId, formEndpoint, trustedAnalyticsOrigins);
      fetchBtn.disabled = busy || analyticsFetching || !check.ok || !check.config?.provider;
      const endpointRaw = formEndpoint.trim();
      const endpointCheck =
        formProvider && endpointRaw ? validateAnalyticsEndpoint(endpointRaw, { allowedOrigins: trustedAnalyticsOrigins }) : null;
      if (endpointIssueHost) {
        endpointIssueHost.replaceChildren(
          endpointCheck && !endpointCheck.ok ? notice(endpointCheck.error, 'err', 'analytics-endpoint-blocked') : ''
        );
      }
      fetchBtn.title = check.ok
        ? 'Fetch a live read-only analytics snapshot for the selected range'
        : check.error ?? 'Fix the analytics settings before fetching';
    }

    function updateAnalyticsFormUi(): void {
      const enabled = formProvider !== '';
      siteIdInput.disabled = !enabled;
      endpointInput.disabled = !enabled;
      siteIdInput.placeholder = siteIdPlaceholder(formProvider);
      siteIdInput.setAttribute('aria-label', siteIdLabel(formProvider));
      endpointInput.placeholder = endpointPlaceholder(formProvider);
      siteField.hint.textContent = siteIdHint(formProvider);
      endpointField.hint.textContent = endpointHintText(formProvider);
      updateFetchEnabled();
    }

    providerSelect.addEventListener('change', () => {
      const value = providerSelect.value;
      formProvider = value === 'plausible' || value === 'umami' || value === 'ga4' ? value : '';
      updateAnalyticsFormUi();
    });
    siteIdInput.addEventListener('input', () => {
      formSiteId = siteIdInput.value;
      updateFetchEnabled();
    });
    endpointInput.addEventListener('input', () => {
      formEndpoint = endpointInput.value;
      updateFetchEnabled();
    });

    async function retrySettings(): Promise<void> {
      if (busy) return;
      busy = true;
      try {
        const read = await safeCall(readSettings(ctx), 'Read analytics settings');
        if (!host.isConnected) return;
        if (read.ok) {
          settingsState = read.value;
          settingsError = null;
          syncFormFromSettings();
        } else {
          settingsError = read.error;
        }
        busy = false;
        renderActiveTab();
      } finally {
        busy = false;
      }
    }

    const saveBtn = button('Save analytics settings', () => void runSaveSettings(), {
      variant: 'primary',
      testid: 'analytics-settings-save',
      title: permIssue ?? 'Commit provider settings to ' + CMS_PATHS.settings,
    });
    if (permIssue) saveBtn.disabled = true;

    async function runSaveSettings(): Promise<void> {
      if (busy) return;
      settingsErrorHost.replaceChildren();
      if (!ctx.can('manage_config')) {
        settingsErrorHost.replaceChildren(notice(permissionDeniedMessage(ctx, 'manage_config'), 'err'));
        return;
      }
      const check = validateAnalyticsForm(formProvider, formSiteId, formEndpoint, trustedAnalyticsOrigins);
      if (!check.ok || !check.config) {
        settingsErrorHost.replaceChildren(notice(check.error ?? 'Analytics settings are invalid.', 'err', 'analytics-settings-invalid'));
        return;
      }
      const nextAnalytics = check.config;
      busy = true;
      saveBtn.disabled = true;
      try {
        const providerText = nextAnalytics.provider ? providerLabel(nextAnalytics.provider) : 'None';
        const confirmed = await ctx.confirm({
          title: 'Save analytics settings',
          message: 'Commit analytics provider settings to ' + CMS_PATHS.settings + '?',
          detail:
            'Provider: ' +
            providerText +
            (nextAnalytics.provider
              ? ' · Site ID: ' +
                nextAnalytics.siteId +
                (nextAnalytics.endpoint ? ' · Endpoint: ' + nextAnalytics.endpoint : '')
              : '') +
            ' — API tokens are never saved to the repository or browser storage and must be entered per session.',
          confirmLabel: 'Save settings',
        });
        if (!confirmed) return;
        if (!host.isConnected) return;
        const store = createStore(ctx);
        const result = await store.updateJson<CmsSettings>(
          CMS_PATHS.settings,
          settingsFallback,
          validateSettingsLocal,
          (current) => {
            const next: CmsSettings = {
              version: 1,
              analytics: nextAnalytics,
              ...(current.workspace !== undefined ? { workspace: current.workspace } : {}),
            };
            return { next, message: 'chore(cms): update analytics settings' };
          }
        );
        const commit = result.result;
        if (!commit) throw new Error('No analytics settings change was committed.');
        settingsState = { data: result.data, sha: null, exists: true };
        settingsError = null;
        syncFormFromSettings();
        invalidateReport();
        await ctx
          .logActivity({
            type: 'project.settings_changed',
            summary: 'Updated analytics settings (' + providerText + ')',
            targetPath: CMS_PATHS.settings,
            commitSha: commit.commitSha,
            metadata: {
              provider: nextAnalytics.provider || 'none',
              siteIdSet: Boolean(nextAnalytics.siteId),
              endpointSet: Boolean(nextAnalytics.endpoint),
            },
          })
          .catch(() => undefined);
        await ctx.repositoryChanged();
        if (!host.isConnected) return;
        busy = false;
        ctx.toast('ok', 'Analytics settings saved', 'Committed analytics settings to ' + CMS_PATHS.settings + '.', commit.commitUrl);
        setStatusText('Analytics settings saved to ' + CMS_PATHS.settings + '.', 'ok', commit.commitUrl);
        renderActiveTab();
      } catch (err) {
        const message = studioErrorMessage(err, 'Save analytics settings');
        if (host.isConnected) {
          settingsErrorHost.replaceChildren(notice(message, 'err', 'analytics-settings-save-error'));
          ctx.toast('err', 'Analytics settings not saved', message);
        }
      } finally {
        busy = false;
        if (saveBtn.isConnected && !permIssue) saveBtn.disabled = false;
      }
    }

    const settingsChildren: Array<Node | string | null> = [];
    if (permIssue) settingsChildren.push(notice(permIssue, 'warn', 'analytics-role-note'));
    if (settingsError) {
      settingsChildren.push(
        notice('Settings could not be read from GitHub: ' + settingsError, 'warn', 'analytics-settings-read-error')
      );
    }
    settingsChildren.push(
      el(
        'div',
        { class: 'ad-studio-fields' },
        field('Provider', providerSelect, 'Choose the analytics provider whose read-only API will be queried.'),
        siteField.wrapper,
        el('div', { class: 'full' }, endpointField.wrapper),
        el('p', {
          class: 'ad-studio-muted full',
          text:
            'Stored in ' +
            CMS_PATHS.settings +
            ' as non-secret provider configuration (provider, site ID, optional endpoint and a configured flag). API tokens are never stored in the repository or browser storage.',
        })
      ),
      settingsErrorHost,
      el(
        'div',
        { class: 'ad-studio-row' },
        saveBtn,
        settingsError
          ? button('Retry settings read', () => void retrySettings(), {
              variant: 'ghost',
              testid: 'analytics-settings-retry',
            })
          : null
      )
    );
    const settingsPanel = panel('Provider settings', settingsChildren, {
      subtitle:
        'Non-secret configuration saved to ' + CMS_PATHS.settings + ' in the repository. Requires the manage_config workspace permission.',
      testid: 'analytics-settings',
    });

    /* fetch controls + snapshot */
    const rangeSelect = selectInput(
      [
        ['7d', 'Last 7 days'],
        ['30d', 'Last 30 days'],
        ['90d', 'Last 90 days'],
      ],
      { value: rangePreset, testid: 'analytics-range', label: 'Analytics date range' }
    );
    const rangeLabel = el('span', {
      class: 'ad-studio-muted',
      'data-testid': 'analytics-range-label',
      text: 'UTC dates ' + range.from + ' to ' + range.to,
    });
    rangeSelect.addEventListener('change', () => {
      rangePreset = rangeSelect.value === '7d' || rangeSelect.value === '90d' ? rangeSelect.value : '30d';
      const next = resolveDateRange(rangePreset);
      rangeLabel.textContent = 'UTC dates ' + next.from + ' to ' + next.to;
      updateFetchEnabled();
    });
    const tokenInput = textInput({
      value: sessionToken,
      placeholder: 'Provider API token / access token',
      testid: 'analytics-token',
      label: 'Session API token',
      type: 'password',
      spellcheck: false,
    });
    tokenInput.setAttribute('autocomplete', 'new-password');
    tokenInput.addEventListener('input', () => {
      sessionToken = tokenInput.value;
    });
    const tokenField = fieldWithHint(
      'Session API token',
      tokenInput,
      'Session-only: kept in this page’s memory for fetch requests, never saved to the repository or browser storage, never logged, and forgotten when you leave or refresh this module.'
    );

    fetchBtn = button('Fetch analytics', () => void runFetchAnalytics(), {
      variant: 'primary',
      testid: 'analytics-fetch',
      title: 'Fetch a live read-only analytics snapshot for the selected range',
    });
    const errorHost = el('div', { 'data-testid': 'analytics-error-host' });
    endpointIssueHost = el('div', { 'data-testid': 'analytics-endpoint-error-host', 'aria-live': 'polite' });
    const snapshotHost = el('div', {
      class: 'ad-studio-stack',
      'data-testid': 'analytics-snapshot',
      'aria-live': 'polite',
    });

    function renderAnalyticsSnapshotView(): void {
      errorHost.replaceChildren();
      snapshotHost.replaceChildren();
      if (analyticsFetching) {
        snapshotHost.append(loadingState('Fetching live analytics from provider…', 'analytics-loading', 'overview'));
        return;
      }
      if (analyticsSoftError && !analyticsSnapshot) {
        errorHost.append(notice(analyticsSoftError + ANALYTICS_ERROR_GUIDANCE, 'err', 'analytics-error'));
        snapshotHost.append(
          emptyState(
            'Analytics could not be loaded',
            'See the sanitized error above; no metrics were substituted.',
            [],
            'analytics-empty'
          )
        );
        return;
      }
      if (!analyticsSnapshot) {
        snapshotHost.append(
          emptyState(
            'No analytics data loaded yet',
            'Save a provider and site ID, enter a session API token, choose a date range and select Fetch analytics. Nothing is generated or mocked when no provider is connected.',
            [
              button('Configure provider settings', () => providerSelect.focus(), {
                variant: 'ghost',
                testid: 'analytics-focus-provider',
              }),
            ],
            'analytics-empty'
          )
        );
        return;
      }
      const snap = analyticsSnapshot;
      const sanitizedMessage = sanitizeAnalyticsMessage(snap.message, sessionToken ? [sessionToken] : []);
      if (snap.status === 'error' || snap.status === 'permission') {
        errorHost.append(notice(sanitizedMessage + ANALYTICS_ERROR_GUIDANCE, 'err', 'analytics-error'));
      }
      snapshotHost.append(buildSnapshotView(snap, sanitizedMessage));
    }

    function buildSnapshotView(snap: AnalyticsSnapshot, message: string): HTMLElement {
      const view = el('div', { class: 'ad-studio-stack', 'data-testid': 'analytics-snapshot-content' });
      const statusTone: Tone = snap.status === 'ok' ? 'ok' : snap.status === 'unconfigured' ? 'warn' : 'err';
      view.append(
        el(
          'div',
          { class: 'ad-studio-row' },
          pill(providerLabel(snap.provider) || 'No provider', 'info'),
          pill('Status: ' + snap.status, statusTone),
          el('span', {
            class: 'ad-studio-muted',
            text: 'Range ' + snap.range.from + ' to ' + snap.range.to + ' · fetched ' + formatDate(snap.fetchedAt),
          })
        )
      );
      if (snap.status !== 'ok') {
        view.append(
          notice(
            message || 'No analytics data is available.',
            snap.status === 'unconfigured' ? 'warn' : 'err',
            'analytics-snapshot-status'
          )
        );
        view.append(
          el('p', {
            class: 'ad-studio-muted',
            text: 'No metrics are shown because the provider did not return a successful response; zeros are never substituted for missing data.',
          })
        );
        return view;
      }
      view.append(
        el('p', {
          class: 'ad-studio-muted',
          text:
            'Provenance: live read-only response from ' +
            providerLabel(snap.provider) +
            ' fetched at ' +
            snap.fetchedAt +
            '. Values come straight from the provider adapter; missing fields stay “Not reported” and unsupported sections are marked. Data is kept in memory only and never written to the repository.',
        })
      );
      const caps = Array.isArray(snap.capabilities) ? snap.capabilities : [];
      if (caps.includes('totals')) {
        view.append(
          el(
            'div',
            { class: 'ad-studio-stats', 'data-testid': 'analytics-totals' },
            statCard(
              snap.pageviews === undefined ? 'Not reported' : formatNumber(snap.pageviews),
              'Pageviews',
              'Provider total for this range',
              'analytics-stat-pageviews'
            ),
            statCard(
              snap.visitors === undefined ? 'Not reported' : formatNumber(snap.visitors),
              'Visitors',
              'Unique visitors when reported',
              'analytics-stat-visitors'
            ),
            statCard(
              snap.bounceRate === undefined ? 'Not reported' : formatPercent(snap.bounceRate),
              'Bounce rate',
              'Reported as a fraction, shown as a percentage',
              'analytics-stat-bounce'
            ),
            statCard(
              snap.durationSeconds === undefined ? 'Not reported' : formatDuration(snap.durationSeconds),
              'Avg. visit duration',
              'Shown when the provider reports it',
              'analytics-stat-duration'
            )
          )
        );
      } else {
        view.append(notice('Totals: not supported by this provider adapter.', 'info'));
      }

      const trendChildren: Array<Node | string | null> = [];
      if (!caps.includes('trend')) {
        trendChildren.push(notice('Trend: not supported by this provider adapter.', 'info', 'analytics-trend-unsupported'));
      } else if (!snap.trend.length) {
        trendChildren.push(el('p', { class: 'ad-studio-empty-text', text: 'The provider returned no trend points for this range.' }));
      } else {
        trendChildren.push(buildTrendChart(snap.trend));
      }
      view.append(
        panel('Traffic trend', trendChildren, {
          subtitle:
            'Daily pageviews' +
            (snap.trend.some((point) => point.visitors !== undefined) ? ' and visitors' : '') +
            ' for ' +
            snap.range.from +
            ' to ' +
            snap.range.to,
          testid: 'analytics-trend',
        })
      );

      let topChildren: Array<Node | string | null>;
      if (!caps.includes('topPages')) {
        topChildren = [notice('Top pages: not supported by this provider adapter.', 'info')];
      } else if (!snap.topPages.length) {
        topChildren = [el('p', { class: 'ad-studio-empty-text', text: 'The provider returned no page rows for this range.' })];
      } else {
        const rows = snap.topPages.map((row) => {
          const matched = resolveAnalyticsPage(row.label, snapshot.pages, contentRoot, siteBase);
          const labelCell = el(
            'div',
            { class: 'ad-studio-stack' },
            el('span', { class: 'ad-studio-path', text: row.label }),
            matched
              ? (() => {
                  const openBtn = button('Open page', () => {
                    if (matched) void ctx.openPage(matched);
                  }, { variant: 'ghost', testid: 'analytics-open-page', title: 'Open ' + matched });
                  openBtn.setAttribute('aria-label', 'Open ' + matched + ' in the editor');
                  return el(
                    'div',
                    { class: 'ad-studio-row' },
                    el('span', { class: 'ad-studio-muted', text: 'Matches ' + matched }),
                    openBtn
                  );
                })()
              : el('span', { class: 'ad-studio-muted', text: 'No matching page in the repository snapshot' })
          );
          return [
            labelCell,
            el('span', { text: formatNumber(row.value) }),
            el('span', {
              text: row.secondary !== undefined && row.secondary !== '' ? String(row.secondary) : '—',
            }),
          ];
        });
        topChildren = [table(['Page', 'Pageviews', 'Visitors'], rows, { testid: 'analytics-top-pages-table', empty: 'No page rows.' })];
      }
      view.append(
        panel('Top pages', topChildren, {
          subtitle: 'Pages ranked by pageviews; visitor counts appear only when the provider reports them.',
          testid: 'analytics-top-pages',
        })
      );

      const dimensions: Array<{ key: 'sources' | 'devices' | 'countries' | 'queries'; label: string; note: string }> = [
        { key: 'sources', label: 'Sources', note: 'Referrers / traffic sources as returned by the provider.' },
        { key: 'devices', label: 'Devices', note: 'Device categories as returned by the provider.' },
        { key: 'countries', label: 'Countries', note: 'Country codes / names as returned by the provider.' },
        { key: 'queries', label: 'Search queries', note: 'Search queries are not exposed by the current provider adapters.' },
      ];
      const grid = el('div', { class: 'ad-studio-grid cols-2' });
      for (const dimension of dimensions) {
        const children: Array<Node | string | null> = [];
        if (!caps.includes(dimension.key)) {
          children.push(notice('Not supported by this provider adapter.', 'info'));
        } else {
          const list = snap[dimension.key];
          if (!list.length) {
            children.push(el('p', { class: 'ad-studio-empty-text', text: 'No rows returned for this range.' }));
          } else {
            children.push(
              table(
                ['Label', 'Value'],
                list.map((row) => [el('span', { text: row.label }), el('span', { text: formatNumber(row.value) })]),
                { empty: 'No rows.' }
              )
            );
          }
        }
        grid.append(panel(dimension.label, children, { subtitle: dimension.note, testid: 'analytics-' + dimension.key }));
      }
      view.append(grid);
      return view;
    }

    async function runFetchAnalytics(): Promise<void> {
      if (busy) return;
      const check = validateAnalyticsForm(formProvider, formSiteId, formEndpoint, trustedAnalyticsOrigins);
      if (!check.ok || !check.config || !check.config.provider) {
        errorHost.replaceChildren(
          notice(
            (check.ok ? 'Choose an analytics provider first.' : check.error ?? 'Analytics settings are invalid.') +
              ANALYTICS_ERROR_GUIDANCE,
            'err',
            'analytics-error'
          )
        );
        return;
      }
      const config = check.config;
      const token = tokenInput.value.trim();
      sessionToken = tokenInput.value;
      const customEndpoint = (config.endpoint ?? '').trim();
      const isDefaultEndpoint =
        !customEndpoint ||
        (config.provider === 'plausible' && customEndpoint === 'https://plausible.io') ||
        (config.provider === 'ga4' && customEndpoint === 'https://analyticsdata.googleapis.com');
      if (customEndpoint && !isDefaultEndpoint && token) {
        let targetOrigin = 'this site';
        if (customEndpoint.startsWith('/')) {
          try {
            if (typeof window !== 'undefined' && window.location?.origin) targetOrigin = window.location.origin;
          } catch {
            targetOrigin = 'this site';
          }
        } else {
          try {
            targetOrigin = new URL(customEndpoint).origin;
          } catch {
            targetOrigin = customEndpoint;
          }
        }
        const confirmed = await ctx.confirm({
          title: 'Send analytics token to custom endpoint?',
          message:
            'Send the ' +
            providerLabel(config.provider) +
            ' session token to ' +
            customEndpoint +
            ' at origin ' +
            targetOrigin +
            '?',
          detail:
            'Only continue if you trust this endpoint origin to receive your analytics token. The token is sent in the Authorization header for this fetch only and is never stored.',
          confirmLabel: 'Send token and fetch',
        });
        if (!confirmed) return;
        if (!host.isConnected) return;
      }
      const dates = resolveDateRange(rangePreset);
      busy = true;
      analyticsFetching = true;
      analyticsSoftError = null;
      analyticsSnapshot = null;
      renderAnalyticsSnapshotView();
      if (fetchBtn) fetchBtn.disabled = true;
      if (saveBtn.isConnected && !permIssue) saveBtn.disabled = true;
      setStatusText('Fetching analytics from ' + providerLabel(config.provider) + '…', 'idle');
      try {
        const fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init);
        const snapshot = await fetchAnalytics(config, { token }, {
          from: dates.from,
          to: dates.to,
          fetchImpl,
          allowedOrigins: trustedAnalyticsOrigins,
        });
        if (!host.isConnected) return;
        analyticsSnapshot = snapshot;
        invalidateReport();
        const message = sanitizeAnalyticsMessage(snapshot.message, token ? [token] : []);
        if (snapshot.status === 'ok') {
          ctx.toast(
            'ok',
            'Analytics loaded',
            providerLabel(snapshot.provider) +
              ' returned data for ' +
              snapshot.range.from +
              ' to ' +
              snapshot.range.to +
              '.'
          );
          setStatusText(
            'Loaded live ' +
              providerLabel(snapshot.provider) +
              ' analytics for ' +
              snapshot.range.from +
              ' to ' +
              snapshot.range.to +
              '.',
            'ok'
          );
        } else if (snapshot.status === 'unconfigured') {
          setStatusText(message, 'warn');
        } else {
          setStatusText(message, 'err');
          ctx.toast('err', 'Analytics fetch failed', message);
        }
        analyticsFetching = false;
        busy = false;
        renderActiveTab();
      } catch (err) {
        const message = sanitizeAnalyticsMessage(studioErrorMessage(err, 'Fetch analytics'), token ? [token] : []);
        if (host.isConnected) {
          analyticsSoftError = message;
          analyticsFetching = false;
          busy = false;
          renderAnalyticsSnapshotView();
          updateFetchEnabled();
          if (saveBtn.isConnected && !permIssue) saveBtn.disabled = false;
          setStatusText(message, 'err');
          ctx.toast('err', 'Analytics fetch failed', message);
        }
      } finally {
        analyticsFetching = false;
        busy = false;
        if (fetchBtn?.isConnected) updateFetchEnabled();
        if (saveBtn.isConnected && !permIssue) saveBtn.disabled = false;
      }
    }

    const fetchPanel = panel(
      'Fetch live analytics',
      [
        el(
          'div',
          { class: 'ad-studio-fields' },
          field('Date range', rangeSelect, 'Presets are resolved to inclusive UTC dates ending today.'),
          el('div', { class: 'ad-row ad-studio-row' }, rangeLabel),
          el('div', { class: 'full' }, tokenField.wrapper)
        ),
        el('div', { class: 'ad-studio-row' }, fetchBtn),
        endpointIssueHost,
        errorHost,
        snapshotHost,
      ],
      {
        subtitle:
          'Calls the provider API from your browser using the session token for a read-only snapshot. Custom endpoints require explicit confirmation showing the destination origin before the token is sent. Data stays in this module’s memory and is never committed.',
        testid: 'analytics-fetch-panel',
      }
    );

    wrap.append(settingsPanel, fetchPanel);
    updateAnalyticsFormUi();
    renderAnalyticsSnapshotView();
    return wrap;
  }

  /* --------------------------------------------------------- reports panel */

  function buildReportsPanel(): HTMLElement {
    const wrap = el('div', {
      class: 'ad-studio-stack',
      role: 'tabpanel',
      'aria-label': 'Reports and exports',
      'data-testid': 'insights-panel-reports',
    });
    const typeSelect = selectInput(
      [
        ['overview', 'Documentation overview'],
        ['health', 'Content health'],
        ['performance', 'Content performance'],
        ['deployment', 'Publishing & deployments'],
        ['activity', 'Activity log'],
      ],
      { value: reportType, testid: 'report-type', label: 'Report type' }
    );
    const generateBtn = button('Generate preview', () => void runGenerate(), {
      variant: 'primary',
      testid: 'report-generate',
      title: 'Build the selected report from the current snapshot and data',
    });
    const exportDefs: Array<{ format: ReportFormat; button: HTMLButtonElement }> = [
      { format: 'csv', button: button('Export CSV', () => void runExport('csv'), { testid: 'report-export-csv' }) },
      {
        format: 'excel',
        button: button('Export Excel XML', () => void runExport('excel'), {
          testid: 'report-export-excel',
          title: 'Excel 2003 SpreadsheetML XML workbook (not native XLSX)',
        }),
      },
      { format: 'html', button: button('Export HTML', () => void runExport('html'), { testid: 'report-export-html' }) },
      { format: 'pdf', button: button('Export PDF', () => void runExport('pdf'), { testid: 'report-export-pdf' }) },
    ];
    const previewHost = el('div', { 'data-testid': 'report-preview', 'aria-live': 'polite' });
    const exportResultHost = el('div', { 'data-testid': 'report-export-result', 'aria-live': 'polite' });
    const reportErrorHost = el('div', { 'data-testid': 'report-error' });

    function setReportControlsDisabled(disabled: boolean): void {
      generateBtn.disabled = disabled;
      for (const def of exportDefs) def.button.disabled = disabled;
    }

    function renderExportResult(): void {
      exportResultHost.replaceChildren();
      if (!lastExport) return;
      exportResultHost.append(
        panel(
          'Export complete · ' + lastExport.format,
          [
            el('p', {
              text:
                'Downloaded ' +
                lastExport.files.map((file) => file.name + ' (' + formatBytes(file.size) + ')').join(', ') +
                '.',
            }),
            el('p', {
              class: 'ad-studio-muted',
              text: 'Generated in the browser from in-memory report data; nothing was committed or uploaded.',
            }),
          ],
          { testid: 'report-export-summary' }
        )
      );
    }

    function buildReportPreview(report: ReportDocument): HTMLElement {
      const children: Array<Node | string | null> = [];
      const totalRows = report.tables.reduce((count, t) => count + t.rows.length, 0);
      children.push(
        el('p', {
          class: 'ad-studio-muted',
          text:
            'Generated ' +
            formatDate(report.generatedAt) +
            ' (' +
            report.generatedAt +
            ') · Scope: ' +
            scopeLabel() +
            ' · ' +
            report.tables.length +
            ' table(s), ' +
            totalRows +
            ' row(s) total · Preview shows up to 25 rows per table; exports include every row.',
        })
      );
      report.tables.forEach((reportTable, index) => {
        const limit = 25;
        const shown = reportTable.rows.slice(0, limit);
        children.push(
          el(
            'div',
            { class: 'ad-studio-stack' },
            el('h3', {
              class: 'ad-studio-panel-title',
              text: reportTable.title + ' (' + reportTable.rows.length + ' row' + (reportTable.rows.length === 1 ? '' : 's') + ')',
            }),
            table(
              reportTable.columns,
              shown.map((row) =>
                row.map((cell) => el('span', { text: cell === null || cell === undefined ? '—' : String(cell) }))
              ),
              {
                empty: 'This table has no rows for the selected scope and data.',
                testid: 'report-preview-table-' + (index + 1),
              }
            ),
            reportTable.rows.length > limit
              ? el('p', {
                  class: 'ad-studio-muted',
                  text:
                    'Preview truncated: showing ' +
                    limit +
                    ' of ' +
                    reportTable.rows.length +
                    ' row(s). The exported file contains all rows.',
                })
              : null
          )
        );
      });
      if (report.notes && report.notes.length) {
        children.push(
          el(
            'div',
            { class: 'ad-studio-stack', 'data-testid': 'report-preview-notes' },
            el('h3', { class: 'ad-studio-panel-title', text: 'Notes' }),
            ...report.notes.map((note) => el('p', { class: 'ad-studio-muted', text: note }))
          )
        );
      }
      return panel(report.title, children, {
        subtitle: report.subtitle || 'Generated ' + report.generatedAt,
        testid: 'report-preview-document',
      });
    }

    function renderPreviewHost(): void {
      previewHost.replaceChildren();
      if (currentReport && currentReportType === reportType) {
        previewHost.append(buildReportPreview(currentReport));
      } else {
        previewHost.append(
          emptyState(
            'No preview generated for this report type',
            'Choose a report type and select Generate preview. Export buttons build the selected report automatically when no matching preview exists.',
            [],
            'report-preview-empty'
          )
        );
      }
    }

    async function buildReportFor(type: ReportType): Promise<ReportDocument> {
      const generatedAt = new Date().toISOString();
      const stats = scopedStats();
      const scopeText =
        scope === 'project' && ctx.project
          ? 'Scope: project ' +
            ctx.project.name +
            ' (' +
            ctx.project.slug +
            '); ' +
            stats.length +
            ' page(s) under ' +
            projectDirectory(contentRoot, ctx.project.slug) +
            '/.'
          : 'Scope: all documentation (' + stats.length + ' page(s)).';
      const notes: string[] = [scopeText];
      let report: ReportDocument;

      if (type === 'overview') {
        const health = getHealth();
        if (!health) {
          throw new Error('Health checks could not be computed: ' + (healthCache.get(healthKey())?.error ?? 'unknown error'));
        }
        const draftCount = draftInfo.count;
        const openReviewCount = collab ? openReviewsInScope().length : null;
        const [commitRes, runsRes, buildRes, templatesRes, snippetsRes] = await Promise.all([
          settle('Read latest commit', () => ctx.client.listCommits({ limit: 1 })),
          settle('Read workflow runs', () => ctx.client.listWorkflowRuns({ perPage: 5, branch: ctx.config.branch })),
          settle('Read GitHub Pages build', () => ctx.client.getLatestPagesBuild()),
          settle('Read templates', () => readTemplates(ctx)),
          settle('Read snippets', () => readSnippets(ctx)),
        ]);
        if (!commitRes.ok) notes.push('Unavailable: latest commit details (' + commitRes.error + ').');
        if (!runsRes.ok) notes.push('Unavailable: workflow runs (' + runsRes.error + ').');
        if (!buildRes.ok) notes.push('Unavailable: GitHub Pages build (' + buildRes.error + ').');
        if (!templatesRes.ok) notes.push('Unavailable: templates count (' + templatesRes.error + ').');
        if (!snippetsRes.ok) notes.push('Unavailable: snippets count (' + snippetsRes.error + ').');
        if (!activity) notes.push('Unavailable: activity log (' + (activityRead.ok ? 'missing data' : activityRead.error) + ').');
        if (!collab) notes.push('Unavailable: collaboration reviews (' + (collabRead.ok ? 'missing data' : collabRead.error) + ').');
        const publishing = buildPublishingInput(ctx, snapshot, draftCount, openReviewCount, {
          commit: commitRes.ok ? commitRes.value[0] ?? null : null,
          run: runsRes.ok ? runsRes.value[0] ?? null : null,
          build: buildRes.ok ? buildRes.value : null,
        });
        const reviews = collab
          ? collab.reviews.map((review) => ({
              id: review.id,
              title: review.title,
              path: review.path,
              status: review.status,
              author: review.author,
              reviewers: review.reviewers,
              createdAt: review.createdAt,
              updatedAt: review.updatedAt,
            }))
          : undefined;
        const events = activity
          ? activity.events.map((event) => ({
              id: event.id,
              type: event.type,
              actor: event.actor,
              at: event.at,
              summary: event.summary,
              ...(event.targetPath ? { targetPath: event.targetPath } : {}),
              ...(event.commitSha ? { commitSha: event.commitSha } : {}),
            }))
          : undefined;
        report = buildOverviewReport({
          generatedAt,
          stats: {
            projects: scope === 'project' && ctx.project ? 1 : ctx.projects.length || distinctProjectCount(snapshot, contentRoot),
            pages: stats.length,
            words: sum(stats.map((s) => s.words)),
            headings: sum(stats.map((s) => s.headings)),
            assets: scopedImagePaths().length,
          },
          healthSummary: { errors: health.summary.errors, warnings: health.summary.warnings, recommendations: health.summary.info },
          publishing,
          ...(events ? { activity: events } : {}),
          ...(templatesRes.ok ? { templates: templatesRes.value.data.templates.length } : {}),
          ...(snippetsRes.ok ? { snippets: snippetsRes.value.data.snippets.length } : {}),
          ...(reviews ? { reviews } : {}),
        });
      } else if (type === 'health') {
        const health = getHealth();
        if (!health) {
          throw new Error('Health checks could not be computed: ' + (healthCache.get(healthKey())?.error ?? 'unknown error'));
        }
        report = buildHealthReport({
          generatedAt,
          healthResult: {
            issues: health.issues.map((issue) => ({
              severity: issue.severity,
              code: issue.code,
              message: issue.message,
              path: issue.path,
            })),
            summary: {
              errors: health.summary.errors,
              warnings: health.summary.warnings,
              recommendations: health.summary.info,
            },
          },
        });
        notes.push(
          'Consistency suggestions: ' +
            health.consistency.length +
            '; duplicate content groups: ' +
            health.duplicateContentGroups.length +
            '; repeated paragraph groups: ' +
            health.duplicateParagraphs.length +
            '. Detailed consistency findings are available in the Health & graph module.'
        );
      } else if (type === 'performance') {
        const perfRange = resolveDateRange(rangePreset);
        const savedAnalytics = settingsState?.data.analytics ?? null;
        const effectiveSnapshot =
          analyticsSnapshot ?? emptyAnalyticsSnapshot(savedAnalytics?.provider ?? '', savedAnalytics, perfRange, 'unconfigured');
        let rows: ContentPerformanceRow[] = [];
        let trafficNote: string;
        if (effectiveSnapshot.status === 'ok') {
          const health = getHealth();
          rows = buildContentPerformance(
            effectiveSnapshot,
            healthInputsFor(stats, health),
            stats.map((s) => ({ path: s.path, title: s.title, words: s.words })),
            { contentRoot, siteBase }
          );
          trafficNote =
            'Traffic rows join the live ' +
            providerLabel(effectiveSnapshot.provider) +
            ' snapshot fetched ' +
            effectiveSnapshot.fetchedAt +
            ' with page health checks for the current scope.';
        } else {
          trafficNote =
            'No live analytics snapshot was fetched in this session, so traffic data is unavailable and no pageviews or priority rows are fabricated. Documentation signals in scope: ' +
            stats.length +
            ' page(s), ' +
            sum(stats.map((s) => s.words)) +
            ' word(s), ' +
            sum(stats.map((s) => s.validationErrors)) +
            ' validation error(s), ' +
            sum(stats.map((s) => s.validationWarnings)) +
            ' warning(s), ' +
            stats.filter((s) => s.missingDescription).length +
            ' page(s) missing descriptions. Fetch analytics in the Analytics tab and regenerate to include traffic.';
        }
        report = buildContentPerformanceReport({
          generatedAt,
          rows,
          snapshot: effectiveSnapshot,
          ...(analyticsSnapshot ? {} : { range: perfRange }),
          notes: [trafficNote],
        });
      } else if (type === 'deployment') {
        const [deployRes, buildRes, runsRes, commitRes] = await Promise.all([
          settle('Read deployments', () => ctx.client.listDeployments({ perPage: 10 })),
          settle('Read GitHub Pages build', () => ctx.client.getLatestPagesBuild()),
          settle('Read workflow runs', () => ctx.client.listWorkflowRuns({ perPage: 10, branch: ctx.config.branch })),
          settle('Read latest commit', () => ctx.client.listCommits({ limit: 1 })),
        ]);
        if (!deployRes.ok) notes.push('Unavailable: deployments (' + deployRes.error + ').');
        if (!buildRes.ok) notes.push('Unavailable: GitHub Pages build (' + buildRes.error + ').');
        if (!runsRes.ok) notes.push('Unavailable: workflow runs (' + runsRes.error + ').');
        if (!commitRes.ok) notes.push('Unavailable: latest commit details (' + commitRes.error + ').');
        if (buildRes.ok && !buildRes.value) {
          notes.push(
            'No GitHub Pages build was returned (Pages may not be enabled for this repository, or the token lacks Pages read permission).'
          );
        }
        const deploymentInputs: DeploymentInfoInput[] | undefined = deployRes.ok
          ? deployRes.value.map((deployment) => ({
              id: deployment.id,
              environment: deployment.environment,
              ref: deployment.ref,
              sha: deployment.sha,
              creator: deployment.creator,
              state: deployment.latestState || deployment.statuses[0]?.state || '',
              description: deployment.latestDescription || deployment.description,
              createdAt: deployment.createdAt,
              updatedAt: deployment.updatedAt,
              url: deployment.environmentUrl,
            }))
          : undefined;
        const buildInputs: PagesBuildInput[] | undefined = buildRes.ok
          ? buildRes.value
            ? [
                {
                  status: buildRes.value.status,
                  commit: buildRes.value.commit,
                  createdAt: buildRes.value.createdAt,
                  updatedAt: buildRes.value.updatedAt,
                  duration: buildRes.value.duration,
                  url: buildRes.value.url,
                  errorMessage: buildRes.value.errorMessage,
                },
              ]
            : []
          : undefined;
        const runInputs: WorkflowRunInput[] | undefined = runsRes.ok
          ? runsRes.value.map((run) => ({
              id: run.id,
              name: run.name,
              event: run.event,
              branch: run.branch,
              status: run.status,
              conclusion: run.conclusion,
              headSha: run.headSha,
              htmlUrl: run.htmlUrl,
              createdAt: run.createdAt,
              updatedAt: run.updatedAt,
            }))
          : undefined;
        const publishing = buildPublishingInput(ctx, snapshot, draftInfo.count, collab ? openReviewsInScope().length : null, {
          commit: commitRes.ok ? commitRes.value[0] ?? null : null,
          run: runsRes.ok ? runsRes.value[0] ?? null : null,
          build: buildRes.ok ? buildRes.value : null,
        });
        notes.push(
          'Deployment, Pages build and workflow data were requested live from GitHub when this report was generated. Missing datasets are omitted and listed here rather than filled with placeholders.'
        );
        report = buildDeploymentReport({
          generatedAt,
          publishing,
          ...(deploymentInputs !== undefined ? { deployments: deploymentInputs } : {}),
          ...(buildInputs !== undefined ? { builds: buildInputs } : {}),
          ...(runInputs !== undefined ? { workflowRuns: runInputs } : {}),
        });
      } else {
        if (!activity) {
          throw new Error('Activity log could not be loaded' + (activityRead.ok ? '.' : ': ' + activityRead.error));
        }
        const events = activity.events.map((event) => ({
          id: event.id,
          type: event.type,
          actor: event.actor,
          at: event.at,
          summary: event.summary,
          ...(event.targetPath ? { targetPath: event.targetPath } : {}),
          ...(event.commitSha ? { commitSha: event.commitSha } : {}),
        }));
        report = buildActivityReport({ generatedAt, activity: events, limit: 100 });
        if (scope === 'project') {
          notes.push('The activity log is repository-wide and is not filtered by project scope.');
        }
      }
      report.notes = [...(report.notes ?? []), ...notes];
      return report;
    }

    async function runGenerate(): Promise<void> {
      if (busy) return;
      const type = normalizeReportType(typeSelect.value);
      reportType = type;
      busy = true;
      setReportControlsDisabled(true);
      reportErrorHost.replaceChildren();
      previewHost.replaceChildren(loadingState('Building ' + reportTypeLabel(type) + ' report…', 'report-loading', 'preview'));
      try {
        const report = await buildReportFor(type);
        if (!host.isConnected) return;
        currentReport = report;
        currentReportType = type;
        busy = false;
        setReportControlsDisabled(false);
        renderPreviewHost();
        setStatusText(
          'Generated ' + report.title + ' preview (' + report.tables.reduce((count, t) => count + t.rows.length, 0) + ' row(s)).',
          'ok'
        );
      } catch (err) {
        const message = studioErrorMessage(err, 'Generate report');
        if (host.isConnected) {
          busy = false;
          setReportControlsDisabled(false);
          reportErrorHost.replaceChildren(notice(message, 'err', 'report-generate-error'));
          previewHost.replaceChildren(emptyState('Report could not be generated', message, [], 'report-preview-empty'));
          setStatusText(message, 'err');
          ctx.toast('err', 'Report generation failed', message);
        }
      } finally {
        busy = false;
        if (generateBtn.isConnected) setReportControlsDisabled(false);
      }
    }

    async function runExport(format: ReportFormat): Promise<void> {
      if (busy) return;
      const type = normalizeReportType(typeSelect.value);
      reportType = type;
      busy = true;
      setReportControlsDisabled(true);
      reportErrorHost.replaceChildren();
      try {
        let report: ReportDocument;
        if (currentReport && currentReportType === type) {
          report = currentReport;
        } else {
          previewHost.replaceChildren(loadingState('Building ' + reportTypeLabel(type) + ' report for export…', 'report-loading', 'preview'));
          report = await buildReportFor(type);
          if (!host.isConnected) return;
          currentReport = report;
          currentReportType = type;
          renderPreviewHost();
        }
        const stamp =
          report.generatedAt.replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'report';
        const base = 'studio-' + slugify(report.title || 'report') + '-' + stamp;
        const files: Array<{ name: string; size: number }> = [];
        if (format === 'csv') {
          const content = reportToCsv(report);
          const name = base + '.csv';
          downloadText(name, content, 'text/csv;charset=utf-8');
          files.push({ name, size: new Blob([content]).size });
        } else if (format === 'excel') {
          const content = reportToExcelXml(report);
          const name = base + '.xls';
          downloadText(name, content, 'application/vnd.ms-excel');
          files.push({ name, size: new Blob([content]).size });
        } else if (format === 'html') {
          const content = reportToHtml(report);
          const name = base + '.html';
          downloadText(name, content, 'text/html;charset=utf-8');
          files.push({ name, size: new Blob([content]).size });
        } else {
          const bytes = reportToPdf(report);
          const buffer = new ArrayBuffer(bytes.byteLength);
          new Uint8Array(buffer).set(bytes);
          const name = base + '.pdf';
          downloadBlob(name, new Blob([buffer], { type: 'application/pdf' }));
          files.push({ name, size: bytes.byteLength });
        }
        if (!host.isConnected) return;
        lastExport = { format: formatLabel(format), files };
        busy = false;
        setReportControlsDisabled(false);
        renderExportResult();
        ctx.toast('ok', 'Report exported', files.map((file) => file.name).join(', ') + ' downloaded.');
        setStatusText(
          'Exported ' +
            report.title +
            ' as ' +
            formatLabel(format) +
            ' (' +
            files.map((file) => file.name + ', ' + formatBytes(file.size)).join(', ') +
            ').',
          'ok'
        );
      } catch (err) {
        const message = studioErrorMessage(err, 'Export report');
        if (host.isConnected) {
          busy = false;
          setReportControlsDisabled(false);
          exportResultHost.replaceChildren(notice(message, 'err', 'report-export-error'));
          ctx.toast('err', 'Report export failed', message);
          setStatusText(message, 'err');
        }
      } finally {
        busy = false;
        if (generateBtn.isConnected) setReportControlsDisabled(false);
      }
    }

    typeSelect.addEventListener('change', () => {
      reportType = normalizeReportType(typeSelect.value);
      if (currentReportType !== reportType) reportErrorHost.replaceChildren();
      renderPreviewHost();
    });

    const analyticsNote =
      analyticsSnapshot && analyticsSnapshot.status === 'ok'
        ? 'Analytics snapshot in session: ' +
          providerLabel(analyticsSnapshot.provider) +
          ', ' +
          analyticsSnapshot.range.from +
          ' to ' +
          analyticsSnapshot.range.to +
          ' (fetched ' +
          formatDate(analyticsSnapshot.fetchedAt) +
          '). Content performance reports include real traffic rows.'
        : 'No successful analytics snapshot is loaded in this session. Content performance reports will state that traffic data is unavailable and will not fabricate pageviews.';
    wrap.append(
      panel(
        'Report builder',
        [
          notice(
            'Reports are built from the current repository snapshot' +
              (activity ? ', CMS data' : '') +
              ' and (for content performance) the in-memory analytics snapshot. Scope: ' +
              scopeLabel() +
              ' (activity and deployment reports are repository-wide). Reports can contain repository content such as titles, paths, summaries and activity logs — handle exported files accordingly. Exports download in your browser only and are never committed.',
            'info',
            'report-privacy-note'
          ),
          el(
            'div',
            { class: 'ad-studio-fields' },
            field('Report type', typeSelect, 'Preview is limited to 25 rows per table; exports contain full tables.'),
            el('p', { class: 'ad-studio-muted', text: analyticsNote })
          ),
          el(
            'div',
            { class: 'ad-studio-toolbar' },
            generateBtn,
            ...exportDefs.map((def) => def.button)
          ),
          reportErrorHost,
          exportResultHost,
        ],
        {
          subtitle: 'Builds real reports with the pure reporting builders and exports them with the pure serializers. Deployment data is fetched from GitHub on demand.',
          testid: 'report-builder',
        }
      )
    );
    wrap.append(previewHost);
    if (lastExport) renderExportResult();
    renderPreviewHost();
    return wrap;
  }

  /* ------------------------------------------------------------- mount */

  ctx.registerCommands([
    {
      id: 'insights-overview',
      title: 'Insights: Open documentation statistics',
      category: 'Insights',
      keywords: ['insights', 'statistics', 'overview', 'performance', 'pages', 'words'],
      run: () => switchTab('overview'),
    },
    {
      id: 'insights-analytics',
      title: 'Insights: Analytics providers and live fetch',
      category: 'Insights',
      keywords: ['analytics', 'plausible', 'umami', 'ga4', 'traffic'],
      run: () => switchTab('analytics'),
    },
    {
      id: 'insights-reports',
      title: 'Insights: Build and export reports',
      category: 'Insights',
      keywords: ['report', 'export', 'csv', 'pdf', 'excel', 'excel xml', 'spreadsheetml', 'html'],
      run: () => switchTab('reports'),
    },
    {
      id: 'insights-refresh',
      title: 'Insights: Refresh',
      category: 'Insights',
      keywords: ['refresh', 'reload', 'insights'],
      run: () => {
        void ctx.refresh();
      },
    },
  ]);

  host.replaceChildren(
    el(
      'div',
      { class: 'ad-studio-stack' },
      moduleHeader(
        'Insights & reports',
        'Documentation statistics, live analytics and report exports for ' +
          ctx.config.repo +
          ' @ ' +
          ctx.config.branch +
          ' (snapshot ' +
          formatDate(snapshot.loadedAt) +
          ', head ' +
          shortSha(snapshot.headSha) +
          ').',
        [
          button('Refresh', () => void ctx.refresh(), {
            testid: 'insights-refresh',
            title: 'Reload insights from GitHub and reset the live analytics session',
          }),
        ]
      ),
      statusHost,
      tabsBar,
      bodyHost
    )
  );
  renderActiveTab();
}
