/*
 * Studio module: Publishing & deployments (Phase 7).
 *
 * Operational dashboard built only from real GitHub data: commits, Actions
 * workflow runs and jobs, Pages builds/info, deployments, pull requests and
 * the `.docs-cms/schedule.json` queue. Missing token permissions are reported
 * per section with inline notices instead of failing the module. Nothing here
 * fabricates statuses, logs or deployment URLs.
 */
import type { StudioContext, StudioSnapshot } from './types.ts';
import {
  CMS_PATHS,
  type CommandItem,
  type DeploymentInfo,
  type PagesBuildInfo,
  type ScheduleData,
  type ScheduleEntry,
  type WorkflowInfo,
  type WorkflowJobInfo,
  type WorkflowRunInfo,
  type PublishingState,
} from '../../../lib/cms/models.ts';
import type { CommitSummary, PagesInfo, PullRequestInfo } from '../../../lib/editor/github.ts';
import { GitHubError } from '../../../lib/editor/github.ts';
import type { JsonRead } from '../../../lib/cms/store.ts';
import {
  assertPermission,
  createStore,
  permissionIssue,
  readSchedule,
  safeCall,
  studioErrorMessage,
} from './data.ts';
import {
  button,
  codeBlock,
  el,
  emptyState,
  errorState,
  field,
  formatDate,
  loadingState,
  moduleHeader,
  notice,
  panel,
  pill,
  selectInput,
  shortSha,
  textArea,
  textInput,
  type Tone,
} from './ui.ts';
import {
  buildPreviewStatus,
  buildPublishingDashboard,
  describeWorkflowJob,
  failedWorkflowSteps,
  formatDurationMs,
  isSafePreviewBranchName,
  mapDeploymentState,
  mapPagesBuildState,
  mapRunState,
  suggestPreviewBranchName,
  type PreviewState,
  type PreviewStatusInfo,
  type PublishingDashboard,
  type PublishingRunSummary,
  type RunState,
} from '../../../lib/cms/publishing.ts';
import {
  SCHEDULE_FALLBACK,
  addScheduleEntry,
  dueScheduleEntries,
  removeScheduleEntry,
  scheduleSummary,
  upcomingScheduleEntries,
  validateScheduleData,
  validateSchedulePath,
  type ScheduleEntryInput,
} from '../../../lib/cms/schedule.ts';
/* ------------------------------------------------------------- local types */

type TabId = 'overview' | 'runs' | 'previews' | 'schedule';

interface Loaded<T> {
  ok: boolean;
  value: T;
  error: string | null;
}

interface LoadedData {
  commits: Loaded<CommitSummary[]>;
  runs: Loaded<WorkflowRunInfo[]>;
  deployments: Loaded<DeploymentInfo[]>;
  pagesBuild: Loaded<PagesBuildInfo | null>;
  pagesInfo: Loaded<PagesInfo | null>;
  workflows: Loaded<WorkflowInfo[]>;
  pullRequests: Loaded<PullRequestInfo[]>;
  schedule: Loaded<JsonRead<ScheduleData>>;
  snapshot: Loaded<StudioSnapshot>;
  loadedAt: string;
}

type JobsCacheEntry =
  | { status: 'loading' }
  | { status: 'ok'; jobs: WorkflowJobInfo[] }
  | { status: 'error'; error: string };

const TABS: ReadonlyArray<readonly [TabId, string]> = [
  ['overview', 'Overview'],
  ['runs', 'Workflow runs'],
  ['previews', 'Preview deployments'],
  ['schedule', 'Scheduled publishing'],
];

const RESERVED_BRANCHES = new Set(['main', 'master', 'gh-pages', 'head']);

/* -------------------------------------------------------------- pure helpers */

function httpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function linkEl(
  label: string,
  href: string,
  options: { testid?: string; class?: string; title?: string } = {}
): HTMLAnchorElement {
  return el('a', {
    class: options.class ?? 'ad-btn ghost small',
    href,
    target: '_blank',
    rel: 'noopener noreferrer',
    text: label,
    title: options.title ?? null,
    'data-testid': options.testid ?? null,
  });
}

function safeLink(
  label: string,
  href: string | null | undefined,
  options: { testid?: string; class?: string; title?: string } = {}
): HTMLAnchorElement | null {
  const url = httpUrl(href);
  return url ? linkEl(label, url, options) : null;
}

/** Absolute site root derived from config (site origin + Pages base path). */
function absoluteSiteUrl(ctx: StudioContext): string | null {
  const base = typeof ctx.siteUrl === 'string' ? ctx.siteUrl.trim().replace(/\/+$/, '') : '';
  const siteBase = typeof ctx.config.siteBase === 'string' ? ctx.config.siteBase.trim() : '';
  if (/^https?:\/\//i.test(siteBase)) return siteBase.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) return null;
  const suffix = siteBase ? '/' + siteBase.replace(/^\/+|\/+$/g, '') : '';
  return base + suffix;
}

function firstLine(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const line = value.split(/\r?\n/)[0] ?? '';
  return line.trim();
}

function emptySnapshot(): StudioSnapshot {
  return { loadedAt: '', pages: [], imagePaths: [], images: [], headSha: '' };
}

function toneForPublishingState(state: PublishingState): Tone {
  switch (state) {
    case 'published':
    case 'build-success':
      return 'ok';
    case 'building':
    case 'build-pending':
      return 'info';
    case 'local-draft':
    case 'saved-draft':
      return 'warn';
    case 'build-failed':
      return 'err';
    default:
      return 'neutral';
  }
}

function toneForRunState(state: RunState): Tone {
  switch (state) {
    case 'success':
      return 'ok';
    case 'running':
    case 'pending':
      return 'info';
    case 'failure':
      return 'err';
    case 'cancelled':
      return 'warn';
    default:
      return 'neutral';
  }
}

function toneForDeploymentState(state: string): Tone {
  switch (mapDeploymentState(state)) {
    case 'success':
      return 'ok';
    case 'in_progress':
    case 'queued':
      return 'info';
    case 'failure':
      return 'err';
    default:
      return 'neutral';
  }
}

function toneForPagesState(status: string): Tone {
  switch (mapPagesBuildState(status)) {
    case 'success':
      return 'ok';
    case 'building':
    case 'pending':
      return 'info';
    case 'failure':
      return 'err';
    default:
      return 'neutral';
  }
}

function toneForPreviewState(state: PreviewState): Tone {
  switch (state) {
    case 'ready':
    case 'built':
      return 'ok';
    case 'building':
      return 'info';
    case 'failed':
      return 'err';
    case 'cancelled':
      return 'warn';
    default:
      return 'neutral';
  }
}

function previewStateLabel(state: PreviewState): string {
  switch (state) {
    case 'ready':
      return 'ready';
    case 'built':
      return 'built (artifact)';
    case 'building':
      return 'building';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    case 'unavailable':
      return 'unavailable';
    case 'closed':
      return 'closed';
    default:
      return String(state);
  }
}

function previewStatusDetail(info: PreviewStatusInfo): string {
  const parts: string[] = [];
  if (info.deployState) parts.push('deployment: ' + info.deployState);
  if (info.runId !== undefined) {
    parts.push(
      'preview run' +
        (info.runNumber ? ' #' + info.runNumber : '') +
        ': ' +
        (info.runConclusion || info.runState || 'unknown')
    );
  }
  const suffix = parts.length ? ' ' + parts.join(' · ') : '';
  switch (info.previewState) {
    case 'ready':
      return 'Verified preview deployment with a real environment URL.' + suffix;
    case 'built':
      return 'Preview build succeeded and uploaded a downloadable artifact. This workflow does not deploy a live URL — open the preview run on GitHub to download the artifact.' + suffix;
    case 'building':
      return 'Preview build or preview deployment is queued or in progress.' + suffix;
    case 'failed':
      return 'Preview build or preview deployment failed. Open the run on GitHub for job and step details.' + suffix;
    case 'cancelled':
      return 'Preview build was cancelled.' + suffix;
    case 'closed':
      return 'Pull request is ' + (info.state || 'closed') + '; preview status is historical.' + suffix;
    default:
      return 'No preview workflow run or preview deployment is available for this pull request yet (or the token lacks Actions: read / Deployments: read).' + suffix;
  }
}

function deploymentEnvironmentUrl(deployment: DeploymentInfo): string | null {
  const direct = httpUrl(deployment.environmentUrl);
  if (direct) return direct;
  for (const status of Array.isArray(deployment.statuses) ? deployment.statuses : []) {
    const url = httpUrl(status?.environmentUrl);
    if (url) return url;
  }
  return null;
}

function deploymentDetails(deployment: DeploymentInfo): HTMLElement {
  const envUrl = deploymentEnvironmentUrl(deployment);
  const description = (deployment.latestDescription || deployment.description || '').trim();
  return el(
    'dl',
    { class: 'ad-studio-kv' },
    el('dt', { text: 'Environment' }),
    el('dd', { text: deployment.environment || '—' }),
    el('dt', { text: 'State' }),
    el('dd', {}, pill(deployment.latestState || 'unknown', toneForDeploymentState(deployment.latestState))),
    el('dt', { text: 'Commit' }),
    el('dd', { class: 'ad-studio-mono', text: shortSha(deployment.sha) + (deployment.ref ? ' · ' + deployment.ref : '') }),
    el('dt', { text: 'Creator' }),
    el('dd', { text: deployment.creator || '—' }),
    el('dt', { text: 'Updated' }),
    el('dd', { text: formatDate(deployment.updatedAt || deployment.createdAt) }),
    description ? el('dt', { text: 'Description' }) : null,
    description ? el('dd', { text: description }) : null,
    envUrl ? el('dt', { text: 'Environment URL' }) : null,
    envUrl ? el('dd', {}, safeLink(envUrl, envUrl, { testid: 'publishing-env-url' })) : null
  );
}

function previewPullRequestBody(): string {
  return [
    'Preview build workflow will attach a downloadable build artifact to this pull request.',
    '',
    'Opened from Documentation Studio. The Preview build workflow (.github/workflows/preview.yml) runs on pull requests and uploads the built site (dist) as a downloadable artifact named preview-pr-<number>. It does not deploy to production.',
    '',
    'Push commits to this branch to update the preview.',
  ].join('\n');
}

/** Convert a Date to the local `YYYY-MM-DDTHH:mm` value used by datetime-local inputs. */
function toLocalDateTimeValue(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    date.getFullYear() +
    '-' +
    pad(date.getMonth() + 1) +
    '-' +
    pad(date.getDate()) +
    'T' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes())
  );
}

function previewCreateErrorMessage(error: unknown): string {
  const scope = 'Preview pull request — Requires Contents: write and Pull requests: write';
  if (error instanceof GitHubError) {
    if (error.kind === 'forbidden') return studioErrorMessage(error, scope);
    if (error.kind === 'not_found') {
      return (
        'Preview pull request — Requires Contents: write and Pull requests: write; the base branch or repository could not be found on GitHub. ' +
        error.message
      );
    }
    if (error.kind === 'conflict') {
      return (
        'GitHub rejected the branch or pull request (' +
        (error.status || 422) +
        '). The branch may already exist, or the preview branch may have no commits ahead of the base branch yet — push a commit to the preview branch or choose a different branch name. ' +
        error.message
      );
    }
  }
  return studioErrorMessage(error, scope);
}

/* ---------------------------------------------------------------- data load */

