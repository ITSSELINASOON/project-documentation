/*
 * Formatting toolbar.
 *
 * Built from native controls so keyboard and screen-reader behaviour is free.
 * Every button reports its state through aria-pressed / disabled, and the whole
 * bar re-syncs on every transaction so selections and contextual controls stay
 * truthful.
 */
import type { Editor } from '@tiptap/core';
import { el, selectInput, setPressed, tokenColor } from './dom.ts';
import { iconSvg } from './icons.ts';
import { CODE_LANGUAGES } from './highlight.ts';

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
  icon: string;
  onClick: () => void;
  active?: () => boolean;
  disabled?: () => boolean;
}

type AnyChain = Record<string, (...args: unknown[]) => AnyChain> & { run: () => boolean };

function currentBlockValue(editor: Editor): string {
  const parent = editor.state.selection.$from.parent;
  if (parent.type.name === 'heading') return 'h' + String(parent.attrs.level ?? 1);
  if (parent.type.name === 'paragraph') return 'p';
  return '';
}

function currentAlignment(editor: Editor): 'left' | 'center' | 'right' {
  const normalise = (value: unknown): 'left' | 'center' | 'right' => (value === 'center' ? 'center' : value === 'right' ? 'right' : 'left');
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

export function createToolbar(toolbar: HTMLElement, editor: Editor, handlers: ToolbarHandlers): ToolbarController {
  toolbar.replaceChildren();
  toolbar.classList.add('ad-toolbar');
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', 'Formatting');

  const refreshers: Array<() => void> = [];

  const group = (): HTMLElement => {
    const node = el('div', { class: 'ad-toolbar-group' });
    toolbar.append(node);
    return node;
  };
  const separator = (): void => {
    toolbar.append(el('span', { class: 'ad-toolbar-sep', 'aria-hidden': 'true' }));
  };

  const addButton = (parent: HTMLElement, spec: ButtonSpec): HTMLButtonElement => {
    const button = el('button', {
      type: 'button',
      class: 'ad-tool-btn',
      'data-testid': spec.testid,
      title: spec.label,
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

  const chain = () => editor.chain().focus() as unknown as AnyChain;

  /* ------------------------------------------------------------ history */
  const history = group();
  addButton(history, {
    testid: 'toolbar-undo',
    label: 'Undo',
    icon: iconSvg('undo'),
    onClick: () => {
      editor.chain().focus().undo().run();
    },
    disabled: () => !editor.can().undo(),
  });
  addButton(history, {
    testid: 'toolbar-redo',
    label: 'Redo',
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
    ],
    { testid: 'heading-select', label: 'Block type', class: 'ad-toolbar-select ad-toolbar-select-wide' }
  );
  headingSelect.title = 'Block type';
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
    icon: iconSvg('bold'),
    onClick: () => {
      editor.chain().focus().toggleBold().run();
    },
    active: () => editor.isActive('bold'),
  });
  addButton(marks, {
    testid: 'toolbar-italic',
    label: 'Italic',
    icon: iconSvg('italic'),
    onClick: () => {
      editor.chain().focus().toggleItalic().run();
    },
    active: () => editor.isActive('italic'),
  });
  addButton(marks, {
    testid: 'toolbar-underline',
    label: 'Underline',
    icon: iconSvg('underline'),
    onClick: () => {
      editor.chain().focus().toggleUnderline().run();
    },
    active: () => editor.isActive('underline'),
  });
  addButton(marks, {
    testid: 'toolbar-strike',
    label: 'Strikethrough',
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

  const palette: Array<[string, string]> = [
    ['', 'Default colour'],
    [tokenColor('--vw-accent', '#bfe97e'), 'Accent'],
    [tokenColor('--vw-ink', '#edf0e8'), 'Ink'],
    [tokenColor('--vw-ink-2', '#a7b1a2'), 'Muted'],
    ['#e0746c', 'Signal red'],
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
    class: 'ad-toolbar-select',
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

  addButton(marks, {
    testid: 'toolbar-clear',
    label: 'Clear formatting',
    icon: iconSvg('clear'),
    onClick: () => {
      editor.chain().focus().unsetAllMarks().setParagraph().run();
    },
  });
  separator();

  /* ---------------------------------------------------------- alignment */
  const align = group();
  const alignIcon = { left: iconSvg('alignLeft'), center: iconSvg('alignCenter'), right: iconSvg('alignRight') };
  const setAlignment = (value: 'left' | 'center' | 'right'): void => {
    if (editor.isActive('table')) {
      const type = editor.isActive('tableHeader') ? 'tableHeader' : 'tableCell';
      const next = value === 'left' ? null : value;
      editor.chain().focus().updateAttributes(type, { textAlign: next }).run();
      return;
    }
    if (value === 'left') editor.chain().focus().unsetTextAlign().run();
    else editor.chain().focus().setTextAlign(value).run();
  };
  for (const value of ['left', 'center', 'right'] as const) {
    addButton(align, {
      testid: 'toolbar-align-' + value,
      label: 'Align ' + value,
      icon: alignIcon[value],
      onClick: () => setAlignment(value),
      active: () => currentAlignment(editor) === value,
    });
  }
  separator();

  /* --------------------------------------------------------------- lists */
  const lists = group();
  addButton(lists, {
    testid: 'toolbar-bullet-list',
    label: 'Bullet list',
    icon: iconSvg('bulletList'),
    onClick: () => {
      editor.chain().focus().toggleBulletList().run();
    },
    active: () => editor.isActive('bulletList'),
  });
  addButton(lists, {
    testid: 'toolbar-ordered-list',
    label: 'Ordered list',
    icon: iconSvg('orderedList'),
    onClick: () => {
      editor.chain().focus().toggleOrderedList().run();
    },
    active: () => editor.isActive('orderedList'),
  });
  addButton(lists, {
    testid: 'toolbar-task-list',
    label: 'Task list',
    icon: iconSvg('taskList'),
    onClick: () => {
      editor.chain().focus().toggleTaskList().run();
    },
    active: () => editor.isActive('taskList'),
  });
  addButton(lists, {
    testid: 'toolbar-sink',
    label: 'Indent list item',
    icon: iconSvg('sink'),
    onClick: () => {
      if (!editor.chain().focus().sinkListItem('listItem').run()) {
        editor.chain().focus().sinkListItem('taskItem').run();
      }
    },
    disabled: () => !(editor.can().sinkListItem('listItem') || editor.can().sinkListItem('taskItem')),
  });
  addButton(lists, {
    testid: 'toolbar-lift',
    label: 'Outdent list item',
    icon: iconSvg('lift'),
    onClick: () => {
      if (!editor.chain().focus().liftListItem('listItem').run()) {
        editor.chain().focus().liftListItem('taskItem').run();
      }
    },
    disabled: () => !(editor.can().liftListItem('listItem') || editor.can().liftListItem('taskItem')),
  });
  separator();

  /* -------------------------------------------------------------- insert */
  const insert = group();
  addButton(insert, {
    testid: 'toolbar-link',
    label: 'Link',
    icon: iconSvg('link'),
    onClick: handlers.openLink,
    active: () => editor.isActive('link'),
  });
  addButton(insert, {
    testid: 'toolbar-image',
    label: 'Image',
    icon: iconSvg('image'),
    onClick: handlers.openImage,
  });
  addButton(insert, {
    testid: 'toolbar-table',
    label: 'Table',
    icon: iconSvg('table'),
    onClick: handlers.openTable,
  });
  addButton(insert, {
    testid: 'toolbar-codeblock',
    label: 'Code block',
    icon: iconSvg('codeBlock'),
    onClick: handlers.openCodeBlock,
    active: () => editor.isActive('codeBlock'),
  });
  addButton(insert, {
    testid: 'toolbar-callout',
    label: 'Callout',
    icon: iconSvg('callout'),
    onClick: handlers.openCallout,
    active: () => editor.isActive('admonition'),
  });
  addButton(insert, {
    testid: 'toolbar-divider',
    label: 'Horizontal divider',
    icon: iconSvg('divider'),
    onClick: () => {
      editor.chain().focus().setHorizontalRule().run();
    },
  });

  /* ------------------------------------------------- contextual: table */
  const tableRow = el('div', { class: 'ad-toolbar-group ad-toolbar-context', 'data-testid': 'table-context-controls' });
  tableRow.hidden = true;
  toolbar.append(tableRow);
  const tableButton = (testid: string, label: string, icon: string, command: string): void => {
    addButton(tableRow, {
      testid,
      label,
      icon: iconSvg(icon as never),
      onClick: () => {
        chain()[command]().run();
      },
    });
  };
  tableButton('table-row-above', 'Add row above', 'rowAbove', 'addRowBefore');
  tableButton('table-row-below', 'Add row below', 'rowBelow', 'addRowAfter');
  tableButton('table-row-delete', 'Delete row', 'trash', 'deleteRow');
  tableButton('table-column-left', 'Add column left', 'colLeft', 'addColumnBefore');
  tableButton('table-column-right', 'Add column right', 'colRight', 'addColumnAfter');
  tableButton('table-column-delete', 'Delete column', 'trash', 'deleteColumn');
  tableButton('table-header-toggle', 'Toggle header row', 'headerRow', 'toggleHeaderRow');
  tableButton('table-delete', 'Delete table', 'trash', 'deleteTable');

  /* ------------------------------------------- contextual: code language */
  const codeRow = el('div', { class: 'ad-toolbar-group ad-toolbar-context' });
  codeRow.hidden = true;
  const codeLabel = el('span', { class: 'ad-toolbar-label', text: 'Language' });
  const languageSelect = selectInput(
    CODE_LANGUAGES.map((entry): [string, string] => [entry.value, entry.label]),
    { testid: 'code-language-select', label: 'Code block language', class: 'ad-toolbar-select' }
  );
  languageSelect.title = 'Code block language';
  languageSelect.addEventListener('change', () => {
    const value = languageSelect.value;
    editor.chain().focus().updateAttributes('codeBlock', { language: value || null }).run();
  });
  codeRow.append(codeLabel, languageSelect);
  toolbar.append(codeRow);

  /* ------------------------------------------------------------- syncing */
  const refresh = (): void => {
    if (editor.isDestroyed) return;
    for (const entry of refreshers) entry();
    headingSelect.value = currentBlockValue(editor) || 'p';
    tableRow.hidden = !editor.isActive('table');
    codeRow.hidden = !editor.isActive('codeBlock');
    if (!codeRow.hidden) {
      const language = String(editor.getAttributes('codeBlock').language ?? '');
      languageSelect.value = CODE_LANGUAGES.some((entry) => entry.value === language) ? language : '';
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
      editor.off('transaction', onTransaction);
      editor.off('selectionUpdate', onSelection);
      editor.off('focus', onFocus);
      toolbar.replaceChildren();
      toolbar.classList.remove('ad-toolbar');
    },
  };
}
