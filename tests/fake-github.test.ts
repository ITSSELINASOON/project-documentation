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
