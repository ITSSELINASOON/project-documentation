/*
 * Floating contextual toolbar shown when text is selected in the visual editor.
 *
 * Positioned near the first line of the selection, clamped to the viewport. All
 * controls keep focus/selection in ProseMirror by preventing mousedown default,
 * so applying a mark never drops the selection.
 */
import type { Editor } from '@tiptap/core';
import { el, setPressed } from './dom.ts';
import { iconSvg } from './icons.ts';
import { tokenColor } from './dom.ts';

export interface BubbleToolbarHandlers {
  openLink: () => void;
}

export interface BubbleToolbarController {
  refresh: () => void;
  destroy: () => void;
}

const COLOURS: Array<[string, string]> = [
  ['', 'Default colour'],
  [tokenColor('--vw-accent', '#bfe97e'), 'Accent'],
  [tokenColor('--vw-ink', '#edf0e8'), 'Ink'],
  [tokenColor('--vw-ink-2', '#a7b1a2'), 'Muted'],
  ['#e0746c', 'Signal red'],
  ['#d8a94a', 'Amber'],
  ['#7aa2f7', 'Blue'],
];

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function createBubbleToolbar(
  editor: Editor,
  _mount: HTMLElement,
  handlers: BubbleToolbarHandlers
): BubbleToolbarController {
  let destroyed = false;
  let shown = false;
  let frame: number | null = null;

  const root = el('div', {
    class: 'ad-bubble-toolbar',
    role: 'toolbar',
    'aria-label': 'Selection formatting',
    'data-testid': 'bubble-toolbar',
  });
  root.hidden = true;
  document.body.append(root);

  const buttons = new Map<string, HTMLButtonElement>();
  const addButton = (testid: string, label: string, icon: string, run: () => void, active?: () => boolean): HTMLButtonElement => {
    const button = el('button', {
      type: 'button',
      class: 'ad-bubble-btn',
      title: label,
      'aria-label': label,
      'data-testid': testid,
    });
    button.innerHTML = icon;
    button.addEventListener('click', (event) => {
      event.preventDefault();
      run();
      refresh();
    });
    root.append(button);
    if (active) buttons.set(testid, button);
    return button;
  };
  const sep = (): void => {
    root.append(el('span', { class: 'ad-bubble-sep', 'aria-hidden': 'true' }));
  };

  addButton('bubble-bold', 'Bold (Ctrl+B)', iconSvg('bold'), () => editor.chain().focus().toggleBold().run(), () => editor.isActive('bold'));
  addButton('bubble-italic', 'Italic (Ctrl+I)', iconSvg('italic'), () => editor.chain().focus().toggleItalic().run(), () => editor.isActive('italic'));
  addButton('bubble-underline', 'Underline (Ctrl+U)', iconSvg('underline'), () => editor.chain().focus().toggleUnderline().run(), () => editor.isActive('underline'));
  addButton('bubble-strike', 'Strikethrough (Ctrl+Shift+X)', iconSvg('strike'), () => editor.chain().focus().toggleStrike().run(), () => editor.isActive('strike'));
  addButton('bubble-code', 'Inline code', iconSvg('code'), () => editor.chain().focus().toggleCode().run(), () => editor.isActive('code'));
  addButton('bubble-highlight', 'Highlight', iconSvg('highlight'), () => editor.chain().focus().toggleMark('highlight').run(), () => editor.isActive('highlight'));
  addButton('bubble-link', 'Link (Ctrl+K)', iconSvg('link'), () => handlers.openLink(), () => editor.isActive('link'));

  // Colour popover
  const colourWrap = el('span', { class: 'ad-bubble-colour-wrap' });
  const colourButton = el('button', {
    type: 'button',
    class: 'ad-bubble-btn',
    title: 'Text colour',
    'aria-label': 'Text colour',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    'data-testid': 'bubble-color',
  });
  colourButton.innerHTML = iconSvg('color');
  const palette = el('div', { class: 'ad-bubble-colours', role: 'menu', 'aria-label': 'Text colour', hidden: true });
  for (const [value, label] of COLOURS) {
    const swatch = el('button', {
      type: 'button',
      class: 'ad-bubble-swatch',
      title: label,
      'aria-label': label,
      'data-testid': 'bubble-colour-' + (value ? value.replace('#', '') : 'default'),
      style: value ? 'background:' + value : '',
    });
    if (!value) swatch.textContent = 'A';
    swatch.addEventListener('click', (event) => {
      event.preventDefault();
      if (value) editor.chain().focus().setColor(value).run();
      else editor.chain().focus().unsetColor().run();
      palette.hidden = true;
      colourButton.setAttribute('aria-expanded', 'false');
      refresh();
    });
    palette.append(swatch);
  }
  colourButton.addEventListener('click', (event) => {
    event.preventDefault();
    palette.hidden = !palette.hidden;
    colourButton.setAttribute('aria-expanded', palette.hidden ? 'false' : 'true');
  });
  colourWrap.append(colourButton, palette);
  root.append(colourWrap);

  sep();
  addButton('bubble-h2', 'Turn into Heading 2', iconSvg('heading'), () => editor.chain().focus().setHeading({ level: 2 }).run(), () => editor.isActive('heading', { level: 2 }));
  addButton('bubble-quote', 'Turn into quote', iconSvg('quote'), () => editor.chain().focus().toggleBlockquote().run(), () => editor.isActive('blockquote'));
  addButton('bubble-clear', 'Clear formatting', iconSvg('clear'), () => editor.chain().focus().unsetAllMarks().run());

  // Keep the ProseMirror selection when pressing toolbar controls.
  root.addEventListener('mousedown', (event) => {
    event.preventDefault();
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      palette.hidden = true;
      colourButton.setAttribute('aria-expanded', 'false');
      editor.commands.focus();
    }
  });

  const hide = (): void => {
    shown = false;
    root.hidden = true;
    palette.hidden = true;
    colourButton.setAttribute('aria-expanded', 'false');
  };

  const canShow = (): boolean => {
    if (destroyed || editor.isDestroyed || !editor.isEditable) return false;
    const selection = editor.state.selection;
    if (!selection || selection.empty) return false;
    // Images have their own node-view controls; code blocks do not take marks.
    const parent = selection.$from.parent;
    if (parent.type.name === 'codeBlock') return false;
    if (editor.isActive('image')) return false;
    return true;
  };

  const paintStates = (): void => {
    for (const [testid, button] of buttons) {
      const active = editor.isActive(
        testid === 'bubble-bold'
          ? 'bold'
          : testid === 'bubble-italic'
            ? 'italic'
            : testid === 'bubble-underline'
              ? 'underline'
              : testid === 'bubble-strike'
                ? 'strike'
                : testid === 'bubble-code'
                  ? 'code'
                  : testid === 'bubble-highlight'
                    ? 'highlight'
                    : testid === 'bubble-link'
                      ? 'link'
                      : testid === 'bubble-h2'
                        ? 'heading'
                        : testid === 'bubble-quote'
                          ? 'blockquote'
                          : 'bold'
      );
      setPressed(button, active);
    }
  };

  const reposition = (): void => {
    if (!shown || destroyed) return;
    const selection = editor.state.selection;
    const start = editor.view.coordsAtPos(selection.from);
    const end = editor.view.coordsAtPos(selection.to);
    const width = root.offsetWidth || 360;
    const height = root.offsetHeight || 36;
    const sameLine = Math.abs(end.top - start.top) < 6;
    const anchorLeft = sameLine ? (start.left + end.right) / 2 : (start.left + start.right) / 2;
    const left = clamp(anchorLeft - width / 2, 8, Math.max(8, window.innerWidth - width - 8));
    let top = start.top - height - 8;
    if (top < 8) {
      // Near the top edge, place it below the selection line rather than clipped.
      top = clamp(start.bottom + 8, 8, Math.max(8, window.innerHeight - height - 8));
    }
    root.style.left = Math.round(left) + 'px';
    root.style.top = Math.round(top) + 'px';
  };

  const schedule = (): void => {
    if (frame !== null) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn: FrameRequestCallback) => window.setTimeout(() => fn(0), 16);
    frame = raf(() => {
      frame = null;
      refresh();
    });
  };

  function refresh(): void {
    if (destroyed) return;
    if (!canShow()) {
      hide();
      return;
    }
    if (!shown) {
      root.hidden = false;
      shown = true;
    }
    paintStates();
    reposition();
  }

  const onSelection = (): void => schedule();
  const onTransaction = (): void => {
    if (shown || canShow()) schedule();
  };
  const onBlur = (): void => {
    // Keep visible while the user interacts with the toolbar itself.
    window.setTimeout(() => {
      if (destroyed) return;
      if (root.contains(document.activeElement)) return;
      if (!editor.isFocused) hide();
    }, 0);
  };
  const onFocus = (): void => schedule();
  const onScroll = (): void => {
    if (shown) reposition();
    else schedule();
  };
  const onResize = (): void => {
    if (shown) reposition();
  };

  editor.on('selectionUpdate', onSelection);
  editor.on('transaction', onTransaction);
  editor.on('focus', onFocus);
  editor.on('blur', onBlur);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onResize);

  return {
    refresh,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      editor.off('selectionUpdate', onSelection);
      editor.off('transaction', onTransaction);
      editor.off('focus', onFocus);
      editor.off('blur', onBlur);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      root.remove();
    },
  };
}
