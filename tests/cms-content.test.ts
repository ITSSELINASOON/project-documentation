import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BLOCKS_FALLBACK,
  BUILTIN_SNIPPETS,
  BUILTIN_TEMPLATES,
  FOLDERS_FALLBACK,
  SNIPPETS_FALLBACK,
  TEMPLATES_FALLBACK,
  blockImpact,
  blockReferenceMarkup,
  customTemplatesOnly,
  duplicateSnippet,
  duplicateTemplate,
  expandSharedBlocks,
  expandSharedBlocksInHtml,
  extractBlockReferenceIds,
  findBlockReferences,
  folderMetadataFor,
  folderPathFromPage,
  insertSnippet,
  listSnippetCategories,
  mergeTemplates,
  projectFolders,
  removeFolderMetadata,
  renderBlockMarkdown,
  renderSharedBlockHtml,
  renderSharedBlockMarkdown,
  renderTemplatePreview,
  searchSnippets,
  searchTemplates,
  templateToPageSource,
  upsertFolderMetadata,
  validateBlockId,
  validateBlocksData,
  validateCustomSnippet,
  validateCustomTemplate,
  validateFolderMetadataPath,
  validateFoldersData,
  validateSnippetsData,
  validateTemplatesData,
} from '../src/lib/cms/content.ts';
import type {
  BlocksData,
  CmsSnippet,
  CmsTemplate,
  FolderMetadata,
  FoldersData,
  ReusableBlock,
  SnippetsData,
} from '../src/lib/cms/models.ts';
import { parsePage } from '../src/lib/editor/page.ts';

/* --------------------------------------------------------------- templates */

test('built-in templates: ten unique, useful Starlight-compatible templates', () => {
  assert.equal(BUILTIN_TEMPLATES.length, 10);
  const ids = new Set(BUILTIN_TEMPLATES.map((template) => template.id));
  assert.equal(ids.size, 10);
  const names = BUILTIN_TEMPLATES.map((template) => template.name);
  for (const expected of [
    'API Reference',
    'Tutorial',
    'Installation Guide',
    'Troubleshooting Guide',
    'Release Notes',
    'Technical Specification',
    'Getting Started',
    'Architecture Documentation',
    'FAQ',
    'Changelog',
  ]) {
    assert.ok(names.includes(expected), 'missing built-in template ' + expected);
  }
  for (const template of BUILTIN_TEMPLATES) {
    assert.equal(template.builtin, true);
    assert.match(template.id, /^[a-z0-9][a-z0-9-]{1,47}$/);
    assert.ok(template.description.length > 10);
    assert.ok(template.category.length > 0);
    assert.ok(template.body.includes('## '), template.id + ' should have headings');
    assert.equal(template.body, template.body.replace(/\r/g, ''), 'body uses LF');
    assert.ok(template.body.endsWith('\n'));
    assert.equal(validateCustomTemplate(template).length, 0, template.id + ' passes custom template validation');
  }
  assert.deepEqual(TEMPLATES_FALLBACK, { version: 1, templates: [] });
});

