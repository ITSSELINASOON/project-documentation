import assert from 'node:assert/strict';
import test from 'node:test';

import {
  checkImageSrc,
  checkLinkHref,
  compactUrl,
  isProtocolRelative,
  isSafeLink,
  safeImageSrc,
  safeLinkHref,
  schemeOf,
} from '../src/lib/editor/url-policy.ts';

test('compactUrl strips whitespace and control characters', () => {
  assert.equal(compactUrl(' \tjava\nscript\u0000:alert(1) '), 'javascript:alert(1)');
  assert.equal(schemeOf(compactUrl(' JaVaScRiPt :alert(1)')), 'javascript');
  assert.equal(schemeOf('relative/path'), '');
  assert.equal(schemeOf('notes:page'), 'notes');
});

test('links allow relative, http, https, mailto and tel targets', () => {
  for (const href of [
    './guides/saving/',
    '../index',
    '/project-documentation/voxelworld/',
    '#heading',
    '?tab=one',
    'https://example.com/a?b=c#d',
    'http://example.com',
    'mailto:docs@example.com',
    'tel:+1234',
  ]) {
    const check = checkLinkHref(href);
    assert.equal(check.href, href.trim(), href);
    assert.equal(isSafeLink(href), true, href);
    assert.equal(safeLinkHref(href), href.trim(), href);
  }
});

test('links reject dangerous schemes, protocol-relative and backslash targets', () => {
  for (const href of [
    '',
    '   ',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//evil.example/path',
    '/\\evil.example/path',
    '\\\\evil.example\\share',
    '\\evil',
  ]) {
    const check = checkLinkHref(href);
    assert.equal(check.href, null, href);
    assert.equal(isSafeLink(href), false, href);
    assert.equal(safeLinkHref(href), null, href);
  }
  assert.equal(checkLinkHref('//evil.example').scheme, 'blocked');
  assert.equal(checkLinkHref('javascript:alert(1)').scheme, 'blocked');
  assert.equal(checkLinkHref(123).href, null);
});

test('image sources classify relative, absolute, remote, protocol-relative and blocked', () => {
  assert.deepEqual(checkImageSrc('./images/a.png'), { kind: 'relative', src: './images/a.png' });
  assert.deepEqual(checkImageSrc('/assets/a.png'), { kind: 'absolute', src: '/assets/a.png' });
  assert.deepEqual(checkImageSrc('https://example.com/a.png'), { kind: 'remote', src: 'https://example.com/a.png' });
  assert.deepEqual(checkImageSrc('  ./images/a.png  '), { kind: 'relative', src: './images/a.png' });
  assert.equal(safeImageSrc('./a.png'), './a.png');
  assert.equal(checkImageSrc('//cdn.example/a.png').kind, 'protocol-relative');
  assert.equal(checkImageSrc('/\\cdn.example/a.png').kind, 'protocol-relative');
  for (const src of [
    '',
    '   ',
    'data:image/png;base64,AAAA',
    'javascript:alert(1)',
    'vbscript:msgbox(1)',
    'file:///a.png',
    'notes:a.png',
  ]) {
    assert.equal(checkImageSrc(src).src, null, src);
    assert.equal(safeImageSrc(src), null, src);
  }
  assert.equal(checkImageSrc('data:image/png;base64,AAAA').kind, 'blocked');
  assert.equal(checkImageSrc(undefined).kind, 'empty');
});

test('isProtocolRelative only matches two leading slashes of either kind', () => {
  assert.equal(isProtocolRelative('//host'), true);
  assert.equal(isProtocolRelative('/\\host'), true);
  assert.equal(isProtocolRelative('\\/host'), true);
  assert.equal(isProtocolRelative('/one'), false);
  assert.equal(isProtocolRelative('one//two'), false);
});
