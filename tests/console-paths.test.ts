import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findPageCollision,
  normalizePageRelPath,
  pagePathInProject,
  projectDirectory,
  projectRelativePath,
  projectSlugFromContentPath,
  relativePageHref,
  validateProjectSlug,
} from '../src/lib/console/page-paths.ts';
import { pageRoute, resolveInternalRoute } from '../src/lib/editor/routes.ts';

const CONTENT = 'src/content/docs';
const BASE = '/project-documentation';

test('validateProjectSlug rejects reserved names, uppercase-only oddities and traversal', () => {
  assert.deepEqual(validateProjectSlug('VoxelWorld'), { ok: true, rel: 'voxelworld' });
  assert.equal(validateProjectSlug('new-project-2').ok, true);
  for (const bad of ['', 'Admin', 'admin', '_astro', 'pagefind', 'assets', 'mark', '404', '-leading', 'has space', 'a/b', '..', 'x'.repeat(42)]) {
    assert.equal(validateProjectSlug(bad).ok, false, bad);
  }
});

test('normalizePageRelPath normalises paths and enforces the .mdx and reserved-folder policy', () => {
  assert.deepEqual(normalizePageRelPath('Guides/Saving'), { ok: true, rel: 'guides/saving.mdx' });
  assert.deepEqual(normalizePageRelPath('guides/saving.MDX'), { ok: true, rel: 'guides/saving.mdx' });
  assert.deepEqual(normalizePageRelPath('index'), { ok: true, rel: 'index.mdx' });

  const rejected: Array<[string, RegExp]> = [
    ['', /Enter a page path/],
    ['/guides/saving.mdx', /without a leading slash/],
    ['guides\\saving.mdx', /forward slashes/],
    ['guides//saving', /empty segments/],
    ['guides/../saving', /cannot contain/],
    ['./saving', /cannot contain/],
    ['guides/saving.md', /Only \.mdx/],
    ['guides/saving.markdown', /Only \.mdx/],
    ['guides/images/saving.mdx', /images\/ is reserved/],
    ['images.mdx', /reserved site route/],
    ['admin/page.mdx', /reserved site route/],
    ['guides/saving!.mdx', /letters, numbers/],
  ];
  for (const [input, pattern] of rejected) {
    const result = normalizePageRelPath(input);
    assert.equal(result.ok, false, input);
    if (!result.ok) assert.match(result.error, pattern, input);
  }
  assert.equal(normalizePageRelPath('a/' + 'b'.repeat(210)).ok, false);
});

test('findPageCollision catches exact paths, case variants, route collisions and respects ignored sources', () => {
  const pages = [
    { path: CONTENT + '/voxelworld/guides.mdx' },
    { path: CONTENT + '/voxelworld/guides/index.mdx' },
    { path: CONTENT + '/voxelworld/guides/saving.mdx' },
  ];
  assert.equal(
    findPageCollision(pages, CONTENT + '/voxelworld/guides/saving.mdx', CONTENT),
    'A page already exists at voxelworld/guides/saving.mdx.'
  );
  assert.match(
    findPageCollision(pages, CONTENT + '/voxelworld/guides/SAVING.mdx', CONTENT) ?? '',
    /A page already exists/
  );
  assert.equal(findPageCollision(pages, CONTENT + '/voxelworld/guides/saving/index.mdx', CONTENT) !== null, true);
  assert.equal(findPageCollision(pages, CONTENT + '/voxelworld/guides.mdx', CONTENT, new Set([pages[0].path])) !== null, true);
  assert.equal(
    findPageCollision(
      pages,
      CONTENT + '/voxelworld/guides.mdx',
      CONTENT,
      new Set([pages[0].path, pages[1].path])
    ),
    null
  );
  assert.equal(findPageCollision(pages, CONTENT + '/voxelworld/new-page.mdx', CONTENT), null);
  // Route collision: guides.mdx -> /voxelworld/guides/ and guides/index.mdx -> /voxelworld/guides/.
  assert.equal(pageRoute(pages[0].path, CONTENT), '/voxelworld/guides/');
  assert.equal(pageRoute(pages[1].path, CONTENT), '/voxelworld/guides/');
  assert.match(
    findPageCollision(pages, CONTENT + '/voxelworld/guides/index.mdx', CONTENT, new Set([pages[1].path])) ?? '',
    /resolves to the same route/
  );
});

test('relativePageHref resolves the same way as the dashboard link resolver', () => {
  const from = CONTENT + '/voxelworld/getting-started.mdx';
  const cases: Array<[string, string]> = [
    [CONTENT + '/voxelworld/blocks.mdx', '../blocks/'],
    [CONTENT + '/voxelworld/guides/saving.mdx', '../guides/saving/'],
    [CONTENT + '/voxelworld/guides/rendering.mdx', '../guides/rendering/'],
    [CONTENT + '/voxelworld/index.mdx', '../'],
  ];
  for (const [to, expected] of cases) {
    const href = relativePageHref(from, to, CONTENT);
    assert.equal(href, expected, to);
    const resolved = resolveInternalRoute(href, pageRoute(from, CONTENT), BASE);
    assert.equal(resolved, pageRoute(to, CONTENT), to);
  }
});

test('project path helpers derive slugs and relative paths cleanly', () => {
  assert.equal(projectSlugFromContentPath(CONTENT + '/voxelworld/guides/saving.mdx', CONTENT), 'voxelworld');
  assert.equal(projectSlugFromContentPath(CONTENT + '/index.mdx', CONTENT), null);
  assert.equal(pagePathInProject(CONTENT, 'voxelworld', 'guides/saving.mdx'), CONTENT + '/voxelworld/guides/saving.mdx');
  assert.equal(projectDirectory(CONTENT, 'voxelworld'), CONTENT + '/voxelworld');
  assert.equal(projectRelativePath(CONTENT + '/voxelworld/guides/saving.mdx', CONTENT, 'voxelworld'), 'guides/saving.mdx');
});
