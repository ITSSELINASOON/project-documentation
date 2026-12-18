# Documentation Studio: architecture, workflows and limits

This document describes Documentation Studio (Phases 6–16): version history and recovery,
publishing and deployments, content tools, documentation intelligence, SEO and redirects,
analytics and reporting, collaboration and permissions, automation and webhooks, import/export
and backups, and workspace productivity. The programme deliberately stops at Phase 16: there
are no AI workspaces, model providers, agents or model interfaces.

## Content model and repository storage

The repository stays the database. Alongside the Markdown/MDX pages and images, Studio reads and
writes optional JSON files under `.docs-cms/`:

| File | Purpose | Mutation path |
| --- | --- | --- |
| `templates.json` | Custom page templates (built-ins are merged at read time) | `CmsStore.updateJson`, pinned head + file SHA |
| `snippets.json` | Reusable Markdown snippets | `CmsStore.updateJson` |
| `blocks.json` | Synchronized reusable blocks expanded at Astro build time | `CmsStore.updateJson` |
| `folders.json` | Folder descriptions, default template and order metadata | `CmsStore.updateJson` |
| `redirects.json` | Static redirect rules validated at edit/save and build time | `CmsStore.updateJson` |
| `settings.json` | Analytics provider/site ID/endpoint (no credentials) | `CmsStore.updateJson` |
| `schedule.json` | Scheduled page updates with full content, `publishAt`, `expectedSha`, `lastError`, `attempts` | `CmsStore.updateJson` / scheduled runner |
| `automation.json` | Automation rules (trigger, conditions, action, non-secret config) | `CmsStore.updateJson` |
| `automation-runs.json` | Run history written by the GitHub Actions runner | runner `CmsStore.updateJson` |
| `collaboration.json` | Members/roles, review requests, comments | `CmsStore.updateJson` |
| `activity.json` | Best-effort studio activity events | `CmsStore.updateJson` |

All writes go through `CmsStore` (`src/lib/cms/store.ts`) or `commitPrepared`: the branch head is
resolved before reading/or preparing, the prepared head is pinned as `expectedHeadSha`, every
touched path carries an `expectedSha` (or `null` for a guaranteed-new path), updates are
non-force, and conflicts prompt a reload/retry instead of overwriting newer work. E2E tests use
an in-memory GitHub API (`scripts/e2e/fake-github.mjs`) that keeps a real commit graph and
point-in-time file snapshots for historical reads.

Unknown frontmatter keys, MDX/JSX, HTML, imports, comments and CRLF/LF line endings are preserved
by edits. Missing `.docs-cms/*.json` files are treated as empty defaults; malformed JSON is
reported rather than silently repaired.

## Studio workspace

Open **Studio** from the document rail footer, the project home, or the editor's **History**
button. Modules are loaded on demand (`src/scripts/console/studio/index.ts`) and share a
`StudioContext` for client, project scope, role checks, confirmation dialogs, toasts, snapshot
caching and activity logging. Leaving the editor or switching modules destroys the active
controller and guards unsaved editor changes first.

- **Overview** – project-scoped totals, health counts, publishing signals when the token permits,
  open review requests, recent activity and quick links.
- **History** – paginated commit history per page/asset, side-by-side and unified diffs with
  word-level highlights, frontmatter/metadata changes, restore as a new commit (history is never
  rewritten), bounded deleted-document scanning/recovery and asset version restore.
- **Publishing** – derives a real publishing state from workflow runs, deployments, Pages
  build/info and pull requests; lists run jobs and failed steps (never invented logs); supports
  confirmed rerun and deploy-workflow dispatch; creates preview pull requests; queues scheduled
  page updates with the current blob SHA. Missing token scopes are shown as inline permission
  notices without hiding the rest of the module.
- **Content** – templates, snippets, synchronized blocks, folder metadata, page creation from a
  template, snippet/static-block insertion into an existing page, and guarded folder duplicate or
  cross-project copy. Synchronized block references use the Markdown/MDX-safe marker
  `<div data-shared-block="id"></div>`; the Astro build hook expands it in built HTML.
- **Health & graph** – documentation graph builder/explorer (nodes, edges, backlinks, outgoing
  links, orphans, related documents), deterministic health checks, consistency findings and
  dependency-impact analysis. Findings are advisory; no automatic rewrites are claimed.
- **SEO** – page metadata editor with guarded commits, repository SEO audit, redirect manager,
  sitemap inspection and navigation checks.
