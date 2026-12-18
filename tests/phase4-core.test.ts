import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInline, serializeInline } from '../src/lib/editor/inline.ts';
import { parseBody } from '../src/lib/editor/parse.ts';
import { serializeBody } from '../src/lib/editor/serialize.ts';
import { renderPageBody } from '../src/lib/editor/preview.ts';
import { parsePage } from '../src/lib/editor/page.ts';
import { joinPage } from '../src/lib/editor/frontmatter.ts';
import { validateFrontmatterText } from '../src/lib/editor/frontmatter.ts';
import { MARK, NODE, type EditorDocument } from '../src/lib/editor/types.ts';
import { formatLineRangeSpec, normalizeHighlightInput, parseCodeMeta, parseLineRangeSpec, updateCodeMeta } from '../src/lib/editor/code-meta.ts';
import { collectDocumentDiagnostics, collectOutlineHeadings, computeDocumentStats, headingSlug, proseMirrorNodeSize } from '../src/lib/editor/document-stats.ts';
import { filterSlashCommands, groupSlashCommands, SLASH_COMMANDS } from '../src/lib/editor/slash-commands.ts';
import {
  bracketMatchAt,
  checkBracketBalance,
  computeAutoPairEdit,
  computeEnterEdit,
  computeTabEdit,
  findMatches,
  lineColumnAt,
  replaceAllMatches,
  replaceMatch,
} from '../src/lib/editor/source-logic.ts';
import {
  draftIsRedundant,
  draftKey,
  listDrafts,
  pruneDrafts,
  readDraft,
  removeDraft,
  writeDraft,
  type DraftStorage,
} from '../src/lib/console/drafts.ts';

function doc(content: EditorDocument['content']): EditorDocument {
  return { type: 'doc', attrs: { trailing: '', eol: 'lf' }, content };
}

function previewContext() {
  return {
    meta: { title: '', description: '', template: '', hero: null },
    pagePath: 'voxelworld/index.mdx',
    livePath: '',
    siteBase: '/',
    theme: 'dark' as const,
  };
}

test('highlight, superscript and subscript marks round-trip through inline Markdown and render in preview', () => {
  const source = 'a **<mark>marked</mark>** and x<sup>2</sup> + H<sub>2</sub>O.';
  const parsed = parseInline(source);
  assert.equal(parsed.unsupported, false);
  const marked = parsed.content.find((node) => node.text === 'marked');
  assert.ok(marked);
  assert.ok(marked.marks?.some((mark) => mark.type === MARK.bold));
  assert.ok(marked.marks?.some((mark) => mark.type === MARK.highlight));
  const serialized = serializeInline(parsed.content);
  assert.ok(serialized.includes('<mark>marked</mark>'));
  assert.ok(serialized.includes('<sup>2</sup>'));
  assert.ok(serialized.includes('<sub>2</sub>'));
  const reparsed = parseInline(serialized);
  assert.equal(reparsed.unsupported, false);
  assert.deepEqual(serializeInline(reparsed.content), serialized);

  const body = parseBody('Text with **<mark>marked</mark>**, x<sup>2</sup> and H<sub>2</sub>O.\n', 'lf');
  assert.equal(body.content[0].type, NODE.paragraph);
  assert.equal(serializeBody(body), 'Text with **<mark>marked</mark>**, x<sup>2</sup> and H<sub>2</sub>O.\n');
  const html = renderPageBody(body, previewContext());
  assert.match(html, /<mark><strong>marked<\/strong><\/mark>/);
  assert.match(html, /<sup>2<\/sup>/);
  assert.match(html, /<sub>2<\/sub>/);
});

