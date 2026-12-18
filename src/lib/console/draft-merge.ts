/*
 * Pure line-based three-way merge (diff3) for draft conflict resolution.
 * No imports, no I/O: safe in Node tests, server code and the admin UI.
 *
 * Model:
 * - CRLF is normalized to LF internally and output is always LF.
 * - Text is a list of content lines (no terminators) plus a trailing-newline
 *   bit. Line diffs only see content lines, so normal newline-terminated
 *   files never produce phantom empty lines and conflict payloads contain
 *   only real lines. computeLineDiff reports an isolated trailing-newline
 *   change as an added/removed empty final line.
 * - Each side is diffed against the base with Myers' O(ND) algorithm after
 *   trimming the common prefix/suffix. Non-equal runs become hunks over
 *   0-based base ranges [start, end); start === end means a pure insertion.
 * - Hunks from both sides that share base lines, insert strictly inside the
 *   other side's range, or insert at the same base point are grouped. A
 *   group whose sides are the identical single hunk merges cleanly once; any
 *   other cross-side group becomes a conflict rendered with LOCAL/REMOTE
 *   markers. Insertions at the boundary of the other side's range compose
 *   (insertion before a range starting there, after one ending there).
 * - Trailing newline is merged as a file-level bit: when exactly one side
 *   changed it from the base, that change wins (a side whose text is empty
 *   has no preference); this also keeps a clean merge from ending in a
 *   newline just because the marker block happens to. When a conflict that
 *   reaches end-of-file is resolved, the chosen side's newline bit wins.
 * - resolveMergeConflicts rebuilds the same segment plan from the inputs
 *   instead of parsing marker lines, so drafts that contain "=======" or
 *   other marker-like lines are never misparsed.
 */

export type MergeChoice = 'local' | 'remote';

export interface DiffLine {
  type: 'equal' | 'added' | 'removed';
  text: string;
  baseLine: number | null;
  otherLine: number | null;
}

export interface MergeConflict {
  id: number;
  baseLines: string[];
  localLines: string[];
  remoteLines: string[];
}

export interface ThreeWayResult {
  baseText: string;
  localText: string;
  remoteText: string;
  mergedText: string;
  conflicts: MergeConflict[];
  localChanges: number;
  remoteChanges: number;
  clean: boolean;
}

/** Beyond this many edits in the differing middle, Myers' trace gets too big and we fall back to one replace block. */
const MAX_EDIT_DEPTH = 4096;

const MARKER_LOCAL = '<<<<<<< LOCAL';
const MARKER_SEPARATOR = '=======';
const MARKER_REMOTE = '>>>>>>> REMOTE';

interface Op {
  type: 'equal' | 'removed' | 'added';
  text: string;
}

interface Hunk {
  /** 0-based inclusive base line index. */
  start: number;
  /** 0-based exclusive base line index; equals start for pure insertions. */
  end: number;
  lines: string[];
}

type Segment =
  | { type: 'text'; lines: string[] }
  | { type: 'conflict'; id: number; localLines: string[]; remoteLines: string[] };

interface ParsedText {
  lines: string[];
  trailingNewline: boolean;
}

interface MergeCore {
  segments: Segment[];
  conflicts: MergeConflict[];
  localChanges: number;
  remoteChanges: number;
  mergedTrailing: boolean;
  localTrailing: boolean;
  remoteTrailing: boolean;
}

function parseText(text: string): ParsedText {
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized === '') return { lines: [], trailingNewline: false };
  const trailingNewline = normalized.endsWith('\n');
  const body = trailingNewline ? normalized.slice(0, -1) : normalized;
  return { lines: body.split('\n'), trailingNewline };
}

function formatText(lines: string[], trailingNewline: boolean): string {
  if (lines.length === 0) return '';
  return lines.join('\n') + (trailingNewline ? '\n' : '');
}

