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
  EditorPageLink,
  EditorRuntime,
  ImageUploadDetails,
} from './editor/controller.ts';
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
  readPreviewMeta,
} from '../lib/editor/frontmatter.ts';
import { countWords, validatePage, type Issue } from '../lib/editor/validation.ts';
import type { EditorDocument, PageMeta, PreviewMeta } from '../lib/editor/types.ts';
import { renderPreviewDocument } from '../lib/editor/preview.ts';

const SS_TOKEN = 'vw.docs.session-token';
const LS_TOKEN = 'vw.docs.token';
const LS_REMEMBER = 'vw.docs.token.remember';
const LS_THEME = 'vw.docs.theme';

const DEFAULT_ACCENT = '#bfe97e';
const DEFAULT_ACCENT_LIGHT = '#3d6a12';
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const HEX_RE = /^#[0-9a-f]{6}$/i;
const PATH_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const RESERVED_SLUGS = new Set(['admin', '_astro', 'pagefind', 'assets', 'mark', '404']);

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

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
}

interface PendingImage {
  src: string;
  repoPath: string;
  base64: string;
  dataUrl: string;
  bytes: number;
  alt: string;
  title: string | null;
  caption: string | null;
  width: number | null;
}

type EditorMode = 'edit' | 'split' | 'preview';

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
}

interface DialogHandle {
  layer: HTMLElement;
  dialog: HTMLElement;
  body: HTMLElement;
  footer: HTMLElement;
  close: () => void;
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
};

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

function toast(kind: 'ok' | 'warn' | 'err' | 'idle', title: string, message?: string, href?: string): void {
  let host = document.querySelector<HTMLElement>('.ad-toasts');
  if (!host) {
    host = h('div', { class: 'ad-toasts' });
    document.body.append(host);
  }
  const node = h(
    'div',
    { class: 'ad-toast' + (kind === 'idle' ? '' : ' is-' + kind) },
    h('strong', { text: title }),
    message ? h('span', { text: message }) : null,
    href && isHttpUrl(href) ? h('a', { href, target: '_blank', rel: 'noreferrer', text: 'View commit on GitHub' }) : null
  );
  host.append(node);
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
    onclick: () => close(),
  });
  head.append(headText, closeButton);
  const body = h('div', { class: 'ad-dialog-body' });
  body.append(options.body);
  const footer = h('div', { class: 'ad-dialog-foot' });
  if (options.footer) footer.append(options.footer);
  dialog.append(head, body, footer);
  layer.append(backdrop, dialog);
  document.body.append(layer);

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    layer.remove();
    const index = state.dialogs.findIndex((entry) => entry.layer === layer);
    if (index >= 0) state.dialogs.splice(index, 1);
    if (returnFocus && returnFocus.isConnected) returnFocus.focus();
    options.onClose?.();
  };
  const entry: DialogEntry = { layer, close };
  state.dialogs.push(entry);
  backdrop.addEventListener('click', () => close());
  dialog.addEventListener('mousedown', (event) => {
    if (event.target === dialog) event.stopPropagation();
  });

  const focusTarget = dialog.querySelector<HTMLElement>(
    'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])'
  );
  (focusTarget ?? dialog).focus();
  if (!(focusTarget instanceof HTMLInputElement) && !(focusTarget instanceof HTMLTextAreaElement)) {
    dialog.setAttribute('tabindex', '-1');
    dialog.focus();
  }

  return { layer, dialog, body, footer, close };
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
  if (!page || !page.dirty) return true;
  return confirmDialog({
    title: 'Discard unsaved changes?',
    message: '“' + pageDisplayPath(page.path, state.config.contentRoot) + '” has changes that have not been committed.',
    detail: 'Leaving now discards them. Use Save to commit them to GitHub instead.',
    confirmLabel: 'Discard changes',
    danger: true,
  });
}

/* ------------------------------------------------------------------ boot */

