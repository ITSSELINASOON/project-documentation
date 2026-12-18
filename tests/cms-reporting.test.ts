import assert from 'node:assert/strict';
import test from 'node:test';

import type { ContentPerformanceRow } from '../src/lib/cms/analytics.ts';
import {
  buildActivityReport,
  buildContentPerformanceReport,
  buildDeploymentReport,
  buildHealthReport,
  buildOverviewReport,
  reportToCsv,
  reportToCsvFiles,
  reportToExcelXml,
  reportToHtml,
  reportToPdf,
  tableToCsv,
  tableToExcelXml,
} from '../src/lib/cms/reporting.ts';
import type { ReportDocument, ReportTable } from '../src/lib/cms/reporting.ts';

/* ------------------------------------------------------------- PDF helpers */

function decodeLatin1(bytes: Uint8Array): string {
  let out = '';
  const chunk = 4096;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return out;
}

interface ParsedPdf {
  text: string;
  pageCount: number;
  objects: Map<number, string>;
  contentByPage: string[];
}

/** Validate PDF structure, xref byte offsets, stream lengths and ASCII content streams. */
function verifyPdf(bytes: Uint8Array): ParsedPdf {
  const text = decodeLatin1(bytes);
  assert.ok(text.startsWith('%PDF-1.4\n'), 'PDF header');
  assert.ok(text.endsWith('%%EOF\n'), 'PDF EOF marker');
  const startxref = /startxref\n(\d+)\n%%EOF\n$/.exec(text);
  assert.ok(startxref, 'startxref/trailer');
  const xrefOffset = Number(startxref[1]);
  assert.equal(text.slice(xrefOffset, xrefOffset + 5), 'xref\n', 'startxref points at xref table');

  const xrefSection = text.slice(xrefOffset);
  const header = /^xref\n0 (\d+)\n/.exec(xrefSection);
  assert.ok(header, 'xref header');
  const size = Number(header[1]);
  const lines = xrefSection.slice(header[0].length).split('\n');
  assert.equal(lines[0], '0000000000 65535 f ');
  const entries: Array<{ number: number; offset: number }> = [];
  for (let n = 1; n < size; n += 1) {
    const line = lines[n];
    const match = /^(\d{10}) (\d{5}) n $/.exec(line);
    assert.ok(match, 'xref entry ' + n + ': ' + JSON.stringify(line));
    entries.push({ number: n, offset: Number(match[1]) });
  }
  assert.equal(lines.indexOf('trailer'), size, 'trailer follows xref entries');
  assert.equal(lines[size + 1], '<< /Size ' + size + ' /Root 1 0 R >>');

  const objects = new Map<number, string>();
  for (const entry of entries) {
    const prefix = entry.number + ' 0 obj\n';
    assert.equal(text.slice(entry.offset, entry.offset + prefix.length), prefix, 'object ' + entry.number + ' offset');
    const start = entry.offset + prefix.length;
    const end = text.indexOf('\nendobj\n', start);
    assert.ok(end > start, 'object ' + entry.number + ' endobj');
    objects.set(entry.number, text.slice(start, end));
  }

  for (const [number, body] of objects) {
    const streamMatch = /^<< \/Length (\d+) >>\nstream\n([\s\S]*)endstream$/.exec(body);
    if (!streamMatch) continue;
    const declared = Number(streamMatch[1]);
    const content = streamMatch[2];
    assert.equal(content.length, declared, 'stream /Length for object ' + number);
    assert.ok(/^[\x09\x0a\x20-\x7e]*$/.test(content), 'content stream is printable ASCII for object ' + number);
  }

  assert.match(objects.get(1) ?? '', /^<< \/Type \/Catalog \/Pages 2 0 R >>$/);
  const pagesBody = objects.get(2) ?? '';
  assert.match(pagesBody, /^<< \/Type \/Pages \/Kids \[/);
  const countMatch = /\/Count (\d+) >>$/.exec(pagesBody);
  assert.ok(countMatch, 'pages /Count');
  const pageCount = Number(countMatch[1]);
  const totalObjects = 5 + pageCount * 2;
  assert.equal(size, totalObjects + 1);
  const kids = pagesBody.match(/\/Kids \[([^\]]*)\]/)?.[1] ?? '';
  const kidNumbers = (kids.match(/\d+ 0 R/g) ?? []).map((ref) => Number(ref.split(' ')[0]));
  assert.deepEqual(kidNumbers, Array.from({ length: pageCount }, (_, i) => 6 + i * 2));

  // Fonts.
  assert.match(objects.get(3) ?? '', /\/Type \/Font .*\/BaseFont \/Helvetica /);
  assert.match(objects.get(4) ?? '', /\/Type \/Font .*\/BaseFont \/Helvetica-Bold /);
  assert.match(objects.get(5) ?? '', /\/Type \/Font .*\/BaseFont \/Courier /);

  const contentByPage: string[] = [];
  for (let i = 0; i < pageCount; i += 1) {
    const pageNumber = 6 + i * 2;
    const contentNumber = pageNumber + 1;
    const pageBody = objects.get(pageNumber) ?? '';
    assert.match(pageBody, /^<< \/Type \/Page \/Parent 2 0 R \/MediaBox \[0 0 612 792\]/);
    assert.ok(pageBody.includes('/Contents ' + contentNumber + ' 0 R'));
    assert.match(pageBody, /\/Resources << \/Font << \/F1 3 0 R \/F2 4 0 R \/F3 5 0 R >> >>/);
    const stream = /^<< \/Length \d+ >>\nstream\n([\s\S]*)endstream$/.exec(objects.get(contentNumber) ?? '');
    assert.ok(stream, 'content stream ' + contentNumber);
    contentByPage.push(stream[1]);
  }
  return { text, pageCount, objects, contentByPage };
}

/* -------------------------------------------------------------------- CSV */

