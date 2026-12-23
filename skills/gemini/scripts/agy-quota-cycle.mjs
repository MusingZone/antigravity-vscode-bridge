#!/usr/bin/env node

import * as crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const DEFAULT_MODEL_POLICY_PATH = path.resolve(SCRIPT_DIR, '..', 'quota-model-policy.json');
const DEFAULT_RUNNER_PATH = path.join(SCRIPT_DIR, 'agy-bridge-runner.mjs');
const TASK_DESCRIPTION =
  'Antigravity Bridge quota-reset adaptation workflow (schema v1; managed by agy-quota-cycle.mjs)';
const TASK_NAME_DEFAULT = 'Antigravity Bridge\\Quota Reset Adaptation';
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAI_MODEL = 'mai-code-2';
const MAI_EFFORT = 'max';
const MAI_CREDIT_LIMIT = 3000;
const MODEL_WARNING_RE =
  /\bMODEL_DOWNGRADE(?:_ACTIVE)?\b|\bMODEL_SELECTION_MISMATCH\b|\bPROXY_FALLBACK\b|\b429\b|RESOURCE_EXHAUSTED|spending[\s_-]+limit|quota[\s_-]+(?:exceeded|exhausted|limit|reached)|rate[\s_-]+limit|usage[\s_-]+limit/i;
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

export class WorkflowError extends Error {
  constructor(code, detail, data = null) {
    super(detail);
    this.name = 'WorkflowError';
    this.code = code;
    this.data = data;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function expandEnvPath(raw) {
  if (!raw || typeof raw !== 'string') {
    return '';
  }
  const expanded = raw
    .replace(/%([^%]+)%/g, (match, name) => {
      if (process.env[name] !== undefined) {
        return process.env[name];
      }
      if (process.platform === 'win32') {
        const lower = name.toLowerCase();
        for (const [key, value] of Object.entries(process.env)) {
          if (key.toLowerCase() === lower && value !== undefined) {
            return value;
          }
        }
      }
      return match;
    })
    .replace(/^~(?=[\\/]|$)/, os.homedir());
  return path.resolve(expanded);
}

function getDefaultStateDir() {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'AntigravityBridge', 'quota-reset');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'AntigravityBridge', 'quota-reset');
  }
  const xdg = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(xdg, 'antigravity-bridge', 'quota-reset');
}

function getDefaultRunsDir() {
  if (process.env.AGY_RUN_RUNS_DIR?.trim()) {
    return expandEnvPath(process.env.AGY_RUN_RUNS_DIR.trim());
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'agy-run', 'runs');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'agy-run', 'runs');
  }
  const xdg = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(xdg, 'agy-run', 'runs');
}

function isRegularFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function isUnsupportedWindowsShim(executablePath) {
  if (process.platform !== 'win32' || !executablePath) {
    return false;
  }
  const ext = path.extname(executablePath).toLowerCase();
  return ext === '.cmd' || ext === '.bat';
}

function safeReadJson(target, required = true) {
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('root value is not an object');
    }
    return parsed;
  } catch (error) {
    if (!required && (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')) {
      return null;
    }
    throw new WorkflowError('INVALID_JSON', `Cannot read ${target}: ${error.message}`, { path: target });
  }
}

function writeJsonAtomic(target, data) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) {
      fs.unlinkSync(temp);
    }
  }
}

function writeText(target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, String(text ?? ''), 'utf8');
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function makeRunId(prefix = 'quota-reset') {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${prefix}-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function isValidRunId(value) {
  return typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(value) &&
    !value.includes('..');
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function resolveAgyCli(explicitPath = '') {
  const checked = [];
  if (explicitPath?.trim()) {
    const resolved = expandEnvPath(explicitPath.trim());
    checked.push(resolved);
    if (!isRegularFile(resolved)) {
      throw new WorkflowError('AGY_CLI_NOT_FOUND', `Configured --cli-path does not exist: ${resolved}`, { checked });
    }
    return validatedCli(resolved, 'flag', checked);
  }
  if (process.env.AGY_EXE?.trim()) {
    const resolved = expandEnvPath(process.env.AGY_EXE.trim());
    checked.push(resolved);
    if (isRegularFile(resolved)) {
      return validatedCli(resolved, 'env', checked);
    }
  }
  const names = process.platform === 'win32' ? ['agy.exe', 'agy'] : ['agy'];
  for (const raw of (process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1').trim();
    if (!dir) {
      continue;
    }
    for (const name of names) {
      const candidate = path.join(dir, name);
      checked.push(candidate);
      if (isRegularFile(candidate)) {
        return validatedCli(candidate, 'path', checked);
      }
    }
  }
  const standard = process.platform === 'win32'
    ? [
        path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'),
        path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'agy', 'agy.exe'),
      ]
    : [path.join(os.homedir(), '.local', 'bin', 'agy'), path.join(os.homedir(), 'bin', 'agy'), '/usr/local/bin/agy'];
  for (const candidate of standard) {
    checked.push(candidate);
    if (isRegularFile(candidate)) {
      return validatedCli(candidate, 'standard', checked);
    }
  }
  throw new WorkflowError(
    'AGY_CLI_NOT_FOUND',
    'Antigravity CLI (agy) was not found. No fallback provider will be used.',
    { checked: checked.slice(0, 20) },
  );
}

function validatedCli(executable, source, checked) {
  if (isUnsupportedWindowsShim(executable)) {
    throw new WorkflowError(
      'UNSUPPORTED_CLI_SHIM',
      `Batch/CMD shims are not supported: ${executable}`,
      { executable, checked },
    );
  }
  return { executable, source, checked };
}

function resolveExecutable(name, explicitPath) {
  if (explicitPath?.trim()) {
    const resolved = expandEnvPath(explicitPath.trim());
    if (!isRegularFile(resolved)) {
      throw new WorkflowError('EXECUTABLE_NOT_FOUND', `${name} was not found at ${resolved}`);
    }
    return resolved;
  }
  return name;
}

function addGitSafeDirectoryEnv(baseEnv, cwd) {
  const env = { ...baseEnv };
  let count = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  if (!Number.isInteger(count) || count < 0) {
    count = 0;
  }
  env.GIT_CONFIG_COUNT = String(count + 1);
  env[`GIT_CONFIG_KEY_${count}`] = 'safe.directory';
  env[`GIT_CONFIG_VALUE_${count}`] = path.resolve(cwd);
  return env;
}

function appendLimited(target, chunk, limit = MAX_CAPTURE_BYTES) {
  const next = `${target}${chunk}`;
  if (Buffer.byteLength(next, 'utf8') <= limit) {
    return next;
  }
  return `${next.slice(0, limit)}\n...[truncated]`;
}

function quoteCmdArg(value) {
  const text = String(value);
  if (!text) {
    return '""';
  }
  if (!/[ \t"&|<>^]/.test(text) && !text.includes('"')) {
    return text;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

export async function runCommand(
  command,
  args,
  {
    cwd = process.cwd(),
    env = process.env,
    timeoutMs = 0,
    cancelPath = null,
    stdoutPath = null,
    stderrPath = null,
  } = {},
) {
  return await new Promise(resolve => {
    const extension = path.extname(command).toLowerCase();
    const useCommandShell =
      process.platform === 'win32' &&
      (extension === '.cmd' ||
        extension === '.bat' ||
        path.basename(command).toLowerCase() === 'npm' ||
        path.basename(command).toLowerCase() === 'npx');
    const isJavaScriptCommand =
      extension === '.mjs' || extension === '.cjs' || extension === '.js';
    let launchCommand = isJavaScriptCommand
      ? process.execPath
      : command;
    let launchArgs = isJavaScriptCommand
      ? [command, ...args]
      : args;
    if (useCommandShell) {
      launchCommand = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
      launchArgs = ['/d', '/s', '/c', [command, ...args].map(quoteCmdArg).join(' ')];
    }
    const child = spawn(launchCommand, launchArgs, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let forced = false;
    let timeoutTimer = null;
    let cancelTimer = null;
    const stop = reason => {
      if (forced || !child.pid) {
        return;
      }
      forced = true;
      timedOut = reason === 'timeout';
      cancelled = reason === 'cancel';
      try {
        child.kill('SIGTERM');
      } catch {
        // Process already exited.
      }
    };
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => stop('timeout'), timeoutMs);
    }
    if (cancelPath) {
      cancelTimer = setInterval(() => {
        if (fs.existsSync(cancelPath)) {
          stop('cancel');
        }
      }, 250);
    }
    child.stdout.on('data', chunk => {
      const text = chunk.toString('utf8');
      stdout = appendLimited(stdout, text);
      if (stdoutPath) {
        fs.appendFileSync(stdoutPath, text, 'utf8');
      }
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      stderr = appendLimited(stderr, text);
      if (stderrPath) {
        fs.appendFileSync(stderrPath, text, 'utf8');
      }
    });
    child.on('error', error => {
      stderr = appendLimited(stderr, `\nspawn error: ${error.message}`);
    });
    child.on('close', code => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      if (cancelTimer) {
        clearInterval(cancelTimer);
      }
      resolve({
        command,
        args,
        exitCode: typeof code === 'number' ? code : 1,
        stdout,
        stderr,
        timedOut,
        cancelled,
        pid: child.pid || null,
      });
    });
  });
}

function commandFailure(code, result, fallback) {
  const tail = `${result.stderr}\n${result.stdout}`.trim().split(/\r?\n/).filter(Boolean).slice(-8).join(' ').slice(0, 800);
  throw new WorkflowError(code, tail || fallback || `${path.basename(result.command)} exited with code ${result.exitCode}`, {
    command: result.command,
    exit_code: result.exitCode,
    timed_out: result.timedOut,
    cancelled: result.cancelled,
  });
}

export function parseModelCatalog(raw) {
  const models = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching available models/i.test(trimmed)) {
      continue;
    }
    const [slug, ...labelParts] = trimmed.split('\t');
    if (!slug?.trim() || /\s/.test(slug.trim())) {
      continue;
    }
    models.push({
      slug: slug.trim(),
      label: labelParts.join('\t').trim() || slug.trim(),
    });
  }
  return models;
}

export function selectLightweightModel(models, policy, explicitModel = '') {
  const wanted = explicitModel?.trim();
  const available = new Set(models.map(model => model.slug));
  if (wanted) {
    if (!available.has(wanted)) {
      throw new WorkflowError('MODEL_NOT_AVAILABLE', `Requested model is unavailable: ${wanted}`, {
        requested_model: wanted,
        available_models: [...available],
      });
    }
    return { model: wanted, effort: policy.effort || 'low', source: 'explicit' };
  }
  const preferred = Array.isArray(policy.preferred_lightweight_models)
    ? policy.preferred_lightweight_models
    : [];
  if (preferred.length === 0) {
    throw new WorkflowError('INVALID_MODEL_POLICY', 'Model policy has no preferred_lightweight_models entries.');
  }
  const selected = preferred.find(candidate => available.has(candidate));
  if (!selected) {
    throw new WorkflowError(
      'MODEL_POLICY_EXHAUSTED',
      'None of the approved lightweight models are currently available; refusing to upgrade silently.',
      {
        preferred_models: preferred,
        available_models: [...available],
      },
    );
  }
  return { model: selected, effort: policy.effort || 'low', source: 'policy' };
}

function stableSort(value) {
  if (Array.isArray(value)) {
    return value.map(stableSort);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = stableSort(value[key]);
    }
    return out;
  }
  return value;
}

function collectResetEvidence(value, keyPath = []) {
  const rows = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => rows.push(...collectResetEvidence(item, [...keyPath, String(index)])));
    return rows;
  }
  if (!value || typeof value !== 'object') {
    return rows;
  }
  for (const [key, child] of Object.entries(value)) {
    const fullKey = [...keyPath, key].join('.');
    if (/reset|renew|cycle(?:_?start|_?end)?|period(?:_?start|_?end)?|window(?:_?start|_?end)?/i.test(key)) {
      rows.push({ key: fullKey, value: child });
    }
    if (child && typeof child === 'object') {
      rows.push(...collectResetEvidence(child, [...keyPath, key]));
    }
  }
  return rows;
}

