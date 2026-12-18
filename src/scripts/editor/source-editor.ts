/*
 * Markdown / MDX source editor component.
 *
 * A transparent textarea over a syntax-highlighted overlay, with a line-number
 * gutter, smart Enter/Tab indentation, bracket auto-pairing and matching, and
 * find/replace. No heavyweight editor dependency: the editing logic lives in
 * src/lib/editor/source-logic.ts (unit-tested), the highlighting reuses the
 * lowlight/highlight.js grammars already bundled for code blocks.
 *
 * The component owns only its own DOM and text; the console shell owns the
 * page buffer, validation and draft persistence through onChange.
 */
import { el } from './dom.ts';
import { lowlight } from './highlight.ts';
import {
  bracketMatchAt,
  checkBracketBalance,
  computeAutoPairEdit,
  computeEnterEdit,
  computeTabEdit,
  findMatches,
  lineColumnAt,
  replaceAllMatches,
  replaceMatch,
  type TextEdit,
  type TextMatch,
} from '../../lib/editor/source-logic.ts';

export interface SourceCursorInfo {
  line: number;
  column: number;
  selectionLength: number;
  bracket: string;
}

export interface SourceEditorOptions {
  value: string;
  onChange: (value: string) => void;
  onCursor?: (info: SourceCursorInfo) => void;
}

export interface SourceEditorController {
  element: HTMLElement;
  textarea: HTMLTextAreaElement;
  getValue(): string;
  setValue(value: string, options?: { selectionStart?: number; selectionEnd?: number }): void;
  focus(): void;
  focusFind(): void;
  gotoLine(line: number, column?: number): void;
  setDiagnostic(message: string | null): void;
  getDiagnostic(): string | null;
  refreshHighlight(): void;
  destroy(): void;
}

const PAIR_CHARS = new Set(['(', ')', '[', ']', '{', '}', '"', "'", '`']);

let sourceEditorInstance = 0;

function isImeKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function hastToHtml(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const item = node as { type?: string; value?: unknown; tagName?: string; properties?: Record<string, unknown>; children?: unknown[] };
  if (item.type === 'text') return escapeHtml(String(item.value ?? ''));
  const tag = item.tagName && /^[a-z][a-z0-9-]*$/i.test(item.tagName) ? item.tagName : 'span';
  const className = item.properties && Array.isArray(item.properties.className) ? item.properties.className.join(' ') : '';
  const classAttr = className ? ' class="' + escapeHtml(className) + '"' : '';
  const inner = (item.children ?? []).map(hastToHtml).join('');
  return '<' + tag + classAttr + '>' + inner + '</' + tag + '>';
}

/** Highlight Markdown/MDX source to safe HTML. Never throws. */
export function highlightSource(value: string): string {
  try {
    const tree = lowlight.highlight('markdown', value);
    return hastToHtml(tree) + '\n';
  } catch {
    return escapeHtml(value) + '\n';
  }
}

