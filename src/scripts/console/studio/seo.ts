/*
 * Studio module: SEO & discoverability (Phase 10).
 *
 * Five views built from real repository and deployed-site data:
 * - Metadata editor: reads one page fresh from GitHub, edits Starlight
 *   compatible SEO fields (title, description and managed `head` entries),
 *   previews validation and commits with commitPrepared (pinned branch head
 *   and expected blob SHA) after ctx.confirm.
 * - SEO checks: deterministic inspectRepositorySeo() audit over the snapshot.
 * - Redirects: .docs-cms/redirects.json manager through CmsStore.updateJson,
 *   with static HTML preview, chain tester and honest static-hosting notes.
 * - Sitemap & robots: fetches the built sitemap-index.xml / sitemap-0.xml
 *   and robots.txt from the deployed site and compares against snapshot routes.
 * - Navigation: inspectNavigation() over snapshot frontmatter (sidebar.hidden,
 *   sidebar.order, index pages, duplicate routes) without fabricating built nav.
 *
 * All repository text reaches the DOM via textContent / text nodes, never
 * innerHTML. DOM work for async completions is skipped when host is disconnected.
 */
import type { StudioContext, StudioSnapshot } from './types.ts';
import {
  createStore,
  readRedirects,
  assertPermission,
  permissionIssue,
  studioErrorMessage,
  safeCall,
} from './data.ts';
import {
  el,
  button,
  pill,
  panel,
  moduleHeader,
  loadingState,
  errorState,
  emptyState,
  notice,
  field,
  textInput,
  textArea,
  selectInput,
  checkbox,
  table,
  codeBlock,
  shortSha,
  formatDate,
  downloadText,
  type Tone,
} from './ui.ts';
import type { JsonRead } from '../../../lib/cms/store.ts';
import { commitPrepared } from '../../../lib/cms/store.ts';
import {
  CMS_PATHS,
  type CmsPermission,
  type RedirectRule,
  type RedirectsData,
  type SeoFields,
  type SeoIssue,
  type SeoSeverity,
} from '../../../lib/cms/models.ts';
import {
  emptySeoFields,
  readSeo,
  applySeo,
  checkSeoUrl,
  validateSeoFields,
  canonicalMatchesExpected,
  inspectRepositorySeo,
} from '../../../lib/cms/seo.ts';
import {
  REDIRECTS_FALLBACK,
  validateRedirectsData,
  normalizeRedirectSource,
  normalizeRedirectDestination,
  validateRedirectRules,
  redirectOutputPath,
  redirectChain,
  renderRedirectHtml,
  inspectSitemap,
  parseSitemapUrls,
  inspectNavigation,
  type RedirectValidationOptions,
  type RedirectValidationError,
  type SitemapInspection,
  type NavigationInspection,
} from '../../../lib/cms/redirects.ts';
import { splitPage, joinPage, validateFrontmatterText } from '../../../lib/editor/frontmatter.ts';
import { parsePage, liveUrlForPage, pageDisplayPath } from '../../../lib/editor/page.ts';
import { pageRoute } from '../../../lib/editor/routes.ts';
import { validatePage } from '../../../lib/editor/validation.ts';
import { projectSlugFromContentPath } from '../../../lib/console/page-paths.ts';
import type { CommitResult } from '../../../lib/editor/github.ts';

/* ------------------------------------------------------------ local types */

type SeoTab = 'meta' | 'checks' | 'redirects' | 'sitemap' | 'navigation';

const TABS: ReadonlyArray<readonly [SeoTab, string]> = [
  ['meta', 'Metadata editor'],
  ['checks', 'SEO checks'],
  ['redirects', 'Redirects'],
  ['sitemap', 'Sitemap & robots'],
  ['navigation', 'Navigation'],
];

interface StatusBanner {
  kind: Tone;
  message: string;
  commitSha?: string;
  commitUrl?: string;
}

interface LoadedMeta {
  path: string;
  text: string;
  sha: string;
  frontmatter: string;
  body: string;
  eol: 'lf' | 'crlf';
  bom: boolean;
  fields: SeoFields;
  frontmatterError: string | null;
}

interface SitemapSourceResult {
  role: 'index' | 'child' | 'direct';
  url: string;
  ok: boolean;
  error?: string;
  xml?: string;
  urls: number;
}

interface RobotsResult {
  url: string;
  ok: boolean;
  text?: string;
  error?: string;
}

interface SitemapDone {
  fetchedAt: string;
  requested: string[];
  sources: SitemapSourceResult[];
  inspection: SitemapInspection;
  expected: string[];
  robots: RobotsResult | null;
  notes: string[];
}

type SitemapState =
  | { phase: 'idle' }
  | { phase: 'loading'; requested: string[] }
  | { phase: 'error'; message: string; requested: string[]; attempts: SitemapSourceResult[]; notes: string[] }
  | ({ phase: 'done' } & SitemapDone);

/* ------------------------------------------------------------ pure helpers */

const SEVERITY_ORDER: Record<SeoSeverity, number> = { error: 0, warning: 1, recommendation: 2 };
const SEVERITY_LABEL: Record<string, string> = {
  error: 'Error',
  warning: 'Warning',
  recommendation: 'Recommendation',
  info: 'Info',
};

const META_FIELD_LABELS: Record<keyof SeoFields, string> = {
  title: 'Title',
  description: 'Description',
  canonicalUrl: 'Canonical URL',
  ogTitle: 'Open Graph title',
  ogDescription: 'Open Graph description',
  ogImage: 'Open Graph image URL',
  robots: 'Robots',
  twitterCard: 'Twitter card',
  twitterTitle: 'Twitter title',
  twitterDescription: 'Twitter description',
  twitterImage: 'Twitter image URL',
};

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : null;
  } catch {
    return null;
  }
}

/** Origin of ctx.siteUrl, or '' when it is not an http(s) URL. */
function siteOrigin(siteUrl: unknown): string {
  const url = httpUrl(siteUrl);
  if (!url) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** Site base path without a trailing slash ('' for root). */
function normalizedBasePath(siteBase: unknown): string {
  const raw = typeof siteBase === 'string' ? siteBase.trim() : '';
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      const p = new URL(raw).pathname.replace(/\/+$/, '');
      return p === '/' ? '' : p;
    } catch {
      return '';
    }
  }
  let p = raw.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/+$/, '');
  return p === '/' ? '' : p;
}

/**
 * Absolute site base (origin + base path) without a trailing slash, used to
 * build expected live URLs. Falls back to the base path when ctx.siteUrl is
 * not configured. Avoids duplicating the base when ctx.siteUrl already ends
 * with it.
 */
function absoluteSiteBase(ctx: StudioContext): string {
  const rawBase = typeof ctx.config.siteBase === 'string' ? ctx.config.siteBase.trim() : '';
  if (/^https?:\/\//i.test(rawBase)) {
    const parsed = httpUrl(rawBase);
    if (parsed) {
      try {
        const url = new URL(parsed);
        const path = url.pathname.replace(/\/+$/, '');
        return url.origin + (path === '/' ? '' : path);
      } catch {
        return '';
      }
    }
  }
  const origin = siteOrigin(ctx.siteUrl);
  const basePath = normalizedBasePath(rawBase);
  if (!origin) return basePath;
  const site = httpUrl(ctx.siteUrl);
  if (site) {
    try {
      const sitePath = new URL(site).pathname.replace(/\/+$/, '');
      if (basePath && sitePath && (sitePath === basePath || sitePath.endsWith(basePath))) {
        return origin + sitePath;
      }
    } catch {
      /* fall through to configured base path */
    }
  }
  return origin + basePath;
}

/** Built site root URL with trailing slash, or null when no http(s) URL is configured. */
function builtSiteRoot(ctx: StudioContext): string | null {
  const base = absoluteSiteBase(ctx);
  if (!/^https?:\/\//i.test(base)) return null;
  return base.replace(/\/+$/, '') + '/';
}

function expectedUrlForPage(ctx: StudioContext, path: string): string {
  const prefix = ctx.config.contentRoot.replace(/\/+$/, '') + '/';
  if (!path.startsWith(prefix)) return '';
  const base = absoluteSiteBase(ctx);
  return liveUrlForPage(path, ctx.config.contentRoot, base);
}

function severityTone(severity: string): Tone {
  if (severity === 'error') return 'err';
  if (severity === 'warning') return 'warn';
  if (severity === 'recommendation' || severity === 'info') return 'info';
  return 'neutral';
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

function seoFixHint(code: string): string {
  switch (code) {
    case 'missing-title':
      return 'Add a non-empty title in the metadata editor (frontmatter `title`).';
    case 'title-length':
      return 'Shorten the title to 60 characters or fewer for cleaner search snippets (display advice, not a ranking rule).';
    case 'missing-description':
      return 'Write a 50–160 character meta description (frontmatter `description`).';
    case 'description-length':
      return 'Adjust the description to roughly 50–160 characters (general recommendation).';
    case 'invalid-canonical-url':
      return 'Use an http(s) URL or a site path for the canonical link, or clear it.';
    case 'canonical-mismatch':
      return 'Point the canonical at this page’s expected live URL, or clear it.';
    case 'missing-og-title':
      return 'Add an Open Graph title (managed `og:title` head entry).';
    case 'missing-og-description':
      return 'Add an Open Graph description (managed `og:description` head entry).';
    case 'missing-og-image':
      return 'Add an Open Graph image URL (managed `og:image` head entry).';
    case 'invalid-og-image-url':
    case 'invalid-twitter-image-url':
      return 'Use an http(s) URL or a safe site path for the image, or clear it.';
    case 'relative-og-image':
    case 'relative-twitter-image':
      return 'Prefer an absolute http(s) image URL; social sites fetch images without page context.';
    case 'missing-twitter-card':
      return 'Set a Twitter card value such as `summary` or `summary_large_image`.';
    case 'noindex':
      return 'robots contains noindex, so this page asks search engines not to index it. Remove noindex if that is unintended.';
    case 'duplicate-title':
      return 'Make titles unique so bookmarks and search results stay distinguishable.';
    case 'duplicate-description':
      return 'Write a unique meta description for each page.';
    case 'invalid-frontmatter':
      return 'Fix the YAML frontmatter in the editor; SEO fields cannot be read until it parses.';
    case 'missing-social-image':
      return 'Point the social image at an existing image or upload it to the site assets.';
    default:
      return 'Open the page metadata editor and review its frontmatter.';
  }
}

interface MetaIssueResult {
  issues: SeoIssue[];
  canonical: { state: 'none' | 'invalid' | 'match' | 'mismatch' | 'safe'; message: string };
}

/** validateSeoFields + explicit checkSeoUrl safety pass + canonical comparison status. */
function collectMetaIssues(fields: SeoFields, path: string, expectedUrl: string): MetaIssueResult {
  const issues = validateSeoFields(fields, expectedUrl ? { path, expectedUrl } : { path });
  const seen = new Set(issues.map((issue) => issue.code));
  const addUrlIssue = (value: string, kind: 'canonical' | 'image', label: string, code: string): void => {
    const check = checkSeoUrl(value, kind);
    if (!check.ok && !seen.has(code)) {
      issues.push({ severity: 'error', code, message: label + ' is not allowed: ' + check.reason, path });
      seen.add(code);
    }
  };
  addUrlIssue(fields.canonicalUrl, 'canonical', 'Canonical URL', 'invalid-canonical-url');
  addUrlIssue(fields.ogImage, 'image', 'Open Graph image URL', 'invalid-og-image-url');
  addUrlIssue(fields.twitterImage, 'image', 'Twitter image URL', 'invalid-twitter-image-url');
  issues.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

  const canonical = (fields.canonicalUrl ?? '').trim();
  let status: MetaIssueResult['canonical'];
  if (!canonical) {
    status = {
      state: 'none',
      message: expectedUrl ? 'No canonical URL set. Expected live URL: ' + expectedUrl : 'No canonical URL set.',
    };
  } else {
    const check = checkSeoUrl(canonical, 'canonical');
    if (!check.ok) status = { state: 'invalid', message: 'Canonical URL is not allowed: ' + check.reason };
    else if (!expectedUrl) status = { state: 'safe', message: 'Canonical URL is allowed; no expected live URL is available to compare it with.' };
    else if (canonicalMatchesExpected(canonical, expectedUrl)) status = { state: 'match', message: 'Canonical matches the expected live URL: ' + expectedUrl };
    else status = { state: 'mismatch', message: 'Canonical differs from the expected live URL: ' + expectedUrl };
  }
  return { issues, canonical: status };
}

function redirectErrorKey(error: RedirectValidationError): string {
  return error.index + '|' + error.code + '|' + (error.field ?? '') + '|' + (error.redirectId ?? '');
}

function safeRedirectOutputPath(source: string, siteBase: string): string {
  const normalized = normalizeRedirectSource(source, siteBase);
  if (!normalized.ok) return '';
  try {
    const value = redirectOutputPath(normalized.value);
    return 'dist/' + value;
  } catch {
    return '';
  }
}

function redirectIdFromSource(source: string, existingIds: ReadonlySet<string>, siteBase: string): string {
  const normalized = normalizeRedirectSource(source, siteBase);
  let slug = (normalized.ok ? normalized.value : source)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  if (!slug) slug = 'rule';
  const base = 'redirect-' + slug;
  if (!existingIds.has(base)) return base;
  for (let counter = 2; counter < 10000; counter += 1) {
    const candidate = base.slice(0, 40) + '-' + counter;
    if (!existingIds.has(candidate)) return candidate;
  }
  return 'redirect-' + Date.now().toString(36);
}

function looksLikeHtml(text: string): boolean {
  return /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(text);
}

async function fetchTextResource(
  url: string,
  timeoutMs = 9000
): Promise<{ ok: true; text: string } | { ok: false; error: string; status?: number }> {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer: ReturnType<typeof setTimeout> | null = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller ? controller.signal : undefined,
      cache: 'no-store',
      redirect: 'follow',
      headers: { Accept: 'application/xml, text/xml, text/plain;q=0.9, */*;q=0.5' },
    });
    if (!response.ok) {
      return { ok: false, error: 'HTTP ' + response.status + (response.statusText ? ' ' + response.statusText : ''), status: response.status };
    }
    const text = await response.text();
    return { ok: true, text };
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'AbortError') return { ok: false, error: 'Request timed out after ' + Math.round(timeoutMs / 1000) + ' seconds.' };
    const message = errorText(err);
    return { ok: false, error: message || 'Network request failed (CORS, offline or host unavailable).' };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------- render */