test('tableToCsv follows RFC 4180, neutralises formula injection and leaves numbers untouched', () => {
  const table: ReportTable = {
    title: 'Cells',
    columns: ['Name', 'Note', 'Count'],
    rows: [
      ['Ada', 'says "hi", ok', 3],
      ['Line\nbreak', 'plain', null],
      ['=SUM(A1)', '=1+1', -5],
      ['+cmd', '-2', 0],
      ['@SUM(A1)', '\t=1', 12.5],
      ['\rcmd', "'already quoted", Number.NaN],
      ['', 'trailing ', 1e21],
    ],
  };
  const csv = tableToCsv(table);
  assert.equal(
    csv,
    [
      'Name,Note,Count',
      'Ada,"says ""hi"", ok",3',
      '"Line\nbreak",plain,',
      "'=SUM(A1),'=1+1,-5",
      "'+cmd,'-2,0",
      "'@SUM(A1),'\t=1,12.5",
      "\"'\rcmd\",'already quoted,",
      ',trailing ,1e+21',
      '',
    ].join('\r\n')
  );
  assert.ok(!csv.startsWith('\uFEFF'), 'no BOM by default');
  assert.ok(csv.endsWith('\r\n'));

  // Header cells are neutralised and escaped too.
  const hostileHeader = tableToCsv({ title: 't', columns: ['=HEADER', 'a,b'], rows: [] });
  assert.equal(hostileHeader, "'=HEADER,\"a,b\"\r\n");

  // Empty cells and empty tables.
  assert.equal(tableToCsv({ title: 't', columns: [], rows: [] }), '\r\n');
  assert.equal(tableToCsv({ title: 't', columns: ['a'], rows: [[null], ['']] }), 'a\r\n\r\n\r\n');

  // A leading tab gets the apostrophe prefix; tabs do not require quoting under RFC 4180, while CR does.
  assert.equal(tableToCsv({ title: 't', columns: ['a'], rows: [['\tplain']] }), "a\r\n'\tplain\r\n");
  assert.equal(tableToCsv({ title: 't', columns: ['a'], rows: [['\rplain']] }), "a\r\n\"'\rplain\"\r\n");
});

test('reportToCsv and reportToCsvFiles combine tables and generate deterministic unique filenames', () => {
  const tableA: ReportTable = { title: 'Overview & stats', columns: ['Metric', 'Value'], rows: [['Pages', 3]] };
  const tableB: ReportTable = { title: 'Overview & stats', columns: ['Metric', 'Value'], rows: [['Words', 40]] };
  const report: ReportDocument = { title: 'Weekly Report!', generatedAt: '2026-12-18T00:00:00.000Z', tables: [tableA, tableB] };

  assert.equal(reportToCsv(tableA), tableToCsv(tableA));
  const combined = reportToCsv(report);
  assert.equal(combined, 'Overview & stats\r\n' + tableToCsv(tableA) + '\r\n' + 'Overview & stats\r\n' + tableToCsv(tableB));

  const files = reportToCsvFiles(report);
  assert.deepEqual(files.map((file) => file.filename), ['weekly-report-overview-stats.csv', 'weekly-report-overview-stats-2.csv']);
  assert.equal(files[0].content, tableToCsv(tableA));
  assert.equal(files[1].content, tableToCsv(tableB));
  assert.deepEqual(reportToCsvFiles(report), files); // deterministic

  // Empty/odd titles still produce safe unique filenames.
  const awkward = reportToCsvFiles({
    title: '!!!',
    generatedAt: 'x',
    tables: [
      { title: '', columns: ['a'], rows: [] },
      { title: '', columns: ['b'], rows: [] },
    ],
  });
  assert.deepEqual(awkward.map((file) => file.filename), ['report-table-1.csv', 'report-table-2.csv']);
  assert.deepEqual(reportToCsvFiles({ title: 'None', generatedAt: 'x', tables: [] }), []);
});

/* -------------------------------------------------------------- Excel XML */

function assertXmlTagBalance(xml: string, tags: string[]): void {
  for (const tag of tags) {
    const opens = (xml.match(new RegExp('<' + tag + '(?:[\\s>])', 'g')) ?? []).length;
    const closes = (xml.match(new RegExp('</' + tag + '>', 'g')) ?? []).length;
    assert.equal(opens, closes, 'balanced <' + tag + '> elements');
  }
}

test('tableToExcelXml emits a SpreadsheetML 2003 workbook with escaped String/Number cells and no formulas', () => {
  const table: ReportTable = {
    title: 'Q1: Sales/Plan*[2026]?',
    columns: ['Name', 'Value', 'Notes'],
    rows: [
      ['<script>alert("x") & \'y\'</script>', 42, null],
      ['=CMD()', -5.5, ' leading '],
      ['control\u0000char\u0007s', Number.NaN, ''],
      ['', 0, 'pad'],
    ],
  };
  const xml = tableToExcelXml(table);
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"'));
  assert.ok(xml.endsWith('</Workbook>\n'));
  assert.match(xml, /<Worksheet ss:Name="Q1 Sales Plan 2026">/);
  assert.match(xml, /<Row ss:StyleID="Header"><Cell><Data ss:Type="String">Name<\/Data><\/Cell><Cell><Data ss:Type="String">Value<\/Data><\/Cell><Cell><Data ss:Type="String">Notes<\/Data><\/Cell><\/Row>/);
  assert.ok(xml.includes('&lt;script&gt;alert(&quot;x&quot;) &amp; &apos;y&apos;&lt;/script&gt;'));
  assert.ok(!xml.includes('<script>'));
  assert.ok(xml.includes('<Data ss:Type="Number">42</Data>'));
  assert.ok(xml.includes('<Data ss:Type="Number">-5.5</Data>'));
  assert.ok(xml.includes('<Data ss:Type="Number">0</Data>'));
  assert.ok(xml.includes('<Data ss:Type="String">=CMD()</Data>'));
  assert.ok(!xml.includes('ss:Formula'), 'strings are never formulas');
  assert.equal((xml.match(/<Cell\/>/g) ?? []).length, 2, 'null and NaN cells are blank');
  assert.ok(xml.includes('<Data ss:Type="String" xml:space="preserve"> leading </Data>'));
  assert.ok(xml.includes('<Data ss:Type="String"></Data>'));
  assert.ok(xml.includes('controlchars'));
  assert.ok(!xml.includes('\u0000') && !xml.includes('\u0007'));
  assertXmlTagBalance(xml, ['Workbook', 'Styles', 'Style', 'Worksheet', 'Table', 'Row', 'Cell', 'Data']);

  // Escaped quotes/ampersands in the worksheet name.
  const named = tableToExcelXml({ title: 'A&B "quoted" <name>', columns: ['c'], rows: [] });
  assert.match(named, /<Worksheet ss:Name="A&amp;B &quot;quoted&quot; &lt;name&gt;">/);
  // Worksheet names are capped at 31 characters.
  const longName = tableToExcelXml({ title: 'X'.repeat(60), columns: ['c'], rows: [] });
  assert.match(longName, new RegExp('<Worksheet ss:Name="' + 'X'.repeat(31) + '">'));
});

