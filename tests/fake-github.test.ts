import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient } from '../src/lib/editor/github.ts';
import { createFakeGitHub } from '../scripts/e2e/fake-github.mjs';

const REPO = 'ITSSELINASOON/project-documentation';

function fixture() {
  const files = new Map();
  files.set('src/data/projects.json', { content: '[]\n', encoding: 'utf8' });
  files.set('src/content/docs/voxelworld/index.mdx', { content: '---\ntitle: Voxel World\n---\n\nOld body.\n', encoding: 'utf8' });
  files.set('src/content/docs/voxelworld/old.mdx', { content: '---\ntitle: Old\n---\n', encoding: 'utf8' });
  return files;
}

function clientFor(fake) {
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

test('the fake GitHub API is compatible with the real client', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const info = await client.ping();
  assert.equal(info.fullName, REPO);
  assert.equal(info.permissions.push, true);
  const page = await client.readText('src/content/docs/voxelworld/index.mdx');
  assert.match(page.text, /Old body/);
  const dir = await client.listDir('src/content/docs/voxelworld');
  assert.deepEqual(dir.map((entry) => entry.name).sort(), ['index.mdx', 'old.mdx']);

  const sha = page.sha;
  const result = await client.commitFiles({
    message: 'docs: update VoxelWorld documentation',
    files: [
      { path: 'src/content/docs/voxelworld/index.mdx', content: '---\ntitle: Voxel World\n---\n\nNew body.\n' },
      { path: 'src/content/docs/voxelworld/images/shot.png', content: { base64: 'iVBORw0KGgo=' }, encoding: 'base64' },
    ],
    deletions: ['src/content/docs/voxelworld/old.mdx'],
    expectedShas: { 'src/content/docs/voxelworld/index.mdx': sha, 'src/content/docs/voxelworld/old.mdx': fake.getFile('src/content/docs/voxelworld/old.mdx').sha },
  });
  assert.match(result.commitUrl, /^https:\/\/github\.com\/ITSSELINASOON\/project-documentation\/commit\//);
  assert.equal(fake.commits[0].message, 'docs: update VoxelWorld documentation');
  assert.match(fake.getFile('src/content/docs/voxelworld/index.mdx').text, /New body/);
  assert.ok(fake.files.has('src/content/docs/voxelworld/images/shot.png'));
  assert.equal(fake.files.has('src/content/docs/voxelworld/old.mdx'), false);
});

test('the fake GitHub commits endpoint supports limit, branch/sha and path filters', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const page = await client.readText('src/content/docs/voxelworld/index.mdx');
  assert.ok(page);

  const initial = await client.listCommits({ limit: 5 });
  assert.equal(initial.length, 1);
  assert.equal(initial[0].message, 'Initial test state');

  const result = await client.commitFiles({
    message: 'docs: update overview',
    files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '---\ntitle: Voxel World\n---\n\nUpdated.\n' }],
    expectedShas: { 'src/content/docs/voxelworld/index.mdx': page.sha },
  });

  const all = await client.listCommits({ limit: 5 });
  assert.deepEqual(all.map((entry) => entry.sha), [result.commitSha, initial[0].sha]);
  assert.equal(all[0].message, 'docs: update overview');
  assert.equal(all[0].htmlUrl, 'https://github.com/ITSSELINASOON/project-documentation/commit/' + result.commitSha);

  const limited = await client.listCommits({ limit: 1 });
  assert.deepEqual(limited.map((entry) => entry.sha), [result.commitSha]);

  const byPath = await client.listCommits({ limit: 5, path: 'src/content/docs/voxelworld/index.mdx' });
  assert.deepEqual(byPath.map((entry) => entry.sha), [result.commitSha, initial[0].sha]);

  const otherPath = await client.listCommits({ limit: 5, path: 'src/content/docs/voxelworld/old.mdx' });
  assert.deepEqual(otherPath.map((entry) => entry.sha), [initial[0].sha]);

  const fromSha = await client.listCommits({ limit: 5, path: undefined });
  assert.equal(fromSha.length, 2);
});

