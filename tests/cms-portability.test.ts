import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  BACKUP_FORMAT,
  ZipError,
  base64ToBytes,
  buildBackupArchive,
  buildImportCommit,
  buildRestoreCommit,
  bytesToBase64,
  crc32,
  createZip,
  detectImportFormat,
  exportDocumentsArchive,
  exportProjectArchive,
  inspectImport,
  mergeBackupRestore,
  planImport,
  readZip,
  readZipAsync,
  restoreBackupPlan,
  validateBackupArchive,
} from '../src/lib/cms/portability.ts';
import type {
  ExportResult,
  ImportInputFile,
  ImportPlan,
  RestoreExistingState,
  ZipReadOptions,
} from '../src/lib/cms/portability.ts';
import { BUILTIN_TEMPLATES } from '../src/lib/cms/content.ts';
import { CMS_PATHS } from '../src/lib/cms/models.ts';
import type { CmsSnippet, CmsTemplate, FolderMetadata, RedirectRule, ReusableBlock } from '../src/lib/cms/models.ts';
import { parsePage } from '../src/lib/editor/page.ts';
import { GitHubClient, GitHubError } from '../src/lib/editor/github.ts';
import { commitPrepared } from '../src/lib/cms/store.ts';
import { FALLBACK_ACCENT, FALLBACK_ACCENT_LIGHT } from '../src/lib/project-meta.ts';
import { createFakeGitHub } from '../scripts/e2e/fake-github.mjs';

/* ================================================================== helpers */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface ZipLayoutEntry {
  central: number;
  local: number;
  data: number;
  nameLen: number;
  compressedSize: number;
  uncompressedSize: number;
}

interface ZipLayout {
  eocd: number;
  cdOffset: number;
  entries: ZipLayoutEntry[];
}

/** Read the header positions of a well-formed archive produced by createZip or makeDeflateZip. */
function zipLayout(bytes: Uint8Array): ZipLayout {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = bytes.length - 22;
  while (eocd >= 0 && view.getUint32(eocd, true) !== 0x06054b50) eocd -= 1;
  assert.ok(eocd >= 0, 'EOCD found');
  const count = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  const entries: ZipLayoutEntry[] = [];
  let cursor = cdOffset;
  for (let index = 0; index < count; index += 1) {
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const local = view.getUint32(cursor + 42, true);
    const localNameLen = view.getUint16(local + 26, true);
    const localExtraLen = view.getUint16(local + 28, true);
    entries.push({
      central: cursor,
      local,
      data: local + 30 + localNameLen + localExtraLen,
      nameLen,
      compressedSize: view.getUint32(cursor + 20, true),
      uncompressedSize: view.getUint32(cursor + 24, true),
    });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return { eocd, cdOffset, entries };
}

function patchAscii(bytes: Uint8Array, offset: number, text: string): void {
  const encoded = encoder.encode(text);
  bytes.set(encoded, offset);
}

/** Replace an entry name in both the central directory and the local header (same byte length). */
function patchEntryName(bytes: Uint8Array, layout: ZipLayout, index: number, newName: string): void {
  const entry = layout.entries[index];
  const encoded = encoder.encode(newName);
  assert.equal(encoded.length, entry.nameLen, 'patched name must keep the same byte length');
  bytes.set(encoded, entry.central + 46);
  bytes.set(encoded, entry.local + 30);
}

function zipView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Build a valid method-8 (deflate) archive with node:zlib, for reader tests only. */
function makeDeflateZip(entries: Array<{ path: string; data: Uint8Array | string }>): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    const raw = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
    const compressed = new Uint8Array(deflateRawSync(raw));
    const checksum = crc32(raw);
    const local = new Uint8Array(30 + name.length + compressed.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 8, true);
    localView.setUint16(10, 0, true);
    localView.setUint16(12, 0x21, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, compressed.length, true);
    localView.setUint32(22, raw.length, true);
    localView.setUint16(26, name.length, true);
    localView.setUint16(28, 0, true);
    local.set(name, 30);
    local.set(compressed, 30 + name.length);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, (3 << 8) | 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 8, true);
    centralView.setUint16(12, 0, true);
    centralView.setUint16(14, 0x21, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, compressed.length, true);
    centralView.setUint32(24, raw.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint32(38, (0o100644 << 16) >>> 0, true);
    centralView.setUint32(42, offset, true);
    central.set(name, 46);

    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(offset + centralSize + 22);
  let cursor = 0;
  for (const part of locals) {
    out.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centrals) {
    out.set(part, cursor);
    cursor += part.length;
  }
  const eocd = new DataView(out.buffer, cursor);
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, centralSize, true);
  eocd.setUint32(16, offset, true);
  return out;
}

function zipErrorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ZipError, 'expected ZipError, got ' + String(err));
    return err.code;
  }
  assert.fail('expected a ZipError to be thrown');
}

const inflateSync = (data: Uint8Array): Uint8Array => new Uint8Array(inflateRawSync(data));

/* ===================================================================== base64 */

test('base64 helpers round-trip binary and text without Buffer', () => {
  assert.equal(bytesToBase64(new Uint8Array([])), '');
  assert.equal(bytesToBase64(encoder.encode('hello')), 'aGVsbG8=');
  assert.equal(bytesToBase64(encoder.encode('héllo ✓')), 'aMOpbGxvIOKckw==');
  assert.deepEqual(base64ToBytes(''), new Uint8Array([]));
  assert.equal(decoder.decode(base64ToBytes('aMOpbGxvIOKckw==')), 'héllo ✓');
  for (const length of [1, 2, 3, 4, 5, 255, 1024]) {
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) bytes[index] = (index * 37 + 11) & 0xff;
    assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
  }
  assert.equal(decoder.decode(base64ToBytes('aGVs\nbG8=')), 'hello', 'whitespace is ignored');
  for (const bad of ['a', 'abc', 'ab=c', '****', 'aGVsbG8===']) {
    assert.throws(() => base64ToBytes(bad), /Invalid base64/);
  }
});

/* ========================================================================= zip */

