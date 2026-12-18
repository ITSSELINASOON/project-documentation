/*
 * Roles, advisory permission checks, review requests and document comments
 * (Phase 12).
 *
 * Everything in this module is pure data + pure functions so the Studio UI and
 * tests share one source of truth. Role checks here are workflow guards only:
 * see SECURITY_BOUNDARY_NOTE before treating them as access control.
 */
import { CMS_ROLES } from './models.ts';
import type {
  CmsMember,
  CmsPermission,
  CmsRole,
  CollaborationData,
  DocumentComment,
  DocumentCommentReply,
  ReviewDecision,
  ReviewDecisionValue,
  ReviewRequest,
  ReviewStatus,
} from './models.ts';

/* ------------------------------------------------------------- role matrix */

export const ALL_PERMISSIONS: CmsPermission[] = [
  'view',
  'create',
  'edit',
  'delete',
  'restore',
  'publish',
  'approve',
  'manage_assets',
  'manage_templates',
  'manage_users',
  'manage_config',
];

export const ROLE_PERMISSIONS: Record<CmsRole, CmsPermission[]> = {
  owner: [...ALL_PERMISSIONS],
  administrator: ALL_PERMISSIONS.filter((permission) => permission !== 'manage_config'),
  editor: ['view', 'create', 'edit', 'manage_assets'],
  reviewer: ['view', 'approve'],
  viewer: ['view'],
};

export const PERMISSION_LABELS: Record<CmsPermission, string> = {
  view: 'View content',
  create: 'Create content',
  edit: 'Edit content',
  delete: 'Delete content',
  restore: 'Restore deleted content',
  publish: 'Publish changes',
  approve: 'Approve reviews',
  manage_assets: 'Manage assets',
  manage_templates: 'Manage templates, snippets & blocks',
  manage_users: 'Manage members & roles',
  manage_config: 'Manage project configuration',
};

export const ROLE_LABELS: Record<CmsRole, string> = {
  owner: 'Owner',
  administrator: 'Administrator',
  editor: 'Editor',
  reviewer: 'Reviewer',
  viewer: 'Viewer',
};

const ROLE_DESCRIPTIONS: Record<CmsRole, string> = {
  owner: 'Full access to the Studio, including members, roles and project configuration.',
  administrator:
    'Manages content, publishing, reviews, assets, templates and members; project configuration is reserved for the owner.',
  editor: 'Creates and edits documents and manages assets. Cannot publish, approve reviews or change settings.',
  reviewer: 'Reads content and approves, rejects or requests changes on reviews.',
  viewer: 'Read-only access to project content.',
};

export function roleCan(role: CmsRole, permission: CmsPermission): boolean {
  const granted = (ROLE_PERMISSIONS as Record<string, CmsPermission[] | undefined>)[role];
  return Array.isArray(granted) && granted.includes(permission);
}

export function permissionLabel(permission: CmsPermission | string): string {
  return (PERMISSION_LABELS as Record<string, string>)[permission] ?? String(permission);
}

export function roleLabel(role: CmsRole | string): string {
  return (ROLE_LABELS as Record<string, string>)[role] ?? String(role);
}

export function describeRole(role: CmsRole): string {
  return (ROLE_DESCRIPTIONS as Record<string, string>)[role] ?? 'Unknown role.';
}

/* ------------------------------------------------------- identity / honesty */

export const SECURITY_BOUNDARY_NOTE =
  'Client-side role checks in this Studio are workflow guards, not a repository security boundary. ' +
  'GitHub token scopes and repository permissions remain authoritative, and anyone with repository write access ' +
  'can bypass these checks. True server-side role enforcement requires an external identity and authorization service.';

/** Role checks built into this static Studio are advisory only. */
export function isAdvisoryOnly(): true {
  return true;
}

export const DEFAULT_COLLABORATION: CollaborationData = {
  version: 1,
  members: [],
  reviews: [],
  comments: [],
};

export type ActorRoleSource = 'owner' | 'member' | 'default-owner' | 'default-role' | 'viewer';

export interface ActorRoleResolution {
  role: CmsRole;
  source: ActorRoleSource;
}

function normalizeLoginValue(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^@+/, '');
}

/**
 * Resolve the effective role for an actor. Matching is case-insensitive.
 * When no owner and no members are configured, the install behaves as a
 * single-token workspace and keeps full access. This is an advisory default,
 * not an identity check (see SECURITY_BOUNDARY_NOTE).
 */
