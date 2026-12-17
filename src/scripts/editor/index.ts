/*
 * Editor runtime: the bridge between the console shell (src/scripts/admin.ts)
 * and the Tiptap document. The contract lives in controller.ts.
 *
 * The shell owns GitHub, previews and dirty state; this module owns editing and
 * hands the editor JSON back schema-identical to src/lib/editor/types.ts.
 */
import { Editor, getSchema } from '@tiptap/core';
import type { EditorRuntime, EditorPageLink, EditorRuntimeOptions } from './controller.ts';
import type { DocNode, EditorDocument } from '../../lib/editor/types.ts';
import { buildEditorExtensions } from './extensions.ts';
import { createToolbar } from './toolbar.ts';
import type { ToolbarController } from './toolbar.ts';
import {
  openCalloutDialog,
  openCodeBlockDialog,
  openImageDialog,
  openLinkDialog,
  openTableDialog,
  uploadAndInsertImage,
} from './dialogs.ts';

const LINK_DEFAULT_ATTRS = ['target', 'rel', 'class'];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Put a document into the shape ProseMirror expects and the Markdown parser
 * emits:
 *
 * - marks sorted by schema rank (unsorted mark sets fail node.check());
 * - Tiptap's link defaults (target/rel/class) dropped, because the parser never
 *   emits them and non-null extras would break the provenance fingerprint and
 *   regenerate untouched blocks on save.
 *
 * Attribute order is irrelevant: signatureOf() sorts keys and marks itself.
 */
function normaliseContent(content: DocNode[], rank: Map<string, number>): void {
  for (const node of content) {
    if (node.marks && node.marks.length) {
      for (const mark of node.marks) {
        if (mark.type !== 'link' || !mark.attrs) continue;
        for (const key of LINK_DEFAULT_ATTRS) delete mark.attrs[key];
        if (mark.attrs.title === null || mark.attrs.title === undefined || mark.attrs.title === '') {
          delete mark.attrs.title;
        }
      }
      if (node.marks.length > 1) {
        node.marks.sort(
          (a, b) => (rank.get(a.type) ?? 999) - (rank.get(b.type) ?? 999) || a.type.localeCompare(b.type)
        );
      }
    }
    if (node.content) normaliseContent(node.content, rank);
  }
}

function imageFileFrom(data: DataTransfer | null): File | null {
  if (!data) return null;
  const files = data.files ? Array.from(data.files) : [];
  for (const file of files) if (file.type.startsWith('image/')) return file;
  const items = data.items ? Array.from(data.items) : [];
  for (const item of items) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) return file;
  }
  return null;
}

