/*
 * Documentation console.
 *
 * GitHub is the backend: this page holds no secret of its own, it commits through
 * the Contents API with a token you paste in. That token stays in this browser and
 * is never written to the repository.
 *
 * Two rules run through this file. Every value that reaches a write call is
 * validated first (slug, page path, hex colour), because a data file is data and
 * must never be able to break out of a stylesheet or a directory. And the markdown
 * preview is rendered inside a sandboxed iframe, so pasted HTML cannot script this
 * page - which is exactly where the token lives.
 */
import { marked } from 'marked';
import { parseDocument } from 'yaml';

const LS_TOKEN = 'vw.docs.token';
const LS_THEME = 'vw.docs.theme';

const DEFAULT_ACCENT = '#bfe97e';
const DEFAULT_ACCENT_LIGHT = '#3d6a12';
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const PATH_RE = /^[a-zA-Z0-9][a-zA-Z0-9\-_/]*$/;
const HEX_RE = /^#[0-9a-f]{6}$/i;
const RESERVED = ['admin', '_astro', 'pagefind', 'assets', 'mark', '404'];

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

interface RepoFile {
  path: string;
  name: string;
  sha: string;
}

interface OpenPage {
  path: string;
  sha: string | null;
  fm: string;
  body: string;
  dirty: boolean;
}

