/*
 * Studio module: Content tools (Phase 8).
 *
 * Templates, snippets, reusable blocks, folder metadata and folder-level
 * cross-project copies. Every repository mutation goes through guarded commit
 * paths: CmsStore.updateJson for `.docs-cms/*.json` records, commitPrepared
 * (pinned expectedHeadSha + expectedShas) for pages, and the shared
 * duplicatePages operation for same-project folder duplication.
 */
import type { StudioContext, StudioSnapshot } from './types.ts';
import {
  createStore,
  readTemplates,
  readSnippets,
  readBlocks,
  readFolders,
  assertPermission,
  permissionIssue,
  studioErrorMessage,
} from './data.ts';
import {
  el,
  button,
  pill,
  panel,
  moduleHeader,
  loadingState,
  errorState,
  emptyState,
  notice,
  field,
  textInput,
  textArea,
  selectInput,
  table,
  codeBlock,
  shortSha,
  slugify,
} from './ui.ts';
import {
  mergeTemplates,
  customTemplatesOnly,
  searchTemplates,
  renderTemplatePreview,
  templateToPageSource,
  duplicateTemplate,
  validateCustomTemplate,
  validateTemplatesData,
  TEMPLATES_FALLBACK,
  validateSnippetsData,
  validateCustomSnippet,
  SNIPPETS_FALLBACK,
  duplicateSnippet,
  searchSnippets,
  listSnippetCategories,
  insertSnippet,
  BLOCKS_FALLBACK,
  validateBlocksData,
  validateBlockId,
  blockReferenceMarkup,
  findBlockReferences,
  blockImpact,
  renderBlockMarkdown,
  FOLDERS_FALLBACK,
  validateFoldersData,
  validateFolderMetadataPath,
  projectFolders,
  folderMetadataFor,
  upsertFolderMetadata,
  isRecord,
} from '../../../lib/cms/content.ts';
import {
  CMS_PATHS,
  type BlocksData,
  type CmsPermission,
  type CmsSnippet,
  type CmsTemplate,
  type FolderMetadata,
  type FoldersData,
  type ReusableBlock,
  type SnippetsData,
  type TemplatesData,
} from '../../../lib/cms/models.ts';
import { commitPrepared, type JsonRead } from '../../../lib/cms/store.ts';
import { parsePage, pageDisplayPath } from '../../../lib/editor/page.ts';
import { validatePage } from '../../../lib/editor/validation.ts';
import {
  findPageCollision,
  normalizePageRelPath,
  pagePathInProject,
  projectDirectory,
  projectSlugFromContentPath,
  validateProjectSlug,
} from '../../../lib/console/page-paths.ts';
import {
  duplicatePages,
  listContentPages,
  listPagesUnder,
  readRemotePages,
} from '../../../lib/console/page-ops.ts';
import { rewritePageForNewLocation } from '../../../lib/console/link-rewrite.ts';

type ContentTab = 'templates' | 'snippets' | 'blocks' | 'folders';

const TAB_DEFS: Array<[ContentTab, string]> = [
  ['templates', 'Templates'],
  ['snippets', 'Snippets'],
  ['blocks', 'Reusable blocks'],
  ['folders', 'Folders & projects'],
];

interface LoadedContent {
  snapshot: StudioSnapshot;
  templates: JsonRead<TemplatesData>;
  snippets: JsonRead<SnippetsData>;
  blocks: JsonRead<BlocksData>;
  folders: JsonRead<FoldersData>;
  merged: TemplatesData;
}

/* ------------------------------------------------------------------ helpers */

function uniqueIdFrom(raw: string, existing: Iterable<string>, fallback: string): string {
  const taken = new Set(existing);
  let base = raw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  base = base.slice(0, 48);
  if (base.length < 2) base = fallback;
  if (base.length > 48) base = base.slice(0, 48);
  if (!taken.has(base)) return base;
  for (let counter = 2; counter < 10000; counter += 1) {
    const suffix = '-' + counter;
    const candidate = base.slice(0, Math.max(1, 48 - suffix.length)) + suffix;
    if (candidate.length >= 2 && !taken.has(candidate)) return candidate;
  }
  return base.slice(0, 40) + '-' + Date.now().toString(36);
}

function defaultFolderForTemplate(template: CmsTemplate | undefined): string {
  if (!template) return '';
  return slugify(template.category || '');
}

/** Normalise an explicit project-relative folder path (must be non-empty). */
function normaliseFolderInput(raw: string): { ok: true; folder: string } | { ok: false; error: string } {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) return { ok: false, error: 'Enter a folder path relative to the project.' };
  if (trimmed.includes('\\')) return { ok: false, error: 'Use forward slashes in folder paths.' };
  const probe = normalizePageRelPath(trimmed + '/placeholder.mdx');
  if (!probe.ok) return { ok: false, error: probe.error };
  return { ok: true, folder: probe.rel.slice(0, -'/placeholder.mdx'.length) };
}

/**
 * Append text at the very end of a page, preserving all existing bytes and
 * frontmatter. Ensures a blank line separates existing content from the new
 * block. Returns the new text and a small diff stat.
 */
