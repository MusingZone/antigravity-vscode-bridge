import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  findAgyCliExecutable,
  findNodeExecutable,
  getDefaultRunsDir,
  getSkillExportTargets,
  resolveBundledRunnerPath,
  resolveBundledSkillPath,
} from './core/paths';
import { buildSetupCheckReport } from './core/setupCheck';
import { exportStandaloneGeminiSkill } from './core/skillExport';
import { RunMonitorController } from './runMonitor';

function probeCliVersion(executablePath: string): Promise<{ version: string | null; error: string | null }> {
  return new Promise(resolve => {
    const ext = path.extname(executablePath).toLowerCase();
    if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
      resolve({
        version: null,
        error: `Batch/CMD shims (${path.basename(executablePath)}) are not supported; point antigravityBridge.cliPath to agy.exe.`,
      });
      return;
    }
    const isJs = ext === '.mjs' || ext === '.cjs' || ext === '.js';
    const nodeRt = isJs ? findNodeExecutable() : null;
    const cmd = nodeRt ? nodeRt.executable : executablePath;
    const args = isJs ? [executablePath, '--version'] : ['--version'];
    const env = nodeRt?.useElectronRunAsNode ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : undefined;

    execFile(cmd, args, { windowsHide: true, timeout: 5000, encoding: 'utf8', env }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || 'version check failed').trim().slice(0, 200);
        resolve({ version: null, error: msg });
        return;
      }
      const firstLine = String(stdout || stderr || '').trim().split(/\r?\n/)[0] || null;
      resolve({ version: firstLine, error: null });
    });
  });
}

function getWorkspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter(f => f.uri.scheme === 'file')
    .map(f => f.uri.fsPath);
}

export async function checkAntigravitySetupCommand(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('antigravityBridge');
  const configuredCliPath = cfg.get<string>('cliPath', '');
  const configuredRunsDir = cfg.get<string>('runsDir', '');
  const configuredRunnerScriptPath = cfg.get<string>('runnerScriptPath', '');
  const configuredDefaultModel = cfg.get<string>('defaultModel', '');

  const cliLookup = findAgyCliExecutable(configuredCliPath);
  const probe = cliLookup.found && cliLookup.executablePath
    ? await probeCliVersion(cliLookup.executablePath)
    : { version: null, error: null };

  const report = buildSetupCheckReport({
    extensionPath: context.extensionPath,
    workspaceFolders: getWorkspaceFolderPaths(),
    configuredCliPath,
    configuredRunsDir,
    configuredRunnerScriptPath,
    configuredDefaultModel,
    cliVersion: probe.version,
    cliVersionError: probe.error,
  });

  output.appendLine('');
  for (const line of report.summaryLines) {
    output.appendLine(line);
  }
  output.show(true);

  if (report.okForExecution) {
    const anyExported = report.exportedSkills.some(s => s.exists);
    const versionSuffix = report.cli.version ? ` (${report.cli.version})` : '';
    const msg = vscode.l10n.t(
      'Antigravity CLI is ready{0}. Built-in SHA-256 Undo is active. Full report written to Antigravity Progress output.',
      versionSuffix,
    );
    if (!anyExported) {
      const exportLabel = vscode.l10n.t('Export /gemini Skill');
      const choice = await vscode.window.showInformationMessage(msg, exportLabel);
      if (choice === exportLabel) {
        await exportGeminiSkillCommand(context, output);
      }
    } else {
      void vscode.window.showInformationMessage(msg);
    }
    return;
  }

  const openSettingsLabel = vscode.l10n.t('Open Settings');
  const showOutputLabel = vscode.l10n.t('Show Output');
  const warnText = report.cli.unsupportedShim && report.cli.executablePath
    ? vscode.l10n.t(
        'Configured Antigravity CLI path points to a .cmd/.bat shim ({0}). Point antigravityBridge.cliPath to agy.exe directly.',
        path.basename(report.cli.executablePath),
      )
    : !report.bundledRunner.exists
      ? vscode.l10n.t('Bundled Antigravity Bridge runner is missing: {0}', report.bundledRunner.path)
      : vscode.l10n.t(
          'Antigravity CLI (agy) was not found. Monitoring and built-in Undo still work; install agy CLI or configure antigravityBridge.cliPath to launch tasks.',
        );
  const choice = await vscode.window.showWarningMessage(
    warnText,
    openSettingsLabel,
    showOutputLabel,
  );
  if (choice === openSettingsLabel) {
    await vscode.commands.executeCommand('workbench.action.openSettings', 'antigravityBridge.cliPath');
  } else if (choice === showOutputLabel) {
    output.show(true);
  }
}

