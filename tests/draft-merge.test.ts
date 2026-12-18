import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeLineDiff,
  resolveMergeConflicts,
  threeWayMerge,
  type DiffLine,
  type MergeChoice,
  type MergeConflict,
} from '../src/lib/console/draft-merge.ts';

function conflictBlock(local: string[], remote: string[]): string[] {
  return ['<<<<<<< LOCAL', ...local, '=======', ...remote, '>>>>>>> REMOTE'];
}

test('computeLineDiff numbers equal, removed and added lines without terminators', () => {
  const diff = computeLineDiff('one\ntwo\nthree\n', 'one\nTWO\nthree\nfour\n');
  assert.deepEqual(diff, [
    { type: 'equal', text: 'one', baseLine: 1, otherLine: 1 },
    { type: 'removed', text: 'two', baseLine: 2, otherLine: null },
    { type: 'added', text: 'TWO', baseLine: null, otherLine: 2 },
    { type: 'equal', text: 'three', baseLine: 3, otherLine: 3 },
    { type: 'added', text: 'four', baseLine: null, otherLine: 4 },
  ] satisfies DiffLine[]);
});

test('computeLineDiff handles pure insertions, deletions and identical texts', () => {
  assert.deepEqual(computeLineDiff('a\nb\n', 'a\nx\nb\n'), [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'added', text: 'x', baseLine: null, otherLine: 2 },
    { type: 'equal', text: 'b', baseLine: 2, otherLine: 3 },
  ] satisfies DiffLine[]);

  assert.deepEqual(computeLineDiff('a\nx\nb\n', 'a\nb\n'), [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'removed', text: 'x', baseLine: 2, otherLine: null },
    { type: 'equal', text: 'b', baseLine: 3, otherLine: 2 },
  ] satisfies DiffLine[]);

  assert.deepEqual(computeLineDiff('a\nb\n', 'a\nb\n'), [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'equal', text: 'b', baseLine: 2, otherLine: 2 },
  ] satisfies DiffLine[]);

  assert.deepEqual(computeLineDiff('', ''), []);
});

test('computeLineDiff represents empty final lines and trailing-newline changes predictably', () => {
  // Removing a blank line: the removed line is the empty line at base line 2.
  assert.deepEqual(computeLineDiff('a\n\nb\n', 'a\nb\n'), [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'removed', text: '', baseLine: 2, otherLine: null },
    { type: 'equal', text: 'b', baseLine: 3, otherLine: 2 },
  ] satisfies DiffLine[]);

  // Appending a blank line: added empty line at other line 2.
  assert.deepEqual(computeLineDiff('a\n', 'a\n\n'), [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'added', text: '', baseLine: null, otherLine: 2 },
  ] satisfies DiffLine[]);

  // A lone newline is one empty line; no phantom line for normal newline-terminated files.
  assert.deepEqual(computeLineDiff('', '\n'), [
    { type: 'added', text: '', baseLine: null, otherLine: 1 },
  ] satisfies DiffLine[]);

  assert.deepEqual(computeLineDiff('a\nb\n', 'a\nb\n'), [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'equal', text: 'b', baseLine: 2, otherLine: 2 },
  ] satisfies DiffLine[]);

  // Trailing-newline-only changes show up as an added/removed empty final line (never a phantom one).
  assert.deepEqual(computeLineDiff('a', 'a\n'), [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'added', text: '', baseLine: null, otherLine: 2 },
  ] satisfies DiffLine[]);
  assert.deepEqual(computeLineDiff('a\n', 'a'), [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'removed', text: '', baseLine: 2, otherLine: null },
  ] satisfies DiffLine[]);
  // When content changed on the last line too, the newline difference rides along with it.
  assert.deepEqual(computeLineDiff('a\n', 'a\nb\n'), [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'added', text: 'b', baseLine: null, otherLine: 2 },
  ] satisfies DiffLine[]);
  assert.deepEqual(computeLineDiff('a\nb\n', 'a\nB'), [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'removed', text: 'b', baseLine: 2, otherLine: null },
    { type: 'added', text: 'B', baseLine: null, otherLine: 2 },
  ] satisfies DiffLine[]);
  // No extra phantom for a new page that ends with a newline.
  assert.deepEqual(computeLineDiff('', 'a\nb\n'), [
    { type: 'added', text: 'a', baseLine: null, otherLine: 1 },
    { type: 'added', text: 'b', baseLine: null, otherLine: 2 },
  ] satisfies DiffLine[]);
  assert.deepEqual(computeLineDiff('', '\n'), [
    { type: 'added', text: '', baseLine: null, otherLine: 1 },
  ] satisfies DiffLine[]);
});