test('crc32 matches the standard check value', () => {
  assert.equal(crc32('123456789'), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
  assert.equal(crc32(encoder.encode('123456789')), crc32('123456789'));
  assert.equal(crc32('hello'), 0x3610a686);
});

test('createZip/readZip round-trips text, binary, unicode and empty entries deterministically', () => {
  const entries = [
    { path: 'hello.txt', data: 'Hello world' },
    { path: 'folder/ünïcode-文件.txt', data: 'Contenu ✓\n' },
    { path: 'bin/data.bin', data: new Uint8Array([0, 1, 2, 255, 254, 128, 127]) },
    { path: 'empty.txt', data: '' },
  ];
  const zip = createZip(entries);
  assert.ok(zip instanceof Uint8Array);
  const first = readZip(zip);
  assert.deepEqual(first.map((entry) => entry.path), entries.map((entry) => entry.path));
  assert.equal(decoder.decode(first[0].data), 'Hello world');
  assert.equal(decoder.decode(first[1].data), 'Contenu ✓\n');
  assert.deepEqual(Array.from(first[2].data), [0, 1, 2, 255, 254, 128, 127]);
  assert.equal(first[3].data.length, 0);
  for (const entry of first) {
    assert.equal(entry.method, 0);
    assert.equal(entry.crc32, crc32(entry.data));
    assert.equal(entry.compressedSize, entry.data.length);
    assert.equal(entry.uncompressedSize, entry.data.length);
  }
  // Reproducible bytes with the default timestamp; a different date changes the headers.
  assert.deepEqual(createZip(entries), zip);
  assert.notDeepEqual(createZip(entries, { date: new Date(Date.UTC(2026, 4, 6, 7, 8, 9)) }), zip);
  // Empty archive.
  assert.deepEqual(readZip(createZip([])), []);
  // Empty archive is still a valid ZIP: 22-byte EOCD only.
  assert.equal(createZip([]).length, 22);
  // Backslashes are normalised in writer and reader.
  assert.equal(readZip(createZip([{ path: 'a\\b\\c.txt', data: 'x' }]))[0].path, 'a/b/c.txt');
});

test('createZip rejects unsafe, duplicate and colliding paths', () => {
  for (const bad of ['../evil.txt', 'a/../b.txt', '/abs.txt', 'C:/drive.txt', 'a//b.txt', 'a/./b.txt', '', 'bad\u0000name.txt', 'trailing/']) {
    const code = zipErrorCode(() => createZip([{ path: bad, data: 'x' }]));
    assert.equal(code, 'path', 'path rejected: ' + JSON.stringify(bad));
  }
  assert.equal(zipErrorCode(() => createZip([{ path: 'a.txt', data: '1' }, { path: 'a.txt', data: '2' }])), 'duplicate');
  assert.equal(zipErrorCode(() => createZip([{ path: 'A.txt', data: '1' }, { path: 'a.txt', data: '2' }])), 'duplicate');
  assert.equal(zipErrorCode(() => createZip([{ path: 'dir', data: '1' }, { path: 'dir/file.txt', data: '2' }])), 'duplicate');
  assert.equal(zipErrorCode(() => createZip([{ path: 'dir/file.txt', data: '2' }, { path: 'dir', data: '1' }])), 'duplicate');
  assert.equal(zipErrorCode(() => createZip([{ path: 'ok.txt', data: 5 as unknown as string }])), 'invalid-format');
});

test('readZip rejects path traversal, absolute paths, control characters, symlinks, encryption, zip64 and multi-disk archives', () => {
  const base = () => createZip([{ path: 'aa/evil.txt', data: 'payload' }, { path: 'ok.txt', data: 'ok' }]);

  let bytes = base();
  patchEntryName(bytes, zipLayout(bytes), 0, '../evil.txt');
  assert.equal(zipErrorCode(() => readZip(bytes)), 'path');

  bytes = base();
  patchEntryName(bytes, zipLayout(bytes), 0, '/a/evil.txt');
  assert.equal(zipErrorCode(() => readZip(bytes)), 'path');

  bytes = base();
  patchEntryName(bytes, zipLayout(bytes), 0, 'C:/evil.txt');
  assert.equal(zipErrorCode(() => readZip(bytes)), 'path');

  bytes = base();
  patchEntryName(bytes, zipLayout(bytes), 0, 'aa/ev\x00l.txt');
  assert.equal(zipErrorCode(() => readZip(bytes)), 'path');

  // Backslashes in an archive are normalised, not rejected.
  bytes = base();
  patchEntryName(bytes, zipLayout(bytes), 0, 'aa\\evil.txt');
  assert.equal(readZip(bytes)[0].path, 'aa/evil.txt');

  // Symlink (unix mode S_IFLNK in external attributes).
  bytes = base();
  let layout = zipLayout(bytes);
  zipView(bytes).setUint32(layout.entries[0].central + 38, (0o120777 << 16) >>> 0, true);
  assert.equal(zipErrorCode(() => readZip(bytes)), 'path');

  // Encrypted flag (bit 0) in central and local headers.
  bytes = base();
  layout = zipLayout(bytes);
  zipView(bytes).setUint16(layout.entries[0].central + 8, 0x0801, true);
  zipView(bytes).setUint16(layout.entries[0].local + 6, 0x0801, true);
  assert.equal(zipErrorCode(() => readZip(bytes)), 'encrypted');

  // Unsupported compression method.
  bytes = base();
  layout = zipLayout(bytes);
  zipView(bytes).setUint16(layout.entries[0].central + 10, 12, true);
  zipView(bytes).setUint16(layout.entries[0].local + 8, 12, true);
  assert.equal(zipErrorCode(() => readZip(bytes)), 'unsupported');

  // ZIP64 sentinel sizes.
  bytes = base();
  layout = zipLayout(bytes);
  zipView(bytes).setUint32(layout.entries[0].central + 24, 0xffffffff, true);
  assert.equal(zipErrorCode(() => readZip(bytes)), 'zip64');

  // Multi-disk archive.
  bytes = base();
  layout = zipLayout(bytes);
  zipView(bytes).setUint16(layout.eocd + 4, 1, true);
  assert.equal(zipErrorCode(() => readZip(bytes)), 'unsupported');
});

test('readZip rejects duplicate and case-colliding paths', () => {
  let bytes = createZip([{ path: 'aa/evil.txt', data: 'one' }, { path: 'secondx.txt', data: 'two' }]);
  let layout = zipLayout(bytes);
  assert.equal(layout.entries[0].nameLen, layout.entries[1].nameLen);
  patchEntryName(bytes, layout, 1, 'AA/EVIL.TXT');
  assert.equal(zipErrorCode(() => readZip(bytes)), 'duplicate');

  // A file entry that collides with a directory prefix of another entry.
  bytes = createZip([{ path: 'ab', data: 'one' }, { path: 'cd/ef.txt', data: 'two' }]);
  layout = zipLayout(bytes);
  patchEntryName(bytes, layout, 0, 'cd');
  assert.equal(zipErrorCode(() => readZip(bytes)), 'duplicate');
});

test('readZip verifies CRC-32 and sizes', () => {
  let bytes = createZip([{ path: 'data.txt', data: 'hello world' }]);
  let layout = zipLayout(bytes);
  bytes[layout.entries[0].data + 3] ^= 0xff;
  assert.equal(zipErrorCode(() => readZip(bytes)), 'crc');

  bytes = createZip([{ path: 'data.txt', data: 'hello world' }]);
  layout = zipLayout(bytes);
  zipView(bytes).setUint32(layout.entries[0].central + 24, 5, true);
  assert.equal(zipErrorCode(() => readZip(bytes)), 'size');

  // Truncated central directory / garbage input.
  assert.equal(zipErrorCode(() => readZip(new Uint8Array(0))), 'invalid-format');
  assert.equal(zipErrorCode(() => readZip(encoder.encode('this is definitely not a zip archive'))), 'invalid-format');
  assert.equal(zipErrorCode(() => readZip(createZip([{ path: 'a.txt', data: 'abc' }]).slice(0, 40))), 'invalid-format');
});

test('readZip enforces entry count, entry size, total size and compression ratio limits', () => {
  const two = createZip([
    { path: 'a.txt', data: 'a'.repeat(100) },
    { path: 'b.txt', data: 'b'.repeat(100) },
  ]);
  assert.equal(zipErrorCode(() => readZip(two, { limits: { maxEntries: 1 } })), 'limit');
  assert.equal(zipErrorCode(() => readZip(two, { limits: { maxEntryBytes: 50 } })), 'limit');
  assert.equal(zipErrorCode(() => readZip(two, { limits: { maxTotalBytes: 150 } })), 'limit');
  assert.equal(zipErrorCode(() => readZip(two, { limits: { maxCompressionRatio: 0.5 } })), 'limit');
  assert.equal(readZip(two, { limits: { maxEntries: 2, maxEntryBytes: 100, maxTotalBytes: 200, maxCompressionRatio: 1 } }).length, 2);

  // Default limits: a highly compressible deflate bomb is rejected before inflation.
  const bomb = makeDeflateZip([{ path: 'bomb.txt', data: 'a'.repeat(200000) }]);
  assert.equal(zipErrorCode(() => readZip(bomb, { inflateRawSync: inflateSync })), 'limit');
  // Declared size over the entry limit is rejected too.
  const big = makeDeflateZip([{ path: 'big.txt', data: 'abcdef'.repeat(50) }]);
  assert.equal(zipErrorCode(() => readZip(big, { limits: { maxEntryBytes: 20 }, inflateRawSync: inflateSync })), 'limit');
});

test('deflate entries require an inflater; sync, async and platform paths all work', async () => {
  const text = 'hello deflate world '.repeat(40);
  const zip = makeDeflateZip([
    { path: 'compressed.txt', data: text },
    { path: 'stored-idea.bin', data: new Uint8Array([1, 2, 3]) },
  ]);
  assert.equal(zipErrorCode(() => readZip(zip)), 'unsupported');
  const sync = readZip(zip, { inflateRawSync: inflateSync });
  assert.equal(decoder.decode(sync[0].data), text);
  assert.equal(sync[0].method, 8);
  assert.deepEqual(Array.from(sync[1].data), [1, 2, 3]);

  const viaOption = await readZipAsync(zip, { inflateRaw: async (data) => new Uint8Array(inflateRawSync(data)) });
  assert.equal(decoder.decode(viaOption[0].data), text);

  if (typeof (globalThis as { DecompressionStream?: unknown }).DecompressionStream === 'function') {
    const platform = await readZipAsync(zip);
    assert.equal(decoder.decode(platform[0].data), text);
    assert.deepEqual(Array.from(platform[1].data), [1, 2, 3]);
  }

  // Corrupt compressed bytes fail cleanly as a ZipError.
  const corrupt = zip.slice();
  const layout = zipLayout(corrupt);
  corrupt[layout.entries[0].data + 2] ^= 0xff;
  try {
    readZip(corrupt, { inflateRawSync: inflateSync });
    assert.fail('expected corrupt deflate data to be rejected');
  } catch (err) {
    assert.ok(err instanceof ZipError);
    assert.ok(['inflate', 'crc', 'size'].includes(err.code), 'unexpected code ' + err.code);
  }
  // A throwing inflater is reported as an inflate error.
  assert.equal(
    zipErrorCode(() =>
      readZip(zip, {
        inflateRawSync: () => {
          throw new Error('boom');
        },
      })
    ),
    'inflate'
  );
});

/* ============================================================= format detect */

test('detectImportFormat recognises Docusaurus, MkDocs, VuePress, VitePress, GitBook and plain Markdown/MDX', () => {
  const f = (path: string, content = ''): ImportInputFile => ({ path, content });
  assert.equal(detectImportFormat([f('docs/a.md'), f('docusaurus.config.ts')]), 'docusaurus');
  assert.equal(detectImportFormat([f('package.json', '{"dependencies":{"@docusaurus/core":"3.0.0"}}'), f('docs/a.md')]), 'docusaurus');
  assert.equal(detectImportFormat([f('docs/a.md'), f('sidebars.js')]), 'docusaurus');
  assert.equal(detectImportFormat([f('docs/a.md'), f('mkdocs.yml', 'site_name: X')]), 'mkdocs');
  assert.equal(detectImportFormat([f('docs/a.md'), f('docs/.vitepress/config.ts')]), 'vitepress');
  assert.equal(detectImportFormat([f('docs/a.md'), f('docs/.vuepress/config.js')]), 'vuepress');
  assert.equal(detectImportFormat([f('README.md'), f('book.json', '{}')]), 'gitbook');
  assert.equal(detectImportFormat([f('README.md'), f('SUMMARY.md', '* [Home](README.md)')]), 'gitbook');
  assert.equal(detectImportFormat([f('page.mdx'), f('other.mdx')]), 'mdx');
  assert.equal(detectImportFormat([f('a.md'), f('b.mdx')]), 'mdx');
  assert.equal(detectImportFormat([f('a.md'), f('b.md')]), 'markdown');
  assert.equal(detectImportFormat([f('assets/logo.png')]), 'generic');
  assert.equal(detectImportFormat([]), 'generic');
});

/* ================================================================ import plan */

const CONTENT_ROOT = 'src/content/docs';

test('Docusaurus import maps sidebar fields, rewrites links and images, and reports gaps without dropping content', () => {
  const files: ImportInputFile[] = [
    { path: 'docusaurus.config.ts', content: 'export default {};' },
    { path: 'sidebars.ts', content: 'export default {};' },
    { path: 'package.json', content: '{"name":"site","dependencies":{"@docusaurus/core":"3.0.0"}}' },
    {
      path: 'docs/intro.md',
      content: [
        '---',
        'sidebar_position: 2',
        "sidebar_label: 'Start here'",
        'slug: /start',
        'id: intro',
        '---',
        '',
        'import Tabs from "@theme/Tabs";',
        '',
        '# Ignored heading',
        '',
        'See [Next](guide/next.md), [absolute](/docs/guide/next), [broken](/docs/guide/gone) and [gone](guide/gone.md).',
        '',
        '![Shot](images/shot.png)',
        '![Missing](images/nope.png)',
        '',
        '<Tabs><TabItem>Hi</TabItem></Tabs>',
        '',
      ].join('\n'),
    },
    { path: 'docs/guide/next.md', content: '---\ntitle: Next steps\n---\n\nBack to [intro](../intro.md).\n' },
    { path: 'docs/images/shot.png', content: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
    { path: 'static/img/logo.png', content: new Uint8Array([1, 2, 3, 4]) },
    { path: 'blog/post.md', content: '---\ntitle: Post\n---\n\nPost' },
    { path: 'versioned_docs/version-1/old.md', content: '# Old\n' },
    { path: 'docs/extra.pdf', content: 'pdf' },
    { path: 'src/css/custom.css', content: 'body {}' },
  ];
  const plan = planImport(files, { contentRoot: CONTENT_ROOT, targetProjectSlug: 'imported' });
  assert.equal(plan.format, 'docusaurus');
  assert.equal(plan.targetProjectSlug, 'imported');
  assert.equal(plan.targetFolder, '');

  const bySource = new Map(plan.files.map((file) => [file.sourcePath, file]));
  const intro = bySource.get('docs/intro.md');
  assert.ok(intro);
  assert.equal(intro.kind, 'page');
  assert.equal(intro.action, 'create');
  assert.equal(intro.targetPath, CONTENT_ROOT + '/imported/intro.mdx');
  assert.equal(intro.convertedFrom, 'docusaurus');
  assert.equal(intro.title, 'Start here');
  const introSource = String(intro.content);
  const introPage = parsePage(introSource);
  assert.equal(introPage.meta.title, 'Start here');
  assert.equal(introPage.meta.sidebarLabel, 'Start here');
  assert.equal(introPage.meta.sidebarOrder, 2);
  assert.ok(!/sidebar_position|sidebar_label/.test(introPage.frontmatter), 'Docusaurus fields are replaced by Starlight sidebar fields');
  assert.match(introPage.frontmatter, /^slug: \/start$/m);
  assert.match(introPage.frontmatter, /^id: intro$/m);
  assert.ok(introPage.body.includes('See [Next](../guide/next/), [absolute](../guide/next/), [broken](/docs/guide/gone) and [gone](guide/gone.md).'));
  assert.ok(introPage.body.includes('![Shot](./images/shot.png)'));
  assert.ok(introPage.body.includes('![Missing](images/nope.png)'), 'missing image reference is preserved');
  assert.ok(introPage.body.includes('import Tabs from "@theme/Tabs";'), 'unsupported imports are preserved');
  assert.ok(introPage.body.includes('<Tabs><TabItem>Hi</TabItem></Tabs>'), 'unsupported JSX is preserved');
  assert.ok(intro.warnings.some((warning) => /No title in frontmatter/i.test(warning)));
  assert.ok(intro.warnings.some((warning) => /slug/.test(warning)));
  assert.ok(intro.warnings.some((warning) => /"id"/.test(warning)));
  assert.ok(intro.warnings.some((warning) => /not migrated/.test(warning) && /@theme\/Tabs/.test(warning)));
  assert.ok(intro.warnings.some((warning) => /JSX components/.test(warning) && /Tabs/.test(warning)));

  const next = bySource.get('docs/guide/next.md');
  assert.ok(next);
  assert.equal(next.targetPath, CONTENT_ROOT + '/imported/guide/next.mdx');
  assert.equal(parsePage(String(next.content)).meta.title, 'Next steps');
  assert.ok(parsePage(String(next.content)).body.includes('Back to [intro](../../intro/).'), 'relative links are rewritten to route URLs');

  const shot = bySource.get('docs/images/shot.png');
  assert.ok(shot);
  assert.equal(shot.kind, 'asset');
  assert.equal(shot.action, 'create');
  assert.equal(shot.targetPath, CONTENT_ROOT + '/imported/images/shot.png');
  assert.deepEqual(Array.from(shot.content as Uint8Array), [0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const logo = bySource.get('static/img/logo.png');
  assert.ok(logo);
  assert.equal(logo.targetPath, CONTENT_ROOT + '/imported/images/img/logo.png');

  // Metadata files are skipped with a reason, never imported as pages.
  for (const meta of ['docusaurus.config.ts', 'sidebars.ts', 'package.json']) {
    const file = bySource.get(meta);
    assert.ok(file, meta + ' planned');
    assert.equal(file.kind, 'metadata');
    assert.equal(file.action, 'skip');
    assert.equal(file.targetPath, '');
    assert.ok(file.warnings.length === 1);
  }

  // Unsupported files are listed explicitly.
  assert.deepEqual(plan.unsupported.map((entry) => entry.path).sort(), [
    'blog/post.md',
    'docs/extra.pdf',
    'src/css/custom.css',
    'versioned_docs/version-1/old.md',
  ]);
  assert.ok(plan.unsupported.some((entry) => entry.path === 'versioned_docs/version-1/old.md' && /Versioned/i.test(entry.reason)));
  assert.ok(plan.unsupported.some((entry) => entry.path === 'docs/extra.pdf' && /Unsupported file type/.test(entry.reason)));
  for (const entry of plan.unsupported) {
    const planned = bySource.get(entry.path);
    assert.ok(planned);
    assert.equal(planned.kind, 'unsupported');
    assert.equal(planned.action, 'skip');
  }

  assert.deepEqual(plan.missingAssets, ['docs/intro.md -> images/nope.png']);
  assert.deepEqual(plan.brokenLinks, ['docs/intro.md -> /docs/guide/gone', 'docs/intro.md -> guide/gone.md']);
  assert.deepEqual(plan.summary, {
    pages: 2,
    assets: 2,
    collisions: 0,
    skipped: 7,
    unsupported: 4,
    warnings: plan.warnings.length,
    totalFiles: 11,
  });
  assert.ok(plan.warnings.some((warning) => warning.path === 'docs/intro.md' && warning.code === 'collision') === false);
  assert.equal(inspectImport, planImport);

  // Commit plan: only creates, expected SHAs null, binary assets base64-encoded.
  const commit = buildImportCommit(plan);
  assert.equal(commit.files.length, 4);
  assert.deepEqual(Object.keys(commit.expectedShas).sort(), [
    CONTENT_ROOT + '/imported/guide/next.mdx',
    CONTENT_ROOT + '/imported/images/img/logo.png',
    CONTENT_ROOT + '/imported/images/shot.png',
    CONTENT_ROOT + '/imported/intro.mdx',
  ]);
  for (const path of Object.keys(commit.expectedShas)) assert.equal(commit.expectedShas[path], null);
  const introCommit = commit.files.find((file) => file.path.endsWith('/intro.mdx'));
  assert.ok(introCommit);
  assert.equal(introCommit.encoding, 'utf-8');
  assert.equal(introCommit.content, introSource);
  const shotCommit = commit.files.find((file) => file.path.endsWith('/images/shot.png'));
  assert.ok(shotCommit);
  assert.equal(shotCommit.encoding, 'base64');
  assert.deepEqual(Array.from(base64ToBytes((shotCommit.content as { base64: string }).base64)), [0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  assert.equal(commit.skipped.length, plan.files.length - 4);
  assert.ok(commit.skipped.some((entry) => entry.sourcePath === 'docs/extra.pdf'));
  assert.match(commit.message, /import 2 pages and 2 images into imported/);
  assert.deepEqual(commit.missingAssets, plan.missingAssets);
  assert.deepEqual(commit.brokenLinks, plan.brokenLinks);
  assert.equal(buildImportCommit(plan, { message: ' custom ' }).message, 'custom');
});

test('MkDocs import maps nav labels and order, and follows docs_dir', () => {
  const files: ImportInputFile[] = [
    {
      path: 'mkdocs.yml',
      content: [
        'site_name: My Docs',
        'docs_dir: docs',
        'nav:',
        '  - Home: index.md',
        '  - Guide:',
        '      - Install: guide/install.md',
        '      - Configure: guide/configure.md',
        '  - Reference: api.md',
      ].join('\n'),
    },
    { path: 'docs/index.md', content: '---\ntitle: Welcome\n---\n\nStart with [install](guide/install.md).\n' },
    { path: 'docs/guide/install.md', content: '# Install\n\nThen [configure](configure.md) or go [home](../index.md).\n' },
    { path: 'docs/guide/configure.md', content: '---\ntitle: Configure\n---\n\nText\n' },
    { path: 'docs/api.md', content: '---\ntitle: API\n---\n\nText\n' },
    { path: 'docs/images/diagram.png', content: new Uint8Array([9, 8, 7]) },
  ];
  const plan = planImport(files, { contentRoot: CONTENT_ROOT, targetProjectSlug: 'mkdocs-import' });
  assert.equal(plan.format, 'mkdocs');
  const bySource = new Map(plan.files.map((file) => [file.sourcePath, file]));
  const page = (source: string) => {
    const file = bySource.get(source);
    assert.ok(file, source + ' planned');
    assert.equal(file.kind, 'page');
    return parsePage(String(file.content));
  };
  const index = page('docs/index.md');
  assert.equal(index.meta.title, 'Welcome');
  assert.equal(index.meta.sidebarLabel, 'Home');
  assert.equal(index.meta.sidebarOrder, 1);
  assert.ok(index.body.includes('Start with [install](./guide/install/).'));

  const install = page('docs/guide/install.md');
  assert.equal(install.meta.title, 'Install');
  assert.equal(install.meta.sidebarLabel, 'Install');
  assert.equal(install.meta.sidebarOrder, 2);
  assert.ok(install.body.includes('[configure](../configure/)'));
  assert.ok(install.body.includes('[home](../../)'));
  assert.ok(bySource.get('docs/guide/install.md')?.warnings.some((warning) => /No title in frontmatter/.test(warning)));

  const configure = page('docs/guide/configure.md');
  assert.equal(configure.meta.title, 'Configure');
  assert.equal(configure.meta.sidebarLabel, 'Configure');
  assert.equal(configure.meta.sidebarOrder, 3);
  const api = page('docs/api.md');
  assert.equal(api.meta.title, 'API');
  assert.equal(api.meta.sidebarLabel, 'Reference');
  assert.equal(api.meta.sidebarOrder, 4);

  const diagram = bySource.get('docs/images/diagram.png');
  assert.ok(diagram);
  assert.equal(diagram.targetPath, CONTENT_ROOT + '/mkdocs-import/images/diagram.png');
  assert.equal(bySource.get('mkdocs.yml')?.kind, 'metadata');
  assert.equal(bySource.get('mkdocs.yml')?.action, 'skip');
  assert.deepEqual(plan.missingAssets, []);
  assert.deepEqual(plan.brokenLinks, []);

  // Custom docs_dir.
  const custom = planImport(
    [
      { path: 'mkdocs.yml', content: 'docs_dir: documentation\nnav:\n  - Start: start.md\n  - Deep: guide/deep.md\n' },
      { path: 'documentation/start.md', content: '# Start\n\nGo to [deep](guide/deep.md).\n' },
      { path: 'documentation/guide/deep.md', content: '---\ntitle: Deep\n---\n\nBody\n' },
      { path: 'other/ignored.md', content: '# Ignored\n' },
    ],
    { contentRoot: CONTENT_ROOT, targetProjectSlug: 'custom-docs' }
  );
  assert.equal(custom.format, 'mkdocs');
  const start = custom.files.find((file) => file.sourcePath === 'documentation/start.md');
  assert.ok(start);
  assert.equal(start.targetPath, CONTENT_ROOT + '/custom-docs/start.mdx');
  assert.equal(parsePage(String(start.content)).meta.sidebarLabel, 'Start');
  assert.equal(parsePage(String(start.content)).meta.sidebarOrder, 1);
  assert.ok(parsePage(String(start.content)).body.includes('[deep](../guide/deep/)'));
  assert.ok(custom.unsupported.some((entry) => entry.path === 'other/ignored.md'));
});

test('VitePress and VuePress imports map home layouts to splash and preserve unknown frontmatter with warnings', () => {
  const vitepress = planImport(
    [
      { path: 'docs/.vitepress/config.ts', content: 'export default {};' },
      { path: 'docs/index.md', content: '---\nlayout: home\ntitle: My Site\n---\n\nWelcome\n' },
      { path: 'docs/guide/a.md', content: '---\ntitle: A\nsidebarDepth: 2\n---\n\nSee [B](b.md).\n' },
      { path: 'docs/guide/b.md', content: '---\ntitle: B\n---\n\nBack to [A](./a.md#top).\n' },
    ],
    { contentRoot: CONTENT_ROOT, targetProjectSlug: 'vitepress-import' }
  );
  assert.equal(vitepress.format, 'vitepress');
  const vp = new Map(vitepress.files.map((file) => [file.sourcePath, file]));
  assert.equal(vp.get('docs/.vitepress/config.ts')?.kind, 'metadata');
  const home = parsePage(String(vp.get('docs/index.md')?.content));
  assert.equal(home.meta.template, 'splash');
  assert.equal(home.meta.title, 'My Site');
  assert.ok(!/^layout:/m.test(home.frontmatter));
  assert.ok(vp.get('docs/index.md')?.warnings.some((warning) => /splash/i.test(warning)));
  const a = parsePage(String(vp.get('docs/guide/a.md')?.content));
  assert.equal(a.meta.title, 'A');
  assert.ok(a.body.includes('See [B](../b/).'));
  assert.match(a.frontmatter, /^sidebarDepth: 2$/m, 'unknown VuePress field is preserved');
  assert.ok(vp.get('docs/guide/a.md')?.warnings.some((warning) => /sidebarDepth/.test(warning)));
  const b = parsePage(String(vp.get('docs/guide/b.md')?.content));
  assert.ok(b.body.includes('Back to [A](../a/#top).'));
  assert.equal(vp.get('docs/guide/a.md')?.targetPath, CONTENT_ROOT + '/vitepress-import/guide/a.mdx');
  assert.equal(vp.get('docs/.vitepress/config.ts')?.action, 'skip');

  const vuepress = planImport(
    [
      { path: '.vuepress/config.js', content: 'module.exports = {};' },
      { path: 'README.md', content: '---\nhome: true\ntitle: Home\n---\n\nHello [guide](guide.md)\n' },
      { path: 'guide.md', content: '---\ntitle: Guide\n---\n\nBack [home](README.md)\n' },
    ],
    { contentRoot: CONTENT_ROOT, targetProjectSlug: 'vuepress-import' }
  );
  assert.equal(vuepress.format, 'vuepress');
  const vp2 = new Map(vuepress.files.map((file) => [file.sourcePath, file]));
  assert.equal(vp2.get('README.md')?.targetPath, CONTENT_ROOT + '/vuepress-import/index.mdx');
  assert.equal(vp2.get('guide.md')?.targetPath, CONTENT_ROOT + '/vuepress-import/guide.mdx');
  const vueHome = parsePage(String(vp2.get('README.md')?.content));
  assert.equal(vueHome.meta.template, 'splash');
  assert.ok(!/^home:/m.test(vueHome.frontmatter));
  assert.ok(vueHome.body.includes('Hello [guide](./guide/)'));
  const vueGuide = parsePage(String(vp2.get('guide.md')?.content));
  assert.ok(vueGuide.body.includes('Back [home](../)'));
});

test('GitBook import maps SUMMARY.md labels and order, and rewrites README links', () => {
  const plan = planImport(
    [
      { path: 'book.json', content: '{}' },
      { path: 'SUMMARY.md', content: '# Summary\n\n* [Welcome](README.md)\n* [Guide](guide.md)\n  * [Deep](deep/one.md)\n' },
      { path: 'README.md', content: '---\ntitle: Home\n---\n\nSee [Guide](guide.md).\n' },
      { path: 'guide.md', content: '# Guide\n\nGo [home](README.md) or [deep](deep/one.md).\n' },
      { path: 'deep/one.md', content: '---\ntitle: Deep\n---\n\nText\n' },
    ],
    { contentRoot: CONTENT_ROOT, targetProjectSlug: 'gitbook-import' }
  );
  assert.equal(plan.format, 'gitbook');
  const bySource = new Map(plan.files.map((file) => [file.sourcePath, file]));
  assert.equal(bySource.get('book.json')?.kind, 'metadata');
  assert.equal(bySource.get('SUMMARY.md')?.kind, 'metadata');
  assert.equal(bySource.get('README.md')?.targetPath, CONTENT_ROOT + '/gitbook-import/index.mdx');
  const home = parsePage(String(bySource.get('README.md')?.content));
  assert.equal(home.meta.title, 'Home');
  assert.equal(home.meta.sidebarLabel, 'Welcome');
  assert.equal(home.meta.sidebarOrder, 1);
  assert.ok(home.body.includes('See [Guide](./guide/).'));
  const guide = parsePage(String(bySource.get('guide.md')?.content));
  assert.equal(guide.meta.title, 'Guide');
  assert.equal(guide.meta.sidebarLabel, 'Guide');
  assert.equal(guide.meta.sidebarOrder, 2);
  assert.ok(guide.body.includes('Go [home](../) or [deep](../deep/one/).'));
  const deep = parsePage(String(bySource.get('deep/one.md')?.content));
  assert.equal(deep.meta.title, 'Deep');
  assert.equal(deep.meta.sidebarLabel, 'Deep');
  assert.equal(deep.meta.sidebarOrder, 3);
  assert.ok(plan.warnings.some((warning) => warning.path === 'SUMMARY.md' && warning.code === 'gitbook-summary'));
  assert.deepEqual(plan.missingAssets, []);
  assert.deepEqual(plan.brokenLinks, []);
});

test('plain Markdown/MDX import derives titles, rewrites links outside code and warns about preserved MDX', () => {
  const files: ImportInputFile[] = [
    {
      path: 'docs/a.md',
      content: [
        '---',
        'title: A',
        '---',
        '',
        'See [B](b.md) and [code](`b.md`).',
        '',
        '```md',
        '[C](b.md)',
        '```',
        '',
        'Inline `[C](b.md)` stays and so does [missing](nope.md).',
        '',
        '![Pic](images/pic.png)',
        '',
      ].join('\n'),
    },
    {
      path: 'docs/b.md',
      content: 'import X from "./X.astro";\n\n# B heading\n\nBody with <Widget /> and [A](a.md).\n',
    },
    { path: 'docs/images/pic.png', content: new Uint8Array([1, 2, 3]) },
  ];
  const plan = planImport(files, { contentRoot: CONTENT_ROOT, targetProjectSlug: 'plain' });
  assert.equal(plan.format, 'markdown');
  const bySource = new Map(plan.files.map((file) => [file.sourcePath, file]));
  assert.equal(bySource.get('docs/a.md')?.targetPath, CONTENT_ROOT + '/plain/a.mdx');
  const a = parsePage(String(bySource.get('docs/a.md')?.content));
  assert.ok(a.body.includes('See [B](../b/) and [code](`b.md`).'));
  assert.ok(a.body.includes('```md\n[C](b.md)\n```'), 'links inside fenced code are not rewritten');
  assert.ok(a.body.includes('Inline `[C](b.md)` stays and so does [missing](nope.md).'), 'inline code and unresolved links stay as written');
  assert.ok(a.body.includes('![Pic](./images/pic.png)'));

  const b = parsePage(String(bySource.get('docs/b.md')?.content));
  assert.equal(b.meta.title, 'B heading');
  assert.ok(b.body.includes('import X from "./X.astro";'));
  assert.ok(b.body.includes('<Widget />'));
  assert.ok(b.body.includes('[A](../a/)'));
  const bWarnings = bySource.get('docs/b.md')?.warnings ?? [];
  assert.ok(bWarnings.some((warning) => /No title in frontmatter/.test(warning)));
  assert.ok(bWarnings.some((warning) => /\.\/X\.astro/.test(warning)));
  assert.ok(bWarnings.some((warning) => /Widget/.test(warning)));
  assert.deepEqual(plan.brokenLinks, ['docs/a.md -> nope.md']);
  assert.deepEqual(plan.missingAssets, []);

  // MDX-only input keeps the .mdx extension and the mdx format label.
  const mdxPlan = planImport([{ path: 'page.mdx', content: '---\ntitle: X\n---\n\n<Card />\n' }], {
    contentRoot: CONTENT_ROOT,
    targetProjectSlug: 'mdx-project',
  });
  assert.equal(mdxPlan.format, 'mdx');
  assert.equal(mdxPlan.files[0].targetPath, CONTENT_ROOT + '/mdx-project/page.mdx');
  assert.ok(mdxPlan.files[0].warnings.some((warning) => /Card/.test(warning)));

  // Generic (no Markdown at all): everything is unsupported and listed.
  const generic = planImport([{ path: 'data.bin', content: new Uint8Array([1, 2]) }], {
    contentRoot: CONTENT_ROOT,
    targetProjectSlug: 'generic-project',
  });
  assert.equal(generic.format, 'generic');
  assert.equal(generic.summary.pages, 0);
  assert.deepEqual(generic.unsupported.map((entry) => entry.path), ['data.bin']);
  assert.equal(generic.files.length, 1);
  assert.equal(generic.files[0].action, 'skip');

  // Root README becomes index.mdx when there is no index page.
  const readme = planImport(
    [
      { path: 'README.md', content: '# Welcome\n\nRead the [guide](guide.md).\n' },
      { path: 'guide.md', content: '---\ntitle: Guide\n---\n\nBody\n' },
    ],
    { contentRoot: CONTENT_ROOT, targetProjectSlug: 'readme-project' }
  );
  const readmeFiles = new Map(readme.files.map((file) => [file.sourcePath, file]));
  assert.equal(readmeFiles.get('README.md')?.targetPath, CONTENT_ROOT + '/readme-project/index.mdx');
  const readmePage = parsePage(String(readmeFiles.get('README.md')?.content));
  assert.equal(readmePage.meta.title, 'Welcome');
  assert.ok(readmePage.body.includes('[guide](./guide/)'));
});

test('import title derivation ignores fenced code, recovers from invalid frontmatter and survives a broken mkdocs.yml', () => {
  const plan = planImport(
    [
      {
        path: 'docs/code-first.md',
        content: '```bash\n# install deps\nnpm install\n```\n\n# Real Title\n\nBody\n',
      },
      {
        path: 'docs/broken-fm.md',
        content: '---\ntitle: [unclosed\n---\n\n# Recovered\n\nBody text\n',
      },
    ],
    { contentRoot: CONTENT_ROOT, targetProjectSlug: 'code-first' }
  );
  const bySource = new Map(plan.files.map((file) => [file.sourcePath, file]));
  const codeFirst = parsePage(String(bySource.get('docs/code-first.md')?.content));
  assert.equal(codeFirst.meta.title, 'Real Title');
  const broken = bySource.get('docs/broken-fm.md');
  assert.ok(broken);
  assert.ok(broken.warnings.some((warning) => /not valid YAML/i.test(warning)));
  const brokenPage = parsePage(String(broken.content));
  assert.equal(brokenPage.meta.title, 'Recovered');
  assert.ok(brokenPage.body.includes('title: [unclosed'), 'unparseable frontmatter text is preserved in the body');
  assert.ok(brokenPage.body.includes('Body text'));

  const badMkdocs = planImport(
    [
      { path: 'mkdocs.yml', content: 'nav: [unclosed\n' },
      { path: 'docs/a.md', content: '---\ntitle: A\n---\n\nBody\n' },
    ],
    { contentRoot: CONTENT_ROOT, targetProjectSlug: 'mkdocs-bad' }
  );
  assert.equal(badMkdocs.format, 'mkdocs');
  assert.ok(badMkdocs.warnings.some((warning) => warning.code === 'mkdocs-config'));
  assert.equal(badMkdocs.summary.pages, 1);
  assert.equal(parsePage(String(badMkdocs.files.find((file) => file.kind === 'page')?.content)).meta.title, 'A');
});

test('import collisions with existing paths are reported, carry no content and are never committed', () => {
  const files: ImportInputFile[] = [
    { path: 'docs/a.md', content: '---\ntitle: A\n---\n\nHi' },
    { path: 'docs/b.md', content: '---\ntitle: B\n---\n\nHi' },
    { path: 'docs/images/x.png', content: new Uint8Array([1]) },
  ];
  const plan = planImport(files, {
    contentRoot: CONTENT_ROOT,
    targetProjectSlug: 'demo',
    existingPaths: ['SRC/content/docs/demo/a.mdx', 'src/content/docs/demo/images/x.png'],
  });
  const bySource = new Map(plan.files.map((file) => [file.sourcePath, file]));
  const a = bySource.get('docs/a.md');
  assert.equal(a?.action, 'collision');
  assert.equal(a?.kind, 'page');
  assert.equal(a?.content, undefined);
  assert.ok(a?.warnings.some((warning) => /already exists/.test(warning)));
  const x = bySource.get('docs/images/x.png');
  assert.equal(x?.action, 'collision');
  assert.equal(x?.content, undefined);
  const b = bySource.get('docs/b.md');
  assert.equal(b?.action, 'create');
  assert.deepEqual(plan.summary, {
    pages: 1,
    assets: 0,
    collisions: 2,
    skipped: 0,
    unsupported: 0,
    warnings: plan.warnings.length,
    totalFiles: 3,
  });
  assert.equal(plan.warnings.filter((warning) => warning.code === 'collision').length, 2);
  const commit = buildImportCommit(plan);
  assert.deepEqual(commit.files.map((file) => file.path), [CONTENT_ROOT + '/demo/b.mdx']);
  assert.deepEqual(commit.expectedShas, { [CONTENT_ROOT + '/demo/b.mdx']: null });
  assert.equal(commit.skipped.length, 2);
  assert.ok(commit.skipped.every((entry) => /never overwritten/.test(entry.reason)));
  assert.ok(!JSON.stringify(commit.files).includes('"path":"' + CONTENT_ROOT + '/demo/a.mdx"'));
});

test('import handles intra-plan page and asset collisions, target folders and unsafe input paths', () => {
  const plan = planImport(
    [
      { path: 'docs/Foo.md', content: '---\ntitle: Upper\n---\n\nBody' },
      { path: 'docs/foo.md', content: '---\ntitle: Lower\n---\n\nBody' },
      { path: 'docs/images/x.png', content: new Uint8Array([1]) },
      { path: 'static/images/x.png', content: new Uint8Array([2]) },
      { path: '../escape.md', content: '---\ntitle: Bad\n---\n\nBody' },
      { path: 'docs/My Guide.md', content: '---\ntitle: Spaced\n---\n\nBody' },
    ],
    { contentRoot: CONTENT_ROOT, targetProjectSlug: 'demo', targetFolder: 'guides' }
  );
  const bySource = new Map(plan.files.map((file) => [file.sourcePath, file]));
  const upper = bySource.get('docs/Foo.md');
  assert.equal(upper?.action, 'create');
  assert.equal(upper?.targetPath, CONTENT_ROOT + '/demo/guides/foo.mdx');
  const lower = bySource.get('docs/foo.md');
  assert.equal(lower?.action, 'collision');
  assert.equal(lower?.content, undefined);
  assert.ok(lower?.warnings.some((warning) => /Another imported page maps to the same target/.test(warning)));
  assert.equal(bySource.get('docs/My Guide.md')?.targetPath, CONTENT_ROOT + '/demo/guides/my-guide.mdx');
  const assetOne = bySource.get('docs/images/x.png');
  const assetTwo = bySource.get('static/images/x.png');
  assert.equal(assetOne?.action, 'create');
  assert.equal(assetOne?.targetPath, CONTENT_ROOT + '/demo/images/x.png');
  assert.equal(assetTwo?.action, 'create');
  assert.equal(assetTwo?.targetPath, CONTENT_ROOT + '/demo/images/x-2.png');
  assert.deepEqual(Array.from(assetOne?.content as Uint8Array), [1]);
  assert.deepEqual(Array.from(assetTwo?.content as Uint8Array), [2]);
  assert.equal(bySource.get('../escape.md')?.kind, 'unsupported');
  assert.equal(bySource.get('../escape.md')?.action, 'skip');
  assert.ok(plan.unsupported.some((entry) => entry.path === '../escape.md'));
  const commit = buildImportCommit(plan);
  assert.ok(commit.files.every((file) => file.path.startsWith(CONTENT_ROOT + '/demo/')));
  assert.ok(commit.files.some((file) => file.path === CONTENT_ROOT + '/demo/images/x-2.png'));
});

test('planImport validates options and reports a missing project entry', () => {
  const files: ImportInputFile[] = [{ path: 'docs/a.md', content: '---\ntitle: A\n---\n\nBody' }];
  assert.throws(() => planImport(files, { contentRoot: '', targetProjectSlug: 'demo' }), /contentRoot/i);
  assert.throws(() => planImport(files, { contentRoot: '../docs', targetProjectSlug: 'demo' }), /contentRoot/i);
  assert.throws(() => planImport(files, { contentRoot: CONTENT_ROOT, targetProjectSlug: 'Bad Slug' }), /Slug/i);
  assert.throws(() => planImport(files, { contentRoot: CONTENT_ROOT, targetProjectSlug: 'admin' }), /reserved/i);
  assert.throws(() => planImport(files, { contentRoot: CONTENT_ROOT, targetProjectSlug: 'demo', targetFolder: '../x' }), /Target folder/i);
  assert.throws(() => planImport(files, { contentRoot: CONTENT_ROOT, targetProjectSlug: 'demo', targetFolder: 'images' }), /Target folder/i);
  assert.throws(
    () =>
      planImport(
        [...files, { path: 'docs/b.md', content: '---\ntitle: B\n---\n\nBody' }],
        { contentRoot: CONTENT_ROOT, targetProjectSlug: 'demo', maxFiles: 1 }
      ),
    /Too many files/i
  );

  const withProjects = planImport(files, {
    contentRoot: CONTENT_ROOT,
    targetProjectSlug: 'new-project',
    projects: [{ slug: 'voxelworld' }],
  });
  assert.ok(withProjects.warnings.some((warning) => warning.code === 'project-missing'));
  const noWarning = planImport(files, {
    contentRoot: CONTENT_ROOT,
    targetProjectSlug: 'voxelworld',
    projects: [{ slug: 'voxelworld' }],
  });
  assert.ok(!noWarning.warnings.some((warning) => warning.code === 'project-missing'));
});

/* ============================================================ export/restore */

const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 255, 10, 13]);
const EXPORTED_AT = '2026-03-04T05:06:07.000Z';

const customTemplate: CmsTemplate = {
  id: 'team-guide',
  name: 'Team Guide',
  description: 'Our house guide',
  category: 'Guides',
  frontmatter: { sidebar: { order: 4 } },
  body: '## Team\n\nWrite here.\n',
};
const sampleSnippets: CmsSnippet[] = [
  {
    id: 'note-snippet',
    name: 'Note callout',
    description: 'A note admonition',
    category: 'Callouts',
    language: 'markdown',
    content: ':::note\nText\n:::',
    tags: ['note'],
  },
];
const sampleBlocks: ReusableBlock[] = [
  {
    id: 'shared-warning',
    name: 'Shared warning',
    description: 'Warn every page',
    content: ':::caution\nCareful.\n:::',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];
const sampleFolders: FolderMetadata[] = [
  {
    path: 'src/content/docs/voxelworld/guides',
    description: 'How-to guides',
    defaultTemplateId: 'builtin-tutorial',
    order: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  { path: 'src/content/docs/other-project/guides', description: 'Another project', updatedAt: '2026-01-01T00:00:00.000Z' },
];
const sampleRedirects: RedirectRule[] = [
  { id: 'old-guide', source: '/voxelworld/old-guide/', destination: '/voxelworld/guides/', status: 301, enabled: true },
];
const sampleSettings = { version: 1, analytics: { provider: '', siteId: '' }, workspace: { defaultProject: 'voxelworld' } };
const indexPageText = '---\ntitle: VoxelWorld\n---\n\nWelcome to [the guide](guides/saving/).\n';
const savingPageText = '---\ntitle: Saving\n---\n\n![Shot](images/shot.png)\n';

function sampleExport(): ExportResult {
  return exportProjectArchive({
    projectSlug: 'voxelworld',
    pages: [
      { path: 'src/content/docs/voxelworld/index.mdx', text: indexPageText },
      { path: 'src/content/docs/voxelworld/guides/saving.mdx', text: savingPageText },
    ],
    images: [{ path: 'src/content/docs/voxelworld/images/shot.png', base64: bytesToBase64(IMAGE_BYTES) }],
    templates: [BUILTIN_TEMPLATES[0], customTemplate],
    snippets: sampleSnippets,
    blocks: sampleBlocks,
    folders: sampleFolders,
    redirects: sampleRedirects,
    settings: sampleSettings,
    exportedAt: EXPORTED_AT,
  });
}

test('exportProjectArchive writes a complete, deterministic backup with a verifiable manifest', () => {
  const result = sampleExport();
  assert.equal(result.filename, 'voxelworld-backup-2026-03-04.zip');
  assert.ok(result.bytes instanceof Uint8Array);
  assert.equal(buildBackupArchive, exportProjectArchive);

  const manifest = result.manifest;
  assert.equal(manifest.format, BACKUP_FORMAT);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.projectSlug, 'voxelworld');
  assert.equal(manifest.exportedAt, EXPORTED_AT);
  assert.equal(manifest.contentRoot, CONTENT_ROOT);
  assert.deepEqual(manifest.counts, { pages: 2, assets: 1, templates: 1, snippets: 1, blocks: 1, folders: 1, redirects: 1 });
  assert.deepEqual(manifest.files.map((file) => file.path), [
    'content/voxelworld/index.mdx',
    'content/voxelworld/guides/saving.mdx',
    'assets/images/shot.png',
    'cms/templates.json',
    'cms/snippets.json',
    'cms/blocks.json',
    'cms/folders.json',
    'cms/redirects.json',
    'cms/settings.json',
  ]);
  assert.deepEqual(manifest.files.map((file) => file.kind), ['page', 'page', 'asset', 'cms', 'cms', 'cms', 'cms', 'cms', 'cms']);

  const zipEntries = readZip(result.bytes);
  assert.equal(zipEntries[0].path, 'manifest.json');
  assert.deepEqual(JSON.parse(decoder.decode(zipEntries[0].data)), manifest);
  const byPath = new Map(zipEntries.map((entry) => [entry.path, entry.data]));
  assert.equal(decoder.decode(byPath.get('content/voxelworld/index.mdx') as Uint8Array), indexPageText);
  assert.equal(decoder.decode(byPath.get('content/voxelworld/guides/saving.mdx') as Uint8Array), savingPageText);
  assert.deepEqual(Array.from(byPath.get('assets/images/shot.png') as Uint8Array), Array.from(IMAGE_BYTES));
  for (const file of manifest.files) {
    const data = byPath.get(file.path);
    assert.ok(data, 'archive contains ' + file.path);
    assert.equal(file.size, data.length);
    assert.equal(file.crc32, crc32(data));
  }
  // Built-in templates are never persisted; only the custom template is archived.
  const templatesJson = JSON.parse(decoder.decode(byPath.get('cms/templates.json') as Uint8Array));
  assert.deepEqual(templatesJson, { version: 1, templates: [customTemplate] });
  const foldersJson = JSON.parse(decoder.decode(byPath.get('cms/folders.json') as Uint8Array));
  assert.deepEqual(foldersJson.folders.map((folder: FolderMetadata) => folder.path), ['guides']);
  assert.deepEqual(JSON.parse(decoder.decode(byPath.get('cms/snippets.json') as Uint8Array)).snippets, sampleSnippets);
  assert.deepEqual(JSON.parse(decoder.decode(byPath.get('cms/blocks.json') as Uint8Array)).blocks, sampleBlocks);
  assert.deepEqual(JSON.parse(decoder.decode(byPath.get('cms/redirects.json') as Uint8Array)).redirects, sampleRedirects);
  assert.deepEqual(JSON.parse(decoder.decode(byPath.get('cms/settings.json') as Uint8Array)), sampleSettings);

  // Same input -> identical bytes.
  assert.deepEqual(sampleExport().bytes, result.bytes);

  const validation = validateBackupArchive(result.bytes);
  assert.equal(validation.valid, true);
  assert.deepEqual(validation.errors, []);
  assert.deepEqual(validation.warnings, []);
  assert.deepEqual(validation.manifest, manifest);
  assert.deepEqual(validation.summary, manifest.counts);
  assert.equal(validation.entries.length, 10);
  assert.ok(validation.entries.includes('manifest.json'));
  assert.ok(validation.entries.includes('cms/blocks.json'));
});

test('exportProjectArchive only writes optional CMS files that were supplied and validates input', () => {
  const pagesOnly = exportProjectArchive({
    projectSlug: 'docs',
    pages: [{ path: 'src/content/docs/docs/a.mdx', text: '# A\n' }],
    exportedAt: EXPORTED_AT,
  });
  assert.deepEqual(pagesOnly.manifest.files.map((file) => file.path), ['content/docs/a.mdx']);
  assert.deepEqual(pagesOnly.manifest.counts, { pages: 1, assets: 0, templates: 0, snippets: 0, blocks: 0, folders: 0, redirects: 0 });
  assert.equal(validateBackupArchive(pagesOnly.bytes).valid, true);

  assert.throws(() => exportProjectArchive({ projectSlug: 'Bad Slug', pages: [] }), /Slug/i);
  assert.throws(
    () => exportProjectArchive({ projectSlug: 'docs', pages: [], images: [{ path: 'images/x.png', base64: '***' }] }),
    /invalid base64/i
  );
  assert.throws(
    () =>
      exportProjectArchive({
        projectSlug: 'docs',
        pages: [
          { path: 'src/content/docs/docs/a.mdx', text: 'a' },
          { path: 'src/content/docs/docs/A.mdx', text: 'b' },
        ],
      }),
    /more than one file/i
  );
  assert.throws(
    () =>
      exportProjectArchive({
        projectSlug: 'docs',
        contentRoot: '../docs',
        pages: [],
      }),
    /contentRoot/i
  );
});

test('restoreBackupPlan maps pages, assets and CMS data into a new project without overwriting', () => {
  const result = sampleExport();
  const plan = restoreBackupPlan(result.bytes, { targetProjectSlug: 'restored' });
  assert.equal(plan.valid, true);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.projectSlug, 'restored');
  assert.equal(plan.contentRoot, CONTENT_ROOT);
  assert.equal(plan.warnings.filter((warning) => /already exists/.test(warning)).length, 0);
  const byTarget = new Map(plan.files.map((file) => [file.targetPath, file]));
  const index = byTarget.get(CONTENT_ROOT + '/restored/index.mdx');
  assert.ok(index);
  assert.equal(index.kind, 'page');
  assert.equal(index.action, 'create');
  assert.equal(index.archivePath, 'content/voxelworld/index.mdx');
  assert.equal(index.content, indexPageText);
  const saving = byTarget.get(CONTENT_ROOT + '/restored/guides/saving.mdx');
  assert.ok(saving);
  assert.equal(saving.content, savingPageText);
  const image = byTarget.get(CONTENT_ROOT + '/restored/images/shot.png');
  assert.ok(image);
  assert.equal(image.kind, 'asset');
  assert.equal(image.action, 'create');
  assert.deepEqual(Array.from(image.content as Uint8Array), Array.from(IMAGE_BYTES));
  assert.equal(plan.files.length, 3);

  assert.deepEqual(plan.cms.templates, [{ ...customTemplate, builtin: false }]);
  assert.deepEqual(plan.cms.snippets, sampleSnippets);
  assert.deepEqual(plan.cms.blocks, sampleBlocks);
  assert.deepEqual(plan.cms.folders.map((folder) => folder.path), [CONTENT_ROOT + '/restored/guides']);
  assert.equal(plan.cms.folders[0].description, 'How-to guides');
  assert.deepEqual(plan.cms.redirects, sampleRedirects);
  assert.deepEqual(plan.cms.settings, sampleSettings);
  assert.deepEqual(plan.summary, { pages: 2, assets: 1, collisions: 0, templates: 1, snippets: 1, blocks: 1, folders: 1, redirects: 1 });

  const commit = buildRestoreCommit(plan);
  assert.deepEqual(commit.files.map((file) => file.path).sort(), [
    CONTENT_ROOT + '/restored/guides/saving.mdx',
    CONTENT_ROOT + '/restored/images/shot.png',
    CONTENT_ROOT + '/restored/index.mdx',
  ]);
  for (const path of Object.keys(commit.expectedShas)) assert.equal(commit.expectedShas[path], null);
  assert.equal(Object.keys(commit.expectedShas).length, 3);
  assert.equal(commit.skipped.length, 0);
  assert.match(commit.message, /restore 2 pages and 1 images into restored/);
  const imageCommit = commit.files.find((file) => file.path.endsWith('shot.png'));
  assert.equal(imageCommit?.encoding, 'base64');
  assert.deepEqual(Array.from(base64ToBytes((imageCommit?.content as { base64: string }).base64)), Array.from(IMAGE_BYTES));
});

test('restoreBackupPlan refuses collisions and buildRestoreCommit only emits creates', () => {
  const result = sampleExport();
  const plan = restoreBackupPlan(result.bytes, {
    targetProjectSlug: 'restored',
    existingPaths: [CONTENT_ROOT + '/restored/guides/saving.mdx', CONTENT_ROOT + '/restored/images/shot.png'],
  });
  assert.equal(plan.valid, true);
  const byTarget = new Map(plan.files.map((file) => [file.targetPath, file]));
  const saving = byTarget.get(CONTENT_ROOT + '/restored/guides/saving.mdx');
  assert.equal(saving?.action, 'collision');
  assert.equal(saving?.content, undefined);
  assert.ok(saving?.warnings.some((warning) => /will not be overwritten/.test(warning)));
  const image = byTarget.get(CONTENT_ROOT + '/restored/images/shot.png');
  assert.equal(image?.action, 'collision');
  assert.equal(image?.content, undefined);
  assert.equal(byTarget.get(CONTENT_ROOT + '/restored/index.mdx')?.action, 'create');
  assert.equal(plan.summary.collisions, 2);
  assert.equal(plan.summary.pages, 1);
  assert.equal(plan.summary.assets, 0);
  assert.equal(plan.warnings.filter((warning) => /will not be overwritten/.test(warning)).length, 2);

  const commit = buildRestoreCommit(plan);
  assert.deepEqual(commit.files.map((file) => file.path), [CONTENT_ROOT + '/restored/index.mdx']);
  assert.deepEqual(commit.expectedShas, { [CONTENT_ROOT + '/restored/index.mdx']: null });
  assert.equal(commit.skipped.length, 2);
  assert.ok(commit.skipped.every((entry) => /will not be overwritten/.test(entry.reason)));

  // Restoring into the same project with every target already present creates nothing.
  const all = restoreBackupPlan(result.bytes, {
    targetProjectSlug: 'voxelworld',
    existingPaths: [
      CONTENT_ROOT + '/voxelworld/index.mdx',
      CONTENT_ROOT + '/voxelworld/guides/saving.mdx',
      CONTENT_ROOT + '/voxelworld/images/shot.png',
    ],
  });
  assert.equal(all.valid, true);
  assert.ok(all.files.every((file) => file.action === 'collision' && file.content === undefined));
  assert.equal(all.summary.collisions, 3);
  const allCommit = buildRestoreCommit(all);
  assert.deepEqual(allCommit.files, []);
  assert.deepEqual(allCommit.expectedShas, {});
  assert.equal(allCommit.skipped.length, 3);

  // Invalid target slugs and unsafe content roots are rejected.
  const badSlug = restoreBackupPlan(result.bytes, { targetProjectSlug: 'Bad Slug' });
  assert.equal(badSlug.valid, false);
  assert.ok(badSlug.errors.some((error) => /Slug/i.test(error)));
  assert.deepEqual(badSlug.files, []);
  assert.throws(() => buildRestoreCommit(badSlug), /invalid restore plan/i);
  const badRoot = restoreBackupPlan(result.bytes, { targetProjectSlug: 'restored', contentRoot: '../outside' });
  assert.equal(badRoot.valid, false);
});

test('validateBackupArchive detects tampered manifests, missing files, bad checksums and corrupt CMS data', () => {
  const result = sampleExport();
  const original = readZip(result.bytes);
  const rebuild = (entries: Array<{ path: string; data: Uint8Array | string }>): Uint8Array =>
    createZip(entries.map((entry) => ({ path: entry.path, data: entry.data })));
  const mapEntries = (): Array<{ path: string; data: Uint8Array | string }> => original.map((entry) => ({ path: entry.path, data: entry.data }));
  const manifestOf = (entries: Array<{ path: string; data: Uint8Array | string }>): Record<string, unknown> =>
    JSON.parse(decoder.decode(typeof entries[0].data === 'string' ? encoder.encode(entries[0].data) : entries[0].data)) as Record<string, unknown>;
  const withManifest = (mutate: (manifest: Record<string, any>) => void): Uint8Array => {
    const entries = mapEntries();
    const manifest = manifestOf(entries);
    mutate(manifest);
    entries[0] = { path: 'manifest.json', data: JSON.stringify(manifest) };
    return rebuild(entries);
  };

  // Re-zipping the same entries stays valid.
  assert.equal(validateBackupArchive(rebuild(mapEntries())).valid, true);

  // Counts mismatch.
  let validation = validateBackupArchive(withManifest((manifest) => (manifest.counts.pages = 99)));
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /counts\.pages/.test(error)));

  // Missing file listed in the manifest.
  let entries = mapEntries().filter((entry) => entry.path !== 'content/voxelworld/guides/saving.mdx');
  validation = validateBackupArchive(rebuild(entries));
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /does not contain it/.test(error)));

  // Modified content with the old manifest checksum.
  entries = mapEntries().map((entry) => (entry.path === 'content/voxelworld/index.mdx' ? { ...entry, data: 'tampered' } : entry));
  validation = validateBackupArchive(rebuild(entries));
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /failed its checksum/.test(error)));

  // Duplicate manifest entry.
  validation = validateBackupArchive(withManifest((manifest) => manifest.files.push({ ...manifest.files[0] })));
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /more than once/.test(error)));

  // Kind/prefix mismatch.
  validation = validateBackupArchive(withManifest((manifest) => (manifest.files[0].kind = 'asset')));
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /is not under assets\//.test(error)));

  // Unsupported format / version.
  validation = validateBackupArchive(withManifest((manifest) => (manifest.format = 'other-format')));
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /Unsupported backup format/.test(error)));
  validation = validateBackupArchive(withManifest((manifest) => (manifest.version = 2)));
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /Unsupported backup version/.test(error)));

  // Corrupt CMS JSON.
  entries = mapEntries().map((entry) => (entry.path === 'cms/templates.json' ? { ...entry, data: '{not json' } : entry));
  validation = validateBackupArchive(rebuild(entries));
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /cms\/templates\.json is not valid JSON/.test(error)));

  // Extra entries that are not in the manifest are ignored with a warning.
  entries = [...mapEntries(), { path: 'notes/readme.txt', data: 'extra' }];
  validation = validateBackupArchive(rebuild(entries));
  assert.equal(validation.valid, true);
  assert.ok(validation.warnings.some((warning) => /not listed in the manifest/.test(warning)));

  // Flipping a byte in the archive itself is caught by the ZIP CRC check.
  const flipped = result.bytes.slice();
  const layout = zipLayout(flipped);
  flipped[layout.entries[1].data + layout.entries[1].compressedSize - 1] ^= 0xff;
  validation = validateBackupArchive(flipped);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /CRC-32/.test(error)));

  // Not a ZIP at all.
  validation = validateBackupArchive(encoder.encode('plain text, not a backup'));
  assert.equal(validation.valid, false);
  assert.equal(validation.manifest, null);
  assert.ok(validation.errors.length >= 1);
  const invalidPlan = restoreBackupPlan(encoder.encode('plain text, not a backup'), { targetProjectSlug: 'restored' });
  assert.equal(invalidPlan.valid, false);
  assert.deepEqual(invalidPlan.files, []);
  assert.throws(() => buildRestoreCommit(invalidPlan), /invalid restore plan/i);
});