function parseWeekday(raw) {
  const day = String(raw || 'MON').trim().toUpperCase();
  const names = {
    SUN: 0,
    SUNDAY: 0,
    MON: 1,
    MONDAY: 1,
    TUE: 2,
    TUESDAY: 2,
    WED: 3,
    WEDNESDAY: 3,
    THU: 4,
    THURSDAY: 4,
    FRI: 5,
    FRIDAY: 5,
    SAT: 6,
    SATURDAY: 6,
  };
  if (!(day in names)) {
    throw new WorkflowError('INVALID_SCHEDULE_DAY', `Unsupported weekday: ${raw}`);
  }
  return names[day];
}

function parseLocalTime(raw) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(raw || '00:15').trim());
  if (!match) {
    throw new WorkflowError('INVALID_SCHEDULE_TIME', `Expected HH:MM, received: ${raw}`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) {
    throw new WorkflowError('INVALID_SCHEDULE_TIME', `Expected valid local HH:MM, received: ${raw}`);
  }
  return { hour, minute };
}

export function deriveQuotaFingerprint(options = {}) {
  const usageJson = options.usageJson ?? null;
  const now = options.now instanceof Date ? new Date(options.now) : new Date();
  if (usageJson && typeof usageJson === 'object') {
    const evidence = collectResetEvidence(usageJson).sort((a, b) => a.key.localeCompare(b.key));
    if (evidence.length > 0) {
      return {
        source: 'agy-usage',
        fingerprint: `official-v1:${sha256Text(JSON.stringify(stableSort(evidence))).slice(0, 32)}`,
        reset_evidence: evidence,
        warnings: [],
      };
    }
  }
  const weekday = options.resetWeekday ?? 1;
  const time = options.resetTime ?? { hour: 0, minute: 15 };
  const start = new Date(now);
  const daysBack = (start.getDay() - weekday + 7) % 7;
  start.setDate(start.getDate() - daysBack);
  start.setHours(time.hour, time.minute, 0, 0);
  if (now.getTime() < start.getTime()) {
    start.setDate(start.getDate() - 7);
  }
  const localDate = [
    start.getFullYear(),
    String(start.getMonth() + 1).padStart(2, '0'),
    String(start.getDate()).padStart(2, '0'),
  ].join('-');
  const localClock = `${String(start.getHours()).padStart(2, '0')}:${String(start.getMinutes()).padStart(2, '0')}`;
  const timezone = options.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
  return {
    source: 'weekly-epoch-fallback',
    fingerprint: `weekly-local-v1:${timezone}:${localDate}T${localClock}`,
    reset_epoch_local: `${localDate}T${localClock}`,
    time_zone: timezone,
    warnings: [
      {
        code: 'QUOTA_USAGE_UNAVAILABLE',
        detail: 'agy usage did not expose stable reset metadata; using a persistent local weekly epoch.',
      },
    ],
  };
}

async function inspectCliContext(options) {
  const cli = options.cli || resolveAgyCli(options.cliPath);
  const env = addGitSafeDirectoryEnv(process.env, options.cwd);
  const version = await runCommand(cli.executable, ['--version'], {
    cwd: options.cwd,
    env,
    timeoutMs: 15_000,
  });
  if (version.timedOut || version.exitCode !== 0) {
    commandFailure('AGY_VERSION_FAILED', version, 'Antigravity version probe failed.');
  }
  const modelsResult = await runCommand(cli.executable, ['models'], {
    cwd: options.cwd,
    env,
    timeoutMs: 30_000,
  });
  if (modelsResult.timedOut || modelsResult.exitCode !== 0) {
    commandFailure('AGY_MODELS_FAILED', modelsResult, 'Antigravity model discovery failed.');
  }
  const models = parseModelCatalog(modelsResult.stdout);
  if (models.length === 0) {
    throw new WorkflowError('AGY_MODELS_EMPTY', 'agy models returned no usable model slugs.');
  }
  const policyPath = expandEnvPath(options.modelPolicyPath || DEFAULT_MODEL_POLICY_PATH);
  const policy = safeReadJson(policyPath);
  if (policy.strategy !== 'first-available-exact-no-silent-fallback') {
    throw new WorkflowError('INVALID_MODEL_POLICY', 'Unsupported model policy strategy.', { policy_path: policyPath });
  }
  const selection = selectLightweightModel(models, policy, options.model);
  const usage = await runCommand(cli.executable, ['usage', '--json'], {
    cwd: options.cwd,
    env,
    timeoutMs: 30_000,
  });
  let usageJson = null;
  let usageWarnings = [];
  if (usage.exitCode === 0) {
    try {
      usageJson = JSON.parse(usage.stdout);
    } catch (error) {
      throw new WorkflowError('AGY_USAGE_INVALID_JSON', `agy usage --json returned invalid JSON: ${error.message}`);
    }
  } else {
    const usageText = `${usage.stderr}\n${usage.stdout}`.trim();
    if (/no quota summary is available/i.test(usageText)) {
      usageWarnings.push({
        code: 'QUOTA_USAGE_UNAVAILABLE',
        detail: usageText.slice(0, 400),
      });
    } else if (MODEL_WARNING_RE.test(usageText)) {
      throw new WorkflowError('QUOTA_OR_RATE_LIMIT', usageText.slice(0, 800));
    } else {
      commandFailure('AGY_USAGE_FAILED', usage, 'Antigravity quota probe failed.');
    }
  }
  const reset = deriveQuotaFingerprint({
    usageJson,
    resetWeekday: parseWeekday(options.resetDay),
    resetTime: parseLocalTime(options.resetTime),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const warnings = [...usageWarnings, ...reset.warnings];
  return {
    cli,
    cli_version: version.stdout.trim().split(/\r?\n/)[0] || null,
    models,
    model: selection.model,
    model_effort: selection.effort,
    model_policy_path: policyPath,
    model_selection_source: selection.source,
    quota: reset,
    warnings: warnings.filter((warning, index, all) =>
      all.findIndex(item => item.code === warning.code) === index),
  };
}

function parseGitStatus(raw) {
  return String(raw || '').split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean);
}

async function captureGitBaseline(cwd, runDir) {
  const env = addGitSafeDirectoryEnv(process.env, cwd);
  const status = await runCommand('git', ['status', '--porcelain=v1', '--untracked-files=all'], {
    cwd,
    env,
    timeoutMs: 30_000,
  });
  if (status.exitCode !== 0) {
    commandFailure('GIT_STATUS_FAILED', status, 'Unable to inspect the repository before workflow execution.');
  }
  const head = await runCommand('git', ['rev-parse', 'HEAD'], { cwd, env, timeoutMs: 15_000 });
  const branch = await runCommand('git', ['branch', '--show-current'], { cwd, env, timeoutMs: 15_000 });
  const staged = await runCommand('git', ['diff', '--cached', '--binary'], { cwd, env, timeoutMs: 60_000 });
  const unstaged = await runCommand('git', ['diff', '--binary'], { cwd, env, timeoutMs: 60_000 });
  const index = await runCommand('git', ['ls-files', '--stage'], { cwd, env, timeoutMs: 30_000 });
  for (const [code, result] of [
    ['GIT_HEAD_FAILED', head],
    ['GIT_BRANCH_FAILED', branch],
    ['GIT_STAGED_DIFF_FAILED', staged],
    ['GIT_UNSTAGED_DIFF_FAILED', unstaged],
    ['GIT_INDEX_READ_FAILED', index],
  ]) {
    if (result.exitCode !== 0) {
      commandFailure(code, result);
    }
  }
  writeText(path.join(runDir, 'pre-existing-status.txt'), status.stdout);
  writeText(path.join(runDir, 'pre-existing-staged.patch'), staged.stdout);
  writeText(path.join(runDir, 'pre-existing-unstaged.patch'), unstaged.stdout);
  writeText(path.join(runDir, 'pre-existing-index.txt'), index.stdout);
  return {
    entries: parseGitStatus(status.stdout),
    head: head.stdout.trim(),
    branch: branch.stdout.trim(),
    captures: {
      status: path.join(runDir, 'pre-existing-status.txt'),
      staged: path.join(runDir, 'pre-existing-staged.patch'),
      unstaged: path.join(runDir, 'pre-existing-unstaged.patch'),
      index: path.join(runDir, 'pre-existing-index.txt'),
    },
  };
}

function emitProgress(runDir, startedMono, kind, message, fields = {}, quiet = false) {
  const elapsed = Math.round(((Date.now() - startedMono) / 1000) * 100) / 100;
  const record = {
    seq: 0,
    ts: nowIso(),
    elapsed_s: elapsed,
    kind,
    line: `[agy ${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${String(Math.floor(elapsed % 60)).padStart(2, '0')}] ${String(message).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500)}`,
    ...fields,
  };
  const progressPath = path.join(runDir, 'progress.jsonl');
  let previous = 0;
  try {
    const lines = fs.readFileSync(progressPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    previous = lines.length;
  } catch {
    previous = 0;
  }
  record.seq = previous + 1;
  fs.appendFileSync(progressPath, `${JSON.stringify(record)}\n`, 'utf8');
  if (!quiet) {
    process.stdout.write(`${record.line}\n`);
  }
  return record;
}

function makeSummary(run, overrides = {}) {
  return {
    run_id: run.id,
    status: run.status,
    detail: run.detail || null,
    requested_model: run.context?.model || null,
    model: run.context?.model || null,
    cli_version: run.context?.cli_version || null,
    warnings: run.warnings || [],
    quota_fingerprint: run.context?.quota?.fingerprint || null,
    quota_source: run.context?.quota?.source || null,
    cwd: run.cwd,
    origin_cwd: run.cwd,
    duration_s: Math.round(((Date.now() - run.startedMono) / 1000) * 10) / 10,
    tool_steps: run.toolSteps,
    changes: run.changesSummary || null,
    run_dir: run.runDir,
    workflow_file: path.join(run.runDir, 'workflow.json'),
    ...overrides,
  };
}

function finishRun(run, status, detail = null, extra = {}) {
  run.status = status;
  run.detail = detail;
  run.workflow.status = status;
  run.workflow.completed_at = nowIso();
  if (status === 'ok' || status === 'ok_with_warning' || status === 'skipped_duplicate') {
    delete run.workflow.error;
  }
  run.meta.finished_at = nowIso();
  run.meta.status = status;
  run.meta.child_pid = null;
  writeJsonAtomic(path.join(run.runDir, 'run_meta.json'), run.meta);
  writeJsonAtomic(path.join(run.runDir, 'workflow.json'), run.workflow);
  emitProgress(run.runDir, run.startedMono, 'done', `done status=${status}`, {
    status,
    detail: detail || undefined,
    quota_fingerprint: run.context?.quota?.fingerprint || undefined,
  }, run.quiet);
  writeJsonAtomic(path.join(run.runDir, 'summary.json'), makeSummary(run, extra));
}

function acquireLock(stateDir, runId) {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, 'active.lock');
  const lock = { pid: process.pid, run_id: runId, acquired_at: nowIso() };
  try {
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2), { flag: 'wx' });
    return () => {
      try {
        const current = safeReadJson(lockPath, false);
        if (current?.pid === process.pid && current?.run_id === runId) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // Do not remove an unknown replacement lock.
      }
    };
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw error;
    }
    let existing = null;
    try {
      existing = safeReadJson(lockPath);
    } catch {
      existing = null;
    }
    if (existing?.pid && isProcessAlive(existing.pid)) {
      throw new WorkflowError('WORKFLOW_ALREADY_RUNNING', `Run ${existing.run_id || 'unknown'} owns active.lock`, {
        lock_path: lockPath,
        ...existing,
      });
    }
    fs.unlinkSync(lockPath);
    return acquireLock(stateDir, runId);
  }
}

