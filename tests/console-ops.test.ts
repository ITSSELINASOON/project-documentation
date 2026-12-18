import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient } from '../src/lib/editor/github.ts';
import { createFakeGitHub } from '../scripts/e2e/fake-github.mjs';
import {
  deletePages,
  deleteProjectTree,
  duplicatePages,
  executeMove,
  prepareMove,
  prepareProjectDeletion,
  removeProjectFromProjectsJson,
} from '../src/lib/console/page-ops.ts';
import { planLinkRewrites } from '../src/lib/console/link-rewrite.ts';

const REPO = 'ITSSELINASOON/project-documentation';
const CONTENT = 'src/content/docs';
const PROJECT = CONTENT + '/voxelworld';
const CONFIG = { contentRoot: CONTENT, siteBase: '/project-documentation' };
const PROJECT_CONFIG = { ...CONFIG, projectsFile: 'src/data/projects.json' };

function page(path: string, title: string, body: string): string {
  return '---\ntitle: ' + title + '\ndescription: A test page.\n---\n\n' + body + '\n';
}

function fixture() {
  const files = new Map<string, { content: string; encoding: string }>();
  files.set('src/data/projects.json', {
    content: JSON.stringify(
      [
        { slug: 'voxelworld', name: 'Voxel World', description: 'Voxel docs', accent: '#bfe97e', accentLight: '#bfe97e', order: 1 },
        { slug: 'other', name: 'Other', description: 'Other docs', accent: '#bfe97e', accentLight: '#bfe97e', order: 2, custom: true },
      ],
      null,
      2
    ) + '\n',
    encoding: 'utf8',
  });
  files.set(PROJECT + '/index.mdx', {
    content: page('index', 'Overview', 'Start with [Blocks](./blocks/) or [Guide](./guides/saving/).'),
    encoding: 'utf8',
  });
  files.set(PROJECT + '/blocks.mdx', {
    content: page('blocks', 'Blocks', '![Shot](./images/shot.png)\n\nSee [Saving](../guides/saving/).'),
    encoding: 'utf8',
  });
  files.set(PROJECT + '/guides/saving.mdx', {
    content: page('saving', 'Saving', 'Back to [Blocks](../../blocks/) and [Home](../../) and [Guides](../).'),
    encoding: 'utf8',
  });
  files.set(PROJECT + '/guides.mdx', {
    content: page('guides', 'Guides', 'Section landing page.'),
    encoding: 'utf8',
  });
  files.set(CONTENT + '/other/index.mdx', {
    content: page('index', 'Other', 'Other project page.'),
    encoding: 'utf8',
  });
  files.set(PROJECT + '/images/shot.png', { content: 'iVBORw0KGgo=', encoding: 'base64' });
  files.set(PROJECT + '/notes.txt', { content: 'keep me\n', encoding: 'utf8' });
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

test('duplicatePages checks the fresh remote tree, rewrites cross-folder links and commits once', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const before = fake.commits.length;

  await assert.rejects(
    () => duplicatePages(client, CONFIG, [{ source: PROJECT + '/blocks.mdx', target: PROJECT + '/guides.mdx' }]),
    (error: any) => error.kind === 'validation' && /already exists/.test(error.message)
  );
  await assert.rejects(
    () => duplicatePages(client, CONFIG, [{ source: PROJECT + '/blocks.mdx', target: PROJECT + '/guides/index.mdx' }]),
    (error: any) => error.kind === 'validation' && /same route/.test(error.message)
  );
  await assert.rejects(
    () => duplicatePages(client, CONFIG, [{ source: PROJECT + '/blocks.mdx', target: CONTENT + '/other/blocks.mdx' }]),
    (error: any) => error.kind === 'validation' && /inside the project folder/.test(error.message)
  );
  assert.equal(fake.commits.length, before, 'rejected duplicates write nothing');

  const result = await duplicatePages(client, CONFIG, [
    { source: PROJECT + '/blocks.mdx', target: PROJECT + '/guides/blocks-copy.mdx' },
  ]);
  assert.equal(fake.commits.length, before + 1, 'one commit per duplicate operation');
  assert.deepEqual(result.files, [PROJECT + '/guides/blocks-copy.mdx']);
  assert.equal(result.deleted.length, 0);
  const copy = fake.getFile(PROJECT + '/guides/blocks-copy.mdx');
  assert.ok(copy);
  assert.match(copy.text, /\[Saving\]\(\.\.\/saving\/\)/, 'relative page link adjusted for the new folder');
  assert.match(copy.text, /!\[Shot\]\(\.\.\/images\/shot\.png\)/, 'relative image adjusted for the new folder');
  assert.ok(fake.files.has(PROJECT + '/blocks.mdx'), 'source page is untouched');
});

