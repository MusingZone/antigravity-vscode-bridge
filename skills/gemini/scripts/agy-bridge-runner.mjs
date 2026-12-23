#!/usr/bin/env node
/**
 * Portable, zero-dependency Antigravity Bridge runner (`agy-bridge-runner.mjs`).
 *
 * Subcommands:
 *   doctor [--cli-path <path>] [--runs-dir <dir>] [--json]
 *   run    --cwd <dir> (--brief <text> | --brief-file <file>) [options]
 *   revert <run_dir> [--file <posix_rel>]... --yes [--json]
 *
 * Protocol: docs/RUN-DIRECTORY-PROTOCOL.md
 * Safety:
 * - Never passes `--dangerously-skip-permissions` by default.
 * - Never silently falls back to another model/provider when `agy` is missing or fails.
 * - Enforces all-or-nothing SHA-256 verification and symlink/path-traversal checks on `revert`.
 */

import * as crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const DEFAULT_MAX_FILES = 10000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_DIFF_BYTES = 10 * 1024 * 1024;
const BINARY_SKIP_SIZE = 262144;
const INLINE_BRIEF_LIMIT = 4000;

const IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.nox',
  '.venv',
  'venv',
  '.virtualenv',
]);

const LARGE_BINARY_EXTS = new Set([
  '.exe', '.dll', '.pyd', '.so', '.dylib', '.pdb', '.obj', '.o', '.a', '.lib',
  '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar', '.whl', '.jar', '.war',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf',
  '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.flac',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.sqlite', '.sqlite3', '.db', '.parquet', '.onnx', '.pt', '.pth', '.bin', '.safetensors',
]);

const WRITE_TOOL_RE = /(?:write|edit|replace|create|delete|remove|patch|save|rename|move|insert|append)/i;
const WRITE_PATH_KEYS = ['Path', 'TargetFile', 'FilePath', 'file_path', 'path', 'filename', 'TargetPath'];
const TARGET_KEYS = [
  ...WRITE_PATH_KEYS,
  'SearchPath',
  'DirectoryPath',
  'Directory',
  'Pattern',
  'Query',
  'query',
  'Url',
  'url',
];

function nowIso() {
  return new Date().toISOString();
}

function expandEnvPath(raw) {
  if (!raw) {
    return '';
  }
  const expanded = raw
    .replace(/%([^%]+)%/g, (match, name) => {
      if (process.env[name] !== undefined) {
        return process.env[name];
      }
      if (process.platform === 'win32') {
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(process.env)) {
          if (k.toLowerCase() === lower && v !== undefined) {
            return v;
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
    return path.join(localAppData, 'agy-run');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'agy-run');
  }
  const xdgState = process.env.XDG_STATE_HOME && process.env.XDG_STATE_HOME.trim()
    ? expandEnvPath(process.env.XDG_STATE_HOME.trim())
    : path.join(os.homedir(), '.local', 'state');
  return path.join(xdgState, 'agy-run');
}

function getRunsDir(explicit) {
  const raw = explicit || process.env.AGY_RUN_RUNS_DIR || '';
  if (raw.trim()) {
    return expandEnvPath(raw.trim());
  }
  return path.join(getDefaultStateDir(), 'runs');
}

function isRegularFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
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

function isValidRunId(raw) {
  return (
    typeof raw === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw) &&
    !raw.includes('..')
  );
}

function normalizeOptionalString(raw, maxLen = 512) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function extractCopilotOriginChatIdFromPath(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    return null;
  }
  const normalized = dirPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const m = /\/\.copilot\/(?:chats|session-state)\/([A-Za-z0-9][A-Za-z0-9._-]{5,80})(?:\/|$)/i.exec(normalized);
  return m ? m[1].toLowerCase() : null;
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

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function findAgyCli(explicitPath) {
  const checked = [];
  if (explicitPath && explicitPath.trim()) {
    const resolved = expandEnvPath(explicitPath.trim());
    checked.push(resolved);
    if (isRegularFile(resolved)) {
      return { found: true, executablePath: resolved, source: 'flag', checked };
    }
    return {
      found: false,
      executablePath: null,
      source: 'flag',
      checked,
      error: `Configured --cli-path does not exist: ${resolved}`,
    };
  }

  if (process.env.AGY_EXE && process.env.AGY_EXE.trim()) {
    const resolved = expandEnvPath(process.env.AGY_EXE.trim());
    checked.push(resolved);
    if (isRegularFile(resolved)) {
      return { found: true, executablePath: resolved, source: 'env', checked };
    }
  }

  const rawPath = process.env.PATH || process.env.Path || '';
  const pathDirs = rawPath
    .split(path.delimiter)
    .map(s => s.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);
  const names = process.platform === 'win32' ? ['agy.exe', 'agy'] : ['agy'];
  for (const dir of pathDirs) {
    for (const name of names) {
      const cand = path.join(dir, name);
      checked.push(cand);
      if (isRegularFile(cand)) {
        return { found: true, executablePath: cand, source: 'path', checked };
      }
    }
  }

  const standard = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    standard.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
    standard.push(path.join(localAppData, 'Programs', 'agy', 'agy.exe'));
  } else {
    standard.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
    standard.push(path.join(os.homedir(), 'bin', 'agy'));
    standard.push('/usr/local/bin/agy');
    if (process.platform === 'darwin') {
      standard.push('/opt/homebrew/bin/agy');
    }
  }
  for (const cand of standard) {
    checked.push(cand);
    if (isRegularFile(cand)) {
      return { found: true, executablePath: cand, source: 'standard', checked };
    }
  }

  return {
    found: false,
    executablePath: null,
    source: 'none',
    checked,
    error: 'Antigravity CLI (agy) was not found. Install agy CLI or pass --cli-path / set AGY_EXE. Do not silently substitute another model.',
  };
}

const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSyncMs(ms) {
  if (SLEEP_BUF) {
    try {
      Atomics.wait(SLEEP_BUF, 0, 0, ms);
      return;
    } catch {
      // Fallback below
    }
  }
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Brief bounded fallback
  }
}

function writeJsonAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  const delays = [15, 30, 60, 100, 150];
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        fs.renameSync(tmp, targetPath);
        return;
      } catch (err) {
        lastErr = err;
        const code = err && err.code;
        if (attempt < delays.length && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
          sleepSyncMs(delays[attempt]);
          continue;
        }
        throw err;
      }
    }
    if (lastErr) {
      throw lastErr;
    }
  } finally {
    try {
      if (fs.existsSync(tmp)) {
        fs.unlinkSync(tmp);
      }
    } catch {
      // Ignore cleanup error
    }
  }
}

