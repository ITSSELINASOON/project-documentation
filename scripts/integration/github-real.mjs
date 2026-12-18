/*
 * Opt-in real-GitHub integration test. Runs against a SEPARATE SCRATCH REPO.
 *
 *   GITHUB_INTEGRATION_TOKEN=<fine-grained token with Contents read/write on the scratch repo>
 *   GITHUB_INTEGRATION_REPO=owner/scratch-repo
 *   GITHUB_INTEGRATION_BRANCH=main   # optional
 *   node scripts/integration/github-real.mjs
 *
 * Refuses to run against the production docs repository from site.config.mjs.
 * When the token or repo is missing it prints SKIPPED and exits 0. Never prints
 * the token or auth headers. All writes stay under integration-test/<unique>/
 * and are deleted in a finally cleanup; it never force-pushes or rewrites
 * history.
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { GitHubClient, GitHubError } from '../../src/lib/editor/github.ts';
import { REPO as SITE_REPO } from '../../site.config.mjs';

const token = (process.env.GITHUB_INTEGRATION_TOKEN || '').trim();
const repo = (process.env.GITHUB_INTEGRATION_REPO || '').trim();
const branch = (process.env.GITHUB_INTEGRATION_BRANCH || 'main').trim() || 'main';
const safe = (text) => (token ? String(text).split(token).join('[redacted]') : String(text));

function log(message) {
  console.log(safe(message));
}

function fail(message) {
  console.error(safe(message));
}

if (repo && repo.toLowerCase() === SITE_REPO.toLowerCase()) {
  fail(
    'Refusing to run: GITHUB_INTEGRATION_REPO is the production docs repository (' +
      SITE_REPO +
      '). Use a separate scratch repository.'
  );
  process.exit(1);
}
if (!token || !repo) {
  log(
    'SKIPPED: set GITHUB_INTEGRATION_TOKEN and GITHUB_INTEGRATION_REPO (a separate scratch repository) to run the real GitHub integration test.'
  );
  process.exit(0);
}
if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
  fail('GITHUB_INTEGRATION_REPO must be in owner/name form.');
  process.exit(1);
}

const client = new GitHubClient({ repo, branch, token });
const stamp = new Date().toISOString().replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '');
const prefix = 'integration-test/' + stamp + '-' + Math.random().toString(36).slice(2, 8).padEnd(6, '0');
const pagePath = prefix + '/page.mdx';
const imagePath = prefix + '/images/dot.png';
const pathsToCleanup = [];

function step(name) {
  log('PASS ' + name);
}

function normalizeBase64(value) {
  return String(value).replace(/\s+/g, '');
}

async function expectConflict(action, expectedMessage, label) {
  let caught = null;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, label + ': expected a conflict but the call succeeded');
  assert.ok(caught instanceof GitHubError, label + ': expected GitHubError, got ' + (caught && caught.name));
  assert.equal(
    caught.kind,
    'conflict',
    label + ': unexpected error kind ' + caught.kind + ' (' + caught.message + ')'
  );
  assert.match(caught.message, expectedMessage, label + ': unexpected conflict message');
  return caught;
}

async function main() {
  const info = await client.ping();
  assert.equal(info.fullName.toLowerCase(), repo.toLowerCase(), 'ping returned a different repository');
  step('ping token and scratch repository access');

  const initialHead = await client.resolveHead();
  assert.ok(initialHead, 'scratch repository has no head commit on ' + branch);
  step('resolve branch head ' + branch);

  assert.equal(await client.remoteSha(pagePath), null, 'test page path unexpectedly already exists: ' + pagePath);
  assert.equal(await client.remoteSha(imagePath), null, 'test image path unexpectedly already exists: ' + imagePath);

  // 1. Create a page file.
  const initialPage =
    '---\ntitle: Real GitHub integration\n---\n\nCreated by the opt-in integration test ' + prefix + '.\n';
  pathsToCleanup.push(pagePath);
  const createResult = await client.commitFiles({
    message: 'test: create integration page ' + prefix,
    files: [{ path: pagePath, content: initialPage }],
    expectedShas: { [pagePath]: null },
    expectedHeadSha: initialHead,
  });
  assert.ok(createResult.commitSha, 'create did not return a commit sha');
  assert.notEqual(createResult.commitSha, initialHead, 'create did not advance the branch');
  assert.deepEqual(createResult.files, [pagePath], 'create did not report the written page');
  assert.equal(await client.resolveHead(), createResult.commitSha, 'branch head does not match the new commit');
  const createdCommit = await client.getCommitDetails(createResult.commitSha);
  assert.equal(createdCommit.sha, createResult.commitSha, 'commit details returned a different sha');
  assert.equal(createdCommit.parents[0], initialHead, 'create commit parent is not the previous head');
  assert.equal(createdCommit.message.trim(), 'test: create integration page ' + prefix);
  assert.ok(
    createdCommit.files.some((file) => file.filename === pagePath && file.status === 'added'),
    'create commit details do not list the added page'
  );
  const created = await client.readText(pagePath);
  assert.ok(created, 'page was not readable after create');
  assert.equal(created.text, initialPage, 'created page content did not round-trip');
  assert.equal(await client.readBlobText(created.sha), initialPage, 'readBlobText did not match the created page');
  step('create page file and commit, then read both back');

  // 2. Update the page, guarded by the sha from the create read.
  const updatedPage = initialPage + '\nUpdated content with unicode: h\u00e9llo \u4e16\u754c.\n';
  await client.commitFiles({
    message: 'test: update integration page ' + prefix,
    files: [{ path: pagePath, content: updatedPage }],
    expectedShas: { [pagePath]: created.sha },
  });
  const updated = await client.readText(pagePath);
  assert.ok(updated, 'page was not readable after update');
  assert.equal(updated.text, updatedPage, 'updated page content did not round-trip');
  assert.notEqual(updated.sha, created.sha, 'update did not change the file sha');
  step('update page file');

  // 3. Upload a binary image.
  const imageOne = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x01, 0x02, 0x03, 0x04, 0xff, 0xfe, 0x7f, 0x80,
  ]);
  pathsToCleanup.push(imagePath);
  await client.commitFiles({
    message: 'test: upload integration image ' + prefix,
    files: [{ path: imagePath, content: imageOne }],
    expectedShas: { [imagePath]: null },
  });
  const imageOneRead = await client.readBinary(imagePath);
  assert.ok(imageOneRead, 'image was not readable after upload');
  assert.equal(
    normalizeBase64(imageOneRead.base64),
    Buffer.from(imageOne).toString('base64'),
    'uploaded image bytes did not round-trip'
  );
  assert.equal(imageOneRead.size, imageOne.length, 'uploaded image size mismatch');
  step('upload binary image');

  // 4. Replace the binary image.
  const imageTwo = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x10, 0x20, 0x30, 0x40, 0xaa, 0xbb, 0xcc, 0xdd,
    0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
    0x88, 0x99,
  ]);
  await client.commitFiles({
    message: 'test: replace integration image ' + prefix,
    files: [{ path: imagePath, content: imageTwo }],
    expectedShas: { [imagePath]: imageOneRead.sha },
  });
  const imageTwoRead = await client.readBinary(imagePath);
  assert.ok(imageTwoRead, 'image was not readable after replace');
  assert.equal(
    normalizeBase64(imageTwoRead.base64),
    Buffer.from(imageTwo).toString('base64'),
    'replaced image bytes did not round-trip'
  );
  assert.equal(imageTwoRead.size, imageTwo.length, 'replaced image size mismatch');
  assert.notEqual(imageTwoRead.sha, imageOneRead.sha, 'replace did not change the image sha');
  step('replace binary image');

  // 5. Concurrent modification: read the page, let a direct client write land,
  //    then reject a guarded save prepared from the stale read.
  const beforeConcurrent = await client.readText(pagePath);
  assert.ok(beforeConcurrent, 'page was not readable before the concurrency test');
  const concurrentPage = beforeConcurrent.text + '\nUpstream direct write while the editor was open.\n';
  const concurrentResult = await client.commitFiles({
    message: 'test: simulated concurrent upstream edit ' + prefix,
    files: [{ path: pagePath, content: concurrentPage }],
    expectedShas: { [pagePath]: beforeConcurrent.sha },
  });
  const concurrentHead = concurrentResult.commitSha;

  const staleDraft = beforeConcurrent.text + '\nLocal draft that must survive the conflict.\n';
  await expectConflict(
    () =>
      client.commitFiles({
        message: 'test: stale guarded save ' + prefix,
        files: [{ path: pagePath, content: staleDraft }],
        expectedShas: { [pagePath]: beforeConcurrent.sha },
      }),
    /changed upstream on GitHub/,
    'stale expectedSha'
  );
  assert.equal(await client.resolveHead(), concurrentHead, 'rejected stale save moved the branch');
  const afterStale = await client.readText(pagePath);
  assert.ok(afterStale, 'page was not readable after the rejected stale save');
  assert.equal(afterStale.text, concurrentPage, 'rejected stale save overwrote the upstream change');
  step('reject stale expectedSha without losing the upstream edit');

  // 6. Reload/re-read after the conflict, merge the local draft, and confirm
  //    the latest local data is intact on GitHub.
  const refreshed = await client.readText(pagePath);
  assert.ok(refreshed, 'page was not readable after conflict reload');
  assert.equal(refreshed.text, concurrentPage, 're-read did not return the upstream content');
  assert.equal(refreshed.sha, afterStale.sha, 're-read sha changed unexpectedly');
  const mergedPage = refreshed.text + '\nLocal draft preserved after conflict reload.\n';
  const mergedResult = await client.commitFiles({
    message: 'test: save merged draft after conflict ' + prefix,
    files: [{ path: pagePath, content: mergedPage }],
    expectedShas: { [pagePath]: refreshed.sha },
    expectedHeadSha: concurrentHead,
  });
  const mergedHead = mergedResult.commitSha;
  assert.notEqual(mergedHead, concurrentHead, 'merged save did not advance the branch');
  const afterMerge = await client.readText(pagePath);
  assert.ok(afterMerge, 'page was not readable after the merged save');
  assert.equal(afterMerge.text, mergedPage, 'merged local data was not saved intact');

  // 7. Pinned head mismatch: fresh expectedShas, stale expectedHeadSha.
  const staleHead = concurrentHead;
  assert.notEqual(staleHead, mergedHead, 'expected the branch head to have advanced before the pin test');
  const pinnedAttempt = mergedPage + '\nThis save must be refused by the pinned head.\n';
  await expectConflict(
    () =>
      client.commitFiles({
        message: 'test: stale pinned head save ' + prefix,
        files: [{ path: pagePath, content: pinnedAttempt }],
        expectedShas: { [pagePath]: afterMerge.sha },
        expectedHeadSha: staleHead,
      }),
    /changed on GitHub since this change was prepared/,
    'stale expectedHeadSha'
  );
  step('reject stale expectedHeadSha without writing');

  // 8. Final read-back: no changes were silently lost.
  assert.equal(await client.resolveHead(), mergedHead, 'a rejected save moved the branch head');
  const finalPage = await client.readText(pagePath);
  assert.ok(finalPage, 'page was missing at final read-back');
  assert.equal(finalPage.text, mergedPage, 'final page content does not match the merged local data');
  assert.equal(finalPage.text.includes('Upstream direct write'), true, 'upstream change was lost');
  assert.equal(finalPage.text.includes('Local draft preserved after conflict reload.'), true, 'local draft was lost');
  assert.equal(finalPage.text.includes('must be refused by the pinned head'), false, 'rejected pinned-head save landed');
  const finalImage = await client.readBinary(imagePath);
  assert.ok(finalImage, 'image was missing at final read-back');
  assert.equal(
    normalizeBase64(finalImage.base64),
    Buffer.from(imageTwo).toString('base64'),
    'final image content does not match the replaced local image'
  );
  assert.equal(finalImage.sha, imageTwoRead.sha, 'final image sha changed unexpectedly');
  step('verify final page and image content with no silent data loss');

  // 9. Safe restore: read a backup of the page at its first revision and commit
  //    it back as a new guarded commit. History is preserved, not rewritten.
  const backup = await client.readTextAt(pagePath, createResult.commitSha);
  assert.ok(backup, 'earlier page revision was not readable');
  assert.equal(backup.text, initialPage, 'earlier page revision did not match the backup content');
  const restoreResult = await client.commitFiles({
    message: 'test: restore integration page revision ' + prefix,
    files: [{ path: pagePath, content: backup.text }],
    expectedShas: { [pagePath]: finalPage.sha },
    expectedHeadSha: mergedHead,
  });
  assert.notEqual(restoreResult.commitSha, mergedHead, 'restore did not advance the branch');
  assert.equal(await client.resolveHead(), restoreResult.commitSha, 'restore head mismatch');
  const restored = await client.readText(pagePath);
  assert.ok(restored, 'restored page was not readable');
  assert.equal(restored.text, initialPage, 'restored page content does not match the backup');
  const historyAtMerge = await client.readTextAt(pagePath, mergedHead);
  assert.ok(historyAtMerge, 'previous revision disappeared from history after restore');
  assert.equal(historyAtMerge.text, mergedPage, 'previous revision changed after restore');
  step('restore earlier revision as a guarded new commit without rewriting history');

  // 10. Asset delete: stale sha deletion is refused, then a guarded delete with
  //     the current sha and pinned head removes only the test image.
  await expectConflict(
    () =>
      client.commitFiles({
        message: 'test: stale guarded image delete ' + prefix,
        deletions: [imagePath],
        expectedShas: { [imagePath]: '0'.repeat(40) },
        expectedHeadSha: restoreResult.commitSha,
      }),
    /changed upstream on GitHub/,
    'stale delete expectedSha'
  );
  assert.equal(await client.remoteSha(imagePath), imageTwoRead.sha, 'rejected delete removed the image');
  assert.equal(await client.resolveHead(), restoreResult.commitSha, 'rejected delete moved the branch');
  const deleteResult = await client.commitFiles({
    message: 'test: delete integration image ' + prefix,
    deletions: [imagePath],
    expectedShas: { [imagePath]: finalImage.sha },
    expectedHeadSha: restoreResult.commitSha,
  });
  assert.deepEqual(deleteResult.deleted, [imagePath], 'delete did not report the removed image');
  assert.equal(await client.remoteSha(imagePath), null, 'guarded delete left the image behind');
  assert.equal(await client.resolveHead(), deleteResult.commitSha, 'delete head mismatch');
  const pageAfterDelete = await client.readText(pagePath);
  assert.ok(pageAfterDelete, 'page was lost while deleting the image');
  assert.equal(pageAfterDelete.text, initialPage, 'page content changed while deleting the image');
  step('delete asset with stale-sha refusal and guarded current-sha delete');
}

async function cleanup() {
  const deletions = [];
  const expectedShas = {};
  for (const path of pathsToCleanup) {
    const sha = await client.remoteSha(path);
    if (sha) {
      deletions.push(path);
      expectedShas[path] = sha;
    }
  }
  if (!deletions.length) return;
  await client.commitFiles({
    message: 'test: cleanup integration paths ' + prefix,
    deletions,
    expectedShas,
  });
  for (const path of deletions) {
    assert.equal(await client.remoteSha(path), null, 'cleanup left ' + path + ' behind');
  }
}

let failed = false;
try {
  await main();
  step('real GitHub integration flow completed against ' + repo + ' (' + branch + ')');
} catch (error) {
  failed = true;
  if (error instanceof GitHubError) {
    fail(
      'FAIL GitHubError kind=' +
        error.kind +
        ' status=' +
        error.status +
        (error.commitOutcome ? ' commitOutcome=' + error.commitOutcome : '') +
        ': ' +
        error.message
    );
  } else {
    const detail = error instanceof Error ? error.stack || error.message : String(error);
    fail('FAIL ' + detail);
  }
} finally {
  try {
    await cleanup();
    log('Cleanup finished for ' + prefix);
  } catch (error) {
    failed = true;
    const detail =
      error instanceof GitHubError
        ? 'GitHubError kind=' + error.kind + ' status=' + error.status + ': ' + error.message
        : error instanceof Error
          ? error.message
          : String(error);
    fail('FAIL cleanup for ' + prefix + ': ' + detail);
  }
}

if (failed) process.exitCode = 1;
