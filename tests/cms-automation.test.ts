import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

import {
  AUTOMATION_ACTIONS,
  AUTOMATION_CHECKS,
  AUTOMATION_FALLBACK,
  AUTOMATION_RUNS_FALLBACK,
  AUTOMATION_SEVERITIES,
  AUTOMATION_TRIGGERS,
  MAX_AUTOMATION_RUNS,
  appendAutomationRun,
  createAutomationRule,
  createAutomationRun,
  cronForRule,
  duplicateAutomationRule,
  evaluateRule,
  hasSuccessfulOccurrence,
  latestCronOccurrence,
  latestDueCronOccurrence,
  mergeAutomationRuns,
  nextCronOccurrence,
  removeAutomationRule,
  runAutomationRules,
  scheduleDueForRule,
  scheduledOccurrenceId,
  updateRulesLastRunAt,
  upsertAutomationRule,
  validateAutomationData,
  validateAutomationRule,
  validateAutomationRules,
  validateAutomationRunsData,
  validateCronExpression,
  validateWebhookUrl,
} from '../src/lib/cms/automation.ts';
import type {
  AutomationContext,
  AutomationData,
  AutomationRule,
  AutomationRuleInput,
  AutomationRun,
  AutomationRunExecution,
} from '../src/lib/cms/automation.ts';
import {
  MAX_WEBHOOK_DELIVERIES,
  WEBHOOK_INFRASTRUCTURE_NOTE,
  WebhookDeduplicator,
  classifyGitHubWebhook,
  isDuplicateDelivery,
  normalizeDeliveryId,
  normalizeWebhookEvent,
  recordDelivery,
  signGitHubWebhookPayload,
  verifyGitHubWebhookSignature,
  webhookToAutomationContext,
  webhookTriggerEvent,
} from '../src/lib/cms/webhooks.ts';
import type { WebhookEvent } from '../src/lib/cms/webhooks.ts';
import {
  SCHEDULE_FALLBACK,
  addScheduleEntry,
  dueScheduleEntries,
  removeScheduleEntry,
  scheduleSummary,
  upcomingScheduleEntries,
  validateScheduleData,
  validateSchedulePath,
} from '../src/lib/cms/schedule.ts';
import type { ScheduleData, ScheduleEntry } from '../src/lib/cms/models.ts';

const NOW = '2026-12-18T08:00:00.000Z';
const LATER = '2026-12-18T09:00:00.000Z';
const WEBHOOK_URL = 'https://hooks.example.com/docs';

function expectThrow(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.equal(error instanceof Error, true);
    if (pattern) assert.match((error as Error).message, pattern);
    return true;
  });
}

function baseData(now: string = NOW): AutomationData {
  return createAutomationRule(
    AUTOMATION_FALLBACK,
    {
      id: 'rule_1',
      name: 'Daily health',
      description: 'Checks links',
      trigger: 'schedule',
      schedule: '0 6 * * *',
      conditions: { checks: ['broken-links'], minSeverity: 'warning', pathPrefix: 'src/content/docs/' },
      action: 'notify-webhook',
      config: { url: WEBHOOK_URL, secretRef: 'CMS_WEBHOOK_SECRET' },
      createdBy: 'alice',
    },
    now
  );
}

function makeRule(id: string, overrides: Partial<AutomationRuleInput> = {}, now: string = NOW): AutomationRule {
  const data = createAutomationRule(
    AUTOMATION_FALLBACK,
    { id, name: 'Rule ' + id, action: 'report', trigger: 'push', ...overrides },
    now
  );
  return data.rules[0];
}

/* ------------------------------------------------------------------ cron */

test('validateCronExpression accepts standard five-field expressions and rejects malformed ones', () => {
  const valid = [
    '* * * * *',
    '*/15 0-6 1,15 JAN-MAR MON-FRI',
    '0 0 * * 0',
    '0 0 * * 7',
    '0 0 * * SUN',
    '5/10 * * * *',
    '0 9 * * mon-fri',
    '0 0 29 2 *',
    '*/60 * * * *',
    '  0   12  1  DEC  SUN  ',
    '10-20/2 3,18 1-31/5 jan,jul,dec sat,sun',
    '0 0 * * 5-7',
  ];
  for (const expr of valid) assert.equal(validateCronExpression(expr), null, expr);

  const invalid = [
    '',
    '   ',
    '* * * *',
    '* * * * * *',
    '60 * * * *',
    '* 24 * * *',
    '* * 0 * *',
    '* * 32 * *',
    '* * * 13 *',
    '* * * 0 *',
    '* * * * 8',
    '*/0 * * * *',
    '*/abc * * * *',
    '*/61 * * * *',
    '-5 * * * *',
    '5-2 * * * *',
    '1,,2 * * * *',
    '* * * * MON-',
    'MON * * * *',
    '* * MON * *',
    '*/5/2 * * * *',
    '/5 * * * *',
    '? * * * *',
    '0 0 L * *',
    '0 0 * * 7-8',
    '0 0 32-33 * *',
    '0 0 * FOO *',
  ];
  for (const expr of invalid) {
    const problem = validateCronExpression(expr);
    assert.equal(typeof problem, 'string', expr);
    assert.ok((problem ?? '').length > 5, expr);
  }
  assert.match(validateCronExpression('* * * *') ?? '', /exactly 5 fields/);
  assert.match(validateCronExpression('60 * * * *') ?? '', /minute.*out of range/);
  assert.match(validateCronExpression('* * * * 8') ?? '', /day-of-week.*out of range/);
  assert.match(validateCronExpression('5-2 * * * *') ?? '', /reversed/);
});

test('nextCronOccurrence returns the next UTC match strictly after the given instant', () => {
  const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

  assert.equal(iso(nextCronOccurrence('*/15 * * * *', new Date('2026-12-18T10:07:30.000Z'))), '2026-12-18T10:15:00.000Z');
  assert.equal(iso(nextCronOccurrence('*/15 * * * *', new Date('2026-12-18T10:15:00.000Z'))), '2026-12-18T10:30:00.000Z');
  assert.equal(iso(nextCronOccurrence('0 0 * * *', new Date('2026-12-18T23:30:00.000Z'))), '2026-12-19T00:00:00.000Z');
  assert.equal(iso(nextCronOccurrence('0 0 1 * *', new Date('2026-01-31T12:00:00.000Z'))), '2026-02-01T00:00:00.000Z');
  assert.equal(iso(nextCronOccurrence('30 6 * * *', new Date('2026-12-18T06:30:01.000Z'))), '2026-12-19T06:30:00.000Z');
  assert.equal(iso(nextCronOccurrence('0 0 1 1 *', new Date('2026-01-01T00:00:00.000Z'))), '2027-01-01T00:00:00.000Z');

  // 2026-12-18 is a Friday; the next weekday run is Monday 09:00 UTC.
  assert.equal(iso(nextCronOccurrence('0 9 * * MON-FRI', new Date('2026-12-18T10:00:00.000Z'))), '2026-12-21T09:00:00.000Z');
  // 07:30 in New York is 12:30 UTC in December; cron is evaluated in UTC.
  assert.equal(iso(nextCronOccurrence('30 12 * * *', new Date('2026-12-18T12:00:00.000Z'))), '2026-12-18T12:30:00.000Z');

  // Day-of-month and day-of-week both restricted: either matches (standard cron OR).
  // 2026-01-01 is a Thursday, so Friday the 2nd matches before the 13th.
  assert.equal(iso(nextCronOccurrence('0 0 13 * 5', new Date('2026-01-01T00:00:00.000Z'))), '2026-01-02T00:00:00.000Z');
  // Steps with a single start value run from that value to the end of the field.
  assert.equal(iso(nextCronOccurrence('5/20 * * * *', new Date('2026-12-18T10:06:00.000Z'))), '2026-12-18T10:25:00.000Z');
  assert.equal(iso(nextCronOccurrence('0 0 * JAN SUN', new Date('2026-01-03T00:00:00.000Z'))), '2026-01-04T00:00:00.000Z');

  // Leap day beyond the 366-day search horizon is reported as no near occurrence.
  assert.equal(nextCronOccurrence('0 0 29 2 *', new Date('2026-03-01T00:00:00.000Z')), null);
  assert.equal(nextCronOccurrence('0 0 30 2 *', new Date('2026-01-01T00:00:00.000Z')), null);
  assert.equal(nextCronOccurrence('not cron', new Date('2026-01-01T00:00:00.000Z')), null);
  assert.equal(nextCronOccurrence('* * * * *', new Date('not a date')), null);

  const data = baseData();
  assert.equal(cronForRule(data.rules[0]), '0 6 * * *');
  assert.equal(cronForRule({ trigger: 'schedule', schedule: '  0   6 * * *  ' }), '0 6 * * *');
  assert.equal(cronForRule({ trigger: 'schedule' }), null);
  assert.equal(cronForRule({ trigger: 'schedule', schedule: 'bad' }), null);
  assert.equal(cronForRule({ trigger: 'push', schedule: '0 6 * * *' }), null);
});

