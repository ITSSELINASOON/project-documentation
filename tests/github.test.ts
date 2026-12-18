/*
 * Unit tests for the GitHub transport behind the documentation editor.
 *
 * A fake fetch records every request and answers with real Response objects, so
 * the client's URL building, payloads, commit ordering and error mapping are all
 * exercised without touching the network or a token.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  GitHubClient,
  GitHubError,
  assertRepoPath,
  repoPathForAsset,
  isExternalUrl,
} from '../src/lib/editor/github.ts';
import type { FetchLike, GitHubClientOptions } from '../src/lib/editor/github.ts';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
  cache: RequestCache | undefined;
}

type ReplyHandler = (call: RecordedCall) => Response | Promise<Response>;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function normalizeHeaders(source: RequestInit['headers']): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!source) return headers;
  if (source instanceof Headers) {
    source.forEach((value, key) => {
      headers[key] = value;
    });
    return headers;
  }
  if (Array.isArray(source)) {
    for (const [key, value] of source) headers[key] = String(value);
    return headers;
  }
  for (const [key, value] of Object.entries(source)) headers[key] = String(value);
  return headers;
}

function makeClient(handler: ReplyHandler, options: Partial<GitHubClientOptions> = {}) {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (input: string, init?: RequestInit) => {
    const call: RecordedCall = {
      url: input,
      method: (init?.method ?? 'GET').toUpperCase(),
      headers: normalizeHeaders(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      cache: init?.cache,
    };
    calls.push(call);
    return handler(call);
  };
  const client = new GitHubClient({
    repo: 'ITSSELINASOON/project-documentation',
    branch: 'main',
    token: 'ghp_test_token_value',
    fetchImpl,
    ...options,
  });
  return { client, calls };
}

function pathOf(call: RecordedCall): string {
  return new URL(call.url).pathname.replace('/repos/ITSSELINASOON/project-documentation', '');
}

/** Answers the Git Data API calls of one happy-path commitFiles run. */
function commitServer(): ReplyHandler {
  let blobs = 0;
  return (call) => {
    const suffix = pathOf(call);
    if (call.method === 'GET' && suffix === '/git/ref/heads/main') {
      return jsonResponse({ ref: 'refs/heads/main', object: { sha: 'head-sha' } });
    }
    if (call.method === 'GET' && suffix === '/git/commits/head-sha') {
      return jsonResponse({ sha: 'head-sha', tree: { sha: 'base-tree-sha' } });
    }
    if (call.method === 'POST' && suffix === '/git/blobs') {
      blobs += 1;
      return jsonResponse({ sha: 'blob-' + blobs });
    }
    if (call.method === 'POST' && suffix === '/git/trees') return jsonResponse({ sha: 'new-tree-sha' });
    if (call.method === 'POST' && suffix === '/git/commits') return jsonResponse({ sha: 'new-commit-sha' });
    if (call.method === 'PATCH' && suffix === '/git/refs/heads/main') {
      return jsonResponse({ ref: 'refs/heads/main', object: { sha: 'new-commit-sha' } });
    }
    throw new Error('Unexpected request: ' + call.method + ' ' + suffix);
  };
}

test('ping sends auth headers and normalises repository permissions', async () => {
  const { client, calls } = makeClient(() =>
    jsonResponse({
      full_name: 'ITSSELINASOON/project-documentation',
      default_branch: 'main',
      permissions: { admin: true, push: true, pull: true },
      html_url: 'https://github.com/ITSSELINASOON/project-documentation',
    })
  );

  const info = await client.ping();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation'
  );
  assert.equal(calls[0].headers.Authorization, 'Bearer ghp_test_token_value');
  assert.equal(calls[0].headers.Accept, 'application/vnd.github+json');
  assert.equal(calls[0].headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.equal(calls[0].cache, 'no-store');
  assert.equal(calls[0].headers['Content-Type'], undefined);

  assert.deepEqual(info, {
    fullName: 'ITSSELINASOON/project-documentation',
    defaultBranch: 'main',
    permissions: { admin: true, push: true, pull: true },
    htmlUrl: 'https://github.com/ITSSELINASOON/project-documentation',
  });
});