export function resolveActorRole(
  collaboration: CollaborationData | null | undefined,
  actorLogin: string | null | undefined
): ActorRoleResolution {
  const actor = normalizeLoginValue(actorLogin).toLowerCase();
  const data = collaboration ?? DEFAULT_COLLABORATION;
  const owner = normalizeLoginValue(data.ownerLogin);
  if (actor && owner && owner.toLowerCase() === actor) return { role: 'owner', source: 'owner' };

  const members = Array.isArray(data.members) ? data.members : [];
  if (actor) {
    const member = members.find((entry) => normalizeLoginValue(entry.login).toLowerCase() === actor);
    if (member && (CMS_ROLES as string[]).includes(member.role)) {
      return { role: member.role, source: 'member' };
    }
  }

  if (!owner && members.length === 0) return { role: 'owner', source: 'default-owner' };
  if (data.defaultRole && (CMS_ROLES as string[]).includes(data.defaultRole)) {
    return { role: data.defaultRole, source: 'default-role' };
  }
  return { role: 'viewer', source: 'viewer' };
}

export function canActor(
  collaboration: CollaborationData | null | undefined,
  actor: string | null | undefined,
  permission: CmsPermission
): boolean {
  return roleCan(resolveActorRole(collaboration, actor).role, permission);
}

/** Returns null when allowed, or a descriptive message suitable for a toast. */
export function guardPermission(role: CmsRole, permission: CmsPermission): string | null {
  if (roleCan(role, permission)) return null;
  return (
    'The ' +
    roleLabel(role) +
    ' role cannot perform this action (' +
    permissionLabel(permission) +
    '). Ask a project owner or administrator to change your role.'
  );
}

/* --------------------------------------------------------------- primitives */

const CONTROL_INLINE = /[\u0000-\u001F\u007F]+/g;
const CONTROL_KEEP_NEWLINES = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const DOC_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.mdx?$/;
const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;

const REVIEW_STATUSES: ReviewStatus[] = ['open', 'approved', 'rejected', 'changes_requested', 'closed'];
const REVIEW_DECISIONS: ReviewDecisionValue[] = ['approved', 'rejected', 'changes_requested', 'commented'];

export const MAX_REVIEW_TITLE = 200;
export const MAX_REVIEW_SUMMARY = 2000;
export const MAX_REVIEW_NOTE = 2000;
export const MAX_COMMENT_BODY = 5000;
export const MAX_COMMENT_ANCHOR = 200;

export const COMMENT_ANCHOR_NOTE =
  'Comments are anchored to the document path plus an optional heading/section name and revision SHA, not to live text offsets. ' +
  'After the page is edited a comment stays attached to the document (and named section) but may no longer match the text it originally referenced.';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanInline(value: string): string {
  return value.replace(CONTROL_INLINE, ' ').replace(/\s+/g, ' ').trim();
}

function cleanMultiline(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(CONTROL_KEEP_NEWLINES, '').trim();
}

function nowInfo(now: Date | string): { iso: string; ms: number } {
  const date = typeof now === 'string' ? new Date(now) : now;
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new Error('A valid date is required.');
  return { iso: date.toISOString(), ms: date.getTime() };
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value));
}

function requireIso(value: unknown, label: string): string {
  if (!isIsoTimestamp(value)) throw new Error(label + ' must be an ISO timestamp.');
  return new Date(value).toISOString();
}

function requireText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') throw new Error(label + ' is required.');
  const cleaned = cleanInline(value);
  if (!cleaned) throw new Error(label + ' is required.');
  if (cleaned.length > max) throw new Error(label + ' must be ' + max + ' characters or fewer.');
  return cleaned;
}

function optionalText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(label + ' must be text.');
  const cleaned = cleanInline(value);
  if (!cleaned) return undefined;
  if (cleaned.length > max) throw new Error(label + ' must be ' + max + ' characters or fewer.');
  return cleaned;
}

function requireHandle(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(label + ' is required.');
  const cleaned = normalizeLoginValue(value);
  if (!cleaned) throw new Error(label + ' is required.');
  if (/\s/.test(cleaned)) throw new Error(label + ' must not contain spaces.');
  if (cleaned.length > 100) throw new Error(label + ' must be 100 characters or fewer.');
  return cleaned;
}

function optionalHandle(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(label + ' must be text.');
  if (!value.trim()) return undefined;
  return requireHandle(value, label);
}

function requireBody(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') throw new Error(label + ' is required.');
  const cleaned = cleanMultiline(value);
  if (!cleaned) throw new Error(label + ' cannot be empty.');
  if (cleaned.length > max) throw new Error(label + ' must be ' + max + ' characters or fewer.');
  return cleaned;
}

function optionalBody(value: unknown, label: string, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(label + ' must be text.');
  const cleaned = cleanMultiline(value);
  if (cleaned.length > max) throw new Error(label + ' must be ' + max + ' characters or fewer.');
  return cleaned;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(label + ' must be text.');
  const id = value.trim();
  if (!SAFE_ID.test(id)) {
    throw new Error(
      label + ' must start with a letter or number and use only letters, numbers, ".", "_", ":" or "-" (maximum 80 characters).'
    );
  }
  return id;
}

