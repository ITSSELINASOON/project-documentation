/*
 * GitHub transport for the documentation editor.
 *
 * The console owns a personal access token in this browser only, so this module
 * holds the token and nothing else: it has no DOM dependencies, accepts an
 * injected fetch and can therefore be unit-tested in Node. Its one interesting
 * job is `commitFiles`, which batches a page, its images and any deletions into a
 * single GitHub commit (blob -> tree -> commit -> ref) so a save never leaves the
 * repository in a half-updated state.
 *
 * Error messages never contain the token: every message is scrubbed before it is
 * turned into a GitHubError, and nothing is ever logged.
 */

import type {
  DeploymentInfo,
  DeploymentStatusInfo,
  PagesBuildInfo,
  WorkflowInfo,
  WorkflowJobInfo,
  WorkflowRunInfo,
} from '../cms/models.ts';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type GitHubErrorKind =
  | 'auth'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limit'
  | 'network'
  | 'validation'
  | 'server';

export type CommitOutcome = 'applied' | 'not_applied' | 'unknown';

export class GitHubError extends Error {
  readonly status: number;
  readonly kind: GitHubErrorKind;
  readonly commitOutcome?: CommitOutcome;

  constructor(
    kind: GitHubErrorKind,
    status: number,
    message: string,
    options?: { commitOutcome?: CommitOutcome }
  ) {
    super(message);
    this.name = 'GitHubError';
    this.kind = kind;
    this.status = status;
    if (options?.commitOutcome) this.commitOutcome = options.commitOutcome;
  }
}

export interface GitHubClientOptions {
  repo: string;
  branch: string;
  token: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
}

export interface RepoInfo {
  fullName: string;
  defaultBranch: string;
  permissions: { admin?: boolean; push?: boolean; pull?: boolean } | null;
  htmlUrl?: string;
}

export interface RepoEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  sha: string;
  size?: number;
}

export interface RepoText {
  text: string;
  sha: string;
}

export interface RepoBlob {
  base64: string;
  sha: string;
  size: number;
}

export type FileContent = string | Uint8Array | { base64: string };

export interface CommitFile {
  path: string;
  content: FileContent;
  encoding?: 'utf-8' | 'base64';
}

export interface CommitRequest {
  message: string;
  files?: CommitFile[];
  deletions?: string[];
  expectedShas?: Record<string, string | null>;
  /**
   * Optional branch head resolved when the change was prepared. When set, the
   * commit is refused if the branch has moved since (for example a page was
   * added or an inbound link was edited during a confirmation dialog).
   */
  expectedHeadSha?: string;
}

export interface CommitResult {
  commitSha: string;
  commitUrl: string;
  treeSha: string;
  files: string[];
  deleted: string[];
  /** True when the ref update response was lost but the commit was confirmed on GitHub. */
  reconciled?: boolean;
}

export interface CommitSummary {
  sha: string;
  message: string;
  date: string;
  author: string;
  htmlUrl: string;
}

export type CommitFileStatus =
  | 'added'
  | 'removed'
  | 'modified'
  | 'renamed'
  | 'copied'
  | 'changed'
  | 'unchanged';

