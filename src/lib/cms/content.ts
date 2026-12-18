/*
 * Content CMS helpers (Phases 8 and 14, content half).
 *
 * Built-in page templates, snippets, reusable blocks and folder metadata are
 * plain data plus pure functions so the console UI, the Astro build hook and
 * Node tests all share one implementation. Custom templates, snippets, blocks
 * and folder metadata live in `.docs-cms/*.json`; built-in templates are never
 * persisted and are merged in at read time.
 */
import { stringify } from 'yaml';
import type {
  BlocksData,
  CmsSnippet,
  CmsTemplate,
  FolderMetadata,
  FoldersData,
  ReusableBlock,
  SnippetsData,
  TemplatesData,
} from './models.ts';
import { validateEnvelope } from './store.ts';
import { joinPage } from '../editor/frontmatter.ts';
import { parseBody } from '../editor/parse.ts';
import type { DocNode, Mark } from '../editor/types.ts';
import { safeImageSrc, safeLinkHref } from '../editor/url-policy.ts';

const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const DANGEROUS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/* ------------------------------------------------------------- built-ins */

function lines(...rows: string[]): string {
  return rows.join('\n') + '\n';
}

const API_REFERENCE_BODY = lines(
  '## Overview',
  '',
  'Describe what this API does, who it is for, and which version introduced it.',
  '',
  ':::note[Before you start]',
  'List the required version, dependencies or setup steps the reader needs first.',
  ':::',
  '',
  '## Import',
  '',
  '```ts',
  "import { example } from './example';",
  '```',
  '',
  '## Syntax',
  '',
  '| Name | Type | Required | Description |',
  '| --- | --- | --- | --- |',
  '| `option` | `string` | No | Describe what this option controls. |',
  '',
  '## Parameters',
  '',
  '| Parameter | Type | Default | Description |',
  '| --- | --- | --- | --- |',
  '| `name` | `string` | none | Explain the accepted values and any limits. |',
  '',
  '## Returns',
  '',
  'Describe the return value, its type and what it contains.',
  '',
  '## Example',
  '',
  '```ts',
  "const result = example({ option: 'value' });",
  '```',
  '',
  '## Errors and limits',
  '',
  '- `ERROR_CODE`: Explain when the error is raised and how to recover from it.',
  '- Note any rate limits, size limits or performance considerations.',
  '',
  '## Related',
  '',
  '- Link to a related guide.',
  '- Link to a related reference.'
);

const TUTORIAL_BODY = lines(
  '## What you will build',
  '',
  'Describe the finished result in two or three sentences and show what the reader will have at the end.',
  '',
  '## Prerequisites',
  '',
  '- [ ] Required tool, account or access',
  '- [ ] Previous guide completed',
  '- [ ] Estimated time: 15 minutes',
  '',
  '## Step 1: Prepare the workspace',
  '',
  'Explain the first concrete action, then show the command or configuration it needs.',
  '',
  '```bash',
  'example init my-project',
  '```',
  '',
  '## Step 2: Build the feature',
  '',
  'Describe what changes in this step and why.',
  '',
  '```ts',
  'const feature = createFeature();',
  'feature.enable();',
  '```',
  '',
  '## Step 3: Verify the result',
  '',
  'Tell the reader exactly what to run or look for to confirm it worked.',
  '',
  ':::tip[Checkpoint]',
  'Pause here and confirm the output matches the expected result before continuing.',
  ':::',
  '',
  '## Troubleshooting',
  '',
  '| Symptom | Likely cause | Fix |',
  '| --- | --- | --- |',
  '| Error message | Missing configuration | Add the setting described above |',
  '',
  '## Next steps',
  '',
  '- Continue with the follow-up guide.',
  '- Share feedback or report a problem in the repository issues.'
);

const INSTALLATION_GUIDE_BODY = lines(
  '## Requirements',
  '',
  '| Requirement | Minimum version | Notes |',
  '| --- | --- | --- |',
  '| Runtime | Describe version | Supported platforms |',
  '| Package manager | Describe version | Supported package managers |',
  '',
  '## Install',
  '',
  '```bash',
  'example install package-name',
  '```',
  '',
  '## Configure',
  '',
  'Add the minimal configuration needed to use the package.',
  '',
  '```ts',
  'export default {',
  '  enabled: true,',
  '};',
  '```',
  '',
  ':::caution',
  'Back up existing configuration before changing it in a shared environment.',
  ':::',
  '',
  '## Verify the installation',
  '',
  'Run the check below and confirm it succeeds.',
  '',
  '```bash',
  'example --version',
  '```',
  '',
  '## Upgrade',
  '',
  'Explain how to upgrade from an older version and anything that must be migrated first.',
  '',
  '## Uninstall',
  '',
  'List the files, settings or services to remove when uninstalling.'
);

const TROUBLESHOOTING_GUIDE_BODY = lines(
  '## Symptoms',
  '',
  'List the error messages, log lines or behaviour a reader is likely to see.',
  '',
  '| Symptom | Error code |',
  '| --- | --- |',
  '| Short description | `EXAMPLE_ERROR` |',
  '',
  '## Quick checks',
  '',
  '- [ ] Confirm the installed version.',
  '- [ ] Confirm required configuration is present.',
  '- [ ] Reproduce the problem with the smallest possible example.',
  '',
  '## Cause',
  '',
  'Explain the underlying reason in plain language.',
  '',
  '## Solution',
  '',
  'Describe the fix step by step.',
  '',
  '```bash',
  'example doctor --fix',
  '```',
  '',
  ':::tip[Still stuck]',
  'Collect logs, versions and reproduction steps before opening an issue.',
  ':::',
  '',
  '## Prevention',
  '',
  'Explain how to avoid the problem in the future.',
  '',
  '## Related',
  '',
  '- Link to the configuration reference or a related guide.'
);

const RELEASE_NOTES_BODY = lines(
  '## Highlights',
  '',
  'Summarise the most important changes in this release.',
  '',
  '## New features',
  '',
  '- **Feature name**: Describe what it does and who benefits.',
  '',
  '## Improvements',
  '',
  '- Describe performance, usability or documentation improvements.',
  '',
  '## Fixes',
  '',
  '- Describe the bug that was fixed and the symptom it caused.',
  '',
  '## Breaking changes',
  '',
  '- Describe what changed, who is affected and the migration path.',
  '',
  '## Upgrade notes',
  '',
  '```bash',
  'example upgrade',
  '```',
  '',
  '## Known issues',
  '',
  '- Describe known limitations and any planned follow-up.'
);

const TECHNICAL_SPECIFICATION_BODY = lines(
  '## Status',
  '',
  '| Field | Value |',
  '| --- | --- |',
  '| Status | Draft |',
  '| Author | Your name |',
  '| Last updated | YYYY-MM-DD |',
  '',
  '## Summary',
  '',
  'Describe the problem, the proposed solution and the scope in a short paragraph.',
  '',
  '## Goals',
  '',
  '- Goal one.',
  '- Goal two.',
  '',
  '## Non-goals',
  '',
  '- Explicitly list what this specification does not cover.',
  '',
  '## Background',
  '',
  'Explain the context, constraints and previous decisions a reviewer needs.',
  '',
  '## Proposed design',
  '',
  'Describe the architecture, data flow and public interfaces. Include a diagram or table where it helps.',
  '',
  '| Component | Responsibility |',
  '| --- | --- |',
  '| Component A | What it owns |',
  '',
  '## Alternatives considered',
  '',
  '| Alternative | Why it was not chosen |',
  '| --- | --- |',
  '| Option B | Reason |',
  '',
  '## Testing',
  '',
  'Describe how the design will be verified, including edge cases and failure modes.',
  '',
  '## Open questions',
  '',
  '- [ ] Question that still needs a decision.'
);

