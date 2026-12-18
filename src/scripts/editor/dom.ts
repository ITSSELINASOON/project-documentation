/*
 * Small DOM helpers shared by the toolbar, dialogs and node views.
 *
 * Everything here creates elements directly and writes user-supplied text with
 * textContent, so a page value can never be interpreted as markup.
 */

export type ElementAttrs = Record<string, string | number | boolean | null | undefined>;

type ElChild = Node | string | number | null | undefined | false | ElChild[];

/** Create an element, set attributes and append children (rest args or an array). */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: ElementAttrs = {},
  ...children: ElChild[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const key of Object.keys(attrs)) {
    const value = attrs[key];
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = String(value);
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'checked') (node as unknown as { checked: boolean }).checked = Boolean(value);
    else if (key === 'value') (node as unknown as { value: string }).value = String(value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  const appendChild = (child: ElChild): void => {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) {
      for (const item of child) appendChild(item);
      return;
    }
    node.append(typeof child === 'number' ? String(child) : child);
  };
  for (const child of children) appendChild(child);
  return node;
}

/** Create a text input with a value set as a property (not an attribute). */
export function textInput(opts: {
  value?: string;
  placeholder?: string;
  testid?: string;
  label?: string;
  type?: string;
  min?: number;
  max?: number;
  step?: number;
}): HTMLInputElement {
  const input = el('input', {
    type: opts.type ?? 'text',
    class: 'ad-input',
    placeholder: opts.placeholder ?? null,
    'data-testid': opts.testid ?? null,
    'aria-label': opts.label ?? opts.placeholder ?? null,
    spellcheck: opts.type === 'text' || opts.type === undefined ? 'false' : null,
  });
  if (opts.value !== undefined) input.value = opts.value;
  if (opts.min !== undefined) input.min = String(opts.min);
  if (opts.max !== undefined) input.max = String(opts.max);
  if (opts.step !== undefined) input.step = String(opts.step);
  return input;
}

/** Native select with options given as [value, label] pairs. */
export function selectInput(
  options: Array<[string, string]>,
  opts: { value?: string; testid?: string; label?: string; class?: string } = {}
): HTMLSelectElement {
  const select = el('select', {
    class: opts.class ?? 'ad-select',
    'data-testid': opts.testid ?? null,
    'aria-label': opts.label ?? null,
  });
  for (const [value, label] of options) {
    const option = el('option', { value, text: label });
    select.append(option);
  }
  if (opts.value !== undefined) select.value = opts.value;
  return select;
}

/** Labelled form row. */
export function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const wrapper = el('label', { class: 'ad-field' });
  wrapper.append(el('span', { class: 'ad-field-label', text: label }), control);
  if (hint) wrapper.append(el('span', { class: 'ad-field-hint', text: hint }));
  return wrapper;
}

/** Toggle aria-pressed and the visual active state of a toolbar button. */
export function setPressed(button: HTMLButtonElement, pressed: boolean): void {
  button.classList.toggle('is-active', pressed);
  button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
}

/** Read a design token as a plain hex colour, falling back when unresolved. */
export function tokenColor(name: string, fallback: string): string {
  if (typeof getComputedStyle !== 'function') return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : fallback;
}
