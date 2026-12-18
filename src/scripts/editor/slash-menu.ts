/*
 * Notion-style slash command menu for the visual editor.
 *
 * Typing `/` at the start of a paragraph/heading or after whitespace opens a
 * searchable, grouped command list. The typed query (letters/digits/dashes)
 * filters commands; arrows move, Enter/Tab run, Escape closes. Any other
 * character is left to ProseMirror, and a space or punctuation simply closes
 * the menu so ordinary prose ("/ " at the start of a line) is never blocked.
 */
import type { Editor } from '@tiptap/core';
import { el } from './dom.ts';
import { iconSvg } from './icons.ts';
import { filterSlashCommands, groupSlashCommands, type SlashCommandSpec } from '../../lib/editor/slash-commands.ts';

export interface SlashMenuHandlers {
  runCommand: (id: string) => void;
}

export interface SlashMenuController {
  /** Called from the ProseMirror keymap bridge; returns true when the key was consumed. */
  handleKey: (key: string) => boolean;
  refresh: () => void;
  hide: () => void;
  destroy: () => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

let slashMenuInstance = 0;

export function createSlashMenu(editor: Editor, _mount: HTMLElement, handlers: SlashMenuHandlers): SlashMenuController {
  let destroyed = false;
  let open = false;
  let suppress = false;
  let items: HTMLButtonElement[] = [];
  let itemCommands: SlashCommandSpec[] = [];
  let selectedIndex = 0;
  let lastRenderKey = '';
  let lastQuery = '';
  let trigger: { from: number; to: number } | null = null;
  let frame: number | null = null;
  const instanceId = 'ad-slash-' + String(++slashMenuInstance);
  const rootId = instanceId + '-menu';
  const optionId = (commandId: string): string => instanceId + '-option-' + commandId;

  const root = el('div', {
    class: 'ad-slash-menu',
    id: rootId,
    role: 'listbox',
    'aria-label': 'Insert block',
    'data-testid': 'slash-menu',
  });
  root.hidden = true;
  document.body.append(root);

  root.addEventListener('mousedown', (event) => {
    // Keep the editor selection and focus while choosing a command.
    event.preventDefault();
  });

  const clearActiveDescendant = (): void => {
    try {
      if (editor.isDestroyed) return;
      editor.view.dom.removeAttribute('aria-activedescendant');
      editor.view.dom.removeAttribute('aria-controls');
    } catch {
      /* editor already torn down */
    }
  };

  const hide = (): void => {
    clearActiveDescendant();
    lastQuery = '';
    if (!open) {
      if (trigger) trigger = null;
      return;
    }
    open = false;
    trigger = null;
    root.hidden = true;
    items = [];
    itemCommands = [];
    lastRenderKey = '';
  };

  const paintSelection = (): void => {
    items.forEach((button, index) => {
      const selected = index === selectedIndex;
      button.classList.toggle('is-selected', selected);
      button.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) {
        try {
          button.scrollIntoView({ block: 'nearest' });
        } catch {
          /* older browsers */
        }
      }
    });
    const active = items[selectedIndex];
    try {
      if (!editor.isDestroyed && open && active) {
        editor.view.dom.setAttribute('aria-activedescendant', active.id);
        editor.view.dom.setAttribute('aria-controls', rootId);
      } else {
        clearActiveDescendant();
      }
    } catch {
      /* editor already torn down */
    }
  };

  const execute = (command: SlashCommandSpec): void => {
    const range = trigger;
    hide();
    if (!range) return;
    suppress = true;
    try {
      editor.chain().focus().deleteRange({ from: range.from, to: range.to }).run();
      handlers.runCommand(command.id);
    } finally {
      suppress = false;
    }
  };

  const render = (filtered: SlashCommandSpec[], query: string): void => {
    const renderKey = query + '|' + filtered.map((command) => command.id).join(',');
    if (renderKey === lastRenderKey && open) return;
    lastRenderKey = renderKey;
    root.replaceChildren();
    items = [];
    itemCommands = [];
    const groups = groupSlashCommands(filtered);
    for (const group of groups) {
      const groupEl = el('div', { class: 'ad-slash-group', role: 'group', 'aria-label': group.category });
      groupEl.append(el('div', { class: 'ad-slash-category', role: 'presentation', text: group.category }));
      for (const command of group.items) {
        const index = itemCommands.length;
        const button = el('button', {
          type: 'button',
          class: 'ad-slash-item',
          id: optionId(command.id),
          role: 'option',
          'aria-selected': 'false',
          'data-testid': 'slash-item-' + command.id,
          'data-command': command.id,
        });
        const icon = el('span', { class: 'ad-slash-icon', 'aria-hidden': 'true' });
        icon.innerHTML = iconSvg(command.icon as never);
        const text = el('span', { class: 'ad-slash-text' });
        text.append(el('span', { class: 'ad-slash-label', text: command.label }), el('span', { class: 'ad-slash-desc', text: command.description }));
        button.append(icon, text);
        button.addEventListener('mouseenter', () => {
          selectedIndex = index;
          paintSelection();
        });
        button.addEventListener('click', (event) => {
          event.preventDefault();
          execute(command);
        });
        items.push(button);
        itemCommands.push(command);
        groupEl.append(button);
      }
      root.append(groupEl);
    }
    selectedIndex = Math.min(selectedIndex, Math.max(0, items.length - 1));
    paintSelection();
  };