const GETTING_STARTED_BODY = lines(
  '## Overview',
  '',
  'Explain what the product does and the first result a new user can reach in a few minutes.',
  '',
  '## Install',
  '',
  '```bash',
  'example install package-name',
  '```',
  '',
  '## Create your first project',
  '',
  'Describe the smallest set of steps that produces something visible or usable.',
  '',
  '```ts',
  "const project = createProject('hello');",
  '```',
  '',
  ':::tip[Start small]',
  'Run the example before adding configuration or extra modules.',
  ':::',
  '',
  '## Next steps',
  '',
  '| Goal | Where to go next |',
  '| --- | --- |',
  '| Understand core concepts | Concepts guide |',
  '| Follow a complete example | Tutorial |',
  '| Look up options | API reference |',
  '',
  '## Get help',
  '',
  'Explain where to ask questions, report bugs or find community support.'
);

const ARCHITECTURE_DOCUMENTATION_BODY = lines(
  '## Context',
  '',
  'Describe the system, the users it serves and the forces that shape the design.',
  '',
  '## Overview',
  '',
  'Explain how the main components fit together and how data moves between them.',
  '',
  '| Component | Responsibility | Depends on |',
  '| --- | --- | --- |',
  '| Component A | What it owns | Component B |',
  '',
  '## Design principles',
  '',
  '- List the principles that guide decisions in this system.',
  '- State the trade-offs the team accepts.',
  '',
  '## Data flow',
  '',
  '1. Describe how a request or event enters the system.',
  '2. Describe how it is processed and stored.',
  '3. Describe what the user or caller receives.',
  '',
  ':::note[Decision record]',
  'Link to architecture decision records or specifications for details behind each choice.',
  ':::',
  '',
  '## Constraints and risks',
  '',
  '- Describe scaling limits, single points of failure or operational risks.',
  '',
  '## Open questions',
  '',
  '- [ ] Record decisions that are still pending.'
);

const FAQ_BODY = lines(
  '## General',
  '',
  '### What is this project?',
  '',
  'Answer in two or three plain sentences.',
  '',
  '### Who is it for?',
  '',
  'Describe the intended audience and the problems it solves.',
  '',
  '## Setup and usage',
  '',
  '### How do I install it?',
  '',
  'Summarise the steps and link to the installation guide.',
  '',
  '### Can I use it with my existing setup?',
  '',
  'Explain compatibility and known limitations.',
  '',
  '## Troubleshooting',
  '',
  '### Why does a command or page fail?',
  '',
  'Name the most common cause and the fix.',
  '',
  '### How do I report a bug?',
  '',
  'List the information to include: version, steps to reproduce and logs.',
  '',
  ':::tip[Still have a question?]',
  'Open an issue or discussion with the details above.',
  ':::'
);

const CHANGELOG_BODY = lines(
  '## Unreleased',
  '',
  '### Added',
  '',
  '- Describe new features.',
  '',
  '### Changed',
  '',
  '- Describe behaviour changes.',
  '',
  '### Fixed',
  '',
  '- Describe bug fixes.',
  '',
  '## Version 0.1.0 - YYYY-MM-DD',
  '',
  '### Added',
  '',
  '- Initial release.',
  '',
  ':::note[Versioning]',
  'Group entries under Added, Changed, Deprecated, Removed, Fixed and Security, newest release first.',
  ':::'
);

/**
 * Built-in page templates. They are never written to `.docs-cms/templates.json`;
 * `mergeTemplates` prepends them whenever templates are read. Bodies use plain
 * Markdown, GFM tables/task lists, fenced code and Starlight `:::` asides.
 */
export const BUILTIN_TEMPLATES: CmsTemplate[] = [
  {
    id: 'builtin-api-reference',
    name: 'API Reference',
    description: 'Document an interface, its parameters, return values, errors and examples.',
    category: 'Reference',
    frontmatter: {},
    body: API_REFERENCE_BODY,
    builtin: true,
  },
  {
    id: 'builtin-tutorial',
    name: 'Tutorial',
    description: 'Walk a reader through a complete, verifiable task step by step.',
    category: 'Guides',
    frontmatter: {},
    body: TUTORIAL_BODY,
    builtin: true,
  },
  {
    id: 'builtin-installation-guide',
    name: 'Installation Guide',
    description: 'Cover requirements, installation, configuration and verification.',
    category: 'Guides',
    frontmatter: {},
    body: INSTALLATION_GUIDE_BODY,
    builtin: true,
  },
  {
    id: 'builtin-troubleshooting-guide',
    name: 'Troubleshooting Guide',
    description: 'Help readers diagnose a problem, understand its cause and apply a fix.',
    category: 'Support',
    frontmatter: {},
    body: TROUBLESHOOTING_GUIDE_BODY,
    builtin: true,
  },
  {
    id: 'builtin-release-notes',
    name: 'Release Notes',
    description: 'Summarise highlights, changes, breaking changes and upgrade notes for a release.',
    category: 'Release',
    frontmatter: {},
    body: RELEASE_NOTES_BODY,
    builtin: true,
  },
  {
    id: 'builtin-technical-specification',
    name: 'Technical Specification',
    description: 'Describe the problem, proposed design, alternatives, testing and open questions.',
    category: 'Reference',
    frontmatter: {},
    body: TECHNICAL_SPECIFICATION_BODY,
    builtin: true,
  },
  {
    id: 'builtin-getting-started',
    name: 'Getting Started',
    description: 'Give a new user the shortest path to a first working result.',
    category: 'Guides',
    frontmatter: {},
    body: GETTING_STARTED_BODY,
    builtin: true,
  },
  {
    id: 'builtin-architecture-documentation',
    name: 'Architecture Documentation',
    description: 'Explain components, data flow, design principles, constraints and risks.',
    category: 'Architecture',
    frontmatter: {},
    body: ARCHITECTURE_DOCUMENTATION_BODY,
    builtin: true,
  },
  {
    id: 'builtin-faq',
    name: 'FAQ',
    description: 'Answer common questions with short, direct responses.',
    category: 'Support',
    frontmatter: {},
    body: FAQ_BODY,
    builtin: true,
  },
  {
    id: 'builtin-changelog',
    name: 'Changelog',
    description: 'Keep a running record of added, changed and fixed items.',
    category: 'Release',
    frontmatter: {},
    body: CHANGELOG_BODY,
    builtin: true,
  },
];

const BUILTIN_TEMPLATE_IDS: ReadonlySet<string> = new Set(BUILTIN_TEMPLATES.map((template) => template.id));

/** Custom templates only; the store starts from this when the file is missing. */
export const TEMPLATES_FALLBACK: TemplatesData = { version: 1, templates: [] };

/* -------------------------------------------------------------- templates */

function validateTemplateRecord(value: unknown, label: string): CmsTemplate {
  if (!isRecord(value)) throw new Error(label + ' must be an object.');
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  if (!ID_RE.test(id)) {
    throw new Error(label + ' has an invalid id (expected 2-48 lowercase letters, numbers or dashes).');
  }
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name) throw new Error(label + ' needs a name.');
  const description = value.description === undefined ? '' : value.description;
  if (typeof description !== 'string') throw new Error(label + ' description must be text.');
  const category = value.category === undefined ? 'Custom' : value.category;
  if (typeof category !== 'string') throw new Error(label + ' category must be text.');
  if (typeof value.body !== 'string') throw new Error(label + ' body must be text.');
  const frontmatter = value.frontmatter === undefined ? {} : value.frontmatter;
  if (!isRecord(frontmatter)) throw new Error(label + ' frontmatter must be a mapping.');
  const issues = frontmatterErrors(frontmatter);
  if (issues.length) throw new Error(label + ' ' + issues[0]);
  if (value.builtin !== undefined && typeof value.builtin !== 'boolean') {
    throw new Error(label + ' builtin flag must be true or false.');
  }
  for (const field of ['createdAt', 'updatedAt'] as const) {
    if (value[field] !== undefined && typeof value[field] !== 'string') {
      throw new Error(label + ' ' + field + ' must be text.');
    }
  }
  const template: CmsTemplate = {
    id,
    name,
    description,
    category: category.trim() || 'Custom',
    frontmatter: cloneJson(frontmatter),
    body: value.body,
    builtin: value.builtin === true,
  };
  if (typeof value.createdAt === 'string') template.createdAt = value.createdAt;
  if (typeof value.updatedAt === 'string') template.updatedAt = value.updatedAt;
  return template;
}

