/*
 * Studio module: Health & graph (Phase 9 documentation intelligence).
 *
 * Everything shown here is computed from the real repository snapshot with
 * the pure engine in `src/lib/cms/intelligence.ts`: health checks, duplicate
 * content, consistency findings, the document graph and advisory dependency
 * impact. Nothing is fabricated and nothing is written: `fix` metadata is
 * guidance only, and no repository file is edited from this module.
 */
import type { StudioContext } from './types.ts';
import {
  analyzeDependencies,
  buildDocumentGraph,
  checkConsistency,
  filterGraph,
  getBacklinks,
  getOrphanNodes,
  getOutgoing,
  getRelatedDocuments,
  graphStats,
  runHealthChecks,
  severityRank,
  type Backlink,
  type ConsistencyFinding,
  type DependencyAffected,
  type DependencyExtra,
  type DependencyOperation,
  type DocumentGraph,
  type DuplicateGroup,
  type GraphEdgeKind,
  type GraphFilter,
  type GraphNode,
  type GraphOptions,
  type HealthCheckOptions,
  type HealthIssue,
  type HealthSeverity,
  type RelatedDocument,
} from '../../../lib/cms/intelligence.ts';
import { projectSlugFromContentPath } from '../../../lib/console/page-paths.ts';
import { studioErrorMessage } from './data.ts';
import {
  button,
  checkbox,
  codeBlock,
  el,
  emptyState,
  errorState,
  field,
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

type HealthTab = 'health' | 'graph' | 'consistency';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TAB_DEFS: Array<[HealthTab, string]> = [
  ['health', 'Health dashboard'],
  ['graph', 'Graph explorer'],
  ['consistency', 'Consistency & dependencies'],
];

const OPERATION_LABELS: Record<DependencyOperation, string> = {
  move: 'Move',
  delete: 'Delete',
  rename: 'Rename',
  'replace-asset': 'Replace asset',
  'edit-shared-content': 'Edit shared content',
  navigation: 'Navigation change',
};

const CONSISTENCY_LABELS: Record<string, string> = {
  'duplicate-paragraphs': 'Duplicate paragraphs',
  terminology: 'Terminology',
  'api-naming': 'Product naming',
  'version-reference': 'Version references',
};

function operationLabel(operation: DependencyOperation): string {
  return OPERATION_LABELS[operation] ?? operation;
}

function consistencyLabel(code: string): string {
  return CONSISTENCY_LABELS[code] ?? code;
}

function severityTone(severity: HealthSeverity): Tone {
  return severity === 'error' ? 'err' : severity === 'warning' ? 'warn' : 'info';
}

function edgeKindTone(kind: GraphEdgeKind): Tone {
  if (kind === 'broken') return 'err';
  if (kind === 'image') return 'info';
  return 'neutral';
}

function statCard(value: string, label: string, note: string, testid: string): HTMLElement {
  return el(
    'div',
    { class: 'ad-studio-stat', 'data-testid': testid },
    el('span', { class: 'ad-studio-stat-value', text: value }),
    el('span', { class: 'ad-studio-stat-label', text: label }),
    el('span', { class: 'ad-studio-stat-note', text: note })
  );
}

function hashString(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function truncateLabel(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (!clean) return '(untitled)';
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
}

function excerptFor(pageText: string, line: number | undefined): string | null {
  if (!line || line < 1) return null;
  const lines = pageText.replace(/\r\n/g, '\n').split('\n');
  const raw = lines[line - 1];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.length > 180 ? trimmed.slice(0, 177) + '…' : trimmed;
}

/** Create an SVG element through DOM APIs only (never innerHTML). */
function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number | null | undefined> = {}
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) continue;
    node.setAttribute(key, String(value));
  }
  return node;
}

