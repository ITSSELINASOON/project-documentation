import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishCmsBuildOutputs } from '../src/lib/cms/build-outputs.ts';

const SITE_BASE = '/project-documentation';
const HREF_BASE = 'https://example.test/project-documentation';

function fixture(): { root: string; dist: string; warnings: string[]; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'vw-cms-build-'));
  const dist = join(root, 'dist');
  mkdirSync(join(root, '.docs-cms'), { recursive: true });
  mkdirSync(join(dist, 'voxelworld', 'existing'), { recursive: true });
  mkdirSync(join(dist, 'voxelworld', 'guide'), { recursive: true });
  writeFileSync(join(dist, 'voxelworld', 'existing', 'index.html'), '<html>existing page</html>');
  writeFileSync(
    join(dist, 'voxelworld', 'guide', 'index.html'),
    '<html><body><h1>Guide</h1><div data-shared-block="notice"></div><div data-shared-block="missing"></div></body></html>'
  );
  writeFileSync(
    join(root, '.docs-cms', 'blocks.json'),
    JSON.stringify({
      version: 1,
      blocks: [
        {
          id: 'notice',
          name: 'Notice',
          description: 'Shared notice',
          content: '**Shared** block content',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
  );
  writeFileSync(
    join(root, '.docs-cms', 'redirects.json'),
    JSON.stringify({
      version: 1,
      redirects: [
        { id: 'old-home', source: '/old-home/', destination: '/voxelworld/new/', status: 301, enabled: true },
        { id: 'external', source: '/legacy/', destination: 'https://example.com/docs', status: 302, enabled: true },
        { id: 'disabled', source: '/off/', destination: '/voxelworld/new/', status: 301, enabled: false },
        { id: 'collides', source: '/voxelworld/existing/', destination: '/voxelworld/new/', status: 301, enabled: true },
        { id: 'unsafe', source: '/unsafe/', destination: 'javascript:alert(1)', status: 301, enabled: true },
      ],
    })
  );
  const warnings: string[] = [];
  return { root, dist, warnings, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('build outputs expand shared blocks and write static redirects without overwriting pages', () => {
  const f = fixture();
  try {
    const report = publishCmsBuildOutputs({
      outDir: f.dist,
      rootDir: f.root,
      siteBase: SITE_BASE,
      hrefBase: HREF_BASE,
      logger: { warn: (message) => f.warnings.push(message) },
    });
    assert.equal(report.blocks.blockCount, 1);
    assert.equal(report.blocks.expandedFiles, 1);
    const html = readFileSync(join(f.dist, 'voxelworld', 'guide', 'index.html'), 'utf8');
    assert.match(html, /<section class="vw-shared-block"/);
    assert.match(html, /<strong>Shared<\/strong> block content/);
    assert.match(html, /data-missing-block="missing"/);
    assert.equal(html.includes('<div data-shared-block="notice"></div>'), false);
    assert.match(html, /<section class="vw-shared-block" data-shared-block="notice">/);

    assert.equal(report.redirects.total, 3, 'only enabled valid redirects are built');
    assert.equal(report.redirects.written, 2);
    assert.equal(report.redirects.skipped, 1, 'collision with an existing generated page is skipped');
    const external = readFileSync(join(f.dist, 'legacy', 'index.html'), 'utf8');
    assert.match(external, /rel="canonical" href="https:\/\/example\.com\/docs"/);
    const redirect = readFileSync(join(f.dist, 'old-home', 'index.html'), 'utf8');
    assert.match(redirect, /<meta http-equiv="refresh"/i);
    assert.match(redirect, /rel="canonical" href="https:\/\/example\.test\/project-documentation\/voxelworld\/new\/?"/);
    assert.match(redirect, /name="robots" content="noindex"/);
    assert.match(redirect, /This page has moved to/);
    assert.equal(existsSync(join(f.dist, 'off', 'index.html')), false, 'disabled rules emit nothing');
    assert.equal(existsSync(join(f.dist, 'unsafe', 'index.html')), false, 'unsafe destinations emit nothing');
    assert.equal(readFileSync(join(f.dist, 'voxelworld', 'existing', 'index.html'), 'utf8'), '<html>existing page</html>');
    assert.ok(f.warnings.some((warning) => warning.includes('voxelworld/existing')));
  } finally {
    f.cleanup();
  }
});

test('build outputs skip malformed CMS JSON with a warning instead of failing the build', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, '.docs-cms', 'blocks.json'), '{ not json');
    writeFileSync(join(f.root, '.docs-cms', 'redirects.json'), '{"version":1,"redirects":"bad"}');
    const report = publishCmsBuildOutputs({
      outDir: f.dist,
      rootDir: f.root,
      logger: { warn: (message) => f.warnings.push(message) },
    });
    assert.ok(report.blocks.error);
    assert.ok(report.redirects.error);
    assert.equal(report.redirects.written, 0);
    assert.equal(f.warnings.length, 2);
    // Built pages are left untouched when CMS JSON is invalid.
    assert.match(readFileSync(join(f.dist, 'voxelworld', 'guide', 'index.html'), 'utf8'), /data-shared-block="notice"/);
  } finally {
    f.cleanup();
  }
});
