/*
 * Automation rules, cron validation, deterministic evaluation and run history
 * (Phase 13).
 *
 * Rules live in `.docs-cms/automation.json` and execution records in
 * `.docs-cms/automation-runs.json`. This module is pure and has no network or
 * DOM access: actual workflow dispatch or webhook delivery is performed by an
 * external runner (for example GitHub Actions), never faked here.
 *
 * Cron expressions follow GitHub Actions conventions: five fields evaluated
 * in UTC (minute hour day-of-month month day-of-week).
 */

/* ------------------------------------------------------------------- types */

export type AutomationTrigger = 'schedule' | 'push' | 'pull_request' | 'workflow_run' | 'manual';

export const AUTOMATION_TRIGGERS: Array<[AutomationTrigger, string]> = [
  ['schedule', 'Schedule (cron)'],
  ['push', 'Push'],
  ['pull_request', 'Pull request'],
  ['workflow_run', 'Workflow run'],
  ['manual', 'Manual run'],
];

export type AutomationActionType =
  | 'health-check'
  | 'report'
  | 'scheduled-reminder'
  | 'notify-webhook'
  | 'release-notes'
  | 'health-commit';

export const AUTOMATION_ACTIONS: Array<[AutomationActionType, string]> = [
  ['health-check', 'Health check report'],
  ['report', 'Documentation report'],
  ['scheduled-reminder', 'Scheduled publishing reminder'],
  ['notify-webhook', 'Notify webhook'],
  ['release-notes', 'Generate release notes'],
  ['health-commit', 'Commit health snapshot'],
];

export type AutomationSeverity = 'error' | 'warning' | 'recommendation';

export const AUTOMATION_SEVERITIES: Array<[AutomationSeverity, string]> = [
  ['error', 'Error'],
  ['warning', 'Warning'],
  ['recommendation', 'Recommendation'],
];

export const AUTOMATION_SEVERITY_RANK: Record<AutomationSeverity, number> = {
  recommendation: 1,
  warning: 2,
  error: 3,
};

/** Issue codes understood by rule conditions; `all` matches any reported issue. */
export const AUTOMATION_CHECKS: Array<[string, string]> = [
  ['all', 'Any reported issue'],
  ['broken-links', 'Broken internal links'],
  ['missing-description', 'Missing page description'],
  ['failed-build', 'Failed build or deployment'],
];

export interface AutomationConditions {
  /** Issue codes that must include at least one match; `all` matches any issue. */
  checks?: string[];
  /** Minimum issue severity required (error > warning > recommendation). */
  minSeverity?: AutomationSeverity;
  /** Repository-relative prefix that matching issue paths must start with. */
  pathPrefix?: string;
  /** Exact branch name required in the trigger context. */
  branch?: string;
  /** Event/action label required in the trigger context (compared case-insensitively). */
  event?: string;
}

export interface AutomationRule {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  /** Five-field UTC cron expression; required when trigger is "schedule". */
  schedule?: string;
  conditions: AutomationConditions;
  action: AutomationActionType;
  /**
   * Non-secret action settings such as `url` or `message`. Credential-looking
   * keys are rejected; only `secretRef` (an environment variable name) is
   * accepted for referencing a secret held outside the repository.
   */
  config: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  lastRunAt?: string | null;
}

export interface AutomationData {
  version: 1;
  rules: AutomationRule[];
}

export const AUTOMATION_FALLBACK: AutomationData = { version: 1, rules: [] };

export interface AutomationRuleInput {
  id?: string;
  name: string;
  description?: string;
  enabled?: boolean;
  trigger: AutomationTrigger;
  schedule?: string;
  conditions?: AutomationConditions;
  action: AutomationActionType;
  config?: Record<string, string>;
  createdBy?: string;
}

export interface AutomationIssue {
  severity: AutomationSeverity;
  code: string;
  path?: string;
  message?: string;
}

export interface AutomationContext {
  trigger: AutomationTrigger;
  branch?: string;
  event?: string;
  workflowName?: string;
  issues?: AutomationIssue[];
  deploymentState?: string;
  /** Canonical ISO UTC scheduled occurrence when trigger is "schedule". */
  occurrence?: string;
  now?: string;
}

export interface AutomationEvaluation {
  matched: boolean;
  reason: string;
}

export type AutomationRunStatus = 'success' | 'failure';

export interface AutomationRunExecution {
  status: AutomationRunStatus;
  summary: string;
  details?: string;
  startedAt?: string;
  durationMs?: number;
}

export type AutomationExecutor = (
  rule: AutomationRule,
  context: AutomationContext
) => Promise<{ status: AutomationRunStatus; summary: string; details?: string }>;

export interface AutomationRun {
  id: string;
  ruleId: string;
  ruleName: string;
  action: AutomationActionType;
  trigger: AutomationTrigger;
  status: AutomationRunStatus;
  summary: string;
  details?: string;
  /** Completion timestamp (ISO). */
  at: string;
  /** Canonical ISO UTC identifier of the scheduled occurrence this run executed. */
  occurrence?: string;
  startedAt?: string;
  durationMs?: number;
}

export interface AutomationRunsData {
  version: 1;
  runs: AutomationRun[];
}

export const AUTOMATION_RUNS_FALLBACK: AutomationRunsData = { version: 1, runs: [] };
export const MAX_AUTOMATION_RUNS = 100;

/* ---------------------------------------------------------------- helpers */

const TRIGGER_VALUES = AUTOMATION_TRIGGERS.map(([value]) => value);
const ACTION_VALUES = AUTOMATION_ACTIONS.map(([value]) => value);
const CHECK_VALUES = new Set(AUTOMATION_CHECKS.map(([value]) => value));
const SEVERITY_VALUES = AUTOMATION_SEVERITIES.map(([value]) => value);
const RUN_STATUS_VALUES: AutomationRunStatus[] = ['success', 'failure'];

const CONTROL_INLINE = /[\u0000-\u001F\u007F]+/g;
const CONTROL_MULTILINE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/;
const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const EVENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const CONFIG_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
// Only the CMS_WEBHOOK_SECRET namespace may be referenced, so a rule can never
// point the runner at unrelated workflow secrets such as GITHUB_TOKEN.
const SECRET_REF = /^CMS_WEBHOOK_SECRET(?:_[A-Z0-9]+)*$/;
const SECRET_REF_MAX = 64;
const FORBIDDEN_CONFIG_KEY = /token|secret|password|key/i;
const URLISH_CONFIG_KEY = /url|uri|endpoint/i;
const SENSITIVE_QUERY_PARAM =
  /token|secret|password|passwd|pwd|apikey|api[-_]?key|signature|authorization|credential|(^|[_-])(key|sig|auth)($|[_-])/i;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const MAX_AUTOMATION_NAME = 120;
export const MAX_AUTOMATION_DESCRIPTION = 500;
export const MAX_AUTOMATION_CONFIG_KEYS = 20;

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanInline(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(CONTROL_INLINE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

function cleanDetails(value: string, max: number): string {
  return value.replace(/\r\n?/g, '\n').replace(CONTROL_MULTILINE, '').trim().slice(0, max).trim();
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value));
}

function nowInfo(now: Date | string): { iso: string; ms: number } {
  const date = typeof now === 'string' ? new Date(now) : now;
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new Error('A valid date is required.');
  return { iso: date.toISOString(), ms: date.getTime() };
}

