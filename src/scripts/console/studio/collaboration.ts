/*
 * Studio module: Collaboration & access (Phase 12).
 *
 * Repository-backed workspace owner/default role, explicit members, review
 * requests, document comments and the best-effort activity log. Every write
 * goes through CmsStore.updateJson() so the expected blob SHA and branch head
 * are read fresh before committing. Role checks here are advisory workflow
 * guards only — GitHub token scopes and repository permissions remain the
 * authoritative write boundary (see SECURITY_BOUNDARY_NOTE).
 */
import type { StudioActivityInput, StudioContext } from './types.ts';
import {
  CMS_PATHS,
  CMS_ROLES,
  type ActivityEvent,
  type ActivityType,
  type CmsMember,
  type CmsPermission,
  type CmsRole,
  type CollaborationData,
  type DocumentComment,
  type ReviewDecisionValue,
  type ReviewRequest,
  type ReviewStatus,
} from '../../../lib/cms/models.ts';
import {
  COMMENT_ANCHOR_NOTE,
  DEFAULT_COLLABORATION,
  ROLE_PERMISSIONS,
  SECURITY_BOUNDARY_NOTE,
  addComment,
  addCommentReply,
  applyReviewDecision,
  createReviewRequest,
  describeRole,
  permissionLabel,
  removeMember,
  resolveActorRole,
  resolveComment,
  reviewSummary,
  roleLabel,
  setOwner,
  upsertMember,
  validateCollaborationData,
} from '../../../lib/cms/permissions.ts';
import {
  ACTIVITY_TYPES,
  ACTIVITY_TYPE_LABELS,
  activitySummary,
  filterActivity,
} from '../../../lib/cms/activity.ts';
import { createStore, permissionIssue, readActivity, readCollaboration, studioErrorMessage } from './data.ts';
import {
  button,
  el,
  emptyState,
  errorState,
  field,
  formatDate,
  loadingState,
  moduleHeader,
  notice,
  panel,
  pill,
  selectInput,
  shortSha,
  textArea,
  textInput,
  type Tone,
} from './ui.ts';

type CollabTab = 'members' | 'reviews' | 'comments' | 'activity';

interface CollabWriteResult {
  data: CollaborationData;
  commitSha: string | null;
}

type CollabWriteOutcome = ({ ok: true } & CollabWriteResult) | { ok: false; error: string };

interface FinishOptions {
  event: StudioActivityInput;
  flash: string;
  toastTitle: string;
  toastMessage: string;
  identityChanged?: boolean;
  render: () => void;
}

interface ActivityViewState {
  events: ActivityEvent[];
  error: string | null;
  loading: boolean;
}

const DECISION_LABELS: Record<ReviewDecisionValue, string> = {
  approved: 'Approved',
  rejected: 'Rejected',
  changes_requested: 'Changes requested',
  commented: 'Commented',
};

function reviewTone(status: ReviewStatus): Tone {
  if (status === 'approved') return 'ok';
  if (status === 'rejected') return 'err';
  if (status === 'changes_requested') return 'warn';
  if (status === 'open') return 'info';
  return 'neutral';
}

function roleTone(role: CmsRole): Tone {
  if (role === 'owner') return 'ok';
  if (role === 'administrator') return 'info';
  if (role === 'reviewer') return 'warn';
  return 'neutral';
}

function hiddenError(testid: string): HTMLElement {
  return el('p', { class: 'ad-studio-notice ad-tone-bg-err', role: 'alert', 'data-testid': testid, hidden: true });
}

function showError(node: HTMLElement, message: string): void {
  node.textContent = message;
  node.hidden = false;
}

function clearError(node: HTMLElement): void {
  node.textContent = '';
  node.hidden = true;
}

function actionDenied(ctx: StudioContext, permissions: CmsPermission[]): string | null {
  if (permissions.some((permission) => ctx.can(permission))) return null;
  return (
    'Your workspace role (' +
    ctx.role +
    ') does not include ' +
    permissions.map((permission) => permissionLabel(permission)).join(' or ') +
    '. Workspace roles are advisory workflow guards in this static deployment; GitHub repository permissions on the token remain the authoritative write boundary.'
  );
}

