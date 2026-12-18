/*
 * Unit tests for pure publishing dashboard, scheduling and preview helpers
 * (Phases 6 & 7). All GitHub responses are plain in-memory fixtures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addScheduleEntry,
  buildPreviewStatus,
  buildPublishingDashboard,
  deploymentToHistoryEntry,
  derivePublishingState,
  describeWorkflowJob,
  dueScheduleEntries,
  failedWorkflowSteps,
  formatDurationMs,
  isDeployWorkflow,
  isPreviewDeployment,
  isPreviewWorkflow,
  isSafePreviewBranchName,
  isValidIsoTimestamp,
  mapDeploymentState,
  mapPagesBuildState,
  mapRunState,
  matchRunsToCommit,
  pagesBuildToHistoryEntry,
  pastScheduleEntries,
  removeScheduleEntry,
  runDurationMs,
  runOutcome,
  suggestPreviewBranchName,
  upcomingScheduleEntries,
  validateScheduleEntries,
  validateScheduleEntry,
  workflowRunToHistoryEntry,
} from '../src/lib/cms/publishing.ts';
import type {
  PreviewPullRequestInput,
  PublishingRunSummary,
  PreviewStatusInfo,
} from '../src/lib/cms/publishing.ts';
import type {
  DeploymentInfo,
  DeploymentStatusInfo,
  PagesBuildInfo,
  ScheduleData,
  ScheduleEntry,
  WorkflowInfo,
  WorkflowJobInfo,
  WorkflowRunInfo,
} from '../src/lib/cms/models.ts';
import type { CommitSummary } from '../src/lib/editor/github.ts';

/* -------------------------------------------------------------- fixtures */

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const COMMIT_OLD = 'c'.repeat(40);
const NOW = new Date('2026-06-01T12:00:00Z');

function makeRun(overrides: Partial<WorkflowRunInfo> = {}): WorkflowRunInfo {
  return {
    id: 1,
    name: 'Deploy site',
    workflowId: 101,
    runNumber: 1,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    branch: 'main',
    headSha: COMMIT_A,
    htmlUrl: 'https://github.com/acme/docs/actions/runs/1',
    createdAt: '2026-06-01T10:00:00Z',
    updatedAt: '2026-06-01T10:02:00Z',
    ...overrides,
  };
}

function makeStatus(overrides: Partial<DeploymentStatusInfo> = {}): DeploymentStatusInfo {
  return {
    id: 1,
    state: 'success',
    description: 'Deployed',
    environmentUrl: 'https://docs.example.com',
    createdAt: '2026-06-01T10:02:00Z',
    updatedAt: '2026-06-01T10:02:30Z',
    ...overrides,
  };
}

function makeDeployment(overrides: Partial<DeploymentInfo> = {}): DeploymentInfo {
  const statuses = overrides.statuses ?? [makeStatus()];
  return {
    id: 1,
    environment: 'github-pages',
    ref: 'main',
    sha: COMMIT_A,
    creator: 'octocat',
    createdAt: '2026-06-01T10:02:00Z',
    updatedAt: '2026-06-01T10:02:30Z',
    description: 'Deploy',
    latestState: 'success',
    latestDescription: 'Deployed to production',
    environmentUrl: 'https://docs.example.com',
    ...overrides,
    statuses,
  };
}

function makePagesBuild(overrides: Partial<PagesBuildInfo> = {}): PagesBuildInfo {
  return {
    status: 'built',
    errorMessage: '',
    commit: COMMIT_A,
    createdAt: '2026-06-01T10:01:00Z',
    updatedAt: '2026-06-01T10:01:45Z',
    duration: 45000,
    url: 'https://docs.example.com',
    ...overrides,
  };
}

function makeCommit(overrides: Partial<CommitSummary> = {}): CommitSummary {
  return {
    sha: COMMIT_A,
    message: 'docs: update guide\n\nLonger body',
    date: '2026-06-01T09:59:00Z',
    author: 'Ada',
    htmlUrl: `https://github.com/acme/docs/commit/${COMMIT_A}`,
    ...overrides,
  };
}

function makeEntry(overrides: Partial<ScheduleEntry> = {}): ScheduleEntry {
  return {
    id: 'entry-1',
    path: 'src/content/docs/guides/page.mdx',
    content: '---\ntitle: Page\n---\nBody\n',
    message: 'docs: publish scheduled page',
    publishAt: '2026-06-02T09:00:00Z',
    createdBy: 'octocat',
    createdAt: '2026-06-01T09:00:00Z',
    ...overrides,
  };
}

function makeWorkflow(overrides: Partial<WorkflowInfo> = {}): WorkflowInfo {
  return {
    id: 101,
    name: 'Deploy site',
    path: '.github/workflows/deploy.yml',
    state: 'active',
    htmlUrl: 'https://github.com/acme/docs/actions/workflows/deploy.yml',
    ...overrides,
  };
}

function makeJob(overrides: Partial<WorkflowJobInfo> = {}): WorkflowJobInfo {
  return {
    id: 501,
    name: 'build',
    status: 'completed',
    conclusion: 'failure',
    startedAt: '2026-06-01T10:00:00Z',
    completedAt: '2026-06-01T10:01:00Z',
    htmlUrl: 'https://github.com/acme/docs/actions/runs/1/job/501',
    steps: [],
    ...overrides,
  };
}

function makePr(overrides: Partial<PreviewPullRequestInput> = {}): PreviewPullRequestInput {
  return {
    number: 3,
    title: 'Add guide',
    state: 'open',
    branch: 'feature/guide',
    sha: COMMIT_A,
    htmlUrl: 'https://github.com/acme/docs/pull/3',
    createdAt: '2026-06-01T08:00:00Z',
    updatedAt: '2026-06-01T09:00:00Z',
    ...overrides,
  };
}

/* ----------------------------------------------------------- run mapping */

test('mapRunState and runOutcome cover queued, running, completed and unknown runs', () => {
  const cases: Array<[string, string | null, string, string]> = [
    ['queued', null, 'pending', 'pending'],
    ['waiting', null, 'pending', 'pending'],
    ['pending', null, 'pending', 'pending'],
    ['requested', null, 'pending', 'pending'],
    ['waiting_for_review', null, 'pending', 'pending'],
    ['in_progress', null, 'running', 'pending'],
    ['running', null, 'running', 'pending'],
    ['completed', 'success', 'success', 'success'],
    ['completed', 'failure', 'failure', 'failure'],
    ['completed', 'timed_out', 'failure', 'failure'],
    ['completed', 'startup_failure', 'failure', 'failure'],
    ['completed', 'action_required', 'failure', 'failure'],
    ['completed', 'cancelled', 'cancelled', 'cancelled'],
    ['completed', 'neutral', 'unknown', 'unknown'],
    ['completed', 'skipped', 'unknown', 'unknown'],
    ['completed', 'stale', 'unknown', 'unknown'],
    ['completed', null, 'unknown', 'unknown'],
    ['', 'success', 'success', 'success'],
    ['mystery', 'success', 'unknown', 'unknown'],
    ['in_progress', 'success', 'running', 'pending'],
  ];
  for (const [status, conclusion, expectedState, expectedOutcome] of cases) {
    const run = makeRun({ status, conclusion });
    assert.equal(mapRunState(run), expectedState, `state for ${status}/${conclusion}`);
    assert.equal(runOutcome(run), expectedOutcome, `outcome for ${status}/${conclusion}`);
  }
  assert.equal(mapRunState(makeRun({ status: ' Completed ', conclusion: 'SUCCESS' })), 'success');
  assert.equal(mapRunState(makeRun({ status: 'completed', conclusion: 'CANCELED' })), 'cancelled');
  assert.equal(mapRunState(makeRun({ status: 'QUEUED', conclusion: null })), 'pending');
});

test('runDurationMs computes wall-clock duration defensively', () => {
  assert.equal(runDurationMs(makeRun({ createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T10:02:00Z' })), 120000);
  assert.equal(
    runDurationMs(makeRun({ createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T12:00:05+02:00' })),
    5000
  );
  assert.equal(runDurationMs(makeRun({ createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T10:00:00Z' })), 0);
  // Clock skew or an in-progress run updated before createdAt clamps to zero.
  assert.equal(runDurationMs(makeRun({ createdAt: '2026-06-01T10:05:00Z', updatedAt: '2026-06-01T10:00:00Z' })), 0);
  assert.equal(runDurationMs(makeRun({ createdAt: 'not-a-date', updatedAt: '2026-06-01T10:00:00Z' })), null);
  assert.equal(runDurationMs(makeRun({ createdAt: '2026-06-01T10:00:00Z', updatedAt: '' })), null);
});

test('formatDurationMs formats ranges without locale dependence', () => {
  assert.equal(formatDurationMs(0), '0s');
  assert.equal(formatDurationMs(500), '500ms');
  assert.equal(formatDurationMs(999), '999ms');
  assert.equal(formatDurationMs(1000), '1s');
  assert.equal(formatDurationMs(65000), '1m 5s');
  assert.equal(formatDurationMs(120000), '2m');
  assert.equal(formatDurationMs(3661000), '1h 1m');
  assert.equal(formatDurationMs(7200000), '2h');
  assert.equal(formatDurationMs(null), '');
  assert.equal(formatDurationMs(undefined), '');
  assert.equal(formatDurationMs(-5), '');
  assert.equal(formatDurationMs(Number.NaN), '');
});

/* ------------------------------------------------------ workflow helpers */

test('isDeployWorkflow and isPreviewWorkflow detect names and paths case-insensitively', () => {
  assert.equal(isDeployWorkflow(makeWorkflow()), true);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'Scheduled publish', path: '.github/workflows/scheduled-publish.yml' })), true);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'Preview build', path: '.github/workflows/preview.yml' })), true);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'CI', path: '.github/workflows/github-pages.yml' })), true);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'PAGES', path: '.github/workflows/custom.yml' })), true);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'Docs release', path: '.github/workflows/publish-docs.yml' })), true);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'CI', path: '.github/workflows/ci.yml' })), false);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'CMS automation', path: '.github/workflows/cms-automation.yml' })), false);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: '', path: '' })), false);
  assert.equal(isDeployWorkflow(makeRun({ name: 'Deploy site' })), true);
  assert.equal(isDeployWorkflow(makeRun({ name: 'CI' })), false);
  // Display titles are commit/PR titles, never workflow identities.
  assert.equal(isDeployWorkflow(makeRun({ name: 'CI', displayTitle: 'Deploy docs fix' })), false);

  // Custom patterns replace the defaults.
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'Deploy site' }), ['release']), false);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'Release docs', path: '.github/workflows/release.yml' }), ['release']), true);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'Deploy site' }), [/^deploy site$/i]), true);
  assert.equal(isDeployWorkflow(makeWorkflow({ name: 'Deploy site' }), [/release/]), false);

  assert.equal(isPreviewWorkflow(makeWorkflow({ name: 'Preview build' })), true);
  assert.equal(isPreviewWorkflow(makeWorkflow({ name: 'Deploy site' })), false);
  assert.equal(isPreviewWorkflow(makeRun({ name: 'PR PREVIEW' })), true);
  assert.equal(isPreviewWorkflow(makeWorkflow({ name: 'Build', path: '.github/workflows/preview-pr.yml' })), true);
  assert.equal(isPreviewWorkflow(makeWorkflow({ name: 'Preview' }), ['sandbox']), false);
  assert.equal(isPreviewWorkflow(makeWorkflow({ name: 'Sandbox build' }), ['sandbox']), true);
});