function randomHex8(): string {
  const source = globalThis.crypto;
  if (source && typeof source.getRandomValues === 'function') {
    const bytes = new Uint8Array(4);
    source.getRandomValues(bytes);
    let out = '';
    for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
    return out;
  }
  return Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
}

function makeRuleId(nowMs: number): string {
  return 'rule_' + nowMs.toString(36) + '_' + randomHex8();
}

/* ------------------------------------------------------------------- cron */

interface CronFieldSpec {
  name: string;
  min: number;
  max: number;
  names?: Record<string, number>;
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const CRON_FIELDS: CronFieldSpec[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES },
  { name: 'day-of-week', min: 0, max: 7, names: DOW_NAMES },
];

type CronParseResult = { values: number[] } | { error: string };

function parseCronValue(token: string, spec: CronFieldSpec): { value: number } | { error: string } {
  if (!token) return { error: spec.name + ' value is empty.' };
  const upper = token.toUpperCase();
  if (spec.names && hasOwn(spec.names, upper)) return { value: spec.names[upper] };
  if (!/^\d+$/.test(token)) {
    return { error: 'Invalid ' + spec.name + ' value "' + token + '".' };
  }
  const value = Number(token);
  if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) {
    return { error: spec.name + ' value "' + token + '" is out of range (' + spec.min + '-' + spec.max + ').' };
  }
  return { value };
}

function parseCronField(raw: string, spec: CronFieldSpec): CronParseResult {
  if (!raw) return { error: spec.name + ' field is empty.' };
  const values = new Set<number>();
  const span = spec.max - spec.min + 1;

  for (const term of raw.split(',')) {
    if (!term) return { error: spec.name + ' field contains an empty list item.' };
    const slash = term.split('/');
    if (slash.length > 2) return { error: spec.name + ' term "' + term + '" has more than one step.' };
    const base = slash[0];
    let step = 1;
    if (slash.length === 2) {
      const stepRaw = slash[1];
      if (!/^\d+$/.test(stepRaw)) {
        return { error: spec.name + ' step "' + stepRaw + '" must be a positive whole number.' };
      }
      step = Number(stepRaw);
      if (!Number.isSafeInteger(step) || step < 1) {
        return { error: spec.name + ' step "' + stepRaw + '" must be at least 1.' };
      }
      if (step > span) {
        return { error: spec.name + ' step ' + step + ' is larger than the allowed range (' + spec.min + '-' + spec.max + ').' };
      }
    }
    if (!base) return { error: spec.name + ' term "' + term + '" is missing a value before "/".' };

    let start: number;
    let end: number;
    if (base === '*') {
      start = spec.min;
      end = spec.max;
    } else if (base.includes('-')) {
      const bounds = base.split('-');
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        return { error: spec.name + ' range "' + base + '" is malformed.' };
      }
      const low = parseCronValue(bounds[0], spec);
      if ('error' in low) return low;
      const high = parseCronValue(bounds[1], spec);
      if ('error' in high) return high;
      if (low.value > high.value) {
        return { error: spec.name + ' range "' + base + '" is reversed (' + low.value + ' > ' + high.value + ').' };
      }
      start = low.value;
      end = high.value;
    } else {
      const single = parseCronValue(base, spec);
      if ('error' in single) return single;
      start = single.value;
      end = slash.length === 2 ? spec.max : single.value;
    }

    for (let value = start; value <= end; value += step) values.add(value);
  }

  if (values.size === 0) return { error: spec.name + ' field does not match any values.' };
  return { values: Array.from(values).sort((a, b) => a - b) };
}

interface CompiledCron {
  minutes: number[];
  hours: number[];
  dom: Set<number>;
  months: Set<number>;
  dow: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

function compileCron(expr: unknown): { cron: CompiledCron } | { error: string } {
  if (typeof expr !== 'string') return { error: 'Cron expression must be text.' };
  const trimmed = expr.trim();
  if (!trimmed) return { error: 'Cron expression is required.' };
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    return {
      error:
        'Cron expression must have exactly 5 fields (minute hour day-of-month month day-of-week); found ' +
        fields.length +
        '.',
    };
  }
  const parsed: number[][] = [];
  for (let i = 0; i < CRON_FIELDS.length; i += 1) {
    const result = parseCronField(fields[i], CRON_FIELDS[i]);
    if ('error' in result) return { error: result.error };
    parsed.push(result.values);
  }
  const dow = new Set<number>();
  for (const value of parsed[4]) dow.add(value === 7 ? 0 : value);
  return {
    cron: {
      minutes: parsed[0],
      hours: parsed[1],
      dom: new Set(parsed[2]),
      months: new Set(parsed[3]),
      dow,
      domRestricted: fields[2] !== '*',
      dowRestricted: fields[4] !== '*',
    },
  };
}

/**
 * Validate a five-field cron expression (UTC, GitHub Actions style).
 * Returns null when valid, otherwise a descriptive error message.
 */
export function validateCronExpression(expr: string): string | null {
  const compiled = compileCron(expr);
  return 'error' in compiled ? compiled.error : null;
}

function cronDayMatches(cron: CompiledCron, dayStart: number): boolean {
  const day = new Date(dayStart);
  if (!cron.months.has(day.getUTCMonth() + 1)) return false;
  const domMatch = cron.dom.has(day.getUTCDate());
  const dowMatch = cron.dow.has(day.getUTCDay());
  return cron.domRestricted && cron.dowRestricted
    ? domMatch || dowMatch
    : cron.domRestricted
      ? domMatch
      : cron.dowRestricted
        ? dowMatch
        : true;
}

/**
 * Next occurrence strictly after `from`, evaluated in UTC. Day-of-month and
 * day-of-week follow standard cron semantics (OR when both are restricted).
 * The search is bounded to 366 days and returns null when nothing matches.
 */
export function nextCronOccurrence(expr: string, from: Date): Date | null {
  const compiled = compileCron(expr);
  if ('error' in compiled) return null;
  if (!(from instanceof Date) || Number.isNaN(from.getTime())) return null;
  const cron = compiled.cron;
  const fromMs = from.getTime();
  const firstMinuteMs = Math.floor(fromMs / 60000) * 60000 + 60000;
  const horizonMs = fromMs + 366 * 86400000;
  const firstDay = new Date(firstMinuteMs);
  const firstDayStart = Date.UTC(firstDay.getUTCFullYear(), firstDay.getUTCMonth(), firstDay.getUTCDate());

  for (let offset = 0; offset <= 366; offset += 1) {
    const dayStart = firstDayStart + offset * 86400000;
    if (dayStart > horizonMs) break;
    if (!cronDayMatches(cron, dayStart)) continue;

    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const at = dayStart + hour * 3600000 + minute * 60000;
        if (at < firstMinuteMs) continue;
        if (at > horizonMs) return null;
        return new Date(at);
      }
    }
  }
  return null;
}

/**
 * Most recent occurrence at or before `now`, evaluated in UTC. The backward
 * search is bounded to 366 days (same horizon as nextCronOccurrence) so
 * schedules that never match or rare leap-day schedules outside the horizon
 * return null.
 */