test('latestDueCronOccurrence and scheduleDueForRule handle UTC boundaries and bounded catch-up', () => {
  const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

  // Minute and hour boundaries (<= now, unlike nextCronOccurrence which is strictly after).
  assert.equal(iso(latestDueCronOccurrence('*/15 * * * *', new Date('2026-12-18T10:07:30.000Z'))), '2026-12-18T10:00:00.000Z');
  assert.equal(iso(latestDueCronOccurrence('*/15 * * * *', new Date('2026-12-18T10:15:00.000Z'))), '2026-12-18T10:15:00.000Z');
  assert.equal(iso(latestDueCronOccurrence('7 6 * * *', new Date('2026-12-18T06:07:00.000Z'))), '2026-12-18T06:07:00.000Z');
  assert.equal(iso(latestDueCronOccurrence('7 6 * * *', new Date('2026-12-18T06:06:59.000Z'))), '2026-12-17T06:07:00.000Z');
  assert.equal(iso(latestDueCronOccurrence('59 23 * * *', new Date('2026-12-18T00:15:00.000Z'))), '2026-12-17T23:59:00.000Z');
  assert.equal(iso(latestDueCronOccurrence('5/20 * * * *', new Date('2026-12-18T10:06:00.000Z'))), '2026-12-18T10:05:00.000Z');

  // Day, month, year and leap transitions.
  assert.equal(iso(latestDueCronOccurrence('0 0 * * *', new Date('2024-03-01T00:30:00.000Z'))), '2024-03-01T00:00:00.000Z');
  assert.equal(iso(latestDueCronOccurrence('0 0 1 * *', new Date('2026-01-01T12:00:00.000Z'))), '2026-01-01T00:00:00.000Z');
  assert.equal(iso(latestDueCronOccurrence('0 0 1 1 *', new Date('2026-01-01T00:00:00.000Z'))), '2026-01-01T00:00:00.000Z');
  assert.equal(
    iso(latestDueCronOccurrence('15 10 31 12 *', new Date('2026-01-01T00:00:00.000Z'), 10 * 86400000)),
    '2025-12-31T10:15:00.000Z'
  );
  assert.equal(iso(latestDueCronOccurrence('0 0 29 2 *', new Date('2024-02-29T12:00:00.000Z'))), '2024-02-29T00:00:00.000Z');
  assert.equal(latestDueCronOccurrence('0 0 29 2 *', new Date('2024-03-01T00:30:00.000Z')), null, '24h30m old is outside the 24h window');
  assert.equal(
    iso(latestDueCronOccurrence('0 0 29 2 *', new Date('2024-03-01T00:30:00.000Z'), 48 * 3600000)),
    '2024-02-29T00:00:00.000Z'
  );
  assert.equal(latestDueCronOccurrence('0 0 29 2 *', new Date('2026-03-01T00:00:00.000Z'), 400 * 86400000), null, 'beyond the 366-day horizon');
  assert.equal(latestCronOccurrence('* * * * *', new Date('2026-12-18T10:07:30.000Z'))?.toISOString(), '2026-12-18T10:07:00.000Z');
  assert.equal(iso(latestCronOccurrence('0 0 13 * 5', new Date('2026-01-02T12:00:00.000Z'))), '2026-01-02T00:00:00.000Z', 'day-of-month OR day-of-week');
  assert.equal(latestDueCronOccurrence('0 6 * * *', new Date('2026-12-18T08:00:00.000Z'), 3600000), null);
  assert.equal(latestDueCronOccurrence('bad cron', new Date('2026-12-18T08:00:00.000Z')), null);
  assert.equal(latestDueCronOccurrence('* * * * *', new Date('not a date')), null);
  assert.equal(latestCronOccurrence('bad cron', new Date('2026-12-18T08:00:00.000Z')), null);

  assert.equal(scheduledOccurrenceId('2026-12-18T06:00:00.000Z'), '2026-12-18T06:00:00.000Z');
  assert.equal(scheduledOccurrenceId(new Date('2026-12-18T08:00:00+02:00')), '2026-12-18T06:00:00.000Z');
  expectThrow(() => scheduledOccurrenceId('not-a-date'), /valid occurrence/);

  const sched = makeRule('r_sched_due', { trigger: 'schedule', schedule: '0 6 * * *' }, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(scheduleDueForRule(sched, '2026-01-02T06:14:00.000Z'), { due: true, occurrence: '2026-01-02T06:00:00.000Z' });
  assert.deepEqual(scheduleDueForRule(sched, '2026-01-02T23:00:00.000Z'), { due: true, occurrence: '2026-01-02T06:00:00.000Z' });

  const createdAfter = makeRule('r_after', { trigger: 'schedule', schedule: '0 6 * * *' }, '2026-01-02T06:30:00.000Z');
  const beforeCreation = scheduleDueForRule(createdAfter, '2026-01-02T08:00:00.000Z');
  assert.equal(beforeCreation.due, false);
  assert.match(beforeCreation.reason ?? '', /before rule createdAt/);
  assert.deepEqual(scheduleDueForRule(createdAfter, '2026-01-03T06:00:00.000Z'), { due: true, occurrence: '2026-01-03T06:00:00.000Z' });

  const stale = scheduleDueForRule(sched, '2026-01-04T08:00:00.000Z', { catchUpWindowMs: 3600000 });
  assert.equal(stale.due, false);
  assert.match(stale.reason ?? '', /outside the 1h catch-up window/);
  assert.match(scheduleDueForRule({ trigger: 'push', createdAt: NOW } as never, NOW).reason ?? '', /not "schedule"/);
  assert.match(scheduleDueForRule({ ...sched, schedule: 'bad' }, NOW).reason ?? '', /invalid or missing cron/);
  assert.match(scheduleDueForRule({ ...sched, createdAt: 'nope' }, NOW).reason ?? '', /createdAt is missing or invalid/);
});

/* ------------------------------------------------------------- validation */

test('trigger/action constants and webhook URL policy', () => {
  assert.deepEqual(AUTOMATION_TRIGGERS.map(([value]) => value), ['schedule', 'push', 'pull_request', 'workflow_run', 'manual']);
  for (const [, label] of AUTOMATION_TRIGGERS) assert.ok(label.length > 2);
  assert.deepEqual(AUTOMATION_ACTIONS.map(([value]) => value), [
    'health-check',
    'report',
    'scheduled-reminder',
    'notify-webhook',
    'release-notes',
    'health-commit',
  ]);
  for (const [, label] of AUTOMATION_ACTIONS) assert.ok(label.length > 2);
  assert.deepEqual(AUTOMATION_SEVERITIES.map(([value]) => value), ['error', 'warning', 'recommendation']);
  assert.deepEqual(AUTOMATION_CHECKS.map(([value]) => value), ['all', 'broken-links', 'missing-description', 'failed-build']);

  for (const good of [
    'https://hooks.example.com/docs',
    'https://hooks.example.com:8443/a/b?page=2&design=docs',
    'https://example.com',
  ]) {
    assert.equal(validateWebhookUrl(good), null, good);
  }
  for (const [bad, pattern] of [
    ['', /required/],
    ['   ', /required/],
    ['http://hooks.example.com/docs', /https/],
    ['ftp://example.com/x', /https/],
    ['javascript:alert(1)', /https/],
    ['/relative/path', /valid absolute URL/],
    ['https://user:pass@hooks.example.com/x', /embedded credentials/],
    ['https://user@hooks.example.com/x', /embedded credentials/],
    ['https://hooks.example.com/x?token=abc', /query string/],
    ['https://hooks.example.com/x?api_key=abc', /query string/],
    ['https://hooks.example.com/x?access-token=abc', /query string/],
    ['https://hooks.example.com/x?sig=abc', /query string/],
    ['https://hooks.example.com/x?auth=abc', /query string/],
    ['https://hooks.example.com/pa th', /whitespace/],
    ['https://hooks.example.com/\u0000', /whitespace or control/],
    ['https://' + 'a'.repeat(2100) + '.example.com/', /too long/],
  ] as Array<[string, RegExp]>) {
    const problem = validateWebhookUrl(bad);
    assert.equal(typeof problem, 'string', bad);
    assert.match(problem ?? '', pattern, bad);
  }
});

test('validateAutomationRule reports every category of invalid rule and accepts minimal valid ones', () => {
  const rule = baseData().rules[0];
  assert.deepEqual(validateAutomationRule(rule), []);
  assert.deepEqual(validateAutomationRule('nope'), ['Automation rule must be an object.']);

  const minimal = {
    id: 'rule_min',
    name: 'Minimal',
    enabled: true,
    trigger: 'push',
    action: 'report',
    createdAt: NOW,
    updatedAt: NOW,
  };
  assert.deepEqual(validateAutomationRule(minimal), []);

  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...rule, id: 'bad id' }, /Rule id/],
    [{ ...rule, id: '' }, /Rule id/],
    [{ ...rule, name: '   ' }, /name is required/],
    [{ ...rule, name: 'x'.repeat(121) }, /120/],
    [{ ...rule, name: 'Bad\u0007name' }, /control characters/],
    [{ ...rule, description: 42 }, /description must be text/],
    [{ ...rule, description: 'x'.repeat(501) }, /500/],
    [{ ...rule, description: 'bad\u0000' }, /control characters/],
    [{ ...rule, enabled: 'yes' }, /enabled must be true or false/],
    [{ ...rule, trigger: 'cron' }, /Trigger must be one of/],
    [{ ...rule, schedule: undefined }, /requires a cron expression/],
    [{ ...rule, schedule: '61 * * * *' }, /^Schedule: minute/],
    [{ ...rule, trigger: 'push' }, /only valid when the trigger is "schedule"/],
    [{ ...rule, conditions: 'all' }, /conditions must be an object/],
    [{ ...rule, conditions: { checks: 'broken-links' } }, /checks must be an array/],
    [{ ...rule, conditions: { checks: ['seo'] } }, /Unknown check/],
    [{ ...rule, conditions: { checks: [5] } }, /Unknown check/],
    [{ ...rule, conditions: { checks: Array.from({ length: 11 }, () => 'all') } }, /at most 10/],
    [{ ...rule, conditions: { minSeverity: 'critical' } }, /minSeverity/],
    [{ ...rule, conditions: { pathPrefix: '' } }, /pathPrefix must not be empty/],
    [{ ...rule, conditions: { pathPrefix: '/src/content' } }, /no leading slash/],
    [{ ...rule, conditions: { pathPrefix: 'src\\content' } }, /forward slashes/],
    [{ ...rule, conditions: { pathPrefix: 'src/../secret' } }, /"\." or "\.\."/],
    [{ ...rule, conditions: { pathPrefix: 'src/has space' } }, /whitespace/],
    [{ ...rule, conditions: { pathPrefix: 'x'.repeat(201) } }, /200/],
    [{ ...rule, conditions: { pathPrefix: 5 } }, /pathPrefix must be text/],
    [{ ...rule, conditions: { branch: 'bad branch' } }, /branch/],
    [{ ...rule, conditions: { branch: 'a..b' } }, /branch/],
    [{ ...rule, conditions: { branch: '' } }, /branch must not be empty/],
    [{ ...rule, conditions: { branch: 7 } }, /branch must be text/],
    [{ ...rule, conditions: { event: 'has space' } }, /event/],
    [{ ...rule, conditions: { event: '' } }, /event must not be empty/],
    [{ ...rule, conditions: { event: 7 } }, /event must be text/],
    [{ ...rule, action: 'deploy' }, /Action must be one of/],
    [{ ...rule, config: 'nope' }, /config must be an object/],
    [{ ...rule, config: { url: WEBHOOK_URL, count: 3 } }, /config.count must be text/],
    [{ ...rule, config: { url: WEBHOOK_URL, ['bad key']: 'x' } }, /config key/],
    [{ ...rule, config: { url: WEBHOOK_URL, token: 'abc' } }, /looks like a credential/],
    [{ ...rule, config: { url: WEBHOOK_URL, apiKey: 'abc' } }, /looks like a credential/],
    [{ ...rule, config: { url: WEBHOOK_URL, webhookSecret: 'abc' } }, /looks like a credential/],
    [{ ...rule, config: { url: WEBHOOK_URL, password: 'abc' } }, /looks like a credential/],
    [{ ...rule, config: { url: WEBHOOK_URL, monkey: 'abc' } }, /looks like a credential/],
    [{ ...rule, config: { url: WEBHOOK_URL, secretRef: 'lowercase-name' } }, /secretRef/],
    [{ ...rule, config: { url: WEBHOOK_URL, secretRef: 'A' } }, /secretRef/],
    [{ ...rule, config: { url: WEBHOOK_URL, secretRef: 'GITHUB_TOKEN' } }, /CMS_WEBHOOK_SECRET/],
    [{ ...rule, config: { url: WEBHOOK_URL, secretRef: 'E2E_WEBHOOK_SECRET' } }, /CMS_WEBHOOK_SECRET/],
    [{ ...rule, config: { url: WEBHOOK_URL, secretRef: 'CMS_WEBHOOK_SECRET_' } }, /CMS_WEBHOOK_SECRET/],
    [{ ...rule, config: { url: WEBHOOK_URL, secretRef: 'CMS_WEBHOOK_SECRET__ALT' } }, /CMS_WEBHOOK_SECRET/],
    [{ ...rule, config: { url: WEBHOOK_URL, secretRef: 'CMS_WEBHOOK_SECRET_' + 'A'.repeat(50) } }, /secretRef/],
    [{ ...rule, config: { url: WEBHOOK_URL, message: 'x'.repeat(2049) } }, /2048/],
    [{ ...rule, config: { url: WEBHOOK_URL, message: 'bad\u0000' } }, /control characters/],
    [{ ...rule, config: { secretRef: 'CMS_WEBHOOK_SECRET' } }, /require config.url/],
    [{ ...rule, config: { url: 'http://hooks.example.com/docs' } }, /https/],
    [{ ...rule, config: { url: 'https://hooks.example.com/docs?token=abc' } }, /query string/],
    [{ ...rule, action: 'report', config: { endpoint: 'http://insecure.example.com' } }, /config.endpoint.*https/],
    [{ ...rule, createdAt: 'today' }, /createdAt/],
    [{ ...rule, updatedAt: 'yesterday' }, /updatedAt/],
    [{ ...rule, createdBy: 'bad login' }, /createdBy/],
    [{ ...rule, createdBy: 7 }, /createdBy/],
    [{ ...rule, lastRunAt: 'recently' }, /lastRunAt/],
  ];
  for (const [candidate, pattern] of cases) {
    const errors = validateAutomationRule(candidate);
    assert.ok(errors.length > 0, 'expected errors for ' + JSON.stringify(Object.keys(candidate)));
    assert.match(errors.join(' '), pattern);
  }

  // More than 20 config keys is rejected.
  const manyConfig: Record<string, string> = { url: WEBHOOK_URL };
  for (let i = 0; i < 20; i += 1) manyConfig['field' + i] = 'value';
  assert.match(validateAutomationRule({ ...rule, config: manyConfig }).join(' '), /20 keys or fewer/);

  // Valid variants.
  assert.deepEqual(
    validateAutomationRule({ ...rule, conditions: { checks: ['BROKEN-LINKS'], minSeverity: 'error' }, description: 'Line one\nLine two' }),
    []
  );
  assert.deepEqual(validateAutomationRule({ ...rule, config: { url: WEBHOOK_URL, secretRef: 'CMS_WEBHOOK_SECRET', message: 'ok' } }), []);
  assert.deepEqual(validateAutomationRule({ ...rule, config: { url: WEBHOOK_URL, secretRef: 'CMS_WEBHOOK_SECRET_ALT' } }), []);
  assert.deepEqual(validateAutomationRule({ ...rule, lastRunAt: null }), []);
});