function makeRunId() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = [
    d.getFullYear(),
    pad(d.getMonth() + 1),
    pad(d.getDate()),
    '-',
    pad(d.getHours()),
    pad(d.getMinutes()),
    pad(d.getSeconds()),
  ].join('');
  return `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function formatClock(elapsedSec) {
  const total = Math.max(0, Math.floor(elapsedSec));
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function toPosixRel(fromRoot, targetPath) {
  return path.relative(path.resolve(fromRoot), path.resolve(targetPath)).split(path.sep).join('/');
}

function sha256AndBinary(filePath) {
  const buf = fs.readFileSync(filePath);
  const headLen = Math.min(buf.length, 8192);
  let isBinary = false;
  for (let i = 0; i < headLen; i++) {
    if (buf[i] === 0) {
      isBinary = true;
      break;
    }
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { sha256, size: buf.length, isBinary };
}

function isSymlink(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return true;
  }
}

function isIgnoredDir(dirPath, dirName) {
  if (IGNORED_DIRS.has(dirName.toLowerCase())) {
    return true;
  }
  try {
    return fs.existsSync(path.join(dirPath, 'pyvenv.cfg'));
  } catch {
    return true;
  }
}

function scanWorkspace(cwd, excludeDir, opts = {}) {
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const cwdRes = path.resolve(cwd);
  const exclRes = excludeDir && fs.existsSync(excludeDir) ? path.resolve(excludeDir) : null;
  const exclKey = exclRes ? (process.platform === 'win32' ? exclRes.toLowerCase() : exclRes) : null;

  const files = {};
  let skippedLargeBinaries = 0;
  let truncated = false;
  let truncationReason = null;
  let count = 0;

  const walk = currentDir => {
    if (truncated) {
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subDirs = [];

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (isSymlink(fullPath)) {
        continue;
      }
      if (entry.isDirectory()) {
        const key = process.platform === 'win32' ? path.resolve(fullPath).toLowerCase() : path.resolve(fullPath);
        if (exclKey && key === exclKey) {
          continue;
        }
        if (isIgnoredDir(fullPath, entry.name)) {
          continue;
        }
        subDirs.push(fullPath);
      } else if (entry.isFile()) {
        let st;
        try {
          st = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (LARGE_BINARY_EXTS.has(ext) && st.size > BINARY_SKIP_SIZE) {
          skippedLargeBinaries++;
          continue;
        }
        if (count >= maxFiles) {
          truncated = true;
          truncationReason = `exceeded maxFiles=${maxFiles}`;
          return;
        }
        const rel = toPosixRel(cwdRes, fullPath);
        if (st.size > maxFileBytes) {
          files[rel] = {
            size: st.size,
            mtimeMs: st.mtimeMs,
            sha256: null,
            isBinary: LARGE_BINARY_EXTS.has(ext),
            oversized: true,
          };
          count++;
        } else {
          try {
            const { sha256, size, isBinary } = sha256AndBinary(fullPath);
            files[rel] = { size, mtimeMs: st.mtimeMs, sha256, isBinary, oversized: false };
            count++;
          } catch {
            // Skip unreadable file
          }
        }
      }
    }

    for (const d of subDirs) {
      if (truncated) {
        break;
      }
      walk(d);
    }
  };

  walk(cwdRes);
  return { files, skippedLargeBinaries, truncated, truncationReason };
}

function createWorkspaceSnapshot(cwd, runDir) {
  const cwdRes = path.resolve(cwd);
  const runDirRes = path.resolve(runDir);
  const scanned = scanWorkspace(cwdRes, runDirRes);
  const stageDir = path.join(runDirRes, '_baseline_stage');
  fs.mkdirSync(stageDir, { recursive: true });

  let stagedBytes = 0;
  let budgetCapped = false;

  for (const [rel, info] of Object.entries(scanned.files)) {
    info.staged = false;
    if (info.oversized || (info.isBinary && info.size > BINARY_SKIP_SIZE)) {
      continue;
    }
    if (stagedBytes + info.size > DEFAULT_MAX_TOTAL_BYTES) {
      budgetCapped = true;
      continue;
    }
    const src = path.join(cwdRes, ...rel.split('/'));
    const dst = path.join(stageDir, ...rel.split('/'));
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      stagedBytes += info.size;
      info.staged = true;
    } catch {
      info.staged = false;
    }
  }

  let truncationReason = scanned.truncationReason;
  if (budgetCapped && !truncationReason) {
    truncationReason = `baseline staging capped at maxTotalBytes=${DEFAULT_MAX_TOTAL_BYTES}`;
  }

  const manifestData = {
    cwd: cwdRes,
    maxFiles: DEFAULT_MAX_FILES,
    maxFileBytes: DEFAULT_MAX_FILE_BYTES,
    files: Object.fromEntries(
      Object.entries(scanned.files).map(([rel, f]) => [
        rel,
        {
          sha256: f.sha256,
          size: f.size,
          isBinary: f.isBinary,
          oversized: f.oversized,
          baselineRelPath: f.staged ? `_baseline_stage/${rel}` : null,
        },
      ]),
    ),
  };
  writeJsonAtomic(path.join(runDirRes, '_baseline_manifest.json'), manifestData);

  return {
    cwd: cwdRes,
    files: scanned.files,
    truncated: scanned.truncated,
    budgetCapped,
    truncationReason,
  };
}

function buildSimpleLineDiff(beforeLines, afterLines, rel, isAdded, isDeleted) {
  const fromHdr = isAdded ? '/dev/null' : `a/${rel}`;
  const toHdr = isDeleted ? '/dev/null' : `b/${rel}`;
  if (isAdded) {
    const body = afterLines.map(l => `+${l}`).join('\n');
    const hunk = afterLines.length > 0 ? `@@ -0,0 +1,${afterLines.length} @@\n${body}\n` : '';
    return { patch: `diff --git a/${rel} b/${rel}\n--- ${fromHdr}\n+++ ${toHdr}\n${hunk}`, linesAdded: afterLines.length, linesDeleted: 0 };
  }
  if (isDeleted) {
    const body = beforeLines.map(l => `-${l}`).join('\n');
    const hunk = beforeLines.length > 0 ? `@@ -1,${beforeLines.length} +0,0 @@\n${body}\n` : '';
    return { patch: `diff --git a/${rel} b/${rel}\n--- ${fromHdr}\n+++ ${toHdr}\n${hunk}`, linesAdded: 0, linesDeleted: beforeLines.length };
  }
  let start = 0;
  while (start < beforeLines.length && start < afterLines.length && beforeLines[start] === afterLines[start]) {
    start++;
  }
  let endBefore = beforeLines.length - 1;
  let endAfter = afterLines.length - 1;
  while (endBefore >= start && endAfter >= start && beforeLines[endBefore] === afterLines[endAfter]) {
    endBefore--;
    endAfter--;
  }
  const removed = beforeLines.slice(start, endBefore + 1);
  const added = afterLines.slice(start, endAfter + 1);
  if (removed.length === 0 && added.length === 0) {
    return { patch: `diff --git a/${rel} b/${rel}\n# encoding or line-ending change\n`, linesAdded: 0, linesDeleted: 0 };
  }
  const ctxStart = Math.max(0, start - 2);
  const ctxEnd = Math.min(beforeLines.length, endBefore + 3);
  const preCtx = beforeLines.slice(ctxStart, start);
  const postCtx = beforeLines.slice(endBefore + 1, ctxEnd);
  const oldCount = preCtx.length + removed.length + postCtx.length;
  const newCount = preCtx.length + added.length + postCtx.length;
  const lineNo = oldCount === 0 ? 0 : ctxStart + 1;
  const hunkLines = [
    ...preCtx.map(l => ` ${l}`),
    ...removed.map(l => `-${l}`),
    ...added.map(l => `+${l}`),
    ...postCtx.map(l => ` ${l}`),
  ];
  return {
    patch: `diff --git a/${rel} b/${rel}\n--- ${fromHdr}\n+++ ${toHdr}\n@@ -${lineNo},${oldCount} +${lineNo},${newCount} @@\n${hunkLines.join('\n')}\n`,
    linesAdded: added.length,
    linesDeleted: removed.length,
  };
}

