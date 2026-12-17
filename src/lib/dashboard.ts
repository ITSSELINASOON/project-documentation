/*
 * Pure dashboard model.
 *
 * Every number the console shows on the overview is derived here from a
 * snapshot of repository files and the GitHub commits API response. There is
 * no scoring, no estimated traffic and no invented deploy state: if a value is
 * not in the inputs it is not on the dashboard.
 */
import type { CommitSummary } from './editor/github.ts';
import { liveUrlForPage, parsePage } from './editor/page.ts';
import type { EditorDocument } from './editor/types.ts';
import { MARK } from './editor/types.ts';
import { compactUrl, isProtocolRelative, schemeOf } from './editor/url-policy.ts';
import { countWords, validatePage, walkNodes } from './editor/validation.ts';
import { safeAccent } from './project-meta.ts';

export interface DashboardProjectInput {
  slug: string;
  name: string;
  accent?: string;
}

export interface DashboardPageInput {
  path: string;
  text: string;
}

export interface DashboardInput {
  contentRoot: string;
  siteBase: string;
  projects: DashboardProjectInput[];
  pages: DashboardPageInput[];
  imagePaths: string[];
  recentCommits: CommitSummary[];
}

export interface DashboardProjectSummary {
  slug: string;
  name: string;
  accent: string;
  pages: number;
  words: number;
  errors: number;
  warnings: number;
}

export type DashboardIssueArea = 'parse' | 'meta' | 'content' | 'link';

export interface DashboardIssue {
  path: string;
  level: 'error' | 'warning';
  area: DashboardIssueArea;
  message: string;
}

export interface DashboardHealth {
  errors: number;
  warnings: number;
  issues: DashboardIssue[];
}

export interface DashboardModel {
  totals: {
    projects: number;
    pages: number;
    words: number;
    images: number;
  };
  projects: DashboardProjectSummary[];
  health: DashboardHealth;
  lastCommit: CommitSummary | null;
  recentCommits: CommitSummary[];
}

function contentRelative(pagePath: string, contentRoot: string): string {
  const prefix = contentRoot.replace(/\/$/, '') + '/';
  return pagePath.startsWith(prefix) ? pagePath.slice(prefix.length) : pagePath;
}

function projectSlugFor(pagePath: string, contentRoot: string): string | null {
  const rel = contentRelative(pagePath, contentRoot);
  const slash = rel.indexOf('/');
  return slash > 0 ? rel.slice(0, slash) : null;
}

function documentRoute(pagePath: string, contentRoot: string): string {
  const route = liveUrlForPage(pagePath, contentRoot, '');
  return route.startsWith('/') ? route : '/' + route;
}

function routeSetFor(pages: DashboardPageInput[], contentRoot: string): Set<string> {
  const routes = new Set<string>();
  for (const page of pages) routes.add(documentRoute(page.path, contentRoot));
  return routes;
}

function collectLinkHrefs(document: EditorDocument): string[] {
  const hrefs: string[] = [];
  walkNodes(document.content ?? [], (node) => {
    for (const mark of node.marks ?? []) {
      if (mark.type !== MARK.link) continue;
      const href = mark.attrs?.href;
      if (typeof href === 'string') hrefs.push(href);
    }
  });
  return hrefs;
}

/**
 * Resolve a relative or root-relative link to the content-relative route an
 * internal page would have, or null when the link is external, an asset, or a
 * fragment-only link.
 */
export function resolveInternalRoute(
  href: string,
  fromRoute: string,
  siteBase: string
): string | null {
  const compact = compactUrl(href);
  if (!compact) return null;
  if (schemeOf(compact)) return null;
  if (isProtocolRelative(compact) || compact.startsWith('\\')) return null;
  if (compact.startsWith('#') || compact.startsWith('?')) return null;

  let url: URL;
  try {
    url = new URL(href.trim(), 'https://docs.invalid' + (fromRoute.startsWith('/') ? fromRoute : '/' + fromRoute));
  } catch {
    return null;
  }
  if (url.origin !== 'https://docs.invalid') return null;
  let path = url.pathname;
  if (!path.startsWith('/')) path = '/' + path;
  const base = siteBase.replace(/\/$/, '');
  if (base && (path === base || path.startsWith(base + '/'))) {
    path = path.slice(base.length) || '/';
  }
  const lastSegment = path.slice(path.lastIndexOf('/') + 1);
  if (lastSegment.includes('.')) return null; // a file/asset link, not a page route
  if (!path.endsWith('/')) path += '/';
  return path;
}

