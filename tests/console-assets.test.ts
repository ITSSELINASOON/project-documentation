import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assetDirectoryForPage,
  assetReferenceIndex,
  assetSrcForPage,
  collectAssetReferences,
  formatByteSize,
  imageExtensionForMime,
  imageStem,
  isAssetRepoPath,
  mimeForAssetExtension,
  pagesReferencingAsset,
  resolveAssetFileName,
  validateImageFile,
} from '../src/lib/console/assets.ts';

test('image validation accepts supported images and rejects bad types, empty files and oversized files', () => {
  for (const type of ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']) {
    assert.equal(validateImageFile({ name: 'shot', type, size: 12 }), null, type);
  }
  assert.match(validateImageFile({ name: 'x.svg', type: 'image/svg+xml', size: 12 }) ?? '', /PNG, JPEG/);
  assert.match(validateImageFile({ name: 'empty.png', type: 'image/png', size: 0 }) ?? '', /empty/);
  assert.match(validateImageFile({ name: 'huge.png', type: 'image/png', size: 9 * 1024 * 1024 }) ?? '', /limit is 8.0 MB/);
  assert.equal(imageExtensionForMime('IMAGE/JPEG'), 'jpg');
  assert.equal(mimeForAssetExtension('jpg'), 'image/jpeg');
  assert.equal(mimeForAssetExtension('jpeg'), 'image/jpeg');
  assert.equal(mimeForAssetExtension('png'), 'image/png');
  assert.equal(mimeForAssetExtension('svg'), '');
});

test('image names are sanitised and collisions get deterministic numeric suffixes', () => {
  assert.equal(imageStem('My Screenshot (Final).PNG'), 'my-screenshot-final');
  assert.equal(imageStem('!!!.png'), 'image');
  const first = resolveAssetFileName([], 'My Shot.PNG', 'image/png');
  assert.deepEqual(first, { name: 'my-shot.png', stem: 'my-shot', extension: 'png' });
  const used = new Set(['my-shot.png', 'My-Shot-2.png']);
  assert.equal(resolveAssetFileName(used, 'my shot.png', 'image/png').name, 'my-shot-3.png');
  // Same stem, different extension does not collide.
  assert.equal(resolveAssetFileName(used, 'my shot.png', 'image/webp').name, 'my-shot.webp');
  // Applying the returned names in order gives deterministic batch naming.
  const batch = new Set<string>();
  const names = ['shot.png', 'shot.png', 'SHOT.png'].map((original) => {
    const name = resolveAssetFileName(batch, original, 'image/png').name;
    batch.add(name.toLowerCase());
    return name;
  });
  assert.deepEqual(names, ['shot.png', 'shot-2.png', 'shot-3.png']);
});

test('asset reference scanning finds parsed and raw images and resolves them per page', () => {
  const raw = [
    '---',
    'title: Example',
    'description: A page.',
    '---',
    '',
    '![Inline](./images/a.png)',
    '',
    '![Again](../shared/images/b.webp "Title") and an external ![X](https://example.com/x.png).',
    '',
    '<img src="../shared/images/c.png">',
    '',
    '```mdx',
    '![Raw](./images/d.gif)',
    '```',
  ].join('\n');
  const refs = collectAssetReferences('src/content/docs/voxelworld/guides/page.mdx', raw);
  assert.deepEqual(refs, [
    'src/content/docs/voxelworld/guides/images/a.png',
    'src/content/docs/voxelworld/guides/images/d.gif',
    'src/content/docs/voxelworld/shared/images/b.webp',
    'src/content/docs/voxelworld/shared/images/c.png',
  ]);
  // External images are ignored and duplicates are collapsed.
  assert.deepEqual(collectAssetReferences('src/content/docs/p.mdx', '![A](./images/x.png) ![B](./images/x.png)'), ['src/content/docs/images/x.png']);
});

test('asset reference index maps images to every referencing page', () => {
  const pages = [
    { path: 'src/content/docs/voxelworld/index.mdx', text: '![A](./images/shared.png) ![B](./images/only-a.png)' },
    { path: 'src/content/docs/voxelworld/guide.mdx', text: 'See ![A](../voxelworld/images/shared.png) here.' },
  ];
  const index = assetReferenceIndex(pages);
  assert.deepEqual(index.get('src/content/docs/voxelworld/images/shared.png'), [
    'src/content/docs/voxelworld/guide.mdx',
    'src/content/docs/voxelworld/index.mdx',
  ]);
  assert.deepEqual(pagesReferencingAsset(pages, 'src/content/docs/voxelworld/images/only-a.png'), [
    'src/content/docs/voxelworld/index.mdx',
  ]);
  assert.deepEqual(pagesReferencingAsset(pages, 'src/content/docs/voxelworld/images/unused.png'), []);
});

test('asset locations follow the colocated page-directory convention', () => {
  assert.equal(assetDirectoryForPage('src/content/docs/voxelworld/blocks.mdx'), 'src/content/docs/voxelworld/images');
  assert.equal(
    assetDirectoryForPage('src/content/docs/voxelworld/guides/saving.mdx'),
    'src/content/docs/voxelworld/guides/images'
  );
  assert.equal(
    assetSrcForPage('src/content/docs/voxelworld/blocks.mdx', 'src/content/docs/voxelworld/images/upload.png'),
    './images/upload.png'
  );
  assert.equal(
    assetSrcForPage('src/content/docs/voxelworld/guides/saving.mdx', 'src/content/docs/voxelworld/images/upload.png'),
    '../images/upload.png'
  );
  assert.equal(
    assetSrcForPage('src/content/docs/voxelworld/guides/saving.mdx', 'src/content/docs/voxelworld/guides/images/step.png'),
    './images/step.png'
  );
  assert.equal(isAssetRepoPath('src/content/docs/voxelworld/images/a.png'), true);
  assert.equal(isAssetRepoPath('src/content/docs/voxelworld/guides/images/a.png'), true);
  assert.equal(isAssetRepoPath('src/content/docs/voxelworld/images.mdx'), false);
  assert.equal(formatByteSize(1536), '1.5 KB');
});
