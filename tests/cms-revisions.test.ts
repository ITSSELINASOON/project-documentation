/*
 * Unit tests for pure revision comparison and restore planning (Phase 6).
 * No network, DOM or filesystem access: every case builds inputs in memory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRestoreCommitRequest,
  buildRevisionComparison,
  buildSideBySideDiff,
  buildUnifiedDiff,
  compareFrontmatter,
  deletedScanPageState,
  diffLines,
  diffWords,
  extractRemovedFiles,
  mergeRemovedFiles,
  prepareAssetRestorePlan,
  prepareRecoveryPlan,
  prepareRestorePlan,
  suggestRecoveryPath,
  summarizeDeletedScan,
} from '../src/lib/cms/revisions.ts';
import type {
  CommitDetailsInput,
  DiffRow,
  RemovedFileEntry,
  SideBySideRow,
  UnifiedDiffLine,
  WordDiffToken,
} from '../src/lib/cms/revisions.ts';

/* --------------------------------------------------------------- helpers */

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lcsLength(a: string[], b: string[]): number {
  const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      table[i][j] = a[i - 1] === b[j - 1] ? table[i - 1][j - 1] + 1 : Math.max(table[i - 1][j], table[i][j - 1]);
    }
  }
  return table[a.length][b.length];
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function assertDiffInvariants(baseText: string, currentText: string): DiffRow[] {
  const base = splitLines(baseText);
  const current = splitLines(currentText);
  const rows = diffLines(baseText, currentText);

  assert.deepEqual(
    rows.filter((row) => row.type !== 'added').map((row) => row.text),
    base,
    'equal + removed rows must reconstruct the base text'
  );
  assert.deepEqual(
    rows.filter((row) => row.type !== 'removed').map((row) => row.text),
    current,
    'equal + added rows must reconstruct the current text'
  );

  let baseLine = 0;
  let currentLine = 0;
  let equalCount = 0;
  let pairedAdded = 0;
  let pairedRemoved = 0;
  for (const row of rows) {
    if (row.type === 'equal') {
      baseLine += 1;
      currentLine += 1;
      assert.equal(row.baseLine, baseLine);
      assert.equal(row.currentLine, currentLine);
      assert.equal(row.words, undefined);
      equalCount += 1;
    } else if (row.type === 'removed') {
      baseLine += 1;
      assert.equal(row.baseLine, baseLine);
      assert.equal(row.currentLine, null);
      if (row.words) {
        pairedRemoved += 1;
        assert.equal(row.words.map((token) => token.text).join(''), row.text);
        assert.ok(row.words.every((token) => token.type !== 'added'));
      }
    } else {
      currentLine += 1;
      assert.equal(row.currentLine, currentLine);
      assert.equal(row.baseLine, null);
      if (row.words) {
        pairedAdded += 1;
        assert.equal(row.words.map((token) => token.text).join(''), row.text);
        assert.ok(row.words.every((token) => token.type !== 'removed'));
      }
    }
  }
  assert.equal(baseLine, base.length);
  assert.equal(currentLine, current.length);
  assert.equal(pairedAdded, pairedRemoved, 'modified pairs are annotated on both sides');
  assert.equal(equalCount, lcsLength(base, current), 'diff must use a longest common subsequence');
  return rows;
}

function parseHunkHeader(line: UnifiedDiffLine): { a: number; b: number; c: number; d: number } {
  assert.equal(line.type, 'hunk');
  const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(line.text);
  assert.ok(match, `unexpected hunk header: ${line.text}`);
  return { a: Number(match[1]), b: Number(match[2]), c: Number(match[3]), d: Number(match[4]) };
}

/* ------------------------------------------------------------- line diffs */

test('diffLines returns equal rows for identical text and ignores CRLF differences', () => {
  const rows = diffLines('alpha\nbeta\ngamma\n', 'alpha\nbeta\ngamma\n');
  assert.deepEqual(rows, [
    { type: 'equal', baseLine: 1, currentLine: 1, text: 'alpha' },
    { type: 'equal', baseLine: 2, currentLine: 2, text: 'beta' },
    { type: 'equal', baseLine: 3, currentLine: 3, text: 'gamma' },
  ]);
  assert.deepEqual(diffLines('alpha\r\nbeta\r\n', 'alpha\nbeta'), diffLines('alpha\nbeta', 'alpha\nbeta'));
  assert.deepEqual(diffLines('', ''), []);
  assert.deepEqual(diffLines('a\r\nb', 'a\r\nb\r\n'), [
    { type: 'equal', baseLine: 1, currentLine: 1, text: 'a' },
    { type: 'equal', baseLine: 2, currentLine: 2, text: 'b' },
  ]);
});

test('diffLines does not invent a phantom trailing empty line', () => {
  // A single trailing newline terminates the last line; it is not an extra line.
  const same = diffLines('a\nb\n', 'a\nb');
  assert.equal(same.length, 2);
  assert.ok(same.every((row) => row.type === 'equal'));

  // A real blank line before the final newline is a line of its own.
  const blank = diffLines('a\nb', 'a\nb\n\n');
  assert.deepEqual(blank, [
    { type: 'equal', baseLine: 1, currentLine: 1, text: 'a' },
    { type: 'equal', baseLine: 2, currentLine: 2, text: 'b' },
    { type: 'added', baseLine: null, currentLine: 3, text: '' },
  ]);

  // One newline is one empty line, not two.
  assert.deepEqual(diffLines('', '\n'), [{ type: 'added', baseLine: null, currentLine: 1, text: '' }]);
  assert.deepEqual(diffLines('\n', ''), [{ type: 'removed', baseLine: 1, currentLine: null, text: '' }]);
  assert.deepEqual(diffLines('a\n\nb\n', 'a\nb\n').filter((row) => row.type === 'removed'), [
    { type: 'removed', baseLine: 2, currentLine: null, text: '' },
  ]);
});

test('diffLines detects pure additions and pure removals', () => {
  const added = assertDiffInvariants('a\nb\nc', 'a\nb\nNEW\nc');
  assert.deepEqual(added, [
    { type: 'equal', baseLine: 1, currentLine: 1, text: 'a' },
    { type: 'equal', baseLine: 2, currentLine: 2, text: 'b' },
    { type: 'added', baseLine: null, currentLine: 3, text: 'NEW' },
    { type: 'equal', baseLine: 3, currentLine: 4, text: 'c' },
  ]);

  const removed = assertDiffInvariants('a\nb\nc', 'a\nc');
  assert.deepEqual(removed, [
    { type: 'equal', baseLine: 1, currentLine: 1, text: 'a' },
    { type: 'removed', baseLine: 2, currentLine: null, text: 'b' },
    { type: 'equal', baseLine: 3, currentLine: 2, text: 'c' },
  ]);

  const appended = assertDiffInvariants('one', 'one\ntwo\nthree');
  assert.deepEqual(appended.slice(1).map((row) => [row.type, row.currentLine, row.text]), [
    ['added', 2, 'two'],
    ['added', 3, 'three'],
  ]);
});

test('diffLines pairs removed/added lines in a change block and annotates words', () => {
  const rows = assertDiffInvariants('hello brave world\nkeep', 'hello new world\nkeep');
  const removed = rows.find((row) => row.type === 'removed') as DiffRow;
  const added = rows.find((row) => row.type === 'added') as DiffRow;
  assert.equal(removed.baseLine, 1);
  assert.equal(removed.currentLine, null);
  assert.equal(added.baseLine, null);
  assert.equal(added.currentLine, 1);
  assert.deepEqual(removed.words, [
    { type: 'equal', text: 'hello ' },
    { type: 'removed', text: 'brave' },
    { type: 'equal', text: ' world' },
  ]);
  assert.deepEqual(added.words, [
    { type: 'equal', text: 'hello ' },
    { type: 'added', text: 'new' },
    { type: 'equal', text: ' world' },
  ]);
  assert.equal(removed.words?.map((token) => token.text).join(''), 'hello brave world');
  assert.equal(added.words?.map((token) => token.text).join(''), 'hello new world');
});

