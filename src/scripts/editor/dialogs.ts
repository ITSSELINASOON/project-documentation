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
import { skeletonLibraryItems } from '../console/skeleton.ts';
import { CODE_LANGUAGES } from './highlight.ts';
import { NODE } from '../../lib/editor/types.ts';
import { parseCodeMeta, updateCodeMeta } from '../../lib/editor/code-meta.ts';
import { isSafeLink, safeImageSrc } from '../../lib/editor/url-policy.ts';
import type {
  DocumentImage,
  EditorAsset,
  EditorPageLink,
  ImageAlign,
  ImageUploadDetails,
  LinkFeedback,
} from './controller.ts';

type UploadImage = (file: File, details: ImageUploadDetails) => Promise<DocumentImage | null>;

/* ------------------------------------------------------------- modal shell */

interface DialogExtra {
  label: string;
  testid?: string;
  /** `close` closes the dialog (and resolves any pending onApply path). */
  onClick: (close: () => void) => void;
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
let dialogInstance = 0;

export function openDialog(options: DialogOptions): void {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleId = 'ad-dialog-title-' + String(++dialogInstance);

  const error = el('p', { class: 'ad-dialog-error', role: 'alert' });
  error.hidden = true;

  const panel = el('div', {
    class: 'ad-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': titleId,
    tabindex: '-1',
  });
  panel.append(el('h2', { class: 'ad-dialog-title', id: titleId, text: options.title }));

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
    if (document.activeElement === panel || !panel.contains(document.activeElement)) {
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
      extra.onClick(() => close());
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
    if (first && !first.hidden && first.offsetParent !== null) first.focus();
    else apply.focus();
  }, 0);
}

/* ------------------------------------------------------------------ links */

export function isSafeLinkHref(raw: string): boolean {
  return isSafeLink(raw);
}

export interface LinkDialogOptions {
  checkLink?: (href: string) => LinkFeedback | null;
  onOpenPage?: (path: string) => void;
}

