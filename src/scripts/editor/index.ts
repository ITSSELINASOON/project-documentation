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
import { createBubbleToolbar } from './bubble-toolbar.ts';
import type { BubbleToolbarController } from './bubble-toolbar.ts';
import { createSlashMenu } from './slash-menu.ts';
import type { SlashMenuController } from './slash-menu.ts';
import {
  openCalloutDialog,
  openCodeBlockDialog,
  openImageDialog,
  openLinkDialog,
  openReplaceImageDialog,
  openTableDialog,
  uploadAndInsertImage,
} from './dialogs.ts';
import { NODE } from '../../lib/editor/types.ts';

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
  let bubble: BubbleToolbarController | null = null;
  let slash: SlashMenuController | null = null;

  const linkDialogOptions = { checkLink: options.checkLink, onOpenPage: options.onOpenPage };
  const openLink = (): void => {
    if (editor.isDestroyed) return;
    slash?.hide();
    openLinkDialog(editor, () => internalLinks, linkDialogOptions);
  };
  const openImageInsert = (): void => {
    if (editor.isDestroyed) return;
    slash?.hide();
    openImageDialog(editor, options.uploadImage, { listAssets: options.listAssets });
  };

  const extensions = buildEditorExtensions({
    resolveImage: options.resolveImage,
    onEditRawBlock: (position, node) => options.onEditRawBlock(position, node),
    openLink,
    onEditImage: (position) => openImageAt(position, 'edit'),
    onReplaceImage: (position) => openImageAt(position, 'replace'),
    slashKey: (key) => (slash ? slash.handleKey(key) : false),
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

  const openTable = (): void => openTableDialog(editor);
  const openCodeBlock = (): void => openCodeBlockDialog(editor);
  const openCallout = (): void => openCalloutDialog(editor);

  function openImageAt(position: number, mode: 'edit' | 'replace'): void {
    if (editor.isDestroyed) return;
    const node = editor.state.doc.nodeAt(position);
    if (!node || node.type.name !== NODE.image) return;
    const attrs = node.attrs as Record<string, unknown>;
    const src = typeof attrs.src === 'string' ? attrs.src : '';
    if (mode === 'edit') {
      slash?.hide();
      openImageDialog(editor, options.uploadImage, {
        mode: 'edit',
        initial: {
          src,
          alt: typeof attrs.alt === 'string' ? attrs.alt : '',
          title: typeof attrs.title === 'string' ? attrs.title : null,
          caption: typeof attrs.caption === 'string' ? attrs.caption : null,
          width: typeof attrs.width === 'number' ? attrs.width : null,
          align:
            attrs.align === 'left' || attrs.align === 'center' || attrs.align === 'right'
              ? attrs.align
              : null,
        },
        onApplyImage: (image) => {
          const current = editor.state.doc.nodeAt(position);
          if (!current || current.type.name !== NODE.image) return;
          const tr = editor.state.tr.setNodeMarkup(position, undefined, {
            ...current.attrs,
            src: image.src,
            alt: image.alt,
            title: image.title,
            width: image.width,
            caption: image.caption,
            align: image.align ?? null,
          });
          editor.view.dispatch(tr);
          editor.commands.focus();
        },
      });
      return;
    }
    openReplaceImageDialog(editor, position, { src, replaceImage: options.replaceImage });
  }

  const runSlashCommand = (id: string): void => {
    if (editor.isDestroyed) return;
    const heading = /^heading-([1-6])$/.exec(id);
    if (heading) {
      editor
        .chain()
        .focus()
        .setHeading({ level: Number(heading[1]) as 1 | 2 | 3 | 4 | 5 | 6 })
        .run();
      return;
    }
    switch (id) {
      case 'paragraph':
        editor.chain().focus().setParagraph().run();
        return;
      case 'bullet-list':
        editor.chain().focus().toggleBulletList().run();
        return;
      case 'numbered-list':
        editor.chain().focus().toggleOrderedList().run();
        return;
      case 'task-list':
        editor.chain().focus().toggleTaskList().run();
        return;
      case 'quote':
        editor.chain().focus().toggleBlockquote().run();
        return;
      case 'divider':
        editor.chain().focus().setHorizontalRule().run();
        return;
      case 'code-block':
        if (!editor.chain().focus().setCodeBlock({ language: '' }).run()) {
          editor.chain().focus().insertContent({ type: NODE.codeBlock, attrs: { language: null, meta: null } }).run();
        }
        return;
      case 'table':
        openTable();
        return;
      case 'image':
        openImageInsert();
        return;
      case 'callout':
        openCallout();
        return;
      case 'link':
        openLink();
        return;
      default:
        return;
    }
  };

  toolbar = createToolbar(options.toolbar, editor, {
    openLink,
    openImage: openImageInsert,
    openTable,
    openCodeBlock,
    openCallout,
  });
  bubble = createBubbleToolbar(editor, options.mount, { openLink });
  slash = createSlashMenu(editor, options.mount, { runCommand: runSlashCommand });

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
        slash?.hide();
        bubble?.refresh();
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
      if (!node || (node.type.name !== 'mdxBlock' && node.type.name !== 'mdxImport')) return false;
      const firstLine = source.split('\n')[0] ?? '';
      const tr = editor.state.tr.setNodeMarkup(position, undefined, {
        ...node.attrs,
        source,
        ...(node.type.name === 'mdxBlock' ? { label: firstLine.slice(0, 90) } : {}),
      });
      editor.view.dispatch(tr);
      return true;
    },
    dismissOverlays(): void {
      if (destroyed) return;
      slash?.hide();
      bubble?.hide();
    },
    focus(): void {
      if (!destroyed) editor.commands.focus();
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      toolbar?.destroy();
      toolbar = null;
      bubble?.destroy();
      bubble = null;
      slash?.destroy();
      slash = null;
      editor.destroy();
    },
  };
}
