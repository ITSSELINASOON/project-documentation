/*
 * Scheduled publishing queue helpers for `.docs-cms/schedule.json` (Phase 13).
 *
 * The queue stores the full page content and publish time; an external runner
 * (for example a GitHub Actions workflow) is still required to publish due
 * entries. Nothing in this module commits to GitHub on its own.
 */
import type { ScheduleData, ScheduleEntry } from './models.ts';

export const SCHEDULE_FALLBACK: ScheduleData = { version: 1, entries: [] };

export const MAX_SCHEDULE_PATH = 400;
export const MAX_SCHEDULE_CONTENT = 2_000_000;
export const MAX_SCHEDULE_MESSAGE = 200;

const CONTROL_INLINE = /[\u0000-\u001F\u007F]+/g;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/;
const SCHEDULE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const PAGE_PATH = /^[A-Za-z0-9._\-/]+\.mdx?$/;
const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;
const MAX_SCHEDULE_ERROR = 500;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function cleanInline(value: string): string {
  return value.replace(CONTROL_INLINE, ' ').replace(/\s+/g, ' ').trim();
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value));
}

/** Validate a repo-relative page path for the schedule queue. Returns null when valid. */
export function validateSchedulePath(path: unknown): string | null {
  if (typeof path !== 'string') return 'Page path must be text.';
  const trimmed = path.trim();
  if (!trimmed) return 'Page path is required.';
  if (trimmed.length > MAX_SCHEDULE_PATH) return 'Page path must be ' + MAX_SCHEDULE_PATH + ' characters or fewer.';
  if (trimmed.includes('\\')) return 'Page path must use forward slashes.';
  if (trimmed.startsWith('/')) return 'Page path must be relative to the repository root (no leading slash).';
  if (!PAGE_PATH.test(trimmed)) {
    return 'Page path must be a repo-relative .md or .mdx file using letters, numbers, ".", "_", "-" and "/".';
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return 'Page path must not contain empty, "." or ".." segments.';
  }
  return null;
}

function requirePath(path: unknown): string {
  const problem = validateSchedulePath(path);
  if (problem) throw new Error(problem);
  return (path as string).trim();
}

/** Page content is preserved byte-for-byte; only emptiness and size are validated. */
function requireContent(content: unknown): string {
  if (typeof content !== 'string' || !content.trim()) throw new Error('Scheduled page content is required.');
  if (content.length > MAX_SCHEDULE_CONTENT) {
    throw new Error('Scheduled page content must be ' + MAX_SCHEDULE_CONTENT + ' characters or fewer.');
  }
  return content;
}

function requireMessage(message: unknown): string {
  if (typeof message !== 'string') throw new Error('Schedule message is required.');
  const cleaned = cleanInline(message);
  if (!cleaned) throw new Error('Schedule message is required.');
  if (cleaned.length > MAX_SCHEDULE_MESSAGE) {
    throw new Error('Schedule message must be ' + MAX_SCHEDULE_MESSAGE + ' characters or fewer.');
  }
  return cleaned;
}

function requireHandle(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(label + ' is required.');
  const cleaned = cleanInline(value).replace(/^@+/, '');
  if (!cleaned) throw new Error(label + ' is required.');
  if (/\s/.test(cleaned)) throw new Error(label + ' must not contain spaces.');
  if (cleaned.length > 100) throw new Error(label + ' must be 100 characters or fewer.');
  return cleaned;
}

function parsePublishAt(value: unknown, label: string): { iso: string; ms: number } {
  if (typeof value !== 'string' || !isIsoTimestamp(value.trim())) {
    throw new Error(label + ' must be an ISO timestamp (for example 2026-12-18T15:00:00.000Z).');
  }
  const ms = Date.parse(value.trim());
  return { iso: new Date(ms).toISOString(), ms };
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(label + ' must be text.');
  const id = value.trim();
  if (!SCHEDULE_ID.test(id)) {
    throw new Error(
      label + ' must start with a letter or number and use only letters, numbers, ".", "_" or "-" (maximum 80 characters).'
    );
  }
  return id;
}