/** Validate `.docs-cms/templates.json`; duplicate ids keep the first entry. */
export function validateTemplatesData(value: unknown): TemplatesData {
  const envelope = validateEnvelope<TemplatesData>(value, 'Templates file');
  if (!Array.isArray(envelope.templates)) throw new Error('Templates file must contain a templates array.');
  const seen = new Set<string>();
  const templates: CmsTemplate[] = [];
  envelope.templates.forEach((entry, index) => {
    const template = validateTemplateRecord(entry, 'Template ' + (index + 1));
    if (seen.has(template.id)) return;
    seen.add(template.id);
    templates.push(template);
  });
  return { version: 1, templates };
}

/**
 * Merge persisted custom templates with the built-in set. Built-in ids always
 * win, so a custom entry can never shadow or replace a built-in template.
 * Accepts either the envelope or a bare custom template array.
 */
export function mergeTemplates(custom: TemplatesData | readonly CmsTemplate[] | null | undefined): TemplatesData {
  let customList: readonly CmsTemplate[] = [];
  if (Array.isArray(custom)) customList = custom as readonly CmsTemplate[];
  else if (custom && Array.isArray((custom as TemplatesData).templates)) customList = (custom as TemplatesData).templates;
  const templates: CmsTemplate[] = BUILTIN_TEMPLATES.map((template) => cloneJson(template));
  const seen = new Set<string>(BUILTIN_TEMPLATE_IDS);
  for (const entry of customList) {
    const template = validateTemplateRecord(entry, 'Custom template');
    if (seen.has(template.id)) continue;
    seen.add(template.id);
    templates.push({ ...template, builtin: false });
  }
  return { version: 1, templates };
}

/** Persistable custom templates only (built-ins are merged at read time). */
export function customTemplatesOnly(templates: readonly CmsTemplate[]): CmsTemplate[] {
  return templates.filter((template) => template.builtin !== true && !BUILTIN_TEMPLATE_IDS.has(template.id));
}

export function templateIdError(id: unknown): string | null {
  const text = typeof id === 'string' ? id.trim() : '';
  if (!text) return 'Template id is required.';
  if (!ID_RE.test(text)) {
    return 'Template id must be 2-48 lowercase letters, numbers or dashes, starting with a letter or number.';
  }
  return null;
}

/** Validation messages for a custom template; an empty array means valid. */
export function validateCustomTemplate(template: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(template)) return ['Template must be an object.'];
  const idError = templateIdError(template.id);
  if (idError) errors.push(idError);
  const name = typeof template.name === 'string' ? template.name.trim() : '';
  if (!name) errors.push('Template name is required.');
  else if (name.length > 120) errors.push('Template name must be 120 characters or fewer.');
  if (template.description !== undefined && typeof template.description !== 'string') {
    errors.push('Template description must be text.');
  }
  if (template.category !== undefined && typeof template.category !== 'string') {
    errors.push('Template category must be text.');
  }
  if (typeof template.body !== 'string' || !template.body.trim()) {
    errors.push('Template body is required.');
  }
  if (template.frontmatter !== undefined) {
    if (!isRecord(template.frontmatter)) {
      errors.push('Template frontmatter must be a mapping.');
    } else {
      errors.push(...frontmatterErrors(template.frontmatter));
    }
  }
  if (template.builtin !== undefined && typeof template.builtin !== 'boolean') {
    errors.push('Template builtin flag must be true or false.');
  }
  return errors;
}

export interface TemplateToPageOptions {
  title: string;
  description?: string;
  /** Accepted for callers that resolve the page path together; the path is not written into frontmatter. */
  slug?: string;
  /** Extra frontmatter keys merged over the template defaults. The `title` argument always wins. */
  overrides?: Record<string, unknown>;
}

function frontmatterValueErrors(value: unknown, path: string, depth: number, issues: string[]): void {
  if (depth > 8) {
    issues.push('Frontmatter ' + path + ' is nested too deeply.');
    return;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) issues.push('Frontmatter ' + path + ' must be a finite number.');
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => frontmatterValueErrors(entry, path + '[' + index + ']', depth + 1, issues));
    return;
  }
  if (isRecord(value)) {
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      issues.push('Frontmatter ' + path + ' must be plain JSON-like data (string, number, boolean, null, list or mapping).');
      return;
    }
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(key)) {
        issues.push('Frontmatter key "' + key + '" is not allowed.');
        continue;
      }
      frontmatterValueErrors(value[key], path + '.' + key, depth + 1, issues);
    }
    return;
  }
  issues.push('Frontmatter ' + path + ' must be JSON-like data (string, number, boolean, null, list or mapping).');
}

/** Validation messages for template frontmatter: dangerous keys and non-data values are rejected. */
export function frontmatterErrors(frontmatter: unknown): string[] {
  if (!isRecord(frontmatter)) return ['Template frontmatter must be a mapping.'];
  const issues: string[] = [];
  for (const key of Object.keys(frontmatter)) {
    if (DANGEROUS_KEYS.has(key)) {
      issues.push('Frontmatter key "' + key + '" is not allowed.');
      continue;
    }
    if (!key.trim() || /[\u0000-\u001f\u007f]/.test(key)) {
      issues.push('Frontmatter keys must be non-empty and free of control characters.');
      continue;
    }
    frontmatterValueErrors(frontmatter[key], key, 0, issues);
  }
  if (Object.prototype.hasOwnProperty.call(frontmatter, 'title')) {
    const title = frontmatter.title;
    if (title !== undefined && (typeof title !== 'string' || !title.trim())) {
      issues.push('Frontmatter title must be non-empty text when provided.');
    }
  }
  return issues;
}

function mergeFrontmatter(target: Record<string, unknown>, source: unknown, label: string): void {
  if (source === undefined || source === null) return;
  if (!isRecord(source)) throw new Error(label + ' must be a mapping.');
  for (const key of Object.keys(source)) {
    if (DANGEROUS_KEYS.has(key)) throw new Error(label + ' key "' + key + '" is not allowed.');
    const value = source[key];
    if (value === undefined) continue;
    const issues: string[] = [];
    frontmatterValueErrors(value, key, 0, issues);
    if (issues.length) throw new Error(label + ': ' + issues[0]);
    target[key] = cloneJson(value);
  }
}

/**
 * Build a complete `.mdx` page from a template: template frontmatter, then
 * overrides, then the real title and (optional) description. Throws when the
 * title is empty or frontmatter contains dangerous keys/values.
 */
