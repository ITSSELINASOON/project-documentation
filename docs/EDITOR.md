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

Headings 1-6, paragraphs, bold/italic/underline/strikethrough/inline code, highlight
(`<mark>`), superscript (`<sup>`), subscript (`<sub>`), links, text colour, alignment,
bullet/ordered/task lists (nested), blockquotes, GFM tables, fenced code blocks, images,
admonitions (`:::note`, `:::tip`, `:::caution`, `:::danger`), horizontal rules,
imports/exports and opaque raw MDX blocks.

The block-type menu offers Paragraph and Heading 1-6, and the keyboard shortcut
Ctrl/Cmd+Alt+1–6 applies the matching heading level. A Heading 1 in the page body is
allowed but produces a validation warning, because Starlight already renders the
frontmatter `title` as the page heading; existing Markdown with deeper heading levels is
parsed and preserved.

### Unsupported MDX

JSX/HTML blocks, MDX expressions and component trees (for example `<FileTree>` or
`<div class="vw-meta">`) are parsed as `mdxBlock` atoms and imports as `mdxImport`
atoms. The editor shows them as labelled preserved-content cards; they are never
executed or rendered as HTML. A card shows the first source line by default and can
expand to the full source without editing it; the exact source can be edited through
the card's **Edit source** button or the Source mode/modal. Inline JSX inside a paragraph
makes that paragraph a preserved block rather than risking a partial conversion.

### Serialization conventions

- Edited paragraphs and headings are emitted as ordinary Markdown.
- Highlight, superscript and subscript marks serialize to inline `<mark>`, `<sup>` and
  `<sub>` HTML, which is supported by MDX and CommonMark. The parser reads the same
  tags back as formatting marks, so they stay editable visually.
- Paragraph/heading alignment has no Markdown syntax, so a hidden HTML comment marker
  (`<!-- ad:align=center -->`) precedes the block. It is valid MDX, renders nothing,
  and is read back by the parser.
- Images without sizing/caption/alignment/title use plain `![alt](src)`. Sizing,
  captions, alignment and tooltip titles have no standard Markdown syntax, so they ride
  in the title as `![alt](src "ad:image w=60 a=center t=Tooltip c=Caption")` (each token
  is written only when set; captions and titles are URL-encoded). A build-time rehype
  plugin (`src/lib/markdown-images.mjs`) turns that title into styled `<img>` and, when
  a caption exists, a `<figure class="vw-figure">` with `<figcaption>` after Astro has
  optimised the image, so the published HTML keeps Astro's hashed `srcset`.
  `a=center` / `a=right` emit block display with auto margins, `a=left` emits the default
  block image, and a real `title` attribute is restored from `t=`. The parser also
  recognises the legacy HTML `<img style>` / `<figure>` forms.
- Tables are GFM pipe tables with a header row and a `:---:` alignment row. Column
  alignment is applied to every cell in the column so the header alignment row persists;
  merged cells, header columns and explicit column widths have no GFM representation and
  are not offered as lossy controls (see **GFM table limitations** below).
- Code fences keep the language and any Expressive Code meta verbatim. The editor reads
  and writes the two Expressive Code-compatible tokens it manages — `title="…"` and a
  bare `{1,3-5}` line-range marker — and preserves every other token (`wrap`,
  `frame="none"`, labelled markers, `ins={…}`, and so on) exactly as typed.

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

## Editing workspace

The editor is a three-panel workspace inside the existing project console: the project
explorer rail stays on the outside, and the page workspace adds a collapsible **Outline**
panel on the left, the toolbar/editing canvas/status bar in the centre, and a
collapsible **Inspector** panel on the right. On viewports up to 64rem wide the two side
panels float over the canvas instead of squeezing it; their toggles and collapse buttons
work at every width. The page header keeps the path, badge, live link, title field, mode
tabs, panel toggles, **Details** (focuses the frontmatter inspector), **Full source**
(opens the complete page Markdown/MDX, frontmatter and body, in a large modal editor
for quick whole-page edits; Apply reparses it into the page), **Move/Duplicate/Delete**,
and **Save**.

### Visual, Source and Preview modes

The three tabs share one working document:

- **Visual** is the Tiptap editor with the grouped toolbar, bubble toolbar, slash menu
  and contextual node controls.
- **Source** is a full-page Markdown/MDX editor (`src/scripts/editor/source-editor.ts`):
  a transparent textarea over a syntax-highlighted `<pre>` layer (reusing the bundled
  lowlight/highlight.js Markdown grammar), a line-number gutter, smart Enter for lists
  and indented braces, Tab/Shift+Tab block indentation, bracket auto-pairing, matching
  and an unclosed-bracket status check, and a Ctrl/Cmd+F find/replace bar. Fenced code
  content stays in normal body ink rather than being emphasised as a highlighted block.
  No CodeMirror or Monaco dependency was added.
- **Preview** renders the live Tiptap document as a script-free sandboxed iframe using
  `src/lib/editor/preview.ts` (approximate Starlight styling; the production build is
  authoritative).

Switching away from Source parses the buffer first (`parsePage`). If the frontmatter or
source cannot be parsed, the console stays in Source mode, shows the diagnostic above
the editor and refuses to switch or open the review modal, so typed source is never
silently discarded. A valid buffer updates the shared page snapshot, Tiptap document,
inspector and preview. Line endings are preserved: the source buffer is edited
normalised to LF and converted back to the page's original EOL (`crlf`/`lf`) using the
snapshot's recorded `eol` when applied, saved or stored in a draft. When visual editing
produces the buffer, the serializer's provenance rules (`source`/`gap`/`sig`) still keep
untouched blocks, pristine raw MDX and unknown frontmatter byte-for-byte.

### Toolbar, contextual controls and keyboard

