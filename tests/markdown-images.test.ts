import test from 'node:test';
import assert from 'node:assert/strict';
import { docImagePlugin } from '../src/lib/markdown-images.mjs';

interface HastNode {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: {
    src?: string;
    alt?: string;
    title?: string;
    style?: string;
    className?: string[];
    [key: string]: unknown;
  };
  children?: HastNode[];
}

function image(title?: string): HastNode {
  return { type: 'element', tagName: 'img', properties: { src: '/_astro/x.webp', alt: 'Diagram', title }, children: [] };
}

function paragraph(child: HastNode): HastNode {
  return { type: 'element', tagName: 'p', properties: {}, children: [child] };
}

function transform(child: HastNode): HastNode {
  const tree = { type: 'root', children: [paragraph(child)] };
  docImagePlugin()(tree);
  return tree.children[0];
}

function childrenOf(node: HastNode): HastNode[] {
  return node.children ?? [];
}

test('width and caption become a figure with a styled image', () => {
  const result = transform(image('ad:image w=60;c=Pipeline%20%26%20flow'));
  assert.equal(result.tagName, 'figure');
  assert.deepEqual(result.properties?.className, ['vw-figure']);
  const caption = childrenOf(result)[1];
  assert.equal(childrenOf(result)[0].properties?.title, undefined);
  assert.match(childrenOf(result)[0].properties?.style ?? '', /width:60%/);
  assert.equal(caption.tagName, 'figcaption');
  assert.equal(childrenOf(caption)[0].value, 'Pipeline & flow');
});

test('width alone keeps the paragraph and removes the marker', () => {
  const result = transform(image('ad:image w=35'));
  assert.equal(result.tagName, 'p');
  const img = childrenOf(result)[0];
  assert.equal(img.properties?.title, undefined);
  assert.match(img.properties?.style ?? '', /width:35%/);
});

test('ordinary titles and images are untouched', () => {
  const result = transform(image('Just a title'));
  assert.equal(result.tagName, 'p');
  assert.equal(childrenOf(result)[0].properties?.title, 'Just a title');
  assert.equal(childrenOf(result)[0].properties?.style, undefined);
});

test('caption text is inserted as text, never as markup', () => {
  const result = transform(image('ad:image c=%3Cscript%3Ealert(1)%3C%2Fscript%3E'));
  const caption = childrenOf(result)[1];
  assert.equal(childrenOf(caption)[0].type, 'text');
  assert.equal(childrenOf(caption)[0].value, '<script>alert(1)</script>');
});

test('alignment becomes display/margin styles and real title attributes survive the marker', () => {
  const centered = transform(image('ad:image w=60;a=center;t=Architecture%20overview;c=Diagram'));
  assert.equal(centered.tagName, 'figure');
  assert.equal(centered.properties?.style, 'text-align:center');
  const img = childrenOf(centered)[0];
  assert.equal(img.properties?.title, 'Architecture overview');
  assert.match(img.properties?.style ?? '', /width:60%/);
  assert.match(img.properties?.style ?? '', /display:block/);
  assert.match(img.properties?.style ?? '', /margin-left:auto;margin-right:auto/);
});

test('right and left alignment work with or without a caption', () => {
  // Without a caption the paragraph is kept and only the image itself is styled.
  const right = transform(image('ad:image a=right;t=Tooltip'));
  assert.equal(right.tagName, 'p');
  const rightImg = childrenOf(right)[0];
  assert.equal(rightImg.properties?.title, 'Tooltip');
  assert.match(rightImg.properties?.style ?? '', /display:block/);
  assert.match(rightImg.properties?.style ?? '', /margin-left:auto;margin-right:0/);
  const left = transform(image('ad:image a=left'));
  assert.equal(left.tagName, 'p');
  const leftImg = childrenOf(left)[0];
  assert.equal(leftImg.properties?.title, undefined);
  assert.ok(!/margin-left:auto/.test(leftImg.properties?.style ?? ''));
});
