import assert from 'node:assert/strict';
import test from 'node:test';

import { previewStyles, renderPageBody, renderPreviewDocument } from '../src/lib/editor/preview.ts';
import type { PreviewContext } from '../src/lib/editor/preview.ts';
import type { DocNode, EditorDocument, PreviewMeta } from '../src/lib/editor/types.ts';

function makeDoc(blocks: DocNode[]): EditorDocument {
  return { type: 'doc', attrs: { trailing: '\n', eol: 'lf' }, content: blocks };
}

function paragraph(text: string, attrs: Record<string, unknown> = {}): DocNode {
  return { type: 'paragraph', attrs, content: [{ type: 'text', text }] };
}

function context(overrides: Partial<PreviewContext> = {}): PreviewContext {
  return {
    meta: {
      title: 'Voxel World',
      description: 'A chunked voxel data layer for Roblox.',
      template: '',
      hero: null,
    },
    pagePath: 'src/content/docs/voxelworld/index.mdx',
    livePath: '/project-documentation/voxelworld/',
    siteBase: '/project-documentation',
    theme: 'dark',
    ...overrides,
  };
}

function splashContext(overrides: Partial<PreviewContext> = {}): PreviewContext {
  const meta: PreviewMeta = {
    title: 'Voxel World',
    description: 'A chunked voxel data layer for Roblox.',
    template: 'splash',
    hero: {
      title: 'A chunked voxel data layer for Roblox',
      tagline: 'Blocks live in flat 16-bit chunks.',
      image: 'src/assets/hero-grid.svg',
    },
  };
  return context({ meta, ...overrides });
}

test('renders the page title and description', () => {
  const html = renderPageBody(makeDoc([paragraph('Hello from the editor.')]), context());
  assert.match(html, /<div class="vw-page" /);
  assert.match(html, /<header class="vw-page-header"><h1 data-page-title>Voxel World<\/h1>/);
  assert.match(html, /<p class="vw-description">A chunked voxel data layer for Roblox\.<\/p>/);
  assert.match(html, /<main id="content" class="sl-markdown-content vw-prose"><p>Hello from the editor\.<\/p><\/main>/);
});

test('renders a splash hero before the body', () => {
  const html = renderPageBody(makeDoc([paragraph('Body copy.')]), splashContext());
  assert.match(html, /<div class="hero vw-hero">/);
  assert.match(html, /<h1 data-page-title>A chunked voxel data layer for Roblox<\/h1>/);
  assert.match(html, /<p class="tagline">Blocks live in flat 16-bit chunks\.<\/p>/);
  assert.match(html, /class="vw-hero-image"/);
  assert.match(html, /loading="lazy" decoding="async"/);
  const heroIndex = html.indexOf('hero vw-hero');
  const bodyIndex = html.indexOf('Body copy.');
  assert.ok(heroIndex >= 0 && bodyIndex > heroIndex);
});

test('does not duplicate the title when it equals the hero title', () => {
  const contextWithoutHero = splashContext();
  const meta: PreviewMeta = {
    title: 'Splash page',
    description: '',
    template: 'splash',
    hero: null,
  };
  const html = renderPageBody(makeDoc([]), { ...contextWithoutHero, meta });
  assert.equal((html.match(/data-page-title/g) ?? []).length, 1);
  assert.match(html, /<h1 data-page-title>Splash page<\/h1>/);
});

