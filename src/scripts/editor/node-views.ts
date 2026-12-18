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
  node: { type: { name: string }; attrs: Record<string, unknown>; toJSON?: () => unknown; textContent?: string; nodeSize?: number };
  view: EditorView;
  getPos: () => number | undefined;
  editor: {
    commands: { updateAttributes: (type: string, attributes: Record<string, unknown>) => boolean };
  };
}

interface ImageHooks {
  resolveImage: (src: string) => string;
  onEditImage?: (position: number) => void;
  onReplaceImage?: (position: number) => void;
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
  const tools = el('div', { class: 'ad-image-tools', contenteditable: 'false' });
  const editButton = el('button', {
    type: 'button',
    class: 'ad-btn small',
    text: 'Edit image',
    title: 'Edit alt text, caption, title, width, alignment or path',
    'data-testid': 'image-edit',
  });
  const replaceButton = el('button', {
    type: 'button',
    class: 'ad-btn small',
    text: 'Replace',
    title: 'Replace the image file in place',
    'data-testid': 'image-replace',
  });
  const removeButton = el('button', {
    type: 'button',
    class: 'ad-btn small danger',
    text: 'Remove',
    title: 'Remove this image from the page (does not delete the repository file)',
    'data-testid': 'image-remove',
  });
  tools.append(editButton, replaceButton, removeButton);
  figure.append(media, badge, caption, tools);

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
    const align = attrString(attrs, 'align');
    const safeAlign = align === 'center' || align === 'right' || align === 'left' ? align : '';
    figure.dataset.align = safeAlign;
    media.style.display = safeAlign ? 'block' : '';
    media.style.marginLeft = safeAlign === 'center' || safeAlign === 'right' ? 'auto' : '';
    media.style.marginRight = safeAlign === 'center' ? 'auto' : safeAlign === 'right' ? '0' : '';
    figure.style.textAlign = safeAlign || '';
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
    if (event.target instanceof Element && event.target.closest('.ad-image-tools')) return;
    const pos = props.getPos();
    if (typeof pos !== 'number') return;
    event.preventDefault();
    props.view.dispatch(props.view.state.tr.setSelection(NodeSelection.create(props.view.state.doc, pos)));
    props.view.focus();
  });

  editButton.addEventListener('mousedown', (event) => event.preventDefault());
  editButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const pos = props.getPos();
    if (typeof pos === 'number') hooks.onEditImage?.(pos);
  });
  replaceButton.addEventListener('mousedown', (event) => event.preventDefault());
  replaceButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const pos = props.getPos();
    if (typeof pos === 'number') hooks.onReplaceImage?.(pos);
  });
  removeButton.addEventListener('mousedown', (event) => event.preventDefault());
  removeButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const pos = props.getPos();
    if (typeof pos !== 'number') return;
    const size = typeof current.nodeSize === 'number' ? current.nodeSize : 1;
    const node = props.view.state.doc.nodeAt(pos);
    if (!node || node.type.name !== 'image') return;
    props.view.dispatch(props.view.state.tr.delete(pos, pos + (typeof node.nodeSize === 'number' ? node.nodeSize : size)));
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
    stopEvent: (event) => event.target instanceof Element && !!event.target.closest('.ad-image-tools'),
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

  const dom = el('div', { class: 'ad-admonition', 'data-admonition': 'true', 'data-testid': 'admonition-node' });
  const header = el('div', { class: 'ad-admonition-head', contenteditable: 'false' });
  const kindSelect = el('select', {
    class: 'ad-admonition-kind',
    'aria-label': 'Callout type',
    'data-testid': 'admonition-kind-input',
  });
  for (const [value, label] of ADMONITION_KINDS) kindSelect.append(el('option', { value, text: label }));
  const titleInput = el('input', {
    type: 'text',
    class: 'ad-admonition-title',
    placeholder: 'Optional title',
    'aria-label': 'Callout title',
    spellcheck: 'false',
    contenteditable: 'false',
    'data-testid': 'admonition-title-input',
  });
  const unwrapButton = el('button', {
    type: 'button',
    class: 'ad-admonition-unwrap',
    text: 'Unwrap',
    title: 'Remove the callout wrapper and keep its content',
    'data-testid': 'admonition-unwrap',
  });
  header.append(kindSelect, titleInput, unwrapButton);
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
  unwrapButton.addEventListener('mousedown', (event) => event.preventDefault());
  unwrapButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const pos = props.getPos();
    if (typeof pos !== 'number') return;
    const node = props.view.state.doc.nodeAt(pos);
    if (!node || node.type.name !== 'admonition') return;
    const tr = props.view.state.tr.replaceWith(pos, pos + node.nodeSize, node.content);
    props.view.dispatch(tr.scrollIntoView());
    props.view.focus();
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

  const dom = el('div', {
    class: 'ad-mdx',
    'data-mdx-kind': kind,
    contenteditable: 'false',
    'data-testid': kind === 'mdxImport' ? 'mdx-import-block' : 'mdx-block',
  });
  const head = el('div', { class: 'ad-mdx-head' });
  const label = el('span', {
    class: 'ad-mdx-label',
    text: kind === 'mdxImport' ? 'MDX import · preserved verbatim' : 'Preserved MDX/HTML · source kept verbatim',
  });
  const kindBadge = el('span', { class: 'ad-mdx-kind' });
  head.append(label, kindBadge);
  const note = el('p', {
    class: 'ad-mdx-note',
    text: 'Not editable visually. Edit the surrounding content freely; edit this block through its source.',
  });
  const sourceLine = el('pre', { class: 'ad-mdx-source' });
  const sourceCode = el('code');
  sourceLine.append(sourceCode);
  const foot = el('div', { class: 'ad-mdx-foot' });
  const lines = el('span', { class: 'ad-mdx-lines' });
  const expandButton = el('button', {
    type: 'button',
    class: 'ad-btn small ghost',
    text: 'Show source',
    'aria-expanded': 'false',
    'data-testid': 'mdx-toggle-source',
  });
  foot.append(lines, expandButton);
  dom.append(head, note, sourceLine, foot);

  let expanded = false;
  let sourceText = '';
  const renderSource = (): void => {
    const firstLine = sourceText.split('\n').find((line) => line.trim().length > 0) ?? '';
    if (expanded) sourceCode.textContent = sourceText;
    else sourceCode.textContent = firstLine.trim().slice(0, 160);
    sourceLine.classList.toggle('is-expanded', expanded);
    sourceLine.title = expanded ? 'Click to collapse' : 'Click to show the full preserved source';
    expandButton.textContent = expanded ? 'Hide source' : 'Show source';
    expandButton.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  };
  expandButton.addEventListener('click', (event) => {
    event.preventDefault();
    expanded = !expanded;
    renderSource();
  });
  sourceLine.addEventListener('click', (event) => {
    if (expanded) return;
    event.preventDefault();
    expanded = true;
    renderSource();
  });

  const editButton = el('button', {
    type: 'button',
    class: 'ad-btn small ghost ad-mdx-edit',
    'data-testid': 'mdx-edit-source',
    text: 'Edit source',
  });
  editButton.addEventListener('click', () => {
    const pos = props.getPos();
    const snapshot = current.toJSON?.();
    if (typeof pos !== 'number' || !snapshot) return;
    hooks.onEditRawBlock(pos, snapshot as DocNode);
  });
  foot.append(editButton);

  const paint = (node: NodeViewProps['node']) => {
    current = node;
    const attrs = node.attrs ?? {};
    sourceText = attrString(attrs, 'source');
    const rawKind = attrString(attrs, 'kind') || (kind === 'mdxImport' ? 'import' : 'raw');
    kindBadge.textContent = rawKind;
    renderSource();
    const count = sourceText.length ? sourceText.split('\n').length : 0;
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