function requireRole(value: unknown, label: string): CmsRole {
  if (typeof value !== 'string' || !(CMS_ROLES as string[]).includes(value)) {
    throw new Error(label + ' is not a supported role. Use owner, administrator, editor, reviewer or viewer.');
  }
  return value as CmsRole;
}

function requireDecision(value: unknown): ReviewDecisionValue {
  if (typeof value !== 'string' || !(REVIEW_DECISIONS as string[]).includes(value)) {
    throw new Error('Review decision must be approved, rejected, changes_requested or commented.');
  }
  return value as ReviewDecisionValue;
}

function requireSha(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA_PATTERN.test(value.trim())) {
    throw new Error(label + ' must be a 7-64 character hexadecimal commit SHA.');
  }
  return value.trim();
}

function optionalSha(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(label + ' must be text.');
  if (!value.trim()) return undefined;
  return requireSha(value, label);
}

function requireDocPath(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(label + ' must be text.');
  const path = value.trim();
  if (!path) throw new Error(label + ' is required.');
  if (path.length > 400) throw new Error(label + ' must be 400 characters or fewer.');
  const segments = path.split('/');
  const badSegment = segments.some((segment) => segment === '' || segment === '.' || segment === '..');
  if (!DOC_PATH.test(path) || badSegment) {
    throw new Error(label + ' must be a repo-relative .md or .mdx file path without "..", backslashes or leading slashes.');
  }
  return path;
}

function randomHex8(): string {
  const source = globalThis.crypto;
  if (source && typeof source.getRandomValues === 'function') {
    const bytes = new Uint8Array(4);
    source.getRandomValues(bytes);
    let out = '';
    for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
    return out;
  }
  return Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
}

function resolveId(prefix: string, provided: unknown, label: string, nowMs: number, exists: (id: string) => boolean): string {
  if (provided !== undefined && provided !== null) {
    const id = requireId(provided, label);
    if (exists(id)) throw new Error(label + ' "' + id + '" is already in use.');
    return id;
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = prefix + '_' + nowMs.toString(36) + '_' + randomHex8();
    if (!exists(id)) return id;
  }
  throw new Error('Could not generate a unique ID. Please try again.');
}

function normalizeHandles(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(label + ' list must be an array.');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    const handle = requireHandle(entry, label);
    const key = handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(handle);
  }
  if (out.length > 50) throw new Error('At most 50 ' + label.toLowerCase() + 's are allowed.');
  return out;
}

/* ----------------------------------------------------------- data validator */

function normalizeMember(raw: unknown, index: number): CmsMember {
  if (!isPlainObject(raw)) throw new Error('Collaboration member #' + (index + 1) + ' must be an object.');
  let login: string;
  try {
    login = requireHandle(raw.login, 'Member login');
  } catch (err) {
    throw new Error('Collaboration member #' + (index + 1) + ': ' + (err instanceof Error ? err.message : String(err)));
  }
  let role: CmsRole;
  try {
    role = requireRole(raw.role, 'Member role');
  } catch {
    throw new Error('Collaboration member "' + login + '" has an unsupported role.');
  }
  const name = optionalText(raw.name, 'Member name', 120);
  const addedAt = requireIso(raw.addedAt, 'Member "' + login + '" addedAt');
  const addedBy = optionalHandle(raw.addedBy, 'Member addedBy');
  return {
    login,
    ...(name !== undefined ? { name } : {}),
    role,
    addedAt,
    ...(addedBy !== undefined ? { addedBy } : {}),
  };
}

function normalizeDecision(raw: unknown, label: string): ReviewDecision {
  if (!isPlainObject(raw)) throw new Error(label + ' must be an object.');
  let reviewer: string;
  let decision: ReviewDecisionValue;
  try {
    reviewer = requireHandle(raw.reviewer, 'Decision reviewer');
    decision = requireDecision(raw.decision);
  } catch (err) {
    throw new Error(label + ': ' + (err instanceof Error ? err.message : String(err)));
  }
  const note = optionalBody(raw.note, 'Decision note', MAX_REVIEW_NOTE);
  const at = requireIso(raw.at, label + ' at');
  return { reviewer, decision, note, at };
}