/**
 * Myers O(ND) shortest edit script on the differing middle of two line arrays.
 * Stores one compact diagonal row per depth, so trace memory is ~D^2/2 ints.
 * Returns null when the edit distance exceeds MAX_EDIT_DEPTH.
 */
function myersOps(a: string[], b: string[]): Op[] | null {
  const n = a.length;
  const m = b.length;
  const maxDepth = Math.min(n + m, MAX_EDIT_DEPTH);

  // trace[d] (for d >= 1) is the diagonal frontier at depth d - 1.
  // Row index i at depth d corresponds to diagonal k = 2 * i - d.
  const trace: Int32Array[] = [];
  let prev = new Int32Array(0);
  let found = -1;

  for (let d = 0; d <= maxDepth && found < 0; d++) {
    if (d > 0) trace[d] = prev;
    const cur = new Int32Array(d + 1);
    for (let i = 0; i <= d; i++) {
      const k = 2 * i - d;
      let x: number;
      if (d === 0) x = 0;
      else if (i === 0) x = prev[0]; // down from k + 1 (insertion)
      else if (i === d) x = prev[d - 1] + 1; // right from k - 1 (deletion)
      else if (prev[i - 1] < prev[i]) x = prev[i]; // insertion reaches further
      else x = prev[i - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      cur[i] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    prev = cur;
  }

  if (found < 0) return null;

  const rev: Op[] = [];
  let x = n;
  let y = m;

  for (let d = found; d > 0; d--) {
    const v = trace[d];
    const k = x - y;
    const i = (k + d) / 2;
    let insertion: boolean;
    let prevK: number;
    let prevX: number;

    if (k === -d) {
      insertion = true;
      prevK = k + 1;
      prevX = v[0];
    } else if (k === d) {
      insertion = false;
      prevK = k - 1;
      prevX = v[d - 1];
    } else if (v[i - 1] < v[i]) {
      insertion = true;
      prevK = k + 1;
      prevX = v[i];
    } else {
      insertion = false;
      prevK = k - 1;
      prevX = v[i - 1];
    }

    const prevY = prevX - prevK;
    if (insertion) {
      while (x > prevX && y > prevY + 1) {
        x--;
        y--;
        rev.push({ type: 'equal', text: a[x] });
      }
      rev.push({ type: 'added', text: b[prevY] });
    } else {
      while (x > prevX + 1 && y > prevY) {
        x--;
        y--;
        rev.push({ type: 'equal', text: a[x] });
      }
      rev.push({ type: 'removed', text: a[prevX] });
    }
    x = prevX;
    y = prevY;
  }

  while (x > 0 && y > 0) {
    x--;
    y--;
    rev.push({ type: 'equal', text: a[x] });
  }
  rev.reverse();
  return rev;
}

/** Rewrite each changed run as removals then additions, so output order is deterministic. */
function normalizeOps(ops: Op[]): Op[] {
  const out: Op[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].type === 'equal') {
      out.push(ops[i]);
      i++;
      continue;
    }
    const removed: Op[] = [];
    const added: Op[] = [];
    while (i < ops.length && ops[i].type !== 'equal') {
      if (ops[i].type === 'removed') removed.push(ops[i]);
      else added.push(ops[i]);
      i++;
    }
    for (const op of removed) out.push(op);
    for (const op of added) out.push(op);
  }
  return out;
}

function diffOps(a: string[], b: string[]): Op[] {
  const ops: Op[] = [];
  const n = a.length;
  const m = b.length;

  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix]
  ) {
    suffix++;
  }

  for (let i = 0; i < prefix; i++) ops.push({ type: 'equal', text: a[i] });

  const aMid = a.slice(prefix, n - suffix);
  const bMid = b.slice(prefix, m - suffix);
  if (aMid.length === 0) {
    for (const line of bMid) ops.push({ type: 'added', text: line });
  } else if (bMid.length === 0) {
    for (const line of aMid) ops.push({ type: 'removed', text: line });
  } else {
    const mid = myersOps(aMid, bMid);
    if (mid) {
      for (const op of mid) ops.push(op);
    } else {
      for (const line of aMid) ops.push({ type: 'removed', text: line });
      for (const line of bMid) ops.push({ type: 'added', text: line });
    }
  }

  for (let i = n - suffix; i < n; i++) ops.push({ type: 'equal', text: a[i] });

  return normalizeOps(ops);
}