function appendToPage(existing: string, block: string): { text: string; addedLines: number; addedChars: number } {
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const normalised = String(block ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  let prefix: string;
  if (!existing) prefix = '';
  else if (existing.endsWith('\r\n\r\n') || existing.endsWith('\n\n')) prefix = '';
  else if (existing.endsWith('\r\n') || existing.endsWith('\n')) prefix = eol;
  else prefix = eol + eol;
  const addition = prefix + normalised.replace(/\n/g, eol) + eol;
  return {
    text: existing + addition,
    addedLines: normalised ? normalised.split('\n').length : 0,
    addedChars: addition.length,
  };
}

function setOptions(select: HTMLSelectElement, options: Array<[string, string]>, value?: string): void {
  select.replaceChildren(...options.map(([optionValue, label]) => el('option', { value: optionValue, text: label })));
  if (value !== undefined) select.value = value;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

/* ------------------------------------------------------------------- render */

export async function render(host: HTMLElement, ctx: StudioContext): Promise<void> {
  host.replaceChildren(loadingState('Loading content tools…', 'content-loading', 'cards'));

  async function loadContent(): Promise<LoadedContent> {
    const snapshot = await ctx.getSnapshot();
    const [templates, snippets, blocks, folders] = await Promise.all([
      readTemplates(ctx),
      readSnippets(ctx),
      readBlocks(ctx),
      readFolders(ctx),
    ]);
    return { snapshot, templates, snippets, blocks, folders, merged: mergeTemplates(templates.data) };
  }

  let loaded: LoadedContent;
  try {
    loaded = await loadContent();
  } catch (err) {
    host.replaceChildren(errorState(studioErrorMessage(err, 'Content tools'), () => void render(host, ctx), 'content-error'));
    return;
  }

  /* ----------------------------------------------------------- local state */
  let activeTab: ContentTab = 'templates';
  let busy = false;

  let templateQuery = '';
  let templateCategory = '';
  let templatePreviewId: string | null = null;
  let templateForm: { mode: 'create' | 'edit'; templateId?: string } | null = null;

  let snippetForm: { mode: 'create' | 'edit'; snippetId?: string } | null = null;

  let blockForm: { mode: 'create' | 'edit'; blockId?: string } | null = null;

  let folderMetaPath: string | null = null;

  let templatePageState = {
    project: ctx.project?.slug ?? ctx.projects[0]?.slug ?? '',
    templateId: loaded.merged.templates[0]?.id ?? '',
    title: '',
    description: '',
    folder: defaultFolderForTemplate(loaded.merged.templates[0]),
    filename: '',
    folderDirty: false,
    filenameDirty: false,
  };

  let lastCreatedPage: { path: string; commitSha: string; commitUrl: string; templateName: string } | null = null;
  let lastSnippetInsert: { path: string; commitSha: string; commitUrl: string; itemName: string } | null = null;
  let lastBlockInsert: { path: string; commitSha: string; commitUrl: string; itemName: string } | null = null;
  let lastFolderOp: {
    kind: 'duplicate' | 'copy';
    commitSha: string;
    commitUrl: string;
    files: string[];
    source: string;
    destination: string;
    warnings: string[];
  } | null = null;
  let lastSnippetSavedId: string | null = null;
  let lastBlockSavedId: string | null = null;

  /* --------------------------------------------------------------- shell DOM */
  const statusHost = el('div', { class: 'ad-studio-muted', 'data-testid': 'content-status', role: 'status', 'aria-live': 'polite' });
  const errorHost = el('div', { 'data-testid': 'content-error', role: 'alert', 'aria-live': 'assertive' });
  const bodyHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'content-body' });
  const tabsBar = el('div', { class: 'ad-studio-tabs', role: 'tablist', 'aria-label': 'Content tools sections' });
  const tabButtons = {} as Record<ContentTab, HTMLButtonElement>;
  for (const [id, label] of TAB_DEFS) {
    const tabButton = el('button', {
      type: 'button',
      class: 'ad-studio-tab',
      role: 'tab',
      'aria-selected': 'false',
      'data-testid': 'content-tab-' + id,
      text: label,
    });
    tabButton.addEventListener('click', () => switchTab(id));
    tabButtons[id] = tabButton;
    tabsBar.append(tabButton);
  }

  function setStatusText(text: string, kind: 'idle' | 'ok' | 'warn' | 'err' = 'idle', href?: string): void {
    if (!statusHost.isConnected && host.isConnected) return;
    statusHost.textContent = text;
    if (host.isConnected) ctx.setStatus(kind, text, href);
  }

  function showError(message: string): void {
    errorHost.replaceChildren(notice(message, 'err', 'content-error-message'));
    setStatusText(message, 'err');
  }

  function clearError(): void {
    errorHost.replaceChildren();
  }

  async function run(btn: HTMLButtonElement | null, scope: string, fn: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    if (btn) btn.disabled = true;
    if (host.isConnected) clearError();
    try {
      await fn();
    } catch (err) {
      const message = studioErrorMessage(err, scope);
      if (host.isConnected) {
        showError(message);
        ctx.toast('err', scope + ' failed', message);
      }
    } finally {
      busy = false;
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  function permissionTitle(permission: CmsPermission): string | undefined {
    return ctx.can(permission) ? undefined : permissionIssue(ctx, permission) ?? undefined;
  }

  /** Reload fresh state after a commit and repaint the active tab. */
  async function refreshFromRepository(): Promise<void> {
    await ctx.repositoryChanged();
    if (!host.isConnected) return;
    loaded = await loadContent();
    renderActiveTab();
  }

  async function refreshDataOnly(): Promise<void> {
    loaded = await loadContent();
  }

  /* ------------------------------------------------------------- commands */
  function switchTab(tab: ContentTab): void {
    activeTab = tab;
    clearError();
    renderActiveTab();
  }

  ctx.registerCommands([
    {
      id: 'content-new-template',
      title: 'Content: New custom template',
      category: 'Content',
      keywords: ['template', 'content', 'studio', 'new'],
      permission: 'manage_templates',
      run: () => {
        if (!loaded) return;
        activeTab = 'templates';
        templateForm = { mode: 'create' };
        renderActiveTab();
      },
    },
    {
      id: 'content-new-snippet',
      title: 'Content: New snippet',
      category: 'Content',
      keywords: ['snippet', 'content', 'studio', 'new'],
      permission: 'manage_templates',
      run: () => {
        if (!loaded) return;
        activeTab = 'snippets';
        snippetForm = { mode: 'create' };
        renderActiveTab();
      },
    },
    {
      id: 'content-new-block',
      title: 'Content: New reusable block',
      category: 'Content',
      keywords: ['block', 'shared', 'content', 'studio', 'new'],
      permission: 'manage_templates',
      run: () => {
        if (!loaded) return;
        activeTab = 'blocks';
        blockForm = { mode: 'create' };
        renderActiveTab();
      },
    },
    {
      id: 'content-create-page',
      title: 'Content: Create page from template',
      category: 'Content',
      keywords: ['template', 'page', 'create', 'content'],
      permission: 'create',
      run: () => {
        if (!loaded) return;
        activeTab = 'templates';
        renderActiveTab();
      },
    },
    {
      id: 'content-folder-copy',
      title: 'Content: Copy folder to another project',
      category: 'Content',
      keywords: ['folder', 'copy', 'project', 'content'],
      permission: 'create',
      run: () => {
        if (!loaded) return;
        activeTab = 'folders';
        renderActiveTab();
      },
    },
    {
      id: 'content-refresh',
      title: 'Content: Refresh library',
      category: 'Content',
      keywords: ['refresh', 'reload', 'content'],
      run: () => {
        void (async () => {
          try {
            await refreshFromRepository();
            if (!host.isConnected) return;
            setStatusText('Reloaded content library from GitHub.', 'ok');
          } catch (err) {
            if (host.isConnected) showError(studioErrorMessage(err, 'Refresh content'));
          }
        })();
      },
    },
  ]);

  /* -------------------------------------------------------- shared builders */

  function allProjectSlugs(): string[] {
    const set = new Set<string>();
    for (const project of ctx.projects) if (project && typeof project.slug === 'string' && project.slug) set.add(project.slug);
    if (ctx.project?.slug) set.add(ctx.project.slug);
    for (const page of loaded.snapshot.pages) {
      const slug = projectSlugFromContentPath(page.path, ctx.config.contentRoot);
      if (slug) set.add(slug);
    }
    return [...set];
  }

  function projectLabel(slug: string): string {
    const found = ctx.projects.find((project) => project.slug === slug);
    return found ? found.name + ' (' + slug + ')' : slug;
  }

  function mergedTemplates(): CmsTemplate[] {
    return loaded.merged.templates;
  }

  function templateName(id: string | undefined): string {
    if (!id) return 'None';
    const found = mergedTemplates().find((template) => template.id === id);
    return found ? found.name : id;
  }

  function renderActiveTab(): void {
    for (const [id] of TAB_DEFS) {
      const tabButton = tabButtons[id];
      const selected = id === activeTab;
      tabButton.classList.toggle('is-active', selected);
      tabButton.setAttribute('aria-selected', selected ? 'true' : 'false');
    }
    let content: HTMLElement;
    if (activeTab === 'templates') content = renderTemplatesTab();
    else if (activeTab === 'snippets') content = renderSnippetsTab();
    else if (activeTab === 'blocks') content = renderBlocksTab();
    else content = renderFoldersTab();
    bodyHost.replaceChildren(content);
  }

  function commitLink(commitSha: string, commitUrl: string): HTMLElement {
    return el('a', {
      class: 'ad-btn ghost small',
      href: commitUrl,
      target: '_blank',
      rel: 'noreferrer',
      text: 'View commit ' + shortSha(commitSha),
    });
  }

  /* ================================================================ templates */

  function buildTemplateForm(): HTMLElement {
    const form = templateForm;
    if (!form) return el('div');
    const editing = form.mode === 'edit' ? mergedTemplates().find((template) => template.id === form.templateId && !template.builtin) : undefined;
    if (form.mode === 'edit' && !editing) return el('div');

    const nameInput = textInput({ value: editing?.name ?? '', placeholder: 'Template name', testid: 'template-name', label: 'Template name', required: true });
    const descriptionInput = textInput({ value: editing?.description ?? '', placeholder: 'Short description', testid: 'template-description', label: 'Description' });
    const categoryInput = textInput({ value: editing?.category ?? 'Custom', placeholder: 'Category', testid: 'template-category', label: 'Category' });
    const frontmatterInput = textArea({
      value: JSON.stringify(editing?.frontmatter ?? { description: '' }, null, 2),
      placeholder: '{ "description": "..." }',
      testid: 'template-frontmatter',
      label: 'Frontmatter JSON',
      rows: 5,
      monospace: true,
      spellcheck: false,
    });
    const bodyInput = textArea({
      value: editing?.body ?? '',
      placeholder: '## Overview\n\nTemplate body in Markdown/MDX…',
      testid: 'template-body',
      label: 'Template body',
      rows: 10,
      monospace: true,
      spellcheck: false,
    });
    const errorBox = el('div', { 'data-testid': 'template-form-error', role: 'alert', 'aria-live': 'assertive' });
    const showFormError = (message: string): void => {
      errorBox.replaceChildren(notice(message, 'err'));
    };

    const saveButton = button(
      editing ? 'Save template' : 'Create template',
      () => {
        void run(saveButton, 'Save template', async () => {
          assertPermission(ctx, 'manage_templates');
          errorBox.replaceChildren();
          const name = nameInput.value.trim();
          const description = descriptionInput.value.trim();
          const category = categoryInput.value.trim() || 'Custom';
          const body = bodyInput.value;
          const fmText = frontmatterInput.value.trim();
          const problems: string[] = [];
          let frontmatter: Record<string, unknown> = {};
          if (fmText) {
            try {
              const parsed: unknown = JSON.parse(fmText);
              if (!isRecord(parsed)) problems.push('Frontmatter must be a JSON object.');
              else frontmatter = parsed;
            } catch (err) {
              problems.push('Frontmatter is not valid JSON: ' + errorText(err));
            }
          }
          const existingCustom = customTemplatesOnly(loaded.templates.data.templates);
          const allIds = mergedTemplates().map((template) => template.id);
          let id: string;
          if (editing) {
            id = editing.id;
          } else {
            const slug = slugify(name || '');
            id = uniqueIdFrom('custom-' + (slug.length >= 2 ? slug : 'template'), allIds, 'custom-template');
          }
          const existing = editing ? existingCustom.find((template) => template.id === editing.id) : undefined;
          if (editing && !existing) problems.push('This custom template no longer exists. Reload the library.');
          const now = new Date().toISOString();
          const candidate: CmsTemplate = {
            id,
            name,
            description,
            category,
            frontmatter,
            body,
            builtin: false,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          };
          if (!problems.length) problems.push(...validateCustomTemplate(candidate));
          if (problems.length) {
            showFormError(problems.join(' '));
            return;
          }
          const store = createStore(ctx);
          const result = await store.updateJson(CMS_PATHS.templates, TEMPLATES_FALLBACK, validateTemplatesData, (current) => {
            const custom = customTemplatesOnly(current.templates);
            if (editing) {
              const index = custom.findIndex((template) => template.id === candidate.id);
              if (index < 0) throw new Error('Template "' + candidate.id + '" no longer exists in ' + CMS_PATHS.templates + '. Reload and try again.');
              const nextList = custom.slice();
              nextList[index] = candidate;
              return {
                next: validateTemplatesData({ version: 1, templates: nextList }),
                message: 'chore(cms): update template ' + candidate.id,
              };
            }
            const mergedCurrent = mergeTemplates(current).templates;
            if (mergedCurrent.some((template) => template.id === candidate.id)) {
              throw new Error('A template with id "' + candidate.id + '" already exists.');
            }
            return {
              next: validateTemplatesData({ version: 1, templates: [...custom, candidate] }),
              message: 'chore(cms): create template ' + candidate.id,
            };
          });
          if (!result.result) throw new Error('No template change was committed.');
          const commit = result.result;
          await ctx.logActivity({
            type: 'template.saved',
            summary: (editing ? 'Updated custom template "' : 'Created custom template "') + candidate.name + '"',
            targetPath: CMS_PATHS.templates,
            commitSha: commit.commitSha,
            metadata: { templateId: candidate.id, mode: editing ? 'edit' : 'create' },
          });
          templateForm = null;
          lastSnippetSavedId = null;
          ctx.toast('ok', editing ? 'Template saved' : 'Template created', 'Custom template "' + candidate.name + '" was committed.', commit.commitUrl);
          setStatusText((editing ? 'Saved' : 'Created') + ' template "' + candidate.name + '".', 'ok', commit.commitUrl);
          await refreshFromRepository();
        });
      },
      { variant: 'primary', testid: 'template-save', title: permissionTitle('manage_templates') }
    );
    if (!ctx.can('manage_templates')) saveButton.disabled = true;

    const cancelButton = button(
      'Cancel',
      () => {
        templateForm = null;
        renderActiveTab();
      },
      { testid: 'template-cancel' }
    );

    const grid = el(
      'div',
      { class: 'ad-studio-fields' },
      el('div', { class: 'full' }, field(editing ? 'Template id (read-only)' : 'Template id (generated from name)', textInput({ value: editing?.id ?? '', testid: 'template-id-readonly', label: 'Template id' }), editing ? 'Ids stay stable so references keep working.' : 'Generated as custom-<slug> with a unique suffix when needed.')),
      field('Name', nameInput),
      field('Category', categoryInput),
      el('div', { class: 'full' }, field('Description', descriptionInput)),
      el('div', { class: 'full' }, field('Frontmatter JSON', frontmatterInput, 'JSON object merged into the page frontmatter. "title" always comes from the page title.')),
      el('div', { class: 'full' }, field('Body (Markdown/MDX)', bodyInput))
    );
    const idReadonly = grid.querySelector('[data-testid=template-id-readonly]') as HTMLInputElement | null;
    if (idReadonly) idReadonly.readOnly = true;

    return panel(editing ? 'Edit custom template' : 'New custom template', [grid, errorBox], {
      subtitle: 'Custom templates are stored in ' + CMS_PATHS.templates + '. Built-in templates stay read-only.',
      actions: [saveButton, cancelButton],
      testid: 'template-form',
    });
  }

  function buildTemplatePagePanel(merged: CmsTemplate[]): HTMLElement {
    if (!merged.some((template) => template.id === templatePageState.templateId)) {
      templatePageState.templateId = merged[0]?.id ?? '';
      if (!templatePageState.folderDirty) templatePageState.folder = defaultFolderForTemplate(merged[0]);
    }
    const projectSlugs = allProjectSlugs();
    if (!templatePageState.project && projectSlugs.length) templatePageState.project = ctx.project?.slug ?? projectSlugs[0];

    let projectControl: HTMLSelectElement | HTMLInputElement;
    if (projectSlugs.length) {
      projectControl = selectInput(
        projectSlugs.map((slug) => [slug, projectLabel(slug)] as [string, string]),
        { value: templatePageState.project, testid: 'template-page-project', label: 'Target project' }
      );
      if (!projectSlugs.includes(templatePageState.project)) {
        const extra = el('option', { value: templatePageState.project, text: templatePageState.project || 'No project' });
        projectControl.append(extra);
        projectControl.value = templatePageState.project;
      }
    } else {
      projectControl = textInput({ value: templatePageState.project, placeholder: 'project-slug', testid: 'template-page-project', label: 'Target project slug' });
    }

    const templateSelect = selectInput(
      merged.map((template) => [template.id, template.name + ' · ' + template.category + (template.builtin ? ' (builtin)' : ' (custom)')] as [string, string]),
      { value: templatePageState.templateId, testid: 'template-page-template', label: 'Template' }
    );
    const titleInput = textInput({ value: templatePageState.title, placeholder: 'Page title', testid: 'template-page-title', label: 'Page title', required: true });
    const descriptionInput = textInput({ value: templatePageState.description, placeholder: 'Optional description', testid: 'template-page-description', label: 'Optional description' });
    const folderInput = textInput({ value: templatePageState.folder, placeholder: 'guides (leave empty for project root)', testid: 'template-page-folder', label: 'Folder' });
    const filenameInput = textInput({ value: templatePageState.filename, placeholder: 'auto from title', testid: 'template-page-filename', label: 'File name' });
    const targetText = el('p', { class: 'ad-studio-muted', 'data-testid': 'template-page-target' });
    const errorsHost = el('div', { 'data-testid': 'template-page-errors', role: 'alert' });
    const previewHost = el('div', { class: 'ad-studio-stack' });

    const targetResult = (): { ok: true; path: string; rel: string; slug: string } | { ok: false; error: string } => {
      const slugCheck = validateProjectSlug(projectControl.value);
      if (!slugCheck.ok) return { ok: false, error: slugCheck.error };
      const title = titleInput.value.trim();
      if (!title) return { ok: false, error: 'Enter a page title.' };
      const folderRaw = folderInput.value.trim().replace(/^\/+|\/+$/g, '');
      let fileRaw = filenameInput.value.trim();
      if (!fileRaw) fileRaw = slugify(title) || 'untitled';
      const relInput = (folderRaw ? folderRaw + '/' : '') + fileRaw;
      const relCheck = normalizePageRelPath(relInput);
      if (!relCheck.ok) return { ok: false, error: relCheck.error };
      return {
        ok: true,
        path: pagePathInProject(ctx.config.contentRoot, slugCheck.rel, relCheck.rel),
        rel: relCheck.rel,
        slug: slugCheck.rel,
      };
    };

    const buildSource = (): { source: string | null; errors: string[] } => {
      const template = merged.find((entry) => entry.id === templateSelect.value);
      const title = titleInput.value.trim();
      const errors: string[] = [];
      if (!template) errors.push('Choose a template.');
      if (!title) errors.push('Enter a page title.');
      if (!template || !title) return { source: null, errors: [] };
      try {
        const source = templateToPageSource(template, { title, description: descriptionInput.value.trim() || undefined });
        const parsed = parsePage(source);
        const blocking = validatePage(parsed.document, parsed.meta).filter((issue) => issue.level === 'error');
        for (const issue of blocking) errors.push(issue.message);
        return { source, errors };
      } catch (err) {
        return { source: null, errors: [errorText(err)] };
      }
    };

    const updatePreview = (): void => {
      const target = targetResult();
      targetText.textContent = target.ok ? 'Target path: ' + target.path : target.error;
      const built = buildSource();
      errorsHost.replaceChildren();
      if (built.errors.length) errorsHost.append(notice(built.errors.join(' '), 'err'));
      previewHost.replaceChildren(
        codeBlock(built.source ?? 'Enter a page title and choose a template to preview the generated page source.', { testid: 'template-page-preview' })
      );
    };

    titleInput.addEventListener('input', () => {
      templatePageState.title = titleInput.value;
      if (!templatePageState.filenameDirty) {
        const auto = slugify(titleInput.value);
        filenameInput.value = auto;
        templatePageState.filename = auto;
      }
      updatePreview();
    });
    descriptionInput.addEventListener('input', () => {
      templatePageState.description = descriptionInput.value;
      updatePreview();
    });
    folderInput.addEventListener('input', () => {
      templatePageState.folder = folderInput.value;
      templatePageState.folderDirty = folderInput.value.trim() !== '';
      updatePreview();
    });
    filenameInput.addEventListener('input', () => {
      templatePageState.filename = filenameInput.value;
      templatePageState.filenameDirty = filenameInput.value.trim() !== '';
      updatePreview();
    });
    projectControl.addEventListener('input', () => {
      templatePageState.project = projectControl.value;
      updatePreview();
    });
    projectControl.addEventListener('change', () => {
      templatePageState.project = projectControl.value;
      updatePreview();
    });
    templateSelect.addEventListener('change', () => {
      templatePageState.templateId = templateSelect.value;
      const template = merged.find((entry) => entry.id === templateSelect.value);
      if (!templatePageState.folderDirty) {
        templatePageState.folder = defaultFolderForTemplate(template);
        folderInput.value = templatePageState.folder;
      }
      updatePreview();
    });

    const createButton = button(
      'Create page from template',
      () => {
        void run(createButton, 'Create page from template', async () => {
          assertPermission(ctx, 'create');
          const target = targetResult();
          if (!target.ok) throw new Error(target.error);
          const template = merged.find((entry) => entry.id === templateSelect.value);
          if (!template) throw new Error('Choose a template.');
          const title = titleInput.value.trim();
          const built = buildSource();
          if (built.errors.length) throw new Error(built.errors.join(' '));
          if (!built.source) throw new Error('The template did not produce any page source.');
          const source = built.source;

          // Resolve the branch head before any remote collision reads; the commit is pinned to it.
          const head = await ctx.client.resolveHead();
          const freshPages = await listContentPages(ctx.client, ctx.config.contentRoot, 6);
          const collision = findPageCollision(freshPages, target.path, ctx.config.contentRoot);
          if (collision) throw new Error(collision + ' Nothing was written.');
          const remoteSha = await ctx.client.remoteShaAt(target.path, head);
          if (remoteSha !== null) {
            throw new Error('A file already exists at ' + target.path + ' on GitHub ("' + template.name + '" was not created).');
          }
          if (!host.isConnected) return;
          const confirmed = await ctx.confirm({
            title: 'Create page from template?',
            message: 'Create ' + target.path + ' from template "' + template.name + '"?',
            detail:
              'Project: ' + target.slug +
              '\nPage title: ' + title +
              '\nTemplate: ' + template.name + (template.builtin ? ' (builtin)' : ' (custom)') +
              '\n\nOne guarded commit creates the page at the pinned branch head; it fails if the branch or target changes.',
            confirmLabel: 'Create page',
          });
          if (!confirmed) return;
          if (!host.isConnected) return;

          const result = await commitPrepared(ctx.client, {
            message: 'docs: create ' + target.path + ' from template ' + template.name,
            files: [{ path: target.path, content: source }],
            expectedShas: { [target.path]: null },
            expectedHeadSha: head,
          });
          await ctx.logActivity({
            type: 'document.created',
            summary: 'Created ' + target.path + ' from template "' + template.name + '"',
            targetPath: target.path,
            commitSha: result.commitSha,
            metadata: { template: template.id, project: target.slug },
          });
          lastCreatedPage = { path: target.path, commitSha: result.commitSha, commitUrl: result.commitUrl, templateName: template.name };
          ctx.toast('ok', 'Page created', 'Created ' + target.path + ' from template "' + template.name + '".', result.commitUrl);
          setStatusText('Created ' + pageDisplayPath(target.path, ctx.config.contentRoot) + ' from template "' + template.name + '".', 'ok', result.commitUrl);
          await refreshFromRepository();
        });
      },
      { variant: 'primary', testid: 'template-page-create', title: permissionTitle('create') }
    );
    if (!ctx.can('create')) createButton.disabled = true;

    updatePreview();

    const grid = el(
      'div',
      { class: 'ad-studio-fields' },
      field('Target project', projectControl),
      field('Template', templateSelect),
      field('Page title', titleInput),
      field('Description (optional)', descriptionInput),
      field('Folder (relative to project)', folderInput, 'Defaults to the template category slug; leave empty for the project root.'),
      field('File name', filenameInput, '.mdx is appended automatically; defaults to the slugified title.')
    );

    return panel(
      'Create page from template',
      [
        grid,
        targetText,
        errorsHost,
        previewHost,
        el('div', { class: 'ad-studio-row' }, createButton),
      ],
      {
        subtitle: 'Generates a complete .mdx page with Starlight frontmatter. A fresh remote collision check runs before the guarded commit.',
        testid: 'template-page-form',
      }
    );
  }

  function renderTemplatesTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    const merged = mergedTemplates().slice();

    if (templateForm?.mode === 'edit') {
      const exists = loaded.templates.data.templates.some((template) => template.id === templateForm!.templateId);
      if (!exists) templateForm = null;
    }

    const tplIssue = permissionIssue(ctx, 'manage_templates');
    if (tplIssue) wrap.append(notice(tplIssue, 'warn', 'template-role-note'));
    const createIssue = permissionIssue(ctx, 'create');
    if (createIssue) wrap.append(notice(createIssue, 'warn', 'template-create-role-note'));
    wrap.append(
      notice(
        'Templates are global across every project in this repository: custom templates live in ' + CMS_PATHS.templates + ' and built-in templates are merged in read-only at read time. No per-project copy is needed.',
        'info',
        'template-global-notice'
      )
    );

    if (lastCreatedPage) {
      const created = lastCreatedPage;
      wrap.append(
        panel(
          'Page created from template',
          [
            el('p', { text: 'The page was committed to GitHub. Open it in the editor to keep writing.' }),
            el('p', { class: 'ad-studio-path', text: created.path }),
            el(
              'div',
              { class: 'ad-studio-row' },
              button('Open page in editor', () => void ctx.openPage(created.path), { variant: 'primary', testid: 'template-open-created' }),
              commitLink(created.commitSha, created.commitUrl)
            ),
          ],
          { testid: 'template-created-page', subtitle: 'Template: ' + created.templateName }
        )
      );
    }

    const newButton = button(
      'New custom template',
      () => {
        templateForm = { mode: 'create' };
        renderActiveTab();
      },
      { variant: 'primary', testid: 'template-new', title: permissionTitle('manage_templates') }
    );
    if (!ctx.can('manage_templates')) newButton.disabled = true;

    const searchInput = textInput({ value: templateQuery, placeholder: 'Search templates…', testid: 'template-search', label: 'Search templates' });
    const categories = [...new Set(merged.map((template) => template.category).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const categorySelect = selectInput(
      [['', 'All categories'], ...categories.map((category) => [category, category] as [string, string])],
      { value: templateCategory, testid: 'template-category-filter', label: 'Filter templates by category' }
    );
    const listHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'template-list' });

    async function duplicateTemplateFlow(template: CmsTemplate): Promise<void> {
      assertPermission(ctx, 'manage_templates');
      const store = createStore(ctx);
      let copy: CmsTemplate | null = null;
      const result = await store.updateJson(CMS_PATHS.templates, TEMPLATES_FALLBACK, validateTemplatesData, (current) => {
        const currentMerged = mergeTemplates(current).templates;
        copy = duplicateTemplate(template, currentMerged.map((entry) => entry.id));
        const problems = validateCustomTemplate(copy);
        if (problems.length) throw new Error(problems.join(' '));
        const nextList = [...customTemplatesOnly(current.templates), { ...copy, builtin: false }];
        return {
          next: validateTemplatesData({ version: 1, templates: nextList }),
          message: 'chore(cms): duplicate template',
        };
      });
      if (!result.result || !copy) throw new Error('No template copy was committed.');
      const duplicated = copy as CmsTemplate;
      const commit = result.result;
      await ctx.logActivity({
        type: 'template.saved',
        summary: 'Duplicated template "' + template.name + '" as "' + duplicated.name + '"',
        targetPath: CMS_PATHS.templates,
        commitSha: commit.commitSha,
        metadata: { templateId: duplicated.id, sourceId: template.id },
      });
      ctx.toast('ok', 'Template duplicated', 'Created custom template "' + duplicated.name + '".', commit.commitUrl);
      setStatusText('Duplicated template "' + template.name + '" as "' + duplicated.name + '".', 'ok', commit.commitUrl);
      await refreshFromRepository();
    }

    async function deleteTemplateFlow(template: CmsTemplate): Promise<void> {
      assertPermission(ctx, 'manage_templates');
      const confirmed = await ctx.confirm({
        title: 'Delete custom template?',
        message: 'Delete custom template "' + template.name + '"?',
        detail: 'This removes "' + template.id + '" from ' + CMS_PATHS.templates + ' in one guarded commit. Built-in templates and existing pages are not affected.',
        confirmLabel: 'Delete template',
        danger: true,
      });
      if (!confirmed) return;
      if (!host.isConnected) return;
      const store = createStore(ctx);
      const result = await store.updateJson(CMS_PATHS.templates, TEMPLATES_FALLBACK, validateTemplatesData, (current) => {
        const custom = customTemplatesOnly(current.templates);
        if (!custom.some((entry) => entry.id === template.id)) {
          throw new Error('Template "' + template.id + '" no longer exists in ' + CMS_PATHS.templates + '.');
        }
        const nextList = custom.filter((entry) => entry.id !== template.id);
        return {
          next: validateTemplatesData({ version: 1, templates: nextList }),
          message: 'chore(cms): delete template ' + template.id,
        };
      });
      if (!result.result) throw new Error('No template change was committed.');
      const commit = result.result;
      if (templateForm?.templateId === template.id) templateForm = null;
      if (templatePreviewId === template.id) templatePreviewId = null;
      await ctx.logActivity({
        type: 'template.deleted',
        summary: 'Deleted custom template "' + template.name + '"',
        targetPath: CMS_PATHS.templates,
        commitSha: commit.commitSha,
        metadata: { templateId: template.id },
      });
      ctx.toast('ok', 'Template deleted', 'Removed custom template "' + template.name + '".', commit.commitUrl);
      setStatusText('Deleted template "' + template.name + '".', 'ok', commit.commitUrl);
      await refreshFromRepository();
    }

    function paintList(): void {
      listHost.replaceChildren();
      const base = templateCategory ? merged.filter((template) => template.category === templateCategory) : merged;
      const visible = searchTemplates(base, templateQuery);
      if (!merged.length) {
        listHost.append(emptyState('No templates available', 'Built-in templates should appear here; reload the library.', [], 'template-empty'));
        return;
      }
      if (!visible.length) {
        listHost.append(emptyState('No matching templates', 'Try a different search query or category filter.', [], 'template-empty'));
        return;
      }
      for (const template of visible) {
        const isBuiltin = template.builtin === true;
        const main: Array<Node | string | null | undefined | false> = [
          el(
            'div',
            { class: 'ad-studio-row' },
            el('strong', { class: 'ad-studio-list-title', text: template.name }),
            pill(isBuiltin ? 'Builtin' : 'Custom', isBuiltin ? 'neutral' : 'info'),
            pill(template.category || 'Custom', 'neutral')
          ),
          el('span', { class: 'ad-studio-list-meta' }, el('span', { text: template.id })),
          el('p', { class: 'ad-studio-muted', text: template.description || 'No description.' }),
          codeBlock(template.body.length > 700 ? template.body.slice(0, 700) + '\n…' : template.body, { testid: 'template-body-preview' }),
        ];
        if (templatePreviewId === template.id) {
          main.push(
            el('div', { class: 'ad-studio-stack' },
              el('span', { class: 'ad-studio-muted', text: 'Generated page preview (title = template name):' }),
              codeBlock(renderTemplatePreview(template, template.name), { testid: 'template-preview-output' })
            )
          );
        }
        const actions: HTMLElement[] = [];
        const previewBtn = button(
          templatePreviewId === template.id ? 'Hide preview' : 'Preview',
          () => {
            templatePreviewId = templatePreviewId === template.id ? null : template.id;
            paintList();
          },
          { testid: 'template-preview', title: 'Preview the generated page source' }
        );
        actions.push(previewBtn);
        const duplicateBtn = button(
          'Duplicate',
          () => {
            void run(duplicateBtn, 'Duplicate template', async () => {
              await duplicateTemplateFlow(template);
            });
          },
          { testid: 'template-duplicate', title: 'Create an editable custom copy of this template' }
        );
        if (!ctx.can('manage_templates')) duplicateBtn.disabled = true;
        actions.push(duplicateBtn);
        if (!isBuiltin) {
          actions.push(
            button(
              'Edit',
              () => {
                templateForm = { mode: 'edit', templateId: template.id };
                renderActiveTab();
              },
              { testid: 'template-edit' }
            )
          );
          const deleteBtn = button(
            'Delete',
            () => {
              void run(deleteBtn, 'Delete template', async () => {
                await deleteTemplateFlow(template);
              });
            },
            { variant: 'danger', testid: 'template-delete' }
          );
          if (!ctx.can('manage_templates')) deleteBtn.disabled = true;
          actions.push(deleteBtn);
        }
        listHost.append(
          el(
            'div',
            { class: 'ad-studio-list-item', 'data-testid': 'template-item', 'data-template-id': template.id },
            el('div', { class: 'ad-studio-list-main' }, ...main),
            el('div', { class: 'ad-studio-list-actions' }, ...actions)
          )
        );
      }
    }

    searchInput.addEventListener('input', () => {
      templateQuery = searchInput.value;
      paintList();
    });
    categorySelect.addEventListener('change', () => {
      templateCategory = categorySelect.value;
      paintList();
    });

    paintList();

    wrap.append(
      panel('Templates', [el('div', { class: 'ad-studio-toolbar' }, searchInput, categorySelect, newButton), listHost], {
        subtitle: merged.length + ' templates (' + merged.filter((template) => template.builtin).length + ' built-in, ' + merged.filter((template) => !template.builtin).length + ' custom). Built-in templates can only be previewed or duplicated.',
        testid: 'template-panel',
      })
    );
    if (templateForm) wrap.append(buildTemplateForm());
    wrap.append(buildTemplatePagePanel(merged));
    return wrap;
  }

  /* ================================================================= snippets */

  function buildSnippetForm(): HTMLElement {
    const form = snippetForm;
    if (!form) return el('div');
    const editing = form.mode === 'edit' ? loaded.snippets.data.snippets.find((snippet) => snippet.id === form.snippetId) : undefined;
    if (form.mode === 'edit' && !editing) return el('div');

    const nameInput = textInput({ value: editing?.name ?? '', placeholder: 'Snippet name', testid: 'snippet-name', label: 'Snippet name', required: true });
    const descriptionInput = textInput({ value: editing?.description ?? '', placeholder: 'What is this snippet for?', testid: 'snippet-description', label: 'Description' });
    const categoryInput = textInput({ value: editing?.category ?? 'General', placeholder: 'General', testid: 'snippet-category', label: 'Category' });
    const languageInput = textInput({ value: editing?.language ?? 'text', placeholder: 'text, ts, bash…', testid: 'snippet-language', label: 'Language' });
    const tagsInput = textInput({ value: (editing?.tags ?? []).join(', '), placeholder: 'tag-one, tag-two', testid: 'snippet-tags', label: 'Tags' });
    const contentInput = textArea({
      value: editing?.content ?? '',
      placeholder: 'Snippet content (Markdown, code or text)…',
      testid: 'snippet-content',
      label: 'Snippet content',
      rows: 8,
      monospace: true,
      spellcheck: false,
    });
    const errorBox = el('div', { 'data-testid': 'snippet-form-error', role: 'alert', 'aria-live': 'assertive' });

    const saveButton = button(
      editing ? 'Save snippet' : 'Create snippet',
      () => {
        void run(saveButton, 'Save snippet', async () => {
          assertPermission(ctx, 'manage_templates');
          errorBox.replaceChildren();
          const name = nameInput.value.trim();
          const description = descriptionInput.value.trim();
          const category = categoryInput.value.trim() || 'General';
          const language = languageInput.value.trim() || 'text';
          const tags = tagsInput.value.split(',').map((tag) => tag.trim()).filter(Boolean);
          const content = contentInput.value;
          const existingList = loaded.snippets.data.snippets;
          let id: string;
          if (editing) id = editing.id;
          else id = uniqueIdFrom(slugify(name), existingList.map((snippet) => snippet.id), 'snippet');
          const now = new Date().toISOString();
          const candidate: CmsSnippet = {
            id,
            name,
            description,
            category,
            language,
            content,
            tags,
            createdAt: editing?.createdAt ?? now,
            updatedAt: now,
          };
          const problems = validateCustomSnippet(candidate);
          if (editing && !existingList.some((snippet) => snippet.id === editing.id)) problems.push('This snippet no longer exists. Reload the library.');
          if (problems.length) {
            errorBox.replaceChildren(notice(problems.join(' '), 'err'));
            return;
          }
          const store = createStore(ctx);
          const result = await store.updateJson(CMS_PATHS.snippets, SNIPPETS_FALLBACK, validateSnippetsData, (current) => {
            const list = current.snippets.slice();
            if (editing) {
              const index = list.findIndex((snippet) => snippet.id === candidate.id);
              if (index < 0) throw new Error('Snippet "' + candidate.id + '" no longer exists in ' + CMS_PATHS.snippets + '. Reload and try again.');
              list[index] = candidate;
              return { next: validateSnippetsData({ version: 1, snippets: list }), message: 'chore(cms): update snippet ' + candidate.id };
            }
            if (list.some((snippet) => snippet.id === candidate.id)) {
              throw new Error('A snippet with id "' + candidate.id + '" was created concurrently. Reload the library and save again.');
            }
            list.push(candidate);
            return { next: validateSnippetsData({ version: 1, snippets: list }), message: 'chore(cms): create snippet ' + candidate.id };
          });
          if (!result.result) throw new Error('No snippet change was committed.');
          const commit = result.result;
          const savedId = editing ? editing.id : candidate.id;
          await ctx.logActivity({
            type: 'snippet.saved',
            summary: (editing ? 'Updated snippet "' : 'Created snippet "') + name + '"',
            targetPath: CMS_PATHS.snippets,
            commitSha: commit.commitSha,
            metadata: { snippetId: savedId, mode: editing ? 'edit' : 'create' },
          });
          snippetForm = null;
          lastSnippetSavedId = savedId;
          ctx.toast('ok', editing ? 'Snippet saved' : 'Snippet created', 'Snippet "' + name + '" was committed.', commit.commitUrl);
          setStatusText((editing ? 'Saved' : 'Created') + ' snippet "' + name + '".', 'ok', commit.commitUrl);
          await refreshFromRepository();
        });
      },
      { variant: 'primary', testid: 'snippet-save', title: permissionTitle('manage_templates') }
    );
    if (!ctx.can('manage_templates')) saveButton.disabled = true;

    const cancelButton = button(
      'Cancel',
      () => {
        snippetForm = null;
        renderActiveTab();
      },
      { testid: 'snippet-cancel' }
    );

    const actions: HTMLElement[] = [saveButton];
    if (editing) {
      const deleteButton = button(
        'Delete snippet',
        () => {
          void run(deleteButton, 'Delete snippet', async () => {
            const confirmed = await ctx.confirm({
              title: 'Delete snippet?',
              message: 'Delete snippet "' + editing.name + '"?',
              detail: 'This removes "' + editing.id + '" from ' + CMS_PATHS.snippets + '. Pages that already contain the snippet text are not changed.',
              confirmLabel: 'Delete snippet',
              danger: true,
            });
            if (!confirmed) return;
            if (!host.isConnected) return;
            assertPermission(ctx, 'manage_templates');
            const deleted = await deleteSnippetFlow(editing, false);
            if (deleted) {
              snippetForm = null;
              await refreshFromRepository();
            }
          });
        },
        { variant: 'danger', testid: 'snippet-delete' }
      );
      if (!ctx.can('manage_templates')) deleteButton.disabled = true;
      actions.push(deleteButton);
    }
    actions.push(cancelButton);

    const grid = el(
      'div',
      { class: 'ad-studio-fields' },
      field('Name', nameInput),
      field('Category', categoryInput),
      field('Language', languageInput),
      field('Tags (comma-separated)', tagsInput),
      el('div', { class: 'full' }, field('Description', descriptionInput)),
      el('div', { class: 'full' }, field('Content', contentInput, 'Inserted verbatim (line endings normalised to LF). In tables, pipes and line breaks are escaped by the insertion helper.'))
    );
    if (editing) grid.prepend(el('div', { class: 'full' }, el('span', { class: 'ad-studio-muted', text: 'Snippet id: ' + editing.id })));

    return panel(editing ? 'Edit snippet' : 'New snippet', [grid, errorBox], {
      subtitle: 'Snippets are stored in ' + CMS_PATHS.snippets + ' and shared across all projects.',
      actions,
      testid: 'snippet-form',
    });
  }

  /** Delete a snippet through a guarded updateJson. Returns true when committed. */
  async function deleteSnippetFlow(snippet: CmsSnippet, refresh = true): Promise<boolean> {
    assertPermission(ctx, 'manage_templates');
    const store = createStore(ctx);
    const result = await store.updateJson(CMS_PATHS.snippets, SNIPPETS_FALLBACK, validateSnippetsData, (current) => {
      if (!current.snippets.some((entry) => entry.id === snippet.id)) {
        throw new Error('Snippet "' + snippet.id + '" no longer exists in ' + CMS_PATHS.snippets + '.');
      }
      return {
        next: validateSnippetsData({ version: 1, snippets: current.snippets.filter((entry) => entry.id !== snippet.id) }),
        message: 'chore(cms): delete snippet ' + snippet.id,
      };
    });
    if (!result.result) throw new Error('No snippet change was committed.');
    const commit = result.result;
    if (snippetForm?.snippetId === snippet.id) snippetForm = null;
    await ctx.logActivity({
      type: 'snippet.deleted',
      summary: 'Deleted snippet "' + snippet.name + '"',
      targetPath: CMS_PATHS.snippets,
      commitSha: commit.commitSha,
      metadata: { snippetId: snippet.id },
    });
    ctx.toast('ok', 'Snippet deleted', 'Removed snippet "' + snippet.name + '".', commit.commitUrl);
    setStatusText('Deleted snippet "' + snippet.name + '".', 'ok', commit.commitUrl);
    if (refresh) await refreshFromRepository();
    return true;
  }

  async function duplicateSnippetFlow(snippet: CmsSnippet): Promise<void> {
    assertPermission(ctx, 'manage_templates');
    const store = createStore(ctx);
    let copy: CmsSnippet | null = null;
    const result = await store.updateJson(CMS_PATHS.snippets, SNIPPETS_FALLBACK, validateSnippetsData, (current) => {
      copy = duplicateSnippet(snippet, current.snippets.map((entry) => entry.id));
      const problems = validateCustomSnippet(copy);
      if (problems.length) throw new Error(problems.join(' '));
      return {
        next: validateSnippetsData({ version: 1, snippets: [...current.snippets, copy] }),
        message: 'chore(cms): duplicate snippet ' + copy.id,
      };
    });
    if (!result.result || !copy) throw new Error('No snippet copy was committed.');
    const duplicated = copy as CmsSnippet;
    const commit = result.result;
    await ctx.logActivity({
      type: 'snippet.saved',
      summary: 'Duplicated snippet "' + snippet.name + '" as "' + duplicated.name + '"',
      targetPath: CMS_PATHS.snippets,
      commitSha: commit.commitSha,
      metadata: { snippetId: duplicated.id, sourceId: snippet.id },
    });
    ctx.toast('ok', 'Snippet duplicated', 'Created snippet "' + duplicated.name + '".', commit.commitUrl);
    setStatusText('Duplicated snippet "' + snippet.name + '" as "' + duplicated.name + '".', 'ok', commit.commitUrl);
    await refreshFromRepository();
  }

  function renderSnippetsTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    const snippets = loaded.snippets.data.snippets;
    if (snippetForm?.mode === 'edit' && !snippets.some((snippet) => snippet.id === snippetForm!.snippetId)) snippetForm = null;

    const roleIssue = permissionIssue(ctx, 'manage_templates');
    if (roleIssue) wrap.append(notice(roleIssue, 'warn', 'snippet-role-note'));
    const editIssue = permissionIssue(ctx, 'edit');
    if (editIssue) wrap.append(notice(editIssue, 'warn', 'snippet-edit-role-note'));
    wrap.append(
      notice(
        'Snippets are global repository records in ' + CMS_PATHS.snippets + ', shared by every project in this repository (no per-project copy needed).',
        'info',
        'snippet-global-notice'
      )
    );

    if (lastSnippetInsert) {
      const inserted = lastSnippetInsert;
      wrap.append(
        panel(
          'Snippet inserted',
          [
            el('p', { text: 'Snippet "' + inserted.itemName + '" was appended to the page and committed.' }),
            el('p', { class: 'ad-studio-path', text: inserted.path }),
            el(
              'div',
              { class: 'ad-studio-row' },
              button('Open page', () => void ctx.openPage(inserted.path), { variant: 'primary', testid: 'snippet-open-page' }),
              commitLink(inserted.commitSha, inserted.commitUrl)
            ),
          ],
          { testid: 'snippet-insert-result' }
        )
      );
    }

    if (snippetForm) wrap.append(buildSnippetForm());

    /* ------------------------------------------------------ search + list */
    const queryInput = textInput({ placeholder: 'Search snippets by name, tag, description or content…', testid: 'snippet-search', label: 'Search snippets' });
    const languageSelect = selectInput(
      [['', 'All languages'], ...[...new Set(snippets.map((snippet) => snippet.language).filter(Boolean))].sort().map((language) => [language, language] as [string, string])],
      { testid: 'snippet-language-filter', label: 'Filter by language' }
    );
    const allTags = [...new Set(snippets.flatMap((snippet) => snippet.tags ?? []).map((tag) => tag.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const tagSelect = selectInput(
      [['', 'All tags'], ...allTags.map((tag) => [tag, tag] as [string, string])],
      { testid: 'snippet-tag-filter', label: 'Filter by tag' }
    );
    const chipsHost = el('div', { class: 'ad-studio-chip-row', 'data-testid': 'snippet-category-chips' });
    const listHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'snippet-list' });
    let categoryFilter = '';
    let insertSnippetSelect: HTMLSelectElement | null = null;
    let insertPageSelect: HTMLSelectElement | null = null;

    const newButton = button(
      'New snippet',
      () => {
        snippetForm = { mode: 'create' };
        renderActiveTab();
      },
      { variant: 'primary', testid: 'snippet-new', title: permissionTitle('manage_templates') }
    );
    if (!ctx.can('manage_templates')) newButton.disabled = true;

    function paintChips(): void {
      const categories = listSnippetCategories(snippets);
      chipsHost.replaceChildren();
      const allChip = el('button', {
        type: 'button',
        class: 'ad-studio-chip' + (categoryFilter === '' ? ' is-active' : ''),
        'data-testid': 'snippet-category-chip',
        'data-category': '',
        text: 'All (' + snippets.length + ')',
      });
      allChip.addEventListener('click', () => {
        categoryFilter = '';
        paintChips();
        paintList();
      });
      chipsHost.append(allChip);
      for (const category of categories) {
        const count = snippets.filter((snippet) => snippet.category === category).length;
        const chip = el('button', {
          type: 'button',
          class: 'ad-studio-chip' + (categoryFilter.toLowerCase() === category.toLowerCase() ? ' is-active' : ''),
          'data-testid': 'snippet-category-chip',
          'data-category': category,
          text: category + ' (' + count + ')',
        });
        chip.addEventListener('click', () => {
          categoryFilter = categoryFilter.toLowerCase() === category.toLowerCase() ? '' : category;
          paintChips();
          paintList();
        });
        chipsHost.append(chip);
      }
    }

    function paintList(): void {
      listHost.replaceChildren();
      if (!snippets.length) {
        listHost.append(emptyState('No snippets yet', 'Create a reusable snippet to insert shared text or code into pages.', [], 'snippet-empty'));
        return;
      }
      const visible = searchSnippets(snippets, {
        query: queryInput.value,
        category: categoryFilter,
        language: languageSelect.value,
        tag: tagSelect.value,
      });
      if (!visible.length) {
        listHost.append(emptyState('No matching snippets', 'Try a different query, category chip, language or tag.', [], 'snippet-empty'));
        return;
      }
      for (const snippet of visible) {
        const main: Array<Node | string | null | undefined | false> = [
          el(
            'div',
            { class: 'ad-studio-row' },
            el('strong', { class: 'ad-studio-list-title', text: snippet.name }),
            pill(snippet.category || 'General', 'neutral'),
            pill(snippet.language || 'text', 'info'),
            ...(snippet.tags ?? []).map((tag) => el('span', { class: 'ad-studio-chip', text: tag }))
          ),
          el('span', { class: 'ad-studio-list-meta' }, el('span', { text: snippet.id }), snippet.updatedAt ? el('span', { text: 'updated ' + snippet.updatedAt.slice(0, 10) }) : null),
          snippet.description ? el('p', { class: 'ad-studio-muted', text: snippet.description }) : null,
          codeBlock(snippet.content, { testid: 'snippet-preview' }),
        ];
        const actions: HTMLElement[] = [];
        actions.push(
          button(
            'Insert',
            () => {
              if (insertSnippetSelect) insertSnippetSelect.value = snippet.id;
              if (insertSnippetSelect) insertSnippetSelect.dispatchEvent(new Event('change'));
            },
            { testid: 'snippet-insert', title: 'Append this snippet to a page' }
          )
        );
        actions.push(
          button(
            'Edit',
            () => {
              snippetForm = { mode: 'edit', snippetId: snippet.id };
              renderActiveTab();
            },
            { testid: 'snippet-edit' }
          )
        );
        const duplicateBtn = button(
          'Duplicate',
          () => {
            void run(duplicateBtn, 'Duplicate snippet', async () => {
              await duplicateSnippetFlow(snippet);
            });
          },
          { testid: 'snippet-duplicate' }
        );
        if (!ctx.can('manage_templates')) duplicateBtn.disabled = true;
        actions.push(duplicateBtn);
        const deleteBtn = button(
          'Delete',
          () => {
            void run(deleteBtn, 'Delete snippet', async () => {
              const confirmed = await ctx.confirm({
                title: 'Delete snippet?',
                message: 'Delete snippet "' + snippet.name + '"?',
                detail: 'This removes "' + snippet.id + '" from ' + CMS_PATHS.snippets + '. Pages that already contain the snippet text are not changed.',
                confirmLabel: 'Delete snippet',
                danger: true,
              });
              if (!confirmed) return;
              if (!host.isConnected) return;
              await deleteSnippetFlow(snippet, true);
            });
          },
          { variant: 'danger', testid: 'snippet-delete' }
        );
        if (!ctx.can('manage_templates')) deleteBtn.disabled = true;
        actions.push(deleteBtn);
        listHost.append(
          el(
            'div',
            { class: 'ad-studio-list-item', 'data-testid': 'snippet-item', 'data-snippet-id': snippet.id },
            el('div', { class: 'ad-studio-list-main' }, ...main),
            el('div', { class: 'ad-studio-list-actions' }, ...actions)
          )
        );
      }
    }

    queryInput.addEventListener('input', () => paintList());
    languageSelect.addEventListener('change', () => paintList());
    tagSelect.addEventListener('change', () => paintList());
    paintChips();
    paintList();

    wrap.append(
      panel('Snippets', [el('div', { class: 'ad-studio-toolbar' }, queryInput, languageSelect, tagSelect, newButton), chipsHost, listHost], {
        subtitle: snippets.length + ' snippet' + (snippets.length === 1 ? '' : 's') + ' in ' + CMS_PATHS.snippets + '.',
        testid: 'snippet-panel',
      })
    );

    /* ------------------------------------------- insert snippet into page */
    interface PreparedSnippetInsert {
      head: string;
      pagePath: string;
      pageSha: string;
      snippetId: string;
      snippetName: string;
      originalText: string;
      nextText: string;
      addedLines: number;
      addedChars: number;
    }
    let prepared: PreparedSnippetInsert | null = null;
    const pageList = loaded.snapshot.pages.slice().sort((a, b) => a.path.localeCompare(b.path));
    const defaultPage = ctx.focusPath && pageList.some((page) => page.path === ctx.focusPath)
      ? ctx.focusPath
      : (pageList.find((page) => page.path.startsWith((ctx.project ? projectDirectory(ctx.config.contentRoot, ctx.project.slug) : ctx.config.contentRoot) + '/'))?.path ?? pageList[0]?.path ?? '');
    const pageSelect = pageList.length
      ? selectInput(pageList.map((page) => [page.path, pageDisplayPath(page.path, ctx.config.contentRoot)] as [string, string]), {
          value: defaultPage,
          testid: 'snippet-insert-page',
          label: 'Target page',
        })
      : selectInput([['', 'No pages available']], { value: '', testid: 'snippet-insert-page', label: 'Target page' });
    if (!pageList.length) pageSelect.disabled = true;
    const snippetSelect = snippets.length
      ? selectInput(snippets.map((snippet) => [snippet.id, snippet.name + ' · ' + snippet.category] as [string, string]), {
          testid: 'snippet-insert-snippet',
          label: 'Snippet to insert',
        })
      : selectInput([['', 'No snippets available']], { value: '', testid: 'snippet-insert-snippet', label: 'Snippet to insert' });
    if (!snippets.length) snippetSelect.disabled = true;
    insertSnippetSelect = snippetSelect;
    insertPageSelect = pageSelect;
    const outputHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'snippet-insert-output-host' });
    const confirmBtn = button(
      'Insert snippet into page',
      () => {
        void run(confirmBtn, 'Insert snippet', async () => {
          assertPermission(ctx, 'edit');
          const current = prepared;
          if (!current) throw new Error('Preview the insertion first.');
          if (pageSelect.value !== current.pagePath || snippetSelect.value !== current.snippetId) {
            throw new Error('The selection changed since the preview. Preview the insertion again.');
          }
          const confirmed = await ctx.confirm({
            title: 'Insert snippet into page?',
            message: 'Append snippet "' + current.snippetName + '" to the end of ' + pageDisplayPath(current.pagePath, ctx.config.contentRoot) + '?',
            detail:
              'Adds ' + current.addedLines + ' line(s) and ' + current.addedChars + ' character(s) at the end of the page, separated by a blank line.\n' +
              'Existing content and frontmatter are preserved byte-for-byte.\n\n' +
              'Target: ' + current.pagePath + '\nThe commit is pinned to branch head ' + shortSha(current.head) + ' and page SHA ' + shortSha(current.pageSha) + '.',
            confirmLabel: 'Insert snippet',
          });
          if (!confirmed) return;
          if (!host.isConnected) return;
          const result = await commitPrepared(ctx.client, {
            message: 'docs: insert snippet ' + current.snippetName + ' into ' + current.pagePath,
            files: [{ path: current.pagePath, content: current.nextText }],
            expectedShas: { [current.pagePath]: current.pageSha },
            expectedHeadSha: current.head,
          });
          await ctx.logActivity({
            type: 'document.edited',
            summary: 'Inserted snippet "' + current.snippetName + '" into ' + current.pagePath,
            targetPath: current.pagePath,
            commitSha: result.commitSha,
            metadata: { snippet: current.snippetId, addedLines: current.addedLines, addedChars: current.addedChars },
          });
          prepared = null;
          lastSnippetInsert = { path: current.pagePath, commitSha: result.commitSha, commitUrl: result.commitUrl, itemName: current.snippetName };
          ctx.toast('ok', 'Snippet inserted', 'Appended "' + current.snippetName + '" to ' + pageDisplayPath(current.pagePath, ctx.config.contentRoot) + '.', result.commitUrl);
          setStatusText('Inserted snippet "' + current.snippetName + '" into ' + pageDisplayPath(current.pagePath, ctx.config.contentRoot) + '.', 'ok', result.commitUrl);
          await refreshFromRepository();
        });
      },
      { variant: 'primary', testid: 'snippet-insert-confirm', title: permissionTitle('edit') }
    );
    confirmBtn.disabled = true;
    if (!ctx.can('edit')) confirmBtn.title = permissionTitle('edit') ?? '';

    const invalidate = (): void => {
      prepared = null;
      confirmBtn.disabled = true;
      if (ctx.can('edit')) confirmBtn.title = '';
      outputHost.replaceChildren(notice('Choose a target page and a snippet, then preview the insertion.', 'info'));
    };

    const previewBtn = button(
      'Preview insertion',
      () => {
        void run(previewBtn, 'Preview snippet insertion', async () => {
          clearError();
          const pagePath = pageSelect.value;
          const snippetId = snippetSelect.value;
          if (!pagePath) throw new Error('Choose a target page.');
          const snippet = snippets.find((entry) => entry.id === snippetId);
          if (!snippet) throw new Error('Choose a snippet to insert.');
          // Resolve the head before reading the page so the commit can pin both the head and the blob SHA.
          const head = await ctx.client.resolveHead();
          const file = await ctx.client.readText(pagePath);
          if (!file) throw new Error('Target page no longer exists on GitHub: ' + pagePath);
          const inserted = insertSnippet(snippet, {});
          if (!inserted.trim()) throw new Error('This snippet has no content to insert.');
          const appended = appendToPage(file.text, inserted);
          prepared = {
            head,
            pagePath,
            pageSha: file.sha,
            snippetId: snippet.id,
            snippetName: snippet.name,
            originalText: file.text,
            nextText: appended.text,
            addedLines: appended.addedLines,
            addedChars: appended.addedChars,
          };
          if (!host.isConnected) return;
          confirmBtn.disabled = !ctx.can('edit');
          confirmBtn.title = permissionTitle('edit') ?? '';
          const addedPart = appended.text.slice(file.text.length);
          outputHost.replaceChildren(
            el('p', {
              class: 'ad-studio-muted',
              'data-testid': 'snippet-insert-stats',
              text:
                'Appends ' + appended.addedLines + ' line(s) and ' + appended.addedChars + ' character(s) to ' +
                pageDisplayPath(pagePath, ctx.config.contentRoot) + ' at branch head ' + shortSha(head) +
                ' (page SHA ' + shortSha(file.sha) + '). ' + file.text.split('\n').length + ' existing line(s) stay byte-for-byte unchanged.',
            }),
            codeBlock(addedPart, { testid: 'snippet-insert-output' }),
            codeBlock(appended.text, { testid: 'snippet-insert-result-preview' })
          );
          setStatusText('Preview ready: snippet "' + snippet.name + '" will be appended to ' + pageDisplayPath(pagePath, ctx.config.contentRoot) + '.', 'idle');
        });
      },
      { testid: 'snippet-insert-preview' }
    );

    pageSelect.addEventListener('change', invalidate);
    snippetSelect.addEventListener('change', invalidate);
    invalidate();

    const insertPanel = panel(
      'Insert snippet into page',
      [
        el('div', { class: 'ad-studio-fields' }, field('Target page', pageSelect), field('Snippet', snippetSelect)),
        el('div', { class: 'ad-studio-row' }, previewBtn, confirmBtn),
        outputHost,
      ],
      {
        subtitle: 'Appends the snippet at the end of the page body; existing content and frontmatter are never modified. The commit is pinned to the head and page SHA read during preview.',
        testid: 'snippet-insert-form',
      }
    );
    wrap.append(insertPanel);
    return wrap;
  }

  /* ============================================================ reusable blocks */

  /** Delete a shared block through a guarded updateJson. */
  async function deleteBlockFlow(block: ReusableBlock, askConfirm: boolean): Promise<boolean> {
    assertPermission(ctx, 'manage_templates');
    const impact = blockImpact(loaded.blocks.data, block.id, loaded.snapshot.pages);
    if (askConfirm) {
      const detail = impact.length
        ? 'Used by ' + impact.length + ' page(s) via synchronized references:\n' + impact.map((path) => '• ' + path).join('\n') +
          '\n\nSynchronized references are expanded centrally at Astro build time from ' + CMS_PATHS.blocks +
          '. After deletion those markers render a visible "not found" warning on the next build until the markers are removed or the block is restored. Static copies already pasted into pages are not changed.'
        : 'This removes "' + block.id + '" from ' + CMS_PATHS.blocks + ' in one guarded commit. No page currently references it.';
      const confirmed = await ctx.confirm({
        title: 'Delete shared block?',
        message: 'Delete reusable block "' + block.name + '" (' + block.id + ')?',
        detail,
        confirmLabel: 'Delete block',
        danger: true,
      });
      if (!confirmed) return false;
      if (!host.isConnected) return false;
    }
    const store = createStore(ctx);
    const result = await store.updateJson(CMS_PATHS.blocks, BLOCKS_FALLBACK, validateBlocksData, (current) => {
      if (!current.blocks.some((entry) => entry.id === block.id)) {
        throw new Error('Block "' + block.id + '" no longer exists in ' + CMS_PATHS.blocks + '.');
      }
      const nextData: BlocksData = { version: 1, blocks: current.blocks.filter((entry) => entry.id !== block.id) };
      if (current.references) nextData.references = current.references;
      return { next: validateBlocksData(nextData), message: 'chore(cms): delete block ' + block.id };
    });
    if (!result.result) throw new Error('No block change was committed.');
    const commit = result.result;
    if (blockForm?.blockId === block.id) blockForm = null;
    await ctx.logActivity({
      type: 'block.deleted',
      summary: 'Deleted reusable block "' + block.name + '" (' + block.id + ')',
      targetPath: CMS_PATHS.blocks,
      commitSha: commit.commitSha,
      metadata: { blockId: block.id, affectedPages: impact.length },
    });
    ctx.toast('ok', 'Block deleted', 'Removed reusable block "' + block.name + '".', commit.commitUrl);
    setStatusText('Deleted reusable block "' + block.name + '".', 'ok', commit.commitUrl);
    await refreshFromRepository();
    return true;
  }

  function buildBlockForm(blocks: ReusableBlock[]): HTMLElement {
    const form = blockForm;
    if (!form) return el('div');
    const editing = form.mode === 'edit' ? blocks.find((block) => block.id === form.blockId) : undefined;
    if (form.mode === 'edit' && !editing) return el('div');

    const idInput = textInput({
      value: editing?.id ?? '',
      placeholder: 'e.g. shared-warning (auto from name if empty)',
      testid: 'block-id',
      label: 'Block id',
    });
    if (editing) idInput.readOnly = true;
    const nameInput = textInput({ value: editing?.name ?? '', placeholder: 'Block name', testid: 'block-name', label: 'Block name', required: true });
    const descriptionInput = textInput({ value: editing?.description ?? '', placeholder: 'Where and why to use this block', testid: 'block-description', label: 'Description' });
    const contentInput = textArea({
      value: editing?.content ?? '',
      placeholder: 'Markdown content merged into pages that use the shared block…',
      testid: 'block-content',
      label: 'Block content',
      rows: 8,
      monospace: true,
      spellcheck: false,
    });
    const errorBox = el('div', { 'data-testid': 'block-form-error', role: 'alert', 'aria-live': 'assertive' });

    const saveButton = button(
      editing ? 'Save block' : 'Create block',
      () => {
        void run(saveButton, 'Save reusable block', async () => {
          assertPermission(ctx, 'manage_templates');
          errorBox.replaceChildren();
          const name = nameInput.value.trim();
          const description = descriptionInput.value.trim();
          const content = contentInput.value;
          const problems: string[] = [];
          if (!name) problems.push('Block name is required.');
          if (!content.trim()) problems.push('Block content is required.');
          let id: string;
          if (editing) {
            id = editing.id;
          } else {
            const rawId = idInput.value.trim();
            if (rawId) {
              const check = validateBlockId(rawId);
              if (!check.ok) problems.push(check.error);
              id = check.ok ? check.id : rawId;
              if (blocks.some((block) => block.id === id)) problems.push('A block with id "' + id + '" already exists. Choose a different id.');
            } else {
              const slug = slugify(name || '');
              id = uniqueIdFrom('shared-' + (slug.length >= 2 ? slug : 'block'), blocks.map((block) => block.id), 'shared-block');
            }
          }
          if (editing && !blocks.some((block) => block.id === editing.id)) problems.push('This block no longer exists. Reload the library.');
          if (problems.length) {
            errorBox.replaceChildren(notice(problems.join(' '), 'err'));
            return;
          }
          const now = new Date().toISOString();
          const candidate: ReusableBlock = { id, name, description, content, updatedAt: now, updatedBy: ctx.actor };
          const impact = editing ? blockImpact(loaded.blocks.data, id, loaded.snapshot.pages) : [];
          if (editing && impact.length) {
            const confirmed = await ctx.confirm({
              title: 'Update shared block used by pages?',
              message: 'Block "' + editing.name + '" is referenced by ' + impact.length + ' page(s). Save the updated shared content?',
              detail:
                'Affected pages:\n' + impact.map((path) => '• ' + path).join('\n') +
                '\n\nSynchronized references (<div data-shared-block="' + id + '"></div>) are updated centrally by the Astro build from ' + CMS_PATHS.blocks +
                ' — every affected page shows the new content after the next Pages rebuild. Pages containing a static copy of the old text are not updated.',
              confirmLabel: 'Save shared block',
            });
            if (!confirmed) return;
            if (!host.isConnected) return;
          }
          const store = createStore(ctx);
          const result = await store.updateJson(CMS_PATHS.blocks, BLOCKS_FALLBACK, validateBlocksData, (current) => {
            const list = current.blocks.slice();
            if (editing) {
              const index = list.findIndex((block) => block.id === candidate.id);
              if (index < 0) throw new Error('Block "' + candidate.id + '" no longer exists in ' + CMS_PATHS.blocks + '. Reload and try again.');
              list[index] = candidate;
            } else {
              if (list.some((block) => block.id === candidate.id)) throw new Error('A block with id "' + candidate.id + '" already exists.');
              list.push(candidate);
            }
            const nextData: BlocksData = { version: 1, blocks: list };
            if (current.references) nextData.references = current.references;
            return { next: validateBlocksData(nextData), message: 'chore(cms): save block ' + candidate.id };
          });
          if (!result.result) throw new Error('No block change was committed.');
          const commit = result.result;
          await ctx.logActivity({
            type: 'block.saved',
            summary: (editing ? 'Updated' : 'Created') + ' reusable block "' + candidate.name + '" (' + candidate.id + ')',
            targetPath: CMS_PATHS.blocks,
            commitSha: commit.commitSha,
            metadata: { blockId: candidate.id, mode: editing ? 'edit' : 'create', affectedPages: impact.length },
          });
          blockForm = null;
          lastBlockSavedId = candidate.id;
          ctx.toast('ok', editing ? 'Block saved' : 'Block created', 'Reusable block "' + candidate.name + '" was committed.', commit.commitUrl);
          setStatusText((editing ? 'Saved' : 'Created') + ' reusable block "' + candidate.name + '".', 'ok', commit.commitUrl);
          await refreshFromRepository();
        });
      },
      { variant: 'primary', testid: 'block-save', title: permissionTitle('manage_templates') }
    );
    if (!ctx.can('manage_templates')) saveButton.disabled = true;

    const cancelButton = button(
      'Cancel',
      () => {
        blockForm = null;
        renderActiveTab();
      },
      { testid: 'block-cancel' }
    );

    const actions: HTMLElement[] = [saveButton];
    if (editing) {
      const deleteButton = button(
        'Delete block',
        () => {
          void run(deleteButton, 'Delete reusable block', async () => {
            await deleteBlockFlow(editing, true);
          });
        },
        { variant: 'danger', testid: 'block-delete' }
      );
      if (!ctx.can('manage_templates')) deleteButton.disabled = true;
      actions.push(deleteButton);
    }
    actions.push(cancelButton);

    const grid = el(
      'div',
      { class: 'ad-studio-fields' },
      field('Block id', idInput, editing ? 'Block ids are referenced by pages and cannot be renamed.' : '2–48 lowercase letters, numbers and dashes. Leave empty to generate from the name.'),
      field('Name', nameInput),
      el('div', { class: 'full' }, field('Description', descriptionInput)),
      el('div', { class: 'full' }, field('Content (Markdown)', contentInput, 'Merged into synchronized references and copied verbatim by static insertion.'))
    );

    return panel(editing ? 'Edit reusable block' : 'New reusable block', [grid, errorBox], {
      subtitle: 'Reusable blocks are stored in ' + CMS_PATHS.blocks + ' and shared across all projects.',
      actions,
      testid: 'block-form',
    });
  }

  function renderBlocksTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    const blocks = loaded.blocks.data.blocks;
    const report = findBlockReferences(loaded.blocks.data, loaded.snapshot.pages);
    if (blockForm?.mode === 'edit' && !blocks.some((block) => block.id === blockForm!.blockId)) blockForm = null;

    const roleIssue = permissionIssue(ctx, 'manage_templates');
    if (roleIssue) wrap.append(notice(roleIssue, 'warn', 'block-role-note'));
    const editIssue = permissionIssue(ctx, 'edit');
    if (editIssue) wrap.append(notice(editIssue, 'warn', 'block-edit-role-note'));

    wrap.append(
      notice(
        'How shared blocks work: a synchronized reference marker such as <div data-shared-block="id"></div> is expanded at Astro build time from ' +
          CMS_PATHS.blocks + ' — a production Pages rebuild is required before content changes appear on the site. ' +
          'Markers that point at a missing block render a visible "not found" warning in the built page. ' +
          'This console never edits other pages live: use the marker for synchronized content, or "Static copy" to paste the current Markdown once.',
        'info',
        'block-build-notice'
      )
    );

    if (report.warnings.length) {
      wrap.append(
        panel(
          'Reference warnings',
          [
            el('div', { class: 'ad-studio-stack', 'data-testid': 'block-warnings' },
              ...report.warnings.map((warning) => notice(warning, 'warn'))
            ),
          ],
          { subtitle: 'Scanned from the latest snapshot of pages.', testid: 'block-warnings-panel' }
        )
      );
    }

    const newButton = button(
      'New reusable block',
      () => {
        blockForm = { mode: 'create' };
        renderActiveTab();
      },
      { variant: 'primary', testid: 'block-new', title: permissionTitle('manage_templates') }
    );
    if (!ctx.can('manage_templates')) newButton.disabled = true;

    const listHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'block-list' });
    let insertBlockSelect: HTMLSelectElement | null = null;

    const copyMarkup = async (markup: string): Promise<void> => {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(markup);
          ctx.toast('ok', 'Marker copied', 'Paste it into any page: ' + markup);
          setStatusText('Copied reference marker: ' + markup, 'ok');
          return;
        }
      } catch {
        /* clipboard may be unavailable in this browser context */
      }
      ctx.toast('warn', 'Clipboard unavailable', 'Copy the marker manually: ' + markup);
      setStatusText('Clipboard unavailable; copy the marker manually: ' + markup, 'warn');
    };

    if (!blocks.length) {
      listHost.append(emptyState('No reusable blocks yet', 'Create a block to share a warning, banner or note across pages with synchronized references or static copies.', [], 'block-empty'));
    } else {
      for (const block of blocks) {
        const refs = report.references[block.id] ?? [];
        let markup = '';
        try {
          markup = blockReferenceMarkup(block.id);
        } catch {
          markup = '';
        }
        const main: Array<Node | string | null | undefined | false> = [
          el(
            'div',
            { class: 'ad-studio-row' },
            el('strong', { class: 'ad-studio-list-title', text: block.name }),
            pill(block.id, 'neutral'),
            pill(refs.length + ' reference' + (refs.length === 1 ? '' : 's'), refs.length ? 'ok' : 'neutral')
          ),
          block.description ? el('p', { class: 'ad-studio-muted', text: block.description }) : null,
          el('span', { class: 'ad-studio-list-meta' }, block.updatedAt ? el('span', { text: 'updated ' + block.updatedAt.slice(0, 10) }) : null, block.updatedBy ? el('span', { text: 'by ' + block.updatedBy }) : null),
          codeBlock(block.content, { testid: 'block-content-preview' }),
          el('div', { class: 'ad-studio-stack', 'data-testid': 'block-impact' },
            el('span', { class: 'ad-studio-muted', text: 'Dependency impact — synchronized references on pages:' }),
            refs.length
              ? el('ul', { class: 'ad-studio-list' }, ...refs.map((path) => el('li', { class: 'ad-studio-path', text: path })))
              : el('span', { class: 'ad-studio-muted', text: 'No page currently references this block. Editing or deleting it does not change any page.' })
          ),
          el('div', { class: 'ad-studio-stack' },
            el('span', { class: 'ad-studio-muted', text: 'Synchronized reference (build-time) — paste this marker into a page; expanded on the next Astro/Pages build:' }),
            el('div', { class: 'ad-studio-row' },
              codeBlock(markup, { testid: 'block-reference-markup' }),
              button('Copy marker', () => void copyMarkup(markup), { testid: 'block-copy-markup', title: 'Copy the synchronized reference marker' })
            )
          ),
        ];
        const actions: HTMLElement[] = [
          button(
            'Insert content into page (static copy)',
            () => {
              if (insertBlockSelect) {
                insertBlockSelect.value = block.id;
                insertBlockSelect.dispatchEvent(new Event('change'));
              }
            },
            { testid: 'block-insert', title: 'Static copy: append the current Markdown once; later block edits do not update the page' }
          ),
          button(
            'Edit',
            () => {
              blockForm = { mode: 'edit', blockId: block.id };
              renderActiveTab();
            },
            { testid: 'block-edit' }
          ),
        ];
        const deleteBtn = button(
          'Delete',
          () => {
            void run(deleteBtn, 'Delete reusable block', async () => {
              await deleteBlockFlow(block, true);
            });
          },
          { variant: 'danger', testid: 'block-delete' }
        );
        if (!ctx.can('manage_templates')) deleteBtn.disabled = true;
        actions.push(deleteBtn);
        listHost.append(
          el(
            'div',
            { class: 'ad-studio-list-item' + (block.id === lastBlockSavedId ? ' is-selected' : ''), 'data-testid': 'block-item', 'data-block-id': block.id },
            el('div', { class: 'ad-studio-list-main' }, ...main),
            el('div', { class: 'ad-studio-list-actions' }, ...actions)
          )
        );
      }
    }

    if (blockForm) wrap.append(buildBlockForm(blocks));

    wrap.append(
      panel('Reusable blocks', [el('div', { class: 'ad-studio-toolbar' }, newButton), listHost], {
        subtitle: blocks.length + ' block' + (blocks.length === 1 ? '' : 's') + ' in ' + CMS_PATHS.blocks + '. “Static copy” inserts the current Markdown once; “Synchronized reference (build-time)” stays linked.',
        testid: 'block-panel',
      })
    );

    /* -------------------------------------------- static insertion panel */
    interface PreparedBlockInsert {
      head: string;
      pagePath: string;
      pageSha: string;
      blockId: string;
      blockName: string;
      originalText: string;
      nextText: string;
      addedLines: number;
      addedChars: number;
    }
    let prepared: PreparedBlockInsert | null = null;
    const pageList = loaded.snapshot.pages.slice().sort((a, b) => a.path.localeCompare(b.path));
    const defaultPage = ctx.focusPath && pageList.some((page) => page.path === ctx.focusPath)
      ? ctx.focusPath
      : (pageList.find((page) => page.path.startsWith((ctx.project ? projectDirectory(ctx.config.contentRoot, ctx.project.slug) : ctx.config.contentRoot) + '/'))?.path ?? pageList[0]?.path ?? '');
    const pageSelect = pageList.length
      ? selectInput(pageList.map((page) => [page.path, pageDisplayPath(page.path, ctx.config.contentRoot)] as [string, string]), {
          value: defaultPage,
          testid: 'block-insert-page',
          label: 'Target page',
        })
      : selectInput([['', 'No pages available']], { value: '', testid: 'block-insert-page', label: 'Target page' });
    if (!pageList.length) pageSelect.disabled = true;
    const blockSelect = blocks.length
      ? selectInput(blocks.map((block) => [block.id, block.name + ' (' + block.id + ')'] as [string, string]), {
          testid: 'block-insert-block',
          label: 'Block to insert',
        })
      : selectInput([['', 'No blocks available']], { value: '', testid: 'block-insert-block', label: 'Block to insert' });
    if (!blocks.length) blockSelect.disabled = true;
    insertBlockSelect = blockSelect;

    const outputHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'block-insert-output-host' });
    const confirmBtn = button(
      'Insert static copy into page',
      () => {
        void run(confirmBtn, 'Insert shared block', async () => {
          assertPermission(ctx, 'edit');
          const current = prepared;
          if (!current) throw new Error('Preview the static insertion first.');
          if (pageSelect.value !== current.pagePath || blockSelect.value !== current.blockId) {
            throw new Error('The selection changed since the preview. Preview the insertion again.');
          }
          const confirmed = await ctx.confirm({
            title: 'Insert static copy of shared block?',
            message: 'Append the current content of "' + current.blockName + '" to the end of ' + pageDisplayPath(current.pagePath, ctx.config.contentRoot) + '?',
            detail:
              'This is a STATIC COPY: the Markdown is pasted into the page once (' + current.addedLines + ' line(s), ' + current.addedChars + ' character(s)). ' +
              'Later edits to the shared block will not update this page; paste the synchronized reference marker instead if you need build-time updates.\n\n' +
              'Existing content and frontmatter are preserved byte-for-byte. Target: ' + current.pagePath +
              '\nPinned to branch head ' + shortSha(current.head) + ' and page SHA ' + shortSha(current.pageSha) + '.',
            confirmLabel: 'Insert static copy',
          });
          if (!confirmed) return;
          if (!host.isConnected) return;
          const result = await commitPrepared(ctx.client, {
            message: 'docs: insert shared block ' + current.blockName + ' into ' + current.pagePath,
            files: [{ path: current.pagePath, content: current.nextText }],
            expectedShas: { [current.pagePath]: current.pageSha },
            expectedHeadSha: current.head,
          });
          await ctx.logActivity({
            type: 'document.edited',
            summary: 'Inserted static copy of shared block "' + current.blockName + '" into ' + current.pagePath,
            targetPath: current.pagePath,
            commitSha: result.commitSha,
            metadata: { blockId: current.blockId, mode: 'static-copy', addedLines: current.addedLines },
          });
          prepared = null;
          lastBlockInsert = { path: current.pagePath, commitSha: result.commitSha, commitUrl: result.commitUrl, itemName: current.blockName };
          ctx.toast('ok', 'Static block content inserted', 'Appended a copy of "' + current.blockName + '" to ' + pageDisplayPath(current.pagePath, ctx.config.contentRoot) + '.', result.commitUrl);
          setStatusText('Inserted static copy of block "' + current.blockName + '" into ' + pageDisplayPath(current.pagePath, ctx.config.contentRoot) + '.', 'ok', result.commitUrl);
          await refreshFromRepository();
        });
      },
      { variant: 'primary', testid: 'block-insert-confirm', title: permissionTitle('edit') }
    );
    confirmBtn.disabled = true;
    if (!ctx.can('edit')) confirmBtn.title = permissionTitle('edit') ?? '';

    const invalidate = (): void => {
      prepared = null;
      confirmBtn.disabled = true;
      if (ctx.can('edit')) confirmBtn.title = '';
      outputHost.replaceChildren(notice('Static copy: choose a page and a block, then preview the appended Markdown.', 'info'));
    };

    const previewBtn = button(
      'Preview static insertion',
      () => {
        void run(previewBtn, 'Preview block insertion', async () => {
          clearError();
          const pagePath = pageSelect.value;
          const blockId = blockSelect.value;
          if (!pagePath) throw new Error('Choose a target page.');
          const block = blocks.find((entry) => entry.id === blockId);
          if (!block) throw new Error('Choose a reusable block to insert.');
          const staticContent = renderBlockMarkdown(block.content);
          if (!staticContent.trim()) throw new Error('This block has no content to insert.');
          const head = await ctx.client.resolveHead();
          const file = await ctx.client.readText(pagePath);
          if (!file) throw new Error('Target page no longer exists on GitHub: ' + pagePath);
          const appended = appendToPage(file.text, staticContent);
          prepared = {
            head,
            pagePath,
            pageSha: file.sha,
            blockId: block.id,
            blockName: block.name,
            originalText: file.text,
            nextText: appended.text,
            addedLines: appended.addedLines,
            addedChars: appended.addedChars,
          };
          if (!host.isConnected) return;
          confirmBtn.disabled = !ctx.can('edit');
          confirmBtn.title = permissionTitle('edit') ?? '';
          const addedPart = appended.text.slice(file.text.length);
          outputHost.replaceChildren(
            el('p', {
              class: 'ad-studio-muted',
              'data-testid': 'block-insert-stats',
              text:
                'Static copy appends ' + appended.addedLines + ' line(s) and ' + appended.addedChars + ' character(s) to ' +
                pageDisplayPath(pagePath, ctx.config.contentRoot) + ' at branch head ' + shortSha(head) + ' (page SHA ' + shortSha(file.sha) + '). ' +
                'The page does not stay linked to the shared block.',
            }),
            codeBlock(addedPart, { testid: 'block-insert-output' }),
            codeBlock(appended.text, { testid: 'block-insert-result-preview' })
          );
          setStatusText('Preview ready: static copy of block "' + block.name + '" will be appended to ' + pageDisplayPath(pagePath, ctx.config.contentRoot) + '.', 'idle');
        });
      },
      { testid: 'block-insert-preview' }
    );
    pageSelect.addEventListener('change', invalidate);
    blockSelect.addEventListener('change', invalidate);
    invalidate();

    wrap.append(
      panel(
        'Insert block content into page — Static copy vs Synchronized reference',
        [
          el('p', {
            text:
              'Static copy (this form): pastes the block’s current Markdown into the page once; later block edits do not update that page. ' +
              'Synchronized reference (build-time): paste the <div data-shared-block="id"></div> marker into a page yourself — the Astro build expands it from ' +
              CMS_PATHS.blocks + ' on every rebuild, so all referencing pages update together after a Pages rebuild.',
          }),
          el('div', { class: 'ad-studio-fields' }, field('Target page', pageSelect), field('Block (static copy)', blockSelect)),
          el('div', { class: 'ad-studio-row' }, previewBtn, confirmBtn),
          outputHost,
        ],
        { testid: 'block-insert-form' }
      )
    );

    if (lastBlockInsert) {
      const inserted = lastBlockInsert;
      wrap.append(
        panel(
          'Static block copy inserted',
          [
            el('p', { text: 'The current Markdown of "' + inserted.itemName + '" was appended to the page as a static copy and committed.' }),
            el('p', { class: 'ad-studio-path', text: inserted.path }),
            el(
              'div',
              { class: 'ad-studio-row' },
              button('Open page', () => void ctx.openPage(inserted.path), { variant: 'primary', testid: 'block-insert-open-page' }),
              commitLink(inserted.commitSha, inserted.commitUrl)
            ),
          ],
          { testid: 'block-insert-result' }
        )
      );
    }
    return wrap;
  }

  /* ================================================================== folders */

  interface FolderOperationPreview {
    kind: 'duplicate' | 'copy';
    sourceProject: string;
    sourceFolder: string;
    targetProject: string;
    targetFolder: string;
    pairs: Array<{ source: string; target: string; rel: string }>;
    collisions: string[];
  }

  function projectPages(slug: string): Array<{ path: string; text: string; sha: string }> {
    const prefix = projectDirectory(ctx.config.contentRoot, slug) + '/';
    return loaded.snapshot.pages.filter((page) => page.path.startsWith(prefix));
  }

  /** All project-relative folder prefixes that contain pages (including nested ancestors). */
  function folderChoices(slug: string): string[] {
    const prefix = projectDirectory(ctx.config.contentRoot, slug) + '/';
    const set = new Set<string>();
    for (const page of loaded.snapshot.pages) {
      if (!page.path.startsWith(prefix)) continue;
      const parts = page.path.slice(prefix.length).split('/');
      parts.pop();
      for (let index = 1; index <= parts.length; index += 1) set.add(parts.slice(0, index).join('/'));
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }

  function pagesInFolder(slug: string, folder: string): Array<{ path: string; text: string; sha: string }> {
    const prefix = projectDirectory(ctx.config.contentRoot, slug) + '/' + folder + '/';
    return loaded.snapshot.pages.filter((page) => page.path.startsWith(prefix)).sort((a, b) => a.path.localeCompare(b.path));
  }

  function renderFoldersTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    const contentRoot = ctx.config.contentRoot;
    const projectSlugs = allProjectSlugs();
    if (!projectSlugs.length) {
      wrap.append(emptyState('No projects found', 'Create a project before managing folder metadata or copying folders.', [], 'folder-empty'));
      return wrap;
    }
    const scopeSlugs = ctx.project ? [ctx.project.slug] : projectSlugs;
    const metaIssue = permissionIssue(ctx, 'manage_config');
    if (metaIssue) wrap.append(notice(metaIssue, 'warn', 'folder-meta-role-note'));
    const createIssue = permissionIssue(ctx, 'create');
    if (createIssue) wrap.append(notice(createIssue, 'warn', 'folder-create-role-note'));
    wrap.append(
      notice(
        'Templates, snippets and reusable blocks are global repository records shared by every project — they do not need per-project copies. Folders are real project directories under ' +
          contentRoot + '; use Duplicate folder (same project) or Copy folder to project (cross-project) to copy a section’s pages in one guarded commit. Pages only: images and other binary files are not copied; relative links and images in copies are rewritten to keep pointing at existing targets.',
        'info',
        'folder-shared-notice'
      )
    );

    if (lastFolderOp) {
      const op = lastFolderOp;
      wrap.append(
        panel(
          op.kind === 'duplicate' ? 'Folder duplicated' : 'Folder copied to project',
          [
            el('p', { text: op.files.length + ' page(s) committed from ' + op.source + ' to ' + op.destination + '.' }),
            el('div', { class: 'ad-studio-stack' }, ...op.files.slice(0, 20).map((path) => el('span', { class: 'ad-studio-path', text: path }))),
            op.files.length > 20 ? el('span', { class: 'ad-studio-muted', text: '… and ' + (op.files.length - 20) + ' more file(s).' }) : null,
            op.warnings.length
              ? notice('Link rewrite notes: ' + op.warnings.join(' · '), 'warn')
              : null,
            el(
              'div',
              { class: 'ad-studio-row' },
              op.files.length ? button('Open first copied page', () => void ctx.openPage(op.files[0]), { variant: 'primary', testid: 'folder-open-first' }) : null,
              commitLink(op.commitSha, op.commitUrl)
            ),
          ],
          { testid: op.kind === 'duplicate' ? 'folder-duplicate-result' : 'folder-copy-result' }
        )
      );
    }

    /* -------------------------------------------------------- folder list */
    const detected: Array<{ slug: string; folder: string; fullPath: string; pageCount: number; description: string; defaultTemplateId: string; order: number | null; metadataOnly: boolean }> = [];
    const detectedPaths = new Set<string>();
    for (const slug of scopeSlugs) {
      const pages = projectPages(slug);
      for (const folder of projectFolders(pages, loaded.folders.data)) {
        detected.push({
          slug,
          folder: folder.path.startsWith(projectDirectory(contentRoot, slug) + '/') ? folder.path.slice(projectDirectory(contentRoot, slug).length + 1) : folder.path,
          fullPath: folder.path,
          pageCount: folder.pageCount,
          description: folder.description,
          defaultTemplateId: folder.defaultTemplateId,
          order: folder.order,
          metadataOnly: false,
        });
        detectedPaths.add(folder.path.toLowerCase());
      }
    }
    for (const meta of loaded.folders.data.folders) {
      if (detectedPaths.has(meta.path.toLowerCase())) continue;
      if (!scopeSlugs.some((slug) => meta.path === projectDirectory(contentRoot, slug) || meta.path.startsWith(projectDirectory(contentRoot, slug) + '/'))) continue;
      const slug = projectSlugFromContentPath(meta.path, contentRoot) ?? scopeSlugs[0];
      const dir = projectDirectory(contentRoot, slug);
      detected.push({
        slug,
        folder: meta.path === dir ? '' : meta.path.startsWith(dir + '/') ? meta.path.slice(dir.length + 1) : meta.path,
        fullPath: meta.path,
        pageCount: 0,
        description: meta.description,
        defaultTemplateId: meta.defaultTemplateId ?? '',
        order: meta.order ?? null,
        metadataOnly: true,
      });
    }
    detected.sort((a, b) => a.fullPath.localeCompare(b.fullPath));
    const allFolderPaths = detected.map((entry) => entry.fullPath);
    if (!folderMetaPath || !allFolderPaths.includes(folderMetaPath)) folderMetaPath = allFolderPaths[0] ?? null;

    const listHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'folder-list' });
    if (!detected.length) {
      listHost.append(emptyState('No folders yet', 'Folders appear here when pages live in subfolders of a project.', [], 'folder-empty'));
    } else {
      for (const entry of detected) {
        const main: Array<Node | string | null | undefined | false> = [
          el(
            'div',
            { class: 'ad-studio-row' },
            el('strong', { class: 'ad-studio-list-title', text: '/' + (entry.folder || '') }),
            pill(entry.slug, 'info'),
            pill(entry.pageCount + ' page' + (entry.pageCount === 1 ? '' : 's'), entry.pageCount ? 'ok' : 'neutral'),
            entry.metadataOnly ? pill('metadata only', 'warn') : null
          ),
          el('span', { class: 'ad-studio-list-meta' }, el('span', { text: entry.fullPath })),
          el('p', { class: 'ad-studio-muted', text: entry.description || 'No description metadata.' }),
          el('span', {
            class: 'ad-studio-muted',
            text:
              'Default template: ' + templateName(entry.defaultTemplateId || undefined) +
              ' · Order: ' + (entry.order === null || entry.order === undefined ? 'none' : String(entry.order)),
          }),
        ];
        const editBtn = button(
          'Edit metadata',
          () => {
            folderMetaPath = entry.fullPath;
            renderActiveTab();
          },
          { testid: 'folder-edit', title: 'Edit folder metadata for ' + entry.fullPath }
        );
        listHost.append(
          el(
            'div',
            { class: 'ad-studio-list-item' + (entry.fullPath === folderMetaPath ? ' is-selected' : ''), 'data-testid': 'folder-item', 'data-folder-path': entry.fullPath },
            el('div', { class: 'ad-studio-list-main' }, ...main),
            el('div', { class: 'ad-studio-list-actions' }, editBtn)
          )
        );
      }
    }
    wrap.append(
      panel('Folders', [listHost], {
        subtitle: ctx.project ? 'Folders in project ' + ctx.project.slug + ' (' + contentRoot + '/' + ctx.project.slug + ').' : 'Folders across all projects under ' + contentRoot + '.',
        testid: 'folder-panel',
      })
    );

    /* --------------------------------------------------- folder metadata form */
    const metaForm = el('div', { class: 'ad-studio-stack' });
    if (!allFolderPaths.length) {
      metaForm.append(notice('No folders are available for metadata editing yet.', 'info'));
    } else {
      const selectedPath = folderMetaPath as string;
      const meta = folderMetadataFor(loaded.folders.data, selectedPath);
      const pathSelect = selectInput(allFolderPaths.map((path) => [path, path] as [string, string]), {
        value: selectedPath,
        testid: 'folder-meta-path',
        label: 'Folder path',
      });
      const descriptionInput = textArea({
        value: meta?.description ?? '',
        placeholder: 'Describe what this folder contains',
        testid: 'folder-meta-description',
        label: 'Folder description',
        rows: 2,
      });
      const templateSelect = selectInput(
        [['', 'None'], ...mergedTemplates().map((template) => [template.id, template.name + (template.builtin ? ' (builtin)' : ' (custom)')] as [string, string])],
        { value: meta?.defaultTemplateId ?? '', testid: 'folder-meta-template', label: 'Default template' }
      );
      const orderInput = textInput({
        value: meta?.order === null || meta?.order === undefined ? '' : String(meta.order),
        placeholder: 'e.g. 10',
        testid: 'folder-meta-order',
        label: 'Folder order',
        type: 'number',
      });
      const metaError = el('div', { 'data-testid': 'folder-meta-error', role: 'alert', 'aria-live': 'assertive' });

      pathSelect.addEventListener('change', () => {
        const nextPath = pathSelect.value;
        folderMetaPath = nextPath;
        const nextMeta = folderMetadataFor(loaded.folders.data, nextPath);
        descriptionInput.value = nextMeta?.description ?? '';
        templateSelect.value = nextMeta?.defaultTemplateId ?? '';
        orderInput.value = nextMeta?.order === null || nextMeta?.order === undefined ? '' : String(nextMeta.order);
        metaError.replaceChildren();
        for (const item of listHost.querySelectorAll('.ad-studio-list-item')) {
          item.classList.toggle('is-selected', (item as HTMLElement).dataset.folderPath === nextPath);
        }
      });

      const saveMetaBtn = button(
        'Save folder metadata',
        () => {
          void run(saveMetaBtn, 'Save folder metadata', async () => {
            assertPermission(ctx, 'manage_config');
            metaError.replaceChildren();
            const pathCheck = validateFolderMetadataPath(pathSelect.value, contentRoot);
            if (!pathCheck.ok) {
              metaError.replaceChildren(notice(pathCheck.error, 'err'));
              return;
            }
            const templateId = templateSelect.value;
            if (templateId && !mergedTemplates().some((template) => template.id === templateId)) {
              metaError.replaceChildren(notice('Choose an existing template as the folder default.', 'err'));
              return;
            }
            const orderRaw = orderInput.value.trim();
            let order: number | null = null;
            if (orderRaw !== '') {
              const parsedOrder = Number(orderRaw);
              if (!Number.isFinite(parsedOrder)) {
                metaError.replaceChildren(notice('Order must be a finite number or left empty.', 'err'));
                return;
              }
              order = parsedOrder;
            }
            const existing = folderMetadataFor(loaded.folders.data, pathCheck.path);
            const now = new Date().toISOString();
            const entry: FolderMetadata = {
              path: pathCheck.path,
              description: descriptionInput.value.trim(),
              updatedAt: now,
              updatedBy: ctx.actor,
              order,
            };
            if (templateId) entry.defaultTemplateId = templateId;
            const store = createStore(ctx);
            const result = await store.updateJson(CMS_PATHS.folders, FOLDERS_FALLBACK, validateFoldersData, (current) => ({
              next: upsertFolderMetadata(current, entry),
              message: 'chore(cms): update folder metadata ' + pathCheck.path,
            }));
            if (!result.result) throw new Error('No folder metadata change was committed.');
            const commit = result.result;
            folderMetaPath = pathCheck.path;
            await ctx.logActivity({
              type: 'project.settings_changed',
              summary: 'Updated folder metadata for ' + pageDisplayPath(pathCheck.path, contentRoot) + '/',
              targetPath: CMS_PATHS.folders,
              commitSha: commit.commitSha,
              metadata: { folder: pathCheck.path, defaultTemplate: templateId || null, order: order ?? null, hadPrevious: existing ? true : false },
            });
            ctx.toast('ok', 'Folder metadata saved', 'Updated metadata for ' + pageDisplayPath(pathCheck.path, contentRoot) + '/.', commit.commitUrl);
            setStatusText('Saved folder metadata for ' + pageDisplayPath(pathCheck.path, contentRoot) + '/.', 'ok', commit.commitUrl);
            await refreshFromRepository();
          });
        },
        { variant: 'primary', testid: 'folder-meta-save', title: permissionTitle('manage_config') }
      );
      if (!ctx.can('manage_config')) saveMetaBtn.disabled = true;

      metaForm.append(
        el(
          'div',
          { class: 'ad-studio-fields' },
          el('div', { class: 'full' }, field('Folder path', pathSelect)),
          field('Default template', templateSelect),
          field('Order', orderInput, 'Lower numbers sort first; leave empty for no explicit order.'),
          el('div', { class: 'full' }, field('Description', descriptionInput, 'Stored in ' + CMS_PATHS.folders + '; folder metadata is non-destructive and never moves pages.'))
        ),
        metaError,
        el('div', { class: 'ad-studio-row' }, saveMetaBtn)
      );
    }
    wrap.append(
      panel('Folder metadata', [metaForm], {
        subtitle: 'Select a folder path (detected from pages or existing metadata), edit its description, default template and order, then save with a guarded updateJson commit.',
        testid: 'folder-meta-form',
      })
    );

    /* ---------------------------------------------------- folder operations */
    const initialDupProject = ctx.project?.slug ?? projectSlugs[0];
    const initialDupChoices = folderChoices(initialDupProject);
    const initialDupFolder = initialDupChoices[0] ?? '';
    const dupState = {
      sourceProject: initialDupProject,
      sourceFolder: initialDupFolder,
      destination: initialDupFolder ? initialDupFolder + '-copy' : '',
      preview: null as FolderOperationPreview | null,
    };

    function computeFolderPlan(kind: 'duplicate' | 'copy', sourceProject: string, sourceFolder: string, targetProject: string, targetFolderRaw: string): FolderOperationPreview {
      const slugCheck = validateProjectSlug(targetProject);
      if (!slugCheck.ok) throw new Error('Destination project: ' + slugCheck.error);
      const destCheck = normaliseFolderInput(targetFolderRaw);
      if (!destCheck.ok) throw new Error(destCheck.error);
      const normDest = destCheck.folder;
      if (!sourceFolder) throw new Error('Choose a source folder.');
      const sourcePrefix = projectDirectory(contentRoot, sourceProject) + '/' + sourceFolder + '/';
      const sourcePages = loaded.snapshot.pages.filter((page) => page.path.startsWith(sourcePrefix)).sort((a, b) => a.path.localeCompare(b.path));
      if (!sourcePages.length) throw new Error('No pages were found under ' + contentRoot + '/' + sourceProject + '/' + sourceFolder + '/.');
      if (sourceProject === slugCheck.rel && (normDest === sourceFolder || normDest.startsWith(sourceFolder + '/'))) {
        throw new Error('The destination folder must be outside the source folder (copying “' + sourceFolder + '” into itself is not allowed).');
      }
      if (kind === 'duplicate' && slugCheck.rel !== sourceProject) {
        throw new Error('Duplicating a folder keeps it in the same project; use “Copy folder to project” for another project.');
      }
      const pairs: FolderOperationPreview['pairs'] = [];
      const collisions: string[] = [];
      const seenTargets = new Set<string>();
      for (const page of sourcePages) {
        const relWithin = page.path.slice(sourcePrefix.length);
        const relCheck = normalizePageRelPath(normDest + '/' + relWithin);
        if (!relCheck.ok) throw new Error(relCheck.error);
        const targetPath = pagePathInProject(contentRoot, slugCheck.rel, relCheck.rel);
        const lower = targetPath.toLowerCase();
        if (seenTargets.has(lower)) {
          collisions.push('Two pages map to the same target ' + targetPath + '.');
          continue;
        }
        seenTargets.add(lower);
        const collision = findPageCollision(loaded.snapshot.pages, targetPath, contentRoot);
        if (collision) collisions.push(collision + ' (' + targetPath + ')');
        pairs.push({ source: page.path, target: targetPath, rel: relCheck.rel });
      }
      return {
        kind,
        sourceProject,
        sourceFolder,
        targetProject: slugCheck.rel,
        targetFolder: normDest,
        pairs,
        collisions,
      };
    }

    function paintFolderPreview(hostEl: HTMLElement, preview: FolderOperationPreview | null, emptyMessage: string): void {
      hostEl.replaceChildren();
      if (!preview) {
        hostEl.append(el('p', { class: 'ad-studio-muted', text: emptyMessage }));
        return;
      }
      hostEl.append(
        el('p', {
          class: 'ad-studio-muted',
          text:
            'Planned ' + preview.pairs.length + ' page(s): ' + projectDirectory(contentRoot, preview.sourceProject) + '/' + preview.sourceFolder +
            '/ → ' + projectDirectory(contentRoot, preview.targetProject) + '/' + preview.targetFolder + '/',
        })
      );
      if (preview.collisions.length) {
        hostEl.append(notice('Collisions detected — resolve before copying: ' + preview.collisions.join(' '), 'err', 'folder-collision-error'));
      } else {
        hostEl.append(notice('No collisions detected in the current snapshot; GitHub is checked again at the pinned branch head before any write.', 'ok'));
      }
      hostEl.append(
        table(
          ['Source page', 'Target path'],
          preview.pairs.map((pair) => [
            el('code', { class: 'ad-studio-path', text: pair.source }),
            el('code', { class: 'ad-studio-path', text: pair.target }),
          ]),
          { empty: 'No pages found.' }
        )
      );
    }

    /* ---- duplicate folder (same project) ---- */
    const dupPreviewHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'folder-duplicate-preview' });
    const dupSourceProjectSelect = selectInput(projectSlugs.map((slug) => [slug, projectLabel(slug)] as [string, string]), {
      value: dupState.sourceProject,
      testid: 'folder-duplicate-source-project',
      label: 'Source project',
    });
    const dupSourceFolderSelect = selectInput([], { value: dupState.sourceFolder, testid: 'folder-duplicate-source-folder', label: 'Source folder' });
    const dupDestinationInput = textInput({ value: dupState.destination, placeholder: 'e.g. guides-copy', testid: 'folder-duplicate-destination', label: 'Destination folder' });
    async function executeDuplicate(plan: FolderOperationPreview): Promise<void> {
      assertPermission(ctx, 'create');
      if (plan.collisions.length) throw new Error('Collisions detected: ' + plan.collisions.join(' '));
      const sourceLabel = pageDisplayPath(projectDirectory(contentRoot, plan.sourceProject) + '/' + plan.sourceFolder, contentRoot) + '/';
      const destLabel = pageDisplayPath(projectDirectory(contentRoot, plan.targetProject) + '/' + plan.targetFolder, contentRoot) + '/';
      if (!host.isConnected) return;
      const confirmed = await ctx.confirm({
        title: 'Duplicate folder?',
        message: 'Duplicate ' + plan.pairs.length + ' page(s) from ' + sourceLabel + ' to ' + destLabel + '?',
        detail:
          'Files to create (one commit):\n' + plan.pairs.slice(0, 30).map((pair) => '• ' + pageDisplayPath(pair.source, contentRoot) + ' → ' + pageDisplayPath(pair.target, contentRoot)).join('\n') +
          (plan.pairs.length > 30 ? '\n… and ' + (plan.pairs.length - 30) + ' more' : '') +
          '\n\nUses the shared duplicatePages operation: fresh branch head read, fresh remote collision check, relative links rewritten in the copies, one commit with expectedShas for every new file. Existing files are never overwritten.',
        confirmLabel: 'Duplicate ' + plan.pairs.length + ' page(s)',
      });
      if (!confirmed) return;
      if (!host.isConnected) return;
      const result = await duplicatePages(
        ctx.client,
        { contentRoot, siteBase: ctx.config.siteBase },
        plan.pairs.map((pair) => ({ source: pair.source, target: pair.target })),
        { message: 'docs: duplicate folder ' + sourceLabel + ' to ' + destLabel }
      );
      dupState.preview = null;
      lastFolderOp = {
        kind: 'duplicate',
        commitSha: result.commitSha,
        commitUrl: result.commitUrl,
        files: result.files,
        source: sourceLabel,
        destination: destLabel,
        warnings: result.warnings,
      };
      await ctx.logActivity({
        type: 'document.created',
        summary: 'Duplicated folder ' + sourceLabel + ' to ' + destLabel + ' (' + result.files.length + ' page(s))',
        targetPath: projectDirectory(contentRoot, plan.targetProject) + '/' + plan.targetFolder,
        commitSha: result.commitSha,
        metadata: { pages: result.files.length, source: sourceLabel, destination: destLabel, warnings: result.warnings.length },
      });
      ctx.toast('ok', 'Folder duplicated', 'Created ' + result.files.length + ' page(s) in ' + destLabel + '.', result.commitUrl);
      setStatusText('Duplicated folder ' + sourceLabel + ' to ' + destLabel + '.', 'ok', result.commitUrl);
      await refreshFromRepository();
    }

    const dupConfirmBtn = button(
      'Confirm duplicate',
      () => {
        void run(dupConfirmBtn, 'Duplicate folder', async () => {
          assertPermission(ctx, 'create');
          const plan = dupState.preview;
          if (!plan) throw new Error('Preview the duplicate first.');
          const destProbe = normaliseFolderInput(dupDestinationInput.value);
          if (
            plan.sourceProject !== dupSourceProjectSelect.value ||
            plan.sourceFolder !== dupSourceFolderSelect.value ||
            !destProbe.ok || plan.targetFolder !== destProbe.folder
          ) {
            throw new Error('The folder selection changed since the preview. Preview the duplicate again.');
          }
          await executeDuplicate(plan);
        });
      },
      { variant: 'primary', testid: 'folder-duplicate-confirm', title: permissionTitle('create') }
    );
    dupConfirmBtn.disabled = true;
    if (!ctx.can('create')) dupConfirmBtn.title = permissionTitle('create') ?? '';

    const refreshDupFolders = (): void => {
      const choices = folderChoices(dupSourceProjectSelect.value);
      if (!choices.includes(dupState.sourceFolder)) dupState.sourceFolder = choices[0] ?? '';
      setOptions(dupSourceFolderSelect, choices.length ? choices.map((folder) => [folder, folder] as [string, string]) : [['', 'No folders with pages']], dupState.sourceFolder);
      dupSourceFolderSelect.disabled = !choices.length;
    };
    const invalidateDup = (): void => {
      dupState.preview = null;
      dupConfirmBtn.disabled = true;
      if (ctx.can('create')) dupConfirmBtn.title = '';
      paintFolderPreview(dupPreviewHost, null, 'Choose a source folder and destination, then preview the duplicate.');
    };
    dupSourceProjectSelect.addEventListener('change', () => {
      dupState.sourceProject = dupSourceProjectSelect.value;
      dupState.sourceFolder = '';
      refreshDupFolders();
      dupState.destination = dupState.sourceFolder ? dupState.sourceFolder + '-copy' : '';
      dupDestinationInput.value = dupState.destination;
      invalidateDup();
    });
    dupSourceFolderSelect.addEventListener('change', () => {
      dupState.sourceFolder = dupSourceFolderSelect.value;
      dupState.destination = dupState.sourceFolder ? dupState.sourceFolder + '-copy' : '';
      dupDestinationInput.value = dupState.destination;
      invalidateDup();
    });
    dupDestinationInput.addEventListener('input', () => {
      dupState.destination = dupDestinationInput.value;
      invalidateDup();
    });
    refreshDupFolders();
    dupDestinationInput.value = dupState.destination;
    paintFolderPreview(dupPreviewHost, null, 'Choose a source folder and destination, then preview the duplicate.');

    const dupPreviewBtn = button(
      'Duplicate folder',
      () => {
        void run(dupPreviewBtn, 'Duplicate folder', async () => {
          clearError();
          const plan = computeFolderPlan('duplicate', dupSourceProjectSelect.value, dupSourceFolderSelect.value, dupSourceProjectSelect.value, dupDestinationInput.value);
          dupState.sourceProject = dupSourceProjectSelect.value;
          dupState.sourceFolder = dupSourceFolderSelect.value;
          dupState.destination = dupDestinationInput.value;
          dupState.preview = plan;
          if (!host.isConnected) return;
          paintFolderPreview(dupPreviewHost, plan, '');
          dupConfirmBtn.disabled = !(ctx.can('create') && plan.collisions.length === 0 && plan.pairs.length > 0);
          if (ctx.can('create') && plan.collisions.length > 0) dupConfirmBtn.title = 'Resolve collisions before duplicating.';
          else dupConfirmBtn.title = permissionTitle('create') ?? '';
          setStatusText('Duplicate preview ready: ' + plan.pairs.length + ' page(s) → ' + pageDisplayPath(projectDirectory(contentRoot, plan.targetProject) + '/' + plan.targetFolder, contentRoot) + '/.', 'idle');
          // Preview is shown above; when it is clean, continue straight into the confirmation dialog.
          if (ctx.can('create') && plan.collisions.length === 0 && plan.pairs.length > 0) await executeDuplicate(plan);
        });
      },
      { testid: 'folder-duplicate', title: permissionTitle('create') }
    );
    if (!ctx.can('create')) dupPreviewBtn.disabled = true;

    wrap.append(
      panel(
        'Duplicate folder within a project',
        [
          el(
            'div',
            { class: 'ad-studio-fields' },
            field('Source project', dupSourceProjectSelect),
            field('Source folder (relative to project)', dupSourceFolderSelect),
            el('div', { class: 'full' }, field('Destination folder (relative to the same project)', dupDestinationInput, 'Pages are copied with their subfolders; relative links in copies are rewritten by duplicatePages.'))
          ),
          el('div', { class: 'ad-studio-row' }, dupPreviewBtn, dupConfirmBtn),
          dupPreviewHost,
        ],
        { testid: 'folder-duplicate-form' }
      )
    );

    /* ---- copy folder to another project ---- */
    const copyPreviewHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'folder-copy-preview' });
    const copyInitialSourceProject = ctx.project?.slug ?? projectSlugs[0];
    const copyInitialSourceFolder = folderChoices(copyInitialSourceProject)[0] ?? '';
    const copyInitialTargetProject = projectSlugs.find((slug) => slug !== copyInitialSourceProject) ?? copyInitialSourceProject;
    const copyState = {
      sourceProject: copyInitialSourceProject,
      sourceFolder: copyInitialSourceFolder,
      targetProject: copyInitialTargetProject,
      targetFolder: copyInitialSourceFolder,
      preview: null as FolderOperationPreview | null,
    };
    const copySourceProjectSelect = selectInput(projectSlugs.map((slug) => [slug, projectLabel(slug)] as [string, string]), {
      value: copyState.sourceProject,
      testid: 'folder-copy-source-project',
      label: 'Source project',
    });
    const copySourceFolderSelect = selectInput([], { testid: 'folder-copy-source-folder', label: 'Source folder' });
    const copyTargetProjectSelect = selectInput(projectSlugs.map((slug) => [slug, projectLabel(slug)] as [string, string]), {
      value: copyState.targetProject,
      testid: 'folder-copy-target-project',
      label: 'Destination project',
    });
    const copyTargetFolderInput = textInput({ value: copyState.targetFolder, placeholder: 'e.g. imported-guides', testid: 'folder-copy-target-folder', label: 'Destination folder' });
    async function executeCopy(snapshotPreview: FolderOperationPreview): Promise<void> {
      assertPermission(ctx, 'create');
      if (snapshotPreview.collisions.length) throw new Error('Collisions detected: ' + snapshotPreview.collisions.join(' '));

      // Resolve the head BEFORE reading source texts and target SHAs; the commit is pinned to it.
      const head = await ctx.client.resolveHead();
      const sourceDir = projectDirectory(contentRoot, snapshotPreview.sourceProject) + '/' + snapshotPreview.sourceFolder;
      const entries = await listPagesUnder(ctx.client, sourceDir, 6);
      if (!entries.length) throw new Error('No pages were found on GitHub under ' + sourceDir + '/. Nothing was written.');
      const freshFiles = await readRemotePages(ctx.client, entries);
      const freshByPath = new Map(freshFiles.map((file) => [file.path, file]));
      const freshPages = await listContentPages(ctx.client, contentRoot, 6);
      const allPagePaths = freshPages.map((page) => page.path);
      const files: Array<{ source: string; target: string; text: string }> = [];
      const warnings: string[] = [];
      const seenTargets = new Set<string>();
      for (const entry of entries) {
        const file = freshByPath.get(entry.path);
        if (!file) throw new Error(entry.path + ' changed while it was being read. Nothing was written.');
        const relWithin = entry.path.slice(sourceDir.length + 1);
        const relCheck = normalizePageRelPath(snapshotPreview.targetFolder + '/' + relWithin);
        if (!relCheck.ok) throw new Error(relCheck.error);
        const targetPath = pagePathInProject(contentRoot, snapshotPreview.targetProject, relCheck.rel);
        const lower = targetPath.toLowerCase();
        if (seenTargets.has(lower)) throw new Error('Two copied pages map to the same target ' + targetPath + '. Nothing was written.');
        seenTargets.add(lower);
        const collision = findPageCollision(freshPages, targetPath, contentRoot);
        if (collision) throw new Error(collision + ' Nothing was written.');
        const existingSha = await ctx.client.remoteShaAt(targetPath, head);
        if (existingSha !== null) {
          throw new Error('A file already exists at ' + targetPath + ' on GitHub. Nothing was written.');
        }
        const rewrite = rewritePageForNewLocation(
          { path: entry.path, text: file.text },
          targetPath,
          allPagePaths,
          contentRoot,
          ctx.config.siteBase
        );
        for (const warning of rewrite.warnings) warnings.push(warning);
        files.push({ source: entry.path, target: targetPath, text: rewrite.text });
      }
      const sourceLabel = pageDisplayPath(sourceDir, contentRoot) + '/';
      const targetDir = projectDirectory(contentRoot, snapshotPreview.targetProject) + '/' + snapshotPreview.targetFolder;
      const destLabel = pageDisplayPath(targetDir, contentRoot) + '/';
      if (!host.isConnected) return;
      const confirmed = await ctx.confirm({
        title: 'Copy folder to another project?',
        message: 'Copy ' + files.length + ' page(s) from ' + sourceLabel + ' (' + snapshotPreview.sourceProject + ') to ' + destLabel + ' (' + snapshotPreview.targetProject + ')?',
        detail:
          'Files to create (one commit, expectedSha null for every path):\n' +
          files.slice(0, 30).map((file) => '• ' + pageDisplayPath(file.source, contentRoot) + ' → ' + pageDisplayPath(file.target, contentRoot)).join('\n') +
          (files.length > 30 ? '\n… and ' + (files.length - 30) + ' more' : '') +
          '\n\nLink handling: relative links and images are rewritten to keep pointing at existing targets (links to pages inside the copied folder still point at the source project’s pages). Pages are copied; images and other binary files are not copied.' +
          (warnings.length ? '\n\nWarnings (' + warnings.length + '):\n' + warnings.slice(0, 12).map((warning) => '• ' + warning).join('\n') + (warnings.length > 12 ? '\n…' : '') : '\n\nNo link rewrite warnings.') +
          '\n\nPinned branch head: ' + shortSha(head) + '. Fresh collision checks already passed for every target path.',
        confirmLabel: 'Copy ' + files.length + ' page(s)',
      });
      if (!confirmed) return;
      if (!host.isConnected) return;
      const expectedShas: Record<string, string | null> = {};
      for (const file of files) expectedShas[file.target] = null;
      const result = await commitPrepared(ctx.client, {
        message: 'docs: copy folder ' + sourceLabel + ' to ' + destLabel,
        files: files.map((file) => ({ path: file.target, content: file.text })),
        expectedShas,
        expectedHeadSha: head,
      });
      copyState.preview = null;
      lastFolderOp = {
        kind: 'copy',
        commitSha: result.commitSha,
        commitUrl: result.commitUrl,
        files: result.files,
        source: sourceLabel + ' (' + snapshotPreview.sourceProject + ')',
        destination: destLabel + ' (' + snapshotPreview.targetProject + ')',
        warnings,
      };
      await ctx.logActivity({
        type: 'document.created',
        summary: 'Copied folder ' + sourceLabel + ' to ' + destLabel + ' (' + files.length + ' page(s))',
        targetPath: targetDir,
        commitSha: result.commitSha,
        metadata: { pages: files.length, sourceProject: snapshotPreview.sourceProject, targetProject: snapshotPreview.targetProject, warnings: warnings.length },
      });
      ctx.toast('ok', 'Folder copied', 'Created ' + result.files.length + ' page(s) in ' + destLabel + '.', result.commitUrl);
      setStatusText('Copied folder ' + sourceLabel + ' to ' + destLabel + '.', 'ok', result.commitUrl);
      await refreshFromRepository();
    }

    const copyConfirmBtn = button(
      'Confirm copy',
      () => {
        void run(copyConfirmBtn, 'Copy folder to project', async () => {
          assertPermission(ctx, 'create');
          const snapshotPreview = copyState.preview;
          if (!snapshotPreview) throw new Error('Preview the copy first.');
          const destProbe = normaliseFolderInput(copyTargetFolderInput.value);
          if (
            snapshotPreview.sourceProject !== copySourceProjectSelect.value ||
            snapshotPreview.sourceFolder !== copySourceFolderSelect.value ||
            snapshotPreview.targetProject !== copyTargetProjectSelect.value ||
            !destProbe.ok || snapshotPreview.targetFolder !== destProbe.folder
          ) {
            throw new Error('The folder selection changed since the preview. Preview the copy again.');
          }
          await executeCopy(snapshotPreview);
        });
      },
      { variant: 'primary', testid: 'folder-copy-confirm', title: permissionTitle('create') }
    );
    copyConfirmBtn.disabled = true;
    if (!ctx.can('create')) copyConfirmBtn.title = permissionTitle('create') ?? '';

    const refreshCopyFolders = (): void => {
      const choices = folderChoices(copySourceProjectSelect.value);
      if (!choices.includes(copyState.sourceFolder)) copyState.sourceFolder = choices[0] ?? '';
      setOptions(copySourceFolderSelect, choices.length ? choices.map((folder) => [folder, folder] as [string, string]) : [['', 'No folders with pages']], copyState.sourceFolder);
      copySourceFolderSelect.disabled = !choices.length;
    };
    const invalidateCopy = (): void => {
      copyState.preview = null;
      copyConfirmBtn.disabled = true;
      if (ctx.can('create')) copyConfirmBtn.title = '';
      paintFolderPreview(copyPreviewHost, null, 'Choose the source and destination projects/folders, then preview the copy.');
    };
    copySourceProjectSelect.addEventListener('change', () => {
      copyState.sourceProject = copySourceProjectSelect.value;
      copyState.sourceFolder = '';
      refreshCopyFolders();
      copyState.targetFolder = copyState.sourceFolder;
      copyTargetFolderInput.value = copyState.targetFolder;
      invalidateCopy();
    });
    copySourceFolderSelect.addEventListener('change', () => {
      copyState.sourceFolder = copySourceFolderSelect.value;
      copyState.targetFolder = copyState.sourceFolder;
      copyTargetFolderInput.value = copyState.targetFolder;
      invalidateCopy();
    });
    copyTargetProjectSelect.addEventListener('change', () => {
      copyState.targetProject = copyTargetProjectSelect.value;
      invalidateCopy();
    });
    copyTargetFolderInput.addEventListener('input', () => {
      copyState.targetFolder = copyTargetFolderInput.value;
      invalidateCopy();
    });
    refreshCopyFolders();
    copyTargetFolderInput.value = copyState.targetFolder;
    paintFolderPreview(copyPreviewHost, null, 'Choose the source and destination projects/folders, then preview the copy.');

    const copyPreviewBtn = button(
      'Copy folder to project',
      () => {
        void run(copyPreviewBtn, 'Copy folder to project', async () => {
          clearError();
          const plan = computeFolderPlan('copy', copySourceProjectSelect.value, copySourceFolderSelect.value, copyTargetProjectSelect.value, copyTargetFolderInput.value);
          copyState.sourceProject = copySourceProjectSelect.value;
          copyState.sourceFolder = copySourceFolderSelect.value;
          copyState.targetProject = copyTargetProjectSelect.value;
          copyState.targetFolder = plan.targetFolder;
          copyTargetFolderInput.value = plan.targetFolder;
          copyState.preview = plan;
          if (!host.isConnected) return;
          paintFolderPreview(copyPreviewHost, plan, '');
          copyConfirmBtn.disabled = !(ctx.can('create') && plan.collisions.length === 0 && plan.pairs.length > 0);
          if (ctx.can('create') && plan.collisions.length > 0) copyConfirmBtn.title = 'Resolve collisions before copying.';
          else copyConfirmBtn.title = permissionTitle('create') ?? '';
          setStatusText('Copy preview ready: ' + plan.pairs.length + ' page(s) → ' + pageDisplayPath(projectDirectory(contentRoot, plan.targetProject) + '/' + plan.targetFolder, contentRoot) + '/.', 'idle');
          // Preview is shown above; when it is clean, read fresh state, re-check collisions and ask for confirmation.
          if (ctx.can('create') && plan.collisions.length === 0 && plan.pairs.length > 0) await executeCopy(plan);
        });
      },
      { testid: 'folder-copy', title: permissionTitle('create') }
    );
    if (!ctx.can('create')) copyPreviewBtn.disabled = true;

    wrap.append(
      panel(
        'Copy folder to another project',
        [
          el('p', {
            text:
              'Copies the selected folder’s pages into another project (or another folder of the same project) in one guarded commit. ' +
              'The branch head is resolved first, page texts are read fresh, every target path is validated, collisions are blocked, and ' +
              'relative links/images are rewritten with the shared link-rewrite helper. Images and binary files are not copied.',
          }),
          el(
            'div',
            { class: 'ad-studio-fields' },
            field('Source project', copySourceProjectSelect),
            field('Source folder (relative to project)', copySourceFolderSelect),
            field('Destination project', copyTargetProjectSelect),
            field('Destination folder (relative to project)', copyTargetFolderInput, 'Validated with the page path policy; e.g. guides or imported/guides.')
          ),
          el('div', { class: 'ad-studio-row' }, copyPreviewBtn, copyConfirmBtn),
          copyPreviewHost,
        ],
        { testid: 'folder-copy-form' }
      )
    );

    return wrap;
  }

  /* ------------------------------------------------------------ mount shell */
  const refreshButton = button(
    'Refresh',
    () => {
      void run(refreshButton, 'Refresh content', async () => {
        await refreshFromRepository();
        if (!host.isConnected) return;
        setStatusText('Reloaded content library from GitHub.', 'ok');
      });
    },
    { testid: 'content-refresh', title: 'Reload templates, snippets, blocks, folders and pages from GitHub' }
  );
  const header = moduleHeader(
    'Content tools',
    'Templates, snippets, reusable blocks, folder metadata and guarded folder copies. All writes commit to GitHub with pinned heads and expected SHAs.',
    [refreshButton]
  );
  host.replaceChildren(
    header,
    tabsBar,
    el('div', { class: 'ad-studio-stack', 'aria-live': 'polite' }, statusHost, errorHost),
    bodyHost
  );
  renderActiveTab();
}