export async function exportGeminiSkillCommand(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): Promise<void> {
  const workspaceFolders = getWorkspaceFolderPaths();
  const targets = getSkillExportTargets(workspaceFolders);

  const items = targets.map(target => ({
    label:
      target.scope === 'personal'
        ? vscode.l10n.t('Personal Skill (~/.copilot/skills/gemini)')
        : vscode.l10n.t('Workspace Skill ({0})', target.label),
    description: target.skillDir,
    detail:
      target.scope === 'personal'
        ? vscode.l10n.t('Enables /gemini in VS Code Agents window and terminal GitHub Copilot CLI across all repositories.')
        : vscode.l10n.t('Enables /gemini inside this workspace (.github/skills/gemini) for VS Code Chat, Agents window, and Copilot CLI.'),
    target,
  }));

  const picked = await vscode.window.showQuickPick(items, {
    title: vscode.l10n.t('Export /gemini Agent Skill'),
    placeHolder: vscode.l10n.t('Choose where to export SKILL.md and the portable Node.js runner'),
    ignoreFocusOut: true,
  });
  if (!picked) {
    return;
  }

  const bundledSkillPath = resolveBundledSkillPath(context.extensionPath);
  const bundledRunnerPath = resolveBundledRunnerPath(context.extensionPath);

  let res = exportStandaloneGeminiSkill({
    bundledSkillPath,
    bundledRunnerPath,
    targetSkillDir: picked.target.skillDir,
    overwrite: false,
  });

  if (res.status === 'exists') {
    const overwriteLabel = vscode.l10n.t('Overwrite');
    const confirm = await vscode.window.showWarningMessage(
      vscode.l10n.t('A /gemini skill already exists at {0}. Overwrite SKILL.md and scripts/agy-bridge-runner.mjs?', res.skillDir),
      { modal: true },
      overwriteLabel,
    );
    if (confirm !== overwriteLabel) {
      return;
    }
    res = exportStandaloneGeminiSkill({
      bundledSkillPath,
      bundledRunnerPath,
      targetSkillDir: picked.target.skillDir,
      overwrite: true,
    });
  }

  if (res.status !== 'exported') {
    const errMsg = vscode.l10n.t('Failed to export /gemini skill: {0}', res.detail || 'unknown error');
    output.appendLine(`[ExportSkill] ${errMsg}`);
    void vscode.window.showErrorMessage(errMsg);
    return;
  }

  output.appendLine(`[ExportSkill] Exported standalone /gemini skill to ${res.skillDir}`);
  output.appendLine(`[ExportSkill]   - ${res.skillFile}`);
  output.appendLine(`[ExportSkill]   - ${res.runnerFile}`);

  const openSkillLabel = vscode.l10n.t('Open SKILL.md');
  const action = await vscode.window.showInformationMessage(
    vscode.l10n.t('Exported /gemini skill to {0}. Type /gemini in Agents window or Copilot CLI to delegate to local agy.', res.skillDir),
    openSkillLabel,
  );
  if (action === openSkillLabel) {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(res.skillFile));
    await vscode.window.showTextDocument(doc, { preview: false });
  }
}

export interface RunTaskOriginChatOptions {
  originChatUri?: string;
  originSessionUri?: string;
  originChatId?: string;
}