export function templateToPageSource(template: CmsTemplate, options: TemplateToPageOptions): string {
  const title = typeof options?.title === 'string' ? options.title.trim() : '';
  if (!title) throw new Error('A page needs a title.');
  if (!template || typeof template !== 'object') throw new Error('A template is required.');
  const data: Record<string, unknown> = {};
  mergeFrontmatter(data, template.frontmatter ?? {}, 'Template frontmatter');
  mergeFrontmatter(data, options.overrides, 'Frontmatter overrides');
  data.title = title;
  if (options.description !== undefined && options.description !== null) {
    const description = String(options.description).trim();
    if (description) data.description = description;
    else delete data.description;
  }
  const frontmatter = stringify(data, { lineWidth: 0 }).trimEnd();
  const rawBody = typeof template.body === 'string' ? template.body.replace(/\r\n?/g, '\n') : '';
  const body = rawBody === '' || rawBody.endsWith('\n') ? rawBody : rawBody + '\n';
  return joinPage(frontmatter, body, { eol: 'lf' });
}

/** Raw page source for previewing a template (same output as creating a page with its name as title). */
export function renderTemplatePreview(template: CmsTemplate, title?: string): string {
  const resolvedTitle = (title ?? template?.name ?? '').trim() || 'Untitled';
  return templateToPageSource(template, { title: resolvedTitle });
}

/** Unique copy of a template: id gets `-copy`, `-copy-2`, ... and name gets `(copy)`. */
export function duplicateTemplate(
  template: CmsTemplate,
  existingIds: Iterable<string>,
  now: string = new Date().toISOString()
): CmsTemplate {
  const existing = new Set<string>(existingIds);
  const base = (typeof template.id === 'string' && template.id.trim()) || 'template';
  let suffix = '-copy';
  let id = '';
  let counter = 1;
  do {
    const tail = counter === 1 ? '-copy' : '-copy-' + counter;
    suffix = tail;
    id = base.slice(0, Math.max(1, 48 - tail.length)) + tail;
    counter += 1;
  } while (existing.has(id));
  const nameSuffix = suffix === '-copy' ? ' (copy)' : ' (copy ' + suffix.slice('-copy-'.length) + ')';
  return {
    ...cloneJson(template),
    id,
    name: template.name + nameSuffix,
    builtin: false,
    createdAt: now,
    updatedAt: now,
  };
}

function includesAllTokens(haystack: string, tokens: readonly string[]): boolean {
  return tokens.every((token) => haystack.includes(token));
}

function countOccurrences(haystack: string, needle: string, cap: number): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  while (count < cap) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    count += 1;
    from = index + needle.length;
  }
  return count;
}

/** Rank templates by query relevance (name, category, description, body); empty query keeps order. */
export function searchTemplates(templates: readonly CmsTemplate[], query: string): CmsTemplate[] {
  const q = String(query ?? '').trim().toLowerCase();
  const indexed = templates.map((template, order) => ({ template, order }));
  if (!q) return templates.slice();
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: Array<{ template: CmsTemplate; score: number; order: number }> = [];
  for (const { template, order } of indexed) {
    const name = template.name.toLowerCase();
    const category = template.category.toLowerCase();
    const description = template.description.toLowerCase();
    const body = template.body.toLowerCase();
    const id = template.id.toLowerCase();
    if (!includesAllTokens([name, category, description, body, id].join('\n'), tokens)) continue;
    let score = 0;
    if (name === q) score += 100;
    else if (name.startsWith(q)) score += 60;
    else if (name.includes(q)) score += 40;
    if (category.includes(q)) score += 15;
    if (description.includes(q)) score += 12;
    if (body.includes(q)) score += 4;
    if (id.includes(q)) score += 20;
    for (const token of tokens) {
      if (name.startsWith(token)) score += 18;
      else if (name.includes(token)) score += 12;
      if (category.includes(token)) score += 5;
      if (description.includes(token)) score += 4;
      score += countOccurrences(body, token, 3) * 2;
    }
    scored.push({ template, score, order });
  }
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.map((entry) => entry.template);
}

/* --------------------------------------------------------------- snippets */

/** No sample snippets are seeded; the library starts empty and users add their own. */
export const BUILTIN_SNIPPETS: CmsSnippet[] = [];

export const SNIPPETS_FALLBACK: SnippetsData = { version: 1, snippets: [] };

function validateSnippetRecord(value: unknown, label: string): CmsSnippet {
  if (!isRecord(value)) throw new Error(label + ' must be an object.');
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  if (!ID_RE.test(id)) {
    throw new Error(label + ' has an invalid id (expected 2-48 lowercase letters, numbers or dashes).');
  }
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name) throw new Error(label + ' needs a name.');
  const description = value.description === undefined ? '' : value.description;
  if (typeof description !== 'string') throw new Error(label + ' description must be text.');
  const category = value.category === undefined ? 'General' : value.category;
  if (typeof category !== 'string') throw new Error(label + ' category must be text.');
  const language = value.language === undefined ? 'text' : value.language;
  if (typeof language !== 'string') throw new Error(label + ' language must be text.');
  if (typeof value.content !== 'string') throw new Error(label + ' content must be text.');
  const rawTags = value.tags === undefined ? [] : value.tags;
  if (!Array.isArray(rawTags) || rawTags.some((tag) => typeof tag !== 'string')) {
    throw new Error(label + ' tags must be a list of text values.');
  }
  const tags: string[] = [];
  const seenTags = new Set<string>();
  for (const rawTag of rawTags as string[]) {
    const tag = rawTag.trim();
    if (!tag || seenTags.has(tag.toLowerCase())) continue;
    seenTags.add(tag.toLowerCase());
    tags.push(tag);
  }
  for (const field of ['createdAt', 'updatedAt'] as const) {
    if (value[field] !== undefined && typeof value[field] !== 'string') {
      throw new Error(label + ' ' + field + ' must be text.');
    }
  }
  const snippet: CmsSnippet = {
    id,
    name,
    description,
    category: category.trim() || 'General',
    language: language.trim() || 'text',
    content: value.content,
    tags,
  };
  if (typeof value.createdAt === 'string') snippet.createdAt = value.createdAt;
  if (typeof value.updatedAt === 'string') snippet.updatedAt = value.updatedAt;
  return snippet;
}

/** Validate `.docs-cms/snippets.json`; duplicate ids keep the first entry. */
export function validateSnippetsData(value: unknown): SnippetsData {
  const envelope = validateEnvelope<SnippetsData>(value, 'Snippets file');
  if (!Array.isArray(envelope.snippets)) throw new Error('Snippets file must contain a snippets array.');
  const seen = new Set<string>();
  const snippets: CmsSnippet[] = [];
  envelope.snippets.forEach((entry, index) => {
    const snippet = validateSnippetRecord(entry, 'Snippet ' + (index + 1));
    if (seen.has(snippet.id)) return;
    seen.add(snippet.id);
    snippets.push(snippet);
  });
  return { version: 1, snippets };
}

export function validateCustomSnippet(snippet: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(snippet)) return ['Snippet must be an object.'];
  if (templateIdError(snippet.id)) {
    errors.push('Snippet id must be 2-48 lowercase letters, numbers or dashes, starting with a letter or number.');
  }
  if (typeof snippet.name !== 'string' || !snippet.name.trim()) errors.push('Snippet name is required.');
  if (snippet.description !== undefined && typeof snippet.description !== 'string') {
    errors.push('Snippet description must be text.');
  }
  if (snippet.category !== undefined && typeof snippet.category !== 'string') {
    errors.push('Snippet category must be text.');
  }
  if (snippet.language !== undefined && typeof snippet.language !== 'string') {
    errors.push('Snippet language must be text.');
  }
  if (typeof snippet.content !== 'string' || !snippet.content.trim()) errors.push('Snippet content is required.');
  if (snippet.tags !== undefined) {
    if (!Array.isArray(snippet.tags) || snippet.tags.some((tag) => typeof tag !== 'string')) {
      errors.push('Snippet tags must be a list of text values.');
    }
  }
  return errors;
}