async function loadSection<T>(scope: string, load: () => Promise<T>, fallback: T): Promise<Loaded<T>> {
  const result = await safeCall(Promise.resolve().then(load), scope);
  return result.ok
    ? { ok: true, value: result.value, error: null }
    : { ok: false, value: fallback, error: result.error };
}

async function loadAll(ctx: StudioContext): Promise<LoadedData> {
  const [
    commits,
    runs,
    deployments,
    pagesBuild,
    pagesInfo,
    workflows,
    pullRequests,
    schedule,
    snapshot,
  ] = await Promise.all([
    loadSection('Commits — Requires Contents: read', () => ctx.client.listCommits({ limit: 15 }), [] as CommitSummary[]),
    loadSection('Workflow runs — Requires Actions: read', () => ctx.client.listWorkflowRuns({ perPage: 20 }), [] as WorkflowRunInfo[]),
    loadSection(
      'Deployments — Requires Deployments: read',
      () => ctx.client.listDeployments({ perPage: 10 }),
      [] as DeploymentInfo[]
    ),
    loadSection('Pages build — Requires Pages: read', () => ctx.client.getLatestPagesBuild(), null as PagesBuildInfo | null),
    loadSection('Pages info — Requires Pages: read', () => ctx.client.getPagesInfo(), null as PagesInfo | null),
    loadSection('Workflows — Requires Actions: read', () => ctx.client.listWorkflows(), [] as WorkflowInfo[]),
    loadSection(
      'Pull requests — Requires Pull requests: read',
      () => ctx.client.listPullRequests({ state: 'all', perPage: 15 }),
      [] as PullRequestInfo[]
    ),
    loadSection(
      'Schedule queue — Requires Contents: read',
      () => readSchedule(ctx),
      { data: SCHEDULE_FALLBACK, sha: null, exists: false } as JsonRead<ScheduleData>
    ),
    loadSection('Repository snapshot — Requires Contents: read', () => ctx.getSnapshot(), emptySnapshot()),
  ]);
  return {
    commits,
    runs,
    deployments,
    pagesBuild,
    pagesInfo,
    workflows,
    pullRequests,
    schedule,
    snapshot,
    loadedAt: new Date().toISOString(),
  };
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

function sectionErrorNotices(items: Array<[string, Loaded<unknown>]>): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const [key, item] of items) {
    if (!item.ok && item.error) out.push(notice(item.error, 'warn', 'publishing-error-' + key));
  }
  return out;
}

/* ----------------------------------------------------------------- render */

