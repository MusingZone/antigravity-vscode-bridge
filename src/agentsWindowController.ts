import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  AgentChatRecord,
  AgentHostCatalogSnapshot,
  AgentsWorkspaceStateSnapshot,
  ChatTranscriptEvidence,
  computeSqliteSignature,
  extractChatUriLeaf,
  findMatchingCatalogChat,
  mergeSyntheticChatsFromWorkspaceState,
  parseAgentUri,
  readAgentHostCatalog,
  readAgentsWorkspaceState,
  TranscriptEvidenceCache,
} from './core/agentsChatState';
import {
  AgentsTaskCoordinator,
  AgentsTaskSnapshot,
} from './core/agentsTaskCoordinator';
import {
  AgentsStoragePaths,
  resolveAgentsStoragePaths,
} from './core/agentsWindowDetection';
import {
  buildChatRunAssociationIndex,
  ChatRunAssociationIndex,
} from './core/chatRunAssociation';
import { ParsedRun } from './core/runParser';
import { resolveLiveProgressAutoOpen } from './core/settings';
import { AgentsTaskTerminalController } from './agentsTaskTerminal';
import { AgentsTaskViewController } from './agentsTaskView';
import { openFileWithAssociations, RunMonitorController } from './runMonitor';
import { AntigravityScmController } from './scmView';

export interface ActiveChatRunOrigin {
  originChatUri?: string;
  originSessionUri?: string;
  originChatId?: string;
}

export interface AgentsWindowControllerOptions {
  storagePaths?: AgentsStoragePaths;
  disableWatchers?: boolean;
  activePollMs?: number;
  idlePollMs?: number;
  disposeConfirmWindowMs?: number;
  nowFn?: () => number;
}

const DEFAULT_ACTIVE_POLL_MS = 600;
const DEFAULT_IDLE_POLL_MS = 2000;
const WATCHER_DEBOUNCE_MS = 120;

/**
 * Coordinates the complete VS Code Agents Window experience:
 * - Read-only tracking of the active chat (`state.vscdb` via snapshot + read-only `agent-host.db`)
 * - Strictly isolated per-chat Gemini run association (explicit metadata + transcript evidence + scratch UUID)
 * - Chat-following Live Progress WebviewPanel (surviving VS Code's per-session working-set swaps)
 * - Chat-following read-only Pseudoterminal (`Antigravity Task`)
 */
export class AgentsWindowController implements vscode.Disposable {
  private readonly storagePaths: AgentsStoragePaths;
  private readonly coordinator: AgentsTaskCoordinator;
  private readonly transcriptCache = new TranscriptEvidenceCache();
  private readonly taskView: AgentsTaskViewController;
  private readonly taskTerminal: AgentsTaskTerminalController;
  private readonly disableWatchers: boolean;
  private readonly activePollMs: number;
  private readonly idlePollMs: number;
  private readonly disposeConfirmWindowMs: number;
  private readonly nowFn: () => number;

  private cachedWorkspaceSig: string | null = null;
  private cachedWorkspaceState: AgentsWorkspaceStateSnapshot | null = null;
  private cachedCatalogSig: string | null = null;
  private cachedCatalog: AgentHostCatalogSnapshot | null = null;
  private lastCatalogChats: AgentChatRecord[] = [];
  private lastAssociation: ChatRunAssociationIndex | null = null;
  private latestRuns: readonly ParsedRun[] = [];
  private latestSnapshot: AgentsTaskSnapshot | null = null;

