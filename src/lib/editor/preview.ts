/*
 * Preview renderer for the documentation console.
 *
 * Converts the plain editor document model (src/lib/editor/types.ts) into a
 * complete, script-free HTML document that resembles a published Starlight
 * page. The result is injected into a sandboxed iframe via srcdoc, so this
 * module is pure: it never touches the DOM and never executes repository
 * content.
 *
 * Safety rules:
 * - every piece of text and every attribute value goes through escapeHtml;
 * - links and images are scheme-checked, unsafe sources degrade to a
 *   placeholder instead of being emitted;
 * - unknown blocks render a small placeholder and unknown inline nodes are
 *   ignored, so a stale document can never crash the preview.
 */

import { common, createLowlight } from 'lowlight';
import type { DocNode, EditorDocument, Mark, PreviewMeta } from './types';
import { compactUrl, safeImageSrc, safeLinkHref, schemeOf } from './url-policy.ts';
import { parseCodeMeta } from './code-meta.ts';
import { resolveInternalRoute } from './routes.ts';

export interface PreviewContext {
  meta: PreviewMeta;
  pagePath: string;
  livePath: string;
  siteBase: string;
  theme: 'dark' | 'light';
  resolveImage?: (src: string) => string;
}

interface RenderState {
  slugs: Map<string, number>;
}

interface Palette {
  canvas: string;
  surface: string;
  surface2: string;
  line: string;
  lineSoft: string;
  ink: string;
  ink2: string;
  ink3: string;
  accent: string;
  accentInk: string;
  accentWash: string;
  codeInk: string;
  note: string;
  tip: string;
  caution: string;
  danger: string;
  tokString: string;
  tokNumber: string;
  tokFunc: string;
  tokType: string;
}

const DARK: Palette = {
  canvas: '#1c1e24',
  surface: '#23262e',
  surface2: '#2a2e38',
  line: '#383d4a',
  lineSoft: '#2d313b',
  ink: '#e8eaf0',
  ink2: '#b6bccb',
  ink3: '#8a92a4',
  accent: '#a8c0e8',
  accentInk: '#181b22',
  accentWash: '#2b3648',
  codeInk: '#d7e2f5',
  note: '#8fb4e0',
  tip: '#a8c0e8',
  caution: '#d9b47c',
  danger: '#e08d86',
  tokString: '#a7c7d9',
  tokNumber: '#d9b47c',
  tokFunc: '#c9d7f0',
  tokType: '#b7b1df',
};

const LIGHT: Palette = {
  canvas: '#fbfaf4',
  surface: '#f5f4ea',
  surface2: '#edecdf',
  line: '#dcdbcb',
  lineSoft: '#e7e6d8',
  ink: '#131711',
  ink2: '#4c5548',
  ink3: '#6f7a68',
  accent: '#3f5f8a',
  accentInk: '#fbfaf4',
  accentWash: '#e6edf6',
  codeInk: '#2f4c73',
  note: '#2f5d8a',
  tip: '#3f5f8a',
  caution: '#8a6412',
  danger: '#b03a32',
  tokString: '#3f6180',
  tokNumber: '#8a6412',
  tokFunc: '#2f4c73',
  tokType: '#2f5d8a',
};

const PREVIEW_CSP = "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src data: https:";

const ADMONITION_KINDS = ['note', 'tip', 'caution', 'danger'];

/**
 * Where the static preview agrees with the built Astro/Starlight page and
 * where it only approximates or cannot render production behaviour. Exported
 * so the console can describe preview limits without duplicating this list.
 */
export const PREVIEW_ACCURACY = Object.freeze({
  accurate: Object.freeze([
    'document structure: headings, paragraphs, lists, task lists, tables, blockquotes, rules and inline marks',
    'Starlight admonition kinds, labels, custom titles and fallback to note',
    'code block language label, title attribute and highlighted-line markers',
    'image width, alignment, caption and title metadata, subject to the preview URL policy',
  ]),
  approximate: Object.freeze([
    'syntax colours use highlight.js, not the configured Expressive Code min-light/min-dark Shiki themes',
    'images use source/public URLs without Astro image optimisation, hashed URLs or srcset',
    'relative links keep their Markdown href; links that miss the site base, escape it or target Markdown sources are flagged',
    'Expressive Code extras such as frames, wrapping, file-name extraction and diff markers are not simulated',
  ]),
  unsupported: Object.freeze([
    'custom MDX components, JSX, expressions, imports and Starlight-specific components are preserved but not rendered',
    'the Expressive Code copy button is shown as an inert placeholder',
    'interactive Starlight UI and line numbers (not enabled in this production configuration) are not rendered',
  ]),
});

/** One-line note suitable for the console's preview bar. */
export const PREVIEW_ACCURACY_NOTE =
  'Preview approximates publish: syntax colours, images and links may differ; MDX is not rendered and the copy button is inert.';

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escape text and attribute values; the only way content becomes markup. */
function escapeHtml(value: unknown): string {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

function attrText(attrs: Record<string, unknown> | undefined, key: string): string {
  if (!attrs) return '';
  const value = attrs[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function toInteger(value: unknown, fallback: number): number {
  let number = NaN;
  if (typeof value === 'number') number = value;
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value.trim());
  if (!Number.isFinite(number)) return fallback;
  return Math.trunc(number);
}

/** Left is the default alignment, so only overrides become attributes. */
function alignmentStyle(attrs: Record<string, unknown> | undefined): string {
  if (!attrs) return '';
  const raw = attrs.textAlign;
  if (typeof raw !== 'string') return '';
  const align = raw.trim().toLowerCase();
  if (align !== 'center' && align !== 'right') return '';
  return ' style="text-align: ' + align + '"';
}

function normalizeNewlines(value: string): string {
  return value.split('\r\n').join('\n').split('\r').join('\n');
}

function plainText(nodes: DocNode[] | undefined): string {
  if (!Array.isArray(nodes)) return '';
  let out = '';
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (typeof node.text === 'string') out += node.text;
    else if (node.type === 'hardBreak') out += ' ';
    else out += plainText(node.content);
  }
  return out;
}

/** Raw text for code blocks and MDX placeholders: newlines stay newlines. */
function rawText(nodes: DocNode[] | undefined): string {
  if (!Array.isArray(nodes)) return '';
  let out = '';
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (typeof node.text === 'string') out += node.text;
    else if (node.type === 'hardBreak') out += '\n';
    else out += rawText(node.content);
  }
  return out;
}