function stageResult(run, name, result) {
  run.workflow.stages[name] = { status: 'ok', completed_at: nowIso(), ...result };
  writeJsonAtomic(path.join(run.runDir, 'workflow.json'), run.workflow);
}

function isStageComplete(run, name) {
  return run.workflow.stages[name]?.status === 'ok';
}

function noteStageError(run, name, error) {
  run.workflow.stages[name] = {
    ...(run.workflow.stages[name] || {}),
    status: error instanceof WorkflowError && error.code === 'CANCELLED' ? 'cancelled' : 'error',
    failed_at: nowIso(),
    code: error instanceof WorkflowError ? error.code : 'UNEXPECTED_ERROR',
    detail: error.message,
  };
  writeJsonAtomic(path.join(run.runDir, 'workflow.json'), run.workflow);
}

function assertNotCancelled(run) {
  const cancelPath = path.join(run.runDir, 'cancel.json');
  if (!fs.existsSync(cancelPath)) {
    return;
  }
  const cancel = safeReadJson(cancelPath, false) || {};
  throw new WorkflowError('CANCELLED', cancel.reason || `Run ${run.id} was cancelled.`, {
    run_id: run.id,
  });
}

function parseState(stateDir) {
  return safeReadJson(path.join(stateDir, 'state.json'), false) || {
    schema_version: 1,
    completed_fingerprints: [],
    last_run: null,
  };
}

function rememberState(stateDir, update) {
  const state = parseState(stateDir);
  Object.assign(state, update);
  state.updated_at = nowIso();
  writeJsonAtomic(path.join(stateDir, 'state.json'), state);
  return state;
}

export function validateProbeRun(runDir, expectedModel) {
  const resolved = path.resolve(runDir);
  const summary = safeReadJson(path.join(resolved, 'summary.json'));
  const warnings = Array.isArray(summary.warnings) ? summary.warnings : [];
  const diagnosticText = [
    summary.detail,
    summary.model_note,
    ...warnings.map(item => JSON.stringify(item)),
    ...(Array.isArray(summary.attempts)
      ? summary.attempts.flatMap(attempt => [attempt.error, attempt.status, attempt.model])
      : []),
  ].filter(Boolean).join('\n');
  if (summary.status !== 'ok' && summary.status !== 'ok_with_warning') {
    throw new WorkflowError('SMOKE_RUN_FAILED', `Imported smoke status is ${summary.status || 'missing'}.`, {
      run_dir: resolved,
      summary,
    });
  }
  if (MODEL_WARNING_RE.test(diagnosticText)) {
    throw new WorkflowError('SMOKE_RUN_WARNING_BLOCKED', 'Imported smoke contains a quota or model diagnostic.', {
      run_dir: resolved,
      warnings,
    });
  }
  const selected = summary.client_selected_model || summary.model;
  if (selected !== expectedModel || summary.requested_model !== expectedModel) {
    throw new WorkflowError('SMOKE_MODEL_MISMATCH', 'Imported smoke model does not match the exact approved selection.', {
      expected_model: expectedModel,
      requested_model: summary.requested_model,
      client_selected_model: summary.client_selected_model,
      model: summary.model,
    });
  }
  if ((summary.changes?.counts?.total ?? 0) !== 0) {
    throw new WorkflowError('SMOKE_CHANGED_WORKSPACE', 'Smoke task changed the workspace.', {
      counts: summary.changes?.counts,
      run_dir: resolved,
    });
  }
  const progress = fs.readFileSync(path.join(resolved, 'progress.jsonl'), 'utf8');
  const progressKinds = new Set();
  for (const line of progress.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      const record = JSON.parse(line);
      if (typeof record?.kind === 'string') {
        progressKinds.add(record.kind);
      }
    } catch {
      // A final partial line is ignored by the same protocol parser.
    }
  }
  for (const kind of ['start', 'init', 'done']) {
    if (!progressKinds.has(kind)) {
      throw new WorkflowError('SMOKE_PROGRESS_INCOMPLETE', `Imported smoke is missing ${kind} progress.`, {
        run_dir: resolved,
      });
    }
  }
  return {
    run_id: summary.run_id || path.basename(resolved),
    run_dir: resolved,
    status: summary.status,
    model: selected,
    backend_model_verified: summary.backend_model_verified === true,
    conversation_id: summary.conversation_id || null,
    duration_s: summary.duration_s || null,
    changes: summary.changes?.counts || { added: 0, modified: 0, deleted: 0, total: 0 },
  };
}

async function runSmoke(run, options) {
  assertNotCancelled(run);
  if (options.smokeRunDir?.trim()) {
    const imported = validateProbeRun(expandEnvPath(options.smokeRunDir.trim()), run.context.model);
    return { source: 'imported-evidence', ...imported };
  }
  const runnerPath = expandEnvPath(options.runnerPath || DEFAULT_RUNNER_PATH);
  if (!isRegularFile(runnerPath)) {
    throw new WorkflowError('RUNNER_NOT_FOUND', `Bundled runner not found: ${runnerPath}`);
  }
  const smokeId = `${run.id}-gemini-smoke`;
  const brief = [
    'Read-only Antigravity Bridge compatibility smoke.',
    '',
    'Use the exact model selected by the parent workflow. Do not edit, create, delete, rename, commit, push, or publish files.',
    'Verify that live progress works, inspect the repository root, run `git status --short`, and return this JSON only:',
    '{"status":"ok","run_id":"<conversation-id>","model":"<client-reported-model>","repo_changes":0}',
    '',
    'If any command is blocked, report the exact error and stop. Never substitute another model or provider.',
  ].join('\n');
  const args = [
    runnerPath,
    'run',
    '--cwd',
    run.cwd,
    '--origin-workspace',
    run.cwd,
    '--runs-dir',
    run.runsDir,
    '--run-id',
    smokeId,
    '--cli-path',
    run.context.cli.executable,
    '--model',
    run.context.model,
    '--effort',
    run.context.model_effort,
    '--mode',
    'plan',
    '--sandbox',
    '--brief',
    brief,
    '--timeout',
    '300',
    '--heartbeat-interval',
    '15',
    '--json',
  ];
  const result = await runCommand(process.execPath, args, {
    cwd: run.cwd,
    env: addGitSafeDirectoryEnv(process.env, run.cwd),
    timeoutMs: 360_000,
    cancelPath: path.join(run.runDir, 'cancel.json'),
    stdoutPath: path.join(run.runDir, 'gemini-smoke.stdout.json'),
    stderrPath: path.join(run.runDir, 'gemini-smoke.stderr.log'),
  });
  if (result.cancelled) {
    throw new WorkflowError('CANCELLED', 'Gemini smoke was cancelled.');
  }
  if (result.timedOut || result.exitCode !== 0) {
    commandFailure('SMOKE_RUN_FAILED', result, 'Gemini smoke did not complete successfully.');
  }
  const smokeDir = path.join(run.runsDir, smokeId);
  return { source: 'live-run', ...validateProbeRun(smokeDir, run.context.model) };
}

function recursivelyFindProof(record, values = []) {
  if (Array.isArray(record)) {
    record.forEach(item => recursivelyFindProof(item, values));
    return values;
  }
  if (!record || typeof record !== 'object') {
    return values;
  }
  for (const [key, value] of Object.entries(record)) {
    if (/^(?:selectedModel|model|modelId|usage_model|model_id)$/i.test(key) && typeof value === 'string') {
      values.push({ kind: 'model', key, value });
    }
    if (/reasoning(?:Effort)?|reasoning_effort/i.test(key) && typeof value === 'string') {
      values.push({ kind: 'effort', key, value });
    }
    if (value && typeof value === 'object') {
      recursivelyFindProof(value, values);
    }
  }
  return values;
}

export function validateMaiProof(proof) {
  const values = recursivelyFindProof(proof);
  const observedModels = values.filter(item => item.kind === 'model').map(item => item.value);
  const observedEfforts = values.filter(item => item.kind === 'effort').map(item => item.value);
  const directModel = typeof proof.model === 'string'
    ? proof.model
    : typeof proof.selectedModel === 'string'
      ? proof.selectedModel
      : observedModels[0] || null;
  const directEffort = typeof proof.reasoning_effort === 'string'
    ? proof.reasoning_effort
    : typeof proof.reasoningEffort === 'string'
      ? proof.reasoningEffort
      : observedEfforts[0] || null;
  const usageModel = proof.usage_model || proof.usageModel || null;
  const usageEffort = proof.usage_reasoning_effort || proof.usageReasoningEffort || null;
  if (
    directModel !== MAI_MODEL ||
    directEffort !== MAI_EFFORT ||
    (usageModel && usageModel !== MAI_MODEL) ||
    (usageEffort && usageEffort !== MAI_EFFORT)
  ) {
    throw new WorkflowError('MODEL_UNVERIFIED', `Expected ${MAI_MODEL} with ${MAI_EFFORT} reasoning effort.`, {
      observed_models: observedModels,
      observed_efforts: observedEfforts,
    });
  }
  const sessionId = typeof proof.session_id === 'string'
    ? proof.session_id
    : typeof proof.sessionId === 'string'
      ? proof.sessionId
      : null;
  if (!sessionId || !isValidRunId(sessionId)) {
    throw new WorkflowError('MODEL_UNVERIFIED', 'MAI session proof is missing a valid session identifier.');
  }
  const creditLimit = proof.max_ai_credits ?? proof.maxAiCredits ?? null;
  if (
    !Number.isInteger(creditLimit) ||
    creditLimit <= 0 ||
    creditLimit > MAI_CREDIT_LIMIT
  ) {
    throw new WorkflowError('MODEL_UNVERIFIED', `MAI credit ceiling must be at most ${MAI_CREDIT_LIMIT}.`, {
      observed_limit: creditLimit,
    });
  }
  return {
    session_id: sessionId,
    model: MAI_MODEL,
    reasoning_effort: MAI_EFFORT,
    max_ai_credits: creditLimit,
    source: proof.source || 'unknown',
    verified_at: nowIso(),
  };
}

function readMaiSessionProof(sessionId) {
  const copilotHome = process.env.COPILOT_HOME
    ? expandEnvPath(process.env.COPILOT_HOME)
    : path.join(os.homedir(), '.copilot');
  const eventsPath = path.join(copilotHome, 'session-state', sessionId, 'events.jsonl');
  if (!isRegularFile(eventsPath)) {
    throw new WorkflowError('MODEL_UNVERIFIED', `Session events not found: ${eventsPath}`);
  }
  let selected = null;
  let usageSeen = false;
  const usageModels = [];
  const usageEfforts = [];
  for (const line of fs.readFileSync(eventsPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record.type === 'session.start' && record.data?.sessionId === sessionId) {
      selected = {
        session_id: sessionId,
        model: record.data.selectedModel,
        reasoning_effort: record.data.reasoningEffort,
        max_ai_credits: record.data.sessionLimits?.maxAiCredits,
        source: 'session.start',
      };
    }
    if (record.type === 'session.usage_record') {
      usageSeen = true;
      const values = recursivelyFindProof(record);
      usageModels.push(...values.filter(item => item.kind === 'model').map(item => item.value));
      usageEfforts.push(...values.filter(item => item.kind === 'effort').map(item => item.value));
      if (
        values.some(item => item.kind === 'model' && item.value === MAI_MODEL) &&
        values.some(item => item.kind === 'effort' && item.value === MAI_EFFORT)
      ) {
        selected = {
          ...(selected || { session_id: sessionId }),
          usage_model: MAI_MODEL,
          usage_reasoning_effort: MAI_EFFORT,
          usage_record_present: true,
          source: 'session.usage_record',
        };
      }
    }
  }
  const conflictingModels = [...new Set(usageModels.filter(model => model !== MAI_MODEL))];
  const conflictingEfforts = [...new Set(usageEfforts.filter(effort => effort !== MAI_EFFORT))];
  if (conflictingModels.length > 0 || conflictingEfforts.length > 0) {
    throw new WorkflowError('MODEL_UNVERIFIED', 'The exact MAI session recorded a conflicting model or effort.', {
      session_id: sessionId,
      conflicting_models: conflictingModels,
      conflicting_efforts: conflictingEfforts,
    });
  }
  const proof = { ...selected, usage_record_present: usageSeen };
  if (!selected) {
    throw new WorkflowError('MODEL_UNVERIFIED', `No verified session.start record for ${sessionId}`);
  }
  return validateMaiProof(proof);
}

