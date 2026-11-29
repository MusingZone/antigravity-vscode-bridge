import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface PathResolveOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface CliLookupResult {
  found: boolean;
  executablePath: string | null;
  source: 'setting' | 'env' | 'path' | 'standard' | 'none';
  checkedPaths: string[];
  error?: string;
}

export interface SkillExportTarget {
  scope: 'workspace' | 'personal';
  label: string;
  skillDir: string;
  skillFile: string;
  runnerFile: string;
}

export function expandEnvPath(raw: string, options?: PathResolveOptions): string {
  if (!raw) {
    return '';
  }
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const platform = options?.platform ?? process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  const expanded = raw
    .replace(/%([^%]+)%/g, (match, name: string) => {
      if (Object.prototype.hasOwnProperty.call(env, name) && env[name] !== undefined) {
        return env[name] as string;
      }
      if (platform === 'win32') {
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(env)) {
          if (k.toLowerCase() === lower && v !== undefined) {
            return v;
          }
        }
      }
      return match;
    })
    .replace(/^~(?=[\\/]|$)/, homeDir);

  return options?.platform ? pathMod.resolve(expanded) : path.resolve(expanded);
}

/**
 * Resolves the platform-native state directory for Antigravity CLI runs:
 * - Windows: `%LOCALAPPDATA%\agy-run` (fallback `~/AppData/Local/agy-run`)
 * - macOS:   `~/Library/Application Support/agy-run`
 * - Linux:   `${XDG_STATE_HOME:-~/.local/state}/agy-run`
 */
export function getAgyStateDir(options?: PathResolveOptions): string {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();

  if (platform === 'win32') {
    const pathMod = options?.platform ? path.win32 : path;
    const localAppData = env.LOCALAPPDATA || pathMod.join(homeDir, 'AppData', 'Local');
    return pathMod.join(localAppData, 'agy-run');
  }
  if (platform === 'darwin') {
    const pathMod = options?.platform ? path.posix : path;
    return pathMod.join(homeDir, 'Library', 'Application Support', 'agy-run');
  }
  const pathMod = options?.platform ? path.posix : path;
  const xdgState = env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim()
    ? expandEnvPath(env.XDG_STATE_HOME.trim(), options)
    : pathMod.join(homeDir, '.local', 'state');
  return pathMod.join(xdgState, 'agy-run');
}

export function isUnsupportedWindowsShim(executablePath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32' || !executablePath) {
    return false;
  }
  const ext = path.win32.extname(executablePath).toLowerCase();
  return ext === '.cmd' || ext === '.bat';
}

export function getDefaultRunsDir(configuredRunsDir?: string, options?: PathResolveOptions): string {
  if (configuredRunsDir && configuredRunsDir.trim()) {
    return expandEnvPath(configuredRunsDir.trim(), options);
  }
  const env = options?.env ?? process.env;
  if (env.AGY_RUN_RUNS_DIR && env.AGY_RUN_RUNS_DIR.trim()) {
    return expandEnvPath(env.AGY_RUN_RUNS_DIR.trim(), options);
  }
  const platform = options?.platform ?? process.platform;
  const pathMod = options?.platform ? (platform === 'win32' ? path.win32 : path.posix) : path;
  return pathMod.join(getAgyStateDir(options), 'runs');
}

export function resolveBundledRunnerPath(extensionPath: string): string {
  return path.join(path.resolve(extensionPath), 'skills', 'gemini', 'scripts', 'agy-bridge-runner.mjs');
}

export function resolveBundledSkillPath(extensionPath: string): string {
  return path.join(path.resolve(extensionPath), 'skills', 'gemini', 'SKILL.md');
}

