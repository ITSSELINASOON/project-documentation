/*
 * Pure revision logic for the documentation CMS.
 *
 * Revisions are read from GitHub (the source of truth), compared in the
 * browser, and restored through the normal guarded commit path. Nothing in
 * this module performs I/O, touches the DOM or forces a branch update.
 */
import { splitPage, readMeta, parseFrontmatter } from '../editor/frontmatter.ts';
import { stableStringify } from '../editor/types.ts';
import type { PageMeta } from '../editor/types.ts';
import type { CommitRequest } from '../editor/github.ts';

/* ------------------------------------------------------------- line diffs */

export interface RevisionTarget {
  path: string;
  sha: string;
  text: string;
}

export type DiffType = 'equal' | 'added' | 'removed';

export interface WordDiffToken {
  type: DiffType;
  text: string;
}

export interface DiffRow {
  type: DiffType;
  /** 1-based line number in the base (older) text, or null for added lines. */
  baseLine: number | null;
  /** 1-based line number in the current (newer) text, or null for removed lines. */
  currentLine: number | null;
  text: string;
  /**
   * Word-level tokens for lines paired as a modification. Removed rows carry
   * only equal/removed tokens; added rows carry only equal/added tokens, so
   * joining token text always reproduces `text`.
   */
  words?: WordDiffToken[];
}

export interface SideBySideRow {
  left: { line: number; text: string; type: 'equal' | 'removed' | 'empty' };
  right: { line: number; text: string; type: 'equal' | 'added' | 'empty' };
  kind: 'equal' | 'change' | 'add' | 'remove';
}

export interface UnifiedDiffLine {
  type: 'hunk' | 'equal' | 'added' | 'removed';
  text: string;
  baseLine: number | null;
  currentLine: number | null;
}

export interface WordChange {
  baseLine: number;
  currentLine: number;
  tokens: WordDiffToken[];
}

export interface DiffStats {
  /** Every added row, including the new side of paired modifications. */
  added: number;
  /** Every removed row, including the old side of paired modifications. */
  removed: number;
  /** Removed/added row pairs treated as modified lines. */
  modified: number;
}

export interface RevisionComparison {
  unified: UnifiedDiffLine[];
  sideBySide: SideBySideRow[];
  stats: DiffStats;
  wordChanges: WordChange[];
}

export type SequenceEditType = DiffType;

interface EditOp {
  type: DiffType;
  aIndex: number | null;
  bIndex: number | null;
}