/** GitHub-ish heading slug; non ASCII letters are dropped, never injected. */
function slugify(value: string): string {
  let out = '';
  let lastDash = false;
  const lowered = value.toLowerCase();
  for (const char of lowered) {
    const code = char.codePointAt(0) ?? 0;
    const isLetter = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    const isSpace = code === 32 || code === 9 || code === 10 || code === 13;
    if (isLetter || isDigit) {
      out += char;
      lastDash = false;
    } else if (isSpace) {
      if (out && !lastDash) {
        out += '-';
        lastDash = true;
      }
    }
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  return out || 'section';
}

function uniqueSlug(base: string, state: RenderState): string {
  const used = state.slugs.get(base) ?? 0;
  state.slugs.set(base, used + 1);
  return used === 0 ? base : base + '-' + (used + 1);
}

/**
 * The image resolver is trusted code owned by the console: in addition to the
 * shared content policy it may return an inline data:image preview for a file
 * that is staged for upload.
 */
function safeResolvedImageSrc(value: unknown): string | null {
  const safe = safeImageSrc(value);
  if (safe) return safe;
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  const compact = compactUrl(raw);
  const scheme = schemeOf(compact);
  if (scheme === 'data' && compact.toLowerCase().startsWith('data:image/')) return raw;
  return null;
}

function widthStyle(value: unknown): string {
  let percent = NaN;
  if (typeof value === 'number') percent = value;
  else if (typeof value === 'string') {
    const cleaned = value.trim().split('%').join('');
    if (cleaned !== '' && !Number.isNaN(Number(cleaned))) percent = Number(cleaned);
  }
  // Match markdown-images.mjs: width is expressed in whole percent, 1..100.
  if (!Number.isFinite(percent) || percent < 0) return '';
  const clamped = Math.min(100, Math.max(1, Math.round(percent)));
  return ' style="width: ' + clamped + '%"';
}

/** Expressive Code fence meta tokens the preview actually reflects. */
function unappliedCodeMeta(raw: string): string {
  let rest = raw.trim();
  rest = rest.replace(/(?:^|\s)title=(?:"[^"]*"|'[^']*'|[^\s]+)/g, ' ');
  rest = rest.replace(/(?:^|\s)\{\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*\}/g, ' ');
  return rest.replace(/\s+/g, ' ').trim();
}

/** Current preview page path including site base, derived from livePath or pagePath. */
function currentPageUrlPath(context: PreviewContext): string {
  const rawBase = context && typeof context.siteBase === 'string' ? context.siteBase : '';
  const base = rawBase.replace(/\/+$/, '');
  const rawLive = context && typeof context.livePath === 'string' ? context.livePath.trim() : '';
  if (rawLive) return rawLive.startsWith('/') ? rawLive : '/' + rawLive;
  const rawPage = context && typeof context.pagePath === 'string' ? context.pagePath.trim() : '';
  if (rawPage) {
    let rel = rawPage
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/^src\/content\/docs\//, '')
      .replace(/\.mdx?$/i, '');
    if (rel === 'index') return base + '/';
    if (rel.endsWith('/index')) rel = rel.slice(0, -'/index'.length);
    return base + '/' + rel + '/';
  }
  return base + '/';
}

interface LinkIssue {
  code: string;
  note: string;
}

/**
 * Flag internal links that would not resolve like the built Starlight site.
 * Production does not rewrite Markdown hrefs, so the link stays intact and
 * the preview only adds a warning class/attribute and explanatory tooltip.
 */
function linkIssue(href: string, context: PreviewContext): LinkIssue | null {
  const compact = compactUrl(href);
  if (!compact || schemeOf(compact)) return null;
  if (compact.startsWith('#') || compact.startsWith('?')) return null;
  const rawBase = context && typeof context.siteBase === 'string' ? context.siteBase : '';
  const base = rawBase.replace(/\/+$/, '');
  const currentUrl = currentPageUrlPath(context);
  const pathOnly = href.trim().split(/[?#]/, 1)[0].replace(/\\/g, '/');
  if (/\.mdx?$/i.test(pathOnly)) {
    return {
      code: 'markdown-source',
      note: 'links to a Markdown source file; the built site serves page routes, not source files',
    };
  }
  if (pathOnly.startsWith('/')) {
    if (base && !(pathOnly === base || pathOnly.startsWith(base + '/'))) {
      const resolved = resolveInternalRoute(href, currentUrl, base);
      const suggestion = resolved ? base + resolved : '';
      return {
        code: 'missing-site-base',
        note:
          'site path is missing the deployment base ' +
          (base || '/') +
          (suggestion ? ' (try ' + suggestion + ')' : ''),
      };
    }
    return null;
  }
  try {
    const current = new URL(currentUrl, 'https://docs.invalid');
    const target = new URL(href.trim(), current);
    if (target.origin !== 'https://docs.invalid') return null;
    if (base && !(target.pathname === base || target.pathname.startsWith(base + '/'))) {
      return {
        code: 'outside-site-base',
        note: 'relative link resolves outside the deployment base ' + base + '/',
      };
    }
  } catch {
    return null;
  }
  return null;
}

type Lowlight = ReturnType<typeof createLowlight>;

let highlighter: Lowlight | null = null;

function getHighlighter(): Lowlight {
  if (!highlighter) highlighter = createLowlight(common);
  return highlighter;
}

function hastToHtml(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const node = input as {
    type?: unknown;
    value?: unknown;
    tagName?: unknown;
    properties?: Record<string, unknown>;
    children?: unknown[];
  };
  if (node.type === 'text') return escapeHtml(typeof node.value === 'string' ? node.value : '');
  let children = '';
  if (Array.isArray(node.children)) {
    for (const child of node.children) children += hastToHtml(child);
  }
  if (node.type === 'element' && node.tagName === 'span') {
    const properties = node.properties || {};
    const raw = properties.className;
    const classes: string[] = [];
    const candidates: unknown[] = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(' ') : [];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && /^hljs-[a-z0-9-]+$/.test(candidate)) classes.push(candidate);
    }
    if (classes.length > 0) return '<span class="' + classes.join(' ') + '">' + children + '</span>';
  }
  return children;
}

/** Highlighted code with allowlisted class names, or null to fall back. */
function highlightCode(code: string, language: string): string | null {
  const name = language.trim().toLowerCase().split(' ')[0];
  if (!name || code.length > 24000) return null;
  try {
    const instance = getHighlighter();
    if (!instance.registered(name)) return null;
    return hastToHtml(instance.highlight(name, code));
  } catch {
    return null;
  }
}

function sanitizeLanguage(value: string): string {
  let out = '';
  for (const char of value.toLowerCase()) {
    const code = char.codePointAt(0) ?? 0;
    const ok =
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      char === '+' ||
      char === '#' ||
      char === '.' ||
      char === '_' ||
      char === '-';
    if (ok) out += char;
  }
  return out;
}

function blockedImage(reason?: string): string {
  const detail = reason ? ' (' + reason + ')' : '';
  return (
    '<span class="vw-image-blocked" role="img" aria-label="Image unavailable">Image unavailable' +
    escapeHtml(detail) +
    '</span>'
  );
}

function resolveImage(src: string, context: PreviewContext): string {
  const resolver = context && typeof context.resolveImage === 'function' ? context.resolveImage : null;
  if (!resolver) return src;
  try {
    const mapped = resolver(src);
    return typeof mapped === 'string' && mapped.trim() ? mapped : src;
  } catch {
    return src;
  }
}

/* ---------------------------------------------------------------- inline */

function renderMarks(text: string, marks: Mark[] | undefined, context: PreviewContext): string {
  const present = new Set<string>();
  const attrsByName = new Map<string, Record<string, unknown> | undefined>();
  if (Array.isArray(marks)) {
    for (const mark of marks) {
      if (!mark || typeof mark.type !== 'string') continue;
      present.add(mark.type);
      attrsByName.set(mark.type, mark.attrs);
    }
  }

  let html = escapeHtml(normalizeNewlines(text).split('\n').join(' '));
  if (present.has('code')) html = '<code>' + html + '</code>';
  if (present.has('bold')) html = '<strong>' + html + '</strong>';
  if (present.has('italic')) html = '<em>' + html + '</em>';
  if (present.has('underline')) html = '<u>' + html + '</u>';
  if (present.has('strike')) html = '<s>' + html + '</s>';
  if (present.has('highlight')) html = '<mark>' + html + '</mark>';
  if (present.has('superscript')) html = '<sup>' + html + '</sup>';
  if (present.has('subscript')) html = '<sub>' + html + '</sub>';

  if (present.has('textStyle')) {
    const style = attrsByName.get('textStyle');
    const color = style && typeof style.color === 'string' ? style.color.trim() : '';
    if (/^#[0-9a-f]{6}$/i.test(color)) {
      html = '<span style="color: ' + color.toLowerCase() + '">' + html + '</span>';
    }
  }

  if (present.has('link')) {
    const anchor = attrsByName.get('link');
    const href = anchor ? safeLinkHref(anchor.href) : null;
    if (href) {
      const issue = linkIssue(href, context);
      if (!issue) {
        html = '<a href="' + escapeHtml(href) + '">' + html + '</a>';
      } else {
        html =
          '<a class="vw-link-preview-note" data-link-issue="' +
          escapeHtml(issue.code) +
          '" title="Preview note: ' +
          escapeHtml(issue.note) +
          '" href="' +
          escapeHtml(href) +
          '">' +
          html +
          '</a>';
      }
    }
  }

  return html;
}

function renderInline(nodes: DocNode[] | undefined, context: PreviewContext): string {
  if (!Array.isArray(nodes)) return '';
  let out = '';
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'text') out += renderMarks(typeof node.text === 'string' ? node.text : '', node.marks, context);
    else if (node.type === 'hardBreak') out += '<br>';
  }
  return out;
}