export function latestCronOccurrence(expr: string, now: Date): Date | null {
  const compiled = compileCron(expr);
  if ('error' in compiled) return null;
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return null;
  const cron = compiled.cron;
  const lastMinuteMs = Math.floor(now.getTime() / 60000) * 60000;
  const day = new Date(lastMinuteMs);
  const lastDayStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());

  for (let offset = 0; offset <= 366; offset += 1) {
    const dayStart = lastDayStart - offset * 86400000;
    if (!cronDayMatches(cron, dayStart)) continue;
    for (let hi = cron.hours.length - 1; hi >= 0; hi -= 1) {
      const hourMs = dayStart + cron.hours[hi] * 3600000;
      if (hourMs > lastMinuteMs) continue;
      for (let mi = cron.minutes.length - 1; mi >= 0; mi -= 1) {
        const at = hourMs + cron.minutes[mi] * 60000;
        if (at > lastMinuteMs) continue;
        return new Date(at);
      }
    }
  }
  return null;
}

/**
 * GitHub Actions polls the automation workflow every 15 minutes. Per-rule cron
 * expressions are evaluated at this polling precision (plus any GitHub Actions
 * scheduling delay); exact-minute execution is not promised.
 */
export const AUTOMATION_POLL_INTERVAL_MINUTES = 15;

/**
 * Bounded catch-up window: a scheduled rule fires at most the latest cron
 * occurrence within this window. Older missed occurrences are skipped instead
 * of being replayed unboundedly.
 */
export const AUTOMATION_CATCHUP_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Most recent cron occurrence at or before `now` (UTC) that is still inside the
 * bounded catch-up window. Returns null when the expression is invalid or the
 * latest occurrence is older than `catchUpWindowMs` (default 24h).
 */
export function latestDueCronOccurrence(
  expr: string,
  now: Date,
  catchUpWindowMs: number = AUTOMATION_CATCHUP_WINDOW_MS
): Date | null {
  const latest = latestCronOccurrence(expr, now);
  if (!latest) return null;
  const windowMs = validWindowMs(catchUpWindowMs);
  if (now.getTime() - latest.getTime() > windowMs) return null;
  return latest;
}

function validWindowMs(value: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : AUTOMATION_CATCHUP_WINDOW_MS;
}

function describeWindowMs(ms: number): string {
  if (ms > 0 && ms % 3600000 === 0) return ms / 3600000 + 'h';
  if (ms > 0 && ms % 60000 === 0) return ms / 60000 + 'm';
  return ms + 'ms';
}

/** Canonical ISO UTC identifier for a scheduled occurrence. */
export function scheduledOccurrenceId(occurrence: Date | string): string {
  const date = typeof occurrence === 'string' ? new Date(occurrence) : occurrence;
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Error('A valid occurrence date is required.');
  }
  return date.toISOString();
}

export interface ScheduledRuleDue {
  due: boolean;
  /** Canonical ISO UTC occurrence identifier when due. */
  occurrence?: string;
  reason?: string;
}

/**
 * Decide whether a schedule rule has a due occurrence at `now`. The latest
 * occurrence at or before `now` is used; it must not predate `rule.createdAt`
 * and must be within the bounded catch-up window.
 */
export function scheduleDueForRule(
  rule: Pick<AutomationRule, 'trigger' | 'schedule' | 'createdAt'>,
  now: Date | string,
  options: { catchUpWindowMs?: number } = {}
): ScheduledRuleDue {
  if (!rule || rule.trigger !== 'schedule') {
    return { due: false, reason: 'Rule trigger is not "schedule".' };
  }
  const cron = cronForRule(rule);
  if (!cron) return { due: false, reason: 'Schedule rule has an invalid or missing cron expression.' };
  const { iso } = nowInfo(now);
  const nowDate = new Date(iso);
  const windowMs = validWindowMs(options.catchUpWindowMs ?? AUTOMATION_CATCHUP_WINDOW_MS);
  const latest = latestCronOccurrence(cron, nowDate);
  if (!latest) {
    return { due: false, reason: 'Cron expression "' + cron + '" has no occurrence within the last 366 days.' };
  }
  const occurrence = latest.toISOString();
  const createdAtMs = typeof rule.createdAt === 'string' ? Date.parse(rule.createdAt) : Number.NaN;
  if (!Number.isFinite(createdAtMs)) {
    return { due: false, reason: 'Rule createdAt is missing or invalid; scheduled occurrence ' + occurrence + ' was not fired.' };
  }
  if (latest.getTime() < createdAtMs) {
    return {
      due: false,
      reason:
        'Latest occurrence ' +
        occurrence +
        ' is before rule createdAt ' +
        new Date(createdAtMs).toISOString() +
        '; skipped.',
    };
  }
  if (nowDate.getTime() - latest.getTime() > windowMs) {
    return {
      due: false,
      reason:
        'Latest occurrence ' +
        occurrence +
        ' is outside the ' +
        describeWindowMs(windowMs) +
        ' catch-up window; missed occurrences are not replayed.',
    };
  }
  return { due: true, occurrence };
}

/** Returns the normalized cron expression when a schedule rule has a valid one. */
export function cronForRule(rule: Pick<AutomationRule, 'trigger' | 'schedule'>): string | null {
  if (!rule || rule.trigger !== 'schedule' || typeof rule.schedule !== 'string') return null;
  const expr = rule.schedule.trim().replace(/\s+/g, ' ');
  return validateCronExpression(expr) === null ? expr : null;
}

/* ---------------------------------------------- config / condition validation */

/**
 * Validate a webhook notification URL. Only absolute https URLs without
 * embedded credentials or credential-looking query parameters are accepted.
 * Returns null when valid, otherwise a descriptive error message.
 */
export function validateWebhookUrl(value: string): string | null {
  if (typeof value !== 'string') return 'Webhook URL must be text.';
  const trimmed = value.trim();
  if (!trimmed) return 'Webhook URL is required.';
  if (trimmed.length > 2048) return 'Webhook URL is too long (maximum 2048 characters).';
  if (/[\u0000-\u001F\u007F\s]/.test(trimmed)) return 'Webhook URL must not contain whitespace or control characters.';
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return 'Webhook URL must be a valid absolute URL.';
  }
  if (url.protocol !== 'https:') return 'Webhook URL must use https.';
  if (!url.hostname) return 'Webhook URL must include a hostname.';
  if (url.username !== '' || url.password !== '') {
    return 'Webhook URL must not include embedded credentials (username or password).';
  }
  for (const key of url.searchParams.keys()) {
    if (SENSITIVE_QUERY_PARAM.test(key)) {
      return 'Webhook URL must not contain tokens, keys or other credentials in the query string; use secretRef instead.';
    }
  }
  return null;
}

function normalizePathPrefix(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/^(?:\.\/|\/)+/, '');
}

