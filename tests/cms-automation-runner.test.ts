import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { createAutomationRule, AUTOMATION_FALLBACK } from '../src/lib/cms/automation.ts';
import { CMS_PATHS } from '../src/lib/cms/models.ts';
import { runAutomationFromDisk, shouldCommitRunHistory } from '../scripts/cms-automation-runner.mjs';

const RULE_CREATED = '2026-01-01T00:00:00.000Z';

function fixtureRoot(rulesData: unknown, runsData?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'vw-cms-automation-'));
  mkdirSync(join(root, 'src/content/docs/voxelworld'), { recursive: true });
  mkdirSync(join(root, '.docs-cms'), { recursive: true });
  writeFileSync(
    join(root, 'src/content/docs/voxelworld/index.mdx'),
    '---\ntitle: Home\ndescription: Sample page\n---\n\n# Heading\n\nHello [missing](../nope/).\n'
  );
  writeFileSync(join(root, CMS_PATHS.automation), JSON.stringify(rulesData, null, 2));
  if (runsData !== undefined) {
    writeFileSync(join(root, CMS_PATHS.automationRuns), JSON.stringify(runsData, null, 2));
  }
  return root;
}

function writePayload(root: string, payload: unknown): string {
  const file = join(root, 'event.json');
  writeFileSync(file, JSON.stringify(payload));
  return file;
}

