import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { formatL10nMessage, TranslateFn } from './core/l10n';
import {
  createLiveProgressAccumulator,
  escapeHtml,
  formatTokenCount,
  ingestProgressRecords,
  LiveProgressAccumulator,
  LiveProgressViewModel,
  resolveProgressFilePath,
  snapshotLiveProgressViewModel,
} from './core/liveProgressModel';
import {
  formatLivePanelTitle,
  LiveProgressPanelRegistry,
  ManagedRunPanel,
} from './core/liveProgressRegistry';
import { formatWarningSummary, ParsedRun, parseRunDirectory, ProgressTailer } from './core/runParser';

export interface LiveProgressWebviewStrings {
  lang: string;
  loading: string;
  defaultTitle: string;
  btnBrief: string;
  btnBriefTitle: string;
  btnResponse: string;
  btnResponseTitle: string;
  btnChanges: string;
  btnChangesCount: string;
  btnChangesTitle: string;
  btnDir: string;
  btnDirTitle: string;
  btnCancel: string;
  btnCancelTitle: string;
  filterAll: string;
  filterTools: string;
  filterThinking: string;
  filterErrors: string;
  autoScrollOn: string;
  autoScrollPaused: string;
  waitingHeartbeat: string;
  showEarlier: string;
  showAll: string;
  btnDoneResponse: string;
  btnDoneChanges: string;
  btnDoneBrief: string;
  jumpBottom: string;
  openFileTitle: string;
  repeatCountTitle: string;
  viewCmdOutputTail: string;
  expandFullText: string;
  runIdPrefix: string;
  fullRunIdTooltip: string;
  submittedFrom: string;
  metricModel: string;
  metricRequested: string;
  metricElapsed: string;
  metricSteps: string;
  metricTools: string;
  metricTokens: string;
  tokensInput: string;
  tokensOutput: string;
  tokensThinking: string;
  metricChanges: string;
  liveStatusLabel: string;
  runningFallback: string;
  hbPrefix: string;
  hbSteps: string;
  hbTools: string;
  hbTokens: string;
  trackingProgress: string;
  runEndedTitle: string;
  doneElapsed: string;
  doneTools: string;
  doneTokens: string;
  doneChanges: string;
  earlierCollapsed: string;
  emptyWaiting: string;
  emptyNoEvents: string;
  emptyNoMatch: string;
}

function getDefaultWebviewTranslator(): TranslateFn {
  if (typeof vscode.l10n?.t === 'function') {
    return (msg, ...args) => vscode.l10n.t(msg, ...args);
  }
  return formatL10nMessage;
}

export function buildLiveProgressWebviewStrings(
  tr: TranslateFn = getDefaultWebviewTranslator(),
): LiveProgressWebviewStrings {
  return {
    lang: tr('en'),
    loading: tr('Loading'),
    defaultTitle: tr('Antigravity Live Progress'),
    btnBrief: tr('Task Brief'),
    btnBriefTitle: tr('Open task brief (brief.md)'),
    btnResponse: tr('Response'),
    btnResponseTitle: tr('Open run response (response.md)'),
    btnChanges: tr('Review Changes'),
    btnChangesCount: tr('Review Changes ({0})'),
    btnChangesTitle: tr('Review file changes in multi-diff editor'),
    btnDir: tr('Run Folder'),
    btnDirTitle: tr('Reveal run folder in file manager'),
    btnCancel: tr('Cancel'),
    btnCancelTitle: tr('Cancel active run'),
    filterAll: tr('All'),
    filterTools: tr('Tools'),
    filterThinking: tr('Thinking'),
    filterErrors: tr('Errors / Warnings'),
    autoScrollOn: tr('Auto-scroll: On'),
    autoScrollPaused: tr('Auto-scroll: Paused'),
    waitingHeartbeat: tr('Waiting for heartbeat…'),
    showEarlier: tr('Show earlier (+500)'),
    showAll: tr('Show all'),
    btnDoneResponse: tr('Open Response'),
    btnDoneChanges: tr('Review All Changes'),
    btnDoneBrief: tr('Open Task Brief'),
    jumpBottom: tr('↓ Jump to latest'),
    openFileTitle: tr('Click to open file: {0}'),
    repeatCountTitle: tr('Repeated {0} times in a row'),
    viewCmdOutputTail: tr('Show command output tail'),
    expandFullText: tr('Show full text'),
    runIdPrefix: tr('Run ID: {0}'),
    fullRunIdTooltip: tr('Run ID: {0}'),
    submittedFrom: tr('Submitted from: {0}'),
    metricModel: tr('Model'),
    metricRequested: tr(' (requested: {0})'),
    metricElapsed: tr('Elapsed'),
    metricSteps: tr('Steps'),
    metricTools: tr('Tools'),
    metricTokens: tr('Tokens'),
    tokensInput: tr('In {0}'),
    tokensOutput: tr('Out {0}'),
    tokensThinking: tr('Think {0}'),
    metricChanges: tr('Changes'),
    liveStatusLabel: tr('Live: '),
    runningFallback: tr('Running…'),
    hbPrefix: tr('Heartbeat {0}'),
    hbSteps: tr('{0} steps'),
    hbTools: tr('{0} tools'),
    hbTokens: tr('{0} tok'),
    trackingProgress: tr('Tracking progress.jsonl'),
    runEndedTitle: tr('Run finished · {0}'),
    doneElapsed: tr('Elapsed {0}'),
    doneTools: tr('{0} tool calls'),
    doneTokens: tr('Tokens {0}'),
    doneChanges: tr('Files +{0} ~{1} -{2}'),
    earlierCollapsed: tr('{0} earlier events collapsed (showing latest {1})'),
    emptyWaiting: tr('Waiting for first progress event…'),
    emptyNoEvents: tr('No progress events recorded for this run.'),
    emptyNoMatch: tr('No events match the current filter.'),
  };
}

export function extractLiveProgressMetaPayload(vm: LiveProgressViewModel) {
  return {
    runId: vm.runId,
    runDir: vm.runDir,
    title: vm.title,
    model: vm.model,
    requestedModel: vm.requestedModel,
    cwd: vm.cwd,
    originCwd: vm.originCwd,
    status: vm.status,
    statusLabel: vm.statusLabel,
    alive: vm.alive,
    startedEpoch: vm.startedEpoch,
    elapsedSeconds: vm.elapsedSeconds,
    elapsedLabel: vm.elapsedLabel,
    hasBrief: vm.hasBrief,
    hasResponse: vm.hasResponse,
    hasChanges: vm.hasChanges,
    canCancel: vm.canCancel,
    changeCounts: vm.changeCounts,
    warnings: vm.warnings.map(w => ({
      code: w.code,
      summary: formatWarningSummary(w),
    })),
    hasCriticalWarning: vm.hasCriticalWarning,
    stats: {
      ...vm.stats,
      tokensTotalLabel: vm.stats.tokensTotal !== null ? formatTokenCount(vm.stats.tokensTotal) : null,
      tokensInputLabel: vm.stats.tokensInput !== null ? formatTokenCount(vm.stats.tokensInput) : null,
      tokensOutputLabel: vm.stats.tokensOutput !== null ? formatTokenCount(vm.stats.tokensOutput) : null,
      tokensThinkingLabel: vm.stats.tokensThinking !== null ? formatTokenCount(vm.stats.tokensThinking) : null,
    },
    heartbeat: vm.heartbeat
      ? {
          ...vm.heartbeat,
          tokensTotalLabel:
            typeof vm.heartbeat.tokens?.total === 'number'
              ? formatTokenCount(vm.heartbeat.tokens.total)
              : null,
        }
      : null,
    currentActivity: vm.currentActivity,
    totalRawRecords: vm.totalRawRecords,
  };
}

export interface LiveProgressPanelCallbacks {
  openFilePath: (filePath: string) => Promise<void>;
  openBrief: (runDir: string) => Promise<void>;
  openResponse: (runDir: string) => Promise<void>;
  openChanges: (runDir: string) => Promise<void>;
  openRunDir: (runDir: string) => Promise<void>;
  cancelRun: (runDir: string) => Promise<void>;
  getLiveChangeCounts: (runId: string) => { added: number; modified: number; deleted: number; total: number } | null;
  canCancelRun: (run: ParsedRun) => boolean;
}

function getActiveViewColumn(): vscode.ViewColumn | undefined {
  return (
    vscode.window.activeTextEditor?.viewColumn ??
    vscode.window.tabGroups?.activeTabGroup?.viewColumn
  );
}

