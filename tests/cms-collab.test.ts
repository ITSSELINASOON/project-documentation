import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ACTIVITY_FALLBACK,
  ACTIVITY_TYPES,
  ACTIVITY_TYPE_LABELS,
  activityDescription,
  activitySummary,
  appendActivityEvent,
  createActivityEvent,
  filterActivity,
  recordActivity,
  validateActivityData,
} from '../src/lib/cms/activity.ts';
import { CMS_PATHS, MAX_ACTIVITY_EVENTS } from '../src/lib/cms/models.ts';
import type { ActivityData, ActivityEvent, CollaborationData, DocumentComment, ReviewRequest } from '../src/lib/cms/models.ts';
import {
  ALL_PERMISSIONS,
  COMMENT_ANCHOR_NOTE,
  DEFAULT_COLLABORATION,
  PERMISSION_LABELS,
  ROLE_LABELS,
  ROLE_PERMISSIONS,
  SECURITY_BOUNDARY_NOTE,
  addComment,
  addCommentReply,
  applyReviewDecision,
  canActor,
  createReviewRequest,
  decideReview,
  describeRole,
  guardPermission,
  hasOwner,
  isAdvisoryOnly,
  listCommentsForPath,
  permissionLabel,
  removeMember,
  resolveActorRole,
  resolveComment,
  reviewSummary,
  roleCan,
  roleLabel,
  setOwner,
  upsertMember,
  validateCollaborationData,
} from '../src/lib/cms/permissions.ts';
import { CmsStore } from '../src/lib/cms/store.ts';
import type { GitHubClient } from '../src/lib/editor/github.ts';

const NOW = '2026-12-18T12:00:00.000Z';
const LATER = '2026-12-18T13:30:00.000Z';
const PATH_A = 'src/content/docs/voxelworld/guide.mdx';
const PATH_B = 'src/content/docs/voxelworld/blocks.md';

function collab(partial: Partial<CollaborationData> = {}): CollaborationData {
  return { version: 1, members: [], reviews: [], comments: [], ...partial };
}

function expectThrow(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.equal(error instanceof Error, true);
    if (pattern) assert.match((error as Error).message, pattern);
    return true;
  });
}

function review(overrides: Partial<ReviewRequest> = {}): ReviewRequest {
  return {
    id: 'rev_1',
    path: PATH_A,
    title: 'Guide update',
    summary: 'Improves the guide.',
    author: 'alice',
    status: 'open',
    createdAt: NOW,
    updatedAt: NOW,
    reviewers: ['bob'],
    decisions: [],
    ...overrides,
  };
}

function comment(overrides: Partial<DocumentComment> = {}): DocumentComment {
  return {
    id: 'cmt_1',
    path: PATH_A,
    body: 'Please clarify this section.',
    author: 'bob',
    createdAt: NOW,
    resolved: false,
    replies: [],
    ...overrides,
  };
}

/* ---------------------------------------------------------------- role matrix */

test('permission matrix follows the directive and covers every permission with labels', () => {
  assert.deepEqual(new Set(ROLE_PERMISSIONS.owner), new Set(ALL_PERMISSIONS));
  assert.equal(ALL_PERMISSIONS.length, 11);

  const admin = new Set(ROLE_PERMISSIONS.administrator);
  for (const permission of ['view', 'create', 'edit', 'delete', 'restore', 'publish', 'approve', 'manage_assets', 'manage_templates', 'manage_users'] as const) {
    assert.equal(admin.has(permission), true, 'administrator should have ' + permission);
    assert.equal(roleCan('administrator', permission), true);
  }
  assert.equal(roleCan('administrator', 'manage_config'), false);

  assert.deepEqual(ROLE_PERMISSIONS.editor, ['view', 'create', 'edit', 'manage_assets']);
  for (const denied of ['delete', 'restore', 'publish', 'approve', 'manage_templates', 'manage_users', 'manage_config'] as const) {
    assert.equal(roleCan('editor', denied), false, 'editor must not have ' + denied);
  }
  assert.deepEqual(ROLE_PERMISSIONS.reviewer, ['view', 'approve']);
  assert.deepEqual(ROLE_PERMISSIONS.viewer, ['view']);

  assert.equal(roleCan('viewer', 'edit'), false);
  assert.equal(roleCan('nobody' as never, 'view'), false);

  for (const permission of ALL_PERMISSIONS) {
    assert.equal(typeof PERMISSION_LABELS[permission], 'string');
    assert.ok(PERMISSION_LABELS[permission].length > 2);
    assert.equal(permissionLabel(permission), PERMISSION_LABELS[permission]);
  }
  assert.equal(permissionLabel('unknown_permission'), 'unknown_permission');
  for (const role of Object.keys(ROLE_PERMISSIONS) as Array<keyof typeof ROLE_PERMISSIONS>) {
    assert.ok(ROLE_LABELS[role].length > 2);
    assert.equal(roleLabel(role), ROLE_LABELS[role]);
    assert.ok(describeRole(role).length > 20);
  }
  assert.equal(roleLabel('ghost'), 'ghost');
  assert.equal(describeRole('ghost' as never), 'Unknown role.');
});

test('guardPermission returns null when allowed and a descriptive error otherwise', () => {
  for (const permission of ALL_PERMISSIONS) assert.equal(guardPermission('owner', permission), null);
  assert.equal(guardPermission('reviewer', 'approve'), null);

  const denied = guardPermission('viewer', 'edit');
  assert.ok(denied !== null);
  assert.match(denied ?? '', /Viewer/);
  assert.match(denied ?? '', /Edit content/);
  assert.match(denied ?? '', /owner or administrator/);

  const publishDenied = guardPermission('editor', 'publish');
  assert.match(publishDenied ?? '', /Editor/);
  assert.match(publishDenied ?? '', /Publish changes/);
});

test('role checks are explicitly documented as advisory, not a security boundary', () => {
  assert.equal(isAdvisoryOnly(), true);
  assert.match(SECURITY_BOUNDARY_NOTE, /not a repository security boundary/i);
  assert.match(SECURITY_BOUNDARY_NOTE, /GitHub token/i);
  assert.match(SECURITY_BOUNDARY_NOTE, /external identity/i);
});

/* ------------------------------------------------------------- collaboration */

