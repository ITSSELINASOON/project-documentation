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

Images uploaded from the editor are stored next to the page:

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
reported instead of claiming success. A conflict in the review dialog also offers a
**Reload from GitHub** action that discards the stale review and reopens the latest file.

## Page explorer and operations

The project rail is a hierarchical project -> folder -> page explorer. It supports
search (path or label), three sort orders (folders first, flat file path, flat title),
collapsible folders and multi-selection with a bulk action bar. Keyboard navigation:
Up/Down move focus between visible pages, Home/End jump to the ends, Enter opens the
focused page, Space toggles its selection and Shift+Up/Down extends the selection from
the anchor. On narrow screens the rail is the existing responsive drawer. The pure
rules live in `src/lib/console/page-paths.ts`; page operations and link rewriting live
in `src/lib/console/page-ops.ts`, `src/lib/console/link-rewrite.ts` and the shared route
helpers in `src/lib/editor/routes.ts`.

Path rules: a page path is relative to its project folder, lowercase, uses forward
slashes, ends in `.mdx` (`.md` and other Markdown extensions are rejected rather than
renamed), may not contain `.`/`..` segments or an `images` folder, and may not use a
reserved site route (`admin`, `_astro`, `pagefind`, `assets`, `images`, `mark`, `404`)
as its first segment or as a project slug. New-page paths are checked against a fresh
remote page listing before the editor opens, so a file or route collision that only
exists upstream is reported instead of overwritten.

Every page operation reads fresh GitHub state, validates the whole request, and commits
all of its changes as **one** commit with an `expectedShas` entry for every touched path
(and `null` for new files). Operations live in `src/lib/console/page-ops.ts` and are
unit-tested against the in-memory fake GitHub API:

- **Create** opens the editor with a new `.mdx` file; nothing is written until Save.
- **Rename/move** (single path, or a bulk destination folder that keeps each file name)
  validates destinations against a fresh remote tree, then builds a link-rewrite plan.
  If the plan would change anything, the dialog lists every affected page and asks for
  explicit confirmation: **Move and rewrite links** writes the move and rewritten pages
  together; **Move without rewriting** moves only and warns that links were left
  untouched. Links are resolved with the same route helpers as the dashboard, so only
  links that really point at a moved page (or live on a moved page) change. Relative
  links and standalone image blocks on moved pages are updated too; links inside
  preserved raw MDX/HTML blocks are never edited and are listed as warnings when they
  appear to target a moved page. Changing a link mark changes the block fingerprint, so
  only that block is regenerated; untouched blocks and unknown frontmatter keys keep
  their exact source.
- **Duplicate** (one or many, each with an editable project-relative target path) copies
  pages from fresh remote text and one commit. Relative links and images inside a copy
  in a different folder are rewritten to point back at the original targets; a
  same-folder copy stays byte-for-byte identical. Frontmatter is preserved.
- **Delete** (single or bulk) deletes the selected `.mdx` files in one commit after a
  fresh SHA read; a concurrent edit makes the delete conflict instead of removing a
  version the user never saw.
- **Project deletion** first reads fresh remote state and lists what is actually inside
  the folder. Its confirmation dialog is an explicit, typed warning stating the counts of
  pages, images and any other files in `<contentRoot>/<slug>/`, that every file in the
  folder is removed together with the project's entry in `projects.json` in one commit,
  and that it cannot be undone from the console. Other entries and unknown fields in
  `projects.json` are preserved; malformed JSON stops the delete instead of being
  overwritten. Destructive controls require the project slug to be typed.

Every operation result names the commit and states that the public site updates only
after the next GitHub Pages rebuild finishes. Moving or duplicating pages stays within
one project folder.

## Assets

Assets are repository files, not a separate store or URL scheme. They live in an
`images/` folder next to the pages that use them and are referenced with relative
Markdown paths:

```text
src/content/docs/<project>/images/<name>.<ext>          project-shared (asset manager default)
src/content/docs/<project>/<section>/images/<name>.<ext> section assets beside its pages
```

This convention was chosen per project/page rather than as content-addressed storage
because Astro's image pipeline resolves relative image imports next to the content that
references them, relative paths keep working in raw Markdown, the editor preview and the
built site, and no second asset URL scheme or manifest has to be kept in sync. The
asset manager's default upload folder is the project-shared `<project>/images/`
directory; its folder selector also offers each section's `images/` folder (including
folders that do not exist yet, which are created by the first upload). The editor's
insert/paste upload keeps staging images in `<page folder>/images/` so they travel with
the page and enter the same pending-image review flow.

`collectAssetInventory`, `uploadAssets`, `replaceAsset` and `deleteAsset` in
`src/lib/console/asset-ops.ts` implement the manager:

- **Inventory** walks `images/` folders in the selected scope (the open project, or all
  projects from the site-home view) and reads every content page to build a reference
  index. References are found from parsed image nodes and from raw Markdown/HTML `src`
  candidates, so an image inside a preserved raw block still counts. A failed directory
  listing is shown as an error state with **Try again**, never as an empty library; the
  editor's insert-image directory cache likewise only stores successful listings.
- **Upload** validates raster files (PNG, JPEG, WebP, GIF, AVIF; max 8 MB), lists the
  target folder fresh, and chooses deterministic names: `name.ext`, then `name-2.ext`,
  `name-3.ext`, and so on, also avoiding collisions inside the same batch. Existing
  files are never overwritten; new files are committed with `expectedShas: null` in one
  commit and the result lists the actual names chosen.
- **Replace** reuses the same repository path (and therefore every existing page
  reference) in one commit. The replacement must be a valid raster image whose MIME type
  matches the existing file extension; the fresh directory SHA guards against losing a
  concurrent replacement.
- **Delete** lists the folder fresh for the expected SHA and scans fresh page text first.
  If any page still references the image, deletion is refused with a validation error
  naming the referencing pages and nothing is written; otherwise the file is removed in
  one commit. Each card also shows its page references and a relative Markdown snippet
  for reusing the image from a page.

## Conflicts and static rebuilds

All console mutations follow the same transactional pattern: re-read the remote state
the plan depends on, validate the complete payload, then perform one commit through the
Git Data API with `expectedShas` for every file that is created, updated or deleted.
Before writing, `commitFiles` verifies each expected SHA against the current remote
blob; a mismatch, an upstream conflict or a file that vanished raises a conflict before
any blob, tree or ref is changed. Operation dialogs show the error inline, and conflict
errors add a **Reload from GitHub** action that clears stale selection and reloads the
explorer or asset inventory so the user can retry against current data. Delete and
project-delete failures after their confirmation dialog use an error dialog with the
same reload action. Nothing from a failed attempt is presented as saved.

The console talks to a static Astro + Starlight site published on GitHub Pages. A
commit updates GitHub immediately, but created, moved, duplicated or deleted pages and
uploaded, replaced or deleted images become visible on the public site only after the
Pages workflow rebuilds and deploys from the branch. The console does not read Actions
or deployment status (its token intentionally has no workflow permissions), so it
reports the commit and clearly explains the rebuild delay in operation results, dialog
copy and the project workspace's **Static site publishing** note; it never claims the
live site has already changed.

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
model/health checks. `tests/console-paths.test.ts`, `tests/console-assets.test.ts`,
`tests/console-link-rewrite.test.ts`, `tests/console-ops.test.ts` and
`tests/console-asset-ops.test.ts` cover slug/path validation, reserved routes and
collisions, image validation and reference scanning, link-rewrite planning, and every
transactional page/asset mutation against the fake GitHub API: expected-SHA conflicts
(including held GETs), move with and without link rewriting, duplicate collision and
target rewriting, delete, project-tree deletion preserving unknown `projects.json`
fields, deterministic upload names, replace format/SHA guards, referenced-image delete
blocking, and failed directory listings not being cached as empty.

`pnpm test:e2e` starts (or reuses) the Astro dev server, drives a locally installed
Chrome/Edge through CDP and intercepts `api.github.com` with an in-memory repository.
It exercises connecting, the dashboard (counts, commits, provenance, loading, error,
retry and post-edit refresh), editing, image upload, preview, review/commit, new page
and source dialog, then the explorer (hierarchy, search, sort, collapsible folders,
keyboard focus and selection), the asset manager (inventory with references, blocked
delete of a referenced image, listing error and retry, collision-suffixed upload,
replace, delete of an unreferenced image), duplicate collision and conflict reload,
rename/move with link-rewrite confirmation, decline and acceptance, bulk delete with
conflict recovery, and a project creation/deletion showing the explicit warning. It
fails on browser console/runtime errors. Environment overrides:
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
- Rename/move link rewriting covers Markdown links and standalone image blocks in page
  bodies. Links inside preserved raw MDX/HTML blocks are reported as warnings and left
  alone, and frontmatter references such as `hero.image` are not rewritten.
- Moves and duplicates stay inside one project folder; site-home root pages are opened
  and edited normally but are not offered the bulk move/duplicate/delete actions.
- The asset manager commits uploads, replacements and deletions straight away rather
  than through the page review dialog; destructive deletes still ask for confirmation,
  and referenced images are refused.
- Static Pages builds take time: a committed page or image change is not live until the
  next rebuild finishes, and the console cannot observe when that happens.
- A real commit still requires a user-supplied token and network access to GitHub; the
  automated browser test uses a mocked API.
- The dashboard shows a point-in-time snapshot; it does not poll and does not show
  Actions, deployment, traffic or analytics status. Use the linked workflow runs page
  on GitHub for build logs and deploys.
- Editor menu headings are limited to H1-H4; deeper Markdown headings are preserved
  rather than exposed as a menu option.