class SingleLiveProgressPanel implements ManagedRunPanel, vscode.Disposable {
  public runId: string;
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private webviewReady = false;
  private currentRun: ParsedRun;
  private readonly tailer = new ProgressTailer();
  private accumulator: LiveProgressAccumulator = createLiveProgressAccumulator();
  private finalizedProgress = false;
  private lastHeaderSig = '';
  private lastPanelTitle = '';
  private lastExternalSyncMs = Date.now();
  private consecutiveMissingDiskReads = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(
    initialRun: ParsedRun,
    options: {
      viewColumn: vscode.ViewColumn;
      preserveFocus: boolean;
      onDidClose: () => void;
    },
    private readonly callbacks: LiveProgressPanelCallbacks,
    private readonly output: vscode.OutputChannel,
    buildHtml: (webview: vscode.Webview, initialTitle: string) => string,
  ) {
    this.runId = initialRun.runId;
    this.currentRun = initialRun;

    const initialRecords = this.tailer.readNewRecords(initialRun.runDir, initialRun.alive);
    if (initialRecords.length > 0) {
      ingestProgressRecords(this.accumulator, initialRecords);
    }
    if (!initialRun.alive) {
      this.finalizedProgress = true;
    }

    const initialTitle = formatLivePanelTitle(initialRun);
    this.lastPanelTitle = initialTitle;

    const panel = vscode.window.createWebviewPanel(
      'antigravity.liveProgress',
      initialTitle,
      { viewColumn: options.viewColumn, preserveFocus: options.preserveFocus },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
      },
    );
    this.panel = panel;
    panel.webview.html = buildHtml(panel.webview, initialTitle);

    this.disposables.push(
      panel.onDidDispose(() => {
        if (this.disposed) {
          return;
        }
        this.disposed = true;
        this.stopLocalTimer();
        this.tailer.reset();
        this.disposeListeners();
        options.onDidClose();
      }),
      panel.webview.onDidReceiveMessage(async (msg: unknown) => {
        await this.handleWebviewMessage(msg);
      }),
    );

    this.ensureLocalTimer(initialRun.alive);
  }

  public getRun(): ParsedRun {
    return this.currentRun;
  }

  public getViewColumn(): vscode.ViewColumn | undefined {
    return this.panel.viewColumn;
  }

  public isPolling(): boolean {
    return this.tickTimer !== null;
  }

  public reveal(preserveFocus: boolean): void {
    if (this.disposed) {
      return;
    }
    this.panel.reveal(this.panel.viewColumn, preserveFocus);
  }

  public syncRun(run: ParsedRun): void {
    // Hard invariant: syncRun never re-points an existing panel at a different runId
    if (this.disposed || run.runId !== this.runId) {
      return;
    }
    this.lastExternalSyncMs = Date.now();
    this.consecutiveMissingDiskReads = 0;
    this.applyRunUpdate(run);
  }

  public rebindRun(run: ParsedRun, options: { preserveFocus: boolean }): void {
    // Hard invariant: never replace a panel whose current run is still running
    if (this.disposed || this.currentRun.alive) {
      return;
    }
    this.stopLocalTimer();
    this.runId = run.runId;
    this.currentRun = run;
    this.tailer.reset();
    this.accumulator = createLiveProgressAccumulator();
    this.finalizedProgress = false;
    this.lastHeaderSig = '';
    this.lastExternalSyncMs = Date.now();
    this.consecutiveMissingDiskReads = 0;

    const initialRecords = this.tailer.readNewRecords(run.runDir, run.alive);
    if (initialRecords.length > 0) {
      ingestProgressRecords(this.accumulator, initialRecords);
    }
    if (!run.alive) {
      this.finalizedProgress = true;
    }

    const nextTitle = formatLivePanelTitle(run);
    this.lastPanelTitle = nextTitle;
    this.panel.title = nextTitle;

    // Never switch the visible editor/webview/settings/notebook tab away from what the user is
    // actively viewing when auto-reusing a background panel tucked inside the active tab column.
    const activeCol = getActiveViewColumn();
    const sameColumnAsActiveTab =
      this.panel.viewColumn !== undefined &&
      activeCol !== undefined &&
      this.panel.viewColumn === activeCol;
    const isPanelVisible = 'visible' in this.panel ? Boolean(this.panel.visible) : true;
    if (!options.preserveFocus || !sameColumnAsActiveTab || isPanelVisible) {
      this.panel.reveal(this.panel.viewColumn, options.preserveFocus);
    }

    if (this.webviewReady) {
      this.postFullSnapshot();
    }
    this.ensureLocalTimer(run.alive);
  }

  private applyRunUpdate(run: ParsedRun): void {
    if (this.disposed || run.runId !== this.runId) {
      return;
    }

    const wasAlive = this.currentRun.alive;
    this.currentRun = run;

    const nextTitle = formatLivePanelTitle(run);
    if (nextTitle !== this.lastPanelTitle) {
      this.lastPanelTitle = nextTitle;
      this.panel.title = nextTitle;
    }

    // Read new progress.jsonl records only while alive or during the single final flush
    let delta = null;
    if (run.alive || !this.finalizedProgress) {
      const newRecords = this.tailer.readNewRecords(run.runDir, run.alive);
      if (newRecords.length > 0) {
        delta = ingestProgressRecords(this.accumulator, newRecords);
      }
      if (!run.alive) {
        this.finalizedProgress = true;
      }
    }

    const liveCounts = this.callbacks.getLiveChangeCounts(run.runId);
    const canCancel = this.callbacks.canCancelRun(run);
    const vm = snapshotLiveProgressViewModel(run, this.accumulator, {
      canCancel,
      liveChangeCounts: liveCounts,
    });

    const headerSig = this.buildHeaderSignature(vm);
    const headerChanged = headerSig !== this.lastHeaderSig || wasAlive !== run.alive;

    if (
      this.webviewReady &&
      (headerChanged || (delta && (delta.addedItems.length > 0 || delta.updatedLastItem || delta.heartbeatChanged)))
    ) {
      this.lastHeaderSig = headerSig;
      void this.panel.webview.postMessage({
        type: 'delta',
        meta: this.extractMetaPayload(vm),
        addedItems: delta?.addedItems ?? [],
        updatedLastItem: delta?.updatedLastItem ?? null,
      });
    }

    this.ensureLocalTimer(run.alive);
  }

  private postFullSnapshot(): void {
    if (this.disposed) {
      return;
    }
    const vm = snapshotLiveProgressViewModel(this.currentRun, this.accumulator, {
      canCancel: this.callbacks.canCancelRun(this.currentRun),
      liveChangeCounts: this.callbacks.getLiveChangeCounts(this.currentRun.runId),
    });
    this.lastHeaderSig = this.buildHeaderSignature(vm);
    void this.panel.webview.postMessage({
      type: 'snapshot',
      meta: this.extractMetaPayload(vm),
      items: vm.items,
    });
  }

  private ensureLocalTimer(isAlive: boolean): void {
    if (!isAlive || this.disposed) {
      this.stopLocalTimer();
      return;
    }
    if (this.tickTimer) {
      return;
    }
    this.tickTimer = setInterval(() => {
      if (this.disposed || !this.currentRun.alive) {
        this.stopLocalTimer();
        return;
      }
      try {
        // Fallback disk check if RunMonitorController has not synced this run recently
        if (Date.now() - this.lastExternalSyncMs > 2500) {
          const refreshed = parseRunDirectory(this.currentRun.runDir);
          if (!refreshed) {
            this.consecutiveMissingDiskReads += 1;
            if (this.consecutiveMissingDiskReads >= 3) {
              this.applyRunUpdate({ ...this.currentRun, alive: false, status: 'stopped_without_summary' });
            }
            return;
          }
          if ((refreshed.summaryUnreadable || refreshed.metaUnreadable) && !refreshed.alive) {
            this.consecutiveMissingDiskReads += 1;
            if (this.consecutiveMissingDiskReads < 3) {
              return;
            }
          } else {
            this.consecutiveMissingDiskReads = 0;
          }
          this.applyRunUpdate(refreshed);
          return;
        }
        this.applyRunUpdate(this.currentRun);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        try {
          this.output.appendLine(`[LiveProgress] fallback tick error for ${this.runId}: ${detail}`);
        } catch {
          // Ignore output logging errors
        }
      }
    }, 1200);
  }

  private stopLocalTimer(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private disposeListeners(): void {
    while (this.disposables.length > 0) {
      const d = this.disposables.pop();
      try {
        d?.dispose();
      } catch {
        // Ignore disposal errors
      }
    }
  }

  private buildHeaderSignature(vm: LiveProgressViewModel): string {
    const chg = vm.changeCounts ? `${vm.changeCounts.added}/${vm.changeCounts.modified}/${vm.changeCounts.deleted}` : '';
    const warn = vm.warnings.map(w => w.code).join(',');
    return [
      vm.runId,
      vm.status,
      vm.alive ? '1' : '0',
      vm.model,
      vm.originCwd,
      vm.hasBrief ? '1' : '0',
      vm.hasResponse ? '1' : '0',
      vm.hasChanges ? '1' : '0',
      vm.canCancel ? '1' : '0',
      chg,
      warn,
      vm.stats.steps,
      vm.stats.toolCalls,
      vm.stats.errors,
      vm.stats.warnings,
      vm.stats.tokensTotal ?? '',
      vm.heartbeat?.seq ?? '',
      vm.currentActivity ?? '',
      vm.alive ? '' : Math.floor(vm.elapsedSeconds),
    ].join('|');
  }

  private extractMetaPayload(vm: LiveProgressViewModel) {
    return extractLiveProgressMetaPayload(vm);
  }

  private async handleWebviewMessage(raw: unknown): Promise<void> {
    if (this.disposed || !raw || typeof raw !== 'object') {
      return;
    }
    const msg = raw as { type?: string; rawPath?: string };
    const run = this.currentRun;

    switch (msg.type) {
      case 'ready':
        this.webviewReady = true;
        this.postFullSnapshot();
        return;

      case 'openFile': {
        if (typeof msg.rawPath !== 'string' || !msg.rawPath.trim()) {
          return;
        }
        const resolved = resolveProgressFilePath(msg.rawPath, run.cwd);
        if (!resolved || !fs.existsSync(resolved)) {
          const hint = resolved || msg.rawPath;
          this.output.appendLine(`[LiveProgress] File not found: ${hint}`);
          void vscode.window.showWarningMessage(
            vscode.l10n.t('Cannot open file (missing or deleted): {0}', path.basename(hint)),
          );
          return;
        }
        await this.callbacks.openFilePath(resolved);
        return;
      }

      case 'openBrief':
        await this.callbacks.openBrief(run.runDir);
        return;

      case 'openResponse':
        await this.callbacks.openResponse(run.runDir);
        return;

      case 'openChanges':
        await this.callbacks.openChanges(run.runDir);
        return;

      case 'openRunDir':
        await this.callbacks.openRunDir(run.runDir);
        return;

      case 'cancelRun':
        await this.callbacks.cancelRun(run.runDir);
        return;
    }
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stopLocalTimer();
    this.tailer.reset();
    this.disposeListeners();
    this.panel.dispose();
  }
}