function validateConfig(config: unknown, action: string, errors: string[]): void {
  if (config === undefined || config === null) {
    if (action === 'notify-webhook') errors.push('notify-webhook actions require config.url (an https URL).');
    return;
  }
  if (!isPlainObject(config)) {
    errors.push('config must be an object with string values.');
    return;
  }
  const keys = Object.keys(config);
  if (keys.length > MAX_AUTOMATION_CONFIG_KEYS) {
    errors.push('config must have ' + MAX_AUTOMATION_CONFIG_KEYS + ' keys or fewer.');
  }
  let hasUrl = false;
  for (const key of keys) {
    if (RESERVED_KEYS.has(key) || !CONFIG_KEY.test(key)) {
      errors.push('config key "' + key + '" is invalid; use letters, numbers, "_" or "-" (maximum 40 characters).');
      continue;
    }
    const value = config[key];
    if (typeof value !== 'string') {
      errors.push('config.' + key + ' must be text.');
      continue;
    }
    if (value.length > 2048) {
      errors.push('config.' + key + ' must be 2048 characters or fewer.');
    }
    if (CONTROL_MULTILINE.test(value) || value.includes('\r')) {
      errors.push('config.' + key + ' must not contain control characters.');
    }
    const trimmedValue = value.trim();
    if (key === 'secretRef') {
      if (trimmedValue.length > SECRET_REF_MAX || !SECRET_REF.test(trimmedValue)) {
        errors.push(
          'config.secretRef must be CMS_WEBHOOK_SECRET or CMS_WEBHOOK_SECRET_<NAME> (uppercase letters, digits and underscores, maximum 64 characters).'
        );
      }
      continue;
    }
    if (FORBIDDEN_CONFIG_KEY.test(key)) {
      errors.push(
        'config.' +
          key +
          ' looks like a credential. Secrets must never be stored in automation rules; keep them in repository or environment secrets and reference the name with secretRef.'
      );
      continue;
    }
    if (key === 'url') hasUrl = true;
    if (URLISH_CONFIG_KEY.test(key)) {
      const problem = validateWebhookUrl(trimmedValue);
      if (problem) errors.push('config.' + key + ': ' + problem);
    }
  }
  if (action === 'notify-webhook' && !hasUrl) {
    errors.push('notify-webhook actions require config.url (an https URL).');
  }
}

function validateConditions(conditions: unknown, errors: string[]): void {
  if (conditions === undefined || conditions === null) return;
  if (!isPlainObject(conditions)) {
    errors.push('conditions must be an object.');
    return;
  }
  if (conditions.checks !== undefined) {
    if (!Array.isArray(conditions.checks)) {
      errors.push('conditions.checks must be an array of check names.');
    } else {
      if (conditions.checks.length > 10) errors.push('conditions.checks may list at most 10 checks.');
      for (const raw of conditions.checks) {
        if (typeof raw !== 'string' || !CHECK_VALUES.has(raw.trim().toLowerCase())) {
          errors.push(
            'Unknown check "' + String(raw) + '". Allowed checks: ' + Array.from(CHECK_VALUES).join(', ') + '.'
          );
        }
      }
    }
  }
  if (conditions.minSeverity !== undefined) {
    if (typeof conditions.minSeverity !== 'string' || !(SEVERITY_VALUES as string[]).includes(conditions.minSeverity)) {
      errors.push('conditions.minSeverity must be error, warning or recommendation.');
    }
  }
  if (conditions.pathPrefix !== undefined) {
    if (typeof conditions.pathPrefix !== 'string') {
      errors.push('conditions.pathPrefix must be text.');
    } else {
      const rawPrefix = conditions.pathPrefix.trim();
      const prefix = normalizePathPrefix(rawPrefix);
      if (!rawPrefix) errors.push('conditions.pathPrefix must not be empty.');
      else if (rawPrefix.startsWith('/')) errors.push('conditions.pathPrefix must be repository-relative (no leading slash).');
      else if (!prefix) errors.push('conditions.pathPrefix must include a path.');
      else if (rawPrefix.length > 200 || prefix.length > 200) errors.push('conditions.pathPrefix must be 200 characters or fewer.');
      else if (rawPrefix.includes('\\')) errors.push('conditions.pathPrefix must use forward slashes.');
      else if (CONTROL_INLINE.test(rawPrefix) || /\s/.test(rawPrefix)) {
        errors.push('conditions.pathPrefix must not contain whitespace or control characters.');
      } else if (prefix.split('/').some((segment) => segment === '..' || segment === '.')) {
        errors.push('conditions.pathPrefix must not contain "." or ".." segments.');
      }
    }
  }
  if (conditions.branch !== undefined) {
    if (typeof conditions.branch !== 'string') {
      errors.push('conditions.branch must be text.');
    } else {
      const branch = conditions.branch.trim();
      if (!branch) errors.push('conditions.branch must not be empty.');
      else if (!BRANCH_PATTERN.test(branch) || branch.includes('..') || branch.includes('//') || branch.endsWith('/')) {
        errors.push('conditions.branch must be a branch name using letters, numbers, ".", "_", "/" or "-".');
      }
    }
  }
  if (conditions.event !== undefined) {
    if (typeof conditions.event !== 'string') {
      errors.push('conditions.event must be text.');
    } else {
      const event = conditions.event.trim();
      if (!event) errors.push('conditions.event must not be empty.');
      else if (!EVENT_PATTERN.test(event)) {
        errors.push('conditions.event must use letters, numbers, ".", "_", ":" or "-" (maximum 80 characters).');
      }
    }
  }
}

function normalizeConditions(raw: unknown): AutomationConditions {
  if (!isPlainObject(raw)) return {};
  const out: AutomationConditions = {};
  if (Array.isArray(raw.checks)) {
    const seen = new Set<string>();
    const checks: string[] = [];
    for (const entry of raw.checks) {
      if (typeof entry !== 'string') continue;
      const value = entry.trim().toLowerCase();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      checks.push(value);
    }
    if (checks.length > 0) out.checks = checks;
  }
  if (typeof raw.minSeverity === 'string' && (SEVERITY_VALUES as string[]).includes(raw.minSeverity)) {
    out.minSeverity = raw.minSeverity as AutomationSeverity;
  }
  if (typeof raw.pathPrefix === 'string') {
    const prefix = normalizePathPrefix(raw.pathPrefix);
    if (prefix) out.pathPrefix = prefix;
  }
  if (typeof raw.branch === 'string' && raw.branch.trim()) out.branch = raw.branch.trim();
  if (typeof raw.event === 'string' && raw.event.trim()) out.event = raw.event.trim();
  return out;
}

/* ------------------------------------------------------------ rule validation */

/**
 * Validate an automation rule. Returns a list of human-readable problems;
 * an empty list means the rule is valid.
 */
