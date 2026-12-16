/*
 * ProseMirror node views for the custom nodes.
 *
 * Plain DOM only: an image card, a callout card with editable content, and the
 * preserved-MDX cards. Controls live outside the editable regions and always
 * flow through editor commands, never through direct DOM mutation.
 */
import { NodeSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { el } from './dom.ts';
import type { DocNode } from '../../lib/editor/types.ts';

/** Shape shared by the plain object node views this module returns. */
export interface SimpleNodeView {
  dom: HTMLElement;
  contentDOM?: HTMLElement;
  update?: (node: { type: { name: string }; attrs: Record<string, unknown> }) => boolean;
  destroy?: () => void;
  stopEvent?: (event: Event) => boolean;
  ignoreMutation?: (mutation: { type: string; target: Node }) => boolean;
  selectNode?: () => void;
  deselectNode?: () => void;
}

export interface NodeViewProps {
  node: { type: { name: string }; attrs: Record<string, unknown>; toJSON: () => unknown };
  view: EditorView;
  getPos: () => number | undefined;
  editor: {
    commands: { updateAttributes: (type: string, attributes: Record<string, unknown>) => boolean };
  };
}

interface ImageHooks {
  resolveImage: (src: string) => string;
}

function attrString(attrs: Record<string, unknown>, key: string): string {
  const value = attrs[key];
  return typeof value === 'string' ? value : '';
}

function attrWidth(attrs: Record<string, unknown>): number | null {
  const value = attrs.width;
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(1, Math.round(value))) : null;
}

/* ---------------------------------------------------------------- image */

export function createImageNodeView(props: NodeViewProps, hooks: ImageHooks): SimpleNodeView {
  let current = props.node;

  const figure = el('figure', { class: 'ad-image' });
  const media = el('img', { class: 'ad-image-media', alt: '' });
  const badge = el('span', { class: 'ad-image-alt', 'aria-hidden': 'true' });
  const caption = el('figcaption', { class: 'ad-image-caption' });
  caption.hidden = true;
  figure.append(media, badge, caption);

  const paint = (node: NodeViewProps['node']) => {
    current = node;
    const attrs = node.attrs ?? {};
    const src = attrString(attrs, 'src');
    figure.setAttribute('data-image-src', src);
    figure.dataset.imageSrc = src;
    media.src = hooks.resolveImage(src);
    media.alt = attrString(attrs, 'alt');
    const title = attrString(attrs, 'title');
    if (title) media.title = title;
    else media.removeAttribute('title');
    const width = attrWidth(attrs);
    media.style.width = width === null ? '' : width + '%';
    media.style.maxWidth = '100%';
    figure.classList.toggle('ad-image--natural', width === null);
    badge.textContent = attrString(attrs, 'alt') ? 'ALT: ' + attrString(attrs, 'alt') : 'ALT: missing';
    const text = attrString(attrs, 'caption').trim();
    caption.textContent = text;
    caption.hidden = !text;
  };

  paint(props.node);

  const repaint = () => paint(current);
  window.addEventListener('vw:images-changed', repaint);

  figure.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    const pos = props.getPos();
    if (typeof pos !== 'number') return;
    event.preventDefault();
    props.view.dispatch(props.view.state.tr.setSelection(NodeSelection.create(props.view.state.doc, pos)));
    props.view.focus();
  });

  return {
    dom: figure,
    update: (node) => {
      if (node.type.name !== current.type.name) return false;
      paint(node);
      return true;
    },
    destroy: () => window.removeEventListener('vw:images-changed', repaint),
    selectNode: () => figure.classList.add('is-selected'),
    deselectNode: () => figure.classList.remove('is-selected'),
    ignoreMutation: () => true,
  };
}

/* ------------------------------------------------------------ admonition */

const ADMONITION_KINDS: Array<[string, string]> = [
  ['note', 'Note'],
  ['tip', 'Tip'],
  ['caution', 'Caution'],
  ['danger', 'Danger'],
];

