/*
 * Scheduled/event automation runner used by `.github/workflows/cms-automation.yml`.
 *
 * Reads `.docs-cms/automation.json` from the checked-out repository, evaluates
 * enabled rules for the current trigger with the same deterministic health
 * engine used by the Studio, executes real actions (health reports, signed
 * webhook POSTs, GitHub release notes) and records run history in
 * `.docs-cms/automation-runs.json` with a guarded commit when a token is set.
 *
 * Scheduling model: GitHub Actions polls every 15 minutes (`*\/15 * * * *`)
 * and each schedule rule is evaluated in UTC at that polling precision (plus
 * any GitHub Actions delay). Only the latest due occurrence within a bounded
 * 24h catch-up window (and never before `rule.createdAt`) fires; missed older
 * occurrences are skipped. Occurrence identifiers are ISO UTC strings stored
 * on run records; an occurrence that already has a successful run for the same
 * rule is skipped, while failed runs may be retried. The workflow concurrency
 * group serializes workflow runs, and run-history commits merge into the fresh
 * history with a guarded update so concurrent commits cannot duplicate a
 * successful occurrence. Local concurrent invocations can still execute
 * actions twice before either commits; only persisted history is deduplicated.
 */
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitHubClient } from '../src/lib/editor/github.ts';
import { CMS_PATHS } from '../src/lib/cms/models.ts';
import { CmsStore } from '../src/lib/cms/store.ts';
import { runHealthChecks } from '../src/lib/cms/intelligence.ts';
import {
  AUTOMATION_CATCHUP_WINDOW_MS,
  AUTOMATION_FALLBACK,
  AUTOMATION_RUNS_FALLBACK,
  MAX_AUTOMATION_RUNS,
  mergeAutomationRuns,
  runAutomationRules,
  updateRulesLastRunAt,
  validateAutomationData,
  validateAutomationRunsData,
} from '../src/lib/cms/automation.ts';
import { normalizeWebhookEvent, webhookToAutomationContext } from '../src/lib/cms/webhooks.ts';
import {
  isAllowedWebhookSecretRef,
  validateWebhookDestination,
} from '../src/lib/cms/webhook-destination.ts';
import { BASE, BRANCH, CONTENT_ROOT, REPO } from '../site.config.mjs';

const IMAGE_RE = /\.(png|jpe?g|webp|gif|avif|svg)$/i;
const PAGE_RE = /\.mdx?$/i;
const TRIGGER_VALUES = ['schedule', 'push', 'pull_request', 'workflow_run', 'manual'];
const CMS_AUTOMATION_WORKFLOW_NAME = 'CMS automation';

function walk(root, dir, pages, images) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(root, full, pages, images);
      continue;
    }
    if (!entry.isFile()) continue;
    const rel = relative(root, full).split(sep).join('/');
    if (PAGE_RE.test(entry.name)) {
      // Only documentation content pages participate in health analysis; repo root/data files do not.
      if (full.startsWith(join(root, CONTENT_ROOT))) pages.push({ path: rel, text: readFileSync(full, 'utf8') });
    } else if (IMAGE_RE.test(entry.name) && full.startsWith(join(root, CONTENT_ROOT))) {
      images.push(rel);
    }
  }
}

function loadLocalSnapshot(root) {
  const pages = [];
  const images = [];
  walk(root, join(root, CONTENT_ROOT), pages, images);
  return { pages, images };
}

function loadLocalRules(root) {
  const file = join(root, CMS_PATHS.automation);
  if (!existsSync(file)) return { data: AUTOMATION_FALLBACK, exists: false };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(CMS_PATHS.automation + ' contains invalid JSON.');
  }
  return { data: validateAutomationData(parsed), exists: true };
}

function loadLocalRuns(root) {
  const file = join(root, CMS_PATHS.automationRuns);
  if (!existsSync(file)) return AUTOMATION_RUNS_FALLBACK;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(CMS_PATHS.automationRuns + ' contains invalid JSON.');
  }
  return validateAutomationRunsData(parsed);
}

