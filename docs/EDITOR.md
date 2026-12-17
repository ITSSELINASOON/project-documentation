# Documentation console: architecture and limitations

This repository keeps Astro + Starlight as the publishing engine and GitHub as the
source of truth. The `/admin` page is a browser-only console: it reads pages through
the GitHub Contents API, edits them in a Tiptap WYSIWYG editor, commits the result
through the GitHub Git Data API, and offers a GitHub-backed dashboard. There is no
server, database or secret in the repository.

```text
GitHub repository
      │  Contents API / Git Data API
      ▼
Admin console (/admin) ──► Tiptap editor ──► editor document JSON
      │                                        │
      │                                  MDX parser / serializer
      │                                        │
      └────────────── Markdown + MDX ◄─────────┘
                              │
                              ▼
                     Astro + Starlight build
                              │
                              ▼
                     GitHub Pages
```

## Content model

`src/lib/editor/types.ts` defines a plain ProseMirror/Tiptap JSON document. Nothing in
the conversion layer imports Tiptap, so parsing and serialization are unit-tested in
Node without a browser.

Every top-level block can carry three internal attrs:

- `source` - the exact Markdown/MDX the block was parsed from;
- `gap` - the exact whitespace before the block;
- `sig` - a fingerprint of the block's editable content at load time.

When a page is saved, a block whose fingerprint still matches is written back from
`source` verbatim. Only blocks that actually changed are regenerated. This is what
keeps edits local, preserves untouched YAML comments and keeps unsupported MDX intact.

### Supported blocks

Headings 1-6, paragraphs, bold/italic/underline/strikethrough/inline code, links,
text colour, alignment, bullet/ordered/task lists (nested), blockquotes, GFM tables,
fenced code blocks, images, admonitions (`:::note`, `:::tip`, `:::caution`,
`:::danger`), horizontal rules, imports/exports and opaque raw MDX blocks.

The block-type menu offers Paragraph and Heading 1-4. A Heading 1 in the page body is
allowed but produces a validation warning, because Starlight already renders the
frontmatter `title` as the page heading; existing Markdown with deeper heading levels is
parsed and preserved.

### Unsupported MDX

JSX/HTML blocks, MDX expressions and component trees (for example `<FileTree>` or
`<div class="vw-meta">`) are parsed as `mdxBlock` atoms. The editor shows them as
labelled preserved-content cards; they are never executed or rendered as HTML. Their
exact source can be edited through the card's **Edit source** button or the full-file
source modal. Inline JSX inside a paragraph makes that paragraph a preserved block
rather than risking a partial conversion.

### Serialization conventions

- Edited paragraphs and headings are emitted as ordinary Markdown.
- Paragraph/heading alignment has no Markdown syntax, so a hidden HTML comment marker
  (`<!-- ad:align=center -->`) precedes the block. It is valid MDX, renders nothing,
  and is read back by the parser.
- Images without sizing/caption use `![alt](src)`. Sizing and captions have no
  standard Markdown syntax, so they ride in the title as
  `![alt](src "ad:image w=60 c=Caption")`. A build-time rehype plugin
  (`src/lib/markdown-images.mjs`) turns that title into a styled `<img>` or a
  `<figure class="vw-figure">` with a `<figcaption>` after Astro has optimised the
  image, so the published HTML keeps Astro's hashed `srcset`. The parser also
  recognises the legacy HTML `<img style>` / `<figure>` forms.
- Tables are GFM pipe tables with a `:---:` alignment row. Merged cells cannot be
  represented and are rejected with a warning before save.
- Code blocks keep the fence info string (language + optional Expressive Code meta).

## Build integration

Astro's default Markdown processor has no rehype hook. `astro.config.mjs` therefore
opts into the unified processor from `@astrojs/markdown-remark` and runs the image
metadata plugin there. A comparison build of the current content produced identical
visible text, heading IDs and callout markup with both processors. Astro's prerender
step resolves the Sätteri native binding from the project root, so
`pnpm-workspace.yaml` hoists the `@bruits/*` platform packages (`publicHoistPattern`).

