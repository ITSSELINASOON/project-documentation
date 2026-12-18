/*
 * Scheduled publish runner for `.github/workflows/scheduled-publish.yml`.
 *
 * Reads the repository-backed queue in `.docs-cms/schedule.json`, applies due
 * page updates as guarded commits (expected branch head + expected blob SHA),
 * keeps conflicting entries with a visible lastError instead of overwriting a
 * newer remote change, and removes applied entries. Supports an optional
 * `--dry-run` flag and can be imported by tests through `runScheduledPublish`.
 */
import { fileURLToPath } from 'node:url';
import { GitHubClient, GitHubError } from '../src/lib/editor/github.ts';
import { CMS_PATHS } from '../src/lib/cms/models.ts';
import { CmsStore, commitPrepared } from '../src/lib/cms/store.ts';
import { parsePage } from '../src/lib/editor/page.ts';
import { validatePage } from '../src/lib/editor/validation.ts';
import { BRANCH, REPO } from '../site.config.mjs';

const FALLBACK = { version: 1, entries: [] };

function shortSha(sha) {
  return sha ? String(sha).slice(0, 7) : 'none';
}

function validateQueue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 || !Array.isArray(value.entries)) {
    throw new Error('Scheduled publish queue must be a version 1 JSON object with an entries array.');
  }
  return value;
}

function safeMessage(error) {
  return error instanceof Error && error.message ? error.message : String(error);
}

/**
 * Apply due scheduled entries. Returns a report; never throws for per-entry
 * failures (caller decides the workflow exit code from report.failed).
 * @param {import('../src/lib/editor/github.ts').GitHubClient} client
 * @param {{ now?: string | Date; dryRun?: boolean; log?: (message: string) => void }} [options]
 * @returns {Promise<{ checked: number; due: number; published: Array<Record<string, any>>; alreadyApplied: any[]; conflicts: any[]; invalid: any[]; failed: any[] }>}
 */
export async function runScheduledPublish(client, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const dryRun = options.dryRun === true;
  const log = options.log ?? ((message) => console.log(message));
  const store = new CmsStore(client);
  const queue = await store.readJson(CMS_PATHS.schedule, FALLBACK, validateQueue);
  const nowMs = now.getTime();
  const due = queue.data.entries.filter((entry) => !entry.lastError && Date.parse(entry.publishAt) <= nowMs);
  const report = { checked: queue.data.entries.length, due: due.length, published: [], alreadyApplied: [], conflicts: [], invalid: [], failed: [] };
  if (!due.length) {
    log('Scheduled publish: no due entries.');
    return report;
  }

  const outcomes = new Map();
  for (const entry of due) {
    const path = typeof entry.path === 'string' ? entry.path : '';
    const content = typeof entry.content === 'string' ? entry.content : '';
    const id = String(entry.id ?? '');
    if (!id || !path || !content) {
      outcomes.set(id, { kind: 'invalid', error: 'Scheduled entry is missing id, path or content.' });
      report.invalid.push({ id, path, error: 'Scheduled entry is missing id, path or content.' });
      continue;
    }
    try {
      const parsed = parsePage(content);
      const blocking = validatePage(parsed.document, parsed.meta).filter((issue) => issue.level === 'error');
      if (blocking.length) throw new Error('Scheduled content has validation errors: ' + blocking.map((issue) => issue.message).join(' '));
      const head = await client.resolveHead();
      const current = await client.readText(path);
      const currentSha = current ? current.sha : null;
      const expectedSha = entry.expectedSha === undefined ? null : entry.expectedSha;
      if (current && current.text === content) {
        outcomes.set(id, { kind: 'applied', already: true });
        report.alreadyApplied.push({ id, path });
        log('Scheduled publish: ' + path + ' already matches the scheduled content; removed from queue.');
        continue;
      }
      if (expectedSha !== currentSha) {
        const error =
          'Page changed on GitHub before the scheduled publish (expected ' +
          shortSha(expectedSha) +
          ', found ' +
          shortSha(currentSha) +
          '). Nothing was overwritten; review and re-schedule.';
        outcomes.set(id, { kind: 'conflict', error });
        report.conflicts.push({ id, path, error });
        log('Scheduled publish conflict for ' + path + ': ' + error);
        continue;
      }
      if (dryRun) {
        outcomes.set(id, { kind: 'applied', dryRun: true });
        report.published.push({ id, path, dryRun: true });
        log('Scheduled publish dry-run: would update ' + path);
        continue;
      }
      const result = await commitPrepared(client, {
        message: typeof entry.message === 'string' && entry.message.trim() ? entry.message.trim() : 'docs: scheduled update ' + path,
        files: [{ path, content }],
        expectedShas: { [path]: currentSha },
        expectedHeadSha: head,
      });
      outcomes.set(id, { kind: 'applied', commitSha: result.commitSha });
      report.published.push({ id, path, commitSha: result.commitSha });
      log('Scheduled publish: updated ' + path + ' in commit ' + result.commitSha.slice(0, 7));
    } catch (error) {
      const message = safeMessage(error);
      const kind = error instanceof GitHubError && error.kind === 'conflict' ? 'conflict' : 'failed';
      outcomes.set(id, { kind, error: message });
      if (kind === 'conflict') report.conflicts.push({ id, path, error: message });
      else report.failed.push({ id, path, error: message });
      log('Scheduled publish ' + kind + ' for ' + path + ': ' + message);
    }
  }

  if (dryRun) return report;

  // Merge queue changes against the latest file so concurrent schedule edits are kept.
  await store.updateJson(
    CMS_PATHS.schedule,
    FALLBACK,
    validateQueue,
    (current) => {
      let changed = false;
      const entries = [];
      for (const entry of Array.isArray(current.entries) ? current.entries : []) {
        const id = String(entry.id ?? '');
        const outcome = outcomes.get(id);
        if (!outcome) {
          entries.push(entry);
          continue;
        }
        if (outcome.kind === 'applied') {
          changed = true;
          continue;
        }
        changed = true;
        entries.push({
          ...entry,
          lastError: outcome.error,
          attempts: (typeof entry.attempts === 'number' ? entry.attempts : 0) + 1,
        });
      }
      if (!changed) return null;
      return { next: { ...current, version: 1, entries }, message: 'chore(cms): update scheduled publish queue' };
    },
    { maxAttempts: 2 }
  );
  return report;
}

async function main() {
  const token = (process.env.GITHUB_TOKEN || '').trim();
  if (!token) {
    console.log('SKIPPED: GITHUB_TOKEN is not set; scheduled publish was not run.');
    return 0;
  }
  const repo = (process.env.GITHUB_REPOSITORY || REPO).trim();
  const branch = (process.env.CMS_BRANCH || BRANCH).trim();
  const baseUrl = (process.env.GITHUB_API_BASE_URL || '').trim() || undefined;
  const client = new GitHubClient({ repo, branch, token, ...(baseUrl ? { baseUrl } : {}) });
  const dryRun = process.argv.includes('--dry-run');
  const report = await runScheduledPublish(client, { dryRun, now: process.env.CMS_NOW || undefined });
  console.log(
    'Scheduled publish summary: ' +
      JSON.stringify({
        due: report.due,
        published: report.published.length,
        alreadyApplied: report.alreadyApplied.length,
        conflicts: report.conflicts.length,
        invalid: report.invalid.length,
        failed: report.failed.length,
      })
  );
  return report.conflicts.length + report.invalid.length + report.failed.length > 0 ? 1 : 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error('Scheduled publish failed: ' + safeMessage(error));
      process.exitCode = 1;
    });
}