test('computeLineDiff normalizes CRLF to LF', () => {
  const diff = computeLineDiff('a\r\nb\r\n', 'a\nB\r\n');
  assert.deepEqual(diff, [
    { type: 'equal', text: 'a', baseLine: 1, otherLine: 1 },
    { type: 'removed', text: 'b', baseLine: 2, otherLine: null },
    { type: 'added', text: 'B', baseLine: null, otherLine: 2 },
  ] satisfies DiffLine[]);
  for (const line of diff) assert.ok(!line.text.includes('\r'));
});

test('merges non-overlapping edits from local and remote without touching other lines', () => {
  const base = 'a\nb\nc\nd\ne\n';
  const local = 'a\nB\nc\nd\ne\n';
  const remote = 'a\nb\nc\nD\ne\n';
  const result = threeWayMerge(base, local, remote);

  assert.equal(result.mergedText, 'a\nB\nc\nD\ne\n');
  assert.equal(result.clean, true);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);
  assert.equal(result.baseText, base);
  assert.equal(result.localText, local);
  assert.equal(result.remoteText, remote);
  assert.ok(!result.mergedText.includes('<<<<<<<'));
});

test('merges adjacent non-overlapping line edits cleanly', () => {
  const base = '1\n2\n3\n4\n5\n';
  const local = '1\nTWO\n3\n4\n5\n';
  const remote = '1\n2\nTHREE\n4\nFIVE\n';
  const result = threeWayMerge(base, local, remote);

  assert.equal(result.mergedText, '1\nTWO\nTHREE\n4\nFIVE\n');
  assert.equal(result.clean, true);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 2);
});

test('merges identical edits on both sides cleanly and once', () => {
  const base = 'a\nb\nc\n';
  const result = threeWayMerge(base, 'a\nX\nc\n', 'a\nX\nc\n');

  assert.equal(result.mergedText, 'a\nX\nc\n');
  assert.equal(result.clean, true);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);

  const deletion = threeWayMerge(base, 'a\nc\n', 'a\nc\n');
  assert.equal(deletion.mergedText, 'a\nc\n');
  assert.equal(deletion.clean, true);
  assert.equal(deletion.localChanges, 1);
  assert.equal(deletion.remoteChanges, 1);
});

test('merges identical insertions at the same point once', () => {
  const result = threeWayMerge('a\nb\n', 'a\nx\nb\n', 'a\nx\nb\n');
  assert.equal(result.mergedText, 'a\nx\nb\n');
  assert.equal(result.clean, true);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);
});

test('same replacement text at different base ranges is two independent clean edits', () => {
  const result = threeWayMerge('a\nx\nb\nx\nc\n', 'a\nX\nb\nx\nc\n', 'a\nx\nb\nX\nc\n');
  assert.equal(result.mergedText, 'a\nX\nb\nX\nc\n');
  assert.equal(result.clean, true);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);
});

test('overlapping edits of the same line conflict and keep both sides in markers', () => {
  const result = threeWayMerge('a\nb\nc\n', 'a\nL\nc\n', 'a\nR\nc\n');
  const expectedMerged = ['a', ...conflictBlock(['L'], ['R']), 'c'].join('\n') + '\n';

  assert.equal(result.mergedText, expectedMerged);
  assert.equal(result.clean, false);
  assert.deepEqual(result.conflicts, [
    { id: 0, baseLines: ['b'], localLines: ['L'], remoteLines: ['R'] },
  ] satisfies MergeConflict[]);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);
  assert.ok(result.mergedText.includes('<<<<<<< LOCAL'));
  assert.ok(result.mergedText.includes('======='));
  assert.ok(result.mergedText.includes('>>>>>>> REMOTE'));
});

test('partially overlapping multi-line edits conflict over the whole joined range', () => {
  const result = threeWayMerge('a\nb\nc\nd\n', 'a\nX\nd\n', 'a\nb\nC\nd\n');

  assert.equal(result.clean, false);
  assert.deepEqual(result.conflicts, [
    { id: 0, baseLines: ['b', 'c'], localLines: ['X'], remoteLines: ['b', 'C'] },
  ] satisfies MergeConflict[]);
  assert.equal(
    result.mergedText,
    ['a', ...conflictBlock(['X'], ['b', 'C']), 'd'].join('\n') + '\n',
  );
});