test('exportDocumentsArchive exports only the selected pages and validates as a backup', () => {
  const result = exportDocumentsArchive(
    [
      { path: 'src/content/docs/p/a.mdx', text: '# A\n' },
      { path: 'src/content/docs/p/guide/b.mdx', text: '# B\n' },
      { path: 'src/content/docs/other/c.mdx', text: '# C\n' },
    ],
    { folderPrefix: 'src/content/docs/p', exportedAt: EXPORTED_AT }
  );
  assert.equal(result.filename, 'documents-export-2026-03-04.zip');
  assert.equal(result.manifest.projectSlug, 'documents');
  assert.deepEqual(result.manifest.files.map((file) => file.path), ['content/a.mdx', 'content/guide/b.mdx', 'content/src/content/docs/other/c.mdx']);
  assert.deepEqual(result.manifest.counts, { pages: 3, assets: 0, templates: 0, snippets: 0, blocks: 0, folders: 0, redirects: 0 });
  const validation = validateBackupArchive(result.bytes);
  assert.equal(validation.valid, true);
  const plan = restoreBackupPlan(result.bytes, { targetProjectSlug: 'imported-docs' });
  assert.equal(plan.valid, true);
  const byTarget = new Map(plan.files.map((file) => [file.targetPath, file]));
  assert.equal(byTarget.get(CONTENT_ROOT + '/imported-docs/a.mdx')?.content, '# A\n');
  assert.equal(byTarget.get(CONTENT_ROOT + '/imported-docs/guide/b.mdx')?.content, '# B\n');
  // A string second argument is treated as the folder prefix; no prefix keeps full paths.
  const plain = exportDocumentsArchive([{ path: 'src/content/docs/p/a.mdx', text: '# A\n' }], 'src/content/docs/p');
  assert.deepEqual(plain.manifest.files.map((file) => file.path), ['content/a.mdx']);
  assert.equal(validateBackupArchive(plain.bytes).valid, true);
  assert.throws(() => exportDocumentsArchive([{ path: 'a.mdx', text: 'x' }, { path: 'A.mdx', text: 'y' }]), /more than one file/i);
});

