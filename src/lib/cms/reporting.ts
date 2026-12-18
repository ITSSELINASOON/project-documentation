/*
 * Reports and exports for the documentation CMS (Phase 11).
 *
 * Pure, dependency-free generators:
 * - CSV (RFC 4180 escaping, formula-injection neutralised for string cells)
 * - Excel 2003 SpreadsheetML XML (.xls compatible workbook, strings only,
 *   never formulas, numbers as Number cells, null as an empty cell)
 * - Minimal PDF 1.4 (Helvetica/Courier built-in fonts, text wrapped, table
 *   rows in monospaced columns, byte-accurate xref offsets, ASCII-safe text)
 * - Printable HTML (all text escaped, inline CSS for browser print-to-PDF)
 *
 * The report builders take plain structural inputs so they do not depend on
 * other in-progress CMS modules; buildContentPerformanceReport consumes the
 * ContentPerformanceRow shape from analytics.ts.
 */
import type { ContentPerformanceRow } from './analytics.ts';
import type { AnalyticsProviderId, AnalyticsSnapshot } from './models.ts';

export interface ReportTable {
  title: string;
  columns: string[];
  rows: Array<Array<string | number | null>>;
}

export interface ReportDocument {
  title: string;
  generatedAt: string;
  subtitle?: string;
  tables: ReportTable[];
  notes?: string[];
}