/* ---------------------------------------------------------------- blocks */

function unknownBlock(node: DocNode): string {
  const type = typeof node.type === 'string' && node.type ? node.type : 'unknown';
  return '<div class="vw-unknown-block" data-node="' + escapeHtml(type) + '">Unsupported block: ' + escapeHtml(type) + '</div>';
}

function listItems(node: DocNode): DocNode[] {
  if (!Array.isArray(node.content)) return [];
  return node.content.filter(
    (child) => child && typeof child === 'object' && (child.type === 'listItem' || child.type === 'taskItem'),
  );
}

function listItemContent(node: DocNode, state: RenderState, context: PreviewContext): string {
  const children = node.content;
  if (!Array.isArray(children)) return '';
  let out = '';
  let sawParagraph = false;
  for (const child of children) {
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'paragraph') {
      if (sawParagraph) out += renderParagraph(child, context);
      else out += renderInline(child.content, context);
      sawParagraph = true;
    } else {
      out += renderBlock(child, state, context);
    }
  }
  return out;
}

function renderListItem(node: DocNode, state: RenderState, context: PreviewContext): string {
  return '<li>' + listItemContent(node, state, context) + '</li>';
}

function isChecked(node: DocNode): boolean {
  const checked = node.attrs ? node.attrs.checked : undefined;
  return checked === true || checked === 1 || checked === 'true';
}

function renderTaskItem(node: DocNode, state: RenderState, context: PreviewContext): string {
  const marker = isChecked(node) ? ' checked' : '';
  return (
    '<li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" disabled' +
    marker +
    '> ' +
    listItemContent(node, state, context) +
    '</li>'
  );
}