test('validateAutomationData normalizes valid rules and rejects corrupt files', () => {
  assert.deepEqual(validateAutomationData(AUTOMATION_FALLBACK), AUTOMATION_FALLBACK);
  const roundTrip = validateAutomationData(JSON.parse(JSON.stringify(baseData())));
  assert.deepEqual(roundTrip, baseData());

  expectThrow(() => validateAutomationData(null), /JSON object/);
  expectThrow(() => validateAutomationData([]), /JSON object/);
  expectThrow(() => validateAutomationData({ version: 2, rules: [] }), /unsupported version/);
  expectThrow(() => validateAutomationData({ version: 1, rules: {} }), /rules array/);

  const normalized = validateAutomationData({
    version: 1,
    rules: [
      {
        id: 'rule_raw',
        name: '  Spaced   name  ',
        enabled: true,
        trigger: 'schedule',
        schedule: '  0   6 * * * ',
        conditions: { checks: ['BROKEN-LINKS', 'broken-links', ' all '], pathPrefix: ' ./src/content/docs/ ' },
        action: 'notify-webhook',
        config: { url: '  ' + WEBHOOK_URL + '  ', secretRef: ' CMS_WEBHOOK_SECRET ', message: 'keep me' },
        createdAt: '2026-12-18T08:00:00+00:00',
        updatedAt: '2026-12-18T09:00:00+00:00',
        lastRunAt: null,
        extra: 'ignored',
      },
    ],
  });
  assert.equal(normalized.rules.length, 1);
  const rule = normalized.rules[0];
  assert.equal(rule.name, 'Spaced name');
  assert.equal(rule.description, '');
  assert.equal(rule.schedule, '0 6 * * *');
  assert.deepEqual(rule.conditions, { checks: ['broken-links', 'all'], pathPrefix: 'src/content/docs/' });
  assert.deepEqual(rule.config, { url: WEBHOOK_URL, secretRef: 'CMS_WEBHOOK_SECRET', message: 'keep me' });
  assert.equal(rule.createdAt, NOW);
  assert.equal(rule.updatedAt, LATER);
  assert.equal(rule.lastRunAt, null);
  assert.equal('extra' in rule, false);
  assert.equal('createdBy' in rule, false);
  assert.deepEqual(validateAutomationRule(rule), []);
  assert.deepEqual(validateAutomationData(JSON.parse(JSON.stringify(normalized))), normalized);

  const invalid = { ...baseData().rules[0], name: '' };
  expectThrow(() => validateAutomationData({ version: 1, rules: [invalid] }), /rule #1 is invalid.*name is required/);
  expectThrow(() => validateAutomationData({ version: 1, rules: [baseData().rules[0], baseData().rules[0]] }), /duplicate rule id/);

  // validateAutomationRules accepts either a bare array or an envelope.
  assert.deepEqual(validateAutomationRules(baseData().rules), baseData().rules);
  assert.deepEqual(validateAutomationRules(baseData()), baseData().rules);
  assert.deepEqual(validateAutomationRules([]), []);
  expectThrow(() => validateAutomationRules('nope'), /must be an array/);
  expectThrow(() => validateAutomationRules([invalid]), /rule #1 is invalid/);
});

/* -------------------------------------------------------------------- CRUD */

test('createAutomationRule, removeAutomationRule and duplicateAutomationRule are immutable', () => {
  const data = baseData();
  assert.deepEqual(AUTOMATION_FALLBACK.rules, [], 'fallback is never mutated');
  assert.equal(data.rules.length, 1);
  const rule = data.rules[0];
  assert.equal(rule.id, 'rule_1');
  assert.equal(rule.name, 'Daily health');
  assert.equal(rule.description, 'Checks links');
  assert.equal(rule.enabled, true);
  assert.equal(rule.trigger, 'schedule');
  assert.equal(rule.schedule, '0 6 * * *');
  assert.deepEqual(rule.conditions, { checks: ['broken-links'], minSeverity: 'warning', pathPrefix: 'src/content/docs/' });
  assert.equal(rule.action, 'notify-webhook');
  assert.deepEqual(rule.config, { url: WEBHOOK_URL, secretRef: 'CMS_WEBHOOK_SECRET' });
  assert.equal(rule.createdAt, NOW);
  assert.equal(rule.updatedAt, NOW);
  assert.equal(rule.createdBy, 'alice');
  assert.equal('lastRunAt' in rule, false);

  const generated = createAutomationRule(data, { name: 'Auto 1', trigger: 'manual', action: 'health-check' }, NOW);
  const generated2 = createAutomationRule(generated, { name: 'Auto 2', trigger: 'manual', action: 'health-check' }, NOW);
  assert.match(generated.rules[1].id, /^rule_/);
  assert.notEqual(generated2.rules[2].id, generated2.rules[1].id);
  assert.equal(generated.rules[1].enabled, true);
  assert.equal(generated.rules[1].description, '');
  assert.deepEqual(generated.rules[1].conditions, {});
  assert.deepEqual(generated.rules[1].config, {});

  expectThrow(() => createAutomationRule(data, { id: 'rule_1', name: 'Dup', trigger: 'manual', action: 'report' }, NOW), /already exists/);
  expectThrow(() => createAutomationRule(data, { name: '', trigger: 'push', action: 'report' }, NOW), /name is required/);
  expectThrow(
    () => createAutomationRule(data, { name: 'Bad hook', trigger: 'push', action: 'notify-webhook', config: { url: 'http://insecure.example.com' } }, NOW),
    /https/
  );
  expectThrow(() => createAutomationRule(data, { name: 'Bad', trigger: 'schedule', action: 'report' }, NOW), /requires a cron expression/);

  assert.equal(removeAutomationRule(data, 'rule_1').rules.length, 0);
  assert.equal(removeAutomationRule(data, 'missing'), data);
  assert.equal(removeAutomationRule(data, ''), data);
  assert.equal(data.rules.length, 1);

  const duplicated = duplicateAutomationRule(data, 'rule_1', LATER);
  assert.equal(data.rules.length, 1, 'source data untouched');
  assert.equal(duplicated.rules.length, 2);
  const copy = duplicated.rules[1];
  assert.notEqual(copy.id, rule.id);
  assert.match(copy.id, /^rule_/);
  assert.equal(copy.name, 'Daily health (copy)');
  assert.equal(copy.enabled, false, 'copies start disabled');
  assert.equal(copy.createdAt, LATER);
  assert.equal(copy.updatedAt, LATER);
  assert.equal('lastRunAt' in copy, false);
  assert.equal('createdBy' in copy, false);
  assert.deepEqual(copy.conditions, rule.conditions);
  assert.deepEqual(copy.config, rule.config);
  assert.notEqual(copy.conditions, rule.conditions);
  assert.notEqual(copy.conditions.checks, rule.conditions.checks);
  assert.notEqual(copy.config, rule.config);
  copy.config.url = 'https://changed.example.com/hook';
  copy.conditions.checks?.push('all');
  assert.equal(data.rules[0].config.url, WEBHOOK_URL);
  assert.deepEqual(data.rules[0].conditions.checks, ['broken-links']);
  assert.deepEqual(validateAutomationRule(copy), []);

  const longName = createAutomationRule(AUTOMATION_FALLBACK, { id: 'rule_long', name: 'n'.repeat(120), trigger: 'manual', action: 'report' }, NOW);
  const longCopy = duplicateAutomationRule(longName, 'rule_long', LATER);
  assert.ok(longCopy.rules[1].name.length <= 120);
  assert.ok(longCopy.rules[1].name.endsWith(' (copy)'));
  assert.deepEqual(validateAutomationRule(longCopy.rules[1]), []);

  expectThrow(() => duplicateAutomationRule(data, 'missing', LATER), /not found/);
});

test('upsertAutomationRule updates in place, preserves createdAt and handles trigger changes', () => {
  const data = baseData();
  const original = data.rules[0];

  const renamed = upsertAutomationRule(data, { ...original, name: 'Renamed', enabled: false }, LATER);
  assert.equal(data.rules[0].name, 'Daily health', 'input data untouched');
  assert.equal(renamed.rules.length, 1);
  assert.equal(renamed.rules[0].id, 'rule_1');
  assert.equal(renamed.rules[0].name, 'Renamed');
  assert.equal(renamed.rules[0].enabled, false);
  assert.equal(renamed.rules[0].createdAt, NOW, 'createdAt is preserved');
  assert.equal(renamed.rules[0].updatedAt, LATER);
  assert.equal(renamed.rules[0].createdBy, 'alice');
  assert.equal(renamed.rules[0].schedule, '0 6 * * *');

  // Omitting schedule on a schedule rule keeps the stored cron.
  const keptSchedule = upsertAutomationRule(
    data,
    { id: 'rule_1', name: 'Kept cron', trigger: 'schedule', action: 'report' },
    LATER
  );
  assert.equal(keptSchedule.rules[0].schedule, '0 6 * * *');
  assert.equal(keptSchedule.rules[0].config.url, WEBHOOK_URL, 'omitted config keeps the stored config');

  // Switching away from schedule drops the stored cron instead of failing validation.
  const switched = upsertAutomationRule(
    data,
    { id: 'rule_1', name: 'Now on push', trigger: 'push', action: 'report' },
    LATER
  );
  assert.equal(switched.rules[0].trigger, 'push');
  assert.equal('schedule' in switched.rules[0], false);
  assert.equal(switched.rules[0].conditions.checks?.[0], 'broken-links');

  // Upserting an unknown id appends a new rule.
  const added = upsertAutomationRule(data, { id: 'rule_new', name: 'New rule', trigger: 'pull_request', action: 'health-check' }, LATER);
  assert.equal(added.rules.length, 2);
  assert.equal(added.rules[1].id, 'rule_new');
  assert.equal(added.rules[1].createdAt, LATER);
  assert.equal(added.rules[1].enabled, true);

  // lastRunAt survives an update.
  const withRun = validateAutomationData({ version: 1, rules: [{ ...original, lastRunAt: LATER }] });
  const afterRun = upsertAutomationRule(withRun, { ...withRun.rules[0], name: 'After run' }, '2026-12-18T10:00:00.000Z');
  assert.equal(afterRun.rules[0].lastRunAt, LATER);

  expectThrow(() => upsertAutomationRule(data, { ...original, id: '   ' }, LATER), /ID is required/);
  expectThrow(() => upsertAutomationRule(data, { ...original, name: '' }, LATER), /name is required/);
  expectThrow(() => upsertAutomationRule(data, { ...original, id: 'bad id', trigger: 'manual', action: 'report' }, LATER), /Rule id/);
});

/* -------------------------------------------------------------- evaluation */

test('evaluateRule handles disabled rules, trigger matching and manual dispatch', () => {
  const pushRule = makeRule('r_push', { conditions: {} });
  const scheduleRule = makeRule('r_sched', { trigger: 'schedule', schedule: '0 6 * * *', conditions: {} });
  const manualRule = makeRule('r_manual', { trigger: 'manual', conditions: {} });
  const pushContext: AutomationContext = { trigger: 'push', branch: 'main' };

  const disabled = evaluateRule({ ...pushRule, enabled: false }, pushContext);
  assert.equal(disabled.matched, false);
  assert.match(disabled.reason, /disabled/);

  const mismatch = evaluateRule(scheduleRule, pushContext);
  assert.equal(mismatch.matched, false);
  assert.match(mismatch.reason, /Trigger "push" does not match rule trigger "schedule"/);

  const manualRuleOnPush = evaluateRule(manualRule, pushContext);
  assert.equal(manualRuleOnPush.matched, false);
  assert.match(manualRuleOnPush.reason, /Trigger "push" does not match rule trigger "manual"/);

  assert.equal(evaluateRule(pushRule, pushContext).matched, true);
  assert.equal(evaluateRule(manualRule, { trigger: 'manual' }).matched, true);

  // Manual dispatch runs a selected rule regardless of its configured trigger.
  const manualSchedule = evaluateRule(scheduleRule, { trigger: 'manual' });
  assert.equal(manualSchedule.matched, true);
  assert.match(manualSchedule.reason, /manual dispatch/i);
  const manualPush = evaluateRule(pushRule, { trigger: 'manual' });
  assert.equal(manualPush.matched, true);
  assert.match(manualPush.reason, /manual dispatch/i);

  const scheduleMatch = evaluateRule(scheduleRule, { trigger: 'schedule' });
  assert.equal(scheduleMatch.matched, true);
  assert.equal(scheduleMatch.reason, 'All rule conditions matched.');
});

test('evaluateRule compares branch and event case-insensitively and filters issues', () => {
  const branchRule = makeRule('r_branch', { conditions: { branch: 'main' } });
  assert.equal(evaluateRule(branchRule, { trigger: 'push', branch: 'main' }).matched, true);
  assert.equal(evaluateRule(branchRule, { trigger: 'push', branch: ' main ' }).matched, true);
  assert.equal(evaluateRule(branchRule, { trigger: 'push', branch: 'dev' }).matched, false);
  assert.match(evaluateRule(branchRule, { trigger: 'push', branch: 'dev' }).reason, /Branch "dev" does not match/);
  assert.equal(evaluateRule(branchRule, { trigger: 'push' }).matched, false);
  assert.match(evaluateRule(branchRule, { trigger: 'push' }).reason, /no branch was provided/);

  const eventRule = makeRule('r_event', { trigger: 'workflow_run', conditions: { event: 'failure' } });
  assert.equal(evaluateRule(eventRule, { trigger: 'workflow_run', event: 'FAILURE' }).matched, true);
  assert.equal(evaluateRule(eventRule, { trigger: 'workflow_run', event: 'success' }).matched, false);
  assert.match(evaluateRule(eventRule, { trigger: 'workflow_run', event: 'success' }).reason, /Event "success" does not match/);
  assert.equal(evaluateRule(eventRule, { trigger: 'workflow_run' }).matched, false);
  assert.match(evaluateRule(eventRule, { trigger: 'workflow_run' }).reason, /no event was provided/);

  const brokenRule = makeRule('r_links', { conditions: { checks: ['broken-links'] } });
  const issues = [
    { severity: 'warning' as const, code: 'missing-description', path: 'src/content/docs/a.mdx' },
    { severity: 'warning' as const, code: 'broken-links', path: 'src/content/docs/b.mdx' },
  ];
  assert.equal(evaluateRule(brokenRule, { trigger: 'push', issues }).matched, true);
  assert.equal(evaluateRule(brokenRule, { trigger: 'push' }).matched, false);
  assert.match(evaluateRule(brokenRule, { trigger: 'push' }).reason, /no issues were reported/);
  const noMatch = evaluateRule(brokenRule, { trigger: 'push', issues: [issues[0]] });
  assert.equal(noMatch.matched, false);
  assert.match(noMatch.reason, /No reported issues matched.*checks: broken-links/);

  const anyError = makeRule('r_err', { conditions: { checks: ['all'], minSeverity: 'error' } });
  assert.equal(evaluateRule(anyError, { trigger: 'push', issues }).matched, false);
  const withError = evaluateRule(anyError, {
    trigger: 'push',
    issues: [...issues, { severity: 'error', code: 'failed-build', message: 'boom' }],
  });
  assert.equal(withError.matched, true);
  assert.match(withError.reason, /1 matching issue;/);

  const prefixed = makeRule('r_prefix', { conditions: { checks: ['broken-links', 'failed-build'], minSeverity: 'warning', pathPrefix: 'src/content/docs/guides' } });
  assert.equal(evaluateRule(prefixed, { trigger: 'push', issues }).matched, false, 'issue path is outside the prefix');
  const inPrefix = evaluateRule(prefixed, {
    trigger: 'push',
    issues: [
      ...issues,
      { severity: 'error', code: 'failed-build', path: 'src/content/docs/guides/a.mdx' },
      { severity: 'warning', code: 'broken-links', path: './src/content/docs/guides/b.mdx' },
    ],
  });
  assert.equal(inPrefix.matched, true);
  assert.match(inPrefix.reason, /2 matching issues;/);
  assert.equal(evaluateRule({ ...prefixed, conditions: { pathPrefix: 'src/content/docs/guides' } }, { trigger: 'push', issues }).matched, false, 'pathPrefix alone requires a matching issue path');
  assert.equal(
    evaluateRule({ ...prefixed, conditions: { pathPrefix: 'src/content/docs/guides' } }, { trigger: 'push', issues: [{ severity: 'recommendation', code: 'anything', path: 'src/content/docs/guides/x.mdx' }] }).matched,
    true
  );

  // Issue filters are active only when at least one of checks / minSeverity / pathPrefix is set.
  const unfiltered = makeRule('r_plain', { conditions: { checks: [] } });
  assert.equal(evaluateRule(unfiltered, { trigger: 'push', issues: [issues[0]] }).matched, true);
  assert.equal(evaluateRule(unfiltered, { trigger: 'push' }).matched, true);

  // Manual dispatch still honours conditions.
  assert.equal(evaluateRule(brokenRule, { trigger: 'manual' }).matched, false);
  assert.equal(evaluateRule(brokenRule, { trigger: 'manual', issues }).matched, true);

  // Evaluation is pure.
  const ruleSnapshot = JSON.parse(JSON.stringify(brokenRule));
  const contextSnapshot = JSON.parse(JSON.stringify({ trigger: 'push', issues }));
  evaluateRule(brokenRule, { trigger: 'push', issues });
  assert.deepEqual(brokenRule, ruleSnapshot);
  assert.deepEqual({ trigger: 'push', issues }, contextSnapshot);
});

/* ------------------------------------------------------------- run history */

function sampleRun(overrides: Partial<AutomationRun> = {}): AutomationRun {
  return {
    id: 'run_1',
    ruleId: 'rule_1',
    ruleName: 'Daily health',
    action: 'report',
    trigger: 'schedule',
    status: 'success',
    summary: 'Report ready',
    at: NOW,
    ...overrides,
  };
}

test('createAutomationRun sanitizes execution output and validates its inputs', () => {
  const rule = baseData().rules[0];
  const execution: AutomationRunExecution = {
    status: 'success',
    summary: '  Report\u0000 ready  ',
    details: 'Line 1\r\nLine 2\u0007\r\n',
    startedAt: NOW,
    durationMs: 12.6,
  };
  const run = createAutomationRun(rule, { trigger: 'schedule' }, execution, LATER, 'run_1');
  assert.deepEqual(run, {
    id: 'run_1',
    ruleId: 'rule_1',
    ruleName: 'Daily health',
    action: 'notify-webhook',
    trigger: 'schedule',
    status: 'success',
    summary: 'Report ready',
    details: 'Line 1\nLine 2',
    at: LATER,
    startedAt: NOW,
    durationMs: 13,
  });

  const generated = createAutomationRun(rule, { trigger: 'schedule' }, { status: 'failure', summary: 'x'.repeat(600) }, NOW);
  assert.match(generated.id, /^run_/);
  assert.equal(generated.summary.length, 500);
  assert.equal('details' in generated, false);
  assert.equal('startedAt' in generated, false);
  assert.equal('durationMs' in generated, false);
  const generated2 = createAutomationRun(rule, { trigger: 'schedule' }, { status: 'failure', summary: '' }, NOW);
  assert.notEqual(generated2.id, generated.id);

  const longDetails = createAutomationRun(rule, { trigger: 'schedule' }, { status: 'success', summary: 'ok', details: 'd'.repeat(5000), durationMs: -5 }, NOW);
  assert.equal(longDetails.details?.length, 4000);
  assert.equal('durationMs' in longDetails, false);

  expectThrow(() => createAutomationRun(rule, { trigger: 'schedule' }, { status: 'maybe' as never, summary: 'x' }, NOW), /status/);
  expectThrow(() => createAutomationRun({ ...rule, action: 'deploy' as never }, { trigger: 'schedule' }, { status: 'success', summary: 'x' }, NOW), /action/);
  expectThrow(() => createAutomationRun(rule, { trigger: 'cron' as never }, { status: 'success', summary: 'x' }, NOW), /trigger/);
  expectThrow(() => createAutomationRun(rule, { trigger: 'schedule' }, { status: 'success', summary: 5 as never }, NOW), /summary must be text/);
  expectThrow(() => createAutomationRun(rule, { trigger: 'schedule' }, { status: 'success', summary: 'x', details: 5 as never }, NOW), /details must be text/);
  expectThrow(() => createAutomationRun({ ...rule, id: '' }, { trigger: 'schedule' }, { status: 'success', summary: 'x' }, NOW), /rule id/);
  expectThrow(() => createAutomationRun(rule, { trigger: 'schedule' }, { status: 'success', summary: 'x' }, NOW, 'bad id'), /ID is invalid/);
  expectThrow(() => createAutomationRun(rule, { trigger: 'schedule' }, { status: 'success', summary: 'x' }, 'bad-date'), /valid date/);
});

test('validateAutomationRunsData and appendAutomationRun cap, sanitize and dedupe history', () => {
  assert.deepEqual(validateAutomationRunsData(AUTOMATION_RUNS_FALLBACK), AUTOMATION_RUNS_FALLBACK);
  expectThrow(() => validateAutomationRunsData(null), /JSON object/);
  expectThrow(() => validateAutomationRunsData({ version: 2, runs: [] }), /unsupported version/);
  expectThrow(() => validateAutomationRunsData({ version: 1, runs: 'nope' }), /runs array/);

  const good = sampleRun({ summary: '  a\u0000b  ' + 'x'.repeat(600), details: '  ', startedAt: NOW, durationMs: 7.4 });
  const data = validateAutomationRunsData({
    version: 1,
    runs: [
      good,
      { ...good, summary: 'duplicate id is dropped' },
      { ...good, id: 'run_bad_status', status: 'skipped' },
      { ...good, id: 'run_bad_action', action: 'deploy' },
      { ...good, id: 'run_bad_trigger', trigger: 'cron' },
      { ...good, id: 'run_bad_at', at: 'yesterday' },
      { ...good, id: 'run_missing_rule', ruleId: '' },
      { ...good, id: 'run_no_name', ruleName: '' },
      { ...good, id: 'bad id' },
      null,
      'text',
    ],
  });
  assert.equal(data.runs.length, 2);
  assert.equal(data.runs[0].id, 'run_1');
  assert.equal(data.runs[0].summary.length, 500);
  assert.equal(data.runs[0].durationMs, 7);
  assert.equal('details' in data.runs[0], false, 'empty details are omitted');
  assert.equal(data.runs[1].id, 'run_no_name');
  assert.equal(data.runs[1].ruleName, 'Untitled rule');
  assert.equal('details' in data.runs[1], false);

  const many = Array.from({ length: 150 }, (_, index) => sampleRun({ id: 'run_' + index }));
  const capped = validateAutomationRunsData({ version: 1, runs: many });
  assert.equal(capped.runs.length, MAX_AUTOMATION_RUNS);
  assert.equal(MAX_AUTOMATION_RUNS, 100);
  assert.equal(capped.runs[0].id, 'run_0', 'newest-first order keeps the first entries');

  const r1 = sampleRun({ id: 'run_1' });
  const r2 = sampleRun({ id: 'run_2', at: LATER });
  const r3 = sampleRun({ id: 'run_3', at: LATER });
  const one = appendAutomationRun(AUTOMATION_RUNS_FALLBACK, r1);
  assert.deepEqual(one.runs.map((run) => run.id), ['run_1']);
  assert.equal(AUTOMATION_RUNS_FALLBACK.runs.length, 0, 'fallback untouched');
  const two = appendAutomationRun(one, r2);
  assert.deepEqual(two.runs.map((run) => run.id), ['run_2', 'run_1']);
  assert.deepEqual(one.runs.map((run) => run.id), ['run_1'], 'input untouched');
  const cappedAppend = appendAutomationRun(two, r3, 2);
  assert.deepEqual(cappedAppend.runs.map((run) => run.id), ['run_3', 'run_2']);
  const deduped = appendAutomationRun(two, { ...r1, summary: 'updated' }, 10);
  assert.deepEqual(deduped.runs.map((run) => run.id), ['run_1', 'run_2']);
  assert.equal(deduped.runs[0].summary, 'updated');
  assert.equal(appendAutomationRun(two, r3, 0).runs.length, 1);

  expectThrow(() => appendAutomationRun(two, { ...r3, status: 'maybe' as never }), /invalid automation run/);
  expectThrow(() => appendAutomationRun({ version: 1, runs: null as never }, r3), /runs array/);
});

test('automation runs validate, sanitize and append optional scheduled occurrence ids', () => {
  const rule = baseData().rules[0];
  const run = createAutomationRun(
    rule,
    { trigger: 'schedule', occurrence: '2026-12-18T06:00:00.000Z' },
    { status: 'success', summary: 'ok' },
    LATER,
    'run_occ'
  );
  assert.equal(run.occurrence, '2026-12-18T06:00:00.000Z');
  const offset = createAutomationRun(
    rule,
    { trigger: 'schedule', occurrence: '2026-12-18T08:00:00+02:00' },
    { status: 'success', summary: 'ok' },
    LATER
  );
  assert.equal(offset.occurrence, '2026-12-18T06:00:00.000Z');
  expectThrow(
    () => createAutomationRun(rule, { trigger: 'schedule', occurrence: 'not-a-date' }, { status: 'success', summary: 'ok' }, LATER),
    /occurrence/
  );

  const validated = validateAutomationRunsData({
    version: 1,
    runs: [
      sampleRun({ id: 'run_occ_ok', occurrence: '2026-12-18T06:00:00.000Z' }),
      sampleRun({ id: 'run_occ_offset', occurrence: '2026-12-18T08:00:00+02:00' }),
      sampleRun({ id: 'run_occ_bad', occurrence: 'yesterday' }),
    ],
  });
  assert.equal(validated.runs[0].occurrence, '2026-12-18T06:00:00.000Z');
  assert.equal(validated.runs[1].occurrence, '2026-12-18T06:00:00.000Z');
  assert.equal('occurrence' in validated.runs[2], false, 'invalid optional occurrence is dropped');
  const appended = appendAutomationRun(
    AUTOMATION_RUNS_FALLBACK,
    sampleRun({ id: 'run_occ_append', occurrence: '2026-12-18T06:00:00.000Z' })
  );
  assert.equal(appended.runs[0].occurrence, '2026-12-18T06:00:00.000Z');

  const success = sampleRun({ id: 'run_s', ruleId: 'r1', status: 'success', occurrence: '2026-12-18T06:00:00.000Z' });
  const failure = sampleRun({ id: 'run_f', ruleId: 'r1', status: 'failure', occurrence: '2026-12-18T06:00:00.000Z' });
  assert.equal(hasSuccessfulOccurrence([success], 'r1', '2026-12-18T06:00:00.000Z'), true);
  assert.equal(hasSuccessfulOccurrence([failure], 'r1', '2026-12-18T06:00:00.000Z'), false);
  assert.equal(hasSuccessfulOccurrence([success], 'r2', '2026-12-18T06:00:00.000Z'), false);
  assert.equal(hasSuccessfulOccurrence([success], 'r1', '2026-12-19T06:00:00.000Z'), false);
  assert.equal(hasSuccessfulOccurrence([success], 'r1', 'bad'), false);
});

test('mergeAutomationRuns dedupes successful occurrences against fresh history under concurrency', () => {
  const first = sampleRun({ id: 'run_a', ruleId: 'r1', status: 'success', occurrence: '2026-12-18T06:00:00.000Z' });
  const duplicate = sampleRun({ id: 'run_b', ruleId: 'r1', status: 'success', occurrence: '2026-12-18T06:00:00.000Z' });
  const failedRetry = sampleRun({ id: 'run_c', ruleId: 'r1', status: 'failure', occurrence: '2026-12-18T06:00:00.000Z' });
  const other = sampleRun({ id: 'run_d', ruleId: 'r2', status: 'success', occurrence: '2026-12-18T06:00:00.000Z' });

  const mergeOne = mergeAutomationRuns(AUTOMATION_RUNS_FALLBACK, [first, other]);
  assert.deepEqual(mergeOne.added.map((run) => run.id), ['run_a', 'run_d']);
  assert.equal(mergeOne.skipped.length, 0);

  // A concurrent runner computed the same occurrence against stale history.
  const mergeTwo = mergeAutomationRuns(mergeOne.data, [duplicate, failedRetry]);
  assert.equal(mergeTwo.added.length, 0);
  assert.equal(mergeTwo.skipped.length, 2);
  assert.match(mergeTwo.skipped[0].reason, /already recorded as successful/);
  assert.equal(mergeTwo.data.runs.length, 2);

  // A failed run alone does not block appending a retry / later success for that occurrence.
  const retry = mergeAutomationRuns({ version: 1, runs: [failedRetry] }, [first]);
  assert.deepEqual(retry.added.map((run) => run.id), ['run_a']);
  assert.equal(retry.skipped.length, 0);
  assert.deepEqual(retry.data.runs.map((run) => run.id), ['run_a', 'run_c']);

  // Non-occurrence runs keep the existing id-based replace semantics.
  const plainOld = sampleRun({ id: 'run_plain', status: 'success' });
  const plainNew = sampleRun({ id: 'run_plain', status: 'success', summary: 'updated' });
  const mergedPlain = mergeAutomationRuns({ version: 1, runs: [plainOld] }, [plainNew]);
  assert.equal(mergedPlain.data.runs.length, 1);
  assert.equal(mergedPlain.data.runs[0].summary, 'updated');
  expectThrow(() => mergeAutomationRuns({ version: 1, runs: null as never }, []), /runs array/);
  expectThrow(() => mergeAutomationRuns(AUTOMATION_RUNS_FALLBACK, [{ ...first, status: 'maybe' as never }]), /invalid automation run/);
});

test('updateRulesLastRunAt advances lastRunAt only forward for matching rules', () => {
  const base = baseData().rules[0];
  const data = validateAutomationData({
    version: 1,
    rules: [{ ...base, lastRunAt: '2026-12-18T07:00:00.000Z' }, makeRule('r_other', { conditions: {} })],
  });
  const run = sampleRun({ id: 'run_l', ruleId: 'rule_1', at: '2026-12-18T09:00:00.000Z' });
  const updated = updateRulesLastRunAt(data, [run]);
  assert.equal(updated.rules[0].lastRunAt, '2026-12-18T09:00:00.000Z');
  assert.equal('lastRunAt' in updated.rules[1], false);
  assert.equal(data.rules[0].lastRunAt, '2026-12-18T07:00:00.000Z', 'input untouched');
  assert.equal(updateRulesLastRunAt(updated, [{ ...run, at: '2026-12-18T08:00:00.000Z' }]), updated, 'older runs do not move lastRunAt back');
  assert.equal(updateRulesLastRunAt(data, [{ ...run, at: 'bad' }]), data);
});

test('runAutomationRules executes matching rules sequentially, records failures and skips the rest', async () => {
  const rules: AutomationRule[] = [
    makeRule('r_first', { conditions: {} }),
    makeRule('r_disabled', { conditions: {}, enabled: false }),
    makeRule('r_wrong_branch', { conditions: { branch: 'release' } }),
    makeRule('r_schedule', { trigger: 'schedule', schedule: '0 6 * * *', conditions: {} }),
    makeRule('r_throws', { conditions: {} }),
    makeRule('r_plain_throw', { conditions: {} }),
    makeRule('r_bad_result', { conditions: {} }),
    makeRule('r_last', { conditions: {} }),
  ];
  const context: AutomationContext = { trigger: 'push', branch: 'main' };
  const log: string[] = [];

  const result = await runAutomationRules(
    rules,
    context,
    async (rule, received) => {
      assert.equal(received, context);
      log.push(rule.id + ':start');
      await Promise.resolve();
      log.push(rule.id + ':end');
      if (rule.id === 'r_throws') throw new Error('network down\u0000\nsecret=leak');
      if (rule.id === 'r_plain_throw') throw 'plain failure';
      if (rule.id === 'r_bad_result') return { status: 'weird' as never, summary: 'should be coerced' };
      return { status: 'success', summary: 'Ran ' + rule.id, details: 'details for ' + rule.id };
    },
    LATER
  );

  assert.deepEqual(log, [
    'r_first:start',
    'r_first:end',
    'r_throws:start',
    'r_throws:end',
    'r_plain_throw:start',
    'r_plain_throw:end',
    'r_bad_result:start',
    'r_bad_result:end',
    'r_last:start',
    'r_last:end',
  ]);
  assert.deepEqual(result.skipped, ['r_disabled', 'r_wrong_branch', 'r_schedule']);
  assert.deepEqual(result.runs.map((run) => run.ruleId), ['r_first', 'r_throws', 'r_plain_throw', 'r_bad_result', 'r_last']);
  for (const run of result.runs) {
    assert.equal(run.at, LATER, 'runs share the deterministic timestamp');
    assert.equal(run.trigger, 'push');
    assert.equal('startedAt' in run, false);
  }
  assert.equal(result.runs[0].status, 'success');
  assert.equal(result.runs[0].summary, 'Ran r_first');
  assert.equal(result.runs[0].details, 'details for r_first');
  assert.equal(result.runs[1].status, 'failure');
  assert.match(result.runs[1].summary, /network down secret=leak/);
  assert.equal(/[\u0000-\u001F\u007F]/.test(result.runs[1].summary), false);
  assert.equal(result.runs[2].status, 'failure');
  assert.match(result.runs[2].summary, /plain failure/);
  assert.equal(result.runs[3].status, 'failure');
  assert.match(result.runs[3].summary, /invalid status/);
  assert.equal(result.runs[4].status, 'success');

  // A thrown non-Error, non-string value is still captured.
  const weird = await runAutomationRules([makeRule('r_obj', { conditions: {} })], { trigger: 'push' }, async () => {
    throw { code: 500 };
  }, NOW);
  assert.equal(weird.runs[0].status, 'failure');
  assert.match(weird.runs[0].summary, /Unknown error/);

  // A huge error message is truncated like any other summary.
  const huge = await runAutomationRules([makeRule('r_huge', { conditions: {} })], { trigger: 'push' }, async () => {
    throw new Error('e'.repeat(900));
  }, NOW);
  assert.equal(huge.runs[0].summary.length, 500);

  // Manual dispatch runs schedule/manual/push rules with no trigger mismatch, but still evaluates conditions.
  const manualRules: AutomationRule[] = [
    makeRule('r_sched', { trigger: 'schedule', schedule: '0 6 * * *', conditions: {} }),
    makeRule('r_push', { conditions: {} }),
    makeRule('r_manual', { trigger: 'manual', conditions: { branch: 'main' } }),
    makeRule('r_disabled', { trigger: 'manual', enabled: false, conditions: {} }),
  ];
  const manual = await runAutomationRules(manualRules, { trigger: 'manual', branch: 'main' }, async (rule) => ({ status: 'success', summary: rule.id }), NOW);
  assert.deepEqual(manual.skipped, ['r_disabled']);
  assert.deepEqual(manual.runs.map((run) => [run.ruleId, run.trigger]), [
    ['r_sched', 'manual'],
    ['r_push', 'manual'],
    ['r_manual', 'manual'],
  ]);

  const empty = await runAutomationRules([], { trigger: 'manual' }, async () => ({ status: 'success', summary: '' }), NOW);
  assert.deepEqual(empty, { runs: [], skipped: [] });

  // Runs produced by the batch feed directly into the history store.
  const history = result.runs.reduce((data, run) => appendAutomationRun(data, run), AUTOMATION_RUNS_FALLBACK);
  assert.equal(history.runs.length, result.runs.length);
  assert.deepEqual(history.runs[0].ruleId, 'r_last', 'newest appended run appears first after reduce');
  assert.deepEqual(validateAutomationRunsData(JSON.parse(JSON.stringify(history))), history);
});

test('runAutomationRules enforces per-rule cron due occurrences, dedupe and failed-run retries', async () => {
  const sched = makeRule('r_sched', { trigger: 'schedule', schedule: '0 6 * * *', conditions: {} }, '2026-12-17T00:00:00.000Z');
  const late = makeRule('r_sched_late', { trigger: 'schedule', schedule: '30 6 * * *', conditions: {} }, '2026-12-18T06:45:00.000Z');
  const push = makeRule('r_push', { conditions: {} });
  const executed: string[] = [];
  const first = await runAutomationRules(
    [sched, late, push],
    { trigger: 'schedule' },
    async (rule, ctx) => {
      executed.push(rule.id + '@' + (ctx.occurrence ?? 'none'));
      return { status: 'success', summary: rule.id };
    },
    '2026-12-18T08:00:00.000Z'
  );
  assert.deepEqual(executed, ['r_sched@2026-12-18T06:00:00.000Z']);
  assert.equal(first.runs.length, 1);
  assert.equal(first.runs[0].occurrence, '2026-12-18T06:00:00.000Z');
  assert.deepEqual(first.skipped, ['r_sched_late', 'r_push']);
  assert.match(first.skippedReasons?.r_sched_late ?? '', /before rule createdAt/);
  assert.match(first.skippedReasons?.r_push ?? '', /does not match rule trigger/);

  // Successful run for the same occurrence blocks duplicates; a failed run does not.
  let called = 0;
  const dup = await runAutomationRules(
    [sched],
    { trigger: 'schedule' },
    async () => {
      called += 1;
      return { status: 'success', summary: 'again' };
    },
    '2026-12-18T08:30:00.000Z',
    { runs: [{ ...first.runs[0] }] }
  );
  assert.equal(called, 0);
  assert.equal(dup.runs.length, 0);
  assert.match(dup.skippedReasons?.r_sched ?? '', /already completed successfully/);

  const failureRun = { ...first.runs[0], id: 'run_fail', status: 'failure' as const };
  const retry = await runAutomationRules(
    [sched],
    { trigger: 'schedule' },
    async () => ({ status: 'success', summary: 'retried' }),
    '2026-12-18T08:30:00.000Z',
    { runs: [failureRun] }
  );
  assert.equal(retry.runs.length, 1);
  assert.equal(retry.runs[0].status, 'success');
  assert.equal(retry.runs[0].occurrence, '2026-12-18T06:00:00.000Z');

  // Delayed run executes the latest due occurrence once; older missed occurrences do not replay.
  const freq = makeRule('r_freq', { trigger: 'schedule', schedule: '*/5 * * * *', conditions: {} }, '2026-12-17T00:00:00.000Z');
  const delayedCalls: string[] = [];
  const delayed = await runAutomationRules(
    [freq],
    { trigger: 'schedule' },
    async (_rule, ctx) => {
      delayedCalls.push(ctx.occurrence ?? 'none');
      return { status: 'success', summary: 'ok' };
    },
    '2026-12-18T08:12:00.000Z'
  );
  assert.deepEqual(delayedCalls, ['2026-12-18T08:10:00.000Z']);
  assert.equal(delayed.runs.length, 1);

  // Bounded catch-up window reports stale occurrences instead of firing them.
  const stale = await runAutomationRules(
    [sched],
    { trigger: 'schedule' },
    async () => ({ status: 'success', summary: 'x' }),
    '2026-12-18T08:00:00.000Z',
    { catchUpWindowMs: 3600000 }
  );
  assert.equal(stale.runs.length, 0);
  assert.match(stale.skippedReasons?.r_sched ?? '', /outside the 1h catch-up window/);

  // Manual dispatch keeps the existing bypass and does not attach a schedule occurrence.
  const manual = await runAutomationRules(
    [sched, late, push],
    { trigger: 'manual', branch: 'main' },
    async (rule, ctx) => {
      assert.equal(ctx.occurrence, undefined);
      return { status: 'success', summary: rule.id };
    },
    '2026-12-18T08:00:00.000Z'
  );
  assert.deepEqual(manual.runs.map((run) => run.ruleId), ['r_sched', 'r_sched_late', 'r_push']);
  assert.ok(manual.runs.every((run) => run.trigger === 'manual' && run.occurrence === undefined));
});

/* ------------------------------------------------------------------ schedule */

function scheduleWith(entries: ScheduleEntry[]): ScheduleData {
  return { version: 1, entries };
}

test('validateSchedulePath enforces safe repo-relative .md/.mdx paths', () => {
  for (const good of ['index.mdx', 'guide.md', 'src/content/docs/voxelworld/guide.mdx', 'a/b/c-d_e.f.md', ' .hidden/file.mdx ', 'src/content/docs/v1.2/notes.md']) {
    assert.equal(validateSchedulePath(good), null, good);
  }
  for (const bad of [
    '',
    '   ',
    '/leading.mdx',
    'a\\b.mdx',
    'a//b.mdx',
    'a/../b.mdx',
    '../b.mdx',
    './a.mdx',
    'a/./b.mdx',
    'guide.txt',
    'guide.markdown',
    'has space.mdx',
    'caf\u00e9.mdx',
    'a/b/',
    'folder',
    'x'.repeat(397) + '.mdx',
  ]) {
    assert.equal(typeof validateSchedulePath(bad), 'string', bad);
  }
  assert.equal(typeof validateSchedulePath(42), 'string');
  assert.match(validateSchedulePath('a/../b.mdx') ?? '', /"\." or "\.\."|segments/);
  assert.match(validateSchedulePath('a\\b.mdx') ?? '', /forward slashes/);
  assert.match(validateSchedulePath('/abs.mdx') ?? '', /no leading slash/);
});

test('validateScheduleData preserves runner fields and rejects corrupt entries', () => {
  assert.deepEqual(validateScheduleData(SCHEDULE_FALLBACK), SCHEDULE_FALLBACK);
  expectThrow(() => validateScheduleData(null), /JSON object/);
  expectThrow(() => validateScheduleData([]), /JSON object/);
  expectThrow(() => validateScheduleData({ version: 2, entries: [] }), /unsupported version/);
  expectThrow(() => validateScheduleData({ version: 1, entries: {} }), /entries array/);
  expectThrow(() => validateScheduleData({ version: 1, entries: [null] }), /must be an object/);

  const base: ScheduleEntry = {
    id: 'sch_1',
    path: 'src/content/docs/a.mdx',
    content: '# A\n\nBody\n',
    message: 'Publish A',
    publishAt: '2026-12-19T09:00:00.000Z',
    createdBy: 'alice',
    createdAt: NOW,
  };
  const roundTrip = validateScheduleData(JSON.parse(JSON.stringify(scheduleWith([base]))));
  assert.deepEqual(roundTrip, scheduleWith([base]));

  const runner = validateScheduleData({
    version: 1,
    entries: [
      { ...base, publishAt: '2026-12-19T11:00:00+02:00', expectedSha: 'ABC1234', lastError: '  Conflict\n happened ', attempts: 2, extra: 'drop' },
      { ...base, id: 'sch_2', path: 'src/content/docs/b.md', expectedSha: null },
    ],
  });
  assert.equal(runner.entries[0].publishAt, '2026-12-19T09:00:00.000Z');
  assert.equal(runner.entries[0].expectedSha, 'ABC1234');
  assert.equal(runner.entries[0].lastError, 'Conflict happened');
  assert.equal(runner.entries[0].attempts, 2);
  assert.equal('extra' in runner.entries[0], false);
  assert.equal(runner.entries[1].expectedSha, null);
  assert.equal('lastError' in runner.entries[1], false);

  const invalid: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...base, id: 'bad id' }, /ID/],
    [{ ...base, path: '../escape.mdx' }, /path|segments/],
    [{ ...base, content: '   ' }, /content is required/],
    [{ ...base, content: 42 }, /content is required/],
    [{ ...base, message: '  ' }, /message is required/],
    [{ ...base, message: 'm'.repeat(201) }, /200/],
    [{ ...base, createdBy: '  ' }, /Created-by login/],
    [{ ...base, createdBy: 'has space' }, /spaces/],
    [{ ...base, publishAt: 'tomorrow' }, /publishAt must be an ISO timestamp/],
    [{ ...base, publishAt: '2026-12-19' }, /publishAt must be an ISO timestamp/],
    [{ ...base, createdAt: 'now' }, /createdAt/],
    [{ ...base, expectedSha: 'xyz' }, /expectedSha/],
    [{ ...base, expectedSha: 42 }, /expectedSha/],
    [{ ...base, attempts: -1 }, /attempts/],
    [{ ...base, attempts: 1.5 }, /attempts/],
    [{ ...base, attempts: '2' }, /attempts/],
    [{ ...base, lastError: 42 }, /lastError/],
  ];
  for (const [entry, pattern] of invalid) {
    const data = scheduleWith([entry as unknown as ScheduleEntry]);
    expectThrow(() => validateScheduleData(data), pattern);
  }
  expectThrow(() => validateScheduleData(scheduleWith([base, { ...base, path: 'src/content/docs/b.md' }])), /duplicate entry id/);
  expectThrow(() => validateScheduleData(scheduleWith([base, { ...base, id: 'sch_2' }])), /more than one entry for/);
});