/** Wire the top bar once; the shell itself is rendered later. */
function wireChrome(): void {
  maybe('theme-toggle')?.addEventListener('click', () => toggleTheme());
  maybe('signout')?.addEventListener('click', () => {
    void signOut();
  });
  maybe('rail-toggle')?.addEventListener('click', () => {
    setRailOpen(!document.body.classList.contains('ad-rail-open'));
  });

  document.addEventListener('keydown', (event) => {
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
    if (modifier && !event.altKey && (event.key === 's' || event.key === 'S')) {
      event.preventDefault();
      if (state.page && !state.busy && state.dialogs.length === 0) void openReview();
    }
  });

  window.addEventListener('beforeunload', (event) => {
    if (!state.page?.dirty) return;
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
}

async function signOut(): Promise<void> {
  if (state.busy) return;
  if (!(await guardDirty())) return;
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
  state.rail = 'projects';
  state.filter = '';
  state.pending.clear();
  state.imageCache.clear();
  state.imageDirCache.clear();
  clearTokens();
  const signout = maybe('signout');
  if (signout) signout.hidden = true;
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
  setRailOpen(false);
  const railToggle = maybe('rail-toggle');
  if (railToggle) railToggle.hidden = false;
  const signout = maybe('signout');
  if (signout) signout.hidden = false;

  const rail = h(
    'aside',
    { class: 'ad-rail', id: 'ad-rail', 'aria-label': 'Projects and pages' },
    h('div', { class: 'ad-rail-head', id: 'rail-head' }),
    h('div', { class: 'ad-rail-scroll', id: 'rail-list' }),
    h('div', { class: 'ad-rail-foot', id: 'rail-foot' })
  );
  const workspace = h('section', { class: 'ad-workspace', id: 'workspace' });
  app.replaceChildren(h('div', { class: 'ad-shell' }, rail, workspace));
  renderRail();
  renderWorkspaceEmpty(
    'Pick a project',
    'Choose a project in the rail to edit its pages, or create a new one with New.',
    [h('button', { class: 'ad-btn small', type: 'button', text: 'New project', onclick: () => openProjectDialog(null) })]
  );
}

function renderWorkspaceEmpty(title: string, text: string, actions: HTMLElement[]): void {
  destroyRuntime();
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
        onclick: () => {
          void goProjects();
        },
      }),
      state.project
        ? h('button', {
            class: 'ad-btn ghost small',
            type: 'button',
            text: 'Project',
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
        placeholder: 'Filter pages',
        spellcheck: 'false',
        'aria-label': 'Filter pages',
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
  renderPageList();
}

function renderProjectList(): void {
  const box = maybe('rail-list');
  if (!box) return;
  box.replaceChildren();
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
          h('span', { class: 'ad-item-dot', style: 'background:' + project.accent }),
          project.name
        ),
        h('span', { class: 'ad-item-meta', text: project.slug + ' · ' + plural(project.pages ?? 0, 'page') })
      )
    );
  }
}

function projectBase(): string {
  return state.project ? state.config.contentRoot + '/' + state.project.slug + '/' : state.config.contentRoot + '/';
}

function pageRelative(path: string): string {
  const base = projectBase();
  return path.startsWith(base) ? path.slice(base.length) : pageDisplayPath(path, state.config.contentRoot);
}

function pageLabel(path: string): string {
  const rel = pageRelative(path);
  const parts = rel.split('/').filter(Boolean);
  const basename = parts.pop() ?? rel;
  const name = basename.replace(/\.mdx?$/i, '');
  if (name === 'index') return parts.length ? 'Overview' : state.project ? 'Overview' : 'Home';
  return prettify(name);
}

function renderPageList(): void {
  const box = maybe('rail-list');
  if (!box) return;
  box.replaceChildren();
  if (!state.pages.length) {
    box.append(
      h('p', {
        class: 'ad-rail-empty',
        text: state.project ? 'No pages yet. Use New to create one.' : 'No pages found on the site home.',
      })
    );
    return;
  }
  const filter = state.filter;
  const visible = state.pages.filter((entry) => pageRelative(entry.path).toLowerCase().includes(filter));
  if (!visible.length) {
    box.append(h('p', { class: 'ad-rail-empty', text: 'No page matches that filter.' }));
    return;
  }
  const groups = new Map<string, PageEntry[]>();
  for (const entry of visible) {
    const rel = pageRelative(entry.path);
    const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const bucket = groups.get(dir);
    if (bucket) bucket.push(entry);
    else groups.set(dir, [entry]);
  }
  const folders = [...groups.keys()].sort((a, b) => {
    if (a === b) return 0;
    if (a === '') return -1;
    if (b === '') return 1;
    return a.localeCompare(b);
  });
  for (const folder of folders) {
    const items = groups.get(folder) ?? [];
    items.sort((a, b) => pageRelative(a.path).localeCompare(pageRelative(b.path)));
    box.append(h('div', { class: 'ad-group-label', text: folder || (state.project ? 'Pages' : 'Site') }));
    for (const entry of items) {
      const active = state.page?.path === entry.path;
      const dirty = active && state.page?.dirty === true;
      box.append(
        h(
          'button',
          {
            class: 'ad-item' + (active ? ' is-active' : '') + (dirty ? ' is-dirty' : ''),
            type: 'button',
            'data-testid': 'page-item',
            'data-path': entry.path,
            onclick: () => {
              setRailOpen(false);
              void openPage(entry.path);
            },
          },
          h('span', { class: 'ad-item-name', text: pageLabel(entry.path) })
        )
      );
    }
  }
}

/* --------------------------------------------------------------- projects */

function validSlug(value: string): boolean {
  return SLUG_RE.test(value) && !RESERVED_SLUGS.has(value);
}

function hexColor(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return HEX_RE.test(text) ? text.toLowerCase() : '';
}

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

async function walkPages(dir: string, maxDepth: number): Promise<PageEntry[]> {
  const client = requireClient();
  const found: PageEntry[] = [];
  const visit = async (path: string, depth: number): Promise<void> => {
    const entries = await client.listDir(path);
    const children: string[] = [];
    for (const entry of entries) {
      if (entry.type === 'dir') {
        if (depth > 0) children.push(entry.path);
      } else if (/\.mdx?$/i.test(entry.name)) {
        found.push({ path: entry.path, name: entry.name, sha: entry.sha });
      }
    }
    for (const child of children) await visit(child, depth - 1);
  };
  await visit(dir, maxDepth);
  return found;
}