export interface CommitDetailFile {
  filename: string;
  previousFilename?: string;
  status: CommitFileStatus;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

export interface CommitDetails {
  sha: string;
  message: string;
  authorName: string;
  authorLogin: string;
  date: string;
  htmlUrl: string;
  parents: string[];
  files: CommitDetailFile[];
}

export interface PullRequestInfo {
  number: number;
  title: string;
  state: string;
  branch: string;
  sha: string;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
  draft: boolean;
}

export interface PagesInfo {
  htmlUrl?: string;
  status?: string;
  cname?: string;
  buildType?: string;
  sourceBranch?: string;
  sourcePath?: string;
}

const DEFAULT_BASE_URL = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const MAX_PATH_LENGTH = 300;
const MAX_BRANCH_LENGTH = 120;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const INVALID_BRANCH_CHARS = /[\s~^:?*\[\]\\]/;
const COMMIT_FILE_STATUSES: CommitFileStatus[] = [
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
];

function requireRef(ref: unknown, what = 'A git ref'): string {
  if (typeof ref !== 'string' || ref.trim() === '') {
    throw new GitHubError('validation', 0, what + ' is required.');
  }
  const value = ref.trim();
  if (CONTROL_CHARS.test(value)) {
    throw new GitHubError('validation', 0, what + ' may not contain control characters.');
  }
  return value;
}

function requireId(value: unknown, what: string): string {
  const text =
    typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : typeof value === 'string'
        ? value.trim()
        : '';
  if (!text) throw new GitHubError('validation', 0, what + ' is required.');
  return text;
}

function assertBranchName(branchName: string): string {
  if (typeof branchName !== 'string' || branchName.length === 0) {
    throw new GitHubError('validation', 0, 'A branch name is required.');
  }
  if (branchName.length > MAX_BRANCH_LENGTH) {
    throw new GitHubError(
      'validation',
      0,
      'Branch names may not be longer than ' + MAX_BRANCH_LENGTH + ' characters.'
    );
  }
  if (CONTROL_CHARS.test(branchName) || INVALID_BRANCH_CHARS.test(branchName)) {
    throw new GitHubError('validation', 0, 'Branch names may not contain spaces or special characters.');
  }
  if (branchName.startsWith('/') || branchName.endsWith('/') || branchName.includes('//')) {
    throw new GitHubError('validation', 0, 'Branch names may not start or end with a slash or contain empty segments.');
  }
  if (branchName.includes('..') || branchName.includes('@{') || branchName.endsWith('.')) {
    throw new GitHubError('validation', 0, 'Branch names contain an unsafe path segment.');
  }
  for (const segment of branchName.split('/')) {
    if (segment === '' || segment.startsWith('.') || segment.endsWith('.lock')) {
      throw new GitHubError('validation', 0, 'Branch names contain an unsafe path segment.');
    }
  }
  return branchName;
}

function responseItems(data: unknown, key: string): unknown[] {
  if (Array.isArray(data)) return data;
  const record = asRecord(data);
  return record && Array.isArray(record[key]) ? record[key] : [];
}

function normalizeCommitFileStatus(value: unknown): CommitFileStatus {
  return typeof value === 'string' && (COMMIT_FILE_STATUSES as string[]).includes(value)
    ? (value as CommitFileStatus)
    : 'modified';
}

function countField(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function textFromContents(path: string, data: unknown): RepoText | null {
  if (!data) return null;
  const entry = asRecord(data);
  if (!entry || typeof entry.content !== 'string') {
    throw new GitHubError(
      'validation',
      200,
      'GitHub did not return inline content for ' + path + '; the file may be too large to read through the Contents API.'
    );
  }
  return { text: decodeUtf8Base64(entry.content), sha: typeof entry.sha === 'string' ? entry.sha : '' };
}

function binaryFromContents(path: string, data: unknown): RepoBlob | null {
  if (!data) return null;
  const entry = asRecord(data);
  if (!entry || typeof entry.content !== 'string') {
    throw new GitHubError(
      'validation',
      200,
      'GitHub did not return inline content for ' + path + '; the file may be too large to read through the Contents API.'
    );
  }
  const base64 = entry.content;
  const size = typeof entry.size === 'number' ? entry.size : base64ToBytes(base64).length;
  return { base64, sha: typeof entry.sha === 'string' ? entry.sha : '', size };
}

function mapWorkflow(value: unknown): WorkflowInfo | null {
  const item = asRecord(value);
  if (!item || typeof item.id !== 'number' || !Number.isFinite(item.id)) return null;
  const workflow: WorkflowInfo = {
    id: item.id,
    name: typeof item.name === 'string' ? item.name : '',
    path: typeof item.path === 'string' ? item.path : '',
    state: typeof item.state === 'string' ? item.state : '',
  };
  if (typeof item.html_url === 'string') workflow.htmlUrl = item.html_url;
  return workflow;
}

function mapWorkflowRun(value: unknown): WorkflowRunInfo | null {
  const run = asRecord(value);
  if (!run) return null;
  const mapped: WorkflowRunInfo = {
    id: finiteNumber(run.id, 0),
    name: typeof run.name === 'string' ? run.name : '',
    runNumber: finiteNumber(run.run_number, 0),
    event: typeof run.event === 'string' ? run.event : '',
    status: typeof run.status === 'string' ? run.status : '',
    conclusion: typeof run.conclusion === 'string' ? run.conclusion : null,
    branch: typeof run.head_branch === 'string' ? run.head_branch : '',
    headSha: typeof run.head_sha === 'string' ? run.head_sha : '',
    htmlUrl: typeof run.html_url === 'string' ? run.html_url : '',
    createdAt: typeof run.created_at === 'string' ? run.created_at : '',
    updatedAt: typeof run.updated_at === 'string' ? run.updated_at : '',
  };
  if (typeof run.workflow_id === 'number' && Number.isFinite(run.workflow_id)) mapped.workflowId = run.workflow_id;
  if (typeof run.display_title === 'string') mapped.displayTitle = run.display_title;
  return mapped;
}

function mapWorkflowJob(value: unknown): WorkflowJobInfo | null {
  const job = asRecord(value);
  if (!job) return null;
  const steps: WorkflowJobInfo['steps'] = [];
  if (Array.isArray(job.steps)) {
    for (const rawStep of job.steps) {
      const step = asRecord(rawStep);
      if (!step) continue;
      steps.push({
        number: finiteNumber(step.number, 0),
        name: typeof step.name === 'string' ? step.name : '',
        status: typeof step.status === 'string' ? step.status : '',
        conclusion: typeof step.conclusion === 'string' ? step.conclusion : null,
      });
    }
  }
  return {
    id: finiteNumber(job.id, 0),
    name: typeof job.name === 'string' ? job.name : '',
    status: typeof job.status === 'string' ? job.status : '',
    conclusion: typeof job.conclusion === 'string' ? job.conclusion : null,
    startedAt: typeof job.started_at === 'string' ? job.started_at : null,
    completedAt: typeof job.completed_at === 'string' ? job.completed_at : null,
    htmlUrl: typeof job.html_url === 'string' ? job.html_url : '',
    steps,
  };
}

function mapDeploymentStatus(value: unknown): DeploymentStatusInfo | null {
  const status = asRecord(value);
  if (!status) return null;
  return {
    id: finiteNumber(status.id, 0),
    state: typeof status.state === 'string' ? status.state : '',
    description: typeof status.description === 'string' ? status.description : '',
    environmentUrl: typeof status.environment_url === 'string' ? status.environment_url : '',
    createdAt: typeof status.created_at === 'string' ? status.created_at : '',
    updatedAt: typeof status.updated_at === 'string' ? status.updated_at : '',
  };
}

function latestDeploymentStatus(statuses: DeploymentStatusInfo[]): DeploymentStatusInfo | null {
  let latest: DeploymentStatusInfo | null = null;
  for (const status of statuses) {
    if (
      !latest ||
      status.createdAt > latest.createdAt ||
      (status.createdAt === latest.createdAt && status.id > latest.id)
    ) {
      latest = status;
    }
  }
  return latest;
}

function mapPullRequest(value: unknown): PullRequestInfo | null {
  const pull = asRecord(value);
  if (!pull) return null;
  const head = asRecord(pull.head) ?? {};
  return {
    number: finiteNumber(pull.number, 0),
    title: typeof pull.title === 'string' ? pull.title : '',
    state: typeof pull.state === 'string' ? pull.state : '',
    branch: typeof head.ref === 'string' ? head.ref : '',
    sha: typeof head.sha === 'string' ? head.sha : '',
    htmlUrl: typeof pull.html_url === 'string' ? pull.html_url : '',
    createdAt: typeof pull.created_at === 'string' ? pull.created_at : '',
    updatedAt: typeof pull.updated_at === 'string' ? pull.updated_at : '',
    draft: pull.draft === true,
  };
}

/** Encode a repo path once, segment by segment: slashes stay literal. */
function encodePath(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function kindForStatus(status: number): GitHubErrorKind {
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409 || status === 422) return 'conflict';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'server';
  return 'validation';
}

function normalizePermissions(value: unknown): RepoInfo['permissions'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const permissions: { admin?: boolean; push?: boolean; pull?: boolean } = {};
  if (typeof source.admin === 'boolean') permissions.admin = source.admin;
  if (typeof source.push === 'boolean') permissions.push = source.push;
  if (typeof source.pull === 'boolean') permissions.pull = source.pull;
  return permissions;
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  // Chunked so a large image never overflows the argument limit of fromCharCode.
  for (let offset = 0; offset < bytes.length; offset += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x2000));
  }
  return btoa(binary);
}