/** Unique copy of a snippet: id gets `-copy`, `-copy-2`, ... and name gets `(copy)`. */
export function duplicateSnippet(
  snippet: CmsSnippet,
  existingIds: Iterable<string>,
  now: string = new Date().toISOString()
): CmsSnippet {
  const existing = new Set<string>(existingIds);
  const base = (typeof snippet.id === 'string' && snippet.id.trim()) || 'snippet';
  let counter = 1;
  let suffix = '-copy';
  let id = '';
  do {
    suffix = counter === 1 ? '-copy' : '-copy-' + counter;
    id = base.slice(0, Math.max(1, 48 - suffix.length)) + suffix;
    counter += 1;
  } while (existing.has(id));
  return {
    ...cloneJson(snippet),
    id,
    name: snippet.name + (suffix === '-copy' ? ' (copy)' : ' (copy ' + suffix.slice('-copy-'.length) + ')'),
    tags: Array.isArray(snippet.tags) ? snippet.tags.slice() : [],
    createdAt: now,
    updatedAt: now,
  };
}

export interface SnippetSearchOptions {
  query?: string;
  category?: string;
  language?: string;
  tag?: string;
}

/**
 * Filter and rank snippets deterministically. Name matches rank above tag,
 * description and content matches; ties break by name and then id.
 */
export function searchSnippets(snippets: readonly CmsSnippet[], options: SnippetSearchOptions = {}): CmsSnippet[] {
  const category = String(options.category ?? '').trim().toLowerCase();
  const language = String(options.language ?? '').trim().toLowerCase();
  const tag = String(options.tag ?? '').trim().toLowerCase();
  const q = String(options.query ?? '').trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

  const scored: Array<{ snippet: CmsSnippet; score: number; name: string; id: string }> = [];
  for (const snippet of snippets) {
    const tags = (snippet.tags ?? []).map((entry) => entry.toLowerCase());
    if (category && snippet.category.trim().toLowerCase() !== category) continue;
    if (language && snippet.language.trim().toLowerCase() !== language) continue;
    if (tag && !tags.includes(tag)) continue;

    let score = 0;
    if (tokens.length) {
      const name = snippet.name.toLowerCase();
      const description = snippet.description.toLowerCase();
      const content = snippet.content.toLowerCase();
      const tagText = tags.join(' ');
      if (!includesAllTokens([name, tagText, snippet.category, description, content].join('\n'), tokens)) continue;
      if (name === q) score += 120;
      else if (name.startsWith(q)) score += 80;
      else if (name.includes(q)) score += 50;
      if (tags.includes(q)) score += 35;
      if (description.includes(q)) score += 18;
      if (snippet.category.toLowerCase().includes(q)) score += 8;
      score += countOccurrences(content, q, 4) * 3;
      for (const token of tokens) {
        if (name.startsWith(token)) score += 24;
        else if (name.includes(token)) score += 18;
        if (tags.some((entry) => entry === token)) score += 14;
        else if (tagText.includes(token)) score += 10;
        if (description.includes(token)) score += 6;
        score += countOccurrences(content, token, 4) * 2;
      }
      // A query that only matches content still ranks below any name/tag match.
      if (score === 0) score = 1;
    } else {
      // Empty query: pure listing, name then id.
      score = 0;
    }
    scored.push({ snippet, score, name: snippet.name.toLowerCase(), id: snippet.id });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) ||
      a.id.localeCompare(b.id)
  );
  return scored.map((entry) => entry.snippet);
}

export interface SnippetInsertContext {
  /** Current section heading at the cursor. The snippet is never auto-prefixed with a heading. */
  heading?: string;
  /** True when inserting into a GFM table cell: pipes and line breaks are escaped to keep the table intact. */
  inTableCell?: boolean;
}

/**
 * Content to insert for a snippet. Line endings are normalised to LF and all
 * formatting is preserved. Inside a table cell, pipes are escaped and line
 * breaks become `<br>` so the surrounding table stays valid.
 */
export function insertSnippet(snippet: CmsSnippet, context: SnippetInsertContext = {}): string {
  const content = String(snippet?.content ?? '').replace(/\r\n?/g, '\n');
  if (!content) return '';
  if (context.inTableCell) {
    return content
      .trim()
      .replace(/\|/g, '\\|')
      .split('\n')
      .map((line) => line.trim())
      .join('<br>');
  }
  return content;
}

/** Sorted distinct non-empty snippet categories. */
export function listSnippetCategories(snippets: readonly CmsSnippet[]): string[] {
  const seen = new Map<string, string>();
  for (const snippet of snippets) {
    const category = (snippet.category ?? '').trim();
    if (!category) continue;
    const key = category.toLowerCase();
    if (!seen.has(key)) seen.set(key, category);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
}

/* ---------------------------------------------------------- reusable blocks */

export const BLOCKS_FALLBACK: BlocksData = { version: 1, blocks: [] };

export const BLOCK_ID_RE = ID_RE;

export type BlockIdCheck = { ok: true; id: string } | { ok: false; error: string };

/** Validate a reusable-block id: 2-48 chars, lowercase letters, numbers and dashes. */
export function validateBlockId(value: unknown): BlockIdCheck {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id) return { ok: false, error: 'Enter a block id, such as shared-warning.' };
  if (!ID_RE.test(id)) {
    return {
      ok: false,
      error: 'Block ids use 2-48 lowercase letters, numbers and dashes, starting with a letter or number.',
    };
  }
  return { ok: true, id };
}

/** Normalise Markdown content for merging into a page: LF line endings, trimmed, one trailing newline. */
export function renderBlockMarkdown(content: string): string {
  const text = String(content ?? '').replace(/\r\n?/g, '\n').trim();
  return text ? text + '\n' : '';
}

/** Marker a page uses to embed a shared block: `<div data-shared-block="id"></div>` (exact string). */
export function blockReferenceMarkup(blockId: string): string {
  const check = validateBlockId(blockId);
  if (!check.ok) throw new Error(check.error);
  return '<div data-shared-block="' + check.id + '"></div>';
}

/** Fresh matcher per call so nested use (for example a renderer that scans pages) cannot clash. */
function markerRegex(): RegExp {
  return /<div\b[^>]*\bdata-shared-block\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*?(?:\/>|>\s*<\/div\s*>)/gi;
}

interface MarkerScan {
  ids: string[];
  invalid: string[];
}

function scanMarkers(text: string): MarkerScan {
  const ids: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  const source = String(text ?? '');
  const pattern = markerRegex();
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const raw = (match[1] ?? match[2] ?? '').trim();
    if (!ID_RE.test(raw)) {
      if (raw && !invalid.includes(raw)) invalid.push(raw);
      continue;
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      ids.push(raw);
    }
  }
  return { ids, invalid };
}

/** Shared block ids explicitly referenced by markers in `text`, unique in order of appearance. */
export function extractBlockReferenceIds(text: string): string[] {
  return scanMarkers(text).ids;
}

function blockList(blocks: BlocksData | readonly ReusableBlock[] | null | undefined): ReusableBlock[] {
  if (!blocks) return [];
  if (Array.isArray(blocks)) return blocks.slice();
  return Array.isArray((blocks as BlocksData).blocks) ? (blocks as BlocksData).blocks.slice() : [];
}

