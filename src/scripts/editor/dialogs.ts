/*
 * Modal dialogs for the editor.
 *
 * Plain DOM, created per open, appended to <body>. User values are always
 * written with textContent: a page can never smuggle markup or script into the
 * console chrome. Escape and Cancel close; Apply reports inline errors by
 * throwing.
 */
import type { Editor } from '@tiptap/core';
import { el, field, selectInput, textInput } from './dom.ts';
import { CODE_LANGUAGES } from './highlight.ts';
import { NODE } from '../../lib/editor/types.ts';
import { isSafeLink } from '../../lib/editor/url-policy.ts';
import type { DocumentImage, EditorPageLink, ImageUploadDetails } from './controller.ts';

type UploadImage = (file: File, details: ImageUploadDetails) => Promise<DocumentImage | null>;

/* ------------------------------------------------------------- modal shell */

interface DialogExtra {
  label: string;
  testid?: string;
  onClick: () => void;
  closeAfter?: boolean;
}

interface DialogOptions {
  title: string;
  description?: string;
  content: HTMLElement;
  applyLabel?: string;
  onApply?: () => boolean | Promise<boolean>;
  extras?: DialogExtra[];
  onClose?: () => void;
}

const FOCUSABLE = 'button, input, select, textarea, [href], [tabindex]:not([tabindex="-1"])';

export function openDialog(options: DialogOptions): void {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const error = el('p', { class: 'ad-dialog-error', role: 'alert' });
  error.hidden = true;

  const panel = el('div', {
    class: 'ad-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': options.title,
    tabindex: '-1',
  });
  panel.append(el('h2', { class: 'ad-dialog-title', text: options.title }));

  const body = el('div', { class: 'ad-dialog-body' });
  if (options.description) body.append(el('p', { class: 'ad-dialog-desc', text: options.description }));
  body.append(options.content);
  panel.append(body, error);

  const footer = el('div', { class: 'ad-dialog-actions' });
  const extras = el('div', { class: 'ad-dialog-extras' });
  footer.append(extras);
  footer.append(el('span', { class: 'ad-dialog-spacer' }));

  const cancel = el('button', {
    type: 'button',
    class: 'ad-btn ghost',
    'data-testid': 'dialog-cancel',
    text: 'Cancel',
  });
  const apply = el('button', {
    type: 'button',
    class: 'ad-btn primary',
    'data-testid': 'dialog-apply',
    text: options.applyLabel ?? 'Apply',
  });
  footer.append(cancel, apply);
  panel.append(footer);

  const backdrop = el('div', { class: 'ad-dialog-backdrop' });
  backdrop.append(panel);
  document.body.append(backdrop);

  // Keep assistive technology and keyboard navigation inside the modal.
  const inerted: HTMLElement[] = [];
  for (const child of Array.from(document.body.children)) {
    if (child === backdrop || !(child instanceof HTMLElement)) continue;
    if (!child.inert) {
      child.inert = true;
      inerted.push(child);
    }
  }

  let busy = false;
  let closed = false;

  const close = (): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKeydown, true);
    backdrop.remove();
    for (const child of inerted) child.inert = false;
    options.onClose?.();
    if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
      previousFocus.focus();
    }
  };

  const showError = (message: string): void => {
    error.textContent = message;
    error.hidden = false;
  };

  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!busy) close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (node) => !node.hasAttribute('disabled') && node.offsetParent !== null
    );
    if (!focusable.length) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!panel.contains(document.activeElement)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  document.addEventListener('keydown', onKeydown, true);

  for (const extra of options.extras ?? []) {
    const button = el('button', {
      type: 'button',
      class: 'ad-btn ghost small',
      'data-testid': extra.testid ?? null,
      text: extra.label,
    });
    button.addEventListener('click', () => {
      if (busy) return;
      extra.onClick();
      if (extra.closeAfter) close();
    });
    extras.append(button);
  }

  cancel.addEventListener('click', () => {
    if (!busy) close();
  });
  backdrop.addEventListener('mousedown', (event) => {
    if (event.target === backdrop && !busy) close();
  });
  apply.addEventListener('click', async () => {
    if (busy) return;
    error.hidden = true;
    busy = true;
    apply.disabled = true;
    cancel.disabled = true;
    for (const extra of Array.from(extras.querySelectorAll('button'))) extra.disabled = true;
    panel.setAttribute('aria-busy', 'true');
    const original = apply.textContent ?? 'Apply';
    apply.textContent = 'Working...';
    try {
      const result = options.onApply ? await options.onApply() : true;
      if (result !== false) close();
    } catch (err) {
      showError(err instanceof Error && err.message ? err.message : String(err));
    } finally {
      busy = false;
      if (!closed) {
        apply.disabled = false;
        cancel.disabled = false;
        for (const extra of Array.from(extras.querySelectorAll('button'))) extra.disabled = false;
        panel.removeAttribute('aria-busy');
        apply.textContent = original;
        apply.focus();
      }
    }
  });

  window.setTimeout(() => {
    if (closed) return;
    const first = body.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? apply).focus();
  }, 0);
}

