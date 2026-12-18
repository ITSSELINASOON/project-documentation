import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient } from '../src/lib/editor/github.ts';
import { createFakeGitHub } from '../scripts/e2e/fake-github.mjs';
import {
  collectAssetInventory,
  deleteAsset,
  replaceAsset,
  sharedAssetDirectory,
  uploadAssets,
} from '../src/lib/console/asset-ops.ts';

const REPO = 'ITSSELINASOON/project-documentation';
const CONTENT = 'src/content/docs';
const PROJECT = CONTENT + '/voxelworld';
const CONFIG = { contentRoot: CONTENT, siteBase: '/project-documentation' };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function fixture() {
  const files = new Map<string, { content: string; encoding: string }>();
  files.set(PROJECT + '/index.mdx', {
    content: '---\ntitle: Voxel World\ndescription: Test.\n---\n\n![Shot](./images/shot.png)\n\n<img src="./guides/images/raw.png">\n',
    encoding: 'utf8',
  });
  files.set(PROJECT + '/guides/saving.mdx', {
    content: '---\ntitle: Saving\ndescription: Test.\n---\n\n![Shot](../images/shot.png)\n',
    encoding: 'utf8',
  });
  files.set(CONTENT + '/other/index.mdx', {
    content: '---\ntitle: Other\ndescription: Test.\n---\n\n![Remote](../voxelworld/images/shot.png)\n',
    encoding: 'utf8',
  });
  files.set(PROJECT + '/images/shot.png', { content: PNG, encoding: 'base64' });
  files.set(PROJECT + '/images/unused.webp', { content: 'UklGRg==', encoding: 'base64' });
  files.set(PROJECT + '/guides/images/raw.png', { content: PNG, encoding: 'base64' });
  files.set(CONTENT + '/other/images/own.png', { content: PNG, encoding: 'base64' });
  return files;
}

function clientFor(fake: ReturnType<typeof createFakeGitHub>) {
  return new GitHubClient({
    repo: REPO,
    branch: 'main',
    token: 'test-token',
    fetchImpl: async (url, init) => {
      const result = await fake.handle(init?.method || 'GET', url, init?.body ? String(init.body) : '');
      return new Response(result.body, { status: result.status, headers: result.headers });
    },
  });
}

test('collectAssetInventory lists project images, usage across all pages and image folders', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const inventory = await collectAssetInventory(client, CONFIG, 'voxelworld');
  assert.deepEqual(
    inventory.assets.map((asset) => asset.path),
    [PROJECT + '/guides/images/raw.png', PROJECT + '/images/shot.png', PROJECT + '/images/unused.webp']
  );
  assert.deepEqual(inventory.directories, [PROJECT + '/guides/images', PROJECT + '/images']);
  assert.deepEqual(inventory.references.get(PROJECT + '/images/shot.png'), [CONTENT + '/other/index.mdx', PROJECT + '/guides/saving.mdx', PROJECT + '/index.mdx']);
  assert.equal(inventory.references.get(PROJECT + '/guides/images/raw.png')?.length, 1);
  assert.equal(inventory.references.get(PROJECT + '/images/unused.webp'), undefined);
  assert.equal(sharedAssetDirectory(CONTENT, 'voxelworld'), PROJECT + '/images');

  const site = await collectAssetInventory(client, CONFIG, null);
  assert.ok(site.assets.some((asset) => asset.path === CONTENT + '/other/images/own.png'));
  assert.equal(site.assets.length, 4);
});

test('a failed directory listing throws instead of returning an empty inventory', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  fake.failNext((method: string, url: string) => method === 'GET' && url.includes('/contents/' + PROJECT + '/images'), 500, 'listing failed');
  await assert.rejects(
    () => collectAssetInventory(client, CONFIG, 'voxelworld'),
    (error: any) => error.kind === 'server'
  );
  // The next attempt is not poisoned by a cached empty result.
  const inventory = await collectAssetInventory(client, CONFIG, 'voxelworld');
  assert.equal(inventory.assets.length, 3);
});

