/*
 * Shared editor document model.
 *
 * The editor speaks ProseMirror/Tiptap JSON, but nothing in the parsing,
 * serialization or preview layers imports Tiptap: they operate on this plain
 * JSON shape so conversion can be unit-tested in Node without a DOM.
 *
 * Every top-level block may carry three internal attrs:
 *   source - the exact Markdown/MDX source the block was parsed from
 *   gap    - the exact whitespace that preceded the block in the file
 *   sig    - a stable fingerprint of the block's editable content at load time
 *
 * On save an unchanged block is written back from 'source' verbatim; only a
 * block whose fingerprint differs is regenerated. That keeps edits local and
 * unsupported MDX untouched.
 */

export type TextAlign = 'left' | 'center' | 'right';
export type Eol = 'lf' | 'crlf';
export type AdmonitionKind = 'note' | 'tip' | 'caution' | 'danger';

export interface Mark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  marks?: Mark[];
  text?: string;
}

export interface EditorDocument {
  type: 'doc';
  attrs: {
    /** Whitespace after the last block, kept byte-for-byte. */
    trailing: string;
    eol: Eol;
  };
  content: DocNode[];
}

/** Tiptap node names. Keep in sync with src/scripts/editor/extensions.ts. */
export const NODE = {
  doc: 'doc',
  paragraph: 'paragraph',
  heading: 'heading',
  blockquote: 'blockquote',
  bulletList: 'bulletList',
  orderedList: 'orderedList',
  listItem: 'listItem',
  taskList: 'taskList',
  taskItem: 'taskItem',
  codeBlock: 'codeBlock',
  horizontalRule: 'horizontalRule',
  image: 'image',
  table: 'table',
  tableRow: 'tableRow',
  tableHeader: 'tableHeader',
  tableCell: 'tableCell',
  admonition: 'admonition',
  mdxBlock: 'mdxBlock',
  mdxImport: 'mdxImport',
  text: 'text',
  hardBreak: 'hardBreak',
} as const;

/** Tiptap mark names. */
export const MARK = {
  bold: 'bold',
  italic: 'italic',
  underline: 'underline',
  strike: 'strike',
  code: 'code',
  highlight: 'highlight',
  superscript: 'superscript',
  subscript: 'subscript',
  link: 'link',
  textStyle: 'textStyle',
} as const;

/** Attrs that describe where a block came from; never shown in previews. */
export const SOURCE_ATTRS = ['source', 'gap', 'sig'] as const;

export type BlockType =
  | typeof NODE.paragraph
  | typeof NODE.heading
  | typeof NODE.blockquote
  | typeof NODE.bulletList
  | typeof NODE.orderedList
  | typeof NODE.taskList
  | typeof NODE.codeBlock
  | typeof NODE.horizontalRule
  | typeof NODE.image
  | typeof NODE.table
  | typeof NODE.admonition
  | typeof NODE.mdxBlock
  | typeof NODE.mdxImport;

export const BLOCK_TYPES: BlockType[] = [
  NODE.paragraph,
  NODE.heading,
  NODE.blockquote,
  NODE.bulletList,
  NODE.orderedList,
  NODE.taskList,
  NODE.codeBlock,
  NODE.horizontalRule,
  NODE.image,
  NODE.table,
  NODE.admonition,
  NODE.mdxBlock,
  NODE.mdxImport,
];

/** Frontmatter fields surfaced by the metadata panel. */
export interface PageMeta {
  title: string;
  description: string;
  sidebarLabel: string;
  sidebarOrder: number | null;
  sidebarHidden: boolean;
  template: '' | 'splash';
  heroTitle: string;
  heroTagline: string;
  heroImage: string;
  /** false when the keys needed by the visual panel were absent. */
  hasHero: boolean;
}

/** Raw frontmatter values used by the preview (title, template, hero). */
export interface PreviewMeta {
  title: string;
  description: string;
  template: string;
  hero: {
    title: string;
    tagline: string;
    image: string;
  } | null;
}

export interface ParsedPage {
  /** The body document; frontmatter is handled separately. */
  document: EditorDocument;
  /** Raw YAML between the '---' fences, without the fences. */
  frontmatter: string;
  /** Exact body bytes as they appeared after frontmatter. */
  body: string;
  eol: Eol;
}

/** A stable JSON representation: object keys sorted, no undefined values. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map((entry) => stableStringify(entry)).join(',') + ']';
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    if (record[key] === undefined) continue;
    parts.push(JSON.stringify(key) + ':' + stableStringify(record[key]));
  }
  return '{' + parts.join(',') + '}';
}

/** Remove parsing provenance so two blocks can be compared by content. */
export function stripInternals(node: DocNode): DocNode {
  const copy: DocNode = { type: node.type };
  if (node.attrs) {
    const attrs: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node.attrs)) {
      if ((SOURCE_ATTRS as readonly string[]).includes(key)) continue;
      if (value === undefined || value === null) continue;
      attrs[key] = value;
    }
    if (Object.keys(attrs).length) copy.attrs = attrs;
  }
  if (node.marks?.length) {
    copy.marks = node.marks
      .map((mark) => {
        const attrs: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(mark.attrs ?? {})) {
          if (value === undefined || value === null || value === '') continue;
          attrs[key] = value;
        }
        return Object.keys(attrs).length ? { type: mark.type, attrs } : { type: mark.type };
      })
      .sort((a, b) => a.type.localeCompare(b.type) || stableStringify(a).localeCompare(stableStringify(b)));
  }
  if (typeof node.text === 'string') copy.text = node.text;
  if (node.content?.length) copy.content = node.content.map((child) => stripInternals(child));
  return copy;
}

/** Fingerprint of a block's editable contents, excluding provenance. */
export function signatureOf(node: DocNode): string {
  return stableStringify(stripInternals(node));
}

/** True when the block still matches the source it was parsed from. */
export function isPristine(node: DocNode): boolean {
  return typeof node.attrs?.source === 'string' && node.attrs?.sig === signatureOf(node);
}

export function emptyDocument(eol: Eol = 'lf'): EditorDocument {
  return {
    type: 'doc',
    attrs: { trailing: eol === 'crlf' ? '\r\n' : '\n', eol },
    content: [{ type: NODE.paragraph }],
  };
}

export function attr<T>(node: DocNode, key: string, fallback: T): T {
  const value = node.attrs?.[key];
  return (value === undefined || value === null ? fallback : value) as T;
}

/** Concatenate the text of a node tree (used for word counts and tests). */
export function plainText(node: DocNode): string {
  if (typeof node.text === 'string') return node.text;
  if (node.type === NODE.hardBreak) return '\n';
  return (node.content ?? []).map((child) => plainText(child)).join('');
}
