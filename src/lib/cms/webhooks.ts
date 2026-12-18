/*
 * GitHub webhook verification, normalization, replay protection and mapping to
 * automation contexts (Phase 13).
 *
 * Pure helpers only: nothing here performs network I/O, and this module is
 * NOT a webhook receiver. Static hosting (GitHub Pages) cannot receive
 * GitHub webhooks. See WEBHOOK_INFRASTRUCTURE_NOTE.
 */
import type { AutomationContext, AutomationIssue, AutomationTrigger } from './automation.ts';

export const WEBHOOK_INFRASTRUCTURE_NOTE =
  'This documentation site is statically hosted and cannot receive GitHub webhooks directly. ' +
  'Receiving webhooks requires a separate backend or serverless endpoint you deploy and operate. ' +
  'That receiver must verify the raw request body with verifyGitHubWebhookSignature before parsing or acting on it, ' +
  'use delivery-id replay protection, and dispatch automation through GitHub Actions or its own trusted runtime. ' +
  'The Studio only verifies, normalizes and simulates webhook events locally; it never pretends a receiver exists.';

/* -------------------------------------------------------------- signatures */

export type WebhookSignatureAlgorithm = 'sha256' | 'sha1';

/** Minimal injectable Web Crypto surface; defaults to globalThis.crypto. */
export interface WebhookCryptoProvider {
  subtle: SubtleCrypto;
}

export interface VerifyWebhookSignatureInput {
  rawBody: string | Uint8Array;
  signatureHeader: string;
  secret: string;
  algorithm?: WebhookSignatureAlgorithm;
  crypto?: WebhookCryptoProvider;
}

function resolveSubtle(provider?: WebhookCryptoProvider): SubtleCrypto | null {
  const subtle = provider?.subtle ?? globalThis.crypto?.subtle;
  return subtle ?? null;
}

function toPayloadBytes(rawBody: string | Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (typeof rawBody === 'string') return new TextEncoder().encode(rawBody);
  if (rawBody instanceof Uint8Array) return new Uint8Array(rawBody); // copy into a plain ArrayBuffer view
  return null;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function computeHmac(
  bytes: Uint8Array<ArrayBuffer>,
  secret: string,
  algorithm: WebhookSignatureAlgorithm,
  provider?: WebhookCryptoProvider
): Promise<Uint8Array | null> {
  const subtle = resolveSubtle(provider);
  if (!subtle) return null;
  const key = await subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: algorithm === 'sha256' ? 'SHA-256' : 'SHA-1' },
    false,
    ['sign']
  );
  const signature = await subtle.sign('HMAC', key, bytes);
  return new Uint8Array(signature);
}

/**
 * Compute the `sha256=<hex>` (or `sha1=<hex>`) header GitHub would send for a
 * raw request body. Useful for tests and local verification tooling.
 */
export async function signGitHubWebhookPayload(
  rawBody: string | Uint8Array,
  secret: string,
  algorithm: WebhookSignatureAlgorithm = 'sha256',
  provider?: WebhookCryptoProvider
): Promise<string> {
  if (algorithm !== 'sha256' && algorithm !== 'sha1') {
    throw new Error('Unsupported webhook signature algorithm.');
  }
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('Webhook secret must not be empty.');
  }
  const bytes = toPayloadBytes(rawBody);
  if (!bytes) throw new Error('Webhook payload must be a string or Uint8Array.');
  const signature = await computeHmac(bytes, secret, algorithm, provider);
  if (!signature) throw new Error('Web Crypto is unavailable; pass a crypto provider.');
  return algorithm + '=' + bytesToHex(signature);
}

/**
 * Verify an `X-Hub-Signature-256` (or legacy `X-Hub-Signature`) header against
 * the raw request body. Returns false for missing, malformed or mismatched
 * headers, empty secrets and unavailable Web Crypto (fail closed).
 */
