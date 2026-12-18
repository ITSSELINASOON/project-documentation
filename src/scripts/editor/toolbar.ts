/*
 * Formatting toolbar.
 *
 * Built from native controls and small popover menus so keyboard and
 * screen-reader behaviour is free. Primary groups stay compact (history,
 * block type, inline marks, colour, lists, alignment, insert); a second
 * contextual row exposes table, code block and callout controls only while the
 * cursor is inside one. Every button reports its state through aria-pressed /
 * disabled, and the bar re-syncs on transactions so selections and contextual
 * controls stay truthful.
 */
import type { Editor } from '@tiptap/core';
import { el, selectInput, setPressed, tokenColor } from './dom.ts';
import { iconSvg } from './icons.ts';
import { CODE_LANGUAGES } from './highlight.ts';
import { parseCodeMeta, updateCodeMeta } from '../../lib/editor/code-meta.ts';

export interface ToolbarHandlers {
  openLink: () => void;
  openImage: () => void;
  openTable: () => void;
  openCodeBlock: () => void;
  openCallout: () => void;
}

export interface ToolbarController {
  refresh: () => void;
  destroy: () => void;
}

interface ButtonSpec {
  testid: string;
  label: string;
  title?: string;
  icon: string;
  onClick: () => void;
  active?: () => boolean;
  disabled?: () => boolean;
}

interface MenuItemSpec {
  testid: string;
  label: string;
  icon: string;
  shortcut?: string;
  onClick: () => void;
  active?: () => boolean;
  disabled?: () => boolean;
  badge?: string;
}

interface MenuSpec {
  testid: string;
  label: string;
  title: string;
  icon: string;
  triggerText?: string;
  triggerActive?: () => boolean;
  items: MenuItemSpec[];
}

type AnyChain = Record<string, (...args: unknown[]) => AnyChain> & { run: () => boolean };

let toolbarInstance = 0;

function isImeKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function currentBlockValue(editor: Editor): string {
  const parent = editor.state.selection.$from.parent;
  if (parent.type.name === 'heading') return 'h' + String(parent.attrs.level ?? 1);
  if (parent.type.name === 'paragraph') return 'p';
  return '';
}

function currentAlignment(editor: Editor): 'left' | 'center' | 'right' {
  const normalise = (value: unknown): 'left' | 'center' | 'right' =>
    value === 'center' ? 'center' : value === 'right' ? 'right' : 'left';
  if (editor.isActive('table')) {
    const type = editor.isActive('tableHeader') ? 'tableHeader' : 'tableCell';
    try {
      return normalise(editor.getAttributes(type).textAlign);
    } catch {
      return 'left';
    }
  }
  const attrs = editor.state.selection.$from.parent.attrs as Record<string, unknown>;
  return normalise(attrs.textAlign);
}

/** Update every cell in the current table column so GFM header alignment persists. */
function setTableColumnAlignment(editor: Editor, value: 'left' | 'center' | 'right'): void {
  const { state, view } = editor;
  const { $from } = state.selection;
  let tableDepth = -1;
  let cellDepth = -1;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth);
    if (node.type.name === 'table' && tableDepth < 0) tableDepth = depth;
    if ((node.type.name === 'tableCell' || node.type.name === 'tableHeader') && cellDepth < 0) cellDepth = depth;
  }
  if (tableDepth < 0 || cellDepth < 0) {
    editor.chain().focus().updateAttributes('tableCell', { textAlign: value === 'left' ? null : value }).run();
    return;
  }
  const tablePos = $from.before(tableDepth);
  const tableNode = $from.node(tableDepth);
  const rowDepth = cellDepth - 1;
  const columnIndex = $from.index(rowDepth);
  const tr = state.tr;
  tableNode.forEach((row, rowOffset) => {
    const rowStart = tablePos + 1 + rowOffset;
    row.forEach((cell, cellOffset, cellIndex) => {
      if (cellIndex !== columnIndex) return;
      tr.setNodeMarkup(rowStart + 1 + cellOffset, undefined, { ...cell.attrs, textAlign: value === 'left' ? null : value });
    });
  });
  view.dispatch(tr);
  view.focus();
}

function tableAlignButton(
  parent: HTMLElement,
  value: 'left' | 'center' | 'right',
  editor: Editor,
  refreshers: Array<() => void>
): void {
  const button = el('button', {
    type: 'button',
    class: 'ad-tool-btn',
    title: 'Align column ' + value,
    'aria-label': 'Align column ' + value,
    'data-testid': 'table-align-' + value,
  });
  button.innerHTML = iconSvg(value === 'center' ? 'alignCenter' : value === 'right' ? 'alignRight' : 'alignLeft');
  button.addEventListener('click', () => setTableColumnAlignment(editor, value));
  refreshers.push(() => setPressed(button, currentAlignment(editor) === value));
  parent.append(button);
}

