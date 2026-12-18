/*
 * Repository-backed JSON store for CMS configuration.
 *
 * Templates, snippets, reusable blocks, redirects, folder metadata,
 * collaboration, automation and schedule files live in `.docs-cms/*.json` in
 * the repository, so every change is a normal guarded GitHub commit with a
 * pinned branch head and expected blob SHA. No extra database is introduced.
 */
import { GitHubClient, GitHubError, type CommitFile, type CommitResult } from '../editor/github.ts';

export interface JsonRead<T> {
  data: T;
  sha: string | null;
  exists: boolean;
}

export interface UpdateResult<T> {
  data: T;
  result?: CommitResult;
  attempts: number;
}

export type JsonValidator<T> = (value: unknown) => T;

/** Validate a versioned envelope with an array property; throws a clear error when corrupt. */
export function validateEnvelope<T extends { version: number }>(value: unknown, label: string): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' must be a JSON object.');
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) {
    throw new Error(label + ' has an unsupported version (expected 1).');
  }
  return record as unknown as T;
}

export function stringifyJson(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

export class CmsStore {
  readonly client: GitHubClient;

  constructor(client: GitHubClient) {
    this.client = client;
  }

  /**
   * Read a JSON file. Missing files return the fallback with sha null. Existing
   * but malformed files throw instead of being silently overwritten.
   */
  async readJson<T>(path: string, fallback: T, validate: JsonValidator<T>): Promise<JsonRead<T>> {
    const file = await this.client.readText(path);
    if (!file) return { data: fallback, sha: null, exists: false };
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text);
    } catch {
      throw new Error(path + ' contains invalid JSON. Fix the file before editing it in the console.');
    }
    try {
      return { data: validate(parsed), sha: file.sha, exists: true };
    } catch (err) {
      throw new Error(path + ' could not be loaded: ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  /** Write a prepared JSON document with expected blob SHA and pinned branch head. */
  async writeJson<T>(
    path: string,
    data: T,
    options: { message: string; expectedSha: string | null; expectedHeadSha?: string }
  ): Promise<CommitResult> {
    const head = options.expectedHeadSha ?? (await this.client.resolveHead());
    return this.client.commitFiles({
      message: options.message,
      files: [{ path, content: stringifyJson(data) }],
      expectedShas: { [path]: options.expectedSha },
      expectedHeadSha: head,
    });
  }

  /**
   * Read-modify-write a JSON file against a head pinned before the read. On a
   * conflict the whole preparation is retried once (or more) against fresh
   * state, unless the caller pinned an explicit expectedHeadSha.
   */
  async updateJson<T>(
    path: string,
    fallback: T,
    validate: JsonValidator<T>,
    update: (current: T, context: { sha: string | null; attempt: number }) => { next: T; message: string } | null,
    options: { expectedHeadSha?: string; maxAttempts?: number } = {}
  ): Promise<UpdateResult<T>> {
    const maxAttempts = Math.max(1, Math.min(3, options.maxAttempts ?? 2));
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const head = options.expectedHeadSha ?? (await this.client.resolveHead());
      const current = await this.readJson(path, fallback, validate);
      const change = update(current.data, { sha: current.sha, attempt });
      if (!change) return { data: current.data, attempts: attempt };
      try {
        const result = await this.writeJson(path, change.next, {
          message: change.message,
          expectedSha: current.sha,
          expectedHeadSha: head,
        });
        return { data: change.next, result, attempts: attempt };
      } catch (err) {
        lastError = err;
        const retryable =
          err instanceof GitHubError && err.kind === 'conflict' && !options.expectedHeadSha && attempt < maxAttempts;
        if (!retryable) throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('The update could not be committed.');
  }
}

export interface PreparedFile {
  path: string;
  content: string | Uint8Array | { base64: string };
  encoding?: 'utf-8' | 'base64';
}

export interface PreparedCommitOptions {
  message: string;
  files?: PreparedFile[];
  deletions?: string[];
  /** Expected blob SHA per touched path (null for new files). */
  expectedShas: Record<string, string | null>;
  /**
   * Branch head resolved when the operation was prepared. When omitted the head
   * is read immediately before committing and pinned for that commit.
   */
  expectedHeadSha?: string;
}

/**
 * Thin coordinator around the single safe commit path. Every CMS mutation
 * should call this (or CmsStore) rather than constructing GitHub requests.
 */
export async function commitPrepared(
  client: GitHubClient,
  options: PreparedCommitOptions
): Promise<CommitResult> {
  const head = options.expectedHeadSha ?? (await client.resolveHead());
  const files: CommitFile[] = (options.files ?? []).map((file) => ({
    path: file.path,
    content: file.content,
    ...(file.encoding ? { encoding: file.encoding } : {}),
  }));
  return client.commitFiles({
    message: options.message,
    files,
    deletions: options.deletions ?? [],
    expectedShas: options.expectedShas,
    expectedHeadSha: head,
  });
}