export async function verifyGitHubWebhookSignature(input: VerifyWebhookSignatureInput): Promise<boolean> {
  if (!input || typeof input !== 'object') return false;
  const algorithm = input.algorithm ?? 'sha256';
  if (algorithm !== 'sha256' && algorithm !== 'sha1') return false;
  if (typeof input.signatureHeader !== 'string') return false;
  if (typeof input.secret !== 'string' || input.secret.length === 0) return false;

  const header = input.signatureHeader.trim();
  const prefix = algorithm + '=';
  if (!header.startsWith(prefix)) return false;
  const providedHex = header.slice(prefix.length);
  const expectedHexLength = algorithm === 'sha256' ? 64 : 40;
  if (providedHex.length !== expectedHexLength) return false;
  const providedBytes = hexToBytes(providedHex);
  if (!providedBytes) return false;

  const bytes = toPayloadBytes(input.rawBody);
  if (!bytes) return false;
  try {
    const expected = await computeHmac(bytes, input.secret, algorithm, input.crypto);
    if (!expected) return false;
    return constantTimeEqual(expected, providedBytes);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------- event shapes */

export type WebhookEventName = 'push' | 'pull_request' | 'workflow_run' | 'deployment_status' | 'release' | 'issues';

const WEBHOOK_EVENT_NAMES: WebhookEventName[] = [
  'push',
  'pull_request',
  'workflow_run',
  'deployment_status',
  'release',
  'issues',
];
const WEBHOOK_EVENT_SET = new Set<string>(WEBHOOK_EVENT_NAMES);

export interface WebhookEvent {
  /** Deterministic event id: derived from the delivery id, or a hash of normalized fields. */
  id: string;
  event: WebhookEventName;
  /** Payload action (e.g. "opened", "completed"); empty for a normal push. */
  action: string;
  deliveryId?: string;
  repo?: string;
  branch?: string;
  sha?: string;
  workflowName?: string;
  conclusion?: string;
  releaseTag?: string;
  prNumber?: number;
  actor?: string;
  environment?: string;
  summary: string;
  receivedAt?: string;
}

export type NormalizedWebhook = { kind: 'event'; event: WebhookEvent } | { kind: 'ignored'; reason: string };

const CONTROL_INLINE = /[\u0000-\u001F\u007F]+/g;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ACTOR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,70}(?:\[bot\])?$/;
const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const DELIVERY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined;
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(CONTROL_INLINE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
  return cleaned || undefined;
}

// Identifier helpers validate the full trimmed value; unlike display text they
// never truncate, so an overlong or malformed value is dropped rather than
// silently turned into a different valid-looking identifier.
function trimmedIdentifier(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim();
  return raw && raw.length <= max ? raw : undefined;
}

function repoFrom(value: unknown): string | undefined {
  const repo = trimmedIdentifier(value, 140);
  return repo && REPO_PATTERN.test(repo) ? repo : undefined;
}

function actorFrom(value: unknown): string | undefined {
  const actor = trimmedIdentifier(value, 80);
  return actor && ACTOR_PATTERN.test(actor) ? actor : undefined;
}

function shaFrom(value: unknown): string | undefined {
  const sha = trimmedIdentifier(value, 64);
  if (!sha || !SHA_PATTERN.test(sha) || /^0+$/.test(sha)) return undefined;
  return sha.toLowerCase();
}

function branchName(value: unknown): string | undefined {
  const branch = trimmedIdentifier(value, 200);
  if (!branch || !BRANCH_PATTERN.test(branch) || branch.includes('..') || branch.includes('//')) return undefined;
  return branch;
}

function branchFromRef(value: unknown): string | undefined {
  const ref = trimmedIdentifier(value, 250);
  if (!ref) return undefined;
  if (ref.startsWith('refs/heads/')) return branchName(ref.slice('refs/heads/'.length));
  if (ref.startsWith('refs/')) return undefined; // tags and other non-branch refs
  return branchName(ref);
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function normalizeDeliveryId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return DELIVERY_ID_PATTERN.test(id) ? id : undefined;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Normalize a GitHub webhook delivery into a small, type-safe record. Only
 * the allow-listed events are recognized; everything else is ignored with a
 * reason. Payload fields are treated as untrusted JSON, truncated and never
 * interpreted as HTML or URLs. This function never throws.
 */
export function normalizeWebhookEvent(
  eventHeader: string | null | undefined,
  payload: unknown,
  deliveryId?: string | null
): NormalizedWebhook {
  try {
    if (typeof eventHeader !== 'string' || !eventHeader.trim()) {
      return { kind: 'ignored', reason: 'Missing X-GitHub-Event header.' };
    }
    const name = eventHeader.trim().toLowerCase();
    if (!WEBHOOK_EVENT_SET.has(name)) {
      const label = cleanText(eventHeader, 60) ?? 'unknown';
      return { kind: 'ignored', reason: 'Unsupported webhook event "' + label + '".' };
    }
    if (!isPlainObject(payload)) {
      return { kind: 'ignored', reason: 'Webhook payload must be a JSON object.' };
    }

    const eventName = name as WebhookEventName;
    const delivery = normalizeDeliveryId(deliveryId);
    const repo = repoFrom(asObject(payload.repository)?.full_name);
    const actor = actorFrom(asObject(payload.sender)?.login);

    let action = '';
    let branch: string | undefined;
    let sha: string | undefined;
    let workflowName: string | undefined;
    let conclusion: string | undefined;
    let releaseTag: string | undefined;
    let prNumber: number | undefined;
    let environment: string | undefined;
    let rawSummary = '';

    if (eventName === 'push') {
      branch = branchFromRef(payload.ref);
      sha = shaFrom(payload.after) ?? shaFrom(asObject(payload.head_commit)?.id);
      if (payload.deleted === true) action = 'deleted';
      else if (payload.forced === true) action = 'forced';
      else action = '';
      const count = Array.isArray(payload.commits) ? payload.commits.length : 0;
      rawSummary = [
        'Push',
        branch ? 'to ' + branch : '',
        actor ? 'by ' + actor : '',
        count > 0 ? '(' + count + ' commit' + (count === 1 ? '' : 's') + ')' : '',
        sha ? '· ' + sha.slice(0, 7) : '',
      ]
        .filter(Boolean)
        .join(' ');
    } else if (eventName === 'pull_request') {
      const pr = asObject(payload.pull_request);
      const head = asObject(pr?.head);
      action = cleanText(payload.action, 60) ?? 'unknown';
      prNumber = positiveInt(payload.number) ?? positiveInt(pr?.number);
      branch = branchName(head?.ref);
      sha = shaFrom(head?.sha);
      const title = cleanText(pr?.title, 160);
      const merged = pr?.merged === true;
      rawSummary = [
        'Pull request',
        prNumber !== undefined ? '#' + prNumber : '',
        merged && action === 'closed' ? 'merged' : action,
        actor ? 'by ' + actor : '',
        title ? '· ' + title : '',
      ]
        .filter(Boolean)
        .join(' ');
    } else if (eventName === 'workflow_run') {
      const run = asObject(payload.workflow_run);
      action = cleanText(payload.action, 60) ?? 'unknown';
      workflowName = cleanText(run?.name, 120);
      conclusion = cleanText(run?.conclusion, 40)?.toLowerCase();
      branch = branchName(run?.head_branch);
      sha = shaFrom(run?.head_sha);
      const prsRaw = run ? run.pull_requests : undefined;
      const firstPr = Array.isArray(prsRaw) ? asObject(prsRaw[0]) : undefined;
      prNumber = positiveInt(firstPr?.number);
      rawSummary = [
        'Workflow',
        workflowName ? '"' + workflowName + '"' : '',
        action,
        conclusion ? '(' + conclusion + ')' : '',
        branch ? 'on ' + branch : '',
        actor ? 'by ' + actor : '',
      ]
        .filter(Boolean)
        .join(' ');
    } else if (eventName === 'deployment_status') {
      const status = asObject(payload.deployment_status);
      const deployment = asObject(payload.deployment);
      const state = cleanText(status?.state, 40)?.toLowerCase();
      conclusion = state;
      action = cleanText(payload.action, 60) ?? state ?? 'unknown';
      environment = cleanText(status?.environment, 80) ?? cleanText(deployment?.environment, 80);
      branch = branchFromRef(deployment?.ref);
      sha = shaFrom(deployment?.sha);
      rawSummary = [
        'Deployment' + (environment ? ' to ' + environment : '') + (state ? ': ' + state : ''),
        branch ? 'on ' + branch : '',
        actor ? 'by ' + actor : '',
        sha ? '· ' + sha.slice(0, 7) : '',
      ]
        .filter(Boolean)
        .join(' ');
    } else if (eventName === 'release') {
      const release = asObject(payload.release);
      action = cleanText(payload.action, 60) ?? 'unknown';
      releaseTag = cleanText(release?.tag_name, 100);
      sha = shaFrom(release?.target_commitish);
      rawSummary = ['Release', releaseTag ?? cleanText(release?.name, 100) ?? 'untagged', action, actor ? 'by ' + actor : '']
        .filter(Boolean)
        .join(' ');
    } else {
      // issues
      const issue = asObject(payload.issue);
      action = cleanText(payload.action, 60) ?? 'unknown';
      const issueNumber = positiveInt(issue?.number) ?? positiveInt(payload.number);
      const title = cleanText(issue?.title, 160);
      rawSummary = [
        'Issue',
        issueNumber !== undefined ? '#' + issueNumber : '',
        action,
        actor ? 'by ' + actor : '',
        title ? '· ' + title : '',
      ]
        .filter(Boolean)
        .join(' ');
    }

    const identity = [
      eventName,
      action,
      repo ?? '',
      branch ?? '',
      sha ?? '',
      workflowName ?? '',
      conclusion ?? '',
      releaseTag ?? '',
      prNumber !== undefined ? String(prNumber) : '',
      environment ?? '',
      actor ?? '',
    ].join('|');
    const id = delivery ? 'wh_' + delivery : 'wh_' + eventName + '_' + fnv1a(identity);
    const summary = cleanText(rawSummary, 320) ?? eventName + ' event';

    const event: WebhookEvent = { id, event: eventName, action, summary };
    if (delivery !== undefined) event.deliveryId = delivery;
    if (repo !== undefined) event.repo = repo;
    if (branch !== undefined) event.branch = branch;
    if (sha !== undefined) event.sha = sha;
    if (workflowName !== undefined) event.workflowName = workflowName;
    if (conclusion !== undefined) event.conclusion = conclusion;
    if (releaseTag !== undefined) event.releaseTag = releaseTag;
    if (prNumber !== undefined) event.prNumber = prNumber;
    if (actor !== undefined) event.actor = actor;
    if (environment !== undefined) event.environment = environment;
    return { kind: 'event', event };
  } catch {
    return { kind: 'ignored', reason: 'Webhook payload could not be normalized.' };
  }
}

/** Alias for callers that prefer the "classify" name. */
export const classifyGitHubWebhook = normalizeWebhookEvent;

/* ---------------------------------------------------------------- dedupe */

export const MAX_WEBHOOK_DELIVERIES = 200;

function clampDeliveryLimit(max: number): number {
  return Number.isFinite(max) ? Math.min(1000, Math.max(1, Math.floor(max))) : MAX_WEBHOOK_DELIVERIES;
}

function normalizeSeen(seenIds: readonly string[], limit: number): string[] {
  const out: string[] = [];
  if (!Array.isArray(seenIds)) return out;
  for (const raw of seenIds) {
    const id = normalizeDeliveryId(raw);
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= limit) break;
  }
  return out;
}

/** True when `deliveryId` is a valid id that already exists in the seen list. */
export function isDuplicateDelivery(seenIds: readonly string[], deliveryId: string | null | undefined): boolean {
  const id = normalizeDeliveryId(deliveryId);
  if (!id) return false;
  return Array.isArray(seenIds) && seenIds.some((seen) => normalizeDeliveryId(seen) === id);
}

/**
 * Return a new newest-first seen list with `deliveryId` recorded at the front
 * (deduplicated, capped at `max`). Missing or malformed ids leave the list
 * unchanged apart from normalization.
 */
export function recordDelivery(
  seenIds: readonly string[],
  deliveryId: string | null | undefined,
  max: number = MAX_WEBHOOK_DELIVERIES
): string[] {
  const limit = clampDeliveryLimit(max);
  const existing = normalizeSeen(seenIds, limit);
  const id = normalizeDeliveryId(deliveryId);
  if (!id) return existing;
  return [id, ...existing.filter((seen) => seen !== id)].slice(0, limit);
}

/**
 * Bounded in-memory replay guard for webhook deliveries. `accept` returns true
 * only for a new, well-formed delivery id and records it; missing or malformed
 * ids are rejected rather than silently processed without replay protection.
 */
export class WebhookDeduplicator {
  private seen: string[];
  private readonly max: number;

  constructor(seen: string[] = [], max: number = MAX_WEBHOOK_DELIVERIES) {
    this.max = clampDeliveryLimit(max);
    this.seen = normalizeSeen(seen, this.max);
  }

  isDuplicate(deliveryId: string | null | undefined): boolean {
    const id = normalizeDeliveryId(deliveryId);
    return id !== undefined && this.seen.includes(id);
  }

  accept(deliveryId: string | null | undefined): boolean {
    const id = normalizeDeliveryId(deliveryId);
    if (!id || this.seen.includes(id)) return false;
    this.seen = [id, ...this.seen].slice(0, this.max);
    return true;
  }

  values(): string[] {
    return [...this.seen];
  }

  get size(): number {
    return this.seen.length;
  }

  clear(): void {
    this.seen = [];
  }
}

/* ------------------------------------------------- webhook -> automation ctx */

const WEBHOOK_TRIGGER_MAP: Record<WebhookEventName, AutomationTrigger> = {
  push: 'push',
  pull_request: 'pull_request',
  workflow_run: 'workflow_run',
  deployment_status: 'workflow_run',
  release: 'push',
  issues: 'manual',
};

const FAILED_WORKFLOW_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
const FAILED_DEPLOYMENT_STATES = new Set(['failure', 'error']);

/**
 * Map a normalized webhook event to an automation context.
 *
 * Trigger mapping: push/release -> "push", pull_request -> "pull_request",
 * workflow_run/deployment_status -> "workflow_run", issues -> "manual".
 * The context `event` label is the conclusion/state for pipeline events when
 * present, the payload action for pull_request/issues, and the event name for
 * push/release. Failed workflow runs and failed deployments add a
 * `failed-build` error issue.
 */
export function webhookToAutomationContext(event: WebhookEvent): AutomationContext {
  const trigger = WEBHOOK_TRIGGER_MAP[event.event] ?? 'manual';
  const context: AutomationContext = { trigger };
  if (event.branch) context.branch = event.branch;
  if (event.workflowName) context.workflowName = event.workflowName;

  let label: string;
  if (event.event === 'workflow_run' || event.event === 'deployment_status') {
    label = event.conclusion || event.action || event.event;
  } else if (event.event === 'pull_request' || event.event === 'issues') {
    label = event.action || event.event;
  } else {
    label = event.event;
  }
  context.event = label;

  const issues: AutomationIssue[] = [];
  if (event.event === 'workflow_run') {
    const conclusion = event.conclusion?.toLowerCase();
    if (conclusion && FAILED_WORKFLOW_CONCLUSIONS.has(conclusion)) {
      issues.push({
        severity: 'error',
        code: 'failed-build',
        message:
          'Workflow "' +
          (event.workflowName ?? 'workflow') +
          '" concluded with ' +
          event.conclusion +
          (event.branch ? ' on ' + event.branch : '') +
          '.',
      });
    }
  } else if (event.event === 'deployment_status') {
    const state = event.conclusion ?? event.action;
    context.deploymentState = state;
    const normalized = state?.toLowerCase();
    if (normalized && FAILED_DEPLOYMENT_STATES.has(normalized)) {
      issues.push({
        severity: 'error',
        code: 'failed-build',
        message:
          'Deployment' +
          (event.environment ? ' to ' + event.environment : '') +
          ' reported ' +
          state +
          (event.branch ? ' on ' + event.branch : '') +
          '.',
      });
    }
  }
  if (issues.length > 0) context.issues = issues;
  return context;
}

/** Convenience alias returning the automation trigger context for a webhook event. */
export function webhookTriggerEvent(event: WebhookEvent): AutomationContext {
  return webhookToAutomationContext(event);
}
