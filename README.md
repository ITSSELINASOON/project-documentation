# Project documentation

Documentation for the projects I build, in one Astro + Starlight site published from this
repository with GitHub Pages.

- **Live site:** https://itsselinasoon.github.io/project-documentation/

## How the site is organised

```text
src/content/docs/index.mdx        the project hub: one tile per project
src/content/docs/<slug>/          one project: its pages, its sidebar group
src/content/docs/<slug>/index.mdx its landing page
src/data/projects.json            project list: name, slug, description, accents, order
src/data/presets.json             accent presets
src/lib/projects.ts               merges that data with the folders that exist
site.config.mjs                   site URL, base path, repository, branch and file locations
```

A project **is** a directory under `src/content/docs`. The sidebar group, the hub tile
and the page count all follow from the directory plus its entry in `projects.json`, so
nothing in the code has to be edited to add one.

## Page conventions

```mdx
---
title: Editing voxels            # page title and sidebar label
description: One sentence.        # search results and meta tags
sidebar:
  order: 10                      # lower sorts higher; folder order = lowest child
---
```

- Start body content at `##`. Starlight renders `title` as the page heading.
- Link between pages with relative paths (`../guides/saving/`), never with the
  `/project-documentation` prefix.
- `sidebar.hidden: true` keeps a page reachable by URL but out of the navigation.
- Plain directories become sidebar groups; nothing is listed in `astro.config.mjs`.

## Diagrams and page furniture

Prefer structure over ASCII art:

- **File trees** - Starlight's `<FileTree>` from `@astrojs/starlight/components`.
- **Linear flow** - `<ol class="vw-pipeline">`, one `<li>` per step.
- **Two-party flow** - `<figure class="vw-flow">` with `.vw-flow-actors` and a
  `.vw-flow-rows` list; each row is `step / .vw-flow-link[data-dir="right|left"] / step`.
- **Value strips** - `<div class="vw-meta">` with `.vw-meta-k` / `.vw-meta-v` cells.
- **Project tiles** - `<a class="vw-tile vw-tile-link">`, used on the hub.

## Editing the documentation

The `/admin` console (https://itsselinasoon.github.io/project-documentation/admin/) is a
visual editor and GitHub-backed overview for these pages. Paste a fine-grained GitHub token
with repository-scoped **Contents: Read and write** (Metadata: Read is implied), pick a
project and page, edit with the toolbar, and use **Save** to review and commit. Pages stay
Markdown/MDX; images uploaded from the editor are committed under the page's `images/`
directory.

The editor workspace has three synchronized modes — **Visual** (Tiptap), **Source**
(full-page Markdown/MDX editor with syntax highlighting, line numbers, smart
indent/pairing, bracket checks and Ctrl/Cmd+F find/replace) and **Preview** — plus a
collapsible **Outline** panel, grouped toolbar with contextual table/code/callout rows, a
selection bubble toolbar, `/` slash commands, and an **Inspector** with live statistics,
validation diagnostics (duplicate heading IDs, empty sections, broken internal links,
missing images), local draft state and **frontmatter Form/YAML** editing. Code fences
support Expressive Code `title="…"` and `{1,3-5}` line highlights while preserving other
meta tokens, and images can be uploaded, picked from the repository asset library or
inserted by URL with alt/title/caption/width/alignment. Unsaved work autosaves to a
browser-local draft (including pending staged images); a banner offers explicit restore
or discard on reopen and warns when GitHub has newer changes, since local drafts are
never applied automatically and are never committed until Save. When GitHub changed
while a draft was pending, **Compare & resolve…** opens a three-way comparison
(base / local draft / latest remote) that auto-merges compatible edits, lists
overlapping sections for an explicit Keep local/Keep remote choice, and re-checks the
remote SHA before applying so stale resolutions are rejected. GFM table limits
(merged cells, header columns, widths) are explained in the UI and lossy controls are
disabled. The workspace and its limitations are documented in
[docs/EDITOR.md](docs/EDITOR.md).

The **page explorer** is a hierarchical, searchable, sortable project tree. Pages can be
selected (checkbox, Space or Shift+Arrow) and moved, duplicated or deleted in bulk, each
operation re-reading a fresh remote page tree and committing as one commit with
`expectedShas` for every touched file. Rename/move asks before rewriting internal links
and leaves them untouched when declined; reference-style links, raw MDX/HTML, MDX
component attributes and frontmatter paths are never rewritten and are reported as
warnings instead. An **asset manager** lists the project's (or the whole site's)
repository images with confirmed or uncertain page usage, uploads with deterministic
collision names (`name-2.ext`), replaces in place when the format matches, and blocks
deleting an image that any page references or may reference through unresolved or
dynamic syntax. Every commit reads the branch head before validating expected SHAs and
pins the prepared head for operations, so conflicts offer a reload action (preserving
page selection and the open editor, or asking before discarding unsaved edits in the
review dialog) and never claim success.