- **Insights** – documentation statistics, content performance, optional analytics provider
  configuration/fetch, and real report exports (CSV, Excel XML, HTML, PDF) computed from actual
  repository data. Traffic data is never estimated.
- **Collaboration** – advisory workspace members/roles, review requests, anchored comments,
  resolution/replies and activity log.
- **Automation** – automation rule management, run history, schedule summary, real local rule
  evaluation preview and local webhook signature/event utilities. Browser UI never pretends to
  execute a production webhook.
- **Import & export** – migration assistant for Markdown/MDX and common documentation-export
  layouts, strict ZIP validation, export of projects/documents/full backups, backup validation
  and restore into new paths only.
- **Workspace** – UI density/fonts, default editor mode, dashboard widget visibility/order,
  shortcut reference and recent documents, stored in browser localStorage.

## Static-site capability classification

GitHub Pages serves static files only. Features fall into three honest classes:

- **Class A — static/client-side:** editing, Markdown/MDX preservation, templates/snippets/blocks
  (expanded at build), folder metadata, graph/health/consistency checks, SEO metadata checks,
  redirect authoring + build-time static redirect HTML, report exports, import planning, backup
  packaging, local preferences, command palette/global search, client-side history diffs and
  local draft tools. These depend only on the browser, GitHub's REST API and the static build.
- **Class B — GitHub-native:** commits, pull requests, branch refs, preview build artifacts
  (`.github/workflows/preview.yml`, `contents: read`), Pages deployments/builds, scheduled
  publish (`.github/workflows/scheduled-publish.yml`, `contents: write`) and automation runs
  (`.github/workflows/cms-automation.yml`, `contents: write`, optional `CMS_WEBHOOK_SECRET`).
  They are real Actions/Pages features but only become active after the owner commits and
  pushes the workflow files to the default branch.
- **Class C — external infrastructure required:** true multi-user server-side authorization,
  live inbound webhook receiving, analytics credentials/API proxying (or provider
  endpoints/CSP allowances), and any secret that must not live in a static browser. Studio
  provides honest unconfigured/permission/error states for these instead of faking them.

## Redirects, shared blocks and the build hook

`src/lib/cms/build-outputs.ts` runs at `astro:build:done`, after the sitemap hook:

1. Reads `.docs-cms/blocks.json` and expands `<div data-shared-block="id"></div>` markers in
   generated HTML using a safe Markdown renderer. Unknown ids render a visible missing-block
   notice; markers inside escaped code are untouched. Invalid blocks JSON is warned about and
   skipped.
2. Reads `.docs-cms/redirects.json`, validates rules and writes enabled redirects as static
   `index.html` files using meta refresh, a canonical link, `noindex`, a safe JS fallback and a
   plain link. Each rule keeps a `status` (301/302/307/308) as intent only; the generated file is
   served by GitHub Pages as HTTP 200 and is **not an HTTP 301/302/307/308 redirect** (GitHub
   Pages cannot emit server-side redirects). An existing generated page is never overwritten;
   invalid JSON/skip cases are reported as build warnings.

The redirect and block data live in the repository, so changes take effect after the next Pages
rebuild.

## GitHub token permissions and security boundary

The minimal editor token remains repository-scoped **Contents: Read and write** (Metadata: Read
is implied). Additional Studio views use optional permissions and report real 403/404 responses
instead of mocking data:

- **Actions: read** – workflow runs, workflow jobs, workflow list and dispatch/rerun visibility.
- **Pages: read** – Pages configuration and latest build status.
- **Pull requests: read/write** – listing preview PRs and creating a preview branch/PR (also
  needs Contents write for the branch ref).
- **Contents: write** – all CMS file/page/asset commits, branch ref creation and workflow dispatch
  ref payloads.
- **Actions: write** – rerunning runs or dispatching deploy/automation workflows (otherwise the
  button surfaces the GitHub permission error).

Workspace roles (`owner`, `administrator`, `editor`, `reviewer`, `viewer`) and membership stored
in `.docs-cms/collaboration.json` are **advisory client-side workflow guards only**. They are
read from the repository and used to enable/disable UI actions, but any user with the token (or
direct repository write access) can bypass them. Client-side checks are not a security
boundary. Real enforcement needs GitHub repository permissions/branch protection or a
server-side authorization backend (Class C); the UI explains this in the Collaboration module.

