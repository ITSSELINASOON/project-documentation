import test from 'node:test';
import assert from 'node:assert/strict';
import {
  draftHasRemoteChanges,
  draftKey,
  draftIsRedundant,
  readDraft,
  writeDraft,
  type DraftStorage,
  type LocalDraft,
} from '../src/lib/console/drafts.ts';
import { buildDraftConflictModel } from '../src/scripts/console/conflict-view.ts';
import { prepareResolvedDraftContent } from '../src/lib/console/draft-resolution.ts';

function memoryStorage(): DraftStorage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

const baseDraft: Omit<LocalDraft, 'version'> = {
  repo: 'owner/repo',
  branch: 'main',
  path: 'src/content/docs/p/index.mdx',
  baseSha: 'base-sha',
  baseContent: '---\ntitle: Base\n---\n\nOriginal body.\n',
  content: '---\ntitle: Local\n---\n\nOriginal body.\n',
  updatedAt: 100,
  pending: [],
};

test('drafts persist the original base content while remaining compatible with legacy drafts', () => {
  const storage = memoryStorage();
  assert.equal(writeDraft(storage, baseDraft).ok, true);
  const stored = readDraft(storage, 'owner/repo', 'main', baseDraft.path);
  assert.ok(stored);
  assert.equal(stored.baseContent, baseDraft.baseContent);
  assert.equal(stored.baseSha, 'base-sha');
  assert.equal(stored.content, baseDraft.content);

  // A Phase 4 draft without baseContent still parses, so the console can fetch
  // the base blob from GitHub or fall back to manual resolution.
  const legacy = { ...baseDraft, version: 1 as const };
  delete legacy.baseContent;
  storage.setItem(draftKey('owner/repo', 'main', 'legacy.mdx'), JSON.stringify({ ...legacy, path: 'legacy.mdx' }));
  const readLegacy = readDraft(storage, 'owner/repo', 'main', 'legacy.mdx');
  assert.ok(readLegacy);
  assert.equal(readLegacy.baseContent, undefined);
});

test('remote change detection compares the draft base SHA with the loaded remote SHA', () => {
  const draft: LocalDraft = { ...baseDraft, version: 1 };
  assert.equal(draftHasRemoteChanges(draft, 'base-sha'), false);
  assert.equal(draftHasRemoteChanges(draft, 'new-sha'), true);
  assert.equal(draftHasRemoteChanges(draft, null), true);
  const newPage: LocalDraft = { ...draft, baseSha: null, baseContent: '' };
  assert.equal(draftHasRemoteChanges(newPage, null), false);
  assert.equal(draftHasRemoteChanges(newPage, 'remote-created-sha'), true);
});

test('conflict model builds a clean three-way merge when local and remote edit different sections', () => {
  const draft: LocalDraft = { ...baseDraft, version: 1 };
  const remote = '---\ntitle: Base\n---\n\nOriginal body.\n\nRemote addition.\n';
  const model = buildDraftConflictModel(draft, remote, 'remote-sha', draft.baseContent ?? null, 'Dec 18, 10:00');
  assert.ok(model.merge);
  assert.equal(model.merge.clean, true);
  assert.equal(model.merge.conflicts.length, 0);
  assert.match(model.mergedText, /title: Local/);
  assert.match(model.mergedText, /Remote addition\./);
  assert.equal(model.remoteSha, 'remote-sha');
  assert.equal(model.savedAtLabel, 'Dec 18, 10:00');
  assert.equal(draftIsRedundant({ ...draft, content: remote }, remote), true);
});

test('conflict model reports overlapping edits and keeps remote/local versions available', () => {
  const draft: LocalDraft = { ...baseDraft, version: 1 };
  const remote = '---\ntitle: Remote\n---\n\nOriginal body.\n';
  const model = buildDraftConflictModel(draft, remote, 'remote-sha', draft.baseContent ?? null, 'now');
  assert.ok(model.merge);
  assert.equal(model.merge.clean, false);
  assert.equal(model.merge.conflicts.length, 1);
  assert.match(model.mergedText, /<<<<<<< LOCAL/);
  assert.match(model.mergedText, /=======/);
  assert.match(model.mergedText, />>>>>>> REMOTE/);
  assert.equal(model.localText, draft.content);
  assert.equal(model.remoteText, remote);
});

test('conflict model falls back to manual mode when the original base is unavailable', () => {
  const draft: LocalDraft = { ...baseDraft, version: 1 };
  const remote = '---\ntitle: Remote\n---\n\nOriginal body.\n';
  const model = buildDraftConflictModel(draft, remote, 'remote-sha', null, 'now');
  assert.equal(model.merge, null);
  assert.equal(model.baseText, null);
  assert.equal(model.mergedText, draft.content, 'manual merge starts from the local draft');
});

test('resolved draft preparation preserves CRLF/LF and blocks invalid or empty merged results', () => {
  const candidate = '---\ntitle: Merged\n---\n\nMerged body.\n';
  const crlfRemote = '---\r\ntitle: Remote\r\n---\r\n\r\nRemote body.\r\n';
  const crlf = prepareResolvedDraftContent(candidate, crlfRemote, 'lf');
  assert.equal(crlf.eol, 'crlf');
  assert.equal(crlf.raw, '---\r\ntitle: Merged\r\n---\r\n\r\nMerged body.\r\n');
  assert.equal(crlf.parsed.meta.title, 'Merged');
  assert.equal(crlf.parsed.raw, crlf.raw);

  const lfRemote = '---\ntitle: Remote\n---\n\nRemote body.\n';
  const lf = prepareResolvedDraftContent(candidate, lfRemote, 'crlf');
  assert.equal(lf.eol, 'lf');
  assert.equal(lf.raw, candidate);
  // Single-line remote text keeps the page's recorded fallback line ending.
  assert.equal(prepareResolvedDraftContent('---\ntitle: X\n---\n', 'single line', 'crlf').eol, 'crlf');

  assert.throws(
    () => prepareResolvedDraftContent('---\ntitle: [unclosed\n---\n\nBody\n', lfRemote, 'lf'),
    /not valid/i
  );
  assert.throws(() => prepareResolvedDraftContent('', lfRemote, 'lf'), /validation errors/i);
});