test('listDir encodes the path and ref, and separates files from directories', async () => {
  const { client, calls } = makeClient(() =>
    jsonResponse([
      {
        name: 'overview.mdx',
        path: 'src/content/my docs/overview.mdx',
        type: 'file',
        sha: 'file-sha',
        size: 42,
      },
      { name: 'guide', path: 'src/content/my docs/guide', type: 'dir', sha: 'dir-sha' },
    ])
  );

  const entries = await client.listDir('src/content/my docs');

  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/contents/src/content/my%20docs?ref=main'
  );
  assert.deepEqual(entries, [
    {
      name: 'overview.mdx',
      path: 'src/content/my docs/overview.mdx',
      type: 'file',
      sha: 'file-sha',
      size: 42,
    },
    { name: 'guide', path: 'src/content/my docs/guide', type: 'dir', sha: 'dir-sha' },
  ]);
});

test('listDir returns an empty list for a missing directory', async () => {
  const { client } = makeClient(() => jsonResponse({ message: 'Not Found' }, 404));
  assert.deepEqual(await client.listDir('src/content/nope'), []);
});

test('readText decodes UTF-8 base64, keeps the BOM and unicode', async () => {
  const text = '\uFEFFH\u00e9llo \u2014 \u4e16\u754c \ud83c\udf31\n';
  const encoded = Buffer.from(text, 'utf8').toString('base64');
  const wrapped = encoded.slice(0, 20) + '\n' + encoded.slice(20);
  const { client, calls } = makeClient(() =>
    jsonResponse({ content: wrapped, sha: 'blob-sha', encoding: 'base64', size: 64 })
  );

  const read = await client.readText('src/content/docs/index.mdx');

  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/contents/src/content/docs/index.mdx?ref=main'
  );
  assert.deepEqual(read, { text, sha: 'blob-sha' });
});

test('readText returns null for a missing file', async () => {
  const { client } = makeClient(() => jsonResponse({ message: 'Not Found' }, 404));
  assert.equal(await client.readText('src/content/docs/missing.mdx'), null);
});

test('readBinary returns the base64 exactly and reports the size', async () => {
  const { client } = makeClient(() =>
    jsonResponse({ content: 'AAECAwQF', sha: 'image-sha', encoding: 'base64', size: 6 })
  );
  assert.deepEqual(await client.readBinary('src/assets/logo.png'), {
    base64: 'AAECAwQF',
    sha: 'image-sha',
    size: 6,
  });
});

test('listCommits requests recent commits with the branch and path filters', async () => {
  const { client, calls } = makeClient(() =>
    jsonResponse([
      {
        sha: 'abc123',
        html_url: 'https://github.com/o/r/commit/abc123',
        commit: {
          message: 'docs: update overview\n\nLonger body',
          author: { name: 'Ada', date: '2026-12-15T10:00:00Z' },
          committer: { name: 'Committer', date: '2026-12-15T11:00:00Z' },
        },
      },
      { sha: 'def456', commit: { message: 'docs: init', author: { name: 'Ada', date: '2026-12-14T09:00:00Z' } } },
      null,
    ])
  );

  const commits = await client.listCommits({ limit: 100, path: 'src/content/docs/voxelworld' });
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/repos/ITSSELINASOON/project-documentation/commits');
  assert.equal(url.searchParams.get('sha'), 'main');
  assert.equal(url.searchParams.get('per_page'), '30');
  assert.equal(url.searchParams.get('path'), 'src/content/docs/voxelworld');
  assert.deepEqual(commits, [
    {
      sha: 'abc123',
      message: 'docs: update overview\n\nLonger body',
      date: '2026-12-15T11:00:00Z',
      author: 'Ada',
      htmlUrl: 'https://github.com/o/r/commit/abc123',
    },
    {
      sha: 'def456',
      message: 'docs: init',
      date: '2026-12-14T09:00:00Z',
      author: 'Ada',
      htmlUrl: 'https://github.com/ITSSELINASOON/project-documentation/commit/def456',
    },
  ]);
});