test('edit vs delete of the same line conflicts without dropping either side', () => {
  const base = 'a\nb\nc\n';
  const local = 'a\nc\n';
  const remote = 'a\nB\nc\n';
  const result = threeWayMerge(base, local, remote);

  assert.equal(result.clean, false);
  assert.deepEqual(result.conflicts, [
    { id: 0, baseLines: ['b'], localLines: [], remoteLines: ['B'] },
  ] satisfies MergeConflict[]);
  assert.equal(
    result.mergedText,
    ['a', ...conflictBlock([], ['B']), 'c'].join('\n') + '\n',
  );

  // Reversed sides: local edits, remote deletes.
  const reversed = threeWayMerge(base, remote, local);
  assert.equal(reversed.clean, false);
  assert.deepEqual(reversed.conflicts, [
    { id: 0, baseLines: ['b'], localLines: ['B'], remoteLines: [] },
  ] satisfies MergeConflict[]);
  assert.equal(
    reversed.mergedText,
    ['a', ...conflictBlock(['B'], []), 'c'].join('\n') + '\n',
  );
});

test('deleting several lines that the other side edits conflicts over the deleted range', () => {
  const base = 'a\nb\nc\nd\ne\n';
  const local = 'a\ne\n';
  const remote = 'a\nb\nC\nd\ne\n';
  const result = threeWayMerge(base, local, remote);

  assert.equal(result.clean, false);
  assert.deepEqual(result.conflicts, [
    { id: 0, baseLines: ['b', 'c', 'd'], localLines: [], remoteLines: ['b', 'C', 'd'] },
  ] satisfies MergeConflict[]);
  assert.equal(
    result.mergedText,
    ['a', ...conflictBlock([], ['b', 'C', 'd']), 'e'].join('\n') + '\n',
  );
});

test('insertions at different positions merge cleanly', () => {
  const base = 'a\nb\nc\n';
  const result = threeWayMerge(base, 'a\nX\nb\nc\n', 'a\nb\nY\nc\n');

  assert.equal(result.mergedText, 'a\nX\nb\nY\nc\n');
  assert.equal(result.clean, true);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);

  const ends = threeWayMerge(base, 'X\na\nb\nc\n', 'a\nb\nc\nY\n');
  assert.equal(ends.mergedText, 'X\na\nb\nc\nY\n');
  assert.equal(ends.clean, true);
});

test('two different insertions at the same base point conflict', () => {
  const result = threeWayMerge('a\nb\n', 'a\nL\nb\n', 'a\nR\nb\n');

  assert.equal(result.clean, false);
  assert.deepEqual(result.conflicts, [
    { id: 0, baseLines: [], localLines: ['L'], remoteLines: ['R'] },
  ] satisfies MergeConflict[]);
  assert.equal(
    result.mergedText,
    ['a', ...conflictBlock(['L'], ['R']), 'b'].join('\n') + '\n',
  );
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);
});

test('insertions at the boundary of another side edit are composable, inside it conflict', () => {
  const base = 'a\nb\nc\nd\n';

  // Insertion before base line b (point 1) plus an edit of b: insertion first.
  const before = threeWayMerge(base, 'a\nX\nb\nc\nd\n', 'a\nB\nc\nd\n');
  assert.equal(before.mergedText, 'a\nX\nB\nc\nd\n');
  assert.equal(before.clean, true);

  // Insertion after b (point 2) plus an edit of b: insertion after the edit.
  const after = threeWayMerge(base, 'a\nB\nc\nd\n', 'a\nb\nY\nc\nd\n');
  assert.equal(after.mergedText, 'a\nB\nY\nc\nd\n');
  assert.equal(after.clean, true);

  // Insertion strictly inside a replaced range conflicts over that range.
  const inside = threeWayMerge(base, 'a\nX\nd\n', 'a\nb\nY\nc\nd\n');
  assert.equal(inside.clean, false);
  assert.deepEqual(inside.conflicts, [
    { id: 0, baseLines: ['b', 'c'], localLines: ['X'], remoteLines: ['b', 'Y', 'c'] },
  ] satisfies MergeConflict[]);
  assert.equal(
    inside.mergedText,
    ['a', ...conflictBlock(['X'], ['b', 'Y', 'c']), 'd'].join('\n') + '\n',
  );
});