export function createAdmonitionNodeView(props: NodeViewProps): SimpleNodeView {
  let current = props.node;

  const dom = el('div', { class: 'ad-admonition', 'data-admonition': 'true' });
  const header = el('div', { class: 'ad-admonition-head', contenteditable: 'false' });
  const kindSelect = el('select', { class: 'ad-admonition-kind', 'aria-label': 'Callout type' });
  for (const [value, label] of ADMONITION_KINDS) kindSelect.append(el('option', { value, text: label }));
  const titleInput = el('input', {
    type: 'text',
    class: 'ad-admonition-title',
    placeholder: 'Optional title',
    'aria-label': 'Callout title',
    spellcheck: 'false',
    contenteditable: 'false',
  });
  header.append(kindSelect, titleInput);
  const content = el('div', { class: 'ad-admonition-content' });
  dom.append(header, content);

  const paint = (node: NodeViewProps['node']) => {
    current = node;
    const attrs = node.attrs ?? {};
    const kind = attrString(attrs, 'kind');
    const safeKind = ADMONITION_KINDS.some(([value]) => value === kind) ? kind : 'note';
    dom.setAttribute('data-kind', safeKind);
    kindSelect.value = safeKind;
    if (document.activeElement !== titleInput) titleInput.value = attrString(attrs, 'title');
  };

  paint(props.node);

  kindSelect.addEventListener('change', () => {
    props.editor.commands.updateAttributes('admonition', { kind: kindSelect.value });
  });
  titleInput.addEventListener('input', () => {
    props.editor.commands.updateAttributes('admonition', { title: titleInput.value || null });
  });

  return {
    dom,
    contentDOM: content,
    update: (node) => {
      if (node.type.name !== current.type.name) return false;
      paint(node);
      return true;
    },
    stopEvent: (event) => event.target instanceof Node && header.contains(event.target),
    ignoreMutation: (mutation) => mutation.type === 'selection' ? false : !content.contains(mutation.target),
  };
}

/* ------------------------------------------------------------- raw MDX */

interface MdxHooks {
  onEditRawBlock: (position: number, node: DocNode) => void;
}

export function createMdxNodeView(props: NodeViewProps, kind: 'mdxBlock' | 'mdxImport', hooks: MdxHooks): SimpleNodeView {
  let current = props.node;

  const dom = el('div', { class: 'ad-mdx', 'data-mdx-kind': kind, contenteditable: 'false' });
  const head = el('div', { class: 'ad-mdx-head' });
  const label = el('span', {
    class: 'ad-mdx-label',
    text: kind === 'mdxImport' ? 'MDX import - preserved as-is' : 'MDX block - preserved as-is',
  });
  const kindBadge = el('span', { class: 'ad-mdx-kind' });
  head.append(label, kindBadge);
  const sourceLine = el('pre', { class: 'ad-mdx-source' });
  const sourceCode = el('code');
  sourceLine.append(sourceCode);
  const foot = el('div', { class: 'ad-mdx-foot' });
  const lines = el('span', { class: 'ad-mdx-lines' });
  foot.append(lines);
  dom.append(head, sourceLine, foot);

  let editButton: HTMLButtonElement | null = null;
  if (kind === 'mdxBlock') {
    editButton = el('button', {
      type: 'button',
      class: 'ad-btn small ghost ad-mdx-edit',
      'data-testid': 'mdx-edit-source',
      text: 'Edit source',
    });
    editButton.addEventListener('click', () => {
      const pos = props.getPos();
      if (typeof pos !== 'number') return;
      hooks.onEditRawBlock(pos, current.toJSON() as DocNode);
    });
    foot.append(editButton);
  }

  const paint = (node: NodeViewProps['node']) => {
    current = node;
    const attrs = node.attrs ?? {};
    const source = attrString(attrs, 'source');
    const rawKind = attrString(attrs, 'kind') || (kind === 'mdxImport' ? 'import' : 'raw');
    kindBadge.textContent = rawKind;
    const firstLine = source.split('\n').find((line) => line.trim().length > 0) ?? '';
    sourceCode.textContent = firstLine.trim().slice(0, 120);
    const count = source.length ? source.split('\n').length : 0;
    lines.textContent = count === 1 ? '1 line' : count + ' lines';
  };

  paint(props.node);

  return {
    dom,
    update: (node) => {
      if (node.type.name !== current.type.name) return false;
      paint(node);
      return true;
    },
    stopEvent: (event) => {
      const target = event.target;
      return target instanceof HTMLElement && !!target.closest('button');
    },
    ignoreMutation: () => true,
  };
}
