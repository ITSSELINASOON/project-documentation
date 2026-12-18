/*
 * Studio module: Automation & workflows (Phase 13).
 *
 * Manages repository-backed rules in `.docs-cms/automation.json`, reads
 * committed run history from `.docs-cms/automation-runs.json` and the
 * scheduled publishing queue from `.docs-cms/schedule.json`, and exposes local
 * webhook utilities (signature verification, event normalization).
 *
 * Rules are executed only by the GitHub Actions workflow
 * `.github/workflows/cms-automation.yml` (scripts/cms-automation-runner.mjs).
 * This module never sends webhooks, never creates run records and never fakes
 * execution; the only outbound side effect is an explicit, confirmed
 * `workflow_dispatch` request through the GitHub API.
 */
import type { StudioContext } from './types.ts';
import {
  CMS_PATHS,
  type CmsPermission,
  type CommandItem,
  type ScheduleData,
  type ScheduleEntry,
  type WorkflowInfo,
  type WorkflowRunInfo,
} from '../../../lib/cms/models.ts';
import type { JsonRead } from '../../../lib/cms/store.ts';
import { GitHubError } from '../../../lib/editor/github.ts';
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
  checkbox,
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
  AUTOMATION_ACTIONS,
  AUTOMATION_CATCHUP_WINDOW_MS,
  AUTOMATION_CHECKS,
  AUTOMATION_FALLBACK,
  AUTOMATION_POLL_INTERVAL_MINUTES,
  AUTOMATION_RUNS_FALLBACK,
  AUTOMATION_SEVERITIES,
  AUTOMATION_SEVERITY_RANK,
  AUTOMATION_TRIGGERS,
  MAX_AUTOMATION_DESCRIPTION,
  MAX_AUTOMATION_NAME,
  createAutomationRule,
  cronForRule,
  duplicateAutomationRule,
  evaluateRule,
  nextCronOccurrence,
  removeAutomationRule,
  upsertAutomationRule,
  validateAutomationData,
  validateAutomationRule,
  validateAutomationRunsData,
  validateCronExpression,
  type AutomationActionType,
  type AutomationConditions,
  type AutomationContext,
  type AutomationData,
  type AutomationIssue,
  type AutomationRule,
  type AutomationRuleInput,
  type AutomationRun,
  type AutomationRunsData,
  type AutomationSeverity,
  type AutomationTrigger,
} from '../../../lib/cms/automation.ts';
import {
  WEBHOOK_INFRASTRUCTURE_NOTE,
  normalizeWebhookEvent,
  signGitHubWebhookPayload,
  verifyGitHubWebhookSignature,
  webhookToAutomationContext,
  type WebhookSignatureAlgorithm,
} from '../../../lib/cms/webhooks.ts';
import {
  dueScheduleEntries,
  scheduleSummary,
  upcomingScheduleEntries,
} from '../../../lib/cms/schedule.ts';
import { runHealthChecks } from '../../../lib/cms/intelligence.ts';

/* --------------------------------------------------------------- constants */

const AUTOMATION_WORKFLOW_PATH = '.github/workflows/cms-automation.yml';
const SCHEDULED_WORKFLOW_PATH = '.github/workflows/scheduled-publish.yml';
const ACTIONS_SECRETS_DOCS = 'https://docs.github.com/en/actions/security-guides/using-secrets-in-github-actions';

/** Mirrors scripts/cms-automation-runner.mjs: health check codes are singular, rule check names are documented. */
const HEALTH_CHECK_ALIASES: Record<string, string> = { 'broken-link': 'broken-links' };

type TabId = 'rules' | 'runs' | 'schedule' | 'webhooks';

const TABS: ReadonlyArray<readonly [TabId, string]> = [
  ['rules', 'Rules & execution'],
  ['runs', 'Run history'],
  ['schedule', 'Scheduled publishing'],
  ['webhooks', 'Webhooks & signatures'],
];

/* ------------------------------------------------------------- local types */

type Loaded<T> = { ok: true; value: T } | { ok: false; error: string };

type WorkflowRunsState = { status: 'ok'; runs: WorkflowRunInfo[] } | { status: 'unavailable'; message: string };

interface LoadedData {
  automation: Loaded<JsonRead<AutomationData>>;
  runs: Loaded<JsonRead<AutomationRunsData>>;
  schedule: Loaded<JsonRead<ScheduleData>>;
  workflow: WorkflowInfo | null;
  workflowError: string | null;
  workflowRuns: WorkflowRunsState;
  loadedAt: string;
}

interface RuleDraft {
  name: string;
  description: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  schedule: string;
  checks: string[];
  minSeverity: '' | AutomationSeverity;
  pathPrefix: string;
  branch: string;
  event: string;
  action: AutomationActionType;
  webhookUrl: string;
  secretRef: string;
  message: string;
}

interface RuleEditorState {
  mode: 'create' | 'edit';
  ruleId: string | null;
  draft: RuleDraft;
  errors: string[];
  touched: boolean;
}

interface RuleFilterState {
  query: string;
  trigger: 'all' | AutomationTrigger;
  action: 'all' | AutomationActionType;
  enabled: 'all' | 'enabled' | 'disabled';
}

interface EvaluationState {
  scope: string;
  trigger: AutomationTrigger;
  branch: string;
  event: string;
}

interface EvaluationRow {
  ruleId: string;
  ruleName: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  action: AutomationActionType;
  matched: boolean;
  reason: string;
  issueFiltersActive: boolean;
  matchedIssues: number | null;
}

interface EvaluationResult {
  at: string;
  snapshotAt: string;
  trigger: AutomationTrigger;
  branch: string;
  event: string;
  totalIssues: number;
  healthSummary: { errors: number; warnings: number; info: number; pages: number };
  rows: EvaluationRow[];
  scopeLabel: string;
}

interface RunFilterState {
  status: 'all' | 'success' | 'failure';
  trigger: 'all' | AutomationTrigger;
  query: string;
}

/* ------------------------------------------------------------ DOM helpers */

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

function statCard(value: string, label: string, note: string, testid?: string): HTMLElement {
  return el(
    'div',
    { class: 'ad-studio-stat', 'data-testid': testid ?? null },
    el('span', { class: 'ad-studio-stat-value', text: value }),
    el('span', { class: 'ad-studio-stat-label', text: label }),
    el('span', { class: 'ad-studio-stat-note', text: note })
  );
}

/** A field wrapper for controls that contain their own labels (for example checkbox grids). */
function fieldGroup(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return el(
    'div',
    { class: 'ad-field ad-studio-field' },
    el('span', { text: label }),
    control,
    hint ? el('span', { class: 'ad-studio-field-hint', text: hint }) : null
  );
}

function fullWidth(node: HTMLElement): HTMLElement {
  node.classList.add('full');
  return node;
}

/* ----------------------------------------------------------- pure helpers */

function labelOf<T extends string>(pairs: ReadonlyArray<readonly [T, string]>, value: T): string {
  const found = pairs.find(([key]) => key === value);
  return found ? found[1] : value;
}

function formatUtc(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

function normalizePrefix(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/^(?:\.\/|\/)+/, '') : '';
}

function issueFiltersActive(conditions: AutomationConditions | undefined): boolean {
  const c = conditions ?? {};
  const checks = (Array.isArray(c.checks) ? c.checks : []).filter((check) => typeof check === 'string' && check.trim());
  return checks.length > 0 || c.minSeverity !== undefined || normalizePrefix(c.pathPrefix) !== '';
}

/** Counts issues accepted by the rule's issue filters using the same rules as evaluateRule. */
function countMatchedIssues(conditions: AutomationConditions | undefined, issues: readonly AutomationIssue[]): number {
  const c = conditions ?? {};
  const checks = (Array.isArray(c.checks) ? c.checks : [])
    .filter((check): check is string => typeof check === 'string')
    .map((check) => check.trim().toLowerCase())
    .filter(Boolean);
  const minRank = c.minSeverity ? (AUTOMATION_SEVERITY_RANK[c.minSeverity] ?? 0) : 0;
  const prefix = normalizePrefix(c.pathPrefix);
  let count = 0;
  for (const issue of issues) {
    if (checks.length > 0) {
      const code = issue.code.trim().toLowerCase();
      if (!checks.some((check) => check === 'all' || check === code)) continue;
    }
    if (minRank > 0) {
      const rank = Object.prototype.hasOwnProperty.call(AUTOMATION_SEVERITY_RANK, issue.severity)
        ? AUTOMATION_SEVERITY_RANK[issue.severity]
        : 0;
      if (rank < minRank) continue;
    }
    if (prefix) {
      const issuePath = normalizePrefix(issue.path);
      if (!issuePath || !issuePath.startsWith(prefix)) continue;
    }
    count += 1;
  }
  return count;
}

function describeConditions(conditions: AutomationConditions | undefined): string {
  const c = conditions ?? {};
  const parts: string[] = [];
  if (Array.isArray(c.checks) && c.checks.length) parts.push('checks: ' + c.checks.join(', '));
  if (c.minSeverity) parts.push('min severity: ' + c.minSeverity);
  if (c.pathPrefix) parts.push('path prefix: ' + c.pathPrefix);
  if (c.branch) parts.push('branch: ' + c.branch);
  if (c.event) parts.push('event: ' + c.event);
  return parts.length ? parts.join(' · ') : 'None (trigger only)';
}

function describeRuleConfig(rule: AutomationRule): string {
  const entries = Object.entries(rule.config ?? {});
  if (!entries.length) return 'No action config';
  return entries
    .map(([key, value]) => {
      const text = String(value);
      const shown = text.length > 160 ? text.slice(0, 157) + '…' : text;
      return key + '=' + shown;
    })
    .join(' · ');
}

function scheduleTextForRule(rule: AutomationRule, now: Date): string {
  if (rule.trigger !== 'schedule') return '';
  const cron = cronForRule(rule);
  if (!cron) return 'Schedule: ' + (rule.schedule || '(missing)') + ' (invalid cron expression)';
  try {
    const next = nextCronOccurrence(cron, now);
    if (!next) return 'Schedule: ' + cron + ' UTC · no occurrence within 366 days';
    return (
      'Schedule: ' +
      cron +
      ' UTC · next occurrence ' +
      formatUtc(next.toISOString()) +
      ' (' +
      formatDate(next.toISOString()) +
      ' local) · evaluated by the ~' +
      AUTOMATION_POLL_INTERVAL_MINUTES +
      '-minute GitHub Actions poll (may be delayed; not exact-minute)'
    );
  } catch {
    return 'Schedule: ' + cron + ' UTC · next occurrence unavailable';
  }
}

