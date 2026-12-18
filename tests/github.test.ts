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

test('GitHubError keeps three-argument construction and carries an optional commit outcome', () => {
  const plain = new GitHubError('conflict', 409, 'conflict');
  assert.equal(plain.commitOutcome, undefined);
  const failed = new GitHubError('network', 0, 'not applied', { commitOutcome: 'not_applied' });
  assert.equal(failed.kind, 'network');
  assert.equal(failed.status, 0);
  assert.equal(failed.commitOutcome, 'not_applied');
});

test('readBlobText fetches a git blob by encoded sha, decodes UTF-8 and keeps the BOM', async () => {
  const text = '\uFEFFBlob body \u2014 \u4e16\u754c\n';
  const encoded = Buffer.from(text, 'utf8').toString('base64');
  const wrapped = encoded.slice(0, 12) + '\n' + encoded.slice(12);
  const { client, calls } = makeClient(() =>
    jsonResponse({ sha: 'sha/with space', encoding: 'base64', size: 42, content: wrapped })
  );

  const result = await client.readBlobText('sha/with space');

  assert.equal(result, text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/git/blobs/sha%2Fwith%20space'
  );
  assert.equal(calls[0].headers.Authorization, 'Bearer ghp_test_token_value');
});

test('readBlobText returns null when the blob is absent', async () => {
  const { client } = makeClient(() => jsonResponse({ message: 'Not Found' }, 404));
  assert.equal(await client.readBlobText('missing-sha'), null);
});

test('readBlobText validates the sha before any request and rejects a blob without content', async () => {
  const { client, calls } = makeClient(() => jsonResponse({ sha: 'abc', encoding: 'base64', size: 1 }));
  for (const bad of ['', '   ', 42 as unknown as string]) {
    await assert.rejects(
      () => client.readBlobText(bad),
      (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
    );
  }
  assert.equal(calls.length, 0);
  await assert.rejects(
    () => client.readBlobText('abc'),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
});

test('commitFiles confirms a lost ref-update response when the branch advanced to the new commit', async () => {
  const server = commitServer();
  let head = 'head-sha';
  const { client, calls } = makeClient((call) => {
    const suffix = pathOf(call);
    if (call.method === 'GET' && suffix === '/git/ref/heads/main') {
      return jsonResponse({ ref: 'refs/heads/main', object: { sha: head } });
    }
    if (call.method === 'PATCH' && suffix === '/git/refs/heads/main') {
      head = 'new-commit-sha';
      throw new Error('connection reset after upload');
    }
    return server(call);
  });

  const result = await client.commitFiles({
    message: 'docs: update overview',
    files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '# Updated' }],
  });

  assert.deepEqual(result, {
    commitSha: 'new-commit-sha',
    commitUrl: 'https://github.com/ITSSELINASOON/project-documentation/commit/new-commit-sha',
    treeSha: 'new-tree-sha',
    files: ['src/content/docs/voxelworld/index.mdx'],
    deleted: [],
    reconciled: true,
  });
  assert.deepEqual(
    calls.map((call) => call.method + ' ' + pathOf(call)),
    [
      'GET /git/ref/heads/main',
      'GET /git/commits/head-sha',
      'POST /git/blobs',
      'POST /git/trees',
      'POST /git/commits',
      'PATCH /git/refs/heads/main',
      'GET /git/ref/heads/main',
    ]
  );
});

test('commitFiles reports not_applied after a lost ref-update response when the branch stayed put', async () => {
  const server = commitServer();
  const { client, calls } = makeClient((call) => {
    const suffix = pathOf(call);
    if (call.method === 'GET' && suffix === '/git/ref/heads/main') {
      return jsonResponse({ ref: 'refs/heads/main', object: { sha: 'head-sha' } });
    }
    if (call.method === 'PATCH' && suffix === '/git/refs/heads/main') {
      throw new Error('lost response for ghp_test_token_value');
    }
    return server(call);
  });

  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: update overview',
        files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '# Updated' }],
      }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'network');
      assert.equal(error.status, 0);
      assert.equal(error.commitOutcome, 'not_applied');
      assert.match(error.message, /nothing was written/);
      assert.match(error.message, /retried/);
      assert.ok(!error.message.includes('ghp_test_token_value'), 'the message leaked the token');
      assert.ok(!error.message.includes('Bearer'), 'the message leaked the auth scheme');
      return true;
    }
  );
  assert.equal(calls.filter((call) => call.method === 'PATCH').length, 1);
  assert.equal(
    calls.filter((call) => call.method === 'GET' && pathOf(call) === '/git/ref/heads/main').length,
    2
  );
});