test('uploadAssets resolves collisions deterministically in one commit with null expected SHAs', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const before = fake.commits.length;
  const result = await uploadAssets(client, CONFIG, {
    slug: 'voxelworld',
    files: [
      { name: 'Shot.png', type: 'image/png', size: 68, base64: PNG },
      { name: 'shot.png', type: 'image/png', size: 68, base64: PNG },
      { name: 'New Photo.JPG', type: 'image/jpeg', size: 10, base64: '/9j/4AAQ' },
    ],
  });
  assert.equal(fake.commits.length, before + 1);
  assert.deepEqual(result.uploaded, [
    PROJECT + '/images/shot-2.png',
    PROJECT + '/images/shot-3.png',
    PROJECT + '/images/new-photo.jpg',
  ]);
  for (const path of result.uploaded) assert.ok(fake.files.has(path), path);
  assert.equal(fake.commits[0].message, 'docs: upload 3 images to voxelworld/images');

  // Subsequent upload sees the fresh directory listing and continues suffixing.
  const again = await uploadAssets(client, CONFIG, {
    slug: 'voxelworld',
    files: [{ name: 'shot.png', type: 'image/png', size: 68, base64: PNG }],
  });
  assert.deepEqual(again.uploaded, [PROJECT + '/images/shot-4.png']);
});

test('uploadAssets validates files and target folders before writing', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const before = fake.commits.length;
  await assert.rejects(
    () => uploadAssets(client, CONFIG, { slug: 'voxelworld', files: [] }),
    (error: any) => error.kind === 'validation'
  );
  await assert.rejects(
    () => uploadAssets(client, CONFIG, { slug: 'voxelworld', files: [{ name: 'x.svg', type: 'image/svg+xml', size: 10, base64: 'abc' }] }),
    (error: any) => error.kind === 'validation' && /PNG, JPEG/.test(error.message)
  );
  await assert.rejects(
    () =>
      uploadAssets(client, CONFIG, {
        slug: 'voxelworld',
        directory: CONTENT + '/other/images',
        files: [{ name: 'x.png', type: 'image/png', size: 10, base64: PNG }],
      }),
    (error: any) => error.kind === 'validation' && /inside voxelworld/.test(error.message)
  );
  await assert.rejects(
    () =>
      uploadAssets(client, CONFIG, {
        slug: 'voxelworld',
        directory: PROJECT + '/not-images',
        files: [{ name: 'x.png', type: 'image/png', size: 10, base64: PNG }],
      }),
    (error: any) => error.kind === 'validation' && /images\//.test(error.message)
  );
  assert.equal(fake.commits.length, before);

  const custom = await uploadAssets(client, CONFIG, {
    slug: 'voxelworld',
    directory: PROJECT + '/guides/images',
    files: [{ name: 'raw.png', type: 'image/png', size: 68, base64: PNG }],
  });
  assert.deepEqual(custom.uploaded, [PROJECT + '/guides/images/raw-2.png']);
});

test('replaceAsset guards format and SHA and commits one file replacement', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const path = PROJECT + '/images/shot.png';
  await assert.rejects(
    () => replaceAsset(client, CONFIG, { path, name: 'x.jpg', type: 'image/jpeg', size: 10, base64: '/9j/' }),
    (error: any) => error.kind === 'validation' && /png image/.test(error.message)
  );
  await assert.rejects(
    () => replaceAsset(client, CONFIG, { path: CONTENT + '/other/index.mdx', name: 'x.png', type: 'image/png', size: 68, base64: PNG }),
    (error: any) => error.kind === 'validation'
  );
  const before = fake.commits.length;
  const replacement = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=';
  const result = await replaceAsset(client, CONFIG, { path, name: 'new.png', type: 'image/png', size: 68, base64: replacement });
  assert.equal(fake.commits.length, before + 1);
  assert.deepEqual(result.files, [path]);
  assert.equal(fake.files.get(path)!.content, replacement);

  // A fresh commit with a stale expected SHA is rejected when the file changes concurrently.
  const release = fake.holdNext((method: string, url: string) => method === 'GET' && url.includes('/contents/' + path));
  const commitsBeforeConflict = fake.commits.length;
  const requestsBeforeConflict = fake.requests.length;
  const pending = replaceAsset(client, CONFIG, { path, name: 'new.png', type: 'image/png', size: 68, base64: PNG });
  while (
    !fake.requests
      .slice(requestsBeforeConflict)
      .some((request: any) => request.method === 'GET' && request.url.includes('/contents/' + path))
  ) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  fake.files.set(path, { content: PNG, encoding: 'base64' });
  release();
  await assert.rejects(() => pending, (error: any) => error.kind === 'conflict');
  assert.equal(fake.commits.length, commitsBeforeConflict);
});