  private watchers: fs.FSWatcher[] = [];
  private syncSoonTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private disposeProbeTimers: NodeJS.Timeout[] = [];
  private lastLoggedTargetKey = '';
  private syncingScm = false;
  private disposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly runMonitor: RunMonitorController,
    private readonly scmController: AntigravityScmController,
    private readonly output: vscode.OutputChannel,
    options?: AgentsWindowControllerOptions,
  ) {
    this.storagePaths =
      options?.storagePaths ??
      resolveAgentsStoragePaths({
        storageFsPath: context.storageUri?.fsPath ?? null,
        globalStorageFsPath: context.globalStorageUri?.fsPath ?? null,
      });
    this.disableWatchers = Boolean(options?.disableWatchers);
    this.activePollMs = Math.max(100, options?.activePollMs ?? DEFAULT_ACTIVE_POLL_MS);
    this.idlePollMs = Math.max(this.activePollMs, options?.idlePollMs ?? DEFAULT_IDLE_POLL_MS);
    this.disposeConfirmWindowMs = options?.disposeConfirmWindowMs ?? 600;
    this.nowFn = options?.nowFn ?? (() => Date.now());

    this.coordinator = new AgentsTaskCoordinator({
      disposeConfirmWindowMs: this.disposeConfirmWindowMs,
    });
    this.taskTerminal = new AgentsTaskTerminalController();
    this.taskView = new AgentsTaskViewController(
      {
        openFilePath: async fp => {
          await openFileWithAssociations(fp, this.output);
        },
        openBrief: async runDir => {
          await this.runMonitor.openBrief(runDir);
        },
        openResponse: async runDir => {
          await this.runMonitor.openResponse(runDir);
        },
        openChanges: async runDir => {
          await this.runMonitor.openRunChanges(runDir);
        },
        openFileDiff: async (run, relPath) => {
          await this.scmController.openFileDiffByRelPath(run, relPath);
        },
        keepFile: async (run, relPath) => {
          await this.scmController.keepFileByRelPath(run, relPath);
          this.syncNow();
        },
        undoFile: async (run, relPath) => {
          await this.scmController.undoFileByRelPath(run, relPath);
          this.syncNow();
        },
        keepAll: async run => {
          await this.scmController.keepAll(run);
          this.syncNow();
        },
        undoAll: async run => {
          await this.scmController.undoAll(run);
          this.syncNow();
        },
        restoreKept: async run => {
          await this.scmController.restoreDismissedChanges(run);
          this.syncNow();
        },
        openRunDir: async runDir => {
          await this.runMonitor.openRunDir(runDir);
        },
        cancelRun: async runDir => {
          await this.runMonitor.cancelRun(runDir);
        },
        openTerminal: async () => {
          this.openTaskTerminal();
        },
        openOutput: async () => {
          this.output.show(true);
        },
        switchChat: async () => {
          await this.pickTrackedChat();
        },
        followActiveChat: async () => {
          this.coordinator.followActiveChat();
          this.syncNow();
        },
        selectRunInChat: (chatKey, runId) => {
          this.coordinator.selectRunInChat(chatKey, runId);
          this.syncNow();
        },
        runTask: async () => {
          await vscode.commands.executeCommand('antigravity.runTask');
        },
        checkSetup: async () => {
          await vscode.commands.executeCommand('antigravity.checkSetup');
        },
        getLiveChangeCounts: runId => this.scmController.getLiveChangeCounts(runId),
        getRunReviewState: run => this.scmController.getRunReviewState(run),
        canCancelRun: run => this.runMonitor.isRunCancellable(run),
        onPanelOpened: () => {
          this.clearDisposeProbeTimers();
          this.coordinator.onPanelOpened();
          this.schedulePoll();
        },
        onPanelDisposed: () => {
          this.handlePanelDisposed();
        },
      },
      this.output,
    );
  }

  public start(): void {
    if (this.disposed) {
      return;
    }
    this.output.appendLine(
      `[AgentsWindow] Tracking enabled (stateDb=${this.storagePaths.workspaceStateDbPath ?? 'none'}, agentHostDb=${this.storagePaths.agentHostDbPath ?? 'none'})`,
    );
    if (!this.disableWatchers) {
      this.setupWatchers();
    }
    this.latestRuns = this.runMonitor.getRuns();
    this.syncNow();
    this.schedulePoll();
  }

  public onRunsUpdated(runs: readonly ParsedRun[], newlyStarted: readonly ParsedRun[]): void {
    if (this.disposed) {
      return;
    }
    this.latestRuns = runs;
    if (this.syncingScm) {
      return;
    }
    this.syncNow(newlyStarted, { refreshScm: true });
  }

  /**
   * Routes finish-toast `Live Progress` / `Review Changes` clicks through AgentsWindowController
   * instead of Editor mode's standalone LiveProgressPanelController or unscoped SCM mutations.
   */
  public async handleToastRunAction(
    action: 'liveProgress' | 'reviewChanges',
    run: ParsedRun,
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    const snap = this.syncNow();
    const owner = this.lastAssociation?.assignmentByRunId.get(run.runId);
    if (owner) {
      if (snap?.target.kind !== 'chat' || snap.target.chatKey !== owner.chatKey) {
        this.coordinator.pinChat(owner.chatKey);
      }
      this.coordinator.selectRunInChat(owner.chatKey, run.runId);
      const updated = this.syncNow();
      if (updated) {
        this.taskView.show(updated, { preserveFocus: false });
        this.taskTerminal.syncSnapshot(updated);
      }
      if (action === 'reviewChanges') {
        await this.runMonitor.openRunChanges(run.runDir);
      }
      return;
    }

    // Run is not associated with any chat in this Agents Window: never misattribute it
    // to the active chat or overwrite active-chat SCM state.
    if (snap) {
      this.taskView.show(snap, { preserveFocus: false });
      this.taskTerminal.syncSnapshot(snap);
    }
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Run {0} is not linked to an Agents Window chat.', run.runId),
    );
  }

  public onWorkspaceFoldersChanged(): void {
    if (this.disposed) {
      return;
    }
    this.syncNow();
  }

  public openTaskView(options?: { newChat?: boolean; preserveFocus?: boolean }): void {
    if (this.disposed) {
      return;
    }
    if (options?.newChat) {
      this.coordinator.markNewChatActive();
    }
    const snap = this.syncNow();
    if (snap) {
      this.taskView.show(snap, { preserveFocus: options?.preserveFocus ?? false });
      this.taskTerminal.syncSnapshot(snap);
    }
  }

  public openTaskTerminal(): void {
    if (this.disposed) {
      return;
    }
    const snap = this.syncNow();
    this.taskTerminal.openOrReveal(snap);
    this.schedulePoll();
  }

  public getSelectedRun(): ParsedRun | undefined {
    return this.latestSnapshot?.selectedRun?.run;
  }

  public getActiveChatRunOrigin(): ActiveChatRunOrigin | undefined {
    const snap = this.syncNow();
    if (!snap || snap.target.kind !== 'chat') {
      return undefined;
    }
    const parsedChat = parseAgentUri(snap.target.chatUri);
    const chatExclusiveLeaf =
      snap.target.sdkSessionId ??
      (parsedChat?.chatKind === 'opaque' ? parsedChat.opaqueLeaf : null) ??
      undefined;
    return {
      originChatUri: snap.target.chatUri,
      originSessionUri: snap.target.sessionUri,
      ...(chatExclusiveLeaf ? { originChatId: chatExclusiveLeaf } : {}),
    };
  }

  public async pickTrackedChat(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const snap = this.syncNow();
    const ws = this.cachedWorkspaceState;
    const assoc = this.lastAssociation;

    const orderedChats: AgentChatRecord[] = [];
    const seen = new Set<string>();

    if (ws) {
      for (const rec of ws.recencyHistory) {
        const found = findMatchingCatalogChat(
          this.lastCatalogChats,
          rec.sessionUri,
          rec.chatUri,
          ws.activeChatBySession,
        );
        if (found && !seen.has(found.chatKey)) {
          seen.add(found.chatKey);
          orderedChats.push(found);
        }
      }
    }
    for (const c of this.lastCatalogChats) {
      if (!seen.has(c.chatKey)) {
        seen.add(c.chatKey);
        orderedChats.push(c);
      }
    }

    type PickItem = vscode.QuickPickItem & { action: 'auto' | 'chat'; chatKey?: string };
    const items: PickItem[] = [
      {
        label: `$(eye) ${vscode.l10n.t('Follow Active Chat (Automatic)')}`,
        description:
          snap?.followMode === 'auto' ? vscode.l10n.t('active') : undefined,
        detail: vscode.l10n.t('Automatically switch displayed Gemini tasks as you switch chats in the Agents Window.'),
        action: 'auto',
      },
    ];

    for (const chat of orderedChats) {
      const chatRuns = assoc?.runsByChatKey.get(chat.chatKey) ?? [];
      const liveCount = chatRuns.filter(e => e.run.alive).length;
      const totalCount = chatRuns.length;
      const runSummary =
        liveCount > 0
          ? vscode.l10n.t('{0} running · {1} total', liveCount, totalCount)
          : totalCount === 1
            ? vscode.l10n.t('1 run')
            : totalCount > 1
              ? vscode.l10n.t('{0} runs', totalCount)
              : vscode.l10n.t('no runs');
      const wsShort =
        chat.workingDirectories.length > 0
          ? path.basename(chat.workingDirectories[0]) || chat.workingDirectories[0]
          : vscode.l10n.t('workspaceless');
      const leaf = extractChatUriLeaf(chat.chatUri) ?? chat.chatUri;
      const title = chat.title?.trim() || vscode.l10n.t('Chat {0}', leaf.slice(0, 8));
      const isCurrent = snap?.target.kind === 'chat' && snap.target.chatKey === chat.chatKey;

      items.push({
        label: `${liveCount > 0 ? '$(sync~spin)' : '$(comment-discussion)'} ${title}`,
        description: `${runSummary} · ${wsShort}${isCurrent ? ` · ${vscode.l10n.t('current')}` : ''}`,
        detail: chat.chatUri,
        action: 'chat',
        chatKey: chat.chatKey,
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t('Antigravity: Switch Tracked Chat'),
      placeHolder: vscode.l10n.t('Follow the active chat automatically or pin a specific chat'),
      ignoreFocusOut: true,
    });
    if (!picked) {
      return;
    }
    if (picked.action === 'auto') {
      this.coordinator.followActiveChat();
    } else if (picked.chatKey) {
      this.coordinator.pinChat(picked.chatKey);
    }
    const updated = this.syncNow();
    if (updated) {
      this.taskView.show(updated, { preserveFocus: false });
      this.taskTerminal.syncSnapshot(updated);
    }
  }

  private getWorkspaceFolderPaths(): string[] {
    return (vscode.workspace.workspaceFolders ?? [])
      .filter(f => f.uri.scheme === 'file' && Boolean(f.uri.fsPath))
      .map(f => f.uri.fsPath);
  }

  private readWorkspaceStateCached(): AgentsWorkspaceStateSnapshot {
    const dbPath = this.storagePaths.workspaceStateDbPath;
    if (!dbPath) {
      return readAgentsWorkspaceState(null);
    }
    const sig = computeSqliteSignature(dbPath);
    if (sig && this.cachedWorkspaceSig === sig && this.cachedWorkspaceState) {
      return this.cachedWorkspaceState;
    }
    const fresh = readAgentsWorkspaceState(dbPath);
    if (fresh.status === 'ok') {
      this.cachedWorkspaceSig = fresh.signature;
      this.cachedWorkspaceState = fresh;
    } else if (
      fresh.status === 'error' &&
      fresh.errorCode === 'SQLITE_BUSY' &&
      this.cachedWorkspaceState?.status === 'ok'
    ) {
      this.cachedWorkspaceSig = null;
      return this.cachedWorkspaceState;
    } else {
      this.cachedWorkspaceSig = null;
      this.cachedWorkspaceState = fresh;
    }
    return fresh;
  }

  private readCatalogCached(): AgentHostCatalogSnapshot {
    const dbPath = this.storagePaths.agentHostDbPath;
    if (!dbPath) {
      return readAgentHostCatalog(null);
    }
    const sig = computeSqliteSignature(dbPath);
    if (sig && this.cachedCatalogSig === sig && this.cachedCatalog) {
      return this.cachedCatalog;
    }
    const fresh = readAgentHostCatalog(dbPath);
    if (fresh.status === 'ok') {
      this.cachedCatalogSig = fresh.signature;
      this.cachedCatalog = fresh;
    } else {
      this.cachedCatalogSig = null;
      this.cachedCatalog = fresh;
    }
    return fresh;
  }

  private buildTranscriptMap(
    chats: readonly AgentChatRecord[],
    runs: readonly ParsedRun[],
  ): Map<string, ChatTranscriptEvidence> {
    const map = new Map<string, ChatTranscriptEvidence>();
    const knownRunIds = new Set(runs.map(r => r.runId));
    const stateDir = this.storagePaths.copilotSessionStateDir;
    for (const chat of chats) {
      if (!chat.sdkSessionId) {
        continue;
      }
      const ev = this.transcriptCache.read(chat.sdkSessionId, stateDir, knownRunIds);
      if (ev) {
        map.set(chat.chatKey, ev);
      }
    }
    return map;
  }

  public syncNow(
    newlyStartedRuns: readonly ParsedRun[] = [],
    options?: { refreshScm?: boolean },
  ): AgentsTaskSnapshot | null {
    if (this.disposed) {
      return null;
    }
    try {
      const workspaceState = this.readWorkspaceStateCached();
      const rawCatalog = this.readCatalogCached();
      const mergedChats = mergeSyntheticChatsFromWorkspaceState(rawCatalog.chats, workspaceState);
      const catalog: AgentHostCatalogSnapshot = { ...rawCatalog, chats: mergedChats };
      this.lastCatalogChats = mergedChats;

      const transcripts = this.buildTranscriptMap(mergedChats, this.latestRuns);
      const association = buildChatRunAssociationIndex(this.latestRuns, mergedChats, transcripts);
      this.lastAssociation = association;

      const autoOpen = resolveLiveProgressAutoOpen(
        section => vscode.workspace.getConfiguration(section),
        true,
      );

      const snapshot = this.coordinator.reconcile({
        workspaceState,
        catalog,
        association,
        currentWorkspaceFolders: this.getWorkspaceFolderPaths(),
        newlyStartedRuns,
        autoOpen,
        nowMs: this.nowFn(),
      });
      this.latestSnapshot = snapshot;

      // Strictly scope SCM, QuickDiff gutters, live change counts, and Keep/Undo to
      // ONLY the active chat's selected run (clearing completely when this chat has no run).
      this.syncingScm = true;
      try {
        this.scmController.syncExplicitRun(snapshot.selectedRun?.run ?? null, {
          refreshIfSame: Boolean(options?.refreshScm),
        });
      } finally {
        this.syncingScm = false;
      }

      const logKey = `${snapshot.followMode}|${snapshot.target.kind}|${
        snapshot.target.kind === 'chat' ? snapshot.target.chatKey : ''
      }|${snapshot.selectedRun?.run.runId ?? 'none'}|amb=${snapshot.hasAmbiguousLiveLaunch ? 1 : 0}`;
      if (logKey !== this.lastLoggedTargetKey) {
        this.lastLoggedTargetKey = logKey;
        const targetDesc =
          snapshot.target.kind === 'chat'
            ? `${snapshot.target.chatUri} (runs=${snapshot.chatRuns.length})`
            : snapshot.target.kind;
        this.output.appendLine(
          `[AgentsWindow] active=${targetDesc} selectedRun=${snapshot.selectedRun?.run.runId ?? 'none'} reason=${snapshot.selectedRun?.reason ?? 'none'} mode=${snapshot.followMode}`,
        );
      }

      if (snapshot.shouldOpenOrRevealPanel) {
        this.taskView.show(snapshot, { preserveFocus: snapshot.preserveFocusOnOpen });
      } else {
        this.taskView.syncSnapshot(snapshot);
      }
      this.taskTerminal.syncSnapshot(snapshot);

      this.schedulePoll();
      return snapshot;
    } catch (err) {
      this.output.appendLine(
        `[AgentsWindow] sync error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return this.latestSnapshot;
    }
  }

  private handlePanelDisposed(): void {
    if (this.disposed) {
      return;
    }
    this.coordinator.onPanelDisposed(this.nowFn());
    this.clearDisposeProbeTimers();

    // VS Code's `ose._applyWorkingSet` disposes Chat A's editors immediately on chat click,
    // while `storageService` flushes `agentSessions.recencyHistory` to `state.vscdb` after ~100ms.
    // Probe shortly after dispose to detect a working-set swap, and otherwise confirm manual close.
    for (const delayMs of [150, 350]) {
      const t = setTimeout(() => {
        if (!this.disposed) {
          this.syncNow();
        }
      }, delayMs);
      this.disposeProbeTimers.push(t);
    }

    const confirmTimer = setTimeout(() => {
      if (this.disposed) {
        return;
      }
      this.syncNow();
      this.coordinator.confirmPendingDispose(this.nowFn());
      this.schedulePoll();
    }, this.disposeConfirmWindowMs + 50);
    this.disposeProbeTimers.push(confirmTimer);
  }

  private clearDisposeProbeTimers(): void {
    for (const t of this.disposeProbeTimers) {
      clearTimeout(t);
    }
    this.disposeProbeTimers = [];
  }

  private setupWatchers(): void {
    this.closeWatchers();

    const watchFileDir = (filePath: string | null, fileMatch: string): void => {
      if (!filePath) {
        return;
      }
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) {
        return;
      }
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
          if (!filename || String(filename).toLowerCase().includes(fileMatch)) {
            this.syncSoon();
          }
        });
        watcher.on('error', () => {
          // Polling fallback continues working cleanly
        });
        this.watchers.push(watcher);
      } catch {
        // Polling fallback continues working cleanly
      }
    };

    watchFileDir(this.storagePaths.workspaceStateDbPath, 'state.vscdb');
    watchFileDir(this.storagePaths.agentHostDbPath, 'agent-host.db');
  }

  private closeWatchers(): void {
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    this.watchers = [];
  }

  private syncSoon(): void {
    if (this.disposed || this.syncSoonTimer) {
      return;
    }
    this.syncSoonTimer = setTimeout(() => {
      this.syncSoonTimer = null;
      if (!this.disposed) {
        this.syncNow();
      }
    }, WATCHER_DEBOUNCE_MS);
  }

  private schedulePoll(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.disposed) {
      return;
    }
    const isActive =
      this.taskView.isOpen() ||
      this.taskTerminal.isTerminalOpen() ||
      this.coordinator.isUserWantingPanelOpen() ||
      this.latestRuns.some(r => r.alive);
    const delay = isActive ? this.activePollMs : this.idlePollMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.disposed) {
        return;
      }
      this.syncNow();
    }, delay);
  }

  public dispose(): void {
    this.disposed = true;
    this.clearDisposeProbeTimers();
    if (this.syncSoonTimer) {
      clearTimeout(this.syncSoonTimer);
      this.syncSoonTimer = null;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.closeWatchers();
    this.transcriptCache.clear();
    this.taskView.dispose();
    this.taskTerminal.dispose();
  }
}