function buildMaiPrompt(run) {
  const requirements = [
    '- You are the only implementation session. Do not create subagents, Copilot sessions, dynamic workflows, or Antigravity/Gemini sessions.',
    '- Preserve every pre-existing staged, unstaged, and untracked change. Capture a baseline before editing.',
    '- Implement and test only compatibility fixes demonstrated by the attached workflow evidence plus required productization.',
    '- Run the repository tests, compile, package, git diff --check, and check for secrets/temporary large files.',
    '- Do not commit, push, tag, release, or change GitHub/gh account state; the parent workflow owns those steps.',
    '- If the requested MAI model or max reasoning tier cannot be proven from session metadata, stop with MODEL_UNVERIFIED.',
  ];
  if (run.options.release) {
    requirements.splice(
      4,
      0,
      '- Bump package.json and package-lock.json by exactly one patch version and add matching CHANGELOG.md release notes.',
    );
  }
  return [
    `Quota-reset adaptation handoff: ${run.context.quota.fingerprint}`,
    '',
    `Repository: ${run.cwd}`,
    `Antigravity version before/after update: ${run.workflow.stages.update?.before_version || '?'} -> ${run.workflow.stages.update?.after_version || '?'}`,
    `Gemini smoke run: ${run.workflow.stages.gemini_smoke?.run_id || 'unknown'} (${run.context.model}, effort ${run.context.model_effort})`,
    `Gemini client/backend note: ${run.workflow.stages.gemini_smoke?.backend_model_verified === true ? 'verified' : 'client label only; backend identity unverified'}`,
    '',
    'Requirements:',
    ...requirements,
    '',
    `Workflow evidence: ${path.join(run.runDir, 'workflow.json')}`,
    `Baseline dirty-state capture: ${path.join(run.runDir, 'pre-existing-status.txt')}`,
    `Pre-existing staged patch: ${path.join(run.runDir, 'pre-existing-staged.patch')}`,
    `Pre-existing unstaged patch: ${path.join(run.runDir, 'pre-existing-unstaged.patch')}`,
    '',
    'Return a concise status and exact validation commands; never include credentials or chat history.',
  ].join('\n');
}

async function runMaiStage(run, options) {
  assertNotCancelled(run);
  if (options.maiProof?.trim()) {
    const proof = validateMaiProof(safeReadJson(expandEnvPath(options.maiProof.trim())));
    return { source: 'imported-proof', ...proof };
  }
  const copilot = resolveExecutable('copilot', options.copilotPath);
  const sessionId = crypto.randomUUID();
  const outputPath = path.join(run.runDir, 'mai-session.jsonl');
  const usagePath = path.join(run.runDir, 'mai-usage.json');
  const prompt = buildMaiPrompt(run);
  const args = [
    '-C',
    run.cwd,
    '--session-id',
    sessionId,
    '--name',
    run.id,
    '--model',
    MAI_MODEL,
    '--reasoning-effort',
    MAI_EFFORT,
    '--max-ai-credits',
    String(MAI_CREDIT_LIMIT),
    '--trust-folder',
    '--no-ask-user',
    '--no-auto-update',
    '--no-color',
    '--output-format',
    'json',
    '--usage-output-file',
    usagePath,
    '--allow-tool=write',
    '--allow-tool=shell(node:*)',
    '--allow-tool=shell(npm:*)',
    '--allow-tool=shell(npx:*)',
    '--allow-tool=shell(git:*)',
    '--allow-tool=shell(powershell:*)',
    '--deny-tool=shell(git push)',
    '--deny-tool=shell(git tag)',
    '--deny-tool=shell(gh:*)',
    '--deny-tool=task',
    '--deny-tool=run_dynamic_workflow',
    '-p',
    prompt,
  ];
  const childEnv = addGitSafeDirectoryEnv(process.env, run.cwd);
  delete childEnv.GH_TOKEN;
  delete childEnv.GITHUB_TOKEN;
  const result = await runCommand(copilot, args, {
    cwd: run.cwd,
    env: childEnv,
    timeoutMs: 3_600_000,
    cancelPath: path.join(run.runDir, 'cancel.json'),
    stdoutPath: outputPath,
    stderrPath: path.join(run.runDir, 'mai-session.stderr.log'),
  });
  if (result.cancelled) {
    throw new WorkflowError('CANCELLED', 'MAI session was cancelled.');
  }
  if (result.timedOut || result.exitCode !== 0) {
    commandFailure('MAI_SESSION_FAILED', result, 'Pinned MAI Code 2 session failed.');
  }
  let proof;
  try {
    proof = readMaiSessionProof(sessionId);
  } catch (sessionError) {
    if (isRegularFile(usagePath)) {
      proof = validateMaiProof(safeReadJson(usagePath));
    } else {
      throw sessionError;
    }
  }
  return {
    source: 'copilot-cli',
    ...proof,
    usage_file: usagePath,
    output_file: outputPath,
  };
}

function changedFilesFromStatus(raw) {
  const files = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const rawName = line.slice(3).trim();
    const name = rawName.includes(' -> ') ? rawName.split(' -> ').pop().trim() : rawName;
    if (name && !files.includes(name)) {
      files.push(name);
    }
  }
  return files;
}

async function assertCapturedChangesAreCurrent(run) {
  const env = addGitSafeDirectoryEnv(process.env, run.cwd);
  const status = await runCommand(
    'git',
    ['status', '--porcelain=v1', '--untracked-files=all'],
    { cwd: run.cwd, env, timeoutMs: 30_000 },
  );
  if (status.exitCode !== 0) {
    commandFailure('GIT_STATUS_FAILED', status);
  }
  const changes = safeReadJson(path.join(run.runDir, 'changes.json'));
  const entries = [
    ...(Array.isArray(changes.added) ? changes.added : []),
    ...(Array.isArray(changes.modified) ? changes.modified : []),
    ...(Array.isArray(changes.deleted) ? changes.deleted : []),
  ];
  const expectedPaths = new Set(entries.map(entry => entry.path));
  const actualPaths = new Set(changedFilesFromStatus(status.stdout));
  if (
    expectedPaths.size !== actualPaths.size ||
    [...expectedPaths].some(entry => !actualPaths.has(entry))
  ) {
    throw new WorkflowError('CHANGE_SET_DRIFTED', 'The post-MAI file set changed after capture.', {
      expected: [...expectedPaths].sort(),
      actual: [...actualPaths].sort(),
    });
  }
  for (const entry of entries) {
    const target = path.join(run.cwd, ...entry.path.split('/'));
    if (entry.after_sha256) {
      let current = null;
      try {
        const stat = fs.lstatSync(target);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          current = sha256File(target);
        }
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          throw error;
        }
      }
      if (current !== entry.after_sha256) {
        throw new WorkflowError('CHANGE_SET_DRIFTED', `File changed after MAI capture: ${entry.path}`);
      }
    } else if (fs.existsSync(target)) {
      throw new WorkflowError('CHANGE_SET_DRIFTED', `Deleted file was recreated after MAI capture: ${entry.path}`);
    }
  }
}

function scanPathsForSecrets(root, files) {
  const hits = [];
  for (const rel of files) {
    const target = path.resolve(root, rel);
    if (!target.startsWith(`${path.resolve(root)}${path.sep}`) || !isRegularFile(target)) {
      continue;
    }
    let text;
    try {
      text = fs.readFileSync(target, 'utf8');
    } catch {
      continue;
    }
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(text)) {
        hits.push({ file: rel, pattern: String(pattern) });
      }
    }
  }
  return hits;
}

function resolveVsceCli(projectRoot) {
  const candidates = [
    path.join(projectRoot, 'node_modules', '@vscode', 'vsce', 'vsce'),
    process.env.AGY_BRIDGE_DEPS
      ? path.join(process.env.AGY_BRIDGE_DEPS, 'node_modules', '@vscode', 'vsce', 'vsce')
      : '',
    process.env.AGY_BRIDGE_LOCAL_DIR
      ? path.join(process.env.AGY_BRIDGE_LOCAL_DIR, 'node_modules', '@vscode', 'vsce', 'vsce')
      : '',
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'antigravity-vscode-bridge-dev', 'node_modules', '@vscode', 'vsce', 'vsce')
      : '',
    path.join(os.tmpdir(), 'agy-bridge-deps', 'node_modules', '@vscode', 'vsce', 'vsce'),
  ].filter(Boolean);
  const selected = candidates.find(isRegularFile);
  if (!selected) {
    throw new WorkflowError('VSCE_NOT_FOUND', 'Unable to locate @vscode/vsce for package-content verification.', {
      checked: candidates,
    });
  }
  return selected;
}

async function verifyRepository(run) {
  const verifyCwd = path.resolve(run.options.verifyCwd || run.cwd);
  if (!fs.existsSync(verifyCwd) || !fs.statSync(verifyCwd).isDirectory()) {
    throw new WorkflowError('INVALID_VERIFY_CWD', `Verification tree does not exist: ${verifyCwd}`);
  }
  const env = addGitSafeDirectoryEnv(process.env, verifyCwd);
  const commands = [
    { name: 'git-diff-check', command: 'git', args: ['diff', '--check'] },
    { name: 'tests', command: resolveExecutable('npm', run.options.npmPath), args: ['test'] },
    { name: 'package', command: resolveExecutable('npm', run.options.npmPath), args: ['run', 'package'] },
    { name: 'package-list', command: process.execPath, args: [resolveVsceCli(verifyCwd), 'ls', '--tree'] },
  ];
  const results = [];
  for (const entry of commands) {
    assertNotCancelled(run);
    const result = await runCommand(entry.command, entry.args, {
      cwd: verifyCwd,
      env,
      timeoutMs: 1_800_000,
      cancelPath: path.join(run.runDir, 'cancel.json'),
      stdoutPath: path.join(run.runDir, `${entry.name}.stdout.log`),
      stderrPath: path.join(run.runDir, `${entry.name}.stderr.log`),
    });
    results.push({
      name: entry.name,
      command: entry.command,
      exit_code: result.exitCode,
      timed_out: result.timedOut,
      stdout_tail: result.stdout.slice(-2000),
      stderr_tail: result.stderr.slice(-2000),
    });
    if (result.cancelled) {
      throw new WorkflowError('CANCELLED', `Verification was cancelled during ${entry.name}.`);
    }
    if (result.timedOut || result.exitCode !== 0) {
      throw new WorkflowError('VERIFICATION_FAILED', `${entry.name} failed with exit code ${result.exitCode}.`, {
        command: entry.name,
        result: results[results.length - 1],
      });
    }
  }
  const status = await runCommand('git', ['status', '--porcelain=v1', '--untracked-files=all'], {
    cwd: verifyCwd,
    env,
    timeoutMs: 30_000,
  });
  if (status.exitCode !== 0) {
    commandFailure('GIT_STATUS_FAILED', status);
  }
  const secretHits = scanPathsForSecrets(verifyCwd, changedFilesFromStatus(status.stdout));
  if (secretHits.length > 0) {
    throw new WorkflowError('SECRET_SCAN_FAILED', 'Potential credentials were found in changed files.', {
      hits: secretHits,
    });
  }
  return {
    cwd: verifyCwd,
    independent_candidate_tree: path.resolve(verifyCwd) !== path.resolve(run.cwd),
    commands: results,
    secret_scan: { status: 'ok', hits: 0 },
    post_change_status: parseGitStatus(status.stdout),
  };
}

function parsePatchVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) {
    throw new WorkflowError('INVALID_VERSION', `Unsupported package version: ${value}`);
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), raw: value };
}

function isPatchBump(before, after) {
  return after.major === before.major &&
    after.minor === before.minor &&
    after.patch === before.patch + 1;
}

async function getGitOutput(cwd, args, env) {
  const result = await runCommand('git', args, { cwd, env, timeoutMs: 60_000 });
  if (result.exitCode !== 0) {
    commandFailure('GIT_COMMAND_FAILED', result);
  }
  return result.stdout.trim();
}

async function getGhPersonalToken() {
  const tokenResult = await runCommand('gh', ['auth', 'token', '--user', 'MusingZone'], {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 30_000,
  });
  if (tokenResult.exitCode !== 0 || !tokenResult.stdout.trim()) {
    commandFailure('GITHUB_AUTH_REQUIRED', tokenResult, 'MusingZone gh authentication is unavailable.');
  }
  return tokenResult.stdout.trim();
}

function recordReleaseProgress(run, fields) {
  run.workflow.stages.release = {
    ...(run.workflow.stages.release || {}),
    status: 'running',
    ...fields,
    updated_at: nowIso(),
  };
  writeJsonAtomic(path.join(run.runDir, 'workflow.json'), run.workflow);
}

async function releaseRun(run) {
  if (run.baseline.entries.length > 0) {
    throw new WorkflowError(
      'DIRTY_WORKTREE_RELEASE_BLOCKED',
      'Automatic release refuses a repository that was dirty before the run.',
      { baseline_entries: run.baseline.entries.length },
    );
  }
  const env = addGitSafeDirectoryEnv(process.env, run.cwd);
  const branch = await getGitOutput(run.cwd, ['branch', '--show-current'], env);
  if (branch !== 'main') {
    throw new WorkflowError('RELEASE_BRANCH_BLOCKED', `Release requires main, observed ${branch}.`);
  }
  const afterPackage = safeReadJson(path.join(run.cwd, 'package.json'));
  const afterVersion = parsePatchVersion(afterPackage.version);
  const tag = `v${afterVersion.raw}`;
  const runMarker = `Workflow run: ${run.id}`;
  const changelog = fs.readFileSync(path.join(run.cwd, 'CHANGELOG.md'), 'utf8');
  if (!changelog.includes(`## [${afterVersion.raw}]`)) {
    throw new WorkflowError('CHANGELOG_RELEASE_BLOCKED', `CHANGELOG.md lacks ${afterVersion.raw}.`);
  }
  const status = await runCommand('git', ['status', '--porcelain=v1', '--untracked-files=all'], {
    cwd: run.cwd,
    env,
    timeoutMs: 30_000,
  });
  if (!parseGitStatus(status.stdout).length) {
    const headBody = await getGitOutput(run.cwd, ['log', '-1', '--format=%B'], env);
    if (!headBody.includes(runMarker)) {
      throw new WorkflowError('NO_CHANGES_TO_RELEASE', 'MAI stage produced no releasable changes.');
    }
  }
  const ghToken = await getGhPersonalToken();
  const authEnv = { ...env, GH_TOKEN: ghToken };
  const user = await runCommand('gh', ['api', 'user', '--jq', '.login'], {
    cwd: run.cwd,
    env: authEnv,
    timeoutMs: 30_000,
  });
  if (user.exitCode !== 0 || user.stdout.trim() !== 'MusingZone') {
    commandFailure('GITHUB_ACCOUNT_MISMATCH', user, 'The personal GitHub identity is not MusingZone.');
  }

  const previousRelease = run.workflow.stages.release || {};
  const headSha = await getGitOutput(run.cwd, ['rev-parse', 'HEAD'], env);
  const headBody = await getGitOutput(run.cwd, ['log', '-1', '--format=%B'], env);
  let commitSha = typeof previousRelease.commit === 'string' ? previousRelease.commit : null;
  if (headBody.includes(runMarker)) {
    if (commitSha && commitSha !== headSha) {
      throw new WorkflowError('RELEASE_RESUME_CONFLICT', 'Recorded commit no longer matches HEAD.', {
        expected: commitSha,
        head: headSha,
      });
    }
    commitSha = headSha;
  } else if (commitSha) {
    throw new WorkflowError('RELEASE_RESUME_CONFLICT', 'Recorded release commit is not the exact current HEAD.');
  }

  if (!commitSha) {
    await assertCapturedChangesAreCurrent(run);
    const headPackageRaw = await getGitOutput(run.cwd, ['show', 'HEAD:package.json'], env);
    const beforeVersion = parsePatchVersion(JSON.parse(headPackageRaw).version);
    if (!isPatchBump(beforeVersion, afterVersion)) {
      throw new WorkflowError('RELEASE_VERSION_BLOCKED', 'Only a patch bump is permitted by this workflow.', {
        before: beforeVersion.raw,
        after: afterVersion.raw,
      });
    }
    const existingLocalTag = await runCommand('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], {
      cwd: run.cwd,
      env,
      timeoutMs: 15_000,
    });
    if (existingLocalTag.exitCode === 0) {
      throw new WorkflowError('TAG_ALREADY_EXISTS', `${tag} already exists locally.`);
    }
    const staged = await runCommand('git', ['add', '-A'], { cwd: run.cwd, env, timeoutMs: 60_000 });
    if (staged.exitCode !== 0) {
      commandFailure('GIT_STAGE_FAILED', staged);
    }
    const stagedDiffCheck = await runCommand('git', ['diff', '--cached', '--check'], {
      cwd: run.cwd,
      env,
      timeoutMs: 60_000,
    });
    if (stagedDiffCheck.exitCode !== 0) {
      commandFailure('GIT_DIFF_CHECK_FAILED', stagedDiffCheck);
    }
    const commitMessagePath = path.join(run.runDir, 'commit-message.txt');
    writeText(
      commitMessagePath,
      [
        `Release ${afterVersion.raw}: adapt quota reset workflow`,
        '',
        runMarker,
        '',
        'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>',
        '',
      ].join('\n'),
    );
    const commit = await runCommand(
      'git',
      [
        '-c',
        'user.name=MusingZone',
        '-c',
        'user.email=musingzone@gmail.com',
        'commit',
        '-F',
        commitMessagePath,
      ],
      { cwd: run.cwd, env, timeoutMs: 60_000 },
    );
    if (commit.exitCode !== 0) {
      commandFailure('GIT_COMMIT_FAILED', commit);
    }
    commitSha = await getGitOutput(run.cwd, ['rev-parse', 'HEAD'], env);
    recordReleaseProgress(run, {
      version: afterVersion.raw,
      commit: commitSha,
      commit_created: true,
    });
  } else {
    const committedPackage = JSON.parse(await getGitOutput(run.cwd, ['show', `${commitSha}:package.json`], env));
    if (committedPackage.version !== afterVersion.raw) {
      throw new WorkflowError('RELEASE_RESUME_CONFLICT', 'Committed package version differs from the current workflow target.', {
        committed: committedPackage.version,
        current: afterVersion.raw,
      });
    }
    const resumedStatus = await runCommand(
      'git',
      ['status', '--porcelain=v1', '--untracked-files=all'],
      { cwd: run.cwd, env, timeoutMs: 30_000 },
    );
    if (parseGitStatus(resumedStatus.stdout).length > 0) {
      throw new WorkflowError('RELEASE_RESUME_DIRTY', 'Release resume refuses to overwrite new uncommitted work.');
    }
    recordReleaseProgress(run, {
      version: afterVersion.raw,
      commit: commitSha,
      commit_created: false,
    });
  }

  const existingTag = await runCommand('git', ['rev-parse', '-q', '--verify', `${tag}^{}`], {
    cwd: run.cwd,
    env,
    timeoutMs: 30_000,
  });
  if (existingTag.exitCode === 0) {
    if (existingTag.stdout.trim() !== commitSha) {
      throw new WorkflowError('TAG_ALREADY_EXISTS', `${tag} points to a different commit.`, {
        tag_commit: existingTag.stdout.trim(),
        expected: commitSha,
      });
    }
  } else {
    const tagResult = await runCommand('git', ['tag', '-a', tag, '-m', tag], {
      cwd: run.cwd,
      env,
      timeoutMs: 30_000,
    });
    if (tagResult.exitCode !== 0) {
      commandFailure('GIT_TAG_FAILED', tagResult);
    }
  }
  recordReleaseProgress(run, { tag, tag_verified: true });
  const push = await runCommand(
    'git',
    [
      '-c',
      'credential.helper=',
      '-c',
      'credential.helper=!gh auth git-credential',
      '-c',
      'credential.https://github.com.username=MusingZone',
      'push',
      '--atomic',
      'origin',
      'main',
      tag,
    ],
    { cwd: run.cwd, env: authEnv, timeoutMs: 300_000 },
  );
  if (push.exitCode !== 0) {
    commandFailure('GIT_PUSH_FAILED', push);
  }
  recordReleaseProgress(run, { pushed: true });
  let workflow = null;
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const list = await runCommand(
      'gh',
      ['run', 'list', '--workflow', 'release.yml', '--limit', '20', '--json', 'databaseId,headSha,event,status,conclusion,url'],
      { cwd: run.cwd, env: authEnv, timeoutMs: 60_000 },
    );
    if (list.exitCode === 0) {
      const candidates = JSON.parse(list.stdout);
      workflow = candidates.find(item => item.headSha === commitSha && item.event === 'push');
      if (workflow) {
        break;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 10_000));
  }
  if (!workflow) {
    throw new WorkflowError('RELEASE_WORKFLOW_NOT_FOUND', 'No release workflow appeared for the pushed commit.');
  }
  recordReleaseProgress(run, {
    workflow_id: workflow.databaseId,
    workflow_url: workflow.url,
  });
  const watch = await runCommand('gh', ['run', 'watch', String(workflow.databaseId), '--exit-status'], {
    cwd: run.cwd,
    env: authEnv,
    timeoutMs: 1_800_000,
  });
  if (watch.exitCode !== 0) {
    commandFailure('RELEASE_WORKFLOW_FAILED', watch, 'Release workflow did not pass.');
  }
  recordReleaseProgress(run, { workflow_conclusion: 'success' });
  const release = await runCommand('gh', ['release', 'view', tag, '--json', 'tagName,url,assets'], {
    cwd: run.cwd,
    env: authEnv,
    timeoutMs: 60_000,
  });
  if (release.exitCode !== 0) {
    commandFailure('RELEASE_VERIFY_FAILED', release);
  }
  const releaseJson = JSON.parse(release.stdout);
  if (releaseJson.tagName !== tag || !Array.isArray(releaseJson.assets) || releaseJson.assets.length === 0) {
    throw new WorkflowError('RELEASE_VERIFY_FAILED', 'GitHub release or VSIX asset is missing.', {
      release: releaseJson,
    });
  }
  return {
    commit: commitSha,
    tag,
    release_url: releaseJson.url,
    workflow_id: workflow.databaseId,
    workflow_url: workflow.url,
    assets: releaseJson.assets.map(asset => ({ name: asset.name, url: asset.url })),
    personal_account: 'MusingZone',
  };
}

