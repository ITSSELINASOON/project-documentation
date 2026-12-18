/*
 * Minimal Chrome DevTools Protocol client for the console end-to-end test.
 *
 * No Playwright dependency: launch a Chromium-family browser (Edge or Chrome)
 * headless, talk to it over the CDP websocket, and optionally fulfil
 * api.github.com requests from an in-memory fake repository. Node 24 provides
 * fetch and WebSocket. Set E2E_BROWSER to override the executable path.
 *
 * Browser web security (CORS, mixed content) stays enabled by default; the
 * relaxed flags are opt-in via disableWebSecurity for isolated tests only.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BROWSER_PATHS = [
  process.env.E2E_BROWSER || '',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].filter(Boolean);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Build Chromium launch flags. Normal browser security stays enabled by default.
 * `disableWebSecurity: true` is opt-in for isolated test harnesses only: it turns
 * off same-origin/CORS and mixed-content checks and must never be used to hide a
 * missing CORS header, CSP rule or iframe sandbox in the app.
 */
export function browserArgs(options = {}) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (options.disableWebSecurity === true) {
    // Opt-in for isolated tests only; never enable this in normal E2E runs.
    args.push('--disable-web-security', '--allow-running-insecure-content');
  }
  args.push(
    '--user-data-dir=' + options.userDataDir,
    '--remote-debugging-port=' + options.port,
    '--window-size=' + (options.width || 1440) + ',' + (options.height || 1000),
    'about:blank'
  );
  return args;
}

function removeProfile(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
}

export async function launchBrowser(options = {}) {
  const port = options.port || 9333 + Math.floor(Math.random() * 300);
  const userDataDir = mkdtempSync(join(tmpdir(), 'vw-e2e-'));
  const executable = options.executable || BROWSER_PATHS.find((candidate) => existsSync(candidate));
  if (!executable) {
    removeProfile(userDataDir);
    throw new Error(
      'No Chromium-family browser was found. Install Edge or Chrome, or set E2E_BROWSER to the executable path.'
    );
  }
  const args = browserArgs({
    userDataDir,
    port,
    width: options.width,
    height: options.height,
    disableWebSecurity: options.disableWebSecurity === true,
  });
  const child = spawn(executable, args, { stdio: 'ignore' });
  let target = null;
  try {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
        target = list.find((entry) => entry.type === 'page');
        if (target) break;
      } catch {}
      await sleep(150);
    }
    if (!target) throw new Error('The browser did not expose a page target');
    const cdp = await connectCdp(target.webSocketDebuggerUrl);
    cdp.port = port;
    cdp.args = args;
    cdp.close = async () => {
      try { child.kill(); } catch {}
      try { cdp.ws.close(); } catch {}
      removeProfile(userDataDir);
    };
    return cdp;
  } catch (error) {
    try { child.kill(); } catch {}
    removeProfile(userDataDir);
    throw error;
  }
}

async function connectCdp(url) {
  const ws = new WebSocket(url);
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  const consoleErrors = [];
  const pageErrors = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push((message.params.args || []).map((arg) => String(arg.value ?? arg.description ?? '')).join(' ').slice(0, 500));
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails || {};
      pageErrors.push(String(details.exception?.description || details.text || 'exception').slice(0, 800));
    }
    for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const send = (method, params = {}) => {
    const id = ++nextId;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };
  const on = (method, handler) => {
    if (!listeners.has(method)) listeners.set(method, []);
    listeners.get(method).push(handler);
  };
  const evaluate = async (expression, awaitPromise = true) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error('evaluate failed: ' + (result.exceptionDetails.exception?.description || result.exceptionDetails.text));
    }
    return result.result?.value;
  };
  const waitFor = async (expression, label, timeout = 30000) => {
    const started = Date.now();
    let lastError = null;
    while (Date.now() - started < timeout) {
      try {
        const value = await evaluate(expression);
        if (value) return value;
      } catch (err) { lastError = err; }
      await sleep(150);
    }
    throw new Error('timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''));
  };
  const click = async (selector) => {
    const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
    if (!ok) throw new Error('cannot click ' + selector);
  };
  const fill = async (selector, value) => {
    const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    if (!ok) throw new Error('cannot fill ' + selector);
  };
  const screenshot = async (path) => {
    const result = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path, Buffer.from(result.data, 'base64'));
  };
  return {
    ws, send, on, evaluate, waitFor, click, fill, screenshot,
    consoleErrors, pageErrors,
    async enable() {
      await send('Page.enable');
      await send('Runtime.enable');
      await send('DOM.enable');
      await send('Network.enable');
    },
    async goto(url) {
      await send('Page.navigate', { url });
      await sleep(400);
    },
    onFetch(handler) {
      on('Fetch.requestPaused', async (params) => {
        try {
          await handler(params, { send, evaluate });
        } catch (err) {
          console.error('fetch handler failed', err);
        }
      });
    },
    async setFileInput(selector, filePath) {
      const doc = await send('DOM.getDocument', { depth: -1, pierce: true });
      const query = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
      if (!query.nodeId) throw new Error('file input not found: ' + selector);
      await send('DOM.setFileInputFiles', { files: [filePath], nodeId: query.nodeId });
    },
  };
}

export { sleep };