function encodeUtf8Base64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

/** Decode UTF-8 from base64 without dropping a leading BOM. */
function decodeUtf8Base64(value: string): string {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(base64ToBytes(value));
}

function normalizeBase64(value: string): string {
  return value.replace(/\s+/g, '');
}

/** Base64 payload for one file in a commit. */
function fileBase64(file: CommitFile): string {
  const content = file.content;
  if (typeof content === 'string') {
    return file.encoding === 'base64' ? normalizeBase64(content) : encodeUtf8Base64(content);
  }
  if (content instanceof Uint8Array) return bytesToBase64(content);
  if (content && typeof content === 'object' && typeof (content as { base64?: unknown }).base64 === 'string') {
    return normalizeBase64((content as { base64: string }).base64);
  }
  throw new GitHubError('validation', 0, 'Unsupported content for ' + file.path + '.');
}

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

export class GitHubClient {
  readonly repo: string;
  readonly branch: string;
  readonly token: string;
  readonly fetchImpl: FetchLike;
  readonly baseUrl: string;

  constructor(options: GitHubClientOptions) {
    this.repo = options.repo;
    this.branch = options.branch;
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  /** Repository metadata; doubles as the token check. */
  async ping(): Promise<RepoInfo> {
    const data = asRecord(await this.request('GET', this.repoUrl())) ?? {};
    const info: RepoInfo = {
      fullName: typeof data.full_name === 'string' ? data.full_name : this.repo,
      defaultBranch: typeof data.default_branch === 'string' ? data.default_branch : this.branch,
      permissions: normalizePermissions(data.permissions),
    };
    if (typeof data.html_url === 'string') info.htmlUrl = data.html_url;
    return info;
  }

  /** Files and directories in a repo path; a missing directory lists as empty. */
  async listDir(path: string): Promise<RepoEntry[]> {
    const data = await this.readContents(path);
    if (!Array.isArray(data)) return [];
    const entries: RepoEntry[] = [];
    for (const item of data) {
      const entry = asRecord(item);
      if (!entry) continue;
      const name = typeof entry.name === 'string' ? entry.name : '';
      const entryPath = typeof entry.path === 'string' ? entry.path : path ? path + '/' + name : name;
      const isDirectory = entry.type === 'dir' || entry.type === 'submodule';
      const mapped: RepoEntry = {
        name,
        path: entryPath,
        type: isDirectory ? 'dir' : 'file',
        sha: typeof entry.sha === 'string' ? entry.sha : '',
      };
      if (typeof entry.size === 'number') mapped.size = entry.size;
      entries.push(mapped);
    }
    return entries;
  }

  /** Decoded UTF-8 file and its blob sha, or null when the file is absent. */
  async readText(path: string): Promise<RepoText | null> {
    return textFromContents(path, await this.readContents(path));
  }

  /** Decoded UTF-8 file at an explicit ref (branch, tag or commit), or null when absent. */
  async readTextAt(path: string, ref: string): Promise<RepoText | null> {
    return textFromContents(path, await this.readContentsAt(path, ref));
  }

  /** Raw base64 payload and size of a binary file, or null when it is absent. */
  async readBinary(path: string): Promise<RepoBlob | null> {
    return binaryFromContents(path, await this.readContents(path));
  }

  /** Raw base64 payload and size of a binary file at an explicit ref, or null when absent. */
  async readBinaryAt(path: string, ref: string): Promise<RepoBlob | null> {
    return binaryFromContents(path, await this.readContentsAt(path, ref));
  }

  /** Decoded UTF-8 text of a git blob by sha, or null when the blob is absent. */
  async readBlobText(sha: string): Promise<string | null> {
    const value = typeof sha === 'string' ? sha.trim() : '';
    if (!value) {
      throw new GitHubError('validation', 0, 'A blob sha is required.');
    }
    let data: any;
    try {
      data = await this.request('GET', this.repoUrl() + '/git/blobs/' + encodeURIComponent(value));
    } catch (error) {
      if (error instanceof GitHubError && error.kind === 'not_found') return null;
      throw error;
    }
    const blob = asRecord(data);
    if (!blob || typeof blob.content !== 'string') {
      throw new GitHubError(
        'validation',
        200,
        this.scrub('GitHub did not return content for blob ' + value + '.')
      );
    }
    return decodeUtf8Base64(blob.content);
  }

  /** Current commit SHA of the configured branch. */
  async resolveHead(): Promise<string> {
    const branch = encodePath(this.branch);
    const refData = asRecord(
      await this.request('GET', this.repoUrl() + '/git/ref/heads/' + branch)
    );
    return this.requireSha(refData?.object, 'the branch head');
  }

  /**
   * Commit several files and deletions in one commit.
   *
   * Git Data API flow: resolve the branch head first, verify expected SHAs (and
   * an optional pinned expectedHeadSha) against that state, upload a blob per
   * file, build one tree on the pinned base tree, create the commit with the head
   * as its parent, then move the branch ref without force. Reading the head
   * before validation closes the race where a concurrent edit lands between the
   * expected-SHA check and the commit; a branch that moved after the head was
   * read either fails the expected-SHA check or the non-fast-forward ref update.
   */
  async commitFiles(request: CommitRequest): Promise<CommitResult> {
    if (typeof request.message !== 'string' || request.message.trim() === '') {
      throw new GitHubError('validation', 0, 'A commit message is required.');
    }
    const files = request.files ?? [];
    const deletions = request.deletions ?? [];
    if (!Array.isArray(files) || !Array.isArray(deletions)) {
      throw new GitHubError('validation', 0, 'Files and deletions must be arrays of paths.');
    }
    for (const file of files) {
      if (!file || typeof file !== 'object') throw new GitHubError('validation', 0, 'Every file needs a path and content.');
      assertRepoPath(file.path);
    }
    for (const deletion of deletions) assertRepoPath(deletion);
    if (files.length + deletions.length === 0) {
      throw new GitHubError('validation', 0, 'Nothing to commit: add or delete at least one file.');
    }

    const headSha = await this.resolveHead();
    if (request.expectedHeadSha && request.expectedHeadSha !== headSha) {
      throw new GitHubError(
        'conflict',
        409,
        'The branch changed on GitHub since this change was prepared. Reload and try again.'
      );
    }

    const expected = request.expectedShas ?? {};
    for (const path of [...files.map((file) => file.path), ...deletions]) {
      if (!Object.prototype.hasOwnProperty.call(expected, path)) continue;
      const actual = await this.remoteSha(path);
      if (actual !== expected[path]) {
        throw new GitHubError(
          'conflict',
          409,
          path + ' changed upstream on GitHub. Reload the page and try again.'
        );
      }
    }

    const branch = encodePath(this.branch);

    const commitData = asRecord(
      await this.request('GET', this.repoUrl() + '/git/commits/' + encodeURIComponent(headSha))
    );
    const baseTreeSha = this.requireSha(commitData?.tree, 'the base tree');

    const treeEntries: Array<Record<string, unknown>> = [];
    const written: string[] = [];
    for (const file of files) {
      const blob = asRecord(
        await this.request('POST', this.repoUrl() + '/git/blobs', {
          content: fileBase64(file),
          encoding: 'base64',
        })
      );
      const blobSha = this.requireSha(blob, 'the blob for ' + file.path);
      treeEntries.push({ path: file.path, mode: '100644', type: 'blob', sha: blobSha });
      written.push(file.path);
    }
    for (const path of deletions) {
      treeEntries.push({ path, mode: '100644', type: 'blob', sha: null });
    }

    const tree = asRecord(
      await this.request('POST', this.repoUrl() + '/git/trees', {
        base_tree: baseTreeSha,
        tree: treeEntries,
      })
    );
    const treeSha = this.requireSha(tree, 'the new tree');

    const commit = asRecord(
      await this.request('POST', this.repoUrl() + '/git/commits', {
        message: request.message,
        tree: treeSha,
        parents: [headSha],
      })
    );
    const commitSha = this.requireSha(commit, 'the new commit');

    try {
      await this.request('PATCH', this.repoUrl() + '/git/refs/heads/' + branch, {
        sha: commitSha,
        force: false,
      });
    } catch (error) {
      if (error instanceof GitHubError && error.kind === 'conflict') {
        throw new GitHubError(
          'conflict',
          error.status,
          'The branch changed on the server while saving. Reload the page and try again.'
        );
      }
      if (error instanceof GitHubError && error.kind === 'network') {
        // The response was lost after GitHub may have applied the ref update.
        // Re-read the head instead of blindly retrying the PATCH.
        let currentHead: string;
        try {
          currentHead = await this.resolveHead();
        } catch (recheckError) {
          throw new GitHubError(
            'network',
            0,
            this.scrub(
              'The commit outcome could not be confirmed: the save request failed and the branch head could not be re-read. Reload the page before retrying. ' +
                errorMessage(recheckError)
            ),
            { commitOutcome: 'unknown' }
          );
        }
        if (currentHead === commitSha) {
          return {
            commitSha,
            commitUrl: this.commitUrl(commitSha),
            treeSha,
            files: written,
            deleted: deletions.slice(),
            reconciled: true,
          };
        }
        if (currentHead === headSha) {
          throw new GitHubError(
            'network',
            0,
            this.scrub(
              'The save request failed and the branch did not move: nothing was written and the operation can be retried. ' +
                errorMessage(error)
            ),
            { commitOutcome: 'not_applied' }
          );
        }
        throw new GitHubError(
          'conflict',
          409,
          'The branch moved concurrently while saving, so this save is not confirmed. Reload the page and try again.'
        );
      }
      throw error;
    }

    return {
      commitSha,
      commitUrl: this.commitUrl(commitSha),
      treeSha,
      files: written,
      deleted: deletions.slice(),
    };
  }

  /** Recent commits on the branch, newest first (optionally for one path). */
  async listCommits(options: { limit?: number; path?: string; page?: number } = {}): Promise<CommitSummary[]> {
    const requested = Number.isFinite(options.limit) ? Math.floor(options.limit as number) : 10;
    const limit = Math.max(1, Math.min(30, requested));
    let url =
      this.repoUrl() +
      '/commits?sha=' +
      encodeURIComponent(this.branch) +
      '&per_page=' +
      String(limit);
    const path = typeof options.path === 'string' ? options.path.trim() : '';
    if (path) {
      assertRepoPath(path);
      url += '&path=' + encodeURIComponent(path);
    }
    const page = typeof options.page === 'number' && Number.isFinite(options.page) ? Math.floor(options.page) : 1;
    if (page > 1) url += '&page=' + String(page);
    const data = await this.request('GET', url);
    if (!Array.isArray(data)) return [];
    const commits: CommitSummary[] = [];
    for (const item of data) {
      const entry = asRecord(item);
      if (!entry) continue;
      const commit = asRecord(entry.commit) ?? {};
      const committer = asRecord(commit.committer) ?? {};
      const author = asRecord(commit.author) ?? {};
      const sha = typeof entry.sha === 'string' ? entry.sha : '';
      const date =
        typeof committer.date === 'string'
          ? committer.date
          : typeof author.date === 'string'
            ? author.date
            : '';
      commits.push({
        sha,
        message: typeof commit.message === 'string' ? commit.message : '',
        date,
        author:
          typeof author.name === 'string'
            ? author.name
            : typeof committer.name === 'string'
              ? committer.name
              : '',
        htmlUrl:
          typeof entry.html_url === 'string'
            ? entry.html_url
            : sha
              ? this.commitUrl(sha)
              : '',
      });
    }
    return commits;
  }

  /** Full details and changed files for one commit ref. */
  async getCommitDetails(ref: string): Promise<CommitDetails> {
    const value = requireRef(ref, 'A commit ref');
    const data =
      asRecord(await this.request('GET', this.repoUrl() + '/commits/' + encodeURIComponent(value))) ?? {};
    const commit = asRecord(data.commit) ?? {};
    const author = asRecord(commit.author) ?? {};
    const committer = asRecord(commit.committer) ?? {};
    const topAuthor = asRecord(data.author) ?? {};
    const sha = typeof data.sha === 'string' ? data.sha : '';
    const parents: string[] = [];
    if (Array.isArray(data.parents)) {
      for (const parent of data.parents) {
        const record = asRecord(parent);
        if (record && typeof record.sha === 'string' && record.sha !== '') parents.push(record.sha);
      }
    }
    const files: CommitDetailFile[] = [];
    if (Array.isArray(data.files)) {
      for (const rawFile of data.files) {
        const file = asRecord(rawFile);
        if (!file) continue;
        const mapped: CommitDetailFile = {
          filename: typeof file.filename === 'string' ? file.filename : '',
          status: normalizeCommitFileStatus(file.status),
          additions: countField(file.additions),
          deletions: countField(file.deletions),
          changes: countField(file.changes),
        };
        if (typeof file.previous_filename === 'string' && file.previous_filename !== '') {
          mapped.previousFilename = file.previous_filename;
        }
        if (typeof file.patch === 'string') mapped.patch = file.patch;
        files.push(mapped);
      }
    }
    return {
      sha,
      message: typeof commit.message === 'string' ? commit.message : '',
      authorName: typeof author.name === 'string' ? author.name : '',
      authorLogin: typeof topAuthor.login === 'string' ? topAuthor.login : '',
      date:
        typeof committer.date === 'string'
          ? committer.date
          : typeof author.date === 'string'
            ? author.date
            : '',
      htmlUrl:
        typeof data.html_url === 'string' ? data.html_url : sha ? this.commitUrl(sha) : '',
      parents,
      files,
    };
  }

  /** Login and optional display name of the token's user. */
  async getAuthenticatedUser(): Promise<{ login: string; name?: string }> {
    const data = asRecord(await this.request('GET', this.baseUrl + '/user')) ?? {};
    const user: { login: string; name?: string } = {
      login: typeof data.login === 'string' ? data.login : '',
    };
    if (typeof data.name === 'string' && data.name !== '') user.name = data.name;
    return user;
  }

  /* ---------------------------------------------------------------- actions */

  async listWorkflows(): Promise<WorkflowInfo[]> {
    const data = await this.request('GET', this.repoUrl() + '/actions/workflows');
    const workflows: WorkflowInfo[] = [];
    for (const item of responseItems(data, 'workflows')) {
      const workflow = mapWorkflow(item);
      if (workflow) workflows.push(workflow);
    }
    return workflows;
  }

  async listWorkflowRuns(
    options: {
      workflowId?: number | string;
      branch?: string;
      event?: string;
      perPage?: number;
      page?: number;
    } = {}
  ): Promise<WorkflowRunInfo[]> {
    const workflowId = options.workflowId;
    const hasWorkflowId =
      (typeof workflowId === 'number' && Number.isFinite(workflowId)) ||
      (typeof workflowId === 'string' && workflowId.trim() !== '');
    let path = '/actions/runs';
    if (hasWorkflowId) {
      path = '/actions/workflows/' + encodeURIComponent(String(workflowId).trim()) + '/runs';
    }
    const params: string[] = [];
    const branch = typeof options.branch === 'string' ? options.branch.trim() : '';
    if (branch) params.push('branch=' + encodeURIComponent(branch));
    const event = typeof options.event === 'string' ? options.event.trim() : '';
    if (event) params.push('event=' + encodeURIComponent(event));
    if (typeof options.perPage === 'number' && Number.isFinite(options.perPage)) {
      const perPage = Math.max(1, Math.min(100, Math.floor(options.perPage)));
      params.push('per_page=' + String(perPage));
    }
    if (typeof options.page === 'number' && Number.isFinite(options.page)) {
      const page = Math.floor(options.page);
      if (page > 1) params.push('page=' + String(page));
    }
    const url = this.repoUrl() + path + (params.length ? '?' + params.join('&') : '');
    const data = await this.request('GET', url);
    const runs: WorkflowRunInfo[] = [];
    for (const item of responseItems(data, 'workflow_runs')) {
      const run = mapWorkflowRun(item);
      if (run) runs.push(run);
    }
    return runs;
  }

  async getWorkflowRun(runId: number | string): Promise<WorkflowRunInfo> {
    const id = requireId(runId, 'A workflow run id');
    const data = await this.request('GET', this.repoUrl() + '/actions/runs/' + encodeURIComponent(id));
    const run = mapWorkflowRun(data);
    if (!run) throw new GitHubError('validation', 200, 'GitHub did not return workflow run details.');
    return run;
  }

  async listWorkflowRunJobs(runId: number | string): Promise<WorkflowJobInfo[]> {
    const id = requireId(runId, 'A workflow run id');
    const data = await this.request(
      'GET',
      this.repoUrl() + '/actions/runs/' + encodeURIComponent(id) + '/jobs'
    );
    const jobs: WorkflowJobInfo[] = [];
    for (const item of responseItems(data, 'jobs')) {
      const job = mapWorkflowJob(item);
      if (job) jobs.push(job);
    }
    return jobs;
  }

  async dispatchWorkflow(
    workflowId: number | string,
    ref: string,
    inputs?: Record<string, string>
  ): Promise<void> {
    const id = requireId(workflowId, 'A workflow id');
    const targetRef = requireRef(ref);
    const payload: { ref: string; inputs?: Record<string, string> } = { ref: targetRef };
    if (inputs !== undefined) {
      const record = asRecord(inputs);
      if (!record) throw new GitHubError('validation', 0, 'Workflow inputs must be an object of strings.');
      const normalized: Record<string, string> = {};
      for (const [key, value] of Object.entries(record)) {
        if (typeof value !== 'string') {
          throw new GitHubError('validation', 0, 'Workflow input ' + key + ' must be a string.');
        }
        normalized[key] = value;
      }
      payload.inputs = normalized;
    }
    await this.request(
      'POST',
      this.repoUrl() + '/actions/workflows/' + encodeURIComponent(id) + '/dispatches',
      payload
    );
  }

  async rerunWorkflow(runId: number | string): Promise<void> {
    const id = requireId(runId, 'A workflow run id');
    await this.request('POST', this.repoUrl() + '/actions/runs/' + encodeURIComponent(id) + '/rerun');
  }

  async cancelWorkflowRun(runId: number | string): Promise<void> {
    const id = requireId(runId, 'A workflow run id');
    await this.request('POST', this.repoUrl() + '/actions/runs/' + encodeURIComponent(id) + '/cancel');
  }

  /* ------------------------------------------------- deployments & pages */

  async listDeployments(options: { environment?: string; perPage?: number } = {}): Promise<DeploymentInfo[]> {
    const requested =
      typeof options.perPage === 'number' && Number.isFinite(options.perPage) ? Math.floor(options.perPage) : 10;
    const perPage = Math.max(1, Math.min(30, requested));
    let url = this.repoUrl() + '/deployments?per_page=' + String(perPage);
    const environment = typeof options.environment === 'string' ? options.environment.trim() : '';
    if (environment) url += '&environment=' + encodeURIComponent(environment);
    const data = await this.request('GET', url);
    if (!Array.isArray(data)) return [];
    const deployments: DeploymentInfo[] = [];
    for (const item of data) {
      const deployment = asRecord(item);
      if (!deployment) continue;
      const id =
        typeof deployment.id === 'number' && Number.isFinite(deployment.id) ? deployment.id : null;
      if (id === null) continue;
      const creator = asRecord(deployment.creator) ?? {};
      const payload = asRecord(deployment.payload) ?? {};
      let statuses: DeploymentStatusInfo[] = [];
      try {
        statuses = await this.listDeploymentStatuses(id);
      } catch {
        statuses = [];
      }
      const latest = latestDeploymentStatus(statuses);
      deployments.push({
        id,
        environment: typeof deployment.environment === 'string' ? deployment.environment : '',
        ref: typeof deployment.ref === 'string' ? deployment.ref : '',
        sha: typeof deployment.sha === 'string' ? deployment.sha : '',
        creator: typeof creator.login === 'string' ? creator.login : '',
        createdAt: typeof deployment.created_at === 'string' ? deployment.created_at : '',
        updatedAt: typeof deployment.updated_at === 'string' ? deployment.updated_at : '',
        description:
          typeof deployment.description === 'string'
            ? deployment.description
            : typeof payload.description === 'string'
              ? payload.description
              : '',
        latestState: latest ? latest.state : '',
        latestDescription: latest ? latest.description : '',
        environmentUrl: latest ? latest.environmentUrl : '',
        statuses,
      });
    }
    return deployments;
  }

  async listDeploymentStatuses(id: number | string): Promise<DeploymentStatusInfo[]> {
    const value = requireId(id, 'A deployment id');
    const data = await this.request(
      'GET',
      this.repoUrl() + '/deployments/' + encodeURIComponent(value) + '/statuses?per_page=10'
    );
    if (!Array.isArray(data)) return [];
    const statuses: DeploymentStatusInfo[] = [];
    for (const item of data) {
      const status = mapDeploymentStatus(item);
      if (status) statuses.push(status);
    }
    return statuses;
  }

  async getPagesInfo(): Promise<PagesInfo | null> {
    let data: unknown;
    try {
      data = await this.request('GET', this.repoUrl() + '/pages');
    } catch (error) {
      if (error instanceof GitHubError && error.kind === 'not_found') return null;
      throw error;
    }
    const pages = asRecord(data) ?? {};
    const info: PagesInfo = {};
    if (typeof pages.html_url === 'string') info.htmlUrl = pages.html_url;
    if (typeof pages.status === 'string') info.status = pages.status;
    if (typeof pages.cname === 'string') info.cname = pages.cname;
    if (typeof pages.build_type === 'string') info.buildType = pages.build_type;
    const source = asRecord(pages.source) ?? {};
    if (typeof source.branch === 'string') info.sourceBranch = source.branch;
    if (typeof source.path === 'string') info.sourcePath = source.path;
    return info;
  }

  async getLatestPagesBuild(): Promise<PagesBuildInfo | null> {
    let data: unknown;
    try {
      data = await this.request('GET', this.repoUrl() + '/pages/builds/latest');
    } catch (error) {
      if (error instanceof GitHubError && error.kind === 'not_found') return null;
      throw error;
    }
    const build = asRecord(data) ?? {};
    const errorInfo = asRecord(build.error) ?? {};
    const info: PagesBuildInfo = {
      status: typeof build.status === 'string' ? build.status : '',
      errorMessage: typeof errorInfo.message === 'string' ? errorInfo.message : '',
      commit: typeof build.commit === 'string' ? build.commit : '',
      createdAt: typeof build.created_at === 'string' ? build.created_at : '',
      updatedAt: typeof build.updated_at === 'string' ? build.updated_at : '',
      duration: typeof build.duration === 'number' && Number.isFinite(build.duration) ? build.duration : 0,
    };
    if (typeof build.url === 'string' && build.url !== '') info.url = build.url;
    return info;
  }

  /* ------------------------------------------------ pulls & branches */

  async listPullRequests(
    options: { state?: 'open' | 'closed' | 'all'; perPage?: number; page?: number } = {}
  ): Promise<PullRequestInfo[]> {
    const params: string[] = [];
    if (options.state !== undefined) {
      if (options.state !== 'open' && options.state !== 'closed' && options.state !== 'all') {
        throw new GitHubError('validation', 0, 'Pull request state must be open, closed or all.');
      }
      params.push('state=' + options.state);
    }
    if (typeof options.perPage === 'number' && Number.isFinite(options.perPage)) {
      const perPage = Math.max(1, Math.min(100, Math.floor(options.perPage)));
      params.push('per_page=' + String(perPage));
    }
    if (typeof options.page === 'number' && Number.isFinite(options.page)) {
      const page = Math.floor(options.page);
      if (page > 1) params.push('page=' + String(page));
    }
    const url = this.repoUrl() + '/pulls' + (params.length ? '?' + params.join('&') : '');
    const data = await this.request('GET', url);
    if (!Array.isArray(data)) return [];
    const pulls: PullRequestInfo[] = [];
    for (const item of data) {
      const pull = mapPullRequest(item);
      if (pull) pulls.push(pull);
    }
    return pulls;
  }

  async createPullRequest(request: {
    title: string;
    head: string;
    base?: string;
    body?: string;
    draft?: boolean;
  }): Promise<PullRequestInfo> {
    const title = typeof request.title === 'string' ? request.title.trim() : '';
    if (!title) throw new GitHubError('validation', 0, 'A pull request title is required.');
    if (typeof request.head !== 'string' || request.head.trim() === '') {
      throw new GitHubError('validation', 0, 'A pull request head branch is required.');
    }
    const head = request.head.trim();
    if (CONTROL_CHARS.test(head)) {
      throw new GitHubError('validation', 0, 'A pull request head branch may not contain control characters.');
    }
    let base = this.branch;
    if (request.base !== undefined) {
      if (typeof request.base !== 'string' || request.base.trim() === '') {
        throw new GitHubError('validation', 0, 'A pull request base branch is invalid.');
      }
      base = request.base.trim();
      if (CONTROL_CHARS.test(base)) {
        throw new GitHubError('validation', 0, 'A pull request base branch may not contain control characters.');
      }
    }
    const payload: { title: string; head: string; base: string; body?: string; draft?: boolean } = {
      title,
      head,
      base,
    };
    if (request.body !== undefined) {
      if (typeof request.body !== 'string') {
        throw new GitHubError('validation', 0, 'A pull request body must be a string.');
      }
      payload.body = request.body;
    }
    if (request.draft !== undefined) {
      if (typeof request.draft !== 'boolean') {
        throw new GitHubError('validation', 0, 'A pull request draft flag must be a boolean.');
      }
      payload.draft = request.draft;
    }
    const data = await this.request('POST', this.repoUrl() + '/pulls', payload);
    const pull = mapPullRequest(data);
    if (!pull) throw new GitHubError('validation', 200, 'GitHub did not return pull request details.');
    return pull;
  }

  async createBranchRef(branchName: string, sha: string): Promise<{ ref: string; sha: string }> {
    const name = assertBranchName(branchName);
    if (typeof sha !== 'string' || sha.trim() === '') {
      throw new GitHubError('validation', 0, 'A commit sha is required to create a branch.');
    }
    const commitSha = sha.trim();
    if (CONTROL_CHARS.test(commitSha) || /\s/.test(commitSha)) {
      throw new GitHubError('validation', 0, 'A commit sha may not contain whitespace or control characters.');
    }
    const data = await this.request('POST', this.repoUrl() + '/git/refs', {
      ref: 'refs/heads/' + name,
      sha: commitSha,
    });
    const record = asRecord(data) ?? {};
    const ref =
      typeof record.ref === 'string' && record.ref !== '' ? record.ref : 'refs/heads/' + name;
    const resultSha = this.requireSha(record.object ?? record, 'the new branch ref');
    return { ref, sha: resultSha };
  }

  /* ------------------------------------------------------------ internals */

  repoUrl(): string {
    return this.baseUrl + '/repos/' + encodePath(this.repo);
  }

  contentsUrl(path: string, ref: string = this.branch): string {
    const encoded = encodePath(path);
    return this.repoUrl() + '/contents' + (encoded ? '/' + encoded : '') + '?ref=' + encodeURIComponent(ref);
  }

  commitUrl(sha: string): string {
    return 'https://github.com/' + this.repo + '/commit/' + sha;
  }

  async request(method: string, url: string, payload?: unknown): Promise<any> {
    const headers: Record<string, string> = {
      Authorization: 'Bearer ' + this.token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
    };
    const init: RequestInit = { method, headers, cache: 'no-store' };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(payload);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, init);
    } catch (error) {
      throw new GitHubError(
        'network',
        0,
        this.scrub('Network request to GitHub failed: ' + errorMessage(error))
      );
    }

