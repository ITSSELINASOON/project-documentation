import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applySeo,
  canonicalMatchesExpected,
  checkSeoUrl,
  emptySeoFields,
  inspectRepositorySeo,
  readSeo,
  validateSeoFields,
} from '../src/lib/cms/seo.ts';
import type { RedirectRule, SeoFields } from '../src/lib/cms/models.ts';
import { joinPage, splitPage } from '../src/lib/editor/frontmatter.ts';
import {
  REDIRECTS_FALLBACK,
  buildRedirectFiles,
  inspectNavigation,
  inspectSitemap,
  normalizeRedirectDestination,
  normalizeRedirectSource,
  redirectChain,
  redirectOutputPath,
  renderRedirectHtml,
  validateRedirectRules,
  validateRedirectsData,
} from '../src/lib/cms/redirects.ts';

const CONTENT = 'src/content/docs';
const BASE = '/project-documentation';

function seo(partial: Partial<SeoFields> = {}): SeoFields {
  return { ...emptySeoFields(), ...partial };
}

function pageFile(frontmatter: string, body = 'Body text.'): string {
  return joinPage(frontmatter, body);
}

function completeFields(partial: Partial<SeoFields> = {}): SeoFields {
  return seo({
    title: 'Voxel World blocks',
    description:
      'How to define block types, what the Id rules are, and how to use the lookup tables in a voxel world.',
    ogTitle: 'Voxel World blocks',
    ogDescription: 'Define block types and use the lookup tables.',
    ogImage: 'https://docs.example.com/images/og-blocks.png',
    twitterCard: 'summary_large_image',
    twitterTitle: 'Voxel World blocks',
    twitterDescription: 'Define block types and use the lookup tables.',
    twitterImage: 'https://docs.example.com/images/og-blocks.png',
    ...partial,
  });
}

test('readSeo reads title, description and managed Starlight head entries without validation', () => {
  const frontmatter = [
    'title: "Blocks & catalog"',
    'description: Define blocks.',
    'head:',
    '  - tag: link',
    '    attrs:',
    '      rel: canonical',
    '      href: https://docs.example.com/voxelworld/blocks/',
    '  - tag: meta',
    '    attrs:',
    '      property: og:title',
    '      content: OG Blocks',
    '  - tag: meta',
    '    attrs:',
    '      name: OG:Description',
    '      content: OG description',
    '  - tag: meta',
    '    attrs:',
    '      property: og:image',
    '      content: javascript:alert(1)',
    '  - tag: meta',
    '    attrs:',
    '      name: robots',
    '      content: index,follow',
    '  - tag: meta',
    '    attrs:',
    '      name: twitter:card',
    '      content: summary',
    '  - tag: meta',
    '    attrs:',
    '      name: twitter:title',
    '      content: Twitter Blocks',
    '  - tag: meta',
    '    attrs:',
    '      name: twitter:description',
    '      content: Twitter description',
    '  - tag: meta',
    '    attrs:',
    '      name: twitter:image',
    '      content: /images/twitter.png',
    '  - tag: meta',
    '    attrs:',
    '      name: custom',
    '      content: ignored',
    '  - "a raw string head entry"',
    '  - tag: meta',
    '  - null',
  ].join('\n');
  const fields = readSeo(frontmatter);
  assert.deepEqual(fields, {
    title: 'Blocks & catalog',
    description: 'Define blocks.',
    canonicalUrl: 'https://docs.example.com/voxelworld/blocks/',
    ogTitle: 'OG Blocks',
    ogDescription: 'OG description',
    ogImage: 'javascript:alert(1)',
    robots: 'index,follow',
    twitterCard: 'summary',
    twitterTitle: 'Twitter Blocks',
    twitterDescription: 'Twitter description',
    twitterImage: '/images/twitter.png',
  });
});

test('readSeo never throws on malformed YAML, non-mapping frontmatter or odd head values', () => {
  const malformed = 'title: [unterminated\ndescription: x';
  assert.deepEqual(readSeo(malformed), emptySeoFields());
  assert.deepEqual(readSeo('- just\n- a list'), emptySeoFields());
  assert.deepEqual(readSeo('title: Only title\nhead: not-a-list'), seo({ title: 'Only title' }));
  assert.deepEqual(readSeo(''), emptySeoFields());
  assert.deepEqual(readSeo('title: 42\ndescription: true'), seo({ title: '42', description: 'true' }));
  // Later duplicate managed entries win when read.
  const duplicate = [
    'head:',
    '  - tag: meta',
    '    attrs: { property: og:title, content: First }',
    '  - tag: meta',
    '    attrs: { property: og:title, content: Second }',
  ].join('\n');
  assert.equal(readSeo(duplicate).ogTitle, 'Second');
});