function normalizeReview(raw: unknown, index: number): ReviewRequest {
  if (!isPlainObject(raw)) throw new Error('Review request #' + (index + 1) + ' must be an object.');
  let id: string;
  try {
    id = requireId(raw.id, 'Review request #' + (index + 1) + ' ID');
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err));
  }
  const path = requireDocPath(raw.path, 'Review "' + id + '" path');
  const title = requireText(raw.title, 'Review "' + id + '" title', MAX_REVIEW_TITLE);
  const summary = optionalBody(raw.summary, 'Review "' + id + '" summary', MAX_REVIEW_SUMMARY);
  const author = requireHandle(raw.author, 'Review "' + id + '" author');
  if (typeof raw.status !== 'string' || !(REVIEW_STATUSES as string[]).includes(raw.status)) {
    throw new Error('Review "' + id + '" has an unsupported status.');
  }
  const status = raw.status as ReviewStatus;
  const createdAt = requireIso(raw.createdAt, 'Review "' + id + '" createdAt');
  const updatedAt = requireIso(raw.updatedAt, 'Review "' + id + '" updatedAt');
  const reviewers = normalizeHandles(raw.reviewers, 'Reviewer');
  if (raw.decisions !== undefined && raw.decisions !== null && !Array.isArray(raw.decisions)) {
    throw new Error('Review "' + id + '" decisions must be an array.');
  }
  const decisions = (Array.isArray(raw.decisions) ? raw.decisions : []).map((entry, decisionIndex) =>
    normalizeDecision(entry, 'Review "' + id + '" decision #' + (decisionIndex + 1))
  );
  const review: ReviewRequest = { id, path, title, summary, author, status, createdAt, updatedAt, reviewers, decisions };
  if (raw.baseSha === null) review.baseSha = null;
  else if (raw.baseSha !== undefined) review.baseSha = requireSha(raw.baseSha, 'Review "' + id + '" base SHA');
  const commitSha = optionalSha(raw.commitSha, 'Review "' + id + '" commit SHA');
  if (commitSha !== undefined) review.commitSha = commitSha;
  return review;
}

function normalizeReply(raw: unknown, label: string): DocumentCommentReply {
  if (!isPlainObject(raw)) throw new Error(label + ' must be an object.');
  const id = requireId(raw.id, label + ' ID');
  const author = requireHandle(raw.author, label + ' author');
  const body = requireBody(raw.body, label + ' body', MAX_COMMENT_BODY);
  const createdAt = requireIso(raw.createdAt, label + ' createdAt');
  return { id, author, body, createdAt };
}

function normalizeComment(raw: unknown, index: number): DocumentComment {
  if (!isPlainObject(raw)) throw new Error('Comment #' + (index + 1) + ' must be an object.');
  const id = requireId(raw.id, 'Comment #' + (index + 1) + ' ID');
  const path = requireDocPath(raw.path, 'Comment "' + id + '" path');
  const body = requireBody(raw.body, 'Comment "' + id + '" body', MAX_COMMENT_BODY);
  const author = requireHandle(raw.author, 'Comment "' + id + '" author');
  const createdAt = requireIso(raw.createdAt, 'Comment "' + id + '" createdAt');
  if (raw.resolved !== undefined && typeof raw.resolved !== 'boolean') {
    throw new Error('Comment "' + id + '" resolved flag must be true or false.');
  }
  const resolved = raw.resolved === true;
  const heading = optionalText(raw.heading, 'Comment "' + id + '" heading', MAX_COMMENT_ANCHOR);
  const section = optionalText(raw.section, 'Comment "' + id + '" section', MAX_COMMENT_ANCHOR);
  const revisionSha = optionalSha(raw.revisionSha, 'Comment "' + id + '" revision SHA');
  if (raw.replies !== undefined && raw.replies !== null && !Array.isArray(raw.replies)) {
    throw new Error('Comment "' + id + '" replies must be an array.');
  }
  const replyIds = new Set<string>();
  const replies = (Array.isArray(raw.replies) ? raw.replies : []).map((entry, replyIndex) => {
    const reply = normalizeReply(entry, 'Comment "' + id + '" reply #' + (replyIndex + 1));
    if (replyIds.has(reply.id)) throw new Error('Comment "' + id + '" contains duplicate reply id "' + reply.id + '".');
    replyIds.add(reply.id);
    return reply;
  });
  const comment: DocumentComment = { id, path, body, author, createdAt, resolved, replies };
  if (revisionSha !== undefined) comment.revisionSha = revisionSha;
  if (heading !== undefined) comment.heading = heading;
  if (section !== undefined) comment.section = section;
  if (resolved) {
    const resolvedBy = optionalHandle(raw.resolvedBy, 'Comment "' + id + '" resolvedBy');
    if (resolvedBy !== undefined) comment.resolvedBy = resolvedBy;
    if (raw.resolvedAt !== undefined && raw.resolvedAt !== null && raw.resolvedAt !== '') {
      comment.resolvedAt = requireIso(raw.resolvedAt, 'Comment "' + id + '" resolvedAt');
    }
  }
  return comment;
}