/** Normalize CRLF/CR to LF and split into lines without a phantom trailing empty line. */
function splitLines(text: string): string[] {
  if (typeof text !== 'string' || text === '') return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** LCS lengths of a[alo..ahi) against every prefix of b[blo..bhi). */
function lcsForward(
  a: readonly string[],
  alo: number,
  ahi: number,
  b: readonly string[],
  blo: number,
  bhi: number
): Uint32Array {
  const m = bhi - blo;
  let prev = new Uint32Array(m + 1);
  let curr = new Uint32Array(m + 1);
  for (let i = alo; i < ahi; i += 1) {
    const line = a[i];
    curr[0] = 0;
    for (let j = 0; j < m; j += 1) {
      if (line === b[blo + j]) {
        curr[j + 1] = prev[j] + 1;
      } else {
        const up = prev[j + 1];
        const left = curr[j];
        curr[j + 1] = up >= left ? up : left;
      }
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev;
}

/** LCS lengths of a[alo..ahi) against every suffix b[blo+j..bhi). */
function lcsBackward(
  a: readonly string[],
  alo: number,
  ahi: number,
  b: readonly string[],
  blo: number,
  bhi: number
): Uint32Array {
  const m = bhi - blo;
  let next = new Uint32Array(m + 1);
  let curr = new Uint32Array(m + 1);
  for (let i = ahi - 1; i >= alo; i -= 1) {
    const line = a[i];
    curr[m] = 0;
    for (let j = m - 1; j >= 0; j -= 1) {
      if (line === b[blo + j]) {
        curr[j] = next[j + 1] + 1;
      } else {
        const down = next[j];
        const right = curr[j + 1];
        curr[j] = down >= right ? down : right;
      }
    }
    const swap = next;
    next = curr;
    curr = swap;
  }
  return next;
}

/**
 * Hirschberg's linear-space LCS diff: O(n*m) time, O(min(n,m)) working memory
 * plus prefix/suffix trimming so typical edits stay fast on 2000+ line files.
 */
function hirschberg(
  a: readonly string[],
  alo: number,
  ahi: number,
  b: readonly string[],
  blo: number,
  bhi: number,
  out: EditOp[]
): void {
  while (alo < ahi && blo < bhi && a[alo] === b[blo]) {
    out.push({ type: 'equal', aIndex: alo, bIndex: blo });
    alo += 1;
    blo += 1;
  }
  let suffix = 0;
  while (ahi > alo && bhi > blo && a[ahi - 1] === b[bhi - 1]) {
    ahi -= 1;
    bhi -= 1;
    suffix += 1;
  }

  const n = ahi - alo;
  const m = bhi - blo;

  if (n === 0) {
    for (let j = blo; j < bhi; j += 1) out.push({ type: 'added', aIndex: null, bIndex: j });
  } else if (m === 0) {
    for (let i = alo; i < ahi; i += 1) out.push({ type: 'removed', aIndex: i, bIndex: null });
  } else if (n === 1) {
    const target = a[alo];
    let match = -1;
    for (let j = blo; j < bhi; j += 1) {
      if (b[j] === target) {
        match = j;
        break;
      }
    }
    if (match === -1) {
      out.push({ type: 'removed', aIndex: alo, bIndex: null });
      for (let j = blo; j < bhi; j += 1) out.push({ type: 'added', aIndex: null, bIndex: j });
    } else {
      for (let j = blo; j < match; j += 1) out.push({ type: 'added', aIndex: null, bIndex: j });
      out.push({ type: 'equal', aIndex: alo, bIndex: match });
      for (let j = match + 1; j < bhi; j += 1) out.push({ type: 'added', aIndex: null, bIndex: j });
    }
  } else if (m === 1) {
    const target = b[blo];
    let match = -1;
    for (let i = alo; i < ahi; i += 1) {
      if (a[i] === target) {
        match = i;
        break;
      }
    }
    if (match === -1) {
      for (let i = alo; i < ahi; i += 1) out.push({ type: 'removed', aIndex: i, bIndex: null });
      out.push({ type: 'added', aIndex: null, bIndex: blo });
    } else {
      for (let i = alo; i < match; i += 1) out.push({ type: 'removed', aIndex: i, bIndex: null });
      out.push({ type: 'equal', aIndex: match, bIndex: blo });
      for (let i = match + 1; i < ahi; i += 1) out.push({ type: 'removed', aIndex: i, bIndex: null });
    }
  } else {
    const mid = alo + (n >> 1);
    const left = lcsForward(a, alo, mid, b, blo, bhi);
    const right = lcsBackward(a, mid, ahi, b, blo, bhi);
    let bestK = 0;
    let best = -1;
    for (let k = 0; k <= m; k += 1) {
      const value = left[k] + right[k];
      if (value > best) {
        best = value;
        bestK = k;
      }
    }
    hirschberg(a, alo, mid, b, blo, blo + bestK, out);
    hirschberg(a, mid, ahi, b, blo + bestK, bhi, out);
  }

  for (let k = 0; k < suffix; k += 1) {
    out.push({ type: 'equal', aIndex: ahi + k, bIndex: bhi + k });
  }
}

function diffSequences(a: readonly string[], b: readonly string[]): EditOp[] {
  const out: EditOp[] = [];
  if (a.length === 0 && b.length === 0) return out;
  hirschberg(a, 0, a.length, b, 0, b.length, out);
  return out;
}

const WORD_TOKEN_RE = /\s+|[\p{L}\p{N}\p{M}_]+|[\s\S]/gu;

/**
 * Word-level token diff. Tokens are whitespace runs, word/number runs or single
 * other characters; equal/removed tokens concatenate to baseText and
 * equal/added tokens concatenate to currentText.
 */
export function diffWords(baseText: string, currentText: string): WordDiffToken[] {
  const base = typeof baseText === 'string' ? baseText : '';
  const current = typeof currentText === 'string' ? currentText : '';
  if (base === current) return base === '' ? [] : [{ type: 'equal', text: base }];
  const a = base.match(WORD_TOKEN_RE) ?? [];
  const b = current.match(WORD_TOKEN_RE) ?? [];
  const ops = diffSequences(a, b);
  const tokens: WordDiffToken[] = [];
  for (const op of ops) {
    const text = op.type === 'added' ? (op.bIndex === null ? '' : b[op.bIndex]) : op.aIndex === null ? '' : a[op.aIndex];
    if (!text) continue;
    const last = tokens[tokens.length - 1];
    if (last && last.type === op.type) last.text += text;
    else tokens.push({ type: op.type, text });
  }
  return tokens;
}

function projectTokens(tokens: WordDiffToken[], side: 'removed' | 'added'): WordDiffToken[] {
  const drop: DiffType = side === 'removed' ? 'added' : 'removed';
  const projected: WordDiffToken[] = [];
  for (const token of tokens) {
    if (token.type === drop) continue;
    const last = projected[projected.length - 1];
    if (last && last.type === token.type) last.text += token.text;
    else projected.push({ type: token.type, text: token.text });
  }
  return projected;
}

interface LineDiffResult {
  rows: DiffRow[];
  wordChanges: WordChange[];
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
}

function computeLineDiff(baseText: string, currentText: string): LineDiffResult {
  const base = splitLines(baseText);
  const current = splitLines(currentText);
  const ops = diffSequences(base, current);
  const rows: DiffRow[] = [];
  for (const op of ops) {
    if (op.type === 'equal') {
      const index = op.aIndex as number;
      rows.push({ type: 'equal', baseLine: index + 1, currentLine: (op.bIndex as number) + 1, text: base[index] });
    } else if (op.type === 'removed') {
      const index = op.aIndex as number;
      rows.push({ type: 'removed', baseLine: index + 1, currentLine: null, text: base[index] });
    } else {
      const index = op.bIndex as number;
      rows.push({ type: 'added', baseLine: null, currentLine: index + 1, text: current[index] });
    }
  }

  const wordChanges: WordChange[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;
  let i = 0;
  while (i < rows.length) {
    if (rows[i].type === 'equal') {
      i += 1;
      continue;
    }
    let end = i;
    while (end < rows.length && rows[end].type !== 'equal') end += 1;
    const removed: DiffRow[] = [];
    const added: DiffRow[] = [];
    for (let k = i; k < end; k += 1) {
      if (rows[k].type === 'removed') {
        removed.push(rows[k]);
        removedCount += 1;
      } else {
        added.push(rows[k]);
        addedCount += 1;
      }
    }
    const pairs = Math.min(removed.length, added.length);
    for (let p = 0; p < pairs; p += 1) {
      const oldRow = removed[p];
      const newRow = added[p];
      const tokens = diffWords(oldRow.text, newRow.text);
      oldRow.words = projectTokens(tokens, 'removed');
      newRow.words = projectTokens(tokens, 'added');
      wordChanges.push({
        baseLine: oldRow.baseLine as number,
        currentLine: newRow.currentLine as number,
        tokens,
      });
      modifiedCount += 1;
    }
    i = end;
  }

  return { rows, wordChanges, addedCount, removedCount, modifiedCount };
}

/**
 * Line diff between two texts. Added/removed rows inside the same change block
 * are paired in order and annotated with `words`; unpaired rows stay pure
 * additions/removals. Both texts are CRLF-normalized before comparison.
 */
export function diffLines(baseText: string, currentText: string): DiffRow[] {
  return computeLineDiff(baseText, currentText).rows;
}

interface RowRange {
  start: number;
  end: number;
}

function normalizeContext(contextLines: number | undefined, fallback: number): number {
  if (contextLines === undefined) return fallback;
  if (typeof contextLines !== 'number' || !Number.isFinite(contextLines)) return fallback;
  return Math.max(0, Math.floor(contextLines));
}

/** Hunk ranges over diff rows: change blocks padded with context, merged when touching. */
function computeHunks(rows: DiffRow[], context: number): RowRange[] {
  const ranges: RowRange[] = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].type === 'equal') {
      i += 1;
      continue;
    }
    let blockEnd = i;
    while (blockEnd + 1 < rows.length && rows[blockEnd + 1].type !== 'equal') blockEnd += 1;
    const start = Math.max(0, i - context);
    const end = Math.min(rows.length - 1, blockEnd + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      if (end > last.end) last.end = end;
    } else {
      ranges.push({ start, end });
    }
    i = blockEnd + 1;
  }
  return ranges;
}

function buildSideBySideRows(rows: DiffRow[], context: number | undefined): SideBySideRow[] {
  const ranges: RowRange[] =
    context === undefined ? [{ start: 0, end: rows.length - 1 }] : computeHunks(rows, context);
  const out: SideBySideRow[] = [];
  for (const range of ranges) {
    let i = range.start;
    while (i <= range.end) {
      const row = rows[i];
      if (row.type === 'equal') {
        out.push({
          left: { line: row.baseLine as number, text: row.text, type: 'equal' },
          right: { line: row.currentLine as number, text: row.text, type: 'equal' },
          kind: 'equal',
        });
        i += 1;
        continue;
      }
      let end = i;
      while (end + 1 <= range.end && rows[end + 1].type !== 'equal') end += 1;
      const removed: DiffRow[] = [];
      const added: DiffRow[] = [];
      for (let k = i; k <= end; k += 1) {
        if (rows[k].type === 'removed') removed.push(rows[k]);
        else added.push(rows[k]);
      }
      const count = Math.max(removed.length, added.length);
      for (let p = 0; p < count; p += 1) {
        const leftRow = removed[p];
        const rightRow = added[p];
        const left: SideBySideRow['left'] = leftRow
          ? { line: leftRow.baseLine as number, text: leftRow.text, type: 'removed' }
          : { line: 0, text: '', type: 'empty' };
        const right: SideBySideRow['right'] = rightRow
          ? { line: rightRow.currentLine as number, text: rightRow.text, type: 'added' }
          : { line: 0, text: '', type: 'empty' };
        out.push({
          left,
          right,
          kind: leftRow && rightRow ? 'change' : leftRow ? 'remove' : 'add',
        });
      }
      i = end + 1;
    }
  }
  return out;
}

/**
 * Side-by-side rows for a full-file view. When contextLines is supplied,
 * unchanged rows farther than that many lines from a change are omitted; line
 * numbers always refer to the full files. Empty cells use line 0.
 */
export function buildSideBySideDiff(
  baseText: string,
  currentText: string,
  contextLines?: number
): SideBySideRow[] {
  const diff = computeLineDiff(baseText, currentText);
  const context = contextLines === undefined ? undefined : normalizeContext(contextLines, 3);
  return buildSideBySideRows(diff.rows, context);
}

function buildUnifiedFromRows(rows: DiffRow[], context: number): UnifiedDiffLine[] {
  const ranges = computeHunks(rows, context);
  if (!ranges.length) return [];
  const baseBefore = new Int32Array(rows.length + 1);
  const currentBefore = new Int32Array(rows.length + 1);
  for (let i = 0; i < rows.length; i += 1) {
    baseBefore[i + 1] = baseBefore[i] + (rows[i].baseLine !== null ? 1 : 0);
    currentBefore[i + 1] = currentBefore[i] + (rows[i].currentLine !== null ? 1 : 0);
  }
  const out: UnifiedDiffLine[] = [];
  for (const range of ranges) {
    const baseCount = baseBefore[range.end + 1] - baseBefore[range.start];
    const currentCount = currentBefore[range.end + 1] - currentBefore[range.start];
    const baseStart = baseCount === 0 ? baseBefore[range.start] : baseBefore[range.start] + 1;
    const currentStart = currentCount === 0 ? currentBefore[range.start] : currentBefore[range.start] + 1;
    out.push({
      type: 'hunk',
      text: `@@ -${baseStart},${baseCount} +${currentStart},${currentCount} @@`,
      baseLine: baseStart,
      currentLine: currentStart,
    });
    for (let i = range.start; i <= range.end; i += 1) {
      const row = rows[i];
      out.push({ type: row.type, text: row.text, baseLine: row.baseLine, currentLine: row.currentLine });
    }
  }
  return out;
}

/**
 * Unified diff lines with `@@ -a,b +c,d @@` hunk headers. `text` never includes
 * a +/-/space prefix; use `type` for rendering. Returns [] when texts match.
 */
export function buildUnifiedDiff(baseText: string, currentText: string, contextLines = 3): UnifiedDiffLine[] {
  const diff = computeLineDiff(baseText, currentText);
  return buildUnifiedFromRows(diff.rows, normalizeContext(contextLines, 3));
}

/** Full revision comparison used by the history viewer. */
export function buildRevisionComparison(baseText: string, currentText: string): RevisionComparison {
  const diff = computeLineDiff(baseText, currentText);
  return {
    unified: buildUnifiedFromRows(diff.rows, 3),
    sideBySide: buildSideBySideRows(diff.rows, undefined),
    stats: { added: diff.addedCount, removed: diff.removedCount, modified: diff.modifiedCount },
    wordChanges: diff.wordChanges,
  };
}

/* -------------------------------------------------------- frontmatter diff */

export type FrontmatterField =
  | 'title'
  | 'description'
  | 'sidebarLabel'
  | 'sidebarOrder'
  | 'sidebarHidden'
  | 'template'
  | 'heroTitle'
  | 'heroTagline'
  | 'heroImage'
  | 'hasHero';

const FRONTMATTER_FIELDS: FrontmatterField[] = [
  'title',
  'description',
  'sidebarLabel',
  'sidebarOrder',
  'sidebarHidden',
  'template',
  'heroTitle',
  'heroTagline',
  'heroImage',
  'hasHero',
];

const BOOLEAN_FIELDS = new Set<FrontmatterField>(['sidebarHidden', 'hasHero']);

export interface FrontmatterChange {
  field: FrontmatterField;
  before: string;
  after: string;
  kind: 'added' | 'removed' | 'changed';
}

export interface FrontmatterComparison {
  baseMeta: PageMeta;
  currentMeta: PageMeta;
  changes: FrontmatterChange[];
  frontmatterChanged: boolean;
  unknownKeysChanged: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function metaFieldText(meta: PageMeta, field: FrontmatterField): string {
  const value = meta[field];
  if (value === null || value === undefined) return '';
  return String(value);
}

/** Strip the visual metadata fields so only other frontmatter keys remain. */
function unknownFrontmatter(data: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === 'title' || key === 'description' || key === 'template') continue;
    if (key === 'sidebar' || key === 'hero') {
      if (isPlainRecord(value)) {
        const known = key === 'sidebar' ? ['label', 'order', 'hidden'] : ['title', 'tagline', 'image'];
        const rest: Record<string, unknown> = {};
        for (const [childKey, childValue] of Object.entries(value)) {
          if (!known.includes(childKey)) rest[childKey] = childValue;
        }
        if (Object.keys(rest).length) copy[key] = rest;
      } else {
        // A non-mapping sidebar/hero is not understood by the visual panel; keep it as unknown data.
        copy[key] = value;
      }
      continue;
    }
    copy[key] = value;
  }
  return copy;
}