function normalizeEntry(raw: unknown, index: number): ScheduleEntry {
  const label = 'Schedule entry #' + (index + 1);
  if (!isPlainObject(raw)) throw new Error(label + ' must be an object.');
  const id = requireId(raw.id, label + ' ID');
  let path: string;
  try {
    path = requirePath(raw.path);
  } catch (err) {
    throw new Error('Schedule entry "' + id + '": ' + (err instanceof Error ? err.message : String(err)));
  }
  const content = requireContent(raw.content);
  const message = requireMessage(raw.message);
  const publishAt = parsePublishAt(raw.publishAt, 'Schedule entry "' + id + '" publishAt');
  let createdBy: string;
  try {
    createdBy = requireHandle(raw.createdBy, 'Created-by login');
  } catch (err) {
    throw new Error('Schedule entry "' + id + '": ' + (err instanceof Error ? err.message : String(err)));
  }
  if (!isIsoTimestamp(raw.createdAt)) throw new Error('Schedule entry "' + id + '" createdAt must be an ISO timestamp.');
  const createdAt = new Date(raw.createdAt).toISOString();
  const entry: ScheduleEntry = { id, path, content, message, publishAt: publishAt.iso, createdBy, createdAt };

  // Runner-owned fields (see ScheduleEntry in models.ts) are preserved when valid.
  if (raw.expectedSha === null) entry.expectedSha = null;
  else if (raw.expectedSha !== undefined) {
    if (typeof raw.expectedSha !== 'string' || !SHA_PATTERN.test(raw.expectedSha.trim())) {
      throw new Error('Schedule entry "' + id + '" expectedSha must be a hexadecimal blob SHA or null.');
    }
    entry.expectedSha = raw.expectedSha.trim();
  }
  if (raw.lastError !== undefined && raw.lastError !== null) {
    if (typeof raw.lastError !== 'string') throw new Error('Schedule entry "' + id + '" lastError must be text.');
    const lastError = cleanInline(raw.lastError).slice(0, MAX_SCHEDULE_ERROR).trim();
    if (lastError) entry.lastError = lastError;
  }
  if (raw.attempts !== undefined && raw.attempts !== null) {
    if (typeof raw.attempts !== 'number' || !Number.isSafeInteger(raw.attempts) || raw.attempts < 0) {
      throw new Error('Schedule entry "' + id + '" attempts must be a non-negative whole number.');
    }
    entry.attempts = raw.attempts;
  }
  return entry;
}

/**
 * Validate `.docs-cms/schedule.json`. The envelope and entries are strict:
 * corrupt files throw instead of being silently overwritten. Ids and paths
 * must be unique within the queue.
 */
export function validateScheduleData(value: unknown): ScheduleData {
  if (!isPlainObject(value)) throw new Error('Schedule data must be a JSON object.');
  if (value.version !== 1) throw new Error('Schedule data has an unsupported version (expected 1).');
  if (!Array.isArray(value.entries)) throw new Error('Schedule data must include an entries array.');

  const ids = new Set<string>();
  const paths = new Set<string>();
  const entries: ScheduleEntry[] = [];
  value.entries.forEach((raw, index) => {
    const entry = normalizeEntry(raw, index);
    if (ids.has(entry.id)) throw new Error('Schedule data contains duplicate entry id "' + entry.id + '".');
    if (paths.has(entry.path)) throw new Error('Schedule data contains more than one entry for "' + entry.path + '".');
    ids.add(entry.id);
    paths.add(entry.path);
    entries.push(entry);
  });
  return { version: 1, entries };
}

export interface ScheduleEntryInput {
  id?: string;
  path: string;
  content: string;
  message: string;
  publishAt: string;
  createdBy: string;
  /** Blob SHA the page had when scheduled; null for a new page. */
  expectedSha?: string | null;
}

export interface ScheduleSummary {
  total: number;
  due: number;
  upcoming: number;
  /** Earliest upcoming publishAt (ISO), or null when nothing is scheduled. */
  nextPublishAt: string | null;
}

/**
 * Queue a page for publishing. Rejects publishAt in the past, duplicate paths
 * and duplicate ids. Passing `now` makes validation and timestamps deterministic.
 */