test('prepareMove plans rewrites and executeMove commits once with expected SHAs for every touched file', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const prepared = await prepareMove(client, CONFIG, [
    { from: PROJECT + '/blocks.mdx', to: PROJECT + '/reference/blocks.mdx' },
  ]);
  assert.deepEqual(prepared.moves, [{ from: PROJECT + '/blocks.mdx', to: PROJECT + '/reference/blocks.mdx' }]);
  assert.ok(prepared.linkPlan.updates.length >= 3, 'inbound pages and moved page are planned');
  assert.ok(prepared.linkPlan.skipped.length === 0);

  const plan = planLinkRewrites(prepared.pages, new Map(prepared.moves.map((m) => [m.from, m.to])), CONTENT, CONFIG.siteBase);
  assert.ok(plan.inboundPages >= 2);
  assert.ok(plan.warnings.length === 0);

  // A concurrent edit to an inbound page must conflict before any write.
  const originalIndex = fake.files.get(PROJECT + '/index.mdx')!.content;
  fake.files.set(PROJECT + '/index.mdx', { content: originalIndex + '\nConcurrent edit.\n', encoding: 'utf8' });
  const commitsBeforeConflict = fake.commits.length;
  await assert.rejects(
    () => executeMove(client, prepared, true),
    (error: any) => error.kind === 'conflict'
  );
  assert.equal(fake.commits.length, commitsBeforeConflict, 'conflicting move writes nothing');
  assert.ok(fake.files.has(PROJECT + '/blocks.mdx'), 'old path remains after conflict');
  fake.files.set(PROJECT + '/index.mdx', { content: originalIndex, encoding: 'utf8' });

  // Re-prepare after restoring, then execute the real move with rewrites.
  const fresh = await prepareMove(client, CONFIG, [
    { from: PROJECT + '/blocks.mdx', to: PROJECT + '/reference/blocks.mdx' },
  ]);
  const before = fake.commits.length;
  const result = await executeMove(client, fresh, true);
  assert.equal(fake.commits.length, before + 1, 'one commit for move plus link rewrites');
  assert.equal(fake.files.has(PROJECT + '/blocks.mdx'), false);
  assert.ok(fake.files.has(PROJECT + '/reference/blocks.mdx'));
  assert.deepEqual(result.deleted, [PROJECT + '/blocks.mdx']);
  assert.ok(result.files.includes(PROJECT + '/reference/blocks.mdx'));
  assert.ok(result.files.includes(PROJECT + '/index.mdx'));
  assert.ok(result.files.includes(PROJECT + '/guides/saving.mdx'));
  assert.equal(result.rewrittenPages, result.files.length);
  const moved = fake.getFile(PROJECT + '/reference/blocks.mdx')!;
  assert.match(moved.text, /!\[Shot\]\(\.\.\/images\/shot\.png\)/);
  assert.match(moved.text, /\[Saving\]\(\.\.\/\.\.\/guides\/saving\/\)/);
  const index = fake.getFile(PROJECT + '/index.mdx')!;
  assert.match(index.text, /\[Blocks\]\(\.\/reference\/blocks\/\)/);
  const saving = fake.getFile(PROJECT + '/guides/saving.mdx')!;
  assert.match(saving.text, /\[Blocks\]\(\.\.\/\.\.\/reference\/blocks\/\)/);
  assert.match(saving.text, /\[Home\]\(\.\.\/\.\.\/\)/);
});