test('a conflict groups all connected hunks from both sides', () => {
  const base = 'a\nb\nc\nd\ne\nf\n';
  // Local edits b and e separately; remote replaces b..e in one hunk.
  const local = 'a\nB\nc\nd\nE\nf\n';
  const remote = 'a\nR\nf\n';
  const result = threeWayMerge(base, local, remote);

  assert.equal(result.clean, false);
  assert.equal(result.conflicts.length, 1);
  assert.deepEqual(result.conflicts, [
    {
      id: 0,
      baseLines: ['b', 'c', 'd', 'e'],
      localLines: ['B', 'c', 'd', 'E'],
      remoteLines: ['R'],
    },
  ] satisfies MergeConflict[]);
  assert.equal(
    result.mergedText,
    ['a', ...conflictBlock(['B', 'c', 'd', 'E'], ['R']), 'f'].join('\n') + '\n',
  );
  assert.equal(result.localChanges, 2);
  assert.equal(result.remoteChanges, 1);
  assert.equal(resolveMergeConflicts(result, { 0: 'remote' }).text, 'a\nR\nf\n');
});

test('handles an empty base (new page) sensibly', () => {
  const emptyLocal = threeWayMerge('', 'new\n', '');
  assert.equal(emptyLocal.mergedText, 'new\n');
  assert.equal(emptyLocal.clean, true);
  assert.deepEqual(emptyLocal.conflicts, []);
  assert.equal(emptyLocal.localChanges, 1);
  assert.equal(emptyLocal.remoteChanges, 0);

  const emptyRemote = threeWayMerge('', '', 'remote\n');
  assert.equal(emptyRemote.mergedText, 'remote\n');
  assert.equal(emptyRemote.clean, true);
  assert.equal(emptyRemote.localChanges, 0);
  assert.equal(emptyRemote.remoteChanges, 1);

  const identical = threeWayMerge('', 'same\n', 'same\n');
  assert.equal(identical.mergedText, 'same\n');
  assert.equal(identical.clean, true);
  assert.deepEqual(identical.conflicts, []);
  assert.equal(identical.localChanges, 1);
  assert.equal(identical.remoteChanges, 1);

  const different = threeWayMerge('', 'local\n', 'remote\n');
  assert.equal(different.clean, false);
  assert.deepEqual(different.conflicts, [
    { id: 0, baseLines: [], localLines: ['local'], remoteLines: ['remote'] },
  ] satisfies MergeConflict[]);
  assert.equal(
    different.mergedText,
    conflictBlock(['local'], ['remote']).join('\n') + '\n',
  );
  assert.equal(different.localChanges, 1);
  assert.equal(different.remoteChanges, 1);
  assert.equal(resolveMergeConflicts(different, { 0: 'local' }).text, 'local\n');
  assert.equal(resolveMergeConflicts(different, { 0: 'remote' }).text, 'remote\n');

  const nothing = threeWayMerge('', '', '');
  assert.equal(nothing.mergedText, '');
  assert.equal(nothing.clean, true);
  assert.deepEqual(nothing.conflicts, []);
  assert.equal(nothing.localChanges, 0);
  assert.equal(nothing.remoteChanges, 0);
});

test('new page without trailing newlines keeps that choice in conflicts and resolution', () => {
  const result = threeWayMerge('', 'local', 'remote');
  assert.equal(result.mergedText, conflictBlock(['local'], ['remote']).join('\n'));
  assert.equal(result.mergedText.endsWith('\n'), false);
  assert.equal(resolveMergeConflicts(result, {}).text, result.mergedText);
  assert.equal(resolveMergeConflicts(result, { 0: 'local' }).text, 'local');
  assert.equal(resolveMergeConflicts(result, { 0: 'remote' }).text, 'remote');
});

test('removing all lines conflicts with an edit on the remote side', () => {
  const base = 'a\nb\nc\n';
  const result = threeWayMerge(base, '', 'a\nB\nc\n');

  assert.equal(result.clean, false);
  assert.deepEqual(result.conflicts, [
    { id: 0, baseLines: ['a', 'b', 'c'], localLines: [], remoteLines: ['a', 'B', 'c'] },
  ] satisfies MergeConflict[]);
  // Local is empty so it has no say over the ending of remote's content; it still has no newline itself.
  const expected = conflictBlock([], ['a', 'B', 'c']).join('\n') + '\n';
  assert.equal(result.mergedText, expected);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);

  assert.deepEqual(resolveMergeConflicts(result, { 0: 'local' }), { text: '', unresolved: [] });
  assert.deepEqual(resolveMergeConflicts(result, { 0: 'remote' }), {
    text: 'a\nB\nc\n',
    unresolved: [],
  });
});