    let data: any = null;
    if (response.status !== 204) {
      try {
        data = await response.json();
      } catch {
        data = null;
      }
    }
    if (!response.ok) throw this.httpError(response.status, data);
    return data;
  }

  /** GET a Contents API entry, or null when the path does not exist. */
  async readContents(path: string): Promise<any | null> {
    try {
      return await this.request('GET', this.contentsUrl(path));
    } catch (error) {
      if (error instanceof GitHubError && error.kind === 'not_found') return null;
      throw error;
    }
  }

  /** GET a Contents API entry at an explicit ref, or null when the path does not exist. */
  async readContentsAt(path: string, ref: string): Promise<any | null> {
    const targetRef = requireRef(ref);
    try {
      return await this.request('GET', this.contentsUrl(path, targetRef));
    } catch (error) {
      if (error instanceof GitHubError && error.kind === 'not_found') return null;
      throw error;
    }
  }

  /** Blob sha for a path, or null when it does not exist. */
  async remoteSha(path: string): Promise<string | null> {
    const data = await this.readContents(path);
    const entry = asRecord(data);
    return entry && typeof entry.sha === 'string' ? entry.sha : null;
  }

  /** Blob sha for a path at an explicit ref, or null when it does not exist. */
  async remoteShaAt(path: string, ref: string): Promise<string | null> {
    const data = await this.readContentsAt(path, ref);
    const entry = asRecord(data);
    return entry && typeof entry.sha === 'string' ? entry.sha : null;
  }

  requireSha(value: unknown, what: string): string {
    const record = asRecord(value);
    if (!record || typeof record.sha !== 'string' || record.sha === '') {
      throw new GitHubError('server', 0, 'GitHub did not return a sha for ' + what + '.');
    }
    return record.sha;
  }

  httpError(status: number, data: unknown): GitHubError {
    const kind = kindForStatus(status);
    let message: string;
    if (kind === 'auth') {
      message = 'GitHub rejected the token (401). Check that it is current and has Contents access.';
    } else if (kind === 'forbidden') {
      message = 'GitHub refused the request (403). The token may be missing a permission.';
    } else if (kind === 'not_found') {
      message = 'GitHub could not find that resource (404).';
    } else if (kind === 'conflict') {
      message = 'GitHub reported a conflict (' + status + '). Reload and try again.';
    } else if (kind === 'rate_limit') {
      message = 'GitHub rate limit reached (429). Wait a moment and try again.';
    } else if (kind === 'server') {
      message = 'GitHub returned a server error (' + status + '). Try again shortly.';
    } else {
      message = 'GitHub rejected the request (' + status + ').';
    }
    const detail = this.errorDetail(data);
    if (detail) message += ' ' + detail;
    return new GitHubError(kind, status, this.scrub(message));
  }

  errorDetail(data: unknown): string {
    const body = asRecord(data);
    if (!body) return '';
    const parts: string[] = [];
    if (typeof body.message === 'string' && body.message.trim()) parts.push(body.message.trim());
    const errors = Array.isArray(body.errors) ? body.errors : [];
    for (const item of errors) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).message === 'string') {
        parts.push(String((item as Record<string, unknown>).message));
      }
    }
    return parts.join(' ');
  }

  /** Defensive: no message can ever echo the token. */
  scrub(message: string): string {
    if (!this.token) return message;
    const redacted = message.split(this.token).join('[redacted]');
    return redacted.split('Bearer ' + this.token).join('Bearer [redacted]');
  }
}