function frontmatterKind(field: FrontmatterField, before: string, after: string): 'added' | 'removed' | 'changed' {
  if (BOOLEAN_FIELDS.has(field)) {
    return before === 'false' && after === 'true' ? 'added' : 'removed';
  }
  if (before === '' && after !== '') return 'added';
  if (before !== '' && after === '') return 'removed';
  return 'changed';
}

/**
 * Compare two raw page texts. Visual metadata fields are compared field by
 * field; every other frontmatter key (including sidebar/hero extras and YAML
 * comments-free parsed values) is compared as normalized data, so formatting
 * noise alone never marks frontmatter as changed.
 */
export function compareFrontmatter(baseRaw: string, currentRaw: string): FrontmatterComparison {
  const baseFm = splitPage(typeof baseRaw === 'string' ? baseRaw : '');
  const currentFm = splitPage(typeof currentRaw === 'string' ? currentRaw : '');
  const baseMeta = readMeta(baseFm.frontmatter);
  const currentMeta = readMeta(currentFm.frontmatter);

  const changes: FrontmatterChange[] = [];
  for (const field of FRONTMATTER_FIELDS) {
    const before = metaFieldText(baseMeta, field);
    const after = metaFieldText(currentMeta, field);
    if (before === after) continue;
    changes.push({ field, before, after, kind: frontmatterKind(field, before, after) });
  }

  const baseUnknown = unknownFrontmatter(parseFrontmatter(baseFm.frontmatter));
  const currentUnknown = unknownFrontmatter(parseFrontmatter(currentFm.frontmatter));
  const unknownKeysChanged = stableStringify(baseUnknown) !== stableStringify(currentUnknown);

  return {
    baseMeta,
    currentMeta,
    changes,
    frontmatterChanged: changes.length > 0 || unknownKeysChanged,
    unknownKeysChanged,
  };
}