The **Dashboard** shows totals and content-health checks computed from the repository files
plus recent commits from the GitHub API, with the time of the snapshot and links to the
live site and workflow runs. Its widgets (publishing, health, recent documents, reviews,
drafts, analytics settings, assets, activity and projects) can be shown, hidden and
reordered from **Studio → Workspace** (stored in this browser only). Because the site is
a static Astro + Starlight Pages build, created, moved, duplicated or deleted pages and
changed images are committed to GitHub straight away but appear on the live site only
after the next Pages rebuild finishes; commits never claim the live site has updated.
Real workflow runs, deployments and Pages builds are read from GitHub when the token can
read Actions/Pages; missing permissions are reported honestly. The `/admin/` page is
`noindex`, excluded from the sitemap and disallowed in `public/robots.txt`.

### Documentation Studio (Phases 6–16)

**Studio** in the document rail or project home opens a lazy-loaded workspace over
repository-backed `.docs-cms/*.json` files (no extra database). Every mutation still
goes through the guarded GitHub commit path with a pinned branch head (`expectedHeadSha`),
per-file `expectedShas`, and conflict errors instead of force updates:

- **History** – page revision comparison (side-by-side/unified + word highlights), restore
  as a new commit, progressive deleted-document scan/recovery (25 commits per page, older
  pages loaded on request; partial scans never claim a search is complete), and asset
  revision restore.
- **Publishing** – real workflow runs/jobs, deployments, Pages build and preview pull
  requests (when the token can read them), deploy dispatch/rerun, preview PR creation and a
  scheduled-publish queue. Preview builds upload a PR artifact; the GitHub Actions workflows
  are local files until the owner commits and pushes them.
- **Content** – custom templates (plus built-in templates), snippets, synchronized
  reusable blocks, folder metadata and guarded folder duplicate/copy operations.
- **Health & graph** – documentation graph explorer, backlinks/orphans, deterministic health
  checks, consistency review and dependency-impact analysis.
- **SEO** – metadata editing, repository SEO audit, redirect manager (static HTML redirect
  pages), sitemap inspection and navigation checks.
- **Insights** – documentation statistics, content performance, optional analytics provider
  integration with explicit unconfigured/CSP/error states, and real CSV, Excel XML
  (SpreadsheetML, not native XLSX), HTML and PDF report exports. Browser analytics requests
  use `redirect: 'error'`, default trusted HTTPS origins are Plausible and GA4, custom
  endpoints need an HTTPS origin trusted at build time (`CMS_ANALYTICS_ORIGINS`) or a
  root-relative same-origin proxy, and custom destinations require explicit confirmation
  before a session token is sent.
- **Collaboration** – repository-backed roles/members, review requests, anchored comments
  and activity log. Workspace roles are **advisory client-side workflow guards**, not a
  security boundary: the GitHub token's repository permissions remain authoritative.
  Real multi-user authorization needs a server-side auth backend and is external infra.