`site.config.mjs` is the single source for the site origin, Pages base path, repository,
branch and data file locations. It is imported by `astro.config.mjs`, `admin.astro`/the
console bundle, the e2e suite and Node tests. A custom integration appended after
Starlight removes `/admin/` from the generated sitemap; `public/robots.txt` disallows it
and the page carries `noindex, nofollow`.

## Saving

Save is explicit. The console validates the page (including a serialize → parse
round-trip guard), shows a change review, and only then commits. A page, its uploaded
images and any changed project data go into **one** commit through
`GitHubClient.commitFiles` (blobs → tree → commit → ref). Expected file SHAs are
verified first, so a file changed elsewhere produces a conflict instead of silently
overwriting someone else's edit.

Uploaded images are stored next to the page:

```text
src/content/docs/<project>/<section>/images/<name>.<ext>
```

and referenced relatively (`./images/<name>.<ext>`), so Astro can optimise and publish
them. Raster formats only (png, jpeg, webp, gif, avif), maximum 8 MB.

The page, pending uploads and project metadata share one commit. While a save is in
flight the review dialog is marked busy and cannot be dismissed, and navigation guards
warn before leaving with unsaved page, frontmatter or pending-image changes. A source
dialog remembers the page and SHA it opened; applying stale source or discarding those
source edits is guarded. The review step revalidates the serialized page, checks the
revision, and requires the reloaded GitHub contents to match what was just written; if
someone edited the file in the meantime, the local edit is kept and the conflict is
reported instead of claiming success.

## Security

The console authenticates with a **fine-grained GitHub personal access token** that
the user pastes into the page. That is the only practical way to write to a repository
from a GitHub Pages-hosted static site without adding a backend.

- The token is kept in `sessionStorage` by default. `localStorage` is used only if the
  user ticks **Remember on this device**.
- Sign out clears both stores; the token is never written to the repository, logs or
  page content.
- Use a token scoped to this repository with **Contents: Read and write** and
  **Metadata: Read**. Revoke it when it is no longer needed. Do not grant `Actions:
  read`, `Administration`, `Pages` or workflow permissions; the console does not use
  them.
- **Residual risk:** any script that manages to execute in the console origin can read
  the token. The page therefore has a strict CSP (`default-src 'self'`; GitHub API only
  in `connect-src`; images only from self, `data:`, `blob:` and
  `raw.githubusercontent.com`; `object-src`/`base-uri`/`form-action` denied), the
  preview runs in a sandboxed iframe with scripts disabled, repository strings are
  escaped, and Markdown is never rendered into the console DOM. This reduces the attack
  surface but cannot make a browser-stored token as safe as a server-side secret.
- A shared URL policy (`src/lib/editor/url-policy.ts`) governs links, images, editor
  dialogs, validation and preview: dangerous schemes (`javascript:`, `vbscript:`,
  `data:` links), protocol-relative URLs and backslash URLs are rejected, while the
  preview accepts a resolver-returned `data:image/...` result only from its own image
  resolver. Accent colours from repository data are validated and replaced with safe
  fallbacks in `src/lib/project-meta.ts` before reaching CSS.
- A fully hardened deployment would use a small server or GitHub App with short-lived
  tokens. GitHub Pages alone cannot hold a server-side secret, so this console
  documents the limitation rather than pretending otherwise.

## Dashboard

The **Dashboard** view opened after connecting (and from the top-bar **Dashboard**
button) is read-only and uses the same token and GitHub API:

- **Totals** - projects from the project list, pages and word counts from the files
  under the configured content root, and files under `images/` folders, computed from
  one snapshot of repository text.
- **Content health** - a calculated list of issues with page path and rule: missing
  frontmatter title or description, page validation errors/warnings, and relative
  internal links that do not resolve to a page route in the snapshot. Checks are shown
  with their definitions and issue counts, not as an opaque score.
