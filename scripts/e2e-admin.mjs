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
      "document.querySelector('[data-testid=draft-indicator]')?.textContent === 'Saved locally'",
      'autosave writes local draft',
      10000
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
    assert.match(bannerText, /Restore anyway/);
    assert.equal(
      await browser.evaluate("document.querySelector('[data-testid=page-title]').value"),
      'Blocks remote after draft'
    );
    await browser.screenshot(join(shots, '20-phase4-draft-banner.png'));

    await browser.click('[data-testid=draft-restore]');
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
  if (browser) {
    for (const text of browser.pageErrors) log('  pageerror: ' + text);
    for (const text of browser.consoleErrors) log('  console.error: ' + text);
    try {
      const status = await browser.evaluate("document.querySelector('[data-testid=status]')?.textContent || ''");
      if (status) log('  status: ' + status);
      const workspace = await browser.evaluate("(document.querySelector('[data-testid=workspace]')?.innerText || '').slice(0, 600)");
      if (workspace) log('  workspace: ' + workspace);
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
    try {
      server.kill();
    } catch {}
  }
}
