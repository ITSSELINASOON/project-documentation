/*
 * End-to-end test for the documentation console.
 *
 * Starts the Astro dev server, opens /admin in headless Edge, answers every
 * api.github.com request from an in-memory repository, then exercises the
 * console as a user would: connect, open a page, format text, upload an image,
 * insert a table, inspect the preview, review and commit, create a page and
 * edit its frontmatter.
 *
 *   node scripts/e2e-admin.mjs
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser, sleep } from './e2e/cdp.mjs';
import { createFakeGitHub, loadRepository } from './e2e/fake-github.mjs';
import { BASE as BASE_PATH, BRANCH, REPO } from '../site.config.mjs';

const root = process.cwd();
const port = 4300 + Math.floor(Math.random() * 300);
const existingOrigin = 'http://127.0.0.1:4321';
let origin = process.env.E2E_ORIGIN ? process.env.E2E_ORIGIN.replace(/\/$/, '') : 'http://127.0.0.1:' + port;
let adminUrl = origin + BASE_PATH + '/admin/';
const shots = process.env.E2E_SHOTS || join(root, '..', '_ref', 'e2e');
mkdirSync(shots, { recursive: true });
const uploadPath = join(shots, 'upload.png');
writeFileSync(
  uploadPath,
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
);

function log(message) {
  process.stdout.write(message + '\n');
}

function waitForServer(url, timeout = 60000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      if (Date.now() - started > timeout) {
        reject(new Error('Astro dev server did not start'));
        return;
      }
      try {
        const res = await fetch(url);
        if (res.ok) {
          resolve();
          return;
        }
      } catch {}
      setTimeout(tick, 300);
    };
    void tick();
  });
}

async function reachable(url) {
  try {
    const res = await fetch(url);
    return res.ok;
  } catch {
    return false;
  }
}

async function startServer() {
  const astro = join(root, 'node_modules', 'astro', 'bin', 'astro.mjs');
  const child = spawn(process.execPath, [astro, 'dev', '--port', String(port), '--host', '127.0.0.1'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    output += String(chunk);
  });
  try {
    await waitForServer(adminUrl);
  } catch (err) {
    child.kill();
    throw new Error(String(err) + '\nAstro output:\n' + output.slice(-4000));
  }
  return child;
}

const fake = createFakeGitHub({ repo: REPO, branch: BRANCH, files: loadRepository(root) });
const analyticsProbe = {
  proxyRequests: [],
  unexpectedRequests: [],
};
let server = null;
let browser = null;
const failures = [];

async function step(name, fn) {
  log('• ' + name);
  try {
    await fn();
  } catch (err) {
    failures.push({ name, error: err });
    log('  FAILED: ' + (err instanceof Error ? err.message : String(err)));
    throw err;
  }
}

function headerEntries(headers) {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

function requestHeader(headers, name) {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === wanted) return String(value);
  }
  return '';
}

async function installFakeGitHub(page, pageOrigin) {
  const proxyPrefix = pageOrigin + '/analytics/';
  const probePrefixes = ['https://evil.example/', 'https://untrusted.example/', 'http://untrusted.example/'];
  await page.send('Fetch.enable', {
    patterns: [
      { urlPattern: 'https://api.github.com/*' },
      { urlPattern: proxyPrefix + '*' },
      ...probePrefixes.map((prefix) => ({ urlPattern: prefix + '*' })),
    ],
  });
  page.onFetch(async (params, { send }) => {
    const requestUrl = params.request.url;
    const method = params.request.method;
    const requestHeaders = params.request.headers || {};

    if (requestUrl.startsWith(proxyPrefix)) {
      analyticsProbe.proxyRequests.push({ method, url: requestUrl, headers: requestHeaders });
      const corsHeaders = [
        { name: 'access-control-allow-origin', value: pageOrigin },
        { name: 'access-control-allow-methods', value: 'GET,OPTIONS' },
        {
          name: 'access-control-allow-headers',
          value: requestHeader(requestHeaders, 'access-control-request-headers') || 'authorization, accept',
        },
      ];
      if (method === 'OPTIONS') {
        await send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 204,
          responseHeaders: corsHeaders,
          body: '',
        });
        return;
      }
      let payload = { ok: true };
      if (requestUrl.includes('/api/websites/site-1/stats')) {
        payload = { pageviews: 1234, visitors: 321, visits: 400, bounces: 80, totaltime: 3600 };
      } else if (requestUrl.includes('/metrics?')) {
        const type = new URL(requestUrl).searchParams.get('type');
        if (type === 'path') payload = [{ x: '/voxelworld/', y: 900 }, { x: '/voxelworld/guides/rendering/', y: 334 }];
        else if (type === 'referrer') payload = [{ x: 'github.com', y: 42 }];
        else if (type === 'device') payload = [{ x: 'desktop', y: 300 }];
        else if (type === 'country') payload = [{ x: 'US', y: 200 }];
        else payload = [];
      } else if (requestUrl.includes('/csp-self-probe')) {
        payload = { ok: true, probe: 'self' };
      }
      await send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 200,
        responseHeaders: [
          { name: 'content-type', value: 'application/json; charset=utf-8' },
          { name: 'cache-control', value: 'no-store' },
          ...corsHeaders,
        ],
        body: Buffer.from(JSON.stringify(payload)).toString('base64'),
      });
      return;
    }

    if (probePrefixes.some((prefix) => requestUrl.startsWith(prefix))) {
      // If CSP or provider validation regresses, record the request and answer
      // it locally so the test fails deterministically without real network I/O.
      analyticsProbe.unexpectedRequests.push({ method, url: requestUrl, headers: requestHeaders });
      if (method === 'OPTIONS') {
        await send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 204,
          responseHeaders: [
            { name: 'access-control-allow-origin', value: '*' },
            { name: 'access-control-allow-methods', value: 'GET,OPTIONS' },
            {
              name: 'access-control-allow-headers',
              value: requestHeader(requestHeaders, 'access-control-request-headers') || 'authorization, accept',
            },
          ],
          body: '',
        });
        return;
      }
      await send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 200,
        responseHeaders: [
          { name: 'content-type', value: 'application/json; charset=utf-8' },
          { name: 'access-control-allow-origin', value: '*' },
        ],
        body: Buffer.from(JSON.stringify({ ok: true })).toString('base64'),
      });
      return;
    }

    if (method === 'OPTIONS') {
      // The console sends Authorization, Content-Type and X-GitHub-Api-Version.
      // Echo the browser's requested headers so normal CORS preflight succeeds.
      const requestedHeaders = requestHeader(requestHeaders, 'access-control-request-headers');
      await send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 204,
        responseHeaders: [
          { name: 'access-control-allow-origin', value: '*' },
          { name: 'access-control-allow-methods', value: 'GET,PUT,POST,PATCH,DELETE,OPTIONS' },
          {
            name: 'access-control-allow-headers',
            value: requestedHeaders || 'authorization, content-type, x-github-api-version',
          },
          { name: 'access-control-max-age', value: '600' },
        ],
        body: '',
      });
      return;
    }
    try {
      const response = await fake.handle(method, requestUrl, params.request.postData || '');
      const headers = headerEntries(response.headers);
      headers.push({ name: 'access-control-allow-origin', value: '*' });
      await send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: response.status,
        responseHeaders: headers,
        body: Buffer.from(response.body || '').toString('base64'),
      });
    } catch (err) {
      await send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 500,
        responseHeaders: [
          { name: 'content-type', value: 'application/json' },
          { name: 'access-control-allow-origin', value: '*' },
        ],
        body: Buffer.from(JSON.stringify({ message: String(err) })).toString('base64'),
      });
    }
  });
}

async function main() {
  // Astro refuses to run two dev servers in one checkout, so reuse a running one
  // when present (the normal local workflow) and start a fresh one otherwise.
  // E2E_ORIGIN points the suite at an already-built preview instead.
  if (process.env.E2E_ORIGIN) {
    log('Using the server at ' + origin);
  } else if (await reachable(existingOrigin + BASE_PATH + '/admin/')) {
    origin = existingOrigin;
    adminUrl = origin + BASE_PATH + '/admin/';
    log('Using the already-running dev server at ' + origin);
  } else {
    server = await startServer();
    log('Started the dev server at ' + origin);
  }
  browser = await launchBrowser({ width: 1600, height: 1100 });
  assert.ok(
    !browser.args.includes('--disable-web-security') &&
      !browser.args.includes('--allow-running-insecure-content'),
    'E2E must run with normal browser security checks enabled'
  );
  await browser.enable();
  await installFakeGitHub(browser, origin);

  const key = async (keyName, code, vk, modifiers = 0) => {
    await browser.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: keyName,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers,
    });
    await browser.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: keyName,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers,
    });
  };

  await step('connect with a token', async () => {
    await browser.goto(adminUrl);
    await browser.waitFor("document.querySelector('[data-testid=connect-token]')", 'connect form');
    await browser.fill('[data-testid=connect-token]', 'github_pat_e2e_test_token');
    await browser.click('[data-testid=connect-submit]');
    await browser.waitFor("document.querySelectorAll('[data-testid=project-item]').length > 0", 'project list');
    assert.equal(await browser.evaluate("document.querySelectorAll('[data-testid=project-item]').length"), 1);
    await browser.screenshot(join(shots, '01-projects.png'));
  });

  await step('dashboard shows snapshot totals, provenance, loading, error and retry', async () => {
    await browser.waitFor("document.querySelector('[data-testid=dashboard]')", 'dashboard');
    await sleep(200);
    const provenance = await browser.evaluate(
      "document.querySelector('[data-testid=dashboard-provenance]')?.innerText || ''"
    );
    assert.match(provenance, /ITSSELINASOON\/project-documentation/);
    assert.match(provenance, /branch main/);
    assert.match(provenance, /1 recent commit loaded/);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dashboard-stat-projects]')?.innerText"), '1');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dashboard-stat-pages]')?.innerText"), '21');
    const words = Number(
      (await browser.evaluate("document.querySelector('[data-testid=dashboard-stat-words]')?.innerText || '0'")).replace(/,/g, '')
    );
    assert.ok(words > 1000, 'dashboard counts words from the page snapshot');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dashboard-stat-images]')?.innerText"), '0');
    assert.match(
      await browser.evaluate("document.querySelector('[data-testid=dashboard-health-summary]')?.innerText || ''"),
      /No issues across 21 pages/
    );
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=dashboard-health-ok]')"));
    const activity = await browser.evaluate("document.querySelector('[data-testid=dashboard-activity]')?.innerText || ''");
    assert.match(activity, /Initial test state/);
    assert.match(activity, /Test/);
    assert.match(activity, /View commit/);
    const publishing = await browser.evaluate("document.querySelector('[data-testid=dashboard-publishing]')?.innerText || ''");
    assert.match(publishing, /static Astro \+ Starlight/);
    assert.match(publishing, /does not read workflow or deployment status/);
    assert.ok(
      await browser.evaluate(
        "[...document.querySelectorAll('[data-testid=dashboard-publishing] a')].some((a) => a.href === 'https://github.com/ITSSELINASOON/project-documentation/actions/workflows/deploy.yml')"
      )
    );
    assert.ok(
      await browser.evaluate(
        "[...document.querySelectorAll('[data-testid=dashboard-publishing] a')].some((a) => a.href === 'https://itsselinasoon.github.io/project-documentation/')"
      )
    );
    await browser.screenshot(join(shots, '01b-dashboard.png'));

    const release = fake.holdNext((method, url) => method === 'GET' && url.includes('/commits?'));
    await browser.click('[data-testid=dashboard-refresh]');
    await browser.waitFor("document.querySelector('[data-testid=dashboard-loading]')", 'dashboard loading state');
    await browser.waitFor(
      "document.querySelectorAll('[data-testid=dashboard-loading] .ad-skeleton-block').length >= 10",
      'dashboard skeleton blocks rendered'
    );
    assert.equal(
      await browser.evaluate("!!document.querySelector('.ad-conflict-spinner')"),
      false,
      'loading states must use skeletons, not a spinner'
    );
    release();
    await browser.waitFor("document.querySelector('[data-testid=dashboard]')", 'dashboard after refresh');

    fake.failNext((method, url) => method === 'GET' && url.includes('/commits?'), 500, 'Simulated outage');
    await browser.click('[data-testid=dashboard-refresh]');
    await browser.waitFor("document.querySelector('[data-testid=dashboard-error]')", 'dashboard error state');
    const errorText = await browser.evaluate("document.querySelector('[data-testid=dashboard-error]').innerText");
    assert.match(errorText, /server error/);
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=dashboard-retry]')"));
    await browser.click('[data-testid=dashboard-retry]');
    await browser.waitFor("document.querySelector('[data-testid=dashboard]')", 'dashboard after retry');
  });

  await step('open the Voxel World project and a page', async () => {
    await browser.evaluate("document.querySelector('[data-testid=project-item][data-slug=voxelworld]').click()");
    await browser.waitFor("document.querySelectorAll('[data-testid=page-item]').length > 0", 'page list');
    await browser.evaluate(
      "document.querySelector('[data-testid=page-item][data-path=\"src/content/docs/voxelworld/blocks.mdx\"]').click()"
    );
    await browser.waitFor("document.querySelector('[data-testid=page-title]')", 'editor');
    await sleep(1000);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=page-title]').value"), 'Blocks and the catalog');
    assert.ok((await browser.evaluate("document.querySelector('.ProseMirror')?.innerText.length || 0")) > 1000);
    await browser.screenshot(join(shots, '02-editor.png'));
  });

  await step('format text with the toolbar', async () => {
    await browser.evaluate("document.querySelector('.ProseMirror').focus()");
    await key('a', 'KeyA', 65, 2);
    await sleep(250);
    await key('b', 'KeyB', 66, 2);
    await sleep(400);
    await key('ArrowRight', 'ArrowRight', 39);
    await sleep(200);
    assert.ok((await browser.evaluate("document.querySelectorAll('.ProseMirror strong').length")) > 0);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dirty-indicator]').innerText"), 'Unsaved changes');
  });

  await step('upload an image and insert a table', async () => {
    await browser.click('[data-testid=toolbar-image]');
    await browser.waitFor("document.querySelector('[data-testid=image-file]')", 'image dialog');
    await browser.setFileInput('[data-testid=image-file]', uploadPath);
    await sleep(500);
    await browser.fill('[data-testid=image-alt]', 'A single uploaded pixel');
    await browser.fill('[data-testid=image-caption]', 'End-to-end image caption');
    // Switch from natural width to a 60% width.
    await browser.evaluate(
      "(() => { const box = document.querySelector('[data-testid=image-width-natural]'); box.checked = false; box.dispatchEvent(new Event('change', { bubbles: true })); const slider = document.querySelector('[data-testid=image-width-range]'); slider.value = '60'; slider.dispatchEvent(new Event('input', { bubbles: true })); })()"
    );
    await browser.click('[data-testid=dialog-apply]');
    await sleep(1200);
    assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=image-file]')"), false);
    assert.equal(await browser.evaluate("document.querySelectorAll('.ad-image').length"), 1);
    assert.equal(await browser.evaluate("document.querySelector('.ad-image img')?.style.width"), '60%');

    await key('ArrowRight', 'ArrowRight', 39);
    await sleep(250);
    await browser.click('[data-testid=toolbar-table]');
    await browser.waitFor("document.querySelector('[data-testid=dialog-apply]')", 'table dialog');
    await browser.click('[data-testid=dialog-apply]');
    await sleep(700);
    assert.ok((await browser.evaluate("document.querySelectorAll('.ProseMirror table').length")) >= 2);
  });

  await step('render the preview', async () => {
    await browser.click('[data-testid=mode-preview]');
    await sleep(800);
    const srcdoc = await browser.evaluate("document.querySelector('[data-testid=preview-frame]')?.srcdoc || ''");
    assert.ok(srcdoc.length > 5000);
    assert.ok(srcdoc.includes('<strong>'));
    assert.ok(srcdoc.includes('<table>'));
    assert.ok(srcdoc.includes('A single uploaded pixel'));
    assert.ok(srcdoc.includes('End-to-end image caption'));
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=preview-frame]').hasAttribute('loading')"),
      false,
      'preview iframe loads eagerly after switching from visual mode'
    );
    await browser.screenshot(join(shots, '03-preview.png'));
    await browser.click('[data-testid=mode-edit]');
    await sleep(300);
  });

  await step('review and commit one change', async () => {
    const commitsBefore = fake.commits.length;
    await browser.click('[data-testid=save-button]');
    await browser.waitFor("document.querySelector('[data-testid=review-modal]')", 'review modal');
    await sleep(400);
    const reviewText = await browser.evaluate("document.querySelector('[data-testid=review-modal]').innerText");
    assert.ok(reviewText.includes('voxelworld/blocks.mdx'));
    assert.ok(reviewText.includes('voxelworld/images/upload.png'));
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=review-commit]').disabled"), false);
    await browser.screenshot(join(shots, '04-review.png'));
    await browser.click('[data-testid=review-commit]');
    await browser.waitFor(
      "document.querySelector('#ad-status')?.innerText.startsWith('Committed ')",
      'commit status'
    );
    assert.equal(fake.commits.length, commitsBefore + 1);
    const page = fake.getFile('src/content/docs/voxelworld/blocks.mdx');
    assert.ok(page);
    assert.ok(page.text.includes('**'));
    assert.ok(page.text.includes('| ---'));
    assert.ok(page.text.includes('images/upload.png'));
    assert.ok(page.text.includes('ad:image'));
    const imagePath = 'src/content/docs/voxelworld/images/upload.png';
    assert.ok(fake.files.has(imagePath));
    assert.equal(fake.files.get(imagePath).encoding, 'base64');
    await browser.screenshot(join(shots, '05-saved.png'));
  });

  await step('reopen the saved page', async () => {
    await browser.evaluate(
      "document.querySelector('[data-testid=page-item][data-path=\"src/content/docs/voxelworld/blocks.mdx\"]').click()"
    );
    await browser.waitFor("document.querySelector('[data-testid=page-title]')", 'reopened editor');
    await sleep(1200);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=page-title]').value"), 'Blocks and the catalog');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dirty-indicator]').innerText"), 'Saved');
    assert.equal(await browser.evaluate("document.querySelectorAll('.ad-image').length"), 1);
  });

  await step('create a page', async () => {
    await browser.click('[data-testid=new-page]');
    await browser.waitFor("document.querySelector('[data-testid=new-page-title]')", 'new page dialog');
    await browser.fill('[data-testid=new-page-title]', 'E2E test page');
    await browser.fill('[data-testid=new-page-path]', 'guides/e2e-test-page.mdx');
    await browser.click('[data-testid=new-page-submit]');
    await browser.waitFor(
      "document.querySelector('[data-testid=page-title]')?.value === 'E2E test page'",
      'new page editor'
    );
    await sleep(500);
    assert.equal(
      await browser.evaluate("document.querySelector('.ad-path')?.innerText"),
      'voxelworld/guides/e2e-test-page.mdx'
    );
  });

  await step('edit frontmatter details and save the new page', async () => {
    await browser.click('[data-testid=metadata-button]');
    await browser.waitFor("document.querySelector('[data-testid=metadata-panel]')", 'details drawer');
    await browser.fill('[data-testid=metadata-description]', 'Created by the end-to-end test.');
    await browser.fill('[data-testid=metadata-sidebar-label]', 'E2E');
    await browser.fill('[data-testid=metadata-sidebar-order]', '9');
    await browser.click('[data-testid=metadata-apply]');
    await sleep(400);
    await browser.click('[data-testid=save-button]');
    await browser.waitFor("document.querySelector('[data-testid=review-modal]')", 'new page review');
    await browser.click('[data-testid=review-commit]');
    await browser.waitFor("document.querySelector('#ad-status')?.innerText.startsWith('Committed ')", 'new page commit');
    const pagePath = 'src/content/docs/voxelworld/guides/e2e-test-page.mdx';
    const saved = fake.getFile(pagePath);
    assert.ok(saved, 'new page exists in the fake repository');
    assert.ok(saved.text.includes('title: E2E test page'));
    assert.ok(saved.text.includes('description: Created by the end-to-end test.'));
    assert.ok(saved.text.includes('label: E2E'));
    assert.ok(saved.text.includes('order: 9'));
  });

  await step('show the raw source dialog', async () => {
    await browser.click('[data-testid=source-button]');
    await browser.waitFor("document.querySelector('[data-testid=source-textarea]')", 'source dialog');
    const source = await browser.evaluate("document.querySelector('[data-testid=source-textarea]').value");
    assert.ok(source.startsWith('---\n'));
    assert.ok(source.includes('title: E2E test page'));
    const sourceDialog = await browser.evaluate(`(() => {
      const dialog = document.querySelector('.ad-source-dialog');
      const area = document.querySelector('[data-testid=source-textarea]');
      const cs = getComputedStyle(area);
      const dr = dialog.getBoundingClientRect();
      const ar = area.getBoundingClientRect();
      return {
        title: dialog.querySelector('.ad-dialog-title')?.textContent || '',
        position: cs.position,
        color: cs.color,
        fill: cs.webkitTextFillColor,
        contained: ar.top >= dr.top && ar.bottom <= dr.bottom && ar.left >= dr.left && ar.right <= dr.right,
        meta: document.querySelector('[data-testid=source-dialog-meta]')?.textContent || '',
      };
    })()`);
    assert.equal(sourceDialog.title, 'Full page source');
    assert.equal(sourceDialog.position, 'static', 'dialog textarea uses normal flow, not the source overlay styles');
    assert.notEqual(sourceDialog.color, 'rgba(0, 0, 0, 0)');
    assert.notEqual(sourceDialog.fill, 'rgba(0, 0, 0, 0)');
    assert.equal(sourceDialog.contained, true, 'source dialog textarea is laid out inside the dialog');
    assert.match(sourceDialog.meta, /lines · .* characters/);
    await browser.evaluate("document.querySelector('[data-testid=close-modal]').click()");
    await sleep(200);
    await browser.screenshot(join(shots, '06-final.png'));
  });

  await step('dashboard reflects the new snapshot and commits', async () => {
    await browser.click('[data-testid=dashboard-open]');
    await browser.waitFor("document.querySelector('[data-testid=dashboard]')", 'dashboard after edits');
    const provenance = await browser.evaluate(
      "document.querySelector('[data-testid=dashboard-provenance]')?.innerText || ''"
    );
    assert.match(provenance, /3 recent commits loaded/);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dashboard-stat-pages]')?.innerText"), '22');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dashboard-stat-images]')?.innerText"), '1');
    const project = await browser.evaluate(
      "document.querySelector('[data-testid=dashboard-project][data-slug=voxelworld]')?.innerText || ''"
    );
    assert.match(project, /21 pages/);
    const commits = await browser.evaluate("document.querySelector('[data-testid=dashboard-commits]')?.innerText || ''");
    assert.match(commits, /Initial test state/);
    await browser.screenshot(join(shots, '07-dashboard.png'));
  });

  const waitUntil = async (predicate, label, timeout = 30000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await predicate()) return;
      await sleep(50);
    }
    throw new Error('timed out waiting for ' + label);
  };
  const statusText = () =>
    browser.evaluate("document.querySelector('#ad-status')?.innerText || ''");

  await step('explore pages: hierarchy, search, sort, fold and keyboard selection', async () => {
    await browser.click('[data-testid=dashboard-project][data-slug=voxelworld]');
    await browser.waitFor("!!document.querySelector('[data-testid=project-publishing]')", 'project workspace');
    await browser.waitFor("document.querySelectorAll('[data-testid=page-item]').length === 21", 'project page tree');
    const summary = await browser.evaluate("document.querySelector('[data-testid=project-summary]')?.innerText || ''");
    assert.match(summary, /voxelworld · 21 pages/);
    assert.equal(await browser.evaluate("document.querySelectorAll('[data-testid=folder-toggle]').length"), 2);
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=explorer-sort]')"));

    await browser.fill('[data-testid=page-search]', 'rendering');
    await browser.waitFor("document.querySelectorAll('[data-testid=page-item]').length === 1", 'filtered page tree');
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=page-item]').dataset.path"),
      'src/content/docs/voxelworld/guides/rendering.mdx'
    );
    await browser.fill('[data-testid=page-search]', '');
    await browser.waitFor("document.querySelectorAll('[data-testid=page-item]').length === 21", 'cleared search');

    await browser.click('[data-testid=folder-toggle][data-folder="guides"]');
    await browser.waitFor("document.querySelectorAll('[data-testid=page-item]').length === 14", 'collapsed guides folder');
    await browser.click('[data-testid=folder-toggle][data-folder="guides"]');
    await browser.waitFor("document.querySelectorAll('[data-testid=page-item]').length === 21", 'expanded guides folder');

    await browser.evaluate(
      "(() => { const sel = document.querySelector('[data-testid=explorer-sort]'); sel.value = 'path'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()"
    );
    await browser.waitFor(
      "document.querySelectorAll('[data-testid=folder-toggle]').length === 0 && document.querySelectorAll('[data-testid=page-item]').length === 21",
      'flat path sort'
    );
    await browser.evaluate(
      "(() => { const sel = document.querySelector('[data-testid=explorer-sort]'); sel.value = 'folder'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()"
    );
    await browser.waitFor("document.querySelectorAll('[data-testid=folder-toggle]').length === 2", 'folders-first sort');

    // Keyboard: Arrow/Home/End move focus, Space toggles selection and
    // Shift+ArrowDown extends the selected range from the anchor.
    await browser.evaluate(
      "document.querySelector('[data-testid=page-item][data-path=\"src/content/docs/voxelworld/blocks.mdx\"]').focus()"
    );
    await key('ArrowDown', 'ArrowDown', 40);
    await sleep(150);
    assert.equal(await browser.evaluate("document.activeElement?.dataset?.path"), 'src/content/docs/voxelworld/concepts.mdx');
    await key('End', 'End', 35);
    await sleep(150);
    assert.equal(await browser.evaluate("document.activeElement?.dataset?.path"), 'src/content/docs/voxelworld/guides/saving.mdx');
    await key('Home', 'Home', 36);
    await sleep(150);
    assert.equal(await browser.evaluate("document.activeElement?.dataset?.path"), 'src/content/docs/voxelworld/index.mdx');
    await browser.evaluate(
      "document.querySelector('[data-testid=page-item][data-path=\"src/content/docs/voxelworld/blocks.mdx\"]').focus()"
    );
    await key('ArrowDown', 'ArrowDown', 40);
    await sleep(150);
    await key(' ', 'Space', 32);
    await sleep(200);
    await browser.waitFor("!!document.querySelector('[data-testid=bulk-bar]')", 'bulk bar after Space');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=bulk-count]').innerText"), '1 selected');
    assert.equal(await browser.evaluate("document.activeElement?.dataset?.path"), 'src/content/docs/voxelworld/concepts.mdx');
    await key('ArrowDown', 'ArrowDown', 40, 8);
    await sleep(200);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=bulk-count]').innerText"), '2 selected');
    assert.ok(
      await browser.evaluate(
        "document.querySelector('[data-testid=page-select][data-path=\"src/content/docs/voxelworld/configuration.mdx\"]').checked"
      )
    );
    await browser.click('[data-testid=bulk-clear]');
    await sleep(150);
    assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=bulk-bar]')"), false);
    await browser.screenshot(join(shots, '08-explorer.png'));
  });

  await step('manage assets: inventory, references, upload collision, replace, delete, listing error', async () => {
    const uploadRel = 'src/content/docs/voxelworld/images/upload.png';
    const secondRel = 'src/content/docs/voxelworld/images/upload-2.png';
    await browser.click('[data-testid=open-assets]');
    await browser.waitFor("!!document.querySelector('[data-testid=assets-view]')", 'assets view');
    await browser.waitFor("document.querySelectorAll('[data-testid=asset-card]').length === 1", 'initial asset cards');
    const cardSel = '[data-testid=asset-card][data-path="' + uploadRel + '"]';
    const cardText = await browser.evaluate(`document.querySelector(${JSON.stringify(cardSel)})?.innerText || ''`);
    assert.match(cardText, /upload\.png/);
    assert.match(cardText, /used by 1 page/i);
    assert.match(cardText, /voxelworld\/blocks\.mdx/);
    const thumbSrc = await browser.evaluate(
      `document.querySelector(${JSON.stringify(cardSel + ' img')})?.getAttribute('src') || ''`
    );
    assert.ok(
      thumbSrc.startsWith(
        'https://raw.githubusercontent.com/ITSSELINASOON/project-documentation/main/src/content/docs/voxelworld/images/upload.png?v='
      )
    );
    assert.equal(
      await browser.evaluate(`document.querySelector(${JSON.stringify(cardSel + ' [data-testid=asset-src]')})?.innerText || ''`),
      '![upload](./images/upload.png)'
    );
    await browser.screenshot(join(shots, '09-assets.png'));

    // Deleting a referenced image is confirmed, then blocked by the fresh page scan.
    const commitsBeforeBlocked = fake.commits.length;
    await browser.click('[data-testid=asset-delete][data-path="' + uploadRel + '"]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'delete image confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await browser.waitFor(
      `(() => { const el = document.querySelector(${JSON.stringify(cardSel + ' [data-testid=asset-card-error]')}); return el && !el.hidden && /Cannot delete/.test(el.innerText); })()`,
      'blocked image deletion'
    );
    const blockedText = await browser.evaluate(
      `document.querySelector(${JSON.stringify(cardSel + ' [data-testid=asset-card-error]')}).innerText`
    );
    assert.match(blockedText, /still referenced by voxelworld\/blocks\.mdx/);
    assert.equal(fake.commits.length, commitsBeforeBlocked);
    assert.ok(fake.files.has(uploadRel));

    // A failed directory listing is an error, never an empty library; retry recovers.
    fake.failNext(
      (method, url) => method === 'GET' && url.includes('/contents/src/content/docs/voxelworld/images?'),
      500,
      'Simulated listing outage'
    );
    await browser.click('[data-testid=assets-refresh]');
    await browser.waitFor("!!document.querySelector('[data-testid=assets-error]')", 'assets error state');
    assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=assets-empty]')"), false);
    assert.equal(await browser.evaluate("document.querySelectorAll('[data-testid=asset-card]').length"), 0);
    assert.match(
      await browser.evaluate("document.querySelector('[data-testid=assets-error]').innerText"),
      /server error/
    );
    await browser.screenshot(join(shots, '10-assets-error.png'));
    await browser.click('[data-testid=assets-retry]');
    await browser.waitFor(
      "!!document.querySelector('[data-testid=assets-error]') === false && document.querySelectorAll('[data-testid=asset-card]').length === 1",
      'assets recovered after retry'
    );

    // Upload the same filename again: deterministic collision suffix -2.
    const commitsBeforeUpload = fake.commits.length;
    await browser.setFileInput('[data-testid=asset-upload-input]', uploadPath);
    await browser.waitFor(
      "document.querySelector('[data-testid=asset-upload-selection]')?.innerText.includes('upload.png')",
      'upload selection'
    );
    await browser.click('[data-testid=asset-upload-submit]');
    await waitUntil(() => fake.files.has(secondRel), 'uploaded collision file');
    await browser.waitFor("document.querySelectorAll('[data-testid=asset-card]').length === 2", 'two asset cards after upload');
    assert.equal(fake.commits.length, commitsBeforeUpload + 1);
    assert.equal(fake.commits[0].message, 'docs: upload upload-2.png to voxelworld/images');
    assert.equal(fake.files.get(secondRel).encoding, 'base64');

    // Replace the unreferenced image in place (same format).
    const commitsBeforeReplace = fake.commits.length;
    await browser.click('[data-testid=asset-replace][data-path="' + secondRel + '"]');
    await browser.waitFor("!!document.querySelector('[data-testid=asset-replace-dialog]')", 'replace dialog');
    await browser.setFileInput('[data-testid=asset-replace-input]', uploadPath);
    await sleep(150);
    await browser.click('[data-testid=asset-replace-submit]');
    await waitUntil(() => fake.commits.length === commitsBeforeReplace + 1, 'replace commit');
    await browser.waitFor("!!document.querySelector('[data-testid=asset-replace-dialog]') === false", 'replace dialog closed');
    await browser.waitFor("document.querySelectorAll('[data-testid=asset-card]').length === 2", 'cards after replace');
    assert.equal(fake.commits[0].message, 'docs: replace image voxelworld/images/upload-2.png');

    // Delete the unreferenced upload-2.png after confirming.
    const commitsBeforeDelete = fake.commits.length;
    await browser.click('[data-testid=asset-delete][data-path="' + secondRel + '"]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'delete unreferenced confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => !fake.files.has(secondRel), 'unreferenced image deleted');
    await browser.waitFor("document.querySelectorAll('[data-testid=asset-card]').length === 1", 'one card after delete');
    assert.equal(fake.commits.length, commitsBeforeDelete + 1);
    assert.equal(fake.commits[0].message, 'docs: delete image voxelworld/images/upload-2.png');
    assert.ok(fake.files.has(uploadRel));

    // Scope toggle: all site images then back to the project.
    await browser.click('[data-testid=asset-scope-site]');
    await browser.waitFor(
      "document.querySelector('[data-testid=assets-scope]')?.innerText.startsWith('All site images')",
      'site asset scope'
    );
    await browser.waitFor("document.querySelectorAll('[data-testid=asset-card]').length === 1", 'site asset cards');
    await browser.click('[data-testid=asset-scope-project]');
    await browser.waitFor(
      "document.querySelector('[data-testid=assets-scope]')?.innerText.startsWith('Voxel World')",
      'project asset scope'
    );
  });

  const testPath = 'src/content/docs/voxelworld/guides/e2e-test-page.mdx';
  const copyPath = 'src/content/docs/voxelworld/guides/e2e-test-page-copy.mdx';
  const copy2Path = 'src/content/docs/voxelworld/guides/e2e-test-page-copy-2.mdx';
  const selectOne = async (path) => {
    const checked = await browser.evaluate(
      `document.querySelector('[data-testid=page-select][data-path="${path}"]')?.checked === true`
    );
    if (!checked) await browser.click('[data-testid=page-select][data-path="' + path + '"]');
    await browser.waitFor(
      "document.querySelector('[data-testid=bulk-count]')?.innerText === '1 selected'",
      'single selected page'
    );
  };

  await step('duplicate pages: remote collision error, conflict reload, then success', async () => {
    await browser.click('[data-testid=project-home]');
    await browser.waitFor("!!document.querySelector('[data-testid=project-publishing]')", 'project home after assets');

    // New page still checks the candidate path against a fresh remote listing.
    await browser.click('[data-testid=project-new-page]');
    await browser.waitFor("!!document.querySelector('[data-testid=new-page-title]')", 'new page dialog');
    await browser.fill('[data-testid=new-page-title]', 'Duplicate of blocks');
    await browser.fill('[data-testid=new-page-path]', 'blocks.mdx');
    await browser.click('[data-testid=new-page-submit]');
    await browser.waitFor(
      "(() => { const el = document.querySelector('.ad-new-page-dialog .ad-error'); return el && /already exists/.test(el.innerText); })()",
      'new page remote collision error'
    );
    await browser.click('[data-testid=close-modal]');
    await sleep(150);

    await selectOne(testPath);
    await browser.click('[data-testid=bulk-duplicate]');
    await browser.waitFor("!!document.querySelector('[data-testid=duplicate-dialog]')", 'duplicate dialog');
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=duplicate-target]').value"),
      'guides/e2e-test-page-copy.mdx'
    );
    const commitsBeforeDuplicate = fake.commits.length;
    await browser.fill('[data-testid=duplicate-target]', 'blocks.mdx');
    await browser.click('[data-testid=duplicate-submit]');
    await browser.waitFor(
      "(() => { const el = document.querySelector('[data-testid=duplicate-error]'); return el && !el.hidden && /already exists/.test(el.innerText); })()",
      'duplicate collision error'
    );
    assert.match(
      await browser.evaluate("document.querySelector('[data-testid=duplicate-error]').innerText"),
      /voxelworld\/blocks\.mdx/
    );
    assert.equal(fake.commits.length, commitsBeforeDuplicate);

    // Hold the expected-SHA lookup, change the destination upstream, then
    // release: the commit must conflict before writing anything.
    await browser.fill('[data-testid=duplicate-target]', 'guides/e2e-test-page-copy.mdx');
    const requestsBeforeHold = fake.requests.length;
    const release = fake.holdNext(
      (method, url) => method === 'GET' && url.includes('/contents/' + copyPath + '?')
    );
    await browser.click('[data-testid=duplicate-submit]');
    await waitUntil(
      () =>
        fake.requests
          .slice(requestsBeforeHold)
          .some((req) => req.method === 'GET' && req.url.includes('/contents/' + copyPath + '?')),
      'held expected-sha lookup'
    );
    fake.files.set(copyPath, {
      content: '---\ntitle: Upstream copy\ndescription: Added by another editor.\n---\n\nUpstream edit.\n',
      encoding: 'utf8',
    });
    release();
    await browser.waitFor(
      "(() => { const el = document.querySelector('[data-testid=duplicate-error]'); return el && !el.hidden && /changed upstream on GitHub/.test(el.innerText); })()",
      'duplicate conflict error'
    );
    assert.equal(fake.commits.length, commitsBeforeDuplicate);
    assert.ok(
      await browser.evaluate("!!document.querySelector('[data-testid=duplicate-error] [data-testid=op-reload]')")
    );
    await browser.screenshot(join(shots, '11-duplicate-conflict.png'));
    await browser.click('[data-testid=duplicate-error] [data-testid=op-reload]');
    await browser.waitFor("!!document.querySelector('[data-testid=duplicate-dialog]') === false", 'duplicate dialog closed after reload');
    await browser.waitFor(
      `!!document.querySelector('[data-testid=page-item][data-path="${copyPath}"]')`,
      'reloaded explorer shows upstream copy'
    );
    // Reloading remote data keeps the user's selection; the source page still exists.
    await browser.waitFor(
      "document.querySelector('[data-testid=bulk-count]')?.innerText === '1 selected'",
      'selection preserved after duplicate conflict reload'
    );
    assert.ok(
      await browser.evaluate(
        `document.querySelector('[data-testid=page-select][data-path="${testPath}"]')?.checked === true`
      )
    );

    // Retry the duplicate at a free path and verify one commit and the copy.
    await selectOne(testPath);
    await browser.click('[data-testid=bulk-duplicate]');
    await browser.waitFor("!!document.querySelector('[data-testid=duplicate-dialog]')", 'second duplicate dialog');
    await browser.fill('[data-testid=duplicate-target]', 'guides/e2e-test-page-copy-2.mdx');
    const commitsBeforeDupSuccess = fake.commits.length;
    await browser.click('[data-testid=duplicate-submit]');
    await waitUntil(() => fake.files.has(copy2Path), 'duplicate copy file');
    await browser.waitFor("!!document.querySelector('[data-testid=duplicate-dialog]') === false", 'duplicate dialog closed');
    await browser.waitFor(
      "document.querySelector('#ad-status')?.innerText.startsWith('Duplicated to ')",
      'duplicate status'
    );
    assert.equal(fake.commits.length, commitsBeforeDupSuccess + 1);
    assert.equal(
      fake.commits[0].message,
      'docs: duplicate voxelworld/guides/e2e-test-page.mdx to voxelworld/guides/e2e-test-page-copy-2.mdx'
    );
    assert.ok(fake.getFile(copy2Path).text.includes('title: E2E test page'));
    await browser.waitFor(
      `!!document.querySelector('[data-testid=page-item][data-path="${copy2Path}"]')`,
      'duplicate appears in explorer'
    );
    assert.match(await statusText(), /only after the next GitHub Pages rebuild/);
  });

  const conceptsPath = 'src/content/docs/voxelworld/concepts.mdx';
  const movedConceptsPath = 'src/content/docs/voxelworld/guides/concepts.mdx';
  const indexOfDocs = 'src/content/docs/voxelworld/index.mdx';
  const overviewOfDocs = 'src/content/docs/voxelworld/overview.mdx';
  const gettingStartedOfDocs = 'src/content/docs/voxelworld/getting-started.mdx';

  await step('rename/move: rewrite confirmation, decline leaves links untouched, accept rewrites them', async () => {
    // 1. Move concepts -> guides/concepts and decline the rewrite confirmation.
    await selectOne(conceptsPath);
    await browser.click('[data-testid=bulk-move]');
    await browser.waitFor("!!document.querySelector('[data-testid=move-dialog]')", 'move dialog');
    await browser.fill('[data-testid=move-path]', 'guides/concepts.mdx');
    await browser.click('[data-testid=move-submit]');
    await browser.waitFor("!!document.querySelector('[data-testid=move-confirm-rewrite]')", 'link rewrite confirmation');
    const rewriteText = await browser.evaluate("document.querySelector('[data-testid=move-dialog]').innerText");
    assert.match(rewriteText, /voxelworld\/index\.mdx/);
    assert.match(rewriteText, /voxelworld\/overview\.mdx/);
    assert.match(rewriteText, /voxelworld\/getting-started\.mdx/);
    assert.match(rewriteText, /voxelworld\/concepts\.mdx → voxelworld\/guides\/concepts\.mdx/);
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=move-decline-rewrite]')"));
    await browser.screenshot(join(shots, '12-move-rewrite-confirm.png'));
    const indexBefore = fake.getFile(indexOfDocs).text;
    const overviewBefore = fake.getFile(overviewOfDocs).text;
    const gettingStartedBefore = fake.getFile(gettingStartedOfDocs).text;
    const commitsBeforeDecline = fake.commits.length;
    await browser.click('[data-testid=move-decline-rewrite]');
    await waitUntil(
      () => fake.files.has(movedConceptsPath) && !fake.files.has(conceptsPath),
      'declined move applied'
    );
    await browser.waitFor("!!document.querySelector('[data-testid=move-dialog]') === false", 'move dialog closed after decline');
    assert.equal(fake.commits.length, commitsBeforeDecline + 1);
    assert.equal(
      fake.commits[0].message,
      'docs: move voxelworld/concepts.mdx to voxelworld/guides/concepts.mdx'
    );
    assert.equal(fake.getFile(indexOfDocs).text, indexBefore);
    assert.equal(fake.getFile(overviewOfDocs).text, overviewBefore);
    assert.equal(fake.getFile(gettingStartedOfDocs).text, gettingStartedBefore);
    await browser.waitFor(
      "document.querySelector('#ad-status')?.innerText.includes('without rewriting links')",
      'decline status'
    );
    assert.match(await statusText(), /only after the next GitHub Pages rebuild/);
    assert.ok(
      await browser.evaluate(
        `!!document.querySelector('[data-testid=page-item][data-path="${movedConceptsPath}"]') && !document.querySelector('[data-testid=page-item][data-path="${conceptsPath}"]')`
      )
    );

    // 2. Move back: the untouched inbound links resolve to the restored path
    // again, so there are no link changes to confirm and no commit prompt.
    await selectOne(movedConceptsPath);
    await browser.click('[data-testid=bulk-move]');
    await browser.waitFor("!!document.querySelector('[data-testid=move-dialog]')", 'move back dialog');
    await browser.fill('[data-testid=move-path]', 'concepts.mdx');
    const commitsBeforeBack = fake.commits.length;
    await browser.click('[data-testid=move-submit]');
    await waitUntil(
      () => fake.files.has(conceptsPath) && !fake.files.has(movedConceptsPath),
      'move back applied'
    );
    await browser.waitFor("!!document.querySelector('[data-testid=move-dialog]') === false", 'move back dialog closed');
    assert.equal(fake.commits.length, commitsBeforeBack + 1);
    assert.equal(fake.getFile(indexOfDocs).text, indexBefore);
    await browser.waitFor(
      "document.querySelector('#ad-status')?.innerText.includes('Moved voxelworld/guides/concepts.mdx → voxelworld/concepts.mdx')",
      'move back status'
    );

    // 3. Move again and confirm the rewrite: inbound links and the moved
    // page's own relative links are rewritten in the same commit.
    await selectOne(conceptsPath);
    await browser.click('[data-testid=bulk-move]');
    await browser.waitFor("!!document.querySelector('[data-testid=move-dialog]')", 'accept move dialog');
    await browser.fill('[data-testid=move-path]', 'guides/concepts.mdx');
    await browser.click('[data-testid=move-submit]');
    await browser.waitFor("!!document.querySelector('[data-testid=move-confirm-rewrite]')", 'second link rewrite confirmation');
    const commitsBeforeAccept = fake.commits.length;
    await browser.click('[data-testid=move-confirm-rewrite]');
    await waitUntil(
      () => fake.files.has(movedConceptsPath) && !fake.files.has(conceptsPath),
      'accepted move applied'
    );
    await browser.waitFor("!!document.querySelector('[data-testid=move-dialog]') === false", 'move dialog closed after accept');
    await browser.waitFor(
      "document.querySelector('#ad-status')?.innerText.includes('Rewrote links in 4 pages (3 inbound links, 2 self links)')",
      'rewrite status'
    );
    assert.equal(fake.commits.length, commitsBeforeAccept + 1);
    const indexAfter = fake.getFile(indexOfDocs).text;
    const overviewAfter = fake.getFile(overviewOfDocs).text;
    const gettingStartedAfter = fake.getFile(gettingStartedOfDocs).text;
    assert.ok(indexAfter.includes('](./guides/concepts/)'));
    assert.ok(!indexAfter.includes('](./concepts/)'));
    assert.ok(overviewAfter.includes('](../guides/concepts/)'));
    assert.ok(!overviewAfter.includes('](../concepts/)'));
    assert.ok(gettingStartedAfter.includes('](../guides/concepts/)'));
    assert.ok(!gettingStartedAfter.includes('](../concepts/)'));
    const movedText = fake.getFile(movedConceptsPath).text;
    assert.ok(movedText.includes('[Configuration](../../configuration/)'));
    assert.ok(movedText.includes('[Limits](../../limits/)'));
  });

  await step('delete pages: bulk delete in one commit and recover from a delete conflict', async () => {
    await browser.click('[data-testid=page-select][data-path="' + testPath + '"]');
    await browser.waitFor("document.querySelector('[data-testid=bulk-count]')?.innerText === '1 selected'", 'selected first delete page');
    await browser.click('[data-testid=page-select][data-path="' + copy2Path + '"]');
    await browser.waitFor("document.querySelector('[data-testid=bulk-count]')?.innerText === '2 selected'", 'selected second delete page');
    await browser.click('[data-testid=bulk-delete]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'bulk delete confirmation');
    const confirmText = await browser.evaluate("document.querySelector('.ad-dialog')?.innerText || ''");
    assert.match(confirmText, /Delete 2 pages/);
    assert.match(confirmText, /one commit/);
    assert.match(confirmText, /only after the next GitHub Pages rebuild/);
    const commitsBeforeBulkDelete = fake.commits.length;
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(
      () => !fake.files.has(testPath) && !fake.files.has(copy2Path) && fake.files.has(copyPath),
      'bulk delete applied'
    );
    await browser.waitFor(
      "!!document.querySelector('#ad-status')?.innerText.startsWith('Deleted ')",
      'bulk delete status'
    );
    assert.equal(fake.commits.length, commitsBeforeBulkDelete + 1);
    assert.equal(fake.commits[0].message, 'docs: delete 2 pages');
    assert.ok(
      await browser.evaluate(
        `!document.querySelector('[data-testid=page-item][data-path="${testPath}"]') && !document.querySelector('[data-testid=page-item][data-path="${copy2Path}"]')`
      )
    );

    // Conflict on delete: the file changes upstream while the commit checks
    // expected SHAs. Nothing is deleted; Reload refreshes the explorer.
    await browser.click('[data-testid=page-select][data-path="' + copyPath + '"]');
    await browser.waitFor("document.querySelector('[data-testid=bulk-count]')?.innerText === '1 selected'", 'selected conflict delete page');
    await browser.click('[data-testid=bulk-delete]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'single delete confirmation');
    const commitsBeforeConflictDelete = fake.commits.length;
    const reqStart = fake.requests.length;
    const releaseDelete = fake.holdNext(
      (method, url) => method === 'GET' && url.includes('/contents/' + copyPath + '?')
    );
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(
      () =>
        fake.requests
          .slice(reqStart)
          .some((req) => req.method === 'GET' && req.url.includes('/contents/' + copyPath + '?')),
      'held delete sha lookup'
    );
    const originalCopy = fake.getFile(copyPath).text;
    fake.files.set(copyPath, { content: originalCopy + '\nChanged while deleting.\n', encoding: 'utf8' });
    releaseDelete();
    await browser.waitFor("!!document.querySelector('[data-testid=operation-error-dialog]')", 'delete conflict dialog');
    const opErrorText = await browser.evaluate(
      "document.querySelector('[data-testid=operation-error]')?.innerText || ''"
    );
    assert.match(opErrorText, /changed upstream on GitHub/);
    assert.equal(fake.commits.length, commitsBeforeConflictDelete);
    assert.ok(fake.files.has(copyPath));
    await browser.screenshot(join(shots, '13-delete-conflict.png'));
    await browser.click('[data-testid=operation-reload]');
    await browser.waitFor(
      "!!document.querySelector('[data-testid=operation-error-dialog]') === false",
      'operation error dialog closed'
    );
    await browser.waitFor(
      "document.querySelector('#ad-status')?.innerText.includes(' in voxelworld')",
      'explorer reloaded after delete conflict'
    );
    // The selected page survives the reload, so the user can retry directly.
    await browser.waitFor(
      "document.querySelector('[data-testid=bulk-count]')?.innerText === '1 selected'",
      'selection preserved after delete conflict reload'
    );
    assert.ok(
      await browser.evaluate(
        `document.querySelector('[data-testid=page-select][data-path="${copyPath}"]')?.checked === true`
      )
    );
    await browser.waitFor(
      `!!document.querySelector('[data-testid=page-item][data-path="${copyPath}"]')`,
      'reloaded explorer after delete conflict'
    );

    // Retry after reload: the delete now succeeds in one commit.
    await browser.click('[data-testid=bulk-delete]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'delete after conflict confirmation');
    const commitsBeforeCleanDelete = fake.commits.length;
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => !fake.files.has(copyPath), 'delete after reload applied');
    await browser.waitFor(
      "document.querySelector('#ad-status')?.innerText.startsWith('Deleted ')",
      'clean delete status'
    );
    assert.equal(fake.commits.length, commitsBeforeCleanDelete + 1);
    assert.ok(
      await browser.evaluate(`!document.querySelector('[data-testid=page-item][data-path="${copyPath}"]')`)
    );
  });

  await step('create and delete a project: explicit warning lists pages, images and other files', async () => {
    await browser.click('[data-testid=all-projects]');
    await browser.waitFor("!!document.querySelector('[data-testid=new-project]')", 'projects rail');
    await browser.click('[data-testid=new-project]');
    await browser.waitFor("!!document.querySelector('[data-testid=project-name]')", 'new project dialog');
    await browser.fill('[data-testid=project-name]', 'E2E Temp');
    await browser.fill('[data-testid=project-slug]', 'e2e-temp');
    await browser.click('[data-testid=project-submit]');
    await browser.waitFor("document.querySelector('[data-testid=page-title]')?.value === 'E2E Temp'", 'new project page');
    assert.ok(fake.files.has('src/content/docs/e2e-temp/index.mdx'));
    assert.ok(fake.getFile('src/data/projects.json').text.includes('e2e-temp'));

    await browser.click('[data-testid=project-home]');
    await browser.waitFor("!!document.querySelector('[data-testid=project-publishing]')", 'new project workspace');
    await browser.click('[data-testid=project-edit]');
    await browser.waitFor("!!document.querySelector('[data-testid=project-delete]')", 'edit project dialog');
    await browser.click('[data-testid=project-delete]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'project delete warning');
    const warningText = await browser.evaluate(
      "document.querySelector('[data-testid=dialog-confirm]')?.closest('.ad-dialog')?.innerText || ''"
    );
    assert.match(warningText, /Delete project and all of its files/);
    assert.match(warningText, /1 page/);
    assert.match(warningText, /src\/content\/docs\/e2e-temp\//);
    assert.match(warningText, /Every file inside the project folder is deleted/);
    assert.match(warningText, /projects\.json/);
    assert.ok(warningText.includes('only after the next GitHub Pages rebuild finishes'));
    await browser.screenshot(join(shots, '14-project-delete-warning.png'));
    const commitsBeforeProjectDelete = fake.commits.length;
    await browser.evaluate(
      "(() => { const btn = document.querySelector('[data-testid=dialog-confirm]'); const dlg = btn.closest('.ad-dialog'); const input = dlg.querySelector('input.ad-input'); input.value = 'e2e-temp'; input.dispatchEvent(new Event('input', { bubbles: true })); })()"
    );
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(
      () => !fake.files.has('src/content/docs/e2e-temp/index.mdx') && !fake.getFile('src/data/projects.json').text.includes('e2e-temp'),
      'project tree deleted'
    );
    await browser.waitFor(
      "document.querySelector('#ad-status')?.innerText.startsWith('Deleted e2e-temp')",
      'project delete status'
    );
    assert.equal(fake.commits.length, commitsBeforeProjectDelete + 1);
    assert.equal(fake.commits[0].message, 'docs: remove project e2e-temp');
    const workspaceText = await browser.evaluate("document.querySelector('#workspace')?.innerText || ''");
    assert.match(workspaceText, /Project deleted/);
    assert.match(workspaceText, /1 page deleted in one commit/);
    assert.match(workspaceText, /only after the next GitHub Pages rebuild/);
    const projects = JSON.parse(fake.getFile('src/data/projects.json').text);
    assert.deepEqual(
      projects.map((entry) => entry.slug),
      ['voxelworld']
    );
    assert.equal(await browser.evaluate("document.querySelectorAll('[data-testid=project-item]').length"), 1);
    assert.ok(
      await browser.evaluate("!!document.querySelector('[data-testid=project-item][data-slug=voxelworld]')")
    );
  });

  await step('page save conflict: reload requires explicit confirmation before discarding local edits', async () => {
    const blocksPath = 'src/content/docs/voxelworld/blocks.mdx';
    await browser.click('[data-testid=project-item][data-slug=voxelworld]');
    await browser.waitFor("document.querySelectorAll('[data-testid=page-item]').length > 0", 'project pages after reopen');
    await browser.evaluate(
      "document.querySelector('[data-testid=page-item][data-path=\"src/content/docs/voxelworld/blocks.mdx\"]').click()"
    );
    await browser.waitFor("document.querySelector('[data-testid=page-title]')", 'blocks editor reopened');
    await sleep(900);
    await browser.fill('[data-testid=page-title]', 'Blocks pending local edit');
    await sleep(200);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dirty-indicator]').innerText"), 'Unsaved changes');
    await browser.click('[data-testid=save-button]');
    await browser.waitFor("!!document.querySelector('[data-testid=review-modal]')", 'review modal for conflict');
    const requestsBeforeConflict = fake.requests.length;
    const commitsBeforeConflict = fake.commits.length;
    const releaseReview = fake.holdNext(
      (method, url) => method === 'GET' && url.includes('/contents/' + blocksPath + '?')
    );
    await browser.click('[data-testid=review-commit]');
    await waitUntil(
      () =>
        fake.requests
          .slice(requestsBeforeConflict)
          .some((req) => req.method === 'GET' && req.url.includes('/contents/' + blocksPath + '?')),
      'held review save sha check'
    );
    const originalBlocks = fake.getFile(blocksPath).text;
    const upstreamBlocks = originalBlocks.replace(/^title:.*$/m, 'title: Blocks upstream edit');
    assert.notEqual(upstreamBlocks, originalBlocks);
    fake.files.set(blocksPath, { content: upstreamBlocks, encoding: 'utf8' });
    releaseReview();
    await browser.waitFor(
      "(() => { const el = document.querySelector('[data-testid=review-modal] .ad-review-status.is-error'); return el && /changed upstream on GitHub/.test(el.innerText); })()",
      'review save conflict error'
    );
    assert.equal(fake.commits.length, commitsBeforeConflict, 'conflicting save wrote no commit');
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=review-reload]')"));

    // The reload action asks for confirmation; cancelling leaves the review and local edit intact.
    await browser.click('[data-testid=review-reload]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'discard confirmation before reload');
    const discardText = await browser.evaluate(
      "document.querySelector('[data-testid=dialog-confirm]')?.closest('.ad-dialog')?.innerText || ''"
    );
    assert.match(discardText, /Discard unsaved edits and reload/);
    assert.match(discardText, /unsaved edits/i);
    assert.match(discardText, /discarded/);
    await browser.click('[data-testid=dialog-cancel]');
    await sleep(200);
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=review-modal]')"));
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=page-title]').value"),
      'Blocks pending local edit',
      'unsaved title stays until the discard is confirmed'
    );

    // Confirming discards the local edit and opens the latest committed page; nothing is written.
    await browser.click('[data-testid=review-reload]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'second discard confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await browser.waitFor("!!document.querySelector('[data-testid=review-modal]') === false", 'review modal closed after reload');
    await browser.waitFor(
      "document.querySelector('[data-testid=page-title]')?.value === 'Blocks upstream edit'",
      'reloaded upstream title'
    );
    await sleep(300);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dirty-indicator]').innerText"), 'Saved');
    assert.equal(fake.commits.length, commitsBeforeConflict, 'reload wrote nothing');
    await browser.screenshot(join(shots, '15-review-conflict-reload.png'));
  });

  /* ------------------------------------------------------------------
   * Phase 4: advanced editor workspace
   * ---------------------------------------------------------------- */
  const focusVisualEnd = async () => {
    await browser.evaluate("document.querySelector('.ProseMirror').focus()");
    await key('End', 'End', 35, 2);
    await sleep(160);
  };
  const insertText = async (text) => {
    await browser.send('Input.insertText', { text });
    await sleep(220);
  };
  const openInsertMenu = async () => {
    await browser.evaluate("document.querySelector('[data-testid=toolbar-insert-menu]')?.click()");
    await sleep(140);
  };
  const blocksPath = 'src/content/docs/voxelworld/blocks.mdx';

  await step('phase 4 workspace: outline, live stats, validation, shortcuts', async () => {
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=outline-panel]')"), 'outline panel exists');
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=inspector-panel]')"), 'inspector panel exists');
    await browser.waitFor("document.querySelectorAll('[data-testid=outline-item]').length > 0", 'outline headings');
    await browser.waitFor(
      "Number((document.querySelector('[data-testid=stat-words]')?.textContent || '0').replace(/,/g, '')) > 100",
      'live word statistics'
    );
    const statusWords = await browser.evaluate(
      "Number((document.querySelector('[data-testid=word-count]')?.textContent || '0').replace(/[^0-9]/g, ''))"
    );
    assert.ok(statusWords > 100, 'status bar word count is live');
    assert.ok((await browser.evaluate("document.querySelector('[data-testid=validation-summary]')?.textContent || ''")).length > 0);

    await browser.click('[data-testid=outline-collapse]');
    await sleep(150);
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=editor-workspace] .ad-editor-body')?.dataset.outline"),
      'closed'
    );
    await browser.click('[data-testid=outline-toggle]');
    await sleep(150);
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=editor-workspace] .ad-editor-body')?.dataset.outline"),
      'open'
    );

    await browser.evaluate("document.querySelectorAll('[data-testid=outline-item]')[1]?.click()");
    await browser.waitFor(
      "document.querySelector('[data-testid=outline-item][aria-current=\"location\"]')?.getAttribute('data-heading-index') === '1'",
      'outline active heading follows navigation'
    );

    await browser.click('[data-testid=shortcuts-button]');
    await browser.waitFor("document.querySelector('[data-testid=shortcuts-dialog]')", 'shortcuts dialog');
    const shortcutText = await browser.evaluate("document.querySelector('[data-testid=shortcuts-dialog]')?.innerText || ''");
    assert.match(shortcutText, /Keyboard shortcuts/);
    assert.match(shortcutText, /Ctrl\/Cmd \+ F/);
    assert.match(shortcutText, /Ctrl\/Cmd \+ S/);
    await browser.click('[data-testid=shortcuts-close]');
    await browser.waitFor("!document.querySelector('[data-testid=shortcuts-dialog]')", 'shortcuts dialog closed');
    await browser.screenshot(join(shots, '16-phase4-workspace.png'));
  });

  await step('phase 4 source mode: highlighting, find/replace, preview and visual round-trip', async () => {
    await browser.click('[data-testid=mode-source]');
    await browser.waitFor("!!document.querySelector('[data-testid=source-editor-textarea]')", 'source mode editor');
    await sleep(300);
    assert.equal(
      await browser.evaluate("getComputedStyle(document.querySelector('[data-testid=source-host]')).display"),
      'flex',
      'source host visible in source mode'
    );
    const initial = await browser.evaluate("document.querySelector('[data-testid=source-editor-textarea]').value");
    assert.match(initial, /^---\n/, 'source editor shows frontmatter');
    assert.match(initial, /title:/);
    assert.ok(await browser.evaluate("document.querySelector('.ad-source-highlight .hljs-section, .ad-source-highlight .hljs-title') !== null"), 'source is syntax highlighted');
    assert.ok((await browser.evaluate("document.querySelectorAll('.ad-source-gutter-line').length")) > 10, 'source gutter lines');
    await browser.waitFor("document.querySelector('[data-testid=source-diagnostic]')?.hidden === true", 'no source diagnostic');
    await browser.screenshot(join(shots, '17-phase4-source.png'));

    const nextSource = initial.trimEnd() + '\n\nSource round-trip paragraph.\n';
    await browser.fill('[data-testid=source-editor-textarea]', nextSource);
    await sleep(450);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dirty-indicator]').innerText"), 'Unsaved changes');

    // Ctrl+F opens the source find bar; Replace all rewrites the buffer.
    await browser.evaluate("document.querySelector('[data-testid=source-editor-textarea]').focus()");
    await key('f', 'KeyF', 70, 2);
    await browser.waitFor("!document.querySelector('[data-testid=source-find-bar]')?.hidden", 'source find bar');
    await browser.fill('[data-testid=source-find]', 'Source round-trip paragraph');
    await browser.fill('[data-testid=source-replace]', 'Source round-trip replaced');
    await browser.click('[data-testid=source-replace-all]');
    await sleep(250);
    const replaced = await browser.evaluate("document.querySelector('[data-testid=source-editor-textarea]').value");
    assert.ok(replaced.includes('Source round-trip replaced'));
    assert.ok(!replaced.includes('Source round-trip paragraph'));
    assert.match(await browser.evaluate("document.querySelector('[data-testid=source-find-count]').textContent"), /Replaced 1 match/);
    await browser.click('[data-testid=source-find-close]');
    await sleep(150);

    // Smart Enter continues a Markdown list in the source buffer.
    await browser.evaluate(`(() => {
      const area = document.querySelector('[data-testid=source-editor-textarea]');
      area.focus();
      const value = ${JSON.stringify(replaced.trimEnd() + '\n')};
      area.value = value + '- item';
      area.setSelectionRange(area.value.length, area.value.length);
      area.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await key('Enter', 'Enter', 13);
    await sleep(200);
    assert.match(
      await browser.evaluate("document.querySelector('[data-testid=source-editor-textarea]').value"),
      /- item\n- $/,
      'Enter continues a Markdown list'
    );

    // Switching to preview renders the source buffer; switching to visual shows it in Tiptap.
    await browser.click('[data-testid=mode-preview]');
    await browser.waitFor(
      "(document.querySelector('[data-testid=preview-frame]')?.srcdoc || '').includes('Source round-trip replaced')",
      'preview contains edited source'
    );
    await browser.click('[data-testid=mode-edit]');
    await browser.waitFor(
      "document.querySelector('.ProseMirror')?.innerText.includes('Source round-trip replaced') === true",
      'visual editor synced from source'
    );
    await sleep(300);
  });

  await step('phase 4 slash commands, bubble toolbar and link validation warning', async () => {
    await focusVisualEnd();
    await key('Enter', 'Enter', 13);
    await sleep(180);
    await insertText('/');
    await browser.waitFor("!document.querySelector('[data-testid=slash-menu]')?.hidden", 'slash menu opens');
    assert.ok((await browser.evaluate("document.querySelectorAll('[data-testid^=slash-item-]').length")) >= 10, 'slash commands listed');
    assert.ok((await browser.evaluate("document.querySelector('[data-testid=slash-menu]')?.innerText || ''")).includes('Heading 1'));
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=slash-item-code-block]')"));
    await key('Escape', 'Escape', 27);
    await sleep(150);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=slash-menu]').hidden"), true);
    await key('Backspace', 'Backspace', 8);
    await sleep(180);

    await insertText('/divider');
    await browser.waitFor("!document.querySelector('[data-testid=slash-menu]')?.hidden", 'slash menu filtered');
    await key('Enter', 'Enter', 13);
    await browser.waitFor("document.querySelectorAll('.ProseMirror hr').length >= 1", 'slash divider inserts horizontal rule');
    await sleep(250);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=slash-menu]').hidden"), true);

    await focusVisualEnd();
    await insertText('Bubble sample text');
    await browser.waitFor("document.querySelector('.ProseMirror')?.innerText.includes('Bubble sample text')", 'typed bubble sample');
    await key('ArrowLeft', 'ArrowLeft', 37, 10);
    await key('ArrowLeft', 'ArrowLeft', 37, 10);
    await browser.waitFor("!document.querySelector('[data-testid=bubble-toolbar]')?.hidden", 'bubble toolbar for selection');
    const selectedText = await browser.evaluate("String(getSelection()?.toString() || '')");
    assert.match(selectedText, /sample text/);
    await browser.click('[data-testid=bubble-highlight]');
    await sleep(350);
    assert.ok(
      await browser.evaluate("[...document.querySelectorAll('.ProseMirror mark')].some((node) => /sample text/.test(node.textContent || ''))"),
      'bubble toolbar highlight mark applied'
    );

    // With text still selected, the link dialog warns about a broken internal target.
    await browser.click('[data-testid=toolbar-link]');
    await browser.waitFor("!!document.querySelector('[data-testid=link-url]')", 'link dialog opens');
    await browser.fill('[data-testid=link-url]', './no-such-page/');
    await browser.waitFor("!document.querySelector('[data-testid=link-warning]')?.hidden", 'broken link warning');
    assert.match(
      await browser.evaluate("document.querySelector('[data-testid=link-warning]').innerText"),
      /Broken link warning/
    );
    await browser.click('[data-testid=dialog-cancel]');
    await browser.waitFor("!document.querySelector('[data-testid=link-url]')", 'link dialog closed');
    await key('ArrowRight', 'ArrowRight', 39);
    await sleep(200);
  });

  await step('phase 4 code blocks: language, title and line highlight across visual, preview and source', async () => {
    await focusVisualEnd();
    await key('Enter', 'Enter', 13);
    await sleep(150);
    const codeBefore = await browser.evaluate("document.querySelectorAll('.ad-codeblock').length");
    await openInsertMenu();
    await browser.click('[data-testid=toolbar-codeblock]');
    await browser.waitFor("!!document.querySelector('[data-testid=codeblock-language]')", 'code block dialog');
    await browser.fill('[data-testid=codeblock-language]', 'typescript');
    await browser.fill('[data-testid=codeblock-title]', 'demo.ts');
    await browser.fill('[data-testid=codeblock-highlight]', '1');
    await browser.click('[data-testid=dialog-apply]');
    await browser.waitFor(`document.querySelectorAll('.ad-codeblock').length === ${codeBefore + 1}`, 'code block inserted');
    await sleep(350);

    await insertText('const a = 1;');
    await key('Enter', 'Enter', 13);
    await insertText('const b = 2;');
    await browser.waitFor("!document.querySelector('[data-testid=code-context-controls]')?.hidden", 'code contextual toolbar');
    await sleep(250);
    const block = await browser.evaluate(`(() => {
      const blocks = [...document.querySelectorAll('.ad-codeblock')];
      const node = blocks[blocks.length - 1];
      return {
        title: node?.querySelector('.ad-code-title')?.textContent || '',
        lang: node?.querySelector('.ad-code-lang')?.textContent || '',
        gutter: node?.querySelectorAll('.ad-code-gutter-line').length || 0,
        highlights: node?.querySelectorAll('.ad-code-highlight').length || 0,
      };
    })()`);
    assert.equal(block.title, 'demo.ts');
    assert.equal(block.lang, 'TypeScript');
    assert.equal(block.gutter, 2);
    assert.equal(block.highlights, 1);

    // Contextual language select updates the node and fence language.
    await browser.fill('[data-testid=code-language-select]', 'python');
    await sleep(300);
    assert.equal(await browser.evaluate("(() => { const blocks = [...document.querySelectorAll('.ad-codeblock')]; return blocks[blocks.length - 1]?.querySelector('.ad-code-lang')?.textContent || ''; })()"), 'Python');

    await browser.click('[data-testid=mode-preview]');
    await browser.waitFor(
      "(() => { const html = document.querySelector('[data-testid=preview-frame]')?.srcdoc || ''; return html.includes('vw-code-title') && html.includes('demo.ts') && html.includes('vw-code-line is-highlight'); })()",
      'preview renders code title and highlighted line'
    );
    await browser.click('[data-testid=mode-edit]');
    await sleep(350);

    await browser.click('[data-testid=mode-source]');
    await sleep(350);
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=bubble-toolbar]')?.hidden !== false"),
      true,
      'floating selection toolbar is hidden after leaving visual mode'
    );
    const source = await browser.evaluate("document.querySelector('[data-testid=source-editor-textarea]').value");
    assert.ok(source.includes('```python'), 'fence language serialized');
    assert.ok(source.includes('title="demo.ts"'), 'fence title serialized');
    assert.ok(source.includes('{1}'), 'highlight marker serialized');
    assert.ok(source.includes('const b = 2;'), 'code content preserved');
    await browser.click('[data-testid=mode-edit]');
    await sleep(350);
  });

  await step('phase 4 tables: GFM limits disabled with explanation and column alignment applied', async () => {
    await focusVisualEnd();
    await key('Enter', 'Enter', 13);
    await sleep(150);
    const tablesBefore = await browser.evaluate("document.querySelectorAll('.ProseMirror table').length");
    await openInsertMenu();
    await browser.click('[data-testid=toolbar-table]');
    await browser.waitFor("!!document.querySelector('[data-testid=table-rows]')", 'table dialog');
    const tableHint = await browser.evaluate("document.querySelector('.ad-dialog-backdrop .ad-dialog')?.innerText || ''");
    assert.match(tableHint, /Merged cells, header columns and column widths cannot be stored in Markdown/);
    await browser.click('[data-testid=dialog-apply]');
    await browser.waitFor(
      `document.querySelectorAll('.ProseMirror table').length === ${tablesBefore + 1} && !document.querySelector('[data-testid=table-context-controls]')?.hidden`,
      'table inserted with contextual toolbar'
    );
    await sleep(200);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=table-merge-cells]').disabled"), true);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=table-split-cell]').disabled"), true);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=table-header-column-toggle]').disabled"), true);
    assert.match(await browser.evaluate("document.querySelector('[data-testid=table-merge-cells]').title"), /GitHub-flavored Markdown/);
    assert.match(
      await browser.evaluate("document.querySelector('[data-testid=table-context-controls]').innerText"),
      /GFM tables: header row \+ column alignment only/
    );
    await browser.click('[data-testid=table-align-center]');
    await sleep(300);
    // Alignment applies to the current column (header and body cells) and leaves other columns alone.
    const aligned = await browser.evaluate(`(() => {
      const tables = [...document.querySelectorAll('.ProseMirror table')];
      const last = tables[tables.length - 1];
      if (!last) return false;
      const rows = [...last.querySelectorAll('tr')];
      const centered = (cell) => /text-align:\\s*center/.test(cell?.getAttribute('style') || '');
      return rows.length >= 2 && rows.every((row) => centered(row.children[0])) && !centered(rows[0].children[1]);
    })()`);
    assert.ok(aligned, 'column alignment applied to the current column only');
    // Delete the temporary table.
    await browser.click('[data-testid=table-delete]');
    await browser.waitFor(`document.querySelectorAll('.ProseMirror table').length === ${tablesBefore}`, 'temporary table deleted');
    await sleep(200);
  });

  await step('phase 4 images: repository library, alignment, edit properties and replace dialog', async () => {
    await focusVisualEnd();
    await key('Enter', 'Enter', 13);
    await sleep(150);
    const imagesBefore = await browser.evaluate("document.querySelectorAll('.ProseMirror .ad-image').length");
    await openInsertMenu();
    await browser.click('[data-testid=toolbar-image]');
    await browser.waitFor("!!document.querySelector('[data-testid=image-tab-library]')", 'image dialog tabs');
    await browser.click('[data-testid=image-tab-library]');
    await browser.waitFor(
      "document.querySelectorAll('[data-testid=image-library-item]').length > 0",
      'repository image library loaded',
      30000
    );
    assert.match(
      await browser.evaluate("document.querySelector('[data-testid=image-library-status]').innerText"),
      /repository image/
    );
    await browser.evaluate("document.querySelector('[data-testid=image-library-item]').click()");
    await sleep(250);
    await browser.fill('[data-testid=image-alt]', 'Repository diagram');
    await browser.fill('[data-testid=image-caption]', 'Caption from library');
    await browser.fill('[data-testid=image-align]', 'center');
    await browser.click('[data-testid=dialog-apply]');
    await browser.waitFor(`document.querySelectorAll('.ProseMirror .ad-image').length === ${imagesBefore + 1}`, 'library image inserted');
    await sleep(350);
    const inserted = await browser.evaluate(`(() => {
      const list = [...document.querySelectorAll('.ProseMirror .ad-image')];
      const node = list[list.length - 1];
      const img = node.querySelector('img');
      return {
        align: node.getAttribute('data-align') || '',
        alt: img?.getAttribute('alt') || '',
        src: img?.getAttribute('src') || '',
        caption: node.querySelector('.ad-image-caption')?.textContent || '',
      };
    })()`);
    assert.equal(inserted.align, 'center');
    assert.equal(inserted.alt, 'Repository diagram');
    assert.ok(inserted.src && !inserted.src.startsWith('data:'));
    assert.equal(inserted.caption, 'Caption from library');

    // Edit image properties from the node view.
    await browser.evaluate("(() => { const buttons = document.querySelectorAll('[data-testid=image-edit]'); buttons[buttons.length - 1]?.click(); })()");
    await browser.waitFor("!!document.querySelector('[data-testid=image-src]')", 'image properties dialog');
    assert.match(await browser.evaluate("document.querySelector('.ad-dialog-backdrop .ad-dialog-title')?.innerText || ''"), /Image properties/);
    await browser.fill('[data-testid=image-caption]', 'Updated library caption');
    await browser.fill('[data-testid=image-align]', 'right');
    await browser.click('[data-testid=dialog-apply]');
    await browser.waitFor("!document.querySelector('[data-testid=image-src]')", 'image properties applied');
    await sleep(350);
    const edited = await browser.evaluate(`(() => {
      const list = [...document.querySelectorAll('.ProseMirror .ad-image')];
      const node = list[list.length - 1];
      return { align: node.getAttribute('data-align') || '', caption: node.querySelector('.ad-image-caption')?.textContent || '' };
    })()`);
    assert.equal(edited.align, 'right');
    assert.equal(edited.caption, 'Updated library caption');

    // Replace dialog opens for the node (the file replace workflow is shared with Phase 3).
    await browser.evaluate("(() => { const buttons = document.querySelectorAll('[data-testid=image-replace]'); buttons[buttons.length - 1]?.click(); })()");
    await browser.waitFor("!!document.querySelector('[data-testid=image-replace-file]')", 'replace image dialog');
    assert.match(await browser.evaluate("document.querySelector('.ad-dialog-backdrop .ad-dialog-title')?.innerText || ''"), /Replace image/);
    await browser.click('[data-testid=dialog-cancel]');
    await browser.waitFor("!document.querySelector('[data-testid=image-replace-file]')", 'replace dialog closed');

    // Remove the temporary library image again.
    await browser.evaluate("(() => { const buttons = document.querySelectorAll('[data-testid=image-remove]'); buttons[buttons.length - 1]?.click(); })()");
    await browser.waitFor(`document.querySelectorAll('.ProseMirror .ad-image').length === ${imagesBefore}`, 'temporary library image removed');
    await sleep(300);
  });

  await step('phase 4 frontmatter: YAML mode keeps unknown keys and rejects invalid YAML', async () => {
    await browser.click('[data-testid=frontmatter-mode-yaml]');
    await browser.waitFor("!!document.querySelector('[data-testid=frontmatter-yaml]') && !document.querySelector('[data-testid=frontmatter-yaml-panel]')?.hidden", 'YAML frontmatter panel');
    const originalYaml = await browser.evaluate("document.querySelector('[data-testid=frontmatter-yaml]').value");
    assert.match(originalYaml, /title:/);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=metadata-apply]').textContent"), 'Apply YAML');

    // Invalid YAML is rejected with an inline error and writes nothing.
    await browser.fill('[data-testid=frontmatter-yaml]', 'title: [unclosed\n');
    await browser.click('[data-testid=metadata-apply]');
    await browser.waitFor("!document.querySelector('[data-testid=metadata-error]')?.hidden", 'invalid YAML error');
    assert.ok((await browser.evaluate("document.querySelector('[data-testid=metadata-error]').innerText")).length > 0);

    // Unknown keys survive and appear in the preserved list.
    await browser.fill('[data-testid=frontmatter-yaml]', originalYaml.trimEnd() + '\ncustomNote: kept by e2e\n');
    await browser.click('[data-testid=metadata-apply]');
    await browser.waitFor("document.querySelector('[data-testid=metadata-error]')?.hidden === true", 'valid YAML applied');
    await sleep(250);
    assert.match(await browser.evaluate("document.querySelector('[data-testid=preserved-frontmatter]').innerText"), /customNote/);

    // Switch to the form and apply a description edit.
    await browser.click('[data-testid=frontmatter-mode-form]');
    await browser.waitFor("!document.querySelector('[data-testid=metadata-panel]')?.hidden", 'form panel visible');
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=metadata-title]').value"),
      await browser.evaluate("document.querySelector('[data-testid=page-title]').value")
    );
    await browser.fill('[data-testid=metadata-description]', 'Phase 4 e2e description.');
    await browser.click('[data-testid=metadata-apply]');
    await sleep(300);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dirty-indicator]').innerText"), 'Unsaved changes');
    await browser.screenshot(join(shots, '18-phase4-inspector.png'));
  });

  await step('phase 4 local drafts: autosave, remote-change warning, restore pending image, explicit discard', async () => {
    // More edits, including a staged (uncommitted) image that only exists in the draft.
    await browser.fill('[data-testid=page-title]', 'Blocks draft local title');
    await sleep(200);
    await focusVisualEnd();
    await key('Enter', 'Enter', 13);
    await sleep(150);
    const imagesBefore = await browser.evaluate("document.querySelectorAll('.ProseMirror .ad-image').length");
    await openInsertMenu();
    await browser.click('[data-testid=toolbar-image]');
    await browser.waitFor("!!document.querySelector('[data-testid=image-file]')", 'pending image dialog');
    await browser.setFileInput('[data-testid=image-file]', uploadPath);
    await sleep(400);
    await browser.fill('[data-testid=image-alt]', 'Draft staged image');
    await browser.click('[data-testid=dialog-apply]');
    await browser.waitFor(`document.querySelectorAll('.ProseMirror .ad-image').length === ${imagesBefore + 1}`, 'pending image inserted');
    await sleep(350);

    await browser.waitFor(
      "document.querySelector('[data-testid=draft-indicator]')?.textContent === 'Saved locally' && document.querySelector('[data-testid=inspector-draft-state]')?.textContent === 'Saved locally'",
      'autosave writes local draft',
      10000
    );
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=draft-indicator]')?.textContent"),
      'Saved locally'
    );
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=inspector-draft-state]')?.textContent"),
      'Saved locally'
    );
    const draftInfo = await browser.evaluate(`(() => {
      const keys = Object.keys(localStorage).filter((key) => key.startsWith('vw.docs.draft:'));
      if (!keys.length) return null;
      const parsed = JSON.parse(localStorage.getItem(keys[0]) || '{}');
      return { key: keys[0], keys, hasParagraph: String(parsed.content || '').includes('Source round-trip replaced'), pending: Array.isArray(parsed.pending) ? parsed.pending.length : 0, baseSha: parsed.baseSha || null };
    })()`);
    assert.ok(draftInfo && draftInfo.pending === 1, 'draft stores the staged pending image');
    assert.equal(draftInfo.hasParagraph, true);
    await browser.screenshot(join(shots, '19-phase4-draft-autosaved.png'));

    // Simulate another session changing GitHub while this tab holds the draft.
    const remoteText = fake.getFile(blocksPath).text.replace(/^title:.*$/m, 'title: Blocks remote after draft');
    fake.files.set(blocksPath, { content: remoteText, encoding: 'utf8' });

    // Closing the tab flushes the draft (beforeunload) and a new session loads the remote page.
    const acceptLeave = () => {
      browser.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    };
    browser.on('Page.javascriptDialogOpening', acceptLeave);
    await browser.goto(adminUrl);
    await browser.waitFor("!!document.querySelector('[data-testid=project-item][data-slug=voxelworld]')", 'projects after reload');
    await browser.click('[data-testid=project-item][data-slug=voxelworld]');
    await browser.waitFor("document.querySelectorAll('[data-testid=page-item]').length > 0", 'pages after reload');
    await browser.evaluate(
      "document.querySelector('[data-testid=page-item][data-path=\"src/content/docs/voxelworld/blocks.mdx\"]').click()"
    );
    await browser.waitFor("!!document.querySelector('[data-testid=page-title]')", 'editor after reload');
    await sleep(700);

    // The draft is never applied automatically; remote wins until the user chooses Restore.
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=page-title]').value"),
      'Blocks remote after draft',
      'draft is not auto-applied over the remote page'
    );
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dirty-indicator]').innerText"), 'Saved');
    await browser.waitFor("!!document.querySelector('[data-testid=draft-banner]')", 'draft recovery banner');
    assert.ok(
      await browser.evaluate("document.querySelector('[data-testid=draft-banner]').classList.contains('is-remote-changed')"),
      'remote changes called out on draft banner'
    );
    const bannerText = await browser.evaluate("document.querySelector('[data-testid=draft-banner]').innerText");
    assert.match(bannerText, /Remote changes detected/);
    assert.match(bannerText, /Compare & resolve/);
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=page-title]').value"),
      'Blocks remote after draft'
    );
    await browser.screenshot(join(shots, '20-phase4-draft-banner.png'));

    // Remote changed, so restoring opens the comparison view first. Resolve the
    // conflicting title line in favour of the local draft.
    await browser.click('[data-testid=draft-restore]');
    await browser.waitFor("!!document.querySelector('[data-testid=draft-conflict-dialog]')", 'draft conflict dialog');
    await browser.waitFor("!!document.querySelector('[data-testid=conflict-compare-grid]')", 'draft conflict comparison loaded');
    await browser.click('[data-testid=conflict-tab-merge]');
    await browser.waitFor("document.querySelectorAll('[data-testid=conflict-section]').length >= 1", 'conflict sections listed');
    await browser.click('[data-testid=conflict-keep-local-0]');
    await browser.waitFor("document.querySelector('[data-testid=conflict-apply-merge]')?.disabled === false", 'merge ready after choosing local');
    await browser.click('[data-testid=conflict-apply-merge]');
    await browser.waitFor("!document.querySelector('[data-testid=draft-conflict-dialog]')", 'draft conflict dialog closed');
    await browser.waitFor(
      "document.querySelector('[data-testid=page-title]')?.value === 'Blocks draft local title'",
      'draft restored explicitly'
    );
    await browser.waitFor("document.querySelector('[data-testid=dirty-indicator]').innerText === 'Unsaved changes'", 'restored draft marked dirty');
    await sleep(400);
    assert.ok(
      await browser.evaluate("document.querySelector('.ProseMirror')?.innerText.includes('Source round-trip replaced')"),
      'restored draft includes edited paragraph'
    );
    assert.ok(
      await browser.evaluate("[...document.querySelectorAll('.ProseMirror .ad-image img')].some((img) => (img.getAttribute('src') || '').startsWith('data:image/'))"),
      'restored draft includes pending staged image'
    );
    assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=draft-banner]')"), false, 'banner disappears after restore');
    await sleep(1100);
    await browser.screenshot(join(shots, '21-phase4-draft-restored.png'));

    // Explicit discard requires confirmation, removes the local draft and reloads GitHub.
    await browser.click('[data-testid=inspector-discard-draft]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'discard local changes confirmation');
    const discardText = await browser.evaluate("document.querySelector('[data-testid=dialog-confirm]')?.closest('.ad-dialog')?.innerText || ''");
    assert.match(discardText, /Discard local changes and reload/);
    assert.match(discardText, /local draft is removed/);
    await browser.click('[data-testid=dialog-confirm]');
    await browser.waitFor(
      "document.querySelector('[data-testid=page-title]')?.value === 'Blocks remote after draft'",
      'discard reloads latest remote page'
    );
    await browser.waitFor("document.querySelector('[data-testid=dirty-indicator]').innerText === 'Saved'", 'page clean after discard');
    await sleep(400);
    assert.equal(
      await browser.evaluate("Object.keys(localStorage).filter((key) => key.startsWith('vw.docs.draft:')).length"),
      0,
      'explicit discard removes the local draft'
    );
    assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=draft-banner]')"), false);
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=inspector-draft-state]')?.textContent"),
      'No local draft'
    );
  });

  /* ------------------------------------------------------------------
   * Phase 5: draft conflict resolution
   * ---------------------------------------------------------------- */
  const reopenBlocksAfterReload = async () => {
    await browser.goto(adminUrl);
    await browser.waitFor("!!document.querySelector('[data-testid=project-item][data-slug=voxelworld]')", 'projects after reload');
    await browser.click('[data-testid=project-item][data-slug=voxelworld]');
    await browser.waitFor("document.querySelectorAll('[data-testid=page-item]').length > 0", 'pages after reload');
    await browser.evaluate(
      "document.querySelector('[data-testid=page-item][data-path=\"src/content/docs/voxelworld/blocks.mdx\"]').click()"
    );
    await browser.waitFor("!!document.querySelector('[data-testid=page-title]')", 'editor after reload');
    await sleep(700);
  };
  const storedBlocksDraft = () =>
    browser.evaluate(`(() => {
      const keys = Object.keys(localStorage).filter((key) => key.startsWith('vw.docs.draft:'));
      for (const key of keys) {
        try {
          const parsed = JSON.parse(localStorage.getItem(key) || '{}');
          if (parsed.path === ${JSON.stringify(blocksPath)}) {
            return {
              content: String(parsed.content || ''),
              baseSha: parsed.baseSha || null,
              baseContent: typeof parsed.baseContent === 'string' ? parsed.baseContent : null,
              pending: Array.isArray(parsed.pending) ? parsed.pending.length : 0,
            };
          }
        } catch {}
      }
      return null;
    })()`);

  await step('phase 5 draft conflict: compatible local and remote edits auto-merge in the comparison view', async () => {
    await browser.fill('[data-testid=page-title]', 'Blocks phase5 clean local');
    await browser.waitFor(
      "document.querySelector('[data-testid=draft-indicator]')?.textContent === 'Saved locally'",
      'clean local draft autosaved',
      10000
    );
    const before = await storedBlocksDraft();
    assert.ok(before, 'local draft exists before conflict');
    assert.match(before.content, /title: Blocks phase5 clean local/);
    assert.ok(typeof before.baseContent === 'string' && before.baseContent.includes('Blocks remote after draft'), 'draft stores original base content');
    assert.ok(!before.baseContent.includes('Blocks phase5 clean local'), 'base content is the original remote source');

    const remoteClean = fake.getFile(blocksPath).text.trimEnd() + '\n\nRemote phase5 clean paragraph.\n';
    fake.files.set(blocksPath, { content: remoteClean, encoding: 'utf8' });
    await reopenBlocksAfterReload();
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=page-title]').value"), 'Blocks remote after draft', 'remote version loaded, draft not auto-applied');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dirty-indicator]').innerText"), 'Saved');
    await browser.waitFor("!!document.querySelector('[data-testid=draft-banner]')", 'remote-change draft banner');
    await browser.click('[data-testid=draft-restore]');
    await browser.waitFor("!!document.querySelector('[data-testid=draft-conflict-dialog]')", 'conflict dialog opened');
    await browser.waitFor("!!document.querySelector('[data-testid=conflict-compare-grid]')", 'three-way comparison rendered');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=conflict-status-pill]').textContent"), 'No conflicts');
    assert.equal(await browser.evaluate("document.querySelectorAll('[data-testid=conflict-pane-base]').length"), 1, 'base pane present');
    assert.ok(
      await browser.evaluate("[...document.querySelectorAll('[data-testid=conflict-pane-local] .ad-diff-line.is-added')].some((line) => /Blocks phase5 clean local/.test(line.textContent || ''))"),
      'local added title line highlighted'
    );
    assert.ok(
      await browser.evaluate("[...document.querySelectorAll('[data-testid=conflict-pane-remote] .ad-diff-line.is-added')].some((line) => /Remote phase5 clean paragraph/.test(line.textContent || ''))"),
      'remote added paragraph highlighted'
    );
    assert.ok(
      await browser.evaluate("document.querySelector('[data-testid=conflict-pane-base]').innerText.includes('Blocks remote after draft')"),
      'base pane shows original remote content'
    );
    const whileOpen = await storedBlocksDraft();
    assert.ok(whileOpen && whileOpen.content.includes('Blocks phase5 clean local'), 'draft preserved while resolving');
    await browser.screenshot(join(shots, '22-phase5-conflict-compare.png'));

    await browser.click('[data-testid=conflict-tab-merge]');
    await browser.waitFor("!!document.querySelector('[data-testid=conflict-clean-note]')", 'clean merge notice');
    const mergedValue = await browser.evaluate("document.querySelector('[data-testid=merge-result-textarea]').value");
    assert.match(mergedValue, /title: Blocks phase5 clean local/);
    assert.match(mergedValue, /Remote phase5 clean paragraph\./);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=conflict-apply-merge]').disabled"), false);
    await browser.screenshot(join(shots, '23-phase5-conflict-merge.png'));
    await browser.click('[data-testid=conflict-apply-merge]');
    await browser.waitFor("!document.querySelector('[data-testid=draft-conflict-dialog]')", 'merged draft applied');
    await browser.waitFor("document.querySelector('[data-testid=page-title]')?.value === 'Blocks phase5 clean local'", 'merged title in editor');
    await sleep(350);
    assert.ok(
      await browser.evaluate("document.querySelector('.ProseMirror')?.innerText.includes('Remote phase5 clean paragraph.')"),
      'merged remote paragraph in editor'
    );
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=dirty-indicator]').innerText"), 'Unsaved changes');
    assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=draft-banner]')"), false);
    const afterMerge = await storedBlocksDraft();
    assert.ok(afterMerge && afterMerge.content.includes('Remote phase5 clean paragraph.') && afterMerge.content.includes('Blocks phase5 clean local'), 'resolved content saved as local draft');
    assert.ok(afterMerge.baseContent && afterMerge.baseContent.includes('Remote phase5 clean paragraph.'), 'draft base updated to latest remote content');
    assert.equal(afterMerge.baseSha, fake.getFile(blocksPath).sha, 'draft base SHA matches latest remote blob');
  });

  await step('phase 5 draft conflict: overlapping edits, remote refresh during resolution, manual choice and explicit remote discard', async () => {
    await browser.fill('[data-testid=page-title]', 'Blocks phase5 overlap local');
    await browser.waitFor(
      "document.querySelector('[data-testid=draft-indicator]')?.textContent === 'Saved locally'",
      'overlap local draft saved',
      10000
    );
    const conflictDraft = await storedBlocksDraft();
    assert.ok(conflictDraft && conflictDraft.content.includes('Blocks phase5 overlap local'));
    assert.ok(conflictDraft.baseContent && conflictDraft.baseContent.includes('Remote phase5 clean paragraph.'));
    assert.ok(conflictDraft.baseContent.includes('Blocks remote after draft'));

    const remoteConflict =
      fake.getFile(blocksPath).text.replace(/^title:.*$/m, 'title: Blocks phase5 overlap remote').trimEnd() +
      '\n\nRemote phase5 second line.\n';
    fake.files.set(blocksPath, { content: remoteConflict, encoding: 'utf8' });
    await reopenBlocksAfterReload();
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=page-title]').value"), 'Blocks phase5 overlap remote');
    await browser.waitFor("!!document.querySelector('[data-testid=draft-banner]')", 'overlap draft banner');
    await browser.click('[data-testid=draft-restore]');
    await browser.waitFor("!!document.querySelector('[data-testid=conflict-compare-grid]')", 'overlap comparison rendered');
    assert.match(await browser.evaluate("document.querySelector('[data-testid=conflict-status-pill]').textContent"), /1 conflict/);
    assert.ok(
      await browser.evaluate("[...document.querySelectorAll('[data-testid=conflict-pane-local] .ad-diff-line.is-added')].some((line) => /overlap local/.test(line.textContent || ''))"),
      'local overlapping title change highlighted'
    );
    assert.ok(
      await browser.evaluate("[...document.querySelectorAll('[data-testid=conflict-pane-remote] .ad-diff-line.is-added')].some((line) => /overlap remote|second line/.test(line.textContent || ''))"),
      'remote overlapping and added changes highlighted'
    );

    await browser.click('[data-testid=conflict-tab-merge]');
    await browser.waitFor("document.querySelectorAll('[data-testid=conflict-section]').length === 1", 'one conflicting section listed');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=conflict-apply-merge]').disabled"), true, 'apply blocked while conflict unresolved');
    assert.match(await browser.evaluate("document.querySelector('[data-testid=conflict-resolved-count]').textContent"), /1 of 1 still unresolved/);

    // Remote changes again while the comparison is open: applying must refresh, not overwrite stale data.
    const remoteAgain = remoteConflict.trimEnd() + '\n\nRemote phase5 third line.\n';
    fake.files.set(blocksPath, { content: remoteAgain, encoding: 'utf8' });
    await browser.click('[data-testid=conflict-keep-local-0]');
    await browser.waitFor("document.querySelector('[data-testid=conflict-apply-merge]').disabled === false", 'choice enables apply');
    await browser.click('[data-testid=conflict-apply-merge]');
    await browser.waitFor("!document.querySelector('[data-testid=conflict-notice]')?.hidden", 'remote refresh notice shown');
    assert.match(await browser.evaluate("document.querySelector('[data-testid=conflict-notice]').textContent"), /GitHub changed again/);
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=draft-conflict-dialog]')"), 'dialog stays open after remote refresh');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=page-title]').value"), 'Blocks phase5 overlap remote', 'nothing applied before re-resolution');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=conflict-apply-merge]').disabled"), true, 'choices reset after refresh');
    assert.ok(
      await browser.evaluate("[...document.querySelectorAll('[data-testid=conflict-pane-remote] .ad-diff-line.is-added')].some((line) => /third line/.test(line.textContent || ''))"),
      'refreshed remote pane includes the newest remote line'
    );
    const afterRefresh = await storedBlocksDraft();
    assert.ok(afterRefresh && afterRefresh.content.includes('Blocks phase5 overlap local'), 'original draft preserved through refresh');
    await browser.screenshot(join(shots, '24-phase5-conflict-refreshed.png'));

    await browser.click('[data-testid=conflict-keep-local-0]');
    await browser.waitFor("document.querySelector('[data-testid=conflict-apply-merge]').disabled === false", 're-resolved apply enabled');
    await browser.click('[data-testid=conflict-apply-merge]');
    await browser.waitFor("!document.querySelector('[data-testid=draft-conflict-dialog]')", 're-resolved merge applied');
    await browser.waitFor("document.querySelector('[data-testid=page-title]')?.value === 'Blocks phase5 overlap local'", 'local choice applied after refresh');
    await sleep(350);
    assert.ok(
      await browser.evaluate("document.querySelector('.ProseMirror')?.innerText.includes('Remote phase5 second line.') && document.querySelector('.ProseMirror')?.innerText.includes('Remote phase5 third line.')"),
      'remote-only lines preserved around the conflicting title'
    );

    // Cancel keeps the local draft; explicitly choosing the remote version discards it after confirmation.
    await browser.fill('[data-testid=page-title]', 'Blocks phase5 remote-discard local');
    await browser.waitFor(
      "document.querySelector('[data-testid=draft-indicator]')?.textContent === 'Saved locally'",
      'discard-test draft saved',
      10000
    );
    const remoteFinal = fake.getFile(blocksPath).text.trimEnd() + '\n\nRemote phase5 final line.\n';
    fake.files.set(blocksPath, { content: remoteFinal, encoding: 'utf8' });
    await reopenBlocksAfterReload();
    const remoteTitle = (fake.getFile(blocksPath).text.match(/^title: (.*)$/m) || [])[1] || '';
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=page-title]').value"), remoteTitle);
    await browser.waitFor("!!document.querySelector('[data-testid=draft-banner]')", 'discard-test draft banner');
    await browser.click('[data-testid=draft-restore]');
    await browser.waitFor("!!document.querySelector('[data-testid=conflict-compare-grid]')", 'discard-test comparison rendered');
    await browser.click('[data-testid=conflict-cancel]');
    await browser.waitFor("!document.querySelector('[data-testid=draft-conflict-dialog]')", 'conflict cancel closes dialog');
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=draft-banner]')"), 'banner stays after cancel');
    const cancelled = await storedBlocksDraft();
    assert.ok(cancelled && cancelled.content.includes('Blocks phase5 remote-discard local'), 'draft preserved after cancel');
    await browser.click('[data-testid=draft-restore]');
    await browser.waitFor("!!document.querySelector('[data-testid=conflict-compare-grid]')", 'comparison reopened');
    await browser.click('[data-testid=conflict-use-remote]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'use remote confirmation');
    const confirmText = await browser.evaluate("document.querySelector('[data-testid=dialog-confirm]')?.closest('.ad-dialog')?.innerText || ''");
    assert.match(confirmText, /Use latest GitHub version/);
    await browser.click('[data-testid=dialog-confirm]');
    await browser.waitFor("!document.querySelector('[data-testid=draft-conflict-dialog]')", 'use remote closes conflict dialog');
    await browser.waitFor("document.querySelector('[data-testid=dirty-indicator]').innerText === 'Saved'", 'remote version clean after discard');
    await sleep(350);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=page-title]').value"), remoteTitle);
    assert.ok(
      await browser.evaluate("document.querySelector('.ProseMirror')?.innerText.includes('Remote phase5 final line.')"),
      'latest remote content loaded into the editor'
    );
    assert.equal(await storedBlocksDraft(), null, 'local draft removed after explicit use remote');
    assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=draft-banner]')"), false);
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=inspector-draft-state]')?.textContent"), 'Using remote version');
  });

  /* ------------------------------------------------------------------
   * Phases 6–16: Documentation Studio
   * ---------------------------------------------------------------- */
  const setSelect = async (selector, value) => {
    await browser.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('missing select ' + ${JSON.stringify(selector)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  };
  const pngTransparent = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const pngRed = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==';
  const historyImagePath = 'src/content/docs/voxelworld/images/history-demo.png';
  const seededDeletedPath = 'src/content/docs/voxelworld/guides/e2e-deleted.mdx';

  await step('studio history: seed fixtures, compare/restore a revision, recover deleted page and restore an asset', async () => {
    const contentsUrl = (path) => 'https://api.github.com/repos/' + REPO + '/contents/' + path;
    const firstImage = await fake.handle(
      'PUT',
      contentsUrl(historyImagePath),
      JSON.stringify({ message: 'docs: add history demo image', content: pngTransparent, branch: BRANCH })
    );
    assert.equal(firstImage.status, 200);
    const secondImage = await fake.handle(
      'PUT',
      contentsUrl(historyImagePath),
      JSON.stringify({
        message: 'docs: update history demo image',
        content: pngRed,
        sha: JSON.parse(firstImage.body).content.sha,
        branch: BRANCH,
      })
    );
    assert.equal(secondImage.status, 200);
    const deletedDocContent = '---\ntitle: Deleted E2E doc\ndescription: Recovery target.\n---\n\n## Recoverable\n\nDeleted body.\n';
    const addedDoc = await fake.handle(
      'PUT',
      contentsUrl(seededDeletedPath),
      JSON.stringify({
        message: 'docs: add page for recovery',
        content: Buffer.from(deletedDocContent, 'utf8').toString('base64'),
        branch: BRANCH,
      })
    );
    assert.equal(addedDoc.status, 200);
    const removedDoc = await fake.handle(
      'DELETE',
      contentsUrl(seededDeletedPath),
      JSON.stringify({
        message: 'docs: remove page for recovery',
        sha: JSON.parse(addedDoc.body).content.sha,
        branch: BRANCH,
      })
    );
    assert.equal(removedDoc.status, 200);
    assert.equal(fake.files.has(seededDeletedPath), false);

    // Open History from the editor's page-history action; it should focus the open page.
    await browser.click('[data-testid=page-history]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-history]')", 'history module opened from editor');
    await browser.waitFor("document.querySelectorAll('[data-testid=history-revision-item]').length >= 2", 'page revisions listed', 30000);
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=history-page-select]')?.value"),
      blocksPath,
      'history preselects the editor page'
    );
    await browser.waitFor("!!document.querySelector('[data-testid=history-diff-stats]')", 'history comparison rendered', 30000);
    await browser.click('[data-testid=history-diff-view-unified]');
    await browser.waitFor("!!document.querySelector('[data-testid=history-diff-unified]')", 'unified diff view');
    await browser.click('[data-testid=history-diff-view-side]');
    await browser.waitFor("!!document.querySelector('[data-testid=history-diff-side]')", 'side-by-side diff view');

    const olderSha = await browser.evaluate("(() => { const base = document.querySelector('[data-testid^=history-base-][aria-pressed=true]'); return base ? base.getAttribute('data-testid').slice('history-base-'.length) : null; })()");
    assert.ok(olderSha, 'an older base revision is selected by default');
    await browser.click('[data-testid=history-target-' + olderSha + ']');
    await browser.waitFor("document.querySelector('[data-testid=history-restore-button]')?.disabled === false", 'restore enabled for older revision', 15000);
    const commitsBeforeRestore = fake.commits.length;
    await browser.click('[data-testid=history-restore-button]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'restore confirmation dialog');
    const restoreDialogText = await browser.evaluate("document.querySelector('.ad-dialog')?.innerText || ''");
    assert.match(restoreDialogText, /Git history is preserved and no force-push/);
    await browser.click('[data-testid=dialog-confirm]');
    await browser.waitFor(
      "document.querySelector('[data-testid=history-restore-status]')?.innerText.includes('Revision restored')",
      'restore success status',
      30000
    );
    await waitUntil(() => fake.commits.length > commitsBeforeRestore + 1, 'restore commit plus activity record');
    assert.ok(fake.commits.some((commit) => /^docs: restore /.test(commit.message)), 'restore commit message recorded');
    assert.ok(fake.getFile(blocksPath).text.includes('title: "Blocks and the catalog"') || fake.getFile(blocksPath).text.includes('title: Blocks and the catalog'), 'page content restored from older revision');

    // Deleted documents: bounded scan finds the seeded deletion, preview and recover it as a new page.
    await browser.click('[data-testid=history-tab-deleted]');
    await browser.waitFor("!!document.querySelector('[data-testid=history-scan-deleted-empty]') || !!document.querySelector('[data-testid=history-scan-deleted]')", 'deleted scan action');
    await browser.evaluate("(document.querySelector('[data-testid=history-scan-deleted-empty]') || document.querySelector('[data-testid=history-scan-deleted]')).click()");
    await browser.waitFor("!!document.querySelector('[data-testid=history-deleted-list]')", 'deleted documents listed', 30000);
    const deletedPresent = await browser.evaluate(`!!document.querySelector('[data-testid=history-deleted-item][data-path="${seededDeletedPath}"]')`);
    assert.ok(deletedPresent, 'seeded deleted page appears in scan');
    await browser.evaluate(`document.querySelector('[data-testid=history-deleted-item][data-path="${seededDeletedPath}"] [data-testid=history-deleted-select]').click()`);
    await browser.waitFor("!!document.querySelector('[data-testid=history-recovery-submit]')", 'recovery form loaded', 30000);
    await browser.fill('[data-testid=history-recovery-message]', 'docs: recover seeded e2e document');
    const commitsBeforeRecovery = fake.commits.length;
    await browser.click('[data-testid=history-recovery-submit]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'recovery confirmation dialog');
    await browser.click('[data-testid=dialog-confirm]');
    await browser.waitFor("!!document.querySelector('[data-testid=history-open-recovered]')", 'recovery success action', 30000);
    await waitUntil(() => fake.commits.length > commitsBeforeRecovery + 1, 'recovery commit plus activity record');
    const recoveredEntries = [...fake.files.keys()].filter((key) => key.includes('e2e-deleted') && String(fake.getFile(key)?.text || '').includes('Deleted body'));
    assert.ok(recoveredEntries.length >= 1, 'recovered page exists in repository');
    assert.ok(fake.commits.some((commit) => commit.message === 'docs: recover seeded e2e document'), 'custom recovery commit message used');

    // Asset history: preview an older revision and restore it as a new commit.
    await browser.click('[data-testid=history-tab-assets]');
    await browser.waitFor("!!document.querySelector('[data-testid=history-asset-select]')", 'asset history selector');
    await setSelect('[data-testid=history-asset-select]', historyImagePath);
    await browser.waitFor("document.querySelectorAll('[data-testid=history-asset-revision-item]').length >= 2", 'asset revisions listed', 30000);
    const assetOlderSha = await browser.evaluate("document.querySelectorAll('[data-testid=history-asset-revision-item]')[1]?.dataset.sha || ''");
    assert.ok(assetOlderSha);
    await browser.click('[data-testid=history-asset-view-' + assetOlderSha + ']');
    await browser.waitFor("!!document.querySelector('[data-testid=history-asset-image]')", 'historical asset preview', 30000);
    const imgSrc = await browser.evaluate("document.querySelector('[data-testid=history-asset-image]')?.getAttribute('src') || ''");
    assert.ok(imgSrc.startsWith('data:image/png;base64,'), 'asset preview uses a data URL');
    await browser.waitFor("document.querySelector('[data-testid=history-asset-restore-button]')?.disabled === false", 'asset restore enabled');
    const commitsBeforeAssetRestore = fake.commits.length;
    await browser.click('[data-testid=history-asset-restore-button]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'asset restore confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await browser.waitFor(
      "document.querySelector('[data-testid=history-asset-restore-status]')?.innerText.includes('Asset restored')",
      'asset restore success',
      30000
    );
    await waitUntil(() => fake.commits.length > commitsBeforeAssetRestore, 'asset restore committed');
    assert.ok(fake.commits.some((commit) => /restore.*history-demo\.png/i.test(commit.message)));
    await browser.screenshot(join(shots, '25-studio-history.png'));
  });

  await step('studio phases 6-16: seed platform fixtures, command palette, overview and global search', async () => {
    const headNow = fake.getHeadSha();
    fake.user = { login: 'e2e-user', name: 'E2E User' };
    fake.workflows = [
      { id: 10, name: 'Deploy site', path: '.github/workflows/deploy.yml', state: 'active', html_url: 'https://github.com/' + REPO + '/actions/workflows/deploy.yml' },
      { id: 30, name: 'Preview build', path: '.github/workflows/preview.yml', state: 'active', html_url: 'https://github.com/' + REPO + '/actions/workflows/preview.yml' },
      { id: 40, name: 'CMS automation', path: '.github/workflows/cms-automation.yml', state: 'active', html_url: 'https://github.com/' + REPO + '/actions/workflows/cms-automation.yml' },
    ];
    fake.workflowRuns = [
      {
        id: 700,
        name: 'Deploy site',
        workflow_id: 10,
        run_number: 42,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        head_branch: BRANCH,
        head_sha: headNow,
        html_url: 'https://github.com/' + REPO + '/actions/runs/700',
        created_at: '2026-12-18T09:00:00Z',
        updated_at: '2026-12-18T09:02:00Z',
        display_title: 'Deploy main',
      },
      {
        id: 701,
        name: 'Preview build',
        workflow_id: 30,
        run_number: 7,
        event: 'pull_request',
        status: 'completed',
        conclusion: 'success',
        head_branch: 'docs/preview-e2e',
        head_sha: 'preview-head-sha',
        html_url: 'https://github.com/' + REPO + '/actions/runs/701',
        created_at: '2026-12-17T10:00:00Z',
        updated_at: '2026-12-17T10:01:00Z',
        display_title: 'Preview e2e',
      },
      {
        id: 702,
        name: 'Deploy site',
        workflow_id: 10,
        run_number: 41,
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        head_branch: BRANCH,
        head_sha: 'older-main-sha',
        html_url: 'https://github.com/' + REPO + '/actions/runs/702',
        created_at: '2026-12-16T09:00:00Z',
        updated_at: '2026-12-16T09:01:00Z',
        display_title: 'Older deploy',
      },
    ];
    fake.workflowJobs = new Map([
      [
        700,
        [
          {
            id: 7001,
            name: 'build',
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-12-18T09:00:00Z',
            completed_at: '2026-12-18T09:02:00Z',
            html_url: 'https://github.com/' + REPO + '/actions/runs/700/job/7001',
            steps: [{ number: 1, name: 'Build site', status: 'completed', conclusion: 'success' }],
          },
        ],
      ],
    ]);
    fake.deployments = [
      {
        id: 501,
        environment: 'github-pages',
        ref: BRANCH,
        sha: headNow,
        creator: { login: 'e2e-user' },
        created_at: '2026-12-18T09:00:00Z',
        updated_at: '2026-12-18T09:02:00Z',
        description: 'Pages deployment',
      },
    ];
    fake.deploymentStatuses = new Map([
      [
        501,
        [
          {
            id: 5011,
            state: 'success',
            description: 'Deployed',
            environment_url: 'https://itsselinasoon.github.io/project-documentation/',
            created_at: '2026-12-18T09:02:00Z',
            updated_at: '2026-12-18T09:02:00Z',
          },
        ],
      ],
    ]);
    fake.pages = {
      html_url: 'https://itsselinasoon.github.io/project-documentation/',
      status: 'built',
      cname: '',
      build_type: 'workflow',
      source: { branch: BRANCH, path: '/' },
    };
    fake.pagesBuild = {
      status: 'built',
      error: { message: '' },
      commit: headNow,
      created_at: '2026-12-18T09:00:00Z',
      updated_at: '2026-12-18T09:02:00Z',
      duration: 120,
      url: 'https://github.com/' + REPO + '/actions/runs/700',
    };
    fake.pullRequests = [
      {
        number: 9,
        title: 'Docs preview E2E',
        state: 'open',
        head: { ref: 'docs/preview-e2e', sha: 'preview-head-sha' },
        html_url: 'https://github.com/' + REPO + '/pull/9',
        created_at: '2026-12-17T10:00:00Z',
        updated_at: '2026-12-17T10:01:00Z',
        draft: false,
        user: { login: 'e2e-user' },
        body: 'Preview build',
      },
    ];

    // The editor is clean and open: Ctrl/Cmd+K opens the command palette globally.
    await key('k', 'KeyK', 75, 2);
    await browser.waitFor("!!document.querySelector('[data-testid=command-palette-input]')", 'command palette opened with Ctrl+K');
    await browser.fill('[data-testid=command-palette-input]', 'overview');
    await browser.waitFor("!!document.querySelector('[data-testid=command-item-studio-overview]')", 'palette filters commands');
    await browser.click('[data-testid=command-item-studio-overview]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-overview]')", 'studio overview opened from palette', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=overview-stats]')", 'overview stats loaded', 30000);
    const overviewStats = await browser.evaluate("document.querySelector('[data-testid=overview-stats]').innerText");
    assert.match(overviewStats, /Pages/);
    assert.match(overviewStats, /Words/);
    await browser.waitFor(
      "document.querySelector('[data-testid=overview-publishing]')?.innerText.includes('Deploy site')",
      'overview shows real seeded workflow run',
      30000
    );

    // Global search: Ctrl/Cmd+Shift+F, filters, result selection and Escape close.
    await key('F', 'KeyF', 70, 10);
    await browser.waitFor("!!document.querySelector('[data-testid=global-search-input]')", 'global search overlay opened');
    await browser.fill('[data-testid=global-search-input]', 'blocks');
    await browser.waitFor("document.querySelectorAll('[data-testid=search-result]').length > 0", 'global search results rendered', 30000);
    await setSelect('[data-testid=global-search-kind]', 'page');
    await browser.waitFor(
      "document.querySelectorAll('[data-testid=search-result]').length > 0 && [...document.querySelectorAll('[data-testid=search-result]')].every((row) => row.getAttribute('data-search-kind') === 'page')",
      'global search kind filter applied'
    );
    const firstResultPath = await browser.evaluate("document.querySelector('[data-testid=search-result]')?.getAttribute('data-search-path') || ''");
    assert.ok(firstResultPath.endsWith('.mdx') || firstResultPath.endsWith('.md'), 'global search result is a page');
    await key('Escape', 'Escape', 27);
    await browser.waitFor("!document.querySelector('[data-testid=command-center]')", 'global search closed with Escape');
    await browser.screenshot(join(shots, '26-studio-overview.png'));
  });

  await step('phase 16 workspace preferences, shortcut help and dashboard widget visibility', async () => {
    await browser.click('[data-testid=studio-tab-preferences]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-preferences]')", 'preferences module opened', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=preferences-appearance]')", 'preferences appearance panel loaded', 30000);
    await setSelect('[data-testid=preferences-density]', 'compact');
    await browser.waitFor("document.documentElement.dataset.density === 'compact'", 'density preference applied');
    await setSelect('[data-testid=preferences-default-mode]', 'source');
    await browser.waitFor("JSON.parse(localStorage.getItem('vw.docs.workspace-prefs') || '{}').defaultEditorMode === 'source'", 'default editor mode persisted');
    await browser.click('[data-testid=widget-toggle-analytics]');
    await browser.waitFor("(JSON.parse(localStorage.getItem('vw.docs.workspace-prefs') || '{}').hiddenWidgets || []).includes('analytics')", 'analytics widget hidden');
    await browser.click('[data-testid=widget-down-publishing]');
    await browser.waitFor("(() => { const prefs = JSON.parse(localStorage.getItem('vw.docs.workspace-prefs') || '{}'); return Array.isArray(prefs.dashboardWidgets) && prefs.dashboardWidgets[0] !== 'publishing'; })()", 'widget order persisted');
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=preferences-shortcuts]')"));

    // Dashboard honours hidden widgets and order, and the refactored dashboard still renders real cards.
    await browser.click('[data-testid=dashboard-open]');
    await browser.waitFor("!!document.querySelector('[data-testid=dashboard]')", 'dashboard opened from Studio');
    await browser.waitFor("!!document.querySelector('[data-testid=dashboard-widgets]')", 'dashboard widgets rendered');
    assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=dashboard-analytics]')"), false, 'hidden analytics widget is omitted');
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=dashboard-publishing]')"), 'visible publishing widget remains');
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=dashboard-health]')"), 'visible health widget remains');
    await browser.waitFor("!!document.querySelector('[data-testid=dashboard-reviews]')", 'reviews widget renders async data host');
    await browser.waitFor("!document.querySelector('[data-testid=dashboard-reviews-loading]')", 'reviews widget resolved', 15000);
    await browser.click('[data-testid=dashboard-project][data-slug=voxelworld]');
    await browser.waitFor("!!document.querySelector('[data-testid=project-studio]')", 'project home after dashboard');
    await browser.click('[data-testid=project-studio]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-overview]')", 'studio reopened from project home', 30000);

    // Global shortcut help via "?" when not typing in a field.
    await key('?', 'Slash', 191, 8);
    await browser.waitFor("!!document.querySelector('[data-testid=shortcuts-dialog]')", 'shortcut dialog opened with ?');
    const shortcutRef = await browser.evaluate("document.querySelector('[data-testid=shortcuts-dialog]')?.innerText || ''");
    assert.match(shortcutRef, /Ctrl\/Cmd \+ K/);
    assert.match(shortcutRef, /Ctrl\/Cmd \+ Shift \+ F/);
    await browser.click('[data-testid=shortcuts-close]');
    await browser.waitFor("!document.querySelector('[data-testid=shortcuts-dialog]')", 'shortcut dialog closed');
    await browser.screenshot(join(shots, '26b-studio-preferences.png'));
  });

  await step('studio publishing: real runs/jobs, deploy dispatch, preview PR creation and schedule queue', async () => {
    await browser.click('[data-testid=studio-tab-publishing]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-publishing]')", 'publishing module opened', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=publishing-state]')", 'publishing state derived', 30000);
    const stateText = await browser.evaluate("document.querySelector('[data-testid=publishing-state]').innerText");
    assert.ok(stateText.length > 0);
    await browser.waitFor(
      "document.querySelector('[data-testid=publishing-history]')?.innerText.includes('Deploy site') || document.querySelector('[data-testid=publishing-history]')?.innerText.includes('github-pages')",
      'publishing history shows real seeded deployment/run',
      30000
    );

    await browser.click('[data-testid=publishing-tab-runs]');
    await browser.waitFor("document.querySelectorAll('[data-testid=workflow-run-item]').length >= 2", 'workflow runs listed', 30000);
    const runsText = await browser.evaluate("document.querySelector('[data-testid=workflow-runs-list]')?.innerText || ''");
    assert.match(runsText, /Deploy site/);
    assert.match(runsText, /Preview build/);

    // Expand the successful deploy run to load real jobs/steps.
    await browser.evaluate("(() => { const row = [...document.querySelectorAll('[data-testid=workflow-run-item]')].find((item) => /Deploy site/.test(item.innerText) && /success/i.test(item.innerText)); (row?.querySelector('[data-testid=workflow-run-detail], button') || row)?.click(); })()");
    await browser.waitFor("document.querySelector('[data-testid=workflow-run-jobs]')?.innerText.includes('build')", 'workflow job details loaded', 30000);
    const dispatchBefore = fake.workflowDispatches.length;
    await browser.click('[data-testid=workflow-dispatch-deploy]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'deploy dispatch confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => fake.workflowDispatches.length > dispatchBefore, 'deploy workflow dispatch recorded');
    assert.equal(fake.workflowDispatches[fake.workflowDispatches.length - 1].workflowId, 10);
    assert.equal(fake.workflowDispatches[fake.workflowDispatches.length - 1].ref, BRANCH);
    // Wait for the dispatch handler's reload to finish before editing the next tab's form.
    await browser.waitFor(
      "document.querySelector('[data-testid=workflow-runs-notice]')?.innerText.includes('Workflow dispatched')",
      'deploy dispatch finished refreshing runs',
      30000
    );

    // Preview pull requests: real list + creating a preview branch/PR.
    await browser.click('[data-testid=publishing-tab-previews]');
    await browser.waitFor("document.querySelectorAll('[data-testid=preview-pr-item]').length >= 1", 'preview PRs listed', 30000);
    assert.match(await browser.evaluate("document.querySelector('[data-testid=preview-pr-list]')?.innerText || ''"), /Docs preview E2E/);
    await browser.fill('[data-testid=preview-pr-title]', 'Preview from E2E');
    await browser.fill('[data-testid=preview-pr-branch]', 'e2e-preview-created');
    const prsBefore = fake.pullRequests.length;
    await browser.click('[data-testid=preview-pr-create]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'preview PR confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => fake.pullRequests.length > prsBefore, 'preview pull request created');
    assert.equal(fake.pullRequests[0].title, 'Preview from E2E');
    assert.equal(fake.pullRequests[0].head.ref, 'e2e-preview-created');
    await browser.waitFor(
      "document.querySelector('[data-testid=preview-pr-list]')?.innerText.includes('Preview from E2E')",
      'preview PR creation finished refreshing list',
      30000
    );

    // Scheduled publishing: queue an update with the page's current blob SHA.
    await browser.click('[data-testid=publishing-tab-schedule]');
    await browser.waitFor("!!document.querySelector('[data-testid=schedule-page]')", 'schedule form loaded', 30000);
    const schedulePath = 'src/content/docs/voxelworld/guides/concepts.mdx';
    await setSelect('[data-testid=schedule-page]', schedulePath);
    await browser.fill('[data-testid=schedule-content]', '---\ntitle: Concepts scheduled\ndescription: Scheduled via e2e.\n---\n\n## Scheduled\n\nQueued body.\n');
    await browser.fill('[data-testid=schedule-message]', 'docs: scheduled e2e concepts update');
    await browser.click('[data-testid=schedule-save]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'schedule confirmation');
    const scheduleConfirm = await browser.evaluate("document.querySelector('.ad-dialog')?.innerText || ''");
    assert.match(scheduleConfirm, /scheduled-publish\.yml|expected/i);
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/schedule.json');
      if (!file) return false;
      try {
        return JSON.parse(file.text).entries.some((entry) => entry.path === schedulePath && entry.expectedSha);
      } catch {
        return false;
      }
    }, 'schedule entry queued with expectedSha');
    await browser.waitFor("document.querySelector('[data-testid=schedule-list]')?.innerText.includes('concepts.mdx')", 'schedule list shows queued entry', 30000);
    const queued = JSON.parse(fake.getFile('.docs-cms/schedule.json').text).entries;
    assert.equal(queued[0].message, 'docs: scheduled e2e concepts update');
    await browser.screenshot(join(shots, '27-studio-publishing.png'));
  });

  await step('studio content: templates, snippets, reusable blocks, folders and page from template', async () => {
    await browser.click('[data-testid=studio-tab-content]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-content]')", 'content module opened', 30000);
    await browser.waitFor("document.querySelectorAll('[data-testid=template-item]').length > 0", 'templates listed', 30000);
    const builtinCount = await browser.evaluate("document.querySelectorAll('[data-testid=template-item]').length");
    assert.ok(builtinCount >= 5, 'builtin templates are visible');
    await browser.click('[data-testid=template-new]');
    await browser.waitFor("!!document.querySelector('[data-testid=template-form]')", 'template form opened');
    await browser.fill('[data-testid=template-name]', 'E2E Callout Template');
    await browser.fill('[data-testid=template-description]', 'Created by the end-to-end test.');
    await browser.fill('[data-testid=template-category]', 'E2E');
    await browser.fill('[data-testid=template-body]', '## Overview\n\nTemplate body created by e2e.\n');
    await browser.click('[data-testid=template-save]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/templates.json');
      return Boolean(file && /E2E Callout Template/.test(file.text));
    }, 'custom template committed');
    const templatesFile = JSON.parse(fake.getFile('.docs-cms/templates.json').text);
    assert.equal(templatesFile.templates.length, 1);
    // Wait for the save handler's refresh to re-render before switching tabs, so the next form isn't replaced mid-edit.
    await browser.waitFor(
      "[...document.querySelectorAll('[data-testid=template-page-template] option')].some((option) => /E2E Callout Template/.test(option.textContent || ''))",
      'template library refreshed with the custom template',
      30000
    );

    // Snippets tab: create a snippet.
    await browser.click('[data-testid=content-tab-snippets]');
    await browser.waitFor("!!document.querySelector('[data-testid=snippet-new]')", 'snippets tab loaded', 30000);
    await browser.click('[data-testid=snippet-new]');
    await browser.waitFor("!!document.querySelector('[data-testid=snippet-form]')", 'snippet form opened');
    await browser.fill('[data-testid=snippet-name]', 'E2E Note Snippet');
    await browser.fill('[data-testid=snippet-description]', 'Snippet saved by e2e.');
    await browser.fill('[data-testid=snippet-category]', 'E2E');
    await browser.fill('[data-testid=snippet-language]', 'markdown');
    await browser.fill('[data-testid=snippet-tags]', 'e2e, note');
    await browser.fill('[data-testid=snippet-content]', '> [!NOTE]\n> Snippet body from e2e.');
    await browser.click('[data-testid=snippet-save]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/snippets.json');
      return Boolean(file && /E2E Note Snippet/.test(file.text));
    }, 'snippet committed');
    await browser.waitFor("!!document.querySelector('[data-testid=snippet-item]')", 'snippet listed', 30000);

    // Blocks tab: create a synchronized block and check its reference markup.
    await browser.click('[data-testid=content-tab-blocks]');
    await browser.waitFor("!!document.querySelector('[data-testid=block-new]')", 'blocks tab loaded', 30000);
    await browser.click('[data-testid=block-new]');
    await browser.waitFor("!!document.querySelector('[data-testid=block-form]')", 'block form opened');
    await browser.fill('[data-testid=block-id]', 'e2e-note');
    await browser.fill('[data-testid=block-name]', 'E2E Shared Note');
    await browser.fill('[data-testid=block-description]', 'Shared block created by e2e.');
    await browser.fill('[data-testid=block-content]', '**Shared E2E note** for build expansion.');
    await browser.click('[data-testid=block-save]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/blocks.json');
      return Boolean(file && /e2e-note/.test(file.text));
    }, 'reusable block committed');
    await browser.waitFor("document.querySelector('[data-testid=block-list]')?.innerText.includes('e2e-note')", 'block listed', 30000);
    const blockMarkup = await browser.evaluate("document.querySelector('[data-testid=block-reference-markup]')?.innerText || ''");
    assert.ok(blockMarkup.includes('data-shared-block="e2e-note"'), 'synchronized marker shown for build expansion');

    // Folders tab: folder metadata list renders real folders.
    await browser.click('[data-testid=content-tab-folders]');
    await browser.waitFor("!!document.querySelector('[data-testid=folder-list]')", 'folder tab loaded', 30000);
    const folderText = await browser.evaluate("document.querySelector('[data-testid=folder-list]').innerText");
    assert.match(folderText, /guides/);

    // Create a page from the custom template (guarded commit).
    await browser.click('[data-testid=content-tab-templates]');
    await browser.waitFor("!!document.querySelector('[data-testid=template-page-form]')", 'template page form visible');
    const templateOptions = await browser.evaluate("[...document.querySelectorAll('[data-testid=template-page-template] option')].map((option) => ({ value: option.value, text: option.textContent || '' }))");
    const customTemplate = templateOptions.find((option) => /E2E Callout Template/.test(option.text));
    assert.ok(customTemplate, 'custom template appears in create-page selector');
    await browser.fill('[data-testid=template-page-title]', 'E2E Templated Page');
    await browser.fill('[data-testid=template-page-folder]', 'guides');
    await browser.fill('[data-testid=template-page-filename]', 'e2e-templated-page');
    await setSelect('[data-testid=template-page-template]', customTemplate.value);
    const templatedPath = 'src/content/docs/voxelworld/guides/e2e-templated-page.mdx';
    await browser.click('[data-testid=template-page-create]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'template page creation confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => fake.files.has(templatedPath), 'templated page committed');
    await browser.waitFor("!!document.querySelector('[data-testid=template-created-page]')", 'template creation result panel', 30000);
    const templatedText = fake.getFile(templatedPath).text;
    assert.match(templatedText, /title: E2E Templated Page/);
    assert.match(templatedText, /Template body created by e2e/);
    await browser.screenshot(join(shots, '28-studio-content.png'));
  });

  await step('studio health & graph: health findings, graph explorer and consistency/dependency panels', async () => {
    await browser.click('[data-testid=studio-tab-health]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-health]')", 'health module opened', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=health-summary]')", 'health summary computed', 30000);
    const healthSummary = await browser.evaluate("document.querySelector('[data-testid=health-summary]').innerText");
    assert.match(healthSummary, /Pages scanned|Errors|Warnings/i);
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=health-issue-count]')"));
    await browser.click('[data-testid=health-tab-graph]');
    await browser.waitFor("!!document.querySelector('[data-testid=graph-panel]')", 'graph panel visible', 30000);
    await browser.waitFor("document.querySelectorAll('[data-testid=graph-node]').length > 5", 'graph nodes rendered', 30000);
    const nodeCount = await browser.evaluate("document.querySelectorAll('[data-testid=graph-node]').length");
    assert.ok(nodeCount >= 10, 'graph draws real nodes');
    assert.ok(await browser.evaluate("document.querySelectorAll('[data-testid=graph-edge]').length > 0"), 'graph draws real edges');
    await browser.evaluate("document.querySelector('[data-testid=graph-node]').dispatchEvent(new MouseEvent('click', { bubbles: true }))");
    await browser.waitFor("!!document.querySelector('[data-testid=graph-detail-title]')", 'graph detail shown');
    await browser.fill('[data-testid=graph-search]', 'blocks');
    await browser.waitFor("document.querySelectorAll('[data-testid=graph-node]').length >= 1 && document.querySelectorAll('[data-testid=graph-node]').length < " + nodeCount, 'graph search filters nodes');
    await browser.click('[data-testid=health-tab-consistency]');
    await browser.waitFor("!!document.querySelector('[data-testid=consistency-panel]')", 'consistency panel visible', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=dependency-panel]')", 'dependency panel visible');
    await browser.waitFor("!!document.querySelector('[data-testid=dependency-impact]')", 'dependency impact computed', 30000);
    await browser.screenshot(join(shots, '29-studio-health.png'));
  });

  await step('studio collaboration: advisory roles, review request, comment and activity log', async () => {
    const releaseCollab = fake.holdNext(
      (method, url) => method === 'GET' && url.includes('/contents/.docs-cms/activity.json')
    );
    await browser.click('[data-testid=studio-tab-collaboration]');
    await browser.waitFor(
      "document.querySelectorAll('[data-testid=studio-module-collaboration] [data-testid=studio-loading] .ad-skeleton-block').length >= 5",
      'studio module skeleton shown while loading'
    );
    assert.equal(
      await browser.evaluate("!!document.querySelector('.ad-conflict-spinner')"),
      false,
      'studio module loading must not render a spinner'
    );
    releaseCollab();
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-collaboration]')", 'collaboration module opened', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=collab-security-note]')", 'security boundary note visible', 30000);
    const securityText = await browser.evaluate("document.querySelector('[data-testid=collab-security-note]').innerText");
    assert.match(securityText, /advisory|not a security boundary|GitHub/i);
    assert.match(securityText, /e2e-user/);

    // Switching tabs reuses cached module views instead of reloading them.
    const collabReads = () =>
      fake.requests.filter(
        (request) => request.method === 'GET' && request.url.includes('/contents/.docs-cms/collaboration.json')
      ).length;
    const collabReadsBefore = collabReads();
    await browser.click('[data-testid=studio-tab-preferences]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-preferences]')", 'preferences module opened', 30000);
    await browser.click('[data-testid=studio-tab-collaboration]');
    await browser.waitFor(
      "!!document.querySelector('[data-testid=studio-module-collaboration] [data-testid=collab-security-note]')",
      'cached collaboration module shown',
      30000
    );
    assert.equal(
      await browser.evaluate("!!document.querySelector('[data-testid=studio-module-collaboration] [data-testid=studio-loading]')"),
      false,
      'cached collaboration module must not show a loading skeleton'
    );
    assert.equal(collabReads(), collabReadsBefore, 'switching back to collaboration must not refetch its data');
    await browser.click('[data-testid=studio-refresh]');
    await waitUntil(() => collabReads() > collabReadsBefore, 'explicit studio refresh reloads module data');
    await browser.waitFor(
      "!!document.querySelector('[data-testid=studio-module-collaboration] [data-testid=collab-security-note]')",
      'refreshed collaboration module rendered',
      30000
    );

    // Keep the signed-in token actor as workspace owner before adding explicit members.
    await browser.fill('[data-testid=collab-owner-login]', 'e2e-user');
    await browser.click('[data-testid=collab-settings-save]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/collaboration.json');
      if (!file) return false;
      try {
        return JSON.parse(file.text).ownerLogin === 'e2e-user';
      } catch {
        return false;
      }
    }, 'workspace owner committed');
    await browser.waitFor(
      "document.querySelector('[data-testid=collab-owner-login]')?.disabled === false && document.querySelector('[data-testid=collab-owner-login]')?.value === 'e2e-user'",
      'owner settings refreshed',
      30000
    );

    await browser.fill('[data-testid=collab-member-login]', 'reviewer1');
    await browser.fill('[data-testid=collab-member-name]', 'Reviewer One');
    await setSelect('[data-testid=collab-member-role]', 'reviewer');
    await browser.click('[data-testid=collab-member-save]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/collaboration.json');
      return Boolean(file && /reviewer1/.test(file.text));
    }, 'member saved to collaboration file');
    await browser.waitFor("document.querySelector('[data-testid=collab-members]')?.innerText.includes('reviewer1')", 'member listed', 30000);

    await browser.click('[data-testid=collab-tab-reviews]');
    await browser.waitFor("!!document.querySelector('[data-testid=review-new-title]')", 'review form loaded', 30000);
    await browser.fill('[data-testid=review-new-title]', 'E2E review of blocks guide');
    await browser.fill('[data-testid=review-new-summary]', 'Please check the new E2E section.');
    const reviewPageOptions = await browser.evaluate("[...document.querySelectorAll('[data-testid=review-new-path] option')].map((option) => option.value).filter(Boolean)");
    if (reviewPageOptions.length) await setSelect('[data-testid=review-new-path]', reviewPageOptions[0]);
    await browser.click('[data-testid=review-create]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/collaboration.json');
      return Boolean(file && /E2E review of blocks guide/.test(file.text));
    }, 'review request committed');
    await browser.waitFor("!!document.querySelector('[data-testid=review-note]')", 'created review detail shown', 30000);
    await browser.fill('[data-testid=review-note]', 'Looks good in e2e.');
    await browser.click('[data-testid=review-submit-decision]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/collaboration.json');
      if (!file) return false;
      try {
        return JSON.parse(file.text).reviews?.some((review) => review.decisions?.some((decision) => decision.decision === 'approved'));
      } catch {
        return false;
      }
    }, 'review approval committed');
    await browser.waitFor(
      "document.querySelector('[data-testid=review-decisions]')?.innerText.includes('Looks good in e2e.')",
      'review decision rendered',
      30000
    );

    await browser.click('[data-testid=collab-tab-comments]');
    await browser.waitFor("!!document.querySelector('[data-testid=comment-new-body]')", 'comment form loaded', 30000);
    await browser.fill('[data-testid=comment-new-body]', 'E2E comment on the blocks page.');
    await browser.fill('[data-testid=comment-new-heading]', 'Overview');
    await browser.click('[data-testid=comment-add]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/collaboration.json');
      return Boolean(file && /E2E comment on the blocks page/.test(file.text));
    }, 'comment committed');
    await browser.waitFor("document.querySelector('[data-testid=comment-list]')?.innerText.includes('E2E comment on the blocks page')", 'comment listed', 30000);

    await browser.click('[data-testid=collab-tab-activity]');
    await browser.waitFor("document.querySelectorAll('[data-testid=activity-item]').length >= 3", 'activity events listed', 30000);
    const activityText = await browser.evaluate("document.querySelector('[data-testid=activity-list]')?.innerText || ''");
    assert.match(activityText, /review|comment|member|restored|recovered|Saved|Requested/i);
    await browser.screenshot(join(shots, '30-studio-collaboration.png'));
  });

  await step('studio portability: import a Markdown file, export a project ZIP and create a full backup', async () => {
    const importNotePath = join(shots, 'e2e-import-note.md');
    writeFileSync(
      importNotePath,
      '---\ntitle: Imported E2E Note\ndescription: Imported by the end-to-end test.\n---\n\n## Imported section\n\nHello from the import test.\n'
    );
    await browser.click('[data-testid=studio-tab-portability]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-portability]')", 'portability module opened', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=portability-tab-import]')", 'import tab visible', 30000);
    const filesInput = await browser.evaluate("!!document.querySelector('[data-testid=import-files-input]')");
    assert.ok(filesInput, 'individual files input exists');
    await browser.setFileInput('[data-testid=import-files-input]', importNotePath);
    await browser.waitFor("!!document.querySelector('[data-testid=import-plan]')", 'import plan computed', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=import-run]')", 'import action visible');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=import-run]').disabled"), false);
    await browser.fill('[data-testid=import-target-folder]', 'guides');
    await browser.waitFor("document.querySelector('[data-testid=import-files-table]')?.innerText.includes('guides/e2e-import-note')", 'import plan shows target path in guides folder', 30000);
    const filesBeforeImport = fake.files.size;
    await browser.click('[data-testid=import-run]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'import confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => fake.files.size > filesBeforeImport, 'imported page committed');
    await browser.waitFor("!!document.querySelector('[data-testid=import-result]')", 'import result panel', 30000);
    const importedEntries = [...fake.files.keys()].filter((path) => path.includes('guides/e2e-import-note') && String(fake.getFile(path)?.text || '').includes('Hello from the import test'));
    assert.ok(importedEntries.length >= 1, 'imported file exists in repository');

    // Export tab: generate a real project ZIP and single-doc download.
    await browser.click('[data-testid=portability-tab-export]');
    await browser.waitFor("!!document.querySelector('[data-testid=export-scope]')", 'export tab loaded', 30000);
    await setSelect('[data-testid=export-scope]', 'project');
    await browser.click('[data-testid=export-download]');
    await browser.waitFor("!!document.querySelector('[data-testid=export-result]')", 'export result panel appears', 30000);
    const exportText = await browser.evaluate("document.querySelector('[data-testid=export-result]').innerText");
    assert.match(exportText, /pages|assets|filename|\.zip/i);
    await setSelect('[data-testid=export-scope]', 'page');
    await browser.waitFor("document.querySelector('[data-testid=export-single-doc]')?.disabled === false", 'single document export available', 30000);
    await browser.click('[data-testid=export-single-doc]');
    await sleep(250);

    // Backups tab: create a full backup and confirm result panel.
    await browser.click('[data-testid=portability-tab-backups]');
    await browser.waitFor("!!document.querySelector('[data-testid=backup-export]')", 'backup tab loaded', 30000);
    await browser.click('[data-testid=backup-export]');
    await browser.waitFor("!!document.querySelector('[data-testid=backup-result]')", 'backup result panel appears', 30000);
    const backupText = await browser.evaluate("document.querySelector('[data-testid=backup-result]').innerText");
    assert.match(backupText, /pages|assets|manifest|checksum|CRC|\.zip/i);
    await browser.screenshot(join(shots, '31-studio-portability.png'));
  });

  await step('studio SEO: metadata save, repository audit, redirect manager, sitemap expected routes and navigation checks', async () => {
    await browser.click('[data-testid=studio-tab-seo]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-seo]')", 'SEO module opened', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=seo-tab-meta]')", 'SEO tabs visible', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=seo-meta-form]')", 'SEO metadata form loaded', 30000);
    const seoPage = await browser.evaluate("document.querySelector('[data-testid=seo-meta-page]')?.value || ''");
    assert.ok(seoPage.endsWith('.mdx') || seoPage.endsWith('.md'), 'SEO page selector has a real page');
    await browser.fill('[data-testid=seo-meta-description]', 'SEO description written by the end-to-end test.');
    await browser.click('[data-testid=seo-meta-save]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'SEO metadata save confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await browser.waitFor(
      "document.querySelector('[data-testid=seo-meta-status]')?.innerText.includes('Saved SEO metadata') || document.querySelector('#ad-status')?.innerText.includes('Saved SEO metadata')",
      'SEO metadata saved',
      30000
    );
    await waitUntil(() => {
      const file = fake.getFile(seoPage);
      return Boolean(file && file.text.includes('SEO description written by the end-to-end test.'));
    }, 'SEO metadata committed to page source');
    await waitUntil(() => fake.commits.some((commit) => /^docs: update SEO metadata for /.test(commit.message)), 'SEO metadata commit recorded');

    await browser.click('[data-testid=seo-tab-checks]');
    await browser.waitFor("!!document.querySelector('[data-testid=seo-check-panel]')", 'SEO check panel loaded', 30000);
    const seoCheckSummary = await browser.evaluate("document.querySelector('[data-testid=seo-check-summary]')?.innerText || ''");
    assert.match(seoCheckSummary, /Pages|Errors|Warnings|Issues/i);

    await browser.click('[data-testid=seo-tab-redirects]');
    await browser.waitFor("!!document.querySelector('[data-testid=redirect-panel]')", 'redirect manager loaded', 30000);
    await browser.click('[data-testid=redirect-new]');
    await browser.waitFor("!!document.querySelector('[data-testid=redirect-form]')", 'redirect form opened');
    await browser.fill('[data-testid=redirect-source]', '/old-e2e-page/');
    await browser.fill('[data-testid=redirect-destination]', '/voxelworld/');
    await browser.fill('[data-testid=redirect-note]', 'E2E legacy link');
    await browser.click('[data-testid=redirect-save]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'redirect save confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/redirects.json');
      return Boolean(file && file.text.includes('old-e2e-page'));
    }, 'redirect rule committed');
    await browser.waitFor("document.querySelector('[data-testid=redirect-list]')?.innerText.includes('old-e2e-page')", 'redirect listed', 30000);
    await browser.click('[data-testid=redirect-item-preview]');
    await browser.waitFor("!!document.querySelector('[data-testid=redirect-preview]')", 'redirect HTML preview rendered');
    const redirectPreview = await browser.evaluate("document.querySelector('[data-testid=redirect-preview]').innerText");
    assert.match(redirectPreview, /http-equiv="refresh"/i);
    assert.match(redirectPreview, /rel="canonical"/i);

    await browser.click('[data-testid=seo-tab-sitemap]');
    await browser.waitFor("!!document.querySelector('[data-testid=sitemap-panel]')", 'sitemap panel loaded', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=sitemap-inspect]')", 'sitemap inspect action visible');
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=sitemap-expected]')"), 'expected route inventory rendered without network');
    await browser.click('[data-testid=seo-tab-navigation]');
    await browser.waitFor("!!document.querySelector('[data-testid=navigation-panel]')", 'navigation panel loaded', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=navigation-routes]')", 'route inventory rendered', 30000);
    const navSummary = await browser.evaluate("document.querySelector('[data-testid=navigation-summary]')?.innerText || ''");
    assert.ok(navSummary.length > 0, 'navigation summary shows real counts');
    await browser.screenshot(join(shots, '32-studio-seo.png'));
  });

  await step('studio insights: real documentation KPIs, analytics unconfigured/session states and report exports', async () => {
    await browser.click('[data-testid=studio-tab-insights]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-insights]')", 'insights module opened', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=overview-kpi]')", 'documentation KPI cards computed', 30000);
    const kpiText = await browser.evaluate("document.querySelector('[data-testid=overview-kpi]').innerText");
    assert.match(kpiText, /Pages|Words|Reading/i);
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=overview-content-performance]')"), 'content performance panel rendered');
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=performance-table]')"), 'content performance table rendered');

    await browser.click('[data-testid=insights-tab-analytics]');
    await browser.waitFor("!!document.querySelector('[data-testid=analytics-settings]')", 'analytics settings loaded', 30000);
    const statusBefore = await browser.evaluate("document.querySelector('[data-testid=analytics-status]')?.innerText || ''");
    assert.match(statusBefore, /not configured|unconfigured|provider/i);
    await setSelect('[data-testid=analytics-provider]', 'plausible');
    await browser.fill('[data-testid=analytics-site-id]', 'itsselinasoon.github.io');
    const commitsBeforeSettings = fake.commits.length;
    await browser.click('[data-testid=analytics-settings-save]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'analytics settings confirmation');
    const settingsDialog = await browser.evaluate("document.querySelector('.ad-dialog')?.innerText || ''");
    assert.match(settingsDialog, /tokens are never saved/i);
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => fake.commits.length > commitsBeforeSettings + 1, 'analytics settings and activity committed');
    const settingsFile = fake.getFile('.docs-cms/settings.json');
    assert.ok(settingsFile, 'settings file exists');
    const settingsJson = JSON.parse(settingsFile.text);
    assert.equal(settingsJson.analytics.provider, 'plausible');
    assert.equal(settingsJson.analytics.siteId, 'itsselinasoon.github.io');
    assert.equal(JSON.stringify(settingsJson).includes('secret'), false, 'settings file never stores credentials');
    await browser.waitFor(
      "document.querySelector('[data-testid=insights-status]')?.innerText.includes('Analytics settings saved')",
      'analytics settings save finished refreshing',
      30000
    );
    await browser.waitFor("!!document.querySelector('[data-testid=analytics-fetch]')", 'analytics fetch button rendered', 30000);
    // No session token: the real adapter reports unconfigured and makes no network request or fake numbers.
    await browser.click('[data-testid=analytics-fetch]');
    await browser.waitFor("!!document.querySelector('[data-testid=analytics-error]') || document.querySelector('[data-testid=analytics-snapshot]')?.innerText.length > 0", 'analytics fetch shows honest unconfigured state', 30000);
    const snapshotText = await browser.evaluate("document.querySelector('[data-testid=analytics-snapshot]')?.innerText || ''");
    assert.equal(/visitors|pageviews/i.test(snapshotText) && /\b[1-9]\d*\b/.test(snapshotText), false, 'no fabricated traffic numbers');

    await browser.click('[data-testid=insights-tab-reports]');
    await browser.waitFor("!!document.querySelector('[data-testid=report-builder]')", 'report builder loaded', 30000);
    await setSelect('[data-testid=report-type]', 'overview');
    await browser.click('[data-testid=report-generate]');
    await browser.waitFor("!!document.querySelector('[data-testid=report-preview-document]')", 'report preview generated', 30000);
    const previewText = await browser.evaluate("document.querySelector('[data-testid=report-preview-document]').innerText");
    assert.match(previewText, /Generated|table|Documentation/i);
    await browser.click('[data-testid=report-export-csv]');
    await browser.waitFor("document.querySelector('[data-testid=report-export-result]')?.innerText.includes('Downloaded')", 'CSV report export recorded', 30000);
    await browser.click('[data-testid=report-export-pdf]');
    await browser.waitFor("document.querySelector('[data-testid=report-export-result]')?.innerText.includes('.pdf')", 'PDF report export recorded', 30000);
    await browser.screenshot(join(shots, '33-studio-insights.png'));
  });

  await step('browser security: analytics CSP, same-origin proxy and provider endpoint confirmation', async () => {
    // 1. CSP meta policy emitted on the real admin page.
    const csp = await browser.evaluate(
      "document.querySelector('meta[http-equiv=\"content-security-policy\"]')?.getAttribute('content') || ''"
    );
    assert.ok(csp, 'admin page must declare a Content-Security-Policy meta tag');
    const directives = new Map();
    for (const part of csp.split(';')) {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (tokens.length) directives.set(tokens[0].toLowerCase(), tokens.slice(1));
    }
    const connectSrc = directives.get('connect-src') || [];
    for (const allowedOrigin of [
      "'self'",
      'https://api.github.com',
      'https://plausible.io',
      'https://analyticsdata.googleapis.com',
    ]) {
      assert.ok(
        connectSrc.includes(allowedOrigin),
        'CSP connect-src must include ' + allowedOrigin + ' (got: ' + connectSrc.join(' ') + ')'
      );
    }
    assert.equal(
      connectSrc.some((token) => token.includes('evil.example') || token.includes('untrusted.example')),
      false,
      'CSP connect-src must not allow untrusted origins'
    );
    assert.equal(
      connectSrc.some((token) => token === '*' || token.includes('*')),
      false,
      'CSP connect-src must not use wildcard origins'
    );
    assert.ok(directives.get('default-src')?.includes("'self'"), 'CSP default-src stays self');
    assert.ok(directives.get('frame-src')?.includes("'self'"), 'CSP frame-src stays self');
    assert.equal(directives.get('object-src')?.includes("'none'"), true, 'CSP object-src stays none');

    const allowedMeta = await browser.evaluate(
      "document.querySelector('meta[name=\"cms-analytics-allowed-origins\"]')?.getAttribute('content') || ''"
    );
    const allowedOrigins = allowedMeta
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    for (const allowedOrigin of ['https://plausible.io', 'https://analyticsdata.googleapis.com']) {
      assert.ok(allowedOrigins.includes(allowedOrigin), 'analytics allowlist meta must include ' + allowedOrigin);
    }
    assert.equal(
      allowedOrigins.some((value) => value.includes('evil.example') || value.includes('untrusted.example')),
      false,
      'analytics allowlist meta must not include untrusted origins'
    );

    // 2. Real browser CSP enforcement: an untrusted origin is blocked before any network request.
    await browser.evaluate(
      "(() => { window.__cspViolations = []; document.addEventListener('securitypolicyviolation', (event) => { window.__cspViolations.push({ blockedURI: event.blockedURI, violatedDirective: event.violatedDirective, effectiveDirective: event.effectiveDirective }); }); return true; })()"
    );
    const blockedProbe = await browser.evaluate(
      "(async () => { try { const response = await fetch('https://evil.example/csp-probe'); return { blocked: false, status: response.status }; } catch (error) { return { blocked: true, name: error?.name || '', message: String(error?.message || error) }; } })()"
    );
    assert.equal(blockedProbe.blocked, true, 'fetch to an origin outside connect-src must be rejected');
    const violation = await browser.waitFor(
      "window.__cspViolations.find((entry) => entry.blockedURI.includes('evil.example')) || null",
      'securitypolicyviolation for evil.example'
    );
    assert.match(violation.effectiveDirective || violation.violatedDirective, /connect-src/i);
    assert.equal(
      analyticsProbe.unexpectedRequests.some((request) => request.url.startsWith('https://evil.example/')),
      false,
      'CSP-blocked fetch must never reach the network or fake server'
    );

    // Same-origin proxy path stays reachable through connect-src 'self'.
    const selfProbe = await browser.evaluate(
      "(async () => { const response = await fetch('/analytics/umami/csp-self-probe'); return { ok: response.ok, status: response.status, body: await response.json() }; })()"
    );
    assert.deepEqual(selfProbe, { ok: true, status: 200, body: { ok: true, probe: 'self' } });
    await browser.waitFor(
      "!window.__cspViolations.some((entry) => entry.blockedURI.includes('/analytics/umami/'))",
      'same-origin analytics proxy allowed by CSP'
    );

    // 3. Studio insights UI: provider endpoint validation, confirmation and token handling.
    await browser.click('[data-testid=insights-tab-analytics]');
    await browser.waitFor("!!document.querySelector('[data-testid=analytics-settings]')", 'analytics settings loaded for security test', 30000);
    await setSelect('[data-testid=analytics-provider]', 'umami');
    await browser.fill('[data-testid=analytics-site-id]', 'site-1');
    await browser.fill('[data-testid=analytics-token]', 'e2e-umami-session-token');

    // Plain http:// custom endpoint is rejected inline; no request or confirmation happens.
    await browser.fill('[data-testid=analytics-endpoint]', 'http://untrusted.example/analytics');
    await browser.waitFor("!!document.querySelector('[data-testid=analytics-endpoint-blocked]')", 'plain HTTP endpoint blocked inline');
    const httpError = await browser.evaluate("document.querySelector('[data-testid=analytics-endpoint-blocked]').innerText");
    assert.match(httpError, /https:\/\/|root-relative/i);
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=analytics-fetch]').disabled"),
      true,
      'fetch button disabled for http:// endpoint'
    );
    await browser.evaluate("document.querySelector('[data-testid=analytics-fetch]').click()");
    await sleep(250);
    assert.equal(
      await browser.evaluate("!!document.querySelector('[data-testid=dialog-confirm]')"),
      false,
      'no confirmation dialog for invalid endpoint'
    );
    assert.equal(analyticsProbe.unexpectedRequests.length, 0, 'no network request sent for http:// untrusted endpoint');

    // https:// endpoint outside the allowlist is rejected before the session token is sent.
    await browser.fill('[data-testid=analytics-endpoint]', 'https://untrusted.example/analytics');
    await browser.waitFor(
      "document.querySelector('[data-testid=analytics-endpoint-blocked]')?.innerText.includes('https://untrusted.example')",
      'untrusted HTTPS endpoint rejected inline'
    );
    const untrustedError = await browser.evaluate("document.querySelector('[data-testid=analytics-endpoint-blocked]').innerText");
    assert.match(untrustedError, /not trusted/i);
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=analytics-fetch]').disabled"),
      true,
      'fetch button disabled for untrusted origin'
    );
    await browser.evaluate("document.querySelector('[data-testid=analytics-fetch]').click()");
    await sleep(250);
    assert.equal(
      await browser.evaluate("!!document.querySelector('[data-testid=dialog-confirm]')"),
      false,
      'no confirmation dialog for untrusted endpoint'
    );
    assert.equal(analyticsProbe.unexpectedRequests.length, 0, 'untrusted endpoint must receive no request at all');
    assert.equal(
      await browser.evaluate(
        "document.querySelector('[data-testid=analytics-endpoint-error-host]').innerText.includes('e2e-umami-session-token')"
      ),
      false,
      'token must not be echoed in the endpoint error'
    );

    // Trusted same-origin proxy path reaches the confirmation dialog first.
    await browser.fill('[data-testid=analytics-endpoint]', '/analytics/umami');
    await browser.waitFor(
      "!document.querySelector('[data-testid=analytics-endpoint-blocked]')",
      'same-origin proxy endpoint accepted'
    );
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=analytics-fetch]').disabled"),
      false,
      'fetch button enabled for trusted same-origin proxy'
    );
    const proxyBeforeConfirm = analyticsProbe.proxyRequests.length;
    const snapshotBeforeCancel = await browser.evaluate("document.querySelector('[data-testid=analytics-snapshot]')?.innerText || ''");
    await browser.click('[data-testid=analytics-fetch]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'custom endpoint confirmation dialog');
    const endpointDialog = await browser.evaluate("document.querySelector('.ad-dialog')?.innerText || ''");
    assert.match(endpointDialog, /custom endpoint|session token/i);
    assert.ok(endpointDialog.includes('/analytics/umami'), 'confirmation must show the custom endpoint path');
    assert.ok(endpointDialog.includes(origin), 'confirmation must show the endpoint origin ' + origin);
    assert.match(endpointDialog, /origin/i);
    assert.equal(endpointDialog.includes('e2e-umami-session-token'), false, 'confirmation dialog must not echo the token');
    assert.equal(analyticsProbe.proxyRequests.length, proxyBeforeConfirm, 'no proxy request may be sent before confirmation');

    // Cancelling sends no token and no request.
    await browser.click('[data-testid=dialog-cancel]');
    await browser.waitFor("!document.querySelector('[data-testid=dialog-confirm]')", 'confirmation dialog closed after cancel');
    await sleep(250);
    assert.equal(analyticsProbe.proxyRequests.length, proxyBeforeConfirm, 'cancelled confirmation must not send any request');
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=analytics-snapshot]')?.innerText || ''"),
      snapshotBeforeCancel,
      'cancelled confirmation must not change the analytics snapshot'
    );

    // Confirming sends the token only to the same-origin proxy and renders the fake provider response.
    await browser.click('[data-testid=analytics-fetch]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'second custom endpoint confirmation dialog');
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(
      () => analyticsProbe.proxyRequests.length >= proxyBeforeConfirm + 5,
      'same-origin analytics proxy requests sent after confirmation'
    );
    await browser.waitFor(
      "(document.querySelector('[data-testid=analytics-snapshot-content]')?.innerText || '').toLowerCase().includes('status: ok')",
      'analytics proxy snapshot rendered',
      30000
    );
    await browser.waitFor(
      "document.querySelector('[data-testid=analytics-stat-pageviews]')?.innerText.includes('1,234')",
      'analytics proxy totals rendered',
      30000
    );
    const proxySnapshotText = await browser.evaluate("document.querySelector('[data-testid=analytics-snapshot-content]').innerText");
    assert.match(proxySnapshotText, /1,234/);
    assert.match(proxySnapshotText, /321/);
    assert.match(proxySnapshotText, /\/voxelworld\//);
    const confirmedRequests = analyticsProbe.proxyRequests.slice(proxyBeforeConfirm);
    assert.ok(confirmedRequests.length >= 5, 'Umami adapter must request stats and four metric breakdowns');
    assert.ok(
      confirmedRequests.every((request) => request.url.startsWith(origin + '/analytics/umami/api/websites/site-1/')),
      'analytics requests must stay on the same-origin proxy path'
    );
    assert.ok(
      confirmedRequests.some((request) =>
        requestHeader(request.headers, 'authorization').includes('Bearer e2e-umami-session-token')
      ),
      'session token is sent as a Bearer header only after confirmation'
    );
    assert.equal(analyticsProbe.unexpectedRequests.length, 0, 'no request may reach untrusted origins during the security flow');
    assert.equal(
      await browser.evaluate("window.__cspViolations.every((entry) => entry.blockedURI.includes('evil.example'))"),
      true,
      'only the deliberate evil.example CSP probe may be blocked'
    );
    await browser.screenshot(join(shots, '33b-analytics-csp.png'));
  });

  await step('studio automation: rule create, evaluation preview, workflow dispatch, run history, schedule overview and webhook helpers', async () => {
    const seededRun = {
      version: 1,
      runs: [
        {
          id: 'run_e2e_scheduled',
          ruleId: 'rule_e2e_scheduled',
          ruleName: 'E2E scheduled report',
          action: 'report',
          trigger: 'schedule',
          status: 'success',
          summary: 'Documentation report: 21 pages, 0 total findings.',
          details: 'Seeded run history for the end-to-end test.',
          at: '2026-12-18T06:17:00.000Z',
        },
      ],
    };
    const seededRuns = await fake.handle(
      'PUT',
      'https://api.github.com/repos/' + REPO + '/contents/.docs-cms/automation-runs.json',
      JSON.stringify({
        message: 'chore(cms): seed automation run history',
        content: Buffer.from(JSON.stringify(seededRun, null, 2) + '\n', 'utf8').toString('base64'),
        branch: BRANCH,
      })
    );
    assert.equal(seededRuns.status, 200);

    await browser.click('[data-testid=studio-tab-automation]');
    await browser.waitFor("!!document.querySelector('[data-testid=studio-module-automation]')", 'automation module opened', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=automation-tabs]')", 'automation tabs loaded', 30000);
    await browser.waitFor("!!document.querySelector('[data-testid=automation-rule-list]')", 'automation rules panel loaded', 30000);
    await browser.click('[data-testid=automation-rule-new]');
    await browser.waitFor("!!document.querySelector('[data-testid=automation-rule-form-panel]')", 'automation rule form opened');
    await browser.fill('[data-testid=automation-rule-name]', 'E2E scheduled report');
    await browser.fill('[data-testid=automation-rule-description]', 'Created by the end-to-end test.');
    await setSelect('[data-testid=automation-rule-trigger]', 'schedule');
    await browser.fill('[data-testid=automation-rule-schedule]', '0 6 * * *');
    await browser.waitFor(
      "(() => { const text = document.querySelector('[data-testid=automation-rule-schedule-next]')?.innerText || ''; return /Next (run|cron occurrence)/i.test(text) && text.includes('06:00'); })()",
      'cron next-run hint computed'
    );
    await setSelect('[data-testid=automation-rule-action]', 'report');
    await browser.click('[data-testid=automation-rule-validate]');
    await browser.waitFor("!!document.querySelector('[data-testid=automation-rule-valid]')", 'rule validation preview passes');
    await browser.click('[data-testid=automation-rule-save]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'automation rule save confirmation');
    const ruleConfirm = await browser.evaluate("document.querySelector('.ad-dialog')?.innerText || ''");
    assert.match(ruleConfirm, /cms-automation\.yml|GitHub Actions/i);
    assert.match(ruleConfirm, /nothing executes from this browser/i);
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => {
      const file = fake.getFile('.docs-cms/automation.json');
      return Boolean(file && /E2E scheduled report/.test(file.text));
    }, 'automation rule committed');
    await browser.waitFor("document.querySelector('[data-testid=automation-rule-list]')?.innerText.includes('E2E scheduled report')", 'saved rule listed', 30000);
    const automationFile = JSON.parse(fake.getFile('.docs-cms/automation.json').text);
    assert.equal(automationFile.rules.length, 1);
    assert.equal(automationFile.rules[0].trigger, 'schedule');
    assert.equal(automationFile.rules[0].action, 'report');

    // Local evaluation preview (no actions executed).
    await browser.click('[data-testid=automation-evaluate]');
    await browser.waitFor("!!document.querySelector('[data-testid=automation-evaluate-results]')", 'evaluation preview rendered', 30000);
    await browser.waitFor("document.querySelector('[data-testid=automation-evaluate-results]')?.innerText.includes('E2E scheduled report')", 'evaluation lists the saved rule', 30000);

    // Real manual workflow dispatch through the GitHub API client.
    const dispatchesBefore = fake.workflowDispatches.length;
    await browser.click('[data-testid=automation-dispatch-workflow]');
    await browser.waitFor("!!document.querySelector('[data-testid=dialog-confirm]')", 'automation dispatch confirmation');
    await browser.click('[data-testid=dialog-confirm]');
    await waitUntil(() => fake.workflowDispatches.length > dispatchesBefore, 'automation workflow dispatched');
    const lastDispatch = fake.workflowDispatches[fake.workflowDispatches.length - 1];
    assert.equal(lastDispatch.workflowId, 40);
    assert.equal(lastDispatch.ref, BRANCH);
    assert.deepEqual(lastDispatch.inputs, { trigger: 'manual' });
    await browser.waitFor("document.querySelector('[data-testid=automation-workflow-status]')?.innerText.includes('cms-automation.yml')", 'workflow status shown', 15000);

    // Run history shows real seeded repository records (no fake browser execution).
    await browser.click('[data-testid=automation-tab-runs]');
    await browser.waitFor("!!document.querySelector('[data-testid=automation-runs-panel]')", 'run history panel loaded', 30000);
    await browser.waitFor("document.querySelector('[data-testid=automation-run-list]')?.innerText.includes('E2E scheduled report')", 'run history lists seeded run', 30000);
    assert.match(await browser.evaluate("document.querySelector('[data-testid=automation-run-list]').innerText"), /success/i);

    // Schedule overview links to the queued page update created in the Publishing step.
    await browser.click('[data-testid=automation-tab-schedule]');
    await browser.waitFor("!!document.querySelector('[data-testid=automation-schedule-panel]')", 'schedule overview panel loaded', 30000);
    await browser.waitFor("document.querySelector('[data-testid=automation-schedule-list]')?.innerText.includes('concepts.mdx')", 'queued scheduled page shown', 30000);
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=automation-schedule-summary]')"));

    // Webhook helpers: local signature verification (valid + invalid) and event classification.
    await browser.click('[data-testid=automation-tab-webhooks]');
    await browser.waitFor("!!document.querySelector('[data-testid=webhook-verify-panel]')", 'webhook helpers loaded', 30000);
    assert.ok(await browser.evaluate("!!document.querySelector('[data-testid=webhook-infrastructure-panel]')"));
    const rawBody = '{"event":"e2e","ok":true}';
    const webhookSecret = 'e2e-webhook-secret-value';
    const validSignature = 'sha256=' + createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    await browser.fill('[data-testid=webhook-verify-payload]', rawBody);
    await browser.fill('[data-testid=webhook-verify-signature]', validSignature);
    await browser.fill('[data-testid=webhook-verify-secret]', webhookSecret);
    await browser.click('[data-testid=webhook-verify-run]');
    await browser.waitFor("!!document.querySelector('[data-testid=webhook-verify-valid]')", 'valid signature verified locally');
    await browser.fill('[data-testid=webhook-verify-signature]', 'sha256=' + '0'.repeat(64));
    await browser.click('[data-testid=webhook-verify-run]');
    await browser.waitFor("!!document.querySelector('[data-testid=webhook-verify-invalid]')", 'invalid signature rejected locally');
    assert.equal(await browser.evaluate("document.querySelector('[data-testid=webhook-verify-secret]').value") !== '', true);
    await browser.click('[data-testid=webhook-verify-clear-secret]');
    await browser.waitFor("document.querySelector('[data-testid=webhook-verify-secret]').value === ''", 'webhook secret cleared from memory form');

    await browser.fill('[data-testid=webhook-event-name]', 'push');
    await browser.fill('[data-testid=webhook-event-input]', JSON.stringify({ ref: 'refs/heads/main', after: 'abcdef1234567890', commits: [{}, {}], repository: { full_name: REPO }, sender: { login: 'e2e-user' } }));
    await browser.click('[data-testid=webhook-event-classify]');
    await browser.waitFor("document.querySelector('[data-testid=webhook-event-result]')?.innerText.includes('Normalized push event')", 'webhook event classified locally', 30000);
    const eventResultText = await browser.evaluate("document.querySelector('[data-testid=webhook-event-result]').innerText");
    assert.match(eventResultText, /Push to main by e2e-user/i);
    assert.match(eventResultText, /Trigger/i);
    await browser.screenshot(join(shots, '34-studio-automation.png'));
  });

  await step('report no browser runtime errors', async () => {
    // The deliberate CSP probe above is expected to log one refusal for its exact URL.
    const relevant = browser.pageErrors
      .concat(browser.consoleErrors)
      .filter((text) => !text.includes('[vite]') && !(text.includes('evil.example/csp-probe') && /content security policy|csp/i.test(text)));
    assert.deepEqual(relevant, []);
  });
}

