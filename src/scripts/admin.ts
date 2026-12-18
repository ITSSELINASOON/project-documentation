/*
 * Documentation console.
 *
 * The console is a word processor on top of GitHub: the repository stays the
 * database, every save is one commit, and nothing is ever written without a
 * review step. This file owns the shell, the data (projects, pages, images),
 * validation and the GitHub calls; the WYSIWYG editing surface lives behind
 * the createEditorRuntime() contract in ./editor/.
 *
 * Security rules that shape the code:
 * - the personal access token is never rendered, logged, or placed in a URL;
 * - every repository/user string reaches the DOM through textContent or esc();
 * - the preview is a sandboxed iframe fed by a pure renderer, so repository
 *   content can never execute in this page (which is where the token lives).
 */

import { createEditorRuntime } from './editor/index.ts';
import type {
  DocumentImage,
  EditorAsset,
  EditorPageLink,
  EditorRuntime,
  ImageAlign,
  ImageUploadDetails,
  LinkFeedback,
} from './editor/controller.ts';
import { createSourceEditor, type SourceEditorController } from './editor/source-editor.ts';
import { iconSvg } from './editor/icons.ts';
import { createOutline, type OutlineController } from './console/outline.ts';
import { createInspector, type InspectorController } from './console/inspector.ts';
import { skeletonAssetCards, skeletonRows, skeletonState } from './console/skeleton.ts';
import { openCommandCenter, isCommandCenterOpen } from './console/command-center.ts';
import { createStudioController, type StudioController } from './console/studio/index.ts';
import { STUDIO_MODULES, type StudioContext, type StudioModuleId, type StudioSnapshot } from './console/studio/types.ts';
import {
  DEFAULT_WORKSPACE_PREFERENCES,
  CMS_PATHS,
  type ActivityData,
  type ActivityEvent,
  type ActivityType,
  type CmsPermission,
  type CmsRole,
  type CommandItem,
  type SearchDoc,
  type WorkspacePreferences,
} from '../lib/cms/models.ts';
import {
  DEFAULT_COLLABORATION,
  resolveActorRole,
  roleCan,
  validateCollaborationData,
} from '../lib/cms/permissions.ts';
import {
  loadPreferences,
  recordCommandUse,
  recordRecentDocument,
  savePreferences,
  visibleDashboardWidgets,
  workspaceCssVars,
} from '../lib/cms/workspace.ts';
import { buildSearchIndex, searchDocuments } from '../lib/cms/search.ts';
import { CmsStore } from '../lib/cms/store.ts';
import {
  buildDraftConflictModel,
  createDraftConflictView,
  type DraftConflictModel,
  type DraftConflictView,
} from './console/conflict-view.ts';
import { prepareResolvedDraftContent } from '../lib/console/draft-resolution.ts';
import {
  GitHubClient,
  GitHubError,
  repoPathForAsset,
  type CommitFile,
  type RepoInfo,
  type RepoText,
} from '../lib/editor/github.ts';
import {
  liveUrlForPage,
  pageDisplayPath,
  parsePage,
  serializePage,
  type PageSnapshot,
} from '../lib/editor/page.ts';
import {
  applyMeta,
  createFrontmatter,
  joinPage,
  parseFrontmatter,
  readMeta,
  readPreviewMeta,
  validateFrontmatterText,
} from '../lib/editor/frontmatter.ts';
import { countWords, validatePage, walkNodes, type Issue } from '../lib/editor/validation.ts';
import type { DocNode, EditorDocument, Eol, PageMeta, PreviewMeta } from '../lib/editor/types.ts';
import {
  collectDocumentDiagnostics,
  collectOutlineHeadings,
  computeDocumentStats,
  type OutlineHeading,
} from '../lib/editor/document-stats.ts';
import { pageRoute, resolveInternalRoute } from '../lib/editor/routes.ts';
import { lineColumnAt } from '../lib/editor/source-logic.ts';
import {
  draftHasRemoteChanges,
  draftIsRedundant,
  pruneDrafts,
  readDraft,
  removeDraft,
  writeDraft,
  type DraftPendingImage,
  type DraftStorage,
  type LocalDraft,
} from '../lib/console/drafts.ts';
import { PREVIEW_ACCURACY_NOTE, renderPreviewDocument } from '../lib/editor/preview.ts';
import { FALLBACK_ACCENT, FALLBACK_ACCENT_LIGHT, hexColor, safeAccent } from '../lib/project-meta.ts';
import { buildDashboardModel, type DashboardModel } from '../lib/dashboard.ts';
import {
  findPageCollision,
  normalizePageRelPath,
  pagePathInProject,
  projectDirectory,
  projectRelativePath,
  relativePageHref,
  validateProjectSlug,
} from '../lib/console/page-paths.ts';
import {
  assetDirectoryForPage,
  assetExtension,
  assetSrcForPage,
  imageExtensionForMime,
  isAssetRepoPath,
  mimeForAssetExtension,
  resolveAssetFileName,
  validateImageFile,
} from '../lib/console/assets.ts';
import { checkLinkHref } from '../lib/editor/url-policy.ts';
import {
  deletePages,
  duplicatePages,
  executeMove,
  listContentPages,
  listPagesUnder,
  prepareMove,
  prepareProjectDeletion,
  deleteProjectTree,
  type MovePreparation,
} from '../lib/console/page-ops.ts';
import {
  collectAssetInventory,
  deleteAsset,
  replaceAsset,
  sharedAssetDirectory,
  uploadAssets,
  type AssetEntry,
  type AssetInventory,
} from '../lib/console/asset-ops.ts';
import { ACTIONS_URL, BASE as SITE_BASE, REPO_URL, SITE } from '../../site.config.mjs';

const SS_TOKEN = 'vw.docs.session-token';
const LS_TOKEN = 'vw.docs.token';
const LS_REMEMBER = 'vw.docs.token.remember';
const LS_THEME = 'vw.docs.theme';

const FM_KNOWN_KEYS = new Set(['title', 'description', 'sidebar', 'template', 'hero']);

export interface ConsoleConfig {
  repo: string;
  branch: string;
  contentRoot: string;
  projectsFile: string;
  presetsFile: string;
  siteBase: string;
}

export interface ProjectMeta {
  slug: string;
  name: string;
  description: string;
  accent: string;
  accentLight: string;
  order: number;
  pages?: number;
}

interface Preset {
  id: string;
  name: string;
  dark: string;
  light: string;
}

interface PageEntry {
  path: string;
  name: string;
  sha: string;
}

interface OpenPage {
  path: string;
  sha: string | null;
  snapshot: PageSnapshot;
  meta: PageMeta;
  dirty: boolean;
  isNew: boolean;
  /** Monotonic edit counter used to detect edits made while work is in flight. */
  revision: number;
  /**
   * Complete remote source this session is based on (empty string for an
   * uncommitted new page). Stored as draft.baseContent so a conflicted draft
   * can be compared three ways against the latest remote version.
   */
  baseRaw: string;
}

interface PendingImage {
  src: string;
  repoPath: string;
  base64: string;
  dataUrl: string;
  mime: string;
  bytes: number;
  alt: string;
  title: string | null;
  caption: string | null;
  width: number | null;
}

type EditorMode = 'edit' | 'source' | 'preview';
type ExplorerSort = 'folder' | 'path' | 'title';
type ProjectView = 'pages' | 'assets' | 'studio';
type AssetScope = 'project' | 'site';

interface DraftUiState {
  tone: 'idle' | 'ok' | 'warn' | 'err';
  label: string;
  detail: string;
  exists: boolean;
}

interface EditorUi {
  title: HTMLInputElement;
  path: HTMLElement;
  badge: HTMLElement;
  area: HTMLElement;
  toolbar: HTMLElement;
  mount: HTMLElement;
  preview: HTMLIFrameElement;
  dirty: HTMLElement;
  words: HTMLElement;
  save: HTMLButtonElement;
  details: HTMLButtonElement;
  source: HTMLButtonElement;
  modes: Map<EditorMode, HTMLButtonElement>;
  /* Phase 4 workspace */
  pageRoot: HTMLElement;
  editorBody: HTMLElement;
  outlinePanel: HTMLElement;
  inspectorPanel: HTMLElement;
  outlineButton: HTMLButtonElement;
  inspectorButton: HTMLButtonElement;
  outline: OutlineController | null;
  inspector: InspectorController | null;
  sourceEditor: SourceEditorController | null;
  draftIndicator: HTMLElement;
  draftBannerHost: HTMLElement;
  sourceDiagnosticTimer: number | null;
  selectionTimer: number | null;
  headings: OutlineHeading[];
  sourceHeadingLines: number[];
  activeHeading: number | null;
  reading: HTMLElement;
  selectionCleanup: (() => void) | null;
}
type StatusKind = 'idle' | 'ok' | 'warn' | 'err';

interface Status {
  kind: StatusKind;
  text: string;
  href?: string;
}

interface DialogEntry {
  layer: HTMLElement;
  close: () => void;
}

interface DialogOptions {
  title: string;
  subtitle?: string;
  body: HTMLElement;
  footer?: HTMLElement;
  narrow?: boolean;
  testId?: string;
  dialogClass?: string;
  onClose?: () => void;
  /** Return false to keep the dialog open when the user tries to dismiss it. */
  beforeClose?: () => boolean | Promise<boolean>;
}

interface DialogHandle {
  layer: HTMLElement;
  dialog: HTMLElement;
  body: HTMLElement;
  footer: HTMLElement;
  /** Programmatic close: always closes, even while busy. */
  close: () => void;
  /** Disables every control and blocks backdrop, Escape and close-button dismissal. */
  setBusy: (busy: boolean) => void;
}

interface ConsoleState {
  config: ConsoleConfig;
  client: GitHubClient | null;
  token: string;
  remember: boolean;
  repoInfo: RepoInfo | null;
  presets: Preset[];
  projects: ProjectMeta[];
  projectsSha: string | null;
  rail: 'projects' | 'pages';
  project: ProjectMeta | null;
  site: boolean;
  pages: PageEntry[];
  page: OpenPage | null;
  runtime: EditorRuntime | null;
  pending: Map<string, PendingImage>;
  imageCache: Map<string, string>;
  imageDirCache: Map<string, Set<string>>;
  mode: EditorMode;
  filter: string;
  busy: boolean;
  previewTimer: number | null;
  status: Status;
  dialogs: DialogEntry[];
  drawer: HTMLElement | null;
  drawerReturnFocus: HTMLElement | null;
  drawerInerted: HTMLElement[];
  /* Explorer: sort, collapsed folders and multi-selection (repository paths). */
  sort: ExplorerSort;
  collapsed: Set<string>;
  selected: Set<string>;
  selectAnchor: string | null;
  focusKey: string | null;
  /* Project workspace view: page home or the asset manager. */
  projectView: ProjectView;
  assetScope: AssetScope;
  assetUploadDir: string;
  assets: AssetInventory | null;
  assetsError: string;
  assetsLoading: boolean;
  assetsSeq: number;
  projectsLoading: boolean;
  pagesLoading: boolean;
  /* Phase 4 editor workspace state */
  outlineOpen: boolean;
  inspectorOpen: boolean;
  availableDraft: LocalDraft | null;
  draftState: DraftUiState;
  draftTimer: number | null;
  analysisTimer: number | null;
  imageCheckTimer: number | null;
  missingImages: string[];
  imageVersions: Map<string, number>;
  /* Phase 6-16 Studio workspace state */
  studioModule: StudioModuleId;
  studioFocusPath: string | null;
  studioFocusAsset: string | null;
  studioRole: CmsRole;
  actorLogin: string;
  studioCommands: CommandItem[];
  preferences: WorkspacePreferences;
  snapshotCache: StudioSnapshot | null;
  searchIndex: SearchDoc[] | null;
}

const state: ConsoleState = {
  config: {
    repo: '',
    branch: 'main',
    contentRoot: 'src/content/docs',
    projectsFile: 'src/data/projects.json',
    presetsFile: 'src/data/presets.json',
    siteBase: '/',
  },
  client: null,
  token: '',
  remember: false,
  repoInfo: null,
  presets: [],
  projects: [],
  projectsSha: null,
  rail: 'projects',
  project: null,
  site: false,
  pages: [],
  page: null,
  runtime: null,
  pending: new Map(),
  imageCache: new Map(),
  imageDirCache: new Map(),
  mode: 'edit',
  filter: '',
  busy: false,
  previewTimer: null,
  status: { kind: 'idle', text: '' },
  dialogs: [],
  drawer: null,
  drawerReturnFocus: null,
  drawerInerted: [],
  sort: 'folder',
  collapsed: new Set(),
  selected: new Set(),
  selectAnchor: null,
  focusKey: null,
  projectView: 'pages',
  assetScope: 'project',
  assetUploadDir: '',
  assets: null,
  assetsError: '',
  assetsLoading: false,
  assetsSeq: 0,
  projectsLoading: false,
  pagesLoading: false,
  outlineOpen: true,
  inspectorOpen: true,
  availableDraft: null,
  draftState: { tone: 'idle', label: 'No local draft', detail: '', exists: false },
  draftTimer: null,
  analysisTimer: null,
  imageCheckTimer: null,
  missingImages: [],
  imageVersions: new Map(),
  studioModule: 'overview',
  studioFocusPath: null,
  studioFocusAsset: null,
  studioRole: 'owner',
  actorLogin: 'token-owner',
  studioCommands: [],
  preferences: { ...DEFAULT_WORKSPACE_PREFERENCES },
  snapshotCache: null,
  searchIndex: null,
};

let studioController: StudioController | null = null;

/* ------------------------------------------------------------------ utils */

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escape a value for interpolation into HTML (text or attribute). */
function esc(value: unknown): string {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

type Child = Node | string | number | null | undefined | false;

/** Keys assigned as DOM properties; everything else becomes an attribute. */
const PROPERTY_KEYS = new Set([
  'value',
  'checked',
  'disabled',
  'hidden',
  'readOnly',
  'selected',
  'rows',
  'placeholder',
  'title',
  'id',
  'type',
  'autocomplete',
  'spellcheck',
  'min',
  'max',
  'step',
  'maxlength',
  'name',
  'multiple',
  'required',
]);

/**
 * Tiny DOM builder. Creates elements with properties, attributes and children;
 * every string child becomes a text node, so escaping is automatic.
 */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') {
      node.className = String(value);
      continue;
    }
    if (key === 'text') {
      node.textContent = String(value);
      continue;
    }
   if (key.startsWith('on') && typeof value === 'function') {
     node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
     continue;
   }
    if (PROPERTY_KEYS.has(key)) {
      (node as unknown as Record<string, unknown>)[key] = value;
      continue;
    }
    if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
 }
 for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return node;
}

function must<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error('Missing element #' + id);
  return node as T;
}

function maybe<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function plural(count: number, one: string, many?: string): string {
  return count + ' ' + (count === 1 ? one : many ?? one + 's');
}

function encodeRepoPath(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function encodeBranch(branch: string): string {
  return branch
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function prettify(value: string): string {
  const text = value.replace(/[-_]+/g, ' ').trim();
  if (!text) return '';
  return text
    .split(/\s+/)
    .map((word) => (word ? word[0].toUpperCase() + word.slice(1) : word))
    .join(' ');
}

function titleFromRelative(rel: string): string {
  const base = rel.split('/').filter(Boolean).pop() ?? rel;
  const cleaned = base.replace(/\.mdx?$/i, '');
  return prettify(cleaned === 'index' ? 'Overview' : cleaned);
}

function visiblePath(path: string): string {
  return state.page && path === state.page.path ? pageDisplayPath(path, state.config.contentRoot) : pageDisplayPath(path, state.config.contentRoot);
}

function currentTheme(): 'dark' | 'light' {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function clientOrNull(): GitHubClient | null {
  return state.client;
}

function requireClient(): GitHubClient {
  if (!state.client) throw new Error('Not connected to GitHub.');
  return state.client;
}

/* ---------------------------------------------------------------- status */

function setStatus(kind: StatusKind, text: string, href?: string): void {
  state.status = { kind, text, href };
  paintStatus();
}

function paintStatus(): void {
  const top = maybe('ad-status');
  if (top) {
    top.textContent = state.status.text;
    top.className = 'ad-top-status' + (state.status.kind === 'idle' ? '' : ' is-' + state.status.kind);
  }
  const bar = document.querySelector<HTMLElement>('[data-testid="status"]');
  if (!bar) return;
  bar.className = 'ad-status-msg' + (state.status.kind === 'idle' ? '' : ' is-' + state.status.kind);
  if (state.status.href && isHttpUrl(state.status.href)) {
    bar.replaceChildren(
      document.createTextNode(state.status.text + ' '),
      h('a', { href: state.status.href, target: '_blank', rel: 'noreferrer', text: 'Open commit' })
    );
  } else {
    bar.textContent = state.status.text;
  }
}

function ensureToastHost(): HTMLElement {
  let host = document.querySelector<HTMLElement>('.ad-toasts');
  if (!host) {
    host = h('div', { class: 'ad-toasts', 'aria-live': 'polite', 'aria-atomic': 'false' });
    document.body.append(host);
  }
  return host;
}

function toast(kind: 'ok' | 'warn' | 'err' | 'idle', title: string, message?: string, href?: string): void {
  const host = ensureToastHost();
  const urgent = kind === 'err' || kind === 'warn';
  const node = h(
    'div',
    {
      class: 'ad-toast' + (kind === 'idle' ? '' : ' is-' + kind),
      role: urgent ? 'alert' : 'status',
      'aria-live': urgent ? 'assertive' : 'polite',
      'aria-atomic': 'true',
    },
    h('strong', { text: title }),
    message ? h('span', { text: message }) : null,
    href && isHttpUrl(href) ? h('a', { href, target: '_blank', rel: 'noreferrer', text: 'View commit on GitHub' }) : null
  );
  host.append(node);
  // Keep bursts (for example move warnings) from burying the editor panels.
  while (host.childElementCount > 3) host.firstElementChild?.remove();
  window.setTimeout(() => node.remove(), kind === 'err' ? 9000 : 6000);
}

/* ----------------------------------------------------------------- theme */

function toggleTheme(): void {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(LS_THEME, next);
  } catch {
    /* private mode: the toggle still works for this page */
  }
  if (state.page) schedulePreview(0);
}

/* --------------------------------------------------- workspace preferences */

function applyWorkspacePreferences(preferences: WorkspacePreferences = state.preferences): void {
  const root = document.documentElement;
  const vars = workspaceCssVars(preferences);
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
  root.dataset.density = preferences.density;
  root.dataset.workspaceFont = preferences.fontSize;
  root.dataset.editorFont = preferences.editorFontSize;
  root.dataset.editorWidth = preferences.editorWidth;
}

function loadWorkspacePrefs(): void {
  try {
    state.preferences = loadPreferences(window.localStorage);
  } catch {
    state.preferences = JSON.parse(JSON.stringify(DEFAULT_WORKSPACE_PREFERENCES)) as WorkspacePreferences;
  }
  applyWorkspacePreferences();
}

function saveWorkspacePreferences(next: WorkspacePreferences): void {
  state.preferences = next;
  try {
    savePreferences(window.localStorage, next);
  } catch {
    /* private mode: preferences still apply for this tab */
  }
  applyWorkspacePreferences(next);
}

function rememberRecentDocument(path: string): void {
  state.preferences = recordRecentDocument(state.preferences, path);
  try {
    savePreferences(window.localStorage, state.preferences);
  } catch {
    /* ignore storage errors for UI preference state */
  }
}

/* ----------------------------------------------------------------- token */

function readStoredToken(): { token: string; remembered: boolean } | null {
  let session = '';
  try {
    session = (sessionStorage.getItem(SS_TOKEN) ?? '').trim();
  } catch {
    session = '';
  }
  if (session) return { token: session, remembered: localStorage.getItem(LS_REMEMBER) === '1' };
  let legacy = '';
  try {
    legacy = (localStorage.getItem(LS_TOKEN) ?? '').trim();
  } catch {
    legacy = '';
  }
  if (!legacy) return null;
  const remembered = localStorage.getItem(LS_REMEMBER) === '1';
  try {
    sessionStorage.setItem(SS_TOKEN, legacy);
  } catch {
    /* session storage may be unavailable; keep the value in memory only */
  }
  if (!remembered) {
    // An old-format token has to migrate out of localStorage; it was never
    // explicitly remembered, so it must not survive this tab.
    try {
      localStorage.removeItem(LS_TOKEN);
    } catch {
      /* ignore */
    }
  }
  return { token: legacy, remembered };
}

function persistToken(token: string, remember: boolean): void {
  state.token = token;
  state.remember = remember;
  try {
    sessionStorage.setItem(SS_TOKEN, token);
  } catch {
    /* ignore */
  }
  try {
    if (remember) {
      localStorage.setItem(LS_TOKEN, token);
      localStorage.setItem(LS_REMEMBER, '1');
    } else {
      localStorage.removeItem(LS_TOKEN);
      localStorage.removeItem(LS_REMEMBER);
    }
  } catch {
    /* ignore */
  }
}

function clearTokens(): void {
  state.token = '';
  state.remember = false;
  try {
    sessionStorage.removeItem(SS_TOKEN);
  } catch {
    /* ignore */
  }
  try {
    localStorage.removeItem(LS_TOKEN);
    localStorage.removeItem(LS_REMEMBER);
  } catch {
    /* ignore */
  }
}

/* ---------------------------------------------------------------- errors */

function connectErrorText(err: unknown): string {
  if (err instanceof GitHubError) {
    switch (err.kind) {
      case 'auth':
        return 'GitHub rejected the token (401). Check that it has not expired and has Contents read and write access.';
      case 'forbidden':
        return 'GitHub refused the request (403). Give the token Repository permissions → Contents: Read and write.';
      case 'not_found':
        return 'This token cannot see ' + state.config.repo + '. Add the repository under Repository access → Only select repositories.';
      case 'rate_limit':
        return 'GitHub rate limit reached (429). Wait a minute, then try again.';
      case 'network':
        return 'Could not reach github.com. Check your connection and try again.';
      case 'server':
        return 'GitHub returned a server error. Try again shortly.';
      default:
        return err.message;
    }
  }
  return err instanceof Error && err.message ? err.message : String(err);
}

/** Actionable, token-free error text for repository operations. */
function formatError(err: unknown): string {
  if (err instanceof GitHubError) {
    switch (err.kind) {
      case 'auth':
        return 'GitHub rejected the token (401). Sign out and connect again with a token that has Contents read and write.';
      case 'forbidden':
        return 'GitHub refused this action (403). The token may not have Contents write access to ' + state.config.repo + '.';
      case 'not_found':
        return 'GitHub could not find that file or branch (404). It may have been removed, or the token cannot see this repository.';
      case 'conflict':
        return err.message || 'The file changed upstream on GitHub. Reopen the page to load the latest version, then try again.';
      case 'rate_limit':
        return 'GitHub rate limit reached (429). Wait a minute and try again.';
      case 'network':
        // Commit outcomes the client reconciled after a dropped connection carry
        // a precise, actionable message; plain transport failures stay concise.
        if (err.commitOutcome) return err.message;
        return 'Could not reach github.com. Check your connection, then retry.';
      case 'server':
        return 'GitHub returned a server error. Retry in a moment.';
      case 'validation':
        return err.message;
    }
  }
  return err instanceof Error && err.message ? err.message : String(err);
}

async function readTextStable(path: string, expected?: string, attempts = 6): Promise<RepoText | null> {
  const client = requireClient();
  let latest: RepoText | null = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    latest = await client.readText(path);
    if (latest && (expected === undefined || latest.text === expected)) return latest;
    if (attempt < attempts - 1) await delay(300 * (attempt + 1));
  }
  return latest;
}

/* ---------------------------------------------------------------- dialogs */

let dialogSeq = 0;

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function focusableWithin(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (node) => !node.hasAttribute('disabled') && !node.hidden && node.getClientRects().length > 0
  );
}

function openDialog(options: DialogOptions): DialogHandle {
  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  dialogSeq += 1;
  const titleId = 'ad-dialog-title-' + dialogSeq;
  const layer = h('div', { class: 'ad-modal-layer' });
  const backdrop = h('div', { class: 'ad-modal-backdrop' });
  const dialog = h('div', {
    class: 'ad-dialog' + (options.narrow ? ' is-narrow' : '') + (options.dialogClass ? ' ' + options.dialogClass : ''),
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': titleId,
    tabindex: '-1',
    ...(options.testId ? { 'data-testid': options.testId } : {}),
  });
  const head = h('div', { class: 'ad-dialog-head' });
  const headText = h(
    'div',
    { class: 'ad-dialog-head-text' },
    h('h2', { class: 'ad-dialog-title', id: titleId, text: options.title }),
    options.subtitle ? h('p', { class: 'ad-dialog-sub', text: options.subtitle }) : null
  );
  const closeButton = h('button', {
    class: 'ad-x',
    type: 'button',
    'aria-label': 'Close dialog',
    'data-testid': 'close-modal',
    text: '×',
    onclick: () => {
      void requestClose();
    },
  });
  head.append(headText, closeButton);
  const body = h('div', { class: 'ad-dialog-body' });
  body.append(options.body);
  const footer = h('div', { class: 'ad-dialog-foot' });
  if (options.footer) footer.append(options.footer);
  dialog.append(head, body, footer);
  layer.append(backdrop, dialog);
  document.body.append(layer);

  const inerted: HTMLElement[] = [];
  for (const child of Array.from(document.body.children)) {
    if (child === layer || !(child instanceof HTMLElement)) continue;
    if (!child.inert) {
      child.inert = true;
      inerted.push(child);
    }
  }

  let closed = false;
  let busy = false;
  let dismissing = false;
  const previouslyDisabled = new Map<HTMLElement, boolean>();

  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Tab') return;
    const top = state.dialogs[state.dialogs.length - 1];
    if (!top || top.layer !== layer) return;
    const focusable = focusableWithin(dialog);
    if (!focusable.length) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!dialog.contains(document.activeElement) || document.activeElement === dialog) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  document.addEventListener('keydown', onKeydown, true);

  const close = (): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKeydown, true);
    layer.remove();
    for (const child of inerted) child.inert = false;
    const index = state.dialogs.findIndex((entry) => entry.layer === layer);
    if (index >= 0) state.dialogs.splice(index, 1);
    if (returnFocus && returnFocus.isConnected) returnFocus.focus();
    options.onClose?.();
  };

  const requestClose = async (): Promise<void> => {
    if (closed || busy || dismissing) return;
    if (options.beforeClose) {
      dismissing = true;
      let allowed = false;
      try {
        allowed = await options.beforeClose();
      } finally {
        dismissing = false;
      }
      if (!allowed || closed) return;
    }
    close();
  };

  const setBusy = (next: boolean): void => {
    if (busy === next) return;
    busy = next;
    dialog.classList.toggle('is-busy', busy);
    if (busy) dialog.setAttribute('aria-busy', 'true');
    else dialog.removeAttribute('aria-busy');
    const controls = Array.from(dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('button, input, textarea, select'));
    if (busy) {
      previouslyDisabled.clear();
      for (const control of controls) {
        previouslyDisabled.set(control, control.disabled);
        control.disabled = true;
      }
    } else {
      for (const control of controls) {
        if (previouslyDisabled.has(control)) control.disabled = previouslyDisabled.get(control) === true;
      }
      previouslyDisabled.clear();
    }
  };

  const entry: DialogEntry = { layer, close: () => { void requestClose(); } };
  state.dialogs.push(entry);
  backdrop.addEventListener('click', () => {
    void requestClose();
  });
  dialog.addEventListener('mousedown', (event) => {
    if (event.target === dialog) event.stopPropagation();
  });

  // Search the dialog body before chrome so the header close button never steals
  // initial focus from the first field.
  const focusTarget =
    focusableWithin(body)[0] ?? focusableWithin(footer)[0] ?? null;
  (focusTarget ?? dialog).focus();

  return { layer, dialog, body, footer, close, setBusy };
}

function closeTopDialog(): boolean {
  const entry = state.dialogs[state.dialogs.length - 1];
  if (!entry) return false;
  entry.close();
  return true;
}

function closeAllDialogs(): void {
  while (state.dialogs.length) state.dialogs[state.dialogs.length - 1].close();
}

interface ConfirmOptions {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  requireText?: { label: string; expected: string; placeholder?: string };
}

function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const body = h('div');
    body.append(h('p', { text: options.message }));
    if (options.detail) body.append(h('p', { class: 'ad-hint', text: options.detail }));
    const error = h('p', { class: 'ad-error', 'data-testid': 'dialog-error' });
    let input: HTMLInputElement | null = null;
    if (options.requireText) {
      input = h('input', {
        class: 'ad-input',
        type: 'text',
        autocomplete: 'off',
        spellcheck: 'false',
        placeholder: options.requireText.placeholder ?? '',
        'aria-label': options.requireText.label,
      });
      body.append(h('label', { class: 'ad-field' }, h('span', { text: options.requireText.label }), input));
    }
    body.append(error);

    const footer = h('div', { class: 'ad-row end' });
    footer.style.width = '100%';
    const cancel = h('button', {
      class: 'ad-btn ghost',
      type: 'button',
      text: options.cancelLabel ?? 'Cancel',
      'data-testid': 'dialog-cancel',
      onclick: () => {
        finish(false);
        handle.close();
      },
    });
    const confirm = h('button', {
      class: 'ad-btn ' + (options.danger ? 'danger' : 'primary'),
      type: 'button',
      text: options.confirmLabel ?? 'Confirm',
      'data-testid': 'dialog-confirm',
      onclick: () => {
        if (input) {
          const typed = input.value.trim();
          if (typed !== options.requireText?.expected) {
            error.textContent = 'Type ' + options.requireText?.expected + ' to confirm.';
            input.focus();
            return;
          }
        }
        finish(true);
        handle.close();
      },
    });
    footer.append(cancel, h('span', { class: 'ad-spacer' }), confirm);

    const handle = openDialog({
      title: options.title,
      body,
      footer,
      narrow: true,
      onClose: () => finish(false),
    });
    (input ?? cancel).focus();
  });
}

async function guardDirty(): Promise<boolean> {
  const page = state.page;
  if (!page || (!page.dirty && state.pending.size === 0)) return true;
  const pendingNote = state.pending.size
    ? ' ' + plural(state.pending.size, 'staged image') + ' would also be discarded.'
    : '';
  const confirmed = await confirmDialog({
    title: 'Discard unsaved changes?',
    message: '“' + pageDisplayPath(page.path, state.config.contentRoot) + '” has changes that have not been committed.',
    detail:
      'Leaving now discards them and deletes the matching local draft.' +
      pendingNote +
      ' Use Save to commit them to GitHub instead.',
    confirmLabel: 'Discard changes',
    danger: true,
  });
  // An explicit discard also removes the local draft, otherwise the next open
  // would offer to restore changes the user just chose to discard.
  if (confirmed) discardDraftForPage(page.path);
  return confirmed;
}

/* ----------------------------------------------------------- op helpers */

function opsConfig(): { contentRoot: string; siteBase: string } {
  return { contentRoot: state.config.contentRoot, siteBase: state.config.siteBase };
}

function projectOpsConfig(): { contentRoot: string; siteBase: string; projectsFile: string } {
  return {
    contentRoot: state.config.contentRoot,
    siteBase: state.config.siteBase,
    projectsFile: state.config.projectsFile,
  };
}

function isConflictError(err: unknown): boolean {
  return err instanceof GitHubError && err.kind === 'conflict';
}

/** Render an operation error into a container, with a reload action for conflicts. */
function paintOpError(node: HTMLElement, err: unknown, onReload?: () => void): void {
  node.replaceChildren();
  if (err === null || err === undefined) {
    node.hidden = true;
    return;
  }
  node.hidden = false;
  const message = formatError(err);
  const line = h(
    'p',
    { class: 'ad-op-error-msg' },
    h('span', { class: 'ad-op-error-text', text: message })
  );
  if (isConflictError(err) && onReload) {
    line.append(
      h('button', {
        class: 'ad-btn small',
        type: 'button',
        text: 'Reload from GitHub',
        'data-testid': 'op-reload',
        onclick: () => {
          paintOpError(node, null);
          onReload();
        },
      })
    );
  }
  node.append(line);
  if (isConflictError(err)) {
    node.append(
      h('span', {
        class: 'ad-hint',
        text: 'Nothing from this attempt was saved to GitHub. Reload the latest state, then try again.',
      })
    );
  }
}

interface OpErrorBox {
  node: HTMLElement;
  show: (err: unknown, onReload?: () => void) => void;
  clear: () => void;
}

function createOpErrorBox(testId: string): OpErrorBox {
  const node = h('div', { class: 'ad-op-error', 'data-testid': testId, role: 'alert', hidden: true });
  return {
    node,
    show: (err, onReload) => paintOpError(node, err, onReload),
    clear: () => paintOpError(node, null),
  };
}

/** Modal error for operations that run after their confirmation dialog closed. */
function showOperationError(title: string, err: unknown, onReload?: () => void): void {
  const message = formatError(err);
  const conflict = isConflictError(err);
  const body = h(
    'div',
    {},
    h('p', { class: 'ad-error', 'data-testid': 'operation-error', role: 'alert', text: message }),
    h('p', {
      class: 'ad-hint',
      text: conflict
        ? 'Nothing from this attempt was saved to GitHub. Reload the latest state, then try again.'
        : 'Nothing from this attempt was saved to GitHub.',
    })
  );
  const footer = h('div', { class: 'ad-row end' });
  footer.style.width = '100%';
  const close = h('button', {
    class: 'ad-btn ghost',
    type: 'button',
    text: 'Close',
    'data-testid': 'dialog-cancel',
    onclick: () => handle.close(),
  });
  const reload =
    conflict && onReload
      ? h('button', {
          class: 'ad-btn primary',
          type: 'button',
          text: 'Reload from GitHub',
          'data-testid': 'operation-reload',
          onclick: () => {
            handle.close();
            onReload();
          },
        })
      : null;
  footer.append(close, h('span', { class: 'ad-spacer' }), ...(reload ? [reload] : []));
  const handle = openDialog({
    title,
    body,
    footer,
    narrow: true,
    testId: 'operation-error-dialog',
  });
}

