import test from 'node:test';
import assert from 'node:assert/strict';
import { docImagePlugin } from '../src/lib/markdown-images.mjs';

function image(title) {
  return { type: 'element', tagName: 'img', properties: { src: '/_astro/x.webp', alt: 'Diagram', title }, children: [] };
}

function paragraph(child) {
  return { type: 'element', tagName: 'p', properties: {}, children: [child] };
}

function transform(child) {
  const tree = { type: 'root', children: [paragraph(child)] };
  docImagePlugin()(tree);
  return tree.children[0];
}

test('width and caption become a figure with a styled image', () => {
  const result = transform(image('ad:image w=60;c=Pipeline%20%26%20flow'));
  assert.equal(result.tagName, 'figure');
  assert.deepEqual(result.properties.className, ['vw-figure']);
  const img = result.children[0];
  assert.equal(img.properties.title, undefined);
  assert.match(img.properties.style, /width:60%/);
  assert.equal(result.children[1].tagName, 'figcaption');
  assert.equal(result.children[1].children[0].value, 'Pipeline & flow');
});

test('width alone keeps the paragraph and removes the marker', () => {
  const result = transform(image('ad:image w=35'));
  assert.equal(result.tagName, 'p');
  const img = result.children[0];
  assert.equal(img.properties.title, undefined);
  assert.match(img.properties.style, /width:35%/);
});

test('ordinary titles and images are untouched', () => {
  const child = image('Just a title');
  const result = transform(child);
  assert.equal(result.tagName, 'p');
  assert.equal(result.children[0].properties.title, 'Just a title');
  assert.equal(result.children[0].properties.style, undefined);
});

test('caption text is inserted as text, never as markup', () => {
  const result = transform(image('ad:image c=%3Cscript%3Ealert(1)%3C%2Fscript%3E'));
  const caption = result.children[1];
  assert.equal(caption.children[0].type, 'text');
  assert.equal(caption.children[0].value, '<script>alert(1)</script>');
});

test('alignment becomes display/margin styles and real title attributes survive the marker', () => {
  const centered = transform(image('ad:image w=60;a=center;t=Architecture%20overview;c=Diagram'));
  assert.equal(centered.tagName, 'figure');
  assert.equal(centered.properties.style, 'text-align:center');
  const img = centered.children[0];
  assert.equal(img.properties.title, 'Architecture overview');
  assert.match(img.properties.style, /width:60%/);
  assert.match(img.properties.style, /display:block/);
  assert.match(img.properties.style, /margin-left:auto;margin-right:auto/);
});

test('right and left alignment work with or without a caption', () => {
  // Without a caption the paragraph is kept and only the image itself is styled.
  const right = transform(image('ad:image a=right;t=Tooltip'));
  assert.equal(right.tagName, 'p');
  assert.equal(right.children[0].properties.title, 'Tooltip');
  assert.match(right.children[0].properties.style, /display:block/);
  assert.match(right.children[0].properties.style, /margin-left:auto;margin-right:0/);
  const left = transform(image('ad:image a=left'));
  assert.equal(left.tagName, 'p');
  assert.equal(left.children[0].properties.title, undefined);
  assert.ok(!/margin-left:auto/.test(left.children[0].properties.style || ''));
});