The primary toolbar row is grouped: undo/redo, block type (H1–H6), inline marks
(bold, italic, underline, strikethrough, inline code, highlight `<mark>`, link), text
colour, a **More** popover (superscript, subscript, clear formatting), **Lists**
(bullet, numbered, task, indent/outdent), **Alignment** (left, center, right), and an
**Insert** menu (image, table, code block, callout, horizontal divider). Grouping keeps
the row compact; every control is a native button/select with `aria-label`,
`aria-pressed` or `disabled` state.

A second contextual row appears only when the cursor is inside a matching block:

- **Table**: add/delete rows and columns, toggle header row, align the current column,
  delete table. Merge cells, split cell and header-column toggle are rendered **disabled**
  with explanatory tooltips, and the table dialog states the same limit (see **GFM table
  limitations** below).
- **Code block**: language select, title/filename input, highlighted-lines input (with
  inline validation for `1,3-5` syntax), copy and remove.
- **Callout**: kind select, inline title and unwrap (removes the wrapper and keeps the
  content).

Selecting text in the visual editor shows a floating **bubble toolbar** with bold,
italic, underline, strike, inline code, highlight, link, a text-colour popover, turn
into Heading 2 / quote, and clear formatting. Its controls prevent the default
`mousedown` so the ProseMirror selection is preserved, and it is clamped to the viewport.

Typing `/` at the start of a paragraph/heading or after whitespace opens a searchable,
grouped **slash command** menu (`Blocks`, `Lists`, `Insert`) filtered by what is typed.
Arrow keys move the selection, Enter/Tab runs the command after deleting the `/query`
trigger, and Escape closes the menu without deleting the typed text. Commands reuse the
same editor commands and dialogs as the toolbar; embeds the static Starlight build does
not support (iframes/video) are deliberately absent.

Keyboard shortcuts are listed in the in-app **Shortcuts** dialog (also opened with `?`
when not typing in a field): bold/italic/underline, Ctrl/Cmd+Shift+X strikethrough,
Ctrl/Cmd+Shift+K link in the visual editor, Ctrl/Cmd+Alt+1–6 headings,
Ctrl/Cmd+Shift+7/8/9 lists, undo/redo, Ctrl/Cmd+S (saves the local draft, then opens the
commit review), Ctrl/Cmd+F (source find bar, or a visual find bar with match count,
Prev/Next and Escape to close) and Escape for dialogs/menus. Global shortcuts add
Ctrl/Cmd+K for the command palette, Ctrl/Cmd+Shift+F for global search,
Ctrl/Cmd+Alt+N for a new page, Ctrl/Cmd+Alt+H for the current page's revision history,
Ctrl/Cmd+Shift+O to toggle the outline and Ctrl/Cmd+Alt+M to cycle editor modes. Shortcuts
are ignored during IME composition. The shortcut keymap is registered at high extension
priority so the slash-menu key bridge can consume Arrow/Enter/Tab/Escape while the menu
is open.

### Code blocks

The code context toolbar and the **Insert > Code block** dialog support the same
Expressive Code-compatible metadata: a language (plain text, Luau, Lua, JavaScript,
TypeScript, Python, HTML, CSS, JSON, YAML, Bash, PowerShell, C, C++, C#, Java, Rust, SQL
and Markdown), a `title="…"` frame title, and a bare `{1,3-5}` line-highlight marker.
Unknown tokens already present in the fence meta are preserved verbatim by
`updateCodeMeta`; the editor never rewrites them. Fence meta round-trips through
parse/serialize unchanged.

Visually, a custom code block node view wraps the editable code in an Expressive-Code-like
frame with a language badge, title label, Copy button, line-number gutter and highlight
bands. The gutter is an **editor guide**: the site's installed Expressive Code 0.44.4
configuration does not enable the line-number plugin, so line numbers are not claimed to
appear on the built site. `title="…"` and `{1,3-5}` are the fence options supported by
the installed Expressive Code frames/text-markers plugins. The preview renders the code
title and highlighted lines as well; a block with highlighted lines is shown as plain
escaped per-line spans (syntax colours are kept for unmarked blocks) and unknown MDX
options are not approximated.

### Images in the editor

The image dialog has three tabs when inserting: **Upload** (staged pending upload beside
the page, validated as PNG/JPEG/WebP/GIF/AVIF up to 8 MB, committed with the page),
**Repository** (the project's images from the shared Phase 3 asset inventory, resolved to
page-relative `src` and loaded lazily with search and explicit loading/error/empty
states), and **From URL** (scene-checked external or root-relative URL). Common fields
set alt text, tooltip title, caption, width as a percentage (or natural width; height
follows the aspect ratio) and alignment (left/center/right). The **Image properties**
dialog edits the selected image's src, alt, title, caption, width and alignment without
re-uploading it; changing the destination does not move a file. Selecting an image shows
node-view buttons: **Edit image**, **Replace** (in-place file replacement through the
Phase 3 replace workflow: staged pending images are replaced in the pending buffer, while
committed repository images are replaced by a single guarded `replaceAsset` commit with
the format matching the existing extension and a refreshed image cache/version query),
and **Remove** (removes the node from the page, never deletes the repository file). Plain
Markdown block images cannot be wrapped in links; linked images are only preserved as
opaque source.

### Outline and inspector

The **Outline** panel is built from `collectOutlineHeadings()` in
`src/lib/editor/document-stats.ts`: a collapsible nested heading tree (H1–H6) with the
active heading following the cursor/selection, rebuilt on a debounce so headings can be
added or removed without stale indices. Clicking a heading navigates the visual editor or
the matching source line (source mapping skips fenced code blocks). Duplicate heading
texts are handled by heading index/position, not by text matching. With no headings the
panel shows an explanatory empty state.