function finalizeWorkspaceChanges(cwd, runDir, beforeSnap) {
  const cwdRes = path.resolve(cwd);
  const runDirRes = path.resolve(runDir);
  const stageDir = path.join(runDirRes, '_baseline_stage');
  const baselineDir = path.join(runDirRes, 'baseline');

  try {
    const afterScan = scanWorkspace(cwdRes, runDirRes);
    const beforeFiles = beforeSnap.files;
    const afterFiles = afterScan.files;
    const allPaths = Array.from(new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)])).sort();

    const addedList = [];
    const modifiedList = [];
    const deletedList = [];
    const diffChunks = [];
    let diffBytes = 0;
    let totalAddedLines = 0;
    let totalDeletedLines = 0;

    for (const rel of allPaths) {
      const b = beforeFiles[rel];
      const a = afterFiles[rel];

      if (!b && a) {
        const curFile = path.join(cwdRes, ...rel.split('/'));
        let linesAdded = 0;
        let chunk = `diff --git a/${rel} b/${rel}\nBinary or oversized file b/${rel} added (${a.size} bytes)\n`;
        if (!a.isBinary && !a.oversized && fs.existsSync(curFile)) {
          const d = buildSimpleLineDiff([], fs.readFileSync(curFile, 'utf8').split(/\r?\n/), rel, true, false);
          chunk = d.patch;
          linesAdded = d.linesAdded;
        }
        totalAddedLines += linesAdded;
        const len = Buffer.byteLength(chunk, 'utf8');
        if (diffBytes + len <= MAX_DIFF_BYTES) {
          diffChunks.push(chunk);
          diffBytes += len;
        }
        addedList.push({
          path: rel,
          after_sha256: a.sha256,
          after_size: a.size,
          is_binary: a.isBinary,
          oversized: a.oversized,
          lines_added: linesAdded,
        });
      } else if (b && !a) {
        const stagedFile = path.join(stageDir, ...rel.split('/'));
        let baselineRel = null;
        let keepFile = null;
        if (b.staged && fs.existsSync(stagedFile)) {
          keepFile = path.join(baselineDir, ...rel.split('/'));
          fs.mkdirSync(path.dirname(keepFile), { recursive: true });
          fs.renameSync(stagedFile, keepFile);
          baselineRel = `baseline/${rel}`;
        }
        let linesDeleted = 0;
        let chunk = `diff --git a/${rel} b/${rel}\nBinary or uncopied file a/${rel} deleted (${b.size} bytes)\n`;
        if (keepFile && !b.isBinary && !b.oversized && fs.existsSync(keepFile)) {
          const d = buildSimpleLineDiff(fs.readFileSync(keepFile, 'utf8').split(/\r?\n/), [], rel, false, true);
          chunk = d.patch;
          linesDeleted = d.linesDeleted;
        }
        totalDeletedLines += linesDeleted;
        const len = Buffer.byteLength(chunk, 'utf8');
        if (diffBytes + len <= MAX_DIFF_BYTES) {
          diffChunks.push(chunk);
          diffBytes += len;
        }
        deletedList.push({
          path: rel,
          before_sha256: b.sha256,
          before_size: b.size,
          is_binary: b.isBinary,
          oversized: b.oversized,
          baseline_path: baselineRel,
          lines_deleted: linesDeleted,
        });
      } else if (b && a) {
        const changed =
          b.sha256 !== null && a.sha256 !== null
            ? b.sha256 !== a.sha256
            : b.size !== a.size || b.mtimeMs !== a.mtimeMs;
        if (!changed) {
          continue;
        }
        const stagedFile = path.join(stageDir, ...rel.split('/'));
        let baselineRel = null;
        let keepFile = null;
        if (b.staged && fs.existsSync(stagedFile)) {
          keepFile = path.join(baselineDir, ...rel.split('/'));
          fs.mkdirSync(path.dirname(keepFile), { recursive: true });
          fs.renameSync(stagedFile, keepFile);
          baselineRel = `baseline/${rel}`;
        }
        const curFile = path.join(cwdRes, ...rel.split('/'));
        let linesAdded = 0;
        let linesDeleted = 0;
        let chunk = `diff --git a/${rel} b/${rel}\nBinary or oversized files a/${rel} and b/${rel} differ\n`;
        if (keepFile && !b.isBinary && !a.isBinary && !b.oversized && !a.oversized && fs.existsSync(keepFile) && fs.existsSync(curFile)) {
          const d = buildSimpleLineDiff(
            fs.readFileSync(keepFile, 'utf8').split(/\r?\n/),
            fs.readFileSync(curFile, 'utf8').split(/\r?\n/),
            rel,
            false,
            false,
          );
          chunk = d.patch;
          linesAdded = d.linesAdded;
          linesDeleted = d.linesDeleted;
        }
        totalAddedLines += linesAdded;
        totalDeletedLines += linesDeleted;
        const len = Buffer.byteLength(chunk, 'utf8');
        if (diffBytes + len <= MAX_DIFF_BYTES) {
          diffChunks.push(chunk);
          diffBytes += len;
        }
        modifiedList.push({
          path: rel,
          before_sha256: b.sha256,
          after_sha256: a.sha256,
          before_size: b.size,
          after_size: a.size,
          is_binary: a.isBinary || b.isBinary,
          oversized: a.oversized || b.oversized,
          baseline_path: baselineRel,
          lines_added: linesAdded,
          lines_deleted: linesDeleted,
        });
      }
    }

    const diffPath = path.join(runDirRes, 'changes.diff');
    fs.writeFileSync(diffPath, diffChunks.join(''), 'utf8');

    const changesDoc = {
      run_id: path.basename(runDirRes),
      run_dir: runDirRes,
      cwd: cwdRes,
      captured_at: nowIso(),
      snapshot_truncated: Boolean(beforeSnap.truncated || afterScan.truncated || beforeSnap.budgetCapped),
      snapshot_truncation_reason: beforeSnap.truncationReason || afterScan.truncationReason,
      counts: {
        added: addedList.length,
        modified: modifiedList.length,
        deleted: deletedList.length,
        total: addedList.length + modifiedList.length + deletedList.length,
      },
      lines: {
        added: totalAddedLines,
        deleted: totalDeletedLines,
      },
      added: addedList,
      modified: modifiedList,
      deleted: deletedList,
      diff_file: diffPath,
      baseline_dir: fs.existsSync(baselineDir) ? baselineDir : null,
      git_diff_stat: null,
    };

    writeJsonAtomic(path.join(runDirRes, 'changes.json'), changesDoc);
    return changesDoc;
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(path.join(runDirRes, '_baseline_manifest.json'), { force: true });
  }
}

function normalizeRelPath(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) {
    return null;
  }
  const parts = cleaned.split('/');
  if (parts.some(seg => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  return parts.join('/');
}

function isInsideRoot(rootDir, candidatePath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidatePath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hasSymlinkAlongPath(rootDir, relPosix) {
  let cur = path.resolve(rootDir);
  for (const seg of relPosix.split('/')) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        return true;
      }
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return false;
      }
      return true;
    }
  }
  return false;
}

function resolveBaselineFile(runDir, relPosix, explicitBaselineRel) {
  const cands = [];
  if (typeof explicitBaselineRel === 'string' && explicitBaselineRel.trim()) {
    const normExp = normalizeRelPath(explicitBaselineRel);
    if (normExp) {
      cands.push(normExp);
    }
  }
  cands.push(`baseline/${relPosix}`);
  cands.push(`_baseline_stage/${relPosix}`);
  for (const candRel of cands) {
    const cand = path.join(runDir, ...candRel.split('/'));
    if (!isInsideRoot(runDir, cand)) {
      continue;
    }
    if (hasSymlinkAlongPath(runDir, candRel)) {
      continue;
    }
    try {
      const lst = fs.lstatSync(cand);
      if (lst.isFile() && !lst.isSymbolicLink()) {
        return cand;
      }
    } catch {
      // Next candidate
    }
  }
  return null;
}

