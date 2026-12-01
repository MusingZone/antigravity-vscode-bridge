import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentsWindowController } from './agentsWindowController';
import { AntigravityBaselineContentProvider, BASELINE_SCHEME } from './baselineProvider';
import { isAgentsWindowWorkspaceFile } from './core/agentsWindowDetection';
import { checkForNewerInstalledVersion } from './core/extensionVersionCheck';
import { setCoreTranslator } from './core/l10n';
import { findLegacyInstalls } from './core/legacyMigration';
import { ParsedRun } from './core/runParser';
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
  const isAgentsWindow = isAgentsWindowWorkspaceFile(vscode.workspace.workspaceFile);
  output.appendLine(`[AntigravityBridge] Window mode: ${isAgentsWindow ? 'agents' : 'editor'}`);

  const baselineProvider = new AntigravityBaselineContentProvider();
  const scmController = new AntigravityScmController(context, baselineProvider, output);
  const runMonitor = new RunMonitorController(context, legacyAcpRunsDir, scmController, output, {
    isAgentsWindow,
  });
  const agentsController = isAgentsWindow
    ? new AgentsWindowController(context, runMonitor, scmController, output)
    : null;
  if (agentsController) {
    runMonitor.setRunsObserver((runs, newlyStarted) => {
      agentsController.onRunsUpdated(runs, newlyStarted);
    });
    runMonitor.setAgentsFocusHandler(() => {
      agentsController.openTaskView({ preserveFocus: false });
    });
    runMonitor.setAgentsRunActionHandler(async (action, run) => {
      await agentsController.handleToastRunAction(action, run);
    });
  }
  const outdatedWatcher = createOutdatedHostWatcher(context, output);

  const treeView = vscode.window.createTreeView('antigravity.runsView', {
    treeDataProvider: runMonitor,
    showCollapseAll: true,
  });
  runMonitor.attachTreeView(treeView);

  const ensureAgentsScopedRun = (showEmptyNotice = true): ParsedRun | null => {
    if (!agentsController) {
      return null;
    }
    const snap = agentsController.syncNow();
    const selected = snap?.selectedRun?.run ?? agentsController.getSelectedRun() ?? null;
    if (!selected) {
      scmController.syncExplicitRun(null);
      if (showEmptyNotice) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('No Antigravity run is associated with the active chat.'),
        );
      }
      return null;
    }
    scmController.syncExplicitRun(selected);
    return selected;
  };

  const isForeignAgentsResourceArg = (
    arg: Partial<AgyResourceState> | vscode.Uri | undefined,
    selected: ParsedRun,
  ): boolean => {
    if (!arg || arg instanceof vscode.Uri) {
      return false;
    }
    if (typeof arg.runId === 'string' && arg.runId && arg.runId !== selected.runId) {
      return true;
    }
    if (
      typeof arg.runDir === 'string' &&
      arg.runDir &&
      path.resolve(arg.runDir).toLowerCase() !== path.resolve(selected.runDir).toLowerCase()
    ) {
      return true;
    }
    return false;
  };

  const resolveAgentsScopedArg = (arg?: RunCommandArg): RunCommandArg | undefined => {
    if (arg !== undefined && arg !== null) {
      return arg;
    }
    if (agentsController) {
      const selected = agentsController.getSelectedRun();
      return selected ? selected.runDir : undefined;
    }
    return undefined;
  };

  context.subscriptions.push(
    outdatedWatcher,
    baselineProvider,
    scmController,
    runMonitor,
    ...(agentsController ? [agentsController] : []),
    treeView,
    vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, baselineProvider),
    vscode.commands.registerCommand('antigravity.refreshRuns', () => {
      runMonitor.refreshNow();
      agentsController?.syncNow();
    }),
    vscode.commands.registerCommand('antigravity.focusMonitor', async () => {
      await runMonitor.focusMonitor();
    }),
    vscode.commands.registerCommand('antigravity.showLiveProgress', async (arg?: RunCommandArg) => {
      if (agentsController && (arg === undefined || arg === null)) {
        agentsController.openTaskView({ preserveFocus: false });
        return;
      }
      await runMonitor.showLiveProgress(arg);
    }),
    vscode.commands.registerCommand('antigravity.openAgentsTaskView', async () => {
      if (agentsController) {
        agentsController.openTaskView({ preserveFocus: false });
        return;
      }
      await runMonitor.showLiveProgress();
    }),
    vscode.commands.registerCommand('antigravity.openAgentsNewChatTaskView', async () => {
      if (agentsController) {
        agentsController.openTaskView({ newChat: true, preserveFocus: false });
        return;
      }
      await runMonitor.showLiveProgress();
    }),
    vscode.commands.registerCommand('antigravity.openAgentsTerminal', () => {
      if (agentsController) {
        agentsController.openTaskTerminal();
        return;
      }
      output.show(true);
    }),
    vscode.commands.registerCommand('antigravity.selectAgentsChat', async () => {
      if (agentsController) {
        await agentsController.pickTrackedChat();
        return;
      }
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Chat tracking is available in the VS Code Agents Window. In Editor mode, use the Antigravity Activity Bar view.'),
      );
    }),
    vscode.commands.registerCommand('antigravity.openAllChanges', async () => {
      if (agentsController) {
        const selected = ensureAgentsScopedRun();
        if (!selected) {
          return;
        }
        await runMonitor.openRunChanges(selected.runDir);
        return;
      }
      await scmController.openAllChanges();
    }),
    vscode.commands.registerCommand(
      'antigravity.openFileDiff',
      async (arg?: Partial<AgyResourceState> | vscode.Uri) => {
        if (agentsController) {
          const selected = ensureAgentsScopedRun();
          if (!selected || isForeignAgentsResourceArg(arg, selected)) {
            return;
          }
        }
        await scmController.openFileDiff(arg);
      },
    ),
    vscode.commands.registerCommand(
      'antigravity.openChangedFile',
      async (arg?: Partial<AgyResourceState> | vscode.Uri) => {
        if (agentsController) {
          const selected = ensureAgentsScopedRun();
          if (!selected || isForeignAgentsResourceArg(arg, selected)) {
            return;
          }
        }
        await scmController.openChangedFile(arg);
      },
    ),
    vscode.commands.registerCommand(
      'antigravity.keepFile',
      async (arg?: Partial<AgyResourceState> | vscode.Uri) => {
        if (agentsController) {
          const selected = ensureAgentsScopedRun();
          if (!selected || isForeignAgentsResourceArg(arg, selected)) {
            return;
          }
        }
        await scmController.keepFile(arg);
        agentsController?.syncNow();
      },
    ),
    vscode.commands.registerCommand('antigravity.keepAll', async () => {
      if (agentsController) {
        const selected = ensureAgentsScopedRun();
        if (!selected) {
          return;
        }
        await scmController.keepAll(selected);
        agentsController.syncNow();
        return;
      }
      await scmController.keepAll();
    }),
    vscode.commands.registerCommand('antigravity.restoreDismissedChanges', async () => {
      if (agentsController) {
        const selected = ensureAgentsScopedRun();
        if (!selected) {
          return;
        }
        await scmController.restoreDismissedChanges(selected);
        agentsController.syncNow();
        return;
      }
      await scmController.restoreDismissedChanges();
    }),
    vscode.commands.registerCommand(
      'antigravity.undoFile',
      async (arg?: Partial<AgyResourceState> | vscode.Uri) => {
        if (agentsController) {
          const selected = ensureAgentsScopedRun();
          if (!selected || isForeignAgentsResourceArg(arg, selected)) {
            return;
          }
        }
        await scmController.undoFile(arg);
        agentsController?.syncNow();
      },
    ),
    vscode.commands.registerCommand('antigravity.undoAll', async (targetRunDir?: unknown) => {
      if (agentsController) {
        const selected = ensureAgentsScopedRun();
        if (!selected) {
          return;
        }
        if (
          typeof targetRunDir === 'string' &&
          targetRunDir.trim() &&
          path.resolve(targetRunDir.trim()).toLowerCase() !== path.resolve(selected.runDir).toLowerCase()
        ) {
          return;
        }
        await scmController.undoAll(selected);
        agentsController.syncNow();
        return;
      }
      await scmController.undoAll(typeof targetRunDir === 'string' ? targetRunDir : undefined);
    }),
    vscode.commands.registerCommand('antigravity.selectRunChanges', (arg?: RunCommandArg) => {
      if (agentsController && arg === undefined) {
        const selected = ensureAgentsScopedRun();
        if (!selected) {
          return;
        }
        runMonitor.selectRunForChanges(selected.runDir);
        return;
      }
      runMonitor.selectRunForChanges(arg);
    }),
    vscode.commands.registerCommand('antigravity.openRunChanges', async (arg?: RunCommandArg) => {
      const targetArg = resolveAgentsScopedArg(arg);
      if (agentsController && targetArg === undefined) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('No Antigravity run is associated with the active chat.'),
        );
        return;
      }
      await runMonitor.openRunChanges(targetArg);
    }),
    vscode.commands.registerCommand('antigravity.openRunDir', async (arg?: RunCommandArg) => {
      const targetArg = resolveAgentsScopedArg(arg);
      if (agentsController && targetArg === undefined) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('No Antigravity run is associated with the active chat.'),
        );
        return;
      }
      await runMonitor.openRunDir(targetArg);
    }),
    vscode.commands.registerCommand('antigravity.openBrief', async (arg?: RunCommandArg) => {
      const targetArg = resolveAgentsScopedArg(arg);
      if (agentsController && targetArg === undefined) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('No Antigravity run is associated with the active chat.'),
        );
        return;
      }
      await runMonitor.openBrief(targetArg);
    }),
    vscode.commands.registerCommand('antigravity.openResponse', async (arg?: RunCommandArg) => {
      const targetArg = resolveAgentsScopedArg(arg);
      if (agentsController && targetArg === undefined) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('No Antigravity run is associated with the active chat.'),
        );
        return;
      }
      await runMonitor.openResponse(targetArg);
    }),
    vscode.commands.registerCommand('antigravity.showOutput', () => {
      output.show(true);
    }),
    vscode.commands.registerCommand('antigravity.cancelRun', async (arg?: RunCommandArg) => {
      const targetArg = resolveAgentsScopedArg(arg);
      if (agentsController && targetArg === undefined) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('No Antigravity run is associated with the active chat.'),
        );
        return;
      }
      await runMonitor.cancelRun(targetArg);
    }),
    vscode.commands.registerCommand('antigravity.runTask', async () => {
      await runTaskWithAntigravityCommand(
        context,
        runMonitor,
        output,
        agentsController?.getActiveChatRunOrigin(),
      );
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
      agentsController?.onWorkspaceFoldersChanged();
    }),
  );

  runMonitor.start();
  agentsController?.start();
}

export function deactivate(): void {
  setCoreTranslator(null);
  // All resources are cleaned up via context.subscriptions
}