export function createEditorRuntime(options: EditorRuntimeOptions): EditorRuntime {
  options.mount.replaceChildren();

  let internalLinks: EditorPageLink[] = Array.isArray(options.internalLinks) ? options.internalLinks.slice() : [];
  let docAttrs = {
    trailing: typeof options.document.attrs?.trailing === 'string' ? options.document.attrs.trailing : '',
    eol: options.document.attrs?.eol === 'crlf' ? ('crlf' as const) : ('lf' as const),
  };
  let suppressChange = 0;
  let destroyed = false;
  let toolbar: ToolbarController | null = null;

  const extensions = buildEditorExtensions({
    resolveImage: options.resolveImage,
    onEditRawBlock: (position, node) => options.onEditRawBlock(position, node),
    openLink: () => openLinkDialog(editor, () => internalLinks),
  });
  // Building the schema up front lets the document be normalised before it is
  // handed to the editor (mark ordering is defined by the schema).
  const schema = getSchema(extensions);
  const markRank = new Map<string, number>();
  Object.keys(schema.marks).forEach((name, index) => markRank.set(name, index));

  let editor: Editor;

  const applyDocAttrs = (): void => {
    if (destroyed) return;
    const current = editor.state.doc.attrs as { trailing?: unknown; eol?: unknown };
    if (current.trailing === docAttrs.trailing && current.eol === docAttrs.eol) return;
    const tr = editor.state.tr;
    tr.setMeta('preventUpdate', true);
    tr.setDocAttribute('trailing', docAttrs.trailing);
    tr.setDocAttribute('eol', docAttrs.eol);
    editor.view.dispatch(tr);
  };

  const notifyImageError = (message: string): void => {
    try {
      window.dispatchEvent(new CustomEvent('vw:notice', { detail: { kind: 'err', message } }));
    } catch {
      /* notices are best-effort; the console still shows the error inline */
    }
  };

  const initialDocument = clone(options.document);
  normaliseContent(initialDocument.content ?? [], markRank);

  editor = new Editor({
    element: options.mount,
    extensions,
    content: initialDocument as never,
    editable: true,
    autofocus: false,
    injectCSS: false,
    editorProps: {
      attributes: {
        class: 'ad-prose',
        'data-testid': 'editor-content',
        spellcheck: 'true',
        'aria-label': 'Page content',
      },
      handlePaste: (_view, event) => {
        const file = imageFileFrom(event.clipboardData);
        if (!file) return false;
        event.preventDefault();
        void uploadAndInsertImage(editor, file, options.uploadImage, notifyImageError);
        return true;
      },
      handleDrop: (_view, event, _slice, moved) => {
        if (moved) return false;
        const file = imageFileFrom(event.dataTransfer);
        if (!file) return false;
        event.preventDefault();
        void uploadAndInsertImage(editor, file, options.uploadImage, notifyImageError);
        return true;
      },
    },
    onUpdate: ({ editor: current }) => {
      if (destroyed || suppressChange > 0 || current.isDestroyed) return;
      options.onChange();
    },
  });

  applyDocAttrs();

  toolbar = createToolbar(options.toolbar, editor, {
    openLink: () => openLinkDialog(editor, () => internalLinks),
    openImage: () => openImageDialog(editor, options.uploadImage),
    openTable: () => openTableDialog(editor),
    openCodeBlock: () => openCodeBlockDialog(editor),
    openCallout: () => openCalloutDialog(editor),
  });

  return {
    editor,
    getDocument(): EditorDocument {
      const raw = editor.getJSON() as unknown as { type: 'doc'; attrs?: Record<string, unknown>; content?: DocNode[] };
      const content = Array.isArray(raw.content) ? clone(raw.content) : [];
      normaliseContent(content, markRank);
      return {
        type: 'doc',
        attrs: { trailing: docAttrs.trailing, eol: docAttrs.eol },
        content,
      };
    },
    setDocument(document: EditorDocument): void {
      if (destroyed || !document || document.type !== 'doc') return;
      suppressChange += 1;
      try {
        const copy = clone(document);
        docAttrs = {
          trailing: typeof copy.attrs?.trailing === 'string' ? copy.attrs.trailing : '',
          eol: copy.attrs?.eol === 'crlf' ? 'crlf' : 'lf',
        };
        normaliseContent(copy.content ?? [], markRank);
        editor.commands.setContent((copy.content ?? []) as never, { emitUpdate: false });
        applyDocAttrs();
      } finally {
        suppressChange = Math.max(0, suppressChange - 1);
      }
    },
    setInternalLinks(links: EditorPageLink[]): void {
      internalLinks = Array.isArray(links) ? links.slice() : [];
    },
    refreshImages(): void {
      if (typeof window === 'undefined') return;
      window.dispatchEvent(new CustomEvent('vw:images-changed'));
    },
    updateRawBlock(position: number, source: string): boolean {
      if (destroyed) return false;
      const node = editor.state.doc.nodeAt(position);
      if (!node || node.type.name !== 'mdxBlock') return false;
      const firstLine = source.split('\n')[0] ?? '';
      const tr = editor.state.tr.setNodeMarkup(position, undefined, {
        ...node.attrs,
        source,
        label: firstLine.slice(0, 90),
      });
      editor.view.dispatch(tr);
      return true;
    },
    focus(): void {
      if (!destroyed) editor.commands.focus();
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      toolbar?.destroy();
      toolbar = null;
      editor.destroy();
    },
  };
}