test('reportToExcelXml creates one uniquely named worksheet per table and handles empty reports', () => {
  const report: ReportDocument = {
    title: 'Workbook',
    generatedAt: '2026-12-18T00:00:00.000Z',
    tables: [
      { title: 'Summary', columns: ['Metric', 'Value'], rows: [['Pages', 2]] },
      { title: 'Summary', columns: ['Metric', 'Value'], rows: [['Words', 30]] },
      { title: 'A very long worksheet title that exceeds thirty one characters', columns: ['X'], rows: [] },
      { title: 'A very long worksheet title that exceeds thirty one characters too', columns: ['Y'], rows: [] },
    ],
  };
  const xml = reportToExcelXml(report);
  assert.equal((xml.match(/<Worksheet /g) ?? []).length, 4);
  assert.equal((xml.match(/<\/Worksheet>/g) ?? []).length, 4);
  assertXmlTagBalance(xml, ['Workbook', 'Worksheet', 'Table', 'Row', 'Cell', 'Data']);
  const names = [...xml.matchAll(/<Worksheet ss:Name="([^"]+)">/g)].map((match) => match[1]);
  assert.equal(names[0], 'Summary');
  assert.equal(names[1], 'Summary (2)');
  assert.ok(names[2].length <= 31);
  assert.ok(names[3].length <= 31);
  assert.notEqual(names[2], names[3]);
  assert.ok(names[3].endsWith('(2)'));
  assert.ok(xml.includes('<Data ss:Type="String">Pages</Data>'));
  assert.ok(xml.includes('<Data ss:Type="String">Words</Data>'));
  assert.ok(xml.includes('<Data ss:Type="Number">2</Data>'));
  assert.ok(xml.includes('<Data ss:Type="Number">30</Data>'));

  const empty = reportToExcelXml({ title: 'Nothing', generatedAt: 'x', tables: [] });
  assert.match(empty, /<Worksheet ss:Name="Report">/);
  assert.ok(empty.endsWith('</Workbook>\n'));
  assertXmlTagBalance(empty, ['Workbook', 'Worksheet', 'Table']);
});

/* -------------------------------------------------------------------- PDF */

test('reportToPdf produces a valid PDF 1.4 with correct objects, escaped ASCII text, stream lengths and byte-accurate xref offsets', () => {
  const report: ReportDocument = {
    title: 'Quarterly (net) \\ review — “Café” → ok',
    generatedAt: '2026-12-18T10:00:00.000Z',
    subtitle: 'Subtitle with (parens) and a fairly long sentence so the wrapper has something to do across lines in the PDF document.',
    tables: [
      {
        title: 'Table (one)',
        columns: ['Cell'],
        rows: [
          ['Total (net) \\ path'],
          ['=SUM(A1)'],
          ['Value (raw)'],
          [42],
          [null],
        ],
      },
    ],
    notes: ['First note with (parentheses) and \\backslash.', 'Second note.'],
  };
  const bytes = reportToPdf(report);
  const parsed = verifyPdf(bytes);
  assert.equal(parsed.pageCount, 1);
  assert.match(parsed.objects.get(2) ?? '', /\/Count 1 >>$/);
  assert.match(parsed.objects.get(3) ?? '', /\/Subtype \/Type1 \/BaseFont \/Helvetica \/Encoding \/WinAnsiEncoding/);
  assert.match(parsed.objects.get(4) ?? '', /\/Subtype \/Type1 \/BaseFont \/Helvetica-Bold /);
  assert.match(parsed.objects.get(5) ?? '', /\/Subtype \/Type1 \/BaseFont \/Courier /);

  const content = parsed.contentByPage[0];
  // Title transliterated to ASCII and PDF-escaped.
  assert.ok(content.includes('(Quarterly \\(net\\) \\\\ review - "Caf?" -> ok) Tj'), 'escaped title');
  assert.ok(content.includes('(Generated 2026-12-18T10:00:00.000Z) Tj'));
  // Table cells: parentheses and backslashes escaped, never raw string terminators.
  assert.ok(content.includes('(Total \\(net\\) \\\\ path) Tj'));
  assert.ok(content.includes('(Value \\(raw\\)) Tj'));
  assert.ok(content.includes('(=SUM\\(A1\\)) Tj'));
  assert.ok(content.includes('(Table \\(one\\)) Tj'));
  assert.ok(content.includes('- First note with \\(parentheses\\) and \\\\backslash.'));
  // Footer with page numbers.
  assert.ok(content.includes('(Page 1 of 1) Tj'));
  // Every parenthesis in a drawn string is balanced (escaped or delimiter).
  assert.ok(!/[^\x09\x0a\x20-\x7e]/.test(content));
  // Deterministic output.
  assert.deepEqual(reportToPdf(report), bytes);

  // Empty report still produces a valid one-page PDF with the header text.
  const empty = verifyPdf(reportToPdf({ title: 'Empty', generatedAt: 'now', tables: [] }));
  assert.equal(empty.pageCount, 1);
  assert.ok(empty.contentByPage[0].includes('(Empty) Tj'));
  assert.ok(empty.contentByPage[0].includes('(Generated now) Tj'));
});

