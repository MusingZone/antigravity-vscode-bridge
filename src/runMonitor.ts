import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  openFileWithFallback,
  resolveBriefFilePath,
  resolveResponseFilePath,
} from './core/fileOpenStrategy';
import {
  formatCompactModelLabel,
  formatRunStatusLabel,
  formatStatusBarRunningText,
} from './core/liveProgressModel';
import {
  selectStatusBarActiveRun,
  selectStatusBarActiveRunForWorkspace,
} from './core/liveProgressRegistry';
import { getDefaultRunsDir } from './core/paths';
import { resolveLiveProgressAutoOpen } from './core/settings';
import { ToastDedupeStore } from './core/notificationDedupe';
import {
  CoalescedToastCandidate,
  DEFAULT_FINALIZE_GRACE_MS,
  DEFAULT_TOAST_COALESCE_MS,
  formatNotificationDiagLine,
  isPostActivationRun,
  isStartupBacklogRun,
  normalizeOnRunFinishedMode,
  planCoalescedFinishToasts,
  planCoalescedStatusBarFlashes,
  planRunFinishNotification,
  RunFinishNotificationPlan,
  shouldDeferRunFinishEvaluation,
} from './core/notificationPolicy';
import {
  filterOwnedRuns,
  isRunOwnedByWorkspace,
  isRunRelevantToWorkspaceForScm,
} from './core/workspaceOwnership';
import {
  formatDuration,
  formatProgressRecord,
  formatWarningSummary,
  isCriticalWarningCode,
  listRunsFromDirectories,
  ParsedRun,
  parseRunDirectory,
  ProgressTailer,
} from './core/runParser';
import {
  computeTreeRefreshPlan,
  extractRunDirFromArg,
  extractRunFromArg,
  RunChangeCounts,
  RunCommandArg,
} from './core/runTreeState';
import {
  killVerifiedProcessTree,
  queryWindowsProcessesByPid,
  verifyRunProcessIdentity,
} from './core/revertRunner';
import { LiveProgressPanelController } from './liveProgressPanel';
import { AntigravityScmController } from './scmView';

export type RunTreeElement = RunItemNode | RunDetailNode;

/**
 * Opens a file while honoring `workbench.editorAssociations` (e.g. opening `.md` in
 * `vscode.markdown.preview.editor`), falling back cleanly to a plain text editor and
 * reporting an explicit error message instead of silently failing.
 */
export async function openFileWithAssociations(
  filePath: string,
  output?: vscode.OutputChannel,
): Promise<boolean> {
  const result = await openFileWithFallback(
    filePath,
    {
      openWithAssociation: async (fp, opts) => {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(fp), { preview: opts.preview });
      },
      openAsTextDocument: async (fp, opts) => {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(fp));
        await vscode.window.showTextDocument(doc, { preview: opts.preview });
      },
      onFallback: (fp, err) => {
        output?.appendLine(
          `[OpenFile] vscode.open failed for ${fp} (${err instanceof Error ? err.message : String(err)}); falling back to text editor.`,
        );
      },
    },
    { preview: false },
  );

  if (!result.ok) {
    const errMsg = result.error || vscode.l10n.t('Failed to open {0}.', filePath);
    output?.appendLine(`[OpenFile] ${errMsg}`);
    void vscode.window.showErrorMessage(errMsg);
    return false;
  }
  return true;
}

function formatChangesCompact(counts: RunChangeCounts | null): string {
  if (!counts || counts.total <= 0) {
    return '';
  }
  const parts: string[] = [];
  if (counts.added > 0) {
    parts.push(`+${counts.added}`);
  }
  if (counts.modified > 0) {
    parts.push(`~${counts.modified}`);
  }
  if (counts.deleted > 0) {
    parts.push(`-${counts.deleted}`);
  }
  return parts.join(' ');
}

export class RunItemNode extends vscode.TreeItem {
  public run: ParsedRun;
  public isSelectedInScm: boolean;
  public canCancel: boolean;
  public effectiveChangeCounts: RunChangeCounts | null;

  constructor(
    run: ParsedRun,
    isSelectedInScm: boolean,
    canCancel: boolean,
    effectiveChangeCounts: RunChangeCounts | null,
  ) {
    super(run.briefTitle || run.runId, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = run.runDir;
    this.run = run;
    this.isSelectedInScm = isSelectedInScm;
    this.canCancel = canCancel;
    this.effectiveChangeCounts = effectiveChangeCounts;
    this.update(run, isSelectedInScm, canCancel, effectiveChangeCounts);
  }

  public update(
    run: ParsedRun,
    isSelectedInScm: boolean,
    canCancel: boolean,
    effectiveChangeCounts: RunChangeCounts | null,
  ): void {
    this.run = run;
    this.isSelectedInScm = isSelectedInScm;
    this.canCancel = canCancel;
    this.effectiveChangeCounts = effectiveChangeCounts;

    this.label = run.briefTitle || run.runId;

    const cwdShort = run.cwd ? path.basename(run.cwd) : '';
    const statusLabel = formatRunStatusLabel(run.status, run.alive);
    const chgCompact = formatChangesCompact(effectiveChangeCounts);

    // Deliberately omit ticking `elapsedSeconds` on running rows so the TreeView does not
    // re-render the row and tear down its inline action bar every second (live clock is shown
    // in the Status Bar and the Live Progress panel). Warning codes belong in tooltips only.
    const durationPart = run.alive ? '' : formatDuration(run.elapsedSeconds);
    this.description = [
      statusLabel,
      formatCompactModelLabel(run.model),
      durationPart,
      chgCompact,
      cwdShort,
    ]
      .filter(Boolean)
      .join(' · ');

    const md = new vscode.MarkdownString(undefined, true);
    md.supportThemeIcons = true;
    const titleLine = run.briefTitle ? `**${run.briefTitle}**\n\n` : '';
    md.appendMarkdown(`${titleLine}${vscode.l10n.t('**Run:** `{0}`', run.runId)}\n\n`);
    md.appendMarkdown(
      `- ${vscode.l10n.t('**Status:** {0}', statusLabel)}${run.alive ? ` *(${vscode.l10n.t('live')})*` : ''}\n`,
    );
    const reqSuffix =
      run.requestedModel && run.requestedModel !== run.model
        ? ` *(${vscode.l10n.t('requested: `{0}`', run.requestedModel)})*`
        : '';
    md.appendMarkdown(`- ${vscode.l10n.t('**Model:** `{0}`', run.model)}${reqSuffix}\n`);
    if (!run.alive) {
      md.appendMarkdown(`- ${vscode.l10n.t('**Elapsed:** `{0}`', formatDuration(run.elapsedSeconds))}\n`);
    }
    if (effectiveChangeCounts && effectiveChangeCounts.total > 0) {
      md.appendMarkdown(
        `- ${vscode.l10n.t(
          '**Changes:** `+{0} added, ~{1} modified, -{2} deleted`',
          effectiveChangeCounts.added,
          effectiveChangeCounts.modified,
          effectiveChangeCounts.deleted,
        )}\n`,
      );
    }
    if (run.cwd) {
      md.appendMarkdown(`- ${vscode.l10n.t('**Workspace:** `{0}`', run.cwd)}\n`);
    }
    if (run.originCwd) {
      md.appendMarkdown(`- ${vscode.l10n.t('**Submitted from:** `{0}`', run.originCwd)}\n`);
    }
    if (run.lastProgressLine) {
      md.appendMarkdown(`- ${vscode.l10n.t('**Latest:** {0}', run.lastProgressLine)}\n`);
    }
    if (run.warnings.length > 0) {
      md.appendMarkdown(`\n${vscode.l10n.t('**Warnings:**')}\n`);
      for (const w of run.warnings) {
        md.appendMarkdown(`- $(warning) \`${formatWarningSummary(w)}\`\n`);
      }
    }
    if (run.alive) {
      md.appendMarkdown(`\n*${vscode.l10n.t('Click to open Live Progress panel · Click arrow to expand details')}*`);
    }
    this.tooltip = md;

    if (run.alive) {
      this.iconPath = new vscode.ThemeIcon(
        'sync~spin',
        run.hasCriticalWarning
          ? new vscode.ThemeColor('errorForeground')
          : new vscode.ThemeColor('charts.blue'),
      );
      // Default click action on a running run opens Live Progress
      this.command = {
        command: 'antigravity.showLiveProgress',
        title: vscode.l10n.t('Show Live Progress'),
        arguments: [run.runDir],
      };
    } else {
      this.command = undefined;
      if (run.hasCriticalWarning || !run.status.startsWith('ok')) {
        this.iconPath = new vscode.ThemeIcon(
          run.status.startsWith('ok') ? 'warning' : 'error',
          new vscode.ThemeColor('errorForeground'),
        );
      } else if (run.warnings.length > 0) {
        this.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
      } else {
        this.iconPath = new vscode.ThemeIcon(
          isSelectedInScm ? 'check-all' : 'pass',
          new vscode.ThemeColor('testing.iconPassed'),
        );
      }
    }

    const hasChanges = (effectiveChangeCounts?.total ?? 0) > 0 || run.hasChangesJson;
    const cancelSeg = run.alive && canCancel ? 'cancellable' : 'readonly';
    const changesSeg = hasChanges ? 'withChanges' : 'noChanges';
    const briefSeg = run.hasBrief ? 'withBrief' : 'noBrief';
    this.contextValue = `agyRun.${cancelSeg}.${changesSeg}.${briefSeg}`;
  }
}

export class RunDetailNode extends vscode.TreeItem {
  public readonly run: ParsedRun;

