/*
 * Activity log helpers (Phase 12).
 *
 * Events live in `.docs-cms/activity.json` and are written through the guarded
 * CmsStore commit path. This module is pure except for `recordActivity`, which
 * only talks to the injected store (no direct network access here).
 */
import { CMS_PATHS, MAX_ACTIVITY_EVENTS } from './models.ts';
import type { ActivityData, ActivityEvent, ActivityType } from './models.ts';
import type { CmsStore, UpdateResult } from './store.ts';

/** Human labels for every supported activity type; also acts as the runtime allow-list. */
export const ACTIVITY_TYPE_LABELS: Record<ActivityType, string> = {
  'document.created': 'Document created',
  'document.edited': 'Document edited',
  'document.deleted': 'Document deleted',
  'document.restored': 'Document restored',
  'asset.uploaded': 'Asset uploaded',
  'asset.replaced': 'Asset replaced',
  'asset.deleted': 'Asset deleted',
  'asset.restored': 'Asset restored',
  'project.settings_changed': 'Project settings changed',
  'review.created': 'Review requested',
  'review.approved': 'Review approved',
  'review.rejected': 'Review rejected',
  'review.changes_requested': 'Changes requested',
  'comment.created': 'Comment added',
  'comment.resolved': 'Comment resolved',
  'template.saved': 'Template saved',
  'template.deleted': 'Template deleted',
  'snippet.saved': 'Snippet saved',
  'snippet.deleted': 'Snippet deleted',
  'block.saved': 'Block saved',
  'block.deleted': 'Block deleted',
  'redirect.saved': 'Redirect saved',
  'deployment.published': 'Deployment published',
  'permission.changed': 'Permissions changed',
  'automation.executed': 'Automation executed',
  'schedule.queued': 'Publish scheduled',
  'import.completed': 'Import completed',
  'export.generated': 'Export generated',
  'restore.completed': 'Restore completed',
};

export const ACTIVITY_TYPES: ActivityType[] = Object.keys(ACTIVITY_TYPE_LABELS) as ActivityType[];

const ACTIVITY_VERBS: Record<ActivityType, string> = {
  'document.created': 'created',
  'document.edited': 'edited',
  'document.deleted': 'deleted',
  'document.restored': 'restored',
  'asset.uploaded': 'uploaded',
  'asset.replaced': 'replaced',
  'asset.deleted': 'deleted',
  'asset.restored': 'restored',
  'project.settings_changed': 'updated project settings',
  'review.created': 'requested a review for',
  'review.approved': 'approved a review for',
  'review.rejected': 'rejected a review for',
  'review.changes_requested': 'requested changes to',
  'comment.created': 'commented on',
  'comment.resolved': 'resolved a comment on',
  'template.saved': 'saved template',
  'template.deleted': 'deleted template',
  'snippet.saved': 'saved snippet',
  'snippet.deleted': 'deleted snippet',
  'block.saved': 'saved block',
  'block.deleted': 'deleted block',
  'redirect.saved': 'saved redirect',
  'deployment.published': 'published deployment',
  'permission.changed': 'changed permissions',
  'automation.executed': 'ran automation',
  'schedule.queued': 'scheduled publishing for',
  'import.completed': 'completed import',
  'export.generated': 'generated export',
  'restore.completed': 'completed restore',
};

export const ACTIVITY_FALLBACK: ActivityData = { version: 1, events: [] };

export const MAX_ACTIVITY_SUMMARY = 500;
const MAX_ACTIVITY_METADATA_KEYS = 24;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/;
const SAFE_EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const METADATA_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;