async function loadProjects(): Promise<void> {
  const client = clientOrNull();
  if (!client) return;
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
    const tree = await walkPages(state.config.contentRoot, 2);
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
          accent: hexColor(entry.accent) || DEFAULT_ACCENT,
          accentLight: hexColor(entry.accentLight) || DEFAULT_ACCENT_LIGHT,
          order: typeof entry.order === 'number' && Number.isFinite(entry.order) ? entry.order : 99,
          pages: counts.get(slug) ?? 0,
        };
      })
      .sort(byProjectOrder);
    renderRail();
    const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    setStatus('ok', plural(state.projects.length, 'project') + ' · ' + plural(total, 'page'));
  } catch (err) {
    setStatus('err', 'Could not load projects: ' + formatError(err));
    toast('err', 'Projects did not load', formatError(err));
  } finally {
    setBusy(false);
  }
}

async function goProjects(): Promise<void> {
  if (!(await guardDirty())) return;
  destroyRuntime();
  closeMetadataPanel();
  state.project = null;
  state.site = false;
  state.rail = 'projects';
  state.page = null;
  state.pages = [];
  state.filter = '';
  setRailOpen(false);
  renderRail();
  renderWorkspaceEmpty('Projects', 'Choose a project in the rail, or create a new one.', [
    h('button', { class: 'ad-btn small', type: 'button', text: 'New project', onclick: () => openProjectDialog(null) }),
  ]);
}

async function openProject(slug: string, seed?: PageEntry[]): Promise<void> {
  if (!(await guardDirty())) return;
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
  setRailOpen(false);
  if (seed) {
    state.pages = seed.slice();
    project.pages = seed.length;
  } else {
    state.pages = [];
  }
  renderRail();
  renderWorkspaceEmpty(project.name, seed ? 'Opening the new page…' : 'Choose a page in the rail, or create one.', []);
  if (!seed) await loadPages();
}

async function openSiteHome(): Promise<void> {
  if (!(await guardDirty())) return;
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
  setRailOpen(false);
  renderRail();
  renderWorkspaceEmpty('Site home', 'Loading the site pages…', []);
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
  if (!client) return;
  setBusy(true);
  setStatus('idle', 'Loading pages…');
  try {
    if (state.project) {
      const dir = state.config.contentRoot + '/' + state.project.slug;
      state.pages = (await walkPages(dir, 3)).sort(byPath);
      state.project.pages = state.pages.length;
    } else {
      const entries = await client.listDir(state.config.contentRoot);
      state.pages = entries
        .filter((entry) => entry.type === 'file' && /\.mdx?$/i.test(entry.name))
        .map((entry) => ({ path: entry.path, name: entry.name, sha: entry.sha }))
        .sort(byPath);
    }
    renderRail();
    if (state.runtime) state.runtime.setInternalLinks(buildInternalLinks());
    setStatus(
      'ok',
      plural(state.pages.length, 'page') + (state.project ? ' in ' + state.project.slug : ' on the site home')
    );
    if (!state.page) {
      renderWorkspaceEmpty(state.project?.name ?? 'Site home', 'Choose a page in the rail, or create one.', []);
    }
  } catch (err) {
    setStatus('err', 'Could not list pages: ' + formatError(err));
    toast('err', 'Pages did not load', formatError(err));
  } finally {
    setBusy(false);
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
  });
  const slugInput = h('input', {
    class: 'ad-input',
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'voxelworld',
    value: project?.slug ?? '',
    disabled: !isNew,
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
    value: project?.accent ?? DEFAULT_ACCENT,
    'aria-label': 'Dark accent hex colour',
  });
  const lightInput = h('input', {
    class: 'ad-input',
    type: 'text',
    spellcheck: 'false',
    value: project?.accentLight ?? DEFAULT_ACCENT_LIGHT,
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
    error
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
  });
  const remove = isNew
    ? null
    : h('button', {
        class: 'ad-btn danger',
        type: 'button',
        text: 'Delete project',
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
    error.textContent = message;
  };

  submit.addEventListener('click', () => {
    void (async () => {
      error.textContent = '';
      const name = nameInput.value.trim();
      const slug = (isNew ? slugInput.value.trim().toLowerCase() : project.slug).trim();
      const description = descriptionInput.value.trim();
      const orderRaw = orderInput.value.trim();
      const order = orderRaw === '' ? state.projects.length + 1 : Number(orderRaw);
      const accent = hexColor(darkInput.value);
      const accentLight = hexColor(lightInput.value);
      if (!name) return showError('A project needs a name.');
      if (!validSlug(slug)) {
        return showError(
          'Slug: lowercase letters, numbers and dashes only, starting with a letter or number (max 41 characters). Reserved names cannot be used.'
        );
      }
      if (isNew && state.projects.some((item) => item.slug === slug)) {
        return showError('A project with that slug already exists.');
      }
      if (!accent || !accentLight) return showError('Accents must be plain six-digit hex values, like #bfe97e.');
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
        showError(formatError(err));
        setDialogBusy(handle, false);
        submit.textContent = isNew ? 'Create project' : 'Save project';
      }
    })();
  });

  if (remove) {
    remove.addEventListener('click', () => {
      void (async () => {
        const confirmed = await confirmDialog({
          title: 'Delete project',
          message: 'Delete “' + project.name + '”, all of its pages, and its entry in ' + state.config.projectsFile + '?',
          detail: 'This cannot be undone from the console and the site rebuilds without the project.',
          confirmLabel: 'Delete project',
          danger: true,
          requireText: {
            label: 'Type “' + project.slug + '” to confirm',
            expected: project.slug,
            placeholder: project.slug,
          },
        });
        if (!confirmed) return;
        if (!(await guardDirty())) return;
        setDialogBusy(handle, true);
        remove.textContent = 'Deleting…';
        try {
          await deleteProject(project);
          handle.close();
        } catch (err) {
          showError(formatError(err));
          setDialogBusy(handle, false);
          remove.textContent = 'Delete project';
        }
      })();
    });
  }
}

