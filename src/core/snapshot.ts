import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ChangesDoc, FileChangeItem, safeReadJson } from './runParser';

export const DEFAULT_SNAPSHOT_MAX_FILES = 10000;
export const DEFAULT_SNAPSHOT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SNAPSHOT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_DIFF_BYTES = 10 * 1024 * 1024;
const BINARY_SKIP_SIZE = 262144;

export const SNAPSHOT_IGNORED_DIRS = new Set<string>([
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

export const LARGE_BINARY_EXTENSIONS = new Set<string>([
  '.exe', '.dll', '.pyd', '.so', '.dylib', '.pdb', '.obj', '.o', '.a', '.lib',
  '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar', '.whl', '.jar', '.war',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf',
  '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.flac',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.sqlite', '.sqlite3', '.db', '.parquet', '.onnx', '.pt', '.pth', '.bin', '.safetensors',
]);

export interface SnapshotOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface ScannedFileEntry {
  size: number;
  mtimeMs: number;
  sha256: string | null;
  isBinary: boolean;
  oversized: boolean;
  staged?: boolean;
}

export interface WorkspaceSnapshot {
  cwd: string;
  files: Record<string, ScannedFileEntry>;
  skippedLargeBinaries: number;
  truncated: boolean;
  truncationReason: string | null;
  stagedBytes: number;
  budgetCapped: boolean;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface BaselineManifestEntry {
  sha256: string | null;
  size: number;
  isBinary: boolean;
  oversized: boolean;
  baselineRelPath: string | null;
}

export interface BaselineManifest {
  runDir: string;
  cwd: string;
  source: 'manifest' | 'stage' | 'changes';
  files: Record<string, BaselineManifestEntry>;
  maxFiles: number;
  maxFileBytes: number;
}

export function toPosixRel(fromRoot: string, targetPath: string): string {
  const rel = path.relative(path.resolve(fromRoot), path.resolve(targetPath));
  return rel.split(path.sep).join('/');
}

export function sha256AndBinary(filePath: string): { sha256: string; size: number; isBinary: boolean } {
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

function isIgnoredDir(dirPath: string, dirName: string): boolean {
  if (SNAPSHOT_IGNORED_DIRS.has(dirName.toLowerCase())) {
    return true;
  }
  try {
    if (fs.existsSync(path.join(dirPath, 'pyvenv.cfg'))) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

function isReparseOrSymlink(targetPath: string): boolean {
  try {
    const lst = fs.lstatSync(targetPath);
    return lst.isSymbolicLink();
  } catch {
    return true;
  }
}

export function scanWorkspace(
  cwd: string,
  excludeDir: string | null,
  options?: { maxFiles?: number; maxFileBytes?: number },
): {
  files: Record<string, ScannedFileEntry>;
  skippedLargeBinaries: number;
  truncated: boolean;
  truncationReason: string | null;
} {
  const maxFiles = options?.maxFiles ?? DEFAULT_SNAPSHOT_MAX_FILES;
  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_SNAPSHOT_MAX_FILE_BYTES;
  const cwdRes = path.resolve(cwd);
  const exclRes = excludeDir && fs.existsSync(excludeDir) ? path.resolve(excludeDir) : null;
  const exclKey = exclRes ? (process.platform === 'win32' ? exclRes.toLowerCase() : exclRes) : null;

  const files: Record<string, ScannedFileEntry> = {};
  let skippedLargeBinaries = 0;
  let truncated = false;
  let truncationReason: string | null = null;
  let count = 0;

  const walk = (currentDir: string): void => {
    if (truncated) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const subDirs: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (isReparseOrSymlink(fullPath)) {
        continue;
      }
      if (entry.isDirectory()) {
        const dirKey = process.platform === 'win32' ? path.resolve(fullPath).toLowerCase() : path.resolve(fullPath);
        if (exclKey && dirKey === exclKey) {
          continue;
        }
        if (isIgnoredDir(fullPath, entry.name)) {
          continue;
        }
        subDirs.push(fullPath);
      } else if (entry.isFile()) {
        let st: fs.Stats;
        try {
          st = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (LARGE_BINARY_EXTENSIONS.has(ext) && st.size > BINARY_SKIP_SIZE) {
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
            isBinary: LARGE_BINARY_EXTENSIONS.has(ext),
            oversized: true,
          };
          count++;
        } else {
          try {
            const { sha256, size, isBinary } = sha256AndBinary(fullPath);
            files[rel] = {
              size,
              mtimeMs: st.mtimeMs,
              sha256,
              isBinary,
              oversized: false,
            };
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

export function createWorkspaceSnapshot(
  cwd: string,
  runDir: string,
  options?: SnapshotOptions,
): WorkspaceSnapshot {
  const maxFiles = options?.maxFiles ?? DEFAULT_SNAPSHOT_MAX_FILES;
  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_SNAPSHOT_MAX_FILE_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_SNAPSHOT_MAX_TOTAL_BYTES;
  const cwdRes = path.resolve(cwd);
  const runDirRes = path.resolve(runDir);

  const scanned = scanWorkspace(cwdRes, runDirRes, { maxFiles, maxFileBytes });
  const stageDir = path.join(runDirRes, '_baseline_stage');
  fs.mkdirSync(stageDir, { recursive: true });

  let stagedBytes = 0;
  let budgetCapped = false;

  for (const [rel, info] of Object.entries(scanned.files)) {
    info.staged = false;
    if (info.oversized || (info.isBinary && info.size > BINARY_SKIP_SIZE)) {
      continue;
    }
    if (stagedBytes + info.size > maxTotalBytes) {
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
    truncationReason = `baseline staging capped at maxTotalBytes=${maxTotalBytes}`;
  }

  const snap: WorkspaceSnapshot = {
    cwd: cwdRes,
    files: scanned.files,
    skippedLargeBinaries: scanned.skippedLargeBinaries,
    truncated: scanned.truncated,
    truncationReason,
    stagedBytes,
    budgetCapped,
    maxFiles,
    maxFileBytes,
    maxTotalBytes,
  };

  // Persist manifest so live file-watcher diffing works without re-hashing staged copies
  const manifestData = {
    cwd: cwdRes,
    maxFiles,
    maxFileBytes,
    files: Object.fromEntries(
      Object.entries(scanned.files).map(([rel, f]) => [
        rel,
        {
          sha256: f.sha256,
          size: f.size,
          isBinary: f.isBinary,
          oversized: f.oversized,
          baselineRelPath: f.staged ? `_baseline_stage/${rel}` : null,
        } satisfies BaselineManifestEntry,
      ]),
    ),
  };
  fs.writeFileSync(path.join(runDirRes, '_baseline_manifest.json'), JSON.stringify(manifestData, null, 2), 'utf8');

  return snap;
}

/**
 * Ensures a pre-image is recorded in the snapshot BEFORE applying a client-side `fs/write_text_file`.
 */
export function capturePreWriteBaseline(
  snapshot: WorkspaceSnapshot,
  runDir: string,
  targetAbsPath: string,
): void {
  const cwdRes = path.resolve(snapshot.cwd);
  const absRes = path.resolve(targetAbsPath);
  const rel = toPosixRel(cwdRes, absRes);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return;
  }
  if (Object.prototype.hasOwnProperty.call(snapshot.files, rel)) {
    return; // Already captured at turn start
  }
  if (!fs.existsSync(absRes)) {
    return; // Newly created file -> had no pre-image (will be classified as added)
  }
  try {
    const st = fs.statSync(absRes);
    if (!st.isFile() || st.size > snapshot.maxFileBytes) {
      return;
    }
    const { sha256, size, isBinary } = sha256AndBinary(absRes);
    const stageDst = path.join(runDir, '_baseline_stage', ...rel.split('/'));
    let staged = false;
    if (snapshot.stagedBytes + size <= snapshot.maxTotalBytes) {
      fs.mkdirSync(path.dirname(stageDst), { recursive: true });
      fs.copyFileSync(absRes, stageDst);
      snapshot.stagedBytes += size;
      staged = true;
    }
    snapshot.files[rel] = {
      size,
      mtimeMs: st.mtimeMs,
      sha256,
      isBinary,
      oversized: false,
      staged,
    };
  } catch {
    // Ignore
  }
}

function buildSimpleLineDiff(beforeLines: string[], afterLines: string[], rel: string, isAdded: boolean, isDeleted: boolean): {
  patch: string;
  linesAdded: number;
  linesDeleted: number;
} {
  const fromHdr = isAdded ? '/dev/null' : `a/${rel}`;
  const toHdr = isDeleted ? '/dev/null' : `b/${rel}`;
  if (isAdded) {
    const body = afterLines.map(l => `+${l}`).join('\n');
    const hunk = afterLines.length > 0 ? `@@ -0,0 +1,${afterLines.length} @@\n${body}\n` : '';
    return {
      patch: `diff --git a/${rel} b/${rel}\n--- ${fromHdr}\n+++ ${toHdr}\n${hunk}`,
      linesAdded: afterLines.length,
      linesDeleted: 0,
    };
  }
  if (isDeleted) {
    const body = beforeLines.map(l => `-${l}`).join('\n');
    const hunk = beforeLines.length > 0 ? `@@ -1,${beforeLines.length} +0,0 @@\n${body}\n` : '';
    return {
      patch: `diff --git a/${rel} b/${rel}\n--- ${fromHdr}\n+++ ${toHdr}\n${hunk}`,
      linesAdded: 0,
      linesDeleted: beforeLines.length,
    };
  }

  // Find common prefix and suffix for compact single-hunk unified diff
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
    return {
      patch: `diff --git a/${rel} b/${rel}\n# line-ending or encoding change in ${rel}\n`,
      linesAdded: 0,
      linesDeleted: 0,
    };
  }

  const ctxBeforeStart = Math.max(0, start - 2);
  const ctxAfterEnd = Math.min(beforeLines.length, endBefore + 3);
  const preCtx = beforeLines.slice(ctxBeforeStart, start);
  const postCtx = beforeLines.slice(endBefore + 1, ctxAfterEnd);

  const oldCount = preCtx.length + removed.length + postCtx.length;
  const newCount = preCtx.length + added.length + postCtx.length;
  const oldLine = oldCount === 0 ? 0 : ctxBeforeStart + 1;
  const newLine = newCount === 0 ? 0 : ctxBeforeStart + 1;

  const hunkLines = [
    ...preCtx.map(l => ` ${l}`),
    ...removed.map(l => `-${l}`),
    ...added.map(l => `+${l}`),
    ...postCtx.map(l => ` ${l}`),
  ];

  return {
    patch: `diff --git a/${rel} b/${rel}\n--- ${fromHdr}\n+++ ${toHdr}\n@@ -${oldLine},${oldCount} +${newLine},${newCount} @@\n${hunkLines.join('\n')}\n`,
    linesAdded: added.length,
    linesDeleted: removed.length,
  };
}

export function finalizeWorkspaceChanges(
  cwd: string,
  runDir: string,
  beforeSnap: WorkspaceSnapshot,
): ChangesDoc {
  const cwdRes = path.resolve(cwd);
  const runDirRes = path.resolve(runDir);
  const stageDir = path.join(runDirRes, '_baseline_stage');
  const baselineDir = path.join(runDirRes, 'baseline');

  try {
    const afterScan = scanWorkspace(cwdRes, runDirRes, {
      maxFiles: beforeSnap.maxFiles,
      maxFileBytes: beforeSnap.maxFileBytes,
    });

    const beforeFiles = beforeSnap.files;
    const afterFiles = afterScan.files;
    const allPaths = Array.from(new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)])).sort();

    const addedList: FileChangeItem[] = [];
    const modifiedList: FileChangeItem[] = [];
    const deletedList: FileChangeItem[] = [];
    const diffChunks: string[] = [];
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
          const afterLines = fs.readFileSync(curFile, 'utf8').split(/\r?\n/);
          const d = buildSimpleLineDiff([], afterLines, rel, true, false);
          chunk = d.patch;
          linesAdded = d.linesAdded;
        }
        totalAddedLines += linesAdded;
        const chunkLen = Buffer.byteLength(chunk, 'utf8');
        if (diffBytes + chunkLen <= MAX_DIFF_BYTES) {
          diffChunks.push(chunk);
          diffBytes += chunkLen;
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
        let baselineRel: string | null = null;
        let keepFile: string | null = null;
        if (b.staged && fs.existsSync(stagedFile)) {
          keepFile = path.join(baselineDir, ...rel.split('/'));
          fs.mkdirSync(path.dirname(keepFile), { recursive: true });
          fs.renameSync(stagedFile, keepFile);
          baselineRel = `baseline/${rel}`;
        }
        let linesDeleted = 0;
        let chunk = `diff --git a/${rel} b/${rel}\nBinary or uncopied file a/${rel} deleted (${b.size} bytes)\n`;
        if (keepFile && !b.isBinary && !b.oversized && fs.existsSync(keepFile)) {
          const beforeLines = fs.readFileSync(keepFile, 'utf8').split(/\r?\n/);
          const d = buildSimpleLineDiff(beforeLines, [], rel, false, true);
          chunk = d.patch;
          linesDeleted = d.linesDeleted;
        }
        totalDeletedLines += linesDeleted;
        const chunkLen = Buffer.byteLength(chunk, 'utf8');
        if (diffBytes + chunkLen <= MAX_DIFF_BYTES) {
          diffChunks.push(chunk);
          diffBytes += chunkLen;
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
        let baselineRel: string | null = null;
        let keepFile: string | null = null;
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
          const beforeLines = fs.readFileSync(keepFile, 'utf8').split(/\r?\n/);
          const afterLines = fs.readFileSync(curFile, 'utf8').split(/\r?\n/);
          const d = buildSimpleLineDiff(beforeLines, afterLines, rel, false, false);
          chunk = d.patch;
          linesAdded = d.linesAdded;
          linesDeleted = d.linesDeleted;
        }
        totalAddedLines += linesAdded;
        totalDeletedLines += linesDeleted;
        const chunkLen = Buffer.byteLength(chunk, 'utf8');
        if (diffBytes + chunkLen <= MAX_DIFF_BYTES) {
          diffChunks.push(chunk);
          diffBytes += chunkLen;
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

    const truncated = Boolean(beforeSnap.truncated || afterScan.truncated || beforeSnap.budgetCapped);
    const truncReason = beforeSnap.truncationReason || afterScan.truncationReason;
    const changesDoc: ChangesDoc = {
      run_id: path.basename(runDirRes),
      run_dir: runDirRes,
      cwd: cwdRes,
      captured_at: new Date().toISOString(),
      snapshot_truncated: truncated,
      snapshot_truncation_reason: truncReason,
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

    fs.writeFileSync(path.join(runDirRes, 'changes.json'), JSON.stringify(changesDoc, null, 2), 'utf8');
    return changesDoc;
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(path.join(runDirRes, '_baseline_manifest.json'), { force: true });
  }
}

/**
 * Loads or constructs a BaselineManifest for live file-change detection while a run is still in progress.
 * Supports both `_baseline_manifest.json` (written by Antigravity Bridge ACP turns) and `_baseline_stage/`
 * (written by `agy_run.py` from the start of every wrapper run).
 */
export function loadOrBuildBaselineManifest(runDir: string, cwd: string): BaselineManifest | null {
  const runDirRes = path.resolve(runDir);
  const cwdRes = path.resolve(cwd);

  const manifestFile = path.join(runDirRes, '_baseline_manifest.json');
  if (fs.existsSync(manifestFile)) {
    const parsed = safeReadJson<{
      cwd?: string;
      maxFiles?: number;
      maxFileBytes?: number;
      files?: Record<string, BaselineManifestEntry>;
    }>(manifestFile);
    if (parsed && parsed.files && typeof parsed.files === 'object') {
      return {
        runDir: runDirRes,
        cwd: parsed.cwd ? path.resolve(parsed.cwd) : cwdRes,
        source: 'manifest',
        files: parsed.files,
        maxFiles: parsed.maxFiles ?? DEFAULT_SNAPSHOT_MAX_FILES,
        maxFileBytes: parsed.maxFileBytes ?? DEFAULT_SNAPSHOT_MAX_FILE_BYTES,
      };
    }
  }

  const stageDir = path.join(runDirRes, '_baseline_stage');
  if (fs.existsSync(stageDir)) {
    const stageScanned = scanWorkspace(stageDir, null, {
      maxFiles: DEFAULT_SNAPSHOT_MAX_FILES,
      maxFileBytes: DEFAULT_SNAPSHOT_MAX_FILE_BYTES,
    });
    const files: Record<string, BaselineManifestEntry> = {};
    for (const [rel, f] of Object.entries(stageScanned.files)) {
      files[rel] = {
        sha256: f.sha256,
        size: f.size,
        isBinary: f.isBinary,
        oversized: f.oversized,
        baselineRelPath: `_baseline_stage/${rel}`,
      };
    }
    return {
      runDir: runDirRes,
      cwd: cwdRes,
      source: 'stage',
      files,
      maxFiles: DEFAULT_SNAPSHOT_MAX_FILES,
      maxFileBytes: DEFAULT_SNAPSHOT_MAX_FILE_BYTES,
    };
  }

  return null;
}

export function detectLiveChanges(manifest: BaselineManifest): ChangesDoc {
  const cwdRes = path.resolve(manifest.cwd);
  const runDirRes = path.resolve(manifest.runDir);
  const current = scanWorkspace(cwdRes, runDirRes, {
    maxFiles: manifest.maxFiles,
    maxFileBytes: manifest.maxFileBytes,
  });

  const allPaths = Array.from(new Set([...Object.keys(manifest.files), ...Object.keys(current.files)])).sort();
  const added: FileChangeItem[] = [];
  const modified: FileChangeItem[] = [];
  const deleted: FileChangeItem[] = [];

  for (const rel of allPaths) {
    const b = manifest.files[rel];
    const a = current.files[rel];
    if (!b && a) {
      added.push({
        path: rel,
        after_sha256: a.sha256,
        after_size: a.size,
        is_binary: a.isBinary,
        oversized: a.oversized,
      });
    } else if (b && !a) {
      deleted.push({
        path: rel,
        before_sha256: b.sha256,
        before_size: b.size,
        is_binary: b.isBinary,
        oversized: b.oversized,
        baseline_path: b.baselineRelPath,
      });
    } else if (b && a) {
      const changed =
        b.sha256 !== null && a.sha256 !== null ? b.sha256 !== a.sha256 : b.size !== a.size;
      if (changed) {
        modified.push({
          path: rel,
          before_sha256: b.sha256,
          after_sha256: a.sha256,
          before_size: b.size,
          after_size: a.size,
          is_binary: a.isBinary || b.isBinary,
          oversized: a.oversized || b.oversized,
          baseline_path: b.baselineRelPath,
        });
      }
    }
  }

  return {
    run_id: path.basename(runDirRes),
    run_dir: runDirRes,
    cwd: cwdRes,
    counts: {
      added: added.length,
      modified: modified.length,
      deleted: deleted.length,
      total: added.length + modified.length + deleted.length,
    },
    added,
    modified,
    deleted,
  };
}

function normalizeSafeRelSegments(raw: string): string[] | null {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) {
    return null;
  }
  const parts = cleaned.split('/');
  if (parts.some(seg => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  return parts;
}

function isRegularNonSymlinkInsideRoot(rootDir: string, relSegments: string[]): string | null {
  const rootRes = path.resolve(rootDir);
  let cur = rootRes;
  for (let i = 0; i < relSegments.length; i++) {
    cur = path.join(cur, relSegments[i]);
    const relCheck = path.relative(rootRes, cur);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      return null;
    }
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        return null;
      }
      const isLast = i === relSegments.length - 1;
      if (isLast) {
        return lst.isFile() ? cur : null;
      }
      if (!lst.isDirectory()) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function resolveBaselineFileOnDisk(runDir: string, relPosixPath: string, explicitBaselineRel?: string | null): string | null {
  const relSegments = normalizeSafeRelSegments(relPosixPath);
  if (!relSegments) {
    return null;
  }
  const candidateSegmentsList: string[][] = [];
  if (explicitBaselineRel) {
    const expSegments = normalizeSafeRelSegments(explicitBaselineRel);
    if (expSegments) {
      candidateSegmentsList.push(expSegments);
    }
  }
  candidateSegmentsList.push(['baseline', ...relSegments]);
  candidateSegmentsList.push(['_baseline_stage', ...relSegments]);

  for (const segs of candidateSegmentsList) {
    const resolved = isRegularNonSymlinkInsideRoot(runDir, segs);
    if (resolved) {
      return resolved;
    }
  }
  return null;
}