export function getSkillExportTargets(
  workspaceFolders: readonly string[],
  options?: PathResolveOptions,
): SkillExportTarget[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const platform = options?.platform ?? process.platform;
  const pathMod = options?.platform ? (platform === 'win32' ? path.win32 : path.posix) : path;
  const targets: SkillExportTarget[] = [];

  for (const ws of workspaceFolders) {
    if (!ws || !ws.trim()) {
      continue;
    }
    const wsRes = pathMod.resolve(ws.trim());
    const skillDir = pathMod.join(wsRes, '.github', 'skills', 'gemini');
    targets.push({
      scope: 'workspace',
      label: pathMod.basename(wsRes) || wsRes,
      skillDir,
      skillFile: pathMod.join(skillDir, 'SKILL.md'),
      runnerFile: pathMod.join(skillDir, 'scripts', 'agy-bridge-runner.mjs'),
    });
  }

  const personalDir = pathMod.join(homeDir, '.copilot', 'skills', 'gemini');
  targets.push({
    scope: 'personal',
    label: '~/.copilot/skills/gemini',
    skillDir: personalDir,
    skillFile: pathMod.join(personalDir, 'SKILL.md'),
    runnerFile: pathMod.join(personalDir, 'scripts', 'agy-bridge-runner.mjs'),
  });

  return targets;
}