/* ------------------------------------------------------------ restore plan */

export interface PlanFile {
  path: string;
  content: string;
}

export interface RestoreSummary {
  additions: number;
  deletions: number;
  modifiedLines: number;
  frontmatterChanges: string[];
  willReverseSummary: string[];
}

export interface RestorePlan {
  path: string;
  currentSha: string;
  targetSha: string;
  content: string;
  message: string;
  summary: RestoreSummary;
  files: PlanFile[];
  expectedShas: Record<string, string | null>;
}

export interface PrepareRestorePlanInput {
  path: string;
  currentSha: string;
  currentText: string;
  targetSha: string;
  targetText: string;
  message?: string;
}

/** Structural subset shared by restore and recovery plans. */
export interface RestoreCommitPlan {
  message: string;
  files: PlanFile[];
  expectedShas: Record<string, string | null>;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function requireNonEmpty(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(message);
  return value.trim();
}

function assertSafeRepoPath(path: unknown, label: string): string {
  if (typeof path !== 'string') throw new Error(`${label} is required.`);
  const value = path.trim();
  if (!value) throw new Error(`${label} is required.`);
  if (value.length > 300) throw new Error(`${label} is too long (maximum 300 characters).`);
  if (value.includes('\\')) throw new Error(`${label} must use forward slashes: ${value}`);
  if (value.startsWith('/')) throw new Error(`${label} must be relative to the repository root: ${value}`);
  if (CONTROL_CHARS.test(value)) throw new Error(`${label} may not contain control characters.`);
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`${label} contains an unsafe path segment: ${value}`);
    }
  }
  return value;
}