test('applySeo writes Starlight head entries, preserves unknown keys/comments/unmanaged entries and normalizes order', () => {
  const frontmatter = [
    '# Page settings keep this comment',
    'title: Old title',
    'description: Old description',
    'template: splash',
    'editUrl: false',
    'sidebar:',
    '  order: 3',
    'head:',
    '  - tag: link',
    '    attrs:',
    '      rel: preload',
    '      href: /fonts/inter.woff2',
    '  - tag: meta',
    '    attrs:',
    '      name: og:title',
    '      content: Stale duplicate',
    '  - tag: meta',
    '    attrs:',
    '      name: theme-color',
    '      content: "#0b0e0c"',
    '  - tag: script',
    '    attrs:',
    '      src: /custom.js',
    '  - "<script>window.custom = true;</script>"',
  ].join('\n');
  const next = seo({
    title: '  Blocks and the catalog  ',
    description: 'How to define block types and use the Id lookup tables.',
    canonicalUrl: 'https://docs.example.com/project-documentation/voxelworld/blocks/',
    ogTitle: 'Blocks and the catalog',
    ogDescription: 'Define block types and use the lookup tables.',
    ogImage: 'https://docs.example.com/images/blocks.png',
    robots: 'index,follow',
    twitterCard: 'summary_large_image',
    twitterTitle: 'Blocks and the catalog',
    twitterDescription: 'Define block types and use the lookup tables.',
    twitterImage: '/images/blocks-twitter.png',
  });
  const result = applySeo(frontmatter, next);
  // Comment, unknown keys and their values survive.
  assert.match(result, /# Page settings keep this comment/);
  assert.match(result, /template: splash/);
  assert.match(result, /editUrl: false/);
  assert.match(result, /sidebar:\n {2}order: 3/);
  // No invented flat SEO keys; Starlight head entries are used instead.
  for (const invented of ['ogTitle:', 'ogDescription:', 'ogImage:', 'canonicalUrl:', 'twitterCard:', 'twitterTitle:', 'twitterDescription:', 'twitterImage:', 'robots:']) {
    assert.ok(!result.includes(invented), 'unexpected flat key ' + invented);
  }
  assert.ok(!result.includes('Stale duplicate'));

  const parts = splitPage(joinPage(result, 'Body.'));
  assert.equal(parts.frontmatter, result);
  const roundTrip = readSeo(result);
  assert.deepEqual(roundTrip, {
    ...next,
    title: 'Blocks and the catalog',
    description: 'How to define block types and use the Id lookup tables.',
  });

  // Unmanaged entries keep their content and relative order, managed entries are appended in fixed order.
  const data = splitPage(joinPage(result, 'x')).frontmatter;
  assert.ok(data.indexOf('rel: preload') < data.indexOf('name: theme-color'));
  assert.ok(data.indexOf('name: theme-color') < data.indexOf('src: /custom.js'));
  assert.ok(data.indexOf('src: /custom.js') < data.indexOf('<script>window.custom = true;</script>'));
  assert.ok(data.indexOf('window.custom = true') < data.indexOf('rel: canonical'));
  assert.ok(data.indexOf('rel: canonical') < data.indexOf('name: robots'));
  assert.ok(data.indexOf('name: robots') < data.indexOf('property: og:title'));
  assert.ok(data.indexOf('property: og:image') < data.indexOf('name: twitter:card'));
  assert.ok(data.indexOf('name: twitter:card') < data.indexOf('name: twitter:image'));

  // Applying the same fields again returns the exact same string (no duplicates, stable order).
  const again = applySeo(result, readSeo(result));
  assert.equal(again, result);
  assert.equal((again.match(/rel: canonical/g) ?? []).length, 1);
  assert.equal((again.match(/property: og:title/g) ?? []).length, 1);

  // Unchanged clean frontmatter (no duplicate managed entries) is returned byte-for-byte.
  const uniqueFrontmatter = [
    '# Keep this comment',
    'title: Stable title',
    'description: Stable description',
    'template: splash',
    'head:',
    '  - tag: link',
    '    attrs:',
    '      rel: preload',
    '      href: /fonts/inter.woff2',
    '  - tag: meta',
    '    attrs: { name: theme-color, content: "#0b0e0c" }',
  ].join('\n');
  assert.equal(applySeo(uniqueFrontmatter, readSeo(uniqueFrontmatter)), uniqueFrontmatter);
});

test('applySeo removes emptied managed entries and description, and creates frontmatter from scratch', () => {
  const existing = applySeo(
    '',
    seo({
      title: 'Start',
      description: 'Remove me later',
      canonicalUrl: '/original/',
      ogTitle: 'OG',
      ogImage: '/images/og.png',
      twitterCard: 'summary',
      twitterImage: '/images/twitter.png',
    })
  );
  assert.match(existing, /^title: Start/);
  assert.match(existing, /description: Remove me later/);
  const cleared = applySeo(existing, seo({ title: 'Start', canonicalUrl: '/original/' }));
  assert.ok(!cleared.includes('description'));
  assert.ok(!cleared.includes('og:title'));
  assert.ok(!cleared.includes('og:image'));
  assert.ok(!cleared.includes('twitter:card'));
  assert.ok(!cleared.includes('twitter:image'));
  assert.match(cleared, /rel: canonical/);
  assert.deepEqual(readSeo(cleared), seo({ title: 'Start', canonicalUrl: '/original/' }));

  // Removing every managed entry removes the empty head list.
  const noHead = applySeo(cleared, seo({ title: 'Start' }));
  assert.equal(noHead, 'title: Start');
});

test('applySeo throws for an empty title, malformed YAML, non-mapping frontmatter and non-list head', () => {
  assert.throws(() => applySeo('title: Ok', seo({ title: '   ' })), /A page needs a title\./);
  assert.throws(() => applySeo('title: [broken', seo({ title: 'Valid' })), /not valid YAML/);
  assert.throws(() => applySeo('- a list', seo({ title: 'Valid' })), /YAML mapping/);
  assert.throws(() => applySeo('title: Ok\nhead: nope', seo({ title: 'Valid', ogTitle: 'OG' })), /list of Starlight head entries/);
  // Empty head (`head:`) is treated as absent.
  const fromNullHead = applySeo('title: Old\nhead:\n', seo({ title: 'New', ogTitle: 'OG' }));
  assert.equal(readSeo(fromNullHead).ogTitle, 'OG');
  assert.equal(readSeo(fromNullHead).title, 'New');
});

test('checkSeoUrl and applySeo reject unsafe URLs and accept http(s) and relative site paths', () => {
  const allowed = [
    'https://docs.example.com/image.png',
    'http://localhost:4321/image.png',
    '/images/og.png',
    'images/og.png',
    './images/og.png',
    '../images/og.png',
    'https://docs.example.com/a/b?x=1#frag',
  ];
  for (const url of allowed) {
    assert.equal(checkSeoUrl(url, 'image').ok, true, url);
    assert.equal(checkSeoUrl(url, 'canonical').ok, true, url);
  }
  const blocked = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:image/png;base64,AAAA',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'mailto:docs@example.com',
    'file:///etc/passwd',
    '//evil.example/image.png',
    '/\\evil.example/image.png',
    '\\\\evil.example\\share',
    'images\\og.png',
    'https://docs.example.com/a b.png',
    'https://',
    'https:no-slashes.example',
    'java\tscript:alert(1)',
    '#fragment-only',
    '?query-only',
    '1abc:weird',
  ];
  for (const url of blocked) {
    const check = checkSeoUrl(url, 'image');
    assert.equal(check.ok, false, url);
    assert.equal(check.url, null, url);
  }
  assert.deepEqual(checkSeoUrl('   ', 'image'), { ok: true, url: '', reason: '' });

  const base = seo({ title: 'Safe title', description: 'Description' });
  for (const [field, bad, pattern] of [
    ['canonicalUrl', 'javascript:alert(1)', /Canonical URL/],
    ['canonicalUrl', 'data:text/html,hi', /Canonical URL/],
    ['canonicalUrl', '//evil.example/path', /Canonical URL/],
    ['canonicalUrl', '/\\evil.example/path', /Canonical URL/],
    ['canonicalUrl', 'mailto:docs@example.com', /Canonical URL/],
    ['ogImage', 'javascript:alert(1)', /Open Graph image URL/],
    ['ogImage', 'data:image/png;base64,AAAA', /Open Graph image URL/],
    ['ogImage', '//cdn.example/x.png', /Open Graph image URL/],
    ['ogImage', 'images\\og.png', /Open Graph image URL/],
    ['twitterImage', 'javascript:alert(1)', /Twitter image URL/],
    ['twitterImage', '//cdn.example/x.png', /Twitter image URL/],
  ] as const) {
    assert.throws(() => applySeo('title: Ok\ndescription: Keep', { ...base, [field]: bad }), pattern, field + ' ' + bad);
  }
  // Failed validation does not mutate the input.
  assert.throws(() => applySeo('title: Ok', seo({ title: 'Changed', canonicalUrl: 'javascript:alert(1)' })), /not allowed/);
});

test('validateSeoFields separates errors, warnings and generic recommendations', () => {
  const empty = validateSeoFields(emptySeoFields());
  const byCode = (issues: ReturnType<typeof validateSeoFields>) => new Map(issues.map((issue) => [issue.code, issue]));
  const emptyCodes = byCode(empty);
  assert.equal(emptyCodes.get('missing-title')?.severity, 'error');
  assert.equal(emptyCodes.get('missing-description')?.severity, 'warning');
  assert.equal(emptyCodes.get('missing-og-title')?.severity, 'warning');
  assert.equal(emptyCodes.get('missing-og-description')?.severity, 'warning');
  assert.equal(emptyCodes.get('missing-og-image')?.severity, 'warning');
  assert.equal(emptyCodes.get('missing-twitter-card')?.severity, 'warning');
  // No fabricated canonical warning when there is no expected URL and no canonical set.
  assert.equal(emptyCodes.has('canonical-mismatch'), false);

  const unsafe = validateSeoFields(
    seo({
      title: 'Unsafe',
      description: 'A description that is long enough to avoid the short-description recommendation.',
      canonicalUrl: 'javascript:alert(1)',
      ogImage: 'data:image/png;base64,AAAA',
      twitterImage: '//evil.example/x.png',
      robots: 'noindex, nofollow',
    })
  );
  const unsafeCodes = byCode(unsafe);
  assert.equal(unsafeCodes.get('invalid-canonical-url')?.severity, 'error');
  assert.equal(unsafeCodes.get('invalid-og-image-url')?.severity, 'error');
  assert.equal(unsafeCodes.get('invalid-twitter-image-url')?.severity, 'error');
  assert.equal(unsafeCodes.get('noindex')?.severity, 'warning');
  assert.equal(unsafeCodes.get('noindex')?.code, 'noindex');

  const recommendations = validateSeoFields(
    completeFields({
      title: 'T'.repeat(61),
      description: 'Too short.',
      ogImage: '/images/og.png',
      twitterImage: './images/og.png',
    })
  );
  const recCodes = byCode(recommendations);
  assert.equal(recCodes.get('title-length')?.severity, 'recommendation');
  assert.equal(recCodes.get('description-length')?.severity, 'recommendation');
  assert.equal(recCodes.get('relative-og-image')?.severity, 'recommendation');
  assert.equal(recCodes.get('relative-twitter-image')?.severity, 'recommendation');
  assert.match(recCodes.get('title-length')?.message ?? '', /not a ranking rule/);
  assert.match(recCodes.get('description-length')?.message ?? '', /not a ranking rule/);
  assert.equal(recommendations.filter((issue) => issue.severity === 'error').length, 0);

  const longDescription = validateSeoFields(completeFields({ description: 'D'.repeat(161) }));
  assert.equal(byCode(longDescription).get('description-length')?.severity, 'recommendation');

  // A fully configured page with absolute images and mid-range lengths has no issues at all.
  assert.deepEqual(validateSeoFields(completeFields()), []);

  // Canonical mismatch and match against the expected live URL.
  const mismatch = validateSeoFields(
    completeFields({ canonicalUrl: 'https://docs.example.com/project-documentation/other/' }),
    { path: 'src/content/docs/voxelworld/blocks.mdx', expectedUrl: '/project-documentation/voxelworld/blocks/' }
  );
  const mismatchIssue = mismatch.find((issue) => issue.code === 'canonical-mismatch');
  assert.equal(mismatchIssue?.severity, 'warning');
  assert.equal(mismatchIssue?.path, 'src/content/docs/voxelworld/blocks.mdx');
  assert.match(mismatchIssue?.message ?? '', /live URL/);

  // Absolute canonical pointing at the same path as the root-relative expected URL matches.
  const matched = validateSeoFields(
    completeFields({ canonicalUrl: 'https://docs.example.com/project-documentation/voxelworld/blocks/' }),
    { expectedUrl: '/project-documentation/voxelworld/blocks/' }
  );
  assert.equal(matched.some((issue) => issue.code === 'canonical-mismatch'), false);
  // Both absolute: scheme/host differences are mismatches; trailing slash differences are not.
  assert.equal(canonicalMatchesExpected('https://a.example/foo/', 'https://a.example/foo'), true);
  assert.equal(canonicalMatchesExpected('http://a.example/foo/', 'https://a.example/foo/'), false);
  assert.equal(canonicalMatchesExpected('https://a.example/foo/', 'https://b.example/foo/'), false);
});