test('backup archives built with deflate entries can be validated and restored with an injected inflater', () => {
  const result = sampleExport();
  const entries = readZip(result.bytes).map((entry) => ({ path: entry.path, data: entry.data }));
  const deflated = makeDeflateZip(entries);
  const options: ZipReadOptions = { inflateRawSync: inflateSync };
  assert.equal(validateBackupArchive(deflated).valid, false, 'sync validation without inflater rejects deflate archives clearly');
  const validation = validateBackupArchive(deflated, options);
  assert.equal(validation.valid, true);
  assert.deepEqual(validation.errors, []);
  const plan = restoreBackupPlan(deflated, { targetProjectSlug: 'restored', zip: options });
  assert.equal(plan.valid, true);
  assert.equal(plan.summary.pages, 2);
  assert.equal(plan.summary.assets, 1);
  assert.equal(plan.files.find((file) => file.kind === 'asset')?.targetPath, CONTENT_ROOT + '/restored/images/shot.png');
});

test('import plans stay JSON-serialisable for UI previews', () => {
  const plan: ImportPlan = planImport(
    [
      { path: 'docs/a.md', content: '---\ntitle: A\n---\n\nBody' },
      { path: 'docs/images/x.png', content: new Uint8Array([1, 2, 3]) },
    ],
    { contentRoot: CONTENT_ROOT, targetProjectSlug: 'demo' }
  );
  const json = JSON.parse(JSON.stringify(plan));
  assert.equal(json.format, 'markdown');
  assert.equal(json.files.length, 2);
  assert.ok(Array.isArray(json.missingAssets));
  assert.ok(Array.isArray(json.brokenLinks));
});

