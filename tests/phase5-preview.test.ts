import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PREVIEW_ACCURACY,
  PREVIEW_ACCURACY_NOTE,
  previewStyles,
  renderPageBody,
  renderPreviewDocument,
} from '../src/lib/editor/preview.ts';
import type { PreviewContext } from '../src/lib/editor/preview.ts';
import type { DocNode, EditorDocument, PreviewMeta } from '../src/lib/editor/types.ts';

function makeDoc(blocks: DocNode[]): EditorDocument {
  return { type: 'doc', attrs: { trailing: '\n', eol: 'lf' }, content: blocks };
}

function paragraph(text: string, marks?: DocNode['marks']): DocNode {
  return { type: 'paragraph', content: [{ type: 'text', text, ...(marks ? { marks } : {}) }] };
}

function link(text: string, href: unknown): DocNode {
  return paragraph(text, [{ type: 'link', attrs: { href } }]);
}

function context(overrides: Partial<PreviewContext> = {}): PreviewContext {
  const meta: PreviewMeta = {
    title: 'Voxel World',
    description: 'A chunked voxel data layer for Roblox.',
    template: '',
    hero: null,
  };
  return {
    meta,
    pagePath: 'src/content/docs/voxelworld/index.mdx',
    livePath: '/project-documentation/voxelworld/',
    siteBase: '/project-documentation',
    theme: 'dark',
    ...overrides,
  };
}

/* ------------------------------------------------------------- code blocks */

