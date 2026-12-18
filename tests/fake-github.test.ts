import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient, GitHubError } from '../src/lib/editor/github.ts';
import { createFakeGitHub } from '../scripts/e2e/fake-github.mjs';

const REPO = 'ITSSELINASOON/project-documentation';
type FakeGitHub = ReturnType<typeof createFakeGitHub>;
type FakeGitHubState = FakeGitHub & {
  user: { login?: string; name?: string } | null;
  refs: Map<string, string>;
  pullRequests: any[];
  workflows: any[];
  workflowRuns: any[];
  workflowJobs: Map<any, any>;
  workflowDispatches: any[];
  deployments: any[];
  deploymentStatuses: Map<any, any>;
  pages: any;
  pagesBuild: any;
};

function statefulFake(options: Parameters<typeof createFakeGitHub>[0]): FakeGitHubState {
  return createFakeGitHub(options) as FakeGitHubState;
}

function fixture() {
  const files = new Map();
  files.set('src/data/projects.json', { content: '[]\n', encoding: 'utf8' });
  files.set('src/content/docs/voxelworld/index.mdx', { content: '---\ntitle: Voxel World\n---\n\nOld body.\n', encoding: 'utf8' });
  files.set('src/content/docs/voxelworld/old.mdx', { content: '---\ntitle: Old\n---\n', encoding: 'utf8' });
  return files;
}

function clientFor(fake: FakeGitHub) {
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

test('fake GitHub serves historical file contents and deletions by commit SHA', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const pagePath = 'src/content/docs/voxelworld/index.mdx';
  const deletedPath = 'src/content/docs/voxelworld/old.mdx';
  const initialPage = await client.readText(pagePath);
  assert.ok(initialPage);
  const initialHead = await client.resolveHead();
  const commit = await client.commitFiles({
    message: 'docs: rewrite page and remove old page',
    files: [{ path: pagePath, content: '---\ntitle: Voxel World\n---\n\nNew body.\n' }],
    deletions: [deletedPath],
    expectedHeadSha: initialHead,
  });

  const latest = await client.readText(pagePath);
  assert.match(latest?.text ?? '', /New body/);
  const historical = await client.readTextAt(pagePath, initialHead);
  assert.match(historical?.text ?? '', /Old body/);
  assert.equal(historical?.sha, initialPage.sha);
  const deletedBefore = await client.readTextAt(deletedPath, initialHead);
  assert.match(deletedBefore?.text ?? '', /title: Old/);
  assert.equal(await client.readTextAt(deletedPath, commit.commitSha), null);
  assert.equal(await client.remoteShaAt(pagePath, initialHead), initialPage.sha);
  assert.equal(await client.readTextAt(pagePath, '0'.repeat(40)), null);
});

test('the fake GitHub API is compatible with the real client', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const info = await client.ping();
  assert.equal(info.fullName, REPO);
  assert.equal(info.permissions?.push, true);
  const page = await client.readText('src/content/docs/voxelworld/index.mdx');
  assert.ok(page);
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
    expectedShas: { 'src/content/docs/voxelworld/index.mdx': sha, 'src/content/docs/voxelworld/old.mdx': fake.getFile('src/content/docs/voxelworld/old.mdx')?.sha ?? null },
  });
  assert.match(result.commitUrl, /^https:\/\/github\.com\/ITSSELINASOON\/project-documentation\/commit\//);
  assert.equal(fake.commits[0].message, 'docs: update VoxelWorld documentation');
  assert.match(fake.getFile('src/content/docs/voxelworld/index.mdx')?.text ?? '', /New body/);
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
  fake.failNext((method: string, url: string) => method === 'GET' && url.includes('/commits?'), 503, 'Simulated outage');
  const failed = await fake.handle('GET', 'https://api.github.com/repos/' + REPO + '/commits?sha=main', '');
  assert.equal(failed.status, 503);
  assert.match(failed.body ?? '', /Simulated outage/);
  const recovered = await fake.handle('GET', 'https://api.github.com/repos/' + REPO + '/commits?sha=main', '');
  assert.equal(recovered.status, 200);

  const releaseHold = fake.holdNext((method: string, url: string) => method === 'GET' && url.endsWith('/repos/' + REPO));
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
    (error: unknown) => error instanceof GitHubError && error.kind === 'conflict',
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

test('fake GitHub serves git blobs by sha for readBlobText', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);

  const page = await client.readText('src/content/docs/voxelworld/index.mdx');
  assert.ok(page);
  assert.equal(await client.readBlobText(page.sha), page.text);

  const bomText = '\uFEFFNew blob body.\n';
  await client.commitFiles({
    message: 'docs: add blob page',
    files: [{ path: 'src/content/docs/voxelworld/new.mdx', content: bomText }],
  });
  const newFile = await client.readText('src/content/docs/voxelworld/new.mdx');
  assert.ok(newFile);
  assert.equal(await client.readBlobText(newFile.sha), bomText);

  const blobSha = [...fake.blobs.keys()].pop();
  assert.ok(blobSha);
  assert.equal(await client.readBlobText(blobSha), bomText);

  assert.equal(await client.readBlobText('0000000000000000000000000000000000000000'), null);
});