Security rules preserved from earlier phases: tokens are never rendered, logged or put in
URLs; repository content reaches the DOM through `textContent`/escaped builders (no unsafe
`innerHTML` for page/comment/rule content); ZIPs, imported files and webhook payloads are treated
as untrusted; credentials are rejected from automation config and are never stored in
`.docs-cms/settings.json` or browser localStorage; webhook secrets stay in environment variables
(`secretRef` stores only the variable name).

## Workflows and operational setup

These workflow files are new local files in this workspace; they do nothing until committed and
pushed by the repository owner.

### Preview build (`preview.yml`)

Runs on pull requests to `main` and manual dispatch with `contents: read`. It installs with a
frozen lockfile, runs `pnpm build` and uploads `dist` as a downloadable Actions artifact named
`preview-pr-<number>` (or `preview-pr-<run_number>` for manual dispatch), retained 14 days. It
does **not** deploy to production. Studio → Publishing reads PRs and preview workflow
runs/deployments when the token can; preview URLs are only shown when a real successful preview
deployment exposes an environment URL (no URL is fabricated).

### Scheduled publishing (`scheduled-publish.yml` + `scripts/scheduled-publish.mjs`)

Cron `*/15 * * * *` and manual dispatch, `contents: write`, non-cancelling concurrency. The
runner reads `.docs-cms/schedule.json`, applies only due entries without a `lastError`, validates
the scheduled page content, resolves the branch head, re-reads the page and compares
`expectedSha` to the current blob SHA. Matching entries are committed through `commitPrepared`
with `expectedHeadSha` and `expectedShas`; already-applied content is removed from the queue;
conflicts/invalid/failed entries stay queued with `lastError` and incremented `attempts` instead
of overwriting newer changes. A `--dry-run` flag and `CMS_NOW`/`CMS_BRANCH` env overrides exist
for local verification. Queue entries are authored in Studio → Publishing (or the Automation
schedule tab links there).

### CMS automation (`cms-automation.yml` + `scripts/cms-automation-runner.mjs`)

Daily at `06:17 UTC` and manual dispatch with a `trigger` input (`manual` or `schedule`),
`contents: write`. It reads `.docs-cms/automation.json`, evaluates enabled rules for the trigger
with deterministic health checks from `src/lib/cms/intelligence.ts`, executes real actions
(health summaries, signed outgoing webhook POSTs, GitHub release-note summaries), logs runs and
records history in `.docs-cms/automation-runs.json` via `CmsStore.updateJson`. A failed action is
recorded as a failed run and the process exits non-zero. Outgoing webhooks require a valid HTTPS
URL with no embedded credentials or sensitive query parameters; the runner signs the raw JSON
body with HMAC-SHA256 in `x-cms-signature-256` using the environment variable named by the
rule's `secretRef` when present, otherwise `CMS_WEBHOOK_SECRET` (the workflow provides
`CMS_WEBHOOK_SECRET`). Without a token the runner prints that history was not committed and
exits 0.

### Local build and preview notes

`pnpm build` runs the new build hook; `.docs-cms/` is not required for builds to succeed (the
hook only acts when those files exist). `pnpm test:e2e` runs against a fake GitHub API; real
GitHub integration tests require `GITHUB_INTEGRATION_TOKEN` and `GITHUB_INTEGRATION_REPO`
(separate scratch repository) and were not executed in this environment.

## External infrastructure setup (Class C)

- **Analytics:** configure provider/site ID in Studio → Insights. Provider requests are real
  browser fetch calls and need credentials/endpoints the static site does not safely hold. The
  session API token is kept only in page memory for the fetch, never written to `.docs-cms/` or
  browser storage and scrubbed from errors. Supported adapters: Plausible (aggregate/breakdown/
  timeseries endpoints with Bearer token; if the live provider rejects the current API shape only
  that adapter needs updating), Umami (requires an API endpoint; statistics/metrics), and GA4
  (`runReport` calls to the default Google URL or a custom proxy endpoint that receives the
  runReport JSON bodies via `POST {endpoint}?property=<id>`). The `/admin/` page currently has
  `connect-src https://api.github.com` in its CSP; external analytics origins or proxies are
  blocked until the deployment adds a permitted endpoint or updates CSP. Until configured and
  reachable, Insights shows unconfigured or real fetch/permission/CORS errors, not traffic
  numbers. Provider adapters were tested against deterministic fake responses, not live accounts.