/* ------------------------------------------------------------------ boot */

/** Wire the top bar once; the shell itself is rendered later. */
function wireChrome(): void {
  ensureToastHost();
  maybe('theme-toggle')?.addEventListener('click', () => toggleTheme());
  maybe('signout')?.addEventListener('click', () => {
    void signOut();
  });
  maybe('rail-toggle')?.addEventListener('click', () => {
    setRailOpen(!document.body.classList.contains('ad-rail-open'));
  });
  maybe('dashboard-open')?.addEventListener('click', () => {
    void openDashboard();
  });
  window.addEventListener('vw:notice', (event) => {
    const detail = (event as CustomEvent<{ kind?: string; message?: string }>).detail;
    if (!detail || !detail.message) return;
    toast('err', 'Editor notice', detail.message);
  });

  document.addEventListener('keydown', (event) => {
    // IME composition owns Enter/Escape and modifier shortcuts until committed.
    if (event.isComposing || event.keyCode === 229) return;
    // The command palette / global search overlay owns its own keyboard handling.
    if (isCommandCenterOpen()) return;
    if (event.key === 'Tab' && state.drawer && state.dialogs.length === 0) {
      const focusable = focusableWithin(state.drawer);
      if (!focusable.length) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!state.drawer.contains(document.activeElement) || document.activeElement === state.drawer) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    if (event.key === 'Escape') {
      if (closeTopDialog()) {
        event.preventDefault();
        return;
      }
      if (state.drawer) {
        closeMetadataPanel();
        return;
      }
      if (document.body.classList.contains('ad-rail-open')) setRailOpen(false);
      return;
    }
    const modifier = event.metaKey || event.ctrlKey;
    const editorDialogOpen = document.querySelector('.ad-dialog-backdrop') !== null;
    const key = event.key.toLowerCase();
    const blocked = state.dialogs.length > 0 || !!state.drawer || editorDialogOpen;
    const target = event.target instanceof HTMLElement ? event.target : null;
    const editing = !!target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
    if (!modifier && !event.altKey && event.key === '?' && !blocked && !editing) {
      event.preventDefault();
      openShortcutsDialog();
      return;
    }
    if (modifier && !event.altKey && !event.shiftKey && key === 'k') {
      if (!blocked) {
        event.preventDefault();
        openCommandPalette();
      }
      return;
    }
    if (modifier && !event.altKey && event.shiftKey && key === 'f') {
      if (!blocked) {
        event.preventDefault();
        openGlobalSearch();
      }
      return;
    }
    if (modifier && event.altKey && !event.shiftKey && key === 'n') {
      if (!blocked && state.project) {
        event.preventDefault();
        openNewPageDialog();
      }
      return;
    }
    if (modifier && event.altKey && !event.shiftKey && key === 'h') {
      if (!blocked && state.page) {
        event.preventDefault();
        void openStudioModule('history', { path: state.page.path });
      }
      return;
    }
    if (modifier && !event.altKey && event.shiftKey && key === 'o') {
      if (!blocked && state.page && state.mode === 'edit') {
        event.preventDefault();
        state.outlineOpen = !state.outlineOpen;
        updateWorkspacePanels();
      }
      return;
    }
    if (modifier && event.altKey && !event.shiftKey && key === 'm') {
      if (!blocked && state.page) {
        event.preventDefault();
        setMode(state.mode === 'edit' ? 'source' : state.mode === 'source' ? 'preview' : 'edit');
      }
      return;
    }
    if (modifier && !event.altKey && (event.key === 's' || event.key === 'S')) {
      event.preventDefault();
      if (state.page && !state.busy && state.dialogs.length === 0 && !state.drawer && !editorDialogOpen) {
        // Ctrl/Cmd+S saves the local draft synchronously before opening the commit review.
        saveDraftNow('shortcut');
        void openReview();
      }
    }
    if (modifier && !event.altKey && !event.shiftKey && key === 'f') {
      if (state.page && editorUi && state.dialogs.length === 0 && !state.drawer && !editorDialogOpen) {
        if (state.mode === 'source' && editorUi.sourceEditor) {
          event.preventDefault();
          editorUi.sourceEditor.focusFind();
        } else if (state.mode === 'edit' && state.runtime) {
          event.preventDefault();
          openVisualFind();
        }
      }
    }
  });

  window.addEventListener('beforeunload', (event) => {
    if (!state.page?.dirty && state.pending.size === 0) return;
    // Synchronous local draft write so a refresh/close keeps unsaved work.
    saveDraftNow('beforeunload');
    event.preventDefault();
    event.returnValue = '';
  });
}

function setRailOpen(open: boolean): void {
  document.body.classList.toggle('ad-rail-open', open);
  maybe('rail-toggle')?.setAttribute('aria-expanded', open ? 'true' : 'false');
}

export function start(config: ConsoleConfig): void {
  state.config = config;
  loadWorkspacePrefs();
  wireChrome();
  const stored = readStoredToken();
  if (!stored) {
    renderConnect();
    return;
  }
  state.client = new GitHubClient({ repo: config.repo, branch: config.branch, token: stored.token });
  state.remember = stored.remembered;
  void boot();
}

async function boot(): Promise<void> {
  const client = clientOrNull();
  if (!client) {
    renderConnect();
    return;
  }
  setStatus('idle', 'Checking the token…');
  try {
    const info = await client.ping();
    state.repoInfo = info;
    if (!info.permissions || info.permissions.push !== true) {
      throw new GitHubError(
        'forbidden',
        403,
        'This token can read ' + state.config.repo + ' but not write to it. Set Repository permissions → Contents to Read and write.'
      );
    }
  } catch (err) {
    clearTokens();
    state.client = null;
    renderConnect(connectErrorText(err));
    return;
  }
  renderShell();
  setStatus('idle', 'Loading projects…');
  await loadProjects();
  try {
    await refreshStudioIdentity();
  } catch {
    /* identity falls back to the advisory single-owner default */
  }
  if (!state.page && state.rail === 'projects') await openDashboard();
}

async function signOut(): Promise<void> {
  if (state.busy) return;
  if (!(await guardDirty())) return;
  openSequence += 1;
  destroyRuntime();
  closeMetadataPanel();
  closeAllDialogs();
  state.client = null;
  state.repoInfo = null;
  state.projects = [];
  state.projectsSha = null;
  state.presets = [];
  state.project = null;
  state.site = false;
  state.pages = [];
  state.page = null;
  state.pagesLoading = false;
  state.projectsLoading = false;
  state.rail = 'projects';
  state.filter = '';
  state.pending.clear();
  state.imageCache.clear();
  state.imageDirCache.clear();
  resetProjectViewState();
  state.assetScope = 'project';
  state.assetUploadDir = '';
  clearTokens();
  const signout = maybe('signout');
  if (signout) signout.hidden = true;
  const dashboardButton = maybe('dashboard-open');
  if (dashboardButton) dashboardButton.hidden = true;
  const railToggle = maybe('rail-toggle');
  if (railToggle) railToggle.hidden = true;
  setRailOpen(false);
  setStatus('idle', '');
  renderConnect();
}

/* ---------------------------------------------------------------- connect */

function renderConnect(error = ''): void {
  const app = maybe('app');
  if (!app) return;
  const signout = maybe('signout');
  if (signout) signout.hidden = true;
  const dashboardButton = maybe('dashboard-open');
  if (dashboardButton) dashboardButton.hidden = true;
  const railToggle = maybe('rail-toggle');
  if (railToggle) railToggle.hidden = true;
  setRailOpen(false);
  state.status = { kind: 'idle', text: '' };
  paintStatus();

  const tokenInput = h('input', {
    class: 'ad-input',
    id: 'ad-connect-token',
    type: 'password',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'github_pat_…',
    'aria-label': 'GitHub token',
    'data-testid': 'connect-token',
  });
  const remember = h('input', { type: 'checkbox' });
  const errorNode = h('p', {
    class: 'ad-connect-error',
    role: 'alert',
    'data-testid': 'connect-error',
    text: error,
  });
  const submit = h('button', {
    class: 'ad-btn primary',
    type: 'button',
    text: 'Connect',
    'data-testid': 'connect-submit',
  });

  const connect = async (): Promise<void> => {
    const value = tokenInput.value.trim();
    if (!value) {
      errorNode.textContent = 'Paste a GitHub token first.';
      tokenInput.focus();
      return;
    }
    errorNode.textContent = '';
    submit.disabled = true;
    submit.textContent = 'Checking…';
    tokenInput.disabled = true;
    const candidate = new GitHubClient({
      repo: state.config.repo,
      branch: state.config.branch,
      token: value,
    });
    try {
      const info = await candidate.ping();
      if (!info.permissions || info.permissions.push !== true) {
        throw new GitHubError(
          'forbidden',
          403,
          'This token can read ' + state.config.repo + ' but not write to it. Set Repository permissions → Contents to Read and write.'
        );
      }
      tokenInput.value = '';
      state.client = candidate;
      state.repoInfo = info;
      persistToken(value, remember.checked);
      await boot();
    } catch (err) {
      tokenInput.value = '';
      tokenInput.disabled = false;
      submit.disabled = false;
      submit.textContent = 'Connect';
      errorNode.textContent = connectErrorText(err);
      tokenInput.focus();
    }
  };

  submit.addEventListener('click', () => {
    void connect();
  });
  tokenInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void connect();
    }
  });

  const permissions = h(
    'section',
    { class: 'ad-panel' },
    h('h2', { text: 'Token permissions' }),
    h(
      'ul',
      {},
      h('li', {}, h('strong', { text: 'Repository access:' }), ' Only select repositories → ', h('code', { text: state.config.repo })),
      h('li', {}, h('strong', { text: 'Repository permissions → Contents:' }), ' Read and write'),
      h('li', {}, h('strong', { text: 'Repository permissions → Metadata:' }), ' Read-only (GitHub adds it automatically)'),
      h('li', { text: 'Nothing else is needed: no admin, no workflows, no secrets.' })
    ),
    h(
      'p',
      {},
      'Create one under ',
      h('a', {
        href: 'https://github.com/settings/personal-access-tokens/new',
        target: '_blank',
        rel: 'noreferrer',
        text: 'GitHub → Personal access tokens',
      }),
      '. Set an expiry you are comfortable with.'
    )
  );

  const security = h(
    'section',
    { class: 'ad-panel ad-security' },
    h('h2', { text: 'Security note' }),
    h(
      'p',
      {},
      'The token is kept in ',
      h('strong', { text: thisBrowserOnly(remember.checked) }),
      ' and is never sent anywhere except ',
      h('code', { text: 'api.github.com' }),
      '. It is not displayed, logged, or placed in a URL.'
    ),
    h(
      'p',
      {},
      'Any script that manages to run on this page (an XSS bug, a malicious browser extension) could read it, so use a ',
      h('strong', { text: 'least-privilege' }),
      ' token scoped to this one repository, and ',
      h('strong', { text: 'revoke' }),
      ' it when you no longer need it. Losing the token only stops saving; nothing in the repository changes.'
    )
  );

  const connectPanel = h(
    'div',
    { class: 'ad-connect' },
    h(
      'div',
      { class: 'ad-connect-head' },
      h('h1', { class: 'ad-connect-title', text: 'Documentation console' }),
      h(
        'p',
        { class: 'ad-connect-lead' },
        'Editing ',
        h('strong', { text: state.config.repo }),
        ' on branch ',
        h('strong', { text: state.config.branch }),
        '. Paste a fine-grained GitHub token that can read and write this repository. It stays in this browser.'
      )
    ),
    h('label', { class: 'ad-field' }, h('span', { text: 'GitHub token' }), tokenInput),
    h('label', { class: 'ad-check' }, remember, 'Remember on this device'),
    errorNode,
    h(
      'div',
      { class: 'ad-row' },
      submit,
      h('button', {
        class: 'ad-btn ghost',
        type: 'button',
        text: 'Toggle theme',
        onclick: () => toggleTheme(),
      })
    ),
    h('div', { class: 'ad-connect-grid' }, permissions, security)
  );

  app.replaceChildren(h('div', { class: 'ad-connect-wrap' }, connectPanel));
  tokenInput.focus();
}

function thisBrowserOnly(remembered: boolean): string {
  return remembered ? 'this browser’s local storage' : 'this browser tab (session storage)';
}

/* ------------------------------------------- studio workspace (Phases 6-16) */

function invalidateRepositoryCaches(): void {
  state.snapshotCache = null;
  state.searchIndex = null;
}

function destroyStudio(): void {
  if (studioController) {
    try {
      studioController.destroy();
    } catch {
      /* controller already disposed */
    }
    studioController = null;
  }
  state.studioCommands = [];
}

async function collectStudioSnapshot(client: GitHubClient, force = false): Promise<StudioSnapshot> {
  if (!force && state.snapshotCache) return state.snapshotCache;
  const pagePaths: string[] = [];
  const images: Array<{ path: string; sha: string }> = [];
  const visit = async (dir: string, depth: number, inImages: boolean): Promise<void> => {
    const entries = await client.listDir(dir);
    for (const entry of entries) {
      if (entry.type === 'dir') {
        if (depth > 0) await visit(entry.path, depth - 1, inImages || entry.name === 'images');
      } else if (inImages) {
        if (/\.(png|jpe?g|webp|gif|avif|svg)$/i.test(entry.name)) images.push({ path: entry.path, sha: entry.sha });
      } else if (/\.mdx?$/i.test(entry.name)) {
        pagePaths.push(entry.path);
      }
    }
  };
  await visit(state.config.contentRoot, 6, false);
  pagePaths.sort();
  images.sort((a, b) => a.path.localeCompare(b.path));
  const pages: Array<{ path: string; text: string; sha: string }> = [];
  for (let start = 0; start < pagePaths.length; start += 6) {
    const chunk = pagePaths.slice(start, start + 6);
    const files = await Promise.all(chunk.map((path) => client.readText(path)));
    for (let index = 0; index < chunk.length; index += 1) {
      const file = files[index];
      if (file) pages.push({ path: chunk[index], text: file.text, sha: file.sha });
    }
  }
  const headSha = await client.resolveHead();
  const snapshot: StudioSnapshot = {
    loadedAt: new Date().toISOString(),
    pages,
    imagePaths: images.map((image) => image.path),
    images,
    headSha,
  };
  state.snapshotCache = snapshot;
  return snapshot;
}

async function refreshStudioIdentity(): Promise<void> {
  const client = clientOrNull();
  if (!client) return;
  let login = state.actorLogin || 'token-owner';
  try {
    const user = await client.getAuthenticatedUser();
    if (user && typeof user.login === 'string' && user.login.trim()) login = user.login.trim();
  } catch {
    login = state.actorLogin || 'token-owner';
  }
  state.actorLogin = login;
  let collaboration = DEFAULT_COLLABORATION;
  try {
    const read = await new CmsStore(client).readJson(CMS_PATHS.collaboration, DEFAULT_COLLABORATION, validateCollaborationData);
    collaboration = read.data;
  } catch {
    // A missing/invalid collaboration file keeps the single-owner default; the
    // Collaboration module surfaces the parse error when opened.
  }
  state.studioRole = resolveActorRole(collaboration, login).role;
}

function buildStudioContext(): StudioContext {
  const client = requireClient();
  const context: StudioContext = {
    client,
    config: state.config,
    project: state.project,
    projects: state.projects,
    actor: state.actorLogin,
    role: state.studioRole,
    can: (permission) => roleCan(state.studioRole, permission),
    toast: (kind, title, message, href) => toast(kind, title, message, href),
    setStatus: (kind, text, href) => setStatus(kind, text, href),
    confirm: (options) => confirmDialog(options),
    openPage: async (path) => {
      await openPage(path);
    },
    openModule: async (id, options) => {
      await openStudioModule(id, options ?? {});
    },
    reloadPages: async () => {
      await loadPages();
    },
    refresh: async () => {
      await openStudioModule(state.studioModule, { path: state.studioFocusPath, assetPath: state.studioFocusAsset, refresh: true });
    },
    logActivity: async (event) => {
      await logStudioActivity(event);
    },
    getSnapshot: (force) => collectStudioSnapshot(requireClient(), force === true),
    repositoryChanged: async () => {
      invalidateRepositoryCaches();
      studioController?.invalidateExcept(state.studioModule);
      await loadPages();
    },
    get preferences() {
      return state.preferences;
    },
    savePreferences: (next) => saveWorkspacePreferences(next),
    registerCommands: (commands) => {
      state.studioCommands = commands;
    },
    get focusPath() {
      return state.studioFocusPath;
    },
    get focusAsset() {
      return state.studioFocusAsset;
    },
    siteUrl: SITE,
    actionsUrl: ACTIONS_URL,
    repoUrl: REPO_URL,
  };
  return context;
}

async function logStudioActivity(event: {
  type: ActivityType;
  summary: string;
  targetPath?: string;
  commitSha?: string;
  metadata?: Record<string, string | number | boolean | null>;
}): Promise<void> {
  const client = state.client;
  if (!client) return;
  try {
    const { ACTIVITY_FALLBACK, appendActivityEvent, validateActivityData } = await import('../lib/cms/activity.ts');
    const record: ActivityEvent = {
      id: 'act-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      type: event.type,
      actor: state.actorLogin || 'token-owner',
      at: new Date().toISOString(),
      summary: String(event.summary ?? '').slice(0, 500),
      ...(event.targetPath ? { targetPath: event.targetPath } : {}),
      ...(event.commitSha ? { commitSha: event.commitSha } : {}),
      ...(event.metadata ? { metadata: event.metadata } : {}),
    };
    const store = new CmsStore(client);
    await store.updateJson(
      CMS_PATHS.activity,
      ACTIVITY_FALLBACK,
      validateActivityData,
      (current) => ({ next: appendActivityEvent(current, record), message: 'chore(cms): record activity' }),
      { maxAttempts: 2 }
    );
    state.snapshotCache = null;
  } catch {
    // Activity history is best effort and must never block the operation itself.
  }
}

async function openStudioModule(
  module: StudioModuleId,
  options: { path?: string | null; assetPath?: string | null; refresh?: boolean } = {}
): Promise<void> {
  if (!(await guardDirty())) return;
  const reuseWorkspace = maybe('workspace');
  if (reuseWorkspace && studioController && state.projectView === 'studio' && studioController.isMounted(reuseWorkspace)) {
    const controller = studioController;
    const refresh = options.refresh === true;
    const target = { path: options.path ?? undefined, assetPath: options.assetPath ?? undefined };
    state.studioModule = module;
    state.studioFocusPath = options.path ?? null;
    state.studioFocusAsset = options.assetPath ?? null;
    setBusy(true);
    setStatus('idle', (refresh ? 'Refreshing Studio ' : 'Opening Studio ') + module + '…');
    try {
      if (refresh) {
        invalidateRepositoryCaches();
        try {
          await refreshStudioIdentity();
        } catch {
          /* identity falls back to the advisory single-owner default */
        }
        await controller.refresh(reuseWorkspace, module, target);
      } else {
        await controller.render(reuseWorkspace, module, target);
      }
      setStatus('ok', 'Studio: ' + module);
    } catch (err) {
      const message = formatError(err);
      setStatus('err', 'Studio did not refresh: ' + message);
      toast('err', 'Studio did not refresh', message);
    } finally {
      setBusy(false);
    }
    return;
  }
  destroyRuntime();
  closeMetadataPanel();
  destroyStudio();
  state.page = null;
  state.pending.clear();
  state.projectView = 'studio';
  state.studioModule = module;
  state.studioFocusPath = options.path ?? null;
  state.studioFocusAsset = options.assetPath ?? null;
  state.rail = 'pages';
  state.pagesLoading = false;
  setRailOpen(false);
  invalidateRepositoryCaches();
  renderRail();
  const workspace = maybe('workspace');
  if (!workspace) return;
  workspace.replaceChildren(
    skeletonState({ text: 'Opening Documentation Studio…', testid: 'studio-opening', variant: 'studio' })
  );
  setBusy(true);
  setStatus('idle', 'Opening Studio ' + module + '…');
  try {
    await refreshStudioIdentity();
    const controller = createStudioController(buildStudioContext());
    studioController = controller;
    await controller.render(workspace, module, {
      path: options.path ?? undefined,
      assetPath: options.assetPath ?? undefined,
    });
    setStatus('ok', 'Studio: ' + module);
  } catch (err) {
    const message = formatError(err);
    workspace.replaceChildren(
      h(
        'div',
        { class: 'ad-empty' },
        h('p', { class: 'ad-empty-title', text: 'Studio could not open' }),
        h('p', { class: 'ad-empty-text', text: message })
      )
    );
    setStatus('err', 'Studio did not open: ' + message);
    toast('err', 'Studio did not open', message);
  } finally {
    setBusy(false);
  }
}

/* ------------------------------------- global search + command palette */

async function ensureSearchIndex(): Promise<SearchDoc[]> {
  if (state.searchIndex) return state.searchIndex;
  const client = requireClient();
  const snapshot = await collectStudioSnapshot(client);
  const store = new CmsStore(client);
  const safeRead = async <T>(path: string, fallback: T, validate: (value: unknown) => T): Promise<T> => {
    try {
      return (await store.readJson(path, fallback, validate)).data;
    } catch {
      return fallback;
    }
  };
  const content = await import('../lib/cms/content.ts');
  const activity = await import('../lib/cms/activity.ts');
  const redirects = await import('../lib/cms/redirects.ts');
  const [templates, snippets, blocks, redirectRules, activityData, collaboration] = await Promise.all([
    safeRead(CMS_PATHS.templates, { version: 1 as const, templates: [] }, content.validateTemplatesData),
    safeRead(CMS_PATHS.snippets, { version: 1 as const, snippets: [] }, content.validateSnippetsData),
    safeRead(CMS_PATHS.blocks, { version: 1 as const, blocks: [] }, content.validateBlocksData),
    safeRead(CMS_PATHS.redirects, { version: 1 as const, redirects: [] }, redirects.validateRedirectsData),
    safeRead(CMS_PATHS.activity, { version: 1 as const, events: [] }, activity.validateActivityData),
    safeRead(CMS_PATHS.collaboration, DEFAULT_COLLABORATION, validateCollaborationData),
  ]);
  const healthByPath: Record<string, { errors: number; warnings: number }> = {};
  const searchPages = snapshot.pages.map((page) => {
    let title = '';
    let errors = 0;
    let warnings = 0;
    try {
      const parsed = parsePage(page.text);
      title = parsed.meta.title;
      for (const issue of validatePage(parsed.document, parsed.meta)) {
        if (issue.level === 'error') errors += 1;
        else if (issue.level === 'warning') warnings += 1;
      }
    } catch {
      errors += 1;
    }
    healthByPath[page.path] = { errors, warnings };
    const rel = page.path.startsWith(state.config.contentRoot + '/')
      ? page.path.slice(state.config.contentRoot.length + 1)
      : page.path;
    const project = rel.includes('/') ? rel.split('/')[0] : '';
    return { path: page.path, text: page.text, title, project };
  });
  const docs = buildSearchIndex({
    pages: searchPages,
    assets: snapshot.images.map((image) => ({
      path: image.path,
      name: image.path.slice(image.path.lastIndexOf('/') + 1),
      sha: image.sha,
    })),
    templates: content.mergeTemplates(templates).templates,
    snippets: snippets.snippets,
    blocks: blocks.blocks,
    comments: collaboration.comments,
    reviews: collaboration.reviews,
    activity: activityData.events,
    redirects: redirectRules.redirects,
    healthByPath,
  });
  state.searchIndex = docs;
  return docs;
}

function hasOpenModal(): boolean {
  return state.dialogs.length > 0 || document.querySelector('.ad-dialog-backdrop') !== null || isCommandCenterOpen();
}

function buildPaletteCommands(): CommandItem[] {
  const commands: CommandItem[] = [];
  const can = (permission?: CmsPermission): boolean => !permission || roleCan(state.studioRole, permission);
  const add = (command: CommandItem): void => {
    if (can(command.permission)) commands.push(command);
  };
  const recent = state.preferences.recentDocuments.slice(0, 5);
  recent.forEach((path, index) => {
    add({
      id: 'recent:' + path,
      title: 'Open recent: ' + pageLabel(path),
      category: 'Navigate',
      keywords: ['recent', 'open', path],
      shortcut: index === 0 ? 'Recent' : undefined,
      run: () => openPage(path),
    });
  });
  add({ id: 'dashboard', title: 'Open Dashboard', category: 'Navigate', keywords: ['home', 'overview', 'stats'], run: () => openDashboard() });
  add({ id: 'projects', title: 'All projects', category: 'Navigate', keywords: ['project list', 'repositories'], run: () => goProjects() });
  add({ id: 'studio-search', title: 'Search documentation…', category: 'Navigate', keywords: ['find', 'global search', 'content'], shortcut: 'Ctrl+Shift+F', run: () => openGlobalSearch() });
  add({ id: 'assets', title: 'Open Assets', category: 'Navigate', keywords: ['images', 'media', 'asset manager'], run: () => openAssetsManager() });
  if (state.project) {
    add({ id: 'project-pages', title: 'Open project pages', category: 'Navigate', keywords: ['explorer', 'home', state.project.slug], run: () => openProjectWorkspace() });
    add({ id: 'new-page', title: 'New page', category: 'Document', keywords: ['create', 'document', 'page'], permission: 'create', run: () => openNewPageDialog() });
  }
  if (state.page) {
    add({ id: 'page-history', title: 'Revision history of ' + pageLabel(state.page.path), category: 'Document', keywords: ['history', 'restore', 'compare', 'revisions'], run: () => openStudioModule('history', { path: state.page?.path ?? null }) });
  }
  add({ id: 'studio-overview', title: 'Studio: Overview', category: 'Studio', keywords: ['studio', 'project overview'], run: () => openStudioModule('overview') });
  for (const def of STUDIO_MODULES) {
    if (def.id === 'overview') continue;
    add({
      id: 'studio-' + def.id,
      title: 'Studio: ' + def.label,
      category: 'Studio',
      keywords: ['studio', def.group.toLowerCase(), def.label.toLowerCase()],
      ...(def.permission ? { permission: def.permission } : {}),
      run: () => openStudioModule(def.id),
    });
  }
  add({ id: 'theme', title: 'Toggle light / dark theme', category: 'View', keywords: ['appearance', 'dark', 'light'], run: () => toggleTheme() });
  add({ id: 'shortcuts', title: 'Keyboard shortcuts', category: 'View', keywords: ['help', 'keys'], run: () => openShortcutsDialog() });
  add({ id: 'reload-pages', title: 'Reload pages from GitHub', category: 'Workspace', keywords: ['refresh', 'sync'], run: () => loadPages() });
  for (const command of state.studioCommands) add(command);
  return commands;
}

async function handleSearchSelection(doc: SearchDoc): Promise<void> {
  if (doc.kind === 'page' && doc.path) {
    await openPage(doc.path);
    return;
  }
  if (doc.kind === 'asset') {
    await openAssetsManager();
    return;
  }
  if (doc.kind === 'template' || doc.kind === 'snippet' || doc.kind === 'block') {
    await openStudioModule('content', { path: doc.path ?? null });
    return;
  }
  if (doc.kind === 'review' || doc.kind === 'comment' || doc.kind === 'activity') {
    await openStudioModule('collaboration');
    return;
  }
  if (doc.kind === 'redirect') {
    await openStudioModule('seo');
    return;
  }
  await openStudioModule('overview');
}

function commandCenterOptions(mode: 'commands' | 'search', initialQuery?: string) {
  return {
    mode,
    ...(initialQuery !== undefined ? { initialQuery } : {}),
    projects: state.projects.map((project) => ({ slug: project.slug, name: project.name })),
    getCommands: () => buildPaletteCommands(),
    search: async ({ query, filters }: { query: string; filters: Parameters<typeof searchDocuments>[2] }) => {
      const docs = await ensureSearchIndex();
      return searchDocuments(docs, query, filters, { limit: 60 }).results;
    },
    onSelectResult: (doc: SearchDoc) => handleSearchSelection(doc),
  };
}

function openCommandPalette(): void {
  if (!state.client || hasOpenModal()) return;
  openCommandCenter(commandCenterOptions('commands'));
}

function openGlobalSearch(initialQuery?: string): void {
  if (!state.client || (hasOpenModal() && !isCommandCenterOpen())) return;
  openCommandCenter(commandCenterOptions('search', initialQuery));
}

/* ------------------------------------------------------------------ shell */

function renderShell(): void {
  const app = maybe('app');
  if (!app) return;
  state.rail = 'projects';
  state.project = null;
  state.site = false;
  state.pages = [];
  state.page = null;
  state.filter = '';
  state.pending.clear();
  state.imageCache.clear();
  state.imageDirCache.clear();
  resetProjectViewState();
  setRailOpen(false);
  const railToggle = maybe('rail-toggle');
  if (railToggle) railToggle.hidden = false;
  const signout = maybe('signout');
  if (signout) signout.hidden = false;
  const dashboardButton = maybe('dashboard-open');
  if (dashboardButton) dashboardButton.hidden = false;

  const rail = h(
    'aside',
    { class: 'ad-rail', id: 'ad-rail', 'aria-label': 'Projects and pages' },
    h('div', { class: 'ad-rail-head', id: 'rail-head' }),
    h('div', { class: 'ad-rail-scroll', id: 'rail-list' }),
    h('div', { class: 'ad-rail-foot', id: 'rail-foot' })
  );
  const workspace = h('section', { class: 'ad-workspace', id: 'workspace' });
  app.replaceChildren(h('div', { class: 'ad-shell' }, rail, workspace));
  state.projectsLoading = true;
  state.pagesLoading = false;
  renderRail();
  renderDashboardLoading();
}

function renderWorkspaceEmpty(title: string, text: string, actions: HTMLElement[]): void {
  destroyRuntime();
  destroyStudio();
  const workspace = maybe('workspace');
  if (!workspace) return;
  workspace.replaceChildren(
    h(
      'div',
      { class: 'ad-empty' },
      h('p', { class: 'ad-empty-title', text: title }),
      h('p', { class: 'ad-empty-text', text }),
      actions.length ? h('div', { class: 'ad-row' }, ...actions) : null
    )
  );
}

function renderWorkspaceLoading(text: string, variant: 'editor' | 'home' = 'editor'): void {
  destroyRuntime();
  destroyStudio();
  const workspace = maybe('workspace');
  if (!workspace) return;
  workspace.replaceChildren(skeletonState({ text, testid: 'workspace-loading', variant }));
}

function renderRail(): void {
  const head = maybe('rail-head');
  const list = maybe('rail-list');
  const foot = maybe('rail-foot');
  if (!head || !list || !foot) return;
  head.replaceChildren();
  list.replaceChildren();
  foot.replaceChildren();

  if (state.rail === 'projects') {
    head.append(
      h(
        'div',
        { class: 'ad-filter-row' },
        h('input', {
          class: 'ad-input',
          type: 'search',
          placeholder: 'Filter projects',
          spellcheck: 'false',
          'aria-label': 'Filter projects',
          value: state.filter,
          oninput: (event: Event) => {
            state.filter = (event.target as HTMLInputElement).value.toLowerCase();
            renderProjectList();
          },
        }),
        h('button', {
          class: 'ad-btn small',
          type: 'button',
          text: 'New',
          'data-testid': 'new-project',
          onclick: () => openProjectDialog(null),
        })
      )
    );
    foot.append(
      h('button', {
        class: 'ad-btn ghost small',
        type: 'button',
        text: 'Reload',
        onclick: () => {
          void loadProjects();
        },
      }),
      h('button', {
        class: 'ad-btn ghost small',
        type: 'button',
        text: 'Site home',
        onclick: () => {
          void openSiteHome();
        },
      })
    );
    renderProjectList();
    return;
  }

  head.append(
    h(
      'div',
      { class: 'ad-filter-row' },
      h('button', {
        class: 'ad-btn ghost small',
        type: 'button',
        text: 'All projects',
        'data-testid': 'all-projects',
        onclick: () => {
          void goProjects();
        },
      }),
      state.project
        ? h('button', {
            class: 'ad-btn ghost small',
            type: 'button',
            text: 'Project',
            'data-testid': 'edit-project',
            onclick: () => openProjectDialog(state.project),
          })
        : null
    ),
    h('div', { class: 'ad-rail-title', text: state.project ? state.project.name : 'Site home' }),
    h('div', {
      class: 'ad-rail-crumb',
      text: state.project
        ? state.project.slug + ' · ' + plural(state.pages.length, 'page')
        : state.config.contentRoot,
    }),
    h(
      'div',
      { class: 'ad-filter-row' },
      h('input', {
        class: 'ad-input',
        type: 'search',
        placeholder: 'Search pages',
        spellcheck: 'false',
        'aria-label': 'Search pages',
        'data-testid': 'page-search',
        value: state.filter,
        oninput: (event: Event) => {
          state.filter = (event.target as HTMLInputElement).value.toLowerCase();
          renderPageList();
        },
      }),
      state.project
        ? h('button', {
            class: 'ad-btn small',
            type: 'button',
            text: 'New',
            'data-testid': 'new-page',
            onclick: () => openNewPageDialog(),
          })
        : null
    )
  );
  foot.append(
    h('button', {
      class: 'ad-btn ghost small',
      type: 'button',
      text: 'Project home',
      'data-testid': 'project-home',
      onclick: () => {
        void openProjectWorkspace();
      },
    }),
    h('button', {
      class: 'ad-btn ghost small',
      type: 'button',
      text: 'Assets',
      'data-testid': 'open-assets',
      onclick: () => {
        void openAssetsManager();
      },
    }),
    h('button', {
      class: 'ad-btn ghost small' + (state.projectView === 'studio' ? ' is-active' : ''),
      type: 'button',
      text: 'Studio',
      title: 'History, publishing, content tools, health, SEO, insights, collaboration, automation and portability',
      'data-testid': 'open-studio',
      onclick: () => {
        void openStudioModule(state.studioModule, { path: state.studioFocusPath, assetPath: state.studioFocusAsset });
      },
    }),
    h('button', {
      class: 'ad-btn ghost small',
      type: 'button',
      text: 'Reload',
      'data-testid': 'reload-pages',
      onclick: () => {
        if (state.projectView === 'assets') void loadAssets();
        else if (state.projectView === 'studio') void openStudioModule(state.studioModule, { path: state.studioFocusPath, assetPath: state.studioFocusAsset, refresh: true });
        else void loadPages();
      },
    })
  );
  renderPageList();
}