test('renders bold, italic, underline, strike, code and link marks', () => {
  const doc = makeDoc([
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'italic', marks: [{ type: 'italic' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'under', marks: [{ type: 'underline' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'struck', marks: [{ type: 'strike' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'code', marks: [{ type: 'code' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'link', marks: [{ type: 'link', attrs: { href: './getting-started/' } }] },
      ],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /<u>under<\/u>/);
  assert.match(html, /<s>struck<\/s>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<a href="\.\/getting-started\/">link<\/a>/);
});

test('drops javascript: link hrefs but keeps the link text', () => {
  const doc = makeDoc([
    {
      type: 'paragraph',
      content: [
        {
          type: 'text',
          text: 'click me',
          marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
        },
      ],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<p>click me<\/p>/);
  assert.ok(!html.toLowerCase().includes('javascript:'));
  assert.ok(!html.includes('<a '));
});

test('drops data: link hrefs and rejects unknown schemes', () => {
  const doc = makeDoc([
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'a', marks: [{ type: 'link', attrs: { href: 'data:text/html,<script>' } }] },
        { type: 'text', text: 'b', marks: [{ type: 'link', attrs: { href: 'vbscript:msgbox(1)' } }] },
        { type: 'text', text: 'c', marks: [{ type: 'link', attrs: { href: './ok/' } }] },
      ],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.ok(!html.toLowerCase().includes('data:text/html'));
  assert.ok(!html.toLowerCase().includes('vbscript'));
  assert.match(html, /<a href="\.\/ok\/">c<\/a>/);
});

test('escapes link href attribute values', () => {
  const doc = makeDoc([
    {
      type: 'paragraph',
      content: [
        {
          type: 'text',
          text: 'q',
          marks: [{ type: 'link', attrs: { href: './a?x=1&y="2"' } }],
        },
      ],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<a href="\.\/a\?x=1&amp;y=&quot;2&quot;">q<\/a>/);
});

test('applies alignment only when left is overridden', () => {
  const doc = makeDoc([
    { type: 'paragraph', attrs: { textAlign: 'center' }, content: [{ type: 'text', text: 'centered' }] },
    { type: 'heading', attrs: { level: 2, textAlign: 'right' }, content: [{ type: 'text', text: 'Right heading' }] },
    { type: 'paragraph', attrs: { textAlign: 'left' }, content: [{ type: 'text', text: 'left' }] },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<p style="text-align: center">centered<\/p>/);
  assert.match(html, /<h2 id="right-heading" style="text-align: right">Right heading<\/h2>/);
  assert.ok(!html.includes('text-align: left'));
});

test('derives unique slug ids for headings', () => {
  const doc = makeDoc([
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Summary' }] },
    { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Summary' }] },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<h2 id="summary">Summary<\/h2>/);
  assert.match(html, /<h3 id="summary-2">Summary<\/h3>/);
});

test('renders nested bullet lists', () => {
  const doc = makeDoc([
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [
            paragraph('One'),
            {
              type: 'bulletList',
              content: [{ type: 'listItem', content: [paragraph('One A')] }],
            },
          ],
        },
        { type: 'listItem', content: [paragraph('Two')] },
      ],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<ul><li>One<ul><li>One A<\/li><\/ul><\/li><li>Two<\/li><\/ul>/);
});

test('keeps paragraphs after the first inside a list item', () => {
  const doc = makeDoc([
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [paragraph('First'), paragraph('Second')],
        },
      ],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<ul><li>First<p>Second<\/p><\/li><\/ul>/);
});

test('renders ordered list start attributes', () => {
  const doc = makeDoc([
    {
      type: 'orderedList',
      attrs: { start: 3 },
      content: [{ type: 'listItem', content: [paragraph('Third')] }],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<ol start="3"><li>Third<\/li><\/ol>/);
});

test('renders task lists with disabled checkboxes', () => {
  const doc = makeDoc([
    {
      type: 'taskList',
      content: [
        { type: 'taskItem', attrs: { checked: true }, content: [paragraph('Done')] },
        { type: 'taskItem', attrs: { checked: false }, content: [paragraph('Open')] },
      ],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<ul class="contains-task-list">/);
  assert.match(
    html,
    /<li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" disabled checked> Done<\/li>/,
  );
  assert.match(html, /<li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" disabled> Open<\/li>/);
});

test('renders tables with a header row, alignment and spans', () => {
  const doc = makeDoc([
    {
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [
            { type: 'tableHeader', attrs: { textAlign: 'center' }, content: [paragraph('Method')] },
            { type: 'tableHeader', content: [paragraph('Takes')] },
          ],
        },
        {
          type: 'tableRow',
          content: [
            { type: 'tableCell', content: [paragraph('ReadVoxel')] },
            { type: 'tableCell', attrs: { colspan: 2 }, content: [paragraph('x, y, z')] },
          ],
        },
      ],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(
    html,
    /<table><thead><tr><th style="text-align: center">Method<\/th><th>Takes<\/th><\/tr><\/thead>/,
  );
  assert.match(html, /<tbody><tr><td>ReadVoxel<\/td><td colspan="2">x, y, z<\/td><\/tr><\/tbody><\/table>/);
});

test('renders admonitions with default and custom titles', () => {
  const doc = makeDoc([
    { type: 'admonition', attrs: { kind: 'note' }, content: [paragraph('Note body.')] },
    { type: 'admonition', attrs: { kind: 'caution', title: 'Heads up' }, content: [paragraph('Careful.')] },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(
    html,
    /<aside class="starlight-aside starlight-aside--note" aria-label="Note"><p class="starlight-aside__title">Note<\/p><div class="starlight-aside__content"><p>Note body\.<\/p><\/div><\/aside>/,
  );
  assert.match(html, /<aside class="starlight-aside starlight-aside--caution" aria-label="Heads up">/);
  assert.match(html, /<p class="starlight-aside__title">Heads up<\/p>/);
  assert.match(html, /<p>Careful\.<\/p>/);
});

test('renders code blocks with a language header and preserved indentation', () => {
  const code = 'local x = 1\nif a < b then\n  print("<hi>")\nend';
  const doc = makeDoc([{ type: 'codeBlock', attrs: { language: '' }, content: [{ type: 'text', text: code }] }]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<figure class="expressive-code vw-code" data-language="">/);
  assert.match(html, /<span class="vw-code-lang">plaintext<\/span>/);
  assert.ok(html.includes('\n  print('));
  assert.ok(html.includes('&lt;hi&gt;'));
  assert.ok(!html.includes('<hi>'));
  assert.match(html, /<pre class="vw-code-pre"><code class="language-text">/);
});

test('uses lowlight classes for registered languages only', () => {
  const doc = makeDoc([{ type: 'codeBlock', attrs: { language: 'lua' }, content: [{ type: 'text', text: 'local x = 1' }] }]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<span class="hljs-keyword">local<\/span>/);
  assert.match(html, /<code class="language-lua">/);
  assert.ok(!/onclick|onerror|onload|javascript:/i.test(html));
});

test('escapes a hostile language label and class', () => {
  const doc = makeDoc([
    { type: 'codeBlock', attrs: { language: '"><script>alert(1)</script>' }, content: [{ type: 'text', text: 'x' }] },
  ]);
  const html = renderPageBody(doc, context());
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;'));
  assert.match(html, /<code class="language-scriptalert1script">/);
});

test('uses the image resolver and renders figure captions', () => {
  const seen: string[] = [];
  const ctx = context({
    resolveImage: (src: string) => {
      seen.push(src);
      return src.startsWith('src/') ? '/project-documentation/' + src.slice(4) : src;
    },
  });
  const doc = makeDoc([
    {
      type: 'image',
      attrs: {
        src: 'src/assets/hero-grid.svg',
        alt: 'Hero grid',
        title: 'Grid',
        width: '50%',
        caption: 'The hero grid.',
      },
    },
  ]);
  const html = renderPageBody(doc, ctx);
  assert.deepEqual(seen, ['src/assets/hero-grid.svg']);
  assert.match(html, /<figure class="vw-figure">/);
  assert.match(html, /src="\/project-documentation\/assets\/hero-grid\.svg"/);
  assert.match(html, /alt="Hero grid"/);
  assert.match(html, /title="Grid"/);
  assert.match(html, /style="width: 50%"/);
  assert.match(html, /loading="lazy" decoding="async"/);
  assert.match(html, /<figcaption class="vw-figcaption">The hero grid\.<\/figcaption>/);
});

test('renders a bare image without a figure when there is no caption', () => {
  const doc = makeDoc([{ type: 'image', attrs: { src: './a.png', alt: '' } }]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<img class="vw-image" src="\.\/a\.png" alt="" loading="lazy" decoding="async">/);
  assert.ok(!html.includes('<figure class="vw-figure">'));
});

test('blocks javascript: image sources with a placeholder', () => {
  const doc = makeDoc([{ type: 'image', attrs: { src: 'javascript:alert(1)', alt: 'x' } }]);
  const html = renderPageBody(doc, context());
  assert.ok(!html.toLowerCase().includes('javascript:'));
  assert.match(html, /class="vw-image-blocked"/);
  assert.ok(!html.includes('<img class="vw-image"'));
});

test('allows data:image sources returned by a resolver', () => {
  const ctx = context({ resolveImage: () => 'data:image/png;base64,AAAA' });
  const html = renderPageBody(makeDoc([{ type: 'image', attrs: { src: 'src/a.png', alt: '' } }]), ctx);
  assert.match(html, /src="data:image\/png;base64,AAAA"/);
});

test('blocks raw data:, protocol-relative and backslash image sources before resolving', () => {
  for (const src of ['data:image/png;base64,AAAA', '//cdn.example/a.png', '/\\cdn.example/a.png']) {
    let called = false;
    const ctx = context({
      resolveImage: () => {
        called = true;
        return src;
      },
    });
    const html = renderPageBody(makeDoc([{ type: 'image', attrs: { src, alt: 'x' } }]), ctx);
    assert.equal(called, false, src);
    assert.match(html, /class="vw-image-blocked"/, src);
    assert.ok(!html.includes('<img class="vw-image"'), src);
  }
});

test('blocks a resolver returning a non-image data: URL', () => {
  const ctx = context({ resolveImage: () => 'data:text/html,<script>alert(1)</script>' });
  const html = renderPageBody(makeDoc([{ type: 'image', attrs: { src: './a.png', alt: '' } }]), ctx);
  assert.ok(!html.includes('data:text/html'));
  assert.ok(!/<script/i.test(html));
  assert.match(html, /src="\.\/a\.png"/);
});

test('drops protocol-relative link hrefs in previews', () => {
  const doc = makeDoc([
    {
      type: 'paragraph',
      content: [{ type: 'text', text: 'Link', marks: [{ type: 'link', attrs: { href: '//evil.example' } }] }],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.ok(!html.includes('//evil.example'));
  assert.ok(!html.includes('<a '));
  assert.ok(html.includes('Link'));
});

test('renders MDX blocks as escaped placeholders', () => {
  const source =
    'import { FileTree } from "@astrojs/starlight/components";\n\n<FileTree>\n- ReplicatedStorage/\n  - **VoxelWorld** ModuleScript\n</FileTree>';
  const html = renderPageBody(makeDoc([{ type: 'mdxBlock', attrs: { source } }]), context());
  assert.match(html, /<div class="ad-mdx-block" data-kind="jsx">/);
  assert.match(html, /MDX block — preserved as-is · 6 lines/);
  assert.ok(html.includes('&lt;FileTree&gt;'));
  assert.ok(!html.includes('<FileTree>'));
});

test('labels mdxImport placeholders as imports and truncates long sources', () => {
  const lines: string[] = [];
  for (let index = 1; index <= 20; index += 1) lines.push('line ' + index);
  const doc = makeDoc([{ type: 'mdxImport', attrs: { source: lines.join('\n') } }]);
  const html = renderPageBody(doc, context());
  assert.match(html, /data-kind="import"/);
  assert.match(html, /20 lines/);
  assert.ok(html.includes('line 12'));
  assert.ok(!html.includes('line 13'));
});

test('escapes script text everywhere and never emits a script tag', () => {
  const doc = makeDoc([
    { type: 'paragraph', content: [{ type: 'text', text: '<script>alert("x")</script>' }] },
    { type: 'mdxBlock', attrs: { source: '<script>alert(1)</script>' } },
    { type: 'codeBlock', attrs: { language: 'text' }, content: [{ type: 'text', text: '<script>bad()</script>' }] },
  ]);
  const html = renderPreviewDocument(doc, context());
  assert.ok(!/<script/i.test(html));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('produces a complete document with the required CSP', () => {
  const html = renderPreviewDocument(makeDoc([paragraph('Body')]), context());
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.trimEnd().endsWith('</html>'));
  assert.match(html, /<html lang="en" data-theme="dark">/);
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(
    html,
    /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src data: https:">/,
  );
  assert.match(html, /<style>/);
  assert.ok(html.includes('</style>\n</head>\n<body>'));
  assert.ok(!/<link[^>]*stylesheet/i.test(html));
  assert.ok(!/<script/i.test(html));
});

test('escapes page metadata in both places it appears', () => {
  const meta: PreviewMeta = {
    title: '<Site> & "co"',
    description: '<b>desc</b>',
    template: '',
    hero: null,
  };
  const html = renderPreviewDocument(makeDoc([]), context({ meta }));
  assert.match(html, /<title>&lt;Site&gt; &amp; &quot;co&quot;<\/title>/);
  assert.match(html, /<h1 data-page-title>&lt;Site&gt; &amp; &quot;co&quot;<\/h1>/);
  assert.match(html, /&lt;b&gt;desc&lt;\/b&gt;/);
  assert.ok(!html.includes('<b>desc</b>'));
});

test('renders hard breaks and collapses text newlines', () => {
  const doc = makeDoc([
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'one\ntwo' },
        { type: 'hardBreak' },
        { type: 'text', text: 'three' },
      ],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<p>one two<br>three<\/p>/);
});

test('renders blockquotes and horizontal rules', () => {
  const doc = makeDoc([
    { type: 'blockquote', content: [paragraph('Quoted.')] },
    { type: 'horizontalRule' },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<blockquote><p>Quoted\.<\/p><\/blockquote><hr>/);
});

test('applies only six digit hex textStyle colours', () => {
  const doc = makeDoc([
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'tinted', marks: [{ type: 'textStyle', attrs: { color: '#ff0000' } }] },
        { type: 'text', text: 'plain', marks: [{ type: 'textStyle', attrs: { color: 'red; background:url(x)' } }] },
      ],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<span style="color: #ff0000">tinted<\/span>/);
  assert.ok(!html.includes('background:url'));
  assert.ok(html.includes('plain'));
});

test('degrades unknown nodes instead of crashing', () => {
  const doc = makeDoc([
    { type: 'mysteryBlock' },
    { type: 'paragraph', content: [{ type: 'text', text: 'known' }, { type: 'mention', attrs: { id: '1' } }] },
  ] as DocNode[]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<div class="vw-unknown-block" data-node="mysteryBlock">Unsupported block: mysteryBlock<\/div>/);
  assert.match(html, /<p>known<\/p>/);
});

test('survives empty and malformed documents', () => {
  const empty = makeDoc([]);
  assert.doesNotThrow(() => renderPageBody(empty, context()));
  const broken = { type: 'doc', attrs: { trailing: '', eol: 'lf' }, content: undefined } as unknown as EditorDocument;
  assert.doesNotThrow(() => renderPreviewDocument(broken, context()));
  assert.doesNotThrow(() => renderPageBody(makeDoc([{ type: 'paragraph' }]), context()));
});

test('previewStyles differs per theme and carries the palette', () => {
  const dark = previewStyles('dark');
  const light = previewStyles('light');
  assert.notEqual(dark, light);
  assert.ok(dark.includes('#bfe97e'));
  assert.ok(dark.includes('#0b0e0c'));
  assert.ok(dark.includes('#11150f'));
  assert.ok(dark.includes('#edf0e8'));
  assert.ok(dark.includes('#a7b1a2'));
  assert.ok(light.includes('#3d6a12'));
  assert.ok(light.includes('#fbfaf4'));
  assert.ok(light.includes('#f5f4ea'));
  assert.ok(light.includes('#131711'));
  assert.ok(light.includes('#4c5548'));
  for (const css of [dark, light]) {
    assert.ok(css.includes('.starlight-aside'));
    assert.ok(css.includes('.starlight-aside--danger'));
    assert.ok(css.includes('.ad-mdx-block'));
    assert.ok(css.includes('.vw-figure'));
    assert.ok(css.includes('.vw-code-head'));
    assert.ok(css.includes('.hero.vw-hero'));
    assert.ok(css.includes('max-width:48rem'));
    assert.ok(css.includes('border-top:1px solid var(--vw-line)'));
    assert.ok(css.includes('JetBrains Mono'));
    assert.ok(css.includes('Inter'));
    assert.ok(css.includes('Bricolage Grotesque'));
    assert.ok(css.includes('@media (max-width:40rem)'));
    assert.ok(!css.includes('<'));
  }
});
