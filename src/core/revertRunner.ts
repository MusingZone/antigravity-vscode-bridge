import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { t } from './l10n';
import { findPythonExecutable, findRunnerScript } from './paths';
import { RunMeta, safeReadJson } from './runParser';

export interface RevertRefusalItem {
  path: string;
  kind?: string;
  reason: string;
  expected_after_sha256?: string;
  current_sha256?: string;
}

export interface RevertResult {
  status: 'ok' | 'refused' | 'error';
  run_id?: string;
  reverted_count?: number;
  reverted: Array<{ path: string; action: string; from_kind?: string }>;
  refused: RevertRefusalItem[];
  detail?: string;
}

export type ExecFileLike = (
  file: string,
  args: string[],
  options: { windowsHide: boolean; timeout: number; encoding: BufferEncoding },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export function defaultExecFile(
  file: string,
  args: string[],
  options: { windowsHide: boolean; timeout: number; encoding: BufferEncoding },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        windowsHide: options.windowsHide,
        timeout: options.timeout,
        encoding: options.encoding,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err && typeof (err as { code?: unknown }).code === 'string') {
          reject(err);
          return;
        }
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? ((err as { code: number }).code)
            : 0;
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode,
        });
      },
    );
  });
}

export async function invokeAgyRevert(options: {
  runDir: string;
  files?: string[];
  pythonPath?: string;
  runnerScriptPath?: string;
  execFileFn?: ExecFileLike;
}): Promise<RevertResult> {
  const execFn = options.execFileFn ?? defaultExecFile;
  const pythonExe = options.pythonPath ?? findPythonExecutable();
  const scriptPath = findRunnerScript(options.runnerScriptPath);

  const args = [scriptPath, 'revert', path.resolve(options.runDir)];
  for (const f of options.files ?? []) {
    if (f && f.trim()) {
      args.push('--file', f.trim());
    }
  }
  args.push('--yes', '--json');

  const { stdout, stderr, exitCode } = await execFn(pythonExe, args, {
    windowsHide: true,
    timeout: 30000,
    encoding: 'utf8',
  });

  const trimmed = stdout.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && typeof parsed.status === 'string') {
        return {
          status:
            parsed.status === 'ok'
              ? 'ok'
              : parsed.status === 'refused'
                ? 'refused'
                : 'error',
          run_id: parsed.run_id,
          reverted_count: parsed.reverted_count ?? (Array.isArray(parsed.reverted) ? parsed.reverted.length : 0),
          reverted: Array.isArray(parsed.reverted) ? parsed.reverted : [],
          refused: Array.isArray(parsed.refused) ? parsed.refused : [],
          detail: parsed.detail,
        };
      }
    } catch {
      // Fall through to error handling
    }
  }

  return {
    status: 'error',
    reverted: [],
    refused: [],
    detail: (stderr || stdout || `agy_run.py revert exited with code ${exitCode}`).trim().slice(0, 500),
  };
}

export function formatRevertRefusalMessage(result: RevertResult): string {
  if (result.status === 'ok') {
    return t('Reverted {0} file(s) to pre-run baseline.', result.reverted.length);
  }
  if (result.status === 'refused' && result.refused.length > 0) {
    const lines = result.refused.slice(0, 5).map(r => `${r.path}: ${r.reason}`);
    const more = result.refused.length > 5 ? t(' (+{0} more)', result.refused.length - 5) : '';
    return t('Undo refused to overwrite post-run edits — {0}{1}', lines.join('; '), more);
  }
  return result.detail || t('Undo failed.');
}

export interface WinProcessRecord {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  CommandLine: string;
  CreationEpochSec: number | null;
}