function formatMetaValue(field: FrontmatterField, text: string): string {
  if (text === '') return '(empty)';
  if (BOOLEAN_FIELDS.has(field) || field === 'sidebarOrder') return text;
  return JSON.stringify(text);
}

/**
 * Summarize restoring targetText over currentText. Counts are in restore
 * direction: additions are lines brought back from the target revision,
 * deletions are current lines removed/replaced.
 */
function summarizeRestore(currentText: string, targetText: string): RestoreSummary {
  const diff = computeLineDiff(currentText, targetText);
  const fm = compareFrontmatter(currentText, targetText);
  const frontmatterChanges = fm.changes.map(
    (change) => `${change.field}: ${formatMetaValue(change.field, change.before)} -> ${formatMetaValue(change.field, change.after)}`
  );
  const lines: string[] = [];
  if (diff.addedCount > 0 || diff.removedCount > 0) {
    lines.push(`+${diff.addedCount} lines restored, -${diff.removedCount} current lines replaced`);
  }
  if (diff.modifiedCount > 0) {
    lines.push(`${diff.modifiedCount} modified line${diff.modifiedCount === 1 ? '' : 's'} replaced`);
  }
  for (const change of frontmatterChanges) lines.push(`frontmatter ${change}`);
  if (fm.unknownKeysChanged) lines.push('Other frontmatter fields will be restored to the selected revision');
  if (lines.length === 0) lines.push('The file will be replaced with the selected revision');
  return {
    additions: diff.addedCount,
    deletions: diff.removedCount,
    modifiedLines: diff.modifiedCount,
    frontmatterChanges,
    willReverseSummary: lines,
  };
}

/**
 * Prepare restoring a page to an older revision. The plan pins both the
 * expected blob SHA and (via buildRestoreCommitRequest) the branch head; it
 * never rewrites history or forces a push.
 */
export function prepareRestorePlan(input: PrepareRestorePlanInput): RestorePlan {
  const path = assertSafeRepoPath(input?.path, 'A page path');
  const currentSha = requireNonEmpty(input?.currentSha, 'A current file SHA is required to restore a page.');
  const targetSha = requireNonEmpty(input?.targetSha, 'A target revision SHA is required to restore a page.');
  const currentText = typeof input?.currentText === 'string' ? input.currentText : '';
  const targetText = input?.targetText;
  if (typeof targetText !== 'string' || targetText.trim() === '') {
    throw new Error('Cannot restore an empty or missing revision.');
  }
  if (targetText === currentText) {
    throw new Error('The current page already matches the selected revision.');
  }
  const message =
    typeof input.message === 'string' && input.message.trim()
      ? input.message.trim()
      : `docs: restore ${path} to ${shortSha(targetSha)}`;
  return {
    path,
    currentSha,
    targetSha,
    content: targetText,
    message,
    summary: summarizeRestore(currentText, targetText),
    files: [{ path, content: targetText }],
    expectedShas: { [path]: currentSha },
  };
}

