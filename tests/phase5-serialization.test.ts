/*
 * Phase 5 Workstream E regression tests: Markdown/MDX parsing, serialization,
 * source preservation, frontmatter, inline marks, images and fence metadata.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBody } from '../src/lib/editor/parse.ts';
import { serializeBody } from '../src/lib/editor/serialize.ts';
import { parseInline, serializeInline } from '../src/lib/editor/inline.ts';
import { parsePage, serializePage } from '../src/lib/editor/page.ts';
import { applyMeta, joinPage, parseFrontmatter, readMeta, splitPage, validateFrontmatterText } from '../src/lib/editor/frontmatter.ts';
import { updateCodeMeta } from '../src/lib/editor/code-meta.ts';
import { NODE, stableStringify, stripInternals, type DocNode, type EditorDocument } from '../src/lib/editor/types.ts';
import { validateRoundTrip } from '../src/lib/editor/validation.ts';

function doc(content: DocNode[], eol: 'lf' | 'crlf' = 'lf'): EditorDocument {
  return { type: 'doc', attrs: { trailing: '', eol }, content };
}

function strippedText(nodes: DocNode[]): string {
  return stableStringify(nodes.map((node) => stripInternals(node)));
}

test('tricky page source round-trips byte-for-byte through parse/serialize', () => {
  const raw = [
    '---',
    'title: Tricky page',
    'description: Keeps everything',
    '# comment kept in YAML',
    'customKey:',
    '  nested: [1, 2]',
    '---',
    '',
    'import { Card, Tabs, TabItem } from "@astrojs/starlight/components";',
    '',
    '<Tabs syncKey="lang">',
    '  <TabItem label="TS">',
    '    An expression: {1 + 2}',
    '  </TabItem>',
    '</Tabs>',
    '',
    '<!-- a standalone HTML comment -->',
    '',
    'A paragraph with a [reference link][guide] and **bold _text_**.',
    '',
    '[guide]: https://example.com "Guide"',
    '',
    '| Left | Center | Right |',
    '| :--- | :---: | ---: |',
    '| a \\| b | `c*d` | e |',
    '',
    '- [x] done',
    '- [ ] todo',
    '  - nested item',
    '',
    ':::note[Callout title]',
    'Callout body with <mark>highlight</mark>.',
    ':::',
    '',
    '![Caption](./images/shot.png "ad:image w=60 a=center t=Shot%20%E2%9C%93 c=A%20%26%20B")',
    '',
    '```ts title="src/demo.ts" {1,3} wrap frame="none"',
    'const x = 1;',
    '```',
    '',
    'Trailing whitespace and gap kept:   ',
    '',
    '',
  ].join('\n');
  const snapshot = parsePage(raw);
  assert.equal(snapshot.frontmatter.includes('# comment kept in YAML'), true);
  const rebuilt = serializePage({ snapshot, document: snapshot.document, meta: snapshot.meta });
  assert.equal(rebuilt, raw);
  const image = snapshot.document.content.find((node) => node.type === NODE.image);
  assert.equal(image?.attrs?.title, 'Shot ✓');
  assert.equal(image?.attrs?.caption, 'A & B');
  const commentBlock = snapshot.document.content.find((node) => node.attrs?.source === '<!-- a standalone HTML comment -->');
  assert.ok(commentBlock, 'standalone HTML comment should not swallow following blocks');
});

test('editing one block leaves every other block source byte-identical', () => {
  const body = [
    '# Heading',
    '',
    'First paragraph to edit.',
    '',
    '```lua title="a.lua" wrap',
    'local x = 1',
    '```',
    '',
    'A [ref][r] and <Badge text="x" />: keep raw.',
    '',
    '[r]: https://example.com',
    '',
    '![Alt](./a.png "ad:image w=40 c=Caption")',
    '',
    'Last paragraph.',
    '',
  ].join('\n');
  const parsed = parseBody(body, 'lf');
  const beforeOthers = parsed.content.filter((_node, index) => index !== 1).map((node) => node.attrs?.source);
  const edited = JSON.parse(JSON.stringify(parsed)) as EditorDocument;
  edited.content[1].content = [{ type: NODE.text, text: 'Edited paragraph.' }];
  const out = serializeBody(edited);
  assert.match(out, /Edited paragraph\./);
  for (const source of beforeOthers) {
    if (typeof source === 'string') assert.ok(out.includes(source), 'block source changed: ' + source);
  }
  const reparsed = parseBody(out, 'lf');
  const refDef = reparsed.content.find((node) => node.attrs?.source === '[r]: https://example.com');
  assert.equal(refDef?.type, NODE.mdxBlock);
  const refParagraph = reparsed.content.find((node) => typeof node.attrs?.source === 'string' && node.attrs.source.startsWith('A [ref][r]'));
  assert.equal(refParagraph?.type, NODE.mdxBlock);
  assert.equal(out.includes('[r]: https://example.com'), true);
  assert.equal(out.includes('<Badge text="x" />'), true);
});

test('CRLF and BOM pages stay CRLF/BOM after edits and direct CRLF parsing works', () => {
  const raw = '\uFEFF---\r\ntitle: CRLF\r\ncustom: keep\r\n---\r\n\r\n## Heading\r\n\r\nParagraph one.\r\n\r\nParagraph two.\r\n';
  const snapshot = parsePage(raw);
  assert.equal(snapshot.eol, 'crlf');
  assert.equal(snapshot.bom, true);
  const document = JSON.parse(JSON.stringify(snapshot.document)) as EditorDocument;
  const para = document.content.find((node) => node.type === NODE.paragraph && String(node.attrs?.source ?? '').startsWith('Paragraph one'));
  assert.ok(para);
  para.content = [{ type: NODE.text, text: 'Edited one.' }];
  const rebuilt = serializePage({ snapshot, document, meta: snapshot.meta });
  assert.match(rebuilt, /^\uFEFF---\r\ntitle: CRLF\r\n/);
  assert.ok(rebuilt.includes('Edited one.\r\n'));
  assert.ok(rebuilt.includes('Paragraph two.\r\n'));
  assert.equal(rebuilt.replace(/\r\n/g, '').includes('\n'), false);

  const parsedDirect = parseBody('## Hello\r\n\r\n- one\r\n- two\r\n', 'crlf');
  assert.deepEqual(parsedDirect.content.map((node) => node.type), [NODE.heading, NODE.bulletList]);
  assert.equal(serializeBody(parsedDirect), '## Hello\r\n\r\n- one\r\n- two\r\n');
  const editedDirect = parseBody('## Hello\r\n\r\nParagraph one\r\n\r\nParagraph two\r\n', 'crlf');
  editedDirect.content[1].content = [{ type: NODE.text, text: 'Edited one' }];
  assert.equal(serializeBody(editedDirect), '## Hello\r\n\r\nEdited one\r\n\r\nParagraph two\r\n');
});

test('frontmatter preserves unknown keys, comments, scalar fields, empty blocks and blank lines', () => {
  const raw = ['---', '# top comment', 'title: Old title', 'description: Old', 'sidebar: false', 'hero: none', 'customKey: keep', '---', '', 'Body.', ''].join('\n');
  const parts = splitPage(raw);
  const meta = readMeta(parts.frontmatter);
  const next = { ...meta, title: 'New title', description: 'New description' };
  const edited = applyMeta(parts.frontmatter, next, meta);
  assert.match(edited, /title: New title/);
  assert.match(edited, /sidebar: false/);
  assert.match(edited, /hero: none/);
  assert.match(edited, /# top comment/);
  assert.match(edited, /customKey: keep/);
  assert.equal(applyMeta(parts.frontmatter, meta, meta), parts.frontmatter);

  const emptyRaw = '---\n---\nBody.\n';
  const emptyParts = splitPage(emptyRaw);
  assert.equal(emptyParts.hasFrontmatter, true);
  assert.equal(emptyParts.frontmatter, '');
  assert.equal(joinPage(emptyParts.frontmatter, emptyParts.body), emptyRaw);
  const emptySnap = parsePage(emptyRaw);
  assert.equal(serializePage({ snapshot: emptySnap, document: emptySnap.document, meta: emptySnap.meta }), emptyRaw);

  const blankFmRaw = '---\ntitle: x\n\n---\nBody\n';
  const blankSnap = parsePage(blankFmRaw);
  assert.equal(serializePage({ snapshot: blankSnap, document: blankSnap.document, meta: blankSnap.meta }), blankFmRaw);

  assert.equal(validateFrontmatterText('title: Ok\n# comment\ncustom: 1'), null);
  assert.match(validateFrontmatterText('null') ?? '', /must be a YAML mapping/);
  assert.equal(parseFrontmatter('title: Ok').title, 'Ok');
});

test('reference links, JSX/HTML blocks, imports and unsupported directives stay opaque and verbatim', () => {
  const raw = [
    'import { Card } from "@astrojs/starlight/components";',
    '',
    'export const meta = { title: "a{b}" };',
    '',
    '<div class="note">',
    '  <span>{value}</span>',
    '</div>',
    '',
    '<!-- comment',
    'spanning lines -->',
    '',
    'Paragraph after comment.',
    '',
    'See [the guide][g] and [another][].',
    '',
    '[g]: https://example.com',
    '[another]: https://example.org',
    '',
    ':::note',
    ':::unknown[x]',
    'inner body',
    ':::',
    ':::',
    '',
  ].join('\n');
  const parsed = parseBody(raw, 'lf');
  assert.equal(serializeBody(parsed), raw);
  const importBlock = parsed.content.find((node) => node.type === NODE.mdxImport);
  assert.equal(importBlock?.attrs?.source, 'import { Card } from "@astrojs/starlight/components";');
  const exportBlock = parsed.content.find((node) => node.type === NODE.mdxImport && String(node.attrs?.source ?? '').startsWith('export const'));
  assert.equal(exportBlock?.attrs?.source, 'export const meta = { title: "a{b}" };');
  const comment = parsed.content.find((node) => node.attrs?.source === '<!-- comment\nspanning lines -->');
  assert.equal(comment?.type, NODE.mdxBlock);
  const after = parsed.content.find((node) => node.attrs?.source === 'Paragraph after comment.');
  assert.equal(after?.type, NODE.paragraph);
  const reference = parsed.content.find((node) => node.type === NODE.mdxBlock && String(node.attrs?.source ?? '').includes('[the guide][g]'));
  assert.ok(reference);
  const definition = parsed.content.find((node) => node.type === NODE.mdxBlock && String(node.attrs?.source ?? '').startsWith('[g]: https://example.com'));
  assert.ok(definition);
  assert.ok(String(definition.attrs?.source ?? '').includes('[another]: https://example.org'));

  // Editing an outer admonition must keep the nested unsupported directive closing fence.
  const edited = parseBody(raw, 'lf');
  const admonition = edited.content.find((node) => node.type === NODE.admonition);
  assert.ok(admonition);
  admonition.attrs = { ...(admonition.attrs ?? {}), title: 'Changed' };
  const out = serializeBody(edited);
  assert.match(out, /:::note\[Changed\]/);
  assert.match(out, /:::unknown\[x\]\ninner body\n:::\n:::/);
});

test('code fences preserve closing at EOF and unknown metadata while editing title/highlight', () => {
  const eof = parseBody('```ts\nconst x = 1;\n```', 'lf');
  assert.equal(eof.content[0].type, NODE.codeBlock);
  assert.equal(eof.content[0].content?.[0]?.text, 'const x = 1;');
  assert.equal(serializeBody(eof), '```ts\nconst x = 1;\n```');

  const spaced = parseBody('```ts title="my  file.ts" {1,3} wrap\nx\n```\n', 'lf');
  assert.equal(spaced.content[0].attrs?.meta, 'title="my  file.ts" {1,3} wrap');

  const doc = parseBody('```ts title="old.ts" {1} wrap frame="none" ins={2}\nconst a = 1;\nconst b = 2;\n```\n', 'lf');
  const node = doc.content[0];
  const nextMeta = updateCodeMeta(node.attrs?.meta, { title: 'new.ts', highlights: '2-3' });
  assert.equal(nextMeta, 'title="new.ts" {2-3} wrap frame="none" ins={2}');
  node.attrs = { ...(node.attrs ?? {}), meta: nextMeta };
  const out = serializeBody(doc);
  assert.match(out, /^```ts title="new\.ts" \{2-3\} wrap frame="none" ins=\{2\}\n/);
  const reparsed = parseBody(out, 'lf');
  assert.equal(reparsed.content[0].attrs?.meta, nextMeta);
  assert.equal(reparsed.content[0].attrs?.language, 'ts');
});

test('image metadata encodes/decodes tricky values and plain image titles with quotes', () => {
  const node: DocNode = {
    type: NODE.image,
    attrs: {
      src: './images/a b(c).png',
      alt: 'Alt',
      title: 'Bob\'s "shot" 50% ;x',
      caption: 'Cap <tag> & "q" ; unicode ✓',
      width: 60,
      align: 'center',
    },
  };
  const source = serializeBody(doc([node], 'lf'));
  assert.equal(source.includes('c=Cap%20%3Ctag%3E%20%26%20%22q%22%20%3B%20unicode%20%E2%9C%93'), true);
  const parsed = parseBody(source, 'lf').content[0];
  assert.equal(parsed.type, NODE.image);
  assert.equal(parsed.attrs?.title, 'Bob\'s "shot" 50% ;x');
  assert.equal(parsed.attrs?.caption, 'Cap <tag> & "q" ; unicode ✓');
  assert.equal(parsed.attrs?.width, 60);
  assert.equal(parsed.attrs?.align, 'center');
  assert.equal(parsed.attrs?.src, './images/a b(c).png');

  const plain = { type: NODE.image, attrs: { src: './a.png', alt: 'A', title: 'Bob\'s "shot"', width: null, caption: null } };
  const plainSource = serializeBody(doc([plain], 'lf'));
  const plainParsed = parseBody(plainSource, 'lf').content[0];
  assert.equal(plainParsed.type, NODE.image);
  assert.equal(plainParsed.attrs?.title, 'Bob\'s "shot"');

  const legacy = parseBody('![Alt](./a.png "ad:image w=60;c=Pipeline%20%26%20flow;t=Architecture%20overview")\n', 'lf').content[0];
  assert.equal(legacy.type, NODE.image);
  assert.equal(legacy.attrs?.title, 'Architecture overview');
  assert.equal(legacy.attrs?.caption, 'Pipeline & flow');
  assert.equal(legacy.attrs?.width, 60);

  const apostropheMeta = parseBody("![Alt](./a.png \"ad:image t=Bob's c=It's%20fine\")\n", 'lf').content[0];
  assert.equal(apostropheMeta.type, NODE.image);
  assert.equal(apostropheMeta.attrs?.title, "Bob's");
  assert.equal(apostropheMeta.attrs?.caption, "It's fine");
});

test('inline marks round-trip with nesting, escaping and tricky link/code content', () => {
  const markSets = [
    [{ type: 'bold' }],
    [{ type: 'italic' }],
    [{ type: 'bold' }, { type: 'italic' }],
    [{ type: 'underline' }],
    [{ type: 'strike' }],
    [{ type: 'code' }],
    [{ type: 'highlight' }],
    [{ type: 'superscript' }],
    [{ type: 'subscript' }],
    [{ type: 'textStyle', attrs: { color: '#ff00aa' } }],
    [{ type: 'link', attrs: { href: './a b(c)', title: 'T "q" \\ x' } }],
    [{ type: 'bold' }, { type: 'code' }],
  ];
  for (const marks of markSets) {
    const nodes: DocNode[] = [{ type: NODE.text, text: 'a*b_[c]<d>~e`f', marks }];
    const serialized = serializeInline(nodes);
    const reparsed = parseInline(serialized);
    assert.equal(reparsed.unsupported, false, serialized);
    assert.equal(strippedText(reparsed.content), strippedText(nodes), serialized);
    assert.equal(serializeInline(reparsed.content), serialized);
  }

  const nestedSource = '*italic **bold** text* and **bold *italic* text**';
  const nested = parseInline(nestedSource);
  assert.equal(nested.unsupported, false);
  const boldNode = nested.content.find((node) => node.text === 'bold');
  assert.ok(boldNode?.marks?.some((mark) => mark.type === 'bold'));
  assert.ok(boldNode?.marks?.some((mark) => mark.type === 'italic'));
  const nestedSerialized = serializeInline(nested.content);
  assert.equal(strippedText(parseInline(nestedSerialized).content), strippedText(nested.content));

  const code = parseInline('`a*b` and `x\\`');
  assert.equal(code.content[0].text, 'a*b');
  assert.equal(code.content[0].marks?.[0]?.type, 'code');
  assert.equal(code.content[2]?.text, 'x\\');
  assert.equal(serializeInline(code.content), '`a*b` and `x\\`');

  const trickyStarts = ['1. item', '12) item', '  - item', '  # head', '  ---', '  :::note', '---', ':::note'];
  for (const text of trickyStarts) {
    const nodes: DocNode[] = [{ type: NODE.text, text }];
    const serialized = serializeInline(nodes, { paragraphStart: true });
    const parsed = parseBody(serialized + '\n', 'lf');
    assert.equal(parsed.content.length, 1, text);
    assert.equal(parsed.content[0].type, NODE.paragraph, text);
    assert.equal(parsed.content[0].content?.[0]?.text, text, serialized);
  }

  const hardBreakDoc = doc([{ type: NODE.paragraph, attrs: { textAlign: null }, content: [
    { type: NODE.text, text: 'first' },
    { type: NODE.hardBreak },
    { type: NODE.text, text: '- item' },
  ] }]);
  const hardBreakMd = serializeBody(hardBreakDoc);
  const reparsedBreak = parseBody(hardBreakMd, 'lf');
  assert.equal(reparsedBreak.content.length, 1);
  assert.equal(reparsedBreak.content[0].content?.[2]?.text, '- item');
});

test('GFM tables preserve alignment and escaped pipes through an edit', () => {
  const source = '| Left | Center | Right |\n| :--- | :---: | ---: |\n| a \\| b | 2 | 3 |\n';
  const parsed = parseBody(source, 'lf');
  const table = parsed.content[0];
  assert.equal(table.type, NODE.table);
  const headerCells = table.content?.[0]?.content ?? [];
  assert.deepEqual(headerCells.map((cell) => cell.attrs?.textAlign), ['left', 'center', 'right']);
  const edited = JSON.parse(JSON.stringify(parsed)) as EditorDocument;
  edited.content[0].content![1].content![0].content = [{ type: NODE.paragraph, content: [{ type: NODE.text, text: 'edited | cell' }] }];
  const out = serializeBody(edited);
  assert.match(out, /\| :--- \| :---: \| ---: \|/);
  assert.match(out, /edited \\\| cell/);
  const reparsed = parseBody(out, 'lf');
  assert.equal(reparsed.content[0].type, NODE.table);
  assert.deepEqual(reparsed.content[0].content?.[0]?.content?.map((cell) => cell.attrs?.textAlign), ['left', 'center', 'right']);
  assert.equal(reparsed.content[0].content?.[1]?.content?.[0]?.content?.[0]?.content?.[0]?.text, 'edited | cell');
});

test('edited image options such as metadata and code blocks pass the save-time round-trip validator', () => {
  const document = doc([
    { type: NODE.image, attrs: { src: './a.png', alt: 'A', title: 'A "quoted" title', caption: 'Caption ✓', width: 60, align: 'right' } },
    { type: NODE.codeBlock, attrs: { language: 'ts', meta: 'title="a  b.ts" {1} wrap' }, content: [{ type: NODE.text, text: 'const a = 1;' }] },
  ]);
  assert.deepEqual(validateRoundTrip(document), []);
});