/** Metadata keys that could leak credentials are dropped, never persisted. */
const SECRET_METADATA_KEY =
  /token|secret|password|passwd|pwd|api[-_]?key|private[-_]?key|authorization|cookie|credential|session|signature/i;

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Collapse control characters/whitespace to single spaces, trim, and cap length. */
function cleanInline(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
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

function cleanCommitSha(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const sha = value.trim();
  return SHA_PATTERN.test(sha) ? sha.toLowerCase() : undefined;
}

function sanitizeMetadata(value: unknown): Record<string, string | number | boolean | null> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  let count = 0;
  for (const key of Object.keys(value)) {
    if (count >= MAX_ACTIVITY_METADATA_KEYS) break;
    if (!METADATA_KEY.test(key) || RESERVED_KEYS.has(key) || SECRET_METADATA_KEY.test(key)) continue;
    const raw = value[key];
    if (typeof raw === 'string') {
      out[key] = cleanInline(raw, 500);
    } else if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) continue;
      out[key] = raw;
    } else if (typeof raw === 'boolean' || raw === null) {
      out[key] = raw;
    } else {
      continue; // nested objects/arrays are never stored
    }
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/** Returns a clean copy of a single event, or null when it is malformed/unsupported. */
function sanitizeEvent(raw: unknown): ActivityEvent | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.type !== 'string' || !hasOwn(ACTIVITY_TYPE_LABELS, raw.type)) return null;
  const type = raw.type as ActivityType;
  if (typeof raw.id !== 'string') return null;
  const id = raw.id.trim();
  if (!SAFE_EVENT_ID.test(id)) return null;
  if (!isIsoTimestamp(raw.at)) return null;

  const actor = cleanInline(raw.actor, 100) || 'unknown';
  const summary = cleanInline(raw.summary, MAX_ACTIVITY_SUMMARY);
  const event: ActivityEvent = { id, type, actor, at: new Date(raw.at).toISOString(), summary };
  const targetPath = cleanInline(raw.targetPath, 400);
  if (targetPath) event.targetPath = targetPath;
  const commitSha = cleanCommitSha(raw.commitSha);
  if (commitSha) event.commitSha = commitSha;
  const metadata = sanitizeMetadata(raw.metadata);
  if (metadata) event.metadata = metadata;
  return event;
}

/**
 * Validate `.docs-cms/activity.json`. Envelope shape is strict; malformed
 * events are dropped (the log is non-critical) and duplicate ids keep the
 * first (newest-first) occurrence.
 */
export function validateActivityData(value: unknown): ActivityData {
  if (!isPlainObject(value)) throw new Error('Activity data must be a JSON object.');
  if (value.version !== 1) throw new Error('Activity data has an unsupported version (expected 1).');
  if (!Array.isArray(value.events)) throw new Error('Activity data must include an events array.');

  const seen = new Set<string>();
  const events: ActivityEvent[] = [];
  for (const raw of value.events) {
    const event = sanitizeEvent(raw);
    if (!event || seen.has(event.id)) continue;
    seen.add(event.id);
    events.push(event);
    if (events.length >= MAX_ACTIVITY_EVENTS) break;
  }
  return { version: 1, events };
}