export function validateAutomationRule(rule: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(rule)) return ['Automation rule must be an object.'];

  if (typeof rule.id !== 'string' || !RULE_ID.test(rule.id)) {
    errors.push('Rule id must start with a letter or number and use only letters, numbers, ".", "_" or "-" (maximum 80 characters).');
  }

  if (typeof rule.name !== 'string' || !rule.name.trim()) {
    errors.push('Rule name is required.');
  } else if (rule.name.trim().length > MAX_AUTOMATION_NAME) {
    errors.push('Rule name must be ' + MAX_AUTOMATION_NAME + ' characters or fewer.');
  } else if (CONTROL_INLINE.test(rule.name)) {
    errors.push('Rule name must not contain control characters.');
  }

  if (rule.description !== undefined) {
    if (typeof rule.description !== 'string') {
      errors.push('Rule description must be text.');
    } else if (rule.description.trim().length > MAX_AUTOMATION_DESCRIPTION) {
      errors.push('Rule description must be ' + MAX_AUTOMATION_DESCRIPTION + ' characters or fewer.');
    } else if (CONTROL_MULTILINE.test(rule.description) || rule.description.includes('\r')) {
      errors.push('Rule description must not contain control characters.');
    }
  }

  if (typeof rule.enabled !== 'boolean') errors.push('Rule enabled must be true or false.');

  const triggerValid = typeof rule.trigger === 'string' && (TRIGGER_VALUES as string[]).includes(rule.trigger);
  if (!triggerValid) {
    errors.push('Trigger must be one of: ' + TRIGGER_VALUES.join(', ') + '.');
  }

  if (rule.schedule !== undefined && rule.schedule !== null && typeof rule.schedule !== 'string') {
    errors.push('Schedule must be a 5-field cron expression.');
  } else {
    const schedule = typeof rule.schedule === 'string' ? rule.schedule.trim() : '';
    if (rule.trigger === 'schedule') {
      if (!schedule) {
        errors.push('A schedule trigger requires a cron expression (minute hour day-of-month month day-of-week, UTC).');
      } else {
        const problem = validateCronExpression(schedule);
        if (problem) errors.push('Schedule: ' + problem);
      }
    } else if (triggerValid && schedule) {
      errors.push('A schedule expression is only valid when the trigger is "schedule".');
    }
  }

  validateConditions(rule.conditions, errors);

  const actionValid = typeof rule.action === 'string' && (ACTION_VALUES as string[]).includes(rule.action);
  if (!actionValid) {
    errors.push('Action must be one of: ' + ACTION_VALUES.join(', ') + '.');
  }
  validateConfig(rule.config, actionValid ? (rule.action as string) : '', errors);

  if (!isIsoTimestamp(rule.createdAt)) errors.push('Rule createdAt must be an ISO timestamp.');
  if (!isIsoTimestamp(rule.updatedAt)) errors.push('Rule updatedAt must be an ISO timestamp.');
  if (rule.createdBy !== undefined) {
    if (typeof rule.createdBy !== 'string' || !rule.createdBy.trim() || /\s/.test(rule.createdBy.trim()) || rule.createdBy.trim().length > 100) {
      errors.push('Rule createdBy must be a login without spaces (maximum 100 characters).');
    } else if (CONTROL_INLINE.test(rule.createdBy)) {
      errors.push('Rule createdBy must not contain control characters.');
    }
  }
  if (rule.lastRunAt !== undefined && rule.lastRunAt !== null && !isIsoTimestamp(rule.lastRunAt)) {
    errors.push('Rule lastRunAt must be an ISO timestamp or null.');
  }
  return errors;
}

function normalizeRule(raw: unknown): AutomationRule {
  const source = isPlainObject(raw) ? raw : {};
  const trigger = source.trigger as AutomationTrigger;
  const scheduleSource = typeof source.schedule === 'string' ? source.schedule.trim().replace(/\s+/g, ' ') : '';
  const configSource = isPlainObject(source.config) ? source.config : {};
  const config: Record<string, string> = {};
  for (const key of Object.keys(configSource)) {
    const value = configSource[key];
    if (typeof value !== 'string') continue;
    config[key] = key === 'url' || key === 'secretRef' ? value.trim() : value;
  }
  const rule: AutomationRule = {
    id: source.id as string,
    name: (source.name as string).trim().replace(/\s+/g, ' '),
    description: typeof source.description === 'string' ? source.description.trim() : '',
    enabled: source.enabled as boolean,
    trigger,
    ...(trigger === 'schedule' && scheduleSource ? { schedule: scheduleSource } : {}),
    conditions: normalizeConditions(source.conditions),
    action: source.action as AutomationActionType,
    config,
    createdAt: new Date(source.createdAt as string).toISOString(),
    updatedAt: new Date(source.updatedAt as string).toISOString(),
  };
  if (typeof source.createdBy === 'string' && source.createdBy.trim()) rule.createdBy = source.createdBy.trim();
  if (source.lastRunAt === null) rule.lastRunAt = null;
  else if (typeof source.lastRunAt === 'string' && source.lastRunAt.trim()) {
    rule.lastRunAt = new Date(source.lastRunAt).toISOString();
  }
  return rule;
}

/**
 * Validate a rules array (or an AutomationData object) and return clean rule
 * copies. Throws on the first invalid rule or duplicate id.
 */
export function validateAutomationRules(value: unknown): AutomationRule[] {
  if (isPlainObject(value) && hasOwn(value, 'rules')) return validateAutomationData(value).rules;
  if (!Array.isArray(value)) throw new Error('Automation rules must be an array.');
  const seen = new Set<string>();
  const rules: AutomationRule[] = [];
  value.forEach((raw, index) => {
    const errors = validateAutomationRule(raw);
    if (errors.length > 0) {
      throw new Error('Automation rule #' + (index + 1) + ' is invalid: ' + errors.join(' '));
    }
    const rule = normalizeRule(raw);
    if (seen.has(rule.id)) throw new Error('Automation data contains duplicate rule id "' + rule.id + '".');
    seen.add(rule.id);
    rules.push(rule);
  });
  return rules;
}

/** Validate `.docs-cms/automation.json`; throws on corrupt envelopes, bad rules or duplicate ids. */
export function validateAutomationData(value: unknown): AutomationData {
  if (!isPlainObject(value)) throw new Error('Automation data must be a JSON object.');
  if (value.version !== 1) throw new Error('Automation data has an unsupported version (expected 1).');
  if (!Array.isArray(value.rules)) throw new Error('Automation data must include a rules array.');
  return { version: 1, rules: validateAutomationRules(value.rules) };
}

/* -------------------------------------------------------------------- CRUD */

function uniqueRuleId(data: AutomationData, nowMs: number): string {
  const existing = new Set((Array.isArray(data.rules) ? data.rules : []).map((rule) => rule.id));
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = makeRuleId(nowMs);
    if (!existing.has(id)) return id;
  }
  throw new Error('Could not generate a unique automation rule id. Please try again.');
}

function assertValidRule(candidate: Record<string, unknown>): AutomationRule {
  const errors = validateAutomationRule(candidate);
  if (errors.length > 0) throw new Error('Automation rule is invalid: ' + errors.join(' '));
  return normalizeRule(candidate);
}

function ruleList(data: AutomationData): AutomationRule[] {
  return Array.isArray(data?.rules) ? data.rules : [];
}

export function createAutomationRule(
  data: AutomationData,
  input: AutomationRuleInput,
  now: Date | string = new Date()
): AutomationData {
  if (!input || typeof input !== 'object') throw new Error('Automation rule details are required.');
  const { iso, ms } = nowInfo(now);
  const rules = ruleList(data);

  let id: string;
  if (input.id !== undefined && input.id !== null) {
    if (typeof input.id !== 'string') throw new Error('Automation rule ID must be text.');
    id = input.id.trim();
    if (rules.some((rule) => rule.id === id)) throw new Error('Automation rule "' + id + '" already exists.');
  } else {
    id = uniqueRuleId(data, ms);
  }

  const candidate: Record<string, unknown> = {
    id,
    name: input.name,
    description: input.description ?? '',
    enabled: input.enabled ?? true,
    trigger: input.trigger,
    ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
    conditions: input.conditions ?? {},
    action: input.action,
    config: input.config ?? {},
    createdAt: iso,
    updatedAt: iso,
    ...(input.createdBy !== undefined ? { createdBy: input.createdBy } : {}),
  };
  const rule = assertValidRule(candidate);
  return { version: 1, rules: [...rules, rule] };
}

