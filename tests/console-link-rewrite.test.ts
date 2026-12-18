import test from 'node:test';
import assert from 'node:assert/strict';
import { planLinkRewrites, rewritePageForNewLocation, type PageFile } from '../src/lib/console/link-rewrite.ts';

const CONTENT = 'src/content/docs';
const BASE = '/project-documentation';

function page(path: string, body: string, title = path): PageFile {
  return {
    path: CONTENT + '/' + path,
    text: '---\ntitle: ' + title + '\ndescription: Test page.\n---\n\n' + body + '\n',
  };
}

test('planLinkRewrites updates inbound links to a moved page and self links on the moved page', () => {
  const pages: PageFile[] = [
    page('voxelworld/index.mdx', 'See [Blocks](./blocks/) and [Guide](./guides/saving/#load).'),
    page('voxelworld/blocks.mdx', 'See [Saving](../guides/saving/) and [Home](../) and [External](https://example.com).'),
    page('voxelworld/guides/saving.mdx', 'Back to [Blocks](../../blocks/) and [Guide](../other/#part?x=1).'),
    page('voxelworld/guides/other.mdx', 'Unrelated page.'),
  ];
  const moves = new Map([
    [CONTENT + '/voxelworld/blocks.mdx', CONTENT + '/voxelworld/reference/blocks.mdx'],
    [CONTENT + '/voxelworld/guides/saving.mdx', CONTENT + '/voxelworld/guides/basics/saving.mdx'],
  ]);
  const plan = planLinkRewrites(pages, moves, CONTENT, BASE);

  const moved = plan.updates.find((update) => update.fromPath === CONTENT + '/voxelworld/blocks.mdx');
  assert.ok(moved);
  assert.equal(moved.path, CONTENT + '/voxelworld/reference/blocks.mdx');
  assert.match(
    moved.text,
    /\[Saving\]\(\.\.\/\.\.\/guides\/basics\/saving\/\)/,
    'links to another moved page use its new location'
  );
  assert.match(moved.text, /\[Home\]\(\.\.\/\.\.\/\)/, 'links to an unmoved page are recomputed from the new depth');
  assert.match(moved.text, /\[External\]\(https:\/\/example\.com\)/);

  const inbound = plan.updates.find((update) => update.fromPath === CONTENT + '/voxelworld/index.mdx');
  assert.ok(inbound);
  assert.match(inbound.text, /\[Blocks\]\(\.\/reference\/blocks\/\)/);
  assert.match(inbound.text, /\[Guide\]\(\.\/guides\/basics\/saving\/#load\)/, 'fragments are preserved');

  const saving = plan.updates.find((update) => update.fromPath === CONTENT + '/voxelworld/guides/saving.mdx');
  assert.ok(saving);
  assert.equal(saving.path, CONTENT + '/voxelworld/guides/basics/saving.mdx');
  assert.match(saving.text, /\[Blocks\]\(\.\.\/\.\.\/\.\.\/reference\/blocks\/\)/);
  assert.match(saving.text, /\[Guide\]\(\.\.\/\.\.\/other\/#part\?x=1\)/, 'hash/query suffixes are preserved');

  // A page without links to moved pages is not in updates.
  assert.equal(plan.updates.some((update) => update.fromPath === CONTENT + '/voxelworld/guides/other.mdx'), false);
  assert.equal(plan.inboundPages, 1);
  assert.equal(plan.inboundLinks, 2);
  assert.equal(plan.selfLinks, 4);
  assert.deepEqual(plan.skipped, []);
  assert.deepEqual(plan.warnings, []);
});

test('planLinkRewrites rewrites relative images on moved pages and leaves inbound images alone', () => {
  const pages: PageFile[] = [
    page('voxelworld/blocks.mdx', '![Shot](./images/shot.png)\n\n[Other](./other.md#x) and [Page](../other/).'),
    page('voxelworld/other.mdx', 'Body.'),
    page('voxelworld/guides/index.mdx', '![Shared](../images/shot.png)'),
  ];
  const moves = new Map([[CONTENT + '/voxelworld/blocks.mdx', CONTENT + '/voxelworld/guides/blocks.mdx']]);
  const plan = planLinkRewrites(pages, moves, CONTENT, BASE);
  const moved = plan.updates.find((update) => update.fromPath === CONTENT + '/voxelworld/blocks.mdx');
  assert.ok(moved);
  assert.ok(moved.changes.some((change) => change.kind === 'image' && change.to === '../images/shot.png'));
  assert.match(moved.text, /!\[Shot\]\(\.\.\/images\/shot\.png\)/);
  assert.match(moved.text, /\[Other\]\(\.\/other\.md#x\)/, 'non-page relative files are not rewritten');
  assert.match(moved.text, /\[Page\]\(\.\.\/\.\.\/other\/\)/);
  // An inbound page's image does not change.
  assert.equal(plan.updates.some((update) => update.fromPath === CONTENT + '/voxelworld/guides/index.mdx'), false);
});

test('planLinkRewrites warns about links inside raw MDX/HTML blocks without rewriting them', () => {
  const pages: PageFile[] = [
    page(
      'voxelworld/index.mdx',
      'Intro.\n\n<Callout>\n  See <a href="./blocks/">Blocks</a> and <a href="./missing/">Missing</a>.\n</Callout>'
    ),
    page('voxelworld/blocks.mdx', 'Body.'),
  ];
  const moves = new Map([[CONTENT + '/voxelworld/blocks.mdx', CONTENT + '/voxelworld/reference/blocks.mdx']]);
  const plan = planLinkRewrites(pages, moves, CONTENT, BASE);
  assert.ok(plan.warnings.some((warning) => /raw MDX\/HTML block/.test(warning) && warning.includes('./blocks/')));
  assert.equal(
    plan.warnings.some((warning) => warning.includes('./missing/')),
    false,
    'raw links that do not target a moved page are not reported'
  );
  const inbound = plan.updates.find((update) => update.fromPath === CONTENT + '/voxelworld/index.mdx');
  assert.equal(inbound, undefined, 'raw block source is preserved verbatim');
});

test('absolute site-path page links are rewritten; anchors, external URLs and link titles stay intact', () => {
  const pages: PageFile[] = [
    page(
      'voxelworld/index.mdx',
      '[Abs](/project-documentation/voxelworld/blocks/#part) and [Anchor](#top) and [External](https://example.com/blocks/).'
    ),
    page('voxelworld/blocks.mdx', '[Saving](../guides/saving/ "Saving guide")\n\n![Encoded](./images/my%20shot.png)'),
    page('voxelworld/guides/saving.mdx', 'Body.'),
  ];
  const moves = new Map([[CONTENT + '/voxelworld/blocks.mdx', CONTENT + '/voxelworld/guides/blocks.mdx']]);
  const plan = planLinkRewrites(pages, moves, CONTENT, BASE);
  const inbound = plan.updates.find((update) => update.fromPath === CONTENT + '/voxelworld/index.mdx');
  assert.ok(inbound);
  assert.match(inbound.text, /\[Abs\]\(\.\/guides\/blocks\/#part\)/);
  assert.match(inbound.text, /\[Anchor\]\(#top\)/);
  assert.match(inbound.text, /\[External\]\(https:\/\/example\.com\/blocks\/\)/);
  const moved = plan.updates.find((update) => update.fromPath === CONTENT + '/voxelworld/blocks.mdx');
  assert.ok(moved);
  assert.equal(moved.path, CONTENT + '/voxelworld/guides/blocks.mdx');
  assert.match(moved.text, /\[Saving\]\(\.\.\/saving\/ "Saving guide"\)/, 'link titles survive rewriting');
  assert.match(moved.text, /!\[Encoded\]\(\.\.\/images\/my%20shot\.png\)/, 'encoded image paths keep their encoding and stay valid');
  assert.deepEqual(plan.warnings, []);
});

test('reference-style links and reference definitions are preserved and reported instead of being rewritten', () => {
  const pages: PageFile[] = [
    page(
      'voxelworld/index.mdx',
      'Read [Blocks][b] and [Guide][].\n\n[b]: ./blocks/ "Blocks title"\n[guide]: ./guides/saving/'
    ),
    page('voxelworld/blocks.mdx', '![Ref shot][shot]\n\n[shot]: ./images/shot.png'),
    page('voxelworld/guides/saving.mdx', 'Body.'),
  ];
  const moves = new Map([[CONTENT + '/voxelworld/blocks.mdx', CONTENT + '/voxelworld/reference/blocks.mdx']]);
  const plan = planLinkRewrites(pages, moves, CONTENT, BASE);
  assert.equal(
    plan.updates.some((update) => update.fromPath === CONTENT + '/voxelworld/index.mdx'),
    false,
    'the reference-link paragraph is opaque and stays untouched'
  );
  assert.equal(
    plan.updates.some((update) => update.fromPath === CONTENT + '/voxelworld/blocks.mdx'),
    false,
    'the reference-style image on the moved page is not rewritten'
  );
  assert.deepEqual(plan.skipped, []);
  assert.ok(
    plan.warnings.some(
      (warning) =>
        /reference-style link/.test(warning) &&
        warning.includes(CONTENT + '/voxelworld/index.mdx') &&
        warning.includes('./blocks/')
    )
  );
  assert.ok(
    plan.warnings.some(
      (warning) =>
        /reference-style image/.test(warning) &&
        warning.includes(CONTENT + '/voxelworld/blocks.mdx') &&
        warning.includes('./images/shot.png')
    )
  );
  assert.equal(plan.warnings.some((warning) => warning.includes('./guides/saving/')), false);
});

test('HTML and MDX component attributes are warned about, while anchors and external URLs are ignored', () => {
  const pages: PageFile[] = [
    page(
      'voxelworld/index.mdx',
      [
        'Intro.',
        '',
        '<LinkCard to="./blocks/" image="../images/shot.png" />',
        '',
        '<a href="#section">Anchor</a> and <a href="https://example.com/blocks/">External</a>',
        '',
        '<a href="./missing/">Missing internal</a>',
      ].join('\n')
    ),
    page(
      'voxelworld/blocks.mdx',
      'Body.\n\n<Card image="./images/shot.png" />\n\n[Anchor](#part) and [External](https://example.com/blocks/)'
    ),
  ];
  const moves = new Map([[CONTENT + '/voxelworld/blocks.mdx', CONTENT + '/voxelworld/reference/blocks.mdx']]);
  const plan = planLinkRewrites(pages, moves, CONTENT, BASE);
  assert.equal(plan.updates.length, 0, 'opaque raw blocks and anchor/external links are not rewritten');
  assert.ok(
    plan.warnings.some((warning) => warning.includes('raw MDX/HTML block') && warning.includes('./blocks/'))
  );
  // Inbound relative images are unaffected by the target page moving.
  assert.equal(plan.warnings.some((warning) => warning.includes('../images/shot.png')), false);
  assert.equal(plan.warnings.some((warning) => warning.includes('#section')), false);
  assert.equal(plan.warnings.some((warning) => warning.includes('example.com')), false);
  assert.equal(plan.warnings.some((warning) => warning.includes('./missing/')), false);
  // On the moved page, relative component attributes are reported because their base folder changed.
  assert.ok(plan.warnings.some((warning) => warning.includes('./images/shot.png')));
  assert.equal(plan.warnings.some((warning) => warning.includes('#part')), false);
});

test('inline images in opaque paragraphs are reported for moves and cross-folder duplicates instead of silently skipped', () => {
  const mixed = page(
    'voxelworld/guides/saving.mdx',
    'Text with ![Shot](./images/shot.png) inline and a [link](../../blocks/).'
  );
  const pages: PageFile[] = [mixed, page('voxelworld/blocks.mdx', 'Body.')];
  const moves = new Map([[CONTENT + '/voxelworld/guides/saving.mdx', CONTENT + '/voxelworld/reference/saving.mdx']]);
  const plan = planLinkRewrites(pages, moves, CONTENT, BASE);
  assert.equal(plan.updates.some((update) => update.fromPath === mixed.path), false);
  assert.ok(plan.warnings.some((warning) => warning.includes('raw MDX/HTML block') && warning.includes('./images/shot.png')));
  assert.ok(plan.warnings.some((warning) => warning.includes('../../blocks/')));

  const copy = rewritePageForNewLocation(
    mixed,
    CONTENT + '/voxelworld/reference/saving-copy.mdx',
    pages.map((entry) => entry.path),
    CONTENT,
    BASE
  );
  assert.equal(copy.text, mixed.text, 'raw paragraph stays byte-for-byte unchanged');
  assert.equal(copy.skipped, false);
  assert.ok(copy.warnings.some((warning) => warning.includes('./images/shot.png') && /copy/.test(warning)));
  assert.ok(copy.warnings.some((warning) => warning.includes('../../blocks/') && /copy/.test(warning)));
});

test('frontmatter relative image paths are preserved and reported for moves and cross-folder copies', () => {
  const source: PageFile = {
    path: CONTENT + '/voxelworld/index.mdx',
    text:
      '---\ntitle: Home\ndescription: Test.\nhero:\n  image:\n    file: ./images/hero.png\n---\n\nSee [Blocks](./blocks/).\n',
  };
  const pages: PageFile[] = [source, page('voxelworld/blocks.mdx', 'Body.')];
  const plan = planLinkRewrites(
    pages,
    new Map([[CONTENT + '/voxelworld/index.mdx', CONTENT + '/voxelworld/guides/index.mdx']]),
    CONTENT,
    BASE
  );
  const moved = plan.updates.find((update) => update.fromPath === source.path);
  assert.ok(moved);
  assert.ok(moved.text.includes('file: ./images/hero.png'), 'frontmatter is preserved verbatim');
  assert.match(moved.text, /\[Blocks\]\(\.\.\/blocks\/\)/);
  assert.ok(plan.warnings.some((warning) => /frontmatter path/.test(warning) && warning.includes('./images/hero.png')));

  const copy = rewritePageForNewLocation(
    source,
    CONTENT + '/voxelworld/guides/index-copy.mdx',
    pages.map((entry) => entry.path),
    CONTENT,
    BASE
  );
  assert.ok(copy.text.includes('file: ./images/hero.png'));
  assert.ok(copy.warnings.some((warning) => /frontmatter path/.test(warning) && warning.includes('./images/hero.png')));
});

test('relative imports in opaque MDX are reported for moves and cross-folder copies only', () => {
  const source = page(
    'voxelworld/guides/saving.mdx',
    "import Widget from '../../components/Widget.astro';\n\nimport '@astrojs/starlight/components';\n\nBody."
  );
  const pages: PageFile[] = [source, page('voxelworld/blocks.mdx', 'Body.')];
  const plan = planLinkRewrites(
    pages,
    new Map([[CONTENT + '/voxelworld/guides/saving.mdx', CONTENT + '/voxelworld/reference/saving.mdx']]),
    CONTENT,
    BASE
  );
  assert.equal(plan.updates.some((update) => update.fromPath === source.path), false);
  assert.ok(plan.warnings.some((warning) => /relative import/.test(warning) && warning.includes('../../components/Widget.astro')));
  assert.equal(plan.warnings.some((warning) => warning.includes('@astrojs/starlight/components')), false);

  const cross = rewritePageForNewLocation(
    source,
    CONTENT + '/voxelworld/reference/saving-copy.mdx',
    pages.map((entry) => entry.path),
    CONTENT,
    BASE
  );
  assert.equal(cross.text, source.text);
  assert.ok(cross.warnings.some((warning) => /relative import/.test(warning) && warning.includes('../../components/Widget.astro')));
  const same = rewritePageForNewLocation(
    source,
    CONTENT + '/voxelworld/guides/saving-copy.mdx',
    pages.map((entry) => entry.path),
    CONTENT,
    BASE
  );
  assert.equal(same.text, source.text);
  assert.deepEqual(same.warnings, []);
});

test('rewritePageForNewLocation keeps same-folder copies unchanged and adjusts cross-folder links and images', () => {
  const source = page('voxelworld/guides/saving.mdx', 'See [Blocks](../../blocks/).\n\n![Shot](./images/shot.png)');
  const same = rewritePageForNewLocation(
    source,
    CONTENT + '/voxelworld/guides/copy.mdx',
    [source.path, CONTENT + '/voxelworld/blocks.mdx'],
    CONTENT,
    BASE
  );
  assert.equal(same.text, source.text);
  assert.deepEqual(same.changes, []);

  const all = [source.path, CONTENT + '/voxelworld/blocks.mdx', CONTENT + '/voxelworld/other.mdx'];
  const cross = rewritePageForNewLocation(source, CONTENT + '/voxelworld/reference/deep/copy.mdx', all, CONTENT, BASE);
  assert.equal(cross.skipped, false);
  assert.match(cross.text, /\[Blocks\]\(\.\.\/\.\.\/\.\.\/blocks\/\)/);
  assert.match(cross.text, /!\[Shot\]\(\.\.\/\.\.\/guides\/images\/shot\.png\)/);
  assert.ok(cross.changes.some((change) => change.kind === 'link'));
  assert.ok(cross.changes.some((change) => change.kind === 'image'));

  const broken = { path: CONTENT + '/voxelworld/guides/bad.mdx', text: '---\ntitle: [oops\n---\n\n[Blocks](../../blocks/)' };
  const skipped = rewritePageForNewLocation(broken, CONTENT + '/voxelworld/reference/bad.mdx', all, CONTENT, BASE);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.text, broken.text);
  assert.ok(skipped.warnings.length > 0);
});