test('matchRunsToCommit filters by exact head SHA and preserves order', () => {
  const first = makeRun({ id: 1, headSha: COMMIT_A });
  const second = makeRun({ id: 2, headSha: COMMIT_B });
  const third = makeRun({ id: 3, headSha: COMMIT_A.toUpperCase() });
  const short = makeRun({ id: 4, headSha: COMMIT_A.slice(0, 7) });
  const matched = matchRunsToCommit([first, second, third, short], COMMIT_A);
  assert.deepEqual(matched.map((run) => run.id), [1, 3]);
  assert.deepEqual(matchRunsToCommit([first], ''), []);
  assert.deepEqual(matchRunsToCommit([first], '   '), []);
  assert.deepEqual(matchRunsToCommit([], COMMIT_A), []);
  assert.deepEqual(matchRunsToCommit([first], COMMIT_A.slice(0, 7)), []);
});

/* -------------------------------------------------------------- history */

test('workflowRunToHistoryEntry maps run fields without inventing data', () => {
  const run = makeRun({
    id: 42,
    runNumber: 7,
    name: 'Deploy site',
    status: 'completed',
    conclusion: 'success',
    headSha: COMMIT_A,
    branch: 'main',
    event: 'push',
    displayTitle: 'Update guide',
    htmlUrl: 'https://github.com/acme/docs/actions/runs/42',
    createdAt: '2026-06-01T10:00:00Z',
    updatedAt: '2026-06-01T10:05:00Z',
  });
  assert.deepEqual(workflowRunToHistoryEntry(run), {
    id: 'run-42',
    kind: 'run',
    title: 'Deploy site',
    sha: COMMIT_A,
    state: 'completed',
    conclusion: 'success',
    at: '2026-06-01T10:05:00Z',
    url: 'https://github.com/acme/docs/actions/runs/42',
    detail: 'Run #7 · on main · via push · Update guide',
  });

  const minimal = workflowRunToHistoryEntry(
    makeRun({
      id: 9,
      name: '',
      runNumber: 0,
      branch: '',
      event: '',
      conclusion: null,
      htmlUrl: '',
      createdAt: '2026-06-01T10:00:00Z',
      updatedAt: '',
    })
  );
  assert.equal(minimal.id, 'run-9');
  assert.equal(minimal.title, 'Workflow run');
  assert.equal(minimal.conclusion, '');
  assert.equal(minimal.at, '2026-06-01T10:00:00Z');
  assert.equal('url' in minimal, false);
  assert.equal('detail' in minimal, false);
});

test('deploymentToHistoryEntry and pagesBuildToHistoryEntry describe source data only', () => {
  const deployment = makeDeployment({
    id: 12,
    environment: 'github-pages',
    ref: 'main',
    sha: COMMIT_A,
    creator: 'octocat',
    latestState: 'success',
    latestDescription: 'Deployed to production',
    environmentUrl: 'https://docs.example.com',
    updatedAt: '2026-06-01T10:03:00Z',
  });
  assert.deepEqual(deploymentToHistoryEntry(deployment), {
    id: 'deployment-12',
    kind: 'deployment',
    title: 'Deployment to github-pages',
    sha: COMMIT_A,
    state: 'success',
    conclusion: '',
    at: '2026-06-01T10:03:00Z',
    url: 'https://docs.example.com',
    detail: 'Ref main · by octocat · Deployed to production',
  });

  // Falls back to the newest status's environment URL when the deployment has none.
  const fallbackDeployment = makeDeployment({
    id: 13,
    environment: '',
    ref: '',
    creator: '',
    description: '',
    latestDescription: '',
    latestState: '',
    environmentUrl: '',
    statuses: [
      makeStatus({ id: 1, state: 'failure', environmentUrl: 'https://old.example.com', updatedAt: '2026-06-01T10:00:00Z' }),
      makeStatus({ id: 2, state: 'success', environmentUrl: 'https://new.example.com', updatedAt: '2026-06-01T10:05:00Z' }),
    ],
  });
  const fallbackEntry = deploymentToHistoryEntry(fallbackDeployment);
  assert.equal(fallbackEntry.title, 'Deployment');
  assert.equal(fallbackEntry.url, 'https://new.example.com');
  assert.equal(fallbackEntry.state, 'success');
  assert.equal('detail' in fallbackEntry, false);

  const build = makePagesBuild({
    status: 'errored',
    errorMessage: 'Build failed: broken link',
    commit: COMMIT_B,
    createdAt: '2026-06-01T09:00:00Z',
    updatedAt: '2026-06-01T09:01:05Z',
    duration: 65000,
    url: 'https://docs.example.com',
  });
  assert.deepEqual(pagesBuildToHistoryEntry(build), {
    id: `pages-build-${COMMIT_B}-2026-06-01T09:00:00Z`,
    kind: 'pages-build',
    title: 'GitHub Pages build',
    sha: COMMIT_B,
    state: 'errored',
    conclusion: '',
    at: '2026-06-01T09:01:05Z',
    url: 'https://docs.example.com',
    detail: 'Error: Build failed: broken link · Duration 1m 5s',
  });

  const plainBuild = pagesBuildToHistoryEntry(
    makePagesBuild({ status: 'building', commit: '', createdAt: '', updatedAt: '', duration: 0, url: '' })
  );
  assert.equal(plainBuild.id, 'pages-build-unknown-unknown');
  assert.equal('url' in plainBuild, false);
  assert.equal('detail' in plainBuild, false);
});

/* ------------------------------------------------- derivePublishingState */

const STATE_BASE = {
  runs: [] as WorkflowRunInfo[],
  deployments: [] as DeploymentInfo[],
  pagesBuild: null as PagesBuildInfo | null,
  commit: { sha: COMMIT_A, at: '2026-06-01T09:59:00Z' },
};

test('local draft states take precedence over commit and deployment state', () => {
  const successful = makeDeployment({ id: 3, sha: COMMIT_A, latestState: 'success' });
  const unsaved = derivePublishingState({
    ...STATE_BASE,
    draft: 'unsaved',
    runs: [makeRun({ headSha: COMMIT_A })],
    deployments: [successful],
  });
  assert.equal(unsaved.state, 'local-draft');
  assert.equal(unsaved.label, 'Unsaved local changes');
  assert.match(unsaved.detail, /unsaved changes/i);
  assert.equal(unsaved.lastSuccessfulDeployment?.id, 3);
  assert.equal(unsaved.history.length, 2);

  const saved = derivePublishingState({
    ...STATE_BASE,
    draft: 'saved',
    runs: [makeRun({ headSha: COMMIT_A, status: 'completed', conclusion: 'failure' })],
    deployments: [successful],
  });
  assert.equal(saved.state, 'saved-draft');
  assert.equal(saved.label, 'Saved local draft');
  assert.match(saved.detail, /not yet committed/i);

  // draft: 'none' or omitted proceeds to commit state.
  const none = derivePublishingState({ ...STATE_BASE, draft: 'none', deployments: [successful] });
  assert.equal(none.state, 'published');
  const omitted = derivePublishingState({ ...STATE_BASE, deployments: [successful] });
  assert.equal(omitted.state, 'published');
});

test('missing commit information yields unknown state', () => {
  for (const commit of [null, undefined, { sha: '' }, { sha: '   ' }]) {
    const result = derivePublishingState({
      draft: 'none',
      commit,
      runs: [makeRun({ headSha: COMMIT_A })],
      deployments: [makeDeployment({ latestState: 'success' })],
      pagesBuild: makePagesBuild(),
    });
    assert.equal(result.state, 'unknown');
    assert.equal(result.label, 'Publishing status unknown');
    assert.match(result.detail, /No commit information is available/);
    assert.equal(result.history.length >= 2, true);
    assert.equal(result.lastBuild?.status, 'built');
    assert.equal(result.lastDeployRun, undefined);
    assert.equal(result.activeRun, undefined);
    assert.equal(result.deployedSha, makeDeployment().sha);
  }
});

test('committed fallback is explicit when no deployment runs or Pages build are visible', () => {
  const empty = derivePublishingState({ ...STATE_BASE });
  assert.equal(empty.state, 'committed');
  assert.equal(empty.label, 'Committed to GitHub');
  assert.equal(empty.detail, 'No deployment workflow runs visible (token may lack Actions read permission or no run yet).');
  assert.deepEqual(empty.history, []);
  assert.equal(empty.lastBuild, null);
  assert.equal(empty.lastDeployRun, undefined);
  assert.equal(empty.activeRun, undefined);
  assert.equal(empty.failedRun, undefined);
  assert.equal(empty.deployedSha, undefined);
  assert.equal('activeRun' in empty, false);
  assert.equal('failedRun' in empty, false);

  // Only non-deploy workflows (CI) are visible: same fallback.
  const ciOnly = derivePublishingState({
    ...STATE_BASE,
    runs: [makeRun({ name: 'CI', workflowId: 103, status: 'completed', conclusion: 'failure' })],
  });
  assert.equal(ciOnly.state, 'committed');
  assert.equal(ciOnly.detail, 'No deployment workflow runs visible (token may lack Actions read permission or no run yet).');
  assert.equal(ciOnly.failedRun, undefined);
  assert.deepEqual(ciOnly.history, []);

  // Runs and pages builds for another commit do not describe this commit.
  const otherCommit = derivePublishingState({
    ...STATE_BASE,
    runs: [makeRun({ headSha: COMMIT_B, status: 'completed', conclusion: 'success' })],
    pagesBuild: makePagesBuild({ commit: COMMIT_B }),
  });
  assert.equal(otherCommit.state, 'committed');
  assert.equal(otherCommit.detail, 'No deployment workflow runs visible (token may lack Actions read permission or no run yet).');
  assert.equal(otherCommit.lastBuild?.commit, COMMIT_B);
  assert.equal(otherCommit.lastDeployRun, undefined);
  assert.equal(otherCommit.history.length, 2); // deploy run + pages build from other commit remain in history
});