export function upsertAutomationRule(
  data: AutomationData,
  input: AutomationRuleInput & { id: string },
  now: Date | string = new Date()
): AutomationData {
  if (!input || typeof input !== 'object') throw new Error('Automation rule details are required.');
  if (typeof input.id !== 'string' || !input.id.trim()) throw new Error('Automation rule ID is required.');
  const { iso } = nowInfo(now);
  const rules = ruleList(data);
  const id = input.id.trim();
  const index = rules.findIndex((rule) => rule.id === id);
  const existing = index >= 0 ? rules[index] : undefined;

  // Keep the stored cron only while the rule stays a schedule rule; switching
  // triggers without explicitly providing a schedule must not fail validation.
  const schedule =
    input.schedule !== undefined
      ? input.schedule
      : input.trigger === 'schedule' && existing?.schedule !== undefined
        ? existing.schedule
        : undefined;
  const candidate: Record<string, unknown> = {
    id,
    name: input.name,
    description: input.description ?? existing?.description ?? '',
    enabled: input.enabled ?? existing?.enabled ?? true,
    trigger: input.trigger,
    ...(schedule !== undefined ? { schedule } : {}),
    conditions: input.conditions ?? existing?.conditions ?? {},
    action: input.action,
    config: input.config ?? existing?.config ?? {},
    createdAt: existing?.createdAt ?? iso,
    updatedAt: iso,
    ...(input.createdBy !== undefined
      ? { createdBy: input.createdBy }
      : existing?.createdBy !== undefined
        ? { createdBy: existing.createdBy }
        : {}),
    ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
  };
  const rule = assertValidRule(candidate);
  if (index >= 0) {
    const next = rules.slice();
    next[index] = rule;
    return { version: 1, rules: next };
  }
  return { version: 1, rules: [...rules, rule] };
}

export function removeAutomationRule(data: AutomationData, id: string): AutomationData {
  const rules = ruleList(data);
  const key = typeof id === 'string' ? id.trim() : '';
  if (!key) return data;
  const next = rules.filter((rule) => rule.id !== key);
  if (next.length === rules.length) return data;
  return { version: 1, rules: next };
}

/**
 * Clone a rule under a new id. The copy starts disabled and without runtime
 * history so enabling it is always an explicit choice.
 */
export function duplicateAutomationRule(
  data: AutomationData,
  id: string,
  now: Date | string = new Date()
): AutomationData {
  const rules = ruleList(data);
  const key = typeof id === 'string' ? id.trim() : '';
  const source = rules.find((rule) => rule.id === key);
  if (!source) throw new Error('Automation rule "' + String(id) + '" was not found.');
  const { iso, ms } = nowInfo(now);
  const suffix = ' (copy)';
  const base = source.name.length > MAX_AUTOMATION_NAME - suffix.length
    ? source.name.slice(0, MAX_AUTOMATION_NAME - suffix.length).trimEnd()
    : source.name;
  const { lastRunAt: _lastRunAt, createdBy: _createdBy, ...rest } = source;
  void _lastRunAt;
  void _createdBy;
  const candidate: Record<string, unknown> = {
    ...rest,
    id: uniqueRuleId(data, ms),
    name: base + suffix,
    enabled: false,
    conditions: { ...source.conditions, ...(source.conditions.checks ? { checks: [...source.conditions.checks] } : {}) },
    config: { ...source.config },
    createdAt: iso,
    updatedAt: iso,
  };
  const rule = assertValidRule(candidate);
  return { version: 1, rules: [...rules, rule] };
}

/* -------------------------------------------------------------- evaluation */

/**
 * Evaluate a rule against a trigger context. Only `context.trigger === "manual"`
 * bypasses the trigger match (manual dispatch of a selected rule); conditions
 * still apply. A rule whose trigger is "manual" never fires on other triggers.
 */
export function evaluateRule(
  rule: Pick<AutomationRule, 'enabled' | 'trigger' | 'conditions'>,
  context: AutomationContext
): AutomationEvaluation {
  if (!rule || rule.enabled !== true) return { matched: false, reason: 'Rule is disabled.' };
  const manualDispatch = context.trigger === 'manual';
  if (!manualDispatch && rule.trigger !== context.trigger) {
    return {
      matched: false,
      reason: 'Trigger "' + context.trigger + '" does not match rule trigger "' + rule.trigger + '".',
    };
  }

  const conditions = rule.conditions ?? {};
  if (conditions.branch) {
    const wanted = conditions.branch.trim();
    const actual = typeof context.branch === 'string' ? context.branch.trim() : '';
    if (!actual) return { matched: false, reason: 'Rule requires branch "' + wanted + '" but no branch was provided.' };
    if (actual !== wanted) {
      return { matched: false, reason: 'Branch "' + actual + '" does not match required branch "' + wanted + '".' };
    }
  }
  if (conditions.event) {
    const wanted = conditions.event.trim().toLowerCase();
    const actual = typeof context.event === 'string' ? context.event.trim().toLowerCase() : '';
    if (!actual) return { matched: false, reason: 'Rule requires event "' + conditions.event + '" but no event was provided.' };
    if (actual !== wanted) {
      return { matched: false, reason: 'Event "' + context.event + '" does not match required event "' + conditions.event + '".' };
    }
  }

  const checks = (Array.isArray(conditions.checks) ? conditions.checks : [])
    .filter((check): check is string => typeof check === 'string')
    .map((check) => check.trim().toLowerCase())
    .filter(Boolean);
  const minSeverity = conditions.minSeverity;
  const prefix = normalizePathPrefix(conditions.pathPrefix);
  const issueFiltersActive = checks.length > 0 || minSeverity !== undefined || prefix !== '';

  let matchedIssues = 0;
  if (issueFiltersActive) {
    const issues = Array.isArray(context.issues) ? context.issues : [];
    if (issues.length === 0) {
      return { matched: false, reason: 'Rule requires matching issues, but no issues were reported.' };
    }
    const minRank = minSeverity ? (AUTOMATION_SEVERITY_RANK[minSeverity] ?? 0) : 0;
    for (const issue of issues) {
      if (!isPlainObject(issue)) continue;
      if (checks.length > 0) {
        const code = typeof issue.code === 'string' ? issue.code.trim().toLowerCase() : '';
        if (!checks.some((check) => check === 'all' || check === code)) continue;
      }
      if (minRank > 0) {
        const severity = issue.severity as AutomationSeverity;
        const rank = hasOwn(AUTOMATION_SEVERITY_RANK, severity) ? AUTOMATION_SEVERITY_RANK[severity] : 0;
        if (rank < minRank) continue;
      }
      if (prefix) {
        const issuePath = typeof issue.path === 'string' ? normalizePathPrefix(issue.path) : '';
        if (!issuePath || !issuePath.startsWith(prefix)) continue;
      }
      matchedIssues += 1;
    }
    if (matchedIssues === 0) {
      const parts: string[] = [];
      if (checks.length > 0) parts.push('checks: ' + checks.join(', '));
      if (minSeverity) parts.push('minimum severity: ' + minSeverity);
      if (prefix) parts.push('path prefix: ' + prefix);
      return {
        matched: false,
        reason: 'No reported issues matched the rule conditions (' + parts.join('; ') + ').',
      };
    }
  }

  let reason = 'All rule conditions matched.';
  if (matchedIssues > 0) {
    reason = matchedIssues + ' matching issue' + (matchedIssues === 1 ? '' : 's') + '; all rule conditions matched.';
  }
  if (manualDispatch && rule.trigger !== 'manual') {
    reason += ' Executed by manual dispatch of a ' + rule.trigger + ' rule.';
  }
  return { matched: true, reason };
}