test('commitFiles reports a conflict after a lost ref-update response when the branch moved elsewhere', async () => {
  const server = commitServer();
  let head = 'head-sha';
  const { client, calls } = makeClient((call) => {
    const suffix = pathOf(call);
    if (call.method === 'GET' && suffix === '/git/ref/heads/main') {
      return jsonResponse({ ref: 'refs/heads/main', object: { sha: head } });
    }
    if (call.method === 'PATCH' && suffix === '/git/refs/heads/main') {
      head = 'someone-elses-commit';
      throw new Error('socket hang up');
    }
    return server(call);
  });

  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: update overview',
        files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '# Updated' }],
      }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'conflict');
      assert.equal(error.status, 409);
      assert.equal(error.commitOutcome, undefined);
      assert.match(error.message, /moved concurrently/);
      assert.match(error.message, /not confirmed/);
      return true;
    }
  );
  assert.equal(calls.filter((call) => call.method === 'PATCH').length, 1);
});

test('commitFiles reports an unknown outcome when the post-failure head recheck also fails', async () => {
  const server = commitServer();
  let refReads = 0;
  const { client, calls } = makeClient((call) => {
    const suffix = pathOf(call);
    if (call.method === 'GET' && suffix === '/git/ref/heads/main') {
      refReads += 1;
      if (refReads > 1) throw new Error('recheck lost ghp_test_token_value');
      return jsonResponse({ ref: 'refs/heads/main', object: { sha: 'head-sha' } });
    }
    if (call.method === 'PATCH' && suffix === '/git/refs/heads/main') {
      throw new Error('socket closed');
    }
    return server(call);
  });

  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: update overview',
        files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '# Updated' }],
      }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'network');
      assert.equal(error.status, 0);
      assert.equal(error.commitOutcome, 'unknown');
      assert.match(error.message, /could not be confirmed/);
      assert.match(error.message, /Reload/);
      assert.ok(!error.message.includes('ghp_test_token_value'), 'the message leaked the token');
      assert.ok(!error.message.includes('Bearer'), 'the message leaked the auth scheme');
      return true;
    }
  );
  assert.equal(calls.filter((call) => call.method === 'PATCH').length, 1);
});

test('commitFiles rethrows a non-network ref update failure without re-reading the head', async () => {
  const server = commitServer();
  const { client, calls } = makeClient((call) => {
    if (call.method === 'PATCH') return jsonResponse({ message: 'boom' }, 500);
    return server(call);
  });

  await assert.rejects(
    () =>
      client.commitFiles({
        message: 'docs: update overview',
        files: [{ path: 'src/content/docs/voxelworld/index.mdx', content: '# Updated' }],
      }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'server');
      assert.equal(error.status, 500);
      assert.equal(error.commitOutcome, undefined);
      return true;
    }
  );
  assert.equal(
    calls.filter((call) => call.method === 'GET' && pathOf(call) === '/git/ref/heads/main').length,
    1
  );
  assert.equal(calls.filter((call) => call.method === 'PATCH').length, 1);
});

/* --------------------------------------------------- ref-based contents */