/** Build the guarded GitHub commit request for a prepared restore/recovery plan. */
export function buildRestoreCommitRequest(plan: RestoreCommitPlan, expectedHeadSha: string): CommitRequest {
  if (!plan || !Array.isArray(plan.files) || plan.files.length === 0) {
    throw new Error('Nothing to commit: the restore plan has no files.');
  }
  const message = requireNonEmpty(plan.message, 'A commit message is required.');
  const head = requireNonEmpty(expectedHeadSha, 'A pinned branch head SHA is required to commit a restore.');
  const expectedShas: Record<string, string | null> = {};
  for (const [path, sha] of Object.entries(plan.expectedShas ?? {})) expectedShas[path] = sha;
  return {
    message,
    files: plan.files.map((file) => ({ path: file.path, content: file.content })),
    expectedShas,
    expectedHeadSha: head,
  };
}

/* ---------------------------------------------------------- deleted pages */

export interface CommitFileChange {
  filename: string;
  status: string;
  previousFilename?: string;
}

export interface CommitDetailsInput {
  sha: string;
  date?: string;
  message?: string;
  authorName?: string;
  files: CommitFileChange[];
}

export interface RemovedFileEntry {
  /** Path of the file that was removed (or the old path of a rename). */
  path: string;
  /** Commit SHA where the removal was observed. */
  sha: string;
  date: string;
  message: string;
  authorName: string;
  status: string;
  /** New path when the removed file was renamed rather than deleted. */
  renamedTo?: string;
}

function normalizeExtensions(extensions?: string[]): string[] {
  const source = Array.isArray(extensions) && extensions.length ? extensions : ['.md', '.mdx'];
  const normalized: string[] = [];
  for (const extension of source) {
    if (typeof extension !== 'string' || !extension.trim()) continue;
    const lower = extension.trim().toLowerCase();
    const dotted = lower.startsWith('.') ? lower : '.' + lower;
    if (!normalized.includes(dotted)) normalized.push(dotted);
  }
  return normalized.length ? normalized : ['.md', '.mdx'];
}

function hasExtension(path: string, extensions: string[]): boolean {
  const lower = path.toLowerCase();
  return extensions.some((extension) => lower.endsWith(extension) && lower.length > extension.length);
}

function sortDateMs(date: unknown): number {
  if (typeof date !== 'string' || !date.trim()) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(date);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/**
 * Collect unique deleted (or renamed-away) Markdown/MDX docs from commit
 * details, newest removal first. When a path was deleted in several commits
 * the newest commit wins.
 */
export function extractRemovedFiles(commitDetails: CommitDetailsInput[], extensions?: string[]): RemovedFileEntry[] {
  const allowed = normalizeExtensions(extensions);
  const commits = Array.isArray(commitDetails) ? commitDetails.filter((commit) => commit && typeof commit === 'object') : [];
  const ordered = commits
    .map((commit, index) => ({ commit, index }))
    .sort((x, y) => {
      const tx = sortDateMs(x.commit.date);
      const ty = sortDateMs(y.commit.date);
      if (tx !== ty) return ty > tx ? 1 : -1;
      return x.index - y.index;
    })
    .map((item) => item.commit);

  const seen = new Set<string>();
  const removed: RemovedFileEntry[] = [];
  for (const commit of ordered) {
    const files = Array.isArray(commit.files) ? commit.files : [];
    for (const file of files) {
      if (!file || typeof file !== 'object') continue;
      const status = typeof file.status === 'string' ? file.status.trim().toLowerCase() : '';
      let path = '';
      let renamedTo: string | undefined;
      let entryStatus = '';
      if (status === 'removed') {
        path = typeof file.filename === 'string' ? file.filename.trim() : '';
        entryStatus = 'removed';
      } else if (status === 'renamed') {
        path = typeof file.previousFilename === 'string' ? file.previousFilename.trim() : '';
        const destination = typeof file.filename === 'string' ? file.filename.trim() : '';
        if (!path || !destination) continue;
        renamedTo = destination;
        entryStatus = 'renamed';
      } else {
        continue;
      }
      if (!path || !hasExtension(path, allowed) || seen.has(path)) continue;
      seen.add(path);
      const entry: RemovedFileEntry = {
        path,
        sha: typeof commit.sha === 'string' ? commit.sha : '',
        date: typeof commit.date === 'string' ? commit.date : '',
        message: typeof commit.message === 'string' ? commit.message : '',
        authorName: typeof commit.authorName === 'string' ? commit.authorName : '',
        status: entryStatus,
      };
      if (renamedTo) entry.renamedTo = renamedTo;
      removed.push(entry);
    }
  }
  return removed;
}

/**
 * Merge removed-file entries from consecutive history pages. Entries are
 * deduped by path with the newest removal winning and sorted newest first;
 * when dates tie, the existing (newer-page) entry wins.
 */
export function mergeRemovedFiles(
  existing: RemovedFileEntry[],
  incoming: RemovedFileEntry[],
  extensions?: string[]
): RemovedFileEntry[] {
  const allowed = normalizeExtensions(extensions);
  const entries: Array<{ entry: RemovedFileEntry; order: number }> = [];
  let order = 0;
  for (const list of [existing, incoming]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const path = typeof raw.path === 'string' ? raw.path.trim() : '';
      if (!path || !hasExtension(path, allowed)) continue;
      entries.push({ entry: { ...raw, path }, order: order++ });
    }
  }
  entries.sort((x, y) => {
    const tx = sortDateMs(x.entry.date);
    const ty = sortDateMs(y.entry.date);
    if (tx !== ty) return ty > tx ? 1 : -1;
    return x.order - y.order;
  });
  const seen = new Set<string>();
  const merged: RemovedFileEntry[] = [];
  for (const { entry } of entries) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    merged.push(entry);
  }
  return merged;
}