test('validateCollaborationData accepts the default and normalizes members, reviews and comments', () => {
  assert.deepEqual(validateCollaborationData(DEFAULT_COLLABORATION), DEFAULT_COLLABORATION);

  const raw = {
    version: 1,
    ownerLogin: ' @Alice ',
    defaultRole: 'editor',
    members: [
      { login: '@Bob', name: '  Bob\u0000 B  ', role: 'administrator', addedAt: NOW, addedBy: '@alice', extra: 'drop me' },
      { login: 'bob', role: 'owner', addedAt: LATER },
      { login: 'Carol', role: 'reviewer', addedAt: NOW },
    ],
    reviews: [review({ id: 'rev_1', decisions: [{ reviewer: 'bob', decision: 'commented', note: ' Looks good\r\n  ', at: NOW }] })],
    comments: [comment({ resolved: true, resolvedBy: '@bob', resolvedAt: LATER, replies: [{ id: 'rep_1', author: 'alice', body: ' Done ', createdAt: LATER }] })],
  };
  const data = validateCollaborationData(raw);
  assert.equal(data.ownerLogin, 'Alice');
  assert.equal(data.defaultRole, 'editor');
  assert.equal(data.members.length, 2, 'case-insensitive duplicate logins keep the first entry');
  assert.deepEqual(data.members[0], {
    login: 'Bob',
    name: 'Bob B',
    role: 'administrator',
    addedAt: NOW,
    addedBy: 'alice',
  });
  assert.equal(data.members[1].login, 'Carol');
  assert.equal(data.reviews[0].decisions[0].note, 'Looks good');
  assert.equal(data.comments[0].resolvedBy, 'bob');
  assert.equal(data.comments[0].replies[0].body, 'Done');
  assert.equal('extra' in data.members[0], false);
});

test('validateCollaborationData rejects corrupt envelopes, bad roles and invalid entries', () => {
  expectThrow(() => validateCollaborationData(null), /JSON object/);
  expectThrow(() => validateCollaborationData([]), /JSON object/);
  expectThrow(() => validateCollaborationData({ version: 2, members: [] }), /unsupported version/);
  expectThrow(() => validateCollaborationData({ version: 1, members: 'nope' }), /members must be an array/);
  expectThrow(() => validateCollaborationData({ version: 1, ownerLogin: 42 }), /owner login must be text/);
  expectThrow(() => validateCollaborationData({ version: 1, defaultRole: 'superuser' }), /default role/);
  expectThrow(
    () => validateCollaborationData({ version: 1, members: [{ login: 'alice', role: 'superuser', addedAt: NOW }] }),
    /unsupported role/
  );
  expectThrow(
    () => validateCollaborationData({ version: 1, members: [{ login: 'alice', role: 'editor', addedAt: 'yesterday' }] }),
    /addedAt/
  );
  expectThrow(() => validateCollaborationData({ version: 1, reviews: [review({ path: '../secret.mdx' })] }), /path/);
  expectThrow(() => validateCollaborationData({ version: 1, reviews: [review({ status: 'pending' as never })] }), /status/);
  expectThrow(
    () => validateCollaborationData({ version: 1, reviews: [review({ decisions: [{ reviewer: 'bob', decision: 'maybe' as never, note: '', at: NOW }] })] }),
    /decision/
  );
  expectThrow(() => validateCollaborationData({ version: 1, reviews: [review(), review()] }), /duplicate review id/);
  expectThrow(() => validateCollaborationData({ version: 1, comments: [comment({ body: '   ' })] }), /cannot be empty/);
  expectThrow(() => validateCollaborationData({ version: 1, comments: [comment({ resolved: 'yes' as never })] }), /resolved flag/);
  expectThrow(() => validateCollaborationData({ version: 1, comments: [comment(), comment()] }), /duplicate comment id/);
  expectThrow(
    () =>
      validateCollaborationData({
        version: 1,
        comments: [comment({ replies: [{ id: 'rep_1', author: 'a', body: 'x', createdAt: NOW }, { id: 'rep_1', author: 'b', body: 'y', createdAt: NOW }] })],
      }),
    /duplicate reply id/
  );
});

test('a valid review/comment round-trip through the helpers always passes the validator', () => {
  let data = collab();
  data = createReviewRequest(data, { id: 'rev_rt', path: PATH_B, title: 'Blocks', summary: '', author: 'alice', reviewers: ['bob'], baseSha: null }, NOW);
  data = applyReviewDecision(data, { id: 'rev_rt', reviewer: 'bob', decision: 'approved', note: 'LGTM' }, LATER);
  data = addComment(data, { id: 'cmt_rt', path: PATH_B, body: 'Nice page', author: 'bob', heading: 'Intro', section: 'overview', revisionSha: 'abc1234' }, NOW);
  data = addCommentReply(data, { commentId: 'cmt_rt', id: 'rep_rt', body: 'Thanks', author: 'alice' }, LATER);
  data = resolveComment(data, { id: 'cmt_rt', resolvedBy: 'alice' }, LATER);
  const roundTripped = validateCollaborationData(JSON.parse(JSON.stringify(data)));
  assert.deepEqual(roundTripped, data);
});

/* ------------------------------------------------------------------ actors */