function renderTaskList(node: DocNode, state: RenderState, context: PreviewContext): string {
  const items = listItems(node);
  let inner = '';
  for (const item of items) inner += renderTaskItem(item, state, context);
  return '<ul class="contains-task-list">' + inner + '</ul>';
}

function renderBulletList(node: DocNode, state: RenderState, context: PreviewContext): string {
  const items = listItems(node);
  let inner = '';
  for (const item of items) inner += renderListItem(item, state, context);
  return '<ul>' + inner + '</ul>';
}

function renderOrderedList(node: DocNode, state: RenderState, context: PreviewContext): string {
  const start = toInteger(node.attrs ? node.attrs.start : undefined, 1);
  const startAttr = start > 1 ? ' start="' + start + '"' : '';
  const items = listItems(node);
  let inner = '';
  for (const item of items) inner += renderListItem(item, state, context);
  return '<ol' + startAttr + '>' + inner + '</ol>';
}

function renderHeading(node: DocNode, state: RenderState, context: PreviewContext): string {
  const level = Math.min(6, Math.max(1, toInteger(node.attrs ? node.attrs.level : undefined, 2)));
  const tag = 'h' + level;
  const slug = uniqueSlug(slugify(plainText(node.content).trim()), state);
  return (
    '<' +
    tag +
    ' id="' +
    escapeHtml(slug) +
    '"' +
    alignmentStyle(node.attrs) +
    '>' +
    renderInline(node.content, context) +
    '</' +
    tag +
    '>'
  );
}

function renderParagraph(node: DocNode, context: PreviewContext): string {
  return '<p' + alignmentStyle(node.attrs) + '>' + renderInline(node.content, context) + '</p>';
}

function renderCodeBlock(node: DocNode): string {
  const attrs = node.attrs || {};
  const languageRaw = typeof attrs.language === 'string' ? attrs.language.trim() : '';
  const code = rawText(node.content);
  const metaRaw = typeof attrs.meta === 'string' ? attrs.meta : '';
  const meta = parseCodeMeta(metaRaw);
  const safeLanguage = sanitizeLanguage(languageRaw);
  const className = safeLanguage ? 'language-' + safeLanguage : 'language-text';
  const label = languageRaw || 'plaintext';
  const unapplied = unappliedCodeMeta(metaRaw);
  let body = '';
  if (meta.highlights.length > 0) {
    // Marked lines are rendered one element per line (plain escaped text) so
    // the highlight bands line up; plain blocks keep full syntax colouring.
    const marked = new Set(meta.highlights);
    body = code
      .split('\n')
      .map((line, index) =>
        marked.has(index + 1)
          ? '<span class="vw-code-line is-highlight">' + escapeHtml(line) + '</span>'
          : '<span class="vw-code-line">' + escapeHtml(line) + '</span>'
      )
      .join('\n');
  } else {
    const highlighted = highlightCode(code, languageRaw);
    body = highlighted === null ? escapeHtml(code) : highlighted;
  }
  return (
    '<figure class="expressive-code vw-code" data-language="' +
    escapeHtml(languageRaw) +
    '">' +
    '<figcaption class="vw-code-head"><span class="vw-code-lang">' +
    escapeHtml(label) +
    '</span>' +
    (meta.title ? '<span class="vw-code-title">' + escapeHtml(meta.title) + '</span>' : '') +
    (unapplied
      ? '<span class="vw-code-unapplied" title="Expressive Code options not simulated in preview">not simulated: ' +
        escapeHtml(unapplied) +
        '</span>'
      : '') +
    '<span class="vw-code-copy" aria-hidden="true" title="Copy is unavailable in preview">copy</span></figcaption>' +
    '<pre class="vw-code-pre"><code class="' +
    className +
    '">' +
    body +
    '</code></pre>' +
    '</figure>'
  );
}

function tableCells(row: DocNode): DocNode[] {
  if (!Array.isArray(row.content)) return [];
  return row.content.filter(
    (cell) => cell && typeof cell === 'object' && (cell.type === 'tableCell' || cell.type === 'tableHeader'),
  );
}

function renderTableCell(cell: DocNode, header: boolean, state: RenderState, context: PreviewContext): string {
  const tag = header || cell.type === 'tableHeader' ? 'th' : 'td';
  let attrs = '';
  const colspan = toInteger(cell.attrs ? cell.attrs.colspan : undefined, 1);
  const rowspan = toInteger(cell.attrs ? cell.attrs.rowspan : undefined, 1);
  if (colspan > 1) attrs += ' colspan="' + Math.min(colspan, 1000) + '"';
  if (rowspan > 1) attrs += ' rowspan="' + Math.min(rowspan, 1000) + '"';
  attrs += alignmentStyle(cell.attrs);
  const children = Array.isArray(cell.content) ? cell.content : [];
  let body = '';
  let sawParagraph = false;
  for (const child of children) {
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'paragraph') {
      if (sawParagraph) body += renderParagraph(child, context);
      else body += renderInline(child.content, context);
      sawParagraph = true;
    } else {
      body += renderBlock(child, state, context);
    }
  }
  return '<' + tag + attrs + '>' + body + '</' + tag + '>';
}

function renderTable(node: DocNode, state: RenderState, context: PreviewContext): string {
  const rows = Array.isArray(node.content)
    ? node.content.filter((row) => row && typeof row === 'object' && row.type === 'tableRow')
    : [];
  let headerCount = 0;
  while (headerCount < rows.length) {
    const cells = tableCells(rows[headerCount]);
    if (cells.length > 0 && cells.some((cell) => cell.type === 'tableHeader')) headerCount += 1;
    else break;
  }

  const rowHtml = (row: DocNode, header: boolean): string => {
    let out = '<tr>';
    for (const cell of tableCells(row)) out += renderTableCell(cell, header, state, context);
    return out + '</tr>';
  };

  let html = '<table>';
  if (headerCount > 0) {
    let head = '';
    for (const row of rows.slice(0, headerCount)) head += rowHtml(row, true);
    html += '<thead>' + head + '</thead>';
  }
  const bodyRows = rows.slice(headerCount);
  if (bodyRows.length > 0) {
    let body = '';
    for (const row of bodyRows) body += rowHtml(row, false);
    html += '<tbody>' + body + '</tbody>';
  }
  return html + '</table>';
}