test('fake GitHub can lose a PATCH response after applying it and commitFiles reconciles', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const before = await client.readText('src/content/docs/voxelworld/index.mdx');
  assert.ok(before);

  fake.loseNextResponse(
    (method: string, url: string) => method === 'PATCH' && url.includes('/git/refs/heads/main'),
    'response lost after apply'
  );
  const result = await client.commitFiles({
    message: 'docs: reconciled update',
    files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '---\ntitle: Voxel World\n---\n\nReconciled body.\n' }],
    expectedShas: { 'src/content/docs/voxelworld/index.mdx': before.sha },
  });

  assert.equal(result.reconciled, true);
  assert.equal(result.commitSha, fake.getHeadSha());
  assert.match(fake.getFile('src/content/docs/voxelworld/index.mdx')!.text, /Reconciled body/);
  assert.equal(fake.commits[0].message, 'docs: reconciled update');
  assert.equal(fake.requests.filter((request: any) => request.method === 'PATCH').length, 1);
  assert.equal(
    fake.requests.filter((request: any) => request.method === 'GET' && request.url.endsWith('/git/ref/heads/main')).length,
    2
  );
});

test('fake GitHub can drop a PATCH request as a network error without applying it', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const headBefore = fake.getHeadSha();
  const before = await client.readText('src/content/docs/voxelworld/index.mdx');
  assert.ok(before);

  fake.networkErrorNext(
    (method: string, url: string) => method === 'PATCH' && url.includes('/git/refs/heads/main'),
    'connection reset'
  );
  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: dropped update',
        files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '---\ntitle: Voxel World\n---\n\nDropped body.\n' }],
        expectedShas: { 'src/content/docs/voxelworld/index.mdx': before.sha },
      }),
    (error: any) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'network');
      assert.equal(error.commitOutcome, 'not_applied');
      assert.match(error.message, /nothing was written/);
      assert.match(error.message, /retried/);
      return true;
    }
  );

  assert.equal(fake.getHeadSha(), headBefore);
  assert.match(fake.getFile('src/content/docs/voxelworld/index.mdx')!.text, /Old body/);
  assert.equal(fake.requests.filter((request: any) => request.method === 'PATCH').length, 1);
});

test('fake GitHub lost PATCH response plus a concurrently moved head is a conflict', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const other = clientFor(fake);
  let refReads = 0;
  let primaryPatches = 0;
  const client = new GitHubClient({
    repo: REPO,
    branch: 'main',
    token: 'test-token',
    fetchImpl: async (url, init) => {
      const method = init?.method || 'GET';
      if (method === 'PATCH') primaryPatches += 1;
      if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
        refReads += 1;
        if (refReads === 2) {
          await other.commitFiles({
            message: 'docs: concurrent commit',
            files: [{ path: 'src/content/docs/voxelworld/other.mdx', content: '---\ntitle: Other\n---\n\nConcurrent.\n' }],
            expectedShas: { 'src/content/docs/voxelworld/other.mdx': null },
          });
        }
      }
      const result = await fake.handle(method, url, init?.body ? String(init.body) : '');
      return new Response(result.body, { status: result.status, headers: result.headers });
    },
  });

  fake.networkErrorNext(
    (method: string, url: string) => method === 'PATCH' && url.includes('/git/refs/heads/main')
  );
  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: slow update',
        files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '---\ntitle: Voxel World\n---\n\nLost race body.\n' }],
        expectedShas: { 'src/content/docs/voxelworld/index.mdx': fake.getFile('src/content/docs/voxelworld/index.mdx')!.sha },
      }),
    (error: any) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'conflict');
      assert.equal(error.status, 409);
      assert.equal(error.commitOutcome, undefined);
      assert.match(error.message, /moved concurrently/);
      return true;
    }
  );

  assert.equal(fake.commits[0].message, 'docs: concurrent commit');
  assert.match(fake.getFile('src/content/docs/voxelworld/other.mdx')!.text, /Concurrent/);
  assert.match(fake.getFile('src/content/docs/voxelworld/index.mdx')!.text, /Old body/);
  assert.equal(primaryPatches, 1);
});

