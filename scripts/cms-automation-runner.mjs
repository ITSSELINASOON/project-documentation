/*
 * Scheduled/dispatch automation runner used by `.github/workflows/cms-automation.yml`.
 *
 * Reads `.docs-cms/automation.json` from the checked-out repository, evaluates
 * enabled rules for the current trigger with the same deterministic health
 * engine used by the Studio, executes real actions (health reports, signed
 * webhook POSTs, GitHub release notes) and records run history in
 * `.docs-cms/automation-runs.json` with a guarded commit when a token is set.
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
  AUTOMATION_FALLBACK,
  AUTOMATION_RUNS_FALLBACK,
  MAX_AUTOMATION_RUNS,
  appendAutomationRun,
  runAutomationRules,
  validateAutomationData,
  validateAutomationRunsData,
} from '../src/lib/cms/automation.ts';
import { BASE, BRANCH, CONTENT_ROOT, REPO } from '../site.config.mjs';

const IMAGE_RE = /\.(png|jpe?g|webp|gif|avif|svg)$/i;
const PAGE_RE = /\.mdx?$/i;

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

async function sendWebhook(rule, payload, env) {
  const url = validateWebhookUrl(rule.config?.url);
  const body = JSON.stringify(payload);
  const headers = { 'content-type': 'application/json', 'user-agent': 'docs-cms-automation' };
  // secretRef stores only an environment variable name; values never live in the repository.
  const refName = typeof rule.config?.secretRef === 'string' ? rule.config.secretRef.trim() : '';
  const secret = String((refName && env[refName]) || env.CMS_WEBHOOK_SECRET || '').trim();
  if (secret) {
    headers['x-cms-signature-256'] = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  }
  if (typeof fetch !== 'function') throw new Error('fetch is unavailable in this Node runtime.');
  const response = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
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
 * Execute automation rules from local repository files. Exported for tests and
 * local dry runs. Returns { runs, skipped, issues, healthSummary, note }.
 * @param {{ root?: string; env?: Record<string, string | undefined>; trigger?: string; now?: string; log?: (message: string) => void; client?: any }} [options]
 * @returns {Promise<{ runs: import('../src/lib/cms/automation.ts').AutomationRun[]; skipped: string[]; issues: Array<Record<string, any>>; healthSummary: import('../src/lib/cms/intelligence.ts').HealthCounts | null; note: string }>}
 */
export async function runAutomationFromDisk(options = {}) {
  const root = options.root ?? process.cwd();
  const env = options.env ?? process.env;
  const trigger = options.trigger ?? env.CMS_AUTOMATION_TRIGGER ?? 'schedule';
  const now = options.now ?? new Date().toISOString();
  const rulesResult = loadLocalRules(root);
  const data = rulesResult.data;
  const enabledRules = data.rules.filter((rule) => rule.enabled);
  if (!enabledRules.length) {
    return { runs: [], skipped: [], issues: [], healthSummary: null, note: 'No enabled automation rules configured.' };
  }
  const snapshot = loadLocalSnapshot(root);
  const health = runHealthChecks(snapshot.pages, {
    contentRoot: CONTENT_ROOT,
    siteBase: BASE || '/',
    imagePaths: snapshot.images,
  });
  const issues = health.issues.map((issue) => ({
    severity: issue.severity,
    code: automationCheckCode(issue.code),
    path: issue.path,
    message: issue.message,
  }));
  const context = {
    trigger,
    branch: BRANCH,
    event: env.GITHUB_EVENT_NAME || trigger,
    issues,
    now,
  };
  const log = options.log ?? ((message) => console.log(message));
  const client = options.client ?? null;

  const execution = await runAutomationRules(
    data.rules,
    context,
    async (rule) => {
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
          trigger,
          repository: env.GITHUB_REPOSITORY || REPO,
          branch: BRANCH,
          generatedAt: now,
          summary: 'Automation “' + rule.name + '” executed.',
          findings: matched.slice(0, 20).map(describeIssue),
        };
        const status = await sendWebhook(rule, payload, env);
        return { status: 'success', summary: 'Webhook delivered (HTTP ' + status + ').', details: '' };
      }
      if (action === 'release-notes') {
        if (!client) throw new Error('A GitHub client/token is required to fetch releases.');
        const notes = await fetchReleaseNotes(client, env.GITHUB_REPOSITORY || REPO);
        return { status: 'success', summary: notes.summary, details: notes.details.join('\n') };
      }
      throw new Error('Unsupported automation action: ' + action);
    },
    new Date(now)
  );

  const runs = Array.isArray(execution?.runs) ? execution.runs : [];
  const skipped = Array.isArray(execution?.skipped) ? execution.skipped : [];
  log('Automation: evaluated ' + enabledRules.length + ' enabled rule(s); executed ' + runs.length + ', skipped ' + skipped.length + '.');
  for (const run of runs) {
    log('  ' + run.status.toUpperCase() + ' ' + run.ruleName + ': ' + run.summary);
  }
  return { runs, skipped, issues, healthSummary: health.summary, note: '' };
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
  if (!token || !client) {
    console.log('No GITHUB_TOKEN set: run history was not committed.');
    return 0;
  }
  const store = new CmsStore(client);
  await store.updateJson(
    CMS_PATHS.automationRuns,
    AUTOMATION_RUNS_FALLBACK,
    validateAutomationRunsData,
    (current) => {
      let next = current;
      for (const run of result.runs) next = appendAutomationRun(next, run, MAX_AUTOMATION_RUNS);
      return { next, message: 'chore(cms): record automation runs' };
    },
    { maxAttempts: 2 }
  );
  console.log('Recorded ' + result.runs.length + ' automation run(s) in ' + CMS_PATHS.automationRuns + '.');
  return result.runs.some((run) => run.status === 'failure') ? 1 : 0;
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
