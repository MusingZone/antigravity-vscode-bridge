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
const DEFAULT_RESCUE_POLICY_PATH = path.resolve(SCRIPT_DIR, '..', 'quota-rescue-policy.json');
const DEFAULT_RUNNER_PATH = path.join(SCRIPT_DIR, 'agy-bridge-runner.mjs');
const TASK_DESCRIPTION =
  'Antigravity Bridge quota-reset adaptation workflow (schema v1; managed by agy-quota-cycle.mjs)';
const TASK_NAME_DEFAULT = 'Antigravity Bridge\\Quota Reset Adaptation';
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAI_MODEL = 'mai-code-2';
const MAI_EFFORT = 'max';
const MAI_CREDIT_LIMIT = 3000;
const MAI_STAGE_CREDIT_LIMIT = 2000;
const MAI_RESCUE_CREDIT_LIMIT = 1000;
const DEFAULT_RESET_DAY = 'FRI';
const MODEL_WARNING_RE =
  /\bMODEL_DOWNGRADE(?:_ACTIVE)?\b|\bMODEL_SELECTION_MISMATCH\b|\bPROXY_FALLBACK\b|\b429\b|RESOURCE_EXHAUSTED|spending[\s_-]+limit|quota[\s_-]+(?:exceeded|exhausted|limit|reached)|rate[\s_-]+limit|usage[\s_-]+limit/i;
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
];
const RESCUE_OUTCOMES = new Set(['resolved', 'failed', 'needs_user', 'not_needed']);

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

export function resolveHeadlessCopilot(explicitPath = '') {
  const checked = [];
  const accept = candidate => {
    if (!candidate) {
      return false;
    }
    const resolved = path.resolve(expandEnvPath(candidate));
    checked.push(resolved);
    if (!isRegularFile(resolved) || resolved.toLowerCase().includes(`${path.sep}copilot-shim${path.sep}`)) {
      return false;
    }
    if (path.extname(resolved).toLowerCase() === '.cmd') {
      const loader = path.join(
        path.dirname(resolved),
        'node_modules',
        '@github',
        'copilot',
        'npm-loader.js',
      );
      checked.push(loader);
      return isRegularFile(loader) ? loader : false;
    }
    return resolved;
  };
  if (explicitPath?.trim()) {
    const selected = accept(explicitPath.trim());
    if (!selected) {
      throw new WorkflowError('COPILOT_HEADLESS_NOT_FOUND', `Configured headless Copilot CLI is unavailable: ${explicitPath}`, {
        checked,
      });
    }
    return selected;
  }
  if (process.env.COPILOT_CLI_PATH?.trim()) {
    const selected = accept(process.env.COPILOT_CLI_PATH.trim());
    if (selected) {
      return selected;
    }
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    for (const candidate of [
      path.join(appData, 'npm', 'copilot.cmd'),
      path.join(appData, 'npm', 'copilot.exe'),
    ]) {
      const selected = accept(candidate);
      if (selected) {
        return selected;
      }
    }
  }
  const names = process.platform === 'win32' ? ['copilot.cmd', 'copilot.exe'] : ['copilot'];
  for (const raw of (process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1').trim();
    if (!dir) {
      continue;
    }
    for (const name of names) {
      const selected = accept(path.join(dir, name));
      if (selected) {
        return selected;
      }
    }
  }
  throw new WorkflowError(
    'COPILOT_HEADLESS_NOT_FOUND',
    'No standalone headless Copilot CLI was found; the VS Code copilot-shim GUI launcher is intentionally excluded.',
    { checked },
  );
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
      if (process.platform === 'win32') {
        try {
          spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 30_000,
          });
        } catch {
          // Process already exited.
        }
      } else {
        try {
          child.kill('SIGTERM');
        } catch {
          // Process already exited.
        }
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
  const day = String(raw || DEFAULT_RESET_DAY).trim().toUpperCase();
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
  const weekday = options.resetWeekday ?? 5;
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

function parseWeeklyFallbackFingerprint(raw) {
  const match = /^weekly-local-v1:(.+):(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})$/.exec(String(raw || ''));
  if (!match) {
    return null;
  }
  const [year, month, day, hour, minute] = match[2]
    .match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/)
    .slice(1)
    .map(Number);
  return {
    fingerprint: raw,
    timezone: match[1],
    local_epoch: match[2],
    calendar_ms: Date.UTC(year, month - 1, day, hour, minute),
  };
}