test('contentsUrl, readTextAt, readBinaryAt and remoteShaAt read an explicit ref', async () => {
  const { client, calls } = makeClient((call) => {
    const ref = new URL(call.url).searchParams.get('ref');
    if (ref === 'release/1') {
      return jsonResponse({
        content: Buffer.from('Release body', 'utf8').toString('base64'),
        sha: 'release-sha',
        encoding: 'base64',
        size: 12,
      });
    }
    if (ref === 'old/2') {
      return jsonResponse({ content: 'AAECAwQF', sha: 'bin-sha', encoding: 'base64' });
    }
    return jsonResponse({ message: 'Not Found' }, 404);
  });

  assert.equal(
    client.contentsUrl('src/content/docs/a b.mdx'),
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/contents/src/content/docs/a%20b.mdx?ref=main'
  );
  assert.equal(
    client.contentsUrl('src/content/docs/a b.mdx', 'release/1'),
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/contents/src/content/docs/a%20b.mdx?ref=release%2F1'
  );

  const text = await client.readTextAt('src/content/docs/my page.mdx', 'release/1');
  assert.deepEqual(text, { text: 'Release body', sha: 'release-sha' });
  const binary = await client.readBinaryAt('assets/logo.png', 'old/2');
  assert.deepEqual(binary, { base64: 'AAECAwQF', sha: 'bin-sha', size: 6 });
  assert.equal(await client.remoteShaAt('src/content/docs/my page.mdx', 'release/1'), 'release-sha');
  assert.equal(await client.readTextAt('src/content/docs/missing.mdx', 'main'), null);
  assert.equal(await client.readBinaryAt('assets/missing.png', 'main'), null);
  assert.equal(await client.remoteShaAt('src/content/docs/missing.mdx', 'main'), null);

  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/contents/src/content/docs/my%20page.mdx?ref=release%2F1'
  );
  assert.equal(
    calls[1].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/contents/assets/logo.png?ref=old%2F2'
  );

  const before = calls.length;
  await assert.rejects(
    () => client.readTextAt('src/content/docs/my page.mdx', '   '),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
  await assert.rejects(
    () => client.remoteShaAt('src/content/docs/my page.mdx', '\u0000'),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
  assert.equal(calls.length, before);
});

test('listCommits adds page only when greater than one', async () => {
  const { client, calls } = makeClient(() => jsonResponse([]));
  await client.listCommits({ limit: 5, path: 'src/content/docs', page: 3 });
  await client.listCommits({ limit: 5, page: 1 });
  await client.listCommits({ limit: 5, page: 0 });

  const first = new URL(calls[0].url);
  assert.equal(first.searchParams.get('sha'), 'main');
  assert.equal(first.searchParams.get('per_page'), '5');
  assert.equal(first.searchParams.get('path'), 'src/content/docs');
  assert.equal(first.searchParams.get('page'), '3');
  assert.equal(new URL(calls[1].url).searchParams.get('page'), null);
  assert.equal(new URL(calls[2].url).searchParams.get('page'), null);
});

/* ------------------------------------------------------- commit details */

test('getCommitDetails maps commit metadata and files safely', async () => {
  const { client, calls } = makeClient(() =>
    jsonResponse({
      sha: 'abc123',
      html_url: 'https://github.com/o/r/commit/abc123',
      author: { login: 'octocat' },
      commit: {
        message: 'docs: update overview',
        author: { name: 'Ada', date: '2026-12-15T10:00:00Z' },
        committer: { date: '2026-12-15T11:00:00Z' },
      },
      parents: [{ sha: 'p1' }, null, { sha: 42 }, { sha: 'p2' }],
      files: [
        { filename: 'a.mdx', status: 'modified', additions: 3, deletions: 1, changes: 4, patch: '@@ -1 +1 @@' },
        { filename: 'old.mdx', previous_filename: 'older.mdx', status: 'renamed', additions: 'bad', deletions: 2, changes: 2 },
        { filename: 'b.mdx', status: 'mystery', additions: null, deletions: undefined, changes: -4 },
        null,
      ],
    })
  );

  const details = await client.getCommitDetails('release/1');
  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/commits/release%2F1'
  );
  assert.deepEqual(details, {
    sha: 'abc123',
    message: 'docs: update overview',
    authorName: 'Ada',
    authorLogin: 'octocat',
    date: '2026-12-15T11:00:00Z',
    htmlUrl: 'https://github.com/o/r/commit/abc123',
    parents: ['p1', 'p2'],
    files: [
      { filename: 'a.mdx', status: 'modified', additions: 3, deletions: 1, changes: 4, patch: '@@ -1 +1 @@' },
      { filename: 'old.mdx', previousFilename: 'older.mdx', status: 'renamed', additions: 0, deletions: 2, changes: 2 },
      { filename: 'b.mdx', status: 'modified', additions: 0, deletions: 0, changes: 0 },
    ],
  });

  const minimal = makeClient(() =>
    jsonResponse({ sha: 'def456', commit: { message: 'minimal' }, author: null, parents: 'bad', files: 'bad' })
  );
  assert.deepEqual(await minimal.client.getCommitDetails('def456'), {
    sha: 'def456',
    message: 'minimal',
    authorName: '',
    authorLogin: '',
    date: '',
    htmlUrl: 'https://github.com/ITSSELINASOON/project-documentation/commit/def456',
    parents: [],
    files: [],
  });
  const before = minimal.calls.length;
  await assert.rejects(
    () => minimal.client.getCommitDetails('   '),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
  assert.equal(minimal.calls.length, before);
});

/* ------------------------------------------------------------- identity */

test('getAuthenticatedUser requests /user and maps login and optional name', async () => {
  const { client, calls } = makeClient(() =>
    jsonResponse({ login: 'octocat', name: 'The Octocat' })
  );
  assert.deepEqual(await client.getAuthenticatedUser(), { login: 'octocat', name: 'The Octocat' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'https://api.github.com/user');
  assert.equal(calls[0].headers.Authorization, 'Bearer ghp_test_token_value');

  const noName = makeClient(() => jsonResponse({ login: 'octocat', name: null }));
  const result = await noName.client.getAuthenticatedUser();
  assert.deepEqual(result, { login: 'octocat' });
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'name'), false);
});

test('getAuthenticatedUser scrubs the token from auth errors', async () => {
  const token = 'ghp_supersecret_value_123';
  const { client } = makeClient(
    () => jsonResponse({ message: 'Bad credentials for ' + token }, 401),
    { token }
  );
  await assert.rejects(
    () => client.getAuthenticatedUser(),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'auth');
      assert.equal(error.status, 401);
      assert.ok(!error.message.includes(token));
      assert.ok(!error.message.includes('Bearer'));
      return true;
    }
  );
});

/* -------------------------------------------------------------- actions */

