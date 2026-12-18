/*
 * Tiptap extension set for the documentation console.
 *
 * The schema must accept every node and attribute the Markdown parser can emit
 * (src/lib/editor/types.ts) or loading a page silently loses data. Provenance
 * attrs (source/gap/sig) are global attributes so they round-trip through
 * editor.getJSON() for every top-level block type.
 */
import { Extension, Mark, Node, mergeAttributes } from '@tiptap/core';
import type { Extensions } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight';
import { Image } from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import TextAlign from '@tiptap/extension-text-align';
import { TextStyle } from '@tiptap/extension-text-style';
import { Color } from '@tiptap/extension-color';
import { Placeholder } from '@tiptap/extension-placeholder';
import { BLOCK_TYPES, NODE } from '../../lib/editor/types.ts';
import type { DocNode } from '../../lib/editor/types.ts';
import { lowlight } from './highlight.ts';
import {
  createAdmonitionNodeView,
  createImageNodeView,
  createMdxNodeView,
} from './node-views.ts';
import { createCodeNodeView } from './code-node-view.ts';

export interface EditorHooks {
  resolveImage: (src: string) => string;
  onEditRawBlock: (position: number, node: DocNode) => void;
  openLink: () => void;
  onEditImage: (position: number) => void;
  onReplaceImage: (position: number) => void;
  slashKey: (key: string) => boolean;
}

/** Document node carrying the byte-level attrs the serializer relies on. */
const Document = Node.create({
  name: 'doc',
  topNode: true,
  content: 'block+',
  addAttributes() {
    return {
      trailing: { default: '', rendered: false },
      eol: { default: 'lf', rendered: false },
    };
  },
});

const SOURCE_ATTRIBUTE = { default: null, rendered: false, keepOnSplit: false } as const;

/** Adds parsing provenance to the block types the serializer understands. */
const SourceMeta = Extension.create({
  name: 'sourceMeta',
  addGlobalAttributes() {
    return [
      {
        types: [...BLOCK_TYPES] as unknown as string[],
        attributes: { source: { ...SOURCE_ATTRIBUTE }, gap: { ...SOURCE_ATTRIBUTE }, sig: { ...SOURCE_ATTRIBUTE } },
      },
    ];
  },
});

/* ------------------------------------------------------------ extra marks */

function createHtmlMark(name: string, tag: string) {
  return Mark.create({
    name,
    parseHTML() {
      return [{ tag }];
    },
    renderHTML() {
      return [tag, 0];
    },
  });
}

/* ----------------------------------------------------------- code block */

function createCodeBlockExtension() {
  return CodeBlockLowlight.extend({
    addAttributes() {
      const parent = this.parent?.() ?? {};
      return {
        ...parent,
        // Fence info after the language, e.g. ```lua title="x".
        meta: { default: null, rendered: false, keepOnSplit: false },
      };
    },
    addNodeView() {
      return (props) => createCodeNodeView(props as never);
    },
  }).configure({ lowlight, enableTabIndentation: true, tabSize: 2 });
}

/* ---------------------------------------------------------------- image */

function parseImageWidth(element: HTMLElement): number | null {
  const style = element.getAttribute('style') ?? '';
  const match = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)%/i.exec(style);
  if (match) return Math.max(1, Math.min(100, Math.round(Number(match[1]))));
  const width = element.getAttribute('width');
  const raw = width === null ? null : /^(\d+(?:\.\d+)?)%?$/.exec(width.trim());
  return raw ? Math.max(1, Math.min(100, Math.round(Number(raw[1])))) : null;
}

function createImageExtension(hooks: EditorHooks) {
  return Image.extend({
    addAttributes() {
      const parent = this.parent?.() ?? {};
      return {
        ...parent,
        width: {
          default: null,
          parseHTML: (element: HTMLElement) => parseImageWidth(element),
          renderHTML: (attributes: Record<string, unknown>) =>
            typeof attributes.width === 'number' ? { style: 'width:' + attributes.width + '%' } : {},
        },
        caption: { default: null, rendered: false },
        align: {
          default: null,
          parseHTML: (element: HTMLElement) => {
            const value = element.getAttribute('data-align') ?? element.getAttribute('align');
            return value === 'left' || value === 'center' || value === 'right' ? value : null;
          },
          renderHTML: (attributes: Record<string, unknown>) =>
            typeof attributes.align === 'string' && attributes.align ? { 'data-align': attributes.align } : {},
        },
      };
    },
    addNodeView() {
      return (props) =>
        createImageNodeView(props, {
          resolveImage: hooks.resolveImage,
          onEditImage: hooks.onEditImage,
          onReplaceImage: hooks.onReplaceImage,
        });
    },
  }).configure({ inline: false, allowBase64: true });
}

/* ----------------------------------------------------------- admonition */

