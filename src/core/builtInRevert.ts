import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ChangesDoc, FileChangeItem, safeReadJson } from './runParser';
import { RevertRefusalItem, RevertResult } from './revertRunner';
import { resolveBaselineFileOnDisk } from './snapshot';

export interface BuiltInRevertOptions {
  runDir: string;
  files?: string[];
}

function normalizeRelPath(raw: string): string | null {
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

function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  const rootRes = path.resolve(rootDir);
  const candRes = path.resolve(candidatePath);
  const rel = path.relative(rootRes, candRes);
  if (!rel) {
    return false;
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function hasSymlinkAlongPath(rootDir: string, relPosixPath: string): boolean {
  const rootRes = path.resolve(rootDir);
  const parts = relPosixPath.split('/');
  let cur = rootRes;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        return true;
      }
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return false;
      }
      return true;
    }
  }
  return false;
}

function sha256File(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

interface PlannedRevertAction {
  relPath: string;
  kind: 'modified' | 'deleted' | 'added';
  targetAbs: string;
  baselineAbs: string | null;
}

/**
 * Pure-Node, all-or-nothing SHA-256-verified revert against `changes.json` and `baseline/`.
 *
 * Pre-flight checks every requested file BEFORE mutating disk:
 * - Refuses path traversal, symlinks/reparse points, missing baselines, missing post-run hashes,
 *   post-run edits (`current sha256 !== after_sha256`), and recreated deleted files.
 * - If any requested file is refused, zero files are modified on disk.
 */
export function revertRunInProcess(options: BuiltInRevertOptions): RevertResult {
  const runDirRes = path.resolve(options.runDir);
  const changesPath = path.join(runDirRes, 'changes.json');
  if (!fs.existsSync(changesPath)) {
    return {
      status: 'error',
      run_id: path.basename(runDirRes),
      reverted_count: 0,
      reverted: [],
      refused: [],
      detail: `changes.json not found in ${runDirRes}`,
    };
  }

  const doc = safeReadJson<ChangesDoc>(changesPath);
  if (!doc || typeof doc !== 'object' || typeof doc.cwd !== 'string' || !doc.cwd.trim()) {
    return {
      status: 'error',
      run_id: path.basename(runDirRes),
      reverted_count: 0,
      reverted: [],
      refused: [],
      detail: 'Invalid or unreadable changes.json (missing workspace cwd).',
    };
  }

  const runId = typeof doc.run_id === 'string' && doc.run_id.trim() ? doc.run_id.trim() : path.basename(runDirRes);
  const cwdRes = path.resolve(doc.cwd);
  try {
    if (!fs.statSync(cwdRes).isDirectory()) {
      return {
        status: 'error',
        run_id: runId,
        reverted_count: 0,
        reverted: [],
        refused: [],
        detail: `Workspace directory does not exist: ${cwdRes}`,
      };
    }
  } catch {
    return {
      status: 'error',
      run_id: runId,
      reverted_count: 0,
      reverted: [],
      refused: [],
      detail: `Workspace directory does not exist: ${cwdRes}`,
    };
  }

  const requestedFiles = Array.isArray(options.files)
    ? options.files.map(f => normalizeRelPath(f)).filter((f): f is string => Boolean(f))
    : null;
  if (Array.isArray(options.files) && options.files.length > 0 && (!requestedFiles || requestedFiles.length !== options.files.length)) {
    return {
      status: 'error',
      run_id: runId,
      reverted_count: 0,
      reverted: [],
      refused: [],
      detail: 'Invalid file path requested for revert.',
    };
  }
  const wantedSet = requestedFiles && requestedFiles.length > 0 ? new Set(requestedFiles) : null;

  const entries: Array<{ kind: 'modified' | 'deleted' | 'added'; item: FileChangeItem }> = [];
  for (const kind of ['modified', 'deleted', 'added'] as const) {
    const list = Array.isArray(doc[kind]) ? doc[kind] : [];
    for (const item of list) {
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
      status: 'error',
      run_id: runId,
      reverted_count: 0,
      reverted: [],
      refused: [],
      detail: `Requested file(s) not recorded in changes.json: ${Array.from(wantedSet).join(', ')}`,
    };
  }

  const refused: RevertRefusalItem[] = [];
  const planned: PlannedRevertAction[] = [];

  // Phase 1: Strict pre-flight verification (no disk mutations)
  for (const { kind, item } of entries) {
    const rel = normalizeRelPath(item.path);
    if (!rel) {
      refused.push({
        path: String(item.path),
        kind,
        reason: 'unsafe or invalid relative path in changes.json',
      });
      continue;
    }

    const targetAbs = path.join(cwdRes, ...rel.split('/'));
    if (!isInsideRoot(cwdRes, targetAbs)) {
      refused.push({
        path: rel,
        kind,
        reason: 'target path escapes workspace root',
      });
      continue;
    }

    if (hasSymlinkAlongPath(cwdRes, rel)) {
      refused.push({
        path: rel,
        kind,
        reason: 'refused to touch symlink or path containing a symlink',
      });
      continue;
    }

    if (kind === 'modified' || kind === 'added') {
      const expectedSha = typeof item.after_sha256 === 'string' && item.after_sha256.trim()
        ? item.after_sha256.trim().toLowerCase()
        : null;
      if (!expectedSha) {
        refused.push({
          path: rel,
          kind,
          reason: 'missing post-run SHA-256 hash in changes.json (file may have been oversized)',
        });
        continue;
      }

      let st: fs.Stats;
      try {
        st = fs.lstatSync(targetAbs);
      } catch {
        refused.push({
          path: rel,
          kind,
          reason: 'file is missing on disk (modified or deleted since run ended)',
          expected_after_sha256: expectedSha,
        });
        continue;
      }
      if (!st.isFile() || st.isSymbolicLink()) {
        refused.push({
          path: rel,
          kind,
          reason: 'target is not a regular file',
          expected_after_sha256: expectedSha,
        });
        continue;
      }

      let currentSha: string;
      try {
        currentSha = sha256File(targetAbs).toLowerCase();
      } catch (err) {
        refused.push({
          path: rel,
          kind,
          reason: `unable to hash current file: ${(err as Error).message}`,
          expected_after_sha256: expectedSha,
        });
        continue;
      }
      if (currentSha !== expectedSha) {
        refused.push({
          path: rel,
          kind,
          reason: 'current file hash differs from post-run hash (modified since run ended)',
          expected_after_sha256: expectedSha,
          current_sha256: currentSha,
        });
        continue;
      }
    } else if (kind === 'deleted') {
      let exists = false;
      try {
        fs.lstatSync(targetAbs);
        exists = true;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          exists = true;
        }
      }
      if (exists) {
        refused.push({
          path: rel,
          kind,
          reason: 'deleted file was recreated after run',
        });
        continue;
      }
    }

    let baselineAbs: string | null = null;
    if (kind === 'modified' || kind === 'deleted') {
      baselineAbs = resolveBaselineFileOnDisk(runDirRes, rel, item.baseline_path);
      if (!baselineAbs || !isInsideRoot(runDirRes, baselineAbs)) {
        refused.push({
          path: rel,
          kind,
          reason: 'pre-run baseline file is missing from run directory',
        });
        continue;
      }
      const baselineRel = normalizeRelPath(path.relative(runDirRes, baselineAbs));
      if (!baselineRel || hasSymlinkAlongPath(runDirRes, baselineRel)) {
        refused.push({
          path: rel,
          kind,
          reason: 'refused to read baseline symlink or path containing a symlink',
        });
        continue;
      }
      try {
        const bst = fs.lstatSync(baselineAbs);
        if (!bst.isFile() || bst.isSymbolicLink()) {
          refused.push({
            path: rel,
            kind,
            reason: 'pre-run baseline entry is not a regular file',
          });
          continue;
        }
      } catch {
        refused.push({
          path: rel,
          kind,
          reason: 'pre-run baseline file is unreadable',
        });
        continue;
      }
    }

    planned.push({ relPath: rel, kind, targetAbs, baselineAbs });
  }

  if (refused.length > 0) {
    return {
      status: 'refused',
      run_id: runId,
      reverted_count: 0,
      reverted: [],
      refused,
    };
  }

  // Phase 2: Apply verified reverts
  const reverted: Array<{ path: string; action: string; from_kind?: string }> = [];
  for (const act of planned) {
    try {
      if (act.kind === 'added') {
        fs.unlinkSync(act.targetAbs);
        reverted.push({ path: act.relPath, action: 'deleted_added', from_kind: 'added' });
      } else {
        fs.mkdirSync(path.dirname(act.targetAbs), { recursive: true });
        fs.copyFileSync(act.baselineAbs!, act.targetAbs);
        reverted.push({ path: act.relPath, action: 'restored_baseline', from_kind: act.kind });
      }
    } catch (err) {
      return {
        status: 'error',
        run_id: runId,
        reverted_count: reverted.length,
        reverted,
        refused,
        detail: `Failed to revert ${act.relPath}: ${(err as Error).message}`,
      };
    }
  }

  return {
    status: 'ok',
    run_id: runId,
    reverted_count: reverted.length,
    reverted,
    refused: [],
  };
}