export class LiveProgressPanelController implements vscode.Disposable {
  private readonly registry: LiveProgressPanelRegistry<SingleLiveProgressPanel>;
  private pendingTargetColumn: vscode.ViewColumn | undefined;

  constructor(
    private readonly callbacks: LiveProgressPanelCallbacks,
    private readonly output: vscode.OutputChannel,
  ) {
    this.registry = new LiveProgressPanelRegistry<SingleLiveProgressPanel>((run, opts) => {
      const targetColumn = this.resolveNewPanelColumn();
      return new SingleLiveProgressPanel(
        run,
        {
          viewColumn: targetColumn,
          preserveFocus: opts.preserveFocus,
          onDidClose: opts.onDidClose,
        },
        this.callbacks,
        this.output,
        (webview, initialTitle) => this.buildWebviewHtml(webview, initialTitle),
      );
    });
  }

  public getOpenCount(): number {
    return this.registry.size;
  }

  public hasPanelForRun(runId: string): boolean {
    return this.registry.has(runId);
  }

  public show(run: ParsedRun, options?: { preserveFocus?: boolean; viewColumn?: vscode.ViewColumn }): void {
    this.pendingTargetColumn = options?.viewColumn;
    try {
      this.registry.openOrReveal(run, {
        preserveFocus: options?.preserveFocus ?? false,
      });
    } finally {
      this.pendingTargetColumn = undefined;
    }
  }

  public autoOpenNewRuns(
    newlyStartedRuns: readonly ParsedRun[],
    autoOpenEnabled: boolean,
    workspaceFolders: readonly string[],
  ): void {
    this.registry.autoOpenNewRuns(newlyStartedRuns, autoOpenEnabled, workspaceFolders);
  }

  public syncRuns(runs: readonly ParsedRun[]): void {
    this.registry.syncRuns(runs, prev => {
      try {
        const resolved = parseRunDirectory(prev.runDir);
        if (resolved && !resolved.alive && (resolved.summaryUnreadable || resolved.metaUnreadable)) {
          return null;
        }
        return resolved;
      } catch {
        return null;
      }
    });
  }

  public syncRunIfOpen(run: ParsedRun): void {
    this.registry.syncRunIfOpen(run);
  }

  private resolveNewPanelColumn(): vscode.ViewColumn {
    const activeCol = getActiveViewColumn();
    for (const openPanel of this.registry.values()) {
      const col = openPanel.getViewColumn();
      if (col !== undefined && col !== activeCol) {
        return col;
      }
    }
    return this.pendingTargetColumn ?? vscode.ViewColumn.Beside;
  }

  public buildWebviewHtml(_webview: vscode.Webview, initialTitle?: string): string {
    return buildLiveProgressHtml(initialTitle);
  }

  public dispose(): void {
    this.registry.dispose();
  }
}

export interface BuildLiveProgressHtmlOptions {
  strings?: LiveProgressWebviewStrings;
  nonce?: string;
  extraHeadHtml?: string;
  bodyClass?: string;
}

