/*
 * Inline Markdown parsing and serialization.
 *
 * Deliberately small: the documentation corpus uses bold, italic, inline
 * code, links and a couple of HTML constructs. Anything else that looks like
 * MDX (JSX, expressions, reference links) makes the paragraph report
 * 'unsupported', and the block parser preserves that paragraph verbatim.
 */
import { MARK, NODE, type DocNode, type Mark } from './types.ts';
import { stableStringify } from './types.ts';

export interface InlineResult {
  content: DocNode[];
  unsupported: boolean;
  reason?: string;
}

const MARK_ORDER = ['bold', 'italic', 'underline', 'strike', 'highlight', 'code', 'superscript', 'subscript', 'link', 'textStyle'];
// Outermost-to-innermost wrapper order used by the serializer.
const WRAP_ORDER = ['link', 'bold', 'italic', 'strike', 'underline', 'highlight', 'superscript', 'subscript', 'textStyle', 'code'];

function sortMarks(marks: Mark[]): Mark[] {
  const seen = new Set<string>();
  const unique: Mark[] = [];
  for (const mark of marks) {
    if (seen.has(mark.type)) continue;
    seen.add(mark.type);
    unique.push(mark);
  }
  return unique.sort((a, b) => MARK_ORDER.indexOf(a.type) - MARK_ORDER.indexOf(b.type));
}

function sameMarks(a: Mark[], b: Mark[]): boolean {
  return stableStringify(sortMarks(a)) === stableStringify(sortMarks(b));
}

function pushText(nodes: DocNode[], text: string, marks: Mark[]): void {
  if (!text) return;
  const normalized = sortMarks(marks);
  const last = nodes[nodes.length - 1];
  if (last && last.type === NODE.text && sameMarks(last.marks ?? [], normalized)) {
    last.text = (last.text ?? '') + text;
    return;
  }
  const node: DocNode = { type: NODE.text, text };
  if (normalized.length) node.marks = normalized;
  nodes.push(node);
}

function markAll(nodes: DocNode[], mark: Mark): void {
  for (const node of nodes) {
    if (node.type !== NODE.text) continue;
    const marks = (node.marks ?? []).filter((entry) => entry.type !== mark.type);
    marks.push(mark);
    node.marks = sortMarks(marks);
  }
}

function isPunctuation(ch: string): boolean {
  return /[\\`*_[\]()<>{}~|!"'.,:;?\-+=@#$%^&]/.test(ch);
}

function codeSpanClose(source: string, from: number, run: number): number {
  let index = from;
  while (index < source.length) {
    if (source[index] === '`') {
      let length = 1;
      while (source[index + length] === '`') length += 1;
      if (length === run) return index;
      index += length;
      continue;
    }
    index += 1;
  }
  return -1;
}

function skipCodeSpan(source: string, index: number): number {
  if (source[index] !== '`') return index;
  let run = 1;
  while (source[index + run] === '`') run += 1;
  const close = codeSpanClose(source, index + run, run);
  return close < 0 ? index : close + run;
}

function findClosing(source: string, from: number, delimiter: string): number {
  let index = from;
  while (index < source.length) {
    if (source[index] === '\\') {
      index += 2;
      continue;
    }
    if (source[index] === '`') {
      const after = skipCodeSpan(source, index);
      if (after !== index) {
        index = after;
        continue;
      }
    }
    if (source.startsWith(delimiter, index)) return index;
    index += 1;
  }
  return -1;
}

function findClosingSingle(source: string, from: number, ch: string): number {
  let index = from;
  while (index < source.length) {
    if (source[index] === '\\') {
      index += 2;
      continue;
    }
    if (source[index] === '`') {
      const after = skipCodeSpan(source, index);
      if (after !== index) {
        index = after;
        continue;
      }
    }
    if (source[index] !== ch) {
      index += 1;
      continue;
    }
    let run = 1;
    while (source[index + run] === ch) run += 1;
    if (run >= 2) {
      // A paired run of the same character is a nested bold/strong mark; skip
      // it so the single-character emphasis close is found at the real end.
      const nestedRun = run === 3 && !(index === from || /\s/.test(source[index - 1])) ? 0 : run === 2 || run === 3 ? run : 0;
      if (nestedRun) {
        const close = findClosing(source, index + nestedRun, ch.repeat(nestedRun));
        if (close >= 0) {
          index = close + nestedRun;
          continue;
        }
      }
      return index;
    }
    if (index > from && /\s/.test(source[index - 1])) {
      index += 1;
      continue;
    }
    return index;
  }
  return -1;
}