/**
 * Line diff between two texts. Line numbers are 1-based content-line numbers.
 * An isolated trailing-newline change (content up to the last line matches)
 * is reported as an added/removed empty final line after the last content line.
 */
export function computeLineDiff(baseText: string, otherText: string): DiffLine[] {
  const base = parseText(baseText);
  const other = parseText(otherText);
  const ops = diffOps(base.lines, other.lines);

  const out: DiffLine[] = [];
  let baseLine = 0;
  let otherLine = 0;
  for (const op of ops) {
    if (op.type === 'equal') {
      baseLine++;
      otherLine++;
      out.push({ type: 'equal', text: op.text, baseLine, otherLine });
    } else if (op.type === 'removed') {
      baseLine++;
      out.push({ type: 'removed', text: op.text, baseLine, otherLine: null });
    } else {
      otherLine++;
      out.push({ type: 'added', text: op.text, baseLine: null, otherLine });
    }
  }

  if (base.trailingNewline !== other.trailingNewline) {
    const last = ops[ops.length - 1];
    // If the last content change already ended in a new/removed line, the
    // newline difference rides along with it instead of adding a phantom line.
    if (!last || last.type === 'equal') {
      if (other.trailingNewline) {
        out.push({ type: 'added', text: '', baseLine: null, otherLine: other.lines.length + 1 });
      } else {
        out.push({ type: 'removed', text: '', baseLine: base.lines.length + 1, otherLine: null });
      }
    }
  }
  return out;
}

function toHunks(base: string[], other: string[]): Hunk[] {
  const ops = diffOps(base, other);
  const hunks: Hunk[] = [];
  let baseIndex = 0;
  let i = 0;
  while (i < ops.length) {
    if (ops[i].type === 'equal') {
      baseIndex++;
      i++;
      continue;
    }
    const start = baseIndex;
    const lines: string[] = [];
    while (i < ops.length && ops[i].type !== 'equal') {
      if (ops[i].type === 'removed') baseIndex++;
      else lines.push(ops[i].text);
      i++;
    }
    hunks.push({ start, end: baseIndex, lines });
  }
  return hunks;
}

/**
 * Two hunks conflict when they touch the same base lines, when one inserts
 * strictly inside the other's replaced/deleted range, or when both insert at
 * the same base point. An insertion at the boundary of the other's range is
 * composable (before a range starting there, after one ending there).
 */