export interface DeletedScanPageState {
  nextPage: number;
  hasMore: boolean;
  complete: boolean;
}

/**
 * Pagination decision for a deleted-document scan page. A full page may have
 * older commits behind it; a short or empty page marks the search complete.
 */
export function deletedScanPageState(page: number, limit: number, returned: number): DeletedScanPageState {
  const safePage = typeof page === 'number' && Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
  const safeLimit = typeof limit === 'number' && Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 25;
  const safeReturned = typeof returned === 'number' && Number.isFinite(returned) && returned > 0 ? Math.floor(returned) : 0;
  const complete = safeReturned < safeLimit;
  return { nextPage: safePage + 1, hasMore: !complete, complete };
}

export interface DeletedScanSummaryInput {
  scanned: number;
  failed: number;
  found: number;
  hasMore: boolean;
  branch: string;
}

export interface DeletedScanSummaryText {
  complete: boolean;
  tone: 'ok' | 'warn';
  status: string;
  emptyTitle: string;
  emptyMessage: string;
}

/**
 * Honest status/empty copy for the deleted-document scan. While more history
 * may exist it never claims that no deleted documents exist; completion is
 * only reported after a short/empty page.
 */
export function summarizeDeletedScan(input: DeletedScanSummaryInput): DeletedScanSummaryText {
  const scanned = Math.max(0, Math.floor(Number.isFinite(input?.scanned) ? input.scanned : 0));
  const failed = Math.max(0, Math.floor(Number.isFinite(input?.failed) ? input.failed : 0));
  const found = Math.max(0, Math.floor(Number.isFinite(input?.found) ? input.found : 0));
  const complete = input?.hasMore === false;
  const branch = typeof input?.branch === 'string' && input.branch.trim() ? input.branch.trim() : 'the default branch';
  const commitWord = scanned === 1 ? 'commit' : 'commits';
  const docWord = found === 1 ? 'document' : 'documents';
  const tone: 'ok' | 'warn' = failed > 0 ? 'warn' : 'ok';
  const failedClause = failed
    ? ' ' + failed + ' ' + (failed === 1 ? 'commit' : 'commits') + ' could not be read.'
    : '';

  if (complete && scanned === 0) {
    return {
      complete,
      tone,
      status: 'GitHub returned no commits on ' + branch + '; there is no commit history to scan.',
      emptyTitle: 'No commit history returned',
      emptyMessage:
        'GitHub returned no commits for ' + branch + ', so there is no available history to search for deleted documents.',
    };
  }

  const foundText =
    found + ' deleted or renamed-away Markdown/MDX ' + docWord + ' found' + (complete ? '' : ' so far') + '.';
  const status = complete
    ? 'Search completed through available history: scanned ' +
      scanned +
      ' ' +
      commitWord +
      ' on ' +
      branch +
      '; ' +
      foundText +
      (failed ? failedClause : '')
    : 'Scanned the newest ' +
      scanned +
      ' ' +
      commitWord +
      ' on ' +
      branch +
      ': ' +
      foundText +
      failedClause +
      ' More history may exist.';
  const inspected = failed ? ' that could be inspected' : '';
  const emptyTitle = complete ? 'Search completed: no deleted documents found' : 'No deleted documents in recent history yet';
  const emptyMessage = complete
    ? 'No deleted Markdown/MDX documents were found in the ' +
      scanned +
      ' scanned ' +
      commitWord +
      inspected +
      '. The search completed through all available GitHub history for ' +
      branch +
      '.' +
      failedClause
    : 'No deleted Markdown/MDX documents were found in the newest ' +
      scanned +
      ' scanned ' +
      commitWord +
      inspected +
      '.' +
      failedClause +
      ' More history may exist on ' +
      branch +
      '; load older commits to continue searching.';
  return { complete, tone, status, emptyTitle, emptyMessage };
}

export interface RecoveryPathSuggestion {
  path: string;
  collision: boolean;
  suggestion?: string;
}

function normalizeLoosePath(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function assertLooseRepoPath(path: string, label: string): string {
  if (!path) throw new Error(`${label} is required.`);
  if (CONTROL_CHARS.test(path)) throw new Error(`${label} may not contain control characters.`);
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`${label} contains an unsafe path segment: ${path}`);
    }
  }
  return path;
}

/**
 * Suggest where to recover a deleted page. If the original path is free it is
 * returned unchanged; when it is occupied (or lies outside contentRoot, in
 * which case the file is placed under contentRoot) a non-colliding
 * `name-recovered.mdx` style suggestion is returned.
 */