type CellValue = string | number | null | undefined;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Normalize an arbitrary runtime cell into string | finite number | null. */
function normalizeCell(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (isFiniteNumber(value)) return value;
  if (typeof value === 'number') return null; // NaN / Infinity are not reportable values
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

/* -------------------------------------------------------------------- CSV */

function csvCell(value: CellValue): string {
  const cell = normalizeCell(value);
  if (cell === null) return '';
  let text = typeof cell === 'number' ? String(cell) : cell;
  if (typeof cell === 'string' && /^[=+\-@\t\r]/.test(text)) {
    // Neutralise spreadsheet formula injection: text cells are never formulas.
    text = "'" + text;
  }
  if (/[",\r\n]/.test(text)) {
    return '"' + text.replace(/"/g, '""') + '"';
  }
  return text;
}

function csvRow(cells: ReadonlyArray<CellValue>): string {
  return cells.map((cell) => csvCell(cell)).join(',');
}

/** RFC 4180 CSV for one table (CRLF line endings, no BOM). */
export function tableToCsv(table: ReportTable): string {
  const lines: string[] = [];
  lines.push(csvRow(Array.isArray(table.columns) ? table.columns : []));
  for (const row of Array.isArray(table.rows) ? table.rows : []) {
    lines.push(csvRow(Array.isArray(row) ? row : []));
  }
  return lines.join('\r\n') + '\r\n';
}

function isReportTable(value: unknown): value is ReportTable {
  return typeof value === 'object' && value !== null && Array.isArray((value as ReportTable).columns) && !Array.isArray((value as { tables?: unknown }).tables);
}

/**
 * CSV for a table or a whole report. A multi-table report becomes one CSV
 * with each table introduced by a one-cell row containing the table title and
 * separated by a blank line.
 */
export function reportToCsv(input: ReportDocument | ReportTable): string {
  if (isReportTable(input)) return tableToCsv(input);
  const tables = Array.isArray(input.tables) ? input.tables : [];
  const blocks = tables.map((table) => csvRow([table.title]) + '\r\n' + tableToCsv(table));
  return blocks.join('\r\n');
}

function slugify(value: string): string {
  const slug = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug || 'report';
}

function uniqueName(base: string, used: Set<string>, extension = ''): string {
  let candidate = base + extension;
  let counter = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = base + '-' + counter + extension;
    counter += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/** One CSV file per table, with deterministic unique filenames derived from report and table titles. */
export function reportToCsvFiles(report: ReportDocument): Array<{ filename: string; content: string }> {
  const used = new Set<string>();
  const reportSlug = slugify(report.title || 'report');
  return (Array.isArray(report.tables) ? report.tables : []).map((table, index) => {
    const tableSlug = slugify(table.title || 'table-' + (index + 1));
    const filename = uniqueName(reportSlug + '-' + tableSlug, used, '.csv');
    return { filename, content: tableToCsv(table) };
  });
}

/* ------------------------------------------------------------- Excel XML */

function stripXmlControls(value: string): string {
  // XML 1.0 allows tab, LF and CR; everything else below U+0020 is invalid.
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

function escapeXml(value: string): string {
  return stripXmlControls(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function worksheetName(title: string, index: number, used: Set<string>): string {
  const cleaned = stripXmlControls(typeof title === 'string' ? title : '')
    .replace(/[\\/:*?[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^'+|'+$/g, '')
    .trim();
  const base = (cleaned || 'Sheet ' + (index + 1)).slice(0, 31).trim() || 'Sheet ' + (index + 1);
  let candidate = base;
  let counter = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ' (' + counter + ')';
    candidate = base.slice(0, Math.max(0, 31 - suffix.length)).trimEnd() + suffix;
    counter += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function excelRow(cells: ReadonlyArray<CellValue>, header: boolean): string {
  const style = header ? ' ss:StyleID="Header"' : '';
  const rendered = cells.map((raw) => {
    const cell = normalizeCell(raw);
    if (cell === null) return '<Cell/>';
    if (typeof cell === 'number') return '<Cell><Data ss:Type="Number">' + String(cell) + '</Data></Cell>';
    const preserve = /^\s|\s$/.test(cell) ? ' xml:space="preserve"' : '';
    // Strings are always emitted as String cells, never formulas (no ss:Formula attribute).
    return '<Cell><Data ss:Type="String"' + preserve + '>' + escapeXml(cell) + '</Data></Cell>';
  });
  return '<Row' + style + '>' + rendered.join('') + '</Row>';
}

function worksheetXml(table: ReportTable, name: string): string {
  const columns = Array.isArray(table.columns) ? table.columns : [];
  const rows = Array.isArray(table.rows) ? table.rows : [];
  const lines: string[] = [];
  lines.push('<Worksheet ss:Name="' + escapeXml(name) + '">');
  lines.push('<Table>');
  if (columns.length > 0) lines.push(' ' + excelRow(columns, true));
  for (const row of rows) {
    lines.push(' ' + excelRow(Array.isArray(row) ? row : [], false));
  }
  lines.push('</Table>');
  lines.push('</Worksheet>');
  return lines.join('\n');
}

function buildWorkbook(sheets: Array<{ table: ReportTable; name: string }>): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<?mso-application progid="Excel.Sheet"?>',
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"',
    ' xmlns:o="urn:schemas-microsoft-com:office:office"',
    ' xmlns:x="urn:schemas-microsoft-com:office:excel"',
    ' xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"',
    ' xmlns:html="http://www.w3.org/TR/REC-html40">',
    '<Styles>',
    '<Style ss:ID="Default" ss:Name="Normal"><Alignment ss:Vertical="Top"/><Font ss:FontName="Calibri" ss:Size="11"/></Style>',
    '<Style ss:ID="Header"><Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1"/></Style>',
    '</Styles>',
  ];
  for (const sheet of sheets) parts.push(worksheetXml(sheet.table, sheet.name));
  parts.push('</Workbook>');
  return parts.join('\n') + '\n';
}

/** SpreadsheetML 2003 workbook containing a single worksheet for the table. */
export function tableToExcelXml(table: ReportTable): string {
  const used = new Set<string>();
  return buildWorkbook([{ table, name: worksheetName(table.title || 'Sheet 1', 0, used) }]);
}

/** SpreadsheetML 2003 workbook with one worksheet per table. */
export function reportToExcelXml(report: ReportDocument): string {
  const tables = Array.isArray(report.tables) ? report.tables : [];
  const used = new Set<string>();
  if (tables.length === 0) {
    return buildWorkbook([{ table: { title: 'Report', columns: [], rows: [] }, name: worksheetName('Report', 0, used) }]);
  }
  return buildWorkbook(tables.map((table, index) => ({ table, name: worksheetName(table.title, index, used) })));
}

/* -------------------------------------------------------------- printable HTML */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const REPORT_HTML_CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; padding: 32px; background: #f5f6f4; color: #14181a; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main.report { max-width: 1040px; margin: 0 auto; background: #ffffff; border: 1px solid #d9dedb; border-radius: 12px; padding: 32px 36px; }
header.report-header { border-bottom: 2px solid #14181a; padding-bottom: 16px; margin-bottom: 24px; }
header.report-header h1 { margin: 0 0 6px; font-size: 26px; line-height: 1.2; }
.report-meta { margin: 0; color: #555f5b; font-size: 12px; }
.report-subtitle { margin: 10px 0 0; font-size: 15px; color: #2f3835; }
section.report-table { margin: 0 0 26px; break-inside: avoid-page; }
section.report-table h2 { margin: 0 0 8px; font-size: 16px; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
caption { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
th, td { border: 1px solid #cfd6d2; padding: 6px 9px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { background: #eef2ef; font-weight: 600; }
tbody tr:nth-child(even) td { background: #fafbfa; }
td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.report-notes { margin-top: 28px; border-top: 1px solid #cfd6d2; padding-top: 14px; }
.report-notes h2 { margin: 0 0 8px; font-size: 15px; }
.report-notes ul { margin: 0; padding-left: 20px; color: #3c4542; font-size: 12px; }
.report-notes li { margin: 0 0 4px; }
footer.report-footer { margin-top: 24px; color: #6a7571; font-size: 11px; }
@media print {
  body { background: #ffffff; padding: 0; }
  main.report { max-width: none; border: 0; border-radius: 0; padding: 0; }
  .table-wrap { overflow: visible; }
  section.report-table { break-inside: auto; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
}
`.trim();

/** Safe printable HTML report with inline CSS (escaped text, no scripts). */
export function reportToHtml(report: ReportDocument): string {
  const tables = Array.isArray(report.tables) ? report.tables : [];
  const notes = Array.isArray(report.notes) ? report.notes : [];
  const title = typeof report.title === 'string' ? report.title : '';
  const generatedAt = typeof report.generatedAt === 'string' ? report.generatedAt : '';
  const lines: string[] = [];
  lines.push('<!doctype html>');
  lines.push('<html lang="en">');
  lines.push('<head>');
  lines.push('<meta charset="utf-8">');
  lines.push('<meta name="viewport" content="width=device-width, initial-scale=1">');
  lines.push('<title>' + escapeHtml(title || 'Report') + '</title>');
  lines.push('<style>');
  lines.push(REPORT_HTML_CSS);
  lines.push('</style>');
  lines.push('</head>');
  lines.push('<body>');
  lines.push('<main class="report">');
  lines.push('<header class="report-header">');
  lines.push('<h1>' + escapeHtml(title) + '</h1>');
  lines.push('<p class="report-meta">Generated ' + escapeHtml(generatedAt) + '</p>');
  if (report.subtitle) lines.push('<p class="report-subtitle">' + escapeHtml(report.subtitle) + '</p>');
  lines.push('</header>');

  tables.forEach((table, index) => {
    const tableTitle = typeof table.title === 'string' ? table.title : '';
    const columns = Array.isArray(table.columns) ? table.columns : [];
    const rows = Array.isArray(table.rows) ? table.rows : [];
    lines.push('<section class="report-table" aria-labelledby="report-table-' + (index + 1) + '">');
    lines.push('<h2 id="report-table-' + (index + 1) + '">' + escapeHtml(tableTitle) + '</h2>');
    lines.push('<div class="table-wrap">');
    lines.push('<table>');
    lines.push('<caption>' + escapeHtml(tableTitle) + '</caption>');
    lines.push('<thead><tr>' + columns.map((column) => '<th scope="col">' + escapeHtml(String(column)) + '</th>').join('') + '</tr></thead>');
    lines.push('<tbody>');
    for (const row of rows) {
      const cells = Array.isArray(row) ? row : [];
      lines.push(
        '<tr>' +
          cells
            .map((raw) => {
              const cell = normalizeCell(raw);
              if (cell === null) return '<td></td>';
              if (typeof cell === 'number') return '<td class="num">' + escapeHtml(String(cell)) + '</td>';
              return '<td>' + escapeHtml(cell) + '</td>';
            })
            .join('') +
          '</tr>'
      );
    }
    lines.push('</tbody>');
    lines.push('</table>');
    lines.push('</div>');
    lines.push('</section>');
  });

  if (notes.length > 0) {
    lines.push('<section class="report-notes" aria-labelledby="report-notes">');
    lines.push('<h2 id="report-notes">Notes</h2>');
    lines.push('<ul>' + notes.map((note) => '<li>' + escapeHtml(String(note)) + '</li>').join('') + '</ul>');
    lines.push('</section>');
  }
  lines.push('<footer class="report-footer">Generated ' + escapeHtml(generatedAt) + ' · Printable report</footer>');
  lines.push('</main>');
  lines.push('</body>');
  lines.push('</html>');
  return lines.join('\n') + '\n';
}

/* -------------------------------------------------------------------- PDF */

const PDF_PAGE_WIDTH = 612;
const PDF_PAGE_HEIGHT = 792;
const PDF_MARGIN_X = 48;
const PDF_MARGIN_TOP = 48;
const PDF_MARGIN_BOTTOM = 54;
const PDF_CONTENT_WIDTH = PDF_PAGE_WIDTH - PDF_MARGIN_X * 2;
const PDF_ROW_FONT_SIZE = 8;
const PDF_ROW_LINE_HEIGHT = 10.5;
const PDF_MAX_CELL_LINES = 36;
const PDF_MAX_TITLE_LINES = 3;
const PDF_MAX_HEADER_LINES = 3;
const PDF_BINARY_COMMENT = [0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a];

/**
 * Convert arbitrary text to printable ASCII. Common typographic punctuation is
 * transliterated; other non-ASCII characters become `?` so every PDF string is
 * a single-byte ASCII sequence (and TextEncoder byte counts match string
 * lengths).
 */
function toPdfAscii(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  const mapped = text
    .replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00a0/g, ' ')
    .replace(/\u2022/g, '*')
    .replace(/\u2192/g, '->')
    .replace(/\u2190/g, '<-')
    .replace(/\u00b7/g, '-')
    .replace(/\u2028|\u2029/g, ' ');
  let out = '';
  for (const char of mapped) {
    const code = char.codePointAt(0) ?? 63;
    if (code === 10 || code === 13 || code === 9) out += ' ';
    else if (code >= 32 && code <= 126) out += char;
    else out += '?';
  }
  return out;
}

function pdfEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function pdfNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function pdfTextCommand(font: 'F1' | 'F2' | 'F3', size: number, x: number, y: number, text: string, gray = 0): string {
  const color = gray !== 0 ? pdfNumber(gray) + ' g ' : '0 g ';
  return color + 'BT /' + font + ' ' + pdfNumber(size) + ' Tf 1 0 0 1 ' + pdfNumber(x) + ' ' + pdfNumber(y) + ' Tm (' + pdfEscape(text) + ') Tj ET 0 g';
}

function fontCharWidth(font: 'F1' | 'F2' | 'F3', size: number): number {
  // Courier is exactly 0.6em per glyph; Helvetica averages a little over 0.52em.
  return font === 'F3' ? size * 0.6 : size * 0.52;
}

/** Greedy word wrap by character count; long words are split to fit maxChars. */
function wrapPdfText(text: string, maxChars: number): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  const limit = Math.max(1, Math.floor(maxChars));
  if (!clean) return [''];
  const lines: string[] = [];
  let current = '';
  for (const word of clean.split(' ')) {
    let remaining = word;
    while (remaining.length > limit) {
      if (current) {
        lines.push(current);
        current = '';
      }
      lines.push(remaining.slice(0, limit));
      remaining = remaining.slice(limit);
    }
    if (!remaining) continue;
    if (!current) current = remaining;
    else if (current.length + 1 + remaining.length <= limit) current += ' ' + remaining;
    else {
      lines.push(current);
      current = remaining;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

function capPdfLines(lines: string[], maxLines: number, width: number): string[] {
  if (lines.length <= maxLines) return lines.length > 0 ? lines : [''];
  const kept = lines.slice(0, maxLines);
  const last = kept[maxLines - 1] ?? '';
  const room = Math.max(0, width - 3);
  kept[maxLines - 1] = last.slice(0, Math.min(last.length, room)) + '...';
  return kept;
}

function fitColumnWidths(natural: number[], maxTotal: number): number[] {
  const count = natural.length;
  if (count === 0) return [];
  const floorMin = Math.max(1, Math.min(4, Math.floor(maxTotal / count)));
  let widths = natural.map((width) => Math.max(floorMin, width));
  const total = (list: number[]): number => list.reduce((sum, value) => sum + value, 0);
  const naturalTotal = total(widths);
  if (naturalTotal > maxTotal) {
    const scaled = widths.map((width) => Math.max(floorMin, Math.floor((width * maxTotal) / naturalTotal)));
    widths = scaled;
  }
  while (total(widths) > maxTotal) {
    let widest = -1;
    for (let i = 0; i < widths.length; i += 1) {
      if (widths[i] > floorMin && (widest === -1 || widths[i] > widths[widest])) widest = i;
    }
    if (widest === -1) break;
    widths[widest] -= 1;
  }
  return widths;
}

class PdfLayout {
  readonly pages: string[][] = [];
  private commands: string[];
  y: number;

  constructor() {
    this.commands = [];
    this.pages.push(this.commands);
    this.y = PDF_PAGE_HEIGHT - PDF_MARGIN_TOP;
  }

  get pageCount(): number {
    return this.pages.length;
  }

  get atTopOfPage(): boolean {
    return this.y === PDF_PAGE_HEIGHT - PDF_MARGIN_TOP;
  }

  newPage(): void {
    this.commands = [];
    this.pages.push(this.commands);
    this.y = PDF_PAGE_HEIGHT - PDF_MARGIN_TOP;
  }

  /** Start a new page only when `height` does not fit above the bottom margin. */
  ensureSpace(height: number): boolean {
    if (this.y - height < PDF_MARGIN_BOTTOM) {
      this.newPage();
      return true;
    }
    return false;
  }

  draw(font: 'F1' | 'F2' | 'F3', size: number, x: number, y: number, text: string, gray = 0): void {
    this.commands.push(pdfTextCommand(font, size, x, y, text, gray));
  }

  hLine(y: number, gray = 0.6): void {
    this.commands.push(
      pdfNumber(gray) + ' G ' + pdfNumber(PDF_MARGIN_X) + ' ' + pdfNumber(y) + ' m ' + pdfNumber(PDF_PAGE_WIDTH - PDF_MARGIN_X) + ' ' + pdfNumber(y) + ' l S 0 G'
    );
  }

  /** Wrap a paragraph and write it line by line, paginating as needed. */
  paragraph(text: string, font: 'F1' | 'F2' | 'F3', size: number, lineHeight: number, gray = 0, x = PDF_MARGIN_X): void {
    const ascii = toPdfAscii(text);
    if (!ascii.trim()) return;
    const maxChars = Math.max(10, Math.floor((PDF_CONTENT_WIDTH - (x - PDF_MARGIN_X)) / fontCharWidth(font, size)));
    for (const line of wrapPdfText(ascii, maxChars)) {
      this.ensureSpace(lineHeight);
      this.y -= lineHeight;
      this.draw(font, size, x, this.y, line, gray);
    }
  }

  footer(): void {
    const total = this.pages.length;
    this.pages.forEach((page, index) => {
      const text = 'Page ' + (index + 1) + ' of ' + total;
      page.push(pdfTextCommand('F1', 8, PDF_MARGIN_X, 30, text, 0.4));
    });
  }
}

function drawPdfTable(layout: PdfLayout, table: ReportTable): void {
  const columns = Array.isArray(table.columns) ? table.columns : [];
  const rows = Array.isArray(table.rows) ? table.rows : [];
  const colCount = Math.max(columns.length, 1);
  const headerCells: string[] = [];
  for (let i = 0; i < colCount; i += 1) headerCells.push(toPdfAscii(i < columns.length ? columns[i] : ''));
  const bodyCells: string[][] = rows.map((row) => {
    const cells: string[] = [];
    const list = Array.isArray(row) ? row : [];
    for (let i = 0; i < colCount; i += 1) cells.push(toPdfAscii(normalizeCell(list[i]) ?? ''));
    return cells;
  });

  const charWidth = fontCharWidth('F3', PDF_ROW_FONT_SIZE);
  const maxCols = Math.max(colCount, Math.floor(PDF_CONTENT_WIDTH / charWidth));
  const natural: number[] = [];
  for (let i = 0; i < colCount; i += 1) {
    let width = headerCells[i].length;
    for (const row of bodyCells) width = Math.max(width, row[i].length);
    natural.push(Math.max(4, Math.min(width, maxCols)));
  }
  const widths = fitColumnWidths(natural, maxCols);

  const wrapRow = (cells: string[], maxLines: number): string[][] =>
    cells.map((cell, index) => capPdfLines(wrapPdfText(cell, widths[index]), maxLines, widths[index]));
  const headerLines = wrapRow(headerCells, PDF_MAX_HEADER_LINES);
  const headerLineCount = Math.max(1, ...headerLines.map((lines) => lines.length));
  const headerHeight = headerLineCount * PDF_ROW_LINE_HEIGHT + 5;

  const titleAscii = toPdfAscii(table.title || 'Table');
  const titleMaxChars = Math.max(10, Math.floor(PDF_CONTENT_WIDTH / fontCharWidth('F2', 11)));
  const titleLines = capPdfLines(wrapPdfText(titleAscii, titleMaxChars), PDF_MAX_TITLE_LINES, titleMaxChars);
  const titleHeight = titleLines.length * 15;

  const drawTitle = (): void => {
    for (const line of titleLines) {
      layout.ensureSpace(15);
      layout.y -= 15;
      layout.draw('F2', 11, PDF_MARGIN_X, layout.y, line, 0);
    }
  };
  const drawHeader = (): void => {
    // Baseline of the first header line sits PDF_ROW_FONT_SIZE below the line top.
    const top = layout.y;
    for (let col = 0; col < colCount; col += 1) {
      let x = PDF_MARGIN_X;
      for (let c = 0; c < col; c += 1) x += widths[c] * charWidth;
      const lines = headerLines[col];
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        if (!lines[lineIndex]) continue;
        layout.draw('F3', PDF_ROW_FONT_SIZE, x, top - lineIndex * PDF_ROW_LINE_HEIGHT - PDF_ROW_FONT_SIZE, lines[lineIndex], 0.1);
      }
    }
    layout.y = top - headerLineCount * PDF_ROW_LINE_HEIGHT;
    layout.hLine(layout.y - 1);
    layout.y -= 5;
  };

  layout.y -= 6;
  if (layout.ensureSpace(titleHeight + headerHeight + PDF_ROW_LINE_HEIGHT + 6)) {
    // fresh page, plenty of room
  }
  drawTitle();
  drawHeader();
  // Keep at least the first row with the header when possible.
  const firstRowCheck = bodyCells.length > 0 ? PDF_ROW_LINE_HEIGHT : 0;
  if (firstRowCheck > 0 && layout.y - firstRowCheck < PDF_MARGIN_BOTTOM) {
    layout.newPage();
    drawTitle();
    drawHeader();
  }

  for (const row of bodyCells) {
    const wrapped = wrapRow(row, PDF_MAX_CELL_LINES);
    const lineCount = Math.max(1, ...wrapped.map((lines) => lines.length));
    const height = lineCount * PDF_ROW_LINE_HEIGHT;
    const pageBefore = layout.pageCount;
    layout.ensureSpace(height);
    if (layout.pageCount !== pageBefore) {
      // Continuation page: repeat the table title and column header. A single
      // row is capped at PDF_MAX_CELL_LINES, so it always fits below them.
      drawTitle();
      drawHeader();
    }
    const top = layout.y;
    for (let col = 0; col < colCount; col += 1) {
      let x = PDF_MARGIN_X;
      for (let c = 0; c < col; c += 1) x += widths[c] * charWidth;
      const lines = wrapped[col];
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        if (!lines[lineIndex]) continue;
        layout.draw('F3', PDF_ROW_FONT_SIZE, x, top - lineIndex * PDF_ROW_LINE_HEIGHT - PDF_ROW_FONT_SIZE, lines[lineIndex], 0.05);
      }
    }
    layout.y = top - height;
  }
  layout.y -= 4;
}

/**
 * Render a report as a minimal valid PDF 1.4 document: built-in Helvetica,
 * Helvetica-Bold and Courier fonts (no embedded font data), wrapped text,
 * tables in monospaced columns, one content stream per page, and byte-accurate
 * xref offsets. Text is ASCII-safe (`?` for characters outside ASCII after
 * transliterating common punctuation). `xref` offsets are counted in encoded
 * bytes, not JavaScript characters.
 */
export function reportToPdf(report: ReportDocument): Uint8Array {
  const layout = new PdfLayout();
  const title = typeof report.title === 'string' ? report.title : '';
  const generatedAt = typeof report.generatedAt === 'string' ? report.generatedAt : '';

  layout.paragraph(title || 'Report', 'F2', 16, 20, 0);
  layout.paragraph('Generated ' + generatedAt, 'F1', 9, 12.5, 0.35);
  if (report.subtitle) {
    layout.y -= 2;
    layout.paragraph(report.subtitle, 'F1', 10.5, 14.5, 0.2);
  }
  layout.y -= 6;
  for (const table of Array.isArray(report.tables) ? report.tables : []) {
    drawPdfTable(layout, table);
  }
  const notes = Array.isArray(report.notes) ? report.notes : [];
  if (notes.length > 0) {
    layout.y -= 8;
    layout.ensureSpace(18);
    layout.paragraph('Notes', 'F2', 11, 15, 0.2);
    for (const note of notes) {
      layout.paragraph('- ' + note, 'F1', 9, 12.5, 0.2);
    }
  }
  layout.footer();

  // Object numbering: 1 catalog, 2 pages, 3-5 fonts, then page/content pairs.
  const fontObjects: Record<'F1' | 'F2' | 'F3', { number: number; base: string }> = {
    F1: { number: 3, base: 'Helvetica' },
    F2: { number: 4, base: 'Helvetica-Bold' },
    F3: { number: 5, base: 'Courier' },
  };
  const pageObjectNumber = (pageIndex: number): number => 6 + pageIndex * 2;
  const contentObjectNumber = (pageIndex: number): number => 7 + pageIndex * 2;
  const totalObjects = 5 + layout.pageCount * 2;

  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  const pushBytes = (bytes: Uint8Array): void => {
    chunks.push(bytes);
    byteLength += bytes.length;
  };
  const pushText = (text: string): void => {
    pushBytes(encoder.encode(text));
  };

  pushText('%PDF-1.4\n');
  pushBytes(new Uint8Array(PDF_BINARY_COMMENT));

  const offsets: number[] = new Array<number>(totalObjects + 1).fill(0);
  const beginObject = (number: number): void => {
    offsets[number] = byteLength;
    pushText(number + ' 0 obj\n');
  };
  const endObject = (): void => {
    pushText('endobj\n');
  };
  const kids = Array.from({ length: layout.pageCount }, (_, index) => pageObjectNumber(index) + ' 0 R').join(' ');

  beginObject(1);
  pushText('<< /Type /Catalog /Pages 2 0 R >>\n');
  endObject();

  beginObject(2);
  pushText('<< /Type /Pages /Kids [' + kids + '] /Count ' + layout.pageCount + ' >>\n');
  endObject();

  for (const key of ['F1', 'F2', 'F3'] as const) {
    const font = fontObjects[key];
    beginObject(font.number);
    pushText('<< /Type /Font /Subtype /Type1 /BaseFont /' + font.base + ' /Encoding /WinAnsiEncoding >>\n');
    endObject();
  }

  const fontResources = '<< /F1 ' + fontObjects.F1.number + ' 0 R /F2 ' + fontObjects.F2.number + ' 0 R /F3 ' + fontObjects.F3.number + ' 0 R >>';
  layout.pages.forEach((commands, index) => {
    const pageNumber = pageObjectNumber(index);
    const contentNumber = contentObjectNumber(index);
    const stream = commands.join('\n') + (commands.length > 0 ? '\n' : '');
    const streamBytes = encoder.encode(stream);
    beginObject(pageNumber);
    pushText(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' +
        PDF_PAGE_WIDTH +
        ' ' +
        PDF_PAGE_HEIGHT +
        '] /Resources << /Font ' +
        fontResources +
        ' >> /Contents ' +
        contentNumber +
        ' 0 R >>\n'
    );
    endObject();
    beginObject(contentNumber);
    pushText('<< /Length ' + streamBytes.length + ' >>\nstream\n');
    pushBytes(streamBytes);
    pushText('endstream\n');
    endObject();
  });

  const xrefOffset = byteLength;
  let xref = 'xref\n0 ' + (totalObjects + 1) + '\n';
  xref += '0000000000 65535 f \n';
  for (let number = 1; number <= totalObjects; number += 1) {
    xref += String(offsets[number]).padStart(10, '0') + ' 00000 n \n';
  }
  xref += 'trailer\n<< /Size ' + (totalObjects + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefOffset + '\n%%EOF\n';
  pushText(xref);

  const output = new Uint8Array(byteLength);
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}

/* ----------------------------------------------------------- report builders */

export interface ReportStatsInput {
  projects: number;
  pages: number;
  words: number;
  headings: number;
  assets: number;
}

export interface ReportHealthSummaryInput {
  errors: number;
  warnings: number;
  recommendations?: number;
}

export interface ReportPublishingInput {
  status?: string;
  branch?: string;
  latestCommit?: string;
  latestCommitMessage?: string;
  latestCommitAt?: string;
  workflowRunUrl?: string;
  siteUrl?: string;
  lastPublishedAt?: string;
  pendingDrafts?: number;
  pendingReviews?: number;
}

export interface ReportActivityEventInput {
  id?: string;
  type: string;
  actor: string;
  at: string;
  summary: string;
  targetPath?: string;
  commitSha?: string;
}

export interface ReportReviewInput {
  id?: string;
  title?: string;
  path?: string;
  status: string;
  author?: string;
  reviewers?: ReadonlyArray<string>;
  createdAt?: string;
  updatedAt?: string;
}

function definedRow(label: string, value: string | number | null | undefined): Array<string | number | null> | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return [label, typeof value === 'number' && !Number.isFinite(value) ? null : value];
}

function publishingRows(publishing: ReportPublishingInput): Array<Array<string | number | null>> {
  const candidates: Array<[string, string | number | null | undefined]> = [
    ['Status', publishing.status],
    ['Branch', publishing.branch],
    ['Latest commit', publishing.latestCommit],
    ['Commit message', publishing.latestCommitMessage],
    ['Commit date', publishing.latestCommitAt],
    ['Workflow run', publishing.workflowRunUrl],
    ['Site URL', publishing.siteUrl],
    ['Last published', publishing.lastPublishedAt],
    ['Pending drafts', publishing.pendingDrafts],
    ['Pending reviews', publishing.pendingReviews],
  ];
  const rows: Array<Array<string | number | null>> = [];
  for (const [label, value] of candidates) {
    const row = definedRow(label, value);
    if (row) rows.push(row);
  }
  return rows;
}

function sortEventsNewestFirst(events: ReadonlyArray<ReportActivityEventInput>): ReportActivityEventInput[] {
  return [...events].sort((a, b) => {
    const atA = typeof a.at === 'string' ? a.at : '';
    const atB = typeof b.at === 'string' ? b.at : '';
    if (atA !== atB) return atA < atB ? 1 : -1;
    const idA = typeof a.id === 'string' ? a.id : '';
    const idB = typeof b.id === 'string' ? b.id : '';
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
}

function activityTableRows(events: ReadonlyArray<ReportActivityEventInput>, includeCommit: boolean): Array<Array<string | number | null>> {
  return events.map((event) => {
    const base: Array<string | number | null> = [
      event.at ?? '',
      event.actor ?? '',
      event.type ?? '',
      event.summary ?? '',
      event.targetPath ?? '',
    ];
    if (includeCommit) base.push(event.commitSha ?? '');
    return base;
  });
}

export interface OverviewReportInput {
  generatedAt: string;
  stats: ReportStatsInput;
  healthSummary: ReportHealthSummaryInput;
  publishing: ReportPublishingInput;
  activity?: ReadonlyArray<ReportActivityEventInput>;
  templates?: number | ReadonlyArray<unknown>;
  snippets?: number | ReadonlyArray<unknown>;
  reviews?: number | ReadonlyArray<ReportReviewInput>;
}

/**
 * Workspace overview report built from real snapshot data: content counts,
 * health totals, publishing state, recent activity (newest 10 events), and
 * optional template/snippet/review summaries.
 */
export function buildOverviewReport(input: OverviewReportInput): ReportDocument {
  const { generatedAt, stats, healthSummary, publishing } = input;
  const tables: ReportTable[] = [];

  const summaryRows: Array<Array<string | number | null>> = [
    ['Projects', stats.projects],
    ['Pages', stats.pages],
    ['Words', stats.words],
    ['Headings', stats.headings],
    ['Assets', stats.assets],
  ];
  if (input.templates !== undefined) summaryRows.push(['Templates', typeof input.templates === 'number' ? input.templates : input.templates.length]);
  if (input.snippets !== undefined) summaryRows.push(['Snippets', typeof input.snippets === 'number' ? input.snippets : input.snippets.length]);
  if (input.reviews !== undefined) summaryRows.push(['Reviews', typeof input.reviews === 'number' ? input.reviews : input.reviews.length]);
  tables.push({ title: 'Content summary', columns: ['Metric', 'Value'], rows: summaryRows });

  const healthRows: Array<Array<string | number | null>> = [
    ['Errors', healthSummary.errors],
    ['Warnings', healthSummary.warnings],
  ];
  if (healthSummary.recommendations !== undefined) healthRows.push(['Recommendations', healthSummary.recommendations]);
  tables.push({ title: 'Health summary', columns: ['Severity', 'Issues'], rows: healthRows });

  tables.push({ title: 'Publishing', columns: ['Field', 'Value'], rows: publishingRows(publishing) });

  if (input.activity !== undefined) {
    const recent = sortEventsNewestFirst(input.activity).slice(0, 10);
    tables.push({
      title: 'Recent activity',
      columns: ['When', 'Actor', 'Type', 'Summary', 'Target'],
      rows: activityTableRows(recent, false),
    });
  }

  if (Array.isArray(input.reviews) && input.reviews.length > 0) {
    tables.push({
      title: 'Reviews',
      columns: ['Title', 'Path', 'Status', 'Author', 'Reviewers', 'Updated'],
      rows: input.reviews.map((review) => [
        review.title ?? review.path ?? review.id ?? '',
        review.path ?? '',
        review.status ?? '',
        review.author ?? '',
        Array.isArray(review.reviewers) ? review.reviewers.join(', ') : '',
        review.updatedAt ?? review.createdAt ?? '',
      ]),
    });
  }

  const notes = [
    'Counts reflect the repository content, CMS data and GitHub status available when the report was generated.',
    'Errors should be resolved before publishing; warnings and recommendations are advisory.',
  ];
  return {
    title: 'Documentation overview',
    generatedAt,
    subtitle: stats.projects + ' project(s), ' + stats.pages + ' page(s), ' + stats.words + ' words',
    tables,
    notes,
  };
}

/* ----------------------------------------------------------------- health */

export interface HealthIssueInput {
  severity: string;
  code?: string;
  message?: string;
  path?: string;
}

export interface HealthResultInput {
  issues?: ReadonlyArray<HealthIssueInput>;
  pages?: ReadonlyArray<{ path: string; issues?: ReadonlyArray<HealthIssueInput> }>;
  summary?: { errors?: number; warnings?: number; recommendations?: number };
}

export interface HealthReportInput {
  generatedAt: string;
  healthResult: HealthResultInput;
}

const HEALTH_SEVERITY_RANK: Record<string, number> = { error: 0, warning: 1, recommendation: 2 };

interface FlatHealthIssue {
  severity: string;
  code: string;
  message: string;
  path: string;
}

/** Content health report: severity totals plus every issue ordered errors → warnings → recommendations. */
export function buildHealthReport(input: HealthReportInput): ReportDocument {
  const result = input.healthResult ?? {};
  let flat: FlatHealthIssue[] = [];
  if (Array.isArray(result.issues)) {
    flat = result.issues.map((issue) => ({
      severity: issue?.severity ?? '',
      code: issue?.code ?? '',
      message: issue?.message ?? '',
      path: issue?.path ?? '',
    }));
  } else if (Array.isArray(result.pages)) {
    for (const page of result.pages) {
      for (const issue of Array.isArray(page?.issues) ? page.issues : []) {
        flat.push({
          severity: issue?.severity ?? '',
          code: issue?.code ?? '',
          message: issue?.message ?? '',
          path: issue?.path ?? page.path ?? '',
        });
      }
    }
  }

  const computed = { errors: 0, warnings: 0, recommendations: 0 };
  for (const issue of flat) {
    if (issue.severity === 'error') computed.errors += 1;
    else if (issue.severity === 'warning') computed.warnings += 1;
    else if (issue.severity === 'recommendation') computed.recommendations += 1;
  }
  const summary = result.summary ?? {};
  const errors = isFiniteNumber(summary.errors) ? summary.errors : computed.errors;
  const warnings = isFiniteNumber(summary.warnings) ? summary.warnings : computed.warnings;
  const recommendations = isFiniteNumber(summary.recommendations) ? summary.recommendations : computed.recommendations;
  const total = flat.length;

  flat.sort((a, b) => {
    const rankA = HEALTH_SEVERITY_RANK[a.severity] ?? 3;
    const rankB = HEALTH_SEVERITY_RANK[b.severity] ?? 3;
    if (rankA !== rankB) return rankA - rankB;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.message !== b.message) return a.message < b.message ? -1 : 1;
    return 0;
  });
  return {
    title: 'Content health report',
    generatedAt: input.generatedAt,
    subtitle: errors + ' error(s), ' + warnings + ' warning(s), ' + recommendations + ' recommendation(s)',
    tables: [
      {
        title: 'Health summary',
        columns: ['Severity', 'Count'],
        rows: [
          ['Errors', errors],
          ['Warnings', warnings],
          ['Recommendations', recommendations],
          ['Total issues', total],
        ],
      },
      {
        title: 'Issues',
        columns: ['Severity', 'Code', 'Path', 'Message'],
        rows: flat.map((issue) => [issue.severity, issue.code, issue.path, issue.message]),
      },
    ],
    notes:
      total === 0 && errors + warnings + recommendations === 0
        ? ['No content health issues were found in this snapshot.']
        : ['Errors should be fixed before publishing. Warnings and recommendations are advisory and can be reviewed separately.'],
  };
}

/* ------------------------------------------------------ content performance */

export interface ContentPerformanceReportInput {
  generatedAt: string;
  rows: ReadonlyArray<ContentPerformanceRow>;
  snapshot?: Pick<
    AnalyticsSnapshot,
    'provider' | 'status' | 'message' | 'range' | 'pageviews' | 'visitors' | 'bounceRate' | 'durationSeconds' | 'fetchedAt'
  > | null;
  /** Used when no snapshot is supplied. */
  range?: { from: string; to: string };
  notes?: ReadonlyArray<string>;
}

function providerDisplayName(provider: AnalyticsProviderId | ''): string {
  if (provider === 'plausible') return 'Plausible';
  if (provider === 'umami') return 'Umami';
  if (provider === 'ga4') return 'Google Analytics 4';
  return 'Not configured';
}

/**
 * Content performance report: analytics totals (when a snapshot is supplied)
 * and the joined page/traffic/health table. When analytics is unconfigured or
 * failed, no performance numbers are fabricated; the status and explanation
 * are reported and the performance table stays empty.
 */
export function buildContentPerformanceReport(input: ContentPerformanceReportInput): ReportDocument {
  const snapshot = input.snapshot ?? null;
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const range = snapshot?.range ?? input.range;
  const tables: ReportTable[] = [];

  if (snapshot) {
    const totals: Array<Array<string | number | null>> = [
      ['Provider', providerDisplayName(snapshot.provider)],
      ['Status', snapshot.status],
    ];
    if (range) totals.push(['Range', range.from + ' to ' + range.to]);
    totals.push(['Pageviews', snapshot.pageviews ?? 'Not reported']);
    totals.push(['Visitors', snapshot.visitors ?? 'Not reported']);
    totals.push(['Bounce rate', isFiniteNumber(snapshot.bounceRate) ? (Math.round(snapshot.bounceRate * 1000) / 10).toFixed(1) + '%' : 'Not reported']);
    totals.push(['Average visit duration (s)', snapshot.durationSeconds ?? 'Not reported']);
    totals.push(['Fetched at', snapshot.fetchedAt]);
    if (snapshot.message) totals.push(['Message', snapshot.message]);
    tables.push({ title: 'Analytics totals', columns: ['Metric', 'Value'], rows: totals });
  }

  tables.push({
    title: 'Content performance',
    columns: ['Page', 'Title', 'Pageviews', 'Visitors', 'Health issues', 'Health errors', 'Priority', 'Reason'],
    rows: rows.map((row) => [
      row.path,
      row.title,
      row.pageviews,
      row.visitors ?? null,
      row.healthIssues,
      row.healthErrors,
      row.priority,
      row.reason,
    ]),
  });

  const notes: string[] = [];
  if (snapshot && snapshot.status !== 'ok') {
    notes.push(snapshot.message || 'Analytics data is not available; no performance rows were produced.');
  }
  if (rows.length === 0) {
    notes.push('No traffic rows are available for this range, so no content performance priorities were calculated.');
  } else {
    notes.push('Pageviews are counted per page for the selected date range from the selected analytics provider.');
    notes.push(
      'Priority: high = high-traffic page with health issues; review = moderate-traffic page with issues; healthy = performing page without issues; low = little or no recorded traffic.'
    );
  }
  if (Array.isArray(input.notes)) notes.push(...input.notes.map((note) => String(note)));

  return {
    title: 'Content performance report',
    generatedAt: input.generatedAt,
    ...(range ? { subtitle: 'Analytics range ' + range.from + ' to ' + range.to } : {}),
    tables,
    notes,
  };
}

/* ------------------------------------------------------------- deployments */

export interface DeploymentInfoInput {
  id?: number | string;
  environment?: string;
  ref?: string;
  sha?: string;
  creator?: string;
  state?: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  url?: string;
}

export interface PagesBuildInput {
  status?: string;
  commit?: string;
  createdAt?: string;
  updatedAt?: string;
  duration?: number;
  url?: string;
  errorMessage?: string;
}

export interface WorkflowRunInput {
  id?: number;
  name?: string;
  event?: string;
  branch?: string;
  status?: string;
  conclusion?: string | null;
  headSha?: string;
  htmlUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface DeploymentReportInput {
  generatedAt: string;
  publishing?: ReportPublishingInput;
  deployments?: ReadonlyArray<DeploymentInfoInput>;
  builds?: ReadonlyArray<PagesBuildInput>;
  workflowRuns?: ReadonlyArray<WorkflowRunInput>;
}

function textOrNull(value: string | null | undefined): string | null {
  return value === undefined || value === null || value === '' ? null : value;
}

/** Deployment report: publishing state plus deployments, Pages builds and workflow runs as provided. */
export function buildDeploymentReport(input: DeploymentReportInput): ReportDocument {
  const tables: ReportTable[] = [];
  const publishing = input.publishing ?? {};
  tables.push({ title: 'Publishing status', columns: ['Field', 'Value'], rows: publishingRows(publishing) });

  if (input.deployments !== undefined) {
    tables.push({
      title: 'Deployments',
      columns: ['ID', 'Environment', 'Ref', 'Commit', 'State', 'Creator', 'Updated', 'Description'],
      rows: input.deployments.map((deployment) => [
        deployment.id ?? null,
        textOrNull(deployment.environment),
        textOrNull(deployment.ref),
        textOrNull(deployment.sha),
        textOrNull(deployment.state),
        textOrNull(deployment.creator),
        textOrNull(deployment.updatedAt ?? deployment.createdAt),
        textOrNull(deployment.description),
      ]),
    });
  }
  if (input.builds !== undefined) {
    tables.push({
      title: 'Pages builds',
      columns: ['Status', 'Commit', 'Created', 'Duration (s)', 'URL', 'Error'],
      rows: input.builds.map((build) => [
        textOrNull(build.status),
        textOrNull(build.commit),
        textOrNull(build.createdAt),
        build.duration ?? null,
        textOrNull(build.url),
        textOrNull(build.errorMessage),
      ]),
    });
  }
  if (input.workflowRuns !== undefined) {
    tables.push({
      title: 'Workflow runs',
      columns: ['Run', 'Workflow', 'Event', 'Branch', 'Status', 'Conclusion', 'Created', 'URL'],
      rows: input.workflowRuns.map((run) => [
        run.id ?? null,
        textOrNull(run.name),
        textOrNull(run.event),
        textOrNull(run.branch),
        textOrNull(run.status),
        textOrNull(run.conclusion),
        textOrNull(run.createdAt),
        textOrNull(run.htmlUrl),
      ]),
    });
  }

  const subtitleParts: string[] = [];
  if (publishing.branch) subtitleParts.push('branch ' + publishing.branch);
  if (publishing.status) subtitleParts.push(publishing.status);
  return {
    title: 'Deployment report',
    generatedAt: input.generatedAt,
    ...(subtitleParts.length > 0 ? { subtitle: subtitleParts.join(' · ') } : {}),
    tables,
    notes: [
      'Deployment, build and workflow data come from GitHub as reported at generation time.',
      'GitHub Pages redirects built by the CMS are static HTML pages, not HTTP 301/302 responses.',
    ],
  };
}

/* ---------------------------------------------------------------- activity */

export interface ActivityReportInput {
  generatedAt: string;
  activity: ReadonlyArray<ReportActivityEventInput>;
  /** Maximum rows to include, newest first. Defaults to 100; clamped to 1..1000. */
  limit?: number;
}

/** Activity log report: events sorted newest first (by `at`, then id), capped at `limit`. */
export function buildActivityReport(input: ActivityReportInput): ReportDocument {
  const events = Array.isArray(input.activity) ? input.activity : [];
  const limit = isFiniteNumber(input.limit) && input.limit > 0 ? Math.min(1000, Math.floor(input.limit)) : 100;
  const selected = sortEventsNewestFirst(events).slice(0, limit);
  return {
    title: 'Activity report',
    generatedAt: input.generatedAt,
    subtitle: selected.length + ' of ' + events.length + ' event(s), newest first',
    tables: [
      {
        title: 'Activity',
        columns: ['When', 'Actor', 'Type', 'Summary', 'Target', 'Commit'],
        rows: activityTableRows(selected, true),
      },
    ],
    notes: ['Times are shown as stored in the activity log (ISO 8601).'],
  };
}