test('code blocks mark unknown Expressive Code meta as not simulated while keeping title and highlights', () => {
  const doc = makeDoc([
    {
      type: 'codeBlock',
      attrs: { language: 'ts', meta: 'title="src/demo.ts" {1,3} wrap frame="none" ins={2}' },
      content: [{ type: 'text', text: 'const a = 1;\nconst b = 2;\nconst c = 3;' }],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /<span class="vw-code-title">src\/demo\.ts<\/span>/);
  assert.match(html, /<span class="vw-code-line is-highlight">const a = 1;<\/span>/);
  assert.match(html, /<span class="vw-code-line">const b = 2;<\/span>/);
  assert.match(
    html,
    /<span class="vw-code-unapplied" title="Expressive Code options not simulated in preview">not simulated: wrap frame=&quot;none&quot; ins=\{2\}<\/span>/,
  );
  assert.match(html, /<span class="vw-code-copy" aria-hidden="true" title="Copy is unavailable in preview">copy<\/span>/);
  // Line numbers are not enabled in the production Expressive Code config.
  assert.ok(!/line-number|linenumber|data-line-number/i.test(html));
});

test('code blocks with only supported meta do not show an unapplied-options warning', () => {
  const doc = makeDoc([
    {
      type: 'codeBlock',
      attrs: { language: 'lua', meta: 'title="init.lua" {1}' },
      content: [{ type: 'text', text: 'local x = 1' }],
    },
  ]);
  const html = renderPageBody(doc, context());
  assert.ok(!html.includes('vw-code-unapplied'));
  assert.match(html, /<span class="vw-code-title">init\.lua<\/span>/);
});

test('hostile code meta and title cannot inject attributes or markup', () => {
  const doc = makeDoc([
    {
      type: 'codeBlock',
      attrs: {
        language: 'html',
        meta: 'title="<img src=x onerror=alert(1)>" {1} {"Step 1":1-2} wrap="a\\"><script>alert(1)</script>"',
      },
      content: [{ type: 'text', text: '<script>bad()</script>\n<b>bold</b>' }],
    },
  ]);
  const html = renderPreviewDocument(doc, context());
  assert.ok(!/<script/i.test(html));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!/<b>bold<\/b>/.test(html));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&lt;script&gt;bad()&lt;/script&gt;'));
  assert.ok(html.includes('{&quot;Step 1&quot;:1-2}'));
});

test('malformed code block metadata and content do not throw', () => {
  const doc = makeDoc([
    { type: 'codeBlock', attrs: { language: 42, meta: { title: 'x' } }, content: [null as unknown as DocNode] },
    { type: 'codeBlock', attrs: {}, content: undefined as unknown as DocNode[] },
  ]);
  assert.doesNotThrow(() => renderPageBody(doc, context()));
});

/* -------------------------------------------------------------- admonitions */

test('all four Starlight admonition kinds use production labels and classes', () => {
  const doc = makeDoc([
    { type: 'admonition', attrs: { kind: 'note' }, content: [paragraph('n')] },
    { type: 'admonition', attrs: { kind: 'tip' }, content: [paragraph('t')] },
    { type: 'admonition', attrs: { kind: 'caution' }, content: [paragraph('c')] },
    { type: 'admonition', attrs: { kind: 'danger' }, content: [paragraph('d')] },
  ]);
  const html = renderPageBody(doc, context());
  for (const [kind, label] of [
    ['note', 'Note'],
    ['tip', 'Tip'],
    ['caution', 'Caution'],
    ['danger', 'Danger'],
  ]) {
    assert.ok(
      html.includes(
        '<aside class="starlight-aside starlight-aside--' +
          kind +
          '" aria-label="' +
          label +
          '"><p class="starlight-aside__title">' +
          label +
          '</p>',
      ),
    );
  }
  assert.ok(!html.includes('data-kind-requested'));
});

test('admonition custom titles are trimmed, escaped and fallback to the kind label', () => {
  const doc = makeDoc([
    { type: 'admonition', attrs: { kind: 'tip', title: '  <b>Did you know?</b>  ' }, content: [paragraph('x')] },
    { type: 'admonition', attrs: { kind: 'danger', title: '   ' }, content: [paragraph('y')] },
    { type: 'admonition', attrs: { kind: 'caution', title: 42 }, content: [paragraph('z')] },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /aria-label="&lt;b&gt;Did you know\?&lt;\/b&gt;"/);
  assert.ok(!html.includes('<b>Did you know?</b>'));
  assert.match(html, /starlight-aside--danger" aria-label="Danger"><p class="starlight-aside__title">Danger<\/p>/);
  assert.match(html, /starlight-aside--caution" aria-label="Caution"><p class="starlight-aside__title">Caution<\/p>/);
});

test('malformed admonition kinds fall back to note and escape the requested kind', () => {
  const doc = makeDoc([
    { type: 'admonition', attrs: { kind: 'WARNING' }, content: [paragraph('x')] },
    { type: 'admonition', attrs: { kind: 'alert"><script>alert(1)</script>' }, content: [paragraph('y')] },
    { type: 'admonition', attrs: { kind: { bad: true } }, content: [paragraph('z')] },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(
    html,
    /<aside class="starlight-aside starlight-aside--note" aria-label="Note" data-kind-requested="warning">/,
  );
  assert.ok(!/<script/i.test(html));
  assert.ok(html.includes('data-kind-requested="alert&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"'));
  assert.equal((html.match(/aria-label="Note"/g) ?? []).length, 3);
  assert.ok(!html.includes('starlight-aside--warning'));
});

/* ------------------------------------------------------------------ images */

test('image width matches production rounding/clamping and alignment matches markdown-images metadata', () => {
  const doc = makeDoc([
    { type: 'image', attrs: { src: './a.png', alt: 'a', width: '0%' } },
    { type: 'image', attrs: { src: './b.png', alt: 'b', width: 66.6 } },
    { type: 'image', attrs: { src: './c.png', alt: 'c', width: '250%' } },
    { type: 'image', attrs: { src: './d.png', alt: 'd', width: -10 } },
    { type: 'image', attrs: { src: './e.png', alt: 'e', width: 50, align: ' left ' } },
    { type: 'image', attrs: { src: './f.png', alt: 'f', width: 50, align: 'CENTER', caption: 'Cap' } },
    { type: 'image', attrs: { src: './g.png', alt: 'g', align: 'right', caption: 'Right cap' } },
    { type: 'image', attrs: { src: './h.png', alt: 'h', align: 'sideways' } },
  ]);
  const html = renderPageBody(doc, context());
  assert.match(html, /src="\.\/a\.png"[^>]*style="width: 1%"/);
  assert.match(html, /src="\.\/b\.png"[^>]*style="width: 67%"/);
  assert.match(html, /src="\.\/c\.png"[^>]*style="width: 100%"/);
  assert.ok(!/src="\.\/d\.png"[^>]*style=/.test(html));
  // Left alignment is the default and should not add figure/alignment styling.
  assert.match(html, /<img class="vw-image" src="\.\/e\.png" alt="e" style="width: 50%" loading="lazy" decoding="async">/);
  // Center/right keep the production figure text-align plus block/margin styles.
  assert.match(html, /<figure class="vw-figure" style="text-align:center"><img[^>]*style="width: 50%;display:block;margin-left:auto;margin-right:auto"/);
  assert.match(html, /<figure class="vw-figure" style="text-align:right"><img[^>]*style="display:block;margin-left:auto;margin-right:0"/);
  assert.match(html, /src="\.\/h\.png" alt="h" loading="lazy" decoding="async">/);
});

test('image metadata is escaped and blocked/missing images explain the placeholder', () => {
  const doc = makeDoc([
    {
      type: 'image',
      attrs: {
        src: './x.png',
        alt: 'a" onerror="alert(1)',
        title: 't"><script>alert(1)</script>',
        caption: '<img src=x onerror=alert(1)>',
      },
    },
    { type: 'image', attrs: { src: 'javascript:alert(1)', alt: 'blocked' } },
    { type: 'image', attrs: { src: '   ', alt: 'missing' } },
  ]);
  const html = renderPageBody(doc, context());
  assert.ok(!/<script/i.test(html));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('javascript:'));
  assert.ok(html.includes('alt="a&quot; onerror=&quot;alert(1)"'));
  assert.ok(html.includes('title="t&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.match(html, /aria-label="Image unavailable">Image unavailable \(blocked URL\)<\/span>/);
  assert.match(html, /aria-label="Image unavailable">Image unavailable \(missing source\)<\/span>/);
});

test('image policy still blocks unsafe resolver results and survives a throwing resolver', () => {
  let calls = 0;
  const bad = context({
    resolveImage: () => {
      calls += 1;
      return 'data:text/html,<script>alert(1)</script>';
    },
  });
  const badHtml = renderPageBody(makeDoc([{ type: 'image', attrs: { src: './a.png', alt: '' } }]), bad);
  assert.equal(calls, 1);
  assert.ok(!badHtml.includes('data:text/html'));
  assert.ok(!/<script/i.test(badHtml));
  assert.match(badHtml, /src="\.\/a\.png"/);
  const throwing = context({
    resolveImage: () => {
      throw new Error('boom');
    },
  });
  const okHtml = renderPageBody(makeDoc([{ type: 'image', attrs: { src: './b.png', alt: '' } }]), throwing);
  assert.match(okHtml, /src="\.\/b\.png"/);
});

/* ------------------------------------------------------------ internal links */

test('internal relative links keep production-identical raw hrefs without preview warnings', () => {
  const doc = makeDoc([
    link('guide', './getting-started/'),
    link('root-based', '/project-documentation/voxelworld/guide/'),
    link('fragment', '#section'),
    link('query', '?tab=1'),
    link('external', 'https://example.com/docs/'),
    link('mail', 'mailto:docs@example.com'),
  ]);
  const html = renderPageBody(doc, context());
  assert.ok(html.includes('<a href="./getting-started/">guide</a>'));
  assert.ok(html.includes('<a href="/project-documentation/voxelworld/guide/">root-based</a>'));
  assert.ok(html.includes('<a href="#section">fragment</a>'));
  assert.ok(html.includes('<a href="?tab=1">query</a>'));
  assert.ok(html.includes('<a href="https://example.com/docs/">external</a>'));
  assert.ok(html.includes('<a href="mailto:docs@example.com">mail</a>'));
  assert.ok(!html.includes('vw-link-preview-note'));
});

test('root links missing the deployment base are flagged without rewriting the href', () => {
  const href = '/voxelworld/guide/?x=1&y="2"';
  const html = renderPageBody(makeDoc([link('Guide', href)]), context());
  assert.ok(html.includes('class="vw-link-preview-note"'));
  assert.ok(html.includes('data-link-issue="missing-site-base"'));
  assert.ok(html.includes('(try /project-documentation/voxelworld/guide/)'));
  assert.ok(html.includes('href="/voxelworld/guide/?x=1&amp;y=&quot;2&quot;"'));
});

test('relative links escaping the site base and Markdown source links are flagged', () => {
  const doc = makeDoc([
    link('outside', '../../outside/'),
    link('source', './guide.mdx'),
    link('source-query', './other.md?plain=1#top'),
  ]);
  const html = renderPageBody(doc, context());
  assert.ok(html.includes('data-link-issue="outside-site-base"'));
  assert.equal((html.match(/data-link-issue="markdown-source"/g) ?? []).length, 2);
  assert.ok(html.includes('href="../../outside/"'));
  assert.ok(html.includes('href="./guide.mdx"'));
  assert.ok(html.includes('href="./other.md?plain=1#top"'));
});

test('link route checks work without livePath and at a root deployment base', () => {
  const rootContext = context({
    pagePath: 'voxelworld/guides/index.mdx',
    livePath: '',
    siteBase: '/',
  });
  const html = renderPageBody(makeDoc([link('Guide', './setup/'), link('Missing', '/foo/')]), rootContext);
  assert.ok(html.includes('<a href="./setup/">Guide</a>'));
  assert.ok(html.includes('<a href="/foo/">Missing</a>'));
  assert.ok(!html.includes('vw-link-preview-note'));

  const derived = renderPageBody(
    makeDoc([link('Up', '../images/a.png'), link('Outside', '../../../../outside/')]),
    context({ pagePath: 'voxelworld/guides/index.mdx', livePath: '' }),
  );
  assert.ok(derived.includes('<a href="../images/a.png">Up</a>'));
  assert.ok(derived.includes('data-link-issue="outside-site-base"'));
});

test('dangerous and protocol-relative links still disappear from rendered markup', () => {
  const doc = makeDoc([
    link('js', 'javascript:alert(1)'),
    link('data', 'data:text/html,<script>alert(1)</script>'),
    link('vb', 'vbscript:msgbox(1)'),
    link('proto', '//evil.example/x'),
    link('backslash', '/\\evil.example/x'),
  ]);
  const html = renderPreviewDocument(doc, context());
  assert.ok(!/<a /i.test(html));
  assert.ok(!/<script/i.test(html));
  assert.ok(!html.toLowerCase().includes('javascript:'));
  assert.ok(!html.toLowerCase().includes('vbscript'));
  assert.ok(!html.includes('data:text/html'));
  assert.ok(!html.includes('evil.example'));
  for (const text of ['js', 'data', 'vb', 'proto', 'backslash']) assert.ok(html.includes('>' + text + '<'));
});

test('link markup escapes hostile hrefs and missing context does not throw', () => {
  const html = renderPageBody(makeDoc([link('evil', './x/" onmouseover="alert(1)')]), context());
  assert.ok(!html.includes('onmouseover="alert(1)"'));
  assert.ok(html.includes('&quot;'));
  assert.doesNotThrow(() => renderPageBody(makeDoc([link('bare', './x/')]), {} as PreviewContext));
});

/* -------------------------------------------------------------- MDX blocks */

test('MDX placeholders explicitly say they are preserved but not rendered in preview', () => {
  const source =
    'import { Card } from "@astrojs/starlight/components";\n\n<Card title="x">\n  <script>alert(1)</script>\n</Card>';
  const html = renderPageBody(
    makeDoc([
      { type: 'mdxBlock', attrs: { source } },
      { type: 'mdxImport', attrs: { source: 'import X from "./x";' } },
    ]),
    context(),
  );
  assert.match(html, /<div class="ad-mdx-head">MDX block — preserved as-is · 5 lines<\/div>/);
  assert.match(html, /<div class="ad-mdx-note">Preserved, not rendered in preview<\/div>/);
  assert.match(html, /<div class="ad-mdx-head">MDX import — preserved as-is · 1 line<\/div>/);
  assert.ok(!/<script/i.test(html));
  assert.ok(!html.includes('<Card'));
  assert.ok(html.includes('&lt;Card title=&quot;x&quot;&gt;'));
});

/* --------------------------------------------------------- accuracy summary */

test('preview exposes accuracy levels and labels the page as approximate', () => {
  assert.ok(Object.isFrozen(PREVIEW_ACCURACY));
  assert.ok(Object.isFrozen(PREVIEW_ACCURACY.accurate));
  assert.ok(Object.isFrozen(PREVIEW_ACCURACY.approximate));
  assert.ok(Object.isFrozen(PREVIEW_ACCURACY.unsupported));
  assert.ok(PREVIEW_ACCURACY.approximate.some((entry) => /highlight\.js/.test(entry)));
  assert.ok(PREVIEW_ACCURACY.unsupported.some((entry) => /MDX/.test(entry)));
  assert.match(PREVIEW_ACCURACY_NOTE, /MDX is not rendered/);
  const html = renderPageBody(makeDoc([paragraph('Body')]), context());
  assert.match(html, /<div class="vw-page" [^>]*data-preview-accuracy="approximate">/);
});

test('preview styles cover new code, MDX note, link warning and admonition fallback classes', () => {
  for (const theme of ['dark', 'light'] as const) {
    const css = previewStyles(theme);
    for (const selector of [
      '.vw-code-unapplied',
      '.vw-code-copy',
      '.ad-mdx-note',
      '.vw-link-preview-note',
      '.starlight-aside[data-kind-requested]',
    ]) {
      assert.ok(css.includes(selector), selector);
    }
    assert.ok(!css.includes('<'));
    assert.ok(!/<script/i.test(css));
  }
});

test('full preview document stays script-free with hostile content and CSP intact', () => {
  const doc = makeDoc([
    paragraph('<script>alert("x")</script>'),
    {
      type: 'codeBlock',
      attrs: { language: '"><script>', meta: 'title="<img src=x onerror=alert(1)>" wrap' },
      content: [{ type: 'text', text: '<script>bad()</script>' }],
    },
    { type: 'admonition', attrs: { kind: '<script>', title: '"><img src=x onerror=alert(1)>' }, content: [paragraph('<b>hi</b>')] },
    {
      type: 'image',
      attrs: { src: './a.png', alt: '"><script>', title: '"><img src=x onerror=alert(1)>', caption: '<script>x</script>' },
    },
    link('bad', 'javascript:alert(1)'),
    link('warn', '/missing-base/'),
    { type: 'mdxBlock', attrs: { source: '<script>alert(1)</script>\n<Custom />' } },
    { type: 'unknownBlock', attrs: { source: '<script>x</script>' } },
  ]);
  const html = renderPreviewDocument(doc, context());
  assert.ok(!/<script/i.test(html));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('onerror="alert(1)"'));
  assert.ok(!html.toLowerCase().includes('javascript:'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
  assert.match(
    html,
    /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src data: https:">/,
  );
  assert.ok(!/<link[^>]*stylesheet/i.test(html));
});