function copyText(text: string): void {
  const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (clip && typeof clip.writeText === 'function') {
    clip.writeText(text).catch(() => fallbackCopy(text));
    return;
  }
  fallbackCopy(text);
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
    /* clipboard unavailable */
  }
}

export function createToolbar(toolbar: HTMLElement, editor: Editor, handlers: ToolbarHandlers): ToolbarController {
  toolbar.replaceChildren();
  toolbar.classList.add('ad-toolbar');
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', 'Formatting');

  const refreshers: Array<() => void> = [];
  const menus: Array<{ menu: HTMLDivElement; wrap: HTMLElement; trigger: HTMLButtonElement }> = [];
  let openMenu: HTMLElement | null = null;
  const toolbarId = ++toolbarInstance;
  let menuSeq = 0;
  let codeCopyTimer: number | null = null;

  const closeMenus = (): void => {
    for (const entry of menus) {
      entry.menu.hidden = true;
      entry.menu.style.left = '';
      entry.trigger.setAttribute('aria-expanded', 'false');
      entry.wrap.classList.remove('is-open');
    }
    openMenu = null;
  };

  const mainRow = el('div', { class: 'ad-toolbar-row ad-toolbar-main' });
  toolbar.append(mainRow);

  const group = (parent: HTMLElement = mainRow): HTMLElement => {
    const node = el('div', { class: 'ad-toolbar-group' });
    parent.append(node);
    return node;
  };
  const separator = (parent: HTMLElement = mainRow): void => {
    parent.append(el('span', { class: 'ad-toolbar-sep', 'aria-hidden': 'true' }));
  };

  const addButton = (parent: HTMLElement, spec: ButtonSpec): HTMLButtonElement => {
    const button = el('button', {
      type: 'button',
      class: 'ad-tool-btn',
      'data-testid': spec.testid,
      title: spec.title ?? spec.label,
      'aria-label': spec.label,
    });
    button.innerHTML = spec.icon;
    button.addEventListener('click', () => {
      spec.onClick();
    });
    refreshers.push(() => {
      if (spec.active) setPressed(button, spec.active());
      if (spec.disabled) button.disabled = spec.disabled();
    });
    parent.append(button);
    return button;
  };

  const addMenu = (parent: HTMLElement, spec: MenuSpec): void => {
    const wrap = el('span', { class: 'ad-tool-menu-wrap' });
    wrap.dataset.menu = spec.testid;
    const menuId = 'ad-tool-menu-' + toolbarId + '-' + (++menuSeq);
    const trigger = el('button', {
      type: 'button',
      class: 'ad-tool-btn ad-tool-menu-trigger' + (spec.triggerText ? ' has-text' : ''),
      'data-testid': spec.testid,
      title: spec.title,
      'aria-label': spec.label,
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      'aria-controls': menuId,
    });
    trigger.innerHTML = spec.icon + (spec.triggerText ? '<span class="ad-tool-btn-text">' + spec.triggerText + '</span>' : '<span class="ad-tool-caret" aria-hidden="true">▾</span>');
    const menu = el('div', {
      class: 'ad-tool-menu',
      id: menuId,
      role: 'menu',
      'aria-label': spec.label,
      'data-testid': spec.testid + '-menu',
    });
    menu.hidden = true;
    const itemStates: Array<{ button: HTMLButtonElement; spec: MenuItemSpec }> = [];
    const enabledItems = (): HTMLButtonElement[] =>
      itemStates.filter((item) => !item.button.disabled).map((item) => item.button);
    const open = (): void => {
      const willOpen = menu.hidden;
      closeMenus();
      if (!willOpen) return;
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      wrap.classList.add('is-open');
      openMenu = wrap;
      // Keep the menu inside the viewport on narrow panes.
      const rect = menu.getBoundingClientRect();
      const overflowRight = rect.right - (window.innerWidth - 8);
      if (overflowRight > 0) {
        menu.style.left = -Math.min(overflowRight, Math.max(0, rect.left - 8)) + 'px';
      }
    };
    const focusEdge = (edge: 'first' | 'last'): void => {
      const available = enabledItems();
      if (menu.hidden) open();
      const button = edge === 'first' ? available[0] : available[available.length - 1];
      button?.focus();
    };
    for (const item of spec.items) {
      const button = el('button', {
        type: 'button',
        class: 'ad-tool-menu-item',
        role: 'menuitem',
        'data-testid': item.testid,
        title: item.shortcut ? item.label + ' (' + item.shortcut + ')' : item.label,
      });
      const icon = el('span', { class: 'ad-tool-menu-icon', 'aria-hidden': 'true' });
      icon.innerHTML = item.icon;
      const label = el('span', { class: 'ad-tool-menu-label', text: item.label });
      button.append(icon, label);
      if (item.shortcut) button.append(el('kbd', { class: 'ad-tool-menu-kbd', text: item.shortcut }));
      if (item.badge) button.append(el('span', { class: 'ad-tool-menu-badge', text: item.badge }));
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => {
        if (button.disabled) return;
        const hadFocus = wrap.contains(document.activeElement);
        closeMenus();
        if (hadFocus) trigger.focus();
        item.onClick();
      });
      menu.append(button);
      itemStates.push({ button, spec: item });
    }
    trigger.addEventListener('mousedown', (event) => event.preventDefault());
    trigger.addEventListener('click', (event) => {
      event.preventDefault();
      open();
    });
    trigger.addEventListener('keydown', (event) => {
      if (isImeKey(event)) return;
      if (event.key === 'Escape' && !menu.hidden) {
        event.preventDefault();
        closeMenus();
        trigger.focus();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        focusEdge('first');
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        focusEdge('last');
      }
    });
    menu.addEventListener('keydown', (event) => {
      if (isImeKey(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenus();
        trigger.focus();
        return;
      }
      if (event.key === 'Tab') {
        closeMenus();
        trigger.focus();
        return;
      }
      const available = enabledItems();
      const current = available.indexOf(document.activeElement as HTMLButtonElement);
      if (current < 0) return;
      let next = -1;
      if (event.key === 'ArrowDown') next = (current + 1) % available.length;
      else if (event.key === 'ArrowUp') next = (current - 1 + available.length) % available.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = available.length - 1;
      if (next >= 0) {
        event.preventDefault();
        event.stopPropagation();
        available[next]?.focus();
      }
    });
    wrap.append(trigger, menu);
    parent.append(wrap);
    menus.push({ menu, wrap, trigger });
    refreshers.push(() => {
      const active = spec.triggerActive ? spec.triggerActive() : false;
      trigger.classList.toggle('is-active', active);
      for (const item of itemStates) {
        if (item.spec.active) setPressed(item.button, item.spec.active());
        if (item.spec.disabled) item.button.disabled = item.spec.disabled();
      }
    });
  };

  const chain = () => editor.chain().focus() as unknown as AnyChain;

  /* ------------------------------------------------------------ history */
  const history = group();
  addButton(history, {
    testid: 'toolbar-undo',
    label: 'Undo',
    title: 'Undo (Ctrl+Z)',
    icon: iconSvg('undo'),
    onClick: () => {
      editor.chain().focus().undo().run();
    },
    disabled: () => !editor.can().undo(),
  });
  addButton(history, {
    testid: 'toolbar-redo',
    label: 'Redo',
    title: 'Redo (Ctrl+Shift+Z)',
    icon: iconSvg('redo'),
    onClick: () => {
      editor.chain().focus().redo().run();
    },
    disabled: () => !editor.can().redo(),
  });
  separator();

  /* ---------------------------------------------------------- block type */
  const blockGroup = group();
  const headingSelect = selectInput(
    [
      ['p', 'Paragraph'],
      ['h1', 'Heading 1'],
      ['h2', 'Heading 2'],
      ['h3', 'Heading 3'],
      ['h4', 'Heading 4'],
      ['h5', 'Heading 5'],
      ['h6', 'Heading 6'],
    ],
    { testid: 'heading-select', label: 'Block type', class: 'ad-toolbar-select ad-toolbar-select-wide' }
  );
  headingSelect.title = 'Block type (Ctrl+Alt+1–6 for headings)';
  headingSelect.addEventListener('change', () => {
    const value = headingSelect.value;
    if (value === 'p') editor.chain().focus().setParagraph().run();
    else if (/^h[1-6]$/.test(value)) {
      editor.chain().focus().setHeading({ level: Number(value.slice(1)) as 1 | 2 | 3 | 4 | 5 | 6 }).run();
    }
  });
  refreshers.push(() => {
    headingSelect.value = currentBlockValue(editor) || 'p';
  });
  blockGroup.append(headingSelect);
  separator();

  /* -------------------------------------------------------------- marks */
  const marks = group();
  addButton(marks, {
    testid: 'toolbar-bold',
    label: 'Bold',
    title: 'Bold (Ctrl+B)',
    icon: iconSvg('bold'),
    onClick: () => {
      editor.chain().focus().toggleBold().run();
    },
    active: () => editor.isActive('bold'),
  });
  addButton(marks, {
    testid: 'toolbar-italic',
    label: 'Italic',
    title: 'Italic (Ctrl+I)',
    icon: iconSvg('italic'),
    onClick: () => {
      editor.chain().focus().toggleItalic().run();
    },
    active: () => editor.isActive('italic'),
  });
  addButton(marks, {
    testid: 'toolbar-underline',
    label: 'Underline',
    title: 'Underline (Ctrl+U)',
    icon: iconSvg('underline'),
    onClick: () => {
      editor.chain().focus().toggleUnderline().run();
    },
    active: () => editor.isActive('underline'),
  });
  addButton(marks, {
    testid: 'toolbar-strike',
    label: 'Strikethrough',
    title: 'Strikethrough (Ctrl+Shift+X)',
    icon: iconSvg('strike'),
    onClick: () => {
      editor.chain().focus().toggleStrike().run();
    },
    active: () => editor.isActive('strike'),
  });
  addButton(marks, {
    testid: 'toolbar-code',
    label: 'Inline code',
    icon: iconSvg('code'),
    onClick: () => {
      editor.chain().focus().toggleCode().run();
    },
    active: () => editor.isActive('code'),
  });
  addButton(marks, {
    testid: 'toolbar-highlight',
    label: 'Highlight',
    title: 'Highlight text (<mark>)',
    icon: iconSvg('highlight'),
    onClick: () => {
      (editor.chain().focus() as unknown as AnyChain).toggleMark('highlight').run();
    },
    active: () => editor.isActive('highlight'),
  });
  addButton(marks, {
    testid: 'toolbar-link',
    label: 'Link',
    title: 'Insert or edit link (Ctrl+Shift+K)',
    icon: iconSvg('link'),
    onClick: handlers.openLink,
    active: () => editor.isActive('link'),
  });

  const palette: Array<[string, string]> = [
    ['', 'Default'],
    [tokenColor('--vw-accent', '#a8c0e8'), 'Accent'],
    [tokenColor('--vw-ink', '#e8eaf0'), 'Ink'],
    [tokenColor('--vw-ink-2', '#b6bccb'), 'Muted'],
    ['#e0746c', 'Red'],
    ['#d8a94a', 'Amber'],
    ['#7aa2f7', 'Blue'],
  ];
  const seen = new Set<string>();
  const colourOptions: Array<[string, string]> = [];
  for (const [value, label] of palette) {
    if (seen.has(value)) continue;
    seen.add(value);
    colourOptions.push([value, label]);
  }
  const colourSelect = selectInput(colourOptions, {
    testid: 'toolbar-color',
    label: 'Text colour',
    class: 'ad-toolbar-select ad-toolbar-colour',
  });
  colourSelect.title = 'Text colour';
  colourSelect.addEventListener('change', () => {
    const value = colourSelect.value;
    if (!value) editor.chain().focus().unsetColor().run();
    else editor.chain().focus().setColor(value).run();
  });
  refreshers.push(() => {
    const colour = String(editor.getAttributes('textStyle').color ?? '').toLowerCase();
    colourSelect.value = seen.has(colour) ? colour : '';
  });
  marks.append(colourSelect);

  addMenu(marks, {
    testid: 'toolbar-more',
    label: 'More text formatting',
    title: 'More text formatting',
    icon: iconSvg('more'),
    triggerActive: () => editor.isActive('superscript') || editor.isActive('subscript'),
    items: [
      {
        testid: 'toolbar-superscript',
        label: 'Superscript',
        icon: iconSvg('superscript'),
        onClick: () => {
          (editor.chain().focus() as unknown as AnyChain).toggleMark('superscript').run();
        },
        active: () => editor.isActive('superscript'),
      },
      {
        testid: 'toolbar-subscript',
        label: 'Subscript',
        icon: iconSvg('subscript'),
        onClick: () => {
          (editor.chain().focus() as unknown as AnyChain).toggleMark('subscript').run();
        },
        active: () => editor.isActive('subscript'),
      },
      {
        testid: 'toolbar-clear',
        label: 'Clear formatting',
        icon: iconSvg('clear'),
        onClick: () => {
          editor.chain().focus().unsetAllMarks().setParagraph().run();
        },
      },
    ],
  });
  separator();

  /* -------------------------------------------------------------- lists */
  const lists = group();
  addMenu(lists, {
    testid: 'toolbar-list-menu',
    label: 'Lists',
    title: 'Lists and indentation',
    icon: iconSvg('bulletList'),
    triggerActive: () => editor.isActive('bulletList') || editor.isActive('orderedList') || editor.isActive('taskList'),
    items: [
      {
        testid: 'toolbar-bullet-list',
        label: 'Bullet list',
        shortcut: 'Ctrl+Shift+8',
        icon: iconSvg('bulletList'),
        onClick: () => {
          editor.chain().focus().toggleBulletList().run();
        },
        active: () => editor.isActive('bulletList'),
      },
      {
        testid: 'toolbar-ordered-list',
        label: 'Numbered list',
        shortcut: 'Ctrl+Shift+7',
        icon: iconSvg('orderedList'),
        onClick: () => {
          editor.chain().focus().toggleOrderedList().run();
        },
        active: () => editor.isActive('orderedList'),
      },
      {
        testid: 'toolbar-task-list',
        label: 'Task list',
        shortcut: 'Ctrl+Shift+9',
        icon: iconSvg('taskList'),
        onClick: () => {
          editor.chain().focus().toggleTaskList().run();
        },
        active: () => editor.isActive('taskList'),
      },
      {
        testid: 'toolbar-sink',
        label: 'Indent list item',
        icon: iconSvg('sink'),
        onClick: () => {
          if (!editor.chain().focus().sinkListItem('listItem').run()) {
            editor.chain().focus().sinkListItem('taskItem').run();
          }
        },
        disabled: () => !(editor.can().sinkListItem('listItem') || editor.can().sinkListItem('taskItem')),
      },
      {
        testid: 'toolbar-lift',
        label: 'Outdent list item',
        icon: iconSvg('lift'),
        onClick: () => {
          if (!editor.chain().focus().liftListItem('listItem').run()) {
            editor.chain().focus().liftListItem('taskItem').run();
          }
        },
        disabled: () => !(editor.can().liftListItem('listItem') || editor.can().liftListItem('taskItem')),
      },
    ],
  });

  /* ---------------------------------------------------------- alignment */
  const align = group();
  addMenu(align, {
    testid: 'toolbar-align-menu',
    label: 'Alignment',
    title: 'Text and table column alignment',
    icon: iconSvg('alignLeft'),
    items: (['left', 'center', 'right'] as const).map((value) => ({
      testid: 'toolbar-align-' + value,
      label: 'Align ' + value,
      icon: iconSvg(value === 'center' ? 'alignCenter' : value === 'right' ? 'alignRight' : 'alignLeft'),
      onClick: () => {
        if (editor.isActive('table')) {
          setTableColumnAlignment(editor, value);
          return;
        }
        if (value === 'left') editor.chain().focus().unsetTextAlign().run();
        else editor.chain().focus().setTextAlign(value).run();
      },
      active: () => currentAlignment(editor) === value,
    })),
  });
  separator();

  /* -------------------------------------------------------------- insert */
  const insert = group();
  addMenu(insert, {
    testid: 'toolbar-insert-menu',
    label: 'Insert',
    title: 'Insert block',
    icon: iconSvg('plus'),
    triggerText: 'Insert',
    items: [
      { testid: 'toolbar-image', label: 'Image', icon: iconSvg('image'), onClick: handlers.openImage },
      { testid: 'toolbar-table', label: 'Table', icon: iconSvg('table'), onClick: handlers.openTable },
      { testid: 'toolbar-codeblock', label: 'Code block', icon: iconSvg('codeBlock'), onClick: handlers.openCodeBlock },
      { testid: 'toolbar-callout', label: 'Callout', icon: iconSvg('callout'), onClick: handlers.openCallout },
      {
        testid: 'toolbar-divider',
        label: 'Horizontal divider',
        icon: iconSvg('divider'),
        onClick: () => {
          editor.chain().focus().setHorizontalRule().run();
        },
      },
    ],
  });

  /* ------------------------------------------------- contextual: table */
  const tableRow = el('div', {
    class: 'ad-toolbar-row ad-toolbar-context',
    'data-testid': 'table-context-controls',
    role: 'group',
    'aria-label': 'Table controls',
  });
  tableRow.hidden = true;
  toolbar.append(tableRow);
  tableRow.append(el('span', { class: 'ad-toolbar-context-label', text: 'Table' }));
  const tableButton = (testid: string, label: string, icon: string, command: string): void => {
    addButton(tableRow, {
      testid,
      label,
      title: label,
      icon: iconSvg(icon as never),
      onClick: () => {
        chain()[command]().run();
      },
    });
  };
  tableButton('table-row-above', 'Add row above', 'rowAbove', 'addRowBefore');
  tableButton('table-row-below', 'Add row below', 'rowBelow', 'addRowAfter');
  tableButton('table-row-delete', 'Delete row', 'trash', 'deleteRow');
  tableRow.append(el('span', { class: 'ad-toolbar-sep', 'aria-hidden': 'true' }));
  tableButton('table-column-left', 'Add column before', 'colLeft', 'addColumnBefore');
  tableButton('table-column-right', 'Add column after', 'colRight', 'addColumnAfter');
  tableButton('table-column-delete', 'Delete column', 'trash', 'deleteColumn');
  tableRow.append(el('span', { class: 'ad-toolbar-sep', 'aria-hidden': 'true' }));
  tableButton('table-header-toggle', 'Toggle header row', 'headerRow', 'toggleHeaderRow');
  for (const value of ['left', 'center', 'right'] as const) tableAlignButton(tableRow, value, editor, refreshers);
  const mergeButton = addButton(tableRow, {
    testid: 'table-merge-cells',
    label: 'Merge cells (not supported by GFM Markdown)',
    title: 'Merged cells cannot be represented in GitHub-flavored Markdown tables, so merge is disabled. Use a normal row/column layout or preserve a raw MDX table in source.',
    icon: iconSvg('table'),
    onClick: () => undefined,
    disabled: () => true,
  });
  void mergeButton;
  const splitButton = addButton(tableRow, {
    testid: 'table-split-cell',
    label: 'Split cell (not supported by GFM Markdown)',
    title: 'Merged cells are not kept in GitHub-flavored Markdown tables; split is unavailable.',
    icon: iconSvg('table'),
    onClick: () => undefined,
    disabled: () => true,
  });
  void splitButton;
  tableButton('table-header-column-toggle', 'Toggle header column (not supported by GFM Markdown)', 'headerRow', 'toggleHeaderColumn');
  // Disable the two controls that GFM Markdown cannot serialize losslessly.
  refreshers.push(() => {
    const headerColumn = tableRow.querySelector<HTMLButtonElement>('[data-testid="table-header-column-toggle"]');
    if (headerColumn) {
      headerColumn.disabled = true;
      headerColumn.title = 'Header columns cannot be represented in GitHub-flavored Markdown tables (header row only), so this control is disabled.';
    }
  });
  tableRow.append(
    el('span', {
      class: 'ad-toolbar-context-note',
      text: 'GFM tables: header row + column alignment only; merged cells, header columns and widths are not stored.',
    })
  );
  tableButton('table-delete', 'Delete table', 'trash', 'deleteTable');

  /* ------------------------------------------- contextual: code block */
  const codeRow = el('div', {
    class: 'ad-toolbar-row ad-toolbar-context',
    'data-testid': 'code-context-controls',
    role: 'group',
    'aria-label': 'Code block controls',
  });
  codeRow.hidden = true;
  codeRow.append(el('span', { class: 'ad-toolbar-context-label', text: 'Code' }));
  const languageSelect = selectInput(
    CODE_LANGUAGES.map((entry): [string, string] => [entry.value, entry.label]),
    { testid: 'code-language-select', label: 'Code block language', class: 'ad-toolbar-select' }
  );
  languageSelect.title = 'Code block language';
  const codeTitleInput = el('input', {
    type: 'text',
    class: 'ad-toolbar-input',
    placeholder: 'Title / filename',
    'aria-label': 'Code block title or filename',
    'data-testid': 'code-title-input',
    spellcheck: 'false',
  });
  const codeHighlightInput = el('input', {
    type: 'text',
    class: 'ad-toolbar-input ad-toolbar-input-small',
    placeholder: 'Lines e.g. 1,3-5',
    'aria-label': 'Highlighted line numbers or ranges',
    'data-testid': 'code-highlight-input',
    spellcheck: 'false',
  });
  const codeSettings = addButton(codeRow, {
    testid: 'code-settings',
    label: 'Code block settings',
    title: 'Language, title and highlighted lines',
    icon: iconSvg('codeBlock'),
    onClick: handlers.openCodeBlock,
  });
  void codeSettings;
  const codeCopy = el('button', {
    type: 'button',
    class: 'ad-btn ghost small ad-toolbar-text-btn',
    title: 'Copy code',
    'aria-label': 'Copy code block',
    'data-testid': 'code-copy-button',
  });
  codeCopy.innerHTML = iconSvg('copy') + '<span>Copy</span>';
  const codeCopyStatus = el('span', {
    class: 'ad-visually-hidden',
    role: 'status',
    'aria-live': 'polite',
    'data-testid': 'code-copy-status',
  });
  const codeDelete = el('button', {
    type: 'button',
    class: 'ad-btn ghost small ad-toolbar-text-btn',
    title: 'Remove code block',
    'aria-label': 'Remove code block',
    'data-testid': 'code-delete-button',
    text: 'Remove',
  });
  codeRow.append(languageSelect, codeTitleInput, codeHighlightInput, codeCopy, codeCopyStatus, codeDelete);
  toolbar.append(codeRow);

  languageSelect.addEventListener('change', () => {
    editor.chain().focus().updateAttributes('codeBlock', { language: languageSelect.value || null }).run();
  });
  const currentCodeBlock = () => {
    const { $from } = editor.state.selection;
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      const node = $from.node(depth);
      if (node.type.name === 'codeBlock') return { node, depth, meta: String(node.attrs.meta ?? '') };
    }
    return null;
  };
  const applyCodeMetaFromInputs = (): void => {
    const block = currentCodeBlock();
    if (!block) return;
    const rawHighlights = codeHighlightInput.value.trim();
    if (rawHighlights && !/^\d+(?:\s*-\s*\d+)?(?:\s*,\s*\d+(?:\s*-\s*\d+)?)*$/.test(rawHighlights)) {
      codeHighlightInput.classList.add('is-invalid');
      codeHighlightInput.setAttribute('aria-invalid', 'true');
      codeHighlightInput.title = 'Use line numbers or ranges such as 1,3-5.';
      return;
    }
    codeHighlightInput.classList.remove('is-invalid');
    codeHighlightInput.removeAttribute('aria-invalid');
    codeHighlightInput.title = '';
    const meta = updateCodeMeta(block.meta, {
      title: codeTitleInput.value.trim() || null,
      highlights: rawHighlights || null,
    });
    editor.chain().focus().updateAttributes('codeBlock', { meta }).run();
  };
  codeTitleInput.addEventListener('change', applyCodeMetaFromInputs);
  codeHighlightInput.addEventListener('change', applyCodeMetaFromInputs);
  codeTitleInput.addEventListener('keydown', (event) => {
    if (isImeKey(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      codeTitleInput.blur();
    } else if (event.key === 'Escape') {
      codeTitleInput.blur();
      editor.commands.focus();
    }
  });
  codeHighlightInput.addEventListener('keydown', (event) => {
    if (isImeKey(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      codeHighlightInput.blur();
    } else if (event.key === 'Escape') {
      codeHighlightInput.blur();
      editor.commands.focus();
    }
  });
  codeCopy.addEventListener('click', () => {
    const block = currentCodeBlock();
    if (!block) return;
    copyText(block.node.textContent);
    codeCopy.classList.add('is-active');
    codeCopy.querySelector('span')!.textContent = 'Copied';
    codeCopyStatus.textContent = 'Copied code block to clipboard';
    if (codeCopyTimer !== null) window.clearTimeout(codeCopyTimer);
    codeCopyTimer = window.setTimeout(() => {
      codeCopyTimer = null;
      codeCopy.classList.remove('is-active');
      const span = codeCopy.querySelector('span');
      if (span) span.textContent = 'Copy';
      codeCopyStatus.textContent = '';
    }, 1200);
  });
  codeDelete.addEventListener('click', () => {
    editor.chain().focus().selectParentNode().deleteSelection().run();
  });

  /* --------------------------------------------- contextual: callout */
  const calloutRow = el('div', {
    class: 'ad-toolbar-row ad-toolbar-context',
    'data-testid': 'admonition-context-controls',
    role: 'group',
    'aria-label': 'Callout controls',
  });
  calloutRow.hidden = true;
  calloutRow.append(el('span', { class: 'ad-toolbar-context-label', text: 'Callout' }));
  const calloutKind = selectInput(
    [
      ['note', 'Note'],
      ['tip', 'Tip'],
      ['caution', 'Caution'],
      ['danger', 'Danger'],
    ],
    { testid: 'admonition-toolbar-kind', label: 'Callout type', class: 'ad-toolbar-select' }
  );
  const calloutTitle = el('input', {
    type: 'text',
    class: 'ad-toolbar-input',
    placeholder: 'Optional callout title',
    'aria-label': 'Callout title',
    'data-testid': 'admonition-toolbar-title',
    spellcheck: 'false',
  });
  const calloutUnwrap = el('button', {
    type: 'button',
    class: 'ad-btn ghost small ad-toolbar-text-btn',
    title: 'Remove the callout wrapper and keep its content',
    'data-testid': 'admonition-toolbar-unwrap',
    text: 'Unwrap callout',
  });
  calloutRow.append(calloutKind, calloutTitle, calloutUnwrap);
  toolbar.append(calloutRow);

  const currentAdmonition = () => {
    const { $from } = editor.state.selection;
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      const node = $from.node(depth);
      if (node.type.name === 'admonition') return { node, depth };
    }
    return null;
  };
  calloutKind.addEventListener('change', () => {
    editor.chain().focus().updateAttributes('admonition', { kind: calloutKind.value }).run();
  });
  calloutTitle.addEventListener('change', () => {
    editor.chain().focus().updateAttributes('admonition', { title: calloutTitle.value.trim() || null }).run();
  });
  calloutTitle.addEventListener('keydown', (event) => {
    if (isImeKey(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      calloutTitle.blur();
    } else if (event.key === 'Escape') {
      calloutTitle.blur();
      editor.commands.focus();
    }
  });
  calloutUnwrap.addEventListener('click', () => {
    const found = currentAdmonition();
    if (!found) return;
    const { state, view } = editor;
    const pos = state.selection.$from.before(found.depth);
    const tr = state.tr.replaceWith(pos, pos + found.node.nodeSize, found.node.content);
    view.dispatch(tr.scrollIntoView());
    view.focus();
  });

  /* ------------------------------------------------------- outside close */
  const onDocumentPointer = (event: PointerEvent): void => {
    if (!openMenu) return;
    if (event.target instanceof Node && openMenu.contains(event.target)) return;
    closeMenus();
  };
  const onDocumentKey = (event: KeyboardEvent): void => {
    if (isImeKey(event)) return;
    if (event.key === 'Escape' && openMenu) {
      closeMenus();
    }
  };
  const onWindowResize = (): void => {
    if (openMenu) closeMenus();
  };
  const onToolbarKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || isImeKey(event) || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || !toolbar.contains(target)) return;
    if (target.closest('.ad-tool-menu')) return;
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft' && event.key !== 'Home' && event.key !== 'End') return;
    const buttons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')).filter(
      (button) => button.offsetParent !== null
    );
    const current = buttons.indexOf(target);
    if (current < 0 || !buttons.length) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };
  document.addEventListener('pointerdown', onDocumentPointer, true);
  document.addEventListener('keydown', onDocumentKey, true);
  window.addEventListener('resize', onWindowResize);
  toolbar.addEventListener('keydown', onToolbarKey);

  /* ------------------------------------------------------------- syncing */
  const refresh = (): void => {
    if (editor.isDestroyed) return;
    for (const entry of refreshers) entry();
    headingSelect.value = currentBlockValue(editor) || 'p';
    tableRow.hidden = !editor.isActive('table');
    codeRow.hidden = !editor.isActive('codeBlock');
    calloutRow.hidden = !editor.isActive('admonition');
    if (!codeRow.hidden) {
      const attrs = editor.getAttributes('codeBlock');
      const language = String(attrs.language ?? '');
      languageSelect.value = CODE_LANGUAGES.some((entry) => entry.value === language) ? language : '';
      const parsed = parseCodeMeta(attrs.meta);
      if (document.activeElement !== codeTitleInput) codeTitleInput.value = parsed.title ?? '';
      if (document.activeElement !== codeHighlightInput) {
        codeHighlightInput.value = parsed.highlightSpec;
        codeHighlightInput.classList.remove('is-invalid');
        codeHighlightInput.removeAttribute('aria-invalid');
      }
    }
    if (!calloutRow.hidden) {
      const attrs = editor.getAttributes('admonition');
      const kind = String(attrs.kind ?? 'note');
      calloutKind.value = ['note', 'tip', 'caution', 'danger'].includes(kind) ? kind : 'note';
      if (document.activeElement !== calloutTitle) calloutTitle.value = String(attrs.title ?? '');
    }
  };

  const onTransaction = (): void => refresh();
  const onSelection = (): void => refresh();
  const onFocus = (): void => refresh();
  editor.on('transaction', onTransaction);
  editor.on('selectionUpdate', onSelection);
  editor.on('focus', onFocus);
  refresh();

  return {
    refresh,
    destroy: () => {
      document.removeEventListener('pointerdown', onDocumentPointer, true);
      document.removeEventListener('keydown', onDocumentKey, true);
      window.removeEventListener('resize', onWindowResize);
      toolbar.removeEventListener('keydown', onToolbarKey);
      if (codeCopyTimer !== null) window.clearTimeout(codeCopyTimer);
      codeCopyTimer = null;
      editor.off('transaction', onTransaction);
      editor.off('selectionUpdate', onSelection);
      editor.off('focus', onFocus);
      toolbar.replaceChildren();
      toolbar.classList.remove('ad-toolbar');
      toolbar.removeAttribute('role');
      toolbar.removeAttribute('aria-label');
    },
  };
}
