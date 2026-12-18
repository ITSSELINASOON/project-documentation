/*
 * Code block node view.
 *
 * Wraps the editable code text in a frame that mirrors the production
 * Expressive Code block: language badge, Expressive Code title (`title="..."`),
 * copy button, editor line-number gutter and optional highlighted line bands
 * from the `{1,3-5}` meta token. The Markdown text itself is still the normal
 * ProseMirror code block content, so lowlight decorations and the serializer
 * keep working unchanged.
 */
import { el } from './dom.ts';
import { iconSvg } from './icons.ts';
import { CODE_LANGUAGES } from './highlight.ts';
import { parseCodeMeta } from '../../lib/editor/code-meta.ts';
import type { NodeViewProps, SimpleNodeView } from './node-views.ts';

function languageLabel(language: string): string {
  const found = CODE_LANGUAGES.find((entry) => entry.value === language);
  if (found) return found.label;
  return language || 'Plain text';
}

function domText(node: unknown): string {
  const record = node as { textContent?: unknown } | null;
  return record && typeof record.textContent === 'string' ? record.textContent : '';
}

export function createCodeNodeView(props: NodeViewProps): SimpleNodeView {
  let current = props.node;
  let destroyed = false;
  let copyTimer: number | null = null;
  let repaintFrame: number | null = null;

  const dom = el('figure', { class: 'ad-codeblock', 'data-testid': 'code-block' });
  const header = el('figcaption', { class: 'ad-code-header', contenteditable: 'false' });
  const languageBadge = el('span', { class: 'ad-code-lang' });
  const titleLabel = el('span', { class: 'ad-code-title' });
  const spacer = el('span', { class: 'ad-spacer' });
  const copyButton = el('button', {
    type: 'button',
    class: 'ad-code-copy',
    title: 'Copy code',
    'aria-label': 'Copy code block',
    'data-testid': 'code-node-copy',
  });
  copyButton.innerHTML = iconSvg('copy') + '<span>Copy</span>';
  const copyStatus = el('span', {
    class: 'ad-visually-hidden',
    role: 'status',
    'aria-live': 'polite',
    'data-testid': 'code-node-copy-status',
  });
  header.append(languageBadge, titleLabel, spacer, copyButton, copyStatus);

  const gutter = el('div', { class: 'ad-code-gutter', 'aria-hidden': 'true', contenteditable: 'false' });
  const scroll = el('div', { class: 'ad-code-scroll' });
  const highlightsLayer = el('div', { class: 'ad-code-highlights', 'aria-hidden': 'true' });
  const pre = el('pre', { class: 'ad-code-pre' });
  const contentDOM = el('code', { class: 'ad-code-content' });
  pre.append(contentDOM);
  scroll.append(highlightsLayer, pre);
  const body = el('div', { class: 'ad-code-body' }, gutter, scroll);
  dom.append(header, body);

  const paint = (node: NodeViewProps['node']): void => {
    current = node;
    const attrs = node.attrs ?? {};
    const language = typeof attrs.language === 'string' ? attrs.language : '';
    const meta = typeof attrs.meta === 'string' ? attrs.meta : '';
    const parsed = parseCodeMeta(meta);
    languageBadge.textContent = languageLabel(language);
    languageBadge.title = language || 'plain text';
    titleLabel.textContent = parsed.title ?? '';
    titleLabel.hidden = !parsed.title;
    const code = domText(node);
    const lines = code.split('\n');
    // Keep a sensible DOM budget for huge pasted blocks; the first 2000 lines
    // still get exact line numbers and highlights.
    const shown = Math.min(lines.length, 2000);
    gutter.replaceChildren();
    highlightsLayer.replaceChildren();
    for (let index = 0; index < shown; index += 1) {
      const highlighted = parsed.highlights.includes(index + 1);
      gutter.append(
        el('div', { class: 'ad-code-gutter-line' + (highlighted ? ' is-highlight' : ''), text: String(index + 1) })
      );
      if (highlighted) {
        highlightsLayer.append(el('div', { class: 'ad-code-highlight', style: 'top:calc(var(--ad-code-lh) * ' + index + ')' }));
      }
    }
    dom.dataset.language = language || 'text';
    dom.dataset.highlighted = parsed.highlightSpec;
  };

  const repaint = (): void => {
    if (destroyed) return;
    const pos = props.getPos();
    if (typeof pos === 'number') {
      const node = props.view.state.doc.nodeAt(pos);
      if (node) {
        paint(node as unknown as NodeViewProps['node']);
        return;
      }
    }
    paint(current);
  };

  const scheduleRepaint = (): void => {
    if (repaintFrame !== null) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn: FrameRequestCallback) => window.setTimeout(() => fn(0), 16);
    repaintFrame = raf(() => {
      repaintFrame = null;
      if (!destroyed) paint(current);
    });
  };

  copyButton.addEventListener('mousedown', (event) => event.preventDefault());
  copyButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const text = domText(current);
    const done = (): void => {
      copyButton.classList.add('is-copied');
      copyButton.querySelector('span')!.textContent = 'Copied';
      copyStatus.textContent = 'Copied code block to clipboard';
      if (copyTimer !== null) window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => {
        copyTimer = null;
        if (destroyed) return;
        copyButton.classList.remove('is-copied');
        copyButton.querySelector('span')!.textContent = 'Copy';
        copyStatus.textContent = '';
      }, 1400);
    };
    const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clip && typeof clip.writeText === 'function') {
      clip.writeText(text).then(done).catch(() => {
        fallbackCopy(text);
        done();
      });
    } else {
      fallbackCopy(text);
      done();
    }
  });

  const onInput = (event: Event): void => {
    if (event.target instanceof Node && contentDOM.contains(event.target)) scheduleRepaint();
  };
  props.view.dom.addEventListener('input', onInput);

  paint(props.node);

  return {
    dom,
    contentDOM,
    update: (node) => {
      if (node.type.name !== current.type.name) return false;
      paint(node);
      return true;
    },
    stopEvent: (event) => {
      const target = event.target;
      return target instanceof Node && header.contains(target) && target !== header;
    },
    ignoreMutation: (mutation) => {
      if (mutation.type === 'selection') return false;
      if (contentDOM.contains(mutation.target)) return false;
      // Attribute-only updates on the editable code node (language/meta) are
      // driven through EditorState; DOM changes outside contentDOM are ours.
      return !contentDOM.contains(mutation.target);
    },
    destroy: () => {
      destroyed = true;
      props.view.dom.removeEventListener('input', onInput);
      if (copyTimer !== null) window.clearTimeout(copyTimer);
      if (repaintFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(repaintFrame);
    },
  };
}

function fallbackCopy(text: string): void {
  try {
    const area = el('textarea', { style: 'position:fixed;left:-9999px;top:0;opacity:0' });
    area.value = text;
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  } catch {
    /* clipboard unavailable; the button still gives visual feedback */
  }
}
