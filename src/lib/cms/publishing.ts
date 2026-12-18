/*
 * Pure publishing dashboard logic for the documentation CMS (Phases 6 & 7).
 *
 * Everything here derives UI state and history from GitHub Actions runs,
 * deployments, Pages builds, commits, scheduled entries and preview pull
 * requests. No network calls are made inside this module; missing data is
 * reported as unknown/unavailable instead of being guessed.
 */
import type {
  DeploymentInfo,
  DeploymentStatusInfo,
  PagesBuildInfo,
  PreviewInfo,
  PublishingState,
  ScheduleData,
  ScheduleEntry,
  WorkflowInfo,
  WorkflowJobInfo,
  WorkflowJobStep,
  WorkflowRunInfo,
} from './models.ts';
import type { CommitSummary } from '../editor/github.ts';

/* --------------------------------------------------------------- helpers */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function norm(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function parseTime(value: unknown): number {
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  return Date.parse(value);
}

function dateMs(value: unknown): number {
  const ms = parseTime(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/** Sort comparator: newer dates first; missing/invalid dates last; equals keep input order. */
function compareDatesDesc(a: string | undefined, b: string | undefined): number {
  const ta = dateMs(a);
  const tb = dateMs(b);
  if (ta === tb) return 0;
  return tb > ta ? 1 : -1;
}

function numericDesc(a: number, b: number): number {
  const va = Number.isFinite(a) ? a : 0;
  const vb = Number.isFinite(b) ? b : 0;
  return vb - va;
}

function sameSha(a: unknown, b: unknown): boolean {
  const left = norm(a);
  return left !== '' && left === norm(b);
}

function sortRunsNewestFirst(runs: WorkflowRunInfo[]): WorkflowRunInfo[] {
  return runs
    .filter((run) => run && typeof run === 'object')
    .map((run, index) => ({ run, index }))
    .sort((x, y) => {
      const cmp = compareDatesDesc(x.run.createdAt || x.run.updatedAt, y.run.createdAt || y.run.updatedAt);
      if (cmp !== 0) return cmp;
      const byId = numericDesc(x.run.id, y.run.id);
      return byId !== 0 ? byId : x.index - y.index;
    })
    .map((item) => item.run);
}

function sortDeploymentsNewestFirst(deployments: DeploymentInfo[]): DeploymentInfo[] {
  return deployments
    .filter((deployment) => deployment && typeof deployment === 'object')
    .map((deployment, index) => ({ deployment, index }))
    .sort((x, y) => {
      const cmp = compareDatesDesc(
        x.deployment.updatedAt || x.deployment.createdAt,
        y.deployment.updatedAt || y.deployment.createdAt
      );
      if (cmp !== 0) return cmp;
      const byId = numericDesc(x.deployment.id, y.deployment.id);
      return byId !== 0 ? byId : x.index - y.index;
    })
    .map((item) => item.deployment);
}

/** Human-readable duration; empty string when the duration is unknown. */
export function formatDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  const rounded = Math.round(ms);
  if (rounded < 1000) return rounded === 0 ? '0s' : `${rounded}ms`;
  const totalSeconds = Math.floor(rounded / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return seconds ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

/* -------------------------------------------------------- workflow runs */

export type RunState = 'pending' | 'running' | 'success' | 'failure' | 'cancelled' | 'unknown';
export type RunOutcome = 'pending' | 'success' | 'failure' | 'cancelled' | 'unknown';

function stateFromConclusion(conclusion: string): RunState {
  if (conclusion === 'success') return 'success';
  if (
    conclusion === 'failure' ||
    conclusion === 'timed_out' ||
    conclusion === 'startup_failure' ||
    conclusion === 'action_required'
  ) {
    return 'failure';
  }
  if (conclusion === 'cancelled' || conclusion === 'canceled') return 'cancelled';
  return 'unknown';
}

/** Map a GitHub Actions run status/conclusion pair to a coarse state. */
export function mapRunState(run: Pick<WorkflowRunInfo, 'status' | 'conclusion'>): RunState {
  if (!run || typeof run !== 'object') return 'unknown';
  const status = norm(run.status);
  const conclusion = norm(run.conclusion);
  if (
    status === 'queued' ||
    status === 'waiting' ||
    status === 'pending' ||
    status === 'requested' ||
    status === 'waiting_for_review'
  ) {
    return 'pending';
  }
  if (status === 'in_progress' || status === 'running' || status === 'building') return 'running';
  if (status === 'completed' || (!status && conclusion)) return stateFromConclusion(conclusion);
  return 'unknown';
}

/** Collapse run state to the outcome used for badges: pending covers queued and running. */
export function runOutcome(run: Pick<WorkflowRunInfo, 'status' | 'conclusion'>): RunOutcome {
  const state = mapRunState(run);
  if (state === 'pending' || state === 'running') return 'pending';
  return state;
}

/** Wall-clock duration from createdAt to updatedAt, or null when timestamps are unusable. */
export function runDurationMs(run: Pick<WorkflowRunInfo, 'createdAt' | 'updatedAt'>): number | null {
  if (!run || typeof run !== 'object') return null;
  const start = parseTime(run.createdAt);
  const end = parseTime(run.updatedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

export type WorkflowPattern = string | RegExp;

const DEFAULT_DEPLOY_PATTERNS: WorkflowPattern[] = ['deploy', 'publish', 'pages', 'github-pages', 'preview'];
const DEFAULT_PREVIEW_PATTERNS: WorkflowPattern[] = ['preview'];

function workflowFields(workflow: WorkflowInfo | WorkflowRunInfo): string[] {
  if (!workflow || typeof workflow !== 'object') return [];
  const fields: string[] = [];
  if (typeof workflow.name === 'string' && workflow.name.trim()) fields.push(workflow.name);
  if ('path' in workflow && typeof (workflow as WorkflowInfo).path === 'string') {
    const path = (workflow as WorkflowInfo).path.trim();
    if (path) fields.push(path);
  }
  return fields;
}

function matchesPatterns(fields: string[], patterns: WorkflowPattern[]): boolean {
  for (const field of fields) {
    const lower = field.toLowerCase();
    for (const pattern of patterns) {
      if (pattern instanceof RegExp) {
        pattern.lastIndex = 0;
        const matchedOriginal = pattern.test(field);
        pattern.lastIndex = 0;
        if (matchedOriginal || pattern.test(lower)) return true;
      } else if (typeof pattern === 'string') {
        const needle = pattern.trim().toLowerCase();
        if (needle && lower.includes(needle)) return true;
      }
    }
  }
  return false;
}

/**
 * True for workflows whose name or path identifies a deploy/publish/Pages or
 * preview workflow. Custom patterns replace the defaults.
 */
export function isDeployWorkflow(workflow: WorkflowInfo | WorkflowRunInfo, patterns?: WorkflowPattern[]): boolean {
  const active = Array.isArray(patterns) && patterns.length ? patterns : DEFAULT_DEPLOY_PATTERNS;
  return matchesPatterns(workflowFields(workflow), active);
}

/** True for workflows whose name or path identifies a preview build. */
export function isPreviewWorkflow(workflow: WorkflowInfo | WorkflowRunInfo, patterns?: WorkflowPattern[]): boolean {
  const active = Array.isArray(patterns) && patterns.length ? patterns : DEFAULT_PREVIEW_PATTERNS;
  return matchesPatterns(workflowFields(workflow), active);
}

/** Runs whose head commit matches sha (case-insensitive full SHA), order preserved. */
export function matchRunsToCommit(runs: WorkflowRunInfo[], sha: string): WorkflowRunInfo[] {
  const target = norm(sha);
  if (!target) return [];
  return (Array.isArray(runs) ? runs : []).filter((run) => run && sameSha(run.headSha, target));
}

/* ------------------------------------------------------------ deployments */

export type DeploymentState = 'queued' | 'in_progress' | 'success' | 'failure' | 'inactive' | 'unknown';

/** Map a GitHub deployment/status state to a coarse state. */
export function mapDeploymentState(state: string): DeploymentState {
  switch (norm(state)) {
    case 'success':
      return 'success';
    case 'in_progress':
      return 'in_progress';
    case 'queued':
    case 'pending':
      return 'queued';
    case 'failure':
    case 'error':
      return 'failure';
    case 'inactive':
      return 'inactive';
    default:
      return 'unknown';
  }
}

function latestDeploymentStatus(deployment: DeploymentInfo): DeploymentStatusInfo | null {
  const statuses = Array.isArray(deployment.statuses) ? deployment.statuses : [];
  let latest: DeploymentStatusInfo | null = null;
  for (const status of statuses) {
    if (!status || typeof status !== 'object') continue;
    if (!latest) {
      latest = status;
      continue;
    }
    const cmp = compareDatesDesc(
      latest.updatedAt || latest.createdAt,
      status.updatedAt || status.createdAt
    );
    // cmp > 0 means the candidate date sorts after (is newer than) the current one.
    if (cmp > 0) latest = status;
  }
  return latest;
}

/** Effective deployment state: latestState when recognized, else newest status. */
function deploymentStateOf(deployment: DeploymentInfo): DeploymentState {
  const mapped = mapDeploymentState(deployment.latestState);
  if (mapped !== 'unknown') return mapped;
  const latest = latestDeploymentStatus(deployment);
  return latest ? mapDeploymentState(latest.state) : 'unknown';
}

/** Environment URL for a deployment, falling back to its newest status entry. */
function deploymentUrlOf(deployment: DeploymentInfo): string {
  const direct = typeof deployment.environmentUrl === 'string' ? deployment.environmentUrl.trim() : '';
  if (direct) return direct;
  const latest = latestDeploymentStatus(deployment);
  return latest && typeof latest.environmentUrl === 'string' ? latest.environmentUrl.trim() : '';
}

/** Preview deployments are tracked separately from the production publishing state. */
export function isPreviewDeployment(deployment: DeploymentInfo): boolean {
  if (!deployment || typeof deployment !== 'object') return false;
  const env = norm(deployment.environment);
  return env.includes('preview') || /^pr[-_ ]?\d+$/.test(env);
}

export type PagesBuildState = 'pending' | 'building' | 'success' | 'failure' | 'unknown';

/** Map a GitHub Pages build status (`built`, `building`, `errored`, ...) to a coarse state. */
export function mapPagesBuildState(status: string): PagesBuildState {
  switch (norm(status)) {
    case 'built':
    case 'success':
      return 'success';
    case 'building':
    case 'in_progress':
      return 'building';
    case 'queued':
    case 'pending':
      return 'pending';
    case 'errored':
    case 'error':
    case 'failure':
      return 'failure';
    default:
      return 'unknown';
  }
}

/* ---------------------------------------------------------------- history */

export interface PublishingHistoryEntry {
  id: string;
  kind: 'run' | 'deployment' | 'pages-build';
  title: string;
  sha: string;
  state: string;
  conclusion: string;
  at: string;
  url?: string;
  detail?: string;
}

export function workflowRunToHistoryEntry(run: WorkflowRunInfo): PublishingHistoryEntry {
  const details: string[] = [];
  if (typeof run.runNumber === 'number' && Number.isFinite(run.runNumber) && run.runNumber > 0) {
    details.push(`Run #${run.runNumber}`);
  }
  if (typeof run.branch === 'string' && run.branch.trim()) details.push(`on ${run.branch.trim()}`);
  if (typeof run.event === 'string' && run.event.trim()) details.push(`via ${run.event.trim()}`);
  if (typeof run.displayTitle === 'string' && run.displayTitle.trim()) details.push(run.displayTitle.trim());
  const url = typeof run.htmlUrl === 'string' ? run.htmlUrl.trim() : '';
  const entry: PublishingHistoryEntry = {
    id: `run-${run.id}`,
    kind: 'run',
    title: run.name && run.name.trim() ? run.name.trim() : 'Workflow run',
    sha: typeof run.headSha === 'string' ? run.headSha : '',
    state: typeof run.status === 'string' ? run.status : '',
    conclusion: run.conclusion ?? '',
    at: run.updatedAt || run.createdAt || '',
  };
  if (url) entry.url = url;
  if (details.length) entry.detail = details.join(' · ');
  return entry;
}

export function deploymentToHistoryEntry(deployment: DeploymentInfo): PublishingHistoryEntry {
  const details: string[] = [];
  if (typeof deployment.ref === 'string' && deployment.ref.trim()) details.push(`Ref ${deployment.ref.trim()}`);
  if (typeof deployment.creator === 'string' && deployment.creator.trim()) details.push(`by ${deployment.creator.trim()}`);
  const description = (deployment.latestDescription || deployment.description || '').trim();
  if (description) details.push(description);
  const url = deploymentUrlOf(deployment);
  const latest = latestDeploymentStatus(deployment);
  const entry: PublishingHistoryEntry = {
    id: `deployment-${deployment.id}`,
    kind: 'deployment',
    title:
      typeof deployment.environment === 'string' && deployment.environment.trim()
        ? `Deployment to ${deployment.environment.trim()}`
        : 'Deployment',
    sha: typeof deployment.sha === 'string' ? deployment.sha : '',
    state: deployment.latestState || latest?.state || '',
    conclusion: '',
    at: deployment.updatedAt || deployment.createdAt || '',
  };
  if (url) entry.url = url;
  if (details.length) entry.detail = details.join(' · ');
  return entry;
}

export function pagesBuildToHistoryEntry(build: PagesBuildInfo): PublishingHistoryEntry {
  const details: string[] = [];
  const error = typeof build.errorMessage === 'string' ? build.errorMessage.trim() : '';
  if (error) details.push(`Error: ${error}`);
  if (typeof build.duration === 'number' && Number.isFinite(build.duration) && build.duration > 0) {
    details.push(`Duration ${formatDurationMs(build.duration)}`);
  }
  const url = typeof build.url === 'string' ? build.url.trim() : '';
  const entry: PublishingHistoryEntry = {
    id: `pages-build-${build.commit || 'unknown'}-${build.createdAt || build.updatedAt || 'unknown'}`,
    kind: 'pages-build',
    title: 'GitHub Pages build',
    sha: typeof build.commit === 'string' ? build.commit : '',
    state: typeof build.status === 'string' ? build.status : '',
    conclusion: '',
    at: build.updatedAt || build.createdAt || '',
  };
  if (url) entry.url = url;
  if (details.length) entry.detail = details.join(' · ');
  return entry;
}

function mergeHistory(
  runs: WorkflowRunInfo[],
  deployments: DeploymentInfo[],
  pagesBuild: PagesBuildInfo | null
): PublishingHistoryEntry[] {
  const combined: Array<{ entry: PublishingHistoryEntry; index: number }> = [];
  for (const run of runs) combined.push({ entry: workflowRunToHistoryEntry(run), index: combined.length });
  for (const deployment of deployments) {
    combined.push({ entry: deploymentToHistoryEntry(deployment), index: combined.length });
  }
  if (pagesBuild) combined.push({ entry: pagesBuildToHistoryEntry(pagesBuild), index: combined.length });
  return combined
    .sort((a, b) => compareDatesDesc(a.entry.at, b.entry.at) || a.index - b.index)
    .map((item) => item.entry);
}

/* ----------------------------------------------------- publishing state */

export interface DerivePublishingStateInput {
  draft?: 'none' | 'unsaved' | 'saved';
  commit?: { sha: string; at?: string } | null;
  runs: WorkflowRunInfo[];
  deployments: DeploymentInfo[];
  pagesBuild?: PagesBuildInfo | null;
  deployWorkflowIds?: Array<number | string>;
}

export interface PublishingStateResult {
  state: PublishingState;
  label: string;
  detail: string;
  activeRun?: WorkflowRunInfo;
  activeDeployment?: DeploymentInfo;
  failedRun?: WorkflowRunInfo;
  failedDeployment?: DeploymentInfo;
  lastSuccessfulDeployment?: DeploymentInfo;
  lastFailedDeployment?: DeploymentInfo;
  lastDeployRun?: WorkflowRunInfo;
  lastBuild?: PagesBuildInfo | null;
  deployedSha?: string;
  history: PublishingHistoryEntry[];
}

/** Select deploy runs: explicit workflow IDs win, else deploy-ish names minus preview workflows. */
function selectDeployRuns(runs: WorkflowRunInfo[], deployWorkflowIds?: Array<number | string>): WorkflowRunInfo[] {
  const all = (Array.isArray(runs) ? runs : []).filter((run) => run && typeof run === 'object');
  if (Array.isArray(deployWorkflowIds) && deployWorkflowIds.length) {
    const ids = new Set(deployWorkflowIds.map((id) => String(id)));
    const byId = all.filter(
      (run) => run.workflowId !== undefined && run.workflowId !== null && ids.has(String(run.workflowId))
    );
    if (byId.length) return byId;
  }
  // Preview workflows are not production deploy candidates unless explicitly listed by ID.
  const deployish = all.filter((run) => isDeployWorkflow(run));
  return deployish.filter((run) => !isPreviewWorkflow(run));
}

function runHasName(run: WorkflowRunInfo): string {
  return run.name && run.name.trim() ? `"${run.name.trim()}"` : 'Deployment workflow';
}

function runLabel(run: WorkflowRunInfo): string {
  const number = typeof run.runNumber === 'number' && Number.isFinite(run.runNumber) ? ` (run #${run.runNumber})` : '';
  return `${runHasName(run)}${number}`;
}

/**
 * Derive the current publishing state for one document/commit from GitHub
 * signals. Local unsaved/saved drafts take precedence over commit state.
 */
export function derivePublishingState(input: DerivePublishingStateInput): PublishingStateResult {
  const allRuns = (Array.isArray(input?.runs) ? input.runs : []).filter((run) => run && typeof run === 'object');
  const allDeployments = (Array.isArray(input?.deployments) ? input.deployments : []).filter(
    (deployment) => deployment && typeof deployment === 'object'
  );
  const pagesBuild = input?.pagesBuild ?? null;
  const deployRuns = sortRunsNewestFirst(selectDeployRuns(allRuns, input?.deployWorkflowIds));
  const productionDeployments = sortDeploymentsNewestFirst(allDeployments.filter((d) => !isPreviewDeployment(d)));

  const lastSuccessfulDeployment = productionDeployments.find((d) => deploymentStateOf(d) === 'success');
  const lastFailedDeployment = productionDeployments.find((d) => deploymentStateOf(d) === 'failure');
  const history = mergeHistory(deployRuns, productionDeployments, pagesBuild);

  const result: PublishingStateResult = {
    state: 'unknown',
    label: 'Publishing status unknown',
    detail: '',
    lastBuild: pagesBuild,
    history,
  };
  if (lastSuccessfulDeployment) result.lastSuccessfulDeployment = lastSuccessfulDeployment;
  if (lastFailedDeployment) result.lastFailedDeployment = lastFailedDeployment;

  let state: PublishingState = 'unknown';
  let label = 'Publishing status unknown';
  let detail = '';
  let activeRun: WorkflowRunInfo | undefined;
  let activeDeployment: DeploymentInfo | undefined;
  let failedRun: WorkflowRunInfo | undefined;
  let failedDeployment: DeploymentInfo | undefined;
  let lastDeployRun: WorkflowRunInfo | undefined;
  let deployedSha: string | undefined = lastSuccessfulDeployment?.sha || undefined;

  const draft = input?.draft ?? 'none';
  const commit = input?.commit ?? null;
  const commitSha = commit && typeof commit.sha === 'string' ? commit.sha.trim() : '';

  if (draft === 'unsaved') {
    state = 'local-draft';
    label = 'Unsaved local changes';
    detail = 'You have unsaved changes in this browser. Save or publish to commit them to GitHub.';
  } else if (draft === 'saved') {
    state = 'saved-draft';
    label = 'Saved local draft';
    detail = 'Saved in this browser only; not yet committed to GitHub.';
  } else if (!commitSha) {
    state = 'unknown';
    label = 'Publishing status unknown';
    detail = 'No commit information is available. The token may lack Contents read permission or the repository has no commits yet.';
  } else {
    const commitRuns = deployRuns.filter((run) => sameSha(run.headSha, commitSha));
    lastDeployRun = commitRuns[0];

    const running = commitRuns.filter((run) => mapRunState(run) === 'running');
    const queued = commitRuns.filter((run) => mapRunState(run) === 'pending');
    const completed = commitRuns.filter((run) => {
      const runState = mapRunState(run);
      return runState !== 'running' && runState !== 'pending';
    });
    const latestCompleted = completed[0];
    const pagesForCommit = pagesBuild && sameSha(pagesBuild.commit, commitSha) ? pagesBuild : null;
    const commitDeployments = productionDeployments.filter((d) => sameSha(d.sha, commitSha));
    const latestDeployment = commitDeployments[0];
    const latestDeploymentState = latestDeployment ? deploymentStateOf(latestDeployment) : 'unknown';

    if (running.length) {
      activeRun = running[0];
      state = 'building';
      label = 'Building & deploying';
      detail = `Deployment workflow ${runLabel(activeRun)} is running${activeRun.branch ? ` on ${activeRun.branch}` : ''}.`;
    } else if (queued.length) {
      activeRun = queued[0];
      state = 'build-pending';
      label = 'Deployment queued';
      detail = `Deployment workflow ${runLabel(activeRun)} is queued${activeRun.branch ? ` on ${activeRun.branch}` : ''}.`;
    } else if (latestCompleted && runOutcome(latestCompleted) === 'failure') {
      failedRun = latestCompleted;
      state = 'build-failed';
      label = 'Build or deployment failed';
      detail = `Deployment workflow ${runLabel(latestCompleted)} failed${latestCompleted.conclusion ? ` (${latestCompleted.conclusion})` : ''}.`;
      if (latestDeployment && latestDeploymentState === 'failure') failedDeployment = latestDeployment;
    } else if (latestDeployment && latestDeploymentState === 'failure') {
      failedDeployment = latestDeployment;
      state = 'build-failed';
      label = 'Deployment failed';
      detail = `Deployment to ${latestDeployment.environment || 'production'} failed${latestDeployment.latestDescription ? `: ${latestDeployment.latestDescription}` : '.'}`;
    } else if (latestDeployment && latestDeploymentState === 'in_progress') {
      activeDeployment = latestDeployment;
      state = 'building';
      label = 'Deploying';
      detail = `Deployment to ${latestDeployment.environment || 'production'} is in progress.`;
    } else if (latestDeployment && latestDeploymentState === 'queued') {
      activeDeployment = latestDeployment;
      state = 'build-pending';
      label = 'Deployment queued';
      detail = `Deployment to ${latestDeployment.environment || 'production'} is queued.`;
    } else if (latestDeployment && latestDeploymentState === 'success') {
      state = 'published';
      label = 'Published';
      detail = `Deployment to ${latestDeployment.environment || 'production'} succeeded${
        latestDeployment.updatedAt ? ` (${latestDeployment.updatedAt})` : ''
      }.`;
      deployedSha = latestDeployment.sha || deployedSha;
    } else if (pagesForCommit && mapPagesBuildState(pagesForCommit.status) === 'building') {
      state = 'building';
      label = 'Building GitHub Pages';
      detail = 'GitHub Pages build is in progress.';
    } else if (pagesForCommit && mapPagesBuildState(pagesForCommit.status) === 'pending') {
      state = 'build-pending';
      label = 'GitHub Pages build queued';
      detail = 'GitHub Pages build is queued.';
    } else if (pagesForCommit && mapPagesBuildState(pagesForCommit.status) === 'failure') {
      state = 'build-failed';
      label = 'GitHub Pages build failed';
      detail = `GitHub Pages build failed${pagesForCommit.errorMessage ? `: ${pagesForCommit.errorMessage}` : '.'}`;
    } else if (pagesForCommit && mapPagesBuildState(pagesForCommit.status) === 'success') {
      state = 'build-success';
      label = 'Build succeeded';
      detail = 'GitHub Pages build succeeded; no deployment status was reported for this commit.';
      deployedSha = pagesForCommit.commit || deployedSha;
    } else if (latestCompleted && runOutcome(latestCompleted) === 'success') {
      state = 'build-success';
      label = 'Build succeeded';
      detail = `Deployment workflow ${runLabel(latestCompleted)} succeeded; no deployment status was reported for this commit.`;
    } else if (latestCompleted && runOutcome(latestCompleted) === 'cancelled') {
      state = 'committed';
      label = 'Deployment cancelled';
      detail = `The latest deployment workflow run ${runLabel(latestCompleted)} was cancelled; this commit is not marked as published.`;
    } else if (latestCompleted && runOutcome(latestCompleted) === 'unknown') {
      state = 'unknown';
      label = 'Deployment outcome unknown';
      detail = latestCompleted.conclusion
        ? `Deployment workflow ${runLabel(latestCompleted)} completed with conclusion "${latestCompleted.conclusion}".`
        : `Deployment workflow ${runLabel(latestCompleted)} completed without a reported conclusion.`;
    } else if (latestDeployment && latestDeploymentState === 'inactive') {
      state = 'committed';
      label = 'Deployment inactive';
      detail = `The latest deployment to ${latestDeployment.environment || 'production'} is inactive; this commit is not currently deployed.`;
    } else {
      state = 'committed';
      label = 'Committed to GitHub';
      if (!commitRuns.length && !pagesForCommit) {
        detail = 'No deployment workflow runs visible (token may lack Actions read permission or no run yet).';
      } else {
        detail = 'The commit is on GitHub but no successful deployment has been reported yet.';
      }
    }
  }

  result.state = state;
  result.label = label;
  result.detail = detail;
  if (activeRun) result.activeRun = activeRun;
  if (activeDeployment) result.activeDeployment = activeDeployment;
  if (failedRun) result.failedRun = failedRun;
  if (failedDeployment) result.failedDeployment = failedDeployment;
  if (lastDeployRun) result.lastDeployRun = lastDeployRun;
  if (deployedSha) result.deployedSha = deployedSha;
  return result;
}

/* ------------------------------------------------------- workflow jobs */

const FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);

/** Steps that reported a failure-ish conclusion, without inventing any log text. */
export function failedWorkflowSteps(job: WorkflowJobInfo): WorkflowJobStep[] {
  const steps = job && Array.isArray(job.steps) ? job.steps : [];
  return steps.filter((step) => step && FAILURE_CONCLUSIONS.has(norm(step.conclusion)));
}

/**
 * One-line description of a workflow job. When the job failed and GitHub
 * reported failed steps, those step names are summarized; no logs are
 * fabricated when step details are missing.
 */
export function describeWorkflowJob(job: WorkflowJobInfo): string {
  if (!job || typeof job !== 'object') return 'Workflow job details are unavailable.';
  const name = job.name && job.name.trim() ? `Job "${job.name.trim()}"` : `Job ${job.id}`;
  const conclusion = norm(job.conclusion);
  const status = norm(job.status);
  const failedSteps = failedWorkflowSteps(job);

  if (failedSteps.length) {
    const names = failedSteps.map((step) => `"${step.name && step.name.trim() ? step.name.trim() : `Step ${step.number}`}"`);
    const suffix = conclusion ? ` (${conclusion})` : '';
    return `${name} failed${suffix} at step${failedSteps.length === 1 ? '' : 's'} ${names.join(', ')}.`;
  }
  if (FAILURE_CONCLUSIONS.has(conclusion)) {
    return `${name} failed (${conclusion}); no failed step details were reported.`;
  }
  if (conclusion === 'cancelled' || conclusion === 'canceled') return `${name} was cancelled.`;
  if (status && status !== 'completed') {
    return `${name} is ${status.replace(/_/g, ' ')}${status === 'queued' ? '' : '.'}`;
  }
  if (conclusion === 'success') return `${name} succeeded.`;
  if (conclusion) return `${name} completed with conclusion "${conclusion}".`;
  return `${name} completed without a reported conclusion.`;
}

/* ------------------------------------------------------------- schedule */

const SCHEDULE_PATH_PREFIX = 'src/content/docs/';
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/** Strict ISO 8601 timestamp with timezone that names a real calendar instant. */
export function isValidIsoTimestamp(value: string): boolean {
  if (typeof value !== 'string') return false;
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millisecond = match[7] ? Number(match[7].padEnd(3, '0')) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false;
  let offsetMinutes = 0;
  if (match[8] !== 'Z') {
    const offsetHours = Number(match[10]);
    const offsetMinutesPart = Number(match[11]);
    if (offsetHours > 23 || offsetMinutesPart > 59) return false;
    offsetMinutes = (match[9] === '-' ? -1 : 1) * (offsetHours * 60 + offsetMinutesPart);
  }
  // UTC instant of the named wall clock; converting back must reproduce every input field.
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offsetMinutes * 60000;
  if (!Number.isFinite(utc)) return false;
  // Reject rolled-over dates such as 2026-02-31 by round-tripping the wall-clock fields.
  const check = new Date(utc + offsetMinutes * 60000);
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day &&
    check.getUTCHours() === hour &&
    check.getUTCMinutes() === minute &&
    check.getUTCSeconds() === second
  );
}

function isSafeScheduledPath(path: string): boolean {
  if (typeof path !== 'string' || !path || path.length > 300) return false;
  if (path !== path.trim()) return false;
  if (!path.startsWith(SCHEDULE_PATH_PREFIX)) return false;
  if (path.includes('\\') || CONTROL_CHARS.test(path)) return false;
  const extension = /\.(mdx?)$/.exec(path);
  if (!extension) return false;
  const rest = path.slice(SCHEDULE_PATH_PREFIX.length);
  const segments = rest.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.trim() !== segment) return false;
  }
  const file = segments[segments.length - 1];
  return file.length > extension[0].length;
}

/**
 * Validate one schedule queue entry. `now` is accepted for callers that
 * validate at a fixed time; past publishAt values are allowed because due
 * entries in the queue are re-validated too.
 */
export function validateScheduleEntry(entry: ScheduleEntry, _now?: Date): string[] {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return ['Schedule entry must be an object.'];
  const raw = entry as Partial<ScheduleEntry>;
  const errors: string[] = [];
  if (typeof raw.id !== 'string' || raw.id.trim() === '') {
    errors.push('A schedule entry needs a non-empty id.');
  }
  if (typeof raw.path !== 'string' || raw.path === '') {
    errors.push('A scheduled page path is required.');
  } else if (!isSafeScheduledPath(raw.path)) {
    errors.push(
      'Scheduled path must be a safe Markdown or MDX file under src/content/docs/ (for example src/content/docs/guides/page.mdx).'
    );
  }
  if (typeof raw.content !== 'string' || raw.content.trim() === '') {
    errors.push('Scheduled content must not be empty.');
  }
  if (typeof raw.message !== 'string' || raw.message.trim() === '') {
    errors.push('A commit message is required.');
  }
  if (typeof raw.publishAt !== 'string' || !isValidIsoTimestamp(raw.publishAt)) {
    errors.push('publishAt must be a valid ISO 8601 timestamp with a timezone (for example 2026-01-15T09:00:00Z).');
  }
  return errors;
}

/** Validate a list of schedule entries; messages are prefixed with the entry id/index. */
export function validateScheduleEntries(entries: ScheduleEntry[], now?: Date): string[] {
  if (!Array.isArray(entries)) return ['Schedule entries must be an array.'];
  const errors: string[] = [];
  const seen = new Map<string, number>();
  entries.forEach((entry, index) => {
    const rawId = entry && typeof entry === 'object' && typeof entry.id === 'string' ? entry.id.trim() : '';
    const label = rawId ? `Schedule entry "${rawId}"` : `Schedule entry #${index + 1}`;
    for (const error of validateScheduleEntry(entry, now)) errors.push(`${label}: ${error}`);
    if (rawId) {
      const prior = seen.get(rawId);
      if (prior !== undefined) errors.push(`${label}: duplicate id (also used by entry #${prior + 1}).`);
      else seen.set(rawId, index);
    }
  });
  return errors;
}

function timeOfNow(now: Date | undefined): number {
  const date = now instanceof Date ? now : new Date();
  return date.getTime();
}

/** Queue entries whose publishAt is valid and at or before now, soonest first. */
export function dueScheduleEntries(entries: ScheduleEntry[], now: Date = new Date()): ScheduleEntry[] {
  const nowMs = timeOfNow(now);
  if (!Number.isFinite(nowMs) || !Array.isArray(entries)) return [];
  return entries
    .map((entry, index) => ({
      entry,
      index,
      ms: entry && typeof entry === 'object' ? parseTime(entry.publishAt) : Number.NaN,
    }))
    .filter((item) => Number.isFinite(item.ms) && item.ms <= nowMs)
    .sort((a, b) => a.ms - b.ms || a.index - b.index)
    .map((item) => item.entry);
}

/** Queue entries whose publishAt is valid and in the future, soonest first. */
export function upcomingScheduleEntries(entries: ScheduleEntry[], now: Date = new Date()): ScheduleEntry[] {
  const nowMs = timeOfNow(now);
  if (!Number.isFinite(nowMs) || !Array.isArray(entries)) return [];
  return entries
    .map((entry, index) => ({
      entry,
      index,
      ms: entry && typeof entry === 'object' ? parseTime(entry.publishAt) : Number.NaN,
    }))
    .filter((item) => Number.isFinite(item.ms) && item.ms > nowMs)
    .sort((a, b) => a.ms - b.ms || a.index - b.index)
    .map((item) => item.entry);
}

/** Queue entries whose publishAt is valid and at or before now, most recent first. */
export function pastScheduleEntries(entries: ScheduleEntry[], now: Date = new Date()): ScheduleEntry[] {
  const nowMs = timeOfNow(now);
  if (!Number.isFinite(nowMs) || !Array.isArray(entries)) return [];
  return entries
    .map((entry, index) => ({
      entry,
      index,
      ms: entry && typeof entry === 'object' ? parseTime(entry.publishAt) : Number.NaN,
    }))
    .filter((item) => Number.isFinite(item.ms) && item.ms <= nowMs)
    .sort((a, b) => b.ms - a.ms || a.index - b.index)
    .map((item) => item.entry);
}

/** Pure add: validates the entry and rejects duplicate ids, returning a fresh version 1 envelope. */
export function addScheduleEntry(data: ScheduleData, entry: ScheduleEntry): ScheduleData {
  if (!data || typeof data !== 'object' || data.version !== 1 || !Array.isArray(data.entries)) {
    throw new Error('Schedule data must be a version 1 object with an entries array.');
  }
  const errors = validateScheduleEntry(entry);
  if (errors.length) throw new Error('Invalid schedule entry: ' + errors.join(' '));
  const id = entry.id.trim();
  if (data.entries.some((existing) => existing && typeof existing.id === 'string' && existing.id.trim() === id)) {
    throw new Error(`A schedule entry with id "${id}" already exists.`);
  }
  return { version: 1, entries: [...data.entries, entry] };
}

/** Pure remove by id; returns a fresh version 1 envelope (unchanged copy when the id is absent). */
export function removeScheduleEntry(data: ScheduleData, id: string): ScheduleData {
  const entries = data && Array.isArray(data.entries) ? data.entries : [];
  const target = typeof id === 'string' ? id.trim() : '';
  if (!target) return { version: 1, entries: entries.slice() };
  return {
    version: 1,
    entries: entries.filter(
      (entry) => !(entry && typeof entry.id === 'string' && entry.id.trim() === target)
    ),
  };
}

/* -------------------------------------------------------------- previews */

export interface PreviewPullRequestInput {
  number: number;
  title: string;
  state: string;
  branch: string;
  sha: string;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface BuildPreviewStatusInput {
  pullRequests: PreviewPullRequestInput[];
  runs: WorkflowRunInfo[];
  siteBase?: string;
  deployments?: DeploymentInfo[];
}

export type PreviewState = 'ready' | 'built' | 'building' | 'failed' | 'cancelled' | 'unavailable' | 'closed';

export interface PreviewStatusInfo extends PreviewInfo {
  previewState: PreviewState;
  runState?: RunState;
  runOutcome?: RunOutcome;
  runConclusion?: string | null;
  runId?: number;
  runNumber?: number;
  runUrl?: string;
  deployState?: DeploymentState;
}

function resolvePreviewUrl(rawUrl: string, siteBase: string): string | undefined {
  const value = rawUrl.trim();
  if (!value) return undefined;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('/') && !value.startsWith('//')) {
    const base = siteBase.trim().replace(/\/+$/, '');
    if (/^https?:\/\//i.test(base)) return base + value;
  }
  return undefined;
}

/** PR number encoded in a preview deployment's environment name or refs/pull/<n>/ ref. */
function deploymentPullRequestNumber(deployment: DeploymentInfo): number | null {
  const env = norm(deployment.environment);
  const byEnv = /^(?:preview[-_ ]?pr[-_ ]?|preview[-_ ]|pr[-_ ])(\d+)$/.exec(env);
  if (byEnv) return Number(byEnv[1]);
  const ref = typeof deployment.ref === 'string' ? deployment.ref.trim() : '';
  const byRef = /^refs\/pull\/(\d+)\//.exec(ref);
  if (byRef) return Number(byRef[1]);
  return null;
}

function matchPreviewDeployment(
  deployments: DeploymentInfo[],
  pr: { number: number; branch: string; sha: string }
): DeploymentInfo | null {
  const branch = pr.branch.trim();
  const sha = norm(pr.sha);
  const matched = deployments.filter((deployment) => {
    if (!deployment || typeof deployment !== 'object') return false;
    const explicit = deploymentPullRequestNumber(deployment);
    if (explicit !== null) return explicit === pr.number;
    const env = norm(deployment.environment);
    const previewEnv = env.includes('preview');
    const ref = typeof deployment.ref === 'string' ? deployment.ref.trim() : '';
    const refMatch = branch !== '' && ref === branch;
    const shaMatch = sha !== '' && sameSha(deployment.sha, sha);
    if (previewEnv) return refMatch || shaMatch;
    // A non-preview environment only counts when its ref is this PR's branch.
    return refMatch;
  });
  if (!matched.length) return null;
  return sortDeploymentsNewestFirst(matched)[0];
}

/**
 * Derive preview status for pull requests. `previewUrl` is only populated
 * from a real deployment environment URL (absolute, or root-relative resolved
 * against siteBase) whose deployment succeeded and whose PR is open; no
 * conventional preview URL is ever fabricated.
 */
export function buildPreviewStatus(input: BuildPreviewStatusInput): PreviewStatusInfo[] {
  const pullRequests = Array.isArray(input?.pullRequests) ? input.pullRequests : [];
  const runs = Array.isArray(input?.runs) ? input.runs : [];
  const deployments = Array.isArray(input?.deployments) ? input.deployments : [];
  const siteBase = typeof input?.siteBase === 'string' ? input.siteBase : '';
  const previewRuns = sortRunsNewestFirst(
    runs.filter((run) => run && typeof run === 'object' && isPreviewWorkflow(run))
  );
  const results: PreviewStatusInfo[] = [];

  for (const pr of pullRequests) {
    if (!pr || typeof pr !== 'object') continue;
    const number = typeof pr.number === 'number' && Number.isFinite(pr.number) ? pr.number : Number(pr.number);
    if (!Number.isFinite(number)) continue;
    const branch = typeof pr.branch === 'string' ? pr.branch.trim() : '';
    const sha = typeof pr.sha === 'string' ? pr.sha.trim() : '';
    const state = norm(pr.state) || 'open';
    const isOpen = state === 'open';

    const shaMatched = sha !== '' ? previewRuns.filter((run) => sameSha(run.headSha, sha)) : [];
    const branchMatched =
      branch !== ''
        ? previewRuns.filter((run) => !shaMatched.includes(run) && typeof run.branch === 'string' && run.branch.trim() === branch)
        : [];
    const run = shaMatched[0] ?? branchMatched[0];

    const deployment = matchPreviewDeployment(deployments, { number, branch, sha });
    const deployState = deployment ? deploymentStateOf(deployment) : undefined;
    const rawDeploymentUrl = deployment ? deploymentUrlOf(deployment) : '';
    const previewUrl =
      isOpen && deployment && deployState === 'success' && rawDeploymentUrl
        ? resolvePreviewUrl(rawDeploymentUrl, siteBase)
        : undefined;

    const info: PreviewStatusInfo = {
      number,
      title: typeof pr.title === 'string' ? pr.title : '',
      branch,
      sha,
      state,
      htmlUrl: typeof pr.htmlUrl === 'string' ? pr.htmlUrl : '',
      createdAt: typeof pr.createdAt === 'string' ? pr.createdAt : '',
      updatedAt: typeof pr.updatedAt === 'string' ? pr.updatedAt : '',
      previewState: 'unavailable',
    };
    if (previewUrl) info.previewUrl = previewUrl;
    if (deployState) info.deployState = deployState;
    if (run) {
      const runState = mapRunState(run);
      const outcome = runOutcome(run);
      info.runState = runState;
      info.runOutcome = outcome;
      info.runConclusion = run.conclusion ?? null;
      info.runId = run.id;
      info.runNumber = run.runNumber;
      if (typeof run.htmlUrl === 'string' && run.htmlUrl.trim()) info.runUrl = run.htmlUrl.trim();
      if (!isOpen) info.previewState = 'closed';
      else if (info.previewUrl) info.previewState = 'ready';
      else if (deployState === 'in_progress' || deployState === 'queued') info.previewState = 'building';
      else if (deployState === 'failure') info.previewState = 'failed';
      else if (outcome === 'pending') info.previewState = 'building';
      else if (outcome === 'success') info.previewState = 'built';
      else if (outcome === 'failure') info.previewState = 'failed';
      else if (outcome === 'cancelled') info.previewState = 'cancelled';
    } else if (!isOpen) {
      info.previewState = 'closed';
    } else if (info.previewUrl) {
      info.previewState = 'ready';
    } else if (deployState === 'in_progress' || deployState === 'queued') {
      info.previewState = 'building';
    } else if (deployState === 'failure') {
      info.previewState = 'failed';
    }
    results.push(info);
  }

  return results.sort((a, b) => {
    const aOpen = a.state === 'open' ? 0 : 1;
    const bOpen = b.state === 'open' ? 0 : 1;
    if (aOpen !== bOpen) return aOpen - bOpen;
    const byDate = compareDatesDesc(a.updatedAt || a.createdAt, b.updatedAt || b.createdAt);
    return byDate !== 0 ? byDate : b.number - a.number;
  });
}

const RESERVED_BRANCH_SEGMENTS = new Set(['main', 'master', 'gh-pages', 'head']);

/** True for lowercase alphanumeric segments with single hyphens (no slashes or dots). */
export function isSafePreviewBranchName(name: string): boolean {
  return typeof name === 'string' && name.length > 0 && name.length <= 60 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}

/**
 * Suggest a safe, lowercase branch segment from a title or slug, adding -2,
 * -3, ... when the candidate (or its last path segment in existing) is taken
 * and avoiding default branch names.
 */
export function suggestPreviewBranchName(titleOrSlug: string, existing: string[] = []): string {
  const raw = typeof titleOrSlug === 'string' ? titleOrSlug : '';
  let slug = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length > 40) slug = slug.slice(0, 40).replace(/-+$/g, '');
  if (!slug) slug = 'update';
  if (RESERVED_BRANCH_SEGMENTS.has(slug)) slug += '-preview';

  const taken = new Set<string>();
  for (const name of Array.isArray(existing) ? existing : []) {
    if (typeof name !== 'string') continue;
    const normalized = name.trim().toLowerCase();
    if (!normalized) continue;
    taken.add(normalized);
    const lastSegment = normalized.split('/').pop();
    if (lastSegment) taken.add(lastSegment);
  }

  let candidate = slug;
  let suffix = 2;
  while (taken.has(candidate) || RESERVED_BRANCH_SEGMENTS.has(candidate)) {
    candidate = `${slug}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/* -------------------------------------------------------------- dashboard */

export interface BuildPublishingDashboardInput {
  commits: CommitSummary[];
  runs: WorkflowRunInfo[];
  deployments: DeploymentInfo[];
  pagesBuild: PagesBuildInfo | null;
  workflows?: WorkflowInfo[];
  schedule?: ScheduleEntry[];
  previews?: PreviewInfo[];
  now?: Date;
}

export interface PublishingRunSummary {
  run: WorkflowRunInfo;
  state: RunState;
  outcome: RunOutcome;
  durationMs: number | null;
  durationLabel: string;
  isDeploy: boolean;
  isPreview: boolean;
  commit: CommitSummary | null;
  commitMatched: boolean;
  matchesCurrentCommit: boolean;
  commitTitle: string;
}

export interface PublishingScheduleSummary {
  upcoming: ScheduleEntry[];
  past: ScheduleEntry[];
  due: ScheduleEntry[];
  next?: ScheduleEntry;
  total: number;
}

export interface PublishingDashboardLinks {
  repoUrl?: string;
  actionsUrl?: string;
  deploymentsUrl?: string;
  pagesSettingsUrl?: string;
  commitUrl?: string;
  siteUrl?: string;
  activeRunUrl?: string;
  failedRunUrl?: string;
}

export interface PublishingDashboardFlags {
  hasCommits: boolean;
  hasRuns: boolean;
  hasDeployRuns: boolean;
  hasDeployWorkflows: boolean;
  hasDeployments: boolean;
  hasPagesBuild: boolean;
  actionsRunsVisible: boolean;
  actionsPermissionSuspected: boolean;
  hasActiveRuns: boolean;
  hasSchedule: boolean;
  hasUpcomingSchedule: boolean;
  hasDueSchedule: boolean;
  hasPreviews: boolean;
  hasSiteUrl: boolean;
}

export interface PublishingDashboard {
  generatedAt: string;
  state: PublishingState;
  label: string;
  detail: string;
  currentCommit: CommitSummary | null;
  deployedSha?: string;
  activeRun?: WorkflowRunInfo;
  activeDeployment?: DeploymentInfo;
  failedRun?: WorkflowRunInfo;
  failedDeployment?: DeploymentInfo;
  lastDeployRun?: WorkflowRunInfo;
  lastSuccessfulDeployment: DeploymentInfo | null;
  lastFailedDeployment: DeploymentInfo | null;
  lastBuild: PagesBuildInfo | null;
  activeRuns: WorkflowRunInfo[];
  recentRuns: PublishingRunSummary[];
  deployRuns: PublishingRunSummary[];
  deployments: DeploymentInfo[];
  pagesBuild: PagesBuildInfo | null;
  history: PublishingHistoryEntry[];
  stateResult: PublishingStateResult;
  schedule: PublishingScheduleSummary;
  previews: PreviewInfo[];
  deployWorkflows: WorkflowInfo[];
  deployWorkflowIds: Array<number | string>;
  links: PublishingDashboardLinks;
  flags: PublishingDashboardFlags;
  counts: {
    commits: number;
    runs: number;
    deployRuns: number;
    activeRuns: number;
    deployments: number;
    previews: number;
    upcomingSchedule: number;
    dueSchedule: number;
    history: number;
  };
}

function firstLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  const line = value.split(/\r?\n/)[0] ?? '';
  return line.trim();
}

function repoBaseFromUrls(urls: string[]): string | undefined {
  for (const raw of urls) {
    if (typeof raw !== 'string') continue;
    const match = /^(https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+?)(?:\/|$)/i.exec(raw.trim());
    if (match) return match[1].replace(/\.git$/i, '');
  }
  return undefined;
}

function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined;
}

/** Build the full publishing dashboard model from already-fetched GitHub data. */
export function buildPublishingDashboard(input: BuildPublishingDashboardInput): PublishingDashboard {
  const commits = (Array.isArray(input?.commits) ? input.commits : []).filter((c) => c && typeof c === 'object');
  const runs = (Array.isArray(input?.runs) ? input.runs : []).filter((r) => r && typeof r === 'object');
  const deployments = (Array.isArray(input?.deployments) ? input.deployments : []).filter((d) => d && typeof d === 'object');
  const pagesBuild = input?.pagesBuild ?? null;
  const workflows = (Array.isArray(input?.workflows) ? input.workflows : []).filter((w) => w && typeof w === 'object');
  const scheduleEntries = (Array.isArray(input?.schedule) ? input.schedule : []).filter((e) => e && typeof e === 'object');
  const previews = Array.isArray(input?.previews) ? input.previews : [];
  const now = input?.now instanceof Date && Number.isFinite(input.now.getTime()) ? input.now : new Date();

  const currentCommit = commits.length ? commits[0] : null;
  const deployWorkflows = workflows.filter((workflow) => isDeployWorkflow(workflow));
  const productionWorkflows = deployWorkflows.filter((workflow) => !isPreviewWorkflow(workflow));
  // Only production deploy workflow IDs are pinned so preview runs never drive publishing state.
  const deployWorkflowIds = productionWorkflows.map((workflow) => workflow.id);

  const stateResult = derivePublishingState({
    draft: 'none',
    commit: currentCommit ? { sha: currentCommit.sha, at: currentCommit.date } : null,
    runs,
    deployments,
    pagesBuild,
    ...(deployWorkflowIds.length ? { deployWorkflowIds } : {}),
  });

  const commitBySha = new Map<string, CommitSummary>();
  for (const commit of commits) {
    const key = norm(commit.sha);
    if (key && !commitBySha.has(key)) commitBySha.set(key, commit);
  }

  const sortedRuns = sortRunsNewestFirst(runs);
  const recentRuns: PublishingRunSummary[] = sortedRuns.map((run) => {
    const matched = commitBySha.get(norm(run.headSha)) ?? null;
    const durationMs = runDurationMs(run);
    return {
      run,
      state: mapRunState(run),
      outcome: runOutcome(run),
      durationMs,
      durationLabel: durationMs === null ? '' : formatDurationMs(durationMs),
      isDeploy: isDeployWorkflow(run),
      isPreview: isPreviewWorkflow(run),
      commit: matched,
      commitMatched: matched !== null,
      matchesCurrentCommit: !!(currentCommit && sameSha(run.headSha, currentCommit.sha)),
      commitTitle: matched ? firstLine(matched.message) : (run.displayTitle ?? ''),
    };
  });
  const deployRuns = recentRuns.filter((entry) => entry.isDeploy);
  const activeRuns = sortedRuns.filter((run) => {
    const state = mapRunState(run);
    return state === 'pending' || state === 'running';
  });
  const sortedDeployments = sortDeploymentsNewestFirst(deployments);

  const upcoming = upcomingScheduleEntries(scheduleEntries, now);
  const past = pastScheduleEntries(scheduleEntries, now);
  const due = dueScheduleEntries(scheduleEntries, now);
  const schedule: PublishingScheduleSummary = {
    upcoming,
    past,
    due,
    total: scheduleEntries.length,
    ...(upcoming.length ? { next: upcoming[0] } : {}),
  };

  const siteUrl =
    httpUrl(pagesBuild?.url) ??
    httpUrl(stateResult.lastSuccessfulDeployment ? deploymentUrlOf(stateResult.lastSuccessfulDeployment) : '');
  const repoBase = repoBaseFromUrls([
    ...commits.map((commit) => commit.htmlUrl ?? ''),
    ...runs.slice(0, 5).map((run) => run.htmlUrl ?? ''),
    ...workflows.map((workflow) => workflow.htmlUrl ?? ''),
  ]);
  const links: PublishingDashboardLinks = {};
  if (repoBase) {
    links.repoUrl = repoBase;
    links.actionsUrl = `${repoBase}/actions`;
    links.deploymentsUrl = `${repoBase}/deployments`;
    links.pagesSettingsUrl = `${repoBase}/settings/pages`;
  }
  if (httpUrl(currentCommit?.htmlUrl)) links.commitUrl = currentCommit?.htmlUrl.trim();
  if (siteUrl) links.siteUrl = siteUrl;
  if (httpUrl(stateResult.activeRun?.htmlUrl)) links.activeRunUrl = stateResult.activeRun?.htmlUrl.trim();
  if (httpUrl(stateResult.failedRun?.htmlUrl)) links.failedRunUrl = stateResult.failedRun?.htmlUrl.trim();

  const flags: PublishingDashboardFlags = {
    hasCommits: commits.length > 0,
    hasRuns: runs.length > 0,
    hasDeployRuns: deployRuns.length > 0,
    hasDeployWorkflows: deployWorkflows.length > 0 || runs.some((run) => isDeployWorkflow(run)),
    hasDeployments: deployments.length > 0,
    hasPagesBuild: pagesBuild !== null,
    actionsRunsVisible: runs.length > 0,
    actionsPermissionSuspected: runs.length === 0,
    hasActiveRuns: activeRuns.length > 0,
    hasSchedule: scheduleEntries.length > 0,
    hasUpcomingSchedule: upcoming.length > 0,
    hasDueSchedule: due.length > 0,
    hasPreviews: previews.length > 0,
    hasSiteUrl: Boolean(siteUrl),
  };

  const dashboard: PublishingDashboard = {
    generatedAt: now.toISOString(),
    state: stateResult.state,
    label: stateResult.label,
    detail: stateResult.detail,
    currentCommit,
    lastSuccessfulDeployment: stateResult.lastSuccessfulDeployment ?? null,
    lastFailedDeployment: stateResult.lastFailedDeployment ?? null,
    lastBuild: stateResult.lastBuild ?? null,
    activeRuns,
    recentRuns,
    deployRuns,
    deployments: sortedDeployments,
    pagesBuild,
    history: stateResult.history,
    stateResult,
    schedule,
    previews,
    deployWorkflows,
    deployWorkflowIds,
    links,
    flags,
    counts: {
      commits: commits.length,
      runs: runs.length,
      deployRuns: deployRuns.length,
      activeRuns: activeRuns.length,
      deployments: deployments.length,
      previews: previews.length,
      upcomingSchedule: upcoming.length,
      dueSchedule: due.length,
      history: stateResult.history.length,
    },
  };
  if (stateResult.deployedSha) dashboard.deployedSha = stateResult.deployedSha;
  if (stateResult.activeRun) dashboard.activeRun = stateResult.activeRun;
  if (stateResult.activeDeployment) dashboard.activeDeployment = stateResult.activeDeployment;
  if (stateResult.failedRun) dashboard.failedRun = stateResult.failedRun;
  if (stateResult.failedDeployment) dashboard.failedDeployment = stateResult.failedDeployment;
  if (stateResult.lastDeployRun) dashboard.lastDeployRun = stateResult.lastDeployRun;
  return dashboard;
}