test('listWorkflows maps workflow entries', async () => {
  const { client, calls } = makeClient(() =>
    jsonResponse({
      total_count: 4,
      workflows: [
        {
          id: 1,
          name: 'Deploy',
          path: '.github/workflows/deploy.yml',
          state: 'active',
          html_url: 'https://github.com/o/r/actions/workflows/deploy.yml',
        },
        { id: 2, name: 'CI', path: '.github/workflows/ci.yml', state: 'disabled_manually' },
        null,
        { id: 'bad', name: 'Bad' },
      ],
    })
  );
  const workflows = await client.listWorkflows();
  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/actions/workflows'
  );
  assert.deepEqual(workflows, [
    {
      id: 1,
      name: 'Deploy',
      path: '.github/workflows/deploy.yml',
      state: 'active',
      htmlUrl: 'https://github.com/o/r/actions/workflows/deploy.yml',
    },
    { id: 2, name: 'CI', path: '.github/workflows/ci.yml', state: 'disabled_manually' },
  ]);

  const malformed = makeClient(() => jsonResponse({ total_count: 0, workflows: 'nope' }));
  assert.deepEqual(await malformed.client.listWorkflows(), []);
});

test('listWorkflowRuns builds filtered URLs and maps runs', async () => {
  const rawRun = {
    id: 100,
    name: 'Deploy',
    workflow_id: 5,
    run_number: 7,
    event: 'workflow_dispatch',
    status: 'completed',
    conclusion: 'success',
    head_branch: 'feature/x',
    head_sha: 'abc',
    html_url: 'https://github.com/o/r/actions/runs/100',
    created_at: 'c',
    updated_at: 'u',
    display_title: 'Deploy docs',
  };
  const { client, calls } = makeClient(() =>
    jsonResponse({ total_count: 2, workflow_runs: [rawRun, null] })
  );

  const runs = await client.listWorkflowRuns({
    workflowId: 5,
    branch: 'feature/x',
    event: 'workflow_dispatch',
    perPage: 500,
    page: 2,
  });
  const url = new URL(calls[0].url);
  assert.equal(
    url.pathname,
    '/repos/ITSSELINASOON/project-documentation/actions/workflows/5/runs'
  );
  assert.equal(url.searchParams.get('branch'), 'feature/x');
  assert.equal(url.searchParams.get('event'), 'workflow_dispatch');
  assert.equal(url.searchParams.get('per_page'), '100');
  assert.equal(url.searchParams.get('page'), '2');
  assert.deepEqual(runs, [
    {
      id: 100,
      name: 'Deploy',
      workflowId: 5,
      runNumber: 7,
      event: 'workflow_dispatch',
      status: 'completed',
      conclusion: 'success',
      branch: 'feature/x',
      headSha: 'abc',
      htmlUrl: 'https://github.com/o/r/actions/runs/100',
      createdAt: 'c',
      updatedAt: 'u',
      displayTitle: 'Deploy docs',
    },
  ]);

  await client.listWorkflowRuns();
  assert.equal(
    calls[1].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/actions/runs'
  );
  await client.listWorkflowRuns({ workflowId: 'ci.yml', page: 1, perPage: 0 });
  const third = new URL(calls[2].url);
  assert.equal(
    third.pathname,
    '/repos/ITSSELINASOON/project-documentation/actions/workflows/ci.yml/runs'
  );
  assert.equal(third.searchParams.get('per_page'), '1');
  assert.equal(third.searchParams.get('page'), null);
});