test('resolveActorRole matches owner and members case-insensitively and keeps the single-token default', () => {
  assert.deepEqual(resolveActorRole(DEFAULT_COLLABORATION, 'whoever'), { role: 'owner', source: 'default-owner' });
  assert.deepEqual(resolveActorRole(DEFAULT_COLLABORATION, ''), { role: 'owner', source: 'default-owner' });
  assert.deepEqual(resolveActorRole(null, 'whoever'), { role: 'owner', source: 'default-owner' });

  const owned = collab({ ownerLogin: 'Alice' });
  assert.deepEqual(resolveActorRole(owned, 'alice'), { role: 'owner', source: 'owner' });
  assert.deepEqual(resolveActorRole(owned, ' @ALICE '), { role: 'owner', source: 'owner' });
  assert.deepEqual(resolveActorRole(owned, 'mallory'), { role: 'viewer', source: 'viewer' });

  const withDefault = collab({ ownerLogin: 'Alice', defaultRole: 'editor' });
  assert.deepEqual(resolveActorRole(withDefault, 'mallory'), { role: 'editor', source: 'default-role' });
  assert.deepEqual(resolveActorRole(collab({ defaultRole: 'editor' }), 'mallory'), { role: 'owner', source: 'default-owner' });

  const team = collab({
    ownerLogin: 'Alice',
    members: [
      { login: 'Bob', role: 'administrator', addedAt: NOW },
      { login: 'Carol', role: 'reviewer', addedAt: NOW },
    ],
  });
  assert.deepEqual(resolveActorRole(team, 'BOB'), { role: 'administrator', source: 'member' });
  assert.deepEqual(resolveActorRole(team, 'alice'), { role: 'owner', source: 'owner' });
  assert.deepEqual(resolveActorRole(team, 'dave'), { role: 'viewer', source: 'viewer' });
  assert.deepEqual(resolveActorRole({ ...team, defaultRole: 'viewer' }, 'dave'), { role: 'viewer', source: 'default-role' });

  const memberOwner = collab({ members: [{ login: 'Root', role: 'owner', addedAt: NOW }] });
  assert.deepEqual(resolveActorRole(memberOwner, 'root'), { role: 'owner', source: 'member' });
  assert.deepEqual(resolveActorRole(memberOwner, 'other'), { role: 'viewer', source: 'viewer' });

  assert.equal(canActor(team, 'bob', 'manage_users'), true);
  assert.equal(canActor(team, 'bob', 'manage_config'), false);
  assert.equal(canActor(team, 'carol', 'approve'), true);
  assert.equal(canActor(team, 'carol', 'edit'), false);
  assert.equal(canActor(team, 'dave', 'view'), true);
  assert.equal(canActor(team, 'dave', 'create'), false);
  assert.equal(canActor(DEFAULT_COLLABORATION, 'anyone', 'manage_config'), true);
});

/* --------------------------------------------------------------- membership */

test('upsertMember adds and updates case-insensitively without mutating the input', () => {
  const original = collab();
  const added = upsertMember(original, { login: '@Bob', name: 'Bob', role: 'editor', addedBy: '@alice' }, NOW);
  assert.equal(original.members.length, 0);
  assert.deepEqual(added.members, [{ login: 'Bob', name: 'Bob', role: 'editor', addedAt: NOW, addedBy: 'alice' }]);

  const updated = upsertMember(added, { login: 'bob', role: 'reviewer', name: 'Robert' }, LATER);
  assert.equal(updated.members.length, 1);
  assert.deepEqual(updated.members[0], {
    login: 'Bob',
    name: 'Robert',
    role: 'reviewer',
    addedAt: NOW,
    addedBy: 'alice',
  });
  assert.equal(added.members[0].role, 'editor', 'previous data is untouched');

  expectThrow(() => upsertMember(added, { login: 'carol', role: 'superuser' as never }, NOW), /not a supported role/);
  expectThrow(() => upsertMember(added, { login: '  ', role: 'viewer' }, NOW), /login is required/);
  expectThrow(() => upsertMember(added, { login: 'has space', role: 'viewer' }, NOW), /spaces/);
  expectThrow(() => upsertMember(added, { login: 'carol', role: 'viewer' }, 'not-a-date'), /valid date/);
});

test('removeMember and role changes never remove or demote the last owner', () => {
  const noOwner = collab();
  assert.equal(hasOwner(noOwner), false);

  const soleOwnerMember = upsertMember(noOwner, { login: 'Root', role: 'owner' }, NOW);
  assert.equal(hasOwner(soleOwnerMember), true);
  expectThrow(() => removeMember(soleOwnerMember, 'root'), /last owner/);
  expectThrow(() => upsertMember(soleOwnerMember, { login: 'root', role: 'editor' }, LATER), /last owner/);
  // ownerLogin is already unset, so clearing it is a no-op and the owner member remains.
  assert.equal(hasOwner(setOwner(soleOwnerMember, '')), true);

  // A second owner allows removing or demoting the first, but the remaining owner is then protected.
  const secondOwner = upsertMember(soleOwnerMember, { login: 'Backup', role: 'owner' }, NOW);
  assert.deepEqual(removeMember(secondOwner, 'BACKUP').members.map((member) => member.login), ['Root']);
  const demoted = upsertMember(secondOwner, { login: 'root', role: 'administrator' }, LATER);
  assert.equal(demoted.members.find((member) => member.login === 'Root')?.role, 'administrator');
  expectThrow(() => removeMember(demoted, 'backup'), /last owner/);

  // Removing an unknown login is a no-op.
  assert.equal(removeMember(secondOwner, 'nobody'), secondOwner);
  assert.equal(removeMember(secondOwner, ''), secondOwner);

  // With ownerLogin set, ownership survives removing or demoting member entries.
  const primary = setOwner(demoted, 'alice');
  const withoutBackup = removeMember(primary, 'BACKUP');
  assert.deepEqual(withoutBackup.members.map((member) => member.login), ['Root']);
  assert.deepEqual(resolveActorRole(withoutBackup, 'alice'), { role: 'owner', source: 'owner' });
  // Backup was the only owner-role member, but alice is ownerLogin, so demoting Backup is allowed.
  const demotedBackup = upsertMember(primary, { login: 'backup', role: 'viewer' }, LATER);
  assert.equal(demotedBackup.members.find((member) => member.login === 'Backup')?.role, 'viewer');
});

test('setOwner transfers or clears ownerLogin while preserving an owner', () => {
  const base = collab({ members: [{ login: 'Bob', role: 'editor', addedAt: NOW }] });
  const owned = setOwner(base, ' @Alice ');
  assert.equal(owned.ownerLogin, 'Alice');
  assert.equal(base.ownerLogin, undefined);
  assert.deepEqual(resolveActorRole(owned, 'alice'), { role: 'owner', source: 'owner' });

  const transferred = setOwner(owned, 'bob');
  assert.equal(transferred.ownerLogin, 'bob');
  assert.deepEqual(resolveActorRole(transferred, 'alice'), { role: 'viewer', source: 'viewer' });
  assert.deepEqual(resolveActorRole(transferred, 'bob'), { role: 'owner', source: 'owner' });

  // Clearing ownerLogin is refused when no owner-role member remains.
  expectThrow(() => setOwner(owned, ''), /last owner/);
  expectThrow(() => setOwner(transferred, ''), /last owner/);

  // Clearing works when an owner member remains.
  const ownerMember = upsertMember(owned, { login: 'root', role: 'owner' }, NOW);
  const cleared = setOwner(ownerMember, '');
  assert.equal('ownerLogin' in cleared, false);
  assert.deepEqual(resolveActorRole(cleared, 'root'), { role: 'owner', source: 'member' });

  expectThrow(() => setOwner(base, 'bad login'), /spaces/);
});