test('diffLines leaves extra additions/removals unpaired in unbalanced blocks', () => {
  const rows = assertDiffInvariants('a\nb\nc\nd', 'a\nB\nC\nD\nd');
  const added = rows.filter((row) => row.type === 'added');
  const removed = rows.filter((row) => row.type === 'removed');
  assert.equal(removed.length, 2);
  assert.equal(added.length, 3);
  assert.ok(removed.every((row) => row.words !== undefined));
  assert.ok(added[0].words !== undefined && added[1].words !== undefined);
  assert.equal(added[2].text, 'D');
  assert.equal(added[2].words, undefined, 'the unpaired extra addition is not a modification');
  assert.equal(added[2].currentLine, 4);
  assert.equal(rows[rows.length - 1].text, 'd');
  assert.deepEqual([rows[rows.length - 1].baseLine, rows[rows.length - 1].currentLine], [4, 5]);

  const deletionHeavy = assertDiffInvariants('a\nb\nc\nd', 'a\nD\nd');
  const removedRows = deletionHeavy.filter((row) => row.type === 'removed');
  const addedRow = deletionHeavy.find((row) => row.type === 'added') as DiffRow;
  assert.equal(removedRows.length, 2);
  assert.equal(addedRow.words !== undefined, true);
  assert.deepEqual(removedRows.map((row) => row.words !== undefined), [true, false]);
});

test('diffLines handles empty inputs on either side', () => {
  assert.deepEqual(assertDiffInvariants('', 'first\nsecond'), [
    { type: 'added', baseLine: null, currentLine: 1, text: 'first' },
    { type: 'added', baseLine: null, currentLine: 2, text: 'second' },
  ]);
  assert.deepEqual(assertDiffInvariants('first\nsecond', ''), [
    { type: 'removed', baseLine: 1, currentLine: null, text: 'first' },
    { type: 'removed', baseLine: 2, currentLine: null, text: 'second' },
  ]);
});

test('diffLines matches an LCS oracle on randomized small inputs', () => {
  const random = lcg(0xc0ffee);
  const alphabet = ['a', 'b', 'c', 'd', ''];
  for (let round = 0; round < 120; round += 1) {
    const baseLength = Math.floor(random() * 13);
    const currentLength = Math.floor(random() * 13);
    const base = Array.from({ length: baseLength }, () => alphabet[Math.floor(random() * alphabet.length)]);
    const current = Array.from({ length: currentLength }, () => alphabet[Math.floor(random() * alphabet.length)]);
    assertDiffInvariants(base.join('\n'), current.join('\n'));
  }
});

test('diffLines handles 2000+ line documents quickly and correctly', () => {
  const count = 2400;
  const baseLines = Array.from({ length: count }, (_, index) => `line ${index} of the manual`);
  const currentLines = baseLines.slice();
  currentLines.splice(100, 1, 'edited at 100');
  currentLines.splice(1200, 2, 'replacement A', 'replacement B', 'replacement C');
  currentLines.splice(1800, 1);
  currentLines.unshift('new introduction');
  currentLines.push('new appendix');

  const baseText = baseLines.join('\n') + '\n';
  const currentText = currentLines.join('\n') + '\n';
  const started = performance.now();
  const rows = assertDiffInvariants(baseText, currentText);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 4000, `2000+ line diff took ${elapsed.toFixed(0)}ms`);

  const added = rows.filter((row) => row.type === 'added');
  const removed = rows.filter((row) => row.type === 'removed');
  // intro, edited 100, A, B, C and appendix are added; the original 100, two replaced lines and one deletion are removed.
  assert.equal(added.length, 6);
  assert.equal(removed.length, 4);
  assert.equal(added.filter((row) => row.words !== undefined).length, 3);
  assert.equal(removed.filter((row) => row.words !== undefined).length, 3);

  // Entirely different 2000-line documents exercise the worst case (no common lines).
  const disjointBase = Array.from({ length: 2000 }, (_, index) => `old-${index}`).join('\n');
  const disjointCurrent = Array.from({ length: 2000 }, (_, index) => `new-${index}`).join('\n');
  const disjointRows = diffLines(disjointBase, disjointCurrent);
  assert.equal(disjointRows.filter((row) => row.type === 'removed').length, 2000);
  assert.equal(disjointRows.filter((row) => row.type === 'added').length, 2000);
  assert.equal(disjointRows.filter((row) => row.type === 'equal').length, 0);
});

test('diffLines handles reordered blocks without losing lines', () => {
  const base = 'one\ntwo\nthree\nfour\nfive\nsix';
  const current = 'one\nfour\nfive\ntwo\nthree\nsix\nseven';
  const rows = assertDiffInvariants(base, current);
  assert.ok(rows.some((row) => row.type === 'added' && row.text === 'seven'));
});

/* ---------------------------------------------------------------- words */

test('diffWords returns a single equal token for identical text and [] for empty', () => {
  assert.deepEqual(diffWords('same words', 'same words'), [{ type: 'equal', text: 'same words' }]);
  assert.deepEqual(diffWords('', ''), []);
  assert.deepEqual(diffWords('', 'new'), [{ type: 'added', text: 'new' }]);
  assert.deepEqual(diffWords('old', ''), [{ type: 'removed', text: 'old' }]);
});

test('diffWords tokenizes words, whitespace and punctuation with exact reconstruction', () => {
  const tokens = diffWords('The quick brown fox.', 'The slow brown fox!');
  assert.deepEqual(tokens, [
    { type: 'equal', text: 'The ' },
    { type: 'removed', text: 'quick' },
    { type: 'added', text: 'slow' },
    { type: 'equal', text: ' brown fox' },
    { type: 'removed', text: '.' },
    { type: 'added', text: '!' },
  ]);
  const base = tokens.filter((token) => token.type !== 'added').map((token) => token.text).join('');
  const current = tokens.filter((token) => token.type !== 'removed').map((token) => token.text).join('');
  assert.equal(base, 'The quick brown fox.');
  assert.equal(current, 'The slow brown fox!');
});

test('diffWords keeps unicode, emoji and repeated whitespace intact', () => {
  const base = 'Café ☕  time\nnow';
  const current = 'Cafe 🚀 time\nnow!';
  const tokens = diffWords(base, current);
  for (const token of tokens) {
    assert.ok(token.text.length > 0);
    assert.ok(token.text.isWellFormed(), 'tokens must not split surrogate pairs');
  }
  assert.equal(tokens.filter((token) => token.type !== 'added').map((token) => token.text).join(''), base);
  assert.equal(tokens.filter((token) => token.type !== 'removed').map((token) => token.text).join(''), current);
  for (let index = 1; index < tokens.length; index += 1) {
    assert.notEqual(tokens[index].type, tokens[index - 1].type, 'adjacent tokens of the same type are coalesced');
  }
});

test('diffWords insertion and deletion are equal/added or equal/removed only', () => {
  const inserted = diffWords('alpha beta', 'alpha beta gamma');
  assert.deepEqual(inserted, [
    { type: 'equal', text: 'alpha beta' },
    { type: 'added', text: ' gamma' },
  ]);
  const deleted = diffWords('alpha beta gamma', 'alpha beta');
  assert.deepEqual(deleted, [
    { type: 'equal', text: 'alpha beta' },
    { type: 'removed', text: ' gamma' },
  ]);
});

test('diffWords matches the LCS token oracle on random word sequences', () => {
  const random = lcg(0x5eed);
  const vocab = ['a', 'b', 'c', ' ', ',', 'd'];
  for (let round = 0; round < 60; round += 1) {
    const make = () => {
      const length = Math.floor(random() * 10);
      let text = '';
      for (let index = 0; index < length; index += 1) text += vocab[Math.floor(random() * vocab.length)];
      return text;
    };
    const base = make();
    const current = make();
    const tokens: WordDiffToken[] = diffWords(base, current);
    assert.equal(tokens.filter((token) => token.type !== 'added').map((token) => token.text).join(''), base);
    assert.equal(tokens.filter((token) => token.type !== 'removed').map((token) => token.text).join(''), current);
    for (let index = 1; index < tokens.length; index += 1) {
      assert.notEqual(tokens[index].type, tokens[index - 1].type);
    }
  }
});

/* ------------------------------------------------------- side-by-side */