test('normalizes CRLF input to LF output and merges cleanly across line endings', () => {
  const result = threeWayMerge(
    'a\r\nb\r\n',
    'A\r\nb\r\n',
    'a\r\nb\r\nc\r\n',
  );
  assert.equal(result.mergedText, 'A\nb\nc\n');
  assert.equal(result.clean, true);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);
  assert.ok(!result.mergedText.includes('\r'));
  // Inputs are reported back verbatim.
  assert.equal(result.baseText, 'a\r\nb\r\n');

  const conflicting = threeWayMerge('a\r\nb\r\n', 'a\r\nL\r\n', 'a\r\nR\r\n');
  assert.equal(conflicting.mergedText, 'a\n' + conflictBlock(['L'], ['R']).join('\n') + '\n');
});

test('preserves trailing-newline semantics in merged and resolved output', () => {
  // Remote edits line 1; local appends a line without a trailing newline.
  const noNewlineTail = threeWayMerge('a\nb\n', 'a\nb\nc', 'A\nb\n');
  assert.equal(noNewlineTail.mergedText, 'A\nb\nc');
  assert.equal(noNewlineTail.clean, true);

  // Base without trailing newline stays without it when remote only edits a line.
  const noBaseNewline = threeWayMerge('a\nb', 'a\nb\nc', 'a\nB');
  assert.equal(noBaseNewline.mergedText, 'a\nB\nc');
  assert.equal(noBaseNewline.clean, true);

  // Local only removes the base trailing newline; remote edits an earlier line.
  const removedNewline = threeWayMerge('a\nb\n', 'a\nb', 'A\nb\n');
  assert.equal(removedNewline.mergedText, 'A\nb');
  assert.equal(removedNewline.clean, true);
  assert.equal(removedNewline.localChanges, 0);
  assert.equal(removedNewline.remoteChanges, 1);

  // Local only adds the base trailing newline; remote edits the line.
  const addedNewline = threeWayMerge('a', 'a\n', 'A');
  assert.equal(addedNewline.mergedText, 'A\n');
  assert.equal(addedNewline.clean, true);
  assert.equal(addedNewline.localChanges, 0);
  assert.equal(addedNewline.remoteChanges, 1);

  // Appending a real blank line is one clean local hunk plus remote's edit.
  const blankLine = threeWayMerge('a\n', 'a\n\n', 'A\n');
  assert.equal(blankLine.mergedText, 'A\n\n');
  assert.equal(blankLine.clean, true);
  assert.equal(blankLine.localChanges, 1);
  assert.equal(blankLine.remoteChanges, 1);

  // Deleting all lines while remote appends a line keeps only the appended line.
  const emptiedThenAppended = threeWayMerge('a\nb\n', '', 'a\nb\nc\n');
  assert.equal(emptiedThenAppended.clean, true);
  assert.equal(emptiedThenAppended.mergedText, 'c\n');

  // A conflict at the end of the file lets the chosen side decide the final newline.
  const trailingConflict = threeWayMerge('a\nb\n', 'a\nB', 'a\nB2\n');
  assert.equal(trailingConflict.clean, false);
  assert.equal(
    trailingConflict.mergedText,
    'a\n' + conflictBlock(['B'], ['B2']).join('\n'),
  );
  assert.equal(resolveMergeConflicts(trailingConflict, { 0: 'local' }).text, 'a\nB');
  assert.equal(resolveMergeConflicts(trailingConflict, { 0: 'remote' }).text, 'a\nB2\n');
});