test('fake GitHub reports an unknown commit outcome when the head recheck fails', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const headBefore = fake.getHeadSha();

  fake.networkErrorNext(
    (method: string, url: string) => method === 'PATCH' && url.includes('/git/refs/heads/main')
  );
  let refReads = 0;
  fake.failNext(
    (method: string, url: string) => {
      if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
        refReads += 1;
        return refReads === 2;
      }
      return false;
    },
    503,
    'Recheck outage'
  );

  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: unknown update',
        files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '---\ntitle: Voxel World\n---\n\nUnknown body.\n' }],
        expectedShas: { 'src/content/docs/voxelworld/index.mdx': fake.getFile('src/content/docs/voxelworld/index.mdx')!.sha },
      }),
    (error: any) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'network');
      assert.equal(error.commitOutcome, 'unknown');
      assert.match(error.message, /could not be confirmed/);
      return true;
    }
  );

  assert.equal(fake.getHeadSha(), headBefore);
  assert.match(fake.getFile('src/content/docs/voxelworld/index.mdx')!.text, /Old body/);
  assert.equal(fake.requests.filter((request: any) => request.method === 'PATCH').length, 1);
});

test('fake GitHub serves /user and commit details for history views', async () => {
  const fake = statefulFake({
    repo: REPO,
    branch: 'main',
    files: fixture(),
    user: { login: 'e2e-user', name: 'E2E User' },
  });
  const client = clientFor(fake);
  assert.deepEqual(await client.getAuthenticatedUser(), { login: 'e2e-user', name: 'E2E User' });
  fake.user = { login: 'alice', name: 'Alice' };
  assert.deepEqual(await client.getAuthenticatedUser(), { login: 'alice', name: 'Alice' });

  const initial = await client.listCommits({ limit: 5 });
  assert.equal(initial.length, 1);
  const initialDetails = await client.getCommitDetails(initial[0].sha);
  assert.equal(initialDetails.sha, initial[0].sha);
  assert.equal(initialDetails.message, 'Initial test state');
  assert.deepEqual(initialDetails.parents, []);
  assert.equal(initialDetails.authorLogin, 'alice');
  assert.deepEqual(
    initialDetails.files.map((file) => file.filename).sort(),
    [
      'src/content/docs/voxelworld/index.mdx',
      'src/content/docs/voxelworld/old.mdx',
      'src/data/projects.json',
    ]
  );
  assert.equal(initialDetails.files.every((file) => file.status === 'added'), true);

  const commit = await client.commitFiles({
    message: 'docs: update overview and add a page',
    files: [
      { path: 'src/content/docs/voxelworld/index.mdx', content: '---\ntitle: Voxel World\n---\n\nUpdated.\n' },
      { path: 'src/content/docs/voxelworld/new.mdx', content: '---\ntitle: New\n---\n' },
    ],
    deletions: ['src/content/docs/voxelworld/old.mdx'],
  });
  const details = await client.getCommitDetails(commit.commitSha);
  assert.equal(details.sha, commit.commitSha);
  assert.equal(details.message, 'docs: update overview and add a page');
  assert.equal(details.authorName, 'Test');
  assert.equal(details.authorLogin, 'alice');
  assert.deepEqual(details.parents, [initial[0].sha]);
  assert.equal(details.htmlUrl, commit.commitUrl);
  const byName = new Map(details.files.map((file) => [file.filename, file]));
  assert.equal(byName.get('src/content/docs/voxelworld/index.mdx')?.status, 'modified');
  assert.equal(byName.get('src/content/docs/voxelworld/new.mdx')?.status, 'added');
  assert.equal(byName.get('src/content/docs/voxelworld/old.mdx')?.status, 'removed');
  assert.equal(byName.get('src/content/docs/voxelworld/new.mdx')?.additions, 1);
  assert.equal(byName.get('src/content/docs/voxelworld/old.mdx')?.deletions, 1);

  const byBranch = await client.getCommitDetails('main');
  assert.equal(byBranch.sha, commit.commitSha);
  await assert.rejects(
    () => client.getCommitDetails('does-not-exist'),
    (error: unknown) => error instanceof GitHubError && error.kind === 'not_found'
  );

  const page1 = await client.listCommits({ limit: 1, page: 1 });
  const page2 = await client.listCommits({ limit: 1, page: 2 });
  const page3 = await client.listCommits({ limit: 1, page: 3 });
  assert.equal(page1.length, 1);
  assert.equal(page2.length, 1);
  assert.notEqual(page1[0].sha, page2[0].sha);
  assert.equal(page2[0].sha, initial[0].sha);
  assert.deepEqual(page3, []);
});