test('addScheduleEntry validates new entries and preserves content exactly', () => {
  const content = '# Guide\n\n```ts\nconst x = 1; // <tag> & "quotes"\r\n```\n';
  const data = addScheduleEntry(
    SCHEDULE_FALLBACK,
    {
      path: ' src/content/docs/a.mdx ',
      content,
      message: '  Publish\u0000 A  ',
      publishAt: '2026-12-19T09:00:00+02:00',
      createdBy: '@alice',
    },
    NOW
  );
  assert.equal(SCHEDULE_FALLBACK.entries.length, 0, 'fallback untouched');
  assert.equal(data.entries.length, 1);
  const entry = data.entries[0];
  assert.match(entry.id, /^sch_/);
  assert.equal(entry.path, 'src/content/docs/a.mdx');
  assert.equal(entry.content, content, 'content is stored byte-for-byte, including CRLF');
  assert.equal(entry.message, 'Publish A');
  assert.equal(entry.publishAt, '2026-12-19T07:00:00.000Z');
  assert.equal(entry.createdBy, 'alice');
  assert.equal(entry.createdAt, NOW);
  assert.equal('expectedSha' in entry, false);

  const withExplicitId = addScheduleEntry(data, { path: 'src/content/docs/b.md', content: 'B', message: 'B', publishAt: '2026-12-19T08:00:00.000Z', createdBy: 'bob' }, NOW, 'sch_b');
  assert.equal(withExplicitId.entries[1].id, 'sch_b');
  const withInputId = addScheduleEntry(withExplicitId, { id: 'sch_c', path: 'src/content/docs/c.mdx', content: 'C', message: 'C', publishAt: '2026-12-19T08:00:00.000Z', createdBy: 'bob' }, NOW);
  assert.equal(withInputId.entries[2].id, 'sch_c');
  const withSha = addScheduleEntry(withExplicitId, { path: 'src/content/docs/d.mdx', content: 'D', message: 'D', publishAt: '2026-12-19T08:00:00.000Z', createdBy: 'bob', expectedSha: 'abc1234' }, NOW);
  assert.equal(withSha.entries[2].expectedSha, 'abc1234');
  const newPage = addScheduleEntry(withExplicitId, { path: 'src/content/docs/e.mdx', content: 'E', message: 'E', publishAt: '2026-12-19T08:00:00.000Z', createdBy: 'bob', expectedSha: null }, NOW);
  assert.equal(newPage.entries[2].expectedSha, null);

  const generatedAgain = addScheduleEntry(data, { path: 'src/content/docs/other.mdx', content: 'Other', message: 'Other', publishAt: '2026-12-19T08:00:00.000Z', createdBy: 'bob' }, NOW);
  assert.notEqual(generatedAgain.entries[1].id, entry.id);

  // publishAt equal to now is allowed (immediately due); anything earlier is in the past.
  const equalNow = addScheduleEntry(SCHEDULE_FALLBACK, { path: 'src/content/docs/now.mdx', content: 'Now', message: 'Now', publishAt: NOW, createdBy: 'alice' }, NOW);
  assert.equal(equalNow.entries[0].publishAt, NOW);
  assert.equal(dueScheduleEntries(equalNow.entries, NOW).length, 1);
  expectThrow(
    () => addScheduleEntry(SCHEDULE_FALLBACK, { path: 'src/content/docs/past.mdx', content: 'Past', message: 'Past', publishAt: '2026-12-18T07:59:59.999Z', createdBy: 'alice' }, NOW),
    /cannot be in the past/
  );

  expectThrow(() => addScheduleEntry(data, { path: 'src/content/docs/a.mdx', content: 'Again', message: 'Again', publishAt: '2026-12-20T00:00:00.000Z', createdBy: 'bob' }, NOW), /already exists for/);
  expectThrow(() => addScheduleEntry(data, { path: 'src/content/docs/dup.mdx', content: 'X', message: 'X', publishAt: '2026-12-20T00:00:00.000Z', createdBy: 'bob' }, NOW, data.entries[0].id), /already exists/);
  expectThrow(() => addScheduleEntry(SCHEDULE_FALLBACK, { path: '../x.mdx', content: 'X', message: 'X', publishAt: '2026-12-20T00:00:00.000Z', createdBy: 'bob' }, NOW), /path/i);
  expectThrow(() => addScheduleEntry(SCHEDULE_FALLBACK, { path: 'src/a.mdx', content: '  ', message: 'X', publishAt: '2026-12-20T00:00:00.000Z', createdBy: 'bob' }, NOW), /content is required/);
  expectThrow(() => addScheduleEntry(SCHEDULE_FALLBACK, { path: 'src/a.mdx', content: 'x'.repeat(2_000_001), message: 'X', publishAt: '2026-12-20T00:00:00.000Z', createdBy: 'bob' }, NOW), /too long|characters or fewer/);
  expectThrow(() => addScheduleEntry(SCHEDULE_FALLBACK, { path: 'src/a.mdx', content: 'X', message: '  ', publishAt: '2026-12-20T00:00:00.000Z', createdBy: 'bob' }, NOW), /message is required/);
  expectThrow(() => addScheduleEntry(SCHEDULE_FALLBACK, { path: 'src/a.mdx', content: 'X', message: 'm'.repeat(201), publishAt: '2026-12-20T00:00:00.000Z', createdBy: 'bob' }, NOW), /200/);
  expectThrow(() => addScheduleEntry(SCHEDULE_FALLBACK, { path: 'src/a.mdx', content: 'X', message: 'X', publishAt: 'not-a-date', createdBy: 'bob' }, NOW), /ISO timestamp/);
  expectThrow(() => addScheduleEntry(SCHEDULE_FALLBACK, { path: 'src/a.mdx', content: 'X', message: 'X', publishAt: '2026-12-20T00:00:00.000Z', createdBy: 'bob', expectedSha: 'nope' }, NOW), /Expected page SHA/);
  expectThrow(() => addScheduleEntry(SCHEDULE_FALLBACK, { path: 'src/a.mdx', content: 'X', message: 'X', publishAt: '2026-12-20T00:00:00.000Z', createdBy: 'bob' }, 'bad-now'), /valid date/);

  assert.deepEqual(validateScheduleData(JSON.parse(JSON.stringify(withInputId))), withInputId);
});