/* ================================================= complete restore merge */

test('backup manifest project metadata is optional, validated and old archives stay valid', () => {
  const withProject = exportProjectArchive({
    projectSlug: 'voxelworld',
    project: { name: ' Voxel World ', description: 'Desc', accent: '#A8C0E8', accentLight: '#3F5F8A', order: 2 },
    pages: [{ path: 'src/content/docs/voxelworld/index.mdx', text: indexPageText }],
    exportedAt: EXPORTED_AT,
  });
  const expectedProject = { name: 'Voxel World', description: 'Desc', accent: '#a8c0e8', accentLight: '#3f5f8a', order: 2 };
  assert.deepEqual(withProject.manifest.project, expectedProject);
  const validation = validateBackupArchive(withProject.bytes);
  assert.equal(validation.valid, true);
  assert.deepEqual(validation.manifest?.project, expectedProject);

  // Old archives without manifest.project still validate and restore.
  const old = sampleExport();
  assert.equal(old.manifest.project, undefined);
  assert.equal(validateBackupArchive(old.bytes).valid, true);

  for (const [project, pattern] of [
    [{ name: '' }, /project\.name/i],
    [{ name: 'X', description: 5 }, /project\.description/i],
    [{ name: 'X', accent: 'red' }, /project\.accent/i],
    [{ name: 'X', accentLight: '#fff' }, /project\.accentLight/i],
    [{ name: 'X', order: 1.5 }, /project\.order/i],
    [{ name: 'X', order: 10000 }, /project\.order/i],
  ] as const) {
    assert.throws(() => exportProjectArchive({ projectSlug: 'voxelworld', pages: [], project: project as never }), pattern);
  }
  assert.throws(() => exportProjectArchive({ projectSlug: 'voxelworld', pages: [], project: [] as never }), /must be an object/i);

  // Tampered manifest project metadata is rejected.
  const entries: Array<{ path: string; data: Uint8Array | string }> = readZip(old.bytes).map((entry) => ({ path: entry.path, data: entry.data }));
  const manifest = JSON.parse(decoder.decode(entries[0].data as Uint8Array));
  manifest.project = { name: 'Bad', accent: 'not-a-colour' };
  entries[0] = { path: 'manifest.json', data: JSON.stringify(manifest) };
  const badProject = validateBackupArchive(createZip(entries));
  assert.equal(badProject.valid, false);
  assert.ok(badProject.errors.some((error) => /manifest project\.accent/i.test(error)));

  // Corrupt redirect rule shape in the archive is rejected by redirect validation.
  const redirectEntries: Array<{ path: string; data: Uint8Array | string }> = readZip(sampleExport().bytes).map((entry) => ({ path: entry.path, data: entry.data }));
  const redirectIndex = redirectEntries.findIndex((entry) => entry.path === 'cms/redirects.json');
  redirectEntries[redirectIndex] = {
    path: 'cms/redirects.json',
    data: JSON.stringify({ version: 1, redirects: [{ id: 'missing-enabled', source: '/a', destination: '/b', status: 301 }] }),
  };
  const badRedirects = validateBackupArchive(createZip(redirectEntries));
  assert.equal(badRedirects.valid, false);
  assert.ok(badRedirects.errors.some((error) => /cms\/redirects\.json is invalid/i.test(error)));
});