function assertSideBySideInvariants(
  baseText: string,
  currentText: string,
  rows: SideBySideRow[],
  options: { partial?: boolean } = {}
): void {
  const base = splitLines(baseText);
  const current = splitLines(currentText);
  let lastLeft = 0;
  let lastRight = 0;
  for (const row of rows) {
    assert.ok(['equal', 'change', 'add', 'remove'].includes(row.kind));
    assert.ok(['equal', 'removed', 'empty'].includes(row.left.type));
    assert.ok(['equal', 'added', 'empty'].includes(row.right.type));
    if (row.left.type === 'empty') {
      assert.equal(row.left.line, 0);
      assert.equal(row.left.text, '');
    } else {
      assert.equal(base[row.left.line - 1], row.left.text);
      assert.ok(row.left.line > lastLeft);
      lastLeft = row.left.line;
    }
    if (row.right.type === 'empty') {
      assert.equal(row.right.line, 0);
      assert.equal(row.right.text, '');
    } else {
      assert.equal(current[row.right.line - 1], row.right.text);
      assert.ok(row.right.line > lastRight);
      lastRight = row.right.line;
    }
    if (row.left.type === 'equal') {
      assert.equal(row.kind, 'equal');
      assert.equal(row.right.type, 'equal');
    }
    if (row.kind === 'change') {
      assert.equal(row.left.type, 'removed');
      assert.equal(row.right.type, 'added');
    }
    if (row.kind === 'add') {
      assert.equal(row.left.type, 'empty');
      assert.equal(row.right.type, 'added');
    }
    if (row.kind === 'remove') {
      assert.equal(row.left.type, 'removed');
      assert.equal(row.right.type, 'empty');
    }
  }
  if (!options.partial) {
    assert.deepEqual(
      rows.filter((row) => row.left.type !== 'empty').map((row) => row.left.text),
      base
    );
    assert.deepEqual(
      rows.filter((row) => row.right.type !== 'empty').map((row) => row.right.text),
      current
    );
    assert.equal(lastLeft, base.length);
    assert.equal(lastRight, current.length);
  }
}

test('buildSideBySideDiff pairs modified lines and aligns additions/removals', () => {
  const base = 'a\nb\nc\nd';
  const current = 'a\nB\nC\nD\nd';
  const rows = buildSideBySideDiff(base, current);
  assertSideBySideInvariants(base, current, rows);
  assert.deepEqual(rows, [
    {
      left: { line: 1, text: 'a', type: 'equal' },
      right: { line: 1, text: 'a', type: 'equal' },
      kind: 'equal',
    },
    {
      left: { line: 2, text: 'b', type: 'removed' },
      right: { line: 2, text: 'B', type: 'added' },
      kind: 'change',
    },
    {
      left: { line: 3, text: 'c', type: 'removed' },
      right: { line: 3, text: 'C', type: 'added' },
      kind: 'change',
    },
    {
      left: { line: 0, text: '', type: 'empty' },
      right: { line: 4, text: 'D', type: 'added' },
      kind: 'add',
    },
    {
      left: { line: 4, text: 'd', type: 'equal' },
      right: { line: 5, text: 'd', type: 'equal' },
      kind: 'equal',
    },
  ]);

  const deletionBase = 'a\nX\nY\nc';
  const deletionCurrent = 'a\nc';
  const deletionRows = buildSideBySideDiff(deletionBase, deletionCurrent);
  assertSideBySideInvariants(deletionBase, deletionCurrent, deletionRows);
  assert.deepEqual(
    deletionRows.map((row) => [row.kind, row.left.line, row.left.type, row.right.line, row.right.type]),
    [
      ['equal', 1, 'equal', 1, 'equal'],
      ['remove', 2, 'removed', 0, 'empty'],
      ['remove', 3, 'removed', 0, 'empty'],
      ['equal', 4, 'equal', 2, 'equal'],
    ]
  );
});

test('buildSideBySideDiff with contextLines hides distant unchanged rows', () => {
  const baseLines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
  const currentLines = baseLines.slice();
  currentLines[9] = 'line 10 changed';
  const base = baseLines.join('\n');
  const current = currentLines.join('\n');

  const full = buildSideBySideDiff(base, current);
  assertSideBySideInvariants(base, current, full);
  assert.equal(full.length, 20);

  const windowed = buildSideBySideDiff(base, current, 2);
  assertSideBySideInvariants(base, current, windowed, { partial: true });
  assert.deepEqual(
    windowed.map((row) => [row.left.line, row.right.line, row.kind]),
    [
      [8, 8, 'equal'],
      [9, 9, 'equal'],
      [10, 10, 'change'],
      [11, 11, 'equal'],
      [12, 12, 'equal'],
    ]
  );

  const onlyChanges = buildSideBySideDiff(base, current, 0);
  assert.deepEqual(
    onlyChanges.map((row) => [row.left.line, row.right.line, row.kind]),
    [[10, 10, 'change']]
  );
  assert.deepEqual(buildSideBySideDiff('', ''), []);
  // With a context window, unchanged files have no hunks to show (same as unified diff).
  assert.deepEqual(buildSideBySideDiff('a', 'a', 1), []);
  assert.equal(buildSideBySideDiff('a', 'a').length, 1);
});

/* ------------------------------------------------------------ unified */

function assertUnifiedInvariants(
  baseText: string,
  currentText: string,
  contextLines: number,
  lines: UnifiedDiffLine[]
): void {
  const base = splitLines(baseText);
  const current = splitLines(currentText);
  let index = 0;
  let previousBaseLine = 0;
  let previousCurrentLine = 0;
  while (index < lines.length) {
    const header = lines[index];
    const parsed = parseHunkHeader(header);
    assert.equal(header.baseLine, parsed.a);
    assert.equal(header.currentLine, parsed.c);
    index += 1;
    let baseCount = 0;
    let currentCount = 0;
    let firstBase: number | null = null;
    let firstCurrent: number | null = null;
    while (index < lines.length && lines[index].type !== 'hunk') {
      const line = lines[index];
      if (line.type === 'equal') {
        assert.ok(line.baseLine !== null && line.currentLine !== null);
        assert.equal(base[line.baseLine - 1], line.text);
        assert.equal(current[line.currentLine - 1], line.text);
        baseCount += 1;
        currentCount += 1;
      } else if (line.type === 'removed') {
        assert.ok(line.baseLine !== null);
        assert.equal(line.currentLine, null);
        assert.equal(base[line.baseLine - 1], line.text);
        baseCount += 1;
      } else if (line.type === 'added') {
        assert.ok(line.currentLine !== null);
        assert.equal(line.baseLine, null);
        assert.equal(current[line.currentLine - 1], line.text);
        currentCount += 1;
      } else {
        assert.fail(`unexpected line type inside hunk: ${line.type}`);
      }
      if (line.baseLine !== null) {
        assert.ok(line.baseLine > previousBaseLine);
        previousBaseLine = line.baseLine;
        if (firstBase === null) firstBase = line.baseLine;
      }
      if (line.currentLine !== null) {
        assert.ok(line.currentLine > previousCurrentLine);
        previousCurrentLine = line.currentLine;
        if (firstCurrent === null) firstCurrent = line.currentLine;
      }
      index += 1;
    }
    assert.equal(parsed.b, baseCount);
    assert.equal(parsed.d, currentCount);
    if (baseCount > 0) assert.equal(parsed.a, firstBase);
    if (currentCount > 0) assert.equal(parsed.c, firstCurrent);
    assert.ok(contextLines >= 0);
  }
}

test('buildUnifiedDiff returns [] for equal texts and formats standard hunks', () => {
  assert.deepEqual(buildUnifiedDiff('same\ntext', 'same\ntext'), []);
  assert.deepEqual(buildUnifiedDiff('', ''), []);

  const baseLines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
  const currentLines = baseLines.slice();
  currentLines[4] = 'line 5 edited';
  const lines = buildUnifiedDiff(baseLines.join('\n'), currentLines.join('\n'));
  assert.equal(lines[0].type, 'hunk');
  assert.equal(lines[0].text, '@@ -2,7 +2,7 @@');
  assert.deepEqual(
    lines.slice(1).map((line) => [line.type, line.baseLine, line.currentLine, line.text]),
    [
      ['equal', 2, 2, 'line 2'],
      ['equal', 3, 3, 'line 3'],
      ['equal', 4, 4, 'line 4'],
      ['removed', 5, null, 'line 5'],
      ['added', null, 5, 'line 5 edited'],
      ['equal', 6, 6, 'line 6'],
      ['equal', 7, 7, 'line 7'],
      ['equal', 8, 8, 'line 8'],
    ]
  );
  assertUnifiedInvariants(baseLines.join('\n'), currentLines.join('\n'), 3, lines);

  const oneContext = buildUnifiedDiff(baseLines.join('\n'), currentLines.join('\n'), 1);
  assert.equal(oneContext[0].text, '@@ -4,3 +4,3 @@');
  assertUnifiedInvariants(baseLines.join('\n'), currentLines.join('\n'), 1, oneContext);
});