- **Automation** – rules for deterministic health checks, signed outgoing HTTPS webhooks
  and release notes, persisted run history with per-occurrence dedupe, schedule overview,
  and local webhook signature/event utilities. GitHub Actions polls every 15 minutes (UTC)
  and also runs rules on push, pull request, CI completion and manual dispatch; per-rule
  cron precision is the 15-minute poll plus Actions delay, and missed occurrences older than
  the 24-hour catch-up window are skipped. Webhook rules send only to public HTTPS
  destinations (private/loopback/reserved/internal targets are refused after DNS
  resolution), refuse redirects, restrict `secretRef` to the `CMS_WEBHOOK_SECRET` namespace
  and support an optional exact host allowlist (`CMS_WEBHOOK_ALLOWED_HOSTS`). Nothing runs
  in the browser.
- **Import & export** – migration assistant for Markdown/MDX and common docs exports,
  ZIP validation with traversal/zip-bomb/symlink protections, project/document archives,
  backup export, and backup restore into a brand-new project slug: pages/assets are
  create-only, CMS metadata (templates, snippets, blocks, folders, redirects, settings) and
  `projects.json` registration are merged by id/path/source without overwriting existing
  entries, and skipped collisions are reported. Everything is written in one pinned,
  non-force commit.
- **Workspace** – density/fonts/default editor mode, dashboard widgets, shortcut reference
  and recent documents, saved in browser localStorage.

Global productivity shortcuts: Ctrl/Cmd+K opens the command palette, Ctrl/Cmd+Shift+F
opens global search, Ctrl/Cmd+Alt+N creates a page, Ctrl/Cmd+Alt+H opens page history,
Ctrl/Cmd+Alt+M cycles editor modes and `?` opens the shortcut dialog when not typing. The
visual editor link dialog uses Ctrl/Cmd+Shift+K. See [docs/STUDIO.md](docs/STUDIO.md) for
architecture, repository config files, workflows, external infrastructure setup,
security boundaries and known limitations.

The editor is described in [docs/EDITOR.md](docs/EDITOR.md): conversion rules, raw-MDX
handling, save workflow, security limits and known limitations.

Requires **Node 24** or newer and **pnpm 11** or newer (`engines` in `package.json`).

```bash
pnpm typecheck   # Astro check with the strict tsconfig (src, tests, scripts, config)
pnpm test        # conversion, console ops, editor/GitHub client, CMS libraries, runners, CI tooling
pnpm test:e2e    # headless browser run (secure browser defaults) against a mocked GitHub API
pnpm build       # production Astro build (also expands shared blocks and writes static redirects)
node scripts/validate-workflows.mjs  # parse all workflows and syntax-check runner scripts
pnpm test:integration:github  # opt-in real GitHub test; needs GITHUB_INTEGRATION_TOKEN + GITHUB_INTEGRATION_REPO (separate scratch repo)
```

`pnpm test:e2e` uses an installed Chrome/Edge (override with `E2E_BROWSER`) with normal
browser security (no `--disable-web-security`), can reuse a running dev server with
`E2E_ORIGIN`, and writes screenshots to `../_ref/e2e` by default (override with
`E2E_SHOTS`).

## Layout