export function migrateCompletedFallbackFingerprint(state, quota) {
  const current = parseWeeklyFallbackFingerprint(quota?.fingerprint);
  const previous = parseWeeklyFallbackFingerprint(state?.last_completed_fingerprint);
  if (
    !current ||
    !previous ||
    current.timezone !== previous.timezone ||
    previous.calendar_ms <= current.calendar_ms ||
    previous.calendar_ms - current.calendar_ms >= 7 * 86_400_000
  ) {
    return { migrated: false, current: current?.fingerprint || null, previous: previous?.fingerprint || null };
  }
  const completed = Array.isArray(state.completed_fingerprints) ? [...state.completed_fingerprints] : [];
  if (!completed.includes(previous.fingerprint)) {
    return { migrated: false, reason: 'previous fingerprint is not in completed history' };
  }
  if (completed.includes(current.fingerprint)) {
    return {
      migrated: false,
      adopt_completed: true,
      previous: previous.fingerprint,
      current: current.fingerprint,
    };
  }
  completed.push(current.fingerprint);
  return {
    migrated: true,
    previous: previous.fingerprint,
    current: current.fingerprint,
    completed_fingerprints: completed.slice(-52),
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

export function loadRescuePolicy(policyPath = DEFAULT_RESCUE_POLICY_PATH) {
  const resolved = path.resolve(expandEnvPath(policyPath));
  const policy = safeReadJson(resolved);
  if (
    policy.schema_version !== 1 ||
    policy.enabled !== true ||
    policy.model !== MAI_MODEL ||
    policy.reasoning_effort !== MAI_EFFORT
  ) {
    throw new WorkflowError('INVALID_RESCUE_POLICY', 'Rescue policy must pin MAI Code 2 max.', {
      policy_path: resolved,
    });
  }
  if (
    !Number.isInteger(policy.max_ai_credits) ||
    policy.max_ai_credits <= 0 ||
    policy.max_ai_credits > MAI_RESCUE_CREDIT_LIMIT
  ) {
    throw new WorkflowError('INVALID_RESCUE_POLICY', `Rescue credit limit must be at most ${MAI_RESCUE_CREDIT_LIMIT}.`, {
      policy_path: resolved,
    });
  }
  for (const key of ['max_per_day', 'cooldown_minutes', 'no_ai_cooldown_minutes', 'timeout_minutes']) {
    if (!Number.isInteger(policy[key]) || policy[key] <= 0) {
      throw new WorkflowError('INVALID_RESCUE_POLICY', `Rescue policy field ${key} must be a positive integer.`, {
        policy_path: resolved,
      });
    }
  }
  if (
    !Number.isInteger(policy.notify_after_model_failures) ||
    policy.notify_after_model_failures < 2
  ) {
    throw new WorkflowError(
      'INVALID_RESCUE_POLICY',
      'notify_after_model_failures must be at least 2.',
      { policy_path: resolved },
    );
  }
  if (
    !Array.isArray(policy.eligible_stages) ||
    policy.eligible_stages.length === 0 ||
    !Array.isArray(policy.excluded_codes)
  ) {
    throw new WorkflowError('INVALID_RESCUE_POLICY', 'Rescue policy stage/code lists are invalid.', {
      policy_path: resolved,
    });
  }
  return { ...policy, path: resolved };
}

function sanitizeRescueText(value, limit = 4000) {
  let text = String(value ?? '');
  text = text.replace(
    /[A-Za-z]:[\\/](?:[^\\/\s,;]+[\\/])*[^\\/\s,;]+/g,
    '[local-path]',
  );
  text = text.replace(
    /(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})/g,
    '[secret-redacted]',
  );
  return text.trim().slice(0, limit);
}

export function shouldRequestAiRescue(policy, stage, code, dirtyEntries = 0) {
  if (!policy?.enabled || dirtyEntries > 0 || !policy.eligible_stages?.includes(stage)) {
    return false;
  }
  if (policy.excluded_codes?.includes(code)) {
    return false;
  }
  return !(
    String(code).startsWith('RELEASE_') ||
    String(code).startsWith('GITHUB_') ||
    String(code).startsWith('INVALID_')
  );
}

export function rescueBudgetWithinLimit(mainCredits, rescueCredits) {
  return (
    Number.isInteger(mainCredits) &&
    Number.isInteger(rescueCredits) &&
    mainCredits > 0 &&
    rescueCredits > 0 &&
    mainCredits + rescueCredits <= MAI_CREDIT_LIMIT
  );
}

export function validateRescueResult(result) {
  if (!result || typeof result !== 'object' || !RESCUE_OUTCOMES.has(result.outcome)) {
    throw new WorkflowError('AI_RESCUE_INVALID_RESULT', 'AI rescue result.json is missing a supported outcome.');
  }
  const summary = sanitizeRescueText(result.summary, 600);
  if (!summary) {
    throw new WorkflowError('AI_RESCUE_INVALID_RESULT', 'AI rescue result.json requires a summary.');
  }
  const followup = sanitizeRescueText(result.followup, 300);
  if (result.outcome === 'needs_user' && !followup) {
    throw new WorkflowError('AI_RESCUE_INVALID_RESULT', 'AI rescue needs_user requires one concrete follow-up action.');
  }
  return {
    outcome: result.outcome,
    summary,
    actions: Array.isArray(result.actions)
      ? result.actions.slice(0, 30).map(item => sanitizeRescueText(item, 500))
      : [],
    followup,
  };
}

export function rescueNotificationDecision(state, kind, result, threshold = 2) {
  if (result?.outcome === 'needs_user' && result.followup) {
    return {
      notify: true,
      reason: 'needs_user',
      state: `AI rescue needs one action: ${sanitizeRescueText(result.followup, 240)}`,
    };
  }
  if (result?.outcome !== 'failed' || result.no_ai === true) {
    return { notify: false, reason: 'silent-result' };
  }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const failures = (state.rescue_events || []).filter(event => {
    const at = Date.parse(event.at);
    return event.kind === kind &&
      event.status === 'completed' &&
      event.outcome === 'failed' &&
      event.no_ai !== true &&
      Number.isFinite(at) &&
      at >= cutoff;
  });
  if (failures.length >= threshold) {
    return {
      notify: true,
      reason: 'repeated_failure',
      state: `AI rescue failed ${failures.length} verified attempts; the exact workflow remains blocked`,
    };
  }
  return { notify: false, reason: 'failure-held-for-retry', failures: failures.length };
}

function defaultRescueNotifierPath() {
  if (process.env.PASEO_PUSH_SCRIPT?.trim()) {
    return expandEnvPath(process.env.PASEO_PUSH_SCRIPT.trim());
  }
  return path.join(
    os.homedir(),
    '.copilot',
    'skills',
    'paseo-phone-push',
    'scripts',
    'paseo_push.py',
  );
}

async function maybeNotifyRescue(run, options, kind, rescue, policy) {
  const state = parseState(options.stateDir);
  const decision = rescueNotificationDecision(
    state,
    kind,
    rescue,
    policy.notify_after_model_failures || 2,
  );
  if (!decision.notify) {
    return {
      attempted: false,
      ...decision,
    };
  }
  const notifier = path.resolve(options.rescueNotifierPath || defaultRescueNotifierPath());
  if (!isRegularFile(notifier)) {
    return {
      attempted: false,
      ...decision,
      delivery: 'unavailable',
    };
  }
  const python = options.pythonPath ? expandEnvPath(options.pythonPath) : 'python';
  const result = await runCommand(python, [
    notifier,
    '--prefix',
    '【Antigravity】',
    '--run-id',
    run.id,
    '--stage',
    'final',
    '--state',
    decision.state,
    '--no-terminal',
  ], {
    cwd: run.cwd,
    env: process.env,
    timeoutMs: 90_000,
    stdoutPath: path.join(run.runDir, 'rescue-notification.stdout.log'),
    stderrPath: path.join(run.runDir, 'rescue-notification.stderr.log'),
  });
  return {
    attempted: true,
    ...decision,
    exit_code: result.exitCode,
    delivery: result.stdout.trim().split(/\r?\n/).pop() || (result.exitCode === 0 ? 'accepted' : 'failed'),
  };
}

export function rescueBlockReason(state, kind, policy, runId) {
  const now = Date.now();
  const events = Array.isArray(state.rescue_events) ? state.rescue_events : [];
  const perDay = events.filter(event => {
    const at = Date.parse(event.at);
    return Number.isFinite(at) && at >= now - 86_400_000 && event.no_ai !== true;
  });
  if (perDay.length >= policy.max_per_day) {
    return `daily rescue cap ${policy.max_per_day} reached`;
  }
  for (const event of [...events].reverse()) {
    if (event.status === 'running') {
      const at = Date.parse(event.at);
      if (
        Number.isFinite(at) &&
        at + (2 * policy.timeout_minutes + 5) * 60_000 > now
      ) {
        return `another AI rescue is in flight (${path.basename(event.incident || runId)})`;
      }
    }
    if (event.kind !== kind) {
      continue;
    }
    const at = Date.parse(event.at);
    const cooldown = event.no_ai === true
      ? policy.no_ai_cooldown_minutes
      : policy.cooldown_minutes;
    if (Number.isFinite(at) && at + cooldown * 60_000 > now) {
      return `cooldown for ${kind}`;
    }
  }
  return null;
}

function upsertRescueEvent(stateDir, incident, fields) {
  const state = parseState(stateDir);
  const events = Array.isArray(state.rescue_events) ? [...state.rescue_events] : [];
  const index = events.findIndex(event => event.incident === incident);
  if (index >= 0) {
    events[index] = { ...events[index], ...fields };
  } else {
    events.push({ incident, ...fields });
  }
  const weekAgo = Date.now() - 7 * 86_400_000;
  return rememberState(stateDir, {
    rescue_events: events
      .filter(event => !Number.isFinite(Date.parse(event.at)) || Date.parse(event.at) >= weekAgo)
      .slice(-100),
  });
}

function lastFailedStage(run) {
  const entries = Object.entries(run.workflow.stages || {});
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const [stage, result] = entries[index];
    if (result?.status === 'error') {
      return { stage, result };
    }
  }
  return null;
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
  const copilot = resolveHeadlessCopilot(options.copilotPath);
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
    String(MAI_STAGE_CREDIT_LIMIT),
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

function buildAiRescueBrief(run, stage, failure, incidentDir, policy) {
  const evidencePath = path.join(incidentDir, 'evidence.json');
  const briefPath = path.join(incidentDir, 'brief.md');
  const resultPath = path.join(incidentDir, 'result.json');
  const evidence = {
    run_id: run.id,
    stage,
    error_code: failure.code,
    detail: sanitizeRescueText(failure.detail, 1200),
    antigravity_before: run.workflow.stages?.update?.before_version || null,
    antigravity_after: run.workflow.stages?.update?.after_version || null,
    selected_model: run.context?.model || null,
    quota_source: run.context?.quota?.source || null,
    quota_fingerprint: run.context?.quota?.fingerprint || null,
    workflow_file: path.join(run.runDir, 'workflow.json'),
    baseline_file: path.join(run.runDir, 'pre-existing-status.txt'),
  };
  writeJsonAtomic(evidencePath, evidence);
  const stageRequirements = stage === 'mai_code'
    ? [
        '## Original MAI coding-stage requirements',
        '',
        buildMaiPrompt(run),
      ]
    : [];
  writeText(
    briefPath,
    [
      `# Quota-reset workflow AI rescue: ${stage} / ${failure.code}`,
      '',
      `- Deadline: ${policy.timeout_minutes} minutes.`,
      `- Run ID: ${run.id}`,
      '- This is a single bounded recovery session. Do not create subagents or any other AI session.',
      '',
      '## Objective',
      '',
      'Diagnose and minimally repair the verified workflow failure so the same exact run can be resumed.',
      'Preserve all pre-existing user changes and do not modify unrelated behavior.',
      '',
      '## Required checks',
      '',
      '1. Read `JOURNAL.md`, `docs/QUOTA-RESET-WORKFLOW.md`, the workflow script, focused tests, and the sanitized evidence.',
      '2. Fix only a repository/tooling/configuration cause that can be independently tested.',
      '3. Run the smallest focused tests and the normal repository verification commands needed to prove the repair.',
      '4. Never retry or hide quota/rate-limit, model mismatch, authentication, dirty-worktree, or release errors.',
      '5. Never commit, push, tag, publish, switch gh accounts, send a phone push, or start another model.',
      '6. Do not claim success until local commands and state evidence prove it.',
      '',
      ...stageRequirements,
      '',
      '## Mandatory result',
      '',
      `Write UTF-8 JSON to ${resultPath} with exactly this contract:`,
      '',
      '```json',
      '{"outcome":"resolved | failed | needs_user | not_needed","summary":"short privacy-safe result","actions":["verified actions"],"followup":"one action only, or empty"}',
      '```',
      '',
      'Use `needs_user` only for one concrete required human action. A successful result only authorizes the parent workflow to resume; it cannot authorize release.',
      '',
      `Evidence: ${evidencePath}`,
      `Original workflow: ${path.join(run.runDir, 'workflow.json')}`,
    ].join('\n'),
  );
  return { briefPath, evidencePath, resultPath };
}

async function runAiRescue(run, options, stage, originalError) {
  const policy = loadRescuePolicy(options.rescuePolicyPath || DEFAULT_RESCUE_POLICY_PATH);
  const code = originalError instanceof WorkflowError ? originalError.code : 'UNEXPECTED_ERROR';
  const reservedMainCredits = Number(
    run.workflow.stages?.mai_code?.max_ai_credits || MAI_STAGE_CREDIT_LIMIT,
  );
  if (!rescueBudgetWithinLimit(reservedMainCredits, policy.max_ai_credits)) {
    return {
      attempted: false,
      outcome: 'blocked',
      detail: `AI rescue would exceed the ${MAI_CREDIT_LIMIT}-credit cumulative run ceiling.`,
      code: 'AI_RESCUE_BUDGET_BLOCKED',
      reserved_main_credits: reservedMainCredits,
      rescue_credit_limit: policy.max_ai_credits,
    };
  }
  if (
    options.noAiRescue ||
    !shouldRequestAiRescue(policy, stage, code, run.baseline?.entries?.length || 0)
  ) {
    return {
      attempted: false,
      outcome: 'not_eligible',
      detail: options.noAiRescue ? 'AI rescue disabled for this run' : 'Failure is not eligible for AI rescue.',
    };
  }
  if (run.workflow.rescue_attempts >= 1) {
    return {
      attempted: false,
      outcome: 'blocked',
      detail: 'This exact run already used its single AI rescue attempt.',
    };
  }
  const state = parseState(options.stateDir);
  const kind = `${stage}:${code}`;
  const blocked = rescueBlockReason(state, kind, policy, run.id);
  if (blocked) {
    return { attempted: false, outcome: 'blocked', detail: blocked };
  }
  let copilot;
  try {
    copilot = resolveHeadlessCopilot(options.copilotPath);
  } catch (error) {
    const incidentRoot = path.join(options.stateDir, 'rescue', 'incidents');
    fs.mkdirSync(incidentRoot, { recursive: true });
    const incident = path.join(
      incidentRoot,
      `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${stage}-${code}-noai`,
    );
    fs.mkdirSync(incident, { recursive: false });
    const detail = sanitizeRescueText(error.message, 800);
    writeJsonAtomic(path.join(incident, 'evidence.json'), {
      run_id: run.id,
      stage,
      code,
      outcome: 'no_ai',
      detail,
    });
    upsertRescueEvent(options.stateDir, incident, {
      at: nowIso(),
      kind,
      run_id: run.id,
      stage,
      code,
      status: 'completed',
      completed_at: nowIso(),
      outcome: 'failed',
      no_ai: true,
      detail,
    });
    run.workflow.rescue_attempts = (run.workflow.rescue_attempts || 0) + 1;
    run.workflow.rescue = {
      status: 'blocked',
      outcome: 'blocked',
      detail,
      incident,
      code: error.code,
      no_ai: true,
      finished_at: nowIso(),
    };
    writeJsonAtomic(path.join(run.runDir, 'workflow.json'), run.workflow);
    return {
      attempted: false,
      outcome: 'blocked',
      detail,
      code: error.code,
      no_ai: true,
      incident,
    };
  }
  const incidentRoot = path.join(options.stateDir, 'rescue', 'incidents');
  fs.mkdirSync(incidentRoot, { recursive: true });
  const incident = path.join(
    incidentRoot,
    `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${stage}-${code}`,
  );
  fs.mkdirSync(incident, { recursive: false });
  const incidentFiles = buildAiRescueBrief(run, stage, {
    code,
    detail: originalError.message,
  }, incident, policy);
  const sessionId = crypto.randomUUID();
  const startedAt = nowIso();
  upsertRescueEvent(options.stateDir, incident, {
    at: startedAt,
    kind,
    run_id: run.id,
    stage,
    code,
    session_id: sessionId,
    status: 'running',
    model: policy.model,
    reasoning_effort: policy.reasoning_effort,
  });
  run.workflow.rescue_attempts = (run.workflow.rescue_attempts || 0) + 1;
  run.workflow.rescue = {
    status: 'running',
    incident,
    session_id: sessionId,
    started_at: startedAt,
    stage,
    code,
  };
  writeJsonAtomic(path.join(run.runDir, 'workflow.json'), run.workflow);
  const outputPath = path.join(incident, 'copilot-output.jsonl');
  const usagePath = path.join(incident, 'copilot-usage.json');
  const args = [
    '-C',
    run.cwd,
    '--add-dir',
    incident,
    '--session-id',
    sessionId,
    '--name',
    `${run.id}-ai-rescue-${stage}`,
    '--model',
    policy.model,
    '--reasoning-effort',
    policy.reasoning_effort,
    '--max-ai-credits',
    String(policy.max_ai_credits),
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
    `Read ${incidentFiles.briefPath} and complete the bounded AI rescue autonomously. Write ${incidentFiles.resultPath} exactly as instructed.`,
  ];
  const rescueEnv = addGitSafeDirectoryEnv(process.env, run.cwd);
  delete rescueEnv.GH_TOKEN;
  delete rescueEnv.GITHUB_TOKEN;
  rescueEnv.AGY_AI_RESCUE_INCIDENT = incident;
  let commandResult;
  let rescueResult;
  let proof;
  let noAi = false;
  try {
    commandResult = await runCommand(copilot, args, {
      cwd: run.cwd,
      env: rescueEnv,
      timeoutMs: policy.timeout_minutes * 60_000,
      cancelPath: path.join(run.runDir, 'cancel.json'),
      stdoutPath: outputPath,
      stderrPath: path.join(incident, 'copilot.stderr.log'),
    });
    if (commandResult.cancelled) {
      noAi = true;
      throw new WorkflowError('CANCELLED', 'AI rescue was cancelled.');
    }
    if (commandResult.timedOut) {
      noAi = true;
      throw new WorkflowError('AI_RESCUE_TIMEOUT', `AI rescue timed out after ${policy.timeout_minutes} minutes.`);
    }
    if (commandResult.exitCode !== 0) {
      noAi = true;
      commandFailure('AI_RESCUE_FAILED', commandResult, 'AI rescue process failed to start or complete.');
    }
    proof = readMaiSessionProof(sessionId);
    if (!isRegularFile(incidentFiles.resultPath)) {
      noAi = true;
      throw new WorkflowError('AI_RESCUE_INVALID_RESULT', 'AI rescue ended without result.json.');
    }
    rescueResult = validateRescueResult(safeReadJson(incidentFiles.resultPath));
  } catch (rescueError) {
    const rescueFailure = {
      attempted: true,
      outcome: 'failed',
      detail: sanitizeRescueText(rescueError.message, 800),
      incident,
      session_id: sessionId,
      no_ai: noAi,
      code: rescueError instanceof WorkflowError ? rescueError.code : 'UNEXPECTED_ERROR',
    };
    upsertRescueEvent(options.stateDir, incident, {
      status: 'completed',
      completed_at: nowIso(),
      outcome: 'failed',
      no_ai: noAi,
      detail: rescueFailure.detail,
    });
    const notification = await maybeNotifyRescue(run, options, kind, rescueFailure, policy);
    rescueFailure.notification = notification;
    run.workflow.rescue = {
      ...run.workflow.rescue,
      status: 'failed',
      ...rescueFailure,
      finished_at: nowIso(),
    };
    writeJsonAtomic(path.join(run.runDir, 'workflow.json'), run.workflow);
    upsertRescueEvent(options.stateDir, incident, {
      notification,
    });
    return rescueFailure;
  }
  const completed = {
    attempted: true,
    ...rescueResult,
    incident,
    session_id: sessionId,
    model: proof.model,
    reasoning_effort: proof.reasoning_effort,
    max_ai_credits: proof.max_ai_credits,
  };
  upsertRescueEvent(options.stateDir, incident, {
    status: 'completed',
    completed_at: nowIso(),
    outcome: rescueResult.outcome,
    no_ai: false,
  });
  completed.notification = await maybeNotifyRescue(run, options, kind, completed, policy);
  run.workflow.rescue = {
    status: rescueResult.outcome,
    ...completed,
    finished_at: nowIso(),
  };
  writeJsonAtomic(path.join(run.runDir, 'workflow.json'), run.workflow);
  upsertRescueEvent(options.stateDir, incident, {
    notification: completed.notification,
  });
  return completed;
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
        finished_at: null,
        status: 'running',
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
  const migration = migrateCompletedFallbackFingerprint(state, context.quota);
  const completed = migration.migrated ||
    (state.completed_fingerprints || []).includes(context.quota.fingerprint);
  const warnings = [...context.warnings];
  if (migration.migrated) {
    warnings.push({
      code: 'QUOTA_FINGERPRINT_SCHEDULE_MIGRATED',
      detail: `The completed ${migration.previous} maps to ${migration.current} within the same weekly cycle.`,
    });
  }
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
    warnings,
    update_will_run: !completed,
    schedule_migration: migration.migrated ? migration : null,
  };
}