test('getWorkflowRun and listWorkflowRunJobs map details and steps', async () => {
  const { client, calls } = makeClient((call) => {
    const suffix = pathOf(call);
    if (call.method === 'GET' && suffix === '/actions/runs/42') {
      return jsonResponse({
        id: 42,
        name: 'CI',
        workflow_id: 9,
        run_number: 3,
        event: 'push',
        status: 'in_progress',
        conclusion: null,
        head_branch: 'main',
        head_sha: 'sha-42',
        html_url: 'https://github.com/o/r/actions/runs/42',
        created_at: 'c',
        updated_at: 'u',
      });
    }
    if (call.method === 'GET' && suffix === '/actions/runs/42/jobs') {
      return jsonResponse({
        total_count: 2,
        jobs: [
          {
            id: 7,
            name: 'build',
            status: 'completed',
            conclusion: 'success',
            started_at: 's',
            completed_at: null,
            html_url: 'https://github.com/o/r/actions/runs/42/job/7',
            steps: [
              { number: 1, name: 'checkout', status: 'completed', conclusion: 'success' },
              { number: 2, name: 'cache', status: 'skipped', conclusion: null },
              null,
            ],
          },
          null,
        ],
      });
    }
    throw new Error('Unexpected request: ' + call.method + ' ' + suffix);
  });

  const run = await client.getWorkflowRun(42);
  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/actions/runs/42'
  );
  assert.deepEqual(run, {
    id: 42,
    name: 'CI',
    workflowId: 9,
    runNumber: 3,
    event: 'push',
    status: 'in_progress',
    conclusion: null,
    branch: 'main',
    headSha: 'sha-42',
    htmlUrl: 'https://github.com/o/r/actions/runs/42',
    createdAt: 'c',
    updatedAt: 'u',
  });

  const jobs = await client.listWorkflowRunJobs(42);
  assert.equal(
    calls[1].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/actions/runs/42/jobs'
  );
  assert.deepEqual(jobs, [
    {
      id: 7,
      name: 'build',
      status: 'completed',
      conclusion: 'success',
      startedAt: 's',
      completedAt: null,
      htmlUrl: 'https://github.com/o/r/actions/runs/42/job/7',
      steps: [
        { number: 1, name: 'checkout', status: 'completed', conclusion: 'success' },
        { number: 2, name: 'cache', status: 'skipped', conclusion: null },
      ],
    },
  ]);

  const before = calls.length;
  await assert.rejects(
    () => client.getWorkflowRun(''),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
  await assert.rejects(
    () => client.listWorkflowRunJobs('  '),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
  assert.equal(calls.length, before);

  const malformed = makeClient(() => jsonResponse(null));
  await assert.rejects(
    () => malformed.client.getWorkflowRun(1),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
});

test('dispatchWorkflow, rerunWorkflow and cancelWorkflowRun send payloads and accept empty responses', async () => {
  const { client, calls } = makeClient((call) => {
    const suffix = pathOf(call);
    if (call.method === 'POST' && suffix.startsWith('/actions/workflows/') && suffix.endsWith('/dispatches')) {
      return new Response(null, { status: 204 });
    }
    if (call.method === 'POST' && suffix === '/actions/runs/42/rerun') {
      return new Response(null, { status: 201 });
    }
    if (call.method === 'POST' && suffix === '/actions/runs/42/cancel') {
      return new Response(null, { status: 202 });
    }
    throw new Error('Unexpected request: ' + call.method + ' ' + suffix);
  });

  await client.dispatchWorkflow('deploy.yml', 'main', { environment: 'production', dry_run: 'false' });
  await client.dispatchWorkflow(5, 'main');
  await client.rerunWorkflow(42);
  await client.cancelWorkflowRun(42);

  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/actions/workflows/deploy.yml/dispatches'
  );
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, {
    ref: 'main',
    inputs: { environment: 'production', dry_run: 'false' },
  });
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[1].body, { ref: 'main' });
  assert.equal(
    calls[1].url.endsWith('/actions/workflows/5/dispatches'),
    true
  );
  assert.equal(calls[2].method, 'POST');
  assert.equal(calls[2].url.endsWith('/actions/runs/42/rerun'), true);
  assert.equal(calls[2].headers['Content-Type'], undefined);
  assert.equal(calls[2].body, null);
  assert.equal(calls[3].method, 'POST');
  assert.equal(calls[3].url.endsWith('/actions/runs/42/cancel'), true);
  assert.equal(calls[3].body, null);

  const before = calls.length;
  for (const run of [
    () => client.dispatchWorkflow('', 'main'),
    () => client.dispatchWorkflow(1, '  '),
    () => client.dispatchWorkflow(1, 'main', { bad: 42 as unknown as string }),
    () => client.dispatchWorkflow(1, 'main', [] as unknown as Record<string, string>),
    () => client.rerunWorkflow(''),
    () => client.cancelWorkflowRun('   '),
  ]) {
    await assert.rejects(
      run,
      (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
    );
  }
  assert.equal(calls.length, before);
});

/* ------------------------------------------------- deployments & pages */