/**
 * Validate `.docs-cms/collaboration.json`. The envelope and entry shapes are
 * strict (malformed files throw instead of being silently overwritten);
 * members are de-duplicated case-insensitively, keeping the first entry.
 */
export function validateCollaborationData(value: unknown): CollaborationData {
  if (!isPlainObject(value)) throw new Error('Collaboration data must be a JSON object.');
  if (value.version !== 1) throw new Error('Collaboration data has an unsupported version (expected 1).');

  let ownerLogin: string | undefined;
  if (value.ownerLogin !== undefined && value.ownerLogin !== null) {
    if (typeof value.ownerLogin !== 'string') throw new Error('Collaboration owner login must be text.');
    if (value.ownerLogin.trim()) ownerLogin = requireHandle(value.ownerLogin, 'Owner login');
  }

  let defaultRole: CmsRole | undefined;
  if (value.defaultRole !== undefined && value.defaultRole !== null) {
    defaultRole = requireRole(value.defaultRole, 'Collaboration default role');
  }

  if (value.members !== undefined && value.members !== null && !Array.isArray(value.members)) {
    throw new Error('Collaboration members must be an array.');
  }
  const memberKeys = new Set<string>();
  const members: CmsMember[] = [];
  (Array.isArray(value.members) ? value.members : []).forEach((raw, index) => {
    const member = normalizeMember(raw, index);
    const key = member.login.toLowerCase();
    if (memberKeys.has(key)) return;
    memberKeys.add(key);
    members.push(member);
  });

  if (value.reviews !== undefined && value.reviews !== null && !Array.isArray(value.reviews)) {
    throw new Error('Collaboration reviews must be an array.');
  }
  const reviewIds = new Set<string>();
  const reviews = (Array.isArray(value.reviews) ? value.reviews : []).map((raw, index) => {
    const review = normalizeReview(raw, index);
    if (reviewIds.has(review.id)) throw new Error('Collaboration data contains duplicate review id "' + review.id + '".');
    reviewIds.add(review.id);
    return review;
  });

  if (value.comments !== undefined && value.comments !== null && !Array.isArray(value.comments)) {
    throw new Error('Collaboration comments must be an array.');
  }
  const commentIds = new Set<string>();
  const comments = (Array.isArray(value.comments) ? value.comments : []).map((raw, index) => {
    const comment = normalizeComment(raw, index);
    if (commentIds.has(comment.id)) throw new Error('Collaboration data contains duplicate comment id "' + comment.id + '".');
    commentIds.add(comment.id);
    return comment;
  });

  return {
    version: 1,
    ...(ownerLogin !== undefined ? { ownerLogin } : {}),
    ...(defaultRole !== undefined ? { defaultRole } : {}),
    members,
    reviews,
    comments,
  };
}

/* --------------------------------------------------------------- membership */

function ownerKeys(data: CollaborationData): Set<string> {
  const keys = new Set<string>();
  const owner = normalizeLoginValue(data.ownerLogin).toLowerCase();
  if (owner) keys.add(owner);
  for (const member of Array.isArray(data.members) ? data.members : []) {
    if (member.role === 'owner') {
      const key = normalizeLoginValue(member.login).toLowerCase();
      if (key) keys.add(key);
    }
  }
  return keys;
}

/** True when demoting/removing this member would leave the collaboration without any owner. */
function isLastOwner(data: CollaborationData, login: string): boolean {
  const key = normalizeLoginValue(login).toLowerCase();
  if (!key) return false;
  // Any ownerLogin (this login or another) keeps an owner even if this member entry changes.
  if (normalizeLoginValue(data.ownerLogin)) return false;
  const members = Array.isArray(data.members) ? data.members : [];
  const thisIsOwnerMember = members.some(
    (member) => member.role === 'owner' && normalizeLoginValue(member.login).toLowerCase() === key
  );
  if (!thisIsOwnerMember) return false;
  return !members.some(
    (member) => member.role === 'owner' && normalizeLoginValue(member.login).toLowerCase() !== key
  );
}

export interface UpsertMemberInput {
  login: string;
  role: CmsRole;
  name?: string;
  addedBy?: string;
}