test('buildUnifiedDiff splits distant changes and merges overlapping context', () => {
  const baseLines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
  const currentLines = baseLines.slice();
  currentLines[1] = 'line 2 changed';
  currentLines[17] = 'line 18 changed';
  const base = baseLines.join('\n');
  const current = currentLines.join('\n');

  const split = buildUnifiedDiff(base, current, 2);
  const headers = split.filter((line) => line.type === 'hunk').map((line) => line.text);
  assert.deepEqual(headers, ['@@ -1,4 +1,4 @@', '@@ -16,5 +16,5 @@']);
  assertUnifiedInvariants(base, current, 2, split);

  // A large context window covers everything in a single hunk.
  const whole = buildUnifiedDiff(base, current, 50);
  assert.equal(whole.filter((line) => line.type === 'hunk').length, 1);
  assert.equal(whole[0].text, '@@ -1,20 +1,20 @@');
  // 18 equal rows + 2 removed + 2 added + 1 hunk header.
  assert.equal(whole.length, 23);
  assertUnifiedInvariants(base, current, 50, whole);

  // Changes separated by fewer than 2*context equal lines share one hunk.
  const closeBase = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj';
  const closeCurrent = 'a\nB\nc\nd\ne\nf\nG\nh\ni\nj';
  const merged = buildUnifiedDiff(closeBase, closeCurrent, 2);
  assert.equal(merged.filter((line) => line.type === 'hunk').length, 1);
  assert.equal(merged[0].text, '@@ -1,9 +1,9 @@');
  assertUnifiedInvariants(closeBase, closeCurrent, 2, merged);

  const unmerged = buildUnifiedDiff(closeBase, closeCurrent, 1);
  assert.equal(unmerged.filter((line) => line.type === 'hunk').length, 2);
  assertUnifiedInvariants(closeBase, closeCurrent, 1, unmerged);
});

test('buildUnifiedDiff uses git line ranges for zero-count sides and additions', () => {
  const append = buildUnifiedDiff('a\nb', 'a\nb\nc', 0);
  assert.deepEqual(append, [
    { type: 'hunk', text: '@@ -2,0 +3,1 @@', baseLine: 2, currentLine: 3 },
    { type: 'added', text: 'c', baseLine: null, currentLine: 3 },
  ]);
  assertUnifiedInvariants('a\nb', 'a\nb\nc', 0, append);

  const prepend = buildUnifiedDiff('a', 'x\na', 0);
  assert.equal(prepend[0].text, '@@ -0,0 +1,1 @@');
  assert.deepEqual(prepend[1], { type: 'added', text: 'x', baseLine: null, currentLine: 1 });

  const created = buildUnifiedDiff('', 'first\nsecond', 3);
  assert.equal(created[0].text, '@@ -0,0 +1,2 @@');
  assert.deepEqual(created.slice(1).map((line) => [line.type, line.currentLine, line.text]), [
    ['added', 1, 'first'],
    ['added', 2, 'second'],
  ]);

  const deleted = buildUnifiedDiff('only', '', 3);
  assert.equal(deleted[0].text, '@@ -1,1 +0,0 @@');
  assert.deepEqual(deleted[1], { type: 'removed', text: 'only', baseLine: 1, currentLine: null });

  const withContext = buildUnifiedDiff('a\nb', 'a\nb\nc');
  assert.equal(withContext[0].text, '@@ -1,2 +1,3 @@');
  assertUnifiedInvariants('a\nb', 'a\nb\nc', 3, withContext);
});

test('buildUnifiedDiff normalizes CRLF and reconstructs full text with a wide context', () => {
  const base = 'alpha\r\nbeta\r\ngamma\r\ndelta\r\n';
  const current = 'alpha\nBETA\ngamma\ndelta\nepsilon\n';
  const lines = buildUnifiedDiff(base, current, 100);
  assert.equal(lines.filter((line) => line.type === 'hunk').length, 1);
  assert.equal(lines[0].text, '@@ -1,4 +1,5 @@');
  assertUnifiedInvariants(base, current, 100, lines);
  assert.deepEqual(
    lines.filter((line) => line.type !== 'hunk').map((line) => [line.type, line.text]),
    [
      ['equal', 'alpha'],
      ['removed', 'beta'],
      ['added', 'BETA'],
      ['equal', 'gamma'],
      ['equal', 'delta'],
      ['added', 'epsilon'],
    ]
  );
});

/* -------------------------------------------------- revision comparison */

test('buildRevisionComparison returns unified, side-by-side, stats and word changes', () => {
  const base = 'one\ntwo\nthree';
  const current = 'one\nTWO\nthree\nfour';
  const comparison = buildRevisionComparison(base, current);

  assert.deepEqual(comparison.stats, { added: 2, removed: 1, modified: 1 });
  assert.equal(comparison.sideBySide.length, 4);
  assertSideBySideInvariants(base, current, comparison.sideBySide);
  assertUnifiedInvariants(base, current, 3, comparison.unified);
  assert.deepEqual(comparison.wordChanges, [
    {
      baseLine: 2,
      currentLine: 2,
      tokens: [
        { type: 'removed', text: 'two' },
        { type: 'added', text: 'TWO' },
      ],
    },
  ]);
  assert.deepEqual(comparison.unified.map((line) => line.type), ['hunk', 'equal', 'removed', 'added', 'equal', 'added']);
});

test('buildRevisionComparison reports zero stats for equal texts', () => {
  const comparison = buildRevisionComparison('a\nb', 'a\nb');
  assert.deepEqual(comparison.stats, { added: 0, removed: 0, modified: 0 });
  assert.deepEqual(comparison.unified, []);
  assert.deepEqual(comparison.wordChanges, []);
  assert.equal(comparison.sideBySide.length, 2);
  assert.ok(comparison.sideBySide.every((row) => row.kind === 'equal'));
});

/* --------------------------------------------------------- frontmatter */

test('compareFrontmatter reports added, removed and changed visual fields', () => {
  const base = [
    '---',
    'title: Old title',
    'description: Old description',
    'sidebar:',
    '  label: Old label',
    '  order: 2',
    '  hidden: false',
    '---',
    'Body',
  ].join('\n');
  const current = [
    '---',
    'title: New title',
    'sidebar:',
    '  label: New label',
    '  order: 3',
    '  hidden: true',
    'template: splash',
    '---',
    'Body',
  ].join('\n');
  const result = compareFrontmatter(base, current);
  assert.equal(result.baseMeta.title, 'Old title');
  assert.equal(result.currentMeta.title, 'New title');
  assert.equal(result.frontmatterChanged, true);
  assert.equal(result.unknownKeysChanged, false);
  assert.deepEqual(result.changes, [
    { field: 'title', before: 'Old title', after: 'New title', kind: 'changed' },
    { field: 'description', before: 'Old description', after: '', kind: 'removed' },
    { field: 'sidebarLabel', before: 'Old label', after: 'New label', kind: 'changed' },
    { field: 'sidebarOrder', before: '2', after: '3', kind: 'changed' },
    { field: 'sidebarHidden', before: 'false', after: 'true', kind: 'added' },
    { field: 'template', before: '', after: 'splash', kind: 'added' },
  ]);

  const reverted = compareFrontmatter(current, base);
  assert.deepEqual(
    reverted.changes.map((change) => [change.field, change.kind]),
    [
      ['title', 'changed'],
      ['description', 'added'],
      ['sidebarLabel', 'changed'],
      ['sidebarOrder', 'changed'],
      ['sidebarHidden', 'removed'],
      ['template', 'removed'],
    ]
  );
});