test('reportToPdf paginates long tables, repeats table headers and caps oversized cells', () => {
  const rows: Array<Array<string | number | null>> = [];
  for (let i = 1; i <= 90; i += 1) {
    rows.push(['Row ' + i, 'A description that wraps across a few lines in its narrow monospaced column. '.repeat(2).trim() + ' #' + i, i]);
  }
  const report: ReportDocument = {
    title: 'Big report',
    generatedAt: '2026-12-18T10:00:00.000Z',
    tables: [{ title: 'Long table', columns: ['Item', 'Description', 'Index'], rows }],
  };
  const parsed = verifyPdf(reportToPdf(report));
  assert.ok(parsed.pageCount > 1, 'long table spans multiple pages');
  assert.match(parsed.objects.get(2) ?? '', new RegExp('/Count ' + parsed.pageCount + ' >>$'));
  parsed.contentByPage.forEach((content, index) => {
    assert.ok(content.includes('(Page ' + (index + 1) + ' of ' + parsed.pageCount + ') Tj'), 'footer page ' + (index + 1));
  });
  // Continuation pages repeat the table title and column header row.
  assert.ok(parsed.contentByPage[1].includes('(Long table) Tj'));
  assert.ok(parsed.contentByPage[1].includes('(Description) Tj'));
  assert.ok(parsed.contentByPage[1].includes('(Row)')); // first column is 4 chars wide, so "Row 31" wraps

  // A single oversized cell is capped with an ellipsis and does not loop or overflow.
  const huge = reportToPdf({
    title: 'Huge cell',
    generatedAt: 'now',
    tables: [{ title: 'Huge', columns: ['Blob'], rows: [['x'.repeat(10000)]] }],
  });
  const hugeParsed = verifyPdf(huge);
  assert.equal(hugeParsed.pageCount, 1);
  assert.ok(hugeParsed.contentByPage[0].includes('...'), 'capped cell ends with ellipsis');

  // Notes-only reports and long notes paginate cleanly.
  const notes = verifyPdf(
    reportToPdf({
      title: 'Notes only',
      generatedAt: 'now',
      tables: [],
      notes: Array.from({ length: 30 }, (_, i) => 'Note ' + (i + 1) + ': ' + 'detail '.repeat(25)),
    })
  );
  assert.ok(notes.pageCount >= 1);
  assert.ok(notes.contentByPage[0].includes('(Notes) Tj'));
});

/* ------------------------------------------------------------------- HTML */