test('inspectRepositorySeo parses pages, reports duplicates, invalid frontmatter and missing local images, and counts issues', () => {
  const cleanBody = 'Clean page body.';
  const clean = pageFile(
    [
      'title: Unique overview',
      'description: A unique description that is comfortably between fifty and one hundred sixty characters long for tests.',
      'head:',
      '  - tag: meta',
      '    attrs: { property: og:title, content: Unique overview }',
      '  - tag: meta',
      '    attrs: { property: og:description, content: Social description. }',
      '  - tag: meta',
      '    attrs: { property: og:image, content: https://docs.example.com/images/og.png }',
      '  - tag: meta',
      '    attrs: { name: twitter:card, content: summary }',
    ].join('\n'),
    cleanBody
  );
  assert.ok(clean.startsWith('---\n'));

  const pages = [
    { path: CONTENT + '/voxelworld/index.mdx', text: clean },
    {
      path: CONTENT + '/voxelworld/blocks.mdx',
      text: pageFile(
        [
          'title: "  unique   OVERVIEW "',
          'description: A unique description that is comfortably between fifty and one hundred sixty characters long for tests.',
          'head:',
          '  - tag: link',
          '    attrs: { rel: canonical, href: /project-documentation/voxelworld/blocks/ }',
          '  - tag: meta',
          '    attrs: { property: og:title, content: Blocks }',
          '  - tag: meta',
          '    attrs: { property: og:description, content: Social description. }',
          '  - tag: meta',
          '    attrs: { property: og:image, content: /images/missing.png }',
          '  - tag: meta',
          '    attrs: { name: twitter:card, content: summary }',
        ].join('\n')
      ),
    },
    {
      path: CONTENT + '/voxelworld/broken.mdx',
      text: '---\ntitle: [unterminated\ndescription: nope\n---\nBody.',
    },
    {
      path: CONTENT + '/voxelworld/other.mdx',
      text: pageFile(
        [
          'title: Unique other page',
          'description: Another distinct description that is comfortably between fifty and one hundred sixty characters long for tests.',
          'head:',
          '  - tag: link',
          '    attrs: { rel: canonical, href: https://docs.example.com/project-documentation/wrong/ }',
          '  - tag: meta',
          '    attrs: { property: og:title, content: Other }',
          '  - tag: meta',
          '    attrs: { property: og:description, content: Social description. }',
          '  - tag: meta',
          '    attrs: { property: og:image, content: /images/og.png }',
          '  - tag: meta',
          '    attrs: { name: twitter:card, content: summary }',
          '  - tag: meta',
          '    attrs: { name: twitter:image, content: https://docs.example.com/images/remote.png }',
        ].join('\n')
      ),
    },
  ];

  const result = inspectRepositorySeo(pages, {
    contentRoot: CONTENT,
    siteBase: BASE,
    pingImagePaths: ['public/images/og.png'],
  });
  assert.equal(result.pages.length, 4);
  assert.equal(result.summary.pages, 4);

  // First page: only the repository-level duplicate warnings (it shares title/description with blocks.mdx).
  assert.deepEqual(
    result.pages[0].issues.map((issue) => [issue.code, issue.severity]),
    [
      ['duplicate-title', 'warning'],
      ['duplicate-description', 'warning'],
    ]
  );
  assert.equal(result.pages[0].fields.title, 'Unique overview');

  // Blocks page: duplicate title + duplicate description + missing local social image, no canonical mismatch.
  const blocksIssues = result.pages[1].issues;
  assert.equal(blocksIssues.some((issue) => issue.code === 'canonical-mismatch'), false);
  const dupTitle = blocksIssues.find((issue) => issue.code === 'duplicate-title');
  assert.equal(dupTitle?.severity, 'warning');
  assert.match(dupTitle?.message ?? '', /voxelworld\/index\.mdx/);
  const dupDesc = blocksIssues.find((issue) => issue.code === 'duplicate-description');
  assert.equal(dupDesc?.severity, 'warning');
  const missingImage = blocksIssues.find((issue) => issue.code === 'missing-social-image');
  assert.equal(missingImage?.severity, 'warning');
  assert.match(missingImage?.message ?? '', /missing\.png/);
  // Both members of each duplicate group are flagged.
  assert.ok(result.pages[0].issues.some((issue) => issue.code === 'duplicate-title'));
  assert.ok(result.pages[0].issues.some((issue) => issue.code === 'duplicate-description'));

  // Broken page: invalid-frontmatter error only, no crash and no cascading missing-title error.
  assert.equal(result.pages[2].issues.length, 1);
  assert.equal(result.pages[2].issues[0].code, 'invalid-frontmatter');
  assert.equal(result.pages[2].issues[0].severity, 'error');
  assert.deepEqual(result.pages[2].fields, emptySeoFields());

  // Other page: canonical mismatch warning; the remote twitter image is not checked while the
  // existing local og:image (public/images/og.png) is accepted.
  const otherIssues = result.pages[3].issues;
  const mismatch = otherIssues.find((issue) => issue.code === 'canonical-mismatch');
  assert.equal(mismatch?.severity, 'warning');
  assert.match(mismatch?.message ?? '', /project-documentation\/voxelworld\/other\//);
  assert.equal(otherIssues.some((issue) => issue.code === 'missing-social-image'), false);
  assert.equal(result.pages[3].fields.ogImage, '/images/og.png');
  assert.equal(result.pages[3].fields.twitterImage, 'https://docs.example.com/images/remote.png');

  // Repository-level issues are the duplicates and missing social image, each also on its page.
  const repoCodes = result.issues.map((issue) => issue.code).sort();
  assert.deepEqual(repoCodes, [
    'duplicate-description',
    'duplicate-description',
    'duplicate-title',
    'duplicate-title',
    'missing-social-image',
  ]);
  for (const issue of result.issues) assert.ok(issue.path);

  // Summary counts match all per-page issues.
  const allIssues = result.pages.flatMap((page) => page.issues);
  assert.equal(result.summary.errors, allIssues.filter((issue) => issue.severity === 'error').length);
  assert.equal(result.summary.warnings, allIssues.filter((issue) => issue.severity === 'warning').length);
  assert.equal(result.summary.recommendations, allIssues.filter((issue) => issue.severity === 'recommendation').length);
  assert.equal(result.summary.errors, 1);

  // Without pingImagePaths the local social image cannot be judged and no warning is emitted.
  const withoutPing = inspectRepositorySeo([pages[1]], { contentRoot: CONTENT, siteBase: BASE });
  assert.equal(withoutPing.pages[0].issues.some((issue) => issue.code === 'missing-social-image'), false);
});

test('inspectRepositorySeo reports errors for missing titles and unsafe URLs on otherwise valid YAML', () => {
  const result = inspectRepositorySeo(
    [
      {
        path: CONTENT + '/voxelworld/bad.mdx',
        text: pageFile(
          [
            'title: ""',
            'head:',
            '  - tag: link',
            '    attrs: { rel: canonical, href: "javascript:alert(1)" }',
            '  - tag: meta',
            '    attrs: { property: og:image, content: "//evil.example/x.png" }',
          ].join('\n')
        ),
      },
    ],
    { contentRoot: CONTENT, siteBase: BASE }
  );
  const codes = result.pages[0].issues.map((issue) => [issue.code, issue.severity]);
  assert.ok(codes.some(([code, severity]) => code === 'missing-title' && severity === 'error'));
  assert.ok(codes.some(([code, severity]) => code === 'invalid-canonical-url' && severity === 'error'));
  assert.ok(codes.some(([code, severity]) => code === 'invalid-og-image-url' && severity === 'error'));
  assert.equal(result.pages[0].issues.some((issue) => issue.code === 'invalid-frontmatter'), false);
  assert.equal(result.summary.errors, 3);
});

/* ============================================================ redirects.ts */

function rule(partial: Partial<RedirectRule> & { id: string; source: string; destination: string }): RedirectRule {
  return { status: 301, enabled: true, ...partial };
}

test('validateRedirectsData accepts valid envelopes and rejects corrupt shapes with clear errors', () => {
  assert.deepEqual(REDIRECTS_FALLBACK, { version: 1, redirects: [] });
  const valid = validateRedirectsData({
    version: 1,
    redirects: [
      {
        id: ' r1 ',
        source: ' /old/ ',
        destination: ' /new/ ',
        status: 302,
        enabled: true,
        note: 'Moved page',
        createdAt: '2026-12-01T00:00:00Z',
        extra: 'ignored',
      },
      { id: 'r2', source: '/gone', destination: 'https://example.com/x', status: 308, enabled: false },
    ],
  });
  assert.deepEqual(valid, {
    version: 1,
    redirects: [
      { id: 'r1', source: '/old/', destination: '/new/', status: 302, enabled: true, note: 'Moved page', createdAt: '2026-12-01T00:00:00Z' },
      { id: 'r2', source: '/gone', destination: 'https://example.com/x', status: 308, enabled: false },
    ],
  });

  const bad: Array<[unknown, RegExp]> = [
    [null, /JSON object/],
    [[], /JSON object/],
    [{ version: 2, redirects: [] }, /unsupported version/],
    [{ version: 1 }, /redirects list/],
    [{ version: 1, redirects: 'nope' }, /redirects list/],
    [{ version: 1, redirects: [null] }, /Redirect 1 must be an object/],
    [{ version: 1, redirects: [{ id: ' ', source: '/a', destination: '/b', status: 301, enabled: true }] }, /non-empty id/],
    [
      {
        version: 1,
        redirects: [
          { id: 'same', source: '/a', destination: '/b', status: 301, enabled: true },
          { id: 'same', source: '/c', destination: '/d', status: 301, enabled: true },
        ],
      },
      /Duplicate redirect id/,
    ],
    [{ version: 1, redirects: [{ id: 'a', source: '', destination: '/b', status: 301, enabled: true }] }, /source path/],
    [{ version: 1, redirects: [{ id: 'a', source: '/a', destination: ' ', status: 301, enabled: true }] }, /destination URL or path/],
    [{ version: 1, redirects: [{ id: 'a', source: '/a', destination: '/b', status: 303, enabled: true }] }, /unsupported status/],
    [{ version: 1, redirects: [{ id: 'a', source: '/a', destination: '/b', status: 301, enabled: 'yes' }] }, /enabled/],
    [{ version: 1, redirects: [{ id: 'a', source: '/a', destination: '/b', status: 301, enabled: true, note: 5 }] }, /invalid note/],
  ];
  for (const [input, pattern] of bad) {
    assert.throws(() => validateRedirectsData(input), pattern, JSON.stringify(input));
  }
  // Structural validation does not reject unsafe URLs; rule validation reports those so the file can be repaired.
  const loaded = validateRedirectsData({
    version: 1,
    redirects: [{ id: 'bad', source: '/old', destination: 'javascript:alert(1)', status: 301, enabled: true }],
  });
  assert.equal(loaded.redirects[0].destination, 'javascript:alert(1)');
});

test('normalizeRedirectSource normalizes safe site paths and rejects unsafe, dot, query, root and reserved sources', () => {
  assert.deepEqual(normalizeRedirectSource('/old-page/'), { ok: true, value: '/old-page' });
  assert.deepEqual(normalizeRedirectSource('  /old-page//nested/  '), { ok: true, value: '/old-page/nested' });
  assert.deepEqual(normalizeRedirectSource('/a/b/c/'), { ok: true, value: '/a/b/c' });
  assert.deepEqual(normalizeRedirectSource('/%6Fld%2Dpage/'), { ok: true, value: '/old-page' });
  assert.deepEqual(normalizeRedirectSource('/Old/Page'), { ok: true, value: '/Old/Page' });
  assert.deepEqual(normalizeRedirectSource('/old.html'), { ok: true, value: '/old.html' });
  assert.deepEqual(
    normalizeRedirectSource('/project-documentation/voxelworld/blocks/', '/project-documentation'),
    { ok: true, value: '/voxelworld/blocks' }
  );
  // A full site-base URL still contributes its base path when stripping sources.
  assert.deepEqual(
    normalizeRedirectSource('/project-documentation/old/', 'https://example.com/project-documentation/'),
    { ok: true, value: '/old' }
  );

  const cases: Array<[string, RegExp, string?]> = [
    ['', /Enter a redirect source path/],
    ['old-page', /must start with \//],
    ['//evil.example/x', /protocol-relative|cannot contain empty path segments|must start/],
    ['/\\evil.example/x', /backslashes/],
    ['/old page', /spaces or control characters/],
    ['/old\tpage', /spaces or control characters/],
    ['/old?x=1', /query string or #fragment/],
    ['/old#frag', /query string or #fragment/],
    ['/', /site root cannot be a redirect source/],
    ['/project-documentation/', /site root cannot be a redirect source/],
    ['/project-documentation', /site root cannot be a redirect source/],
    ['/old/../secret', /cannot contain \. or \.\./],
    ['/old/./page', /cannot contain \. or \.\./],
    ['/old/%2e%2e/secret', /cannot contain \. or \.\./],
    ['/old/%2E/page', /cannot contain \. or \.\./],
    ['/old%2Fpage', /letters, numbers, dots/],
    ['/%zz', /invalid percent-encoding/],
    ['/old%20page', /letters, numbers, dots/],
  ];
  // Tildes are allowed in safe path segments.
  assert.deepEqual(normalizeRedirectSource('/old~page'), { ok: true, value: '/old~page' });
  for (const [input, pattern] of cases) {
    const result = normalizeRedirectSource(input, input.includes('project-documentation') ? BASE : '');
    assert.equal(result.ok, false, 'expected rejection: ' + input);
    assert.match(result.ok ? '' : result.error, pattern, input);
  }
  // Note: '/project-documentation' is stripped to the root only when the base is supplied; without a base it is an ordinary path.
  assert.deepEqual(normalizeRedirectSource('/project-documentation'), { ok: true, value: '/project-documentation' });

  for (const reserved of ['/admin', '/admin/users', '/api', '/api/v2', '/_astro/x.js', '/_image', '/pagefind/x', '/assets/x', '/images/x', '/mark/x', '/404', '/ADMIN/x']) {
    const result = normalizeRedirectSource(reserved);
    assert.equal(result.ok, false, reserved);
    assert.equal(result.ok ? '' : result.code, 'reserved-source', reserved);
    assert.match(result.ok ? '' : result.error, /reserved site route/, reserved);
  }

  // Normalization is idempotent.
  const first = normalizeRedirectSource('/old//nested/');
  assert.ok(first.ok);
  assert.deepEqual(normalizeRedirectSource(first.value), first);
});

test('normalizeRedirectDestination allows http(s) URLs and absolute site paths, rejecting unsafe schemes and malformed suffixes', () => {
  const external = 'https://example.com/new/?a=1&b=2#part';
  assert.deepEqual(normalizeRedirectDestination(external), { ok: true, value: external });
  assert.deepEqual(normalizeRedirectDestination('http://example.com/x'), { ok: true, value: 'http://example.com/x' });
  assert.deepEqual(normalizeRedirectDestination('/new-page/'), { ok: true, value: '/new-page' });
  assert.deepEqual(normalizeRedirectDestination('/'), { ok: true, value: '/' });
  assert.deepEqual(normalizeRedirectDestination('/?tab=one'), { ok: true, value: '/?tab=one' });
  assert.deepEqual(normalizeRedirectDestination('/new-page/?tab=one&x=1#part'), {
    ok: true,
    value: '/new-page?tab=one&x=1#part',
  });
  assert.deepEqual(normalizeRedirectDestination('/new-page/#part'), { ok: true, value: '/new-page#part' });
  assert.deepEqual(normalizeRedirectDestination('/project-documentation/new-page/', '/project-documentation'), {
    ok: true,
    value: '/new-page',
  });
  assert.deepEqual(normalizeRedirectDestination('/project-documentation/', '/project-documentation'), { ok: true, value: '/' });

  const rejected: Array<[string, RegExp]> = [
    ['', /Enter a redirect destination/],
    ['   ', /Enter a redirect destination/],
    ['new-page', /must start with \/ or be an http\(s\) URL/],
    ['./new-page', /must start with \/ or be an http\(s\) URL/],
    ['../new-page', /must start with \/ or be an http\(s\) URL/],
    ['javascript:alert(1)', /javascript: is not allowed/],
    ['JaVaScRiPt:alert(1)', /javascript: is not allowed/],
    ['data:text/html,<script>alert(1)</script>', /data: is not allowed/],
    ['vbscript:msgbox(1)', /vbscript: is not allowed/],
    ['mailto:docs@example.com', /mailto: is not allowed/],
    ['ftp://example.com/x', /ftp: is not allowed/],
    ['http:example.com', /complete http:\/\/ or https:\/\/ destination/],
    ['https://', /valid http:\/\/ or https:\/\/ destination|complete/],
    ['//evil.example/path', /Protocol-relative/],
    ['/\\evil.example/path', /backslashes/],
    ['\\\\evil.example\\share', /backslashes/],
    ['/new\\page', /backslashes/],
    ['/new page', /spaces or control characters/],
    ['/new\u0000page', /spaces or control characters/],
    ['https://example.com/a b', /spaces or control characters/],
    ['/old/../new', /cannot contain \. or \.\./],
    ['/new?bad="quote"', /URL-safe characters/],
    ['/new?bad=<script>', /URL-safe characters/],
    ['/new?bad=%3Cscript%3E', /URL-safe characters/],
    ['/new?bad=%22%3E', /URL-safe characters/],
    ['/new?bad=%20', /URL-safe characters/],
    ['/new?bad=%zz', /invalid percent-encoding/],
    ['/new%zz', /invalid percent-encoding/],
  ];
  for (const [input, pattern] of rejected) {
    const result = normalizeRedirectDestination(input);
    assert.equal(result.ok, false, 'expected rejection: ' + input);
    assert.match(result.ok ? '' : result.error, pattern, input);
  }
  // Destinations may point at reserved routes (redirecting old links to /admin or /api is allowed).
  assert.deepEqual(normalizeRedirectDestination('/admin'), { ok: true, value: '/admin' });
  assert.deepEqual(normalizeRedirectDestination('/ADMIN/'), { ok: true, value: '/ADMIN' });

  const first = normalizeRedirectDestination('/new-page//nested/?tab=1');
  assert.ok(first.ok);
  assert.deepEqual(normalizeRedirectDestination(first.value), first);
});

test('validateRedirectRules detects duplicates, collisions, self-redirects, chains, loops and reserved prefixes', () => {
  // Clean enabled and disabled rules normalize; disabled rules are kept in `normalized`.
  const clean = validateRedirectRules(
    [
      rule({ id: ' a ', source: '/old/', destination: '/new/', note: 'keep note', createdAt: '2026-12-01' }),
      rule({ id: 'b', source: '/off/', destination: 'https://example.com/x', enabled: false }),
    ],
    { siteBase: '/project-documentation' }
  );
  assert.deepEqual(clean.errors, []);
  assert.deepEqual(clean.warnings, []);
  assert.deepEqual(clean.normalized, [
    rule({ id: 'a', source: '/old', destination: '/new', note: 'keep note', createdAt: '2026-12-01' }),
    rule({ id: 'b', source: '/off', destination: 'https://example.com/x', enabled: false }),
  ]);

  // Duplicate ids, invalid ids, invalid status.
  const ids = validateRedirectRules([
    rule({ id: 'x', source: '/a', destination: '/b' }),
    rule({ id: 'x', source: '/c', destination: '/d' }),
    rule({ id: '  ', source: '/e', destination: '/f' }),
    rule({ id: 'bad-status', source: '/g', destination: '/h', status: 303 as unknown as RedirectRule['status'] }),
  ]);
  assert.deepEqual(ids.errors.map((error) => [error.index, error.code, error.field]), [
    [1, 'duplicate-id', 'id'],
    [2, 'invalid-id', 'id'],
    [3, 'invalid-status', 'status'],
  ]);
  assert.equal(ids.normalized.length, 1);

  // Invalid source/destination, reserved prefix, self-redirect.
  const invalid = validateRedirectRules(
    [
      rule({ id: 'bad-src', source: 'no-slash', destination: '/new' }),
      rule({ id: 'bad-dest', source: '/old', destination: 'javascript:alert(1)' }),
      rule({ id: 'reserved', source: '/internal/secret', destination: '/new' }),
      rule({ id: 'self', source: '/here/', destination: '/here/#part' }),
    ],
    { reservedPrefixes: ['/internal', 'api/v9'] }
  );
  assert.deepEqual(invalid.errors.map((error) => [error.index, error.code, error.redirectId, error.field]), [
    [0, 'invalid-source', 'bad-src', 'source'],
    [1, 'invalid-destination', 'bad-dest', 'destination'],
    [2, 'reserved-source', 'reserved', 'source'],
    [3, 'self-redirect', 'self', 'destination'],
  ]);
  assert.deepEqual(invalid.normalized, []);
  // Reserved prefixes are normalized (leading slash added when omitted).
  const reservedV9 = validateRedirectRules([rule({ id: 'v9', source: '/api/v9/x', destination: '/new' })], {
    reservedPrefixes: ['api/v9/'],
  });
  assert.equal(reservedV9.errors[0]?.code, 'reserved-source');

  // Duplicate sources (normalized) flag the later rule.
  const duplicates = validateRedirectRules([
    rule({ id: 'first', source: '/same/', destination: '/one' }),
    rule({ id: 'second', source: '/same', destination: '/two' }),
  ]);
  assert.deepEqual(duplicates.errors.map((error) => [error.code, error.redirectId]), [['duplicate-source', 'second']]);
  assert.deepEqual(duplicates.normalized.map((item) => item.id), ['first']);

  // Collisions with existing page routes: trailing/leading slashes ignored, site base stripped, nested routes allowed.
  const collisions = validateRedirectRules(
    [
      rule({ id: 'c1', source: '/voxelworld/blocks/', destination: '/new' }),
      rule({ id: 'c2', source: '/other-page', destination: '/new' }),
      rule({ id: 'nested', source: '/voxelworld/blocks/child', destination: '/new' }),
      rule({ id: 'base', source: '/project-documentation/guides/', destination: '/new' }),
    ],
    {
      siteBase: '/project-documentation',
      existingRoutes: ['/voxelworld/blocks/', '/project-documentation/other-page', '/project-documentation/guides/'],
    }
  );
  assert.deepEqual(collisions.errors.map((error) => [error.code, error.redirectId]), [
    ['source-conflict', 'c1'],
    ['source-conflict', 'c2'],
    ['source-conflict', 'base'],
  ]);
  assert.match(collisions.errors[0].message, /existing page route "\/voxelworld\/blocks\/"/);
  assert.deepEqual(collisions.normalized.map((item) => item.id), ['nested']);
  // Existing routes without a site base also match after stripping the base from the route.
  const absoluteRoutes = validateRedirectRules([rule({ id: 'abs', source: '/foo', destination: '/bar' })], {
    existingRoutes: ['https://example.com/foo/'],
  });
  assert.equal(absoluteRoutes.errors[0]?.code, 'source-conflict');

  // Non-looping chain: warning on the rule that points at another enabled redirect.
  const chain = validateRedirectRules([
    rule({ id: 'a', source: '/a', destination: '/b' }),
    rule({ id: 'b', source: '/b', destination: '/c' }),
    rule({ id: 'c', source: '/c', destination: 'https://example.com/final' }),
  ]);
  assert.deepEqual(chain.errors, []);
  assert.deepEqual(chain.warnings.map((warning) => [warning.code, warning.redirectId, warning.field, warning.index]), [
    ['redirect-chain', 'a', 'destination', 0],
    ['redirect-chain', 'b', 'destination', 1],
  ]);
  assert.match(chain.warnings[0].message, /"\/a" chains through "\/b"/);
  assert.equal(chain.normalized.length, 3);

  // Two-rule loop: both excluded with redirect-loop errors.
  const loop = validateRedirectRules([
    rule({ id: 'x', source: '/x', destination: '/y' }),
    rule({ id: 'y', source: '/y', destination: '/x' }),
    rule({ id: 'ok', source: '/ok', destination: '/elsewhere' }),
  ]);
  assert.deepEqual(loop.errors.map((error) => [error.code, error.redirectId, error.field]), [
    ['redirect-loop', 'x', 'destination'],
    ['redirect-loop', 'y', 'destination'],
  ]);
  assert.deepEqual(loop.warnings, []);
  assert.deepEqual(loop.normalized.map((item) => item.id), ['ok']);
  assert.match(loop.errors[0].message, /Redirect loop detected: \/x → \/y → \/x\./);
  assert.match(loop.errors[1].message, /Redirect loop detected: \/y → \/x → \/y\./);

  // Tail leading into a loop is also reported; the cycle chain is shown from each rule.
  const tail = validateRedirectRules([
    rule({ id: 'tail', source: '/tail', destination: '/b' }),
    rule({ id: 'b', source: '/b', destination: '/c' }),
    rule({ id: 'c', source: '/c', destination: '/b' }),
  ]);
  assert.deepEqual(tail.errors.map((error) => [error.code, error.redirectId]), [
    ['redirect-loop', 'tail'],
    ['redirect-loop', 'b'],
    ['redirect-loop', 'c'],
  ]);
  assert.match(tail.errors[0].message, /\/tail → \/b → \/c → \/b/);
  assert.match(tail.errors[1].message, /\/b → \/c → \/b/);
  assert.match(tail.errors[2].message, /\/c → \/b → \/c/);
  assert.deepEqual(tail.normalized, []);

  // Disabled rules do not participate in loops or chains.
  const disabledBreak = validateRedirectRules([
    rule({ id: 'a', source: '/a', destination: '/b' }),
    rule({ id: 'b', source: '/b', destination: '/a', enabled: false }),
  ]);
  assert.deepEqual(disabledBreak.errors, []);
  assert.deepEqual(disabledBreak.warnings, []);
  assert.equal(disabledBreak.normalized.length, 2);

  // Rules with errors are excluded from normalized, valid ones kept.
  const mixed = validateRedirectRules([
    rule({ id: 'good', source: '/good/', destination: '/new/' }),
    rule({ id: 'bad', source: '/bad', destination: 'data:text/html,hi' }),
  ]);
  assert.deepEqual(mixed.normalized, [rule({ id: 'good', source: '/good', destination: '/new' })]);
});

test('redirectOutputPath maps normalized sources to dist-relative index.html files', () => {
  assert.equal(redirectOutputPath('/old'), 'old/index.html');
  assert.equal(redirectOutputPath('/old/'), 'old/index.html');
  assert.equal(redirectOutputPath('/voxelworld/old/nested/'), 'voxelworld/old/nested/index.html');
  assert.equal(redirectOutputPath('/legacy.html'), 'legacy.html/index.html');
  assert.throws(() => redirectOutputPath('/'), /site root/);
  assert.throws(() => redirectOutputPath('/admin'), /reserved/);
  assert.throws(() => redirectOutputPath('not-a-path'), /must start with/);
});

test('redirectChain follows enabled internal rules and stops at external destinations, disabled rules and cycles', () => {
  const rules = [
    rule({ id: 'a', source: '/a/', destination: '/b/' }),
    rule({ id: 'b', source: '/b', destination: 'https://example.com/final' }),
    rule({ id: 'off', source: '/off', destination: '/a', enabled: false }),
    rule({ id: 'x', source: '/x', destination: '/y?tab=1#top' }),
    rule({ id: 'y', source: '/y', destination: '/x' }),
  ];
  assert.deepEqual(redirectChain(rules, '/a/'), [
    { id: 'a', source: '/a', destination: '/b', enabled: true },
    { id: 'b', source: '/b', destination: 'https://example.com/final', enabled: true },
  ]);
  assert.deepEqual(redirectChain(rules, '/off'), []);
  assert.deepEqual(redirectChain(rules, '/off', { includeDisabled: true }), [
    { id: 'off', source: '/off', destination: '/a', enabled: false },
    { id: 'a', source: '/a', destination: '/b', enabled: true },
    { id: 'b', source: '/b', destination: 'https://example.com/final', enabled: true },
  ]);
  // Cycles stop before repeating a source.
  assert.deepEqual(redirectChain(rules, '/x'), [
    { id: 'x', source: '/x', destination: '/y?tab=1#top', enabled: true },
    { id: 'y', source: '/y', destination: '/x', enabled: true },
  ]);
  assert.deepEqual(redirectChain(rules, '/missing'), []);
  assert.deepEqual(redirectChain(rules, 'bad source'), []);
  // Site base is stripped from the starting source and rules.
  assert.equal(redirectChain([rule({ id: 's', source: '/project-documentation/old/', destination: '/project-documentation/new/' })], '/project-documentation/old/', { siteBase: '/project-documentation' })[0].destination, '/new');
});

test('renderRedirectHtml produces a noindex static redirect page with escaped attributes, script and fallback link', () => {
  const external = renderRedirectHtml(rule({ id: 'e', source: '/old', destination: 'https://example.com/new/?a=1&b=2' }));
  assert.match(external, /^<!doctype html>/);
  assert.match(external, /not an HTTP 301\/302 redirect/);
  assert.match(external, /<meta name="robots" content="noindex">/);
  assert.match(external, /<link rel="canonical" href="https:\/\/example\.com\/new\/\?a=1&amp;b=2">/);
  assert.match(external, /<meta http-equiv="refresh" content="0; url=https:\/\/example\.com\/new\/\?a=1&amp;b=2">/);
  assert.match(external, /<script>location\.replace\("https:\/\/example\.com\/new\/\?a=1\\u0026b=2"\);<\/script>/);
  assert.match(external, /<a href="https:\/\/example\.com\/new\/\?a=1&amp;b=2">https:\/\/example\.com\/new\/\?a=1&amp;b=2<\/a>/);
  assert.ok(external.endsWith('</html>\n'));

  // Internal destinations get the site base (and hrefBase when supplied) prepended.
  const withBase = renderRedirectHtml(rule({ id: 'i', source: '/project-documentation/old/', destination: '/project-documentation/new/#part' }), {
    siteBase: BASE,
    hrefBase: 'https://itsselinasoon.github.io/project-documentation/',
  });
  assert.match(withBase, /<link rel="canonical" href="https:\/\/itsselinasoon\.github\.io\/project-documentation\/new#part">/);
  assert.match(withBase, /location\.replace\("https:\/\/itsselinasoon\.github\.io\/project-documentation\/new#part"\)/);
  const baseOnly = renderRedirectHtml(rule({ id: 'j', source: '/old', destination: '/new' }), { siteBase: BASE });
  assert.match(baseOnly, /href="\/project-documentation\/new"/);
  const rootDest = renderRedirectHtml(rule({ id: 'r', source: '/old', destination: '/' }), { siteBase: BASE });
  assert.match(rootDest, /href="\/project-documentation\/"/);
  assert.throws(() => renderRedirectHtml(rule({ id: 'x', source: '/old', destination: '/new' }), { hrefBase: 'javascript:alert(1)' }), /hrefBase/);

  // Unsafe destinations are rejected rather than rendered.
  assert.throws(() => renderRedirectHtml(rule({ id: 'bad', source: '/old', destination: 'javascript:alert(1)' })), /Cannot render redirect HTML/);
  assert.throws(() => renderRedirectHtml(rule({ id: 'bad', source: '/old', destination: '//evil.example/x' })), /Cannot render redirect HTML/);

  // Hostile characters cannot break out of attributes or the inline script.
  const hostileDest = 'https://example.com/?x="><script>alert(1)</script>&y=it\'s';
  const hostile = renderRedirectHtml(rule({ id: 'h', source: '/old', destination: hostileDest }));
  assert.ok(!hostile.includes('<script>alert(1)'));
  assert.ok(!hostile.includes('</script>alert'));
  assert.ok(!hostile.includes('"><script>'));
  assert.ok(!hostile.includes('&y=it'));
  assert.ok(!hostile.includes('&amp;y=it\'s'));
  assert.ok(hostile.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(hostile.includes('\\u003cscript\\u003ealert(1)\\u003c/script\\u003e'));
  assert.ok(hostile.includes('\\u0026y=it\'s'));
  assert.ok(hostile.includes('&amp;y=it&#39;s'));
  // The only script tags are the generator's own redirect script.
  assert.equal((hostile.match(/<script>/g) ?? []).length, 1);
  assert.equal((hostile.match(/<\/script>/g) ?? []).length, 1);
});

test('buildRedirectFiles emits files only for enabled valid rules with normalized output paths', () => {
  const rules = [
    rule({ id: 'internal', source: '/project-documentation/old-page/', destination: '/project-documentation/voxelworld/new/', status: 302 }),
    rule({ id: 'nested', source: '/legacy/guides/saving/', destination: 'https://example.com/saving' }),
    rule({ id: 'disabled', source: '/disabled/', destination: '/new', enabled: false }),
    rule({ id: 'unsafe', source: '/unsafe', destination: 'javascript:alert(1)' }),
    rule({ id: 'collides', source: '/voxelworld/blocks/', destination: '/new' }),
    rule({ id: 'dup', source: '/old-page', destination: '/somewhere-else' }),
    rule({ id: 'loop-a', source: '/loop-a', destination: '/loop-b' }),
    rule({ id: 'loop-b', source: '/loop-b', destination: '/loop-a' }),
  ];
  const files = buildRedirectFiles(rules, {
    siteBase: BASE,
    hrefBase: 'https://itsselinasoon.github.io/project-documentation',
    existingRoutes: ['/voxelworld/blocks/'],
  });
  assert.deepEqual(files.map((file) => file.path), ['old-page/index.html', 'legacy/guides/saving/index.html']);
  assert.match(files[0].html, /<link rel="canonical" href="https:\/\/itsselinasoon\.github\.io\/project-documentation\/voxelworld\/new">/);
  assert.match(files[1].html, /<link rel="canonical" href="https:\/\/example\.com\/saving">/);
  assert.ok(files.every((file) => file.html.includes('name="robots" content="noindex"')));

  // hrefBase defaults to siteBase; empty options still work for simple safe rules.
  const plain = buildRedirectFiles([rule({ id: 'p', source: '/a', destination: '/b' })]);
  assert.equal(plain[0].path, 'a/index.html');
  assert.match(plain[0].html, /href="\/b"/);
  const siteBaseOnly = buildRedirectFiles([rule({ id: 'p', source: '/a', destination: '/b' })], { siteBase: BASE });
  assert.match(siteBaseOnly[0].html, /href="\/project-documentation\/b"/);
});

/* ---------------------------------------------------- sitemap & navigation */

test('inspectSitemap decodes <loc> entries, ignores comments, and reports listed, missing, stale and duplicates', () => {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    '  <!-- <url><loc>https://itsselinasoon.github.io/project-documentation/commented/</loc></url> -->',
    '  <url><loc>https://itsselinasoon.github.io/project-documentation/</loc></url>',
    '  <url><loc>https://itsselinasoon.github.io/project-documentation/voxelworld/blocks/</loc></url>',
    '  <url><loc> https://itsselinasoon.github.io/project-documentation/voxelworld/blocks/ </loc></url>',
    '  <url><loc>https://itsselinasoon.github.io/project-documentation/query/?a=1&amp;b=2</loc></url>',
    '  <url><loc><![CDATA[https://itsselinasoon.github.io/project-documentation/cdata/]]></loc></url>',
    '  <url><loc>https://itsselinasoon.github.io/project-documentation/stale/</loc></url>',
    '  <url><loc></loc></url>',
    '</urlset>',
  ].join('\n');
  const site = 'https://itsselinasoon.github.io/project-documentation/';
  const expected = [
    site,
    site + 'voxelworld/blocks',
    site + 'query/?a=1&b=2',
    site + 'cdata/',
    site + 'missing/',
    site + 'voxelworld/blocks/',
  ];
  const result = inspectSitemap(xml, expected, site);
  assert.deepEqual(result.listed, [
    site,
    site + 'voxelworld/blocks/',
    site + 'query/?a=1&b=2',
    site + 'cdata/',
    site + 'stale/',
  ]);
  assert.deepEqual(result.missing, [site + 'missing/']);
  assert.deepEqual(result.stale, [site + 'stale/']);
  assert.deepEqual(result.duplicates, [site + 'voxelworld/blocks/']);

  // Root-relative expected URLs match absolute sitemap URLs by path; trailing slashes are ignored.
  const relativeExpected = inspectSitemap(
    '<urlset><url><loc>https://itsselinasoon.github.io/project-documentation/voxelworld/blocks/</loc></url></urlset>',
    ['/project-documentation/voxelworld/blocks', '/project-documentation/other/'],
    BASE
  );
  assert.deepEqual(relativeExpected.missing, ['/project-documentation/other/']);
  assert.deepEqual(relativeExpected.stale, []);

  // Relative expected URLs without the base are matched after prepending the site base path.
  const basePrepended = inspectSitemap(
    '<urlset><url><loc>https://itsselinasoon.github.io/project-documentation/voxelworld/blocks/</loc></url></urlset>',
    ['/voxelworld/blocks/'],
    BASE
  );
  assert.deepEqual(basePrepended.missing, []);
  assert.deepEqual(basePrepended.stale, []);

  // When the site base includes an origin, listed URLs from another origin are stale/missing.
  const originMismatch = inspectSitemap(
    '<urlset><url><loc>https://other.example/project-documentation/voxelworld/blocks/</loc></url></urlset>',
    ['/project-documentation/voxelworld/blocks/'],
    'https://itsselinasoon.github.io/project-documentation'
  );
  assert.deepEqual(originMismatch.missing, ['/project-documentation/voxelworld/blocks/']);
  assert.deepEqual(originMismatch.stale, ['https://other.example/project-documentation/voxelworld/blocks/']);

  // Empty, malformed and numeric-entity XML never crash.
  assert.deepEqual(inspectSitemap('', ['/a/', '/b/'], BASE), { listed: [], missing: ['/a/', '/b/'], stale: [], duplicates: [] });
  assert.deepEqual(inspectSitemap('<urlset><url><loc>https://site.example/broken', ['/a/'], ''), {
    listed: [],
    missing: ['/a/'],
    stale: [],
    duplicates: [],
  });
  const numeric = inspectSitemap(
    '<urlset><url><loc>https://site.example/x?p=1&#38;q=2</loc></url><url><loc>https://site.example/x?p=1&amp;q=2</loc></url></urlset>',
    ['https://site.example/x?p=1&q=2'],
    ''
  );
  assert.deepEqual(numeric.missing, []);
  assert.deepEqual(numeric.stale, []);
  assert.deepEqual(numeric.duplicates, ['https://site.example/x?p=1&q=2']);
});

test('inspectNavigation reports hidden pages, duplicate routes/orders, missing indexes and invalid frontmatter', () => {
  const pages = [
    { path: CONTENT + '/index.mdx', text: pageFile('title: Projects\nsidebar:\n  hidden: true') },
    { path: CONTENT + '/voxelworld/index.mdx', text: pageFile('title: Voxel World\nsidebar:\n  hidden: true') },
    { path: CONTENT + '/voxelworld/blocks.mdx', text: pageFile('title: Blocks\nsidebar:\n  order: 4') },
    { path: CONTENT + '/voxelworld/concepts.mdx', text: pageFile('title: Concepts\nsidebar:\n  order: 4') },
    { path: CONTENT + '/voxelworld/hidden.mdx', text: pageFile('title: Hidden\nsidebar:\n  order: 4\n  hidden: true') },
    { path: CONTENT + '/voxelworld/guide.mdx', text: pageFile('title: Guide') },
    { path: CONTENT + '/voxelworld/guide/index.mdx', text: pageFile('title: Guide overview') },
    { path: CONTENT + '/voxelworld/api/world.mdx', text: pageFile('title: World\nsidebar:\n  order: 2') },
    { path: CONTENT + '/voxelworld/api/chunks.mdx', text: pageFile('title: Chunks\nsidebar:\n  order: 2') },
    { path: CONTENT + '/voxelworld/broken.mdx', text: '---\ntitle: [broken\nsidebar:\n  order: 9\n---\nBody.' },
    { path: CONTENT + '/beta/only.mdx', text: pageFile('title: Beta only') },
    { path: 'README.md', text: 'not a content page' },
  ];

  const result = inspectNavigation(pages, { contentRoot: CONTENT });
  assert.equal(result.routes.length, 11);
  assert.deepEqual(result.routes[0], { path: CONTENT + '/index.mdx', url: '/', hidden: true, project: '' });
  const blocksRoute = result.routes.find((route) => route.path.endsWith('/blocks.mdx'));
  assert.deepEqual(blocksRoute, { path: CONTENT + '/voxelworld/blocks.mdx', url: '/voxelworld/blocks/', hidden: false, project: 'voxelworld' });
  const hiddenRoute = result.routes.find((route) => route.path.endsWith('/hidden.mdx'));
  assert.equal(hiddenRoute?.hidden, true);
  const brokenRoute = result.routes.find((route) => route.path.endsWith('/broken.mdx'));
  assert.equal(brokenRoute?.hidden, false);
  assert.equal(brokenRoute?.url, '/voxelworld/broken/');
  const betaRoute = result.routes.find((route) => route.path.endsWith('/only.mdx'));
  assert.deepEqual(betaRoute, { path: CONTENT + '/beta/only.mdx', url: '/beta/only/', hidden: false, project: 'beta' });
  assert.ok(!result.routes.some((route) => route.path === 'README.md'));

  assert.deepEqual(result.duplicates, ['/voxelworld/guide/']);
  const issuePairs = result.issues.map((issue) => [issue.severity, issue.code, issue.path]);
  // Hidden pages are informational.
  for (const hiddenPath of [CONTENT + '/index.mdx', CONTENT + '/voxelworld/index.mdx', CONTENT + '/voxelworld/hidden.mdx']) {
    assert.ok(issuePairs.some(([severity, code, path]) => severity === 'info' && code === 'hidden-page' && path === hiddenPath), hiddenPath);
  }
  assert.equal(issuePairs.filter(([, code]) => code === 'hidden-page').length, 3);
  // Duplicate routes: one warning on each page building to /voxelworld/guide/.
  const dupRoutes = result.issues.filter((issue) => issue.code === 'duplicate-route');
  assert.deepEqual(dupRoutes.map((issue) => [issue.severity, issue.path]), [
    ['warning', CONTENT + '/voxelworld/guide.mdx'],
    ['warning', CONTENT + '/voxelworld/guide/index.mdx'],
  ]);
  // Duplicate sidebar orders: blocks/concepts share 4 in voxelworld; world/chunks share 2 in voxelworld/api.
  // The hidden page also has order 4 and must not be counted.
  const dupOrders = result.issues.filter((issue) => issue.code === 'duplicate-order');
  assert.deepEqual(dupOrders.map((issue) => [issue.severity, issue.path]), [
    ['warning', CONTENT + '/voxelworld/blocks.mdx'],
    ['warning', CONTENT + '/voxelworld/concepts.mdx'],
    ['warning', CONTENT + '/voxelworld/api/world.mdx'],
    ['warning', CONTENT + '/voxelworld/api/chunks.mdx'],
  ]);
  assert.match(dupOrders[0].message, /Sidebar order 4 is also used by .*concepts\.mdx.* in “voxelworld”/);
  assert.match(dupOrders[2].message, /in “voxelworld\/api”/);
  // Invalid frontmatter warning and no order duplicate for the broken page.
  const invalid = result.issues.filter((issue) => issue.code === 'invalid-frontmatter');
  assert.deepEqual(invalid.map((issue) => [issue.severity, issue.path]), [['warning', CONTENT + '/voxelworld/broken.mdx']]);
  // Folder suggestions: voxelworld/api has no index, beta project has no index; voxelworld and guide do have indexes.
  const projectIndex = result.issues.filter((issue) => issue.code === 'missing-project-index');
  assert.deepEqual(projectIndex.map((issue) => [issue.severity, issue.path]), [['info', CONTENT + '/beta/index.mdx']]);
  const folderIndex = result.issues.filter((issue) => issue.code === 'missing-folder-index');
  assert.deepEqual(folderIndex.map((issue) => [issue.severity, issue.path]), [['info', CONTENT + '/voxelworld/api/index.mdx']]);
  // Folder suggestions are appended after page-scoped issues and sorted by path:
  // src/content/docs/beta/index.mdx (project) then src/content/docs/voxelworld/api/index.mdx (folder).
  assert.equal(result.issues.at(-2)?.code, 'missing-project-index');
  assert.equal(result.issues.at(-1)?.code, 'missing-folder-index');

  // projectSlug narrows routes and checks to one project folder.
  const scoped = inspectNavigation(pages, { contentRoot: CONTENT, projectSlug: 'voxelworld', siteBase: BASE });
  assert.ok(scoped.routes.length === 9);
  assert.ok(scoped.routes.every((route) => route.project === 'voxelworld'));
  assert.ok(scoped.routes.every((route) => route.url.startsWith(BASE + '/')));
  assert.deepEqual(scoped.duplicates, [BASE + '/voxelworld/guide/']);
  assert.equal(scoped.issues.some((issue) => issue.path === CONTENT + '/index.mdx'), false);
  assert.equal(scoped.issues.some((issue) => issue.code === 'missing-project-index'), false);
  const betaScope = inspectNavigation(pages, { contentRoot: CONTENT, projectSlug: 'beta' });
  assert.deepEqual(betaScope.routes.map((route) => route.path), [CONTENT + '/beta/only.mdx']);
  assert.deepEqual(betaScope.issues.map((issue) => [issue.severity, issue.code]), [['info', 'missing-project-index']]);
  // Unknown project yields no routes and no issues.
  assert.deepEqual(inspectNavigation(pages, { contentRoot: CONTENT, projectSlug: 'missing' }), { issues: [], routes: [], duplicates: [] });
});