test('compareFrontmatter covers hero fields, sidebarOrder null and hasHero', () => {
  const plain = '---\ntitle: Page\nsidebar:\n  order: 4\n---\nBody\n';
  const hero = [
    '---',
    'title: Page',
    'hero:',
    '  title: Welcome',
    '  tagline: A tagline',
    '  image: /hero.png',
    '---',
    'Body',
  ].join('\n');
  const added = compareFrontmatter(plain, hero);
  assert.deepEqual(added.changes, [
    { field: 'sidebarOrder', before: '4', after: '', kind: 'removed' },
    { field: 'heroTitle', before: '', after: 'Welcome', kind: 'added' },
    { field: 'heroTagline', before: '', after: 'A tagline', kind: 'added' },
    { field: 'heroImage', before: '', after: '/hero.png', kind: 'added' },
    { field: 'hasHero', before: 'false', after: 'true', kind: 'added' },
  ]);
  assert.equal(added.currentMeta.hasHero, true);
  assert.equal(added.baseMeta.hasHero, false);
  assert.equal(added.unknownKeysChanged, false);

  const removed = compareFrontmatter(hero, plain);
  assert.deepEqual(
    removed.changes.map((change) => [change.field, change.kind]),
    [
      ['sidebarOrder', 'added'],
      ['heroTitle', 'removed'],
      ['heroTagline', 'removed'],
      ['heroImage', 'removed'],
      ['hasHero', 'removed'],
    ]
  );

  // A hero with only unknown child keys still marks hasHero as true, and the extra key is compared.
  const heroWithExtra = '---\ntitle: Page\nhero:\n  actions:\n    - text: Go\n---\nBody\n';
  const extraResult = compareFrontmatter(plain, heroWithExtra);
  assert.equal(extraResult.unknownKeysChanged, true);
  assert.equal(extraResult.frontmatterChanged, true);
  assert.ok(extraResult.changes.some((change) => change.field === 'hasHero' && change.kind === 'added'));
});

test('compareFrontmatter ignores YAML formatting noise and key order', () => {
  const base = '---\ntitle: "Hello"\ndescription: \'A page\'\nsidebar:\n  label: Guide\n  order: 1\n---\nBody\n';
  const current = [
    '---',
    '# reordered and reformatted only',
    'sidebar: { order: "1", label: Guide }',
    'description: A page',
    'title: Hello',
    '---',
    'Body',
  ].join('\n');
  const result = compareFrontmatter(base, current);
  assert.deepEqual(result.changes, []);
  assert.equal(result.unknownKeysChanged, false);
  assert.equal(result.frontmatterChanged, false);

  const crlfSame = compareFrontmatter(base.replace(/\n/g, '\r\n'), current.replace(/\n/g, '\r\n'));
  assert.equal(crlfSame.frontmatterChanged, false);
});

test('compareFrontmatter detects unknown frontmatter keys and custom sidebar/hero keys', () => {
  const base = '---\ntitle: Page\neditUrl: https://example.com/edit\nsidebar:\n  label: Page\n---\nBody\n';
  const current = '---\ntitle: Page\neditUrl: https://example.com/other\nsidebar:\n  label: Page\n---\nBody\n';
  const result = compareFrontmatter(base, current);
  assert.deepEqual(result.changes, []);
  assert.equal(result.unknownKeysChanged, true);
  assert.equal(result.frontmatterChanged, true);

  const sidebarExtraBase = '---\ntitle: Page\nsidebar:\n  label: Page\n  badge: New\n---\nBody\n';
  const sidebarExtraCurrent = '---\ntitle: Page\nsidebar:\n  label: Page\n---\nBody\n';
  const sidebarResult = compareFrontmatter(sidebarExtraBase, sidebarExtraCurrent);
  assert.deepEqual(sidebarResult.changes, []);
  assert.equal(sidebarResult.unknownKeysChanged, true);
  assert.equal(sidebarResult.frontmatterChanged, true);

  // An empty sidebar mapping is equivalent to no sidebar at all.
  const emptySidebar = compareFrontmatter('---\ntitle: Page\nsidebar: {}\n---\nBody\n', '---\ntitle: Page\n---\nBody\n');
  assert.equal(emptySidebar.unknownKeysChanged, false);
  assert.equal(emptySidebar.frontmatterChanged, false);

  // Other top-level metadata survives comparison as unknown data.
  const head = '---\ntitle: Page\nlastUpdated: true\n---\n';
  const headChanged = '---\ntitle: Page\nlastUpdated: false\n---\n';
  assert.equal(compareFrontmatter(head, headChanged).unknownKeysChanged, true);
  assert.equal(compareFrontmatter(head, head).frontmatterChanged, false);
});

test('compareFrontmatter handles missing frontmatter and rejects malformed YAML', () => {
  const noFrontmatter = '# Just body\n';
  const withFrontmatter = '---\ntitle: Added\ndescription: Desc\n---\n# Just body\n';
  const result = compareFrontmatter(noFrontmatter, withFrontmatter);
  assert.equal(result.baseMeta.title, '');
  assert.equal(result.currentMeta.title, 'Added');
  assert.deepEqual(
    result.changes.map((change) => [change.field, change.before, change.after, change.kind]),
    [
      ['title', '', 'Added', 'added'],
      ['description', '', 'Desc', 'added'],
    ]
  );
  assert.equal(result.frontmatterChanged, true);
  assert.equal(result.unknownKeysChanged, false);

  const plain = compareFrontmatter(noFrontmatter, noFrontmatter);
  assert.equal(plain.frontmatterChanged, false);
  assert.deepEqual(plain.changes, []);

  assert.throws(() => compareFrontmatter('---\ntitle: [unterminated\n---\nBody\n', withFrontmatter), /YAML/i);
});

/* ---------------------------------------------------------- restore plans */

test('prepareRestorePlan builds a guarded plan with readable summary', () => {
  const path = 'src/content/docs/guides/page.mdx';
  const currentText = 'intro\nold line\nkept\n';
  const targetText = 'intro\nrestored line\nkept\nextra\n';
  const plan = prepareRestorePlan({
    path,
    currentSha: 'current1234567890',
    currentText,
    targetSha: 'targetabcdefghij',
    targetText,
  });

  assert.equal(plan.path, path);
  assert.equal(plan.currentSha, 'current1234567890');
  assert.equal(plan.targetSha, 'targetabcdefghij');
  assert.equal(plan.content, targetText);
  assert.equal(plan.message, 'docs: restore src/content/docs/guides/page.mdx to targeta');
  assert.deepEqual(plan.files, [{ path, content: targetText }]);
  assert.deepEqual(plan.expectedShas, { [path]: 'current1234567890' });
  assert.deepEqual(plan.summary, {
    additions: 2,
    deletions: 1,
    modifiedLines: 1,
    frontmatterChanges: [],
    willReverseSummary: ['+2 lines restored, -1 current lines replaced', '1 modified line replaced'],
  });
});

test('prepareRestorePlan summarizes frontmatter and unknown key restoration', () => {
  const currentText = [
    '---',
    'title: Current title',
    'description: Kept',
    'editUrl: https://example.com/new',
    '---',
    'Body',
  ].join('\n');
  const targetText = ['---', 'title: Old title', 'description: Kept', '---', 'Body'].join('\n');
  const plan = prepareRestorePlan({
    path: 'src/content/docs/page.md',
    currentSha: 'sha-current',
    currentText,
    targetSha: 'sha-target-123456',
    targetText,
    message: '  docs: custom restore message  ',
  });
  assert.equal(plan.message, 'docs: custom restore message');
  assert.deepEqual(plan.summary.frontmatterChanges, ['title: "Current title" -> "Old title"']);
  assert.deepEqual(plan.summary.willReverseSummary, [
    '+1 lines restored, -2 current lines replaced',
    '1 modified line replaced',
    'frontmatter title: "Current title" -> "Old title"',
    'Other frontmatter fields will be restored to the selected revision',
  ]);
  assert.equal(plan.summary.additions, 1);
  assert.equal(plan.summary.deletions, 2);
  assert.equal(plan.summary.modifiedLines, 1);

  // An empty custom message falls back to the default.
  const fallback = prepareRestorePlan({
    path: 'src/content/docs/page.md',
    currentSha: 'sha-current',
    currentText: 'before',
    targetSha: 'sha-target-123456',
    targetText: 'after',
    message: '   ',
  });
  assert.equal(fallback.message, 'docs: restore src/content/docs/page.md to sha-tar');
  assert.deepEqual(fallback.summary.willReverseSummary, ['+1 lines restored, -1 current lines replaced', '1 modified line replaced']);
});

test('prepareRestorePlan explains line-ending-only differences without inventing line changes', () => {
  const plan = prepareRestorePlan({
    path: 'src/content/docs/page.md',
    currentSha: 'sha-current',
    currentText: 'a\r\nb\r\n',
    targetSha: 'sha-target',
    targetText: 'a\nb\n',
  });
  assert.equal(plan.summary.additions, 0);
  assert.equal(plan.summary.deletions, 0);
  assert.equal(plan.summary.modifiedLines, 0);
  assert.deepEqual(plan.summary.willReverseSummary, ['The file will be replaced with the selected revision']);
  assert.equal(plan.content, 'a\nb\n');
});

