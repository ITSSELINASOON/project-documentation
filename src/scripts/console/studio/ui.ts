/*
 * Small DOM/UI helpers shared by Studio modules. Everything creates elements
 * directly and writes untrusted text with textContent, so repository content
 * never reaches innerHTML.
 */
import { el } from '../../editor/dom.ts';

export { el };

export type Tone = 'neutral' | 'ok' | 'warn' | 'err' | 'info';

export interface ButtonOptions {
  testid?: string;
  title?: string;
  variant?: 'default' | 'primary' | 'ghost' | 'danger';
  size?: 'default' | 'small';
  disabled?: boolean;
  type?: 'button' | 'submit';
}

export function button(label: string, onClick: () => void, options: ButtonOptions = {}): HTMLButtonElement {
  const classes = ['ad-btn'];
  if (options.variant === 'primary') classes.push('primary');
  else if (options.variant === 'ghost') classes.push('ghost');
  else if (options.variant === 'danger') classes.push('danger');
  if (options.size === 'small' || options.size === undefined) classes.push('small');
  else if (options.size === 'default') classes.length = classes.length;
  if (!options.variant) classes.push('ghost');
  const node = el('button', {
    class: classes.join(' '),
    type: options.type ?? 'button',
    'data-testid': options.testid ?? null,
    title: options.title ?? null,
    disabled: options.disabled === true ? true : null,
    text: label,
  });
  if (options.disabled) node.disabled = true;
  node.addEventListener('click', (event) => {
    event.preventDefault();
    if (node.disabled) return;
    onClick();
  });
  return node;
}

export function pill(text: string, tone: Tone = 'neutral', testid?: string): HTMLElement {
  return el('span', {
    class: 'ad-pill ad-tone-' + tone,
    'data-testid': testid ?? null,
    text,
  });
}

export function panel(title: string, children: Array<Node | string | null | undefined | false>, options: { subtitle?: string; actions?: HTMLElement[]; testid?: string; class?: string } = {}): HTMLElement {
  const head = el(
    'header',
    { class: 'ad-studio-panel-head' },
    el(
      'div',
      { class: 'ad-studio-panel-titles' },
      el('h2', { class: 'ad-studio-panel-title', text: title }),
      options.subtitle ? el('p', { class: 'ad-studio-panel-sub', text: options.subtitle }) : null
    ),
    options.actions && options.actions.length ? el('div', { class: 'ad-studio-panel-actions' }, ...options.actions) : null
  );
  return el(
    'section',
    { class: 'ad-studio-panel' + (options.class ? ' ' + options.class : ''), 'data-testid': options.testid ?? null },
    head,
    el('div', { class: 'ad-studio-panel-body' }, ...children)
  );
}

export function moduleHeader(title: string, description: string, actions: HTMLElement[] = []): HTMLElement {
  return el(
    'header',
    { class: 'ad-studio-head' },
    el(
      'div',
      { class: 'ad-studio-head-text' },
      el('h1', { class: 'ad-studio-title', text: title }),
      el('p', { class: 'ad-studio-sub', text: description })
    ),
    actions.length ? el('div', { class: 'ad-studio-head-actions' }, ...actions) : null
  );
}

export function loadingState(text = 'Loading from GitHub…', testid = 'studio-loading'): HTMLElement {
  return el(
    'div',
    { class: 'ad-studio-state', 'data-testid': testid, role: 'status', 'aria-live': 'polite' },
    el('span', { class: 'ad-conflict-spinner', 'aria-hidden': 'true' }),
    el('span', { text })
  );
}

export function errorState(message: string, retry?: () => void, testid = 'studio-error'): HTMLElement {
  return el(
    'div',
    { class: 'ad-studio-state is-error', 'data-testid': testid, role: 'alert' },
    el('strong', { text: 'Could not complete this view' }),
    el('span', { text: message }),
    retry ? button('Retry', retry, { testid: testid + '-retry' }) : null
  );
}

export function emptyState(title: string, text: string, actions: HTMLElement[] = [], testid = 'studio-empty'): HTMLElement {
  return el(
    'div',
    { class: 'ad-studio-empty', 'data-testid': testid },
    el('p', { class: 'ad-studio-empty-title', text: title }),
    el('p', { class: 'ad-studio-empty-text', text }),
    actions.length ? el('div', { class: 'ad-row' }, ...actions) : null
  );
}

