/*
 * MDX/Markdown body parser.
 *
 * Converts the document body into the editor JSON model. It recognises the
 * subset the console can edit visually and treats everything else (JSX blocks,
 * components, expressions, imports) as opaque MDX nodes whose original source
 * is kept verbatim. Nothing is ever dropped.
 *
 * Parsing is line based and records the exact source slice and the whitespace
 * before each top-level block, so a save can rebuild an untouched file
 * byte-for-byte.
 */
import {
  NODE,
  signatureOf,
  type AdmonitionKind,
  type DocNode,
  type EditorDocument,
  type Eol,
} from './types.ts';
import { parseInline } from './inline.ts';

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'dt', 'dd',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'header', 'hr', 'iframe', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
  'video', 'audio', 'canvas', 'svg', 'script', 'style', 'img',
]);

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const DIRECTIVE_OPEN_RE = /^ {0,3}:::([A-Za-z][\w-]*)(?:\[(.*?)\])?\s*$/;
const DIRECTIVE_CLOSE_RE = /^ {0,3}:::\s*$/;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BULLET_RE = /^( {0,3})([-+*])([ \t]+)(.*)$/;
const ORDERED_RE = /^( {0,3})(\d{1,9})([.)])([ \t]+)(.*)$/;
const QUOTE_RE = /^ {0,3}>/;
const IMPORT_EXPORT_RE = /^ {0,3}(?:import|export)\b/;
const MD_IMAGE_RE = /^ {0,3}!\[([^\]]*)\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'))?\s*\)\s*$/;
const HTML_IMG_RE = /^ {0,3}<img\b([^>]*)\/?>\s*$/i;
const FIGURE_RE = /^ {0,3}<figure\b[^>]*class=["'][^"']*vw-figure/i;
const ALIGN_RE = /^ {0,3}<!--\s*ad:align=(left|center|right)\s*-->\s*$/;

const ADMONITION_KINDS: AdmonitionKind[] = ['note', 'tip', 'caution', 'danger'];

export function isBlankLine(line: string): boolean {
  return /^\s*$/.test(line);
}

export function indentOf(line: string): number {
  const match = /^ */.exec(line);
  return match ? match[0].length : 0;
}

export function stripIndent(line: string, count: number): string {
  let index = 0;
  while (index < count && line[index] === ' ') index += 1;
  return line.slice(index);
}

function splitLines(body: string): { lines: string[]; offsets: number[] } {
  const lines = body.split('\n');
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  return { lines, offsets };
}

function parseHtmlAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function widthFromAttrs(attrs: Record<string, string>): number | null {
  const style = attrs.style || '';
  const styleWidth = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)%/i.exec(style);
  if (styleWidth) return Math.max(1, Math.min(100, Math.round(Number(styleWidth[1]))));
  const width = attrs.width || '';
  const parsed = /^(\d+(?:\.\d+)?)%?$/.exec(width.trim());
  if (parsed) return Math.max(1, Math.min(100, Math.round(Number(parsed[1]))));
  return null;
}

