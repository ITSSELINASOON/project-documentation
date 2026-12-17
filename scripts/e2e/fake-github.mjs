/*
 * In-memory GitHub API used by the browser end-to-end test.
 *
 * It implements just the Contents and Git Data endpoints the console calls,
 * keeps a real commit graph in memory, and applies trees to the file map on a
 * ref update. No network, no token, no repository mutation.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const jsonHeaders = { 'content-type': 'application/json; charset=utf-8' };

function hash(value) {
  return createHash('sha1').update(value).digest('hex');
}

function b64(value) {
  return Buffer.from(value).toString('base64');
}

function unb64(value) {
  return Buffer.from(value.replace(/\s+/g, ''), 'base64').toString('utf8');
}

function response(status, payload) {
  return {
    status,
    headers: jsonHeaders,
    body: payload === null ? '' : JSON.stringify(payload),
  };
}

function decodePath(path) {
  return path
    .split('/')
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment))
    .join('/');
}

/** Collect the real documentation files that the fake repository should expose. */
export function loadRepository(root) {
  const files = new Map();
  const visited = new Set();
  const add = (full, repoPath) => {
    const content = readFileSync(full, 'utf8');
    const key = repoPath.split(sep).join('/');
    if (visited.has(key)) return;
    visited.add(key);
    files.set(key, { content, encoding: 'utf8' });
  };
  const walk = (dir, repoDir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const repoPath = repoDir ? repoDir + '/' + entry.name : entry.name;
      if (entry.isDirectory()) walk(full, repoPath);
      else add(full, repoPath);
    }
  };
  walk(join(root, 'src/content/docs'), 'src/content/docs');
  add(join(root, 'src/data/projects.json'), 'src/data/projects.json');
  add(join(root, 'src/data/presets.json'), 'src/data/presets.json');
  return files;
}

