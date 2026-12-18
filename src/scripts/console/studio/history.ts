/*
 * Studio module: Version history & recovery (Phase 6).
 *
 * Three views over real GitHub data:
 * - Pages: commit history for one document, side-by-side/unified diff of any
 *   two revisions (with word-level highlights and frontmatter changes), and
 *   restore through prepareRestorePlan -> ctx.confirm -> commitFiles (a new
 *   commit on top of the branch; history is never rewritten).
 * - Deleted documents: paginated scan of recent commits (25 per page, older pages
 *   loaded on request) for removed/renamed-away
 *   Markdown/MDX files, preview of the file at the deleting commit's parent and
 *   recovery to a non-colliding path as a new commit.
 * - Assets: commit history for an image, preview of any historical blob and
 *   restore of an older asset in a new commit.
 *
 * All repository text reaches the DOM through textContent / text nodes, never
 * innerHTML. DOM work only happens inside render() and is skipped after awaits
 * when the host has been disconnected.
 */
import type { StudioContext, StudioPageEntry, StudioSnapshot } from './types.ts';
import type { CommitDetails, CommitRequest, CommitSummary } from '../../../lib/editor/github.ts';
import {
  buildRestoreCommitRequest,
  buildRevisionComparison,
  compareFrontmatter,
  deletedScanPageState,
  extractRemovedFiles,
  mergeRemovedFiles,
  prepareAssetRestorePlan,
  prepareRecoveryPlan,
  prepareRestorePlan,
  suggestRecoveryPath,
  summarizeDeletedScan,
  type FrontmatterComparison,
  type RemovedFileEntry,
  type RevisionComparison,
  type WordDiffToken,
} from '../../../lib/cms/revisions.ts';
import { assertPermission, permissionDeniedMessage, studioErrorMessage } from './data.ts';
import {
  button,
  codeBlock,
  el,
  emptyState,
  errorState,
  field,
  formatBytes,
  formatDate,
  loadingState,
  moduleHeader,
  notice,
  panel,
  pill,
  selectInput,
  shortSha,
  textInput,
  type Tone,
} from './ui.ts';

const PAGE_COMMIT_LIMIT = 30;
const ASSET_COMMIT_LIMIT = 25;
const DELETED_SCAN_LIMIT = 25;
const DELETED_PREVIEW_LINES = 400;

type HistoryTab = 'pages' | 'deleted' | 'assets';

interface RestoreUiState {
  kind: 'idle' | 'busy' | 'info' | 'ok' | 'error';
  message: string;
  title?: string;
  commitSha?: string;
  commitUrl?: string;
  openPath?: string;
}

interface PageState {
  path: string | null;
  items: CommitSummary[];
  loading: boolean;
  error: string;
  nextPage: number;
  hasMore: boolean;
}

interface AssetState {
  path: string;
  items: CommitSummary[];
  loading: boolean;
  error: string;
}

interface AssetPreviewState {
  path: string;
  sha: string;
  loading: boolean;
  error: string;
  base64: string;
  size: number;
  blobSha: string;
}

interface DeletedState {
  phase: 'idle' | 'scanning' | 'done' | 'error';
  items: RemovedFileEntry[];
  scanned: number;
  failed: number;
  error: string;
  errorSource: 'scan' | 'older' | null;
  selectedPath: string | null;
  nextPage: number;
  hasMore: boolean;
  complete: boolean;
}

interface DeletedPreviewState {
  path: string;
  parentSha: string;
  text: string;
  loading: boolean;
  error: string;
}

/* ------------------------------------------------------------ pure helpers */

/** Toggle visibility with an inline display rule so author CSS (display:flex/grid) cannot override it. */
function setVisible(node: HTMLElement, visible: boolean): void {
  node.hidden = !visible;
  node.style.display = visible ? '' : 'none';
}

function firstLine(message: string): string {
  const line = (message || '')
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part !== '');
  return line ?? '(no commit message)';
}

function externalLink(href: string, label: string): HTMLElement {
  return el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: label });
}

/** Local MIME lookup by asset extension (includes SVG, which the snapshot scanner lists). */
function assetMime(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'avif':
      return 'image/avif';
    case 'svg':
      return 'image/svg+xml';
    default:
      return 'application/octet-stream';
  }
}

function toneForUi(kind: RestoreUiState['kind']): Tone {
  return kind === 'error' ? 'err' : kind === 'ok' ? 'ok' : 'info';
}

function wordMaps(comparison: RevisionComparison): {
  removed: Map<number, WordDiffToken[]>;
  added: Map<number, WordDiffToken[]>;
} {
  const removed = new Map<number, WordDiffToken[]>();
  const added = new Map<number, WordDiffToken[]>();
  for (const change of comparison.wordChanges) {
    removed.set(
      change.baseLine,
      change.tokens.filter((token) => token.type !== 'added')
    );
    added.set(
      change.currentLine,
      change.tokens.filter((token) => token.type !== 'removed')
    );
  }
  return { removed, added };
}

function appendWordTokens(parent: HTMLElement, tokens: WordDiffToken[]): void {
  for (const token of tokens) {
    if (!token.text) continue;
    if (token.type === 'equal') parent.append(document.createTextNode(token.text));
    else
      parent.append(
        el('span', {
          class: token.type === 'added' ? 'ad-word-added' : 'ad-word-removed',
          text: token.text,
        })
      );
  }
}

/** Side-by-side view built from comparison.sideBySide with word-level highlights on modified pairs. */
function buildSideBySideView(comparison: RevisionComparison, baseSha: string, targetSha: string): HTMLElement {
  const maps = wordMaps(comparison);
  const pane = (side: 'base' | 'target', sha: string): HTMLElement => {
    const isBase = side === 'base';
    const body = el('div', { class: 'ad-revision-pane-body' });
    for (const row of comparison.sideBySide) {
      const cell = isBase ? row.left : row.right;
      const rowClass =
        cell.type === 'removed'
          ? 'ad-revision-row is-removed'
          : cell.type === 'added'
            ? 'ad-revision-row is-added'
            : 'ad-revision-row';
      const lineNo = el('span', {
        class: 'ad-revision-line-no',
        text: cell.type === 'empty' ? '' : String(cell.line),
      });
      const text = el('span', { class: 'ad-revision-text' });
      if (cell.type !== 'empty') {
        const tokens = isBase ? maps.removed.get(cell.line) : maps.added.get(cell.line);
        if (tokens && tokens.length) appendWordTokens(text, tokens);
        else text.textContent = cell.text === '' ? ' ' : cell.text;
      }
      body.append(
        el(
          'div',
          { class: rowClass, style: 'grid-template-columns: 3.6rem minmax(0, 1fr)' },
          lineNo,
          text
        )
      );
    }
    if (!comparison.sideBySide.length) {
      body.append(
        el('p', {
          class: 'ad-studio-muted',
          style: 'padding:0.6rem;margin:0',
          text: 'Both revisions are empty.',
        })
      );
    }
    return el(
      'div',
      { class: 'ad-revision-pane' },
      el(
        'div',
        { class: 'ad-revision-pane-head' },
        el('strong', { text: isBase ? 'Base' : 'Target' }),
        el('span', { class: 'ad-studio-mono', text: shortSha(sha) })
      ),
      body
    );
  };
  return el(
    'div',
    { class: 'ad-revision-split', 'data-testid': 'history-diff-side' },
    pane('base', baseSha),
    pane('target', targetSha)
  );
}

/** Unified diff from comparison.unified (hunk headers + +/-/space rows) with word highlights. */
function buildUnifiedView(comparison: RevisionComparison, baseSha: string, targetSha: string): HTMLElement {
  const maps = wordMaps(comparison);
  const body = el('div', { class: 'ad-revision-diff-body', 'data-testid': 'history-diff-unified-body' });
  if (!comparison.unified.length) {
    body.append(
      el('p', {
        class: 'ad-studio-muted',
        style: 'padding:0.6rem;margin:0',
        text: 'No textual changes between these two revisions.',
      })
    );
  }
  for (const line of comparison.unified) {
    if (line.type === 'hunk') {
      body.append(
        el(
          'div',
          { class: 'ad-revision-row is-hunk' },
          el('span', { class: 'ad-revision-line-no' }),
          el('span', { class: 'ad-revision-line-no' }),
          el('span', { class: 'ad-revision-text', text: line.text + ' ' })
        )
      );
      continue;
    }
    const rowClass =
      line.type === 'added'
        ? 'ad-revision-row is-added'
        : line.type === 'removed'
          ? 'ad-revision-row is-removed'
          : 'ad-revision-row';
    const sign = line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' ';
    const baseNo = el('span', {
      class: 'ad-revision-line-no',
      text: line.baseLine === null ? '' : String(line.baseLine),
    });
    const curNo = el('span', {
      class: 'ad-revision-line-no',
      text: line.currentLine === null ? '' : String(line.currentLine),
    });
    const text = el('span', { class: 'ad-revision-text' });
    text.append(document.createTextNode(sign + ' '));
    const tokens =
      line.type === 'removed' && line.baseLine !== null
        ? maps.removed.get(line.baseLine)
        : line.type === 'added' && line.currentLine !== null
          ? maps.added.get(line.currentLine)
          : undefined;
    if (tokens && tokens.length) appendWordTokens(text, tokens);
    else text.append(document.createTextNode(line.text === '' ? ' ' : line.text));
    body.append(el('div', { class: rowClass }, baseNo, curNo, text));
  }
  const hunkCount = comparison.unified.filter((line) => line.type === 'hunk').length;
  return el(
    'div',
    { class: 'ad-revision-diff', 'data-testid': 'history-diff-unified' },
    el(
      'div',
      { class: 'ad-revision-diff-head' },
      el('span', { text: 'Unified diff' }),
      el('span', { class: 'ad-studio-mono', text: shortSha(baseSha) + ' -> ' + shortSha(targetSha) }),
      el('span', { text: hunkCount ? hunkCount + ' hunk' + (hunkCount === 1 ? '' : 's') : 'No changes' })
    ),
    body
  );
}

function buildTextPreview(text: string, maxLines: number): { body: string; lines: number; empty: boolean } {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized === '' ? [] : normalized.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  const shown = lines.slice(0, maxLines).join('\n');
  const body =
    total > maxLines
      ? shown +
        '\n\n… ' +
        (total - maxLines) +
        ' more lines not shown in this preview. Recovery restores the full ' +
        total +
        '-line document.'
      : shown;
  return { body, lines: total, empty: text.trim() === '' };
}

/* ------------------------------------------------------------------ render */

