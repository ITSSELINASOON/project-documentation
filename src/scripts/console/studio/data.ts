/*
 * Shared repository data access for Studio modules.
 *
 * All `.docs-cms/*.json` reads go through CmsStore (which pins branch heads
 * and expected blob SHAs for writes). Helpers here only read; mutations use
 * CmsStore.writeJson/updateJson or commitPrepared directly in the module so the
 * expectedSha from the displayed read can be passed through.
 */
import type { StudioContext } from './types.ts';
import { GitHubError } from '../../../lib/editor/github.ts';
import { CmsStore, type JsonRead } from '../../../lib/cms/store.ts';
import {
  CMS_PATHS,
  type ActivityData,
  type BlocksData,
  type CmsPermission,
  type CmsSettings,
  type CollaborationData,
  type FoldersData,
  type RedirectsData,
  type ScheduleData,
  type SnippetsData,
  type TemplatesData,
} from '../../../lib/cms/models.ts';
import { DEFAULT_COLLABORATION, validateCollaborationData } from '../../../lib/cms/permissions.ts';
import { ACTIONS_URL, REPO_URL, SITE } from '../../../../site.config.mjs';
import {
  validateBlocksData,
  validateFoldersData,
  validateSnippetsData,
  validateTemplatesData,
} from '../../../lib/cms/content.ts';
import { validateRedirectsData } from '../../../lib/cms/redirects.ts';
import { validateScheduleData } from '../../../lib/cms/schedule.ts';
import { validateActivityData } from '../../../lib/cms/activity.ts';

export const settingsFallback: CmsSettings = { version: 1, analytics: { provider: '', siteId: '' } };

export function createStore(ctx: StudioContext): CmsStore {
  return new CmsStore(ctx.client);
}

/** Human-readable error text without ever exposing credentials. */
export function studioErrorMessage(error: unknown, scope: string): string {
  if (error instanceof GitHubError) {
    switch (error.kind) {
      case 'forbidden':
        return scope + ' requires GitHub permissions this token does not have. ' + error.message;
      case 'auth':
        return scope + ' failed because the GitHub token is no longer valid. Sign out and connect again.';
      case 'rate_limit':
        return scope + ': GitHub rate limit reached. Wait a moment and try again.';
      case 'network':
        return scope + ': could not reach GitHub. Check your connection and retry.';
      case 'not_found':
        return scope + ': the requested file or resource was not found on GitHub.';
      case 'conflict':
        return error.message || scope + ': the repository changed concurrently. Refresh and try again.';
      default:
        return error.message || scope + ' failed.';
    }
  }
  return error instanceof Error && error.message ? error.message : scope + ' failed: ' + String(error);
}

export async function safeCall<T>(promise: Promise<T>, scope: string): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error: studioErrorMessage(error, scope) };
  }
}

export function permissionIssue(ctx: StudioContext, permission: CmsPermission): string | null {
  return ctx.can(permission) ? null : permissionDeniedMessage(ctx, permission);
}

export function permissionDeniedMessage(ctx: StudioContext, permission: CmsPermission): string {
  return (
    'Your workspace role (' +
    ctx.role +
    ') does not include the “' +
    permission +
    '” permission. Workspace roles are advisory workflow guards in this static deployment; GitHub repository permissions on the token remain the authoritative write boundary.'
  );
}

/** Throw a readable error when the current workspace role lacks a permission. */
export function assertPermission(ctx: StudioContext, permission: CmsPermission): void {
  if (ctx.can(permission)) return;
  throw new Error(permissionDeniedMessage(ctx, permission));
}

/* ------------------------------------------------------------- cms readers */

export function readCollaboration(ctx: StudioContext): Promise<JsonRead<CollaborationData>> {
  return createStore(ctx).readJson(CMS_PATHS.collaboration, DEFAULT_COLLABORATION, validateCollaborationData);
}

export function readTemplates(ctx: StudioContext): Promise<JsonRead<TemplatesData>> {
  return createStore(ctx).readJson(CMS_PATHS.templates, { version: 1, templates: [] }, validateTemplatesData);
}

export function readSnippets(ctx: StudioContext): Promise<JsonRead<SnippetsData>> {
  return createStore(ctx).readJson(CMS_PATHS.snippets, { version: 1, snippets: [] }, validateSnippetsData);
}

export function readBlocks(ctx: StudioContext): Promise<JsonRead<BlocksData>> {
  return createStore(ctx).readJson(CMS_PATHS.blocks, { version: 1, blocks: [] }, validateBlocksData);
}

export function readFolders(ctx: StudioContext): Promise<JsonRead<FoldersData>> {
  return createStore(ctx).readJson(CMS_PATHS.folders, { version: 1, folders: [] }, validateFoldersData);
}

export function readRedirects(ctx: StudioContext): Promise<JsonRead<RedirectsData>> {
  return createStore(ctx).readJson(CMS_PATHS.redirects, { version: 1, redirects: [] }, validateRedirectsData);
}

export function readSchedule(ctx: StudioContext): Promise<JsonRead<ScheduleData>> {
  return createStore(ctx).readJson(CMS_PATHS.schedule, { version: 1, entries: [] }, validateScheduleData);
}

export function readSettings(ctx: StudioContext): Promise<JsonRead<CmsSettings>> {
  return createStore(ctx).readJson(CMS_PATHS.settings, settingsFallback, validateSettings);
}

function validateSettings(value: unknown): CmsSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Settings must be a JSON object.');
  const record = value as Record<string, unknown>;
  if (record.version !== 1) throw new Error('Settings has an unsupported version.');
  const analytics = record.analytics && typeof record.analytics === 'object' ? (record.analytics as Record<string, unknown>) : {};
  const provider = ['', 'plausible', 'umami', 'ga4'].includes(String(analytics.provider)) ? String(analytics.provider) : '';
  const siteId = typeof analytics.siteId === 'string' ? analytics.siteId.trim().slice(0, 200) : '';
  const endpoint = typeof analytics.endpoint === 'string' ? analytics.endpoint.trim().slice(0, 300) : undefined;
  return {
    version: 1,
    analytics: {
      provider: provider as CmsSettings['analytics']['provider'],
      siteId,
      ...(endpoint ? { endpoint } : {}),
      ...(typeof analytics.configured === 'boolean' ? { configured: analytics.configured } : {}),
    },
    ...(record.workspace && typeof record.workspace === 'object' ? { workspace: record.workspace as CmsSettings['workspace'] } : {}),
  };
}

export function readActivity(ctx: StudioContext): Promise<JsonRead<ActivityData>> {
  return createStore(ctx).readJson(CMS_PATHS.activity, { version: 1, events: [] }, validateActivityData);
}

export function studioLinks(): { siteUrl: string; actionsUrl: string; repoUrl: string } {
  return { siteUrl: SITE, actionsUrl: ACTIONS_URL, repoUrl: REPO_URL };
}