test('prepareRestorePlan rejects empty targets, identical content and unsafe input', () => {
  const base = {
    path: 'src/content/docs/page.md',
    currentSha: 'sha-current',
    currentText: 'same',
    targetSha: 'sha-target',
    targetText: 'different',
  };
  assert.throws(
    () => prepareRestorePlan({ ...base, targetText: base.currentText }),
    /already matches/
  );
  assert.throws(() => prepareRestorePlan({ ...base, targetText: '' }), /empty|missing/i);
  assert.throws(() => prepareRestorePlan({ ...base, targetText: '   \n\t' }), /empty|missing/i);
  assert.throws(() => prepareRestorePlan({ ...base, path: '' }), /path/i);
  assert.throws(() => prepareRestorePlan({ ...base, path: '../escape.md' }), /unsafe/i);
  assert.throws(() => prepareRestorePlan({ ...base, path: 'src/content/docs/../../escape.md' }), /unsafe/i);
  assert.throws(() => prepareRestorePlan({ ...base, path: '/src/content/docs/page.md' }), /relative/i);
  assert.throws(() => prepareRestorePlan({ ...base, path: 'src\\content\\docs\\page.md' }), /forward slashes/i);
  assert.throws(() => prepareRestorePlan({ ...base, path: 'src/content/docs//page.md' }), /unsafe/i);
  assert.throws(() => prepareRestorePlan({ ...base, path: 'src/content/docs/page\u0000.md' }), /control/i);
  assert.throws(() => prepareRestorePlan({ ...base, currentSha: '' }), /current file SHA/i);
  assert.throws(() => prepareRestorePlan({ ...base, targetSha: '   ' }), /target revision SHA/i);
  // currentText may legitimately be empty when restoring content into a new/empty file.
  const fromEmpty = prepareRestorePlan({ ...base, currentText: '', targetText: 'fresh' });
  assert.deepEqual(fromEmpty.summary.willReverseSummary, ['+1 lines restored, -0 current lines replaced']);
});

test('buildRestoreCommitRequest produces a pinned, non-forcing GitHub commit request', () => {
  const plan = prepareRestorePlan({
    path: 'src/content/docs/guide.md',
    currentSha: 'blobsha-current',
    currentText: 'old',
    targetSha: 'targetsha-1234567',
    targetText: 'new',
  });
  const request = buildRestoreCommitRequest(plan, 'headsha-pinned');
  assert.deepEqual(Object.keys(request).sort(), ['expectedHeadSha', 'expectedShas', 'files', 'message']);
  assert.deepEqual(request, {
    message: plan.message,
    files: [{ path: 'src/content/docs/guide.md', content: 'new' }],
    expectedShas: { 'src/content/docs/guide.md': 'blobsha-current' },
    expectedHeadSha: 'headsha-pinned',
  });
  assert.equal('force' in request, false);

  // Returned arrays/objects are copies so callers cannot mutate the plan.
  const requestFiles = request.files ?? [];
  const requestShas = request.expectedShas ?? {};
  requestFiles[0].path = 'tampered.md';
  requestFiles[0].content = 'tampered';
  requestShas['src/content/docs/guide.md'] = 'tampered';
  assert.equal(plan.files[0].path, 'src/content/docs/guide.md');
  assert.equal(plan.expectedShas['src/content/docs/guide.md'], 'blobsha-current');

  assert.throws(() => buildRestoreCommitRequest(plan, ''), /head SHA/i);
  assert.throws(() => buildRestoreCommitRequest({ ...plan, files: [] }, 'head'), /no files|Nothing/i);
  assert.throws(() => buildRestoreCommitRequest({ ...plan, message: '  ' }, 'head'), /message/i);
});

/* -------------------------------------------------------- deleted pages */

const DETAILS: CommitDetailsInput[] = [
  {
    sha: 'sha-oldest',
    date: '2026-01-01T10:00:00Z',
    message: 'old cleanup',
    authorName: 'Ada',
    files: [
      { filename: 'src/content/docs/old.md', status: 'removed' },
      { filename: 'src/content/docs/asset.png', status: 'removed' },
    ],
  },
  {
    sha: 'sha-middle',
    date: '2026-02-01T10:00:00Z',
    message: 'rename guide',
    authorName: 'Grace',
    files: [
      {
        filename: 'src/content/docs/guides/new-home.mdx',
        status: 'renamed',
        previousFilename: 'src/content/docs/guides/old-home.mdx',
      },
      {
        filename: 'src/content/docs/notes.txt',
        status: 'renamed',
        previousFilename: 'src/content/docs/notes.md',
      },
      { filename: 'src/content/docs/old.md', status: 'modified' },
    ],
  },
  {
    sha: 'sha-newest',
    date: '2026-03-01T10:00:00Z',
    message: 'delete nested docs',
    authorName: 'Linus',
    files: [
      { filename: 'src/content/docs/guides/deep.mdx', status: 'removed' },
      { filename: 'src/content/docs/old.md', status: 'Removed' },
      { filename: 'src/content/docs/readme.md', status: 'added' },
    ],
  },
  {
    sha: 'sha-undated',
    message: 'undated commit',
    files: [{ filename: 'src/content/docs/undated.md', status: 'removed' }],
  },
];

test('extractRemovedFiles returns unique removed and renamed-source docs newest first', () => {
  const files = extractRemovedFiles(DETAILS);
  assert.deepEqual(
    files.map((file) => [file.path, file.sha, file.status]),
    [
      ['src/content/docs/guides/deep.mdx', 'sha-newest', 'removed'],
      ['src/content/docs/old.md', 'sha-newest', 'removed'],
      ['src/content/docs/guides/old-home.mdx', 'sha-middle', 'renamed'],
      ['src/content/docs/notes.md', 'sha-middle', 'renamed'],
      ['src/content/docs/undated.md', 'sha-undated', 'removed'],
    ]
  );
  const renamed = files.find((file) => file.path.endsWith('old-home.mdx'));
  assert.equal(renamed?.renamedTo, 'src/content/docs/guides/new-home.mdx');
  assert.equal(renamed?.date, '2026-02-01T10:00:00Z');
  assert.equal(renamed?.message, 'rename guide');
  assert.equal(renamed?.authorName, 'Grace');
  // A rename away from a Markdown path still removes the old doc, recording its new path.
  const renamedToText = files.find((file) => file.path.endsWith('notes.md'));
  assert.equal(renamedToText?.renamedTo, 'src/content/docs/notes.txt');
  // The duplicate old.md keeps only the newest commit's info.
  const deduped = files.find((file) => file.path === 'src/content/docs/old.md');
  assert.equal(deduped?.date, '2026-03-01T10:00:00Z');
  assert.equal(deduped?.authorName, 'Linus');
  assert.equal(deduped?.message, 'delete nested docs');
  assert.equal(files.filter((file) => file.path.endsWith('old.md')).length, 1);
  // Removed binary assets and added files are not recoverable docs.
  assert.equal(files.some((file) => file.path.endsWith('.png')), false);
  assert.equal(files.some((file) => file.path.endsWith('readme.md')), false);
});

test('extractRemovedFiles honors custom extensions and defensive input', () => {
  assert.deepEqual(extractRemovedFiles([]), []);
  const onlyMdx = extractRemovedFiles(DETAILS, ['mdx']);
  assert.deepEqual(onlyMdx.map((file) => file.path), [
    'src/content/docs/guides/deep.mdx',
    'src/content/docs/guides/old-home.mdx',
  ]);
  const onlyMd = extractRemovedFiles(DETAILS, ['.MD']);
  assert.deepEqual(onlyMd.map((file) => file.path), [
    'src/content/docs/old.md',
    'src/content/docs/notes.md',
    'src/content/docs/undated.md',
  ]);
  const noDetails: CommitDetailsInput[] = [
    { sha: 's1', date: '2026-01-01T00:00:00Z', files: [{ filename: 'x.md', status: 'renamed' }] },
    { sha: 's2', date: '', files: [{ filename: 'y.mdx', status: 'removed' }] },
    { sha: 's3', date: 'not-a-date', files: [{ filename: '.md', status: 'removed' }] },
  ];
  assert.deepEqual(extractRemovedFiles(noDetails).map((file) => [file.path, file.sha]), [
    ['y.mdx', 's2'],
  ]);
});