test('fake GitHub creates branch refs and exposes them without moving the main branch', async () => {
  const fake = statefulFake({
    repo: REPO,
    branch: 'main',
    files: fixture(),
    branches: { 'existing/preview': 'existing-sha' },
  });
  const client = clientFor(fake);
  const head = fake.getHeadSha();
  const initial = await client.listCommits({ limit: 1 });
  const created = await client.createBranchRef('preview/feature', initial[0].sha);
  assert.deepEqual(created, { ref: 'refs/heads/preview/feature', sha: initial[0].sha });
  assert.equal(fake.refs.get('preview/feature'), initial[0].sha);
  assert.equal(fake.getHeadSha(), head, 'creating a branch ref did not move the main branch');

  const fetched = await fake.handle(
    'GET',
    'https://api.github.com/repos/' + REPO + '/git/ref/heads/preview%2Ffeature',
    ''
  );
  assert.equal(fetched.status, 200);
  assert.ok(fetched.body);
  assert.deepEqual(JSON.parse(fetched.body), {
    ref: 'refs/heads/preview/feature',
    object: { type: 'commit', sha: initial[0].sha },
  });
  const existing = await fake.handle(
    'GET',
    'https://api.github.com/repos/' + REPO + '/git/ref/heads/existing/preview',
    ''
  );
  assert.equal(existing.status, 200);
  assert.ok(existing.body);
  assert.equal(JSON.parse(existing.body).object.sha, 'existing-sha');
  const missing = await fake.handle(
    'GET',
    'https://api.github.com/repos/' + REPO + '/git/ref/heads/missing',
    ''
  );
  assert.equal(missing.status, 404);

  await assert.rejects(
    () => client.createBranchRef('preview/feature', initial[0].sha),
    (error: unknown) => error instanceof GitHubError && error.kind === 'conflict' && error.status === 422
  );
  await assert.rejects(
    () => client.createBranchRef('main', initial[0].sha),
    (error: unknown) => error instanceof GitHubError && error.kind === 'conflict' && error.status === 422
  );
  await assert.rejects(
    () => client.createBranchRef('preview/unknown-sha', '0'.repeat(40)),
    (error: unknown) => error instanceof GitHubError && error.kind === 'conflict' && error.status === 422
  );

  const result = await client.commitFiles({
    message: 'docs: main still advances',
    files: [{ path: 'src/content/docs/voxelworld/after.mdx', content: '---\ntitle: After\n---\n' }],
  });
  assert.equal(fake.getHeadSha(), result.commitSha);
  assert.notEqual(fake.getHeadSha(), head);
});