function renderAdmonition(node: DocNode, state: RenderState, context: PreviewContext): string {
  const attrs = node.attrs || {};
  const rawKind = typeof attrs.kind === 'string' ? attrs.kind.trim().toLowerCase() : '';
  const validKind = ADMONITION_KINDS.includes(rawKind);
  const kind = validKind ? rawKind : 'note';
  const requestedAttr = !validKind && rawKind ? ' data-kind-requested="' + escapeHtml(rawKind) + '"' : '';
  const customTitle = typeof attrs.title === 'string' ? attrs.title.trim() : '';
  const title = customTitle || kind.charAt(0).toUpperCase() + kind.slice(1);
  return (
    '<aside class="starlight-aside starlight-aside--' +
    kind +
    '" aria-label="' +
    escapeHtml(title) +
    '"' +
    requestedAttr +
    '>' +
    '<p class="starlight-aside__title">' +
    escapeHtml(title) +
    '</p>' +
    '<div class="starlight-aside__content">' +
    renderBlocks(node.content, state, context) +
    '</div></aside>'
  );
}

function renderMdxCard(node: DocNode, defaultKind: string): string {
  const attrs = node.attrs || {};
  const sourceAttr = typeof attrs.source === 'string' ? attrs.source : '';
  const codeAttr = typeof attrs.code === 'string' ? attrs.code : '';
  const source = sourceAttr || codeAttr || rawText(node.content);
  const lines = normalizeNewlines(source).split('\n');
  const shown = lines.slice(0, 12).join('\n');
  const kindRaw = typeof attrs.kind === 'string' ? attrs.kind.trim().toLowerCase() : '';
  const kind = kindRaw && /^[a-z0-9_-]+$/.test(kindRaw) ? kindRaw : defaultKind;
  const suffix = source ? ' · ' + lines.length + (lines.length === 1 ? ' line' : ' lines') : '';
  const label = defaultKind === 'import' ? 'MDX import' : 'MDX block';
  return (
    '<div class="ad-mdx-block" data-kind="' +
    escapeHtml(kind) +
    '">' +
    '<div class="ad-mdx-head">' +
    label +
    ' — preserved as-is' +
    escapeHtml(suffix) +
    '</div>' +
    '<div class="ad-mdx-note">Preserved, not rendered in preview</div>' +
    '<pre class="ad-mdx-source">' +
    escapeHtml(shown) +
    '</pre></div>'
  );
}

function renderImage(node: DocNode, context: PreviewContext): string {
  const attrs = node.attrs || {};
  const rawSrc = typeof attrs.src === 'string' ? attrs.src.trim() : '';
  const alt = typeof attrs.alt === 'string' ? attrs.alt : '';
  const title = typeof attrs.title === 'string' ? attrs.title : '';
  const caption = typeof attrs.caption === 'string' ? attrs.caption.trim() : '';
  const width = widthStyle(attrs.width);
  const rawAlign = typeof attrs.align === 'string' ? attrs.align.trim().toLowerCase() : '';
  const align = rawAlign === 'center' || rawAlign === 'right' || rawAlign === 'left' ? rawAlign : null;
  const alignCss =
    align === 'center'
      ? 'display:block;margin-left:auto;margin-right:auto'
      : align === 'right'
        ? 'display:block;margin-left:auto;margin-right:0'
        : '';
  const mediaStyle = [width ? width.replace(/^ style="|"$/g, '') : '', alignCss].filter(Boolean).join(';');
  const styleAttr = mediaStyle ? ' style="' + escapeHtml(mediaStyle) + '"' : '';
  // markdown-images.mjs only sets a figure text-align for center/right; left is default.
  const figureAlign = align === 'center' || align === 'right' ? ' style="text-align:' + align + '"' : '';

  let media: string;
  const rawSafe = safeImageSrc(rawSrc);
  if (!rawSafe) {
    media = blockedImage(rawSrc ? 'blocked URL' : 'missing source');
  } else {
    const resolved = resolveImage(rawSafe, context);
    const safe = safeResolvedImageSrc(resolved) ?? rawSafe;
    media =
      '<img class="vw-image" src="' +
      escapeHtml(safe) +
      '" alt="' +
      escapeHtml(alt) +
      '"' +
      (title ? ' title="' + escapeHtml(title) + '"' : '') +
      styleAttr +
      ' loading="lazy" decoding="async">';
  }

  if (!caption) return media;
  return '<figure class="vw-figure"' + figureAlign + '>' + media + '<figcaption class="vw-figcaption">' + escapeHtml(caption) + '</figcaption></figure>';
}

function renderBlock(node: DocNode, state: RenderState, context: PreviewContext): string {
  switch (node.type) {
    case 'paragraph':
      return renderParagraph(node, context);
    case 'heading':
      return renderHeading(node, state, context);
    case 'blockquote':
      return '<blockquote>' + renderBlocks(node.content, state, context) + '</blockquote>';
    case 'bulletList':
      return renderBulletList(node, state, context);
    case 'orderedList':
      return renderOrderedList(node, state, context);
    case 'taskList':
      return renderTaskList(node, state, context);
    case 'table':
      return renderTable(node, state, context);
    case 'codeBlock':
      return renderCodeBlock(node);
    case 'image':
      return renderImage(node, context);
    case 'admonition':
      return renderAdmonition(node, state, context);
    case 'horizontalRule':
      return '<hr>';
    case 'mdxBlock':
      return renderMdxCard(node, 'jsx');
    case 'mdxImport':
      return renderMdxCard(node, 'import');
    default:
      return unknownBlock(node);
  }
}