```text
src/components/Head.astro     per-project accent + content policy
src/data/                     project list and accent presets
src/lib/projects.ts           data merged with the content folders
src/lib/project-meta.ts       accent colour validation and fallbacks
src/lib/dashboard.ts          pure dashboard totals and content-health model
src/lib/console/              path policy, link rewriting, page/asset operations, local draft storage
src/lib/cms/                  pure CMS libraries (models/store, history diff, publishing, content,
                              intelligence, SEO/redirects/analytics/reporting, permissions/activity,
                              automation/webhooks/schedule, import/export/ZIP, build outputs)
src/lib/editor/               MDX conversion, frontmatter, GitHub client, preview, URL policy,
                              code-fence meta, document stats/diagnostics, slash commands, source logic
src/pages/admin.astro         console shell (noindex, CSP, runtime config)
src/scripts/admin.ts          console shell, explorer, asset manager, dashboard, editor workspace and save workflow
src/scripts/console/          outline, inspector, command palette/global search and Studio shell/modules
src/scripts/editor/           Tiptap editor runtime, toolbar, bubble/slash menus, source editor, dialogs, node views
src/styles/tokens.css         palette and fonts for both themes
src/styles/theme.css          site styling, imported by Starlight
src/styles/admin.css          console shell and dashboard styling
src/styles/studio.css         Documentation Studio workspace styling
src/styles/editor.css         editor/toolbar styling
scripts/scheduled-publish.mjs    due schedule queue runner used by the workflow
scripts/cms-automation-runner.mjs automation rule runner used by the workflow
scripts/validate-workflows.mjs   local workflow YAML + runner script syntax validator
site.config.mjs               site/repository identity shared by build, console, e2e and tests
astro.config.mjs              site config, generated sidebar, fonts, sitemap/build output integration
.github/workflows/ci.yml      pull-request / manual CI: validation, unit tests, build + e2e
.github/workflows/deploy.yml  main-branch validation + build + e2e gating Pages deploy
.github/workflows/preview.yml pull-request preview build artifact (no production deploy)
.github/workflows/scheduled-publish.yml  every-15-minute due scheduled page updates
.github/workflows/cms-automation.yml     every-15-minute + push/PR/CI-completion/manual automation runs
.docs-cms/                    optional repository CMS JSON created on first save (templates, snippets,
                              blocks, folders, redirects, settings, schedule, automation, collaboration, activity)
```

## Deploy

Push to `main`. `.github/workflows/deploy.yml` installs with a frozen lockfile, runs
workflow validation, `pnpm typecheck`, `pnpm test`, `pnpm build` and the `e2e` job in
parallel, and publishes `dist/` to Pages only after build and e2e succeed; a failed check
stops the deploy. Pull requests and manual runs use `.github/workflows/ci.yml`, which runs
the same validation and checks plus a dependent `e2e` job against a located Chrome/Chromium
binary with normal browser security. `pnpm typecheck` runs `astro check` with the strict
`tsconfig.json` added in Phase 5 (`typescript`, `@astrojs/check` and `@types/node` are dev
dependencies). The opt-in real-GitHub integration test (`scripts/integration/github-real.mjs`)
requires a separate scratch repository and explicit environment variables and is not
run in CI. Workflow files are validated structurally locally by `scripts/validate-workflows.mjs`
but have not been executed on GitHub Actions in this environment.

The site URL, base path, repository, branch and file locations live in `site.config.mjs`.
`astro.config.mjs`, the console and the e2e suite import it; a custom Astro integration
keeps `/admin/` out of the generated sitemap while `public/robots.txt` disallows it.
At build time another hook expands synchronized reusable-block markers from
`.docs-cms/blocks.json` in generated HTML and writes static redirect pages from
`.docs-cms/redirects.json` (meta refresh + canonical + JS, never an HTTP 301; existing
routes are never overwritten).

The Studio workflows (preview artifact, scheduled publish, CMS automation and CI/deploy)
need the `GITHUB_TOKEN` permissions configured in those YAML files; automation webhooks
additionally need an optional `CMS_WEBHOOK_SECRET` repository secret and can be pinned to
exact hostnames with the optional `CMS_WEBHOOK_ALLOWED_HOSTS` repository variable. The
admin page CSP allows GitHub API plus the default Plausible/GA4 origins; extra analytics
origins are added at build time through `CMS_ANALYTICS_ORIGINS` (validated HTTPS origins
only). The admin token scopes and external infrastructure (live webhook receiver, analytics
proxy/auth, server-side authorization) are documented in [docs/STUDIO.md](docs/STUDIO.md).