test('fake GitHub lists and creates pull requests and supports failNext', async () => {
  const fake = statefulFake({
    repo: REPO,
    branch: 'main',
    files: fixture(),
    pullRequests: [
      {
        number: 1,
        title: 'Existing closed PR',
        state: 'closed',
        head: { ref: 'old/closed', sha: 'old-sha' },
        html_url: 'https://github.com/' + REPO + '/pull/1',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-02T00:00:00Z',
        draft: false,
      },
    ],
  });
  const client = clientFor(fake);
  const headSha = fake.getHeadSha();
  assert.deepEqual(await client.listPullRequests(), []);
  const allBefore = await client.listPullRequests({ state: 'all' });
  assert.deepEqual(allBefore.map((pull) => pull.number), [1]);
  assert.equal(allBefore[0].branch, 'old/closed');

  const created = await client.createPullRequest({
    title: 'Docs preview',
    head: 'preview/docs',
    body: 'Preview body',
    draft: true,
  });
  assert.equal(created.number, 2);
  assert.equal(created.title, 'Docs preview');
  assert.equal(created.branch, 'preview/docs');
  assert.equal(created.sha, headSha);
  assert.equal(created.draft, true);
  assert.equal(created.state, 'open');
  assert.equal(fake.pullRequests.length, 2);
  assert.equal(fake.pullRequests[0].number, 2);

  const open = await client.listPullRequests({ state: 'open', perPage: 1, page: 1 });
  assert.deepEqual(open.map((pull) => pull.number), [2]);
  const closed = await client.listPullRequests({ state: 'closed' });
  assert.deepEqual(closed.map((pull) => pull.number), [1]);

  // A PR whose head is a created branch resolves that branch's commit sha.
  const initial = await client.listCommits({ limit: 1 });
  await client.createBranchRef('preview/from-ref', initial[0].sha);
  await client.commitFiles({
    message: 'docs: main moves after branch creation',
    files: [{ path: 'src/content/docs/voxelworld/moved.mdx', content: '---\ntitle: Moved\n---\n' }],
  });
  const fromRef = await client.createPullRequest({ title: 'From ref', head: 'preview/from-ref' });
  assert.equal(fromRef.sha, initial[0].sha);
  assert.notEqual(fromRef.sha, fake.getHeadSha());

  fake.failNext((method: string, url: string) => method === 'POST' && url.endsWith('/pulls'), 403, 'Pull requests disabled');
  await assert.rejects(
    () => client.createPullRequest({ title: 'Blocked', head: 'preview/blocked' }),
    (error: unknown) => error instanceof GitHubError && error.kind === 'forbidden' && error.status === 403
  );

  const bad = await fake.handle(
    'POST',
    'https://api.github.com/repos/' + REPO + '/pulls',
    JSON.stringify({ title: '', head: 'x' })
  );
  assert.equal(bad.status, 422);
});