try {
  await main();
  log('\nAll console end-to-end checks passed.');
} catch (err) {
  log('\nEnd-to-end run failed: ' + (err instanceof Error ? err.stack || err.message : String(err)));
  if (browser) {
    for (const text of browser.pageErrors) log('  pageerror: ' + text);
    for (const text of browser.consoleErrors) log('  console.error: ' + text);
    try {
      const status = await browser.evaluate("document.querySelector('[data-testid=status]')?.textContent || ''");
      if (status) log('  status: ' + status);
      const workspace = await browser.evaluate("(document.querySelector('[data-testid=workspace]')?.innerText || '').slice(0, 600)");
      if (workspace) log('  workspace: ' + workspace);
      const studio = await browser.evaluate("(document.querySelector('[data-testid^=studio-module-]')?.innerText || '').slice(0, 1400)");
      if (studio) log('  studio: ' + studio);
      log('  recent fake requests: ' + fake.requests.slice(-20).map((request) => request.method + ' ' + request.url).join('\n    '));
      const where = await browser.evaluate("location.href + ' | ' + document.body.innerText.slice(0, 500).replace(/\\s+/g, ' ')");
      log('  page: ' + where);
    } catch (err) {
      log('  diagnostic failed: ' + String(err));
    }
  }
  process.exitCode = 1;
} finally {
  if (browser) {
    try {
      await browser.close();
    } catch {}
  }
  if (server) {
    const child = server;
    server = null;
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      try {
        child.kill();
      } catch {}
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 5000);
      await Promise.race([exited, sleep(8000)]);
      clearTimeout(timer);
    }
  }
  try {
    rmSync(uploadPath, { force: true });
  } catch {}
}
