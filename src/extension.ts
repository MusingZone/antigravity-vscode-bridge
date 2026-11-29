import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AntigravityBaselineContentProvider, BASELINE_SCHEME } from './baselineProvider';
import { checkForNewerInstalledVersion } from './core/extensionVersionCheck';
import { setCoreTranslator } from './core/l10n';
import { findLegacyInstalls } from './core/legacyMigration';
import { RunCommandArg } from './core/runTreeState';
import {
  checkAntigravitySetupCommand,
  exportGeminiSkillCommand,
  runTaskWithAntigravityCommand,
} from './extensionCommands';
import { RunMonitorController } from './runMonitor';
import { AgyResourceState, AntigravityScmController } from './scmView';

const VERSION_CHECK_INTERVAL_MS = 60_000;

function createOutdatedHostWatcher(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
): vscode.Disposable {
  const pkg = context.extension?.packageJSON as { version?: unknown } | undefined;
  const runningVersion = typeof pkg?.version === 'string' ? pkg.version : '';
  const extensionPath = context.extensionPath || '';
  const extensionId = context.extension?.id || '';
  if (!runningVersion || !extensionPath || !extensionId) {
    return { dispose: () => undefined };
  }

  const registryPath = path.join(path.dirname(path.resolve(extensionPath)), 'extensions.json');
  let lastCheckedMtimeMs: number | null = null;
  let warnedVersion: string | null = null;
  let statusBarItem: vscode.StatusBarItem | null = null;
  let disposed = false;

  const checkOnce = (): void => {
    if (disposed) {
      return;
    }
    try {
      if (!fs.existsSync(registryPath)) {
        return;
      }
      const statMtime = fs.statSync(registryPath).mtimeMs;
      if (lastCheckedMtimeMs !== null && statMtime === lastCheckedMtimeMs) {
        return;
      }
      lastCheckedMtimeMs = statMtime;

      const res = checkForNewerInstalledVersion(runningVersion, extensionPath, extensionId);
      if (!res.outdated || !res.installedVersion) {
        return;
      }
      if (warnedVersion === res.installedVersion) {
        return;
      }
      warnedVersion = res.installedVersion;
      output.appendLine(
        `[VersionCheck] This window is running outdated ${extensionId}@${res.runningVersion} while ${res.installedVersion} is installed; reload window to apply updates.`,
      );
      if (!statusBarItem) {
        statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
        statusBarItem.name = vscode.l10n.t('Antigravity Bridge Update');
        statusBarItem.command = 'workbench.action.reloadWindow';
      }
      statusBarItem.text = `$(sync) AGY ${res.runningVersion}→${res.installedVersion}`;
      statusBarItem.tooltip = vscode.l10n.t(
        'Antigravity Bridge {0} is installed, but this window is still running {1}. Click to reload the window.',
        res.installedVersion,
        res.runningVersion,
      );
      statusBarItem.show();
    } catch {
      return;
    }
  };

  checkOnce();
  const timer = setInterval(checkOnce, VERSION_CHECK_INTERVAL_MS);

  return {
    dispose: () => {
      disposed = true;
      clearInterval(timer);
      statusBarItem?.dispose();
      statusBarItem = null;
    },
  };
}

/**
 * The Marketplace build replaces the side-loaded `local.antigravity-bridge`. Both register the same
 * commands and views, so while the old copy is still enabled this one stays inactive, uninstalls it
 * and asks for one reload.
 */