/* ------------------------------------------------------------------ reviews */

test('createReviewRequest validates inputs, dedupes reviewers and generates ids', () => {
  const original = collab();
  const created = createReviewRequest(
    original,
    {
      id: 'rev_1',
      path: PATH_A,
      title: '  Guide update  ',
      summary: ' Adds a section\r\n ',
      author: '@alice',
      reviewers: ['Bob', 'bob', 'CAROL'],
      baseSha: 'ABC1234',
    },
    NOW
  );
  assert.equal(original.reviews.length, 0);
  assert.equal(created.reviews.length, 1);
  const item = created.reviews[0];
  assert.equal(item.id, 'rev_1');
  assert.equal(item.path, PATH_A);
  assert.equal(item.title, 'Guide update');
  assert.equal(item.summary, 'Adds a section');
  assert.equal(item.author, 'alice');
  assert.equal(item.status, 'open');
  assert.equal(item.createdAt, NOW);
  assert.equal(item.updatedAt, NOW);
  assert.deepEqual(item.reviewers, ['Bob', 'CAROL']);
  assert.equal(item.baseSha, 'ABC1234');
  assert.deepEqual(item.decisions, []);

  const md = createReviewRequest(created, { path: PATH_B, title: 'Blocks', summary: '', author: 'bob', baseSha: null }, LATER);
  assert.equal(md.reviews[1].path, PATH_B);
  assert.equal(md.reviews[1].baseSha, null);

  const generated = createReviewRequest(created, { path: PATH_A, title: 'Auto', summary: '', author: 'bob', reviewers: [] }, NOW);
  assert.match(generated.reviews[1].id, /^rev_/);
  const generatedAgain = createReviewRequest(generated, { path: PATH_A, title: 'Auto 2', summary: '', author: 'bob', reviewers: [] }, NOW);
  assert.notEqual(generatedAgain.reviews[2].id, generated.reviews[1].id);

  for (const badPath of ['', 'guide.txt', '../escape.mdx', '/abs.mdx', 'a\\b.mdx', 'a//b.mdx', 'has space.mdx', 'a/./b.mdx']) {
    expectThrow(
      () => createReviewRequest(original, { path: badPath, title: 'T', summary: '', author: 'alice' }, NOW),
      /path/i
    );
  }
  expectThrow(() => createReviewRequest(original, { path: PATH_A, title: '   ', summary: '', author: 'alice' }, NOW), /title is required/);
  expectThrow(() => createReviewRequest(original, { path: PATH_A, title: 'x'.repeat(201), summary: '', author: 'alice' }, NOW), /title/);
  expectThrow(() => createReviewRequest(original, { path: PATH_A, title: 'T', summary: 'x'.repeat(2001), author: 'alice' }, NOW), /summary/);
  expectThrow(() => createReviewRequest(original, { path: PATH_A, title: 'T', summary: '', author: '' }, NOW), /author is required/);
  expectThrow(
    () => createReviewRequest(original, { path: PATH_A, title: 'T', summary: '', author: 'alice', reviewers: 'bob' as never }, NOW),
    /array/
  );
  expectThrow(() => createReviewRequest(created, { id: 'rev_1', path: PATH_A, title: 'T', summary: '', author: 'alice' }, NOW), /already in use/);
  expectThrow(() => createReviewRequest(original, { id: 'bad id', path: PATH_A, title: 'T', summary: '', author: 'alice' }, NOW), /Review ID/);
  expectThrow(() => createReviewRequest(original, { path: PATH_A, title: 'T', summary: '', author: 'alice', baseSha: 'nope' }, NOW), /SHA/);
  expectThrow(() => createReviewRequest(original, { path: PATH_A, title: 'T', summary: '', author: 'alice' }, 'nonsense'), /valid date/);
});

