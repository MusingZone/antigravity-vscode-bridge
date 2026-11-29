import * as path from 'path';
import { ParsedRun } from './runParser';

export interface RunLikeCarrier {
  run?: ParsedRun;
  runDir?: string;
}

export type RunCommandArg = ParsedRun | RunLikeCarrier | string | null | undefined;

function normDir(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Resolves a ParsedRun from any command argument passed by VS Code TreeView inline actions,
 * context menus, child detail items, webview actions, or command palette invocations.
 * Never crashes on null/stale/duck-typed inputs and prefers exact match against the live run list.
 */
export function extractRunFromArg(
  arg: RunCommandArg,
  runs: readonly ParsedRun[],
  fallbackRun?: ParsedRun | null,
): ParsedRun | undefined {
  if (typeof arg === 'string') {
    const trimmed = arg.trim();
    if (trimmed) {
      const byId = runs.find(r => r.runId === trimmed);
      if (byId) {
        return byId;
      }
      const targetKey = normDir(trimmed);
      return runs.find(r => normDir(r.runDir) === targetKey);
    }
  } else if (arg && typeof arg === 'object') {
    if ('run' in arg && arg.run && typeof arg.run === 'object' && typeof arg.run.runDir === 'string') {
      const key = normDir(arg.run.runDir);
      return runs.find(r => normDir(r.runDir) === key) ?? arg.run;
    }
    if ('runDir' in arg && typeof arg.runDir === 'string' && arg.runDir.trim()) {
      const key = normDir(arg.runDir);
      const latest = runs.find(r => normDir(r.runDir) === key);
      if (latest) {
        return latest;
      }
      if ('runId' in arg && typeof (arg as ParsedRun).runId === 'string') {
        return arg as ParsedRun;
      }
    }
  }

  return fallbackRun ?? runs[0];
}

/**
 * Resolves a run directory path from any command argument, preserving explicit string paths
 * even when the run is outside the currently listed 40 recent runs.
 */
export function extractRunDirFromArg(
  arg: RunCommandArg,
  runs: readonly ParsedRun[],
  fallbackRun?: ParsedRun | null,
): string | undefined {
  if (typeof arg === 'string' && arg.trim()) {
    return path.resolve(arg.trim());
  }
  if (arg && typeof arg === 'object') {
    if ('run' in arg && arg.run && typeof arg.run.runDir === 'string' && arg.run.runDir.trim()) {
      return path.resolve(arg.run.runDir);
    }
    if ('runDir' in arg && typeof arg.runDir === 'string' && arg.runDir.trim()) {
      return path.resolve(arg.runDir);
    }
  }
  return extractRunFromArg(arg, runs, fallbackRun)?.runDir;
}

export interface RunChangeCounts {
  added: number;
  modified: number;
  deleted: number;
  total: number;
}

/**
 * Computes a stable fingerprint of the TreeView-visible fields for a run.
 *
 * CRITICAL (Problem 1 root cause fix):
 * For RUNNING runs, `elapsedSeconds` is deliberately excluded from the TreeView node
 * fingerprint and description. Previously, ticking `elapsedSeconds` every 1 second triggered
 * a root-level `onDidChangeTreeData.fire(undefined)` twice per second, which caused VS Code's
 * ExtHostTreeView to clear `_elements`, dispose cached `RunDetailNode` command arguments, and
 * call `actionBar.clear()` on the running item's inline buttons every second — swallowing
 * clicks on "Open Task Brief" for running runs. Live ticking time belongs in the Status Bar
 * and Live Progress Webview instead.
 */
export function buildRunTreeFingerprint(
  run: ParsedRun,
  options: {
    isSelectedInScm: boolean;
    canCancel: boolean;
    effectiveChangeCounts: RunChangeCounts | null;
  },
): string {
  const chg = options.effectiveChangeCounts;
  const chgKey = chg ? `${chg.added}/${chg.modified}/${chg.deleted}/${chg.total}` : 'none';
  const warnKey = run.warnings.map(w => w.code).join(',');
  // Only include elapsedSeconds for finished runs (where it is static)
  const elapsedKey = run.alive ? 'live' : String(Math.floor(run.elapsedSeconds));

  return [
    run.runDir,
    run.runId,
    run.source,
    run.alive ? '1' : '0',
    run.status,
    run.model,
    run.requestedModel ?? '',
    run.briefTitle ?? '',
    run.cwd,
    run.originCwd ?? '',
    run.hasBrief ? '1' : '0',
    run.hasResponse ? '1' : '0',
    run.hasChangesJson ? '1' : '0',
    options.isSelectedInScm ? '1' : '0',
    options.canCancel ? '1' : '0',
    chgKey,
    warnKey,
    elapsedKey,
    run.lastProgressLine,
  ].join('\u001f');
}

export type TreeRefreshPlan =
  | { kind: 'none'; nextOrder: string[]; nextFingerprints: Map<string, string> }
  | { kind: 'items'; changedRunDirs: string[]; nextOrder: string[]; nextFingerprints: Map<string, string> }
  | { kind: 'root'; nextOrder: string[]; nextFingerprints: Map<string, string> };

/**
 * Computes the minimal VS Code TreeDataProvider update needed to reflect `nextRuns`:
 * - `'none'` when neither run membership/order nor any visible tree field changed (prevents 1s poll thrashing)
 * - `'items'` when only specific existing run nodes changed (uses element-scoped `fire(node)` without wiping `_elements`)
 * - `'root'` only when runs were added, removed, or reordered
 */
export function computeTreeRefreshPlan(
  prevOrder: readonly string[],
  prevFingerprints: ReadonlyMap<string, string>,
  nextRuns: readonly ParsedRun[],
  getOptions: (run: ParsedRun) => {
    isSelectedInScm: boolean;
    canCancel: boolean;
    effectiveChangeCounts: RunChangeCounts | null;
  },
): TreeRefreshPlan {
  const nextOrder = nextRuns.map(r => r.runDir);
  const nextFingerprints = new Map<string, string>();
  for (const r of nextRuns) {
    nextFingerprints.set(r.runDir, buildRunTreeFingerprint(r, getOptions(r)));
  }

  const sameOrder =
    prevOrder.length === nextOrder.length &&
    prevOrder.every((dir, idx) => dir === nextOrder[idx]);

  if (!sameOrder) {
    return { kind: 'root', nextOrder, nextFingerprints };
  }

  const changedRunDirs: string[] = [];
  for (const dir of nextOrder) {
    if (prevFingerprints.get(dir) !== nextFingerprints.get(dir)) {
      changedRunDirs.push(dir);
    }
  }

  if (changedRunDirs.length === 0) {
    return { kind: 'none', nextOrder, nextFingerprints };
  }

  return { kind: 'items', changedRunDirs, nextOrder, nextFingerprints };
}
