import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assetDirectoryForPage,
  assetReferenceIndex,
  assetSrcForPage,
  assetUncertainReferences,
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

test('asset reference scanning covers links, references, srcset, MDX attributes, expressions, frontmatter and URL encoding', () => {
  const raw = [
    '---',
    'title: Example',
    'description: A page.',
    'hero:',
    '  image:',
    '    file: ./images/hero.png',
    '---',
    '',
    '![Inline](./images/a.png)',
    '',
    '[Download the diagram](./images/download.png)',
    '[Spec](../shared/images/spec.pdf)',
    '',
    '![Ref image][diagram]',
    '',
    '[diagram]: ./images/ref.png "Diagram title"',
    '',
    '<img src="./images/html.png" srcset="./images/set-1.png 1x, ./images/set-2.png 2x" alt="">',
    '',
    '<Card image="../shared/images/card.png" />',
    '',
    "<Card image={'./images/expr.png'} />",
    '',
    "<Card cover={cond ? './images/ternary-a.png' : './images/ternary-b.png'} />",
    '',
    '![Angle](<./images/angle shot.png>)',
    '![Encoded](./images/my%20shot.png?v=2#top)',
    '![External](https://cdn.example.com/images/remote.png)',
    '![Absolute](/project-documentation/voxelworld/images/absolute.png)',
  ].join('\n');
  const refs = collectAssetReferences('src/content/docs/voxelworld/guides/page.mdx', raw);
  assert.deepEqual(refs, [
    'src/content/docs/voxelworld/guides/images/a.png',
    'src/content/docs/voxelworld/guides/images/angle shot.png',
    'src/content/docs/voxelworld/guides/images/download.png',
    'src/content/docs/voxelworld/guides/images/expr.png',
    'src/content/docs/voxelworld/guides/images/hero.png',
    'src/content/docs/voxelworld/guides/images/html.png',
    'src/content/docs/voxelworld/guides/images/my shot.png',
    'src/content/docs/voxelworld/guides/images/ref.png',
    'src/content/docs/voxelworld/guides/images/set-1.png',
    'src/content/docs/voxelworld/guides/images/set-2.png',
    'src/content/docs/voxelworld/guides/images/ternary-a.png',
    'src/content/docs/voxelworld/guides/images/ternary-b.png',
    'src/content/docs/voxelworld/shared/images/card.png',
    'src/content/docs/voxelworld/shared/images/spec.pdf',
  ]);
  // External images and absolute site paths are not confirmed repo-relative references.
  assert.equal(refs.includes('src/content/docs/voxelworld/guides/images/remote.png'), false);
  assert.equal(refs.includes('src/content/docs/voxelworld/images/absolute.png'), false);
  assert.equal(refs.some((ref) => ref.includes('1x') || ref.includes('set-2.png 2x')), false);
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

test('uncertain asset usage is reported separately for absolute, dynamic and unresolved syntax', () => {
  const pages = [
    {
      path: 'src/content/docs/voxelworld/index.mdx',
      text: [
        '---',
        'title: Home',
        'description: Test.',
        '---',
        '',
        '<Card image="/project-documentation/voxelworld/images/absolute.png" />',
        '',
        '<Card image={heroShot} />',
      ].join('\n'),
    },
    {
      path: 'src/content/docs/voxelworld/dynamic.mdx',
      text: '---\ntitle: Dynamic\ndescription: Test.\n---\n\n<img src={`/images/${name}.png`} />',
    },
    {
      path: 'src/content/docs/voxelworld/broken.mdx',
      text: '---\ntitle: Broken\ndescription: Test.\n---\n\n![Escape](../../../../../images/escape.png)',
    },
    {
      path: 'src/content/docs/voxelworld/confirmed.mdx',
      text: [
        '---',
        'title: Confirmed',
        'description: Test.',
        '---',
        '',
        '![Confirmed](./images/absolute.png)',
        '',
        '<Card image={heroShot} />',
      ].join('\n'),
    },
  ];
  const assets = [
    'src/content/docs/voxelworld/images/absolute.png',
    'src/content/docs/voxelworld/images/hero-shot.png',
    'src/content/docs/voxelworld/images/escape.png',
    'src/content/docs/voxelworld/images/unrelated.png',
  ];
  const index = pages[0].path;
  const dynamic = pages[1].path;
  const broken = pages[2].path;
  const confirmed = pages[3].path;
  const uncertain = assetUncertainReferences(pages, assets);

  const absolute = uncertain.get(assets[0]) ?? [];
  assert.ok(absolute.some((entry) => entry.pagePath === index && /absolute site path/.test(entry.reason)));
  assert.ok(absolute.some((entry) => entry.pagePath === dynamic && /dynamic image path/.test(entry.reason)));
  assert.equal(absolute.some((entry) => entry.pagePath === confirmed), false, 'confirmed page is not repeated as uncertain');

  const hero = uncertain.get(assets[1]) ?? [];
  assert.ok(hero.some((entry) => entry.pagePath === index && /dynamic expression/.test(entry.reason)));
  assert.ok(hero.some((entry) => entry.pagePath === dynamic && /dynamic image path/.test(entry.reason)));

  const escaped = uncertain.get(assets[2]) ?? [];
  assert.ok(escaped.some((entry) => entry.pagePath === broken && /unresolved reference/.test(entry.reason)));

  // The dynamic template on dynamic.mdx could resolve to any images/ file, so
  // it is the only uncertainty recorded for an otherwise unreferenced asset.
  const unrelated = uncertain.get(assets[3]) ?? [];
  assert.deepEqual(unrelated.map((entry) => entry.pagePath), [dynamic]);
  const withoutWildcard = assetUncertainReferences(
    pages.filter((page) => page.path !== dynamic),
    [assets[3]]
  );
  assert.equal(withoutWildcard.has(assets[3]), false, 'a truly unreferenced asset has no uncertainty');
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