function findMatching(source: string, openIndex: number, open: string, close: string): number {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === '\\') { index += 1; continue; }
    if (ch === '`') {
      const after = skipCodeSpan(source, index);
      if (after !== index) { index = after - 1; continue; }
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function findLinkDestinationEnd(source: string, openParen: number): number {
  let index = openParen + 1;
  const skipSpace = () => { while (index < source.length && /\s/.test(source[index])) index += 1; };
  skipSpace();
  if (source[index] === '<') {
    index += 1;
    while (index < source.length && source[index] !== '>') {
      if (source[index] === '\\') index += 1;
      if (source[index] === '\n') return -1;
      index += 1;
    }
    if (index >= source.length) return -1;
    index += 1;
  } else {
    let depth = 0;
    while (index < source.length) {
      const ch = source[index];
      if (ch === '\\') { index += 2; continue; }
      if (ch === '(') { depth += 1; index += 1; continue; }
      if (ch === ')') {
        if (depth === 0) break;
        depth -= 1;
        index += 1;
        continue;
      }
      if (/\s/.test(ch)) break;
      index += 1;
    }
  }
  skipSpace();
  const quote = source[index];
  if (quote === '"' || quote === "'") {
    index += 1;
    while (index < source.length && source[index] !== quote) {
      if (source[index] === '\\') index += 1;
      index += 1;
    }
    if (index >= source.length) return -1;
    index += 1;
    skipSpace();
  }
  return source[index] === ')' ? index : -1;
}

function unescapeTitle(value: string): string {
  return value.replace(/\\(["'\\])/g, '$1');
}

function parseLink(source: string, start: number): { nodes: DocNode[]; end: number } | { unsupported: string } | null {
  const labelEnd = findMatching(source, start, '[', ']');
  if (labelEnd < 0) return null;
  const next = source[labelEnd + 1];
  if (next === '[') return { unsupported: 'reference links are not editable' };
  if (next === ':' && (labelEnd === start + 1 || source.startsWith(']:', labelEnd))) {
    return { unsupported: 'reference links are not editable' };
  }
  if (next !== '(') return null;
  const destEnd = findLinkDestinationEnd(source, labelEnd + 1);
  if (destEnd < 0) return null;
  const label = source.slice(start + 1, labelEnd);
  const rawDest = source.slice(labelEnd + 2, destEnd).trim();
  if (!rawDest) return null;
  const match = /^(?:<([^>]*)>|(\S+))(?:\s+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'))?$/.exec(rawDest);
  if (!match) return null;
  const href = (match[1] ?? match[2] ?? '').trim();
  if (!href) return null;
  const rawTitle = match[3] ?? match[4];
  const title = rawTitle === undefined ? null : unescapeTitle(rawTitle);
  if (/^(javascript|data|vbscript):/i.test(href)) return { unsupported: 'unsafe link target' };
  const inner = parseInline(label);
  if (inner.unsupported) return { unsupported: inner.reason || 'unsupported link label' };
  const attrs: Record<string, unknown> = { href };
  if (title) attrs.title = title;
  markAll(inner.content, { type: MARK.link, attrs });
  return { nodes: inner.content, end: destEnd + 1 };
}

function parseHtmlInline(source: string, start: number): { nodes: DocNode[]; end: number } | { unsupported: string } | null {
  if (source.startsWith('<!--', start)) return { unsupported: 'HTML comment' };
  const br = /^<br\s*\/?>/i.exec(source.slice(start));
  if (br) return { nodes: [{ type: NODE.hardBreak }], end: start + br[0].length };

  const color = /^<span\s+style=["']color:\s*(#[0-9a-f]{6})["']\s*>/i.exec(source.slice(start));
  if (color) {
    const close = source.indexOf('</span>', start + color[0].length);
    if (close < 0) return { unsupported: 'unclosed span' };
    const inner = parseInline(source.slice(start + color[0].length, close));
    if (inner.unsupported) return { unsupported: inner.reason || 'unsupported span content' };
    markAll(inner.content, { type: MARK.textStyle, attrs: { color: color[1].toLowerCase() } });
    return { nodes: inner.content, end: close + 7 };
  }

  const simple = /^<(u|s|strong|em|mark|sup|sub)>/i.exec(source.slice(start));
  if (simple) {
    const tag = simple[1].toLowerCase();
    const closing = '</' + tag + '>';
    const close = source.indexOf(closing, start + simple[0].length);
    if (close < 0) return { unsupported: 'unclosed inline HTML' };
    const inner = parseInline(source.slice(start + simple[0].length, close));
    if (inner.unsupported) return { unsupported: inner.reason || 'unsupported inline HTML content' };
    const mark =
      tag === 'u'
        ? MARK.underline
        : tag === 's'
          ? MARK.strike
          : tag === 'strong'
            ? MARK.bold
            : tag === 'em'
              ? MARK.italic
              : tag === 'mark'
                ? MARK.highlight
                : tag === 'sup'
                  ? MARK.superscript
                  : MARK.subscript;
    markAll(inner.content, { type: mark });
    return { nodes: inner.content, end: close + closing.length };
  }

  const auto = /^<(https?:\/\/[^>\s]+|mailto:[^>\s]+)>/i.exec(source.slice(start));
  if (auto) {
    return {
      nodes: [{ type: NODE.text, text: auto[1], marks: [{ type: MARK.link, attrs: { href: auto[1] } }] }],
      end: start + auto[0].length,
    };
  }

  return { unsupported: 'inline JSX or HTML' };
}

function emphasisMark(delimiter: string): Mark[] {
  if (delimiter === '***' || delimiter === '___') return [{ type: MARK.bold }, { type: MARK.italic }];
  if (delimiter === '**' || delimiter === '__') return [{ type: MARK.bold }];
  return [{ type: MARK.italic }];
}

function tryEmphasis(source: string, start: number): { nodes: DocNode[]; end: number } | null {
  const ch = source[start];
  let run = 1;
  while (source[start + run] === ch) run += 1;
  const delimiter = ch.repeat(Math.min(run, 3));
  if (ch === '_') {
    const before = start === 0 ? ' ' : source[start - 1];
    const after = source[start + delimiter.length] ?? ' ';
    if (/\w/.test(before) || /\s/.test(after)) return null;
  }
  const close = delimiter.length === 1
    ? findClosingSingle(source, start + delimiter.length, ch)
    : findClosing(source, start + delimiter.length, delimiter);
  if (close < 0) return null;
  const inner = parseInline(source.slice(start + delimiter.length, close));
  if (inner.unsupported) return null;
  for (const mark of emphasisMark(delimiter)) markAll(inner.content, mark);
  return { nodes: inner.content, end: close + delimiter.length };
}

function parseInlineInternal(source: string): InlineResult {
  const nodes: DocNode[] = [];
  let buffer = '';
  let index = 0;
  const flush = () => { if (buffer) { pushText(nodes, buffer, []); buffer = ''; } };

  while (index < source.length) {
    const ch = source[index];
    if (ch === '\\') {
      const next = source[index + 1];
      if (next && isPunctuation(next)) { buffer += next; index += 2; continue; }
      buffer += ch; index += 1; continue;
    }
    if (ch === '`') {
      let run = 1;
      while (source[index + run] === '`') run += 1;
      const close = codeSpanClose(source, index + run, run);
      if (close >= 0) {
        flush();
        let code = source.slice(index + run, close);
        if (code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
        pushText(nodes, code, [{ type: MARK.code }]);
        index = close + run;
        continue;
      }
    }
    if (ch === '~' && source[index + 1] === '~') {
      const close = findClosing(source, index + 2, '~~');
      if (close >= 0) {
        flush();
        const inner = parseInline(source.slice(index + 2, close));
        if (inner.unsupported) return inner;
        markAll(inner.content, { type: MARK.strike });
        nodes.push(...inner.content);
        index = close + 2;
        continue;
      }
    }
    if (ch === '*' || ch === '_') {
      const parsed = tryEmphasis(source, index);
      if (parsed) {
        flush();
        nodes.push(...parsed.nodes);
        index = parsed.end;
        continue;
      }
    }
    if (ch === '[') {
      const link = parseLink(source, index);
      if (link && 'unsupported' in link) return { content: nodes, unsupported: true, reason: link.unsupported };
      if (link) {
        flush();
        nodes.push(...link.nodes);
        index = link.end;
        continue;
      }
    }
    if (ch === '!') {
      if (source[index + 1] === '[') return { content: nodes, unsupported: true, reason: 'inline images are not editable' };
      buffer += ch; index += 1; continue;
    }
    if (ch === '<') {
      const html = parseHtmlInline(source, index);
      if (html && 'unsupported' in html) return { content: nodes, unsupported: true, reason: html.unsupported };
      if (html) {
        flush();
        nodes.push(...html.nodes);
        index = html.end;
        continue;
      }
    }
    if (ch === '{' || ch === '}') {
      return { content: nodes, unsupported: true, reason: 'MDX expression' };
    }
    if (ch === '\n') {
      const hard = /(?:  |\\)$/.test(buffer);
      if (hard) {
        buffer = buffer.replace(/(?:  |\\)$/, '');
        flush();
        nodes.push({ type: NODE.hardBreak });
      } else {
        buffer = buffer.replace(/\s+$/, '') + ' ';
      }
      index += 1;
      continue;
    }
    buffer += ch;
    index += 1;
  }
  flush();
  return { content: nodes, unsupported: false };
}

export function parseInline(text: string): InlineResult {
  return parseInlineInternal(text);
}

function escapeText(text: string, inTable: boolean): string {
  const special = inTable ? /[\\`*_[\]<>{}~|]/g : /[\\`*_[\]<>{}~]/g;
  return text.replace(special, (char) => '\\' + char);
}

function escapeParagraphStart(text: string): string {
  const lead = /^ {0,3}/.exec(text)?.[0].length ?? 0;
  const body = text.slice(lead);
  const ordered = /^\d{1,9}([.)])[ \t]/.exec(body);
  if (ordered) {
    const dot = lead + ordered[0].indexOf(ordered[1]);
    return text.slice(0, dot) + '\\' + text.slice(dot);
  }
  if (
    /^(?:#{1,6}[ \t]|>|[-+*][ \t]|:::)/.test(body) ||
    /^(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(body)
  ) {
    return text.slice(0, lead) + '\\' + text.slice(lead);
  }
  return text;
}

function applyLink(href: string, title: string | null, inner: string): string {
  const safeHref = /\s|[()]/.test(href) ? '<' + href.replace(/>/g, '%3E').replace(/</g, '%3C') + '>' : href;
  const safeTitle = title ? title.replace(/\\/g, '\\\\').replace(/"/g, '\\"') : '';
  return '[' + inner + '](' + safeHref + (title ? ' "' + safeTitle + '"' : '') + ')';
}

function markKey(mark: Mark): string {
  return stableStringify({ type: mark.type, attrs: mark.attrs ?? {} });
}

function markPriority(mark: Mark): number {
  const index = WRAP_ORDER.indexOf(mark.type);
  return index < 0 ? WRAP_ORDER.length : index;
}

interface InlineRun {
  text: string;
  marks: Mark[];
  keys: string[];
}

function collectRuns(nodes: DocNode[]): Array<InlineRun | 'break'> {
  const out: Array<InlineRun | 'break'> = [];
  let pending: InlineRun | null = null;
  const flush = () => {
    if (pending) out.push(pending);
    pending = null;
  };
  for (const node of nodes) {
    if (node.type === NODE.hardBreak) {
      flush();
      out.push('break');
      continue;
    }
    if (node.type !== NODE.text || typeof node.text !== 'string' || !node.text) continue;
    const marks = sortMarks(node.marks ?? []);
    const keys = marks.map(markKey);
    if (pending && pending.keys.length === keys.length && pending.keys.every((key, index) => key === keys[index])) {
      pending.text += node.text;
    } else {
      flush();
      pending = { text: node.text, marks, keys };
    }
  }
  flush();
  return out;
}

function wrapCode(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(1, ...runs.map((run) => run.length + 1)));
  const pad = text.trim() !== '' && (text.startsWith('`') || text.endsWith('`') || text.startsWith(' ') || text.endsWith(' ')) ? ' ' : '';
  return fence + pad + text + pad + fence;
}

function wrapMark(mark: Mark, inner: string, depth: number): string {
  switch (mark.type) {
    case MARK.code:
      return wrapCode(inner);
    case MARK.textStyle: {
      const color = mark.attrs?.color;
      if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) return inner;
      return '<span style="color:' + color.toLowerCase() + '">' + inner + '</span>';
    }
    case MARK.highlight:
      return '<mark>' + inner + '</mark>';
    case MARK.superscript:
      return '<sup>' + inner + '</sup>';
    case MARK.subscript:
      return '<sub>' + inner + '</sub>';
    case MARK.underline:
      return '<u>' + inner + '</u>';
    case MARK.strike:
      return depth === 0 && !inner.includes('~~') ? '~~' + inner + '~~' : '<s>' + inner + '</s>';
    case MARK.italic:
      return depth === 0 && !inner.includes('*') ? '*' + inner + '*' : '<em>' + inner + '</em>';
    case MARK.bold:
      return depth === 0 && !inner.includes('**') ? '**' + inner + '**' : '<strong>' + inner + '</strong>';
    case MARK.link: {
      const href = mark.attrs?.href;
      if (typeof href !== 'string') return inner;
      const title = typeof mark.attrs?.title === 'string' ? mark.attrs.title : null;
      return applyLink(href, title, inner);
    }
    default:
      return inner;
  }
}

function renderRuns(runs: InlineRun[], inherited: Set<string>, depth: number, inTable: boolean): string {
  let out = '';
  let index = 0;
  while (index < runs.length) {
    const run = runs[index];
    const available = run.marks
      .filter((mark) => !inherited.has(markKey(mark)))
      .sort((a, b) => markPriority(a) - markPriority(b));
    const mark = available[0];
    if (!mark) {
      const code = run.marks.some((entry) => entry.type === MARK.code);
      out += code ? run.text : escapeText(run.text, inTable);
      index += 1;
      continue;
    }
    const key = markKey(mark);
    let end = index + 1;
    if (mark.type === MARK.code) {
      // Code spans are literal: never wrap nested markdown inside them.
      while (end < runs.length && runs[end].keys.includes(key)) {
        if (runs[end].keys.some((other) => other !== key && !inherited.has(other))) break;
        end += 1;
      }
    } else {
      while (end < runs.length && runs[end].keys.includes(key)) end += 1;
    }
    const nextInherited = new Set(inherited);
    nextInherited.add(key);
    const inner = renderRuns(runs.slice(index, end), nextInherited, depth + 1, inTable);
    out += wrapMark(mark, inner, depth);
    index = end;
  }
  return out;
}

export interface SerializeInlineOptions { inTable?: boolean; paragraphStart?: boolean }

export function serializeInline(nodes: DocNode[], options: SerializeInlineOptions = {}): string {
  const entries = collectRuns(nodes);
  const inTable = !!options.inTable;
  let out = '';
  let segment: InlineRun[] = [];
  const flush = () => {
    if (!segment.length) return;
    out += renderRuns(segment, new Set(), 0, inTable);
    segment = [];
  };
  for (const entry of entries) {
    if (entry === 'break') {
      flush();
      out += '  \n';
    } else {
      segment.push(entry);
    }
  }
  flush();
  if (options.paragraphStart) out = out.split('\n').map(escapeParagraphStart).join('\n');
  return out;
}

export function inlineText(nodes: DocNode[]): string {
  return nodes.map((node) => (node.type === NODE.text ? node.text ?? '' : node.type === NODE.hardBreak ? ' ' : '')).join('');
}