/** Validate `.docs-cms/blocks.json`; duplicate block ids are rejected. */
export function validateBlocksData(value: unknown): BlocksData {
  const envelope = validateEnvelope<BlocksData>(value, 'Blocks file');
  if (!Array.isArray(envelope.blocks)) throw new Error('Blocks file must contain a blocks array.');
  const seen = new Set<string>();
  const blocks: ReusableBlock[] = [];
  envelope.blocks.forEach((entry, index) => {
    const label = 'Block ' + (index + 1);
    if (!isRecord(entry)) throw new Error(label + ' must be an object.');
    const idCheck = validateBlockId(entry.id);
    if (!idCheck.ok) throw new Error(label + ': ' + idCheck.error);
    if (seen.has(idCheck.id)) throw new Error('Blocks contain duplicate id "' + idCheck.id + '".');
    seen.add(idCheck.id);
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name) throw new Error('Block "' + idCheck.id + '" needs a name.');
    const description = entry.description === undefined ? '' : entry.description;
    if (typeof description !== 'string') throw new Error('Block "' + idCheck.id + '" description must be text.');
    if (typeof entry.content !== 'string') throw new Error('Block "' + idCheck.id + '" content must be text.');
    const updatedAt = entry.updatedAt === undefined ? '' : entry.updatedAt;
    if (typeof updatedAt !== 'string') throw new Error('Block "' + idCheck.id + '" updatedAt must be text.');
    if (entry.updatedBy !== undefined && typeof entry.updatedBy !== 'string') {
      throw new Error('Block "' + idCheck.id + '" updatedBy must be text.');
    }
    const block: ReusableBlock = {
      id: idCheck.id,
      name,
      description,
      content: entry.content,
      updatedAt,
    };
    if (typeof entry.updatedBy === 'string') block.updatedBy = entry.updatedBy;
    blocks.push(block);
  });

  let references: Record<string, string[]> | undefined;
  if (envelope.references !== undefined) {
    if (!isRecord(envelope.references)) throw new Error('Blocks file references must be a mapping.');
    references = {};
    for (const key of Object.keys(envelope.references)) {
      const paths = envelope.references[key];
      if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) {
        throw new Error('Block references for "' + key + '" must be a list of page paths.');
      }
      references[key] = [...new Set(paths as string[])].sort((a, b) => a.localeCompare(b));
    }
  }
  const result: BlocksData = { version: 1, blocks };
  if (references) result.references = references;
  return result;
}

export interface PageText {
  path: string;
  text: string;
}

export interface BlockReferenceReport {
  references: Record<string, string[]>;
  warnings: string[];
}

/**
 * Scan pages for explicit shared-block markers. Returns every defined block id
 * (with an empty list when unused), every unresolved id found in pages, and
 * warnings for unknown blocks and malformed markers.
 */
export function findBlockReferences(
  blocks: BlocksData | readonly ReusableBlock[],
  pages: readonly PageText[]
): BlockReferenceReport {
  const defined = new Set(blockList(blocks).map((block) => block.id));
  const refs = new Map<string, Set<string>>();
  for (const id of defined) refs.set(id, new Set());
  const warnings: string[] = [];
  const warned = new Set<string>();
  const warn = (message: string): void => {
    if (warned.has(message)) return;
    warned.add(message);
    warnings.push(message);
  };
  for (const page of pages) {
    if (!page || typeof page.path !== 'string') continue;
    const scan = scanMarkers(page.text ?? '');
    for (const raw of scan.invalid) {
      warn('Page ' + page.path + ' contains an invalid shared block reference "' + raw + '".');
    }
    for (const id of scan.ids) {
      let set = refs.get(id);
      if (!set) {
        set = new Set();
        refs.set(id, set);
      }
      set.add(page.path);
      if (!defined.has(id)) {
        warn('Shared block "' + id + '" is referenced by ' + page.path + ' but is not defined.');
      }
    }
  }
  const references: Record<string, string[]> = {};
  for (const id of [...refs.keys()].sort((a, b) => a.localeCompare(b))) {
    references[id] = [...(refs.get(id) ?? new Set<string>())].sort((a, b) => a.localeCompare(b));
  }
  warnings.sort((a, b) => a.localeCompare(b));
  return { references, warnings };
}

/** Sorted paths of pages that reference block `id`. */
export function blockImpact(
  blocks: BlocksData | readonly ReusableBlock[],
  id: string,
  pages: readonly PageText[]
): string[] {
  const check = validateBlockId(id);
  if (!check.ok) return [];
  return findBlockReferences(blocks, pages).references[check.id] ?? [];
}

/* ------------------------------------------------- shared block rendering */

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: unknown): string {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

export type SharedBlockMarkdownRenderer = (markdown: string) => string;

export interface SharedBlockRenderOptions {
  renderMarkdown?: SharedBlockMarkdownRenderer;
  blockClassName?: string;
}

export interface ExpandSharedBlocksOptions extends SharedBlockRenderOptions {}
export type ExpandSharedBlocksInput = readonly ReusableBlock[] | BlocksData;

function missingSharedBlockMarkup(id: string, className: string): string {
  const safeId = escapeHtml(id);
  const commentId = safeId.replace(/--/g, '- -');
  return (
    '<!-- shared block "' +
    commentId +
    '" was not found -->' +
    '<div class="' +
    escapeHtml(className) +
    ' is-missing" data-missing-block="' +
    safeId +
    '">Shared block "' +
    safeId +
    '" was not found.</div>'
  );
}

/**
 * Render one shared block as a `<section>`. `id` and text are escaped. When no
 * markdown renderer is supplied the raw Markdown is escaped inside a `<pre>`;
 * a renderer is trusted to return safe HTML for the block content.
 */
export function renderSharedBlockHtml(
  id: string,
  block: ReusableBlock | { id?: string; name?: string; content: string } | null | undefined,
  renderer?: SharedBlockMarkdownRenderer | SharedBlockRenderOptions
): string {
  const check = validateBlockId(id);
  if (!check.ok) throw new Error(check.error);
  const options: SharedBlockRenderOptions = typeof renderer === 'function' ? { renderMarkdown: renderer } : renderer ?? {};
  const className = (options.blockClassName ?? 'vw-shared-block').trim() || 'vw-shared-block';
  if (!block || typeof block.content !== 'string') return missingSharedBlockMarkup(check.id, className);
  const content = block.content;
  const inner = options.renderMarkdown
    ? String(options.renderMarkdown(content))
    : '<pre class="' + escapeHtml(className) + '__content">' + escapeHtml(content) + '</pre>';
  return (
    '<section class="' +
    escapeHtml(className) +
    '" data-shared-block="' +
    check.id +
    '">' +
    inner +
    '</section>'
  );
}

/**
 * Replace every `<div data-shared-block="id"></div>` marker (attribute order,
 * quoting and whitespace are tolerated) in built HTML with the rendered block.
 * Unknown or invalid ids become a comment plus a visible "not found" notice.
 */
export function expandSharedBlocks(
  html: string,
  blocks: ExpandSharedBlocksInput,
  options: ExpandSharedBlocksOptions = {}
): string {
  const map = new Map<string, ReusableBlock>();
  for (const block of blockList(blocks)) {
    if (block && typeof block.id === 'string' && typeof block.content === 'string' && !map.has(block.id)) {
      map.set(block.id, block);
    }
  }
  const className = (options.blockClassName ?? 'vw-shared-block').trim() || 'vw-shared-block';
  const renderer: SharedBlockRenderOptions = { blockClassName: className };
  if (options.renderMarkdown) renderer.renderMarkdown = options.renderMarkdown;
  return String(html ?? '').replace(markerRegex(), (_match, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
    const rawId = (doubleQuoted ?? singleQuoted ?? '').trim();
    const check = validateBlockId(rawId);
    if (!check.ok) return missingSharedBlockMarkup(rawId, className);
    const block = map.get(check.id);
    if (!block) return missingSharedBlockMarkup(check.id, className);
    return renderSharedBlockHtml(check.id, block, renderer);
  });
}

/** Verbose alias used by the build integration. */
export const expandSharedBlocksInHtml = expandSharedBlocks;

function renderSharedInline(nodes: DocNode[] | undefined): string {
  if (!Array.isArray(nodes)) return '';
  let out = '';
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'hardBreak') {
      out += '<br>';
      continue;
    }
    if (node.type !== 'text') continue;
    const text = typeof node.text === 'string' ? node.text : '';
    if (!text) continue;
    const marks: Mark[] = Array.isArray(node.marks) ? node.marks : [];
    const present = new Map<string, Mark>();
    for (const mark of marks) {
      if (mark && typeof mark.type === 'string' && !present.has(mark.type)) present.set(mark.type, mark);
    }
    let html = escapeHtml(text.replace(/\r\n?/g, '\n').replace(/\n/g, ' '));
    if (present.has('code')) html = '<code>' + html + '</code>';
    if (present.has('bold')) html = '<strong>' + html + '</strong>';
    if (present.has('italic')) html = '<em>' + html + '</em>';
    if (present.has('underline')) html = '<u>' + html + '</u>';
    if (present.has('strike')) html = '<s>' + html + '</s>';
    if (present.has('highlight')) html = '<mark>' + html + '</mark>';
    if (present.has('superscript')) html = '<sup>' + html + '</sup>';
    if (present.has('subscript')) html = '<sub>' + html + '</sub>';
    const style = present.get('textStyle');
    const color = style && typeof style.attrs?.color === 'string' ? style.attrs.color.trim() : '';
    if (/^#[0-9a-f]{6}$/i.test(color)) html = '<span style="color: ' + color.toLowerCase() + '">' + html + '</span>';
    const link = present.get('link');
    const href = link ? safeLinkHref(link.attrs?.href) : null;
    if (href) html = '<a href="' + escapeHtml(href) + '">' + html + '</a>';
    out += html;
  }
  return out;
}

