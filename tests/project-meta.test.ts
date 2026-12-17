import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FALLBACK_ACCENT,
  FALLBACK_ACCENT_LIGHT,
  hexColor,
  safeAccent,
} from '../src/lib/project-meta.ts';

test('hexColor accepts only plain six-digit hex values and normalises case', () => {
  assert.equal(hexColor('#BFE97E'), '#bfe97e');
  assert.equal(hexColor('  #3d6a12  '), '#3d6a12');
  for (const value of ['bfe97e', '#fff', '#1234567', '#gggggg', 'red', 'rgb(0,0,0)', '', null, undefined, 42]) {
    assert.equal(hexColor(value), '', String(value));
  }
});

test('safeAccent falls back for invalid or missing values', () => {
  assert.equal(safeAccent('#ABCDEF'), '#abcdef');
  assert.equal(safeAccent('not-a-colour'), FALLBACK_ACCENT);
  assert.equal(safeAccent(undefined), FALLBACK_ACCENT);
  assert.equal(safeAccent('var(--x); background:url(x)', FALLBACK_ACCENT_LIGHT), FALLBACK_ACCENT_LIGHT);
  assert.equal(safeAccent('', '#123456'), '#123456');
});