export function upsertMember(data: CollaborationData, input: UpsertMemberInput, now: Date | string = new Date()): CollaborationData {
  if (!input || typeof input !== 'object') throw new Error('Member details are required.');
  const { iso } = nowInfo(now);
  const login = requireHandle(input.login, 'Member login');
  const role = requireRole(input.role, 'Member role');
  const name = optionalText(input.name, 'Member name', 120);
  const addedBy = optionalHandle(input.addedBy, 'Added-by login');
  const members = Array.isArray(data.members) ? data.members : [];
  const key = login.toLowerCase();
  const index = members.findIndex((member) => normalizeLoginValue(member.login).toLowerCase() === key);

  if (index >= 0) {
    const existing = members[index];
    if (existing.role === 'owner' && role !== 'owner' && isLastOwner(data, existing.login)) {
      throw new Error('Cannot demote the last owner. Assign another owner first.');
    }
    const nextName = name !== undefined ? name : existing.name;
    const nextAddedBy = addedBy !== undefined ? addedBy : existing.addedBy;
    const updated: CmsMember = {
      login: existing.login,
      ...(nextName !== undefined ? { name: nextName } : {}),
      role,
      addedAt: existing.addedAt,
      ...(nextAddedBy !== undefined ? { addedBy: nextAddedBy } : {}),
    };
    const nextMembers = members.slice();
    nextMembers[index] = updated;
    return { ...data, members: nextMembers };
  }

  const member: CmsMember = {
    login,
    ...(name !== undefined ? { name } : {}),
    role,
    addedAt: iso,
    ...(addedBy !== undefined ? { addedBy } : {}),
  };
  return { ...data, members: [...members, member] };
}

export function removeMember(data: CollaborationData, login: string): CollaborationData {
  const key = normalizeLoginValue(login).toLowerCase();
  if (!key) return data;
  const members = Array.isArray(data.members) ? data.members : [];
  const index = members.findIndex((member) => normalizeLoginValue(member.login).toLowerCase() === key);
  if (index < 0) return data;
  const existing = members[index];
  if (existing.role === 'owner' && isLastOwner(data, existing.login)) {
    throw new Error('Cannot remove the last owner. Assign another owner first.');
  }
  return { ...data, members: members.filter((_, memberIndex) => memberIndex !== index) };
}

/**
 * Set (or transfer) the primary owner login without touching member roles.
 * Passing an empty login clears ownerLogin only when an owner member remains.
 */
export function setOwner(data: CollaborationData, login: string): CollaborationData {
  if (typeof login !== 'string') throw new Error('Owner login must be text.');
  const raw = normalizeLoginValue(login);
  if (!raw) {
    const members = Array.isArray(data.members) ? data.members : [];
    const hasOwnerMember = members.some((member) => member.role === 'owner');
    if (!hasOwnerMember) throw new Error('Cannot remove the last owner. Assign another owner first.');
    const { ownerLogin: _previousOwner, ...rest } = data;
    void _previousOwner;
    return { ...rest, version: 1, members: data.members, reviews: data.reviews, comments: data.comments };
  }
  const newOwner = requireHandle(raw, 'Owner login');
  const { ownerLogin: _previousOwner, ...rest } = data;
  void _previousOwner;
  return { ...rest, ownerLogin: newOwner };
}

/* ------------------------------------------------------------------ reviews */

export interface ReviewRequestInput {
  id?: string;
  path: string;
  title: string;
  summary?: string;
  author: string;
  reviewers?: string[];
  baseSha?: string | null;
}

export function createReviewRequest(
  data: CollaborationData,
  input: ReviewRequestInput,
  now: Date | string = new Date()
): CollaborationData {
  if (!input || typeof input !== 'object') throw new Error('Review request details are required.');
  const { iso, ms } = nowInfo(now);
  const path = requireDocPath(input.path, 'Review path');
  const title = requireText(input.title, 'Review title', MAX_REVIEW_TITLE);
  const summary = optionalBody(input.summary, 'Review summary', MAX_REVIEW_SUMMARY);
  const author = requireHandle(input.author, 'Review author');
  const reviewers = normalizeHandles(input.reviewers, 'Reviewer');
  let baseSha: string | null | undefined;
  if (input.baseSha === null) baseSha = null;
  else if (input.baseSha !== undefined) baseSha = requireSha(input.baseSha, 'Review base SHA');
  const reviews = Array.isArray(data.reviews) ? data.reviews : [];
  const id = resolveId('rev', input.id, 'Review ID', ms, (candidate) => reviews.some((review) => review.id === candidate));
  const review: ReviewRequest = {
    id,
    path,
    title,
    summary,
    author,
    status: 'open',
    createdAt: iso,
    updatedAt: iso,
    ...(baseSha !== undefined ? { baseSha } : {}),
    reviewers,
    decisions: [],
  };
  return { ...data, reviews: [...reviews, review] };
}

export interface ReviewDecisionInput {
  id: string;
  reviewer: string;
  decision: ReviewDecisionValue;
  note?: string;
}

/**
 * Append a review decision. The caller is responsible for checking the
 * approve/edit permission first; this pure helper accepts any reviewer name
 * (listed in `reviewers` or not).
 */