function rawNodeText(nodes: DocNode[] | undefined): string {
  if (!Array.isArray(nodes)) return '';
  let out = '';
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (typeof node.text === 'string') out += node.text;
    else if (node.type === 'hardBreak') out += '\n';
    else out += rawNodeText(node.content);
  }
  return out;
}

function listItemsOf(node: DocNode): DocNode[] {
  return (node.content ?? []).filter(
    (child) => child && typeof child === 'object' && (child.type === 'listItem' || child.type === 'taskItem')
  );
}

function listItemHtml(node: DocNode): string {
  const children = node.content ?? [];
  const first = children[0]?.type === 'paragraph' ? children[0] : null;
  let out = first ? renderSharedInline(first.content) : '';
  const rest = first ? children.slice(1) : children;
  for (const block of rest) out += renderSharedBlockNode(block);
  return out;
}

function renderSharedTable(node: DocNode): string {
  const rows = (node.content ?? []).filter((row) => row && row.type === 'tableRow');
  if (!rows.length) return '';
  const cellsOf = (row: DocNode): DocNode[] =>
    (row.content ?? []).filter((cell) => cell && (cell.type === 'tableCell' || cell.type === 'tableHeader'));
  let headerCount = 0;
  while (headerCount < rows.length) {
    const cells = cellsOf(rows[headerCount]);
    if (cells.some((cell) => cell.type === 'tableHeader')) headerCount += 1;
    else break;
  }
  const rowHtml = (row: DocNode, header: boolean): string => {
    let out = '<tr>';
    for (const cell of cellsOf(row)) {
      const tag = header || cell.type === 'tableHeader' ? 'th' : 'td';
      const children = cell.content ?? [];
      const first = children[0]?.type === 'paragraph' ? children[0] : null;
      let body = first ? renderSharedInline(first.content) : '';
      for (const child of first ? children.slice(1) : children) body += renderSharedBlockNode(child);
      out += '<' + tag + '>' + body + '</' + tag + '>';
    }
    return out + '</tr>';
  };
  let html = '<table>';
  if (headerCount > 0) {
    html += '<thead>';
    for (const row of rows.slice(0, headerCount)) html += rowHtml(row, true);
    html += '</thead>';
  }
  if (rows.length > headerCount) {
    html += '<tbody>';
    for (const row of rows.slice(headerCount)) html += rowHtml(row, false);
    html += '</tbody>';
  }
  return html + '</table>';
}