function renderBlocks(nodes: DocNode[] | undefined, state: RenderState, context: PreviewContext): string {
  if (!Array.isArray(nodes)) return '';
  let out = '';
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    out += renderBlock(node, state, context);
  }
  return out;
}

/* ---------------------------------------------------------------- pages */

function renderHero(meta: PreviewMeta, context: PreviewContext, title: string): string {
  const hero = meta.hero;
  const heroTitle = hero && typeof hero.title === 'string' && hero.title.trim() ? hero.title.trim() : title;
  const tagline = hero && typeof hero.tagline === 'string' ? hero.tagline.trim() : '';
  const description = typeof meta.description === 'string' ? meta.description.trim() : '';
  const rawImage = hero && typeof hero.image === 'string' ? hero.image.trim() : '';

  let media = '';
  if (rawImage) {
    const rawSafe = safeImageSrc(rawImage);
    if (!rawSafe) {
      media = '<div class="vw-hero-media">' + blockedImage('blocked URL') + '</div>';
    } else {
      const resolved = resolveImage(rawSafe, context);
      const safe = safeResolvedImageSrc(resolved) ?? rawSafe;
      media =
        '<div class="vw-hero-media"><img class="vw-hero-image" src="' +
        escapeHtml(safe) +
        '" alt="' +
        escapeHtml(heroTitle) +
        '" loading="lazy" decoding="async"></div>';
    }
  }

  let html = '<div class="hero vw-hero' + (media ? '' : ' vw-hero--plain') + '">';
  html += '<div class="vw-hero-copy"><h1 data-page-title>' + escapeHtml(heroTitle) + '</h1>';
  if (tagline) html += '<p class="tagline">' + escapeHtml(tagline) + '</p>';
  if (description && description !== tagline) {
    html += '<p class="vw-description">' + escapeHtml(description) + '</p>';
  }
  html += '</div>' + media + '</div>';
  return html;
}

/**
 * Render the page chrome and the document body (title, optional splash hero,
 * then the prose blocks). Pure: no DOM, no scripts, no external stylesheet.
 */
export function renderPageBody(document: EditorDocument, context: PreviewContext): string {
  const safeContext = context || ({} as PreviewContext);
  const meta = safeContext.meta || ({} as PreviewMeta);
  const title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : 'Untitled';
  const description = typeof meta.description === 'string' ? meta.description.trim() : '';
  const template = typeof meta.template === 'string' ? meta.template.trim().toLowerCase() : '';
  const state: RenderState = { slugs: new Map() };
  const blocks = document && Array.isArray(document.content) ? document.content : [];

  let chrome = '';
  if (template === 'splash') {
    chrome = renderHero(meta, safeContext, title);
  } else {
    chrome = '<header class="vw-page-header"><h1 data-page-title>' + escapeHtml(title) + '</h1>';
    if (description) chrome += '<p class="vw-description">' + escapeHtml(description) + '</p>';
    chrome += '</header>';
  }

  const main =
    '<main id="content" class="sl-markdown-content vw-prose">' + renderBlocks(blocks, state, safeContext) + '</main>';

  return (
    '<div class="vw-page" data-page-path="' +
    escapeHtml(safeContext.pagePath || '') +
    '" data-live-path="' +
    escapeHtml(safeContext.livePath || '') +
    '" data-site-base="' +
    escapeHtml(safeContext.siteBase || '') +
    '" data-preview-accuracy="approximate">' +
    chrome +
    main +
    '</div>'
  );
}

/* ---------------------------------------------------------------- styles */

