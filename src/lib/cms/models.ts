/*
 * Shared domain models for the documentation CMS studio (Phases 6-16).
 *
 * These types are deliberately plain data. GitHub remains the source of truth
 * for documents, assets, revisions and repository-backed CMS configuration;
 * browser-local storage is limited to drafts and UI preferences.
 */

export const CMS_DIR = '.docs-cms';

export const CMS_PATHS = {
  dir: CMS_DIR,
  templates: CMS_DIR + '/templates.json',
  snippets: CMS_DIR + '/snippets.json',
  blocks: CMS_DIR + '/blocks.json',
  folders: CMS_DIR + '/folders.json',
  redirects: CMS_DIR + '/redirects.json',
  automation: CMS_DIR + '/automation.json',
  automationRuns: CMS_DIR + '/automation-runs.json',
  schedule: CMS_DIR + '/schedule.json',
  collaboration: CMS_DIR + '/collaboration.json',
  activity: CMS_DIR + '/activity.json',
  settings: CMS_DIR + '/settings.json',
} as const;

/* ----------------------------------------------------------- identity/roles */

export type CmsRole = 'owner' | 'administrator' | 'editor' | 'reviewer' | 'viewer';

export const CMS_ROLES: CmsRole[] = ['owner', 'administrator', 'editor', 'reviewer', 'viewer'];

export type CmsPermission =
  | 'view'
  | 'create'
  | 'edit'
  | 'delete'
  | 'restore'
  | 'publish'
  | 'approve'
  | 'manage_assets'
  | 'manage_templates'
  | 'manage_users'
  | 'manage_config';

export interface CmsMember {
  login: string;
  name?: string;
  role: CmsRole;
  addedAt: string;
  addedBy?: string;
}

export interface CollaborationData {
  version: 1;
  ownerLogin?: string;
  defaultRole?: CmsRole;
  members: CmsMember[];
  reviews: ReviewRequest[];
  comments: DocumentComment[];
}

export type ReviewStatus = 'open' | 'approved' | 'rejected' | 'changes_requested' | 'closed';
export type ReviewDecisionValue = 'approved' | 'rejected' | 'changes_requested' | 'commented';

export interface ReviewDecision {
  reviewer: string;
  decision: ReviewDecisionValue;
  note: string;
  at: string;
}

export interface ReviewRequest {
  id: string;
  path: string;
  title: string;
  summary: string;
  author: string;
  status: ReviewStatus;
  createdAt: string;
  updatedAt: string;
  baseSha?: string | null;
  commitSha?: string;
  reviewers: string[];
  decisions: ReviewDecision[];
}