test('listCommits returns an empty list for a non-array response', async () => {
  const { client } = makeClient(() => jsonResponse({ message: 'unexpected' }));
  assert.deepEqual(await client.listCommits(), []);
});

test('commitFiles writes a page, an image and a deletion in one commit', async () => {
  const { client, calls } = makeClient(commitServer());
  const pageText = '# Overview\n\nSaved from the editor.\n';
  const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const result = await client.commitFiles({
    message: 'docs: save overview and its image',
    files: [
      { path: 'src/content/docs/voxelworld/index.mdx', content: pageText },
      { path: 'src/content/docs/voxelworld/images/hero.png', content: image },
    ],
    deletions: ['src/content/docs/voxelworld/old.mdx'],
  });

  assert.deepEqual(
    calls.map((call) => call.method + ' ' + pathOf(call)),
    [
      'GET /git/ref/heads/main',
      'GET /git/commits/head-sha',
      'POST /git/blobs',
      'POST /git/blobs',
      'POST /git/trees',
      'POST /git/commits',
      'PATCH /git/refs/heads/main',
    ]
  );

  assert.deepEqual(calls[2].body, {
    content: Buffer.from(pageText, 'utf8').toString('base64'),
    encoding: 'base64',
  });
  assert.deepEqual(calls[3].body, { content: Buffer.from(image).toString('base64'), encoding: 'base64' });

  assert.deepEqual(calls[4].body, {
    base_tree: 'base-tree-sha',
    tree: [
      {
        path: 'src/content/docs/voxelworld/index.mdx',
        mode: '100644',
        type: 'blob',
        sha: 'blob-1',
      },
      {
        path: 'src/content/docs/voxelworld/images/hero.png',
        mode: '100644',
        type: 'blob',
        sha: 'blob-2',
      },
      { path: 'src/content/docs/voxelworld/old.mdx', mode: '100644', type: 'blob', sha: null },
    ],
  });

  assert.deepEqual(calls[5].body, {
    message: 'docs: save overview and its image',
    tree: 'new-tree-sha',
    parents: ['head-sha'],
  });
  assert.deepEqual(calls[6].body, { sha: 'new-commit-sha', force: false });

  assert.deepEqual(result, {
    commitSha: 'new-commit-sha',
    commitUrl: 'https://github.com/ITSSELINASOON/project-documentation/commit/new-commit-sha',
    treeSha: 'new-tree-sha',
    files: [
      'src/content/docs/voxelworld/index.mdx',
      'src/content/docs/voxelworld/images/hero.png',
    ],
    deleted: ['src/content/docs/voxelworld/old.mdx'],
  });
});

test('commitFiles resolves the branch head before checking expected SHAs and refuses stale writes', async () => {
  const handler: ReplyHandler = (call) => {
    if (call.method === 'GET' && pathOf(call) === '/git/ref/heads/main') {
      return jsonResponse({ ref: 'refs/heads/main', object: { sha: 'head-sha' } });
    }
    if (call.method === 'GET' && pathOf(call) === '/contents/src/content/docs/voxelworld/index.mdx') {
      return jsonResponse({ content: '', sha: 'upstream-sha', encoding: 'base64' });
    }
    throw new Error('Unexpected request: ' + call.method + ' ' + pathOf(call));
  };
  const { client, calls } = makeClient(handler);

  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: update overview',
        files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '# Stale edit' }],
        expectedShas: { 'src/content/docs/voxelworld/index.mdx': 'sha-from-when-loaded' },
      }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'conflict');
      assert.match(error.message, /changed upstream/);
      assert.match(error.message, /Reload/);
      return true;
    }
  );

  // The head is read before validation so a concurrent edit cannot land
  // between the expected-SHA check and the commit's parent/base selection.
  assert.deepEqual(
    calls.map((call) => call.method + ' ' + pathOf(call)),
    ['GET /git/ref/heads/main', 'GET /contents/src/content/docs/voxelworld/index.mdx']
  );
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(calls.filter((call) => call.method === 'PATCH').length, 0);
});