test('removeScheduleEntry, due/upcoming lists and scheduleSummary behave deterministically', () => {
  let data: ScheduleData = SCHEDULE_FALLBACK;
  const add = (path: string, publishAt: string, id?: string) =>
    addScheduleEntry(data, { path, content: 'Body of ' + path, message: 'Publish ' + path, publishAt, createdBy: 'alice' }, NOW, id);
  data = add('src/content/docs/first.mdx', '2026-12-18T10:00:00.000Z', 'sch_1');
  data = add('src/content/docs/second.mdx', '2026-12-18T11:00:00.000Z', 'sch_2');
  data = add('src/content/docs/third.mdx', '2026-12-18T12:00:00.000Z', 'sch_3');
  data = add('src/content/docs/fourth.mdx', '2026-12-18T13:00:00.000Z', 'sch_4');

  const at11 = '2026-12-18T11:00:00.000Z';
  assert.deepEqual(dueScheduleEntries(data.entries, at11).map((entry) => entry.id), ['sch_1', 'sch_2']);
  assert.deepEqual(upcomingScheduleEntries(data.entries, at11).map((entry) => entry.id), ['sch_3', 'sch_4']);
  assert.deepEqual(dueScheduleEntries(data.entries, NOW), []);
  assert.deepEqual(upcomingScheduleEntries(data.entries, '2026-12-19T00:00:00.000Z'), []);
  assert.deepEqual(data.entries.map((entry) => entry.id), ['sch_1', 'sch_2', 'sch_3', 'sch_4'], 'sorting does not mutate the input');

  assert.deepEqual(scheduleSummary(data, at11), {
    total: 4,
    due: 2,
    upcoming: 2,
    nextPublishAt: '2026-12-18T12:00:00.000Z',
  });
  assert.deepEqual(scheduleSummary(data.entries, at11), scheduleSummary(data, at11));
  assert.deepEqual(scheduleSummary(data, '2026-12-19T00:00:00.000Z'), {
    total: 4,
    due: 4,
    upcoming: 0,
    nextPublishAt: null,
  });
  assert.deepEqual(scheduleSummary([], NOW), { total: 0, due: 0, upcoming: 0, nextPublishAt: null });

  // Tie-break on identical publishAt uses the entry id; invalid timestamps are skipped.
  const tie = scheduleWith([
    { ...data.entries[0], id: 'sch_b', publishAt: '2026-12-18T10:00:00.000Z' },
    { ...data.entries[0], id: 'sch_a', publishAt: '2026-12-18T10:00:00.000Z' },
    { ...data.entries[0], id: 'sch_bad', publishAt: 'not-a-date' },
  ]);
  assert.deepEqual(upcomingScheduleEntries(tie.entries, NOW).map((entry) => entry.id), ['sch_a', 'sch_b']);
  assert.equal(scheduleSummary(tie.entries, NOW).total, 3);
  assert.equal(scheduleSummary(tie.entries, NOW).upcoming, 2);

  const removed = removeScheduleEntry(data, 'sch_2');
  assert.deepEqual(removed.entries.map((entry) => entry.id), ['sch_1', 'sch_3', 'sch_4']);
  assert.equal(data.entries.length, 4, 'input data untouched');
  assert.deepEqual(removeScheduleEntry(data, 'missing').entries.map((entry) => entry.id), ['sch_1', 'sch_2', 'sch_3', 'sch_4']);
  assert.deepEqual(removeScheduleEntry(data, '').entries.length, 4);
});