- **Recent commits** - the newest commits from `GET /repos/{owner}/{repo}/commits` for
  the configured branch, with SHA, author, date, message and a GitHub link. The header
  states the repository, branch, snapshot time and number of commits loaded.
- **Publishing** - explains that this is a static Astro + Starlight GitHub Pages build
  started by commits on the branch, and links to the live site, repository and the
  deploy workflow runs page. The console does not read Actions runs, Pages deployments,
  traffic or analytics because that would need scopes outside the minimal token; it
  deliberately reports no deployment status.
- **States** - loading, empty (no commits), error with **Try again**, and **Refresh**
  are explicit. Each refresh re-reads projects, pages, images and commits rather than
  showing cached numbers. A stale refresh result is ignored if the user navigated away.

The pure calculation lives in `src/lib/dashboard.ts` and is unit-tested without a
browser; the console only gathers the snapshot and renders the model.

## Preview

The preview is a client-side approximation of Starlight built by
`src/lib/editor/preview.ts` and rendered into a script-free sandboxed iframe. It
supports the blocks above, including heading/table/image/code/admonition styling and
the site palette. It does **not** execute MDX/JSX components, run Expressive Code
plugins, or load the Starlight stylesheet itself. Unsupported MDX appears as a labelled
placeholder. The production build remains the authoritative rendering.

## Tests and CI

```bash
pnpm test              # Node test runner: conversion, GitHub client, dashboard, policies, preview
pnpm build             # production Astro build
pnpm test:e2e          # headless browser run against a mocked GitHub API
```

Requires Node 24+ and pnpm 11+ (`engines` in `package.json`). `pnpm test` covers the
conversion round-trips (every page in `src/content/docs` byte-for-byte), edited-block
serialization, frontmatter preservation, raw MDX, CRLF pages, tables, images, callouts,
malformed input, the GitHub client and fake API (including commit history queries),
shared URL link/image policy, accent validation, the preview renderer and the dashboard
model/health checks.

`pnpm test:e2e` starts (or reuses) the Astro dev server, drives a locally installed
Chrome/Edge through CDP and intercepts `api.github.com` with an in-memory repository.
It exercises connecting, the dashboard (counts, commits, provenance, loading, error,
retry and post-edit refresh), editing, image upload, preview, review/commit, new page
and source dialog, and fails on browser console/runtime errors. Environment overrides:
`E2E_BROWSER` (browser executable), `E2E_ORIGIN` (use an existing server instead of
starting one), `E2E_SHOTS` (screenshot directory; defaults to `../_ref/e2e`).

Both `.github/workflows/deploy.yml` and `.github/workflows/ci.yml` run `pnpm test`
before `pnpm build`; `deploy.yml` publishes on `main`, while `ci.yml` runs on pull
requests and manual dispatch. No typecheck step is wired up yet, because it would
require adding `typescript` and `@astrojs/check` dev dependencies.

## Known limitations

- Raw JSX/HTML/MDX is editable only as source, not visually. This is deliberate.
- The preview does not execute MDX, so component-heavy pages look approximate there.
- GFM tables cannot represent merged cells, nested tables or block content in cells.
  The toolbar refuses to insert images, code blocks, callouts or nested tables inside
  a table cell, and the save-time round-trip guard blocks any construct the table
  serializer would drop instead of writing a lossy page.
- Hero image objects (`hero.image.file`) are preserved but not edited visually; the
  visual hero fields cover title/tagline and string image paths.
- Draft status is not a Starlight feature; use **Hide from sidebar** (`sidebar.hidden`).
- Image upload is limited to raster formats; SVG is rejected because it can carry
  script content.
- A real commit still requires a user-supplied token and network access to GitHub; the
  automated browser test uses a mocked API.
- The dashboard shows a point-in-time snapshot; it does not poll and does not show
  Actions, deployment, traffic or analytics status. Use the linked workflow runs page
  on GitHub for build logs and deploys.
- Editor menu headings are limited to H1-H4; deeper Markdown headings are preserved
  rather than exposed as a menu option.