function readEventPayload(env) {
  const rawPath = typeof env.GITHUB_EVENT_PATH === 'string' ? env.GITHUB_EVENT_PATH.trim() : '';
  if (!rawPath || !existsSync(rawPath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(rawPath, 'utf8'));
  } catch {
    throw new Error('GITHUB_EVENT_PATH contains invalid JSON.');
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

function normalizeTrigger(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return TRIGGER_VALUES.includes(text) ? text : '';
}

function branchFromRef(value) {
  if (typeof value !== 'string') return '';
  const ref = value.trim();
  if (!ref.startsWith('refs/heads/')) return '';
  const branch = ref.slice('refs/heads/'.length).trim();
  return branch && !branch.includes('..') && !branch.includes('//') ? branch : '';
}

function resolveTrigger(explicitTrigger, env, payload) {
  if (explicitTrigger !== undefined && explicitTrigger !== null && String(explicitTrigger).trim() !== '') {
    const picked = normalizeTrigger(String(explicitTrigger));
    if (!picked) throw new Error('Unsupported automation trigger "' + String(explicitTrigger) + '".');
    return picked;
  }
  const eventName = typeof env.GITHUB_EVENT_NAME === 'string' ? env.GITHUB_EVENT_NAME.trim() : '';
  if (eventName === 'workflow_dispatch') {
    const inputs = payload && payload.inputs && typeof payload.inputs === 'object' ? payload.inputs : null;
    return normalizeTrigger(inputs?.trigger) || normalizeTrigger(env.CMS_AUTOMATION_TRIGGER) || 'manual';
  }
  if (eventName === 'schedule') return 'schedule';
  if (eventName === 'push' || eventName === 'pull_request' || eventName === 'workflow_run') return eventName;
  return normalizeTrigger(env.CMS_AUTOMATION_TRIGGER) || 'schedule';
}

function deriveEventContext(trigger, env, payload) {
  const eventName = typeof env.GITHUB_EVENT_NAME === 'string' ? env.GITHUB_EVENT_NAME.trim() : '';
  const envBranch = typeof env.CMS_BRANCH === 'string' && env.CMS_BRANCH.trim() ? env.CMS_BRANCH.trim() : '';
  const fallbackBranch = envBranch || branchFromRef(payload?.ref) || branchFromRef(env.GITHUB_REF) || BRANCH;

  if (payload && eventName === 'workflow_run') {
    const run = payload.workflow_run && typeof payload.workflow_run === 'object' ? payload.workflow_run : null;
    if (run && typeof run.name === 'string' && run.name.trim() === CMS_AUTOMATION_WORKFLOW_NAME) {
      return {
        skip: true,
        reason:
          'Recursion guard: ignoring workflow_run event for "' +
          CMS_AUTOMATION_WORKFLOW_NAME +
          '" itself.',
      };
    }
  }

  let branch = fallbackBranch;
  let event = eventName || trigger;
  let workflowName;
  let deploymentState;
  let eventIssues = [];
  let eventSummary = '';

  if (payload && (eventName === 'push' || eventName === 'pull_request' || eventName === 'workflow_run')) {
    const normalized = normalizeWebhookEvent(eventName, payload);
    if (normalized.kind === 'event') {
      const mapped = webhookToAutomationContext(normalized.event);
      branch = mapped.branch;
      event = mapped.event;
      workflowName = mapped.workflowName;
      deploymentState = mapped.deploymentState;
      eventIssues = Array.isArray(mapped.issues) ? mapped.issues : [];
      eventSummary = normalized.event.summary;
    }
  }

  const context = { trigger };
  if (branch) context.branch = branch;
  if (event) context.event = event;
  if (workflowName) context.workflowName = workflowName;
  if (deploymentState) context.deploymentState = deploymentState;
  return { skip: false, context, eventIssues, eventSummary };
}

/** Health check codes use singular names; automation rule conditions use the documented check names. */
const HEALTH_CHECK_ALIASES = { 'broken-link': 'broken-links' };
function automationCheckCode(code) {
  return HEALTH_CHECK_ALIASES[code] || code;
}

function filterIssues(rule, issues) {
  const conditions = rule.conditions || {};
  const checks = Array.isArray(conditions.checks) ? conditions.checks.filter(Boolean) : [];
  const ranks = { info: 0, recommendation: 0, warning: 1, error: 2 };
  const minRank = conditions.minSeverity ? ranks[conditions.minSeverity] ?? 0 : 0;
  return issues.filter((issue) => {
    if (checks.length && !checks.includes('all') && !checks.includes(issue.code)) return false;
    if ((ranks[issue.severity] ?? 0) < minRank) return false;
    if (conditions.pathPrefix && !String(issue.path || '').startsWith(conditions.pathPrefix)) return false;
    return true;
  });
}

function validateWebhookUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || ''));
  } catch {
    throw new Error('Automation notify-webhook action needs a valid https URL in action.config.url.');
  }
  if (url.protocol !== 'https:') throw new Error('Automation webhook URLs must use https.');
  if (url.username || url.password) throw new Error('Automation webhook URLs must not contain embedded credentials.');
  return url;
}