function railLoading(text: string, rows = 5): HTMLElement {
  return h(
    'div',
    { class: 'ad-rail-skeleton', role: 'status', 'aria-live': 'polite', 'aria-label': text },
    h('span', { class: 'ad-sr-only', text }),
    skeletonRows(rows)
  );
}

function renderProjectList(): void {
  const box = maybe('rail-list');
  if (!box) return;
  box.replaceChildren();
  if (state.projectsLoading) {
    box.append(railLoading('Loading projects…', 5));
    return;
  }
  if (!state.projects.length) {
    box.append(h('p', { class: 'ad-rail-empty', text: 'No projects yet. Use New to create the first one.' }));
    return;
  }
  const filter = state.filter;
  const visible = state.projects.filter((project) =>
    (project.name + ' ' + project.slug).toLowerCase().includes(filter)
  );
  if (!visible.length) {
    box.append(h('p', { class: 'ad-rail-empty', text: 'No project matches that filter.' }));
    return;
  }
  for (const project of visible) {
    const active = state.rail === 'pages' && state.project?.slug === project.slug;
    box.append(
      h(
        'button',
        {
          class: 'ad-item' + (active ? ' is-active' : ''),
          type: 'button',
          'data-testid': 'project-item',
          'data-project': '1',
          'data-slug': project.slug,
          onclick: () => {
            setRailOpen(false);
            void openProject(project.slug);
          },
        },
        h(
          'span',
          { class: 'ad-item-name' },
          h('span', { class: 'ad-item-dot', style: 'background:' + safeAccent(project.accent) }),
          project.name
        ),
        h('span', { class: 'ad-item-meta', text: project.slug + ' · ' + plural(project.pages ?? 0, 'page') })
      )
    );
  }
}

function pageRelative(path: string): string {
  if (state.project) return projectRelativePath(path, state.config.contentRoot, state.project.slug);
  const prefix = state.config.contentRoot.replace(/\/$/, '') + '/';
  return path.startsWith(prefix) ? path.slice(prefix.length) : pageDisplayPath(path, state.config.contentRoot);
}

function pageLabel(path: string): string {
  const rel = pageRelative(path);
  const parts = rel.split('/').filter(Boolean);
  const basename = parts.pop() ?? rel;
  const name = basename.replace(/\.mdx?$/i, '');
  if (name === 'index') return parts.length ? 'Overview' : state.project ? 'Overview' : 'Home';
  return prettify(name);
}

function resetExplorerSelection(): void {
  state.selected.clear();
  state.selectAnchor = null;
  state.focusKey = null;
}

function resetProjectViewState(): void {
  destroyStudio();
  invalidateRepositoryCaches();
  state.projectView = 'pages';
  state.assets = null;
  state.assetsError = '';
  state.assetsLoading = false;
  state.assetsSeq += 1;
  resetExplorerSelection();
}

function pruneSelection(): void {
  const known = new Set(state.pages.map((entry) => entry.path));
  for (const path of [...state.selected]) if (!known.has(path)) state.selected.delete(path);
  if (state.selectAnchor && !known.has(state.selectAnchor)) state.selectAnchor = null;
}

function selectedPathsInProject(): string[] {
  if (!state.project) return [];
  const dir = projectDirectory(state.config.contentRoot, state.project.slug) + '/';
  return [...state.selected].filter((path) => path.startsWith(dir)).sort((a, b) => a.localeCompare(b));
}

function visibleExplorerPages(): PageEntry[] {
  const filter = state.filter.trim().toLowerCase();
  const visible = state.pages.filter((entry) => {
    if (!filter) return true;
    const rel = pageRelative(entry.path).toLowerCase();
    return rel.includes(filter) || pageLabel(entry.path).toLowerCase().includes(filter);
  });
  if (state.sort === 'title') {
    visible.sort((a, b) => pageLabel(a.path).localeCompare(pageLabel(b.path)) || a.path.localeCompare(b.path));
  } else {
    visible.sort((a, b) => a.path.localeCompare(b.path));
  }
  return visible;
}

interface FolderNode {
  name: string;
  path: string;
  folders: Map<string, FolderNode>;
  pages: PageEntry[];
}

function countFolderPages(folder: FolderNode): number {
  let total = folder.pages.length;
  for (const child of folder.folders.values()) total += countFolderPages(child);
  return total;
}

function renderPageRow(entry: PageEntry, depth: number): HTMLElement {
  const active = state.page?.path === entry.path;
  const dirty = active && state.page?.dirty === true;
  const selectable = state.project !== null;
  const selected = selectable && state.selected.has(entry.path);
  const rel = pageRelative(entry.path);
  const row = h('div', {
    class: 'ad-tree-item' + (active ? ' is-active' : '') + (selected ? ' is-selected' : ''),
    style: '--ad-depth:' + depth,
  });
  if (selectable) {
    row.append(
      h('input', {
        class: 'ad-tree-check',
        type: 'checkbox',
        checked: selected,
        'data-testid': 'page-select',
        'data-path': entry.path,
        'data-focus-key': 'sel:' + entry.path,
        'aria-label': 'Select ' + rel,
        onclick: (event: MouseEvent) => event.stopPropagation(),
        onchange: (event: Event) => {
          const box = event.target as HTMLInputElement;
          if (box.checked) state.selected.add(entry.path);
          else state.selected.delete(entry.path);
          state.selectAnchor = entry.path;
          state.focusKey = 'sel:' + entry.path;
          renderPageList();
        },
      })
    );
  }
  row.append(
    h(
      'button',
      {
        class: 'ad-item ad-tree-page' + (active ? ' is-active' : '') + (dirty ? ' is-dirty' : ''),
        type: 'button',
        'data-testid': 'page-item',
        'data-path': entry.path,
        'data-focus-key': 'page:' + entry.path,
        'aria-current': active ? 'page' : null,
        title: rel,
        onclick: () => {
          setRailOpen(false);
          void openPage(entry.path);
        },
      },
      h('span', { class: 'ad-item-name', text: pageLabel(entry.path) })
    )
  );
  return row;
}

function appendFolderChildren(
  folder: FolderNode,
  depth: number,
  out: HTMLElement[],
  filterActive: boolean
): void {
  const pages = folder.pages.slice().sort((a, b) => {
    const aRel = pageRelative(a.path);
    const bRel = pageRelative(b.path);
    const aIndex = /(^|\/)index\.mdx$/i.test(aRel) ? 0 : 1;
    const bIndex = /(^|\/)index\.mdx$/i.test(bRel) ? 0 : 1;
    return aIndex - bIndex || aRel.localeCompare(bRel);
  });
  for (const entry of pages) out.push(renderPageRow(entry, depth));
  const folders = [...folder.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const child of folders) {
    const key = (state.project?.slug ?? '') + '|' + child.path;
    const collapsed = !filterActive && state.collapsed.has(key);
    const toggle = h(
      'button',
      {
        class: 'ad-tree-toggle',
        type: 'button',
        'aria-expanded': collapsed ? 'false' : 'true',
        'data-testid': 'folder-toggle',
        'data-folder': child.path,
        title: (collapsed ? 'Expand ' : 'Collapse ') + child.path,
        onclick: () => {
          if (state.collapsed.has(key)) state.collapsed.delete(key);
          else state.collapsed.add(key);
          state.focusKey = 'folder:' + key;
          renderPageList();
        },
      },
      h('span', { class: 'ad-tree-caret', 'aria-hidden': 'true', text: collapsed ? '▸' : '▾' }),
      h('span', { class: 'ad-tree-folder-name', text: child.name }),
      h('span', { class: 'ad-tree-folder-count', text: String(countFolderPages(child)) })
    );
    toggle.dataset.focusKey = 'folder:' + key;
    const wrapper = h(
      'div',
      { class: 'ad-tree-folder' + (collapsed ? ' is-collapsed' : ''), style: '--ad-depth:' + depth },
      toggle
    );
    if (!collapsed) {
      const kids: HTMLElement[] = [];
      appendFolderChildren(child, depth + 1, kids, filterActive);
      wrapper.append(h('div', { class: 'ad-tree-children' }, ...kids));
    }
    out.push(wrapper);
  }
}

/** Arrow/Home/End/Enter/Space keyboard navigation for the page explorer. */
function onExplorerKeydown(event: KeyboardEvent): void {
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (!target) return;
  const button = target.closest<HTMLButtonElement>('[data-testid="page-item"]');
  const checkbox = button ? null : target.closest<HTMLInputElement>('[data-testid="page-select"]');
  if (!button && !checkbox) return;
  const focusButton =
    button ?? checkbox?.parentElement?.querySelector<HTMLButtonElement>('[data-testid="page-item"]') ?? null;
  if (!focusButton) return;
  const buttons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-testid="page-tree"] [data-testid="page-item"]')
  );
  const index = buttons.indexOf(focusButton);
  if (index < 0) return;
  const path = focusButton.dataset.path ?? '';
  const selectable = state.project !== null;
  const moveFocus = (nextIndex: number): void => {
    const next = buttons[nextIndex];
    if (!next) return;
    const nextPath = next.dataset.path ?? '';
    if (event.shiftKey && selectable && nextPath) {
      if (!state.selectAnchor) state.selectAnchor = path;
      const anchorIndex = buttons.findIndex((item) => item.dataset.path === state.selectAnchor);
      const from = anchorIndex >= 0 ? anchorIndex : index;
      const [start, end] = from <= nextIndex ? [from, nextIndex] : [nextIndex, from];
      for (let i = start; i <= end; i += 1) {
        const rangePath = buttons[i].dataset.path;
        if (rangePath) state.selected.add(rangePath);
      }
      state.focusKey = 'page:' + nextPath;
      renderPageList();
      return;
    }
    next.focus();
  };
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    moveFocus(Math.min(buttons.length - 1, index + 1));
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    moveFocus(Math.max(0, index - 1));
  } else if (event.key === 'Home') {
    event.preventDefault();
    moveFocus(0);
  } else if (event.key === 'End') {
    event.preventDefault();
    moveFocus(buttons.length - 1);
  } else if (event.key === 'Enter' && button) {
    event.preventDefault();
    button.click();
  } else if ((event.key === ' ' || event.key === 'Spacebar') && button && selectable) {
    event.preventDefault();
    if (state.selected.has(path)) state.selected.delete(path);
    else state.selected.add(path);
    state.selectAnchor = path;
    state.focusKey = 'page:' + path;
    renderPageList();
  }
}

function renderPageList(): void {
  const box = maybe('rail-list');
  if (!box) return;
  const previousScroll = box.scrollTop;
  box.replaceChildren();
  const focusKey = state.focusKey;
  state.focusKey = null;
  if (state.pagesLoading) {
    box.append(railLoading('Loading pages…', 6));
    return;
  }

  const toolbar = h(
    'div',
    { class: 'ad-explorer-bar' },
    h(
      'label',
      { class: 'ad-sort' },
      h('span', { class: 'ad-sr-only', text: 'Sort pages' }),
      h(
        'select',
        {
          class: 'ad-select ad-select-small',
          'data-testid': 'explorer-sort',
          'data-focus-key': 'explorer-sort',
          onchange: (event: Event) => {
            const value = (event.target as HTMLSelectElement).value;
            state.sort = value === 'path' || value === 'title' ? value : 'folder';
            state.focusKey = 'explorer-sort';
            renderPageList();
          },
        },
        h('option', { value: 'folder', text: 'Folders first', selected: state.sort === 'folder' }),
        h('option', { value: 'path', text: 'File path A–Z', selected: state.sort === 'path' }),
        h('option', { value: 'title', text: 'Title A–Z', selected: state.sort === 'title' })
      )
    ),
    state.project
      ? h('span', {
          class: 'ad-explorer-count',
          'data-testid': 'explorer-count',
          text: plural(state.pages.length, 'page'),
        })
      : null
  );

  const tree = h('div', {
    class: 'ad-tree',
    role: 'group',
    'aria-label': 'Page explorer',
    'data-testid': 'page-tree',
    onkeydown: onExplorerKeydown,
  });

  const selectedCount = state.project ? state.selected.size : 0;
  const bulk =
    selectedCount > 0
      ? h(
          'div',
          {
            class: 'ad-bulk',
            'data-testid': 'bulk-bar',
            role: 'region',
            'aria-label': 'Bulk page actions',
          },
          h('span', {
            class: 'ad-bulk-count',
            'data-testid': 'bulk-count',
            text: selectedCount + ' selected',
          }),
          h(
            'div',
            { class: 'ad-bulk-actions' },
            h('button', {
              class: 'ad-btn small',
              type: 'button',
              text: 'Move…',
              'data-testid': 'bulk-move',
              onclick: () => openMoveDialog(selectedPathsInProject()),
            }),
            h('button', {
              class: 'ad-btn small',
              type: 'button',
              text: 'Duplicate…',
              'data-testid': 'bulk-duplicate',
              onclick: () => openDuplicateDialog(selectedPathsInProject()),
            }),
            h('button', {
              class: 'ad-btn small danger',
              type: 'button',
              text: 'Delete',
              'data-testid': 'bulk-delete',
              onclick: () => openDeleteDialog(selectedPathsInProject()),
            }),
            h('button', {
              class: 'ad-btn ghost small',
              type: 'button',
              text: 'Clear',
              'data-testid': 'bulk-clear',
              onclick: () => {
                resetExplorerSelection();
                renderPageList();
              },
            })
          )
        )
      : null;

  const visible = visibleExplorerPages();
  const filterActive = state.filter.trim() !== '';
  const nodes: HTMLElement[] = [];
  if (!state.pages.length) {
    nodes.push(
      h('p', {
        class: 'ad-rail-empty',
        text: state.project ? 'No pages yet. Use New to create one.' : 'No pages found on the site home.',
      })
    );
  } else if (!visible.length) {
    nodes.push(h('p', { class: 'ad-rail-empty', text: 'No page matches that search.' }));
  } else if (state.sort !== 'folder') {
    for (const entry of visible) nodes.push(renderPageRow(entry, 1));
  } else {
    const root: FolderNode = { name: '', path: '', folders: new Map(), pages: [] };
    for (const entry of visible) {
      const segments = pageRelative(entry.path).split('/').filter(Boolean);
      segments.pop();
      let node = root;
      let acc = '';
      for (const segment of segments) {
        acc = acc ? acc + '/' + segment : segment;
        let child = node.folders.get(segment);
        if (!child) {
          child = { name: segment, path: acc, folders: new Map(), pages: [] };
          node.folders.set(segment, child);
        }
        node = child;
      }
      node.pages.push(entry);
    }
    appendFolderChildren(root, 1, nodes, filterActive);
  }
  tree.append(...nodes);
  box.append(toolbar, ...(bulk ? [bulk] : []), tree);
  box.scrollTop = previousScroll;

  if (focusKey) {
    const controls = Array.from(box.querySelectorAll<HTMLElement>('[data-focus-key]'));
    const target = controls.find((control) => control.dataset.focusKey === focusKey);
    target?.focus();
  }
}

/* ---------------------------------------------------------- page explorer */

function pageReadyForOperation(): boolean {
  const page = state.page;
  if (!page) return false;
  if (page.dirty || page.isNew || state.pending.size > 0) {
    toast(
      'warn',
      'Save the page first',
      'Save or discard unsaved changes before moving, duplicating or deleting this page.'
    );
    return false;
  }
  return true;
}

function projectRelToRepoPath(slug: string, rel: string): string {
  return projectDirectory(state.config.contentRoot, slug) + '/' + rel;
}

function normalizeFolderRel(value: string): { ok: true; rel: string } | { ok: false; error: string } {
  const raw = value.trim().replace(/^\/+|\/+$/g, '');
  if (!raw) return { ok: true, rel: '' };
  const placeholder = '/placeholder-page.mdx';
  const normalized = normalizePageRelPath(raw + placeholder);
  if (!normalized.ok) return normalized;
  if (!normalized.rel.endsWith(placeholder)) {
    return { ok: false, error: 'Enter a folder path such as guides, or leave it empty for the project root.' };
  }
  const rel = normalized.rel.slice(0, -placeholder.length);
  if (rel.split('/').some((segment) => /\.mdx$/i.test(segment))) {
    return { ok: false, error: 'Enter a folder path, not a page file name.' };
  }
  return { ok: true, rel };
}

