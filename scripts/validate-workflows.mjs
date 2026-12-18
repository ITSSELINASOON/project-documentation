/*
 * Validates GitHub Actions workflows before CI/deploy/preview use them.
 *
 * Parses every .github/workflows/*.yml with the installed yaml package, checks
 * the workflow/job/step skeleton, verifies local node scripts referenced by run
 * steps exist, and syntax-checks every script under scripts/. No network and no
 * dependencies beyond yaml.
 *
 *   node scripts/validate-workflows.mjs
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMap, parseDocument } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS_DIR = '.github/workflows';
const SCRIPT_EXTENSIONS = new Set(['.mjs', '.js', '.cjs']);
const PERMISSION_LEVELS = new Set(['read', 'write', 'none']);
const TRIGGER_NAMES = new Set([
  'branch_protection_rule', 'check_run', 'check_suite', 'create', 'delete', 'deployment',
  'deployment_status', 'discussion', 'discussion_comment', 'fork', 'gollum', 'issue_comment',
  'issues', 'label', 'merge_group', 'milestone', 'page_build', 'public', 'pull_request',
  'pull_request_review', 'pull_request_review_comment', 'pull_request_target', 'push',
  'registry_package', 'release', 'repository_dispatch', 'schedule', 'status', 'watch',
  'workflow_call', 'workflow_dispatch', 'workflow_run',
]);

function validatePermissions(permissions, where, report) {
  if (permissions === undefined) return;
  if (typeof permissions === 'string') {
    if (permissions !== 'read-all' && permissions !== 'write-all') {
      report(where + ': permissions must be read-all, write-all or a mapping');
    }
    return;
  }
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
    report(where + ': permissions must be a string or mapping');
    return;
  }
  for (const [scope, level] of Object.entries(permissions)) {
    if (!scope) report(where + ': permission scope cannot be empty');
    if (!PERMISSION_LEVELS.has(level)) {
      report(where + ': invalid permission level for "' + scope + '" (' + String(level) + ')');
    }
  }
}

function validateTriggers(value, report) {
  if (value === null || value === undefined) {
    report('missing "on" trigger');
    return;
  }
  if (typeof value === 'string') {
    if (!TRIGGER_NAMES.has(value)) report('unknown "on" trigger "' + value + '"');
    return;
  }
  if (Array.isArray(value)) {
    if (!value.length) report('"on" trigger list cannot be empty');
    for (const trigger of value) {
      if (typeof trigger !== 'string' || !TRIGGER_NAMES.has(trigger)) {
        report('unknown "on" trigger "' + String(trigger) + '"');
      }
    }
    return;
  }
  if (typeof value !== 'object') {
    report('"on" must be a trigger name, list or mapping');
    return;
  }
  const names = Object.keys(value);
  if (!names.length) report('"on" trigger mapping cannot be empty');
  for (const name of names) {
    if (!TRIGGER_NAMES.has(name)) report('unknown "on" trigger "' + name + '"');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'schedule')) {
    const schedule = value.schedule;
    if (!Array.isArray(schedule) || !schedule.length) {
      report('"on.schedule" must be a non-empty list');
    } else {
      schedule.forEach((entry, index) => {
        if (!entry || typeof entry !== 'object' || typeof entry.cron !== 'string' || !entry.cron.trim()) {
          report('"on.schedule[' + index + ']" needs a non-empty cron string');
        }
      });
    }
  }
}

function validateRunScripts(run, where, root, report) {
  const tokenPattern = /(?:^|[\s;&|(])node\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/g;
  let match;
  while ((match = tokenPattern.exec(run)) !== null) {
    const target = (match[1] || match[2] || match[3] || '').trim();
    if (!target || target.startsWith('-') || target.includes('$') || /[*?[\]{}]/.test(target)) continue;
    const scriptFile = SCRIPT_EXTENSIONS.has(extname(target));
    const looksLikePath = target.startsWith('./') || target.startsWith('../') || /[\\/]/.test(target) || scriptFile;
    if (!looksLikePath) continue;
    const full = resolve(root, target);
    if (full !== root && !full.startsWith(root + sep)) {
      report(where + ': node script escapes the repository: ' + target);
      continue;
    }
    if (!existsSync(full) || !statSync(full).isFile()) {
      report(where + ': referenced node script does not exist: ' + target);
    }
  }
}

/** Validate one workflow YAML document; returns a list of error strings. */
export function validateWorkflowText(fileName, text, root = ROOT) {
  const errors = [];
  const report = (message) => errors.push(fileName + ': ' + message);

  const doc = parseDocument(text, { prettyErrors: true, uniqueKeys: true });
  if (doc.errors.length) {
    for (const error of doc.errors) report('YAML syntax error: ' + String(error.message).split('\n')[0]);
    return errors;
  }
  if (!isMap(doc.contents)) {
    report('workflow root must be a YAML mapping');
    return errors;
  }
  let workflow;
  try {
    workflow = doc.toJS();
  } catch (error) {
    report('could not decode YAML: ' + (error instanceof Error ? error.message : String(error)));
    return errors;
  }
  if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) {
    report('workflow root must be a mapping');
    return errors;
  }

  if (typeof workflow.name !== 'string' || !workflow.name.trim()) {
    report('missing non-empty "name"');
  }
  if (!Object.prototype.hasOwnProperty.call(workflow, 'on')) report('missing "on" trigger');
  else validateTriggers(workflow.on, report);
  validatePermissions(workflow.permissions, 'workflow permissions', report);

  if (!workflow.jobs || typeof workflow.jobs !== 'object' || Array.isArray(workflow.jobs)) {
    report('missing "jobs" mapping');
    return errors;
  }
  const jobIds = Object.keys(workflow.jobs);
  if (!jobIds.length) {
    report('"jobs" cannot be empty');
    return errors;
  }

  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    const where = 'job "' + jobId + '"';
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(jobId)) report(where + ': invalid job id');
    if (!job || typeof job !== 'object' || Array.isArray(job)) {
      report(where + ': must be a mapping');
      continue;
    }
    validatePermissions(job.permissions, where + ' permissions', report);

    if (job.needs !== undefined) {
      const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
      if (!needs.length) report(where + ': needs cannot be empty');
      for (const need of needs) {
        if (typeof need !== 'string' || !need) report(where + ': needs must be job id strings');
        else if (!jobIds.includes(need)) report(where + ': needs unknown job "' + need + '"');
        else if (need === jobId) report(where + ': job cannot need itself');
      }
    }

    const reusable = job.uses !== undefined;
    if (reusable) {
      if (typeof job.uses !== 'string' || !job.uses.trim()) report(where + ': uses must be a non-empty string');
      if (job['runs-on'] !== undefined) report(where + ': reusable workflow job cannot set runs-on');
    } else {
      const runsOn = job['runs-on'];
      const validRunsOn =
        (typeof runsOn === 'string' && runsOn.trim() !== '') ||
        (Array.isArray(runsOn) && runsOn.length > 0 && runsOn.every((item) => typeof item === 'string' && item.trim() !== ''));
      if (!validRunsOn) report(where + ': missing non-empty runs-on');
    }

    if (job.steps === undefined) {
      if (!reusable) report(where + ': missing steps');
      continue;
    }
    if (!Array.isArray(job.steps) || !job.steps.length) {
      report(where + ': steps must be a non-empty list');
      continue;
    }
    job.steps.forEach((step, index) => {
      const label = step && typeof step.name === 'string' && step.name ? ' ("' + step.name + '")' : '';
      const stepWhere = where + ' step ' + (index + 1) + label;
      if (!step || typeof step !== 'object' || Array.isArray(step)) {
        report(stepWhere + ': must be a mapping');
        return;
      }
      const hasRun = Object.prototype.hasOwnProperty.call(step, 'run');
      const hasUses = Object.prototype.hasOwnProperty.call(step, 'uses');
      if (hasRun === hasUses) {
        report(stepWhere + ': step needs exactly one of run or uses');
        return;
      }
      if (hasRun) {
        if (typeof step.run !== 'string' || !step.run.trim()) {
          report(stepWhere + ': run must be a non-empty string');
        } else {
          validateRunScripts(step.run, stepWhere, root, report);
        }
      } else if (typeof step.uses !== 'string' || !step.uses.trim()) {
        report(stepWhere + ': uses must be a non-empty string');
      }
      if (step.env !== undefined && (!step.env || typeof step.env !== 'object' || Array.isArray(step.env))) {
        report(stepWhere + ': env must be a mapping');
      }
      if (step.with !== undefined && (!step.with || typeof step.with !== 'object' || Array.isArray(step.with))) {
        report(stepWhere + ': with must be a mapping');
      }
    });
  }
  return errors;
}