function simulationScript(target, body) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body, 'utf8');
}

function createSimulationFixture(root) {
  const workspace = path.join(root, 'workspace');
  const tools = path.join(root, 'tools');
  const stateFile = path.join(root, 'agy-version.json');
  const failMarker = path.join(root, 'fail-verification.once');
  const copilotHome = path.join(root, 'copilot-home');
  const fakeAgy = path.join(tools, 'fake-agy.mjs');
  const fakeCopilot = path.join(tools, 'fake-copilot.mjs');
  const fakeNpm = path.join(tools, 'fake-npm.mjs');
  const fakeVsce = path.join(workspace, 'node_modules', '@vscode', 'vsce', 'vsce');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(tools, { recursive: true });
  fs.mkdirSync(copilotHome, { recursive: true });
  writeJsonAtomic(stateFile, { version: '1.6.3', update_count: 0 });
  simulationScript(
    fakeAgy,
    [
      "import fs from 'node:fs';",
      `const statePath = ${JSON.stringify(stateFile)};`,
      "const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));",
      'const args = process.argv.slice(2);',
      "if (args.includes('--version')) { console.log(state.version); process.exit(0); }",
      "if (args[0] === 'update') {",
      "  state.update_count += 1;",
      "  state.version = '1.6.4';",
      "  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\\n', 'utf8');",
      "  console.log('Updated Antigravity 1.6.3 -> 1.6.4');",
      '  process.exit(0);',
      '}',
      "if (args[0] === 'models') {",
      "  console.log('gemini-4-hydrogen-low\\tGemini Hydrogen (Low)');",
      '  process.exit(0);',
      '}',
      "if (args[0] === 'usage') {",
      "  console.log(JSON.stringify({cycle_start:'2026-12-18T00:15:00+08:00',reset_at:'2026-12-25T00:15:00+08:00'}));",
      '  process.exit(0);',
      '}',
      "const modelIndex = args.indexOf('--model');",
      "const model = modelIndex >= 0 ? args[modelIndex + 1] : 'gemini-4-hydrogen-low';",
      "console.log(JSON.stringify({event:'init',conversation_id:'quota-update-simulation',init:{model,permission_mode:'default'}}));",
      "console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'quota-update-simulation',response:JSON.stringify({status:'ok',model,repo_changes:0}),usage:{input_tokens:12,output_tokens:8,thinking_tokens:4,total_tokens:24}}}));",
      'process.exit(0);',
    ].join('\n') + '\n',
  );
  simulationScript(
    fakeCopilot,
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const args = process.argv.slice(2);',
      "const valueAfter = flag => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : ''; };",
      "const sessionId = valueAfter('--session-id') || 'simulation-session';",
      "const model = valueAfter('--model') || 'mai-code-2';",
      "const effort = valueAfter('--reasoning-effort') || 'max';",
      "const creditLimit = Number(valueAfter('--max-ai-credits') || 3000);",
      "const copilotHome = process.env.COPILOT_HOME || path.join(process.env.USERPROFILE || '', '.copilot');",
      "const sessionDir = path.join(copilotHome, 'session-state', sessionId);",
      'fs.mkdirSync(sessionDir, { recursive: true });',
      "fs.writeFileSync(path.join(sessionDir, 'argv.json'), JSON.stringify(args), 'utf8');",
      "const events = [",
      "  {type:'session.start',data:{sessionId,selectedModel:model,reasoningEffort:effort,sessionLimits:{maxAiCredits:creditLimit}}},",
      "  {type:'session.usage_record',data:{usage:{model,reasoningEffort:effort,reasoningTokens:2,inputTokens:24,outputTokens:8}}}",
      '];',
      "fs.writeFileSync(path.join(sessionDir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\\n') + '\\n', 'utf8');",
      "const usagePath = valueAfter('--usage-output-file');",
      "if (usagePath) fs.writeFileSync(usagePath, JSON.stringify({session_id:sessionId,model,reasoning_effort:effort,max_ai_credits:creditLimit}), 'utf8');",
      "const incident = process.env.AGY_AI_RESCUE_INCIDENT;",
      'if (incident) {',
      "  fs.writeFileSync(path.join(incident, 'result.json'), JSON.stringify({outcome:'resolved',summary:'Simulated verification failure repaired and ready for independent resume.',actions:['verified update compatibility','cleared the one-shot test failure'],followup:''}, null, 2) + '\\n', 'utf8');",
      "  if (process.env.AGY_SIMULATION_VERIFY_FAIL) fs.rmSync(process.env.AGY_SIMULATION_VERIFY_FAIL, {force:true});",
      "  console.log(JSON.stringify({status:'ok',rescue:true,session_id:sessionId}));",
      '  process.exit(0);',
      '}',
      "fs.appendFileSync(path.join(process.cwd(), 'adapter.txt'), `\\nMAI adaptation simulation ${model}/${effort}\\n`, 'utf8');",
      "console.log(JSON.stringify({status:'ok',implementation:true,session_id:sessionId}));",
      'process.exit(0);',
    ].join('\n') + '\n',
  );
  simulationScript(
    fakeNpm,
    [
      "import fs from 'node:fs';",
      "const args = process.argv.slice(2);",
      "if (args[0] === 'test' && process.env.AGY_SIMULATION_VERIFY_FAIL && fs.existsSync(process.env.AGY_SIMULATION_VERIFY_FAIL)) {",
      "  console.error('injected verification failure');",
      '  process.exit(1);',
      '}',
      "if (args[0] === 'test') console.log('simulation tests: pass');",
      "if (args[0] === 'run' && args[1] === 'package') console.log('simulation package: pass');",
      'process.exit(0);',
    ].join('\n') + '\n',
  );
  simulationScript(
    fakeVsce,
    [
      "console.log('simulation package contents: adapter.txt, package.json');",
      'process.exit(0);',
    ].join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(workspace, 'package.json'),
    JSON.stringify({ name: 'agy-quota-simulation', version: '1.0.0', private: true }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(path.join(workspace, 'adapter.txt'), 'base adapter\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Simulation\n', 'utf8');
  const git = args => {
    const result = spawnSync('git', args, {
      cwd: workspace,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.status !== 0) {
      throw new WorkflowError('SIMULATION_SETUP_FAILED', (result.stderr || result.stdout).trim(), {
        command: ['git', ...args].join(' '),
      });
    }
  };
  git(['init', '-q']);
  git(['config', 'user.name', 'Simulation']);
  git(['config', 'user.email', 'simulation@example.invalid']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'baseline']);
  fs.writeFileSync(failMarker, 'fail verification once\n', 'utf8');
  return {
    workspace,
    stateDir: path.join(root, 'state'),
    runsDir: path.join(root, 'runs'),
    copilotHome,
    stateFile,
    failMarker,
    fakeAgy,
    fakeCopilot,
    fakeNpm,
  };
}

async function simulateUpdate(options) {
  if (options.injectFailure !== 'verification') {
    throw new WorkflowError(
      'INVALID_ARGUMENT',
      `simulate-update currently supports --inject-failure verification, received ${options.injectFailure}.`,
    );
  }
  const root = options.simulationDir
    ? path.resolve(expandEnvPath(options.simulationDir))
    : fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-update-simulation-'));
  if (options.simulationDir && fs.existsSync(root)) {
    throw new WorkflowError('SIMULATION_DIR_EXISTS', `Simulation directory must not exist: ${root}`);
  }
  fs.mkdirSync(root, { recursive: true });
  const previousEnv = {
    COPILOT_HOME: process.env.COPILOT_HOME,
    AGY_SIMULATION_VERIFY_FAIL: process.env.AGY_SIMULATION_VERIFY_FAIL,
  };
  let finalResult = null;
  try {
    const fixture = createSimulationFixture(root);
    process.env.COPILOT_HOME = fixture.copilotHome;
    process.env.AGY_SIMULATION_VERIFY_FAIL = fixture.failMarker;
    const runId = `quota-update-simulation-${Date.now()}`;
    const common = {
      subcommand: 'run',
      cwd: fixture.workspace,
      stateDir: fixture.stateDir,
      runsDir: fixture.runsDir,
      cliPath: fixture.fakeAgy,
      runnerPath: expandEnvPath(options.runnerPath || DEFAULT_RUNNER_PATH),
      copilotPath: fixture.fakeCopilot,
      npmPath: fixture.fakeNpm,
      verifyCwd: fixture.workspace,
      modelPolicyPath: expandEnvPath(options.modelPolicyPath || DEFAULT_MODEL_POLICY_PATH),
      rescuePolicyPath: expandEnvPath(options.rescuePolicyPath || DEFAULT_RESCUE_POLICY_PATH),
      model: '',
      resetDay: DEFAULT_RESET_DAY,
      resetTime: '00:15',
      taskName: options.taskName,
      smokeRunDir: '',
      maiProof: '',
      runId,
      resume: '',
      reason: '',
      force: false,
      release: false,
      allowDirty: false,
      quiet: true,
      json: true,
      dryRun: false,
      noAiRescue: false,
    };
    const preflight = await dryRun(common);
    let restartRequired = null;
    try {
      await runWorkflow({ ...common });
    } catch (error) {
      if (!(error instanceof WorkflowError) || error.code !== 'RESCUE_RESTART_REQUIRED') {
        throw error;
      }
      restartRequired = error.data;
    }
    if (!restartRequired?.pending_resume?.run_id) {
      throw new WorkflowError('SIMULATION_RESCUE_NOT_EXERCISED', 'The simulated fault did not request an AI-rescue resume.');
    }
    const resumed = await runWorkflow({ ...common, runId: '', resume: '' });
    const duplicate = await runWorkflow({
      ...common,
      runId: `${runId}-duplicate`,
      resume: '',
    });
    const workflow = safeReadJson(path.join(fixture.runsDir, runId, 'workflow.json'));
    const state = parseState(fixture.stateDir);
    const simulatedAgyState = safeReadJson(fixture.stateFile);
    if (
      workflow.stages.update?.before_version !== '1.6.3' ||
      workflow.stages.update?.after_version !== '1.6.4'
    ) {
      throw new WorkflowError('SIMULATION_UPDATE_NOT_OBSERVED', 'The simulated update transition was not captured.');
    }
    if (workflow.rescue?.outcome !== 'resolved') {
      throw new WorkflowError('SIMULATION_RESCUE_FAILED', 'AI rescue was not independently resolved.');
    }
    if (resumed.status !== 'ok' || duplicate.status !== 'skipped_duplicate') {
      throw new WorkflowError('SIMULATION_RESUME_FAILED', 'Resume or duplicate suppression did not complete as expected.', {
        resumed_status: resumed.status,
        duplicate_status: duplicate.status,
      });
    }
    const maiSessionDir = path.join(
      fixture.copilotHome,
      'session-state',
      workflow.stages.mai_code.session_id,
    );
    const maiArgs = safeReadJson(path.join(maiSessionDir, 'argv.json'));
    if (!Array.isArray(maiArgs) || maiArgs.includes('--trust-folder')) {
      throw new WorkflowError(
        'SIMULATION_MAI_ARGUMENTS_INVALID',
        'MAI simulation used an unsupported trust-folder/session-id combination.',
      );
    }
    const rescueSessionDir = path.join(
      fixture.copilotHome,
      'session-state',
      workflow.rescue.session_id,
    );
    const rescueArgs = safeReadJson(path.join(rescueSessionDir, 'argv.json'));
    const addDirIndex = Array.isArray(rescueArgs) ? rescueArgs.indexOf('--add-dir') : -1;
    if (
      addDirIndex < 0 ||
      path.resolve(rescueArgs[addDirIndex + 1] || '') !== path.resolve(workflow.rescue.incident)
    ) {
      throw new WorkflowError(
        'SIMULATION_RESCUE_ARGUMENTS_INVALID',
        'AI rescue did not authorize its exact incident directory.',
      );
    }
    finalResult = {
      status: 'ok',
      simulation: 'antigravity-update-with-ai-rescue',
      preflight_status: preflight.status,
      run_id: runId,
      update: {
        before_version: workflow.stages.update.before_version,
        after_version: workflow.stages.update.after_version,
        changed: workflow.stages.update.before_version !== workflow.stages.update.after_version,
        update_count: simulatedAgyState.update_count,
      },
      smoke: {
        status: workflow.stages.gemini_smoke.status,
        model: workflow.stages.gemini_smoke.model,
      },
      mai: {
        status: workflow.stages.mai_code.status,
        model: workflow.stages.mai_code.model,
        effort: workflow.stages.mai_code.reasoning_effort,
        max_ai_credits: workflow.stages.mai_code.max_ai_credits,
        session_id: workflow.stages.mai_code.session_id,
        arguments_verified: true,
      },
      ai_rescue: {
        exercised: true,
        outcome: workflow.rescue.outcome,
        session_id: workflow.rescue.session_id,
        max_ai_credits: workflow.rescue.max_ai_credits,
        incident_directory_verified: true,
        incident: options.keepSimulation ? workflow.rescue.incident : null,
      },
      resume: {
        status: resumed.status,
        run_id: resumed.run_id,
      },
      duplicate: {
        status: duplicate.status,
        run_id: duplicate.run_id,
      },
      verification: workflow.stages.verification,
      reset_day: DEFAULT_RESET_DAY,
      state: {
        pending_resume: state.pending_resume,
        completed_fingerprints: state.completed_fingerprints?.length || 0,
        rescue_events: state.rescue_events?.length || 0,
      },
      simulation_root: options.keepSimulation ? root : null,
      cleaned: !options.keepSimulation,
    };
    return finalResult;
  } finally {
    if (previousEnv.COPILOT_HOME === undefined) {
      delete process.env.COPILOT_HOME;
    } else {
      process.env.COPILOT_HOME = previousEnv.COPILOT_HOME;
    }
    if (previousEnv.AGY_SIMULATION_VERIFY_FAIL === undefined) {
      delete process.env.AGY_SIMULATION_VERIFY_FAIL;
    } else {
      process.env.AGY_SIMULATION_VERIFY_FAIL = previousEnv.AGY_SIMULATION_VERIFY_FAIL;
    }
    if (!options.keepSimulation && fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

async function runWorkflow(options) {
  if (!options.resume?.trim() && !options.runId?.trim()) {
    const pendingState = parseState(options.stateDir);
    const pending = pendingState.pending_resume;
    if (pending?.run_id && isValidRunId(pending.run_id)) {
      const pendingMetaPath = path.join(options.runsDir, pending.run_id, 'run_meta.json');
      if (isRegularFile(pendingMetaPath)) {
        const pendingMeta = safeReadJson(pendingMetaPath);
        if (path.resolve(pendingMeta.cwd || '') === path.resolve(options.cwd)) {
          options.resume = pending.run_id;
        }
      }
    }
  }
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
    const migration = migrateCompletedFallbackFingerprint(state, run.context.quota);
    if (migration.migrated) {
      const warning = {
        code: 'QUOTA_FINGERPRINT_SCHEDULE_MIGRATED',
        detail: `Mapped the previously completed ${migration.previous} to ${migration.current} within the same weekly cycle.`,
      };
      if (!run.warnings.some(item => item.code === warning.code)) {
        run.warnings.push(warning);
        run.workflow.warnings = run.warnings;
      }
      const updatedState = rememberState(options.stateDir, {
        completed_fingerprints: migration.completed_fingerprints,
        last_completed_fingerprint: migration.current,
        schedule_migrations: [
          ...((state.schedule_migrations || []).slice(-19)),
          {
            from: migration.previous,
            to: migration.current,
            migrated_at: nowIso(),
          },
        ],
      });
      Object.assign(state, updatedState);
    } else if (migration.adopt_completed) {
      Object.assign(state, rememberState(options.stateDir, {
        last_completed_fingerprint: migration.current,
      }));
    }
    const completedFingerprints = Array.isArray(state.completed_fingerprints) ? state.completed_fingerprints : [];
    if (!options.force && completedFingerprints.includes(run.context.quota.fingerprint)) {
      finishRun(run, 'skipped_duplicate', 'This quota fingerprint was already completed.', {
        duplicate: true,
      });
      const pendingMatches = state.pending_resume?.run_id === run.id;
      rememberState(options.stateDir, {
        ...(pendingMatches ? { pending_resume: null } : {}),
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
      pending_resume: null,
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
      const failed = lastFailedStage(run);
      if (failed && status === 'error') {
        const rescue = await runAiRescue(run, options, failed.stage, error).catch(rescueError => ({
          attempted: true,
          outcome: 'failed',
          detail: sanitizeRescueText(rescueError.message, 800),
          no_ai: true,
        }));
        if (rescue.code === 'CANCELLED') {
          run.workflow.status = 'cancelled';
          run.workflow.error = {
            code: 'CANCELLED',
            detail: rescue.detail || 'AI rescue was cancelled.',
          };
          finishRun(run, 'cancelled', run.workflow.error.detail, {
            code: 'CANCELLED',
            rescue,
          });
          rememberState(options.stateDir, {
            last_run: { run_id: run.id, status: 'cancelled', code: 'CANCELLED', finished_at: nowIso() },
          });
          throw new WorkflowError('CANCELLED', run.workflow.error.detail, { rescue });
        }
        if (rescue.outcome === 'resolved' || rescue.outcome === 'not_needed') {
          if (failed.stage === 'mai_code') {
            stageResult(run, 'mai_code', {
              source: 'ai-rescue',
              session_id: rescue.session_id,
              model: rescue.model || MAI_MODEL,
              reasoning_effort: rescue.reasoning_effort || MAI_EFFORT,
              max_ai_credits: rescue.max_ai_credits || MAI_RESCUE_CREDIT_LIMIT,
            });
          }
          if (failed.stage === 'verification' && run.workflow.stages.changes) {
            delete run.workflow.stages.changes;
            run.changesSummary = null;
          }
          run.workflow.status = 'rescue_pending_resume';
          run.workflow.error = {
            code: 'RESCUE_RESTART_REQUIRED',
            detail: error.message,
            original_code: code,
          };
          writeJsonAtomic(path.join(run.runDir, 'workflow.json'), run.workflow);
          const pendingResume = {
            run_id: run.id,
            cwd: run.cwd,
            incident: rescue.incident || null,
            stage: failed.stage,
            original_code: code,
            requested_at: nowIso(),
          };
          rememberState(options.stateDir, {
            pending_resume: pendingResume,
            last_run: {
              run_id: run.id,
              status: 'rescue_pending_resume',
              code,
              finished_at: nowIso(),
            },
          });
          finishRun(run, 'rescue_pending_resume', error.message, {
            code: 'RESCUE_RESTART_REQUIRED',
            original_code: code,
            rescue,
            pending_resume: pendingResume,
          });
          throw new WorkflowError(
            'RESCUE_RESTART_REQUIRED',
            `AI rescue completed with ${rescue.outcome}; the same run must be independently resumed.`,
            {
              run_id: run.id,
              pending_resume: pendingResume,
              rescue,
            },
          );
        }
        if (rescue.attempted || rescue.outcome === 'blocked') {
          run.workflow.error.rescue = rescue;
        }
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
  pieces.push('exitCode = shell.Run(command, 0, True)');
  pieces.push('WScript.Quit exitCode');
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
    '--rescue-policy',
    expandEnvPath(options.rescuePolicyPath || DEFAULT_RESCUE_POLICY_PATH),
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
  if (options.rescueNotifierPath) {
    launchArgs.push('--rescue-notifier', expandEnvPath(options.rescueNotifierPath));
  }
  if (options.pythonPath) {
    launchArgs.push('--python-path', expandEnvPath(options.pythonPath));
  }
  const startBoundary = makeWeeklyStartBoundary(day, time);
  const scriptHostPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cscript.exe');
  const taskXml = buildTaskXml({
    taskName,
    userSid,
    startBoundary,
    weekday: day,
    commandPath: scriptHostPath,
    taskArguments: `//nologo //B "${launcherPath}"`,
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
    pending_resume: state.pending_resume || null,
    recent_rescue_events: (state.rescue_events || []).slice(-10),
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
    rescuePolicyPath: DEFAULT_RESCUE_POLICY_PATH,
    rescueNotifierPath: '',
    pythonPath: '',
    model: '',
    resetDay: DEFAULT_RESET_DAY,
    resetTime: '00:15',
    taskName: TASK_NAME_DEFAULT,
    smokeRunDir: '',
    maiProof: '',
    simulationDir: '',
    injectFailure: 'verification',
    runId: '',
    resume: '',
    reason: '',
    force: false,
    release: false,
    allowDirty: false,
    noAiRescue: false,
    keepSimulation: false,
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
    '--rescue-policy',
    '--rescue-notifier',
    '--python-path',
    '--model',
    '--reset-day',
    '--reset-time',
    '--task-name',
    '--smoke-run-dir',
    '--mai-proof',
    '--simulation-dir',
    '--inject-failure',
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
        '--rescue-policy': 'rescuePolicyPath',
        '--rescue-notifier': 'rescueNotifierPath',
        '--python-path': 'pythonPath',
        '--model': 'model',
        '--reset-day': 'resetDay',
        '--reset-time': 'resetTime',
        '--task-name': 'taskName',
        '--smoke-run-dir': 'smokeRunDir',
        '--mai-proof': 'maiProof',
        '--simulation-dir': 'simulationDir',
        '--inject-failure': 'injectFailure',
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
      case '--no-ai-rescue':
        options.noAiRescue = true;
        break;
      case '--keep-simulation':
        options.keepSimulation = true;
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
    '  simulate-update  Exercise update -> smoke -> MAI -> injected failure -> AI rescue -> resume -> dedupe in an isolated temp repo.',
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
    '                    --model-policy <json> --rescue-policy <json> --rescue-notifier <py> --model <exact-slug>',
    '                --reset-day FRI --reset-time 00:15',
    '                --task-name <name> --json --quiet',
    'Run options:    --runner-path <path> --copilot-path <path> --npm-path <path>',
    '                --verify-cwd <candidate-tree>',
    '                --smoke-run-dir <exact-dir> --mai-proof <json> --force --release',
    '                --allow-dirty --no-ai-rescue --run-id <id> --resume <id>',
    'Simulation:     --simulation-dir <new-dir> --keep-simulation --inject-failure verification',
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
      case 'simulate-update':
        result = await simulateUpdate(options);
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