function hunksConflict(a: Hunk, b: Hunk): boolean {
  const aInsert = a.start === a.end;
  const bInsert = b.start === b.end;
  if (aInsert && bInsert) return a.start === b.start;
  if (aInsert) return b.start < a.start && a.start < b.end;
  if (bInsert) return a.start < b.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

function sameHunk(a: Hunk, b: Hunk): boolean {
  if (a.start !== b.start || a.end !== b.end || a.lines.length !== b.lines.length) return false;
  for (let i = 0; i < a.lines.length; i++) {
    if (a.lines[i] !== b.lines[i]) return false;
  }
  return true;
}

/** Apply a side's sorted, non-overlapping hunks inside the base window [start, end). */
function applyHunks(base: string[], start: number, end: number, hunks: Hunk[]): string[] {
  const out: string[] = [];
  let cursor = start;
  for (const hunk of hunks) {
    for (let i = cursor; i < hunk.start; i++) out.push(base[i]);
    for (const line of hunk.lines) out.push(line);
    cursor = hunk.end;
  }
  for (let i = cursor; i < end; i++) out.push(base[i]);
  return out;
}

function findRoot(parent: number[], x: number): number {
  let root = x;
  while (parent[root] !== root) root = parent[root];
  while (parent[x] !== root) {
    const next = parent[x];
    parent[x] = root;
    x = next;
  }
  return root;
}

function mergeCore(baseText: string, localText: string, remoteText: string): MergeCore {
  const baseParsed = parseText(baseText);
  const localParsed = parseText(localText);
  const remoteParsed = parseText(remoteText);
  const base = baseParsed.lines;

  const localHunks = toHunks(base, localParsed.lines);
  const remoteHunks = toHunks(base, remoteParsed.lines);

  // Union-find over local hunks [0, L) and remote hunks [L, L + R) that conflict.
  const parent = Array.from({ length: localHunks.length + remoteHunks.length }, (_, i) => i);
  for (let i = 0; i < localHunks.length; i++) {
    for (let j = 0; j < remoteHunks.length; j++) {
      if (!hunksConflict(localHunks[i], remoteHunks[j])) continue;
      const ra = findRoot(parent, i);
      const rb = findRoot(parent, localHunks.length + j);
      if (ra !== rb) parent[ra] = rb;
    }
  }

  const unitMap = new Map<number, { local: Hunk[]; remote: Hunk[]; start: number; end: number }>();
  const unitFor = (index: number) => {
    const root = findRoot(parent, index);
    let unit = unitMap.get(root);
    if (!unit) {
      unit = { local: [], remote: [], start: Infinity, end: -Infinity };
      unitMap.set(root, unit);
    }
    return unit;
  };
  for (let i = 0; i < localHunks.length; i++) {
    const hunk = localHunks[i];
    const unit = unitFor(i);
    unit.local.push(hunk);
    unit.start = Math.min(unit.start, hunk.start);
    unit.end = Math.max(unit.end, hunk.end);
  }
  for (let j = 0; j < remoteHunks.length; j++) {
    const hunk = remoteHunks[j];
    const unit = unitFor(localHunks.length + j);
    unit.remote.push(hunk);
    unit.start = Math.min(unit.start, hunk.start);
    unit.end = Math.max(unit.end, hunk.end);
  }

  // At the same base point, a pure insertion goes before a range that starts there.
  const units = [...unitMap.values()].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    return (a.end > a.start ? 1 : 0) - (b.end > b.start ? 1 : 0);
  });

  const segments: Segment[] = [];
  const conflicts: MergeConflict[] = [];

  const emitText = (lines: string[]) => {
    if (lines.length === 0) return;
    const last = segments[segments.length - 1];
    if (last && last.type === 'text') {
      for (const line of lines) last.lines.push(line);
    } else {
      segments.push({ type: 'text', lines: lines.slice() });
    }
  };

  let cursor = 0;
  for (const unit of units) {
    emitText(base.slice(cursor, unit.start));

    if (unit.local.length > 0 && unit.remote.length > 0) {
      if (
        unit.local.length === 1 &&
        unit.remote.length === 1 &&
        sameHunk(unit.local[0], unit.remote[0])
      ) {
        emitText(unit.local[0].lines);
      } else {
        const localLines = applyHunks(base, unit.start, unit.end, unit.local);
        const remoteLines = applyHunks(base, unit.start, unit.end, unit.remote);
        const id = conflicts.length;
        conflicts.push({
          id,
          baseLines: base.slice(unit.start, unit.end),
          localLines,
          remoteLines,
        });
        segments.push({ type: 'conflict', id, localLines, remoteLines });
      }
    } else if (unit.local.length > 0) {
      emitText(applyHunks(base, unit.start, unit.end, unit.local));
    } else {
      emitText(applyHunks(base, unit.start, unit.end, unit.remote));
    }

    cursor = Math.max(cursor, unit.end);
  }
  emitText(base.slice(cursor));

  // File-level trailing-newline merge. A side with no content has no
  // preference about the ending of content the other side contributed.
  const localEmpty = localParsed.lines.length === 0;
  const remoteEmpty = remoteParsed.lines.length === 0;
  let mergedTrailing = baseParsed.trailingNewline;
  if (!(localEmpty && remoteEmpty)) {
    const localChanged = !localEmpty && localParsed.trailingNewline !== baseParsed.trailingNewline;
    const remoteChanged = !remoteEmpty && remoteParsed.trailingNewline !== baseParsed.trailingNewline;
    if (localChanged) mergedTrailing = localParsed.trailingNewline;
    else if (remoteChanged) mergedTrailing = remoteParsed.trailingNewline;
  }

  return {
    segments,
    conflicts,
    localChanges: localHunks.length,
    remoteChanges: remoteHunks.length,
    mergedTrailing,
    localTrailing: localParsed.trailingNewline,
    remoteTrailing: remoteParsed.trailingNewline,
  };
}