/* ------------------------------------------------------------------ links */

export function isSafeLinkHref(raw: string): boolean {
  return isSafeLink(raw);
}

export function openLinkDialog(editor: Editor, getLinks: () => EditorPageLink[]): void {
  const editing = editor.isActive('link');
  const existing = editing ? (editor.getAttributes('link') as { href?: string; title?: string }) : {};
  const { empty } = editor.state.selection;
  const content = el('div', { class: 'ad-dialog-stack' });

  const links = getLinks();
  let urlInput: HTMLInputElement;
  if (links.length) {
    const options: Array<[string, string]> = [['', 'Custom URL']];
    for (const link of links) options.push([link.href, link.label + '  (' + link.href + ')']);
    const internal = selectInput(options, { testid: 'link-internal', label: 'Internal documentation page' });
    internal.addEventListener('change', () => {
      if (internal.value) urlInput.value = internal.value;
    });
    content.append(field('Internal page', internal, 'Choose a page in this documentation, or paste a URL below.'));
  }

  urlInput = textInput({
    value: typeof existing.href === 'string' ? existing.href : '',
    placeholder: 'https://example.com or ../guide/',
    testid: 'link-url',
    label: 'Link URL',
  });
  const titleInput = textInput({
    value: typeof existing.title === 'string' ? existing.title : '',
    placeholder: 'Optional title',
    testid: 'link-title',
    label: 'Link title',
  });
  content.append(field('URL', urlInput), field('Title', titleInput, 'Optional tooltip. Serialized as the Markdown link title.'));

  let textInputEl: HTMLInputElement | null = null;
  if (empty && !editing) {
    textInputEl = textInput({ value: '', placeholder: 'Text to link', testid: 'link-text', label: 'Link text' });
    content.append(field('Link text', textInputEl, 'The selection is empty, so this text is inserted with the link.'));
  }

  openDialog({
    title: editing ? 'Edit link' : 'Insert link',
    content,
    extras: editing
      ? [
          {
            label: 'Remove link',
            testid: 'link-remove',
            closeAfter: true,
            onClick: () => {
              editor.chain().focus().unsetLink().run();
            },
          },
        ]
      : undefined,
    onApply: () => {
      const href = urlInput.value.trim();
      if (!isSafeLinkHref(href)) {
        throw new Error('Enter a safe URL (http, https, mailto, tel or a relative path; protocol-relative // links and javascript:, data:, vbscript: are not allowed).');
      }
      const title = titleInput.value.trim();
      if (empty) {
        if (editing) {
          editor.chain().focus().extendMarkRange('link').setLink({ href, title: title || null }).run();
          return true;
        }
        const text = textInputEl?.value.trim() ?? '';
        if (!text) throw new Error('Select some text, or type the text to link.');
        const attrs: Record<string, unknown> = { href };
        if (title) attrs.title = title;
        editor
          .chain()
          .focus()
          .insertContent({ type: 'text', text, marks: [{ type: 'link', attrs }] })
          .run();
        return true;
      }
      editor.chain().focus().setLink({ href, title: title || null }).run();
      return true;
    },
  });
}

/* ----------------------------------------------------------------- images */

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function prettifyFileName(name: string): string {
  return name
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (character) => character.toUpperCase());
}

function insertImageNode(editor: Editor, image: DocumentImage): void {
  editor
    .chain()
    .focus()
    .insertContent({
      type: NODE.image,
      attrs: {
        src: image.src,
        alt: image.alt,
        title: image.title,
        width: image.width,
        caption: image.caption,
      },
    })
    .run();
}

/** Upload one pasted/dropped file and insert the resulting node. */
export async function uploadAndInsertImage(
  editor: Editor,
  file: File,
  upload: UploadImage,
  onError?: (message: string) => void
): Promise<boolean> {
  if (!IMAGE_TYPES.includes(file.type)) {
    onError?.('Unsupported image type. Use ' + IMAGE_TYPES.join(', ') + '.');
    return false;
  }
  try {
    const image = await upload(file, {
      alt: prettifyFileName(file.name),
      title: null,
      caption: null,
      width: null,
    });
    if (!image) {
      onError?.('The image could not be uploaded. Try again.');
      return false;
    }
    insertImageNode(editor, image);
    return true;
  } catch (err) {
    console.error('[editor] image upload failed', err);
    onError?.(err instanceof Error && err.message ? err.message : 'The image could not be uploaded.');
    return false;
  }
}