test('executeMove can leave links untouched when the caller declines the rewrite', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const prepared = await prepareMove(client, CONFIG, [
    { from: PROJECT + '/blocks.mdx', to: PROJECT + '/reference/blocks.mdx' },
  ]);
  const originalIndex = fake.getFile(PROJECT + '/index.mdx')!.text;
  const originalPage = fake.getFile(PROJECT + '/blocks.mdx')!.text;
  const before = fake.commits.length;
  const result = await executeMove(client, prepared, false, 'docs: move blocks without rewriting');
  assert.equal(fake.commits.length, before + 1);
  assert.deepEqual(result.files, [PROJECT + '/reference/blocks.mdx']);
  assert.equal(result.rewrittenPages, 0);
  assert.equal(fake.getFile(PROJECT + '/index.mdx')!.text, originalIndex);
  assert.equal(fake.getFile(PROJECT + '/reference/blocks.mdx')!.text, originalPage);
});

test('prepareMove validates destinations, bulk collisions and cross-project moves', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  await assert.rejects(
    () => prepareMove(client, CONFIG, [{ from: PROJECT + '/blocks.mdx', to: PROJECT + '/blocks.mdx' }]),
    (error: any) => error.kind === 'validation' && /already lives at that path/.test(error.message)
  );
  await assert.rejects(
    () => prepareMove(client, CONFIG, [{ from: PROJECT + '/blocks.mdx', to: CONTENT + '/other/blocks.mdx' }]),
    (error: any) => error.kind === 'validation' && /inside the project folder/.test(error.message)
  );
  await assert.rejects(
    () =>
      prepareMove(client, CONFIG, [
        { from: PROJECT + '/blocks.mdx', to: PROJECT + '/guides/one.mdx' },
        { from: PROJECT + '/guides/saving.mdx', to: PROJECT + '/guides/one.mdx' },
      ]),
    (error: any) => error.kind === 'validation' && /same destination/.test(error.message)
  );
  const prepared = await prepareMove(client, CONFIG, [
    { from: PROJECT + '/index.mdx', to: PROJECT + '/home.mdx' },
    { from: PROJECT + '/blocks.mdx', to: PROJECT + '/reference/blocks.mdx' },
  ]);
  assert.equal(prepared.moves.length, 2);
  assert.ok(prepared.linkPlan.updates.length > 0);
});

test('deletePages reads fresh SHAs, commits all deletions once and turns a concurrent edit into a conflict', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const blocking = [PROJECT + '/guides.mdx', PROJECT + '/blocks.mdx'];
  const before = fake.commits.length;
  const result = await deletePages(client, CONFIG, blocking);
  assert.equal(fake.commits.length, before + 1);
  assert.deepEqual([...result.deleted].sort(), [...blocking].sort());
  for (const path of blocking) assert.equal(fake.files.has(path), false);

  // Concurrent edit between the fresh listing and the commit is a conflict.
  const path = PROJECT + '/guides/saving.mdx';
  const release = fake.holdNext((method: string, url: string) => method === 'GET' && url.includes('/contents/' + path));
  const pending = deletePages(client, CONFIG, [path]);
  while (!fake.requests.some((request: any) => request.method === 'GET' && request.url.includes('/contents/' + path))) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  fake.files.set(path, { content: page('saving', 'Saving', 'Concurrent edit.'), encoding: 'utf8' });
  release();
  await assert.rejects(() => pending, (error: any) => error.kind === 'conflict');
  assert.ok(fake.files.has(path), 'conflicted delete leaves the page in place');
});