test('fake GitHub commits rejects an unknown sha', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const result = await fake.handle('GET', 'https://api.github.com/repos/' + REPO + '/commits?sha=does-not-exist', '');
  assert.equal(result.status, 404);
});

test('fake GitHub can inject one failure or hold one request for UI state tests', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  fake.failNext((method, url) => method === 'GET' && url.includes('/commits?'), 503, 'Simulated outage');
  const failed = await fake.handle('GET', 'https://api.github.com/repos/' + REPO + '/commits?sha=main', '');
  assert.equal(failed.status, 503);
  assert.match(failed.body, /Simulated outage/);
  const recovered = await fake.handle('GET', 'https://api.github.com/repos/' + REPO + '/commits?sha=main', '');
  assert.equal(recovered.status, 200);

  let release;
  const releaseHold = fake.holdNext((method, url) => method === 'GET' && url.endsWith('/repos/' + REPO));
  assert.equal(typeof releaseHold, 'function');
  const pending = fake.handle('GET', 'https://api.github.com/repos/' + REPO, '');
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  releaseHold();
  const held = await pending;
  assert.equal(held.status, 200);
});

test('stale expected sha is a conflict before any write', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const blobsBefore = fake.requests.filter((request) => request.method === 'POST').length;
  await assert.rejects(
    () => client.commitFiles({
      message: 'docs: stale',
      files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: 'changed' }],
      expectedShas: { 'src/content/docs/voxelworld/index.mdx': 'not-the-sha' },
    }),
    (error) => error.kind === 'conflict',
  );
  assert.equal(fake.requests.filter((request) => request.method === 'POST').length, blobsBefore);
});

test('fake GitHub rejects non-fast-forward ref updates and keeps rejected commits out of branch history', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const other = clientFor(fake);
  const initialHead = fake.getHeadSha();
  const page = await client.readText('src/content/docs/voxelworld/index.mdx');
  assert.ok(page);

  // Hold the slow commit between expected-SHA validation and commit creation.
  const release = fake.holdNext(
    (method: string, url: string) => method === 'GET' && url.endsWith('/git/commits/' + initialHead)
  );
  const requestsBefore = fake.requests.length;
  const commitsBefore = fake.commits.length;
  const slow = client.commitFiles({
    message: 'docs: slow update',
    files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '---\ntitle: Slow\n---\n\nSlow body.\n' }],
    expectedShas: { 'src/content/docs/voxelworld/index.mdx': page.sha },
  });
  while (
    !fake.requests
      .slice(requestsBefore)
      .some((request: any) => request.method === 'GET' && request.url.endsWith('/git/commits/' + initialHead))
  ) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  // Another editor commits first: the branch advances past the held base.
  await other.commitFiles({
    message: 'docs: concurrent update',
    files: [{ path: 'src/content/docs/voxelworld/other.mdx', content: '---\ntitle: Other\n---\n\nOther body.\n' }],
    expectedShas: { 'src/content/docs/voxelworld/other.mdx': null },
  });
  const concurrentHead = fake.getHeadSha();
  assert.notEqual(concurrentHead, initialHead);
  assert.equal(fake.commits.length, commitsBefore + 1);
  assert.equal(fake.commits[0].message, 'docs: concurrent update');

  release();
  await assert.rejects(
    () => slow,
    (error: any) => error.kind === 'conflict' && /changed on the server while saving/.test(error.message)
  );
  assert.equal(fake.getHeadSha(), concurrentHead, 'rejected ref update did not move the branch');
  assert.equal(fake.commits.length, commitsBefore + 1, 'rejected commit is not listed in branch history');
  assert.equal(fake.commits[0].message, 'docs: concurrent update');
  assert.match(fake.getFile('src/content/docs/voxelworld/index.mdx')!.text, /Old body/, 'slow overwrite did not land');
  assert.match(fake.getFile('src/content/docs/voxelworld/other.mdx')!.text, /Other body/, 'concurrent commit survived');
});