test('code fence metadata parses and updates title and highlight ranges while preserving other Expressive Code tokens', () => {
  assert.deepEqual(parseLineRangeSpec('1, 3-5, 4-6, 9'), [1, 3, 4, 5, 6, 9]);
  assert.equal(formatLineRangeSpec([1, 2, 3, 5, 7, 8]), '1-3,5,7-8');
  assert.equal(normalizeHighlightInput('5, 3-4, 99-x, 0'), '3-5');

  const parsed = parseCodeMeta('title="src/main.ts" {1,3-5} wrap frame="none"');
  assert.equal(parsed.title, 'src/main.ts');
  assert.deepEqual(parsed.highlights, [1, 3, 4, 5]);
  assert.equal(parsed.highlightSpec, '1,3-5');
  assert.equal(parseCodeMeta(null).title, null);
  assert.deepEqual(parseCodeMeta('').highlights, []);

  const titleChanged = updateCodeMeta('title="old.ts" {2} wrap frame="none"', { title: 'new name.ts' });
  assert.equal(titleChanged, 'title="new name.ts" {2} wrap frame="none"');
  const highlightChanged = updateCodeMeta(titleChanged ?? '', { highlights: '4, 6-7' });
  assert.equal(highlightChanged, 'title="new name.ts" {4,6-7} wrap frame="none"');
  const cleared = updateCodeMeta(highlightChanged ?? '', { title: '', highlights: '' });
  assert.equal(cleared, 'wrap frame="none"');
  assert.equal(updateCodeMeta('wrap', { title: null, highlights: '' }), 'wrap');
  assert.equal(updateCodeMeta('', { title: null, highlights: '' }), null);
  // Quoted braces and labelled markers are left alone.
  const labelled = updateCodeMeta('{"Step 1":1-2} ins={3} title="a.ts"', { title: 'b.ts' });
  assert.equal(labelled, 'title="b.ts" {"Step 1":1-2} ins={3}');
});

test('image alignment metadata round-trips through parse/serialize without changing plain images', () => {
  const raw = [
    '---',
    'title: Images',
    '---',
    '',
    '![Plain](./images/plain.png)',
    '',
    '![Centered](./images/center.png "ad:image w=60 a=center c=Centered%20caption")',
    '',
    '![Right](./images/right.png "ad:image a=right")',
    '',
  ].join('\n');
  const snapshot = parsePage(raw);
  const images = snapshot.document.content.filter((node) => node.type === NODE.image);
  assert.equal(images.length, 3);
  assert.equal(images[0].attrs?.align, undefined);
  assert.equal(images[1].attrs?.align, 'center');
  assert.equal(images[1].attrs?.width, 60);
  assert.equal(images[1].attrs?.caption, 'Centered caption');
  assert.equal(images[2].attrs?.align, 'right');
  assert.equal(serializeBody(snapshot.document), raw.slice(raw.indexOf('---\n', 4) + 4));

  const html = renderPageBody({ type: 'doc', attrs: { trailing: '', eol: 'lf' }, content: images }, previewContext());
  assert.match(html, /margin-left:auto;margin-right:auto/);
  assert.match(html, /style="text-align:center"/);
  assert.match(html, /margin-left:auto;margin-right:0/);
});