test('built-in template bodies are plain Markdown with no raw MDX syntax outside code fences', () => {
  for (const template of BUILTIN_TEMPLATES) {
    let fence: string | null = null;
    for (const line of template.body.split('\n')) {
      const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (match && match[1][0] === fence[0] && match[1].length >= fence.length && line.trim().replace(/[`~]/g, '') === '') {
          fence = null;
        }
        continue;
      }
      if (match) {
        fence = match[1];
        continue;
      }
      assert.ok(!/[{}]/.test(line), template.id + ' has MDX-unsafe braces outside code: ' + line);
      assert.ok(!/<\/?[A-Za-z]/.test(line), template.id + ' has raw JSX/HTML outside code: ' + line);
    }
    assert.equal(fence, null, template.id + ' has balanced code fences');
  }
});

test('every built-in template becomes a page that round-trips through parsePage', () => {
  for (const template of BUILTIN_TEMPLATES) {
    const source = templateToPageSource(template, {
      title: 'My Page: A Guide',
      description: 'A short description with "quotes" and: colons.',
    });
    assert.ok(source.startsWith('---\n'));
    const snapshot = parsePage(source);
    assert.equal(snapshot.meta.title, 'My Page: A Guide');
    assert.equal(snapshot.meta.description, 'A short description with "quotes" and: colons.');
    assert.equal(snapshot.body, template.body, template.id + ' body survives unchanged');
    assert.ok(snapshot.document.content.length > 2);
    for (const node of snapshot.document.content) {
      assert.ok(['heading', 'paragraph', 'admonition', 'table', 'taskList', 'bulletList', 'orderedList', 'codeBlock'].includes(node.type), 'unexpected node ' + node.type + ' in ' + template.id);
    }
  }
});

test('templateToPageSource merges template frontmatter, overrides and real title', () => {
  const template: CmsTemplate = {
    id: 'custom-guide',
    name: 'Custom Guide',
    description: 'desc',
    category: 'Custom',
    frontmatter: { sidebar: { order: 3 }, custom: { nested: ['a', 'b'] }, draft: false, description: 'Template default' },
    body: '## Body\n\nText.\n',
  };
  const source = templateToPageSource(template, {
    title: '  Real Title  ',
    overrides: { sidebar: { label: 'Short' }, title: 'Ignored', extra: null },
  });
  const snapshot = parsePage(source);
  assert.equal(snapshot.meta.title, 'Real Title');
  assert.equal(snapshot.meta.description, 'Template default');
  assert.equal(snapshot.meta.sidebarOrder, null, 'sidebar override replaces the whole sidebar mapping');
  assert.equal(snapshot.meta.sidebarLabel, 'Short');
  const parsedFrontmatter = snapshot.frontmatter;
  assert.match(parsedFrontmatter, /extra: null/);
  assert.match(parsedFrontmatter, /draft: false/);
  assert.match(parsedFrontmatter, /nested:/);
  assert.equal(snapshot.body, template.body);

  const withDescription = parsePage(templateToPageSource(template, { title: 'T', description: '  New desc  ' }));
  assert.equal(withDescription.meta.description, 'New desc');
  const cleared = parsePage(templateToPageSource(template, { title: 'T', description: '   ' }));
  assert.equal(cleared.meta.description, '');
  assert.ok(!/^description:/m.test(cleared.frontmatter));

  // Empty title is rejected.
  assert.throws(() => templateToPageSource(template, { title: '   ' }), /title/i);
  assert.throws(() => templateToPageSource(template, { title: '' }), /title/i);
  // Slug is accepted without changing frontmatter.
  const withSlug = parsePage(templateToPageSource(template, { title: 'T', slug: 'guides/t' }));
  assert.equal(withSlug.meta.title, 'T');
  assert.ok(!/slug/.test(withSlug.frontmatter));
});

test('templateToPageSource rejects dangerous frontmatter keys and non-data values', () => {
  const base: CmsTemplate = { id: 'tpl-safe', name: 'Safe', description: '', category: 'Custom', frontmatter: {}, body: 'Body\n' };
  const protoPayload = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
  assert.throws(() => templateToPageSource(base, { title: 'T', overrides: protoPayload }), /not allowed/i);
  assert.throws(() => templateToPageSource(base, { title: 'T', overrides: { constructor: 'x' } }), /not allowed/i);
  assert.throws(() => templateToPageSource(base, { title: 'T', overrides: { prototype: 1 } }), /not allowed/i);
  assert.throws(() => templateToPageSource(base, { title: 'T', overrides: { order: Number.POSITIVE_INFINITY } }), /finite/i);
  assert.throws(() => templateToPageSource(base, { title: 'T', overrides: { bad: () => 1 } }), /JSON-like/i);
  assert.throws(() => templateToPageSource(base, { title: 'T', overrides: { when: new Date() } }), /plain JSON-like/i);
  assert.throws(() => templateToPageSource(base, { title: 'T', overrides: { nested: [new Map()] } }), /plain JSON-like/i);
  assert.throws(
    () => templateToPageSource({ ...base, frontmatter: JSON.parse('{"__proto__": {"x": 1}}') as Record<string, unknown> }, { title: 'T' }),
    /not allowed/i
  );
  assert.throws(() => templateToPageSource({ ...base, frontmatter: { nested: { constructor: 1 } } }, { title: 'T' }), /not allowed/i);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('renderTemplatePreview returns raw page source titled with the template name', () => {
  const template = BUILTIN_TEMPLATES[0];
  const preview = renderTemplatePreview(template);
  assert.ok(preview.startsWith('---\n'));
  const snapshot = parsePage(preview);
  assert.equal(snapshot.meta.title, 'API Reference');
  assert.equal(snapshot.body, template.body);
  assert.equal(parsePage(renderTemplatePreview(template, 'Custom preview')).meta.title, 'Custom preview');
});

test('validateCustomTemplate reports id, name, body, title and frontmatter problems', () => {
  assert.deepEqual(validateCustomTemplate({ id: 'my-template', name: 'My Template', body: '## Hi\n', frontmatter: { sidebar: { order: 1 } } }), []);
  assert.ok(validateCustomTemplate(null).length === 1);
  const errors = validateCustomTemplate({
    id: 'Bad ID!',
    name: '   ',
    body: '  ',
    frontmatter: { title: '   ' },
  });
  assert.ok(errors.some((error) => /id/i.test(error)));
  assert.ok(errors.some((error) => /name/i.test(error)));
  assert.ok(errors.some((error) => /body/i.test(error)));
  assert.ok(errors.some((error) => /title/i.test(error)));
  assert.ok(validateCustomTemplate({ id: 'a', name: 'N', body: 'B' }).some((error) => /id/i.test(error)), 'one-character id rejected');
  assert.ok(validateCustomTemplate({ id: 'ok-id', name: 'N', body: 'B', frontmatter: [] }).some((error) => /frontmatter/i.test(error)));
  assert.ok(validateCustomTemplate({ id: 'ok-id', name: 'N', body: 'B', frontmatter: { constructor: 1 } }).some((error) => /not allowed/i.test(error)));
  assert.ok(validateCustomTemplate({ id: 'ok-id', name: 'N', body: 'B', frontmatter: { fn: () => 1 } }).some((error) => /JSON-like/i.test(error)));
  assert.ok(validateCustomTemplate({ id: 'ok-id', name: 'N', body: 'B', builtin: 'yes' }).some((error) => /builtin/i.test(error)));
  assert.ok(validateCustomTemplate({ id: 'ok-id', name: 'N', body: 'B', frontmatter: { title: 'Default' } }).length === 0);
});

test('validateTemplatesData validates the envelope, dedupes ids and keeps the builtin flag', () => {
  assert.throws(() => validateTemplatesData(null), /JSON object/i);
  assert.throws(() => validateTemplatesData({ version: 2, templates: [] }), /version/i);
  assert.throws(() => validateTemplatesData({ version: 1, templates: 'nope' }), /templates array/i);
  assert.throws(() => validateTemplatesData({ version: 1, templates: [{ id: 'BAD', name: 'x', body: '' }] }), /invalid id/i);
  assert.throws(() => validateTemplatesData({ version: 1, templates: [{ id: 'ok-id', name: 'x', body: 5 }] }), /body must be text/i);
  assert.throws(() => validateTemplatesData({ version: 1, templates: [{ id: 'ok-id', name: 'x', body: 'b', builtin: 'yes' }] }), /builtin/i);

  const data = validateTemplatesData({
    version: 1,
    templates: [
      { id: 'custom-one', name: ' One ', body: 'Body one', builtin: true, description: 'd', category: 'Guides', frontmatter: { sidebar: { order: 2 } } },
      { id: 'custom-one', name: 'Duplicate', body: 'Ignored' },
      { id: 'custom-two', name: 'Two', body: 'Body two', extra: 'dropped' },
    ],
  });
  assert.equal(data.version, 1);
  assert.equal(data.templates.length, 2);
  assert.equal(data.templates[0].name, 'One');
  assert.equal(data.templates[0].builtin, true, 'builtin flag is allowed in persisted data');
  assert.equal(data.templates[1].category, 'Custom');
  assert.equal(data.templates[1].description, '');
  assert.equal(data.templates[1].builtin, false);
  assert.ok(!('extra' in data.templates[1]));
  assert.deepEqual(data.templates[0].frontmatter, { sidebar: { order: 2 } });
});

test('mergeTemplates prepends built-ins and never lets custom data shadow them', () => {
  const merged = mergeTemplates({
    version: 1,
    templates: [
      { id: 'builtin-faq', name: 'Fake FAQ', description: '', category: 'Custom', frontmatter: {}, body: 'fake' },
      { id: 'custom-one', name: 'Custom One', description: '', category: 'Custom', frontmatter: {}, body: 'Body', builtin: true },
    ],
  });
  assert.equal(merged.version, 1);
  assert.equal(merged.templates.length, 11);
  const faq = merged.templates.find((template) => template.id === 'builtin-faq');
  assert.equal(faq?.name, 'FAQ');
  assert.equal(faq?.builtin, true);
  const custom = merged.templates.find((template) => template.id === 'custom-one');
  assert.equal(custom?.builtin, false, 'custom entries are never marked built-in');
  assert.equal(merged.templates[0].id, BUILTIN_TEMPLATES[0].id);
  assert.deepEqual(mergeTemplates(null).templates.map((template) => template.id), BUILTIN_TEMPLATES.map((template) => template.id));
  assert.deepEqual(mergeTemplates(TEMPLATES_FALLBACK).templates.length, 10);
  const fromArray = mergeTemplates([{ id: 'bare-one', name: 'Bare', description: '', category: 'Custom', frontmatter: {}, body: 'B' }]);
  assert.equal(fromArray.templates.length, 11);
  // Mutating the merged result must not corrupt the exported built-in definitions.
  merged.templates[0].name = 'Changed';
  merged.templates[0].frontmatter.title = 'x';
  assert.equal(BUILTIN_TEMPLATES[0].name, 'API Reference');
  assert.deepEqual(BUILTIN_TEMPLATES[0].frontmatter, {});
});

test('customTemplatesOnly keeps only persistable custom templates', () => {
  const list: CmsTemplate[] = [
    ...BUILTIN_TEMPLATES.slice(0, 2),
    { id: 'builtin-faq', name: 'Shadow attempt', description: '', category: 'Custom', frontmatter: {}, body: 'x', builtin: false },
    { id: 'my-own', name: 'My own', description: '', category: 'Custom', frontmatter: {}, body: 'x' },
  ];
  assert.deepEqual(customTemplatesOnly(list).map((template) => template.id), ['my-own']);
});

test('duplicateTemplate generates unique ids and names and clears the builtin flag', () => {
  const source = BUILTIN_TEMPLATES[1];
  const first = duplicateTemplate(source, BUILTIN_TEMPLATES.map((template) => template.id), '2026-01-01T00:00:00.000Z');
  assert.equal(first.id, 'builtin-tutorial-copy');
  assert.equal(first.name, 'Tutorial (copy)');
  assert.equal(first.builtin, false);
  assert.equal(first.createdAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(first.frontmatter, source.frontmatter);
  assert.notEqual(first.frontmatter, source.frontmatter);
  const second = duplicateTemplate(source, [...BUILTIN_TEMPLATES.map((template) => template.id), first.id]);
  assert.equal(second.id, 'builtin-tutorial-copy-2');
  assert.equal(second.name, 'Tutorial (copy 2)');
  const long = duplicateTemplate({ ...source, id: 'a'.repeat(48) }, []);
  assert.ok(long.id.length <= 48);
  assert.match(long.id, /^[a-z0-9][a-z0-9-]{1,47}$/);
  assert.ok(long.id.endsWith('-copy'));
  assert.equal(duplicateTemplate({ ...source, id: 'x', name: 'X' }, ['x-copy', 'x-copy-2']).id, 'x-copy-3');
});

test('searchTemplates ranks name matches above body matches and keeps empty queries in order', () => {
  const custom: CmsTemplate = {
    id: 'zz-body-only',
    name: 'Release Checklist',
    description: 'Steps before shipping',
    category: 'Release',
    frontmatter: {},
    body: 'Mention FAQ items and troubleshooting here.\n',
  };
  const list = [...BUILTIN_TEMPLATES, custom];
  assert.deepEqual(searchTemplates(list, '   ').map((template) => template.id), list.map((template) => template.id));
  const faq = searchTemplates(list, 'faq');
  assert.equal(faq[0].id, 'builtin-faq');
  assert.ok(faq.some((template) => template.id === 'zz-body-only'), 'body matches are included');
  const release = searchTemplates(list, 'release notes');
  assert.equal(release[0].id, 'builtin-release-notes');
  assert.equal(searchTemplates(list, 'zzz-no-such-template').length, 0);
  const troubleshooting = searchTemplates(list, 'TROUBLESHOOTING');
  assert.equal(troubleshooting[0].id, 'builtin-troubleshooting-guide');
  // Body-only match ranks below a name match for the same query.
  const both = searchTemplates(list, 'changelog');
  assert.equal(both[0].id, 'builtin-changelog');
});

/* ---------------------------------------------------------------- snippets */

function makeSnippet(partial: Partial<CmsSnippet> & { id: string; name: string }): CmsSnippet {
  return {
    description: '',
    category: 'General',
    language: 'text',
    content: '',
    tags: [],
    ...partial,
  };
}

test('snippets fallback is empty and validateSnippetsData validates, normalises and dedupes', () => {
  assert.deepEqual(SNIPPETS_FALLBACK, { version: 1, snippets: [] });
  assert.deepEqual(BUILTIN_SNIPPETS, []);
  assert.throws(() => validateSnippetsData([]), /JSON object/i);
  assert.throws(() => validateSnippetsData({ version: 1 }), /snippets array/i);
  assert.throws(() => validateSnippetsData({ version: 1, snippets: [{ id: 'BAD', name: 'x', content: 'y' }] }), /invalid id/i);
  assert.throws(() => validateSnippetsData({ version: 1, snippets: [{ id: 'ok-id', name: '', content: 'y' }] }), /name/i);
  assert.throws(() => validateSnippetsData({ version: 1, snippets: [{ id: 'ok-id', name: 'N', content: 5 }] }), /content must be text/i);
  assert.throws(() => validateSnippetsData({ version: 1, snippets: [{ id: 'ok-id', name: 'N', content: 'y', tags: 'a' }] }), /tags/i);
  assert.throws(() => validateSnippetsData({ version: 1, snippets: [{ id: 'ok-id', name: 'N', content: 'y', tags: [1] }] }), /tags/i);

  const data = validateSnippetsData({
    version: 1,
    snippets: [
      { id: 'snip-one', name: ' One ', content: 'body', tags: ['Lua', 'lua', '  ', 'Roblox'], extra: true },
      { id: 'snip-one', name: 'Duplicate', content: 'ignored' },
      { id: 'snip-two', name: 'Two', content: 'body2', category: '', language: '' },
    ],
  });
  assert.equal(data.version, 1);
  assert.equal(data.snippets.length, 2);
  assert.equal(data.snippets[0].name, 'One');
  assert.equal(data.snippets[0].description, '');
  assert.equal(data.snippets[0].category, 'General');
  assert.equal(data.snippets[0].language, 'text');
  assert.deepEqual(data.snippets[0].tags, ['Lua', 'Roblox']);
  assert.equal(data.snippets[1].category, 'General');
  assert.equal(data.snippets[1].language, 'text');
  assert.ok(!('extra' in data.snippets[0]));

  assert.deepEqual(validateCustomSnippet({ id: 'my-snip', name: 'My snippet', content: 'x' }), []);
  assert.ok(validateCustomSnippet({ id: 'X', name: '', content: '' }).length >= 3);
  assert.ok(validateCustomSnippet({ id: 'my-snip', name: 'N', content: 'x', tags: 'nope' }).length === 1);
});

test('duplicateSnippet makes unique ids and names', () => {
  const snippet = makeSnippet({ id: 'lua-loop', name: 'Lua loop', content: 'for i = 1, 3 do end', tags: ['lua'] });
  const first = duplicateSnippet(snippet, ['lua-loop'], '2026-02-02T00:00:00.000Z');
  assert.equal(first.id, 'lua-loop-copy');
  assert.equal(first.name, 'Lua loop (copy)');
  assert.equal(first.createdAt, '2026-02-02T00:00:00.000Z');
  assert.notEqual(first.tags, snippet.tags);
  const second = duplicateSnippet(snippet, ['lua-loop', first.id]);
  assert.equal(second.id, 'lua-loop-copy-2');
  assert.equal(second.name, 'Lua loop (copy 2)');
  const long = duplicateSnippet({ ...snippet, id: 'b'.repeat(48) }, []);
  assert.ok(long.id.length <= 48);
  assert.match(long.id, /^[a-z0-9][a-z0-9-]{1,47}$/);
});

test('searchSnippets filters and ranks deterministically by name, tag, description and content', () => {
  const snippets: CmsSnippet[] = [
    makeSnippet({ id: 'content-only', name: 'Alpha sample', description: 'Misc', category: 'General', language: 'text', content: 'uses the keyword zephyr deep inside', tags: ['misc'] }),
    makeSnippet({ id: 'description-match', name: 'Beta sample', description: 'A zephyr helper', category: 'Guides', language: 'markdown', content: 'nothing relevant', tags: ['docs'] }),
    makeSnippet({ id: 'tag-match', name: 'Gamma sample', description: 'Other', category: 'Guides', language: 'markdown', content: 'plain', tags: ['zephyr', 'docs'] }),
    makeSnippet({ id: 'name-match', name: 'Zephyr callout', description: 'Callout block', category: 'Guides', language: 'markdown', content: ':::note\nText\n:::', tags: ['docs'] }),
    makeSnippet({ id: 'other', name: 'Table row', description: 'Row helper', category: 'Tables', language: 'markdown', content: '| a | b |', tags: ['table'] }),
  ];
  const ranked = searchSnippets(snippets, { query: 'zephyr' });
  assert.deepEqual(ranked.map((snippet) => snippet.id), ['name-match', 'tag-match', 'description-match', 'content-only']);
  // Deterministic regardless of input order.
  const reversed = searchSnippets(snippets.slice().reverse(), { query: 'zephyr' });
  assert.deepEqual(reversed.map((snippet) => snippet.id), ['name-match', 'tag-match', 'description-match', 'content-only']);
  // Filters combine with the query.
  assert.deepEqual(searchSnippets(snippets, { query: 'zephyr', category: 'guides' }).map((snippet) => snippet.id), ['name-match', 'tag-match', 'description-match']);
  assert.deepEqual(searchSnippets(snippets, { language: 'markdown', tag: 'table' }).map((snippet) => snippet.id), ['other']);
  assert.deepEqual(searchSnippets(snippets, { category: 'guides', tag: 'docs' }).map((snippet) => snippet.id), ['Beta sample', 'Gamma sample', 'Zephyr callout'].map((name) => snippets.find((s) => s.name === name)!.id));
  assert.deepEqual(searchSnippets(snippets, { query: 'no-such-thing' }), []);
  // Empty query lists everything sorted by name.
  assert.deepEqual(searchSnippets(snippets, {}).map((snippet) => snippet.id), ['content-only', 'description-match', 'tag-match', 'other', 'name-match']);
  // Name-prefix match outranks a mid-name match.
  const two = [
    makeSnippet({ id: 'mid', name: 'My loop helper' }),
    makeSnippet({ id: 'prefix', name: 'Loop helper' }),
  ];
  assert.deepEqual(searchSnippets(two, { query: 'loop' }).map((snippet) => snippet.id), ['prefix', 'mid']);
  // Tag-only filter matches tags case-insensitively.
  assert.deepEqual(searchSnippets(snippets, { tag: 'ZEPHYR' }).map((snippet) => snippet.id), ['tag-match']);
});

test('insertSnippet preserves formatting and makes table-cell inserts safe', () => {
  const snippet = makeSnippet({
    id: 'callout',
    name: 'Callout',
    content: ':::note[Heads up]\r\nKeep **this** | that.\r\n:::\r\n',
  });
  assert.equal(insertSnippet(snippet), ':::note[Heads up]\nKeep **this** | that.\n:::\n');
  assert.equal(insertSnippet(snippet, { heading: 'Usage' }), ':::note[Heads up]\nKeep **this** | that.\n:::\n');
  assert.equal(insertSnippet(snippet, { inTableCell: true }), ':::note[Heads up]<br>Keep **this** \\| that.<br>:::');
  assert.equal(insertSnippet(makeSnippet({ id: 'empty-one', name: 'Empty', content: '' })), '');
});

test('listSnippetCategories returns sorted distinct non-empty categories', () => {
  const snippets = [
    makeSnippet({ id: 'a-one', name: 'A', category: 'Tables' }),
    makeSnippet({ id: 'b-one', name: 'B', category: 'Callouts' }),
    makeSnippet({ id: 'c-one', name: 'C', category: 'tables' }),
    makeSnippet({ id: 'd-one', name: 'D', category: '  ' }),
    makeSnippet({ id: 'e-one', name: 'E', category: 'Guides' }),
  ];
  assert.deepEqual(listSnippetCategories(snippets), ['Callouts', 'Guides', 'Tables']);
  assert.deepEqual(listSnippetCategories([]), []);
});

/* ---------------------------------------------------------- reusable blocks */

test('validateBlockId enforces the safe block id format', () => {
  assert.deepEqual(validateBlockId('shared-warning'), { ok: true, id: 'shared-warning' });
  assert.deepEqual(validateBlockId('ab'), { ok: true, id: 'ab' });
  assert.equal(validateBlockId('a'.repeat(48)).ok, true);
  for (const bad of ['', 'a', 'Shared', 'has space', '-leading', 'under_score', 'a'.repeat(49), 'a/b', 'a"b', null, 5]) {
    assert.equal(validateBlockId(bad).ok, false, 'expected invalid: ' + String(bad));
  }
  assert.equal(validateBlockId('  shared-warning  ').ok, true);
});

test('blockReferenceMarkup and extractBlockReferenceIds use the exact marker format', () => {
  assert.equal(blockReferenceMarkup('shared-warning'), '<div data-shared-block="shared-warning"></div>');
  assert.throws(() => blockReferenceMarkup('Bad Id'), /Block ids/i);
  const text = [
    'Intro',
    '<div data-shared-block="shared-warning"></div>',
    '<div class="wrap" data-shared-block=\'second-block\' />',
    '<DIV DATA-SHARED-BLOCK="shared-warning"></DIV>',
    '<div data-shared-block="third-block" class="x"></div>',
    '<div data-shared-block="Bad Id"></div>',
    '<div class="not-a-marker"></div>',
    '<div data-shared-block="not-empty">content</div>',
    '`<div data-shared-block="in-code"></div>`',
  ].join('\n');
  assert.deepEqual(extractBlockReferenceIds(text), ['shared-warning', 'second-block', 'third-block', 'in-code']);
  assert.deepEqual(extractBlockReferenceIds('no markers here'), []);
  assert.deepEqual(extractBlockReferenceIds(''), []);
});

test('validateBlocksData validates fields, normalises references and rejects duplicate ids', () => {
  assert.deepEqual(BLOCKS_FALLBACK, { version: 1, blocks: [] });
  assert.throws(() => validateBlocksData({ version: 2, blocks: [] }), /version/i);
  assert.throws(() => validateBlocksData({ version: 1, blocks: {} }), /blocks array/i);
  assert.throws(() => validateBlocksData({ version: 1, blocks: [{ id: 'Bad', name: 'x', content: 'y' }] }), /Block ids/i);
  assert.throws(() => validateBlocksData({ version: 1, blocks: [{ id: 'ok-id', name: '', content: 'y' }] }), /name/i);
  assert.throws(() => validateBlocksData({ version: 1, blocks: [{ id: 'ok-id', name: 'N', content: 5 }] }), /content must be text/i);
  assert.throws(
    () =>
      validateBlocksData({
        version: 1,
        blocks: [
          { id: 'dup-block', name: 'A', content: 'a' },
          { id: 'dup-block', name: 'B', content: 'b' },
        ],
      }),
    /duplicate id "dup-block"/i
  );
  const data = validateBlocksData({
    version: 1,
    blocks: [{ id: 'shared-note', name: ' Shared note ', description: 'Used everywhere', content: 'Body', updatedAt: '2026-01-01', updatedBy: 'alice' }],
    references: { 'shared-note': ['b.mdx', 'a.mdx', 'a.mdx'] },
  });
  assert.deepEqual(data.blocks, [
    { id: 'shared-note', name: 'Shared note', description: 'Used everywhere', content: 'Body', updatedAt: '2026-01-01', updatedBy: 'alice' },
  ]);
  assert.deepEqual(data.references, { 'shared-note': ['a.mdx', 'b.mdx'] });
  assert.throws(() => validateBlocksData({ version: 1, blocks: [], references: [] }), /references must be a mapping/i);
});

test('findBlockReferences scans pages, reports unknown blocks and blockImpact lists pages', () => {
  const blocks: BlocksData = {
    version: 1,
    blocks: [
      { id: 'shared-note', name: 'Shared note', description: '', content: 'Note', updatedAt: '' },
      { id: 'unused-block', name: 'Unused', description: '', content: 'Unused', updatedAt: '' },
    ],
  };
  const pages = [
    { path: 'z.mdx', text: 'Text\n' + blockReferenceMarkup('shared-note') + '\n' },
    { path: 'a.mdx', text: '<div data-shared-block=\'shared-note\' /> and <div data-shared-block="ghost-block"></div>' },
    { path: 'bad.mdx', text: '<div data-shared-block="Not Valid"></div>' },
    { path: 'none.mdx', text: 'no markers' },
  ];
  const report = findBlockReferences(blocks, pages);
  assert.deepEqual(report.references, {
    'ghost-block': ['a.mdx'],
    'shared-note': ['a.mdx', 'z.mdx'],
    'unused-block': [],
  });
  assert.ok(report.warnings.some((warning) => warning.includes('"ghost-block"') && warning.includes('not defined')));
  assert.ok(report.warnings.some((warning) => warning.includes('Not Valid') && warning.includes('bad.mdx')));
  assert.equal(report.warnings.length, 2);
  assert.deepEqual(blockImpact(blocks, 'shared-note', pages), ['a.mdx', 'z.mdx']);
  assert.deepEqual(blockImpact(blocks.blocks, 'unused-block', pages), []);
  assert.deepEqual(blockImpact(blocks, 'Bad Id', pages), []);
  assert.deepEqual(blockImpact(blocks, 'missing-block', pages), []);
  // Accepts a bare block array too.
  assert.deepEqual(findBlockReferences(blocks.blocks, pages).references['shared-note'], ['a.mdx', 'z.mdx']);
});

test('renderBlockMarkdown normalises line endings and trailing whitespace', () => {
  assert.equal(renderBlockMarkdown('## Hi\r\n\r\nBody text  \r\n\r\n'), '## Hi\n\nBody text\n');
  assert.equal(renderBlockMarkdown('   \n\n'), '');
  assert.equal(renderBlockMarkdown('No trailing newline'), 'No trailing newline\n');
});

test('expandSharedBlocks replaces markers with escaped sections and warns about missing blocks', () => {
  const blocks: ReusableBlock[] = [
    { id: 'shared-note', name: 'Shared note', description: '', content: 'Hello **shared** <world> & "friends"', updatedAt: '' },
  ];
  const expectedSection =
    '<section class="vw-shared-block" data-shared-block="shared-note"><pre class="vw-shared-block__content">Hello **shared** &lt;world&gt; &amp; &quot;friends&quot;</pre></section>';

  assert.equal(expandSharedBlocks('<div data-shared-block="shared-note"></div>', blocks), expectedSection);
  assert.equal(expandSharedBlocks('<div data-shared-block="shared-note" />', blocks), expectedSection);
  assert.equal(expandSharedBlocks("<div data-shared-block='shared-note'></div>", blocks), expectedSection);
  assert.equal(expandSharedBlocks('<div class="wrapper" data-shared-block="shared-note" data-x="1"></div>', blocks), expectedSection);
  assert.equal(expandSharedBlocks('<DIV DATA-SHARED-BLOCK="shared-note"></DIV>', blocks), expectedSection);
  assert.equal(expandSharedBlocks('<div\n  data-shared-block = "shared-note"\n></div>', blocks), expectedSection);
  assert.equal(expandSharedBlocksInHtml('<div data-shared-block="shared-note"></div>', blocks), expectedSection);
  // Accepts the BlocksData envelope too.
  assert.equal(expandSharedBlocks('<div data-shared-block="shared-note"></div>', { version: 1, blocks }), expectedSection);

  // Unknown block: comment plus a visible warning, id escaped.
  assert.equal(
    expandSharedBlocks('<p>a</p><div data-shared-block="ghost-block"></div><p>b</p>', blocks),
    '<p>a</p><!-- shared block "ghost-block" was not found --><div class="vw-shared-block is-missing" data-missing-block="ghost-block">Shared block "ghost-block" was not found.</div><p>b</p>'
  );
  const invalid = expandSharedBlocks('<div data-shared-block="Bad &quot;Id&quot;"></div>', blocks);
  assert.ok(invalid.includes('class="vw-shared-block is-missing"'));
  assert.ok(invalid.includes('data-missing-block="Bad &amp;quot;Id&amp;quot;"'));
  assert.ok(!invalid.includes('data-shared-block="Bad'));
  const dashes = expandSharedBlocks('<div data-shared-block="a--b"></div>', blocks);
  assert.ok(dashes.startsWith('<!-- shared block "a- -b" was not found -->'), 'HTML comments cannot contain double dashes');

  // Non-empty divs, escaped code markers and other tags are left alone.
  const untouched = [
    '<div data-shared-block="shared-note">kept</div>',
    '<pre><code>&lt;div data-shared-block="shared-note"&gt;&lt;/div&gt;</code></pre>',
    '<span data-shared-block="shared-note"></span>',
  ].join('\n');
  assert.equal(expandSharedBlocks(untouched, blocks), untouched);

  // Multiple markers and custom class/renderer.
  const two = expandSharedBlocks(
    '<div data-shared-block="shared-note"></div><div data-shared-block="second-block"></div>',
    [...blocks, { id: 'second-block', name: 'Second', description: '', content: 'Second body', updatedAt: '' }],
    { blockClassName: 'my-block', renderMarkdown: (markdown) => '<p>' + markdown.toUpperCase() + '</p>' }
  );
  assert.equal(
    two,
    '<section class="my-block" data-shared-block="shared-note"><p>HELLO **SHARED** <WORLD> & "FRIENDS"</p></section>' +
      '<section class="my-block" data-shared-block="second-block"><p>SECOND BODY</p></section>'
  );
});

test('renderSharedBlockHtml renders sections, escapes ids and reports missing blocks', () => {
  const block: ReusableBlock = { id: 'shared-note', name: 'Shared note', description: '', content: 'Body <b>', updatedAt: '' };
  assert.equal(
    renderSharedBlockHtml('shared-note', block),
    '<section class="vw-shared-block" data-shared-block="shared-note"><pre class="vw-shared-block__content">Body &lt;b&gt;</pre></section>'
  );
  assert.equal(
    renderSharedBlockHtml('shared-note', block, (markdown) => '<p>' + markdown.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</p>'),
    '<section class="vw-shared-block" data-shared-block="shared-note"><p>Body &lt;b&gt;</p></section>'
  );
  assert.equal(
    renderSharedBlockHtml('shared-note', null),
    '<!-- shared block "shared-note" was not found --><div class="vw-shared-block is-missing" data-missing-block="shared-note">Shared block "shared-note" was not found.</div>'
  );
  assert.throws(() => renderSharedBlockHtml('Bad Id', block), /Block ids/i);
});

test('renderSharedBlockMarkdown renders safe HTML for Markdown shared blocks', () => {
  const html = renderSharedBlockMarkdown(
    [
      '## Usage',
      '',
      'Hello **world** and [docs](https://example.com) with `code`.',
      '',
      ':::tip[Remember]',
      'Tip body.',
      ':::',
      '',
      '| Key | Value |',
      '| --- | --- |',
      '| a | 1 |',
      '',
      '- [x] done',
      '- [ ] todo',
      '',
      '1. first',
      '2. second',
      '',
      '> quoted',
      '',
      '```ts',
      'const value = "<script>";',
      '```',
      '',
      '![Diagram](./images/diagram.png)',
      '',
    ].join('\n')
  );
  assert.ok(html.includes('<h2>Usage</h2>'));
  assert.ok(html.includes('<p>Hello <strong>world</strong> and <a href="https://example.com">docs</a> with <code>code</code>.</p>'));
  assert.ok(html.includes('<aside class="starlight-aside starlight-aside--tip" aria-label="Remember"><p class="starlight-aside__title">Remember</p><div class="starlight-aside__content"><p>Tip body.</p></div></aside>'));
  assert.ok(html.includes('<table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody><tr><td>a</td><td>1</td></tr></tbody></table>'));
  assert.ok(html.includes('<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" disabled checked> done</li><li class="task-list-item"><input type="checkbox" disabled> todo</li></ul>'));
  assert.ok(html.includes('<ol><li>first</li><li>second</li></ol>'));
  assert.ok(html.includes('<blockquote><p>quoted</p></blockquote>'));
  assert.ok(html.includes('<pre><code class="language-ts">const value = &quot;&lt;script&gt;&quot;;</code></pre>'));
  assert.ok(html.includes('<img src="./images/diagram.png" alt="Diagram" loading="lazy" decoding="async">'));
  assert.ok(!html.includes('<script>'));

  // Unsafe links and raw HTML never become live markup.
  const unsafe = renderSharedBlockMarkdown('Click [here](javascript:alert(1)) or [data](data:text/html,<script>alert(1)</script>).');
  assert.ok(!unsafe.includes('href="javascript:'));
  assert.ok(!unsafe.includes('href="data:'));
  const raw = renderSharedBlockMarkdown('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>');
  assert.ok(!raw.includes('<script'));
  assert.ok(!raw.includes('onerror'));
  assert.ok(raw.includes('&lt;script&gt;'));
  // Raw HTML images are re-emitted by the parser as image nodes; unsafe sources and attributes are dropped.
  assert.equal(renderSharedBlockMarkdown('<img src="javascript:alert(1)">'), '');
  assert.ok(!renderSharedBlockMarkdown('<img src="https://example.com/a.png" onerror="alert(1)">').includes('onerror'));

  assert.equal(renderSharedBlockMarkdown('   '), '');
  assert.equal(renderSharedBlockMarkdown(''), '');

  // End to end: built page HTML with a marker expanded through the Markdown renderer.
  const pageHtml = '<main><div data-shared-block="shared-note"></div></main>';
  const expanded = expandSharedBlocks(
    pageHtml,
    [{ id: 'shared-note', name: 'Shared note', description: '', content: '## Shared\n\nRendered **block**.\n', updatedAt: '' }],
    { renderMarkdown: renderSharedBlockMarkdown }
  );
  assert.equal(
    expanded,
    '<main><section class="vw-shared-block" data-shared-block="shared-note"><h2>Shared</h2>\n<p>Rendered <strong>block</strong>.</p></section></main>'
  );
});

/* ----------------------------------------------------------- folder metadata */

test('validateFolderMetadataPath keeps folder metadata under the content root', () => {
  const root = 'src/content/docs';
  assert.deepEqual(validateFolderMetadataPath('src/content/docs/voxelworld/guides/', root), { ok: true, path: 'src/content/docs/voxelworld/guides' });
  assert.deepEqual(validateFolderMetadataPath('src/content/docs', root), { ok: true, path: 'src/content/docs' });
  for (const bad of [
    '',
    'src/content/docs-other/guides',
    'guides',
    'docs/guides',
    '/src/content/docs/guides',
    'src/content/docs/../secret',
    'src/content/docs/guides/./x',
    'src/content/docs//guides',
    'src/content/docs\\guides',
    'src/content/docs/guides\u0000',
    'C:/src/content/docs/guides',
  ]) {
    assert.equal(validateFolderMetadataPath(bad, root).ok, false, 'expected invalid: ' + JSON.stringify(bad));
  }
  assert.equal(validateFolderMetadataPath('src/content/docs/x', '').ok, false);
});

test('folder metadata upsert, remove and lookup are immutable and case-insensitive', () => {
  assert.deepEqual(FOLDERS_FALLBACK, { version: 1, folders: [] });
  const entry: FolderMetadata = {
    path: 'src/content/docs/voxelworld/guides',
    description: 'How-to guides',
    defaultTemplateId: 'builtin-tutorial',
    order: 2,
    updatedAt: '2026-01-01T00:00:00.000Z',
    updatedBy: 'alice',
  };
  const first = upsertFolderMetadata(FOLDERS_FALLBACK, entry);
  assert.equal(first.folders.length, 1);
  assert.equal(FOLDERS_FALLBACK.folders.length, 0, 'input is not mutated');
  const updated = upsertFolderMetadata(first, { ...entry, path: 'SRC/content/docs/voxelworld/guides/', description: 'Updated' });
  assert.equal(updated.folders.length, 1);
  assert.equal(updated.folders[0].description, 'Updated');
  assert.equal(first.folders[0].description, 'How-to guides', 'previous value is not mutated');
  const second = upsertFolderMetadata(updated, { ...entry, path: 'src/content/docs/voxelworld/api', order: null, updatedAt: '2026-01-02T00:00:00.000Z' });
  assert.equal(second.folders.length, 2);
  assert.equal(second.folders[1].order, null);
  assert.ok(!('defaultTemplateId' in second.folders[1]) || second.folders[1].defaultTemplateId === 'builtin-tutorial');
  assert.equal(folderMetadataFor(second, 'src/content/docs/voxelworld/guides/')?.description, 'Updated');
  assert.equal(folderMetadataFor(second, 'SRC/CONTENT/DOCS/VOXELWORLD/API')?.order, null);
  assert.equal(folderMetadataFor(second, 'src/content/docs/unknown'), null);
  assert.equal(folderMetadataFor(null, 'src/content/docs/voxelworld/guides'), null);
  const removed = removeFolderMetadata(second, 'src/content/docs/voxelworld/guides');
  assert.deepEqual(removed.folders.map((folder) => folder.path), ['src/content/docs/voxelworld/api']);
  assert.equal(second.folders.length, 2);
  assert.deepEqual(removeFolderMetadata(removed, 'nothing/here'), removed);
  assert.throws(() => upsertFolderMetadata(first, { ...entry, path: '../outside' }), /safe/i);
});

test('validateFoldersData validates entries and dedupes paths', () => {
  assert.throws(() => validateFoldersData(null), /JSON object/i);
  assert.throws(() => validateFoldersData({ version: 1, folders: {} }), /folders array/i);
  assert.throws(() => validateFoldersData({ version: 1, folders: [{ path: '', description: '' }] }), /path/i);
  assert.throws(() => validateFoldersData({ version: 1, folders: [{ path: '/abs', description: '' }] }), /unsafe path/i);
  assert.throws(() => validateFoldersData({ version: 1, folders: [{ path: 'a/../b', description: '' }] }), /unsafe path/i);
  assert.throws(() => validateFoldersData({ version: 1, folders: [{ path: 'a/b', description: 5 }] }), /description must be text/i);
  assert.throws(() => validateFoldersData({ version: 1, folders: [{ path: 'a/b', description: '', order: Number.NaN }] }), /order/i);
  const data = validateFoldersData({
    version: 1,
    folders: [
      { path: 'src/content/docs/p/guides/', description: 'Guides', order: 1 },
      { path: 'src/content/docs/p/GUIDES', description: 'Duplicate' },
      { path: 'src/content/docs/p/api', updatedAt: '2026-01-01', defaultTemplateId: ' builtin-api-reference ' },
    ],
  });
  assert.equal(data.folders.length, 2);
  assert.equal(data.folders[0].path, 'src/content/docs/p/guides');
  assert.equal(data.folders[0].description, 'Guides');
  assert.equal(data.folders[1].description, '');
  assert.equal(data.folders[1].defaultTemplateId, 'builtin-api-reference');
  assert.equal(data.folders[1].order, undefined);
});

test('folderPathFromPage and projectFolders group pages and enrich with metadata', () => {
  assert.equal(folderPathFromPage('src/content/docs/p/guides/saving.mdx'), 'src/content/docs/p/guides');
  assert.equal(folderPathFromPage('index.mdx'), '');
  assert.equal(folderPathFromPage('src\\content\\docs\\p\\a\\b.mdx'), 'src/content/docs/p/a');
  assert.equal(folderPathFromPage('page.mdx'), '');

  const pages = [
    { path: 'src/content/docs/p/index.mdx' },
    { path: 'src/content/docs/p/guides/saving.mdx' },
    { path: 'src/content/docs/p/guides/loading.mdx' },
    { path: 'src/content/docs/p/api/world.mdx' },
    { path: 'src/content/docs/p/faq/faq.mdx' },
  ];
  const folders: FoldersData = {
    version: 1,
    folders: [
      { path: 'src/content/docs/p/guides', description: 'How-to guides', defaultTemplateId: 'builtin-tutorial', order: 1, updatedAt: '' },
      { path: 'src/content/docs/p/api', description: 'API reference', order: 2, updatedAt: '' },
      { path: 'src/content/docs/p/unused', description: 'Not in pages', updatedAt: '' },
    ],
  };
  const grouped = projectFolders(pages, folders);
  assert.deepEqual(grouped, [
    { path: 'src/content/docs/p/guides', pageCount: 2, description: 'How-to guides', defaultTemplateId: 'builtin-tutorial', order: 1 },
    { path: 'src/content/docs/p/api', pageCount: 1, description: 'API reference', defaultTemplateId: '', order: 2 },
    { path: 'src/content/docs/p', pageCount: 1, description: '', defaultTemplateId: '', order: null },
    { path: 'src/content/docs/p/faq', pageCount: 1, description: '', defaultTemplateId: '', order: null },
  ]);
  const withoutMeta = projectFolders(pages);
  assert.deepEqual(withoutMeta.map((folder) => folder.path), [
    'src/content/docs/p',
    'src/content/docs/p/api',
    'src/content/docs/p/faq',
    'src/content/docs/p/guides',
  ]);
  assert.deepEqual(projectFolders([{ path: 'root.mdx' }]), []);
});