function setDialogBusy(handle: DialogHandle, busy: boolean): void {
  handle.dialog.querySelectorAll<HTMLElement>('input, textarea, select, button').forEach((node) => {
    (node as HTMLButtonElement).disabled = busy;
  });
  handle.dialog.classList.toggle('is-busy', busy);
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
  setStatus('ok', 'Created ' + entry.slug + '. The site rebuilds in about a minute.', result.commitUrl);
  toast('ok', 'Project created', entry.name + ' and its overview page are in one commit.', result.commitUrl);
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
  setStatus('ok', 'Saved ' + entry.slug + '. The site rebuilds in about a minute.', result.commitUrl);
  toast('ok', 'Project saved', entry.slug + ' · ' + state.config.projectsFile, result.commitUrl);
}

async function deleteProject(project: ProjectMeta): Promise<void> {
  const client = requireClient();
  const dir = state.config.contentRoot + '/' + project.slug;
  const doomed = await walkPages(dir, 2);
  const payload = projectFileContent(projectEntries().filter((item) => item.slug !== project.slug));
  const expectedShas: Record<string, string | null> = { [state.config.projectsFile]: state.projectsSha };
  for (const entry of doomed) expectedShas[entry.path] = entry.sha || null;
  const result = await client.commitFiles({
    message: 'docs: remove project ' + project.slug,
    files: [{ path: state.config.projectsFile, content: payload }],
    deletions: doomed.map((entry) => entry.path),
    expectedShas,
  });
  state.projectsSha = (await readTextStable(state.config.projectsFile, payload))?.sha ?? state.projectsSha;
  state.projects = state.projects.filter((item) => item.slug !== project.slug);
  state.project = null;
  state.page = null;
  state.pages = [];
  state.rail = 'projects';
  destroyRuntime();
  closeMetadataPanel();
  renderRail();
  renderWorkspaceEmpty(
    'Project deleted',
    project.name + ' and ' + plural(doomed.length, 'page') + ' were removed in one commit.',
    []
  );
  setStatus('ok', 'Deleted ' + project.slug + '. The site rebuilds in about a minute.', result.commitUrl);
  toast('ok', 'Project deleted', project.slug + ' · ' + plural(doomed.length, 'page') + ' deleted.', result.commitUrl);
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
  editorUi.words.textContent = state.runtime ? plural(countWords(state.runtime.getDocument()), 'word') : '';
  editorUi.badge.textContent = page.isNew ? 'New page' : page.dirty ? 'Edited' : 'Copies GitHub';
  editorUi.save.disabled = state.busy || (!dirty && !page.isNew);
}

function markDirty(): void {
  if (!state.page) return;
  state.page.dirty = true;
  refreshEditorChrome();
  schedulePreview(180);
}

function destroyRuntime(): void {
  if (state.previewTimer !== null) {
    window.clearTimeout(state.previewTimer);
    state.previewTimer = null;
  }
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

/* --------------------------------------------------------------- preview */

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
  if (state.mode === 'edit') return;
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
  const cached = state.imageCache.get(src);
  if (cached) return cached;
  const url = rawUrlForRepoPath(repoPath);
  state.imageCache.set(src, url);
  return url;
}

function pageDirectory(path: string): string {
  const index = path.lastIndexOf('/');
  return index < 0 ? '' : path.slice(0, index);
}

function imageStem(name: string): string {
  const base = name.replace(/\.[^.]+$/, '');
  const clean = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/[-_.]{2,}/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 48);
  return clean || 'image';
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
  const names = new Set<string>();
  try {
    const entries = await requireClient().listDir(dir);
    for (const entry of entries) if (entry.type === 'file') names.add(entry.name);
  } catch {
    /* A missing images/ directory is fine for a new page. */
  }
  state.imageDirCache.set(dir, names);
  return names;
}

async function uploadImage(file: File, details: ImageUploadDetails): Promise<DocumentImage | null> {
  const page = state.page;
  if (!page) throw new Error('Open a page before uploading an image.');
  const mime = (file.type || '').toLowerCase();
  const extension = IMAGE_EXTENSIONS[mime];
  if (!extension) throw new Error('Use a PNG, JPEG, WebP, GIF or AVIF image.');
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error('That image is ' + formatBytes(file.size) + '; the limit is ' + formatBytes(MAX_IMAGE_BYTES) + '.');
  }
  const base64 = await readFileBase64(file);
  const dir = pageDirectory(page.path) + '/images';
  const existing = await imageDirectoryNames(dir);
  const used = new Set(existing);
  for (const pending of state.pending.values()) used.add(pending.repoPath.slice(pending.repoPath.lastIndexOf('/') + 1));
  const stem = imageStem(file.name || 'image');
  let name = stem + '.' + extension;
  let counter = 2;
  while (used.has(name)) {
    name = stem + '-' + counter + '.' + extension;
    counter += 1;
  }
  const repoPath = dir + '/' + name;
  const src = './images/' + name;
  state.pending.set(src, {
    src,
    repoPath,
    base64,
    dataUrl: 'data:' + mime + ';base64,' + base64,
    bytes: file.size,
    alt: details.alt,
    title: details.title,
    caption: details.caption,
    width: details.width,
  });
  imageDirectoryNames(dir).then((set) => set.add(name)).catch(() => undefined);
  refreshEditorChrome();
  schedulePreview(0);
  return { src, alt: details.alt, title: details.title, caption: details.caption, width: details.width };
}