function assertNotInTableCell(editor: Editor, what: string): void {
  if (editor.isActive('table')) {
    throw new Error(what + ' cannot be inserted inside a table cell. Place the cursor after the table and try again.');
  }
}

export function openImageDialog(editor: Editor, upload: UploadImage): void {
  const content = el('div', { class: 'ad-dialog-stack' });

  const fileInput = el('input', {
    type: 'file',
    accept: IMAGE_TYPES.join(','),
    class: 'ad-image-file',
    'data-testid': 'image-file',
    'aria-label': 'Choose an image file',
  });
  const dropZone = el('label', { class: 'ad-drop-zone' });
  dropZone.append(
    el('span', { class: 'ad-drop-zone-title', text: 'Drop an image here or choose a file' }),
    el('span', { class: 'ad-drop-zone-hint', text: 'PNG, JPEG, WebP, GIF or AVIF - stored next to the page.' }),
    fileInput
  );

  const preview = el('img', { class: 'ad-image-preview', alt: '' });
  preview.hidden = true;
  const fileInfo = el('span', { class: 'ad-image-info' });
  const previewWrap = el('div', { class: 'ad-image-preview-wrap' });
  previewWrap.append(preview, fileInfo);
  previewWrap.hidden = true;

  const altInput = textInput({ placeholder: 'Describe the image for screen readers', testid: 'image-alt', label: 'Alt text' });
  const captionInput = textInput({ placeholder: 'Optional caption shown below the image', testid: 'image-caption', label: 'Caption' });

  const naturalInput = el('input', { type: 'checkbox', 'data-testid': 'image-width-natural', 'aria-label': 'Use natural width' });
  naturalInput.checked = true;
  const naturalField = el('label', { class: 'ad-checkbox' });
  naturalField.append(naturalInput, el('span', { text: 'Natural width' }));

  const widthSlider = el('input', {
    type: 'range',
    min: '25',
    max: '100',
    step: '5',
    value: '100',
    class: 'ad-range',
    'data-testid': 'image-width-range',
    'aria-label': 'Display width percentage',
  });
  widthSlider.disabled = true;
  const widthValue = el('span', { class: 'ad-range-value', text: 'natural' });
  const widthRow = el('div', { class: 'ad-width-row' });
  widthRow.append(widthSlider, widthValue, naturalField);

  content.append(dropZone, previewWrap, field('Alt text', altInput, 'Required. Describe what the image shows.'), field('Caption', captionInput), field('Width', widthRow, 'Percent of the content column, or natural image width.'));

  let file: File | null = null;
  let previewUrl: string | null = null;
  const inline = el('p', { class: 'ad-dialog-hint' });
  inline.hidden = true;
  content.append(inline);
  const setInlineError = (message: string): void => {
    inline.textContent = message;
    inline.hidden = false;
  };

  const chooseFile = (next: File | null): void => {
    if (!next) return;
    if (!IMAGE_TYPES.includes(next.type)) {
      setInlineError('Unsupported image type. Use ' + IMAGE_TYPES.join(', ') + '.');
      return;
    }
    inline.hidden = true;
    file = next;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(next);
    preview.src = previewUrl;
    preview.alt = altInput.value.trim();
    preview.hidden = false;
    previewWrap.hidden = false;
    fileInfo.textContent = next.name + ' - ' + formatBytes(next.size);
    if (!altInput.value.trim()) altInput.value = prettifyFileName(next.name);
  };

  fileInput.addEventListener('change', () => chooseFile(fileInput.files && fileInput.files[0] ? fileInput.files[0] : null));
  dropZone.addEventListener('dragover', (event) => {
    event.preventDefault();
    dropZone.classList.add('is-dragging');
  });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('is-dragging'));
  dropZone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropZone.classList.remove('is-dragging');
    const dropped = event.dataTransfer?.files && event.dataTransfer.files[0] ? event.dataTransfer.files[0] : null;
    chooseFile(dropped);
  });

  naturalInput.addEventListener('change', () => {
    widthSlider.disabled = naturalInput.checked;
    widthValue.textContent = naturalInput.checked ? 'natural' : widthSlider.value + '%';
  });
  widthSlider.addEventListener('input', () => {
    widthValue.textContent = widthSlider.value + '%';
  });

  openDialog({
    title: 'Insert image',
    content,
    applyLabel: 'Upload and insert',
    onApply: async () => {
      if (!file) throw new Error('Choose an image file first.');
      assertNotInTableCell(editor, 'Images');
      const alt = altInput.value.trim();
      if (!alt) throw new Error('Alt text is required: describe the image for screen readers.');
      const details: ImageUploadDetails = {
        alt,
        title: null,
        caption: captionInput.value.trim() || null,
        width: naturalInput.checked ? null : Number(widthSlider.value),
      };
      const image = await upload(file, details);
      if (!image) throw new Error('The image could not be uploaded. Try again.');
      insertImageNode(editor, image);
      return true;
    },
    onClose: () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
  });
}

