import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient } from '../src/lib/editor/github.ts';
import { createFakeGitHub } from '../scripts/e2e/fake-github.mjs';
import { runScheduledPublish } from '../scripts/scheduled-publish.mjs';
import { CMS_PATHS } from '../src/lib/cms/models.ts';

const REPO = 'ITSSELINASOON/project-documentation';
const PAGE = 'src/content/docs/voxelworld/scheduled.mdx';

function clientFor(fake: ReturnType<typeof createFakeGitHub>): GitHubClient {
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

function baseFilesWithQueue(entries: unknown[]) {
  const files = new Map<string, { content: string; encoding: string }>();
  files.set(PAGE, { content: '---\ntitle: Scheduled\n---\n\nOriginal.\n', encoding: 'utf8' });
  files.set(CMS_PATHS.schedule, {
    content: JSON.stringify({ version: 1, entries }, null, 2) + '\n',
    encoding: 'utf8',
  });
  return files;
}

test('scheduled publish applies a due entry with expected page SHA and removes it from the queue', async () => {
  const files = baseFilesWithQueue([]);
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files });
  const client = clientFor(fake);
  const pageSha = fake.getFile(PAGE)?.sha;
  const content = '---\ntitle: Scheduled\n---\n\nUpdated by schedule.\n';
  files.set(CMS_PATHS.schedule, {
    content:
      JSON.stringify(
        {
          version: 1,
          entries: [
            {
              id: 'sched-1',
              path: PAGE,
              content,
              message: 'docs: scheduled update',
              publishAt: '2026-01-01T00:00:00.000Z',
              createdBy: 'e2e-user',
              createdAt: '2025-12-31T00:00:00.000Z',
              expectedSha: pageSha,
            },
          ],
        },
        null,
        2
      ) + '\n',
    encoding: 'utf8',
  });
  const commitsBefore = fake.commits.length;
  const report = await runScheduledPublish(client, { now: '2026-01-01T00:05:00.000Z', log: () => undefined });
  assert.equal(report.published.length, 1);
  assert.equal(report.conflicts.length, 0);
  assert.equal(fake.getFile(PAGE)?.text, content, 'page content updated');
  assert.ok(report.published[0].commitSha, 'published entry records the page commit SHA');
  assert.ok(fake.commits.length >= commitsBefore + 2, 'page commit and queue update committed');
  const queue = JSON.parse(fake.getFile(CMS_PATHS.schedule)?.text ?? '{}');
  assert.deepEqual(queue.entries, []);
  assert.equal(fake.commits.some((commit) => commit.message === 'docs: scheduled update'), true);
});

test('scheduled publish keeps an entry and reports a conflict when the page changed since scheduling', async () => {
  const files = baseFilesWithQueue([]);
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files });
  const client = clientFor(fake);
  files.set(CMS_PATHS.schedule, {
    content:
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'sched-conflict',
            path: PAGE,
            content: '---\ntitle: Scheduled\n---\n\nScheduled overwrite.\n',
            message: 'docs: should not overwrite',
            publishAt: '2026-01-01T00:00:00.000Z',
            createdBy: 'e2e-user',
            createdAt: '2025-12-31T00:00:00.000Z',
            expectedSha: 'stale-sha-value',
          },
        ],
      }) + '\n',
    encoding: 'utf8',
  });
  const commitsBefore = fake.commits.length;
  const report = await runScheduledPublish(client, { now: '2026-01-01T00:05:00.000Z', log: () => undefined });
  assert.equal(report.conflicts.length, 1);
  assert.equal(report.published.length, 0);
  assert.equal(fake.getFile(PAGE)?.text, '---\ntitle: Scheduled\n---\n\nOriginal.\n', 'remote page was not overwritten');
  const queue = JSON.parse(fake.getFile(CMS_PATHS.schedule)?.text ?? '{}');
  assert.equal(queue.entries.length, 1);
  assert.match(String(queue.entries[0].lastError), /Page changed on GitHub/);
  assert.equal(queue.entries[0].attempts, 1);
  assert.equal(fake.commits.length, commitsBefore + 1, 'only the queue error update was committed');
  // A second run skips the errored entry instead of retrying blindly.
  const second = await runScheduledPublish(client, { now: '2026-01-01T00:20:00.000Z', log: () => undefined });
  assert.equal(second.due, 0);
});