test('applyReviewDecision updates status from the latest decision of each required reviewer', () => {
  assert.equal(decideReview, applyReviewDecision);
  const base = createReviewRequest(
    collab(),
    { id: 'rev_1', path: PATH_A, title: 'Guide', summary: '', author: 'alice', reviewers: ['alice', 'bob'] },
    NOW
  );

  expectThrow(() => applyReviewDecision(base, { id: 'missing', reviewer: 'alice', decision: 'approved' }, LATER), /not found/);
  expectThrow(() => applyReviewDecision(base, { id: 'rev_1', reviewer: '', decision: 'approved' }, LATER), /Reviewer is required/);
  expectThrow(() => applyReviewDecision(base, { id: 'rev_1', reviewer: 'alice', decision: 'maybe' as never }, LATER), /decision must be/);

  const commented = applyReviewDecision(base, { id: 'rev_1', reviewer: 'alice', decision: 'commented', note: '  Looking  ' }, LATER);
  assert.equal(commented.reviews[0].status, 'open');
  assert.deepEqual(commented.reviews[0].decisions[0], { reviewer: 'alice', decision: 'commented', note: 'Looking', at: LATER });
  assert.equal(commented.reviews[0].updatedAt, LATER);
  assert.equal(base.reviews[0].decisions.length, 0, 'input data is not mutated');

  const firstApproval = applyReviewDecision(base, { id: 'rev_1', reviewer: 'ALICE', decision: 'approved' }, LATER);
  assert.equal(firstApproval.reviews[0].status, 'open', 'second reviewer has not approved yet');

  const changes = applyReviewDecision(firstApproval, { id: 'rev_1', reviewer: 'bob', decision: 'changes_requested', note: 'Fix typo' }, LATER);
  assert.equal(changes.reviews[0].status, 'changes_requested');

  const bothApproved = applyReviewDecision(changes, { id: 'rev_1', reviewer: 'bob', decision: 'approved' }, '2026-12-18T14:00:00.000Z');
  assert.equal(bothApproved.reviews[0].status, 'approved', 'bob approval replaces his changes request; alice still approved');
  assert.equal(bothApproved.reviews[0].decisions.length, 3);
  const aliceChanges = applyReviewDecision(bothApproved, { id: 'rev_1', reviewer: 'alice', decision: 'changes_requested' }, '2026-12-18T14:30:00.000Z');
  assert.equal(aliceChanges.reviews[0].status, 'changes_requested');
  const bothApprovedAgain = applyReviewDecision(aliceChanges, { id: 'rev_1', reviewer: 'alice', decision: 'approved' }, '2026-12-18T14:45:00.000Z');
  assert.equal(bothApprovedAgain.reviews[0].status, 'approved');
  assert.equal(bothApprovedAgain.reviews[0].decisions.length, 5);

  const bothApprovedFresh = applyReviewDecision(firstApproval, { id: 'rev_1', reviewer: 'bob', decision: 'approved' }, '2026-12-18T14:00:00.000Z');
  assert.equal(bothApprovedFresh.reviews[0].status, 'approved');

  const rejected = applyReviewDecision(bothApprovedFresh, { id: 'rev_1', reviewer: 'alice', decision: 'rejected', note: 'Outdated' }, '2026-12-18T15:00:00.000Z');
  assert.equal(rejected.reviews[0].status, 'rejected');
  const reapproved = applyReviewDecision(rejected, { id: 'rev_1', reviewer: 'alice', decision: 'approved' }, '2026-12-18T16:00:00.000Z');
  assert.equal(reapproved.reviews[0].status, 'approved', 'latest decision per reviewer wins when both approved');
  assert.equal(reapproved.reviews[0].decisions.length, 4);

  // Withdrawing a rejection with another reviewer still pending reopens the request.
  const rejectedByAlice = applyReviewDecision(base, { id: 'rev_1', reviewer: 'alice', decision: 'rejected' }, '2026-12-18T14:00:00.000Z');
  assert.equal(rejectedByAlice.reviews[0].status, 'rejected');
  const withdrawn = applyReviewDecision(rejectedByAlice, { id: 'rev_1', reviewer: 'alice', decision: 'approved' }, '2026-12-18T14:10:00.000Z');
  assert.equal(withdrawn.reviews[0].status, 'open', 'bob has not decided yet');
  assert.equal(
    applyReviewDecision(withdrawn, { id: 'rev_1', reviewer: 'bob', decision: 'approved' }, '2026-12-18T14:20:00.000Z').reviews[0].status,
    'approved'
  );

  // Reviewers list empty: a single approval approves the request.
  const openReview = createReviewRequest(collab(), { id: 'rev_2', path: PATH_A, title: 'Open', summary: '', author: 'alice' }, NOW);
  assert.equal(applyReviewDecision(openReview, { id: 'rev_2', reviewer: 'anyone', decision: 'approved' }, LATER).reviews[0].status, 'approved');
  // Non-listed reviewer: recorded, but does not satisfy listed reviewers.
  assert.equal(applyReviewDecision(base, { id: 'rev_1', reviewer: 'carol', decision: 'approved' }, LATER).reviews[0].status, 'open');
  // Round-trip through validator.
  assert.deepEqual(validateCollaborationData(JSON.parse(JSON.stringify(reapproved))), reapproved);
});

/* ----------------------------------------------------------------- comments */

test('addComment validates anchors, length limits and generates ids', () => {
  const original = collab();
  const created = addComment(
    original,
    { id: 'cmt_1', path: PATH_A, body: '  Line one\r\nline two\u0000  ', author: '@Bob', heading: '  Saving  ', section: 'Details', revisionSha: 'abc1234' },
    NOW
  );
  assert.equal(original.comments.length, 0);
  const item = created.comments[0];
  assert.equal(item.id, 'cmt_1');
  assert.equal(item.path, PATH_A);
  assert.equal(item.body, 'Line one\nline two');
  assert.equal(item.author, 'Bob');
  assert.equal(item.heading, 'Saving');
  assert.equal(item.section, 'Details');
  assert.equal(item.revisionSha, 'abc1234');
  assert.equal(item.createdAt, NOW);
  assert.equal(item.resolved, false);
  assert.deepEqual(item.replies, []);
  assert.equal(COMMENT_ANCHOR_NOTE, COMMENT_ANCHOR_NOTE.trim());
  assert.match(COMMENT_ANCHOR_NOTE, /not to live text offsets/i);
  assert.match(COMMENT_ANCHOR_NOTE, /heading/i);

  const plain = addComment(created, { path: PATH_B, body: 'Second', author: 'carol' }, NOW);
  assert.match(plain.comments[1].id, /^cmt_/);
  assert.equal('heading' in plain.comments[1], false);
  assert.equal('section' in plain.comments[1], false);
  assert.equal('revisionSha' in plain.comments[1], false);

  const minimal = addComment(collab(), { path: PATH_A, body: 'ok', author: 'bob', heading: '  ', section: '' }, NOW);
  assert.equal('heading' in minimal.comments[0], false);
  assert.equal('section' in minimal.comments[0], false);

  for (const badPath of ['', 'guide.txt', '../x.mdx', '/x.mdx', 'a\\b.mdx']) {
    expectThrow(() => addComment(original, { path: badPath, body: 'Body', author: 'bob' }, NOW), /path/i);
  }
  expectThrow(() => addComment(original, { path: PATH_A, body: '', author: 'bob' }, NOW), /cannot be empty/);
  expectThrow(() => addComment(original, { path: PATH_A, body: '  \n\t ', author: 'bob' }, NOW), /cannot be empty/);
  expectThrow(() => addComment(original, { path: PATH_A, body: 'x'.repeat(5001), author: 'bob' }, NOW), /5000/);
  assert.equal(addComment(original, { path: PATH_A, body: 'x'.repeat(5000), author: 'bob' }, NOW).comments[0].body.length, 5000);
  expectThrow(() => addComment(original, { path: PATH_A, body: 'Body', author: 'bob', heading: 'h'.repeat(201) }, NOW), /heading/);
  expectThrow(() => addComment(original, { path: PATH_A, body: 'Body', author: 'bob', revisionSha: 'not-a-sha' }, NOW), /SHA/);
  expectThrow(() => addComment(original, { path: PATH_A, body: 'Body', author: '   ' }, NOW), /author is required/);
  expectThrow(() => addComment(created, { id: 'cmt_1', path: PATH_A, body: 'Dup', author: 'bob' }, NOW), /already in use/);
  expectThrow(() => addComment(original, { id: 'bad id', path: PATH_A, body: 'Body', author: 'bob' }, NOW), /Comment ID/);
});