  constructor(
    id: string,
    run: ParsedRun,
    label: string,
    options: {
      description?: string;
      icon?: vscode.ThemeIcon;
      command?: vscode.Command;
      tooltip?: string | vscode.MarkdownString;
    },
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.id = id;
    this.run = run;
    this.description = options.description;
    this.iconPath = options.icon;
    this.command = options.command;
    this.tooltip = options.tooltip ?? label;
    this.contextValue = 'agyRunDetail';
  }
}

export interface RunMonitorOptions {
  nowFn?: () => number;
  finalizeGraceMs?: number;
  toastCoalesceMs?: number;
  disableWatchers?: boolean;
  activePollIntervalMs?: number;
  idlePollIntervalMs?: number;
  /** True when running inside the VS Code Agents Window (`agent-sessions.code-workspace`). */
  isAgentsWindow?: boolean;
}

function writeCancelMarker(runDir: string): void {
  try {
    if (!fs.existsSync(runDir)) {
      return;
    }
    const target = path.join(runDir, 'cancel.json');
    const tmp = path.join(runDir, `cancel.vscode.${process.pid}.${Date.now()}.tmp`);
    const payload = JSON.stringify(
      {
        cancelled: true,
        requested_at: new Date().toISOString(),
        reason: 'cancelled from VS Code Antigravity Bridge',
        source: 'vscode-extension',
      },
      null,
      2,
    );
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, target);
    } finally {
      if (fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Ignore temp cleanup errors
        }
      }
    }
  } catch {
    // Best-effort cancel marker; continue with verified process termination
  }
}

export class RunMonitorController implements vscode.TreeDataProvider<RunTreeElement>, vscode.Disposable {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<RunTreeElement | undefined | void>();
  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private readonly statusBar: vscode.StatusBarItem;
  private readonly tailer = new ProgressTailer();
  private readonly liveProgressPanel: LiveProgressPanelController;
  private readonly nowFn: () => number;
  private readonly finalizeGraceMs: number;
  private readonly toastCoalesceMs: number;
  private readonly disableWatchers: boolean;
  private readonly activePollIntervalMs: number;
  private readonly idlePollIntervalMs: number;
  private readonly isAgentsWindow: boolean;
  private readonly activatedAtMs: number;
  private readonly toastDedupe: ToastDedupeStore;
  private treeView: vscode.TreeView<RunTreeElement> | undefined;
  private runsObserver: ((runs: readonly ParsedRun[], newlyStarted: readonly ParsedRun[]) => void) | null = null;
  private agentsFocusHandler: (() => void) | null = null;
  private agentsRunActionHandler:
    | ((action: 'liveProgress' | 'reviewChanges', run: ParsedRun) => Promise<void> | void)
    | null = null;

  private runs: ParsedRun[] = [];
  private readonly nodesByRunDir = new Map<string, RunItemNode>();
  private treeOrder: string[] = [];
  private treeFingerprints = new Map<string, string>();
  private suppressScmTreeRefresh = false;

  private readonly observedLiveRunIds = new Set<string>();
  private readonly lastLiveRunById = new Map<string, ParsedRun>();
  private readonly pendingFinalizeSinceMs = new Map<string, number>();
  private readonly deferredDiagLogged = new Set<string>();
  private readonly pendingToastBatch = new Map<string, CoalescedToastCandidate>();
  private readonly cancelledByExtensionRunIds = new Set<string>();
  private readonly verifiedCancelCache = new Map<string, { pidKey: string; canCancel: boolean; targetPid: number | null }>();