The **Inspector** panel has four sections:

- **Document** live statistics: words, characters, paragraphs, headings, images, code
  blocks, tables and estimated reading time, all computed from the document model; the
  status bar mirrors the live word count and reading time.
- **Validation**: `validatePage()` errors/warnings plus live diagnostics from
  `collectDocumentDiagnostics()` — duplicate heading IDs, empty sections, broken relative
  internal page links (checked against the loaded project page routes), missing local
  image files (verified lazily via GitHub directory listings, ignoring failed listings),
  and a preserved-blocks note when unsupported MDX/HTML blocks are kept verbatim.
- **Local draft**: the draft state, a **Save local draft** button and a
  **Discard local changes…** button.
- **Frontmatter**: a **Form** mode (title, description, sidebar label/order/hidden,
  template, splash hero title/tagline/image) and a **YAML** mode that edits the raw
  frontmatter text directly. Switching modes validates the typed YAML before replacing
  the other buffer; only the frontmatter block changes, the body stays untouched.
  Malformed or scalar YAML is rejected inline, and keys not shown in the form stay in
  the raw frontmatter and are listed under **Preserved frontmatter keys**. The **Apply**
  button applies form or YAML edits to the open page and marks it dirty; nothing is
  committed until Save.

### Local drafts, autosave and three-way conflict resolution

Unsaved work is kept in **this browser's** `localStorage` under
`vw.docs.draft:<encoded repo>:<branch>:<path>`. A draft stores the full page source
(with its original EOL), the `baseSha` it was based on, the original remote source
(`baseContent`) it started from, metadata, the last update time and any pending staged
images as base64 data so a refresh does not lose an uploaded image. Edits schedule a
debounced autosave (700 ms) shown as **Saving locally…** then **Saved locally** in the
status bar and Inspector; Ctrl/Cmd+S flushes the draft before opening the commit review,
and `beforeunload` writes it synchronously. Writes prune older drafts, drop the oldest
entries under quota pressure, and report a failure without crashing if storage is
unavailable or full. Local drafts are never synced to GitHub and are not visible in
other browsers/devices.

When a page is opened, the console reads the GitHub version first and never applies a
local draft automatically. If a non-redundant draft exists, a banner shows when it was
saved (and whether it carries staged images) with **Restore draft** and **Discard
draft** actions. When the remote file's SHA matches the draft's `baseSha`, restoring
loads the draft directly and marks the page dirty without committing anything. When the
SHA differs, the banner is styled as a warning, says **Remote changes detected**, and
changes the primary action to **Compare & resolve…**; it never offers a one-click
overwrite.

**Compare & resolve…** opens a conflict-resolution dialog (`src/scripts/console/conflict-view.ts`)
backed by a pure line-based three-way merge engine (`src/lib/console/draft-merge.ts`):

