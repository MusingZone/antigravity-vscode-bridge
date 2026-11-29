import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export function expandEnvPath(raw: string): string {
  if (!raw) {
    return '';
  }
  const expanded = raw
    .replace(/%([^%]+)%/g, (match, name: string) => process.env[name] ?? match)
    .replace(/^~(?=[\\/]|$)/, os.homedir());
  return path.resolve(expanded);
}

export function getAgyStateDir(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'agy-run');
}

export function getDefaultRunsDir(configuredRunsDir?: string): string {
  if (configuredRunsDir && configuredRunsDir.trim()) {
    return expandEnvPath(configuredRunsDir.trim());
  }
  return path.join(getAgyStateDir(), 'runs');
}

export function findRunnerScript(configuredPath?: string): string {
  if (configuredPath && configuredPath.trim()) {
    const candidate = expandEnvPath(configuredPath.trim());
    try {
      if (candidate && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Fall through to error
    }
  }
  throw new Error('Runner script not found. Set antigravityBridge.runnerScriptPath.');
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

  for (const candidate of candidates) {
    try {
      if (candidate && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }
  return 'python';
}