export async function render(host: HTMLElement, ctx: StudioContext): Promise<void> {
  host.replaceChildren(loadingState('Loading repository snapshot for health analysis…', 'health-loading', 'overview'));

  let snapshot;
  try {
    snapshot = await ctx.getSnapshot(false);
  } catch (err) {
    if (!host.isConnected) return;
    host.replaceChildren(
      errorState(studioErrorMessage(err, 'Health & graph'), () => void render(host, ctx), 'health-error')
    );
    return;
  }
  if (!host.isConnected) return;

  // Paint the analysing state before the synchronous, possibly heavy pure computations.
  host.replaceChildren(
    loadingState('Running health checks, consistency checks and building the document graph…', 'health-analyzing', 'overview')
  );
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  if (!host.isConnected) return;

  const contentRoot = ctx.config.contentRoot;
  const siteBase = ctx.config.siteBase;
  const snapshotPages = Array.isArray(snapshot.pages) ? snapshot.pages : [];
  const snapshotImages = Array.isArray(snapshot.images) ? snapshot.images : [];
  const snapshotImagePaths =
    Array.isArray(snapshot.imagePaths) && snapshot.imagePaths.length
      ? snapshot.imagePaths.slice()
      : snapshotImages.map((image) => image.path);
  const pages = snapshotPages.map((page) => ({
    path: page.path,
    text: page.text,
    ...(page.sha ? { sha: page.sha } : {}),
  }));
  const projectOf = (path: string): string | null => projectSlugFromContentPath(path, contentRoot);
  const graphOptions: GraphOptions = { contentRoot, siteBase, imagePaths: snapshotImagePaths, projectOf };
  const healthOptions: HealthCheckOptions = {
    contentRoot,
    siteBase,
    imagePaths: snapshotImagePaths,
    ...(ctx.project?.slug ? { projectSlug: ctx.project.slug } : {}),
  };

  let health: ReturnType<typeof runHealthChecks>;
  let graph: DocumentGraph;
  let consistency: ConsistencyFinding[];
  try {
    health = runHealthChecks(pages, healthOptions);
    graph = buildDocumentGraph(pages, graphOptions);
    const scopedSlug = ctx.project?.slug ?? null;
    const scopedPages = scopedSlug ? pages.filter((page) => projectOf(page.path) === scopedSlug) : pages;
    consistency = checkConsistency(scopedPages, { contentRoot, siteBase });
  } catch (err) {
    if (!host.isConnected) return;
    host.replaceChildren(
      errorState(studioErrorMessage(err, 'Health analysis'), () => void render(host, ctx), 'health-error')
    );
    return;
  }
  if (!host.isConnected) return;

  /* ------------------------------------------------ shared derived indexes */

  const pageTextByPath = new Map<string, string>();
  for (const page of snapshotPages) pageTextByPath.set(page.path, page.text);
  const pagePathSet = new Set(pageTextByPath.keys());
  const nodeByPath = new Map<string, GraphNode>();
  for (const node of graph.nodes) nodeByPath.set(node.path, node);
  const issueCountByPath = new Map<string, number>();
  const severityByPath = new Map<string, HealthSeverity>();
  const errorPagePaths = new Set<string>();
  for (const issue of health.issues) {
    issueCountByPath.set(issue.path, (issueCountByPath.get(issue.path) ?? 0) + 1);
    const previous = severityByPath.get(issue.path);
    if (!previous || severityRank(issue.severity) < severityRank(previous)) {
      severityByPath.set(issue.path, issue.severity);
    }
    if (issue.severity === 'error' && pagePathSet.has(issue.path)) errorPagePaths.add(issue.path);
  }
  const orphanPaths = new Set(getOrphanNodes(graph).map((node) => node.path));

  function projectLabel(slug: string): string {
    if (!slug) return 'Unassigned';
    const found = (ctx.projects ?? []).find((project) => project.slug === slug);
    return found ? found.name + ' (' + slug + ')' : slug;
  }

  const healthProjectSet = new Set<string>();
  for (const page of snapshotPages) {
    const slug = projectOf(page.path);
    if (slug) healthProjectSet.add(slug);
  }
  const healthProjects = [...healthProjectSet].sort((a, b) => a.localeCompare(b));

  const graphProjectSet = new Set<string>();
  for (const node of graph.nodes) if (node.project) graphProjectSet.add(node.project);
  if (ctx.project?.slug) graphProjectSet.add(ctx.project.slug);
  const graphProjects = [...graphProjectSet].sort((a, b) => a.localeCompare(b));

  /* ------------------------------------------------------ header & refresh */

  const refreshBtn = button('Refresh', () => void refreshModule(), {
    testid: 'health-refresh',
    title: 'Reload the repository snapshot and rerun all health analyses',
  });

  async function refreshModule(): Promise<void> {
    if (refreshBtn.disabled) return;
    refreshBtn.disabled = true;
    refreshBtn.textContent = 'Refreshing…';
    ctx.setStatus('idle', 'Refreshing health analysis from GitHub…');
    try {
      await ctx.refresh();
    } catch (err) {
      const message = studioErrorMessage(err, 'Refresh health');
      if (host.isConnected) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = 'Refresh';
        ctx.setStatus('err', message);
        ctx.toast('err', 'Health refresh failed', message);
      }
    }
  }

  const header = moduleHeader(
    ctx.project ? ctx.project.name + ' health & graph' : 'Documentation health & graph',
    'Broken links, orphan pages, duplicate content, terminology consistency and dependency impact for ' +
      ctx.config.repo +
      ' @ ' +
      ctx.config.branch +
      ' (snapshot ' +
      formatDate(snapshot.loadedAt) +
      ', head ' +
      shortSha(snapshot.headSha) +
      '). Analysis is advisory and read-only.',
    [refreshBtn]
  );

  /* ---------------------------------------------------------- local state */

  const focusNodePath = ctx.focusPath && nodeByPath.has(ctx.focusPath) ? ctx.focusPath : null;
  let activeTab: HealthTab = focusNodePath ? 'graph' : 'health';

  const healthState = { severity: 'all', code: 'all', project: '', search: '' };
  let healthSearchEl: HTMLInputElement | null = null;
  let healthFilterRefs: {
    severity: HTMLSelectElement;
    code: HTMLSelectElement;
    project: HTMLSelectElement | null;
    search: HTMLInputElement;
    count: HTMLElement;
    list: HTMLElement;
  } | null = null;

  const graphState: { project: string; edgeKind: GraphEdgeKind | 'all'; query: string; hideOrphans: boolean } = {
    project: ctx.project?.slug ?? '',
    edgeKind: 'all',
    query: '',
    hideOrphans: false,
  };
  let selectedNodePath: string | null = focusNodePath;
  let graphRefs: {
    stats: HTMLElement;
    canvas: HTMLElement;
    detail: HTMLElement;
    list: HTMLElement;
    orphans: HTMLElement;
    broken: HTMLElement;
    status: HTMLElement;
    projectSelect: HTMLSelectElement;
    edgeSelect: HTMLSelectElement;
    searchInput: HTMLInputElement;
    hideOrphansInput: HTMLInputElement;
  } | null = null;
  let pendingGraphFocus: string | null = null;
  let depSubjectEl: HTMLSelectElement | null = null;

  /* -------------------------------------------------------------- tab bar */

  const tabPanel = el('div', {
    class: 'ad-studio-stack',
    id: 'health-tab-panel',
    role: 'tabpanel',
    'data-testid': 'health-tab-panel',
  });
  const tabButtons = {} as Record<HealthTab, HTMLButtonElement>;
  const tabBar = el('div', {
    class: 'ad-studio-tabs',
    role: 'tablist',
    'aria-label': 'Health & graph sections',
  });
  for (const [id, label] of TAB_DEFS) {
    const tab = el(
      'button',
      {
        type: 'button',
        class: 'ad-studio-tab',
        role: 'tab',
        id: 'health-tab-' + id,
        'aria-selected': 'false',
        'aria-controls': 'health-tab-panel',
        'data-testid': 'health-tab-' + id,
      },
      el('span', { class: 'ad-studio-tab-dot', 'aria-hidden': 'true' }),
      el('span', { text: label })
    );
    tab.addEventListener('click', () => switchTab(id));
    tabButtons[id] = tab;
    tabBar.append(tab);
  }
  tabBar.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft' && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const order: HealthTab[] = ['health', 'graph', 'consistency'];
    const index = order.indexOf(activeTab);
    let nextIndex = index;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % order.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index + order.length - 1) % order.length;
    else if (event.key === 'Home') nextIndex = 0;
    else nextIndex = order.length - 1;
    const next = order[nextIndex];
    switchTab(next);
    tabButtons[next].focus();
  });

  /* --------------------------------------------------------- health tab */

  function resetHealthFilters(): void {
    healthState.severity = 'all';
    healthState.code = 'all';
    healthState.project = '';
    healthState.search = '';
    const refs = healthFilterRefs;
    if (refs) {
      refs.severity.value = 'all';
      refs.code.value = 'all';
      if (refs.project) refs.project.value = '';
      refs.search.value = '';
    }
    renderHealthList();
  }

  function renderIssueItem(issue: HealthIssue): HTMLElement {
    const isPage = pagePathSet.has(issue.path);
    const excerpt = isPage && issue.line ? excerptFor(pageTextByPath.get(issue.path) ?? '', issue.line) : null;
    const detailRows: HTMLElement[] = [];
    const addKv = (label: string, value: string): void => {
      detailRows.push(el('dt', { text: label }), el('dd', { text: value }));
    };
    addKv('Location', issue.line ? issue.path + ':' + issue.line : issue.path);
    if (issue.section) addKv('Section', issue.section);
    addKv('Message', issue.message);
    addKv('Suggestion', issue.suggestion);
    if (issue.fix) {
      addKv(
        'Fix guidance',
        issue.fix.description + ' (' + issue.fix.kind + ') — advisory only; apply it manually in the editor.'
      );
    }
    addKv('Severity', issue.severity);
    addKv('Check code', issue.code);

    const detailsBody: Array<Node | null> = [el('dl', { class: 'ad-studio-kv' }, ...detailRows)];
    if (excerpt) {
      detailsBody.push(
        el(
          'div',
          { class: 'ad-studio-stack' },
          el('span', { class: 'ad-studio-muted', text: 'Excerpt at line ' + issue.line }),
          codeBlock(excerpt, { testid: 'health-issue-excerpt' })
        )
      );
    }
    const details = el(
      'details',
      {},
      el('summary', { class: 'ad-studio-muted', style: 'cursor:pointer', text: 'Details' }),
      el('div', { class: 'ad-studio-stack', style: 'margin-top:0.4rem' }, ...detailsBody)
    );

    return el(
      'article',
      {
        class: 'ad-studio-list-item',
        'data-testid': 'health-issue-item',
        'data-issue-id': issue.id,
        'data-severity': issue.severity,
        'data-code': issue.code,
        'data-path': issue.path,
      },
      el(
        'div',
        { class: 'ad-studio-list-main' },
        el(
          'div',
          { class: 'ad-studio-row' },
          pill(issue.severity, severityTone(issue.severity), 'health-issue-severity'),
          pill(issue.code, 'neutral', 'health-issue-code'),
          issue.line ? el('span', { class: 'ad-studio-muted', text: 'line ' + issue.line }) : null,
          issue.section ? el('span', { class: 'ad-studio-muted', text: '· ' + issue.section }) : null,
          issue.fixable ? pill('fixable — guidance only', 'info', 'health-issue-fixable') : null
        ),
        el('span', { class: 'ad-studio-list-title', text: issue.message }),
        el(
          'div',
          { class: 'ad-studio-row' },
          isPage
            ? button(issue.path, () => void ctx.openPage(issue.path), {
                variant: 'ghost',
                testid: 'health-issue-path',
                title: 'Open ' + issue.path + ' in the editor',
              })
            : el('span', { class: 'ad-studio-path', text: issue.path })
        ),
        el('span', { class: 'ad-studio-muted', text: 'Suggestion: ' + issue.suggestion }),
        issue.fix
          ? el('span', {
              class: 'ad-studio-muted',
              text:
                'Fix guidance (' +
                issue.fix.kind +
                '): ' +
                issue.fix.description +
                ' — advisory only, apply manually in the editor.',
            })
          : null,
        details
      ),
      el(
        'div',
        { class: 'ad-studio-list-actions' },
        isPage
          ? button('Open page', () => void ctx.openPage(issue.path), {
              variant: 'ghost',
              testid: 'health-issue-open',
              title: 'Open ' + issue.path + ' in the editor',
            })
          : null
      )
    );
  }

  function renderHealthList(): void {
    const refs = healthFilterRefs;
    if (!refs) return;
    const severity = healthState.severity;
    const code = healthState.code;
    const project = ctx.project ? '' : healthState.project;
    const tokens = healthState.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const filtered = health.issues.filter((issue) => {
      if (severity !== 'all' && issue.severity !== severity) return false;
      if (code !== 'all' && issue.code !== code) return false;
      if (project && (projectOf(issue.path) ?? '') !== project) return false;
      if (tokens.length) {
        const haystack = (issue.path + '\n' + issue.message + '\n' + issue.code).toLowerCase();
        if (!tokens.every((token) => haystack.includes(token))) return false;
      }
      return true;
    });
    refs.count.textContent =
      'Showing ' +
      filtered.length +
      ' of ' +
      health.issues.length +
      ' issue(s)' +
      (ctx.project?.slug ? ' · scoped to ' + projectLabel(ctx.project.slug) : '');
    if (!filtered.length) {
      refs.list.replaceChildren(
        health.issues.length
          ? emptyState(
              'No issues match these filters',
              'Adjust the severity, check, project or search filters to see more results.',
              [button('Clear filters', resetHealthFilters, { variant: 'ghost', testid: 'health-clear-inline' })],
              'health-issues-empty'
            )
          : emptyState(
              'No health issues detected',
              'All scanned pages passed the checks for this scope.',
              [],
              'health-issues-empty'
            )
      );
      return;
    }
    refs.list.replaceChildren(...filtered.map(renderIssueItem));
  }

  function buildHealthView(): HTMLElement {
    const severitySelect = selectInput(
      [
        ['all', 'All severities'],
        ['error', 'Errors'],
        ['warning', 'Warnings'],
        ['info', 'Info'],
      ],
      { value: healthState.severity, testid: 'health-filter-severity', label: 'Filter by severity' }
    );
    const codeOptions: Array<[string, string]> = [['all', 'All checks']];
    for (const code of Object.keys(health.summary.byCode)) {
      codeOptions.push([code, code + ' (' + (health.summary.byCode[code] ?? 0) + ')']);
    }
    const codeSelect = selectInput(codeOptions, {
      value: healthState.code,
      testid: 'health-filter-code',
      label: 'Filter by check code',
    });
    let projectSelect: HTMLSelectElement | null = null;
    if (!ctx.project) {
      const projectOptions: Array<[string, string]> = [['', 'All projects']];
      for (const slug of healthProjects) projectOptions.push([slug, projectLabel(slug)]);
      projectSelect = selectInput(projectOptions, {
        value: healthState.project,
        testid: 'health-filter-project',
        label: 'Filter by project',
      });
      projectSelect.addEventListener('change', () => {
        healthState.project = projectSelect?.value ?? '';
        renderHealthList();
      });
    }
    const searchInput = textInput({
      value: healthState.search,
      placeholder: 'Search path or message…',
      testid: 'health-filter-search',
      label: 'Search issues by path or message',
    });
    severitySelect.addEventListener('change', () => {
      healthState.severity = severitySelect.value;
      renderHealthList();
    });
    codeSelect.addEventListener('change', () => {
      healthState.code = codeSelect.value;
      renderHealthList();
    });
    searchInput.addEventListener('input', () => {
      healthState.search = searchInput.value;
      renderHealthList();
    });

    const errorFreePages = Math.max(0, health.summary.pages - errorPagePaths.size);
    const scoreText =
      health.summary.pages > 0 ? Math.round((errorFreePages / health.summary.pages) * 100) + '%' : '—';
    const summaryStats = el(
      'div',
      { class: 'ad-studio-stats', 'data-testid': 'health-summary' },
      statCard(String(health.summary.total), 'Total issues', 'Across ' + health.summary.pages + ' scanned page(s)', 'health-total'),
      statCard(String(health.summary.errors), 'Errors', 'Error-severity health issues', 'health-errors'),
      statCard(String(health.summary.warnings), 'Warnings', 'Warning-severity health issues', 'health-warnings'),
      statCard(String(health.summary.info), 'Info', 'Info-severity health issues', 'health-info'),
      statCard(
        scoreText,
        'Error-free pages',
        errorFreePages + ' of ' + health.summary.pages + ' scanned page(s) have no error-severity issue',
        'health-score'
      ),
      statCard(String(health.summary.pages), 'Pages scanned', 'Documents in the active scope', 'health-pages'),
      statCard(
        String(health.duplicateContentGroups.length),
        'Duplicate page groups',
        'Exact or near-duplicate bodies',
        'health-duplicate-groups'
      ),
      statCard(
        String(health.duplicateParagraphs.length),
        'Duplicate paragraphs',
        'Repeated long paragraphs',
        'health-duplicate-paragraphs'
      ),
      statCard(
        String(consistency.length),
        'Consistency findings',
        'Terminology, naming and version suggestions',
        'health-consistency-count'
      )
    );

    const countEl = el('span', {
      class: 'ad-studio-muted',
      'data-testid': 'health-issue-count',
      role: 'status',
      'aria-live': 'polite',
    });
    const listEl = el('div', { class: 'ad-studio-list', 'data-testid': 'health-issue-list' });
    healthSearchEl = searchInput;
    healthFilterRefs = {
      severity: severitySelect,
      code: codeSelect,
      project: projectSelect,
      search: searchInput,
      count: countEl,
      list: listEl,
    };
    renderHealthList();

    const healthPanel = panel(
      'Health checks',
      [
        ctx.project?.slug
          ? notice(
              'Project scope: issues, duplicate content groups and consistency findings are limited to ' +
                projectLabel(ctx.project.slug) +
                '. Link resolution, backlinks and orphan detection still consider every page in the repository.',
              'info',
              'health-scope-note'
            )
          : null,
        summaryStats,
        el(
          'div',
          { class: 'ad-studio-toolbar' },
          field('Severity', severitySelect),
          field('Check', codeSelect),
          projectSelect ? field('Project', projectSelect) : null,
          field('Search', searchInput),
          button('Clear filters', resetHealthFilters, { variant: 'ghost', testid: 'health-clear-filters' })
        ),
        countEl,
        listEl,
      ],
      {
        subtitle:
          'Scanned ' +
          formatDate(health.summary.scannedAt) +
          ' · ' +
          health.summary.pages +
          ' page(s) in scope · ' +
          Object.keys(health.summary.byCode).length +
          ' distinct check code(s). Health checks only describe fixes; nothing is rewritten automatically.',
        testid: 'health-panel',
      }
    );
    return el('div', { class: 'ad-studio-stack' }, healthPanel);
  }

  /* ---------------------------------------------------------- graph tab */

  function computeVisibleGraph(): DocumentGraph {
    const filter: GraphFilter = {
      edgeKind: graphState.edgeKind,
      ...(graphState.project ? { project: graphState.project } : {}),
      ...(graphState.query.trim() ? { query: graphState.query.trim() } : {}),
    };
    const filtered = filterGraph(graph, filter);
    if (!graphState.hideOrphans) return filtered;
    // filterGraph only exposes `orphansOnly`; "hide orphans" is applied after filtering.
    const keptNodes = filtered.nodes.filter((node) => !orphanPaths.has(node.path));
    const keptPaths = new Set(keptNodes.map((node) => node.path));
    const allNodePaths = new Set(graph.nodes.map((node) => node.path));
    const edges = filtered.edges.filter(
      (edge) => keptPaths.has(edge.source) && (!allNodePaths.has(edge.target) || keptPaths.has(edge.target))
    );
    const externalLinks = (filtered.externalLinks ?? []).filter((link) => keptPaths.has(link.source));
    const sharedBlocks: Record<string, string[]> = {};
    for (const [blockId, blockPages] of Object.entries(filtered.sharedBlocks ?? {})) {
      const keptPages = blockPages.filter((pagePath) => keptPaths.has(pagePath));
      if (keptPages.length) sharedBlocks[blockId] = keptPages;
    }
    return { nodes: keptNodes, edges, externalLinks, sharedBlocks };
  }

  function computeGraphLayout(nodes: GraphNode[]): {
    positions: Map<string, { x: number; y: number }>;
    width: number;
    height: number;
  } {
    const sorted = [...nodes].sort(
      (a, b) => (a.project || '').localeCompare(b.project || '') || a.path.localeCompare(b.path)
    );
    const count = sorted.length;
    const width = 1000;
    if (!count) return { positions: new Map(), width, height: 420 };
    const cols = Math.max(1, Math.min(count, Math.ceil(Math.sqrt(count * 1.6))));
    const rows = Math.ceil(count / cols);
    const padX = 80;
    const padY = 48;
    const height = Math.max(420, rows * 64 + padY * 2 - 20);
    const cellW = (width - padX * 2) / cols;
    const cellH = (height - padY * 2) / rows;
    const positions = new Map<string, { x: number; y: number }>();
    sorted.forEach((node, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      positions.set(node.path, { x: padX + cellW * (col + 0.5), y: padY + cellH * (row + 0.5) });
    });
    return { positions, width, height };
  }

  function renderGraphSvg(visible: DocumentGraph): SVGSVGElement {
    const layout = computeGraphLayout(visible.nodes);
    const svg = svgEl('svg', {
      class: 'ad-studio-graph-svg',
      viewBox: '0 0 ' + layout.width + ' ' + layout.height,
      preserveAspectRatio: 'xMidYMid meet',
      role: 'group',
      'aria-label':
        'Documentation link graph with ' +
        visible.nodes.length +
        ' pages and ' +
        visible.edges.length +
        ' edges. Use the Pages in view list below for keyboard navigation.',
      'data-testid': 'graph-svg',
    });
    const svgTitle = svgEl('title', {});
    svgTitle.textContent = 'Documentation graph';
    svg.append(svgTitle);

    const selected = selectedNodePath;
    const edgeLayer = svgEl('g', { 'aria-hidden': 'true' });
    const sortedEdges = [...visible.edges].sort((a, b) => {
      const aRelated = selected !== null && (a.source === selected || a.target === selected) ? 1 : 0;
      const bRelated = selected !== null && (b.source === selected || b.target === selected) ? 1 : 0;
      return aRelated - bRelated;
    });
    const ghostCounters = new Map<string, number>();
    for (const edge of sortedEdges) {
      const source = layout.positions.get(edge.source);
      if (!source) continue;
      const target = layout.positions.get(edge.target);
      const isBrokenEdge = edge.kind === 'broken' || edge.missing === true;
      const related = selected !== null && (edge.source === selected || edge.target === selected);
      const classes = ['ad-graph-edge'];
      if (isBrokenEdge) classes.push('is-broken');
      if (related) classes.push('is-related');
      let shape: SVGElement;
      if (target && edge.source !== edge.target) {
        shape = svgEl('line', {
          class: classes.join(' '),
          x1: source.x.toFixed(1),
          y1: source.y.toFixed(1),
          x2: target.x.toFixed(1),
          y2: target.y.toFixed(1),
        });
      } else {
        // Self-links and edges to assets or unresolved targets become short deterministic stubs from the source node.
        const counter = ghostCounters.get(edge.source) ?? 0;
        ghostCounters.set(edge.source, counter + 1);
        if (edge.target === edge.source) {
          const d =
            'M ' +
            (source.x - 5).toFixed(1) +
            ' ' +
            (source.y - 9).toFixed(1) +
            ' C ' +
            (source.x - 22).toFixed(1) +
            ' ' +
            (source.y - 30).toFixed(1) +
            ', ' +
            (source.x + 22).toFixed(1) +
            ' ' +
            (source.y - 30).toFixed(1) +
            ', ' +
            (source.x + 5).toFixed(1) +
            ' ' +
            (source.y - 9).toFixed(1);
          shape = svgEl('path', { class: classes.join(' '), d });
        } else {
          const angle = (((hashString(edge.source) % 360) + counter * 47) % 360) * (Math.PI / 180);
          const radius = 26;
          const gx = Math.min(layout.width - 16, Math.max(16, source.x + Math.cos(angle) * radius));
          const gy = Math.min(layout.height - 16, Math.max(16, source.y + Math.sin(angle) * radius));
          shape = svgEl('line', {
            class: classes.join(' '),
            x1: source.x.toFixed(1),
            y1: source.y.toFixed(1),
            x2: gx.toFixed(1),
            y2: gy.toFixed(1),
          });
        }
      }
      if (isBrokenEdge) shape.setAttribute('stroke-dasharray', '4 3');
      else if (edge.kind === 'reference') shape.setAttribute('stroke-dasharray', '5 3');
      else if (edge.kind === 'image') shape.setAttribute('stroke-dasharray', '2 3');
      shape.setAttribute('data-testid', 'graph-edge');
      shape.setAttribute('data-edge-id', edge.id);
      shape.setAttribute('data-edge-kind', edge.kind);
      shape.setAttribute('data-source', edge.source);
      shape.setAttribute('data-target', edge.target);
      if (edge.missing) shape.setAttribute('data-missing', 'true');
      const tip = svgEl('title', {});
      const sourceNode = nodeByPath.get(edge.source);
      const targetNode = edge.target ? nodeByPath.get(edge.target) : undefined;
      const targetLabel =
        targetNode?.title ?? (edge.targetRaw || edge.target || 'missing target');
      tip.textContent =
        (sourceNode?.title ?? edge.source) +
        ' → ' +
        targetLabel +
        ' (' +
        edge.kind +
        (edge.missing ? ', missing' : '') +
        ')';
      shape.append(tip);
      edgeLayer.append(shape);
    }
    svg.append(edgeLayer);

    const nodeLayer = svgEl('g', {});
    for (const node of visible.nodes) {
      const pos = layout.positions.get(node.path);
      if (!pos) continue;
      const isSelected = node.path === selectedNodePath;
      const worst = severityByPath.get(node.path);
      const classes = ['ad-graph-node'];
      if (isSelected) classes.push('is-selected');
      if (worst === 'error') classes.push('has-error');
      else if (worst === 'warning') classes.push('has-warning');
      const issueCount = issueCountByPath.get(node.path) ?? 0;
      const group = svgEl('g', {
        class: classes.join(' '),
        transform: 'translate(' + pos.x.toFixed(1) + ' ' + pos.y.toFixed(1) + ')',
        tabindex: '0',
        role: 'button',
        'aria-pressed': isSelected ? 'true' : 'false',
        'aria-label':
          node.title +
          ' — ' +
          node.path +
          ' (' +
          (node.project || 'unassigned') +
          ', ' +
          node.inbound +
          ' inbound, ' +
          node.outbound +
          ' outbound' +
          (issueCount ? ', ' + issueCount + ' health issue(s)' : '') +
          ')',
        'data-testid': 'graph-node',
        'data-node-path': node.path,
      });
      const circle = svgEl('circle', { r: isSelected ? 10 : 8, cx: '0', cy: '0' });
      const label = svgEl('text', { x: '0', y: '22', 'text-anchor': 'middle' });
      label.textContent = truncateLabel(node.title, 22);
      const tip = svgEl('title', {});
      tip.textContent =
        node.title +
        '\n' +
        node.path +
        (node.project ? '\nProject: ' + node.project : '') +
        (orphanPaths.has(node.path) ? '\nOrphan page' : '');
      group.append(tip, circle, label);
      group.addEventListener('click', () => selectNode(node.path));
      group.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          selectNode(node.path);
        }
      });
      nodeLayer.append(group);
    }
    svg.append(nodeLayer);
    return svg;
  }

  function selectNode(path: string, focusWhere?: 'svg' | 'list'): void {
    if (!nodeByPath.has(path)) return;
    selectedNodePath = path;
    if (focusWhere) pendingGraphFocus = focusWhere + '\u0000' + path;
    renderGraphResults();
  }

  function applyPendingGraphFocus(): void {
    const pending = pendingGraphFocus;
    pendingGraphFocus = null;
    const refs = graphRefs;
    if (!pending || !refs) return;
    const separator = pending.indexOf('\u0000');
    const where = pending.slice(0, separator);
    const path = pending.slice(separator + 1);
    const container = where === 'svg' ? refs.canvas : refs.list;
    const attribute = where === 'svg' ? 'data-node-path' : 'data-graph-node-path';
    const candidates = Array.from(container.querySelectorAll<HTMLElement | SVGElement>('[' + attribute + ']'));
    for (const candidate of candidates) {
      if (candidate.getAttribute(attribute) !== path) continue;
      candidate.focus();
      break;
    }
  }

  function renderGraphDetail(node: GraphNode | null): HTMLElement {
    if (!node) {
      return emptyState(
        'No page selected',
        'Select a node in the graph or a page in the list to inspect its backlinks, outgoing links and related documents.',
        [],
        'graph-detail-empty'
      );
    }
    const backlinks = getBacklinks(graph, node.path);
    const outgoing = getOutgoing(graph, node.path);
    const related = getRelatedDocuments(graph, node.path);
    const isOrphan = orphanPaths.has(node.path);
    const issueCount = issueCountByPath.get(node.path) ?? 0;

    const headerRow = el(
      'header',
      { class: 'ad-studio-panel-head' },
      el(
        'div',
        { class: 'ad-studio-panel-titles' },
        el('h2', { class: 'ad-studio-panel-title', 'data-testid': 'graph-detail-title', text: node.title }),
        el('p', { class: 'ad-studio-panel-sub ad-studio-path', text: node.path })
      ),
      el(
        'div',
        { class: 'ad-studio-panel-actions' },
        isOrphan ? pill('Orphan page', 'warn', 'graph-detail-orphan') : null,
        button('Open page', () => void ctx.openPage(node.path), {
          variant: 'ghost',
          testid: 'graph-detail-open',
          disabled: !pagePathSet.has(node.path),
          title: 'Open ' + node.path + ' in the editor',
        })
      )
    );

    const kv = el(
      'dl',
      { class: 'ad-studio-kv' },
      el('dt', { text: 'Route' }),
      el('dd', {}, el('span', { class: 'ad-studio-path', text: node.route || '/' })),
      el('dt', { text: 'Project' }),
      el('dd', { text: node.project ? projectLabel(node.project) : 'Unassigned' }),
      el('dt', { text: 'Folder' }),
      el('dd', {}, el('span', { class: 'ad-studio-path', text: node.folder || '(root)' })),
      el('dt', { text: 'Headings' }),
      el('dd', { text: String(node.headings.length) }),
      el('dt', { text: 'Words' }),
      el('dd', { text: node.words.toLocaleString('en-US') }),
      el('dt', { text: 'Inbound links' }),
      el('dd', { text: String(node.inbound) }),
      el('dt', { text: 'Outgoing edges' }),
      el('dd', {
        text:
          String(node.outbound) +
          ' internal' +
          (node.externalOutbound ? ' + ' + node.externalOutbound + ' external' : ''),
      }),
      el('dt', { text: 'Health issues' }),
      el('dd', { text: String(issueCount) + ' in current scope' }),
      el('dt', { text: 'Description' }),
      el('dd', { text: node.description || '—' })
    );

    const headingPreview = node.headings.length
      ? el('p', {
          class: 'ad-studio-muted',
          text:
            'Headings: ' +
            node.headings
              .slice(0, 6)
              .map((heading) => 'H' + heading.level + ' ' + heading.text)
              .join(' · ') +
            (node.headings.length > 6 ? ' · +' + (node.headings.length - 6) + ' more' : ''),
        })
      : null;

    const backlinkRows = backlinks.map((backlink: Backlink) =>
      el(
        'div',
        { class: 'ad-studio-list-item', 'data-testid': 'graph-backlink-item' },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el('span', { class: 'ad-studio-list-title', text: backlink.sourceTitle }),
          el(
            'span',
            { class: 'ad-studio-list-meta' },
            el('span', { class: 'ad-studio-path', text: backlink.source }),
            pill(backlink.kind, edgeKindTone(backlink.kind), 'graph-backlink-kind'),
            el('span', { text: backlink.targetRaw }),
            backlink.line ? el('span', { text: 'line ' + backlink.line }) : null,
            backlink.section ? el('span', { text: backlink.section }) : null
          )
        ),
        el(
          'div',
          { class: 'ad-studio-list-actions' },
          button('Select', () => selectNode(backlink.source, 'list'), {
            variant: 'ghost',
            testid: 'graph-backlink-select',
            title: 'Select ' + backlink.source + ' in the graph',
          }),
          pagePathSet.has(backlink.source)
            ? button('Open', () => void ctx.openPage(backlink.source), {
                variant: 'ghost',
                testid: 'graph-backlink-open',
                title: 'Open ' + backlink.source + ' in the editor',
              })
            : null
        )
      )
    );

    const outgoingRows = outgoing.map((edge) => {
      const targetNode = edge.target ? nodeByPath.get(edge.target) : undefined;
      return el(
        'div',
        { class: 'ad-studio-list-item', 'data-testid': 'graph-outgoing-item' },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el(
            'div',
            { class: 'ad-studio-row' },
            pill(edge.kind, edgeKindTone(edge.kind)),
            edge.missing ? pill('missing', 'err', 'graph-outgoing-missing') : null,
            edge.line ? el('span', { class: 'ad-studio-muted', text: 'line ' + edge.line }) : null,
            edge.section ? el('span', { class: 'ad-studio-muted', text: edge.section }) : null
          ),
          targetNode
            ? button(targetNode.title + ' — ' + targetNode.path, () => selectNode(targetNode.path, 'list'), {
                variant: 'ghost',
                testid: 'graph-outgoing-target',
              })
            : el('span', {
                class: 'ad-studio-path',
                text: edge.targetRaw || edge.target || '(empty target)',
              }),
          targetNode
            ? null
            : el('span', {
                class: 'ad-studio-muted',
                text:
                  edge.kind === 'broken'
                    ? 'Unresolved internal link target'
                    : edge.target
                      ? 'Target: ' + edge.target
                      : 'No target resolved',
              })
        )
      );
    });

    const relatedRows = related.slice(0, 8).map((entry: RelatedDocument) =>
      el(
        'div',
        { class: 'ad-studio-list-item', 'data-testid': 'graph-related-item' },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          button(entry.title, () => selectNode(entry.path, 'list'), {
            variant: 'ghost',
            testid: 'graph-related-select',
          }),
          el(
            'span',
            { class: 'ad-studio-list-meta' },
            el('span', { class: 'ad-studio-path', text: entry.path }),
            pill('score ' + entry.score, 'neutral'),
            el('span', { text: entry.reasons.join(' · ') })
          )
        ),
        el(
          'div',
          { class: 'ad-studio-list-actions' },
          pagePathSet.has(entry.path)
            ? button('Open', () => void ctx.openPage(entry.path), {
                variant: 'ghost',
                testid: 'graph-related-open',
              })
            : null
        )
      )
    );

    return el(
      'section',
      { class: 'ad-studio-panel', 'data-testid': 'graph-detail-panel' },
      headerRow,
      el(
        'div',
        { class: 'ad-studio-panel-body' },
        kv,
        headingPreview,
        el('h3', { class: 'ad-studio-panel-title', text: 'Backlinks (' + backlinks.length + ')' }),
        backlinks.length
          ? el('div', { class: 'ad-studio-list', 'data-testid': 'graph-backlinks' }, ...backlinkRows)
          : el('p', { class: 'ad-studio-muted', text: 'No other page links to this page.' }),
        el('h3', { class: 'ad-studio-panel-title', text: 'Outgoing edges (' + outgoing.length + ')' }),
        outgoing.length
          ? el('div', { class: 'ad-studio-list', 'data-testid': 'graph-outgoing-list' }, ...outgoingRows)
          : el('p', { class: 'ad-studio-muted', text: 'This page has no outgoing internal links or images.' }),
        el('h3', { class: 'ad-studio-panel-title', text: 'Related documents (' + related.length + ')' }),
        related.length
          ? el('div', { class: 'ad-studio-list', 'data-testid': 'graph-related-list' }, ...relatedRows)
          : el('p', { class: 'ad-studio-muted', text: 'No related documents were found from link structure.' }),
        related.length > 8
          ? el('p', {
              class: 'ad-studio-muted',
              text: 'Showing the top 8 of ' + related.length + ' related documents by relationship score.',
            })
          : null
      )
    );
  }

  function renderNodeRows(visible: DocumentGraph): HTMLElement[] {
    if (!visible.nodes.length) {
      return [
        emptyState('No pages in view', 'No pages match the current graph filters.', [], 'graph-node-list-empty'),
      ];
    }
    return visible.nodes.map((node) => {
      const isSelected = node.path === selectedNodePath;
      const issueCount = issueCountByPath.get(node.path) ?? 0;
      const selectBtn = button(isSelected ? 'Selected' : 'Select', () => selectNode(node.path, 'list'), {
        variant: isSelected ? 'primary' : 'ghost',
        testid: 'graph-node-list-item',
        title: 'Select ' + node.path + ' in the graph',
      });
      selectBtn.setAttribute('data-graph-node-path', node.path);
      selectBtn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      return el(
        'div',
        { class: 'ad-studio-list-item' + (isSelected ? ' is-selected' : '') },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el('span', { class: 'ad-studio-list-title', text: node.title }),
          el(
            'span',
            { class: 'ad-studio-list-meta' },
            el('span', { class: 'ad-studio-path', text: node.path }),
            node.project ? el('span', { text: node.project }) : null,
            el('span', { text: node.inbound + ' in / ' + node.outbound + ' out' }),
            orphanPaths.has(node.path) ? el('span', { text: 'orphan' }) : null,
            issueCount > 0 ? el('span', { text: issueCount + ' issue(s)' }) : null
          )
        ),
        el('div', { class: 'ad-studio-list-actions' }, selectBtn)
      );
    });
  }

  function renderOrphanRows(visible: DocumentGraph): HTMLElement[] {
    const orphans = getOrphanNodes(visible);
    if (!orphans.length) {
      return [
        el('p', {
          class: 'ad-studio-muted',
          'data-testid': 'graph-orphans-empty',
          text: 'No orphan pages in the current view.',
        }),
      ];
    }
    return orphans.map((node) => {
      const selectBtn = button(node.title, () => selectNode(node.path, 'list'), {
        variant: 'ghost',
        testid: 'graph-orphan-item',
        title: 'Select ' + node.path + ' in the graph',
      });
      selectBtn.setAttribute('data-graph-node-path', node.path);
      return el(
        'div',
        { class: 'ad-studio-list-item' },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          selectBtn,
          el(
            'span',
            { class: 'ad-studio-list-meta' },
            el('span', { class: 'ad-studio-path', text: node.path }),
            el('span', { text: node.inbound + ' inbound' })
          )
        )
      );
    });
  }

  function renderBrokenRows(visible: DocumentGraph): HTMLElement[] {
    const broken = visible.edges.filter((edge) => edge.kind === 'broken' || edge.missing === true);
    if (!broken.length) {
      return [
        el('p', {
          class: 'ad-studio-muted',
          'data-testid': 'graph-broken-empty',
          text: 'No broken links or missing images in the current view.',
        }),
      ];
    }
    return broken.map((edge) =>
      el(
        'div',
        { class: 'ad-studio-list-item', 'data-testid': 'graph-broken-item' },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el(
            'div',
            { class: 'ad-studio-row' },
            pill(edge.kind === 'broken' ? 'broken link' : edge.missing ? 'missing image' : edge.kind, 'err'),
            edge.line ? el('span', { class: 'ad-studio-muted', text: 'line ' + edge.line }) : null,
            edge.section ? el('span', { class: 'ad-studio-muted', text: edge.section }) : null
          ),
          el('span', { class: 'ad-studio-path', text: edge.targetRaw || '(empty target)' }),
          el('span', {
            class: 'ad-studio-muted',
            text: 'from ' + (nodeByPath.get(edge.source)?.title ?? edge.source) + ' (' + edge.source + ')',
          })
        ),
        el(
          'div',
          { class: 'ad-studio-list-actions' },
          button('Select source', () => selectNode(edge.source, 'list'), {
            variant: 'ghost',
            testid: 'graph-broken-select',
          }),
          pagePathSet.has(edge.source)
            ? button('Open', () => void ctx.openPage(edge.source), {
                variant: 'ghost',
                testid: 'graph-broken-open',
              })
            : null
        )
      )
    );
  }

  function syncSelectionToVisible(): void {
    const visible = computeVisibleGraph();
    if (
      visible.nodes.length &&
      (!selectedNodePath || !visible.nodes.some((node) => node.path === selectedNodePath))
    ) {
      selectedNodePath = visible.nodes[0].path;
    }
  }

  function graphFilterChanged(): void {
    syncSelectionToVisible();
    renderGraphResults();
  }

  function resetGraphFilters(): void {
    graphState.project = ctx.project?.slug ?? '';
    graphState.edgeKind = 'all';
    graphState.query = '';
    graphState.hideOrphans = false;
    const refs = graphRefs;
    if (refs) {
      refs.projectSelect.value = graphState.project;
      refs.edgeSelect.value = 'all';
      refs.searchInput.value = '';
      refs.hideOrphansInput.checked = false;
    }
    graphFilterChanged();
  }

  function renderGraphResults(): void {
    const refs = graphRefs;
    if (!refs) return;
    const visible = computeVisibleGraph();
    const stats = graphStats(visible);
    const totals = graphStats(graph);
    refs.stats.replaceChildren(
      statCard(String(stats.pages), 'Pages shown', 'of ' + totals.pages + ' page(s) in the full graph', 'graph-stat-nodes'),
      statCard(
        String(stats.edges),
        'Edges shown',
        stats.links + ' link(s) · ' + stats.references + ' reference(s) · ' + stats.images + ' image(s)',
        'graph-stat-edges'
      ),
      statCard(String(stats.brokenLinks), 'Broken links', 'Broken link edges in the current view', 'graph-stat-broken'),
      statCard(String(stats.orphans), 'Orphan pages', 'No inbound links (index/root excluded)', 'graph-stat-orphans'),
      statCard(String(stats.externalLinks), 'External links', 'http(s) links and remote images in view', 'graph-stat-external'),
      statCard(
        String(stats.folders),
        'Folders',
        stats.projects + ' project(s) · ' + stats.words.toLocaleString('en-US') + ' word(s)',
        'graph-stat-folders'
      )
    );
    refs.status.textContent =
      'Showing ' + stats.pages + ' of ' + totals.pages + ' page(s) and ' + stats.edges + ' of ' + totals.edges + ' edge(s).';

    if (!visible.nodes.length) {
      refs.canvas.replaceChildren(
        emptyState(
          'No pages match the graph filters',
          'Adjust the project, edge kind, search or orphan filter to see nodes.',
          [button('Reset graph filters', resetGraphFilters, { variant: 'ghost', testid: 'graph-empty-reset' })],
          'graph-empty'
        )
      );
    } else {
      refs.canvas.replaceChildren(renderGraphSvg(visible));
    }
    const selectedNode = selectedNodePath ? nodeByPath.get(selectedNodePath) ?? null : null;
    refs.detail.replaceChildren(renderGraphDetail(selectedNode));
    refs.list.replaceChildren(...renderNodeRows(visible));
    refs.orphans.replaceChildren(...renderOrphanRows(visible));
    refs.broken.replaceChildren(...renderBrokenRows(visible));
    applyPendingGraphFocus();
  }

  function buildGraphView(): HTMLElement {
    const projectOptions: Array<[string, string]> = [['', 'All projects']];
    for (const slug of graphProjects) projectOptions.push([slug, projectLabel(slug)]);
    const projectSelect = selectInput(projectOptions, {
      value: graphState.project,
      testid: 'graph-filter-project',
      label: 'Filter graph by project',
    });
    const edgeSelect = selectInput(
      [
        ['all', 'All edge kinds'],
        ['link', 'Links'],
        ['image', 'Images'],
        ['reference', 'References'],
        ['broken', 'Broken links'],
      ],
      { value: graphState.edgeKind, testid: 'graph-edge-kind', label: 'Filter graph by edge kind' }
    );
    const searchInput = textInput({
      value: graphState.query,
      placeholder: 'Search title, path, headings…',
      testid: 'graph-search',
      label: 'Search graph nodes',
    });
    const hideOrphans = checkbox('Hide orphan pages', graphState.hideOrphans, 'graph-hide-orphans');
    const statsHost = el('div', { class: 'ad-studio-stats', 'data-testid': 'graph-stats' });
    const canvasHost = el('div', {});
    const detailHost = el('div', { 'data-testid': 'graph-detail' });
    const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'graph-node-list' });
    const orphansHost = el('div', { class: 'ad-studio-list', 'data-testid': 'graph-orphan-list' });
    const brokenHost = el('div', { class: 'ad-studio-list', 'data-testid': 'graph-broken-list' });
    const statusEl = el('p', {
      class: 'ad-studio-muted',
      'data-testid': 'graph-status',
      role: 'status',
      'aria-live': 'polite',
    });

    graphRefs = {
      stats: statsHost,
      canvas: canvasHost,
      detail: detailHost,
      list: listHost,
      orphans: orphansHost,
      broken: brokenHost,
      status: statusEl,
      projectSelect,
      edgeSelect,
      searchInput,
      hideOrphansInput: hideOrphans.input,
    };

    projectSelect.addEventListener('change', () => {
      graphState.project = projectSelect.value;
      graphFilterChanged();
    });
    edgeSelect.addEventListener('change', () => {
      graphState.edgeKind = edgeSelect.value as GraphEdgeKind | 'all';
      graphFilterChanged();
    });
    searchInput.addEventListener('input', () => {
      graphState.query = searchInput.value;
      graphFilterChanged();
    });
    hideOrphans.input.addEventListener('change', () => {
      graphState.hideOrphans = hideOrphans.input.checked;
      graphFilterChanged();
    });

    const initialVisible = computeVisibleGraph();
    if (
      !selectedNodePath ||
      !initialVisible.nodes.some((node) => node.path === selectedNodePath)
    ) {
      selectedNodePath = initialVisible.nodes.length ? initialVisible.nodes[0].path : selectedNodePath;
    }
    renderGraphResults();

    const graphWrap = el(
      'div',
      { class: 'ad-studio-graph-wrap' },
      canvasHost,
      el('p', {
        class: 'ad-studio-muted',
        text: 'Edges: solid = link · dashed = reference · dotted = image · red dashed = broken or missing. Self-links, asset edges and unresolved targets are drawn as short stubs from the source node. Node outline: red = error issues, amber = warning issues in the current scope.',
      })
    );

    const graphPanel = panel(
      'Explore documentation graph',
      [
        statsHost,
        el(
          'div',
          { class: 'ad-studio-toolbar' },
          field('Project', projectSelect),
          field('Edge kind', edgeSelect),
          field('Search', searchInput),
          hideOrphans.label,
          button('Reset filters', resetGraphFilters, { variant: 'ghost', testid: 'graph-reset-filters' })
        ),
        el('div', { class: 'ad-studio-grid cols-main-side' }, el('div', { class: 'ad-studio-stack' }, graphWrap, statusEl), detailHost),
        el(
          'div',
          { class: 'ad-studio-grid cols-2' },
          panel(
            'Pages in view',
            [listHost],
            {
              subtitle:
                'Keyboard-accessible list of every page in the current graph view. Select a page to inspect its links.',
              testid: 'graph-node-list-panel',
            }
          ),
          el(
            'div',
            { class: 'ad-studio-stack' },
            panel('Orphan pages', [orphansHost], {
              subtitle: 'Pages with no inbound links, excluding index and top-level root pages.',
              testid: 'graph-orphans-panel',
            }),
            panel('Broken links & missing images', [brokenHost], {
              subtitle:
                'Unresolved internal links and image references whose file is missing from the repository snapshot.',
              testid: 'graph-broken-panel',
            })
          )
        ),
      ],
      {
        subtitle: ctx.project?.slug
          ? 'Graph starts filtered to ' +
            projectLabel(ctx.project.slug) +
            '; choose "All projects" to explore the whole repository. Link resolution always uses the full corpus.'
          : 'Deterministic layout grouped by project then path. Click a node or use the page list to inspect backlinks, outgoing links and related documents.',
        testid: 'graph-panel',
      }
    );
    return el('div', { class: 'ad-studio-stack' }, graphPanel);
  }

  /* ------------------------------------------- consistency & dependencies */

  function pagePathControl(path: string, testid: string): HTMLElement {
    if (pagePathSet.has(path)) {
      return button(path, () => void ctx.openPage(path), {
        variant: 'ghost',
        testid,
        title: 'Open ' + path + ' in the editor',
      });
    }
    return el('span', { class: 'ad-studio-path', text: path });
  }

  function buildConsistencyView(): HTMLElement {
    /* consistency findings */
    const consistencyListHost = el('div', { class: 'ad-studio-list', 'data-testid': 'consistency-list' });
    if (consistency.length) {
      consistencyListHost.replaceChildren(
        ...consistency.map((finding: ConsistencyFinding) =>
          el(
            'article',
            {
              class: 'ad-studio-list-item',
              'data-testid': 'consistency-item',
              'data-code': finding.code,
              'data-severity': finding.severity,
              'data-classification': finding.classification,
            },
            el(
              'div',
              { class: 'ad-studio-list-main' },
              el(
                'div',
                { class: 'ad-studio-row' },
                pill(consistencyLabel(finding.code), 'neutral'),
                pill(finding.code, 'neutral'),
                pill(finding.severity, finding.severity === 'warning' ? 'warn' : 'info'),
                pill(finding.classification, finding.classification === 'confirmed' ? 'neutral' : 'info')
              ),
              el('span', { class: 'ad-studio-list-title', text: finding.message }),
              finding.details ? el('span', { class: 'ad-studio-muted', text: finding.details }) : null,
              finding.paths.length
                ? el(
                    'div',
                    { class: 'ad-studio-row' },
                    ...finding.paths.map((path) => pagePathControl(path, 'consistency-path'))
                  )
                : null
            )
          )
        )
      );
    } else {
      consistencyListHost.replaceChildren(
        emptyState(
          'No consistency findings',
          'Terminology, product naming and version references look consistent in this scope.',
          [],
          'consistency-empty'
        )
      );
    }

    const consistencyPanel = panel(
      'Consistency findings',
      [
        ctx.project?.slug
          ? notice('Consistency checks are scoped to ' + projectLabel(ctx.project.slug) + '.', 'info', 'consistency-scope-note')
          : null,
        consistencyListHost,
      ],
      {
        subtitle: consistency.length
          ? consistency.length +
            ' finding(s): terminology, product naming, version references and repeated long paragraphs. "Suggestion" findings are advisory; "confirmed" findings are exact matches.'
          : 'Terminology, product naming, version references and repeated long paragraphs across the scanned pages.',
        testid: 'consistency-panel',
      }
    );

    /* duplicate content groups */
    const groupRows = health.duplicateContentGroups.map((group: DuplicateGroup) =>
      el(
        'article',
        { class: 'ad-studio-list-item', 'data-testid': 'duplicate-group-item', 'data-group-id': group.id },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el(
            'div',
            { class: 'ad-studio-row' },
            pill(group.kind === 'exact' ? 'Exact duplicate' : 'Near duplicate', group.kind === 'exact' ? 'warn' : 'info'),
            pill(Math.round(group.similarity * 100) + '% similar', 'neutral'),
            el('span', { class: 'ad-studio-muted', text: group.words.toLocaleString('en-US') + ' words per page' })
          ),
          el('span', { class: 'ad-studio-muted', text: '"' + group.snippet + '"' }),
          el(
            'div',
            { class: 'ad-studio-row' },
            ...group.paths.map((path) => pagePathControl(path, 'duplicate-group-path'))
          )
        )
      )
    );
    const duplicateList = el(
      'div',
      { class: 'ad-studio-list', 'data-testid': 'duplicate-groups-list' },
      ...(groupRows.length
        ? groupRows
        : [
            emptyState(
              'No duplicate page bodies',
              'No exact or near-duplicate page bodies were found in this scope.',
              [],
              'duplicate-groups-empty'
            ),
          ])
    );
    const duplicatePanel = panel(
      'Duplicate content',
      [
        el(
          'div',
          { class: 'ad-studio-row' },
          pill(
            health.duplicateContentGroups.length + ' duplicate page group(s)',
            health.duplicateContentGroups.length ? 'warn' : 'ok'
          ),
          pill(
            health.duplicateParagraphs.length + ' repeated paragraph(s)',
            health.duplicateParagraphs.length ? 'warn' : 'ok'
          )
        ),
        duplicateList,
      ],
      {
        subtitle:
          'Exact and near-duplicate page bodies (200+ characters) and repeated long paragraphs (120+ characters). Repeated paragraphs also appear as consistency findings above.',
        testid: 'duplicates-panel',
      }
    );

    /* dependency impact explorer */
    const depOperationSelect = selectInput(
      [
        ['delete', 'Delete'],
        ['move', 'Move'],
        ['rename', 'Rename'],
        ['replace-asset', 'Replace asset'],
        ['edit-shared-content', 'Edit shared content'],
        ['navigation', 'Navigation change'],
      ],
      { value: 'delete', testid: 'dependency-operation', label: 'Dependency operation' }
    );
    const depSubjectLabel = el('span', { text: 'Page' });
    const depSubjectSelect = selectInput([], { testid: 'dependency-page', label: 'Page to analyse' });
    depSubjectEl = depSubjectSelect;
    const depSubjectField = el('label', { class: 'ad-field ad-studio-field' }, depSubjectLabel, depSubjectSelect);
    const depTargetLabel = el('span', { text: 'Target' });
    const depTargetInput = textInput({ placeholder: 'Not used for delete', testid: 'dependency-target', label: 'Dependency target' });
    const depTargetHint = el('span', { class: 'ad-studio-field-hint' });
    const depTargetField = el('label', { class: 'ad-field ad-studio-field' }, depTargetLabel, depTargetInput, depTargetHint);
    const depImpactHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'dependency-impact' });

    function depSubjectOptions(op: DependencyOperation): Array<[string, string]> {
      if (op === 'replace-asset') {
        return [...snapshotImagePaths]
          .sort((a, b) => a.localeCompare(b))
          .map((path): [string, string] => [path, path]);
      }
      if (op === 'edit-shared-content') {
        const shared = graph.sharedBlocks ?? {};
        return Object.keys(shared)
          .sort((a, b) => a.localeCompare(b))
          .map((id): [string, string] => [id, id + ' (' + (shared[id]?.length ?? 0) + ' page(s))']);
      }
      const nodes = ctx.project?.slug
        ? graph.nodes.filter((node) => node.project === ctx.project?.slug)
        : graph.nodes;
      return nodes.map((node): [string, string] => [node.path, node.title + ' — ' + node.path]);
    }

    function depSubjectKindLabel(op: DependencyOperation): string {
      if (op === 'replace-asset') return 'Asset';
      if (op === 'edit-shared-content') return 'Shared block';
      return 'Page';
    }

    function refreshDepSubjects(preferred?: string): void {
      const op = depOperationSelect.value as DependencyOperation;
      const options = depSubjectOptions(op);
      depSubjectSelect.replaceChildren(...options.map(([value, label]) => el('option', { value, text: label })));
      const kind = depSubjectKindLabel(op);
      depSubjectLabel.textContent = kind;
      depSubjectSelect.setAttribute('aria-label', kind + ' to analyse');
      if (options.length) {
        const wanted = preferred && options.some(([value]) => value === preferred) ? preferred : options[0][0];
        depSubjectSelect.value = wanted;
      }
      depSubjectSelect.disabled = options.length === 0;
    }

    function updateDepTargetConfig(op: DependencyOperation): void {
      depTargetInput.value = '';
      if (op === 'delete') {
        depTargetLabel.textContent = 'Target';
        depTargetInput.disabled = true;
        depTargetInput.placeholder = 'Not used for delete';
        depTargetHint.textContent = 'Delete has no destination; links pointing at the page are expected to break.';
      } else if (op === 'move' || op === 'rename') {
        depTargetLabel.textContent = 'New repository path (optional)';
        depTargetInput.disabled = false;
        depTargetInput.placeholder = 'src/content/docs/<project>/guides/new-name.mdx';
        depTargetHint.textContent =
          'Used as the destination in the move map. Leave empty to see which links break without a destination.';
      } else if (op === 'replace-asset') {
        depTargetLabel.textContent = 'Asset path (optional)';
        depTargetInput.disabled = false;
        depTargetInput.placeholder = 'src/content/docs/<project>/images/example.png';
        depTargetHint.textContent = 'Repository path of the asset being replaced. Defaults to the selected asset.';
      } else if (op === 'edit-shared-content') {
        depTargetLabel.textContent = 'Shared block id (optional)';
        depTargetInput.disabled = false;
        depTargetInput.placeholder = 'block-id';
        depTargetHint.textContent = 'Overrides the selected data-shared-block id for impact analysis.';
      } else {
        depTargetLabel.textContent = 'Folder path (optional)';
        depTargetInput.disabled = false;
        depTargetInput.placeholder = 'src/content/docs/<project>/guides';
        depTargetHint.textContent =
          'Folder to analyse for navigation impact. Defaults to the folder of the selected page.';
      }
      depTargetInput.setAttribute('aria-label', depTargetLabel.textContent ?? 'Dependency target');
    }

    function renderAffectedRow(entry: DependencyAffected): HTMLElement {
      const needsRewrite = entry.reasons.some((reason) => /rewrit/i.test(reason));
      const manual = entry.reasons.some((reason) => /not rewritten automatically/i.test(reason));
      const isPage = pagePathSet.has(entry.path);
      return el(
        'article',
        {
          class: 'ad-studio-list-item',
          'data-testid': 'dependency-affected-item',
          'data-path': entry.path,
          'data-severity': entry.severity,
        },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el(
            'div',
            { class: 'ad-studio-row' },
            pill(entry.severity, severityTone(entry.severity), 'dependency-affected-severity'),
            needsRewrite ? pill('Link rewrite needed', 'info', 'dependency-rewrite-needed') : null,
            manual ? pill('Manual rewrite (reference-style)', 'warn', 'dependency-manual-rewrite') : null
          ),
          el('span', { class: 'ad-studio-list-title', text: entry.title }),
          isPage
            ? button(entry.path, () => void ctx.openPage(entry.path), {
                variant: 'ghost',
                testid: 'dependency-affected-path',
                title: 'Open ' + entry.path + ' in the editor',
              })
            : el('span', { class: 'ad-studio-path', text: entry.path }),
          el(
            'ul',
            { style: 'margin:0;padding-left:1.1rem;display:flex;flex-direction:column;gap:0.2rem' },
            ...entry.reasons.map((reason) => el('li', { class: 'ad-studio-muted', text: reason }))
          )
        )
      );
    }

    function renderDependencyImpact(): void {
      depImpactHost.replaceChildren();
      const op = depOperationSelect.value as DependencyOperation;
      const subject = depSubjectSelect.value;
      const target = depTargetInput.value.trim();

      if (!subject) {
        const emptyMessage =
          op === 'replace-asset'
            ? 'The repository snapshot does not contain any image assets to analyse.'
            : op === 'edit-shared-content'
              ? 'No shared blocks (data-shared-block) were found in the current document graph.'
              : 'No pages are available in the current project scope for dependency analysis.';
        depImpactHost.append(emptyState('Nothing to analyse', emptyMessage, [], 'dependency-empty'));
        return;
      }
      if (op !== 'replace-asset' && op !== 'edit-shared-content' && !nodeByPath.has(subject)) {
        depImpactHost.append(
          notice(
            'Page not found in the current document graph: ' + subject + '. Refresh the snapshot or pick another page.',
            'err',
            'dependency-missing'
          )
        );
        return;
      }

      const paths: string[] = [subject];
      const extra: DependencyExtra = {};
      if (op === 'move' || op === 'rename') {
        if (target) extra.map = { [subject]: target };
      } else if (op === 'replace-asset') {
        const assetPath = target || subject;
        extra.assetPath = assetPath;
        paths.splice(0, paths.length, assetPath);
      } else if (op === 'edit-shared-content') {
        extra.blockId = target || subject;
        paths.length = 0;
      } else if (op === 'navigation') {
        const folder = target || (subject.includes('/') ? subject.slice(0, subject.lastIndexOf('/')) : subject);
        extra.folder = folder;
        paths.length = 0;
      }
      const impact = analyzeDependencies(graph, paths, op, extra);

      const head = el(
        'div',
        { class: 'ad-studio-row' },
        pill(
          impact.safe ? 'No broken links expected' : 'Links or images may break',
          impact.safe ? 'ok' : 'err',
          'dependency-safe'
        ),
        pill(operationLabel(op), 'neutral', 'dependency-operation-pill'),
        el('span', { class: 'ad-studio-path', text: subject }),
        target && op !== 'delete' ? el('span', { class: 'ad-studio-muted', text: '→ ' + target }) : null
      );

      const stats = el(
        'div',
        { class: 'ad-studio-stats' },
        statCard(
          String(impact.summary.affectedDocuments),
          'Affected documents',
          'Pages with at least one impact reason',
          'dependency-affected-count'
        ),
        statCard(String(impact.summary.brokenLinks), 'Broken links', 'Links expected to break', 'dependency-broken-links'),
        statCard(String(impact.summary.brokenImages), 'Broken images', 'Images expected to break', 'dependency-broken-images'),
        statCard(
          String(impact.summary.warnings),
          'Warnings',
          'Affected documents with warning severity',
          'dependency-warnings'
        )
      );

      const affectedRows = impact.affected.map(renderAffectedRow);
      const affectedSection = el(
        'div',
        { class: 'ad-studio-stack' },
        el('h3', { class: 'ad-studio-panel-title', text: 'Affected documents (' + impact.affected.length + ')' }),
        affectedRows.length
          ? el('div', { class: 'ad-studio-list', 'data-testid': 'dependency-affected-list' }, ...affectedRows)
          : notice(
              'No dependent documents are affected by this operation with the current inputs.',
              'ok',
              'dependency-no-impact'
            )
      );

      const backlinkTarget = op === 'replace-asset' ? target || subject : subject;
      const backlinks = op === 'edit-shared-content' ? [] : getBacklinks(graph, backlinkTarget);
      const backlinkRows = backlinks.map((backlink) =>
        el(
          'div',
          { class: 'ad-studio-list-item', 'data-testid': 'dependency-backlink-item' },
          el(
            'div',
            { class: 'ad-studio-list-main' },
            el('span', { class: 'ad-studio-list-title', text: backlink.sourceTitle }),
            el(
              'span',
              { class: 'ad-studio-list-meta' },
              el('span', { class: 'ad-studio-path', text: backlink.source }),
              el('span', { text: backlink.kind }),
              el('span', { text: backlink.targetRaw }),
              backlink.line ? el('span', { text: 'line ' + backlink.line }) : null,
              backlink.section ? el('span', { text: backlink.section }) : null
            )
          ),
          el(
            'div',
            { class: 'ad-studio-list-actions' },
            button(
              'Graph',
              () => {
                selectNode(backlink.source);
                switchTab('graph');
              },
              {
                variant: 'ghost',
                testid: 'dependency-backlink-graph',
                title: 'Select ' + backlink.source + ' in the graph explorer',
              }
            ),
            pagePathSet.has(backlink.source)
              ? button('Open', () => void ctx.openPage(backlink.source), {
                  variant: 'ghost',
                  testid: 'dependency-backlink-open',
                  title: 'Open ' + backlink.source + ' in the editor',
                })
              : null
          )
        )
      );
      const backlinksSection = el(
        'div',
        { class: 'ad-studio-stack' },
        el('h3', { class: 'ad-studio-panel-title', text: 'Backlinks (' + backlinks.length + ')' }),
        op === 'edit-shared-content'
          ? el('p', {
              class: 'ad-studio-muted',
              text: 'Backlinks apply to page and asset paths; shared block impact is listed under affected documents.',
            })
          : backlinkRows.length
            ? el('div', { class: 'ad-studio-list', 'data-testid': 'dependency-backlinks' }, ...backlinkRows)
            : el('p', {
                class: 'ad-studio-muted',
                'data-testid': 'dependency-backlinks-empty',
                text: 'No inbound links currently point to this path.',
              })
      );

      const breakageRows = impact.affected.filter((entry) => entry.severity === 'error');
      const existingBrokenOutgoing =
        op === 'delete' || op === 'move' || op === 'rename' || op === 'navigation'
          ? getOutgoing(graph, subject).filter((edge) => edge.kind === 'broken' || edge.missing === true)
          : [];
      const brokenChildren: Array<Node | null> = [
        el('h3', { class: 'ad-studio-panel-title', text: 'Broken references' }),
        el('p', {
          class: 'ad-studio-muted',
          text:
            'Expected new breakage: ' +
            impact.summary.brokenLinks +
            ' link(s), ' +
            impact.summary.brokenImages +
            ' image(s). Existing broken or missing references on the subject: ' +
            existingBrokenOutgoing.length +
            '.',
        }),
      ];
      if (breakageRows.length) {
        brokenChildren.push(
          el(
            'div',
            { class: 'ad-studio-list' },
            ...breakageRows.map((entry) =>
              el(
                'div',
                { class: 'ad-studio-list-item' },
                el(
                  'div',
                  { class: 'ad-studio-list-main' },
                  el('span', { class: 'ad-studio-list-title', text: entry.title }),
                  el('span', { class: 'ad-studio-path', text: entry.path }),
                  ...entry.reasons.map((reason) => el('span', { class: 'ad-studio-muted', text: reason }))
                )
              )
            )
          )
        );
      }
      if (existingBrokenOutgoing.length) {
        brokenChildren.push(
          el(
            'div',
            { class: 'ad-studio-list' },
            ...existingBrokenOutgoing.map((edge) =>
              el(
                'div',
                { class: 'ad-studio-list-item' },
                el(
                  'div',
                  { class: 'ad-studio-list-main' },
                  el(
                    'div',
                    { class: 'ad-studio-row' },
                    pill(edge.kind === 'broken' ? 'broken link' : 'missing image', 'err'),
                    edge.line ? el('span', { class: 'ad-studio-muted', text: 'line ' + edge.line }) : null
                  ),
                  el('span', { class: 'ad-studio-path', text: edge.targetRaw || '(empty target)' })
                )
              )
            )
          )
        );
      }
      const brokenSection = el('div', { class: 'ad-studio-stack', 'data-testid': 'dependency-broken-references' }, ...brokenChildren);

      const infoRows: Array<[string, string]> = [
        ['Operation', operationLabel(op)],
        [
          'Subject',
          op === 'edit-shared-content'
            ? subject + ' (shared block)'
            : op === 'replace-asset'
              ? backlinkTarget + ' (asset)'
              : subject,
        ],
        ['Target input', op === 'delete' ? 'Not used' : target || 'None'],
        ['Supplied paths', impact.paths.length ? impact.paths.join(', ') : '(none)'],
        [
          'Safe',
          impact.safe
            ? 'Yes — no links or images are expected to break (links may still need rewriting where noted).'
            : 'No — broken links or images are expected.',
        ],
        ['Corpus analysed', graph.nodes.length + ' page(s), ' + graph.edges.length + ' edge(s) in the full document graph.'],
        ['Advisory only', 'This panel reads the document graph only; no files are moved, renamed, deleted or rewritten from here.'],
      ];
      const extraInfo = el(
        'dl',
        { class: 'ad-studio-kv', 'data-testid': 'dependency-extra-info' },
        ...infoRows.flatMap(([label, value]) => [el('dt', { text: label }), el('dd', { text: value })])
      );

      depImpactHost.append(
        el(
          'div',
          { class: 'ad-studio-panel', 'data-testid': 'dependency-impact-panel' },
          el('div', { class: 'ad-studio-panel-body' }, head, stats, affectedSection, backlinksSection, brokenSection, extraInfo)
        )
      );
    }

    depOperationSelect.addEventListener('change', () => {
      const op = depOperationSelect.value as DependencyOperation;
      updateDepTargetConfig(op);
      const preferred =
        op === 'replace-asset'
          ? ctx.focusAsset ?? undefined
          : op === 'edit-shared-content'
            ? undefined
            : ctx.focusPath ?? undefined;
      refreshDepSubjects(preferred);
      renderDependencyImpact();
    });
    depSubjectSelect.addEventListener('change', renderDependencyImpact);
    depTargetInput.addEventListener('input', renderDependencyImpact);

    updateDepTargetConfig('delete');
    refreshDepSubjects(ctx.focusPath ?? undefined);
    renderDependencyImpact();

    const dependencyPanel = panel(
      'Dependency impact explorer',
      [
        el('div', { class: 'ad-studio-toolbar' }, field('Operation', depOperationSelect), depSubjectField, depTargetField),
        depImpactHost,
      ],
      {
        subtitle:
          'Advisory only: estimate which documents a move, rename, delete, asset replacement, shared-content edit or navigation change affects. Page operations and link rewrites still happen in the editor or Content tools.',
        testid: 'dependency-panel',
      }
    );

    return el('div', { class: 'ad-studio-stack' }, consistencyPanel, duplicatePanel, dependencyPanel);
  }

  /* ------------------------------------------------------------ tab switch */

  function switchTab(tab: HealthTab): void {
    activeTab = tab;
    healthSearchEl = null;
    healthFilterRefs = null;
    graphRefs = null;
    depSubjectEl = null;
    for (const [id] of TAB_DEFS) {
      const tabButton = tabButtons[id];
      const selected = id === tab;
      tabButton.classList.toggle('is-active', selected);
      tabButton.setAttribute('aria-selected', selected ? 'true' : 'false');
      tabButton.tabIndex = selected ? 0 : -1;
    }
    tabPanel.setAttribute('aria-labelledby', 'health-tab-' + tab);
    if (tab === 'health') tabPanel.replaceChildren(buildHealthView());
    else if (tab === 'graph') tabPanel.replaceChildren(buildGraphView());
    else tabPanel.replaceChildren(buildConsistencyView());
  }

  /* -------------------------------------------------------------- commands */

  ctx.registerCommands([
    {
      id: 'health-focus-search',
      title: 'Health: focus issue search and filters',
      category: 'Health & graph',
      keywords: ['health', 'issue', 'search', 'filter', 'broken', 'links'],
      run: () => {
        switchTab('health');
        healthSearchEl?.focus();
      },
    },
    {
      id: 'health-show-graph',
      title: 'Health: open the documentation graph explorer',
      category: 'Health & graph',
      keywords: ['health', 'graph', 'backlinks', 'orphans', 'nodes', 'links'],
      run: () => {
        switchTab('graph');
        graphRefs?.searchInput.focus();
      },
    },
    {
      id: 'health-show-consistency',
      title: 'Health: open consistency findings',
      category: 'Health & graph',
      keywords: ['health', 'consistency', 'terminology', 'duplicate', 'paragraphs', 'version'],
      run: () => {
        switchTab('consistency');
      },
    },
    {
      id: 'health-analyze-dependencies',
      title: 'Health: analyze dependency impact',
      category: 'Health & graph',
      keywords: ['health', 'dependency', 'impact', 'move', 'rename', 'delete', 'asset', 'navigation'],
      run: () => {
        switchTab('consistency');
        depSubjectEl?.focus();
      },
    },
    {
      id: 'health-refresh',
      title: 'Health: refresh analysis from GitHub',
      category: 'Health & graph',
      keywords: ['health', 'refresh', 'reload', 'snapshot', 'graph'],
      run: () => {
        void refreshModule();
      },
    },
  ]);

  /* ----------------------------------------------------------------- mount */

  host.replaceChildren(
    el('div', { class: 'ad-studio-stack', 'data-testid': 'health-module' }, header, tabBar, tabPanel)
  );
  switchTab(activeTab);
  ctx.setStatus(
    health.summary.errors ? 'warn' : 'ok',
    'Health analysis complete: ' +
      health.summary.total +
      ' issue(s) across ' +
      health.summary.pages +
      ' page(s) · graph ' +
      graph.nodes.length +
      ' page(s), ' +
      graph.edges.length +
      ' edge(s)'
  );
}