function commitUrlFor(repoUrl: string, sha: string): string | null {
  const safeSha = /^[0-9a-fA-F]{7,64}$/.test(sha) ? sha : null;
  const base = typeof repoUrl === 'string' ? repoUrl.replace(/\/+$/, '') : '';
  if (!safeSha || !/^https?:\/\//i.test(base)) return null;
  return base + '/commit/' + encodeURIComponent(safeSha);
}

function loginKey(value: string): string {
  return value.replace(/^@+/, '').toLowerCase();
}

function metadataDetails(metadata: Record<string, string | number | boolean | null>): HTMLElement {
  const entries = Object.entries(metadata).sort(([a], [b]) => a.localeCompare(b));
  const list = el('dl', { class: 'ad-studio-kv' });
  for (const [key, value] of entries) {
    list.append(
      el('dt', { text: key }),
      el('dd', { text: value === null ? 'null' : String(value) })
    );
  }
  return el(
    'details',
    { 'data-testid': 'activity-metadata' },
    el('summary', { text: 'Metadata (' + entries.length + ')' }),
    list
  );
}

export async function render(host: HTMLElement, ctx: StudioContext): Promise<void> {
  host.replaceChildren(loadingState('Loading collaboration records…'));

  const [collabResult, snapshotResult, activityResult] = await Promise.allSettled([
    readCollaboration(ctx),
    ctx.getSnapshot(),
    readActivity(ctx),
  ]);
  if (!host.isConnected) return;
  if (collabResult.status === 'rejected' || snapshotResult.status === 'rejected') {
    const reason = collabResult.status === 'rejected' ? collabResult.reason : (snapshotResult as PromiseRejectedResult).reason;
    host.replaceChildren(
      errorState(studioErrorMessage(reason, 'Collaboration'), () => {
        void render(host, ctx);
      })
    );
    return;
  }

  let collab: CollaborationData = collabResult.value.data;
  const snapshot = snapshotResult.value;
  let activityState: ActivityViewState =
    activityResult.status === 'fulfilled'
      ? { events: activityResult.value.data.events, error: null, loading: false }
      : { events: [], error: studioErrorMessage(activityResult.reason, 'Activity log'), loading: false };
  let activityStale = false;

  let activeTab: CollabTab = 'members';
  let selectedReviewId: string | null = null;
  let commentFilterPath = '';
  let replyOpenId: string | null = null;
  let identityStale = false;
  let flash: { tone: Tone; message: string } | null = null;

  /* ------------------------------------------------ filters and page scope */
  const contentRoot = ctx.config.contentRoot.replace(/\/+$/, '');
  const projectPrefix = ctx.project ? contentRoot + '/' + ctx.project.slug + '/' : null;
  const scopedPages = snapshot.pages.filter((page) => !projectPrefix || page.path.startsWith(projectPrefix));
  const pageOptions: Array<[string, string]> = scopedPages.map((page) => [page.path, page.path]);
  const defaultPagePath = scopedPages.find((page) => page.path === ctx.focusPath)?.path ?? scopedPages[0]?.path ?? '';

  function pageSelect(testid: string, label: string, preferred?: string): HTMLSelectElement {
    const wanted = preferred && scopedPages.some((page) => page.path === preferred) ? preferred : defaultPagePath;
    return selectInput(
      [['', pageOptions.length ? 'Select a page…' : 'No pages in this project snapshot'], ...pageOptions],
      { value: wanted, testid, label }
    );
  }

  let activityTypeFilter = '';
  let activitySearch = '';
  let activityPathPrefix = '';
  let activityLimit = 100;

  /* --------------------------------------------------------- shared DOM */
  const flashHost = el('div');
  const identityHost = el('div');
  const tabContentHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'collab-tab-content' });

  const securityNote = el(
    'div',
    { class: 'ad-studio-notice ad-tone-bg-warn ad-studio-stack', 'data-testid': 'collab-security-note', role: 'note' },
    el('strong', { text: 'Signed in as ' + ctx.actor + ' · workspace role ' + ctx.role }),
    el('span', { text: SECURITY_BOUNDARY_NOTE }),
    el('span', {
      text:
        'This static console cannot enforce server-side authorization. Workspace roles are advisory workflow guards only; ' +
        'actual write access is controlled by the GitHub token and repository permissions, and true enforcement requires an external auth backend.',
    })
  );

  const tabDefs: Array<[CollabTab, string, string]> = [
    ['members', 'Members & roles', 'collab-tab-members'],
    ['reviews', 'Reviews', 'collab-tab-reviews'],
    ['comments', 'Comments', 'collab-tab-comments'],
    ['activity', 'Activity log', 'collab-tab-activity'],
  ];
  const tabButtons = new Map<CollabTab, HTMLButtonElement>();
  const tabsNav = el('div', { class: 'ad-studio-tabs', role: 'tablist', 'aria-label': 'Collaboration areas' });
  for (const [id, label, testid] of tabDefs) {
    const tabButton = el('button', {
      type: 'button',
      class: 'ad-studio-tab',
      role: 'tab',
      'aria-selected': 'false',
      'data-testid': testid,
      text: label,
    });
    tabButton.addEventListener('click', () => selectTab(id));
    tabButtons.set(id, tabButton);
    tabsNav.append(tabButton);
  }

  function syncTabButtons(): void {
    for (const [id, tabButton] of tabButtons) {
      const active = id === activeTab;
      tabButton.classList.toggle('is-active', active);
      tabButton.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  function renderFlash(): void {
    if (!flash) {
      flashHost.replaceChildren();
      return;
    }
    flashHost.replaceChildren(notice(flash.message, flash.tone, 'collab-flash'));
  }

  function setFlash(tone: Tone, message: string): void {
    flash = { tone, message };
    renderFlash();
  }

  function renderIdentityNotice(): void {
    if (!identityStale) {
      identityHost.replaceChildren();
      return;
    }
    const resolved = resolveActorRole(collab, ctx.actor);
    const resolvedNote =
      resolved.role !== ctx.role ? ' The collaboration file now resolves ' + ctx.actor + ' to ' + resolved.role + '.' : '';
    identityHost.replaceChildren(
      el(
        'div',
        { class: 'ad-studio-notice ad-tone-bg-warn ad-studio-row', 'data-testid': 'collab-identity-stale' },
        el('span', {
          class: 'ad-studio-spacer',
          text:
            'Workspace ownership, default role or membership changed. This open session still runs as ' +
            ctx.role +
            '.' +
            resolvedNote +
            ' Role changes do not apply to the open console until you refresh Studio.',
        }),
        button('Refresh Studio', () => void ctx.refresh(), { variant: 'primary', testid: 'collab-refresh-studio' })
      )
    );
  }

  async function logEvent(event: StudioActivityInput): Promise<void> {
    try {
      await ctx.logActivity(event);
    } catch {
      /* Activity logging is best-effort and must not hide a committed mutation. */
    }
  }

  async function refreshAfterMutation(): Promise<void> {
    try {
      await ctx.repositoryChanged();
    } catch {
      /* The commit already succeeded; a failed page-rail refresh is not fatal. */
    }
  }

  async function commitCollab(
    scope: string,
    build: (current: CollaborationData) => { next: CollaborationData; message: string }
  ): Promise<CollabWriteOutcome> {
    try {
      const result = await createStore(ctx).updateJson(
        CMS_PATHS.collaboration,
        DEFAULT_COLLABORATION,
        validateCollaborationData,
        (current) => {
          const change = build(current);
          return { next: validateCollaborationData(change.next), message: change.message };
        }
      );
      return { ok: true, data: result.data, commitSha: result.result?.commitSha ?? null };
    } catch (err) {
      return { ok: false, error: studioErrorMessage(err, scope) };
    }
  }

  async function finishWrite(result: CollabWriteResult, options: FinishOptions): Promise<void> {
    collab = result.data;
    if (options.identityChanged) identityStale = true;
    const event: StudioActivityInput = {
      ...options.event,
      ...(result.commitSha ? { commitSha: result.commitSha } : {}),
    };
    await logEvent(event);
    if (!host.isConnected) return;
    activityStale = true;
    setFlash('ok', options.flash);
    renderIdentityNotice();
    ctx.toast('ok', options.toastTitle, options.toastMessage);
    ctx.setStatus('ok', options.flash);
    if (activeTab === 'activity') {
      activityState = { ...activityState, loading: true, error: null };
      renderTab();
      void fetchActivity();
    } else {
      options.render();
    }
    void refreshAfterMutation();
  }

  async function fetchActivity(): Promise<void> {
    activityState = { ...activityState, loading: true, error: null };
    try {
      const read = await readActivity(ctx);
      if (!host.isConnected) return;
      activityState = { events: read.data.events, error: null, loading: false };
      activityStale = false;
    } catch (err) {
      if (!host.isConnected) return;
      activityState = {
        events: activityState.events,
        loading: false,
        error: studioErrorMessage(err, 'Activity log'),
      };
      activityStale = false;
    }
    if (activeTab === 'activity') renderTab();
  }

  function selectTab(tab: CollabTab): void {
    activeTab = tab;
    syncTabButtons();
    if (tab === 'activity' && activityStale && !activityState.loading) {
      activityState = { ...activityState, loading: true, error: null };
      renderTab();
      void fetchActivity();
      return;
    }
    renderTab();
  }

  function renderTab(): void {
    if (activeTab === 'members') {
      tabContentHost.replaceChildren(el('div', { class: 'ad-studio-stack' }, ...renderMembersTab()));
    } else if (activeTab === 'reviews') {
      tabContentHost.replaceChildren(el('div', { class: 'ad-studio-stack' }, ...renderReviewsTab()));
    } else if (activeTab === 'comments') {
      tabContentHost.replaceChildren(el('div', { class: 'ad-studio-stack' }, ...renderCommentsTab()));
    } else {
      tabContentHost.replaceChildren(el('div', { class: 'ad-studio-stack' }, ...renderActivityTab()));
    }
  }

  ctx.registerCommands([
    {
      id: 'collab-refresh',
      title: 'Collaboration: refresh repository records',
      category: 'Collaboration',
      keywords: ['collaboration', 'members', 'reviews', 'comments', 'activity', 'refresh'],
      run: () => ctx.refresh(),
    },
    {
      id: 'collab-members',
      title: 'Collaboration: members & roles',
      category: 'Collaboration',
      keywords: ['collaboration', 'members', 'roles', 'permissions', 'owner'],
      run: () => selectTab('members'),
    },
    {
      id: 'collab-reviews',
      title: 'Collaboration: review requests',
      category: 'Collaboration',
      keywords: ['collaboration', 'reviews', 'approve', 'request'],
      run: () => selectTab('reviews'),
    },
    {
      id: 'collab-comments',
      title: 'Collaboration: document comments',
      category: 'Collaboration',
      keywords: ['collaboration', 'comments', 'replies', 'resolve'],
      run: () => selectTab('comments'),
    },
    {
      id: 'collab-activity',
      title: 'Collaboration: activity log',
      category: 'Collaboration',
      keywords: ['collaboration', 'activity', 'audit', 'events'],
      run: () => selectTab('activity'),
    },
  ]);

  /* ============================================================== members */
  function renderMembersTab(): HTMLElement[] {
    const resolved = resolveActorRole(collab, ctx.actor);
    const canManage = ctx.can('manage_users');
    const denyManage = permissionIssue(ctx, 'manage_users');
    const ownerLogin = collab.ownerLogin ?? null;
    const nodes: HTMLElement[] = [];

    const currentText =
      resolved.role === ctx.role
        ? 'Actor ' + ctx.actor + ' resolves to the ' + resolved.role + ' role (source: ' + resolved.source + ').'
        : 'Actor ' + ctx.actor + ' now resolves to the ' + resolved.role + ' role (source: ' + resolved.source + '), while this open session still runs as ' + ctx.role + '. Refresh Studio to apply the change.';
    const matrix = el(
      'table',
      { class: 'ad-studio-table', 'data-testid': 'collab-role-matrix' },
      el('thead', {}, el('tr', {}, el('th', { scope: 'col', text: 'Role' }), el('th', { scope: 'col', text: 'Permissions' }), el('th', { scope: 'col', text: 'Description' }))),
      el(
        'tbody',
        {},
        ...CMS_ROLES.map((role) => {
          const isCurrent = role === resolved.role;
          return el(
            'tr',
            { class: isCurrent ? 'is-selected' : null, 'data-role': role, 'data-current-role': isCurrent ? 'true' : null },
            el('td', {}, el('strong', { text: roleLabel(role) }), isCurrent ? el('div', {}, pill('Current role', 'ok', 'collab-current-role')) : null),
            el('td', {}, el('div', { class: 'ad-studio-chip-row' }, ...ROLE_PERMISSIONS[role].map((permission) => el('span', { class: 'ad-studio-chip', text: permissionLabel(permission) })))),
            el('td', { text: describeRole(role) })
          );
        })
      )
    );
    nodes.push(
      panel(
        'Roles & permissions',
        [
          notice(currentText, 'info', 'collab-actor-role'),
          el('div', { class: 'ad-studio-table-wrap' }, matrix),
          el('p', {
            class: 'ad-studio-muted',
            text: 'Workspace roles are advisory workflow guards only. GitHub token scopes and repository permissions remain the authoritative write boundary; anyone with repository write access can bypass these checks.',
          }),
        ],
        { testid: 'collab-roles-panel', subtitle: 'What each workspace role is allowed to do inside the Studio.' }
      )
    );

    /* owner + default role */
    const ownerInput = textInput({
      value: collab.ownerLogin ?? '',
      placeholder: 'GitHub login, e.g. octocat',
      testid: 'collab-owner-login',
      label: 'Workspace owner login',
      spellcheck: false,
    });
    const defaultRoleSelect = selectInput(
      [['', 'None (unlisted collaborators fall back to viewer)'], ...CMS_ROLES.map((role): [string, string] => [role, roleLabel(role)])],
      { value: collab.defaultRole ?? '', testid: 'collab-default-role', label: 'Default role for other collaborators' }
    );
    if (!canManage) {
      ownerInput.disabled = true;
      defaultRoleSelect.disabled = true;
    }
    const settingsError = hiddenError('collab-settings-error');
    const settingsSave = button('Save owner & default role', () => void saveSettings(), {
      variant: 'primary',
      testid: 'collab-settings-save',
      disabled: !canManage,
    });

    async function saveSettings(): Promise<void> {
      const denied = permissionIssue(ctx, 'manage_users');
      if (denied) {
        showError(settingsError, denied);
        return;
      }
      clearError(settingsError);
      const ownerValue = ownerInput.value.trim();
      if (!ownerValue) {
        showError(settingsError, 'Owner login is required. Assign a member with the Owner role first if you need to clear or share ownership.');
        return;
      }
      const roleValue = defaultRoleSelect.value;
      const ownerChanged = loginKey(ownerValue) !== loginKey(collab.ownerLogin ?? '');
      settingsSave.disabled = true;
      ownerInput.disabled = true;
      defaultRoleSelect.disabled = true;
      ctx.setStatus('idle', 'Saving workspace access settings…');
      const result = await commitCollab('Saving workspace access settings', (current) => {
        let next = current;
        if (ownerChanged) next = setOwner(next, ownerValue);
        next = { ...next };
        if (roleValue === '') delete next.defaultRole;
        else next = { ...next, defaultRole: roleValue as CmsRole };
        return { next, message: 'chore(cms): update workspace access settings' };
      });
      if (!host.isConnected) return;
      if (!result.ok) {
        settingsSave.disabled = false;
        ownerInput.disabled = false;
        defaultRoleSelect.disabled = false;
        showError(settingsError, result.error);
        ctx.setStatus('err', result.error);
        ctx.toast('err', 'Could not save access settings', result.error);
        return;
      }
      const savedOwner = result.data.ownerLogin ?? ownerValue;
      const savedRole = roleValue === '' ? 'none' : roleValue;
      await finishWrite(result, {
        identityChanged: true,
        event: {
          type: 'permission.changed',
          summary: 'Updated workspace owner/default role',
          metadata: { ownerLogin: savedOwner, defaultRole: savedRole },
        },
        flash: 'Saved workspace owner and default role. Refresh Studio to apply role changes to this session.',
        toastTitle: 'Workspace access settings saved',
        toastMessage: 'Owner: ' + savedOwner + ' · default role: ' + (roleValue === '' ? 'none' : roleLabel(roleValue as CmsRole)) + '.',
        render: () => renderTab(),
      });
    }

    nodes.push(
      panel(
        'Owner & default role',
        [
          canManage ? null : notice(denyManage ?? '', 'warn', 'collab-settings-permission'),
          el(
            'div',
            { class: 'ad-studio-fields' },
            field('Owner login', ownerInput, 'Required. The owner login always resolves to the Owner role; a leading @ is stripped.'),
            field('Default role', defaultRoleSelect, 'Applied to GitHub collaborators who are not listed as explicit members and have no owner login. Choose None to fall back to Viewer.'),
            el('div', { class: 'full' }, settingsError),
            el(
              'div',
              { class: 'full ad-studio-row' },
              settingsSave,
              el('span', { class: 'ad-studio-muted', text: 'Changing roles here is advisory; refresh Studio after saving to update this session.' })
            )
          ),
        ],
        { testid: 'collab-settings-panel', subtitle: 'Stored in .docs-cms/collaboration.json as a guarded GitHub commit.' }
      )
    );

    /* members */
    const membersError = hiddenError('collab-members-error');
    const loginInput = textInput({
      placeholder: 'GitHub login, e.g. octocat',
      testid: 'collab-member-login',
      label: 'Member GitHub login',
      spellcheck: false,
    });
    const nameInput = textInput({ placeholder: 'Display name (optional)', testid: 'collab-member-name', label: 'Member display name' });
    const memberRoleSelect = selectInput(
      CMS_ROLES.map((role): [string, string] => [role, roleLabel(role)]),
      { value: 'viewer', testid: 'collab-member-role', label: 'Member workspace role' }
    );
    if (!canManage) {
      loginInput.disabled = true;
      nameInput.disabled = true;
      memberRoleSelect.disabled = true;
    }
    const memberSave = button('Add or update member', () => void saveMember(), {
      variant: 'primary',
      testid: 'collab-member-save',
      disabled: !canManage,
    });

    async function saveMember(): Promise<void> {
      const denied = permissionIssue(ctx, 'manage_users');
      if (denied) {
        showError(membersError, denied);
        return;
      }
      clearError(membersError);
      const loginValue = loginInput.value.trim();
      if (!loginValue) {
        showError(membersError, 'Member login is required.');
        return;
      }
      const nameValue = nameInput.value.trim();
      const roleValue = memberRoleSelect.value as CmsRole;
      const key = loginKey(loginValue);
      const existing = collab.members.find((member) => loginKey(member.login) === key);
      if (existing && existing.role !== roleValue) {
        const confirmed = await ctx.confirm({
          title: 'Change member role?',
          message: 'Change ' + existing.login + ' from ' + roleLabel(existing.role) + ' to ' + roleLabel(roleValue) + '?',
          detail:
            existing.role === 'owner'
              ? 'Owner access includes member management and project configuration. Demoting the last owner is rejected; all workspace role changes are advisory workflow guards only.'
              : 'Workspace roles are advisory workflow guards in this static deployment; GitHub token and repository permissions remain authoritative.',
          confirmLabel: 'Change role',
          danger: existing.role === 'owner',
        });
        if (!confirmed || !host.isConnected) return;
      }
      loginInput.disabled = true;
      nameInput.disabled = true;
      memberRoleSelect.disabled = true;
      memberSave.disabled = true;
      ctx.setStatus('idle', 'Saving workspace member…');
      let savedLogin = loginValue;
      let savedRole: CmsRole = roleValue;
      const result = await commitCollab('Saving workspace member', (current) => {
        const exists = current.members.some((member) => loginKey(member.login) === key);
        const next = upsertMember(
          current,
          {
            login: loginValue,
            role: roleValue,
            ...(nameValue ? { name: nameValue } : {}),
            ...(exists ? {} : { addedBy: ctx.actor }),
          },
          new Date().toISOString()
        );
        const saved = next.members.find((member) => loginKey(member.login) === key);
        if (saved) {
          savedLogin = saved.login;
          savedRole = saved.role;
        }
        return { next, message: 'chore(cms): update workspace members' };
      });
      if (!host.isConnected) return;
      if (!result.ok) {
        loginInput.disabled = false;
        nameInput.disabled = false;
        memberRoleSelect.disabled = false;
        memberSave.disabled = false;
        showError(membersError, result.error);
        ctx.setStatus('err', result.error);
        ctx.toast('err', 'Could not save member', result.error);
        return;
      }
      await finishWrite(result, {
        identityChanged: true,
        event: {
          type: 'permission.changed',
          summary: 'Saved member ' + savedLogin + ' as ' + savedRole,
          metadata: { login: savedLogin, role: savedRole },
        },
        flash: 'Saved member ' + savedLogin + ' (' + roleLabel(savedRole) + '). Refresh Studio to apply role changes to this session.',
        toastTitle: 'Member saved',
        toastMessage: savedLogin + ' now has the ' + roleLabel(savedRole) + ' workspace role (advisory).',
        render: () => renderTab(),
      });
    }

    async function removeMemberFlow(member: CmsMember, removeButton: HTMLButtonElement): Promise<void> {
      const denied = permissionIssue(ctx, 'manage_users');
      if (denied) {
        showError(membersError, denied);
        return;
      }
      clearError(membersError);
      const confirmed = await ctx.confirm({
        title: 'Remove member?',
        message: 'Remove ' + member.login + ' (' + roleLabel(member.role) + ') from the workspace collaboration file?',
        detail:
          'They will fall back to the default role or viewer access. Removing the last owner is rejected. This changes advisory workspace guards only; GitHub repository permissions are unchanged.',
        confirmLabel: 'Remove member',
        danger: true,
      });
      if (!confirmed || !host.isConnected) return;
      removeButton.disabled = true;
      ctx.setStatus('idle', 'Removing workspace member…');
      const result = await commitCollab('Removing workspace member', (current) => ({
        next: removeMember(current, member.login),
        message: 'chore(cms): remove workspace member',
      }));
      if (!host.isConnected) return;
      if (!result.ok) {
        removeButton.disabled = false;
        showError(membersError, result.error);
        ctx.setStatus('err', result.error);
        ctx.toast('err', 'Could not remove member', result.error);
        return;
      }
      await finishWrite(result, {
        identityChanged: true,
        event: {
          type: 'permission.changed',
          summary: 'Removed member ' + member.login,
          metadata: { login: member.login },
        },
        flash: 'Removed member ' + member.login + '. Refresh Studio to apply role changes to this session.',
        toastTitle: 'Member removed',
        toastMessage: member.login + ' was removed from the workspace collaboration file.',
        render: () => renderTab(),
      });
    }

    const membersList = el('div', { class: 'ad-studio-stack', 'data-testid': 'collab-members' });
    if (!collab.members.length) {
      const emptyText = !ownerLogin
        ? 'Single-owner default: no owner login and no explicit members are configured, so this install behaves like a single-token workspace and the token holder resolves to Owner. Add the first member or save an owner login above to start explicit membership.'
        : 'No explicit members yet. ' +
          ownerLogin +
          ' is the primary owner via access settings; everyone else falls back to ' +
          (collab.defaultRole ? 'the ' + roleLabel(collab.defaultRole) + ' role' : 'Viewer') +
          '. Add a member above to grant an explicit workspace role.';
      membersList.append(notice(emptyText, 'info', 'collab-members-empty'));
    } else {
      const head = el(
        'thead',
        {},
        el('tr', {}, el('th', { scope: 'col', text: 'Member' }), el('th', { scope: 'col', text: 'Role' }), el('th', { scope: 'col', text: 'Added' }), el('th', { scope: 'col', text: 'Actions' }))
      );
      const body = el('tbody', {}, ...collab.members.map((member) => memberRow(member)));
      membersList.append(el('div', { class: 'ad-studio-table-wrap' }, el('table', { class: 'ad-studio-table', 'data-testid': 'collab-members-table' }, head, body)));
      if (ownerLogin && !collab.members.some((member) => member.login.toLowerCase() === ownerLogin.toLowerCase())) {
        membersList.append(el('p', { class: 'ad-studio-muted', text: 'Primary owner ' + ownerLogin + ' is set in Owner & default role and is not listed as a member entry.' }));
      }
    }

    function memberRow(member: CmsMember): HTMLElement {
      const isActor = loginKey(member.login) === loginKey(ctx.actor);
      const editButton = button(
        'Edit',
        () => {
          loginInput.value = member.login;
          nameInput.value = member.name ?? '';
          memberRoleSelect.value = member.role;
          clearError(membersError);
          loginInput.focus();
        },
        {
          variant: 'ghost',
          testid: 'collab-member-edit',
          disabled: !canManage,
          title: canManage ? 'Load this member into the form above' : 'Your workspace role cannot manage members',
        }
      );
      editButton.setAttribute('data-login', member.login);
      const removeButton = button('Remove', () => void removeMemberFlow(member, removeButton), {
        variant: 'danger',
        testid: 'collab-member-remove',
        disabled: !canManage,
        title: canManage ? 'Remove this member' : 'Your workspace role cannot manage members',
      });
      removeButton.setAttribute('data-login', member.login);
      return el(
        'tr',
        { 'data-testid': 'collab-member-item', 'data-login': member.login },
        el('td', {}, el('strong', { text: member.login }), member.name ? el('div', { class: 'ad-studio-muted', text: member.name }) : null),
        el('td', {}, el('div', { class: 'ad-studio-row' }, pill(roleLabel(member.role), roleTone(member.role)), isActor ? pill('You', 'info') : null)),
        el('td', {}, el('span', { text: formatDate(member.addedAt) }), member.addedBy ? el('div', { class: 'ad-studio-muted', text: 'by ' + member.addedBy }) : null),
        el('td', {}, el('div', { class: 'ad-studio-row' }, editButton, removeButton))
      );
    }

    nodes.push(
      panel(
        'Members',
        [
          canManage ? null : notice(denyManage ?? '', 'warn', 'collab-members-permission'),
          el(
            'div',
            { class: 'ad-studio-fields' },
            field('GitHub login', loginInput, 'Required. Leading @ is stripped and matching is case-insensitive.'),
            field('Display name (optional)', nameInput, 'Leave blank to keep an existing member’s display name.'),
            field('Workspace role (advisory)', memberRoleSelect, 'Explicit members override the default role. Owner-role members count as owners for last-owner protection.'),
            el('div', { class: 'full ad-studio-row' }, memberSave)
          ),
          membersError,
          membersList,
        ],
        { testid: 'collab-members-panel', subtitle: 'Add, update or remove explicit workspace members. Stored in .docs-cms/collaboration.json.' }
      )
    );

    return nodes;
  }

  /* ============================================================== reviews */
  function renderReviewsTab(): HTMLElement[] {
    const summary = reviewSummary(collab);
    const canCreate = ctx.can('edit') || ctx.can('create');
    const denyCreate = actionDenied(ctx, ['create', 'edit']);
    const canDecide = ctx.can('approve');
    const denyDecide = permissionIssue(ctx, 'approve');

    const reviews = collab.reviews
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt));
    if (!selectedReviewId || !reviews.some((review) => review.id === selectedReviewId)) {
      selectedReviewId = reviews[0]?.id ?? null;
    }

    /* create request */
    const createError = hiddenError('review-create-error');
    const createPath = pageSelect('review-new-path', 'Document path', defaultPagePath);
    const createTitle = textInput({ placeholder: 'e.g. Clarify block saving steps', testid: 'review-new-title', label: 'Review title' });
    const createSummary = textArea({ placeholder: 'What should reviewers look at?', testid: 'review-new-summary', label: 'Review summary', rows: 3 });
    const createReviewers = textInput({ placeholder: 'bob, carol', testid: 'review-new-reviewers', label: 'Reviewers (comma-separated logins)', spellcheck: false });
    if (!canCreate) {
      createPath.disabled = true;
      createTitle.disabled = true;
      createSummary.disabled = true;
      createReviewers.disabled = true;
    }
    const createButton = button('Request review', () => void createReview(), {
      variant: 'primary',
      testid: 'review-create',
      disabled: !canCreate,
    });

    async function createReview(): Promise<void> {
      if (denyCreate) {
        showError(createError, denyCreate);
        return;
      }
      clearError(createError);
      const pathValue = createPath.value;
      const titleValue = createTitle.value;
      const summaryValue = createSummary.value;
      const reviewerList = createReviewers.value
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
      createButton.disabled = true;
      ctx.setStatus('idle', 'Creating review request…');
      let createdId: string | null = null;
      const result = await commitCollab('Creating review request', (current) => {
        const next = createReviewRequest(
          current,
          {
            path: pathValue,
            title: titleValue,
            summary: summaryValue,
            author: ctx.actor,
            reviewers: reviewerList,
          },
          new Date().toISOString()
        );
        createdId = next.reviews[next.reviews.length - 1]?.id ?? null;
        return { next, message: 'chore(cms): create review request' };
      });
      if (!host.isConnected) return;
      if (!result.ok) {
        createButton.disabled = false;
        showError(createError, result.error);
        ctx.setStatus('err', result.error);
        ctx.toast('err', 'Could not request review', result.error);
        return;
      }
      const created = createdId ? result.data.reviews.find((review) => review.id === createdId) ?? null : null;
      if (created) selectedReviewId = created.id;
      const event: StudioActivityInput = {
        type: 'review.created',
        summary:
          'Requested review "' +
          (created?.title ?? titleValue.trim()) +
          '"' +
          (created && created.reviewers.length ? ' — reviewers: ' + created.reviewers.join(', ') : ''),
        targetPath: created?.path ?? pathValue,
        ...(created ? { metadata: { reviewId: created.id } } : {}),
      };
      await finishWrite(result, {
        event,
        flash: 'Review request created for ' + (created?.path ?? pathValue) + '.',
        toastTitle: 'Review requested',
        toastMessage: '"' + (created?.title ?? titleValue.trim()) + '" was added to the collaboration file.',
        render: () => renderTab(),
      });
    }

    const createPanel = panel(
      'Request a review',
      [
        canCreate ? null : notice(denyCreate ?? '', 'warn', 'review-create-permission'),
        el(
          'div',
          { class: 'ad-studio-fields' },
          field('Document', createPath, 'Choose the page whose changes should be reviewed.'),
          field('Title', createTitle, 'Required. A short summary of what needs review.'),
          el('div', { class: 'full' }, field('Summary (optional)', createSummary)),
          el('div', { class: 'full' }, field('Reviewers (optional)', createReviewers, 'Comma-separated GitHub logins. Leave empty so any reviewer can decide; otherwise every listed reviewer must approve.')),
          el('div', { class: 'full' }, createError),
          el('div', { class: 'full ad-studio-row' }, createButton)
        ),
      ],
      {
        testid: 'review-create-panel',
        subtitle: 'Review requests are stored in .docs-cms/collaboration.json; approving records an advisory workflow decision, not a merge.',
      }
    );

    /* list */
    const listItems: HTMLElement[] = reviews.length
      ? reviews.map((review) => reviewListItem(review))
      : [emptyState('No review requests yet', 'Use the form above to request a review for a page.', [], 'review-empty')];
    const listPanel = panel(
      'Review requests',
      [
        notice(
          summary.totalReviews +
            ' review request(s): ' +
            summary.openReviews +
            ' open, ' +
            summary.approvedReviews +
            ' approved, ' +
            summary.rejectedReviews +
            ' rejected, ' +
            summary.changesRequestedReviews +
            ' changes requested, ' +
            summary.closedReviews +
            ' closed.',
          'info',
          'review-summary'
        ),
        el('div', { class: 'ad-studio-list', 'data-testid': 'review-list' }, ...listItems),
      ],
      { testid: 'collab-reviews-panel', subtitle: 'Select a request to view its decision history and reviewer actions.' }
    );

    function reviewListItem(review: ReviewRequest): HTMLElement {
      const selected = review.id === selectedReviewId;
      const open = (): void => {
        selectedReviewId = review.id;
        renderTab();
      };
      const item = el(
        'div',
        {
          class: 'ad-studio-list-item' + (selected ? ' is-selected' : ''),
          'data-testid': 'review-item',
          'data-review-id': review.id,
          'data-status': review.status,
          role: 'button',
          tabindex: '0',
          'aria-pressed': selected ? 'true' : 'false',
          'aria-label': 'Review request: ' + review.title,
        },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el('span', { class: 'ad-studio-list-title', text: review.title }),
          el(
            'span',
            { class: 'ad-studio-list-meta' },
            el('span', { text: review.author }),
            el('span', { class: 'ad-studio-path', text: review.path }),
            el('span', { text: 'Created ' + formatDate(review.createdAt) }),
            el('span', { text: 'Updated ' + formatDate(review.updatedAt) }),
            el('span', { text: 'Reviewers: ' + (review.reviewers.length ? review.reviewers.join(', ') : 'any') }),
            el('span', { text: review.decisions.length + ' decision' + (review.decisions.length === 1 ? '' : 's') })
          )
        ),
        pill(review.status, reviewTone(review.status))
      );
      item.addEventListener('click', open);
      item.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      });
      return item;
    }

    const selectedReview = selectedReviewId ? reviews.find((review) => review.id === selectedReviewId) ?? null : null;
    const detailPanel = selectedReview
      ? buildReviewDetail(selectedReview)
      : panel(
          'Review details',
          [notice('No review request selected. Create a request or choose one from the list to see its details and reviewer actions.', 'info', 'review-detail-empty')],
          { testid: 'review-detail' }
        );

    function buildReviewDetail(review: ReviewRequest): HTMLElement {
      const decisionError = hiddenError('review-decision-error');
      const decisionSelect = selectInput(
        [
          ['approved', 'Approved'],
          ['rejected', 'Rejected'],
          ['changes_requested', 'Changes requested'],
          ['commented', 'Commented (note only)'],
        ],
        { value: 'approved', testid: 'review-decision', label: 'Review decision' }
      );
      const noteArea = textArea({
        placeholder: 'Optional note for the decision history',
        testid: 'review-note',
        label: 'Decision note',
        rows: 3,
      });
      if (!canDecide) {
        decisionSelect.disabled = true;
        noteArea.disabled = true;
      }
      const submit = button('Record review decision', () => void submitDecision(), {
        variant: 'primary',
        testid: 'review-submit-decision',
        disabled: !canDecide,
      });
      const approvalRule = review.reviewers.length
        ? 'Approval requires an approved decision from every listed reviewer (' +
          review.reviewers.join(', ') +
          '). A rejection or changes request sets the status immediately; a comment alone leaves it unchanged.'
        : 'No reviewers are listed, so a single approval marks this request approved. A rejection or changes request sets the status immediately; a comment alone leaves it unchanged.';

      async function submitDecision(): Promise<void> {
        if (denyDecide) {
          showError(decisionError, denyDecide);
          return;
        }
        clearError(decisionError);
        const decision = decisionSelect.value as ReviewDecisionValue;
        const note = noteArea.value;
        submit.disabled = true;
        decisionSelect.disabled = true;
        noteArea.disabled = true;
        ctx.setStatus('idle', 'Recording review decision…');
        const result = await commitCollab('Recording review decision', (current) => ({
          next: applyReviewDecision(current, { id: review.id, reviewer: ctx.actor, decision, note }, new Date().toISOString()),
          message: 'chore(cms): record review decision',
        }));
        if (!host.isConnected) return;
        if (!result.ok) {
          submit.disabled = false;
          decisionSelect.disabled = false;
          noteArea.disabled = false;
          showError(decisionError, result.error);
          ctx.setStatus('err', result.error);
          ctx.toast('err', 'Could not record review decision', result.error);
          return;
        }
        const updated = result.data.reviews.find((entry) => entry.id === review.id);
        const statusText = updated ? ' Status is now ' + updated.status + '.' : '';
        const activityType: ActivityType =
          decision === 'approved'
            ? 'review.approved'
            : decision === 'rejected'
              ? 'review.rejected'
              : decision === 'changes_requested'
                ? 'review.changes_requested'
                : 'comment.created';
        const verb =
          decision === 'approved'
            ? 'Approved'
            : decision === 'rejected'
              ? 'Rejected'
              : decision === 'changes_requested'
                ? 'Requested changes on'
                : 'Commented on';
        const cleanNote = note.trim().replace(/\s+/g, ' ').slice(0, 120);
        const event: StudioActivityInput = {
          type: activityType,
          summary: verb + ' review "' + review.title + '"' + (decision === 'commented' && cleanNote ? ': ' + cleanNote : ''),
          targetPath: review.path,
          metadata: { reviewId: review.id, decision },
        };
        await finishWrite(result, {
          event,
          flash: 'Recorded "' + decision + '" for "' + review.title + '".' + statusText,
          toastTitle: 'Review decision recorded',
          toastMessage: '"' + review.title + '"' + statusText,
          render: () => renderTab(),
        });
      }

      const decisions = review.decisions.slice().sort((a, b) => a.at.localeCompare(b.at));
      const history = decisions.length
        ? el(
            'div',
            { class: 'ad-studio-timeline', 'data-testid': 'review-decisions' },
            ...decisions.map((decision) =>
              el(
                'div',
                { class: 'ad-studio-timeline-item' },
                el('strong', { text: decision.reviewer + ' ' }),
                el('span', { text: '· ' + DECISION_LABELS[decision.decision] + ' · ' + formatDate(decision.at) }),
                decision.note ? el('div', { class: 'ad-studio-muted', text: decision.note }) : null
              )
            )
          )
        : notice('No decisions recorded yet.', 'info', 'review-no-decisions');

      return panel(
        review.title,
        [
          el(
            'dl',
            { class: 'ad-studio-kv' },
            el('dt', { text: 'Status' }),
            el('dd', {}, pill(review.status, reviewTone(review.status))),
            el('dt', { text: 'Author' }),
            el('dd', { text: review.author }),
            el('dt', { text: 'Path' }),
            el('dd', {}, el('span', { class: 'ad-studio-path', text: review.path })),
            el('dt', { text: 'Created' }),
            el('dd', { text: formatDate(review.createdAt) }),
            el('dt', { text: 'Updated' }),
            el('dd', { text: formatDate(review.updatedAt) }),
            el('dt', { text: 'Reviewers' }),
            el('dd', { text: review.reviewers.length ? review.reviewers.join(', ') : 'None listed (any reviewer may decide)' }),
            review.baseSha ? [el('dt', { text: 'Base revision' }), el('dd', { text: shortSha(review.baseSha) })] : null,
            review.commitSha ? [el('dt', { text: 'Commit' }), el('dd', { text: shortSha(review.commitSha) })] : null
          ),
          el(
            'div',
            { class: 'ad-studio-row' },
            button('View history / compare revisions', () => void ctx.openModule('history', { path: review.path }), {
              variant: 'ghost',
              testid: 'review-open-history',
            })
          ),
          review.summary ? el('p', { text: review.summary }) : el('p', { class: 'ad-studio-muted', text: 'No summary provided.' }),
          el('p', { class: 'ad-studio-muted', text: approvalRule }),
          history,
          canDecide ? null : notice(denyDecide ?? '', 'warn', 'review-decision-permission'),
          el(
            'div',
            { class: 'ad-studio-fields' },
            field('Decision', decisionSelect),
            el('div', { class: 'full' }, field('Note (optional)', noteArea))
          ),
          decisionError,
          el('div', { class: 'ad-studio-row' }, submit)
        ],
        { testid: 'review-detail', subtitle: 'Review request ' + review.id + ' · ' + review.path }
      );
    }

    return [createPanel, el('div', { class: 'ad-studio-grid cols-main-side' }, listPanel, detailPanel)];
  }

  /* ============================================================= comments */
  function renderCommentsTab(): HTMLElement[] {
    const denyWrite = actionDenied(ctx, ['edit', 'approve']);
    const canWrite = denyWrite === null;

    const addError = hiddenError('comment-add-error');
    const addPath = pageSelect('comment-new-path', 'Document path', commentFilterPath || defaultPagePath);
    const addHeading = textInput({ placeholder: 'e.g. Saving your first block (optional)', testid: 'comment-new-heading', label: 'Heading or section title' });
    const addSection = textInput({ placeholder: 'e.g. Example or Details (optional)', testid: 'comment-new-section', label: 'Section or block name' });
    const addRevision = textInput({ placeholder: 'Current or historical commit SHA (optional)', testid: 'comment-new-revision', label: 'Revision SHA', spellcheck: false });
    const addBody = textArea({ placeholder: 'Write a comment about this page…', testid: 'comment-new-body', label: 'Comment body', rows: 4 });
    if (!canWrite) {
      addPath.disabled = true;
      addHeading.disabled = true;
      addSection.disabled = true;
      addRevision.disabled = true;
      addBody.disabled = true;
    }
    const addButton = button('Add comment', () => void addCommentFlow(), {
      variant: 'primary',
      testid: 'comment-add',
      disabled: !canWrite,
    });

    const listError = hiddenError('comment-list-error');
    const knownPaths = new Set<string>();
    for (const comment of collab.comments) knownPaths.add(comment.path);
    for (const page of scopedPages) knownPaths.add(page.path);
    const filterSelect = selectInput(
      [['', 'All documents'], ...[...knownPaths].sort((a, b) => a.localeCompare(b)).map((path): [string, string] => [path, path])],
      { value: knownPaths.has(commentFilterPath) ? commentFilterPath : '', testid: 'comment-filter-path', label: 'Filter comments by document' }
    );
    filterSelect.addEventListener('change', () => {
      commentFilterPath = filterSelect.value;
      replyOpenId = null;
      clearError(listError);
      renderCommentList();
    });
    const listHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'comment-list' });

    async function addCommentFlow(): Promise<void> {
      if (denyWrite) {
        showError(addError, denyWrite);
        return;
      }
      clearError(addError);
      const pathValue = addPath.value;
      addButton.disabled = true;
      ctx.setStatus('idle', 'Adding document comment…');
      let createdId: string | null = null;
      const result = await commitCollab('Adding document comment', (current) => {
        const next = addComment(
          current,
          {
            path: pathValue,
            body: addBody.value,
            author: ctx.actor,
            heading: addHeading.value,
            section: addSection.value,
            revisionSha: addRevision.value,
          },
          new Date().toISOString()
        );
        createdId = next.comments[next.comments.length - 1]?.id ?? null;
        return { next, message: 'chore(cms): add document comment' };
      });
      if (!host.isConnected) return;
      if (!result.ok) {
        addButton.disabled = false;
        showError(addError, result.error);
        ctx.setStatus('err', result.error);
        ctx.toast('err', 'Could not add comment', result.error);
        return;
      }
      const created = createdId ? result.data.comments.find((comment) => comment.id === createdId) ?? null : null;
      if (created && commentFilterPath && commentFilterPath !== created.path) commentFilterPath = '';
      const anchor = created?.heading ? ' (heading: ' + created.heading + ')' : '';
      const event: StudioActivityInput = {
        type: 'comment.created',
        summary: 'Commented on ' + (created?.path ?? pathValue) + anchor,
        targetPath: created?.path ?? pathValue,
        ...(created ? { metadata: { commentId: created.id } } : {}),
      };
      await finishWrite(result, {
        event,
        flash: 'Comment added to ' + (created?.path ?? pathValue) + '.',
        toastTitle: 'Comment added',
        toastMessage: 'The comment was saved to the collaboration file.',
        render: () => renderTab(),
      });
    }

    async function resolveFlow(comment: DocumentComment, resolveButton: HTMLButtonElement): Promise<void> {
      if (denyWrite) {
        showError(listError, denyWrite);
        return;
      }
      clearError(listError);
      const nextResolved = !comment.resolved;
      resolveButton.disabled = true;
      ctx.setStatus('idle', nextResolved ? 'Resolving comment…' : 'Reopening comment…');
      const result = await commitCollab('Updating comment resolution', (current) => ({
        next: resolveComment(
          current,
          nextResolved ? { id: comment.id, resolved: true, resolvedBy: ctx.actor } : { id: comment.id, resolved: false },
          new Date().toISOString()
        ),
        message: nextResolved ? 'chore(cms): resolve document comment' : 'chore(cms): reopen document comment',
      }));
      if (!host.isConnected) return;
      if (!result.ok) {
        resolveButton.disabled = false;
        showError(listError, result.error);
        ctx.setStatus('err', result.error);
        ctx.toast('err', 'Could not update comment', result.error);
        return;
      }
      if (replyOpenId === comment.id) replyOpenId = null;
      const verb = nextResolved ? 'Resolved' : 'Reopened';
      await finishWrite(result, {
        event: {
          type: 'comment.resolved',
          summary: verb + ' comment on ' + comment.path,
          targetPath: comment.path,
          metadata: { commentId: comment.id },
        },
        flash: verb + ' comment on ' + comment.path + '.',
        toastTitle: nextResolved ? 'Comment resolved' : 'Comment reopened',
        toastMessage: verb + ' comment on ' + comment.path + '.',
        render: () => renderCommentList(),
      });
    }

    async function replyFlow(comment: DocumentComment, replyArea: HTMLTextAreaElement, saveButton: HTMLButtonElement): Promise<void> {
      if (denyWrite) {
        showError(listError, denyWrite);
        return;
      }
      clearError(listError);
      saveButton.disabled = true;
      replyArea.disabled = true;
      ctx.setStatus('idle', 'Saving comment reply…');
      const result = await commitCollab('Adding comment reply', (current) => ({
        next: addCommentReply(current, { commentId: comment.id, body: replyArea.value, author: ctx.actor }, new Date().toISOString()),
        message: 'chore(cms): add comment reply',
      }));
      if (!host.isConnected) return;
      if (!result.ok) {
        saveButton.disabled = false;
        replyArea.disabled = false;
        showError(listError, result.error);
        ctx.setStatus('err', result.error);
        ctx.toast('err', 'Could not save reply', result.error);
        return;
      }
      replyOpenId = null;
      await finishWrite(result, {
        event: {
          type: 'comment.created',
          summary: 'Replied to comment on ' + comment.path,
          targetPath: comment.path,
          metadata: { commentId: comment.id },
        },
        flash: 'Reply added to the comment on ' + comment.path + '.',
        toastTitle: 'Reply added',
        toastMessage: 'The reply was saved to the collaboration file.',
        render: () => renderCommentList(),
      });
    }

    function renderCommentList(): void {
      listHost.replaceChildren();
      const all = collab.comments;
      if (!all.length) {
        listHost.append(
          emptyState(
            'No comments yet',
            'Add the first document comment above. Comments anchor to path, optional heading/section and revision SHA, not to live text offsets.',
            [],
            'comment-empty'
          )
        );
        return;
      }
      const filtered = commentFilterPath ? all.filter((comment) => comment.path === commentFilterPath) : all;
      if (!filtered.length) {
        listHost.append(emptyState('No comments for this document', 'Choose another document in the filter or clear it to see every comment.', [], 'comment-empty'));
        return;
      }
      const groups = new Map<string, Array<{ comment: DocumentComment; index: number }>>();
      filtered.forEach((comment, index) => {
        const entries = groups.get(comment.path) ?? [];
        entries.push({ comment, index });
        groups.set(comment.path, entries);
      });
      for (const path of [...groups.keys()].sort((a, b) => a.localeCompare(b))) {
        const entries = groups.get(path) ?? [];
        entries.sort((a, b) => b.comment.createdAt.localeCompare(a.comment.createdAt) || b.index - a.index);
        listHost.append(
          el(
            'div',
            { class: 'ad-studio-stack', 'data-comment-path': path },
            el('p', { class: 'ad-studio-path', text: path }),
            ...entries.map(({ comment }) => commentItem(comment))
          )
        );
      }
    }

    function commentItem(comment: DocumentComment): HTMLElement {
      const anchors: HTMLElement[] = [];
      if (comment.heading) anchors.push(el('span', { class: 'ad-studio-chip', 'data-testid': 'comment-heading', text: 'Heading: ' + comment.heading }));
      if (comment.section) anchors.push(el('span', { class: 'ad-studio-chip', 'data-testid': 'comment-section', text: 'Section: ' + comment.section }));
      if (comment.revisionSha) {
        anchors.push(el('span', { class: 'ad-studio-chip', 'data-testid': 'comment-revision', title: comment.revisionSha, text: 'Revision: ' + shortSha(comment.revisionSha) }));
      }

      const replyButton = button(
        'Reply',
        () => {
          replyOpenId = replyOpenId === comment.id ? null : comment.id;
          clearError(listError);
          renderCommentList();
        },
        {
          variant: 'ghost',
          testid: 'comment-reply-' + comment.id,
          disabled: !canWrite,
          title: canWrite ? 'Reply to this comment' : 'Your workspace role is read-only for comments',
        }
      );
      replyButton.setAttribute('data-comment-id', comment.id);

      const resolveButton = button(
        comment.resolved ? 'Reopen' : 'Resolve',
        () => void resolveFlow(comment, resolveButton),
        {
          testid: 'comment-resolve-' + comment.id,
          disabled: !canWrite,
          title: canWrite
            ? comment.resolved
              ? 'Reopen this comment'
              : 'Mark this comment resolved'
            : 'Your workspace role is read-only for comments',
        }
      );
      resolveButton.setAttribute('data-comment-id', comment.id);

      const replies = comment.replies.length
        ? el(
            'div',
            { class: 'ad-studio-stack', 'data-testid': 'comment-replies' },
            ...comment.replies.map((reply) =>
              el(
                'div',
                { class: 'ad-studio-list-item', 'data-testid': 'comment-reply-item', 'data-reply-id': reply.id },
                el(
                  'div',
                  { class: 'ad-studio-list-main' },
                  el('span', { class: 'ad-studio-list-title', text: reply.author }),
                  el('span', { class: 'ad-studio-muted', text: reply.body }),
                  el('span', { class: 'ad-studio-list-meta' }, el('span', { text: formatDate(reply.createdAt) }))
                )
              )
            )
          )
        : null;

      let replyForm: HTMLElement | null = null;
      if (replyOpenId === comment.id) {
        const replyArea = textArea({ placeholder: 'Write a reply…', testid: 'comment-reply-input', label: 'Reply body', rows: 3 });
        if (!canWrite) replyArea.disabled = true;
        const saveButton = button('Save reply', () => void replyFlow(comment, replyArea, saveButton), {
          variant: 'primary',
          testid: 'comment-reply-save',
          disabled: !canWrite,
        });
        const cancelButton = button(
          'Cancel',
          () => {
            replyOpenId = null;
            clearError(listError);
            renderCommentList();
          },
          { variant: 'ghost', testid: 'comment-reply-cancel' }
        );
        replyForm = el('div', { class: 'ad-studio-stack' }, replyArea, el('div', { class: 'ad-studio-row' }, saveButton, cancelButton));
      }

      return el(
        'div',
        {
          class: 'ad-studio-list-item',
          'data-testid': 'comment-item',
          'data-comment-id': comment.id,
          'data-path': comment.path,
          'data-resolved': comment.resolved ? 'true' : 'false',
        },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el(
            'div',
            { class: 'ad-studio-row' },
            el('strong', { text: comment.author }),
            el('span', { class: 'ad-studio-list-meta' }, el('span', { text: formatDate(comment.createdAt) })),
            pill(comment.resolved ? 'Resolved' : 'Open', comment.resolved ? 'ok' : 'warn', 'comment-status-' + comment.id)
          ),
          el('span', { class: 'ad-studio-path', text: comment.path }),
          anchors.length ? el('div', { class: 'ad-studio-chip-row' }, ...anchors) : null,
          el('div', { class: 'ad-studio-comment-body', text: comment.body }),
          comment.resolved
            ? el('span', {
                class: 'ad-studio-muted',
                text: 'Resolved' + (comment.resolvedBy ? ' by ' + comment.resolvedBy : '') + (comment.resolvedAt ? ' · ' + formatDate(comment.resolvedAt) : ''),
              })
            : null,
          replies,
          replyForm,
          el('div', { class: 'ad-studio-row' }, replyButton, resolveButton)
        )
      );
    }

    renderCommentList();

    return [
      panel(
        'Add a document comment',
        [
          denyWrite ? notice(denyWrite, 'warn', 'comment-add-permission') : null,
          el(
            'div',
            { class: 'ad-studio-fields' },
            field('Document', addPath, 'Comments are stored per repository-relative page path.'),
            field('Heading (optional)', addHeading, 'Title of the heading the comment originally referred to.'),
            field('Section (optional)', addSection, 'Anchor name or block section within the page.'),
            field('Revision SHA (optional)', addRevision, '7–64 character commit SHA; leave empty when not tied to a revision.'),
            el('div', { class: 'full' }, field('Comment', addBody)),
            el('div', { class: 'full' }, addError),
            el('div', { class: 'full ad-studio-row' }, addButton)
          ),
        ],
        { testid: 'comment-add-panel', subtitle: 'Comments are stored in .docs-cms/collaboration.json with a guarded commit.' }
      ),
      panel(
        'Document comments',
        [
          notice(COMMENT_ANCHOR_NOTE, 'info', 'comment-anchor-note'),
          canWrite
            ? null
            : notice(
                'Your workspace role is read-only for comments. Workspace roles are advisory workflow guards; GitHub repository permissions remain authoritative.',
                'warn',
                'comment-readonly-note'
              ),
          el('div', { class: 'ad-studio-toolbar' }, el('span', { class: 'ad-studio-muted', text: 'Filter by document' }), filterSelect),
          listError,
          listHost,
        ],
        { testid: 'collab-comments-panel', subtitle: 'Grouped by document path; anchored to path, optional heading/section and revision SHA.' }
      ),
    ];
  }

  /* ============================================================= activity */
  function renderActivityTab(): HTMLElement[] {
    const retry = (): void => {
      activityState = { ...activityState, loading: true, error: null };
      renderTab();
      void fetchActivity();
    };
    if (activityState.loading) {
      return [panel('Activity log', [loadingState('Loading activity log…', 'activity-loading', 'list')], { testid: 'collab-activity-panel' })];
    }
    if (activityState.error && !activityState.events.length) {
      return [
        panel(
          'Activity log',
          [
            errorState(activityState.error, retry, 'activity-error'),
            notice(
              'Activity is recorded best-effort by Studio mutations in .docs-cms/activity.json. Not every historical GitHub commit is present here.',
              'info',
              'activity-note'
            ),
          ],
          { testid: 'collab-activity-panel' }
        ),
      ];
    }

    const typeFilter = selectInput(
      [['', 'All activity types'], ...ACTIVITY_TYPES.map((type): [string, string] => [type, ACTIVITY_TYPE_LABELS[type]])],
      { value: activityTypeFilter, testid: 'activity-type-filter', label: 'Filter activity by type' }
    );
    const searchInput = textInput({
      value: activitySearch,
      placeholder: 'Search actor, summary or path',
      testid: 'activity-search',
      label: 'Search activity',
    });
    const pathInput = textInput({
      value: activityPathPrefix,
      placeholder: 'Path prefix (e.g. src/content/docs/)',
      testid: 'activity-path-filter',
      label: 'Filter activity by path prefix',
    });
    const summaryHost = el('p', { class: 'ad-studio-muted', 'data-testid': 'activity-summary' });
    const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'activity-list' });

    function updateActivityList(): void {
      listHost.replaceChildren();
      const sorted = activityState.events
        .slice()
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      const byType = activityTypeFilter ? filterActivity(sorted, { type: activityTypeFilter as ActivityType }) : sorted;
      const search = activitySearch.trim().toLowerCase();
      const prefix = activityPathPrefix.trim();
      const matched = byType.filter((event) => {
        if (prefix && !(event.targetPath ?? '').startsWith(prefix)) return false;
        if (search) {
          const haystack = [event.actor, event.summary, event.targetPath ?? '', event.type, ACTIVITY_TYPE_LABELS[event.type] ?? '']
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(search)) return false;
        }
        return true;
      });
      const totals = activitySummary(sorted);
      const recent = activitySummary(sorted, { days: 7, now: new Date() });
      const shown = matched.slice(0, activityLimit);
      summaryHost.textContent =
        totals.total +
        ' recorded event' +
        (totals.total === 1 ? '' : 's') +
        ' · ' +
        recent.total +
        ' in the last 7 days · ' +
        matched.length +
        ' matching current filters · showing newest ' +
        shown.length;

      if (!sorted.length) {
        listHost.append(
          emptyState(
            'No activity recorded yet',
            'Activity is recorded best-effort by Studio mutations (each module appends events to .docs-cms/activity.json). Not every historical GitHub commit is present in this log.',
            [],
            'activity-empty'
          )
        );
        return;
      }
      if (!matched.length) {
        listHost.append(
          emptyState(
            'No matching events',
            'Adjust the type, search text or path prefix filters. Path matching is a case-sensitive prefix match.',
            [
              button(
                'Clear filters',
                () => {
                  activityTypeFilter = '';
                  activitySearch = '';
                  activityPathPrefix = '';
                  typeFilter.value = '';
                  searchInput.value = '';
                  pathInput.value = '';
                  updateActivityList();
                },
                { variant: 'ghost', testid: 'activity-clear-filters' }
              ),
            ],
            'activity-empty'
          )
        );
        return;
      }

      for (const event of shown) listHost.append(activityItem(event));
      if (matched.length > shown.length) {
        listHost.append(
          el(
            'div',
            { class: 'ad-studio-row' },
            button(
              'Load more (' + (matched.length - shown.length) + ' remaining)',
              () => {
                activityLimit += 100;
                updateActivityList();
              },
              { variant: 'ghost', testid: 'activity-load-more' }
            )
          )
        );
      }
    }

    function activityItem(event: ActivityEvent): HTMLElement {
      const commitLink = event.commitSha ? commitUrlFor(ctx.repoUrl, event.commitSha) : null;
      const commitNode = event.commitSha
        ? commitLink
          ? el('a', {
              href: commitLink,
              target: '_blank',
              rel: 'noopener noreferrer',
              class: 'ad-studio-mono',
              title: 'View commit ' + event.commitSha,
              text: shortSha(event.commitSha),
            })
          : el('span', { class: 'ad-studio-mono', title: event.commitSha, text: shortSha(event.commitSha) })
        : null;
      const metadata = event.metadata && Object.keys(event.metadata).length ? metadataDetails(event.metadata) : null;
      return el(
        'div',
        { class: 'ad-studio-list-item', 'data-testid': 'activity-item', 'data-event-id': event.id, 'data-type': event.type },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el(
            'div',
            { class: 'ad-studio-row' },
            pill(ACTIVITY_TYPE_LABELS[event.type] ?? event.type, 'neutral'),
            el('span', { class: 'ad-studio-list-title', text: event.summary || '(no summary)' })
          ),
          el(
            'span',
            { class: 'ad-studio-list-meta' },
            el('span', { text: event.actor }),
            el('span', { text: formatDate(event.at) }),
            event.targetPath ? el('span', { class: 'ad-studio-path', text: event.targetPath }) : null,
            commitNode
          ),
          metadata
        )
      );
    }

    typeFilter.addEventListener('change', () => {
      activityTypeFilter = typeFilter.value;
      updateActivityList();
    });
    searchInput.addEventListener('input', () => {
      activitySearch = searchInput.value;
      updateActivityList();
    });
    pathInput.addEventListener('input', () => {
      activityPathPrefix = pathInput.value;
      updateActivityList();
    });
    updateActivityList();

    const children: Array<HTMLElement | null> = [];
    if (activityState.error) children.push(notice(activityState.error, 'err', 'activity-error-inline'));
    children.push(
      el('div', { class: 'ad-studio-toolbar' }, typeFilter, searchInput, pathInput),
      summaryHost,
      listHost,
      el('p', {
        class: 'ad-studio-muted',
        text: 'Activity is recorded best-effort by Studio mutations in .docs-cms/activity.json; not every historical GitHub commit is present.',
      })
    );

    return [
      panel('Activity log', children, {
        testid: 'collab-activity-panel',
        subtitle: 'Newest first. Events are written by Studio modules as a best-effort side log, not a complete GitHub audit trail.',
        actions: [button('Reload activity', retry, { variant: 'ghost', testid: 'activity-reload' })],
      }),
    ];
  }

  /* ------------------------------------------------------------- mount */
  host.replaceChildren(
    el(
      'div',
      { class: 'ad-studio-stack' },
      moduleHeader(
        'Collaboration & access',
        'Advisory workspace roles, review requests, document comments and recent activity stored in ' +
          CMS_PATHS.collaboration +
          ' and ' +
          CMS_PATHS.activity +
          ' (' +
          (ctx.project ? ctx.project.name + ' · ' : '') +
          ctx.config.repo +
          ' @ ' +
          ctx.config.branch +
          ').',
        [button('Refresh', () => void ctx.refresh(), { testid: 'collab-refresh' })]
      ),
      panel('Access boundary & security notice', [securityNote], {
        testid: 'collab-security-panel',
        subtitle: 'Read this before treating workspace roles as access control.',
      }),
      flashHost,
      identityHost,
      tabsNav,
      tabContentHost
    )
  );
  syncTabButtons();
  renderTab();
}