/* ----------------------------------------------------------------- tables */

function clampInt(value: string, min: number, max: number, fallback: number): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function openTableDialog(editor: Editor): void {
  const content = el('div', { class: 'ad-dialog-stack' });
  const rows = textInput({ type: 'number', value: '3', min: 1, max: 12, testid: 'table-rows', label: 'Rows' });
  const cols = textInput({ type: 'number', value: '3', min: 1, max: 12, testid: 'table-columns', label: 'Columns' });
  const headerWrap = el('label', { class: 'ad-checkbox' });
  const header = el('input', { type: 'checkbox', 'data-testid': 'table-header-row', 'aria-label': 'Header row' });
  header.checked = true;
  headerWrap.append(header, el('span', { text: 'Header row' }));

  const grid = el('div', { class: 'ad-dialog-grid' });
  grid.append(field('Rows', rows), field('Columns', cols));
  content.append(grid, field('First row', headerWrap));

  openDialog({
    title: 'Insert table',
    content,
    onApply: () => {
      assertNotInTableCell(editor, 'Tables');
      const rowCount = clampInt(rows.value, 1, 12, 3);
      const columnCount = clampInt(cols.value, 1, 12, 3);
      editor
        .chain()
        .focus()
        .insertTable({ rows: rowCount, cols: columnCount, withHeaderRow: header.checked })
        .run();
      return true;
    },
  });
}

/* ------------------------------------------------------------- code block */

export function openCodeBlockDialog(editor: Editor): void {
  const content = el('div', { class: 'ad-dialog-stack' });
  const current = editor.isActive('codeBlock') ? String(editor.getAttributes('codeBlock').language ?? '') : '';
  const language = selectInput(
    CODE_LANGUAGES.map((entry): [string, string] => [entry.value, entry.label]),
    { testid: 'codeblock-language', label: 'Code language', value: CODE_LANGUAGES.some((entry) => entry.value === current) ? current : '' }
  );
  content.append(field('Language', language, 'Fence info stored in the Markdown.'));

  openDialog({
    title: editor.isActive('codeBlock') ? 'Code block language' : 'Insert code block',
    content,
    onApply: () => {
      assertNotInTableCell(editor, 'Code blocks');
      const value = language.value || null;
      if (editor.isActive('codeBlock')) {
        editor.chain().focus().updateAttributes('codeBlock', { language: value }).run();
        return true;
      }
      if (!editor.chain().focus().setCodeBlock({ language: value }).run()) {
        editor.chain().focus().insertContent({ type: NODE.codeBlock, attrs: { language: value } }).run();
      }
      return true;
    },
  });
}

/* --------------------------------------------------------------- callouts */

const CALLOUT_KINDS: Array<[string, string]> = [
  ['note', 'Note'],
  ['tip', 'Tip'],
  ['caution', 'Caution'],
  ['danger', 'Danger'],
];

export function openCalloutDialog(editor: Editor): void {
  const content = el('div', { class: 'ad-dialog-stack' });
  const kind = selectInput(CALLOUT_KINDS as Array<[string, string]>, { testid: 'callout-kind', label: 'Callout type' });
  const title = textInput({ placeholder: 'Optional title', testid: 'callout-title', label: 'Callout title' });
  content.append(field('Type', kind), field('Title', title, 'Shown in the callout header.'));

  openDialog({
    title: 'Insert callout',
    content,
    onApply: () => {
      assertNotInTableCell(editor, 'Callouts');
      const from = editor.state.selection.from;
      editor
        .chain()
        .focus()
        .insertContent({
          type: NODE.admonition,
          attrs: { kind: kind.value, title: title.value.trim() || null },
          content: [{ type: NODE.paragraph }],
        })
        .run();
      const inserted = editor.state.doc.nodeAt(from);
      if (inserted && inserted.type.name === NODE.admonition) {
        const target = Math.min(from + 2, editor.state.doc.content.size);
        editor.chain().focus().setTextSelection(target).run();
      }
      return true;
    },
  });
}