export function applyReviewDecision(
  data: CollaborationData,
  input: ReviewDecisionInput,
  now: Date | string = new Date()
): CollaborationData {
  if (!input || typeof input !== 'object') throw new Error('Review decision details are required.');
  const { iso } = nowInfo(now);
  const id = requireId(input.id, 'Review ID');
  const reviews = Array.isArray(data.reviews) ? data.reviews : [];
  const index = reviews.findIndex((review) => review.id === id);
  if (index < 0) throw new Error('Review request "' + id + '" was not found.');
  const current = reviews[index];
  const reviewer = requireHandle(input.reviewer, 'Reviewer');
  const decision = requireDecision(input.decision);
  const note = optionalBody(input.note, 'Review note', MAX_REVIEW_NOTE);
  const decisions = [...(Array.isArray(current.decisions) ? current.decisions : []), { reviewer, decision, note, at: iso }];
  let status: ReviewStatus = current.status;

  if (decision === 'rejected') status = 'rejected';
  else if (decision === 'changes_requested') status = 'changes_requested';
  else if (decision === 'approved') {
    const required = Array.isArray(current.reviewers) ? current.reviewers : [];
    if (required.length === 0) {
      status = 'approved';
    } else {
      // Recompute from each required reviewer's latest decision so withdrawing a
      // rejection or changes request cannot leave a stale blocking status.
      let allApproved = true;
      let anyRejected = false;
      let anyChangesRequested = false;
      for (const name of required) {
        const key = normalizeLoginValue(name).toLowerCase();
        let latest: ReviewDecision | undefined;
        for (let i = decisions.length - 1; i >= 0; i -= 1) {
          if (normalizeLoginValue(decisions[i].reviewer).toLowerCase() === key) {
            latest = decisions[i];
            break;
          }
        }
        if (!latest || latest.decision !== 'approved') allApproved = false;
        if (latest?.decision === 'rejected') anyRejected = true;
        if (latest?.decision === 'changes_requested') anyChangesRequested = true;
      }
      if (allApproved) status = 'approved';
      else if (anyRejected) status = 'rejected';
      else if (anyChangesRequested) status = 'changes_requested';
      else status = 'open';
    }
  }

  const updated: ReviewRequest = { ...current, status, decisions, updatedAt: iso };
  const nextReviews = reviews.slice();
  nextReviews[index] = updated;
  return { ...data, reviews: nextReviews };
}

/** Alias kept for callers that use the shorter name. */
export const decideReview = applyReviewDecision;

/* ----------------------------------------------------------------- comments */

export interface CommentInput {
  id?: string;
  path: string;
  body: string;
  author: string;
  heading?: string;
  section?: string;
  revisionSha?: string;
}

export function addComment(data: CollaborationData, input: CommentInput, now: Date | string = new Date()): CollaborationData {
  if (!input || typeof input !== 'object') throw new Error('Comment details are required.');
  const { iso, ms } = nowInfo(now);
  const path = requireDocPath(input.path, 'Comment path');
  const body = requireBody(input.body, 'Comment body', MAX_COMMENT_BODY);
  const author = requireHandle(input.author, 'Comment author');
  const heading = optionalText(input.heading, 'Comment heading', MAX_COMMENT_ANCHOR);
  const section = optionalText(input.section, 'Comment section', MAX_COMMENT_ANCHOR);
  const revisionSha = optionalSha(input.revisionSha, 'Comment revision SHA');
  const comments = Array.isArray(data.comments) ? data.comments : [];
  const id = resolveId('cmt', input.id, 'Comment ID', ms, (candidate) => comments.some((comment) => comment.id === candidate));
  const comment: DocumentComment = {
    id,
    path,
    ...(revisionSha !== undefined ? { revisionSha } : {}),
    ...(heading !== undefined ? { heading } : {}),
    ...(section !== undefined ? { section } : {}),
    body,
    author,
    createdAt: iso,
    resolved: false,
    replies: [],
  };
  return { ...data, comments: [...comments, comment] };
}

export interface ResolveCommentInput {
  id: string;
  resolved?: boolean;
  resolvedBy?: string;
}