export function notice(message: string, tone: Tone = 'info', testid?: string): HTMLElement {
  return el('p', {
    class: 'ad-studio-notice ad-tone-bg-' + tone,
    'data-testid': testid ?? null,
    role: tone === 'err' ? 'alert' : 'status',
    text: message,
  });
}

export function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return el(
    'label',
    { class: 'ad-field ad-studio-field' },
    el('span', { text: label }),
    control,
    hint ? el('span', { class: 'ad-studio-field-hint', text: hint }) : null
  );
}

export function textInput(options: {
  value?: string;
  placeholder?: string;
  testid?: string;
  label?: string;
  type?: string;
  required?: boolean;
  spellcheck?: boolean;
}): HTMLInputElement {
  const input = el('input', {
    class: 'ad-input',
    type: options.type ?? 'text',
    placeholder: options.placeholder ?? null,
    'data-testid': options.testid ?? null,
    'aria-label': options.label ?? options.placeholder ?? null,
    spellcheck: options.spellcheck === false ? 'false' : null,
    autocomplete: 'off',
  });
  input.value = options.value ?? '';
  if (options.required) input.required = true;
  return input;
}

export function textArea(options: {
  value?: string;
  placeholder?: string;
  testid?: string;
  label?: string;
  rows?: number;
  monospace?: boolean;
  spellcheck?: boolean;
}): HTMLTextAreaElement {
  const input = el('textarea', {
    class: 'ad-textarea' + (options.monospace ? ' ad-studio-mono' : ''),
    rows: options.rows ?? 6,
    placeholder: options.placeholder ?? null,
    'data-testid': options.testid ?? null,
    'aria-label': options.label ?? options.placeholder ?? null,
    spellcheck: options.spellcheck === false ? 'false' : null,
  });
  input.value = options.value ?? '';
  return input;
}

export function selectInput(
  options: Array<[string, string]>,
  config: { value?: string; testid?: string; label?: string } = {}
): HTMLSelectElement {
  const select = el('select', {
    class: 'ad-select',
    'data-testid': config.testid ?? null,
    'aria-label': config.label ?? null,
  });
  for (const [value, label] of options) select.append(el('option', { value, text: label }));
  if (config.value !== undefined) select.value = config.value;
  return select;
}

export function checkbox(label: string, checked = false, testid?: string): { label: HTMLElement; input: HTMLInputElement } {
  const input = el('input', { type: 'checkbox', 'data-testid': testid ?? null });
  input.checked = checked;
  return { input, label: el('label', { class: 'ad-check' }, input, el('span', { text: label })) };
}

export function table(headers: string[], rows: HTMLElement[][], options: { testid?: string; empty?: string } = {}): HTMLElement {
  const wrap = el('div', { class: 'ad-studio-table-wrap' });
  if (!rows.length) {
    wrap.append(el('p', { class: 'ad-studio-empty-text', text: options.empty ?? 'Nothing to show yet.' }));
    return wrap;
  }
  const head = el('thead', {}, el('tr', {}, ...headers.map((label) => el('th', { scope: 'col', text: label }))));
  const body = el('tbody', {}, ...rows.map((cells) => el('tr', {}, ...cells.map((cell) => el('td', {}, cell)))));
  wrap.append(el('table', { class: 'ad-studio-table', 'data-testid': options.testid ?? null }, head, body));
  return wrap;
}

export function codeBlock(text: string, options: { class?: string; testid?: string } = {}): HTMLElement {
  return el('pre', { class: 'ad-studio-pre' + (options.class ? ' ' + options.class : ''), 'data-testid': options.testid ?? null, text });
}

export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : '—';
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatBytes(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return value + ' B';
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
  return (value / (1024 * 1024)).toFixed(1) + ' MB';
}

export function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = el('a', { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function downloadText(filename: string, text: string, mime = 'text/plain;charset=utf-8'): void {
  downloadBlob(filename, new Blob([text], { type: mime }));
}

export function slugify(value: string): string {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}
