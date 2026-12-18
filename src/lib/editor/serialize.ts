/*
 * Serialize the editor JSON model back to Markdown/MDX.
 *
 * Top-level blocks that still match the source they were parsed from are
 * emitted from that exact source. Everything else is regenerated in a small,
 * predictable Markdown dialect that the parser reads back identically.
 */
import { NODE, isPristine, type DocNode, type EditorDocument } from './types.ts';
import { serializeInline } from './inline.ts';

function attrString(node: DocNode, key: string): string {
  const value = node.attrs?.[key];
  return typeof value === 'string' ? value : '';
}

function attrNumber(node: DocNode, key: string): number | null {
  const value = node.attrs?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function htmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function indent(text: string, spaces: number): string {
  const prefix = ' '.repeat(spaces);
  return text.split('\n').map((line) => (line ? prefix + line : line)).join('\n');
}

function codeText(node: DocNode): string {
  return (node.content ?? []).map((child) => child.text ?? '').join('');
}

function alignmentPrefix(node: DocNode): string {
  const align = node.attrs?.textAlign;
  if (align !== 'center' && align !== 'right') return '';
  // Starlight/MDX has no paragraph alignment syntax. A hidden HTML comment is
  // valid MDX, renders as nothing on the site, and survives other tooling.
  return '<!-- ad:align=' + align + ' -->\n';
}

export function serializeNode(node: DocNode): string {
  switch (node.type) {
    case NODE.paragraph:
      return alignmentPrefix(node) + serializeInline(node.content ?? [], { paragraphStart: true });
    case NODE.heading: {
      const level = Math.min(6, Math.max(1, attrNumber(node, 'level') ?? 2));
      return alignmentPrefix(node) + '#'.repeat(level) + ' ' + serializeInline(node.content ?? []);
    }
    case NODE.blockquote: {
      const inner = serializeBlocksCanonical(node.content ?? []);
      return inner.split('\n').map((line) => (line ? '> ' + line : '>')).join('\n');
    }
    case NODE.bulletList:
    case NODE.orderedList:
    case NODE.taskList:
      return serializeList(node);
    case NODE.codeBlock:
      return serializeCodeBlock(node);
    case NODE.horizontalRule:
      return '---';
    case NODE.image:
      return serializeImage(node);
    case NODE.table:
      return serializeTable(node);
    case NODE.admonition:
      return serializeAdmonition(node);
    case NODE.mdxBlock:
    case NODE.mdxImport:
      return attrString(node, 'source');
    default:
      return '';
  }
}

export function serializeBlocksCanonical(nodes: DocNode[]): string {
  return nodes
    .map((node) => serializeNode(node))
    .filter((text) => text.length > 0)
    .join('\n\n');
}

function serializeCodeBlock(node: DocNode): string {
  const code = codeText(node);
  const language = attrString(node, 'language').replace(/[^A-Za-z0-9_+#.-]/g, '');
  const meta = attrString(node, 'meta').trim();
  const longest = (code.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  const info = language + (meta ? ' ' + meta : '');
  return fence + info + '\n' + code + (code.endsWith('\n') ? '' : '\n') + fence;
}

function serializeList(node: DocNode): string {
  const items = node.content ?? [];
  const ordered = node.type === NODE.orderedList;
  const task = node.type === NODE.taskList;
  const start = attrNumber(node, 'start') ?? 1;
  return items
    .map((item, index) => {
      let marker = ordered ? String(start + index) + '. ' : '- ';
      if (task) marker = '- [' + (item.attrs?.checked === true ? 'x' : ' ') + '] ';
      return serializeListItem(item, marker);
    })
    .join('\n');
}

function serializeListItem(item: DocNode, marker: string): string {
  const blocks = item.content ?? [];
  const first = blocks[0]?.type === NODE.paragraph ? blocks[0] : null;
  const firstText = first ? serializeInline(first.content ?? []) : '';
  let out = marker + firstText;
  const rest = first ? blocks.slice(1) : blocks;
  const childIndent = /^\d/.test(marker) ? marker.length : 2;
  for (const block of rest) {
    const text = serializeNode(block);
    if (!text) continue;
    const listBlock = block.type === NODE.bulletList || block.type === NODE.orderedList || block.type === NODE.taskList;
    out += (listBlock ? '\n' : '\n\n') + indent(text, childIndent);
  }
  return out;
}

function cellMarkdown(cell: DocNode): string {
  const para = (cell.content ?? []).find((child) => child.type === NODE.paragraph);
  const content = para?.content ?? (cell.content ?? [])[0]?.content ?? [];
  return serializeInline(content, { inTable: true }).replace(/\n/g, ' ');
}

function cellRow(cells: DocNode[], columns: number): string {
  const values: string[] = [];
  for (let column = 0; column < columns; column += 1) {
    values.push(cells[column] ? cellMarkdown(cells[column]) : '');
  }
  return '| ' + values.join(' | ') + ' |';
}

function serializeTable(node: DocNode): string {
  const rows = node.content ?? [];
  if (!rows.length) return '';
  const columns = Math.max(...rows.map((row) => (row.content ?? []).length), 1);
  const header = rows[0];
  const headerCells = header.content ?? [];
  const hasHeader = headerCells.some((cell) => cell.type === NODE.tableHeader);
  const alignments: string[] = [];
  for (let column = 0; column < columns; column += 1) {
    const align = headerCells[column]?.attrs?.textAlign;
    alignments.push(align === 'center' ? ':---:' : align === 'right' ? '---:' : align === 'left' ? ':---' : '---');
  }
  const lines: string[] = [];
  lines.push(hasHeader ? cellRow(headerCells, columns) : '| ' + new Array(columns).fill('').join(' | ') + ' |');
  lines.push('| ' + alignments.join(' | ') + ' |');
  const bodyRows = hasHeader ? rows.slice(1) : rows;
  for (const row of bodyRows) lines.push(cellRow(row.content ?? [], columns));
  return lines.join('\n');
}

function serializeImage(node: DocNode): string {
  const src = attrString(node, 'src');
  if (!src) return '';
  const alt = attrString(node, 'alt');
  const title = attrString(node, 'title');
  const caption = attrString(node, 'caption');
  const rawWidth = attrNumber(node, 'width');
  const width = rawWidth === null ? null : Math.max(1, Math.min(100, Math.round(rawWidth)));
  const rawAlign = attrString(node, 'align');
  const align = rawAlign === 'left' || rawAlign === 'center' || rawAlign === 'right' ? rawAlign : '';
  if (!width && !caption && !align) {
    const target = /\s|[()]/.test(src) ? '<' + src.replace(/>/g, '%3E').replace(/</g, '%3C') + '>' : src;
    const safeTitle = title ? title.replace(/\\/g, '\\\\').replace(/"/g, '\\"') : '';
    return '![' + alt.replace(/[\[\]]/g, '') + '](' + target + (title ? ' "' + safeTitle + '"' : '') + ')';
  }
  // Width, caption and alignment ride in the Markdown title. A build-time rehype
  // plugin turns that into a styled image or <figure> after Astro optimises the
  // file, so the published site still uses Astro's hashed image URLs.
  const meta = ['ad:image'];
  if (width) meta.push('w=' + Math.round(width));
  if (align) meta.push('a=' + align);
  if (title) meta.push('t=' + encodeURIComponent(title));
  if (caption) meta.push('c=' + encodeURIComponent(caption));
  const target = /\s|[()]/.test(src) ? '<' + src.replace(/>/g, '%3E') + '>' : src;
  return '![' + alt.replace(/[\[\]]/g, '') + '](' + target + ' "' + meta.join(' ') + '")';
}

function serializeAdmonition(node: DocNode): string {
  const rawKind = attrString(node, 'kind');
  const kind = ['note', 'tip', 'caution', 'danger'].includes(rawKind) ? rawKind : 'note';
  const title = attrString(node, 'title').replace(/[\[\]\n]/g, ' ').trim();
  const inner = serializeBlocksCanonical(node.content ?? []);
  const open = ':::' + kind + (title ? '[' + title + ']' : '');
  return inner ? open + '\n' + inner + '\n:::' : open + '\n:::';
}

function isEmptyParagraph(node: DocNode): boolean {
  if (node.type !== NODE.paragraph) return false;
  return (node.content ?? []).every((child) => child.type === NODE.text && !child.text);
}

export function serializeBody(doc: EditorDocument): string {
  const blocks = [...(doc.content ?? [])];
  while (blocks.length && isEmptyParagraph(blocks[blocks.length - 1]) && !blocks[blocks.length - 1].attrs?.source) {
    blocks.pop();
  }
  let out = '';
  for (const node of blocks) {
    const gap = typeof node.attrs?.gap === 'string' ? node.attrs.gap : out ? '\n\n' : '';
    const pristine = isPristine(node);
    const text = pristine ? attrString(node, 'source') : serializeNode(node);
    if (!text && !node.attrs?.source) continue;
    out += gap + text;
  }
  const result = out + (typeof doc.attrs?.trailing === 'string' ? doc.attrs.trailing : '');
  if (doc.attrs?.eol === 'crlf') return result.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  return result;
}