export function createFakeGitHub(options) {
  const repo = options.repo;
  const branch = options.branch;
  const files = options.files;
  const requests = [];
  const blobs = new Map();
  const trees = new Map();
  const commits = [];
  const now = new Date('2026-12-15T00:00:00Z').toISOString();
  let nextFailure = null;
  let nextHold = null;

  function matches(match, method, url) {
    if (typeof match === 'function') return Boolean(match(method, url));
    return typeof match === 'string' ? url.includes(match) : false;
  }

  let headSha = hash('head-initial');
  let headTree = hash('tree-initial');
  commits.push({
    sha: headSha,
    message: 'Initial test state',
    tree: headTree,
    parents: [],
    date: now,
    paths: [...files.keys()],
  });

  function fileSha(path) {
    const file = files.get(path);
    return file ? hash(path + '\u0000' + file.content) : null;
  }

  function filePayload(path) {
    const file = files.get(path);
    if (!file) return null;
    const content = file.encoding === 'base64' ? file.content : b64(file.content);
    return {
      type: 'file',
      encoding: 'base64',
      content,
      sha: fileSha(path),
      name: path.split('/').pop(),
      path,
      size: Buffer.from(content, 'base64').length,
      download_url: 'https://raw.githubusercontent.com/' + repo + '/' + branch + '/' + path,
    };
  }

  function dirPayload(path) {
    const prefix = path ? path + '/' : '';
    const entries = new Map();
    for (const filePath of files.keys()) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      const name = rest.split('/')[0];
      const childPath = prefix + name;
      const isDir = rest.includes('/');
      if (!entries.has(childPath)) {
        entries.set(childPath, {
          type: isDir ? 'dir' : 'file',
          name,
          path: childPath,
          sha: isDir ? hash('dir:' + childPath) : fileSha(childPath),
          size: isDir ? undefined : Buffer.byteLength(files.get(childPath).content),
          download_url: isDir ? null : 'https://raw.githubusercontent.com/' + repo + '/' + branch + '/' + childPath,
        });
      }
    }
    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function findCommit(sha) {
    return commits.find((commit) => commit.sha === sha) || null;
  }

  function commitSummary(commit) {
    return {
      sha: commit.sha,
      html_url: 'https://github.com/' + repo + '/commit/' + commit.sha,
      commit: { message: commit.message, author: { name: 'Test', date: commit.date } },
      tree: { sha: commit.tree },
    };
  }

  async function handle(method, urlText, bodyText) {
    const url = new URL(urlText);
    const pathname = url.pathname;
    const prefix = '/repos/' + repo;
    const record = { method, url: urlText, body: bodyText ? JSON.parse(bodyText) : null };
    requests.push(record);

    if (nextHold && matches(nextHold.match, method, urlText)) {
      const hold = nextHold;
      nextHold = null;
      await hold.gate;
    }
    if (nextFailure && matches(nextFailure.match, method, urlText)) {
      const failure = nextFailure;
      nextFailure = null;
      return response(failure.status, { message: failure.message });
    }

    if (!pathname.startsWith(prefix)) return response(404, { message: 'Not Found' });
    const rest = pathname.slice(prefix.length);
    const body = record.body;

    if (method === 'GET' && rest === '') {
      return response(200, {
        full_name: repo,
        default_branch: branch,
        html_url: 'https://github.com/' + repo,
        permissions: { admin: true, push: true, pull: true },
      });
    }

    if (rest.startsWith('/contents')) {
      const suffix = rest.slice('/contents/'.length);
      const repoPath = decodePath(suffix.split('?')[0]);
      if (method === 'GET') {
        const file = filePayload(repoPath);
        if (file) return response(200, file);
        const listing = dirPayload(repoPath);
        if (listing.length) return response(200, listing);
        return response(404, { message: 'Not Found', status: '404' });
      }
      if (method === 'PUT') {
        const existing = fileSha(repoPath);
        if (body && body.sha && existing !== body.sha) {
          return response(409, { message: 'sha does not match' });
        }
        files.set(repoPath, { content: body.content, encoding: 'base64' });
        headSha = hash(headSha + repoPath + body.content);
        commits.push({
          sha: headSha,
          message: body.message,
          tree: headTree,
          parents: [commits[0].sha],
          date: now,
          paths: [repoPath],
        });
        return response(200, { content: filePayload(repoPath), commit: commitSummary(commits[commits.length - 1]) });
      }
      if (method === 'DELETE') {
        const existing = fileSha(repoPath);
        if (!existing || (body.sha && body.sha !== existing)) return response(409, { message: 'sha does not match' });
        files.delete(repoPath);
        headSha = hash(headSha + 'delete' + repoPath);
        commits.push({
          sha: headSha,
          message: body.message,
          tree: headTree,
          parents: [commits[0].sha],
          date: now,
          paths: [repoPath],
        });
        return response(200, { commit: commitSummary(commits[commits.length - 1]) });
      }
      return response(405, { message: 'Method not allowed' });
    }

    if (rest.startsWith('/git/ref/heads/') || rest.startsWith('/git/refs/heads/')) {
      if (method === 'GET') return response(200, { ref: 'refs/heads/' + branch, object: { type: 'commit', sha: headSha } });
      if (method === 'PATCH') {
        if (body && body.force) return response(422, { message: 'force is not allowed' });
        if (body && body.sha) {
          const next = findCommit(body.sha);
          if (!next) return response(422, { message: 'commit must exist' });
          const tree = trees.get(next.tree);
          if (tree) {
            for (const entry of tree.tree) {
              if (entry.sha === null) {
                files.delete(entry.path);
                continue;
              }
              const content = blobs.get(entry.sha);
              if (content === undefined) return response(422, { message: 'unknown blob in tree' });
              files.set(entry.path, { content, encoding: 'base64' });
            }
          }
          headSha = body.sha;
          headTree = next.tree;
          return response(200, { ref: 'refs/heads/' + branch, object: { sha: headSha } });
        }
        return response(422, { message: 'sha required' });
      }
    }

    if (method === 'GET' && rest.startsWith('/git/commits/')) {
      const sha = rest.slice('/git/commits/'.length);
      const commit = findCommit(sha);
      if (!commit) return response(404, { message: 'Not Found' });
      return response(200, { ...commitSummary(commit), tree: { sha: commit.tree } });
    }

    if (method === 'POST' && rest === '/git/blobs') {
      const sha = hash('blob:' + body.content);
      blobs.set(sha, body.content);
      return response(201, { sha });
    }

    if (method === 'POST' && rest === '/git/trees') {
      const sha = hash('tree:' + JSON.stringify(body.tree));
      trees.set(sha, body);
      return response(201, { sha, tree: body.tree });
    }

    if (method === 'POST' && rest === '/git/commits') {
      const sha = hash('commit:' + body.message + body.tree + JSON.stringify(body.parents));
      const commit = {
        sha,
        message: body.message,
        tree: body.tree,
        parents: body.parents,
        date: now,
        paths: (trees.get(body.tree)?.tree ?? []).map((entry) => entry.path),
      };
      commits.unshift(commit);
      return response(201, commitSummary(commit));
    }

    if (method === 'GET' && rest === '/commits') {
      // Mirror the subset of GET /repos/{owner}/{repo}/commits the console uses:
      // sha (branch name or commit SHA), per_page and path filters.
      instance: {
        let list = commits;
        const shaParam = url.searchParams.get('sha');
        if (shaParam && shaParam !== branch) {
          const start = commits.findIndex((commit) => commit.sha === shaParam);
          if (start === -1) break instance;
          list = commits.slice(start);
        }
        const pathFilter = url.searchParams.get('path');
        if (pathFilter) list = list.filter((commit) => (commit.paths || []).includes(pathFilter));
        const rawPerPage = Number(url.searchParams.get('per_page') || '30');
        const perPage = Number.isFinite(rawPerPage) ? Math.max(1, Math.min(100, Math.floor(rawPerPage))) : 30;
        return response(200, list.slice(0, perPage).map(commitSummary));
      }
      return response(404, { message: 'No commit found for SHA: ' + (url.searchParams.get('sha') || '') });
    }

    return response(404, { message: 'Not Found' });
  }

  return {
    repo,
    branch,
    files,
    requests,
    commits,
    blobs,
    trees,
    handle,
    failNext(match, status = 500, message = 'Injected test failure') {
      nextFailure = { match, status, message };
    },
    holdNext(match) {
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      nextHold = { match, gate };
      return () => release();
    },
    getFile(path) {
      const payload = filePayload(path);
      if (!payload) return null;
      return { ...payload, text: unb64(payload.content) };
    },
    getHeadSha() {
      return headSha;
    },
    applyTree(treeSha) {
      const tree = trees.get(treeSha);
      if (!tree) throw new Error('unknown tree ' + treeSha);
      for (const entry of tree.tree) {
        if (entry.sha === null) {
          files.delete(entry.path);
          continue;
        }
        const content = blobs.get(entry.sha);
        if (content === undefined) throw new Error('unknown blob ' + entry.sha);
        files.set(entry.path, { content, encoding: 'base64' });
      }
    },
  };
}