test('listDeployments aggregates deployment statuses and tolerates status failures', async () => {
  const { client, calls } = makeClient((call) => {
    const suffix = pathOf(call);
    if (call.method === 'GET' && suffix === '/deployments') {
      return jsonResponse([
        {
          id: 1,
          environment: 'Production',
          ref: 'main',
          sha: 'sha-1',
          creator: { login: 'alice' },
          created_at: '2026-12-15T10:00:00Z',
          updated_at: '2026-12-15T10:05:00Z',
          description: 'Deploy 1',
          payload: { description: 'payload 1' },
        },
        {
          id: 2,
          environment: 'Preview',
          ref: 'pr/1',
          sha: 'sha-2',
          creator: null,
          created_at: '2026-12-15T09:00:00Z',
          updated_at: '2026-12-15T09:05:00Z',
          payload: { description: 'from payload' },
        },
        null,
        { id: 'bad' },
      ]);
    }
    if (call.method === 'GET' && suffix === '/deployments/1/statuses') {
      return jsonResponse([
        {
          id: 10,
          state: 'queued',
          description: 'queued',
          environment_url: '',
          created_at: '2026-12-15T10:00:00Z',
          updated_at: '2026-12-15T10:00:00Z',
        },
        {
          id: 11,
          state: 'success',
          description: 'deployed',
          environment_url: 'https://docs.example.com',
          created_at: '2026-12-15T11:00:00Z',
          updated_at: '2026-12-15T11:01:00Z',
        },
        {
          id: 9,
          state: 'in_progress',
          description: 'building',
          environment_url: '',
          created_at: '2026-12-15T10:30:00Z',
          updated_at: '2026-12-15T10:30:00Z',
        },
      ]);
    }
    if (call.method === 'GET' && suffix === '/deployments/2/statuses') {
      return jsonResponse({ message: 'Resource not accessible' }, 403);
    }
    throw new Error('Unexpected request: ' + call.method + ' ' + suffix);
  });

  const deployments = await client.listDeployments({ environment: 'Production', perPage: 100 });
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/repos/ITSSELINASOON/project-documentation/deployments');
  assert.equal(url.searchParams.get('per_page'), '30');
  assert.equal(url.searchParams.get('environment'), 'Production');
  assert.deepEqual(
    calls.map((call) => call.method + ' ' + pathOf(call)),
    [
      'GET /deployments',
      'GET /deployments/1/statuses',
      'GET /deployments/2/statuses',
    ]
  );
  assert.equal(new URL(calls[1].url).searchParams.get('per_page'), '10');
  assert.equal(new URL(calls[2].url).searchParams.get('per_page'), '10');

  assert.deepEqual(deployments, [
    {
      id: 1,
      environment: 'Production',
      ref: 'main',
      sha: 'sha-1',
      creator: 'alice',
      createdAt: '2026-12-15T10:00:00Z',
      updatedAt: '2026-12-15T10:05:00Z',
      description: 'Deploy 1',
      latestState: 'success',
      latestDescription: 'deployed',
      environmentUrl: 'https://docs.example.com',
      statuses: [
        {
          id: 10,
          state: 'queued',
          description: 'queued',
          environmentUrl: '',
          createdAt: '2026-12-15T10:00:00Z',
          updatedAt: '2026-12-15T10:00:00Z',
        },
        {
          id: 11,
          state: 'success',
          description: 'deployed',
          environmentUrl: 'https://docs.example.com',
          createdAt: '2026-12-15T11:00:00Z',
          updatedAt: '2026-12-15T11:01:00Z',
        },
        {
          id: 9,
          state: 'in_progress',
          description: 'building',
          environmentUrl: '',
          createdAt: '2026-12-15T10:30:00Z',
          updatedAt: '2026-12-15T10:30:00Z',
        },
      ],
    },
    {
      id: 2,
      environment: 'Preview',
      ref: 'pr/1',
      sha: 'sha-2',
      creator: '',
      createdAt: '2026-12-15T09:00:00Z',
      updatedAt: '2026-12-15T09:05:00Z',
      description: 'from payload',
      latestState: '',
      latestDescription: '',
      environmentUrl: '',
      statuses: [],
    },
  ]);
});

test('listDeployments defaults to ten per page and listDeploymentStatuses maps fields', async () => {
  const { client, calls } = makeClient((call) => {
    const suffix = pathOf(call);
    if (suffix === '/deployments') return jsonResponse([]);
    if (suffix === '/deployments/5/statuses') {
      return jsonResponse([
        {
          id: 1,
          state: 'success',
          description: 'live',
          environment_url: 'https://docs.example.com',
          created_at: 'c',
          updated_at: 'u',
        },
        { id: 2, state: 'inactive', environment_url: null, created_at: 'c2' },
        null,
      ]);
    }
    throw new Error('Unexpected request: ' + call.method + ' ' + suffix);
  });

  assert.deepEqual(await client.listDeployments(), []);
  const deploymentsUrl = new URL(calls[0].url);
  assert.equal(deploymentsUrl.searchParams.get('per_page'), '10');
  assert.equal(deploymentsUrl.searchParams.get('environment'), null);

  const statuses = await client.listDeploymentStatuses(5);
  assert.equal(pathOf(calls[1]), '/deployments/5/statuses');
  assert.equal(new URL(calls[1].url).searchParams.get('per_page'), '10');
  assert.deepEqual(statuses, [
    {
      id: 1,
      state: 'success',
      description: 'live',
      environmentUrl: 'https://docs.example.com',
      createdAt: 'c',
      updatedAt: 'u',
    },
    {
      id: 2,
      state: 'inactive',
      description: '',
      environmentUrl: '',
      createdAt: 'c2',
      updatedAt: '',
    },
  ]);

  const before = calls.length;
  await assert.rejects(
    () => client.listDeploymentStatuses(''),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
  assert.equal(calls.length, before);
});

test('getPagesInfo and getLatestPagesBuild map Pages API responses', async () => {
  const { client, calls } = makeClient((call) => {
    const suffix = pathOf(call);
    if (call.method === 'GET' && suffix === '/pages') {
      return jsonResponse({
        html_url: 'https://docs.example.com/',
        status: 'built',
        cname: 'docs.example.com',
        build_type: 'workflow',
        source: { branch: 'main', path: '/' },
      });
    }
    if (call.method === 'GET' && suffix === '/pages/builds/latest') {
      return jsonResponse({
        status: 'built',
        error: { message: '' },
        commit: 'abc123',
        created_at: '2026-12-15T10:00:00Z',
        updated_at: '2026-12-15T10:01:00Z',
        duration: 1234,
        url: 'https://docs.example.com/builds/1',
      });
    }
    throw new Error('Unexpected request: ' + call.method + ' ' + suffix);
  });

  assert.deepEqual(await client.getPagesInfo(), {
    htmlUrl: 'https://docs.example.com/',
    status: 'built',
    cname: 'docs.example.com',
    buildType: 'workflow',
    sourceBranch: 'main',
    sourcePath: '/',
  });
  assert.deepEqual(await client.getLatestPagesBuild(), {
    status: 'built',
    errorMessage: '',
    commit: 'abc123',
    createdAt: '2026-12-15T10:00:00Z',
    updatedAt: '2026-12-15T10:01:00Z',
    duration: 1234,
    url: 'https://docs.example.com/builds/1',
  });
  assert.deepEqual(
    calls.map((call) => call.method + ' ' + pathOf(call)),
    ['GET /pages', 'GET /pages/builds/latest']
  );
});

test('getPagesInfo and getLatestPagesBuild return null on 404 and map build errors', async () => {
  const missing = makeClient(() => jsonResponse({ message: 'Not Found' }, 404));
  assert.equal(await missing.client.getPagesInfo(), null);
  assert.equal(await missing.client.getLatestPagesBuild(), null);

  const failed = makeClient((call) => {
    if (pathOf(call) === '/pages/builds/latest') {
      return jsonResponse({
        status: 'errored',
        error: { message: 'Build failed' },
        commit: 'bad-sha',
        created_at: 'c',
        updated_at: 'u',
        duration: 42,
      });
    }
    return jsonResponse({ message: 'Forbidden for ghp_test_token_value' }, 403);
  });
  await assert.rejects(
    () => failed.client.getPagesInfo(),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'forbidden');
      assert.equal(error.status, 403);
      assert.ok(!error.message.includes('ghp_test_token_value'));
      return true;
    }
  );
  const build = await failed.client.getLatestPagesBuild();
  assert.ok(build);
  assert.deepEqual(build, {
    status: 'errored',
    errorMessage: 'Build failed',
    commit: 'bad-sha',
    createdAt: 'c',
    updatedAt: 'u',
    duration: 42,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(build, 'url'), false);
});