async function retireLegacyExtensions(legacyIds: string[], output: vscode.OutputChannel): Promise<void> {
  const failed: string[] = [];
  for (const id of legacyIds) {
    try {
      await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', id);
      output.appendLine(`[Migration] Uninstalled legacy extension ${id}.`);
    } catch (err) {
      failed.push(id);
      const detail = err instanceof Error ? err.message : String(err);
      output.appendLine(`[Migration] Could not uninstall legacy extension ${id}: ${detail}`);
    }
  }
  if (failed.length > 0) {
    void vscode.window.showWarningMessage(
      vscode.l10n.t(
        'Antigravity Bridge is now installed from the Marketplace. Please uninstall the old copy ({0}) and reload the window.',
        failed.join(', '),
      ),
    );
    return;
  }
  const reload = vscode.l10n.t('Reload Window');
  const choice = await vscode.window.showInformationMessage(
    vscode.l10n.t('Antigravity Bridge now updates from the Marketplace. The old side-loaded copy was removed; reload to finish.'),
    reload,
  );
  if (choice === reload) {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
}

export function activate(context: vscode.ExtensionContext): void {
  setCoreTranslator((message, ...args) => vscode.l10n.t(message, ...args));

  const output = vscode.window.createOutputChannel('Antigravity Progress');
  context.subscriptions.push(output);
  const pkg = context.extension?.packageJSON as { version?: unknown } | undefined;
  const runningVersion = typeof pkg?.version === 'string' ? pkg.version : 'unknown';
  output.appendLine(`[AntigravityBridge] Activated v${runningVersion} (${context.extensionPath || 'unknown-path'})`);

  const legacyIds = findLegacyInstalls(context.extension?.id ?? '', id => vscode.extensions.getExtension(id) !== undefined);
  if (legacyIds.length > 0) {
    output.appendLine(`[Migration] Legacy ${legacyIds.join(', ')} is still enabled; staying inactive until it is removed.`);
    void retireLegacyExtensions(legacyIds, output);
    return;
  }

  const legacyAcpRunsDir = path.join(context.globalStorageUri.fsPath, 'acp-runs');

  const baselineProvider = new AntigravityBaselineContentProvider();
  const scmController = new AntigravityScmController(context, baselineProvider, output);
  const runMonitor = new RunMonitorController(context, legacyAcpRunsDir, scmController, output);
  const outdatedWatcher = createOutdatedHostWatcher(context, output);

  const treeView = vscode.window.createTreeView('antigravity.runsView', {
    treeDataProvider: runMonitor,
    showCollapseAll: true,
  });
  runMonitor.attachTreeView(treeView);

  context.subscriptions.push(
    outdatedWatcher,
    baselineProvider,
    scmController,
    runMonitor,
    treeView,
    vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, baselineProvider),
    vscode.commands.registerCommand('antigravity.refreshRuns', () => {
      runMonitor.refreshNow();
    }),
    vscode.commands.registerCommand('antigravity.focusMonitor', async () => {
      await runMonitor.focusMonitor();
    }),
    vscode.commands.registerCommand('antigravity.showLiveProgress', async (arg?: RunCommandArg) => {
      await runMonitor.showLiveProgress(arg);
    }),
    vscode.commands.registerCommand('antigravity.openAllChanges', async () => {
      await scmController.openAllChanges();
    }),
    vscode.commands.registerCommand(
      'antigravity.openFileDiff',
      async (arg?: Partial<AgyResourceState> | vscode.Uri) => {
        await scmController.openFileDiff(arg);
      },
    ),
    vscode.commands.registerCommand(
      'antigravity.openChangedFile',
      async (arg?: Partial<AgyResourceState> | vscode.Uri) => {
        await scmController.openChangedFile(arg);
      },
    ),
    vscode.commands.registerCommand(
      'antigravity.keepFile',
      async (arg?: Partial<AgyResourceState> | vscode.Uri) => {
        await scmController.keepFile(arg);
      },
    ),
    vscode.commands.registerCommand('antigravity.keepAll', async () => {
      await scmController.keepAll();
    }),
    vscode.commands.registerCommand('antigravity.restoreDismissedChanges', async () => {
      await scmController.restoreDismissedChanges();
    }),
    vscode.commands.registerCommand(
      'antigravity.undoFile',
      async (arg?: Partial<AgyResourceState> | vscode.Uri) => {
        await scmController.undoFile(arg);
      },
    ),
    vscode.commands.registerCommand('antigravity.undoAll', async (targetRunDir?: unknown) => {
      await scmController.undoAll(typeof targetRunDir === 'string' ? targetRunDir : undefined);
    }),
    vscode.commands.registerCommand('antigravity.selectRunChanges', (arg?: RunCommandArg) => {
      runMonitor.selectRunForChanges(arg);
    }),
    vscode.commands.registerCommand('antigravity.openRunChanges', async (arg?: RunCommandArg) => {
      await runMonitor.openRunChanges(arg);
    }),
    vscode.commands.registerCommand('antigravity.openRunDir', async (arg?: RunCommandArg) => {
      await runMonitor.openRunDir(arg);
    }),
    vscode.commands.registerCommand('antigravity.openBrief', async (arg?: RunCommandArg) => {
      await runMonitor.openBrief(arg);
    }),
    vscode.commands.registerCommand('antigravity.openResponse', async (arg?: RunCommandArg) => {
      await runMonitor.openResponse(arg);
    }),
    vscode.commands.registerCommand('antigravity.showOutput', () => {
      output.show(true);
    }),
    vscode.commands.registerCommand('antigravity.cancelRun', async (arg?: RunCommandArg) => {
      await runMonitor.cancelRun(arg);
    }),
    vscode.commands.registerCommand('antigravity.runTask', async () => {
      await runTaskWithAntigravityCommand(context, runMonitor, output);
    }),
    vscode.commands.registerCommand('antigravity.checkSetup', async () => {
      await checkAntigravitySetupCommand(context, output);
    }),
    vscode.commands.registerCommand('antigravity.exportSkill', async () => {
      await exportGeminiSkillCommand(context, output);
    }),
    vscode.commands.registerCommand('antigravity.openSettings', async () => {
      await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`);
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(ev => {
      if (ev.affectsConfiguration('antigravityBridge.runsDir')) {
        runMonitor.onRunsDirChanged();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      runMonitor.refreshNow();
    }),
  );

  runMonitor.start();
}

export function deactivate(): void {
  setCoreTranslator(null);
  // All resources are cleaned up via context.subscriptions
}