/* ------------------------------------------------------------------ webhooks */

test('GitHub webhook signatures verify with HMAC-SHA256/SHA1 and reject tampering', async () => {
  const secret = 's3cret-webhook-key';
  const body = '{"zen":"Keep it logically awesome.","n":1}';

  const signature = await signGitHubWebhookPayload(body, secret);
  assert.match(signature, /^sha256=[0-9a-f]{64}$/);
  const expectedHex = createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  assert.equal(signature, 'sha256=' + expectedHex);

  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: signature, secret }), true);
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body + ' ', signatureHeader: signature, secret }), false, 'tampered body');
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: signature, secret: 'other-secret' }), false, 'wrong secret');
  const tampered = signature.slice(0, -1) + (signature.endsWith('0') ? '1' : '0');
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: tampered, secret }), false, 'tampered signature');
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: 'sha256=' + expectedHex.toUpperCase(), secret }), true, 'uppercase hex is accepted');
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: '  ' + signature + '  ', secret }), true, 'header is trimmed');
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: signature, secret, crypto: { subtle: globalThis.crypto.subtle } }), true, 'injectable crypto provider');

  // Missing, malformed and wrong-prefix headers fail closed.
  const badHeaders = [
    '',
    '   ',
    'deadbeef',
    'sha256=',
    'sha256=' + 'z'.repeat(64),
    'sha256=' + 'a'.repeat(63),
    'sha256=' + 'a'.repeat(65),
    'SHA256=' + expectedHex,
    'sha1=' + expectedHex,
    'sha512=' + expectedHex,
  ];
  for (const header of badHeaders) {
    assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: header, secret }), false, header);
  }
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: signature, secret: '' }), false, 'empty secret');
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: signature, secret, algorithm: 'md5' as never }), false);
  await assert.rejects(() => signGitHubWebhookPayload(body, ''), /must not be empty/);
  await assert.rejects(() => signGitHubWebhookPayload(body, secret, 'md5' as never), /Unsupported/);
  await assert.rejects(() => signGitHubWebhookPayload(42 as never, secret), /string or Uint8Array/);

  // Empty body is still a valid HMAC input.
  const emptySig = await signGitHubWebhookPayload('', secret);
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: '', signatureHeader: emptySig, secret }), true);

  // SHA-1 requires choosing the algorithm and the matching prefix.
  const sha1 = await signGitHubWebhookPayload(body, secret, 'sha1');
  assert.match(sha1, /^sha1=[0-9a-f]{40}$/);
  assert.equal(sha1, 'sha1=' + createHmac('sha1', secret).update(body, 'utf8').digest('hex'));
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: sha1, secret, algorithm: 'sha1' }), true);
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: body, signatureHeader: sha1, secret }), false, 'sha256 is the default');

  // Uint8Array bodies use raw bytes; unicode strings are UTF-8 encoded.
  const unicode = '{"message":"caf\u00e9 \u2713"}';
  const bytes = new TextEncoder().encode(unicode);
  const byteSig = await signGitHubWebhookPayload(bytes, secret);
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: bytes, signatureHeader: byteSig, secret }), true);
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: unicode, signatureHeader: byteSig, secret }), true, 'string and UTF-8 bytes sign identically');
  const altered = bytes.slice();
  altered[altered.length - 1] ^= 0x01;
  assert.equal(await verifyGitHubWebhookSignature({ rawBody: altered, signatureHeader: byteSig, secret }), false);
});