test('handles unicode content in clean merges and conflicts', () => {
  const base = [
    '---',
    'title: 标题',
    '---',
    '# Héllo 🌍',
    '',
    'café line',
    '日本語の行',
    'last line',
    '',
  ].join('\n');
  const local = base.replace('café line', 'naïve café ☕');
  const remote = base.replace('日本語の行', '中文行 🚀').replace('last line\n', 'last line\nПривет\n');

  const clean = threeWayMerge(base, local, remote);
  assert.equal(clean.clean, true);
  assert.equal(clean.localChanges, 1);
  assert.equal(clean.remoteChanges, 2);
  assert.equal(
    clean.mergedText,
    [
      '---',
      'title: 标题',
      '---',
      '# Héllo 🌍',
      '',
      'naïve café ☕',
      '中文行 🚀',
      'last line',
      'Привет',
      '',
    ].join('\n'),
  );

  const conflict = threeWayMerge('x\nα\nω\n', 'x\nβ\nω\n', 'x\nγ\nω\n');
  assert.equal(conflict.clean, false);
  assert.deepEqual(conflict.conflicts, [
    { id: 0, baseLines: ['α'], localLines: ['β'], remoteLines: ['γ'] },
  ] satisfies MergeConflict[]);
  assert.equal(conflict.mergedText, 'x\n' + conflictBlock(['β'], ['γ']).join('\n') + '\nω\n');
});

test('handles repeated identical lines without misplacing edits', () => {
  const result = threeWayMerge('x\nx\nx\nx\n', 'x\nY\nx\nx\n', 'x\nx\nx\nZ\n');
  assert.equal(result.mergedText, 'x\nY\nx\nZ\n');
  assert.equal(result.clean, true);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);

  const repeatedKeywords = 'return;\n}\nreturn;\n}\nreturn;\n}\n';
  const localKeyword = 'return;\n}\nreturn 1;\n}\nreturn;\n}\n';
  const remoteKeyword = 'return;\n}\nreturn;\n}\nreturn 2;\n}\n';
  const merged = threeWayMerge(repeatedKeywords, localKeyword, remoteKeyword);
  assert.equal(merged.clean, true);
  assert.equal(merged.localChanges, 1);
  assert.equal(merged.remoteChanges, 1);
  assert.equal(
    merged.mergedText,
    'return;\n}\nreturn 1;\n}\nreturn 2;\n}\n',
  );
});

test('counts hunks, not changed lines', () => {
  const base = 'a\nb\nc\nd\ne\n';
  const local = 'a\nX\nY\nc\nd\nZ\n'; // one multi-line replacement + one single-line replacement
  const remote = 'a\nb\nc\nd\n'; // deletion of the last line

  const result = threeWayMerge(base, local, base);
  assert.equal(result.mergedText, local);
  assert.equal(result.clean, true);
  assert.equal(result.localChanges, 2);
  assert.equal(result.remoteChanges, 0);

  // Local replaces b,c with X,Y while remote deletes d: adjacent, not overlapping.
  const adjacent = threeWayMerge(base, 'a\nX\nY\nd\ne\n', 'a\nb\nc\ne\n');
  assert.equal(adjacent.clean, true);
  assert.equal(adjacent.mergedText, 'a\nX\nY\ne\n');
  assert.equal(adjacent.localChanges, 1);
  assert.equal(adjacent.remoteChanges, 1);
});

test('resolveMergeConflicts resolves all, some or none of multiple conflicts', () => {
  const base = 'a\nb\nc\nd\ne\nf\ng\n';
  const local = 'a\nL1\nc\nd\ne\nL2\ng\n';
  const remote = 'a\nR1\nc\nd\ne\nR2\ng\n';
  const result = threeWayMerge(base, local, remote);

  assert.equal(result.clean, false);
  assert.deepEqual(result.conflicts, [
    { id: 0, baseLines: ['b'], localLines: ['L1'], remoteLines: ['R1'] },
    { id: 1, baseLines: ['f'], localLines: ['L2'], remoteLines: ['R2'] },
  ] satisfies MergeConflict[]);
  const expectedMerged =
    'a\n' +
    conflictBlock(['L1'], ['R1']).join('\n') +
    '\nc\nd\ne\n' +
    conflictBlock(['L2'], ['R2']).join('\n') +
    '\ng\n';
  assert.equal(result.mergedText, expectedMerged);
  assert.equal(result.localChanges, 2);
  assert.equal(result.remoteChanges, 2);

  assert.deepEqual(resolveMergeConflicts(result, { 0: 'local', 1: 'remote' }), {
    text: 'a\nL1\nc\nd\ne\nR2\ng\n',
    unresolved: [],
  });
  assert.deepEqual(resolveMergeConflicts(result, { 0: 'remote', 1: 'local' }), {
    text: 'a\nR1\nc\nd\ne\nL2\ng\n',
    unresolved: [],
  });
  assert.deepEqual(resolveMergeConflicts(result, { 0: 'local', 1: 'local' }), {
    text: local,
    unresolved: [],
  });
  assert.deepEqual(resolveMergeConflicts(result, { 0: 'remote', 1: 'remote' }), {
    text: remote,
    unresolved: [],
  });

  // No choices: every conflict stays as markers and is reported unresolved.
  assert.deepEqual(resolveMergeConflicts(result, {}), {
    text: expectedMerged,
    unresolved: [0, 1],
  });

  // Partial choice: conflict 0 stays as its marker block in place.
  const partial = resolveMergeConflicts(result, { 1: 'remote' });
  assert.deepEqual(partial, {
    text:
      'a\n' +
      conflictBlock(['L1'], ['R1']).join('\n') +
      '\nc\nd\ne\nR2\ng\n',
    unresolved: [0],
  });
  assert.ok(partial.text.includes('<<<<<<< LOCAL'));
  assert.ok(!partial.text.includes('R2\n>>>>>>> REMOTE'));
});