function listScripts(dir) {
  const found = [];
  if (!existsSync(dir)) return found;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listScripts(full));
    else if (SCRIPT_EXTENSIONS.has(extname(entry.name))) found.push(full);
  }
  return found;
}

function checkScripts(root) {
  const errors = [];
  const files = listScripts(join(root, 'scripts'));
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (result.status !== 0) {
      const rel = relative(root, file).split(sep).join('/');
      const detail = String(result.stderr || result.stdout || 'syntax check failed')
        .trim()
        .split('\n')
        .slice(0, 3)
        .join(' | ');
      errors.push(rel + ': node --check failed: ' + detail);
    }
  }
  return { errors, count: files.length };
}

/** Validate all repository workflows and scripts under scripts/. */
export function validateRepository(root = ROOT) {
  const errors = [];
  const workflowsDir = join(root, WORKFLOWS_DIR);
  const files = existsSync(workflowsDir)
    ? readdirSync(workflowsDir)
        .filter((name) => /\.ya?ml$/i.test(name))
        .sort()
    : [];
  if (!files.length) errors.push(WORKFLOWS_DIR + ': no workflow files found');
  for (const file of files) {
    const text = readFileSync(join(workflowsDir, file), 'utf8');
    errors.push(...validateWorkflowText(WORKFLOWS_DIR + '/' + file, text, root));
  }
  const scripts = checkScripts(root);
  errors.push(...scripts.errors);
  return { errors, workflows: files, scriptsChecked: scripts.count };
}

const isCli = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isCli) {
  const result = validateRepository();
  if (result.errors.length) {
    for (const error of result.errors) console.error('INVALID ' + error);
    console.error('\nWorkflow validation failed with ' + result.errors.length + ' error(s).');
    process.exitCode = 1;
  } else {
    console.log(
      'Validated ' + result.workflows.length + ' workflows and syntax-checked ' + result.scriptsChecked + ' scripts.'
    );
  }
}