function renderSharedBlockNode(node: DocNode): string {
  if (!node || typeof node !== 'object') return '';
  const attrs = node.attrs ?? {};
  switch (node.type) {
    case 'paragraph':
      return '<p>' + renderSharedInline(node.content) + '</p>';
    case 'heading': {
      const raw = typeof attrs.level === 'number' ? attrs.level : 2;
      const level = Math.min(6, Math.max(1, Math.trunc(raw)));
      return '<h' + level + '>' + renderSharedInline(node.content) + '</h' + level + '>';
    }
    case 'blockquote':
      return '<blockquote>' + (node.content ?? []).map(renderSharedBlockNode).join('') + '</blockquote>';
    case 'bulletList':
      return '<ul>' + listItemsOf(node).map((item) => '<li>' + listItemHtml(item) + '</li>').join('') + '</ul>';
    case 'orderedList': {
      const rawStart = typeof attrs.start === 'number' && Number.isFinite(attrs.start) ? Math.trunc(attrs.start) : 1;
      const startAttr = rawStart > 1 ? ' start="' + rawStart + '"' : '';
      return (
        '<ol' + startAttr + '>' + listItemsOf(node).map((item) => '<li>' + listItemHtml(item) + '</li>').join('') + '</ol>'
      );
    }
    case 'taskList':
      return (
        '<ul class="contains-task-list">' +
        listItemsOf(node)
          .map((item) => {
            const checked = item.attrs?.checked === true ? ' checked' : '';
            return '<li class="task-list-item"><input type="checkbox" disabled' + checked + '> ' + listItemHtml(item) + '</li>';
          })
          .join('') +
        '</ul>'
      );
    case 'codeBlock': {
      const rawLang = typeof attrs.language === 'string' ? attrs.language.trim().toLowerCase() : '';
      const lang = rawLang.replace(/[^a-z0-9_+#.-]/g, '');
      return (
        '<pre><code' + (lang ? ' class="language-' + lang + '"' : '') + '>' + escapeHtml(rawNodeText(node.content)) + '</code></pre>'
      );
    }
    case 'horizontalRule':
      return '<hr>';
    case 'image': {
      const src = safeImageSrc(attrs.src);
      if (!src) return '';
      const alt = typeof attrs.alt === 'string' ? attrs.alt : '';
      const title = typeof attrs.title === 'string' && attrs.title ? ' title="' + escapeHtml(attrs.title) + '"' : '';
      return '<img src="' + escapeHtml(src) + '" alt="' + escapeHtml(alt) + '"' + title + ' loading="lazy" decoding="async">';
    }
    case 'table':
      return renderSharedTable(node);
    case 'admonition': {
      const rawKind = typeof attrs.kind === 'string' ? attrs.kind.trim().toLowerCase() : '';
      const kind = ['note', 'tip', 'caution', 'danger'].includes(rawKind) ? rawKind : 'note';
      const customTitle = typeof attrs.title === 'string' ? attrs.title.trim() : '';
      const title = customTitle || kind.charAt(0).toUpperCase() + kind.slice(1);
      return (
        '<aside class="starlight-aside starlight-aside--' +
        kind +
        '" aria-label="' +
        escapeHtml(title) +
        '"><p class="starlight-aside__title">' +
        escapeHtml(title) +
        '</p><div class="starlight-aside__content">' +
        (node.content ?? []).map(renderSharedBlockNode).join('') +
        '</div></aside>'
      );
    }
    case 'mdxBlock':
    case 'mdxImport':
      // Shared blocks are Markdown. MDX inside one is shown as escaped source, never executed.
      return '<pre class="vw-shared-block__mdx">' + escapeHtml(rawNodeText(node.content) || String(attrs.source ?? '')) + '</pre>';
    default:
      return '';
  }
}

/**
 * Safe Markdown-to-HTML renderer for shared blocks, suitable as the
 * `renderMarkdown` callback of `expandSharedBlocks` in the Astro build hook.
 * It uses the editor parser and escapes all text and attribute values; links
 * and images follow the shared URL policy, and MDX/JSX is shown as text.
 */
export function renderSharedBlockMarkdown(markdown: string): string {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (!source.trim()) return '';
  const document = parseBody(source, 'lf');
  return (document.content ?? []).map(renderSharedBlockNode).join('\n');
}

/* ----------------------------------------------------------- folder metadata */

export const FOLDERS_FALLBACK: FoldersData = { version: 1, folders: [] };

function normaliseFolderPath(path: string): string {
  return String(path ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .replace(/^\.\/+/, '');
}

/** Validate `.docs-cms/folders.json`; duplicate paths keep the first entry. */
export function validateFoldersData(value: unknown): FoldersData {
  const envelope = validateEnvelope<FoldersData>(value, 'Folders file');
  if (!Array.isArray(envelope.folders)) throw new Error('Folders file must contain a folders array.');
  const seen = new Set<string>();
  const folders: FolderMetadata[] = [];
  envelope.folders.forEach((entry, index) => {
    const label = 'Folder metadata ' + (index + 1);
    if (!isRecord(entry)) throw new Error(label + ' must be an object.');
    const path = normaliseFolderPath(typeof entry.path === 'string' ? entry.path : '');
    if (!path) throw new Error(label + ' needs a path.');
    if (path.startsWith('/') || /^[a-zA-Z]:/.test(path) || path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
      throw new Error(label + ' has an unsafe path: ' + path);
    }
    if (/[\u0000-\u001f\u007f]/.test(path)) throw new Error(label + ' path contains control characters.');
    const key = path.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const description = entry.description === undefined ? '' : entry.description;
    if (typeof description !== 'string') throw new Error(label + ' description must be text.');
    if (entry.defaultTemplateId !== undefined && typeof entry.defaultTemplateId !== 'string') {
      throw new Error(label + ' defaultTemplateId must be text.');
    }
    if (entry.order !== undefined && entry.order !== null && (typeof entry.order !== 'number' || !Number.isFinite(entry.order))) {
      throw new Error(label + ' order must be a finite number or null.');
    }
    const updatedAt = entry.updatedAt === undefined ? '' : entry.updatedAt;
    if (typeof updatedAt !== 'string') throw new Error(label + ' updatedAt must be text.');
    if (entry.updatedBy !== undefined && typeof entry.updatedBy !== 'string') {
      throw new Error(label + ' updatedBy must be text.');
    }
    const folder: FolderMetadata = { path, description, updatedAt };
    if (typeof entry.defaultTemplateId === 'string' && entry.defaultTemplateId.trim()) {
      folder.defaultTemplateId = entry.defaultTemplateId.trim();
    }
    if (entry.order === null || typeof entry.order === 'number') folder.order = entry.order;
    if (typeof entry.updatedBy === 'string') folder.updatedBy = entry.updatedBy;
    folders.push(folder);
  });
  return { version: 1, folders };
}

export type FolderPathCheck = { ok: true; path: string } | { ok: false; error: string };

/** Validate a folder metadata path and make sure it stays under `contentRoot`. */
export function validateFolderMetadataPath(path: unknown, contentRoot: string): FolderPathCheck {
  const root = normaliseFolderPath(contentRoot);
  if (!root || root.startsWith('/') || root.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    return { ok: false, error: 'The content root is not a valid repository folder path.' };
  }
  if (typeof path !== 'string' || !path.trim()) return { ok: false, error: 'Enter a folder path.' };
  if (path.includes('\\')) return { ok: false, error: 'Use forward slashes in folder paths.' };
  if (/[\u0000-\u001f\u007f]/.test(path)) return { ok: false, error: 'Folder paths may not contain control characters.' };
  const normalised = path.trim().replace(/\/+$/, '');
  if (normalised.startsWith('/') || /^[a-zA-Z]:/.test(normalised)) {
    return { ok: false, error: 'Use a repository-relative folder path without a leading slash.' };
  }
  const parts = normalised.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return { ok: false, error: 'Folder paths cannot contain empty, . or .. segments.' };
  }
  if (normalised !== root && !normalised.startsWith(root + '/')) {
    return { ok: false, error: 'Folder metadata must live under ' + root + '/' + '.' };
  }
  return { ok: true, path: normalised };
}

/** Insert or replace folder metadata by path (case-insensitive); returns a new envelope. */
export function upsertFolderMetadata(folders: FoldersData, entry: FolderMetadata): FoldersData {
  const base = validateFoldersData(folders ?? FOLDERS_FALLBACK);
  const path = normaliseFolderPath(entry?.path ?? '');
  if (!path || path.startsWith('/') || path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('Folder metadata needs a safe repository-relative path.');
  }
  const next: FolderMetadata = { ...entry, path };
  const key = path.toLowerCase();
  const list = base.folders.slice();
  const index = list.findIndex((folder) => folder.path.toLowerCase() === key);
  if (index >= 0) list[index] = next;
  else list.push(next);
  return validateFoldersData({ version: 1, folders: list });
}

/** Remove folder metadata by path; returns a new envelope (unchanged when absent). */
export function removeFolderMetadata(folders: FoldersData, path: string): FoldersData {
  const base = validateFoldersData(folders ?? FOLDERS_FALLBACK);
  const key = normaliseFolderPath(path).toLowerCase();
  const list = base.folders.filter((folder) => folder.path.toLowerCase() !== key);
  return { version: 1, folders: list };
}

export function folderMetadataFor(folders: FoldersData | null | undefined, path: string): FolderMetadata | null {
  const list = folders && Array.isArray(folders.folders) ? folders.folders : [];
  const key = normaliseFolderPath(path).toLowerCase();
  if (!key) return null;
  return list.find((folder) => normaliseFolderPath(folder.path).toLowerCase() === key) ?? null;
}

/** Repository folder containing a page path (`a/b/page.mdx` -> `a/b`; root pages -> ''). */
export function folderPathFromPage(pagePath: string): string {
  const normalised = normaliseFolderPath(pagePath);
  const cut = normalised.lastIndexOf('/');
  return cut <= 0 ? '' : normalised.slice(0, cut);
}

export interface ProjectFolder {
  path: string;
  pageCount: number;
  description: string;
  defaultTemplateId: string;
  order: number | null;
}

/**
 * Folders that directly contain at least one page, enriched with folder
 * metadata. Directories are ordered by metadata order, then by path.
 */
export function projectFolders(pages: Array<{ path: string }>, folders?: FoldersData | null): ProjectFolder[] {
  const counts = new Map<string, number>();
  const display = new Map<string, string>();
  for (const page of pages) {
    const folder = folderPathFromPage(page.path);
    if (!folder) continue;
    const key = folder.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (!display.has(key)) display.set(key, folder);
  }
  const result: ProjectFolder[] = [];
  for (const [key, pageCount] of counts) {
    const path = display.get(key) as string;
    const meta = folderMetadataFor(folders, path);
    result.push({
      path,
      pageCount,
      description: meta?.description ?? '',
      defaultTemplateId: meta?.defaultTemplateId ?? '',
      order: meta?.order ?? null,
    });
  }
  result.sort((a, b) => {
    if (a.order !== null && b.order !== null && a.order !== b.order) return a.order - b.order;
    if (a.order !== null && b.order === null) return -1;
    if (a.order === null && b.order !== null) return 1;
    return a.path.localeCompare(b.path);
  });
  return result;
}