  const position = (from: number): void => {
    let coords: { left: number; top: number; bottom: number };
    try {
      coords = editor.view.coordsAtPos(from);
    } catch {
      return;
    }
    const width = root.offsetWidth || Math.min(300, window.innerWidth - 16);
    const height = Math.min(root.offsetHeight || 280, Math.max(80, window.innerHeight - 16));
    const left = clamp(coords.left, 8, Math.max(8, window.innerWidth - width - 8));
    let top = coords.bottom + 6;
    if (top + height > window.innerHeight - 8) top = Math.max(8, coords.top - height - 6);
    top = clamp(top, 8, Math.max(8, window.innerHeight - height - 8));
    root.style.left = Math.round(left) + 'px';
    root.style.top = Math.round(top) + 'px';
  };

  const refresh = (): void => {
    if (destroyed || editor.isDestroyed) {
      hide();
      return;
    }
    if (suppress || !editor.isEditable) {
      hide();
      return;
    }
    const selection = editor.state.selection;
    if (!selection || !selection.empty) {
      hide();
      return;
    }
    const $from = selection.$from;
    const parent = $from.parent;
    if (parent.type.name !== 'paragraph' && parent.type.name !== 'heading') {
      hide();
      return;
    }
    if (editor.isActive('codeBlock') || editor.isActive('table') || editor.isActive('image')) {
      hide();
      return;
    }
    const textBefore = parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
    const match = /(?:^|\s)\/([A-Za-z0-9-]{0,30})$/.exec(textBefore);
    if (!match) {
      hide();
      return;
    }
    const query = match[1] ?? '';
    if (query !== lastQuery) {
      lastQuery = query;
      selectedIndex = 0;
    }
    const filtered = filterSlashCommands(query);
    if (!filtered.length) {
      hide();
      return;
    }
    const from = selection.from - (query.length + 1);
    trigger = { from, to: selection.from };
    if (!open) {
      open = true;
      root.hidden = false;
      selectedIndex = 0;
      lastRenderKey = '';
    }
    render(filtered, query);
    position(from);
  };

  const schedule = (): void => {
    if (frame !== null) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn: FrameRequestCallback) => window.setTimeout(() => fn(0), 16);
    frame = raf(() => {
      frame = null;
      refresh();
    });
  };

  const handleKey = (key: string): boolean => {
    if (!open || destroyed) return false;
    if (key === 'ArrowDown') {
      selectedIndex = (selectedIndex + 1) % Math.max(1, items.length);
      paintSelection();
      return true;
    }
    if (key === 'ArrowUp') {
      selectedIndex = (selectedIndex - 1 + Math.max(1, items.length)) % Math.max(1, items.length);
      paintSelection();
      return true;
    }
    if (key === 'Home') {
      selectedIndex = 0;
      paintSelection();
      return true;
    }
    if (key === 'End') {
      selectedIndex = Math.max(0, items.length - 1);
      paintSelection();
      return true;
    }
    if (key === 'Enter' || key === 'Tab') {
      const command = itemCommands[selectedIndex];
      if (command) execute(command);
      return true;
    }
    if (key === 'Escape') {
      hide();
      return true;
    }
    return false;
  };

  const onUpdate = (): void => schedule();
  const onSelection = (): void => schedule();
  const onBlur = (): void => hide();
  const onScroll = (): void => {
    if (open && trigger) position(trigger.from);
  };
  const onResize = (): void => {
    if (open) hide();
  };
  editor.on('update', onUpdate);
  editor.on('selectionUpdate', onSelection);
  editor.on('blur', onBlur);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onResize);

  return {
    handleKey,
    refresh,
    hide,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      clearActiveDescendant();
      editor.off('update', onUpdate);
      editor.off('selectionUpdate', onSelection);
      editor.off('blur', onBlur);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      root.remove();
    },
  };
}