/* ------------------------------------------------------------ page open */

async function openPage(
  path: string,
  options: { raw?: string; sha?: string | null; isNew?: boolean } = {}
): Promise<void> {
  if (!(await guardDirty())) return;
  destroyRuntime();
  closeMetadataPanel();
  setBusy(true);
  setStatus('idle', 'Opening ' + pageDisplayPath(path, state.config.contentRoot) + '…');
  try {
    let raw = options.raw;
    let sha = options.sha ?? null;
    if (raw === undefined) {
      const client = requireClient();
      const file = await client.readText(path);
      if (!file) throw new Error('That page no longer exists on GitHub.');
      raw = file.text;
      sha = file.sha;
    }
    const snapshot = parsePage(raw);
    state.page = {
      path,
      sha: options.isNew ? null : sha,
      snapshot,
      meta: snapshot.meta,
      dirty: false,
      isNew: options.isNew === true,
    };
    state.pending.clear();
    state.imageCache.clear();
    if (!state.pages.some((entry) => entry.path === path)) {
      state.pages.push({ path, name: path.split('/').pop() ?? path, sha: sha ?? '' });
      state.pages.sort(byPath);
      renderRail();
    }
    renderEditorWorkspace();
    setStatus('ok', 'Editing ' + pageDisplayPath(path, state.config.contentRoot));
  } catch (err) {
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
    setBusy(false);
  }
}

/* --------------------------------------------------------- editor screen */

function renderEditorWorkspace(): void {
  const page = state.page;
  const workspace = maybe('workspace');
  if (!page || !workspace) return;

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
  const segment = h('div', { class: 'ad-segment', role: 'group', 'aria-label': 'Editor view' });
  for (const [mode, label, testid] of [
    ['edit', 'Edit', 'mode-edit'],
    ['split', 'Split', 'mode-split'],
    ['preview', 'Preview', 'mode-preview'],
  ] as const) {
    const button = h('button', {
      class: 'ad-seg' + (state.mode === mode ? ' is-active' : ''),
      type: 'button',
      text: label,
      'data-testid': testid,
      'aria-pressed': state.mode === mode ? 'true' : 'false',
      onclick: () => setMode(mode),
    });
    modes.set(mode, button);
    segment.append(button);
  }

  const details = h('button', {
    class: 'ad-btn ghost small',
    type: 'button',
    text: 'Details',
    'data-testid': 'metadata-button',
    onclick: () => openMetadataPanel(),
  });
  const source = h('button', {
    class: 'ad-btn ghost small',
    type: 'button',
    text: 'Source',
    'data-testid': 'source-button',
    onclick: () => openSourceDialog(),
  });
  const save = h('button', {
    class: 'ad-btn primary small',
    type: 'button',
    text: 'Save',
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
    h('div', { class: 'ad-page-tools' }, segment, h('span', { class: 'ad-spacer' }), details, source, save)
  );

  const toolbar = h('div', { class: 'ad-toolbar' });
  const toolbarHost = h('div', { class: 'ad-toolbar-host' }, toolbar);
  const mount = h('div', { class: 'ad-editor-mount', 'data-testid': 'editor-mount' });
  const editorShell = h('div', { class: 'ad-editor-shell' }, mount);
  const preview = h('iframe', {
    class: 'ad-preview-frame',
    title: 'Page preview',
    sandbox: '',
    loading: 'lazy',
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
      h('span', { text: 'approximate Starlight' })
    ),
    preview
  );
  const area = h('div', { class: 'ad-editor-area', 'data-mode': state.mode }, toolbarHost, editorShell, previewPane);
  const dirty = h('span', { class: 'ad-dirty', 'data-testid': 'dirty-indicator', text: 'Saved' });
  const words = h('span', { class: 'ad-words', 'data-testid': 'word-count' });
  const status = h('span', { class: 'ad-status-msg', 'data-testid': 'status' });
  const statusbar = h(
    'div',
    { class: 'ad-statusbar' },
    dirty,
    words,
    status,
    h('span', { class: 'ad-spacer' }),
    h('span', { text: 'Ctrl+S saves' })
  );

  editorUi = { title, path: pathLabel, badge, area, toolbar, mount, preview, dirty, words, save, details, source, modes };
  workspace.replaceChildren(h('div', { class: 'ad-page' }, head, area, statusbar));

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
    });
    state.runtime = runtime;
    runtime.setInternalLinks(buildInternalLinks());
  } catch (err) {
    mount.replaceChildren(
      h('div', {
        class: 'ad-editor-error',
        text: 'The visual editor could not start for this page. Use Source to edit the Markdown directly. ' + formatError(err),
      })
    );
    setStatus('err', 'The visual editor could not start: ' + formatError(err));
  }

  refreshEditorChrome();
  setMode(state.mode, false);
  setBusy(false);
  if (state.mode !== 'edit') schedulePreview(0);
}