test('scheduled publish validates scheduled content and leaves invalid entries queued with an error', async () => {
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files: baseFilesWithQueue([]) });
  const client = clientFor(fake);
  const pageSha = fake.getFile(PAGE)?.sha;
  fake.files.set(CMS_PATHS.schedule, {
    content:
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'sched-invalid',
            path: PAGE,
            content: '---\ntitle: [unclosed\n---\n\nBroken.\n',
            message: 'docs: broken scheduled content',
            publishAt: '2026-01-01T00:00:00.000Z',
            createdBy: 'e2e-user',
            createdAt: '2025-12-31T00:00:00.000Z',
            expectedSha: pageSha,
          },
        ],
      }) + '\n',
    encoding: 'utf8',
  });
  const report = await runScheduledPublish(client, { now: '2026-01-01T00:05:00.000Z', log: () => undefined });
  assert.equal(report.invalid.length + report.failed.length, 1);
  assert.equal(report.published.length, 0);
  assert.equal(fake.getFile(PAGE)?.text, '---\ntitle: Scheduled\n---\n\nOriginal.\n');
  const queue = JSON.parse(fake.getFile(CMS_PATHS.schedule)?.text ?? '{}');
  assert.match(String(queue.entries[0].lastError), /not valid|validation|YAML|Frontmatter/i);
});

test('scheduled publish recognizes already-applied content and removes the queue entry', async () => {
  const files = baseFilesWithQueue([]);
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files });
  const client = clientFor(fake);
  const pageSha = fake.getFile(PAGE)?.sha;
  files.set(CMS_PATHS.schedule, {
    content:
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'sched-applied',
            path: PAGE,
            content: '---\ntitle: Scheduled\n---\n\nOriginal.\n',
            message: 'docs: already applied',
            publishAt: '2026-01-01T00:00:00.000Z',
            createdBy: 'e2e-user',
            createdAt: '2025-12-31T00:00:00.000Z',
            expectedSha: pageSha,
          },
        ],
      }) + '\n',
    encoding: 'utf8',
  });
  const report = await runScheduledPublish(client, { now: '2026-01-01T00:05:00.000Z', log: () => undefined });
  assert.equal(report.alreadyApplied.length, 1);
  assert.equal(report.published.length, 0);
  const queue = JSON.parse(fake.getFile(CMS_PATHS.schedule)?.text ?? '{}');
  assert.deepEqual(queue.entries, []);
  assert.equal(fake.commits.some((commit) => commit.message === 'docs: already applied'), false, 'no page commit for already-applied content');
});

test('scheduled publish dry run reports work without committing', async () => {
  const files = baseFilesWithQueue([]);
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files });
  const client = clientFor(fake);
  const pageSha = fake.getFile(PAGE)?.sha;
  files.set(CMS_PATHS.schedule, {
    content:
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'sched-dry',
            path: PAGE,
            content: '---\ntitle: Scheduled\n---\n\nDry run update.\n',
            message: 'docs: dry run',
            publishAt: '2026-01-01T00:00:00.000Z',
            createdBy: 'e2e-user',
            createdAt: '2025-12-31T00:00:00.000Z',
            expectedSha: pageSha,
          },
        ],
      }) + '\n',
    encoding: 'utf8',
  });
  const commitsBefore = fake.commits.length;
  const report = await runScheduledPublish(client, { now: '2026-01-01T00:05:00.000Z', dryRun: true, log: () => undefined });
  assert.equal(report.published.length, 1);
  assert.equal(report.published[0].dryRun, true);
  assert.equal(fake.commits.length, commitsBefore);
  assert.equal(fake.getFile(PAGE)?.text, '---\ntitle: Scheduled\n---\n\nOriginal.\n');
});