test('project deletion removes the whole folder (pages, images, other files) and list entry in one commit', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const prepared = await prepareProjectDeletion(client, PROJECT_CONFIG, 'voxelworld');
  assert.equal(prepared.pages, 4);
  assert.equal(prepared.images, 1);
  assert.equal(prepared.others, 1);
  assert.equal(prepared.files.length, 6);
  assert.ok(prepared.expectedShas['src/data/projects.json']);
  for (const file of prepared.files) assert.ok(prepared.expectedShas[file.path]);

  const before = fake.commits.length;
  const result = await deleteProjectTree(client, PROJECT_CONFIG, 'voxelworld');
  assert.equal(fake.commits.length, before + 1, 'project deletion is one commit');
  assert.equal(result.pages, 4);
  assert.equal(result.images, 1);
  assert.equal(result.others, 1);
  for (const file of prepared.files) assert.equal(fake.files.has(file.path), false, file.path);
  assert.ok(fake.files.has(CONTENT + '/other/index.mdx'), 'other projects are untouched');
  const projects = JSON.parse(fake.getFile('src/data/projects.json')!.text);
  assert.deepEqual(projects.map((entry: any) => entry.slug), ['other']);
  assert.equal(projects[0].custom, true, 'unknown entries in the project list survive');
});

test('project deletion rejects malformed project lists before writing', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const before = fake.commits.length;
  assert.throws(
    () => removeProjectFromProjectsJson('{oops', 'voxelworld'),
    (error: any) => error.kind === 'validation' && /not valid JSON/.test(error.message)
  );
  fake.files.set('src/data/projects.json', { content: '{oops', encoding: 'utf8' });
  await assert.rejects(
    () => prepareProjectDeletion(client, PROJECT_CONFIG, 'voxelworld'),
    (error: any) => error.kind === 'validation' && /not valid JSON/.test(error.message)
  );
  await assert.rejects(
    () => deleteProjectTree(client, PROJECT_CONFIG, 'voxelworld'),
    (error: any) => error.kind === 'validation' && /not valid JSON/.test(error.message)
  );
  assert.equal(fake.commits.length, before);
  assert.ok(fake.files.has(PROJECT + '/index.mdx'), 'no project files were removed');
});

test('project deletion conflicts when a project file changes before the commit', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: fixture() });
  const client = clientFor(fake);
  const notes = PROJECT + '/notes.txt';
  // Hold commitFiles' fresh expected-SHA check for one file in the project
  // folder (the directory listing is not a file GET, so the move preparation
  // has already finished by the time this request arrives).
  const release = fake.holdNext((method: string, url: string) => method === 'GET' && url.includes('/contents/' + notes));
  const commitsBefore = fake.commits.length;
  const pending = deleteProjectTree(client, PROJECT_CONFIG, 'voxelworld');
  while (!fake.requests.some((request: any) => request.method === 'GET' && request.url.includes('/contents/' + notes))) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  fake.files.set(notes, { content: 'changed concurrently\n', encoding: 'utf8' });
  release();
  await assert.rejects(
    () => pending,
    (error: any) => error.kind === 'conflict' && /changed upstream on GitHub/.test(error.message)
  );
  assert.equal(fake.commits.length, commitsBefore, 'conflicted project deletion writes no commit');
  assert.equal(fake.files.has(notes), true, 'changed file is not deleted');
  assert.ok(fake.files.has(PROJECT + '/index.mdx'), 'project pages are not deleted');
  assert.ok(fake.files.has('src/data/projects.json'), 'projects.json still lists the project');
});

test('project list removal keeps unrelated entries', () => {
  const text = removeProjectFromProjectsJson(
    JSON.stringify([{ slug: 'a' }, { slug: 'b', extra: 1 }, { name: 'no slug' }]),
    'a'
  );
  assert.deepEqual(JSON.parse(text), [{ slug: 'b', extra: 1 }, { name: 'no slug' }]);
});