/* ------------------------------------------------- pulls & branch refs */

test('listPullRequests builds query params and maps pull requests', async () => {
  const { client, calls } = makeClient(() =>
    jsonResponse([
      {
        number: 12,
        title: 'Preview',
        state: 'open',
        head: { ref: 'preview/x', sha: 'sha1' },
        html_url: 'https://github.com/o/r/pull/12',
        created_at: 'c',
        updated_at: 'u',
        draft: true,
      },
      {
        number: 11,
        title: 'Old',
        state: 'closed',
        head: { ref: 'old', sha: 'sha2' },
        draft: false,
      },
      null,
    ])
  );

  const pulls = await client.listPullRequests({ state: 'all', perPage: 1000, page: 2 });
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/repos/ITSSELINASOON/project-documentation/pulls');
  assert.equal(url.searchParams.get('state'), 'all');
  assert.equal(url.searchParams.get('per_page'), '100');
  assert.equal(url.searchParams.get('page'), '2');
  assert.deepEqual(pulls, [
    {
      number: 12,
      title: 'Preview',
      state: 'open',
      branch: 'preview/x',
      sha: 'sha1',
      htmlUrl: 'https://github.com/o/r/pull/12',
      createdAt: 'c',
      updatedAt: 'u',
      draft: true,
    },
    {
      number: 11,
      title: 'Old',
      state: 'closed',
      branch: 'old',
      sha: 'sha2',
      htmlUrl: '',
      createdAt: '',
      updatedAt: '',
      draft: false,
    },
  ]);

  await client.listPullRequests();
  assert.equal(
    calls[1].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/pulls'
  );
  await client.listPullRequests({ state: 'open', page: 1 });
  const third = new URL(calls[2].url);
  assert.equal(third.searchParams.get('state'), 'open');
  assert.equal(third.searchParams.get('page'), null);

  const before = calls.length;
  await assert.rejects(
    () => client.listPullRequests({ state: 'merged' as unknown as 'open' }),
    (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
  );
  assert.equal(calls.length, before);
});

test('createPullRequest sends title, head, base, body and draft and maps the response', async () => {
  let nextNumber = 13;
  const { client, calls } = makeClient((call) => {
    const body = call.body;
    return jsonResponse(
      {
        number: nextNumber++,
        title: body.title,
        state: 'open',
        draft: Boolean(body.draft),
        head: { ref: body.head, sha: 'head-sha' },
        html_url: 'https://github.com/o/r/pull/13',
        created_at: 'c',
        updated_at: 'u',
      },
      201
    );
  });

  const created = await client.createPullRequest({
    title: '  New preview  ',
    head: 'preview/new',
    body: 'Preview body',
    draft: true,
  });
  assert.equal(calls[0].method, 'POST');
  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/pulls'
  );
  assert.deepEqual(calls[0].body, {
    title: 'New preview',
    head: 'preview/new',
    base: 'main',
    body: 'Preview body',
    draft: true,
  });
  assert.deepEqual(created, {
    number: 13,
    title: 'New preview',
    state: 'open',
    branch: 'preview/new',
    sha: 'head-sha',
    htmlUrl: 'https://github.com/o/r/pull/13',
    createdAt: 'c',
    updatedAt: 'u',
    draft: true,
  });

  await client.createPullRequest({ title: 'Minimal', head: 'preview/min', base: 'develop' });
  assert.deepEqual(calls[1].body, { title: 'Minimal', head: 'preview/min', base: 'develop' });

  const before = calls.length;
  for (const bad of [
    { title: '   ', head: 'preview/x' },
    { title: 'No head', head: '   ' },
    { title: 'Bad base', head: 'preview/x', base: '   ' },
    { title: 'Bad body', head: 'preview/x', body: 42 as unknown as string },
    { title: 'Bad draft', head: 'preview/x', draft: 'yes' as unknown as boolean },
    { title: 'Bad head', head: 'preview/\u0000x' },
  ]) {
    await assert.rejects(
      () => client.createPullRequest(bad),
      (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
    );
  }
  assert.equal(calls.length, before);
});

test('createBranchRef posts refs/heads and rejects unsafe or invalid input', async () => {
  const { client, calls } = makeClient((call) => {
    if (call.method === 'POST' && pathOf(call) === '/git/refs') {
      return jsonResponse({ ref: call.body.ref, object: { type: 'commit', sha: call.body.sha } }, 201);
    }
    throw new Error('Unexpected request: ' + call.method + ' ' + pathOf(call));
  });

  const created = await client.createBranchRef('preview/feature-1', 'abc123');
  assert.deepEqual(created, { ref: 'refs/heads/preview/feature-1', sha: 'abc123' });
  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/ITSSELINASOON/project-documentation/git/refs'
  );
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { ref: 'refs/heads/preview/feature-1', sha: 'abc123' });

  for (const name of ['v1.0-preview', 'feature/nested_branch-2']) {
    await client.createBranchRef(name, 'abc123');
  }

  const badNames = [
    '',
    '/leading',
    'trailing/',
    'a//b',
    'a/../b',
    'has space',
    'tab\tname',
    'ctrl\u0000name',
    'x'.repeat(121),
    'back\\slash',
    'a~b',
    'a:b',
    'a?b',
    'a*b',
    'a[b',
    'a^b',
    'a@{b',
    'dot.',
    '.hidden',
    'feature/./x',
    'feature/x.lock',
  ];
  const before = calls.length;
  for (const name of badNames) {
    await assert.rejects(
      () => client.createBranchRef(name, 'abc123'),
      (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
    );
  }
  for (const badSha of ['', '   ', 'abc def', 'abc\u0000']) {
    await assert.rejects(
      () => client.createBranchRef('preview/ok', badSha),
      (error: unknown) => error instanceof GitHubError && error.kind === 'validation'
    );
  }
  assert.equal(calls.length, before);
});