function isRegularFile(candidate: string): boolean {
  try {
    return Boolean(candidate) && fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves an explicitly configured external runner script (`antigravityBridge.runnerScriptPath`).
 * Throws if empty or missing. Note: built-in SHA-256 Undo runs directly in Node.js when no external
 * script is configured, so this function is only required for explicit external-script overrides.
 */
export function findRunnerScript(configuredPath?: string, options?: PathResolveOptions): string {
  if (configuredPath && configuredPath.trim()) {
    const resolved = expandEnvPath(configuredPath.trim(), options);
    if (isRegularFile(resolved)) {
      return resolved;
    }
    throw new Error(`Configured runner script not found: ${resolved}`);
  }
  throw new Error('No external runner script configured. Leave antigravityBridge.runnerScriptPath empty to use built-in Undo, or set it to a valid script path.');
}

/**
 * Locates the external Google Antigravity CLI (`agy` / `agy.exe`) executable using:
 * 1. Explicit `antigravityBridge.cliPath` setting (strict — fails clearly if configured path is missing)
 * 2. `AGY_EXE` environment variable
 * 3. `PATH` lookup (`agy.exe`, `agy` on Windows; `agy` on macOS/Linux)
 * 4. Standard per-user install paths (`%LOCALAPPDATA%\agy\bin\agy.exe`, `~/.local/bin/agy`, etc.)
 */
export function findAgyCliExecutable(
  configuredPath?: string,
  options?: PathResolveOptions & { fileExistsFn?: (p: string) => boolean },
): CliLookupResult {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const pathMod = options?.platform ? (platform === 'win32' ? path.win32 : path.posix) : path;
  const fileExists = options?.fileExistsFn ?? isRegularFile;
  const checkedPaths: string[] = [];

  if (configuredPath && configuredPath.trim()) {
    const resolved = expandEnvPath(configuredPath.trim(), options);
    checkedPaths.push(resolved);
    if (fileExists(resolved)) {
      return { found: true, executablePath: resolved, source: 'setting', checkedPaths };
    }
    return {
      found: false,
      executablePath: null,
      source: 'setting',
      checkedPaths,
      error: `Configured Antigravity CLI path does not exist: ${resolved}`,
    };
  }

  if (env.AGY_EXE && env.AGY_EXE.trim()) {
    const resolved = expandEnvPath(env.AGY_EXE.trim(), options);
    checkedPaths.push(resolved);
    if (fileExists(resolved)) {
      return { found: true, executablePath: resolved, source: 'env', checkedPaths };
    }
  }

  const rawPath = env.PATH || env.Path || '';
  const delim = platform === 'win32' ? ';' : ':';
  const pathDirs = rawPath
    .split(delim)
    .map(s => s.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);
  const pathNames = platform === 'win32' ? ['agy.exe', 'agy'] : ['agy'];

  for (const dir of pathDirs) {
    for (const name of pathNames) {
      const cand = pathMod.join(dir, name);
      checkedPaths.push(cand);
      if (fileExists(cand)) {
        return { found: true, executablePath: cand, source: 'path', checkedPaths };
      }
    }
  }

  const standardCandidates: string[] = [];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || pathMod.join(homeDir, 'AppData', 'Local');
    standardCandidates.push(pathMod.join(localAppData, 'agy', 'bin', 'agy.exe'));
    standardCandidates.push(pathMod.join(localAppData, 'Programs', 'agy', 'agy.exe'));
  } else {
    standardCandidates.push(pathMod.join(homeDir, '.local', 'bin', 'agy'));
    standardCandidates.push(pathMod.join(homeDir, 'bin', 'agy'));
    standardCandidates.push('/usr/local/bin/agy');
    if (platform === 'darwin') {
      standardCandidates.push('/opt/homebrew/bin/agy');
    }
  }

  for (const cand of standardCandidates) {
    checkedPaths.push(cand);
    if (fileExists(cand)) {
      return { found: true, executablePath: cand, source: 'standard', checkedPaths };
    }
  }

  return {
    found: false,
    executablePath: null,
    source: 'none',
    checkedPaths,
    error: 'Antigravity CLI (agy) was not found on PATH or in standard install locations.',
  };
}

export function findPythonExecutable(): string {
  const candidates: string[] = [];
  if (process.env.PYTHON) {
    candidates.push(expandEnvPath(process.env.PYTHON));
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, process.platform === 'win32' ? 'python.exe' : 'python3'));
    if (process.platform !== 'win32') {
      candidates.push(path.join(dir, 'python'));
    }
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const pyRoot = path.join(localAppData, 'Programs', 'Python');
    try {
      if (fs.existsSync(pyRoot)) {
        const vers = fs.readdirSync(pyRoot).sort().reverse();
        for (const v of vers) {
          candidates.push(path.join(pyRoot, v, 'python.exe'));
        }
      }
    } catch {
      // Ignore
    }
  }

  for (const candidate of candidates) {
    if (isRegularFile(candidate)) {
      return candidate;
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

export interface NodeRuntimeResolution {
  executable: string;
  useElectronRunAsNode: boolean;
}

/**
 * Finds a standalone `node` binary on PATH or standard install locations so background
 * runners spawned from VS Code's Electron Extension Host do not launch a new VS Code window.
 * Falls back to `process.execPath` with `ELECTRON_RUN_AS_NODE=1` when `node` is not on PATH.
 */
export function findNodeExecutable(
  options?: PathResolveOptions & { fileExistsFn?: (p: string) => boolean },
): NodeRuntimeResolution {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const pathMod = options?.platform ? (platform === 'win32' ? path.win32 : path.posix) : path;
  const fileExists = options?.fileExistsFn ?? isRegularFile;

  const rawPath = env.PATH || env.Path || '';
  const delim = platform === 'win32' ? ';' : ':';
  const pathDirs = rawPath
    .split(delim)
    .map(s => s.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);
  const binName = platform === 'win32' ? 'node.exe' : 'node';

  for (const dir of pathDirs) {
    const cand = pathMod.join(dir, binName);
    if (fileExists(cand)) {
      return { executable: cand, useElectronRunAsNode: false };
    }
  }

  const standardCandidates: string[] = [];
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    standardCandidates.push(pathMod.join(pf, 'nodejs', 'node.exe'));
  } else {
    standardCandidates.push('/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node');
  }

  for (const cand of standardCandidates) {
    if (fileExists(cand)) {
      return { executable: cand, useElectronRunAsNode: false };
    }
  }

  const base = path.basename(process.execPath).toLowerCase();
  const isRealNode = base === 'node' || base === 'node.exe';
  return { executable: process.execPath, useElectronRunAsNode: !isRealNode };
}