/**
 * Validate a path that will be written to the repository.
 *
 * GitHub treats these strings as paths, so traversal, absolute paths and
 * control characters are rejected rather than encoded. The path is returned
 * unchanged so callers can compare it with the value they supplied.
 */
export function assertRepoPath(path: string): string {
  if (typeof path !== 'string' || path.length === 0) {
    throw new GitHubError('validation', 0, 'A repository path is required.');
  }
  if (path.length > MAX_PATH_LENGTH) {
    throw new GitHubError('validation', 0, 'Repository paths may not be longer than ' + MAX_PATH_LENGTH + ' characters.');
  }
  if (path.startsWith('/')) {
    throw new GitHubError('validation', 0, 'Repository paths must be relative, not absolute: ' + path);
  }
  if (path.includes('\\')) {
    throw new GitHubError('validation', 0, 'Repository paths must use forward slashes: ' + path);
  }
  if (CONTROL_CHARS.test(path)) {
    throw new GitHubError('validation', 0, 'Repository paths may not contain control characters.');
  }
  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '') {
      throw new GitHubError('validation', 0, 'Repository paths may not contain empty segments: ' + path);
    }
    if (segment === '.' || segment === '..') {
      throw new GitHubError('validation', 0, 'Repository paths may not contain \'.\' or \'..\' segments: ' + path);
    }
  }
  return path;
}

