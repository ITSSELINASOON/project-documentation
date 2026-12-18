import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAutomationRule, AUTOMATION_FALLBACK } from '../src/lib/cms/automation.ts';
import { CMS_PATHS } from '../src/lib/cms/models.ts';
import { runAutomationFromDisk } from '../scripts/cms-automation-runner.mjs';

function fixtureRoot(rulesData: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'vw-cms-automation-'));
  mkdirSync(join(root, 'src/content/docs/voxelworld'), { recursive: true });
  mkdirSync(join(root, '.docs-cms'), { recursive: true });
  writeFileSync(
    join(root, 'src/content/docs/voxelworld/index.mdx'),
    '---\ntitle: Home\ndescription: Sample page\n---\n\n# Heading\n\nHello [missing](../nope/).\n'
  );
  writeFileSync(join(root, CMS_PATHS.automation), JSON.stringify(rulesData, null, 2));
  return root;
}

test('automation runner evaluates real health checks and captures a successful run', async () => {
  const data = createAutomationRule(AUTOMATION_FALLBACK, {
    id: 'rule-health',
    name: 'Broken link check',
    description: 'Run health checks',
    trigger: 'schedule',
    schedule: '0 6 * * *',
    conditions: { checks: ['broken-links'] },
    action: 'health-check',
    config: {},
  });
  const root = fixtureRoot(data);
  try {
    const result = await runAutomationFromDisk({ root, trigger: 'schedule', env: {}, now: '2026-01-02T06:00:00.000Z', log: () => undefined });
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0].status, 'success');
    assert.equal(result.runs[0].trigger, 'schedule');
    assert.match(result.runs[0].summary, /Health check/);
    assert.match(String(result.runs[0].details ?? ''), /broken-links/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation runner honors conditions, disabled rules and manual dispatch rules', async () => {
  let data = createAutomationRule(AUTOMATION_FALLBACK, {
    id: 'rule-disabled',
    name: 'Disabled rule',
    trigger: 'schedule',
    schedule: '0 6 * * *',
    action: 'report',
    config: {},
    enabled: false,
  });
  data = createAutomationRule(data, {
    id: 'rule-manual',
    name: 'Manual only',
    trigger: 'manual',
    action: 'scheduled-reminder',
    config: {},
    // The fixture page has a description, so this condition matches nothing.
    conditions: { checks: ['missing-description'] },
  });
  data = createAutomationRule(data, {
    id: 'rule-schedule',
    name: 'Scheduled report',
    trigger: 'schedule',
    schedule: '0 6 * * *',
    action: 'report',
    config: {},
  });
  const root = fixtureRoot(data);
  try {
    const scheduled = await runAutomationFromDisk({ root, trigger: 'schedule', env: {}, log: () => undefined });
    assert.equal(scheduled.runs.length, 1);
    assert.equal(scheduled.runs[0].ruleId, 'rule-schedule');
    assert.ok(scheduled.skipped.includes('rule-disabled'));
    assert.ok(scheduled.skipped.includes('rule-manual'));
    const manual = await runAutomationFromDisk({ root, trigger: 'manual', env: {}, log: () => undefined });
    // Manual dispatch runs all enabled rules with matching conditions; rule-manual has no matching issue code.
    assert.equal(manual.runs.some((run) => run.ruleId === 'rule-manual'), false);
    assert.equal(manual.runs.some((run) => run.ruleId === 'rule-schedule'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation runner delivers a signed webhook without leaking the secret in logs', async () => {
  const data = createAutomationRule(AUTOMATION_FALLBACK, {
    id: 'rule-webhook',
    name: 'Notify webhook',
    trigger: 'schedule',
    schedule: '0 6 * * *',
    action: 'notify-webhook',
    config: { url: 'https://hooks.example.com/notify' },
  });
  const root = fixtureRoot(data);
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    const logs: string[] = [];
    const result = await runAutomationFromDisk({
      root,
      trigger: 'schedule',
      env: { CMS_WEBHOOK_SECRET: 'super-secret-value' },
      now: '2026-01-02T06:00:00.000Z',
      log: (line: string) => logs.push(line),
    });
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0].status, 'success');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://hooks.example.com/notify');
    const body = String(calls[0].init.body);
    const expected = 'sha256=' + createHmac('sha256', 'super-secret-value').update(body).digest('hex');
    assert.equal((calls[0].init.headers as Record<string, string>)['x-cms-signature-256'], expected);
    assert.equal(logs.join('\n').includes('super-secret-value'), false);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation runner honors a rule secretRef environment variable name without storing its value', async () => {
  const data = createAutomationRule(AUTOMATION_FALLBACK, {
    id: 'rule-webhook-ref',
    name: 'Notify via secretRef',
    trigger: 'schedule',
    schedule: '0 6 * * *',
    action: 'notify-webhook',
    config: { url: 'https://hooks.example.com/notify', secretRef: 'E2E_WEBHOOK_SECRET' },
  });
  const root = fixtureRoot(data);
  assert.equal(JSON.stringify(JSON.parse(readFileSync(join(root, CMS_PATHS.automation), 'utf8'))).includes('value-of-custom-secret'), false);
  const originalFetch = globalThis.fetch;
  let captured = '';
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    captured = String((init?.headers as Record<string, string>)['x-cms-signature-256'] ?? '');
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    const result = await runAutomationFromDisk({
      root,
      trigger: 'schedule',
      env: { E2E_WEBHOOK_SECRET: 'value-of-custom-secret' },
      now: '2026-01-02T06:00:00.000Z',
      log: () => undefined,
    });
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0].status, 'success');
    assert.equal(captured.startsWith('sha256='), true);
    assert.equal(captured.includes('value-of-custom-secret'), false);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation runner records a webhook delivery failure without throwing', async () => {
  const data = createAutomationRule(AUTOMATION_FALLBACK, {
    id: 'rule-bad-webhook',
    name: 'Failing webhook',
    trigger: 'schedule',
    schedule: '0 6 * * *',
    action: 'notify-webhook',
    config: { url: 'https://hooks.example.com/failing' },
  });
  const root = fixtureRoot(data);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
  try {
    const result = await runAutomationFromDisk({ root, trigger: 'schedule', env: {}, log: () => undefined });
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0].status, 'failure');
    assert.match(result.runs[0].summary, /HTTP 503/);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation runner release-notes action reads real GitHub releases from the client', async () => {
  const data = createAutomationRule(AUTOMATION_FALLBACK, {
    id: 'rule-release',
    name: 'Release notes',
    trigger: 'schedule',
    schedule: '0 6 * * *',
    action: 'release-notes',
    config: {},
  });
  const root = fixtureRoot(data);
  const requests: string[] = [];
  const client = {
    repoUrl: () => 'https://api.github.com/repos/owner/repo',
    request: async (_method: string, url: string) => {
      requests.push(url);
      return [
        { tag_name: 'v2.0.0', name: 'Two', published_at: '2026-01-01T00:00:00Z' },
        { tag_name: 'v1.0.0', name: '', published_at: '2025-12-01T00:00:00Z' },
      ];
    },
  };
  try {
    const result = await runAutomationFromDisk({ root, trigger: 'schedule', env: {}, client: client as never, log: () => undefined });
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0].status, 'success');
    assert.match(result.runs[0].summary, /Latest GitHub releases: 2/);
    assert.match(String(result.runs[0].details ?? ''), /v2\.0\.0 — Two \(2026-01-01\)/);
    assert.equal(requests.length, 1);
    assert.match(requests[0], /\/releases\?per_page=5$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