export async function render(host: HTMLElement, ctx: StudioContext): Promise<void> {
  host.replaceChildren(loadingState('Loading publishing and deployment data…', 'publishing-loading'));

  let data: LoadedData;
  try {
    data = await loadAll(ctx);
  } catch (err) {
    host.replaceChildren(
      errorState(studioErrorMessage(err, 'Publishing & deployments'), () => void render(host, ctx), 'publishing-fatal-error')
    );
    return;
  }

  /* ----------------------------------------------------- per-render state */
  let activeTab: TabId = 'overview';
  let reloading = false;
  const locks = new Set<string>();
  const expandedRuns = new Set<number>();
  const jobsCache = new Map<number, JobsCacheEntry>();
  const runFilter = { query: '', workflow: 'all', status: 'all' };
  let runsActionError: string | null = null;
  let runsActionNotice: string | null = null;
  let runsErrorSlot: HTMLElement | null = null;
  let runsNoticeSlot: HTMLElement | null = null;

  const statusNoticeSlot = el('div', { 'data-testid': 'publishing-status', class: 'ad-studio-stack' });

  function setStatusNotice(tone: Tone | null, text: string | null): void {
    statusNoticeSlot.replaceChildren(text && tone ? notice(text, tone, 'publishing-status-notice') : '');
  }

  function findDeployWorkflow(): WorkflowInfo | null {
    const list = data.workflows.value;
    return (
      list.find((workflow) => workflow.path.toLowerCase().endsWith('deploy.yml')) ??
      list.find((workflow) => workflow.path.toLowerCase().endsWith('deploy.yaml')) ??
      list.find((workflow) => /deploy/i.test(workflow.name)) ??
      null
    );
  }

  function siteUrlFor(dashboard?: PublishingDashboard): string | null {
    if (dashboard) {
      const fromDashboard = httpUrl(dashboard.links.siteUrl);
      if (fromDashboard) return fromDashboard;
    }
    return (
      httpUrl(data.pagesInfo.value?.htmlUrl) ??
      httpUrl(data.pagesBuild.value?.url) ??
      absoluteSiteUrl(ctx)
    );
  }

  function previewStatuses(): PreviewStatusInfo[] {
    return buildPreviewStatus({
      pullRequests: data.pullRequests.value,
      runs: data.runs.value,
      deployments: data.deployments.value,
      siteBase: absoluteSiteUrl(ctx) ?? '',
    });
  }

  function buildDashboardModel(previews: PreviewStatusInfo[]): PublishingDashboard {
    return buildPublishingDashboard({
      commits: data.commits.value,
      runs: data.runs.value,
      deployments: data.deployments.value,
      pagesBuild: data.pagesBuild.ok ? data.pagesBuild.value : null,
      workflows: data.workflows.value,
      schedule: data.schedule.value.data.entries,
      previews,
      now: new Date(),
    });
  }

  function repoLinks(dashboard: PublishingDashboard): { actions: string | null; deployments: string | null; repo: string | null; site: string | null } {
    const repo = httpUrl(dashboard.links.repoUrl) ?? httpUrl(ctx.repoUrl);
    const actions = httpUrl(dashboard.links.actionsUrl) ?? httpUrl(ctx.actionsUrl) ?? (repo ? repo + '/actions' : null);
    const deployments = httpUrl(dashboard.links.deploymentsUrl) ?? (repo ? repo + '/deployments' : null);
    return { actions, deployments, repo, site: siteUrlFor(dashboard) };
  }

  function syncRunsMessages(): void {
    if (runsErrorSlot) {
      const parts: Array<{ text: string; tone: Tone }> = [];
      if (data.runs.error) parts.push({ text: data.runs.error, tone: 'warn' });
      if (data.workflows.error) parts.push({ text: data.workflows.error, tone: 'warn' });
      if (runsActionError) parts.push({ text: runsActionError, tone: 'err' });
      runsErrorSlot.replaceChildren(
        parts.length
          ? el(
              'div',
              { class: 'ad-studio-stack', 'data-testid': 'workflow-runs-error' },
              ...parts.map((part) => notice(part.text, part.tone))
            )
          : ''
      );
    }
    if (runsNoticeSlot) {
      runsNoticeSlot.replaceChildren(
        runsActionNotice ? notice(runsActionNotice, 'ok', 'workflow-runs-notice') : ''
      );
    }
  }

  async function loadJobs(runId: number): Promise<void> {
    jobsCache.set(runId, { status: 'loading' });
    const result = await safeCall(ctx.client.listWorkflowRunJobs(runId), 'Workflow jobs — Requires Actions: read');
    if (result.ok) jobsCache.set(runId, { status: 'ok', jobs: result.value });
    else jobsCache.set(runId, { status: 'error', error: result.error });
  }

  /* ------------------------------------------------------------- shell DOM */
  const root = el('div', { class: 'ad-studio-stack' });

  const headerActions: HTMLElement[] = [
    button(
      'Refresh',
      () => {
        ctx.setStatus('idle', 'Refreshing publishing data…');
        void ctx.refresh();
      },
      { testid: 'publishing-refresh', title: 'Reload publishing data from GitHub' }
    ),
  ];
  const headerActionsDeploy = safeLink('Deploy workflow', ctx.actionsUrl, { testid: 'publishing-link-actions' });
  if (headerActionsDeploy) headerActions.push(headerActionsDeploy);
  const headerSite = safeLink('Open site', siteUrlFor(), { testid: 'publishing-link-site' });
  if (headerSite) headerActions.push(headerSite);

  const header = moduleHeader(
    'Publishing & deployments',
    'Workflow runs, GitHub Pages builds, deployments, preview pull requests and scheduled publishing for ' +
      ctx.config.repo +
      ' @ ' +
      ctx.config.branch +
      '. Commits, builds and deployments are reported separately from real GitHub data.',
    headerActions
  );

  const tabBar = el('div', {
    class: 'ad-studio-chip-row',
    role: 'tablist',
    'aria-label': 'Publishing sections',
    'data-testid': 'publishing-tabs',
  });
  const contentHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'publishing-panel' });

  function renderTabs(): void {
    tabBar.replaceChildren(
      ...TABS.map(([id, label]) => {
        const tab = el('button', {
          type: 'button',
          class: 'ad-studio-chip' + (id === activeTab ? ' is-active' : ''),
          role: 'tab',
          'aria-selected': id === activeTab ? 'true' : 'false',
          'data-testid': 'publishing-tab-' + id,
          text: label,
        });
        tab.addEventListener('click', () => selectTab(id));
        return tab;
      })
    );
  }

  function selectTab(id: TabId): void {
    if (activeTab === id) return;
    activeTab = id;
    renderTabs();
    renderActiveTab();
  }

  function openRunDetails(runId: number): void {
    expandedRuns.add(runId);
    runFilter.query = '';
    runFilter.workflow = 'all';
    runFilter.status = 'all';
    activeTab = 'runs';
    renderTabs();
    renderActiveTab();
  }

  /* --------------------------------------------------------------- overview */
  function renderOverviewTab(): HTMLElement {
    const previews = previewStatuses();
    const dashboard = buildDashboardModel(previews);
    const links = repoLinks(dashboard);
    const productionDeployRuns = dashboard.deployRuns.filter((entry) => !entry.isPreview);
    const latestDeploySummary = productionDeployRuns[0] ?? null;
    const latestDeployRun = latestDeploySummary?.run ?? dashboard.lastDeployRun ?? null;
    const lastDeploy = dashboard.lastSuccessfulDeployment;
    const lastFailedDeploy = dashboard.lastFailedDeployment;
    const failedRun =
      dashboard.failedRun ??
      dashboard.recentRuns.find((entry) => entry.outcome === 'failure' && !entry.isPreview)?.run ??
      dashboard.recentRuns.find((entry) => entry.outcome === 'failure')?.run ??
      null;
    const openPreviews = dashboard.previews.filter((item) => item.state === 'open').length;
    const build = dashboard.pagesBuild;
    const pagesInfo = data.pagesInfo.value;
    const errors = sectionErrorNotices([
      ['commits', data.commits],
      ['runs', data.runs],
      ['deployments', data.deployments],
      ['pages-build', data.pagesBuild],
      ['pages-info', data.pagesInfo],
      ['workflows', data.workflows],
      ['pull-requests', data.pullRequests],
      ['schedule', data.schedule],
    ]);

    const wrap = el('div', { class: 'ad-studio-stack' });

    /* state panel */
    const stateLinks = el(
      'div',
      { class: 'ad-studio-row' },
      safeLink('Open deploy workflow', links.actions ?? ctx.actionsUrl, { testid: 'publishing-overview-deploy-link' }),
      safeLink('Open Actions', links.actions, { testid: 'publishing-overview-actions-link' }),
      safeLink('Open deployments on GitHub', links.deployments, { testid: 'publishing-overview-deployments-link' }),
      safeLink('Open site', links.site, { testid: 'publishing-overview-site-link' }),
      safeLink('Open repository', links.repo ?? ctx.repoUrl, { testid: 'publishing-overview-repo-link' })
    );
    wrap.append(
      panel(
        'Publishing state',
        [
          el(
            'div',
            { class: 'ad-studio-row', 'data-testid': 'publishing-state', 'data-state': dashboard.state },
            pill(dashboard.label, toneForPublishingState(dashboard.state), 'publishing-state-badge'),
            el('span', { class: 'ad-studio-muted', 'data-testid': 'publishing-state-detail', text: dashboard.detail })
          ),
          el(
            'div',
            { class: 'ad-studio-row' },
            el('span', {
              class: 'ad-studio-muted',
              'data-testid': 'publishing-current-commit',
              text: dashboard.currentCommit
                ? 'Branch head: ' +
                  shortSha(dashboard.currentCommit.sha) +
                  ' · ' +
                  firstLine(dashboard.currentCommit.message)
                : 'Branch head commit unavailable (Requires Contents: read).',
            }),
            dashboard.deployedSha
              ? el('span', { class: 'ad-studio-muted', text: 'Deployed commit: ' + shortSha(dashboard.deployedSha) })
              : null,
            el('span', { class: 'ad-studio-muted', text: 'Checked ' + formatDate(data.loadedAt) })
          ),
          stateLinks,
          ...errors,
        ],
        {
          subtitle: 'Derived from commits, deploy workflow runs, deployments and the latest Pages build.',
          testid: 'publishing-overview-state',
        }
      )
    );

    /* KPI stats */
    const stats = el(
      'div',
      { class: 'ad-studio-stats', 'data-testid': 'publishing-stats' },
      statCard(
        latestDeployRun ? latestDeployRun.conclusion || latestDeployRun.status || 'unknown' : '—',
        'Latest deploy run',
        latestDeployRun
          ? (latestDeployRun.name || 'Deploy workflow') +
              ' #' +
              latestDeployRun.runNumber +
              ' · ' +
              shortSha(latestDeployRun.headSha) +
              (latestDeploySummary?.durationLabel ? ' · ' + latestDeploySummary.durationLabel : '')
          : 'No production deploy workflow run found.',
        'publishing-kpi-latest-deploy-run'
      ),
      statCard(
        lastDeploy ? lastDeploy.environment || 'success' : '—',
        'Last successful deployment',
        lastDeploy
          ? 'success · ' +
              shortSha(lastDeploy.sha) +
              ' · ' +
              formatDate(lastDeploy.updatedAt || lastDeploy.createdAt)
          : 'No successful production deployment reported.',
        'publishing-kpi-last-success'
      ),
      statCard(
        lastFailedDeploy ? 'failed' : 'none',
        'Last failed deployment',
        lastFailedDeploy
          ? (lastFailedDeploy.environment || 'production') +
              ' · ' +
              shortSha(lastFailedDeploy.sha) +
              ' · ' +
              formatDate(lastFailedDeploy.updatedAt || lastFailedDeploy.createdAt)
          : 'No failed production deployment reported.',
        'publishing-kpi-last-failed'
      ),
      statCard(
        String(dashboard.activeRuns.length),
        'Active runs',
        dashboard.activeRuns[0]
          ? (dashboard.activeRuns[0].name || 'Workflow') +
              ' #' +
              dashboard.activeRuns[0].runNumber +
              ' · ' +
              (dashboard.activeRuns[0].status || 'active')
          : 'Queued or in-progress workflow runs.',
        'publishing-kpi-active-runs'
      ),
      statCard(
        build ? build.status || 'unknown' : data.pagesBuild.error ? 'unavailable' : 'none',
        'Pages build',
        build
          ? mapPagesBuildState(build.status) +
              ' · ' +
              shortSha(build.commit) +
              ' · ' +
              formatDate(build.updatedAt || build.createdAt)
          : data.pagesBuild.error
            ? 'Requires Pages: read'
            : 'No GitHub Pages build reported.',
        'publishing-kpi-pages-build'
      ),
      statCard(
        String(openPreviews),
        'Open preview PRs',
        dashboard.previews.length + ' pull request' + (dashboard.previews.length === 1 ? '' : 's') + ' tracked.',
        'publishing-kpi-open-previews'
      ),
      statCard(
        String(dashboard.schedule.upcoming.length),
        'Scheduled upcoming',
        dashboard.schedule.next
          ? 'Next ' + formatDate(dashboard.schedule.next.publishAt) + ' · ' + dashboard.schedule.next.path
          : dashboard.schedule.due.length + ' due · ' + dashboard.schedule.total + ' total queued.',
        'publishing-kpi-upcoming-schedule'
      ),
      statCard(
        shortSha(dashboard.currentCommit?.sha),
        'Latest commit',
        dashboard.currentCommit
          ? formatDate(dashboard.currentCommit.date) +
              (dashboard.currentCommit.author ? ' · ' + dashboard.currentCommit.author : '')
          : data.commits.error
            ? 'Requires Contents: read'
            : 'No commit available.',
        'publishing-kpi-latest-commit'
      )
    );
    wrap.append(stats);

    /* deployment + runs panels */
    const deployNodes: HTMLElement[] = [];
    if (lastDeploy) {
      deployNodes.push(
        el('h3', { class: 'ad-studio-panel-title', text: 'Last successful deployment' }),
        deploymentDetails(lastDeploy)
      );
    } else {
      deployNodes.push(
        el('p', {
          class: 'ad-studio-muted',
          text: data.deployments.error
            ? 'Deployments could not be loaded — Requires Deployments: read on the GitHub token.'
            : 'No successful production deployment has been reported for this repository yet.',
        })
      );
    }
    if (lastFailedDeploy) {
      deployNodes.push(
        el('h3', { class: 'ad-studio-panel-title', text: 'Last failed deployment' }),
        deploymentDetails(lastFailedDeploy)
      );
    }
    deployNodes.push(
      el(
        'div',
        { class: 'ad-studio-row' },
        safeLink('Open deployments on GitHub', links.deployments, { testid: 'publishing-panel-deployments-link' })
      )
    );
    const deployPanel = panel('Deployments', deployNodes, {
      subtitle: 'Production deployments reported by the GitHub Deployments API (preview deployments are listed separately).',
      testid: 'publishing-deployments-panel',
    });

    const activeNodes: HTMLElement[] = [];
    activeNodes.push(el('h3', { class: 'ad-studio-panel-title', text: 'Active runs' }));
    if (dashboard.activeRuns.length) {
      activeNodes.push(
        el(
          'div',
          { class: 'ad-studio-list', 'data-testid': 'publishing-active-runs' },
          ...dashboard.activeRuns.map((run) => {
            const summary = dashboard.recentRuns.find((entry) => entry.run.id === run.id);
            return el(
              'div',
              { class: 'ad-studio-list-item', 'data-run-id': String(run.id) },
              el(
                'div',
                { class: 'ad-studio-list-main' },
                el('span', { class: 'ad-studio-list-title', text: (run.name || 'Workflow run') + ' #' + run.runNumber }),
                el(
                  'span',
                  { class: 'ad-studio-list-meta' },
                  el('span', { text: run.status || 'unknown' }),
                  el('span', { text: run.branch || '—' }),
                  el('span', { text: shortSha(run.headSha) }),
                  el('span', { text: formatDate(run.createdAt) }),
                  summary?.durationLabel ? el('span', { text: summary.durationLabel }) : null
                )
              ),
              el(
                'div',
                { class: 'ad-studio-list-actions' },
                pill(run.status || 'unknown', toneForRunState(mapRunState(run))),
                safeLink('Open on GitHub', run.htmlUrl)
              )
            );
          })
        )
      );
    } else {
      activeNodes.push(el('p', { class: 'ad-studio-muted', text: 'No queued or in-progress workflow runs.' }));
    }

    activeNodes.push(el('h3', { class: 'ad-studio-panel-title', text: 'Latest failed run' }));
    if (failedRun) {
      activeNodes.push(
        el(
          'div',
          { class: 'ad-studio-list-item', 'data-testid': 'publishing-failed-run', 'data-run-id': String(failedRun.id) },
          el(
            'div',
            { class: 'ad-studio-list-main' },
            el(
              'div',
              { class: 'ad-studio-row' },
              el('span', { class: 'ad-studio-list-title', text: (failedRun.name || 'Workflow run') + ' #' + failedRun.runNumber }),
              pill('conclusion: ' + (failedRun.conclusion ?? 'unknown'), 'err')
            ),
            el(
              'span',
              { class: 'ad-studio-list-meta' },
              el('span', { text: 'branch: ' + (failedRun.branch || '—') }),
              el('span', { text: 'commit: ' + shortSha(failedRun.headSha) }),
              el('span', { text: 'created: ' + formatDate(failedRun.createdAt) }),
              el('span', { text: 'event: ' + (failedRun.event || '—') })
            ),
            failedRun.displayTitle ? el('span', { class: 'ad-studio-muted', text: failedRun.displayTitle }) : null
          ),
          el(
            'div',
            { class: 'ad-studio-list-actions' },
            button('Open run details', () => openRunDetails(failedRun.id), {
              testid: 'publishing-open-failed-run',
              variant: 'ghost',
              title: 'Show jobs and failed steps for this run',
            }),
            safeLink('Open on GitHub', failedRun.htmlUrl)
          )
        )
      );
    } else {
      activeNodes.push(
        el('p', {
          class: 'ad-studio-muted',
          text: dashboard.failedDeployment
            ? 'No failed workflow run reported; the latest production deployment failed — see the deployments panel.'
            : 'No failed workflow run reported.',
        })
      );
    }
    if (dashboard.activeRun || dashboard.failedRun || dashboard.activeDeployment || dashboard.failedDeployment) {
      activeNodes.push(
        el(
          'div',
          { class: 'ad-studio-row' },
          safeLink('Open the run on GitHub', (dashboard.failedRun ?? dashboard.activeRun)?.htmlUrl, {
            testid: 'publishing-overview-failed-run-link',
          })
        )
      );
    }
    const activePanel = panel('Active runs & failed run', activeNodes, {
      subtitle: 'Workflow runs that are queued/running or reported a failure.',
      testid: 'publishing-active-failed-panel',
    });

    /* Pages build & site info */
    const pagesNodes: HTMLElement[] = [];
    if (build) {
      pagesNodes.push(
        el(
          'dl',
          { class: 'ad-studio-kv', 'data-testid': 'publishing-pages-build' },
          el('dt', { text: 'Status' }),
          el('dd', {}, pill(build.status || 'unknown', toneForPagesState(build.status))),
          el('dt', { text: 'Commit' }),
          el('dd', { class: 'ad-studio-mono', text: shortSha(build.commit) }),
          el('dt', { text: 'Started' }),
          el('dd', { text: formatDate(build.createdAt) }),
          el('dt', { text: 'Updated' }),
          el('dd', { text: formatDate(build.updatedAt) }),
          el('dt', { text: 'Duration' }),
          el('dd', { text: formatDurationMs(build.duration) || '—' }),
          build.errorMessage ? el('dt', { text: 'Error' }) : null,
          build.errorMessage ? el('dd', {}, notice(build.errorMessage, 'err')) : null,
          httpUrl(build.url) ? el('dt', { text: 'Built site URL' }) : null,
          httpUrl(build.url) ? el('dd', {}, safeLink(httpUrl(build.url) as string, build.url, { testid: 'publishing-build-url' })) : null
        )
      );
    } else {
      pagesNodes.push(
        el('p', {
          class: 'ad-studio-muted',
          text: data.pagesBuild.error
            ? 'Latest Pages build could not be loaded — Requires Pages: read on the GitHub token.'
            : 'No GitHub Pages build is available (Pages may not be enabled yet or no build has run).',
        })
      );
    }
    if (pagesInfo) {
      pagesNodes.push(
        el('h3', { class: 'ad-studio-panel-title', text: 'GitHub Pages configuration' }),
        el(
          'dl',
          { class: 'ad-studio-kv', 'data-testid': 'publishing-pages-info' },
          pagesInfo.htmlUrl ? el('dt', { text: 'Pages URL' }) : null,
          pagesInfo.htmlUrl ? el('dd', {}, safeLink(pagesInfo.htmlUrl, pagesInfo.htmlUrl, { testid: 'publishing-pages-url' })) : null,
          pagesInfo.status ? el('dt', { text: 'Status' }) : null,
          pagesInfo.status ? el('dd', { text: pagesInfo.status }) : null,
          pagesInfo.buildType ? el('dt', { text: 'Build type' }) : null,
          pagesInfo.buildType ? el('dd', { text: pagesInfo.buildType }) : null,
          pagesInfo.cname ? el('dt', { text: 'Custom domain' }) : null,
          pagesInfo.cname ? el('dd', { text: pagesInfo.cname }) : null,
          pagesInfo.sourceBranch ? el('dt', { text: 'Source' }) : null,
          pagesInfo.sourceBranch
            ? el('dd', { text: pagesInfo.sourceBranch + (pagesInfo.sourcePath ? ' ' + pagesInfo.sourcePath : '') })
            : null
        )
      );
    } else {
      pagesNodes.push(
        el('p', {
          class: 'ad-studio-muted',
          text: data.pagesInfo.error
            ? 'Pages configuration could not be loaded — Requires Pages: read on the GitHub token.'
            : 'GitHub Pages configuration is not available for this repository.',
        })
      );
    }
    pagesNodes.push(
      el(
        'div',
        { class: 'ad-studio-row' },
        safeLink('Open site', links.site, { testid: 'publishing-pages-site-link' }),
        safeLink('Open Pages settings', dashboard.links.pagesSettingsUrl, { testid: 'publishing-pages-settings-link' })
      )
    );
    const pagesPanel = panel('Pages build & site', pagesNodes, {
      subtitle: 'GitHub Pages build status and site details from the Pages API.',
      testid: 'publishing-pages-panel',
    });

    wrap.append(el('div', { class: 'ad-studio-grid cols-2' }, deployPanel, activePanel, pagesPanel, renderHistoryPanel(dashboard)));

    /* state guide */
    wrap.append(
      panel(
        'Commits, builds and deployments are different signals',
        [
          el('p', {
            text: 'Local drafts never leave this browser. Commits are on GitHub. Workflow runs and GitHub Pages builds compile the site. Deployments report what GitHub Pages actually published. Keeping them separate prevents a saved draft or a queued run from looking live.',
          }),
          el(
            'dl',
            { class: 'ad-studio-kv', 'data-testid': 'publishing-state-guide' },
            el('dt', { text: 'Local draft (unsaved)' }),
            el('dd', { text: 'Editor changes in this tab that are not saved yet — nothing is stored or committed.' }),
            el('dt', { text: 'Saved local draft' }),
            el('dd', { text: 'Stored in this browser only; not on GitHub and not built or deployed.' }),
            el('dt', { text: 'Committed' }),
            el('dd', { text: 'The commit is on the GitHub branch, but no deploy run, Pages build or deployment has reported success yet.' }),
            el('dt', { text: 'Build pending / building' }),
            el('dd', { text: 'A deploy workflow run or GitHub Pages build is queued or in progress.' }),
            el('dt', { text: 'Build succeeded' }),
            el('dd', { text: 'A workflow run or Pages build succeeded, but no deployment status was reported for the commit.' }),
            el('dt', { text: 'Published' }),
            el('dd', { text: 'A production deployment reported success for the commit and environment.' }),
            el('dt', { text: 'Build or deployment failed' }),
            el('dd', { text: 'A workflow run, Pages build or deployment reported a failure — open the run details for job and step status.' })
          ),
        ],
        { testid: 'publishing-guide-panel' }
      )
    );

    return wrap;
  }

  function renderHistoryPanel(dashboard: PublishingDashboard): HTMLElement {
    const children: HTMLElement[] = [];
    if (!dashboard.history.length) {
      children.push(
        el('p', {
          class: 'ad-studio-muted',
          text: 'No workflow runs, deployments or Pages builds are available to build a history timeline (missing token permissions or no runs yet).',
        })
      );
    } else {
      children.push(
        el(
          'div',
          { class: 'ad-studio-timeline', 'data-testid': 'publishing-history' },
          ...dashboard.history.map((entry) => {
            const tone: Tone =
              entry.kind === 'deployment'
                ? toneForDeploymentState(entry.state || entry.conclusion)
                : entry.kind === 'pages-build'
                  ? toneForPagesState(entry.state)
                  : toneForRunState(mapRunState({ status: entry.state, conclusion: entry.conclusion || null }));
            const link = safeLink('Open', entry.url, { class: 'ad-btn ghost small' });
            return el(
              'div',
              { class: 'ad-studio-timeline-item', 'data-history-kind': entry.kind },
              el('strong', { text: entry.title }),
              ' ',
              pill(
                entry.state + (entry.conclusion ? ' / ' + entry.conclusion : ''),
                tone,
                'publishing-history-state'
              ),
              entry.sha ? el('span', { class: 'ad-studio-muted', text: ' · ' + shortSha(entry.sha) }) : null,
              el('span', { class: 'ad-studio-muted', text: ' · ' + formatDate(entry.at) }),
              entry.detail ? el('div', { class: 'ad-studio-muted', text: entry.detail }) : null,
              link ? el('div', {}, link) : null
            );
          })
        )
      );
    }
    return panel('Publishing history', children, {
      subtitle: 'Latest deploy workflow runs, production deployments and the latest Pages build, newest first.',
      testid: 'publishing-history-panel',
    });
  }

  /* ----------------------------------------------------------- workflow runs */
  function renderRunsTab(): HTMLElement {
    const previews = previewStatuses();
    const dashboard = buildDashboardModel(previews);
    const allRuns = dashboard.recentRuns;
    const wrap = el('div', { class: 'ad-studio-stack' });

    const errorSlot = el('div');
    const noticeSlot = el('div');
    runsErrorSlot = errorSlot;
    runsNoticeSlot = noticeSlot;
    syncRunsMessages();

    const deployWorkflow = findDeployWorkflow();
    const dispatchDisabled = !deployWorkflow || locks.has('dispatch-deploy');
    const dispatchBtn = button(
      'Dispatch deploy workflow',
      () => {
        void onDispatchDeploy(dispatchBtn);
      },
      {
        variant: 'primary',
        testid: 'workflow-dispatch-deploy',
        disabled: dispatchDisabled,
        title: deployWorkflow
          ? 'Trigger ' + deployWorkflow.name + ' on ' + ctx.config.branch + ' (requires Actions: write)'
          : 'Deploy workflow unavailable',
      }
    );
    const dispatchText = deployWorkflow
      ? 'Triggers "' +
        deployWorkflow.name +
        '" (' +
        (deployWorkflow.path || 'workflow') +
        ') on branch ' +
        ctx.config.branch +
        ' — a real production GitHub Pages rebuild from that branch. Requires Actions: write on the GitHub token.'
      : data.workflows.error
        ? 'The workflow list could not be loaded (' +
          data.workflows.error +
          '). Open the deploy workflow on GitHub to dispatch it manually.'
        : 'No deploy workflow was found in this repository (expected .github/workflows/deploy.yml).';
    wrap.append(
      panel(
        'Deploy workflow',
        [
          errorSlot,
          noticeSlot,
          el('p', { text: dispatchText }),
          el(
            'div',
            { class: 'ad-studio-row' },
            dispatchBtn,
            safeLink('Open deploy workflow on GitHub', ctx.actionsUrl, { testid: 'workflow-open-deploy-workflow' }),
            button(
              'Refresh data',
              () => {
                void (async () => {
                  const ok = await reload();
                  if (ok && host.isConnected) {
                    ctx.toast('ok', 'Publishing data refreshed', 'Workflow runs, deployments and builds were reloaded from GitHub.');
                  }
                })();
              },
              { testid: 'workflow-runs-refresh', title: 'Reload workflow runs and related GitHub data' }
            )
          ),
        ],
        {
          subtitle: 'Manual production deployment trigger for ' + ctx.config.repo + ' @ ' + ctx.config.branch + '.',
          testid: 'workflow-dispatch-panel',
        }
      )
    );

    const searchInput = textInput({
      value: runFilter.query,
      placeholder: 'Search runs by workflow, branch, SHA, event, title…',
      testid: 'workflow-runs-search',
      label: 'Search workflow runs',
    });
    const workflowOptions: Array<[string, string]> = [['all', 'All workflows']];
    const workflowNames = new Set<string>();
    for (const item of allRuns) {
      const name = item.run.name || 'Workflow run';
      if (!workflowNames.has(name)) {
        workflowNames.add(name);
        workflowOptions.push([name, name]);
      }
    }
    if (runFilter.workflow !== 'all' && !workflowNames.has(runFilter.workflow)) runFilter.workflow = 'all';
    const workflowSelect = selectInput(workflowOptions, {
      value: runFilter.workflow,
      testid: 'workflow-runs-filter-workflow',
      label: 'Filter runs by workflow',
    });
    const statusSelect = selectInput(
      [
        ['all', 'All statuses'],
        ['active', 'Active (queued or running)'],
        ['queued', 'Queued'],
        ['running', 'Running'],
        ['success', 'Succeeded'],
        ['failure', 'Failed'],
        ['cancelled', 'Cancelled'],
        ['unknown', 'Other / unknown'],
      ],
      { value: runFilter.status, testid: 'workflow-runs-filter-status', label: 'Filter runs by status' }
    );
    const countLabel = el('span', { class: 'ad-studio-muted', 'data-testid': 'workflow-runs-count' });
    const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'workflow-runs-list' });

    function toggleRun(runId: number): void {
      if (expandedRuns.has(runId)) expandedRuns.delete(runId);
      else expandedRuns.add(runId);
      renderRunsList();
    }

    function fillRunDetail(hostEl: HTMLElement, run: WorkflowRunInfo): void {
      const cached = jobsCache.get(run.id);
      if (!cached || cached.status === 'loading') {
        hostEl.replaceChildren(loadingState('Loading jobs for run #' + run.runNumber + '…', 'workflow-jobs-loading', 'list'));
        if (!cached) {
          void loadJobs(run.id).then(() => {
            if (hostEl.isConnected) fillRunDetail(hostEl, run);
          });
        }
        return;
      }
      if (cached.status === 'error') {
        hostEl.replaceChildren(notice(cached.error, 'err', 'workflow-jobs-error'));
        return;
      }
      const jobs = cached.jobs;
      if (!jobs.length) {
        hostEl.replaceChildren(
          el('p', {
            class: 'ad-studio-muted',
            text: 'GitHub returned no jobs for this run. The token may lack Actions: read or the run has not started reporting jobs yet.',
          })
        );
        return;
      }
      const jobNodes = jobs.map((job) => {
        const failedSteps = failedWorkflowSteps(job);
        const jobState = mapRunState({ status: job.status, conclusion: job.conclusion });
        const main = el(
          'div',
          { class: 'ad-studio-list-main' },
          el(
            'div',
            { class: 'ad-studio-row' },
            el('span', { class: 'ad-studio-list-title', text: job.name || 'Job ' + job.id }),
            pill('status: ' + (job.status || 'unknown'), jobState === 'running' || jobState === 'pending' ? 'info' : 'neutral'),
            pill('conclusion: ' + (job.conclusion ?? 'none'), toneForRunState(jobState))
          ),
          el('span', { class: 'ad-studio-muted', text: describeWorkflowJob(job) }),
          failedSteps.length
            ? el(
                'div',
                { class: 'ad-studio-stack', 'data-testid': 'workflow-failed-steps' },
                el('span', { class: 'ad-studio-muted', text: 'Failed steps reported by GitHub:' }),
                ...failedSteps.map((step) =>
                  el(
                    'div',
                    { class: 'ad-studio-row' },
                    pill(step.name || 'Step ' + step.number, 'err', 'workflow-failed-step'),
                    el('span', { class: 'ad-studio-muted', text: 'conclusion: ' + (step.conclusion ?? 'unknown') })
                  )
                )
              )
            : null,
          el(
            'span',
            { class: 'ad-studio-list-meta' },
            el('span', { text: 'started: ' + formatDate(job.startedAt) }),
            el('span', { text: 'completed: ' + formatDate(job.completedAt) })
          )
        );
        const actions = el(
          'div',
          { class: 'ad-studio-list-actions' },
          safeLink('Open job', job.htmlUrl, { testid: 'workflow-job-link' })
        );
        return el(
          'div',
          { class: 'ad-studio-list-item', 'data-testid': 'workflow-job-item', 'data-job-id': String(job.id) },
          main,
          actions
        );
      });
      hostEl.replaceChildren(
        el('div', { class: 'ad-studio-list' }, ...jobNodes),
        el('p', {
          class: 'ad-studio-muted',
          text: 'Job status, conclusions and failed step names come from the GitHub Actions jobs API. Raw logs are not fetched in Studio; open the run on GitHub to read full logs.',
        })
      );
    }

    function renderRunItem(item: PublishingRunSummary): HTMLElement {
      const run = item.run;
      const isExpanded = expandedRuns.has(run.id);
      const runUrl = httpUrl(run.htmlUrl);
      const completed = run.status.toLowerCase() === 'completed' || !!run.conclusion;
      const main = el(
        'div',
        { class: 'ad-studio-list-main' },
        el(
          'div',
          { class: 'ad-studio-row' },
          el('span', { class: 'ad-studio-list-title', text: (run.name || 'Workflow run') + ' #' + run.runNumber }),
          pill(run.status || 'unknown', toneForRunState(item.state)),
          pill(
            run.conclusion ? 'conclusion: ' + run.conclusion : 'no conclusion yet',
            run.conclusion ? toneForRunState(item.state) : 'neutral',
            'workflow-run-conclusion'
          ),
          item.isDeploy ? pill('deploy', 'info') : null,
          item.isPreview ? pill('preview', 'neutral') : null,
          item.matchesCurrentCommit ? pill('branch head', 'ok') : null
        ),
        item.commitTitle ? el('span', { class: 'ad-studio-muted', text: item.commitTitle }) : null,
        el(
          'span',
          { class: 'ad-studio-list-meta' },
          el('span', { text: 'event: ' + (run.event || '—') }),
          el('span', { text: 'branch: ' + (run.branch || '—') }),
          el('span', { text: 'commit: ' + shortSha(run.headSha) }),
          el('span', { text: 'created: ' + formatDate(run.createdAt) }),
          el('span', {
            text:
              'duration: ' +
              (item.durationLabel || (item.state === 'running' || item.state === 'pending' ? 'in progress' : '—')),
          })
        )
      );
      const actions = el('div', { class: 'ad-studio-list-actions' });
      actions.append(
        button(isExpanded ? 'Hide details' : 'Details', () => toggleRun(run.id), {
          testid: 'workflow-run-toggle',
          variant: 'ghost',
        })
      );
      const openLink = safeLink('Open on GitHub', runUrl, { testid: 'workflow-run-link' });
      if (openLink) actions.append(openLink);
      if (completed) {
        const rerunBtn = button(
          'Rerun',
          () => {
            void onRerunRun(run, rerunBtn);
          },
          {
            testid: 'workflow-rerun',
            variant: 'ghost',
            title: 'Re-run this completed workflow run on GitHub (requires Actions: write)',
          }
        );
        actions.append(rerunBtn);
      }
      const row = el(
        'div',
        {
          class: 'ad-studio-list-item' + (isExpanded ? ' is-selected' : ''),
          'data-testid': 'workflow-run-item',
          'data-run-id': String(run.id),
          'data-run-status': run.status || '',
          'data-run-conclusion': run.conclusion ?? '',
        },
        main,
        actions
      );
      row.addEventListener('click', (event) => {
        const target = event.target as HTMLElement | null;
        if (target && target.closest('a, button, summary, input, select, textarea')) return;
        toggleRun(run.id);
      });
      const itemWrap = el('div', { class: 'ad-studio-stack' }, row);
      if (isExpanded) {
        const detail = el('div', {
          class: 'ad-studio-panel',
          'data-testid': 'workflow-run-detail',
          'data-run-id': String(run.id),
        });
        const head = el(
          'header',
          { class: 'ad-studio-panel-head' },
          el(
            'div',
            { class: 'ad-studio-panel-titles' },
            el('h2', { class: 'ad-studio-panel-title', text: 'Run jobs' }),
            el('p', {
              class: 'ad-studio-panel-sub',
              text:
                (run.name || 'Workflow run') +
                ' #' +
                run.runNumber +
                ' · ' +
                (run.branch || '—') +
                ' @ ' +
                shortSha(run.headSha) +
                ' · ' +
                (run.conclusion || run.status || 'unknown'),
            })
          ),
          openLink
            ? el('div', { class: 'ad-studio-panel-actions' }, safeLink('Open run on GitHub', runUrl))
            : null
        );
        const jobsHost = el('div', {
          class: 'ad-studio-panel-body ad-studio-stack',
          'data-testid': 'workflow-run-jobs',
        });
        detail.append(head, jobsHost);
        fillRunDetail(jobsHost, run);
        itemWrap.append(detail);
      }
      return itemWrap;
    }

    function renderRunsList(): void {
      const query = runFilter.query.trim().toLowerCase();
      const filtered = allRuns.filter((item) => {
        const run = item.run;
        const state = item.state;
        if (runFilter.workflow !== 'all' && (run.name || 'Workflow run') !== runFilter.workflow) return false;
        switch (runFilter.status) {
          case 'active':
            if (state !== 'pending' && state !== 'running') return false;
            break;
          case 'queued':
            if (state !== 'pending') return false;
            break;
          case 'running':
            if (state !== 'running') return false;
            break;
          case 'success':
            if (state !== 'success') return false;
            break;
          case 'failure':
            if (state !== 'failure') return false;
            break;
          case 'cancelled':
            if (state !== 'cancelled') return false;
            break;
          case 'unknown':
            if (state !== 'unknown') return false;
            break;
          default:
            break;
        }
        if (!query) return true;
        const haystack = [
          run.name,
          '#' + run.runNumber,
          String(run.runNumber),
          run.event,
          run.branch,
          run.headSha,
          run.displayTitle ?? '',
          item.commitTitle,
          run.status,
          run.conclusion ?? '',
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(query);
      });
      countLabel.textContent = filtered.length + ' of ' + allRuns.length + ' runs';
      listHost.replaceChildren();
      if (!allRuns.length) {
        listHost.append(
          emptyState(
            'No workflow runs available',
            data.runs.error
              ? 'Workflow runs could not be loaded — Requires Actions: read on the GitHub token.'
              : 'No GitHub Actions workflow runs were returned for this repository yet.',
            [],
            'workflow-runs-empty'
          )
        );
        return;
      }
      if (!filtered.length) {
        listHost.append(
          emptyState(
            'No runs match these filters',
            'Adjust the search text, workflow or status filter.',
            [],
            'workflow-runs-filter-empty'
          )
        );
        return;
      }
      for (const item of filtered) listHost.append(renderRunItem(item));
    }

    searchInput.addEventListener('input', () => {
      runFilter.query = searchInput.value;
      renderRunsList();
    });
    workflowSelect.addEventListener('change', () => {
      runFilter.workflow = workflowSelect.value;
      renderRunsList();
    });
    statusSelect.addEventListener('change', () => {
      runFilter.status = statusSelect.value;
      renderRunsList();
    });

    renderRunsList();

    wrap.append(
      panel(
        'Workflow runs',
        [
          el(
            'div',
            { class: 'ad-studio-toolbar' },
            searchInput,
            workflowSelect,
            statusSelect,
            countLabel
          ),
          listHost,
        ],
        {
          subtitle:
            'Expand a run to load its jobs and failed steps from GitHub. Status, conclusions and step names are never invented; raw logs stay on GitHub.',
          testid: 'workflow-runs-panel',
        }
      )
    );

    return wrap;
  }

  /* -------------------------------------------------------- preview PRs */
  function renderPreviewsTab(): HTMLElement {
    const previews = previewStatuses();
    const openPreviews = previews.filter((item) => item.state === 'open');
    const existingBranches = data.pullRequests.value.map((pr) => pr.branch).filter(Boolean);
    const wrap = el('div', { class: 'ad-studio-stack' });

    const errors: HTMLElement[] = [];
    if (data.pullRequests.error) errors.push(notice(data.pullRequests.error, 'warn', 'preview-prs-error'));
    if (data.runs.error) errors.push(notice(data.runs.error, 'warn', 'preview-runs-error'));
    if (data.deployments.error) errors.push(notice(data.deployments.error, 'warn', 'preview-deployments-error'));
    if (errors.length) wrap.append(...errors);

    wrap.append(
      panel(
        'How preview builds work',
        [
          el('p', {
            text: 'The Preview build workflow (.github/workflows/preview.yml) runs on pull requests and uploads a downloadable build artifact (preview-pr-<number>, kept for 14 days). It does not publish a live production deployment.',
          }),
          el('p', {
            text: 'A live preview link is shown only when GitHub reports a real deployment environment URL for that pull request; no preview URL is constructed from branch names. Preview run status requires Actions: read, preview deployments require Deployments: read, and the pull request list requires Pull requests: read.',
          }),
          el(
            'div',
            { class: 'ad-studio-row' },
            pill(previews.length + ' pull requests', 'neutral'),
            pill(openPreviews.length + ' open', openPreviews.length ? 'info' : 'neutral'),
            pill('Requires Actions: read', 'neutral'),
            pill('Requires Pull requests: write for new PRs', 'neutral')
          ),
        ],
        { testid: 'preview-explainer' }
      )
    );

    function renderPreviewItem(info: PreviewStatusInfo): HTMLElement {
      const main = el(
        'div',
        { class: 'ad-studio-list-main' },
        el(
          'div',
          { class: 'ad-studio-row' },
          el('span', {
            class: 'ad-studio-list-title',
            text: '#' + info.number + ' ' + (info.title || '(untitled pull request)'),
          }),
          pill(info.state || 'unknown', info.state === 'open' ? 'ok' : 'neutral'),
          pill('preview: ' + previewStateLabel(info.previewState), toneForPreviewState(info.previewState), 'preview-status')
        ),
        el(
          'span',
          { class: 'ad-studio-list-meta' },
          el('span', { text: 'branch: ' + (info.branch || '—') }),
          el('span', { text: 'commit: ' + shortSha(info.sha) }),
          el('span', { text: 'created: ' + formatDate(info.createdAt) }),
          el('span', { text: 'updated: ' + formatDate(info.updatedAt || info.createdAt) })
        ),
        el('span', { class: 'ad-studio-muted', text: previewStatusDetail(info) })
      );
      const actions = el(
        'div',
        { class: 'ad-studio-list-actions' },
        safeLink('Open pull request', info.htmlUrl, { testid: 'preview-pr-link' }),
        safeLink('Open preview run', info.runUrl, { testid: 'preview-run-link' }),
        safeLink('Open preview deployment', info.previewUrl, { testid: 'preview-url-link' })
      );
      return el(
        'div',
        {
          class: 'ad-studio-list-item',
          'data-testid': 'preview-pr-item',
          'data-pr-number': String(info.number),
          'data-preview-state': info.previewState,
        },
        main,
        actions
      );
    }

    const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'preview-pr-list' });
    if (!previews.length) {
      listHost.append(
        emptyState(
          data.pullRequests.error ? 'Pull requests unavailable' : 'No pull requests found',
          data.pullRequests.error
            ? 'Pull requests could not be loaded — Requires Pull requests: read on the GitHub token.'
            : 'No pull requests are visible for this repository yet. Create a preview pull request below to request a preview build.',
          [],
          'preview-pr-empty'
        )
      );
    } else {
      for (const info of previews) listHost.append(renderPreviewItem(info));
    }
    wrap.append(
      panel('Pull request previews', [listHost], {
        subtitle: 'Preview status combines pull requests, preview workflow runs and real preview deployment environment URLs.',
        testid: 'preview-list-panel',
      })
    );

    /* create preview PR form */
    const permIssue = permissionIssue(ctx, 'create');
    const titleInput = textInput({
      placeholder: 'Describe the preview change…',
      testid: 'preview-pr-title',
      label: 'Pull request title',
    });
    const baseInput = textInput({
      value: ctx.config.branch,
      testid: 'preview-pr-base',
      label: 'Base branch',
    });
    baseInput.disabled = true;
    baseInput.readOnly = true;
    const initialBranch = suggestPreviewBranchName('preview-update', existingBranches);
    const branchInput = textInput({
      value: initialBranch,
      placeholder: 'preview-update',
      testid: 'preview-pr-branch',
      label: 'Preview branch name',
    });
    let branchTouched = false;
    titleInput.addEventListener('input', () => {
      if (branchTouched) return;
      branchInput.value = suggestPreviewBranchName(titleInput.value.trim() || 'preview-update', existingBranches);
    });
    branchInput.addEventListener('input', () => {
      branchTouched = true;
    });
    const createErrorHost = el('div');

    async function onCreatePreview(trigger: HTMLButtonElement): Promise<void> {
      const key = 'create-preview';
      if (locks.has(key)) return;
      createErrorHost.replaceChildren();
      const fail = (text: string): void => {
        createErrorHost.replaceChildren(notice(text, 'err', 'preview-create-error'));
        setStatusNotice('err', text);
      };
      try {
        assertPermission(ctx, 'create');
      } catch (err) {
        const text = studioErrorMessage(err, 'Create preview pull request');
        fail(text);
        ctx.toast('err', 'Cannot create preview pull request', text);
        ctx.setStatus('err', text);
        return;
      }
      const title = titleInput.value.trim();
      const branch = branchInput.value.trim();
      if (!title) {
        fail('Enter a pull request title.');
        titleInput.focus();
        return;
      }
      if (!isSafePreviewBranchName(branch)) {
        fail(
          'Branch name must be lowercase letters, numbers and single hyphens only (for example preview-update or preview-update-2), 60 characters or fewer, with no slashes or dots.'
        );
        branchInput.focus();
        return;
      }
      if (branch === ctx.config.branch.toLowerCase() || RESERVED_BRANCHES.has(branch)) {
        fail(
          'Branch name "' +
            branch +
            '" is reserved for the base branch. Choose a new preview branch name such as preview-update.'
        );
        branchInput.focus();
        return;
      }
      if (existingBranches.some((name) => name.trim().toLowerCase() === branch)) {
        fail(
          'A pull request branch named "' +
            branch +
            '" already exists in the loaded pull requests. Choose a different branch name.'
        );
        branchInput.focus();
        return;
      }
      const confirmed = await ctx.confirm({
        title: 'Create preview pull request?',
        message:
          'Create branch "' +
          branch +
          '" from the current head of "' +
          ctx.config.branch +
          '" and open a pull request titled "' +
          title +
          '"?',
        detail:
          'This creates a real branch and pull request on GitHub (' +
          ctx.config.repo +
          '). The Preview build workflow will run on the pull request and upload a downloadable build artifact; nothing is deployed to production.',
        confirmLabel: 'Create branch and PR',
      });
      if (!confirmed) return;
      if (!host.isConnected) return;
      locks.add(key);
      trigger.disabled = true;
      trigger.textContent = 'Creating…';
      setStatusNotice(null, null);
      let branchCreated = false;
      try {
        const headSha = await ctx.client.resolveHead();
        await ctx.client.createBranchRef(branch, headSha);
        branchCreated = true;
        const pr = await ctx.client.createPullRequest({
          title,
          head: branch,
          base: ctx.config.branch,
          body: previewPullRequestBody(),
        });
        const prUrl = httpUrl(pr.htmlUrl) ?? undefined;
        ctx.toast('ok', 'Preview pull request created', '#' + pr.number + ' ' + pr.title + ' · branch ' + branch, prUrl);
        ctx.setStatus('ok', 'Preview pull request #' + pr.number + ' created', prUrl);
        setStatusNotice(
          'ok',
          'Preview pull request #' +
            pr.number +
            ' created on branch ' +
            branch +
            '. The Preview build workflow will attach a downloadable artifact when it runs.'
        );
        try {
          await ctx.logActivity({
            type: 'review.created',
            summary: 'Created preview pull request #' + pr.number + ': ' + title,
            commitSha: headSha,
            metadata: { branch, base: ctx.config.branch, pullRequest: pr.number },
          });
        } catch {
          /* activity history is best effort */
        }
        try {
          await ctx.repositoryChanged();
        } catch {
          /* cache invalidation is best effort */
        }
        if (!host.isConnected) return;
        await reload();
      } catch (err) {
        const text =
          previewCreateErrorMessage(err) +
          (branchCreated
            ? ' The branch "' + branch + '" was created on GitHub before this error; delete it or open the pull request from GitHub before retrying.'
            : '');
        if (!host.isConnected) return;
        fail(text);
        ctx.toast('err', 'Could not create preview pull request', text);
        ctx.setStatus('err', text);
      } finally {
        locks.delete(key);
        if (trigger.isConnected) {
          trigger.disabled = !!permIssue;
          trigger.textContent = 'Create preview pull request';
        }
      }
    }

    const createBtn = button(
      'Create preview pull request',
      () => {
        void onCreatePreview(createBtn);
      },
      { variant: 'primary', testid: 'preview-pr-create', disabled: !!permIssue }
    );
    const formChildren: Array<Node | string | null | undefined | false> = [
      el(
        'div',
        { class: 'ad-studio-fields' },
        field('Pull request title', titleInput, 'Used as the pull request title on GitHub.'),
        field('Base branch', baseInput, 'Preview pull requests open against ' + ctx.config.branch + '.'),
        el(
          'div',
          { class: 'full' },
          field(
            'Preview branch name',
            branchInput,
            'Lowercase letters, numbers and single hyphens only (max 60 characters, no slashes or dots). A real branch is created on GitHub from the current head of ' +
              ctx.config.branch +
              '.'
          )
        )
      ),
    ];
    if (permIssue) formChildren.push(notice(permIssue, 'warn', 'preview-permission'));
    formChildren.push(
      notice(
        'Creating a preview pull request creates a real branch and pull request on GitHub (' +
          ctx.config.repo +
          '). Requires Contents: write (branch) and Pull requests: write (pull request) on the token.',
        'info',
        'preview-create-hint'
      ),
      createErrorHost,
      el('div', { class: 'ad-studio-row' }, createBtn)
    );
    wrap.append(
      panel('Create preview pull request', formChildren, {
        subtitle: 'Opens a real pull request on GitHub so the Preview build workflow can attach a downloadable artifact.',
        testid: 'preview-create-form',
      })
    );

    return wrap;
  }

  /* ------------------------------------------------------ scheduled publish */
  function renderScheduleTab(): HTMLElement {
    const now = new Date();
    const entries = data.schedule.value.data.entries;
    const due = dueScheduleEntries(entries, now);
    const upcoming = upcomingScheduleEntries(entries, now);
    const summary = scheduleSummary(entries, now);
    const errored = entries.filter((entry) => !!entry.lastError);
    const dueSet = new Set(due.map((entry) => entry.id));
    const upcomingSet = new Set(upcoming.map((entry) => entry.id));
    const ordered = [
      ...due,
      ...upcoming,
      ...entries.filter((entry) => !dueSet.has(entry.id) && !upcomingSet.has(entry.id)),
    ];
    const canPublish = ctx.can('publish');
    const permIssue = permissionIssue(ctx, 'publish');
    const wrap = el('div', { class: 'ad-studio-stack' });

    const statusHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'schedule-status' });
    if (data.schedule.error) statusHost.append(notice(data.schedule.error, 'err', 'schedule-load-error'));
    statusHost.append(
      el(
        'div',
        { class: 'ad-studio-row' },
        pill(summary.total + ' queued', 'neutral'),
        pill(summary.upcoming + ' upcoming', 'info'),
        pill(summary.due + ' due', summary.due ? 'warn' : 'neutral'),
        summary.nextPublishAt ? pill('next: ' + formatDate(summary.nextPublishAt), 'ok') : null,
        pill('runner: every 15 min', 'neutral')
      )
    );
    if (errored.length) {
      statusHost.append(
        notice(
          errored.length +
            ' scheduled ' +
            (errored.length === 1 ? 'entry has' : 'entries have') +
            ' a runner error (lastError): ' +
            errored.map((entry) => entry.path).join(', ') +
            '. Conflicting or invalid entries are preserved with lastError and need review before they can publish.',
          'err',
          'schedule-errors-warning'
        )
      );
    }
    if (summary.due > 0 && !errored.length) {
      statusHost.append(
        notice(
          summary.due +
            ' scheduled ' +
            (summary.due === 1 ? 'entry is' : 'entries are') +
            ' due now and waiting for the next scheduled-publish workflow run.',
          'warn',
          'schedule-due-warning'
        )
      );
    }
    statusHost.append(
      notice(
        'Queue changes are committed to .docs-cms/schedule.json on ' +
          ctx.config.branch +
          '. The GitHub Actions workflow .github/workflows/scheduled-publish.yml runs the queue every 15 minutes once the queue file is on the default branch; nothing publishes from this browser tab. Scheduled content is validated by the runner before each commit, and if the page changed on GitHub after it was scheduled the runner preserves the entry with lastError and attempts instead of overwriting the page.',
        'info',
        'schedule-workflow-info'
      )
    );
    wrap.append(
      panel('Schedule queue', [statusHost], {
        subtitle: 'Due entries run first, then upcoming entries by publish time, then entries with invalid timestamps.',
        testid: 'schedule-panel',
      })
    );

    const actionHost = el('div');
    wrap.append(actionHost);
    function showActionError(text: string): void {
      actionHost.replaceChildren(notice(text, 'err', 'schedule-action-error'));
      setStatusNotice('err', text);
    }

    function renderScheduleItem(entry: ScheduleEntry): HTMLElement {
      const isErrored = !!entry.lastError;
      const isDue = dueSet.has(entry.id) && !isErrored;
      const isUpcoming = upcomingSet.has(entry.id);
      const badge = isErrored
        ? pill('needs attention', 'err', 'schedule-item-badge')
        : isDue
          ? pill('due', 'warn', 'schedule-item-badge')
          : isUpcoming
            ? pill('scheduled', 'info', 'schedule-item-badge')
            : pill('unknown time', 'neutral', 'schedule-item-badge');
      const expectedLabel =
        entry.expectedSha === null
          ? 'new page (null)'
          : entry.expectedSha
            ? shortSha(entry.expectedSha)
            : 'not set';
      const previewLimit = 3000;
      const previewText =
        entry.content.length > previewLimit
          ? entry.content.slice(0, previewLimit) +
            '\n… [' +
            (entry.content.length - previewLimit) +
            ' more characters in the queue file]'
          : entry.content;
      const removeBtn = button(
        'Remove',
        () => {
          void onRemoveEntry(entry, removeBtn);
        },
        {
          variant: 'danger',
          testid: 'schedule-remove',
          disabled: !canPublish,
          title: canPublish ? 'Remove this entry from the schedule queue' : permIssue ?? 'Publishing permission required',
        }
      );
      const main = el(
        'div',
        { class: 'ad-studio-list-main' },
        el('div', { class: 'ad-studio-row' }, el('span', { class: 'ad-studio-path', text: entry.path }), badge),
        el(
          'span',
          { class: 'ad-studio-list-meta' },
          el('span', { text: 'publishAt: ' + formatDate(entry.publishAt), title: entry.publishAt }),
          el('span', { text: 'createdBy: ' + entry.createdBy }),
          el('span', { text: 'created: ' + formatDate(entry.createdAt) }),
          el('span', { text: 'expectedSha: ' + expectedLabel }),
          el('span', { text: 'attempts: ' + (entry.attempts ?? 0) }),
          el('span', { text: 'id: ' + entry.id })
        ),
        el('span', { class: 'ad-studio-muted', text: 'Commit message: ' + entry.message }),
        entry.lastError
          ? notice(
              'Last runner error: ' + entry.lastError + ' (attempts: ' + (entry.attempts ?? 0) + ')',
              'err',
              'schedule-item-error'
            )
          : null,
        el(
          'details',
          { 'data-testid': 'schedule-item-details' },
          el('summary', { text: 'Content preview (' + entry.content.length + ' characters)' }),
          codeBlock(previewText, { testid: 'schedule-item-content' })
        )
      );
      return el(
        'div',
        {
          class: 'ad-studio-list-item',
          'data-testid': 'schedule-item',
          'data-entry-id': entry.id,
          'data-schedule-state': isErrored ? 'error' : isDue ? 'due' : isUpcoming ? 'upcoming' : 'unknown',
        },
        main,
        el('div', { class: 'ad-studio-list-actions' }, removeBtn)
      );
    }

    async function onRemoveEntry(entry: ScheduleEntry, trigger: HTMLButtonElement): Promise<void> {
      const key = 'remove-' + entry.id;
      if (locks.has(key)) return;
      actionHost.replaceChildren();
      try {
        assertPermission(ctx, 'publish');
      } catch (err) {
        const text = studioErrorMessage(err, 'Remove scheduled update');
        showActionError(text);
        ctx.toast('err', 'Cannot remove scheduled update', text);
        return;
      }
      const confirmed = await ctx.confirm({
        title: 'Remove scheduled update?',
        message:
          'Remove the scheduled update for "' +
          entry.path +
          '" (publishAt ' +
          formatDate(entry.publishAt) +
          ') from the queue?',
        detail:
          'This commits the updated .docs-cms/schedule.json to GitHub. The page content on GitHub is not changed.',
        confirmLabel: 'Remove entry',
        danger: true,
      });
      if (!confirmed) return;
      if (!host.isConnected) return;
      locks.add(key);
      trigger.disabled = true;
      trigger.textContent = 'Removing…';
      setStatusNotice(null, null);
      try {
        const store = createStore(ctx);
        const result = await store.updateJson(
          CMS_PATHS.schedule,
          SCHEDULE_FALLBACK,
          validateScheduleData,
          (current) => {
            const next = removeScheduleEntry(current, entry.id);
            if (next.entries.length === current.entries.length) return null;
            return { next, message: 'chore(cms): remove scheduled publish' };
          }
        );
        if (!result.result) {
          ctx.toast('warn', 'Entry already removed', entry.path + ' is no longer in the schedule queue.');
          if (!host.isConnected) return;
          await reload();
          return;
        }
        const commit = result.result;
        ctx.toast(
          'ok',
          'Scheduled update removed',
          entry.path + ' will not be published by the schedule workflow.',
          commit.commitUrl
        );
        ctx.setStatus('ok', 'Removed scheduled update for ' + entry.path, commit.commitUrl);
        setStatusNotice('ok', 'Removed scheduled update for ' + entry.path + '.');
        try {
          await ctx.logActivity({
            type: 'schedule.queued',
            summary: 'Removed scheduled publish for ' + entry.path,
            targetPath: entry.path,
            commitSha: commit.commitSha,
            metadata: { publishAt: entry.publishAt, entryId: entry.id, action: 'removed' },
          });
        } catch {
          /* activity history is best effort */
        }
        try {
          await ctx.repositoryChanged();
        } catch {
          /* cache invalidation is best effort */
        }
        if (!host.isConnected) return;
        await reload();
      } catch (err) {
        const text = studioErrorMessage(err, 'Remove scheduled update — Requires Contents: write');
        if (!host.isConnected) return;
        showActionError(text);
        ctx.toast('err', 'Could not remove scheduled update', text);
        ctx.setStatus('err', text);
      } finally {
        locks.delete(key);
        if (trigger.isConnected) {
          trigger.disabled = !canPublish;
          trigger.textContent = 'Remove';
        }
      }
    }

    const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'schedule-list' });
    if (!ordered.length) {
      listHost.append(
        emptyState(
          'No scheduled updates queued',
          data.schedule.error
            ? 'The schedule queue could not be loaded — Requires Contents: read on the GitHub token.'
            : 'Use the form below to queue a page update for a future publish time.',
          [],
          'schedule-empty'
        )
      );
    } else {
      for (const entry of ordered) listHost.append(renderScheduleItem(entry));
    }
    wrap.append(
      panel('Queued updates', [listHost], {
        subtitle: 'Upcoming and due entries in .docs-cms/schedule.json, including expectedSha, attempts and lastError.',
        testid: 'schedule-list-panel',
      })
    );

    /* queue form */
    const snapshot = data.snapshot.value;
    const allPages = snapshot.pages;
    let pages = allPages;
    let pagesNote: string | null = null;
    if (ctx.project) {
      const prefix = ctx.config.contentRoot.replace(/\/+$/, '') + '/' + ctx.project.slug + '/';
      const projectPages = allPages.filter((page) => page.path.startsWith(prefix));
      if (projectPages.length) pages = projectPages;
      else if (allPages.length) {
        pages = allPages;
        pagesNote = 'No pages were found under ' + prefix + '; listing all site pages instead.';
      }
    }
    const firstPage = pages.length ? pages[0] : null;
    const pageSelect = selectInput(
      pages.map((page) => [page.path, page.path]),
      { value: firstPage ? firstPage.path : '', testid: 'schedule-page', label: 'Target page' }
    );
    if (!pages.length) pageSelect.disabled = true;
    const contentArea = textArea({
      value: firstPage ? firstPage.text : '',
      testid: 'schedule-content',
      label: 'Scheduled page content',
      rows: 12,
      monospace: true,
      placeholder: 'Page Markdown/MDX content to publish…',
    });
    if (!pages.length) contentArea.disabled = true;
    pageSelect.addEventListener('change', () => {
      const page = pages.find((item) => item.path === pageSelect.value) ?? null;
      contentArea.value = page ? page.text : '';
    });
    const publishInput = textInput({
      value: toLocalDateTimeValue(new Date(now.getTime() + 60 * 60 * 1000)),
      testid: 'schedule-publish-at',
      label: 'Publish at (local time)',
      type: 'datetime-local',
    });
    const messageInput = textInput({
      value: 'docs: scheduled update',
      testid: 'schedule-message',
      label: 'Commit message',
      placeholder: 'docs: scheduled update',
    });
    const formErrorHost = el('div');
    function showFormError(text: string): void {
      formErrorHost.replaceChildren(notice(text, 'err', 'schedule-form-error'));
      setStatusNotice('err', text);
    }

    async function onQueueUpdate(trigger: HTMLButtonElement): Promise<void> {
      const key = 'schedule-save';
      if (locks.has(key)) return;
      formErrorHost.replaceChildren();
      actionHost.replaceChildren();
      try {
        assertPermission(ctx, 'publish');
      } catch (err) {
        const text = studioErrorMessage(err, 'Queue scheduled update');
        showFormError(text);
        ctx.toast('err', 'Cannot schedule update', text);
        return;
      }
      const path = pageSelect.value;
      const content = contentArea.value;
      const message = messageInput.value.trim();
      const localValue = publishInput.value;
      if (!path) {
        showFormError('Choose a target page to schedule.');
        return;
      }
      const pathProblem = validateSchedulePath(path);
      if (pathProblem) {
        showFormError(pathProblem);
        return;
      }
      if (!content.trim()) {
        showFormError('Scheduled content must not be empty.');
        contentArea.focus();
        return;
      }
      if (!message) {
        showFormError('Enter a commit message for the scheduled update.');
        messageInput.focus();
        return;
      }
      const when = localValue ? new Date(localValue) : new Date(Number.NaN);
      if (!localValue || Number.isNaN(when.getTime())) {
        showFormError('Enter a valid publish date and time.');
        publishInput.focus();
        return;
      }
      if (when.getTime() <= Date.now()) {
        showFormError('Publish time must be in the future.');
        publishInput.focus();
        return;
      }
      if (entries.some((entry) => entry.path === path)) {
        showFormError('A schedule entry already exists for "' + path + '". Remove it before queueing another update.');
        return;
      }
      const publishAt = when.toISOString();
      locks.add(key);
      trigger.disabled = true;
      trigger.textContent = 'Scheduling…';
      setStatusNotice(null, null);
      try {
        const head = await ctx.client.resolveHead();
        const currentFile = await ctx.client.readText(path);
        const expectedSha: string | null = currentFile ? currentFile.sha : null;
        const createdBy = (ctx.actor || 'token-owner').trim() || 'token-owner';
        const input: ScheduleEntryInput = { path, content, message, publishAt, createdBy, expectedSha };
        // Validate through the schedule helper before confirming; updateJson validates again against the live queue.
        addScheduleEntry({ version: 1, entries: [] }, input, new Date());
        if (!host.isConnected) return;
        const confirmed = await ctx.confirm({
          title: 'Queue scheduled update?',
          message: 'Schedule "' + path + '" to publish at ' + formatDate(publishAt) + '?',
          detail:
            'Expected page blob SHA: ' +
            (expectedSha ?? 'new page (null)') +
            ' · Current head of ' +
            ctx.config.branch +
            ': ' +
            shortSha(head) +
            '. This commits .docs-cms/schedule.json to GitHub. The GitHub Actions workflow .github/workflows/scheduled-publish.yml runs the queue every 15 minutes once it is on the default branch; nothing publishes from this browser tab.',
          confirmLabel: 'Queue update',
        });
        if (!confirmed) return;
        if (!host.isConnected) return;
        const store = createStore(ctx);
        const saved = await store.updateJson(
          CMS_PATHS.schedule,
          SCHEDULE_FALLBACK,
          validateScheduleData,
          (current) => ({
            next: addScheduleEntry(current, input, new Date()),
            message: 'chore(cms): queue scheduled publish',
          })
        );
        const commit = saved.result;
        if (!commit) throw new Error('The schedule queue update was not committed.');
        const added = saved.data.entries.find((entry) => entry.path === path);
        ctx.toast(
          'ok',
          'Scheduled update queued',
          path + ' is queued for ' + formatDate(publishAt) + '.',
          commit.commitUrl
        );
        ctx.setStatus('ok', 'Queued scheduled update for ' + path, commit.commitUrl);
        setStatusNotice(
          'ok',
          'Queued scheduled update for ' +
            path +
            ' at ' +
            formatDate(publishAt) +
            '. The scheduled-publish workflow will apply it on its next run after that time.'
        );
        try {
          await ctx.logActivity({
            type: 'schedule.queued',
            summary: 'Queued scheduled publish for ' + path + ' at ' + publishAt,
            targetPath: path,
            commitSha: commit.commitSha,
            metadata: {
              publishAt,
              expectedSha: expectedSha ?? 'new',
              ...(added ? { entryId: added.id } : {}),
            },
          });
        } catch {
          /* activity history is best effort */
        }
        try {
          await ctx.repositoryChanged();
        } catch {
          /* cache invalidation is best effort */
        }
        if (!host.isConnected) return;
        await reload();
      } catch (err) {
        const text = studioErrorMessage(err, 'Queue scheduled update — Requires Contents: write');
        if (!host.isConnected) return;
        showFormError(text);
        ctx.toast('err', 'Could not queue scheduled update', text);
        ctx.setStatus('err', text);
      } finally {
        locks.delete(key);
        if (trigger.isConnected) {
          trigger.disabled = !canPublish || !pages.length;
          trigger.textContent = 'Schedule update';
        }
      }
    }

    const saveBtn = button(
      'Schedule update',
      () => {
        void onQueueUpdate(saveBtn);
      },
      { variant: 'primary', testid: 'schedule-save', disabled: !canPublish || !pages.length }
    );

    const formChildren: Array<Node | string | null | undefined | false> = [];
    if (data.snapshot.error) formChildren.push(notice(data.snapshot.error, 'warn', 'schedule-snapshot-error'));
    if (pagesNote) formChildren.push(notice(pagesNote, 'info', 'schedule-pages-note'));
    if (!pages.length) {
      formChildren.push(
        notice(
          data.snapshot.error
            ? 'Pages could not be loaded from the repository snapshot, so there is no target page to schedule.'
            : 'No pages were found under ' + ctx.config.contentRoot + ' to schedule.',
          'warn',
          'schedule-no-pages'
        )
      );
    }
    formChildren.push(
      el(
        'div',
        { class: 'ad-studio-fields' },
        field(
          'Target page',
          pageSelect,
          pages.length
            ? 'Choose the page file to replace when the scheduled update publishes.'
            : 'No target pages are available.'
        ),
        field(
          'Publish at (local time)',
          publishInput,
          'The scheduled-publish workflow runs every 15 minutes; the update is applied on the first run after this time.'
        ),
        el(
          'div',
          { class: 'full' },
          field('Commit message', messageInput, 'Used as the GitHub commit message when the runner publishes this update.')
        ),
        el(
          'div',
          { class: 'full' },
          field(
            'Page content (Markdown/MDX)',
            contentArea,
            'Pre-filled from the selected page. Editing it replaces the page content when published.'
          )
        )
      ),
      notice(
        'Warning: the scheduled content replaces the entire page file (including frontmatter) when published. If the page changes on GitHub before publishAt, the runner records lastError and preserves the entry instead of overwriting the page.',
        'warn',
        'schedule-replace-warning'
      )
    );
    if (permIssue) formChildren.push(notice(permIssue, 'warn', 'schedule-permission'));
    formChildren.push(formErrorHost, el('div', { class: 'ad-studio-row' }, saveBtn));

    wrap.append(
      panel('Queue a scheduled update', formChildren, {
        subtitle: 'Commits the update to .docs-cms/schedule.json; the GitHub Actions workflow publishes it at the scheduled time.',
        testid: 'schedule-form',
      })
    );

    return wrap;
  }

  /* ---------------------------------------------------------- tab mounting */
  function renderActiveTab(): void {
    runsErrorSlot = null;
    runsNoticeSlot = null;
    let node: HTMLElement;
    if (activeTab === 'runs') node = renderRunsTab();
    else if (activeTab === 'previews') node = renderPreviewsTab();
    else if (activeTab === 'schedule') node = renderScheduleTab();
    else node = renderOverviewTab();
    contentHost.replaceChildren(node);
  }

  function rerender(): void {
    renderTabs();
    renderActiveTab();
  }

  async function reload(): Promise<boolean> {
    if (reloading) return false;
    reloading = true;
    try {
      const next = await loadAll(ctx);
      if (!host.isConnected) return false;
      data = next;
      rerender();
      return true;
    } catch (err) {
      if (host.isConnected) {
        const text = studioErrorMessage(err, 'Publishing refresh');
        setStatusNotice('err', text);
        ctx.toast('err', 'Could not refresh publishing data', text);
      }
      return false;
    } finally {
      reloading = false;
    }
  }

  /* ------------------------------------------------------------ run actions */
  async function onRerunRun(run: WorkflowRunInfo, trigger: HTMLButtonElement): Promise<void> {
    const key = 'rerun-' + run.id;
    if (locks.has(key)) return;
    const label = (run.name || 'Workflow run') + ' #' + run.runNumber;
    const confirmed = await ctx.confirm({
      title: 'Rerun workflow run?',
      message: 'Re-run "' + label + '" on GitHub?',
      detail:
        'GitHub will start a new attempt of this workflow run on branch ' +
        (run.branch || ctx.config.branch) +
        '. Requires Actions: write on the GitHub token.',
      confirmLabel: 'Rerun workflow',
    });
    if (!confirmed) return;
    if (!host.isConnected) return;
    locks.add(key);
    if (trigger.isConnected) {
      trigger.disabled = true;
      trigger.textContent = 'Rerunning…';
    }
    runsActionError = null;
    runsActionNotice = null;
    syncRunsMessages();
    setStatusNotice(null, null);
    try {
      await ctx.client.rerunWorkflow(run.id);
      ctx.toast('ok', 'Workflow rerun requested', label + ' will run again.');
      ctx.setStatus('ok', 'Rerun requested for ' + label);
      if (!host.isConnected) return;
      runsActionNotice =
        'Rerun requested for "' +
        label +
        '". GitHub may take a few seconds to update the run — use Refresh data to check again.';
      await reload();
      if (!host.isConnected) return;
      syncRunsMessages();
    } catch (err) {
      const text = studioErrorMessage(err, 'Rerun workflow — Requires Actions: write');
      if (!host.isConnected) return;
      runsActionError = text;
      runsActionNotice = null;
      syncRunsMessages();
      setStatusNotice('err', text);
      ctx.toast('err', 'Could not rerun workflow', text);
      ctx.setStatus('err', text);
    } finally {
      locks.delete(key);
      if (trigger.isConnected) {
        trigger.disabled = false;
        trigger.textContent = 'Rerun';
      }
    }
  }

  async function onDispatchDeploy(trigger?: HTMLButtonElement): Promise<void> {
    const key = 'dispatch-deploy';
    if (locks.has(key)) return;
    const workflow = findDeployWorkflow();
    if (!workflow) {
      const text = data.workflows.error
        ? 'Workflow list unavailable: ' + data.workflows.error
        : 'No deploy workflow (deploy.yml) was found in this repository.';
      runsActionError = text;
      runsActionNotice = null;
      syncRunsMessages();
      setStatusNotice('err', text);
      ctx.toast('warn', 'Deploy workflow unavailable', text);
      return;
    }
    const branch = ctx.config.branch;
    const confirmed = await ctx.confirm({
      title: 'Dispatch production deployment?',
      message: 'Run "' + workflow.name + '" on branch "' + branch + '"?',
      detail:
        'This triggers a real GitHub Actions workflow_dispatch that builds and deploys GitHub Pages from ' +
        branch +
        '. It publishes the current branch content to production (not a preview). Requires Actions: write on the GitHub token.',
      confirmLabel: 'Dispatch deploy',
    });
    if (!confirmed) return;
    if (!host.isConnected) return;
    locks.add(key);
    if (trigger && trigger.isConnected) {
      trigger.disabled = true;
      trigger.textContent = 'Dispatching…';
    }
    runsActionError = null;
    runsActionNotice = null;
    syncRunsMessages();
    setStatusNotice(null, null);
    try {
      await ctx.client.dispatchWorkflow(workflow.id, branch);
      ctx.toast('ok', 'Deploy workflow dispatched', 'Workflow dispatched; GitHub Pages will rebuild from ' + branch);
      ctx.setStatus('ok', 'Deploy workflow dispatched on ' + branch);
      if (!host.isConnected) return;
      runsActionNotice =
        'Workflow dispatched; GitHub Pages will rebuild from ' +
        branch +
        '. GitHub may take a few seconds to list the new run — use Refresh data to check again.';
      await reload();
      if (!host.isConnected) return;
      syncRunsMessages();
      setStatusNotice('ok', 'Workflow dispatched; GitHub Pages will rebuild from ' + branch + '.');
    } catch (err) {
      const text = studioErrorMessage(err, 'Dispatch deploy workflow — Requires Actions: write');
      if (!host.isConnected) return;
      runsActionError = text;
      runsActionNotice = null;
      syncRunsMessages();
      setStatusNotice('err', text);
      ctx.toast('err', 'Could not dispatch deploy workflow', text);
      ctx.setStatus('err', text);
    } finally {
      locks.delete(key);
      if (trigger && trigger.isConnected) {
        trigger.disabled = false;
        trigger.textContent = 'Dispatch deploy workflow';
      }
    }
  }

  /* --------------------------------------------------------------- assemble */
  root.append(header, statusNoticeSlot, tabBar, contentHost);
  renderTabs();
  renderActiveTab();
  host.replaceChildren(root);

  const commands: CommandItem[] = [
    {
      id: 'publishing-refresh',
      title: 'Publishing: refresh dashboard',
      category: 'Publishing',
      keywords: ['publishing', 'deploy', 'deployment', 'workflow', 'runs', 'refresh'],
      run: () => ctx.refresh(),
    },
    {
      id: 'publishing-view-runs',
      title: 'Publishing: show workflow runs',
      category: 'Publishing',
      keywords: ['publishing', 'actions', 'workflow', 'runs', 'jobs'],
      run: () => selectTab('runs'),
    },
    {
      id: 'publishing-view-previews',
      title: 'Publishing: show preview deployments',
      category: 'Publishing',
      keywords: ['publishing', 'preview', 'pull request', 'pr'],
      run: () => selectTab('previews'),
    },
    {
      id: 'publishing-view-schedule',
      title: 'Publishing: show scheduled publishing',
      category: 'Publishing',
      keywords: ['publishing', 'schedule', 'queue', 'publish later'],
      run: () => selectTab('schedule'),
    },
    {
      id: 'publishing-dispatch-deploy',
      title: 'Publishing: dispatch deploy workflow',
      category: 'Publishing',
      keywords: ['publishing', 'deploy', 'dispatch', 'production', 'workflow'],
      permission: 'publish',
      run: () => {
        selectTab('runs');
        return onDispatchDeploy();
      },
    },
  ];
  ctx.registerCommands(commands);
}