test('reportToHtml renders an escaped, printable, self-contained document', () => {
  const report: ReportDocument = {
    title: '<script>alert("t")</script>',
    generatedAt: '<b>2026-12-18</b>',
    subtitle: '" onload="evil()',
    tables: [
      {
        title: '</h2><script>bad()</script>',
        columns: ['<img src=x onerror=1>', 'Safe'],
        rows: [
          ['<script>cell()</script>', 42],
          ['=1+1', null],
        ],
      },
    ],
    notes: ['</li><script>note()</script>', 'Plain & simple'],
  };
  const html = reportToHtml(report);
  assert.ok(html.startsWith('<!doctype html>\n<html lang="en">'));
  assert.ok(html.endsWith('</html>\n'));
  assert.ok(!html.includes('<script'), 'no raw script tags from hostile input');
  assert.ok(!html.includes('<img src=x'), 'no raw img tags from hostile headers');
  assert.ok(!html.includes('<b>2026-12-18</b>'));
  assert.ok(!html.includes('onload="evil()"'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;t&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;/h2&gt;&lt;script&gt;bad()&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=1&gt;'));
  assert.ok(html.includes('&lt;script&gt;cell()&lt;/script&gt;'));
  assert.ok(html.includes('&lt;/li&gt;&lt;script&gt;note()&lt;/script&gt;'));
  assert.ok(html.includes('Plain &amp; simple'));
  assert.ok(html.includes('&quot; onload=&quot;evil()'));
  // Inline CSS for printing, no external resources.
  assert.match(html, /<style>[\s\S]*@media print[\s\S]*<\/style>/);
  assert.ok(html.includes('break-inside'));
  assert.ok(!html.includes('http://') && !html.includes('https://'));
  assert.ok(!html.includes('<link'));
  // Numbers get the numeric class; null cells stay empty.
  assert.ok(html.includes('<td class="num">42</td>'));
  assert.ok(html.includes('<td></td>'));
  assert.ok(html.includes('<th scope="col">'));
  assert.ok(html.includes('Generated &lt;b&gt;2026-12-18&lt;/b&gt;'));
  assert.equal(reportToHtml(report), html); // deterministic
});

/* --------------------------------------------------------------- builders */

test('buildOverviewReport summarizes stats, health, publishing, recent activity, templates/snippets and reviews', () => {
  const activity = Array.from({ length: 12 }, (_, i) => ({
    id: 'evt-' + String(i + 1).padStart(2, '0'),
    type: 'document.edited',
    actor: i % 2 === 0 ? 'Ada' : 'Grace',
    at: '2026-12-18T' + String(i).padStart(2, '0') + ':00:00Z',
    summary: 'Event ' + (i + 1),
    targetPath: 'src/content/docs/voxelworld/blocks.mdx',
  }));
  const report = buildOverviewReport({
    generatedAt: '2026-12-18T12:00:00.000Z',
    stats: { projects: 2, pages: 14, words: 5400, headings: 120, assets: 9 },
    healthSummary: { errors: 1, warnings: 4, recommendations: 7 },
    publishing: {
      status: 'published',
      branch: 'main',
      latestCommit: 'abc1234',
      latestCommitMessage: 'docs: update blocks',
      latestCommitAt: '2026-12-18T11:00:00Z',
      workflowRunUrl: 'https://github.com/ITSSELINASOON/project-documentation/actions/runs/1',
      siteUrl: 'https://itsselinasoon.github.io/project-documentation/',
      lastPublishedAt: '2026-12-18T11:05:00Z',
      pendingDrafts: 2,
      pendingReviews: 1,
    },
    activity,
    templates: [{ id: 't1' }, { id: 't2' }, { id: 't3' }],
    snippets: 2,
    reviews: [
      { id: 'r1', title: 'Blocks update', path: 'src/content/docs/voxelworld/blocks.mdx', status: 'open', author: 'Ada', reviewers: ['Grace', 'Linus'], updatedAt: '2026-12-18T10:00:00Z' },
      { id: 'r2', path: 'src/content/docs/voxelworld/api/world.mdx', status: 'approved', author: 'Grace', reviewers: [], createdAt: '2026-12-17T10:00:00Z' },
    ],
  });

  assert.equal(report.title, 'Documentation overview');
  assert.equal(report.generatedAt, '2026-12-18T12:00:00.000Z');
  assert.equal(report.subtitle, '2 project(s), 14 page(s), 5400 words');
  assert.deepEqual(report.tables.map((table) => table.title), ['Content summary', 'Health summary', 'Publishing', 'Recent activity', 'Reviews']);
  assert.deepEqual(report.tables[0].rows, [
    ['Projects', 2],
    ['Pages', 14],
    ['Words', 5400],
    ['Headings', 120],
    ['Assets', 9],
    ['Templates', 3],
    ['Snippets', 2],
    ['Reviews', 2],
  ]);
  assert.deepEqual(report.tables[1].rows, [
    ['Errors', 1],
    ['Warnings', 4],
    ['Recommendations', 7],
  ]);
  const publishingRows = new Map(report.tables[2].rows.map((row) => [row[0], row[1]]));
  assert.equal(publishingRows.get('Status'), 'published');
  assert.equal(publishingRows.get('Branch'), 'main');
  assert.equal(publishingRows.get('Latest commit'), 'abc1234');
  assert.equal(publishingRows.get('Pending drafts'), 2);
  assert.equal(publishingRows.get('Pending reviews'), 1);
  assert.equal(publishingRows.size, 10);

  const activityTable = report.tables[3];
  assert.deepEqual(activityTable.columns, ['When', 'Actor', 'Type', 'Summary', 'Target']);
  assert.equal(activityTable.rows.length, 10, 'recent activity capped at 10');
  assert.equal(activityTable.rows[0][0], '2026-12-18T11:00:00Z');
  assert.equal(activityTable.rows[0][3], 'Event 12');
  assert.equal(activityTable.rows[9][3], 'Event 3');
  assert.ok(activityTable.rows.every((row) => row[4] === 'src/content/docs/voxelworld/blocks.mdx'));

  const reviewTable = report.tables[4];
  assert.deepEqual(reviewTable.columns, ['Title', 'Path', 'Status', 'Author', 'Reviewers', 'Updated']);
  assert.deepEqual(reviewTable.rows[0], [
    'Blocks update',
    'src/content/docs/voxelworld/blocks.mdx',
    'open',
    'Ada',
    'Grace, Linus',
    '2026-12-18T10:00:00Z',
  ]);
  assert.deepEqual(reviewTable.rows[1], [
    'src/content/docs/voxelworld/api/world.mdx',
    'src/content/docs/voxelworld/api/world.mdx',
    'approved',
    'Grace',
    '',
    '2026-12-17T10:00:00Z',
  ]);

  // Optional sections and fields are omitted when not provided; numeric reviews/snippets only add counts.
  const minimal = buildOverviewReport({
    generatedAt: '2026-12-18T12:00:00.000Z',
    stats: { projects: 0, pages: 0, words: 0, headings: 0, assets: 0 },
    healthSummary: { errors: 0, warnings: 0 },
    publishing: { status: 'local-draft' },
    snippets: [{}, {}],
    reviews: 4,
  });
  assert.deepEqual(minimal.tables.map((table) => table.title), ['Content summary', 'Health summary', 'Publishing']);
  assert.deepEqual(minimal.tables[0].rows, [
    ['Projects', 0],
    ['Pages', 0],
    ['Words', 0],
    ['Headings', 0],
    ['Assets', 0],
    ['Snippets', 2],
    ['Reviews', 4],
  ]);
  assert.deepEqual(minimal.tables[1].rows, [
    ['Errors', 0],
    ['Warnings', 0],
  ]);
  assert.deepEqual(minimal.tables[2].rows, [['Status', 'local-draft']]);
  assert.ok(Array.isArray(minimal.notes) && minimal.notes.length > 0);
});

test('buildHealthReport normalizes structural health results and orders issues by severity', () => {
  const withIssues = buildHealthReport({
    generatedAt: '2026-12-18T12:00:00.000Z',
    healthResult: {
      issues: [
        { severity: 'recommendation', code: 'r1', message: 'consider this', path: '/c' },
        { severity: 'warning', code: 'w1', message: 'check this', path: '/b' },
        { severity: 'error', code: 'e2', message: 'broken b', path: '/b' },
        { severity: 'error', code: 'e1', message: 'broken a', path: '/a' },
      ],
      summary: { errors: 5, warnings: 3, recommendations: 2 },
    },
  });
  assert.equal(withIssues.title, 'Content health report');
  assert.equal(withIssues.generatedAt, '2026-12-18T12:00:00.000Z');
  assert.equal(withIssues.subtitle, '5 error(s), 3 warning(s), 2 recommendation(s)');
  assert.deepEqual(withIssues.tables[0], {
    title: 'Health summary',
    columns: ['Severity', 'Count'],
    rows: [
      ['Errors', 5],
      ['Warnings', 3],
      ['Recommendations', 2],
      ['Total issues', 4],
    ],
  });
  assert.deepEqual(withIssues.tables[1].rows, [
    ['error', 'e1', '/a', 'broken a'],
    ['error', 'e2', '/b', 'broken b'],
    ['warning', 'w1', '/b', 'check this'],
    ['recommendation', 'r1', '/c', 'consider this'],
  ]);

  // Pages-only shape computes counts and copies page paths onto issues.
  const pagesOnly = buildHealthReport({
    generatedAt: 'now',
    healthResult: {
      pages: [
        { path: '/one.mdx', issues: [{ severity: 'warning', code: 'w', message: 'warn' }, { severity: 'error', code: 'e', message: 'err' }] },
        { path: '/two.mdx', issues: [{ severity: 'recommendation', code: 'r', message: 'rec' }] },
        { path: '/clean.mdx', issues: [] },
      ],
    },
  });
  assert.equal(pagesOnly.subtitle, '1 error(s), 1 warning(s), 1 recommendation(s)');
  assert.deepEqual(pagesOnly.tables[0].rows, [
    ['Errors', 1],
    ['Warnings', 1],
    ['Recommendations', 1],
    ['Total issues', 3],
  ]);
  assert.deepEqual(pagesOnly.tables[1].rows, [
    ['error', 'e', '/one.mdx', 'err'],
    ['warning', 'w', '/one.mdx', 'warn'],
    ['recommendation', 'r', '/two.mdx', 'rec'],
  ]);

  // Partial summary overrides only the provided severities.
  const partial = buildHealthReport({
    generatedAt: 'now',
    healthResult: {
      issues: [
        { severity: 'error', code: 'e', message: 'err' },
        { severity: 'warning', code: 'w', message: 'warn' },
      ],
      summary: { errors: 2 },
    },
  });
  assert.deepEqual(partial.tables[0].rows, [
    ['Errors', 2],
    ['Warnings', 1],
    ['Recommendations', 0],
    ['Total issues', 2],
  ]);
  assert.ok(partial.tables[1].rows.every((row) => row[2] === ''));

  // Empty result: no invented issues, zero counts and an explanatory note.
  const empty = buildHealthReport({ generatedAt: 'now', healthResult: {} });
  assert.deepEqual(empty.tables[0].rows, [
    ['Errors', 0],
    ['Warnings', 0],
    ['Recommendations', 0],
    ['Total issues', 0],
  ]);
  assert.deepEqual(empty.tables[1].rows, []);
  assert.deepEqual(empty.notes, ['No content health issues were found in this snapshot.']);
});

test('buildContentPerformanceReport reports real totals and rows, and never fabricates values when analytics is unavailable', () => {
  const rows: ContentPerformanceRow[] = [
    {
      path: 'src/content/docs/voxelworld/blocks.mdx',
      title: 'Blocks and the catalog',
      pageviews: 1000,
      visitors: 400,
      healthIssues: 2,
      healthErrors: 1,
      priority: 'high',
      reason: 'High traffic (1000 pageviews, 100% of the busiest page) and 2 health issues (1 error) need attention.',
    },
    {
      path: 'src/content/docs/voxelworld/license.mdx',
      title: 'License',
      pageviews: 10,
      healthIssues: 0,
      healthErrors: 0,
      priority: 'low',
      reason: 'Low traffic (10 pageviews) and no health issues.',
    },
  ];
  const ok = buildContentPerformanceReport({
    generatedAt: '2026-12-18T12:00:00.000Z',
    rows,
    snapshot: {
      provider: 'plausible',
      status: 'ok',
      message: '',
      range: { from: '2026-12-01', to: '2026-12-07' },
      pageviews: 120,
      visitors: 80,
      bounceRate: 0.535,
      durationSeconds: 86,
      fetchedAt: '2026-12-18T11:00:00.000Z',
    },
  });
  assert.equal(ok.title, 'Content performance report');
  assert.equal(ok.subtitle, 'Analytics range 2026-12-01 to 2026-12-07');
  assert.deepEqual(ok.tables.map((table) => table.title), ['Analytics totals', 'Content performance']);
  const totals = new Map(ok.tables[0].rows.map((row) => [row[0], row[1]]));
  assert.equal(totals.get('Provider'), 'Plausible');
  assert.equal(totals.get('Status'), 'ok');
  assert.equal(totals.get('Range'), '2026-12-01 to 2026-12-07');
  assert.equal(totals.get('Pageviews'), 120);
  assert.equal(totals.get('Visitors'), 80);
  assert.equal(totals.get('Bounce rate'), '53.5%');
  assert.equal(totals.get('Average visit duration (s)'), 86);
  assert.equal(totals.get('Fetched at'), '2026-12-18T11:00:00.000Z');
  assert.equal(totals.has('Message'), false);

  assert.deepEqual(ok.tables[1].columns, ['Page', 'Title', 'Pageviews', 'Visitors', 'Health issues', 'Health errors', 'Priority', 'Reason']);
  assert.deepEqual(ok.tables[1].rows[0], [
    'src/content/docs/voxelworld/blocks.mdx',
    'Blocks and the catalog',
    1000,
    400,
    2,
    1,
    'high',
    rows[0].reason,
  ]);
  assert.deepEqual(ok.tables[1].rows[1], [
    'src/content/docs/voxelworld/license.mdx',
    'License',
    10,
    null,
    0,
    0,
    'low',
    rows[1].reason,
  ]);
  assert.ok(ok.notes?.some((note) => note.includes('Priority: high = high-traffic page')));
  assert.ok(!ok.notes?.some((note) => note.includes('no performance rows')));

  // Permission snapshot with no rows: status and message are reported, values stay "Not reported" and rows stay empty.
  const denied = buildContentPerformanceReport({
    generatedAt: '2026-12-18T12:00:00.000Z',
    rows: [],
    snapshot: {
      provider: 'umami',
      status: 'permission',
      message: 'Umami denied access (HTTP 403). Check that the token has permission to read analytics for this site.',
      range: { from: '2026-11-19', to: '2026-12-18' },
      fetchedAt: '2026-12-18T11:30:00.000Z',
    },
  });
  const deniedTotals = new Map(denied.tables[0].rows.map((row) => [row[0], row[1]]));
  assert.equal(deniedTotals.get('Provider'), 'Umami');
  assert.equal(deniedTotals.get('Status'), 'permission');
  assert.equal(deniedTotals.get('Range'), '2026-11-19 to 2026-12-18');
  assert.equal(deniedTotals.get('Pageviews'), 'Not reported');
  assert.equal(deniedTotals.get('Visitors'), 'Not reported');
  assert.equal(deniedTotals.get('Bounce rate'), 'Not reported');
  assert.equal(deniedTotals.get('Average visit duration (s)'), 'Not reported');
  assert.equal(deniedTotals.get('Message'), 'Umami denied access (HTTP 403). Check that the token has permission to read analytics for this site.');
  for (const key of ['Pageviews', 'Visitors', 'Bounce rate', 'Average visit duration (s)']) {
    assert.equal(typeof deniedTotals.get(key), 'string', key + ' is not a fabricated number');
  }
  assert.deepEqual(denied.tables[1].rows, []);
  assert.ok(denied.notes?.some((note) => note.includes('Umami denied access (HTTP 403)')));
  assert.ok(denied.notes?.some((note) => note.includes('No traffic rows are available')));

  // No snapshot at all: only the performance table, with range from the explicit range input.
  const noSnapshot = buildContentPerformanceReport({
    generatedAt: 'now',
    rows: [],
    range: { from: '2026-12-01', to: '2026-12-07' },
    notes: ['Extra note'],
  });
  assert.deepEqual(noSnapshot.tables.map((table) => table.title), ['Content performance']);
  assert.equal(noSnapshot.subtitle, 'Analytics range 2026-12-01 to 2026-12-07');
  assert.deepEqual(noSnapshot.tables[0].rows, []);
  assert.ok(noSnapshot.notes?.includes('Extra note'));
});

test('buildDeploymentReport and buildActivityReport present real deployment and activity data', () => {
  const deployment = buildDeploymentReport({
    generatedAt: '2026-12-18T12:00:00.000Z',
    publishing: { status: 'build-success', branch: 'main', latestCommit: 'abc1234', pendingDrafts: 2, siteUrl: 'https://itsselinasoon.github.io/project-documentation/' },
    deployments: [
      {
        id: 0,
        environment: 'github-pages',
        ref: 'main',
        sha: 'abc1234',
        state: 'success',
        creator: 'github-actions[bot]',
        updatedAt: '2026-12-18T11:10:00Z',
        description: 'Deployed <script>alert(1)</script>',
      },
      { id: 2, environment: 'preview', state: 'pending' },
    ],
    builds: [
      { status: 'built', commit: 'abc1234', createdAt: '2026-12-18T11:00:00Z', duration: 12.5, url: 'https://itsselinasoon.github.io/project-documentation/', errorMessage: '' },
      { status: 'errored', errorMessage: 'Build failed at step (3)' },
    ],
    workflowRuns: [
      { id: 7, name: 'Deploy', event: 'push', branch: 'main', status: 'completed', conclusion: 'success', createdAt: '2026-12-18T11:00:00Z', htmlUrl: 'https://github.com/ITSSELINASOON/project-documentation/actions/runs/7' },
      { id: 8, name: 'CI', status: 'in_progress', conclusion: null },
    ],
  });
  assert.equal(deployment.title, 'Deployment report');
  assert.equal(deployment.subtitle, 'branch main · build-success');
  assert.deepEqual(deployment.tables.map((table) => table.title), ['Publishing status', 'Deployments', 'Pages builds', 'Workflow runs']);
  assert.equal(deployment.tables[0].rows.length, 5);
  assert.deepEqual(deployment.tables[1].rows[0], [
    0,
    'github-pages',
    'main',
    'abc1234',
    'success',
    'github-actions[bot]',
    '2026-12-18T11:10:00Z',
    'Deployed <script>alert(1)</script>',
  ]);
  assert.deepEqual(deployment.tables[1].rows[1], [2, 'preview', null, null, 'pending', null, null, null]);
  assert.deepEqual(deployment.tables[2].rows[0], [
    'built',
    'abc1234',
    '2026-12-18T11:00:00Z',
    12.5,
    'https://itsselinasoon.github.io/project-documentation/',
    null,
  ]);
  assert.deepEqual(deployment.tables[3].rows[0], [
    7,
    'Deploy',
    'push',
    'main',
    'completed',
    'success',
    '2026-12-18T11:00:00Z',
    'https://github.com/ITSSELINASOON/project-documentation/actions/runs/7',
  ]);
  assert.deepEqual(deployment.tables[3].rows[1], [8, 'CI', null, null, 'in_progress', null, null, null]);

  // Optional collections are omitted when absent.
  const bare = buildDeploymentReport({ generatedAt: 'now' });
  assert.deepEqual(bare.tables.map((table) => table.title), ['Publishing status']);
  assert.deepEqual(bare.tables[0].rows, []);
  assert.equal(bare.subtitle, undefined);

  // Activity: newest first, ties broken by id ascending, limit applied.
  const events = [
    { id: 'b', type: 'document.edited', actor: 'Ada', at: '2026-12-18T09:00:00Z', summary: 'B event', targetPath: '/b.mdx', commitSha: 'bbb' },
    { id: 'c', type: 'document.created', actor: 'Grace', at: '2026-12-18T11:00:00Z', summary: 'C event' },
    { id: 'a', type: 'redirect.saved', actor: 'Linus', at: '2026-12-18T09:00:00Z', summary: 'A event', commitSha: 'aaa' },
    { id: 'd', type: 'deployment.published', actor: 'Ada', at: '2026-12-17T09:00:00Z', summary: 'D event' },
  ];
  const activity = buildActivityReport({ generatedAt: '2026-12-18T12:00:00.000Z', activity: events, limit: 2 });
  assert.equal(activity.title, 'Activity report');
  assert.equal(activity.subtitle, '2 of 4 event(s), newest first');
  assert.deepEqual(activity.tables[0].columns, ['When', 'Actor', 'Type', 'Summary', 'Target', 'Commit']);
  assert.deepEqual(activity.tables[0].rows, [
    ['2026-12-18T11:00:00Z', 'Grace', 'document.created', 'C event', '', ''],
    ['2026-12-18T09:00:00Z', 'Linus', 'redirect.saved', 'A event', '', 'aaa'],
  ]);
  const all = buildActivityReport({ generatedAt: 'x', activity: events });
  assert.deepEqual(all.tables[0].rows.map((row) => row[3]), ['C event', 'A event', 'B event', 'D event']);
  assert.equal(all.tables[0].rows[2][4], '/b.mdx');
  assert.equal(all.tables[0].rows[2][5], 'bbb');

  // Default cap is 100 rows, maximum 1000; empty activity is valid.
  const many = Array.from({ length: 150 }, (_, i) => ({
    id: 'e' + i,
    type: 'document.edited',
    actor: 'Ada',
    at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    summary: 'Event ' + i,
  }));
  const capped = buildActivityReport({ generatedAt: 'x', activity: many });
  assert.equal(capped.tables[0].rows.length, 100);
  assert.equal(capped.subtitle, '100 of 150 event(s), newest first');
  const emptyActivity = buildActivityReport({ generatedAt: 'x', activity: [] });
  assert.deepEqual(emptyActivity.tables[0].rows, []);
  assert.equal(emptyActivity.subtitle, '0 of 0 event(s), newest first');
});

/* ------------------------------------------------------- end-to-end exports */

test('all export formats agree on a real report and neutralise hostile text and formulas', () => {
  const hostileSummary = '=HYPERLINK("http://evil.example","click")';
  const report = buildOverviewReport({
    generatedAt: '2026-12-18T12:00:00.000Z',
    stats: { projects: 1, pages: 2, words: 3, headings: 4, assets: 5 },
    healthSummary: { errors: 0, warnings: 1, recommendations: 0 },
    publishing: { status: 'published', branch: 'main' },
    activity: [
      {
        id: 'e1',
        type: 'document.edited',
        actor: '<script>alert(1)</script>',
        at: '2026-12-18T11:00:00Z',
        summary: hostileSummary,
        targetPath: 'src/content/docs/x.mdx',
      },
      { id: 'e2', type: 'comment.created', actor: 'Ada', at: '2026-12-18T10:00:00Z', summary: '+1 and @mention' },
    ],
    templates: 2,
    snippets: 1,
  });

  // CSV files: one per table, formula strings neutralised with a leading apostrophe.
  const csvFiles = reportToCsvFiles(report);
  assert.equal(csvFiles.length, report.tables.length);
  assert.equal(new Set(csvFiles.map((file) => file.filename)).size, csvFiles.length);
  assert.ok(csvFiles.every((file) => file.filename.endsWith('.csv')));
  const activityCsv = csvFiles.find((file) => file.filename.includes('recent-activity'))!;
  assert.ok(activityCsv.content.includes('"\'=HYPERLINK(""http://evil.example"",""click"")"'));
  assert.ok(!activityCsv.content.includes('\r\n=HYPERLINK'));
  assert.ok(!activityCsv.content.includes(',=HYPERLINK'));
  assert.ok(activityCsv.content.includes("'+1 and @mention"));
  const combinedCsv = reportToCsv(report);
  assert.ok(!combinedCsv.includes('\n=HYPERLINK'));
  assert.ok(!combinedCsv.includes('\r\n=HYPERLINK'));

  // Excel XML: hostile strings are String cells, never formula cells, and XML-escaped.
  const xml = reportToExcelXml(report);
  assert.equal((xml.match(/<Worksheet /g) ?? []).length, report.tables.length);
  assert.ok(!xml.includes('ss:Formula'));
  assert.ok(!xml.includes('<script>'));
  assert.ok(xml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(xml.includes('<Data ss:Type="String">=HYPERLINK(&quot;http://evil.example&quot;,&quot;click&quot;)</Data>'));
  assertXmlTagBalance(xml, ['Workbook', 'Worksheet', 'Table', 'Row', 'Cell', 'Data']);

  // HTML: escaped, self-contained.
  const html = reportToHtml(report);
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('=HYPERLINK(&quot;http://evil.example&quot;,&quot;click&quot;)'));

  // PDF: valid structure and ASCII content; hostile text is rendered as plain text, not markup.
  const parsed = verifyPdf(reportToPdf(report));
  assert.equal(parsed.pageCount, 1);
  const content = parsed.contentByPage[0];
  const unescaped = content.replace(/\\([()\\])/g, '$1');
  assert.ok(content.includes('(Generated 2026-12-18T12:00:00.000Z) Tj'));
  assert.ok(content.includes('Documentation overview'));
  // Table cells wrap to their monospaced column width, so check for the wrapped fragments.
  assert.ok(unescaped.includes('alert(1)'));
  assert.ok(unescaped.includes('HYPERLINK'));
  assert.ok(unescaped.includes('evil.example'));
  // PDF text is ASCII (non-ASCII replaced with '?') and every drawn string is balanced.
  assert.ok(!/[^\x09\x0a\x20-\x7e]/.test(content));
});