test('createBranchRef maps a 422 duplicate ref to a conflict', async () => {
  const { client } = makeClient(() =>
    jsonResponse({ message: 'Reference already exists' }, 422)
  );
  await assert.rejects(
    () => client.createBranchRef('preview/existing', 'abc123'),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'conflict');
      assert.equal(error.status, 422);
      return true;
    }
  );
});

/* ---------------------------------------------- errors & token scrubbing */

test('new GitHub API methods preserve error mapping and scrub the token', async () => {
  const token = 'ghp_supersecret_value_123';
  const forbidden = makeClient(
    () => jsonResponse({ message: 'Forbidden for ' + token }, 403),
    { token }
  );
  for (const run of [
    () => forbidden.client.listWorkflows(),
    () => forbidden.client.listDeployments(),
    () => forbidden.client.getPagesInfo(),
    () => forbidden.client.getLatestPagesBuild(),
    () => forbidden.client.listPullRequests(),
  ]) {
    await assert.rejects(run, (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'forbidden');
      assert.equal(error.status, 403);
      assert.ok(!error.message.includes(token));
      assert.ok(!error.message.includes('Bearer'));
      return true;
    });
  }

  const notFound = makeClient(() => jsonResponse({ message: 'Not Found' }, 404), { token });
  for (const run of [
    () => notFound.client.getWorkflowRun(999),
    () => notFound.client.listWorkflowRunJobs(999),
    () => notFound.client.rerunWorkflow(999),
    () => notFound.client.cancelWorkflowRun(999),
    () => notFound.client.dispatchWorkflow(999, 'main'),
    () => notFound.client.getCommitDetails('missing'),
    () => notFound.client.listWorkflows(),
  ]) {
    await assert.rejects(run, (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'not_found');
      assert.equal(error.status, 404);
      return true;
    });
  }

  const network = makeClient(
    () => {
      throw new Error('socket closed for ' + token);
    },
    { token }
  );
  await assert.rejects(
    () => network.client.dispatchWorkflow(1, 'main'),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.kind, 'network');
      assert.ok(!error.message.includes(token));
      assert.ok(!error.message.includes('Bearer'));
      return true;
    }
  );
});