test('mergeRemovedFiles dedupes by path keeping the newest removal and newest-first order', () => {
  const existing: RemovedFileEntry[] = [
    {
      path: 'src/content/docs/newest.md',
      sha: 'sha-newest',
      date: '2026-03-01T10:00:00Z',
      message: 'delete newest',
      authorName: 'Linus',
      status: 'removed',
    },
    {
      path: 'src/content/docs/shared.mdx',
      sha: 'sha-shared-new',
      date: '2026-02-15T10:00:00Z',
      message: 'delete shared newer page',
      authorName: 'Ada',
      status: 'removed',
    },
  ];
  const incoming: RemovedFileEntry[] = [
    {
      path: 'src/content/docs/shared.mdx',
      sha: 'sha-shared-old',
      date: '2025-01-01T10:00:00Z',
      message: 'older delete of same path',
      authorName: 'Old',
      status: 'removed',
    },
    {
      path: 'src/content/docs/oldest.md',
      sha: 'sha-oldest',
      date: '2025-06-01T10:00:00Z',
      message: 'delete oldest',
      authorName: 'Grace',
      status: 'removed',
    },
    {
      path: 'src/content/docs/older.mdx',
      sha: 'sha-older',
      date: '2026-02-20T10:00:00Z',
      message: 'delete older but newer than oldest',
      authorName: 'Grace',
      status: 'renamed',
      renamedTo: 'src/content/docs/older-new.mdx',
    },
    {
      path: 'src/content/docs/asset.png',
      sha: 'sha-asset',
      date: '2026-04-01T10:00:00Z',
      message: 'delete asset',
      authorName: 'Linus',
      status: 'removed',
    },
  ];
  const merged = mergeRemovedFiles(existing, incoming, ['.md', '.mdx']);
  assert.deepEqual(
    merged.map((entry) => [entry.path, entry.sha]),
    [
      ['src/content/docs/newest.md', 'sha-newest'],
      ['src/content/docs/older.mdx', 'sha-older'],
      ['src/content/docs/shared.mdx', 'sha-shared-new'],
      ['src/content/docs/oldest.md', 'sha-oldest'],
    ]
  );
  assert.equal(merged.find((entry) => entry.path.endsWith('older.mdx'))?.renamedTo, 'src/content/docs/older-new.mdx');
  assert.equal(merged.find((entry) => entry.path.endsWith('shared.mdx'))?.message, 'delete shared newer page');

  // An incoming entry with a newer date wins and moves to the top.
  const newerIncoming: RemovedFileEntry[] = [
    {
      path: 'src/content/docs/shared.mdx',
      sha: 'sha-shared-newest',
      date: '2026-04-01T10:00:00Z',
      message: 'newest delete',
      authorName: 'Linus',
      status: 'removed',
    },
  ];
  const mergedNewer = mergeRemovedFiles(existing, newerIncoming);
  assert.equal(mergedNewer[0].path, 'src/content/docs/shared.mdx');
  assert.equal(mergedNewer[0].sha, 'sha-shared-newest');
  assert.equal(mergedNewer.length, existing.length);

  // Equal dates keep the existing entry first (newer page wins ties).
  const tied: RemovedFileEntry[] = [
    {
      path: 'src/content/docs/shared.mdx',
      sha: 'sha-tie-incoming',
      date: existing[1].date,
      message: 'tie',
      authorName: 'Tie',
      status: 'removed',
    },
  ];
  assert.equal(mergeRemovedFiles(existing, tied)[1].sha, 'sha-shared-new');

  // Defensive input: empty lists, non-doc paths and blank paths are dropped/normalized.
  assert.deepEqual(mergeRemovedFiles([], []), []);
  assert.deepEqual(
    mergeRemovedFiles([{ ...existing[0], path: '  ' }], [{ ...incoming[0], path: ' x.md ' }]).map((entry) => entry.path),
    ['x.md']
  );
});

test('deletedScanPageState treats full pages as having more and short/empty pages as complete', () => {
  const limit = 25;
  assert.deepEqual(deletedScanPageState(1, limit, limit), { nextPage: 2, hasMore: true, complete: false });
  assert.deepEqual(deletedScanPageState(3, limit, 7), { nextPage: 4, hasMore: false, complete: true });
  assert.deepEqual(deletedScanPageState(2, limit, 0), { nextPage: 3, hasMore: false, complete: true });
  assert.deepEqual(deletedScanPageState(1, limit, limit - 1), { nextPage: 2, hasMore: false, complete: true });
  assert.deepEqual(deletedScanPageState(1, 1, 1), { nextPage: 2, hasMore: true, complete: false });
  assert.deepEqual(deletedScanPageState(0, limit, limit), { nextPage: 2, hasMore: true, complete: false });
  assert.deepEqual(deletedScanPageState(1, limit, -5), { nextPage: 2, hasMore: false, complete: true });
});

test('summarizeDeletedScan is honest while more history may exist and reports completion only when done', () => {
  const partial = summarizeDeletedScan({
    scanned: 25,
    failed: 0,
    found: 0,
    hasMore: true,
    branch: 'main',
  });
  assert.equal(partial.complete, false);
  assert.match(partial.status, /newest 25 commits/);
  assert.match(partial.status, /More history may exist/);
  assert.doesNotMatch(partial.status, /Search completed/i);
  assert.match(partial.emptyTitle, /recent history/i);
  assert.match(partial.emptyMessage, /More history may exist/);
  assert.match(partial.emptyMessage, /load older commits/i);
  // Never claims that no deleted docs exist/are impossible to find while more pages remain.
  assert.doesNotMatch(
    partial.emptyTitle + ' ' + partial.emptyMessage,
    /lies outside|there are no deleted|none exist|no deleted documents exist/i
  );
  assert.doesNotMatch(partial.emptyMessage, /completed through all available/i);

  const partialWithFailures = summarizeDeletedScan({
    scanned: 25,
    failed: 3,
    found: 1,
    hasMore: true,
    branch: 'main',
  });
  assert.equal(partialWithFailures.tone, 'warn');
  assert.match(partialWithFailures.status, /1 deleted or renamed-away Markdown\/MDX document found so far/);
  assert.match(partialWithFailures.status, /3 commits could not be read/);
  assert.match(partialWithFailures.emptyMessage, /3 commits could not be read/);

  const complete = summarizeDeletedScan({
    scanned: 42,
    failed: 0,
    found: 0,
    hasMore: false,
    branch: 'main',
  });
  assert.equal(complete.complete, true);
  assert.equal(complete.tone, 'ok');
  assert.match(complete.status, /Search completed through available history/);
  assert.match(complete.status, /scanned 42 commits on main/);
  assert.doesNotMatch(complete.status, /More history may exist/);
  assert.match(complete.emptyMessage, /search completed through all available GitHub history/i);
  assert.doesNotMatch(complete.emptyMessage, /More history may exist/);

  const completeWithFailures = summarizeDeletedScan({
    scanned: 1,
    failed: 1,
    found: 0,
    hasMore: false,
    branch: 'docs',
  });
  assert.equal(completeWithFailures.tone, 'warn');
  assert.match(completeWithFailures.emptyMessage, /could be inspected/);
  assert.match(completeWithFailures.emptyMessage, /1 commit could not be read/);

  const foundPartial = summarizeDeletedScan({
    scanned: 25,
    failed: 0,
    found: 2,
    hasMore: true,
    branch: 'main',
  });
  assert.match(foundPartial.status, /2 deleted or renamed-away Markdown\/MDX documents found so far/);

  const emptyHistory = summarizeDeletedScan({
    scanned: 0,
    failed: 0,
    found: 0,
    hasMore: false,
    branch: 'main',
  });
  assert.match(emptyHistory.status, /no commits on main/i);
  assert.match(emptyHistory.emptyTitle, /No commit history/i);
});

test('suggestRecoveryPath returns the original path when free and -recovered variants on collision', () => {
  const deleted = 'src/content/docs/guides/old-page.mdx';
  const root = 'src/content/docs';

  const free = suggestRecoveryPath(deleted, root, ['src/content/docs/guides/other.mdx']);
  assert.deepEqual(free, { path: deleted, collision: false });
  assert.equal('suggestion' in free, false);

  const collided = suggestRecoveryPath(deleted, root, [deleted, 'src/content/docs/guides/other.mdx']);
  assert.deepEqual(collided, {
    path: deleted,
    collision: true,
    suggestion: 'src/content/docs/guides/old-page-recovered.mdx',
  });

  const twice = suggestRecoveryPath(deleted, root, [
    deleted,
    'src/content/docs/guides/old-page-recovered.mdx',
    'src/content/docs/guides/old-page-recovered-2.mdx',
  ]);
  assert.equal(twice.collision, true);
  assert.equal(twice.suggestion, 'src/content/docs/guides/old-page-recovered-3.mdx');
});