export async function render(host: HTMLElement, ctx: StudioContext): Promise<void> {
  host.replaceChildren();

  /* ------------------------------------------------------------ state */
  let activeTab: HistoryTab = 'pages';

  let snapshotLoaded = false;
  let snapshotError = '';
  let snapshotPaths: string[] = [];
  let projectPages: StudioPageEntry[] = [];
  let selectedPagePath: string | null = null;

  let pageState: PageState = { path: null, items: [], loading: false, error: '', nextPage: 1, hasMore: false };
  let pageCommitsSeq = 0;
  let baseSha: string | null = null;
  let targetSha: string | null = null;
  let comparison: RevisionComparison | null = null;
  let frontmatter: FrontmatterComparison | null = null;
  let compareLoading = false;
  let compareError = '';
  let compareSeq = 0;
  let diffMode: 'side' | 'unified' = 'side';
  let planPreview: string[] = [];
  let pageRestoreBusy = false;
  let pageRestoreUi: RestoreUiState = { kind: 'idle', message: '' };

  let assets: Array<{ path: string; sha: string }> = [];
  let selectedAssetPath: string | null = null;
  let assetsInitialized = false;
  let assetState: AssetState = { path: '', items: [], loading: false, error: '' };
  let assetSelectedSha: string | null = null;
  let assetPreview: AssetPreviewState | null = null;
  let assetRestoreBusy = false;
  let assetRestoreUi: RestoreUiState = { kind: 'idle', message: '' };
  let assetCommitsSeq = 0;
  let assetPreviewSeq = 0;

  let deletedState: DeletedState = {
    phase: 'idle',
    items: [],
    scanned: 0,
    failed: 0,
    error: '',
    errorSource: null,
    selectedPath: null,
    nextPage: 2,
    hasMore: false,
    complete: false,
  };
  const deletedDetailsCache = new Map<string, CommitDetails>();
  const deletedSeenCommitShas = new Set<string>();
  let deletedPreview: DeletedPreviewState | null = null;
  let deletedProgressText = '';
  let deletedScanSeq = 0;
  let deletedPreviewSeq = 0;
  let recoveryDraft: { path: string; message: string } | null = null;
  let recoveryFormKey: string | null = null;
  let recoveryBusy = false;
  let recoveryUi: RestoreUiState = { kind: 'idle', message: '' };

  /* -------------------------------------------------------- static shell */

  const statusHost = el('div', { 'data-testid': 'history-status', 'aria-live': 'polite' });
  const setModuleStatus = (tone: Tone, message: string): void => {
    if (!host.isConnected) return;
    statusHost.replaceChildren();
    if (!message) return;
    statusHost.append(notice(message, tone, 'history-status-notice'));
  };

  const header = moduleHeader(
    'Version history & recovery',
    'Compare document revisions, restore older versions as new commits, recover deleted documents and roll back image assets for ' +
      ctx.config.repo +
      ' @ ' +
      ctx.config.branch +
      '. Git history is always preserved.',
    [
      button(
        'Refresh',
        () => {
          ctx.setStatus('idle', 'Refreshing version history…');
          void ctx.refresh();
        },
        { testid: 'history-refresh', title: 'Reload version history from GitHub' }
      ),
    ]
  );

  /* tabs */
  const makeTab = (id: HistoryTab, label: string): HTMLButtonElement => {
    const tab = el(
      'button',
      {
        type: 'button',
        class: 'ad-studio-tab' + (id === activeTab ? ' is-active' : ''),
        role: 'tab',
        id: 'history-tab-' + id,
        'aria-selected': id === activeTab ? 'true' : 'false',
        'aria-controls': 'history-panel-' + id,
        'data-testid': 'history-tab-' + id,
      },
      el('span', { class: 'ad-studio-tab-dot', 'aria-hidden': 'true' }),
      el('span', { text: label })
    );
    tab.addEventListener('click', () => switchTab(id));
    return tab;
  };
  const pagesTabBtn = makeTab('pages', 'Pages');
  const deletedTabBtn = makeTab('deleted', 'Deleted documents');
  const assetsTabBtn = makeTab('assets', 'Assets');
  const tabsBar = el(
    'div',
    { class: 'ad-studio-tabs', role: 'tablist', 'aria-label': 'Version history areas' },
    pagesTabBtn,
    deletedTabBtn,
    assetsTabBtn
  );

  /* ---------------------------------------------------------- pages DOM */
  const pageSearch = textInput({
    placeholder: 'Filter pages by path…',
    testid: 'history-page-search',
    label: 'Search pages',
  });
  const pageSelect = selectInput([], { testid: 'history-page-select', label: 'Page' });
  const pageCommitsHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'history-page-commits' });
  const restoreStatusHost = el('div', {
    'data-testid': 'history-restore-status',
    role: 'status',
    'aria-live': 'polite',
  });
  setVisible(restoreStatusHost, false);
  const compareBody = el('div', { class: 'ad-studio-stack' });
  const compareHost = el(
    'div',
    {
      class: 'ad-studio-stack',
      'data-testid': 'history-compare-view',
      tabindex: '-1',
      style: 'border-top:1px solid var(--sl-color-hairline-light);padding-top:0.65rem',
    },
    restoreStatusHost,
    compareBody
  );

  const pagesPanel = panel(
    'Page revisions',
    [
      ctx.can('restore')
        ? null
        : notice(permissionDeniedMessage(ctx, 'restore'), 'warn', 'history-restore-permission'),
      el(
        'div',
        { class: 'ad-studio-toolbar' },
        field('Search pages', pageSearch),
        field('Page', pageSelect)
      ),
      pageCommitsHost,
      compareHost,
    ],
    {
      subtitle:
        'Pick a page to list the commits that touched it. Choose any Base and a different Target revision to compare; Target is the revision you can restore (selecting an older Target swaps Base to the previous Target).',
      testid: 'history-pages-panel',
    }
  );

  /* -------------------------------------------------------- deleted DOM */
  const scanBtn = button('Scan recent commits', () => void scanDeleted(), {
    variant: 'primary',
    testid: 'history-scan-deleted',
    title:
      'Inspect the newest ' +
      DELETED_SCAN_LIMIT +
      ' commits for removed Markdown/MDX documents; you can load older commits a page at a time',
  });
  const deletedStatusHost = el('div', {
    'data-testid': 'history-deleted-status',
    role: 'status',
    'aria-live': 'polite',
  });
  const deletedBodyHost = el('div', { class: 'ad-studio-stack' });

  const deletedPanel = panel(
    'Deleted documents',
    [
      ctx.can('restore')
        ? null
        : notice(permissionDeniedMessage(ctx, 'restore'), 'warn', 'history-deleted-permission'),
      el(
        'div',
        { class: 'ad-studio-toolbar' },
        scanBtn,
        el('span', {
          class: 'ad-studio-muted',
          text:
            'GitHub does not expose a deleted-files index, so this scans the newest ' +
            DELETED_SCAN_LIMIT +
            ' commits on ' +
            ctx.config.branch +
            ' and inspects each commit for removed or renamed-away .md/.mdx files. If the document was deleted earlier, load older commits a page at a time.',
        })
      ),
      deletedStatusHost,
      deletedBodyHost,
    ],
    {
      subtitle: 'Recover a deleted Markdown/MDX page from the commit that removed it. Recovery always creates a new file and never overwrites an existing page.',
      testid: 'history-deleted-panel',
    }
  );

  /* --------------------------------------------------------- assets DOM */
  const assetSearch = textInput({
    placeholder: 'Filter assets by path…',
    testid: 'history-asset-search',
    label: 'Search assets',
  });
  const assetSelect = selectInput([], { testid: 'history-asset-select', label: 'Asset' });
  const assetBodyHost = el('div', { class: 'ad-studio-stack' });

  const assetsPanel = panel(
    'Image asset history',
    [
      ctx.can('manage_assets')
        ? null
        : notice(permissionDeniedMessage(ctx, 'manage_assets'), 'warn', 'history-asset-permission'),
      el(
        'div',
        { class: 'ad-studio-toolbar' },
        field('Search assets', assetSearch),
        field('Asset', assetSelect)
      ),
      assetBodyHost,
    ],
    {
      subtitle: 'Inspect commits that changed an image, preview any historical blob and restore an older version as a new commit.',
      testid: 'history-assets-panel',
    }
  );

  for (const [tabPanel, id] of [
    [pagesPanel, 'pages'],
    [deletedPanel, 'deleted'],
    [assetsPanel, 'assets'],
  ] as Array<[HTMLElement, HistoryTab]>) {
    tabPanel.setAttribute('id', 'history-panel-' + id);
    tabPanel.setAttribute('role', 'tabpanel');
    tabPanel.setAttribute('aria-labelledby', 'history-tab-' + id);
  }
  setVisible(deletedPanel, false);
  setVisible(assetsPanel, false);

  const root = el(
    'div',
    { class: 'ad-studio-stack', 'data-testid': 'history-module' },
    header,
    tabsBar,
    statusHost,
    pagesPanel,
    deletedPanel,
    assetsPanel
  );
  host.append(root);

  /* ------------------------------------------------------ event wiring */

  tabsBar.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const order: HistoryTab[] = ['pages', 'deleted', 'assets'];
    const index = order.indexOf(activeTab);
    const next = order[(index + (event.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length];
    switchTab(next);
    const nextButton = next === 'pages' ? pagesTabBtn : next === 'deleted' ? deletedTabBtn : assetsTabBtn;
    nextButton.focus();
  });

  pageSearch.addEventListener('input', () => {
    refreshPageOptions(selectedPagePath);
  });
  pageSelect.addEventListener('change', () => {
    const next = pageSelect.value;
    if (!next || next === selectedPagePath) return;
    selectPage(next);
  });

  assetSearch.addEventListener('input', () => {
    refreshAssetOptions(selectedAssetPath);
  });
  assetSelect.addEventListener('change', () => {
    const next = assetSelect.value;
    if (!next || next === selectedAssetPath) return;
    selectAsset(next);
  });

  /* ---------------------------------------------------------- commands */

  ctx.registerCommands([
    {
      id: 'history-focus-page',
      title: 'History: focus page selector',
      category: 'History',
      keywords: ['history', 'revision', 'page', 'compare', 'select'],
      run: () => {
        switchTab('pages');
        pageSelect.focus();
      },
    },
    {
      id: 'history-focus-compare',
      title: 'History: focus revision comparison',
      category: 'History',
      keywords: ['history', 'compare', 'diff', 'revision'],
      run: () => {
        switchTab('pages');
        compareHost.focus();
        if (typeof compareHost.scrollIntoView === 'function') compareHost.scrollIntoView({ block: 'nearest' });
      },
    },
    {
      id: 'history-scan-deleted',
      title: 'History: scan recent commits for deleted documents',
      category: 'History',
      keywords: ['history', 'deleted', 'recover', 'restore', 'scan'],
      run: () => {
        switchTab('deleted');
        if (deletedState.phase !== 'scanning') void scanDeleted();
      },
    },
    {
      id: 'history-focus-asset',
      title: 'History: inspect asset history',
      category: 'History',
      keywords: ['history', 'asset', 'image', 'restore'],
      run: () => {
        switchTab('assets');
        assetSelect.focus();
      },
    },
  ]);

  /* ----------------------------------------------------- selector helpers */

  function syncSelectorDisabled(): void {
    const noSnapshot = !snapshotLoaded || !!snapshotError;
    pageSelect.disabled = noSnapshot || projectPages.length === 0 || pageRestoreBusy;
    pageSearch.disabled = noSnapshot || projectPages.length === 0 || pageRestoreBusy;
    assetSelect.disabled = noSnapshot || assets.length === 0 || assetRestoreBusy;
    assetSearch.disabled = noSnapshot || assets.length === 0 || assetRestoreBusy;
  }

  function refreshPageOptions(preferred?: string | null): void {
    const query = (pageSearch.value || '').trim().toLowerCase();
    const filtered = projectPages.filter((page) => !query || page.path.toLowerCase().includes(query));
    const list = filtered.slice();
    const wanted = preferred ?? selectedPagePath;
    if (wanted) {
      const found = projectPages.find((page) => page.path === wanted);
      if (found && !list.some((page) => page.path === wanted)) list.unshift(found);
    }
    if (list.length) {
      pageSelect.replaceChildren(...list.map((page) => el('option', { value: page.path, text: page.path })));
      if (wanted && list.some((page) => page.path === wanted)) pageSelect.value = wanted;
      else pageSelect.value = list[0].path;
    } else {
      pageSelect.replaceChildren(
        el('option', {
          value: '',
          text: projectPages.length ? 'No matching pages' : 'No pages in this scope',
        })
      );
    }
    syncSelectorDisabled();
  }

  function refreshAssetOptions(preferred?: string | null): void {
    const query = (assetSearch.value || '').trim().toLowerCase();
    const filtered = assets.filter((asset) => !query || asset.path.toLowerCase().includes(query));
    const list = filtered.slice();
    const wanted = preferred ?? selectedAssetPath;
    if (wanted) {
      const found = assets.find((asset) => asset.path === wanted);
      if (found && !list.some((asset) => asset.path === wanted)) list.unshift(found);
    }
    if (list.length) {
      assetSelect.replaceChildren(...list.map((asset) => el('option', { value: asset.path, text: asset.path })));
      if (wanted && list.some((asset) => asset.path === wanted)) assetSelect.value = wanted;
      else assetSelect.value = list[0].path;
    } else {
      assetSelect.replaceChildren(
        el('option', { value: '', text: assets.length ? 'No matching assets' : 'No images found' })
      );
    }
    syncSelectorDisabled();
  }

  function applySnapshot(snap: StudioSnapshot, initial: boolean): void {
    const allImages: Array<{ path: string; sha: string }> =
      snap.images && snap.images.length
        ? snap.images.slice()
        : (snap.imagePaths || []).map((path) => ({ path, sha: '' }));
    snapshotPaths = Array.from(new Set([...snap.pages.map((page) => page.path), ...allImages.map((image) => image.path)]));
    const prefix = ctx.project
      ? ctx.config.contentRoot.replace(/\/+$/, '') + '/' + ctx.project.slug + '/'
      : '';

    let pages = snap.pages.filter((page) => !prefix || page.path.startsWith(prefix)).slice();
    pages.sort((a, b) => a.path.localeCompare(b.path));
    // Honour focusPath from editor/dashboard links even when the page sits outside the active project folder.
    if (ctx.focusPath && !pages.some((page) => page.path === ctx.focusPath)) {
      const focused = snap.pages.find((page) => page.path === ctx.focusPath);
      if (focused) pages.unshift(focused);
    }
    if (initial) {
      selectedPagePath =
        ctx.focusPath && pages.some((page) => page.path === ctx.focusPath)
          ? ctx.focusPath
          : pages[0]?.path ?? null;
    } else if (!selectedPagePath || !pages.some((page) => page.path === selectedPagePath)) {
      selectedPagePath = pages[0]?.path ?? null;
    }
    projectPages = pages.map((page) => ({ path: page.path, name: page.path, sha: page.sha }));
    refreshPageOptions(selectedPagePath);

    let imageList = allImages.filter((image) => !prefix || image.path.startsWith(prefix));
    imageList.sort((a, b) => a.path.localeCompare(b.path));
    if (initial && ctx.focusAsset && !imageList.some((image) => image.path === ctx.focusAsset)) {
      const focusedImage = allImages.find((image) => image.path === ctx.focusAsset);
      if (focusedImage) imageList.unshift(focusedImage);
    }
    assets = imageList;
    if (initial) {
      selectedAssetPath =
        ctx.focusAsset && assets.some((asset) => asset.path === ctx.focusAsset)
          ? ctx.focusAsset
          : assets[0]?.path ?? null;
    } else if (!selectedAssetPath || !assets.some((asset) => asset.path === selectedAssetPath)) {
      selectedAssetPath = assets[0]?.path ?? null;
    }
    refreshAssetOptions(selectedAssetPath);
  }

  /* ------------------------------------------------------- page restore */

  function renderPageRestoreStatus(): void {
    const ui = pageRestoreUi;
    restoreStatusHost.replaceChildren();
    if (ui.kind === 'idle') {
      restoreStatusHost.setAttribute('role', 'status');
      setVisible(restoreStatusHost, false);
      return;
    }
    setVisible(restoreStatusHost, true);
    restoreStatusHost.setAttribute('role', ui.kind === 'error' ? 'alert' : 'status');
    const tone = toneForUi(ui.kind);
    const box = el(
      'div',
      { class: 'ad-studio-notice ad-tone-bg-' + tone },
      el('strong', {
        text:
          ui.kind === 'ok'
            ? (ui.title || 'Revision restored') + ': '
            : ui.kind === 'error'
              ? 'Restore failed: '
              : ui.kind === 'busy'
                ? 'Restore in progress: '
                : 'Restore: ',
      }),
      el('span', { text: ui.message })
    );
    if (ui.commitSha && ui.commitUrl) {
      box.append(el('span', {}, ' ', externalLink(ui.commitUrl, 'View commit ' + shortSha(ui.commitSha))));
    }
    if (ui.kind === 'ok' && ui.openPath) {
      const openPath = ui.openPath;
      box.append(
        el(
          'span',
          {},
          ' ',
          button('Open page', () => void ctx.openPage(openPath), {
            variant: 'primary',
            testid: 'history-open-page',
            title: 'Open ' + openPath + ' in the editor',
          })
        )
      );
    }
    restoreStatusHost.append(box);
  }

  function buildRestoreConfirmBox(isCurrentTarget: boolean): HTMLElement {
    const box = el('div', {
      class: 'ad-studio-notice ad-tone-bg-info',
      'data-testid': 'history-restore-confirm',
      role: 'note',
    });
    box.append(el('strong', { text: 'Restore target ' + shortSha(targetSha) + ': ' }));
    box.append(
      el('span', {
        text:
          'Restoring ' +
          (selectedPagePath || 'this page') +
          ' to ' +
          shortSha(targetSha) +
          ' creates a new commit on ' +
          ctx.config.branch +
          '; Git history is preserved and no force-push is used.',
      })
    );
    if (isCurrentTarget) {
      box.append(
        el('span', {
          text: ' The selected target is already the latest revision of this page, so restoring is disabled.',
        })
      );
    }
    if (planPreview.length) {
      const list = el('ul', { style: 'margin:0.35rem 0 0;padding-left:1.1rem' });
      for (const line of planPreview) list.append(el('li', { text: line }));
      box.append(list);
    }
    return box;
  }

  async function restoreSelectedRevision(): Promise<void> {
    if (pageRestoreBusy) return;
    const path = selectedPagePath;
    const target = targetSha;
    pageRestoreBusy = true;
    planPreview = [];
    pageRestoreUi = { kind: 'busy', message: 'Checking the latest revision on GitHub…' };
    renderPageRestoreStatus();
    renderCompare();
    renderCommits();
    ctx.setStatus('idle', 'Preparing restore…');
    let committed = false;

    try {
      assertPermission(ctx, 'restore');
      if (!path || !target) throw new Error('Choose a page and an older target revision to restore.');
      const client = ctx.client;
      // Pin the branch head now so the commit is refused if anything else lands while confirming.
      const head = await client.resolveHead();
      const current = await client.readText(path);
      if (!current) {
        throw new Error(
          '“' +
            path +
            '” no longer exists on ' +
            ctx.config.branch +
            '. Use Deleted documents to recover a deleted page.'
        );
      }
      const targetFile = await client.readTextAt(path, target);
      if (!targetFile) {
        throw new Error(
          'Revision ' + shortSha(target) + ' does not contain ' + path + ' (it may have been deleted at that commit).'
        );
      }
      const plan = prepareRestorePlan({
        path,
        currentSha: current.sha,
        currentText: current.text,
        targetSha: target,
        targetText: targetFile.text,
      });
      planPreview = plan.summary.willReverseSummary.slice();
      pageRestoreUi = { kind: 'busy', message: 'Waiting for confirmation…' };
      if (host.isConnected) renderCompare();
      const confirmed = await ctx.confirm({
        title: 'Restore this revision?',
        message: 'Restore ' + path + ' to revision ' + shortSha(target) + '?',
        detail: [
          ...plan.summary.willReverseSummary,
          '',
          'This creates a new commit; Git history is preserved and no force-push is used.',
        ].join('\n'),
        confirmLabel: 'Restore revision',
        danger: false,
      });
      if (!confirmed) {
        pageRestoreBusy = false;
        planPreview = [];
        if (host.isConnected) {
          pageRestoreUi = { kind: 'info', message: 'Restore cancelled. Nothing was committed.' };
          renderPageRestoreStatus();
          renderCompare();
          renderCommits();
          ctx.setStatus('idle', 'Restore cancelled. Nothing was committed.');
        }
        return;
      }
      if (!host.isConnected) {
        pageRestoreBusy = false;
        return;
      }
      pageRestoreUi = { kind: 'busy', message: 'Committing the restored revision as a new commit…' };
      renderPageRestoreStatus();
      ctx.setStatus('idle', 'Committing restore to ' + ctx.config.branch + '…');
      const request = buildRestoreCommitRequest(plan, head);
      const result = await client.commitFiles(request);
      committed = true;
      pageRestoreBusy = false;
      planPreview = [];
      pageRestoreUi = {
        kind: 'ok',
        title: 'Revision restored',
        message:
          'New commit ' +
          shortSha(result.commitSha) +
          ' restores ' +
          path +
          ' to ' +
          shortSha(target) +
          '. Git history was preserved.',
        commitSha: result.commitSha,
        commitUrl: result.commitUrl,
        openPath: path,
      };
      ctx.toast(
        'ok',
        'Revision restored',
        'New commit ' + shortSha(result.commitSha) + ' restores ' + path + ' to ' + shortSha(target) + '.',
        result.commitUrl
      );
      ctx.setStatus('ok', 'Restored ' + path + ' to ' + shortSha(target) + ' in commit ' + shortSha(result.commitSha));
      try {
        await ctx.logActivity({
          type: 'document.restored',
          summary: 'Restored ' + path + ' to ' + shortSha(target),
          targetPath: path,
          commitSha: result.commitSha,
        });
      } catch {
        /* activity history is best effort */
      }
      try {
        await ctx.repositoryChanged();
      } catch {
        /* the commit already landed; refreshing caches is best effort */
      }
      if (!host.isConnected) return;
      renderPageRestoreStatus();
      renderCompare();
      renderCommits();
      await loadPageCommits(path, { append: false });
    } catch (err) {
      pageRestoreBusy = false;
      planPreview = [];
      if (committed) return;
      const message = studioErrorMessage(err, 'Restoring this revision');
      if (host.isConnected) {
        pageRestoreUi = { kind: 'error', message };
        renderPageRestoreStatus();
        renderCompare();
        renderCommits();
        ctx.setStatus('err', message);
        ctx.toast('err', 'Restore failed', message);
      }
    }
  }

  /* --------------------------------------------------- page commits/diff */

  function renderCommits(): void {
    syncSelectorDisabled();
    pageCommitsHost.replaceChildren();
    if (snapshotError) {
      pageCommitsHost.append(errorState(snapshotError, () => void loadSnapshot(), 'history-snapshot-error'));
      return;
    }
    if (!snapshotLoaded) {
      pageCommitsHost.append(loadingState('Loading pages from GitHub…', 'history-pages-loading', 'list'));
      return;
    }
    if (!selectedPagePath) {
      pageCommitsHost.append(
        emptyState(
          'No pages in this scope',
          ctx.project
            ? 'No Markdown or MDX pages were found under ' + ctx.project.name + '.'
            : 'No Markdown or MDX pages were found in ' + ctx.config.contentRoot + '.',
          [],
          'history-pages-empty'
        )
      );
      return;
    }
    if (pageState.loading && pageState.items.length === 0) {
      pageCommitsHost.append(loadingState('Loading revisions from GitHub…', 'history-revision-loading', 'list'));
      return;
    }
    if (pageState.error && pageState.items.length === 0) {
      pageCommitsHost.append(
        errorState(
          pageState.error,
          () => void loadPageCommits(selectedPagePath as string, { append: false }),
          'history-revision-error'
        )
      );
      return;
    }
    if (!pageState.items.length) {
      pageCommitsHost.append(
        emptyState(
          'No commits for this page yet',
          'GitHub returned no commits for ' + selectedPagePath + ' on ' + ctx.config.branch + '.',
          [
            button('Reload history', () => void loadPageCommits(selectedPagePath as string, { append: false }), {
              testid: 'history-revision-retry',
            }),
          ],
          'history-revision-empty'
        )
      );
      return;
    }

    const rows = pageState.items.map((commit, index) => {
      const sha = commit.sha;
      const isBase = sha === baseSha;
      const isTarget = sha === targetSha;
      const isLatest = index === 0;
      const baseButton = button('Base', () => setBase(sha), {
        variant: isBase ? 'primary' : 'ghost',
        testid: 'history-base-' + sha,
        disabled: pageRestoreBusy,
        title: 'Select this revision as the Base side of the comparison',
      });
      baseButton.setAttribute('aria-pressed', isBase ? 'true' : 'false');
      const targetButton = button('Target', () => setTarget(sha), {
        variant: isTarget ? 'primary' : 'ghost',
        testid: 'history-target-' + sha,
        disabled: pageRestoreBusy,
        title: 'Select this revision as the Target (the revision that can be restored)',
      });
      targetButton.setAttribute('aria-pressed', isTarget ? 'true' : 'false');
      return el(
        'div',
        {
          class: 'ad-studio-list-item' + (isBase || isTarget ? ' is-selected' : ''),
          'data-testid': 'history-revision-item',
          'data-sha': sha,
          role: 'listitem',
        },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el('span', { class: 'ad-studio-list-title', text: firstLine(commit.message), title: commit.message }),
          el(
            'span',
            { class: 'ad-studio-list-meta' },
            el('span', { text: commit.author || 'Unknown author' }),
            el('span', { text: formatDate(commit.date) }),
            el('span', { class: 'ad-studio-mono', text: shortSha(sha) }),
            commit.htmlUrl ? externalLink(commit.htmlUrl, 'GitHub') : null,
            isBase ? pill('Base', 'info', 'history-base-pill-' + sha) : null,
            isTarget ? pill('Target', 'ok', 'history-target-pill-' + sha) : null,
            isLatest ? pill('Latest', 'neutral', 'history-latest-' + sha) : null
          )
        ),
        el('div', { class: 'ad-studio-list-actions' }, baseButton, targetButton)
      );
    });

    pageCommitsHost.append(
      el('div', { class: 'ad-studio-list', 'data-testid': 'history-revision-list', role: 'list' }, ...rows)
    );
    if (pageState.error) {
      const message = pageState.error;
      pageCommitsHost.append(
        el(
          'div',
          { class: 'ad-studio-row' },
          notice(message, 'err', 'history-revision-more-error'),
          button('Retry', () => void loadPageCommits(selectedPagePath as string, { append: true }), {
            testid: 'history-load-more-retry',
          })
        )
      );
    }
    if (pageState.hasMore) {
      pageCommitsHost.append(
        el(
          'div',
          { class: 'ad-studio-row' },
          button(
            pageState.loading ? 'Loading more revisions…' : 'Load more revisions',
            () => void loadPageCommits(selectedPagePath as string, { append: true }),
            { testid: 'history-load-more', disabled: pageState.loading }
          )
        )
      );
    } else if (pageState.loading) {
      pageCommitsHost.append(loadingState('Loading more revisions…', 'history-revision-loading-more', 'list'));
    }
  }

  function renderCompare(): void {
    renderPageRestoreStatus();
    compareBody.replaceChildren();

    if (snapshotError) return;
    if (!snapshotLoaded) {
      compareBody.append(loadingState('Loading pages…', 'history-compare-pages-loading', 'inline'));
      return;
    }
    if (!selectedPagePath) {
      compareBody.append(el('p', { class: 'ad-studio-muted', text: 'Choose a page to inspect its revisions.' }));
      return;
    }
    if (pageState.loading && pageState.items.length === 0) {
      compareBody.append(
        el('p', { class: 'ad-studio-muted', text: 'Revisions and comparison will appear once commits load from GitHub.' })
      );
      return;
    }
    if (pageState.error && pageState.items.length === 0) return;
    if (!pageState.items.length) {
      compareBody.append(el('p', { class: 'ad-studio-muted', text: 'No revisions to compare for this page.' }));
      return;
    }

    compareBody.append(
      el(
        'div',
        { class: 'ad-studio-row' },
        el('strong', { class: 'ad-studio-list-title', text: 'Compare revisions' }),
        el('span', { class: 'ad-studio-path', text: selectedPagePath })
      )
    );

    if (!baseSha || !targetSha) {
      compareBody.append(
        notice(
          'Choose a Base revision and a Target revision from the list to compare them. Base is the older side; Target is the revision you would restore.',
          'info',
          'history-compare-hint'
        )
      );
      return;
    }
    if (baseSha === targetSha) {
      compareBody.append(
        notice(
          'Base and Target are the same revision (' +
            shortSha(baseSha) +
            '). Choose a different revision to compare, or select an older Target to restore.',
          'info',
          'history-compare-hint'
        )
      );
      return;
    }
    if (compareLoading) {
      compareBody.append(
        loadingState(
          'Comparing ' + shortSha(baseSha) + ' → ' + shortSha(targetSha) + ' from GitHub…',
          'history-compare-loading',
          'compare'
        )
      );
      return;
    }
    if (compareError) {
      compareBody.append(
        errorState(compareError, () => void loadComparison(), 'history-compare-error')
      );
      return;
    }
    const comp = comparison;
    const fm = frontmatter;
    if (!comp || !fm) return;

    const baseCommit = pageState.items.find((commit) => commit.sha === baseSha);
    const targetCommit = pageState.items.find((commit) => commit.sha === targetSha);
    compareBody.append(
      el(
        'div',
        { class: 'ad-studio-row' },
        pill(
          'Base ' +
            shortSha(baseSha) +
            (baseCommit ? ' · ' + formatDate(baseCommit.date) : '') +
            (baseCommit ? ' · ' + firstLine(baseCommit.message) : ''),
          'info',
          'history-compare-base'
        ),
        el('span', { class: 'ad-studio-muted', text: '→' }),
        pill(
          'Target ' +
            shortSha(targetSha) +
            (targetCommit ? ' · ' + formatDate(targetCommit.date) : '') +
            (targetCommit ? ' · ' + firstLine(targetCommit.message) : ''),
          'ok',
          'history-compare-target'
        )
      )
    );

    compareBody.append(
      el(
        'div',
        { class: 'ad-studio-row', 'data-testid': 'history-diff-stats' },
        pill('+' + comp.stats.added + ' added', 'ok', 'history-stat-added'),
        pill('-' + comp.stats.removed + ' removed', 'err', 'history-stat-removed'),
        pill(comp.stats.modified + ' modified', 'warn', 'history-stat-modified'),
        pill(
          fm.frontmatterChanged ? 'Metadata changed' : 'Metadata unchanged',
          fm.frontmatterChanged ? 'warn' : 'neutral',
          'history-stat-metadata'
        )
      )
    );

    const identical = comp.stats.added === 0 && comp.stats.removed === 0 && comp.stats.modified === 0;
    if (identical) {
      compareBody.append(
        notice('No textual differences between these two revisions.', 'info', 'history-compare-identical')
      );
    }

    /* metadata changes */
    const metaBlock = el('div', { class: 'ad-studio-stack', 'data-testid': 'history-metadata-changes' });
    metaBlock.append(el('strong', { class: 'ad-studio-list-title', text: 'Metadata changes' }));
    if (!fm.changes.length && !fm.unknownKeysChanged) {
      metaBlock.append(el('p', { class: 'ad-studio-muted', text: 'No visual metadata changes between these revisions.' }));
    } else {
      if (fm.changes.length) {
        metaBlock.append(
          el(
            'div',
            { class: 'ad-studio-list' },
            ...fm.changes.map((change) =>
              el(
                'div',
                { class: 'ad-studio-list-item' },
                el(
                  'div',
                  { class: 'ad-studio-list-main' },
                  el('span', { class: 'ad-studio-list-title', text: change.field }),
                  el(
                    'span',
                    { class: 'ad-studio-list-meta' },
                    el('span', { text: 'before: ' + (change.before || '(empty)') }),
                    el('span', { text: 'after: ' + (change.after || '(empty)') })
                  )
                ),
                pill(
                  change.kind,
                  change.kind === 'added' ? 'ok' : change.kind === 'removed' ? 'err' : 'warn'
                )
              )
            )
          )
        );
      }
      if (fm.unknownKeysChanged) {
        metaBlock.append(
          el('p', {
            class: 'ad-studio-muted',
            text: 'Other frontmatter fields changed between these revisions (not shown in the visual metadata fields).',
          })
        );
      }
    }
    compareBody.append(metaBlock);

    /* diff view */
    const sideView = buildSideBySideView(comp, baseSha, targetSha);
    const unifiedView = buildUnifiedView(comp, baseSha, targetSha);
    const sideBtn = button('Side-by-side', () => {
      diffMode = 'side';
      applyDiffMode();
    }, { testid: 'history-diff-view-side', title: 'Show Base and Target in two aligned panes' });
    const unifiedBtn = button('Unified', () => {
      diffMode = 'unified';
      applyDiffMode();
    }, { testid: 'history-diff-view-unified', title: 'Show a single unified diff with hunk headers' });

    function applyDiffMode(): void {
      const showSide = diffMode === 'side';
      setVisible(sideView, showSide);
      setVisible(unifiedView, !showSide);
      sideBtn.className = 'ad-btn small ' + (showSide ? 'primary' : 'ghost');
      sideBtn.setAttribute('aria-pressed', showSide ? 'true' : 'false');
      unifiedBtn.className = 'ad-btn small ' + (!showSide ? 'primary' : 'ghost');
      unifiedBtn.setAttribute('aria-pressed', !showSide ? 'true' : 'false');
    }
    applyDiffMode();

    compareBody.append(
      el(
        'div',
        { class: 'ad-studio-toolbar' },
        el('strong', { class: 'ad-studio-list-title', text: 'Diff view' }),
        sideBtn,
        unifiedBtn,
        el('span', { class: 'ad-studio-muted', text: 'Long diffs scroll inside their panes.' })
      ),
      el('div', { class: 'ad-studio-stack' }, sideView, unifiedView)
    );

    /* restore */
    const latestSha = pageState.items[0]?.sha ?? null;
    const isCurrentTarget = targetSha === latestSha;
    const canRestore = ctx.can('restore');
    const restoreButton = button('Restore this version', () => void restoreSelectedRevision(), {
      variant: 'primary',
      testid: 'history-restore-button',
      disabled: !canRestore || pageRestoreBusy || isCurrentTarget,
      title: !canRestore
        ? 'Your workspace role does not include the restore permission.'
        : isCurrentTarget
          ? 'The target revision is already the latest version of this page. Select an older revision as Target to restore it.'
          : 'Restore ' + selectedPagePath + ' to ' + shortSha(targetSha) + ' as a new commit',
    });
    compareBody.append(
      el(
        'div',
        {
          class: 'ad-studio-stack',
          style: 'border-top:1px solid var(--sl-color-hairline-light);padding-top:0.6rem',
        },
        el(
          'div',
          { class: 'ad-studio-row' },
          restoreButton,
          isCurrentTarget
            ? pill('Target is the latest revision', 'neutral', 'history-restore-current')
            : pill('Restores target ' + shortSha(targetSha), 'info', 'history-restore-target-pill'),
          !canRestore ? pill('Restore permission required', 'warn', 'history-restore-permission-pill') : null
        ),
        buildRestoreConfirmBox(isCurrentTarget)
      )
    );
  }

  async function loadComparison(): Promise<void> {
    const seq = ++compareSeq;
    const path = selectedPagePath;
    const base = baseSha;
    const target = targetSha;
    comparison = null;
    frontmatter = null;
    compareError = '';
    if (!path || !base || !target || base === target) {
      compareLoading = false;
      if (host.isConnected) renderCompare();
      return;
    }
    compareLoading = true;
    if (host.isConnected) renderCompare();
    try {
      const [baseFile, targetFile] = await Promise.all([
        ctx.client.readTextAt(path, base),
        ctx.client.readTextAt(path, target),
      ]);
      if (seq !== compareSeq || !host.isConnected) return;
      if (!targetFile) {
        compareLoading = false;
        compareError =
          'Revision ' +
          shortSha(target) +
          ' does not contain ' +
          path +
          ' (it may have been deleted at that commit). Choose a different Target revision.';
        renderCompare();
        return;
      }
      if (!baseFile) {
        compareLoading = false;
        compareError =
          'Revision ' +
          shortSha(base) +
          ' does not contain ' +
          path +
          ' (it may have been deleted at that commit). Choose a different Base revision.';
        renderCompare();
        return;
      }
      comparison = buildRevisionComparison(baseFile.text, targetFile.text);
      frontmatter = compareFrontmatter(baseFile.text, targetFile.text);
      compareLoading = false;
    } catch (err) {
      if (seq !== compareSeq || !host.isConnected) return;
      compareLoading = false;
      compareError = studioErrorMessage(err, 'Comparing revisions');
      ctx.setStatus('err', compareError);
    }
    if (seq !== compareSeq || !host.isConnected) return;
    renderCompare();
  }

  async function loadPageCommits(path: string, options: { append?: boolean } = {}): Promise<void> {
    const append = options.append === true;
    const seq = ++pageCommitsSeq;
    if (!append) {
      compareSeq += 1;
      comparison = null;
      frontmatter = null;
      compareError = '';
      compareLoading = false;
      baseSha = null;
      targetSha = null;
      planPreview = [];
      pageState = { path, items: [], loading: true, error: '', nextPage: 1, hasMore: false };
    } else {
      pageState.loading = true;
      pageState.error = '';
    }
    if (host.isConnected) {
      renderPageRestoreStatus();
      renderCommits();
      renderCompare();
    }
    const pageToLoad = append ? pageState.nextPage : 1;
    ctx.setStatus('idle', 'Loading revisions for ' + path + '…');
    try {
      const commits = await ctx.client.listCommits({
        path,
        limit: PAGE_COMMIT_LIMIT,
        page: pageToLoad,
      });
      if (seq !== pageCommitsSeq || !host.isConnected || selectedPagePath !== path) return;
      if (append) {
        const seen = new Set(pageState.items.map((commit) => commit.sha));
        const fresh = commits.filter((commit) => commit.sha && !seen.has(commit.sha));
        pageState.items = [...pageState.items, ...fresh];
        pageState.hasMore = commits.length === PAGE_COMMIT_LIMIT && fresh.length > 0;
        pageState.nextPage = pageToLoad + 1;
      } else {
        pageState.items = commits.filter((commit) => commit.sha);
        pageState.hasMore = commits.length === PAGE_COMMIT_LIMIT;
        pageState.nextPage = 2;
        targetSha = pageState.items[0]?.sha ?? null;
        baseSha = pageState.items[1]?.sha ?? null;
      }
      pageState.loading = false;
      pageState.error = '';
      ctx.setStatus(
        'ok',
        pageState.items.length + ' revision' + (pageState.items.length === 1 ? '' : 's') + ' loaded for ' + path
      );
    } catch (err) {
      if (seq !== pageCommitsSeq || !host.isConnected || selectedPagePath !== path) return;
      pageState.loading = false;
      pageState.error = studioErrorMessage(err, 'Loading revision history');
      ctx.setStatus('err', pageState.error);
    }
    if (seq !== pageCommitsSeq || !host.isConnected) return;
    renderCommits();
    if (!append) await loadComparison();
    else renderCompare();
  }

  function selectPage(path: string): void {
    selectedPagePath = path;
    pageRestoreUi = { kind: 'idle', message: '' };
    planPreview = [];
    refreshPageOptions(path);
    void loadPageCommits(path, { append: false });
  }

  function setBase(sha: string): void {
    if (pageRestoreBusy || baseSha === sha) return;
    const previousBase = baseSha;
    baseSha = sha;
    if (targetSha === sha) {
      targetSha = previousBase && previousBase !== sha ? previousBase : null;
    }
    planPreview = [];
    renderCommits();
    void loadComparison();
  }

  function setTarget(sha: string): void {
    if (pageRestoreBusy || targetSha === sha) return;
    const previousTarget = targetSha;
    targetSha = sha;
    if (baseSha === sha) {
      baseSha = previousTarget && previousTarget !== sha ? previousTarget : null;
    }
    if (pageRestoreUi.kind !== 'ok') pageRestoreUi = { kind: 'idle', message: '' };
    planPreview = [];
    renderPageRestoreStatus();
    renderCommits();
    void loadComparison();
  }

  /* --------------------------------------------------------- deleted tab */

  function renderDeletedStatus(): void {
    deletedStatusHost.replaceChildren();
    if (deletedState.phase === 'scanning') {
      deletedStatusHost.append(
        notice(deletedProgressText || 'Scanning recent commits…', 'info', 'history-deleted-scan-status')
      );
      return;
    }
    if (deletedState.phase === 'done') {
      const summary = summarizeDeletedScan({
        scanned: deletedState.scanned,
        failed: deletedState.failed,
        found: deletedState.items.length,
        hasMore: deletedState.hasMore,
        branch: ctx.config.branch,
      });
      deletedStatusHost.append(
        notice(summary.status, deletedState.failed || deletedState.error ? 'warn' : summary.tone, 'history-deleted-scan-status')
      );
    }
  }

  function deletedOlderButton(): HTMLButtonElement {
    return button(
      deletedState.phase === 'scanning'
        ? 'Loading older commits…'
        : deletedState.errorSource === 'older'
          ? 'Retry loading older commits'
          : 'Load older commits',
      () => void loadOlderDeleted(),
      {
        testid: 'history-scan-older',
        disabled: deletedState.phase === 'scanning' || recoveryBusy,
        title: 'Search the next ' + DELETED_SCAN_LIMIT + ' older commits on ' + ctx.config.branch,
      }
    );
  }

  function renderDeletedTab(): void {
    scanBtn.disabled = deletedState.phase === 'scanning' || recoveryBusy;
    scanBtn.textContent = deletedState.phase === 'scanning' && deletedState.scanned === 0 ? 'Scanning…' : 'Scan recent commits';
    renderDeletedStatus();
    deletedBodyHost.replaceChildren();

    if (deletedState.phase === 'idle') {
      deletedBodyHost.append(
        emptyState(
          'Find recently deleted documents',
          'GitHub does not expose a deleted-files index. Scan the newest ' +
            DELETED_SCAN_LIMIT +
            ' commits on ' +
            ctx.config.branch +
            ' to find Markdown/MDX documents that were removed or renamed away, preview the version before deletion and recover it as a new file. If the document was deleted earlier, load older commits one page at a time after the first scan; more history may exist.',
          [
            button('Scan recent commits', () => void scanDeleted(), {
              testid: 'history-scan-deleted-empty',
              variant: 'primary',
            }),
          ],
          'history-deleted-idle'
        )
      );
      return;
    }
    if (deletedState.phase === 'scanning' && !deletedState.items.length) {
      deletedBodyHost.append(
        loadingState(deletedProgressText || 'Scanning recent commits…', 'history-deleted-scanning', 'list')
      );
      return;
    }
    if (deletedState.phase === 'error') {
      deletedBodyHost.append(
        errorState(deletedState.error, () => void scanDeleted(), 'history-deleted-error')
      );
      return;
    }
    if (deletedState.error) {
      deletedBodyHost.append(notice(deletedState.error, 'err', 'history-deleted-older-error'));
    }
    if (!deletedState.items.length) {
      const summary = summarizeDeletedScan({
        scanned: deletedState.scanned,
        failed: deletedState.failed,
        found: 0,
        hasMore: deletedState.hasMore,
        branch: ctx.config.branch,
      });
      const actions = [button('Scan again', () => void scanDeleted(), { testid: 'history-scan-again' })];
      if (deletedState.hasMore) actions.push(deletedOlderButton());
      deletedBodyHost.append(
        emptyState(summary.emptyTitle, summary.emptyMessage, actions, 'history-deleted-empty')
      );
      return;
    }

    const rows = deletedState.items.map((item) => {
      const details = deletedDetailsCache.get(item.sha);
      const active = deletedState.selectedPath === item.path;
      return el(
        'div',
        {
          class: 'ad-studio-list-item' + (active ? ' is-selected' : ''),
          'data-testid': 'history-deleted-item',
          'data-path': item.path,
          role: 'listitem',
        },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el(
            'span',
            { class: 'ad-studio-list-title' },
            el('span', { class: 'ad-studio-path', text: item.path }),
            ' ',
            item.renamedTo ? pill('renamed to ' + item.renamedTo, 'warn') : pill('deleted', 'err')
          ),
          el(
            'span',
            { class: 'ad-studio-list-meta' },
            el('span', { text: firstLine(item.message), title: item.message }),
            el('span', { text: item.authorName || 'Unknown author' }),
            el('span', { text: formatDate(item.date) }),
            el('span', { class: 'ad-studio-mono', text: shortSha(item.sha) }),
            details?.htmlUrl ? externalLink(details.htmlUrl, 'GitHub') : null
          )
        ),
        el(
          'div',
          { class: 'ad-studio-list-actions' },
          button(active ? 'Selected' : 'Preview & recover', () => void selectDeletedItem(item.path), {
            variant: active ? 'primary' : 'ghost',
            testid: 'history-deleted-select',
            disabled: recoveryBusy,
            title: 'Preview ' + item.path + ' as it existed before commit ' + shortSha(item.sha),
          })
        )
      );
    });
    deletedBodyHost.append(
      el('div', { class: 'ad-studio-list', 'data-testid': 'history-deleted-list', role: 'list' }, ...rows)
    );
    if (deletedState.hasMore) {
      deletedBodyHost.append(
        el(
          'div',
          { class: 'ad-studio-row', 'data-testid': 'history-deleted-older' },
          deletedOlderButton(),
          el('span', {
            class: 'ad-studio-muted',
            text:
              deletedState.phase === 'scanning'
                ? deletedProgressText || 'Loading older commits…'
                : 'Searches the next ' +
                  DELETED_SCAN_LIMIT +
                  ' older commits on ' +
                  ctx.config.branch +
                  ' for deleted documents.',
          })
        )
      );
    }

    if (deletedState.selectedPath) {
      const detail = buildDeletedDetail();
      if (detail) deletedBodyHost.append(detail);
    }
  }

  function buildRecoveryStatus(): HTMLElement {
    const ui = recoveryUi;
    const box = el('div', {
      'data-testid': 'history-recovery-status',
      role: ui.kind === 'error' ? 'alert' : 'status',
      'aria-live': 'polite',
    });
    if (ui.kind === 'idle') return box;
    const tone = toneForUi(ui.kind);
    const noticeBox = el(
      'div',
      { class: 'ad-studio-notice ad-tone-bg-' + tone },
      el('strong', {
        text:
          ui.kind === 'ok'
            ? 'Recovered: '
            : ui.kind === 'error'
              ? 'Recovery failed: '
              : ui.kind === 'busy'
                ? 'Recovery in progress: '
                : 'Recovery: ',
      }),
      el('span', { text: ui.message })
    );
    if (ui.commitSha && ui.commitUrl) {
      noticeBox.append(el('span', {}, ' ', externalLink(ui.commitUrl, 'View commit ' + shortSha(ui.commitSha))));
    }
    if (ui.kind === 'ok' && ui.openPath) {
      const openPath = ui.openPath;
      noticeBox.append(
        el(
          'span',
          {},
          ' ',
          button('Open recovered page', () => void ctx.openPage(openPath), {
            variant: 'primary',
            testid: 'history-open-recovered',
            title: 'Open ' + openPath + ' in the editor',
          })
        )
      );
    }
    box.append(noticeBox);
    return box;
  }

  function buildDeletedDetail(): HTMLElement | null {
    const item = deletedState.items.find((entry) => entry.path === deletedState.selectedPath);
    if (!item) return null;
    const details = deletedDetailsCache.get(item.sha);
    const wrap = el('section', {
      class: 'ad-studio-stack',
      'data-testid': 'history-deleted-detail',
      style: 'border-top:1px solid var(--sl-color-hairline-light);padding-top:0.65rem',
    });
    wrap.append(
      el(
        'div',
        { class: 'ad-studio-row' },
        el('strong', { class: 'ad-studio-list-title', text: 'Recover ' + item.path }),
        pill(item.renamedTo ? 'renamed away in ' + shortSha(item.sha) : 'deleted in ' + shortSha(item.sha), item.renamedTo ? 'warn' : 'err')
      ),
      el('p', {
        class: 'ad-studio-muted',
        style: 'margin:0',
        text:
          'Removed in commit ' +
          shortSha(item.sha) +
          ' · ' +
          formatDate(item.date) +
          ' · ' +
          (item.authorName || 'Unknown author') +
          ' · ' +
          firstLine(item.message),
      })
    );

    const preview = deletedPreview && deletedPreview.path === item.path ? deletedPreview : null;
    if (!preview || preview.loading) {
      wrap.append(
        loadingState('Loading the document as it existed before deletion…', 'history-deleted-preview-loading', 'preview')
      );
      return wrap;
    }
    if (preview.error) {
      wrap.append(
        errorState(preview.error, () => void selectDeletedItem(item.path), 'history-deleted-preview-error')
      );
      return wrap;
    }

    const previewBody = buildTextPreview(preview.text, DELETED_PREVIEW_LINES);
    wrap.append(
      el(
        'div',
        { class: 'ad-studio-row' },
        pill(previewBody.lines + ' line' + (previewBody.lines === 1 ? '' : 's'), 'neutral'),
        pill('Before deletion: parent ' + shortSha(preview.parentSha), 'info'),
        previewBody.empty ? pill('Empty document', 'warn') : null
      ),
      codeBlock(previewBody.body, { testid: 'history-deleted-preview' })
    );
    if (previewBody.empty) {
      wrap.append(notice('The earlier revision is empty, so it cannot be recovered as a page.', 'warn'));
      return wrap;
    }

    if (!recoveryDraft || recoveryFormKey !== item.path) {
      const suggestion = suggestRecoveryPath(item.path, ctx.config.contentRoot, snapshotPaths);
      recoveryDraft = {
        path: suggestion.collision && suggestion.suggestion ? suggestion.suggestion : suggestion.path,
        message: '',
      };
      recoveryFormKey = item.path;
    }
    const draft = recoveryDraft;
    const canRestore = ctx.can('restore');
    const pathInput = textInput({
      value: draft.path,
      testid: 'history-recovery-path',
      label: 'Recovery path',
      placeholder: 'src/content/docs/...',
      spellcheck: false,
    });
    pathInput.addEventListener('input', () => {
      if (recoveryDraft) recoveryDraft.path = pathInput.value;
    });
    const messageInput = textInput({
      value: draft.message,
      testid: 'history-recovery-message',
      label: 'Commit message',
      placeholder: 'docs: recover ' + item.path + ' as <target path>',
      spellcheck: false,
    });
    messageInput.addEventListener('input', () => {
      if (recoveryDraft) recoveryDraft.message = messageInput.value;
    });
    const suggestion = suggestRecoveryPath(item.path, ctx.config.contentRoot, snapshotPaths);
    const hint = suggestion.collision
      ? 'The original path ' +
        item.path +
        ' is currently in use' +
        (suggestion.suggestion ? '; suggested free path: ' + suggestion.suggestion : '') +
        '. Recovery never overwrites an existing page — choose a free path.'
      : 'The original path appears free; any .md/.mdx path inside the content root can be used. Existing pages are never overwritten.';

    wrap.append(
      el(
        'div',
        { class: 'ad-studio-fields' },
        el('div', { class: 'full' }, field('Recovery path (repository path)', pathInput, hint)),
        el(
          'div',
          { class: 'full' },
          field(
            'Commit message (optional)',
            messageInput,
            'Leave empty to use the default message: docs: recover ' + item.path + ' as <target path>.'
          )
        )
      )
    );

    const submit = button(recoveryBusy ? 'Recovering…' : 'Recover page', () => void recoverDeletedPage(), {
      variant: 'primary',
      testid: 'history-recovery-submit',
      disabled: !canRestore || recoveryBusy,
      title: !canRestore
        ? 'Your workspace role does not include the restore permission.'
        : 'Recover ' + item.path + ' as a new page in a new commit',
    });
    wrap.append(
      el(
        'div',
        { class: 'ad-studio-row' },
        submit,
        !canRestore ? pill('Restore permission required', 'warn', 'history-recovery-permission-pill') : null,
        pill('Creates a new page; never overwrites', 'neutral')
      ),
      buildRecoveryStatus()
    );
    return wrap;
  }

  async function scanDeleted(): Promise<void> {
    await loadDeletedPage(1, true);
  }

  async function loadOlderDeleted(): Promise<void> {
    if (!deletedState.hasMore) return;
    await loadDeletedPage(deletedState.nextPage, false);
  }

  async function loadDeletedPage(pageToLoad: number, reset: boolean): Promise<void> {
    if (deletedState.phase === 'scanning' || recoveryBusy) return;
    const seq = ++deletedScanSeq;
    const prior = deletedState;
    const page = reset ? 1 : Math.max(1, pageToLoad);
    deletedState = {
      phase: 'scanning',
      items: reset ? [] : prior.items,
      scanned: reset ? 0 : prior.scanned,
      failed: reset ? 0 : prior.failed,
      error: '',
      errorSource: null,
      selectedPath: reset ? null : prior.selectedPath,
      nextPage: page,
      hasMore: reset ? false : prior.hasMore,
      complete: reset ? false : prior.complete,
    };
    deletedProgressText = page === 1 ? 'Listing recent commits…' : 'Listing older commits (page ' + page + ')…';
    renderDeletedTab();
    ctx.setStatus(
      'idle',
      page === 1 ? 'Scanning recent commits for deleted documents…' : 'Loading older commits for deleted documents…'
    );
    try {
      const commits = await ctx.client.listCommits({ limit: DELETED_SCAN_LIMIT, page });
      if (seq !== deletedScanSeq || !host.isConnected) return;
      const seenBefore = reset ? new Set<string>() : deletedSeenCommitShas;
      const seenThisPage = new Set<string>();
      const uniqueCommits = commits.filter((commit) => {
        if (typeof commit.sha !== 'string' || commit.sha === '') return false;
        if (seenBefore.has(commit.sha) || seenThisPage.has(commit.sha)) return false;
        seenThisPage.add(commit.sha);
        return true;
      });
      const details: CommitDetails[] = [];
      const loadedShas: string[] = [];
      let pageFailed = 0;
      let lastError = '';
      for (let index = 0; index < uniqueCommits.length; index += 1) {
        const sha = uniqueCommits[index].sha;
        deletedProgressText =
          (page > 1 ? 'Reading older commit ' : 'Reading commit ') +
          (index + 1) +
          ' of ' +
          uniqueCommits.length +
          (page > 1 ? ' (page ' + page + ')' : '') +
          '…';
        renderDeletedStatus();
        try {
          const detail = await ctx.client.getCommitDetails(sha);
          if (seq !== deletedScanSeq || !host.isConnected) return;
          loadedShas.push(sha);
          details.push(detail);
        } catch (err) {
          pageFailed += 1;
          lastError = studioErrorMessage(err, 'Reading commit ' + shortSha(sha));
        }
      }
      if (seq !== deletedScanSeq || !host.isConnected) return;
      if (commits.length > 0 && details.length === 0 && (uniqueCommits.length > 0 || page === 1)) {
        throw new Error(lastError || 'GitHub did not return commit details for any scanned commit.');
      }
      if (reset) {
        deletedPreviewSeq += 1;
        deletedDetailsCache.clear();
        deletedSeenCommitShas.clear();
        deletedPreview = null;
        recoveryDraft = null;
        recoveryFormKey = null;
        recoveryUi = { kind: 'idle', message: '' };
      }
      for (const sha of seenThisPage) deletedSeenCommitShas.add(sha);
      for (let index = 0; index < details.length; index += 1) {
        const sha = loadedShas[index];
        const detail = details[index];
        deletedDetailsCache.set(sha, detail);
        if (detail.sha) deletedDetailsCache.set(detail.sha, detail);
      }
      const pageState = deletedScanPageState(page, DELETED_SCAN_LIMIT, commits.length);
      const pageRemoved = extractRemovedFiles(details, ['.md', '.mdx']).filter((entry) =>
        /\.(?:md|mdx)$/i.test(entry.path)
      );
      const items = mergeRemovedFiles(reset ? [] : prior.items, pageRemoved, ['.md', '.mdx']);
      const keptSelection =
        !reset && prior.selectedPath && items.some((entry) => entry.path === prior.selectedPath)
          ? prior.selectedPath
          : null;
      deletedState = {
        phase: 'done',
        items,
        scanned: (reset ? 0 : prior.scanned) + details.length,
        failed: (reset ? 0 : prior.failed) + pageFailed,
        error: '',
        errorSource: null,
        selectedPath: keptSelection,
        nextPage: pageState.nextPage,
        hasMore: pageState.hasMore,
        complete: pageState.complete,
      };
      const summary = summarizeDeletedScan({
        scanned: deletedState.scanned,
        failed: deletedState.failed,
        found: items.length,
        hasMore: deletedState.hasMore,
        branch: ctx.config.branch,
      });
      ctx.setStatus(summary.tone, summary.status);
    } catch (err) {
      if (seq !== deletedScanSeq || !host.isConnected) return;
      const message = studioErrorMessage(err, reset ? 'Scanning recent commits' : 'Loading older commits');
      if (!reset || prior.phase === 'done') {
        deletedState = { ...prior, phase: 'done', error: message, errorSource: reset ? 'scan' : 'older' };
      } else {
        deletedState = {
          phase: 'error',
          items: [],
          scanned: 0,
          failed: 0,
          error: message,
          errorSource: 'scan',
          selectedPath: null,
          nextPage: 2,
          hasMore: false,
          complete: false,
        };
      }
      ctx.setStatus('err', message);
    }
    if (seq !== deletedScanSeq || !host.isConnected) return;
    deletedProgressText = '';
    renderDeletedTab();
  }

  async function selectDeletedItem(path: string): Promise<void> {
    if (recoveryBusy) return;
    const item = deletedState.items.find((entry) => entry.path === path);
    if (!item) return;
    if (
      deletedState.selectedPath === path &&
      deletedPreview &&
      deletedPreview.path === path &&
      !deletedPreview.loading &&
      !deletedPreview.error &&
      recoveryFormKey === path
    ) {
      return;
    }
    const seq = ++deletedPreviewSeq;
    deletedState.selectedPath = path;
    deletedPreview = { path, parentSha: '', text: '', loading: true, error: '' };
    recoveryDraft = null;
    recoveryFormKey = null;
    recoveryUi = { kind: 'idle', message: '' };
    const suggestion = suggestRecoveryPath(item.path, ctx.config.contentRoot, snapshotPaths);
    recoveryDraft = {
      path: suggestion.collision && suggestion.suggestion ? suggestion.suggestion : suggestion.path,
      message: '',
    };
    recoveryFormKey = path;
    renderDeletedTab();

    const details = deletedDetailsCache.get(item.sha);
    const parentSha = details?.parents?.[0] ?? '';
    if (!parentSha) {
      deletedPreview = {
        path,
        parentSha: '',
        text: '',
        loading: false,
        error: details
          ? 'The deleting commit ' +
            shortSha(item.sha) +
            ' has no parent commit, so there is no earlier revision of this document to read from GitHub.'
          : 'Commit details for ' + shortSha(item.sha) + ' are not available. Run the scan again.',
      };
      if (host.isConnected && seq === deletedPreviewSeq) renderDeletedTab();
      return;
    }
    try {
      const file = await ctx.client.readTextAt(item.path, parentSha);
      if (seq !== deletedPreviewSeq || !host.isConnected) return;
      if (!file) {
        deletedPreview = {
          path,
          parentSha,
          text: '',
          loading: false,
          error:
            'Could not read ' +
            item.path +
            ' at parent commit ' +
            shortSha(parentSha) +
            '. The file may be unavailable at that revision or too large for the GitHub Contents API.',
        };
      } else {
        deletedPreview = { path, parentSha, text: file.text, loading: false, error: '' };
      }
    } catch (err) {
      if (seq !== deletedPreviewSeq || !host.isConnected) return;
      deletedPreview = {
        path,
        parentSha,
        text: '',
        loading: false,
        error: studioErrorMessage(err, 'Reading the deleted document'),
      };
    }
    if (seq !== deletedPreviewSeq || !host.isConnected) return;
    renderDeletedTab();
  }

  async function recoverDeletedPage(): Promise<void> {
    if (recoveryBusy) return;
    const item = deletedState.items.find((entry) => entry.path === deletedState.selectedPath);
    const preview = deletedPreview;
    if (!item || !preview || preview.path !== item.path || preview.error || preview.loading || !preview.parentSha) {
      recoveryUi = {
        kind: 'error',
        message: 'Load the deleted document preview before recovering it.',
      };
      if (host.isConnected) renderDeletedTab();
      return;
    }
    if (!preview.text.trim()) {
      recoveryUi = { kind: 'error', message: 'The earlier revision is empty, so it cannot be recovered.' };
      if (host.isConnected) renderDeletedTab();
      return;
    }
    if (!recoveryDraft) recoveryDraft = { path: item.path, message: '' };
    const draft = recoveryDraft;
    const targetPath = draft.path.trim();
    const message = draft.message.trim();
    recoveryBusy = true;
    recoveryUi = { kind: 'busy', message: 'Validating the recovery path against the latest commit…' };
    renderDeletedTab();
    ctx.setStatus('idle', 'Preparing recovery of ' + item.path + '…');
    let committed = false;

    try {
      assertPermission(ctx, 'restore');
      if (!targetPath) throw new Error('Enter a repository path for the recovered page.');
      const client = ctx.client;
      const head = await client.resolveHead();
      const existingSha = await client.remoteShaAt(targetPath, head);
      if (existingSha !== null) {
        const suggestion = suggestRecoveryPath(item.path, ctx.config.contentRoot, [...snapshotPaths, targetPath]);
        throw new Error(
          targetPath +
            ' already exists on ' +
            ctx.config.branch +
            ' (blob ' +
            shortSha(existingSha) +
            '). Recovery never overwrites an existing page. Choose a different path' +
            (suggestion.suggestion && suggestion.suggestion !== targetPath
              ? ', for example ' + suggestion.suggestion
              : '') +
            '.'
        );
      }
      const plan = prepareRecoveryPlan({
        targetPath,
        deletedFrom: item.path,
        content: preview.text,
        existingSha,
        message: message || undefined,
        allowOverwrite: false,
      });
      recoveryUi = { kind: 'busy', message: 'Waiting for confirmation…' };
      if (host.isConnected) renderDeletedTab();
      const confirmed = await ctx.confirm({
        title: 'Recover deleted page?',
        message:
          'Create ' +
          plan.targetPath +
          ' from the version of ' +
          item.path +
          ' that existed before commit ' +
          shortSha(item.sha) +
          '?',
        detail: [
          ...plan.summary.willReverseSummary,
          'Recovered from: ' + item.path + ' at parent commit ' + shortSha(preview.parentSha),
          'Target path: ' + plan.targetPath,
          '',
          'This creates a new commit on ' +
            ctx.config.branch +
            '; Git history is preserved and no force-push is used.',
        ].join('\n'),
        confirmLabel: 'Recover page',
        danger: false,
      });
      if (!confirmed) {
        recoveryBusy = false;
        if (host.isConnected) {
          recoveryUi = { kind: 'info', message: 'Recovery cancelled. Nothing was committed.' };
          renderDeletedTab();
          ctx.setStatus('idle', 'Recovery cancelled. Nothing was committed.');
        }
        return;
      }
      if (!host.isConnected) {
        recoveryBusy = false;
        return;
      }
      recoveryUi = { kind: 'busy', message: 'Committing the recovered page…' };
      renderDeletedTab();
      ctx.setStatus('idle', 'Committing recovered page to ' + ctx.config.branch + '…');
      const request = buildRestoreCommitRequest(plan, head);
      const result = await client.commitFiles(request);
      committed = true;
      recoveryBusy = false;
      recoveryUi = {
        kind: 'ok',
        title: 'Recovered',
        message:
          'Recovered ' +
          item.path +
          ' as ' +
          plan.targetPath +
          ' in new commit ' +
          shortSha(result.commitSha) +
          '.',
        commitSha: result.commitSha,
        commitUrl: result.commitUrl,
        openPath: plan.targetPath,
      };
      ctx.toast(
        'ok',
        'Deleted page recovered',
        'Recovered ' + item.path + ' as ' + plan.targetPath + ' in commit ' + shortSha(result.commitSha) + '.',
        result.commitUrl
      );
      ctx.setStatus('ok', 'Recovered ' + plan.targetPath + ' in commit ' + shortSha(result.commitSha));
      try {
        await ctx.logActivity({
          type: 'document.restored',
          summary: 'Recovered deleted page ' + item.path + ' as ' + plan.targetPath,
          targetPath: plan.targetPath,
          commitSha: result.commitSha,
        });
      } catch {
        /* activity history is best effort */
      }
      try {
        await ctx.repositoryChanged();
      } catch {
        /* the commit already landed; refreshing caches is best effort */
      }
      if (!host.isConnected) return;
      const pageBeforeRefresh = selectedPagePath;
      try {
        const refreshed = await ctx.getSnapshot(true);
        if (!host.isConnected) return;
        applySnapshot(refreshed, false);
      } catch {
        /* recovery already succeeded; snapshot refresh is best effort */
      }
      if (!host.isConnected) return;
      renderDeletedTab();
      renderAssetsBody();
      if (selectedPagePath && selectedPagePath !== pageBeforeRefresh) {
        // Recovery created the first page in scope; load its fresh history.
        void loadPageCommits(selectedPagePath, { append: false });
      }
      renderCommits();
      renderCompare();
    } catch (err) {
      recoveryBusy = false;
      if (committed) return;
      const text = studioErrorMessage(err, 'Recovering the deleted page');
      if (host.isConnected) {
        recoveryUi = { kind: 'error', message: text };
        renderDeletedTab();
        ctx.setStatus('err', text);
        ctx.toast('err', 'Recovery failed', text);
      }
    }
  }

  /* ----------------------------------------------------------- assets tab */

  function ensureAssetsLoaded(): void {
    if (!snapshotLoaded || snapshotError) {
      renderAssetsBody();
      return;
    }
    if (activeTab === 'assets' && !assetsInitialized) {
      assetsInitialized = true;
      if (selectedAssetPath) {
        void loadAssetCommits(selectedAssetPath);
      } else {
        renderAssetsBody();
      }
      return;
    }
    renderAssetsBody();
  }

  function selectAsset(path: string): void {
    selectedAssetPath = path;
    assetsInitialized = true;
    assetSelectedSha = null;
    assetPreview = null;
    assetRestoreUi = { kind: 'idle', message: '' };
    if (assetSelect.value !== path) refreshAssetOptions(path);
    void loadAssetCommits(path);
  }

  async function loadAssetCommits(path: string): Promise<void> {
    const seq = ++assetCommitsSeq;
    assetPreviewSeq += 1;
    assetState = { path, items: [], loading: true, error: '' };
    assetSelectedSha = null;
    assetPreview = null;
    if (host.isConnected) renderAssetsBody();
    ctx.setStatus('idle', 'Loading asset history for ' + path + '…');
    try {
      const commits = await ctx.client.listCommits({ path, limit: ASSET_COMMIT_LIMIT });
      if (seq !== assetCommitsSeq || !host.isConnected || selectedAssetPath !== path) return;
      assetState = { path, items: commits.filter((commit) => commit.sha), loading: false, error: '' };
      ctx.setStatus(
        'ok',
        assetState.items.length + ' revision' + (assetState.items.length === 1 ? '' : 's') + ' for ' + path
      );
      const latest = assetState.items[0]?.sha ?? null;
      if (latest) {
        assetSelectedSha = latest;
        assetPreview = { path, sha: latest, loading: true, error: '', base64: '', size: 0, blobSha: '' };
        renderAssetsBody();
        await loadAssetPreview(path, latest);
        return;
      }
      renderAssetsBody();
    } catch (err) {
      if (seq !== assetCommitsSeq || !host.isConnected || selectedAssetPath !== path) return;
      assetState = {
        path,
        items: [],
        loading: false,
        error: studioErrorMessage(err, 'Loading asset history'),
      };
      ctx.setStatus('err', assetState.error);
      renderAssetsBody();
    }
  }

  async function loadAssetPreview(path: string, sha: string): Promise<void> {
    const seq = ++assetPreviewSeq;
    assetPreview = { path, sha, loading: true, error: '', base64: '', size: 0, blobSha: '' };
    if (host.isConnected) renderAssetsBody();
    ctx.setStatus('idle', 'Loading ' + path + ' at ' + shortSha(sha) + '…');
    try {
      const blob = await ctx.client.readBinaryAt(path, sha);
      if (seq !== assetPreviewSeq || !host.isConnected || selectedAssetPath !== path) return;
      if (!blob) {
        assetPreview = {
          path,
          sha,
          loading: false,
          error:
            'Revision ' +
            shortSha(sha) +
            ' does not contain ' +
            path +
            '. The asset may not exist at that commit or may be too large for the Contents API.',
          base64: '',
          size: 0,
          blobSha: '',
        };
        ctx.setStatus('warn', 'Asset not available at revision ' + shortSha(sha));
      } else {
        assetPreview = {
          path,
          sha,
          loading: false,
          error: '',
          base64: blob.base64,
          size: blob.size,
          blobSha: blob.sha,
        };
        ctx.setStatus('ok', 'Previewing ' + path + ' at ' + shortSha(sha));
      }
    } catch (err) {
      if (seq !== assetPreviewSeq || !host.isConnected || selectedAssetPath !== path) return;
      assetPreview = {
        path,
        sha,
        loading: false,
        error: studioErrorMessage(err, 'Loading the asset revision'),
        base64: '',
        size: 0,
        blobSha: '',
      };
      ctx.setStatus('err', assetPreview.error);
    }
    if (seq !== assetPreviewSeq || !host.isConnected) return;
    renderAssetsBody();
  }

  function selectAssetRevision(sha: string): void {
    if (!selectedAssetPath || assetRestoreBusy) return;
    assetSelectedSha = sha;
    if (assetRestoreUi.kind !== 'ok') assetRestoreUi = { kind: 'idle', message: '' };
    renderAssetsBody();
    void loadAssetPreview(selectedAssetPath, sha);
  }

  async function restoreSelectedAsset(): Promise<void> {
    if (assetRestoreBusy) return;
    const path = selectedAssetPath;
    const target = assetSelectedSha;
    assetRestoreBusy = true;
    assetRestoreUi = { kind: 'busy', message: 'Checking the latest asset on GitHub…' };
    renderAssetsBody();
    ctx.setStatus('idle', 'Preparing asset restore…');
    let committed = false;

    try {
      assertPermission(ctx, 'manage_assets');
      if (!path || !target) throw new Error('Select an asset revision to restore.');
      const client = ctx.client;
      const head = await client.resolveHead();
      const currentSha = await client.remoteShaAt(path, head);
      if (!currentSha) {
        throw new Error(
          'The asset ' +
            path +
            ' no longer exists on ' +
            ctx.config.branch +
            '. Asset history can only restore a version of an existing asset.'
        );
      }
      const blob = await client.readBinaryAt(path, target);
      if (!blob) {
        throw new Error('Revision ' + shortSha(target) + ' does not contain ' + path + '.');
      }
      const plan = prepareAssetRestorePlan({
        path,
        currentSha,
        targetSha: target,
        base64: blob.base64,
      });
      assetRestoreUi = { kind: 'busy', message: 'Waiting for confirmation…' };
      if (host.isConnected) renderAssetsBody();
      const confirmed = await ctx.confirm({
        title: 'Restore this asset version?',
        message: 'Restore ' + path + ' to revision ' + shortSha(target) + '?',
        detail: [
          'The current asset (' + shortSha(currentSha) + ') will be replaced by the version from ' + shortSha(target) + '.',
          '',
          'This creates a new commit on ' +
            ctx.config.branch +
            '; Git history is preserved and no force-push is used.',
        ].join('\n'),
        confirmLabel: 'Restore asset',
        danger: false,
      });
      if (!confirmed) {
        assetRestoreBusy = false;
        if (host.isConnected) {
          assetRestoreUi = { kind: 'info', message: 'Asset restore cancelled. Nothing was committed.' };
          renderAssetsBody();
          ctx.setStatus('idle', 'Asset restore cancelled. Nothing was committed.');
        }
        return;
      }
      if (!host.isConnected) {
        assetRestoreBusy = false;
        return;
      }
      assetRestoreUi = { kind: 'busy', message: 'Committing the restored asset…' };
      renderAssetsBody();
      ctx.setStatus('idle', 'Committing restored asset to ' + ctx.config.branch + '…');
      // buildRestoreCommitRequest is typed for text plan files; build the same guarded request from the asset plan.
      const request: CommitRequest = {
        message: plan.message,
        files: plan.files.map((file) => ({ path: file.path, content: file.content, encoding: file.encoding })),
        expectedShas: plan.expectedShas,
        expectedHeadSha: head,
      };
      const result = await client.commitFiles(request);
      committed = true;
      assetRestoreBusy = false;
      assetRestoreUi = {
        kind: 'ok',
        message:
          'New commit ' +
          shortSha(result.commitSha) +
          ' restores ' +
          path +
          ' to ' +
          shortSha(target) +
          '. Git history was preserved.',
        commitSha: result.commitSha,
        commitUrl: result.commitUrl,
      };
      ctx.toast(
        'ok',
        'Asset restored',
        'New commit ' + shortSha(result.commitSha) + ' restores ' + path + ' to ' + shortSha(target) + '.',
        result.commitUrl
      );
      ctx.setStatus('ok', 'Restored ' + path + ' to ' + shortSha(target) + ' in commit ' + shortSha(result.commitSha));
      try {
        await ctx.logActivity({
          type: 'asset.restored',
          summary: 'Restored asset ' + path + ' to ' + shortSha(target),
          targetPath: path,
          commitSha: result.commitSha,
        });
      } catch {
        /* activity history is best effort */
      }
      try {
        await ctx.repositoryChanged();
      } catch {
        /* the commit already landed; refreshing caches is best effort */
      }
      if (!host.isConnected) return;
      try {
        const refreshed = await ctx.getSnapshot(true);
        if (!host.isConnected) return;
        applySnapshot(refreshed, false);
      } catch {
        /* asset restore already succeeded; snapshot refresh is best effort */
      }
      if (!host.isConnected) return;
      await loadAssetCommits(path);
    } catch (err) {
      assetRestoreBusy = false;
      if (committed) return;
      const text = studioErrorMessage(err, 'Restoring the asset');
      if (host.isConnected) {
        assetRestoreUi = { kind: 'error', message: text };
        renderAssetsBody();
        ctx.setStatus('err', text);
        ctx.toast('err', 'Asset restore failed', text);
      }
    }
  }

  function renderAssetsBody(): void {
    syncSelectorDisabled();
    assetBodyHost.replaceChildren();
    if (snapshotError) {
      assetBodyHost.append(errorState(snapshotError, () => void loadSnapshot(), 'history-assets-error'));
      return;
    }
    if (!snapshotLoaded) {
      assetBodyHost.append(loadingState('Loading assets from GitHub…', 'history-assets-loading', 'cards'));
      return;
    }
    if (!assets.length) {
      assetBodyHost.append(
        emptyState(
          'No image assets found',
          ctx.project
            ? 'No images were found under ' + ctx.project.name + '.'
            : 'No images were found in the repository snapshot.',
          [],
          'history-assets-empty'
        )
      );
      return;
    }
    if (!selectedAssetPath) {
      assetBodyHost.append(
        emptyState('Choose an asset', 'Select an image asset above to inspect its commit history.', [], 'history-assets-empty')
      );
      return;
    }

    /* left: asset revisions */
    const left = el('div', { class: 'ad-studio-stack' });
    left.append(el('strong', { class: 'ad-studio-list-title', text: 'Asset revisions' }));
    if (assetState.loading && assetState.path === selectedAssetPath && !assetState.items.length) {
      left.append(loadingState('Loading asset commits from GitHub…', 'history-asset-revisions-loading', 'list'));
    } else if (assetState.error && assetState.path === selectedAssetPath && !assetState.items.length) {
      left.append(
        errorState(assetState.error, () => void loadAssetCommits(selectedAssetPath as string), 'history-asset-revisions-error')
      );
    } else if (!assetState.items.length || assetState.path !== selectedAssetPath) {
      if (!assetState.loading) {
        left.append(
          emptyState(
            'No commits for this asset',
            'GitHub returned no commits touching ' + selectedAssetPath + ' on ' + ctx.config.branch + '.',
            [button('Retry', () => void loadAssetCommits(selectedAssetPath as string), { testid: 'history-asset-retry' })],
            'history-asset-revisions-empty'
          )
        );
      }
    } else {
      const rows = assetState.items.map((commit, index) => {
        const active = commit.sha === assetSelectedSha;
        const latest = index === 0;
        const viewButton = button(active ? 'Viewing' : 'Preview', () => selectAssetRevision(commit.sha), {
          variant: active ? 'primary' : 'ghost',
          testid: 'history-asset-view-' + commit.sha,
          disabled: assetRestoreBusy,
          title: 'Preview ' + selectedAssetPath + ' at revision ' + shortSha(commit.sha),
        });
        viewButton.setAttribute('aria-pressed', active ? 'true' : 'false');
        return el(
          'div',
          {
            class: 'ad-studio-list-item' + (active ? ' is-selected' : ''),
            'data-testid': 'history-asset-revision-item',
            'data-sha': commit.sha,
            role: 'listitem',
          },
          el(
            'div',
            { class: 'ad-studio-list-main' },
            el('span', { class: 'ad-studio-list-title', text: firstLine(commit.message), title: commit.message }),
            el(
              'span',
              { class: 'ad-studio-list-meta' },
              el('span', { text: commit.author || 'Unknown author' }),
              el('span', { text: formatDate(commit.date) }),
              el('span', { class: 'ad-studio-mono', text: shortSha(commit.sha) }),
              commit.htmlUrl ? externalLink(commit.htmlUrl, 'GitHub') : null,
              latest ? pill('Latest', 'neutral', 'history-asset-latest-' + commit.sha) : null
            )
          ),
          el('div', { class: 'ad-studio-list-actions' }, viewButton)
        );
      });
      left.append(
        el('div', { class: 'ad-studio-list', 'data-testid': 'history-asset-revision-list', role: 'list' }, ...rows)
      );
    }

    /* right: preview */
    const right = el('div', { class: 'ad-studio-stack' });
    const previewWrap = el('div', { class: 'ad-studio-stack', 'data-testid': 'history-asset-preview' });
    previewWrap.append(
      el(
        'div',
        { class: 'ad-studio-row' },
        el('strong', { class: 'ad-studio-list-title', text: selectedAssetPath }),
        assetSelectedSha ? pill('Revision ' + shortSha(assetSelectedSha), 'info') : null
      )
    );
    const selectedCommit = assetState.items.find((commit) => commit.sha === assetSelectedSha);
    const currentPreview = assetPreview;
    if (
      !assetSelectedSha ||
      !currentPreview ||
      currentPreview.path !== selectedAssetPath ||
      currentPreview.sha !== assetSelectedSha
    ) {
      previewWrap.append(el('p', { class: 'ad-studio-muted', text: 'Select a revision to preview this asset.' }));
    } else if (currentPreview.loading) {
      previewWrap.append(loadingState('Loading asset from GitHub…', 'history-asset-preview-loading', 'preview'));
    } else if (currentPreview.error) {
      previewWrap.append(
        errorState(
          currentPreview.error,
          () => void loadAssetPreview(currentPreview.path, currentPreview.sha),
          'history-asset-preview-error'
        )
      );
    } else {
      const mime = assetMime(selectedAssetPath);
      const base64 = currentPreview.base64.replace(/\s+/g, '');
      const img = el('img', {
        'data-testid': 'history-asset-image',
        src: 'data:' + mime + ';base64,' + base64,
        alt: 'Preview of ' + selectedAssetPath + ' at revision ' + shortSha(assetSelectedSha),
        style: 'max-width:100%;height:auto;display:block;margin:0 auto',
      });
      previewWrap.append(
        el(
          'div',
          {
            style:
              'overflow:auto;max-height:26rem;border:1px solid var(--sl-color-hairline-light);border-radius:0.4rem;background:var(--vw-canvas);padding:0.5rem',
          },
          img
        ),
        el(
          'dl',
          { class: 'ad-studio-kv' },
          el('dt', { text: 'Revision' }),
          el(
            'dd',
            {},
            el('span', { class: 'ad-studio-mono', text: assetSelectedSha }),
            selectedCommit ? ' · ' + formatDate(selectedCommit.date) : '',
            selectedCommit ? ' · ' + firstLine(selectedCommit.message) : ''
          ),
          el('dt', { text: 'Blob SHA' }),
          el('dd', { class: 'ad-studio-mono', text: currentPreview.blobSha || '—' }),
          el('dt', { text: 'MIME type' }),
          el('dd', { text: mime }),
          el('dt', { text: 'Size' }),
          el(
            'dd',
            {
              text:
                formatBytes(currentPreview.size) +
                ' · ' +
                base64.length.toLocaleString('en-US') +
                ' base64 characters',
            }
          )
        )
      );
    }
    right.append(previewWrap);

    /* right: restore */
    const latestSha = assetState.items[0]?.sha ?? null;
    const isLatest = assetSelectedSha !== null && assetSelectedSha === latestSha;
    const canRestoreAsset = ctx.can('manage_assets');
    const canPreview = !!currentPreview && !currentPreview.loading && !currentPreview.error;
    const restoreBtn = button('Restore this asset', () => void restoreSelectedAsset(), {
      variant: 'primary',
      testid: 'history-asset-restore-button',
      disabled: !canRestoreAsset || assetRestoreBusy || !assetSelectedSha || isLatest || !canPreview,
      title: !canRestoreAsset
        ? 'Your workspace role does not include the manage_assets permission.'
        : isLatest
          ? 'The selected revision is already the latest version of this asset. Choose an older revision to restore it.'
          : 'Restore ' + selectedAssetPath + ' to ' + shortSha(assetSelectedSha) + ' as a new commit',
    });
    const restoreHost = el('div', {
      class: 'ad-studio-stack',
      style: 'border-top:1px solid var(--sl-color-hairline-light);padding-top:0.6rem',
    });
    restoreHost.append(
      el(
        'div',
        { class: 'ad-studio-row' },
        el('strong', { class: 'ad-studio-list-title', text: 'Restore asset' }),
        restoreBtn,
        isLatest
          ? pill('Latest revision (current)', 'neutral', 'history-asset-restore-current')
          : assetSelectedSha
            ? pill('Historical revision', 'info')
            : null,
        !canRestoreAsset ? pill('Manage assets permission required', 'warn', 'history-asset-restore-permission-pill') : null
      ),
      el(
        'div',
        { class: 'ad-studio-notice ad-tone-bg-info', 'data-testid': 'history-asset-restore-confirm', role: 'note' },
        el('strong', { text: 'Creates a new commit: ' }),
        el('span', {
          text:
            'Restoring an asset adds a new commit on ' +
            ctx.config.branch +
            ' with the selected image; Git history is preserved and no force-push is used.',
        })
      )
    );
    const ui = assetRestoreUi;
    const statusBox = el('div', {
      class: 'ad-studio-notice ad-tone-bg-' + toneForUi(ui.kind),
      'data-testid': 'history-asset-restore-status',
      role: ui.kind === 'error' ? 'alert' : 'status',
      'aria-live': 'polite',
    });
    if (ui.kind === 'idle') {
      statusBox.append(
        el('span', {
          text: 'Choose an older revision in the list, then restore it as a new commit. Earlier asset versions stay in Git history.',
        })
      );
    } else {
      statusBox.append(
        el('strong', {
          text:
            ui.kind === 'ok'
              ? 'Asset restored: '
              : ui.kind === 'error'
                ? 'Asset restore failed: '
                : ui.kind === 'busy'
                  ? 'Asset restore in progress: '
                  : 'Asset restore: ',
        }),
        el('span', { text: ui.message })
      );
      if (ui.commitSha && ui.commitUrl) {
        statusBox.append(el('span', {}, ' ', externalLink(ui.commitUrl, 'View commit ' + shortSha(ui.commitSha))));
      }
    }
    restoreHost.append(statusBox);
    right.append(restoreHost);

    assetBodyHost.append(el('div', { class: 'ad-studio-grid cols-side-main' }, left, right));
  }

  /* --------------------------------------------------------- snapshot load */

  async function loadSnapshot(): Promise<void> {
    snapshotLoaded = false;
    snapshotError = '';
    setModuleStatus('info', '');
    pageState = { path: null, items: [], loading: false, error: '', nextPage: 1, hasMore: false };
    baseSha = null;
    targetSha = null;
    comparison = null;
    frontmatter = null;
    compareError = '';
    compareLoading = false;
    planPreview = [];
    pageRestoreUi = { kind: 'idle', message: '' };
    renderPageRestoreStatus();
    renderCommits();
    renderCompare();
    renderDeletedTab();
    renderAssetsBody();
    try {
      const snap = await ctx.getSnapshot();
      if (!host.isConnected) return;
      snapshotLoaded = true;
      snapshotError = '';
      applySnapshot(snap, true);
      if (selectedPagePath) {
        pageRestoreUi = { kind: 'idle', message: '' };
        planPreview = [];
        renderPageRestoreStatus();
        await loadPageCommits(selectedPagePath, { append: false });
      } else {
        renderCommits();
        renderCompare();
      }
      ensureAssetsLoaded();
      renderDeletedTab();
    } catch (err) {
      if (!host.isConnected) return;
      snapshotLoaded = false;
      snapshotError = studioErrorMessage(err, 'Loading pages and assets');
      setModuleStatus('err', snapshotError);
      ctx.setStatus('err', snapshotError);
      renderCommits();
      renderCompare();
      renderDeletedTab();
      renderAssetsBody();
    }
  }

  /* ------------------------------------------------------------- tabs */

  function switchTab(next: HistoryTab): void {
    activeTab = next;
    setVisible(pagesPanel, next === 'pages');
    setVisible(deletedPanel, next === 'deleted');
    setVisible(assetsPanel, next === 'assets');
    const entries: Array<[HistoryTab, HTMLButtonElement]> = [
      ['pages', pagesTabBtn],
      ['deleted', deletedTabBtn],
      ['assets', assetsTabBtn],
    ];
    for (const [id, btn] of entries) {
      const on = id === next;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    if (next === 'assets') ensureAssetsLoaded();
    if (next === 'deleted') renderDeletedTab();
  }

  await loadSnapshot();
}