export function resolveComment(
  data: CollaborationData,
  input: ResolveCommentInput,
  now: Date | string = new Date()
): CollaborationData {
  if (!input || typeof input !== 'object') throw new Error('Comment resolution details are required.');
  const { iso } = nowInfo(now);
  const id = requireId(input.id, 'Comment ID');
  const comments = Array.isArray(data.comments) ? data.comments : [];
  const index = comments.findIndex((comment) => comment.id === id);
  if (index < 0) throw new Error('Comment "' + id + '" was not found.');
  const current = comments[index];
  if (input.resolved !== undefined && typeof input.resolved !== 'boolean') {
    throw new Error('resolved must be true or false.');
  }
  const resolved = input.resolved ?? true;
  const { resolvedBy: _oldBy, resolvedAt: _oldAt, ...rest } = current;
  void _oldBy;
  void _oldAt;
  let updated: DocumentComment;
  if (resolved) {
    const resolvedBy =
      input.resolvedBy !== undefined && input.resolvedBy !== null && String(input.resolvedBy).trim()
        ? requireHandle(input.resolvedBy, 'Resolver')
        : current.resolvedBy;
    updated = { ...rest, resolved: true, ...(resolvedBy !== undefined ? { resolvedBy } : {}), resolvedAt: iso };
  } else {
    updated = { ...rest, resolved: false };
  }
  const nextComments = comments.slice();
  nextComments[index] = updated;
  return { ...data, comments: nextComments };
}

export interface CommentReplyInput {
  commentId: string;
  id?: string;
  body: string;
  author: string;
}

export function addCommentReply(
  data: CollaborationData,
  input: CommentReplyInput,
  now: Date | string = new Date()
): CollaborationData {
  if (!input || typeof input !== 'object') throw new Error('Reply details are required.');
  const { iso, ms } = nowInfo(now);
  const commentId = requireId(input.commentId, 'Comment ID');
  const body = requireBody(input.body, 'Reply body', MAX_COMMENT_BODY);
  const author = requireHandle(input.author, 'Reply author');
  const comments = Array.isArray(data.comments) ? data.comments : [];
  const index = comments.findIndex((comment) => comment.id === commentId);
  if (index < 0) throw new Error('Comment "' + commentId + '" was not found.');
  const current = comments[index];
  const replies = Array.isArray(current.replies) ? current.replies : [];
  const id = resolveId('rep', input.id, 'Reply ID', ms, (candidate) => replies.some((reply) => reply.id === candidate));
  const reply: DocumentCommentReply = { id, author, body, createdAt: iso };
  const updated: DocumentComment = { ...current, replies: [...replies, reply] };
  const nextComments = comments.slice();
  nextComments[index] = updated;
  return { ...data, comments: nextComments };
}

export interface ListCommentsOptions {
  includeResolved?: boolean;
}

/** Comments for one document path, newest first (ties resolved by insertion order). */
export function listCommentsForPath(
  data: CollaborationData,
  path: string,
  options: ListCommentsOptions = {}
): DocumentComment[] {
  const target = typeof path === 'string' ? path.trim() : '';
  if (!target) return [];
  const includeResolved = options.includeResolved !== false;
  const comments = Array.isArray(data.comments) ? data.comments : [];
  return comments
    .map((comment, index) => ({ comment, index }))
    .filter(({ comment }) => comment.path === target && (includeResolved || !comment.resolved))
    .sort((a, b) => b.comment.createdAt.localeCompare(a.comment.createdAt) || b.index - a.index)
    .map(({ comment }) => comment);
}

/* ------------------------------------------------------------------ summary */

export interface ReviewSummary {
  totalReviews: number;
  openReviews: number;
  approvedReviews: number;
  rejectedReviews: number;
  changesRequestedReviews: number;
  closedReviews: number;
  reviewsByStatus: Record<ReviewStatus, number>;
  totalComments: number;
  unresolvedComments: number;
  resolvedComments: number;
}

export function reviewSummary(data: CollaborationData): ReviewSummary {
  const reviews = Array.isArray(data.reviews) ? data.reviews : [];
  const comments = Array.isArray(data.comments) ? data.comments : [];
  const reviewsByStatus: Record<ReviewStatus, number> = {
    open: 0,
    approved: 0,
    rejected: 0,
    changes_requested: 0,
    closed: 0,
  };
  for (const review of reviews) {
    if ((REVIEW_STATUSES as string[]).includes(review.status)) reviewsByStatus[review.status] += 1;
  }
  let unresolvedComments = 0;
  for (const comment of comments) if (!comment.resolved) unresolvedComments += 1;
  return {
    totalReviews: reviews.length,
    openReviews: reviewsByStatus.open,
    approvedReviews: reviewsByStatus.approved,
    rejectedReviews: reviewsByStatus.rejected,
    changesRequestedReviews: reviewsByStatus.changes_requested,
    closedReviews: reviewsByStatus.closed,
    reviewsByStatus,
    totalComments: comments.length,
    unresolvedComments,
    resolvedComments: comments.length - unresolvedComments,
  };
}

/** True when the collaboration currently has at least one effective owner. */
export function hasOwner(data: CollaborationData): boolean {
  return ownerKeys(data).size > 0;
}