test('suggestRecoveryPath normalizes paths, handles relocation and extensionless names', () => {
  const relocated = suggestRecoveryPath(
    'docs/legacy/page.md',
    'src/content/docs/',
    ['src/content/docs/page.md']
  );
  assert.deepEqual(relocated, {
    path: 'src/content/docs/page.md',
    collision: true,
    suggestion: 'src/content/docs/page-recovered.md',
  });

  const relocatedFree = suggestRecoveryPath('./docs/legacy\\page.md', 'src/content/docs', ['./src/content/docs/other.md']);
  assert.deepEqual(relocatedFree, { path: 'src/content/docs/page.md', collision: false });

  const extensionless = suggestRecoveryPath('src/content/docs/notes', 'src/content/docs', ['src/content/docs/notes']);
  assert.deepEqual(extensionless, {
    path: 'src/content/docs/notes',
    collision: true,
    suggestion: 'src/content/docs/notes-recovered',
  });

  const dottedDir = suggestRecoveryPath('src/content/docs/v1.0/guide', 'src/content/docs', [
    'src/content/docs/v1.0/guide',
    'src/content/docs/v1.0/guide-recovered',
  ]);
  assert.equal(dottedDir.suggestion, 'src/content/docs/v1.0/guide-recovered-2');

  assert.throws(() => suggestRecoveryPath('', 'src/content/docs', []), /required/i);
  assert.throws(() => suggestRecoveryPath('../outside.md', 'src/content/docs', []), /unsafe/i);
});

test('prepareRecoveryPlan creates new-file and explicit-overwrite recovery plans', () => {
  const content = '---\ntitle: Recovered\n---\nBody line\n';
  const input = {
    targetPath: 'src/content/docs/guides/old-recovered.mdx',
    deletedFrom: 'src/content/docs/guides/old.mdx',
    content,
    existingSha: null as string | null,
  };
  const plan = prepareRecoveryPlan(input);
  assert.equal(plan.path, input.targetPath);
  assert.equal(plan.targetPath, input.targetPath);
  assert.equal(plan.deletedFrom, input.deletedFrom);
  assert.equal(plan.existingSha, null);
  assert.equal(plan.content, content);
  assert.equal(plan.message, 'docs: recover src/content/docs/guides/old.mdx as src/content/docs/guides/old-recovered.mdx');
  assert.deepEqual(plan.files, [{ path: input.targetPath, content }]);
  assert.deepEqual(plan.expectedShas, { [input.targetPath]: null });
  assert.equal(plan.summary.additions, 4);
  assert.equal(plan.summary.deletions, 0);
  assert.equal(plan.summary.modifiedLines, 0);
  assert.deepEqual(plan.summary.willReverseSummary, ['+4 lines recovered as a new page']);

  const request = buildRestoreCommitRequest(plan, 'head-sha');
  assert.deepEqual(request.expectedShas, { [input.targetPath]: null });
  assert.equal(request.expectedHeadSha, 'head-sha');
  assert.equal(request.message, plan.message);

  // Existing path without allowOverwrite is rejected.
  assert.throws(
    () => prepareRecoveryPlan({ ...input, existingSha: 'blob-sha' }),
    /already exists/
  );
  const overwrite = prepareRecoveryPlan({
    ...input,
    existingSha: 'blob-sha',
    allowOverwrite: true,
    message: 'docs: recover with overwrite',
  });
  assert.equal(overwrite.message, 'docs: recover with overwrite');
  assert.equal(overwrite.existingSha, 'blob-sha');
  assert.deepEqual(overwrite.expectedShas, { [input.targetPath]: 'blob-sha' });
  assert.equal(overwrite.summary.willReverseSummary[0], '+4 lines recovered (overwrites the existing file)');
  const overwriteRequest = buildRestoreCommitRequest(overwrite, 'head');
  assert.equal(overwriteRequest.expectedShas?.[input.targetPath], 'blob-sha');

  // allowOverwrite false explicitly behaves like the default.
  assert.throws(
    () => prepareRecoveryPlan({ ...input, existingSha: 'blob-sha', allowOverwrite: false }),
    /already exists/
  );
});

test('prepareRecoveryPlan validates extension, content, paths and SHAs', () => {
  const base = {
    targetPath: 'src/content/docs/guide.mdx',
    deletedFrom: 'src/content/docs/old.mdx',
    content: 'content',
    existingSha: null as string | null,
  };
  assert.throws(() => prepareRecoveryPlan({ ...base, targetPath: 'src/content/docs/guide.txt' }), /\.md|mdx/i);
  assert.throws(() => prepareRecoveryPlan({ ...base, targetPath: 'src/content/docs/guide' }), /\.md|mdx/i);
  assert.throws(() => prepareRecoveryPlan({ ...base, targetPath: 'src/content/docs/guide.md.exe' }), /\.md|mdx/i);
  assert.throws(() => prepareRecoveryPlan({ ...base, content: '' }), /empty/i);
  assert.throws(() => prepareRecoveryPlan({ ...base, content: '  \n ' }), /empty/i);
  assert.throws(() => prepareRecoveryPlan({ ...base, targetPath: '../guide.mdx' }), /unsafe/i);
  assert.throws(() => prepareRecoveryPlan({ ...base, deletedFrom: '' }), /path/i);
  assert.throws(() => prepareRecoveryPlan({ ...base, existingSha: '   ' }), /existingSha/i);
  const md = prepareRecoveryPlan({ ...base, targetPath: 'src/content/docs/guide.MD' });
  assert.equal(md.files[0].path, 'src/content/docs/guide.MD');
});

/* ----------------------------------------------------------- asset plans */

test('prepareAssetRestorePlan normalizes base64 and pins the current blob SHA', () => {
  const rawBase64 = Buffer.from([0, 1, 2, 250, 255, 128]).toString('base64');
  const plan = prepareAssetRestorePlan({
    path: 'public/images/logo.png',
    currentSha: 'asset-current-sha',
    targetSha: 'asset-target-1234567',
    base64: `  ${rawBase64.slice(0, 4)}\n${rawBase64.slice(4)}  `,
  });
  assert.equal(plan.path, 'public/images/logo.png');
  assert.equal(plan.currentSha, 'asset-current-sha');
  assert.equal(plan.targetSha, 'asset-target-1234567');
  assert.equal(plan.message, 'docs: restore public/images/logo.png to asset-t');
  assert.deepEqual(plan.expectedShas, { 'public/images/logo.png': 'asset-current-sha' });
  assert.deepEqual(plan.files, [
    {
      path: 'public/images/logo.png',
      content: { base64: rawBase64 },
      encoding: 'base64',
    },
  ]);

  const custom = prepareAssetRestorePlan({
    path: 'public/font.woff2',
    currentSha: 'cur',
    targetSha: 'tgt',
    base64: 'AAAA',
    message: 'docs: restore font',
  });
  assert.equal(custom.message, 'docs: restore font');
});

test('prepareAssetRestorePlan rejects invalid base64, paths and SHAs', () => {
  const base = {
    path: 'public/images/logo.png',
    currentSha: 'cur',
    targetSha: 'tgt',
    base64: 'AAAA',
  };
  assert.throws(() => prepareAssetRestorePlan({ ...base, base64: '' }), /base64/i);
  assert.throws(() => prepareAssetRestorePlan({ ...base, base64: ' \n ' }), /base64/i);
  assert.throws(() => prepareAssetRestorePlan({ ...base, base64: 'abc' }), /base64/i);
  assert.throws(() => prepareAssetRestorePlan({ ...base, base64: '!!!!' }), /base64/i);
  assert.throws(() => prepareAssetRestorePlan({ ...base, base64: 'AA=A' }), /base64/i);
  assert.throws(() => prepareAssetRestorePlan({ ...base, path: '' }), /path/i);
  assert.throws(() => prepareAssetRestorePlan({ ...base, path: '../secret.png' }), /unsafe/i);
  assert.throws(() => prepareAssetRestorePlan({ ...base, currentSha: '' }), /current file SHA/i);
  assert.throws(() => prepareAssetRestorePlan({ ...base, targetSha: '' }), /target revision SHA/i);
});