interface PageAnalysis {
  words: number;
  issues: Array<{ level: 'error' | 'warning'; area: DashboardIssueArea; message: string }>;
}

function analysePage(
  page: DashboardPageInput,
  contentRoot: string,
  siteBase: string,
  routes: Set<string>
): PageAnalysis {
  const issues: PageAnalysis['issues'] = [];
  const seen = new Set<string>();
  const add = (level: 'error' | 'warning', area: DashboardIssueArea, message: string): void => {
    const key = level + '\u0000' + message;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ level, area, message });
  };

  let snapshot;
  try {
    snapshot = parsePage(page.text);
  } catch (err) {
    const detail = err instanceof Error && err.message ? err.message : String(err);
    add('error', 'parse', 'Could not parse the page: ' + detail);
    return { words: 0, issues };
  }

  for (const issue of validatePage(snapshot.document, snapshot.meta)) {
    add(issue.level === 'error' ? 'error' : 'warning', 'content', issue.message);
  }
  if (!snapshot.meta.description.trim()) {
    add('warning', 'meta', 'The page has no description.');
  }

  const fromRoute = documentRoute(page.path, contentRoot);
  const linkSeen = new Set<string>();
  for (const href of collectLinkHrefs(snapshot.document)) {
    const target = resolveInternalRoute(href, fromRoute, siteBase);
    if (!target) continue;
    if (routes.has(target)) continue;
    const message = 'Internal link points to a page that does not exist: ' + href.trim();
    if (linkSeen.has(message)) continue;
    linkSeen.add(message);
    add('error', 'link', message);
  }

  return { words: countWords(snapshot.document), issues };
}

export function buildDashboardModel(input: DashboardInput): DashboardModel {
  const contentRoot = input.contentRoot;
  const pages = [...input.pages].sort((a, b) => a.path.localeCompare(b.path));
  const routes = routeSetFor(pages, contentRoot);

  const projectMap = new Map<string, DashboardProjectSummary>();
  for (const project of input.projects) {
    projectMap.set(project.slug, {
      slug: project.slug,
      name: project.name,
      accent: safeAccent(project.accent),
      pages: 0,
      words: 0,
      errors: 0,
      warnings: 0,
    });
  }

  const issues: DashboardIssue[] = [];
  let totalWords = 0;

  for (const page of pages) {
    const displayPath = contentRelative(page.path, contentRoot);
    const analysis = analysePage(page, contentRoot, input.siteBase, routes);
    totalWords += analysis.words;
    const slug = projectSlugFor(page.path, contentRoot);
    const summary = slug ? projectMap.get(slug) : undefined;
    if (summary) {
      summary.pages += 1;
      summary.words += analysis.words;
    }
    for (const issue of analysis.issues) {
      issues.push({ path: displayPath, level: issue.level, area: issue.area, message: issue.message });
      if (summary) {
        if (issue.level === 'error') summary.errors += 1;
        else summary.warnings += 1;
      }
    }
  }

  issues.sort((a, b) => {
    if (a.level !== b.level) return a.level === 'error' ? -1 : 1;
    return a.path.localeCompare(b.path) || a.message.localeCompare(b.message);
  });

  const errors = issues.filter((issue) => issue.level === 'error').length;
  const warnings = issues.length - errors;
  const commits = [...input.recentCommits];

  return {
    totals: {
      projects: projectMap.size,
      pages: pages.length,
      words: totalWords,
      images: new Set(input.imagePaths).size,
    },
    projects: [...projectMap.values()],
    health: {
      errors,
      warnings,
      issues,
    },
    lastCommit: commits[0] ?? null,
    recentCommits: commits,
  };
}