test('mergeBackupRestore completes an old archive: pages, assets, all CMS files, settings and projects.json registration', () => {
  const backup = sampleExport(); // old-style archive: no manifest.project
  const plan = restoreBackupPlan(backup.bytes, { targetProjectSlug: 'restored' });
  const existing: RestoreExistingState = {
    templates: { text: null, sha: null },
    snippets: { text: null, sha: null },
    blocks: { text: null, sha: null },
    folders: { text: null, sha: null },
    redirects: { text: null, sha: null },
    settings: { text: null, sha: null },
    projects: { text: null, sha: null },
    projectsFile: 'src/data/projects.json',
  };
  const merge = mergeBackupRestore(plan, existing);
  assert.equal(merge.valid, true, merge.errors.join('; '));
  assert.deepEqual(merge.errors, []);
  assert.deepEqual(merge.collisions, []);
  assert.deepEqual(merge.skipped, []);
  assert.deepEqual(merge.warnings, []);
  assert.deepEqual(
    merge.added.map((entry) => entry.kind + ':' + entry.key),
    [
      'template:team-guide',
      'snippet:note-snippet',
      'block:shared-warning',
      'folder:src/content/docs/restored/guides',
      'redirect:old-guide',
      'settings:.docs-cms/settings.json',
      'project:restored',
    ]
  );
  assert.deepEqual(merge.counts, {
    pages: 2,
    assets: 1,
    fileCollisions: 0,
    added: 7,
    skipped: 0,
    collisions: 0,
    jsonCreate: 7,
    jsonUpdate: 0,
  });

  // Fallback registration defaults derive from the original slug.
  assert.deepEqual(merge.registration, {
    slug: 'restored',
    name: 'Voxelworld',
    description: '',
    accent: FALLBACK_ACCENT,
    accentLight: FALLBACK_ACCENT_LIGHT,
    order: 1,
    fromManifest: false,
  });
  assert.deepEqual(
    merge.jsonFiles.map((file) => [file.path, file.action, file.expectedSha]),
    [
      [CMS_PATHS.templates, 'create', null],
      [CMS_PATHS.snippets, 'create', null],
      [CMS_PATHS.blocks, 'create', null],
      [CMS_PATHS.folders, 'create', null],
      [CMS_PATHS.redirects, 'create', null],
      [CMS_PATHS.settings, 'create', null],
      ['src/data/projects.json', 'create', null],
    ]
  );
  const jsonByPath = new Map(merge.jsonFiles.map((file) => [file.path, file]));
  assert.deepEqual(JSON.parse(jsonByPath.get(CMS_PATHS.templates)!.content), { version: 1, templates: [{ ...customTemplate, builtin: false }] });
  assert.deepEqual(JSON.parse(jsonByPath.get(CMS_PATHS.snippets)!.content), { version: 1, snippets: sampleSnippets });
  assert.deepEqual(JSON.parse(jsonByPath.get(CMS_PATHS.blocks)!.content), { version: 1, blocks: sampleBlocks });
  assert.deepEqual(JSON.parse(jsonByPath.get(CMS_PATHS.folders)!.content).folders.map((folder: FolderMetadata) => folder.path), [CONTENT_ROOT + '/restored/guides']);
  assert.deepEqual(JSON.parse(jsonByPath.get(CMS_PATHS.redirects)!.content), { version: 1, redirects: sampleRedirects });
  assert.deepEqual(JSON.parse(jsonByPath.get(CMS_PATHS.settings)!.content), sampleSettings);
  const projectsFile = jsonByPath.get('src/data/projects.json')!;
  assert.ok(projectsFile.content.endsWith('\n'));
  assert.deepEqual(JSON.parse(projectsFile.content), [
    { slug: 'restored', name: 'Voxelworld', description: '', accent: FALLBACK_ACCENT, accentLight: FALLBACK_ACCENT_LIGHT, order: 1 },
  ]);

  // The single commit plan contains every page, asset and JSON file with pinned expectations.
  const commit = buildRestoreCommit(plan, { message: 'chore(cms): restore backup into restored', merge });
  assert.equal(commit.files.length, 10);
  assert.equal(Object.keys(commit.expectedShas).length, 10);
  for (const path of Object.keys(commit.expectedShas)) assert.equal(commit.expectedShas[path], null);
  assert.equal(commit.skipped.length, 0);
  assert.deepEqual(commit.warnings, []);
  assert.equal(commit.message, 'chore(cms): restore backup into restored');
  assert.deepEqual(
    commit.files.map((file) => file.path).sort(),
    [
      CONTENT_ROOT + '/restored/guides/saving.mdx',
      CONTENT_ROOT + '/restored/images/shot.png',
      CONTENT_ROOT + '/restored/index.mdx',
      CMS_PATHS.blocks,
      CMS_PATHS.folders,
      CMS_PATHS.redirects,
      CMS_PATHS.snippets,
      CMS_PATHS.settings,
      CMS_PATHS.templates,
      'src/data/projects.json',
    ].sort()
  );
  // Legacy buildRestoreCommit(plan) remains page/asset-only.
  assert.equal(buildRestoreCommit(plan).files.length, 3);
  assert.throws(() => buildRestoreCommit(plan, { merge: { ...merge, valid: false, errors: ['bad merge'] } }), /invalid restore merge/i);
});