export function buildLiveProgressHtml(
  initialTitle?: string,
  options?: BuildLiveProgressHtmlOptions,
): string {
  const strings = options?.strings ?? buildLiveProgressWebviewStrings();
  const nonce = options?.nonce ?? crypto.randomBytes(16).toString('hex');
  const safeTitle = escapeHtml(initialTitle || strings.defaultTitle);
  const safeLang = escapeHtml(strings.lang || 'en');
  const safeBodyClass = options?.bodyClass ? ` class="${escapeHtml(options.bodyClass)}"` : '';
  const safeStringsJson = JSON.stringify(strings).replace(/</g, '\\u003c');
  const extraHead = options?.extraHeadHtml ? `\n${options.extraHeadHtml}` : '';
  return `<!DOCTYPE html>
<html lang="${safeLang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>${safeTitle}</title>${extraHead}
  <style nonce="${nonce}">
    :root {
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-editor-foreground);
      --muted: var(--vscode-descriptionForeground);
      --panel-bg: var(--vscode-sideBar-background, var(--vscode-editorWidget-background));
      --border: var(--vscode-panel-border, var(--vscode-widget-border, color-mix(in srgb, var(--fg) 20%, transparent)));
      --hover: var(--vscode-list-hoverBackground, color-mix(in srgb, var(--fg) 10%, transparent));
      --badge-bg: var(--vscode-badge-background);
      --badge-fg: var(--vscode-badge-foreground);
      --btn-bg: var(--vscode-button-secondaryBackground, color-mix(in srgb, var(--fg) 14%, transparent));
      --btn-fg: var(--vscode-button-secondaryForeground, var(--fg));
      --btn-hover: var(--vscode-button-secondaryHoverBackground, color-mix(in srgb, var(--fg) 22%, transparent));
      --btn-primary-bg: var(--vscode-button-background);
      --btn-primary-fg: var(--vscode-button-foreground);
      --btn-primary-hover: var(--vscode-button-hoverBackground);
      --link: var(--vscode-textLink-foreground);
      --link-active: var(--vscode-textLink-activeForeground, var(--link));
      --focus: var(--vscode-focusBorder);
      --err: var(--vscode-errorForeground, #f48771);
      --warn: var(--vscode-editorWarning-foreground, #cca700);
      --ok: var(--vscode-testing-iconPassed, #73c991);
      --blue: var(--vscode-charts-blue, #3794ff);
      --purple: var(--vscode-charts-purple, #b180d7);
      --orange: var(--vscode-charts-orange, #d18616);
      --mono: var(--vscode-editor-font-family, Consolas, monospace);
      --sans: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
    }

    * { box-sizing: border-box; }

    :focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 1px;
    }

    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.45;
      overflow: hidden;
    }

    .app {
      display: flex;
      flex-direction: column;
      height: 100vh;
    }

    .header {
      padding: 12px 16px 10px;
      border-bottom: 1px solid var(--border);
      background: var(--panel-bg);
      flex-shrink: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .header-main {
      display: flex;
      flex-direction: column;
      gap: 5px;
      min-width: 0;
    }

    .title-row {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      min-width: 0;
    }

    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11px;
      line-height: 1.4;
      font-weight: 600;
      letter-spacing: 0.2px;
      border: 1px solid transparent;
      flex-shrink: 0;
    }
    .status-badge.running {
      color: var(--blue);
      background: color-mix(in srgb, var(--blue) 14%, transparent);
      border-color: color-mix(in srgb, var(--blue) 35%, transparent);
    }
    .status-badge.ok {
      color: var(--ok);
      background: color-mix(in srgb, var(--ok) 14%, transparent);
      border-color: color-mix(in srgb, var(--ok) 35%, transparent);
    }
    .status-badge.warn {
      color: var(--warn);
      background: color-mix(in srgb, var(--warn) 14%, transparent);
      border-color: color-mix(in srgb, var(--warn) 35%, transparent);
    }
    .status-badge.error {
      color: var(--err);
      background: color-mix(in srgb, var(--err) 14%, transparent);
      border-color: color-mix(in srgb, var(--err) 40%, transparent);
    }

    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
    }
    .status-badge.running .dot {
      animation: pulseDot 1.4s ease-in-out infinite;
    }
    @keyframes pulseDot {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.35; transform: scale(0.75); }
    }

    .title {
      flex: 1 1 0%;
      min-width: 0;
      font-size: 14px;
      font-weight: 600;
      line-height: 1.4;
      padding-top: 1px;
      overflow: hidden;
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      line-clamp: 2;
      overflow-wrap: anywhere;
    }

    .subtitle {
      font-size: 11px;
      line-height: 1.4;
      color: var(--muted);
      font-family: var(--mono);
      display: flex;
      align-items: center;
      gap: 4px 8px;
      min-width: 0;
      flex-wrap: wrap;
    }
    .sub-run-id {
      flex-shrink: 0;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding: 1px 6px;
      border-radius: 3px;
      background: color-mix(in srgb, var(--fg) 10%, transparent);
      color: var(--fg);
      user-select: all;
    }
    .sub-cwd {
      flex: 1 1 220px;
      min-width: 0;
      max-width: 100%;
      display: flex;
      align-items: center;
      overflow: hidden;
    }
    .sub-cwd-head {
      flex: 0 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sub-cwd-tail {
      flex: 0 0 auto;
      max-width: 65%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sub-cwd.hidden {
      display: none;
    }

    .header-bottom {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px 12px;
      flex-wrap: wrap;
      min-width: 0;
    }

    .actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      flex: 0 0 auto;
      max-width: 100%;
    }

    button {
      font-family: var(--sans);
      font-size: 12px;
      cursor: pointer;
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 4px 9px;
      background: var(--btn-bg);
      color: var(--btn-fg);
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: background 0.12s ease;
    }
    button:hover { background: var(--btn-hover); }
    button.primary {
      background: var(--btn-primary-bg);
      color: var(--btn-primary-fg);
      border-color: transparent;
    }
    button.primary:hover { background: var(--btn-primary-hover); }
    button.danger {
      color: var(--err);
      border-color: color-mix(in srgb, var(--err) 40%, transparent);
    }
    button.hidden { display: none !important; }

    .metrics {
      display: flex;
      align-items: center;
      gap: 6px 8px;
      flex-wrap: wrap;
      flex: 0 1 auto;
      min-width: 0;
      max-width: 100%;
      font-size: 12px;
      color: var(--muted);
    }

    .metric-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 7px;
      border-radius: 4px;
      background: color-mix(in srgb, var(--fg) 8%, transparent);
      color: var(--fg);
      font-family: var(--mono);
      font-size: 11.5px;
    }
    .metric-pill .k { color: var(--muted); font-family: var(--sans); }

    .warnings {
      padding: 7px 16px;
      background: color-mix(in srgb, var(--err) 14%, transparent);
      border-bottom: 1px solid color-mix(in srgb, var(--err) 35%, transparent);
      color: var(--err);
      font-size: 12px;
      display: flex;
      flex-direction: column;
      gap: 3px;
      flex-shrink: 0;
    }
    .warnings.hidden { display: none; }

    .toolbar {
      padding: 7px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      flex-shrink: 0;
      background: var(--bg);
    }

    .filters {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }

    .filter-btn {
      padding: 3px 9px;
      font-size: 12px;
      border-radius: 999px;
      background: transparent;
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .filter-btn.active {
      background: var(--badge-bg);
      color: var(--badge-fg);
      border-color: transparent;
      font-weight: 600;
    }

    .toolbar-right {
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .scroll-toggle.paused {
      color: var(--warn);
      border-color: color-mix(in srgb, var(--warn) 45%, transparent);
    }

    .heartbeat-bar {
      padding: 5px 16px;
      border-bottom: 1px solid var(--border);
      background: color-mix(in srgb, var(--blue) 10%, transparent);
      font-size: 12px;
      color: var(--muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-shrink: 0;
    }
    .heartbeat-bar.hidden { display: none; }
    .hb-left {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .hb-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--blue);
      flex-shrink: 0;
      animation: pulseDot 1.6s ease-in-out infinite;
    }
    .hb-active {
      color: var(--fg);
      font-weight: 500;
    }
    .hb-meta {
      font-family: var(--mono);
      font-size: 11px;
      flex-shrink: 0;
    }

    .timeline-wrap {
      flex: 1;
      overflow-y: auto;
      padding: 8px 14px 20px;
      position: relative;
    }

    .earlier-bar {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 7px 10px;
      margin-bottom: 8px;
      border-radius: 6px;
      border: 1px dashed var(--border);
      background: var(--panel-bg);
      color: var(--muted);
      font-size: 12px;
    }
    .earlier-bar.hidden { display: none; }

    .timeline {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }

    .empty-state {
      padding: 32px 16px;
      text-align: center;
      color: var(--muted);
      font-size: 13px;
    }

    .event-row {
      display: grid;
      grid-template-columns: 48px 20px 78px 1fr;
      align-items: start;
      gap: 7px;
      padding: 5px 8px;
      border-radius: 5px;
      border-left: 2px solid transparent;
    }
    .event-row:hover { background: var(--hover); }
    .event-row.sev-error {
      border-left-color: var(--err);
      background: color-mix(in srgb, var(--err) 10%, transparent);
    }
    .event-row.sev-warning {
      border-left-color: var(--warn);
      background: color-mix(in srgb, var(--warn) 10%, transparent);
    }
    .event-row.sev-success {
      border-left-color: var(--ok);
    }
    .event-row.kind-says, .event-row.kind-thought, .event-row.kind-plan {
      border-left-color: var(--purple);
      background: color-mix(in srgb, var(--purple) 8%, transparent);
    }
    .event-row.kind-file_write {
      border-left-color: var(--orange);
    }

    .ev-clock {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
      padding-top: 2px;
      text-align: right;
      user-select: none;
    }

    .ev-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      padding-top: 1px;
      color: var(--muted);
    }
    .ev-icon.c-blue { color: var(--blue); }
    .ev-icon.c-purple { color: var(--purple); }
    .ev-icon.c-orange { color: var(--orange); }
    .ev-icon.c-ok { color: var(--ok); }
    .ev-icon.c-warn { color: var(--warn); }
    .ev-icon.c-err { color: var(--err); }

    .ev-kind {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 11px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 4px;
      background: color-mix(in srgb, var(--fg) 10%, transparent);
      color: var(--fg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .ev-kind.c-purple { background: color-mix(in srgb, var(--purple) 14%, transparent); color: var(--purple); }
    .ev-kind.c-orange { background: color-mix(in srgb, var(--orange) 14%, transparent); color: var(--orange); }
    .ev-kind.c-blue { background: color-mix(in srgb, var(--blue) 14%, transparent); color: var(--blue); }
    .ev-kind.c-ok { background: color-mix(in srgb, var(--ok) 14%, transparent); color: var(--ok); }
    .ev-kind.c-warn { background: color-mix(in srgb, var(--warn) 14%, transparent); color: var(--warn); }
    .ev-kind.c-err { background: color-mix(in srgb, var(--err) 14%, transparent); color: var(--err); }

    .ev-body {
      min-width: 0;
      word-break: break-word;
    }

    .ev-main {
      display: flex;
      align-items: baseline;
      gap: 6px;
      flex-wrap: wrap;
    }

    .ev-text {
      white-space: pre-wrap;
      word-break: break-word;
    }
    .ev-text.mono {
      font-family: var(--mono);
      font-size: 12px;
    }

    .file-link {
      background: transparent;
      border: none;
      padding: 0 2px;
      color: var(--link);
      font-family: var(--mono);
      font-size: 12px;
      text-decoration: underline;
      text-underline-offset: 2px;
      cursor: pointer;
    }
    .file-link:hover {
      color: var(--link-active);
      background: color-mix(in srgb, var(--blue) 14%, transparent);
    }

    .count-badge {
      display: inline-flex;
      align-items: center;
      padding: 0 6px;
      border-radius: 999px;
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 700;
      background: var(--badge-bg);
      color: var(--badge-fg);
    }

    .meta-tag {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
      padding: 0 5px;
      border-radius: 3px;
      background: color-mix(in srgb, var(--fg) 10%, transparent);
    }

    .ev-details {
      margin-top: 4px;
    }
    .ev-details summary {
      cursor: pointer;
      color: var(--muted);
      font-size: 11.5px;
      user-select: none;
    }
    .ev-details pre {
      margin: 4px 0 0;
      padding: 7px 9px;
      border-radius: 4px;
      background: color-mix(in srgb, var(--fg) 8%, transparent);
      border: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 11.5px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 240px;
      overflow-y: auto;
    }

    .done-card {
      margin-top: 14px;
      padding: 12px 14px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--panel-bg);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .done-card.hidden { display: none; }
    .done-card.ok { border-color: color-mix(in srgb, var(--ok) 45%, transparent); }
    .done-card.warn { border-color: color-mix(in srgb, var(--warn) 45%, transparent); }
    .done-card.error { border-color: color-mix(in srgb, var(--err) 45%, transparent); }
    .done-title { font-weight: 600; font-size: 13px; }
    .done-sub { color: var(--muted); font-size: 12px; margin-top: 2px; }

    .jump-bottom {
      position: fixed;
      right: 22px;
      bottom: 18px;
      z-index: 10;
      box-shadow: 0 2px 8px var(--vscode-widget-shadow, color-mix(in srgb, #000000 35%, transparent));
    }

    @media (prefers-reduced-motion: reduce) {
      .status-badge.running .dot,
      .hb-dot {
        animation: none !important;
      }
      button {
        transition: none !important;
      }
    }

    body.vscode-high-contrast .status-badge,
    body.vscode-high-contrast-light .status-badge,
    body.vscode-high-contrast .warnings,
    body.vscode-high-contrast-light .warnings,
    body.vscode-high-contrast .heartbeat-bar,
    body.vscode-high-contrast-light .heartbeat-bar,
    body.vscode-high-contrast .event-row,
    body.vscode-high-contrast-light .event-row,
    body.vscode-high-contrast .ev-kind,
    body.vscode-high-contrast-light .ev-kind,
    body.vscode-high-contrast .metric-pill,
    body.vscode-high-contrast-light .metric-pill,
    body.vscode-high-contrast .sub-run-id,
    body.vscode-high-contrast-light .sub-run-id,
    body.vscode-high-contrast .meta-tag,
    body.vscode-high-contrast-light .meta-tag,
    body.vscode-high-contrast .ev-details pre,
    body.vscode-high-contrast-light .ev-details pre,
    body.vscode-high-contrast .done-card,
    body.vscode-high-contrast-light .done-card {
      background: transparent;
      border-color: var(--vscode-contrastBorder);
    }

    body.vscode-high-contrast .status-badge,
    body.vscode-high-contrast-light .status-badge,
    body.vscode-high-contrast .ev-kind,
    body.vscode-high-contrast-light .ev-kind,
    body.vscode-high-contrast .metric-pill,
    body.vscode-high-contrast-light .metric-pill,
    body.vscode-high-contrast .sub-run-id,
    body.vscode-high-contrast-light .sub-run-id,
    body.vscode-high-contrast .meta-tag,
    body.vscode-high-contrast-light .meta-tag,
    body.vscode-high-contrast button,
    body.vscode-high-contrast-light button,
    body.vscode-high-contrast .filter-btn,
    body.vscode-high-contrast-light .filter-btn,
    body.vscode-high-contrast .done-card,
    body.vscode-high-contrast-light .done-card {
      border: 1px solid var(--vscode-contrastBorder);
    }

    body.vscode-high-contrast .event-row,
    body.vscode-high-contrast-light .event-row {
      border: 1px solid transparent;
    }
    body.vscode-high-contrast .event-row:hover,
    body.vscode-high-contrast-light .event-row:hover,
    body.vscode-high-contrast .event-row.sev-error,
    body.vscode-high-contrast-light .event-row.sev-error,
    body.vscode-high-contrast .event-row.sev-warning,
    body.vscode-high-contrast-light .event-row.sev-warning {
      border-color: var(--vscode-contrastBorder);
    }

    body.vscode-high-contrast .warnings,
    body.vscode-high-contrast-light .warnings,
    body.vscode-high-contrast .heartbeat-bar,
    body.vscode-high-contrast-light .heartbeat-bar,
    body.vscode-high-contrast .header,
    body.vscode-high-contrast-light .header,
    body.vscode-high-contrast .toolbar,
    body.vscode-high-contrast-light .toolbar {
      border-bottom: 1px solid var(--vscode-contrastBorder);
    }

    body.vscode-high-contrast .filter-btn.active,
    body.vscode-high-contrast-light .filter-btn.active {
      background: transparent;
      color: var(--fg);
      border-color: var(--vscode-contrastActiveBorder, var(--vscode-contrastBorder));
      outline: 1px solid var(--vscode-contrastActiveBorder, var(--vscode-contrastBorder));
    }
  </style>
</head>
<body${safeBodyClass}>
  <div class="app">
    <div class="header">
      <div class="header-main">
        <div class="title-row">
          <span id="statusBadge" class="status-badge running" role="status"><span class="dot" aria-hidden="true"></span><span id="statusText">${escapeHtml(strings.loading)}</span></span>
          <span id="taskTitle" class="title">${safeTitle}</span>
        </div>
        <div id="subInfo" class="subtitle">
          <span id="subRunId" class="sub-run-id"></span>
          <span id="subCwd" class="sub-cwd hidden"></span>
        </div>
      </div>
      <div class="header-bottom">
        <div id="metrics" class="metrics"></div>
        <div class="actions">
          <button id="btnBrief" type="button" class="hidden" title="${escapeHtml(strings.btnBriefTitle)}">${escapeHtml(strings.btnBrief)}</button>
          <button id="btnResponse" type="button" class="hidden primary" title="${escapeHtml(strings.btnResponseTitle)}">${escapeHtml(strings.btnResponse)}</button>
          <button id="btnChanges" type="button" class="hidden" title="${escapeHtml(strings.btnChangesTitle)}">${escapeHtml(strings.btnChanges)}</button>
          <button id="btnDir" type="button" title="${escapeHtml(strings.btnDirTitle)}">${escapeHtml(strings.btnDir)}</button>
          <button id="btnCancel" type="button" class="hidden danger" title="${escapeHtml(strings.btnCancelTitle)}">${escapeHtml(strings.btnCancel)}</button>
        </div>
      </div>
    </div>

    <div id="warningsBar" class="warnings hidden" role="alert"></div>

    <div class="toolbar">
      <div class="filters" id="filterGroup">
        <button type="button" class="filter-btn active" data-filter="all" aria-pressed="true">${escapeHtml(strings.filterAll)} <span id="cntAll">0</span></button>
        <button type="button" class="filter-btn" data-filter="tools" aria-pressed="false">${escapeHtml(strings.filterTools)} <span id="cntTools">0</span></button>
        <button type="button" class="filter-btn" data-filter="thinking" aria-pressed="false">${escapeHtml(strings.filterThinking)} <span id="cntThinking">0</span></button>
        <button type="button" class="filter-btn" data-filter="errors" aria-pressed="false">${escapeHtml(strings.filterErrors)} <span id="cntErrors">0</span></button>
      </div>
      <div class="toolbar-right">
        <button type="button" id="btnAutoScroll" class="scroll-toggle" aria-pressed="true">${escapeHtml(strings.autoScrollOn)}</button>
      </div>
    </div>

    <div id="heartbeatBar" class="heartbeat-bar hidden">
      <div class="hb-left">
        <span class="hb-dot" aria-hidden="true"></span>
        <span id="hbText">${escapeHtml(strings.waitingHeartbeat)}</span>
      </div>
      <span id="hbMeta" class="hb-meta"></span>
    </div>

    <div id="timelineWrap" class="timeline-wrap">
      <div id="earlierBar" class="earlier-bar hidden">
        <span id="earlierText"></span>
        <button type="button" id="btnShowEarlier">${escapeHtml(strings.showEarlier)}</button>
        <button type="button" id="btnShowAll">${escapeHtml(strings.showAll)}</button>
      </div>
      <div id="timeline" class="timeline" role="log" aria-live="polite"></div>
      <div id="doneCard" class="done-card hidden">
        <div>
          <div id="doneTitle" class="done-title"></div>
          <div id="doneSub" class="done-sub"></div>
        </div>
        <div class="actions">
          <button type="button" id="btnDoneResponse" class="primary hidden">${escapeHtml(strings.btnDoneResponse)}</button>
          <button type="button" id="btnDoneChanges" class="hidden">${escapeHtml(strings.btnDoneChanges)}</button>
          <button type="button" id="btnDoneBrief" class="hidden">${escapeHtml(strings.btnDoneBrief)}</button>
        </div>
      </div>
    </div>

    <button type="button" id="btnJumpBottom" class="jump-bottom primary hidden">${escapeHtml(strings.jumpBottom)}</button>
  </div>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      const STR = ${safeStringsJson};
      const INITIAL_DOM_CAP = 1500;
      const SHOW_MORE_STEP = 500;

      function fmt(template) {
        const args = Array.prototype.slice.call(arguments, 1);
        return String(template).replace(/\\{(\\d+)\\}/g, function (match, idxStr) {
          const i = Number(idxStr);
          return i >= 0 && i < args.length ? String(args[i]) : match;
        });
      }

      const state = {
        meta: null,
        items: [],
        filter: 'all',
        autoScroll: true,
        userPaused: false,
        domCap: INITIAL_DOM_CAP,
      };

      const elStatusBadge = document.getElementById('statusBadge');
      const elStatusText = document.getElementById('statusText');
      const elTaskTitle = document.getElementById('taskTitle');
      const elSubRunId = document.getElementById('subRunId');
      const elSubCwd = document.getElementById('subCwd');
      const elMetrics = document.getElementById('metrics');
      const elWarnings = document.getElementById('warningsBar');
      const elHeartbeatBar = document.getElementById('heartbeatBar');
      const elHbText = document.getElementById('hbText');
      const elHbMeta = document.getElementById('hbMeta');
      const elWrap = document.getElementById('timelineWrap');
      const elTimeline = document.getElementById('timeline');
      const elEarlierBar = document.getElementById('earlierBar');
      const elEarlierText = document.getElementById('earlierText');
      const elDoneCard = document.getElementById('doneCard');
      const elDoneTitle = document.getElementById('doneTitle');
      const elDoneSub = document.getElementById('doneSub');
      const elJumpBottom = document.getElementById('btnJumpBottom');
      const elBtnAutoScroll = document.getElementById('btnAutoScroll');

      const btnBrief = document.getElementById('btnBrief');
      const btnResponse = document.getElementById('btnResponse');
      const btnChanges = document.getElementById('btnChanges');
      const btnDir = document.getElementById('btnDir');
      const btnCancel = document.getElementById('btnCancel');
      const btnDoneResponse = document.getElementById('btnDoneResponse');
      const btnDoneChanges = document.getElementById('btnDoneChanges');
      const btnDoneBrief = document.getElementById('btnDoneBrief');

      const ICON_SVGS = {
        'play': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M4 2.5v11l9-5.5-9-5.5z"/></svg>',
        'sparkle': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1l1.7 4.3L14 7l-4.3 1.7L8 13l-1.7-4.3L2 7l4.3-1.7L8 1z"/></svg>',
        'thought': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5a4.5 4.5 0 0 0-2.5 8.24V11a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1V9.74A4.5 4.5 0 0 0 8 1.5zM6.5 13h3v1a.5.5 0 0 1-.5.5H7a.5.5 0 0 1-.5-.5v-1z"/></svg>',
        'plan': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M2 3h2v2H2V3zm4 0h8v1.5H6V3zM2 7h2v2H2V7zm4 0h8v1.5H6V7zm-4 4h2v2H2v-2zm4 0h8v1.5H6V11z"/></svg>',
        'file-read': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M3 1.5h6.5L13 5v9.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-13zm6 1V5.5h3L9 2.5zM4.5 7v1h7V7h-7zm0 2.5v1h7v-1h-7zm0 2.5v1h5v-1h-5z"/></svg>',
        'file-edit': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M12.1 1.9a1.5 1.5 0 0 1 2.1 2.1L5.8 12.4 2 13.5l1.1-3.8L12.1 1.9zm-8 8.3l-.5 1.7 1.7-.5 7.4-7.4-1.2-1.2-7.4 7.4z"/></svg>',
        'search': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M6.5 2a4.5 4.5 0 1 0 2.84 8l3.58 3.58 1.06-1.06-3.58-3.58A4.5 4.5 0 0 0 6.5 2zm0 1.5a3 3 0 1 1 0 6 3 3 0 0 1 0-6z"/></svg>',
        'terminal': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 2.5h13a.5.5 0 0 1 .5.5v10a.5.5 0 0 1-.5.5h-13a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5zm1 1.5v8h11V4h-11zm1.5 1.5L7 8l-3 2.5-.9-1.1L4.8 8 3.1 6.6 4 5.5zm4 4h4V11H8V9.5z"/></svg>',
        'terminal-ok': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M6.4 11.2L3.2 8l1.1-1.1 2.1 2.1 5.3-5.3 1.1 1.1-6.4 6.4z"/></svg>',
        'terminal-err': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm2.6 8.05L9.55 10.6 8 9.05 6.45 10.6 5.4 9.55 6.95 8 5.4 6.45 6.45 5.4 8 6.95 9.55 5.4l1.05 1.05L9.05 8l1.55 1.55z"/></svg>',
        'tool': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M14.3 12.2l-4.6-4.6a3.6 3.6 0 0 0-4.9-4.5l2 2-1.7 1.7-2-2a3.6 3.6 0 0 0 4.5 4.9l4.6 4.6a1.5 1.5 0 0 0 2.1-2.1z"/></svg>',
        'agent': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 2a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5zm-4.5 9.5C3.5 9.5 5.5 8.5 8 8.5s4.5 1 4.5 3V13h-9v-1.5z"/></svg>',
        'workflow': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M2 2h4v4H2V2zm8 0h4v4h-4V2zm-4 8h4v4H6v-4zM6 4h4v1H6V4zm2 2v4H7V6h1z"/></svg>',
        'warning': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5L1 14h14L8 1.5zm-.75 4.5h1.5v4h-1.5V6zm0 5h1.5v1.5h-1.5V11z"/></svg>',
        'error': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm-.75 3.5h1.5v4.5h-1.5V5zm0 5.5h1.5V12h-1.5v-1.5z"/></svg>',
        'check': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm-1 9.5L4 8l1.1-1.1L7 8.8l4-4L12.1 6 7 11z"/></svg>',
        'pulse': '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M1 8h3l1.8-4.5L8.2 12 10.5 6l1.3 2H15v1h-3.8l-.7-1.1-2.4 6.1L5.8 6 4.7 9H1V8z"/></svg>'
      };

      function formatDurationLocal(sec) {
        if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '--:--';
        const total = Math.floor(sec);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        const pad = n => String(n).padStart(2, '0');
        return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s);
      }

      function colorClassForItem(item) {
        if (item.severity === 'error') return 'c-err';
        if (item.severity === 'warning') return 'c-warn';
        if (item.severity === 'success') return 'c-ok';
        if (item.displayKind === 'says' || item.displayKind === 'thought' || item.displayKind === 'plan') return 'c-purple';
        if (item.displayKind === 'file_write') return 'c-orange';
        if (item.displayKind === 'read_file' || item.displayKind === 'start' || item.displayKind === 'init') return 'c-blue';
        return '';
      }

      function matchesFilter(item, filter) {
        if (filter === 'all') return true;
        return Array.isArray(item.categories) && item.categories.includes(filter);
      }

      function createEventRow(item) {
        const row = document.createElement('div');
        row.className = 'event-row sev-' + (item.severity || 'normal') + ' kind-' + (item.displayKind || 'other');
        row.dataset.id = item.id;

        const clock = document.createElement('div');
        clock.className = 'ev-clock';
        clock.textContent = item.elapsedLabel || '--:--';
        row.appendChild(clock);

        const cCls = colorClassForItem(item);
        const icon = document.createElement('div');
        icon.className = 'ev-icon ' + cCls;
        icon.setAttribute('aria-hidden', 'true');
        icon.innerHTML = ICON_SVGS[item.iconKey] || ICON_SVGS.pulse;
        row.appendChild(icon);

        const kindEl = document.createElement('div');
        kindEl.className = 'ev-kind ' + cCls;
        kindEl.textContent = item.label || item.rawKind;
        row.appendChild(kindEl);

        const body = document.createElement('div');
        body.className = 'ev-body';

        const main = document.createElement('div');
        main.className = 'ev-main';

        const textSpan = document.createElement('span');
        const isMono = item.displayKind === 'cmd_start' || item.displayKind === 'cmd_done' || item.displayKind === 'cmd_failed' || item.displayKind === 'read_file' || item.displayKind === 'file_write' || item.displayKind === 'tool';
        textSpan.className = 'ev-text' + (isMono ? ' mono' : '');
        textSpan.textContent = item.text || '';
        main.appendChild(textSpan);

        if (item.filePath) {
          const link = document.createElement('button');
          link.type = 'button';
          link.className = 'file-link';
          link.textContent = item.fileLabel || item.filePath;
          link.title = fmt(STR.openFileTitle, item.filePath);
          link.addEventListener('click', () => {
            vscode.postMessage({ type: 'openFile', rawPath: item.filePath });
          });
          main.appendChild(link);
        }

        if (item.count && item.count > 1) {
          const badge = document.createElement('span');
          badge.className = 'count-badge';
          badge.textContent = '×' + item.count;
          badge.title = fmt(STR.repeatCountTitle, item.count);
          main.appendChild(badge);
        }

        if (item.meta) {
          const metaTag = document.createElement('span');
          metaTag.className = 'meta-tag';
          metaTag.textContent = item.meta;
          main.appendChild(metaTag);
        }

        body.appendChild(main);

        if (item.fullText) {
          const det = document.createElement('details');
          det.className = 'ev-details';
          const sum = document.createElement('summary');
          sum.textContent = item.displayKind === 'cmd_done' || item.displayKind === 'cmd_failed' ? STR.viewCmdOutputTail : STR.expandFullText;
          det.appendChild(sum);
          const pre = document.createElement('pre');
          pre.textContent = item.fullText;
          det.appendChild(pre);
          body.appendChild(det);
        }

        row.appendChild(body);
        return row;
      }

      function renderMiddleEllipsisPath(container, rawText) {
        container.textContent = '';
        if (!rawText) return;
        const trimmed = rawText.replace(/[\\\\/]+$/, '');
        const lastSep = Math.max(trimmed.lastIndexOf('\\\\'), trimmed.lastIndexOf('/'));
        if (lastSep > 2 && lastSep < trimmed.length - 1) {
          const head = document.createElement('span');
          head.className = 'sub-cwd-head';
          head.textContent = trimmed.slice(0, lastSep);
          const tail = document.createElement('span');
          tail.className = 'sub-cwd-tail';
          tail.textContent = rawText.slice(lastSep);
          container.appendChild(head);
          container.appendChild(tail);
        } else {
          const head = document.createElement('span');
          head.className = 'sub-cwd-head';
          head.textContent = rawText;
          container.appendChild(head);
        }
      }

      function renderHeader() {
        const m = state.meta;
        if (!m) return;

        const fullTitle = m.title || m.runId;
        elTaskTitle.textContent = fullTitle;
        elTaskTitle.title = fullTitle;
        elStatusText.textContent = m.statusLabel || m.status;
        elStatusBadge.className = 'status-badge ' + (
          m.alive ? 'running' :
          m.hasCriticalWarning || (!m.status.startsWith('ok')) ? 'error' :
          m.status === 'ok_with_warning' ? 'warn' : 'ok'
        );

        elSubRunId.textContent = fmt(STR.runIdPrefix, m.runId);
        elSubRunId.title = fmt(STR.fullRunIdTooltip, m.runId) + (m.runDir ? '\\n' + m.runDir : '') + (m.originCwd ? '\\n' + fmt(STR.submittedFrom, m.originCwd) : '');
        if (m.cwd) {
          renderMiddleEllipsisPath(elSubCwd, m.cwd);
          elSubCwd.title = m.cwd + (m.originCwd ? '\\n' + fmt(STR.submittedFrom, m.originCwd) : '');
          elSubCwd.classList.remove('hidden');
        } else if (m.originCwd) {
          const subLabel = fmt(STR.submittedFrom, m.originCwd);
          renderMiddleEllipsisPath(elSubCwd, subLabel);
          elSubCwd.title = subLabel;
          elSubCwd.classList.remove('hidden');
        } else {
          elSubCwd.textContent = '';
          elSubCwd.removeAttribute('title');
          elSubCwd.classList.add('hidden');
        }

        btnBrief.classList.toggle('hidden', !m.hasBrief);
        btnResponse.classList.toggle('hidden', !m.hasResponse);
        btnChanges.classList.toggle('hidden', !m.hasChanges);
        btnCancel.classList.toggle('hidden', !m.canCancel);
        if (m.changeCounts && m.changeCounts.total > 0) {
          btnChanges.textContent = fmt(STR.btnChangesCount, m.changeCounts.total);
        } else {
          btnChanges.textContent = STR.btnChanges;
        }

        // Metrics row
        elMetrics.textContent = '';
        const addPill = (k, v, title) => {
          const p = document.createElement('span');
          p.className = 'metric-pill';
          if (title) p.title = title;
          const ks = document.createElement('span');
          ks.className = 'k';
          ks.textContent = k + ' ';
          const vs = document.createElement('span');
          vs.textContent = v;
          p.appendChild(ks);
          p.appendChild(vs);
          elMetrics.appendChild(p);
          return vs;
        };

        const modelNote = m.requestedModel && m.requestedModel !== m.model ? fmt(STR.metricRequested, m.requestedModel) : '';
        addPill(STR.metricModel, m.model + modelNote);

        const elapsedVal = m.alive && m.startedEpoch > 0
          ? formatDurationLocal(Math.max(0, Date.now() / 1000 - m.startedEpoch))
          : (m.elapsedLabel || formatDurationLocal(m.elapsedSeconds));
        const elapsedEl = addPill(STR.metricElapsed, elapsedVal);
        elapsedEl.id = 'liveElapsedValue';

        addPill(STR.metricSteps, String(m.stats.steps || 0));
        addPill(STR.metricTools, String(m.stats.toolCalls || 0));

        if (m.stats.tokensTotalLabel) {
          const tipParts = [];
          if (m.stats.tokensInputLabel) tipParts.push(fmt(STR.tokensInput, m.stats.tokensInputLabel));
          if (m.stats.tokensOutputLabel) tipParts.push(fmt(STR.tokensOutput, m.stats.tokensOutputLabel));
          if (m.stats.tokensThinkingLabel) tipParts.push(fmt(STR.tokensThinking, m.stats.tokensThinkingLabel));
          addPill(STR.metricTokens, m.stats.tokensTotalLabel, tipParts.join(' · '));
        }

        if (m.changeCounts && m.changeCounts.total > 0) {
          addPill(STR.metricChanges, '+' + m.changeCounts.added + ' ~' + m.changeCounts.modified + ' -' + m.changeCounts.deleted);
        }

        // Warnings banner
        if (m.warnings && m.warnings.length > 0) {
          elWarnings.classList.remove('hidden');
          elWarnings.textContent = '';
          for (const w of m.warnings) {
            const line = document.createElement('div');
            line.textContent = '⚠ ' + w.summary;
            elWarnings.appendChild(line);
          }
        } else {
          elWarnings.classList.add('hidden');
        }

        // Compact live heartbeat / current status bar
        if (m.alive) {
          elHeartbeatBar.classList.remove('hidden');
          const hb = m.heartbeat;
          const act = m.currentActivity || (hb && hb.activeLabel) || STR.runningFallback;
          elHbText.textContent = '';
          const lbl = document.createElement('span');
          lbl.textContent = STR.liveStatusLabel;
          const val = document.createElement('span');
          val.className = 'hb-active';
          val.textContent = act;
          elHbText.appendChild(lbl);
          elHbText.appendChild(val);

          if (hb) {
            const parts = [fmt(STR.hbPrefix, hb.elapsedLabel)];
            if (hb.steps !== null) parts.push(fmt(STR.hbSteps, hb.steps));
            if (hb.toolSteps !== null) parts.push(fmt(STR.hbTools, hb.toolSteps));
            if (hb.tokensTotalLabel) parts.push(fmt(STR.hbTokens, hb.tokensTotalLabel));
            elHbMeta.textContent = parts.join(' · ');
          } else {
            elHbMeta.textContent = STR.trackingProgress;
          }
        } else {
          elHeartbeatBar.classList.add('hidden');
        }

        // Completion card
        if (!m.alive) {
          elDoneCard.classList.remove('hidden');
          const tone = m.hasCriticalWarning || !m.status.startsWith('ok') ? 'error' : m.status === 'ok_with_warning' ? 'warn' : 'ok';
          elDoneCard.className = 'done-card ' + tone;
          elDoneTitle.textContent = fmt(STR.runEndedTitle, m.statusLabel || m.status);
          const subBits = [
            fmt(STR.doneElapsed, m.elapsedLabel || formatDurationLocal(m.elapsedSeconds)),
            fmt(STR.doneTools, m.stats.toolCalls || 0),
          ];
          if (m.stats.tokensTotalLabel) subBits.push(fmt(STR.doneTokens, m.stats.tokensTotalLabel));
          if (m.changeCounts && m.changeCounts.total > 0) {
            subBits.push(fmt(STR.doneChanges, m.changeCounts.added, m.changeCounts.modified, m.changeCounts.deleted));
          }
          elDoneSub.textContent = subBits.join(' · ');
          btnDoneResponse.classList.toggle('hidden', !m.hasResponse);
          btnDoneChanges.classList.toggle('hidden', !m.hasChanges);
          btnDoneBrief.classList.toggle('hidden', !m.hasBrief);
        } else {
          elDoneCard.classList.add('hidden');
        }
      }

      function updateFilterCounts() {
        let tools = 0, thinking = 0, errors = 0;
        for (const it of state.items) {
          if (it.categories && it.categories.includes('tools')) tools++;
          if (it.categories && it.categories.includes('thinking')) thinking++;
          if (it.categories && it.categories.includes('errors')) errors++;
        }
        document.getElementById('cntAll').textContent = String(state.items.length);
        document.getElementById('cntTools').textContent = String(tools);
        document.getElementById('cntThinking').textContent = String(thinking);
        document.getElementById('cntErrors').textContent = String(errors);
      }

      function scrollToBottom() {
        elWrap.scrollTop = elWrap.scrollHeight;
      }

      function updateScrollUI() {
        elBtnAutoScroll.textContent = state.autoScroll ? STR.autoScrollOn : STR.autoScrollPaused;
        elBtnAutoScroll.classList.toggle('paused', !state.autoScroll);
        elBtnAutoScroll.setAttribute('aria-pressed', state.autoScroll ? 'true' : 'false');
        const nearBottom = elWrap.scrollHeight - elWrap.scrollTop - elWrap.clientHeight <= 48;
        elJumpBottom.classList.toggle('hidden', state.autoScroll && nearBottom);
      }

      function renderTimelineFull() {
        updateFilterCounts();
        const filtered = state.items.filter(it => matchesFilter(it, state.filter));
        const hiddenCount = Math.max(0, filtered.length - state.domCap);
        const visible = hiddenCount > 0 ? filtered.slice(hiddenCount) : filtered;

        if (hiddenCount > 0) {
          elEarlierBar.classList.remove('hidden');
          elEarlierText.textContent = fmt(STR.earlierCollapsed, hiddenCount, visible.length);
        } else {
          elEarlierBar.classList.add('hidden');
        }

        elTimeline.textContent = '';
        if (visible.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'empty-state';
          empty.textContent = state.items.length === 0
            ? (state.meta && state.meta.alive ? STR.emptyWaiting : STR.emptyNoEvents)
            : STR.emptyNoMatch;
          elTimeline.appendChild(empty);
        } else {
          const frag = document.createDocumentFragment();
          for (const item of visible) {
            frag.appendChild(createEventRow(item));
          }
          elTimeline.appendChild(frag);
        }

        if (state.autoScroll) {
          scrollToBottom();
        }
        updateScrollUI();
      }

      function applyDelta(msg) {
        state.meta = msg.meta;
        renderHeader();

        let needsFull = false;
        if (msg.updatedLastItem && state.items.length > 0) {
          const lastIdx = state.items.length - 1;
          if (state.items[lastIdx].id === msg.updatedLastItem.id) {
            state.items[lastIdx] = msg.updatedLastItem;
            const lastDom = elTimeline.lastElementChild;
            if (lastDom && lastDom.dataset && lastDom.dataset.id === msg.updatedLastItem.id) {
              elTimeline.replaceChild(createEventRow(msg.updatedLastItem), lastDom);
            } else if (matchesFilter(msg.updatedLastItem, state.filter)) {
              needsFull = true;
            }
          } else {
            needsFull = true;
          }
        }

        const added = Array.isArray(msg.addedItems) ? msg.addedItems : [];
        if (added.length > 0) {
          const hadEmpty = elTimeline.querySelector('.empty-state') !== null;
          for (const it of added) {
            state.items.push(it);
          }
          if (hadEmpty) {
            needsFull = true;
          } else {
            const frag = document.createDocumentFragment();
            let appended = 0;
            for (const it of added) {
              if (matchesFilter(it, state.filter)) {
                frag.appendChild(createEventRow(it));
                appended++;
              }
            }
            if (appended > 0) {
              elTimeline.appendChild(frag);
              // Enforce DOM cap incrementally
              while (elTimeline.children.length > state.domCap) {
                elTimeline.removeChild(elTimeline.firstElementChild);
              }
            }
          }
        }

        if (needsFull) {
          renderTimelineFull();
        } else {
          updateFilterCounts();
          const filteredCount = state.filter === 'all'
            ? state.items.length
            : state.items.filter(it => matchesFilter(it, state.filter)).length;
          const hiddenCount = Math.max(0, filteredCount - elTimeline.children.length);
          if (hiddenCount > 0) {
            elEarlierBar.classList.remove('hidden');
            elEarlierText.textContent = fmt(STR.earlierCollapsed, hiddenCount, elTimeline.children.length);
          }
          if (state.autoScroll) {
            scrollToBottom();
          }
          updateScrollUI();
        }
      }

      // Wire UI interactions
      document.getElementById('filterGroup').addEventListener('click', ev => {
        const btn = ev.target.closest('.filter-btn');
        if (!btn) return;
        const f = btn.dataset.filter || 'all';
        if (f === state.filter) return;
        state.filter = f;
        for (const el of document.querySelectorAll('.filter-btn')) {
          const isActive = el === btn;
          el.classList.toggle('active', isActive);
          el.setAttribute('aria-pressed', isActive ? 'true' : 'false');
        }
        renderTimelineFull();
      });

      elBtnAutoScroll.addEventListener('click', () => {
        state.autoScroll = !state.autoScroll;
        state.userPaused = !state.autoScroll;
        if (state.autoScroll) {
          scrollToBottom();
        }
        updateScrollUI();
      });

      elJumpBottom.addEventListener('click', () => {
        state.autoScroll = true;
        state.userPaused = false;
        scrollToBottom();
        updateScrollUI();
      });

      elWrap.addEventListener('scroll', () => {
        const nearBottom = elWrap.scrollHeight - elWrap.scrollTop - elWrap.clientHeight <= 48;
        if (!nearBottom && state.autoScroll) {
          state.autoScroll = false;
        } else if (nearBottom && !state.autoScroll && !state.userPaused) {
          state.autoScroll = true;
        }
        updateScrollUI();
      });

      document.getElementById('btnShowEarlier').addEventListener('click', () => {
        state.autoScroll = false;
        state.domCap += SHOW_MORE_STEP;
        renderTimelineFull();
      });

      document.getElementById('btnShowAll').addEventListener('click', () => {
        state.autoScroll = false;
        state.domCap = Math.max(state.items.length, state.domCap) + 1000;
        renderTimelineFull();
      });

      btnBrief.addEventListener('click', () => vscode.postMessage({ type: 'openBrief' }));
      btnDoneBrief.addEventListener('click', () => vscode.postMessage({ type: 'openBrief' }));
      btnResponse.addEventListener('click', () => vscode.postMessage({ type: 'openResponse' }));
      btnDoneResponse.addEventListener('click', () => vscode.postMessage({ type: 'openResponse' }));
      btnChanges.addEventListener('click', () => vscode.postMessage({ type: 'openChanges' }));
      btnDoneChanges.addEventListener('click', () => vscode.postMessage({ type: 'openChanges' }));
      btnDir.addEventListener('click', () => vscode.postMessage({ type: 'openRunDir' }));
      btnCancel.addEventListener('click', () => vscode.postMessage({ type: 'cancelRun' }));

      // Live elapsed clock tick (1s) inside webview ONLY while run is alive; stops when finished
      let elapsedTimer = null;
      function syncElapsedTimer() {
        const m = state.meta;
        const shouldRun = Boolean(m && m.alive && m.startedEpoch > 0);
        if (shouldRun && !elapsedTimer) {
          elapsedTimer = setInterval(() => {
            const cur = state.meta;
            if (!cur || !cur.alive || !cur.startedEpoch) {
              clearInterval(elapsedTimer);
              elapsedTimer = null;
              return;
            }
            const el = document.getElementById('liveElapsedValue');
            if (el) {
              el.textContent = formatDurationLocal(Math.max(0, Date.now() / 1000 - cur.startedEpoch));
            }
          }, 1000);
        } else if (!shouldRun && elapsedTimer) {
          clearInterval(elapsedTimer);
          elapsedTimer = null;
        }
      }

      window.addEventListener('message', event => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'snapshot') {
          const runChanged = !state.meta || !msg.meta || state.meta.runId !== msg.meta.runId;
          state.meta = msg.meta;
          state.items = Array.isArray(msg.items) ? msg.items : [];
          state.domCap = INITIAL_DOM_CAP;
          state.autoScroll = true;
          state.userPaused = false;
          if (runChanged) {
            state.filter = 'all';
            for (const el of document.querySelectorAll('.filter-btn')) {
              const isAll = el.dataset.filter === 'all';
              el.classList.toggle('active', isAll);
              el.setAttribute('aria-pressed', isAll ? 'true' : 'false');
            }
          }
          renderHeader();
          syncElapsedTimer();
          renderTimelineFull();
        } else if (msg.type === 'delta') {
          applyDelta(msg);
          syncElapsedTimer();
        }
      });

      vscode.postMessage({ type: 'ready' });
    })();
  </script>
</body>
</html>`;
}