export async function runTaskWithAntigravityCommand(
  context: vscode.ExtensionContext,
  runMonitor: RunMonitorController,
  output: vscode.OutputChannel,
  originChat?: RunTaskOriginChatOptions,
): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('antigravityBridge');
  const configuredCliPath = cfg.get<string>('cliPath', '');
  const configuredRunsDir = cfg.get<string>('runsDir', '');
  const configuredDefaultModel = cfg.get<string>('defaultModel', '').trim();

  const bundledRunnerPath = resolveBundledRunnerPath(context.extensionPath);
  if (!fs.existsSync(bundledRunnerPath)) {
    void vscode.window.showErrorMessage(
      vscode.l10n.t('Bundled Antigravity Bridge runner is missing: {0}', bundledRunnerPath),
    );
    return;
  }

  const cliLookup = findAgyCliExecutable(configuredCliPath);
  if (!cliLookup.found || !cliLookup.executablePath) {
    output.appendLine(`[RunTask] Antigravity CLI (agy) not found: ${cliLookup.error || 'missing'}`);
    const checkSetupLabel = vscode.l10n.t('Check Setup');
    const openSettingsLabel = vscode.l10n.t('Open Settings');
    const choice = await vscode.window.showErrorMessage(
      vscode.l10n.t(
        'Cannot run task: Antigravity CLI (agy) was not found. Install agy CLI or set antigravityBridge.cliPath (no fallback model will be used).',
      ),
      checkSetupLabel,
      openSettingsLabel,
    );
    if (choice === checkSetupLabel) {
      await checkAntigravitySetupCommand(context, output);
    } else if (choice === openSettingsLabel) {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'antigravityBridge.cliPath');
    }
    return;
  }

  const cliExt = path.extname(cliLookup.executablePath).toLowerCase();
  if (process.platform === 'win32' && (cliExt === '.cmd' || cliExt === '.bat')) {
    void vscode.window.showErrorMessage(
      vscode.l10n.t(
        'Configured Antigravity CLI path points to a .cmd/.bat shim ({0}). Point antigravityBridge.cliPath to agy.exe directly.',
        path.basename(cliLookup.executablePath),
      ),
    );
    return;
  }

  const workspaceFolders = getWorkspaceFolderPaths();
  if (workspaceFolders.length === 0) {
    void vscode.window.showWarningMessage(
      vscode.l10n.t('Open a trusted local workspace folder before running a task with Antigravity CLI.'),
    );
    return;
  }

  let targetCwd = workspaceFolders[0];
  if (workspaceFolders.length > 1) {
    const pickedFolder = await vscode.window.showQuickPick(
      workspaceFolders.map(folder => ({
        label: path.basename(folder) || folder,
        description: folder,
        folder,
      })),
      {
        title: vscode.l10n.t('Select Target Workspace'),
        placeHolder: vscode.l10n.t('Choose which workspace folder Antigravity CLI should operate in'),
        ignoreFocusOut: true,
      },
    );
    if (!pickedFolder) {
      return;
    }
    targetCwd = pickedFolder.folder;
  }

  const brief = await vscode.window.showInputBox({
    title: vscode.l10n.t('Run Task with Antigravity CLI'),
    prompt: vscode.l10n.t('Describe the task for local Antigravity CLI (agy) in {0}', path.basename(targetCwd) || targetCwd),
    placeHolder: vscode.l10n.t('e.g., Review src/auth.ts for edge cases and add unit tests'),
    ignoreFocusOut: true,
    validateInput: value => (value.trim() ? undefined : vscode.l10n.t('Enter a task description.')),
  });
  if (!brief || !brief.trim()) {
    return;
  }

  const modePick = await vscode.window.showQuickPick(
    [
      {
        label: vscode.l10n.t('Plan only (read-only)'),
        description: '--mode plan',
        detail: vscode.l10n.t('Analyze and propose a plan without editing files.'),
        mode: 'plan' as const,
      },
      {
        label: vscode.l10n.t('Accept edits (workspace files)'),
        description: '--mode accept-edits',
        detail: vscode.l10n.t('Allow workspace file edits while keeping shell permission checks active.'),
        mode: 'accept-edits' as const,
      },
      {
        label: vscode.l10n.t('Standard (agy CLI default)'),
        description: vscode.l10n.t('default policy'),
        detail: vscode.l10n.t('Follows your local agy CLI permission configuration without overrides.'),
        mode: '' as const,
      },
    ],
    {
      title: vscode.l10n.t('Choose Antigravity CLI Permission Mode'),
      placeHolder: vscode.l10n.t('Select permission scope for this task'),
      ignoreFocusOut: true,
    },
  );
  if (!modePick) {
    return;
  }

  const runsDir = getDefaultRunsDir(configuredRunsDir);
  const nodeRt = findNodeExecutable();
  const runnerArgs = [
    bundledRunnerPath,
    'run',
    '--cwd',
    targetCwd,
    '--origin-workspace',
    targetCwd,
    '--runs-dir',
    runsDir,
    '--cli-path',
    cliLookup.executablePath,
    '--brief',
    brief.trim(),
    '--quiet-progress',
  ];
  if (modePick.mode) {
    runnerArgs.push('--mode', modePick.mode);
  }
  if (configuredDefaultModel) {
    runnerArgs.push('--model', configuredDefaultModel);
  }
  if (originChat?.originChatUri) {
    runnerArgs.push('--origin-chat-uri', originChat.originChatUri);
  }
  if (originChat?.originSessionUri) {
    runnerArgs.push('--origin-session-uri', originChat.originSessionUri);
  }
  if (originChat?.originChatId) {
    runnerArgs.push('--origin-chat-id', originChat.originChatId);
  }

  const spawnEnv = nodeRt.useElectronRunAsNode
    ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    : process.env;

  output.appendLine(
    `[RunTask] Launching bundled runner in ${targetCwd} (mode=${modePick.mode || 'default'}${configuredDefaultModel ? `, model=${configuredDefaultModel}` : ''})`,
  );

  try {
    const child = spawn(nodeRt.executable, runnerArgs, {
      cwd: targetCwd,
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
      env: spawnEnv,
    });

    child.on('error', err => {
      const msg = vscode.l10n.t('Failed to launch Antigravity task runner: {0}', err.message);
      output.appendLine(`[RunTask] ${msg}`);
      void vscode.window.showErrorMessage(msg);
    });

    child.unref();

    vscode.window.setStatusBarMessage(
      vscode.l10n.t('$(play) AGY: Started task in background…'),
      5000,
    );
    setTimeout(() => runMonitor.refreshNow(), 350);
    setTimeout(() => runMonitor.refreshNow(), 1200);
  } catch (err) {
    const msg = vscode.l10n.t('Failed to launch Antigravity task runner: {0}', (err as Error).message);
    output.appendLine(`[RunTask] ${msg}`);
    void vscode.window.showErrorMessage(msg);
  }
}