export async function render(host: HTMLElement, ctx: StudioContext): Promise<void> {
  host.replaceChildren(loadingState('Loading SEO & discoverability…', 'seo-loading'));

  const [snapshotSettled, redirectsSettled] = await Promise.allSettled([ctx.getSnapshot(), readRedirects(ctx)]);
  if (snapshotSettled.status === 'rejected') {
    host.replaceChildren(
      errorState(studioErrorMessage(snapshotSettled.reason, 'SEO & discoverability'), () => void render(host, ctx), 'seo-error')
    );
    return;
  }

  let snapshot: StudioSnapshot = snapshotSettled.value;
  let redirectsRead: JsonRead<RedirectsData> | null = redirectsSettled.status === 'fulfilled' ? redirectsSettled.value : null;
  let redirectsLoadError: string | null =
    redirectsSettled.status === 'rejected' ? studioErrorMessage(redirectsSettled.reason, 'Redirects') : null;
  let redirectsLoading = false;
  let redirectsToken = 0;

  /* ----------------------------------------------------------- local state */
  let activeTab: SeoTab = 'meta';
  let busy = false;

  let metaPath: string | null = null;
  let metaLoaded: LoadedMeta | null = null;
  let metaError: string | null = null;
  let metaLoading = false;
  let metaAttemptPath: string | null = null;
  let metaToken = 0;
  let metaStatus: StatusBanner | null = null;
  let metaEditorHost: HTMLElement | null = null;
  let metaStatusHost: HTMLElement | null = null;
  let metaFormApi: { path: string; sync: (fields: SeoFields) => void } | null = null;

  let redirectForm: { mode: 'create' } | { mode: 'edit'; id: string } | null = null;
  let redirectStatus: StatusBanner | null = null;
  let redirectPreviewId: string | null = null;
  let redirectChainQuery = '';
  let redirectChainMessage: { tone: Tone; lines: string[] } | null = null;

  let sitemapState: SitemapState = { phase: 'idle' };
  let sitemapToken = 0;

  let navProject = '';

  /* ------------------------------------------------------------- page scope */
  function contentPagePaths(): string[] {
    const prefix = ctx.config.contentRoot.replace(/\/+$/, '') + '/';
    return snapshot.pages.filter((page) => page.path.startsWith(prefix)).map((page) => page.path);
  }

  function metaBasePaths(): string[] {
    const all = contentPagePaths();
    if (ctx.project?.slug) {
      return all.filter((path) => projectSlugFromContentPath(path, ctx.config.contentRoot) === ctx.project!.slug);
    }
    return all;
  }

  function metaSelectorPaths(): string[] {
    const list = metaBasePaths();
    if (metaPath && snapshot.pages.some((page) => page.path === metaPath) && !list.includes(metaPath)) {
      list.unshift(metaPath);
    }
    return list;
  }

  function pickInitialMetaPath(): string | null {
    const base = metaBasePaths();
    if (ctx.focusPath && snapshot.pages.some((page) => page.path === ctx.focusPath)) return ctx.focusPath;
    if (base.length) return base[0];
    if (ctx.project?.slug) return null;
    return snapshot.pages[0]?.path ?? null;
  }

  metaPath = pickInitialMetaPath();

  /* --------------------------------------------------------------- shell DOM */
  const root = el('div', { class: 'ad-studio-stack', 'data-testid': 'studio-seo' });
  root.append(
    moduleHeader(
      'SEO & discoverability',
      'Page metadata editor, deterministic SEO audit, redirect manager, built-sitemap inspection and navigation checks.'
    )
  );
  const alertHost = el('div', { 'data-testid': 'seo-alert', role: 'status', 'aria-live': 'polite' });
  const tabsBar = el('div', { class: 'ad-studio-tabs', role: 'tablist', 'aria-label': 'SEO sections' });
  const tabButtons = {} as Record<SeoTab, HTMLButtonElement>;
  for (const [id, label] of TABS) {
    const tabButton = el('button', {
      type: 'button',
      class: 'ad-studio-tab',
      role: 'tab',
      'aria-selected': 'false',
      'data-testid': 'seo-tab-' + id,
      text: label,
    });
    tabButton.addEventListener('click', () => switchTab(id));
    tabButtons[id] = tabButton;
    tabsBar.append(tabButton);
  }
  const bodyHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'seo-body' });
  root.append(alertHost, tabsBar, bodyHost);

  /* ----------------------------------------------------------- shared helpers */
  function setStatusKind(kind: Tone): 'idle' | 'ok' | 'warn' | 'err' {
    if (kind === 'err') return 'err';
    if (kind === 'warn') return 'warn';
    if (kind === 'ok') return 'ok';
    return 'idle';
  }

  function showTopNotice(message: string, kind: Tone): void {
    if (!alertHost.isConnected) return;
    alertHost.replaceChildren(notice(message, kind, 'seo-alert-message'));
    if (host.isConnected) ctx.setStatus(setStatusKind(kind), message);
  }

  function clearTopNotice(): void {
    alertHost.replaceChildren();
  }

  async function run(btn: HTMLButtonElement | null, scope: string, fn: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    const wasDisabled = btn?.disabled ?? false;
    if (btn) btn.disabled = true;
    if (host.isConnected) clearTopNotice();
    try {
      await fn();
    } catch (err) {
      const message = studioErrorMessage(err, scope);
      if (host.isConnected) {
        showTopNotice(message, 'err');
        ctx.toast('err', scope + ' failed', message);
      }
    } finally {
      busy = false;
      if (btn && btn.isConnected && !wasDisabled) btn.disabled = false;
    }
  }

  function permissionTitle(permission: CmsPermission): string | undefined {
    return ctx.can(permission) ? undefined : permissionIssue(ctx, permission) ?? undefined;
  }

  function commitAnchor(commitSha: string | undefined, commitUrl: string | undefined): HTMLElement | null {
    const url = httpUrl(commitUrl);
    if (!url) return null;
    return el('a', {
      class: 'ad-btn ghost small',
      href: url,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'View commit ' + shortSha(commitSha ?? ''),
      'data-testid': 'seo-commit-link',
    });
  }

  function statusNodes(status: StatusBanner | null, messageTestid: string): HTMLElement[] {
    if (!status) return [];
    const nodes: HTMLElement[] = [notice(status.message, status.kind, messageTestid)];
    const link = commitAnchor(status.commitSha, status.commitUrl);
    if (link) nodes.push(link);
    return nodes;
  }

  function redirectOptions(): RedirectValidationOptions {
    const prefix = ctx.config.contentRoot.replace(/\/+$/, '') + '/';
    const existingRoutes = snapshot.pages
      .filter((page) => page.path.startsWith(prefix))
      .map((page) => pageRoute(page.path, ctx.config.contentRoot));
    return { siteBase: ctx.config.siteBase, existingRoutes };
  }

  function metaSelectorReset(next: string): void {
    metaToken += 1;
    metaPath = next || null;
    if (metaLoaded && metaLoaded.path !== metaPath) metaLoaded = null;
    metaError = null;
    metaLoading = false;
    metaAttemptPath = null;
    metaStatus = null;
    metaFormApi = null;
  }

  function openMetaForPath(path: string): void {
    if (!snapshot.pages.some((page) => page.path === path)) {
      showTopNotice('That page is not in the current snapshot: ' + path, 'warn');
      return;
    }
    metaSelectorReset(path);
    activeTab = 'meta';
    clearTopNotice();
    renderActiveTab();
  }

  function switchTab(tab: SeoTab): void {
    activeTab = tab;
    clearTopNotice();
    renderActiveTab();
  }

  async function refreshSnapshot(btn: HTMLButtonElement | null): Promise<void> {
    if (btn) btn.disabled = true;
    const res = await safeCall(ctx.getSnapshot(true), 'Refresh snapshot');
    if (!host.isConnected) return;
    if (btn && btn.isConnected) btn.disabled = false;
    if (!res.ok) {
      showTopNotice(res.error, 'err');
      ctx.toast('err', 'Refresh failed', res.error);
      return;
    }
    snapshot = res.value;
    renderActiveTab();
    ctx.setStatus('ok', 'Reloaded repository snapshot (' + snapshot.pages.length + ' pages).');
  }

  /* ============================================================ metadata tab */

  function renderMetaStatus(): void {
    if (!metaStatusHost) return;
    metaStatusHost.replaceChildren(...statusNodes(metaStatus, 'seo-meta-status-message'));
  }

  function setMetaStatus(status: StatusBanner | null): void {
    metaStatus = status;
    renderMetaStatus();
  }

  async function loadMetaPage(path: string, force: boolean): Promise<void> {
    if (metaLoading && !force) return;
    const token = ++metaToken;
    metaLoading = true;
    metaError = null;
    metaAttemptPath = path;
    metaLoaded = null;
    metaFormApi = null;
    if (host.isConnected && activeTab === 'meta' && metaEditorHost?.isConnected) {
      metaEditorHost.replaceChildren(
        loadingState('Reading ' + pageDisplayPath(path, ctx.config.contentRoot) + ' from GitHub…', 'seo-meta-loading', 'form')
      );
      renderMetaStatus();
    }
    const res = await safeCall(ctx.client.readText(path), 'Read page');
    if (token !== metaToken) return;
    metaLoading = false;
    if (!res.ok) {
      metaError = res.error;
    } else if (!res.value) {
      metaError = 'Page not found on GitHub: ' + path + '. It may have been moved or deleted.';
    } else {
      const parts = splitPage(res.value.text);
      metaLoaded = {
        path,
        text: res.value.text,
        sha: res.value.sha,
        frontmatter: parts.frontmatter,
        body: parts.body,
        eol: parts.eol,
        bom: parts.bom,
        fields: readSeo(parts.frontmatter),
        frontmatterError: validateFrontmatterText(parts.frontmatter),
      };
    }
    if (!host.isConnected) return;
    if (activeTab === 'meta' && metaEditorHost?.isConnected) {
      renderMetaEditor();
      renderMetaStatus();
    }
  }

  function buildMetaForm(loaded: LoadedMeta): HTMLElement {
    const path = loaded.path;
    const expectedUrl = expectedUrlForPage(ctx, path);
    const f = loaded.fields;

    const titleInput = textInput({ value: f.title, placeholder: 'Page title shown in search and social previews', testid: 'seo-meta-title', label: 'Title', required: true });
    titleInput.maxLength = 120;
    const descriptionInput = textArea({ value: f.description, placeholder: 'Short summary for search results and social previews', testid: 'seo-meta-description', label: 'Description', rows: 3 });
    descriptionInput.maxLength = 320;
    const canonicalInput = textInput({ value: f.canonicalUrl, placeholder: expectedUrl || 'https://example.com/page/ or /page/', testid: 'seo-meta-canonical', label: 'Canonical URL' });
    canonicalInput.maxLength = 2048;
    const ogTitleInput = textInput({ value: f.ogTitle, placeholder: 'Open Graph title (og:title)', testid: 'seo-meta-og-title', label: 'Open Graph title' });
    ogTitleInput.maxLength = 120;
    const ogDescriptionInput = textArea({ value: f.ogDescription, placeholder: 'Open Graph description (og:description)', testid: 'seo-meta-og-description', label: 'Open Graph description', rows: 2 });
    ogDescriptionInput.maxLength = 320;
    const ogImageInput = textInput({ value: f.ogImage, placeholder: 'https://example.com/images/og.png', testid: 'seo-meta-og-image', label: 'Open Graph image URL' });
    ogImageInput.maxLength = 2048;
    const robotsInput = textInput({ value: f.robots, placeholder: 'index,follow', testid: 'seo-meta-robots', label: 'Robots' });
    robotsInput.maxLength = 200;
    const noindexBox = checkbox('Ask search engines not to index this page (robots noindex)', /\bnoindex\b/i.test(f.robots), 'seo-meta-noindex');
    const twitterCardInput = textInput({ value: f.twitterCard, placeholder: 'summary_large_image', testid: 'seo-meta-twitter-card', label: 'Twitter card' });
    twitterCardInput.maxLength = 80;
    const twitterTitleInput = textInput({ value: f.twitterTitle, placeholder: 'Twitter title (twitter:title)', testid: 'seo-meta-twitter-title', label: 'Twitter title' });
    twitterTitleInput.maxLength = 120;
    const twitterDescriptionInput = textArea({ value: f.twitterDescription, placeholder: 'Twitter description (twitter:description)', testid: 'seo-meta-twitter-description', label: 'Twitter description', rows: 2 });
    twitterDescriptionInput.maxLength = 320;
    const twitterImageInput = textInput({ value: f.twitterImage, placeholder: 'https://example.com/images/twitter.png', testid: 'seo-meta-twitter-image', label: 'Twitter image URL' });
    twitterImageInput.maxLength = 2048;

    const readFields = (): SeoFields => ({
      title: titleInput.value,
      description: descriptionInput.value,
      canonicalUrl: canonicalInput.value,
      ogTitle: ogTitleInput.value,
      ogDescription: ogDescriptionInput.value,
      ogImage: ogImageInput.value,
      robots: robotsInput.value,
      twitterCard: twitterCardInput.value,
      twitterTitle: twitterTitleInput.value,
      twitterDescription: twitterDescriptionInput.value,
      twitterImage: twitterImageInput.value,
    });

    const issuesHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'seo-meta-issues', role: 'status', 'aria-live': 'polite' });

    function updatePreview(): void {
      const fields = readFields();
      const result = collectMetaIssues(fields, path, expectedUrl);
      issuesHost.replaceChildren();
      if (!result.issues.length) {
        issuesHost.append(notice('No SEO issues detected for these fields.', 'ok', 'seo-meta-issues-ok'));
      } else {
        for (const issue of result.issues) {
          issuesHost.append(
            el(
              'div',
              {
                class: 'ad-studio-list-item',
                'data-testid': 'seo-meta-issue',
                'data-severity': issue.severity,
                'data-code': issue.code,
              },
              pill(SEVERITY_LABEL[issue.severity] ?? issue.severity, severityTone(issue.severity), 'seo-meta-issue-severity'),
              el(
                'div',
                { class: 'ad-studio-list-main' },
                el('span', { class: 'ad-studio-list-meta' }, el('span', { text: issue.code })),
                el('p', { class: 'ad-studio-muted', text: issue.message })
              )
            )
          );
        }
      }
      const canonicalTone: Tone =
        result.canonical.state === 'match'
          ? 'ok'
          : result.canonical.state === 'mismatch'
            ? 'warn'
            : result.canonical.state === 'invalid'
              ? 'err'
              : 'neutral';
      issuesHost.append(
        el(
          'div',
          { class: 'ad-studio-row', 'data-testid': 'seo-meta-canonical-status', 'data-state': result.canonical.state },
          pill('Canonical', canonicalTone),
          el('span', { class: 'ad-studio-muted', text: result.canonical.message })
        )
      );
    }

    function syncRobotsFromCheckbox(): void {
      const tokens = robotsInput.value
        .split(',')
        .map((token) => token.trim())
        .filter(Boolean);
      const withoutNoindex = tokens.filter((token) => !/^noindex$/i.test(token));
      if (noindexBox.input.checked) withoutNoindex.push('noindex');
      robotsInput.value = withoutNoindex.join(', ');
    }

    const syncFromFields = (fields: SeoFields): void => {
      titleInput.value = fields.title;
      descriptionInput.value = fields.description;
      canonicalInput.value = fields.canonicalUrl;
      ogTitleInput.value = fields.ogTitle;
      ogDescriptionInput.value = fields.ogDescription;
      ogImageInput.value = fields.ogImage;
      robotsInput.value = fields.robots;
      noindexBox.input.checked = /\bnoindex\b/i.test(fields.robots);
      twitterCardInput.value = fields.twitterCard;
      twitterTitleInput.value = fields.twitterTitle;
      twitterDescriptionInput.value = fields.twitterDescription;
      twitterImageInput.value = fields.twitterImage;
      updatePreview();
    };
    metaFormApi = { path, sync: syncFromFields };

    const controls: Array<HTMLInputElement | HTMLTextAreaElement> = [
      titleInput,
      descriptionInput,
      canonicalInput,
      ogTitleInput,
      ogDescriptionInput,
      ogImageInput,
      robotsInput,
      twitterCardInput,
      twitterTitleInput,
      twitterDescriptionInput,
      twitterImageInput,
    ];
    for (const control of controls) {
      control.addEventListener('input', () => {
        if (control === robotsInput) noindexBox.input.checked = /\bnoindex\b/i.test(robotsInput.value);
        updatePreview();
      });
      control.addEventListener('change', updatePreview);
    }
    noindexBox.input.addEventListener('change', () => {
      syncRobotsFromCheckbox();
      updatePreview();
    });

    const saveButton = button(
      'Save SEO metadata',
      () => {
        void run(saveButton, 'Save SEO metadata', async () => {
          assertPermission(ctx, 'edit');
          const targetPath = metaPath;
          if (!targetPath || targetPath !== loaded.path) {
            throw new Error('The selected page changed. Re-select the page and try again.');
          }
          if (loaded.frontmatterError) {
            throw new Error(loaded.frontmatterError + ' Fix the frontmatter in the editor before saving SEO metadata.');
          }
          const draftFields = readFields();
          const preview = collectMetaIssues(draftFields, targetPath, expectedUrl);
          const errors = preview.issues.filter((issue) => issue.severity === 'error');
          if (errors.length) throw new Error(errors.map((issue) => issue.message).join(' '));

          // Pin the branch head first, then read the page at that exact commit.
          const head = await ctx.client.resolveHead();
          const fresh = await ctx.client.readTextAt(targetPath, head);
          if (!fresh) throw new Error('The page no longer exists on GitHub at ' + targetPath + '. Nothing was written.');
          const parts = splitPage(fresh.text);
          const yamlError = validateFrontmatterText(parts.frontmatter);
          if (yamlError) throw new Error(yamlError + ' Fix the frontmatter in the editor before saving SEO metadata.');
          const beforeFields = readSeo(parts.frontmatter);
          let nextFrontmatter: string;
          try {
            nextFrontmatter = applySeo(parts.frontmatter, draftFields);
          } catch (err) {
            throw new Error(errorText(err));
          }
          if (nextFrontmatter === parts.frontmatter) {
            if (host.isConnected) {
              setMetaStatus({
                kind: 'warn',
                message: 'No SEO metadata changes to save for ' + pageDisplayPath(targetPath, ctx.config.contentRoot) + '.',
              });
            }
            return;
          }
          const nextSource = joinPage(nextFrontmatter, parts.body, { eol: parts.eol, bom: parts.bom });
          let blocking: string[];
          try {
            const parsed = parsePage(nextSource);
            blocking = validatePage(parsed.document, parsed.meta)
              .filter((issue) => issue.level === 'error')
              .map((issue) => issue.message);
          } catch (err) {
            blocking = ['The updated page could not be parsed: ' + errorText(err)];
          }
          if (blocking.length) throw new Error('Save blocked by page validation: ' + blocking.join(' '));

          const afterFields = readSeo(nextFrontmatter);
          const changedKeys = (Object.keys(afterFields) as Array<keyof SeoFields>).filter(
            (key) => beforeFields[key] !== afterFields[key]
          );
          const summarizeValue = (value: string): string => {
            const trimmed = value.trim();
            if (!trimmed) return '(empty)';
            return '“' + (trimmed.length > 80 ? trimmed.slice(0, 77) + '…' : trimmed) + '”';
          };
          const changeLines = changedKeys.map(
            (key) => META_FIELD_LABELS[key] + ': ' + summarizeValue(beforeFields[key]) + ' → ' + summarizeValue(afterFields[key])
          );
          if (!changeLines.length) {
            changeLines.push('Normalized managed Starlight head entries (removed duplicate managed SEO tags; field values unchanged).');
          }
          const detail =
            'Page: ' +
            targetPath +
            '\nExpected live URL: ' +
            (expectedUrl || 'not derived') +
            '\nChanged fields:\n- ' +
            changeLines.join('\n- ') +
            '\n\nThe commit is pinned to branch head ' +
            shortSha(head) +
            ' and file SHA ' +
            shortSha(fresh.sha) +
            '. Title/description and managed Starlight head entries are updated; unknown frontmatter keys, comments, unmanaged head entries, MDX/imports and the body are preserved. It fails if the page or branch changed on GitHub.';
          if (!host.isConnected) return;
          const confirmed = await ctx.confirm({
            title: 'Save SEO metadata?',
            message: 'Update SEO metadata for ' + pageDisplayPath(targetPath, ctx.config.contentRoot) + '?',
            detail,
            confirmLabel: 'Save metadata',
          });
          if (!confirmed) return;
          if (!host.isConnected) return;

          const result = await commitPrepared(ctx.client, {
            message: 'docs: update SEO metadata for ' + targetPath,
            files: [{ path: targetPath, content: nextSource }],
            expectedShas: { [targetPath]: fresh.sha },
            expectedHeadSha: head,
          });
          await ctx.logActivity({
            type: 'document.edited',
            summary: 'Updated SEO metadata for ' + pageDisplayPath(targetPath, ctx.config.contentRoot),
            targetPath,
            commitSha: result.commitSha,
            metadata: {
              fields: changedKeys.length ? changedKeys.join(',') : 'normalized-head',
              project: projectSlugFromContentPath(targetPath, ctx.config.contentRoot) || 'site',
            },
          });
          metaLoaded = {
            ...loaded,
            text: nextSource,
            sha: fresh.sha,
            fields: afterFields,
            frontmatter: nextFrontmatter,
            body: parts.body,
            eol: parts.eol,
            bom: parts.bom,
            frontmatterError: null,
          };
          metaStatus = {
            kind: 'ok',
            message:
              'Saved SEO metadata for ' +
              pageDisplayPath(targetPath, ctx.config.contentRoot) +
              ' (commit ' +
              shortSha(result.commitSha) +
              '). The live page updates after the next GitHub Pages rebuild.',
            commitSha: result.commitSha,
            commitUrl: result.commitUrl,
          };
          ctx.toast(
            'ok',
            'SEO metadata saved',
            'Committed SEO metadata for ' + pageDisplayPath(targetPath, ctx.config.contentRoot) + '.',
            result.commitUrl
          );
          ctx.setStatus(
            'ok',
            'Saved SEO metadata for ' + pageDisplayPath(targetPath, ctx.config.contentRoot) + '.',
            result.commitUrl
          );
          if (host.isConnected) {
            if (metaPath === targetPath && metaFormApi && metaFormApi.path === targetPath) metaFormApi.sync(afterFields);
            renderMetaStatus();
          }
          await ctx.repositoryChanged();
          const refreshed = await safeCall(ctx.getSnapshot(), 'Refresh snapshot');
          if (refreshed.ok) snapshot = refreshed.value;
        });
      },
      {
        variant: 'primary',
        testid: 'seo-meta-save',
        disabled: !ctx.can('edit') || Boolean(loaded.frontmatterError),
        title: loaded.frontmatterError ?? permissionTitle('edit'),
      }
    );

    const openEditorButton = button('Open in editor', () => void ctx.openPage(path), { testid: 'seo-meta-open-editor' });

    const expectedLine = el('p', { class: 'ad-studio-muted', 'data-testid': 'seo-meta-expected-url' });
    expectedLine.textContent = expectedUrl
      ? 'Expected live URL: ' + expectedUrl
      : 'Expected live URL could not be derived (page is outside the configured content root or site URL is not configured).';

    const useCanonicalButton = button(
      'Use expected URL',
      () => {
        canonicalInput.value = expectedUrl;
        updatePreview();
      },
      { testid: 'seo-meta-use-canonical', disabled: !expectedUrl, title: expectedUrl ? 'Fill the canonical URL with the expected live URL' : 'No expected URL available' }
    );

    const grid = el(
      'div',
      { class: 'ad-studio-fields' },
      el('div', { class: 'full' }, field('Title', titleInput, 'Required. Stored in frontmatter `title`; aim for 60 characters or fewer (max 120).')),
      el('div', { class: 'full' }, field('Description', descriptionInput, 'Stored in frontmatter `description`; 50–160 characters stays readable in search results (max 320).')),
      el('div', { class: 'full' }, field('Canonical URL', canonicalInput, 'Optional. Absolute http(s) URL or site path, stored as a rel="canonical" head entry; must match the expected live URL when set.')),
      el('div', { class: 'full' }, el('div', { class: 'ad-studio-row' }, useCanonicalButton)),
      field('Open Graph title', ogTitleInput, 'meta property="og:title" (max 120).'),
      field('Twitter card', twitterCardInput, 'meta name="twitter:card": summary, summary_large_image, player or app (max 80).'),
      el('div', { class: 'full' }, field('Open Graph description', ogDescriptionInput, 'meta property="og:description" (max 320).')),
      el('div', { class: 'full' }, field('Open Graph image URL', ogImageInput, 'meta property="og:image"; absolute http(s) URL works best for social previews.')),
      el('div', { class: 'full' }, field('Robots', robotsInput, 'meta name="robots" content, for example index,follow or noindex,nofollow (max 200).')),
      el('div', { class: 'full' }, noindexBox.label),
      field('Twitter title', twitterTitleInput, 'meta name="twitter:title" (max 120).'),
      field('Twitter image URL', twitterImageInput, 'meta name="twitter:image"; absolute http(s) URL works best.'),
      el('div', { class: 'full' }, field('Twitter description', twitterDescriptionInput, 'meta name="twitter:description" (max 320).'))
    );

    const children: Array<Node | string | null | undefined | false> = [];
    if (loaded.frontmatterError) {
      children.push(notice(loaded.frontmatterError + ' Fix the YAML in the editor before saving SEO metadata.', 'err', 'seo-meta-frontmatter-error'));
    }
    children.push(expectedLine, grid, issuesHost);

    updatePreview();

    return panel('Metadata for ' + pageDisplayPath(path, ctx.config.contentRoot), children, {
      subtitle: 'Editing ' + path + (loaded.sha ? ' · loaded blob ' + shortSha(loaded.sha) : '') + '. Fields are stored as Starlight-compatible frontmatter: title, description and managed head entries.',
      actions: [saveButton, openEditorButton],
      testid: 'seo-meta-form',
    });
  }

  function renderMetaEditor(): void {
    if (!metaEditorHost) return;
    const path = metaPath;
    if (!path) {
      metaFormApi = null;
      metaEditorHost.replaceChildren(
        emptyState(
          'No content pages in scope',
          'No pages were found under ' + ctx.config.contentRoot + (ctx.project ? ' for project ' + ctx.project.slug : '') + '. Switch project or create a page first.',
          [],
          'seo-meta-empty'
        )
      );
      return;
    }
    if (metaLoading) {
      metaFormApi = null;
      metaEditorHost.replaceChildren(loadingState('Reading ' + pageDisplayPath(path, ctx.config.contentRoot) + ' from GitHub…', 'seo-meta-loading', 'form'));
      return;
    }
    if (metaError) {
      metaFormApi = null;
      metaEditorHost.replaceChildren(
        errorState(
          metaError,
          () => {
            metaAttemptPath = null;
            void loadMetaPage(path, true);
          },
          'seo-meta-error'
        )
      );
      return;
    }
    if (!metaLoaded || metaLoaded.path !== path) {
      metaFormApi = null;
      metaEditorHost.replaceChildren(loadingState('Preparing metadata editor…', 'seo-meta-loading', 'form'));
      return;
    }
    metaEditorHost.replaceChildren(buildMetaForm(metaLoaded));
  }

  function renderMetaTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    const perm = permissionIssue(ctx, 'edit');
    if (perm) wrap.append(notice(perm, 'warn', 'seo-meta-role-note'));

    const paths = metaSelectorPaths();
    const select = selectInput(
      paths.map((path) => [path, pageDisplayPath(path, ctx.config.contentRoot)] as [string, string]),
      { value: metaPath ?? '', testid: 'seo-meta-page', label: 'Page' }
    );
    select.disabled = paths.length === 0;
    select.addEventListener('change', () => {
      metaSelectorReset(select.value);
      clearTopNotice();
      renderMetaStatus();
      if (metaPath) void loadMetaPage(metaPath, false);
    });

    const reloadButton = button(
      'Reload page',
      () => {
        if (!metaPath) return;
        clearTopNotice();
        void loadMetaPage(metaPath, true);
      },
      { testid: 'seo-meta-reload', disabled: !metaPath }
    );

    metaEditorHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'seo-meta-editor' });
    metaStatusHost = el('div', { 'data-testid': 'seo-meta-status', role: 'status', 'aria-live': 'polite' });

    const toolbar = el(
      'div',
      { class: 'ad-studio-toolbar' },
      field('Page', select),
      reloadButton
    );

    wrap.append(
      panel(
        'Page metadata',
        [
          toolbar,
          notice(
            'Each page is read fresh from GitHub (not from the snapshot) when selected and again at the pinned branch head before committing. Only title, description and managed Starlight head SEO entries change; unknown frontmatter keys, YAML comments, unmanaged head entries and the MDX body are preserved.',
            'info',
            'seo-meta-note'
          ),
          metaEditorHost,
          metaStatusHost,
        ],
        {
          subtitle: 'Search and social metadata for one page. Every save is confirmed and committed with expected file SHA + branch head.',
          testid: 'seo-meta-panel',
        }
      )
    );

    renderMetaStatus();
    renderMetaEditor();
    return wrap;
  }

  /* ================================================================ checks tab */

  function renderChecksTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    wrap.append(
      notice(
        'These checks run deterministically on the current repository snapshot (' +
          snapshot.pages.length +
          ' pages, loaded ' +
          formatDate(snapshot.loadedAt) +
          ') with inspectRepositorySeo: missing titles/descriptions/social fields, unsafe URLs, canonical mismatches, duplicate titles/descriptions and invalid frontmatter. Sitemap checks live in the Sitemap & robots tab; broken internal links and document health live in Health & graph.',
        'info',
        'seo-check-note'
      )
    );

    let audit: ReturnType<typeof inspectRepositorySeo>;
    try {
      audit = inspectRepositorySeo(snapshot.pages, {
        contentRoot: ctx.config.contentRoot,
        siteBase: absoluteSiteBase(ctx) || ctx.config.siteBase,
      });
    } catch (err) {
      wrap.append(errorState(studioErrorMessage(err, 'SEO checks'), () => renderActiveTab(), 'seo-check-error'));
      return wrap;
    }

    const rows: Array<{ issue: SeoIssue; path: string }> = audit.pages.flatMap((page) =>
      page.issues.map((issue) => ({ issue, path: issue.path ?? page.path }))
    );
    rows.sort(
      (a, b) =>
        SEVERITY_ORDER[a.issue.severity] - SEVERITY_ORDER[b.issue.severity] ||
        a.path.localeCompare(b.path) ||
        a.issue.code.localeCompare(b.issue.code)
    );

    const countCode = (codes: string[]): number => rows.filter((row) => codes.includes(row.issue.code)).length;
    const withoutCanonical = audit.pages.filter((page) => !page.fields.canonicalUrl.trim()).length;
    const invalidUrlCount = countCode(['invalid-canonical-url', 'invalid-og-image-url', 'invalid-twitter-image-url']);
    const duplicateCount = countCode(['duplicate-title', 'duplicate-description']);

    const stats = el(
      'div',
      { class: 'ad-studio-stats', 'data-testid': 'seo-check-summary' },
      statCard(String(audit.summary.pages), 'Pages audited', 'From repository snapshot', 'seo-check-kpi-pages'),
      statCard(String(audit.summary.errors), 'Errors', 'Missing titles or unsafe URLs', 'seo-check-kpi-errors'),
      statCard(String(audit.summary.warnings), 'Warnings', 'Descriptions, social fields, duplicates', 'seo-check-kpi-warnings'),
      statCard(String(audit.summary.recommendations), 'Recommendations', 'Display advice, not ranking rules', 'seo-check-kpi-recommendations'),
      statCard(String(countCode(['missing-title'])), 'Missing titles', 'Hard errors', 'seo-check-kpi-missing-title'),
      statCard(String(countCode(['missing-description'])), 'Missing descriptions', 'Warnings', 'seo-check-kpi-missing-description'),
      statCard(String(withoutCanonical), 'No canonical set', 'Optional; canonical absent', 'seo-check-kpi-no-canonical'),
      statCard(String(countCode(['canonical-mismatch'])), 'Canonical mismatches', 'Differs from expected live URL', 'seo-check-kpi-canonical-mismatch'),
      statCard(String(invalidUrlCount), 'Invalid URLs', 'Unsafe canonical or image URL', 'seo-check-kpi-invalid-urls'),
      statCard(String(duplicateCount), 'Duplicates', 'Duplicate title or description', 'seo-check-kpi-duplicates')
    );

    const projects = [...new Set(rows.map((row) => projectSlugFromContentPath(row.path, ctx.config.contentRoot) ?? ''))].sort((a, b) =>
      (a || '~').localeCompare(b || '~')
    );
    const codes = [...new Set(rows.map((row) => row.issue.code))].sort((a, b) => a.localeCompare(b));

    const severitySelect = selectInput(
      [
        ['', 'All severities'],
        ['error', 'Errors'],
        ['warning', 'Warnings'],
        ['recommendation', 'Recommendations'],
      ],
      { value: '', testid: 'seo-check-severity', label: 'Filter by severity' }
    );
    const codeSelect = selectInput(
      [['', 'All issue codes'], ...codes.map((code) => [code, code] as [string, string])],
      { value: '', testid: 'seo-check-code', label: 'Filter by issue code' }
    );
    const projectSelect = selectInput(
      [
        ['', 'All projects'],
        ...projects.map((slug) => [slug === '' ? '__site__' : slug, slug === '' ? 'Site (root)' : slug] as [string, string]),
      ],
      { value: '', testid: 'seo-check-project', label: 'Filter by project' }
    );
    const searchInput = textInput({ value: '', placeholder: 'Search path, code or message…', testid: 'seo-check-search', label: 'Search SEO issues' });
    const matchCount = el('span', { class: 'ad-studio-muted', 'data-testid': 'seo-check-match-count' });
    const issuesHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'seo-check-list' });

    function paintIssues(): void {
      const severity = severitySelect.value;
      const code = codeSelect.value;
      const project = projectSelect.value;
      const query = searchInput.value.trim().toLowerCase();
      const filtered = rows.filter((row) => {
        if (severity && row.issue.severity !== severity) return false;
        if (code && row.issue.code !== code) return false;
        if (project) {
          const slug = projectSlugFromContentPath(row.path, ctx.config.contentRoot) ?? '';
          if (project === '__site__' ? slug !== '' : slug !== project) return false;
        }
        if (query) {
          const haystack = (row.path + ' ' + row.issue.code + ' ' + row.issue.message).toLowerCase();
          if (!haystack.includes(query)) return false;
        }
        return true;
      });
      matchCount.textContent = filtered.length + ' of ' + rows.length + ' issue(s) shown';
      issuesHost.replaceChildren();
      if (!rows.length) {
        issuesHost.append(
          emptyState(
            'SEO checks passed',
            'No missing titles, unsafe URLs, duplicate titles/descriptions or canonical mismatches were found across ' +
              audit.summary.pages +
              ' page(s).',
            [],
            'seo-check-empty'
          )
        );
        return;
      }
      if (!filtered.length) {
        issuesHost.append(emptyState('No issues match these filters', 'Change or clear the filters to see more issues.', [], 'seo-check-filter-empty'));
        return;
      }
      for (const row of filtered) {
        const exists = snapshot.pages.some((page) => page.path === row.path);
        const actions = el('div', { class: 'ad-studio-list-actions' });
        if (exists) {
          actions.append(
            button('Open page', () => void ctx.openPage(row.path), { testid: 'seo-check-open' }),
            button('Edit metadata', () => openMetaForPath(row.path), { testid: 'seo-check-edit-meta' })
          );
        }
        issuesHost.append(
          el(
            'div',
            {
              class: 'ad-studio-list-item',
              'data-testid': 'seo-check-item',
              'data-severity': row.issue.severity,
              'data-code': row.issue.code,
            },
            el(
              'div',
              { class: 'ad-studio-list-main' },
              el(
                'div',
                { class: 'ad-studio-row' },
                pill(SEVERITY_LABEL[row.issue.severity] ?? row.issue.severity, severityTone(row.issue.severity)),
                pill(row.issue.code, 'neutral'),
                el('span', { class: 'ad-studio-path', text: row.path })
              ),
              el('p', { class: 'ad-studio-muted', text: row.issue.message }),
              el('span', { class: 'ad-studio-muted', text: 'Fix: ' + seoFixHint(row.issue.code) })
            ),
            exists ? actions : null
          )
        );
      }
    }

    severitySelect.addEventListener('change', paintIssues);
    codeSelect.addEventListener('change', paintIssues);
    projectSelect.addEventListener('change', paintIssues);
    searchInput.addEventListener('input', paintIssues);

    const refreshButton = button('Refresh snapshot', () => void refreshSnapshot(refreshButton), { testid: 'seo-check-refresh' });

    wrap.append(
      panel(
        'Repository SEO audit',
        [
          stats,
          el('div', { class: 'ad-studio-toolbar' }, severitySelect, codeSelect, projectSelect, searchInput, matchCount),
          issuesHost,
        ],
        {
          subtitle: 'Issues are grouped with fix guidance. Duplicate titles/descriptions are warnings; missing title and unsafe URLs are errors; length advice is a recommendation, not a ranking rule.',
          actions: [refreshButton],
          testid: 'seo-check-panel',
        }
      )
    );
    paintIssues();
    return wrap;
  }

  /* ============================================================= redirects tab */

  async function reloadRedirects(showLoading: boolean): Promise<void> {
    const token = ++redirectsToken;
    redirectsLoading = true;
    if (showLoading && host.isConnected) renderActiveTab();
    const res = await safeCall(readRedirects(ctx), 'Redirects');
    if (token !== redirectsToken) return;
    redirectsLoading = false;
    if (!res.ok) {
      redirectsLoadError = res.error;
      if (host.isConnected) {
        showTopNotice(res.error, 'err');
        if (redirectsRead) renderActiveTab();
        else renderActiveTab();
      }
      return;
    }
    redirectsRead = res.value;
    redirectsLoadError = null;
    if (host.isConnected) renderActiveTab();
  }

  async function applyRedirectResult(
    toastTitle: string,
    message: string,
    nextData: RedirectsData,
    commit: CommitResult
  ): Promise<void> {
    redirectStatus = {
      kind: 'ok',
      message: message + ' Committed ' + shortSha(commit.commitSha) + '. The next successful Pages rebuild applies the redirect output.',
      commitSha: commit.commitSha,
      commitUrl: commit.commitUrl,
    };
    redirectsRead = { data: nextData, sha: redirectsRead?.sha ?? null, exists: true };
    redirectsLoadError = null;
    ctx.toast('ok', toastTitle, message, commit.commitUrl);
    ctx.setStatus('ok', message, commit.commitUrl);
    await ctx.repositoryChanged();
    if (host.isConnected) renderActiveTab();
  }

  function buildRedirectPreviewPanel(rules: RedirectRule[]): HTMLElement {
    if (!rules.length) {
      return panel(
        'Preview redirect HTML',
        [emptyState('No redirect to preview', 'Add a redirect rule first; the preview shows the static HTML generated for it.', [], 'redirect-preview-empty')],
        { testid: 'redirect-preview-panel' }
      );
    }
    if (!redirectPreviewId || !rules.some((rule) => rule.id === redirectPreviewId)) redirectPreviewId = rules[0].id;
    const select = selectInput(
      rules.map((rule) => [rule.id, rule.source + ' → ' + rule.destination + (rule.enabled ? '' : ' (disabled)')] as [string, string]),
      { value: redirectPreviewId, testid: 'redirect-preview-select', label: 'Redirect rule to preview' }
    );
    const outputHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'redirect-preview-output' });

    function paintPreview(): void {
      outputHost.replaceChildren();
      const rule = rules.find((entry) => entry.id === redirectPreviewId) ?? rules[0];
      const outPath = safeRedirectOutputPath(rule.source, ctx.config.siteBase);
      if (outPath) {
        outputHost.append(
          el('p', {
            class: 'ad-studio-muted',
            text: 'Build output path: ' + outPath + (rule.enabled ? '' : ' (rule is disabled, so the build skips it until enabled)'),
          })
        );
      }
      if (!rule.enabled) {
        outputHost.append(
          notice('This rule is disabled. The HTML below shows what would be generated if it were enabled; the current build skips disabled rules.', 'warn')
        );
      }
      try {
        const html = renderRedirectHtml(rule, {
          siteBase: ctx.config.siteBase,
          hrefBase: absoluteSiteBase(ctx) || ctx.config.siteBase,
        });
        outputHost.append(codeBlock(html, { testid: 'redirect-preview' }));
      } catch (err) {
        outputHost.append(notice('This rule cannot be rendered as a redirect page: ' + errorText(err), 'err', 'redirect-preview-error'));
      }
    }

    select.addEventListener('change', () => {
      redirectPreviewId = select.value;
      paintPreview();
    });
    paintPreview();
    return panel('Preview redirect HTML', [select, outputHost], {
      subtitle: 'Static HTML generated at Astro build time (meta refresh + location.replace script + rel="canonical" + visible fallback link). GitHub Pages serves it as HTTP 200, not an HTTP 301/302 response.',
      testid: 'redirect-preview-panel',
    });
  }

  function buildRedirectChainPanel(rules: RedirectRule[]): HTMLElement {
    const input = textInput({
      value: redirectChainQuery,
      placeholder: '/old-page/',
      testid: 'redirect-chain-source',
      label: 'Source path to test',
    });
    const resultHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'redirect-chain-result', role: 'status', 'aria-live': 'polite' });

    function paintChain(): void {
      resultHost.replaceChildren();
      if (!redirectChainMessage) {
        resultHost.append(el('p', { class: 'ad-studio-muted', text: 'Enter a source path such as /old-page/ and test it against the current rules.' }));
        return;
      }
      const kind: Tone = redirectChainMessage.tone === 'ok' ? 'ok' : redirectChainMessage.tone === 'err' ? 'err' : 'warn';
      for (const line of redirectChainMessage.lines) resultHost.append(notice(line, kind, 'redirect-chain-message'));
    }

    const testButton = button(
      'Test redirect chain',
      () => {
        redirectChainQuery = input.value;
        const siteBase = ctx.config.siteBase;
        const currentRules = redirectsRead?.data.redirects ?? REDIRECTS_FALLBACK.redirects;
        const start = normalizeRedirectSource(input.value, siteBase);
        if (!start.ok) {
          redirectChainMessage = { tone: 'err', lines: [start.error] };
        } else {
          const steps = redirectChain(currentRules, input.value, { siteBase });
          if (!steps.length) {
            const disabledSteps = redirectChain(currentRules, input.value, { siteBase, includeDisabled: true });
            if (disabledSteps.length && !disabledSteps[0].enabled) {
              redirectChainMessage = {
                tone: 'warn',
                lines: [
                  'No enabled redirect matches ' +
                    start.value +
                    '. A disabled rule matches this source: ' +
                    disabledSteps[0].source +
                    ' → ' +
                    disabledSteps[0].destination +
                    '.',
                ],
              };
            } else {
              redirectChainMessage = { tone: 'warn', lines: ['No redirect rule matches ' + start.value + '.'] };
            }
          } else {
            const last = steps[steps.length - 1];
            const chainText = steps
              .map((step) => step.source)
              .concat(last.destination)
              .join(' → ');
            const lines = ['Chain: ' + chainText];
            const lastDest = normalizeRedirectDestination(last.destination, siteBase);
            if (lastDest.ok && lastDest.value.startsWith('/')) {
              const cursor = lastDest.value.split(/[?#]/, 1)[0] || '/';
              const visited = new Set(steps.map((step) => step.source));
              if (visited.has(cursor)) {
                lines.push('Cycle: the final destination ' + cursor + ' is redirected again; the chain stops before repeating.');
              } else {
                const nextDisabled = redirectChain(currentRules, cursor, { siteBase, includeDisabled: true });
                if (nextDisabled.length && !nextDisabled[0].enabled) {
                  lines.push('Note: the final destination ' + cursor + ' matches a disabled redirect rule; it is not followed.');
                }
              }
            } else if (lastDest.ok) {
              lines.push('Final destination is external (' + lastDest.value + ').');
            }
            redirectChainMessage = { tone: 'ok', lines };
          }
        }
        paintChain();
      },
      { testid: 'redirect-chain-test' }
    );

    input.addEventListener('input', () => {
      redirectChainQuery = input.value;
    });
    paintChain();

    return panel('Test redirect chain', [el('div', { class: 'ad-studio-toolbar' }, input, testButton), resultHost], {
      subtitle: 'Follows enabled internal rules from a source path, stopping at external destinations, missing rules, disabled rules and cycles.',
      testid: 'redirect-chain-panel',
    });
  }

  function renderRedirectsTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    const perm = permissionIssue(ctx, 'manage_config');
    if (perm) wrap.append(notice(perm, 'warn', 'redirect-role-note'));
    wrap.append(
      notice(
        'Static hosting note: GitHub Pages cannot emit server-side HTTP 301/302 responses. At Astro build time, each enabled valid rule is written by buildRedirectFiles as a small static HTML page at its source path (meta refresh + location.replace script + canonical link + visible fallback link). The stored status (301/302/307/308) is kept as intent for future HTTP hosting. Redirect pages appear only after this commit and the next successful Pages rebuild, and the build skips any rule whose output would overwrite an existing generated page; rules whose source collides with an existing page route are rejected. ASTRO build also skips invalid rules.',
        'info',
        'redirect-static-note'
      )
    );

    const statusHost = el('div', { 'data-testid': 'redirect-status', role: 'status', 'aria-live': 'polite' });
    statusHost.append(...statusNodes(redirectStatus, 'redirect-status-message'));

    if (redirectsLoading && !redirectsRead) {
      wrap.append(
        loadingState(
          'Loading redirects from ' + CMS_PATHS.redirects + '…',
          'redirect-loading',
          'table'
        )
      );
      wrap.append(statusHost);
      return wrap;
    }
    if (redirectsLoadError && !redirectsRead) {
      wrap.append(
        errorState(
          redirectsLoadError,
          () => {
            void reloadRedirects(true);
          },
          'redirect-error'
        )
      );
      wrap.append(statusHost);
      return wrap;
    }

    const data = redirectsRead?.data ?? REDIRECTS_FALLBACK;
    const rules = data.redirects;
    const options = redirectOptions();
    const validation = validateRedirectRules(rules, options);
    const enabledCount = rules.filter((rule) => rule.enabled).length;
    const buildableCount = validation.normalized.filter((rule) => rule.enabled).length;

    const pendingRedirectForm = redirectForm;
    if (pendingRedirectForm?.mode === 'edit' && !rules.some((rule) => rule.id === pendingRedirectForm.id)) {
      redirectForm = null;
    }

    const stats = el(
      'div',
      { class: 'ad-studio-stats', 'data-testid': 'redirect-summary' },
      statCard(String(rules.length), 'Redirect rules', 'Stored in ' + CMS_PATHS.redirects, 'redirect-kpi-total'),
      statCard(String(enabledCount), 'Enabled', 'Written on next build if valid', 'redirect-kpi-enabled'),
      statCard(String(rules.length - enabledCount), 'Disabled', 'Kept as drafts', 'redirect-kpi-disabled'),
      statCard(String(buildableCount), 'Static pages', 'Enabled and valid rules', 'redirect-kpi-buildable'),
      statCard(String(validation.errors.length), 'Validation errors', 'Block or skip redirect output', 'redirect-kpi-errors'),
      statCard(String(validation.warnings.length), 'Warnings', 'Chains and advice', 'redirect-kpi-warnings')
    );
    wrap.append(stats, statusHost);

    /* ------------------------------------------------------------- rule list */
    const newButton = button(
      'New redirect',
      () => {
        redirectForm = { mode: 'create' };
        redirectStatus = null;
        clearTopNotice();
        renderActiveTab();
      },
      { variant: 'primary', testid: 'redirect-new', disabled: !ctx.can('manage_config'), title: permissionTitle('manage_config') }
    );
    const reloadButton = button('Reload', () => void reloadRedirects(true), { testid: 'redirect-reload', disabled: redirectsLoading });
    const exportButton = button(
      'Export JSON',
      () => {
        downloadText('redirects.json', JSON.stringify(data, null, 2) + '\n', 'application/json;charset=utf-8');
        ctx.setStatus('ok', 'Downloaded redirects.json (' + rules.length + ' rules).');
      },
      { testid: 'redirect-export' }
    );

    const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'redirect-list' });
    if (!rules.length) {
      listHost.append(
        emptyState(
          'No redirects yet',
          'Add a redirect rule to point an old URL at a new page or external destination. Rules are committed to ' + CMS_PATHS.redirects + ' and become static redirect HTML pages after the next successful site build.',
          [],
          'redirect-empty'
        )
      );
    } else {
      rules.forEach((rule, index) => {
        const ruleErrors = validation.errors.filter((error) => error.index === index);
        const ruleWarnings = validation.warnings.filter((warning) => warning.index === index);
        const normalizedSource = normalizeRedirectSource(rule.source, ctx.config.siteBase);
        const outPath = safeRedirectOutputPath(rule.source, ctx.config.siteBase);
        const chain = rule.enabled ? redirectChain(rules, rule.source, { siteBase: ctx.config.siteBase }) : [];

        const metaSpans: HTMLElement[] = [
          el('span', { text: 'id: ' + rule.id }),
          el('span', { text: 'status intent ' + rule.status }),
        ];
        if (rule.note) metaSpans.push(el('span', { text: 'note: ' + rule.note }));
        if (rule.createdAt) metaSpans.push(el('span', { text: 'created ' + formatDate(rule.createdAt) }));
        if (rule.updatedAt) metaSpans.push(el('span', { text: 'updated ' + formatDate(rule.updatedAt) }));

        const main = el(
          'div',
          { class: 'ad-studio-list-main' },
          el(
            'div',
            { class: 'ad-studio-row' },
            pill(rule.enabled ? 'Enabled' : 'Disabled', rule.enabled ? 'ok' : 'neutral'),
            pill('HTTP ' + rule.status + ' intent', 'info'),
            normalizedSource.ok ? null : pill('Invalid source', 'err')
          ),
          el(
            'div',
            { class: 'ad-studio-row' },
            el('strong', { class: 'ad-studio-list-title', text: rule.source }),
            el('span', { 'aria-hidden': 'true', text: '→' }),
            el('span', { class: 'ad-studio-path', text: rule.destination })
          ),
          el('span', { class: 'ad-studio-list-meta' }, ...metaSpans),
          el('span', {
            class: 'ad-studio-muted',
            text: normalizedSource.ok
              ? 'Build output: ' + (outPath || '(unavailable)') + (rule.enabled ? '' : ' — not written while disabled')
              : 'No build output: ' + normalizedSource.error,
          })
        );

        if (chain.length > 1) {
          const lastStep = chain[chain.length - 1];
          const lastDest = normalizeRedirectDestination(lastStep.destination, ctx.config.siteBase);
          const visited = new Set(chain.map((step) => step.source));
          const cursor = lastDest.ok ? lastDest.value.split(/[?#]/, 1)[0] || '/' : '';
          const isCycle = lastDest.ok && lastDest.value.startsWith('/') && visited.has(cursor);
          main.append(
            el('span', {
              class: 'ad-studio-muted',
              text:
                (isCycle ? 'Chain (stops at cycle): ' : 'Chain: ') +
                chain
                  .map((step) => step.source)
                  .concat(lastDest.ok ? lastDest.value : lastStep.destination)
                  .join(' → '),
            })
          );
        }

        for (const error of ruleErrors) main.append(notice('Error (' + error.code + '): ' + error.message, 'err'));
        for (const warning of ruleWarnings) main.append(notice('Warning (' + warning.code + '): ' + warning.message, 'warn'));

        const editButton = button(
          'Edit',
          () => {
            redirectForm = { mode: 'edit', id: rule.id };
            redirectStatus = null;
            clearTopNotice();
            renderActiveTab();
          },
          { testid: 'redirect-edit', disabled: !ctx.can('manage_config'), title: permissionTitle('manage_config') }
        );
        const previewButton = button(
          'Preview HTML',
          () => {
            redirectPreviewId = rule.id;
            renderActiveTab();
          },
          { testid: 'redirect-item-preview' }
        );
        const deleteButton = button(
          'Delete',
          () => {
            void run(deleteButton, 'Delete redirect', async () => {
              assertPermission(ctx, 'manage_config');
              if (!host.isConnected) return;
              const confirmed = await ctx.confirm({
                title: 'Delete redirect?',
                message: 'Delete redirect ' + rule.source + ' → ' + rule.destination + '?',
                detail:
                  'This removes rule "' +
                  rule.id +
                  '" from ' +
                  CMS_PATHS.redirects +
                  ' in one guarded commit. The next successful site build will no longer generate a static redirect page for ' +
                  rule.source +
                  '.' +
                  (rule.enabled ? '' : ' The rule is currently disabled, so no live redirect page exists today.'),
                confirmLabel: 'Delete redirect',
                danger: true,
              });
              if (!confirmed) return;
              if (!host.isConnected) return;
              const store = createStore(ctx);
              const result = await store.updateJson(CMS_PATHS.redirects, REDIRECTS_FALLBACK, validateRedirectsData, (current) => {
                if (!current.redirects.some((entry) => entry.id === rule.id)) {
                  throw new Error('Redirect "' + rule.id + '" no longer exists in ' + CMS_PATHS.redirects + '. Reload and try again.');
                }
                const nextRules = current.redirects.filter((entry) => entry.id !== rule.id);
                return {
                  next: validateRedirectsData({ version: 1, redirects: nextRules }),
                  message: 'chore(cms): update redirects',
                };
              });
              if (!result.result) throw new Error('No redirect change was committed.');
              const commit = result.result;
              if (redirectForm?.mode === 'edit' && redirectForm.id === rule.id) redirectForm = null;
              if (redirectPreviewId === rule.id) redirectPreviewId = null;
              redirectChainMessage = null;
              await ctx.logActivity({
                type: 'redirect.saved',
                summary: 'Deleted redirect ' + rule.source + ' → ' + rule.destination,
                targetPath: CMS_PATHS.redirects,
                commitSha: commit.commitSha,
                metadata: { redirectId: rule.id, mode: 'delete' },
              });
              await applyRedirectResult(
                'Redirect deleted',
                'Deleted redirect ' + rule.source + ' → ' + rule.destination + '.',
                result.data,
                commit
              );
            });
          },
          { variant: 'danger', testid: 'redirect-delete', disabled: !ctx.can('manage_config'), title: permissionTitle('manage_config') }
        );

        listHost.append(
          el(
            'div',
            { class: 'ad-studio-list-item', 'data-testid': 'redirect-item', 'data-redirect-id': rule.id },
            main,
            el('div', { class: 'ad-studio-list-actions' }, previewButton, editButton, deleteButton)
          )
        );
      });
    }

    wrap.append(
      panel('Redirect rules', [listHost], {
        subtitle:
          rules.length +
          ' rule(s) in ' +
          CMS_PATHS.redirects +
          '. ' +
          buildableCount +
          ' enabled rule(s) pass validation and produce static HTML pages on the next build.',
        actions: [newButton, reloadButton, exportButton],
        testid: 'redirect-panel',
      })
    );

    /* ------------------------------------------------------------- rule form */
    const currentRedirectForm = redirectForm;
    if (currentRedirectForm) {
      const formMode = currentRedirectForm.mode;
      const editing = formMode === 'edit' ? rules.find((rule) => rule.id === (currentRedirectForm as { mode: 'edit'; id: string }).id) : undefined;
      const sourceInput = textInput({ value: editing?.source ?? '', placeholder: '/old-page/', testid: 'redirect-source', label: 'Redirect source' });
      const destinationInput = textInput({
        value: editing?.destination ?? '',
        placeholder: '/new-page/ or https://example.com/page',
        testid: 'redirect-destination',
        label: 'Redirect destination',
      });
      const statusSelect = selectInput(
        [
          ['301', '301 — Permanent (intent)'],
          ['302', '302 — Temporary (intent)'],
          ['307', '307 — Temporary (intent)'],
          ['308', '308 — Permanent (intent)'],
        ],
        { value: String(editing?.status ?? 301), testid: 'redirect-status', label: 'HTTP status intent' }
      );
      const enabledBox = checkbox('Enabled (generate static redirect page on the next build)', editing?.enabled ?? true, 'redirect-enabled');
      const noteInput = textInput({ value: editing?.note ?? '', placeholder: 'Optional note (for example: old guide link)', testid: 'redirect-note', label: 'Note' });
      const issuesHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'redirect-form-issues', role: 'status', 'aria-live': 'polite' });
      const outputLine = el('p', { class: 'ad-studio-muted', 'data-testid': 'redirect-form-output' });

      const saveButton = button(
        formMode === 'edit' ? 'Update redirect' : 'Add redirect',
        () => {
          void run(saveButton, formMode === 'edit' ? 'Update redirect' : 'Add redirect', async () => {
            assertPermission(ctx, 'manage_config');
            const evaluation = evaluateDraft();
            if (evaluation.missing) throw new Error('This redirect no longer exists in ' + CMS_PATHS.redirects + '. Cancel and reload.');
            if (evaluation.blocking.length) throw new Error(evaluation.blocking.map((entry) => entry.message).join(' '));
            const draft = evaluation.draft;
            const siteBase = ctx.config.siteBase;
            const srcNorm = normalizeRedirectSource(draft.source, siteBase);
            if (!srcNorm.ok) throw new Error(srcNorm.error);
            const dstNorm = normalizeRedirectDestination(draft.destination, siteBase);
            if (!dstNorm.ok) throw new Error(dstNorm.error);
            const now = new Date().toISOString();
            let ruleId = editing?.id ?? '';
            if (!editing) {
              ruleId = redirectIdFromSource(srcNorm.value, new Set(rules.map((entry) => entry.id)), siteBase);
            }
            const nextRule: RedirectRule = {
              id: ruleId,
              source: srcNorm.value,
              destination: dstNorm.value,
              status: draft.status,
              enabled: draft.enabled,
              ...(draft.note ? { note: draft.note } : {}),
              ...(editing?.createdAt ? { createdAt: editing.createdAt } : { createdAt: now }),
              updatedAt: now,
            };
            const outPath = safeRedirectOutputPath(nextRule.source, siteBase);
            if (nextRule.enabled) {
              if (!host.isConnected) return;
              const confirmed = await ctx.confirm({
                title: formMode === 'edit' ? 'Update redirect?' : 'Add redirect?',
                message: (formMode === 'edit' ? 'Update redirect ' : 'Add redirect ') + nextRule.source + ' → ' + nextRule.destination + '?',
                detail:
                  'Rule id: ' +
                  nextRule.id +
                  '\nHTTP status intent: ' +
                  nextRule.status +
                  '\nEnabled: yes — after this commit and the next successful Astro build, a static HTML redirect page (meta refresh + script + canonical link, not a server-side HTTP 301/302) will be written to ' +
                  (outPath || 'the build output path') +
                  ' unless a generated page already exists there.' +
                  (nextRule.note ? '\nNote: ' + nextRule.note : '') +
                  '\n\nCommitted to ' +
                  CMS_PATHS.redirects +
                  ' with a pinned branch head and expected file SHA.',
                confirmLabel: formMode === 'edit' ? 'Update redirect' : 'Add redirect',
              });
              if (!confirmed) return;
              if (!host.isConnected) return;
            }
            const store = createStore(ctx);
            const result = await store.updateJson(CMS_PATHS.redirects, REDIRECTS_FALLBACK, validateRedirectsData, (current) => {
              const freshSrc = normalizeRedirectSource(nextRule.source, siteBase);
              if (!freshSrc.ok) throw new Error(freshSrc.error);
              const freshDst = normalizeRedirectDestination(nextRule.destination, siteBase);
              if (!freshDst.ok) throw new Error(freshDst.error);
              let nextRules: RedirectRule[];
              let targetIndex: number;
              if (editing) {
                const index = current.redirects.findIndex((entry) => entry.id === editing.id);
                if (index < 0) throw new Error('Redirect "' + editing.id + '" no longer exists in ' + CMS_PATHS.redirects + '. Reload and try again.');
                const existing = current.redirects[index];
                const committed: RedirectRule = {
                  id: existing.id,
                  source: freshSrc.value,
                  destination: freshDst.value,
                  status: nextRule.status,
                  enabled: nextRule.enabled,
                  ...(nextRule.note ? { note: nextRule.note } : {}),
                  ...(existing.createdAt ? { createdAt: existing.createdAt } : {}),
                  updatedAt: now,
                };
                nextRules = current.redirects.slice();
                nextRules[index] = committed;
                targetIndex = index;
              } else {
                if (current.redirects.some((entry) => entry.id === nextRule.id)) {
                  throw new Error('A redirect with id "' + nextRule.id + '" was added concurrently. Save again to generate a new id.');
                }
                nextRules = [...current.redirects, nextRule];
                targetIndex = nextRules.length - 1;
              }
              const nextData = validateRedirectsData({ version: 1, redirects: nextRules });
              const freshValidation = validateRedirectRules(nextData.redirects, redirectOptions());
              const baselineValidation = validateRedirectRules(current.redirects, redirectOptions());
              const baselineKeys = new Set(baselineValidation.errors.map(redirectErrorKey));
              const blocking = freshValidation.errors.filter(
                (entry) => entry.index === targetIndex || !baselineKeys.has(redirectErrorKey(entry))
              );
              if (blocking.length) throw new Error(blocking.map((entry) => entry.message).join(' '));
              return { next: nextData, message: 'chore(cms): update redirects' };
            });
            if (!result.result) throw new Error('No redirect change was committed.');
            const commit = result.result;
            await ctx.logActivity({
              type: 'redirect.saved',
              summary:
                (editing ? 'Updated redirect ' : 'Added redirect ') + nextRule.source + ' → ' + nextRule.destination,
              targetPath: CMS_PATHS.redirects,
              commitSha: commit.commitSha,
              metadata: { redirectId: nextRule.id, mode: editing ? 'edit' : 'create', enabled: nextRule.enabled },
            });
            redirectForm = null;
            redirectPreviewId = nextRule.id;
            redirectChainMessage = null;
            await applyRedirectResult(
              editing ? 'Redirect updated' : 'Redirect added',
              (editing ? 'Updated redirect ' : 'Added redirect ') + nextRule.source + ' → ' + nextRule.destination + '.',
              result.data,
              commit
            );
          });
        },
        { variant: 'primary', testid: 'redirect-save', disabled: !ctx.can('manage_config'), title: permissionTitle('manage_config') }
      );

      const cancelButton = button(
        'Cancel',
        () => {
          redirectForm = null;
          renderActiveTab();
        },
        { testid: 'redirect-cancel' }
      );

      function buildDraft(): RedirectRule {
        const statusNumber = Number(statusSelect.value);
        const status: RedirectRule['status'] =
          statusNumber === 301 || statusNumber === 302 || statusNumber === 307 || statusNumber === 308
            ? statusNumber
            : 301;
        const note = noteInput.value.trim();
        const draftId = editing
          ? editing.id
          : rules.some((entry) => entry.id === '__draft_new__')
            ? '__draft_new_2__'
            : '__draft_new__';
        return {
          id: draftId,
          source: sourceInput.value.trim(),
          destination: destinationInput.value.trim(),
          status,
          enabled: enabledBox.input.checked,
          ...(note ? { note } : {}),
          ...(editing?.createdAt ? { createdAt: editing.createdAt } : {}),
        };
      }

      function evaluateDraft(): {
        draft: RedirectRule;
        blocking: RedirectValidationError[];
        warnings: RedirectValidationError[];
        missing: boolean;
      } {
        const draft = buildDraft();
        if (editing) {
          const index = rules.findIndex((entry) => entry.id === editing.id);
          if (index < 0) return { draft, blocking: [], warnings: [], missing: true };
          const candidateRules = rules.slice();
          candidateRules[index] = draft;
          const baselineKeys = new Set(validation.errors.map(redirectErrorKey));
          const nowValidation = validateRedirectRules(candidateRules, options);
          return {
            draft,
            blocking: nowValidation.errors.filter(
              (entry) => entry.index === index || entry.redirectId === draft.id || !baselineKeys.has(redirectErrorKey(entry))
            ),
            warnings: nowValidation.warnings.filter((entry) => entry.index === index || entry.redirectId === draft.id),
            missing: false,
          };
        }
        const candidateRules = [...rules, draft];
        const targetIndex = candidateRules.length - 1;
        const baselineKeys = new Set(validation.errors.map(redirectErrorKey));
        const nowValidation = validateRedirectRules(candidateRules, options);
        return {
          draft,
          blocking: nowValidation.errors.filter(
            (entry) => entry.index === targetIndex || entry.redirectId === draft.id || !baselineKeys.has(redirectErrorKey(entry))
          ),
          warnings: nowValidation.warnings.filter((entry) => entry.index === targetIndex || entry.redirectId === draft.id),
          missing: false,
        };
      }

      function updateFormState(): void {
        const evaluation = evaluateDraft();
        issuesHost.replaceChildren();
        if (evaluation.missing) {
          issuesHost.append(notice('This redirect no longer exists in ' + CMS_PATHS.redirects + '. Cancel and reload.', 'err'));
        } else {
          for (const error of evaluation.blocking) {
            issuesHost.append(notice(error.message, 'err', 'redirect-form-error'));
          }
          for (const warning of evaluation.warnings) {
            issuesHost.append(notice(warning.message, 'warn', 'redirect-form-warning'));
          }
          if (!evaluation.blocking.length && !evaluation.warnings.length) {
            if (sourceInput.value.trim() && destinationInput.value.trim()) {
              issuesHost.append(
                notice(
                  evaluation.draft.enabled
                    ? 'Rule is valid. After commit and the next build it produces a static HTML redirect page.'
                    : 'Rule is valid. It is disabled, so the build will not write a redirect page until it is enabled.',
                  'ok',
                  'redirect-form-ok'
                )
              );
            } else {
              issuesHost.append(notice('Enter a source path and destination to validate the rule.', 'info', 'redirect-form-hint'));
            }
          }
        }
        const src = normalizeRedirectSource(sourceInput.value, ctx.config.siteBase);
        const dst = normalizeRedirectDestination(destinationInput.value, ctx.config.siteBase);
        if (src.ok && dst.ok) {
          const out = safeRedirectOutputPath(src.value, '');
          outputLine.textContent =
            'Normalized: ' +
            src.value +
            ' → ' +
            dst.value +
            (out ? ' · Build output: ' + out : '') +
            (enabledBox.input.checked ? '' : ' · Disabled: no file written');
        } else {
          outputLine.textContent = 'Normalized values and build output appear here once the source and destination are valid.';
        }
        saveButton.disabled =
          !ctx.can('manage_config') || evaluation.missing || evaluation.blocking.length > 0;
      }

      for (const control of [sourceInput, destinationInput, statusSelect, noteInput]) {
        control.addEventListener('input', updateFormState);
        control.addEventListener('change', updateFormState);
      }
      enabledBox.input.addEventListener('change', updateFormState);
      updateFormState();

      const grid = el(
        'div',
        { class: 'ad-studio-fields' },
        el('div', { class: 'full' }, field('Source path', sourceInput, 'Site path starting with / (for example /old-page/). The configured site base is stripped and a trailing slash is normalised away. Reserved routes (/admin, /api, /_astro, …) are rejected.')),
        el('div', { class: 'full' }, field('Destination', destinationInput, 'Absolute site path (/new-page/ or /?tab=1#part) or complete http(s) URL. Unsafe schemes and protocol-relative URLs are rejected.')),
        field('Status intent', statusSelect, 'Stored intent for future HTTP hosting; static HTML pages are served with HTTP 200.'),
        el('div', { class: 'full' }, field('Note (optional)', noteInput, 'Visible in this redirect manager only; not rendered into the redirect HTML.')),
        el('div', { class: 'full' }, enabledBox.label)
      );

      wrap.append(
        panel(formMode === 'edit' ? 'Edit redirect' : 'New redirect', [grid, outputLine, issuesHost], {
          subtitle:
            formMode === 'edit'
              ? 'Editing rule "' + (editing?.id ?? '') + '" in ' + CMS_PATHS.redirects + '. Existing createdAt is kept.'
              : 'New rules are added to ' + CMS_PATHS.redirects + ' in one guarded commit.',
          actions: [saveButton, cancelButton],
          testid: 'redirect-form',
        })
      );
    }

    wrap.append(buildRedirectPreviewPanel(rules));
    wrap.append(buildRedirectChainPanel(rules));
    return wrap;
  }

  /* =============================================================== sitemap tab */

  function expectedSitemapRoutes(): Array<{ path: string; url: string; project: string }> {
    const prefix = ctx.config.contentRoot.replace(/\/+$/, '') + '/';
    const base = absoluteSiteBase(ctx) || ctx.config.siteBase;
    const rows: Array<{ path: string; url: string; project: string }> = [];
    for (const page of snapshot.pages) {
      if (!page.path.startsWith(prefix)) continue;
      rows.push({
        path: page.path,
        url: liveUrlForPage(page.path, ctx.config.contentRoot, base),
        project: projectSlugFromContentPath(page.path, ctx.config.contentRoot) ?? '',
      });
    }
    rows.sort((a, b) => a.url.localeCompare(b.url) || a.path.localeCompare(b.path));
    return rows;
  }

  async function fetchSitemapState(): Promise<SitemapState> {
    const root = builtSiteRoot(ctx);
    const base = absoluteSiteBase(ctx) || ctx.config.siteBase;
    const expected = expectedSitemapRoutes().map((row) => row.url);
    if (!root) {
      return {
        phase: 'error',
        message: 'The built site root URL is not configured (ctx.siteUrl is not an http(s) URL), so the generated sitemap cannot be fetched.',
        requested: [],
        attempts: [],
        notes: [],
      };
    }
    const indexUrl = root + 'sitemap-index.xml';
    const directUrl = root + 'sitemap-0.xml';
    const robotsUrl = root + 'robots.txt';
    const requested = [indexUrl, directUrl, robotsUrl];
    const sources: SitemapSourceResult[] = [];
    const notes: string[] = [];
    const robotsPromise = fetchTextResource(robotsUrl, 9000);

    let combinedXml = '';
    let gotAny = false;
    const indexRes = await fetchTextResource(indexUrl);
    if (indexRes.ok) {
      if (looksLikeHtml(indexRes.text)) {
        sources.push({ role: 'index', url: indexUrl, ok: false, error: 'Response is HTML, not sitemap XML.', urls: 0 });
        notes.push('The response from ' + indexUrl + ' looked like an HTML page, not sitemap XML. The site may not be deployed yet.');
      } else {
        const locs = parseSitemapUrls(indexRes.text);
        const isIndex =
          /<sitemapindex[\s>]/i.test(indexRes.text) ||
          (locs.length > 0 && locs.every((loc) => /\.xml(?:[?#]|$)/i.test(loc)));
        if (isIndex) {
          sources.push({ role: 'index', url: indexUrl, ok: true, xml: indexRes.text, urls: locs.length });
          const childUrls: string[] = [];
          const rootParsed = new URL(root);
          for (const loc of locs) {
            if (childUrls.length >= 5) {
              notes.push('The sitemap index lists more than 5 child sitemaps; only the first 5 are fetched.');
              break;
            }
            let resolved: URL;
            try {
              resolved = new URL(loc, root);
            } catch {
              notes.push('Skipped a child sitemap with an invalid URL: ' + loc);
              continue;
            }
            if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
            if (resolved.origin !== rootParsed.origin) {
              notes.push('Skipped cross-origin child sitemap: ' + loc);
              continue;
            }
            if (!childUrls.includes(resolved.href)) childUrls.push(resolved.href);
          }
          if (!childUrls.length) notes.push('The sitemap index listed no fetchable same-origin child sitemaps.');
          for (const childUrl of childUrls) {
            const childRes = await fetchTextResource(childUrl);
            if (childRes.ok && !looksLikeHtml(childRes.text)) {
              sources.push({ role: 'child', url: childUrl, ok: true, xml: childRes.text, urls: parseSitemapUrls(childRes.text).length });
              combinedXml += (combinedXml ? '\n' : '') + childRes.text;
              gotAny = true;
            } else {
              const error = childRes.ok ? 'Response is HTML, not sitemap XML.' : childRes.error;
              sources.push({ role: 'child', url: childUrl, ok: false, error, urls: 0 });
            }
          }
        } else {
          sources.push({ role: 'direct', url: indexUrl, ok: true, xml: indexRes.text, urls: locs.length });
          combinedXml = indexRes.text;
          gotAny = true;
        }
      }
    } else {
      sources.push({ role: 'index', url: indexUrl, ok: false, error: indexRes.error, urls: 0 });
    }

    if (!gotAny) {
      const directRes = await fetchTextResource(directUrl);
      if (directRes.ok && !looksLikeHtml(directRes.text)) {
        sources.push({ role: 'direct', url: directUrl, ok: true, xml: directRes.text, urls: parseSitemapUrls(directRes.text).length });
        combinedXml = directRes.text;
        gotAny = true;
      } else {
        sources.push({
          role: 'direct',
          url: directUrl,
          ok: false,
          error: directRes.ok ? 'Response is HTML, not sitemap XML.' : directRes.error,
          urls: 0,
        });
      }
    }

    const robotsRes = await robotsPromise;
    const robots: RobotsResult = robotsRes.ok
      ? { url: robotsUrl, ok: true, text: robotsRes.text }
      : { url: robotsUrl, ok: false, error: robotsRes.error };

    if (!gotAny) {
      const failures = sources
        .filter((source) => !source.ok)
        .map((source) => source.url + ' (' + (source.error ?? 'failed') + ')')
        .join('; ');
      return {
        phase: 'error',
        message:
          'Could not fetch the generated sitemap from ' +
          root +
          ': ' +
          failures +
          '. This is a static GitHub Pages site, so sitemap XML is produced at build time and only exists after a successful deploy; browser fetches can also fail because of CORS or being offline. Local expected routes are shown below.',
        requested,
        attempts: sources,
        notes,
      };
    }

    return {
      phase: 'done',
      fetchedAt: new Date().toISOString(),
      requested,
      sources,
      inspection: inspectSitemap(combinedXml, expected, base),
      expected,
      robots,
      notes,
    };
  }

  async function runSitemapInspect(): Promise<void> {
    const root = builtSiteRoot(ctx);
    if (!root) return;
    const token = ++sitemapToken;
    sitemapState = { phase: 'loading', requested: [root + 'sitemap-index.xml', root + 'sitemap-0.xml', root + 'robots.txt'] };
    if (host.isConnected && activeTab === 'sitemap') renderActiveTab();
    const next = await fetchSitemapState();
    if (token !== sitemapToken) return;
    sitemapState = next;
    if (!host.isConnected) return;
    if (activeTab === 'sitemap') renderActiveTab();
  }

  function buildExpectedRoutesPanel(): HTMLElement {
    const expectedRows = expectedSitemapRoutes();
    const projectCounts = new Map<string, number>();
    for (const row of expectedRows) {
      const key = row.project || '(site)';
      projectCounts.set(key, (projectCounts.get(key) ?? 0) + 1);
    }
    const countText =
      expectedRows.length +
      ' expected URL(s) from ' +
      snapshot.pages.length +
      ' snapshot page(s)' +
      (projectCounts.size
        ? ': ' +
          [...projectCounts.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([key, count]) => key + ' ' + count)
            .join(', ')
        : '') +
      '. The admin console /admin is intentionally removed from the sitemap by the build hook; static redirect pages generated from redirects.json are not added to the sitemap.';
    const rows = expectedRows.map((row) => [
      el('span', { class: 'ad-studio-path', text: row.url }),
      el('span', { class: 'ad-studio-path', text: row.path }),
      el('span', { text: row.project || 'Site' }),
    ]);
    return el(
      'div',
      { class: 'ad-studio-stack', 'data-testid': 'sitemap-expected' },
      el('p', { class: 'ad-studio-muted', text: countText }),
      table(['Expected live URL', 'Content page', 'Project'], rows, {
        testid: 'sitemap-expected-table',
        empty: 'No content pages were found under ' + ctx.config.contentRoot + '.',
      })
    );
  }

  function buildSitemapDonePanels(done: SitemapDone): HTMLElement[] {
    const panels: HTMLElement[] = [];
    const inspection = done.inspection;

    const resultChildren: HTMLElement[] = [];
    if (inspection.missing.length) {
      resultChildren.push(
        el(
          'div',
          { class: 'ad-studio-stack', 'data-testid': 'sitemap-missing' },
          notice(
            'Missing from the generated sitemap: ' +
              inspection.missing.length +
              ' expected URL(s). Commit/publish those pages and wait for the Pages build, or check the latest build log if the sitemap is stale.',
            'warn'
          ),
          ...inspection.missing.map((url) => el('span', { class: 'ad-studio-path', text: url }))
        )
      );
    }
    if (inspection.stale.length) {
      resultChildren.push(
        el(
          'div',
          { class: 'ad-studio-stack', 'data-testid': 'sitemap-stale' },
          notice(
            'Listed in the sitemap but not matching a current content page: ' +
              inspection.stale.length +
              ' URL(s). The deployed sitemap may come from an older commit or another source.',
            'warn'
          ),
          ...inspection.stale.map((url) => el('span', { class: 'ad-studio-path', text: url }))
        )
      );
    }
    if (inspection.duplicates.length) {
      resultChildren.push(
        el(
          'div',
          { class: 'ad-studio-stack', 'data-testid': 'sitemap-duplicates' },
          notice('Repeated <loc> entries in the fetched sitemap: ' + inspection.duplicates.length + '.', 'warn'),
          ...inspection.duplicates.map((url) => el('span', { class: 'ad-studio-path', text: url }))
        )
      );
    }
    const staleSet = new Set(inspection.stale);
    const duplicateSet = new Set(inspection.duplicates);
    const listedRows = inspection.listed.map((url) => {
      const link = /^https?:\/\//i.test(url)
        ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: url })
        : el('span', { class: 'ad-studio-path', text: url });
      const statusCell = el(
        'div',
        { class: 'ad-studio-row' },
        staleSet.has(url) ? pill('Not in expected routes', 'warn') : pill('Matches expected route', 'ok'),
        duplicateSet.has(url) ? pill('Duplicate entry', 'info') : null
      );
      return [link, statusCell];
    });
    resultChildren.push(
      table(['Listed sitemap URL', 'Status'], listedRows, {
        testid: 'sitemap-listed',
        empty: 'The fetched sitemap did not list any URLs.',
      })
    );
    panels.push(
      panel('Sitemap inspection', resultChildren, {
        subtitle: 'Compared against ' + done.expected.length + ' expected content route(s) with inspectSitemap().',
        testid: 'sitemap-results',
      })
    );

    const robotsChildren: HTMLElement[] = [];
    const robots = done.robots;
    if (!robots) {
      robotsChildren.push(el('p', { class: 'ad-studio-muted', text: 'robots.txt is fetched together with the sitemap.' }));
    } else if (robots.ok) {
      robotsChildren.push(
        notice('Fetched ' + robots.url + ' (' + (robots.text ?? '').length + ' characters).', 'ok', 'sitemap-robots-status')
      );
      robotsChildren.push(codeBlock(robots.text && robots.text.trim() ? robots.text : '(empty robots.txt)', { testid: 'sitemap-robots' }));
    } else if (/HTTP 404\b/i.test(robots.error ?? '')) {
      robotsChildren.push(
        notice(
          'No robots.txt found at ' + robots.url + ' (' + robots.error + '). No robots.txt directives are assumed.',
          'info',
          'sitemap-robots-status'
        )
      );
    } else {
      robotsChildren.push(
        notice(
          'Could not fetch robots.txt from ' + robots.url + ': ' + (robots.error ?? 'unknown error') + '. No robots.txt directives are assumed.',
          'warn',
          'sitemap-robots-status'
        )
      );
    }
    panels.push(
      panel('robots.txt (read-only)', robotsChildren, {
        subtitle: 'Fetched from the deployed site; robots.txt is not edited in this module.',
        testid: 'sitemap-robots-panel',
      })
    );
    return panels;
  }

  function renderSitemapTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    const root = builtSiteRoot(ctx);
    wrap.append(
      notice(
        'Sitemap XML and robots.txt are fetched from the deployed site at ' +
          (root ?? '(site URL unavailable)') +
          '. The site is static (GitHub Pages), so sitemap XML is produced at build time and only exists after a successful build/deploy; browser fetches can also fail because of CORS or being offline. Expected URLs are derived from the current repository snapshot pages; the admin console /admin is intentionally excluded from the sitemap by the build hook, and static redirect pages are not added to it.',
        'info',
        'sitemap-note'
      )
    );

    const loadingNow = sitemapState.phase === 'loading';
    const inspectButton = button(
      loadingNow ? 'Inspecting…' : 'Inspect sitemap',
      () => {
        void runSitemapInspect();
      },
      {
        variant: 'primary',
        testid: 'sitemap-inspect',
        disabled: loadingNow || !root,
        title: root ? 'Fetch sitemap-index.xml / sitemap-0.xml and robots.txt from the deployed site' : 'Site URL is not configured',
      }
    );

    const siteKv = el(
      'dl',
      { class: 'ad-studio-kv' },
      el('dt', { text: 'Site origin' }),
      el('dd', { text: httpUrl(ctx.siteUrl) ?? '(not configured: ' + String(ctx.siteUrl) + ')' }),
      el('dt', { text: 'Site base' }),
      el('dd', { text: ctx.config.siteBase || '/' }),
      el('dt', { text: 'Built site root' }),
      el('dd', { text: root ?? 'Unavailable — ctx.siteUrl is not an http(s) URL' }),
      el('dt', { text: 'Sitemap URL' }),
      el('dd', { text: root ? root + 'sitemap-index.xml' : '—' }),
      el('dt', { text: 'Canonical pattern' }),
      el('dd', { text: (absoluteSiteBase(ctx) || '/') + '/<project>/<page>/' })
    );

    const statusHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'sitemap-status', role: 'status', 'aria-live': 'polite' });
    const extraPanels: HTMLElement[] = [];

    if (!root) {
      statusHost.append(
        notice(
          'Sitemap inspection is unavailable because ctx.siteUrl is missing or not an http(s) URL. Local expected routes are still shown below.',
          'warn',
          'sitemap-unavailable'
        )
      );
    } else if (sitemapState.phase === 'idle') {
      statusHost.append(
        el('p', { class: 'ad-studio-muted', text: 'Click “Inspect sitemap” to fetch the generated sitemap and robots.txt from the deployed site.' })
      );
    } else if (sitemapState.phase === 'loading') {
      statusHost.append(
        loadingState('Fetching sitemap and robots.txt from ' + root + '…', 'sitemap-loading', 'table')
      );
    } else if (sitemapState.phase === 'error') {
      statusHost.append(
        errorState(
          sitemapState.message,
          () => {
            void runSitemapInspect();
          },
          'sitemap-error'
        )
      );
      if (sitemapState.notes.length) {
        statusHost.append(notice(sitemapState.notes.join(' '), 'info', 'sitemap-notes'));
      }
      const attemptsHost = el('div', { class: 'ad-studio-list', 'data-testid': 'sitemap-attempts' });
      for (const attempt of sitemapState.attempts) {
        attemptsHost.append(
          el(
            'div',
            { class: 'ad-studio-list-item' },
            el(
              'div',
              { class: 'ad-studio-list-main' },
              el('div', { class: 'ad-studio-row' }, pill(attempt.ok ? 'Fetched' : 'Failed', attempt.ok ? 'ok' : 'err'), pill(attempt.role, 'neutral')),
              el('span', { class: 'ad-studio-path', text: attempt.url }),
              attempt.error ? el('span', { class: 'ad-studio-muted', text: attempt.error }) : null
            )
          )
        );
      }
      if (sitemapState.attempts.length) statusHost.append(attemptsHost);
    } else {
      const done = sitemapState;
      const uniqueListed = done.inspection.listed.length;
      statusHost.append(
        notice(
          'Fetched the generated sitemap at ' + formatDate(done.fetchedAt) + ' from ' + root + ' (' + done.sources.filter((source) => source.ok).length + ' source(s) fetched).',
          'ok',
          'sitemap-fetched'
        )
      );
      statusHost.append(
        el(
          'div',
          { class: 'ad-studio-stats', 'data-testid': 'sitemap-summary' },
          statCard(String(uniqueListed), 'Listed URLs', 'Unique <loc> entries fetched', 'sitemap-kpi-listed'),
          statCard(String(done.expected.length), 'Expected URLs', 'From snapshot content pages', 'sitemap-kpi-expected'),
          statCard(String(done.inspection.missing.length), 'Missing', 'Expected but not listed', 'sitemap-kpi-missing'),
          statCard(String(done.inspection.stale.length), 'Stale / extra', 'Listed but no matching page', 'sitemap-kpi-stale'),
          statCard(String(done.inspection.duplicates.length), 'Duplicates', 'Repeated <loc> entries', 'sitemap-kpi-duplicates'),
          statCard(
            String(done.sources.filter((source) => source.ok).length) + '/' + String(done.sources.length),
            'Sources fetched',
            'Index/child/direct sitemap files',
            'sitemap-kpi-sources'
          )
        )
      );
      const sourceList = el('div', { class: 'ad-studio-list', 'data-testid': 'sitemap-sources' });
      for (const source of done.sources) {
        sourceList.append(
          el(
            'div',
            { class: 'ad-studio-list-item' },
            el(
              'div',
              { class: 'ad-studio-list-main' },
              el(
                'div',
                { class: 'ad-studio-row' },
                pill(source.ok ? 'Fetched' : 'Failed', source.ok ? 'ok' : 'err'),
                pill(source.role, 'neutral'),
                source.ok ? el('span', { class: 'ad-studio-muted', text: source.urls + ' <loc> entr' + (source.urls === 1 ? 'y' : 'ies') }) : null
              ),
              el('span', { class: 'ad-studio-path', text: source.url }),
              source.error ? el('span', { class: 'ad-studio-muted', text: source.error }) : null
            )
          )
        );
      }
      statusHost.append(sourceList);
      if (done.notes.length) statusHost.append(notice(done.notes.join(' '), 'info', 'sitemap-notes'));
      extraPanels.push(...buildSitemapDonePanels(done));
    }

    wrap.append(
      panel('Built sitemap & robots', [siteKv, el('div', { class: 'ad-studio-toolbar' }, inspectButton), statusHost], {
        subtitle: 'Fetches sitemap-index.xml (then sitemap-0.xml if needed, plus same-origin child sitemaps up to 5) and robots.txt from the deployed site with a bounded timeout.',
        testid: 'sitemap-panel',
      })
    );
    for (const extra of extraPanels) wrap.append(extra);
    wrap.append(
      panel('Locally expected routes', [buildExpectedRoutesPanel()], {
        subtitle: 'Real routes derived from snapshot pages with liveUrlForPage(); used as the comparison set for the fetched sitemap.',
        testid: 'sitemap-expected-panel',
      })
    );
    return wrap;
  }

  /* ============================================================ navigation tab */

  function navigationProjects(): string[] {
    const set = new Set<string>();
    for (const project of ctx.projects) if (project?.slug) set.add(project.slug);
    const prefix = ctx.config.contentRoot.replace(/\/+$/, '') + '/';
    for (const page of snapshot.pages) {
      if (!page.path.startsWith(prefix)) continue;
      const slug = projectSlugFromContentPath(page.path, ctx.config.contentRoot);
      if (slug) set.add(slug);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }

  function renderNavigationTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    wrap.append(
      notice(
        'Starlight autogenerates the sidebar from folders: astro.config.mjs projectSidebar() builds one collapsed group per directory under ' +
          ctx.config.contentRoot +
          ', labelled and ordered from ' +
          ctx.config.projectsFile +
          ' (' +
          ctx.config.presetsFile +
          ' stores editor presets, not sidebars). This inspector is deterministic from page frontmatter (sidebar.hidden, sidebar.order, index.mdx) on the repository snapshot; it does not fetch or render the deployed HTML sidebar. Missing index pages are info suggestions; hidden pages are informational. Broken-link checks live in Health & graph.',
        'info',
        'navigation-note'
      )
    );

    const projects = navigationProjects();
    if (navProject && !projects.includes(navProject)) navProject = '';
    const projectSelect = selectInput(
      [
        ['', 'All projects'],
        ...projects.map((slug) => {
          const found = ctx.projects.find((project) => project.slug === slug);
          return [slug, found ? found.name + ' (' + slug + ')' : slug] as [string, string];
        }),
      ],
      { value: navProject, testid: 'navigation-project', label: 'Filter navigation inspection by project' }
    );
    projectSelect.addEventListener('change', () => {
      navProject = projectSelect.value;
      renderActiveTab();
    });
    const refreshButton = button('Refresh snapshot', () => void refreshSnapshot(refreshButton), { testid: 'navigation-refresh' });

    let inspection: NavigationInspection;
    try {
      inspection = inspectNavigation(snapshot.pages, {
        contentRoot: ctx.config.contentRoot,
        ...(navProject ? { projectSlug: navProject } : {}),
        siteBase: ctx.config.siteBase,
      });
    } catch (err) {
      wrap.append(errorState(studioErrorMessage(err, 'Navigation inspection'), () => renderActiveTab(), 'navigation-error'));
      return wrap;
    }

    const routeByPath = new Map(inspection.routes.map((route) => [route.path, route]));
    const pagePathSet = new Set(snapshot.pages.map((page) => page.path));
    const issueCounts: Record<string, number> = { error: 0, warning: 0, info: 0 };
    for (const issue of inspection.issues) issueCounts[issue.severity] = (issueCounts[issue.severity] ?? 0) + 1;

    const stats = el(
      'div',
      { class: 'ad-studio-stats', 'data-testid': 'navigation-summary' },
      statCard(String(inspection.routes.length), 'Routes in scope', navProject ? 'Project: ' + navProject : 'All content pages', 'navigation-kpi-routes'),
      statCard(String(inspection.routes.filter((route) => route.hidden).length), 'Hidden pages', 'sidebar.hidden: true', 'navigation-kpi-hidden'),
      statCard(String(inspection.duplicates.length), 'Duplicate URLs', 'Two pages build to the same URL', 'navigation-kpi-duplicates'),
      statCard(String(issueCounts.error ?? 0), 'Errors', 'Blocking navigation problems', 'navigation-kpi-errors'),
      statCard(String(issueCounts.warning ?? 0), 'Warnings', 'Duplicate routes/orders, invalid YAML', 'navigation-kpi-warnings'),
      statCard(String(issueCounts.info ?? 0), 'Suggestions', 'Hidden pages and missing index pages', 'navigation-kpi-info')
    );

    const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'navigation-list' });
    if (!inspection.issues.length) {
      listHost.append(
        emptyState(
          'Navigation checks are clean',
          'No hidden-page, duplicate-route, duplicate-order, invalid-frontmatter or missing-index issues were found in this scope.',
          [],
          'navigation-empty'
        )
      );
    } else {
      for (const severity of ['error', 'warning', 'info'] as const) {
        const group = inspection.issues.filter((issue) => issue.severity === severity);
        if (!group.length) continue;
        listHost.append(el('h3', { class: 'ad-studio-panel-title', text: (SEVERITY_LABEL[severity] ?? severity) + 's (' + group.length + ')' }));
        for (const issue of group) {
          const route = issue.path ? routeByPath.get(issue.path) : undefined;
          const exists = Boolean(issue.path && pagePathSet.has(issue.path));
          const main = el(
            'div',
            { class: 'ad-studio-list-main' },
            el(
              'div',
              { class: 'ad-studio-row' },
              pill(SEVERITY_LABEL[issue.severity] ?? issue.severity, severityTone(issue.severity)),
              pill(issue.code, 'neutral'),
              issue.path ? el('span', { class: 'ad-studio-path', text: issue.path }) : null
            ),
            route
              ? el(
                  'span',
                  { class: 'ad-studio-list-meta' },
                  el('span', { text: 'Route: ' + route.url }),
                  el('span', { text: route.hidden ? 'Hidden from sidebar' : 'Visible in sidebar' }),
                  el('span', { text: route.project ? 'Project: ' + route.project : 'Site scope' })
                )
              : null,
            el('p', { class: 'ad-studio-muted', text: issue.message }),
            issue.path && !exists
              ? el('span', { class: 'ad-studio-muted', text: 'Suggested path only — this page does not exist in the snapshot yet.' })
              : null
          );
          const actions = el('div', { class: 'ad-studio-list-actions' });
          if (issue.path && exists) {
            const targetPath = issue.path;
            actions.append(
              button('Open page', () => void ctx.openPage(targetPath), { testid: 'navigation-open-page' }),
              button('Edit metadata', () => openMetaForPath(targetPath), { testid: 'navigation-edit-meta' })
            );
          }
          listHost.append(
            el(
              'div',
              {
                class: 'ad-studio-list-item',
                'data-testid': 'navigation-item',
                'data-severity': issue.severity,
                'data-code': issue.code,
              },
              main,
              exists ? actions : null
            )
          );
        }
      }
    }

    wrap.append(
      panel('Navigation checks', [el('div', { class: 'ad-studio-toolbar' }, projectSelect, refreshButton), stats, listHost], {
        subtitle: 'Checks inferred from frontmatter: hidden pages, duplicate routes, duplicate sidebar.order per folder, invalid frontmatter and missing index overview pages.',
        testid: 'navigation-panel',
      })
    );

    const inventory = el('div', { class: 'ad-studio-stack', 'data-testid': 'navigation-inventory' });
    if (inspection.duplicates.length) {
      inventory.append(
        el(
          'div',
          { class: 'ad-studio-stack', 'data-testid': 'navigation-duplicates' },
          notice('Duplicate live URLs: ' + inspection.duplicates.join(', '), 'warn')
        )
      );
    }
    const duplicateLower = new Set(inspection.duplicates.map((url) => url.toLowerCase()));
    const sortedRoutes = inspection.routes
      .slice()
      .sort(
        (a, b) =>
          (a.project || '~').localeCompare(b.project || '~') ||
          a.url.localeCompare(b.url) ||
          a.path.localeCompare(b.path)
      );
    const routeRows = sortedRoutes.map((route) => {
      const absoluteUrl = expectedUrlForPage(ctx, route.path);
      const link = httpUrl(absoluteUrl)
        ? el('a', { href: absoluteUrl, target: '_blank', rel: 'noopener noreferrer', text: route.url })
        : el('span', { class: 'ad-studio-path', text: route.url });
      const sidebarCell = el(
        'div',
        { class: 'ad-studio-row' },
        route.hidden ? pill('Hidden', 'warn') : pill('Visible', 'ok'),
        duplicateLower.has(route.url.toLowerCase()) ? pill('Duplicate URL', 'err') : null
      );
      const actionCell = el(
        'div',
        { class: 'ad-studio-row' },
        button('Open', () => void ctx.openPage(route.path), { testid: 'navigation-route-open' }),
        button('SEO', () => openMetaForPath(route.path), { testid: 'navigation-route-seo' })
      );
      return [
        el('span', { text: route.project || 'Site' }),
        link,
        el('span', { class: 'ad-studio-path', text: route.path }),
        sidebarCell,
        actionCell,
      ];
    });
    inventory.append(
      table(['Project', 'Route URL', 'Page path', 'Sidebar', 'Actions'], routeRows, {
        testid: 'navigation-routes',
        empty: 'No content routes are in scope.',
      })
    );
    wrap.append(
      panel('Route inventory', [inventory], {
        subtitle:
          inspection.routes.length +
          ' route(s) under ' +
          ctx.config.contentRoot +
          (navProject ? ' for project ' + navProject : '') +
          '. Sidebar visibility comes from page frontmatter; built sidebar output is not fetched or fabricated.',
        testid: 'navigation-inventory-panel',
      })
    );
    return wrap;
  }

  /* ================================================================== commands */

  ctx.registerCommands([
    {
      id: 'seo-metadata-editor',
      title: 'SEO: Edit page metadata',
      category: 'SEO',
      keywords: ['seo', 'meta', 'title', 'description', 'canonical', 'og', 'twitter'],
      run: () => {
        switchTab('meta');
      },
    },
    {
      id: 'seo-run-checks',
      title: 'SEO: Run repository SEO checks',
      category: 'SEO',
      keywords: ['seo', 'audit', 'checks', 'duplicate', 'canonical'],
      run: () => {
        switchTab('checks');
      },
    },
    {
      id: 'seo-new-redirect',
      title: 'SEO: New redirect rule',
      category: 'SEO',
      keywords: ['seo', 'redirect', 'url', 'urls'],
      permission: 'manage_config',
      run: () => {
        redirectForm = { mode: 'create' };
        redirectStatus = null;
        clearTopNotice();
        switchTab('redirects');
      },
    },
    {
      id: 'seo-inspect-sitemap',
      title: 'SEO: Inspect generated sitemap',
      category: 'SEO',
      keywords: ['seo', 'sitemap', 'robots', 'xml'],
      run: () => {
        if (sitemapState.phase !== 'loading') sitemapState = { phase: 'idle' };
        switchTab('sitemap');
      },
    },
    {
      id: 'seo-inspect-navigation',
      title: 'SEO: Inspect navigation and routes',
      category: 'SEO',
      keywords: ['seo', 'navigation', 'sidebar', 'routes', 'index'],
      run: () => {
        switchTab('navigation');
      },
    },
  ]);

  /* ------------------------------------------------------------- active tab */
  function renderActiveTab(): void {
    for (const [id] of TABS) {
      const tabButton = tabButtons[id];
      const selected = id === activeTab;
      tabButton.classList.toggle('is-active', selected);
      tabButton.setAttribute('aria-selected', selected ? 'true' : 'false');
    }
    metaEditorHost = null;
    metaStatusHost = null;
    metaFormApi = null;
    let content: HTMLElement;
    if (activeTab === 'meta') content = renderMetaTab();
    else if (activeTab === 'checks') content = renderChecksTab();
    else if (activeTab === 'redirects') content = renderRedirectsTab();
    else if (activeTab === 'sitemap') content = renderSitemapTab();
    else content = renderNavigationTab();
    bodyHost.replaceChildren(content);
    if (activeTab === 'meta') {
      const pendingPath = metaPath;
      if (pendingPath && metaLoaded?.path !== pendingPath && !metaLoading && metaAttemptPath !== pendingPath) {
        // Defer one macrotask: during the initial render the shell has not attached host yet.
        setTimeout(() => {
          if (!host.isConnected || activeTab !== 'meta' || metaPath !== pendingPath) return;
          if (metaLoading || metaAttemptPath === pendingPath || metaLoaded?.path === pendingPath) return;
          void loadMetaPage(pendingPath, false);
        }, 0);
      }
    } else if (activeTab === 'sitemap' && sitemapState.phase === 'idle' && builtSiteRoot(ctx)) {
      void runSitemapInspect();
    }
  }

  host.replaceChildren(root);
  renderActiveTab();
}