class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const enc = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function b64encode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function b64decode(value: string): string {
  const binary = atob(value.replace(/\s/g, ''));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** Split a page into its YAML frontmatter and its markdown body. */
export function splitPage(raw: string): { fm: string; body: string } {
  const match = raw.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { fm: '', body: raw };
  return { fm: match[1], body: raw.slice(match[0].length).replace(/^\r?\n/, '') };
}

/** Rebuild a page file from parts. */
export function joinPage(fm: string, body: string): string {
  return '---\n' + fm.trimEnd() + '\n---\n\n' + body.replace(/^\n+/, '');
}

function topos(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function prettify(slug: string): string {
  return slug
    .split('-')
    .map((word) => (word ? word[0].toUpperCase() + word.slice(1) : word))
    .join(' ');
}

function validSlug(value: string): boolean {
  return SLUG_RE.test(value) && RESERVED.indexOf(value) < 0;
}

function validPath(value: string): boolean {
  return (
    PATH_RE.test(value) &&
    value.indexOf('..') < 0 &&
    value.indexOf('//') < 0 &&
    value.length < 160
  );
}

function hexValue(value: string): string {
  const text = (value || '').trim();
  return HEX_RE.test(text) ? text.toLowerCase() : '';
}

class Api {
  constructor(private token: string, private repo: string, private branch: string) {}

  private async call(method: string, sub: string, payload?: unknown) {
    const res = await fetch('https://api.github.com/repos/' + this.repo + sub, {
      method,
      headers: {
        Authorization: 'Bearer ' + this.token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) {
      const message = (data && (data.message as string)) || res.statusText;
      throw new ApiError(res.status, message);
    }
    return data;
  }

  /** Repository metadata; doubles as the token check. */
  ping() {
    return this.call('GET', '');
  }

  list(path: string): Promise<Array<{ path: string; name: string; type: string; sha: string }>> {
    return this.call('GET', '/contents/' + topos(path) + '?ref=' + encodeURIComponent(this.branch));
  }

  read(path: string) {
    return this.call('GET', '/contents/' + topos(path) + '?ref=' + encodeURIComponent(this.branch));
  }

  /** Decoded file text and blob sha, or null when the file does not exist. */
  async readText(path: string): Promise<{ text: string; sha: string } | null> {
    try {
      const data = await this.read(path);
      return { text: b64decode(data.content).replace(/^\uFEFF/, ''), sha: data.sha };
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  write(path: string, content: string, message: string, sha: string | null) {
    return this.call('PUT', '/contents/' + topos(path), {
      message,
      content: b64encode(content),
      branch: this.branch,
      ...(sha ? { sha } : {}),
    });
  }

  remove(path: string, sha: string, message: string) {
    return this.call('DELETE', '/contents/' + topos(path), { message, sha, branch: this.branch });
  }
}

/** Walk a directory of the repository and collect markdown pages. */
async function walk(api: Api, dir: string, depth: number): Promise<RepoFile[]> {
  const found: RepoFile[] = [];
  let items: Array<{ path: string; name: string; type: string; sha: string }>;
  try {
    items = await api.list(dir);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return found;
    throw err;
  }
  for (const item of items) {
    if (item.type === 'dir') {
      if (depth > 0) found.push(...(await walk(api, item.path, depth - 1)));
    } else if (/\.mdx?$/.test(item.name)) {
      found.push({ path: item.path, name: item.name, sha: item.sha });
    }
  }
  return found;
}

const PREVIEW_TOKENS = {
  dark: { bg: '#0b0e0c', ink: '#a7b1a2', strong: '#edf0e8', surface: '#11150f', surface2: '#171d16', line: '#242c24', accent: '#bfe97e' },
  light: { bg: '#fbfaf4', ink: '#4c5548', strong: '#131711', surface: '#f5f4ea', surface2: '#edecdf', line: '#dcdbcb', accent: '#3d6a12' },
};

/** Stylesheet for the sandboxed preview document. */
function previewCss(theme: 'dark' | 'light'): string {
  const t = PREVIEW_TOKENS[theme];
  return (
    '*{box-sizing:border-box}' +
    'body{margin:0;padding:1.4rem 1.5rem;background:' + t.bg + ';color:' + t.ink + ';font:15px/1.72 Inter,system-ui,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}' +
    'h1,h2,h3{color:' + t.strong + ';font-family:"Bricolage Grotesque",Inter,system-ui,sans-serif;letter-spacing:-0.015em;line-height:1.25;margin:1.5em 0 0.5em}' +
    'h1{font-size:1.65rem;margin-top:0.1em}' +
    'h2{font-size:1.25rem;padding-top:0.95rem;border-top:1px solid ' + t.line + '}' +
    'h3{font-size:1.05rem}' +
    'p,ul,ol,blockquote{margin:0 0 1em}' +
    'a{color:' + t.accent + '}' +
    'code{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:0.85em;background:' + t.surface2 + ';padding:0.1em 0.3em;border-radius:0.25rem}' +
    'pre{background:' + t.surface + ';border:1px solid ' + t.line + ';border-radius:0.5rem;padding:0.8rem 1rem;overflow:auto}' +
    'pre code{background:none;padding:0}' +
    'table{border-collapse:collapse;font-size:0.9rem;margin:0 0 1em}' +
    'th,td{border:1px solid ' + t.line + ';padding:0.4rem 0.6rem;text-align:left}' +
    'blockquote{padding-left:1rem;border-left:2px solid ' + t.line + '}' +
    'img{max-width:100%}'
  );
}

export function start(config: ConsoleConfig) {
  const root = document.getElementById('app')!;

  let token = localStorage.getItem(LS_TOKEN) ?? '';
  let api: Api | null = null;
  let presets: Preset[] = [];
  let projects: ProjectMeta[] = [];
  let projectsSha = '';
  let rail: 'projects' | 'pages' = 'projects';
  let project: ProjectMeta | null = null;
  let pages: RepoFile[] = [];
  let page: OpenPage | null = null;
  let filter = '';
  // Set by the editor while a page is open: repaints the preview from current state.
  let onPreview: (() => void) | null = null;

  document.getElementById('theme-toggle')?.addEventListener('click', () => toggleTheme());
  document.getElementById('signout')?.addEventListener('click', () => signOut());

  const setStatus = (kind: 'ok' | 'warn' | 'err' | 'idle', text: string, href?: string) => {
    const local = document.getElementById('status');
    const bar = local ?? document.getElementById('status-global');
    if (!bar) return;
    // the editor has its own status line; do not leave a stale one in the rail
    if (local) {
      const global = document.getElementById('status-global');
      if (global) {
        global.textContent = '';
        global.className = 'ad-status is-idle';
      }
    }
    bar.className = 'ad-status is-' + kind;
    bar.innerHTML = href
      ? enc(text) + ' <a href="' + enc(href) + '" target="_blank" rel="noreferrer">open</a>'
      : enc(text);
  };

  const markDirty = () => {
    if (!page) return;
    page.dirty = true;
    const badge = document.getElementById('page-path');
    if (badge && !badge.textContent!.endsWith(' *')) badge.textContent += ' *';
  };

  const guardDirty = (): boolean => {
    if (!page?.dirty) return true;
    return confirm('You have unsaved changes on this page. Discard them?');
  };

  window.addEventListener('beforeunload', (event) => {
    if (page?.dirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  function toggleTheme() {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem(LS_THEME, next);
    onPreview?.();
  }

  function signOut() {
    if (!token) return;
    if (!guardDirty()) return;
    localStorage.removeItem(LS_TOKEN);
    token = '';
    api = null;
    page = null;
    project = null;
    projects = [];
    pages = [];
    rail = 'projects';
    renderConnect();
  }

  function errorText(err: unknown): string {
    return err instanceof ApiError ? err.message : String(err);
  }

  /* ------------------------------------------------------------- connect */
  function renderConnect(error?: string) {
    root.innerHTML =
      '<div class="ad-connect">' +
      '<h1>Documentation console</h1>' +
      '<p>Editing <strong>' + enc(config.repo) + '</strong> on branch <strong>' + enc(config.branch) + '</strong>. ' +
      'Paste a fine-grained GitHub token that can read and write this repository. ' +
      'It is stored in this browser only and never leaves it.</p>' +
      (error ? '<p class="ad-error">' + enc(error) + '</p>' : '') +
      '<label class="ad-field"><span>GitHub token</span>' +
      '<input id="token" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_..."></label>' +
      '<div class="ad-row">' +
      '<button id="connect" class="ad-btn primary">Connect</button>' +
      '<button id="theme" class="ad-btn ghost">Toggle theme</button>' +
      '</div>' +
      '<p class="ad-hint">Create one at <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">' +
      'Personal access tokens</a> with <em>Repository access: only ' + enc(config.repo) + '</em> and ' +
      '<em>Permissions: Contents - Read and write</em>. Revoke it any time; nothing breaks until the next save.</p>' +
      '</div>';

    document.getElementById('theme')!.addEventListener('click', toggleTheme);
    const input = document.getElementById('token') as HTMLInputElement;
    input.focus();
    const button = document.getElementById('connect') as HTMLButtonElement;

    const connect = async () => {
      const value = input.value.trim();
      if (!value) {
        input.focus();
        return;
      }
      button.disabled = true;
      button.textContent = 'Checking...';
      try {
        const candidate = new Api(value, config.repo, config.branch);
        const info = await candidate.ping();
        if (!info || !info.permissions || info.permissions.push !== true) {
          throw new ApiError(403, 'This token can read the repository but not write to it. Set Contents to Read and write.');
        }
        token = value;
        api = candidate;
        localStorage.setItem(LS_TOKEN, value);
        await boot();
      } catch (err) {
        button.disabled = false;
        button.textContent = 'Connect';
        const message =
          err instanceof ApiError
            ? err.status === 401
              ? 'Token rejected (401). Check that it is current and has Contents access.'
              : err.status === 404
                ? 'Token cannot see ' + config.repo + '. Add the repository to the token scope.'
                : err.message
            : String(err);
        renderConnect(message);
      }
    };

    button.addEventListener('click', connect);
    input.addEventListener('keydown', (event) => {
      if ((event as KeyboardEvent).key === 'Enter') connect();
    });
  }

  /* --------------------------------------------------------------- shell */
  function renderShell() {
    root.innerHTML =
      '<div class="ad-grid">' +
      '<aside class="ad-list">' +
      '<div id="rail-head" class="ad-rail-head"></div>' +
      '<div id="rail" class="ad-files"></div>' +
      '<div id="rail-foot" class="ad-list-foot"></div>' +
      '<div id="status-global" class="ad-status is-idle"></div>' +
      '</aside>' +
      '<section id="editor" class="ad-editor"><div class="ad-empty">Loading...</div></section>' +
      '</div>';
  }

  function renderRail() {
    const head = document.getElementById('rail-head')!;
    const foot = document.getElementById('rail-foot')!;

    if (rail === 'projects') {
      head.innerHTML =
        '<div class="ad-list-head">' +
        '<input id="filter" type="search" placeholder="Filter projects" spellcheck="false">' +
        '<button id="new-project" class="ad-btn small">New</button>' +
        '</div>';
      foot.innerHTML =
        '<button id="reload" class="ad-btn ghost small">Reload</button>' +
        '<button id="site-home" class="ad-btn ghost small">Site home</button>';

      const filterInput = document.getElementById('filter') as HTMLInputElement;
      filterInput.value = filter;
      filterInput.addEventListener('input', () => {
        filter = filterInput.value.toLowerCase();
        renderProjectList();
      });
      document.getElementById('new-project')!.addEventListener('click', () => renderProjectForm(null));
      document.getElementById('reload')!.addEventListener('click', () => loadProjects());
      document.getElementById('site-home')!.addEventListener('click', () => openSiteHome());
      renderProjectList();
      return;
    }

    head.innerHTML =
      '<div class="ad-list-head">' +
      '<button id="back" class="ad-btn ghost small">All projects</button>' +
      (project ? '<button id="settings" class="ad-btn ghost small">Project</button>' : '') +
      '</div>' +
      '<div id="rail-title" class="ad-rail-title"></div>' +
      '<div class="ad-list-head">' +
      '<input id="filter" type="search" placeholder="Filter pages" spellcheck="false">' +
      (project ? '<button id="new-page" class="ad-btn small">New</button>' : '') +
      '</div>';
    foot.innerHTML = '';
    const title = document.getElementById('rail-title')!;
    title.textContent = project ? project.name : 'Site home';
    renderPages();

    document.getElementById('back')!.addEventListener('click', () => {
      if (!guardDirty()) return;
      rail = 'projects';
      project = null;
      page = null;
      filter = '';
      renderRail();
      renderPane('<div class="ad-empty">Pick a project.</div>');
    });
    const settingsButton = document.getElementById('settings');
    settingsButton?.addEventListener('click', () => {
      if (project) renderProjectForm(project);
    });
    const newPageButton = document.getElementById('new-page');
    newPageButton?.addEventListener('click', () => newPage());
    const filterInput = document.getElementById('filter') as HTMLInputElement;
    filterInput.value = filter;
    filterInput.addEventListener('input', () => {
      filter = filterInput.value.toLowerCase();
      renderPages();
    });
  }

  function renderProjectList() {
    const box = document.getElementById('rail');
    if (!box) return;
    const visible = projects.filter((item) => (item.name + ' ' + item.slug).toLowerCase().includes(filter));
    if (!visible.length) {
      box.innerHTML =
        '<p class="ad-hint">' + (projects.length ? 'No project matches.' : 'No projects yet. Create one.') + '</p>';
      return;
    }
    box.innerHTML = visible
      .map((item) => {
        const active =
          page && project && page.path.indexOf(config.contentRoot + '/' + item.slug + '/') === 0 ? ' is-active' : '';
        const count = item.pages === 1 ? '1 page' : item.pages + ' pages';
        return (
          '<button class="ad-file ad-project' + active + '" data-slug="' + enc(item.slug) + '">' +
          '<span class="ad-project-name">' +
          '<span class="ad-dot" style="background:' + enc(item.accent) + '"></span>' +
          enc(item.name) +
          '</span>' +
          '<span class="ad-project-meta">' + enc(item.slug) + ' / ' + enc(count) + '</span>' +
          '</button>'
        );
      })
      .join('');
    box.querySelectorAll<HTMLButtonElement>('.ad-project').forEach((button) => {
      button.addEventListener('click', () => openProject(button.dataset.slug!));
    });
  }

  /* ---------------------------------------------------------- page list */
  function renderPages() {
    const box = document.getElementById('rail');
    if (!box) return;
    const visible = pages.filter((file) => file.path.toLowerCase().includes(filter));
    if (!visible.length) {
      box.innerHTML = '<p class="ad-hint">' + (pages.length ? 'No page matches.' : 'No pages yet. Create one.') + '</p>';
      return;
    }
    const base = project ? config.contentRoot + '/' + project.slug + '/' : config.contentRoot + '/';
    const groups = new Map<string, RepoFile[]>();
    for (const file of visible) {
      const rel = file.path.slice(base.length);
      const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir)!.push(file);
    }
    let out = '';
    for (const [dir, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      out +=
        '<div class="ad-group">' + (dir ? enc(dir) : project ? 'Pages' : 'Site') + '</div>' +
        items
          .map((file) => {
            const rel = file.path.slice(base.length);
            const active = page?.path === file.path ? ' is-active' : '';
            const label = rel
              .replace(/\.mdx?$/, '')
              .split('/')
              .pop()!
              .replace(/[-_]+/g, ' ')
              .replace(/^./, (c) => c.toUpperCase());
            return '<button class="ad-file' + active + '" data-path="' + enc(file.path) + '">' + enc(label) + '</button>';
          })
          .join('');
    }
    box.innerHTML = out;
    box.querySelectorAll<HTMLButtonElement>('.ad-file').forEach((button) => {
      button.addEventListener('click', () => openPage(button.dataset.path!));
    });
  }

  function renderPane(html: string) {
    onPreview = null;
    document.getElementById('editor')!.innerHTML = html;
  }

  /* ------------------------------------------------------------ projects */
  async function loadProjects() {
    if (!api) return;
    setStatus('idle', 'Loading projects...');
    try {
      const file = await api.readText(config.projectsFile);
      projectsSha = file?.sha ?? '';
      let declared: Partial<ProjectMeta>[] = [];
      if (file) {
        try {
          const parsed = JSON.parse(file.text || '[]');
          if (Array.isArray(parsed)) declared = parsed;
        } catch {
          declared = [];
        }
      }

      if (!presets.length) {
        const presetFile = await api.readText(config.presetsFile);
        if (presetFile) {
          try {
            const parsed = JSON.parse(presetFile.text || '[]');
            if (Array.isArray(parsed)) presets = parsed;
          } catch {
            presets = [];
          }
        }
      }

      const tree = await walk(api, config.contentRoot, 2);
      const counted = new Map<string, number>();
      for (const file of tree) {
        const rel = file.path.slice(config.contentRoot.length + 1);
        const segments = rel.split('/');
        if (segments.length < 2) continue;
        counted.set(segments[0], (counted.get(segments[0]) || 0) + 1);
      }

      const byslug = new Map<string, Partial<ProjectMeta>>();
      for (const entry of declared) if (entry && typeof entry.slug === 'string') byslug.set(entry.slug, entry);
      const slugs = [...new Set([...counted.keys(), ...byslug.keys()])];

      projects = slugs
        .map((slug) => {
          const entry = byslug.get(slug) || {};
          return {
            slug,
            name: entry.name || prettify(slug),
            description: entry.description || '',
            accent: hexValue(entry.accent || '') || DEFAULT_ACCENT,
            accentLight: hexValue(entry.accentLight || '') || DEFAULT_ACCENT_LIGHT,
            order: typeof entry.order === 'number' ? entry.order : 99,
            pages: counted.get(slug) || 0,
          } as ProjectMeta;
        })
        .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

      renderRail();
      const totalPages = [...counted.values()].reduce((sum, count) => sum + count, 0);
      setStatus('ok', projects.length + ' projects · ' + totalPages + ' pages');
    } catch (err) {
      setStatus('err', 'Could not load projects: ' + errorText(err));
    }
  }

  /** Write the project list, retrying once if someone else committed first. */
  /**
   * Write the project list. GitHub's contents API can answer with the previous
   * commit for a moment right after a write, so a conflict is retried with a
   * short backoff instead of being reported as a failure.
   */
  /**
   * Write the project list. The sha we keep from the last write is the only one
   * we trust: a read straight after a commit can still describe the commit
   * before it, which makes the follow-up save look like a conflict.
   */
  async function writeProjects(entries: ProjectMeta[], message: string) {
    if (!api) throw new ApiError(0, 'Not connected');
    const payload = JSON.stringify(entries, null, 2) + '\n';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const result = await api.write(config.projectsFile, payload, message, projectsSha || null);
        projectsSha = result.content.sha;
        return;
      } catch (err) {
        const retryable = err instanceof ApiError && (err.status === 409 || err.status === 422);
        if (attempt < 3 && retryable) {
          await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1) * 2));
          const fresh = await api.readText(config.projectsFile);
          projectsSha = fresh?.sha ?? '';
          continue;
        }
        throw err;
      }
    }
  }
  function projectEntries(): ProjectMeta[] {
    return projects.map((item) => ({
      slug: item.slug,
      name: item.name,
      description: item.description,
      accent: item.accent,
      accentLight: item.accentLight,
      order: item.order,
    }));
  }

  async function openProject(slug: string, seed?: RepoFile[]) {
    if (!api || !guardDirty()) return;
    project = projects.find((item) => item.slug === slug) || null;
    if (!project) return;
    rail = 'pages';
    page = null;
    filter = '';
    renderRail();
    renderPane('<div class="ad-empty">Pick a page, or create one.</div>');
    if (seed) {
      pages = seed;
      project.pages = seed.length;
      renderPages();
    } else {
      await loadPages();
    }
  }

  async function openSiteHome() {
    if (!api || !guardDirty()) return;
    project = null;
    rail = 'pages';
    page = null;
    filter = '';
    renderRail();
    pages = [{ path: config.contentRoot + '/index.mdx', name: 'index.mdx', sha: '' }];
    renderPages();
    await openPage(config.contentRoot + '/index.mdx');
  }

  async function loadPages() {
    if (!api || !project) return;
    setStatus('idle', 'Loading pages...');
    try {
      pages = (await walk(api, config.contentRoot + '/' + project.slug, 2)).sort((a, b) => a.path.localeCompare(b.path));
      renderPages();
      setStatus('ok', pages.length + ' pages in ' + project.slug);
      project.pages = pages.length;
    } catch (err) {
      setStatus('err', 'Could not list pages: ' + errorText(err));
    }
  }

  /* --------------------------------------------------------- project form */
  function renderProjectForm(meta: ProjectMeta | null, error?: string) {
    const isNew = !meta;
    const accent = meta?.accent || DEFAULT_ACCENT;
    const accentLight = meta?.accentLight || DEFAULT_ACCENT_LIGHT;
    const order = meta ? String(meta.order) : String(projects.length + 1);

    renderPane(
      '<div class="ad-editor-head">' +
      '<code class="ad-path">' + (isNew ? 'new project' : enc(meta!.slug)) + '</code>' +
      '<span id="status" class="ad-status is-idle"></span>' +
      '</div>' +
      (error ? '<p class="ad-error">' + enc(error) + '</p>' : '') +
      '<div class="ad-fields">' +
      '<label class="ad-field title"><span>Name</span><input id="p-name" value="' + enc(meta?.name || '') + '" placeholder="Voxel World"></label>' +
      '<label class="ad-field order"><span>Order</span><input id="p-order" type="number" value="' + enc(order) + '"></label>' +
      '</div>' +
      '<label class="ad-field"><span>Slug (URL segment, permanent)</span><input id="p-slug" value="' + enc(meta?.slug || '') + '" spellcheck="false" placeholder="voxelworld"' + (isNew ? '' : ' disabled') + '></label>' +
      '<label class="ad-field"><span>Description</span><textarea id="p-desc" rows="3" maxlength="220" placeholder="One sentence about the project.">' + enc(meta?.description || '') + '</textarea></label>' +
      '<div class="ad-field"><span>Accent preset</span><div id="p-presets" class="ad-swatches"></div></div>' +
      '<div class="ad-fields-2">' +
      '<label class="ad-field"><span>Dark accent</span><input id="p-dark" value="' + enc(accent) + '" spellcheck="false"></label>' +
      '<label class="ad-field"><span>Light accent</span><input id="p-light" value="' + enc(accentLight) + '" spellcheck="false"></label>' +
      '</div>' +
      '<div class="ad-actions">' +
      '<button id="p-save" class="ad-btn primary">' + (isNew ? 'Create project' : 'Save project') + '</button>' +
      (isNew ? '' : '<button id="p-delete" class="ad-btn danger">Delete project</button>') +
      '</div>'
    );

    const swatches = document.getElementById('p-presets')!;
    swatches.innerHTML = presets.length
      ? presets
          .map((preset) => {
            const dark = hexValue(preset.dark);
            const light = hexValue(preset.light);
            if (!dark || !light) return '';
            return (
              '<button type="button" class="ad-swatch" data-dark="' + enc(dark) + '" data-light="' + enc(light) + '" title="' + enc(preset.name) + '">' +
              '<span style="background:' + enc(dark) + '"></span>' +
              '<span style="background:' + enc(light) + '"></span>' +
              '<em>' + enc(preset.name) + '</em>' +
              '</button>'
            );
          })
          .join('')
      : '<span class="ad-hint">No presets found in ' + enc(config.presetsFile) + '.</span>';

    swatches.querySelectorAll<HTMLButtonElement>('.ad-swatch').forEach((button) => {
      button.addEventListener('click', () => {
        (document.getElementById('p-dark') as HTMLInputElement).value = button.dataset.dark!;
        (document.getElementById('p-light') as HTMLInputElement).value = button.dataset.light!;
      });
    });

    document.getElementById('p-save')!.addEventListener('click', async () => {
      if (!api) return;
      const name = (document.getElementById('p-name') as HTMLInputElement).value.trim();
      const slug = (document.getElementById('p-slug') as HTMLInputElement).value.trim().toLowerCase();
      const description = (document.getElementById('p-desc') as HTMLTextAreaElement).value.trim();
      const darkInput = (document.getElementById('p-dark') as HTMLInputElement).value;
      const lightInput = (document.getElementById('p-light') as HTMLInputElement).value;
      const orderInput = Number((document.getElementById('p-order') as HTMLInputElement).value);
      const dark = hexValue(darkInput);
      const light = hexValue(lightInput);

      if (!name) return setStatus('err', 'A project needs a name.');
      if (!validSlug(slug)) return setStatus('err', 'Slug: lowercase letters, numbers and dashes, starting with a letter or number.');
      if (!dark || !light) return setStatus('err', 'Accents must be plain hex, like #bfe97e.');
      if (isNew && projects.some((item) => item.slug === slug)) return setStatus('err', 'That slug is already used.');

      const entry: ProjectMeta = {
        slug,
        name,
        description,
        accent: dark,
        accentLight: light,
        order: Number.isFinite(orderInput) ? orderInput : projects.length + 1,
      };
      const next = isNew ? [...projectEntries(), entry] : projectEntries().map((item) => (item.slug === slug ? entry : item));
      setStatus('idle', 'Saving...');
      try {
        await writeProjects(next, (isNew ? 'docs: add project ' : 'docs: update project ') + slug);
        if (isNew) {
          const fm = [
            'title: ' + name,
            ...(description ? ['description: ' + description] : []),
            'sidebar:',
            '  label: Overview',
            '  order: 1',
            'prev: false',
          ].join('\n');
          await api.write(config.contentRoot + '/' + slug + '/index.mdx', joinPage(fm, ''), 'docs: start project ' + slug, null);
        }
        const stored: ProjectMeta = { ...entry, pages: isNew ? 1 : meta ? meta.pages : 0 };
        const index = projects.findIndex((item) => item.slug === slug);
        if (index >= 0) projects[index] = stored;
        else projects.push(stored);
        projects.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
        await openProject(
          slug,
          isNew ? [{ path: config.contentRoot + '/' + slug + '/index.mdx', name: 'index.mdx', sha: '' }] : undefined
        );
        setStatus('ok', (isNew ? 'Created ' : 'Saved ') + slug + '. The site rebuilds in about a minute.');
      } catch (err) {
        setStatus('err', 'Save failed: ' + errorText(err));
      }
    });

    const removeButton = document.getElementById('p-delete');
    removeButton?.addEventListener('click', async () => {
      if (!api || !meta) return;
      const typed = prompt(
        'Delete "' + meta.name + '", its ' + meta.pages + ' page(s) and its entry in ' + config.projectsFile + '.\n\nType the slug to confirm:',
        ''
      );
      if ((typed || '').trim() !== meta.slug) return setStatus('warn', 'Nothing deleted.');
      setStatus('idle', 'Deleting...');
      try {
        const doomed = await walk(api, config.contentRoot + '/' + meta.slug, 2);
        for (const file of doomed) {
          await api.remove(file.path, file.sha, 'docs: remove ' + file.path.slice(config.contentRoot.length + 1));
        }
        await writeProjects(
          projectEntries().filter((item) => item.slug !== meta.slug),
          'docs: remove project ' + meta.slug
        );
        projects = projects.filter((item) => item.slug !== meta.slug);
        rail = 'projects';
        project = null;
        page = null;
        renderRail();
        renderPane('<div class="ad-empty">Deleted ' + enc(meta.slug) + ' and ' + doomed.length + ' page(s).</div>');
        setStatus('ok', 'Deleted ' + meta.slug + '. The site rebuilds in about a minute.');
      } catch (err) {
        setStatus('err', 'Delete failed: ' + errorText(err));
      }
    });
  }

  /* --------------------------------------------------------------- editor */
  async function openPage(path: string) {
    if (!api || !guardDirty()) return;
    setStatus('idle', 'Loading ' + path + '...');
    try {
      const data = await api.read(path);
      const raw = b64decode(data.content);
      const { fm, body } = splitPage(raw);
      page = { path, sha: data.sha, fm, body, dirty: false };
      renderEditor();
      renderPages();
      setStatus('idle', 'Loaded ' + path.slice(config.contentRoot.length + 1));
    } catch (err) {
      setStatus('err', 'Could not open page: ' + errorText(err));
    }
  }

  function fieldValue(doc: ReturnType<typeof parseDocument>, key: string): string {
    const value = doc.get(key);
    return value === undefined || value === null ? '' : String(value);
  }

  function livePath(path: string): string {
    const rel = path.slice(config.contentRoot.length + 1).replace(/\.mdx?$/, '');
    if (rel === 'index') return config.siteBase + '/';
    return config.siteBase + '/' + rel + '/';
  }

  function renderEditor() {
    if (!page) return;
    const doc = parseDocument(page.fm || '');
    const rel = page.path.slice(config.contentRoot.length + 1);

    renderPane(
      '<div class="ad-editor-head">' +
      '<code id="page-path" class="ad-path">' + enc(rel) + '</code>' +
      '<a class="ad-btn ghost small" href="' + enc(livePath(page.path)) + '" target="_blank" rel="noreferrer">View live</a>' +
      '</div>' +
      '<div class="ad-fields">' +
      '<label class="ad-field title"><span>Title</span><input id="f-title" value="' + enc(fieldValue(doc, 'title')) + '"></label>' +
      '<label class="ad-field order"><span>Order</span><input id="f-order" type="number" value="' + enc(String(doc.getIn(['sidebar', 'order']) ?? '')) + '"></label>' +
      '<label class="ad-field span"><span>Description</span><textarea id="f-desc" rows="2" maxlength="160">' + enc(fieldValue(doc, 'description')) + '</textarea></label>' +
      '</div>' +
      '<div class="ad-tabs">' +
      '<button id="tab-write" class="ad-tab is-active">Markdown</button>' +
      '<button id="tab-preview" class="ad-tab">Preview</button>' +
      '</div>' +
      '<textarea id="f-body" class="ad-body" spellcheck="false"></textarea>' +
      '<div id="preview-host" class="ad-preview-host" hidden></div>' +
      '<div class="ad-actions">' +
      '<button id="save" class="ad-btn primary">Save to GitHub</button>' +
      '<button id="delete" class="ad-btn danger">Delete page</button>' +
      '<span id="status" class="ad-status is-idle"></span>' +
      '</div>'
    );

    const bodyEl = document.getElementById('f-body') as HTMLTextAreaElement;
    bodyEl.value = page.body;
    const previewHost = document.getElementById('preview-host')!;

    bodyEl.addEventListener('input', markDirty);
    ['f-title', 'f-desc', 'f-order'].forEach((id) =>
      document.getElementById(id)!.addEventListener('input', markDirty)
    );

    /* The preview never touches this document: marked does not sanitise, and a
     * pasted <img onerror> would otherwise run here with access to localStorage.
     *
     * Every show builds a fresh frame and sets srcdoc before attaching it. Reusing
     * one frame means a navigation issued in the same tick as the pane swap can be
     * dropped, which is what left the pane blank until something forced a repaint. */
    const showPreview = async () => {
      const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      const rendered = await marked.parse(bodyEl.value);
      const frame = document.createElement('iframe');
      frame.className = 'ad-preview';
      frame.title = 'Preview';
      frame.setAttribute('sandbox', '');
      frame.srcdoc =
        '<!doctype html><html><head><meta charset="utf-8"><style>' +
        previewCss(theme) +
        '</style></head><body>' + rendered + '</body></html>';
      previewHost.replaceChildren(frame);
    };

    // theme toggles while the preview is up repaint it in the new palette
    onPreview = () => {
      if (!previewHost.hidden) void showPreview();
    };

    document.getElementById('tab-write')!.addEventListener('click', () => {
      bodyEl.hidden = false;
      previewHost.hidden = true;
      document.getElementById('tab-write')!.classList.add('is-active');
      document.getElementById('tab-preview')!.classList.remove('is-active');
    });

    document.getElementById('tab-preview')!.addEventListener('click', () => {
      bodyEl.hidden = true;
      previewHost.hidden = false;
      document.getElementById('tab-preview')!.classList.add('is-active');
      document.getElementById('tab-write')!.classList.remove('is-active');
      void showPreview();
    });

    document.getElementById('save')!.addEventListener('click', async () => {
      if (!api || !page) return;
      const nextDoc = parseDocument(page.fm || '');
      const title = (document.getElementById('f-title') as HTMLInputElement).value.trim();
      const description = (document.getElementById('f-desc') as HTMLTextAreaElement).value.trim();
      const order = (document.getElementById('f-order') as HTMLInputElement).value.trim();
      if (!title) return setStatus('err', 'A page needs a title.');
      nextDoc.set('title', title);
      if (description) nextDoc.set('description', description);
      if (order) nextDoc.setIn(['sidebar', 'order'], Number(order));
      const content = joinPage(nextDoc.toString({ lineWidth: 0 }), bodyEl.value);
      const wasNew = !page.sha;
      setStatus('idle', 'Committing...');
      try {
        const result = await api.write(
          page.path,
          content,
          'docs: ' + (page.sha ? 'update ' : 'add ') + rel,
          page.sha
        );
        page.sha = result.content.sha;
        page.fm = splitPage(content).fm;
        page.body = bodyEl.value;
        page.dirty = false;
        const badge = document.getElementById('page-path');
        if (badge) badge.textContent = rel;
        if (wasNew) {
          pages.push({ path: page.path, name: page.path.split('/').pop() || '', sha: page.sha || '' });
          pages.sort((a, b) => a.path.localeCompare(b.path));
          if (project) project.pages = pages.length;
          renderPages();
        }
        setStatus('ok', 'Saved. The site rebuilds in about a minute.', result.commit.html_url);
      } catch (err) {
        const message =
          err instanceof ApiError && err.status === 409
            ? 'The file changed upstream (409). Reopen the page and try again.'
            : errorText(err);
        setStatus('err', 'Save failed: ' + message);
      }
    });

    document.getElementById('delete')!.addEventListener('click', async () => {
      if (!api || !page) return;
      if (!page.sha) {
        page = null;
        renderPane('<div class="ad-empty">Draft dropped.</div>');
        renderPages();
        return;
      }
      if (!confirm('Delete ' + rel + ' from the repository? This cannot be undone from here.')) return;
      setStatus('idle', 'Deleting...');
      try {
        const removedPath = page.path;
        const result = await api.remove(removedPath, page.sha, 'docs: remove ' + rel);
        page = null;
        pages = pages.filter((file) => file.path !== removedPath);
        if (project) project.pages = pages.length;
        renderPages();
        renderPane('<div class="ad-empty">Deleted ' + enc(rel) + '. The site rebuilds in about a minute.</div>');
        setStatus('ok', 'Deleted ' + rel, result.commit.html_url);
      } catch (err) {
        setStatus('err', 'Delete failed: ' + errorText(err));
      }
    });
  }

  /* ------------------------------------------------------------ new page */
  function newPage() {
    if (!api || !project || !guardDirty()) return;
    const input = prompt(
      'New page path inside ' + project.slug + '\n\nFor example: guides/streaming or api/events',
      'guides/streaming'
    );
    if (!input) return;
    const raw = input.trim().replace(/\.mdx?$/, '');
    const rel = raw.replace(/^\/+/, '');
    if (raw !== rel || !validPath(rel) || rel.endsWith('/')) {
      setStatus('err', 'Use a relative path of letters, numbers, dashes and slashes.');
      return;
    }
    const path = config.contentRoot + '/' + project.slug + '/' + rel + '.mdx';
    if (pages.some((file) => file.path === path)) {
      setStatus('err', 'That page already exists.');
      return;
    }
    const title = rel
      .split('/')
      .pop()!
      .replace(/[-_]+/g, ' ')
      .replace(/^./, (c) => c.toUpperCase());
    page = { path, sha: null, fm: 'title: ' + title + '\nsidebar:\n  order: 40', body: '', dirty: true };
    renderEditor();
    setStatus('warn', 'New page drafted. Save to create it.');
    (document.getElementById('f-body') as HTMLTextAreaElement).focus();
  }

  /* ----------------------------------------------------------------- boot */
  async function boot() {
    renderShell();
    renderPane('<div class="ad-empty">Pick a project, or create one.</div>');
    await loadProjects();
  }

  if (!token) {
    renderConnect();
    return;
  }
  api = new Api(token, config.repo, config.branch);
  boot().catch((err) => {
    renderConnect('Could not load the project list: ' + errorText(err));
  });
}