test('commitFiles rejects a pinned expectedHeadSha that moved before checking files or writing', async () => {
  const handler: ReplyHandler = (call) => {
    if (call.method === 'GET' && pathOf(call) === '/git/ref/heads/main') {
      return jsonResponse({ ref: 'refs/heads/main', object: { sha: 'newer-head-sha' } });
    }
    throw new Error('Unexpected request: ' + call.method + ' ' + pathOf(call));
  };
  const { client, calls } = makeClient(handler);

  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: move overview',
        files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '# Moved' }],
        expectedShas: { 'src/content/docs/voxelworld/index.mdx': 'sha-from-prepare' },
        expectedHeadSha: 'older-head-sha',
      }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'conflict');
      assert.match(error.message, /changed on GitHub since this change was prepared/);
      assert.match(error.message, /Reload/);
      return true;
    }
  );
  assert.deepEqual(
    calls.map((call) => call.method + ' ' + pathOf(call)),
    ['GET /git/ref/heads/main']
  );
});

test('commitFiles treats a 404 expected sha as a missing file', async () => {
  const server = commitServer();
  const handler: ReplyHandler = (call) => {
    if (call.method === 'GET' && pathOf(call).startsWith('/contents/')) {
      return jsonResponse({ message: 'Not Found' }, 404);
    }
    return server(call);
  };
  const { client, calls } = makeClient(handler);

  const result = await client.commitFiles({
    message: 'docs: add a new page',
    files: [{ path: 'src/content/docs/new.mdx', content: '# New' }],
    expectedShas: { 'src/content/docs/new.mdx': null },
  });

  assert.equal(result.commitSha, 'new-commit-sha');
  assert.ok(calls.some((call) => call.method === 'POST' && pathOf(call) === '/git/blobs'));
});

test('commitFiles reports a ref update 422 as a conflict without forcing', async () => {
  const server = commitServer();
  const handler: ReplyHandler = (call) => {
    if (call.method === 'PATCH') return jsonResponse({ message: 'Update is not a fast forward' }, 422);
    return server(call);
  };
  const { client, calls } = makeClient(handler);

  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: update overview',
        files: [{ path: 'src/content/docs/index.mdx', content: '# Hi' }],
      }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'conflict');
      assert.equal(error.status, 422);
      assert.match(error.message, /changed on the server while saving/);
      assert.match(error.message, /reload/i);
      return true;
    }
  );

  const patches = calls.filter((call) => call.method === 'PATCH');
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0].body, { sha: 'new-commit-sha', force: false });
});

test('a 401 never leaks the token in its message', async () => {
  const token = 'ghp_supersecret_value_123';
  const { client } = makeClient(
    () => jsonResponse({ message: 'Bad credentials for ' + token }, 401),
    { token }
  );

  await assert.rejects(
    () => client.ping(),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'auth');
      assert.equal(error.status, 401);
      assert.match(error.message, /401/);
      assert.ok(!error.message.includes(token), 'the message leaked the token');
      assert.ok(!error.message.includes('Bearer'), 'the message leaked the auth scheme');
      return true;
    }
  );
});

