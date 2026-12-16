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
visual editor for these pages. Paste a fine-grained GitHub token with repository-scoped
**Contents: Read and write**, pick a project and page, edit with the toolbar, and use
**Save** to review and commit. Pages stay Markdown/MDX; images uploaded from the editor
are committed under the page's `images/` directory.

The editor is described in [docs/EDITOR.md](docs/EDITOR.md): conversion rules, raw-MDX
handling, save workflow, security limits and known limitations.

```bash
pnpm test        # conversion, GitHub client and preview tests
pnpm test:e2e    # headless browser run against a mocked GitHub API
pnpm build       # production Astro build
```

## Layout

```text
src/components/Head.astro     per-project accent + content policy
src/data/                     project list and accent presets
src/lib/projects.ts           data merged with the content folders
src/lib/editor/               MDX conversion, frontmatter, GitHub client, preview
src/pages/admin.astro         console shell
src/scripts/admin.ts          console data + save workflow
src/scripts/editor/           Tiptap editor runtime and toolbar
src/styles/tokens.css         palette and fonts for both themes
src/styles/theme.css          site styling, imported by Starlight
src/styles/admin.css          console shell styling
src/styles/editor.css         editor/toolbar styling
astro.config.mjs              site config, generated sidebar, fonts
```

## Deploy

Push to `main`. `.github/workflows/deploy.yml` builds with pnpm and publishes `dist/`
to Pages.

The site uses `site` + `base` in `astro.config.mjs`; if the repository is renamed both
must change, together with `siteBase` in `src/pages/admin.astro`.