export function createSourceEditor(mount: HTMLElement, options: SourceEditorOptions): SourceEditorController {
  let value = options.value.replace(/\r\n/g, '\n');
  let diagnostic: string | null = null;
  let destroyed = false;
  let highlightFrame: number | null = null;
  let balanceTimer: number | null = null;
  let matches: TextMatch[] = [];
  let currentMatch = -1;
  let lastBalance = '';
  let onCursor: SourceCursorInfo = { line: 1, column: 1, selectionLength: 0, bracket: '' };
  const idPrefix = 'ad-source-' + String(++sourceEditorInstance);
  const diagnosticId = idPrefix + '-diagnostic';
  const helpId = idPrefix + '-help';

  mount.replaceChildren();
  const root = el('div', { class: 'ad-source-editor', 'data-testid': 'source-editor' });

  /* ------------------------------------------------------------- find bar */
  const findBar = el('div', {
    class: 'ad-source-find',
    'data-testid': 'source-find-bar',
    role: 'search',
    'aria-label': 'Find and replace in source',
  });
  findBar.hidden = true;
  const findInput = el('input', {
    type: 'text',
    class: 'ad-input ad-source-find-input',
    placeholder: 'Find',
    spellcheck: 'false',
    'aria-label': 'Find in source',
    'data-testid': 'source-find',
  });
  const replaceInput = el('input', {
    type: 'text',
    class: 'ad-input ad-source-find-input',
    placeholder: 'Replace with',
    spellcheck: 'false',
    'aria-label': 'Replace with',
    'data-testid': 'source-replace',
  });
  const findCount = el('span', {
    class: 'ad-source-find-count',
    'data-testid': 'source-find-count',
    role: 'status',
    'aria-live': 'polite',
    text: '0 matches',
  });
  const caseLabel = el('label', { class: 'ad-checkbox ad-source-find-case' });
  const caseInput = el('input', { type: 'checkbox', 'aria-label': 'Match case', 'data-testid': 'source-find-case' });
  caseLabel.append(caseInput, el('span', { text: 'Aa' }));
  const findPrev = el('button', { type: 'button', class: 'ad-btn ghost small', text: 'Prev', title: 'Previous match (Shift+Enter)', 'data-testid': 'source-find-prev' });
  const findNext = el('button', { type: 'button', class: 'ad-btn ghost small', text: 'Next', title: 'Next match (Enter)', 'data-testid': 'source-find-next' });
  const replaceOne = el('button', { type: 'button', class: 'ad-btn small', text: 'Replace', title: 'Replace current match', 'data-testid': 'source-replace-one' });
  const replaceAll = el('button', { type: 'button', class: 'ad-btn small', text: 'Replace all', 'data-testid': 'source-replace-all' });
  const findClose = el('button', { type: 'button', class: 'ad-x', text: '×', 'aria-label': 'Close find bar', 'data-testid': 'source-find-close' });
  findBar.append(findInput, replaceInput, findCount, caseLabel, findPrev, findNext, replaceOne, replaceAll, findClose);

  /* --------------------------------------------------------------- surface */
  const gutter = el('div', { class: 'ad-source-gutter', 'aria-hidden': 'true' });
  const gutterInner = el('div', { class: 'ad-source-gutter-inner', text: '1' });
  gutter.append(gutterInner);
  const highlightPre = el('pre', { class: 'ad-source-highlight', 'aria-hidden': 'true' });
  const highlightCode = el('code');
  highlightPre.append(highlightCode);
  const textarea = el('textarea', {
    class: 'ad-source-textarea',
    spellcheck: 'false',
    wrap: 'off',
    autocapitalize: 'off',
    autocomplete: 'off',
    'aria-label': 'Markdown and MDX source editor',
    'aria-describedby': helpId + ' ' + diagnosticId,
    'data-testid': 'source-editor-textarea',
  });
  textarea.value = value;
  const surface = el('div', { class: 'ad-source-surface' }, highlightPre, textarea);
  const body = el('div', { class: 'ad-source-body' }, gutter, surface);

  const diagnosticNode = el('div', {
    class: 'ad-source-diagnostic',
    id: diagnosticId,
    'data-testid': 'source-diagnostic',
    role: 'status',
    'aria-live': 'polite',
    hidden: true,
  });
  const sourceHelp = el('span', {
    class: 'ad-visually-hidden',
    id: helpId,
    text: 'Markdown and MDX source editor. Press Control+F to find and replace, Tab or Shift+Tab to indent, and Escape in the find bar to return to the editor.',
  });
  const foot = el('div', { class: 'ad-source-foot' },
    el('span', { class: 'ad-source-position', 'data-testid': 'source-position', text: 'Ln 1, Col 1' }),
    el('span', { class: 'ad-source-bracket', 'data-testid': 'source-bracket' }),
    el('span', { class: 'ad-source-balance', 'data-testid': 'source-balance' }),
    el('span', { class: 'ad-spacer' }),
    el('span', { class: 'ad-source-eol', text: 'Line endings preserved on apply · Ctrl+F find · Tab / Shift+Tab indent' })
  );
  root.append(findBar, diagnosticNode, body, foot, sourceHelp);
  mount.append(root);

  /* --------------------------------------------------------------- helpers */
  const emitChange = (): void => {
    if (!destroyed) options.onChange(value);
  };

  const syncScroll = (): void => {
    highlightCode.style.transform = 'translate(' + -textarea.scrollLeft + 'px,' + -textarea.scrollTop + 'px)';
    gutterInner.style.transform = 'translateY(' + -textarea.scrollTop + 'px)';
  };

  const updateGutter = (): void => {
    const count = value.split('\n').length;
    const current = gutterInner.childElementCount;
    if (current !== count) {
      const first = el('div', { class: 'ad-source-gutter-line', text: '1' });
      gutterInner.replaceChildren(first);
      for (let line = 2; line <= count; line += 1) {
        gutterInner.append(el('div', { class: 'ad-source-gutter-line', text: String(line) }));
      }
    }
  };

  const paintHighlight = (): void => {
    highlightCode.innerHTML = highlightSource(value);
    if (diagnostic) diagnosticNode.dataset.invalid = 'true';
  };

  const scheduleHighlight = (): void => {
    if (highlightFrame !== null) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn: FrameRequestCallback) => window.setTimeout(() => fn(0), 16);
    highlightFrame = raf(() => {
      highlightFrame = null;
      if (destroyed) return;
      paintHighlight();
      syncScroll();
    });
  };

  const updateBalance = (): void => {
    if (balanceTimer !== null) window.clearTimeout(balanceTimer);
    balanceTimer = window.setTimeout(() => {
      balanceTimer = null;
      if (destroyed) return;
      const balance = checkBracketBalance(value);
      lastBalance = balance.balanced ? '' : balance.message;
      const node = foot.querySelector<HTMLElement>('[data-testid="source-balance"]');
      if (node) {
        node.textContent = lastBalance ? 'Brackets: ' + lastBalance : '';
        node.classList.toggle('is-warning', Boolean(lastBalance));
      }
    }, 180);
  };

  const emitCursor = (): void => {
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? start;
    const pos = lineColumnAt(value, start);
    const match = bracketMatchAt(value, start);
    const bracket = match
      ? 'Bracket match: Ln ' + lineColumnAt(value, match.open).line + ', Col ' + lineColumnAt(value, match.open).column + ' ↔ Ln ' + lineColumnAt(value, match.close).line + ', Col ' + lineColumnAt(value, match.close).column
      : '';
    onCursor = { line: pos.line, column: pos.column, selectionLength: Math.abs(end - start), bracket };
    const positionNode = foot.querySelector<HTMLElement>('[data-testid="source-position"]');
    if (positionNode) {
      positionNode.textContent = 'Ln ' + pos.line + ', Col ' + pos.column + (end !== start ? ' · ' + (end - start) + ' selected' : '');
    }
    const bracketNode = foot.querySelector<HTMLElement>('[data-testid="source-bracket"]');
    if (bracketNode) {
      bracketNode.textContent = bracket;
      bracketNode.classList.toggle('is-match', Boolean(bracket));
    }
    options.onCursor?.(onCursor);
  };

  const applyEdit = (edit: TextEdit, source: 'input' | 'program' = 'program'): void => {
    const next = value.slice(0, edit.from) + edit.insert + value.slice(edit.to);
    value = next;
    if (source === 'input') {
      // Keep the textarea value in sync through the native editing path so undo works.
      textarea.value = next;
    } else {
      textarea.value = next;
    }
    textarea.setSelectionRange(edit.selectionStart, edit.selectionEnd);
    updateGutter();
    scheduleHighlight();
    updateBalance();
    emitCursor();
    emitChange();
  };

  /* ----------------------------------------------------------------- find */
  const setMatchSelection = (): void => {
    if (!matches.length || currentMatch < 0) {
      findCount.textContent = '0 matches';
      return;
    }
    const match = matches[currentMatch];
    textarea.focus();
    textarea.setSelectionRange(match.start, match.end);
    scrollSelectionIntoView();
    findCount.textContent = currentMatch + 1 + ' of ' + matches.length;
    emitCursor();
  };

  const scrollSelectionIntoView = (): void => {
    const pos = textarea.selectionStart ?? 0;
    const { line } = lineColumnAt(value, pos);
    const style = getComputedStyle(textarea);
    const lineHeight = Number.parseFloat(style.lineHeight) || 22;
    const visible = textarea.clientHeight / lineHeight;
    const targetTop = Math.max(0, (line - Math.max(2, visible / 2)) * lineHeight);
    textarea.scrollTop = targetTop;
    syncScroll();
  };

  const refreshMatches = (keepSelection = false): void => {
    const query = findInput.value;
    const caseSensitive = caseInput.checked;
    matches = findMatches(value, query, caseSensitive);
    if (!query) {
      currentMatch = -1;
      findCount.textContent = '0 matches';
      return;
    }
    if (!matches.length) {
      currentMatch = -1;
      findCount.textContent = 'No matches';
      return;
    }
    if (!keepSelection) {
      const anchor = textarea.selectionStart ?? 0;
      const next = matches.findIndex((match) => match.start >= anchor);
      currentMatch = next >= 0 ? next : 0;
      setMatchSelection();
    } else {
      if (currentMatch >= matches.length) currentMatch = 0;
      if (currentMatch < 0) currentMatch = 0;
      findCount.textContent = currentMatch + 1 + ' of ' + matches.length;
    }
  };

  const stepMatch = (delta: number): void => {
    if (!matches.length) return;
    currentMatch = (currentMatch + delta + matches.length) % matches.length;
    setMatchSelection();
  };

  const openFind = (seed = ''): void => {
    findBar.hidden = false;
    if (seed && !findInput.value) findInput.value = seed;
    findInput.focus();
    findInput.select();
    if (findInput.value) refreshMatches();
  };

  const closeFind = (): void => {
    findBar.hidden = true;
    textarea.focus();
  };

  const doReplaceOne = (): void => {
    if (currentMatch < 0 || currentMatch >= matches.length) {
      refreshMatches();
      if (currentMatch < 0) return;
    }
    const match = matches[currentMatch];
    const replacement = replaceInput.value;
    const next = replaceMatch(value, match, replacement);
    value = next;
    textarea.value = next;
    const caret = match.start + replacement.length;
    textarea.setSelectionRange(caret, caret);
    updateGutter();
    scheduleHighlight();
    updateBalance();
    emitCursor();
    emitChange();
    const query = findInput.value;
    matches = findMatches(value, query, caseInput.checked);
    const nextIndex = matches.findIndex((entry) => entry.start >= caret);
    currentMatch = nextIndex >= 0 ? nextIndex : 0;
    if (matches.length && nextIndex >= 0) {
      setMatchSelection();
    } else {
      currentMatch = -1;
      findCount.textContent = 'No matches';
    }
  };

  const doReplaceAll = (): void => {
    const query = findInput.value;
    if (!query) return;
    const result = replaceAllMatches(value, query, replaceInput.value, caseInput.checked);
    if (!result.count) {
      findCount.textContent = 'No matches';
      return;
    }
    value = result.text;
    textarea.value = value;
    textarea.setSelectionRange(0, 0);
    updateGutter();
    scheduleHighlight();
    updateBalance();
    emitCursor();
    emitChange();
    matches = [];
    currentMatch = -1;
    findCount.textContent = result.count === 1 ? 'Replaced 1 match' : 'Replaced ' + result.count + ' matches';
  };

  /* --------------------------------------------------------------- events */
  const onInput = (): void => {
    value = textarea.value.replace(/\r\n/g, '\n');
    updateGutter();
    scheduleHighlight();
    updateBalance();
    emitCursor();
    if (!findBar.hidden && findInput.value) refreshMatches(true);
    emitChange();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (isImeKey(event)) return;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      openFind(textarea.value.slice(textarea.selectionStart ?? 0, textarea.selectionEnd ?? 0).trim().slice(0, 200));
      return;
    }
    if (mod || event.altKey) return;
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? start;
    if (event.key === 'Tab') {
      event.preventDefault();
      applyEdit(computeTabEdit(value, start, end, event.shiftKey), 'input');
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      applyEdit(computeEnterEdit(value, start, end), 'input');
      return;
    }
    if (event.key.length === 1 && PAIR_CHARS.has(event.key)) {
      const edit = computeAutoPairEdit(value, start, end, event.key);
      if (edit) {
        event.preventDefault();
        applyEdit(edit, 'input');
      }
    }
  };

  textarea.addEventListener('input', onInput);
  textarea.addEventListener('keydown', onKeyDown);
  textarea.addEventListener('scroll', syncScroll);
  textarea.addEventListener('keyup', emitCursor);
  textarea.addEventListener('click', emitCursor);
  textarea.addEventListener('select', emitCursor);
  textarea.addEventListener('focus', emitCursor);

  findInput.addEventListener('input', () => refreshMatches());
  findInput.addEventListener('keydown', (event) => {
    if (isImeKey(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) stepMatch(-1);
      else stepMatch(1);
    }
  });
  replaceInput.addEventListener('keydown', (event) => {
    if (isImeKey(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      doReplaceOne();
    }
  });
  findBar.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !isImeKey(event)) {
      event.preventDefault();
      closeFind();
    }
  });
  caseInput.addEventListener('change', () => refreshMatches());
  findPrev.addEventListener('click', () => stepMatch(-1));
  findNext.addEventListener('click', () => stepMatch(1));
  replaceOne.addEventListener('click', doReplaceOne);
  replaceAll.addEventListener('click', doReplaceAll);
  findClose.addEventListener('click', closeFind);

  updateGutter();
  paintHighlight();
  emitCursor();
  updateBalance();

  return {
    element: root,
    textarea,
    getValue(): string {
      return value;
    },
    setValue(next: string, selection?: { selectionStart?: number; selectionEnd?: number }): void {
      if (destroyed) return;
      value = next.replace(/\r\n/g, '\n');
      textarea.value = value;
      if (selection) {
        textarea.setSelectionRange(selection.selectionStart ?? 0, selection.selectionEnd ?? textarea.selectionStart ?? 0);
      }
      updateGutter();
      paintHighlight();
      syncScroll();
      updateBalance();
      emitCursor();
    },
    focus(): void {
      if (!destroyed) textarea.focus();
    },
    focusFind(): void {
      if (!destroyed) openFind();
    },
    gotoLine(line: number, column = 1): void {
      if (destroyed) return;
      const lines = value.split('\n');
      const clampedLine = Math.max(1, Math.min(lines.length, Math.floor(line) || 1));
      let offset = 0;
      for (let index = 0; index < clampedLine - 1; index += 1) offset += lines[index].length + 1;
      const columnOffset = Math.max(0, Math.min(lines[clampedLine - 1].length, (Math.floor(column) || 1) - 1));
      const pos = offset + columnOffset;
      textarea.focus();
      textarea.setSelectionRange(pos, pos);
      scrollSelectionIntoView();
      emitCursor();
    },
    setDiagnostic(message: string | null): void {
      diagnostic = message;
      diagnosticNode.hidden = !message;
      diagnosticNode.textContent = message ?? '';
      diagnosticNode.classList.toggle('is-error', Boolean(message));
      root.classList.toggle('has-diagnostic', Boolean(message));
      if (diagnostic) {
        diagnosticNode.dataset.invalid = 'true';
        textarea.setAttribute('aria-invalid', 'true');
      } else {
        delete diagnosticNode.dataset.invalid;
        textarea.removeAttribute('aria-invalid');
      }
    },
    getDiagnostic(): string | null {
      return diagnostic;
    },
    refreshHighlight(): void {
      paintHighlight();
      syncScroll();
    },
    destroy(): void {
      destroyed = true;
      if (highlightFrame !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(highlightFrame);
        highlightFrame = null;
      }
      if (balanceTimer !== null) window.clearTimeout(balanceTimer);
      root.remove();
    },
  };
}