export function suggestRecoveryPath(
  deletedPath: string,
  contentRoot: string,
  existingPaths: string[]
): RecoveryPathSuggestion {
  let base = assertLooseRepoPath(normalizeLoosePath(deletedPath), 'A deleted page path');
  const root = normalizeLoosePath(contentRoot);
  if (root) {
    assertLooseRepoPath(root, 'The content root');
    if (base !== root && !base.startsWith(root + '/')) {
      const name = base.split('/').pop() as string;
      base = root + '/' + name;
    }
  }
  const existing = new Set<string>();
  for (const path of Array.isArray(existingPaths) ? existingPaths : []) {
    const normalized = normalizeLoosePath(path);
    if (normalized) existing.add(normalized);
  }
  if (!existing.has(base)) return { path: base, collision: false };

  const slash = base.lastIndexOf('/');
  const dir = slash >= 0 ? base.slice(0, slash + 1) : '';
  const file = slash >= 0 ? base.slice(slash + 1) : base;
  const dot = file.lastIndexOf('.');
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const extension = dot > 0 ? file.slice(dot) : '';
  let candidate = `${dir}${stem}-recovered${extension}`;
  let counter = 2;
  while (existing.has(candidate)) {
    candidate = `${dir}${stem}-recovered-${counter}${extension}`;
    counter += 1;
  }
  return { path: base, collision: true, suggestion: candidate };
}

export interface PrepareRecoveryPlanInput {
  targetPath: string;
  deletedFrom: string;
  content: string;
  existingSha: string | null;
  message?: string;
  /** Must be true to intentionally overwrite an existing file at targetPath. */
  allowOverwrite?: boolean;
}

export interface RecoveryPlan {
  path: string;
  targetPath: string;
  deletedFrom: string;
  existingSha: string | null;
  content: string;
  message: string;
  files: PlanFile[];
  expectedShas: Record<string, string | null>;
  summary: RestoreSummary;
}

/**
 * Prepare recovering a deleted page, either as a new file (existingSha null)
 * or as an explicit overwrite of an existing file. Like restore, the plan
 * pins the current blob SHA; the caller still supplies the pinned branch head.
 */
export function prepareRecoveryPlan(input: PrepareRecoveryPlanInput): RecoveryPlan {
  const targetPath = assertSafeRepoPath(input?.targetPath, 'A recovery path');
  if (!/\.(?:md|mdx)$/i.test(targetPath)) {
    throw new Error('Recovered pages must use a .md or .mdx extension.');
  }
  const deletedFrom = assertSafeRepoPath(input?.deletedFrom, 'The deleted page path');
  const content = input?.content;
  if (typeof content !== 'string' || content.trim() === '') {
    throw new Error('Cannot recover an empty page.');
  }
  let existingSha: string | null;
  if (input.existingSha === null || input.existingSha === undefined) {
    existingSha = null;
  } else {
    existingSha = requireNonEmpty(input.existingSha, 'existingSha must be a blob SHA string or null.');
  }
  const allowOverwrite = input.allowOverwrite === true;
  if (existingSha !== null && !allowOverwrite) {
    throw new Error(
      `${targetPath} already exists. Choose a different recovery path or explicitly allow overwriting the existing file.`
    );
  }
  const message =
    typeof input.message === 'string' && input.message.trim()
      ? input.message.trim()
      : `docs: recover ${deletedFrom} as ${targetPath}`;
  const lineCount = splitLines(content).length;
  const summary: RestoreSummary = {
    additions: lineCount,
    deletions: 0,
    modifiedLines: 0,
    frontmatterChanges: [],
    willReverseSummary: [
      existingSha === null
        ? `+${lineCount} lines recovered as a new page`
        : `+${lineCount} lines recovered (overwrites the existing file)`,
    ],
  };
  return {
    path: targetPath,
    targetPath,
    deletedFrom,
    existingSha,
    content,
    message,
    files: [{ path: targetPath, content }],
    expectedShas: { [targetPath]: existingSha },
    summary,
  };
}

/* ----------------------------------------------------------- asset restore */

export interface PrepareAssetRestorePlanInput {
  path: string;
  currentSha: string;
  targetSha: string;
  base64: string;
  message?: string;
}

export interface AssetRestorePlan {
  path: string;
  currentSha: string;
  targetSha: string;
  message: string;
  files: Array<{ path: string; content: { base64: string }; encoding: 'base64' }>;
  expectedShas: Record<string, string | null>;
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Prepare restoring a binary asset from a base64 blob, guarded by the current blob SHA. */
export function prepareAssetRestorePlan(input: PrepareAssetRestorePlanInput): AssetRestorePlan {
  const path = assertSafeRepoPath(input?.path, 'An asset path');
  const currentSha = requireNonEmpty(input?.currentSha, 'A current file SHA is required to restore an asset.');
  const targetSha = requireNonEmpty(input?.targetSha, 'A target revision SHA is required to restore an asset.');
  const base64 = typeof input?.base64 === 'string' ? input.base64.replace(/\s+/g, '') : '';
  if (!base64 || base64.length % 4 !== 0 || !BASE64_RE.test(base64)) {
    throw new Error('Asset content is not valid base64.');
  }
  const message =
    typeof input.message === 'string' && input.message.trim()
      ? input.message.trim()
      : `docs: restore ${path} to ${shortSha(targetSha)}`;
  return {
    path,
    currentSha,
    targetSha,
    message,
    files: [{ path, content: { base64 }, encoding: 'base64' }],
    expectedShas: { [path]: currentSha },
  };
}