function decodeHtmlText(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function imageAlign(value: unknown): 'left' | 'center' | 'right' | null {
  return value === 'left' || value === 'center' || value === 'right' ? value : null;
}

function imageNode(attrs: Record<string, string>, caption: string | null): DocNode | null {
  const src = attrs.src || '';
  if (!src) return null;
  const align = imageAlign(attrs.align ?? attrs['data-align']);
  return {
    type: NODE.image,
    attrs: {
      src: decodeHtmlText(src),
      alt: attrs.alt === undefined ? null : decodeHtmlText(attrs.alt),
      title: attrs.title === undefined ? null : decodeHtmlText(attrs.title),
      width: widthFromAttrs(attrs),
      caption: caption ? decodeHtmlText(caption) : null,
      ...(align ? { align } : {}),
    },
  };
}

function decodeUri(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

function imageMetaValue(body: string, key: string): string | null {
  const re = new RegExp('(?:^|[;\\s])' + key + '=([\\s\\S]*?)(?=$|[;\\s](?:w|a|t|c)=)', 'i');
  const match = re.exec(body);
  return match ? match[1] : null;
}

function parseImageTitle(value: string): {
  title: string | null;
  width: number | null;
  caption: string | null;
  align: 'left' | 'center' | 'right' | null;
} {
  const raw = value || '';
  if (raw !== 'ad:image' && !raw.startsWith('ad:image ')) {
    return { title: raw || null, width: null, caption: null, align: null };
  }
  const body = raw === 'ad:image' ? '' : raw.slice('ad:image '.length);
  const widthMatch = /(?:^|[;\s])w=(\d+(?:\.\d+)?)/.exec(body);
  const captionValue = imageMetaValue(body, 'c');
  const titleValue = imageMetaValue(body, 't');
  const alignMatch = /(?:^|[;\s])a=(left|center|right)(?=$|[;\s])/i.exec(body);
  return {
    title: titleValue !== null ? decodeUri(titleValue).trim() || null : null,
    width: widthMatch ? Math.max(1, Math.min(100, Math.round(Number(widthMatch[1])))) : null,
    caption: captionValue !== null ? decodeUri(captionValue).trim() || null : null,
    align: imageAlign(alignMatch?.[1]?.toLowerCase()),
  };
}

function unescapeImageTitle(value: string): string {
  return value.replace(/\\(["'\\])/g, '$1');
}

function parseMarkdownImage(line: string): DocNode | null {
  const match = MD_IMAGE_RE.exec(line.trim());
  if (!match) return null;
  let src = match[2].trim();
  if (src.startsWith('<') && src.endsWith('>')) src = src.slice(1, -1).trim();
  const rawTitle = match[3] ?? match[4] ?? '';
  const meta = parseImageTitle(unescapeImageTitle(rawTitle));
  return {
    type: NODE.image,
    attrs: {
      src,
      alt: match[1] || null,
      title: meta.title,
      width: meta.width,
      caption: meta.caption,
      ...(meta.align ? { align: meta.align } : {}),
    },
  };
}

function startsNewBlock(lines: string[], index: number): boolean {
  const line = lines[index];
  if (isBlankLine(line)) return true;
  if (FENCE_RE.test(line) || DIRECTIVE_OPEN_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line)) return true;
  if (BULLET_RE.test(line) || ORDERED_RE.test(line) || QUOTE_RE.test(line)) return true;
  if (IMPORT_EXPORT_RE.test(line)) return true;
  if (MD_IMAGE_RE.test(line.trim()) || HTML_IMG_RE.test(line) || FIGURE_RE.test(line)) return true;
  if (/^ {0,3}\{/.test(line)) return true;
  if (ALIGN_RE.test(line)) return true;
  if (isHtmlBlockStart(line)) return true;
  if (index + 1 < lines.length && looksLikeTable(line, lines[index + 1])) return true;
  return false;
}

function isHtmlBlockStart(line: string): boolean {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('<!--')) return true;
  if (trimmed.startsWith('<>')) return true;
  const match = /^<([A-Za-z][A-Za-z0-9.:-]*)/.exec(trimmed);
  if (!match) return false;
  const tag = match[1];
  if (tag.includes(':')) return false;
  if (BLOCK_TAGS.has(tag.toLowerCase())) return true;
  return /^[A-Z]/.test(tag);
}

function looksLikeTable(header: string, delimiter: string): boolean {
  if (!header.includes('|') || !delimiter.includes('-')) return false;
  const cells = splitTableRow(delimiter);
  if (cells.length < 1) return false;
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  let escaped = false;
  for (const ch of row) {
    if (escaped) { current += ch; escaped = false; continue; }
    if (ch === '\\') { current += ch; escaped = true; continue; }
    if (ch === '|') { cells.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function alignmentOf(cell: string): 'left' | 'center' | 'right' | null {
  const t = cell.trim();
  if (t.startsWith(':') && t.endsWith(':')) return 'center';
  if (t.startsWith(':')) return 'left';
  if (t.endsWith(':')) return 'right';
  return null;
}

function makeParagraph(content: DocNode[] = []): DocNode {
  return content.length ? { type: NODE.paragraph, content } : { type: NODE.paragraph };
}

function ensureParagraphFirst(blocks: DocNode[]): DocNode[] {
  if (!blocks.length) return [makeParagraph()];
  if (blocks[0].type !== NODE.paragraph) return [makeParagraph(), ...blocks];
  return blocks;
}

class BodyParser {
  private readonly body: string;
  private readonly eol: Eol;
  private readonly lines: string[];
  private readonly offsets: number[];
  private readonly provenance: boolean;

  constructor(body: string, eol: Eol = 'lf', provenance = true) {
    this.body = body;
    this.eol = eol;
    const split = splitLines(body);
    this.lines = split.lines;
    this.offsets = split.offsets;
    this.provenance = provenance;
  }

  parse(): EditorDocument {
    const blocks: DocNode[] = [];
    let lastEnd = 0;
    let pos = 0;
    while (pos < this.lines.length) {
      pos = this.nextContent(pos);
      if (pos < 0) break;
      const parsed = this.parseBlock(pos);
      if (!parsed || parsed.end <= pos) break;
      const endLine = parsed.end - 1;
      if (this.provenance) {
        const endOffset = this.offsets[endLine] + this.lines[endLine].length;
        const gap = this.body.slice(lastEnd, this.offsets[pos]);
        const source = this.body.slice(this.offsets[pos], endOffset);
        parsed.node.attrs = { ...(parsed.node.attrs ?? {}), gap, source };
        parsed.node.attrs.sig = signatureOf(parsed.node);
        lastEnd = endOffset;
      }
      blocks.push(parsed.node);
      pos = parsed.end;
    }
    if (!blocks.length) blocks.push(makeParagraph());
    return { type: 'doc', attrs: { trailing: this.provenance ? this.body.slice(lastEnd) : '', eol: this.eol }, content: blocks };
  }

  fragment(text: string): DocNode[] {
    const parser = new BodyParser(text, this.eol, false);
    return parser.parse().content;
  }

  private nextContent(pos: number): number {
    let index = pos;
    while (index < this.lines.length && isBlankLine(this.lines[index])) index += 1;
    return index >= this.lines.length ? -1 : index;
  }

  private parseBlock(start: number): { node: DocNode; end: number } | null {
    const line = this.lines[start];
    const alignment = ALIGN_RE.exec(line);
    if (alignment) {
      const target = start + 1;
      if (target < this.lines.length && !isBlankLine(this.lines[target])) {
        const next = this.parseBlock(target);
        if (next && (next.node.type === NODE.paragraph || next.node.type === NODE.heading)) {
          next.node.attrs = { ...(next.node.attrs ?? {}), textAlign: alignment[1] === 'left' ? null : alignment[1] };
          return { node: next.node, end: next.end };
        }
      }
      return this.rawBlock(start, line, 'html', start + 1);
    }
    const fence = FENCE_RE.exec(line);
    if (fence) return this.parseFence(start, fence);
    const directive = DIRECTIVE_OPEN_RE.exec(line);
    if (directive) return this.parseDirective(start, directive);
    const heading = HEADING_RE.exec(line);
    if (heading) return this.parseHeading(start, heading);
    if (HR_RE.test(line)) return { node: { type: NODE.horizontalRule }, end: start + 1 };
    if (start + 1 < this.lines.length && looksLikeTable(line, this.lines[start + 1])) {
      const table = this.parseTable(start);
      if (table) return table;
    }
    if (BULLET_RE.test(line) || ORDERED_RE.test(line)) return this.parseList(start);
    if (QUOTE_RE.test(line)) return this.parseBlockquote(start);
    if (IMPORT_EXPORT_RE.test(line)) return this.parseImport(start);
    if (FIGURE_RE.test(line)) return this.parseFigure(start);
    const markdownImage = parseMarkdownImage(line);
    if (markdownImage) return { node: markdownImage, end: start + 1 };
    const htmlImage = HTML_IMG_RE.exec(line);
    if (htmlImage) {
      const node = imageNode(parseHtmlAttrs(htmlImage[1]), null);
      if (node) return { node, end: start + 1 };
    }
    if (/^ {0,3}\{/.test(line)) return this.parseExpressionBlock(start);
    if (isHtmlBlockStart(line)) return this.parseHtmlBlock(start);
    return this.parseParagraph(start);
  }

  private parseFence(start: number, match: RegExpExecArray): { node: DocNode; end: number } {
    const marker = match[2][0];
    const length = match[2].length;
    const info = match[3].trim();
    let end = this.lines.length;
    let closed = false;
    for (let index = start + 1; index < this.lines.length; index += 1) {
      const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(this.lines[index]);
      if (closing && closing[1][0] === marker && closing[1].length >= length) { end = index + 1; closed = true; break; }
    }
    const code = this.lines.slice(start + 1, closed ? end - 1 : end).join('\n');
    let language: string | null = null;
    let meta: string | null = null;
    let rest = info;
    if (rest.startsWith('{') && rest.endsWith('}')) rest = rest.slice(1, -1).trim();
    if (rest) {
      const firstMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
      if (firstMatch) {
        let first = firstMatch[1];
        if (first.startsWith('language=')) first = first.slice('language='.length);
        language = first || null;
        meta = firstMatch[2]?.trim() || null;
      }
    }
    return {
      node: {
        type: NODE.codeBlock,
        attrs: { language, meta },
        content: code ? [{ type: NODE.text, text: code }] : [],
      },
      end,
    };
  }

  private parseHeading(start: number, match: RegExpExecArray): { node: DocNode; end: number } {
    const level = match[1].length;
    const source = this.lines[start];
    const inline = parseInline(match[2].trim());
    if (inline.unsupported) return this.rawBlock(start, source, 'jsx');
    return {
      node: { type: NODE.heading, attrs: { level, textAlign: null }, content: inline.content },
      end: start + 1,
    };
  }

  private parseDirective(start: number, match: RegExpExecArray): { node: DocNode; end: number } {
    const kind = match[1].toLowerCase();
    const title = (match[2] || '').trim() || null;
    let depth = 0;
    let end = -1;
    for (let index = start + 1; index < this.lines.length; index += 1) {
      const line = this.lines[index];
      if (DIRECTIVE_CLOSE_RE.test(line)) {
        if (depth === 0) { end = index + 1; break; }
        depth -= 1;
        continue;
      }
      if (DIRECTIVE_OPEN_RE.test(line)) depth += 1;
    }
    if (end < 0) {
      return this.rawBlock(start, this.lines.slice(start).join('\n'), 'directive');
    }
    if (!ADMONITION_KINDS.includes(kind as AdmonitionKind)) return this.rawBlock(start, this.lines.slice(start, end).join('\n'), 'directive', end);
    const inner = this.lines.slice(start + 1, end - 1).join('\n');
    return {
      node: {
        type: NODE.admonition,
        attrs: { kind, title },
        content: ensureParagraphFirst(this.fragment(inner)),
      },
      end,
    };
  }

  private parseTable(start: number): { node: DocNode; end: number } | null {
    const headerRaw = this.lines[start];
    const delimiterRaw = this.lines[start + 1];
    const delimiterCells = splitTableRow(delimiterRaw);
    if (!delimiterCells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()))) return null;
    const rowsRaw: string[][] = [splitTableRow(headerRaw)];
    let end = start + 2;
    while (end < this.lines.length) {
      const line = this.lines[end];
      if (isBlankLine(line) || !line.includes('|')) break;
      if (FENCE_RE.test(line) || HEADING_RE.test(line) || QUOTE_RE.test(line) || BULLET_RE.test(line)) break;
      rowsRaw.push(splitTableRow(line));
      end += 1;
    }
    const columns = Math.max(delimiterCells.length, ...rowsRaw.map((row) => row.length));
    const alignments: Array<'left' | 'center' | 'right' | null> = [];
    for (let column = 0; column < columns; column += 1) {
      alignments.push(alignmentOf(delimiterCells[column] || '---'));
    }
    const rows: DocNode[] = [];
    for (let rowIndex = 0; rowIndex < rowsRaw.length; rowIndex += 1) {
      const cells: DocNode[] = [];
      for (let column = 0; column < columns; column += 1) {
        const cellSource = rowsRaw[rowIndex][column] ?? '';
        const inline = parseInline(cellSource);
        if (inline.unsupported) {
          return this.rawBlock(start, this.lines.slice(start, end).join('\n'), 'jsx', end);
        }
        const attrs = { colspan: 1, rowspan: 1, colwidth: null, textAlign: alignments[column] };
        const type = rowIndex === 0 ? NODE.tableHeader : NODE.tableCell;
        cells.push({ type, attrs, content: [makeParagraph(inline.content)] });
      }
      rows.push({ type: NODE.tableRow, content: cells });
    }
    return { node: { type: NODE.table, content: rows }, end };
  }
  private parseList(start: number): { node: DocNode; end: number } {
    const first = this.markerAt(this.lines[start]);
    if (!first) return this.parseParagraph(start);
    const items: Array<{ checked: boolean | null; blocks: DocNode[] }> = [];
    let cursor = start;
    let lastLine = start;
    while (cursor < this.lines.length) {
      const marker = this.markerAt(this.lines[cursor]);
      if (!marker || marker.indent !== first.indent || marker.ordered !== first.ordered) break;
      let content = marker.content;
      let checked: boolean | null = null;
      if (!marker.ordered) {
        const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
        if (task) { checked = task[1].toLowerCase() === 'x'; content = task[2]; }
      }
      const contentIndent = marker.indent + marker.token.length + marker.spacing;
      const itemLines: string[] = [content];
      lastLine = cursor;
      cursor += 1;
      while (cursor < this.lines.length) {
        const line = this.lines[cursor];
        if (isBlankLine(line)) {
          let look = cursor + 1;
          while (look < this.lines.length && isBlankLine(this.lines[look])) look += 1;
          if (look >= this.lines.length) { cursor = look; break; }
          if (indentOf(this.lines[look]) <= first.indent) { cursor = look; break; }
          itemLines.push('');
          cursor += 1;
          continue;
        }
        const next = this.markerAt(line);
        if (next && next.indent === first.indent) break;
        const indent = indentOf(line);
        if (indent <= first.indent) {
          if (startsNewBlock(this.lines, cursor)) break;
          itemLines.push(line.trim());
          lastLine = cursor;
          cursor += 1;
          continue;
        }
        itemLines.push(stripIndent(line, Math.min(indent, contentIndent)));
        lastLine = cursor;
        cursor += 1;
      }
      while (itemLines.length > 1 && itemLines[itemLines.length - 1] === '') itemLines.pop();
      items.push({ checked, blocks: ensureParagraphFirst(this.fragment(itemLines.join('\n'))) });
    }
    if (!items.length) return this.parseParagraph(start);
    const task = items.some((item) => item.checked !== null);
    if (task) {
      return {
        node: {
          type: NODE.taskList,
          content: items.map((item) => ({
            type: NODE.taskItem,
            attrs: { checked: item.checked === true },
            content: item.blocks,
          })),
        },
        end: lastLine + 1,
      };
    }
    if (first.ordered) {
      return {
        node: { type: NODE.orderedList, attrs: { start: first.start ?? 1 }, content: items.map((item) => ({ type: NODE.listItem, content: item.blocks })) },
        end: lastLine + 1,
      };
    }
    return {
      node: { type: NODE.bulletList, content: items.map((item) => ({ type: NODE.listItem, content: item.blocks })) },
      end: lastLine + 1,
    };
  }

  private markerAt(line: string): { indent: number; ordered: boolean; token: string; spacing: number; content: string; start: number | null } | null {
    const ordered = ORDERED_RE.exec(line);
    if (ordered) {
      return {
        indent: ordered[1].length,
        ordered: true,
        token: ordered[2] + ordered[3],
        spacing: ordered[4].length,
        content: ordered[5],
        start: Number(ordered[2]),
      };
    }
    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      return {
        indent: bullet[1].length,
        ordered: false,
        token: bullet[2],
        spacing: bullet[3].length,
        content: bullet[4],
        start: null,
      };
    }
    return null;
  }

  private parseBlockquote(start: number): { node: DocNode; end: number } {
    const inner: string[] = [];
    let end = start;
    while (end < this.lines.length) {
      const line = this.lines[end];
      if (QUOTE_RE.test(line)) {
        inner.push(line.replace(/^ {0,3}> ?/, ''));
        end += 1;
        continue;
      }
      if (isBlankLine(line) && end + 1 < this.lines.length && QUOTE_RE.test(this.lines[end + 1])) {
        inner.push('');
        end += 1;
        continue;
      }
      break;
    }
    return {
      node: { type: NODE.blockquote, content: ensureParagraphFirst(this.fragment(inner.join('\n'))) },
      end: Math.max(end, start + 1),
    };
  }

  private parseImport(start: number): { node: DocNode; end: number } {
    let end = start + 1;
    let depth = this.braceDelta(this.lines[start]);
    while (depth > 0 && end < this.lines.length) {
      depth += this.braceDelta(this.lines[end]);
      end += 1;
    }
    const source = this.lines.slice(start, end).join('\n');
    return { node: { type: NODE.mdxImport, attrs: { source } }, end };
  }

  private braceDelta(text: string): number {
    let delta = 0;
    let quote: string | null = null;
    for (let index = 0; index < text.length; index += 1) {
      const ch = text[index];
      if (quote) {
        if (ch === '\\') index += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '/' && text[index + 1] === '/') break;
      if (ch === '{') delta += 1;
      else if (ch === '}') delta -= 1;
    }
    return delta;
  }

  private parseFigure(start: number): { node: DocNode; end: number } {
    const scanned = this.scanHtmlBlock(start);
    const endLine = scanned.endLine;
    const end = endLine + 1;
    const source = this.lines.slice(start, end).join('\n');
    const img = /<img\b([\s\S]*?)\/?>/i.exec(source);
    if (!img) return this.rawBlock(start, source, 'html', end);
    const captionMatch = /<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i.exec(source);
    const caption = captionMatch ? captionMatch[1].replace(/<[^>]*>/g, '').trim() : '';
    const node = imageNode(parseHtmlAttrs(img[1]), caption || null);
    if (!node) return this.rawBlock(start, source, 'html', end);
    return { node, end };
  }

  private parseExpressionBlock(start: number): { node: DocNode; end: number } {
    const source = this.lines.slice(start).join('\n');
    const braceStart = source.indexOf('{');
    const close = braceStart < 0 ? -1 : skipBraces(source, braceStart);
    const endLine = close < 0 ? this.lines.length - 1 : start + lineOf(source, close);
    const end = endLine + 1;
    const raw = this.lines.slice(start, end).join('\n');
    return { node: { type: NODE.mdxBlock, attrs: { source: raw, kind: 'expression', label: raw.split('\n')[0].slice(0, 90) } }, end };
  }

  private parseHtmlBlock(start: number): { node: DocNode; end: number } {
    const scanned = this.scanHtmlBlock(start);
    const end = scanned.endLine + 1;
    const source = this.lines.slice(start, end).join('\n');
    const tag = /^\s*<([A-Za-z][A-Za-z0-9.:-]*)/.exec(source);
    const isComponent = !!tag && /^[A-Z]/.test(tag[1]);
    return {
      node: {
        type: NODE.mdxBlock,
        attrs: { source, kind: isComponent ? 'jsx' : 'html', label: source.split('\n')[0].slice(0, 90) },
      },
      end,
    };
  }

  private scanHtmlBlock(start: number): { endLine: number; balanced: boolean } {
    const source = this.lines.slice(start).join('\n');
    const trimmed = source.trimStart();
    if (trimmed.startsWith('<!--')) {
      const open = source.indexOf('<!--');
      const close = source.indexOf('-->', open + 4);
      if (close >= 0) return { endLine: start + lineOf(source, close + 3), balanced: true };
      return { endLine: this.lines.length - 1, balanced: false };
    }
    let depth = 0;
    let started = false;
    let index = 0;
    while (index < source.length) {
      if (source.startsWith('<!--', index)) {
        const close = source.indexOf('-->', index + 4);
        if (close < 0) break;
        index = close + 3;
        continue;
      }
      if (source[index] === '{') {
        const close = skipBraces(source, index);
        if (close < 0) break;
        index = close + 1;
        continue;
      }
      if (source[index] === '<') {
        if (source[index + 1] === '/') {
          const close = findTagEnd(source, index + 2);
          if (close < 0) break;
          depth -= 1;
          index = close + 1;
          if (started && depth <= 0) return { endLine: start + lineOf(source, index - 1), balanced: true };
          continue;
        }
        const close = findTagEnd(source, index + 1);
        if (close < 0) break;
        const tagText = source.slice(index, close + 1);
        const selfClosing = /\/\s*>$/.test(tagText) || /^<\s*(br|hr|img|input|meta|link|source)\b/i.test(tagText);
        if (!selfClosing) depth += 1;
        started = true;
        index = close + 1;
        if (selfClosing && depth === 0) return { endLine: start + lineOf(source, index - 1), balanced: true };
        continue;
      }
      index += 1;
    }
    return { endLine: this.lines.length - 1, balanced: false };
  }

  private parseParagraph(start: number): { node: DocNode; end: number } {
    let end = start + 1;
    while (end < this.lines.length) {
      if (isBlankLine(this.lines[end])) break;
      if (startsNewBlock(this.lines, end)) break;
      end += 1;
    }
    const source = this.lines.slice(start, end).join('\n');
    const inline = parseInline(source);
    if (inline.unsupported) {
      const kind = /[<{]/.test(source) ? 'jsx' : 'unknown';
      return this.rawBlock(start, source, kind, end);
    }
    return { node: { type: NODE.paragraph, attrs: { textAlign: null }, content: inline.content }, end };
  }

  private rawBlock(start: number, source: string, kind: string, endOverride?: number): { node: DocNode; end: number } {
    const end = endOverride ?? start + Math.max(1, source.split('\n').length);
    return {
      node: {
        type: NODE.mdxBlock,
        attrs: { source, kind, label: source.split('\n')[0].slice(0, 90) },
      },
      end,
    };
  }
}

function skipBraces(source: string, start: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = start; index < source.length; index += 1) {
    const ch = source[index];
    if (quote) {
      if (ch === '\\') { index += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function findTagEnd(source: string, from: number): number {
  let quote: string | null = null;
  let brace = 0;
  for (let index = from; index < source.length; index += 1) {
    const ch = source[index];
    if (quote) {
      if (ch === '\\') { index += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (brace > 0) {
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '{') brace += 1;
      else if (ch === '}') brace -= 1;
      continue;
    }
    if (ch === '{') { brace += 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '>') return index;
  }
  return -1;
}

function lineOf(source: string, offset: number): number {
  let line = 0;
  for (let index = 0; index < offset && index < source.length; index += 1) {
    if (source[index] === '\n') line += 1;
  }
  return line;
}

export function parseBody(body: string, eol: Eol = 'lf'): EditorDocument {
  return new BodyParser(body.replace(/\r\n/g, '\n'), eol).parse();
}

export function parseBodyFragment(body: string, eol: Eol = 'lf'): DocNode[] {
  return new BodyParser(body.replace(/\r\n/g, '\n'), eol, false).parse().content;
}