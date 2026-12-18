/*
 * Studio module contract.
 *
 * The Studio is the project-scoped workspace for Phases 6-16 (history,
 * publishing, content tools, intelligence, SEO, insights, collaboration,
 * automation, portability and preferences). Each module receives the same
 * context from the admin shell and renders into its own host element; shared
 * GitHub mutations still go through CmsStore / commitPrepared so branch-head
 * and file-SHA protections are never bypassed.
 */
import type { GitHubClient } from '../../../lib/editor/github.ts';
import type {
  ActivityType,
  CmsPermission,
  CmsRole,
  CommandItem,
  WorkspacePreferences,
} from '../../../lib/cms/models.ts';

export type StudioModuleId =
  | 'overview'
  | 'history'
  | 'publishing'
  | 'content'
  | 'health'
  | 'seo'
  | 'insights'
  | 'collaboration'
  | 'automation'
  | 'portability'
  | 'preferences';

export interface StudioModuleDef {
  id: StudioModuleId;
  label: string;
  group: 'Workspace' | 'Content' | 'Publishing' | 'Quality' | 'Insights' | 'Automation' | 'Administration';
  description: string;
  permission?: CmsPermission;
}

export const STUDIO_MODULES: StudioModuleDef[] = [
  { id: 'overview', label: 'Overview', group: 'Workspace', description: 'Project status, health, publishing and recent activity.' },
  { id: 'history', label: 'History', group: 'Workspace', description: 'Revision history, comparisons, restore and deleted-content recovery.' },
  { id: 'publishing', label: 'Publishing', group: 'Publishing', description: 'Workflow runs, deployments, previews and scheduled publishing.' },
  { id: 'content', label: 'Content', group: 'Content', description: 'Templates, snippets, reusable blocks and folder metadata.' },
  { id: 'health', label: 'Health & graph', group: 'Quality', description: 'Documentation graph, backlinks, health checks and consistency.' },
  { id: 'seo', label: 'SEO & discoverability', group: 'Quality', description: 'Metadata editor, SEO checks, redirects, sitemap and navigation.' },
  { id: 'insights', label: 'Insights', group: 'Insights', description: 'Documentation statistics, analytics providers and report exports.' },
  { id: 'collaboration', label: 'Collaboration', group: 'Administration', description: 'Roles, review requests, comments and activity log.' },
  { id: 'automation', label: 'Automation', group: 'Automation', description: 'Rules, scheduled workflow runs, webhooks and execution history.' },
  { id: 'portability', label: 'Import & export', group: 'Workspace', description: 'Migration assistant, exports, backups and archive validation.' },
  { id: 'preferences', label: 'Workspace', group: 'Administration', description: 'Dashboard widgets, editor defaults, density and shortcuts.' },
];

export interface StudioConfig {
  repo: string;
  branch: string;
  contentRoot: string;
  projectsFile: string;
  presetsFile: string;
  siteBase: string;
}

export interface StudioProject {
  slug: string;
  name: string;
  description?: string;
  accent?: string;
  accentLight?: string;
  order?: number;
  pages?: number;
}

export interface StudioPageEntry {
  path: string;
  name: string;
  sha: string;
}

export interface StudioSnapshot {
  loadedAt: string;
  pages: Array<{ path: string; text: string; sha: string }>;
  imagePaths: string[];
  /** Repository-relative image paths mapped to their latest blob sha when available. */
  images: Array<{ path: string; sha: string }>;
  headSha: string;
}

export interface StudioConfirmOptions {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface StudioActivityInput {
  type: ActivityType;
  summary: string;
  targetPath?: string;
  commitSha?: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface StudioContext {
  readonly client: GitHubClient;
  readonly config: StudioConfig;
  readonly project: StudioProject | null;
  readonly projects: StudioProject[];
  /** Authenticated GitHub login (or 'token-owner' when /user is unavailable). */
  readonly actor: string;
  readonly role: CmsRole;
  can(permission: CmsPermission): boolean;
  toast(kind: 'ok' | 'warn' | 'err' | 'idle', title: string, message?: string, href?: string): void;
  setStatus(kind: 'idle' | 'ok' | 'warn' | 'err', text: string, href?: string): void;
  confirm(options: StudioConfirmOptions): Promise<boolean>;
  /** Open a page in the editor (guards unsaved editor changes if any). */
  openPage(path: string): Promise<void>;
  /** Open another studio module with optional focus target. */
  openModule(id: StudioModuleId, options?: { path?: string; assetPath?: string }): Promise<void>;
  /** Reload project pages in the admin shell after a mutation. */
  reloadPages(): Promise<void>;
  /** Re-open the current module with fresh data. */
  refresh(): Promise<void>;
  /** Best-effort activity event stored in `.docs-cms/activity.json`. */
  logActivity(event: StudioActivityInput): Promise<void>;
  /** Cached repository snapshot (invalidated after mutations). */
  getSnapshot(force?: boolean): Promise<StudioSnapshot>;
  /** Invalidate snapshot/pages after repository changes and refresh the rail. */
  repositoryChanged(): Promise<void>;
  readonly preferences: WorkspacePreferences;
  savePreferences(next: WorkspacePreferences): void;
  /** Register module-specific commands for the global command palette while the module is mounted. */
  registerCommands(commands: CommandItem[]): void;
  /** Focus target passed by editor/dashboard links (page path / asset path). */
  readonly focusPath: string | null;
  readonly focusAsset: string | null;
  /** Open the built app root URL for sitemap/navigation inspection. */
  readonly siteUrl: string;
  readonly actionsUrl: string;
  readonly repoUrl: string;
}

export type StudioModuleRenderer = (host: HTMLElement, ctx: StudioContext) => void | Promise<void>;