test('resolveComment, addCommentReply and listCommentsForPath behave immutably', () => {
  let data = collab();
  data = addComment(data, { id: 'cmt_old', path: PATH_A, body: 'Oldest', author: 'alice' }, '2026-12-18T10:00:00.000Z');
  data = addComment(data, { id: 'cmt_new', path: PATH_A, body: 'Newest', author: 'bob' }, '2026-12-18T11:00:00.000Z');
  data = addComment(data, { id: 'cmt_other', path: PATH_B, body: 'Elsewhere', author: 'bob' }, '2026-12-18T11:30:00.000Z');

  assert.deepEqual(listCommentsForPath(data, PATH_A).map((item) => item.id), ['cmt_new', 'cmt_old']);
  assert.deepEqual(listCommentsForPath(data, PATH_B).map((item) => item.id), ['cmt_other']);
  assert.deepEqual(listCommentsForPath(data, 'src/content/docs/unknown.mdx'), []);
  assert.deepEqual(listCommentsForPath(data, '   '), []);

  const resolved = resolveComment(data, { id: 'cmt_old', resolvedBy: '@Alice' }, LATER);
  assert.equal(resolved.comments[0].resolved, true);
  assert.equal(resolved.comments[0].resolvedBy, 'Alice');
  assert.equal(resolved.comments[0].resolvedAt, LATER);
  assert.equal(data.comments[0].resolved, false, 'input untouched');
  assert.deepEqual(listCommentsForPath(resolved, PATH_A, { includeResolved: false }).map((item) => item.id), ['cmt_new']);
  assert.deepEqual(listCommentsForPath(resolved, PATH_A).map((item) => item.id), ['cmt_new', 'cmt_old']);

  const reResolved = resolveComment(resolved, { id: 'cmt_old' }, '2026-12-18T14:00:00.000Z');
  assert.equal(reResolved.comments[0].resolvedBy, 'Alice');
  assert.equal(reResolved.comments[0].resolvedAt, '2026-12-18T14:00:00.000Z');

  const reopened = resolveComment(resolved, { id: 'cmt_old', resolved: false }, '2026-12-18T15:00:00.000Z');
  assert.equal(reopened.comments[0].resolved, false);
  assert.equal('resolvedBy' in reopened.comments[0], false);
  assert.equal('resolvedAt' in reopened.comments[0], false);
  expectThrow(() => resolveComment(data, { id: 'missing' }, LATER), /not found/);
  expectThrow(() => resolveComment(data, { id: 'cmt_old', resolved: 'yes' as never }, LATER), /true or false/);

  const withReply = addCommentReply(data, { commentId: 'cmt_old', body: '  Reply text  ', author: '@Carol' }, LATER);
  assert.equal(data.comments[0].replies.length, 0);
  assert.equal(withReply.comments[0].replies.length, 1);
  const reply = withReply.comments[0].replies[0];
  assert.match(reply.id, /^rep_/);
  assert.equal(reply.body, 'Reply text');
  assert.equal(reply.author, 'Carol');
  assert.equal(reply.createdAt, LATER);
  const withExplicitReply = addCommentReply(withReply, { commentId: 'cmt_old', id: 'rep_fixed', body: 'Again', author: 'dave' }, LATER);
  assert.equal(withExplicitReply.comments[0].replies[1].id, 'rep_fixed');
  expectThrow(() => addCommentReply(data, { commentId: 'missing', body: 'x', author: 'bob' }, LATER), /not found/);
  expectThrow(() => addCommentReply(data, { commentId: 'cmt_old', body: '  ', author: 'bob' }, LATER), /cannot be empty/);
  expectThrow(() => addCommentReply(data, { commentId: 'cmt_old', body: 'x'.repeat(5001), author: 'bob' }, LATER), /5000/);
  expectThrow(() => addCommentReply(withReply, { commentId: 'cmt_old', id: reply.id, body: 'dup', author: 'bob' }, LATER), /already in use/);
  assert.deepEqual(validateCollaborationData(JSON.parse(JSON.stringify(withExplicitReply))), withExplicitReply);
});

test('reviewSummary counts reviews by status and comment resolution', () => {
  const empty = reviewSummary(DEFAULT_COLLABORATION);
  assert.deepEqual(empty, {
    totalReviews: 0,
    openReviews: 0,
    approvedReviews: 0,
    rejectedReviews: 0,
    changesRequestedReviews: 0,
    closedReviews: 0,
    reviewsByStatus: { open: 0, approved: 0, rejected: 0, changes_requested: 0, closed: 0 },
    totalComments: 0,
    unresolvedComments: 0,
    resolvedComments: 0,
  });

  const data = collab({
    reviews: [
      review({ id: 'rev_1', status: 'open' }),
      review({ id: 'rev_2', status: 'approved' }),
      review({ id: 'rev_3', status: 'approved' }),
      review({ id: 'rev_4', status: 'rejected' }),
      review({ id: 'rev_5', status: 'changes_requested' }),
      review({ id: 'rev_6', status: 'closed' }),
    ],
    comments: [
      comment({ id: 'cmt_1', resolved: true, resolvedBy: 'bob', resolvedAt: NOW }),
      comment({ id: 'cmt_2', resolved: false }),
      comment({ id: 'cmt_3', resolved: false }),
    ],
  });
  assert.deepEqual(reviewSummary(data), {
    totalReviews: 6,
    openReviews: 1,
    approvedReviews: 2,
    rejectedReviews: 1,
    changesRequestedReviews: 1,
    closedReviews: 1,
    reviewsByStatus: { open: 1, approved: 2, rejected: 1, changes_requested: 1, closed: 1 },
    totalComments: 3,
    unresolvedComments: 2,
    resolvedComments: 1,
  });
});

/* ----------------------------------------------------------------- activity */