/* ------------------------------------------------------------- run history */

function sanitizeRun(raw: unknown): AutomationRun | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || !RECORD_ID.test(raw.id.trim())) return null;
  const id = raw.id.trim();
  if (typeof raw.ruleId !== 'string' || !raw.ruleId.trim() || raw.ruleId.trim().length > 80) return null;
  const ruleId = raw.ruleId.trim();
  if (typeof raw.ruleName !== 'string') return null;
  const ruleName = cleanInline(raw.ruleName, MAX_AUTOMATION_NAME) || 'Untitled rule';
  if (typeof raw.action !== 'string' || !(ACTION_VALUES as string[]).includes(raw.action)) return null;
  if (typeof raw.trigger !== 'string' || !(TRIGGER_VALUES as string[]).includes(raw.trigger)) return null;
  if (typeof raw.status !== 'string' || !(RUN_STATUS_VALUES as string[]).includes(raw.status)) return null;
  if (typeof raw.summary !== 'string' || !isIsoTimestamp(raw.at)) return null;

  const run: AutomationRun = {
    id,
    ruleId,
    ruleName,
    action: raw.action as AutomationActionType,
    trigger: raw.trigger as AutomationTrigger,
    status: raw.status as AutomationRunStatus,
    summary: cleanInline(raw.summary, 500),
    at: new Date(raw.at).toISOString(),
  };
  if (typeof raw.details === 'string') {
    const details = cleanDetails(raw.details, 4000);
    if (details) run.details = details;
  }
  if (isIsoTimestamp(raw.occurrence)) run.occurrence = new Date(raw.occurrence).toISOString();
  if (isIsoTimestamp(raw.startedAt)) run.startedAt = new Date(raw.startedAt).toISOString();
  if (typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0) {
    run.durationMs = Math.round(raw.durationMs);
  }
  return run;
}

/**
 * Validate `.docs-cms/automation-runs.json`. Envelope shape is strict;
 * malformed run records are dropped, duplicate ids keep the first (newest).
 */
export function validateAutomationRunsData(value: unknown): AutomationRunsData {
  if (!isPlainObject(value)) throw new Error('Automation runs data must be a JSON object.');
  if (value.version !== 1) throw new Error('Automation runs data has an unsupported version (expected 1).');
  if (!Array.isArray(value.runs)) throw new Error('Automation runs data must include a runs array.');

  const seen = new Set<string>();
  const runs: AutomationRun[] = [];
  for (const raw of value.runs) {
    const run = sanitizeRun(raw);
    if (!run || seen.has(run.id)) continue;
    seen.add(run.id);
    runs.push(run);
    if (runs.length >= MAX_AUTOMATION_RUNS) break;
  }
  return { version: 1, runs };
}

export function createAutomationRun(
  rule: Pick<AutomationRule, 'id' | 'name' | 'action'>,
  context: Pick<AutomationContext, 'trigger' | 'occurrence'>,
  execution: AutomationRunExecution,
  now: Date | string = new Date(),
  id?: string
): AutomationRun {
  if (!rule || typeof rule !== 'object') throw new Error('Automation run requires a rule.');
  if (!context || typeof context !== 'object') throw new Error('Automation run requires a trigger context.');
  if (!execution || typeof execution !== 'object') throw new Error('Automation run requires execution details.');
  const { iso, ms } = nowInfo(now);

  const ruleId = cleanInline(rule.id, 80);
  if (!ruleId) throw new Error('Automation run requires a rule id.');
  const ruleName = cleanInline(rule.name, MAX_AUTOMATION_NAME) || 'Untitled rule';
  if (typeof rule.action !== 'string' || !(ACTION_VALUES as string[]).includes(rule.action)) {
    throw new Error('Unsupported automation action "' + String(rule.action) + '".');
  }
  if (typeof context.trigger !== 'string' || !(TRIGGER_VALUES as string[]).includes(context.trigger)) {
    throw new Error('Unsupported automation trigger "' + String(context.trigger) + '".');
  }
  if (typeof execution.status !== 'string' || !(RUN_STATUS_VALUES as string[]).includes(execution.status)) {
    throw new Error('Automation run status must be "success" or "failure".');
  }
  if (typeof execution.summary !== 'string') throw new Error('Automation run summary must be text.');

  let runId: string;
  if (id !== undefined && id !== null) {
    const candidate = typeof id === 'string' ? id.trim() : '';
    if (!RECORD_ID.test(candidate)) throw new Error('Automation run ID is invalid.');
    runId = candidate;
  } else {
    runId = 'run_' + ms.toString(36) + '_' + randomHex8();
  }

  const run: AutomationRun = {
    id: runId,
    ruleId,
    ruleName,
    action: rule.action as AutomationActionType,
    trigger: context.trigger as AutomationTrigger,
    status: execution.status as AutomationRunStatus,
    summary: cleanInline(execution.summary, 500),
    at: iso,
  };
  if (execution.details !== undefined && execution.details !== null) {
    if (typeof execution.details !== 'string') throw new Error('Automation run details must be text.');
    const details = cleanDetails(execution.details, 4000);
    if (details) run.details = details;
  }
  if (context.occurrence !== undefined && context.occurrence !== null) {
    if (!isIsoTimestamp(context.occurrence)) throw new Error('Automation run occurrence must be an ISO timestamp.');
    run.occurrence = new Date(context.occurrence).toISOString();
  }
  if (isIsoTimestamp(execution.startedAt)) run.startedAt = new Date(execution.startedAt).toISOString();
  if (typeof execution.durationMs === 'number' && Number.isFinite(execution.durationMs) && execution.durationMs >= 0) {
    run.durationMs = Math.round(execution.durationMs);
  }
  return run;
}

/** Prepend a clean copy of `run` (newest first), replacing any same-id entry, capped at `max`. */
export function appendAutomationRun(
  data: AutomationRunsData,
  run: AutomationRun,
  max: number = MAX_AUTOMATION_RUNS
): AutomationRunsData {
  if (!data || !Array.isArray(data.runs)) throw new Error('Automation runs data must include a runs array.');
  const clean = sanitizeRun(run);
  if (!clean) throw new Error('Cannot append an invalid automation run.');
  const limit = Number.isFinite(max) ? Math.min(1000, Math.max(1, Math.floor(max))) : MAX_AUTOMATION_RUNS;
  const rest = data.runs.filter((existing) => existing && existing.id !== clean.id);
  return { version: 1, runs: [clean, ...rest].slice(0, limit) };
}