function runRevert(runDirArg, requestedFiles, yesFlag) {
  const runDirRes = path.resolve(runDirArg);
  if (!yesFlag) {
    return {
      exitCode: 2,
      result: {
        status: 'error',
        run_id: path.basename(runDirRes),
        reverted_count: 0,
        reverted: [],
        refused: [],
        detail: 'Confirmation required: pass --yes to execute revert.',
      },
    };
  }
  const changesPath = path.join(runDirRes, 'changes.json');
  if (!fs.existsSync(changesPath)) {
    return {
      exitCode: 1,
      result: {
        status: 'error',
        run_id: path.basename(runDirRes),
        reverted_count: 0,
        reverted: [],
        refused: [],
        detail: `changes.json not found in ${runDirRes}`,
      },
    };
  }

  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(changesPath, 'utf8'));
  } catch (err) {
    return {
      exitCode: 1,
      result: {
        status: 'error',
        run_id: path.basename(runDirRes),
        reverted_count: 0,
        reverted: [],
        refused: [],
        detail: `Failed to parse changes.json: ${err.message}`,
      },
    };
  }

  const runId = typeof doc?.run_id === 'string' && doc.run_id.trim() ? doc.run_id.trim() : path.basename(runDirRes);
  if (!doc || typeof doc !== 'object' || typeof doc.cwd !== 'string' || !doc.cwd.trim()) {
    return {
      exitCode: 1,
      result: {
        status: 'error',
        run_id: runId,
        reverted_count: 0,
        reverted: [],
        refused: [],
        detail: 'Invalid changes.json: missing string workspace cwd.',
      },
    };
  }
  const cwdRes = path.resolve(doc.cwd);
  let cwdIsDir = false;
  try {
    cwdIsDir = fs.statSync(cwdRes).isDirectory();
  } catch {
    cwdIsDir = false;
  }
  if (!cwdIsDir) {
    return {
      exitCode: 1,
      result: {
        status: 'error',
        run_id: runId,
        reverted_count: 0,
        reverted: [],
        refused: [],
        detail: `Workspace directory does not exist: ${cwdRes}`,
      },
    };
  }

  const normalizedWanted = requestedFiles.map(normalizeRelPath);
  if (normalizedWanted.some(x => !x)) {
    return {
      exitCode: 1,
      result: {
        status: 'error',
        run_id: runId,
        reverted_count: 0,
        reverted: [],
        refused: [],
        detail: 'Invalid --file path provided for revert.',
      },
    };
  }
  const wantedSet = normalizedWanted.length > 0 ? new Set(normalizedWanted) : null;

  const entries = [];
  for (const kind of ['modified', 'deleted', 'added']) {
    for (const item of Array.isArray(doc[kind]) ? doc[kind] : []) {
      if (!item || typeof item.path !== 'string') {
        continue;
      }
      const norm = normalizeRelPath(item.path);
      if (wantedSet && (!norm || !wantedSet.has(norm))) {
        continue;
      }
      entries.push({ kind, item });
    }
  }

  if (wantedSet && entries.length === 0) {
    return {
      exitCode: 1,
      result: {
        status: 'error',
        run_id: runId,
        reverted_count: 0,
        reverted: [],
        refused: [],
        detail: `Requested file(s) not recorded in changes.json: ${Array.from(wantedSet).join(', ')}`,
      },
    };
  }

  const refused = [];
  const planned = [];
  for (const { kind, item } of entries) {
    const rel = normalizeRelPath(item.path);
    if (!rel) {
      refused.push({ path: String(item.path), kind, reason: 'unsafe or invalid relative path in changes.json' });
      continue;
    }
    const targetAbs = path.join(cwdRes, ...rel.split('/'));
    if (!isInsideRoot(cwdRes, targetAbs)) {
      refused.push({ path: rel, kind, reason: 'target path escapes workspace root' });
      continue;
    }
    if (hasSymlinkAlongPath(cwdRes, rel)) {
      refused.push({ path: rel, kind, reason: 'refused to touch symlink or path containing a symlink' });
      continue;
    }

    if (kind === 'modified' || kind === 'added') {
      const expected = typeof item.after_sha256 === 'string' && item.after_sha256.trim()
        ? item.after_sha256.trim().toLowerCase()
        : null;
      if (!expected) {
        refused.push({ path: rel, kind, reason: 'missing post-run SHA-256 hash in changes.json' });
        continue;
      }
      let st;
      try {
        st = fs.lstatSync(targetAbs);
      } catch {
        refused.push({ path: rel, kind, reason: 'file is missing on disk (modified or deleted since run ended)', expected_after_sha256: expected });
        continue;
      }
      if (!st.isFile() || st.isSymbolicLink()) {
        refused.push({ path: rel, kind, reason: 'target is not a regular file', expected_after_sha256: expected });
        continue;
      }
      let currentSha;
      try {
        currentSha = crypto.createHash('sha256').update(fs.readFileSync(targetAbs)).digest('hex').toLowerCase();
      } catch (err) {
        refused.push({
          path: rel,
          kind,
          reason: `unable to hash current file: ${err.message}`,
          expected_after_sha256: expected,
        });
        continue;
      }
      if (currentSha !== expected) {
        refused.push({
          path: rel,
          kind,
          reason: 'current file hash differs from post-run hash (modified since run ended)',
          expected_after_sha256: expected,
          current_sha256: currentSha,
        });
        continue;
      }
    } else if (kind === 'deleted') {
      let exists = false;
      try {
        fs.lstatSync(targetAbs);
        exists = true;
      } catch (err) {
        if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
          exists = true;
        }
      }
      if (exists) {
        refused.push({ path: rel, kind, reason: 'deleted file was recreated after run' });
        continue;
      }
    }

    let baselineAbs = null;
    if (kind === 'modified' || kind === 'deleted') {
      baselineAbs = resolveBaselineFile(runDirRes, rel, item.baseline_path);
      if (!baselineAbs) {
        refused.push({ path: rel, kind, reason: 'pre-run baseline file is missing from run directory' });
        continue;
      }
    }
    planned.push({ rel, kind, targetAbs, baselineAbs });
  }

  if (refused.length > 0) {
    return {
      exitCode: 1,
      result: { status: 'refused', run_id: runId, reverted_count: 0, reverted: [], refused },
    };
  }

  const reverted = [];
  for (const act of planned) {
    try {
      if (act.kind === 'added') {
        fs.unlinkSync(act.targetAbs);
        reverted.push({ path: act.rel, action: 'deleted_added', from_kind: 'added' });
      } else {
        fs.mkdirSync(path.dirname(act.targetAbs), { recursive: true });
        fs.copyFileSync(act.baselineAbs, act.targetAbs);
        reverted.push({ path: act.rel, action: 'restored_baseline', from_kind: act.kind });
      }
    } catch (err) {
      return {
        exitCode: 1,
        result: {
          status: 'error',
          run_id: runId,
          reverted_count: reverted.length,
          reverted,
          refused,
          detail: `Failed to revert ${act.rel}: ${err.message}`,
        },
      };
    }
  }
  return {
    exitCode: 0,
    result: { status: 'ok', run_id: runId, reverted_count: reverted.length, reverted, refused: [] },
  };
}

function displayPath(rawPath, cwd) {
  if (!rawPath) {
    return '';
  }
  if (cwd) {
    try {
      if (path.isAbsolute(rawPath)) {
        const rel = path.relative(path.resolve(cwd), path.resolve(rawPath));
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          return rel.split(path.sep).join('/');
        }
      }
    } catch {
      // Fallback to raw
    }
  }
  return rawPath;
}

function extractToolTarget(params, cwd) {
  if (!params || typeof params !== 'object') {
    return '';
  }
  for (const key of TARGET_KEYS) {
    const val = params[key];
    if (typeof val === 'string' && val.trim()) {
      const clean = val.trim().replace(/\s+/g, ' ');
      const shown = WRITE_PATH_KEYS.includes(key) || key === 'SearchPath' || key === 'DirectoryPath' || key === 'Directory'
        ? displayPath(clean, cwd)
        : clean;
      return shown.slice(0, 140);
    }
  }
  return '';
}

function terminateChildTree(pid, childHandle) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
    const fullTaskkill = path.join(sysRoot, 'System32', 'taskkill.exe');
    const tkCmd = isRegularFile(fullTaskkill) ? fullTaskkill : 'taskkill.exe';
    const res = spawnSync(tkCmd, ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 10000,
    });
    if (!res.error && res.status === 0) {
      return;
    }
    try {
      if (childHandle && typeof childHandle.kill === 'function') {
        childHandle.kill();
      } else {
        process.kill(pid);
      }
    } catch {
      // Already exited
    }
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already dead
  }
}

function classifyRun({ cancelled, cancelReason, timedOut, timeoutSec, resultObj, stderrText, exitCode }) {
  if (cancelled) {
    return { status: 'cancelled', detail: cancelReason || 'cancelled by caller' };
  }
  if (timedOut) {
    return { status: 'timeout', detail: `timed out after ${timeoutSec}s` };
  }
  const res = resultObj || {};
  const errAll = `${res.error || ''}\n${stderrText || ''}`;
  if (res.finished_reason === 'print_timeout') {
    return { status: 'timeout', detail: String(res.error || 'agy print-timeout expired').slice(0, 600) };
  }
  if (res.status === 'ERROR' && /xhigh|thinking level/i.test(String(res.error || ''))) {
    return { status: 'xhigh_rejected', detail: String(res.error).slice(0, 600) };
  }
  if (/can't use Antigravity|UNAUTHENTICATED|not signed in|please (?:log|sign)\s?in|login required/i.test(errAll)) {
    return { status: 'auth_required', detail: 'Antigravity CLI is not signed in. Run `agy` interactively to authenticate.' };
  }
  if (/is not available in print mode/i.test(errAll)) {
    return { status: 'unsupported_slash_command', detail: String(res.error || stderrText.trim()).slice(0, 600) };
  }
  if (/auto-denied|cannot prompt for/i.test(stderrText || '')) {
    return {
      status: 'blocked',
      detail: 'Antigravity CLI auto-denied a tool action in non-interactive mode. Use --mode accept-edits or configure agy permissions explicitly.',
    };
  }
  if (res.status === 'SUCCESS') {
    if (exitCode !== 0) {
      return { status: 'error', detail: `agy reported SUCCESS but exited with code ${exitCode}` };
    }
    if ((typeof res.response === 'string' && res.response.trim()) || res.command || res.structured_output !== undefined) {
      return { status: 'ok', detail: null };
    }
    return { status: 'no_output', detail: 'agy reported SUCCESS but produced no response text.' };
  }
  if (/\b504\b|DNS look ?up|DEADLINE_EXCEEDED|UNAVAILABLE|connection (?:refused|reset)|proxyconnect|i\/o timeout|TLS handshake/i.test(errAll)) {
    return { status: 'network_error', detail: String(res.error || stderrText.trim() || `network error (exit ${exitCode})`).slice(0, 600) };
  }
  const errLines = String(stderrText || '').trim().split(/\r?\n/).filter(Boolean);
  const detail = String(res.error || errLines[errLines.length - 1] || `agy exited with code ${exitCode}`).slice(0, 600);
  return { status: 'error', detail };
}

