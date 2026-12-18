import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateWorkflowText } from '../scripts/validate-workflows.mjs';
import { browserArgs } from '../scripts/e2e/cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const validWorkflow = `name: Sample
on:
  pull_request:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Run
        run: node scripts/validate-workflows.mjs
  publish:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - run: echo done
`;

test('repository workflows and scripts pass validation', () => {
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'validate-workflows.mjs')], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Validated \d+ workflows/);
});

test('workflow validator reports syntax and structure problems', () => {
  assert.deepEqual(validateWorkflowText('valid.yml', validWorkflow, root), []);

  assert.ok(
    validateWorkflowText('syntax.yml', 'name: [unterminated\n', root).some((error) =>
      error.includes('YAML syntax error')
    )
  );
  assert.ok(
    validateWorkflowText('name.yml', 'on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n', root).some(
      (error) => error.includes('"name"')
    )
  );
  assert.ok(
    validateWorkflowText(
      'step.yml',
      'name: Bad\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n        uses: actions/checkout@v4\n',
      root
    ).some((error) => error.includes('exactly one of run or uses'))
  );
  assert.ok(
    validateWorkflowText(
      'needs.yml',
      'name: Bad\non: push\njobs:\n  a:\n    needs: ghost\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n',
      root
    ).some((error) => error.includes('unknown job "ghost"'))
  );
  assert.ok(
    validateWorkflowText(
      'script.yml',
      'name: Bad\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/missing-script.mjs\n',
      root
    ).some((error) => error.includes('scripts/missing-script.mjs'))
  );
  assert.ok(
    validateWorkflowText(
      'perm.yml',
      'name: Bad\non: push\npermissions:\n  contents: admin\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n',
      root
    ).some((error) => error.includes('invalid permission level'))
  );
});

test('browser launch keeps web security enabled unless explicitly opted in', () => {
  const base = { userDataDir: 'profile', port: 9333, width: 1200, height: 800 };
  const secure = browserArgs(base);
  assert.ok(!secure.includes('--disable-web-security'));
  assert.ok(!secure.includes('--allow-running-insecure-content'));
  assert.ok(secure.includes('--user-data-dir=profile'));
  assert.ok(secure.includes('--remote-debugging-port=9333'));

  const relaxed = browserArgs({ ...base, disableWebSecurity: true });
  assert.ok(relaxed.includes('--disable-web-security'));
  assert.ok(relaxed.includes('--allow-running-insecure-content'));

  const stringy = browserArgs(JSON.parse('{"disableWebSecurity":"true"}'));
  assert.ok(!stringy.includes('--disable-web-security'));
});