/** Return a copy of `data` with `lastRunAt` raised to the newest matching run completion time. */
export function updateRulesLastRunAt(data: AutomationData, runs: readonly AutomationRun[]): AutomationData {
  const latest = new Map<string, string>();
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run.ruleId !== 'string' || !isIsoTimestamp(run.at)) continue;
    const at = new Date(run.at).toISOString();
    const previous = latest.get(run.ruleId);
    if (!previous || Date.parse(at) > Date.parse(previous)) latest.set(run.ruleId, at);
  }
  const rules = ruleList(data);
  let changed = false;
  const next = rules.map((rule) => {
    const at = latest.get(rule.id);
    if (!at) return rule;
    if (rule.lastRunAt && Date.parse(rule.lastRunAt) >= Date.parse(at)) return rule;
    changed = true;
    return { ...rule, lastRunAt: at };
  });
  return changed ? { version: 1, rules: next } : data;
}

export interface AutomationBatchResult {
  runs: AutomationRun[];
  /** Ids of rules that were disabled or did not match the context, in rule order. */
  skipped: string[];
  /** Human-readable skip reason per skipped rule id (omitted when nothing was skipped). */
  skippedReasons?: Record<string, string>;
}

export interface AutomationRunOptions {
  /** Persisted run history used to skip scheduled occurrences that already succeeded. */
  runs?: readonly AutomationRun[];
  /** Bounded catch-up window for scheduled rules (default AUTOMATION_CATCHUP_WINDOW_MS). */
  catchUpWindowMs?: number;
}

/** True when `runs` already contains a successful scheduled run for `ruleId` + `occurrence`. */
export function hasSuccessfulOccurrence(
  runs: readonly AutomationRun[],
  ruleId: string,
  occurrence: string
): boolean {
  if (!Array.isArray(runs) || typeof ruleId !== 'string' || !ruleId.trim() || !isIsoTimestamp(occurrence)) return false;
  const ruleKey = ruleId.trim();
  const occurrenceId = new Date(occurrence).toISOString();
  return runs.some(
    (run) =>
      run &&
      run.ruleId === ruleKey &&
      run.status === 'success' &&
      typeof run.occurrence === 'string' &&
      isIsoTimestamp(run.occurrence) &&
      new Date(run.occurrence).toISOString() === occurrenceId
  );
}

export interface AutomationRunMergeResult {
  data: AutomationRunsData;
  added: AutomationRun[];
  skipped: Array<{ run: AutomationRun; reason: string }>;
}

/**
 * Merge freshly produced runs into the newest persisted history. A scheduled
 * occurrence that is already recorded as successful in the fresh history is
 * skipped so concurrent runners cannot duplicate it; failed runs do not block
 * appending a retry or a later success for the same occurrence.
 */
export function mergeAutomationRuns(
  history: AutomationRunsData,
  incoming: readonly AutomationRun[],
  max: number = MAX_AUTOMATION_RUNS
): AutomationRunMergeResult {
  if (!history || !Array.isArray(history.runs)) throw new Error('Automation runs data must include a runs array.');
  let data: AutomationRunsData = { version: 1, runs: history.runs.slice() };
  const added: AutomationRun[] = [];
  const skipped: Array<{ run: AutomationRun; reason: string }> = [];
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const run = sanitizeRun(raw);
    if (!run) throw new Error('Cannot append an invalid automation run.');
    if (run.occurrence && hasSuccessfulOccurrence(data.runs, run.ruleId, run.occurrence)) {
      skipped.push({
        run,
        reason: 'Scheduled occurrence ' + run.occurrence + ' is already recorded as successful; duplicate skipped.',
      });
      continue;
    }
    data = appendAutomationRun(data, run, max);
    added.push(run);
  }
  return { data, added, skipped };
}

/**
 * Execute every enabled, matching rule sequentially and capture a run record
 * for each. Executor failures are recorded as failed runs; the batch never
 * throws because of one rule.
 *
 * When `context.trigger === "schedule"`, each schedule rule is checked against
 * its own UTC cron expression first: only the latest occurrence within the
 * bounded catch-up window (and not before `rule.createdAt`) fires, and an
 * occurrence with a successful run in `options.runs` is skipped. Manual
 * dispatch keeps the existing evaluateRule bypass behaviour.
 */
export async function runAutomationRules(
  rules: readonly AutomationRule[],
  context: AutomationContext,
  executor: AutomationExecutor,
  now: Date | string = new Date(),
  options: AutomationRunOptions = {}
): Promise<AutomationBatchResult> {
  const { iso } = nowInfo(now);
  const nowDate = new Date(iso);
  const runs: AutomationRun[] = [];
  const skipped: string[] = [];
  const skippedReasons: Record<string, string> = {};
  const list = Array.isArray(rules) ? rules : [];
  const history = Array.isArray(options?.runs) ? options.runs : [];
  const skip = (ruleId: string, reason: string): void => {
    skipped.push(ruleId);
    skippedReasons[ruleId] = reason;
  };

  for (const rule of list) {
    if (!rule || typeof rule !== 'object') continue;
    let ruleContext = context;
    let occurrence: string | undefined;

    if (context.trigger === 'schedule') {
      if (rule.enabled !== true) {
        skip(rule.id, 'Rule is disabled.');
        continue;
      }
      if (rule.trigger !== 'schedule') {
        const mismatch = evaluateRule(rule, context);
        skip(rule.id, mismatch.reason);
        continue;
      }
      const due = scheduleDueForRule(rule, nowDate, {
        ...(options.catchUpWindowMs !== undefined ? { catchUpWindowMs: options.catchUpWindowMs } : {}),
      });
      if (!due.due || !due.occurrence) {
        skip(rule.id, due.reason ?? 'No due cron occurrence within the catch-up window.');
        continue;
      }
      if (hasSuccessfulOccurrence(history, rule.id, due.occurrence)) {
        skip(
          rule.id,
          'Scheduled occurrence ' + due.occurrence + ' already completed successfully for this rule; duplicate skipped.'
        );
        continue;
      }
      occurrence = due.occurrence;
      ruleContext = { ...context, occurrence };
    }

    const evaluation = evaluateRule(rule, ruleContext);
    if (!evaluation.matched) {
      skip(rule.id, evaluation.reason);
      continue;
    }

    let execution: AutomationRunExecution;
    try {
      const result = await executor(rule, ruleContext);
      if (!result || (result.status !== 'success' && result.status !== 'failure')) {
        execution = { status: 'failure', summary: 'Automation executor returned an invalid status.' };
      } else {
        execution = {
          status: result.status,
          summary: typeof result.summary === 'string' ? result.summary : '',
          ...(typeof result.details === 'string' ? { details: result.details } : {}),
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error';
      execution = { status: 'failure', summary: 'Automation threw an error: ' + message };
    }

    try {
      runs.push(
        createAutomationRun(
          rule,
          { trigger: context.trigger, ...(occurrence ? { occurrence } : {}) },
          execution,
          iso
        )
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      runs.push({
        id: 'run_error_' + runs.length,
        ruleId: cleanInline(rule.id, 80) || 'unknown',
        ruleName: cleanInline(rule.name, MAX_AUTOMATION_NAME) || 'Untitled rule',
        action: 'report',
        trigger: 'manual',
        status: 'failure',
        summary: cleanInline('Automation run could not be recorded: ' + message, 500),
        at: iso,
      });
    }
  }

  const result: AutomationBatchResult = { runs, skipped };
  if (skipped.length > 0) result.skippedReasons = skippedReasons;
  return result;
}