test('HTTP statuses map to typed errors', async () => {
  const expected: Array<[number, string]> = [
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'conflict'],
    [422, 'conflict'],
    [429, 'rate_limit'],
    [500, 'server'],
  ];
  for (const [status, kind] of expected) {
    const { client } = makeClient(() => jsonResponse({ message: 'response detail' }, status));
    await assert.rejects(
      () => client.ping(),
      (error: unknown) => {
        assert.ok(error instanceof GitHubError);
        assert.equal(error.kind, kind);
        assert.equal(error.status, status);
        return true;
      }
    );
  }
});

test('a rejected fetch maps to the network error kind', async () => {
  const { client } = makeClient(() => {
    throw new Error('connection reset');
  });
  await assert.rejects(
    () => client.ping(),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'network');
      assert.match(error.message, /connection reset/);
      return true;
    }
  );
});

test('commitFiles validates the message and change count before any request', async () => {
  const { client, calls } = makeClient(() => {
    throw new Error('no request should be made');
  });

  await assert.rejects(
    () => client.commitFiles({ message: 'docs: save' }),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
  await assert.rejects(
    () => client.commitFiles({ message: '   ', files: [{ path: 'src/content/docs/a.mdx', content: 'x' }] }),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: save',
        files: [{ path: '../escape.mdx', content: 'x' }],
      }),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );

  assert.equal(calls.length, 0);
});

test('assertRepoPath rejects traversal, absolute paths and control characters', () => {
  const valid = 'src/content/docs/voxelworld/index.mdx';
  assert.equal(assertRepoPath(valid), valid);
  assert.equal(assertRepoPath('src/content/docs/\u00fcber.mdx'), 'src/content/docs/\u00fcber.mdx');

  const rejected: unknown[] = [
    '',
    '/etc/passwd',
    'a\\b',
    'src/../secrets.mdx',
    '.',
    'src/./index.mdx',
    'src//index.mdx',
    'src/content/docs/',
    'src/bad' + String.fromCharCode(0) + 'name.mdx',
    'x'.repeat(301),
  ];
  for (const value of rejected) {
    assert.throws(
      () => assertRepoPath(value as string),
      (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
    );
  }
  assert.equal(assertRepoPath('x'.repeat(300)), 'x'.repeat(300));
});

test('repoPathForAsset resolves page-relative images and rejects unsafe sources', () => {
  const page = 'src/content/docs/voxelworld/index.mdx';
  assert.equal(
    repoPathForAsset(page, './images/hero.png'),
    'src/content/docs/voxelworld/images/hero.png'
  );
  assert.equal(
    repoPathForAsset(page, '../images/hero.png'),
    'src/content/docs/images/hero.png'
  );
  assert.equal(
    repoPathForAsset(page, 'images/hero.png'),
    'src/content/docs/voxelworld/images/hero.png'
  );
  assert.equal(
    repoPathForAsset(page, '.\\images\\hero.png'),
    'src/content/docs/voxelworld/images/hero.png'
  );
  assert.equal(repoPathForAsset(page, 'https://example.com/a.png'), null);
  assert.equal(repoPathForAsset(page, '//cdn.example.com/a.png'), null);
  assert.equal(repoPathForAsset(page, 'data:image/png;base64,AAAA'), null);
  assert.equal(repoPathForAsset(page, '/images/hero.png'), null);
  assert.equal(repoPathForAsset('index.mdx', '../outside.png'), null);
  assert.equal(repoPathForAsset('a/b/index.mdx', '../../../escape.png'), null);
});

test('isExternalUrl recognises absolute and protocol-relative URLs', () => {
  assert.equal(isExternalUrl('http://example.com/a'), true);
  assert.equal(isExternalUrl('https://example.com/a'), true);
  assert.equal(isExternalUrl('HTTPS://EXAMPLE.COM/a'), true);
  assert.equal(isExternalUrl('//cdn.example.com/a.png'), true);
  assert.equal(isExternalUrl('/local/a.png'), false);
  assert.equal(isExternalUrl('./a.png'), false);
  assert.equal(isExternalUrl('data:image/png;base64,AAAA'), false);
  assert.equal(isExternalUrl(''), false);
});

