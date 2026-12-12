/*
 * Voxel World docs console.
 *
 * There is no server behind this page, on purpose: GitHub Pages serves static
 * files only, so GitHub itself is the backend. You paste a fine-grained token
 * scoped to one repository, and this page commits content through the Contents
 * API. A push triggers .github/workflows/deploy.yml, which rebuilds the site.
 *
 * The token never leaves this browser: localStorage only, never in a commit,
 * never in the page source.
 */
import { marked } from 'marked';
import { parseDocument } from 'yaml';

const LS_TOKEN = 'vw.docs.token';
const LS_THEME = 'vw.docs.theme';

export interface ConsoleConfig {
  repo: string;
  branch: string;
  contentRoot: string;
  siteBase: string;
}

interface RepoFile {
  path: string;
  name: string;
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

const html = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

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

  /** Cheap call that proves the token can see the repository. */
  ping() {
    return this.call('GET', '');
  }

  list(path: string) {
    return this.call('GET', '/contents/' + topos(path) + '?ref=' + encodeURIComponent(this.branch));
  }

  read(path: string) {
    return this.call('GET', '/contents/' + topos(path) + '?ref=' + encodeURIComponent(this.branch));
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

const enc = html;

export function start(config: ConsoleConfig) {
  const root = document.getElementById('app')!;

  document.getElementById('theme-toggle')?.addEventListener('click', () => toggleTheme());

  let token = localStorage.getItem(LS_TOKEN) ?? '';
  let api: Api | null = null;
  let files: RepoFile[] = [];
  let page: OpenPage | null = null;
  let filter = '';

  const setStatus = (kind: 'ok' | 'warn' | 'err' | 'idle', text: string, href?: string) => {
    const bar = document.getElementById('status') ?? document.getElementById('status-global');
    if (!bar) return;
    bar.className = 'ad-status is-' + kind;
    bar.innerHTML = href
      ? enc(text) + ' <a href="' + href + '" target="_blank" rel="noreferrer">open</a>'
      : enc(text);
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

  /* ------------------------------------------------------------ connect */
  function renderConnect(error?: string) {
    root.innerHTML =
      '<div class="ad-connect">' +
      '<h1>Docs console</h1>' +
      '<p>Editing <strong>' + enc(config.repo) + '</strong> on branch <strong>' + enc(config.branch) + '</strong>. ' +
      'Paste a fine-grained GitHub token that can read and write this repository. ' +
      'It is stored in this browser only.</p>' +
      (error ? '<p class="ad-error">' + enc(error) + '</p>' : '') +
      '<label class="ad-field"><span>GitHub token</span>' +
      '<input id="token" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_..."></label>' +
      '<div class="ad-row">' +
      '<button id="connect" class="ad-btn primary">Connect</button>' +
      '<button id="theme" class="ad-btn ghost">Toggle theme</button>' +
      '</div>' +
      '<p class="ad-hint">Create one at <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">' +
      'Personal access tokens</a> with <em>Repository access: only ' + enc(config.repo) + '</em> and ' +
      '<em>Permissions: Contents — Read and write</em>. Revoke it any time; nothing breaks until the next save.</p>' +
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
        await candidate.ping();
        token = value;
        api = candidate;
        localStorage.setItem(LS_TOKEN, value);
        renderShell();
        await loadFiles();
      } catch (err) {
        button.disabled = false;
        button.textContent = 'Connect';
        const message = err instanceof ApiError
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

  function toggleTheme() {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem(LS_THEME, next);
  }

  /* -------------------------------------------------------------- shell */
  function renderShell() {
    root.innerHTML =
      '<div class="ad-grid">' +
      '<aside class="ad-list">' +
      '<div class="ad-list-head">' +
      '<input id="filter" type="search" placeholder="Filter pages" spellcheck="false">' +
      '<button id="new" class="ad-btn small">New page</button>' +
      '</div>' +
      '<div id="files" class="ad-files"></div>' +
      '<div class="ad-list-foot">' +
      '<button id="refresh" class="ad-btn ghost small">Reload list</button>' +
      '<button id="signout" class="ad-btn ghost small">Sign out</button>' +
      '</div>' +
      '<div id="status-global" class="ad-status is-idle"></div>' +
      '</aside>' +
      '<section id="editor" class="ad-editor"><div class="ad-empty">Pick a page, or create one.</div></section>' +
      '</div>';

    (document.getElementById('new') as HTMLButtonElement).addEventListener('click', newPage);
    (document.getElementById('refresh') as HTMLButtonElement).addEventListener('click', () => loadFiles());
    (document.getElementById('signout') as HTMLButtonElement).addEventListener('click', () => {
      if (!guardDirty()) return;
      localStorage.removeItem(LS_TOKEN);
      token = '';
      api = null;
      page = null;
      renderConnect();
    });
    const filterInput = document.getElementById('filter') as HTMLInputElement;
    filterInput.addEventListener('input', () => {
      filter = filterInput.value.toLowerCase();
      renderFiles();
    });
  }

  /* --------------------------------------------------------------- list */
  async function loadFiles() {
    if (!api) return;
    setStatus('idle', 'Loading page list...');
    try {
      const found: RepoFile[] = [];
      const walk = async (dir: string, depth: number): Promise<void> => {
        const items = await api!.list(dir);
        for (const item of items as Array<{ path: string; name: string; type: string }>) {
          if (item.type === 'dir') {
            if (depth < 2) await walk(item.path, depth + 1);
          } else if (/\.mdx?$/.test(item.name)) {
            found.push({ path: item.path, name: item.name });
          }
        }
      };
      await walk(config.contentRoot, 0);
      files = found.sort((a, b) => a.path.localeCompare(b.path));
      renderFiles();
      setStatus('ok', files.length + ' pages in ' + config.contentRoot);
    } catch (err) {
      setStatus('err', 'Could not list pages: ' + (err as Error).message);
    }
  }

  function renderFiles() {
    const box = document.getElementById('files');
    if (!box) return;
    const visible = files.filter((file) => file.path.toLowerCase().includes(filter));
    const groups = new Map<string, RepoFile[]>();
    for (const file of visible) {
      const rel = file.path.slice(config.contentRoot.length + 1);
      const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir)!.push(file);
    }
    if (!visible.length) {
      box.innerHTML = '<p class="ad-hint">No pages match.</p>';
      return;
    }
    let out = '';
    for (const [dir, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      out +=
        '<div class="ad-group">' + (dir ? enc(dir) : 'top level') + '</div>' +
        items
          .map((file) => {
            const rel = file.path.slice(config.contentRoot.length + 1);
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

  /* ------------------------------------------------------------- editor */
  async function openPage(path: string) {
    if (!api || !guardDirty()) return;
    setStatus('idle', 'Loading ' + path + '...');
    try {
      const data = await api.read(path);
      const raw = b64decode(data.content);
      const { fm, body } = splitPage(raw);
      page = { path, sha: data.sha, fm, body, dirty: false };
      renderEditor();
      renderFiles();
      setStatus('idle', 'Loaded ' + path);
    } catch (err) {
      setStatus('err', 'Could not open page: ' + (err as Error).message);
    }
  }

  function fieldValue(doc: ReturnType<typeof parseDocument>, key: string): string {
    const value = doc.get(key);
    return value === undefined || value === null ? '' : String(value);
  }

  function renderEditor() {
    const host = document.getElementById('editor');
    if (!host || !page) return;
    const doc = parseDocument(page.fm || '');
    const rel = page.path.slice(config.contentRoot.length + 1);
    const livePath = config.siteBase + '/' + rel.replace(/\.mdx?$/, '') + '/';

    host.innerHTML =
      '<div class="ad-editor-head">' +
      '<code class="ad-path">' + enc(rel) + '</code>' +
      '<a class="ad-btn ghost small" href="' + enc(livePath) + '" target="_blank" rel="noreferrer">View live</a>' +
      '</div>' +
      '<div class="ad-fields">' +
      '<label class="ad-field title"><span>Title</span><input id="f-title" value="' + enc(fieldValue(doc, 'title')) + '"></label>' +
      '<label class="ad-field span"><span>Description</span><textarea id="f-desc" rows="2" maxlength="160">' + enc(fieldValue(doc, 'description')) + '</textarea></label>' +
      '<label class="ad-field order"><span>Order</span><input id="f-order" type="number" value="' + enc(String(doc.getIn(['sidebar', 'order']) ?? '')) + '"></label>' +
      '</div>' +
      '<div class="ad-tabs">' +
      '<button id="tab-write" class="ad-tab is-active">Markdown</button>' +
      '<button id="tab-preview" class="ad-tab">Preview</button>' +
      '</div>' +
      '<textarea id="f-body" class="ad-body" spellcheck="false"></textarea>' +
      '<div id="preview" class="ad-preview" hidden></div>' +
      '<div class="ad-actions">' +
      '<button id="save" class="ad-btn primary">Save to GitHub</button>' +
      '<button id="delete" class="ad-btn danger">Delete page</button>' +
      '<span id="status" class="ad-status is-idle"></span>' +
      '</div>';

    const bodyEl = document.getElementById('f-body') as HTMLTextAreaElement;
    bodyEl.value = page.body;
    const previewEl = document.getElementById('preview') as HTMLDivElement;
    let previewOn = false;

    const markDirty = () => {
      if (!page) return;
      page.dirty = true;
      const badge = document.querySelector('.ad-editor-head .ad-path');
      if (badge && !badge.textContent!.endsWith(' *')) badge.textContent += ' *';
    };

    bodyEl.addEventListener('input', markDirty);
    ['f-title', 'f-desc', 'f-order'].forEach((id) =>
      document.getElementById(id)!.addEventListener('input', markDirty)
    );

    const renderPreview = async () => {
      previewEl.innerHTML = await marked.parse(bodyEl.value);
    };

    document.getElementById('tab-write')!.addEventListener('click', () => {
      previewOn = false;
      bodyEl.hidden = false;
      previewEl.hidden = true;
      document.getElementById('tab-write')!.classList.add('is-active');
      document.getElementById('tab-preview')!.classList.remove('is-active');
    });

    document.getElementById('tab-preview')!.addEventListener('click', async () => {
      previewOn = true;
      bodyEl.hidden = true;
      previewEl.hidden = false;
      document.getElementById('tab-preview')!.classList.add('is-active');
      document.getElementById('tab-write')!.classList.remove('is-active');
      await renderPreview();
    });

    document.getElementById('save')!.addEventListener('click', async () => {
      if (!api || !page) return;
      const nextDoc = parseDocument(page.fm || '');
      const title = (document.getElementById('f-title') as HTMLInputElement).value.trim();
      const description = (document.getElementById('f-desc') as HTMLInputElement).value.trim();
      const order = (document.getElementById('f-order') as HTMLInputElement).value.trim();
      if (!title) return setStatus('err', 'A page needs a title.');
      nextDoc.set('title', title);
      if (description) nextDoc.set('description', description);
      if (order) nextDoc.setIn(['sidebar', 'order'], Number(order));
      const content = joinPage(nextDoc.toString({ lineWidth: 0 }), bodyEl.value);
      const message = 'docs: ' + (page.sha ? 'update' : 'add') + ' ' + rel;
      setStatus('idle', 'Committing...');
      try {
        const result = await api.write(page.path, content, message, page.sha);
        page.sha = result.content.sha;
        page.fm = splitPage(content).fm;
        page.body = bodyEl.value;
        page.dirty = false;
        document.querySelectorAll('.ad-editor-head .ad-path').forEach((el) => {
          el.textContent = rel;
        });
        setStatus('ok', 'Saved. GitHub Pages rebuilds in about a minute.', result.commit.html_url);
      } catch (err) {
        const message2 = err instanceof ApiError
          ? err.status === 409
            ? 'The file changed upstream (409). Reload the page list and reopen this page.'
            : err.message
          : String(err);
        setStatus('err', 'Save failed: ' + message2);
      }
    });

    document.getElementById('delete')!.addEventListener('click', async () => {
      if (!api || !page) return;
      if (!page.sha) {
        page = null;
        document.getElementById('editor')!.innerHTML = '<div class="ad-empty">Draft dropped.</div>';
        renderFiles();
        return;
      }
      if (!confirm('Delete ' + rel + ' from the repository? This cannot be undone from here.')) return;
      setStatus('idle', 'Deleting...');
      try {
        const result = await api.remove(page.path, page.sha, 'docs: remove ' + rel);
        page = null;
        await loadFiles();
        document.getElementById('editor')!.innerHTML =
          '<div class="ad-empty">Deleted ' + enc(rel) + '. The site rebuilds in about a minute.</div>';
        setStatus('ok', 'Deleted ' + rel, result.commit.html_url);
      } catch (err) {
        setStatus('err', 'Delete failed: ' + (err as Error).message);
      }
    });
  }

  /* --------------------------------------------------------- new page */
  async function newPage() {
    if (!guardDirty()) return;
    const input = prompt('New page path, relative to ' + config.contentRoot + '\n\nFor example: guides/streaming or api/events', 'guides/');
    if (!input) return;
    const rel = input.trim().replace(/^\/+/, '').replace(/\.mdx?$/, '');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9\-_/]*$/.test(rel) || rel.includes('..')) {
      setStatus('err', 'Use letters, numbers, dashes and slashes only.');
      return;
    }
    const path = config.contentRoot + '/' + rel + '.mdx';
    if (files.some((file) => file.path === path)) {
      setStatus('err', 'That page already exists.');
      return;
    }
    const title = rel
      .split('/')
      .pop()!
      .replace(/[-_]+/g, ' ')
      .replace(/^./, (c) => c.toUpperCase());
    const fm = ['title: ' + title, 'description: ', 'sidebar:', '  order: 40'].join('\n');
    page = { path, sha: null, fm, body: '', dirty: true };
    renderEditor();
    setStatus('warn', 'New page drafted. Save to create it.');
    (document.getElementById('f-body') as HTMLTextAreaElement).focus();
  }

  /* --------------------------------------------------------------- boot */
  if (!token) return renderConnect();
  api = new Api(token, config.repo, config.branch);
  renderShell();
  loadFiles();
}