const BASE_CSS: string[] = [
  ':root{--vw-font-display:Bricolage Grotesque, Inter, ui-sans-serif, system-ui, sans-serif;--vw-font-text:Inter, ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;--vw-font-mono:JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;--vw-radius:.5rem;--vw-dur:140ms;--vw-ease:cubic-bezier(.2,.7,.3,1)}',
  '*,*::before,*::after{box-sizing:border-box}',
  'html{background:var(--vw-canvas)}',
  'body{margin:0;background:var(--vw-canvas);color:var(--vw-ink-2);font-family:var(--vw-font-text);font-size:1rem;line-height:1.72;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}',
  '::selection{background:var(--vw-accent);color:var(--vw-accent-ink)}',
  ':focus-visible{outline:2px solid var(--vw-accent);outline-offset:2px}',
  'a{color:var(--vw-accent);text-decoration-color:color-mix(in oklab, var(--vw-accent) 55%, transparent);text-underline-offset:.22em;transition:text-decoration-color var(--vw-dur) var(--vw-ease)}',
  'a:hover{text-decoration-color:var(--vw-accent)}',
  'h1,h2,h3,h4,h5,h6{font-family:var(--vw-font-display);font-weight:600;letter-spacing:-.015em;line-height:1.25;color:var(--vw-ink);margin:2.1em 0 .55em}',
  'h1{font-size:1.9rem;line-height:1.15}',
  'h2{margin-top:3.25rem;padding-top:1.35rem;border-top:1px solid var(--vw-line);font-size:1.45rem}',
  'h3{margin-top:2.25rem;font-size:1.2rem}',
  'h4{margin-top:1.75rem;font-size:1.05rem}',
  'h5,h6{font-size:.9375rem;letter-spacing:.03em;text-transform:uppercase;color:var(--vw-ink-2)}',
  'p{margin:0 0 1.05em}',
  'strong{color:var(--vw-ink);font-weight:600}',
  'em{font-style:italic}',
  'u{text-underline-offset:.18em}',
  's{color:var(--vw-ink-3)}',
  '.sl-markdown-content,.vw-prose{font-size:1rem}',
  'ul,ol{margin:0 0 1.05em;padding-inline-start:1.45em}',
  'li{margin:.28em 0}',
  'li>ul,li>ol{margin:.3em 0}',
  'blockquote{margin:1.4em 0;padding:.1rem 0 .1rem 1.1rem;border-inline-start:2px solid var(--vw-accent);color:var(--vw-ink-2)}',
  'blockquote>:last-child{margin-bottom:0}',
  'hr{margin:2rem 0;border:0;border-top:1px solid var(--vw-line)}',
  'code{font-family:var(--vw-font-mono);font-size:.875em;background:var(--vw-surface-2);color:var(--vw-code-ink);padding:.12em .34em;border-radius:.25rem}',
  'pre code{background:none;padding:0;color:inherit;font-size:inherit}',
  'table{width:100%;margin:1.4em 0;border:1px solid var(--vw-line);border-radius:var(--vw-radius);border-collapse:separate;border-spacing:0;overflow:hidden;font-size:.9375rem}',
  'thead th{background:var(--vw-surface);font-size:.8125rem;font-weight:600;letter-spacing:.03em;text-transform:uppercase;color:var(--vw-ink-2)}',
  'th,td{padding:.6rem .85rem;border-bottom:1px solid var(--vw-line-soft);text-align:start;vertical-align:top;overflow-wrap:anywhere}',
  'tbody tr:last-child td{border-bottom:0}',
  'img{max-width:100%;height:auto;border-radius:var(--vw-radius)}',
  '.vw-page{max-width:48rem;margin:0 auto;padding:2rem 1.5rem 4rem}',
  '.vw-page-header{margin:0 0 2rem}',
  'h1[data-page-title]{margin:0;font-family:var(--vw-font-display);font-weight:600;font-size:clamp(1.9rem, 5vw, 2.4rem);letter-spacing:-.03em;line-height:1.1;color:var(--vw-ink);text-wrap:balance}',
  '.vw-description{margin:.6rem 0 0;max-width:44rem;color:var(--vw-ink-3);font-size:1rem;line-height:1.6;text-wrap:pretty}',
  '.vw-prose>:first-child{margin-top:0}',
  '.vw-prose>p:first-child{font-size:1.0625rem;color:var(--vw-ink)}',
  '.hero.vw-hero{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,.8fr);gap:2.5rem;align-items:center;margin:0 0 2.25rem;padding:.75rem 0 1.5rem}',
  '.hero.vw-hero.vw-hero--plain{grid-template-columns:minmax(0,1fr)}',
  '.vw-hero-copy h1[data-page-title]{margin:0 0 .9rem;font-size:clamp(2rem, 5vw, 2.75rem);line-height:1.05;letter-spacing:-.035em;max-width:24ch;text-wrap:balance}',
  '.vw-hero .tagline{margin:0;color:var(--vw-ink-2);font-size:1.0625rem;line-height:1.55;text-wrap:pretty}',
  '.vw-hero .vw-description{margin-top:.9rem}',
  '.vw-hero-media{width:100%;max-width:18rem;justify-self:center}',
  '.vw-hero-image{width:100%;height:auto;border-radius:.75rem;opacity:.92}',
  '.vw-figure{margin:1.6em 0;display:flex;flex-direction:column;gap:.5rem}',
  '.vw-figcaption{font-size:.8125rem;line-height:1.5;color:var(--vw-ink-3)}',
  '.vw-image{display:block}',
  '.vw-image-blocked{display:inline-block;padding:.7rem .9rem;border:1px dashed var(--vw-line);border-radius:var(--vw-radius);color:var(--vw-ink-3);font-family:var(--vw-font-mono);font-size:.8125rem}',
  '.expressive-code,.vw-code{margin:1.5rem 0;border:1px solid var(--vw-line);border-radius:var(--vw-radius);background:var(--vw-surface);overflow:hidden}',
  '.vw-code-head{display:flex;align-items:center;gap:.6rem;padding:.5rem .85rem;border-bottom:1px solid var(--vw-line-soft);font-family:var(--vw-font-mono);font-size:.75rem;color:var(--vw-ink-3)}',
  '.vw-code-lang{text-transform:lowercase;letter-spacing:.04em}',
  '.vw-code-copy{margin-inline-start:auto;padding:.05rem .45rem;border:1px solid var(--vw-line);border-radius:.3rem;font-size:.6875rem;color:var(--vw-ink-3);opacity:.65;cursor:default}',
  '.vw-code-title{color:var(--vw-ink-2);font-size:.75rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.vw-code-unapplied{color:var(--vw-caution);font-size:.6875rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.vw-code-line{display:inline-block;min-width:100%;padding:0 .4rem;margin:0 -.4rem}',
  '.vw-code-line.is-highlight{background:color-mix(in oklab,var(--vw-accent) 13%,transparent);box-shadow:inset 2px 0 0 color-mix(in oklab,var(--vw-accent) 60%,transparent)}',
  '.vw-code-pre{margin:0;padding:.85rem 1rem;overflow:auto;background:var(--vw-surface);font-family:var(--vw-font-mono);font-size:.84375rem;line-height:1.65;tab-size:2}',
  '.vw-code-pre code{background:none;padding:0;color:var(--vw-ink);font-size:inherit}',
  '.hljs-comment,.hljs-quote{color:var(--vw-ink-3);font-style:italic}',
  '.hljs-keyword,.hljs-selector-tag,.hljs-literal,.hljs-meta{color:var(--vw-tok-func)}',
  '.hljs-string,.hljs-attr,.hljs-template-tag,.hljs-template-variable{color:var(--vw-tok-string)}',
  '.hljs-number,.hljs-symbol,.hljs-bullet{color:var(--vw-tok-number)}',
  '.hljs-title,.hljs-title.function_,.hljs-built_in{color:var(--vw-tok-func)}',
  '.hljs-type,.hljs-class .hljs-title,.hljs-title.class_{color:var(--vw-tok-type)}',
  '.hljs-operator,.hljs-punctuation,.hljs-params{color:var(--vw-ink-2)}',
  '.starlight-aside{margin:1.4rem 0;padding:.85rem 1rem;border:1px solid var(--vw-line);border-inline-start:3px solid var(--vw-accent);border-radius:var(--vw-radius);background:var(--vw-surface)}',
  '.starlight-aside__title{display:flex;align-items:center;gap:.45rem;margin:0 0 .35rem;font-family:var(--vw-font-display);font-size:.9rem;font-weight:600;color:var(--vw-ink)}',
  '.starlight-aside__content{font-size:.9375rem;line-height:1.65;color:var(--vw-ink-2)}',
  '.starlight-aside__content>:last-child{margin-bottom:0}',
  '.starlight-aside--note{border-inline-start-color:var(--vw-note);background:color-mix(in oklab, var(--vw-note) 8%, var(--vw-surface))}',
  '.starlight-aside--tip{border-inline-start-color:var(--vw-tip);background:color-mix(in oklab, var(--vw-tip) 8%, var(--vw-surface))}',
  '.starlight-aside--caution{border-inline-start-color:var(--vw-caution);background:color-mix(in oklab, var(--vw-caution) 9%, var(--vw-surface))}',
  '.starlight-aside--danger{border-inline-start-color:var(--vw-danger);background:color-mix(in oklab, var(--vw-danger) 9%, var(--vw-surface))}',
  '.starlight-aside[data-kind-requested]{border-style:dashed}',
  '.vw-link-preview-note{text-decoration-color:var(--vw-caution);text-decoration-style:dotted;cursor:help}',
  '.ad-mdx-block{margin:1.4rem 0;border:1px dashed var(--vw-line);border-radius:var(--vw-radius);background:var(--vw-surface);overflow:hidden}',
  '.ad-mdx-head{padding:.5rem .85rem;border-bottom:1px dashed var(--vw-line);background:var(--vw-surface-2);font-family:var(--vw-font-mono);font-size:.6875rem;letter-spacing:.08em;text-transform:uppercase;color:var(--vw-ink-3)}',
  '.ad-mdx-note{padding:.3rem .85rem;border-bottom:1px dashed var(--vw-line);font-family:var(--vw-font-mono);font-size:.6875rem;color:var(--vw-caution)}',
  '.ad-mdx-source{margin:0;padding:.8rem 1rem;overflow:auto;background:var(--vw-surface);font-family:var(--vw-font-mono);font-size:.8rem;line-height:1.6;color:var(--vw-ink-2)}',
  '.ad-mdx-source code{background:none;padding:0}',
  '.contains-task-list{list-style:none;padding-inline-start:.2rem}',
  '.task-list-item{display:block;margin:.3em 0}',
  '.task-list-item-checkbox{margin-inline-end:.5rem;vertical-align:-.08em;accent-color:var(--vw-accent)}',
  '.vw-unknown-block{margin:1rem 0;padding:.6rem .85rem;border:1px dashed var(--vw-line);border-radius:.4rem;font-family:var(--vw-font-mono);font-size:.8125rem;color:var(--vw-ink-3)}',
  '@media (max-width:40rem){.vw-page{padding:1.25rem 1rem 3rem}.hero.vw-hero{grid-template-columns:minmax(0,1fr);gap:1.25rem;padding-top:0}.vw-hero-media{order:-1;max-width:11rem;justify-self:start}h2{font-size:1.3rem}table{display:block;overflow-x:auto;font-size:.875rem}}',
  '@media (prefers-reduced-motion:reduce){a{transition:none}}',
];