export async function queryWindowsProcessesByPid(
  pids: number[],
  execFileFn: ExecFileLike = defaultExecFile,
): Promise<WinProcessRecord[]> {
  const validPids = Array.from(new Set(pids.filter(p => Number.isInteger(p) && p > 0)));
  if (validPids.length === 0 || process.platform !== 'win32') {
    return [];
  }
  const filter = validPids.map(p => `ProcessId=${p}`).join(' OR ');
  const psScript = [
    "$ErrorActionPreference='Stop'",
    `$procs = @(Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object {`,
    '  $ep = $null',
    '  if ($_.CreationDate) { $ep = [DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeSeconds() }',
    '  [pscustomobject]@{ ProcessId=[int]$_.ProcessId; ParentProcessId=[int]$_.ParentProcessId; Name=[string]$_.Name; CommandLine=[string]$_.CommandLine; CreationEpochSec=$ep }',
    '})',
    '$procs | ConvertTo-Json -Compress',
  ].join('; ');

  const { stdout, exitCode } = await execFileFn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { windowsHide: true, timeout: 15000, encoding: 'utf8' },
  );
  if (exitCode !== 0 || !stdout.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

export interface ProcessVerification {
  verifiable: boolean;
  targetPid: number | null;
  reason: string;
}

/**
 * Verifies that `run_meta.json`'s `pid` or `child_pid` still belongs to that exact Antigravity run
 * (matching binary/script identity and start timestamp window) before enabling or executing cancellation.
 */
export function verifyRunProcessIdentity(
  runDir: string,
  processes: WinProcessRecord[],
): ProcessVerification {
  const summaryPath = path.join(runDir, 'summary.json');
  if (fs.existsSync(summaryPath)) {
    return { verifiable: false, targetPid: null, reason: t('Run has already finished.') };
  }
  const meta = safeReadJson<RunMeta>(path.join(runDir, 'run_meta.json'));
  if (!meta || meta.finished_at) {
    return { verifiable: false, targetPid: null, reason: t('Run metadata missing or already marked finished.') };
  }

  const startedEpoch =
    typeof meta.started_epoch === 'number'
      ? meta.started_epoch
      : meta.started_at
        ? Date.parse(meta.started_at) / 1000
        : NaN;

  if (!Number.isFinite(startedEpoch)) {
    return {
      verifiable: false,
      targetPid: null,
      reason: t('Run start timestamp unavailable for safe PID verification.'),
    };
  }

  const byPid = new Map<number, WinProcessRecord>(processes.map(p => [p.ProcessId, p]));

  if (typeof meta.pid === 'number' && meta.pid > 0) {
    const proc = byPid.get(meta.pid);
    if (proc) {
      const nameLow = (proc.Name || '').toLowerCase();
      const cmdLow = (proc.CommandLine || '').toLowerCase();
      const isPythonRunner = nameLow.includes('python') && cmdLow.includes('agy_run.py');
      const timeMatches =
        proc.CreationEpochSec !== null &&
        proc.CreationEpochSec >= startedEpoch - 60 &&
        proc.CreationEpochSec <= startedEpoch + 120;
      if (isPythonRunner && timeMatches) {
        return { verifiable: true, targetPid: proc.ProcessId, reason: 'Verified agy_run.py runner PID.' };
      }
    }
  }

  if (typeof meta.child_pid === 'number' && meta.child_pid > 0) {
    const child = byPid.get(meta.child_pid);
    if (child) {
      const nameLow = (child.Name || '').toLowerCase();
      const isAgy = nameLow === 'agy.exe' || nameLow === 'agy';
      const parentMatches = typeof meta.pid === 'number' && meta.pid > 0 && child.ParentProcessId === meta.pid;
      const timeMatches =
        child.CreationEpochSec !== null &&
        child.CreationEpochSec >= startedEpoch - 60;
      if (isAgy && (parentMatches || timeMatches)) {
        return { verifiable: true, targetPid: child.ProcessId, reason: 'Verified agy.exe child PID.' };
      }
    }
  }

  return {
    verifiable: false,
    targetPid: null,
    reason: t('Cannot verify live Antigravity process ownership for this run.'),
  };
}

export async function killVerifiedProcessTree(
  rootPid: number,
  execFileFn: ExecFileLike = defaultExecFile,
): Promise<void> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    throw new Error('Invalid PID.');
  }
  if (process.platform === 'win32') {
    const script = [
      "$ErrorActionPreference='Stop'",
      '$all = @(Get-CimInstance Win32_Process)',
      `$ids = @(${rootPid})`,
      'for ($i = 0; $i -lt $ids.Count; $i++) {',
      '  foreach ($p in $all) {',
      '    $child = [int]$p.ProcessId',
      '    if ([int]$p.ParentProcessId -eq $ids[$i] -and $ids -notcontains $child) { $ids += $child }',
      '  }',
      '}',
      'for ($i = $ids.Count - 1; $i -ge 0; $i--) {',
      '  if (Get-Process -Id $ids[$i] -ErrorAction SilentlyContinue) {',
      '    Stop-Process -Id $ids[$i] -Force -ErrorAction Stop',
      '  }',
      '}',
    ].join('; ');
    const { exitCode, stderr } = await execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 20000, encoding: 'utf8' },
    );
    if (exitCode !== 0) {
      throw new Error(`Failed to terminate process tree ${rootPid}: ${stderr.trim()}`);
    }
    return;
  }
  process.kill(rootPid, 'SIGTERM');
}
