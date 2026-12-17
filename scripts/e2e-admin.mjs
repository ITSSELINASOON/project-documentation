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
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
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

async function installFakeGitHub(page) {
  await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://api.github.com/*' }] });
  page.onFetch(async (params, { send }) => {
    if (params.request.method === 'OPTIONS') {
      await send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 204,
        responseHeaders: [
          { name: 'access-control-allow-origin', value: '*' },
          { name: 'access-control-allow-methods', value: 'GET,PUT,POST,PATCH,DELETE,OPTIONS' },
          { name: 'access-control-allow-headers', value: 'authorization, content-type' },
        ],
        body: '',
      });
      return;
    }
    try {
      const response = await fake.handle(params.request.method, params.request.url, params.request.postData || '');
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
        responseHeaders: [{ name: 'content-type', value: 'application/json' }],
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
  await browser.enable();
  await installFakeGitHub(browser);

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

  await step('report no browser runtime errors', async () => {
    const relevant = browser.pageErrors.concat(browser.consoleErrors).filter((text) => !text.includes('[vite]'));
    assert.deepEqual(relevant, []);
  });
}

try {
  await main();
  log('\nAll console end-to-end checks passed.');
} catch (err) {
  log('\nEnd-to-end run failed: ' + (err instanceof Error ? err.stack || err.message : String(err)));
  process.exitCode = 1;
} finally {
  if (browser) {
    try {
      await browser.close();
    } catch {}
  }
  if (server) {
    try {
      server.kill();
    } catch {}
  }
}