  private pollTimer: NodeJS.Timeout | null = null;
  private pollIntervalMs = 0;
  private refreshSoonTimer: NodeJS.Timeout | null = null;
  private toastCoalesceTimer: NodeJS.Timeout | null = null;
  private dirWatchers: fs.FSWatcher[] = [];
  private refreshQueued = false;
  private initialized = false;
  private disposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly legacyAcpRunsDir: string,
    private readonly scmController: AntigravityScmController,
    private readonly output: vscode.OutputChannel,
    options?: RunMonitorOptions,
  ) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.finalizeGraceMs = options?.finalizeGraceMs ?? DEFAULT_FINALIZE_GRACE_MS;
    this.toastCoalesceMs = options?.toastCoalesceMs ?? DEFAULT_TOAST_COALESCE_MS;
    this.disableWatchers = Boolean(options?.disableWatchers);
    this.activePollIntervalMs = Math.max(10, options?.activePollIntervalMs ?? 1000);
    this.idlePollIntervalMs = Math.max(this.activePollIntervalMs, options?.idlePollIntervalMs ?? 5000);
    this.isAgentsWindow = Boolean(options?.isAgentsWindow);
    this.activatedAtMs = this.nowFn();
    this.toastDedupe = new ToastDedupeStore(context?.globalState);

    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.statusBar.name = 'Antigravity Bridge';

    this.liveProgressPanel = new LiveProgressPanelController(
      {
        openFilePath: async fp => {
          await openFileWithAssociations(fp, this.output);
        },
        openBrief: async dir => {
          await this.openBrief(dir);
        },
        openResponse: async dir => {
          await this.openResponse(dir);
        },
        openChanges: async dir => {
          await this.openRunChanges(dir);
        },
        openRunDir: async dir => {
          await this.openRunDir(dir);
        },
        cancelRun: async dir => {
          await this.cancelRun(dir);
        },
        getLiveChangeCounts: runId => this.scmController.getLiveChangeCounts(runId),
        canCancelRun: run => this.canCancelRun(run),
      },
      this.output,
    );

    this.scmController.onDidUpdate(() => {
      if (this.disposed) {
        return;
      }
      this.updateStatusBar();
      this.updateTreeViewChrome();
      if (!this.suppressScmTreeRefresh) {
        this.syncTreeViewDiff();
      }
      this.liveProgressPanel.syncRuns(this.runs);
      this.runsObserver?.(this.runs, []);
    });
  }

  public setRunsObserver(
    observer: ((runs: readonly ParsedRun[], newlyStarted: readonly ParsedRun[]) => void) | null,
  ): void {
    this.runsObserver = observer;
  }

  public setAgentsFocusHandler(handler: (() => void) | null): void {
    this.agentsFocusHandler = handler;
  }

  public setAgentsRunActionHandler(
    handler: ((action: 'liveProgress' | 'reviewChanges', run: ParsedRun) => Promise<void> | void) | null,
  ): void {
    this.agentsRunActionHandler = handler;
  }

  public isRunCancellable(run: ParsedRun): boolean {
    return this.canCancelRun(run);
  }

  public attachTreeView(treeView: vscode.TreeView<RunTreeElement>): void {
    this.treeView = treeView;
    this.updateTreeViewChrome();
  }

  public start(): void {
    if (!this.disableWatchers) {
      this.setupDirectoryWatchers();
    }
    try {
      this.refreshNow();
    } catch (err) {
      this.logPollError('start', err);
    } finally {
      this.scheduleNextTick();
    }
  }

  public onRunsDirChanged(): void {
    if (this.disposed) {
      return;
    }
    if (!this.disableWatchers) {
      this.setupDirectoryWatchers();
    }
    // Re-seed startup backlog suppression for the newly configured runs directory
    this.initialized = false;
    this.lastLiveRunById.clear();
    this.pendingFinalizeSinceMs.clear();
    this.deferredDiagLogged.clear();
    try {
      this.refreshNow();
    } catch (err) {
      this.logPollError('runsDirChanged', err);
    }
  }

  public getRuns(): ParsedRun[] {
    return this.runs;
  }

  public getWatchedDirectories(): string[] {
    const cfg = vscode.workspace.getConfiguration('antigravityBridge');
    const primaryRunsDir = getDefaultRunsDir(cfg.get<string>('runsDir', ''));
    const dirs = [primaryRunsDir];
    if (this.legacyAcpRunsDir && fs.existsSync(this.legacyAcpRunsDir)) {
      dirs.push(this.legacyAcpRunsDir);
    }
    return dirs;
  }

  private setupDirectoryWatchers(): void {
    for (const w of this.dirWatchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    this.dirWatchers = [];

    for (const dir of this.getWatchedDirectories()) {
      if (!fs.existsSync(dir)) {
        continue;
      }
      try {
        const watcher = fs.watch(dir, { persistent: false }, () => {
          this.refreshSoon();
        });
        watcher.on('error', err => {
          this.logPollError('dirWatcher', err);
        });
        this.dirWatchers.push(watcher);
      } catch {
        // Polling fallback still covers directory updates
      }
    }
  }

  public refreshSoon(): void {
    if (this.disposed || this.refreshQueued) {
      return;
    }
    this.refreshQueued = true;
    this.refreshSoonTimer = setTimeout(() => {
      this.refreshSoonTimer = null;
      this.refreshQueued = false;
      if (!this.disposed) {
        try {
          this.refreshNow();
        } catch (err) {
          this.logPollError('refreshSoon', err);
        }
      }
    }, 250);
  }

  private logPollError(context: string, err: unknown): void {
    const detail = err instanceof Error ? err.stack || err.message : String(err);
    try {
      this.output.appendLine(`[PollError] ${context}: ${detail}`);
    } catch {
      // Never allow logging failures to break polling
    }
  }

  private preserveLiveSnapshot(lastLive: ParsedRun, nowMs: number): ParsedRun {
    const elapsedSeconds =
      lastLive.startedEpoch > 0
        ? Math.max(lastLive.elapsedSeconds, Math.round((nowMs / 1000 - lastLive.startedEpoch) * 10) / 10)
        : lastLive.elapsedSeconds;
    return {
      ...lastLive,
      alive: true,
      status: 'running',
      elapsedSeconds,
    };
  }

  public refreshNow(): void {
    if (this.disposed) {
      return;
    }
    try {
      this.refreshNowInternal();
    } catch (err) {
      this.logPollError('refreshNow', err);
    }
  }

  private refreshNowInternal(): void {
    const nowMs = this.nowFn();
    const dirs = this.getWatchedDirectories();
    const latestRuns = listRunsFromDirectories(dirs, { limit: 40, nowMs });
    const effectiveRuns: ParsedRun[] = [];
    const newlyStarted: ParsedRun[] = [];
    const newlyFinished: ParsedRun[] = [];
    const seenRunIds = new Set<string>();
    let startupBacklogCount = 0;

    for (const r of latestRuns) {
      seenRunIds.add(r.runId);
      if (r.alive) {
        this.pendingFinalizeSinceMs.delete(r.runId);
        this.deferredDiagLogged.delete(r.runId);
        const wasObserved = this.observedLiveRunIds.has(r.runId);
        this.observedLiveRunIds.add(r.runId);
        this.lastLiveRunById.set(r.runId, r);
        if (this.initialized && !wasObserved) {
          newlyStarted.push(r);
        }
        this.tailRunToOutput(r);
        void this.ensureProcessVerification(r);
        effectiveRuns.push(r);
      } else if (!this.initialized) {
        // Runs already finished when this window starts must never produce finish notifications.
        this.toastDedupe.markHandledLocally(r.runId);
        startupBacklogCount += 1;
        effectiveRuns.push(r);
      } else {
        const wasObservedLive = this.observedLiveRunIds.has(r.runId);
        const isFastPostActivation =
          !wasObservedLive &&
          !this.toastDedupe.isHandledLocally(r.runId) &&
          isPostActivationRun(r, this.activatedAtMs);

        if (wasObservedLive || isFastPostActivation) {
          // Hold briefly when summary.json is still missing/mid-write or run_meta.json hit a
          // transient Windows read lock, preventing premature false `stopped_without_summary` errors.
          if (shouldDeferRunFinishEvaluation(r)) {
            let sinceMs = this.pendingFinalizeSinceMs.get(r.runId);
            if (sinceMs === undefined) {
              sinceMs = nowMs;
              this.pendingFinalizeSinceMs.set(r.runId, sinceMs);
            }
            if (nowMs - sinceMs < this.finalizeGraceMs) {
              if (!this.deferredDiagLogged.has(r.runId)) {
                this.deferredDiagLogged.add(r.runId);
                const rawMode = vscode.workspace
                  .getConfiguration('antigravityBridge')
                  .get<unknown>('notifications.onRunFinished', 'problems');
                this.output.appendLine(
                  formatNotificationDiagLine({
                    runId: r.runId,
                    status: r.status,
                    severity: 'silent',
                    mode: normalizeOnRunFinishedMode(rawMode),
                    planKind: 'none',
                    decision: 'deferred',
                    reason: r.summaryUnreadable
                      ? 'settling-unreadable-summary'
                      : r.metaUnreadable
                        ? 'settling-unreadable-meta'
                        : 'settling-wait-for-summary',
                  }),
                );
              }
              // Keep the last known live snapshot for all views while a previously-live run settles
              // within the finalize grace window so TreeView, Status Bar, SCM, and Live Progress
              // never briefly flash a failure or prematurely mark the panel finished.
              const lastLive = wasObservedLive ? this.lastLiveRunById.get(r.runId) : undefined;
              effectiveRuns.push(lastLive ? this.preserveLiveSnapshot(lastLive, nowMs) : r);
              continue;
            }
          }

          const lastLive = this.lastLiveRunById.get(r.runId);
          this.pendingFinalizeSinceMs.delete(r.runId);
          this.deferredDiagLogged.delete(r.runId);
          this.observedLiveRunIds.delete(r.runId);
          this.lastLiveRunById.delete(r.runId);

          const finalizedRun =
            lastLive && r.metaUnreadable
              ? {
                  ...r,
                  cwd: r.cwd || lastLive.cwd,
                  originCwd: r.originCwd || lastLive.originCwd,
                  briefTitle: r.briefTitle || lastLive.briefTitle,
                  model: r.model !== 'unknown' ? r.model : lastLive.model,
                  requestedModel: r.requestedModel ?? lastLive.requestedModel,
                }
              : r;

          this.tailRunToOutput(finalizedRun);
          effectiveRuns.push(finalizedRun);
          if (!this.toastDedupe.isHandledLocally(finalizedRun.runId)) {
            newlyFinished.push(finalizedRun);
          }
        } else {
          effectiveRuns.push(r);
        }
      }
    }

    // Preserve previously-live runs that momentarily disappeared from `latestRuns` (e.g. run_meta.json
    // was the only file in runDir and transiently unavailable during a Windows os.replace) while
    // within the finalize grace window and while their directory still exists on disk.
    let reinsertedLive = false;
    for (const runId of Array.from(this.observedLiveRunIds)) {
      if (seenRunIds.has(runId)) {
        continue;
      }
      const lastLive = this.lastLiveRunById.get(runId);
      if (!lastLive || !fs.existsSync(lastLive.runDir)) {
        this.observedLiveRunIds.delete(runId);
        this.lastLiveRunById.delete(runId);
        this.pendingFinalizeSinceMs.delete(runId);
        this.deferredDiagLogged.delete(runId);
        continue;
      }
      let sinceMs = this.pendingFinalizeSinceMs.get(runId);
      if (sinceMs === undefined) {
        sinceMs = nowMs;
        this.pendingFinalizeSinceMs.set(runId, sinceMs);
      }
      if (nowMs - sinceMs < this.finalizeGraceMs) {
        effectiveRuns.push(this.preserveLiveSnapshot(lastLive, nowMs));
        reinsertedLive = true;
      } else {
        this.observedLiveRunIds.delete(runId);
        this.lastLiveRunById.delete(runId);
        this.pendingFinalizeSinceMs.delete(runId);
        this.deferredDiagLogged.delete(runId);
      }
    }
    if (reinsertedLive) {
      effectiveRuns.sort((a, b) => {
        if (b.startedEpoch !== a.startedEpoch) {
          return b.startedEpoch - a.startedEpoch;
        }
        return b.runId.localeCompare(a.runId);
      });
    }

    if (!this.initialized) {
      this.initialized = true;
      if (startupBacklogCount > 0) {
        this.output.appendLine(
          `[Notify] startup-backlog suppressed=${startupBacklogCount} activatedAt=${new Date(this.activatedAtMs).toISOString()}`,
        );
      }
    }

    this.runs = effectiveRuns;
    const workspaceFolders = this.getWorkspaceFolderPaths();

    // In Editor mode, SCM follows workspace-relevant runs automatically.
    // In Agents Window, AgentsWindowController exclusively scopes SCM to the active chat's
    // selected run (or clears it) so QuickDiff, Keep, and Undo never leak across chats.
    if (!this.isAgentsWindow) {
      this.suppressScmTreeRefresh = true;
      try {
        this.scmController.syncWithRuns(effectiveRuns, workspaceFolders);
      } finally {
        this.suppressScmTreeRefresh = false;
      }
    }

    this.updateStatusBar();
    this.updateTreeViewChrome();
    this.syncTreeViewDiff();

    // Sync all open per-run live progress panels with fresh run state
    this.liveProgressPanel.syncRuns(this.runs);
    this.runsObserver?.(this.runs, newlyStarted);

    // Optionally auto-open a Live Progress panel for each newly started run owned by this window.
    // In Agents Window, per-chat task following handles auto-open strictly for the active chat.
    if (!this.isAgentsWindow && newlyStarted.length > 0) {
      const autoOpen = resolveLiveProgressAutoOpen(
        section => vscode.workspace.getConfiguration(section),
        true,
      );
      this.liveProgressPanel.autoOpenNewRuns(newlyStarted, autoOpen, workspaceFolders);
    }

    if (newlyFinished.length > 0) {
      this.handleNewlyFinishedRuns(newlyFinished, workspaceFolders);
    }

    // If we were idling on a slow timer and an active or settling run appeared, accelerate polling
    if (
      this.pollTimer &&
      this.pollIntervalMs > this.activePollIntervalMs &&
      (this.runs.some(r => r.alive) || this.pendingFinalizeSinceMs.size > 0)
    ) {
      this.scheduleNextTick();
    }
  }

  private getEffectiveChangeCounts(run: ParsedRun): RunChangeCounts | null {
    if (run.changeCounts) {
      return run.changeCounts;
    }
    return this.scmController.getLiveChangeCounts(run.runId);
  }

  private syncTreeViewDiff(): void {
    const selectedId = this.scmController.getSelectedRun()?.runId;
    const plan = computeTreeRefreshPlan(
      this.treeOrder,
      this.treeFingerprints,
      this.runs,
      run => ({
        isSelectedInScm: run.runId === selectedId,
        canCancel: this.canCancelRun(run),
        effectiveChangeCounts: this.getEffectiveChangeCounts(run),
      }),
    );

    this.treeOrder = plan.nextOrder;
    this.treeFingerprints = plan.nextFingerprints;

    if (plan.kind === 'none') {
      return;
    }

    if (plan.kind === 'root') {
      const activeDirs = new Set(this.runs.map(r => r.runDir));
      for (const dir of this.nodesByRunDir.keys()) {
        if (!activeDirs.has(dir)) {
          this.nodesByRunDir.delete(dir);
        }
      }
      for (const r of this.runs) {
        const existing = this.nodesByRunDir.get(r.runDir);
        const effChg = this.getEffectiveChangeCounts(r);
        if (existing) {
          existing.update(r, r.runId === selectedId, this.canCancelRun(r), effChg);
        } else {
          this.nodesByRunDir.set(r.runDir, new RunItemNode(r, r.runId === selectedId, this.canCancelRun(r), effChg));
        }
      }
      this.onDidChangeTreeDataEmitter.fire();
      return;
    }

    // Element-scoped updates: refresh ONLY changed RunItemNodes without clearing ExtHostTreeView._elements!
    for (const dir of plan.changedRunDirs) {
      const run = this.runs.find(r => r.runDir === dir);
      if (!run) {
        continue;
      }
      const effChg = this.getEffectiveChangeCounts(run);
      const existing = this.nodesByRunDir.get(dir);
      if (existing) {
        existing.update(run, run.runId === selectedId, this.canCancelRun(run), effChg);
        this.onDidChangeTreeDataEmitter.fire(existing);
      } else {
        this.nodesByRunDir.set(dir, new RunItemNode(run, run.runId === selectedId, this.canCancelRun(run), effChg));
        this.onDidChangeTreeDataEmitter.fire();
        return;
      }
    }
  }

  private scheduleNextTick(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.disposed) {
      return;
    }
    const hasActiveOrSettling =
      this.runs.some(r => r.alive) || this.pendingFinalizeSinceMs.size > 0;
    const intervalMs = hasActiveOrSettling ? this.activePollIntervalMs : this.idlePollIntervalMs;
    this.pollIntervalMs = intervalMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.pollIntervalMs = 0;
      if (this.disposed) {
        return;
      }
      try {
        this.refreshNow();
      } catch (err) {
        this.logPollError('poll', err);
      } finally {
        this.scheduleNextTick();
      }
    }, intervalMs);
  }

  private tailRunToOutput(run: ParsedRun): void {
    try {
      const newRecords = this.tailer.readNewRecords(run.runDir, run.alive);
      for (const rec of newRecords) {
        this.output.appendLine(formatProgressRecord(rec, run.runId));
      }
    } catch (err) {
      this.logPollError(`tail(${run.runId})`, err);
    }
  }

  private async ensureProcessVerification(run: ParsedRun): Promise<void> {
    const pidKey = `${run.pid ?? 0}:${run.childPid ?? 0}`;
    const cached = this.verifiedCancelCache.get(run.runId);
    if (cached && cached.pidKey === pidKey) {
      return;
    }
    const pids = [run.pid ?? 0, run.childPid ?? 0].filter(p => p > 0);
    if (pids.length === 0) {
      this.verifiedCancelCache.set(run.runId, { pidKey, canCancel: false, targetPid: null });
      return;
    }
    try {
      const procs = await queryWindowsProcessesByPid(pids);
      if (this.disposed) {
        return;
      }
      const configuredRunnerScriptPath = vscode.workspace
        .getConfiguration('antigravityBridge')
        .get<string>('runnerScriptPath', '');
      const ver = verifyRunProcessIdentity(run.runDir, procs, { configuredRunnerScriptPath });
      this.verifiedCancelCache.set(run.runId, {
        pidKey,
        canCancel: ver.verifiable,
        targetPid: ver.targetPid,
      });
      this.syncTreeViewDiff();
      const latest = this.runs.find(r => r.runDir === run.runDir) ?? run;
      this.liveProgressPanel.syncRunIfOpen(latest);
      this.runsObserver?.(this.runs, []);
    } catch {
      if (!this.disposed) {
        this.verifiedCancelCache.set(run.runId, { pidKey, canCancel: false, targetPid: null });
      }
    }
  }

  private canCancelRun(run: ParsedRun): boolean {
    if (!run.alive) {
      return false;
    }
    return Boolean(this.verifiedCancelCache.get(run.runId)?.canCancel);
  }

  public async showLiveProgress(arg?: RunCommandArg): Promise<void> {
    try {
      if (this.isAgentsWindow && (arg === undefined || arg === null) && this.agentsFocusHandler) {
        this.agentsFocusHandler();
        return;
      }
      const run = this.resolveRun(arg, { preferActive: arg === undefined || arg === null });
      if (!run) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('No Antigravity run found to display live progress.'),
        );
        return;
      }
      if (this.isAgentsWindow && this.agentsRunActionHandler) {
        await this.agentsRunActionHandler('liveProgress', run);
        return;
      }
      this.liveProgressPanel.show(run, {
        preserveFocus: false,
        viewColumn: vscode.ViewColumn.Beside,
      });
    } catch (err) {
      const msg = vscode.l10n.t('Failed to open Live Progress panel: {0}', (err as Error).message);
      this.output.appendLine(`[LiveProgress] ${msg}`);
      void vscode.window.showErrorMessage(msg);
    }
  }

  public async cancelRun(arg?: RunCommandArg): Promise<void> {
    const run = this.resolveRun(arg, { preferActive: arg === undefined || arg === null });
    if (!run || !run.alive) {
      vscode.window.setStatusBarMessage(vscode.l10n.t('$(info) AGY: run is no longer active.'), 4000);
      return;
    }

    // Re-verify process ownership live right before terminating
    const pids = [run.pid ?? 0, run.childPid ?? 0].filter(p => p > 0);
    const procs = await queryWindowsProcessesByPid(pids);
    const configuredRunnerScriptPath = vscode.workspace
      .getConfiguration('antigravityBridge')
      .get<string>('runnerScriptPath', '');
    const ver = verifyRunProcessIdentity(run.runDir, procs, { configuredRunnerScriptPath });
    if (!ver.verifiable || !ver.targetPid) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t('Cannot safely cancel {0}: {1}', run.runId, ver.reason),
      );
      return;
    }

    try {
      // Write cancel.json before terminating so ALL VS Code windows (including the owning
      // window if cancelled from another window) classify this run as `cancelled`, not an error.
      writeCancelMarker(run.runDir);
      await killVerifiedProcessTree(ver.targetPid);
      this.cancelledByExtensionRunIds.add(run.runId);
      this.output.appendLine(`[Cancel] Stopped verified process tree PID ${ver.targetPid} for ${run.runId}.`);
      vscode.window.setStatusBarMessage(
        vscode.l10n.t('$(circle-slash) AGY cancelled: {0}', run.runId),
        5000,
      );
      this.refreshSoon();
    } catch (err) {
      void vscode.window.showErrorMessage(
        vscode.l10n.t('Failed to cancel run {0}: {1}', run.runId, (err as Error).message),
      );
    }
  }

  private handleNewlyFinishedRuns(runs: readonly ParsedRun[], workspaceFolders: readonly string[]): void {
    const rawMode = vscode.workspace
      .getConfiguration('antigravityBridge')
      .get<unknown>('notifications.onRunFinished', 'problems');
    const mode = normalizeOnRunFinishedMode(rawMode);

    const statusBarFlashes: Array<Extract<RunFinishNotificationPlan, { kind: 'statusBar' }>> = [];

    for (const run of runs) {
      if (this.toastDedupe.isHandledLocally(run.runId)) {
        continue;
      }

      const effCounts = this.getEffectiveChangeCounts(run);
      const plan = planRunFinishNotification(run, {
        mode: rawMode,
        workspaceFolders,
        cancelledByUser: this.cancelledByExtensionRunIds.has(run.runId) || Boolean(run.hasCancelMarker),
        effectiveChangeTotal: effCounts?.total ?? null,
      });
      const warnCodes = run.warnings.map(w => w.code);

      if (isStartupBacklogRun(run, this.activatedAtMs)) {
        this.toastDedupe.markHandledLocally(run.runId);
        this.output.appendLine(
          formatNotificationDiagLine({
            runId: run.runId,
            status: run.status,
            severity: plan.classification.severity,
            mode,
            planKind: 'none',
            decision: 'suppressed',
            reason: 'startup-backlog',
            warningCodes: warnCodes,
          }),
        );
        continue;
      }

      if (plan.kind === 'none') {
        this.toastDedupe.markHandledLocally(run.runId);
        const suppressReason = mode === 'never' ? 'mode-never' : 'not-owning-workspace';
        this.output.appendLine(
          formatNotificationDiagLine({
            runId: run.runId,
            status: run.status,
            severity: plan.classification.severity,
            mode,
            planKind: 'none',
            decision: 'suppressed',
            reason: suppressReason,
            warningCodes: warnCodes,
          }),
        );
        continue;
      }

      if (plan.kind === 'statusBar') {
        this.toastDedupe.markHandledLocally(run.runId);
        statusBarFlashes.push(plan);
        this.output.appendLine(
          formatNotificationDiagLine({
            runId: run.runId,
            status: run.status,
            severity: plan.classification.severity,
            mode,
            planKind: 'statusBar',
            decision: 'shown',
            reason: plan.classification.isCancelled ? 'cancelled-status-bar' : 'routine-status-bar',
            warningCodes: warnCodes,
          }),
        );
        continue;
      }

      // Toast candidate: pre-check persisted dedupe (globalState + cross-window marker) before queuing
      const persisted = this.toastDedupe.hasPersistedToast(run.runDir, run.runId);
      if (persisted.notified) {
        this.toastDedupe.markHandledLocally(run.runId);
        this.output.appendLine(
          formatNotificationDiagLine({
            runId: run.runId,
            status: run.status,
            severity: plan.classification.severity,
            mode,
            planKind: 'none',
            decision: 'suppressed',
            level: plan.level,
            reason: `already-notified-${persisted.source ?? 'persisted'}`,
            warningCodes: warnCodes,
          }),
        );
        continue;
      }

      this.toastDedupe.markHandledLocally(run.runId);
      this.pendingToastBatch.set(run.runId, { run, plan });
      this.output.appendLine(
        formatNotificationDiagLine({
          runId: run.runId,
          status: run.status,
          severity: plan.classification.severity,
          mode,
          planKind: 'toast',
          decision: 'queued',
          level: plan.level,
          reason: plan.classification.reason,
          warningCodes: warnCodes,
        }),
      );
    }

    const combinedFlash = planCoalescedStatusBarFlashes(statusBarFlashes);
    if (combinedFlash) {
      vscode.window.setStatusBarMessage(combinedFlash.text, combinedFlash.timeoutMs);
    }

    if (this.pendingToastBatch.size > 0) {
      this.scheduleToastFlush();
    }
  }

  private scheduleToastFlush(): void {
    if (this.disposed) {
      return;
    }
    if (this.toastCoalesceMs <= 0) {
      void this.flushPendingToasts().catch(err => this.logPollError('flushPendingToasts', err));
      return;
    }
    if (this.toastCoalesceTimer) {
      return;
    }
    this.toastCoalesceTimer = setTimeout(() => {
      this.toastCoalesceTimer = null;
      void this.flushPendingToasts().catch(err => this.logPollError('flushPendingToasts', err));
    }, this.toastCoalesceMs);
  }

  public async flushPendingToasts(): Promise<void> {
    if (this.toastCoalesceTimer) {
      clearTimeout(this.toastCoalesceTimer);
      this.toastCoalesceTimer = null;
    }
    if (this.disposed || this.pendingToastBatch.size === 0) {
      return;
    }

    const rawMode = vscode.workspace
      .getConfiguration('antigravityBridge')
      .get<unknown>('notifications.onRunFinished', 'problems');
    const mode = normalizeOnRunFinishedMode(rawMode);

    const candidates = Array.from(this.pendingToastBatch.values());
    this.pendingToastBatch.clear();

    const claimedCandidates: CoalescedToastCandidate[] = [];
    const nowMs = this.nowFn();
    for (const cand of candidates) {
      const claim = this.toastDedupe.tryClaimToast(
        cand.run.runDir,
        cand.run.runId,
        cand.run.status,
        { level: cand.plan.level, nowMs },
      );
      if (!claim.claimed) {
        this.output.appendLine(
          formatNotificationDiagLine({
            runId: cand.run.runId,
            status: cand.run.status,
            severity: cand.plan.classification.severity,
            mode,
            planKind: 'none',
            decision: 'suppressed',
            level: cand.plan.level,
            reason: claim.reason,
            warningCodes: cand.run.warnings.map(w => w.code),
          }),
        );
        continue;
      }
      claimedCandidates.push(cand);
    }

    const toastPlan = planCoalescedFinishToasts(claimedCandidates);
    if (!toastPlan) {
      return;
    }

    if (toastPlan.coalesced) {
      this.output.appendLine(
        formatNotificationDiagLine({
          runId: toastPlan.runs.map(r => r.runId).join(','),
          status: toastPlan.primaryRun.status,
          severity: toastPlan.level === 'error' ? 'error' : toastPlan.level === 'warning' ? 'warning' : 'silent',
          mode,
          planKind: 'coalesced-toast',
          decision: 'coalesced',
          level: toastPlan.level,
          reason: `batch=${toastPlan.runs.length}`,
        }),
      );
    } else {
      const only = claimedCandidates[0];
      this.output.appendLine(
        formatNotificationDiagLine({
          runId: only.run.runId,
          status: only.run.status,
          severity: only.plan.classification.severity,
          mode,
          planKind: 'toast',
          decision: 'shown',
          level: toastPlan.level,
          reason: only.plan.classification.reason,
          warningCodes: only.run.warnings.map(w => w.code),
        }),
      );
    }

    let picked: string | undefined;
    if (toastPlan.level === 'error') {
      picked = await vscode.window.showErrorMessage(toastPlan.message, ...toastPlan.actions);
    } else if (toastPlan.level === 'warning') {
      picked = await vscode.window.showWarningMessage(toastPlan.message, ...toastPlan.actions);
    } else {
      picked = await vscode.window.showInformationMessage(toastPlan.message, ...toastPlan.actions);
    }

    if (picked === vscode.l10n.t('Focus Runs Monitor')) {
      await this.focusMonitor();
    } else if (picked === vscode.l10n.t('Review Changes')) {
      if (this.isAgentsWindow && this.agentsRunActionHandler) {
        await this.agentsRunActionHandler('reviewChanges', toastPlan.primaryRun);
      } else {
        this.scmController.selectRun(toastPlan.primaryRun, true);
        await this.scmController.openAllChanges();
      }
    } else if (picked === vscode.l10n.t('Open Response')) {
      await this.openResponse(toastPlan.primaryRun);
    } else if (picked === vscode.l10n.t('Live Progress')) {
      if (this.isAgentsWindow && this.agentsRunActionHandler) {
        await this.agentsRunActionHandler('liveProgress', toastPlan.primaryRun);
      } else {
        await this.showLiveProgress(toastPlan.primaryRun);
      }
    }
  }

  private updateTreeViewChrome(): void {
    if (!this.treeView) {
      return;
    }
    const workspaceFolders = this.getWorkspaceFolderPaths();
    const ownedActiveCount = filterOwnedRuns(this.runs, workspaceFolders).filter(r => r.alive).length;
    const selectedRun = this.scmController.getSelectedRun();
    const unaccepted = this.scmController.getUnacceptedCount();
    const showUnacceptedBadge =
      unaccepted > 0 &&
      Boolean(selectedRun && isRunRelevantToWorkspaceForScm(selectedRun, workspaceFolders));

    if (ownedActiveCount > 0) {
      this.treeView.description = vscode.l10n.t('{0} running', ownedActiveCount);
      this.treeView.badge = {
        value: ownedActiveCount,
        tooltip:
          ownedActiveCount === 1
            ? vscode.l10n.t('1 active Antigravity run')
            : vscode.l10n.t('{0} active Antigravity runs', ownedActiveCount),
      };
      return;
    }

    if (showUnacceptedBadge) {
      this.treeView.description =
        unaccepted === 1
          ? vscode.l10n.t('1 unreviewed change')
          : vscode.l10n.t('{0} unreviewed changes', unaccepted);
      this.treeView.badge = {
        value: unaccepted,
        tooltip:
          unaccepted === 1
            ? vscode.l10n.t('1 unreviewed file change')
            : vscode.l10n.t('{0} unreviewed file changes', unaccepted),
      };
      return;
    }

    this.treeView.description =
      this.runs.length > 0 ? vscode.l10n.t('{0} recent', this.runs.length) : undefined;
    this.treeView.badge = undefined;
  }

  private getWorkspaceFolderPaths(): string[] {
    return (vscode.workspace.workspaceFolders ?? [])
      .filter(f => f.uri.scheme === 'file' && Boolean(f.uri.fsPath))
      .map(f => f.uri.fsPath);
  }

  private updateStatusBar(): void {
    const workspaceFolders = this.getWorkspaceFolderPaths();
    const active = selectStatusBarActiveRunForWorkspace(this.runs, workspaceFolders);
    if (active) {
      this.statusBar.text = formatStatusBarRunningText(active);

      const tip = new vscode.MarkdownString(undefined, true);
      tip.supportThemeIcons = true;
      tip.appendMarkdown(
        `${vscode.l10n.t('**Antigravity Bridge** — Running (`{0}`)', active.runId)}\n\n`,
      );
      if (active.briefTitle) {
        tip.appendMarkdown(`- ${vscode.l10n.t('**Task:** {0}', active.briefTitle)}\n`);
      }
      tip.appendMarkdown(
        `- ${vscode.l10n.t('**Model:** `{0}`', active.model)} · ${vscode.l10n.t('**Elapsed:** `{0}`', formatDuration(active.elapsedSeconds))}\n`,
      );
      if (active.lastActivitySummary) {
        tip.appendMarkdown(`- ${vscode.l10n.t('**Activity:** `{0}`', active.lastActivitySummary)}\n`);
      }
      if (active.cwd) {
        tip.appendMarkdown(`- ${vscode.l10n.t('**Workspace:** `{0}`', active.cwd)}\n`);
      }
      if (active.originCwd) {
        tip.appendMarkdown(`- ${vscode.l10n.t('**Submitted from:** `{0}`', active.originCwd)}\n`);
      }
      if (active.lastProgressLine) {
        tip.appendMarkdown(`- ${vscode.l10n.t('**Latest:** {0}', active.lastProgressLine)}\n`);
      }
      tip.appendMarkdown(`\n*${vscode.l10n.t('Click to open Live Progress panel')}*`);
      this.statusBar.tooltip = tip;
      this.statusBar.command = {
        command: 'antigravity.showLiveProgress',
        title: vscode.l10n.t('Show Live Progress'),
        arguments: [active.runDir],
      };
      this.statusBar.backgroundColor = active.hasCriticalWarning
        ? new vscode.ThemeColor('statusBarItem.errorBackground')
        : undefined;
      this.statusBar.show();
      return;
    }

    const selectedRun = this.scmController.getSelectedRun();
    const unaccepted = this.scmController.getUnacceptedCount();
    if (selectedRun && unaccepted > 0 && isRunOwnedByWorkspace(selectedRun, workspaceFolders)) {
      this.statusBar.text =
        unaccepted === 1
          ? vscode.l10n.t('$(git-compare) AGY: 1 change')
          : vscode.l10n.t('$(git-compare) AGY: {0} changes', unaccepted);
      this.statusBar.tooltip = vscode.l10n.t(
        'Antigravity Bridge: Click to review unreviewed file changes',
      );
      this.statusBar.command = 'antigravity.openAllChanges';
      this.statusBar.backgroundColor = selectedRun.hasCriticalWarning
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
      this.statusBar.show();
      return;
    }

    this.statusBar.hide();
  }

  public async focusMonitor(): Promise<void> {
    this.refreshNow();
    if (this.isAgentsWindow && this.agentsFocusHandler) {
      this.agentsFocusHandler();
      return;
    }
    await vscode.commands.executeCommand('antigravity.runsView.focus');
  }

  public async openRunDir(arg?: RunCommandArg): Promise<void> {
    const runDir = this.resolveRunDir(arg);
    if (!runDir) {
      void vscode.window.showWarningMessage(vscode.l10n.t('No Antigravity run selected to open.'));
      return;
    }
    if (!fs.existsSync(runDir)) {
      void vscode.window.showErrorMessage(
        vscode.l10n.t('Antigravity run folder does not exist: {0}', runDir),
      );
      return;
    }
    try {
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(runDir));
    } catch (err) {
      const msg = vscode.l10n.t(
        'Failed to open run folder {0}: {1}',
        path.basename(runDir),
        (err as Error).message,
      );
      this.output.appendLine(`[OpenRunDir] ${msg}`);
      void vscode.window.showErrorMessage(msg);
    }
  }

  public async openBrief(arg?: RunCommandArg): Promise<void> {
    const runDir = this.resolveRunDir(arg);
    if (!runDir) {
      void vscode.window.showWarningMessage(vscode.l10n.t('No Antigravity run selected.'));
      return;
    }
    const brief = resolveBriefFilePath(runDir);
    if (!brief) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('No brief.md found in {0}.', path.basename(runDir)),
      );
      return;
    }
    await openFileWithAssociations(brief, this.output);
  }

  public async openResponse(arg?: RunCommandArg): Promise<void> {
    const runDir = this.resolveRunDir(arg);
    if (!runDir) {
      void vscode.window.showWarningMessage(vscode.l10n.t('No Antigravity run selected.'));
      return;
    }
    const resp = resolveResponseFilePath(runDir);
    if (!resp) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('No response.md found yet for {0}.', path.basename(runDir)),
      );
      return;
    }
    await openFileWithAssociations(resp, this.output);
  }

  public selectRunForChanges(arg?: RunCommandArg): void {
    const run = this.resolveRun(arg);
    if (!run) {
      void vscode.window.showWarningMessage(vscode.l10n.t('No Antigravity run selected.'));
      return;
    }
    if (this.isAgentsWindow) {
      this.scmController.syncExplicitRun(run);
      void this.openRunChanges(run);
      return;
    }
    this.scmController.selectRun(run, true);
    void vscode.commands.executeCommand('workbench.view.scm');
  }

  public async openRunChanges(arg?: RunCommandArg): Promise<void> {
    const run = this.resolveRun(arg);
    if (!run) {
      void vscode.window.showWarningMessage(vscode.l10n.t('No Antigravity run selected.'));
      return;
    }
    try {
      if (this.isAgentsWindow) {
        this.scmController.syncExplicitRun(run);
      } else {
        this.scmController.selectRun(run, true);
      }
      if (this.scmController.getUnacceptedCount() > 0) {
        await this.scmController.openAllChanges();
      } else {
        if (!this.isAgentsWindow) {
          await vscode.commands.executeCommand('workbench.view.scm');
        }
        void vscode.window.showInformationMessage(
          run.alive
            ? vscode.l10n.t('No file edits detected yet for running task {0}.', run.runId)
            : vscode.l10n.t('No unreviewed file changes for {0}.', run.runId),
        );
      }
    } catch (err) {
      const msg = vscode.l10n.t(
        'Failed to review changes for {0}: {1}',
        run.runId,
        (err as Error).message,
      );
      this.output.appendLine(`[OpenRunChanges] ${msg}`);
      void vscode.window.showErrorMessage(msg);
    }
  }

  private resolveRun(arg?: RunCommandArg, options?: { preferActive?: boolean }): ParsedRun | undefined {
    const workspaceFolders = this.getWorkspaceFolderPaths();
    const fallback = options?.preferActive
      ? selectStatusBarActiveRunForWorkspace(this.runs, workspaceFolders) ??
        selectStatusBarActiveRun(this.runs) ??
        this.scmController.getSelectedRun() ??
        this.runs[0]
      : this.scmController.getSelectedRun() ?? this.runs[0];
    const extracted = extractRunFromArg(arg, this.runs, fallback);
    if (extracted) {
      return extracted;
    }
    if (typeof arg === 'string' && arg.trim() && fs.existsSync(arg.trim())) {
      return parseRunDirectory(arg.trim()) ?? undefined;
    }
    return undefined;
  }

  private resolveRunDir(arg?: RunCommandArg): string | undefined {
    const fallback = this.scmController.getSelectedRun() ?? this.runs[0];
    return extractRunDirFromArg(arg, this.runs, fallback);
  }

  public getTreeItem(element: RunTreeElement): vscode.TreeItem {
    return element;
  }

  public getChildren(element?: RunTreeElement): vscode.ProviderResult<RunTreeElement[]> {
    if (!element) {
      const selectedId = this.scmController.getSelectedRun()?.runId;
      return this.runs.map(r => {
        const effChg = this.getEffectiveChangeCounts(r);
        let node = this.nodesByRunDir.get(r.runDir);
        if (node) {
          node.update(r, r.runId === selectedId, this.canCancelRun(r), effChg);
        } else {
          node = new RunItemNode(r, r.runId === selectedId, this.canCancelRun(r), effChg);
          this.nodesByRunDir.set(r.runDir, node);
        }
        return node;
      });
    }

    if (element instanceof RunItemNode) {
      const r = element.run;
      const children: RunDetailNode[] = [];

      for (let i = 0; i < r.warnings.length; i++) {
        const w = r.warnings[i];
        const critical = isCriticalWarningCode(w.code);
        children.push(
          new RunDetailNode(`${r.runDir}::warn::${i}::${w.code}`, r, formatWarningSummary(w), {
            icon: new vscode.ThemeIcon(
              critical ? 'error' : 'warning',
              new vscode.ThemeColor(critical ? 'errorForeground' : 'list.warningForeground'),
            ),
            tooltip: JSON.stringify(w, null, 2),
          }),
        );
      }

      children.push(
        new RunDetailNode(
          `${r.runDir}::progress`,
          r,
          r.alive ? vscode.l10n.t('Show Live Progress') : vscode.l10n.t('Open Progress Timeline'),
          {
            description:
              r.lastActivitySummary ||
              (r.lastProgressLine ? r.lastProgressLine.slice(0, 48) : vscode.l10n.t('timeline')),
            icon: new vscode.ThemeIcon('pulse'),
            command: {
              command: 'antigravity.showLiveProgress',
              title: vscode.l10n.t('Show Live Progress'),
              arguments: [r.runDir],
            },
            tooltip: r.lastProgressLine || vscode.l10n.t('Open Live Progress panel'),
          },
        ),
      );

      const chg = this.getEffectiveChangeCounts(r);
      if (chg && chg.total > 0) {
        const countLabel =
          chg.total === 1
            ? vscode.l10n.t('1 file')
            : vscode.l10n.t('{0} files', chg.total);
        children.push(
          new RunDetailNode(
            `${r.runDir}::changes`,
            r,
            vscode.l10n.t('Review Changes (+{0}, ~{1}, -{2})', chg.added, chg.modified, chg.deleted),
            {
              description: r.alive ? vscode.l10n.t('{0} · live', countLabel) : countLabel,
              icon: new vscode.ThemeIcon('git-compare'),
              command: {
                command: 'antigravity.openRunChanges',
                title: vscode.l10n.t('Review Run Changes'),
                arguments: [r.runDir],
              },
            },
          ),
        );
      }

      if (r.hasBrief) {
        children.push(
          new RunDetailNode(`${r.runDir}::brief`, r, vscode.l10n.t('Open Task Brief'), {
            description: 'Markdown',
            icon: new vscode.ThemeIcon('book'),
            command: {
              command: 'antigravity.openBrief',
              title: vscode.l10n.t('Open Task Brief'),
              arguments: [r.runDir],
            },
          }),
        );
      }

      if (r.hasResponse) {
        children.push(
          new RunDetailNode(`${r.runDir}::response`, r, vscode.l10n.t('Open Run Response'), {
            description: 'Markdown',
            icon: new vscode.ThemeIcon('markdown'),
            command: {
              command: 'antigravity.openResponse',
              title: vscode.l10n.t('Open Run Response'),
              arguments: [r.runDir],
            },
          }),
        );
      }

      const infoTooltipLines = [
        vscode.l10n.t('Run ID: {0}', r.runId),
        vscode.l10n.t('Model: {0}', r.model),
      ];
      if (r.originCwd) {
        infoTooltipLines.push(vscode.l10n.t('Submitted from: {0}', r.originCwd));
      }
      children.push(
        new RunDetailNode(`${r.runDir}::info`, r, r.runId, {
          description: `${r.model}${
            r.requestedModel && r.requestedModel !== r.model
              ? ` (${vscode.l10n.t('requested: {0}', r.requestedModel)})`
              : ''
          }`,
          icon: new vscode.ThemeIcon('info'),
          tooltip: infoTooltipLines.join('\n'),
        }),
      );

      if (r.cwd) {
        children.push(
          new RunDetailNode(`${r.runDir}::cwd`, r, r.cwd, {
            description: vscode.l10n.t('workspace'),
            icon: new vscode.ThemeIcon('folder'),
          }),
        );
      }

      children.push(
        new RunDetailNode(`${r.runDir}::dir`, r, vscode.l10n.t('Open Run Folder'), {
          icon: new vscode.ThemeIcon('folder-opened'),
          command: {
            command: 'antigravity.openRunDir',
            title: vscode.l10n.t('Open Run Folder'),
            arguments: [r.runDir],
          },
        }),
      );

      return children;
    }

    return [];
  }

  public dispose(): void {
    this.disposed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.refreshSoonTimer) {
      clearTimeout(this.refreshSoonTimer);
      this.refreshSoonTimer = null;
    }
    if (this.toastCoalesceTimer) {
      clearTimeout(this.toastCoalesceTimer);
      this.toastCoalesceTimer = null;
    }
    this.pendingToastBatch.clear();
    this.lastLiveRunById.clear();
    this.pendingFinalizeSinceMs.clear();
    this.deferredDiagLogged.clear();
    for (const w of this.dirWatchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    this.dirWatchers = [];
    this.liveProgressPanel.dispose();
    this.statusBar.dispose();
    this.onDidChangeTreeDataEmitter.dispose();
  }
}