test('mergeBackupRestore preserves existing projects/CMS entries and unknown fields while skipping collisions', () => {
  const newTemplate: CmsTemplate = { ...customTemplate, id: 'new-template', name: 'New Template' };
  const newBlock: ReusableBlock = { ...sampleBlocks[0], id: 'new-block', name: 'New block' };
  const archiveRedirects: RedirectRule[] = [
    { id: 'old-guide', source: '/voxelworld/old-guide/', destination: '/voxelworld/guides/', status: 301, enabled: true },
    { id: 'legacy-source', source: '/legacy/old/', destination: '/new/', status: 302, enabled: true },
    { id: 'fresh-rule', source: '/fresh-rule/', destination: '/voxelworld/guides/', status: 301, enabled: true },
    { id: 'bad-source', source: 'not-a-path', destination: '/x/', status: 301, enabled: true },
  ];
  const backup = exportProjectArchive({
    projectSlug: 'voxelworld',
    project: { name: 'Restored Project', description: 'From backup', accent: '#ABCDEF', accentLight: '#123456', order: 2 },
    pages: [{ path: 'src/content/docs/voxelworld/index.mdx', text: indexPageText }],
    images: [{ path: 'src/content/docs/voxelworld/images/shot.png', base64: bytesToBase64(IMAGE_BYTES) }],
    templates: [customTemplate, newTemplate],
    snippets: sampleSnippets,
    blocks: [sampleBlocks[0], newBlock],
    folders: sampleFolders,
    redirects: archiveRedirects,
    settings: sampleSettings,
    exportedAt: EXPORTED_AT,
  });

  const existingTemplates = {
    version: 1,
    templates: [{ ...customTemplate, builtin: false, description: 'Existing kept', customTemplateField: 'keep' }],
    templateNote: 'keep',
  };
  const existingSnippet: CmsSnippet = {
    id: 'existing-snippet',
    name: 'Existing snippet',
    description: '',
    category: 'General',
    language: 'text',
    content: 'existing',
    tags: [],
  };
  const existingSnippets = { version: 1, snippets: [existingSnippet], snippetNote: 'keep' };
  const existingBlock = { ...sampleBlocks[0], name: 'Existing block', customBlockField: 'keep' };
  const existingBlocks = {
    version: 1,
    blocks: [existingBlock],
    references: { 'src/content/docs/voxelworld/index.mdx': ['shared-warning'] },
    blockNote: 'keep',
  };
  const existingFolders = {
    version: 1,
    folders: [
      { path: CONTENT_ROOT + '/restored/guides', description: 'Existing folder metadata', updatedAt: '2025-01-01T00:00:00.000Z', customFolderField: 'keep' },
      { path: CONTENT_ROOT + '/voxelworld/guides', description: 'Unrelated folder', updatedAt: '2025-01-01T00:00:00.000Z' },
    ],
    folderNote: 'keep',
  };
  const existingRedirects = {
    version: 1,
    redirects: [
      { id: 'old-guide', source: '/different-source/', destination: '/x/', status: 301, enabled: true, customRedirectField: 'keep' },
      { id: 'other-id', source: '/legacy/old/', destination: '/y/', status: 301, enabled: true },
    ],
    redirectNote: 'keep',
  };
  const existingSettings = {
    version: 1,
    analytics: { provider: 'plausible', siteId: 'site' },
    workspace: { defaultProject: 'other' },
    customSetting: 'keep',
  };
  const existingProjects = [
    {
      slug: 'voxelworld',
      name: 'Voxel World',
      description: 'Existing',
      accent: '#111111',
      accentLight: '#222222',
      order: 1,
      customProjectField: 'keep',
    },
    { slug: 'other', name: 'Other', extra: { nested: true }, order: 5 },
  ];
  const existingState: RestoreExistingState = {
    templates: { text: JSON.stringify(existingTemplates, null, 2) + '\n', sha: 'sha-templates' },
    snippets: { text: JSON.stringify(existingSnippets, null, 2) + '\n', sha: 'sha-snippets' },
    blocks: { text: JSON.stringify(existingBlocks, null, 2) + '\n', sha: 'sha-blocks' },
    folders: { text: JSON.stringify(existingFolders, null, 2) + '\n', sha: 'sha-folders' },
    redirects: { text: JSON.stringify(existingRedirects, null, 2) + '\n', sha: 'sha-redirects' },
    settings: { text: JSON.stringify(existingSettings, null, 2) + '\n', sha: 'sha-settings' },
    projects: { text: JSON.stringify(existingProjects, null, 2) + '\n', sha: 'sha-projects' },
    projectsFile: 'src/data/projects.json',
  };

  const plan = restoreBackupPlan(backup.bytes, { targetProjectSlug: 'restored' });
  assert.equal(plan.valid, true, plan.errors.join('; '));
  const merge = mergeBackupRestore(plan, existingState);
  assert.equal(merge.valid, true, merge.errors.join('; '));
  assert.deepEqual(merge.errors, []);
  assert.deepEqual(merge.registration, {
    slug: 'restored',
    name: 'Restored Project',
    description: 'From backup',
    accent: '#abcdef',
    accentLight: '#123456',
    order: 2,
    fromManifest: true,
  });
  assert.deepEqual(
    merge.added.map((entry) => entry.kind + ':' + entry.key),
    ['template:new-template', 'snippet:note-snippet', 'block:new-block', 'redirect:fresh-rule', 'project:restored']
  );
  assert.deepEqual(
    merge.collisions.map((entry) => entry.kind + ':' + entry.key),
    [
      'template:team-guide',
      'block:shared-warning',
      'folder:' + CONTENT_ROOT + '/restored/guides',
      'redirect:old-guide',
      'redirect:legacy-source',
      'settings:' + CMS_PATHS.settings,
    ]
  );
  assert.deepEqual(
    merge.skipped.map((entry) => entry.kind + ':' + entry.key),
    [
      'template:team-guide',
      'block:shared-warning',
      'folder:' + CONTENT_ROOT + '/restored/guides',
      'redirect:old-guide',
      'redirect:legacy-source',
      'redirect:bad-source',
      'settings:' + CMS_PATHS.settings,
    ]
  );
  assert.ok(merge.skipped.every((entry) => typeof entry.reason === 'string' && entry.reason.length > 0));
  assert.ok(merge.warnings.some((warning) => /Redirect "bad-source" skipped/.test(warning)));
  assert.ok(merge.warnings.some((warning) => /already exists/.test(warning)));
  assert.deepEqual(merge.counts, {
    pages: 1,
    assets: 1,
    fileCollisions: 0,
    added: 5,
    skipped: 7,
    collisions: 6,
    jsonCreate: 0,
    jsonUpdate: 5,
  });

  assert.deepEqual(
    merge.jsonFiles.map((file) => [file.path, file.action, file.expectedSha]),
    [
      [CMS_PATHS.templates, 'update', 'sha-templates'],
      [CMS_PATHS.snippets, 'update', 'sha-snippets'],
      [CMS_PATHS.blocks, 'update', 'sha-blocks'],
      [CMS_PATHS.redirects, 'update', 'sha-redirects'],
      ['src/data/projects.json', 'update', 'sha-projects'],
    ]
  );
  const byPath = new Map(merge.jsonFiles.map((file) => [file.path, file]));
  assert.equal(byPath.has(CMS_PATHS.folders), false, 'all-colliding folders file is not rewritten');
  assert.equal(byPath.has(CMS_PATHS.settings), false, 'existing settings are preserved');

  const templatesNext = JSON.parse(byPath.get(CMS_PATHS.templates)!.content);
  assert.equal(templatesNext.templateNote, 'keep');
  assert.deepEqual(templatesNext.templates[0], existingTemplates.templates[0]);
  assert.equal(templatesNext.templates[1].id, 'new-template');
  assert.equal(templatesNext.templates.length, 2);

  const snippetsNext = JSON.parse(byPath.get(CMS_PATHS.snippets)!.content);
  assert.equal(snippetsNext.snippetNote, 'keep');
  assert.deepEqual(snippetsNext.snippets[0], existingSnippet);
  assert.deepEqual(snippetsNext.snippets[1], sampleSnippets[0]);

  const blocksNext = JSON.parse(byPath.get(CMS_PATHS.blocks)!.content);
  assert.equal(blocksNext.blockNote, 'keep');
  assert.deepEqual(blocksNext.references, existingBlocks.references);
  assert.deepEqual(blocksNext.blocks[0], existingBlock);
  assert.equal(blocksNext.blocks[1].id, 'new-block');

  const redirectsNext = JSON.parse(byPath.get(CMS_PATHS.redirects)!.content);
  assert.equal(redirectsNext.redirectNote, 'keep');
  assert.deepEqual(redirectsNext.redirects[0], existingRedirects.redirects[0]);
  assert.deepEqual(redirectsNext.redirects[1], existingRedirects.redirects[1]);
  assert.equal(redirectsNext.redirects.length, 3);
  assert.equal(redirectsNext.redirects[2].id, 'fresh-rule');

  const projectsNext = JSON.parse(byPath.get('src/data/projects.json')!.content);
  assert.deepEqual(projectsNext, [
    ...existingProjects,
    {
      slug: 'restored',
      name: 'Restored Project',
      description: 'From backup',
      accent: '#abcdef',
      accentLight: '#123456',
      order: 2,
    },
  ]);
  assert.equal(
    byPath.get('src/data/projects.json')!.content,
    JSON.stringify(projectsNext, null, 2) + '\n'
  );

  // The commit updates existing JSON with their pinned SHAs and creates pages/assets only.
  const commit = buildRestoreCommit(plan, { message: 'chore(cms): restore backup into restored', merge });
  assert.deepEqual(commit.files.map((file) => file.path).sort(), [
    CONTENT_ROOT + '/restored/images/shot.png',
    CONTENT_ROOT + '/restored/index.mdx',
    CMS_PATHS.blocks,
    'src/data/projects.json',
    CMS_PATHS.redirects,
    CMS_PATHS.snippets,
    CMS_PATHS.templates,
  ].sort());
  for (const [path, sha] of [
    [CONTENT_ROOT + '/restored/index.mdx', null],
    [CONTENT_ROOT + '/restored/images/shot.png', null],
    [CMS_PATHS.templates, 'sha-templates'],
    [CMS_PATHS.snippets, 'sha-snippets'],
    [CMS_PATHS.blocks, 'sha-blocks'],
    [CMS_PATHS.redirects, 'sha-redirects'],
    ['src/data/projects.json', 'sha-projects'],
  ] as const) {
    assert.equal(commit.expectedShas[path], sha, path);
  }
  assert.equal(commit.skipped.length, merge.skipped.length);
  assert.deepEqual(commit.warnings, merge.warnings);
});