test('queued and running deploy runs map to build-pending and building', () => {
  const queuedRun = makeRun({ id: 21, runNumber: 4, status: 'queued', conclusion: null, branch: 'main' });
  const queued = derivePublishingState({ ...STATE_BASE, runs: [queuedRun] });
  assert.equal(queued.state, 'build-pending');
  assert.equal(queued.label, 'Deployment queued');
  assert.equal(queued.activeRun?.id, 21);
  assert.equal(queued.lastDeployRun?.id, 21);
  assert.equal(queued.detail, 'Deployment workflow "Deploy site" (run #4) is queued on main.');

  const runningRun = makeRun({ id: 22, runNumber: 5, status: 'in_progress', conclusion: null, branch: 'main' });
  const running = derivePublishingState({ ...STATE_BASE, runs: [runningRun] });
  assert.equal(running.state, 'building');
  assert.equal(running.label, 'Building & deploying');
  assert.equal(running.activeRun?.id, 22);
  assert.equal(running.detail, 'Deployment workflow "Deploy site" (run #5) is running on main.');

  // A newer queued re-run does not hide an older run that is actively running.
  const both = derivePublishingState({
    ...STATE_BASE,
    runs: [
      makeRun({ id: 23, createdAt: '2026-06-01T11:10:00Z', updatedAt: '2026-06-01T11:10:00Z', status: 'queued', conclusion: null }),
      makeRun({ id: 22, createdAt: '2026-06-01T11:00:00Z', updatedAt: '2026-06-01T11:00:30Z', status: 'in_progress', conclusion: null }),
    ],
  });
  assert.equal(both.state, 'building');
  assert.equal(both.activeRun?.id, 22);
  assert.equal(both.lastDeployRun?.id, 23, 'lastDeployRun is the newest deploy run for the commit');

  // Pages build states without deployment data.
  const pagesQueued = derivePublishingState({ ...STATE_BASE, pagesBuild: makePagesBuild({ status: 'queued' }) });
  assert.equal(pagesQueued.state, 'build-pending');
  assert.equal(pagesQueued.label, 'GitHub Pages build queued');
  const pagesBuilding = derivePublishingState({ ...STATE_BASE, pagesBuild: makePagesBuild({ status: 'building' }) });
  assert.equal(pagesBuilding.state, 'building');
  assert.equal(pagesBuilding.label, 'Building GitHub Pages');
});