function setMode(mode: EditorMode, focus = true): void {
  state.mode = mode;
  if (editorUi) {
    editorUi.area.dataset.mode = mode;
    for (const [name, button] of editorUi.modes) {
      const active = name === mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }
  if (mode === 'preview' || mode === 'split') renderPreview();
  if (focus && mode !== 'preview') state.runtime?.focus();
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
  if (!state.project) {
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
      h('span', { class: 'ad-hint', text: 'Relative to ' + state.project.slug + '/. .mdx is added automatically.' })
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

  const handle = openDialog({ title: 'New page', subtitle: state.project.name, body, footer, dialogClass: 'ad-new-page-dialog' });

  create.addEventListener('click', () => {
    void (async () => {
      error.textContent = '';
      const pageTitle = titleInput.value.trim();
      let rel = pathInput.value.trim().replace(/^\/+/, '');
      if (!pageTitle) {
        error.textContent = 'A page needs a title.';
        return;
      }
      if (!rel) rel = slugFromTitle(pageTitle);
      if (!/\.mdx?$/i.test(rel)) rel += '.mdx';
      rel = rel.toLowerCase();
      const segments = rel.split('/').filter(Boolean);
      if (!segments.length || segments.some((segment) => !PATH_SEGMENT_RE.test(segment) || segment === '.' || segment === '..')) {
        error.textContent = 'Use a path such as guides/saving.mdx (letters, numbers, dots, dashes and underscores).';
        return;
      }
      if (segments.includes('images')) {
        error.textContent = 'images/ is reserved for uploaded images.';
        return;
      }
      if (!/\.mdx$/i.test(rel)) {
        error.textContent = 'Only .mdx pages are supported.';
        return;
      }
      const fullPath = projectBase() + rel;
      if (state.pages.some((entry) => entry.path === fullPath)) {
        error.textContent = 'A page already exists at that path.';
        return;
      }
      const frontmatter = createFrontmatter({
        title: pageTitle,
        description: description.value.trim(),
        sidebarLabel: '',
        sidebarOrder: null,
      });
      const raw = joinPage(frontmatter, '', { eol: 'lf', bom: false });
      setDialogBusy(handle, true);
      create.textContent = 'Creating…';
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
  const textarea = h('textarea', {
    class: 'ad-textarea ad-source-textarea',
    spellcheck: 'false',
    'data-testid': 'source-textarea',
    'aria-label': 'Page Markdown source',
    value: currentPageSource(),
  });
  const error = h('p', { class: 'ad-error', role: 'alert' });
  const body = h(
    'div',
    {},
    h('p', { class: 'ad-hint', text: 'The complete page: YAML frontmatter and Markdown/MDX body. Applying reparses the page in the visual editor.' }),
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
    text: 'Apply source',
    'data-testid': 'source-apply',
  });
  const footer = h('div', { class: 'ad-row' });
  footer.style.width = '100%';
  footer.append(h('span', { class: 'ad-spacer' }), cancel, apply);
  const handle = openDialog({
    title: 'Page source',
    subtitle: pageDisplayPath(page.path, state.config.contentRoot),
    body,
    footer,
    dialogClass: 'ad-source-dialog',
  });
  apply.addEventListener('click', () => {
    try {
      const parsed = parsePage(textarea.value);
      page.snapshot = parsed;
      page.meta = parsed.meta;
      state.runtime?.setDocument(parsed.document);
      if (editorUi) editorUi.title.value = parsed.meta.title;
      markDirty();
      handle.close();
      schedulePreview(0);
    } catch (err) {
      error.textContent = formatError(err);
    }
  });
}

function openRawBlockDialog(position: number, node: DocNode): void {
  const source = String(node.attrs?.source ?? '');
  const textarea = h('textarea', {
    class: 'ad-textarea ad-source-textarea',
    spellcheck: 'false',
    'data-testid': 'raw-block-textarea',
    'aria-label': 'Raw MDX block source',
    value: source,
  });
  const body = h(
    'div',
    {},
    h('p', {
      class: 'ad-hint',
      text: 'This block is preserved as raw MDX so the site build sees exactly what you type. It is not executed here.',
    }),
    textarea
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
    state.runtime?.updateRawBlock(position, textarea.value);
    markDirty();
    handle.close();
    schedulePreview(0);
  });
}

/* -------------------------------------------------------------- details */

function openMetadataPanel(): void {
  const page = state.page;
  if (!page || state.drawer) return;
  const meta: PageMeta = { ...page.meta };

  const title = h('input', {
    class: 'ad-input',
    type: 'text',
    value: meta.title,
    'data-testid': 'metadata-title',
    'aria-label': 'Title',
  });
  const description = h('textarea', {
    class: 'ad-textarea',
    rows: 3,
    value: meta.description,
    'data-testid': 'metadata-description',
    'aria-label': 'Description',
  });
  const sidebarLabel = h('input', {
    class: 'ad-input',
    type: 'text',
    value: meta.sidebarLabel,
    placeholder: 'Defaults to the title',
    'data-testid': 'metadata-sidebar-label',
    'aria-label': 'Sidebar label',
  });
  const sidebarOrder = h('input', {
    class: 'ad-input',
    type: 'number',
    min: 0,
    step: 1,
    value: meta.sidebarOrder === null ? '' : String(meta.sidebarOrder),
    placeholder: 'Auto',
    'data-testid': 'metadata-sidebar-order',
    'aria-label': 'Sidebar order',
  });
  const hidden = h('input', { type: 'checkbox', checked: meta.sidebarHidden, 'data-testid': 'metadata-sidebar-hidden' });
  const template = h(
    'select',
    { class: 'ad-select', 'data-testid': 'metadata-template', 'aria-label': 'Template' },
    h('option', { value: '', text: 'Standard page' }),
    h('option', { value: 'splash', text: 'Splash / landing', selected: meta.template === 'splash' })
  );
  const heroTitle = h('input', {
    class: 'ad-input',
    type: 'text',
    value: meta.heroTitle,
    'data-testid': 'metadata-hero-title',
    'aria-label': 'Hero title',
  });
  const heroTagline = h('input', {
    class: 'ad-input',
    type: 'text',
    value: meta.heroTagline,
    'data-testid': 'metadata-hero-tagline',
    'aria-label': 'Hero tagline',
  });
  const heroImage = h('input', {
    class: 'ad-input',
    type: 'text',
    value: meta.heroImage,
    placeholder: './images/hero.png',
    'data-testid': 'metadata-hero-image',
    'aria-label': 'Hero image path',
  });
  const error = h('p', { class: 'ad-error', role: 'alert' });

  let preserved: string[] = [];
  try {
    preserved = Object.keys(parseFrontmatter(page.snapshot.frontmatter)).filter((key) => !FM_KNOWN_KEYS.has(key));
  } catch {
    preserved = [];
  }

  const fields = h(
    'div',
    { class: 'ad-drawer-section' },
    h('h3', { text: 'Title and search' }),
    h('label', { class: 'ad-field' }, h('span', { text: 'Title' }), title),
    h('label', { class: 'ad-field' }, h('span', { text: 'Description' }), description)
  );
  const sidebarFields = h(
    'div',
    { class: 'ad-drawer-section' },
    h('h3', { text: 'Sidebar' }),
    h('label', { class: 'ad-field' }, h('span', { text: 'Label' }), sidebarLabel),
    h('label', { class: 'ad-field' }, h('span', { text: 'Order' }), sidebarOrder),
    h('label', { class: 'ad-check' }, hidden, h('span', { text: 'Hide from the sidebar' }))
  );
  const heroFields = h(
    'div',
    { class: 'ad-drawer-section' },
    h('h3', { text: 'Splash hero' }),
    h('label', { class: 'ad-field' }, h('span', { text: 'Hero title' }), heroTitle),
    h('label', { class: 'ad-field' }, h('span', { text: 'Tagline' }), heroTagline),
    h('label', { class: 'ad-field' }, h('span', { text: 'Image' }), heroImage),
    h('label', { class: 'ad-field' }, h('span', { text: 'Template' }), template)
  );
  const preservedSection = h(
    'div',
    { class: 'ad-drawer-section' },
    h('h3', { text: 'Preserved frontmatter' }),
    h('p', {
      class: 'ad-readonly-note',
      text: 'These keys are not shown above and will be kept exactly as they are when you save.',
    }),
    preserved.length
      ? h('ul', { class: 'ad-preserved' }, ...preserved.map((key) => h('li', { text: key })))
      : h('p', { class: 'ad-readonly-note', text: 'No extra keys.' })
  );
  const errorSection = h('div', { class: 'ad-drawer-section' }, error);
  const actions = h(
    'div',
    { class: 'ad-row' },
    h('button', {
      class: 'ad-btn ghost',
      type: 'button',
      text: 'Close',
      onclick: () => closeMetadataPanel(),
    }),
    h('span', { class: 'ad-spacer' }),
    h('button', {
      class: 'ad-btn primary',
      type: 'button',
      text: 'Apply details',
      'data-testid': 'metadata-apply',
      onclick: () => {
        error.textContent = '';
        const nextTitle = title.value.trim();
        if (!nextTitle) {
          error.textContent = 'A page needs a title.';
          title.focus();
          return;
        }
        const rawOrder = sidebarOrder.value.trim();
        const order = rawOrder === '' ? null : Number(rawOrder);
        if (order !== null && (!Number.isFinite(order) || !Number.isInteger(order) || order < 0)) {
          error.textContent = 'Sidebar order must be a whole number, or empty.';
          sidebarOrder.focus();
          return;
        }
        const next: PageMeta = {
          title: nextTitle,
          description: description.value.trim(),
          sidebarLabel: sidebarLabel.value.trim(),
          sidebarOrder: order,
          sidebarHidden: hidden.checked,
          template: template.value === 'splash' ? 'splash' : '',
          heroTitle: heroTitle.value.trim(),
          heroTagline: heroTagline.value.trim(),
          heroImage: heroImage.value.trim(),
          hasHero: Boolean(heroTitle.value.trim() || heroTagline.value.trim() || heroImage.value.trim()),
        };
        page.meta = next;
        if (editorUi) editorUi.title.value = next.title;
        markDirty();
        closeMetadataPanel();
        schedulePreview(0);
        toast('ok', 'Page details updated', 'Not committed yet. Save to write the frontmatter.');
      },
    })
  );
  const drawer = h(
    'div',
    { class: 'ad-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ad-drawer-title' },
    h(
      'div',
      { class: 'ad-drawer-head' },
      h('h2', { class: 'ad-drawer-title', id: 'ad-drawer-title', text: 'Page details' }),
      h('button', {
        class: 'ad-x',
        type: 'button',
        'aria-label': 'Close details',
        text: '×',
        onclick: () => closeMetadataPanel(),
      })
    ),
    h('div', { class: 'ad-drawer-body' }, fields, sidebarFields, heroFields, preservedSection, errorSection, actions)
  );
  const backdrop = h('div', { class: 'ad-drawer-backdrop' });
  const layer = h('div', { class: 'ad-drawer-layer', 'data-testid': 'metadata-panel' }, backdrop, drawer);
  backdrop.addEventListener('click', () => closeMetadataPanel());
  state.drawer = layer;
  state.drawerReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.body.append(layer);
  title.focus();
}

function closeMetadataPanel(): void {
  const layer = state.drawer;
  if (!layer) return;
  state.drawer = null;
  layer.remove();
  const target = state.drawerReturnFocus;
  state.drawerReturnFocus = null;
  if (target && target.isConnected) target.focus();
}

/* ---------------------------------------------------------------- links */

function relativePageHref(fromPath: string, toPath: string): string {
  const fromRel = pageDisplayPath(fromPath, state.config.contentRoot);
  const toRel = pageDisplayPath(toPath, state.config.contentRoot);
  const fromDir = fromRel.split('/').filter(Boolean).slice(0, -1);
  const toSegments = toRel.split('/').filter(Boolean);
  let common = 0;
  while (common < fromDir.length && common < toSegments.length - 1 && fromDir[common] === toSegments[common]) common += 1;
  const up = fromDir.length - common;
  let target = toSegments.slice(common).join('/');
  target = target.replace(/\.mdx?$/i, '');
  if (target === 'index') target = '';
  else if (target.endsWith('/index')) target = target.slice(0, -'/index'.length);
  if (target && !target.endsWith('/')) target += '/';
  return (up ? '../'.repeat(up) : './') + target;
}

function buildInternalLinks(): EditorPageLink[] {
  const page = state.page;
  if (!page) return [];
  return state.pages
    .filter((entry) => entry.path !== page.path)
    .map((entry) => ({ label: pageLabel(entry.path), href: relativePageHref(page.path, entry.path) }));
}

/* --------------------------------------------------------------- review */

function openReview(): void {
  const page = state.page;
  const runtime = state.runtime;
  if (!page || !runtime || state.busy) return;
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

  commit.addEventListener('click', () => {
    void (async () => {
      if (errorIssues.length) return;
      commit.disabled = true;
      cancel.disabled = true;
      message.disabled = true;
      status.className = 'ad-review-status';
      status.textContent = 'Committing…';
      try {
        await commitPage({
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
        status.className = 'ad-review-status is-error';
        status.textContent = formatError(err);
        commit.disabled = false;
        cancel.disabled = false;
        message.disabled = false;
        setStatus('err', 'Save failed: ' + formatError(err));
      }
    })();
  });
}

interface CommitPlan {
  message: string;
  content: string;
  pending: PendingImage[];
  expected: Record<string, string | null>;
}

async function commitPage(plan: CommitPlan): Promise<void> {
  const page = state.page;
  if (!page) throw new Error('No page is open.');
  const client = requireClient();
  setBusy(true);
  try {
    const files: CommitFile[] = [{ path: page.path, content: plan.content }];
    for (const image of plan.pending) {
      files.push({ path: image.repoPath, content: { base64: image.base64 }, encoding: 'base64' });
    }
    const result = await client.commitFiles({ message: plan.message, files, expectedShas: plan.expected });
    const fresh = await readTextStable(page.path, plan.content);
    const parsed = parsePage(plan.content);
    page.sha = fresh?.sha ?? page.sha ?? null;
    page.snapshot = parsed;
    page.meta = parsed.meta;
    page.dirty = false;
    page.isNew = false;
    // Keep the locally uploaded bytes on screen after the commit; the raw GitHub
    // URL can take a moment to become available. The cache stays data-only for
    // this tab and is cleared when another page is opened.
    for (const image of plan.pending) state.imageCache.set(image.src, image.dataUrl);
    state.pending.clear();
    state.imageDirCache.clear();
    const entry = state.pages.find((item) => item.path === page.path);
    if (entry) entry.sha = page.sha ?? '';
    else state.pages.push({ path: page.path, name: page.path.split('/').pop() ?? page.path, sha: page.sha ?? '' });
    state.pages.sort(byPath);
    renderRail();
    refreshEditorChrome();
    if (editorUi) editorUi.title.value = page.meta.title;
    state.runtime?.refreshImages();
    schedulePreview(0);
    setStatus('ok', 'Committed ' + pageDisplayPath(page.path, state.config.contentRoot) + '.', result.commitUrl);
    toast(
      'ok',
      'Saved to GitHub',
      plural(files.length, 'file') + ' in one commit: ' + result.commitSha.slice(0, 7),
      result.commitUrl
    );
  } finally {
    setBusy(false);
  }
}