function initializeRun(options, id, resumed = null) {
  const runDir = path.join(options.runsDir, id);
  if (resumed) {
    const workflow = safeReadJson(path.join(runDir, 'workflow.json'));
    const meta = safeReadJson(path.join(runDir, 'run_meta.json'));
    return {
      id,
      runDir,
      runsDir: options.runsDir,
      cwd: options.cwd,
      startedMono: Date.now(),
      startedAt: meta.started_at || nowIso(),
      status: 'running',
      detail: null,
      warnings: workflow.warnings || [],
      toolSteps: workflow.tool_steps || 0,
      quiet: options.quiet,
      options,
      workflow,
      context: workflow.context || null,
      baseline: workflow.baseline || { entries: [] },
      changesSummary: workflow.stages?.changes
        ? {
            counts: workflow.stages.changes.counts,
            lines: workflow.stages.changes.lines || { added: 0, deleted: 0 },
          }
        : null,
      meta: {
        ...meta,
        pid: process.pid,
        child_pid: null,
        resumed_at: nowIso(),
      },
    };
  }
  if (fs.existsSync(runDir)) {
    throw new WorkflowError('RUN_ID_EXISTS', `Run directory already exists: ${runDir}`, { run_id: id });
  }
  fs.mkdirSync(runDir, { recursive: false });
  const meta = {
    run_id: id,
    run_dir: runDir,
    pid: process.pid,
    child_pid: null,
    cwd: options.cwd,
    origin_cwd: options.cwd,
    started_at: nowIso(),
    started_epoch: Date.now() / 1000,
    finished_at: null,
    status: 'running',
    requested_model: null,
    conversation_id: null,
    source: 'wrapper',
  };
  const workflow = {
    schema_version: 1,
    run_id: id,
    run_dir: runDir,
    created_at: nowIso(),
    status: 'running',
    stages: {},
    warnings: [],
    context: null,
    baseline: null,
    tool_steps: 0,
  };
  writeText(
    path.join(runDir, 'brief.md'),
    [
      '# Quota-reset adaptation workflow',
      '',
      'Update Antigravity, detect a new quota epoch, run the approved lightweight Gemini smoke,',
      'hand adaptation work to a verified MAI Code 2 max session, verify, and optionally release.',
    ].join('\n'),
  );
  writeJsonAtomic(path.join(runDir, 'run_meta.json'), meta);
  writeJsonAtomic(path.join(runDir, 'workflow.json'), workflow);
  writeText(path.join(runDir, 'progress.jsonl'), '');
  return {
    id,
    runDir,
    runsDir: options.runsDir,
    cwd: options.cwd,
    startedMono: Date.now(),
    status: 'running',
    detail: null,
    warnings: workflow.warnings,
    toolSteps: 0,
    quiet: options.quiet,
    options,
    workflow,
    context: null,
    baseline: null,
    changesSummary: null,
    meta,
  };
}

function normalizeGitPath(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) {
    return null;
  }
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\/+/, '');
  const parts = normalized.split('/');
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.includes(':') ||
    parts.some(part => !part || part === '.' || part === '..')
  ) {
    return null;
  }
  return normalized;
}

function sha256File(target) {
  return crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
}

function assertNoSymlink(root, relativePath) {
  let current = path.resolve(root);
  for (const segment of relativePath.split('/')) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new WorkflowError('WORKFLOW_SYMLINK_CHANGE_BLOCKED', `Refusing to capture symlink: ${relativePath}`);
      }
    } catch (error) {
      if (error instanceof WorkflowError) {
        throw error;
      }
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return;
      }
      throw error;
    }
  }
}

async function listGitNameStatus(cwd, env) {
  const tracked = await runCommand('git', ['diff', 'HEAD', '--name-status', '-z'], {
    cwd,
    env,
    timeoutMs: 60_000,
  });
  if (tracked.exitCode !== 0) {
    commandFailure('GIT_CHANGE_LIST_FAILED', tracked);
  }
  const untracked = await runCommand(
    'git',
    ['ls-files', '--others', '--exclude-standard', '-z'],
    { cwd, env, timeoutMs: 30_000 },
  );
  if (untracked.exitCode !== 0) {
    commandFailure('GIT_UNTRACKED_LIST_FAILED', untracked);
  }
  const changes = new Map();
  const pieces = tracked.stdout.split('\0');
  for (let index = 0; index < pieces.length && pieces[index]; index += 1) {
    const status = pieces[index];
    const first = normalizeGitPath(pieces[index + 1]);
    if (!first) {
      continue;
    }
    const code = status.slice(0, 1).toUpperCase();
    if (code === 'R' || code === 'C') {
      const second = normalizeGitPath(pieces[index + 2]);
      index += 2;
      if (code === 'R' && first) {
        changes.set(first, 'D');
      }
      if (second) {
        changes.set(second, code === 'R' ? 'A' : 'A');
      }
      continue;
    }
    index += 1;
    changes.set(first, code === 'A' || code === 'D' ? code : 'M');
  }
  for (const raw of untracked.stdout.split('\0')) {
    const rel = normalizeGitPath(raw);
    if (rel) {
      changes.set(rel, 'A');
    }
  }
  return changes;
}

function readHeadBlob(cwd, relativePath, env) {
  const result = spawnSync('git', ['show', `HEAD:${relativePath}`], {
    cwd,
    env,
    windowsHide: true,
    encoding: null,
    maxBuffer: 50 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ||
      String(result.stderr || '').trim().slice(0, 500) ||
      `git show exited with ${result.status}`;
    throw new WorkflowError('GIT_BASELINE_READ_FAILED', detail, { path: relativePath });
  }
  return result.stdout;
}

export async function captureWorkflowChanges(run) {
  const env = addGitSafeDirectoryEnv(process.env, run.cwd);
  const nameStatus = await listGitNameStatus(run.cwd, env);
  const diff = await runCommand('git', ['diff', 'HEAD', '--binary'], {
    cwd: run.cwd,
    env,
    timeoutMs: 120_000,
  });
  if (diff.exitCode !== 0) {
    commandFailure('GIT_CHANGE_DIFF_FAILED', diff);
  }
  const diffFile = path.join(run.runDir, 'changes.diff');
  writeText(diffFile, diff.stdout);
  const baselineDir = path.join(run.runDir, 'baseline');
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [relativePath, kind] of [...nameStatus].sort(([a], [b]) => a.localeCompare(b))) {
    assertNoSymlink(run.cwd, relativePath);
    const target = path.join(run.cwd, ...relativePath.split('/'));
    let baselinePath = null;
    let beforeSha = null;
    let beforeSize = null;
    if (kind !== 'A') {
      const blob = readHeadBlob(run.cwd, relativePath, env);
      const kept = path.join(baselineDir, ...relativePath.split('/'));
      fs.mkdirSync(path.dirname(kept), { recursive: true });
      fs.writeFileSync(kept, blob);
      baselinePath = path.relative(run.runDir, kept).split(path.sep).join('/');
      beforeSha = crypto.createHash('sha256').update(blob).digest('hex');
      beforeSize = blob.length;
    }
    let afterSha = null;
    let afterSize = null;
    if (kind !== 'D') {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new WorkflowError('WORKFLOW_CHANGE_NOT_FILE', `Changed path is not a regular file: ${relativePath}`);
      }
      afterSha = sha256File(target);
      afterSize = stat.size;
    }
    const item = {
      path: relativePath,
      ...(beforeSha ? { before_sha256: beforeSha } : {}),
      ...(afterSha ? { after_sha256: afterSha } : {}),
      ...(beforeSize !== null ? { before_size: beforeSize } : {}),
      ...(afterSize !== null ? { after_size: afterSize } : {}),
      baseline_path: baselinePath,
    };
    if (kind === 'A') {
      added.push(item);
    } else if (kind === 'D') {
      deleted.push(item);
    } else {
      modified.push(item);
    }
  }
  const changes = {
    run_id: run.id,
    run_dir: run.runDir,
    cwd: run.cwd,
    captured_at: nowIso(),
    snapshot_truncated: false,
    snapshot_truncation_reason: null,
    counts: {
      added: added.length,
      modified: modified.length,
      deleted: deleted.length,
      total: added.length + modified.length + deleted.length,
    },
    lines: { added: 0, deleted: 0 },
    added,
    modified,
    deleted,
    diff_file: diffFile,
    baseline_dir: fs.existsSync(baselineDir) ? baselineDir : null,
    git_diff_stat: diff.stdout
      ? `${diff.stdout.split(/\r?\n/).filter(line => line.startsWith('diff --git ')).length} diff sections`
      : '',
  };
  writeJsonAtomic(path.join(run.runDir, 'changes.json'), changes);
  return {
    counts: changes.counts,
    lines: changes.lines,
    diff_file: diffFile,
    changes_file: path.join(run.runDir, 'changes.json'),
  };
}

async function updateAntigravity(run) {
  assertNotCancelled(run);
  const env = addGitSafeDirectoryEnv(process.env, run.cwd);
  const before = await runCommand(run.context.cli.executable, ['--version'], {
    cwd: run.cwd,
    env,
    timeoutMs: 15_000,
    cancelPath: path.join(run.runDir, 'cancel.json'),
  });
  if (before.exitCode !== 0) {
    commandFailure('AGY_VERSION_FAILED', before);
  }
  const update = await runCommand(run.context.cli.executable, ['update'], {
    cwd: run.cwd,
    env,
    timeoutMs: 600_000,
    cancelPath: path.join(run.runDir, 'cancel.json'),
  });
  if (update.cancelled) {
    throw new WorkflowError('CANCELLED', 'Antigravity update was cancelled.');
  }
  if (update.timedOut || update.exitCode !== 0) {
    commandFailure('AGY_UPDATE_FAILED', update, 'Antigravity update failed; later stages are blocked.');
  }
  const after = await runCommand(run.context.cli.executable, ['--version'], {
    cwd: run.cwd,
    env,
    timeoutMs: 15_000,
  });
  if (after.exitCode !== 0 || !after.stdout.trim()) {
    commandFailure('AGY_VERSION_FAILED', after);
  }
  return {
    before_version: before.stdout.trim().split(/\r?\n/)[0],
    after_version: after.stdout.trim().split(/\r?\n/)[0],
    update_output: update.stdout.trim().split(/\r?\n/).slice(-20),
  };
}

async function dryRun(options) {
  const context = await inspectCliContext(options);
  const state = parseState(options.stateDir);
  const completed = (state.completed_fingerprints || []).includes(context.quota.fingerprint);
  return {
    status: 'dry-run',
    would_run: !completed,
    duplicate: completed,
    state_dir: options.stateDir,
    runs_dir: options.runsDir,
    cwd: options.cwd,
    cli_path: context.cli.executable,
    cli_version: context.cli_version,
    model: context.model,
    model_effort: context.model_effort,
    model_selection_source: context.model_selection_source,
    model_policy_path: context.model_policy_path,
    available_models: context.models.map(item => item.slug),
    quota_source: context.quota.source,
    quota_fingerprint: context.quota.fingerprint,
    warnings: context.warnings,
    update_will_run: !completed,
  };
}