export interface ActivityEventInput {
  type: ActivityType;
  summary: string;
  targetPath?: string;
  commitSha?: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export function createActivityEvent(
  input: ActivityEventInput,
  actor: string,
  now: Date | string = new Date(),
  id?: string
): ActivityEvent {
  if (!input || typeof input !== 'object') throw new Error('Activity event details are required.');
  if (typeof input.type !== 'string' || !hasOwn(ACTIVITY_TYPE_LABELS, input.type)) {
    throw new Error('Unsupported activity type: "' + String(input.type) + '".');
  }
  if (typeof input.summary !== 'string') throw new Error('Activity summary must be text.');
  const { iso, ms } = nowInfo(now);
  const type = input.type as ActivityType;

  let eventId: string;
  if (id !== undefined && id !== null) {
    const candidate = typeof id === 'string' ? id.trim() : '';
    if (!SAFE_EVENT_ID.test(candidate)) {
      throw new Error(
        'Activity event ID must start with a letter or number and use only letters, numbers, ".", "_", ":" or "-" (maximum 120 characters).'
      );
    }
    eventId = candidate;
  } else {
    eventId = 'act_' + ms.toString(36) + '_' + randomHex8();
  }

  const event: ActivityEvent = {
    id: eventId,
    type,
    actor: cleanInline(actor, 100) || 'unknown',
    at: iso,
    summary: cleanInline(input.summary, MAX_ACTIVITY_SUMMARY),
  };
  const targetPath = cleanInline(input.targetPath, 400);
  if (targetPath) event.targetPath = targetPath;
  const commitSha = cleanCommitSha(input.commitSha);
  if (commitSha) event.commitSha = commitSha;
  const metadata = sanitizeMetadata(input.metadata);
  if (metadata) event.metadata = metadata;
  return event;
}

/** Prepend a clean copy of `event` (newest first), replacing any same-id entry, capped at `max`. */
export function appendActivityEvent(
  data: ActivityData,
  event: ActivityEvent,
  max: number = MAX_ACTIVITY_EVENTS
): ActivityData {
  if (!data || !Array.isArray(data.events)) throw new Error('Activity data must include an events array.');
  const clean = sanitizeEvent(event);
  if (!clean) throw new Error('Cannot append an invalid activity event.');
  const limit = Number.isFinite(max) ? Math.min(1000, Math.max(1, Math.floor(max))) : MAX_ACTIVITY_EVENTS;
  const rest = data.events.filter((existing) => existing && existing.id !== clean.id);
  return { version: 1, events: [clean, ...rest].slice(0, limit) };
}

/** One-line human description: "alice edited src/x.mdx: Fixed typo (1a2b3c4)". */
export function activityDescription(event: ActivityEvent): string {
  const actor = cleanInline(event.actor, 100) || 'unknown';
  const verb = (ACTIVITY_VERBS as Record<string, string>)[event.type] ?? String(event.type);
  let text = actor + ' ' + verb;
  if (event.targetPath) text += ' ' + event.targetPath;
  if (event.summary) text += ': ' + event.summary;
  if (event.commitSha) text += ' (' + event.commitSha.slice(0, 7) + ')';
  return text;
}

export interface ActivityFilter {
  type?: ActivityType | ActivityType[];
  actor?: string;
  /** Exact path match, or a prefix match when the value ends with "/". */
  targetPath?: string;
  limit?: number;
}

export function filterActivity(events: readonly ActivityEvent[], filter: ActivityFilter = {}): ActivityEvent[] {
  if (!Array.isArray(events)) return [];
  const types = filter.type === undefined ? [] : Array.isArray(filter.type) ? filter.type : [filter.type];
  const typeSet = new Set<string>(types);
  const actor = cleanInline(filter.actor, 100).toLowerCase();
  const target = typeof filter.targetPath === 'string' ? filter.targetPath.trim() : '';
  const prefix = target.endsWith('/');

  const matched = events.filter((event) => {
    if (!event || typeof event !== 'object') return false;
    if (typeSet.size > 0 && !typeSet.has(event.type)) return false;
    if (actor && cleanInline(event.actor, 100).toLowerCase() !== actor) return false;
    if (target) {
      const path = event.targetPath ?? '';
      if (prefix ? !path.startsWith(target) : path !== target) return false;
    }
    return true;
  });

  if (typeof filter.limit === 'number' && Number.isFinite(filter.limit)) {
    return matched.slice(0, Math.max(0, Math.floor(filter.limit)));
  }
  return matched;
}

export interface ActivitySummaryOptions {
  /** Only count events newer than this many days, relative to `now`. */
  days?: number;
  now?: Date | string;
}

export interface ActivitySummary {
  total: number;
  byType: Partial<Record<ActivityType, number>>;
  /** ISO cutoff when a day window was applied, otherwise null. */
  since: string | null;
}

export function activitySummary(events: readonly ActivityEvent[], options: ActivitySummaryOptions = {}): ActivitySummary {
  const list: readonly ActivityEvent[] = Array.isArray(events) ? events : [];
  let sinceMs: number | null = null;
  let since: string | null = null;
  if (typeof options.days === 'number' && Number.isFinite(options.days) && options.days > 0) {
    const { ms } = nowInfo(options.now ?? new Date());
    sinceMs = ms - options.days * 86400000;
    since = new Date(sinceMs).toISOString();
  }
  const byType: Partial<Record<ActivityType, number>> = {};
  let total = 0;
  for (const event of list) {
    if (!event || typeof event.type !== 'string') continue;
    if (sinceMs !== null) {
      const at = Date.parse(event.at);
      if (Number.isNaN(at) || at < sinceMs) continue;
    }
    byType[event.type] = (byType[event.type] ?? 0) + 1;
    total += 1;
  }
  return { total, byType, since };
}

/**
 * Best-effort append into `.docs-cms/activity.json` through the guarded
 * CmsStore path. Callers should catch failures; the activity log must never
 * block the primary mutation that produced the event.
 */
export async function recordActivity(
  store: CmsStore,
  event: ActivityEvent,
  options: { maxAttempts?: number } = {}
): Promise<UpdateResult<ActivityData>> {
  return store.updateJson(
    CMS_PATHS.activity,
    ACTIVITY_FALLBACK,
    validateActivityData,
    (current) => ({ next: appendActivityEvent(current, event), message: 'chore(cms): record activity' }),
    options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}
  );
}