function copyPathCandidate(rel: string, taken: Set<string>): string {
  const slash = rel.lastIndexOf('/');
  const folder = slash >= 0 ? rel.slice(0, slash + 1) : '';
  const name = rel.slice(slash + 1);
  const stem = name.replace(/\.mdx$/i, '');
  let candidate = folder + stem + '-copy.mdx';
  let counter = 2;
  while (taken.has(candidate.toLowerCase())) {
    candidate = folder + stem + '-copy-' + counter + '.mdx';
    counter += 1;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Reload remote page data after a conflict without touching local work: the
 * open editor (unsaved edits, pending uploads) is left alone, and the explorer
 * selection is preserved as far as the paths still exist. loadPages() prunes
 * any selected path that disappeared upstream.
 */
async function reloadProjectPages(): Promise<void> {
  state.imageDirCache.clear();
  if (state.project) await loadPages();
  else await loadProjects();
}

function openMoveDialog(paths: string[]): void {
  const project = state.project;
  if (!project) {
    toast('warn', 'Pick a project first', 'Pages can only be moved inside a project folder.');
    return;
  }
  const projectDir = projectDirectory(state.config.contentRoot, project.slug) + '/';
  const unique = [...new Set(paths)].filter((path) => path.startsWith(projectDir));
  if (!unique.length) {
    toast('warn', 'Nothing to move', 'Select pages inside the open project folder.');
    return;
  }
  if (state.page && (state.page.dirty || state.page.isNew || state.pending.size > 0)) {
    // A move can rewrite links in any page, including the open one.
    toast(
      'warn',
      'Save the page first',
      'Save or discard unsaved changes to the open page before moving pages; the move may rewrite links inside it.'
    );
    return;
  }
  const single = unique.length === 1;

  const errorBox = createOpErrorBox('move-error');
  const targetInput = single
    ? h('input', {
        class: 'ad-input',
        type: 'text',
        autocomplete: 'off',
        spellcheck: 'false',
        value: pageRelative(unique[0]),
        'data-testid': 'move-path',
        'aria-label': 'New page path',
      })
    : null;
  const folderInput = single
    ? null
    : h('input', {
        class: 'ad-input',
        type: 'text',
        autocomplete: 'off',
        spellcheck: 'false',
        placeholder: 'guides (leave empty for the project root)',
        'data-testid': 'move-folder',
        'aria-label': 'Destination folder',
      });

  const content = h(
    'div',
    { class: 'ad-op' },
    h('p', {
      class: 'ad-hint',
      text: single
        ? 'Enter the new path inside “' + project.slug + '/”. .mdx is added automatically if you leave it off.'
        : 'The selected pages keep their file names and move into this folder inside “' + project.slug + '/”. Leave it empty to move them to the project root.',
    }),
    single
      ? h('label', { class: 'ad-field' }, h('span', { text: 'New path' }), targetInput as HTMLElement)
      : h('label', { class: 'ad-field' }, h('span', { text: 'Destination folder' }), folderInput as HTMLElement),
    single
      ? null
      : h(
          'ul',
          { class: 'ad-move-list' },
          ...unique.map((path) => h('li', { text: pageRelative(path) }))
        ),
    h('p', {
      class: 'ad-hint',
      text:
        'Destination paths and routes are checked against a fresh GitHub listing before anything is written. Existing pages, images/ folders and reserved site routes are rejected.',
    }),
    errorBox.node
  );

  let prepared: MovePreparation | null = null;

  const cancel = h('button', {
    class: 'ad-btn ghost',
    type: 'button',
    text: 'Cancel',
    'data-testid': 'dialog-cancel',
    onclick: () => handle.close(),
  });
  const submitButton = h('button', {
    class: 'ad-btn primary',
    type: 'button',
    text: single ? 'Move page' : 'Move ' + unique.length + ' pages',
    'data-testid': 'move-submit',
  });
  const footer = h('div', { class: 'ad-row' });
  footer.style.width = '100%';
  footer.append(h('span', { class: 'ad-spacer' }), cancel, submitButton);

  const runMove = async (next: MovePreparation, rewriteLinks: boolean): Promise<void> => {
    handle.setBusy(true);
    const errorNode =
      content.querySelector<HTMLElement>('[data-testid="move-error"]') ?? errorBox.node;
    try {
      const result = await executeMove(requireClient(), next, rewriteLinks);
      handle.close();
      resetExplorerSelection();
      const oldOpen = state.page?.path ?? null;
      const moveMap = new Map(next.moves.map((move) => [move.from, move.to]));
      const inboundPaths = new Set(
        next.linkPlan.updates.filter((update) => !moveMap.has(update.fromPath)).map((update) => update.path)
      );
      await loadPages();
      const movedLabel =
        next.moves.length === 1
          ? pageDisplayPath(next.moves[0].from, state.config.contentRoot) +
            ' → ' +
            pageDisplayPath(next.moves[0].to, state.config.contentRoot)
          : plural(next.moves.length, 'page');
      if (rewriteLinks) {
        const rewriteNote =
          result.rewrittenPages > 0
            ? ' Rewrote links in ' +
              plural(result.rewrittenPages, 'page') +
              ' (' +
              plural(result.inboundLinks, 'inbound link') +
              ', ' +
              plural(result.selfLinks, 'self link') +
              ').'
            : '';
        setStatus(
          'ok',
          'Moved ' + movedLabel + '.' + rewriteNote + ' The move appears on the live site only after the next GitHub Pages rebuild.',
          result.commitUrl
        );
        toast(
          'ok',
          'Moved on GitHub',
          movedLabel + '.' + rewriteNote + ' Visible on the live site after the next Pages rebuild.',
          result.commitUrl
        );
      } else {
        setStatus(
          'warn',
          'Moved ' +
            movedLabel +
            ' without rewriting links. Links to the old path were left untouched and may now be broken. The moved page appears on the live site only after the next GitHub Pages rebuild finishes.',
          result.commitUrl
        );
        toast(
          'warn',
          'Moved without rewriting links',
          movedLabel + '. Internal links were left untouched and may now point to the old path.',
          result.commitUrl
        );
      }
      for (const warning of result.warnings ?? []) toast('warn', 'Move notice', warning);
      if (oldOpen) {
        if (moveMap.has(oldOpen)) await openPage(moveMap.get(oldOpen) as string);
        else if (inboundPaths.has(oldOpen)) await openPage(oldOpen);
      }
    } catch (err) {
      handle.setBusy(false);
      submitButton.textContent = single ? 'Move page' : 'Move ' + unique.length + ' pages';
      paintOpError(errorNode, err, () => {
        handle.close();
        void reloadProjectPages();
      });
    }
  };

  const renderRewriteConfirmation = (next: MovePreparation): void => {
    const plan = next.linkPlan;
    const moveMap = new Map(next.moves.map((move) => [move.from, move.to]));
    const rows: HTMLElement[] = [];
    for (const move of next.moves) {
      rows.push(
        h(
          'div',
          { class: 'ad-change' },
          h('span', { class: 'ad-pill is-update', text: 'Move' }),
          h('span', {
            class: 'ad-change-path',
            text:
              pageDisplayPath(move.from, state.config.contentRoot) +
              ' → ' +
              pageDisplayPath(move.to, state.config.contentRoot),
          }),
          h('span', { class: 'ad-change-meta', text: 'new path' })
        )
      );
    }
    for (const update of plan.updates) {
      const moved = moveMap.has(update.fromPath);
      const links = update.changes.filter((change) => change.kind === 'link').length;
      const images = update.changes.filter((change) => change.kind === 'image').length;
      const counts = [
        links ? plural(links, 'link') : '',
        images ? plural(images, 'image path') : '',
      ]
        .filter(Boolean)
        .join(' + ');
      rows.push(
        h(
          'div',
          { class: 'ad-change' },
          h('span', { class: 'ad-pill ' + (moved ? 'is-image' : 'is-update'), text: moved ? 'Moved page' : 'Inbound' }),
          h('span', {
            class: 'ad-change-path',
            text: moved
              ? pageDisplayPath(update.fromPath, state.config.contentRoot) +
                ' → ' +
                pageDisplayPath(update.path, state.config.contentRoot)
              : pageDisplayPath(update.path, state.config.contentRoot),
          }),
          h('span', { class: 'ad-change-meta', text: counts + ' rewritten' })
        )
      );
    }
    const summaryParts: string[] = [];
    if (plan.inboundLinks > 0) {
      summaryParts.push(
        plural(plan.inboundLinks, 'link') + ' in ' + plural(plan.inboundPages, 'other page') + ' point to the moved ' + (next.moves.length === 1 ? 'page' : 'pages')
      );
    }
    if (plan.selfLinks > 0) {
      summaryParts.push(plural(plan.selfLinks, 'link') + ' inside the moved ' + (next.moves.length === 1 ? 'page' : 'pages') + ' keep working with updated relative paths');
    }
    const imageUpdates = plan.updates.reduce(
      (sum, update) => sum + update.changes.filter((change) => change.kind === 'image').length,
      0
    );
    if (imageUpdates > 0) {
      summaryParts.push(plural(imageUpdates, 'image path') + ' on moved pages will point at the same image files');
    }
    const warningList = plan.warnings.length
      ? h(
          'div',
          {},
          h('h3', { class: 'ad-op-heading', text: 'Needs attention' }),
          h('ul', { class: 'ad-issue-list is-warning' }, ...plan.warnings.map((warning) => h('li', { text: warning })))
        )
      : null;
    content.replaceChildren(
      h('p', {
        class: 'ad-rewrite-summary',
        text:
          'This move changes relative link paths. ' +
          (summaryParts.length ? summaryParts.join('; ') + '.' : '') +
          ' Rewrite them in the same commit?',
      }),
      h('div', { class: 'ad-review-list', 'data-testid': 'move-rewrite-list' }, ...rows),
      h('p', {
        class: 'ad-hint',
        text: 'Only Markdown links and standalone image blocks are rewritten, using the same route resolver as the dashboard. Links inside preserved raw MDX/HTML blocks are left untouched and listed below when they look like they target a moved page.',
      }),
      ...(warningList ? [warningList] : []),
      h('p', {
        class: 'ad-hint',
        text: 'If you decline, every link is left exactly as it is and may break until you fix it by hand. Moved pages and rewritten links appear on the live site only after the next GitHub Pages rebuild finishes.',
      }),
      h('div', { class: 'ad-op-error', 'data-testid': 'move-error', role: 'alert', hidden: true })
    );
    const confirmButton = h('button', {
      class: 'ad-btn primary',
      type: 'button',
      text: 'Move and rewrite links',
      'data-testid': 'move-confirm-rewrite',
    });
    const declineButton = h('button', {
      class: 'ad-btn ghost',
      type: 'button',
      text: 'Move without rewriting',
      'data-testid': 'move-decline-rewrite',
    });
    confirmButton.addEventListener('click', () => {
      if (prepared) void runMove(prepared, true);
    });
    declineButton.addEventListener('click', () => {
      if (prepared) void runMove(prepared, false);
    });
    footer.replaceChildren(cancel, h('span', { class: 'ad-spacer' }), declineButton, confirmButton);
    handle.setBusy(false);
    confirmButton.focus();
  };

  const handle = openDialog({
    title: single ? 'Rename or move page' : 'Move ' + unique.length + ' pages',
    subtitle: project.name,
    body: content,
    footer,
    testId: 'move-dialog',
    dialogClass: 'ad-op-dialog',
  });

  submitButton.addEventListener('click', () => {
    void (async () => {
      errorBox.clear();
      const requests: Array<{ from: string; to: string }> = [];
      if (single && targetInput) {
        const normalized = normalizePageRelPath(targetInput.value);
        if (!normalized.ok) {
          errorBox.show(new GitHubError('validation', 0, normalized.error));
          return;
        }
        requests.push({ from: unique[0], to: projectRelToRepoPath(project.slug, normalized.rel) });
      } else {
        const folder = normalizeFolderRel(folderInput?.value ?? '');
        if (!folder.ok) {
          errorBox.show(new GitHubError('validation', 0, folder.error));
          return;
        }
        for (const path of unique) {
          const name = path.slice(path.lastIndexOf('/') + 1);
          requests.push({
            from: path,
            to: projectRelToRepoPath(project.slug, (folder.rel ? folder.rel + '/' : '') + name),
          });
        }
      }
      handle.setBusy(true);
      submitButton.textContent = 'Checking GitHub…';
      try {
        const next = await prepareMove(requireClient(), opsConfig(), requests);
        prepared = next;
        if (next.linkPlan.updates.length > 0) {
          renderRewriteConfirmation(next);
        } else {
          await runMove(next, true);
        }
      } catch (err) {
        handle.setBusy(false);
        submitButton.textContent = single ? 'Move page' : 'Move ' + unique.length + ' pages';
        errorBox.show(err, () => {
          handle.close();
          void reloadProjectPages();
        });
      }
    })();
  });
}

function openDuplicateDialog(paths: string[]): void {
  const project = state.project;
  if (!project) {
    toast('warn', 'Pick a project first', 'Pages can only be duplicated inside a project folder.');
    return;
  }
  const projectDir = projectDirectory(state.config.contentRoot, project.slug) + '/';
  const unique = [...new Set(paths)].filter((path) => path.startsWith(projectDir));
  if (!unique.length) {
    toast('warn', 'Nothing to duplicate', 'Select pages inside the open project folder.');
    return;
  }
  if (state.page && unique.includes(state.page.path) && !pageReadyForOperation()) return;

  const taken = new Set(
    state.pages.filter((entry) => entry.path.startsWith(projectDir)).map((entry) => entry.path.slice(projectDir.length).toLowerCase())
  );
  const rows = unique.map((source) => {
    const rel = source.slice(projectDir.length);
    const input = h('input', {
      class: 'ad-input',
      type: 'text',
      autocomplete: 'off',
      spellcheck: 'false',
      value: copyPathCandidate(rel, taken),
      'data-testid': 'duplicate-target',
      'data-source': source,
      'aria-label': 'Copy path for ' + rel,
    });
    return { source, rel, input };
  });
  const errorBox = createOpErrorBox('duplicate-error');
  const content = h(
    'div',
    { class: 'ad-op' },
    h('p', {
      class: 'ad-hint',
      text:
        'Each copy is written to a new path inside “' +
        project.slug +
        '/” in one commit. Existing pages and matching routes are rejected against a fresh GitHub listing, not just the page list in this browser.',
    }),
    ...rows.map((row) =>
      h(
        'label',
        { class: 'ad-copy-row' },
        h('span', { class: 'ad-copy-source', text: 'Copy of ' + row.rel }),
        row.input
      )
    ),
    h('p', {
      class: 'ad-hint',
      text: 'A copy keeps the original frontmatter. Relative links and images inside a copy in a different folder are adjusted to point back at the original targets; same-folder copies stay byte-for-byte identical. Copies appear on the live site only after the next GitHub Pages rebuild finishes.',
    }),
    errorBox.node
  );

  const cancel = h('button', {
    class: 'ad-btn ghost',
    type: 'button',
    text: 'Cancel',
    'data-testid': 'dialog-cancel',
    onclick: () => handle.close(),
  });
  const submit = h('button', {
    class: 'ad-btn primary',
    type: 'button',
    text: rows.length === 1 ? 'Duplicate page' : 'Duplicate ' + rows.length + ' pages',
    'data-testid': 'duplicate-submit',
  });
  const footer = h('div', { class: 'ad-row' });
  footer.style.width = '100%';
  footer.append(h('span', { class: 'ad-spacer' }), cancel, submit);
  const handle = openDialog({
    title: rows.length === 1 ? 'Duplicate page' : 'Duplicate ' + rows.length + ' pages',
    subtitle: project.name,
    body: content,
    footer,
    testId: 'duplicate-dialog',
    dialogClass: 'ad-op-dialog',
  });

  const defaultLabel = rows.length === 1 ? 'Duplicate page' : 'Duplicate ' + rows.length + ' pages';
  submit.addEventListener('click', () => {
    void (async () => {
      errorBox.clear();
      const requests: Array<{ source: string; target: string }> = [];
      for (const row of rows) {
        const normalized = normalizePageRelPath(row.input.value);
        if (!normalized.ok) {
          errorBox.show(new GitHubError('validation', 0, row.rel + ': ' + normalized.error));
          return;
        }
        requests.push({ source: row.source, target: projectRelToRepoPath(project.slug, normalized.rel) });
      }
      handle.setBusy(true);
      submit.textContent = 'Duplicating…';
      try {
        const result = await duplicatePages(requireClient(), opsConfig(), requests);
        handle.close();
        resetExplorerSelection();
        await loadPages();
        const targets = result.duplicates.map((item) => item.target);
        const label =
          targets.length === 1
            ? pageDisplayPath(targets[0], state.config.contentRoot)
            : plural(targets.length, 'page');
        setStatus(
          'ok',
          'Duplicated to ' + label + '. Copies appear on the live site only after the next GitHub Pages rebuild.',
          result.commitUrl
        );
        toast(
          'ok',
          'Duplicated on GitHub',
          label + ' created in one commit: ' + result.commitSha.slice(0, 7) + '. Visible after the next Pages rebuild.',
          result.commitUrl
        );
        for (const warning of result.warnings) toast('warn', 'Duplicate notice', warning);
      } catch (err) {
        handle.setBusy(false);
        submit.textContent = defaultLabel;
        errorBox.show(err, () => {
          handle.close();
          void reloadProjectPages();
        });
      }
    })();
  });
}

function openDeleteDialog(paths: string[]): void {
  const unique = [...new Set(paths)];
  if (!unique.length) return;
  if (state.page && unique.includes(state.page.path) && !pageReadyForOperation()) return;
  const names = unique.map((path) => pageDisplayPath(path, state.config.contentRoot));
  const listText =
    names.slice(0, 6).join(', ') + (names.length > 6 ? ' and ' + (names.length - 6) + ' more' : '');
  void (async () => {
    const ok = await confirmDialog({
      title: unique.length === 1 ? 'Delete page' : 'Delete ' + unique.length + ' pages',
      message:
        'Delete ' +
        (unique.length === 1 ? '“' + names[0] + '”' : plural(unique.length, 'page') + ' (' + listText + ')') +
        ' from GitHub?',
      detail:
        'This removes ' +
        (unique.length === 1 ? 'the file' : 'these files') +
        ' in one commit and cannot be undone from the console. The ' +
        (unique.length === 1 ? 'page disappears' : 'pages disappear') +
        ' from the live site only after the next GitHub Pages rebuild finishes.',
      confirmLabel: unique.length === 1 ? 'Delete page' : 'Delete pages',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setStatus('idle', 'Deleting from GitHub…');
    try {
      const wasOpen = state.page !== null && unique.includes(state.page.path);
      const result = await deletePages(requireClient(), opsConfig(), unique);
      resetExplorerSelection();
      if (wasOpen) {
        destroyRuntime();
        closeMetadataPanel();
        state.page = null;
        state.pending.clear();
        state.projectView = 'pages';
      }
      await loadPages();
      setStatus(
        'ok',
        'Deleted ' + listText + '. The site updates only after the next GitHub Pages rebuild finishes.',
        result.commitUrl
      );
      toast(
        'ok',
        unique.length === 1 ? 'Page deleted' : 'Pages deleted',
        plural(result.deleted.length, 'file') +
          ' removed in one commit: ' +
          result.commitSha.slice(0, 7) +
          '. Visible on the live site only after the next Pages rebuild.',
        result.commitUrl
      );
    } catch (err) {
      const message = formatError(err);
      setStatus('err', 'Delete failed: ' + message);
      showOperationError('Delete failed', err, () => {
        void reloadProjectPages();
      });
    } finally {
      setBusy(false);
    }
  })();
}

/* --------------------------------------------------------- project home */

function renderProjectWorkspace(): void {
  const project = state.project;
  const workspace = maybe('workspace');
  if (!project || !workspace) return;
  destroyStudio();
  const folders = new Set<string>();
  for (const entry of state.pages) {
    const rel = pageRelative(entry.path);
    if (rel.includes('/')) folders.add(rel.slice(0, rel.lastIndexOf('/')));
  }
  const header = h(
    'header',
    { class: 'ad-home-head' },
    h(
      'div',
      {},
      h('p', { class: 'ad-dash-eyebrow', text: 'Project' }),
      h('h1', { class: 'ad-dash-title', text: project.name }),
      project.description ? h('p', { class: 'ad-dash-sub', text: project.description }) : null,
      h('p', {
        class: 'ad-dash-sub',
        'data-testid': 'project-summary',
        text:
          project.slug +
          ' · ' +
          plural(state.pages.length, 'page') +
          (folders.size ? ' in ' + plural(folders.size, 'folder') : ''),
      })
    ),
    h(
      'div',
      { class: 'ad-dash-actions' },
      h('button', {
        class: 'ad-btn small',
        type: 'button',
        text: 'New page',
        'data-testid': 'project-new-page',
        onclick: () => openNewPageDialog(),
      }),
      h('button', {
        class: 'ad-btn small',
        type: 'button',
        text: 'Assets',
        'data-testid': 'project-assets',
        onclick: () => {
          void openAssetsManager();
        },
      }),
      h('button', {
        class: 'ad-btn small',
        type: 'button',
        text: 'Studio',
        title: 'Open Documentation Studio: history, publishing, content, health, SEO, insights, collaboration, automation and portability',
        'data-testid': 'project-studio',
        onclick: () => {
          void openStudioModule('overview');
        },
      }),
      h('button', {
        class: 'ad-btn ghost small',
        type: 'button',
        text: 'Refresh',
        'data-testid': 'project-refresh',
        onclick: () => {
          void loadPages();
        },
      }),
      h('button', {
        class: 'ad-btn ghost small',
        type: 'button',
        text: 'Edit project',
        'data-testid': 'project-edit',
        onclick: () => openProjectDialog(project),
      })
    )
  );
  const staticNote = h(
    'section',
    { class: 'ad-home-card', 'data-testid': 'project-publishing' },
    h('h2', { class: 'ad-dash-card-title', text: 'Static site publishing' }),
    h('p', {
      class: 'ad-dash-card-note',
      text:
        'Creating, moving, duplicating or deleting pages commits straight to GitHub. This documentation site is a static Astro + Starlight build published with GitHub Pages: created, moved or deleted pages appear on the live site only after the next Pages rebuild finishes.',
    }),
    h('p', {
      class: 'ad-dash-card-note',
      text: 'Open Documentation Studio → Publishing to read real workflow runs, deployments and Pages builds (requires Actions/Pages read permissions on the token), queue scheduled updates, and review preview artifacts. A commit alone never claims the live site has updated.',
    })
  );
  const explorerHelp = h(
    'section',
    { class: 'ad-home-card', 'data-testid': 'project-explorer-help' },
    h('h2', { class: 'ad-dash-card-title', text: 'Page explorer' }),
    h('p', {
      class: 'ad-dash-card-note',
      text: 'Search and sort pages in the left rail. Tick checkboxes to select several pages, then move, duplicate or delete them together in one commit.',
    }),
    h('p', {
      class: 'ad-dash-card-note',
      text: 'Keyboard: ↑/↓ move between pages, Home/End jump to the ends, Enter opens the focused page, Space toggles its selection and Shift+↑/↓ extends the selection.',
    }),
    h('p', {
      class: 'ad-dash-card-note',
      text: 'Renaming or moving a page can rewrite internal links to it; the console asks before changing any link and leaves links untouched if you decline. Destination paths are validated against a fresh GitHub listing.',
    })
  );
  workspace.replaceChildren(
    h('div', { class: 'ad-home' }, header, h('div', { class: 'ad-home-grid' }, staticNote, explorerHelp))
  );
}

/* ------------------------------------------------------------- assets */

function assetScopeSlug(): string | null {
  return state.assetScope === 'project' && state.project ? state.project.slug : null;
}

function assetThumbUrl(asset: AssetEntry): string {
  return rawUrlForRepoPath(asset.path) + '?v=' + encodeURIComponent(asset.sha.slice(0, 12));
}

async function loadAssets(): Promise<void> {
  const client = clientOrNull();
  if (!client) return;
  const sequence = ++state.assetsSeq;
  state.projectView = 'assets';
  state.assetsLoading = true;
  state.assetsError = '';
  state.assets = null;
  renderRail();
  renderAssetsWorkspace();
  setStatus('idle', 'Loading images from GitHub…');
  try {
    const inventory = await collectAssetInventory(client, opsConfig(), assetScopeSlug());
    if (sequence !== state.assetsSeq) return;
    state.assets = inventory;
    state.assetsLoading = false;
    renderAssetsWorkspace();
    setStatus(
      'ok',
      plural(inventory.assets.length, 'image') + ' in ' + plural(inventory.directories.length, 'folder')
    );
  } catch (err) {
    if (sequence !== state.assetsSeq) return;
    // A failed listing is an error state, never an empty library.
    state.assets = null;
    state.assetsLoading = false;
    state.assetsError = formatError(err);
    renderAssetsWorkspace();
    setStatus('err', 'Images did not load: ' + state.assetsError);
    toast('err', 'Asset library did not load', state.assetsError);
  }
}

async function openAssetsManager(): Promise<void> {
  if (!(await guardDirty())) return;
  destroyRuntime();
  closeMetadataPanel();
  state.page = null;
  state.pending.clear();
  state.imageDirCache.clear();
  state.projectView = 'assets';
  state.assetScope = state.project ? 'project' : 'site';
  state.assetUploadDir = '';
  state.assets = null;
  state.assetsError = '';
  state.rail = 'pages';
  setRailOpen(false);
  renderRail();
  await loadAssets();
}

async function openProjectWorkspace(): Promise<void> {
  if (!(await guardDirty())) return;
  destroyRuntime();
  closeMetadataPanel();
  state.page = null;
  state.pending.clear();
  state.projectView = 'pages';
  state.assets = null;
  state.assetsError = '';
  state.assetsLoading = false;
  state.assetsSeq += 1;
  state.rail = 'pages';
  setRailOpen(false);
  renderRail();
  if (state.project) {
    if (!state.pages.length) {
      await loadPages();
    } else {
      pruneSelection();
      renderProjectWorkspace();
      setStatus('ok', plural(state.pages.length, 'page') + ' in ' + state.project.slug);
    }
  } else {
    renderWorkspaceEmpty('Site home', 'Choose a page in the rail to start editing.', []);
  }
}

function assetDirectoryOptions(inventory: AssetInventory | null, scopeSlug: string | null): string[] {
  const dirs = new Set<string>();
  dirs.add(sharedAssetDirectory(state.config.contentRoot, scopeSlug));
  const scopePrefix = scopeSlug
    ? projectDirectory(state.config.contentRoot, scopeSlug) + '/'
    : state.config.contentRoot.replace(/\/$/, '') + '/';
  if (inventory) {
    for (const dir of inventory.directories) if (dir.startsWith(scopePrefix)) dirs.add(dir);
    for (const page of inventory.pages) {
      if (page.path.startsWith(scopePrefix)) dirs.add(assetDirectoryForPage(page.path));
    }
  } else if (scopeSlug) {
    for (const page of state.pages) if (page.path.startsWith(scopePrefix)) dirs.add(assetDirectoryForPage(page.path));
  }
  return [...dirs].sort((a, b) => a.localeCompare(b));
}

async function uploadAssetsFromManager(
  scopeSlug: string | null,
  directory: string,
  fileInput: HTMLInputElement,
  uploadButton: HTMLButtonElement,
  selectionLabel: HTMLElement,
  errorBox: OpErrorBox
): Promise<void> {
  errorBox.clear();
  const files = Array.from(fileInput.files ?? []);
  if (!files.length) {
    errorBox.show(new GitHubError('validation', 0, 'Choose one or more images to upload.'));
    return;
  }
  for (const file of files) {
    const problem = validateImageFile(file);
    if (problem) {
      errorBox.show(new GitHubError('validation', 0, (file.name ? file.name + ': ' : '') + problem));
      return;
    }
  }
  const originalLabel = uploadButton.textContent ?? 'Upload images';
  uploadButton.disabled = true;
  uploadButton.textContent = 'Uploading…';
  try {
    const payloads: Array<{ name: string; type: string; size: number; base64: string }> = [];
    for (const file of files) {
      payloads.push({
        name: file.name || 'image',
        type: (file.type || '').toLowerCase(),
        size: file.size,
        base64: await readFileBase64(file),
      });
    }
    const result = await uploadAssets(requireClient(), opsConfig(), {
      slug: scopeSlug,
      files: payloads,
      directory,
    });
    state.imageDirCache.clear();
    const names = result.uploaded.map((path) => pageDisplayPath(path, state.config.contentRoot));
    toast(
      'ok',
      'Images uploaded',
      names.join(', ') +
        ' committed in one commit: ' +
        result.commitSha.slice(0, 7) +
        '. Visible on the live site only after the next Pages rebuild.',
      result.commitUrl
    );
    setStatus('ok', 'Uploaded ' + names.join(', ') + ' to GitHub.', result.commitUrl);
    fileInput.value = '';
    selectionLabel.textContent = 'No files chosen yet.';
    await loadAssets();
  } catch (err) {
    uploadButton.disabled = false;
    uploadButton.textContent = originalLabel;
    errorBox.show(err, () => {
      void loadAssets();
    });
  }
}

function openReplaceAssetDialog(asset: AssetEntry): void {
  const ext = assetExtension(asset.path);
  const expectedMime = mimeForAssetExtension(ext);
  const display = pageDisplayPath(asset.path, state.config.contentRoot);
  const input = h('input', {
    class: 'ad-input',
    type: 'file',
    accept: expectedMime || 'image/*',
    'data-testid': 'asset-replace-input',
    'aria-label': 'Replacement image',
  });
  const errorBox = createOpErrorBox('asset-replace-error');
  const preview = h('img', {
    class: 'ad-replace-preview',
    src: assetThumbUrl(asset),
    alt: '',
  });
  const body = h(
    'div',
    { class: 'ad-op' },
    h('p', {
      class: 'ad-hint',
      text:
        'Replacing keeps the same repository path (' +
        display +
        '), so existing page references keep working. Choose a ' +
        (ext ? '.' + ext + ' (' + (expectedMime || 'image') + ')' : 'supported') +
        ' image; the format must match the existing file extension.',
    }),
    preview,
    h('label', { class: 'ad-field' }, h('span', { text: 'Replacement file' }), input),
    errorBox.node
  );
  const cancel = h('button', {
    class: 'ad-btn ghost',
    type: 'button',
    text: 'Cancel',
    'data-testid': 'dialog-cancel',
    onclick: () => handle.close(),
  });
  const apply = h('button', {
    class: 'ad-btn primary',
    type: 'button',
    text: 'Replace image',
    'data-testid': 'asset-replace-submit',
  });
  const footer = h('div', { class: 'ad-row' });
  footer.style.width = '100%';
  footer.append(h('span', { class: 'ad-spacer' }), cancel, apply);
  const handle = openDialog({
    title: 'Replace image',
    subtitle: asset.name,
    body,
    footer,
    testId: 'asset-replace-dialog',
    dialogClass: 'ad-op-dialog',
  });
  apply.addEventListener('click', () => {
    void (async () => {
      errorBox.clear();
      const file = (input.files ?? [])[0];
      if (!file) {
        errorBox.show(new GitHubError('validation', 0, 'Choose an image file to replace it with.'));
        return;
      }
      const problem = validateImageFile(file);
      if (problem) {
        errorBox.show(new GitHubError('validation', 0, problem));
        return;
      }
      const mime = (file.type || '').toLowerCase();
      if (!expectedMime || mime !== expectedMime) {
        errorBox.show(
          new GitHubError(
            'validation',
            0,
            'Choose a ' + (ext || 'supported') + ' image to replace ' + asset.name + '.'
          )
        );
        return;
      }
      handle.setBusy(true);
      apply.textContent = 'Replacing…';
      try {
        const base64 = await readFileBase64(file);
        const result = await replaceAsset(requireClient(), opsConfig(), {
          path: asset.path,
          name: file.name || asset.name,
          type: file.type,
          size: file.size,
          base64,
        });
        handle.close();
        state.imageDirCache.clear();
        state.imageCache.clear();
        toast(
          'ok',
          'Image replaced',
          display + ' updated in one commit: ' + result.commitSha.slice(0, 7) + '. Visible on the live site after the next Pages rebuild.',
          result.commitUrl
        );
        setStatus('ok', 'Replaced ' + display + ' on GitHub.', result.commitUrl);
        await loadAssets();
      } catch (err) {
        handle.setBusy(false);
        apply.textContent = 'Replace image';
        errorBox.show(err, () => {
          handle.close();
          void loadAssets();
        });
      }
    })();
  });
}

function confirmDeleteAsset(asset: AssetEntry, errorNode: HTMLElement): void {
  const display = pageDisplayPath(asset.path, state.config.contentRoot);
  void (async () => {
    const ok = await confirmDialog({
      title: 'Delete image',
      message: 'Delete “' + display + '” from GitHub?',
      detail:
        'Every page is checked first: if any page still references this image, deletion is blocked and nothing is written. Otherwise the file is removed in one commit and disappears from the live site only after the next GitHub Pages rebuild finishes.',
      confirmLabel: 'Delete image',
      danger: true,
    });
    if (!ok) return;
    paintOpError(errorNode, null);
    setBusy(true);
    setStatus('idle', 'Deleting ' + display + '…');
    try {
      const result = await deleteAsset(requireClient(), opsConfig(), asset.path);
      state.imageDirCache.clear();
      setStatus(
        'ok',
        'Deleted ' + display + '. The site updates only after the next GitHub Pages rebuild finishes.',
        result.commitUrl
      );
      toast('ok', 'Image deleted', display + ' removed in one commit: ' + result.commitSha.slice(0, 7) + '.', result.commitUrl);
      await loadAssets();
    } catch (err) {
      const message = formatError(err);
      setStatus('err', 'Image was not deleted: ' + message);
      toast('err', 'Image was not deleted', message);
      const reload = (): void => {
        void loadAssets();
      };
      if (errorNode.isConnected) paintOpError(errorNode, err, reload);
      else showOperationError('Image was not deleted', err, reload);
    } finally {
      setBusy(false);
    }
  })();
}

function renderAssetCard(asset: AssetEntry, inventory: AssetInventory, scopeSlug: string | null): HTMLElement {
  const refs = inventory.references.get(asset.path) ?? [];
  const uncertain = inventory.uncertainReferences.get(asset.path) ?? [];
  const defaultPage = scopeSlug
    ? projectDirectory(state.config.contentRoot, scopeSlug) + '/index.mdx'
    : state.config.contentRoot.replace(/\/$/, '') + '/index.mdx';
  const snippetPage = refs[0] ?? state.page?.path ?? defaultPage;
  const src = assetSrcForPage(snippetPage, asset.path);
  const snippetLabel = state.page
    ? 'Markdown from the open page'
    : 'Markdown from ' + pageDisplayPath(snippetPage, state.config.contentRoot);
  const alt = asset.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || 'image';
  const errorNode = h('div', {
    class: 'ad-op-error',
    'data-testid': 'asset-card-error',
    role: 'alert',
    hidden: true,
  });
  const replace = h('button', {
    class: 'ad-btn small',
    type: 'button',
    text: 'Replace',
    'data-testid': 'asset-replace',
    'data-path': asset.path,
    onclick: () => openReplaceAssetDialog(asset),
  });
  const remove = h('button', {
    class: 'ad-btn small danger',
    type: 'button',
    text: 'Delete',
    'data-testid': 'asset-delete',
    'data-path': asset.path,
  });
  remove.addEventListener('click', () => confirmDeleteAsset(asset, errorNode));
  return h(
    'article',
    { class: 'ad-asset-card', 'data-testid': 'asset-card', 'data-path': asset.path },
    h('div', { class: 'ad-asset-preview' }, h('img', { src: assetThumbUrl(asset), alt: '', loading: 'lazy' })),
    h(
      'div',
      { class: 'ad-asset-info' },
      h('strong', { class: 'ad-asset-name', text: asset.name }),
      h('span', { class: 'ad-asset-path', text: pageDisplayPath(asset.path, state.config.contentRoot) }),
      h('span', {
        class: 'ad-asset-meta',
        text:
          (typeof asset.size === 'number' ? formatBytes(asset.size) + ' · ' : '') + 'sha ' + asset.sha.slice(0, 7),
      })
    ),
    h(
      'div',
      { class: 'ad-asset-usage' },
      h('span', {
        class: 'ad-pill' + (refs.length ? ' is-warning' : uncertain.length ? ' is-uncertain' : ''),
        'data-testid': 'asset-usage',
        text: refs.length
          ? 'Used by ' + plural(refs.length, 'page')
          : uncertain.length
            ? 'Uncertain usage'
            : 'Unused',
      }),
      refs.length
        ? h('ul', { class: 'ad-asset-refs' }, ...refs.map((ref) => h('li', { text: pageDisplayPath(ref, state.config.contentRoot) })))
        : uncertain.length
          ? h(
              'div',
              { class: 'ad-asset-uncertain', 'data-testid': 'asset-uncertain-refs' },
              h('span', {
                class: 'ad-dash-card-note',
                text: 'No confirmed reference, but usage could not be ruled out (deletion is blocked):',
              }),
              h(
                'ul',
                { class: 'ad-asset-refs' },
                ...uncertain.map((entry) =>
                  h('li', { text: pageDisplayPath(entry.pagePath, state.config.contentRoot) + ' — ' + entry.reason })
                )
              )
            )
          : h('span', { class: 'ad-dash-card-note', text: 'No page references this image.' })
    ),
    h(
      'div',
      { class: 'ad-asset-reuse' },
      h('span', { class: 'ad-asset-meta', text: snippetLabel }),
      h('code', {
        class: 'ad-asset-src',
        'data-testid': 'asset-src',
        title: snippetPage,
        text: '![' + alt + '](' + src + ')',
      })
    ),
    errorNode,
    h('div', { class: 'ad-asset-actions' }, replace, remove)
  );
}

function renderAssetsWorkspace(): void {
  const workspace = maybe('workspace');
  if (!workspace || state.projectView !== 'assets') return;
  destroyStudio();
  const config = state.config;
  const scopeSlug = assetScopeSlug();
  const scopeName = scopeSlug ? state.project?.name ?? scopeSlug : 'All site images';
  const scopeHint = scopeSlug
    ? 'images in ' + scopeSlug + '/ — the project-shared ' + scopeSlug + '/images/ folder and any section images/ folders'
    : 'images in every images/ folder under ' + config.contentRoot.replace(/\/$/, '') + '/';

  const scopeToggle = state.project
    ? h(
        'div',
        { class: 'ad-segment', role: 'group', 'aria-label': 'Image scope' },
        h('button', {
          class: 'ad-seg' + (state.assetScope === 'project' ? ' is-active' : ''),
          type: 'button',
          text: 'This project',
          'data-testid': 'asset-scope-project',
          'aria-pressed': state.assetScope === 'project' ? 'true' : 'false',
          onclick: () => {
            if (state.assetScope === 'project') return;
            state.assetScope = 'project';
            state.assetUploadDir = '';
            void loadAssets();
          },
        }),
        h('button', {
          class: 'ad-seg' + (state.assetScope === 'site' ? ' is-active' : ''),
          type: 'button',
          text: 'All site images',
          'data-testid': 'asset-scope-site',
          'aria-pressed': state.assetScope === 'site' ? 'true' : 'false',
          onclick: () => {
            if (state.assetScope === 'site') return;
            state.assetScope = 'site';
            state.assetUploadDir = '';
            void loadAssets();
          },
        })
      )
    : null;
  const header = h(
    'header',
    { class: 'ad-assets-head' },
    h(
      'div',
      {},
      h('p', { class: 'ad-dash-eyebrow', text: 'Assets' }),
      h('h1', { class: 'ad-dash-title', text: 'Image library' }),
      h('p', {
        class: 'ad-dash-sub',
        'data-testid': 'assets-scope',
        text: scopeName + ' · ' + scopeHint,
      })
    ),
    h(
      'div',
      { class: 'ad-dash-actions' },
      scopeToggle,
      h('button', {
        class: 'ad-btn small',
        type: 'button',
        text: 'Refresh',
        'data-testid': 'assets-refresh',
        onclick: () => {
          void loadAssets();
        },
      })
    )
  );

  const directories = assetDirectoryOptions(state.assets, scopeSlug);
  const defaultDir = sharedAssetDirectory(config.contentRoot, scopeSlug);
  const selectedDir = directories.includes(state.assetUploadDir) ? state.assetUploadDir : defaultDir;
  const dirSelect = h(
    'select',
    {
      class: 'ad-select',
      'data-testid': 'asset-upload-dir',
      'aria-label': 'Upload folder',
      onchange: (event: Event) => {
        state.assetUploadDir = (event.target as HTMLSelectElement).value;
      },
    },
    ...directories.map((dir) =>
      h('option', {
        value: dir,
        text: pageDisplayPath(dir, config.contentRoot) + '/',
        selected: dir === selectedDir,
      })
    )
  );
  const fileInput = h('input', {
    class: 'ad-file-input',
    type: 'file',
    accept: 'image/png,image/jpeg,image/webp,image/gif,image/avif',
    multiple: true,
    'data-testid': 'asset-upload-input',
    'aria-label': 'Choose images to upload',
  });
  const selectionLabel = h('span', {
    class: 'ad-hint',
    'data-testid': 'asset-upload-selection',
    text: 'No files chosen yet.',
  });
  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files ?? []);
    selectionLabel.textContent = files.length
      ? plural(files.length, 'file') + ' selected: ' + files.map((file) => file.name).join(', ')
      : 'No files chosen yet.';
  });
  const uploadButton = h('button', {
    class: 'ad-btn primary small',
    type: 'button',
    text: 'Upload images',
    'data-testid': 'asset-upload-submit',
  });
  const errorBox = createOpErrorBox('asset-op-error');
  uploadButton.addEventListener('click', () => {
    void uploadAssetsFromManager(scopeSlug, dirSelect.value, fileInput, uploadButton, selectionLabel, errorBox);
  });
  const controls = h(
    'section',
    { class: 'ad-asset-controls', 'aria-label': 'Upload images' },
    h('h2', { class: 'ad-dash-card-title', text: 'Upload images' }),
    h('div', { class: 'ad-asset-upload-row' }, dirSelect, fileInput, uploadButton),
    selectionLabel,
    h('p', {
      class: 'ad-hint',
      text:
        'Images live in the repository next to the pages that use them. Project-wide assets go in ' +
        (scopeSlug ? scopeSlug + '/images/' : 'each project’s images/ folder') +
        ' (the asset manager’s default); section assets can use a section’s images/ folder beside its pages. Markdown references them with relative paths such as ../images/shot.png, so one repository file works in the editor, the preview and the built site. Existing names are never overwritten: a clash becomes name-2.ext, name-3.ext, and so on.',
    }),
    errorBox.node
  );

  let main: HTMLElement;
  if (state.assetsLoading) {
    main = h(
      'div',
      {
        class: 'ad-asset-grid',
        'data-testid': 'assets-loading',
        role: 'status',
        'aria-live': 'polite',
        'aria-label': 'Loading images…',
      },
      h('span', { class: 'ad-sr-only', text: 'Loading images…' }),
      ...skeletonAssetCards(6)
    );
  } else if (state.assetsError) {
    main = h(
      'div',
      { class: 'ad-assets-state is-error', 'data-testid': 'assets-error', role: 'alert' },
      h('p', { class: 'ad-empty-title', text: 'The image library could not load' }),
      h('p', { class: 'ad-empty-text', 'data-testid': 'assets-error-text', text: state.assetsError }),
      h('p', { class: 'ad-empty-text', text: 'A failed folder listing is reported as an error, never shown as an empty library.' }),
      h('button', {
        class: 'ad-btn primary small',
        type: 'button',
        text: 'Try again',
        'data-testid': 'assets-retry',
        onclick: () => {
          void loadAssets();
        },
      })
    );
  } else if (state.assets) {
    const inventory = state.assets;
    if (!inventory.assets.length) {
      main = h(
        'div',
        { class: 'ad-assets-state', 'data-testid': 'assets-empty' },
        h('p', { class: 'ad-empty-title', text: 'No images in this scope yet' }),
        h('p', { class: 'ad-empty-text', text: 'The folder listing succeeded and returned no image files. Upload an image above or pick another folder.' })
      );
    } else {
      main = h(
        'div',
        { class: 'ad-asset-inventory' },
        h('p', {
          class: 'ad-dash-card-note',
          'data-testid': 'assets-count',
          text:
            plural(inventory.assets.length, 'image') +
            ' in ' +
            plural(inventory.directories.length, 'folder') +
            ' · ' +
            inventory.directories.map((dir) => pageDisplayPath(dir, config.contentRoot)).join(', '),
        }),
        h(
          'div',
          { class: 'ad-asset-grid', 'data-testid': 'asset-grid' },
          ...inventory.assets.map((asset) => renderAssetCard(asset, inventory, scopeSlug))
        )
      );
    }
  } else {
    main = h(
      'div',
      { class: 'ad-assets-state', 'data-testid': 'assets-idle' },
      h('p', { class: 'ad-empty-text', text: 'Refresh to load the image library.' })
    );
  }

  workspace.replaceChildren(
    h(
      'div',
      { class: 'ad-assets', 'data-testid': 'assets-view' },
      header,
      controls,
      main,
      h('p', {
        class: 'ad-hint',
        text: 'Uploads, replacements and deletions are committed straight away. New or changed images appear on the live site only after the next GitHub Pages rebuild finishes.',
      })
    )
  );
}

/* --------------------------------------------------------------- projects */

function byProjectOrder(a: ProjectMeta, b: ProjectMeta): number {
  return a.order - b.order || a.name.localeCompare(b.name);
}

function byPath(a: PageEntry, b: PageEntry): number {
  return a.path.localeCompare(b.path);
}

function projectEntries(): ProjectMeta[] {
  return state.projects.map((project) => ({
    slug: project.slug,
    name: project.name,
    description: project.description,
    accent: project.accent,
    accentLight: project.accentLight,
    order: project.order,
  }));
}

function projectFileContent(entries: ProjectMeta[]): string {
  return JSON.stringify(entries, null, 2) + '\n';
}

async function loadProjects(): Promise<void> {
  const client = clientOrNull();
  if (!client) return;
  state.projectsLoading = true;
  if (state.rail === 'projects') renderProjectList();
  setBusy(true);
  setStatus('idle', 'Loading projects…');
  try {
    const file = await client.readText(state.config.projectsFile);
    state.projectsSha = file ? file.sha : null;
    let declared: unknown[] = [];
    if (file) {
      try {
        const parsed: unknown = JSON.parse(file.text || '[]');
        if (Array.isArray(parsed)) declared = parsed;
      } catch {
        declared = [];
        setStatus('warn', state.config.projectsFile + ' is not valid JSON; showing folders instead.');
      }
    }
    if (!state.presets.length) {
      try {
        const presetFile = await client.readText(state.config.presetsFile);
        if (presetFile) {
          const parsed: unknown = JSON.parse(presetFile.text || '[]');
          if (Array.isArray(parsed)) {
            state.presets = parsed.filter((preset): preset is Preset => {
              if (!preset || typeof preset !== 'object') return false;
              const item = preset as Partial<Preset>;
              return (
                typeof item.id === 'string' &&
                typeof item.name === 'string' &&
                !!hexColor(item.dark) &&
                !!hexColor(item.light)
              );
            });
          }
        }
      } catch {
        state.presets = [];
      }
    }
    const tree = await listPagesUnder(client, state.config.contentRoot, 2);
    const counts = new Map<string, number>();
    for (const entry of tree) {
      const rel = entry.path.slice(state.config.contentRoot.length + 1);
      const segments = rel.split('/');
      if (segments.length < 2) continue;
      counts.set(segments[0], (counts.get(segments[0]) ?? 0) + 1);
    }
    const bySlug = new Map<string, Partial<ProjectMeta>>();
    for (const entry of declared) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Partial<ProjectMeta>;
      if (typeof item.slug !== 'string') continue;
      bySlug.set(item.slug, item);
    }
    const slugs = [...new Set([...counts.keys(), ...bySlug.keys()])];
    state.projects = slugs
      .map((slug) => {
        const entry = bySlug.get(slug) ?? {};
        return {
          slug,
          name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : prettify(slug),
          description: typeof entry.description === 'string' ? entry.description : '',
          accent: hexColor(entry.accent) || FALLBACK_ACCENT,
          accentLight: hexColor(entry.accentLight) || FALLBACK_ACCENT_LIGHT,
          order: typeof entry.order === 'number' && Number.isFinite(entry.order) ? entry.order : 99,
          pages: counts.get(slug) ?? 0,
        };
      })
      .sort(byProjectOrder);
    state.projectsLoading = false;
    renderRail();
    const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    setStatus('ok', plural(state.projects.length, 'project') + ' · ' + plural(total, 'page'));
  } catch (err) {
    state.projectsLoading = false;
    if (state.rail === 'projects') renderProjectList();
    setStatus('err', 'Could not load projects: ' + formatError(err));
    toast('err', 'Projects did not load', formatError(err));
  } finally {
    state.projectsLoading = false;
    setBusy(false);
  }
}

async function goProjects(): Promise<void> {
  if (!(await guardDirty())) return;
  openSequence += 1;
  destroyRuntime();
  closeMetadataPanel();
  state.project = null;
  state.site = false;
  state.rail = 'projects';
  state.page = null;
  state.pages = [];
  state.pagesLoading = false;
  state.projectsLoading = false;
  state.filter = '';
  resetProjectViewState();
  setRailOpen(false);
  renderRail();
  renderWorkspaceEmpty('Projects', 'Choose a project in the rail, or create a new one.', [
    h('button', { class: 'ad-btn small', type: 'button', text: 'New project', onclick: () => openProjectDialog(null) }),
  ]);
}

async function openProject(slug: string, seed?: PageEntry[]): Promise<void> {
  if (!(await guardDirty())) return;
  openSequence += 1;
  const project = state.projects.find((item) => item.slug === slug);
  if (!project) {
    setStatus('err', 'That project is no longer in the list. Reload the projects.');
    return;
  }
  destroyRuntime();
  closeMetadataPanel();
  state.pending.clear();
  state.imageCache.clear();
  state.imageDirCache.clear();
  state.project = project;
  state.site = false;
  state.rail = 'pages';
  state.page = null;
  state.filter = '';
  state.projectsLoading = false;
  resetProjectViewState();
  state.assetUploadDir = '';
  setRailOpen(false);
  if (seed) {
    state.pages = seed.slice();
    project.pages = seed.length;
  } else {
    state.pages = [];
  }
  state.pagesLoading = !seed;
  renderRail();
  if (seed) renderWorkspaceLoading('Opening the new page…', 'editor');
  else renderWorkspaceLoading('Loading project pages…', 'home');
  if (!seed) await loadPages();
}

