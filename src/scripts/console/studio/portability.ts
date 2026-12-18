/*
 * Studio module: Import, export & portability (Phase 14).
 *
 * Migration assistant (ZIP / folder / file uploads planned with the pure
 * planner and committed create-only through commitPrepared), exports and full
 * backups (deterministic stored ZIP archives downloaded in the browser) and
 * validated backups restored into a brand-new project folder: pages/assets are
 * create-only while CMS JSON and projects.json are merged without replacing
 * existing entries, all in one pinned, expected-SHA guarded commit.
 */
import type { StudioContext, StudioSnapshot } from './types.ts';
import {
  readTemplates,
  readSnippets,
  readBlocks,
  readFolders,
  readRedirects,
  readSettings,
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
  selectInput,
  checkbox,
  table,
  codeBlock,
  formatDate,
  formatBytes,
  downloadBlob,
  downloadText,
  shortSha,
  slugify,
} from './ui.ts';
import {
  mergeTemplates,
  customTemplatesOnly,
} from '../../../lib/cms/content.ts';
import { CMS_PATHS } from '../../../lib/cms/models.ts';
import type {
  BlocksData,
  CmsSnippet,
  CmsTemplate,
  FoldersData,
  RedirectRule,
  RedirectsData,
  ReusableBlock,
  SnippetsData,
  TemplatesData,
} from '../../../lib/cms/models.ts';
import {
  crc32,
  readZipAsync,
  ZipError,
  planImport,
  buildImportCommit,
  exportProjectArchive,
  exportDocumentsArchive,
  validateBackupArchive,
  restoreBackupPlan,
  mergeBackupRestore,
  buildRestoreCommit,
  type ZipReadLimits,
  type ImportInputFile,
  type ImportPlan,
  type ImportFormat,
  type ExportInput,
  type ExportResult,
  type BackupImage,
  type BackupValidation,
  type BackupManifest,
  type BackupCounts,
  type RestorePlan,
  type RestoreMergeResult,
  type RestoreExistingState,
  type RestoreCommitPlan,
} from '../../../lib/cms/portability.ts';
import { commitPrepared } from '../../../lib/cms/store.ts';
import { pageDisplayPath } from '../../../lib/editor/page.ts';
import {
  normalizePageRelPath,
  projectDirectory,
  projectSlugFromContentPath,
  validateProjectSlug,
} from '../../../lib/console/page-paths.ts';

type PortabilityTab = 'import' | 'export' | 'backups';
type ExportScope = 'backup' | 'project' | 'folder' | 'page' | 'selection';

const TAB_DEFS: Array<[PortabilityTab, string]> = [
  ['import', 'Import & migration'],
  ['export', 'Export'],
  ['backups', 'Backups & restore'],
];

const MAX_UPLOAD_FILES = 500;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_ARCHIVE_BYTES = 50 * 1024 * 1024;
const IMPORT_ZIP_LIMITS: ZipReadLimits = {
  maxEntries: MAX_UPLOAD_FILES,
  maxTotalBytes: MAX_UPLOAD_BYTES,
  maxEntryBytes: MAX_UPLOAD_BYTES,
  maxCompressionRatio: 100,
};

const FORMAT_LABELS: Record<ImportFormat, string> = {
  markdown: 'Markdown',
  mdx: 'MDX',
  docusaurus: 'Docusaurus',
  mkdocs: 'MkDocs',
  vuepress: 'VuePress',
  vitepress: 'VitePress',
  gitbook: 'GitBook',
  generic: 'Generic / unsupported',
};

interface Settled<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
}

async function settleRead<T>(label: string, promise: Promise<{ data: T }>): Promise<Settled<T>> {
  try {
    const value = await promise;
    return { ok: true, data: value.data, error: null };
  } catch (err) {
    return { ok: false, data: null, error: label + ': ' + (err instanceof Error && err.message ? err.message : String(err)) };
  }
}

interface PortabilityData {
  snapshot: StudioSnapshot;
  templates: CmsTemplate[] | null;
  snippets: CmsSnippet[] | null;
  blocks: ReusableBlock[] | null;
  folders: FoldersData['folders'] | null;
  redirects: RedirectRule[] | null;
  settings: unknown | null;
  hasSettings: boolean;
  readErrors: string[];
}

async function loadPortabilityData(ctx: StudioContext): Promise<PortabilityData> {
  const snapshot = await ctx.getSnapshot();
  const [templatesRead, snippetsRead, blocksRead, foldersRead, redirectsRead, settingsRead] = await Promise.all([
    settleRead<TemplatesData>('Templates', readTemplates(ctx)),
    settleRead<SnippetsData>('Snippets', readSnippets(ctx)),
    settleRead<BlocksData>('Blocks', readBlocks(ctx)),
    settleRead<FoldersData>('Folders', readFolders(ctx)),
    settleRead<RedirectsData>('Redirects', readRedirects(ctx)),
    settleRead<unknown>('Settings', readSettings(ctx) as unknown as Promise<{ data: unknown }>),
  ]);
  const readErrors = [templatesRead, snippetsRead, blocksRead, foldersRead, redirectsRead, settingsRead]
    .filter((entry) => !entry.ok && entry.error)
    .map((entry) => entry.error as string);
  return {
    snapshot,
    templates: templatesRead.ok && templatesRead.data ? customTemplatesOnly(mergeTemplates(templatesRead.data).templates) : null,
    snippets: snippetsRead.ok && snippetsRead.data ? snippetsRead.data.snippets : null,
    blocks: blocksRead.ok && blocksRead.data ? blocksRead.data.blocks : null,
    folders: foldersRead.ok && foldersRead.data ? foldersRead.data.folders : null,
    redirects: redirectsRead.ok && redirectsRead.data ? redirectsRead.data.redirects : null,
    settings: settingsRead.ok ? settingsRead.data : null,
    hasSettings: settingsRead.ok,
    readErrors,
  };
}

/* ------------------------------------------------------------------ helpers */

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function normaliseFolderInput(raw: string): { ok: true; folder: string } | { ok: false; error: string } {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) return { ok: false, error: 'Enter a folder path relative to the project.' };
  if (trimmed.includes('\\')) return { ok: false, error: 'Use forward slashes in folder paths.' };
  const probe = normalizePageRelPath(trimmed + '/placeholder.mdx');
  if (!probe.ok) return { ok: false, error: probe.error };
  return { ok: true, folder: probe.rel.slice(0, -'/placeholder.mdx'.length) };
}

function crcHex(bytes: Uint8Array): string {
  return '0x' + (crc32(bytes) >>> 0).toString(16).padStart(8, '0');
}

function setOptions(select: HTMLSelectElement, options: Array<[string, string]>, value?: string): void {
  select.replaceChildren(...options.map(([optionValue, label]) => el('option', { value: optionValue, text: label })));
  if (value !== undefined) select.value = value;
}

/** Strip a shared top-level folder (e.g. `repo-main/` from a GitHub ZIP or folder upload). */
function stripCommonRoot(files: ImportInputFile[]): ImportInputFile[] {
  if (!files.length) return files;
  const paths = files.map((file) => file.path.replace(/\\/g, '/').replace(/^\.\/+/, ''));
  if (paths.some((path) => !path.includes('/'))) return files.map((file, index) => ({ ...file, path: paths[index] }));
  const root = paths[0].split('/')[0];
  if (!root || !paths.every((path) => path.startsWith(root + '/'))) return files.map((file, index) => ({ ...file, path: paths[index] }));
  return files.map((file, index) => ({ ...file, path: paths[index].slice(root.length + 1) }));
}

/* ------------------------------------------------------------------- render */