test('mergeBackupRestore refuses corrupt existing JSON, missing SHAs and already-registered slugs', () => {
  const plan = restoreBackupPlan(sampleExport().bytes, { targetProjectSlug: 'restored' });
  const base: RestoreExistingState = { projects: { text: null, sha: null }, projectsFile: 'src/data/projects.json' };

  const corruptTemplates = mergeBackupRestore(plan, { ...base, templates: { text: '{oops', sha: 'sha-t' } });
  assert.equal(corruptTemplates.valid, false);
  assert.ok(corruptTemplates.errors.some((error) => /\.docs-cms\/templates\.json is not valid JSON/.test(error)));

  const missingSha = mergeBackupRestore(plan, {
    ...base,
    templates: { text: JSON.stringify({ version: 1, templates: [] }), sha: null },
  });
  assert.equal(missingSha.valid, false);
  assert.ok(missingSha.errors.some((error) => /blob SHA/.test(error)));

  const invalidTemplatesShape = mergeBackupRestore(plan, {
    ...base,
    templates: { text: JSON.stringify({ version: 1, templates: 'bad' }), sha: 'sha-t' },
  });
  assert.equal(invalidTemplatesShape.valid, false);
  assert.ok(invalidTemplatesShape.errors.some((error) => /templates\.json is invalid/.test(error)));

  const invalidSettings = mergeBackupRestore(plan, {
    ...base,
    settings: { text: JSON.stringify({ version: 2 }), sha: 'sha-s' },
  });
  assert.equal(invalidSettings.valid, false);
  assert.ok(invalidSettings.errors.some((error) => /settings\.json is invalid/.test(error)));

  const invalidRedirects = mergeBackupRestore(plan, {
    ...base,
    redirects: {
      text: JSON.stringify({ version: 1, redirects: [{ id: 'dup', source: '/a', destination: '/b', status: 301, enabled: true }, { id: 'dup', source: '/c', destination: '/d', status: 301, enabled: true }] }),
      sha: 'sha-r',
    },
  });
  assert.equal(invalidRedirects.valid, false);
  assert.ok(invalidRedirects.errors.some((error) => /redirects\.json is invalid/.test(error)));

  const invalidFolders = mergeBackupRestore(plan, {
    ...base,
    folders: { text: JSON.stringify({ version: 1, folders: [{ path: '../escape', description: '', updatedAt: '' }] }), sha: 'sha-f' },
  });
  assert.equal(invalidFolders.valid, false);
  assert.ok(invalidFolders.errors.some((error) => /folders\.json is invalid/.test(error)));

  const corruptProjects = mergeBackupRestore(plan, { projects: { text: '[oops', sha: 'sha-p' }, projectsFile: 'src/data/projects.json' });
  assert.equal(corruptProjects.valid, false);
  assert.ok(corruptProjects.errors.some((error) => /src\/data\/projects\.json is not valid JSON/.test(error)));

  const nonArrayProjects = mergeBackupRestore(plan, {
    projects: { text: JSON.stringify({ projects: [] }), sha: 'sha-p' },
    projectsFile: 'src/data/projects.json',
  });
  assert.equal(nonArrayProjects.valid, false);
  assert.ok(nonArrayProjects.errors.some((error) => /must be a JSON array/.test(error)));

  const invalidEntryProjects = mergeBackupRestore(plan, {
    projects: { text: JSON.stringify([{ name: 'No slug' }]), sha: 'sha-p' },
    projectsFile: 'src/data/projects.json',
  });
  assert.equal(invalidEntryProjects.valid, false);
  assert.ok(invalidEntryProjects.errors.some((error) => /entry 1 is invalid/.test(error)));

  const registered = mergeBackupRestore(plan, {
    ...base,
    projects: { text: JSON.stringify([{ slug: 'restored', name: 'Already there', unknown: true }]), sha: 'sha-p' },
  });
  assert.equal(registered.valid, false);
  assert.equal(registered.registration, null);
  assert.ok(registered.errors.some((error) => /already registered/.test(error)));
  assert.ok(registered.collisions.some((entry) => entry.kind === 'project' && entry.key === 'restored'));
  assert.equal(registered.jsonFiles.some((file) => file.path === 'src/data/projects.json'), false);

  const unsafeProjectsPath = mergeBackupRestore(plan, { projects: { text: null, sha: null }, projectsFile: '../projects.json' });
  assert.equal(unsafeProjectsPath.valid, false);
  assert.ok(unsafeProjectsPath.errors.some((error) => /not a safe repository path/.test(error)));
});

test('guarded complete restore commit is atomic and rejects stale head or expectedSha mismatch', async () => {
  const REPO = 'ITSSELINASOON/project-documentation';
  const files = new Map<string, { content: string; encoding: string }>();
  const existingTemplate: CmsTemplate = { ...customTemplate, id: 'existing-template', name: 'Existing Template', builtin: false };
  files.set(CMS_PATHS.templates, {
    content: JSON.stringify({ version: 1, templates: [existingTemplate] }, null, 2) + '\n',
    encoding: 'utf8',
  });
  files.set('src/data/projects.json', {
    content: JSON.stringify([{ slug: 'voxelworld', name: 'Voxel World', description: '', accent: FALLBACK_ACCENT, accentLight: FALLBACK_ACCENT_LIGHT, order: 1 }], null, 2) + '\n',
    encoding: 'utf8',
  });
  const fake = createFakeGitHub({ repo: REPO, branch: 'main', files });
  const client = new GitHubClient({
    repo: REPO,
    branch: 'main',
    token: 'test-token',
    fetchImpl: async (url, init) => {
      const result = await fake.handle(init?.method || 'GET', url, init?.body ? String(init.body) : '');
      return new Response(result.body, { status: result.status, headers: result.headers });
    },
  });
  const backup = exportProjectArchive({
    projectSlug: 'voxelworld',
    project: { name: 'Restored Project', description: 'From backup', accent: '#abcdef', accentLight: '#123456', order: 2 },
    pages: [{ path: 'src/content/docs/voxelworld/index.mdx', text: indexPageText }],
    templates: [customTemplate],
    snippets: sampleSnippets,
    blocks: sampleBlocks,
    folders: sampleFolders,
    redirects: sampleRedirects,
    settings: sampleSettings,
    exportedAt: EXPORTED_AT,
  });

  async function previewAt(slug: string) {
    const head = await client.resolveHead();
    const read = async (path: string) => {
      const file = await client.readTextAt(path, head);
      return { text: file?.text ?? null, sha: file?.sha ?? null };
    };
    const state: RestoreExistingState = {
      templates: await read(CMS_PATHS.templates),
      snippets: await read(CMS_PATHS.snippets),
      blocks: await read(CMS_PATHS.blocks),
      folders: await read(CMS_PATHS.folders),
      redirects: await read(CMS_PATHS.redirects),
      settings: await read(CMS_PATHS.settings),
      projects: await read('src/data/projects.json'),
      projectsFile: 'src/data/projects.json',
    };
    const plan = restoreBackupPlan(backup.bytes, { targetProjectSlug: slug, contentRoot: CONTENT_ROOT });
    const merge = mergeBackupRestore(plan, state);
    assert.equal(merge.valid, true, merge.errors.join('; '));
    const commit = buildRestoreCommit(plan, { message: 'chore(cms): restore backup into ' + slug, merge });
    return { head, plan, merge, commit };
  }

  const stale = await previewAt('restored');
  // A concurrent commit moves the branch head; the stale preview must not commit.
  await client.commitFiles({ message: 'docs: concurrent change', files: [{ path: 'notes.txt', content: 'changed\n' }] });
  const commitsBefore = fake.commits.length;
  await assert.rejects(
    () =>
      commitPrepared(client, {
        message: stale.commit.message,
        files: stale.commit.files.map((file) => ({ path: file.path, content: file.content, encoding: file.encoding })),
        expectedShas: stale.commit.expectedShas,
        expectedHeadSha: stale.head,
      }),
    (err: unknown) => err instanceof GitHubError && err.kind === 'conflict'
  );
  assert.equal(fake.commits.length, commitsBefore);
  assert.equal(fake.getFile(CONTENT_ROOT + '/restored/index.mdx'), null);

  const fresh = await previewAt('restored');
  assert.notEqual(fresh.head, stale.head);
  // Same head, but a touched existing file's expected blob SHA does not match.
  const wrongShas = { ...fresh.commit.expectedShas, [CMS_PATHS.templates]: '0000000000000000000000000000000000000000' };
  await assert.rejects(
    () =>
      commitPrepared(client, {
        message: fresh.commit.message,
        files: fresh.commit.files.map((file) => ({ path: file.path, content: file.content, encoding: file.encoding })),
        expectedShas: wrongShas,
        expectedHeadSha: fresh.head,
      }),
    (err: unknown) => err instanceof GitHubError && err.kind === 'conflict'
  );
  assert.equal(fake.commits.length, commitsBefore);
  assert.equal(fake.getFile(CONTENT_ROOT + '/restored/index.mdx'), null);

  const result = await commitPrepared(client, {
    message: fresh.commit.message,
    files: fresh.commit.files.map((file) => ({ path: file.path, content: file.content, encoding: file.encoding })),
    expectedShas: fresh.commit.expectedShas,
    expectedHeadSha: fresh.head,
  });
  assert.ok(result.commitSha);
  assert.equal(fake.commits.length, commitsBefore + 1, 'one atomic commit wrote all restored files');
  assert.equal(fake.getFile(CONTENT_ROOT + '/restored/index.mdx')?.text, indexPageText);
  assert.equal(fake.getFile('notes.txt')?.text, 'changed\n', 'unrelated concurrent file is preserved');
  const projectsNext = JSON.parse(fake.getFile('src/data/projects.json')?.text ?? '[]');
  assert.equal(projectsNext.length, 2);
  assert.deepEqual(projectsNext[0].slug, 'voxelworld');
  assert.deepEqual(projectsNext[1], {
    slug: 'restored',
    name: 'Restored Project',
    description: 'From backup',
    accent: '#abcdef',
    accentLight: '#123456',
    order: 2,
  });
  const templatesNext = JSON.parse(fake.getFile(CMS_PATHS.templates)?.text ?? '{}');
  assert.deepEqual(templatesNext.templates.map((template: CmsTemplate) => template.id), ['existing-template', 'team-guide']);
  assert.deepEqual(JSON.parse(fake.getFile(CMS_PATHS.snippets)?.text ?? '{}').snippets, sampleSnippets);
  assert.ok(fake.getFile(CMS_PATHS.folders)?.text.includes(CONTENT_ROOT + '/restored/guides'));
  assert.deepEqual(JSON.parse(fake.getFile(CMS_PATHS.settings)?.text ?? 'null'), sampleSettings);
});