function resolveCliSpawn(executablePath, argv) {
  const ext = path.extname(executablePath).toLowerCase();
  if (ext === '.mjs' || ext === '.cjs' || ext === '.js') {
    return { command: process.execPath, args: [executablePath, ...argv] };
  }
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    throw new Error(`Batch/CMD shims (${path.basename(executablePath)}) are not supported for safety; point --cli-path to agy.exe directly.`);
  }
  return { command: executablePath, args: argv };
}

function cmdDoctor(args) {
  const cli = findAgyCli(args.cliPath);
  const runsDir = getRunsDir(args.runsDir);
  const unsupportedShim = Boolean(cli.found && cli.executablePath && isUnsupportedWindowsShim(cli.executablePath));
  let cliVersion = null;
  let versionError = null;
  let cliError = cli.error || null;
  if (unsupportedShim) {
    cliError = `Batch/CMD shims (${path.basename(cli.executablePath)}) are not supported for safety; point --cli-path or AGY_EXE to agy.exe directly.`;
    versionError = cliError;
  } else if (cli.found && cli.executablePath) {
    try {
      const sp = resolveCliSpawn(cli.executablePath, ['--version']);
      const res = spawnSync(sp.command, sp.args, {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 5000,
      });
      if (res.error) {
        versionError = res.error.message;
      } else if (res.status === 0) {
        cliVersion = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || null;
      } else {
        versionError = (res.stderr || res.stdout || `exit code ${res.status}`).trim().slice(0, 200);
      }
    } catch (err) {
      versionError = err.message;
    }
  }
  const report = {
    status: !cli.found ? 'missing_cli' : unsupportedShim ? 'unsupported_cli_shim' : 'ok',
    node_version: process.version,
    platform: process.platform,
    cli_found: cli.found,
    cli_supported: cli.found && !unsupportedShim,
    cli_path: cli.executablePath,
    cli_source: cli.source,
    cli_version: cliVersion,
    cli_version_error: versionError,
    cli_error: cliError,
    runs_dir: runsDir,
    runs_dir_exists: fs.existsSync(runsDir),
  };
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(`Node.js:         ${report.node_version}`);
    console.log(
      `Antigravity CLI: ${
        !report.cli_found
          ? `NOT FOUND — ${report.cli_error}`
          : !report.cli_supported
            ? `UNSUPPORTED SHIM (${report.cli_path}) — ${report.cli_error}`
            : `${report.cli_path} (${report.cli_version || 'version unknown'})`
      }`,
    );
    console.log(`Runs directory:  ${report.runs_dir} (${report.runs_dir_exists ? 'exists' : 'not created yet'})`);
  }
  return !cli.found ? 127 : unsupportedShim ? 2 : 0;
}

