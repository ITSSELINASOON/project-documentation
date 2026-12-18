import assert from 'node:assert/strict';
import test from 'node:test';

import { buildDashboardModel, resolveInternalRoute } from '../src/lib/dashboard.ts';
import type { CommitSummary } from '../src/lib/editor/github.ts';

const CONTENT = 'src/content/docs';
const BASE = '/project-documentation';

function page(path: string, body: string, frontmatter = 'title: Page\ndescription: A short description.'): string {
  return '---\n' + frontmatter + '\n---\n\n' + body + '\n';
}

function commit(sha: string, message: string): CommitSummary {
  return {
    sha,
    message,
    date: '2026-12-15T10:00:00Z',
    author: 'Ada',
    htmlUrl: 'https://github.com/o/r/commit/' + sha,
  };
}

test('resolveInternalRoute maps docs-style relative links and skips external, asset and fragment links', () => {
  assert.equal(resolveInternalRoute('./guide/', '/alpha/', BASE), '/alpha/guide/');
  assert.equal(resolveInternalRoute('../guides/saving/', '/vw/overview/', BASE), '/vw/guides/saving/');
  assert.equal(resolveInternalRoute('../../guides/reading/#raycasting', '/vw/api/world/', BASE), '/vw/guides/reading/');
  assert.equal(resolveInternalRoute('../blocks', '/vw/getting-started/', BASE), '/vw/blocks/');
  assert.equal(
    resolveInternalRoute('/project-documentation/vw/api/world/', '/vw/overview/', BASE),
    '/vw/api/world/'
  );
  assert.equal(resolveInternalRoute('/vw/blocks/', '/vw/overview/', BASE), '/vw/blocks/');
  for (const href of [
    'https://example.com/x',
    'mailto:a@b.c',
    '//evil.example/x',
    '#section',
    '?tab=one',
    './images/grid.png',
    '/favicon.svg',
    'javascript:alert(1)',
  ]) {
    assert.equal(resolveInternalRoute(href, '/alpha/', BASE), null, href);
  }
});

test('dashboard totals, project summaries and health checks come from the page snapshot', () => {
  const pages = [
    {
      path: CONTENT + '/alpha/index.mdx',
      text: page(
        'alpha/index.mdx',
        [
          'Alpha overview with five words.',
          '',
          '[Guide](./guide/) and [Again](./guide/#part).',
          '',
          '[Missing](./missing/) and [External](https://example.com).',
          '',
          '![Asset](./images/grid.png) and [Top](#overview).',
        ].join('\n')
      ),
    },
    {
      path: CONTENT + '/alpha/guide.mdx',
      text: page('alpha/guide.mdx', 'Guide body here.', 'title: Guide'),
    },
    {
      path: CONTENT + '/beta/only.mdx',
      text: page('beta/only.mdx', 'Beta body.', 'description: Only a description.'),
    },
    {
      path: CONTENT + '/index.mdx',
      text: page('index.mdx', 'Site home words.', 'title: Home\ndescription: Hub'),
    },
  ];
  const commits = [commit('bbb2222', 'docs: latest'), commit('aaa1111', 'docs: first')];
  const model = buildDashboardModel({
    contentRoot: CONTENT,
    siteBase: BASE,
    projects: [
      { slug: 'alpha', name: 'Alpha', accent: '#ABCDEF' },
      { slug: 'beta', name: 'Beta', accent: 'not-a-colour' },
    ],
    pages,
    imagePaths: [CONTENT + '/alpha/images/grid.png', CONTENT + '/alpha/images/grid.png'],
    recentCommits: commits,
  });

  assert.deepEqual(model.totals, { projects: 2, pages: 4, words: 21, images: 1 });
  assert.equal(model.lastCommit?.sha, 'bbb2222');
  assert.deepEqual(model.recentCommits.map((item) => item.sha), ['bbb2222', 'aaa1111']);

  const alpha = model.projects.find((project) => project.slug === 'alpha');
  const beta = model.projects.find((project) => project.slug === 'beta');
  assert.ok(alpha && beta);
  assert.equal(alpha.accent, '#abcdef');
  assert.equal(alpha.pages, 2);
  assert.equal(alpha.words, 16);
  assert.equal(alpha.warnings, 1);
  assert.equal(alpha.errors, 1);
  assert.equal(beta.accent, '#a8c0e8');
  assert.equal(beta.pages, 1);
  assert.equal(beta.errors, 1);
  assert.equal(beta.warnings, 0);

  const linkIssue = model.health.issues.find((issue) => issue.area === 'link');
  assert.ok(linkIssue);
  assert.equal(linkIssue.level, 'error');
  assert.equal(linkIssue.path, 'alpha/index.mdx');
  assert.match(linkIssue.message, /\.\/missing\//);
  assert.equal(model.health.issues.filter((issue) => issue.area === 'link').length, 1);

  assert.ok(
    model.health.issues.some(
      (issue) => issue.path === 'alpha/guide.mdx' && issue.area === 'meta' && issue.level === 'warning' && /description/i.test(issue.message)
    )
  );
  assert.ok(
    model.health.issues.some(
      (issue) => issue.path === 'beta/only.mdx' && issue.level === 'error' && /title/i.test(issue.message)
    )
  );
  assert.equal(model.health.errors, model.health.issues.filter((issue) => issue.level === 'error').length);
  assert.equal(model.health.warnings, model.health.issues.filter((issue) => issue.level === 'warning').length);
  assert.equal(model.health.issues[0].level, 'error');
});

test('dashboard handles pages with no commits and invalid frontmatter', () => {
  const model = buildDashboardModel({
    contentRoot: CONTENT,
    siteBase: BASE,
    projects: [],
    pages: [{ path: CONTENT + '/broken.mdx', text: '---\ntitle: [unterminated\n---\n\nBody' }],
    imagePaths: [],
    recentCommits: [],
  });
  assert.equal(model.lastCommit, null);
  assert.deepEqual(model.recentCommits, []);
  assert.equal(model.totals.projects, 0);
  assert.equal(model.totals.pages, 1);
  assert.ok(model.health.errors >= 1);
  assert.ok(model.health.issues.some((issue) => issue.area === 'parse' || issue.level === 'error'));
});

test('dashboard flags missing frontmatter title and description', () => {
  const model = buildDashboardModel({
    contentRoot: CONTENT,
    siteBase: BASE,
    projects: [{ slug: 'alpha', name: 'Alpha' }],
    pages: [{ path: CONTENT + '/alpha/blank.mdx', text: 'Just a paragraph without frontmatter.' }],
    imagePaths: [],
    recentCommits: [],
  });
  const messages = model.health.issues.map((issue) => issue.level + ':' + issue.message);
  assert.ok(messages.some((entry) => entry === 'error:A page needs a title.'));
  assert.ok(messages.some((entry) => entry.includes('no description')));
});