function conflictBlockLines(localLines: string[], remoteLines: string[]): string[] {
  const out: string[] = [MARKER_LOCAL];
  for (const line of localLines) out.push(line);
  out.push(MARKER_SEPARATOR);
  for (const line of remoteLines) out.push(line);
  out.push(MARKER_REMOTE);
  return out;
}

/**
 * Three-way merge of base, local and remote text. Clean changes from both
 * sides are combined; conflicting regions are kept in full with markers in
 * mergedText and described (0-based id) in conflicts.
 */
export function threeWayMerge(baseText: string, localText: string, remoteText: string): ThreeWayResult {
  const core = mergeCore(baseText, localText, remoteText);

  const outLines: string[] = [];
  for (const segment of core.segments) {
    if (segment.type === 'text') {
      for (const line of segment.lines) outLines.push(line);
    } else {
      for (const line of conflictBlockLines(segment.localLines, segment.remoteLines)) {
        outLines.push(line);
      }
    }
  }

  return {
    baseText,
    localText,
    remoteText,
    mergedText: formatText(outLines, core.mergedTrailing),
    conflicts: core.conflicts,
    localChanges: core.localChanges,
    remoteChanges: core.remoteChanges,
    clean: core.conflicts.length === 0,
  };
}

/**
 * Resolve conflicts by id using `choices` ('local' or 'remote'; keys may be
 * numbers or numeric strings). Unchosen ids stay as marker blocks in the
 * returned text and are listed in `unresolved`.
 */
export function resolveMergeConflicts(
  result: ThreeWayResult,
  choices: Record<number, MergeChoice>,
): { text: string; unresolved: number[] } {
  const core = mergeCore(result.baseText, result.localText, result.remoteText);
  const choiceTable = choices as Record<string | number, MergeChoice | undefined>;

  const outLines: string[] = [];
  const unresolved: number[] = [];
  // Trailing newline follows the chosen side when the final segment is a
  // resolved conflict that reaches the end of the file.
  let trailing = core.mergedTrailing;

  for (const segment of core.segments) {
    if (segment.type === 'text') {
      for (const line of segment.lines) outLines.push(line);
      trailing = core.mergedTrailing;
      continue;
    }

    const choice = choiceTable[segment.id] ?? choiceTable[String(segment.id)];
    if (choice === 'local' || choice === 'remote') {
      const chosen = choice === 'local' ? segment.localLines : segment.remoteLines;
      for (const line of chosen) outLines.push(line);
      trailing = choice === 'local' ? core.localTrailing : core.remoteTrailing;
    } else {
      for (const line of conflictBlockLines(segment.localLines, segment.remoteLines)) {
        outLines.push(line);
      }
      unresolved.push(segment.id);
      trailing = core.mergedTrailing;
    }
  }

  return { text: formatText(outLines, trailing), unresolved };
}
