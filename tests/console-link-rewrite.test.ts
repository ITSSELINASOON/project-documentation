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