test('createActivityEvent sanitizes summary, actor, commit SHA and metadata', () => {
  assert.equal(MAX_ACTIVITY_EVENTS, 250);
  assert.equal(ACTIVITY_FALLBACK.version, 1);
  assert.deepEqual(ACTIVITY_FALLBACK.events, []);
  assert.equal(ACTIVITY_TYPES.length, 29);
  assert.deepEqual(new Set(ACTIVITY_TYPES), new Set(Object.keys(ACTIVITY_TYPE_LABELS)));
  for (const type of ACTIVITY_TYPES) assert.ok(ACTIVITY_TYPE_LABELS[type].length > 3);

  const event = createActivityEvent(
    {
      type: 'document.edited',
      summary: '  Fixed\u0000 typo\nin intro  ' + 'x'.repeat(600),
      targetPath: '  src/content/docs/a.mdx\u0007 ',
      commitSha: 'ABCDEF1234567',
      metadata: {
        words: 12,
        ok: true,
        none: null,
        nested: { a: 1 } as never,
        badNumber: Number.NaN,
        apiToken: 'leak-me',
        password: 'hunter2',
        deep: '  a\u0007b  ',
      },
    },
    'alice',
    NOW,
    'evt_1'
  );
  assert.equal(event.id, 'evt_1');
  assert.equal(event.type, 'document.edited');
  assert.equal(event.actor, 'alice');
  assert.equal(event.at, NOW);
  assert.ok(event.summary.startsWith('Fixed typo in intro '));
  assert.equal(event.summary.length, 500);
  assert.equal(/[\u0000-\u001F\u007F]/.test(event.summary), false);
  assert.equal(event.targetPath, 'src/content/docs/a.mdx');
  assert.equal(event.commitSha, 'abcdef1234567');
  assert.deepEqual(event.metadata, { words: 12, ok: true, none: null, deep: 'a b' });
  assert.equal('apiToken' in (event.metadata ?? {}), false);
  assert.equal('password' in (event.metadata ?? {}), false);

  const empty = createActivityEvent({ type: 'deployment.published', summary: '' }, '', LATER);
  assert.match(empty.id, /^act_/);
  assert.equal(empty.actor, 'unknown');
  assert.equal('targetPath' in empty, false);
  assert.equal('commitSha' in empty, false);
  assert.equal('metadata' in empty, false);
  const another = createActivityEvent({ type: 'deployment.published', summary: 'x', commitSha: 'not-a-sha', metadata: { token: 'nope' } }, 'bob', LATER);
  assert.notEqual(another.id, empty.id);
  assert.equal('commitSha' in another, false);
  assert.equal('metadata' in another, false);

  expectThrow(() => createActivityEvent({ type: 'document.exploded' as never, summary: 'x' }, 'alice', NOW), /Unsupported activity type/);
  expectThrow(() => createActivityEvent({ type: 'document.created', summary: 5 as never }, 'alice', NOW), /summary must be text/);
  expectThrow(() => createActivityEvent({ type: 'document.created', summary: 'x' }, 'alice', 'bad-date'), /valid date/);
  expectThrow(() => createActivityEvent({ type: 'document.created', summary: 'x' }, 'alice', NOW, 'bad id'), /event ID/);
});

test('validateActivityData drops malformed events, dedupes ids and caps the log', () => {
  assert.deepEqual(validateActivityData(ACTIVITY_FALLBACK), ACTIVITY_FALLBACK);
  expectThrow(() => validateActivityData(null), /JSON object/);
  expectThrow(() => validateActivityData({ version: 2, events: [] }), /unsupported version/);
  expectThrow(() => validateActivityData({ version: 1, events: {} }), /events array/);

  const good = createActivityEvent({ type: 'document.created', summary: 'Hello', metadata: { token: 'x', words: 3 } }, 'alice', NOW, 'evt_good');
  const data = validateActivityData({
    version: 1,
    events: [
      { ...good, extra: 'dropped' },
      { ...good, summary: 'duplicate id is dropped' },
      { id: 'evt_bad_type', type: 'document.exploded', actor: 'a', at: NOW, summary: 'x' },
      { id: 'evt_bad_at', type: 'document.created', actor: 'a', at: 'yesterday', summary: 'x' },
      { id: 'bad id', type: 'document.created', actor: 'a', at: NOW, summary: 'x' },
      null,
      {
        id: 'evt_len',
        type: 'document.edited',
        actor: '',
        at: LATER,
        summary: 'y'.repeat(700),
        metadata: { ok: 'yes', bad: { nested: true }, secretKey: 'drop', 'bad key': 'drop' },
        unknownField: true,
      },
    ],
  });
  assert.equal(data.events.length, 2);
  assert.deepEqual(data.events[0], { ...good, metadata: { words: 3 } });
  assert.deepEqual(data.events[1], {
    id: 'evt_len',
    type: 'document.edited',
    actor: 'unknown',
    at: LATER,
    summary: 'y'.repeat(500),
    metadata: { ok: 'yes' },
  });
  assert.deepEqual(Object.keys(data.events[1]).sort(), ['actor', 'at', 'id', 'metadata', 'summary', 'type']);

  const many = Array.from({ length: 300 }, (_, index) =>
    createActivityEvent({ type: 'document.created', summary: 'n' + index }, 'alice', NOW, 'evt_' + index)
  );
  assert.equal(validateActivityData({ version: 1, events: many }).events.length, MAX_ACTIVITY_EVENTS);
  assert.equal(validateActivityData({ version: 1, events: many }).events[0].id, 'evt_0');
});

test('appendActivityEvent prepends newest first, replaces same ids and respects caps', () => {
  const e1 = createActivityEvent({ type: 'document.created', summary: 'one' }, 'alice', NOW, 'evt_1');
  const e2 = createActivityEvent({ type: 'document.edited', summary: 'two' }, 'alice', LATER, 'evt_2');
  const e3 = createActivityEvent({ type: 'comment.created', summary: 'three' }, 'bob', LATER, 'evt_3');

  const one = appendActivityEvent(ACTIVITY_FALLBACK, e1);
  assert.deepEqual(one.events.map((event) => event.id), ['evt_1']);
  assert.equal(ACTIVITY_FALLBACK.events.length, 0, 'fallback is never mutated');

  const two = appendActivityEvent(one, e2);
  assert.deepEqual(two.events.map((event) => event.id), ['evt_2', 'evt_1']);
  const three = appendActivityEvent(two, e3, 2);
  assert.deepEqual(three.events.map((event) => event.id), ['evt_3', 'evt_2']);
  assert.deepEqual(two.events.map((event) => event.id), ['evt_2', 'evt_1'], 'input is not mutated');

  const updated = appendActivityEvent(two, { ...e1, summary: 'one updated' }, 10);
  assert.deepEqual(updated.events.map((event) => event.id), ['evt_1', 'evt_2']);
  assert.equal(updated.events[0].summary, 'one updated');

  assert.equal(appendActivityEvent(two, e3, 0).events.length, 1);
  expectThrow(() => appendActivityEvent(two, { ...e3, type: 'nope' as never }), /invalid activity event/);
  expectThrow(() => appendActivityEvent({ version: 1, events: null as never }, e3), /events array/);
});