test('failed deploy runs, deployments and Pages builds map to build-failed', () => {
  const failedRun = makeRun({ id: 31, runNumber: 6, status: 'completed', conclusion: 'failure' });
  const failure = derivePublishingState({ ...STATE_BASE, runs: [failedRun] });
  assert.equal(failure.state, 'build-failed');
  assert.equal(failure.label, 'Build or deployment failed');
  assert.equal(failure.failedRun?.id, 31);
  assert.equal(failure.detail, 'Deployment workflow "Deploy site" (run #6) failed (failure).');
  assert.equal(failure.deployedSha, undefined);

  // The latest completed run decides, even when an older run succeeded.
  const latestSuccess = derivePublishingState({
    ...STATE_BASE,
    runs: [
      makeRun({ id: 33, createdAt: '2026-06-01T11:00:00Z', updatedAt: '2026-06-01T11:01:00Z', conclusion: 'success' }),
      makeRun({ id: 32, createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T10:01:00Z', conclusion: 'failure' }),
    ],
  });
  assert.equal(latestSuccess.state, 'build-success');
  assert.equal(latestSuccess.failedRun, undefined);

  const olderSuccessNewerFailure = derivePublishingState({
    ...STATE_BASE,
    runs: [
      makeRun({ id: 35, createdAt: '2026-06-01T11:00:00Z', updatedAt: '2026-06-01T11:01:00Z', conclusion: 'timed_out' }),
      makeRun({ id: 34, createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T10:01:00Z', conclusion: 'success' }),
    ],
  });
  assert.equal(olderSuccessNewerFailure.state, 'build-failed');
  assert.equal(olderSuccessNewerFailure.failedRun?.id, 35);

  // Deployment failure/error without a failed run.
  for (const state of ['failure', 'error']) {
    const failedDeployment = derivePublishingState({
      ...STATE_BASE,
      runs: [makeRun({ id: 36, conclusion: 'success' })],
      deployments: [makeDeployment({ id: 7, latestState: state, latestDescription: 'Deploy pages failed' })],
    });
    assert.equal(failedDeployment.state, 'build-failed');
    assert.equal(failedDeployment.label, 'Deployment failed');
    assert.equal(failedDeployment.failedDeployment?.id, 7);
    assert.equal(failedDeployment.failedRun, undefined);
    assert.match(failedDeployment.detail, /Deployment to github-pages failed: Deploy pages failed/);
  }

  // A failed run and a failed deployment are both reported.
  const bothFailed = derivePublishingState({
    ...STATE_BASE,
    runs: [failedRun],
    deployments: [makeDeployment({ id: 8, latestState: 'failure' })],
  });
  assert.equal(bothFailed.failedRun?.id, 31);
  assert.equal(bothFailed.failedDeployment?.id, 8);

  // Pages build error without runs or deployments.
  const pagesError = derivePublishingState({
    ...STATE_BASE,
    pagesBuild: makePagesBuild({ status: 'errored', errorMessage: 'Broken internal link' }),
  });
  assert.equal(pagesError.state, 'build-failed');
  assert.equal(pagesError.label, 'GitHub Pages build failed');
  assert.equal(pagesError.detail, 'GitHub Pages build failed: Broken internal link');
});

test('successful deployments map to published and record the deployed SHA', () => {
  const deployment = makeDeployment({
    id: 41,
    environment: 'github-pages',
    sha: COMMIT_A,
    latestState: 'success',
    updatedAt: '2026-06-01T10:03:00Z',
  });
  const result = derivePublishingState({
    ...STATE_BASE,
    runs: [makeRun({ id: 40, status: 'completed', conclusion: 'success' })],
    deployments: [deployment],
  });
  assert.equal(result.state, 'published');
  assert.equal(result.label, 'Published');
  assert.equal(result.deployedSha, COMMIT_A);
  assert.equal(result.lastSuccessfulDeployment?.id, 41);
  assert.equal(result.detail, 'Deployment to github-pages succeeded (2026-06-01T10:03:00Z).');

  // Deployment success is enough even without Actions runs or pages build info.
  const noRuns = derivePublishingState({ ...STATE_BASE, deployments: [deployment] });
  assert.equal(noRuns.state, 'published');
  assert.equal(noRuns.lastDeployRun, undefined);

  // Even when the workflow run was cancelled, an existing successful deployment for the commit wins.
  const cancelledWithDeployment = derivePublishingState({
    ...STATE_BASE,
    runs: [makeRun({ status: 'completed', conclusion: 'cancelled' })],
    deployments: [deployment],
  });
  assert.equal(cancelledWithDeployment.state, 'published');

  // latestState unknown falls back to the newest status entry.
  const statusFallback = derivePublishingState({
    ...STATE_BASE,
    deployments: [
      makeDeployment({
        id: 42,
        latestState: 'mystery',
        environmentUrl: '',
        statuses: [
          makeStatus({ id: 1, state: 'failure', updatedAt: '2026-06-01T10:00:00Z' }),
          makeStatus({ id: 2, state: 'success', updatedAt: '2026-06-01T10:05:00Z', environmentUrl: 'https://docs.example.com' }),
        ],
      }),
    ],
  });
  assert.equal(statusFallback.state, 'published');
  assert.equal(statusFallback.lastSuccessfulDeployment?.id, 42);
});

test('run success without a deployment status maps to build-success', () => {
  const runSuccess = derivePublishingState({ ...STATE_BASE, runs: [makeRun({ id: 51, runNumber: 9 })] });
  assert.equal(runSuccess.state, 'build-success');
  assert.equal(runSuccess.label, 'Build succeeded');
  assert.equal(
    runSuccess.detail,
    'Deployment workflow "Deploy site" (run #9) succeeded; no deployment status was reported for this commit.'
  );
  assert.equal(runSuccess.deployedSha, undefined);

  const pagesSuccess = derivePublishingState({
    ...STATE_BASE,
    pagesBuild: makePagesBuild({ status: 'built', commit: COMMIT_A }),
  });
  assert.equal(pagesSuccess.state, 'build-success');
  assert.equal(pagesSuccess.detail, 'GitHub Pages build succeeded; no deployment status was reported for this commit.');
  assert.equal(pagesSuccess.deployedSha, COMMIT_A);

  // A successful pages build does not override a deployment's more specific status.
  const withDeployment = derivePublishingState({
    ...STATE_BASE,
    pagesBuild: makePagesBuild({ status: 'built', commit: COMMIT_A }),
    deployments: [makeDeployment({ id: 52, latestState: 'success' })],
  });
  assert.equal(withDeployment.state, 'published');
});

test('cancelled and unknown run outcomes are handled without pretending success or failure', () => {
  const cancelled = derivePublishingState({
    ...STATE_BASE,
    runs: [makeRun({ id: 61, runNumber: 3, status: 'completed', conclusion: 'cancelled' })],
  });
  assert.equal(cancelled.state, 'committed');
  assert.equal(cancelled.label, 'Deployment cancelled');
  assert.equal(
    cancelled.detail,
    'The latest deployment workflow run "Deploy site" (run #3) was cancelled; this commit is not marked as published.'
  );
  assert.equal(cancelled.failedRun, undefined);
  assert.equal(cancelled.deployedSha, undefined);

  // A newer queued re-run restores pending state after a cancelled run.
  const retried = derivePublishingState({
    ...STATE_BASE,
    runs: [
      makeRun({ id: 62, createdAt: '2026-06-01T11:00:00Z', updatedAt: '2026-06-01T11:00:00Z', status: 'queued', conclusion: null }),
      makeRun({ id: 61, createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T10:01:00Z', status: 'completed', conclusion: 'cancelled' }),
    ],
  });
  assert.equal(retried.state, 'build-pending');
  assert.equal(retried.activeRun?.id, 62);

  const skipped = derivePublishingState({
    ...STATE_BASE,
    runs: [makeRun({ id: 63, runNumber: 8, status: 'completed', conclusion: 'skipped' })],
  });
  assert.equal(skipped.state, 'unknown');
  assert.equal(skipped.label, 'Deployment outcome unknown');
  assert.equal(skipped.detail, 'Deployment workflow "Deploy site" (run #8) completed with conclusion "skipped".');
  assert.equal(skipped.failedRun, undefined);

  const noConclusion = derivePublishingState({
    ...STATE_BASE,
    runs: [makeRun({ id: 64, runNumber: 9, status: 'completed', conclusion: null })],
  });
  assert.equal(noConclusion.state, 'unknown');
  assert.equal(noConclusion.detail, 'Deployment workflow "Deploy site" (run #9) completed without a reported conclusion.');
});

test('inactive deployments and pages-build-only edge cases are explicit', () => {
  const inactive = derivePublishingState({
    ...STATE_BASE,
    deployments: [makeDeployment({ id: 71, environment: 'github-pages', latestState: 'inactive' })],
  });
  assert.equal(inactive.state, 'committed');
  assert.equal(inactive.label, 'Deployment inactive');
  assert.equal(inactive.detail, 'The latest deployment to github-pages is inactive; this commit is not currently deployed.');

  // An unrecognized pages build status is not treated as success.
  const unknownPages = derivePublishingState({
    ...STATE_BASE,
    pagesBuild: makePagesBuild({ status: 'mystery' }),
  });
  assert.equal(unknownPages.state, 'committed');
  assert.equal(unknownPages.detail, 'The commit is on GitHub but no successful deployment has been reported yet.');
});

test('deploy workflow IDs filter candidates while preview deployments stay out of production state', () => {
  const customRun = makeRun({ id: 81, name: 'Release site', workflowId: 9, headSha: COMMIT_A, conclusion: 'success' });
  const auto = derivePublishingState({ ...STATE_BASE, runs: [customRun] });
  assert.equal(auto.state, 'committed');
  assert.equal(auto.lastDeployRun, undefined);

  const explicit = derivePublishingState({ ...STATE_BASE, runs: [customRun], deployWorkflowIds: [9] });
  assert.equal(explicit.state, 'build-success');
  assert.equal(explicit.lastDeployRun?.id, 81);

  const explicitString = derivePublishingState({ ...STATE_BASE, runs: [customRun], deployWorkflowIds: ['9'] });
  assert.equal(explicitString.lastDeployRun?.id, 81);

  // When runs lack workflowId, explicit IDs fall back to name-based deploy detection.
  const namelessId = makeRun({ id: 82, name: 'Deploy site', workflowId: undefined, conclusion: 'success' });
  const fallback = derivePublishingState({ ...STATE_BASE, runs: [namelessId], deployWorkflowIds: [999] });
  assert.equal(fallback.state, 'build-success');
  assert.equal(fallback.lastDeployRun?.id, 82);

  const previewOnlyRun = derivePublishingState({
    ...STATE_BASE,
    runs: [makeRun({ id: 85, name: 'Preview build', workflowId: 102, headSha: COMMIT_A, conclusion: 'success' })],
  });
  assert.equal(previewOnlyRun.state, 'committed');
  assert.equal(previewOnlyRun.lastDeployRun, undefined);
  assert.equal(previewOnlyRun.detail, 'No deployment workflow runs visible (token may lack Actions read permission or no run yet).');
  assert.deepEqual(previewOnlyRun.history, []);

  // Explicitly listing a preview workflow ID opts it in as the caller's deploy workflow.
  const explicitPreview = derivePublishingState({
    ...STATE_BASE,
    runs: [makeRun({ id: 86, name: 'Preview build', workflowId: 102, headSha: COMMIT_A, conclusion: 'success' })],
    deployWorkflowIds: [102],
  });
  assert.equal(explicitPreview.state, 'build-success');
  assert.equal(explicitPreview.lastDeployRun?.id, 86);

  // Preview deployments never make the production site look published or failed.
  const previewOnly = derivePublishingState({
    ...STATE_BASE,
    deployments: [makeDeployment({ id: 83, environment: 'preview-pr-3', latestState: 'success', sha: COMMIT_A })],
  });
  assert.equal(previewOnly.state, 'committed');
  assert.equal(previewOnly.deployedSha, undefined);
  assert.equal(previewOnly.lastSuccessfulDeployment, undefined);
  assert.deepEqual(previewOnly.history, []);

  const previewFailed = derivePublishingState({
    ...STATE_BASE,
    deployments: [makeDeployment({ id: 84, environment: 'Preview', latestState: 'failure', sha: COMMIT_A })],
  });
  assert.equal(previewFailed.state, 'committed');
  assert.equal(previewFailed.failedDeployment, undefined);
  assert.equal(isPreviewDeployment(makeDeployment({ environment: 'preview-pr-3' })), true);
  assert.equal(isPreviewDeployment(makeDeployment({ environment: 'Preview' })), true);
  assert.equal(isPreviewDeployment(makeDeployment({ environment: 'pr-12' })), true);
  assert.equal(isPreviewDeployment(makeDeployment({ environment: 'github-pages' })), false);
});

test('last successful and failed deployments are chosen per state across commits', () => {
  const oldSuccess = makeDeployment({
    id: 91,
    sha: COMMIT_OLD,
    latestState: 'success',
    updatedAt: '2026-05-01T10:00:00Z',
    createdAt: '2026-05-01T10:00:00Z',
  });
  const newerFailure = makeDeployment({
    id: 92,
    sha: COMMIT_B,
    latestState: 'failure',
    updatedAt: '2026-05-20T10:00:00Z',
    createdAt: '2026-05-20T10:00:00Z',
  });
  const newestFailure = makeDeployment({
    id: 93,
    sha: COMMIT_OLD,
    latestState: 'error',
    updatedAt: '2026-05-25T10:00:00Z',
    createdAt: '2026-05-25T10:00:00Z',
  });
  const result = derivePublishingState({
    ...STATE_BASE,
    runs: [],
    deployments: [newerFailure, oldSuccess, newestFailure],
  });
  assert.equal(result.lastSuccessfulDeployment?.id, 91);
  assert.equal(result.lastFailedDeployment?.id, 93);
  assert.equal(result.deployedSha, COMMIT_OLD);
  assert.equal(result.state, 'committed');
  // History is newest first across deployments.
  assert.deepEqual(result.history.map((entry) => entry.id), ['deployment-93', 'deployment-92', 'deployment-91']);
});

test('mapDeploymentState and mapPagesBuildState normalize source states', () => {
  assert.equal(mapDeploymentState('success'), 'success');
  assert.equal(mapDeploymentState('SUCCESS'), 'success');
  assert.equal(mapDeploymentState('in_progress'), 'in_progress');
  assert.equal(mapDeploymentState('queued'), 'queued');
  assert.equal(mapDeploymentState('pending'), 'queued');
  assert.equal(mapDeploymentState('failure'), 'failure');
  assert.equal(mapDeploymentState('error'), 'failure');
  assert.equal(mapDeploymentState('inactive'), 'inactive');
  assert.equal(mapDeploymentState(''), 'unknown');
  assert.equal(mapDeploymentState('weird'), 'unknown');

  assert.equal(mapPagesBuildState('built'), 'success');
  assert.equal(mapPagesBuildState('building'), 'building');
  assert.equal(mapPagesBuildState('queued'), 'pending');
  assert.equal(mapPagesBuildState('errored'), 'failure');
  assert.equal(mapPagesBuildState(''), 'unknown');
});

test('derived history is sorted newest first and excludes non-publishing items', () => {
  const deployRun = makeRun({
    id: 101,
    name: 'Deploy site',
    createdAt: '2026-06-01T10:00:00Z',
    updatedAt: '2026-06-01T10:02:30Z',
  });
  const ciRun = makeRun({
    id: 102,
    name: 'CI',
    workflowId: 103,
    createdAt: '2026-06-01T11:30:00Z',
    updatedAt: '2026-06-01T11:35:00Z',
    conclusion: 'failure',
  });
  const productionDeployment = makeDeployment({
    id: 103,
    environment: 'github-pages',
    updatedAt: '2026-06-01T10:03:00Z',
    createdAt: '2026-06-01T10:02:00Z',
  });
  const previewDeployment = makeDeployment({
    id: 104,
    environment: 'preview-pr-5',
    updatedAt: '2026-06-01T11:00:00Z',
    createdAt: '2026-06-01T11:00:00Z',
  });
  const pagesBuild = makePagesBuild({
    createdAt: '2026-06-01T10:01:00Z',
    updatedAt: '2026-06-01T10:01:45Z',
  });
  const result = derivePublishingState({
    ...STATE_BASE,
    runs: [ciRun, deployRun],
    deployments: [productionDeployment, previewDeployment],
    pagesBuild,
  });
  assert.deepEqual(result.history.map((entry) => entry.id), [
    'deployment-103',
    'run-101',
    `pages-build-${COMMIT_A}-2026-06-01T10:01:00Z`,
  ]);
  assert.deepEqual(result.history.map((entry) => entry.kind), ['deployment', 'run', 'pages-build']);

  // Equal timestamps keep run → deployment → pages-build insertion order.
  const tied = derivePublishingState({
    ...STATE_BASE,
    runs: [makeRun({ id: 111, updatedAt: '2026-06-01T10:00:00Z', createdAt: '2026-06-01T10:00:00Z' })],
    deployments: [makeDeployment({ id: 112, updatedAt: '2026-06-01T10:00:00Z', createdAt: '2026-06-01T10:00:00Z' })],
    pagesBuild: makePagesBuild({ createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T10:00:00Z' }),
  });
  assert.deepEqual(tied.history.map((entry) => entry.kind), ['run', 'deployment', 'pages-build']);
});

/* -------------------------------------------------------- workflow jobs */

test('describeWorkflowJob summarizes failed steps without fabricating logs', () => {
  const singleStep = makeJob({
    steps: [
      { number: 1, name: 'Check out', status: 'completed', conclusion: 'success' },
      { number: 2, name: 'Test', status: 'completed', conclusion: 'failure' },
    ],
  });
  assert.deepEqual(failedWorkflowSteps(singleStep).map((step) => step.name), ['Test']);
  assert.equal(describeWorkflowJob(singleStep), 'Job "build" failed (failure) at step "Test".');

  const multipleSteps = makeJob({
    conclusion: 'timed_out',
    steps: [
      { number: 1, name: 'Install', status: 'completed', conclusion: 'failure' },
      { number: 2, name: 'Build', status: 'completed', conclusion: 'success' },
      { number: 3, name: 'Deploy', status: 'completed', conclusion: 'timed_out' },
    ],
  });
  assert.equal(describeWorkflowJob(multipleSteps), 'Job "build" failed (timed_out) at steps "Install", "Deploy".');

  const failedNoSteps = makeJob({ steps: [] });
  assert.equal(describeWorkflowJob(failedNoSteps), 'Job "build" failed (failure); no failed step details were reported.');

  const unnamedFailedStep = makeJob({
    steps: [{ number: 4, name: '', status: 'completed', conclusion: 'startup_failure' }],
  });
  assert.equal(describeWorkflowJob(unnamedFailedStep), 'Job "build" failed (failure) at step "Step 4".');
});

test('describeWorkflowJob covers success, cancellation, pending and unknown jobs', () => {
  assert.equal(describeWorkflowJob(makeJob({ conclusion: 'success' })), 'Job "build" succeeded.');
  assert.equal(describeWorkflowJob(makeJob({ conclusion: 'cancelled' })), 'Job "build" was cancelled.');
  assert.equal(
    describeWorkflowJob(makeJob({ status: 'in_progress', conclusion: null })),
    'Job "build" is in progress.'
  );
  assert.equal(describeWorkflowJob(makeJob({ status: 'queued', conclusion: null })), 'Job "build" is queued');
  assert.equal(describeWorkflowJob(makeJob({ conclusion: 'neutral' })), 'Job "build" completed with conclusion "neutral".');
  assert.equal(
    describeWorkflowJob(makeJob({ conclusion: null, steps: [{ number: 1, name: 'Ignored', status: 'completed', conclusion: 'cancelled' }] })),
    'Job "build" completed without a reported conclusion.'
  );
  assert.equal(
    describeWorkflowJob(makeJob({ name: '', id: 77, conclusion: 'success' })),
    'Job 77 succeeded.'
  );
});

/* ------------------------------------------------------------- schedule */

test('isValidIsoTimestamp accepts real ISO instants and rejects malformed or rolled-over dates', () => {
  for (const value of [
    '2026-06-01T09:00:00Z',
    '2026-06-01T09:00:00.123Z',
    '2026-06-01T09:00:00.5Z',
    '2026-06-01T09:00:00+05:30',
    '2026-06-01T09:00:00-08:00',
    '2028-02-29T00:00:00Z',
    '2026-12-31T23:59:59Z',
  ]) {
    assert.equal(isValidIsoTimestamp(value), true, value);
  }
  for (const value of [
    '',
    'not-a-date',
    '2026-06-01',
    '2026-06-01T09:00:00',
    '2026-06-01 09:00:00Z',
    '2026-06-01T09:00:00z',
    '2026-02-29T00:00:00Z',
    '2026-02-31T09:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-00-10T00:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T00:60:00Z',
    '2026-01-01T00:00:60Z',
    '2026-01-01T00:00:00+25:00',
    '2026-01-01T00:00:00+05:60',
    ' 2026-06-01T09:00:00Z',
    '2026-06-01T09:00:00Z ',
    '2026-06-01T09:00:00.1234Z',
  ]) {
    assert.equal(isValidIsoTimestamp(value), false, value);
  }
});

test('validateScheduleEntry accepts valid entries and reports each invalid field', () => {
  assert.deepEqual(validateScheduleEntry(makeEntry()), []);
  assert.deepEqual(validateScheduleEntry(makeEntry({ path: 'src/content/docs/index.md' })), []);
  assert.deepEqual(validateScheduleEntry(makeEntry({ publishAt: '2026-06-01T09:00:00.500+02:00' })), []);
  // Past publishAt values remain valid because due entries are re-validated with the same function.
  assert.deepEqual(validateScheduleEntry(makeEntry({ publishAt: '2020-01-01T00:00:00Z' }), NOW), []);

  const invalidPaths = [
    'src/content/pages/page.mdx',
    'src/content/docs',
    '/src/content/docs/page.md',
    '../src/content/docs/page.md',
    'src/content/docs/../secret.md',
    'src/content/docs/./page.md',
    'src/content/docs//page.md',
    'src/content/docs/page.txt',
    'src/content/docs/page.MD',
    'src/content/docs/.md',
    'src/content/docs/page.mdx/',
    'src/content/docs\\page.md',
    ' src/content/docs/page.md',
    'src/content/docs/page\u0007.md',
    'src/content/docs/guides/',
  ];
  for (const path of invalidPaths) {
    const errors = validateScheduleEntry(makeEntry({ path }));
    assert.equal(errors.length, 1, `expected one error for ${JSON.stringify(path)}, got ${errors.join(' | ')}`);
    assert.match(errors[0], /path/i);
  }

  assert.match(validateScheduleEntry(makeEntry({ content: '' }))[0], /content/i);
  assert.match(validateScheduleEntry(makeEntry({ content: '  \n\t ' }))[0], /content/i);
  assert.match(validateScheduleEntry(makeEntry({ message: '   ' }))[0], /message/i);
  assert.match(validateScheduleEntry(makeEntry({ id: '   ' }))[0], /id/i);
  assert.match(validateScheduleEntry(makeEntry({ publishAt: 'tomorrow' }))[0], /publishAt/i);
  assert.match(validateScheduleEntry(makeEntry({ publishAt: '2026-06-01T09:00:00' }))[0], /publishAt/i);

  const allBad = validateScheduleEntry({} as ScheduleEntry);
  assert.equal(allBad.length, 5);
  assert.deepEqual(validateScheduleEntry(null as unknown as ScheduleEntry), ['Schedule entry must be an object.']);
});

test('validateScheduleEntries aggregates per-entry errors and duplicate ids', () => {
  assert.deepEqual(
    validateScheduleEntries([
      makeEntry({ id: 'a' }),
      makeEntry({ id: 'b', path: 'src/content/docs/ok.md' }),
    ]),
    []
  );
  const errors = validateScheduleEntries([
    makeEntry({ id: 'a' }),
    makeEntry({ id: 'a' }),
    makeEntry({ id: 'bad', path: 'nope.md', content: '' }),
    { ...makeEntry(), id: '' },
  ]);
  assert.ok(errors.some((error) => error === 'Schedule entry "a": duplicate id (also used by entry #1).'));
  assert.ok(errors.some((error) => error.startsWith('Schedule entry "bad":') && /path/i.test(error)));
  assert.ok(errors.some((error) => error.startsWith('Schedule entry "bad":') && /content/i.test(error)));
  assert.ok(errors.some((error) => error.startsWith('Schedule entry #4:') && /id/i.test(error)));
  assert.deepEqual(validateScheduleEntries(null as unknown as ScheduleEntry[]), ['Schedule entries must be an array.']);
});

test('due, upcoming and past schedule helpers filter and sort deterministically', () => {
  const pastOld = makeEntry({ id: 'past-old', publishAt: '2026-05-01T09:00:00Z' });
  const pastRecent = makeEntry({ id: 'past-recent', publishAt: '2026-06-01T11:00:00Z' });
  const dueNow = makeEntry({ id: 'due-now', publishAt: '2026-06-01T12:00:00Z' });
  const futureSoon = makeEntry({ id: 'future-soon', publishAt: '2026-06-01T13:00:00Z' });
  const futureLater = makeEntry({ id: 'future-later', publishAt: '2026-06-03T09:00:00Z' });
  const invalid = makeEntry({ id: 'invalid', publishAt: 'soon' });
  const entries = [futureLater, invalid, pastOld, futureSoon, dueNow, pastRecent];
  const snapshot = entries.map((entry) => entry.id);

  assert.deepEqual(dueScheduleEntries(entries, NOW).map((entry) => entry.id), ['past-old', 'past-recent', 'due-now']);
  assert.deepEqual(upcomingScheduleEntries(entries, NOW).map((entry) => entry.id), ['future-soon', 'future-later']);
  assert.deepEqual(pastScheduleEntries(entries, NOW).map((entry) => entry.id), ['due-now', 'past-recent', 'past-old']);
  assert.deepEqual(entries.map((entry) => entry.id), snapshot, 'input array order must not change');

  // Ties keep original queue order.
  const tieA = makeEntry({ id: 'tie-a', publishAt: '2026-06-02T00:00:00Z' });
  const tieB = makeEntry({ id: 'tie-b', publishAt: '2026-06-02T00:00:00Z' });
  assert.deepEqual(upcomingScheduleEntries([tieA, tieB], NOW).map((entry) => entry.id), ['tie-a', 'tie-b']);
  assert.deepEqual(upcomingScheduleEntries([tieB, tieA], NOW).map((entry) => entry.id), ['tie-b', 'tie-a']);

  assert.deepEqual(dueScheduleEntries([], NOW), []);
  assert.deepEqual(dueScheduleEntries(entries, new Date('invalid')), []);
  assert.deepEqual(upcomingScheduleEntries(entries, new Date(Number.NaN)), []);
  // The exact publishAt instant is due/past, not upcoming.
  assert.deepEqual(upcomingScheduleEntries([dueNow], NOW), []);
  assert.deepEqual(dueScheduleEntries([dueNow], new Date(Date.parse('2026-06-01T11:59:59Z'))), []);
});

test('addScheduleEntry and removeScheduleEntry return fresh versioned envelopes', () => {
  const existing = makeEntry({ id: 'one' });
  const data: ScheduleData = { version: 1, entries: [existing] };
  const added = makeEntry({ id: 'two', publishAt: '2026-06-05T09:00:00Z' });
  const next = addScheduleEntry(data, added);
  assert.equal(next.version, 1);
  assert.deepEqual(next.entries.map((entry) => entry.id), ['one', 'two']);
  assert.notEqual(next, data);
  assert.notEqual(next.entries, data.entries);
  assert.deepEqual(data.entries.map((entry) => entry.id), ['one']);

  assert.throws(() => addScheduleEntry(data, makeEntry({ id: 'one' })), /already exists/);
  assert.throws(() => addScheduleEntry(data, makeEntry({ id: 'bad', path: '../bad.md' })), /Invalid schedule entry/);
  assert.throws(() => addScheduleEntry({ version: 2, entries: [] } as unknown as ScheduleData, added), /version 1/);

  const removed = removeScheduleEntry(next, 'one');
  assert.equal(removed.version, 1);
  assert.deepEqual(removed.entries.map((entry) => entry.id), ['two']);
  assert.deepEqual(next.entries.map((entry) => entry.id), ['one', 'two']);
  assert.deepEqual(removeScheduleEntry(next, '  one  ').entries.map((entry) => entry.id), ['two']);
  assert.deepEqual(removeScheduleEntry(next, 'missing').entries.map((entry) => entry.id), ['one', 'two']);
  assert.deepEqual(removeScheduleEntry(next, '').entries.map((entry) => entry.id), ['one', 'two']);
  assert.notEqual(removeScheduleEntry(next, 'missing').entries, next.entries);
});

/* -------------------------------------------------------------- previews */

function previewRun(overrides: Partial<WorkflowRunInfo> = {}): WorkflowRunInfo {
  return makeRun({
    id: 301,
    name: 'Preview build',
    workflowId: 102,
    runNumber: 12,
    event: 'pull_request',
    branch: 'feature/guide',
    headSha: COMMIT_A,
    status: 'completed',
    conclusion: 'success',
    htmlUrl: 'https://github.com/acme/docs/actions/runs/301',
    createdAt: '2026-06-01T09:00:00Z',
    updatedAt: '2026-06-01T09:02:00Z',
    ...overrides,
  });
}

test('buildPreviewStatus maps runs without fabricating preview URLs', () => {
  const pr = makePr();
  const success = buildPreviewStatus({ pullRequests: [pr], runs: [previewRun()] });
  assert.equal(success.length, 1);
  const info = success[0];
  assert.equal(info.number, 3);
  assert.equal(info.title, 'Add guide');
  assert.equal(info.branch, 'feature/guide');
  assert.equal(info.sha, COMMIT_A);
  assert.equal(info.state, 'open');
  assert.equal(info.htmlUrl, 'https://github.com/acme/docs/pull/3');
  assert.equal(info.createdAt, '2026-06-01T08:00:00Z');
  assert.equal(info.updatedAt, '2026-06-01T09:00:00Z');
  assert.equal(info.previewUrl, undefined);
  assert.equal('previewUrl' in info, false);
  assert.equal(info.previewState, 'built');
  assert.equal(info.runState, 'success');
  assert.equal(info.runOutcome, 'success');
  assert.equal(info.runConclusion, 'success');
  assert.equal(info.runId, 301);
  assert.equal(info.runNumber, 12);
  assert.equal(info.runUrl, 'https://github.com/acme/docs/actions/runs/301');
  assert.equal(info.deployState, undefined);

  const building = buildPreviewStatus({
    pullRequests: [pr],
    runs: [previewRun({ status: 'in_progress', conclusion: null })],
  });
  assert.equal(building[0].previewState, 'building');
  assert.equal(building[0].runState, 'running');
  assert.equal(building[0].runOutcome, 'pending');

  const failed = buildPreviewStatus({
    pullRequests: [pr],
    runs: [previewRun({ conclusion: 'failure' })],
  });
  assert.equal(failed[0].previewState, 'failed');
  assert.equal(failed[0].runOutcome, 'failure');

  const cancelled = buildPreviewStatus({
    pullRequests: [pr],
    runs: [previewRun({ conclusion: 'cancelled' })],
  });
  assert.equal(cancelled[0].previewState, 'cancelled');

  const unavailable = buildPreviewStatus({ pullRequests: [pr], runs: [] });
  assert.equal(unavailable[0].previewState, 'unavailable');
  assert.equal(unavailable[0].previewUrl, undefined);
  assert.equal(unavailable[0].runState, undefined);

  // siteBase alone must never invent a preview URL.
  const withSiteBase = buildPreviewStatus({
    pullRequests: [pr],
    runs: [previewRun()],
    siteBase: 'https://docs.example.com',
  });
  assert.equal(withSiteBase[0].previewUrl, undefined);
  assert.equal(withSiteBase[0].previewState, 'built');
});

test('buildPreviewStatus uses real deployment URLs for open PRs only', () => {
  const pr = makePr({ number: 3, branch: 'feature/guide', sha: COMMIT_A });
  const previewDeployment = makeDeployment({
    id: 401,
    environment: 'preview-pr-3',
    ref: 'feature/guide',
    sha: COMMIT_A,
    latestState: 'success',
    environmentUrl: 'https://preview.example.com/pr-3',
    updatedAt: '2026-06-01T09:03:00Z',
  });
  const ready = buildPreviewStatus({
    pullRequests: [pr],
    runs: [previewRun()],
    deployments: [previewDeployment],
  });
  assert.equal(ready[0].previewUrl, 'https://preview.example.com/pr-3');
  assert.equal(ready[0].previewState, 'ready');
  assert.equal(ready[0].deployState, 'success');

  // Relative deployment environment URLs resolve against siteBase when present.
  const relativeDeployment = makeDeployment({
    ...previewDeployment,
    id: 402,
    environment: 'Preview',
    ref: 'feature/guide',
    environmentUrl: '/preview/feature/',
  });
  const resolved = buildPreviewStatus({
    pullRequests: [pr],
    runs: [],
    deployments: [relativeDeployment],
    siteBase: 'https://docs.example.com/',
  });
  assert.equal(resolved[0].previewUrl, 'https://docs.example.com/preview/feature/');
  assert.equal(resolved[0].previewState, 'ready');
  assert.equal(resolved[0].runState, undefined);

  const unresolved = buildPreviewStatus({
    pullRequests: [pr],
    runs: [previewRun()],
    deployments: [relativeDeployment],
  });
  assert.equal(unresolved[0].previewUrl, undefined);
  assert.equal(unresolved[0].previewState, 'built');

  // Failed deployments keep their state but never expose a preview link.
  const failedDeployment = makeDeployment({
    ...previewDeployment,
    id: 403,
    latestState: 'failure',
    environmentUrl: 'https://preview.example.com/pr-3',
  });
  const failed = buildPreviewStatus({ pullRequests: [pr], runs: [], deployments: [failedDeployment] });
  assert.equal(failed[0].previewUrl, undefined);
  assert.equal(failed[0].deployState, 'failure');
  assert.equal(failed[0].previewState, 'failed');

  // Deployments for other PR numbers or non-preview branches do not match.
  const otherPr = makeDeployment({ ...previewDeployment, id: 404, environment: 'preview-pr-9' });
  const production = makeDeployment({
    ...previewDeployment,
    id: 405,
    environment: 'production',
    ref: 'main',
    sha: COMMIT_B,
  });
  const unmatched = buildPreviewStatus({
    pullRequests: [pr],
    runs: [previewRun()],
    deployments: [otherPr, production],
  });
  assert.equal(unmatched[0].previewUrl, undefined);
  assert.equal(unmatched[0].previewState, 'built');

  // Protocol-relative or non-http URLs are not turned into clickable links.
  for (const badUrl of ['javascript:alert(1)', '//preview.example.com/pr-3', 'data:text/html,hi', 'ftp://example.com']) {
    const unsafe = makeDeployment({
      ...previewDeployment,
      id: 406,
      environmentUrl: badUrl,
      statuses: [makeStatus({ environmentUrl: badUrl })],
    });
    const result = buildPreviewStatus({ pullRequests: [pr], runs: [previewRun()], deployments: [unsafe] });
    assert.equal(result[0].previewUrl, undefined, badUrl);
    assert.equal(result[0].previewState, 'built', badUrl);
  }

  // A restarted deployment in progress shows building even if the build run finished.
  const inProgressDeployment = makeDeployment({ ...previewDeployment, id: 407, latestState: 'in_progress' });
  const deploying = buildPreviewStatus({
    pullRequests: [pr],
    runs: [previewRun()],
    deployments: [inProgressDeployment],
  });
  assert.equal(deploying[0].previewUrl, undefined);
  assert.equal(deploying[0].deployState, 'in_progress');
  assert.equal(deploying[0].previewState, 'building');

  // Newest matching deployment wins over an older successful one.
  const olderSuccess = makeDeployment({
    ...previewDeployment,
    id: 408,
    latestState: 'success',
    environmentUrl: 'https://preview.example.com/pr-3-old',
    updatedAt: '2026-06-01T09:00:00Z',
  });
  const newerFailure = makeDeployment({
    ...previewDeployment,
    id: 409,
    latestState: 'failure',
    updatedAt: '2026-06-01T09:10:00Z',
  });
  const newest = buildPreviewStatus({
    pullRequests: [pr],
    runs: [previewRun()],
    deployments: [olderSuccess, newerFailure],
  });
  assert.equal(newest[0].deployState, 'failure');
  assert.equal(newest[0].previewUrl, undefined);
  assert.equal(newest[0].previewState, 'failed');
});

test('buildPreviewStatus closes previews for closed PRs, matches refs and sorts open PRs first', () => {
  const closedPr = makePr({ number: 1, state: 'closed', branch: 'feature/closed', updatedAt: '2026-06-01T11:00:00Z' });
  const openOld = makePr({ number: 2, state: 'open', branch: 'feature/old', updatedAt: '2026-06-01T08:00:00Z' });
  const openNew = makePr({ number: 5, state: 'open', branch: 'feature/new', updatedAt: '2026-06-01T10:00:00Z' });
  const closedDeployment = makeDeployment({
    id: 501,
    environment: 'preview-pr-1',
    ref: 'refs/pull/1/merge',
    sha: COMMIT_B,
    latestState: 'success',
    environmentUrl: 'https://preview.example.com/pr-1',
  });
  const refMatchedDeployment = makeDeployment({
    id: 502,
    environment: 'github-pages',
    ref: 'feature/new',
    sha: COMMIT_B,
    latestState: 'success',
    environmentUrl: 'https://preview.example.com/pr-5',
  });
  const result = buildPreviewStatus({
    pullRequests: [closedPr, openOld, openNew],
    runs: [
      previewRun({ id: 511, branch: 'feature/closed', headSha: COMMIT_B, createdAt: '2026-06-01T09:00:00Z' }),
      previewRun({ id: 512, branch: 'feature/new', headSha: COMMIT_B, createdAt: '2026-06-01T10:00:00Z' }),
    ],
    deployments: [closedDeployment, refMatchedDeployment],
  });
  assert.deepEqual(result.map((info) => info.number), [5, 2, 1]);

  const closed = result.find((info) => info.number === 1) as PreviewStatusInfo;
  assert.equal(closed.previewState, 'closed');
  assert.equal(closed.previewUrl, undefined);
  assert.equal('previewUrl' in closed, false);
  assert.equal(closed.runState, 'success');

  const openOldInfo = result.find((info) => info.number === 2) as PreviewStatusInfo;
  assert.equal(openOldInfo.previewState, 'unavailable');
  assert.equal(openOldInfo.runState, undefined);

  const openNewInfo = result.find((info) => info.number === 5) as PreviewStatusInfo;
  assert.equal(openNewInfo.previewUrl, 'https://preview.example.com/pr-5');
  assert.equal(openNewInfo.previewState, 'ready');
  assert.equal(openNewInfo.runId, 512);

  // Branch matching is a fallback when no run matches the PR head SHA.
  const byBranch = buildPreviewStatus({
    pullRequests: [makePr({ number: 7, branch: 'feature/branch-only', sha: COMMIT_B })],
    runs: [previewRun({ id: 520, branch: 'feature/branch-only', headSha: COMMIT_A })],
  });
  assert.equal(byBranch[0].runId, 520);

  // Non-preview workflow runs on the same branch/SHA are ignored for preview status.
  const ciOnly = buildPreviewStatus({
    pullRequests: [makePr()],
    runs: [makeRun({ id: 521, name: 'CI', branch: 'feature/guide', headSha: COMMIT_A })],
  });
  assert.equal(ciOnly[0].previewState, 'unavailable');
  assert.equal(ciOnly[0].runState, undefined);
});

test('suggestPreviewBranchName and isSafePreviewBranchName produce safe lowercase segments', () => {
  assert.equal(suggestPreviewBranchName('Add Voxel Guide!', []), 'add-voxel-guide');
  assert.equal(suggestPreviewBranchName('  Café & Crème  ', []), 'cafe-creme');
  assert.equal(suggestPreviewBranchName('!!!', []), 'update');
  assert.equal(suggestPreviewBranchName('', []), 'update');
  assert.equal(suggestPreviewBranchName('--Hello---World--', []), 'hello-world');
  assert.equal(suggestPreviewBranchName('Main', []), 'main-preview');
  assert.equal(suggestPreviewBranchName('master', []), 'master-preview');
  assert.equal(suggestPreviewBranchName('gh-pages', []), 'gh-pages-preview');
  assert.equal(suggestPreviewBranchName('Head', ['main']), 'head-preview');

  assert.equal(suggestPreviewBranchName('add-guide', ['add-guide']), 'add-guide-2');
  assert.equal(suggestPreviewBranchName('add-guide', ['add-guide', 'add-guide-2']), 'add-guide-3');
  assert.equal(suggestPreviewBranchName('add-guide', ['Add-Guide']), 'add-guide-2');
  assert.equal(suggestPreviewBranchName('add-guide', ['preview/add-guide']), 'add-guide-2');
  assert.equal(suggestPreviewBranchName('add-guide', ['main', 'preview/add-guide-2', 'add-guide']), 'add-guide-3');

  const long = suggestPreviewBranchName('A'.repeat(100), []);
  assert.ok(long.length <= 40);
  assert.ok(isSafePreviewBranchName(long));
  const longWithSuffix = suggestPreviewBranchName(
    'This is a very long title that should be truncated safely for a branch name',
    []
  );
  assert.ok(isSafePreviewBranchName(longWithSuffix));
  assert.ok(longWithSuffix.length <= 60);

  for (const valid of ['a', 'add-guide', 'guide-2', 'x1-y2']) {
    assert.equal(isSafePreviewBranchName(valid), true, valid);
  }
  for (const invalid of ['', 'Main', 'a/b', 'a--b', '-a', 'a-', 'a b', 'a.b', 'a_b', 'x'.repeat(61)]) {
    assert.equal(isSafePreviewBranchName(invalid), false, invalid);
  }
});

/* ------------------------------------------------------------- dashboard */

function fullDashboardInput() {
  const deployWorkflow = makeWorkflow({ id: 101, name: 'Deploy site', path: '.github/workflows/deploy.yml' });
  const previewWorkflow = makeWorkflow({
    id: 102,
    name: 'Preview build',
    path: '.github/workflows/preview.yml',
    htmlUrl: 'https://github.com/acme/docs/actions/workflows/preview.yml',
  });
  const ciWorkflow = makeWorkflow({
    id: 103,
    name: 'CI',
    path: '.github/workflows/ci.yml',
    htmlUrl: 'https://github.com/acme/docs/actions/workflows/ci.yml',
  });

  const runDeployOld = makeRun({
    id: 10,
    runNumber: 7,
    name: 'Deploy site',
    workflowId: 101,
    headSha: COMMIT_A,
    status: 'completed',
    conclusion: 'success',
    createdAt: '2026-06-01T10:00:00Z',
    updatedAt: '2026-06-01T10:02:30Z',
    htmlUrl: 'https://github.com/acme/docs/actions/runs/10',
    displayTitle: 'Update guide',
  });
  const runCi = makeRun({
    id: 11,
    runNumber: 2,
    name: 'CI',
    workflowId: 103,
    headSha: COMMIT_B,
    status: 'completed',
    conclusion: 'failure',
    createdAt: '2026-06-01T09:00:00Z',
    updatedAt: '2026-06-01T09:01:00Z',
    htmlUrl: 'https://github.com/acme/docs/actions/runs/11',
    displayTitle: 'Older change',
  });
  const runDeployActive = makeRun({
    id: 12,
    runNumber: 8,
    name: 'Deploy site',
    workflowId: 101,
    headSha: COMMIT_A,
    status: 'in_progress',
    conclusion: null,
    createdAt: '2026-06-01T11:00:00Z',
    updatedAt: '2026-06-01T11:00:30Z',
    htmlUrl: 'https://github.com/acme/docs/actions/runs/12',
    displayTitle: 'Update guide',
  });
  const runPreview = makeRun({
    id: 13,
    runNumber: 4,
    name: 'Preview build',
    workflowId: 102,
    headSha: COMMIT_B,
    branch: 'feature/guide',
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    createdAt: '2026-06-01T08:00:00Z',
    updatedAt: '2026-06-01T08:01:00Z',
    htmlUrl: 'https://github.com/acme/docs/actions/runs/13',
    displayTitle: 'Add guide',
  });

  const deploymentSuccess = makeDeployment({
    id: 1,
    environment: 'github-pages',
    sha: COMMIT_A,
    latestState: 'success',
    environmentUrl: 'https://docs.example.com',
    createdAt: '2026-06-01T10:02:00Z',
    updatedAt: '2026-06-01T10:03:00Z',
  });
  const deploymentPreview = makeDeployment({
    id: 2,
    environment: 'preview-pr-4',
    ref: 'feature/guide',
    sha: COMMIT_B,
    latestState: 'success',
    environmentUrl: 'https://preview.example.com/4',
    createdAt: '2026-06-01T09:00:00Z',
    updatedAt: '2026-06-01T09:30:00Z',
  });
  const deploymentFailed = makeDeployment({
    id: 3,
    environment: 'github-pages',
    sha: COMMIT_B,
    latestState: 'failure',
    environmentUrl: '',
    statuses: [],
    createdAt: '2026-05-30T10:00:00Z',
    updatedAt: '2026-05-30T10:05:00Z',
  });

  const schedule: ScheduleEntry[] = [
    makeEntry({ id: 'future-later', publishAt: '2026-06-02T12:00:00Z' }),
    makeEntry({ id: 'due-now', publishAt: '2026-06-01T12:00:00Z' }),
    makeEntry({ id: 'future-soon', publishAt: '2026-06-01T13:00:00Z' }),
    makeEntry({ id: 'past', publishAt: '2026-06-01T11:00:00Z' }),
    makeEntry({ id: 'invalid', publishAt: 'soon' }),
  ];

  const preview: PreviewStatusInfo = {
    ...makePr({ number: 4, title: 'Preview PR', branch: 'feature/guide', sha: COMMIT_B }),
    previewUrl: 'https://preview.example.com/4',
    previewState: 'ready',
  };

  return {
    commits: [
      makeCommit({ sha: COMMIT_A, message: 'docs: update guide\n\nBody text', date: '2026-06-01T09:59:00Z' }),
      makeCommit({
        sha: COMMIT_B,
        message: 'Older change',
        date: '2026-05-31T09:00:00Z',
        htmlUrl: `https://github.com/acme/docs/commit/${COMMIT_B}`,
      }),
    ],
    runs: [runDeployOld, runCi, runDeployActive, runPreview],
    deployments: [deploymentSuccess, deploymentPreview, deploymentFailed],
    pagesBuild: makePagesBuild(),
    workflows: [deployWorkflow, previewWorkflow, ciWorkflow],
    schedule,
    previews: [preview],
    now: NOW,
  };
}

test('buildPublishingDashboard assembles state, runs, history, schedule and links deterministically', () => {
  const input = fullDashboardInput();
  const snapshot = JSON.stringify(input);
  const dashboard = buildPublishingDashboard(input);
  assert.equal(JSON.stringify(input), snapshot, 'input must not be mutated');

  assert.equal(dashboard.generatedAt, NOW.toISOString());
  assert.equal(dashboard.state, 'building');
  assert.equal(dashboard.label, 'Building & deploying');
  assert.match(dashboard.detail, /run #8/);
  assert.equal(dashboard.currentCommit?.sha, COMMIT_A);
  assert.equal(dashboard.activeRun?.id, 12);
  assert.equal(dashboard.lastDeployRun?.id, 12);
  assert.equal(dashboard.failedRun, undefined);
  assert.equal(dashboard.lastSuccessfulDeployment?.id, 1);
  assert.equal(dashboard.lastFailedDeployment?.id, 3);
  assert.equal(dashboard.deployedSha, COMMIT_A);
  assert.equal(dashboard.lastBuild?.status, 'built');
  assert.equal(dashboard.pagesBuild?.commit, COMMIT_A);

  assert.deepEqual(dashboard.activeRuns.map((run) => run.id), [12]);

  // Recent runs are sorted newest first with duration and commit matching.
  assert.deepEqual(dashboard.recentRuns.map((item) => item.run.id), [12, 10, 11, 13]);
  const oldDeploy = dashboard.recentRuns.find((item) => item.run.id === 10) as PublishingRunSummary;
  assert.equal(oldDeploy.state, 'success');
  assert.equal(oldDeploy.outcome, 'success');
  assert.equal(oldDeploy.durationMs, 150000);
  assert.equal(oldDeploy.durationLabel, '2m 30s');
  assert.equal(oldDeploy.isDeploy, true);
  assert.equal(oldDeploy.isPreview, false);
  assert.equal(oldDeploy.commitMatched, true);
  assert.equal(oldDeploy.commit?.sha, COMMIT_A);
  assert.equal(oldDeploy.matchesCurrentCommit, true);
  assert.equal(oldDeploy.commitTitle, 'docs: update guide');

  const ci = dashboard.recentRuns.find((item) => item.run.id === 11) as PublishingRunSummary;
  assert.equal(ci.isDeploy, false);
  assert.equal(ci.isPreview, false);
  assert.equal(ci.outcome, 'failure');
  assert.equal(ci.commitMatched, true);
  assert.equal(ci.commit?.sha, COMMIT_B);
  assert.equal(ci.matchesCurrentCommit, false);
  assert.equal(ci.durationMs, 60000);
  assert.equal(ci.durationLabel, '1m');

  const preview = dashboard.recentRuns.find((item) => item.run.id === 13) as PublishingRunSummary;
  assert.equal(preview.isPreview, true);
  assert.equal(preview.isDeploy, true);
  assert.equal(preview.commitMatched, true);
  assert.equal(preview.matchesCurrentCommit, false);
  assert.equal(preview.commitTitle, 'Older change');

  const active = dashboard.recentRuns.find((item) => item.run.id === 12) as PublishingRunSummary;
  assert.equal(active.state, 'running');
  assert.equal(active.outcome, 'pending');
  assert.equal(active.durationMs, 30000);
  assert.equal(active.durationLabel, '30s');

  // Deploy runs include the preview workflow (deploy-ish pattern).
  assert.deepEqual(dashboard.deployRuns.map((item) => item.run.id), [12, 10, 13]);

  // Deployments and history are newest first; preview deployments stay out of production history.
  assert.deepEqual(dashboard.deployments.map((deployment) => deployment.id), [1, 2, 3]);
  assert.deepEqual(dashboard.history.map((entry) => entry.id), [
    'run-12',
    'deployment-1',
    'run-10',
    `pages-build-${COMMIT_A}-2026-06-01T10:01:00Z`,
    'deployment-3',
  ]);

  // Workflows are classified, and only production deploy workflow IDs pin state derivation.
  assert.deepEqual(dashboard.deployWorkflows.map((workflow) => workflow.id), [101, 102]);
  assert.deepEqual(dashboard.deployWorkflowIds, [101]);
  assert.equal(dashboard.stateResult.state, dashboard.state);

  // Schedule split with a fixed now.
  assert.deepEqual(dashboard.schedule.upcoming.map((entry) => entry.id), ['future-soon', 'future-later']);
  assert.equal(dashboard.schedule.next?.id, 'future-soon');
  assert.deepEqual(dashboard.schedule.past.map((entry) => entry.id), ['due-now', 'past']);
  assert.deepEqual(dashboard.schedule.due.map((entry) => entry.id), ['past', 'due-now']);
  assert.equal(dashboard.schedule.total, 5);
  assert.deepEqual(dashboard.previews.map((item) => item.number), [4]);

  assert.deepEqual(dashboard.links, {
    repoUrl: 'https://github.com/acme/docs',
    actionsUrl: 'https://github.com/acme/docs/actions',
    deploymentsUrl: 'https://github.com/acme/docs/deployments',
    pagesSettingsUrl: 'https://github.com/acme/docs/settings/pages',
    commitUrl: `https://github.com/acme/docs/commit/${COMMIT_A}`,
    siteUrl: 'https://docs.example.com',
    activeRunUrl: 'https://github.com/acme/docs/actions/runs/12',
  });
  assert.equal('failedRunUrl' in dashboard.links, false);

  assert.deepEqual(dashboard.flags, {
    hasCommits: true,
    hasRuns: true,
    hasDeployRuns: true,
    hasDeployWorkflows: true,
    hasDeployments: true,
    hasPagesBuild: true,
    actionsRunsVisible: true,
    actionsPermissionSuspected: false,
    hasActiveRuns: true,
    hasSchedule: true,
    hasUpcomingSchedule: true,
    hasDueSchedule: true,
    hasPreviews: true,
    hasSiteUrl: true,
  });
  assert.deepEqual(dashboard.counts, {
    commits: 2,
    runs: 4,
    deployRuns: 3,
    activeRuns: 1,
    deployments: 3,
    previews: 1,
    upcomingSchedule: 2,
    dueSchedule: 2,
    history: 5,
  });

  // Pure and deterministic for the same now.
  const second = buildPublishingDashboard(input);
  assert.deepEqual(second, dashboard);
});

test('buildPublishingDashboard handles empty and permission-limited data', () => {
  const empty = buildPublishingDashboard({
    commits: [],
    runs: [],
    deployments: [],
    pagesBuild: null,
    now: NOW,
  });
  assert.equal(empty.generatedAt, NOW.toISOString());
  assert.equal(empty.state, 'unknown');
  assert.equal(empty.currentCommit, null);
  assert.deepEqual(empty.recentRuns, []);
  assert.deepEqual(empty.activeRuns, []);
  assert.deepEqual(empty.deployRuns, []);
  assert.deepEqual(empty.deployments, []);
  assert.deepEqual(empty.history, []);
  assert.deepEqual(empty.previews, []);
  assert.deepEqual(empty.deployWorkflows, []);
  assert.deepEqual(empty.deployWorkflowIds, []);
  assert.deepEqual(empty.schedule, { upcoming: [], past: [], due: [], total: 0 });
  assert.equal('next' in empty.schedule, false);
  assert.equal(empty.lastSuccessfulDeployment, null);
  assert.equal(empty.lastFailedDeployment, null);
  assert.equal(empty.lastBuild, null);
  assert.equal(empty.pagesBuild, null);
  assert.deepEqual(empty.links, {});
  assert.equal(empty.flags.hasCommits, false);
  assert.equal(empty.flags.actionsRunsVisible, false);
  assert.equal(empty.flags.actionsPermissionSuspected, true);
  assert.equal(empty.flags.hasSiteUrl, false);
  assert.equal(empty.counts.history, 0);

  const permissionLimited = buildPublishingDashboard({
    commits: [makeCommit({ sha: COMMIT_A })],
    runs: [],
    deployments: [],
    pagesBuild: null,
    now: NOW,
  });
  assert.equal(permissionLimited.state, 'committed');
  assert.equal(
    permissionLimited.detail,
    'No deployment workflow runs visible (token may lack Actions read permission or no run yet).'
  );
  assert.equal(permissionLimited.flags.actionsPermissionSuspected, true);
  assert.equal(permissionLimited.flags.hasDeployWorkflows, false);
  assert.equal(permissionLimited.flags.hasRuns, false);
  assert.equal(
    permissionLimited.links.repoUrl,
    'https://github.com/acme/docs'
  );
  assert.equal(permissionLimited.links.commitUrl, `https://github.com/acme/docs/commit/${COMMIT_A}`);
  assert.equal('siteUrl' in permissionLimited.links, false);
});

test('buildPublishingDashboard detects deploys from run names and exposes failures', () => {
  const failedRun = makeRun({
    id: 601,
    name: 'Deploy site',
    workflowId: undefined,
    runNumber: 14,
    headSha: COMMIT_A,
    status: 'completed',
    conclusion: 'failure',
    createdAt: '2026-06-01T11:00:00Z',
    updatedAt: '2026-06-01T11:02:00Z',
    htmlUrl: 'https://github.com/acme/docs/actions/runs/601',
  });
  const dashboard = buildPublishingDashboard({
    commits: [makeCommit({ sha: COMMIT_A, htmlUrl: '' })],
    runs: [failedRun, makeRun({ id: 602, name: 'CI', workflowId: 103, headSha: COMMIT_A })],
    deployments: [makeDeployment({ id: 603, sha: COMMIT_A, latestState: 'failure', environmentUrl: '' })],
    pagesBuild: null,
    now: NOW,
  });
  assert.equal(dashboard.state, 'build-failed');
  assert.equal(dashboard.failedRun?.id, 601);
  assert.equal(dashboard.failedDeployment?.id, 603);
  assert.equal(dashboard.links.failedRunUrl, 'https://github.com/acme/docs/actions/runs/601');
  // Repo URLs can still be derived from run URLs when commit URLs are missing.
  assert.equal(dashboard.links.repoUrl, 'https://github.com/acme/docs');
  assert.equal(dashboard.links.actionsUrl, 'https://github.com/acme/docs/actions');
  assert.equal(dashboard.flags.hasDeployWorkflows, true);
  assert.equal(dashboard.flags.hasDeployRuns, true);
  assert.deepEqual(dashboard.deployWorkflowIds, []);
  assert.equal(dashboard.recentRuns[0].run.id, 601);
  assert.equal(dashboard.recentRuns[0].durationMs, 120000);
});

test('buildPublishingDashboard falls back to deployment URL for siteUrl and tolerates odd timestamps', () => {
  const deployment = makeDeployment({
    id: 701,
    sha: COMMIT_A,
    latestState: 'success',
    environmentUrl: 'https://docs.example.com/',
    updatedAt: '2026-06-01T10:00:00Z',
  });
  const dashboard = buildPublishingDashboard({
    commits: [
      makeCommit({
        sha: COMMIT_A,
        date: '',
        htmlUrl: 'https://github.com/acme/docs/commit/abc',
      }),
    ],
    runs: [
      makeRun({
        id: 702,
        headSha: COMMIT_A,
        createdAt: 'not-a-date',
        updatedAt: '',
        htmlUrl: '',
        runNumber: 1,
      }),
    ],
    deployments: [deployment],
    pagesBuild: null,
    now: NOW,
  });
  assert.equal(dashboard.state, 'published');
  assert.equal(dashboard.links.siteUrl, 'https://docs.example.com/');
  assert.equal(dashboard.links.repoUrl, 'https://github.com/acme/docs');
  assert.equal('failedRunUrl' in dashboard.links, false);
  assert.equal(dashboard.recentRuns[0].durationMs, null);
  assert.equal(dashboard.recentRuns[0].durationLabel, '');
  assert.equal(dashboard.recentRuns[0].commitMatched, true);
});