test('fake GitHub serves Actions workflows, runs, jobs, dispatches and rerun/cancel', async () => {
  const workflow = {
    id: 10,
    name: 'Deploy',
    path: '.github/workflows/deploy.yml',
    state: 'active',
    html_url: 'https://github.com/' + REPO + '/actions/workflows/deploy.yml',
  };
  const runs = [
    {
      id: 100,
      name: 'Deploy',
      workflow_id: 10,
      run_number: 5,
      event: 'workflow_dispatch',
      status: 'completed',
      conclusion: 'success',
      head_branch: 'main',
      head_sha: 'sha-main',
      html_url: 'https://github.com/' + REPO + '/actions/runs/100',
      created_at: 'c',
      updated_at: 'u',
      display_title: 'Deploy main',
    },
    {
      id: 101,
      name: 'Deploy',
      workflow_id: 10,
      run_number: 6,
      event: 'push',
      status: 'in_progress',
      conclusion: null,
      head_branch: 'preview/docs',
      head_sha: 'sha-preview',
      html_url: 'https://github.com/' + REPO + '/actions/runs/101',
      created_at: 'c2',
      updated_at: 'u2',
    },
    {
      id: 200,
      name: 'CI',
      workflow_id: 20,
      run_number: 1,
      event: 'push',
      status: 'completed',
      conclusion: 'failure',
      head_branch: 'main',
      head_sha: 'sha-main',
      html_url: 'https://github.com/' + REPO + '/actions/runs/200',
      created_at: 'c3',
      updated_at: 'u3',
    },
  ];
  const jobs = new Map([
    [
      100,
      [
        {
          id: 1001,
          name: 'build',
          status: 'completed',
          conclusion: 'success',
          started_at: 's',
          completed_at: 'e',
          html_url: 'https://github.com/' + REPO + '/actions/runs/100/job/1001',
          steps: [{ number: 1, name: 'checkout', status: 'completed', conclusion: 'success' }],
        },
      ],
    ],
  ]);
  const fake = statefulFake({
    repo: REPO,
    branch: 'main',
    files: fixture(),
    workflows: [workflow],
    workflowRuns: runs,
    workflowJobs: jobs,
  });
  const client = clientFor(fake);
  const isNotFound = (error: unknown) =>
    error instanceof GitHubError && error.kind === 'not_found' && error.status === 404;

  assert.deepEqual(await client.listWorkflows(), [
    {
      id: 10,
      name: 'Deploy',
      path: '.github/workflows/deploy.yml',
      state: 'active',
      htmlUrl: 'https://github.com/' + REPO + '/actions/workflows/deploy.yml',
    },
  ]);

  const allRuns = await client.listWorkflowRuns();
  assert.deepEqual(allRuns.map((run) => run.id), [100, 101, 200]);
  assert.equal(allRuns[0].workflowId, 10);
  assert.equal(allRuns[0].displayTitle, 'Deploy main');
  assert.deepEqual(
    (await client.listWorkflowRuns({ workflowId: 10 })).map((run) => run.id),
    [100, 101]
  );
  assert.deepEqual(
    (await client.listWorkflowRuns({ workflowId: 10, branch: 'main' })).map((run) => run.id),
    [100]
  );
  assert.deepEqual(
    (
      await client.listWorkflowRuns({ workflowId: 10, branch: 'preview/docs', event: 'push' })
    ).map((run) => run.id),
    [101]
  );
  assert.deepEqual(
    (await client.listWorkflowRuns({ perPage: 1, page: 2 })).map((run) => run.id),
    [101]
  );
  await assert.rejects(() => client.listWorkflowRuns({ workflowId: 999 }), isNotFound);

  const run = await client.getWorkflowRun(101);
  assert.equal(run.id, 101);
  assert.equal(run.status, 'in_progress');
  await assert.rejects(() => client.getWorkflowRun(999), isNotFound);

  const jobList = await client.listWorkflowRunJobs(100);
  assert.equal(jobList.length, 1);
  assert.equal(jobList[0].name, 'build');
  assert.deepEqual(jobList[0].steps, [
    { number: 1, name: 'checkout', status: 'completed', conclusion: 'success' },
  ]);
  assert.deepEqual(await client.listWorkflowRunJobs(200), []);
  await assert.rejects(() => client.listWorkflowRunJobs(999), isNotFound);

  await client.dispatchWorkflow(10, 'main', { environment: 'production' });
  assert.deepEqual(fake.workflowDispatches, [
    { workflowId: 10, ref: 'main', inputs: { environment: 'production' } },
  ]);
  await client.dispatchWorkflow('deploy.yml', 'preview/docs');
  assert.equal(fake.workflowDispatches[1].ref, 'preview/docs');
  assert.deepEqual(fake.workflowDispatches[1].inputs, {});
  await assert.rejects(() => client.dispatchWorkflow(999, 'main'), isNotFound);

  await client.rerunWorkflow(100);
  await client.cancelWorkflowRun(101);
  assert.equal(
    fake.requests.filter(
      (request: any) => request.method === 'POST' && request.url.endsWith('/actions/runs/100/rerun')
    ).length,
    1
  );
  assert.equal(
    fake.requests.filter(
      (request: any) => request.method === 'POST' && request.url.endsWith('/actions/runs/101/cancel')
    ).length,
    1
  );
  await assert.rejects(() => client.rerunWorkflow(999), isNotFound);
  await assert.rejects(() => client.cancelWorkflowRun(999), isNotFound);

  fake.workflowDispatches.length = 0;
  assert.deepEqual(fake.workflowDispatches, []);
});

