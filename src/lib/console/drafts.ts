/*
 * Local draft persistence for the console editor.
 *
 * Drafts live in browser storage only and are completely separate from GitHub
 * commits and the published site. They preserve unsaved page source and staged
 * image uploads per repository/branch/path so a refresh does not lose work; a
 * draft records the remote SHA it was based on so the editor can flag remote
 * changes instead of overwriting a newer committed file.
 */
export interface DraftStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DraftPendingImage {
  src: string;
  repoPath: string;
  base64: string;
  type: string;
  bytes: number;
  alt: string;
  title: string | null;
  caption: string | null;
  width: number | null;
}

export interface LocalDraft {
  version: 1;
  repo: string;
  branch: string;
  path: string;
  /** Remote blob SHA the draft was based on; null for an uncommitted new page. */
  baseSha: string | null;
  /**
   * Complete remote page source the draft started from (original EOL). Added in
   * Phase 5 for three-way merge/conflict resolution. Older drafts omit it; the
   * console can recover the base from GitHub using baseSha when possible.
   */
  baseContent?: string;
  /** Complete page source (frontmatter + body) as last edited locally. */
  content: string;
  updatedAt: number;
  pending: DraftPendingImage[];
}

export const DRAFT_PREFIX = 'vw.docs.draft:';
export const MAX_DRAFTS = 40;

export function draftKey(repo: string, branch: string, path: string): string {
  return DRAFT_PREFIX + encodeURIComponent(repo) + ':' + encodeURIComponent(branch) + ':' + encodeURIComponent(path);
}

function isDraft(value: unknown): value is LocalDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as Partial<LocalDraft>;
  return (
    draft.version === 1 &&
    typeof draft.repo === 'string' &&
    typeof draft.branch === 'string' &&
    typeof draft.path === 'string' &&
    (typeof draft.baseSha === 'string' || draft.baseSha === null) &&
    (draft.baseContent === undefined || typeof draft.baseContent === 'string') &&
    typeof draft.content === 'string' &&
    typeof draft.updatedAt === 'number' &&
    Array.isArray(draft.pending)
  );
}

export function readDraft(storage: DraftStorage, repo: string, branch: string, path: string): LocalDraft | null {
  try {
    const raw = storage.getItem(draftKey(repo, branch, path));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isDraft(parsed)) return null;
    if (parsed.repo !== repo || parsed.branch !== branch || parsed.path !== path) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface DraftWriteResult {
  ok: boolean;
  error?: string;
}

function writeRaw(storage: DraftStorage, draft: LocalDraft): void {
  storage.setItem(draftKey(draft.repo, draft.branch, draft.path), JSON.stringify(draft));
}

/** Save one draft, pruning older drafts for the same repository if storage is full. */
export function writeDraft(
  storage: DraftStorage,
  input: Omit<LocalDraft, 'version'> & { version?: 1 }
): DraftWriteResult {
  const draft: LocalDraft = { ...input, version: 1 };
  try {
    writeRaw(storage, draft);
    return { ok: true };
  } catch {
    // Quota is commonly exceeded by base64 images: drop the oldest other drafts and retry once.
    try {
      const others = listDrafts(storage, draft.repo, draft.branch)
        .filter((entry) => entry.path !== draft.path)
        .sort((a, b) => a.updatedAt - b.updatedAt);
      for (const entry of others) removeDraft(storage, entry.repo, entry.branch, entry.path);
      writeRaw(storage, draft);
      return { ok: true };
    } catch {
      return {
        ok: false,
        error: 'Local draft could not be saved: browser storage is full or unavailable. Uncommitted changes are still in this tab.',
      };
    }
  }
}

export function listDrafts(storage: DraftStorage, repo: string, branch: string): LocalDraft[] {
  const drafts: LocalDraft[] = [];
  try {
    const prefix = DRAFT_PREFIX + encodeURIComponent(repo) + ':' + encodeURIComponent(branch) + ':';
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key || !key.startsWith(prefix)) continue;
      try {
        const parsed: unknown = JSON.parse(storage.getItem(key) ?? '');
        if (isDraft(parsed) && parsed.repo === repo && parsed.branch === branch) drafts.push(parsed);
      } catch {
        /* skip corrupt entries */
      }
    }
  } catch {
    return [];
  }
  return drafts.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function removeDraft(storage: DraftStorage, repo: string, branch: string, path: string): void {
  try {
    storage.removeItem(draftKey(repo, branch, path));
  } catch {
    /* storage unavailable */
  }
}

/** Remove oldest drafts beyond `max` for one repository/branch. Returns number removed. */
export function pruneDrafts(storage: DraftStorage, repo: string, branch: string, max = MAX_DRAFTS): number {
  const drafts = listDrafts(storage, repo, branch);
  let removed = 0;
  for (const draft of drafts.slice(max)) {
    removeDraft(storage, draft.repo, draft.branch, draft.path);
    removed += 1;
  }
  return removed;
}

/** True when a draft has no local work relative to the loaded remote content. */
export function draftIsRedundant(draft: LocalDraft, remoteRaw: string): boolean {
  const normalise = (text: string) => text.replace(/\r\n/g, '\n');
  return draft.pending.length === 0 && normalise(draft.content) === normalise(remoteRaw);
}

/** True when the remote file SHA differs from the SHA the draft was based on. */
export function draftHasRemoteChanges(draft: LocalDraft, remoteSha: string | null): boolean {
  return (draft.baseSha ?? null) !== (remoteSha ?? null);
}