function eventFrom(result: ReturnType<typeof normalizeWebhookEvent>): WebhookEvent {
  assert.equal(result.kind, 'event');
  if (result.kind !== 'event') throw new Error('expected a normalized event');
  return result.event;
}

test('normalizeWebhookEvent handles push, pull_request, workflow_run, deployment_status, release and issues', () => {
  const push = eventFrom(
    normalizeWebhookEvent(
      ' push ',
      {
        ref: 'refs/heads/main',
        after: 'ABCDEF1234567890',
        forced: false,
        commits: [{}, {}],
        repository: { full_name: 'ITSSELINASOON/voxelworld-docs' },
        sender: { login: 'alice' },
      },
      '72d3162e-cc78-11e3-81ab-4c9367dc0958'
    )
  );
  assert.deepEqual(push, {
    id: 'wh_72d3162e-cc78-11e3-81ab-4c9367dc0958',
    event: 'push',
    action: '',
    deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
    repo: 'ITSSELINASOON/voxelworld-docs',
    branch: 'main',
    sha: 'abcdef1234567890',
    actor: 'alice',
    summary: 'Push to main by alice (2 commits) · abcdef1',
  });
  assert.equal('receivedAt' in push, false);
  assert.equal(classifyGitHubWebhook('push', { ref: 'refs/heads/main' }, null).kind, 'event');

  const tagPush = eventFrom(normalizeWebhookEvent('push', { ref: 'refs/tags/v1.0.0', after: '1234567', deleted: false }, null));
  assert.equal('branch' in tagPush, false);
  assert.equal(tagPush.action, '');
  assert.equal(tagPush.summary, 'Push · 1234567');
  assert.equal(eventFrom(normalizeWebhookEvent('push', { ref: 'refs/heads/main', deleted: true })).action, 'deleted');
  assert.equal(eventFrom(normalizeWebhookEvent('push', { ref: 'refs/heads/main', forced: true })).action, 'forced');
  const zeroSha = eventFrom(normalizeWebhookEvent('push', { ref: 'refs/heads/main', after: '0000000000000000000000000000000000000000', head_commit: { id: 'feedface1234' } }));
  assert.equal(zeroSha.sha, 'feedface1234');

  const idA = eventFrom(normalizeWebhookEvent('push', { ref: 'refs/heads/main', after: '1234567' }));
  const idB = eventFrom(normalizeWebhookEvent('push', { ref: 'refs/heads/main', after: '1234567' }));
  const idC = eventFrom(normalizeWebhookEvent('push', { ref: 'refs/heads/main', after: '7654321' }));
  assert.match(idA.id, /^wh_push_[0-9a-f]{8}$/);
  assert.equal(idA.id, idB.id, 'ids without delivery ids are deterministic');
  assert.notEqual(idA.id, idC.id);
  assert.equal('deliveryId' in idA, false);
  const badDelivery = eventFrom(normalizeWebhookEvent('push', { ref: 'refs/heads/main' }, 'not a valid delivery id!'));
  assert.equal('deliveryId' in badDelivery, false);

  const pr = eventFrom(
    normalizeWebhookEvent('pull_request', {
      action: 'closed',
      number: 42,
      pull_request: {
        number: 42,
        title: 'Fix <script>alert(1)</script> typo\u0000',
        merged: true,
        head: { ref: 'feature/docs', sha: 'DEADBEEF1234' },
      },
      repository: { full_name: 'o/r' },
      sender: { login: 'bob' },
    })
  );
  assert.equal(pr.event, 'pull_request');
  assert.equal(pr.action, 'closed');
  assert.equal(pr.prNumber, 42);
  assert.equal(pr.branch, 'feature/docs');
  assert.equal(pr.sha, 'deadbeef1234');
  assert.equal(pr.actor, 'bob');
  assert.equal(pr.repo, 'o/r');
  assert.equal(pr.summary, 'Pull request #42 merged by bob · Fix <script>alert(1)</script> typo');
  const prNoAction = eventFrom(normalizeWebhookEvent('pull_request', { number: -5, pull_request: { number: 1.5, head: { ref: 'bad ref', sha: 'xyz' } } }));
  assert.equal(prNoAction.action, 'unknown');
  assert.equal('prNumber' in prNoAction, false);
  assert.equal('branch' in prNoAction, false);
  assert.equal('sha' in prNoAction, false);

  const run = eventFrom(
    normalizeWebhookEvent('workflow_run', {
      action: 'completed',
      workflow_run: {
        name: 'Docs Build',
        conclusion: 'FAILURE',
        head_branch: 'main',
        head_sha: 'cafebabe1234',
        pull_requests: [{ number: 7 }],
      },
      repository: { full_name: 'o/r' },
      sender: { login: 'ci-bot' },
    })
  );
  assert.equal(run.event, 'workflow_run');
  assert.equal(run.action, 'completed');
  assert.equal(run.workflowName, 'Docs Build');
  assert.equal(run.conclusion, 'failure');
  assert.equal(run.branch, 'main');
  assert.equal(run.sha, 'cafebabe1234');
  assert.equal(run.prNumber, 7);
  assert.equal(run.summary, 'Workflow "Docs Build" completed (failure) on main by ci-bot');
  const runNullConclusion = eventFrom(normalizeWebhookEvent('workflow_run', { action: 'completed', workflow_run: { name: 'Build', conclusion: null, pull_requests: 'nope' } }));
  assert.equal('conclusion' in runNullConclusion, false);
  assert.equal('prNumber' in runNullConclusion, false);
  assert.equal('workflowName' in runNullConclusion, true);

  const deployment = eventFrom(
    normalizeWebhookEvent('deployment_status', {
      action: 'created',
      deployment_status: { state: 'failure', environment: 'production' },
      deployment: { ref: 'main', sha: '1234567abcdef', environment: 'production' },
      repository: { full_name: 'o/r' },
      sender: { login: 'deployer' },
    })
  );
  assert.equal(deployment.event, 'deployment_status');
  assert.equal(deployment.action, 'created');
  assert.equal(deployment.conclusion, 'failure');
  assert.equal(deployment.branch, 'main');
  assert.equal(deployment.environment, 'production');
  assert.equal(deployment.sha, '1234567abcdef');
  assert.equal(deployment.summary, 'Deployment to production: failure on main by deployer · 1234567');
  const deploymentRef = eventFrom(normalizeWebhookEvent('deployment_status', { deployment: { ref: 'refs/heads/release', sha: 'abc1234' }, deployment_status: { state: 'success' } }));
  assert.equal(deploymentRef.branch, 'release');
  assert.equal(eventFrom(normalizeWebhookEvent('deployment_status', { deployment: { ref: 'refs/tags/v1' } })).branch, undefined);

  const release = eventFrom(
    normalizeWebhookEvent('release', {
      action: 'published',
      release: { tag_name: 'v2.0.0', name: 'Version 2', target_commitish: 'main' },
      repository: { full_name: 'o/r' },
      sender: { login: 'alice' },
    })
  );
  assert.equal(release.event, 'release');
  assert.equal(release.action, 'published');
  assert.equal(release.releaseTag, 'v2.0.0');
  assert.equal('sha' in release, false);
  assert.equal(release.summary, 'Release v2.0.0 published by alice');

  const issue = eventFrom(
    normalizeWebhookEvent('issues', {
      action: 'opened',
      issue: { number: 9, title: 'Broken link on home' },
      repository: { full_name: 'o/r' },
      sender: { login: 'carol' },
    })
  );
  assert.equal(issue.event, 'issues');
  assert.equal(issue.action, 'opened');
  assert.equal(issue.actor, 'carol');
  assert.equal(issue.summary, 'Issue #9 opened by carol · Broken link on home');
  assert.equal(issue.repo, 'o/r');
});