test('activityDescription, filterActivity and activitySummary produce deterministic output', () => {
  const edited: ActivityEvent = {
    id: 'evt_1',
    type: 'document.edited',
    actor: 'alice',
    at: '2026-12-18T11:00:00.000Z',
    summary: 'Fixed typo',
    targetPath: PATH_A,
    commitSha: 'abcdef1234567890',
  };
  assert.equal(activityDescription(edited), 'alice edited ' + PATH_A + ': Fixed typo (abcdef1)');
  assert.equal(
    activityDescription({ id: 'evt_0', type: 'document.created', actor: 'bob', at: NOW, summary: '' }),
    'bob created'
  );
  for (const type of ACTIVITY_TYPES) {
    const text = activityDescription({ id: 'x', type, actor: 'alice', at: NOW, summary: '' });
    assert.ok(text.startsWith('alice '), type);
    assert.equal(text.includes('undefined'), false, type);
  }

  const events: ActivityEvent[] = [
    { id: 'a', type: 'document.edited', actor: 'Alice', at: '2026-12-18T11:00:00.000Z', summary: 'edit 1', targetPath: 'src/content/docs/guides/a.mdx' },
    { id: 'b', type: 'document.created', actor: 'bob', at: '2026-12-16T12:00:00.000Z', summary: 'create 1', targetPath: 'src/content/docs/guides/b.mdx' },
    { id: 'c', type: 'asset.uploaded', actor: 'alice', at: '2026-12-11T11:59:59.000Z', summary: 'upload', targetPath: 'public/images/x.png' },
    { id: 'd', type: 'document.edited', actor: 'carol', at: '2026-12-11T12:00:00.000Z', summary: 'edit 2', targetPath: 'src/content/docs/other.mdx' },
  ];
  assert.deepEqual(filterActivity(events, { type: 'document.edited' }).map((event) => event.id), ['a', 'd']);
  assert.deepEqual(filterActivity(events, { type: ['asset.uploaded', 'document.created'] }).map((event) => event.id), ['b', 'c']);
  assert.deepEqual(filterActivity(events, { actor: 'ALICE' }).map((event) => event.id), ['a', 'c']);
  assert.deepEqual(filterActivity(events, { targetPath: 'public/images/x.png' }).map((event) => event.id), ['c']);
  assert.deepEqual(filterActivity(events, { targetPath: 'src/content/docs/' }).map((event) => event.id), ['a', 'b', 'd']);
  assert.deepEqual(filterActivity(events, { limit: 2 }).map((event) => event.id), ['a', 'b']);
  assert.deepEqual(filterActivity(events, { limit: 0 }), []);
  assert.deepEqual(filterActivity(events, { type: 'document.edited', actor: 'carol', targetPath: 'src/content/docs/', limit: 5 }).map((event) => event.id), ['d']);
  assert.equal(filterActivity(events).length, 4);
  assert.deepEqual(filterActivity(events, { type: 'schedule.queued' }), []);

  const now = '2026-12-18T12:00:00.000Z';
  const all = activitySummary(events, { now });
  assert.equal(all.total, 4);
  assert.deepEqual(all.byType, { 'document.edited': 2, 'document.created': 1, 'asset.uploaded': 1 });
  assert.equal(all.since, null);

  const week = activitySummary(events, { days: 7, now });
  assert.equal(week.total, 3, 'asset one second before the 7-day cutoff is excluded; boundary event is included');
  assert.equal(week.since, '2026-12-11T12:00:00.000Z');
  assert.deepEqual(week.byType, { 'document.edited': 2, 'document.created': 1 });

  const singleDay = activitySummary(events, { days: 1, now });
  assert.equal(singleDay.total, 1);
  assert.deepEqual(singleDay.byType, { 'document.edited': 1 });

  assert.equal(activitySummary(events, { days: 0, now }).total, 4);
  assert.equal(activitySummary(events, { days: Number.NaN, now }).total, 4);
});

function fakeCmsStore() {
  let text: string | null = null;
  let sha: string | null = null;
  let counter = 1;
  const requests: Array<{ message: string; files: Array<{ path: string; content: string }>; expectedShas: Record<string, string | null>; expectedHeadSha: string }> = [];
  const client = {
    async readText(_path: string) {
      return text === null ? null : { text, sha };
    },
    async resolveHead() {
      return 'head-1';
    },
    async commitFiles(request: { message: string; files: Array<{ path: string; content: string }>; expectedShas: Record<string, string | null>; expectedHeadSha: string }) {
      requests.push(request);
      text = request.files[0].content;
      counter += 1;
      sha = 'blob-' + counter;
      return { commitSha: 'c'.repeat(40), headSha: 'head-' + counter, fileShas: { [request.files[0].path]: sha } };
    },
  };
  return { store: new CmsStore(client as unknown as GitHubClient), requests };
}

test('recordActivity appends through the guarded CmsStore JSON update path', async () => {
  const { store, requests } = fakeCmsStore();
  const first = createActivityEvent({ type: 'schedule.queued', summary: 'Queued guide', targetPath: PATH_A }, 'alice', NOW, 'evt_first');
  const second = createActivityEvent({ type: 'automation.executed', summary: 'Ran report' }, 'bob', LATER, 'evt_second');

  const result1 = await recordActivity(store, first);
  assert.equal(result1.attempts, 1);
  assert.deepEqual(result1.data.events.map((event) => event.id), ['evt_first']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].message, 'chore(cms): record activity');
  assert.equal(requests[0].files[0].path, CMS_PATHS.activity);
  assert.equal(requests[0].files[0].path, '.docs-cms/activity.json');
  assert.equal(requests[0].expectedShas[CMS_PATHS.activity], null);
  assert.deepEqual(JSON.parse(requests[0].files[0].content), { version: 1, events: [first] });

  const result2 = await recordActivity(store, second, { maxAttempts: 1 });
  assert.equal(result2.attempts, 1);
  assert.deepEqual(result2.data.events.map((event) => event.id), ['evt_second', 'evt_first']);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].expectedShas[CMS_PATHS.activity], 'blob-2');
  const persisted: ActivityData = JSON.parse(JSON.stringify(result2.data));
  assert.deepEqual(validateActivityData(persisted), result2.data);
});