function createAdmonitionExtension() {
  return Node.create({
    name: NODE.admonition,
    group: 'block',
    content: 'block+',
    defining: true,
    addAttributes() {
      return {
        kind: {
          default: 'note',
          parseHTML: (element: HTMLElement) => element.getAttribute('data-kind') ?? 'note',
          renderHTML: (attributes: Record<string, unknown>) => ({ 'data-kind': attributes.kind ?? 'note' }),
        },
        title: {
          default: null,
          parseHTML: (element: HTMLElement) => element.getAttribute('data-title'),
          renderHTML: (attributes: Record<string, unknown>) =>
            typeof attributes.title === 'string' && attributes.title ? { 'data-title': attributes.title } : {},
        },
      };
    },
    parseHTML() {
      return [{ tag: 'div[data-admonition]' }];
    },
    renderHTML({ HTMLAttributes }: { HTMLAttributes: Record<string, unknown> }) {
      return ['div', mergeAttributes({ 'data-admonition': 'true' }, HTMLAttributes), 0];
    },
    addNodeView() {
      return (props) => createAdmonitionNodeView(props);
    },
  });
}

/* -------------------------------------------------------------- raw MDX */

function createMdxBlockExtension(hooks: EditorHooks) {
  return Node.create({
    name: NODE.mdxBlock,
    group: 'block',
    atom: true,
    selectable: true,
    draggable: false,
    addAttributes() {
      return {
        kind: { default: 'html', rendered: false, keepOnSplit: false },
        label: { default: null, rendered: false, keepOnSplit: false },
      };
    },
    parseHTML() {
      return [{ tag: 'div[data-mdx-block]' }];
    },
    renderHTML() {
      return ['div', { 'data-mdx-block': 'true' }];
    },
    addNodeView() {
      return (props) =>
        createMdxNodeView(props, 'mdxBlock', { onEditRawBlock: hooks.onEditRawBlock });
    },
  });
}

function createMdxImportExtension(hooks: EditorHooks) {
  return Node.create({
    name: NODE.mdxImport,
    group: 'block',
    atom: true,
    selectable: true,
    draggable: false,
    parseHTML() {
      return [{ tag: 'div[data-mdx-import]' }];
    },
    renderHTML() {
      return ['div', { 'data-mdx-import': 'true' }];
    },
    addNodeView() {
      return (props) =>
        createMdxNodeView(props, 'mdxImport', { onEditRawBlock: hooks.onEditRawBlock });
    },
  });
}

/* ------------------------------------------------------------ shortcuts */

function createShortcutExtension(hooks: EditorHooks) {
  return Extension.create({
    name: 'vwShortcuts',
    priority: 1000,
    addKeyboardShortcuts() {
      const heading = (level: 1 | 2 | 3 | 4 | 5 | 6) => () =>
        this.editor.chain().focus().setHeading({ level }).run();
      return {
        // Ctrl/Cmd+K is reserved for the global command palette; the editor link dialog uses Shift+K.
        'Mod-Shift-k': () => {
          hooks.openLink();
          return true;
        },
        'Mod-Shift-x': () => this.editor.chain().focus().toggleStrike().run(),
        'Mod-Alt-1': heading(1),
        'Mod-Alt-2': heading(2),
        'Mod-Alt-3': heading(3),
        'Mod-Alt-4': heading(4),
        'Mod-Alt-5': heading(5),
        'Mod-Alt-6': heading(6),
        'Mod-Shift-8': () => this.editor.chain().focus().toggleBulletList().run(),
        'Mod-Shift-7': () => this.editor.chain().focus().toggleOrderedList().run(),
        'Mod-Shift-9': () => this.editor.chain().focus().toggleTaskList().run(),
        // Slash menu navigation takes precedence while the menu is open.
        ArrowDown: () => hooks.slashKey('ArrowDown'),
        ArrowUp: () => hooks.slashKey('ArrowUp'),
        Home: () => hooks.slashKey('Home'),
        End: () => hooks.slashKey('End'),
        Enter: () => hooks.slashKey('Enter'),
        Tab: () => hooks.slashKey('Tab'),
        Escape: () => hooks.slashKey('Escape'),
      };
    },
  });
}

/** Build a fresh extension list for one editor instance. */
export function buildEditorExtensions(hooks: EditorHooks): Extensions {
  return [
    Document,
    SourceMeta,
    StarterKit.configure({
      document: false,
      codeBlock: false,
      link: {
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        HTMLAttributes: { rel: 'noreferrer noopener' },
      },
    }),
    createCodeBlockExtension(),
    createImageExtension(hooks),
    createAdmonitionExtension(),
    createMdxBlockExtension(hooks),
    createMdxImportExtension(hooks),
    TableKit.configure({ table: { resizable: false, allowTableNodeSelection: true } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    TextAlign.configure({
      types: ['paragraph', 'heading', 'tableCell', 'tableHeader'],
      alignments: ['left', 'center', 'right'],
      defaultAlignment: null,
    }),
    TextStyle,
    Color.configure({ types: ['textStyle'] }),
    createHtmlMark('highlight', 'mark'),
    createHtmlMark('superscript', 'sup'),
    createHtmlMark('subscript', 'sub'),
    Placeholder.configure({
      placeholder: 'Start writing, or use Insert to add an image, table, callout or code block.',
    }),
    createShortcutExtension(hooks),
  ] as Extensions;
}