test('document statistics, outline positions and live diagnostics are computed from the document model', () => {
  const document = doc([
    { type: NODE.paragraph, content: [{ type: 'text', text: 'Hello world' }] },
    { type: NODE.heading, attrs: { level: 2, textAlign: null }, content: [{ type: 'text', text: 'First section' }] },
    { type: NODE.paragraph, content: [{ type: 'text', text: 'Body' }] },
    { type: NODE.heading, attrs: { level: 3, textAlign: null }, content: [{ type: 'text', text: 'Nested' }] },
    { type: NODE.heading, attrs: { level: 2, textAlign: null }, content: [{ type: 'text', text: 'Empty' }] },
    { type: NODE.heading, attrs: { level: 2, textAlign: null }, content: [{ type: 'text', text: 'First section' }] },
    { type: NODE.codeBlock, attrs: { language: 'lua', meta: null }, content: [{ type: 'text', text: 'local x = 1' }] },
    { type: NODE.table, content: [] },
    { type: NODE.image, attrs: { src: './images/a.png', alt: '' } },
    { type: NODE.mdxBlock, attrs: { source: '<Card />' } },
    { type: NODE.paragraph, content: [{ type: 'text', text: 'Back', marks: [{ type: MARK.link, attrs: { href: './blocks/' } }] }] },
    { type: NODE.paragraph, content: [{ type: 'text', text: 'Broken', marks: [{ type: MARK.link, attrs: { href: './missing/' } }] }] },
    { type: NODE.paragraph, content: [{ type: 'text', text: 'Ext', marks: [{ type: MARK.link, attrs: { href: 'https://example.com/missing/' } }] }] },
  ]);
  const stats = computeDocumentStats(document);
  assert.equal(stats.words, 16);
  assert.equal(stats.paragraphs, 5);
  assert.equal(stats.headings, 4);
  assert.equal(stats.codeBlocks, 1);
  assert.equal(stats.tables, 1);
  assert.equal(stats.images, 1);
  assert.equal(stats.preservedBlocks, 1);
  assert.equal(stats.readingMinutes, 1);

  const headings = collectOutlineHeadings(document);
  assert.deepEqual(headings.map((heading) => [heading.level, heading.text]), [
    [2, 'First section'],
    [3, 'Nested'],
    [2, 'Empty'],
    [2, 'First section'],
  ]);
  assert.equal(headings[0].pos, proseMirrorNodeSize(document.content[0]));
  assert.equal(headings[1].pos, headings[0].pos + proseMirrorNodeSize(document.content[1]) + proseMirrorNodeSize(document.content[2]));
  assert.equal(headingSlug('First section!'), 'first-section');

  const issues = collectDocumentDiagnostics(document, {
    pagePath: 'src/content/docs/voxelworld/index.mdx',
    knownPagePaths: ['src/content/docs/voxelworld/index.mdx', 'src/content/docs/voxelworld/blocks.mdx'],
    contentRoot: 'src/content/docs',
    siteBase: '/project-documentation',
    missingImages: ['./images/a.png'],
  });
  const messages = issues.map((issue) => issue.message).join('\n');
  assert.match(messages, /Duplicate heading id "first-section"/);
  assert.match(messages, /Section “Empty” is empty/);
  assert.match(messages, /Internal link “\.\/missing\/” does not resolve/);
  assert.doesNotMatch(messages, /\.\/blocks\//);
  assert.doesNotMatch(messages, /example\.com/);
  assert.match(messages, /Image reference not found.*\.\/images\/a\.png/);
});

test('slash command registry filters and groups without offering unsupported embeds', () => {
  assert.ok(SLASH_COMMANDS.length >= 16);
  assert.equal(SLASH_COMMANDS.some((command) => /embed|iframe|video/i.test(command.id)), false);
  const headings = filterSlashCommands('head');
  assert.equal(headings.filter((command) => command.id.startsWith('heading-')).length, 6);
  assert.deepEqual(filterSlashCommands('zzzz'), []);
  const groups = groupSlashCommands(filterSlashCommands(''));
  assert.deepEqual(groups.map((group) => group.category), ['Blocks', 'Lists', 'Insert']);
  const list = filterSlashCommands('checklist');
  assert.deepEqual(list.map((command) => command.id), ['task-list']);
  assert.deepEqual(filterSlashCommands('admonition').map((command) => command.id), ['callout']);
});

test('source logic handles line/column, list and bracket auto-indent, tabs, bracket pairing and find/replace', () => {
  assert.deepEqual(lineColumnAt('one\ntwo\nthree', 5), { line: 2, column: 2 });
  const listEnter = computeEnterEdit('- item one', 10, 10);
  assert.equal(listEnter.insert, '\n- ');
  assert.equal(listEnter.selectionStart, 13);
  const orderedEnter = computeEnterEdit('9. nine', 7, 7);
  assert.equal(orderedEnter.insert, '\n10. ');
  const taskEnter = computeEnterEdit('- [x] done', 10, 10);
  assert.equal(taskEnter.insert, '\n- [ ] ');
  const exitList = computeEnterEdit('- item\n- ', 9, 9);
  assert.equal(exitList.insert, '\n');
  assert.equal(exitList.from, 7);
  assert.equal(exitList.to, 9);
  const braceEnter = computeEnterEdit('  if (ready) {', 15, 15);
  assert.equal(braceEnter.insert, '\n    ');
  assert.equal(computeEnterEdit('plain', 5, 5).insert, '\n');

  const tab = computeTabEdit('abc', 3, 3, false);
  assert.equal(tab.insert, '  ');
  const indentBlock = computeTabEdit('one\ntwo', 1, 5, false);
  assert.equal(indentBlock.insert, '  one\n  two');
  assert.equal(indentBlock.selectionStart, 3);
  assert.equal(indentBlock.selectionEnd, 9);
  const outdentBlock = computeTabEdit('  one\n  two', 3, 9, true);
  assert.equal(outdentBlock.insert, 'one\ntwo');

  assert.deepEqual(bracketMatchAt('f(a[b])', 2), { open: 1, close: 6 });
  assert.deepEqual(bracketMatchAt('f(a[b])', 5), { open: 3, close: 5 });
  assert.deepEqual(bracketMatchAt('f(a[b])', 6), { open: 1, close: 6 });
  assert.equal(bracketMatchAt('f(a', 2), null);
  const wrap = computeAutoPairEdit('hello', 0, 5, '(');
  assert.equal(wrap?.insert, '(hello)');
  assert.equal(wrap?.selectionStart, 1);
  assert.equal(wrap?.selectionEnd, 6);
  const pair = computeAutoPairEdit('x', 1, 1, '[');
  assert.deepEqual(pair, { from: 1, to: 1, insert: '[]', selectionStart: 2, selectionEnd: 2 });
  assert.deepEqual(computeAutoPairEdit('[]', 1, 1, ']'), { from: 1, to: 2, insert: '', selectionStart: 2, selectionEnd: 2 });
  assert.equal(computeAutoPairEdit('it', 2, 2, "'"), null);
  assert.equal(checkBracketBalance('text (ok) [fine]').balanced, true);
  assert.match(checkBracketBalance('text (broken').message, /Unclosed “\(”/);

  const matches = findMatches('One one ONE', 'one');
  assert.deepEqual(matches, [{ start: 0, end: 3 }, { start: 4, end: 7 }, { start: 8, end: 11 }]);
  assert.equal(findMatches('One one', 'one', true).length, 1);
  assert.equal(replaceMatch('One one ONE', matches[1], 'two'), 'One two ONE');
  assert.deepEqual(replaceAllMatches('One one ONE', 'one', 'x'), { text: 'x x x', count: 3 });
});

function memoryStorage(): DraftStorage & { map: Map<string, string>; maxTotalLength?: number } {
  const store: DraftStorage & { map: Map<string, string>; maxTotalLength?: number } = {
    map: new Map<string, string>(),
    get length() {
      return this.map.size;
    },
    key(index: number) {
      return [...this.map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return this.map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (this.maxTotalLength !== undefined) {
        let total = value.length;
        for (const [entryKey, entryValue] of this.map) {
          if (entryKey !== key) total += entryKey.length + entryValue.length;
        }
        if (total > this.maxTotalLength) {
          const error = new Error('QuotaExceededError');
          error.name = 'QuotaExceededError';
          throw error;
        }
      }
      this.map.set(key, value);
    },
    removeItem(key: string) {
      this.map.delete(key);
    },
  };
  return store;
}

test('local drafts persist per document, prune old entries and survive quota pressure', () => {
  const storage = memoryStorage();
  const base = { repo: 'owner/repo', branch: 'main', baseSha: 'sha-1', pending: [] as never[] };
  assert.equal(writeDraft(storage, { ...base, path: 'src/content/docs/a.mdx', content: 'A draft', updatedAt: 10 }).ok, true);
  assert.equal(writeDraft(storage, { ...base, path: 'src/content/docs/b.mdx', content: 'B draft', updatedAt: 20 }).ok, true);
  assert.equal(readDraft(storage, 'owner/repo', 'main', 'src/content/docs/a.mdx')?.content, 'A draft');
  assert.equal(readDraft(storage, 'owner/repo', 'main', 'src/content/docs/missing.mdx'), null);
  assert.deepEqual(listDrafts(storage, 'owner/repo', 'main').map((draft) => draft.path), [
    'src/content/docs/b.mdx',
    'src/content/docs/a.mdx',
  ]);
  // A draft with staged images keeps them independently of the source text.
  const pending = [{ src: './images/a.png', repoPath: 'src/content/docs/images/a.png', base64: 'AAAA', type: 'image/png', bytes: 3, alt: 'A', title: null, caption: null, width: null }];
  writeDraft(storage, { ...base, path: 'src/content/docs/c.mdx', content: 'C', updatedAt: 30, pending });
  assert.deepEqual(readDraft(storage, 'owner/repo', 'main', 'src/content/docs/c.mdx')?.pending, pending);
  assert.equal(draftIsRedundant({ version: 1, repo: 'owner/repo', branch: 'main', path: 'p', baseSha: null, content: 'x\r\ny', updatedAt: 1, pending: [] }, 'x\ny'), true);
  assert.equal(draftIsRedundant({ version: 1, repo: 'owner/repo', branch: 'main', path: 'p', baseSha: null, content: 'x', updatedAt: 1, pending }, 'x'), false);

  // Corrupt entries are ignored, and pruning keeps the newest drafts.
  storage.map.set(draftKey('owner/repo', 'main', 'bad'), '{not json');
  assert.equal(readDraft(storage, 'owner/repo', 'main', 'bad'), null);
  for (let index = 0; index < 5; index += 1) {
    writeDraft(storage, { ...base, path: 'p' + index + '.mdx', content: 'x'.repeat(20), updatedAt: 100 + index });
  }
  assert.equal(pruneDrafts(storage, 'owner/repo', 'main', 4), 4);
  assert.equal(listDrafts(storage, 'owner/repo', 'main').length, 4);
  removeDraft(storage, 'owner/repo', 'main', 'p4.mdx');
  assert.equal(readDraft(storage, 'owner/repo', 'main', 'p4.mdx'), null);

  // Quota pressure drops older drafts and succeeds; persistent failure is reported, never thrown.
  const tight = memoryStorage();
  writeDraft(tight, { ...base, path: 'old.mdx', content: 'o'.repeat(100), updatedAt: 1 });
  writeDraft(tight, { ...base, path: 'new.mdx', content: 'n'.repeat(100), updatedAt: 2 });
  const used = [...tight.map.entries()].reduce((sum, [key, value]) => sum + key.length + value.length, 0);
  // A larger draft only fits after pruning the oldest draft.
  tight.maxTotalLength = used + 150;
  const saved = writeDraft(tight, { ...base, path: 'latest.mdx', content: 'l'.repeat(160), updatedAt: 3 });
  assert.equal(saved.ok, true);
  assert.equal(readDraft(tight, 'owner/repo', 'main', 'old.mdx'), null);
  assert.ok(readDraft(tight, 'owner/repo', 'main', 'latest.mdx'));
  tight.maxTotalLength = 10;
  const failed = writeDraft(tight, { ...base, path: 'huge.mdx', content: 'x'.repeat(50), updatedAt: 4 });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? '', /Local draft could not be saved/);
});

test('preview renders code fence title and highlighted lines, and escapes marker content', () => {
  const plain = parseBody('```ts\nconst x = 1;\n```\n', 'lf');
  const plainHtml = renderPageBody(plain, previewContext());
  assert.match(plainHtml, /<span class="hljs-/);
  assert.doesNotMatch(plainHtml, /vw-code-title/);

  const markedBody = parseBody('```ts title="src/demo.ts" {1,3} wrap\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```\n', 'lf');
  const html = renderPageBody(markedBody, previewContext());
  assert.match(html, /<span class="vw-code-title">src\/demo\.ts<\/span>/);
  assert.match(html, /<span class="vw-code-line is-highlight">const a = 1;<\/span>/);
  assert.match(html, /<span class="vw-code-line">const b = 2;<\/span>/);
  assert.equal((html.match(/vw-code-line is-highlight/g) || []).length, 2);
  // Unknown Expressive Code tokens survive the round trip through parse/serialize.
  assert.equal(serializeBody(markedBody), '```ts title="src/demo.ts" {1,3} wrap\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```\n');

  const unsafe = parseBody('```html title="<img src=x>" {1}\n<script>alert(1)</script>\n```\n', 'lf');
  const unsafeHtml = renderPageBody(unsafe, previewContext());
  assert.ok(!unsafeHtml.includes('<script>alert(1)</script>'));
  assert.ok(!unsafeHtml.includes('<img src=x>'));
  assert.match(unsafeHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('frontmatter validation accepts mappings and rejects malformed or scalar YAML', () => {
  assert.equal(validateFrontmatterText('title: Hello\ndescription: World'), null);
  assert.equal(validateFrontmatterText(''), null);
  assert.match(validateFrontmatterText('title: [oops') ?? '', /not valid YAML/);
  assert.match(validateFrontmatterText('- just\n- a list') ?? '', /must be a YAML mapping/);
  const raw = joinPage('title: Hello', '\nBody.\n');
  assert.match(raw, /^---\n/);
});