test('normalizeWebhookEvent ignores unsupported input and sanitizes hostile payload fields', () => {
  const ignored = (eventHeader: unknown, payload: unknown) => {
    const result = normalizeWebhookEvent(eventHeader as string | null | undefined, payload);
    assert.equal(result.kind, 'ignored');
    if (result.kind !== 'ignored') throw new Error('expected ignored');
    return result.reason;
  };
  assert.match(ignored(null, {}), /Missing X-GitHub-Event header/);
  assert.match(ignored(undefined, {}), /Missing X-GitHub-Event header/);
  assert.match(ignored('   ', {}), /Missing X-GitHub-Event header/);
  assert.match(ignored('ping', { zen: 'hi' }), /Unsupported webhook event "ping"/);
  assert.match(ignored('check_run', {}), /Unsupported webhook event "check_run"/);
  assert.match(ignored('push', null), /JSON object/);
  assert.match(ignored('push', undefined), /JSON object/);
  assert.match(ignored('push', []), /JSON object/);
  assert.match(ignored('push', 'text'), /JSON object/);
  assert.match(ignored('push', 42), /JSON object/);

  const hostile = eventFrom(
    normalizeWebhookEvent('pull_request', {
      action: 'a'.repeat(200),
      number: Number.MAX_SAFE_INTEGER + 1,
      pull_request: {
        number: '42',
        title: 't'.repeat(500) + '\u0000\u001b[31m',
        merged: 'yes',
        head: { ref: 'bad ref', sha: 'z'.repeat(100) },
      },
      repository: { full_name: 'not a repo' },
      sender: { login: 'bad login with spaces' },
      receivedAt: '1999-01-01T00:00:00.000Z',
    })
  );
  assert.equal(hostile.action.length, 60);
  assert.equal('prNumber' in hostile, false);
  assert.equal('repo' in hostile, false);
  assert.equal('actor' in hostile, false);
  assert.equal('receivedAt' in hostile, false, 'never trust a payload timestamp');
  assert.equal('branch' in hostile, false);
  assert.equal('sha' in hostile, false);
  assert.ok(hostile.summary.length <= 320);
  assert.equal(/[\u0000-\u001F\u007F]/.test(hostile.summary), false);
  assert.ok(hostile.summary.startsWith('Pull request ' + 'a'.repeat(60)));

  // Overlong identifiers are rejected rather than truncated into valid-looking values.
  const longBranch = eventFrom(normalizeWebhookEvent('push', { ref: 'refs/heads/' + 'b'.repeat(300), after: 'a'.repeat(300) }));
  assert.equal('branch' in longBranch, false);
  assert.equal('sha' in longBranch, false);
  const longRepo = eventFrom(normalizeWebhookEvent('push', { repository: { full_name: 'o/' + 'r'.repeat(200) }, sender: { login: 'a'.repeat(120) } }));
  assert.equal('repo' in longRepo, false);
  assert.equal('actor' in longRepo, false);

  // A payload whose getter throws is ignored instead of crashing the caller.
  const trap = { repository: { full_name: 'o/r' }, sender: { login: 'alice' } } as Record<string, unknown>;
  Object.defineProperty(trap, 'ref', {
    enumerable: true,
    get() {
      throw new Error('trap');
    },
  });
  assert.match(ignored('push', trap), /could not be normalized/);

  // Prototype-pollution shaped payloads do not throw and produce clean records.
  const polluted = JSON.parse('{"action":"opened","__proto__":{"polluted":true},"issue":{"number":3,"title":"Hi"},"repository":{"full_name":"o/r"}}');
  const safe = eventFrom(normalizeWebhookEvent('issues', polluted));
  assert.equal(safe.action, 'opened');
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('delivery dedupe helpers and WebhookDeduplicator guard against replays', () => {
  assert.equal(MAX_WEBHOOK_DELIVERIES, 200);
  assert.equal(normalizeDeliveryId(' abc-123_4.5:6 '), 'abc-123_4.5:6');
  assert.equal(normalizeDeliveryId(''), undefined);
  assert.equal(normalizeDeliveryId('bad id'), undefined);
  assert.equal(normalizeDeliveryId('a'.repeat(101)), undefined);
  assert.equal(normalizeDeliveryId('a'.repeat(100)), 'a'.repeat(100));
  assert.equal(normalizeDeliveryId(null), undefined);
  assert.equal(normalizeDeliveryId(42), undefined);

  assert.equal(isDuplicateDelivery(['a', 'b'], 'b'), true);
  assert.equal(isDuplicateDelivery(['a', 'b'], 'B'), false, 'delivery ids are case-sensitive');
  assert.equal(isDuplicateDelivery(['a', 'b'], 'c'), false);
  assert.equal(isDuplicateDelivery(['a'], ''), false);
  assert.equal(isDuplicateDelivery(['a'], null), false);
  assert.equal(isDuplicateDelivery([], 'a'), false);

  const seen = ['a', 'b'];
  assert.deepEqual(recordDelivery([], 'a'), ['a']);
  assert.deepEqual(recordDelivery(seen, 'c'), ['c', 'a', 'b']);
  assert.deepEqual(recordDelivery(seen, 'b'), ['b', 'a'], 'existing id moves to the front');
  assert.deepEqual(recordDelivery(['a', 'b', 'c'], 'd', 3), ['d', 'a', 'b']);
  assert.deepEqual(recordDelivery(seen, 'bad id'), ['a', 'b']);
  assert.deepEqual(recordDelivery(seen, null), ['a', 'b']);
  assert.deepEqual(recordDelivery(['bad id', 'a', 'a', 'b'], 'c', 5), ['c', 'a', 'b']);
  assert.deepEqual(recordDelivery(['a', 'b'], 'c', 0), ['c']);
  assert.deepEqual(seen, ['a', 'b'], 'input array is not mutated');

  const dedupe = new WebhookDeduplicator();
  assert.equal(dedupe.size, 0);
  assert.equal(dedupe.isDuplicate('delivery-1'), false);
  assert.equal(dedupe.accept('delivery-1'), true);
  assert.equal(dedupe.accept('delivery-1'), false, 'replayed delivery is rejected');
  assert.equal(dedupe.isDuplicate('delivery-1'), true);
  assert.equal(dedupe.accept(''), false);
  assert.equal(dedupe.accept(null), false);
  assert.equal(dedupe.accept(undefined), false);
  assert.equal(dedupe.accept('bad id'), false);
  assert.equal(dedupe.accept(' delivery-2 '), true, 'ids are trimmed');
  assert.deepEqual(dedupe.values(), ['delivery-2', 'delivery-1']);
  assert.equal(dedupe.size, 2);
  dedupe.clear();
  assert.equal(dedupe.size, 0);
  assert.equal(dedupe.isDuplicate('delivery-1'), false);

  const bounded = new WebhookDeduplicator([], 2);
  assert.equal(bounded.accept('a'), true);
  assert.equal(bounded.accept('b'), true);
  assert.equal(bounded.accept('c'), true);
  assert.deepEqual(bounded.values(), ['c', 'b'], 'oldest delivery is evicted');
  assert.equal(bounded.isDuplicate('a'), false);
  assert.equal(bounded.accept('a'), true);
  assert.deepEqual(bounded.values(), ['a', 'c']);

  const seeded = new WebhookDeduplicator(['x', 'y', 'x', 'bad id'], 5);
  assert.equal(seeded.size, 2);
  assert.equal(seeded.isDuplicate('x'), true);
  assert.equal(seeded.accept('x'), false);
  assert.deepEqual(seeded.values(), ['x', 'y']);

  const defaults = new WebhookDeduplicator();
  for (let i = 0; i <= MAX_WEBHOOK_DELIVERIES; i += 1) assert.equal(defaults.accept('d' + i), true);
  assert.equal(defaults.size, MAX_WEBHOOK_DELIVERIES);
  assert.equal(defaults.isDuplicate('d0'), false);
  assert.equal(defaults.isDuplicate('d' + MAX_WEBHOOK_DELIVERIES), true);
});

test('webhookToAutomationContext maps events to triggers, labels and failure issues', () => {
  const push = eventFrom(normalizeWebhookEvent('push', { ref: 'refs/heads/main', after: '1234567', repository: { full_name: 'o/r' }, sender: { login: 'alice' } }));
  assert.deepEqual(webhookToAutomationContext(push), { trigger: 'push', branch: 'main', event: 'push' });
  const forcedPush = eventFrom(normalizeWebhookEvent('push', { ref: 'refs/heads/main', forced: true }));
  assert.equal(webhookToAutomationContext(forcedPush).event, 'push');

  const pr = eventFrom(normalizeWebhookEvent('pull_request', { action: 'opened', number: 4, pull_request: { title: 'Docs', head: { ref: 'feature/docs', sha: 'abc1234' } } }));
  assert.deepEqual(webhookToAutomationContext(pr), { trigger: 'pull_request', branch: 'feature/docs', event: 'opened' });

  const failedRun = eventFrom(
    normalizeWebhookEvent('workflow_run', {
      action: 'completed',
      workflow_run: { name: 'Docs Build', conclusion: 'failure', head_branch: 'main', head_sha: 'cafebabe1234' },
      repository: { full_name: 'o/r' },
      sender: { login: 'ci' },
    })
  );
  const failedContext = webhookToAutomationContext(failedRun);
  assert.equal(failedContext.trigger, 'workflow_run');
  assert.equal(failedContext.branch, 'main');
  assert.equal(failedContext.workflowName, 'Docs Build');
  assert.equal(failedContext.event, 'failure');
  assert.equal(failedContext.deploymentState, undefined);
  assert.deepEqual(failedContext.issues, [
    {
      severity: 'error',
      code: 'failed-build',
      message: 'Workflow "Docs Build" concluded with failure on main.',
    },
  ]);
  assert.deepEqual(webhookTriggerEvent(failedRun), failedContext);

  const timedOut = eventFrom(normalizeWebhookEvent('workflow_run', { action: 'completed', workflow_run: { name: 'Build', conclusion: 'timed_out' } }));
  assert.equal(webhookToAutomationContext(timedOut).issues?.[0].code, 'failed-build');
  const successRun = eventFrom(normalizeWebhookEvent('workflow_run', { action: 'completed', workflow_run: { name: 'Docs Build', conclusion: 'success' } }));
  const successContext = webhookToAutomationContext(successRun);
  assert.equal(successContext.event, 'success');
  assert.equal('issues' in successContext, false);
  const requestedRun = eventFrom(normalizeWebhookEvent('workflow_run', { action: 'requested', workflow_run: { name: 'Docs Build', conclusion: null } }));
  assert.equal(webhookToAutomationContext(requestedRun).event, 'requested');

  const failedDeploy = eventFrom(
    normalizeWebhookEvent('deployment_status', {
      deployment_status: { state: 'failure', environment: 'production' },
      deployment: { ref: 'main', sha: 'abc1234' },
    })
  );
  const failedDeployContext = webhookToAutomationContext(failedDeploy);
  assert.equal(failedDeployContext.trigger, 'workflow_run');
  assert.equal(failedDeployContext.event, 'failure');
  assert.equal(failedDeployContext.deploymentState, 'failure');
  assert.equal(failedDeployContext.issues?.[0].code, 'failed-build');
  assert.match(failedDeployContext.issues?.[0].message ?? '', /production/);
  assert.equal(failedDeployContext.issues?.[0].severity, 'error');
  const okDeploy = eventFrom(normalizeWebhookEvent('deployment_status', { deployment_status: { state: 'success' }, deployment: { ref: 'main' } }));
  const okDeployContext = webhookToAutomationContext(okDeploy);
  assert.equal(okDeployContext.event, 'success');
  assert.equal(okDeployContext.deploymentState, 'success');
  assert.equal('issues' in okDeployContext, false);

  const release = eventFrom(normalizeWebhookEvent('release', { action: 'published', release: { tag_name: 'v1.0.0' } }));
  assert.equal(webhookToAutomationContext(release).trigger, 'push');
  assert.equal(webhookToAutomationContext(release).event, 'release');
  const issue = eventFrom(normalizeWebhookEvent('issues', { action: 'opened', issue: { number: 1, title: 'Bug' } }));
  assert.equal(webhookToAutomationContext(issue).trigger, 'manual');
  assert.equal(webhookToAutomationContext(issue).event, 'opened');

  // End-to-end: normalized webhook events satisfy matching automation rules.
  const failureRule = makeRule('r_fail', { trigger: 'workflow_run', conditions: { checks: ['failed-build'], minSeverity: 'error', branch: 'main', event: 'failure' } });
  assert.equal(evaluateRule(failureRule, failedContext).matched, true);
  assert.equal(evaluateRule(failureRule, successContext).matched, false);
  const prRule = makeRule('r_pr', { trigger: 'pull_request', conditions: { branch: 'feature/docs', event: 'opened' } });
  assert.equal(evaluateRule(prRule, webhookToAutomationContext(pr)).matched, true);
  const pushRule = makeRule('r_push', { trigger: 'push', conditions: { branch: 'main', event: 'push' } });
  assert.equal(evaluateRule(pushRule, webhookToAutomationContext(push)).matched, true);

  assert.match(WEBHOOK_INFRASTRUCTURE_NOTE, /statically hosted/i);
  assert.match(WEBHOOK_INFRASTRUCTURE_NOTE, /cannot receive GitHub webhooks directly/i);
  assert.match(WEBHOOK_INFRASTRUCTURE_NOTE, /serverless/i);
  assert.match(WEBHOOK_INFRASTRUCTURE_NOTE, /verifyGitHubWebhookSignature/);
  assert.match(WEBHOOK_INFRASTRUCTURE_NOTE, /never pretends a receiver exists/i);
});
