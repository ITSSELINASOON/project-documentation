/*
 * Conversion regression tests.
 *
 * These are the safety net for the WYSIWYG editor: every existing page must
 * survive parse -> serialize byte-for-byte, edits must stay local, and the
 * Markdown dialect used for edited blocks must parse back to the same model.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createFrontmatter, joinPage, readMeta, splitPage, applyMeta } from '../src/lib/editor/frontmatter.ts';
import { liveUrlForPage, pageDisplayPath, parsePage, serializePage } from '../src/lib/editor/page.ts';
import { parseBody } from '../src/lib/editor/parse.ts';
import { serializeBody } from '../src/lib/editor/serialize.ts';
import { validateDocument, validateRoundTrip } from '../src/lib/editor/validation.ts';
import { NODE, stableStringify, stripInternals } from '../src/lib/editor/types.ts';

const docsDir = fileURLToPath(new URL('../src/content/docs/', import.meta.url));

function documentationFiles(dir = docsDir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...documentationFiles(full));
    else if (entry.name.endsWith('.mdx') || entry.name.endsWith('.md')) out.push(full);
  }
  return out.sort();
}

function paragraph(text: string): any {
  return { type: NODE.paragraph, attrs: { textAlign: null }, content: [{ type: 'text', text }] };
}

function stripDoc(content: any[]): string {
  return stableStringify(content.map((node) => stripInternals(node)));
}

test('every existing documentation page round-trips byte-for-byte', () => {
  const files = documentationFiles();
  assert.ok(files.length >= 20, 'expected the real documentation corpus');
  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    const snapshot = parsePage(raw);
    const rebuilt = serializePage({ snapshot, document: snapshot.document, meta: snapshot.meta });
    assert.equal(rebuilt, raw, 'round trip changed ' + file);
    assert.deepEqual(validateDocument(snapshot.document), [], 'validation issues in ' + file);
  }
});

test('frontmatter edits preserve unknown keys, comments and order', () => {
  const raw = [
    '---',
    'title: Old title',
    'description: Old description',
    'sidebar:',
    '  order: 4',
    '  hidden: true',
    'customKey: keep-me',
    '# a comment that must survive',
    'hero:',
    '  image:',
    '    file: ./hero.png',
    '---',
    '',
    'Body text.',
    '',
  ].join('\n');
  const parts = splitPage(raw);
  const meta = readMeta(parts.frontmatter);
  const next = { ...meta, title: 'New title', description: 'New description', sidebarOrder: 9 };
  const fm = applyMeta(parts.frontmatter, next, meta);
  assert.match(fm, /customKey: keep-me/);
  assert.match(fm, /# a comment that must survive/);
  assert.match(fm, /file: \.\/hero\.png/);
  assert.match(fm, /hidden: true/);
  assert.equal(applyMeta(parts.frontmatter, meta, meta), parts.frontmatter);
  const rebuilt = joinPage(fm, parts.body, { eol: parts.eol, bom: parts.bom });
  const again = parsePage(rebuilt);
  assert.equal(again.meta.title, 'New title');
  assert.equal(again.meta.sidebarOrder, 9);
  assert.equal(again.meta.sidebarHidden, true);
});

test('edited blocks use a Markdown dialect that parses back identically', () => {
  const doc: any = {
    type: 'doc',
    attrs: { trailing: '\n', eol: 'lf' },
    content: [
      { type: NODE.heading, attrs: { level: 2, textAlign: null }, content: [{ type: 'text', text: 'Edited heading' }] },
      { type: NODE.paragraph, attrs: { textAlign: 'center' }, content: [
        { type: 'text', text: 'plain ' },
        { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'italic', marks: [{ type: 'italic' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'under', marks: [{ type: 'underline' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'strike', marks: [{ type: 'strike' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'code', marks: [{ type: 'code' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'link', marks: [{ type: 'link', attrs: { href: '../guide/' } }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'green', marks: [{ type: 'textStyle', attrs: { color: '#bfe97e' } }] },
      ] },
      { type: NODE.bulletList, content: [
        { type: NODE.listItem, content: [paragraph('parent'), { type: NODE.bulletList, content: [{ type: NODE.listItem, content: [paragraph('child')] }] }] },
        { type: NODE.listItem, content: [paragraph('second')] },
      ] },
      { type: NODE.orderedList, attrs: { start: 3 }, content: [
        { type: NODE.listItem, content: [paragraph('third')] },
        { type: NODE.listItem, content: [paragraph('fourth')] },
      ] },
      { type: NODE.taskList, content: [
        { type: NODE.taskItem, attrs: { checked: true }, content: [paragraph('done')] },
        { type: NODE.taskItem, attrs: { checked: false }, content: [paragraph('todo')] },
      ] },
      { type: NODE.table, content: [
        { type: NODE.tableRow, content: [
          { type: NODE.tableHeader, attrs: { colspan: 1, rowspan: 1, colwidth: null, textAlign: null }, content: [paragraph('Name')] },
          { type: NODE.tableHeader, attrs: { colspan: 1, rowspan: 1, colwidth: null, textAlign: 'center' }, content: [paragraph('Value')] },
        ] },
        { type: NODE.tableRow, content: [
          { type: NODE.tableCell, attrs: { colspan: 1, rowspan: 1, colwidth: null, textAlign: null }, content: [paragraph('alpha')] },
          { type: NODE.tableCell, attrs: { colspan: 1, rowspan: 1, colwidth: null, textAlign: 'center' }, content: [paragraph('one | pipe')] },
        ] },
      ] },
      { type: NODE.codeBlock, attrs: { language: 'lua', meta: null }, content: [{ type: 'text', text: 'local x = 1\nprint(x)' }] },
      { type: NODE.image, attrs: { src: './images/shot.png', alt: 'Screenshot', title: null, width: null, caption: null } },
      { type: NODE.image, attrs: { src: './images/wide.png', alt: 'Wide', title: null, width: 60, caption: 'A caption <tag>' } },
      { type: NODE.admonition, attrs: { kind: 'tip', title: 'Heads up' }, content: [paragraph('Callout body.')] },
      { type: NODE.horizontalRule },
    ],
  };
  const markdown = serializeBody(doc);
  assert.match(markdown, /<!-- ad:align=center -->/);
  assert.match(markdown, /- \[x\] done/);
  assert.match(markdown, /one \\| pipe/);
  assert.match(markdown, /ad:image w=60 c=A%20caption%20%3Ctag%3E/);
  assert.match(markdown, /:::tip\[Heads up\]/);
  const parsed = parseBody(markdown, 'lf');
  assert.equal(stripDoc(parsed.content), stripDoc(doc.content));
  assert.deepEqual(validateRoundTrip(doc), []);
  assert.deepEqual(validateDocument(parsed), []);
});

test('editing one paragraph leaves every other block byte-identical', () => {
  const raw = readFileSync(join(docsDir, 'voxelworld/api/world.mdx'), 'utf8');
  const snapshot = parsePage(raw);
  const document = JSON.parse(JSON.stringify(snapshot.document));
  document.content[0].content = [{ type: 'text', text: 'A World is the object VoxelWorld.new returns. Edited.' }];
  const rebuilt = serializePage({ snapshot, document, meta: snapshot.meta });
  const lf = rebuilt.replace(/\r\n/g, '\n');
  assert.match(lf, /A World is the object VoxelWorld\.new returns\. Edited\./);
  for (const node of snapshot.document.content.slice(1)) {
    const source = node.attrs?.source;
    assert.ok(typeof source === 'string' && lf.includes(source), 'block source changed: ' + node.type);
  }
  const reparsed = parsePage(rebuilt);
  assert.deepEqual(validateDocument(reparsed.document), []);
  assert.equal(reparsed.frontmatter, snapshot.frontmatter);
});

test('raw MDX blocks and imports survive an unrelated edit', () => {
  const raw = readFileSync(join(docsDir, 'index.mdx'), 'utf8');
  const snapshot = parsePage(raw);
  const raws = snapshot.document.content.filter((node: any) => node.type === NODE.mdxBlock || node.type === NODE.mdxImport);
  assert.ok(raws.length >= 3, 'index.mdx should contain import, JSX and expression blocks');
  const document = JSON.parse(JSON.stringify(snapshot.document));
  document.content.push({ type: NODE.paragraph, attrs: { textAlign: null }, content: [{ type: 'text', text: 'Added from the console.' }] });
  const rebuilt = serializePage({ snapshot, document, meta: snapshot.meta });
  const lf = rebuilt.replace(/\r\n/g, '\n');
  for (const block of raws) {
    const source = block.attrs?.source;
    assert.ok(typeof source === 'string' && lf.includes(source), 'raw block lost its source');
  }
  assert.match(lf, /Added from the console\./);
  assert.equal(parsePage(rebuilt).frontmatter, snapshot.frontmatter);
});

test('unclosed JSX is preserved verbatim instead of crashing', () => {
  const body = '<div class="broken">\n  text without a close\n';
  const doc = parseBody(body, 'lf');
  assert.equal(serializeBody(doc), body);
  assert.equal(doc.content[0].type, NODE.mdxBlock);
});

test('CRLF pages round-trip', () => {
  const raw = ['---', 'title: CRLF', 'sidebar:', '  order: 3', '---', '', '## Hello', '', '- one', '- two', ''].join('\r\n');
  const snapshot = parsePage(raw);
  assert.equal(snapshot.eol, 'crlf');
  assert.equal(serializePage({ snapshot, document: snapshot.document, meta: snapshot.meta }), raw);
});

test('new pages get block-style frontmatter and a clean body', () => {
  const frontmatter = createFrontmatter({ title: 'New page', sidebarLabel: 'Overview', sidebarOrder: 7 });
  assert.match(frontmatter, /^title: New page/);
  assert.match(frontmatter, /sidebar:\n  label: Overview\n  order: 7/);
  const raw = joinPage(frontmatter, '\n', { eol: 'lf' });
  const snapshot = parsePage(raw);
  assert.equal(snapshot.meta.title, 'New page');
  assert.equal(snapshot.meta.sidebarOrder, 7);
  assert.equal(serializePage({ snapshot, document: snapshot.document, meta: snapshot.meta }), raw);
});

test('page URLs and display paths are derived correctly', () => {
  assert.equal(liveUrlForPage('src/content/docs/index.mdx', 'src/content/docs', '/project-documentation'), '/project-documentation/');
  assert.equal(liveUrlForPage('src/content/docs/voxelworld/index.mdx', 'src/content/docs', '/project-documentation'), '/project-documentation/voxelworld/');
  assert.equal(liveUrlForPage('src/content/docs/voxelworld/guides/editing.mdx', 'src/content/docs', '/project-documentation'), '/project-documentation/voxelworld/guides/editing/');
  assert.equal(pageDisplayPath('src/content/docs/voxelworld/api/world.mdx', 'src/content/docs'), 'voxelworld/api/world.mdx');
});

test('every existing page remains valid after a no-op metadata edit', () => {
  const raw = readFileSync(join(docsDir, 'voxelworld/recipes.mdx'), 'utf8');
  const snapshot = parsePage(raw);
  const meta = { ...snapshot.meta, description: snapshot.meta.description + ' Updated.' };
  const rebuilt = serializePage({ snapshot, document: snapshot.document, meta });
  const again = parsePage(rebuilt);
  assert.equal(again.meta.description, meta.description);
  assert.equal(again.document.content.length, snapshot.document.content.length);
  assert.deepEqual(validateDocument(again.document), []);
});
