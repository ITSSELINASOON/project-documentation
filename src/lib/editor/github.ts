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

export class GitHubError extends Error {
  readonly status: number;
  readonly kind: GitHubErrorKind;

  constructor(kind: GitHubErrorKind, status: number, message: string) {
    super(message);
    this.name = 'GitHubError';
    this.kind = kind;
    this.status = status;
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
}

export interface CommitSummary {
  sha: string;
  message: string;
  date: string;
  author: string;
  htmlUrl: string;
}

const DEFAULT_BASE_URL = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const MAX_PATH_LENGTH = 300;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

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
    const data = await this.readContents(path);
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

  /** Raw base64 payload and size of a binary file, or null when it is absent. */
  async readBinary(path: string): Promise<RepoBlob | null> {
    const data = await this.readContents(path);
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
  async listCommits(options: { limit?: number; path?: string } = {}): Promise<CommitSummary[]> {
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

  /* ------------------------------------------------------------ internals */

  repoUrl(): string {
    return this.baseUrl + '/repos/' + encodePath(this.repo);
  }

  contentsUrl(path: string): string {
    const encoded = encodePath(path);
    return this.repoUrl() + '/contents' + (encoded ? '/' + encoded : '') + '?ref=' + encodeURIComponent(this.branch);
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

  /** Blob sha for a path, or null when it does not exist. */
  async remoteSha(path: string): Promise<string | null> {
    const data = await this.readContents(path);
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