export async function render(host: HTMLElement, ctx: StudioContext): Promise<void> {
  host.replaceChildren(loadingState('Loading import/export tools…', 'portability-loading', 'cards'));

  let loaded: PortabilityData;
  try {
    loaded = await loadPortabilityData(ctx);
  } catch (err) {
    host.replaceChildren(errorState(studioErrorMessage(err, 'Import & export'), () => void render(host, ctx), 'portability-error'));
    return;
  }

  /* ----------------------------------------------------------- local state */
  let activeTab: PortabilityTab = 'import';
  let busy = false;

  // Import state
  let importFiles: ImportInputFile[] = [];
  let importSourceLabel = '';
  let importPlan: ImportPlan | null = null;
  let importPlanError: string | null = null;
  let lastImportResult: {
    message: string;
    commitSha: string;
    commitUrl: string;
    pages: number;
    assets: number;
    totalFiles: number;
    files: string[];
    collisions: number;
    skipped: number;
    unsupported: number;
    warnings: string[];
    missingAssets: string[];
    brokenLinks: string[];
    firstPagePath: string | null;
  } | null = null;

  // Export state
  let exportScope: ExportScope = 'backup';
  let exportProject = ctx.project?.slug ?? ctx.projects[0]?.slug ?? '';
  let exportFolder = '';
  let exportPage = '';
  let exportPageQuery = '';
  const exportSelected = new Set<string>();
  const exportInclude = { templates: true, snippets: true, blocks: true, folders: true, redirects: true, settings: true };
  let exportProjectForBackup = exportProject;
  interface ExportOutcome {
    filename: string;
    scope: string;
    exportedAt: string;
    counts: BackupCounts;
    manifestFiles: number;
    archiveCrc: string;
    archiveBytes: number;
    warnings: string[];
  }
  let lastExport: ExportOutcome | null = null;
  let lastBackup: ExportOutcome | null = null;

  // Restore state
  let restoreBytes: Uint8Array | null = null;
  let restoreFileName = '';
  let restoreValidation: BackupValidation | null = null;
  let restoreTargetSlug = '';
  let restorePlan: RestorePlan | null = null;
  let restoreMerge: RestoreMergeResult | null = null;
  let restoreCommitPlan: RestoreCommitPlan | null = null;
  let restorePreviewHead: string | null = null;
  let restorePreviewSlug: string | null = null;
  let restorePlanError: string | null = null;
  let lastRestoreResult: {
    slug: string;
    projectName: string;
    commitSha: string;
    commitUrl: string;
    files: string[];
    pages: number;
    assets: number;
    warnings: string[];
    firstPagePath: string | null;
    cms: { templates: number; snippets: number; blocks: number; folders: number; redirects: number; settings: boolean };
    added: Array<{ kind: string; label: string }>;
    skipped: Array<{ kind: string; key: string; label: string; reason: string }>;
    createdFiles: number;
    updatedFiles: number;
    projectsFile: string;
  } | null = null;

  /* --------------------------------------------------------------- shell DOM */
  const statusHost = el('div', { class: 'ad-studio-muted', 'data-testid': 'portability-status', role: 'status', 'aria-live': 'polite' });
  const errorHost = el('div', { 'data-testid': 'portability-error', role: 'alert', 'aria-live': 'assertive' });
  const bodyHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'portability-body' });
  const tabsBar = el('div', { class: 'ad-studio-tabs', role: 'tablist', 'aria-label': 'Portability sections' });
  const tabButtons = {} as Record<PortabilityTab, HTMLButtonElement>;
  for (const [id, label] of TAB_DEFS) {
    const tabButton = el('button', {
      type: 'button',
      class: 'ad-studio-tab',
      role: 'tab',
      'aria-selected': 'false',
      'data-testid': 'portability-tab-' + id,
      text: label,
    });
    tabButton.addEventListener('click', () => {
      activeTab = id;
      if (host.isConnected) clearError();
      renderActiveTab();
    });
    tabButtons[id] = tabButton;
    tabsBar.append(tabButton);
  }

  function setStatusText(text: string, kind: 'idle' | 'ok' | 'warn' | 'err' = 'idle', href?: string): void {
    statusHost.textContent = text;
    if (host.isConnected) ctx.setStatus(kind, text, href);
  }

  function showError(message: string): void {
    errorHost.replaceChildren(notice(message, 'err', 'portability-error-message'));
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

  async function runTask(scope: string, fn: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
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
    }
  }

  function permissionTitle(permission: 'create' | 'edit'): string | undefined {
    return ctx.can(permission) ? undefined : permissionIssue(ctx, permission) ?? undefined;
  }

  function allProjectSlugs(): string[] {
    const set = new Set<string>();
    for (const project of ctx.projects) if (project && typeof project.slug === 'string' && project.slug) set.add(project.slug);
    if (ctx.project?.slug) set.add(ctx.project.slug);
    if (exportProject) set.add(exportProject);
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

  function pageFolders(slug: string): string[] {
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

  function existingRepoPaths(): string[] {
    const set = new Set<string>();
    for (const page of loaded.snapshot.pages) set.add(page.path);
    for (const path of loaded.snapshot.imagePaths) set.add(path);
    for (const image of loaded.snapshot.images) set.add(image.path);
    return [...set];
  }

  async function refreshFromRepository(): Promise<void> {
    await ctx.repositoryChanged();
    if (!host.isConnected) return;
    loaded = await loadPortabilityData(ctx);
    renderActiveTab();
  }

  function commitLink(commitSha: string, commitUrl: string): HTMLElement {
    return el('a', { class: 'ad-btn ghost small', href: commitUrl, target: '_blank', rel: 'noreferrer', text: 'View commit ' + shortSha(commitSha) });
  }

  ctx.registerCommands([
    {
      id: 'portability-import',
      title: 'Portability: Import / migrate documentation',
      category: 'Import & export',
      keywords: ['import', 'migrate', 'docusaurus', 'mkdocs', 'zip', 'portability'],
      run: () => {
        activeTab = 'import';
        if (host.isConnected) renderActiveTab();
      },
    },
    {
      id: 'portability-export',
      title: 'Portability: Export documents or backup',
      category: 'Import & export',
      keywords: ['export', 'download', 'zip', 'backup', 'portability'],
      run: () => {
        activeTab = 'export';
        if (host.isConnected) renderActiveTab();
      },
    },
    {
      id: 'portability-restore',
      title: 'Portability: Validate and restore backup',
      category: 'Import & export',
      keywords: ['restore', 'backup', 'validate', 'portability'],
      run: () => {
        activeTab = 'backups';
        if (host.isConnected) renderActiveTab();
      },
    },
    {
      id: 'portability-refresh',
      title: 'Portability: Refresh portability data',
      category: 'Import & export',
      keywords: ['refresh', 'reload', 'portability'],
      run: () => {
        void (async () => {
          try {
            await refreshFromRepository();
            if (host.isConnected) setStatusText('Reloaded snapshot and CMS data from GitHub.', 'ok');
          } catch (err) {
            if (host.isConnected) showError(studioErrorMessage(err, 'Refresh portability data'));
          }
        })();
      },
    },
  ]);

  function renderActiveTab(): void {
    for (const [id] of TAB_DEFS) {
      const tabButton = tabButtons[id];
      const selected = id === activeTab;
      tabButton.classList.toggle('is-active', selected);
      tabButton.setAttribute('aria-selected', selected ? 'true' : 'false');
    }
    let content: HTMLElement;
    if (activeTab === 'import') content = renderImportTab();
    else if (activeTab === 'export') content = renderExportTab();
    else content = renderBackupsTab();
    bodyHost.replaceChildren(content);
  }

  /* ================================================================== import */

  function renderImportTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    const roleIssue = permissionIssue(ctx, 'create');
    if (roleIssue) wrap.append(notice(roleIssue, 'warn', 'import-role-note'));

    wrap.append(
      panel(
        'Migration assistant',
        [
          el('p', {
            text:
              'Import Markdown/MDX documentation from a ZIP archive, a folder or individual files. The planner detects Docusaurus, MkDocs, VitePress, VuePress, GitBook and plain Markdown/MDX exports, ' +
              'converts pages to .mdx with Starlight-friendly frontmatter, rewrites relative internal links and images, and keeps unsupported or configuration files in the report.',
          }),
          el('p', {
            text:
              'Nothing is ever overwritten: target paths that already exist become collisions and are excluded from the commit. Only planned creates are committed, each with expected blob SHA null, pinned to the branch head resolved immediately before the final remote collision check.',
          }),
          el('p', {
            text:
              'Security limits: up to ' + MAX_UPLOAD_FILES + ' files and 20 MB total. ZIP archives are validated before extraction — path traversal, absolute paths, symlinks, encryption, duplicate or case-colliding paths, ' +
              'unreasonable compression ratios (ZIP bombs), CRC mismatches and ZIP64 are rejected by the archive reader and shown as errors. Nothing is extracted on rejection.',
          }),
          el('p', {
            text:
              'To migrate an existing GitHub repository, export it from GitHub as a ZIP (Code → Download ZIP) or upload its docs folder here. ' +
              'This console writes only to the connected repository and does not access other repositories with its token.',
          }),
        ],
        { testid: 'import-help' }
      )
    );

    if (lastImportResult) {
      const res = lastImportResult;
      const resultChildren: Array<Node | null> = [
        el('p', { text: res.message }),
        el(
          'div',
          { class: 'ad-studio-chip-row' },
          pill(res.totalFiles + ' file' + (res.totalFiles === 1 ? '' : 's') + ' imported', 'ok'),
          pill(res.pages + ' page' + (res.pages === 1 ? '' : 's'), 'ok'),
          pill(res.assets + ' asset' + (res.assets === 1 ? '' : 's'), 'ok'),
          pill(res.collisions + ' collision' + (res.collisions === 1 ? '' : 's') + ' skipped', res.collisions ? 'warn' : 'neutral'),
          pill(res.unsupported + ' unsupported', res.unsupported ? 'warn' : 'neutral'),
          pill(res.warnings.length + ' warning' + (res.warnings.length === 1 ? '' : 's'), res.warnings.length ? 'warn' : 'neutral')
        ),
        res.warnings.length
          ? el('ul', { class: 'ad-studio-list' }, ...res.warnings.slice(0, 12).map((warning) => el('li', { class: 'ad-studio-muted', text: warning })), res.warnings.length > 12 ? el('li', { class: 'ad-studio-muted', text: '… and ' + (res.warnings.length - 12) + ' more warning(s).' }) : null)
          : null,
        el('div', { class: 'ad-studio-stack' }, ...res.files.slice(0, 25).map((path) => el('span', { class: 'ad-studio-path', text: path }))),
        res.files.length > 25 ? el('span', { class: 'ad-studio-muted', text: '… and ' + (res.files.length - 25) + ' more imported file(s).' }) : null,
        el(
          'div',
          { class: 'ad-studio-row' },
          res.firstPagePath
            ? button('Open first imported page', () => void ctx.openPage(res.firstPagePath as string), { variant: 'primary', testid: 'import-open-first' })
            : null,
          commitLink(res.commitSha, res.commitUrl)
        ),
      ];
      wrap.append(panel('Import complete', resultChildren, { testid: 'import-result' }));
    }

    let importBusy = false;
    const importErrorHost = el('div', { 'data-testid': 'import-error', role: 'alert', 'aria-live': 'assertive' });
    const selectionHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'import-selection' });
    const planHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'import-plan' });

    /* ------------------------------------------------ plan option controls */
    const projectSlugs = allProjectSlugs();
    const initialProject = ctx.project?.slug ?? ctx.projects[0]?.slug ?? projectSlugs[0] ?? '';
    const projectSelectOptions: Array<[string, string]> = projectSlugs.map((slug) => [slug, projectLabel(slug)]);
    projectSelectOptions.push(['__custom__', 'New project slug…']);
    const hasExistingProjects = projectSlugs.length > 0;
    const targetProjectSelect = selectInput(projectSelectOptions, {
      value: hasExistingProjects ? initialProject : '__custom__',
      testid: 'import-target-project',
      label: 'Target project',
    });
    const customSlugInput = textInput({ placeholder: 'new-project-slug', testid: 'import-target-slug', label: 'New project slug' });
    const targetFolderInput = textInput({ placeholder: 'Optional folder inside the project (e.g. guides)', testid: 'import-target-folder', label: 'Target folder' });
    const customSlugWrap = el('div', { class: 'full' }, field('New project slug', customSlugInput, 'Lowercase letters, numbers and dashes. The project must also be added to projects.json to appear in navigation.'));
    const syncCustomSlugVisibility = (): void => {
      customSlugWrap.hidden = targetProjectSelect.value !== '__custom__';
    };
    syncCustomSlugVisibility();

    const currentTargetSlug = (): string =>
      targetProjectSelect.value === '__custom__' ? customSlugInput.value.trim().toLowerCase() : targetProjectSelect.value;

    /* ---------------------------------------------------------- file inputs */
    const zipInput = el('input', {
      type: 'file',
      class: 'ad-input',
      accept: '.zip,application/zip',
      'data-testid': 'import-zip-input',
      'aria-label': 'Import ZIP archive',
    });
    const folderInput = el('input', {
      type: 'file',
      class: 'ad-input',
      'data-testid': 'import-folder-input',
      'aria-label': 'Import documentation folder',
    });
    folderInput.multiple = true;
    (folderInput as HTMLInputElement & { webkitdirectory?: boolean }).webkitdirectory = true;
    folderInput.setAttribute('webkitdirectory', '');
    const filesInput = el('input', {
      type: 'file',
      class: 'ad-input',
      'data-testid': 'import-files-input',
      'aria-label': 'Import individual files',
    });
    filesInput.multiple = true;
    const allInputs = [zipInput, folderInput, filesInput];

    function paintSelection(): void {
      selectionHost.replaceChildren();
      if (!importFiles.length) {
        selectionHost.append(el('p', { class: 'ad-studio-muted', text: 'No files loaded yet. Choose a ZIP archive, a folder or individual files.' }));
        return;
      }
      const totalBytes = importFiles.reduce((sum, file) => sum + (typeof file.content === 'string' ? file.content.length : file.content.length), 0);
      selectionHost.append(
        notice(
          importFiles.length + ' file(s) loaded' + (importSourceLabel ? ' from ' + importSourceLabel : '') + ' (' + formatBytes(totalBytes) + ', limits: ' +
            MAX_UPLOAD_FILES + ' files / 20 MB). Review the plan below, then run the import.',
          'info',
          'import-selection-summary'
        )
      );
    }

    function updateRunButton(): void {
      const createFiles = importPlan ? importPlan.files.filter((file) => file.action === 'create' && (file.kind === 'page' || file.kind === 'asset') && file.content !== undefined) : [];
      const count = createFiles.length;
      runButton.textContent = 'Import ' + count + ' file' + (count === 1 ? '' : 's');
      if (!ctx.can('create')) {
        runButton.disabled = true;
        runButton.title = permissionTitle('create') ?? 'Your role cannot create files.';
      } else if (!importPlan) {
        runButton.disabled = true;
        runButton.title = 'Load files to plan an import.';
      } else if (count === 0) {
        runButton.disabled = true;
        runButton.title = 'No importable files: every planned file is a collision, skip or unsupported.';
      } else {
        runButton.disabled = false;
        runButton.title = 'Confirm and commit ' + count + ' new file(s) in one guarded commit.';
      }
    }

    function paintPlan(): void {
      planHost.replaceChildren();
      if (importPlanError) {
        planHost.append(notice('Import planning failed: ' + importPlanError, 'err', 'import-plan-error'));
        updateRunButton();
        return;
      }
      if (!importFiles.length || !importPlan) {
        planHost.append(notice('Select a ZIP archive, a folder or individual files to see the detected format and planned files.', 'info'));
        updateRunButton();
        return;
      }
      const plan = importPlan;
      const stat = (value: string, label: string, note: string, testid: string): HTMLElement =>
        el(
          'div',
          { class: 'ad-studio-stat', 'data-testid': testid },
          el('span', { class: 'ad-studio-stat-value', text: value }),
          el('span', { class: 'ad-studio-stat-label', text: label }),
          el('span', { class: 'ad-studio-stat-note', text: note })
        );
      const collisions = plan.summary.collisions;
      planHost.append(
        el(
          'div',
          { class: 'ad-studio-stats' },
          stat(FORMAT_LABELS[plan.format] ?? plan.format, 'Detected format', 'source format', 'import-summary-format'),
          stat(String(plan.summary.pages), 'Pages to create', 'planned creates', 'import-summary-pages'),
          stat(String(plan.summary.assets), 'Assets to create', 'images under images/', 'import-summary-assets'),
          stat(String(collisions), 'Collisions', 'skipped, never overwritten', 'import-summary-collisions'),
          stat(String(plan.summary.unsupported), 'Unsupported', 'not copied; kept in report', 'import-summary-unsupported'),
          stat(String(plan.warnings.length), 'Warnings', 'review before importing', 'import-summary-warnings')
        )
      );
      planHost.append(
        el('p', {
          class: 'ad-studio-muted',
          text:
            'Target: ' + ctx.config.contentRoot + '/' + plan.targetProjectSlug + (plan.targetFolder ? '/' + plan.targetFolder : '') +
            ' · Loaded files: ' + plan.summary.totalFiles + ' · Skipped/metadata: ' + plan.summary.skipped +
            ' · Missing assets: ' + plan.missingAssets.length + ' · Broken links: ' + plan.brokenLinks.length
        })
      );
      if (collisions > 0) {
        planHost.append(notice(collisions + ' target path(s) already exist and will be skipped — existing files are never overwritten.', 'warn'));
      }
      if (plan.warnings.length) {
        planHost.append(
          panel(
            'Warnings (' + plan.warnings.length + ')',
            [
              el(
                'div',
                { class: 'ad-studio-stack', 'data-testid': 'import-warnings' },
                ...plan.warnings.map((warning) =>
                  el('div', { class: 'ad-studio-list-item' },
                    el('div', { class: 'ad-studio-list-main' },
                      el('span', { class: 'ad-studio-list-meta', text: (warning.path || '(archive)') + ' · ' + warning.code }),
                      el('span', { class: 'ad-studio-muted', text: warning.message })
                    )
                  )
                )
              ),
            ],
            { subtitle: 'Warnings do not block the import; they are included in the confirmation and the result report.' }
          )
        );
      }
      if (plan.missingAssets.length) {
        planHost.append(
          panel('Missing assets (' + plan.missingAssets.length + ')', [
            el('ul', { class: 'ad-studio-list', 'data-testid': 'import-missing-assets' }, ...plan.missingAssets.slice(0, 30).map((entry) => el('li', { class: 'ad-studio-muted', text: entry })), plan.missingAssets.length > 30 ? el('li', { class: 'ad-studio-muted', text: '… and ' + (plan.missingAssets.length - 30) + ' more.' }) : null),
          ])
        );
      }
      if (plan.brokenLinks.length) {
        planHost.append(
          panel('Broken or unresolved internal links (' + plan.brokenLinks.length + ')', [
            el('ul', { class: 'ad-studio-list', 'data-testid': 'import-broken-links' }, ...plan.brokenLinks.slice(0, 30).map((entry) => el('li', { class: 'ad-studio-muted', text: entry })), plan.brokenLinks.length > 30 ? el('li', { class: 'ad-studio-muted', text: '… and ' + (plan.brokenLinks.length - 30) + ' more.' }) : null),
          ])
        );
      }
      if (plan.unsupported.length) {
        planHost.append(
          panel('Unsupported files not copied (' + plan.unsupported.length + ')', [
            el('ul', { class: 'ad-studio-list', 'data-testid': 'import-unsupported' }, ...plan.unsupported.slice(0, 40).map((entry) => el('li', { class: 'ad-studio-muted', text: entry.path + ' — ' + entry.reason })), plan.unsupported.length > 40 ? el('li', { class: 'ad-studio-muted', text: '… and ' + (plan.unsupported.length - 40) + ' more.' }) : null),
          ])
        );
      }
      const rows: HTMLElement[][] = plan.files.map((file) => {
        const actionTone = file.action === 'create' ? 'ok' : file.action === 'collision' ? 'err' : 'neutral';
        return [
          el('code', { class: 'ad-studio-path', text: file.sourcePath }),
          el('code', { class: 'ad-studio-path', text: file.targetPath || '—' }),
          el('span', { text: file.kind + (file.convertedFrom ? ' (' + FORMAT_LABELS[file.convertedFrom] + ')' : '') }),
          pill(file.action, actionTone),
          el('span', { class: 'ad-studio-muted', text: file.warnings.join(' ') || '—' }),
        ];
      });
      planHost.append(
        panel('Planned files (' + plan.files.length + ')', [
          table(['Source', 'Target', 'Kind', 'Action', 'Warnings'], rows, { testid: 'import-files-table', empty: 'No files were planned.' }),
        ], { subtitle: 'Create = will be committed (expectedSha null). Collision/skip = excluded from the commit and reported.' })
      );
      updateRunButton();
    }

    function recomputePlan(): void {
      importPlan = null;
      importPlanError = null;
      if (!importFiles.length) {
        paintPlan();
        if (host.isConnected) setStatusText('Import selection cleared.', 'idle');
        return;
      }
      const slug = currentTargetSlug();
      const folder = targetFolderInput.value.trim();
      try {
        importPlan = planImport(importFiles, {
          contentRoot: ctx.config.contentRoot,
          targetProjectSlug: slug,
          targetFolder: folder || undefined,
          existingPaths: existingRepoPaths(),
          projects: ctx.projects.map((project) => ({ slug: project.slug })),
          targetProjectExists: ctx.projects.some((project) => project.slug === slug),
        });
      } catch (err) {
        importPlanError = errorText(err);
      }
      paintPlan();
      if (host.isConnected) {
        if (importPlanError) setStatusText('Import planning failed: ' + importPlanError, 'err');
        else if (importPlan) {
          const creates = importPlan.files.filter((file) => file.action === 'create').length;
          setStatusText(
            'Detected ' + (FORMAT_LABELS[importPlan.format] ?? importPlan.format) + ': ' + creates + ' file(s) will be created, ' +
              importPlan.summary.collisions + ' collision(s) skipped, ' + importPlan.summary.unsupported + ' unsupported, ' + importPlan.summary.warnings + ' warning(s).',
            'idle'
          );
        }
      }
    }

    function applyLoadedFiles(files: ImportInputFile[], label: string): void {
      importFiles = files;
      importSourceLabel = label;
      if (!host.isConnected) return;
      paintSelection();
      recomputePlan();
    }

    async function loadFromInput(scope: string, fn: () => Promise<{ files: ImportInputFile[]; label: string }>): Promise<void> {
      if (importBusy) return;
      importBusy = true;
      for (const input of allInputs) input.disabled = true;
      importErrorHost.replaceChildren();
      if (host.isConnected) {
        clearError();
        setStatusText('Reading selected files…', 'idle');
      }
      try {
        const next = await fn();
        if (!host.isConnected) return;
        applyLoadedFiles(next.files, next.label);
      } catch (err) {
        const message = err instanceof ZipError ? 'ZIP archive rejected (' + err.code + '): ' + err.message : errorText(err);
        if (host.isConnected) {
          importErrorHost.replaceChildren(notice(message, 'err', 'import-error-message'));
          showError(message);
          ctx.toast('err', scope + ' failed', message);
        }
      } finally {
        importBusy = false;
        if (host.isConnected) for (const input of allInputs) input.disabled = false;
      }
    }

    async function readPickedFiles(list: File[]): Promise<ImportInputFile[]> {
      if (!list.length) throw new Error('No files were selected.');
      if (list.length > MAX_UPLOAD_FILES) {
        throw new Error('Too many files selected (' + list.length + '). The limit is ' + MAX_UPLOAD_FILES + ' files.');
      }
      let total = 0;
      for (const file of list) total += file.size;
      if (total > MAX_UPLOAD_BYTES) {
        throw new Error('Selection is too large (' + formatBytes(total) + '). The limit is 20 MB total.');
      }
      const out: ImportInputFile[] = [];
      for (const file of list) {
        const buffer = await file.arrayBuffer();
        const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        out.push({ path: relative.replace(/\\/g, '/'), content: new Uint8Array(buffer) });
      }
      return stripCommonRoot(out);
    }

    zipInput.addEventListener('change', () => {
      const picked = zipInput.files ? Array.from(zipInput.files) : [];
      zipInput.value = '';
      if (!picked.length) return;
      const file = picked[0];
      void loadFromInput('Read ZIP archive', async () => {
        if (file.size > MAX_ZIP_ARCHIVE_BYTES) {
          throw new Error('ZIP archive is too large (' + formatBytes(file.size) + '); the upload limit is ' + formatBytes(MAX_ZIP_ARCHIVE_BYTES) + '.');
        }
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(await file.arrayBuffer());
        } catch (err) {
          throw new Error('Could not read "' + file.name + '": ' + errorText(err));
        }
        const entries = await readZipAsync(bytes, { limits: IMPORT_ZIP_LIMITS });
        if (!entries.length) throw new Error('The ZIP archive contains no file entries.');
        const files = stripCommonRoot(entries.map((entry) => ({ path: entry.path, content: entry.data })));
        return { files, label: file.name + ' (ZIP archive, ' + files.length + ' entries)' };
      });
    });

    folderInput.addEventListener('change', () => {
      const picked = folderInput.files ? Array.from(folderInput.files) : [];
      folderInput.value = '';
      if (!picked.length) return;
      const firstPath = (picked[0] as File & { webkitRelativePath?: string }).webkitRelativePath || picked[0].name;
      const rootName = firstPath.split('/')[0] || 'folder';
      void loadFromInput('Read folder', async () => {
        const files = await readPickedFiles(picked);
        return { files, label: 'folder "' + rootName + '"' };
      });
    });

    filesInput.addEventListener('change', () => {
      const picked = filesInput.files ? Array.from(filesInput.files) : [];
      filesInput.value = '';
      if (!picked.length) return;
      void loadFromInput('Read files', async () => {
        const files = await readPickedFiles(picked);
        return { files, label: picked.length + ' selected file(s)' };
      });
    });

    targetProjectSelect.addEventListener('change', () => {
      syncCustomSlugVisibility();
      recomputePlan();
    });
    customSlugInput.addEventListener('input', () => recomputePlan());
    customSlugInput.addEventListener('change', () => recomputePlan());
    targetFolderInput.addEventListener('input', () => recomputePlan());
    targetFolderInput.addEventListener('change', () => recomputePlan());

    /* ------------------------------------------------------------ run button */
    const runButton = button(
      'Import files',
      () => {
        void run(runButton, 'Import files', async () => {
          assertPermission(ctx, 'create');
          const plan = importPlan;
          if (!plan) throw new Error('No import plan is available. Load files and resolve any planning errors first.');
          const commitPlan = buildImportCommit(plan);
          if (!commitPlan.files.length) throw new Error('There are no importable files to commit.');
          const createdPaths = commitPlan.files.map((file) => file.path);
          const pagesPlanned = plan.files.filter((file) => file.action === 'create' && file.kind === 'page' && file.content !== undefined).length;
          const assetsPlanned = plan.files.filter((file) => file.action === 'create' && file.kind === 'asset' && file.content !== undefined).length;
          const skipNotes: string[] = [];
          skipNotes.push('Pages to create: ' + pagesPlanned);
          skipNotes.push('Assets to create: ' + assetsPlanned);
          skipNotes.push('Collisions skipped (never overwritten): ' + plan.summary.collisions);
          skipNotes.push('Unsupported files not copied: ' + plan.unsupported.length);
          skipNotes.push('Skipped/metadata files: ' + plan.summary.skipped);
          skipNotes.push('Warnings: ' + plan.warnings.length);
          if (plan.warnings.length) {
            skipNotes.push(plan.warnings.slice(0, 8).map((warning) => '• ' + (warning.path || '(archive)') + ': ' + warning.message).join('\n') + (plan.warnings.length > 8 ? '\n… and ' + (plan.warnings.length - 8) + ' more warning(s)' : ''));
          }
          if (plan.missingAssets.length) skipNotes.push('Missing assets (' + plan.missingAssets.length + '): ' + plan.missingAssets.slice(0, 5).join('; ') + (plan.missingAssets.length > 5 ? ' …' : ''));
          if (plan.brokenLinks.length) skipNotes.push('Broken links (' + plan.brokenLinks.length + '): ' + plan.brokenLinks.slice(0, 5).join('; ') + (plan.brokenLinks.length > 5 ? ' …' : ''));
          skipNotes.push('Only the ' + commitPlan.files.length + ' created file(s) are committed, each with expectedSha null, pinned to the branch head resolved before the final remote collision check. Collisions, unsupported and skipped files are excluded and reported.');
          const confirmed = await ctx.confirm({
            title: 'Import ' + commitPlan.files.length + ' file(s)?',
            message: 'Create ' + pagesPlanned + ' page(s) and ' + assetsPlanned + ' asset(s) in ' + plan.targetProjectSlug + (plan.targetFolder ? '/' + plan.targetFolder : '') + '?',
            detail: skipNotes.join('\n'),
            confirmLabel: 'Import ' + commitPlan.files.length + ' file(s)',
          });
          if (!confirmed) return;
          if (!host.isConnected) return;

          // Resolve the head BEFORE the final remote collision re-checks; commitPrepared pins it.
          const head = await ctx.client.resolveHead();
          for (const path of createdPaths) {
            const existingSha = await ctx.client.remoteShaAt(path, head);
            if (existingSha !== null) {
              throw new Error('Import aborted: ' + path + ' already exists on GitHub at the pinned head (' + shortSha(head) + '). Nothing was written. Refresh and plan the import again.');
            }
          }
          const expectedShas: Record<string, string | null> = {};
          for (const path of createdPaths) expectedShas[path] = null;
          const result = await commitPrepared(ctx.client, {
            message: commitPlan.message,
            files: commitPlan.files.map((file) => ({ path: file.path, content: file.content, encoding: file.encoding })),
            expectedShas,
            expectedHeadSha: head,
          });
          const firstPagePath = commitPlan.files.find((file) => /\.mdx?$/i.test(file.path))?.path ?? null;
          lastImportResult = {
            message: 'Committed ' + commitPlan.files.length + ' file(s) into ' + plan.targetProjectSlug + (plan.targetFolder ? '/' + plan.targetFolder : '') + '. ' + plan.summary.collisions + ' collision(s), ' + plan.summary.unsupported + ' unsupported and ' + plan.summary.skipped + ' skipped file(s) were not part of the commit.',
            commitSha: result.commitSha,
            commitUrl: result.commitUrl,
            pages: pagesPlanned,
            assets: assetsPlanned,
            totalFiles: commitPlan.files.length,
            files: createdPaths,
            collisions: plan.summary.collisions,
            skipped: plan.summary.skipped,
            unsupported: plan.summary.unsupported,
            warnings: [...plan.warnings.map((warning) => (warning.path ? warning.path + ': ' : '') + warning.message), ...plan.missingAssets.map((entry) => 'Missing asset: ' + entry), ...plan.brokenLinks.map((entry) => 'Broken link: ' + entry)],
            missingAssets: plan.missingAssets.slice(),
            brokenLinks: plan.brokenLinks.slice(),
            firstPagePath,
          };
          await ctx.logActivity({
            type: 'import.completed',
            summary: 'Imported ' + commitPlan.files.length + ' file(s) into ' + plan.targetProjectSlug + ' (' + pagesPlanned + ' pages, ' + assetsPlanned + ' assets)',
            commitSha: result.commitSha,
            metadata: {
              project: plan.targetProjectSlug,
              folder: plan.targetFolder || null,
              pages: pagesPlanned,
              assets: assetsPlanned,
              files: commitPlan.files.length,
              collisions: plan.summary.collisions,
              skipped: plan.summary.skipped,
              unsupported: plan.summary.unsupported,
              warnings: plan.warnings.length,
            },
          });
          // Clear the loaded selection so the next import starts fresh; the result panel keeps the report.
          importFiles = [];
          importSourceLabel = '';
          importPlan = null;
          importPlanError = null;
          ctx.toast('ok', 'Import complete', 'Committed ' + commitPlan.files.length + ' file(s) into ' + plan.targetProjectSlug + '.', result.commitUrl);
          setStatusText('Imported ' + commitPlan.files.length + ' file(s) into ' + plan.targetProjectSlug + '.', 'ok', result.commitUrl);
          await refreshFromRepository();
        });
      },
      { variant: 'primary', testid: 'import-run', title: permissionTitle('create') }
    );
    runButton.disabled = true;
    if (!ctx.can('create')) runButton.title = permissionTitle('create') ?? '';

    wrap.append(
      panel(
        '1. Choose import source',
        [
          el(
            'div',
            { class: 'ad-studio-fields' },
            field('ZIP archive (.zip)', zipInput, 'Read with the guarded archive reader: stored and deflate entries, limits ' + MAX_UPLOAD_FILES + ' entries / 20 MB.'),
            field('Folder upload', folderInput, 'Upload a documentation folder (Markdown/MDX plus images/config). A shared top-level folder is stripped.'),
            field('Individual files', filesInput, 'Select pages, images and config files (multiple selection).')
          ),
          importErrorHost,
          selectionHost,
        ],
        { subtitle: 'Files are read locally in this browser; nothing is uploaded anywhere except the guarded GitHub commit you confirm.', testid: 'import-source-panel' }
      )
    );

    wrap.append(
      panel(
        '2. Target and plan',
        [
          el(
            'div',
            { class: 'ad-studio-fields' },
            field('Target project', targetProjectSelect, 'Existing projects come from projects.json. Choose “New project slug…” to import into a new project folder.'),
            customSlugWrap,
            el('div', { class: 'full' }, field('Target folder (optional)', targetFolderInput, 'Relative to the project folder, e.g. guides or guides/advanced. Reserved names such as images/ are rejected.')),
          ),
          planHost,
          el('div', { class: 'ad-studio-row' }, runButton),
        ],
        { subtitle: 'The plan is recomputed whenever the target project, folder or loaded files change. Only files marked “create” are committed.', testid: 'import-target-panel' }
      )
    );

    paintSelection();
    recomputePlan();
    return wrap;
  }

  /* ================================================================== export */

  async function gatherProjectImages(projectSlug: string): Promise<{ images: BackupImage[]; warnings: string[] }> {
    const dir = projectDirectory(ctx.config.contentRoot, projectSlug) + '/';
    const listed = loaded.snapshot.images.length ? loaded.snapshot.images.map((image) => image.path) : loaded.snapshot.imagePaths;
    const paths = [...new Set(listed.filter((path) => path.startsWith(dir)))].sort((a, b) => a.localeCompare(b));
    const images: BackupImage[] = [];
    const warnings: string[] = [];
    for (const path of paths) {
      const binary = await ctx.client.readBinary(path);
      if (!binary) {
        warnings.push('Asset ' + path + ' could not be read from GitHub (missing binary) and was omitted from the archive.');
        continue;
      }
      images.push({ path, base64: binary.base64 });
    }
    return { images, warnings };
  }

  async function createArchive(
    scope: ExportScope,
    projectSlugRaw: string,
    options: { folder?: string; pagePath?: string; selectedPaths?: string[]; include?: typeof exportInclude; allCms?: boolean } = {}
  ): Promise<{ result: ExportResult; warnings: string[] }> {
    const slugCheck = validateProjectSlug(projectSlugRaw);
    if (!slugCheck.ok) throw new Error(slugCheck.error);
    const projectSlug = slugCheck.rel;
    const dir = projectDirectory(ctx.config.contentRoot, projectSlug);
    const projectPages = loaded.snapshot.pages
      .filter((page) => page.path.startsWith(dir + '/'))
      .slice()
      .sort((a, b) => a.path.localeCompare(b.path));
    const texts = projectPages.map((page) => ({ path: page.path, text: page.text }));
    const warnings: string[] = [];

    if (scope === 'folder') {
      const folderCheck = normaliseFolderInput(String(options.folder ?? ''));
      if (!folderCheck.ok) throw new Error(folderCheck.error);
      const pages = texts.filter((page) => page.path.startsWith(dir + '/' + folderCheck.folder + '/'));
      if (!pages.length) {
        const folders = pageFolders(projectSlug);
        throw new Error(
          'No pages were found in folder "' + folderCheck.folder + '" of project ' + projectSlug + '.' +
            (folders.length ? ' Available folders: ' + folders.slice(0, 12).join(', ') + (folders.length > 12 ? ' …' : '') : '')
        );
      }
      const result = exportDocumentsArchive(pages, { folderPrefix: dir, filenameBase: 'folder-' + folderCheck.folder.replace(/\//g, '-') });
      return { result, warnings };
    }
    if (scope === 'page') {
      const pagePath = String(options.pagePath ?? '');
      if (!pagePath) throw new Error('Choose a page to export.');
      const page = texts.find((entry) => entry.path === pagePath);
      if (!page) throw new Error('The selected page is not part of project ' + projectSlug + '.');
      const base = pagePath.slice(pagePath.lastIndexOf('/') + 1).replace(/\.mdx?$/i, '');
      const result = exportDocumentsArchive([page], { folderPrefix: dir, filenameBase: slugify(base) || 'document' });
      return { result, warnings };
    }
    if (scope === 'selection') {
      const wanted = new Set(options.selectedPaths ?? []);
      const pages = texts.filter((page) => wanted.has(page.path));
      if (!pages.length) throw new Error('Select at least one page to export.');
      const result = exportDocumentsArchive(pages, { folderPrefix: dir, filenameBase: 'selected-pages' });
      return { result, warnings };
    }
    if (!texts.length) throw new Error('Project "' + projectSlug + '" has no pages to export.');

    const gathered = await gatherProjectImages(projectSlug);
    warnings.push(...gathered.warnings);
    const projectMeta =
      ctx.projects.find((project) => project.slug === projectSlug) ?? (ctx.project?.slug === projectSlug ? ctx.project : null);
    const input: ExportInput = {
      projectSlug,
      pages: texts,
      contentRoot: ctx.config.contentRoot,
      images: gathered.images,
      ...(projectMeta && typeof projectMeta.name === 'string' && projectMeta.name.trim()
        ? {
            project: {
              name: projectMeta.name,
              ...(projectMeta.description !== undefined ? { description: projectMeta.description } : {}),
              ...(projectMeta.accent !== undefined ? { accent: projectMeta.accent } : {}),
              ...(projectMeta.accentLight !== undefined ? { accentLight: projectMeta.accentLight } : {}),
              ...(projectMeta.order !== undefined && Number.isFinite(projectMeta.order) ? { order: projectMeta.order } : {}),
            },
          }
        : {}),
    };
    if (scope === 'backup') {
      const include = options.allCms
        ? { templates: true, snippets: true, blocks: true, folders: true, redirects: true, settings: true }
        : (options.include ?? exportInclude);
      if (include.templates) {
        if (loaded.templates !== null) input.templates = loaded.templates;
        else warnings.push('Templates could not be read from GitHub and were omitted from the backup.');
      }
      if (include.snippets) {
        if (loaded.snippets !== null) input.snippets = loaded.snippets;
        else warnings.push('Snippets could not be read from GitHub and were omitted from the backup.');
      }
      if (include.blocks) {
        if (loaded.blocks !== null) input.blocks = loaded.blocks as ReusableBlock[];
        else warnings.push('Reusable blocks could not be read from GitHub and were omitted from the backup.');
      }
      if (include.folders) {
        if (loaded.folders !== null) input.folders = loaded.folders;
        else warnings.push('Folder metadata could not be read from GitHub and was omitted from the backup.');
      }
      if (include.redirects) {
        if (loaded.redirects !== null) input.redirects = loaded.redirects;
        else warnings.push('Redirects could not be read from GitHub and were omitted from the backup.');
      }
      if (include.settings) {
        if (loaded.hasSettings) input.settings = loaded.settings;
        else warnings.push('CMS settings could not be read from GitHub and were omitted from the backup.');
      }
    }
    const result = exportProjectArchive(input);
    return { result, warnings };
  }

  function outcomeFrom(scope: string, result: ExportResult, warnings: string[]): ExportOutcome {
    return {
      filename: result.filename,
      scope,
      exportedAt: result.manifest.exportedAt,
      counts: result.manifest.counts,
      manifestFiles: result.manifest.files.length,
      archiveCrc: crcHex(result.bytes),
      archiveBytes: result.bytes.length,
      warnings: warnings.slice(),
    };
  }

  function exportResultPanel(outcome: ExportOutcome, testid: string): HTMLElement {
    const counts = outcome.counts;
    const rows: Array<[string, string]> = [
      ['File', outcome.filename],
      ['Scope', outcome.scope],
      ['Generated at', outcome.exportedAt + ' (' + formatDate(outcome.exportedAt) + ')'],
      ['Archive size', formatBytes(outcome.archiveBytes)],
      ['Manifest files', String(outcome.manifestFiles) + ' file(s) with per-file size and CRC-32 checksums'],
      ['Archive CRC-32', outcome.archiveCrc],
      ['Pages', String(counts.pages)],
      ['Assets', String(counts.assets)],
      ['Templates (custom)', String(counts.templates)],
      ['Snippets', String(counts.snippets)],
      ['Reusable blocks', String(counts.blocks)],
      ['Folder metadata', String(counts.folders)],
      ['Redirects', String(counts.redirects)],
    ];
    return panel(
      'Export ready',
      [
        el('dl', { class: 'ad-studio-kv' }, ...rows.flatMap(([key, value]) => [el('dt', { text: key }), el('dd', { text: value })])),
        outcome.warnings.length
          ? notice('Warnings: ' + outcome.warnings.join(' · '), 'warn')
          : null,
        outcome.scope === 'Full backup' || outcome.scope === 'full backup'
          ? el('p', { class: 'ad-studio-muted', text: 'Restore this archive from the Backups & restore tab. Backups contain documentation content and CMS configuration — store them securely.' })
          : null,
      ],
      { testid, subtitle: 'Downloaded in this browser via a real Blob download. Counts come from the archive manifest.' }
    );
  }

  function downloadArchive(result: ExportResult): void {
    const blob = new Blob([result.bytes as unknown as BlobPart], { type: 'application/zip' });
    downloadBlob(result.filename, blob);
  }

  function renderExportTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    const projectSlugs = allProjectSlugs();
    if (!projectSlugs.length) {
      wrap.append(emptyState('No projects to export', 'No documentation project was found in the snapshot or projects list.', [], 'export-empty'));
      return wrap;
    }
    if (!projectSlugs.includes(exportProject)) exportProject = ctx.project?.slug ?? projectSlugs[0];
    if (!projectSlugs.includes(exportProjectForBackup)) exportProjectForBackup = exportProject;

    if (loaded.readErrors.length) {
      wrap.append(notice('Some repository data could not be read: ' + loaded.readErrors.join(' · ') + '. Backups omit unreadable CMS files and list them as warnings.', 'warn', 'export-read-warnings'));
    }

    const resultHost = el('div', { 'data-testid': 'export-result-host' });
    const paintResult = (): void => {
      resultHost.replaceChildren();
      if (lastExport) resultHost.append(exportResultPanel(lastExport, 'export-result'));
      else resultHost.append(el('p', { class: 'ad-studio-muted', text: 'No export generated yet. Choose a scope and click “Download ZIP”.' }));
    };

    /* --------------------------------------------------------------- controls */
    const scopeSelect = selectInput(
      [
        ['backup', 'Full backup — project pages, images and CMS data'],
        ['project', 'Current project — pages and images (no CMS data)'],
        ['folder', 'Selected folder — pages only'],
        ['page', 'Single document — pages only'],
        ['selection', 'Selected pages — pages only'],
      ],
      { value: exportScope, testid: 'export-scope', label: 'Export scope' }
    );
    const projectSelect = selectInput(projectSlugs.map((slug) => [slug, projectLabel(slug)] as [string, string]), {
      value: exportProject,
      testid: 'export-project-select',
      label: 'Export project',
    });
    const folderInput = textInput({ value: exportFolder, placeholder: 'guides or guides/advanced', testid: 'export-folder-input', label: 'Folder to export' });
    const folderDatalistId = 'export-folder-options';
    const folderDatalist = el('datalist', { id: folderDatalistId });
    folderInput.setAttribute('list', folderDatalistId);
    const pageSelect = selectInput([], { value: exportPage, testid: 'export-page-select', label: 'Page to export' });
    const pageSearch = textInput({ value: exportPageQuery, placeholder: 'Filter pages…', testid: 'export-page-search', label: 'Filter pages for selection export' });
    const pageListHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'export-page-list' });
    const selectionCount = el('span', { class: 'ad-studio-muted', 'data-testid': 'export-selection-count' });

    const folderField = field('Folder (relative to project)', folderInput, 'Uses pages currently in the snapshot under <project>/<folder>/.');
    folderField.append(folderDatalist);
    const folderWrap = el('div', { class: 'full' }, folderField);
    const pageWrap = el('div', { class: 'full' }, field('Document', pageSelect, 'Single .mdx file download is also available without zipping.'));
    const selectionWrap = el('div', { class: 'ad-studio-stack' }, field('Search pages', pageSearch), pageListHost, selectionCount);

    const includeBoxes = {
      templates: checkbox('Custom templates', exportInclude.templates, 'export-include-templates'),
      snippets: checkbox('Snippets', exportInclude.snippets, 'export-include-snippets'),
      blocks: checkbox('Reusable blocks', exportInclude.blocks, 'export-include-blocks'),
      folders: checkbox('Folder metadata', exportInclude.folders, 'export-include-folders'),
      redirects: checkbox('Redirects', exportInclude.redirects, 'export-include-redirects'),
      settings: checkbox('CMS settings', exportInclude.settings, 'export-include-settings'),
    };
    for (const key of Object.keys(includeBoxes) as Array<keyof typeof exportInclude>) {
      includeBoxes[key].input.addEventListener('change', () => {
        exportInclude[key] = includeBoxes[key].input.checked;
      });
    }
    const cmsWrap = el(
      'div',
      { class: 'ad-studio-stack' },
      el('span', { class: 'ad-studio-muted', text: 'CMS data to include in the full backup (shared repository records):' }),
      el(
        'div',
        { class: 'ad-studio-check-grid' },
        includeBoxes.templates.label,
        includeBoxes.snippets.label,
        includeBoxes.blocks.label,
        includeBoxes.folders.label,
        includeBoxes.redirects.label,
        includeBoxes.settings.label
      )
    );

    function projectPagesFor(slug: string): Array<{ path: string; text: string; sha: string }> {
      const dir = projectDirectory(ctx.config.contentRoot, slug) + '/';
      return loaded.snapshot.pages.filter((page) => page.path.startsWith(dir)).slice().sort((a, b) => a.path.localeCompare(b.path));
    }

    function refreshProjectDependentControls(): void {
      const pages = projectPagesFor(projectSelect.value);
      const dir = projectDirectory(ctx.config.contentRoot, projectSelect.value) + '/';
      const options: Array<[string, string]> = pages.map((page) => [page.path, page.path.slice(dir.length)]);
      if (!options.length) options.push(['', 'No pages in this project']);
      const previous = pageSelect.value;
      setOptions(pageSelect, options, options.some(([value]) => value === previous) ? previous : options[0][0]);
      pageSelect.disabled = !pages.length;
      exportPage = pageSelect.value;
      const folders = pageFolders(projectSelect.value);
      folderDatalist.replaceChildren(...folders.map((folder) => el('option', { value: folder })));
      paintSelectionList();
      applyScopeVisibility();
    }

    function paintSelectionList(): void {
      const pages = projectPagesFor(projectSelect.value);
      const dir = projectDirectory(ctx.config.contentRoot, projectSelect.value) + '/';
      const query = pageSearch.value.trim().toLowerCase();
      const visible = pages.filter((page) => !query || page.path.slice(dir.length).toLowerCase().includes(query));
      pageListHost.replaceChildren();
      if (!pages.length) {
        pageListHost.append(el('p', { class: 'ad-studio-muted', text: 'No pages in this project.' }));
      } else if (!visible.length) {
        pageListHost.append(el('p', { class: 'ad-studio-muted', text: 'No pages match this filter.' }));
      } else {
        for (const page of visible.slice(0, 300)) {
          const rel = page.path.slice(dir.length);
          const box = checkbox(rel, exportSelected.has(page.path), 'export-page-checkbox');
          box.input.setAttribute('data-path', page.path);
          box.input.addEventListener('change', () => {
            if (box.input.checked) exportSelected.add(page.path);
            else exportSelected.delete(page.path);
            updateSelectionCount();
          });
          pageListHost.append(el('div', { class: 'ad-studio-widget-row' }, box.label));
        }
      }
      updateSelectionCount();
    }

    function updateSelectionCount(): void {
      const pages = projectPagesFor(projectSelect.value);
      const count = pages.filter((page) => exportSelected.has(page.path)).length;
      selectionCount.textContent = count + ' selected page(s) in ' + projectSelect.value + '.';
    }

    const singleDocBtn = button(
      'Download .mdx',
      () => {
        void run(singleDocBtn, 'Download document', async () => {
          if (exportScope !== 'page') throw new Error('Choose the “Single document” scope to download a raw .mdx file.');
          const pages = projectPagesFor(projectSelect.value);
          const page = pages.find((entry) => entry.path === pageSelect.value);
          if (!page) throw new Error('Choose a page to download.');
          const base = page.path.slice(page.path.lastIndexOf('/') + 1).replace(/\.mdx?$/i, '');
          const filename = base + '.mdx';
          downloadText(filename, page.text, 'text/markdown;charset=utf-8');
          await ctx.logActivity({
            type: 'export.generated',
            summary: 'Downloaded ' + pageDisplayPath(page.path, ctx.config.contentRoot) + ' as ' + filename,
            targetPath: page.path,
            metadata: { scope: 'single-document', filename },
          });
          ctx.toast('ok', 'Document downloaded', filename + ' was saved from the current snapshot.');
          setStatusText('Downloaded ' + filename + '.', 'ok');
        });
      },
      { testid: 'export-single-doc', title: 'Download the selected page as a raw .mdx file' }
    );

    function applyScopeVisibility(): void {
      folderWrap.hidden = exportScope !== 'folder';
      pageWrap.hidden = exportScope !== 'page';
      selectionWrap.hidden = exportScope !== 'selection';
      cmsWrap.hidden = exportScope !== 'backup';
      singleDocBtn.disabled = exportScope !== 'page' || !pageSelect.value;
      singleDocBtn.title = exportScope !== 'page' ? 'Available for the Single document scope.' : !pageSelect.value ? 'Choose a page first.' : 'Download the selected page as a raw .mdx file';
    }

    scopeSelect.addEventListener('change', () => {
      exportScope = scopeSelect.value as ExportScope;
      applyScopeVisibility();
    });
    projectSelect.addEventListener('change', () => {
      exportProject = projectSelect.value;
      exportPageQuery = '';
      pageSearch.value = '';
      refreshProjectDependentControls();
    });
    folderInput.addEventListener('input', () => {
      exportFolder = folderInput.value;
    });
    pageSelect.addEventListener('change', () => {
      exportPage = pageSelect.value;
      applyScopeVisibility();
    });
    pageSearch.addEventListener('input', () => {
      exportPageQuery = pageSearch.value;
      paintSelectionList();
    });

    const downloadBtn = button(
      'Download ZIP',
      () => {
        void run(downloadBtn, 'Generate export', async () => {
          clearError();
          setStatusText('Building export archive…', 'idle');
          const scope = exportScope;
          const archive = await createArchive(scope, exportProject, {
            folder: folderInput.value,
            pagePath: pageSelect.value,
            selectedPaths: [...exportSelected],
            include: { ...exportInclude },
          });
          if (!host.isConnected) return;
          downloadArchive(archive.result);
          const scopeLabel =
            scope === 'backup' ? 'Full backup' :
            scope === 'project' ? 'Current project' :
            scope === 'folder' ? 'Folder export' :
            scope === 'page' ? 'Single document' : 'Selected pages';
          lastExport = outcomeFrom(scopeLabel, archive.result, archive.warnings);
          if (scope === 'backup') lastBackup = lastExport;
          await ctx.logActivity({
            type: 'export.generated',
            summary: 'Exported ' + scopeLabel.toLowerCase() + ' archive ' + archive.result.filename + ' (' + archive.result.manifest.counts.pages + ' pages, ' + archive.result.manifest.counts.assets + ' assets)',
            metadata: {
              scope,
              project: exportProject,
              filename: archive.result.filename,
              pages: archive.result.manifest.counts.pages,
              assets: archive.result.manifest.counts.assets,
              warnings: archive.warnings.length,
              archiveCrc32: lastExport.archiveCrc,
            },
          });
          ctx.toast('ok', 'Export downloaded', archive.result.filename + ' (' + formatBytes(archive.result.bytes.length) + ').');
          setStatusText('Exported ' + archive.result.filename + '.', 'ok');
          // Paint the result panel last so its appearance marks the end of this busy action.
          paintResult();
        });
      },
      { variant: 'primary', testid: 'export-download' }
    );

    refreshProjectDependentControls();
    paintResult();

    wrap.append(
      panel(
        'Export documents and backups',
        [
          el(
            'div',
            { class: 'ad-studio-fields' },
            field('Export scope', scopeSelect),
            field('Project', projectSelect),
            folderWrap,
            pageWrap,
          ),
          selectionWrap,
          cmsWrap,
          el('div', { class: 'ad-studio-row' }, downloadBtn, singleDocBtn),
          el('p', {
            class: 'ad-studio-muted',
            text:
              'Exports are generated in this browser from the loaded snapshot plus real reads for images (client.readBinary). Archives are deterministic stored ZIPs with a manifest listing every file’s size and CRC-32; ' +
              'if an image binary cannot be read it is omitted with a visible warning, and read failures abort with an error instead of producing a partial archive.',
          }),
          resultHost,
        ],
        { subtitle: 'Pages-only scopes use exportDocumentsArchive; project and full backups use exportProjectArchive with assets and optional CMS data.', testid: 'export-panel' }
      )
    );
    return wrap;
  }

  /* ================================================================= backups */

  function allProjectSlugsWith(extra: string): string[] {
    const set = new Set(allProjectSlugs());
    if (extra) set.add(extra);
    return [...set];
  }

  function suggestRestoreSlug(original: string): string {
    const base = slugify(String(original || 'restored').toLowerCase()) || 'restored';
    const taken = new Set<string>(allProjectSlugs());
    const make = (suffix: string): string => {
      const room = Math.max(1, 41 - suffix.length);
      return base.slice(0, room).replace(/-+$/g, '') + suffix;
    };
    const candidates = ['-restored', '-restored-2', '-restored-3', '-restored-4', '-restored-5'];
    for (const suffix of candidates) {
      const candidate = make(suffix);
      if (!taken.has(candidate) && validateProjectSlug(candidate).ok) return candidate;
    }
    return make('-' + Date.now().toString(36).slice(-4));
  }

  function existingFileFrom(file: { text: string; sha: string } | null): { text: string | null; sha: string | null } {
    return file ? { text: file.text, sha: file.sha } : { text: null, sha: null };
  }

  async function readRestoreExistingState(head: string): Promise<RestoreExistingState> {
    const [templates, snippets, blocks, folders, redirects, settings, projects] = await Promise.all([
      ctx.client.readTextAt(CMS_PATHS.templates, head),
      ctx.client.readTextAt(CMS_PATHS.snippets, head),
      ctx.client.readTextAt(CMS_PATHS.blocks, head),
      ctx.client.readTextAt(CMS_PATHS.folders, head),
      ctx.client.readTextAt(CMS_PATHS.redirects, head),
      ctx.client.readTextAt(CMS_PATHS.settings, head),
      ctx.client.readTextAt(ctx.config.projectsFile, head),
    ]);
    return {
      templates: existingFileFrom(templates),
      snippets: existingFileFrom(snippets),
      blocks: existingFileFrom(blocks),
      folders: existingFileFrom(folders),
      redirects: existingFileFrom(redirects),
      settings: existingFileFrom(settings),
      projects: existingFileFrom(projects),
      projectsFile: ctx.config.projectsFile,
    };
  }

  /** Check every planned page/asset target path at the pinned head. */
  async function freshTargetCollisions(plan: RestorePlan, head: string): Promise<string[]> {
    const collisions: string[] = [];
    await Promise.all(
      plan.files.map(async (file) => {
        const existingSha = await ctx.client.remoteShaAt(file.targetPath, head);
        if (existingSha !== null) collisions.push(file.targetPath);
      })
    );
    return collisions.sort((a, b) => a.localeCompare(b));
  }

  function renderBackupsTab(): HTMLElement {
    const wrap = el('div', { class: 'ad-studio-stack' });
    const projectSlugs = allProjectSlugs();
    if (!projectSlugs.includes(exportProjectForBackup)) exportProjectForBackup = ctx.project?.slug ?? projectSlugs[0] ?? '';
    const roleIssue = permissionIssue(ctx, 'create');
    if (roleIssue) wrap.append(notice(roleIssue, 'warn', 'backup-role-note'));
    if (loaded.readErrors.length) {
      wrap.append(notice('Some CMS files could not be read: ' + loaded.readErrors.join(' · ') + '. Backups omit unreadable files and list them as warnings.', 'warn'));
    }

    wrap.append(
      notice(
        'Backups contain documentation pages, images, CMS configuration (custom templates, snippets, reusable blocks, folder metadata, redirects and settings) and optional project metadata, with a manifest of sizes and CRC-32 checksums. ' +
          'Store backup archives securely. Restoring creates new paths inside a brand-new project folder, merges CMS records by id/path/source without replacing existing entries (collisions are skipped and reported), preserves existing settings, ' +
          'and registers the restored project in projects.json in the same commit. Existing pages, assets and unrelated CMS records are never overwritten.',
        'warn',
        'backup-restore-note'
      )
    );

    /* ------------------------------------------------------- full backup */
    const backupProjectSelect = selectInput(projectSlugs.map((slug) => [slug, projectLabel(slug)] as [string, string]), {
      value: exportProjectForBackup,
      testid: 'backup-project-select',
      label: 'Project to back up',
    });
    const backupResultHost = el('div', { 'data-testid': 'backup-result-host' });
    const paintBackupResult = (): void => {
      backupResultHost.replaceChildren();
      if (lastBackup) backupResultHost.append(exportResultPanel(lastBackup, 'backup-result'));
      else backupResultHost.append(el('p', { class: 'ad-studio-muted', text: 'No backup archive generated yet.' }));
    };
    backupProjectSelect.addEventListener('change', () => {
      exportProjectForBackup = backupProjectSelect.value;
    });
    const backupButton = button(
      'Download full backup (.zip)',
      () => {
        void run(backupButton, 'Create full backup', async () => {
          clearError();
          setStatusText('Building full backup archive…', 'idle');
          const archive = await createArchive('backup', backupProjectSelect.value, { allCms: true });
          if (!host.isConnected) return;
          downloadArchive(archive.result);
          lastBackup = outcomeFrom('Full backup', archive.result, archive.warnings);
          lastExport = lastBackup;
          await ctx.logActivity({
            type: 'export.generated',
            summary: 'Exported full backup ' + archive.result.filename + ' (' + archive.result.manifest.counts.pages + ' pages, ' + archive.result.manifest.counts.assets + ' assets)',
            metadata: {
              scope: 'backup',
              project: backupProjectSelect.value,
              filename: archive.result.filename,
              pages: archive.result.manifest.counts.pages,
              assets: archive.result.manifest.counts.assets,
              templates: archive.result.manifest.counts.templates,
              snippets: archive.result.manifest.counts.snippets,
              blocks: archive.result.manifest.counts.blocks,
              warnings: archive.warnings.length,
              archiveCrc32: lastBackup.archiveCrc,
            },
          });
          ctx.toast('ok', 'Backup downloaded', archive.result.filename + ' (' + formatBytes(archive.result.bytes.length) + ').');
          setStatusText('Exported full backup ' + archive.result.filename + '.', 'ok');
          // Paint the result panel last so its appearance marks the end of this busy action.
          paintBackupResult();
        });
      },
      { variant: 'primary', testid: 'backup-export' }
    );
    paintBackupResult();
    wrap.append(
      panel(
        'Create a full backup',
        [
          el('div', { class: 'ad-studio-fields' }, field('Project', backupProjectSelect, 'Exports the project’s pages and images plus all CMS library files (custom templates, snippets, blocks, folders, redirects, settings) and project registration metadata when available.')),
          el('div', { class: 'ad-studio-row' }, backupButton),
          el('p', { class: 'ad-studio-muted', text: 'Archives are written with stored (uncompressed) ZIP entries and a manifest.json of sizes and CRC-32 checksums so they validate and restore in this browser.' }),
          backupResultHost,
        ],
        { testid: 'backup-create-panel' }
      )
    );

    /* ------------------------------------------------------------- restore */
    if (lastRestoreResult) {
      const res = lastRestoreResult;
      wrap.append(
        panel(
          'Backup restored',
          [
            el('p', { text: 'Restored ' + res.files.length + ' file(s) (' + res.pages + ' page(s), ' + res.assets + ' asset(s)) into the new project folder "' + res.slug + '".' }),
            el(
              'div',
              { class: 'ad-studio-chip-row' },
              pill(res.pages + ' page(s)', 'ok'),
              pill(res.assets + ' asset(s)', 'ok'),
              pill(res.createdFiles + ' file(s) created', 'ok'),
              pill(res.updatedFiles + ' file(s) updated', res.updatedFiles ? 'warn' : 'neutral'),
              pill(res.added.length + ' CMS/registration item(s) added', 'ok'),
              pill(res.skipped.length + ' skipped', res.skipped.length ? 'warn' : 'neutral')
            ),
            el('p', { class: 'ad-studio-path', text: projectDirectory(ctx.config.contentRoot, res.slug) + '/' }),
            el('p', {
              class: 'ad-studio-muted',
              text:
                'One atomic commit wrote all files (expected blobs were verified at the pinned head before committing): ' + res.files.length + ' file(s), ' +
                res.createdFiles + ' created and ' + res.updatedFiles + ' updated. Archive CMS data: custom templates ' + res.cms.templates +
                ', snippets ' + res.cms.snippets + ', blocks ' + res.cms.blocks + ', folder metadata ' + res.cms.folders +
                ', redirects ' + res.cms.redirects + ', settings ' + (res.cms.settings ? 'present' : 'absent') + '.',
            }),
            el('p', {
              text:
                'Project "' + res.projectName + '" (' + res.slug + ') was registered in ' + res.projectsFile + ' in the same commit. Existing CMS entries and unrelated projects were preserved.',
            }),
            res.added.length
              ? el(
                  'ul',
                  { class: 'ad-studio-list', 'data-testid': 'restore-result-added' },
                  ...res.added.slice(0, 30).map((item) => el('li', { class: 'ad-studio-muted', text: 'Added ' + item.kind + ': ' + item.label }))
                )
              : null,
            res.skipped.length
              ? el(
                  'div',
                  { class: 'ad-studio-stack', 'data-testid': 'restore-result-skipped' },
                  el('span', { class: 'ad-studio-muted', text: 'Skipped/not restorable items (' + res.skipped.length + '), preserved existing data:' }),
                  el(
                    'ul',
                    { class: 'ad-studio-list' },
                    ...res.skipped.slice(0, 40).map((item) => el('li', { class: 'ad-studio-muted', text: item.kind + ' "' + item.key + '": ' + item.reason }))
                  )
                )
              : null,
            res.warnings.length ? notice('Restore notes: ' + res.warnings.slice(0, 10).join(' · '), 'warn') : null,
            el(
              'div',
              { class: 'ad-studio-row' },
              res.firstPagePath
                ? button('Open restored page', () => void ctx.openPage(res.firstPagePath as string), { variant: 'primary', testid: 'restore-open-first' })
                : null,
              commitLink(res.commitSha, res.commitUrl)
            ),
          ],
          { testid: 'restore-result' }
        )
      );
    }

    const restoreErrorHost = el('div', { 'data-testid': 'backup-restore-error', role: 'alert', 'aria-live': 'assertive' });
    const restoreInput = el('input', {
      type: 'file',
      class: 'ad-input',
      accept: '.zip,application/zip',
      'data-testid': 'backup-restore-input',
      'aria-label': 'Choose a backup archive to validate and restore',
    });
    restoreInput.addEventListener('change', () => {
      const picked = restoreInput.files ? Array.from(restoreInput.files) : [];
      restoreInput.value = '';
      if (!picked.length) return;
      const file = picked[0];
      void runTask('Read backup archive', async () => {
        restoreErrorHost.replaceChildren();
        if (file.size > MAX_ZIP_ARCHIVE_BYTES) {
          throw new Error('Backup archive is too large (' + formatBytes(file.size) + '); the limit is ' + formatBytes(MAX_ZIP_ARCHIVE_BYTES) + '.');
        }
        setStatusText('Validating backup archive ' + file.name + '…', 'idle');
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(await file.arrayBuffer());
        } catch (err) {
          throw new Error('Could not read "' + file.name + '": ' + errorText(err));
        }
        let validation: BackupValidation;
        try {
          validation = validateBackupArchive(bytes);
        } catch (err) {
          validation = { valid: false, errors: [errorText(err)], warnings: [], manifest: null, entries: [], summary: null };
        }
        if (!host.isConnected) return;
        restoreBytes = bytes;
        restoreFileName = file.name;
        restoreValidation = validation;
        restorePlan = null;
        restoreMerge = null;
        restoreCommitPlan = null;
        restorePreviewHead = null;
        restorePreviewSlug = null;
        restorePlanError = null;
        if (validation.valid && validation.manifest) {
          restoreTargetSlug = suggestRestoreSlug(validation.manifest.projectSlug);
          setStatusText('Backup ' + file.name + ' is valid. Choose a new project slug and preview the restore.', 'ok');
        } else {
          restoreTargetSlug = '';
          setStatusText('Backup ' + file.name + ' failed validation (' + validation.errors.length + ' error(s)). Nothing can be restored from it.', 'err');
        }
        renderActiveTab();
      });
    });

    const restoreChildren: HTMLElement[] = [
      el('p', {
        text:
          'Validate a backup archive before restoring. Restore targets must be a NEW project slug (not in projects.json). Preview resolves the branch head first, reads existing CMS files and projects.json at that pinned head, ' +
          'and computes every page/asset create plus the safe CMS merge and project registration. Existing target paths, invalid existing JSON and slug conflicts refuse the restore; CMS id/path/source collisions are skipped and reported without overwriting existing entries.',
      }),
      field('Backup archive (.zip)', restoreInput, 'Archives exported by this console use stored ZIP entries and validate in the browser. Deflate-compressed archives need a platform inflater and are rejected honestly when unavailable. Maximum archive size: ' + formatBytes(MAX_ZIP_ARCHIVE_BYTES) + '.'),
      restoreErrorHost,
    ];

    if (restoreValidation && restoreFileName) {
      const validation = restoreValidation;
      restoreChildren.push(
        el('p', { class: 'ad-studio-muted', text: 'Selected archive: ' + restoreFileName })
      );
      if (!validation.valid || !validation.manifest) {
        restoreChildren.push(
          panel(
            'Backup validation failed — restore refused',
            [
              notice('This archive is not a valid backup and cannot be restored. No files were written.', 'err'),
              el('ul', { class: 'ad-studio-list', 'data-testid': 'backup-validation-errors' }, ...validation.errors.map((error) => el('li', { class: 'ad-studio-muted', text: error }))),
              validation.warnings.length ? el('ul', { class: 'ad-studio-list' }, ...validation.warnings.map((warning) => el('li', { class: 'ad-studio-muted', text: warning }))) : null,
            ],
            { testid: 'backup-validation' }
          )
        );
      } else {
        const manifest = validation.manifest;
        const counts = manifest.counts;
        restoreChildren.push(
          panel(
            'Backup archive is valid',
            [
              el(
                'div',
                { class: 'ad-studio-chip-row' },
                pill('Valid backup', 'ok'),
                pill('format ' + manifest.format, 'neutral'),
                pill('version ' + manifest.version, 'neutral')
              ),
              el(
                'dl',
                { class: 'ad-studio-kv' },
                el('dt', { text: 'Original project' }), el('dd', { text: manifest.projectSlug }),
                el('dt', { text: 'Project metadata' }),
                el('dd', {
                  text: manifest.project
                    ? manifest.project.name + (manifest.project.description ? ' — ' + manifest.project.description : '') + (manifest.project.order !== undefined ? ' (order ' + manifest.project.order + ')' : '')
                    : 'Not in this archive; restore derives defaults from the original slug.',
                }),
                el('dt', { text: 'Exported at' }), el('dd', { text: manifest.exportedAt + ' (' + formatDate(manifest.exportedAt) + ')' }),
                el('dt', { text: 'Archive contentRoot' }), el('dd', { text: manifest.contentRoot || '—' }),
                el('dt', { text: 'Pages' }), el('dd', { text: String(counts.pages) }),
                el('dt', { text: 'Assets' }), el('dd', { text: String(counts.assets) }),
                el('dt', { text: 'Custom templates' }), el('dd', { text: String(counts.templates) }),
                el('dt', { text: 'Snippets' }), el('dd', { text: String(counts.snippets) }),
                el('dt', { text: 'Reusable blocks' }), el('dd', { text: String(counts.blocks) }),
                el('dt', { text: 'Folder metadata' }), el('dd', { text: String(counts.folders) }),
                el('dt', { text: 'Redirects' }), el('dd', { text: String(counts.redirects) }),
                el('dt', { text: 'Entries checked' }), el('dd', { text: manifest.files.length + ' manifest file(s), checksums and sizes verified' })
              ),
              validation.warnings.length
                ? el('ul', { class: 'ad-studio-list' }, ...validation.warnings.map((warning) => el('li', { class: 'ad-studio-muted', text: warning })))
                : null,
            ],
            { testid: 'backup-validation' }
          )
        );

        /* ---------------------------------------------- restore plan form */
        const slugInput = textInput({
          value: restoreTargetSlug,
          placeholder: 'new-project-slug',
          testid: 'backup-restore-project',
          label: 'New project slug',
        });
        const restorePlanHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'backup-restore-plan' });
        const restoreRunBtn = button(
          'Restore into new project',
          () => {
            void run(restoreRunBtn, 'Restore backup', async () => {
              assertPermission(ctx, 'create');
              const bytes = restoreBytes;
              if (!bytes) throw new Error('Choose a validated backup archive first.');
              const slugRaw = slugInput.value.trim().toLowerCase();
              const slugCheck = validateProjectSlug(slugRaw);
              if (!slugCheck.ok) throw new Error(slugCheck.error);
              const slug = slugCheck.rel;
              if (allProjectSlugsWith('').includes(slug)) {
                throw new Error('Project "' + slug + '" already exists. Choose a new project slug so the restore cannot touch an existing project.');
              }
              const previewHead = restorePreviewHead;
              const previewSlug = restorePreviewSlug;
              const plan = restorePlan;
              const merge = restoreMerge;
              const commitPlan = restoreCommitPlan;
              if (!plan || !merge || !commitPlan || !previewHead || !previewSlug) {
                throw new Error('Preview the restore first so the merge plan and pinned branch head are known.');
              }
              if (previewSlug !== slug || plan.projectSlug !== slug) {
                throw new Error('The project slug changed since the preview. Run Preview restore again.');
              }
              if (!plan.valid) throw new Error('Restore plan is invalid: ' + (plan.errors[0] ?? 'unknown error'));
              if (!merge.valid) throw new Error('Restore merge is invalid: ' + (merge.errors[0] ?? 'unknown error'));
              if (plan.summary.collisions > 0) {
                throw new Error('Restore refused: ' + plan.summary.collisions + ' target path(s) already exist under ' + projectDirectory(ctx.config.contentRoot, slug) + '/. Nothing was written — choose a different new project slug.');
              }
              if (!commitPlan.files.length) throw new Error('There is nothing to restore: the archive produced no files to write.');

              // Re-resolve the head immediately before committing: a stale preview must not commit.
              const head = await ctx.client.resolveHead();
              if (head !== previewHead) {
                throw new Error(
                  'Restore aborted: the branch head changed since the preview (' + shortSha(previewHead) + ' → ' + shortSha(head) + '). Nothing was written. Run Preview restore again.'
                );
              }
              for (const [path, expectedSha] of Object.entries(commitPlan.expectedShas)) {
                const actualSha = await ctx.client.remoteShaAt(path, head);
                if (actualSha !== expectedSha) {
                  throw new Error(
                    'Restore aborted: ' + path + ' changed on GitHub at the pinned head (' + shortSha(head) + '). Nothing was written. Run Preview restore again.'
                  );
                }
              }
              if (!host.isConnected) return;
              const addedSummary = merge.added.map((item) => item.kind + ': ' + item.label);
              const skippedSummary = merge.skipped.map((item) => item.kind + ' "' + item.key + '": ' + (item.reason ?? 'skipped'));
              const detailLines = [
                'One atomic commit pinned to branch head ' + shortSha(head) + ' writes ' + commitPlan.files.length + ' file(s): pages/assets are create-only (expectedSha null), existing CMS/projects files update with their verified blob SHA. Nothing existing is overwritten or deleted.',
                '',
                'Pages: ' + plan.summary.pages + ' · Assets: ' + plan.summary.assets + ' · File collisions: 0',
                'JSON files created: ' + merge.counts.jsonCreate + ' · JSON files updated: ' + merge.counts.jsonUpdate,
                'CMS/registration added (' + merge.added.length + '): ' + (addedSummary.length ? addedSummary.slice(0, 12).join(', ') + (addedSummary.length > 12 ? ' …' : '') : 'none'),
                'Skipped/collisions (' + merge.skipped.length + '): ' + (skippedSummary.length ? skippedSummary.slice(0, 8).join(' · ') + (skippedSummary.length > 8 ? ' · …' : '') : 'none'),
                merge.registration
                  ? 'Register project "' + merge.registration.name + '" (' + merge.registration.slug + ') in ' + ctx.config.projectsFile + '.'
                  : 'No project registration change.',
              ];
              if (merge.warnings.length) {
                detailLines.push('Warnings (' + merge.warnings.length + '): ' + merge.warnings.slice(0, 8).join(' · '));
              }
              const confirmed = await ctx.confirm({
                title: 'Restore backup into new project?',
                message:
                  'Restore ' + plan.summary.pages + ' page(s), ' + plan.summary.assets + ' asset(s) and ' + merge.added.length +
                  ' CMS/registration item(s) into ' + projectDirectory(ctx.config.contentRoot, slug) + '/?',
                detail: detailLines.join('\n'),
                confirmLabel: 'Restore ' + commitPlan.files.length + ' file(s)',
              });
              if (!confirmed) return;
              if (!host.isConnected) return;

              const result = await commitPrepared(ctx.client, {
                message: commitPlan.message,
                files: commitPlan.files.map((file) => ({ path: file.path, content: file.content, encoding: file.encoding })),
                expectedShas: commitPlan.expectedShas,
                expectedHeadSha: head,
              });
              const firstPagePath = commitPlan.files.find((file) => /\.mdx?$/i.test(file.path))?.path ?? null;
              const projectName = merge.registration?.name ?? slug;
              lastRestoreResult = {
                slug,
                projectName,
                commitSha: result.commitSha,
                commitUrl: result.commitUrl,
                files: result.files.length ? result.files : commitPlan.files.map((file) => file.path),
                pages: plan.summary.pages,
                assets: plan.summary.assets,
                warnings: commitPlan.warnings.slice(),
                firstPagePath,
                cms: {
                  templates: plan.cms.templates.length,
                  snippets: plan.cms.snippets.length,
                  blocks: plan.cms.blocks.length,
                  folders: plan.cms.folders.length,
                  redirects: plan.cms.redirects.length,
                  settings: plan.cms.present.settings,
                },
                added: merge.added.map((item) => ({ kind: item.kind, label: item.label })),
                skipped: merge.skipped.map((item) => ({ kind: item.kind, key: item.key, label: item.label, reason: item.reason ?? 'Skipped.' })),
                createdFiles: commitPlan.files.filter((file) => commitPlan.expectedShas[file.path] === null).length,
                updatedFiles: commitPlan.files.filter((file) => commitPlan.expectedShas[file.path] !== null).length,
                projectsFile: ctx.config.projectsFile,
              };
              await ctx.logActivity({
                type: 'restore.completed',
                summary: 'Restored backup into new project "' + slug + '" (' + plan.summary.pages + ' pages, ' + plan.summary.assets + ' assets, ' + merge.added.length + ' CMS/project additions)',
                targetPath: projectDirectory(ctx.config.contentRoot, slug),
                commitSha: result.commitSha,
                metadata: {
                  project: slug,
                  pages: plan.summary.pages,
                  assets: plan.summary.assets,
                  files: commitPlan.files.length,
                  jsonFilesCreated: merge.counts.jsonCreate,
                  jsonFilesUpdated: merge.counts.jsonUpdate,
                  cmsAdded: merge.added.length,
                  cmsSkipped: merge.skipped.length,
                  cmsCollisions: merge.counts.collisions,
                  templatesInArchive: plan.cms.templates.length,
                  snippetsInArchive: plan.cms.snippets.length,
                  blocksInArchive: plan.cms.blocks.length,
                  projectRegistered: Boolean(merge.registration),
                },
              });
              // Clear the restore draft; the result panel keeps the report.
              restoreBytes = null;
              restoreFileName = '';
              restoreValidation = null;
              restoreTargetSlug = '';
              restorePlan = null;
              restoreMerge = null;
              restoreCommitPlan = null;
              restorePreviewHead = null;
              restorePreviewSlug = null;
              restorePlanError = null;
              ctx.toast('ok', 'Backup restored', 'Restored ' + commitPlan.files.length + ' file(s) into new project "' + slug + '" and registered it in ' + ctx.config.projectsFile + '.', result.commitUrl);
              setStatusText('Restored backup into new project "' + slug + '" (' + commitPlan.files.length + ' file(s) committed).', 'ok', result.commitUrl);
              await refreshFromRepository();
            });
          },
          { variant: 'primary', testid: 'backup-restore-run', title: permissionTitle('create') }
        );
        restoreRunBtn.disabled = true;
        if (!ctx.can('create')) restoreRunBtn.title = permissionTitle('create') ?? '';

        const paintRestorePlan = (): void => {
          restorePlanHost.replaceChildren();
          if (restorePlanError) {
            restorePlanHost.append(notice(restorePlanError, 'err', 'restore-plan-error'));
          }
          if (!restorePlan) {
            restorePlanHost.append(el('p', { class: 'ad-studio-muted', text: 'Enter a new project slug and click “Preview restore” to read existing CMS data at the branch head and compute the full merge plan.' }));
          } else {
            const plan = restorePlan;
            const merge = restoreMerge;
            const taken = allProjectSlugsWith('').includes(plan.projectSlug);
            const mergeInvalid = Boolean(merge && !merge.valid);
            const refused = !plan.valid || plan.summary.collisions > 0 || taken || mergeInvalid;
            const previewStale = restorePreviewSlug !== null && restorePreviewSlug !== slugInput.value.trim().toLowerCase();
            if (plan.errors.length || (merge && merge.errors.length)) {
              const errorList = [...plan.errors, ...(merge?.errors ?? [])];
              restorePlanHost.append(el('ul', { class: 'ad-studio-list', 'data-testid': 'restore-plan-errors' }, ...errorList.map((error) => el('li', { class: 'ad-studio-muted', text: error }))));
            }
            if (taken) {
              restorePlanHost.append(notice('Project "' + plan.projectSlug + '" already exists in projects.json. Choose a new project slug — restores never write into an existing project.', 'err'));
            }
            if (plan.summary.collisions > 0) {
              restorePlanHost.append(notice('Collisions: ' + plan.summary.collisions + ' target path(s) already exist at the pinned head. The restore is refused and will not overwrite them.', 'err'));
            }
            if (mergeInvalid) {
              restorePlanHost.append(notice('Existing CMS or projects JSON is invalid, or the project slug is already registered. Fix the conflict or choose a new slug; nothing can be committed.', 'err'));
            }
            if (previewStale) {
              restorePlanHost.append(notice('The slug changed since the preview. Run “Preview restore” again to recompute the plan.', 'warn'));
            }
            const stat = (value: string, label: string, testid: string): HTMLElement =>
              el('div', { class: 'ad-studio-stat', 'data-testid': testid }, el('span', { class: 'ad-studio-stat-value', text: value }), el('span', { class: 'ad-studio-stat-label', text: label }));
            restorePlanHost.append(
              el(
                'div',
                { class: 'ad-studio-stats' },
                stat(String(plan.summary.pages), 'Pages to create', 'restore-stat-pages'),
                stat(String(plan.summary.assets), 'Assets to create', 'restore-stat-assets'),
                stat(String(merge ? merge.added.length : 0), 'CMS/project items to add', 'restore-stat-added'),
                stat(String(merge ? merge.skipped.length : 0), 'Skipped/collisions', 'restore-stat-skipped'),
                stat(String(plan.summary.collisions), 'File collisions', 'restore-stat-collisions')
              )
            );
            restorePlanHost.append(
              el('p', {
                class: 'ad-studio-muted',
                text:
                  'Target project folder: ' + projectDirectory(plan.contentRoot, plan.projectSlug) + '/. ' +
                  (restorePreviewHead ? 'Existing state was read at pinned head ' + shortSha(restorePreviewHead) + '. ' : '') +
                  (merge && merge.registration
                    ? 'Project registration: add "' + merge.registration.name + '" (' + merge.registration.slug + ') to ' + ctx.config.projectsFile + (merge.registration.fromManifest ? ' from backup metadata.' : ' using defaults derived from the original slug "' + plan.originalProjectSlug + '".')
                    : 'No project registration will be written.')
              })
            );
            if (merge) {
              const jsonRows = merge.jsonFiles.map((file) => [
                el('code', { class: 'ad-studio-path', text: file.path }),
                pill(file.action, file.action === 'create' ? 'ok' : 'warn'),
                el('span', { class: 'ad-studio-muted', text: file.action === 'update' ? 'expectedSha ' + shortSha(file.expectedSha ?? '') : 'expectedSha null' }),
              ]);
              restorePlanHost.append(
                panel(
                  'Files to create/update (' + merge.counts.jsonCreate + ' create, ' + merge.counts.jsonUpdate + ' update)',
                  [table(['File', 'Action', 'Expected blob SHA'], jsonRows, { testid: 'restore-json-files', empty: 'No CMS or projects.json changes to write.' })],
                  { subtitle: 'Updated files are written atomically with their pinned head expected SHAs; existing entries are preserved.' }
                )
              );
              const added = merge.added;
              const skipped = merge.skipped;
              restorePlanHost.append(
                el(
                  'div',
                  { class: 'ad-studio-stack', 'data-testid': 'restore-merge-summary' },
                  el('p', { class: 'ad-studio-muted', text: 'CMS/registration added (' + added.length + '): ' + (added.length ? added.map((item) => item.kind + ':' + item.key).join(', ') : 'none') }),
                  skipped.length
                    ? el(
                        'div',
                        { class: 'ad-studio-stack', 'data-testid': 'restore-merge-skipped' },
                        el('span', { class: 'ad-studio-muted', text: 'Items not restorable / skipped collisions (' + skipped.length + '), existing entries kept:' }),
                        el('ul', { class: 'ad-studio-list' }, ...skipped.slice(0, 40).map((item) => el('li', { class: 'ad-studio-muted', text: item.kind + ' "' + item.key + '": ' + (item.reason ?? 'skipped') })))
                      )
                    : null
                )
              );
            }
            restorePlanHost.append(
              table(
                ['Archive path', 'Target path', 'Kind', 'Action'],
                plan.files.map((file) => [
                  el('code', { class: 'ad-studio-path', text: file.archivePath }),
                  el('code', { class: 'ad-studio-path', text: file.targetPath }),
                  el('span', { text: file.kind }),
                  pill(file.action, file.action === 'create' ? 'ok' : 'err'),
                ]),
                { testid: 'restore-files-table', empty: 'No pages or assets in this backup.' }
              )
            );
            const warnings = merge ? merge.warnings : plan.warnings;
            if (warnings.length) {
              restorePlanHost.append(el('ul', { class: 'ad-studio-list', 'data-testid': 'restore-plan-warnings' }, ...warnings.map((warning) => el('li', { class: 'ad-studio-muted', text: warning }))));
            }
            if (refused) restorePlanHost.append(notice('Restore refused: resolve the errors/collisions or choose a new, empty project slug. Nothing has been written.', 'err'));
          }
          const slugNow = slugInput.value.trim().toLowerCase();
          const slugOk = validateProjectSlug(slugNow).ok;
          const plan = restorePlan;
          const merge = restoreMerge;
          const commitPlan = restoreCommitPlan;
          const taken = plan ? allProjectSlugsWith('').includes(plan.projectSlug) : false;
          const previewMatches = restorePreviewSlug !== null && restorePreviewSlug === slugNow;
          const ready = Boolean(
            plan && merge && commitPlan && plan.valid && merge.valid && plan.projectSlug === slugNow && previewMatches && plan.summary.collisions === 0 && !taken && slugOk && commitPlan.files.length > 0
          );
          restoreRunBtn.disabled = !(ready && ctx.can('create'));
          if (!ctx.can('create')) restoreRunBtn.title = permissionTitle('create') ?? '';
          else if (!plan || !merge) restoreRunBtn.title = 'Preview the restore first.';
          else if (!plan.valid || !merge.valid) restoreRunBtn.title = 'Resolve the restore errors first.';
          else if (plan.summary.collisions > 0 || taken) restoreRunBtn.title = 'Resolve the restore errors or collisions first.';
          else if (!previewMatches) restoreRunBtn.title = 'The slug changed since the preview. Preview again.';
          else if (!commitPlan || commitPlan.files.length === 0) restoreRunBtn.title = 'There is nothing to restore.';
          else restoreRunBtn.title = 'Restore into new project "' + slugNow + '" and merge CMS data in one guarded atomic commit.';
        };

        const previewRestoreBtn = button(
          'Preview restore',
          () => {
            void run(previewRestoreBtn, 'Preview restore', async () => {
              clearError();
              restorePlanError = null;
              restorePlan = null;
              restoreMerge = null;
              restoreCommitPlan = null;
              restorePreviewHead = null;
              restorePreviewSlug = null;
              const bytes = restoreBytes;
              if (!bytes) throw new Error('Choose a validated backup archive first.');
              const slugRaw = slugInput.value.trim().toLowerCase();
              const slugCheck = validateProjectSlug(slugRaw);
              if (!slugCheck.ok) {
                restorePlanError = slugCheck.error;
                paintRestorePlan();
                return;
              }
              const slug = slugCheck.rel;
              restoreTargetSlug = slug;
              if (allProjectSlugsWith('').includes(slug)) {
                restorePlanError = 'Project "' + slug + '" already exists in projects.json. Choose a new project slug so the restore cannot touch an existing project.';
                paintRestorePlan();
                return;
              }
              setStatusText('Resolving branch head and existing CMS data…', 'idle');
              const head = await ctx.client.resolveHead();
              const existingState = await readRestoreExistingState(head);
              const initialPlan = restoreBackupPlan(bytes, {
                targetProjectSlug: slug,
                contentRoot: ctx.config.contentRoot,
              });
              if (!initialPlan.valid) {
                restorePlan = initialPlan;
                restorePreviewHead = head;
                restorePreviewSlug = slug;
                if (!host.isConnected) return;
                paintRestorePlan();
                setStatusText('Restore preview failed: ' + (initialPlan.errors[0] ?? 'invalid backup'), 'err');
                return;
              }
              const freshCollisions = await freshTargetCollisions(initialPlan, head);
              const plan = restoreBackupPlan(bytes, {
                targetProjectSlug: slug,
                contentRoot: ctx.config.contentRoot,
                existingPaths: freshCollisions,
              });
              const merge = mergeBackupRestore(plan, existingState);
              const commitPlan = plan.valid && merge.valid
                ? buildRestoreCommit(plan, { message: 'chore(cms): restore backup into ' + slug, merge })
                : null;
              restorePlan = plan;
              restoreMerge = merge;
              restoreCommitPlan = commitPlan;
              restorePreviewHead = head;
              restorePreviewSlug = slug;
              if (!host.isConnected) return;
              paintRestorePlan();
              if (!plan.valid) setStatusText('Restore preview failed: ' + (plan.errors[0] ?? 'invalid backup'), 'err');
              else if (!merge.valid) setStatusText('Restore refused: ' + (merge.errors[0] ?? 'existing CMS/projects data is invalid'), 'err');
              else if (plan.summary.collisions > 0) setStatusText('Restore refused: ' + plan.summary.collisions + ' target collision(s). Choose a different new project slug.', 'err');
              else setStatusText(
                'Restore preview ready at head ' + shortSha(head) + ': ' + plan.summary.pages + ' page(s), ' + plan.summary.assets + ' asset(s), ' + merge.added.length +
                  ' CMS/registration addition(s), ' + merge.skipped.length + ' skipped → ' + projectDirectory(ctx.config.contentRoot, slug) + '/.',
                'idle'
              );
            });
          },
          { testid: 'backup-restore-preview' }
        );

        slugInput.addEventListener('input', () => {
          restoreTargetSlug = slugInput.value;
          paintRestorePlan();
        });

        restoreRunBtn.disabled = true;
        paintRestorePlan();

        restoreChildren.push(
          panel(
            'Restore into a new project',
            [
              field('New project slug', slugInput, 'Must not exist in projects.json. Target folder: ' + ctx.config.contentRoot + '/<slug>/. Restore creates new pages/assets, merges CMS records without replacing existing entries, preserves existing settings, and registers the project in projects.json in one atomic commit.'),
              el('div', { class: 'ad-studio-row' }, previewRestoreBtn, restoreRunBtn),
              restorePlanHost,
            ],
            { testid: 'backup-restore-form' }
          )
        );
      }
    }

    wrap.append(
      panel('Validate and restore a backup', restoreChildren, {
        subtitle: 'Select a backup archive to verify its manifest, sizes, CRC-32 checksums and CMS data before previewing a guarded restore that also merges CMS data and registers the project.',
        testid: 'backup-restore-panel',
      })
    );
    return wrap;
  }

  /* ------------------------------------------------------------- mount shell */
  const refreshButton = button(
    'Refresh',
    () => {
      void run(refreshButton, 'Refresh portability data', async () => {
        await refreshFromRepository();
        if (!host.isConnected) return;
        setStatusText('Reloaded snapshot and CMS data from GitHub.', 'ok');
      });
    },
    { testid: 'portability-refresh', title: 'Reload snapshot and CMS data from GitHub' }
  );
  const header = moduleHeader(
    'Import, export & portability',
    'Migration assistant, real ZIP exports, full backup manifests and guarded restore that merges CMS data and registers the new project.',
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