/** Complete stylesheet for the sandboxed preview body, per theme. */
export function previewStyles(theme: 'dark' | 'light'): string {
  const resolved: 'dark' | 'light' = theme === 'light' ? 'light' : 'dark';
  const palette = resolved === 'light' ? LIGHT : DARK;
  const root =
    ':root{' +
    'color-scheme:' +
    resolved +
    ';' +
    '--vw-canvas:' +
    palette.canvas +
    ';' +
    '--vw-surface:' +
    palette.surface +
    ';' +
    '--vw-surface-2:' +
    palette.surface2 +
    ';' +
    '--vw-line:' +
    palette.line +
    ';' +
    '--vw-line-soft:' +
    palette.lineSoft +
    ';' +
    '--vw-ink:' +
    palette.ink +
    ';' +
    '--vw-ink-2:' +
    palette.ink2 +
    ';' +
    '--vw-ink-3:' +
    palette.ink3 +
    ';' +
    '--vw-accent:' +
    palette.accent +
    ';' +
    '--vw-accent-ink:' +
    palette.accentInk +
    ';' +
    '--vw-accent-wash:' +
    palette.accentWash +
    ';' +
    '--vw-code-ink:' +
    palette.codeInk +
    ';' +
    '--vw-note:' +
    palette.note +
    ';' +
    '--vw-tip:' +
    palette.tip +
    ';' +
    '--vw-caution:' +
    palette.caution +
    ';' +
    '--vw-danger:' +
    palette.danger +
    ';' +
    '--vw-tok-string:' +
    palette.tokString +
    ';' +
    '--vw-tok-number:' +
    palette.tokNumber +
    ';' +
    '--vw-tok-func:' +
    palette.tokFunc +
    ';' +
    '--vw-tok-type:' +
    palette.tokType +
    ';' +
    '}';
  return [root].concat(BASE_CSS).join('\n');
}

/**
 * A complete, standalone preview document for a sandboxed iframe srcdoc:
 * doctype, charset, viewport, restrictive CSP, inline styles, then the body.
 * There is no script tag and no external stylesheet anywhere in the output.
 */
export function renderPreviewDocument(document: EditorDocument, context: PreviewContext): string {
  const safeContext = context || ({} as PreviewContext);
  const theme: 'dark' | 'light' = safeContext.theme === 'light' ? 'light' : 'dark';
  const meta = safeContext.meta || ({} as PreviewMeta);
  const title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : 'Untitled';
  const body = renderPageBody(document, safeContext);
  return [
    '<!doctype html>',
    '<html lang="en" data-theme="' + theme + '">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="' + PREVIEW_CSP + '">',
    '<title>' + escapeHtml(title) + '</title>',
    '<style>',
    previewStyles(theme),
    '</style>',
    '</head>',
    '<body>',
    body,
    '</body>',
    '</html>',
  ].join('\n');
}