export interface DocumentCommentReply {
  id: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface DocumentComment {
  id: string;
  path: string;
  revisionSha?: string;
  heading?: string;
  section?: string;
  body: string;
  author: string;
  createdAt: string;
  resolved: boolean;
  resolvedBy?: string;
  resolvedAt?: string;
  replies: DocumentCommentReply[];
}

export type ActivityType =
  | 'document.created'
  | 'document.edited'
  | 'document.deleted'
  | 'document.restored'
  | 'asset.uploaded'
  | 'asset.replaced'
  | 'asset.deleted'
  | 'asset.restored'
  | 'project.settings_changed'
  | 'review.created'
  | 'review.approved'
  | 'review.rejected'
  | 'review.changes_requested'
  | 'comment.created'
  | 'comment.resolved'
  | 'template.saved'
  | 'template.deleted'
  | 'snippet.saved'
  | 'snippet.deleted'
  | 'block.saved'
  | 'block.deleted'
  | 'redirect.saved'
  | 'deployment.published'
  | 'permission.changed'
  | 'automation.executed'
  | 'schedule.queued'
  | 'import.completed'
  | 'export.generated'
  | 'restore.completed';

export interface ActivityEvent {
  id: string;
  type: ActivityType;
  actor: string;
  at: string;
  summary: string;
  targetPath?: string;
  commitSha?: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface ActivityData {
  version: 1;
  events: ActivityEvent[];
}

export const MAX_ACTIVITY_EVENTS = 250;

/* ------------------------------------------------------------- content cms */

export interface CmsTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  /** Starlight-compatible frontmatter defaults (title is filled from the page title at use time). */
  frontmatter: Record<string, unknown>;
  body: string;
  builtin?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface TemplatesData {
  version: 1;
  templates: CmsTemplate[];
}

export interface CmsSnippet {
  id: string;
  name: string;
  description: string;
  category: string;
  language: string;
  content: string;
  tags: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface SnippetsData {
  version: 1;
  snippets: CmsSnippet[];
}

export interface ReusableBlock {
  id: string;
  name: string;
  description: string;
  /** Markdown body merged into pages that reference this block at build time. */
  content: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface BlocksData {
  version: 1;
  blocks: ReusableBlock[];
  /** Page paths that explicitly reference blocks; derived references are also scanned from content. */
  references?: Record<string, string[]>;
}

export interface FolderMetadata {
  /** Repository-relative folder path, e.g. src/content/docs/voxelworld/guides. */
  path: string;
  description: string;
  defaultTemplateId?: string;
  order?: number | null;
  updatedAt: string;
  updatedBy?: string;
}

export interface FoldersData {
  version: 1;
  folders: FolderMetadata[];
}

/* -------------------------------------------------------------------- seo */

export interface SeoFields {
  title: string;
  description: string;
  canonicalUrl: string;
  ogTitle: string;
  ogDescription: string;
  ogImage: string;
  robots: string;
  twitterCard: string;
  twitterTitle: string;
  twitterDescription: string;
  twitterImage: string;
}

export type SeoSeverity = 'error' | 'warning' | 'recommendation';

export interface SeoIssue {
  severity: SeoSeverity;
  code: string;
  message: string;
  path?: string;
}

export interface SeoInspection {
  path: string;
  fields: SeoFields;
  issues: SeoIssue[];
}

export interface RedirectRule {
  id: string;
  source: string;
  destination: string;
  /** Intended status code; GitHub Pages output is a static HTML redirect page, not an HTTP redirect. */
  status: 301 | 302 | 307 | 308;
  enabled: boolean;
  note?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface RedirectsData {
  version: 1;
  redirects: RedirectRule[];
}

/* --------------------------------------------------------------- publishing */

export type PublishingState =
  | 'local-draft'
  | 'saved-draft'
  | 'committed'
  | 'build-pending'
  | 'building'
  | 'build-success'
  | 'build-failed'
  | 'published'
  | 'archived'
  | 'unknown';

export interface WorkflowRunInfo {
  id: number;
  name: string;
  workflowId?: number;
  runNumber: number;
  event: string;
  status: string;
  conclusion: string | null;
  branch: string;
  headSha: string;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
  displayTitle?: string;
}

export interface WorkflowJobStep {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export interface WorkflowJobInfo {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  htmlUrl: string;
  steps: WorkflowJobStep[];
}

export interface WorkflowInfo {
  id: number;
  name: string;
  path: string;
  state: string;
  htmlUrl?: string;
}

export interface DeploymentStatusInfo {
  id: number;
  state: string;
  description: string;
  environmentUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentInfo {
  id: number;
  environment: string;
  ref: string;
  sha: string;
  creator: string;
  createdAt: string;
  updatedAt: string;
  description: string;
  latestState: string;
  latestDescription: string;
  environmentUrl: string;
  statuses: DeploymentStatusInfo[];
}

export interface PagesBuildInfo {
  status: string;
  errorMessage: string;
  commit: string;
  createdAt: string;
  updatedAt: string;
  duration: number;
  url?: string;
}

export interface ScheduleEntry {
  id: string;
  path: string;
  content: string;
  message: string;
  publishAt: string;
  createdBy: string;
  createdAt: string;
  /** Blob SHA the page had when scheduled; null for a new page. */
  expectedSha?: string | null;
  /** Last runner error (for example a concurrent edit collision); the entry is kept. */
  lastError?: string;
  attempts?: number;
}

export interface ScheduleData {
  version: 1;
  entries: ScheduleEntry[];
}

export interface PreviewInfo {
  number: number;
  title: string;
  branch: string;
  sha: string;
  state: string;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
  previewUrl?: string;
}

/* --------------------------------------------------------------- analytics */

export type AnalyticsProviderId = 'plausible' | 'umami' | 'ga4';

export interface AnalyticsConfig {
  provider: AnalyticsProviderId | '';
  /** Plausible domain, Umami website id or GA4 property id. */
  siteId: string;
  /** Optional API base URL (required for self-hosted Umami/Plausible proxies). */
  endpoint?: string;
  /** Non-secret flag stored in repo settings; credentials stay in browser session storage. */
  configured?: boolean;
}

export interface AnalyticsRow {
  label: string;
  value: number;
  secondary?: string;
}

export interface AnalyticsTrendPoint {
  date: string;
  pageviews: number;
  visitors?: number;
}

export interface AnalyticsSnapshot {
  provider: AnalyticsProviderId | '';
  configured: boolean;
  status: 'ok' | 'unconfigured' | 'permission' | 'error';
  message: string;
  range: { from: string; to: string };
  timezone?: string;
  pageviews?: number;
  visitors?: number;
  bounceRate?: number;
  durationSeconds?: number;
  topPages: AnalyticsRow[];
  sources: AnalyticsRow[];
  devices: AnalyticsRow[];
  countries: AnalyticsRow[];
  queries: AnalyticsRow[];
  trend: AnalyticsTrendPoint[];
  fetchedAt: string;
  capabilities: string[];
}

export interface AnalyticsCredentials {
  token: string;
  endpoint?: string;
  siteId?: string;
}

/* ---------------------------------------------------------------- cms store */

export interface CmsSettings {
  version: 1;
  analytics: AnalyticsConfig;
  workspace?: {
    defaultProject?: string;
  };
}

/* ---------------------------------------------------------------- search/ui */

export interface SearchDoc {
  id: string;
  kind: 'page' | 'asset' | 'template' | 'snippet' | 'block' | 'comment' | 'review' | 'activity' | 'redirect' | 'revision';
  title: string;
  subtitle: string;
  path?: string;
  project?: string;
  category?: string;
  status?: string;
  updatedAt?: string;
  health?: 'healthy' | 'issues';
  text: string;
}

export interface SearchFilters {
  kinds?: SearchDoc['kind'][];
  project?: string;
  folder?: string;
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  health?: 'healthy' | 'issues';
}

export interface SearchResult {
  doc: SearchDoc;
  score: number;
  snippet: string;
  matches: number;
}

export interface WorkspacePreferences {
  density: 'comfortable' | 'compact';
  fontSize: 'small' | 'medium' | 'large';
  editorWidth: 'narrow' | 'wide';
  defaultEditorMode: 'edit' | 'source' | 'preview';
  editorFontSize: 'small' | 'medium' | 'large';
  dashboardWidgets: string[];
  hiddenWidgets: string[];
  recentDocuments: string[];
  recentCommands: string[];
  sidebarCollapsed: boolean;
}

export const DEFAULT_WORKSPACE_PREFERENCES: WorkspacePreferences = {
  density: 'comfortable',
  fontSize: 'medium',
  editorWidth: 'wide',
  defaultEditorMode: 'edit',
  editorFontSize: 'medium',
  dashboardWidgets: [
    'publishing',
    'health',
    'recent-documents',
    'reviews',
    'drafts',
    'analytics',
    'assets',
    'activity',
    'projects',
  ],
  hiddenWidgets: [],
  recentDocuments: [],
  recentCommands: [],
  sidebarCollapsed: false,
};

export interface CommandItem {
  id: string;
  title: string;
  category: string;
  keywords: string[];
  shortcut?: string;
  /** Optional permission gate; the palette hides commands the current role cannot run. */
  permission?: CmsPermission;
  run: () => void | Promise<void>;
}