test('automation runner evaluates real health checks and captures a successful run', async () => {
  const data = createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule-health',
      name: 'Broken link check',
      description: 'Run health checks',
      trigger: 'schedule',
      schedule: '0 6 * * *',
      conditions: { checks: ['broken-links'] },
      action: 'health-check',
      config: {},
    },
    RULE_CREATED
  );
  const root = fixtureRoot(data);
  try {
    const result = await runAutomationFromDisk({ root, trigger: 'schedule', env: {}, now: '2026-01-02T06:00:00.000Z', log: () => undefined });
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0].status, 'success');
    assert.equal(result.runs[0].trigger, 'schedule');
    assert.equal(result.runs[0].occurrence, '2026-01-02T06:00:00.000Z');
    assert.match(result.runs[0].summary, /Health check/);
    assert.match(String(result.runs[0].details ?? ''), /broken-links/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation runner honors conditions, disabled rules and manual dispatch rules', async () => {
  let data = createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule-disabled',
      name: 'Disabled rule',
      trigger: 'schedule',
      schedule: '0 6 * * *',
      action: 'report',
      config: {},
      enabled: false,
    },
    RULE_CREATED
  );
  data = createAutomationRule(
    data,
    {
      id: 'rule-manual',
      name: 'Manual only',
      trigger: 'manual',
      action: 'scheduled-reminder',
      config: {},
      // The fixture page has a description, so this condition matches nothing.
      conditions: { checks: ['missing-description'] },
    },
    RULE_CREATED
  );
  data = createAutomationRule(
    data,
    {
      id: 'rule-schedule',
      name: 'Scheduled report',
      trigger: 'schedule',
      schedule: '0 6 * * *',
      action: 'report',
      config: {},
    },
    RULE_CREATED
  );
  const root = fixtureRoot(data);
  try {
    const scheduled = await runAutomationFromDisk({
      root,
      trigger: 'schedule',
      env: {},
      now: '2026-01-02T06:00:00.000Z',
      log: () => undefined,
    });
    assert.equal(scheduled.runs.length, 1);
    assert.equal(scheduled.runs[0].ruleId, 'rule-schedule');
    assert.ok(scheduled.skipped.includes('rule-disabled'));
    assert.ok(scheduled.skipped.includes('rule-manual'));
    const manual = await runAutomationFromDisk({
      root,
      trigger: 'manual',
      env: {},
      now: '2026-01-02T06:00:00.000Z',
      log: () => undefined,
    });
    // Manual dispatch runs all enabled rules with matching conditions; rule-manual has no matching issue code.
    assert.equal(manual.runs.some((run) => run.ruleId === 'rule-manual'), false);
    assert.equal(manual.runs.some((run) => run.ruleId === 'rule-schedule'), true);
    assert.equal(manual.runs.find((run) => run.ruleId === 'rule-schedule')?.occurrence, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation runner delivers a signed webhook without leaking the secret in logs', async () => {
  const data = createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule-webhook',
      name: 'Notify webhook',
      trigger: 'schedule',
      schedule: '0 6 * * *',
      action: 'notify-webhook',
      config: { url: 'https://hooks.example.com/notify' },
    },
    RULE_CREATED
  );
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
      resolveHostname: async () => ['93.184.216.34'],
    });
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0].status, 'success');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://hooks.example.com/notify');
    assert.equal(calls[0].init.redirect, 'error');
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
  const data = createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule-webhook-ref',
      name: 'Notify via secretRef',
      trigger: 'schedule',
      schedule: '0 6 * * *',
      action: 'notify-webhook',
      config: { url: 'https://hooks.example.com/notify', secretRef: 'CMS_WEBHOOK_SECRET_E2E' },
    },
    RULE_CREATED
  );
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
      env: { CMS_WEBHOOK_SECRET_E2E: 'value-of-custom-secret' },
      now: '2026-01-02T06:00:00.000Z',
      log: () => undefined,
      resolveHostname: async () => ['93.184.216.34'],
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
  const data = createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule-bad-webhook',
      name: 'Failing webhook',
      trigger: 'schedule',
      schedule: '0 6 * * *',
      action: 'notify-webhook',
      config: { url: 'https://hooks.example.com/failing' },
    },
    RULE_CREATED
  );
  const root = fixtureRoot(data);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
  try {
    const result = await runAutomationFromDisk({
      root,
      trigger: 'schedule',
      env: {},
      now: '2026-01-02T06:00:00.000Z',
      log: () => undefined,
      resolveHostname: async () => ['93.184.216.34'],
    });
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0].status, 'failure');
    assert.match(result.runs[0].summary, /HTTP 503/);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation runner refuses private, loopback, mixed and non-allowlisted webhook destinations before fetch', async () => {
  const cases: Array<{ url: string; env?: Record<string, string>; resolveHostname?: (host: string) => Promise<string[]>; error: RegExp }> = [
    { url: 'https://127.0.0.1/notify', error: /private, loopback or reserved/ },
    { url: 'https://169.254.169.254/latest/meta-data', error: /private, loopback or reserved/ },
    { url: 'https://[::1]/notify', error: /private, loopback or reserved/ },
    { url: 'https://hooks.example.com/notify', resolveHostname: async () => ['10.0.0.5'], error: /resolves to a private/ },
    {
      url: 'https://hooks.example.com/notify',
      resolveHostname: async () => ['93.184.216.34', '192.168.1.10'],
      error: /resolves to a private/,
    },
    {
      url: 'https://hooks.example.com/notify',
      env: { CMS_WEBHOOK_ALLOWED_HOSTS: 'hooks.other.example' },
      resolveHostname: async () => ['93.184.216.34'],
      error: /not allowed by the allowlist/,
    },
  ];
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    for (const entry of cases) {
      const data = createAutomationRule(
        AUTOMATION_FALLBACK,
        {
          id: 'rule-webhook-ssrf',
          name: 'SSRF guard webhook',
          trigger: 'schedule',
          schedule: '0 6 * * *',
          action: 'notify-webhook',
          config: { url: entry.url },
        },
        RULE_CREATED
      );
      const root = fixtureRoot(data);
      try {
        const result = await runAutomationFromDisk({
          root,
          trigger: 'schedule',
          env: entry.env ?? {},
          now: '2026-01-02T06:00:00.000Z',
          log: () => undefined,
          ...(entry.resolveHostname ? { resolveHostname: entry.resolveHostname } : {}),
        });
        assert.equal(result.runs.length, 1);
        assert.equal(result.runs[0].status, 'failure');
        assert.match(result.runs[0].summary, entry.error);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('automation runner delivers when host matches CMS_WEBHOOK_ALLOWED_HOSTS and rejects non-namespace secretRef', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    const allowed = createAutomationRule(
      AUTOMATION_FALLBACK,
      {
        id: 'rule-webhook-allowed',
        name: 'Allowed webhook',
        trigger: 'schedule',
        schedule: '0 6 * * *',
        action: 'notify-webhook',
        config: { url: 'https://hooks.example.com/notify' },
      },
      RULE_CREATED
    );
    const root = fixtureRoot(allowed);
    try {
      const result = await runAutomationFromDisk({
        root,
        trigger: 'schedule',
        env: { CMS_WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com, other.example' },
        now: '2026-01-02T06:00:00.000Z',
        log: () => undefined,
        resolveHostname: async () => ['93.184.216.34'],
      });
      assert.equal(result.runs[0].status, 'success');
      assert.equal(fetchCalls, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    // Rules are validated on load, so a tampered rule with secretRef GITHUB_TOKEN is refused.
    const tampered = createAutomationRule(
      AUTOMATION_FALLBACK,
      {
        id: 'rule-webhook-tampered',
        name: 'Tampered webhook',
        trigger: 'schedule',
        schedule: '0 6 * * *',
        action: 'notify-webhook',
        config: { url: 'https://hooks.example.com/notify' },
      },
      RULE_CREATED
    );
    const tamperedRoot = fixtureRoot({
      ...tampered,
      rules: tampered.rules.map((rule) => ({ ...rule, config: { url: 'https://hooks.example.com/notify', secretRef: 'GITHUB_TOKEN' } })),
    });
    try {
      await assert.rejects(
        () =>
          runAutomationFromDisk({
            root: tamperedRoot,
            trigger: 'schedule',
            env: { GITHUB_TOKEN: 'ghs_do_not_read' },
            now: '2026-01-02T06:00:00.000Z',
            log: () => undefined,
            resolveHostname: async () => ['93.184.216.34'],
          }),
        /secretRef/
      );
      assert.equal(fetchCalls, 1);
    } finally {
      rmSync(tamperedRoot, { recursive: true, force: true });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('automation runner release-notes action reads real GitHub releases from the client', async () => {
  const data = createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule-release',
      name: 'Release notes',
      trigger: 'schedule',
      schedule: '0 6 * * *',
      action: 'release-notes',
      config: {},
    },
    RULE_CREATED
  );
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
    const result = await runAutomationFromDisk({
      root,
      trigger: 'schedule',
      env: {},
      now: '2026-01-02T06:00:00.000Z',
      client: client as never,
      log: () => undefined,
    });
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

/* ------------------------------------------------------ per-rule scheduling */

test('automation runner skips schedule rules without a due occurrence and logs the reason', async () => {
  let data = createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule-created-later',
      name: 'Created after occurrence',
      trigger: 'schedule',
      schedule: '0 6 * * *',
      action: 'report',
      config: {},
    },
    '2026-01-02T07:00:00.000Z'
  );
  data = createAutomationRule(
    data,
    {
      id: 'rule-leap-missed',
      name: 'Missed leap day',
      trigger: 'schedule',
      schedule: '0 0 29 2 *',
      action: 'report',
      config: {},
    },
    '2020-01-01T00:00:00.000Z'
  );
  const root = fixtureRoot(data);
  try {
    const logs: string[] = [];
    const result = await runAutomationFromDisk({
      root,
      trigger: 'schedule',
      env: {},
      now: '2026-01-02T07:15:00.000Z',
      log: (line: string) => logs.push(line),
    });
    assert.equal(result.runs.length, 0);
    assert.ok(result.skipped.includes('rule-created-later'));
    assert.ok(result.skipped.includes('rule-leap-missed'));
    assert.match(result.skippedReasons['rule-created-later'] ?? '', /before rule createdAt/);
    assert.match(result.skippedReasons['rule-leap-missed'] ?? '', /no occurrence within the last 366 days/);
    const output = logs.join('\n');
    assert.match(output, /SKIPPED Created after occurrence: .*before rule createdAt/);
    assert.match(output, /SKIPPED Missed leap day: .*no occurrence/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation runner executes the latest due occurrence once, dedupes successes and retries failures', async () => {
  const data = createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule-poll',
      name: 'Every five minutes',
      trigger: 'schedule',
      schedule: '*/5 * * * *',
      action: 'report',
      config: {},
    },
    RULE_CREATED
  );
  // 06:47 is a delayed run for the 06:45 occurrence; 06:40 and older must not replay.
  const now = '2026-01-02T06:47:30.000Z';
  const occurrence = '2026-01-02T06:45:00.000Z';
  const root = fixtureRoot(data);
  try {
    const firstLogs: string[] = [];
    const first = await runAutomationFromDisk({
      root,
      trigger: 'schedule',
      env: {},
      now,
      log: (line: string) => firstLogs.push(line),
    });
    assert.equal(first.runs.length, 1);
    assert.equal(first.runs[0].ruleId, 'rule-poll');
    assert.equal(first.runs[0].occurrence, occurrence, 'only the latest due occurrence fires once');
    assert.match(firstLogs.join('\n'), /older missed occurrences are skipped/);
    assert.match(firstLogs.join('\n'), /\[occurrence 2026-01-02T06:45:00\.000Z\]/);

    const successRun = { ...first.runs[0] };
    const history = { version: 1, runs: [successRun] };
    writeFileSync(join(root, CMS_PATHS.automationRuns), JSON.stringify(history, null, 2));
    const logs: string[] = [];
    const duplicate = await runAutomationFromDisk({
      root,
      trigger: 'schedule',
      env: {},
      now,
      log: (line: string) => logs.push(line),
    });
    assert.equal(duplicate.runs.length, 0, 'successful occurrence is not executed twice');
    assert.match(duplicate.skippedReasons['rule-poll'] ?? '', /already completed successfully/);
    assert.match(logs.join('\n'), /SKIPPED Every five minutes: .*duplicate skipped/);

    // A failed run for the same occurrence must not block a retry.
    const failureRun = { ...successRun, id: 'run_failed', status: 'failure', summary: 'previous failure' };
    writeFileSync(join(root, CMS_PATHS.automationRuns), JSON.stringify({ version: 1, runs: [failureRun] }, null, 2));
    const retry = await runAutomationFromDisk({ root, trigger: 'schedule', env: {}, now, log: () => undefined });
    assert.equal(retry.runs.length, 1);
    assert.equal(retry.runs[0].occurrence, occurrence);
    assert.equal(retry.runs[0].status, 'success');

    // Once the next occurrence is due, it executes even when older ones are recorded.
    writeFileSync(join(root, CMS_PATHS.automationRuns), JSON.stringify(history, null, 2));
    const next = await runAutomationFromDisk({
      root,
      trigger: 'schedule',
      env: {},
      now: '2026-01-02T06:50:10.000Z',
      log: () => undefined,
    });
    assert.equal(next.runs.length, 1);
    assert.equal(next.runs[0].occurrence, '2026-01-02T06:50:00.000Z');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------- event triggers */

test('automation runner maps workflow_dispatch input manual or schedule', async () => {
  let data = createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule-manual',
      name: 'Manual report',
      trigger: 'manual',
      conditions: { branch: 'main' },
      action: 'report',
      config: {},
    },
    RULE_CREATED
  );
  data = createAutomationRule(
    data,
    {
      id: 'rule-schedule',
      name: 'Scheduled report',
      trigger: 'schedule',
      schedule: '0 6 * * *',
      action: 'report',
      config: {},
    },
    RULE_CREATED
  );
  const root = fixtureRoot(data);
  try {
    const manualPayload = writePayload(root, { inputs: { trigger: 'manual' }, ref: 'refs/heads/main' });
    const manual = await runAutomationFromDisk({
      root,
      env: { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_PATH: manualPayload },
      now: '2026-01-02T06:00:00.000Z',
      log: () => undefined,
    });
    assert.deepEqual(manual.runs.map((run) => run.ruleId).sort(), ['rule-manual', 'rule-schedule']);
    assert.ok(manual.runs.every((run) => run.trigger === 'manual' && run.occurrence === undefined));

    const schedulePayload = writePayload(root, { inputs: { trigger: 'schedule' }, ref: 'refs/heads/main' });
    const scheduled = await runAutomationFromDisk({
      root,
      env: { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_PATH: schedulePayload },
      now: '2026-01-02T06:00:00.000Z',
      log: () => undefined,
    });
    assert.deepEqual(scheduled.runs.map((run) => run.ruleId), ['rule-schedule']);
    assert.equal(scheduled.runs[0].trigger, 'schedule');
    assert.equal(scheduled.runs[0].occurrence, '2026-01-02T06:00:00.000Z');
    assert.match(scheduled.skippedReasons['rule-manual'] ?? '', /does not match rule trigger/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('automation runner receives push, pull_request and workflow_run event context', async () => {
  let data = createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule-push',
      name: 'Push on main',
      trigger: 'push',
      conditions: { branch: 'main', event: 'push' },
      action: 'report',
      config: {},
    },
    RULE_CREATED
  );
  data = createAutomationRule(
    data,
    {
      id: 'rule-pr',
      name: 'PR opened',
      trigger: 'pull_request',
      conditions: { branch: 'feature/docs', event: 'opened' },
      action: 'report',
      config: {},
    },
    RULE_CREATED
  );
  data = createAutomationRule(
    data,
    {
      id: 'rule-failure',
      name: 'Failed CI build',
      trigger: 'workflow_run',
      conditions: { checks: ['failed-build'], minSeverity: 'error', branch: 'main', event: 'failure' },
      action: 'health-check',
      config: {},
    },
    RULE_CREATED
  );
  data = createAutomationRule(
    data,
    {
      id: 'rule-success',
      name: 'Successful CI build',
      trigger: 'workflow_run',
      conditions: { branch: 'main', event: 'success' },
      action: 'report',
      config: {},
    },
    RULE_CREATED
  );
  const root = fixtureRoot(data);
  try {
    const pushPayload = writePayload(root, {
      ref: 'refs/heads/main',
      after: '1234567',
      repository: { full_name: 'o/r' },
      sender: { login: 'alice' },
    });
    const pushLogs: string[] = [];
    const pushed = await runAutomationFromDisk({
      root,
      env: { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: pushPayload },
      now: '2026-01-02T08:00:00.000Z',
      log: (line: string) => pushLogs.push(line),
    });
    assert.deepEqual(pushed.runs.map((run) => run.ruleId), ['rule-push']);
    assert.match(pushLogs.join('\n'), /trigger=push, event=push, branch=main/);
    assert.match(pushed.skippedReasons['rule-failure'] ?? '', /does not match rule trigger/);

    const prPayload = writePayload(root, {
      action: 'opened',
      number: 12,
      pull_request: { number: 12, title: 'Docs', head: { ref: 'feature/docs', sha: 'deadbeef' } },
      repository: { full_name: 'o/r' },
      sender: { login: 'bob' },
    });
    const pulled = await runAutomationFromDisk({
      root,
      env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: prPayload },
      now: '2026-01-02T08:00:00.000Z',
      log: () => undefined,
    });
    assert.deepEqual(pulled.runs.map((run) => run.ruleId), ['rule-pr']);
    assert.equal(pulled.runs[0].trigger, 'pull_request');
    assert.equal(shouldCommitRunHistory('pull_request', { GITHUB_EVENT_NAME: 'pull_request' }), false);
    assert.equal(shouldCommitRunHistory('manual', { GITHUB_EVENT_NAME: 'pull_request' }), false);
    assert.equal(shouldCommitRunHistory('push', { GITHUB_EVENT_NAME: 'push' }), true);
    assert.equal(shouldCommitRunHistory('schedule', {}), true);

    const failedRunPayload = writePayload(root, {
      action: 'completed',
      workflow_run: { name: 'CI', conclusion: 'failure', head_branch: 'main', head_sha: 'cafebabe1234' },
      repository: { full_name: 'o/r' },
      sender: { login: 'ci' },
    });
    const failed = await runAutomationFromDisk({
      root,
      env: { GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: failedRunPayload },
      now: '2026-01-02T08:00:00.000Z',
      log: () => undefined,
    });
    assert.deepEqual(failed.runs.map((run) => run.ruleId), ['rule-failure']);
    assert.match(failed.runs[0].summary, /1 error\(s\)/);
    assert.match(String(failed.runs[0].details ?? ''), /failed-build/);
    assert.match(String(failed.runs[0].details ?? ''), /Workflow "CI" concluded with failure on main/);
    assert.equal(failed.issues.some((issue) => issue.code === 'failed-build' && issue.severity === 'error'), true);

    const successRunPayload = writePayload(root, {
      action: 'completed',
      workflow_run: { name: 'CI', conclusion: 'success', head_branch: 'main', head_sha: 'cafebabe1234' },
      repository: { full_name: 'o/r' },
      sender: { login: 'ci' },
    });
    const succeeded = await runAutomationFromDisk({
      root,
      env: { GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: successRunPayload },
      now: '2026-01-02T08:00:00.000Z',
      log: () => undefined,
    });
    assert.deepEqual(succeeded.runs.map((run) => run.ruleId), ['rule-success']);

    // Recursion guard: workflow_run for the CMS automation workflow itself is ignored.
    const selfPayload = writePayload(root, {
      action: 'completed',
      workflow_run: { name: 'CMS automation', conclusion: 'failure', head_branch: 'main' },
    });
    const selfLogs: string[] = [];
    const recursion = await runAutomationFromDisk({
      root,
      env: { GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: selfPayload },
      now: '2026-01-02T08:00:00.000Z',
      log: (line: string) => selfLogs.push(line),
    });
    assert.equal(recursion.runs.length, 0);
    assert.match(recursion.note, /Recursion guard/);
    assert.match(selfLogs.join('\n'), /Recursion guard/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------- workflow shape */

test('cms-automation workflow wires polling schedule and events with recursion guards', () => {
  const workflowUrl = new URL('../.github/workflows/cms-automation.yml', import.meta.url);
  const raw = readFileSync(workflowUrl, 'utf8');
  const workflow = parseYaml(raw) as Record<string, any>;
  const triggers = workflow.on as Record<string, any>;

  assert.deepEqual(triggers.schedule, [{ cron: '*/15 * * * *' }]);
  assert.deepEqual(triggers.push.branches, ['main']);
  assert.ok(triggers.push['paths-ignore'].includes('.docs-cms/**'));
  assert.deepEqual(triggers.pull_request.branches, ['main']);
  assert.deepEqual(triggers.workflow_run.workflows, ['CI']);
  assert.deepEqual(triggers.workflow_run.types, ['completed']);
  assert.deepEqual(triggers.workflow_dispatch.inputs.trigger.options, ['manual', 'schedule']);
  assert.equal(triggers.workflow_dispatch.inputs.trigger.default, 'manual');

  assert.deepEqual(workflow.permissions, { contents: 'write' });
  assert.deepEqual(workflow.concurrency, { group: 'cms-automation', 'cancel-in-progress': false });

  const job = workflow.jobs.run;
  assert.match(String(job.if), /github-actions\[bot\]/);
  const runStep = job.steps.find((step: Record<string, any>) => step.name === 'Run automation rules');
  assert.equal(runStep.run, 'node scripts/cms-automation-runner.mjs');
  assert.equal(runStep.env.CMS_AUTOMATION_TRIGGER, '${{ inputs.trigger }}');
  assert.equal(runStep.env.GITHUB_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
  assert.match(raw, /every 15 minutes/i);
  assert.match(raw, /exact-minute execution is not guaranteed/i);
});
