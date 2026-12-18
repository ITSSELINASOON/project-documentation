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
  // 204/304 responses are not allowed to carry a body in the Fetch Response constructor.
  const body = payload === null ? (status === 204 || status === 304 ? null : '') : JSON.stringify(payload);
  return {
    status,
    headers: jsonHeaders,
    body,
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
  // Reachable history on the branch, newest first. Commit objects are stored
  // separately so a commit created by POST /git/commits only becomes part of
  // the branch history when the ref update succeeds (an orphaned commit from a
  // rejected fast-forward is fetchable by SHA but not listed on the branch).
  const commits = [];
  const commitObjects = new Map();
  // Point-in-time file maps for historical refs (GET /contents?ref=<sha>).
  const snapshots = new Map();
  const cloneFileMap = (source) => {
    const copy = new Map();
    for (const [path, file] of source) copy.set(path, { ...file });
    return copy;
  };
  const now = new Date('2026-12-15T00:00:00Z').toISOString();
  const toMap = (value, fallback) => {
    if (value instanceof Map) return new Map(value);
    if (value && typeof value === 'object') return new Map(Object.entries(value));
    return fallback;
  };
  const state = {
    user: options.user ? { ...options.user } : { login: 'e2e-user', name: 'E2E User' },
    workflows: Array.isArray(options.workflows) ? options.workflows.slice() : [],
    workflowRuns: Array.isArray(options.workflowRuns) ? options.workflowRuns.slice() : [],
    workflowJobs: toMap(options.workflowJobs, new Map()),
    workflowDispatches: Array.isArray(options.workflowDispatches) ? options.workflowDispatches.slice() : [],
    deployments: Array.isArray(options.deployments) ? options.deployments.slice() : [],
    deploymentStatuses: toMap(options.deploymentStatuses, new Map()),
    pages: options.pages === undefined ? null : options.pages,
    pagesBuild: options.pagesBuild === undefined ? null : options.pagesBuild,
    pullRequests: Array.isArray(options.pullRequests) ? options.pullRequests.slice() : [],
    refs: new Map(),
  };
  if (!state.user.login) state.user.login = 'e2e-user';
  const initialBranches =
    options.branches instanceof Map
      ? options.branches
      : options.branches && typeof options.branches === 'object'
        ? Object.entries(options.branches)
        : [];
  for (const entry of initialBranches) {
    const [rawName, value] = Array.isArray(entry) ? entry : [entry[0], entry[1]];
    if (typeof rawName !== 'string' || !rawName) continue;
    const name = rawName.replace(/^refs\/heads\//, '');
    const sha = typeof value === 'string' ? value : value && typeof value.sha === 'string' ? value.sha : '';
    if (name && sha) state.refs.set(name, sha);
  }
  let nextFailure = null;
  let nextHold = null;
  let nextNetworkError = null;

  function matches(match, method, url) {
    if (typeof match === 'function') return Boolean(match(method, url));
    return typeof match === 'string' ? url.includes(match) : false;
  }

  let headSha = hash('head-initial');
  let headTree = hash('tree-initial');
  const initialCommit = {
    sha: headSha,
    message: 'Initial test state',
    tree: headTree,
    parents: [],
    date: now,
    paths: [...files.keys()],
  };
  commits.push(initialCommit);
  commitObjects.set(initialCommit.sha, initialCommit);
  snapshots.set(initialCommit.sha, cloneFileMap(files));

  function fileSha(path, source = files) {
    const file = source.get(path);
    return file ? hash(path + '\u0000' + file.content) : null;
  }

  function filePayload(path, source = files) {
    const file = source.get(path);
    if (!file) return null;
    const content = file.encoding === 'base64' ? file.content : b64(file.content);
    return {
      type: 'file',
      encoding: 'base64',
      content,
      sha: fileSha(path, source),
      name: path.split('/').pop(),
      path,
      size: Buffer.from(content, 'base64').length,
      download_url: 'https://raw.githubusercontent.com/' + repo + '/' + branch + '/' + path,
    };
  }

  function dirPayload(path, source = files) {
    const prefix = path ? path + '/' : '';
    const entries = new Map();
    for (const filePath of source.keys()) {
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
          sha: isDir ? hash('dir:' + childPath) : fileSha(childPath, source),
          size: isDir ? undefined : Buffer.byteLength(source.get(childPath).content),
          download_url: isDir ? null : 'https://raw.githubusercontent.com/' + repo + '/' + branch + '/' + childPath,
        });
      }
    }
    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function snapshotForRef(ref) {
    if (!ref || ref === branch || ref === 'refs/heads/' + branch) return files;
    const sha = refShaFor(ref) || ref;
    const commit = findCommit(sha);
    if (!commit) return null;
    if (commit.sha === headSha) return files;
    return snapshots.get(commit.sha) || null;
  }

  function findCommit(sha) {
    return commitObjects.get(sha) || null;
  }

  function commitSummary(commit) {
    return {
      sha: commit.sha,
      html_url: 'https://github.com/' + repo + '/commit/' + commit.sha,
      commit: { message: commit.message, author: { name: 'Test', date: commit.date } },
      tree: { sha: commit.tree },
    };
  }

  function mapGet(store, id) {
    if (store instanceof Map) {
      if (store.has(id)) return store.get(id);
      if (store.has(String(id))) return store.get(String(id));
      const numeric = Number(id);
      if (Number.isFinite(numeric) && store.has(numeric)) return store.get(numeric);
      return undefined;
    }
    if (store && typeof store === 'object') {
      if (Object.prototype.hasOwnProperty.call(store, id)) return store[id];
      if (Object.prototype.hasOwnProperty.call(store, String(id))) return store[String(id)];
    }
    return undefined;
  }

  function refExists(name) {
    if (!name) return false;
    const store = state.refs;
    if (store instanceof Map) return store.has(name) || store.has('refs/heads/' + name);
    return Boolean(
      store &&
        typeof store === 'object' &&
        (Object.prototype.hasOwnProperty.call(store, name) ||
          Object.prototype.hasOwnProperty.call(store, 'refs/heads/' + name))
    );
  }

  function storedRefSha(name) {
    if (!name || typeof name !== 'string') return null;
    if (name === branch) return headSha;
    const ref = mapGet(state.refs, name) ?? mapGet(state.refs, 'refs/heads/' + name);
    if (typeof ref === 'string' && ref) return ref;
    if (ref && typeof ref.sha === 'string' && ref.sha) return ref.sha;
    return null;
  }

  function refShaFor(name) {
    const stored = storedRefSha(name);
    if (stored) return stored;
    const commit = findCommit(name);
    return commit ? commit.sha : null;
  }

  function setStoredRef(name, sha) {
    if (state.refs instanceof Map) state.refs.set(name, sha);
    else if (state.refs && typeof state.refs === 'object') state.refs[name] = sha;
    else state.refs = new Map([[name, sha]]);
  }

  function paginate(list, url, defaultPerPage = 30) {
    const rawPerPage = Number(url.searchParams.get('per_page') || String(defaultPerPage));
    const perPage = Number.isFinite(rawPerPage)
      ? Math.max(1, Math.min(100, Math.floor(rawPerPage)))
      : defaultPerPage;
    const rawPage = Number(url.searchParams.get('page') || '1');
    const page = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage)) : 1;
    const start = (page - 1) * perPage;
    return list.slice(start, start + perPage);
  }

  function findWorkflow(id) {
    const text = String(id);
    return (
      state.workflows.find(
        (workflow) =>
          String(workflow.id) === text ||
          workflow.path === text ||
          (typeof workflow.path === 'string' && workflow.path.split('/').pop() === text)
      ) || null
    );
  }

  function findWorkflowRun(id) {
    const text = String(id);
    return state.workflowRuns.find((run) => String(run.id) === text) || null;
  }

  function workflowRunsResponse(url, predicate = () => true) {
    let list = state.workflowRuns.filter(predicate);
    const branchFilter = url.searchParams.get('branch');
    if (branchFilter) list = list.filter((run) => run.head_branch === branchFilter);
    const eventFilter = url.searchParams.get('event');
    if (eventFilter) list = list.filter((run) => run.event === eventFilter);
    return { total_count: list.length, workflow_runs: paginate(list, url) };
  }

  function commitFileChanges(commit) {
    if (Array.isArray(commit.changes) && commit.changes.length) return commit.changes;
    const fallbackStatus = Array.isArray(commit.parents) && commit.parents.length ? 'modified' : 'added';
    return (commit.paths || []).map((path) => ({ path, status: fallbackStatus }));
  }

  function commitDetailsPayload(commit) {
    const login = state.user && state.user.login ? state.user.login : 'e2e-user';
    const files = commitFileChanges(commit).map((change) => {
      const status = change.status || 'modified';
      const additions = status === 'removed' ? 0 : 1;
      const deletions = status === 'added' ? 0 : 1;
      return {
        filename: change.path,
        status,
        additions,
        deletions,
        changes: additions + deletions,
      };
    });
    return {
      sha: commit.sha,
      html_url: 'https://github.com/' + repo + '/commit/' + commit.sha,
      commit: {
        message: commit.message,
        author: { name: 'Test', email: 'test@example.com', date: commit.date },
        committer: { name: 'Test', email: 'test@example.com', date: commit.date },
        tree: { sha: commit.tree },
      },
      author: { login },
      parents: (commit.parents || []).map((sha) => ({
        sha,
        html_url: 'https://github.com/' + repo + '/commit/' + sha,
      })),
      files,
    };
  }

  async function handle(method, urlText, bodyText) {
    const url = new URL(urlText);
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
    if (nextNetworkError && matches(nextNetworkError.match, method, urlText)) {
      const failure = nextNetworkError;
      nextNetworkError = null;
      if (!failure.after) throw new Error(failure.message);
      const result = await route(method, url, record);
      if (result.status >= 200 && result.status < 300) throw new Error(failure.message);
      return result;
    }
    return route(method, url, record);
  }

  async function route(method, url, record) {
    const pathname = url.pathname;
    if (method === 'GET' && pathname === '/user') {
      const current = state.user || {};
      const payload = { login: current.login || 'e2e-user' };
      if (typeof current.name === 'string') payload.name = current.name;
      return response(200, payload);
    }
    const prefix = '/repos/' + repo;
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
        const refParam = url.searchParams.get('ref') || '';
        const source = snapshotForRef(refParam);
        if (!source) return response(404, { message: 'No commit found for ref: ' + refParam });
        const file = filePayload(repoPath, source);
        if (file) return response(200, file);
        const listing = dirPayload(repoPath, source);
        if (listing.length) return response(200, listing);
        return response(404, { message: 'Not Found', status: '404' });
      }
      if (method === 'PUT') {
        const existing = fileSha(repoPath);
        if (body && body.sha && existing !== body.sha) {
          return response(409, { message: 'sha does not match' });
        }
        files.set(repoPath, { content: body.content, encoding: 'base64' });
        const previousHead = headSha;
        headSha = hash(headSha + repoPath + body.content);
        const putCommit = {
          sha: headSha,
          message: body.message,
          tree: headTree,
          parents: [previousHead],
          date: now,
          paths: [repoPath],
          changes: [{ path: repoPath, status: existing === null ? 'added' : 'modified' }],
        };
        commitObjects.set(putCommit.sha, putCommit);
        commits.unshift(putCommit);
        snapshots.set(putCommit.sha, cloneFileMap(files));
        return response(200, { content: filePayload(repoPath), commit: commitSummary(putCommit) });
      }
      if (method === 'DELETE') {
        const existing = fileSha(repoPath);
        if (!existing || (body.sha && body.sha !== existing)) return response(409, { message: 'sha does not match' });
        files.delete(repoPath);
        const previousHead = headSha;
        headSha = hash(headSha + 'delete' + repoPath);
        const deleteCommit = {
          sha: headSha,
          message: body.message,
          tree: headTree,
          parents: [previousHead],
          date: now,
          paths: [repoPath],
          changes: [{ path: repoPath, status: 'removed' }],
        };
        commitObjects.set(deleteCommit.sha, deleteCommit);
        commits.unshift(deleteCommit);
        snapshots.set(deleteCommit.sha, cloneFileMap(files));
        return response(200, { commit: commitSummary(deleteCommit) });
      }
      return response(405, { message: 'Method not allowed' });
    }

    if (rest.startsWith('/git/ref/heads/') || rest.startsWith('/git/refs/heads/')) {
      const refPrefix = rest.startsWith('/git/ref/heads/') ? '/git/ref/heads/' : '/git/refs/heads/';
      const refName = decodePath(rest.slice(refPrefix.length));
      if (method === 'GET') {
        const sha = storedRefSha(refName);
        if (!sha) return response(404, { message: 'Not Found' });
        return response(200, { ref: 'refs/heads/' + refName, object: { type: 'commit', sha } });
      }
      if (method === 'PATCH') {
        if (refName !== branch) return response(404, { message: 'Not Found' });
        if (body && body.force) return response(422, { message: 'force is not allowed' });
        if (body && body.sha) {
          const next = findCommit(body.sha);
          if (!next) return response(422, { message: 'commit must exist' });
          // Like GitHub, a non-forced ref update must be a fast-forward: the
          // new commit's first parent has to be the current branch head.
          if (!Array.isArray(next.parents) || next.parents[0] !== headSha) {
            return response(422, { message: 'Update is not a fast forward' });
          }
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
          if (!commits.includes(next)) commits.unshift(next);
          return response(200, { ref: 'refs/heads/' + branch, object: { sha: headSha } });
        }
        return response(422, { message: 'sha required' });
      }
    }

    if (method === 'POST' && rest === '/git/refs') {
      const ref = body && typeof body.ref === 'string' ? body.ref : '';
      if (!ref.startsWith('refs/heads/') || ref.length <= 'refs/heads/'.length) {
        return response(422, { message: 'Reference name is invalid' });
      }
      const name = ref.slice('refs/heads/'.length);
      if (name === branch || refExists(name)) {
        return response(422, { message: 'Reference already exists' });
      }
      if (!body || typeof body.sha !== 'string' || !findCommit(body.sha)) {
        return response(422, { message: 'Object does not exist' });
      }
      setStoredRef(name, body.sha);
      return response(201, { ref: 'refs/heads/' + name, object: { type: 'commit', sha: body.sha } });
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

    if (method === 'GET' && rest.startsWith('/git/blobs/')) {
      const sha = decodeURIComponent(rest.slice('/git/blobs/'.length));
      let content = blobs.get(sha);
      if (content === undefined) {
        for (const [path, file] of files) {
          if (fileSha(path) === sha) {
            content = file.encoding === 'base64' ? file.content : b64(file.content);
            break;
          }
        }
      }
      if (content === undefined) return response(404, { message: 'Not Found' });
      return response(200, {
        sha,
        size: Buffer.from(content, 'base64').length,
        encoding: 'base64',
        content,
      });
    }

    if (method === 'POST' && rest === '/git/trees') {
      const sha = hash('tree:' + JSON.stringify(body.tree));
      trees.set(sha, body);
      return response(201, { sha, tree: body.tree });
    }

    if (method === 'POST' && rest === '/git/commits') {
      const sha = hash('commit:' + body.message + body.tree + JSON.stringify(body.parents));
      const entries = trees.get(body.tree)?.tree ?? [];
      const commit = {
        sha,
        message: body.message,
        tree: body.tree,
        parents: body.parents,
        date: now,
        paths: entries.map((entry) => entry.path),
        changes: entries.map((entry) => ({
          path: entry.path,
          status: entry.sha === null ? 'removed' : files.has(entry.path) ? 'modified' : 'added',
        })),
      };
      // Store the object; it only enters branch history once PATCH moves the
      // ref to it (and is discarded from history if that update is rejected).
      commitObjects.set(commit.sha, commit);
      const parentSnapshot =
        Array.isArray(body.parents) && body.parents[0]
          ? snapshots.get(body.parents[0]) || (commitObjects.get(body.parents[0]) ? cloneFileMap(files) : null)
          : new Map();
      if (parentSnapshot) {
        const snapshot = cloneFileMap(parentSnapshot);
        for (const entry of entries) {
          if (entry.sha === null) snapshot.delete(entry.path);
          else {
            const content = blobs.get(entry.sha);
            if (content !== undefined) snapshot.set(entry.path, { content, encoding: 'base64' });
          }
        }
        snapshots.set(commit.sha, snapshot);
      }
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
        return response(200, paginate(list, url, 30).map(commitSummary));
      }
      return response(404, { message: 'No commit found for SHA: ' + (url.searchParams.get('sha') || '') });
    }

    if (method === 'GET' && rest.startsWith('/commits/')) {
      const ref = decodeURIComponent(rest.slice('/commits/'.length));
      const commit = ref ? findCommit(refShaFor(ref) || ref) : null;
      if (!commit) return response(404, { message: 'No commit found for SHA: ' + ref });
      return response(200, commitDetailsPayload(commit));
    }

    if (method === 'GET' && rest === '/actions/workflows') {
      return response(200, { total_count: state.workflows.length, workflows: state.workflows });
    }

    const workflowRunsMatch = rest.match(/^\/actions\/workflows\/([^/]+)\/runs$/);
    if (method === 'GET' && workflowRunsMatch) {
      const workflow = findWorkflow(decodeURIComponent(workflowRunsMatch[1]));
      if (!workflow) return response(404, { message: 'Not Found' });
      return response(
        200,
        workflowRunsResponse(url, (run) => String(run.workflow_id) === String(workflow.id))
      );
    }

    const workflowDispatchMatch = rest.match(/^\/actions\/workflows\/([^/]+)\/dispatches$/);
    if (method === 'POST' && workflowDispatchMatch) {
      const workflow = findWorkflow(decodeURIComponent(workflowDispatchMatch[1]));
      if (!workflow) return response(404, { message: 'Not Found' });
      if (!body || typeof body.ref !== 'string' || !body.ref.trim()) {
        return response(422, { message: 'ref is required' });
      }
      state.workflowDispatches.push({
        workflowId: workflow.id,
        ref: body.ref,
        inputs: body.inputs && typeof body.inputs === 'object' ? body.inputs : {},
      });
      return response(204, null);
    }

    if (method === 'GET' && rest === '/actions/runs') {
      return response(200, workflowRunsResponse(url));
    }

    const runMatch = rest.match(/^\/actions\/runs\/([^/]+)$/);
    if (method === 'GET' && runMatch) {
      const run = findWorkflowRun(decodeURIComponent(runMatch[1]));
      if (!run) return response(404, { message: 'Not Found' });
      return response(200, run);
    }

    const runJobsMatch = rest.match(/^\/actions\/runs\/([^/]+)\/jobs$/);
    if (method === 'GET' && runJobsMatch) {
      const runId = decodeURIComponent(runJobsMatch[1]);
      if (!findWorkflowRun(runId)) return response(404, { message: 'Not Found' });
      const jobs = mapGet(state.workflowJobs, runId);
      const list = Array.isArray(jobs) ? jobs : [];
      return response(200, { total_count: list.length, jobs: list });
    }

    const rerunMatch = rest.match(/^\/actions\/runs\/([^/]+)\/rerun$/);
    if (method === 'POST' && rerunMatch) {
      if (!findWorkflowRun(decodeURIComponent(rerunMatch[1]))) {
        return response(404, { message: 'Not Found' });
      }
      return response(201, null);
    }

    const cancelMatch = rest.match(/^\/actions\/runs\/([^/]+)\/cancel$/);
    if (method === 'POST' && cancelMatch) {
      if (!findWorkflowRun(decodeURIComponent(cancelMatch[1]))) {
        return response(404, { message: 'Not Found' });
      }
      return response(202, null);
    }

    if (method === 'GET' && rest === '/deployments') {
      let list = state.deployments.slice();
      const environment = url.searchParams.get('environment');
      if (environment) list = list.filter((deployment) => deployment.environment === environment);
      return response(200, paginate(list, url, 30));
    }

    const deploymentStatusesMatch = rest.match(/^\/deployments\/([^/]+)\/statuses$/);
    if (method === 'GET' && deploymentStatusesMatch) {
      const id = decodeURIComponent(deploymentStatusesMatch[1]);
      const stored = mapGet(state.deploymentStatuses, id);
      if (stored !== undefined) {
        const list = Array.isArray(stored) ? stored : [];
        return response(200, paginate(list, url, 30));
      }
      const deployment = state.deployments.find((item) => String(item.id) === id);
      if (!deployment) return response(404, { message: 'Not Found' });
      const statuses = Array.isArray(deployment.statuses) ? deployment.statuses : [];
      return response(200, paginate(statuses, url, 30));
    }

    if (method === 'GET' && rest === '/pages/builds/latest') {
      if (!state.pagesBuild) return response(404, { message: 'Not Found' });
      return response(200, state.pagesBuild);
    }

    if (method === 'GET' && rest === '/pages') {
      if (!state.pages) return response(404, { message: 'Not Found' });
      return response(200, state.pages);
    }

    if (method === 'GET' && rest === '/pulls') {
      const stateFilter = url.searchParams.get('state') || 'open';
      let list = state.pullRequests.slice();
      if (stateFilter !== 'all') list = list.filter((pull) => pull.state === stateFilter);
      return response(200, paginate(list, url, 30));
    }

    if (method === 'POST' && rest === '/pulls') {
      if (
        !body ||
        typeof body.title !== 'string' ||
        !body.title.trim() ||
        typeof body.head !== 'string' ||
        !body.head.trim()
      ) {
        return response(422, { message: 'Validation Failed' });
      }
      const number =
        state.pullRequests.reduce(
          (max, pull) => (typeof pull.number === 'number' && pull.number > max ? pull.number : max),
          0
        ) + 1;
      const headRef = body.head;
      const head = refShaFor(headRef) || headSha;
      const pull = {
        number,
        title: body.title,
        state: 'open',
        draft: Boolean(body.draft),
        head: { ref: headRef, sha: head },
        base: { ref: typeof body.base === 'string' && body.base ? body.base : branch },
        html_url: 'https://github.com/' + repo + '/pull/' + number,
        created_at: now,
        updated_at: now,
        body: typeof body.body === 'string' ? body.body : '',
      };
      state.pullRequests.unshift(pull);
      return response(201, pull);
    }

    return response(404, { message: 'Not Found' });
  }

  const fake = {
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
    networkErrorNext(match, message = 'Simulated network failure') {
      nextNetworkError = { match, message, after: false };
    },
    loseNextResponse(match, message = 'Simulated lost response') {
      nextNetworkError = { match, message, after: true };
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
  for (const key of Object.keys(state)) {
    Object.defineProperty(fake, key, {
      enumerable: true,
      configurable: true,
      get() {
        return state[key];
      },
      set(value) {
        state[key] = value;
      },
    });
  }
  return fake;
}