/** Optional comma-separated exact hostnames from CMS_WEBHOOK_ALLOWED_HOSTS. */
function webhookAllowedHosts(env) {
  const raw = env.CMS_WEBHOOK_ALLOWED_HOSTS;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function sendWebhook(rule, payload, env, options = {}) {
  const url = validateWebhookUrl(rule.config?.url);
  const allowedHosts = webhookAllowedHosts(env);
  // SSRF guard: only public https destinations; redirects are refused below so a
  // 3xx cannot bounce the POST to an internal address. DNS rebinding remains a
  // residual risk unless CMS_WEBHOOK_ALLOWED_HOSTS pins the exact hostname.
  const destination = await validateWebhookDestination(url.href, {
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
    ...(typeof options.resolveHostname === 'function' ? { resolveHostname: options.resolveHostname } : {}),
  });
  if (!destination.ok) throw new Error(destination.error);
  const body = JSON.stringify(payload);
  const headers = { 'content-type': 'application/json', 'user-agent': 'docs-cms-automation' };
  // secretRef stores only an environment variable name; values never live in the repository.
  const refName = typeof rule.config?.secretRef === 'string' ? rule.config.secretRef.trim() : '';
  if (refName && !isAllowedWebhookSecretRef(refName)) {
    throw new Error('Automation webhook secretRef must be in the CMS_WEBHOOK_SECRET namespace.');
  }
  const secret = String((refName && env[refName]) || env.CMS_WEBHOOK_SECRET || '').trim();
  if (secret) {
    headers['x-cms-signature-256'] = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  }
  if (typeof fetch !== 'function') throw new Error('fetch is unavailable in this Node runtime.');
  const response = await fetch(destination.url, {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Webhook endpoint returned HTTP ' + response.status + '.');
  return response.status;
}

async function fetchReleaseNotes(client, repo) {
  const releases = await client.request('GET', client.repoUrl() + '/releases?per_page=5');
  if (!Array.isArray(releases) || releases.length === 0) return { summary: 'No GitHub releases published.', details: [] };
  const lines = releases
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const tag = typeof entry.tag_name === 'string' ? entry.tag_name : 'untagged';
      const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : '';
      const date = typeof entry.published_at === 'string' ? entry.published_at.slice(0, 10) : 'unpublished';
      return tag + (name ? ' — ' + name : '') + ' (' + date + ')';
    });
  return { summary: 'Latest GitHub releases: ' + lines.length + '.', details: lines };
}

function describeIssue(issue) {
  return '[' + issue.severity + '] ' + issue.code + ' · ' + (issue.path || '(repository)') + ' — ' + issue.message;
}

/**
 * Pull request runs may receive a read-only token (especially fork PRs) and
 * must not fail on a history commit; other triggers commit when a token exists.
 */
export function shouldCommitRunHistory(trigger, env = process.env) {
  const eventName = typeof env.GITHUB_EVENT_NAME === 'string' ? env.GITHUB_EVENT_NAME.trim() : '';
  return trigger !== 'pull_request' && eventName !== 'pull_request';
}

/**
 * Execute automation rules from local repository files. Exported for tests and
 * local dry runs. Returns { runs, skipped, skippedReasons, issues, healthSummary, note, trigger }.
 * @param {{ root?: string; env?: Record<string, string | undefined>; trigger?: string; now?: string; payload?: Record<string, any> | null; log?: (message: string) => void; client?: any; resolveHostname?: (hostname: string) => Promise<readonly string[]> }} [options]
 * @returns {Promise<{ runs: import('../src/lib/cms/automation.ts').AutomationRun[]; skipped: string[]; skippedReasons: Record<string, string>; issues: Array<Record<string, any>>; healthSummary: import('../src/lib/cms/intelligence.ts').HealthCounts | null; note: string; trigger: string }>}
 */
export async function runAutomationFromDisk(options = {}) {
  const root = options.root ?? process.cwd();
  const env = options.env ?? process.env;
  const now = options.now ?? new Date().toISOString();
  const log = options.log ?? ((message) => console.log(message));
  const payload = options.payload !== undefined ? options.payload : readEventPayload(env);
  const trigger = resolveTrigger(options.trigger, env, payload);
  const derived = deriveEventContext(trigger, env, payload);
  if (derived.skip) {
    log('Automation: ' + derived.reason);
    return {
      runs: [],
      skipped: [],
      skippedReasons: {},
      issues: [],
      healthSummary: null,
      note: derived.reason,
      trigger,
    };
  }

  const rulesResult = loadLocalRules(root);
  const data = rulesResult.data;
  const enabledRules = data.rules.filter((rule) => rule.enabled);
  if (!enabledRules.length) {
    return {
      runs: [],
      skipped: [],
      skippedReasons: {},
      issues: [],
      healthSummary: null,
      note: 'No enabled automation rules configured.',
      trigger,
    };
  }
  const snapshot = loadLocalSnapshot(root);
  const health = runHealthChecks(snapshot.pages, {
    contentRoot: CONTENT_ROOT,
    siteBase: BASE || '/',
    imagePaths: snapshot.images,
  });
  const healthIssues = health.issues.map((issue) => ({
    severity: issue.severity,
    code: automationCheckCode(issue.code),
    path: issue.path,
    message: issue.message,
  }));
  const eventIssues = derived.eventIssues.map((issue) => ({
    severity: issue.severity,
    code: issue.code,
    ...(typeof issue.path === 'string' && issue.path ? { path: issue.path } : {}),
    ...(typeof issue.message === 'string' && issue.message ? { message: issue.message } : {}),
  }));
  const issues = [...healthIssues, ...eventIssues];
  const context = { ...derived.context, issues, now };
  const history = loadLocalRuns(root);
  const client = options.client ?? null;

  const execution = await runAutomationRules(
    data.rules,
    context,
    async (rule, receivedContext) => {
      const action = String(rule.action || '');
      const matched = filterIssues(rule, issues);
      if (action === 'health-check' || action === 'health-commit') {
        const errors = matched.filter((issue) => issue.severity === 'error').length;
        const warnings = matched.filter((issue) => issue.severity === 'warning').length;
        const summary = 'Health check: ' + errors + ' error(s), ' + warnings + ' warning(s), ' + matched.length + ' matching finding(s).';
        return { status: 'success', summary, details: matched.slice(0, 15).map(describeIssue).join('\n') };
      }
      if (action === 'report' || action === 'scheduled-reminder') {
        const summary =
          action === 'report'
            ? 'Documentation report: ' + snapshot.pages.length + ' pages, ' + health.issues.length + ' total findings.'
            : 'Documentation review reminder: ' + health.summary.errors + ' error(s) and ' + health.summary.warnings + ' warning(s) need attention.';
        return { status: 'success', summary, details: matched.slice(0, 15).map(describeIssue).join('\n') };
      }
      if (action === 'notify-webhook') {
        const payload = {
          event: 'cms.automation',
          rule: { id: rule.id, name: rule.name },
          trigger: receivedContext.trigger,
          repository: env.GITHUB_REPOSITORY || REPO,
          branch: receivedContext.branch || BRANCH,
          generatedAt: now,
          summary: 'Automation “' + rule.name + '” executed.',
          findings: matched.slice(0, 20).map(describeIssue),
        };
        const status = await sendWebhook(rule, payload, env, { resolveHostname: options.resolveHostname });
        return { status: 'success', summary: 'Webhook delivered (HTTP ' + status + ').', details: '' };
      }
      if (action === 'release-notes') {
        if (!client) throw new Error('A GitHub client/token is required to fetch releases.');
        const notes = await fetchReleaseNotes(client, env.GITHUB_REPOSITORY || REPO);
        return { status: 'success', summary: notes.summary, details: notes.details.join('\n') };
      }
      throw new Error('Unsupported automation action: ' + action);
    },
    new Date(now),
    { runs: history.runs }
  );

  const runs = Array.isArray(execution?.runs) ? execution.runs : [];
  const skipped = Array.isArray(execution?.skipped) ? execution.skipped : [];
  const skippedReasons =
    execution?.skippedReasons && typeof execution.skippedReasons === 'object' ? execution.skippedReasons : {};
  log(
    'Automation: trigger=' +
      trigger +
      ', event=' +
      (context.event || '(none)') +
      ', branch=' +
      (context.branch || '(none)') +
      '; evaluated ' +
      enabledRules.length +
      ' enabled rule(s); executed ' +
      runs.length +
      ', skipped ' +
      skipped.length +
      '.'
  );
  if (derived.eventSummary) log('  Event: ' + derived.eventSummary);
  if (trigger === 'schedule') {
    log(
      '  Schedule: only the latest due occurrence per rule within the ' +
        AUTOMATION_CATCHUP_WINDOW_MS / 3600000 +
        'h catch-up window is executed; older missed occurrences are skipped.'
    );
  }
  for (const [ruleId, reason] of Object.entries(skippedReasons)) {
    const rule = data.rules.find((entry) => entry.id === ruleId);
    log('  SKIPPED ' + (rule?.name ?? ruleId) + ': ' + reason);
  }
  for (const run of runs) {
    log(
      '  ' +
        run.status.toUpperCase() +
        ' ' +
        run.ruleName +
        (run.occurrence ? ' [occurrence ' + run.occurrence + ']' : '') +
        ': ' +
        run.summary
    );
  }
  return { runs, skipped, skippedReasons, issues, healthSummary: health.summary, note: '', trigger };
}

async function main() {
  const token = (process.env.GITHUB_TOKEN || '').trim();
  const repo = (process.env.GITHUB_REPOSITORY || REPO).trim();
  const branch = (process.env.CMS_BRANCH || BRANCH).trim();
  const baseUrl = (process.env.GITHUB_API_BASE_URL || '').trim() || undefined;
  const client = token ? new GitHubClient({ repo, branch, token, ...(baseUrl ? { baseUrl } : {}) }) : null;
  const result = await runAutomationFromDisk({ client });
  if (result.note) console.log(result.note);
  if (!result.runs.length) return 0;
  const exitCode = result.runs.some((run) => run.status === 'failure') ? 1 : 0;
  if (!token || !client) {
    console.log('No GITHUB_TOKEN set: run history was not committed.');
    return exitCode;
  }
  if (!shouldCommitRunHistory(result.trigger, process.env)) {
    console.log(
      'Run history commit skipped for trigger "' +
        result.trigger +
        '": pull_request tokens may be read-only. Rules were still evaluated and results logged; history is recorded by push, schedule, workflow_run and manual runs.'
    );
    return exitCode;
  }
  const store = new CmsStore(client);
  const mergeHolder = { added: [], skipped: 0 };
  const update = await store.updateJson(
    CMS_PATHS.automationRuns,
    AUTOMATION_RUNS_FALLBACK,
    validateAutomationRunsData,
    (current) => {
      const merge = mergeAutomationRuns(current, result.runs, MAX_AUTOMATION_RUNS);
      mergeHolder.added = merge.added;
      mergeHolder.skipped = merge.skipped.length;
      if (!merge.added.length) return null;
      return { next: merge.data, message: 'chore(cms): record automation runs' };
    },
    { maxAttempts: 3 }
  );
  if (update.result) {
    console.log('Recorded ' + mergeHolder.added.length + ' automation run(s) in ' + CMS_PATHS.automationRuns + '.');
  } else {
    console.log(
      'No new run history committed' +
        (mergeHolder.skipped ? ': ' + mergeHolder.skipped + ' scheduled occurrence(s) already recorded successfully.' : '.')
    );
  }
  if (!mergeHolder.added.length) return exitCode;

  try {
    await store.updateJson(
      CMS_PATHS.automation,
      AUTOMATION_FALLBACK,
      validateAutomationData,
      (current) => {
        const next = updateRulesLastRunAt(current, mergeHolder.added);
        if (next === current) return null;
        return { next, message: 'chore(cms): update automation lastRunAt' };
      },
      { maxAttempts: 2 }
    );
  } catch (error) {
    console.warn(
      'Automation run history recorded, but rule lastRunAt could not be updated: ' +
        (error instanceof Error ? error.message : String(error))
    );
  }
  return exitCode;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error('Automation runner failed: ' + (error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    });
}
