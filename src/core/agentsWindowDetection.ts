import * as os from 'os';
import * as path from 'path';

export interface WorkspaceFileLike {
  scheme?: string;
  path?: string;
  fsPath?: string;
}

export interface AgentsStoragePaths {
  workspaceStateDbPath: string | null;
  agentHostDbPath: string | null;
  copilotSessionStateDir: string;
}

export const AGENTS_WORKSPACE_FILENAME = 'agent-sessions.code-workspace';

/**
 * Stably detects whether the current VS Code window is an Agents Window
 * (`agent-sessions.code-workspace`) without relying on proposed APIs
 * such as `vscode.workspace.isAgentSessionsWorkspace`.
 */
export function isAgentsWindowWorkspaceFile(
  workspaceFile: WorkspaceFileLike | null | undefined,
): boolean {
  if (!workspaceFile) {
    return false;
  }
  const scheme = typeof workspaceFile.scheme === 'string' ? workspaceFile.scheme.toLowerCase() : '';
  if (scheme && scheme !== 'file' && scheme !== 'vscode-userdata') {
    return false;
  }
  const raw =
    (typeof workspaceFile.fsPath === 'string' && workspaceFile.fsPath.trim()) ||
    (typeof workspaceFile.path === 'string' && workspaceFile.path.trim()) ||
    '';
  if (!raw) {
    return false;
  }
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base === AGENTS_WORKSPACE_FILENAME;
}

/**
 * Resolves strictly window-scoped read-only storage paths from the extension's
 * own `storageUri` and `globalStorageUri`, keeping user-data boundaries intact
 * across profiles, Insiders, and isolated `--user-data-dir` instances.
 */
export function resolveAgentsStoragePaths(options: {
  storageFsPath?: string | null;
  globalStorageFsPath?: string | null;
  copilotSessionStateDir?: string | null;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): AgentsStoragePaths {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();

  const workspaceStateDbPath =
    typeof options.storageFsPath === 'string' && options.storageFsPath.trim()
      ? path.join(path.dirname(path.resolve(options.storageFsPath.trim())), 'state.vscdb')
      : null;

  const agentHostDbPath =
    typeof options.globalStorageFsPath === 'string' && options.globalStorageFsPath.trim()
      ? path.join(path.dirname(path.resolve(options.globalStorageFsPath.trim())), 'agent-host.db')
      : null;

  const explicitStateDir =
    (typeof options.copilotSessionStateDir === 'string' && options.copilotSessionStateDir.trim()) ||
    (typeof env.AGY_BRIDGE_COPILOT_STATE_DIR === 'string' && env.AGY_BRIDGE_COPILOT_STATE_DIR.trim()) ||
    '';

  const copilotSessionStateDir = explicitStateDir
    ? path.resolve(explicitStateDir)
    : path.join(homeDir, '.copilot', 'session-state');

  return {
    workspaceStateDbPath,
    agentHostDbPath,
    copilotSessionStateDir,
  };
}
