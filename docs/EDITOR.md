# Documentation console: architecture and limitations

This repository keeps Astro + Starlight as the publishing engine and GitHub as the
source of truth. The `/admin` page is a browser-only console: it reads pages through
the GitHub Contents API, edits them in a Tiptap WYSIWYG editor, and commits the result
through the GitHub Git Data API. There is no server and no secret in the repository.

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

## Security

The console authenticates with a **fine-grained GitHub personal access token** that
the user pastes into the page. That is the only practical way to write to a repository
from a GitHub Pages-hosted static site without adding a backend.

- The token is kept in `sessionStorage` by default. `localStorage` is used only if the
  user ticks **Remember on this device**.
- Sign out clears both stores; the token is never written to the repository, logs or
  page content.
- Use a token scoped to this repository with **Contents: Read and write** and
  **Metadata: Read**. Revoke it when it is no longer needed.
- **Residual risk:** any script that manages to execute in the console origin can read
  the token. The page therefore has a strict CSP, the preview runs in a sandboxed
  iframe with scripts disabled, repository strings are escaped, and Markdown is never
  rendered into the console DOM. This reduces the attack surface but cannot make a
  browser-stored token as safe as a server-side secret.
- A fully hardened deployment would use a small server or GitHub App with short-lived
  tokens. GitHub Pages alone cannot hold a server-side secret, so this console
  documents the limitation rather than pretending otherwise.

## Preview

The preview is a client-side approximation of Starlight built by
`src/lib/editor/preview.ts` and rendered into a script-free sandboxed iframe. It
supports the blocks above, including heading/table/image/code/admonition styling and
the site palette. It does **not** execute MDX/JSX components, run Expressive Code
plugins, or load the Starlight stylesheet itself. Unsupported MDX appears as a labelled
placeholder. The production build remains the authoritative rendering.

## Tests

```bash
pnpm test              # Node test runner: conversion, GitHub client, preview
pnpm build             # production Astro build
pnpm test:e2e          # headless browser run against a mocked GitHub API
```

The conversion suite round-trips every page in `src/content/docs` byte-for-byte and
then exercises edited-block serialization, frontmatter preservation, raw MDX, CRLF
pages, tables, images, callouts and malformed input.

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