async function openSiteHome(): Promise<void> {
  if (!(await guardDirty())) return;
  openSequence += 1;
  destroyRuntime();
  closeMetadataPanel();
  state.pending.clear();
  state.imageCache.clear();
  state.imageDirCache.clear();
  state.project = null;
  state.site = true;
  state.rail = 'pages';
  state.page = null;
  state.pages = [];
  state.filter = '';
  resetProjectViewState();
  state.assetScope = 'site';
  state.assetUploadDir = '';
  state.pagesLoading = true;
  setRailOpen(false);
  renderRail();
  renderWorkspaceLoading('Loading the site pages…', 'editor');
  await loadPages();
  const index = state.pages.find((entry) => entry.path === state.config.contentRoot + '/index.mdx') ?? state.pages[0];
  if (index) {
    await openPage(index.path);
  } else {
    renderWorkspaceEmpty('Site home', 'No markdown pages exist directly in ' + state.config.contentRoot + '.', []);
  }
}

async function loadPages(): Promise<void> {
  const client = clientOrNull();
  if (!client) {
    state.pagesLoading = false;
    if (state.rail === 'pages') renderPageList();
    return;
  }
  const sequence = openSequence;
  state.pagesLoading = true;
  if (state.rail === 'pages') renderPageList();
  setBusy(true);
  setStatus('idle', 'Loading pages…');
  try {
    const requestedProject = state.project;
    const loaded = requestedProject
      ? [
          (
            await listPagesUnder(
              client,
              projectDirectory(state.config.contentRoot, requestedProject.slug),
              3
            )
          ).sort(byPath),
        ]
      : [
          (await client.listDir(state.config.contentRoot))
            .filter((entry) => entry.type === 'file' && /\.mdx?$/i.test(entry.name))
            .map((entry) => ({ path: entry.path, name: entry.name, sha: entry.sha }))
            .sort(byPath),
        ];
    if (sequence !== openSequence) return;
    const pages = loaded[0];
    state.pages = pages;
    invalidateRepositoryCaches();
    pruneSelection();
    if (requestedProject) requestedProject.pages = pages.length;
    state.pagesLoading = false;
    renderRail();
    if (state.runtime) state.runtime.setInternalLinks(buildInternalLinks());
    setStatus(
      'ok',
      plural(state.pages.length, 'page') + (state.project ? ' in ' + state.project.slug : ' on the site home')
    );
    if (!state.page && state.projectView !== 'studio') {
      if (state.project && state.projectView === 'assets') renderAssetsWorkspace();
      else if (state.project) renderProjectWorkspace();
      else renderWorkspaceEmpty('Site home', 'Choose a page in the rail, or create one.', []);
    }
  } catch (err) {
    if (sequence !== openSequence) return;
    state.pagesLoading = false;
    if (state.rail === 'pages') renderPageList();
    setStatus('err', 'Could not list pages: ' + formatError(err));
    toast('err', 'Pages did not load', formatError(err));
  } finally {
    if (sequence === openSequence) {
      state.pagesLoading = false;
      setBusy(false);
    }
  }
}

function openProjectDialog(project: ProjectMeta | null): void {
  const isNew = project === null;
  const nameInput = h('input', {
    class: 'ad-input',
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'Voxel World',
    value: project?.name ?? '',
    'data-testid': 'project-name',
  });
  const slugInput = h('input', {
    class: 'ad-input',
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'voxelworld',
    value: project?.slug ?? '',
    disabled: !isNew,
    'data-testid': 'project-slug',
  });
  const descriptionInput = h('textarea', {
    class: 'ad-textarea',
    rows: 3,
    placeholder: 'One sentence about the project.',
    value: project?.description ?? '',
  });
  const orderInput = h('input', {
    class: 'ad-input',
    type: 'number',
    min: 0,
    step: 1,
    value: project ? String(project.order) : String(state.projects.length + 1),
  });
  const darkInput = h('input', {
    class: 'ad-input',
    type: 'text',
    spellcheck: 'false',
    value: project?.accent ?? FALLBACK_ACCENT,
    'aria-label': 'Dark accent hex colour',
  });
  const lightInput = h('input', {
    class: 'ad-input',
    type: 'text',
    spellcheck: 'false',
    value: project?.accentLight ?? FALLBACK_ACCENT_LIGHT,
    'aria-label': 'Light accent hex colour',
  });
  const swatches = h('div', { class: 'ad-swatches' });
  for (const preset of state.presets) {
    const dark = hexColor(preset.dark);
    const light = hexColor(preset.light);
    const pressed = dark === darkInput.value && light === lightInput.value;
    const swatch = h(
      'button',
      {
        class: 'ad-swatch',
        type: 'button',
        'aria-pressed': pressed ? 'true' : 'false',
        title: preset.name,
      },
      h('span', { class: 'ad-swatch-dot', style: 'background:' + dark }),
      h('span', { class: 'ad-swatch-dot', style: 'background:' + light }),
      h('em', { text: preset.name })
    );
    swatch.addEventListener('click', () => {
      darkInput.value = dark;
      lightInput.value = light;
      swatches.querySelectorAll<HTMLButtonElement>('.ad-swatch').forEach((node) => {
        node.setAttribute('aria-pressed', node === swatch ? 'true' : 'false');
      });
    });
    swatches.append(swatch);
  }

  const error = h('p', { class: 'ad-error', role: 'alert' });
  const opError = createOpErrorBox('project-error');
  const body = h(
    'div',
    {},
    h(
      'div',
      { class: 'ad-fields' },
      h('label', { class: 'ad-field full' }, h('span', { text: 'Name' }), nameInput),
      h('label', { class: 'ad-field' }, h('span', { text: 'Slug' }), slugInput),
      h('label', { class: 'ad-field' }, h('span', { text: 'Order' }), orderInput)
    ),
    h('label', { class: 'ad-field full' }, h('span', { text: 'Description' }), descriptionInput),
    h('div', { class: 'ad-field full' }, h('span', { text: 'Accent preset' }), swatches),
    h(
      'div',
      { class: 'ad-fields' },
      h('label', { class: 'ad-field' }, h('span', { text: 'Dark accent' }), darkInput),
      h('label', { class: 'ad-field' }, h('span', { text: 'Light accent' }), lightInput)
    ),
    h('p', {
      class: 'ad-hint',
      text: isNew
        ? 'Creating a project writes ' + state.config.projectsFile + ' and a seeded {slug}/index.mdx in one commit.'
        : 'Project metadata is committed to ' + state.config.projectsFile + '. Page files stay untouched.',
    }),
    error,
    opError.node
  );
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '0.8rem';

  const cancel = h('button', {
    class: 'ad-btn ghost',
    type: 'button',
    text: 'Cancel',
    onclick: () => handle.close(),
  });
  const submit = h('button', {
    class: 'ad-btn primary',
    type: 'button',
    text: isNew ? 'Create project' : 'Save project',
    'data-testid': 'project-submit',
  });
  const remove = isNew
    ? null
    : h('button', {
        class: 'ad-btn danger',
        type: 'button',
        text: 'Delete project',
        'data-testid': 'project-delete',
      });
  const footer = h('div', { class: 'ad-row' });
  footer.style.width = '100%';
  footer.append(...(remove ? [remove] : []), h('span', { class: 'ad-spacer' }), cancel, submit);

  const handle = openDialog({
    title: isNew ? 'New project' : 'Edit project',
    subtitle: isNew ? 'A section of the documentation.' : project.slug,
    body,
    footer,
    dialogClass: 'ad-project-dialog',
  });

  const showError = (message: string): void => {
    opError.clear();
    error.textContent = message;
  };

  submit.addEventListener('click', () => {
    void (async () => {
      error.textContent = '';
      opError.clear();
      const name = nameInput.value.trim();
      const rawSlug = (isNew ? slugInput.value.trim().toLowerCase() : project.slug).trim();
      const description = descriptionInput.value.trim();
      const orderRaw = orderInput.value.trim();
      const order = orderRaw === '' ? state.projects.length + 1 : Number(orderRaw);
      const accent = hexColor(darkInput.value);
      const accentLight = hexColor(lightInput.value);
      if (!name) return showError('A project needs a name.');
      const slugCheck = validateProjectSlug(rawSlug);
      if (!slugCheck.ok) return showError(slugCheck.error);
      const slug = slugCheck.rel;
      if (isNew && state.projects.some((item) => item.slug === slug)) {
        return showError('A project with that slug already exists.');
      }
      if (!accent || !accentLight) return showError('Accents must be plain six-digit hex values, like #a8c0e8.');
      if (!Number.isInteger(order) || order < 0 || order > 9999) {
        return showError('Order must be a whole number between 0 and 9999.');
      }
      const entry: ProjectMeta = { slug, name, description, accent, accentLight, order };
      setDialogBusy(handle, true);
      submit.textContent = isNew ? 'Creating…' : 'Saving…';
      try {
        if (isNew) await createProject(entry);
        else await updateProject(entry);
        handle.close();
      } catch (err) {
        setDialogBusy(handle, false);
        submit.textContent = isNew ? 'Create project' : 'Save project';
        opError.show(err, () => {
          handle.close();
          void loadProjects();
        });
      }
    })();
  });

  if (remove && project) {
    remove.addEventListener('click', () => {
      void runDeleteProject(project, handle, remove, opError);
    });
  }
}

function setDialogBusy(handle: DialogHandle, busy: boolean): void {
  handle.setBusy(busy);
}

async function createProject(entry: ProjectMeta): Promise<void> {
  const client = requireClient();
  const indexRel = entry.slug + '/index.mdx';
  const indexPath = state.config.contentRoot + '/' + indexRel;
  const frontmatter = createFrontmatter({
    title: entry.name,
    description: entry.description,
    sidebarLabel: 'Overview',
    sidebarOrder: 1,
  });
  const pageText = joinPage(frontmatter, '', { eol: 'lf', bom: false });
  const payload = projectFileContent([...projectEntries(), entry]);
  const result = await client.commitFiles({
    message: 'docs: add project ' + entry.slug,
    files: [
      { path: state.config.projectsFile, content: payload },
      { path: indexPath, content: pageText },
    ],
    expectedShas: { [state.config.projectsFile]: state.projectsSha, [indexPath]: null },
  });
  state.projectsSha = (await readTextStable(state.config.projectsFile, payload))?.sha ?? state.projectsSha;
  state.projects = [...state.projects, { ...entry, pages: 1 }].sort(byProjectOrder);
  setStatus('ok', 'Created ' + entry.slug + '. The site updates after the next GitHub Pages rebuild.', result.commitUrl);
  toast(
    'ok',
    'Project created',
    entry.name + ' and its overview page are in one commit. Visible on the live site only after the next Pages rebuild.',
    result.commitUrl
  );
  renderRail();
  await openProject(entry.slug, [{ path: indexPath, name: 'index.mdx', sha: '' }]);
  await openPage(indexPath);
}

async function updateProject(entry: ProjectMeta): Promise<void> {
  const client = requireClient();
  const payload = projectFileContent(projectEntries().map((item) => (item.slug === entry.slug ? entry : item)));
  const result = await client.commitFiles({
    message: 'docs: update project ' + entry.slug,
    files: [{ path: state.config.projectsFile, content: payload }],
    expectedShas: { [state.config.projectsFile]: state.projectsSha },
  });
  state.projectsSha = (await readTextStable(state.config.projectsFile, payload))?.sha ?? state.projectsSha;
  state.projects = state.projects
    .map((item) => (item.slug === entry.slug ? { ...entry, pages: item.pages } : item))
    .sort(byProjectOrder);
  if (state.project?.slug === entry.slug) {
    state.project = state.projects.find((item) => item.slug === entry.slug) ?? null;
  }
  renderRail();
  setStatus('ok', 'Saved ' + entry.slug + '. The site updates after the next GitHub Pages rebuild.', result.commitUrl);
  toast('ok', 'Project saved', entry.slug + ' · ' + state.config.projectsFile, result.commitUrl);
}

/**
 * Delete a project only after reading fresh remote counts and asking for an
 * explicit, typed confirmation that lists everything inside the folder
 * (pages, images and any other files) that will be removed in one commit.
 */
async function runDeleteProject(
  project: ProjectMeta,
  handle: DialogHandle,
  remove: HTMLButtonElement,
  opError: OpErrorBox
): Promise<void> {
  const client = requireClient();
  const isCurrent = state.project?.slug === project.slug;
  if (isCurrent && !(await guardDirty())) return;
  opError.clear();
  const originalLabel = remove.textContent ?? 'Delete project';
  remove.disabled = true;
  remove.textContent = 'Checking GitHub…';
  let prepared;
  try {
    prepared = await prepareProjectDeletion(client, projectOpsConfig(), project.slug);
  } catch (err) {
    remove.disabled = false;
    remove.textContent = originalLabel;
    opError.show(err, () => {
      handle.close();
      void loadProjects();
    });
    return;
  }
  const fileParts = [plural(prepared.pages, 'page')];
  if (prepared.images) fileParts.push(plural(prepared.images, 'image'));
  if (prepared.others) fileParts.push(plural(prepared.others, 'other file'));
  const confirmed = await confirmDialog({
    title: 'Delete project and all of its files?',
    message:
      'Delete “' +
      project.name +
      '” (' +
      project.slug +
      ') from GitHub? This removes ' +
      fileParts.join(', ') +
      ' in ' +
      prepared.directory +
      '/ plus its entry in ' +
      state.config.projectsFile +
      ', all in one commit.',
    detail:
      'Every file inside the project folder is deleted — pages, images and any other files — not only the pages listed in the console. This cannot be undone from the console. The public site rebuilds without the project only after the next GitHub Pages rebuild finishes.',
    confirmLabel: 'Delete project and files',
    danger: true,
    requireText: {
      label: 'Type “' + project.slug + '” to confirm',
      expected: project.slug,
      placeholder: project.slug,
    },
  });
  if (!confirmed) {
    remove.disabled = false;
    remove.textContent = originalLabel;
    return;
  }
  setDialogBusy(handle, true);
  remove.textContent = 'Deleting…';
  try {
    // Delete exactly the snapshot whose counts the confirmation dialog showed;
    // any concurrent change conflicts and asks for a fresh review.
    const deleted = await deleteProjectTree(client, projectOpsConfig(), project.slug, { prepared });
    handle.close();
    state.projectsSha =
      (await readTextStable(state.config.projectsFile, deleted.projectsContent))?.sha ?? state.projectsSha;
    state.projects = state.projects.filter((item) => item.slug !== project.slug);
    state.project = null;
    state.page = null;
    state.pages = [];
    state.rail = 'projects';
    state.filter = '';
    openSequence += 1;
    state.pending.clear();
    state.imageCache.clear();
    state.imageDirCache.clear();
    resetProjectViewState();
    destroyRuntime();
    closeMetadataPanel();
    const removedParts = [plural(deleted.pages, 'page')];
    if (deleted.images) removedParts.push(plural(deleted.images, 'image'));
    if (deleted.others) removedParts.push(plural(deleted.others, 'other file'));
    const summary = removedParts.join(', ');
    renderRail();
    renderWorkspaceEmpty(
      'Project deleted',
      project.name +
        ' was removed: ' +
        summary +
        ' deleted in one commit. The site rebuilds without it only after the next GitHub Pages rebuild finishes.',
      [
        h('button', {
          class: 'ad-btn small',
          type: 'button',
          text: 'Open dashboard',
          onclick: () => {
            void openDashboard();
          },
        }),
      ]
    );
    setStatus(
      'ok',
      'Deleted ' + project.slug + ' (' + summary + '). The site updates after the next GitHub Pages rebuild.',
      deleted.result.commitUrl
    );
    toast(
      'ok',
      'Project deleted',
      project.slug + ' · ' + summary + ' removed in one commit.',
      deleted.result.commitUrl
    );
  } catch (err) {
    setDialogBusy(handle, false);
    remove.disabled = false;
    remove.textContent = originalLabel;
    opError.show(err, () => {
      handle.close();
      void loadProjects();
    });
  }
}

let editorUi: EditorUi | null = null;

/* --------------------------------------------------------------- chrome */

function setBusy(busy: boolean): void {
  state.busy = busy;
  if (!editorUi) return;
  editorUi.save.disabled = busy || !state.page || (state.page.isNew === false && !state.page.dirty && state.pending.size === 0);
  editorUi.details.disabled = busy;
  editorUi.source.disabled = busy;
}

function refreshEditorChrome(): void {
  const page = state.page;
  if (!editorUi || !page) return;
  const dirty = page.dirty || state.pending.size > 0;
  editorUi.dirty.textContent = dirty ? 'Unsaved changes' : 'Saved';
  editorUi.dirty.classList.toggle('is-dirty', dirty);
  if (!editorUi.words.textContent) {
    editorUi.words.textContent = state.runtime ? plural(countWords(state.runtime.getDocument()), 'word') : '';
  }
  editorUi.badge.textContent = page.isNew ? 'New page' : page.dirty ? 'Edited' : 'Copies GitHub';
  editorUi.save.disabled = state.busy || (!dirty && !page.isNew);
  paintDraftIndicator();
}

function markDirty(): void {
  const page = state.page;
  if (!page) return;
  page.dirty = true;
  page.revision += 1;
  refreshEditorChrome();
  schedulePreview(180);
  scheduleDraftSave();
  scheduleAnalysis(160);
}

/* ---------------------------------------------------------- drafts (local) */

function draftStorageOrNull(): DraftStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function toPageEol(text: string, eol: Eol): string {
  const lf = text.replace(/\r\n/g, '\n');
  return eol === 'crlf' ? lf.replace(/\n/g, '\r\n') : lf;
}

function pendingDraftImages(): DraftPendingImage[] {
  return [...state.pending.values()].map((image) => ({
    src: image.src,
    repoPath: image.repoPath,
    base64: image.base64,
    type: image.mime,
    bytes: image.bytes,
    alt: image.alt,
    title: image.title,
    caption: image.caption,
    width: image.width,
  }));
}

function formatDraftTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return 'unknown time';
  }
}

function cancelDraftTimer(): void {
  if (state.draftTimer !== null) {
    window.clearTimeout(state.draftTimer);
    state.draftTimer = null;
  }
}

function paintDraftIndicator(): void {
  const ui = editorUi;
  if (!ui) return;
  ui.draftIndicator.textContent = state.draftState.label;
  ui.draftIndicator.className = 'ad-draft-indicator is-' + state.draftState.tone;
  ui.draftIndicator.title = state.draftState.detail || state.draftState.label;
  const exists = state.availableDraft && state.page && state.availableDraft.path === state.page.path;
  ui.draftBannerHost.hidden = !exists;
}

function setDraftUi(tone: DraftUiState['tone'], label: string, detail: string, exists = false): void {
  state.draftState = { tone, label, detail, exists };
  paintDraftIndicator();
}

/** Remove the local draft for a page (explicit discard / commit / reload). */
function discardDraftForPage(path: string): void {
  cancelDraftTimer();
  const storage = draftStorageOrNull();
  if (storage) removeDraft(storage, state.config.repo, state.config.branch, path);
  if (state.availableDraft && state.availableDraft.path === path) state.availableDraft = null;
}

function serializeCurrentSourceRaw(): string {
  const page = state.page;
  if (!page) return '';
  if (state.mode === 'source' && editorUi?.sourceEditor) {
    return toPageEol(editorUi.sourceEditor.getValue(), page.snapshot.eol);
  }
  try {
    return currentPageSource();
  } catch {
    return page.snapshot.raw;
  }
}

function saveDraftNow(reason: 'auto' | 'manual' | 'shortcut' | 'beforeunload' = 'auto'): boolean {
  const page = state.page;
  const ui = editorUi;
  const storage = draftStorageOrNull();
  cancelDraftTimer();
  if (!page || !ui || !storage) return false;
  const hasWork = page.dirty || page.isNew || state.pending.size > 0;
  if (!hasWork) return false;
  let content = '';
  try {
    content = serializeCurrentSourceRaw();
  } catch {
    content = page.snapshot.raw;
  }
  const result = writeDraft(storage, {
    repo: state.config.repo,
    branch: state.config.branch,
    path: page.path,
    baseSha: page.isNew ? null : page.sha,
    baseContent: page.isNew ? '' : page.baseRaw,
    content,
    updatedAt: Date.now(),
    pending: pendingDraftImages(),
  });
  if (result.ok) {
    pruneDrafts(storage, state.config.repo, state.config.branch);
    state.availableDraft = null;
    setDraftUi(
      'ok',
      'Saved locally',
      'Local draft saved in this browser at ' +
        formatDraftTime(Date.now()) +
        '. Saved locally is not committed to GitHub and not deployed.',
      true
    );
    scheduleAnalysis(80);
    return true;
  }
  setDraftUi('err', 'Local save failed', result.error ?? 'Browser storage is unavailable.', false);
  if (reason === 'manual' || reason === 'shortcut') toast('err', 'Local draft not saved', state.draftState.detail);
  scheduleAnalysis(80);
  return false;
}

function scheduleDraftSave(delay = 700): void {
  if (!state.page) return;
  cancelDraftTimer();
  setDraftUi(
    'warn',
    'Saving locally…',
    'Local autosave pending. This is a browser draft, not a GitHub commit.',
    state.draftState.exists
  );
  state.draftTimer = window.setTimeout(() => {
    state.draftTimer = null;
    saveDraftNow('auto');
  }, Math.max(50, delay));
}

function manualSaveDraft(): void {
  const page = state.page;
  if (!page) return;
  if (!(page.dirty || page.isNew || state.pending.size > 0)) {
    setDraftUi('idle', 'No unsaved changes', 'Nothing to save locally; this page matches the loaded or committed state.', false);
    scheduleAnalysis(60);
    toast('ok', 'Nothing to save locally', 'The page matches the loaded or committed state.');
    return;
  }
  if (saveDraftNow('manual')) {
    toast('ok', 'Local draft saved', 'Stored in this browser only. It is not committed to GitHub or deployed.');
  }
}

function renderDraftBanner(): void {
  const ui = editorUi;
  const page = state.page;
  if (!ui) return;
  const draft = state.availableDraft;
  if (!page || !draft || draft.path !== page.path) {
    ui.draftBannerHost.replaceChildren();
    ui.draftBannerHost.hidden = true;
    return;
  }
  ui.draftBannerHost.hidden = false;
  const remoteChanged = draftHasRemoteChanges(draft, page.sha);
  const pendingCount = draft.pending.length;
  const message =
    'Local draft from ' +
    formatDraftTime(draft.updatedAt) +
    ' found' +
    (pendingCount ? ' with ' + plural(pendingCount, 'staged image') : '') +
    '. ' +
    (remoteChanged
      ? 'Remote changes detected: GitHub has a newer version than the one this draft was based on. Compare and merge (or choose a version) before restoring.'
      : 'The loaded page still shows the GitHub version until you restore it.');
  ui.draftBannerHost.replaceChildren(
    h(
      'div',
      {
        class: 'ad-draft-banner' + (remoteChanged ? ' is-remote-changed' : ''),
        'data-testid': 'draft-banner',
        role: 'status',
      },
      h(
        'div',
        { class: 'ad-draft-banner-text' },
        h('strong', { text: remoteChanged ? 'Remote changes detected — local draft available' : 'Local draft available' }),
        h('span', { text: message })
      ),
      h(
        'div',
        { class: 'ad-draft-banner-actions' },
        h('button', {
          class: 'ad-btn primary small',
          type: 'button',
          text: remoteChanged ? 'Compare & resolve…' : 'Restore draft',
          title: remoteChanged
            ? 'Compare the local draft with the latest GitHub version, merge compatible changes, or explicitly choose a version.'
            : 'Load the local draft into the editor (not committed yet)',
          'data-testid': 'draft-restore',
          onclick: () => restoreDraftOrResolve(),
        }),
        h('button', {
          class: 'ad-btn ghost small',
          type: 'button',
          text: 'Discard draft',
          'data-testid': 'draft-discard',
          onclick: () => discardAvailableDraft(),
        })
      )
    )
  );
}

function destroyRuntime(): void {
  if (state.previewTimer !== null) {
    window.clearTimeout(state.previewTimer);
    state.previewTimer = null;
  }
  cancelDraftTimer();
  if (state.analysisTimer !== null) {
    window.clearTimeout(state.analysisTimer);
    state.analysisTimer = null;
  }
  if (state.imageCheckTimer !== null) {
    window.clearTimeout(state.imageCheckTimer);
    state.imageCheckTimer = null;
  }
  if (editorUi) {
    if (editorUi.sourceDiagnosticTimer !== null) window.clearTimeout(editorUi.sourceDiagnosticTimer);
    if (editorUi.selectionTimer !== null) window.clearTimeout(editorUi.selectionTimer);
    editorUi.selectionCleanup?.();
    editorUi.sourceEditor?.destroy();
    editorUi.sourceEditor = null;
    editorUi.outline?.destroy();
    editorUi.outline = null;
    editorUi.inspector?.destroy();
    editorUi.inspector = null;
  }
  for (const bar of Array.from(document.querySelectorAll<HTMLElement>('.ad-visual-find'))) bar.remove();
  if (state.runtime) {
    try {
      state.runtime.destroy();
    } catch {
      /* the editor may already be gone */
    }
    state.runtime = null;
  }
  editorUi = null;
}

/* ------------------------------------------------------- outline/analysis */

function plainHeadingText(value: string): string {
  return value
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Source line numbers for outline headings, skipping fenced code blocks. */
function locateSourceHeadingLines(source: string, headings: OutlineHeading[]): number[] {
  const candidates: Array<{ line: number; level: number; text: string }> = [];
  const lines = source.split('\n');
  let fence: { char: string; length: number } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) fence = { char: marker[0], length: marker.length };
      else if (marker[0] === fence.char && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const match = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line);
    if (!match) continue;
    candidates.push({ line: index + 1, level: match[1].length, text: plainHeadingText(match[2]) });
  }
  const result: number[] = [];
  let cursor = 0;
  for (const heading of headings) {
    let found = -1;
    for (let index = cursor; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      if (candidate.level === heading.level && candidate.text === heading.text) {
        found = index;
        break;
      }
    }
    if (found < 0) {
      for (let index = cursor; index < candidates.length; index += 1) {
        if (candidates[index].level === heading.level) {
          found = index;
          break;
        }
      }
    }
    if (found >= 0) {
      result.push(candidates[found].line);
      cursor = found + 1;
    } else {
      result.push(-1);
    }
  }
  return result;
}

function currentAnalysisInput(): { document: EditorDocument; meta: PageMeta } | null {
  const page = state.page;
  if (!page) return null;
  if (state.mode === 'source' && editorUi?.sourceEditor) {
    try {
      const parsed = parsePage(toPageEol(editorUi.sourceEditor.getValue(), page.snapshot.eol));
      return { document: parsed.document, meta: parsed.meta };
    } catch {
      return null;
    }
  }
  return {
    document: state.runtime ? state.runtime.getDocument() : page.snapshot.document,
    meta: page.meta,
  };
}

function scheduleAnalysis(delay = 180): void {
  if (!state.page) return;
  if (state.analysisTimer !== null) window.clearTimeout(state.analysisTimer);
  state.analysisTimer = window.setTimeout(() => {
    state.analysisTimer = null;
    runAnalysis();
  }, Math.max(0, delay));
}

function refreshOutlineActive(): void {
  const ui = editorUi;
  if (!ui || !state.page) return;
  let active: number | null = null;
  if (state.mode === 'source' && ui.sourceEditor) {
    const source = ui.sourceEditor.getValue();
    const line = lineColumnAt(source, ui.sourceEditor.textarea.selectionStart ?? 0).line;
    for (let index = 0; index < ui.headings.length; index += 1) {
      if (ui.sourceHeadingLines[index] >= 1 && ui.sourceHeadingLines[index] <= line) active = index;
    }
  } else if (state.mode === 'edit' && state.runtime) {
    const pos = state.runtime.editor.state.selection.from;
    for (let index = 0; index < ui.headings.length; index += 1) {
      if (ui.headings[index].pos <= pos) active = index;
    }
  }
  if (active === ui.activeHeading && state.mode !== 'source') return;
  ui.activeHeading = active;
  ui.outline?.update(ui.headings, active);
}

function scheduleOutlineActive(): void {
  const ui = editorUi;
  if (!ui) return;
  if (ui.selectionTimer !== null) return;
  ui.selectionTimer = window.setTimeout(() => {
    if (!editorUi) return;
    editorUi.selectionTimer = null;
    refreshOutlineActive();
  }, 40);
}

