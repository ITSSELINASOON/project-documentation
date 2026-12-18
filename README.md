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
never applied automatically and are never committed until Save. GFM table limits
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
live site and workflow runs. It does not read Actions or deployment status (that needs
`Actions: read`, which the console does not request), so publishing is described as an
Astro + Starlight rebuild rather than reported as a deploy state. Because the site is a
static Astro + Starlight Pages build, created, moved, duplicated or deleted pages and
changed images are committed to GitHub straight away but appear on the live site only
after the next Pages rebuild finishes; the console says so in its operation results and
does not pretend to know when that build has completed. The `/admin/` page is `noindex`,
excluded from the sitemap and disallowed in `public/robots.txt`.

The editor is described in [docs/EDITOR.md](docs/EDITOR.md): conversion rules, raw-MDX
handling, save workflow, security limits and known limitations.

Requires **Node 24** or newer and **pnpm 11** or newer (`engines` in `package.json`).

```bash
pnpm test        # conversion, Phase 3 console ops, Phase 4 editor/draft logic, GitHub client, preview tests
pnpm test:e2e    # headless browser run against a mocked GitHub API (Phase 3 + Phase 4 workspace flows)
pnpm build       # production Astro build
```

`pnpm test:e2e` uses an installed Chrome/Edge (override with `E2E_BROWSER`), can reuse a
running dev server with `E2E_ORIGIN`, and writes screenshots to `../_ref/e2e` by default
(override with `E2E_SHOTS`).

## Layout

```text
src/components/Head.astro     per-project accent + content policy
src/data/                     project list and accent presets
src/lib/projects.ts           data merged with the content folders
src/lib/project-meta.ts       accent colour validation and fallbacks
src/lib/dashboard.ts          pure dashboard totals and content-health model
src/lib/console/              path policy, link rewriting, page/asset operations, local draft storage
src/lib/editor/               MDX conversion, frontmatter, GitHub client, preview, URL policy,
                              code-fence meta, document stats/diagnostics, slash commands, source logic
src/pages/admin.astro         console shell (noindex, CSP, runtime config)
src/scripts/admin.ts          console shell, explorer, asset manager, dashboard, editor workspace and save workflow
src/scripts/console/          outline and inspector/frontmatter panel controllers
src/scripts/editor/           Tiptap editor runtime, toolbar, bubble/slash menus, source editor, dialogs, node views
src/styles/tokens.css         palette and fonts for both themes
src/styles/theme.css          site styling, imported by Starlight
src/styles/admin.css          console shell and dashboard styling
src/styles/editor.css         editor/toolbar styling
site.config.mjs               site/repository identity shared by build, console, e2e and tests
astro.config.mjs              site config, generated sidebar, fonts, sitemap integration
.github/workflows/ci.yml      pull-request / manual CI: install, test, build
.github/workflows/deploy.yml  main-branch test gate + Pages build and deploy
```

## Deploy

Push to `main`. `.github/workflows/deploy.yml` runs `pnpm test`, builds with pnpm and
publishes `dist/` to Pages. Pull requests and manual runs use `.github/workflows/ci.yml`.
No TypeScript typecheck step is wired up yet (it would need `typescript` and
`@astrojs/check` as dev dependencies); the Astro build and Node test runner are the
current gates.

The site URL, base path, repository, branch and file locations live in `site.config.mjs`.
`astro.config.mjs`, the console and the e2e suite import it; a custom Astro integration
keeps `/admin/` out of the generated sitemap while `public/robots.txt` disallows it.