/** http(s) URLs and protocol-relative URLs are external references. */
export function isExternalUrl(value: string): boolean {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return /^https?:\/\//i.test(text) || text.startsWith('//');
}

/**
 * Resolve an image src from a page to a repository path.
 *
 * Only repo-relative paths are allowed: external, data, protocol-relative and
 * root-relative URLs return null, as does anything that walks above the repo
 * root. The result always uses forward slashes.
 */
export function repoPathForAsset(pagePath: string, src: string): string | null {
  if (typeof pagePath !== 'string' || typeof src !== 'string') return null;
  const raw = src.trim().replace(/\\/g, '/');
  if (!raw) return null;
  if (isExternalUrl(raw)) return null;
  if (raw.startsWith('/')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  if (CONTROL_CHARS.test(raw)) return null;

  const withoutSuffix = raw.split('#')[0].split('?')[0];
  if (!withoutSuffix) return null;

  const stack: string[] = [];
  const directory = pagePath.replace(/\\/g, '/').split('/');
  directory.pop();
  for (const segment of directory) {
    if (segment === '' || segment === '.') continue;
    stack.push(segment);
  }

  for (const segment of withoutSuffix.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(segment);
  }

  if (stack.length === 0) return null;
  try {
    return assertRepoPath(stack.join('/'));
  } catch {
    return null;
  }
}