- The console first re-reads the latest remote file, compares its SHA against the
  draft base, and resolves the original base from the draft's `baseContent`. Drafts
  created before Phase 5 (no `baseContent`) recover the base with the Git Blobs API
  (`GET /git/blobs/{baseSha}`); if that base is unavailable the dialog switches to a
  manual two-way comparison and disables automatic merging. Fetch failures keep the
  original draft untouched and offer **Retry**/**Cancel**.
- The **Compare changes** tab shows three panes: **Original base**, **Local draft**
  (diff base → local) and **Latest remote** (diff base → remote), with added lines
  marked `+`, removed lines marked `−` and a change summary. Local and remote are
  visually distinct.
- The **Merge & resolve** tab merges non-overlapping local and remote edits
  automatically without touching unrelated sections. Identical edits on both sides
  merge once; overlapping edits or insertions at the same point are listed as numbered
  conflict sections showing the base, local and remote lines. Each conflict requires an
  explicit **Keep local** or **Keep remote** choice (there is no default choice), and
  the merged result textarea stays editable for fine-tuning. **Apply** is disabled
  while any conflict is unresolved; unresolved text cannot contain hidden automatic
  picks — its markers remain visible. When the base is unavailable the textarea starts
  from the local draft for manual editing.
- Footer actions: **Use remote version** (confirmed, deletes the local draft and staged
  images from this browser, loads the latest remote content into the editor, and writes
  nothing to GitHub), **Keep local version** (applies the local draft as-is over the
  latest remote base and says that committing will overwrite the remote changes), and
  **Apply merged result / Apply resolved merge**. **Cancel** or closing the dialog keeps
  both the draft and the banner unchanged; nothing is cleared merely because resolution
  failed or was cancelled.

Resolution is protected against stale remote state: every apply action re-fetches the
remote page before applying. If the remote SHA changed while the dialog was open, the
console does not apply anything — it rebuilds the comparison against the newest remote
version, resets conflict choices, shows a **GitHub changed again** notice, and preserves
the original local draft so the user resolves again. Applying a merged or local result
validates the source first (parse plus blocking validation errors and preserved remote
EOL); on failure the dialog shows the error and neither the open page nor the draft is
mutated. On success the editor loads the resolved content, the draft is updated with the
resolved content on the latest remote base (pending images kept) and only fills the
editor—nothing is committed until Save. The saved result is validated once more before
commit, and the commit pins a freshly read branch head (`expectedHeadSha`) plus per-file
`expectedShas` so concurrent edits or a moved branch are rejected as conflicts instead
of overwriting newer remote content. A commit that succeeds while newer edits remain
keeps a fresh draft for those newer edits.

Explicit discard confirmations (leaving a dirty page, discarding local changes, account
conflict reload) remove the matching draft; a successful commit clears it unless newer
edits were made while the save was in flight, in which case a fresh draft is stored for
those edits. Conflict reload in the review dialog removes the draft only after its
explicit confirmation. Review, commit, conflict detection, pinned `expectedHeadSha`,
per-file `expectedShas`, fast-forward-only ref updates and pending-image commit behavior
follow the Phase 3 rules described below; local drafts add a separate browser-only
recovery layer in front of that same commit path.

### GFM table limitations

GitHub-flavored Markdown tables support **a header row and per-column alignment only**.
They cannot represent merged cells (colspan/rowspan), a header column, column widths,
captions, nested tables or arbitrary block content in cells. The editor therefore:

- keeps the table dialog to rows, columns and a header-row checkbox, with a hint stating
  the limitation;
- renders Contextual toolbar controls for rows, columns, header-row toggle, column
  alignment and delete, while **Merge cells**, **Split cell** and **Toggle header column**
  are disabled with tooltips explaining that GFM cannot store them (no lossy output is
  offered);
- applies alignment to every cell in the current column so the GFM delimiter row keeps
  the header alignment on save;
- refuses to insert images, code blocks, callouts or nested tables inside a table cell
  and keeps the save-time serialize → parse round-trip guard that blocks any construct
  the table serializer would drop instead of writing a lossy page.

If a page needs merged cells, component-based layouts or arbitrary tables, edit it as
preserved raw MDX/HTML in Source mode; the visual table editor will not flatten or
silently rewrite such a construct (it stays preserved as an opaque block).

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
  untouched. Links are resolved with the same route helpers as the dashboard, and the
  branch head read before preparation is pinned into the commit, so any upstream change
  during the confirmation dialog (including a new page linking to the old path) is a
  conflict instead of a silently stale rewrite. Supported rewrites are relative
  Markdown page links (including query/fragment suffixes and link titles), absolute
  site-path page links stripped of the configured base, and relative image blocks on
  moved pages. Anchor-only links, external URLs and links to non-page files are left
  unchanged. Reference-style Markdown links/images plus their reference definitions,
  preserved raw MDX/HTML blocks, MDX component attributes, frontmatter path values
  (`hero.image.file` and similar) and relative file links are never rewritten; affected
  targets are reported as warnings, including reference-style images on a moved page,
  relative module imports and inline images that make a paragraph opaque. Changing a link mark changes the block
  fingerprint, so only that block is regenerated; untouched blocks, reference
  definitions and unknown frontmatter keys keep their exact source.
- **Duplicate** (one or many, each with an editable project-relative target path) copies
  pages from fresh remote text and one commit, pinned to the branch head read before the
  fresh listing. Relative links and standalone images inside a copy in a different
  folder are rewritten to point back at the original targets; a same-folder copy stays
  byte-for-byte identical. Frontmatter is preserved. Reference-style links/images,
  inline images in opaque paragraphs, raw MDX/HTML links and frontmatter path values are
  not rewritten in a cross-folder copy and are reported as warnings instead; relative
  imports and links to non-page files are also reported.
- **Delete** (single or bulk) deletes the selected `.mdx` files in one commit after a
  fresh SHA read pinned to the branch head from before the listing; a concurrent change
  makes the delete conflict instead of removing a version the user never saw.
- **Project deletion** first reads the branch head and fresh remote state, then lists
  every file actually inside the folder recursively (pages, images, hidden and other
  files) so the displayed counts are the deletion set. If a folder is nested deeper than
  the safe listing depth (6 levels), the operation refuses with a validation error and
  deletes nothing instead of silently omitting files. Its confirmation dialog is an
  explicit, typed warning stating the counts of pages, images and any other files in
  `<contentRoot>/<slug>/`, that every file in the folder is removed together with the
  project's entry in `projects.json` in one commit, and that it cannot be undone from
  the console. Only that exact folder is deleted (a sibling such as `voxelworld-extra`
  is untouched), other entries and unknown fields in `projects.json` are preserved, and
  malformed JSON stops the delete instead of being overwritten. The commit deletes
  exactly the prepared snapshot whose counts the confirmation dialog showed (or a fresh
  preparation for direct callers), pinned to the head read before that listing and
  expecting a fresh SHA for every listed file and `projects.json`; a concurrent edit or
  a newly committed nested file produces a conflict with no partial deletion, no
  orphaned files and no deletion of a file that was not in the confirmed counts.
  Destructive controls require the project slug to be typed.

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
  index across nested documents. Confirmed references come from parsed image nodes and
  link marks, inline Markdown images and links (including links to non-image files in
  `images/`), reference definitions, HTML/MDX attributes such as `src`, `srcset`,
  `image`, `href` and `cover`, quoted string literals and simple YAML path values
  (including frontmatter hero images). URL encoding is decoded before comparison, query
  strings and fragments are stripped, and raw scanning also covers preserved raw blocks
  and code samples, so an image inside a raw block still counts. Syntax that cannot be
  resolved to one repository file is reported separately as **uncertain usage** rather
  than counted as unused: absolute site paths containing an `images/` segment, relative
  paths that cannot be resolved (for example invalid encoding or traversal beyond the
  repository root), and dynamic MDX expressions that mention an asset's file name/stem
  or construct a dynamic `images/` path. A card is therefore **Used by N pages**,
  **Uncertain usage** (with the pages and reasons) or **Unused** (no detected usage). A
  failed directory listing is shown as an error state with **Try again**, never as an
  empty library; the editor's insert-image directory cache likewise only stores
  successful listings.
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
  If any page still has a confirmed reference to the image, deletion is refused with a
  validation error naming the referencing pages and nothing is written. Deletion is also
  refused when usage is uncertain, naming the pages and the dynamic, absolute or
  unresolved syntax that could not be ruled out; only an image with neither confirmed
  nor uncertain usage is removed, in one commit pinned to the branch head read before
  the scan. Each card also shows its page references or uncertainty reasons and a
  relative Markdown snippet for reusing the image from a page.

## Conflicts and static rebuilds

All console mutations follow the same transactional pattern: read the branch head,
re-read the remote state the plan depends on, validate the complete payload, then
perform one commit through the Git Data API with `expectedShas` for every file that is
created, updated or deleted and (for move, duplicate, delete, project deletion and the
asset operations) an `expectedHeadSha` pinned to the head observed before those reads.
`commitFiles` resolves the branch head **before** verifying expected SHAs, refuses the
commit if the pinned head moved, then verifies each expected SHA against the current
remote blob and builds one tree/blob/commit with the pinned head as parent. Because the
head is read before validation, a concurrent edit that lands between validation and
commit creation either fails the expected-SHA check or fails the non-forced,
fast-forward-only ref update; it cannot be silently overwritten. A rejected ref update
leaves the branch and its commit history unchanged (the fake GitHub API enforces the
same fast-forward rule and lists only commits reachable from the branch). Every
operation is a single commit, so a failed operation writes nothing; orphaned git
objects from a rejected ref update are unreachable, not partial file changes. Retrying
after a conflict re-reads fresh state and is safe.

Network failures during the final ref update PATCH are handled explicitly instead of
blindly retrying: because GitHub may already have accepted the ref update, `commitFiles`
re-reads the branch head once. If the head equals the new commit SHA, the commit is
confirmed and returned with `reconciled: true` (the console notes that GitHub confirmed
the commit after a network interruption). If the head still equals the original head,
nothing was written and a `network` error with `commitOutcome: 'not_applied'` says the
operation can be retried. If the head is some other commit, a conflict is reported and
no success is claimed. If the head re-read itself fails, the error has
`commitOutcome: 'unknown'` and the console tells the user to reload and verify GitHub
before retrying; the page's local draft is kept. Failures before the ref-update PATCH
leave the branch unchanged (Git objects created before the ref update are orphaned and
unreachable). Page commits also pin the branch head read immediately before calling
`commitFiles`, so any concurrent branch movement between validation and commit is
rejected. Other mutations that may have committed followed by a lost response (moves,
deletes, uploads, replacements) still rely on their expected-SHA/pinned-head checks and
the same ref-update reconciliation; reload and inspect before repeating an operation
whose outcome could not be confirmed.

An opt-in real-GitHub integration test lives at `scripts/integration/github-real.mjs`
(`pnpm test:integration:github`). It refuses to run against the production docs
repository and requires `GITHUB_INTEGRATION_TOKEN` plus `GITHUB_INTEGRATION_REPO`
(owner/name of a separate scratch repository; optional `GITHUB_INTEGRATION_BRANCH`). It
creates a unique temporary page, updates it, uploads and replaces a binary image,
simulates a concurrent direct write to verify conflict detection, verifies stale
`expectedShas` and `expectedHeadSha` commits are rejected, and reads back final
contents to confirm nothing was silently lost; it cleans up the test paths in a final
commit and never prints the token. Without those environment variables it prints
`SKIPPED` and exits without touching GitHub.

Operation dialogs show the error inline, and conflict errors add a **Reload from GitHub**
action that reloads the explorer or asset inventory so the user can retry against
current data. Reloading remote page data preserves the explorer's selected pages (any
selected path that no longer exists is pruned) and never touches the open editor's
unsaved edits or pending uploads; a reload is offered for the conflict, not as a
navigation shortcut. Delete and project-delete failures after their confirmation dialog
use an error dialog with the same reload action. The only reload that replaces open-page
state is the review dialog's **Reload from GitHub** after a save conflict: it asks for
explicit confirmation that unsaved edits and staged images will be discarded, cancelling
keeps the local edit, and confirming opens the latest committed file without writing
anything. Pending bulk operations remain dialogs the user confirms again after a
reload; nothing from a failed attempt is presented as saved.

The console talks to a static Astro + Starlight site published on GitHub Pages. A
commit updates GitHub immediately, but created, moved, duplicated or deleted pages and
uploaded, replaced or deleted images become visible on the public site only after the
Pages workflow rebuilds and deploys from the branch. The editor and dashboard itself do
not read Actions or deployment status, so commits report the commit and clearly explain
the rebuild delay in operation results, dialog copy and the project workspace's
**Static site publishing** note; they never claim the live site has already changed.
Documentation Studio → Publishing can read real workflow runs, deployments and Pages
builds when the token is granted Actions/Pages read permissions, showing honest
permission errors otherwise (the minimal editor token still needs only Contents access).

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
  the token. The page therefore has a strict CSP (`default-src 'self'`; `connect-src`
  allows `'self'`, GitHub API, the default Plausible and GA4 origins and any validated
  HTTPS origins added at build time through `CMS_ANALYTICS_ORIGINS`; images only from
  self, `data:`, `blob:` and `raw.githubusercontent.com`; `object-src`/`base-uri`/
  `form-action` denied), analytics requests use `redirect: 'error'` and custom analytics
  endpoints require a trusted origin (or a root-relative same-origin proxy) plus explicit
  confirmation before a session token is sent, the preview runs in a sandboxed iframe with
  scripts disabled, repository strings are escaped, and Markdown is never rendered into the
  console DOM. This reduces the attack surface but cannot make a browser-stored token as
  safe as a server-side secret.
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
  started by commits on the branch, links to the live site, repository, deploy workflow
  runs and Documentation Studio → Publishing. The dashboard itself never invents deploy
  status; Studio → Publishing reads real workflow runs, deployments and Pages builds when
  the token includes Actions/Pages read permissions and shows honest permission errors
  otherwise.
- **Workspace widgets** - the dashboard order and visibility are controlled from
  Studio → Workspace (saved in browser localStorage). Widgets cover publishing, health,
  recent documents, reviews, drafts, analytics settings, assets, activity and projects;
  reviews/analytics cards read repository data asynchronously and link to Studio. All
  cards use real repository or browser-local data and show empty/unavailable states
  rather than sample numbers.
- **States** - loading, empty (no commits), error with **Try again**, and **Refresh**
  are explicit. Each refresh re-reads projects, pages, images and commits rather than
  showing cached numbers. A stale refresh result is ignored if the user navigated away.

The pure calculation lives in `src/lib/dashboard.ts` and is unit-tested without a
browser; the console only gathers the snapshot and renders the model.

## Preview

The preview is a client-side approximation of Starlight built by
`src/lib/editor/preview.ts` and rendered into a script-free sandboxed iframe. It
supports the blocks above, including heading/list/blockquote/table/image/code/admonition
styling, the site palette, highlight/superscript/subscript marks, aligned and captioned
images (via their metadata marker), code block title and highlighted-line bands,
Footnote-free GFM tables with column alignment, and preserved raw MDX placeholders.
`PREVIEW_ACCURACY`/`PREVIEW_ACCURACY_NOTE` in the module, the preview bar's
“Approximate preview · MDX not rendered · production build is authoritative” label, the
`.vw-page[data-preview-accuracy='approximate']` marker and the placeholders themselves
distinguish what is modelled from what is not:

- **Accurate / modelled**: document structure and inline marks; Starlight admonition
  kinds, labels, custom titles and fallback; code block language label, title and
  highlighted-line markers; image width clamping, alignment, caption and title metadata;
  URL safety.
- **Approximate**: syntax colours use highlight.js rather than Shiki themes; images do
  not go through Astro optimisation/hashed URLs/srcset; relative hrefs stay as written
  while suspicious internal targets (root links missing the site base, links escaping
  the base, `.md`/`.mdx` source links) get visible preview notes; Expressive Code extras
  (frames, wrapping, file-name extraction, diff markers) are not simulated and unknown
  fence meta is flagged as not applied in preview. The copy button is an inert visual
  hint with an explanatory title. Code blocks with highlighted lines render as plain
  escaped per-line spans rather than syntax-coloured tokens.
- **Unsupported / preserved**: custom MDX/JSX components, imports and Starlight-specific
  components are source-only placeholders that say they are not rendered in preview; no
  MDX or repository script executes. The production build remains the authoritative
  rendering.

## Tests and CI

```bash
pnpm typecheck          # Astro check with the strict tsconfig (src, tests, scripts, config)
pnpm test               # Node test runner: conversion, console logic, GitHub client, preview
pnpm build              # production Astro build
pnpm test:e2e           # headless browser run against a mocked GitHub API
pnpm test:integration:github  # opt-in real GitHub test (requires scratch repo + token env vars; skips otherwise)
```

Requires Node 24+ and pnpm 11+ (`engines` in `package.json`). `pnpm typecheck` runs `astro check` with the strict `tsconfig.json` (extending
`astro/tsconfigs/strict`, `noEmit`, covering `src`, `tests`, `scripts`, `astro.config.mjs`
and `site.config.mjs`); the `typescript`, `@astrojs/check` and `@types/node` dev
dependencies are the only additions. `pnpm test` covers the
conversion round-trips (every page in `src/content/docs` byte-for-byte), edited-block
serialization, frontmatter preservation, raw MDX, CRLF pages, tables, images, callouts,
malformed input, the GitHub client and fake API (including commit history queries, blob
lookup, and lost-response/ambiguous commit outcomes), shared URL link/image policy,
accent validation, the preview renderer and the dashboard model/health checks.
`tests/draft-merge.test.ts` covers the line-based three-way merge engine (clean merges,
identical edits, overlap conflicts, insertions, CRLF/trailing-newline handling, large
inputs and resolving conflicts); `tests/phase5-draft-conflict.test.ts` covers draft
base-content persistence, legacy drafts, conflict models, and resolved-source EOL
preservation/validation. `tests/phase5-preview.test.ts` covers preview accuracy and
safety, and `tests/phase5-serialization.test.ts` adds serialization/preservation
regressions. `tests/phase4-core.test.ts` covers the Phase 4 pure modules and
format changes: highlight/superscript/subscript marks and preview output; Expressive
Code fence meta parsing/updating with unknown-token preservation; preview code titles,
highlighted lines and escaping; image alignment marker round-tripping and preview
styles; build-time image plugin alignment/title styles; document statistics, outline
positions and live diagnostics; slash command registry (no unsupported embeds); source
editor logic (line/column, list/brace auto-indent, tabs, bracket pairing, find/replace,
balance check); local draft persistence/pruning/quota handling; and frontmatter YAML
validation. `tests/markdown-images.test.ts` covers the build plugin's width, caption,
alignment, title and escaping behavior. `tests/console-paths.test.ts`, `tests/console-assets.test.ts`,
`tests/console-link-rewrite.test.ts`, `tests/console-ops.test.ts` and
`tests/console-asset-ops.test.ts` cover slug/path validation, reserved routes and
collisions, image validation and reference scanning, link-rewrite planning, and every
transactional page/asset mutation against the fake GitHub API: expected-SHA conflicts
(including held GETs), move with and without link rewriting, duplicate collision and
target rewriting, delete, project-tree deletion preserving unknown `projects.json`
fields, deterministic upload names, replace format/SHA guards, referenced-image delete
blocking, and failed directory listings not being cached as empty. Reliability-audit
regressions cover supported link formats (relative links, titles, encoded/normalised
images, absolute site-path page links, anchors, external URLs) and unsupported ones
(reference-style links/images and definitions, raw MDX/HTML and component attributes,
relative imports, frontmatter paths, inline images in opaque paragraphs, non-page file
links) being preserved and reported instead of silently rewritten; confirmed versus
uncertain asset usage (absolute paths, dynamic expressions, unresolved traversal,
reference definitions, srcset, MDX attributes, frontmatter) and deletion blocking;
branch head pinning and fast-forward ref updates in the fake API; conflicts when a
branch advances between move preparation or project confirmation and the commit;
recursive/too-deep project deletion and sibling-prefix preservation.

`pnpm test:e2e` starts (or reuses) the Astro dev server, drives a locally installed
Chrome/Edge through CDP and intercepts `api.github.com` with an in-memory repository.
It exercises connecting, the dashboard (counts, commits, provenance, loading, error,
retry and post-edit refresh), editing, image upload, preview, review/commit, new page
and full source dialog, then the explorer (hierarchy, search, sort, collapsible folders,
keyboard focus and selection), the asset manager (inventory with references, blocked
delete of a referenced image, listing error and retry, collision-suffixed upload,
replace, delete of an unreferenced image), duplicate collision and conflict reload
(selection preserved), rename/move with link-rewrite confirmation, decline and
acceptance, bulk delete with conflict recovery (selection preserved), a project
creation/deletion showing the explicit warning, and a page save conflict whose review
reload requires explicit discard confirmation (cancelling keeps local edits; confirming
opens the upstream file without writing). It then exercises the Phase 4 workspace:
outline collapse/expand and heading navigation, live stats and validation, the shortcuts
dialog, Source mode syntax highlighting and diagnostic-free state, Ctrl+F find/replace,
smart list Enter, source → preview → visual round-trip, the slash menu (filter, Escape,
run divider), the bubble toolbar highlight, a broken-link warning from the link dialog,
code block language/title/line-highlight controls and their visual, preview and source
round-trip, disabled GFM table controls with explanations, current-column alignment and
table deletion, the repository image library, image alignment and properties editing,
replace-dialog opening, YAML frontmatter validation and unknown-key preservation, and
local drafts: autosave indicator, pending staged images stored in the draft, a reload
with a simulated remote change showing the non-auto-applied warning banner, explicit
restore including the pending image via the comparison dialog, and confirmed discard
removing the draft and reloading remote. Phase 5 adds browser steps for the draft
conflict view: a clean three-pane comparison and automatic three-way merge of
non-overlapping local/remote edits; an overlapping-edit conflict that stays blocked
until a choice is made; a remote change during resolution that refreshes the comparison
without applying or losing the draft; cancel preserving the draft; and explicitly using
the remote version after confirmation. Phases 6–16 add Studio browser steps for history
compare/restore, deleted-page recovery and asset restore; command palette, global search,
workspace preferences, shortcut help and dashboard widget visibility; publishing runs/jobs,
deploy dispatch, preview PR creation and schedule queue; custom templates/snippets/blocks and
page creation from a template; health/graph/consistency panels; collaboration member, review,
comment and activity flows; guarded Markdown import, project export and full backup; SEO
metadata save, repository audit, redirect manager/preview, sitemap expected routes and
navigation checks; real documentation KPIs, analytics unconfigured state and report exports;
and automation rule creation, evaluation preview, workflow dispatch, run history, schedule
overview, local webhook signature verification/classification. A browser-security step
asserts the admin CSP `connect-src` policy, real browser CSP blocking of an untrusted
origin (no request reaches the network), same-origin analytics proxy access, inline
rejection of untrusted/plain-HTTP endpoints before any request, and explicit confirmation
before a session token is sent to a custom endpoint. It fails on browser
console/runtime errors. When a step fails the runner also prints captured page errors,
console errors, status text and a workspace snapshot to make failures diagnosable.
The pure CMS libraries have dedicated Node tests under `tests/cms-*.test.ts` (workspace,
history/publishing, content/portability, intelligence, SEO/redirects/analytics/reporting,
collaboration/automation/webhooks, schedule/automation runners, build outputs). The fake
GitHub API serves point-in-time commit snapshots for historical history reads.
Environment overrides:
`E2E_BROWSER` (browser executable), `E2E_ORIGIN` (use an existing server instead of
starting one), `E2E_SHOTS` (screenshot directory; defaults to `../_ref/e2e`).

Both `.github/workflows/deploy.yml` and `.github/workflows/ci.yml` run
`pnpm install --frozen-lockfile`, workflow validation (`scripts/validate-workflows.mjs`),
`pnpm typecheck`, `pnpm test` and `pnpm build`; a failed validation stops the workflow.
`deploy.yml` runs on `main`, builds, runs an `e2e` job in parallel and publishes only after
both succeed. `ci.yml` runs on pull requests and manual dispatch and has a dependent `e2e`
job that locates an installed Chrome/Chromium binary and runs `pnpm test:e2e` with normal
browser security (no `--disable-web-security` or `--allow-running-insecure-content`; those
flags exist only as explicit opt-in for isolated harnesses). The real-GitHub integration
test is opt-in and is not run in CI because it requires a separate scratch repository and
token secret.

## Known limitations

- Raw JSX/HTML/MDX is editable only as source, not visually. This is deliberate.
- The preview does not execute MDX, so component-heavy pages look approximate there.
- GFM tables cannot represent merged cells, header columns, explicit column widths,
  captions, nested tables or arbitrary block content in cells. The table dialog and
  contextual toolbar explicitly explain this and disable **Merge cells**, **Split cell**
  and **Toggle header column** instead of offering lossy output; only header-row and
  column-alignment controls are active. Alignment is stored per column (not per
  individual cell) because GFM only has one alignment marker per column. The toolbar
  refuses to insert images, code blocks, callouts or nested tables inside a table cell,
  and the save-time round-trip guard blocks any construct the table serializer would
  drop instead of writing a lossy page. Tables needing merged cells or components must
  stay raw MDX/HTML source.
- The Source mode editor is a lightweight textarea-overlay implementation, not a full
  IDE: there is no multi-cursor, multi-file editing, folding, autocomplete or
  CodeMirror/Monaco-style undo grouping. Programmatic smart edits (Enter/Tab/pairing/
  find-replace) replace the textarea value directly around the caret, so the browser's
  native undo may treat them as separate edits; very large files rely on the browser's
  textarea performance and the highlighter re-runs on the next animation frame. Line
  numbers in the editor gutter belong to the editor only; the installed Expressive Code
  0.44.4 site configuration does not have a line-number plugin enabled, and previews of
  highlighted code blocks replace syntax colours with plain highlighted lines. Unknown
  fence meta tokens are preserved verbatim but are not editable from the visual UI.
- Image alignment, caption, width and tooltip metadata are stored in the Markdown image
  title marker (`ad:image ...`), so other Markdown renderers show the raw marker as a
  tooltip; the production build applies it through the rehype plugin. The editor's
  **Image properties** dialog can change a destination string but does not move files,
  and plain Markdown block images cannot be wrapped in links. The Repository image tab
  loads the project's Phase 3 asset inventory, which scans all project pages and image
  folders and can take a moment on large projects; failed listings are shown as errors.
- Local drafts live only in this browser's `localStorage` (newest 40 per repository/
  branch, oldest pruned; base64 pending images consume storage quickly). They are not
  synced across devices or tabs, and the recovery banner is only offered when that page
  is opened. Conflicted drafts are three-way merged (base/local/remote) with per-conflict
  Keep local/Keep remote choices and an editable merged result; the merge is line-based,
  so two edits on the same or adjacent lines are treated as a conflict rather than
  merged character-by-character, and manual resolution is whole-result text editing
  rather than a line-by-line merge widget. Drafts created before Phase 5 lack
  `baseContent`; the console falls back to fetching the base blob from GitHub by
  `baseSha`, and if that blob is unavailable the comparison requires manual editing or
  choosing a whole version. Pending images always stay with the local draft and are
  never merged into remote content automatically. If a commit succeeds while newer
  edits are still in flight, a fresh draft is kept for the newer edits. Storage quota
  failures are reported in the UI and draft saving stops until space is available.
- Hero image objects (`hero.image.file`) are preserved but not edited visually; the
  visual hero fields cover title/tagline and string image paths.
- Draft status is not a Starlight feature; use **Hide from sidebar** (`sidebar.hidden`).
- Image upload is limited to raster formats; SVG is rejected because it can carry
  script content.
- Rename/move link rewriting covers Markdown links and standalone image blocks in page
  bodies. Reference-style Markdown links/images and their definitions, links inside
  preserved raw MDX/HTML blocks, MDX component attributes, relative module imports,
  frontmatter path values such as `hero.image`, and relative links to non-page files are
  not rewritten; affected targets are reported as warnings and left untouched. Component-attribute warnings
  cover common link/image attribute names (`href`, `to`, `link`, `src`, `srcset`,
  `image`, `file`, and similar); custom component props outside that set are not
  detected automatically.
- Asset usage detection is deliberately conservative but heuristic: dynamic expressions
  that do not mention an asset's file name, stem or an `images/` path cannot be tied to
  that asset, and assets referenced only from non-page files (components, scripts or
  layouts outside the content root) are not scanned. Uncertain usages are shown and
  block deletion rather than being treated as unused; an asset imported dynamically with
  no textual clue can still be classified as unused.
- Project and page listings cap recursive directory depth (6 levels for page operations
  and project deletion, 3 for the project explorer). Project deletion refuses deeper
  nesting instead of silently omitting files; page listings simply do not include pages
  deeper than their cap.
- A lost ref-update response is reconciled by re-reading the branch head (confirmed
  commit, not-applied, conflict, or an `unknown` outcome that asks the user to reload).
  If the head re-check also fails, or a response is lost for an operation before that
  point, reload and inspect GitHub before retrying; repeated uploads can choose a new
  suffix and a replace/move/delete may be reported as missing after an ambiguous
  success. Only Edge/Chromium is exercised by the automated e2e suite; Firefox, Safari,
  real screen-reader/browser-zoom and IME hardware behaviour are not verified.
- Moves and duplicates stay inside one project folder; site-home root pages are opened
  and edited normally but are not offered the bulk move/duplicate/delete actions.
- The asset manager commits uploads, replacements and deletions straight away rather
  than through the page review dialog; destructive deletes still ask for confirmation,
  and referenced images are refused.
- Static Pages builds take time: a committed page or image change is not live until the
  next rebuild finishes. Studio → Publishing can show real GitHub Actions/Pages state when
  the token has read permissions, but the editor never treats a commit itself as proof of
  a completed deployment.
- A real commit still requires a user-supplied token and network access to GitHub; the
  automated browser test uses a mocked API.
- The dashboard shows a point-in-time snapshot and does not poll. Real workflow,
  deployment and Pages build status is available in Studio → Publishing only when the
  token can read Actions/Pages; traffic numbers in Studio → Insights require a configured
  analytics provider and a trusted endpoint that permits the request (default Plausible/GA4
  origins are in the CSP; other HTTPS origins must be added at build time through
  `CMS_ANALYTICS_ORIGINS`, or use a root-relative same-origin proxy). Development
  Studio capabilities, external infrastructure and honest static-site limits are
  described in [STUDIO.md](STUDIO.md).
- Only one page is open in the workspace at a time (no document tabs); local drafts are
  stored per page path, so switching pages still requires discarding or saving the open
  page. Frontmatter **Form** edits use the YAML Document API to keep unknown keys and
  comments, while **YAML** mode replaces the whole frontmatter block with the text
  typed there (comments are kept only if present in the typed YAML).