test('deleteAsset blocks referenced images and deletes unreferenced ones in one commit', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const before = fake.commits.length;
  await assert.rejects(
    () => deleteAsset(client, CONFIG, PROJECT + '/images/shot.png'),
    (error: any) => error.kind === 'validation' && /still referenced by/.test(error.message) && /other\/index\.mdx/.test(error.message)
  );
  await assert.rejects(
    () => deleteAsset(client, CONFIG, PROJECT + '/guides/images/raw.png'),
    (error: any) => error.kind === 'validation' && /index\.mdx/.test(error.message)
  );
  await assert.rejects(
    () => deleteAsset(client, CONFIG, PROJECT + '/index.mdx'),
    (error: any) => error.kind === 'validation' && /images\//.test(error.message)
  );
  assert.equal(fake.commits.length, before);

  const result = await deleteAsset(client, CONFIG, PROJECT + '/images/unused.webp');
  assert.equal(fake.commits.length, before + 1);
  assert.deepEqual(result.deleted, [PROJECT + '/images/unused.webp']);
  assert.equal(fake.files.has(PROJECT + '/images/unused.webp'), false);

  await assert.rejects(
    () => deleteAsset(client, CONFIG, PROJECT + '/images/unused.webp'),
    (error: any) => error.kind === 'conflict'
  );
});

test('uncertain asset usage is distinguished from unused and blocks deletion', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  // A dynamic component attribute may reference unused.webp; clean.png is truly unreferenced.
  fake.files.set(PROJECT + '/dynamic.mdx', {
    content: '---\ntitle: Dynamic\ndescription: Test.\n---\n\n<Card image={unusedPath} />\n',
    encoding: 'utf8',
  });
  fake.files.set(PROJECT + '/images/clean.png', { content: PNG, encoding: 'base64' });
  const inventory = await collectAssetInventory(client, CONFIG, 'voxelworld');
  assert.equal(inventory.references.get(PROJECT + '/images/unused.webp'), undefined);
  assert.equal(inventory.uncertainReferences.get(PROJECT + '/images/unused.webp')?.length, 1);
  assert.equal(
    inventory.uncertainReferences.get(PROJECT + '/images/unused.webp')?.[0].pagePath,
    PROJECT + '/dynamic.mdx'
  );
  assert.match(inventory.uncertainReferences.get(PROJECT + '/images/unused.webp')?.[0].reason ?? '', /dynamic expression/);
  // Confirmed usage is not repeated as uncertainty.
  assert.equal(inventory.uncertainReferences.has(PROJECT + '/images/shot.png'), false);
  assert.equal(inventory.uncertainReferences.has(PROJECT + '/images/clean.png'), false);

  const before = fake.commits.length;
  await assert.rejects(
    () => deleteAsset(client, CONFIG, PROJECT + '/images/unused.webp'),
    (error: any) => error.kind === 'validation' && /usage is uncertain/.test(error.message) && /dynamic\.mdx/.test(error.message)
  );
  assert.equal(fake.commits.length, before, 'uncertain usage blocks the delete without writing');
  assert.ok(fake.files.has(PROJECT + '/images/unused.webp'));

  const deleted = await deleteAsset(client, CONFIG, PROJECT + '/images/clean.png');
  assert.deepEqual(deleted.deleted, [PROJECT + '/images/clean.png']);
  assert.equal(fake.files.has(PROJECT + '/images/clean.png'), false);
});
