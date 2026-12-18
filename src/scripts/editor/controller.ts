/*
 * Contract between the console shell and the editor runtime.
 *
 * Lead-owned interface: both the Tiptap runtime (src/scripts/editor/) and the
 * console shell (src/scripts/admin.ts) implement against this file. Keep the
 * surface small; the shell owns data/GitHub/preview, the runtime owns editing.
 */
import type { Editor } from '@tiptap/core';
import type { DocNode, EditorDocument } from '../../lib/editor/types.ts';

export type ImageAlign = 'left' | 'center' | 'right';

export interface DocumentImage {
  /** Repo-relative src written into Markdown, e.g. ./images/shot.png. */
  src: string;
  alt: string;
  title: string | null;
  caption: string | null;
  /** Rendered width in percent, or null for natural width. */
  width: number | null;
  align?: ImageAlign | null;
}

export interface ImageUploadDetails {
  alt: string;
  title: string | null;
  caption: string | null;
  width: number | null;
  align?: ImageAlign | null;
}

export interface EditorPageLink {
  /** Sidebar label, e.g. 'Guides / Saving'. */
  label: string;
  /** Path relative to the current page, e.g. ../guides/saving/. */
  href: string;
  /** Repository path of the page, when known (used by Open page). */
  path?: string;
  /** Live URL of the page, when known. */
  liveUrl?: string;
}

/** One existing repository image offered by the editor's asset picker. */
export interface EditorAsset {
  path: string;
  name: string;
  /** Markdown src relative to the open page, e.g. ../images/shot.png. */
  src: string;
  /** Displayable URL (raw GitHub URL with a version query). */
  url: string;
  size?: number;
  directory: string;
}

export interface LinkFeedback {
  level: 'warn' | 'error';
  message: string;
}

export interface EditorRuntimeOptions {
  /** Element the ProseMirror editor mounts into. */
  mount: HTMLElement;
  /** Element the formatting toolbar is built into. */
  toolbar: HTMLElement;
  document: EditorDocument;
  /** Map a Markdown image src to a displayable URL (repo raw URL or data URL). */
  resolveImage: (src: string) => string;
  /**
   * Called after the user picks an image file and fills in the image dialog.
   * The shell stores the pending upload, computes the repo path and returns
   * the src to insert; null cancels.
   */
  uploadImage: (file: File, details: ImageUploadDetails) => Promise<DocumentImage | null>;
  /** Open the shell's raw-MDX editor for an mdxBlock/mdxImport at a document position. */
  onEditRawBlock: (position: number, node: DocNode) => void;
  /** Called on every user edit (not on programmatic setDocument). */
  onChange: () => void;
  /** Page links offered by the link dialog for internal navigation. */
  internalLinks: EditorPageLink[];
  /** Existing repository images offered by the image dialog's Library tab. */
  listAssets?: () => Promise<EditorAsset[]>;
  /** Replace a pending or committed image file (existing replace-in-place workflow). */
  replaceImage?: (src: string, file: File) => Promise<{ src: string } | null>;
  /** Live link feedback (broken internal page warning, etc.) shown in the link dialog. */
  checkLink?: (href: string) => LinkFeedback | null;
  /** Open another documentation page from the link dialog's document picker. */
  onOpenPage?: (path: string) => void;
}

export interface EditorRuntime {
  readonly editor: Editor;
  getDocument(): EditorDocument;
  /** Replace the edited document. Does not call onChange. */
  setDocument(document: EditorDocument): void;
  setInternalLinks(links: EditorPageLink[]): void;
  /** Repaint image nodes after pending uploads or a branch/config change. */
  refreshImages(): void;
  /** Replace an mdxBlock's preserved source and refresh its label. False if the block is gone. */
  updateRawBlock(position: number, source: string): boolean;
  /** Hide floating selection/slash overlays when the visual canvas is no longer active. */
  dismissOverlays?(): void;
  focus(): void;
  destroy(): void;
}