async function cmdRun(args) {
  const cli = findAgyCli(args.cliPath);
  if (!cli.found || !cli.executablePath) {
    const payload = {
      status: 'error',
      code: 'AGY_CLI_NOT_FOUND',
      detail: cli.error,
      checked_paths: cli.checked.slice(0, 12),
    };
    if (args.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      console.error(`ERROR [AGY_CLI_NOT_FOUND]: ${cli.error}`);
    }
    return 127;
  }

  if (isUnsupportedWindowsShim(cli.executablePath)) {
    const detail = `Batch/CMD shims (${path.basename(cli.executablePath)}) are not supported for safety; point --cli-path or AGY_EXE to agy.exe directly.`;
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ status: 'error', code: 'UNSUPPORTED_CLI_SHIM', detail })}\n`);
    } else {
      console.error(`ERROR [UNSUPPORTED_CLI_SHIM]: ${detail}`);
    }
    return 2;
  }

  const resolvedBriefFile = args.briefFile ? expandEnvPath(args.briefFile) : null;
  let briefText = '';
  if (resolvedBriefFile) {
    try {
      briefText = fs.readFileSync(resolvedBriefFile, 'utf8').trim();
    } catch (err) {
      const msg = `Unable to read --brief-file (${resolvedBriefFile}): ${err.message}`;
      if (args.json) {
        process.stdout.write(`${JSON.stringify({ status: 'error', code: 'INVALID_BRIEF', detail: msg })}\n`);
      } else {
        console.error(`ERROR: ${msg}`);
      }
      return 2;
    }
  } else if (typeof args.brief === 'string') {
    briefText = args.brief.trim();
  }
  if (!briefText) {
    const msg = 'A non-empty --brief or --brief-file is required.';
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ status: 'error', code: 'INVALID_BRIEF', detail: msg })}\n`);
    } else {
      console.error(`ERROR: ${msg}`);
    }
    return 2;
  }

  const runsRoot = getRunsDir(args.runsDir);
  if (args.runId !== undefined && !isValidRunId(args.runId)) {
    const msg = `Invalid --run-id (${args.runId}): must start with an alphanumeric character, use only [A-Za-z0-9._-], and not contain "..".`;
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ status: 'error', code: 'INVALID_RUN_ID', detail: msg })}\n`);
    } else {
      console.error(`ERROR [INVALID_RUN_ID]: ${msg}`);
    }
    return 2;
  }
  const runId = args.runId ? args.runId : makeRunId();
  const runDir = path.join(runsRoot, runId);
  if (!isInsideRoot(runsRoot, runDir)) {
    const msg = `Resolved run directory escapes runs root: ${runDir}`;
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ status: 'error', code: 'INVALID_RUN_ID', detail: msg })}\n`);
    } else {
      console.error(`ERROR [INVALID_RUN_ID]: ${msg}`);
    }
    return 2;
  }

  const resolvedCwdArg = args.cwd ? expandEnvPath(args.cwd) : process.cwd();
  const originCwd = args.originWorkspace ? expandEnvPath(args.originWorkspace) : resolvedCwdArg;
  let targetCwd;
  if (args.scratch) {
    fs.mkdirSync(runDir, { recursive: true });
    targetCwd = path.join(runDir, 'workspace');
    fs.mkdirSync(targetCwd, { recursive: true });
  } else {
    targetCwd = resolvedCwdArg;
    let cwdValid = false;
    try {
      cwdValid = fs.statSync(targetCwd).isDirectory();
    } catch {
      cwdValid = false;
    }
    if (!cwdValid) {
      const msg = `Workspace directory does not exist: ${targetCwd}`;
      if (args.json) {
        process.stdout.write(`${JSON.stringify({ status: 'error', code: 'INVALID_CWD', detail: msg })}\n`);
      } else {
        console.error(`ERROR: ${msg}`);
      }
      return 2;
    }
    fs.mkdirSync(runDir, { recursive: true });
  }

  fs.writeFileSync(path.join(runDir, 'brief.md'), briefText, 'utf8');
  let prompt = briefText;
  if (briefText.length > INLINE_BRIEF_LIMIT) {
    const fullBriefPath = path.join(runDir, 'brief-full.md');
    fs.writeFileSync(fullBriefPath, briefText, 'utf8');
    prompt = `Your complete task brief is in the UTF-8 file ${fullBriefPath}. Read the whole file first, then carry out the task it describes.`;
  }

  const startedEpoch = Date.now() / 1000;
  const startedMono = Date.now();
  const progressPath = path.join(runDir, 'progress.jsonl');
  let seq = 0;

  const emitProgress = (kind, message, fields = {}) => {
    seq += 1;
    const elapsedSec = Math.max(0, (Date.now() - startedMono) / 1000);
    const cleanMsg = String(message || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 320);
    const line = `[agy ${formatClock(elapsedSec)}] ${cleanMsg}`;
    const rec = {
      seq,
      ts: nowIso(),
      elapsed_s: Math.round(elapsedSec * 100) / 100,
      kind,
      line,
    };
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined && v !== null) {
        rec[k] = v;
      }
    }
    fs.appendFileSync(progressPath, `${JSON.stringify(rec)}\n`, 'utf8');
    if (!args.quietProgress && !args.json) {
      process.stdout.write(`${line}\n`);
    }
  };

  const requestedModel = args.model || null;
  const originChatUri = normalizeOptionalString(args.originChatUri ?? process.env.AGY_ORIGIN_CHAT_URI);
  const originSessionUri = normalizeOptionalString(args.originSessionUri ?? process.env.AGY_ORIGIN_SESSION_URI);
  const originChatId =
    normalizeOptionalString(args.originChatId ?? process.env.AGY_ORIGIN_CHAT_ID, 128) ||
    extractCopilotOriginChatIdFromPath(originCwd);
  const briefSha256 = sha256Text(briefText);
  const runMeta = {
    run_id: runId,
    run_dir: runDir,
    pid: process.pid,
    child_pid: null,
    cwd: targetCwd,
    origin_cwd: originCwd,
    ...(originChatUri ? { origin_chat_uri: originChatUri } : {}),
    ...(originSessionUri ? { origin_session_uri: originSessionUri } : {}),
    ...(originChatId ? { origin_chat_id: originChatId } : {}),
    ...(resolvedBriefFile ? { brief_file: resolvedBriefFile } : {}),
    brief_sha256: briefSha256,
    lock_file: null,
    started_at: nowIso(),
    started_epoch: startedEpoch,
    finished_at: null,
    status: 'running',
    requested_model: requestedModel,
    conversation_id: null,
    source: 'wrapper',
  };
  writeJsonAtomic(path.join(runDir, 'run_meta.json'), runMeta);

  emitProgress('start', `start run_id=${runId} model=${requestedModel || 'default'} cwd=${targetCwd}`, {
    run_id: runId,
    run_dir: runDir,
    model: requestedModel || undefined,
    cwd: targetCwd,
    origin_cwd: originCwd,
    origin_chat_uri: originChatUri || undefined,
    origin_session_uri: originSessionUri || undefined,
    origin_chat_id: originChatId || undefined,
  });

  const warnings = [];
  let beforeSnap = null;
  if (!args.noSnapshot) {
    try {
      beforeSnap = createWorkspaceSnapshot(targetCwd, runDir);
    } catch (err) {
      warnings.push({ code: 'WORKSPACE_SNAPSHOT_FAILED', detail: err.message });
    }
  }

  const agyArgv = ['--output-format', 'stream-json'];
  if (requestedModel) {
    agyArgv.push('--model', requestedModel);
  }
  if (args.effort) {
    agyArgv.push('--effort', args.effort);
  }
  if (args.mode) {
    agyArgv.push('--mode', args.mode);
  }
  if (args.sandbox) {
    agyArgv.push('--sandbox');
  }
  if (args.resume) {
    agyArgv.push('--conversation', args.resume);
  }
  if (args.continueLast) {
    agyArgv.push('--continue');
  }
  // Security: NEVER pass --dangerously-skip-permissions unless explicitly requested by caller.
  if (args.dangerouslySkipPermissions) {
    agyArgv.push('--dangerously-skip-permissions');
  }
  agyArgv.push('-p', prompt);

  const state = {
    conversationId: null,
    selectedModel: null,
    permissionMode: null,
    resultObj: null,
    toolSteps: 0,
    seenSteps: new Set(),
    stepTexts: new Map(),
    loggedActiveSteps: new Set(),
    activeLabel: null,
    usageKnown: false,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
    stderrText: '',
    cancelled: false,
    cancelReason: null,
    timedOut: false,
    plainStdoutLines: [],
    plainStdoutChars: 0,
  };

  const handleStreamEvent = ev => {
    if (!ev || typeof ev !== 'object') {
      return;
    }
    const kind = ev.event;
    if (kind === 'init') {
      state.conversationId = ev.conversation_id || state.conversationId;
      const info = ev.init && typeof ev.init === 'object' ? ev.init : {};
      state.selectedModel = typeof info.model === 'string' ? info.model : state.selectedModel;
      state.permissionMode = typeof info.permission_mode === 'string' ? info.permission_mode : state.permissionMode;
      runMeta.conversation_id = state.conversationId;
      try {
        writeJsonAtomic(path.join(runDir, 'run_meta.json'), runMeta);
      } catch {
        // Ignore transient write error
      }
      emitProgress(
        'init',
        `init conv=${state.conversationId || 'none'} model=${state.selectedModel || 'unknown'} mode=${state.permissionMode || 'default'}`,
        {
          conversation_id: state.conversationId,
          model: state.selectedModel,
          permission_mode: state.permissionMode,
        },
      );
      return;
    }
    if (kind === 'command_result') {
      const cmd = ev.command && typeof ev.command === 'object' ? ev.command : null;
      if (cmd && typeof cmd.name === 'string') {
        emitProgress('command_result', `slash /${cmd.name} completed`, { command: cmd.name });
      }
      return;
    }
    if (kind === 'result') {
      if (ev.result && typeof ev.result === 'object') {
        state.resultObj = ev.result;
        if (typeof ev.result.conversation_id === 'string' && ev.result.conversation_id) {
          state.conversationId = ev.result.conversation_id;
        }
        if (ev.result.usage && typeof ev.result.usage === 'object') {
          for (const uk of ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens']) {
            if (typeof ev.result.usage[uk] === 'number') {
              state.usage[uk] = ev.result.usage[uk];
              state.usageKnown = true;
            }
          }
        }
        state.activeLabel = null;
      }
      return;
    }
    if (kind !== 'step_update' || !ev.step_update || typeof ev.step_update !== 'object') {
      return;
    }
    const su = ev.step_update;
    const stepType = su.step_type;
    const stepIdx = typeof su.step_index === 'number' ? su.step_index : null;
    if (stepIdx !== null) {
      state.seenSteps.add(stepIdx);
    }
    const stState = su.state;

    if (stepType === 'agent_response') {
      if (stState === 'ACTIVE') {
        state.activeLabel = 'thinking/responding';
        if (typeof su.text_delta === 'string' && su.text_delta && stepIdx !== null) {
          const cur = state.stepTexts.get(stepIdx) || '';
          if (cur.length < 12288) {
            state.stepTexts.set(stepIdx, cur + su.text_delta.slice(0, 12288 - cur.length));
          }
        }
      } else if (stState === 'DONE') {
        state.activeLabel = null;
        if (su.usage && typeof su.usage === 'object') {
          for (const uk of ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens']) {
            if (typeof su.usage[uk] === 'number') {
              state.usage[uk] = (state.usage[uk] || 0) + su.usage[uk];
              state.usageKnown = true;
            }
          }
        }
        let txt = stepIdx !== null ? state.stepTexts.get(stepIdx) || '' : '';
        if (stepIdx !== null) {
          state.stepTexts.delete(stepIdx);
        }
        if (typeof su.text_delta === 'string' && su.text_delta) {
          txt += su.text_delta;
        }
        if (typeof su.text === 'string' && su.text.length >= txt.length) {
          txt = su.text;
        }
        const collapsed = txt.replace(/\s+/g, ' ').trim();
        if (collapsed) {
          const snippet = collapsed.length > 200 ? `${collapsed.slice(0, 200)}...` : collapsed;
          const cleanFull = txt.trim().length > 6000 ? `${txt.trim().slice(0, 6000)}\n...[truncated]` : txt.trim();
          emitProgress('says', `says: ${snippet}`, { step_index: stepIdx, text: snippet, full_text: cleanFull });
        }
      }
      return;
    }

    if (stepType === 'error_message' && stState === 'DONE') {
      const rawErr = su.error_message || su.error || su.message || 'agent reported step error';
      emitProgress('step_error', `step error: ${String(rawErr).replace(/\s+/g, ' ').trim().slice(0, 200)}`, {
        step_index: stepIdx,
      });
      return;
    }

    if (stepType === 'subagent') {
      const agents = Array.isArray(su.subagent_info?.subagents) ? su.subagent_info.subagents : [];
      const desc = agents.map(a => `${a.type_name || 'subagent'}${a.role ? ` (${a.role})` : ''}`).join(', ') || 'subagent';
      if (stState === 'ACTIVE') {
        state.activeLabel = 'subagent';
        if (stepIdx === null || !state.loggedActiveSteps.has(stepIdx)) {
          if (stepIdx !== null) {
            state.loggedActiveSteps.add(stepIdx);
          }
          emitProgress('subagent_start', `subagent start: ${desc.slice(0, 180)}`, { step_index: stepIdx });
        }
      } else if (stState === 'DONE') {
        state.activeLabel = null;
        emitProgress('subagent_finish', `subagent done: ${desc.slice(0, 180)}`, { step_index: stepIdx });
      }
      return;
    }

    if (stepType === 'tool') {
      const info = su.tool_info && typeof su.tool_info === 'object' ? su.tool_info : {};
      const name = String(su.tool_name || info.name || 'tool');
      const params = info.parameters && typeof info.parameters === 'object' ? info.parameters : {};
      if (stState === 'ACTIVE') {
        state.activeLabel = name;
        if (stepIdx === null || !state.loggedActiveSteps.has(stepIdx)) {
          if (name === 'run_command' && typeof params.CommandLine === 'string') {
            if (stepIdx !== null) {
              state.loggedActiveSteps.add(stepIdx);
            }
            const cmdShort = params.CommandLine.replace(/\s+/g, ' ').trim().slice(0, 140);
            emitProgress('cmd_start', `cmd start: ${cmdShort}`, { step_index: stepIdx, tool: name, cmd: cmdShort });
          } else if (name === 'run_workflow') {
            if (stepIdx !== null) {
              state.loggedActiveSteps.add(stepIdx);
            }
            const desc = String(params.Description || params.ScriptPath || 'workflow').slice(0, 140);
            emitProgress('workflow_start', `workflow start: ${desc}`, { step_index: stepIdx, tool: name });
          }
        }
        return;
      }

      state.activeLabel = null;
      if (stState !== 'DONE') {
        return;
      }
      state.toolSteps += 1;
      const output = typeof info.output === 'string' ? info.output : '';
      const dur = typeof su.duration_seconds === 'number' ? Math.round(su.duration_seconds * 100) / 100 : null;
      const durS = dur !== null && dur >= 1 ? ` (${dur.toFixed(1)}s)` : '';

      if (name === 'run_command') {
        const command = typeof params.CommandLine === 'string' ? params.CommandLine : '';
        const cmdShort = command.replace(/\s+/g, ' ').trim().slice(0, 140);
        const exitMatch = output.match(/exited with code (-?\d+)/i);
        const exitNum = exitMatch ? Number(exitMatch[1]) : null;
        const outLines = output
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(s => s && !/^(Created At:|Completed At:|Command output:|Command exited with code )/.test(s));
        const outTail = outLines.length > 0 ? outLines.slice(-6).join('\n').slice(0, 600) : null;
        if (exitNum !== null && exitNum !== 0) {
          emitProgress('cmd_failed', `cmd FAILED (exit ${exitNum})${durS}: ${cmdShort}`, {
            step_index: stepIdx,
            tool: name,
            cmd: cmdShort,
            exit: exitNum,
            duration_s: dur,
            output_tail: outTail,
          });
        } else {
          emitProgress('cmd_done', `cmd ok (${exitNum === 0 ? '0' : 'done'})${durS}: ${cmdShort}`, {
            step_index: stepIdx,
            tool: name,
            cmd: cmdShort,
            exit: exitNum,
            duration_s: dur,
            output_tail: outTail,
          });
        }
      } else if (WRITE_TOOL_RE.test(name) && !name.startsWith('browser_')) {
        const targ = extractToolTarget(params, targetCwd);
        emitProgress('file_write', `tool ${name}${targ ? ` ${targ}` : ''}`, {
          step_index: stepIdx,
          tool: name,
          file: targ || undefined,
        });
      } else {
        const targ = extractToolTarget(params, targetCwd);
        emitProgress('tool', `tool ${name}${targ ? ` ${targ}` : ''}`, {
          step_index: stepIdx,
          tool: name,
          target: targ || undefined,
        });
      }
    }
  };

  let child;
  let exitCode = 1;
  try {
    const sp = resolveCliSpawn(cli.executablePath, agyArgv);
    const childEnv = addGitSafeDirectoryEnv(process.env, targetCwd);
    if (sp.command !== process.execPath) {
      delete childEnv.ELECTRON_RUN_AS_NODE;
    }
    child = spawn(sp.command, sp.args, {
      cwd: targetCwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    });
  } catch (err) {
    fs.rmSync(path.join(runDir, '_baseline_stage'), { recursive: true, force: true });
    fs.rmSync(path.join(runDir, '_baseline_manifest.json'), { force: true });
    const detail = `Failed to launch Antigravity CLI: ${err.message}`;
    runMeta.finished_at = nowIso();
    runMeta.status = 'error';
    try {
      writeJsonAtomic(path.join(runDir, 'run_meta.json'), runMeta);
    } catch {
      // Ignore transient lock
    }
    emitProgress('done', `done status=error`, { status: 'error' });
    const sum = {
      run_id: runId,
      status: 'error',
      detail,
      requested_model: requestedModel,
      model: requestedModel || 'unknown',
      warnings,
      cwd: targetCwd,
      origin_cwd: originCwd,
      ...(originChatUri ? { origin_chat_uri: originChatUri } : {}),
      ...(originSessionUri ? { origin_session_uri: originSessionUri } : {}),
      ...(originChatId ? { origin_chat_id: originChatId } : {}),
      duration_s: 0,
      tool_steps: 0,
      changes: null,
      run_dir: runDir,
    };
    writeJsonAtomic(path.join(runDir, 'summary.json'), sum);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(sum, null, 2)}\n`);
    } else {
      console.error(`ERROR: ${detail}`);
    }
    return 1;
  }

  runMeta.child_pid = child.pid ?? null;
  writeJsonAtomic(path.join(runDir, 'run_meta.json'), runMeta);

  const cancelPath = path.join(runDir, 'cancel.json');
  const checkCancel = (terminate = true) => {
    if (state.cancelled || !fs.existsSync(cancelPath)) {
      return;
    }
    state.cancelled = true;
    try {
      const c = JSON.parse(fs.readFileSync(cancelPath, 'utf8'));
      state.cancelReason = typeof c.reason === 'string' ? c.reason : 'cancelled via cancel.json';
    } catch {
      state.cancelReason = 'cancelled via cancel.json';
    }
    if (terminate) {
      terminateChildTree(child.pid, child);
    }
  };

  const onSignal = sig => {
    state.cancelled = true;
    state.cancelReason = `received ${sig}`;
    terminateChildTree(child.pid, child);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const cancelInterval = setInterval(checkCancel, 500);
  let heartbeatTimer = null;
  if (args.heartbeatInterval > 0) {
    heartbeatTimer = setInterval(() => {
      const elapsedS = Math.round((Date.now() - startedMono) / 1000);
      emitProgress(
        'heartbeat',
        `heartbeat elapsed=${elapsedS}s steps=${state.seenSteps.size} tools=${state.toolSteps}${state.activeLabel ? ` active=${state.activeLabel}` : ''}`,
        {
          steps: state.seenSteps.size,
          tool_steps: state.toolSteps,
          active: state.activeLabel || undefined,
          tokens: state.usageKnown ? { ...state.usage } : undefined,
        },
      );
    }, args.heartbeatInterval * 1000);
  }

  let timeoutTimer = null;
  if (args.timeout > 0) {
    timeoutTimer = setTimeout(() => {
      state.timedOut = true;
      terminateChildTree(child.pid, child);
    }, args.timeout * 1000);
  }

  let stdoutRemainder = '';
  child.stdout.on('data', chunk => {
    stdoutRemainder += chunk.toString('utf8');
    const lines = stdoutRemainder.split(/\r?\n/);
    stdoutRemainder = lines.pop() ?? '';
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        continue;
      }
      try {
        handleStreamEvent(JSON.parse(trimmed));
      } catch {
        if (state.plainStdoutChars < 65536) {
          const piece = trimmed.slice(0, 65536 - state.plainStdoutChars);
          state.plainStdoutLines.push(piece);
          state.plainStdoutChars += piece.length;
        }
      }
    }
  });

  child.stderr.on('data', chunk => {
    const text = chunk.toString('utf8');
    if (state.stderrText.length < 32768) {
      state.stderrText += text.slice(0, 32768 - state.stderrText.length);
    }
  });

  exitCode = await new Promise(resolve => {
    child.on('error', err => {
      state.stderrText += `\nspawn error: ${err.message}`;
      resolve(1);
    });
    child.on('close', code => {
      resolve(typeof code === 'number' ? code : 1);
    });
  });

  clearInterval(cancelInterval);
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
  }
  if (timeoutTimer) {
    clearTimeout(timeoutTimer);
  }
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);

  if (stdoutRemainder.trim()) {
    try {
      handleStreamEvent(JSON.parse(stdoutRemainder.trim()));
    } catch {
      state.plainStdoutLines.push(stdoutRemainder.trim());
    }
  }
  checkCancel(false);

  let changesDoc = null;
  if (beforeSnap) {
    try {
      changesDoc = finalizeWorkspaceChanges(targetCwd, runDir, beforeSnap);
    } catch (err) {
      warnings.push({ code: 'WORKSPACE_DIFF_FAILED', detail: err.message });
    }
  }

  let { status, detail } = classifyRun({
    cancelled: state.cancelled,
    cancelReason: state.cancelReason,
    timedOut: state.timedOut,
    timeoutSec: args.timeout,
    resultObj: state.resultObj,
    stderrText: state.stderrText,
    exitCode,
  });

  if (requestedModel && state.selectedModel && requestedModel.toLowerCase() !== state.selectedModel.toLowerCase()) {
    warnings.push({
      code: 'MODEL_SELECTION_MISMATCH',
      requested_model: requestedModel,
      client_selected_model: state.selectedModel,
    });
    emitProgress(
      'warning',
      `warning MODEL_SELECTION_MISMATCH: requested=${requestedModel} selected=${state.selectedModel}`,
      { code: 'MODEL_SELECTION_MISMATCH' },
    );
    if (status === 'ok') {
      status = 'ok_with_warning';
    }
  }

  const responseText =
    (typeof state.resultObj?.response === 'string' && state.resultObj.response.trim()) ||
    (state.plainStdoutLines.length > 0 ? state.plainStdoutLines.join('\n') : '');
  if (responseText) {
    fs.writeFileSync(path.join(runDir, 'response.md'), responseText, 'utf8');
  }

  const durationS = Math.round(((Date.now() - startedMono) / 1000) * 10) / 10;
  emitProgress('done', `done status=${status}`, {
    status,
    duration_s: durationS,
    tool_steps: state.toolSteps,
    changes: changesDoc ? changesDoc.counts : undefined,
  });

  runMeta.child_pid = null;
  runMeta.finished_at = nowIso();
  runMeta.status = status;
  runMeta.conversation_id = state.conversationId;
  try {
    writeJsonAtomic(path.join(runDir, 'run_meta.json'), runMeta);
  } catch {
    // Ensure summary.json is always written even if run_meta.json is transiently locked
  }

  const summary = {
    run_id: runId,
    status,
    detail,
    conversation_id: state.conversationId,
    requested_model: requestedModel,
    model: state.selectedModel || requestedModel || 'default',
    client_selected_model: state.selectedModel,
    warnings,
    cwd: targetCwd,
    origin_cwd: originCwd,
    ...(originChatUri ? { origin_chat_uri: originChatUri } : {}),
    ...(originSessionUri ? { origin_session_uri: originSessionUri } : {}),
    ...(originChatId ? { origin_chat_id: originChatId } : {}),
    duration_s: durationS,
    tool_steps: state.toolSteps,
    changes: changesDoc
      ? { counts: changesDoc.counts, lines: changesDoc.lines }
      : null,
    response: responseText.length > 8000 ? `${responseText.slice(0, 8000)}\n...[truncated; see response.md]` : responseText,
    run_dir: runDir,
  };
  writeJsonAtomic(path.join(runDir, 'summary.json'), summary);

  if (args.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    console.log(`Run ${runId} finished: status=${status} duration=${durationS}s dir=${runDir}`);
    if (detail) {
      console.error(`Detail: ${detail}`);
    }
  }

  return status === 'ok' || status === 'ok_with_warning' || status === 'cancelled' ? 0 : 1;
}

function parseCliArgs(argv) {
  const [subcmd, ...rest] = argv;
  if (!subcmd || subcmd === '-h' || subcmd === '--help') {
    return { subcmd: 'help' };
  }
  const opts = {
    subcmd,
    positional: [],
    files: [],
    json: false,
    yes: false,
    scratch: false,
    sandbox: false,
    continueLast: false,
    noSnapshot: false,
    quietProgress: false,
    dangerouslySkipPermissions: false,
    heartbeatInterval: 30,
    timeout: 0,
  };
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    const next = () => {
      if (i + 1 >= rest.length) {
        throw new Error(`Missing value for ${tok}`);
      }
      i += 1;
      return rest[i];
    };
    switch (tok) {
      case '--cwd': opts.cwd = next(); break;
      case '--origin-workspace': opts.originWorkspace = next(); break;
      case '--origin-chat-uri': opts.originChatUri = next(); break;
      case '--origin-session-uri': opts.originSessionUri = next(); break;
      case '--origin-chat-id': opts.originChatId = next(); break;
      case '--runs-dir': opts.runsDir = next(); break;
      case '--run-id': opts.runId = next(); break;
      case '--cli-path': opts.cliPath = next(); break;
      case '--brief': opts.brief = next(); break;
      case '--brief-file': opts.briefFile = next(); break;
      case '--model': opts.model = next(); break;
      case '--effort': opts.effort = next(); break;
      case '--mode': opts.mode = next(); break;
      case '--resume': opts.resume = next(); break;
      case '--timeout': opts.timeout = Number(next()) || 0; break;
      case '--heartbeat-interval': opts.heartbeatInterval = Number(next()) || 0; break;
      case '--file': opts.files.push(next()); break;
      case '--json': opts.json = true; break;
      case '--yes': opts.yes = true; break;
      case '--scratch': opts.scratch = true; break;
      case '--sandbox': opts.sandbox = true; break;
      case '--continue-last': opts.continueLast = true; break;
      case '--no-snapshot': opts.noSnapshot = true; break;
      case '--quiet-progress': opts.quietProgress = true; break;
      case '--dangerously-skip-permissions': opts.dangerouslySkipPermissions = true; break;
      case '-h':
      case '--help':
        opts.subcmd = 'help';
        break;
      default:
        if (tok.startsWith('-')) {
          throw new Error(`Unknown option: ${tok}`);
        }
        opts.positional.push(tok);
        break;
    }
  }
  return opts;
}

function printHelp() {
  console.log([
    'Usage: node agy-bridge-runner.mjs <command> [options]',
    '',
    'Commands:',
    '  doctor [--cli-path <path>] [--runs-dir <dir>] [--json]',
    '      Check Node.js, local Antigravity CLI (agy), and watched runs directory.',
    '  run --cwd <dir> (--brief <text> | --brief-file <file>) [options]',
    '      Run a task with local Antigravity CLI (agy) and stream Run Directory Protocol artifacts.',
    '      Options: --origin-workspace <dir> --origin-chat-uri <uri> --origin-session-uri <uri>',
    '               --origin-chat-id <id> --runs-dir <dir> --run-id <id> --cli-path <path>',
    '               --model <slug> --effort <lvl> --mode <plan|accept-edits|auto> --sandbox',
    '               --scratch --resume <id> --continue-last --timeout <sec>',
    '               --heartbeat-interval <sec> --no-snapshot --quiet-progress --json',
    '  revert <run_dir> [--file <posix_rel>]... --yes [--json]',
    '      SHA-256-verified revert against changes.json and baseline/.',
  ].join('\n'));
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = 2;
    return;
  }

  if (opts.subcmd === 'help') {
    printHelp();
    return;
  }
  if (opts.subcmd === 'doctor') {
    process.exitCode = cmdDoctor(opts);
    return;
  }
  if (opts.subcmd === 'run') {
    process.exitCode = await cmdRun(opts);
    return;
  }
  if (opts.subcmd === 'revert') {
    const runDir = opts.positional[0];
    if (!runDir) {
      console.error('ERROR: revert requires a <run_dir> argument.');
      process.exitCode = 2;
      return;
    }
    const { exitCode, result } = runRevert(runDir, opts.files, opts.yes);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = exitCode;
    return;
  }

  console.error(`ERROR: Unknown command "${opts.subcmd}". Run with --help for usage.`);
  process.exitCode = 2;
}

main().catch(err => {
  console.error(`FATAL: ${err && err.stack ? err.stack : String(err)}`);
  process.exitCode = 1;
});