function filterRules(rules: readonly AutomationRule[], filter: RuleFilterState): AutomationRule[] {
  const query = filter.query.trim().toLowerCase();
  return rules.filter((rule) => {
    if (filter.trigger !== 'all' && rule.trigger !== filter.trigger) return false;
    if (filter.action !== 'all' && rule.action !== filter.action) return false;
    if (filter.enabled === 'enabled' && !rule.enabled) return false;
    if (filter.enabled === 'disabled' && rule.enabled) return false;
    if (!query) return true;
    const haystack = [
      rule.name,
      rule.description,
      rule.id,
      rule.trigger,
      rule.action,
      describeConditions(rule.conditions),
      describeRuleConfig(rule),
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(query);
  });
}

function webhookHost(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '(no URL)';
  try {
    return new URL(raw.trim()).host || '(invalid URL)';
  } catch {
    return '(invalid URL)';
  }
}

function normalizeWorkflowPath(path: unknown): string {
  return typeof path === 'string' ? path.trim().replace(/^\/+/, '').toLowerCase() : '';
}

function findWorkflow(workflows: readonly WorkflowInfo[], path: string): WorkflowInfo | null {
  const wanted = normalizeWorkflowPath(path);
  return workflows.find((workflow) => normalizeWorkflowPath(workflow.path) === wanted) ?? null;
}

function describeWorkflowApiError(error: unknown, scope: string): string {
  if (error instanceof GitHubError) {
    const suffix = error.message ? ' ' + error.message : '';
    if (error.kind === 'forbidden') {
      return scope + ' requires Actions: read permission on the GitHub token (HTTP 403).' + suffix;
    }
    if (error.kind === 'not_found') {
      return (
        scope +
        ': GitHub returned HTTP 404. Actions may be disabled, or the workflow or token permission is missing.' +
        suffix
      );
    }
    if (error.kind === 'rate_limit') return scope + ': GitHub rate limit reached. Wait a moment and try again.';
    if (error.kind === 'network') return scope + ': could not reach GitHub. Check your connection and retry.';
  }
  return studioErrorMessage(error, scope);
}

/* --------------------------------------------------------- draft mapping */

function defaultDraft(): RuleDraft {
  return {
    name: '',
    description: '',
    enabled: true,
    trigger: 'schedule',
    schedule: '0 6 * * *',
    checks: [],
    minSeverity: '',
    pathPrefix: '',
    branch: '',
    event: '',
    action: 'health-check',
    webhookUrl: '',
    secretRef: '',
    message: '',
  };
}

function draftFromRule(rule: AutomationRule): RuleDraft {
  const conditions = rule.conditions ?? {};
  return {
    name: rule.name,
    description: rule.description ?? '',
    enabled: rule.enabled,
    trigger: rule.trigger,
    schedule: rule.schedule ?? '0 6 * * *',
    checks: Array.isArray(conditions.checks) ? [...conditions.checks] : [],
    minSeverity: conditions.minSeverity ?? '',
    pathPrefix: conditions.pathPrefix ?? '',
    branch: conditions.branch ?? '',
    event: conditions.event ?? '',
    action: rule.action,
    webhookUrl: rule.config?.url ?? '',
    secretRef: rule.config?.secretRef ?? '',
    message: rule.config?.message ?? '',
  };
}

function conditionsFromDraft(draft: RuleDraft): AutomationConditions {
  const conditions: AutomationConditions = {};
  const checks = draft.checks.filter(Boolean);
  if (checks.length) conditions.checks = checks;
  if (draft.minSeverity) conditions.minSeverity = draft.minSeverity;
  const prefix = draft.pathPrefix.trim();
  if (prefix) conditions.pathPrefix = prefix;
  if (draft.branch.trim()) conditions.branch = draft.branch.trim();
  if (draft.event.trim()) conditions.event = draft.event.trim();
  return conditions;
}

function configFromDraft(draft: RuleDraft, existing?: AutomationRule): Record<string, string> {
  const config: Record<string, string> = {};
  const sameAction = existing !== undefined && existing.action === draft.action;
  if (sameAction && existing) {
    // Preserve extra non-form keys and non-webhook url/secretRef when the action is unchanged.
    for (const [key, value] of Object.entries(existing.config ?? {})) {
      if (key === 'message') continue;
      if (key === 'url' && draft.action === 'notify-webhook') continue;
      if (key === 'secretRef' && draft.action === 'notify-webhook') continue;
      config[key] = value;
    }
  }
  if (draft.action === 'notify-webhook') {
    const url = draft.webhookUrl.trim();
    if (url) config.url = url;
    const secretRef = draft.secretRef.trim();
    if (secretRef) config.secretRef = secretRef;
  }
  const message = draft.message.trim();
  if (message) config.message = message;
  return config;
}

function inputFromDraft(draft: RuleDraft, existing?: AutomationRule): AutomationRuleInput {
  const input: AutomationRuleInput = {
    name: draft.name,
    description: draft.description,
    enabled: draft.enabled,
    trigger: draft.trigger,
    conditions: conditionsFromDraft(draft),
    action: draft.action,
    config: configFromDraft(draft, existing),
  };
  if (draft.trigger === 'schedule') input.schedule = draft.schedule.trim().replace(/\s+/g, ' ');
  return input;
}

function candidateForDraft(draft: RuleDraft, existing: AutomationRule | null): Record<string, unknown> {
  const input = inputFromDraft(draft, existing ?? undefined);
  const nowIso = new Date().toISOString();
  return {
    id: existing ? existing.id : 'new-rule-preview',
    name: input.name,
    description: input.description ?? '',
    enabled: input.enabled ?? true,
    trigger: input.trigger,
    ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
    conditions: input.conditions ?? {},
    action: input.action,
    config: input.config ?? {},
    createdAt: existing ? existing.createdAt : nowIso,
    updatedAt: nowIso,
    ...(existing?.createdBy ? { createdBy: existing.createdBy } : {}),
    ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
  };
}

/* ------------------------------------------------------------------- render */

export async function render(host: HTMLElement, ctx: StudioContext): Promise<void> {
  host.replaceChildren(loadingState('Loading automation rules, run history and schedule…', 'automation-loading'));

  async function lookupWorkflows(): Promise<Loaded<WorkflowInfo[]>> {
    try {
      return { ok: true, value: await ctx.client.listWorkflows() };
    } catch (err) {
      return { ok: false, error: describeWorkflowApiError(err, 'Listing Actions workflows') };
    }
  }

  async function lookupWorkflowRuns(workflow: WorkflowInfo): Promise<WorkflowRunsState> {
    try {
      const runs = await ctx.client.listWorkflowRuns({ workflowId: workflow.id, perPage: 5 });
      return { status: 'ok', runs };
    } catch (err) {
      return { status: 'unavailable', message: describeWorkflowApiError(err, 'Listing automation workflow runs') };
    }
  }

  async function loadAll(): Promise<LoadedData> {
    const store = createStore(ctx);
    const [automation, runs, schedule, workflows] = await Promise.all([
      safeCall(
        store.readJson(CMS_PATHS.automation, AUTOMATION_FALLBACK, validateAutomationData),
        'Load automation rules'
      ),
      safeCall(
        store.readJson(CMS_PATHS.automationRuns, AUTOMATION_RUNS_FALLBACK, validateAutomationRunsData),
        'Load automation run history'
      ),
      safeCall(readSchedule(ctx), 'Load scheduled publishing queue'),
      lookupWorkflows(),
    ]);
    let workflow: WorkflowInfo | null = null;
    let workflowError: string | null = null;
    let workflowRuns: WorkflowRunsState;
    if (!workflows.ok) {
      workflowError = workflows.error;
      workflowRuns = { status: 'unavailable', message: workflows.error };
    } else {
      workflow = findWorkflow(workflows.value, AUTOMATION_WORKFLOW_PATH);
      if (!workflow) {
        workflowError =
          'GitHub did not return the workflow ' +
          AUTOMATION_WORKFLOW_PATH +
          ' for this repository. Confirm the file exists on the default branch and Actions is enabled.';
        workflowRuns = { status: 'unavailable', message: workflowError };
      } else {
        workflowRuns = await lookupWorkflowRuns(workflow);
      }
    }
    return { automation, runs, schedule, workflow, workflowError, workflowRuns, loadedAt: new Date().toISOString() };
  }

  let data: LoadedData;
  try {
    data = await loadAll();
  } catch (err) {
    if (!host.isConnected) return;
    host.replaceChildren(
      errorState(
        studioErrorMessage(err, 'Automation'),
        () => void render(host, ctx),
        'automation-load-error'
      )
    );
    return;
  }
  if (!host.isConnected) return;

  /* ----------------------------------------------------------- local state */

  let activeTab: TabId = 'rules';
  const locks = new Set<string>();
  let editor: RuleEditorState | null = null;
  let editorUi: { renderErrors: () => void; setBusy: (busy: boolean) => void } | null = null;
  const ruleFilter: RuleFilterState = { query: '', trigger: 'all', action: 'all', enabled: 'all' };
  const runFilter: RunFilterState = { status: 'all', trigger: 'all', query: '' };
  const evalState: EvaluationState = { scope: 'all', trigger: 'schedule', branch: ctx.config.branch, event: 'schedule' };
  let evaluation: EvaluationResult | null = null;
  let evalError: string | null = null;
  let dispatching = false;
  let dispatchMessage: { tone: Tone; text: string } | null = null;

  /* -------------------------------------------------------------- shell DOM */

  const statusHost = el('div', {
    class: 'ad-studio-muted',
    'data-testid': 'automation-status',
    role: 'status',
    'aria-live': 'polite',
  });
  const errorHost = el('div', {
    'data-testid': 'automation-error',
    role: 'alert',
    'aria-live': 'assertive',
  });
  const tabBar = el('div', {
    class: 'ad-studio-chip-row',
    role: 'tablist',
    'aria-label': 'Automation sections',
    'data-testid': 'automation-tabs',
  });
  const sectionHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'automation-panel' });

  function setStatusText(text: string, kind: 'idle' | 'ok' | 'warn' | 'err' = 'idle', href?: string): void {
    if (!host.isConnected) return;
    statusHost.textContent = text;
    ctx.setStatus(kind, text, href);
  }

  function showError(message: string): void {
    if (!host.isConnected) return;
    errorHost.replaceChildren(notice(message, 'err', 'automation-error-message'));
    setStatusText(message, 'err');
  }

  function clearError(): void {
    errorHost.replaceChildren();
  }

  function permissionTitle(permission: CmsPermission): string | undefined {
    return ctx.can(permission) ? undefined : permissionIssue(ctx, permission) ?? undefined;
  }

  function retryRefresh(): void {
    ctx.setStatus('idle', 'Refreshing automation data…');
    void ctx.refresh();
  }

  function selectTab(tab: TabId): void {
    if (activeTab === tab) return;
    activeTab = tab;
    clearError();
    renderTabs();
    renderActiveTab();
  }

  /* ---------------------------------------------------------- data reloads */

  function findRuleInLoaded(id: string | null): AutomationRule | undefined {
    if (!id || !data.automation.ok) return undefined;
    return data.automation.value.data.rules.find((rule) => rule.id === id);
  }

  async function reloadAutomation(): Promise<void> {
    const res = await safeCall(
      createStore(ctx).readJson(CMS_PATHS.automation, AUTOMATION_FALLBACK, validateAutomationData),
      'Load automation rules'
    );
    if (!host.isConnected) return;
    data.automation = res;
    data.loadedAt = new Date().toISOString();
    evaluation = null;
    if (res.ok) {
      const rules = res.value.data.rules;
      const currentEditor = editor;
      if (
        currentEditor &&
        currentEditor.mode === 'edit' &&
        (!currentEditor.ruleId || !rules.some((rule) => rule.id === currentEditor.ruleId))
      ) {
        editor = null;
        editorUi = null;
      }
      if (evalState.scope !== 'all' && !rules.some((rule) => rule.id === evalState.scope)) {
        evalState.scope = 'all';
      }
    }
  }

  /* ---------------------------------------------------- signature utilities */

  async function onVerifySignature(
    payloadInput: HTMLTextAreaElement,
    signatureInput: HTMLInputElement,
    secretInput: HTMLInputElement,
    algorithmSelect: HTMLSelectElement,
    resultHost: HTMLElement,
    verifyBtn: HTMLButtonElement
  ): Promise<void> {
    if (locks.has('webhook-verify')) return;
    const secret = secretInput.value;
    const signature = signatureInput.value.trim();
    const algorithm: WebhookSignatureAlgorithm = algorithmSelect.value === 'sha1' ? 'sha1' : 'sha256';
    if (!secret) {
      resultHost.replaceChildren(notice('Enter the webhook secret to verify a signature.', 'err'));
      return;
    }
    if (!signature) {
      resultHost.replaceChildren(notice('Enter the signature header value (for example sha256=<64 hex characters>).', 'err'));
      return;
    }
    if (!globalThis.crypto || !globalThis.crypto.subtle) {
      resultHost.replaceChildren(
        notice(
          'Web Crypto is unavailable in this browser context, so verification fails closed. Use verifyGitHubWebhookSignature in an environment with Web Crypto.',
          'err'
        )
      );
      return;
    }
    locks.add('webhook-verify');
    verifyBtn.disabled = true;
    verifyBtn.textContent = 'Verifying…';
    try {
      const valid = await verifyGitHubWebhookSignature({
        rawBody: payloadInput.value,
        signatureHeader: signature,
        secret,
        algorithm,
      });
      if (!host.isConnected) return;
      resultHost.replaceChildren(
        valid
          ? notice(
              'Valid: the signature matches this raw payload, secret and ' +
                algorithm +
                ' HMAC. Checked locally in your browser; nothing was sent, logged or stored.',
              'ok',
              'webhook-verify-valid'
            )
          : notice(
              'Invalid: the signature does not match this payload, secret or algorithm. Check that the raw body is byte-for-byte identical to what was sent and that the header prefix matches the selected algorithm (' +
                algorithm +
                '=).',
              'err',
              'webhook-verify-invalid'
            )
      );
    } catch (err) {
      if (host.isConnected) {
        resultHost.replaceChildren(notice('Verification failed: ' + studioErrorMessage(err, 'Verify webhook signature'), 'err'));
      }
    } finally {
      locks.delete('webhook-verify');
      if (verifyBtn.isConnected) {
        verifyBtn.disabled = false;
        verifyBtn.textContent = 'Verify signature locally';
      }
    }
  }

  async function onSignPayload(
    payloadInput: HTMLTextAreaElement,
    secretInput: HTMLInputElement,
    algorithmSelect: HTMLSelectElement,
    resultHost: HTMLElement,
    signBtn: HTMLButtonElement
  ): Promise<void> {
    if (locks.has('webhook-sign')) return;
    const secret = secretInput.value;
    const algorithm: WebhookSignatureAlgorithm = algorithmSelect.value === 'sha1' ? 'sha1' : 'sha256';
    if (!secret) {
      resultHost.replaceChildren(notice('Enter a secret first; it is used only in memory for this helper.', 'err'));
      return;
    }
    if (!globalThis.crypto || !globalThis.crypto.subtle) {
      resultHost.replaceChildren(notice('Web Crypto is unavailable in this browser context, so signing is unavailable.', 'err'));
      return;
    }
    locks.add('webhook-sign');
    signBtn.disabled = true;
    signBtn.textContent = 'Signing…';
    try {
      const signature = await signGitHubWebhookPayload(payloadInput.value, secret, algorithm);
      if (!host.isConnected) return;
      resultHost.replaceChildren(
        el('p', {
          class: 'ad-studio-muted',
          text:
            'Development helper result (local HMAC, never sent or stored). Header name: ' +
            (algorithm === 'sha256' ? 'X-Hub-Signature-256' : 'X-Hub-Signature') +
            '.',
        }),
        codeBlock(signature, { testid: 'webhook-sign-value' })
      );
    } catch (err) {
      if (host.isConnected) {
        resultHost.replaceChildren(notice(studioErrorMessage(err, 'Sign sample payload'), 'err'));
      }
    } finally {
      locks.delete('webhook-sign');
      if (signBtn.isConnected) {
        signBtn.disabled = false;
        signBtn.textContent = 'Development helper: sign sample payload';
      }
    }
  }

  /* ------------------------------------------------------- evaluation preview */

  function renderEvaluationInto(container: HTMLElement): void {
    container.replaceChildren();
    if (evalError) {
      container.append(notice('Evaluation preview failed: ' + evalError, 'err', 'automation-evaluate-error'));
      return;
    }
    if (!evaluation) {
      container.append(
        el('p', {
          class: 'ad-studio-muted',
          text: 'Evaluation preview has not been run. Choose a trigger context and select Evaluate preview. No actions will be executed.',
        })
      );
      return;
    }
    const result = evaluation;
    const contextLine =
      'Context: trigger=' +
      result.trigger +
      ' · branch=' +
      (result.branch || '(none)') +
      ' · event=' +
      (result.event || '(none)') +
      ' · health issues: ' +
      result.totalIssues +
      ' (' +
      result.healthSummary.errors +
      ' errors, ' +
      result.healthSummary.warnings +
      ' warnings, ' +
      result.healthSummary.info +
      ' info) across ' +
      result.healthSummary.pages +
      ' pages · snapshot ' +
      formatDate(result.snapshotAt) +
      ' · scope: ' +
      result.scopeLabel;
    container.append(
      el('p', {
        class: 'ad-studio-muted',
        text: 'Evaluation preview (no actions executed) · computed ' + formatDate(result.at),
        'data-testid': 'automation-evaluate-heading',
      }),
      el('p', { class: 'ad-studio-muted', text: contextLine, 'data-testid': 'automation-evaluate-context' })
    );
    if (!result.rows.length) {
      container.append(
        emptyState('No rules to evaluate', 'Create an automation rule first, then run the preview again.', [], 'automation-evaluate-empty')
      );
      return;
    }
    const list = el('div', { class: 'ad-studio-list', 'data-testid': 'automation-evaluate-list' });
    for (const row of result.rows) {
      const issueLine = row.issueFiltersActive
        ? 'Matched issues: ' + (row.matchedIssues ?? 0) + ' of ' + result.totalIssues + ' reported health findings.'
        : 'No issue filters — evaluated on trigger, branch and event only.';
      list.append(
        el(
          'div',
          {
            class: 'ad-studio-list-item',
            'data-testid': 'automation-evaluate-item',
            'data-rule-id': row.ruleId,
            'data-matched': row.matched ? 'true' : 'false',
          },
          el(
            'div',
            { class: 'ad-studio-list-main' },
            el(
              'div',
              { class: 'ad-studio-row' },
              el('span', { class: 'ad-studio-list-title', text: row.ruleName }),
              pill(row.matched ? 'Would match' : 'Would skip', row.matched ? 'ok' : 'neutral', 'automation-evaluate-item-status'),
              el('span', {
                class: 'ad-studio-muted',
                text: labelOf(AUTOMATION_TRIGGERS, row.trigger) + ' → ' + labelOf(AUTOMATION_ACTIONS, row.action),
              })
            ),
            el('span', { class: 'ad-studio-muted', text: 'Reason: ' + row.reason }),
            el('span', { class: 'ad-studio-muted', text: issueLine })
          )
        )
      );
    }
    container.append(list);
  }

  async function runEvaluation(): Promise<void> {
    if (locks.has('evaluate')) return;
    const automationRes = data.automation;
    if (!automationRes.ok) {
      evalError = 'Automation rules could not be loaded: ' + automationRes.error;
      evaluation = null;
      if (host.isConnected) {
        activeTab = 'rules';
        renderTabs();
        renderActiveTab();
      }
      return;
    }
    locks.add('evaluate');
    evalError = null;
    evaluation = null;
    activeTab = 'rules';
    renderTabs();
    renderActiveTab(); // paints the busy state
    try {
      const snapshot = await ctx.getSnapshot();
      if (!host.isConnected) return;
      const imagePaths = Array.from(
        new Set([...(snapshot.imagePaths ?? []), ...(snapshot.images ?? []).map((image) => image.path)])
      );
      const health = runHealthChecks(snapshot.pages, {
        contentRoot: ctx.config.contentRoot,
        siteBase: ctx.config.siteBase || '/',
        imagePaths,
      });
      // Mirror scripts/cms-automation-runner.mjs: singular health codes map to documented check names.
      const issues: AutomationIssue[] = health.issues.map((issue) => ({
        severity: issue.severity as AutomationSeverity,
        code: HEALTH_CHECK_ALIASES[issue.code] ?? issue.code,
        path: issue.path,
        message: issue.message,
      }));
      const branch = evalState.branch.trim();
      const event = evalState.event.trim();
      const context: AutomationContext = {
        trigger: evalState.trigger,
        ...(branch ? { branch } : {}),
        ...(event ? { event } : {}),
        issues,
        now: new Date().toISOString(),
      };
      const latest = data.automation;
      const rules = latest.ok ? latest.value.data.rules : [];
      if (evalState.scope !== 'all' && !rules.some((rule) => rule.id === evalState.scope)) evalState.scope = 'all';
      const selected = evalState.scope === 'all' ? rules : rules.filter((rule) => rule.id === evalState.scope);
      const rows: EvaluationRow[] = selected.map((rule) => {
        const outcome = evaluateRule(rule, context);
        const conditions = rule.conditions ?? {};
        const filtersActive = issueFiltersActive(conditions);
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          enabled: rule.enabled,
          trigger: rule.trigger,
          action: rule.action,
          matched: outcome.matched,
          reason: outcome.reason,
          issueFiltersActive: filtersActive,
          matchedIssues: filtersActive ? countMatchedIssues(conditions, issues) : null,
        };
      });
      evaluation = {
        at: new Date().toISOString(),
        snapshotAt: snapshot.loadedAt,
        trigger: evalState.trigger,
        branch,
        event,
        totalIssues: issues.length,
        healthSummary: {
          errors: health.summary.errors,
          warnings: health.summary.warnings,
          info: health.summary.info,
          pages: health.summary.pages,
        },
        rows,
        scopeLabel: evalState.scope === 'all' ? 'All rules (' + rules.length + ')' : selected[0]?.name ?? evalState.scope,
      };
    } catch (err) {
      evaluation = null;
      evalError = studioErrorMessage(err, 'Evaluation preview');
    } finally {
      locks.delete('evaluate');
      if (host.isConnected && activeTab === 'rules') renderActiveTab();
    }
  }

  /* ---------------------------------------------------- workflow dispatch */

  function describeDispatchError(error: unknown): string {
    if (error instanceof GitHubError) {
      const suffix = error.message ? ' GitHub said: ' + error.message : '';
      if (error.kind === 'forbidden') {
        return (
          'GitHub rejected the workflow dispatch (HTTP 403). The token needs Actions: write permission on this repository (classic PAT repo scope, or fine-grained Actions read and write).' +
          suffix
        );
      }
      if (error.kind === 'not_found') {
        return (
          'GitHub could not find workflow ' +
          AUTOMATION_WORKFLOW_PATH +
          ' on branch ' +
          ctx.config.branch +
          ' (HTTP 404). Confirm the workflow file exists on that branch and that Actions is enabled for the repository.' +
          suffix
        );
      }
      if (error.kind === 'validation') return 'GitHub rejected the dispatch request: ' + error.message;
      if (error.kind === 'rate_limit') return 'GitHub rate limit reached while dispatching the workflow. Wait a moment and retry.';
      if (error.kind === 'network') return 'Could not reach GitHub to dispatch the workflow. Check your connection and retry.';
      return 'Could not dispatch workflow (HTTP ' + error.status + '): ' + error.message;
    }
    return studioErrorMessage(error, 'Dispatch automation workflow');
  }

  async function onDispatchWorkflow(): Promise<void> {
    if (dispatching || locks.has('dispatch')) return;
    dispatchMessage = null;
    try {
      assertPermission(ctx, 'manage_config');
    } catch (err) {
      const text = studioErrorMessage(err, 'Dispatch automation workflow');
      dispatchMessage = { tone: 'err', text };
      if (host.isConnected) {
        ctx.toast('err', 'Cannot dispatch workflow', text);
        activeTab = 'rules';
        renderTabs();
        renderActiveTab();
      }
      return;
    }
    const workflow = data.workflow;
    if (!workflow) {
      const text = data.workflowError ?? 'Workflow ' + AUTOMATION_WORKFLOW_PATH + ' was not found for this repository.';
      dispatchMessage = { tone: 'warn', text };
      if (host.isConnected) {
        ctx.toast('warn', 'Automation workflow unavailable', text);
        activeTab = 'rules';
        renderTabs();
        renderActiveTab();
      }
      return;
    }
    const confirmed = await ctx.confirm({
      title: 'Dispatch automation workflow?',
      message:
        'Manually dispatch ' +
        AUTOMATION_WORKFLOW_PATH +
        ' on branch ' +
        ctx.config.branch +
        ' with input trigger=manual?',
      detail:
        'GitHub Actions will run scripts/cms-automation-runner.mjs with input trigger=manual. Manual dispatch evaluates all enabled rules whose conditions match (regardless of the schedule due check) and executes their real actions: health/report summaries, signed notify-webhook HTTPS POSTs from the runner, or GitHub release notes; run history is committed to ' +
        CMS_PATHS.automationRuns +
        '. This request only triggers the workflow — GitHub Actions runs asynchronously and this console does not create a run record.',
      confirmLabel: 'Dispatch workflow',
    });
    if (!confirmed) return;
    if (!host.isConnected) return;
    locks.add('dispatch');
    dispatching = true;
    activeTab = 'rules';
    renderTabs();
    renderActiveTab(); // paints the dispatching state
    try {
      await ctx.client.dispatchWorkflow(workflow.id, ctx.config.branch, { trigger: 'manual' });
      if (!host.isConnected) return;
      dispatchMessage = {
        tone: 'ok',
        text:
          'Dispatched ' +
          AUTOMATION_WORKFLOW_PATH +
          ' on ' +
          ctx.config.branch +
          ' with input trigger=manual. GitHub Actions starts the run asynchronously; follow it on GitHub Actions. The console does not create a run history record.',
      };
      setStatusText('Automation workflow dispatched on ' + ctx.config.branch, 'ok', ctx.actionsUrl);
      ctx.toast(
        'ok',
        'Automation workflow dispatched',
        'Trigger "manual" requested on ' + ctx.config.branch + '. Follow the run in GitHub Actions.',
        ctx.actionsUrl
      );
      try {
        await ctx.logActivity({
          type: 'automation.executed',
          summary: 'Dispatched CMS automation workflow (trigger manual)',
          targetPath: AUTOMATION_WORKFLOW_PATH,
          metadata: { workflowId: workflow.id, branch: ctx.config.branch, trigger: 'manual' },
        });
      } catch {
        /* activity history is best effort */
      }
    } catch (err) {
      if (host.isConnected) {
        const text = describeDispatchError(err);
        dispatchMessage = { tone: 'err', text };
        ctx.toast('err', 'Could not dispatch automation workflow', text);
        setStatusText('Could not dispatch automation workflow', 'err');
      }
    } finally {
      locks.delete('dispatch');
      dispatching = false;
      if (host.isConnected && activeTab === 'rules') renderActiveTab();
    }
  }

  /* ---------------------------------------------------------- rule actions */

  function openRuleEditor(mode: 'create' | 'edit', rule?: AutomationRule): void {
    clearError();
    if (mode === 'edit' && rule) {
      editor = { mode: 'edit', ruleId: rule.id, draft: draftFromRule(rule), errors: [], touched: false };
    } else {
      editor = { mode: 'create', ruleId: null, draft: defaultDraft(), errors: [], touched: false };
    }
    renderActiveTab();
    const panelEl = sectionHost.querySelector('[data-testid="automation-rule-form-panel"]') as HTMLElement | null;
    if (panelEl && typeof panelEl.scrollIntoView === 'function') {
      try {
        panelEl.scrollIntoView({ block: 'nearest' });
      } catch {
        /* scrolling is cosmetic */
      }
    }
  }

  async function onSaveRule(): Promise<void> {
    const editorState = editor;
    if (!editorState || locks.has('save-rule')) return;
    try {
      assertPermission(ctx, 'manage_config');
    } catch (err) {
      const text = studioErrorMessage(err, 'Save automation rule');
      editorState.errors = [text];
      editorState.touched = true;
      editorUi?.renderErrors();
      showError(text);
      ctx.toast('err', 'Cannot save automation rule', text);
      return;
    }
    const existing = editorState.mode === 'edit' ? findRuleInLoaded(editorState.ruleId) : undefined;
    if (editorState.mode === 'edit' && !existing) {
      const text = 'This rule no longer exists in ' + CMS_PATHS.automation + '. Refresh and try again.';
      editorState.errors = [text];
      editorState.touched = true;
      editorUi?.renderErrors();
      showError(text);
      return;
    }
    const input = inputFromDraft(editorState.draft, existing);
    const problems = validateAutomationRule(candidateForDraft(editorState.draft, existing ?? null));
    if (problems.length) {
      editorState.errors = problems;
      editorState.touched = true;
      editorUi?.renderErrors();
      setStatusText('Rule has validation errors; nothing was saved.', 'err');
      return;
    }
    const triggerText =
      labelOf(AUTOMATION_TRIGGERS, input.trigger) +
      (input.trigger === 'schedule' && input.schedule ? ' (' + input.schedule + ' UTC)' : '');
    locks.add('save-rule');
    editorUi?.setBusy(true);
    try {
      const confirmed = await ctx.confirm({
        title: editorState.mode === 'edit' ? 'Save automation rule?' : 'Create automation rule?',
        message:
          (editorState.mode === 'edit' ? 'Update' : 'Create') +
          ' rule "' +
          (input.name.trim() || '(unnamed)') +
          '"? Trigger: ' +
          triggerText +
          ' · Action: ' +
          labelOf(AUTOMATION_ACTIONS, input.action),
        detail:
          input.action === 'notify-webhook'
            ? 'This commits ' +
              CMS_PATHS.automation +
              ' to GitHub with a guarded commit. notify-webhook is a signed outgoing webhook: the GitHub Actions runner (' +
              AUTOMATION_WORKFLOW_PATH +
              ') sends the HTTPS POST signed with the CMS_WEBHOOK_SECRET repository secret when the rule matches. Nothing is sent from this browser.'
            : 'This commits ' +
              CMS_PATHS.automation +
              ' to GitHub with a guarded commit. Rules are evaluated and executed only by the GitHub Actions workflow ' +
              AUTOMATION_WORKFLOW_PATH +
              ' (scripts/cms-automation-runner.mjs); nothing executes from this browser.',
        confirmLabel: 'Save rule',
      });
      if (!confirmed) return;
      if (!host.isConnected) return;
      clearError();
      const store = createStore(ctx);
      const holder: { saved: AutomationRule | null } = { saved: null };
      const result = await store.updateJson(
        CMS_PATHS.automation,
        AUTOMATION_FALLBACK,
        validateAutomationData,
        (current) => {
          const now = new Date();
          if (editorState.mode === 'edit') {
            const id = editorState.ruleId as string;
            if (!current.rules.some((rule) => rule.id === id)) {
              throw new Error(
                'Automation rule "' + id + '" no longer exists in ' + CMS_PATHS.automation + '. Refresh and try again.'
              );
            }
            const next = upsertAutomationRule(current, { ...input, id }, now);
            holder.saved = next.rules.find((rule) => rule.id === id) ?? null;
            return { next, message: 'chore(cms): save automation rule' };
          }
          const before = new Set(current.rules.map((rule) => rule.id));
          const next = createAutomationRule(current, { ...input, createdBy: ctx.actor }, now);
          holder.saved = next.rules.find((rule) => !before.has(rule.id)) ?? null;
          return { next, message: 'chore(cms): save automation rule' };
        }
      );
      const commit = result.result;
      if (!commit) {
        const text = 'GitHub did not return a commit for the rule change. Refresh and try again.';
        editorState.errors = [text];
        editorState.touched = true;
        editorUi?.renderErrors();
        return;
      }
      const verb = editorState.mode === 'edit' ? 'Updated' : 'Created';
      const ruleLabel = holder.saved?.name ?? input.name.trim();
      const summary = verb + ' automation rule "' + ruleLabel + '"';
      if (host.isConnected) {
        ctx.toast(
          'ok',
          editorState.mode === 'edit' ? 'Automation rule updated' : 'Automation rule created',
          ruleLabel + ' · ' + labelOf(AUTOMATION_TRIGGERS, input.trigger) + ' → ' + labelOf(AUTOMATION_ACTIONS, input.action),
          commit.commitUrl
        );
        setStatusText(summary, 'ok', commit.commitUrl);
      }
      try {
        await ctx.logActivity({
          type: 'project.settings_changed',
          summary,
          targetPath: CMS_PATHS.automation,
          commitSha: commit.commitSha,
          metadata: {
            ruleId: holder.saved?.id ?? editorState.ruleId ?? '',
            trigger: input.trigger,
            action: input.action,
            enabled: input.enabled ?? true,
            operation: editorState.mode === 'edit' ? 'updated' : 'created',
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
      if (editor === editorState) editor = null;
      await reloadAutomation();
      if (!host.isConnected) return;
      renderActiveTab();
    } catch (err) {
      const text = studioErrorMessage(err, 'Save automation rule');
      if (host.isConnected) {
        showError(text);
        ctx.toast('err', 'Could not save automation rule', text);
        editorState.errors = [text];
        editorState.touched = true;
        if (editor === editorState) {
          editorUi?.renderErrors();
        } else {
          renderActiveTab();
        }
      }
    } finally {
      locks.delete('save-rule');
      editorUi?.setBusy(false);
    }
  }

  async function onToggleRule(rule: AutomationRule, btn: HTMLButtonElement): Promise<void> {
    const key = 'toggle-' + rule.id;
    if (locks.has(key)) return;
    try {
      assertPermission(ctx, 'manage_config');
    } catch (err) {
      const text = studioErrorMessage(err, 'Toggle automation rule');
      showError(text);
      ctx.toast('err', 'Cannot change rule state', text);
      return;
    }
    const wantEnabled = !rule.enabled;
    locks.add(key);
    btn.disabled = true;
    btn.textContent = wantEnabled ? 'Enabling…' : 'Disabling…';
    clearError();
    try {
      const store = createStore(ctx);
      const result = await store.updateJson(
        CMS_PATHS.automation,
        AUTOMATION_FALLBACK,
        validateAutomationData,
        (current) => {
          const target = current.rules.find((entry) => entry.id === rule.id);
          if (!target) return null;
          const input: AutomationRuleInput & { id: string } = {
            id: target.id,
            name: target.name,
            description: target.description,
            enabled: wantEnabled,
            trigger: target.trigger,
            conditions: target.conditions,
            action: target.action,
            config: target.config,
          };
          if (target.trigger === 'schedule') input.schedule = target.schedule ?? '';
          const next = upsertAutomationRule(current, input, new Date());
          return {
            next,
            message: 'chore(cms): ' + (wantEnabled ? 'enable' : 'disable') + ' automation rule',
          };
        }
      );
      const commit = result.result;
      if (!commit) {
        if (host.isConnected) {
          ctx.toast('warn', 'Rule no longer exists', 'The rule was not found in ' + CMS_PATHS.automation + '; reloading the list.');
        }
      } else {
        const title = wantEnabled ? 'Automation rule enabled' : 'Automation rule disabled';
        if (host.isConnected) {
          ctx.toast('ok', title, rule.name, commit.commitUrl);
          setStatusText(title + ': ' + rule.name, 'ok', commit.commitUrl);
        }
        try {
          await ctx.logActivity({
            type: 'project.settings_changed',
            summary: title + ': "' + rule.name + '"',
            targetPath: CMS_PATHS.automation,
            commitSha: commit.commitSha,
            metadata: { ruleId: rule.id, enabled: wantEnabled },
          });
        } catch {
          /* activity history is best effort */
        }
        try {
          await ctx.repositoryChanged();
        } catch {
          /* cache invalidation is best effort */
        }
      }
      if (!host.isConnected) return;
      await reloadAutomation();
      if (!host.isConnected) return;
      renderActiveTab();
    } catch (err) {
      const text = studioErrorMessage(err, wantEnabled ? 'Enable automation rule' : 'Disable automation rule');
      if (host.isConnected) {
        showError(text);
        ctx.toast('err', 'Could not update rule', text);
      }
    } finally {
      locks.delete(key);
      if (btn.isConnected) {
        btn.disabled = !ctx.can('manage_config');
        btn.textContent = wantEnabled ? 'Enable' : 'Disable';
      }
    }
  }

  async function onDuplicateRule(rule: AutomationRule, btn: HTMLButtonElement): Promise<void> {
    const key = 'duplicate-' + rule.id;
    if (locks.has(key)) return;
    try {
      assertPermission(ctx, 'manage_config');
    } catch (err) {
      const text = studioErrorMessage(err, 'Duplicate automation rule');
      showError(text);
      ctx.toast('err', 'Cannot duplicate rule', text);
      return;
    }
    locks.add(key);
    btn.disabled = true;
    btn.textContent = 'Duplicating…';
    clearError();
    try {
      const store = createStore(ctx);
      const holder: { created: AutomationRule | null } = { created: null };
      const result = await store.updateJson(
        CMS_PATHS.automation,
        AUTOMATION_FALLBACK,
        validateAutomationData,
        (current) => {
          const before = new Set(current.rules.map((entry) => entry.id));
          const next = duplicateAutomationRule(current, rule.id, new Date());
          holder.created = next.rules.find((entry) => !before.has(entry.id)) ?? null;
          return { next, message: 'chore(cms): duplicate automation rule' };
        }
      );
      const commit = result.result;
      if (commit) {
        const copy = holder.created;
        const title = 'Automation rule duplicated';
        const message = (copy?.name ?? rule.name + ' (copy)') + ' — the copy starts disabled.';
        if (host.isConnected) {
          ctx.toast('ok', title, message, commit.commitUrl);
          setStatusText(title + ': ' + (copy?.name ?? rule.name), 'ok', commit.commitUrl);
        }
        try {
          await ctx.logActivity({
            type: 'project.settings_changed',
            summary:
              'Duplicated automation rule "' + rule.name + '"' + (copy ? ' as "' + copy.name + '"' : ''),
            targetPath: CMS_PATHS.automation,
            commitSha: commit.commitSha,
            metadata: { sourceRuleId: rule.id, newRuleId: copy?.id ?? '', enabled: false },
          });
        } catch {
          /* activity history is best effort */
        }
        try {
          await ctx.repositoryChanged();
        } catch {
          /* cache invalidation is best effort */
        }
      }
      if (!host.isConnected) return;
      await reloadAutomation();
      if (!host.isConnected) return;
      renderActiveTab();
    } catch (err) {
      const text = studioErrorMessage(err, 'Duplicate automation rule');
      if (host.isConnected) {
        showError(text);
        ctx.toast('err', 'Could not duplicate rule', text);
      }
    } finally {
      locks.delete(key);
      if (btn.isConnected) {
        btn.disabled = !ctx.can('manage_config');
        btn.textContent = 'Duplicate';
      }
    }
  }

  async function onDeleteRule(rule: AutomationRule, btn: HTMLButtonElement): Promise<void> {
    const key = 'delete-' + rule.id;
    if (locks.has(key)) return;
    try {
      assertPermission(ctx, 'manage_config');
    } catch (err) {
      const text = studioErrorMessage(err, 'Delete automation rule');
      showError(text);
      ctx.toast('err', 'Cannot delete rule', text);
      return;
    }
    const confirmed = await ctx.confirm({
      title: 'Delete automation rule?',
      message: 'Delete "' + rule.name + '" (' + rule.id + ')?',
      detail:
        'This commits the updated ' +
        CMS_PATHS.automation +
        ' to GitHub. Existing run history in ' +
        CMS_PATHS.automationRuns +
        ' is kept.',
      confirmLabel: 'Delete rule',
      danger: true,
    });
    if (!confirmed) return;
    if (!host.isConnected) return;
    locks.add(key);
    btn.disabled = true;
    btn.textContent = 'Deleting…';
    clearError();
    try {
      const store = createStore(ctx);
      const result = await store.updateJson(
        CMS_PATHS.automation,
        AUTOMATION_FALLBACK,
        validateAutomationData,
        (current) => {
          const next = removeAutomationRule(current, rule.id);
          if (next.rules.length === current.rules.length) return null;
          return { next, message: 'chore(cms): delete automation rule' };
        }
      );
      const commit = result.result;
      if (!commit) {
        if (host.isConnected) {
          ctx.toast('warn', 'Rule already removed', rule.name + ' is no longer in ' + CMS_PATHS.automation + '.');
        }
      } else {
        const title = 'Automation rule deleted';
        if (host.isConnected) {
          ctx.toast('ok', title, rule.name, commit.commitUrl);
          setStatusText(title + ': ' + rule.name, 'ok', commit.commitUrl);
        }
        try {
          await ctx.logActivity({
            type: 'project.settings_changed',
            summary: 'Deleted automation rule "' + rule.name + '"',
            targetPath: CMS_PATHS.automation,
            commitSha: commit.commitSha,
            metadata: { ruleId: rule.id, trigger: rule.trigger, action: rule.action },
          });
        } catch {
          /* activity history is best effort */
        }
        try {
          await ctx.repositoryChanged();
        } catch {
          /* cache invalidation is best effort */
        }
      }
      if (!host.isConnected) return;
      await reloadAutomation();
      if (!host.isConnected) return;
      renderActiveTab();
    } catch (err) {
      const text = studioErrorMessage(err, 'Delete automation rule');
      if (host.isConnected) {
        showError(text);
        ctx.toast('err', 'Could not delete rule', text);
      }
    } finally {
      locks.delete(key);
      if (btn.isConnected) {
        btn.disabled = !ctx.can('manage_config');
        btn.textContent = 'Delete';
      }
    }
  }

  /* ------------------------------------------------------- rules tab views */

  function renderExecutionPanel(): HTMLElement {
    const canManage = ctx.can('manage_config');
    const workflow = data.workflow;
    const actionsLink = safeLink('Open GitHub Actions', ctx.actionsUrl, {
      testid: 'automation-link-actions',
      title: 'Open this repository’s Actions page on GitHub',
    });
    const dispatchBtn = button(
      dispatching ? 'Dispatching…' : 'Dispatch automation workflow',
      () => {
        void onDispatchWorkflow();
      },
      {
        testid: 'automation-dispatch-workflow',
        variant: 'primary',
        disabled: !canManage || dispatching || !workflow,
        title: !canManage
          ? permissionTitle('manage_config')
          : dispatching
            ? 'Dispatch in progress'
            : !workflow
              ? data.workflowError ?? 'Automation workflow unavailable'
              : 'Dispatch ' + AUTOMATION_WORKFLOW_PATH + ' on ' + ctx.config.branch + ' with input trigger=manual',
      }
    );
    const workflowStatus = el('p', {
      class: 'ad-studio-muted',
      'data-testid': 'automation-workflow-status',
      text: workflow
        ? 'Workflow: ' +
          workflow.name +
          ' (' +
          workflow.path +
          ') · id ' +
          workflow.id +
          ' · state ' +
          workflow.state
        : 'Workflow dispatch unavailable: ' + (data.workflowError ?? 'workflow not found'),
    });
    return panel(
      'Workflow execution',
      [
        el('p', {
          text:
            'Rules are evaluated and executed only by the GitHub Actions workflow ' +
            AUTOMATION_WORKFLOW_PATH +
            ' (scripts/cms-automation-runner.mjs). The workflow polls every ' +
            AUTOMATION_POLL_INTERVAL_MINUTES +
            ' minutes (*/15 * * * * UTC; GitHub Actions may delay runs, so cron minutes are approximate to the next poll, not exact-minute) and also runs on push to main, pull_request targeting main, completed CI workflow_run events, and workflow_dispatch with the input trigger=manual or schedule. Schedule rules fire only when their own UTC cron has a due occurrence within the ' +
            AUTOMATION_CATCHUP_WINDOW_MS / 3600000 +
            'h catch-up window and never before rule.createdAt; only the latest due occurrence fires once and occurrences already recorded as successful are skipped. Manual dispatch evaluates all enabled rules whose conditions match. For each matching rule the runner executes the real action: health-check / health-commit and report / scheduled-reminder results from the deterministic health engine, signed notify-webhook HTTPS POSTs (x-cms-signature-256 using the CMS_WEBHOOK_SECRET repository secret), or release-notes from GitHub releases. It commits run history and rule lastRunAt updates to ' +
            CMS_PATHS.automationRuns +
            ' when a token allows it; pull_request runs skip the history commit because PR tokens may be read-only. This browser console never sends webhook requests, never writes run records and never fakes execution.',
        }),
        el('div', { class: 'ad-studio-row' }, dispatchBtn, actionsLink),
        workflowStatus,
        dispatchMessage ? notice(dispatchMessage.text, dispatchMessage.tone, 'automation-dispatch-result') : null,
      ],
      {
        testid: 'automation-execution-panel',
        subtitle:
          'Execution happens in GitHub Actions; the console only edits rules and requests an explicit workflow dispatch.',
      }
    );
  }

  function renderEvaluatePanel(): HTMLElement {
    const automationReady = data.automation.ok;
    const rules = automationReady ? data.automation.value.data.rules : [];
    if (evalState.scope !== 'all' && !rules.some((rule) => rule.id === evalState.scope)) evalState.scope = 'all';
    const scopeSelect = selectInput(
      [
        ['all', 'All rules (' + rules.length + ')'],
        ...rules.map((rule): [string, string] => [rule.id, rule.name + (rule.enabled ? '' : ' (disabled)')]),
      ],
      { value: evalState.scope, testid: 'automation-evaluate-scope', label: 'Rule scope' }
    );
    const triggerSelect = selectInput(AUTOMATION_TRIGGERS, {
      value: evalState.trigger,
      testid: 'automation-evaluate-trigger',
      label: 'Context trigger',
    });
    const branchInput = textInput({
      value: evalState.branch,
      placeholder: ctx.config.branch,
      testid: 'automation-evaluate-branch',
      label: 'Context branch',
    });
    const eventInput = textInput({
      value: evalState.event,
      placeholder: 'schedule or workflow_dispatch',
      testid: 'automation-evaluate-event',
      label: 'Context event',
    });
    const evaluating = locks.has('evaluate');
    const resultsHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'automation-evaluate-results' });
    renderEvaluationInto(resultsHost);
    const evaluateBtn = button(
      evaluating ? 'Evaluating…' : 'Evaluate preview',
      () => {
        void runEvaluation();
      },
      {
        testid: 'automation-evaluate',
        variant: 'primary',
        disabled: evaluating || !automationReady,
        title: !automationReady
          ? 'Automation rules could not be loaded.'
          : 'Evaluate selected rules locally against the cached repository snapshot (no actions executed)',
      }
    );
    scopeSelect.addEventListener('change', () => {
      evalState.scope = scopeSelect.value || 'all';
      evaluation = null;
      evalError = null;
      renderEvaluationInto(resultsHost);
    });
    triggerSelect.addEventListener('change', () => {
      const previous = evalState.trigger;
      const next = triggerSelect.value as AutomationTrigger;
      evalState.trigger = next;
      if (!evalState.event.trim() || evalState.event.trim() === previous) {
        evalState.event = next;
        eventInput.value = next;
      }
      evaluation = null;
      evalError = null;
      renderEvaluationInto(resultsHost);
    });
    branchInput.addEventListener('input', () => {
      evalState.branch = branchInput.value;
      evaluation = null;
      evalError = null;
      renderEvaluationInto(resultsHost);
    });
    eventInput.addEventListener('input', () => {
      evalState.event = eventInput.value;
      evaluation = null;
      evalError = null;
      renderEvaluationInto(resultsHost);
    });
    return panel(
      'Evaluation preview (no actions executed)',
      [
        el('p', {
          text:
            'Local dry run only: runs the real deterministic health checks against the cached repository snapshot, maps broken-link → broken-links like the runner, and calls evaluateRule for each selected rule. The preview does not check per-rule cron due occurrences or persisted run-history duplicate suppression; the runner applies those when trigger=schedule. Nothing is executed, no webhook is sent and no run history is written.',
        }),
        el(
          'div',
          { class: 'ad-studio-fields' },
          field('Rule scope', scopeSelect),
          field('Context trigger', triggerSelect),
          field('Context branch', branchInput, 'Defaults to ' + ctx.config.branch + ' (the branch the runner passes). Leave blank to simulate no branch.'),
          field(
            'Context event',
            eventInput,
            'Compared case-insensitively with rule event conditions. In Actions this is the derived event label: schedule or workflow_dispatch, push, a pull_request action (e.g. opened), or a workflow_run conclusion (e.g. failure).'
          )
        ),
        el('div', { class: 'ad-studio-row' }, evaluateBtn),
        resultsHost,
      ],
      {
        testid: 'automation-evaluate-panel',
        subtitle: 'Preview which enabled rules would match or skip, with reasons and matched issue counts.',
      }
    );
  }

  function renderRuleFormPanel(editorState: RuleEditorState, existing: AutomationRule | null): HTMLElement {
    const draft = editorState.draft;
    const canManage = ctx.can('manage_config');
    const permNote = permissionIssue(ctx, 'manage_config');
    const isEdit = editorState.mode === 'edit' && existing !== null;

    const nameInput = textInput({ value: draft.name, placeholder: 'Daily broken-link check', testid: 'automation-rule-name', label: 'Rule name' });
    nameInput.maxLength = MAX_AUTOMATION_NAME;
    const descriptionInput = textArea({
      value: draft.description,
      placeholder: 'What this rule watches and who it should inform',
      testid: 'automation-rule-description',
      label: 'Description',
      rows: 2,
    });
    descriptionInput.maxLength = MAX_AUTOMATION_DESCRIPTION;
    const enabledCheck = checkbox('Enabled', draft.enabled, 'automation-rule-enabled');
    const triggerSelect = selectInput(AUTOMATION_TRIGGERS, {
      value: draft.trigger,
      testid: 'automation-rule-trigger',
      label: 'Trigger',
    });
    const scheduleInput = textInput({
      value: draft.schedule,
      placeholder: '0 6 * * *',
      testid: 'automation-rule-schedule',
      label: 'Schedule (UTC cron)',
    });
    scheduleInput.spellcheck = false;
    const scheduleNext = el('span', { class: 'ad-studio-field-hint', 'data-testid': 'automation-rule-schedule-next' });
    const scheduleField = field(
      'Schedule (UTC cron)',
      scheduleInput,
      'Five-field cron in UTC: minute hour day-of-month month day-of-week (GitHub Actions style). GitHub Actions polls every ' +
        AUTOMATION_POLL_INTERVAL_MINUTES +
        ' minutes, so a schedule rule runs at the next poll (not the exact cron minute) and missed occurrences older than ' +
        AUTOMATION_CATCHUP_WINDOW_MS / 3600000 +
        'h are skipped.'
    );
    scheduleField.append(scheduleNext);

    const checkInputs = new Map<string, HTMLInputElement>();
    const checksGrid = el('div', { class: 'ad-studio-check-grid', 'data-testid': 'automation-rule-checks' });
    for (const [value, label] of AUTOMATION_CHECKS) {
      const box = checkbox(label + ' (' + value + ')', draft.checks.includes(value), 'automation-rule-check-' + value);
      box.input.setAttribute('value', value);
      box.input.name = 'automation-rule-check';
      box.input.addEventListener('change', () => {
        syncChecks();
        onDraftChanged();
      });
      checkInputs.set(value, box.input);
      checksGrid.append(box.label);
    }
    const checksField = fieldGroup(
      'Issue checks · conditions.checks',
      checksGrid,
      'Leave every check unchecked to skip issue filtering. Choosing “Any reported issue” (all) or specific checks requires at least one matching health finding.'
    );
    checksField.classList.add('full');

    const severitySelect = selectInput([['', 'Any severity'], ...AUTOMATION_SEVERITIES], {
      value: draft.minSeverity,
      testid: 'automation-rule-min-severity',
      label: 'Minimum severity',
    });
    const pathPrefixInput = textInput({
      value: draft.pathPrefix,
      placeholder: 'src/content/docs/voxelworld/',
      testid: 'automation-rule-path-prefix',
      label: 'Path prefix',
    });
    const branchInput = textInput({
      value: draft.branch,
      placeholder: ctx.config.branch,
      testid: 'automation-rule-branch',
      label: 'Branch condition',
    });
    const eventInput = textInput({
      value: draft.event,
      placeholder: 'e.g. schedule, workflow_dispatch, opened',
      testid: 'automation-rule-event',
      label: 'Event condition',
    });
    const actionSelect = selectInput(AUTOMATION_ACTIONS, {
      value: draft.action,
      testid: 'automation-rule-action',
      label: 'Action',
    });

    const webhookUrlInput = textInput({
      value: draft.webhookUrl,
      placeholder: 'https://hooks.example.com/docs',
      testid: 'automation-rule-webhook-url',
      label: 'Webhook URL',
    });
    webhookUrlInput.spellcheck = false;
    const webhookUrlField = field(
      'Webhook URL',
      webhookUrlInput,
      'Required for notify-webhook. Absolute https URL; embedded credentials, token-like query parameters and private/loopback/reserved destinations are rejected. The runner resolves DNS immediately before sending, refuses redirects, and only sends to public addresses (pin exact hosts with the optional CMS_WEBHOOK_ALLOWED_HOSTS repository variable).'
    );
    const secretRefInput = textInput({
      value: draft.secretRef,
      placeholder: 'CMS_WEBHOOK_SECRET',
      testid: 'automation-rule-secret-ref',
      label: 'Secret reference',
    });
    secretRefInput.autocomplete = 'off';
    secretRefInput.spellcheck = false;
    const secretRefField = field(
      'Secret reference · config.secretRef (optional)',
      secretRefInput,
      'Secret name in the CMS_WEBHOOK_SECRET namespace only (CMS_WEBHOOK_SECRET or CMS_WEBHOOK_SECRET_<NAME>, uppercase letters, digits, underscores). Never paste a secret value: the runner signs outgoing webhooks with this referenced secret, falling back to the CMS_WEBHOOK_SECRET repository secret, and only this reference name is stored in the rule.'
    );
    const messageInput = textArea({
      value: draft.message,
      placeholder: 'Optional non-secret note stored as config.message',
      testid: 'automation-rule-config-message',
      label: 'Message',
      rows: 2,
    });
    const messageField = fullWidth(
      field(
        'Message · config.message (optional)',
        messageInput,
        'Non-secret note only. The current runner actions do not include config.message in payloads; credential-looking keys are rejected.'
      )
    );
    const descriptionField = fullWidth(field('Description (optional)', descriptionInput));

    const errorsHost = el('div', { 'data-testid': 'automation-rule-errors', 'aria-live': 'polite' });

    function syncChecks(): void {
      draft.checks = AUTOMATION_CHECKS.map(([value]) => value).filter((value) => checkInputs.get(value)?.checked === true);
    }

    function updateScheduleHint(): void {
      if (draft.trigger !== 'schedule') {
        scheduleNext.textContent = '';
        return;
      }
      const expr = scheduleInput.value.trim().replace(/\s+/g, ' ');
      const problem = validateCronExpression(expr);
      if (problem) {
        scheduleNext.textContent = 'Cron: ' + problem;
        return;
      }
      const next = nextCronOccurrence(expr, new Date());
      scheduleNext.textContent = next
        ? 'Next cron occurrence (UTC): ' +
          formatUtc(next.toISOString()) +
          ' · local: ' +
          formatDate(next.toISOString()) +
          ' · checked by the ~' +
          AUTOMATION_POLL_INTERVAL_MINUTES +
          '-minute poll (may run later)'
        : 'Valid cron, but no occurrence falls within the next 366 days.';
    }

    function updateVisibility(): void {
      const isSchedule = draft.trigger === 'schedule';
      scheduleField.hidden = !isSchedule;
      scheduleInput.disabled = !isSchedule;
      const isWebhook = draft.action === 'notify-webhook';
      webhookUrlField.hidden = !isWebhook;
      secretRefField.hidden = !isWebhook;
      webhookUrlInput.disabled = !isWebhook;
      secretRefInput.disabled = !isWebhook;
      updateScheduleHint();
    }

    function renderErrors(): void {
      errorsHost.replaceChildren();
      if (editorState.errors.length) {
        errorsHost.append(
          el(
            'div',
            { class: 'ad-studio-notice ad-tone-bg-err', role: 'alert' },
            el('strong', { text: 'Fix these problems before saving:' }),
            el('ul', {}, ...editorState.errors.map((message) => el('li', { text: message })))
          )
        );
      } else if (editorState.touched) {
        errorsHost.append(notice('Rule is valid.', 'ok', 'automation-rule-valid'));
      }
    }

    function onDraftChanged(): void {
      editorState.touched = true;
      editorState.errors = validateAutomationRule(candidateForDraft(editorState.draft, existing));
      renderErrors();
    }

    nameInput.addEventListener('input', () => {
      draft.name = nameInput.value;
      onDraftChanged();
    });
    descriptionInput.addEventListener('input', () => {
      draft.description = descriptionInput.value;
      onDraftChanged();
    });
    enabledCheck.input.addEventListener('change', () => {
      draft.enabled = enabledCheck.input.checked;
      onDraftChanged();
    });
    triggerSelect.addEventListener('change', () => {
      draft.trigger = triggerSelect.value as AutomationTrigger;
      updateVisibility();
      onDraftChanged();
    });
    scheduleInput.addEventListener('input', () => {
      draft.schedule = scheduleInput.value;
      updateScheduleHint();
      onDraftChanged();
    });
    severitySelect.addEventListener('change', () => {
      const value = severitySelect.value;
      draft.minSeverity = value === '' ? '' : (value as AutomationSeverity);
      onDraftChanged();
    });
    pathPrefixInput.addEventListener('input', () => {
      draft.pathPrefix = pathPrefixInput.value;
      onDraftChanged();
    });
    branchInput.addEventListener('input', () => {
      draft.branch = branchInput.value;
      onDraftChanged();
    });
    eventInput.addEventListener('input', () => {
      draft.event = eventInput.value;
      onDraftChanged();
    });
    actionSelect.addEventListener('change', () => {
      draft.action = actionSelect.value as AutomationActionType;
      updateVisibility();
      onDraftChanged();
    });
    webhookUrlInput.addEventListener('input', () => {
      draft.webhookUrl = webhookUrlInput.value;
      onDraftChanged();
    });
    secretRefInput.addEventListener('input', () => {
      draft.secretRef = secretRefInput.value;
      onDraftChanged();
    });
    messageInput.addEventListener('input', () => {
      draft.message = messageInput.value;
      onDraftChanged();
    });

    const saveBtn = button(
      'Save rule',
      () => {
        void onSaveRule();
      },
      {
        testid: 'automation-rule-save',
        variant: 'primary',
        disabled: !canManage,
        title: permissionTitle('manage_config') ?? 'Validate and commit this rule to ' + CMS_PATHS.automation,
      }
    );
    const cancelBtn = button(
      'Cancel',
      () => {
        if (locks.has('save-rule')) return;
        editor = null;
        editorUi = null;
        clearError();
        renderActiveTab();
      },
      { testid: 'automation-rule-cancel' }
    );
    const validateBtn = button(
      'Validate rule',
      () => {
        editorState.touched = true;
        editorState.errors = validateAutomationRule(candidateForDraft(editorState.draft, existing));
        renderErrors();
      },
      { testid: 'automation-rule-validate', title: 'Preview validation errors without saving' }
    );

    const form = el(
      'form',
      { class: 'ad-studio-stack', 'data-testid': 'automation-rule-form', novalidate: true },
      permNote ? notice(permNote, 'warn') : null,
      el(
        'div',
        { class: 'ad-studio-fields' },
        field('Name', nameInput),
        field('Trigger', triggerSelect),
        scheduleField,
        field('Action', actionSelect),
        webhookUrlField,
        secretRefField,
        field('Minimum severity · conditions.minSeverity', severitySelect),
        field(
          'Path prefix · conditions.pathPrefix',
          pathPrefixInput,
          'Repository-relative prefix without a leading slash, e.g. src/content/docs/voxelworld/.'
        ),
        field('Branch · conditions.branch', branchInput, 'Exact branch name required in the trigger context; leave blank for any branch.'),
        field('Event · conditions.event', eventInput, 'Case-insensitive event/action label; leave blank for any event.'),
        descriptionField,
        checksField,
        messageField,
        el('div', { class: 'full ad-studio-row' }, enabledCheck.label)
      ),
      errorsHost,
      el('div', { class: 'ad-studio-row' }, saveBtn, cancelBtn, validateBtn)
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void onSaveRule();
    });

    updateVisibility();
    renderErrors();
    editorUi = {
      renderErrors,
      setBusy: (busy: boolean) => {
        if (saveBtn.isConnected) {
          saveBtn.disabled = busy || !canManage;
          saveBtn.textContent = busy ? 'Saving…' : 'Save rule';
        }
        if (cancelBtn.isConnected) cancelBtn.disabled = busy;
        if (validateBtn.isConnected) validateBtn.disabled = busy;
      },
    };

    return panel(isEdit ? 'Edit automation rule' : 'New automation rule', [form], {
      testid: 'automation-rule-form-panel',
      subtitle:
        isEdit && existing
          ? 'Editing ' + existing.id + ' · changes commit to ' + CMS_PATHS.automation
          : 'New rules are stored in ' + CMS_PATHS.automation + ' (created if missing) with a guarded commit.',
    });
  }

  function renderRuleItem(rule: AutomationRule, now: Date, canManage: boolean, permTitle: string | undefined): HTMLElement {
    const toggleBtn = button(
      rule.enabled ? 'Disable' : 'Enable',
      () => {
        void onToggleRule(rule, toggleBtn);
      },
      {
        testid: 'automation-rule-toggle',
        disabled: !canManage,
        title: permTitle ?? (rule.enabled ? 'Disable this rule so the runner skips it' : 'Enable this rule for the Actions runner'),
      }
    );
    const editBtn = button(
      'Edit',
      () => {
        if (!canManage) return;
        openRuleEditor('edit', rule);
      },
      { testid: 'automation-rule-edit', disabled: !canManage, title: permTitle ?? 'Edit this rule' }
    );
    const duplicateBtn = button(
      'Duplicate',
      () => {
        void onDuplicateRule(rule, duplicateBtn);
      },
      { testid: 'automation-rule-duplicate', disabled: !canManage, title: permTitle ?? 'Clone this rule (the copy starts disabled)' }
    );
    const deleteBtn = button(
      'Delete',
      () => {
        void onDeleteRule(rule, deleteBtn);
      },
      { testid: 'automation-rule-delete', variant: 'danger', disabled: !canManage, title: permTitle ?? 'Delete this rule' }
    );

    const main = el(
      'div',
      { class: 'ad-studio-list-main' },
      el(
        'div',
        { class: 'ad-studio-row' },
        el('span', { class: 'ad-studio-list-title', text: rule.name }),
        pill(rule.enabled ? 'Enabled' : 'Disabled', rule.enabled ? 'ok' : 'neutral', 'automation-rule-status'),
        pill(labelOf(AUTOMATION_TRIGGERS, rule.trigger), 'info'),
        pill(labelOf(AUTOMATION_ACTIONS, rule.action), 'neutral')
      ),
      rule.description ? el('span', { class: 'ad-studio-muted', text: rule.description }) : null,
      rule.trigger === 'schedule'
        ? el('span', { class: 'ad-studio-muted', text: scheduleTextForRule(rule, now) })
        : null,
      el('span', { class: 'ad-studio-muted', text: 'Action config: ' + describeRuleConfig(rule) }),
      el('span', { class: 'ad-studio-muted', text: 'Conditions: ' + describeConditions(rule.conditions) }),
      el(
        'div',
        { class: 'ad-studio-list-meta' },
        el('span', { text: 'id: ' + rule.id }),
        el('span', { text: 'lastRunAt: ' + (rule.lastRunAt ? formatDate(rule.lastRunAt) : 'never') }),
        el('span', { text: 'updated: ' + formatDate(rule.updatedAt) }),
        rule.createdBy ? el('span', { text: 'createdBy: ' + rule.createdBy }) : null
      )
    );
    return el(
      'div',
      {
        class: 'ad-studio-list-item',
        'data-testid': 'automation-rule-item',
        'data-rule-id': rule.id,
        'data-enabled': rule.enabled ? 'true' : 'false',
      },
      main,
      el('div', { class: 'ad-studio-list-actions' }, toggleBtn, editBtn, duplicateBtn, deleteBtn)
    );
  }

  function renderRulesPanel(): HTMLElement {
    const canManage = ctx.can('manage_config');
    const permTitle = permissionTitle('manage_config');
    const newBtn = button(
      'New rule',
      () => {
        if (!canManage) return;
        openRuleEditor('create');
      },
      {
        testid: 'automation-rule-new',
        variant: 'primary',
        disabled: !canManage,
        title: permTitle ?? 'Create a new automation rule',
      }
    );
    const headerActions: HTMLElement[] = [newBtn];

    if (!data.automation.ok) {
      return panel(
        'Automation rules',
        [
          errorState(data.automation.error, retryRefresh, 'automation-rules-error'),
          el('p', {
            class: 'ad-studio-muted',
            text:
              'Rules live in ' +
              CMS_PATHS.automation +
              '. The file could not be loaded, so it is not edited or overwritten from here.',
          }),
        ],
        { testid: 'automation-rules-panel', actions: headerActions, subtitle: CMS_PATHS.automation }
      );
    }

    const automationFile = data.automation.value;
    const rules = automationFile.data.rules;

    const searchInput = textInput({
      value: ruleFilter.query,
      placeholder: 'Search rules…',
      testid: 'automation-rule-search',
      label: 'Search automation rules',
    });
    const triggerFilter = selectInput([['all', 'All triggers'], ...AUTOMATION_TRIGGERS], {
      value: ruleFilter.trigger,
      testid: 'automation-rule-filter-trigger',
      label: 'Filter by trigger',
    });
    const actionFilter = selectInput([['all', 'All actions'], ...AUTOMATION_ACTIONS], {
      value: ruleFilter.action,
      testid: 'automation-rule-filter-action',
      label: 'Filter by action',
    });
    const enabledFilter = selectInput(
      [
        ['all', 'Any state'],
        ['enabled', 'Enabled'],
        ['disabled', 'Disabled'],
      ],
      { value: ruleFilter.enabled, testid: 'automation-rule-filter-enabled', label: 'Filter by enabled state' }
    );
    const filterCount = el('span', { class: 'ad-studio-muted', 'data-testid': 'automation-rule-filter-count' });
    const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'automation-rule-list' });

    function renderRuleList(): void {
      listHost.replaceChildren();
      const filtered = filterRules(rules, ruleFilter);
      filterCount.textContent = 'Showing ' + filtered.length + ' of ' + rules.length + ' rule' + (rules.length === 1 ? '' : 's');
      if (!rules.length) {
        listHost.append(
          emptyState(
            'No automation rules yet',
            'Create a rule to have the GitHub Actions automation workflow evaluate health findings, build reports or notify a webhook. Rules are stored in ' +
              CMS_PATHS.automation +
              '.',
            [],
            'automation-rule-empty'
          )
        );
        return;
      }
      if (!filtered.length) {
        listHost.append(
          emptyState(
            'No rules match these filters',
            'Adjust the search text, trigger, action or enabled-state filter to see other rules.',
            [],
            'automation-rule-empty'
          )
        );
        return;
      }
      const now = new Date();
      for (const rule of filtered) listHost.append(renderRuleItem(rule, now, canManage, permTitle));
    }

    searchInput.addEventListener('input', () => {
      ruleFilter.query = searchInput.value;
      renderRuleList();
    });
    triggerFilter.addEventListener('change', () => {
      ruleFilter.trigger = triggerFilter.value === 'all' ? 'all' : (triggerFilter.value as AutomationTrigger);
      renderRuleList();
    });
    actionFilter.addEventListener('change', () => {
      ruleFilter.action = actionFilter.value === 'all' ? 'all' : (actionFilter.value as AutomationActionType);
      renderRuleList();
    });
    enabledFilter.addEventListener('change', () => {
      const value = enabledFilter.value;
      ruleFilter.enabled = value === 'enabled' || value === 'disabled' ? value : 'all';
      renderRuleList();
    });

    renderRuleList();
    const subtitle =
      CMS_PATHS.automation +
      ' · ' +
      (automationFile.exists ? 'blob ' + shortSha(automationFile.sha) : 'not created yet') +
      ' · loaded ' +
      formatDate(data.loadedAt);
    return panel(
      'Automation rules',
      [
        el('p', {
          text:
            'Rules stored in ' +
            CMS_PATHS.automation +
            ' are evaluated only when the GitHub Actions workflow ' +
            AUTOMATION_WORKFLOW_PATH +
            ' runs: every ' +
            AUTOMATION_POLL_INTERVAL_MINUTES +
            ' minutes for due schedule-rule cron occurrences, plus push, pull_request, completed CI workflow_run and manual dispatch. Saving, toggling, duplicating or deleting a rule commits the file and never executes it.',
        }),
        el('div', { class: 'ad-studio-toolbar' }, searchInput, triggerFilter, actionFilter, enabledFilter, filterCount),
        listHost,
      ],
      { testid: 'automation-rules-panel', subtitle, actions: headerActions }
    );
  }

  function renderRulesTab(): HTMLElement[] {
    const nodes: HTMLElement[] = [];
    const permNote = permissionIssue(ctx, 'manage_config');
    if (permNote) nodes.push(notice(permNote, 'warn', 'automation-permission-note'));
    nodes.push(renderExecutionPanel());
    nodes.push(renderEvaluatePanel());
    const editorState = editor;
    if (editorState) {
      const existing = editorState.mode === 'edit' ? findRuleInLoaded(editorState.ruleId) : undefined;
      if (editorState.mode === 'edit' && data.automation.ok && !existing) {
        editor = null;
        editorUi = null;
      } else {
        nodes.push(renderRuleFormPanel(editorState, existing ?? null));
      }
    } else {
      editorUi = null;
    }
    nodes.push(renderRulesPanel());
    return nodes;
  }

  /* -------------------------------------------------------- runs tab views */

  function renderRunItem(run: AutomationRun): HTMLElement {
    const tone: Tone = run.status === 'success' ? 'ok' : 'err';
    const main = el(
      'div',
      { class: 'ad-studio-list-main' },
      el(
        'div',
        { class: 'ad-studio-row' },
        el('span', { class: 'ad-studio-list-title', text: run.ruleName }),
        pill(run.status, tone, 'automation-run-item-status'),
        pill(labelOf(AUTOMATION_ACTIONS, run.action), 'neutral'),
        pill(labelOf(AUTOMATION_TRIGGERS, run.trigger), 'info')
      ),
      el('span', { text: run.summary }),
      el(
        'div',
        { class: 'ad-studio-list-meta' },
        el('span', { text: 'ruleId: ' + run.ruleId }),
        el('span', { text: 'at: ' + formatDate(run.at) }),
        run.occurrence ? el('span', { text: 'occurrence: ' + formatUtc(run.occurrence) }) : null,
        el('span', { text: 'durationMs: ' + (typeof run.durationMs === 'number' ? run.durationMs + ' ms' : '—') }),
        run.startedAt ? el('span', { text: 'startedAt: ' + formatDate(run.startedAt) }) : null,
        el('span', { text: 'run id: ' + run.id })
      )
    );
    if (run.details) {
      const detailText = run.details.length > 4000 ? run.details.slice(0, 4000) + '\n… (truncated)' : run.details;
      main.append(
        el('details', {}, el('summary', { text: 'Details' }), codeBlock(detailText, { testid: 'automation-run-details' }))
      );
    }
    return el(
      'article',
      {
        class: 'ad-studio-list-item',
        'data-testid': 'automation-run-item',
        'data-run-id': run.id,
        'data-status': run.status,
      },
      main
    );
  }

  function renderWorkflowRunsPanel(): HTMLElement {
    const actionsLink = safeLink('Open GitHub Actions', ctx.actionsUrl, {
      testid: 'automation-workflow-actions-link',
    });
    const workflow = data.workflow;
    const children: Array<Node | string | null | undefined | false> = [];
    children.push(
      el('p', {
        text:
          'Recent GitHub Actions runs for ' +
          AUTOMATION_WORKFLOW_PATH +
          ' (real fields from the GitHub API; separate from the committed run history in ' +
          CMS_PATHS.automationRuns +
          ').',
      })
    );
    if (workflow) {
      children.push(
        el('p', {
          class: 'ad-studio-muted',
          text: 'Workflow: ' + workflow.name + ' · ' + workflow.path + ' · id ' + workflow.id + ' · state ' + workflow.state,
        })
      );
    }
    const state = data.workflowRuns;
    if (state.status === 'unavailable') {
      children.push(notice(state.message, 'warn', 'automation-workflow-runs-error'));
    } else if (!state.runs.length) {
      children.push(
        emptyState(
          'No workflow runs yet',
          'GitHub returned no runs for ' +
            AUTOMATION_WORKFLOW_PATH +
            '. The workflow polls every ' +
            AUTOMATION_POLL_INTERVAL_MINUTES +
            ' minutes for due schedule-rule occurrences and also runs on push, pull_request, completed CI workflow_run and manual dispatch from Rules & execution.',
          [],
          'automation-workflow-runs-empty'
        )
      );
    } else {
      const list = el('div', { class: 'ad-studio-list' });
      for (const run of state.runs) {
        const runLink = safeLink('Open run', run.htmlUrl, { title: 'Open workflow run #' + run.runNumber + ' on GitHub' });
        const conclusion = run.conclusion || run.status;
        const tone: Tone =
          conclusion === 'success'
            ? 'ok'
            : conclusion === 'failure' || conclusion === 'timed_out'
              ? 'err'
              : run.status === 'in_progress' || run.status === 'queued'
                ? 'info'
                : 'neutral';
        list.append(
          el(
            'div',
            {
              class: 'ad-studio-list-item',
              'data-testid': 'automation-workflow-run-item',
              'data-run-id': String(run.id),
            },
            el(
              'div',
              { class: 'ad-studio-list-main' },
              el(
                'div',
                { class: 'ad-studio-row' },
                el('span', { class: 'ad-studio-list-title', text: run.name + ' #' + run.runNumber }),
                pill('status: ' + run.status, 'neutral'),
                pill('conclusion: ' + (run.conclusion ?? 'none'), tone)
              ),
              run.displayTitle ? el('span', { class: 'ad-studio-muted', text: run.displayTitle }) : null,
              el(
                'div',
                { class: 'ad-studio-list-meta' },
                el('span', { text: 'event: ' + run.event }),
                el('span', { text: 'branch: ' + run.branch }),
                el('span', { text: 'head: ' + shortSha(run.headSha) }),
                el('span', { text: 'created: ' + formatDate(run.createdAt) }),
                el('span', { text: 'updated: ' + formatDate(run.updatedAt) })
              )
            ),
            runLink ? el('div', { class: 'ad-studio-list-actions' }, runLink) : null
          )
        );
      }
      children.push(list);
    }
    return panel('Recent automation workflow runs', children, {
      testid: 'automation-workflow-runs',
      subtitle: 'Requires Actions: read on the GitHub token; missing permissions are reported without hiding rule history.',
      actions: actionsLink ? [actionsLink] : [],
    });
  }

  function renderRunsTab(): HTMLElement[] {
    const nodes: HTMLElement[] = [];
    if (!data.runs.ok) {
      nodes.push(
        panel(
          'Automation run history',
          [
            errorState(data.runs.error, retryRefresh, 'automation-runs-error'),
            el('p', {
              class: 'ad-studio-muted',
              text:
                'Run history lives in ' +
                CMS_PATHS.automationRuns +
                ' and is written only by the GitHub Actions workflow ' +
                AUTOMATION_WORKFLOW_PATH +
                ' (scripts/cms-automation-runner.mjs).',
            }),
          ],
          { testid: 'automation-runs-panel' }
        )
      );
      nodes.push(renderWorkflowRunsPanel());
      return nodes;
    }

    const runsFile = data.runs.value;
    const runs = runsFile.data.runs;
    const successCount = runs.filter((run) => run.status === 'success').length;
    const failureCount = runs.filter((run) => run.status === 'failure').length;
    const sorted = [...runs].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const newest = sorted[0];
    const runsActionsLink = safeLink('Open GitHub Actions', ctx.actionsUrl, { testid: 'automation-runs-actions-link' });

    const statusFilter = selectInput(
      [
        ['all', 'All statuses'],
        ['success', 'Success'],
        ['failure', 'Failure'],
      ],
      { value: runFilter.status, testid: 'automation-run-filter-status', label: 'Filter runs by status' }
    );
    const triggerFilter = selectInput([['all', 'All triggers'], ...AUTOMATION_TRIGGERS], {
      value: runFilter.trigger,
      testid: 'automation-run-filter-trigger',
      label: 'Filter runs by trigger',
    });
    const searchInput = textInput({
      value: runFilter.query,
      placeholder: 'Search rule, id, action, summary…',
      testid: 'automation-run-search',
      label: 'Search runs',
    });
    const countLine = el('span', { class: 'ad-studio-muted', 'data-testid': 'automation-run-count' });
    const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'automation-run-list' });

    function renderRunList(): void {
      listHost.replaceChildren();
      const query = runFilter.query.trim().toLowerCase();
      const filtered = sorted.filter((run) => {
        if (runFilter.status !== 'all' && run.status !== runFilter.status) return false;
        if (runFilter.trigger !== 'all' && run.trigger !== runFilter.trigger) return false;
        if (!query) return true;
        const haystack = [run.ruleName, run.ruleId, run.action, run.trigger, run.status, run.summary, run.details ?? '']
          .join(' ')
          .toLowerCase();
        return haystack.includes(query);
      });
      countLine.textContent = 'Showing ' + filtered.length + ' of ' + runs.length + ' run' + (runs.length === 1 ? '' : 's');
      if (!runs.length) {
        listHost.append(
          emptyState(
            'No automation runs recorded yet',
            'Run history is written only by the GitHub Actions workflow ' +
              AUTOMATION_WORKFLOW_PATH +
              ' (scripts/cms-automation-runner.mjs), which commits each executed rule to ' +
              CMS_PATHS.automationRuns +
              '. Dispatch the workflow from Rules & execution, wait for the ' +
              AUTOMATION_POLL_INTERVAL_MINUTES +
              '-minute poll or the next push/pull_request/CI workflow_run event, then refresh.',
            [],
            'automation-run-empty'
          )
        );
        return;
      }
      if (!filtered.length) {
        listHost.append(
          emptyState(
            'No runs match these filters',
            'Clear the status, trigger or search filters to see other recorded runs.',
            [],
            'automation-run-empty'
          )
        );
        return;
      }
      for (const run of filtered) listHost.append(renderRunItem(run));
    }

    statusFilter.addEventListener('change', () => {
      const value = statusFilter.value;
      runFilter.status = value === 'success' || value === 'failure' ? value : 'all';
      renderRunList();
    });
    triggerFilter.addEventListener('change', () => {
      runFilter.trigger = triggerFilter.value === 'all' ? 'all' : (triggerFilter.value as AutomationTrigger);
      renderRunList();
    });
    searchInput.addEventListener('input', () => {
      runFilter.query = searchInput.value;
      renderRunList();
    });
    renderRunList();

    const stats = el(
      'div',
      { class: 'ad-studio-stats', 'data-testid': 'automation-run-summary' },
      statCard(String(runs.length), 'Recorded runs', runsFile.exists ? 'blob ' + shortSha(runsFile.sha) : 'file not created yet'),
      statCard(String(successCount), 'Successful', 'status = success'),
      statCard(String(failureCount), 'Failed', 'status = failure'),
      statCard(newest ? formatDate(newest.at) : '—', 'Latest run', newest ? newest.ruleName : 'no runs recorded')
    );

    nodes.push(
      panel(
        'Automation run history',
        [
          el('p', {
            text:
              'Committed execution records from ' +
              CMS_PATHS.automationRuns +
              ' (newest first). Each record is written by the GitHub Actions runner after a rule executes; this console never adds or edits runs.',
          }),
          stats,
          el('div', { class: 'ad-studio-toolbar' }, statusFilter, triggerFilter, searchInput, countLine),
          listHost,
        ],
        {
          testid: 'automation-runs-panel',
          subtitle:
            CMS_PATHS.automationRuns +
            ' · ' +
            (runsFile.exists ? 'blob ' + shortSha(runsFile.sha) : 'not created yet') +
            ' · loaded ' +
            formatDate(data.loadedAt),
          actions: runsActionsLink ? [runsActionsLink] : [],
        }
      )
    );
    nodes.push(renderWorkflowRunsPanel());
    return nodes;
  }

  /* ---------------------------------------------------- schedule tab views */

  function renderScheduleTab(): HTMLElement[] {
    const openPublishingBtn = button(
      'Open Publishing module',
      () => {
        void ctx.openModule('publishing').catch((err) => {
          const text = studioErrorMessage(err, 'Open Publishing module');
          if (host.isConnected) {
            showError(text);
            ctx.toast('err', 'Could not open Publishing', text);
          }
        });
      },
      {
        testid: 'automation-open-publishing',
        title: 'Scheduled publishing is queued and edited in the Publishing module',
      }
    );
    const headerActions: HTMLElement[] = [openPublishingBtn];
    const scheduleActionsLink = safeLink('Open GitHub Actions', ctx.actionsUrl, {
      testid: 'automation-schedule-actions',
    });
    if (scheduleActionsLink) headerActions.push(scheduleActionsLink);

    if (!data.schedule.ok) {
      return [
        panel(
          'Scheduled publishing queue',
          [
            errorState(data.schedule.error, retryRefresh, 'automation-schedule-error'),
            el('p', {
              text:
                'The queue file ' +
                CMS_PATHS.schedule +
                ' could not be loaded, so due and upcoming entries cannot be summarised. It is maintained by the Publishing module and applied by ' +
                SCHEDULED_WORKFLOW_PATH +
                ' (scripts/scheduled-publish.mjs).',
            }),
          ],
          { testid: 'automation-schedule-panel', actions: headerActions }
        ),
      ];
    }

    const scheduleFile = data.schedule.value;
    const entries: ScheduleEntry[] = scheduleFile.data.entries;
    const now = new Date();
    const summary = scheduleSummary(entries, now);
    const due = dueScheduleEntries(entries, now);
    const upcoming = upcomingScheduleEntries(entries, now);
    const dueIds = new Set(due.map((entry) => entry.id));
    const ordered: ScheduleEntry[] = [...due, ...upcoming];
    const listed = new Set(ordered.map((entry) => entry.id));
    const leftovers = entries.filter((entry) => !listed.has(entry.id));
    const allOrdered = [...ordered, ...leftovers];
    const dueBlocked = due.filter((entry) => Boolean(entry.lastError)).length;
    const blocked = allOrdered.filter((entry) => Boolean(entry.lastError)).length;

    const stats = el(
      'div',
      { class: 'ad-studio-stats', 'data-testid': 'automation-schedule-summary' },
      statCard(String(summary.total), 'Queued entries', CMS_PATHS.schedule),
      statCard(
        String(summary.upcoming),
        'Upcoming',
        summary.nextPublishAt ? 'next ' + formatDate(summary.nextPublishAt) : 'nothing scheduled ahead'
      ),
      statCard(
        String(summary.due),
        'Due now',
        dueBlocked ? dueBlocked + ' with lastError are skipped by the runner' : 'applied by the next workflow run'
      ),
      statCard(String(blocked), 'With lastError', 'kept queued instead of overwriting')
    );

    const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'automation-schedule-list' });
    if (!allOrdered.length) {
      listHost.append(
        emptyState(
          'No scheduled page updates queued',
          'The queue is empty. Schedule a page update from the Publishing module; ' +
            SCHEDULED_WORKFLOW_PATH +
            ' applies due entries within about 15 minutes.',
          [],
          'automation-schedule-empty'
        )
      );
    } else {
      for (const entry of allOrdered) {
        const hasError = typeof entry.lastError === 'string' && entry.lastError.length > 0;
        const isDue = dueIds.has(entry.id);
        const state = hasError ? 'error' : isDue ? 'due' : listed.has(entry.id) ? 'upcoming' : 'unknown';
        const statePill = hasError
          ? pill('lastError — skipped by runner', 'err')
          : isDue
            ? pill('Due', 'warn')
            : listed.has(entry.id)
              ? pill('Upcoming', 'info')
              : pill('Unknown', 'neutral');
        const expectedText = entry.expectedSha
          ? shortSha(entry.expectedSha)
          : entry.expectedSha === null
            ? '— (new page)'
            : '—';
        listHost.append(
          el(
            'div',
            {
              class: 'ad-studio-list-item',
              'data-testid': 'automation-schedule-item',
              'data-entry-id': entry.id,
              'data-schedule-state': state,
            },
            el(
              'div',
              { class: 'ad-studio-list-main' },
              el(
                'div',
                { class: 'ad-studio-row' },
                el('span', { class: 'ad-studio-list-title ad-studio-path', text: entry.path }),
                statePill,
                isDue && hasError ? pill('due', 'warn') : null
              ),
              el(
                'div',
                { class: 'ad-studio-list-meta' },
                el('span', { text: 'publishAt: ' + formatDate(entry.publishAt) + ' (' + formatUtc(entry.publishAt) + ')' }),
                el('span', { text: 'createdBy: ' + entry.createdBy }),
                el('span', { text: 'expectedSha: ' + expectedText }),
                el('span', { text: 'attempts: ' + (typeof entry.attempts === 'number' ? entry.attempts : 0) })
              ),
              el('span', { class: 'ad-studio-muted', text: 'message: ' + entry.message }),
              hasError ? notice('lastError: ' + entry.lastError, 'err') : null
            )
          )
        );
      }
    }

    return [
      panel(
        'Scheduled publishing queue',
        [
          el('p', {
            text:
              'The GitHub Actions workflow ' +
              SCHEDULED_WORKFLOW_PATH +
              ' runs every 15 minutes (*/15 * * * * UTC) and on workflow_dispatch. scripts/scheduled-publish.mjs applies due entries as guarded commits using each entry’s expected page blob SHA (expectedSha) and removes applied entries. If the page changed on GitHub, nothing is overwritten: the entry stays queued with lastError and an incremented attempts count, and entries with lastError are skipped by the runner until resolved in the Publishing module. Schedule editing stays in the Publishing module; this is a read-only overview.',
          }),
          stats,
          listHost,
        ],
        {
          testid: 'automation-schedule-panel',
          subtitle:
            CMS_PATHS.schedule +
            ' · ' +
            (scheduleFile.exists ? 'blob ' + shortSha(scheduleFile.sha) : 'not created yet') +
            ' · as of ' +
            formatDate(now.toISOString()),
          actions: headerActions,
        }
      ),
    ];
  }

  /* ---------------------------------------------------- webhooks tab views */

  function renderOutgoingWebhooksPanel(): HTMLElement {
    const children: Array<Node | string | null | undefined | false> = [];
    children.push(
      el('p', {
        text:
          'notify-webhook rules are delivered only by scripts/cms-automation-runner.mjs inside ' +
          AUTOMATION_WORKFLOW_PATH +
          ': the runner sends an HTTPS POST with a JSON body ({ event: "cms.automation", rule, trigger, repository, branch, generatedAt, summary, findings }) and signs the raw body with HMAC-SHA256 using the referenced secret (CMS_WEBHOOK_SECRET namespace only) in the x-cms-signature-256 header (sha256=<hex>). Before sending, the runner requires a public https destination (private/loopback/link-local/reserved addresses and internal hostnames are refused after DNS resolution) and refuses HTTP redirects; set the optional CMS_WEBHOOK_ALLOWED_HOSTS repository variable to an exact comma-separated host allowlist. config.secretRef only records the name of an environment variable or secret and is never a secret value; URL credentials and credential-looking config keys are rejected before a rule can be saved.',
      }),
      el(
        'p',
        { class: 'ad-studio-muted' },
        el('a', {
          href: ACTIONS_SECRETS_DOCS,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: 'GitHub Docs: Using secrets in GitHub Actions',
        })
      )
    );
    if (!data.automation.ok) {
      children.push(notice('Automation rules could not be loaded: ' + data.automation.error, 'warn'));
    } else {
      const notifyRules = data.automation.value.data.rules.filter((rule) => rule.action === 'notify-webhook');
      if (!notifyRules.length) {
        children.push(
          emptyState(
            'No outgoing webhook rules configured',
            'Add a notify-webhook action to an automation rule in Rules & execution to send signed notifications from the GitHub Actions runner. No receiver endpoint exists in this static site.',
            [],
            'automation-webhook-empty'
          )
        );
      } else {
        const list = el('div', { class: 'ad-studio-list', 'data-testid': 'automation-webhook-rules' });
        for (const rule of notifyRules) {
          list.append(
            el(
              'div',
              {
                class: 'ad-studio-list-item',
                'data-testid': 'automation-webhook-rule-item',
                'data-rule-id': rule.id,
              },
              el(
                'div',
                { class: 'ad-studio-list-main' },
                el(
                  'div',
                  { class: 'ad-studio-row' },
                  el('span', { class: 'ad-studio-list-title', text: rule.name }),
                  pill(rule.enabled ? 'Enabled' : 'Disabled', rule.enabled ? 'ok' : 'neutral')
                ),
                el('span', { class: 'ad-studio-muted', text: 'Target host: ' + webhookHost(rule.config?.url) }),
                el('span', {
                  class: 'ad-studio-muted',
                  text: rule.config?.secretRef
                    ? 'secretRef (variable name only): ' + rule.config.secretRef
                    : 'secretRef: not set (the runner still signs when CMS_WEBHOOK_SECRET is configured)',
                })
              )
            )
          );
        }
        children.push(list);
      }
    }
    return panel('Configured outgoing webhook rules', children, {
      testid: 'automation-outgoing-webhooks',
      subtitle: 'Only the target host and secret reference name are shown here.',
    });
  }

  function renderWebhooksTab(): HTMLElement[] {
    const infraPanel = panel(
      'Webhook infrastructure',
      [
        notice(WEBHOOK_INFRASTRUCTURE_NOTE, 'warn', 'webhook-infrastructure-note'),
        el('p', {
          text:
            'Static GitHub Pages hosting has no server endpoint, so this Studio does not run or simulate a webhook receiver and stores no delivery state. The tools below are local utilities for building and debugging an external receiver or GitHub Actions notify-webhook rules.',
        }),
      ],
      { testid: 'webhook-infrastructure-panel' }
    );

    /* ---- signature verification tester ---- */
    const verifyPayload = textArea({
      placeholder: '{"zen":"Keep it logically awesome."}',
      testid: 'webhook-verify-payload',
      label: 'Raw request body',
      rows: 6,
      monospace: true,
      spellcheck: false,
    });
    const verifySignature = textInput({
      placeholder: 'sha256=<64 hex characters>',
      testid: 'webhook-verify-signature',
      label: 'Signature header value',
    });
    verifySignature.spellcheck = false;
    const verifySecret = textInput({
      type: 'password',
      placeholder: 'Secret (kept in memory only)',
      testid: 'webhook-verify-secret',
      label: 'Webhook secret',
    });
    verifySecret.autocomplete = 'off';
    verifySecret.spellcheck = false;
    verifySecret.setAttribute('autocapitalize', 'off');
    const verifyAlgorithm = selectInput(
      [
        ['sha256', 'sha256 · X-Hub-Signature-256'],
        ['sha1', 'sha1 · legacy X-Hub-Signature'],
      ],
      { value: 'sha256', testid: 'webhook-verify-algorithm', label: 'Signature algorithm' }
    );
    const verifyResultHost = el('div', {
      'data-testid': 'webhook-verify-result',
      role: 'status',
      'aria-live': 'polite',
    });
    const signResultHost = el('div', { 'data-testid': 'webhook-sign-result', 'aria-live': 'polite' });
    const verifyBtn = button(
      'Verify signature locally',
      () => {
        void onVerifySignature(
          verifyPayload,
          verifySignature,
          verifySecret,
          verifyAlgorithm,
          verifyResultHost,
          verifyBtn
        );
      },
      { testid: 'webhook-verify-run', variant: 'primary', type: 'submit' }
    );
    const signBtn = button(
      'Development helper: sign sample payload',
      () => {
        void onSignPayload(verifyPayload, verifySecret, verifyAlgorithm, signResultHost, signBtn);
      },
      {
        testid: 'webhook-sign',
        title: 'Compute an HMAC signature locally in memory for testing; nothing is sent or saved',
      }
    );
    const clearSecretBtn = button(
      'Clear secret',
      () => {
        verifySecret.value = '';
        verifyResultHost.replaceChildren();
        signResultHost.replaceChildren();
        setStatusText('Webhook secret cleared from the form.', 'idle');
      },
      { testid: 'webhook-verify-clear-secret', title: 'Clear the secret from the password field and remove helper output' }
    );
    const verifyForm = el(
      'form',
      { class: 'ad-studio-stack', 'data-testid': 'webhook-verify-form', novalidate: true },
      el(
        'div',
        { class: 'ad-studio-fields' },
        field(
          'Signature header value',
          verifySignature,
          'For example X-Hub-Signature-256: sha256=<64 hex characters>, or sha1=<40 hex characters> for the legacy header.'
        ),
        field('Algorithm', verifyAlgorithm, 'The header prefix must match the selected algorithm.'),
        field('Webhook secret (memory only)', verifySecret, 'Used only for this local check; never logged, committed or saved to storage.')
      ),
      fullWidth(
        field(
          'Raw request body',
          verifyPayload,
          'Enter the exact raw body bytes (UTF-8 text) that were signed. Verify before parsing JSON in a real receiver.'
        )
      ),
      el('div', { class: 'ad-studio-row' }, verifyBtn, signBtn, clearSecretBtn),
      verifyResultHost,
      signResultHost,
      el(
        'div',
        { class: 'ad-studio-stack' },
        el('p', {
          class: 'ad-studio-muted',
          text:
            'How verification works: verifyGitHubWebhookSignature computes HMAC with Web Crypto and compares the hex digest in constant time for equal-length signatures. It fails closed (returns false) for missing or malformed headers, empty secrets or unavailable Web Crypto.',
        }),
        el('p', {
          class: 'ad-studio-muted',
          text:
            'Replay protection is a separate receiver responsibility: WebhookDeduplicator, isDuplicateDelivery and recordDelivery track X-GitHub-Delivery ids in memory on your server. The Studio keeps no delivery state and persists nothing from this form.',
        })
      )
    );
    verifyForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void onVerifySignature(verifyPayload, verifySignature, verifySecret, verifyAlgorithm, verifyResultHost, verifyBtn);
    });
    const verifyPanel = panel('Signature verification tester', [verifyForm], {
      testid: 'webhook-verify-panel',
      subtitle: 'Local utility for checking GitHub webhook signatures; the secret stays in page memory only.',
    });

    /* ---- event classifier ---- */
    const eventPayload = textArea({
      placeholder: '{"ref":"refs/heads/main","after":"<sha>","repository":{"full_name":"owner/repo"}}',
      testid: 'webhook-event-input',
      label: 'Webhook JSON payload',
      rows: 6,
      monospace: true,
      spellcheck: false,
    });
    const eventName = textInput({
      placeholder: 'X-GitHub-Event value, e.g. push, pull_request, workflow_run',
      testid: 'webhook-event-name',
      label: 'Event header',
    });
    const eventDelivery = textInput({
      placeholder: 'Optional X-GitHub-Delivery id',
      testid: 'webhook-event-delivery',
      label: 'Delivery id',
    });
    const eventResultHost = el('div', {
      class: 'ad-studio-stack',
      'data-testid': 'webhook-event-result',
      'aria-live': 'polite',
    });

    function classifyEvent(): void {
      eventResultHost.replaceChildren();
      let parsed: unknown;
      try {
        parsed = JSON.parse(eventPayload.value);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        eventResultHost.append(
          notice(
            'Ignored: the payload is not valid JSON (' +
              detail +
              '). normalizeWebhookEvent only accepts a parsed JSON object.',
            'err',
            'webhook-event-ignored'
          )
        );
        return;
      }
      const normalized = normalizeWebhookEvent(eventName.value, parsed, eventDelivery.value.trim() || undefined);
      if (normalized.kind === 'ignored') {
        eventResultHost.append(notice('Ignored: ' + normalized.reason, 'warn', 'webhook-event-ignored'));
        return;
      }
      const event = normalized.event;
      const context = webhookToAutomationContext(event);
      eventResultHost.append(notice('Normalized ' + event.event + ' event: ' + event.summary, 'ok', 'webhook-event-normalized'));

      const addKv = (dl: HTMLElement, term: string, value: string | number | undefined): void => {
        if (value === undefined || value === '') return;
        dl.append(el('dt', { text: term }), el('dd', { text: String(value) }));
      };

      const eventDl = el('dl', { class: 'ad-studio-kv' });
      addKv(eventDl, 'Normalized event', event.event);
      addKv(eventDl, 'Action', event.action || '(none)');
      addKv(eventDl, 'Event id', event.id);
      if (event.deliveryId) addKv(eventDl, 'Delivery id', event.deliveryId);
      if (event.repo) addKv(eventDl, 'Repository', event.repo);
      if (event.branch) addKv(eventDl, 'Branch', event.branch);
      if (event.sha) addKv(eventDl, 'Commit SHA', event.sha);
      if (event.workflowName) addKv(eventDl, 'Workflow', event.workflowName);
      if (event.conclusion) addKv(eventDl, 'Conclusion', event.conclusion);
      if (event.releaseTag) addKv(eventDl, 'Release tag', event.releaseTag);
      if (event.prNumber !== undefined) addKv(eventDl, 'Pull request', '#' + event.prNumber);
      if (event.actor) addKv(eventDl, 'Actor', event.actor);
      if (event.environment) addKv(eventDl, 'Environment', event.environment);
      addKv(eventDl, 'Summary', event.summary);

      const contextDl = el('dl', { class: 'ad-studio-kv' });
      addKv(contextDl, 'Trigger', context.trigger);
      addKv(contextDl, 'Event label', context.event ?? '(none)');
      if (context.branch) addKv(contextDl, 'Branch', context.branch);
      if (context.workflowName) addKv(contextDl, 'Workflow name', context.workflowName);
      if (context.deploymentState) addKv(contextDl, 'Deployment state', context.deploymentState);

      eventResultHost.append(
        el('span', { class: 'ad-studio-list-title', text: 'Normalized event (local, read-only)' }),
        eventDl,
        el('span', { class: 'ad-studio-list-title', text: 'Derived automation trigger context' }),
        contextDl
      );
      if (context.issues && context.issues.length) {
        eventResultHost.append(
          el(
            'div',
            { class: 'ad-studio-stack' },
            ...context.issues.map((issue) =>
              el('span', {
                class: 'ad-studio-muted',
                text: 'Issue: [' + issue.severity + '] ' + issue.code + ' — ' + (issue.message ?? ''),
              })
            )
          )
        );
      } else {
        eventResultHost.append(
          el('span', {
            class: 'ad-studio-muted',
            text: 'Issues: none derived from this event (failed workflow_run conclusions or deployment failures add a failed-build error issue).',
          })
        );
      }

      if (data.automation.ok) {
        const rules = data.automation.value.data.rules;
        if (!rules.length) {
          eventResultHost.append(
            el('span', { class: 'ad-studio-muted', text: 'No automation rules configured to test against this context.' })
          );
        } else {
          const preview = el('div', { class: 'ad-studio-list', 'data-testid': 'webhook-event-rule-preview' });
          for (const rule of rules) {
            const evaluated = evaluateRule(rule, context);
            preview.append(
              el(
                'div',
                {
                  class: 'ad-studio-list-item',
                  'data-rule-id': rule.id,
                  'data-matched': evaluated.matched ? 'true' : 'false',
                },
                el(
                  'div',
                  { class: 'ad-studio-list-main' },
                  el(
                    'div',
                    { class: 'ad-studio-row' },
                    el('span', { class: 'ad-studio-list-title', text: rule.name }),
                    pill(evaluated.matched ? 'Would match' : 'Would skip', evaluated.matched ? 'ok' : 'neutral')
                  ),
                  el('span', { class: 'ad-studio-muted', text: evaluated.reason })
                )
              )
            );
          }
          eventResultHost.append(
            el('span', {
              class: 'ad-studio-list-title',
              text: 'Configured rules against this context (preview only, no actions executed)',
            }),
            preview
          );
        }
      }
      eventResultHost.append(
        el('span', {
          class: 'ad-studio-muted',
          text: 'Local parsing only — nothing was sent to a webhook endpoint and no rule was executed.',
        })
      );
    }

    const classifyBtn = button('Classify event', classifyEvent, {
      testid: 'webhook-event-classify',
      variant: 'primary',
      type: 'submit',
    });
    const classifyForm = el(
      'form',
      { class: 'ad-studio-stack', 'data-testid': 'webhook-event-form', novalidate: true },
      el(
        'div',
        { class: 'ad-studio-fields' },
        field('Event header (X-GitHub-Event)', eventName, 'Supported values: push, pull_request, workflow_run, deployment_status, release, issues.'),
        field('Delivery id (optional)', eventDelivery, 'X-GitHub-Delivery header; used for the deterministic preview event id.')
      ),
      fullWidth(
        field(
          'Webhook JSON payload',
          eventPayload,
          'Paste the parsed JSON body. Fields are treated as untrusted data, truncated and never interpreted as HTML or URLs.'
        )
      ),
      el('div', { class: 'ad-studio-row' }, classifyBtn),
      eventResultHost
    );
    classifyForm.addEventListener('submit', (event) => {
      event.preventDefault();
      classifyEvent();
    });
    const classifyPanel = panel('Event → automation trigger mapping', [classifyForm], {
      testid: 'webhook-event-panel',
      subtitle: 'Local read-only preview using normalizeWebhookEvent and webhookToAutomationContext.',
    });

    /* ---- outgoing rules + layout ---- */
    const outgoingPanel = renderOutgoingWebhooksPanel();
    return [
      infraPanel,
      el('div', { class: 'ad-studio-grid cols-2' }, verifyPanel, classifyPanel),
      outgoingPanel,
    ];
  }

  /* ------------------------------------------------------------- tab shell */

  function renderActiveTab(): void {
    if (!host.isConnected) return;
    let nodes: HTMLElement[];
    if (activeTab === 'rules') nodes = renderRulesTab();
    else if (activeTab === 'runs') nodes = renderRunsTab();
    else if (activeTab === 'schedule') nodes = renderScheduleTab();
    else nodes = renderWebhooksTab();
    sectionHost.replaceChildren(...nodes);
  }

  function renderTabs(): void {
    tabBar.replaceChildren(
      ...TABS.map(([id, label]) => {
        const tab = el('button', {
          type: 'button',
          class: 'ad-studio-chip' + (id === activeTab ? ' is-active' : ''),
          role: 'tab',
          'aria-selected': id === activeTab ? 'true' : 'false',
          'data-testid': 'automation-tab-' + id,
          text: label,
        });
        tab.addEventListener('click', () => selectTab(id));
        return tab;
      })
    );
  }

  /* --------------------------------------------------------------- assemble */

  const headerActions: HTMLElement[] = [
    button(
      'Refresh',
      () => {
        ctx.setStatus('idle', 'Refreshing automation data…');
        void ctx.refresh();
      },
      {
        testid: 'automation-refresh',
        title: 'Reload automation rules, run history, schedule and workflow runs from GitHub',
      }
    ),
  ];
  const headerActionsLink = safeLink('Open GitHub Actions', ctx.actionsUrl, { testid: 'automation-link-actions' });
  if (headerActionsLink) headerActions.push(headerActionsLink);

  const header = moduleHeader(
    'Automation & workflows',
    'Repository-backed rules in ' +
      CMS_PATHS.automation +
      ', real execution by GitHub Actions, committed run history in ' +
      CMS_PATHS.automationRuns +
      ', the scheduled publishing queue and local webhook utilities for ' +
      ctx.config.repo +
      ' @ ' +
      ctx.config.branch +
      '.',
    headerActions
  );

  const root = el('div', { class: 'ad-studio-stack' }, header, statusHost, errorHost, tabBar, sectionHost);
  host.replaceChildren(root);
  renderTabs();
  renderActiveTab();

  ctx.registerCommands([
    {
      id: 'automation-refresh',
      title: 'Automation: refresh rules, runs and schedule',
      category: 'Automation',
      keywords: ['automation', 'rules', 'runs', 'schedule', 'webhooks', 'refresh'],
      run: () => ctx.refresh(),
    },
    {
      id: 'automation-view-rules',
      title: 'Automation: show rules & execution',
      category: 'Automation',
      keywords: ['automation', 'rules', 'workflow', 'execute'],
      run: () => selectTab('rules'),
    },
    {
      id: 'automation-new-rule',
      title: 'Automation: new rule',
      category: 'Automation',
      keywords: ['automation', 'rule', 'create', 'new'],
      permission: 'manage_config',
      run: () => {
        selectTab('rules');
        if (data.automation.ok && ctx.can('manage_config')) openRuleEditor('create');
      },
    },
    {
      id: 'automation-view-runs',
      title: 'Automation: show run history',
      category: 'Automation',
      keywords: ['automation', 'runs', 'history', 'execution'],
      run: () => selectTab('runs'),
    },
    {
      id: 'automation-view-schedule',
      title: 'Automation: show scheduled publishing queue',
      category: 'Automation',
      keywords: ['automation', 'schedule', 'publish', 'queue'],
      run: () => selectTab('schedule'),
    },
    {
      id: 'automation-view-webhooks',
      title: 'Automation: show webhook utilities',
      category: 'Automation',
      keywords: ['automation', 'webhook', 'signature', 'hmac', 'events'],
      run: () => selectTab('webhooks'),
    },
    {
      id: 'automation-evaluate',
      title: 'Automation: evaluate rules preview (no actions executed)',
      category: 'Automation',
      keywords: ['automation', 'evaluate', 'preview', 'dry run', 'test'],
      run: () => {
        selectTab('rules');
        void runEvaluation();
      },
    },
    {
      id: 'automation-dispatch-workflow',
      title: 'Automation: dispatch automation workflow',
      category: 'Automation',
      keywords: ['automation', 'dispatch', 'workflow', 'actions', 'run'],
      permission: 'manage_config',
      run: () => {
        selectTab('rules');
        return onDispatchWorkflow();
      },
    },
  ]);
}
