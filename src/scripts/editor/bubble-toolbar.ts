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
  hide: () => void;
  destroy: () => void;
}

const COLOURS: Array<[string, string]> = [
  ['', 'Default colour'],
  [tokenColor('--vw-accent', '#a8c0e8'), 'Accent'],
  [tokenColor('--vw-ink', '#e8eaf0'), 'Ink'],
  [tokenColor('--vw-ink-2', '#b6bccb'), 'Muted'],
  ['#e0746c', 'Signal red'],
  ['#d8a94a', 'Amber'],
  ['#7aa2f7', 'Blue'],
];

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

let bubbleToolbarInstance = 0;

export function createBubbleToolbar(
  editor: Editor,
  _mount: HTMLElement,
  handlers: BubbleToolbarHandlers
): BubbleToolbarController {
  let destroyed = false;
  let shown = false;
  let frame: number | null = null;
  let blurTimer: number | null = null;
  const paletteId = 'ad-bubble-colours-' + String(++bubbleToolbarInstance);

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
  addButton('bubble-link', 'Link (Ctrl+Shift+K)', iconSvg('link'), () => handlers.openLink(), () => editor.isActive('link'));

  // Colour popover
  const colourWrap = el('span', { class: 'ad-bubble-colour-wrap' });
  const colourButton = el('button', {
    type: 'button',
    class: 'ad-bubble-btn',
    title: 'Text colour',
    'aria-label': 'Text colour',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    'aria-controls': paletteId,
    'data-testid': 'bubble-color',
  });
  colourButton.innerHTML = iconSvg('color');
  const palette = el('div', {
    class: 'ad-bubble-colours',
    id: paletteId,
    role: 'menu',
    'aria-label': 'Text colour',
    hidden: true,
  });
  const swatches: Array<{ button: HTMLButtonElement; value: string }> = [];
  for (const [value, label] of COLOURS) {
    const swatch = el('button', {
      type: 'button',
      class: 'ad-bubble-swatch',
      role: 'menuitemradio',
      'aria-checked': 'false',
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
    swatches.push({ button: swatch, value: value.toLowerCase() });
    palette.append(swatch);
  }
  const paletteButtons = (): HTMLButtonElement[] => swatches.map((entry) => entry.button);
  const closePalette = (focusTrigger: boolean): void => {
    palette.hidden = true;
    colourButton.setAttribute('aria-expanded', 'false');
    if (focusTrigger) colourButton.focus();
  };
  const openPalette = (focusFirst: boolean): void => {
    palette.hidden = false;
    colourButton.setAttribute('aria-expanded', 'true');
    if (focusFirst) {
      const checked = swatches.find((entry) => entry.button.getAttribute('aria-checked') === 'true');
      (checked?.button ?? swatches[0]?.button)?.focus();
    }
  };
  colourButton.addEventListener('click', (event) => {
    event.preventDefault();
    if (palette.hidden) openPalette(false);
    else closePalette(false);
  });
  colourButton.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      openPalette(true);
      if (event.key === 'ArrowUp') swatches[swatches.length - 1]?.button.focus();
    }
  });
  palette.addEventListener('keydown', (event) => {
    const list = paletteButtons();
    const current = list.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePalette(true);
      return;
    }
    let next = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1 + list.length) % list.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + list.length) % list.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = list.length - 1;
    if (next >= 0) {
      event.preventDefault();
      list[next]?.focus();
    }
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
      if (!palette.hidden) {
        closePalette(true);
        return;
      }
      editor.commands.focus();
      return;
    }
    if (palette.contains(event.target as Node)) return;
    if (event.target instanceof HTMLButtonElement && (event.key === 'ArrowRight' || event.key === 'ArrowLeft' || event.key === 'Home' || event.key === 'End')) {
      const list = Array.from(root.querySelectorAll<HTMLButtonElement>('button:not([disabled])')).filter(
        (button) => button.offsetParent !== null
      );
      const current = list.indexOf(event.target);
      if (current < 0 || !list.length) return;
      event.preventDefault();
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? list.length - 1
            : (current + (event.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
      list[next]?.focus();
    }
  });
  root.addEventListener('focusin', (event) => {
    if (event.target instanceof HTMLButtonElement) {
      root.querySelectorAll<HTMLButtonElement>('.ad-bubble-btn, .ad-bubble-swatch').forEach((button) => {
        if (button === event.target) button.removeAttribute('tabindex');
        else if (button.tabIndex === 0) button.tabIndex = -1;
      });
    }
  });

  const hide = (): void => {
    shown = false;
    root.hidden = true;
    palette.hidden = true;
    colourButton.setAttribute('aria-expanded', 'false');
  };

  // Roving tabindex within the toolbar (arrow keys move between controls).
  const initialButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('.ad-bubble-btn'));
  initialButtons.forEach((button, index) => {
    button.tabIndex = index === 0 ? 0 : -1;
  });

  const canShow = (): boolean => {
    if (destroyed || editor.isDestroyed || !editor.isEditable) return false;
    const dom = editor.view?.dom;
    if (!dom || !dom.isConnected || dom.getClientRects().length === 0) return false;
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
    const currentColor = String((editor.getAttributes('textStyle') as { color?: unknown }).color ?? '').toLowerCase();
    for (const swatch of swatches) {
      swatch.button.setAttribute('aria-checked', swatch.value === currentColor ? 'true' : 'false');
    }
  };

  const reposition = (): void => {
    if (!shown || destroyed) return;
    if (!canShow()) {
      hide();
      return;
    }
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
    if (blurTimer !== null) window.clearTimeout(blurTimer);
    blurTimer = window.setTimeout(() => {
      blurTimer = null;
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
    hide,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      if (blurTimer !== null) window.clearTimeout(blurTimer);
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