test('resolveMergeConflicts accepts numeric-string keys and treats invalid values as unresolved', () => {
  const result = threeWayMerge(
    'a\nb\nc\nd\ne\nf\ng\n',
    'a\nL1\nc\nd\ne\nL2\ng\n',
    'a\nR1\nc\nd\ne\nR2\ng\n',
  );

  const stringKeys: Record<number, MergeChoice> = { '0': 'remote', '1': 'local' };
  assert.deepEqual(resolveMergeConflicts(result, stringKeys), {
    text: 'a\nR1\nc\nd\ne\nL2\ng\n',
    unresolved: [],
  });

  const partialStringKey: Record<number, MergeChoice> = { '1': 'remote' };
  assert.deepEqual(resolveMergeConflicts(result, partialStringKey), {
    text:
      'a\n' +
      conflictBlock(['L1'], ['R1']).join('\n') +
      '\nc\nd\ne\nR2\ng\n',
    unresolved: [0],
  });

  const invalid = { 0: 'both', 1: 'local' } as unknown as Record<number, MergeChoice>;
  const invalidResult = resolveMergeConflicts(result, invalid);
  assert.deepEqual(invalidResult.unresolved, [0]);
  assert.ok(invalidResult.text.includes('<<<<<<< LOCAL\nL1\n=======\nR1\n>>>>>>> REMOTE'));
  assert.ok(invalidResult.text.includes('\nc\nd\ne\nL2\ng\n'));
});

test('resolveMergeConflicts on a clean merge returns the merged text untouched', () => {
  const base = 'a\nb\nc\n';
  const result = threeWayMerge(base, 'a\nL\nc\n', 'A\nb\nc\n');
  assert.equal(result.clean, true);

  assert.deepEqual(resolveMergeConflicts(result, {}), {
    text: result.mergedText,
    unresolved: [],
  });
  assert.deepEqual(resolveMergeConflicts(result, { 0: 'remote' }), {
    text: 'A\nL\nc\n',
    unresolved: [],
  });
});

test('conflict resolution is not confused by marker-like draft content', () => {
  const base = 'title\nold\nfooter\n';
  const local = 'title\n=======\nfooter\n';
  const remote = 'title\n>>>>>>> REMOTE\nfooter\n';
  const result = threeWayMerge(base, local, remote);

  assert.deepEqual(result.conflicts, [
    { id: 0, baseLines: ['old'], localLines: ['======='], remoteLines: ['>>>>>>> REMOTE'] },
  ] satisfies MergeConflict[]);
  assert.equal(resolveMergeConflicts(result, { 0: 'local' }).text, local);
  assert.equal(resolveMergeConflicts(result, { 0: 'remote' }).text, remote);

  // Local content of conflict 0 contains a full fake conflict block; conflict 1 is separate.
  const trickyBase = 'a\nb\nc\nd\ne\n';
  const trickyLocal = [
    'a',
    '<<<<<<< LOCAL',
    'fake',
    '=======',
    'fake2',
    '>>>>>>> REMOTE',
    'c',
    'd',
    'L2',
    'e',
    '',
  ].join('\n');
  const trickyRemote = 'a\nR1\nc\nd\nR2\ne\n';
  const tricky = threeWayMerge(trickyBase, trickyLocal, trickyRemote);
  assert.equal(tricky.conflicts.length, 2);

  const firstLocal = resolveMergeConflicts(tricky, { 0: 'local', 1: 'remote' });
  assert.deepEqual(firstLocal, {
    text: [
      'a',
      '<<<<<<< LOCAL',
      'fake',
      '=======',
      'fake2',
      '>>>>>>> REMOTE',
      'c',
      'd',
      'R2',
      'e',
      '',
    ].join('\n'),
    unresolved: [],
  });

  const secondLocal = resolveMergeConflicts(tricky, { 0: 'remote', 1: 'local' });
  assert.deepEqual(secondLocal, { text: 'a\nR1\nc\nd\nL2\ne\n', unresolved: [] });
});

