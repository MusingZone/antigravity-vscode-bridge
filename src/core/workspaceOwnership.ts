import * as os from 'os';
import * as path from 'path';
import { ParsedRun } from './runParser';

export interface NormalizePathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

function expandEnvVariables(raw: string, env: NodeJS.ProcessEnv, isWin: boolean): string {
  return raw.replace(/%([^%]+)%/g, (match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(env, name) && env[name] !== undefined) {
      return env[name]!;
    }
    if (isWin) {
      const lower = name.toLowerCase();
      for (const [k, v] of Object.entries(env)) {
        if (k.toLowerCase() === lower && v !== undefined) {
          return v;
        }
      }
    }
    return match;
  });
}

function isAbsoluteForPlatform(value: string, isWin: boolean): boolean {
  if (isWin) {
    // Drive-rooted (C:\... or C:/...) or UNC (\\server\share...)
    return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value);
  }
  return value.startsWith('/');
}

/**
 * Normalises a filesystem path for lexical ownership comparison:
 * - expands `%ENV%` and leading `~`
 * - normalises separators, `.` / `..`, and strips trailing separators (preserving drive/POSIX roots)
 * - applies case-insensitive folding on Windows
 * - returns `null` for empty, whitespace-only, unexpanded, or non-absolute paths
 */
export function normalizePathForComparison(
  rawPath: string | null | undefined,
  options?: NormalizePathOptions,
): string | null {
  if (typeof rawPath !== 'string') {
    return null;
  }
  let value = rawPath.trim();
  if (!value) {
    return null;
  }

  const platform = options?.platform ?? process.platform;
  const isWin = platform === 'win32';
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();

  value = expandEnvVariables(value, env, isWin);
  if (homeDir && /^~(?=[\\/]|$)/.test(value)) {
    value = value.replace(/^~/, homeDir);
  }

  if (isWin) {
    if (/^\\\\\?\\UNC\\/i.test(value)) {
      value = `\\\\${value.slice(8)}`;
    } else if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(value)) {
      value = value.slice(4);
    } else if (/^\/[A-Za-z]:[\\/]/.test(value)) {
      value = value.slice(1);
    }
  }

  if (!isAbsoluteForPlatform(value, isWin)) {
    return null;
  }

  if (isWin) {
    const normalized = path.win32.normalize(value.replace(/\//g, '\\'));
    const withoutTrailing = /^[A-Za-z]:\\$/.test(normalized)
      ? normalized
      : normalized.replace(/\\+$/, '');
    return withoutTrailing.toLowerCase();
  }

  const normalized = path.posix.normalize(value);
  return normalized === '/' ? '/' : normalized.replace(/\/+$/, '');
}

/**
 * Returns `true` iff `childPath` is equal to `parentDir` or strictly inside `parentDir`
 * on a path-segment boundary (so `C:\a\foobar` is NOT inside `C:\a\foo`).
 */
export function isPathEqualOrInside(
  childPath: string | null | undefined,
  parentDir: string | null | undefined,
  options?: NormalizePathOptions,
): boolean {
  const platform = options?.platform ?? process.platform;
  const sep = platform === 'win32' ? '\\' : '/';

  const normChild = normalizePathForComparison(childPath, options);
  const normParent = normalizePathForComparison(parentDir, options);
  if (!normChild || !normParent) {
    return false;
  }

  if (normChild === normParent) {
    return true;
  }
  if (normParent.endsWith(sep)) {
    return normChild.startsWith(normParent);
  }
  return normChild.startsWith(normParent + sep);
}

/**
 * Returns `true` for `--scratch` runs whose `cwd` lives inside (or equals) the run directory
 * (e.g. `<run_dir>/workspace`). Scratch runs belong to no workspace.
 */
export function isScratchRun(
  run: Pick<ParsedRun, 'cwd' | 'runDir'>,
  options?: NormalizePathOptions,
): boolean {
  if (!run.cwd || !run.runDir) {
    return false;
  }
  return isPathEqualOrInside(run.cwd, run.runDir, options);
}

/**
 * Returns `true` iff `run` is owned by at least one of `workspaceFolders`:
 * - Empty workspace folders own nothing.
 * - When `run.originCwd` is a non-empty absolute path (submitting workspace), ownership is decided
 *   by `run.originCwd` (including `--scratch` runs, which belong to the submitting workspace).
 * - Legacy fallback (when `run.originCwd` is absent or not an absolute path): uses `run.cwd`,
 *   excluding `--scratch` runs (`cwd` under `run.runDir`) and unknown/non-absolute `cwd`.
 * - The owner path must equal or be inside one of `workspaceFolders` on a path-segment boundary
 *   (sibling prefixes like `C:\a\foo` vs `C:\a\foobar`, and workspace folders inside the owner path,
 *   do NOT grant ownership).
 */
export function isRunOwnedByWorkspace(
  run: Pick<ParsedRun, 'cwd' | 'runDir'> & { originCwd?: string | null },
  workspaceFolders: readonly string[],
  options?: NormalizePathOptions,
): boolean {
  if (!workspaceFolders || workspaceFolders.length === 0) {
    return false;
  }
  const normOrigin = normalizePathForComparison(run.originCwd, options);
  if (normOrigin) {
    return workspaceFolders.some(folder => isPathEqualOrInside(run.originCwd, folder, options));
  }
  if (!run.cwd || !run.cwd.trim()) {
    return false;
  }
  if (isScratchRun(run, options)) {
    return false;
  }
  return workspaceFolders.some(folder => isPathEqualOrInside(run.cwd, folder, options));
}

export function filterOwnedRuns<TRun extends Pick<ParsedRun, 'cwd' | 'runDir'> & { originCwd?: string | null }>(
  runs: readonly TRun[],
  workspaceFolders: readonly string[],
  options?: NormalizePathOptions,
): TRun[] {
  if (!workspaceFolders || workspaceFolders.length === 0) {
    return [];
  }
  return runs.filter(r => isRunOwnedByWorkspace(r, workspaceFolders, options));
}

/**
 * Returns `true` when `run` is relevant to the given VS Code window for SCM / QuickDiff display:
 * either owned by the window (`originCwd` or fallback `cwd`) OR directly editing files inside one
 * of `workspaceFolders` (excluding `--scratch` runs). Prevents unrelated/empty windows from
 * displaying foreign SCM badges or spawning recursive FileSystemWatchers on other workspaces.
 */
export function isRunRelevantToWorkspaceForScm(
  run: Pick<ParsedRun, 'cwd' | 'runDir'> & { originCwd?: string | null },
  workspaceFolders: readonly string[],
  options?: NormalizePathOptions,
): boolean {
  if (!workspaceFolders || workspaceFolders.length === 0) {
    return false;
  }
  if (isRunOwnedByWorkspace(run, workspaceFolders, options)) {
    return true;
  }
  if (!run.cwd || !run.cwd.trim() || isScratchRun(run, options)) {
    return false;
  }
  return workspaceFolders.some(folder => isPathEqualOrInside(run.cwd, folder, options));
}