test('fake GitHub serves deployments, deployment statuses, pages and latest build', async () => {
  const fake = statefulFake({
    repo: REPO,
    branch: 'main',
    files: fixture(),
    deployments: [
      {
        id: 1,
        environment: 'Production',
        ref: 'main',
        sha: 'sha-1',
        creator: { login: 'alice' },
        created_at: 'c1',
        updated_at: 'u1',
        description: 'Deploy 1',
      },
      {
        id: 2,
        environment: 'Preview',
        ref: 'pr/2',
        sha: 'sha-2',
        creator: { login: 'bob' },
        created_at: 'c2',
        updated_at: 'u2',
        description: 'Deploy 2',
        statuses: [
          {
            id: 21,
            state: 'success',
            description: 'preview ready',
            environment_url: 'https://preview.example.com',
            created_at: 'c3',
            updated_at: 'u3',
          },
        ],
      },
    ],
    deploymentStatuses: new Map([
      [
        1,
        [
          {
            id: 11,
            state: 'in_progress',
            description: 'building',
            environment_url: '',
            created_at: '2026-12-15T10:00:00Z',
            updated_at: '2026-12-15T10:00:00Z',
          },
          {
            id: 12,
            state: 'success',
            description: 'live',
            environment_url: 'https://docs.example.com',
            created_at: '2026-12-15T11:00:00Z',
            updated_at: '2026-12-15T11:00:00Z',
          },
        ],
      ],
    ]),
  });
  const client = clientFor(fake);

  const all = await client.listDeployments();
  assert.deepEqual(all.map((deployment) => deployment.id), [1, 2]);
  assert.equal(all[0].latestState, 'success');
  assert.equal(all[0].latestDescription, 'live');
  assert.equal(all[0].environmentUrl, 'https://docs.example.com');
  assert.equal(all[0].statuses.length, 2);
  assert.equal(all[1].latestState, 'success');
  assert.equal(all[1].latestDescription, 'preview ready');
  assert.equal(all[1].environmentUrl, 'https://preview.example.com');

  const production = await client.listDeployments({ environment: 'Production', perPage: 1 });
  assert.deepEqual(production.map((deployment) => deployment.id), [1]);
  const preview = await client.listDeployments({ environment: 'Preview' });
  assert.deepEqual(preview.map((deployment) => deployment.id), [2]);

  const statuses = await client.listDeploymentStatuses(1);
  assert.deepEqual(statuses.map((status) => status.state), ['in_progress', 'success']);

  fake.failNext(
    (method: string, url: string) => method === 'GET' && url.includes('/deployments/1/statuses'),
    403,
    'No deployment access'
  );
  const degraded = await client.listDeployments({ environment: 'Production' });
  assert.equal(degraded.length, 1);
  assert.deepEqual(degraded[0].statuses, []);
  assert.equal(degraded[0].latestState, '');
  assert.equal(degraded[0].latestDescription, '');
  assert.equal(degraded[0].environmentUrl, '');

  assert.equal(await client.getPagesInfo(), null);
  assert.equal(await client.getLatestPagesBuild(), null);
  fake.pages = {
    html_url: 'https://docs.example.com/',
    status: 'built',
    cname: 'docs.example.com',
    build_type: 'workflow',
    source: { branch: 'main', path: '/' },
  };
  fake.pagesBuild = {
    status: 'built',
    error: { message: '' },
    commit: 'sha-1',
    created_at: 'c4',
    updated_at: 'u4',
    duration: 100,
    url: 'https://docs.example.com/builds/latest',
  };
  assert.deepEqual(await client.getPagesInfo(), {
    htmlUrl: 'https://docs.example.com/',
    status: 'built',
    cname: 'docs.example.com',
    buildType: 'workflow',
    sourceBranch: 'main',
    sourcePath: '/',
  });
  assert.deepEqual(await client.getLatestPagesBuild(), {
    status: 'built',
    errorMessage: '',
    commit: 'sha-1',
    createdAt: 'c4',
    updatedAt: 'u4',
    duration: 100,
    url: 'https://docs.example.com/builds/latest',
  });

  fake.failNext(
    (method: string, url: string) => method === 'GET' && url.endsWith('/pages'),
    403,
    'Pages disabled'
  );
  await assert.rejects(
    () => client.getPagesInfo(),
    (error: unknown) => error instanceof GitHubError && error.kind === 'forbidden' && error.status === 403
  );

  fake.failNext(
    (method: string, url: string) => method === 'GET' && url.includes('/deployments?'),
    404,
    'Not Found'
  );
  await assert.rejects(
    () => client.listDeployments(),
    (error: unknown) => error instanceof GitHubError && error.kind === 'not_found' && error.status === 404
  );
});