export function addScheduleEntry(
  data: ScheduleData,
  input: ScheduleEntryInput,
  now: Date | string = new Date(),
  id?: string
): ScheduleData {
  if (!input || typeof input !== 'object') throw new Error('Schedule entry details are required.');
  if (!data || !Array.isArray(data.entries)) throw new Error('Schedule data must include an entries array.');
  const { iso, ms } = nowInfo(now);

  const path = requirePath(input.path);
  if (data.entries.some((entry) => entry.path === path)) {
    throw new Error('A schedule entry already exists for "' + path + '".');
  }
  const content = requireContent(input.content);
  const message = requireMessage(input.message);
  const createdBy = requireHandle(input.createdBy, 'Created-by login');
  const publishAt = parsePublishAt(input.publishAt, 'Publish time');
  if (publishAt.ms < ms) throw new Error('Publish time cannot be in the past.');
  let expectedSha: string | null | undefined;
  if (input.expectedSha === null) expectedSha = null;
  else if (input.expectedSha !== undefined) {
    if (typeof input.expectedSha !== 'string' || !SHA_PATTERN.test(input.expectedSha.trim())) {
      throw new Error('Expected page SHA must be a hexadecimal blob SHA or null.');
    }
    expectedSha = input.expectedSha.trim();
  }

  const existingIds = new Set(data.entries.map((entry) => entry.id));
  const explicit = id !== undefined ? id : input.id;
  let entryId: string;
  if (explicit !== undefined && explicit !== null) {
    entryId = requireId(explicit, 'Schedule entry ID');
    if (existingIds.has(entryId)) throw new Error('Schedule entry "' + entryId + '" already exists.');
  } else {
    entryId = '';
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = 'sch_' + ms.toString(36) + '_' + randomHex8();
      if (!existingIds.has(candidate)) {
        entryId = candidate;
        break;
      }
    }
    if (!entryId) throw new Error('Could not generate a unique schedule entry id. Please try again.');
  }

  const entry: ScheduleEntry = {
    id: entryId,
    path,
    content,
    message,
    publishAt: publishAt.iso,
    createdBy,
    createdAt: iso,
    ...(expectedSha !== undefined ? { expectedSha } : {}),
  };
  return { version: 1, entries: [...data.entries, entry] };
}

export function removeScheduleEntry(data: ScheduleData, id: string): ScheduleData {
  const key = typeof id === 'string' ? id.trim() : '';
  const entries = Array.isArray(data.entries) ? data.entries : [];
  return { version: 1, entries: entries.filter((entry) => entry.id !== key) };
}

function entryTime(entry: ScheduleEntry): number {
  const ms = Date.parse(entry?.publishAt ?? '');
  return Number.isFinite(ms) ? ms : Number.NaN;
}

/** Entries whose publishAt is at or before `now`, earliest first. */
export function dueScheduleEntries(entries: readonly ScheduleEntry[], now: Date | string = new Date()): ScheduleEntry[] {
  const { ms } = nowInfo(now);
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry) => entryTime(entry) <= ms)
    .sort((a, b) => entryTime(a) - entryTime(b) || a.id.localeCompare(b.id));
}

/** Entries whose publishAt is strictly after `now`, earliest first. */
export function upcomingScheduleEntries(
  entries: readonly ScheduleEntry[],
  now: Date | string = new Date()
): ScheduleEntry[] {
  const { ms } = nowInfo(now);
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry) => entryTime(entry) > ms)
    .sort((a, b) => entryTime(a) - entryTime(b) || a.id.localeCompare(b.id));
}

export function scheduleSummary(
  entries: readonly ScheduleEntry[] | ScheduleData,
  now: Date | string = new Date()
): ScheduleSummary {
  const { ms } = nowInfo(now);
  const list: readonly ScheduleEntry[] = Array.isArray(entries) ? entries : Array.isArray(entries?.entries) ? entries.entries : [];
  let due = 0;
  let upcoming = 0;
  let nextMs: number | null = null;
  for (const entry of list) {
    const at = entryTime(entry);
    if (!Number.isFinite(at)) continue;
    if (at <= ms) due += 1;
    else {
      upcoming += 1;
      if (nextMs === null || at < nextMs) nextMs = at;
    }
  }
  return {
    total: list.length,
    due,
    upcoming,
    nextPublishAt: nextMs === null ? null : new Date(nextMs).toISOString(),
  };
}