test('merges a few thousand lines with many non-overlapping edits', () => {
  const count = 2000;
  const baseLines = Array.from({ length: count }, (_, i) => `line ${i}`);
  const localLines = baseLines.map((line, i) => (i % 10 === 0 ? `local ${i}` : line));
  const remoteLines = baseLines.map((line, i) => (i % 10 === 5 ? `remote ${i}` : line));

  const result = threeWayMerge(
    baseLines.join('\n') + '\n',
    localLines.join('\n') + '\n',
    remoteLines.join('\n') + '\n',
  );

  assert.equal(result.clean, true);
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.localChanges, 200);
  assert.equal(result.remoteChanges, 200);
  const merged = result.mergedText.split('\n');
  assert.equal(merged.length, count + 1);
  assert.equal(merged[count], '');
  for (let i = 0; i < count; i++) {
    const expected =
      i % 10 === 0 ? `local ${i}` : i % 10 === 5 ? `remote ${i}` : baseLines[i];
    assert.equal(merged[i], expected, `mismatch at line ${i}`);
  }
});

test('merges a few thousand lines with edits at the start and end', () => {
  const count = 3000;
  const baseLines = Array.from({ length: count }, (_, i) => `row ${i} – ünïcode`);
  const localLines = baseLines.slice();
  localLines[0] = 'local first';
  localLines[1500] = 'local middle';
  localLines[count - 1] = 'local last';
  const remoteLines = baseLines.slice();
  remoteLines[10] = 'remote early';
  remoteLines[2000] = 'remote late';

  const result = threeWayMerge(
    baseLines.join('\n') + '\n',
    localLines.join('\n') + '\n',
    remoteLines.join('\n') + '\n',
  );

  assert.equal(result.clean, true);
  assert.equal(result.localChanges, 3);
  assert.equal(result.remoteChanges, 2);
  const merged = result.mergedText.split('\n');
  assert.equal(merged.length, count + 1);
  assert.equal(merged[0], 'local first');
  assert.equal(merged[10], 'remote early');
  assert.equal(merged[1500], 'local middle');
  assert.equal(merged[2000], 'remote late');
  assert.equal(merged[count - 1], 'local last');
  assert.equal(merged[count], '');
  assert.equal(merged[999], baseLines[999]);
});

test('falls back sensibly when the differing middle exceeds the Myers depth guard', () => {
  const count = 2200; // completely different files need edit distance 4400 > 4096
  const baseLines = Array.from({ length: count }, (_, i) => `base ${i}`);
  const localLines = Array.from({ length: count }, (_, i) => `local ${i}`);
  const remoteLines = baseLines.slice();
  remoteLines[1100] = 'remote change';
  const base = baseLines.join('\n') + '\n';
  const local = localLines.join('\n') + '\n';
  const remote = remoteLines.join('\n') + '\n';

  const result = threeWayMerge(base, local, remote);
  assert.equal(result.clean, false);
  assert.equal(result.localChanges, 1);
  assert.equal(result.remoteChanges, 1);
  assert.equal(result.conflicts.length, 1);
  const [conflict] = result.conflicts;
  assert.equal(conflict.id, 0);
  assert.equal(conflict.baseLines.length, count);
  assert.equal(conflict.localLines.length, count);
  assert.equal(conflict.remoteLines.length, count);
  assert.equal(conflict.localLines[0], 'local 0');
  assert.equal(conflict.remoteLines[1100], 'remote change');
  assert.equal(conflict.remoteLines[1099], 'base 1099');
  assert.ok(result.mergedText.startsWith('<<<<<<< LOCAL\nlocal 0\n'));
  assert.ok(result.mergedText.endsWith('\n>>>>>>> REMOTE\n'));

  assert.deepEqual(resolveMergeConflicts(result, { 0: 'local' }), { text: local, unresolved: [] });
  assert.deepEqual(resolveMergeConflicts(result, { 0: 'remote' }), {
    text: remote,
    unresolved: [],
  });
});