async function runWorkflow(options) {
  const resumedRunId = options.resume?.trim() || '';
  const requestedRunId = resumedRunId || options.runId?.trim() || makeRunId();
  if (!isValidRunId(requestedRunId)) {
    throw new WorkflowError(
      'INVALID_RUN_ID',
      `Invalid --${resumedRunId ? 'resume' : 'run-id'} value: ${requestedRunId}`,
    );
  }
  fs.mkdirSync(options.runsDir, { recursive: true });
  let run;
  let releaseLock = null;
  try {
    if (resumedRunId) {
      run = initializeRun(options, resumedRunId, true);
    } else {
      run = initializeRun(options, requestedRunId);
    }
    releaseLock = acquireLock(options.stateDir, run.id);
    emitProgress(run.runDir, run.startedMono, 'start', `start run_id=${run.id} cwd=${run.cwd}`, {
      run_id: run.id,
      cwd: run.cwd,
      resumed: Boolean(options.resume),
    }, run.quiet);
    run.meta.pid = process.pid;
    writeJsonAtomic(path.join(run.runDir, 'run_meta.json'), run.meta);
    if (!run.baseline) {
      run.baseline = await captureGitBaseline(run.cwd, run.runDir);
      run.workflow.baseline = run.baseline;
    }
    if (isStageComplete(run, 'preflight')) {
      run.context = run.workflow.context;
    } else {
      run.context = await inspectCliContext(options);
      run.workflow.context = {
        cli: run.context.cli,
        cli_version: run.context.cli_version,
        models: run.context.models,
        model: run.context.model,
        model_effort: run.context.model_effort,
        model_policy_path: run.context.model_policy_path,
        model_selection_source: run.context.model_selection_source,
        quota: run.context.quota,
        warnings: run.context.warnings,
      };
      run.warnings.push(...run.context.warnings);
      run.workflow.warnings = run.warnings;
      stageResult(run, 'preflight', {
        cli_version: run.context.cli_version,
        model: run.context.model,
        model_effort: run.context.model_effort,
        quota_fingerprint: run.context.quota.fingerprint,
        quota_source: run.context.quota.source,
      });
    }
    const state = parseState(options.stateDir);
    const completedFingerprints = Array.isArray(state.completed_fingerprints) ? state.completed_fingerprints : [];
    if (!options.force && completedFingerprints.includes(run.context.quota.fingerprint)) {
      finishRun(run, 'skipped_duplicate', 'This quota fingerprint was already completed.', {
        duplicate: true,
      });
      rememberState(options.stateDir, {
        last_run: { run_id: run.id, status: 'skipped_duplicate', finished_at: nowIso() },
      });
      return makeSummary(run, { duplicate: true });
    }
    if (run.baseline.entries.length > 0 && !options.allowDirty) {
      throw new WorkflowError(
        'DIRTY_WORKTREE_CONFLICT',
        'Automatic MAI editing is disabled while the repository is dirty; preserve the run and clean/commit user changes first.',
        { baseline_entries: run.baseline.entries.length, baseline_file: path.join(run.runDir, 'pre-existing-status.txt') },
      );
    }
    if (isStageComplete(run, 'update')) {
      emitProgress(run.runDir, run.startedMono, 'resume', 'resume update stage already complete', {}, run.quiet);
    } else {
      emitProgress(run.runDir, run.startedMono, 'stage', 'stage=update', {}, run.quiet);
      try {
        stageResult(run, 'update', await updateAntigravity(run));
      } catch (error) {
        noteStageError(run, 'update', error);
        throw error;
      }
    }
    if (isStageComplete(run, 'gemini_smoke')) {
      emitProgress(run.runDir, run.startedMono, 'resume', 'resume gemini_smoke stage already complete', {}, run.quiet);
    } else {
      emitProgress(run.runDir, run.startedMono, 'stage', `stage=gemini_smoke model=${run.context.model}`, {}, run.quiet);
      try {
        stageResult(run, 'gemini_smoke', await runSmoke(run, options));
      } catch (error) {
        noteStageError(run, 'gemini_smoke', error);
        throw error;
      }
    }
    if (isStageComplete(run, 'mai_code')) {
      emitProgress(run.runDir, run.startedMono, 'resume', 'resume mai_code stage already complete', {}, run.quiet);
    } else {
      emitProgress(run.runDir, run.startedMono, 'stage', 'stage=mai_code model=mai-code-2 effort=max', {}, run.quiet);
      try {
        stageResult(run, 'mai_code', await runMaiStage(run, options));
      } catch (error) {
        noteStageError(run, 'mai_code', error);
        throw error;
      }
    }
    if (run.baseline.entries.length === 0) {
      if (isStageComplete(run, 'changes')) {
        run.changesSummary = {
          counts: run.workflow.stages.changes.counts,
          lines: run.workflow.stages.changes.lines || { added: 0, deleted: 0 },
        };
      } else {
        emitProgress(run.runDir, run.startedMono, 'stage', 'stage=changes', {}, run.quiet);
        try {
          const changes = await captureWorkflowChanges(run);
          stageResult(run, 'changes', changes);
          run.changesSummary = { counts: changes.counts, lines: changes.lines };
        } catch (error) {
          noteStageError(run, 'changes', error);
          throw error;
        }
      }
    }
    emitProgress(run.runDir, run.startedMono, 'stage', 'stage=verification', {}, run.quiet);
    try {
      stageResult(run, 'verification', await verifyRepository(run));
    } catch (error) {
      noteStageError(run, 'verification', error);
      throw error;
    }
    let releaseResult = null;
    if (options.release) {
      emitProgress(run.runDir, run.startedMono, 'stage', 'stage=release', {}, run.quiet);
      try {
        releaseResult = await releaseRun(run);
        stageResult(run, 'release', releaseResult);
      } catch (error) {
        noteStageError(run, 'release', error);
        throw error;
      }
    }
    const finalStatus = run.warnings.length > 0 ? 'ok_with_warning' : 'ok';
    finishRun(run, finalStatus, null, { release: releaseResult });
    const refreshed = parseState(options.stateDir).completed_fingerprints || [];
    if (!refreshed.includes(run.context.quota.fingerprint)) {
      refreshed.push(run.context.quota.fingerprint);
    }
    rememberState(options.stateDir, {
      completed_fingerprints: refreshed.slice(-52),
      last_completed_fingerprint: run.context.quota.fingerprint,
      last_run: {
        run_id: run.id,
        status: finalStatus,
        finished_at: nowIso(),
        release: releaseResult,
      },
    });
    return makeSummary(run, { release: releaseResult });
  } catch (error) {
    if (run) {
      const code = error instanceof WorkflowError ? error.code : 'UNEXPECTED_ERROR';
      const status = code === 'CANCELLED' ? 'cancelled' : 'error';
      run.workflow.status = status;
      run.workflow.error = { code, detail: error.message, data: error.data || null };
      if (run.context) {
        run.workflow.context = run.context;
      }
      finishRun(run, status, error.message, { code, data: error.data || null });
      rememberState(options.stateDir, {
        last_run: { run_id: run.id, status, code, finished_at: nowIso() },
      });
    }
    throw error;
  } finally {
    releaseLock?.();
  }
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function vbsString(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function getTaskName(raw) {
  const name = String(raw || TASK_NAME_DEFAULT).trim().replace(/^\\+/, '');
  if (!name || name.includes('..') || name.includes('"')) {
    throw new WorkflowError('INVALID_TASK_NAME', `Unsupported scheduled task name: ${raw}`);
  }
  return name;
}

function makeWeeklyStartBoundary(day, time) {
  const now = new Date();
  const start = new Date(now);
  const delta = (day - start.getDay() + 7) % 7;
  start.setDate(start.getDate() + (delta || 7));
  start.setHours(time.hour, time.minute, 0, 0);
  if (start <= now) {
    start.setDate(start.getDate() + 7);
  }
  const pad = value => String(value).padStart(2, '0');
  return `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}T${pad(start.getHours())}:${pad(start.getMinutes())}:00`;
}

function weekdayXml(day) {
  return [
    '<Sunday />',
    '<Monday />',
    '<Tuesday />',
    '<Wednesday />',
    '<Thursday />',
    '<Friday />',
    '<Saturday />',
  ][day];
}

async function getCurrentUserSid() {
  const result = await runCommand('whoami', ['/user', '/fo', 'list'], {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0) {
    commandFailure('TASK_USER_LOOKUP_FAILED', result);
  }
  const match = /(?:^|\n)\s*SID\s*:\s*(S-[0-9-]+)\s*(?:\n|$)/i.exec(result.stdout);
  if (!match) {
    throw new WorkflowError('TASK_USER_LOOKUP_FAILED', 'Could not resolve the current Windows user SID.');
  }
  return match[1];
}

export function buildTaskXml({
  taskName,
  userSid,
  startBoundary,
  weekday,
  commandPath,
  taskArguments,
}) {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${xmlEscape(TASK_DESCRIPTION)}</Description>`,
    '    <Author>Antigravity Bridge</Author>',
    `    <URI>\\${xmlEscape(taskName)}</URI>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    `      <StartBoundary>${xmlEscape(startBoundary)}</StartBoundary>`,
    '      <Delay>PT1M</Delay>',
    '      <Enabled>true</Enabled>',
    '    </LogonTrigger>',
    '    <CalendarTrigger>',
    `      <StartBoundary>${xmlEscape(startBoundary)}</StartBoundary>`,
    '      <Enabled>true</Enabled>',
    '      <ScheduleByWeek>',
    `        <DaysOfWeek>${weekdayXml(weekday)}</DaysOfWeek>`,
    '        <WeeksInterval>1</WeeksInterval>',
    '      </ScheduleByWeek>',
    '    </CalendarTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${xmlEscape(userSid)}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>',
    '    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>true</Hidden>',
    '    <ExecutionTimeLimit>PT4H</ExecutionTimeLimit>',
    '    <Priority>6</Priority>',
    '    <RestartOnFailure><Interval>PT10M</Interval><Count>6</Count></RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(commandPath)}</Command>`,
    `      <Arguments>${xmlEscape(taskArguments)}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n');
}

export function buildHiddenLauncherVbs(nodePath, args) {
  const pieces = [
    'Set shell = CreateObject("WScript.Shell")',
    'Dim command',
    `command = Chr(34) & ${vbsString(nodePath)} & Chr(34)`,
  ];
  for (const arg of args) {
    pieces.push(`command = command & " " & Chr(34) & ${vbsString(arg)} & Chr(34)`);
  }
  pieces.push('shell.Run command, 0, False');
  return `${pieces.join('\r\n')}\r\n`;
}

async function queryTask(taskName) {
  const result = await runCommand('schtasks.exe', ['/Query', '/TN', taskName, '/XML'], {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 30_000,
  });
  if (result.exitCode === 0) {
    return { exists: true, xml: result.stdout, exit_code: 0 };
  }
  const text = `${result.stderr}\n${result.stdout}`;
  if (/cannot find|specified task name/i.test(text)) {
    return { exists: false, xml: '', exit_code: result.exitCode };
  }
  commandFailure('TASK_QUERY_FAILED', result);
}

async function installTask(options, repair = false) {
  if (process.platform !== 'win32') {
    throw new WorkflowError('TASK_SCHEDULER_UNSUPPORTED', 'Task Scheduler installation is supported only on Windows.');
  }
  const taskName = getTaskName(options.taskName);
  const existing = await queryTask(taskName);
  if (existing.exists) {
    const managed = existing.xml.includes(TASK_DESCRIPTION) && existing.xml.includes(path.basename(SCRIPT_PATH));
    if (!managed) {
      throw new WorkflowError('TASK_NAME_CONFLICT', `Existing task ${taskName} is not managed by Antigravity Bridge.`, {
        task_name: taskName,
      });
    }
    if (!repair) {
      return { status: 'already_installed', task_name: taskName, managed: true };
    }
  }
  const day = parseWeekday(options.resetDay);
  const time = parseLocalTime(options.resetTime);
  const userSid = await getCurrentUserSid();
  const nodePath = process.execPath;
  const launcherDir = path.join(options.stateDir, 'scheduler');
  const launcherPath = path.join(launcherDir, 'run-quota-cycle.vbs');
  const launchArgs = [
    SCRIPT_PATH,
    'run',
    '--cwd',
    options.cwd,
    '--state-dir',
    options.stateDir,
    '--runs-dir',
    options.runsDir,
    '--model-policy',
    expandEnvPath(options.modelPolicyPath || DEFAULT_MODEL_POLICY_PATH),
    '--reset-day',
    options.resetDay,
    '--reset-time',
    options.resetTime,
    '--quiet',
    '--release',
  ];
  if (options.cliPath) {
    launchArgs.push('--cli-path', expandEnvPath(options.cliPath));
  }
  if (options.copilotPath) {
    launchArgs.push('--copilot-path', expandEnvPath(options.copilotPath));
  }
  const startBoundary = makeWeeklyStartBoundary(day, time);
  const wscriptPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
  const taskXml = buildTaskXml({
    taskName,
    userSid,
    startBoundary,
    weekday: day,
    commandPath: wscriptPath,
    taskArguments: `"${launcherPath}"`,
  });
  const xmlPath = path.join(launcherDir, 'quota-reset-task.xml');
  if (options.dryRun) {
    return {
      status: 'dry-run',
      task_name: taskName,
      launcher_path: launcherPath,
      xml_path: xmlPath,
      start_boundary: startBoundary,
      weekly_day: options.resetDay,
      user_sid: userSid,
      launch_args: launchArgs,
      task_xml: taskXml,
    };
  }
  fs.mkdirSync(launcherDir, { recursive: true });
  writeText(launcherPath, buildHiddenLauncherVbs(nodePath, launchArgs));
  fs.writeFileSync(xmlPath, `\uFEFF${taskXml}`, { encoding: 'utf16le' });
  const createArgs = ['/Create', '/TN', taskName, '/XML', xmlPath];
  if (repair && existing.exists) {
    createArgs.push('/F');
  }
  const result = await runCommand('schtasks.exe', createArgs, {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 60_000,
  });
  if (result.exitCode !== 0) {
    commandFailure('TASK_INSTALL_FAILED', result);
  }
  const verified = await queryTask(taskName);
  if (!verified.exists || !verified.xml.includes(TASK_DESCRIPTION)) {
    throw new WorkflowError('TASK_INSTALL_VERIFY_FAILED', `Scheduled task ${taskName} could not be verified.`);
  }
  return {
    status: repair ? 'repaired' : 'installed',
    task_name: taskName,
    launcher_path: launcherPath,
    xml_path: xmlPath,
    start_boundary: startBoundary,
    weekly_day: options.resetDay,
    silent: true,
  };
}

async function uninstallTask(options) {
  if (process.platform !== 'win32') {
    throw new WorkflowError('TASK_SCHEDULER_UNSUPPORTED', 'Task Scheduler removal is supported only on Windows.');
  }
  const taskName = getTaskName(options.taskName);
  const existing = await queryTask(taskName);
  if (!existing.exists) {
    return { status: 'not_installed', task_name: taskName };
  }
  if (!existing.xml.includes(TASK_DESCRIPTION) || !existing.xml.includes(path.basename(SCRIPT_PATH))) {
    throw new WorkflowError('TASK_NAME_CONFLICT', `Refusing to remove unmanaged task ${taskName}.`);
  }
  if (options.dryRun) {
    return { status: 'dry-run', task_name: taskName, action: 'delete' };
  }
  const result = await runCommand('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0) {
    commandFailure('TASK_UNINSTALL_FAILED', result);
  }
  const launcherDir = path.join(options.stateDir, 'scheduler');
  for (const name of ['run-quota-cycle.vbs', 'quota-reset-task.xml']) {
    const target = path.join(launcherDir, name);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  }
  return { status: 'uninstalled', task_name: taskName, preserved_state_dir: options.stateDir };
}

async function queryStatus(options) {
  const state = parseState(options.stateDir);
  const lockPath = path.join(options.stateDir, 'active.lock');
  const lock = safeReadJson(lockPath, false);
  let task = { supported: process.platform === 'win32', installed: false, task_name: getTaskName(options.taskName) };
  if (process.platform === 'win32') {
    try {
      const result = await queryTask(task.task_name);
      task = { ...task, installed: result.exists, managed: result.exists && result.xml.includes(TASK_DESCRIPTION) };
    } catch (error) {
      task = { ...task, error: error.message };
    }
  }
  return {
    status: lock && isProcessAlive(lock.pid) ? 'running' : 'idle',
    state_dir: options.stateDir,
    active: lock && isProcessAlive(lock.pid) ? lock : null,
    stale_lock: Boolean(lock && !isProcessAlive(lock.pid)),
    last_run: state.last_run || null,
    completed_fingerprints: state.completed_fingerprints || [],
    task,
  };
}

async function cancelRun(options) {
  if (!options.runId?.trim() || !isValidRunId(options.runId.trim())) {
    throw new WorkflowError('INVALID_RUN_ID', 'cancel requires the exact --run-id shown by status.');
  }
  const runDir = path.join(options.runsDir, options.runId.trim());
  const meta = safeReadJson(path.join(runDir, 'run_meta.json'));
  if (meta.finished_at) {
    throw new WorkflowError('RUN_ALREADY_FINISHED', `Run ${options.runId} is already finished.`, { run_dir: runDir });
  }
  writeJsonAtomic(path.join(runDir, 'cancel.json'), {
    cancelled: true,
    run_id: options.runId.trim(),
    reason: options.reason || 'cancelled through agy-quota-cycle cancel',
    requested_at: nowIso(),
  });
  return { status: 'cancel_requested', run_id: options.runId.trim(), run_dir: runDir };
}

function printResult(result, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function parseArgs(argv) {
  const [subcommand, ...rest] = argv;
  const options = {
    subcommand,
    cwd: process.cwd(),
    stateDir: null,
    runsDir: null,
    cliPath: '',
    runnerPath: DEFAULT_RUNNER_PATH,
    copilotPath: '',
    npmPath: '',
    verifyCwd: '',
    modelPolicyPath: DEFAULT_MODEL_POLICY_PATH,
    model: '',
    resetDay: 'MON',
    resetTime: '00:15',
    taskName: TASK_NAME_DEFAULT,
    smokeRunDir: '',
    maiProof: '',
    runId: '',
    resume: '',
    reason: '',
    force: false,
    release: false,
    allowDirty: false,
    quiet: false,
    json: false,
    dryRun: false,
  };
  const valueFlags = new Set([
    '--cwd',
    '--state-dir',
    '--runs-dir',
    '--cli-path',
    '--runner-path',
    '--copilot-path',
    '--npm-path',
    '--verify-cwd',
    '--model-policy',
    '--model',
    '--reset-day',
    '--reset-time',
    '--task-name',
    '--smoke-run-dir',
    '--mai-proof',
    '--run-id',
    '--resume',
    '--reason',
  ]);
  const next = index => {
    if (index + 1 >= rest.length) {
      throw new WorkflowError('INVALID_ARGUMENT', `Missing value for ${rest[index]}`);
    }
    return rest[index + 1];
  };
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (valueFlags.has(flag)) {
      const value = next(index);
      index += 1;
      const key = {
        '--cwd': 'cwd',
        '--state-dir': 'stateDir',
        '--runs-dir': 'runsDir',
        '--cli-path': 'cliPath',
        '--runner-path': 'runnerPath',
        '--copilot-path': 'copilotPath',
        '--npm-path': 'npmPath',
        '--verify-cwd': 'verifyCwd',
        '--model-policy': 'modelPolicyPath',
        '--model': 'model',
        '--reset-day': 'resetDay',
        '--reset-time': 'resetTime',
        '--task-name': 'taskName',
        '--smoke-run-dir': 'smokeRunDir',
        '--mai-proof': 'maiProof',
        '--run-id': 'runId',
        '--resume': 'resume',
        '--reason': 'reason',
      }[flag];
      options[key] = value;
      continue;
    }
    switch (flag) {
      case '--force':
        options.force = true;
        break;
      case '--release':
        options.release = true;
        break;
      case '--allow-dirty':
        options.allowDirty = true;
        break;
      case '--quiet':
        options.quiet = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      default:
        throw new WorkflowError('INVALID_ARGUMENT', `Unknown option: ${flag}`);
    }
  }
  options.cwd = path.resolve(options.cwd);
  options.verifyCwd = options.verifyCwd ? path.resolve(expandEnvPath(options.verifyCwd)) : '';
  options.stateDir = path.resolve(options.stateDir ? expandEnvPath(options.stateDir) : getDefaultStateDir());
  options.runsDir = path.resolve(options.runsDir ? expandEnvPath(options.runsDir) : getDefaultRunsDir());
  if (!fs.existsSync(options.cwd) || !fs.statSync(options.cwd).isDirectory()) {
    throw new WorkflowError('INVALID_CWD', `Workspace does not exist: ${options.cwd}`);
  }
  return options;
}

function printHelp() {
  process.stdout.write([
    'Usage: node agy-quota-cycle.mjs <command> [options]',
    '',
    'Commands:',
    '  dry-run          Probe update/model/quota metadata and show whether this fingerprint would run.',
    '  run              Execute update -> Gemini smoke -> MAI Code 2 max -> verification -> optional release.',
    '  status           Show persistent state, active lock, and managed Task Scheduler status.',
    '  cancel           Request cancellation for an exact --run-id.',
    '  install-task     Install the current-user, hidden Windows scheduled task.',
    '  repair-task      Repair a previously managed scheduled task.',
    '  uninstall-task   Remove only the managed scheduled task.',
    '  verify-mai       Verify an exact Copilot session --run-id as MAI Code 2 max (read-only).',
    '',
    'Common options: --cwd <dir> --state-dir <dir> --runs-dir <dir> --cli-path <path>',
    '                --model-policy <json> --model <exact-slug> --reset-day MON --reset-time 00:15',
    '                --task-name <name> --json --quiet',
    'Run options:    --runner-path <path> --copilot-path <path> --npm-path <path>',
    '                --verify-cwd <candidate-tree>',
    '                --smoke-run-dir <exact-dir> --mai-proof <json> --force --release',
    '                --allow-dirty --run-id <id> --resume <id>',
    'Cancel:         cancel --run-id <exact-id> [--reason <text>]',
    'Task options:   --dry-run',
    '',
    'Automatic editing refuses a dirty worktree. Imported smoke/MAI evidence is reserved for the current,',
    'already-verified foreground handoff. The workflow never silently upgrades model/provider.',
  ].join('\n'));
}

export async function main(argv = process.argv.slice(2)) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    printHelp();
    return;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    const result = {
      status: 'error',
      code: error instanceof WorkflowError ? error.code : 'UNEXPECTED_ERROR',
      detail: error.message,
    };
    printResult(result, true);
    process.exitCode = 2;
    return;
  }
  try {
    let result;
    switch (options.subcommand) {
      case 'dry-run':
        result = await dryRun(options);
        break;
      case 'run':
        result = await runWorkflow(options);
        break;
      case 'status':
        result = await queryStatus(options);
        break;
      case 'cancel':
        result = await cancelRun(options);
        break;
      case 'install-task':
        result = await installTask(options, false);
        break;
      case 'repair-task':
        result = await installTask(options, true);
        break;
      case 'uninstall-task':
        result = await uninstallTask(options);
        break;
      case 'verify-mai':
        if (!options.runId?.trim()) {
          throw new WorkflowError('INVALID_RUN_ID', 'verify-mai requires --run-id <exact-session-id>.');
        }
        result = readMaiSessionProof(options.runId.trim());
        break;
      default:
        throw new WorkflowError('INVALID_COMMAND', `Unknown command "${options.subcommand}".`);
    }
    printResult(result, options.json);
  } catch (error) {
    const result = {
      status: 'error',
      code: error instanceof WorkflowError ? error.code : 'UNEXPECTED_ERROR',
      detail: error.message,
      ...(error instanceof WorkflowError && error.data ? { data: error.data } : {}),
    };
    printResult(result, true);
    process.exitCode = result.code === 'INVALID_COMMAND' || result.code === 'INVALID_ARGUMENT' ? 2 : 1;
  }
}

const isDirectRun = process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  main().catch(error => {
    process.stdout.write(`${JSON.stringify({
      status: 'error',
      code: 'UNEXPECTED_ERROR',
      detail: error.message,
    }, null, 2)}\n`);
    process.exitCode = 1;
  });
}
