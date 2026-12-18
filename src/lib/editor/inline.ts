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

function findClosing(source: string, from: number, delimiter: string): number {
  let index = from;
  while (index < source.length) {
    if (source[index] === '\\') {
      index += 2;
      continue;
    }
    if (source.startsWith(delimiter, index)) return index;
    index += 1;
  }
  return -1;
}

function findMatching(source: string, openIndex: number, open: string, close: string): number {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === '\\') { index += 1; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function parseLink(source: string, start: number): { nodes: DocNode[]; end: number } | { unsupported: string } | null {
  const labelEnd = findMatching(source, start, '[', ']');
  if (labelEnd < 0) return null;
  const next = source[labelEnd + 1];
  if (next === '[') return { unsupported: 'reference links are not editable' };
  if (next !== '(') return null;
  const destEnd = findMatching(source, labelEnd + 1, '(', ')');
  if (destEnd < 0) return null;
  const label = source.slice(start + 1, labelEnd);
  const rawDest = source.slice(labelEnd + 2, destEnd).trim();
  if (!rawDest) return null;
  let href = rawDest;
  let title: string | null = null;
  if (rawDest.startsWith('<') && rawDest.endsWith('>')) {
    href = rawDest.slice(1, -1).trim();
  } else {
    const match = /^(\S+?)(?:\s+["'](.*)["'])?$/.exec(rawDest);
    if (match) {
      href = match[1];
      title = match[2] ?? null;
    }
  }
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
  const close = findClosing(source, start + delimiter.length, delimiter);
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
      const fence = '`'.repeat(run);
      const close = findClosing(source, index + run, fence);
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
  if (/^(#{1,6}\s|>|[-+*]\s|\d+[.)]\s)/.test(text)) return '\\' + text;
  return text;
}

function applyLink(href: string, title: string | null, inner: string): string {
  const safeHref = /\s|[()]/.test(href) ? '<' + href.replace(/>/g, '%3E') + '>' : href;
  return '[' + inner + '](' + safeHref + (title ? ' "' + title.replace(/"/g, '\\"') + '"' : '') + ')';
}

function wrapMarks(text: string, marks: Mark[]): string {
  let out = text;
  const byType = new Map(marks.map((mark) => [mark.type, mark]));
  const code = byType.get(MARK.code);
  if (code) {
    const runs = out.match(/`+/g) ?? [];
    const fence = '`'.repeat(Math.max(1, ...runs.map((run) => run.length + 1)));
    const pad = out.startsWith('`') || out.endsWith('`') || out.startsWith(' ') || out.endsWith(' ') ? ' ' : '';
    out = fence + pad + out + pad + fence;
  }
  const color = byType.get(MARK.textStyle);
  const colorValue = typeof color?.attrs?.color === 'string' && /^#[0-9a-f]{6}$/i.test(color.attrs.color) ? color.attrs.color : null;
  if (colorValue) out = '<span style="color:' + colorValue.toLowerCase() + '">' + out + '</span>';
  if (byType.has(MARK.highlight)) out = '<mark>' + out + '</mark>';
  if (byType.has(MARK.superscript)) out = '<sup>' + out + '</sup>';
  if (byType.has(MARK.subscript)) out = '<sub>' + out + '</sub>';
  if (byType.has(MARK.underline)) out = '<u>' + out + '</u>';
  if (byType.has(MARK.strike)) out = '~~' + out + '~~';
  if (byType.has(MARK.italic)) out = '*' + out + '*';
  if (byType.has(MARK.bold)) out = '**' + out + '**';
  const link = byType.get(MARK.link);
  if (link && typeof link.attrs?.href === 'string') {
    out = applyLink(link.attrs.href, typeof link.attrs.title === 'string' ? link.attrs.title : null, out);
  }
  return out;
}

export interface SerializeInlineOptions { inTable?: boolean; paragraphStart?: boolean }

export function serializeInline(nodes: DocNode[], options: SerializeInlineOptions = {}): string {
  let out = '';
  let pending = '';
  let pendingMarks: Mark[] = [];
  const flush = () => {
    if (!pending) return;
    out += wrapMarks(escapeText(pending, !!options.inTable), pendingMarks);
    pending = '';
  };
  for (const node of nodes) {
    if (node.type === NODE.hardBreak) {
      flush();
      out += '  \n';
      continue;
    }
    if (node.type !== NODE.text || typeof node.text !== 'string') continue;
    const marks = sortMarks(node.marks ?? []);
    if (pending && !sameMarks(pendingMarks, marks)) flush();
    pendingMarks = marks;
    pending += node.text;
  }
  flush();
  if (options.paragraphStart) out = escapeParagraphStart(out);
  return out;
}

export function inlineText(nodes: DocNode[]): string {
  return nodes.map((node) => (node.type === NODE.text ? node.text ?? '' : node.type === NODE.hardBreak ? ' ' : '')).join('');
}
