import assert from 'node:assert/strict';
import test from 'node:test';

import { isSafeHref, validateDocument } from '../src/lib/editor/validation.ts';
import { MARK, NODE } from '../src/lib/editor/types.ts';
import type { DocNode, EditorDocument } from '../src/lib/editor/types.ts';

function doc(blocks: DocNode[]): EditorDocument {
  return { type: 'doc', attrs: { trailing: '\n', eol: 'lf' }, content: blocks };
}

function image(src: string): DocNode {
  return { type: NODE.image, attrs: { src, alt: 'alt' } };
}

function link(href: string): DocNode {
  return {
    type: NODE.paragraph,
    content: [{ type: NODE.text, text: 'Link', marks: [{ type: MARK.link, attrs: { href } }] }],
  };
}

function errorsFor(document: EditorDocument): string[] {
  return validateDocument(document)
    .filter((issue) => issue.level === 'error')
    .map((issue) => issue.message);
}

test('isSafeHref follows the shared link policy', () => {
  assert.equal(isSafeHref('./guides/'), true);
  assert.equal(isSafeHref('https://example.com'), true);
  assert.equal(isSafeHref('mailto:a@b.c'), true);
  assert.equal(isSafeHref('//evil.example'), false);
  assert.equal(isSafeHref('javascript:alert(1)'), false);
  assert.equal(isSafeHref('data:text/html,hi'), false);
});

test('image validation blocks data:, javascript: and protocol-relative sources', () => {
  for (const src of ['data:image/png;base64,AAAA', 'javascript:alert(1)', 'vbscript:msgbox(1)']) {
    const errors = errorsFor(doc([image(src)]));
    assert.ok(
      errors.some((message) => message.includes('blocked scheme')),
      src + ' -> ' + errors.join(' | ')
    );
  }
  for (const src of ['//cdn.example/a.png', '/\\cdn.example/a.png']) {
    const errors = errorsFor(doc([image(src)]));
    assert.ok(
      errors.some((message) => message.includes('protocol-relative')),
      src + ' -> ' + errors.join(' | ')
    );
  }
});

test('image validation warns on remote and absolute paths without blocking them', () => {
  const remote = validateDocument(doc([image('https://example.com/a.png')]));
  assert.ok(remote.some((issue) => issue.level === 'warning' && issue.message.includes('loaded from another site')));
  assert.ok(!remote.some((issue) => issue.level === 'error' && issue.message.includes('Image')));

  const absolute = validateDocument(doc([image('/assets/a.png')]));
  assert.ok(absolute.some((issue) => issue.level === 'warning' && issue.message.includes('public absolute path')));
  assert.ok(!absolute.some((issue) => issue.level === 'error' && issue.message.includes('Image')));
});

test('link validation blocks protocol-relative targets', () => {
  const errors = errorsFor(doc([link('//evil.example')]));
  assert.ok(errors.some((message) => message.includes('blocked scheme')));
});

test('safe relative links and images pass validation without errors', () => {
  const errors = errorsFor(doc([link('./guides/saving/'), image('./images/grid.png')]));
  assert.deepEqual(errors, []);
});