export function openLinkDialog(editor: Editor, getLinks: () => EditorPageLink[], options: LinkDialogOptions = {}): void {
  const editing = editor.isActive('link');
  const existing = editing ? (editor.getAttributes('link') as { href?: string; title?: string }) : {};
  const { empty } = editor.state.selection;
  const content = el('div', { class: 'ad-dialog-stack' });

  const links = getLinks();
  let internalSelect: HTMLSelectElement | null = null;
  if (links.length) {
    const options: Array<[string, string]> = [['', 'Choose an internal page…']];
    for (const link of links) {
      const suffix = link.href && !link.label.includes(link.href) ? ' — ' + link.href : '';
      options.push([link.href, link.label + suffix]);
    }
    internalSelect = selectInput(options, { testid: 'link-internal', label: 'Internal documentation page' });
    if (typeof existing.href === 'string' && links.some((link) => link.href === existing.href)) {
      internalSelect.value = existing.href;
    }
    content.append(field('Internal page', internalSelect, 'Choose a page in this project, or paste a URL below. Use “Open page” to navigate to it in the console.'));
  }

  const urlInput = textInput({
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
  const feedback = el('p', { class: 'ad-link-feedback', 'data-testid': 'link-warning', hidden: true, role: 'status' });
  const updateFeedback = (): void => {
    const href = urlInput.value.trim();
    feedback.hidden = true;
    feedback.className = 'ad-link-feedback';
    if (!href) return;
    if (!isSafeLinkHref(href)) {
      feedback.textContent = 'Unsafe link target: use http, https, mailto, tel or a relative path. Protocol-relative and script/data URLs are blocked.';
      feedback.className = 'ad-link-feedback is-error';
      feedback.hidden = false;
      return;
    }
    const result = options.checkLink ? options.checkLink(href) : null;
    if (result) {
      feedback.textContent = result.message;
      feedback.className = 'ad-link-feedback is-' + result.level;
      feedback.hidden = false;
    } else if (href.startsWith('.')) {
      feedback.textContent = 'Relative link resolves to a page in this project.';
      feedback.className = 'ad-link-feedback is-ok';
      feedback.hidden = false;
    }
  };
  urlInput.addEventListener('input', updateFeedback);
  if (internalSelect) {
    internalSelect.addEventListener('change', () => {
      if (internalSelect && internalSelect.value) {
        urlInput.value = internalSelect.value;
        updateFeedback();
      }
    });
  }

  content.append(
    field('URL', urlInput, 'Relative paths (../guide/), anchors (#section), external http(s), mailto and tel links are supported.'),
    feedback,
    field('Title', titleInput, 'Optional tooltip. Serialized as the Markdown link title.')
  );

  let textInputEl: HTMLInputElement | null = null;
  if (empty && !editing) {
    textInputEl = textInput({ value: '', placeholder: 'Text to link', testid: 'link-text', label: 'Link text' });
    content.append(field('Link text', textInputEl, 'The selection is empty, so this text is inserted with the link.'));
  }

  const extras: DialogExtra[] = [];
  if (editing) {
    extras.push({
      label: 'Remove link',
      testid: 'link-remove',
      closeAfter: true,
      onClick: () => {
        editor.chain().focus().unsetLink().run();
      },
    });
  }
  if (internalSelect && links.length && options.onOpenPage) {
    extras.push({
      label: 'Open page',
      testid: 'link-open-page',
      onClick: (close) => {
        const target = links.find((link) => link.href === internalSelect?.value);
        if (!target || !target.path) {
          urlInput.focus();
          return;
        }
        close();
        options.onOpenPage?.(target.path);
      },
    });
  }

  openDialog({
    title: editing ? 'Edit link' : 'Insert link',
    content,
    extras,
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
  updateFeedback();
}

/* ----------------------------------------------------------------- images */

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'];
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function prettifyFileName(name: string): string {
  return (
    name
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^./, (character) => character.toUpperCase()) || 'Image'
  );
}

function normaliseAlign(value: unknown): ImageAlign | null {
  return value === 'left' || value === 'center' || value === 'right' ? value : null;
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
        align: normaliseAlign(image.align),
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
      align: null,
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

export interface ImageDialogOptions {
  mode?: 'insert' | 'edit';
  initial?: Partial<DocumentImage>;
  listAssets?: () => Promise<EditorAsset[]>;
  onApplyImage?: (image: DocumentImage) => void;
}

type ImageTab = 'upload' | 'library' | 'url';
let imageDialogInstance = 0;

/**
 * Insert image dialog (Upload / Library / URL) and image properties dialog
 * (edit mode for a selected image). The upload tab keeps the existing pending
 * upload workflow and test ids used by the console shell.
 */
export function openImageDialog(editor: Editor, upload: UploadImage, options: ImageDialogOptions = {}): void {
  const mode = options.mode ?? 'insert';
  const initial = options.initial ?? {};
  const content = el('div', { class: 'ad-dialog-stack' });
  let activeTab: ImageTab = 'upload';
  const tabPrefix = 'ad-image-tab-' + String(++imageDialogInstance);

  const tabs = el('div', { class: 'ad-dialog-tabs', role: 'tablist', 'aria-label': 'Image source' });
  if (mode === 'insert') {
    const tabSpecs: Array<[ImageTab, string, string]> = [
      ['upload', 'Upload', 'image-tab-upload'],
      ['library', 'Repository', 'image-tab-library'],
      ['url', 'From URL', 'image-tab-url'],
    ];
    for (const [tab, label, testid] of tabSpecs) {
      const active = tab === activeTab;
      const button = el('button', {
        type: 'button',
        class: 'ad-dialog-tab' + (active ? ' is-active' : ''),
        id: tabPrefix + '-tab-' + tab,
        role: 'tab',
        'aria-selected': active ? 'true' : 'false',
        'aria-controls': tabPrefix + '-panel-' + tab,
        tabindex: active ? '0' : '-1',
        'data-testid': testid,
        text: label,
      });
      button.dataset.tab = tab;
      button.addEventListener('click', () => setTab(tab));
      tabs.append(button);
    }
    tabs.addEventListener('keydown', (event) => {
      const tabButtons = Array.from(tabs.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      const current = tabButtons.indexOf(document.activeElement as HTMLButtonElement);
      if (current < 0) return;
      let next = -1;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % tabButtons.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + tabButtons.length) % tabButtons.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabButtons.length - 1;
      if (next < 0) return;
      event.preventDefault();
      const target = tabButtons[next];
      target.focus();
      const tab = target.dataset.tab as ImageTab | undefined;
      if (tab) setTab(tab);
    });
    content.append(tabs);
  }

  /* -------------------------------------------------------------- upload */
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
    el('span', { class: 'ad-drop-zone-hint', text: 'PNG, JPEG, WebP, GIF or AVIF · stored next to the page in images/, up to 8 MB.' }),
    fileInput
  );
  const uploadPanel = el('div', {
    class: 'ad-dialog-panel',
    id: tabPrefix + '-panel-upload',
    role: 'tabpanel',
    'aria-labelledby': tabPrefix + '-tab-upload',
    'data-testid': 'image-panel-upload',
  });
  uploadPanel.append(dropZone);

  /* ------------------------------------------------------------- library */
  const librarySearch = textInput({ placeholder: 'Search repository images…', testid: 'image-library-search', label: 'Search images' });
  const libraryStatus = el('p', {
    class: 'ad-dialog-hint',
    'data-testid': 'image-library-status',
    role: 'status',
    'aria-live': 'polite',
    text: 'Switch to Repository to load images from this project.',
  });
  const libraryGrid = el('div', { class: 'ad-image-library', 'data-testid': 'image-library-grid' });
  const libraryPanel = el('div', {
    class: 'ad-dialog-panel',
    id: tabPrefix + '-panel-library',
    role: 'tabpanel',
    'aria-labelledby': tabPrefix + '-tab-library',
    'data-testid': 'image-panel-library',
    hidden: true,
  });
  libraryPanel.append(field('Search', librarySearch), libraryStatus, libraryGrid);

  /* ----------------------------------------------------------------- url */
  const urlInput = textInput({
    value: typeof initial.src === 'string' && /^https?:\/\//i.test(initial.src) ? initial.src : '',
    placeholder: 'https://example.com/diagram.png or /images/diagram.png',
    testid: 'image-url',
    label: 'Image URL',
  });
  const urlPanel = el('div', {
    class: 'ad-dialog-panel',
    id: tabPrefix + '-panel-url',
    role: 'tabpanel',
    'aria-labelledby': tabPrefix + '-tab-url',
    'data-testid': 'image-panel-url',
    hidden: true,
  });
  urlPanel.append(field('Image URL', urlInput, 'Remote images are allowed but repository images are safer: the console warns about remote sources on save.'));

  /* -------------------------------------------------------- edit source */
  const srcInput = textInput({
    value: typeof initial.src === 'string' ? initial.src : '',
    placeholder: './images/shot.png or https://example.com/shot.png',
    testid: 'image-src',
    label: 'Image destination',
  });
  const editSourceField = field('Destination', srcInput, 'Repository-relative path or https URL. Changing it does not move the file.');

  /* -------------------------------------------------------------- preview */
  const preview = el('img', { class: 'ad-image-preview', alt: '' });
  preview.hidden = true;
  const fileInfo = el('span', { class: 'ad-image-info', 'data-testid': 'image-preview-info' });
  const previewWrap = el('div', { class: 'ad-image-preview-wrap' });
  previewWrap.append(preview, fileInfo);
  previewWrap.hidden = true;
  let previewBaseInfo = '';
  preview.addEventListener('load', () => {
    if (!previewBaseInfo) return;
    const dims = preview.naturalWidth && preview.naturalHeight ? ' · ' + preview.naturalWidth + ' × ' + preview.naturalHeight + ' px' : '';
    fileInfo.textContent = previewBaseInfo + dims;
  });

  content.append(uploadPanel, libraryPanel, urlPanel, editSourceField, previewWrap);

  /* --------------------------------------------------------------- fields */
  const altInput = textInput({
    value: typeof initial.alt === 'string' ? initial.alt : '',
    placeholder: 'Describe the image for screen readers',
    testid: 'image-alt',
    label: 'Alt text',
  });
  if (mode === 'insert') altInput.setAttribute('aria-required', 'true');
  const titleInput = textInput({
    value: typeof initial.title === 'string' ? initial.title : '',
    placeholder: 'Optional tooltip (title attribute)',
    testid: 'image-title',
    label: 'Image title',
  });
  const captionInput = textInput({
    value: typeof initial.caption === 'string' ? initial.caption : '',
    placeholder: 'Optional caption shown below the image',
    testid: 'image-caption',
    label: 'Caption',
  });

  const naturalInput = el('input', { type: 'checkbox', 'data-testid': 'image-width-natural', 'aria-label': 'Use natural width' });
  naturalInput.checked = initial.width === undefined || initial.width === null;
  const naturalField = el('label', { class: 'ad-checkbox' });
  naturalField.append(naturalInput, el('span', { text: 'Natural width' }));
  const widthSlider = el('input', {
    type: 'range',
    min: '25',
    max: '100',
    step: '5',
    value: initial.width === undefined || initial.width === null ? '100' : String(initial.width),
    class: 'ad-range',
    'data-testid': 'image-width-range',
    'aria-label': 'Display width percentage',
  });
  widthSlider.disabled = naturalInput.checked;
  const widthValue = el('span', { class: 'ad-range-value', text: naturalInput.checked ? 'natural' : widthSlider.value + '%' });
  const widthRow = el('div', { class: 'ad-width-row' });
  widthRow.append(widthSlider, widthValue, naturalField);
  const alignSelect = selectInput(
    [
      ['', 'Default (block)'],
      ['left', 'Left'],
      ['center', 'Center'],
      ['right', 'Right'],
    ],
    { testid: 'image-align', label: 'Image alignment', value: normaliseAlign(initial.align) ?? '' }
  );

  content.append(
    field('Alt text', altInput, 'Required for new images. Describe what the image shows for screen readers.'),
    field('Title', titleInput, 'Tooltip shown on hover; stored in the Markdown title or image metadata marker.'),
    field('Caption', captionInput, 'Rendered below the image as a figure caption by the build-time image plugin.'),
    field('Width', widthRow, 'Percent of the content column, or natural image width. Height follows the image aspect ratio.'),
    field('Alignment', alignSelect, 'Persisted in the image metadata marker and applied by the production build.')
  );

  const inline = el('p', { class: 'ad-dialog-hint', role: 'alert' });
  inline.hidden = true;
  content.append(inline);
  const setInlineError = (message: string): void => {
    inline.textContent = message;
    inline.hidden = false;
  };

  let file: File | null = null;
  let previewUrl: string | null = null;

  /* ------------------------------------------------------------- library data */
  let assets: EditorAsset[] = [];
  let assetsLoaded = false;
  let assetsLoading = false;
  let selectedAsset: EditorAsset | null = null;
  const renderLibrary = (): void => {
    libraryGrid.replaceChildren();
    libraryStatus.classList.remove('is-error');
    if (!options.listAssets) {
      libraryStatus.textContent = 'The repository asset library is unavailable in this context. Use Upload or From URL.';
      return;
    }
    if (assetsLoading) {
      libraryStatus.replaceChildren(el('span', { class: 'ad-sr-only', text: 'Loading images from GitHub…' }));
      libraryGrid.append(...skeletonLibraryItems(4));
      return;
    }
    const query = librarySearch.value.trim().toLowerCase();
    const visible = query ? assets.filter((asset) => (asset.name + ' ' + asset.path).toLowerCase().includes(query)) : assets;
    if (!assets.length) {
      libraryStatus.textContent = 'No repository images were found in this project yet. Upload one to add it.';
      return;
    }
    if (!visible.length) {
      libraryStatus.textContent = 'No image matches that search.';
      return;
    }
    libraryStatus.textContent = visible.length + ' of ' + assets.length + ' repository image' + (assets.length === 1 ? '' : 's') + '.';
    for (const asset of visible) {
      const button = el('button', {
        type: 'button',
        class: 'ad-image-library-item' + (selectedAsset?.path === asset.path ? ' is-selected' : ''),
        'aria-pressed': selectedAsset?.path === asset.path ? 'true' : 'false',
        'data-testid': 'image-library-item',
        'data-path': asset.path,
        title: asset.path,
      });
      const thumb = el('img', { src: asset.url, alt: '', loading: 'lazy' });
      const name = el('span', { class: 'ad-image-library-name', text: asset.name });
      const meta = el('span', {
        class: 'ad-image-library-meta',
        text: (typeof asset.size === 'number' ? formatBytes(asset.size) + ' · ' : '') + asset.src,
      });
      button.append(thumb, el('span', { class: 'ad-image-library-info' }, name, meta));
      button.addEventListener('click', () => {
        selectedAsset = asset;
        previewBaseInfo = asset.name + (typeof asset.size === 'number' ? ' · ' + formatBytes(asset.size) : '');
        preview.src = asset.url;
        preview.alt = altInput.value.trim();
        preview.hidden = false;
        previewWrap.hidden = false;
        if (!altInput.value.trim()) altInput.value = prettifyFileName(asset.name);
        for (const item of Array.from(libraryGrid.querySelectorAll<HTMLElement>('.ad-image-library-item'))) {
          const selected = item.dataset.path === asset.path;
          item.classList.toggle('is-selected', selected);
          item.setAttribute('aria-pressed', selected ? 'true' : 'false');
        }
      });
      libraryGrid.append(button);
    }
  };
  const loadLibrary = async (): Promise<void> => {
    if (assetsLoaded || assetsLoading) return;
    if (!options.listAssets) {
      renderLibrary();
      return;
    }
    assetsLoading = true;
    renderLibrary();
    try {
      const listed = await options.listAssets();
      assets = Array.isArray(listed) ? listed : [];
      assetsLoaded = true;
      assetsLoading = false;
      renderLibrary();
    } catch (err) {
      // A failed listing is an error, not "no images".
      assetsLoading = false;
      libraryStatus.textContent = 'Could not load repository images: ' + (err instanceof Error && err.message ? err.message : String(err));
      libraryStatus.classList.add('is-error');
      libraryGrid.replaceChildren();
    }
  };
  librarySearch.addEventListener('input', () => renderLibrary());
  if (options.listAssets) {
    libraryStatus.replaceChildren(el('span', { class: 'ad-sr-only', text: 'Loading repository images…' }));
  }

  /* --------------------------------------------------------------- tab logic */
  function setTab(tab: ImageTab): void {
    activeTab = tab;
    for (const button of Array.from(tabs.querySelectorAll<HTMLButtonElement>('[data-tab]'))) {
      const active = button.dataset.tab === tab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      button.tabIndex = active ? 0 : -1;
    }
    uploadPanel.hidden = tab !== 'upload';
    libraryPanel.hidden = tab !== 'library';
    urlPanel.hidden = tab !== 'url';
    if (tab === 'library') void loadLibrary();
  }

  if (mode === 'edit') {
    // Editing an existing image: hide the insert-only tabs, show the path field.
    tabs.hidden = true;
    uploadPanel.hidden = true;
    libraryPanel.hidden = true;
    urlPanel.hidden = true;
    editSourceField.hidden = false;
    if (typeof initial.src === 'string' && initial.src) {
      previewBaseInfo = initial.src;
      fileInfo.textContent = initial.src;
      preview.hidden = true;
      previewWrap.hidden = true;
    }
  } else {
    editSourceField.hidden = true;
  }

  /* ---------------------------------------------------------------- file pick */
  const chooseFile = (next: File | null): void => {
    if (!next) return;
    if (!IMAGE_TYPES.includes(next.type)) {
      setInlineError('Unsupported image type. Use ' + IMAGE_TYPES.join(', ') + '.');
      return;
    }
    if (next.size > MAX_IMAGE_BYTES) {
      setInlineError('That image is ' + formatBytes(next.size) + '; the limit is ' + formatBytes(MAX_IMAGE_BYTES) + '.');
      return;
    }
    inline.hidden = true;
    file = next;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(next);
    previewBaseInfo = next.name + ' · ' + formatBytes(next.size);
    fileInfo.textContent = previewBaseInfo;
    preview.src = previewUrl;
    preview.alt = altInput.value.trim();
    preview.hidden = false;
    previewWrap.hidden = false;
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
    if (dropped) chooseFile(dropped);
  });

  urlInput.addEventListener('input', () => {
    const value = urlInput.value.trim();
    if (!value) return;
    if (!safeImageSrc(value)) {
      setInlineError('Enter a safe image URL (http/https, a relative path, or a root-relative path). Protocol-relative and script/data URLs are blocked.');
      return;
    }
    inline.hidden = true;
    if (!/^https?:\/\//i.test(value)) {
      preview.hidden = true;
      previewWrap.hidden = true;
      return;
    }
    previewBaseInfo = value;
    fileInfo.textContent = value;
    preview.src = value;
    preview.alt = altInput.value.trim();
    preview.hidden = false;
    previewWrap.hidden = false;
    if (!altInput.value.trim()) altInput.value = prettifyFileName(value.slice(value.lastIndexOf('/') + 1) || 'image');
  });

  naturalInput.addEventListener('change', () => {
    widthSlider.disabled = naturalInput.checked;
    widthValue.textContent = naturalInput.checked ? 'natural' : widthSlider.value + '%';
  });
  widthSlider.addEventListener('input', () => {
    widthValue.textContent = widthSlider.value + '%';
  });

  openDialog({
    title: mode === 'edit' ? 'Image properties' : 'Insert image',
    applyLabel: mode === 'edit' ? 'Apply changes' : 'Insert image',
    content,
    onApply: async () => {
      if (mode === 'insert') assertNotInTableCell(editor, 'Images');
      const alt = altInput.value.trim();
      if (mode === 'insert' && !alt) throw new Error('Alt text is required: describe the image for screen readers.');
      const title = titleInput.value.trim() || null;
      const caption = captionInput.value.trim() || null;
      const width = naturalInput.checked ? null : Number(widthSlider.value);
      const align = normaliseAlign(alignSelect.value);
      let image: DocumentImage;
      if (mode === 'edit') {
        const src = srcInput.value.trim();
        if (!safeImageSrc(src)) throw new Error('Enter a safe image destination (http/https, a relative path, or a root-relative path).');
        image = { src, alt, title, caption, width, align };
      } else if (activeTab === 'upload') {
        if (!file) throw new Error('Choose an image file first.');
        const details: ImageUploadDetails = { alt, title, caption, width, align };
        const result = await upload(file, details);
        if (!result) throw new Error('The image could not be uploaded. Try again.');
        image = { ...result, alt, title, caption, width, align };
      } else if (activeTab === 'library') {
        if (!selectedAsset) throw new Error('Choose an image from the repository list, or switch to Upload to add a new one.');
        image = { src: selectedAsset.src, alt, title, caption, width, align };
      } else {
        const src = urlInput.value.trim();
        if (!src) throw new Error('Enter an image URL first.');
        if (!safeImageSrc(src)) throw new Error('Enter a safe image URL (http/https, a relative path, or a root-relative path). Protocol-relative and script/data URLs are blocked.');
        image = { src, alt, title, caption, width, align };
      }
      if (options.onApplyImage) options.onApplyImage(image);
      else insertImageNode(editor, image);
      return true;
    },
    onClose: () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
  });
}

export interface ReplaceImageDialogOptions {
  src: string;
  replaceImage?: (src: string, file: File) => Promise<{ src: string } | null>;
}

/** Replace a pending or committed image file in place (Phase 3 replace workflow). */
export function openReplaceImageDialog(editor: Editor, position: number, options: ReplaceImageDialogOptions): void {
  const content = el('div', { class: 'ad-dialog-stack' });
  const fileInput = el('input', {
    type: 'file',
    accept: IMAGE_TYPES.join(','),
    class: 'ad-image-file',
    'data-testid': 'image-replace-file',
    'aria-label': 'Choose replacement image',
  });
  const info = el('p', { class: 'ad-dialog-hint' });
  content.append(
    el('p', {
      class: 'ad-dialog-hint',
      text: 'Replace the file at the same repository path so existing page references keep working. The format must match the current extension; the existing Phase 3 replace-in-place workflow commits committed files in one guarded commit.',
    }),
    el('p', { class: 'ad-image-info', text: options.src }),
    field('Replacement file', fileInput),
    info
  );
  openDialog({
    title: 'Replace image',
    applyLabel: 'Replace image',
    content,
    onApply: async () => {
      const file = fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
      if (!file) throw new Error('Choose an image file first.');
      if (!IMAGE_TYPES.includes(file.type)) throw new Error('Unsupported image type. Use ' + IMAGE_TYPES.join(', ') + '.');
      if (file.size > MAX_IMAGE_BYTES) throw new Error('That image is ' + formatBytes(file.size) + '; the limit is ' + formatBytes(MAX_IMAGE_BYTES) + '.');
      if (!options.replaceImage) throw new Error('Image replacement is unavailable in this context.');
      const node = editor.state.doc.nodeAt(position);
      if (!node || node.type.name !== NODE.image) {
        throw new Error('The selected image is no longer at that position. Close this dialog and select it again.');
      }
      const result = await options.replaceImage(options.src, file);
      if (!result) throw new Error('The image could not be replaced.');
      if (result.src && result.src !== node.attrs.src) {
        editor.view.dispatch(editor.state.tr.setNodeMarkup(position, undefined, { ...node.attrs, src: result.src }));
      }
      window.dispatchEvent(new CustomEvent('vw:images-changed'));
      return true;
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
  content.append(
    grid,
    field('First row', headerWrap),
    el('p', {
      class: 'ad-dialog-hint',
      text: 'GitHub-flavored Markdown tables support a header row (plus per-column alignment) only. Merged cells, header columns and column widths cannot be stored in Markdown, so those controls are not offered as lossy output.',
    })
  );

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
  const active = editor.isActive('codeBlock');
  const attrs = active ? (editor.getAttributes('codeBlock') as { language?: string | null; meta?: string | null }) : {};
  const current = typeof attrs.language === 'string' ? attrs.language : '';
  const existingMeta = typeof attrs.meta === 'string' ? attrs.meta : '';
  const parsed = parseCodeMeta(existingMeta);
  const language = selectInput(
    CODE_LANGUAGES.map((entry): [string, string] => [entry.value, entry.label]),
    { testid: 'codeblock-language', label: 'Code language', value: CODE_LANGUAGES.some((entry) => entry.value === current) ? current : '' }
  );
  const titleInput = textInput({
    value: parsed.title ?? '',
    placeholder: 'optional file name, e.g. src/main.ts',
    testid: 'codeblock-title',
    label: 'Code block title',
  });
  const highlightInput = textInput({
    value: parsed.highlightSpec,
    placeholder: 'e.g. 1,3-5',
    testid: 'codeblock-highlight',
    label: 'Highlighted lines',
  });
  content.append(
    field('Language', language, 'Fence info stored in the Markdown and highlighted in the editor and build.'),
    field('Title or filename', titleInput, 'Serialized as title="…" and rendered in the Expressive Code frame header.'),
    field('Highlight lines', highlightInput, 'Optional line numbers or ranges such as 1,3-5. Stored as an Expressive Code {…} marker.'),
    el('p', { class: 'ad-dialog-hint', text: 'Other Expressive Code options already present in the fence meta (wrap, frame, custom markers) are preserved.' })
  );

  openDialog({
    title: active ? 'Code block settings' : 'Insert code block',
    content,
    applyLabel: active ? 'Apply' : 'Insert code block',
    onApply: () => {
      assertNotInTableCell(editor, 'Code blocks');
      const rawHighlights = highlightInput.value.trim();
      if (rawHighlights && !/^\d+(?:\s*-\s*\d+)?(?:\s*,\s*\d+(?:\s*-\s*\d+)?)*$/.test(rawHighlights)) {
        throw new Error('Highlight lines must be numbers or ranges such as 1,3-5.');
      }
      const meta = updateCodeMeta(existingMeta, {
        title: titleInput.value.trim() || null,
        highlights: rawHighlights || null,
      });
      const value = language.value || '';
      if (active) {
        editor.chain().focus().updateAttributes('codeBlock', { language: value || null, meta }).run();
        return true;
      }
      if (!editor.chain().focus().setCodeBlock({ language: value }).updateAttributes('codeBlock', { meta }).run()) {
        editor.chain().focus().insertContent({ type: NODE.codeBlock, attrs: { language: value || null, meta } }).run();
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
  content.append(field('Type', kind), field('Title', title, 'Shown in the callout header. Uses Starlight :::note/tip/caution/danger directive syntax.'));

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