- **Live webhook receiving:** GitHub cannot deliver webhooks to static Pages. Use an external
  HTTPS endpoint (serverless function or small service) that verifies the raw body signature with
  `verifyGitHubWebhookSignature` (`src/lib/cms/webhooks.ts`), deduplicates delivery IDs with
  `WebhookDeduplicator`/`isDuplicateDelivery`, classifies events with `normalizeWebhookEvent` and
  maps them to automation contexts with `webhookToAutomationContext`/`webhookTriggerEvent`. The
  Studio Webhooks tab provides local signature verification and event-classification helpers for
  testing; it does not host a receiver.
- **Server-side authorization:** replace/treat `.docs-cms/collaboration.json` advisory roles as
  workflow metadata only. Enforce real access control with GitHub repository permissions, branch
  protection/review rules, or an external auth backend/proxy.

## Known limitations and honest unverified items

- **Real GitHub integration is unverified here:** `pnpm test:integration:github` was not run
  because no scratch-repository token is available. All new Studio browser flows were exercised
  against the fake GitHub API in e2e; real API edge responses (rate limits, 422s, missing
  scopes, large files >1 MB) depend on those adapters and are surfaced through inline errors.
- **Workflows have not run on GitHub Actions:** the new preview/scheduled/automation workflows
  and CI e2e job were validated locally (YAML/script syntax, unit tests, fake runner tests) but
  are not active until committed and pushed. The existing CI e2e job has not been verified on
  GitHub Actions in this environment.
- **Browser coverage:** the automated e2e suite runs in one Chromium/Edge browser engine;
  Firefox, Safari, real screen readers, zoom and IME hardware are not verified.
- **Bundle size:** Studio modules are lazy-loaded chunks, but the main admin script (editor,
  Tiptap and console shell) still exceeds Vite's 500 kB chunk warning (about 1.2 MB minified
  in the verification build). This is a performance warning, not a build failure; further
  splitting the editor runtime would be a separate optimisation.
- **Static redirects:** they are HTML pages with meta refresh/JS fallback, not server HTTP
  redirects; they require a Pages rebuild and never overwrite existing routes. Existing pages,
  reserved console/API paths and loops are rejected by validation.
- **Reusable blocks:** synchronized markers expand only in built HTML via the safe built-in
  renderer; arbitrary MDX/JSX inside blocks is not executed. The marker must remain an empty
  `<div data-shared-block="id"></div>` to match. Production Pages rebuild is required to see
  changes.
- **History/recovery:** deleted-document scanning is bounded to the newest 25 commits because
  GitHub has no deleted-files index; root deletion commits without a parent cannot be recovered
  from a parent snapshot; files above GitHub's inline contents limit need manual handling.
- **Backups/imports:** restore creates new paths only and refuses collisions. Studio's backup
  validator uses synchronous stored-entry ZIP reading; third-party deflated archives may need
  re-export as stored ZIPs for restore validation (import handles deflated ZIPs async). Backup
  CMS data is returned/reported but page/asset restore does not merge CMS JSON automatically;
  project slug metadata (`projects.json`) must be updated separately. Imported unsupported files
  and unresolved links are reported, not silently discarded.
- **Collaboration:** comments anchor to document path plus optional heading/section text and
  revision SHA, not live text offsets; approvals follow listed reviewers' latest decisions.
  Role changes require refreshing Studio identity and are advisory only.
- **Health & graph:** findings are deterministic/read-only and show advisory fix guidance; no
  automatic fix is applied. The displayed score is an explicitly labeled derived error-free-page
  percentage because the engine has no opaque numeric score. Computing graph and health checks
  parses the snapshot twice on initial load; very large repositories may notice a brief pause.
- **Automation:** schedules/cron run in UTC; webhook rules execute only via the GitHub Actions
  runner (or an external receiver), not in the browser. Repo config rejects secret-looking keys
  except `secretRef` (an environment variable name only); the workflow passes the optional
  `CMS_WEBHOOK_SECRET` repository secret for signature headers, and a rule's `secretRef` can
  select another environment variable when the workflow/runtime provides it.
- **Sitemap/navigation inspection:** sitemap checks fetch the deployed static sitemap when
  reachable; if the site is unavailable or the preview is not deployed, an honest fetch error is
  shown rather than a fabricated sitemap. Navigation checks work from repository metadata and do
  not claim to be a build-time Starlight audit.
- **No AI:** no model provider, agent, prompt or AI interface exists in this programme; the
  scope ends at Phase 16.
