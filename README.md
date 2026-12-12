# Voxel World docs

Documentation site for the Voxel World Luau module, built with Astro and Starlight and
published from this repository with GitHub Pages.

- **Live site:** https://itsselinasoon.github.io/voxelworld-docs/
- **Dashboard:** https://itsselinasoon.github.io/voxelworld-docs/admin/

## Editing without touching git

Open the dashboard, connect it once, and everything else is forms.

### 1. Create the token (once)

1. Go to <https://github.com/settings/personal-access-tokens/new>.
2. Name it anything, set an expiry you are comfortable with.
3. Repository access: **Only select repositories**, then pick `voxelworld-docs`.
4. Permissions: **Contents - Read and write**. Nothing else is needed.
5. Generate it and copy the value.

### 2. Connect

Open `/admin/`, paste the token, press **Connect**. It is kept in this browser's
localStorage only - it is never written into the repository, and the site itself is
public and static, so the token is the only thing that can write.

Press **Sign out** (or clear site data) to remove it. Revoking the token in GitHub also
works and nothing breaks until the next save.

### 3. Edit

| Action | How |
| --- | --- |
| Open a page | Pick it in the left list |
| Change text | Edit the Markdown pane, `Preview` to check formatting |
| Change the browser tab title | The `Title` field |
| Change the search result summary | The `Description` field |
| Move a page up or down in the sidebar | The `Sidebar order` number, lower is higher |
| Add a page | **New page**, type a path such as `guides/streaming` |
| Delete a page | **Delete page** |

Every save is a commit to `main`. The Actions workflow rebuilds the site and GitHub
Pages is live about a minute later. The status line links to the commit it created.

## What the dashboard cannot do

It edits `src/content/docs/` only. For theming, layout, the landing hero or the
workflow, edit the files and push - see below.

## Local development

```bash
pnpm install
pnpm dev        # http://localhost:4321/voxelworld-docs/
pnpm build      # static output in dist/
pnpm preview    # serve the built output
```

Requires Node 20+ and pnpm 11.

## Layout

```text
src/content/docs/        every page; the sidebar is generated from this folder
src/assets/              brand marks and the landing graphic
src/pages/admin.astro    the dashboard shell
src/scripts/admin.ts     dashboard logic (GitHub Contents API)
src/styles/tokens.css    palette and fonts for both themes
src/styles/theme.css     site styling, imported by Starlight
astro.config.mjs         site config, navigation, fonts
```

## Page conventions

```mdx
---
title: Editing voxels            # page title and sidebar label
description: One sentence.        # search results and meta tags
sidebar:
  order: 10                      # lower sorts higher; folder order = lowest child
---
```

- Start body content at `##`. Starlight renders `title` as the page heading, so a body
  `#` heading would duplicate it.
- Link between pages with relative paths (`../guides/saving/`), never with the
  `/voxelworld-docs` prefix, so the site keeps working if it moves.
- `sidebar:hidden: true` keeps a page reachable by URL but out of the navigation.
- Navigating folders are plain directories; `guides/` and `api/` become sidebar groups.

## Deploy

Push to `main`. `.github/workflows/deploy.yml` builds with pnpm and publishes `dist/`
to Pages. For the very first deploy, set **Settings - Pages - Source** to
**GitHub Actions**.

The site uses `site` + `base` in `astro.config.mjs`. If the repository is ever renamed,
update both.