function runAnalysis(): void {
  const page = state.page;
  const ui = editorUi;
  if (!page || !ui) return;
  const input = currentAnalysisInput();
  if (!input) return;
  const stats = computeDocumentStats(input.document);
  const headings = collectOutlineHeadings(input.document);
  let active: number | null = null;
  let sourceLines: number[] = [];
  if (state.mode === 'source' && ui.sourceEditor) {
    const source = ui.sourceEditor.getValue();
    sourceLines = locateSourceHeadingLines(source, headings);
    const line = lineColumnAt(source, ui.sourceEditor.textarea.selectionStart ?? 0).line;
    for (let index = 0; index < headings.length; index += 1) {
      if (sourceLines[index] >= 1 && sourceLines[index] <= line) active = index;
    }
  } else if (state.runtime) {
    const pos = state.runtime.editor.state.selection.from;
    for (let index = 0; index < headings.length; index += 1) {
      if (headings[index].pos <= pos) active = index;
      else break;
    }
  }
  ui.headings = headings;
  ui.sourceHeadingLines = sourceLines;
  ui.activeHeading = active;
  ui.outline?.update(headings, active);

  let issues: Issue[] = [
    ...validatePage(input.document, input.meta),
    ...collectDocumentDiagnostics(input.document, {
      pagePath: page.path,
      knownPagePaths: state.pages.map((entry) => entry.path),
      contentRoot: state.config.contentRoot,
      siteBase: state.config.siteBase,
      missingImages: state.missingImages,
    }),
  ];
  const seen = new Set<string>();
  issues = issues.filter((issue) => {
    const key = issue.level + ':' + issue.message;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  ui.inspector?.setAnalysis({ stats, issues, draft: state.draftState });
  ui.words.textContent = plural(stats.words, 'word');
  ui.reading.textContent = stats.readingMinutes ? stats.readingMinutes + ' min read' : '';
  scheduleImageCheck(input.document);
}

function scheduleImageCheck(document: EditorDocument): void {
  if (state.imageCheckTimer !== null) window.clearTimeout(state.imageCheckTimer);
  state.imageCheckTimer = window.setTimeout(() => {
    state.imageCheckTimer = null;
    void checkMissingImages(document);
  }, 700);
}

async function checkMissingImages(document: EditorDocument): Promise<void> {
  const page = state.page;
  const client = state.client;
  if (!page || !client) return;
  const references = new Map<string, string>();
  walkNodes(document.content ?? [], (node) => {
    if (node.type !== 'image') return;
    const src = typeof node.attrs?.src === 'string' ? node.attrs.src.trim() : '';
    if (!src || src.startsWith('/') || src.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(src)) return;
    if (state.pending.has(src)) return;
    const repoPath = repoPathForAsset(page.path, src);
    if (repoPath) references.set(repoPath, src);
  });
  if (!references.size) {
    if (state.missingImages.length) {
      state.missingImages = [];
      scheduleAnalysis(0);
    }
    return;
  }
  const byDirectory = new Map<string, Array<{ repoPath: string; src: string }>>();
  for (const [repoPath, src] of references) {
    const slash = repoPath.lastIndexOf('/');
    const directory = slash >= 0 ? repoPath.slice(0, slash) : '';
    const list = byDirectory.get(directory) ?? [];
    list.push({ repoPath, src });
    byDirectory.set(directory, list);
  }
  const missing: string[] = [];
  for (const [directory, entries] of byDirectory) {
    try {
      const listing = await client.listDir(directory);
      const names = new Set(listing.filter((entry) => entry.type === 'file').map((entry) => entry.name));
      for (const entry of entries) {
        const name = entry.repoPath.slice(entry.repoPath.lastIndexOf('/') + 1);
        if (!names.has(name)) missing.push(entry.src);
      }
    } catch {
      // A failed listing is not evidence that an image is missing.
    }
  }
  if (state.page !== page) return;
  const next = [...new Set(missing)].sort();
  if (next.join('\n') === state.missingImages.join('\n')) return;
  state.missingImages = next;
  scheduleAnalysis(0);
}

function focusOutlineHeading(heading: OutlineHeading): void {
  const ui = editorUi;
  if (!ui || !state.page) return;
  if (state.mode === 'preview') setMode('edit', false);
  if (state.mode === 'source' && ui.sourceEditor) {
    const line = ui.sourceHeadingLines[heading.index] ?? -1;
    if (line >= 1) ui.sourceEditor.gotoLine(line);
    return;
  }
  const runtime = state.runtime;
  if (!runtime) return;
  const current = runtime.editor.state.doc;
  const target = Math.min(Math.max(0, heading.pos + 1), current.content.size);
  runtime.editor.chain().focus().setTextSelection(target).scrollIntoView().run();
  refreshOutlineActive();
}

/* ---------------------------------------------------------------- preview */

function previewMetaFor(page: OpenPage): PreviewMeta {
  try {
    return readPreviewMeta(applyMeta(page.snapshot.frontmatter, page.meta, page.snapshot.meta));
  } catch {
    return {
      title: page.meta.title,
      description: page.meta.description,
      template: page.meta.template,
      hero: page.meta.hasHero
        ? { title: page.meta.heroTitle, tagline: page.meta.heroTagline, image: page.meta.heroImage }
        : null,
    };
  }
}

function schedulePreview(delay = 200): void {
  if (state.previewTimer !== null) window.clearTimeout(state.previewTimer);
  state.previewTimer = window.setTimeout(() => {
    state.previewTimer = null;
    renderPreview();
  }, Math.max(0, delay));
}

function renderPreview(): void {
  const page = state.page;
  const runtime = state.runtime;
  if (!editorUi || !page || !runtime) return;
  if (state.mode !== 'preview') return;
  let html = '';
  try {
    html = renderPreviewDocument(runtime.getDocument(), {
      meta: previewMetaFor(page),
      pagePath: pageDisplayPath(page.path, state.config.contentRoot),
      livePath: liveUrlForPage(page.path, state.config.contentRoot, state.config.siteBase),
      siteBase: state.config.siteBase,
      theme: currentTheme(),
      resolveImage: resolveImage,
    });
  } catch (err) {
    editorUi.preview.srcdoc =
      '<!doctype html><html><body style="font:14px system-ui;padding:2rem;color:#b03a32">Preview failed: ' +
      esc(formatError(err)) +
      '</body></html>';
    return;
  }
  editorUi.preview.srcdoc = html;
}

/* -------------------------------------------------------- workspace panels */

function updateWorkspacePanels(): void {
  const ui = editorUi;
  if (!ui) return;
  ui.editorBody.dataset.outline = state.outlineOpen ? 'open' : 'closed';
  ui.editorBody.dataset.inspector = state.inspectorOpen ? 'open' : 'closed';
  ui.outlineButton.classList.toggle('is-active', state.outlineOpen);
  ui.outlineButton.setAttribute('aria-pressed', state.outlineOpen ? 'true' : 'false');
  ui.inspectorButton.classList.toggle('is-active', state.inspectorOpen);
  ui.inspectorButton.setAttribute('aria-pressed', state.inspectorOpen ? 'true' : 'false');
}

/* -------------------------------------------------------------- visual find */

function openVisualFind(): void {
  const runtime = state.runtime;
  if (!runtime || state.mode !== 'edit') return;
  const existing = document.querySelector<HTMLElement>('.ad-visual-find');
  if (existing) {
    existing.querySelector<HTMLInputElement>('input')?.focus();
    return;
  }
  const editor = runtime.editor;
  const bar = h('div', { class: 'ad-visual-find', 'data-testid': 'visual-find-bar', role: 'search' });
  const input = h('input', {
    class: 'ad-input',
    type: 'text',
    placeholder: 'Find in document',
    'aria-label': 'Find in document',
    'data-testid': 'visual-find-input',
    spellcheck: 'false',
  });
  const count = h('span', {
    class: 'ad-visual-find-count',
    'data-testid': 'visual-find-count',
    role: 'status',
    'aria-live': 'polite',
    text: '0 matches',
  });
  const prev = h('button', { class: 'ad-btn ghost small', type: 'button', text: 'Prev', title: 'Previous match (Shift+Enter)' });
  const next = h('button', { class: 'ad-btn ghost small', type: 'button', text: 'Next', title: 'Next match (Enter)' });
  const close = h('button', { class: 'ad-x', type: 'button', text: '×', 'aria-label': 'Close find' });
  bar.append(input, count, prev, next, close);
  document.body.append(bar);
  const collect = (query: string): Array<{ from: number; to: number }> => {
    const matches: Array<{ from: number; to: number }> = [];
    if (!query) return matches;
    const lower = query.toLowerCase();
    editor.state.doc.descendants((node, pos) => {
      if (!node.isText) return;
      const text = node.text ?? '';
      const haystack = text.toLowerCase();
      let at = 0;
      for (;;) {
        const found = haystack.indexOf(lower, at);
        if (found < 0) break;
        matches.push({ from: pos + found, to: pos + found + query.length });
        at = found + Math.max(1, lower.length);
      }
    });
    return matches;
  };
  const step = (backwards: boolean): void => {
    const query = input.value;
    const matches = collect(query);
    if (!matches.length) {
      count.textContent = query ? 'No matches' : '0 matches';
      return;
    }
    const selection = editor.state.selection;
    let target: { from: number; to: number };
    if (!backwards) {
      target = matches.find((match) => match.from >= selection.to) ?? matches[0];
    } else {
      const before = matches.filter((match) => match.to <= selection.from);
      target = before[before.length - 1] ?? matches[matches.length - 1];
    }
    count.textContent = matches.indexOf(target) + 1 + ' of ' + matches.length;
    editor.chain().focus().setTextSelection({ from: target.from, to: target.to }).scrollIntoView().run();
    refreshOutlineActive();
  };
  const remove = (): void => {
    bar.remove();
    editor.commands.focus();
  };
  input.addEventListener('input', () => {
    const matches = collect(input.value);
    count.textContent = !input.value ? '0 matches' : matches.length ? matches.length + ' match' + (matches.length === 1 ? '' : 'es') : 'No matches';
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      step(event.shiftKey);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      remove();
    }
  });
  prev.addEventListener('mousedown', (event) => event.preventDefault());
  next.addEventListener('mousedown', (event) => event.preventDefault());
  prev.addEventListener('click', () => step(true));
  next.addEventListener('click', () => step(false));
  close.addEventListener('click', remove);
  input.focus();
  input.select();
}

/* -------------------------------------------------------- shortcut reference */

const SHORTCUT_REFERENCE: Array<[string, string]> = [
  ['Command palette', 'Ctrl/Cmd + K'],
  ['Global search', 'Ctrl/Cmd + Shift + F'],
  ['Keyboard shortcuts', '?'],
  ['Bold', 'Ctrl/Cmd + B'],
  ['Italic', 'Ctrl/Cmd + I'],
  ['Underline', 'Ctrl/Cmd + U'],
  ['Strikethrough', 'Ctrl/Cmd + Shift + X'],
  ['Insert / edit link (visual editor)', 'Ctrl/Cmd + Shift + K'],
  ['Heading 1–6', 'Ctrl/Cmd + Alt + 1–6'],
  ['Numbered list', 'Ctrl/Cmd + Shift + 7'],
  ['Bullet list', 'Ctrl/Cmd + Shift + 8'],
  ['Task list', 'Ctrl/Cmd + Shift + 9'],
  ['Undo / Redo', 'Ctrl/Cmd + Z / Ctrl/Cmd + Shift + Z'],
  ['Save local draft & review commit', 'Ctrl/Cmd + S'],
  ['Find in source / document', 'Ctrl/Cmd + F'],
  ['New page', 'Ctrl/Cmd + Alt + N'],
  ['Revision history', 'Ctrl/Cmd + Alt + H'],
  ['Toggle outline (visual editor)', 'Ctrl/Cmd + Shift + O'],
  ['Switch editor mode', 'Ctrl/Cmd + Alt + M'],
  ['Close dialog, menu or find bar', 'Escape'],
];

function openShortcutsDialog(): void {
  const list = h(
    'dl',
    { class: 'ad-shortcuts-list', 'data-testid': 'shortcuts-list' },
    ...SHORTCUT_REFERENCE.flatMap(([label, keys]) => [
      h('dt', { text: label }),
      h('dd', {}, h('kbd', { text: keys })),
    ])
  );
  const body = h(
    'div',
    {},
    h('p', {
      class: 'ad-hint',
      text: 'Shortcuts work in the visual editor unless noted. Slash commands are opened by typing / in an empty paragraph or after a space; Arrow keys choose, Enter runs and Escape closes.',
    }),
    list
  );
  const footer = h('div', { class: 'ad-row end' });
  footer.style.width = '100%';
  const close = h('button', {
    class: 'ad-btn primary',
    type: 'button',
    text: 'Close',
    'data-testid': 'shortcuts-close',
    onclick: () => handle.close(),
  });
  footer.append(close);
  const handle = openDialog({
    title: 'Keyboard shortcuts',
    subtitle: 'Editing reference',
    body,
    footer,
    narrow: true,
    testId: 'shortcuts-dialog',
  });
}

/* --------------------------------------------------------------- images */

function rawUrlForRepoPath(path: string): string {
  return (
    'https://raw.githubusercontent.com/' +
    state.config.repo +
    '/' +
    encodeBranch(state.config.branch) +
    '/' +
    encodeRepoPath(path)
  );
}

function resolveImage(src: string): string {
  if (!src) return '';
  const pending = state.pending.get(src);
  if (pending) return pending.dataUrl;
  if (/^(data:|https?:)/i.test(src)) return src;
  if (src.startsWith('/')) return src;
  if (!state.page) return src;
  const repoPath = repoPathForAsset(state.page.path, src);
  if (!repoPath) return src;
  const cacheKey = state.page.path + '\n' + src;
  const cached = state.imageCache.get(cacheKey);
  if (cached) return cached;
  const url = rawUrlForRepoPath(repoPath);
  state.imageCache.set(cacheKey, url);
  return url;
}

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('The browser could not read that image.'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

async function imageDirectoryNames(dir: string): Promise<Set<string>> {
  const cached = state.imageDirCache.get(dir);
  if (cached) return cached;
  // listDir returns an empty list for a missing directory, so an error here is
  // a real failure: propagate it without caching a misleadingly empty set.
  const entries = await requireClient().listDir(dir);
  const names = new Set<string>();
  for (const entry of entries) if (entry.type === 'file') names.add(entry.name);
  state.imageDirCache.set(dir, names);
  return names;
}

async function uploadImage(file: File, details: ImageUploadDetails): Promise<DocumentImage | null> {
  const page = state.page;
  if (!page) throw new Error('Open a page before uploading an image.');
  const problem = validateImageFile(file);
  if (problem) throw new Error(problem);
  const mime = (file.type || '').toLowerCase();
  if (!imageExtensionForMime(mime)) throw new Error('Use a PNG, JPEG, WebP, GIF or AVIF image.');
  const base64 = await readFileBase64(file);
  if (state.page !== page) throw new Error('The open page changed while the image was uploading. Try again.');
  // Assets live beside the page: <page folder>/images/. The pending src is the
  // relative path from the page to that folder, matching what gets serialized.
  const dir = assetDirectoryForPage(page.path);
  const existing = await imageDirectoryNames(dir);
  if (state.page !== page) throw new Error('The open page changed while the image was uploading. Try again.');
  const used = new Set<string>(existing);
  for (const pending of state.pending.values()) used.add(pending.repoPath.slice(pending.repoPath.lastIndexOf('/') + 1));
  const resolved = resolveAssetFileName(used, file.name || 'image', mime);
  const name = resolved.name;
  const repoPath = dir + '/' + name;
  const src = assetSrcForPage(page.path, repoPath);
  state.pending.set(src, {
    src,
    repoPath,
    base64,
    dataUrl: 'data:' + mime + ';base64,' + base64,
    mime,
    bytes: file.size,
    alt: details.alt,
    title: details.title,
    caption: details.caption,
    width: details.width,
  });
  existing.add(name);
  refreshEditorChrome();
  schedulePreview(0);
  scheduleDraftSave();
  scheduleAnalysis(120);
  return {
    src,
    alt: details.alt,
    title: details.title,
    caption: details.caption,
    width: details.width,
    align: details.align ?? null,
  };
}

/* ------------------------------------------------------------ dashboard */

interface DashboardSnapshot {
  pages: Array<{ path: string; text: string }>;
  imagePaths: string[];
}

async function collectDashboardSnapshot(client: GitHubClient): Promise<DashboardSnapshot> {
  const pagePaths: string[] = [];
  const imagePaths: string[] = [];
  const visit = async (dir: string, inImages: boolean, depth: number): Promise<void> => {
    const entries = await client.listDir(dir);
    for (const entry of entries) {
      if (entry.type === 'dir') {
        if (depth > 0) await visit(entry.path, inImages || entry.name === 'images', depth - 1);
      } else if (inImages) {
        imagePaths.push(entry.path);
      } else if (/\.mdx?$/i.test(entry.name)) {
        pagePaths.push(entry.path);
      }
    }
  };
  await visit(state.config.contentRoot, false, 5);
  pagePaths.sort();
  imagePaths.sort();
  const pages: Array<{ path: string; text: string }> = [];
  for (let start = 0; start < pagePaths.length; start += 6) {
    const chunk = pagePaths.slice(start, start + 6);
    const texts = await Promise.all(chunk.map((path) => client.readText(path)));
    for (let index = 0; index < chunk.length; index += 1) {
      const file = texts[index];
      if (file) pages.push({ path: chunk[index], text: file.text });
    }
  }
  return { pages, imagePaths };
}

function commitMessageTitle(message: string): string {
  const line = String(message ?? '').split(/\r?\n/)[0].trim();
  return line || '(no commit message)';
}

function formatCommitDate(iso: string): string {
  if (!iso) return 'unknown date';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function commitAnchor(commit: DashboardModel['recentCommits'][number], label = 'View commit'): HTMLElement {
  if (isHttpUrl(commit.htmlUrl)) {
    return h('a', { href: commit.htmlUrl, target: '_blank', rel: 'noopener noreferrer', text: label });
  }
  return h('span', { class: 'ad-hint', text: commit.sha.slice(0, 7) });
}

function dashboardStat(value: number, label: string, note: string, testId: string): HTMLElement {
  const shown = Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '0';
  return h(
    'div',
    { class: 'ad-dash-stat' },
    h('div', { class: 'ad-dash-stat-value', 'data-testid': testId, text: shown }),
    h('div', { class: 'ad-dash-stat-label', text: label }),
    h('div', { class: 'ad-dash-stat-note', text: note })
  );
}

function renderDashboardLoading(): void {
  const workspace = maybe('workspace');
  if (!workspace) return;
  workspace.replaceChildren(
    skeletonState({ text: 'Loading the dashboard…', testid: 'dashboard-loading', variant: 'dashboard' })
  );
}

function renderDashboardError(message: string): void {
  const workspace = maybe('workspace');
  if (!workspace) return;
  workspace.replaceChildren(
    h(
      'div',
      { class: 'ad-dash-state', 'data-testid': 'dashboard-error', role: 'alert' },
      h('p', { class: 'ad-empty-title', text: 'The dashboard could not load' }),
      h('p', { class: 'ad-empty-text', text: message }),
      h('button', {
        class: 'ad-btn primary small',
        type: 'button',
        text: 'Try again',
        'data-testid': 'dashboard-retry',
        onclick: () => refreshDashboard(),
      })
    )
  );
}

function renderDashboard(model: DashboardModel, loadedAt: Date): void {
  const workspace = maybe('workspace');
  if (!workspace) return;
  destroyStudio();
  const config = state.config;
  const repoUrl = isHttpUrl(REPO_URL) ? REPO_URL : 'https://github.com/' + config.repo;
  const actionsUrl = isHttpUrl(ACTIONS_URL) ? ACTIONS_URL : repoUrl + '/actions';
  const siteUrl = SITE + SITE_BASE + '/';
  const loadedLabel = loadedAt.toLocaleString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  const header = h(
    'header',
    { class: 'ad-dash-head' },
    h(
      'div',
      {},
      h('p', { class: 'ad-dash-eyebrow', text: 'Overview' }),
      h('h1', { class: 'ad-dash-title', text: 'Documentation dashboard' }),
      h('p', {
        class: 'ad-dash-sub',
        'data-testid': 'dashboard-provenance',
        text:
          'Snapshot of ' +
          config.repo +
          ' on branch ' +
          config.branch +
          ', read through the GitHub API at ' +
          loadedLabel +
          '. ' +
          plural(model.recentCommits.length, 'recent commit') +
          ' loaded.',
      })
    ),
    h(
      'div',
      { class: 'ad-dash-actions' },
      h('button', {
        class: 'ad-btn small',
        type: 'button',
        text: 'Refresh',
        'data-testid': 'dashboard-refresh',
        onclick: () => refreshDashboard(),
      }),
      h('a', { class: 'ad-btn ghost small', href: siteUrl, target: '_blank', rel: 'noopener noreferrer', text: 'Live site' }),
      h('a', { class: 'ad-btn ghost small', href: actionsUrl, target: '_blank', rel: 'noopener noreferrer', text: 'Build runs' })
    )
  );

  const stats = h(
    'section',
    { class: 'ad-dash-stats', 'aria-label': 'Documentation totals' },
    dashboardStat(model.totals.projects, 'Projects', 'Folders and entries in the project list', 'dashboard-stat-projects'),
    dashboardStat(model.totals.pages, 'Pages', 'Markdown and MDX files under the content root', 'dashboard-stat-pages'),
    dashboardStat(model.totals.words, 'Words', 'Counted from the page bodies in this snapshot', 'dashboard-stat-words'),
    dashboardStat(model.totals.images, 'Images', 'Files in folder(s) named images/', 'dashboard-stat-images')
  );

  /* Activity: last commit and recent commits, straight from GET /commits. */
  const lastCommit = model.lastCommit;
  const activityBody: HTMLElement[] = [];
  if (lastCommit) {
    activityBody.push(
      h(
        'div',
        { class: 'ad-dash-last' },
        h('div', { class: 'ad-dash-commit-msg', text: commitMessageTitle(lastCommit.message) }),
        h(
          'div',
          { class: 'ad-dash-commit-meta' },
          h('span', { class: 'ad-dash-sha', text: lastCommit.sha.slice(0, 7) }),
          h('span', { text: lastCommit.author || 'Unknown author' }),
          h('span', { text: formatCommitDate(lastCommit.date) }),
          commitAnchor(lastCommit)
        )
      )
    );
    const older = model.recentCommits.slice(1, 8);
    if (older.length) {
      activityBody.push(
        h(
          'ul',
          { class: 'ad-dash-commits', 'data-testid': 'dashboard-commits' },
          ...older.map((commit) =>
            h(
              'li',
              { class: 'ad-dash-commit' },
              h('div', { class: 'ad-dash-commit-msg', text: commitMessageTitle(commit.message) }),
              h(
                'div',
                { class: 'ad-dash-commit-meta' },
                h('span', { class: 'ad-dash-sha', text: commit.sha.slice(0, 7) }),
                h('span', { text: commit.author || 'Unknown author' }),
                h('span', { text: formatCommitDate(commit.date) }),
                commitAnchor(commit)
              )
            )
          )
        )
      );
    }
  } else {
    activityBody.push(h('p', { class: 'ad-dash-card-note', text: 'GitHub returned no commits for branch ' + config.branch + '.' }));
  }
  const activityCard = h(
    'section',
    { class: 'ad-dash-card', 'data-testid': 'dashboard-activity' },
    h(
      'div',
      { class: 'ad-dash-card-head' },
      h('h2', { class: 'ad-dash-card-title', text: 'Recent commits' }),
      h('span', { class: 'ad-dash-pill', text: 'GitHub' })
    ),
    h('p', { class: 'ad-dash-card-note', text: 'Newest commits on ' + config.branch + ', as returned by the GitHub commits API.' }),
    ...activityBody
  );

  /* Projects: totals per project, clickable to open its page list. */
  const projectList = model.projects.length
    ? h(
        'ul',
        { class: 'ad-dash-project-list', 'data-testid': 'dashboard-projects' },
        ...model.projects.map((project) => {
          const projectIssues = project.errors + project.warnings;
          const issueText = projectIssues
            ? [
                project.errors ? plural(project.errors, 'error') : '',
                project.warnings ? plural(project.warnings, 'warning') : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : 'No issues';
          return h(
            'li',
            {},
            h(
              'button',
              {
                class: 'ad-dash-project',
                type: 'button',
                'data-testid': 'dashboard-project',
                'data-slug': project.slug,
                onclick: () => {
                  void openProject(project.slug);
                },
              },
              h(
                'span',
                { class: 'ad-dash-project-main' },
                h(
                  'span',
                  { class: 'ad-dash-project-name' },
                  h('span', { class: 'ad-item-dot', style: 'background:' + safeAccent(project.accent) }),
                  project.name
                ),
                h('span', { class: 'ad-dash-project-slug', text: project.slug })
              ),
              h(
                'span',
                { class: 'ad-dash-project-meta' },
                h('span', { text: plural(project.pages, 'page') + ' · ' + project.words.toLocaleString('en-US') + ' words' }),
                h('br'),
                h('span', { class: project.errors ? 'is-error' : project.warnings ? 'is-warning' : '', text: issueText })
              )
            )
          );
        })
      )
    : h('p', { class: 'ad-dash-card-note', text: 'No projects were found in the project list or content folders.' });
  const projectsCard = h(
    'section',
    { class: 'ad-dash-card' },
    h(
      'div',
      { class: 'ad-dash-card-head' },
      h('h2', { class: 'ad-dash-card-title', text: 'Projects' }),
      h('span', { class: 'ad-dash-pill', text: 'projects.json + folders' })
    ),
    h('p', { class: 'ad-dash-card-note', text: 'Select a project to open its pages.' }),
    projectList
  );

  /* Content health: every issue is traceable to a page and a rule. */
  const issues = model.health.issues;
  const shown = issues.slice(0, 40);
  const healthSummary =
    model.health.errors || model.health.warnings
      ? plural(model.health.errors, 'error') + ' · ' + plural(model.health.warnings, 'warning') + ' across ' + plural(model.totals.pages, 'page')
      : 'No issues across ' + plural(model.totals.pages, 'page');
  const healthBody: HTMLElement[] = [
    h('p', { class: 'ad-dash-card-note', text: 'Checks: title and description present, page validation, and relative links to other pages.' }),
    h('p', {
      class: 'ad-dash-health-summary' + (model.health.errors ? ' is-error' : model.health.warnings ? ' is-warning' : ' is-ok'),
      'data-testid': 'dashboard-health-summary',
      text: healthSummary,
    }),
  ];
  if (shown.length) {
    healthBody.push(
      h(
        'ul',
        { class: 'ad-dash-issues', 'data-testid': 'dashboard-issues' },
        ...shown.map((issue) =>
          h(
            'li',
            { class: 'ad-dash-issue' },
            h('span', { class: 'ad-pill ' + (issue.level === 'error' ? 'is-error' : 'is-warning'), text: issue.level }),
            h('span', { class: 'ad-dash-issue-path', text: issue.path }),
            h('span', { class: 'ad-dash-issue-msg', text: issue.message })
          )
        )
      )
    );
    if (issues.length > shown.length) {
      healthBody.push(h('p', { class: 'ad-dash-card-note', text: 'Showing the first ' + shown.length + ' of ' + issues.length + ' issues.' }));
    }
  } else {
    healthBody.push(h('p', { class: 'ad-dash-ok', 'data-testid': 'dashboard-health-ok', text: 'No content issues detected in this snapshot.' }));
  }
  const healthCard = h(
    'section',
    { class: 'ad-dash-card', 'data-testid': 'dashboard-health' },
    h(
      'div',
      { class: 'ad-dash-card-head' },
      h('h2', { class: 'ad-dash-card-title', text: 'Content health' }),
      h('span', { class: 'ad-dash-pill', text: 'calculated' })
    ),
    ...healthBody
  );

  /* Publishing: explain the static build without pretending to know its status. */
  const deployCard = h(
    'section',
    { class: 'ad-dash-card', 'data-testid': 'dashboard-publishing' },
    h(
      'div',
      { class: 'ad-dash-card-head' },
      h('h2', { class: 'ad-dash-card-title', text: 'Publishing' }),
      h('span', { class: 'ad-dash-pill', text: 'GitHub Pages' })
    ),
    h('p', {
      class: 'ad-dash-card-note',
      text:
        'This site is a static Astro + Starlight build published from ' +
        config.branch +
        ' with GitHub Pages. New commits trigger the Pages build workflow. The dashboard does not read workflow or deployment status; open Studio → Publishing for real workflow runs, deployments and Pages builds when the token has Actions/Pages read access. A commit is not proof the live site updated.',
    }),
    h(
      'ul',
      { class: 'ad-dash-links' },
      h('li', {}, h('a', { href: siteUrl, target: '_blank', rel: 'noopener noreferrer', text: siteUrl })),
      h('li', {}, h('a', { href: actionsUrl, target: '_blank', rel: 'noopener noreferrer', text: 'Build workflow runs on GitHub' })),
      h('li', {}, h('a', { href: repoUrl, target: '_blank', rel: 'noopener noreferrer', text: config.repo + ' on GitHub' }))
    )
  );

  /* ------------------------------------------------ additional widgets */
  const recentDocuments = state.preferences.recentDocuments.slice(0, 6);
  const recentCard = h(
    'section',
    { class: 'ad-dash-card', 'data-testid': 'dashboard-recent-documents' },
    h(
      'div',
      { class: 'ad-dash-card-head' },
      h('h2', { class: 'ad-dash-card-title', text: 'Recent documents' }),
      h('span', { class: 'ad-dash-pill', text: 'this browser' })
    ),
    recentDocuments.length
      ? h(
          'div',
          { class: 'ad-dash-links' },
          ...recentDocuments.map((path) =>
            h('button', {
              class: 'ad-btn ghost small',
              type: 'button',
              text: pageDisplayPath(path, config.contentRoot),
              title: path,
              onclick: () => {
                void openPage(path);
              },
            })
          )
        )
      : h('p', { class: 'ad-dash-card-note', text: 'Pages you open in the editor will appear here. Recent documents are stored only in this browser.' })
  );

  let localDraftCount = 0;
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      if ((localStorage.key(index) ?? '').startsWith('vw.docs.draft:')) localDraftCount += 1;
    }
  } catch {
    /* storage unavailable */
  }
  const draftsCard = h(
    'section',
    { class: 'ad-dash-card', 'data-testid': 'dashboard-drafts' },
    h(
      'div',
      { class: 'ad-dash-card-head' },
      h('h2', { class: 'ad-dash-card-title', text: 'Local drafts' }),
      h('span', { class: 'ad-dash-pill', text: 'this browser' })
    ),
    h('p', {
      class: 'ad-dash-card-note',
      text: localDraftCount
        ? plural(localDraftCount, 'saved local draft') + ' found in this browser. Drafts are never published until you review and commit them.'
        : 'No saved local drafts in this browser. Drafts created in the editor stay local until you review and commit them.',
    })
  );

  const makeAsyncCard = (testid: string, title: string, pillText: string): { card: HTMLElement; body: HTMLElement } => {
    const body = h(
      'div',
      { class: 'ad-dash-widget-body' },
      skeletonState({ text: 'Loading ' + title.toLowerCase() + '…', testid: testid + '-loading', variant: 'inline' })
    );
    const card = h(
      'section',
      { class: 'ad-dash-card', 'data-testid': testid },
      h(
        'div',
        { class: 'ad-dash-card-head' },
        h('h2', { class: 'ad-dash-card-title', text: title }),
        h('span', { class: 'ad-dash-pill', text: pillText })
      ),
      body
    );
    return { card, body };
  };

  const reviews = makeAsyncCard('dashboard-reviews', 'Reviews', 'collaboration');
  const analytics = makeAsyncCard('dashboard-analytics', 'Analytics', 'settings');
  const assetsCard = h(
    'section',
    { class: 'ad-dash-card', 'data-testid': 'dashboard-assets' },
    h(
      'div',
      { class: 'ad-dash-card-head' },
      h('h2', { class: 'ad-dash-card-title', text: 'Assets' }),
      h('span', { class: 'ad-dash-pill', text: 'repository' })
    ),
    h('p', {
      class: 'ad-dash-card-note',
      text: plural(model.totals.images, 'image') + ' found under images/ folders in this snapshot. Use Assets or Studio → Import & export for asset management and archive exports.',
    })
  );

  const widgetCards: Record<string, HTMLElement> = {
    publishing: deployCard,
    health: healthCard,
    'recent-documents': recentCard,
    reviews: reviews.card,
    drafts: draftsCard,
    analytics: analytics.card,
    assets: assetsCard,
    activity: activityCard,
    projects: projectsCard,
  };
  const orderedCards = visibleDashboardWidgets(state.preferences)
    .map((widget) => widgetCards[widget.id])
    .filter((card): card is HTMLElement => Boolean(card));

  workspace.replaceChildren(
    h(
      'div',
      { class: 'ad-dash', 'data-testid': 'dashboard' },
      header,
      stats,
      orderedCards.length
        ? h(
            'div',
            { class: 'ad-dash-grid', 'data-testid': 'dashboard-widgets' },
            h('div', { class: 'ad-dash-col' }, ...orderedCards.filter((_, index) => index % 2 === 0)),
            h('div', { class: 'ad-dash-col' }, ...orderedCards.filter((_, index) => index % 2 === 1))
          )
        : h('div', { class: 'ad-empty' }, h('p', { class: 'ad-empty-title', text: 'All dashboard widgets are hidden.' }), h('p', { class: 'ad-empty-text', text: 'Use Studio → Workspace to show widgets again.' }))
    )
  );

  const client = clientOrNull();
  if (client) {
    void (async () => {
      try {
        const read = await new CmsStore(client).readJson(CMS_PATHS.collaboration, DEFAULT_COLLABORATION, validateCollaborationData);
        if (!reviews.card.isConnected) return;
        const open = read.data.reviews.filter((review) => review.status === 'open' || review.status === 'changes_requested');
        const pendingComments = read.data.comments.filter((comment) => !comment.resolved).length;
        const body: Array<string | Node> = [
          h('p', {
            class: 'ad-dash-card-note',
            text:
              plural(open.length, 'open review request') +
              ' · ' +
              plural(pendingComments, 'unresolved comment') +
              '. Workspace roles are advisory guards in this static console; GitHub token permissions remain the write boundary.',
          }),
        ];
        if (open.length) {
          body.push(
            h(
              'ul',
              { class: 'ad-dash-commits' },
              ...open.slice(0, 4).map((review) =>
                h(
                  'li',
                  { class: 'ad-dash-commit' },
                  h('div', { class: 'ad-dash-commit-msg', text: review.title }),
                  h('div', { class: 'ad-dash-commit-meta' }, h('span', { text: pageDisplayPath(review.path, config.contentRoot) }), h('span', { text: review.status }))
                )
              )
            )
          );
        }
        body.push(
          h('button', {
            class: 'ad-btn ghost small',
            type: 'button',
            text: 'Open collaboration',
            onclick: () => {
              void openStudioModule('collaboration');
            },
          })
        );
        reviews.body.replaceChildren(...body);
      } catch {
        if (!reviews.card.isConnected) return;
        reviews.body.replaceChildren(
          h('p', { class: 'ad-dash-card-note', text: 'Collaboration data could not be read (missing file, permissions or invalid JSON). Open Studio → Collaboration for details.' }),
          h('button', {
            class: 'ad-btn ghost small',
            type: 'button',
            text: 'Open collaboration',
            onclick: () => {
              void openStudioModule('collaboration');
            },
          })
        );
      }
    })();

    void (async () => {
      try {
        const read = await new CmsStore(client).readJson(
          CMS_PATHS.settings,
          { version: 1 as const, analytics: { provider: '' as const, siteId: '' } },
          (value: unknown) => {
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid settings');
            const record = value as { version?: unknown; analytics?: { provider?: unknown; siteId?: unknown } };
            if (record.version !== 1) throw new Error('Invalid settings version');
            const provider = ['', 'plausible', 'umami', 'ga4'].includes(String(record.analytics?.provider))
              ? (record.analytics?.provider as '' | 'plausible' | 'umami' | 'ga4')
              : '';
            return { version: 1 as const, analytics: { provider, siteId: typeof record.analytics?.siteId === 'string' ? record.analytics.siteId : '' } };
          }
        );
        if (!analytics.card.isConnected) return;
        const configured = read.data.analytics.provider && read.data.analytics.siteId;
        analytics.body.replaceChildren(
          h('p', {
            class: 'ad-dash-card-note',
            text: configured
              ? 'Analytics provider configured: ' + read.data.analytics.provider + ' (' + read.data.analytics.siteId + '). Open Insights to fetch real traffic data; no numbers are shown until a live fetch succeeds.'
              : 'No analytics provider is configured. Traffic data is never estimated or fabricated; open Insights to configure a provider and check external/CSP requirements.',
          }),
          h('button', {
            class: 'ad-btn ghost small',
            type: 'button',
            text: 'Open Insights',
            onclick: () => {
              void openStudioModule('insights');
            },
          })
        );
      } catch {
        if (!analytics.card.isConnected) return;
        analytics.body.replaceChildren(
          h('p', { class: 'ad-dash-card-note', text: 'Analytics settings could not be read. Open Insights for details.' }),
          h('button', {
            class: 'ad-btn ghost small',
            type: 'button',
            text: 'Open Insights',
            onclick: () => {
              void openStudioModule('insights');
            },
          })
        );
      }
    })();
  }
}

async function loadDashboard(sequence: number): Promise<void> {
  setBusy(true);
  setStatus('idle', 'Loading dashboard from GitHub…');
  renderDashboardLoading();
  try {
    const client = requireClient();
    const [commits, snapshot] = await Promise.all([
      client.listCommits({ limit: 8 }),
      collectDashboardSnapshot(client),
    ]);
    if (sequence !== openSequence) return;
    const model = buildDashboardModel({
      contentRoot: state.config.contentRoot,
      siteBase: state.config.siteBase,
      projects: state.projects.map((project) => ({ slug: project.slug, name: project.name, accent: project.accent })),
      pages: snapshot.pages,
      imagePaths: snapshot.imagePaths,
      recentCommits: commits,
    });
    renderDashboard(model, new Date());
    setStatus('ok', 'Dashboard: ' + plural(model.totals.pages, 'page') + ' · ' + plural(model.health.errors, 'error') + ' · ' + plural(model.health.warnings, 'warning'));
  } catch (err) {
    if (sequence !== openSequence) return;
    const message = formatError(err);
    renderDashboardError(message);
    setStatus('err', 'Dashboard did not load: ' + message);
    toast('err', 'Dashboard did not load', message);
  } finally {
    if (sequence === openSequence) setBusy(false);
  }
}

function refreshDashboard(): void {
  if (state.page || state.busy) return;
  const sequence = ++openSequence;
  void loadDashboard(sequence);
}

async function openDashboard(): Promise<void> {
  if (!(await guardDirty())) return;
  destroyRuntime();
  closeMetadataPanel();
  state.project = null;
  state.site = false;
  state.page = null;
  state.pages = [];
  state.pagesLoading = false;
  state.projectsLoading = false;
  state.rail = 'projects';
  state.filter = '';
  state.pending.clear();
  state.imageCache.clear();
  state.imageDirCache.clear();
  resetProjectViewState();
  setRailOpen(false);
  renderRail();
  const sequence = ++openSequence;
  await loadDashboard(sequence);
}

/* ------------------------------------------------------------ page open */

let openSequence = 0;

async function openPage(
  path: string,
  options: { raw?: string; sha?: string | null; isNew?: boolean } = {}
): Promise<void> {
  if (!(await guardDirty())) return;
  const sequence = ++openSequence;
  destroyRuntime();
  closeMetadataPanel();
  setBusy(true);
  setStatus('idle', 'Opening ' + pageDisplayPath(path, state.config.contentRoot) + '…');
  if (options.raw === undefined) renderWorkspaceLoading('Opening ' + pageDisplayPath(path, state.config.contentRoot) + '…', 'editor');
  try {
    let raw = options.raw;
    let sha = options.sha ?? null;
    if (raw === undefined) {
      const client = requireClient();
      const file = await client.readText(path);
      if (sequence !== openSequence) return;
      if (!file) throw new Error('That page no longer exists on GitHub.');
      raw = file.text;
      sha = file.sha;
    }
    if (sequence !== openSequence) return;
    const snapshot = parsePage(raw);
    state.page = {
      path,
      sha: options.isNew ? null : sha,
      snapshot,
      meta: snapshot.meta,
      dirty: false,
      isNew: options.isNew === true,
      revision: 0,
      baseRaw: options.isNew ? '' : (raw ?? ''),
    };
    // Keep page.meta separate from snapshot.meta: serializePage compares the two
    // to decide whether frontmatter fields changed, so sharing one object would
    // hide title/description edits made directly in the editor.
    state.page.meta = { ...snapshot.meta };
    state.pending.clear();
    state.imageCache.clear();
    state.missingImages = [];
    state.projectView = 'pages';
    state.assetsSeq += 1;
    state.assetsLoading = false;
    // Look for a local draft for this exact page. Never apply it automatically:
    // the remote version loads first and the banner asks explicitly, flagging
    // when GitHub has moved on since the draft was written.
    const storage = draftStorageOrNull();
    const stored = storage ? readDraft(storage, state.config.repo, state.config.branch, path) : null;
    if (stored && storage) {
      if (draftIsRedundant(stored, raw ?? '')) {
        removeDraft(storage, state.config.repo, state.config.branch, path);
        state.availableDraft = null;
        setDraftUi('idle', 'No local draft', 'This page matches the loaded GitHub state.', false);
      } else {
        state.availableDraft = stored;
        const remoteChanged = draftHasRemoteChanges(stored, state.page.sha);
        setDraftUi(
          'warn',
          remoteChanged ? 'Remote changes detected' : 'Local draft available',
          remoteChanged
            ? 'A local draft from ' +
                formatDraftTime(stored.updatedAt) +
                ' exists, but GitHub has a newer version than the one it was based on. Compare and resolve it, or discard it explicitly.'
            : 'A local draft from ' +
                formatDraftTime(stored.updatedAt) +
                ' differs from the loaded page. Restore or discard it explicitly.',
          true
        );
      }
    } else {
      state.availableDraft = null;
      setDraftUi('idle', 'No local draft', 'This page matches the loaded GitHub state.', false);
    }
    if (!state.pages.some((entry) => entry.path === path)) {
      state.pages.push({ path, name: path.split('/').pop() ?? path, sha: sha ?? '' });
      state.pages.sort(byPath);
      renderRail();
    }
    state.mode = state.preferences.defaultEditorMode;
    state.projectView = 'pages';
    invalidateRepositoryCaches();
    if (!options.isNew) rememberRecentDocument(path);
    renderEditorWorkspace();
    setStatus('ok', 'Editing ' + pageDisplayPath(path, state.config.contentRoot));
  } catch (err) {
    if (sequence !== openSequence) return;
    renderWorkspaceEmpty(
      'Could not open the page',
      formatError(err),
      [
        h('button', {
          class: 'ad-btn small',
          type: 'button',
          text: 'Back to pages',
          onclick: () => {
            if (state.project) void openProject(state.project.slug);
            else void goProjects();
          },
        }),
      ]
    );
    setStatus('err', 'Could not open the page: ' + formatError(err));
    toast('err', 'Page did not open', formatError(err));
  } finally {
    if (sequence === openSequence) setBusy(false);
  }
}

/* --------------------------------------------------------- editor screen */

/* --------------------------------------------------------- editor actions */

async function listEditorAssets(page: OpenPage): Promise<EditorAsset[]> {
  const client = requireClient();
  const inventory = await collectAssetInventory(client, opsConfig(), state.project ? state.project.slug : null);
  return inventory.assets.map((asset) => ({
    path: asset.path,
    name: asset.name,
    src: assetSrcForPage(page.path, asset.path),
    url: assetThumbUrl(asset),
    directory: asset.directory,
    ...(typeof asset.size === 'number' ? { size: asset.size } : {}),
  }));
}

async function replaceEditorImage(page: OpenPage, src: string, file: File): Promise<{ src: string } | null> {
  if (state.page !== page) throw new Error('The open page changed while the image was being replaced. Try again.');
  const pending = state.pending.get(src);
  if (pending) {
    const existingExt = assetExtension(pending.repoPath);
    const expectedMime = mimeForAssetExtension(existingExt);
    const mime = (file.type || '').toLowerCase();
    const problem = validateImageFile(file);
    if (problem) throw new Error(problem);
    if (!expectedMime || expectedMime !== mime) {
      throw new Error('Choose a .' + existingExt + ' image to replace ' + pending.repoPath.slice(pending.repoPath.lastIndexOf('/') + 1) + '.');
    }
    const base64 = await readFileBase64(file);
    if (state.page !== page) throw new Error('The open page changed while the image was being replaced. Try again.');
    state.pending.set(src, {
      ...pending,
      base64,
      dataUrl: 'data:' + mime + ';base64,' + base64,
      mime,
      bytes: file.size,
    });
    window.dispatchEvent(new CustomEvent('vw:images-changed'));
    scheduleDraftSave();
    scheduleAnalysis(120);
    toast('ok', 'Staged image replaced', 'The replacement is staged locally and will be committed with the page.');
    return { src };
  }
  const repoPath = repoPathForAsset(page.path, src);
  if (!repoPath || !isAssetRepoPath(repoPath)) {
    throw new Error('Replacement is only available for repository images under images/ or staged uploads. Use Edit image to change a remote/public URL destination.');
  }
  const problem = validateImageFile(file);
  if (problem) throw new Error(problem);
  const base64 = await readFileBase64(file);
  const result = await replaceAsset(requireClient(), opsConfig(), {
    path: repoPath,
    name: file.name || repoPath.slice(repoPath.lastIndexOf('/') + 1),
    type: file.type,
    size: file.size,
    base64,
  });
  state.imageDirCache.clear();
  state.imageCache.clear();
  state.imageVersions.set(repoPath, (state.imageVersions.get(repoPath) ?? 0) + 1);
  window.dispatchEvent(new CustomEvent('vw:images-changed'));
  schedulePreview(0);
  const display = pageDisplayPath(repoPath, state.config.contentRoot);
  setStatus('ok', 'Replaced ' + display + ' on GitHub in one commit. The site updates after the next GitHub Pages build.', result.commitUrl);
  toast('ok', 'Image replaced', display + ' replaced in place (Phase 3 replace workflow); visible after the next Pages rebuild.', result.commitUrl);
  return { src };
}

function checkEditorLink(href: string, page: OpenPage): LinkFeedback | null {
  const check = checkLinkHref(href);
  if (!check.href) return { level: 'error', message: 'Unsafe link target: use http, https, mailto, tel or a relative path.' };
  const targetRoute = resolveInternalRoute(href, pageRoute(page.path, state.config.contentRoot), state.config.siteBase);
  if (!targetRoute) return null;
  const known = new Set<string>();
  for (const path of [...state.pages.map((entry) => entry.path), page.path]) {
    known.add(pageRoute(path, state.config.contentRoot).toLowerCase());
  }
  if (!known.has(targetRoute.toLowerCase())) {
    return {
      level: 'warn',
      message: 'Broken link warning: “' + href + '” does not resolve to a page in this project. It can still be inserted, but the dashboard health check will report it.',
    };
  }
  return null;
}

function applyEditorMeta(next: PageMeta): void {
  const page = state.page;
  if (!page) return;
  page.meta = { ...next };
  if (editorUi) {
    editorUi.title.value = next.title;
    editorUi.inspector?.syncMeta(page.meta);
  }
  markDirty();
  schedulePreview(0);
  toast('ok', 'Page details updated', 'Not committed yet. Save to write the frontmatter.');
}

function applyEditorYaml(frontmatter: string, page: OpenPage): PageMeta {
  if (state.page !== page) throw new Error('The open page changed while these details were being edited. Reopen the page and try again.');
  const problem = validateFrontmatterText(frontmatter);
  if (problem) throw new Error(problem);
  const clean = frontmatter.replace(/\r\n/g, '\n').replace(/\s+$/, '');
  let meta: PageMeta;
  try {
    meta = readMeta(clean);
  } catch (err) {
    throw new Error(formatError(err));
  }
  page.snapshot = { ...page.snapshot, frontmatter: clean, meta: { ...meta } };
  page.meta = { ...meta };
  if (editorUi) {
    editorUi.title.value = meta.title;
    editorUi.inspector?.syncFromPage(meta);
  }
  markDirty();
  schedulePreview(0);
  toast('ok', 'YAML frontmatter applied', 'Unknown keys and formatting are kept as typed. Not committed yet; Save to commit.');
  return meta;
}

/* ----------------------------------------------------------- source mode */

function applySourceBuffer(options: { silent?: boolean } = {}): boolean {
  const page = state.page;
  const ui = editorUi;
  if (!page || !ui?.sourceEditor) return false;
  const lf = ui.sourceEditor.getValue();
  const raw = toPageEol(lf, page.snapshot.eol);
  try {
    const parsed = parsePage(raw);
    page.snapshot = parsed;
    page.meta = { ...parsed.meta };
    state.runtime?.setDocument(parsed.document);
    state.runtime?.refreshImages();
    if (ui.title) ui.title.value = parsed.meta.title;
    ui.inspector?.syncFromPage(parsed.meta);
    ui.sourceEditor.setDiagnostic(null);
    state.missingImages = [];
    if (!options.silent) refreshEditorChrome();
    schedulePreview(0);
    scheduleAnalysis(0);
    return true;
  } catch (err) {
    const message = formatError(err);
    ui.sourceEditor.setDiagnostic('Source error: ' + message + ' Fix the highlighted source before switching modes or saving.');
    setStatus('err', 'Source error: ' + message);
    return false;
  }
}

function refreshSourceDiagnostics(): void {
  const page = state.page;
  const ui = editorUi;
  if (!page || !ui?.sourceEditor) return;
  try {
    const parsed = parsePage(toPageEol(ui.sourceEditor.getValue(), page.snapshot.eol));
    const blocking = validatePage(parsed.document, parsed.meta).filter((issue) => issue.level === 'error');
    if (blocking.length) {
      ui.sourceEditor.setDiagnostic('Validation: ' + blocking.map((issue) => issue.message).join(' '));
    } else {
      ui.sourceEditor.setDiagnostic(null);
    }
    scheduleAnalysis(0);
  } catch (err) {
    ui.sourceEditor.setDiagnostic('Source error: ' + formatError(err) + ' Fix the source before switching modes or saving.');
  }
}

function scheduleSourceDiagnostics(): void {
  const ui = editorUi;
  if (!ui) return;
  if (ui.sourceDiagnosticTimer !== null) window.clearTimeout(ui.sourceDiagnosticTimer);
  ui.sourceDiagnosticTimer = window.setTimeout(() => {
    if (!editorUi) return;
    editorUi.sourceDiagnosticTimer = null;
    refreshSourceDiagnostics();
  }, 260);
}

function syncModeUi(): void {
  const ui = editorUi;
  if (!ui) return;
  ui.area.dataset.mode = state.mode;
  for (const [name, button] of ui.modes) {
    const active = name === state.mode;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  ui.toolbar.hidden = state.mode !== 'edit';
  if (ui.toolbar.parentElement) ui.toolbar.parentElement.hidden = state.mode !== 'edit';
}

/* -------------------------------------------------------- draft recovery */

/** Load pending staged images stored in a draft into the live pending map. */
function setDraftPending(draft: LocalDraft): void {
  state.pending.clear();
  for (const entry of draft.pending) {
    if (!entry || typeof entry.src !== 'string' || typeof entry.repoPath !== 'string' || typeof entry.base64 !== 'string') continue;
    const mime =
      typeof entry.type === 'string' && entry.type
        ? entry.type
        : mimeForAssetExtension(assetExtension(entry.repoPath)) || 'image/png';
    state.pending.set(entry.src, {
      src: entry.src,
      repoPath: entry.repoPath,
      base64: entry.base64,
      dataUrl: 'data:' + mime + ';base64,' + entry.base64,
      mime,
      bytes: typeof entry.bytes === 'number' ? entry.bytes : 0,
      alt: typeof entry.alt === 'string' ? entry.alt : '',
      title: typeof entry.title === 'string' ? entry.title : null,
      caption: typeof entry.caption === 'string' ? entry.caption : null,
      width: typeof entry.width === 'number' ? entry.width : null,
    });
  }
}

/** Remove one draft from browser storage and detach it from the open banner. */
function removeAvailableDraft(draft: LocalDraft): void {
  cancelDraftTimer();
  const storage = draftStorageOrNull();
  if (storage) removeDraft(storage, state.config.repo, state.config.branch, draft.path);
  if (state.availableDraft === draft || (state.availableDraft && state.availableDraft.path === draft.path)) {
    state.availableDraft = null;
  }
}

/** Banner action: restore directly when the remote base is unchanged, else open conflict resolution. */
function restoreDraftOrResolve(): void {
  const page = state.page;
  const draft = state.availableDraft;
  if (!page || !draft || draft.path !== page.path) return;
  if (!draftHasRemoteChanges(draft, page.sha)) {
    restoreAvailableDraft();
    return;
  }
  openDraftConflictDialog(draft, page);
}

/** Resolve the original base content for a draft, falling back to the Git Blobs API for legacy drafts. */
async function resolveDraftBaseText(draft: LocalDraft): Promise<string | null> {
  if (typeof draft.baseContent === 'string') return draft.baseContent;
  if (draft.baseSha === null) return '';
  try {
    const client = requireClient();
    const base = await client.readBlobText(draft.baseSha);
    return typeof base === 'string' ? base : null;
  } catch {
    return null;
  }
}

/** Replace the loaded page/editor with the latest remote version (explicit "Use remote version"). */
function applyRemoteContentToPage(page: OpenPage, fresh: RepoText): void {
  const parsed = parsePage(fresh.text);
  if (state.page !== page) throw new Error('The open page changed while this dialog was open.');
  page.sha = fresh.sha;
  page.isNew = false;
  page.baseRaw = fresh.text;
  page.snapshot = parsed;
  page.meta = { ...parsed.meta };
  page.dirty = false;
  page.revision = 0;
  state.pending.clear();
  state.missingImages = [];
  state.runtime?.setDocument(parsed.document);
  state.runtime?.refreshImages();
  if (editorUi) {
    editorUi.title.value = parsed.meta.title;
    editorUi.inspector?.syncFromPage(parsed.meta);
    if (editorUi.sourceEditor) {
      editorUi.sourceEditor.setValue(fresh.text.replace(/\r\n/g, '\n'));
      if (state.mode === 'source') refreshSourceDiagnostics();
    }
  }
}

/**
 * Apply an explicitly resolved draft (Keep local version or merged result) against
 * the latest remote version. Parsing and validation run before any page state is
 * mutated so a bad merge never destroys the open page or the saved draft.
 */
function applyResolvedDraftContent(page: OpenPage, draft: LocalDraft, candidate: string, latest: RepoText): void {
  const { raw, parsed } = prepareResolvedDraftContent(candidate, latest.text, page.snapshot.eol);
  if (state.page !== page) throw new Error('The open page changed while this dialog was open.');
  page.sha = latest.sha;
  page.isNew = false;
  page.baseRaw = latest.text;
  page.snapshot = parsed;
  page.meta = { ...parsed.meta };
  setDraftPending(draft);
  state.missingImages = [];
  state.runtime?.setDocument(parsed.document);
  state.runtime?.refreshImages();
  if (editorUi) {
    editorUi.title.value = parsed.meta.title;
    editorUi.inspector?.syncFromPage(parsed.meta);
    if (editorUi.sourceEditor) {
      editorUi.sourceEditor.setValue(raw.replace(/\r\n/g, '\n'));
      if (state.mode === 'source') refreshSourceDiagnostics();
    }
  }
  state.availableDraft = null;
  page.dirty = true;
  page.revision += 1;
  setDraftUi(
    'warn',
    'Resolved draft applied',
    'Resolved draft applied over remote ' +
      latest.sha.slice(0, 7) +
      ' at ' +
      formatDraftTime(Date.now()) +
      '. Stored in this browser and not committed yet; Save to commit to GitHub.',
    true
  );
  // The original draft stays in storage until this write succeeds; from here on
  // the resolved content and latest remote base are preserved as the draft.
  saveDraftNow('auto');
  refreshEditorChrome();
  renderDraftBanner();
  schedulePreview(0);
  scheduleAnalysis(0);
  toast(
    'ok',
    'Resolved draft applied',
    'The resolved draft is in the editor and saved as a local draft. Nothing is committed until Save.'
  );
}

function openDraftConflictDialog(initialDraft: LocalDraft, page: OpenPage): void {
  if (state.busy) return;
  const bodyHost = h('div', { class: 'ad-conflict-host' });
  const footerHost = h('div', { class: 'ad-conflict-footer' });
  footerHost.style.width = '100%';
  let view: DraftConflictView | null = null;
  let latestRemote: RepoText | null = null;
  let destroyed = false;
  let resolving = false;
  let loadSeq = 0;
  const handle = openDialog({
    title: 'Resolve local draft changes',
    subtitle: pageDisplayPath(page.path, state.config.contentRoot),
    body: bodyHost,
    footer: footerHost,
    dialogClass: 'ad-conflict-dialog',
    testId: 'draft-conflict-dialog',
    onClose: () => {
      destroyed = true;
      loadSeq += 1;
    },
  });

  const showCancelFooter = (): void => {
    footerHost.replaceChildren(
      h('button', {
        class: 'ad-btn ghost',
        type: 'button',
        text: 'Cancel',
        'data-testid': 'conflict-cancel',
        onclick: () => handle.close(),
      })
    );
  };

  const showLoading = (message: string): void => {
    showCancelFooter();
    bodyHost.replaceChildren(skeletonState({ text: message, testid: 'conflict-loading', variant: 'compare' }));
  };

  const showLoadError = (message: string): void => {
    const retry = h('button', {
      class: 'ad-btn primary',
      type: 'button',
      text: 'Retry',
      'data-testid': 'conflict-retry',
      onclick: () => {
        void load();
      },
    });
    const cancel = h('button', {
      class: 'ad-btn ghost',
      type: 'button',
      text: 'Cancel',
      'data-testid': 'conflict-cancel',
      onclick: () => handle.close(),
    });
    footerHost.replaceChildren(cancel, h('span', { class: 'ad-spacer' }), retry);
    bodyHost.replaceChildren(
      h(
        'div',
        { class: 'ad-conflict-error-state', 'data-testid': 'conflict-load-error', role: 'alert' },
        h('p', { class: 'ad-error', text: message }),
        h('p', {
          class: 'ad-hint',
          text: 'Your local draft and any staged images have been kept in this browser. Nothing was changed on GitHub.',
        })
      )
    );
  };

  const buildModel = (baseText: string | null, remote: RepoText): DraftConflictModel =>
    buildDraftConflictModel(initialDraft, remote.text, remote.sha, baseText, formatDraftTime(initialDraft.updatedAt));

  const applyRemote = async (): Promise<void> => {
    if (!latestRemote) throw new Error('The latest GitHub version has not been loaded yet. Retry the comparison.');
    applyRemoteContentToPage(page, latestRemote);
    removeAvailableDraft(initialDraft);
    setDraftUi(
      'idle',
      'Using remote version',
      'Local draft discarded from this browser; the latest GitHub version is open. Nothing was committed.',
      false
    );
    renderDraftBanner();
    refreshEditorChrome();
    schedulePreview(0);
    scheduleAnalysis(0);
    handle.close();
    const staged = initialDraft.pending.length
      ? ' and ' + plural(initialDraft.pending.length, 'staged image')
      : '';
    toast('ok', 'Using latest GitHub version', 'Local draft' + staged + ' discarded from this browser. Nothing on GitHub changed.');
  };

  async function routeResolve(kind: 'remote' | 'local' | 'merge', text?: string): Promise<void> {
    if (resolving || destroyed) return;
    resolving = true;
    let comparisonRefreshed = false;
    handle.setBusy(true);
    view?.setError('');
    try {
      const client = requireClient();
      if (state.page !== page) throw new Error('The open page changed while this dialog was open.');
      const fresh = await client.readText(page.path);
      if (destroyed) return;
      if (!fresh) {
        throw new Error('This page no longer exists on GitHub. The local draft was kept in this browser.');
      }
      if (!latestRemote || fresh.sha !== latestRemote.sha) {
        latestRemote = fresh;
        comparisonRefreshed = true;
        const nextModel = buildModel(baseText, fresh);
        view?.setModel(
          nextModel,
          'GitHub changed again while you were resolving. The comparison has been refreshed against the newest remote version; review the changes and resolve them again. Nothing was applied.'
        );
        toast('warn', 'Remote changed again', 'Comparison refreshed. Your local draft is unchanged; review and resolve again before applying.');
        return;
      }
      if (kind === 'remote') {
        await applyRemote();
        return;
      }
      const candidate = kind === 'local' ? initialDraft.content : text ?? '';
      applyResolvedDraftContent(page, initialDraft, candidate, fresh);
      handle.close();
    } catch (err) {
      if (destroyed) return;
      const message = formatError(err);
      if (view) view.setError(message);
      else toast('err', 'Draft conflict could not be resolved', message);
      setStatus('err', message);
    } finally {
      resolving = false;
      if (!destroyed) {
        handle.setBusy(false);
        // setBusy(false) restores the pre-request disabled state; after a
        // refreshed comparison the reset conflict choices must win.
        if (comparisonRefreshed) view?.refreshControls();
      }
    }
  }

  let baseText: string | null = null;
  const mountConflict = (base: string | null, remote: RepoText, notice?: string): void => {
    baseText = base;
    latestRemote = remote;
    const model = buildModel(base, remote);
    const viewRef = createDraftConflictView(model, {
      onCancel: () => handle.close(),
      onUseRemote: () => {
        if (resolving) return;
        void (async () => {
          const staged = initialDraft.pending.length
            ? ' and ' + plural(initialDraft.pending.length, 'staged image')
            : '';
          const confirmed = await confirmDialog({
            title: 'Use latest GitHub version?',
            message: 'Discard the local draft for “' + pageDisplayPath(page.path, state.config.contentRoot) + '” from this browser?',
            detail:
              'The local draft' +
              staged +
              ' will be deleted from this browser and the latest GitHub version will be shown. Nothing on GitHub is deleted or changed.',
            confirmLabel: 'Discard draft and use remote',
            danger: true,
          });
          if (!confirmed || destroyed) return;
          await routeResolve('remote');
        })();
      },
      onKeepLocal: () => {
        void routeResolve('local');
      },
      onApplyMerge: (merged) => {
        void routeResolve('merge', merged);
      },
    });
    view = viewRef;
    bodyHost.replaceChildren(viewRef.body);
    footerHost.replaceChildren(viewRef.footer);
    if (notice) viewRef.setModel(model, notice);
  };

  async function load(notice?: string): Promise<void> {
    if (destroyed) return;
    const token = ++loadSeq;
    showLoading('Checking the latest GitHub version…');
    try {
      const client = requireClient();
      const latest = await client.readText(page.path);
      if (destroyed || token !== loadSeq) return;
      if (state.page !== page) {
        handle.close();
        return;
      }
      if (!latest) {
        showLoadError('This page no longer exists on GitHub. The local draft has been kept in this browser.');
        return;
      }
      if (!draftHasRemoteChanges(initialDraft, latest.sha)) {
        // The remote base is unchanged after all (or was reverted): restore directly.
        page.sha = latest.sha;
        page.baseRaw = latest.text;
        handle.close();
        restoreAvailableDraft();
        return;
      }
      const base = await resolveDraftBaseText(initialDraft);
      if (destroyed || token !== loadSeq) return;
      mountConflict(base, latest, notice);
    } catch (err) {
      if (destroyed || token !== loadSeq) return;
      showLoadError(formatError(err));
    }
  }

  void load();
}

function restoreAvailableDraft(): void {
  const page = state.page;
  const draft = state.availableDraft;
  const ui = editorUi;
  if (!page || !draft || !ui || draft.path !== page.path) return;
  try {
    const parsed = parsePage(draft.content);
    page.snapshot = parsed;
    page.meta = { ...parsed.meta };
    setDraftPending(draft);
    state.runtime?.setDocument(parsed.document);
    state.runtime?.refreshImages();
    if (ui.title) ui.title.value = parsed.meta.title;
    ui.inspector?.syncFromPage(parsed.meta);
    if (ui.sourceEditor) {
      ui.sourceEditor.setValue(draft.content.replace(/\r\n/g, '\n'));
      if (state.mode === 'source') refreshSourceDiagnostics();
    }
    state.availableDraft = null;
    state.missingImages = [];
    page.dirty = true;
    page.revision += 1;
    setDraftUi(
      'warn',
      'Draft restored',
      'Local draft restored from ' +
        formatDraftTime(draft.updatedAt) +
        '. It is not committed yet; Save to commit it to GitHub.',
      true
    );
    // Keep the restored draft recoverable if the tab crashes before the next autosave.
    scheduleDraftSave(900);
    refreshEditorChrome();
    renderDraftBanner();
    schedulePreview(0);
    scheduleAnalysis(0);
    toast('ok', 'Draft restored', 'Restored the local draft. It is not committed until you save and commit.');
  } catch (err) {
    toast('err', 'Draft could not be restored', formatError(err));
    setStatus('err', 'Draft could not be restored: ' + formatError(err));
  }
}

function discardAvailableDraft(): void {
  const draft = state.availableDraft;
  if (!draft) return;
  void (async () => {
    const confirmed = await confirmDialog({
      title: 'Discard local draft?',
      message: 'Delete the local draft for “' + pageDisplayPath(draft.path, state.config.contentRoot) + '” from this browser?',
      detail: 'The loaded GitHub version stays open. Nothing on GitHub changes.',
      confirmLabel: 'Discard draft',
      danger: true,
    });
    if (!confirmed) return;
    const storage = draftStorageOrNull();
    if (storage) removeDraft(storage, state.config.repo, state.config.branch, draft.path);
    if (state.availableDraft === draft) state.availableDraft = null;
    setDraftUi('idle', 'Local draft discarded', 'The loaded GitHub version remains open.', false);
    renderDraftBanner();
    scheduleAnalysis(60);
    toast('ok', 'Local draft discarded', 'Kept the version loaded from GitHub.');
  })();
}

async function discardLocalChanges(): Promise<void> {
  const page = state.page;
  if (!page) return;
  const confirmed = await confirmDialog({
    title: 'Discard local changes and reload?',
    message: 'Discard the local draft and reload “' + pageDisplayPath(page.path, state.config.contentRoot) + '” from GitHub?',
    detail:
      'Unsaved edits and staged images in this tab are discarded, the local draft is removed, and the latest committed version is opened. Nothing is deleted on GitHub.',
    confirmLabel: 'Discard and reload',
    danger: true,
  });
  if (!confirmed) return;
  cancelDraftTimer();
  discardDraftForPage(page.path);
  if (page.isNew) {
    destroyRuntime();
    closeMetadataPanel();
    state.page = null;
    state.pending.clear();
    state.availableDraft = null;
    setDraftUi('idle', 'Local changes discarded', 'The uncommitted new page was discarded; nothing was written to GitHub.', false);
    if (state.project) await loadPages();
    else renderWorkspaceEmpty('Site home', 'Choose a page in the rail.', []);
    return;
  }
  await reloadPageFromGitHub(page.path);
}

/* --------------------------------------------------------- editor screen */

function renderEditorWorkspace(): void {
  const page = state.page;
  const workspace = maybe('workspace');
  if (!page || !workspace) return;

  destroyStudio();
  destroyRuntime();
  const display = pageDisplayPath(page.path, state.config.contentRoot);
  const live = page.isNew ? null : liveUrlForPage(page.path, state.config.contentRoot, state.config.siteBase);

  const title = h('input', {
    class: 'ad-title-input',
    type: 'text',
    value: page.meta.title,
    placeholder: 'Page title',
    autocomplete: 'off',
    spellcheck: 'false',
    'data-testid': 'page-title',
    'aria-label': 'Page title',
    oninput: () => {
      if (!state.page) return;
      state.page.meta.title = title.value;
      editorUi?.inspector?.syncMeta(state.page.meta);
      markDirty();
    },
  });

  const badge = h('span', {
    class: 'ad-badge' + (page.isNew ? ' is-new' : ''),
    text: page.isNew ? 'New page' : 'Copies GitHub',
  });
  const pathLabel = h('span', { class: 'ad-path', text: display, title: page.path });
  const liveLink =
    live && isHttpUrl(live)
      ? h('a', {
          class: 'ad-btn ghost small ad-live-link',
          href: live,
          target: '_blank',
          rel: 'noreferrer',
          text: 'View live',
        })
      : null;

  const modes = new Map<EditorMode, HTMLButtonElement>();
  const segment = h('div', { class: 'ad-segment', role: 'group', 'aria-label': 'Editor mode' });
  for (const [mode, label, testid, tip] of [
    ['edit', 'Visual', 'mode-edit', 'Visual rich-text editor'],
    ['source', 'Source', 'mode-source', 'Markdown/MDX source editor'],
    ['preview', 'Preview', 'mode-preview', 'Readable Starlight-like preview'],
  ] as const) {
    const button = h('button', {
      class: 'ad-seg' + (state.mode === mode ? ' is-active' : ''),
      type: 'button',
      text: label,
      title: tip,
      'data-testid': testid,
      'aria-pressed': state.mode === mode ? 'true' : 'false',
      onclick: () => setMode(mode),
    });
    modes.set(mode, button);
    segment.append(button);
  }

  const outlineButton = h('button', {
    class: 'ad-btn ghost small ad-panel-toggle',
    type: 'button',
    title: 'Toggle document outline sidebar',
    'data-testid': 'outline-toggle',
    'aria-pressed': state.outlineOpen ? 'true' : 'false',
    onclick: () => {
      state.outlineOpen = !state.outlineOpen;
      updateWorkspacePanels();
      if (state.outlineOpen) scheduleOutlineActive();
    },
  });
  outlineButton.innerHTML = iconSvg('outline') + '<span>Outline</span>';
  const inspectorButton = h('button', {
    class: 'ad-btn ghost small ad-panel-toggle',
    type: 'button',
    title: 'Toggle document inspector sidebar',
    'data-testid': 'inspector-toggle',
    'aria-pressed': state.inspectorOpen ? 'true' : 'false',
    onclick: () => {
      state.inspectorOpen = !state.inspectorOpen;
      updateWorkspacePanels();
      if (state.inspectorOpen) scheduleAnalysis(0);
    },
  });
  inspectorButton.innerHTML = iconSvg('inspector') + '<span>Inspector</span>';

  const details = h('button', {
    class: 'ad-btn ghost small',
    type: 'button',
    text: 'Details',
    title: 'Open frontmatter inspector (form + YAML)',
    'data-testid': 'metadata-button',
    onclick: () => openMetadataPanel(),
  });
  const source = h('button', {
    class: 'ad-btn ghost small',
    type: 'button',
    text: 'Full source',
    title: 'Edit the complete Markdown/MDX source (frontmatter + body) in a dialog',
    'data-testid': 'source-button',
    onclick: () => openSourceDialog(),
  });
  const historyButton = h('button', {
    class: 'ad-btn ghost small',
    type: 'button',
    text: 'History',
    title: 'View revision history, compare revisions and restore this page',
    'data-testid': 'page-history',
    onclick: () => {
      void openStudioModule('history', { path: page.path });
    },
  });
  const move = h('button', {
    class: 'ad-btn ghost small',
    type: 'button',
    text: 'Move',
    'data-testid': 'page-move',
    title: 'Rename or move this page',
    onclick: () => {
      if (pageReadyForOperation()) openMoveDialog([page.path]);
    },
  });
  const duplicate = h('button', {
    class: 'ad-btn ghost small',
    type: 'button',
    text: 'Duplicate',
    'data-testid': 'page-duplicate',
    title: 'Duplicate this page',
    onclick: () => {
      if (pageReadyForOperation()) openDuplicateDialog([page.path]);
    },
  });
  const remove = h('button', {
    class: 'ad-btn ghost small',
    type: 'button',
    text: 'Delete',
    'data-testid': 'page-delete',
    title: 'Delete this page',
    onclick: () => {
      if (pageReadyForOperation()) openDeleteDialog([page.path]);
    },
  });
  const save = h('button', {
    class: 'ad-btn primary small',
    type: 'button',
    text: 'Save',
    title: 'Review and commit to GitHub (Ctrl+S also saves the local draft)',
    'data-testid': 'save-button',
    onclick: () => {
      openReview();
    },
  });

  const head = h(
    'header',
    { class: 'ad-page-head' },
    h('div', { class: 'ad-page-meta-row' }, pathLabel, badge, liveLink),
    title,
    h(
      'div',
      { class: 'ad-page-tools' },
      segment,
      h('span', { class: 'ad-spacer' }),
      outlineButton,
      inspectorButton,
      details,
      source,
      historyButton,
      move,
      duplicate,
      remove,
      save
    )
  );

  /* ----------------------------------------------------------- panels */
  const outlineHead = h(
    'div',
    { class: 'ad-side-head' },
    h('span', { class: 'ad-side-title', text: 'Outline' }),
    h('span', { class: 'ad-side-hint', text: 'Headings' }),
    h('button', {
      class: 'ad-x',
      type: 'button',
      text: '‹',
      title: 'Collapse outline',
      'aria-label': 'Collapse outline',
      'data-testid': 'outline-collapse',
      onclick: () => {
        state.outlineOpen = false;
        updateWorkspacePanels();
      },
    })
  );
  const outlineScroll = h('div', { class: 'ad-side-scroll' });
  const outlinePanel = h(
    'aside',
    { class: 'ad-outline-panel', 'data-testid': 'outline-panel', 'aria-label': 'Document outline' },
    outlineHead,
    outlineScroll
  );

  const inspectorHead = h(
    'div',
    { class: 'ad-side-head' },
    h('span', { class: 'ad-side-title', text: 'Inspector' }),
    h('span', { class: 'ad-side-hint', text: 'Document' }),
    h('button', {
      class: 'ad-x',
      type: 'button',
      text: '›',
      title: 'Collapse inspector',
      'aria-label': 'Collapse inspector',
      'data-testid': 'inspector-collapse',
      onclick: () => {
        state.inspectorOpen = false;
        updateWorkspacePanels();
      },
    })
  );
  const inspectorScroll = h('div', { class: 'ad-side-scroll' });
  const inspectorPanel = h(
    'aside',
    { class: 'ad-inspector-panel', 'data-testid': 'inspector-panel', 'aria-label': 'Document inspector' },
    inspectorHead,
    inspectorScroll
  );

  const toolbar = h('div', { class: 'ad-toolbar' });
  const toolbarHost = h('div', { class: 'ad-toolbar-host' }, toolbar);
  const mount = h('div', { class: 'ad-editor-mount', 'data-testid': 'editor-mount' });
  const editorShell = h('div', { class: 'ad-editor-shell' }, mount);
  const sourceHost = h('div', { class: 'ad-source-host', 'data-testid': 'source-host' });
  const preview = h('iframe', {
    class: 'ad-preview-frame',
    title: 'Page preview',
    sandbox: '',
    'data-testid': 'preview-frame',
  });
  const previewPane = h(
    'div',
    { class: 'ad-preview-pane' },
    h(
      'div',
      { class: 'ad-preview-bar' },
      h('span', { text: 'Preview' }),
      h('span', { class: 'ad-spacer' }),
      h('span', {
        title: PREVIEW_ACCURACY_NOTE,
        text: 'Approximate preview · MDX not rendered · production build is authoritative',
      })
    ),
    preview
  );
  const area = h(
    'div',
    { class: 'ad-editor-area', 'data-mode': state.mode },
    toolbarHost,
    editorShell,
    sourceHost,
    previewPane
  );
  const dirty = h('span', { class: 'ad-dirty', 'data-testid': 'dirty-indicator', text: 'Saved' });
  const words = h('span', { class: 'ad-words', 'data-testid': 'word-count' });
  const reading = h('span', { class: 'ad-words ad-reading', 'data-testid': 'reading-time' });
  const draftIndicator = h('span', { class: 'ad-draft-indicator', 'data-testid': 'draft-indicator' });
  const status = h('span', { class: 'ad-status-msg', 'data-testid': 'status' });
  const shortcutsButton = h('button', {
    class: 'ad-btn ghost small ad-status-btn',
    type: 'button',
    text: 'Shortcuts',
    title: 'Keyboard shortcut reference',
    'data-testid': 'shortcuts-button',
    onclick: () => openShortcutsDialog(),
  });
  const statusbar = h(
    'div',
    { class: 'ad-statusbar' },
    dirty,
    words,
    reading,
    draftIndicator,
    status,
    h('span', { class: 'ad-spacer' }),
    shortcutsButton
  );

  const editorBody = h(
    'div',
    { class: 'ad-editor-body', 'data-outline': 'open', 'data-inspector': 'open' },
    outlinePanel,
    h('div', { class: 'ad-editor-main' }, toolbarHost, area, statusbar),
    inspectorPanel
  );
  const draftBannerHost = h('div', { class: 'ad-draft-banner-host', 'data-testid': 'draft-banner-host', hidden: true });
  const pageRoot = h('div', { class: 'ad-page ad-page-workspace', 'data-testid': 'editor-workspace' }, head, draftBannerHost, editorBody);
  workspace.replaceChildren(pageRoot);

  /* ---------------------------------------------------- controllers + ui */
  const ui: EditorUi = {
    title,
    path: pathLabel,
    badge,
    area,
    toolbar,
    mount,
    preview,
    dirty,
    words,
    save,
    details,
    source,
    modes,
    pageRoot,
    editorBody,
    outlinePanel,
    inspectorPanel,
    outlineButton,
    inspectorButton,
    outline: null,
    inspector: null,
    sourceEditor: null,
    draftIndicator,
    draftBannerHost,
    sourceDiagnosticTimer: null,
    selectionTimer: null,
    headings: [],
    sourceHeadingLines: [],
    activeHeading: null,
    reading,
    selectionCleanup: null,
  };
  editorUi = ui;

  const outline = createOutline({ onSelect: (heading) => focusOutlineHeading(heading) });
  ui.outline = outline;
  outlineScroll.append(outline.element);

  const inspector = createInspector(page.meta, {
    getFrontmatterState: () => {
      const current = state.page ?? page;
      return { frontmatter: current.snapshot.frontmatter, snapshotMeta: current.snapshot.meta, meta: current.meta };
    },
    onApplyMeta: (next) => applyEditorMeta(next),
    onApplyYaml: (frontmatter) => applyEditorYaml(frontmatter, state.page ?? page),
    onDiscardDraft: () => {
      void discardLocalChanges();
    },
    onSaveDraft: () => manualSaveDraft(),
  });
  ui.inspector = inspector;
  inspectorScroll.append(inspector.element);

  /* ------------------------------------------------------------- runtime */
  try {
    const runtime = createEditorRuntime({
      mount,
      toolbar,
      document: page.snapshot.document,
      resolveImage,
      uploadImage,
      onEditRawBlock: (position, node) => openRawBlockDialog(position, node),
      onChange: () => markDirty(),
      internalLinks: buildInternalLinks(),
      listAssets: () => listEditorAssets(page),
      replaceImage: (src, file) => replaceEditorImage(page, src, file),
      checkLink: (href) => checkEditorLink(href, page),
      onOpenPage: (path) => {
        void openPage(path);
      },
    });
    state.runtime = runtime;
    runtime.setInternalLinks(buildInternalLinks());
    const onSelection = (): void => scheduleOutlineActive();
    runtime.editor.on('selectionUpdate', onSelection);
    ui.selectionCleanup = () => runtime.editor.off('selectionUpdate', onSelection);
  } catch (err) {
    mount.replaceChildren(
      h('div', {
        class: 'ad-editor-error',
        text:
          'The visual editor could not start for this page. Use the Source mode or Full source to edit the Markdown directly. ' +
          formatError(err),
      })
    );
    setStatus('err', 'The visual editor could not start: ' + formatError(err));
  }

  /* -------------------------------------------------------- source editor */
  const initialSource = currentPageSource().replace(/\r\n/g, '\n');
  const sourceEditor = createSourceEditor(sourceHost, {
    value: initialSource,
    onChange: () => {
      markDirty();
      scheduleSourceDiagnostics();
      scheduleOutlineActive();
    },
    onCursor: () => {
      if (state.mode !== 'source') return;
      scheduleOutlineActive();
    },
  });
  ui.sourceEditor = sourceEditor;

  renderDraftBanner();
  updateWorkspacePanels();
  refreshEditorChrome();
  setMode(state.mode, false, true);
  runAnalysis();
  setBusy(false);
  if (state.mode === 'preview') schedulePreview(0);
}

function setMode(next: EditorMode, focus = true, force = false): void {
  const page = state.page;
  if (!page) {
    state.mode = next;
    return;
  }
  const ui = editorUi;
  if (!force && next === state.mode) {
    syncModeUi();
    return;
  }
  // Leaving source: parse the buffer first. A malformed source keeps the
  // editor in source mode with the error shown instead of discarding edits.
  if (state.mode === 'source' && next !== 'source') {
    if (!applySourceBuffer({ silent: true })) return;
  }
  if (next === 'source' && ui) {
    if (state.mode !== 'source' || force) {
      const source = currentPageSource().replace(/\r\n/g, '\n');
      if (ui.sourceEditor && ui.sourceEditor.getValue() !== source) ui.sourceEditor.setValue(source);
    }
  }
  state.mode = next;
  syncModeUi();
  if (!ui) return;
  if (next !== 'edit') state.runtime?.dismissOverlays?.();
  if (next === 'preview') {
    renderPreview();
  } else if (next === 'source') {
    refreshSourceDiagnostics();
    scheduleOutlineActive();
    if (focus) {
      window.setTimeout(() => {
        if (state.mode === 'source') editorUi?.sourceEditor?.focus();
      }, 0);
    }
  } else if (next === 'edit') {
    state.runtime?.setInternalLinks(buildInternalLinks());
    state.runtime?.refreshImages();
    refreshEditorChrome();
    scheduleAnalysis(0);
    if (focus) {
      window.setTimeout(() => {
        if (state.mode === 'edit') state.runtime?.focus();
      }, 0);
    }
  }
  ui.outline?.update(ui.headings, ui.activeHeading);
}

/* ------------------------------------------------------------ new page */

function slugFromTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

function openNewPageDialog(): void {
  const project = state.project;
  if (!project) {
    toast('warn', 'Pick a project first', 'New pages are created inside a project.');
    return;
  }
  const titleInput = h('input', {
    class: 'ad-input',
    type: 'text',
    autocomplete: 'off',
    placeholder: 'Saving and loading',
    'data-testid': 'new-page-title',
    'aria-label': 'Page title',
  });
  const pathInput = h('input', {
    class: 'ad-input',
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'guides/saving.mdx',
    'data-testid': 'new-page-path',
    'aria-label': 'File path',
  });
  const description = h('textarea', {
    class: 'ad-textarea',
    rows: 2,
    placeholder: 'Optional one-line description.',
    'aria-label': 'Description',
  });
  const error = h('p', { class: 'ad-error', role: 'alert' });
  let touchedPath = false;
  pathInput.addEventListener('input', () => {
    touchedPath = true;
  });
  titleInput.addEventListener('input', () => {
    if (!touchedPath) pathInput.value = slugFromTitle(titleInput.value);
  });

  const body = h(
    'div',
    {},
    h('div', { class: 'ad-fields' }, h('label', { class: 'ad-field full' }, h('span', { text: 'Title' }), titleInput)),
    h(
      'label',
      { class: 'ad-field full' },
      h('span', { text: 'File path' }),
      pathInput,
      h('span', {
        class: 'ad-hint',
        text:
          'Relative to ' +
          project.slug +
          '/. .mdx is added automatically. The page is committed when you save it, and appears on the live site only after the next GitHub Pages rebuild finishes.',
      })
    ),
    h('label', { class: 'ad-field full' }, h('span', { text: 'Description' }), description),
    error
  );
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '0.8rem';

  const cancel = h('button', { class: 'ad-btn ghost', type: 'button', text: 'Cancel', onclick: () => handle.close() });
  const create = h('button', {
    class: 'ad-btn primary',
    type: 'button',
    text: 'Create page',
    'data-testid': 'new-page-submit',
  });
  const footer = h('div', { class: 'ad-row' });
  footer.style.width = '100%';
  footer.append(h('span', { class: 'ad-spacer' }), cancel, create);

  const handle = openDialog({ title: 'New page', subtitle: project.name, body, footer, dialogClass: 'ad-new-page-dialog' });

  create.addEventListener('click', () => {
    void (async () => {
      error.textContent = '';
      const pageTitle = titleInput.value.trim();
      if (!pageTitle) {
        error.textContent = 'A page needs a title.';
        return;
      }
      const normalized = normalizePageRelPath(pathInput.value.trim() || slugFromTitle(pageTitle));
      if (!normalized.ok) {
        error.textContent = normalized.error;
        return;
      }
      const fullPath = pagePathInProject(state.config.contentRoot, project.slug, normalized.rel);
      const frontmatter = createFrontmatter({
        title: pageTitle,
        description: description.value.trim(),
        sidebarLabel: '',
        sidebarOrder: null,
      });
      const raw = joinPage(frontmatter, '', { eol: 'lf', bom: false });
      handle.setBusy(true);
      create.textContent = 'Checking GitHub…';
      const reset = (): void => {
        handle.setBusy(false);
        create.textContent = 'Create page';
      };
      try {
        const client = requireClient();
        // The local list can be stale: check the candidate path and route
        // against a fresh remote page listing before opening the editor.
        const fresh = await listContentPages(client, state.config.contentRoot);
        const collision = findPageCollision(fresh, fullPath, state.config.contentRoot);
        if (collision) {
          reset();
          error.textContent = collision;
          return;
        }
        const existing = await client.readText(fullPath);
        if (existing) {
          reset();
          error.textContent =
            'A file already exists at ' + pageDisplayPath(fullPath, state.config.contentRoot) + ' on GitHub.';
          return;
        }
      } catch (err) {
        reset();
        error.textContent = formatError(err);
        return;
      }
      handle.close();
      await openPage(fullPath, { raw, isNew: true });
    })();
  });
  titleInput.focus();
}

/* --------------------------------------------------------------- source */

function currentPageSource(): string {
  const page = state.page;
  if (!page) return '';
  if (state.mode === 'source' && editorUi?.sourceEditor) {
    return toPageEol(editorUi.sourceEditor.getValue(), page.snapshot.eol);
  }
  if (!state.runtime) return page.snapshot.raw;
  try {
    return serializePage({ snapshot: page.snapshot, document: state.runtime.getDocument(), meta: page.meta });
  } catch {
    return page.snapshot.raw;
  }
}

function openSourceDialog(): void {
  const page = state.page;
  if (!page) return;
  const expectedSha = page.sha;
  const initialSource = currentPageSource();
  const textarea = h('textarea', {
    class: 'ad-textarea ad-source-textarea',
    spellcheck: 'false',
    'data-testid': 'source-textarea',
    'aria-label': 'Page Markdown source',
    value: initialSource,
  });
  const error = h('p', { class: 'ad-error', role: 'alert' });
  const meta = h('span', { class: 'ad-source-dialog-meta', 'data-testid': 'source-dialog-meta' });
  const syncMeta = (): void => {
    meta.textContent = textarea.value.split('\n').length + ' lines · ' + textarea.value.length + ' characters';
  };
  textarea.addEventListener('input', syncMeta);
  syncMeta();
  const body = h(
    'div',
    { class: 'ad-source-dialog-body' },
    h(
      'div',
      { class: 'ad-source-dialog-bar' },
      h('p', {
        class: 'ad-hint',
        text: 'Edit the complete page source — YAML frontmatter and Markdown/MDX body. Apply reparses it into the open page; Cancel discards changes.',
      }),
      meta
    ),
    textarea,
    error
  );
  const cancel = h('button', { class: 'ad-btn ghost', type: 'button', text: 'Cancel', onclick: () => handle.close() });
  const apply = h('button', {
    class: 'ad-btn primary',
    type: 'button',
    text: 'Apply source',
    'data-testid': 'source-apply',
  });
  const footer = h('div', { class: 'ad-row' });
  footer.style.width = '100%';
  footer.append(h('span', { class: 'ad-spacer' }), cancel, apply);
  const handle = openDialog({
    title: 'Full page source',
    subtitle: pageDisplayPath(page.path, state.config.contentRoot),
    body,
    footer,
    dialogClass: 'ad-source-dialog',
    beforeClose: async () => {
      if (textarea.value.replace(/\r\n/g, '\n') === initialSource.replace(/\r\n/g, '\n')) return true;
      return confirmDialog({
        title: 'Discard source edits?',
        message: 'The Markdown source in this dialog has not been applied.',
        detail: 'Closing now discards what you typed here. The page itself is unchanged.',
        confirmLabel: 'Discard source edits',
        danger: true,
      });
    },
  });
  textarea.setSelectionRange(0, 0);
  textarea.scrollTop = 0;
  apply.addEventListener('click', () => {
    error.textContent = '';
    if (state.page !== page || page.sha !== expectedSha) {
      error.textContent = 'The open page changed while this dialog was open. Close it, reopen Full source, and try again.';
      return;
    }
    try {
      const raw = toPageEol(textarea.value, page.snapshot.eol);
      const parsed = parsePage(raw);
      page.snapshot = parsed;
      page.meta = { ...parsed.meta };
      state.runtime?.setDocument(parsed.document);
      if (editorUi) {
        editorUi.title.value = parsed.meta.title;
        editorUi.inspector?.syncFromPage(parsed.meta);
        editorUi.sourceEditor?.setValue(raw.replace(/\r\n/g, '\n'));
        if (state.mode === 'source') refreshSourceDiagnostics();
      }
      state.missingImages = [];
      if (state.mode === 'source' || state.mode === 'edit') state.runtime?.refreshImages();
      markDirty();
      handle.close();
      schedulePreview(0);
      scheduleAnalysis(0);
      renderDraftBanner();
    } catch (err) {
      error.textContent = formatError(err);
    }
  });
}

function openRawBlockDialog(position: number, node: DocNode): void {
  const page = state.page;
  const source = String(node.attrs?.source ?? '');
  const textarea = h('textarea', {
    class: 'ad-textarea ad-source-textarea',
    spellcheck: 'false',
    'data-testid': 'raw-block-textarea',
    'aria-label': 'Raw MDX block source',
    value: source,
  });
  const error = h('p', { class: 'ad-error', role: 'alert' });
  const body = h(
    'div',
    {},
    h('p', {
      class: 'ad-hint',
      text: 'This block is preserved as raw MDX so the site build sees exactly what you type. It is not executed here.',
    }),
    textarea,
    error
  );
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '0.6rem';
  const cancel = h('button', { class: 'ad-btn ghost', type: 'button', text: 'Cancel', onclick: () => handle.close() });
  const apply = h('button', {
    class: 'ad-btn primary',
    type: 'button',
    text: 'Apply block',
    'data-testid': 'raw-block-apply',
  });
  const footer = h('div', { class: 'ad-row' });
  footer.style.width = '100%';
  footer.append(h('span', { class: 'ad-spacer' }), cancel, apply);
  const handle = openDialog({ title: 'Edit preserved MDX', body, footer });
  apply.addEventListener('click', () => {
    error.textContent = '';
    if (state.page !== page || !state.runtime) {
      error.textContent = 'The open page changed while this dialog was open. Close it and reopen the block from the page.';
      return;
    }
    if (!state.runtime.updateRawBlock(position, textarea.value)) {
      error.textContent = 'This preserved MDX block no longer exists at its original position. Close the dialog and try again.';
      return;
    }
    markDirty();
    handle.close();
    schedulePreview(0);
  });
}

/* -------------------------------------------------------------- details */

﻿/* -------------------------------------------------------------- details */

function openMetadataPanel(): void {
  const page = state.page;
  if (!page) return;
  state.inspectorOpen = true;
  updateWorkspacePanels();
  editorUi?.inspector?.focusTitle();
}

function closeMetadataPanel(): void {
  // The frontmatter inspector is an in-workspace sidebar, not a modal drawer.
  // Navigation and reload callers keep calling this hook; workspace destruction
  // cleans the inspector up in destroyRuntime().
}

/* ---------------------------------------------------------------- links */

function buildInternalLinks(): EditorPageLink[] {
  const page = state.page;
  if (!page) return [];
  return state.pages
    .filter((entry) => entry.path !== page.path)
    .map((entry) => {
      const rel = pageRelative(entry.path);
      const parts = rel.split('/').filter(Boolean);
      const file = parts.pop() ?? rel;
      const folder = parts.join('/');
      const title = pageLabel(entry.path);
      return {
        label: (folder ? folder + ' / ' : '') + title + ' (' + file + ')',
        href: relativePageHref(page.path, entry.path, state.config.contentRoot),
        path: entry.path,
        liveUrl: liveUrlForPage(entry.path, state.config.contentRoot, state.config.siteBase),
      };
    });
}

/* --------------------------------------------------------------- review */

function openReview(): void {
  const page = state.page;
  const runtime = state.runtime;
  if (!page || !runtime || state.busy) return;
  // The review reads the live editor document, so apply a pending source
  // buffer first. Malformed source stays in source mode with its diagnostic.
  if (state.mode === 'source') {
    if (!applySourceBuffer({ silent: true })) return;
    const current = editorUi?.sourceEditor?.getValue() ?? '';
    if (!current.trim() && !page.snapshot.raw.trim()) return;
  }
  let content = '';
  const document = runtime.getDocument();
  let issues: Issue[] = [];
  try {
    content = serializePage({ snapshot: page.snapshot, document, meta: page.meta });
    // Validate the edited document itself. Reparsing the serialized string first
    // would hide anything the serializer dropped (for example a block image placed
    // in a table cell).
    issues = validatePage(document, page.meta);
  } catch (err) {
    issues = [{ level: 'error', message: formatError(err) }];
  }

  const referencedSources = new Set<string>();
  const scanImages = (nodes: DocNode[] | undefined): void => {
    for (const node of nodes ?? []) {
      if (node.type === 'image') {
        const src = typeof node.attrs?.src === 'string' ? node.attrs.src : '';
        if (src) referencedSources.add(src);
      }
      scanImages(node.content);
    }
  };
  scanImages(document.content);
  const pending = [...state.pending.values()].filter((image) => referencedSources.has(image.src));
  const unusedImages = [...state.pending.values()].filter((image) => !referencedSources.has(image.src));
  const changes: HTMLElement[] = [];
  const pageBytes = content ? new TextEncoder().encode(content).length : 0;
  changes.push(
    h(
      'div',
      { class: 'ad-change' },
      h('span', { class: 'ad-pill' + (page.isNew ? ' is-add' : ' is-update'), text: page.isNew ? 'Add' : 'Update' }),
      h('span', { class: 'ad-change-path', text: pageDisplayPath(page.path, state.config.contentRoot) }),
      h('span', { class: 'ad-change-meta', text: formatBytes(pageBytes) })
    )
  );
  for (const image of pending) {
    changes.push(
      h(
        'div',
        { class: 'ad-change' },
        h('span', { class: 'ad-pill is-image', text: 'Image' }),
        h('span', { class: 'ad-change-path', text: image.repoPath.slice(state.config.contentRoot.length + 1) }),
        h('span', { class: 'ad-change-meta', text: formatBytes(image.bytes) })
      )
    );
  }

  const errorIssues = issues.filter((issue) => issue.level === 'error');
  const warningIssues = issues.filter((issue) => issue.level === 'warning');
  const issueNodes: HTMLElement[] = [];
  if (errorIssues.length) {
    issueNodes.push(
      h('h3', { text: 'Errors that block saving' }),
      h('ul', { class: 'ad-issue-list is-error' }, ...errorIssues.map((issue) => h('li', { text: issue.message })))
    );
  }
  if (warningIssues.length) {
    issueNodes.push(
      h('h3', { text: 'Warnings' }),
      h('ul', { class: 'ad-issue-list is-warning' }, ...warningIssues.map((issue) => h('li', { text: issue.message })))
    );
  }
  if (unusedImages.length) {
    issueNodes.push(
      h('h3', { text: 'Uploaded images not in the page' }),
      h(
        'ul',
        { class: 'ad-issue-list is-warning' },
        ...unusedImages.map((image) => h('li', { text: image.repoPath + ' will not be committed because the page does not reference it.' }))
      )
    );
  }

  const message = h('input', {
    class: 'ad-input',
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    value: page.isNew ? 'docs: add ' + pageDisplayPath(page.path, state.config.contentRoot) : 'docs: update ' + pageDisplayPath(page.path, state.config.contentRoot),
    'data-testid': 'review-message',
    'aria-label': 'Commit message',
  });
  const status = h('p', {
    class: 'ad-review-status' + (errorIssues.length ? ' is-error' : ' is-ok'),
    'data-testid': 'review-status',
    text: errorIssues.length
      ? 'Fix the errors above before saving.'
      : pending.length || page.dirty
        ? 'Ready to commit. One commit writes the page and ' + plural(pending.length, 'image') + '.'
        : 'Everything is already saved.',
  });
  const body = h(
    'div',
    {},
    h('p', { class: 'ad-hint', text: 'Review the exact files that will change. Nothing is written until you commit.' }),
    h('div', { class: 'ad-review-list' }, ...changes),
    pending.length
      ? h(
          'div',
          { class: 'ad-thumbs' },
          ...pending.map((image) =>
            h(
              'div',
              { class: 'ad-thumb' },
              h('img', { src: image.dataUrl, alt: image.alt }),
              h(
                'span',
                { class: 'ad-thumb-info' },
                h('span', { class: 'ad-thumb-name', text: image.repoPath.split('/').pop() ?? '' }),
                h('span', { class: 'ad-thumb-meta', text: formatBytes(image.bytes) })
              )
            )
          )
        )
      : null,
    issueNodes.length ? h('div', {}, ...issueNodes) : null,
    h('label', { class: 'ad-field' }, h('span', { text: 'Commit message' }), message),
    status
  );
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '0.8rem';

  const cancel = h('button', { class: 'ad-btn ghost', type: 'button', text: 'Cancel', onclick: () => handle.close() });
  const commit = h('button', {
    class: 'ad-btn primary',
    type: 'button',
    text: 'Commit to GitHub',
    'data-testid': 'review-commit',
  });
  commit.disabled = errorIssues.length > 0 || (!page.dirty && !pending.length && !page.isNew);
  const footer = h('div', { class: 'ad-row' });
  footer.style.width = '100%';
  footer.append(cancel, h('span', { class: 'ad-spacer' }), commit);
  const handle = openDialog({
    title: page.isNew ? 'Add page' : 'Save page',
    subtitle: pageDisplayPath(page.path, state.config.contentRoot),
    body,
    footer,
    testId: 'review-modal',
    dialogClass: 'ad-review-dialog',
  });

  let reloadButton: HTMLButtonElement | null = null;
  commit.addEventListener('click', () => {
    void (async () => {
      if (errorIssues.length || handle.dialog.classList.contains('is-busy')) return;
      handle.setBusy(true);
      status.className = 'ad-review-status';
      status.textContent = 'Committing…';
      try {
        await commitPage({
          page,
          revision: page.revision,
          message: message.value.trim() || 'docs: update ' + pageDisplayPath(page.path, state.config.contentRoot),
          content,
          pending,
          expected: {
            [page.path]: page.sha,
            ...Object.fromEntries(pending.map((image) => [image.repoPath, null])),
          },
        });
        handle.close();
      } catch (err) {
        handle.setBusy(false);
        status.className = 'ad-review-status is-error';
        status.textContent = formatError(err);
        setStatus('err', 'Save failed: ' + formatError(err));
        if (isConflictError(err) && !reloadButton) {
          reloadButton = h('button', {
            class: 'ad-btn small',
            type: 'button',
            text: 'Reload from GitHub',
            title: 'Discard the unsaved edits and staged images from this review, then open the latest committed file',
            'data-testid': 'review-reload',
            onclick: () => {
              void (async () => {
                const confirmedReload = await confirmDialog({
                  title: 'Discard unsaved edits and reload?',
                  message:
                    'Reload the latest version of “' +
                    pageDisplayPath(page.path, state.config.contentRoot) +
                    '” from GitHub?',
                  detail:
                    'Your unsaved edits and ' +
                    plural(state.pending.size, 'staged image') +
                    ' from this review will be discarded. The conflicted save wrote nothing; reloading opens the latest committed file.',
                  confirmLabel: 'Discard edits and reload',
                  danger: true,
                });
                if (!confirmedReload) return;
                handle.close();
                void reloadPageFromGitHub(page.path);
              })();
            },
          });
          footer.insertBefore(reloadButton, commit);
        }
      }
    })();
  });
}

/**
 * Destructive replacement: discard local edits, staged uploads and the open
 * page, then open the latest remote file. Callers must have asked the user to
 * confirm the discard first.
 */
async function reloadPageFromGitHub(path: string): Promise<void> {
  // Explicit destructive reload (callers confirm first): remove this page's local
  // draft as well, otherwise the next open would offer to restore what was discarded.
  discardDraftForPage(path);
  destroyRuntime();
  closeMetadataPanel();
  state.page = null;
  state.pending.clear();
  state.imageCache.clear();
  state.missingImages = [];
  state.availableDraft = null;
  await openPage(path);
  const reopened = state.page as OpenPage | null;
  if (reopened && reopened.path === path) {
    setDraftUi('idle', 'No local draft', 'Reloaded the latest committed version from GitHub; local draft and unsaved edits were discarded.', false);
    paintDraftIndicator();
    renderDraftBanner();
    toast('ok', 'Reloaded from GitHub', 'The latest committed version is open; the unsaved edits from the conflicted save were discarded.');
  }
}

interface CommitPlan {
  page: OpenPage;
  revision: number;
  message: string;
  content: string;
  pending: PendingImage[];
  expected: Record<string, string | null>;
}

async function commitPage(plan: CommitPlan): Promise<void> {
  const page = plan.page;
  if (state.page !== page) {
    throw new Error('The open page changed after this review opened. Close the dialog and try again.');
  }
  if (page.revision !== plan.revision) {
    throw new Error('The page changed after this review opened. Close the dialog and save again.');
  }
  const client = requireClient();
  // Re-validate the exact serialized payload before anything is written.
  const parsed = parsePage(plan.content);
  const blocking = validatePage(parsed.document, parsed.meta).filter((issue) => issue.level === 'error');
  if (blocking.length) {
    throw new Error('Save blocked: ' + blocking.map((issue) => issue.message).join(' '));
  }
  // Keep a local draft before any write attempt so conflicts, dropped
  // connections and ambiguous commit outcomes never lose the local work.
  if (page.dirty || page.isNew || state.pending.size > 0) saveDraftNow('auto');
  setBusy(true);
  try {
    const files: CommitFile[] = [{ path: page.path, content: plan.content }];
    for (const image of plan.pending) {
      files.push({ path: image.repoPath, content: { base64: image.base64 }, encoding: 'base64' });
    }
    // Pin the branch head read immediately before the commit; commitFiles
    // re-reads it and rejects the commit if the branch moved in between.
    const expectedHeadSha = await client.resolveHead();
    const result = await client.commitFiles({
      message: plan.message,
      files,
      expectedShas: plan.expected,
      expectedHeadSha,
    });
    const fresh = await readTextStable(page.path, plan.content);
    if (!fresh || fresh.text !== plan.content) {
      throw new Error(
        'The commit was created (' +
          result.commitSha.slice(0, 7) +
          '), but the saved file could not be reloaded or now differs upstream. Reopen the page before editing again.'
      );
    }
    if (state.page !== page) return;
    const editedDuringSave = page.revision !== plan.revision;
    const wasNew = page.isNew;
    page.sha = fresh.sha;
    page.isNew = false;
    page.baseRaw = plan.content;
    const networkNote = result.reconciled ? ' GitHub confirmed the commit after a network interruption.' : '';
    const entry = state.pages.find((item) => item.path === page.path);
    if (entry) entry.sha = page.sha;
    else state.pages.push({ path: page.path, name: page.path.split('/').pop() ?? page.path, sha: page.sha });
    state.pages.sort(byPath);
    // Keep the locally uploaded bytes on screen after the commit; the raw GitHub
    // URL can take a moment to become available. The cache stays data-only for
    // this tab and is cleared when another page is opened.
    for (const image of plan.pending) {
      state.imageCache.set(page.path + '\n' + image.src, image.dataUrl);
      state.pending.delete(image.src);
    }
    state.imageDirCache.clear();
    if (editedDuringSave) {
      page.dirty = true;
      // The reviewed snapshot was committed, but newer edits exist only in this
      // tab: keep/schedule a local draft for them rather than deleting it.
      scheduleDraftSave(250);
      setStatus(
        'warn',
        'Saved the reviewed version of ' +
          pageDisplayPath(page.path, state.config.contentRoot) +
          '; newer edits are not committed.' +
          networkNote,
        result.commitUrl
      );
      toast(
        'warn',
        'Saved; newer edits remain',
        'Changes made while saving were kept and are not committed yet.' + networkNote,
        result.commitUrl
      );
    } else {
      page.snapshot = parsed;
      page.meta = { ...parsed.meta };
      page.dirty = false;
      page.revision = 0;
      if (editorUi) editorUi.title.value = page.meta.title;
      state.availableDraft = null;
      discardDraftForPage(page.path);
      if (editorUi) {
        editorUi.inspector?.syncFromPage(page.meta);
        if (editorUi.sourceEditor && state.mode !== 'source') {
          try {
            editorUi.sourceEditor.setValue(currentPageSource().replace(/\r\n/g, '\n'));
          } catch {
            /* keep visible source buffer */
          }
        }
      }
      setDraftUi(
        'ok',
        'Committed',
        'Commit ' +
          result.commitSha.slice(0, 7) +
          ' is in GitHub. The live site updates only after the next GitHub Pages rebuild finishes.',
        false
      );
      setStatus(
        'ok',
        'Committed ' +
          pageDisplayPath(page.path, state.config.contentRoot) +
          '.' +
          (wasNew ? ' The new page appears on the live site only after the next GitHub Pages rebuild.' : '') +
          networkNote,
        result.commitUrl
      );
      toast(
        'ok',
        'Saved to GitHub',
        plural(files.length, 'file') +
          ' in one commit: ' +
          result.commitSha.slice(0, 7) +
          (wasNew ? '. New pages appear on the live site only after the next Pages rebuild.' : '') +
          networkNote,
        result.commitUrl
      );
    }
    renderRail();
    renderDraftBanner();
    refreshEditorChrome();
    state.runtime?.refreshImages();
    schedulePreview(0);
    scheduleAnalysis(0);
  } finally {
    setBusy(false);
  }
}
