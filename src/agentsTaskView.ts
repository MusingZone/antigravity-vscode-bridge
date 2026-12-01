import * as crypto from 'crypto';
import * as fs from 'fs';
import * as vscode from 'vscode';
import { extractChatUriLeaf } from './core/agentsChatState';
import { AgentsActiveChatTarget, AgentsTaskSnapshot } from './core/agentsTaskCoordinator';
import { AssociatedRunEntry } from './core/chatRunAssociation';
import { formatL10nMessage, TranslateFn } from './core/l10n';
import {
  createLiveProgressAccumulator,
  escapeHtml,
  extractLiveProgressMetaPayload,
  formatRunStatusLabel,
  ingestProgressRecords,
  LiveProgressAccumulator,
  LiveProgressMetaPayload,
  LiveProgressViewModel,
  resolveProgressFilePath,
  snapshotLiveProgressViewModel,
} from './core/liveProgressModel';
import { formatLivePanelTitle } from './core/liveProgressRegistry';
import {
  formatDuration,
  ParsedRun,
  ProgressTailer,
} from './core/runParser';
import type { RunChangeReviewSummary } from './scmView';

export interface AgentsTaskViewCallbacks {
  openFilePath(filePath: string): Promise<void>;
  openBrief(runDir: string): Promise<void>;
  openResponse(runDir: string): Promise<void>;
  openChanges(runDir: string): Promise<void>;
  openFileDiff?(run: ParsedRun, relPath: string): Promise<void>;
  keepFile?(run: ParsedRun, relPath: string): Promise<void>;
  undoFile?(run: ParsedRun, relPath: string): Promise<void>;
  keepAll?(run: ParsedRun): Promise<void>;
  undoAll?(run: ParsedRun): Promise<void>;
  restoreKept?(run: ParsedRun): Promise<void>;
  openRunDir(runDir: string): Promise<void>;
  cancelRun(runDir: string): Promise<void>;
  openTerminal(): Promise<void>;
  openOutput(): Promise<void>;
  switchChat(): Promise<void>;
  followActiveChat(): Promise<void>;
  selectRunInChat(chatKey: string, runId: string): void;
  runTask(): Promise<void>;
  checkSetup(): Promise<void>;
  getLiveChangeCounts(runId: string): { added: number; modified: number; deleted: number; total: number } | null;
  getRunReviewState?(run: ParsedRun): RunChangeReviewSummary | null;
  canCancelRun(run: ParsedRun): boolean;
  onPanelOpened(): void;
  onPanelDisposed(): void;
}

export interface AgentsTaskMetaPayload extends LiveProgressMetaPayload {
  changeReview: RunChangeReviewSummary | null;
}

interface AgentsChatBannerDto {
  kind: AgentsActiveChatTarget['kind'];
  chatKey: string | null;
  chatLabel: string;
  followMode: 'auto' | 'pinned';
  splitPaneNote: string | null;
  emptyKind: 'none' | 'no-run' | 'ambiguous-live' | 'new-chat' | 'no-chat' | 'unavailable';
  emptyTitle: string;
  emptyBody: string;
  emptyHint: string | null;
  runs: Array<{
    runId: string;
    label: string;
    alive: boolean;
    selected: boolean;
  }>;
}

export interface AgentsTaskWebviewStrings {
  lang: string;
  defaultTitle: string;
  loading: string;
  followingActive: string;
  pinnedChat: string;
  btnFollowActive: string;
  btnSwitchChat: string;
  btnSwitchChatTitle: string;
  btnTerminal: string;
  btnTerminalTitle: string;
  btnRunTask: string;
  btnOutput: string;
  btnCheckSetup: string;
  runPickerLabel: string;
  btnBrief: string;
  btnBriefTitle: string;
  btnResponse: string;
  btnResponseTitle: string;
  btnChanges: string;
  btnChangesCount: string;
  btnChangesTitle: string;
  btnKeepAll: string;
  btnKeepAllTitle: string;
  btnUndoAll: string;
  btnUndoAllTitle: string;
  btnRestoreKept: string;
  btnRestoreKeptTitle: string;
  btnKeepFile: string;
  btnUndoFile: string;
  keptBadge: string;
  changedFilesSummary: string;
  changedFilesAllKept: string;
  openFileDiffTitle: string;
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
  viewCmdOutputTail: string;
  expandFullText: string;
  openFileTitle: string;
  repeatCountTitle: string;
  runIdPrefix: string;
  fullRunIdTooltip: string;
  submittedFrom: string;
  metricModel: string;
  metricRequested: string;
  metricElapsed: string;
  metricSteps: string;
  metricTools: string;
  metricTokens: string;
  metricChanges: string;
  tokensInput: string;
  tokensOutput: string;
  tokensThinking: string;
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

function getDefaultAgentsWebviewTranslator(): TranslateFn {
  if (typeof vscode.l10n?.t === 'function') {
    return (msg, ...args) => vscode.l10n.t(msg, ...args);
  }
  return formatL10nMessage;
}

export function buildAgentsTaskWebviewStrings(
  tr: TranslateFn = getDefaultAgentsWebviewTranslator(),
): AgentsTaskWebviewStrings {
  return {
    lang: tr('en'),
    defaultTitle: tr('Antigravity Chat Task'),
    loading: tr('Loading'),
    followingActive: tr('Following active chat'),
    pinnedChat: tr('Pinned chat'),
    btnFollowActive: tr('Follow Active'),
    btnSwitchChat: tr('Switch Chat…'),
    btnSwitchChatTitle: tr('Pick a chat to inspect or return to following the active chat'),
    btnTerminal: tr('Terminal'),
    btnTerminalTitle: tr('Open chat-following Antigravity Task terminal'),
    btnRunTask: tr('Run Task'),
    btnOutput: tr('Show Output'),
    btnCheckSetup: tr('Check Setup'),
    runPickerLabel: tr('Chat runs'),
    btnBrief: tr('Brief'),
    btnBriefTitle: tr('Open task brief (brief.md)'),
    btnResponse: tr('Response'),
    btnResponseTitle: tr('Open run response (response.md)'),
    btnChanges: tr('Review Changes'),
    btnChangesCount: tr('Review Changes ({0})'),
    btnChangesTitle: tr('Open side-by-side diffs for changed files'),
    btnKeepAll: tr('Keep All'),
    btnKeepAllTitle: tr('Mark all unreviewed changes as kept (files on disk are untouched)'),
    btnUndoAll: tr('Undo All'),
    btnUndoAllTitle: tr('Revert unreviewed changes to pre-run baseline (SHA-256 verified)'),
    btnRestoreKept: tr('Show Kept ({0})'),
    btnRestoreKeptTitle: tr('Show previously kept files again'),
    btnKeepFile: tr('Keep'),
    btnUndoFile: tr('Undo'),
    keptBadge: tr('Kept'),
    changedFilesSummary: tr('Changed files ({0} unreviewed · {1} kept)'),
    changedFilesAllKept: tr('Changed files (all {0} kept)'),
    openFileDiffTitle: tr('Open diff against baseline: {0}'),
    btnDir: tr('Run Folder'),
    btnDirTitle: tr('Reveal run directory in file explorer'),
    btnCancel: tr('Cancel'),
    btnCancelTitle: tr('Cancel active Antigravity run'),
    filterAll: tr('All'),
    filterTools: tr('Tools'),
    filterThinking: tr('Thinking'),
    filterErrors: tr('Errors'),
    autoScrollOn: tr('Auto-scroll: On'),
    autoScrollPaused: tr('Auto-scroll: Paused'),
    waitingHeartbeat: tr('Waiting for heartbeat…'),
    showEarlier: tr('Show 500 earlier'),
    showAll: tr('Show all'),
    btnDoneResponse: tr('Open Response'),
    btnDoneChanges: tr('Review Changes'),
    btnDoneBrief: tr('Open Brief'),
    jumpBottom: tr('↓ Jump to latest'),
    viewCmdOutputTail: tr('View command output tail'),
    expandFullText: tr('Expand full text'),
    openFileTitle: tr('Open {0}'),
    repeatCountTitle: tr('Repeated {0} times consecutively'),
    runIdPrefix: tr('Run {0}'),
    fullRunIdTooltip: tr('Full Run ID: {0}'),
    submittedFrom: tr('Submitted from: {0}'),
    metricModel: tr('Model'),
    metricRequested: tr(' (requested {0})'),
    metricElapsed: tr('Elapsed'),
    metricSteps: tr('Steps'),
    metricTools: tr('Tools'),
    metricTokens: tr('Tokens'),
    metricChanges: tr('Changes'),
    tokensInput: tr('Input {0}'),
    tokensOutput: tr('Output {0}'),
    tokensThinking: tr('Thinking {0}'),
    liveStatusLabel: tr('Live: '),
    runningFallback: tr('Running'),
    hbPrefix: tr('Heartbeat {0}'),
    hbSteps: tr('{0} steps'),
    hbTools: tr('{0} tools'),
    hbTokens: tr('{0} tokens'),
    trackingProgress: tr('Tracking live progress…'),
    runEndedTitle: tr('Run finished · {0}'),
    doneElapsed: tr('Elapsed {0}'),
    doneTools: tr('{0} tool calls'),
    doneTokens: tr('{0} tokens'),
    doneChanges: tr('Changes +{0} ~{1} -{2}'),
    earlierCollapsed: tr('{0} earlier events collapsed (showing latest {1})'),
    emptyWaiting: tr('Waiting for Antigravity CLI progress events…'),
    emptyNoEvents: tr('No progress events recorded for this run.'),
    emptyNoMatch: tr('No events match the current filter.'),
  };
}

function formatShortChatLabel(target: AgentsActiveChatTarget): string {
  if (target.kind === 'chat') {
    const raw = (target.title || '').replace(/\s+/g, ' ').trim();
    if (raw) {
      return raw.length > 42 ? `${raw.slice(0, 41).trimEnd()}…` : raw;
    }
    const leaf = extractChatUriLeaf(target.chatUri) ?? extractChatUriLeaf(target.sessionUri);
    return leaf ? vscode.l10n.t('Chat {0}', leaf.slice(0, 8)) : target.chatUri;
  }
  if (target.kind === 'new-chat') {
    return vscode.l10n.t('New Chat');
  }
  if (target.kind === 'unavailable') {
    return vscode.l10n.t('Chat Tracking Unavailable');
  }
  return vscode.l10n.t('No Active Chat');
}

function formatRunPickerLabel(entry: AssociatedRunEntry): string {
  const r = entry.run;
  const indicator = r.alive
    ? '●'
    : !r.status.startsWith('ok')
      ? '✕'
      : r.hasCriticalWarning || r.status === 'ok_with_warning'
        ? '⚠'
        : '✓';
  const titleRaw = (r.briefTitle || '').replace(/\s+/g, ' ').trim() || r.runId;
  const title = titleRaw.length > 36 ? `${titleRaw.slice(0, 35).trimEnd()}…` : titleRaw;
  const status = formatRunStatusLabel(r.status, r.alive);
  const suffix = r.alive ? status : `${status} · ${formatDuration(r.elapsedSeconds)}`;
  return `${indicator} ${title} (${suffix})`;
}

function buildChatBannerDto(snapshot: AgentsTaskSnapshot): AgentsChatBannerDto {
  const target = snapshot.target;
  const chatLabel = formatShortChatLabel(target);
  const splitPaneNote =
    snapshot.openPaneCount > 1 && snapshot.followMode === 'auto'
      ? vscode.l10n.t('Split view ({0} chats): following most recently focused chat', snapshot.openPaneCount)
      : null;

  const selectedRunId = snapshot.selectedRun?.run.runId ?? null;
  const runs = snapshot.chatRuns.map(entry => ({
    runId: entry.run.runId,
    label: formatRunPickerLabel(entry),
    alive: entry.run.alive,
    selected: entry.run.runId === selectedRunId,
  }));

  if (snapshot.selectedRun) {
    return {
      kind: target.kind,
      chatKey: target.kind === 'chat' ? target.chatKey : null,
      chatLabel,
      followMode: snapshot.followMode,
      splitPaneNote,
      emptyKind: 'none',
      emptyTitle: '',
      emptyBody: '',
      emptyHint: null,
      runs,
    };
  }

  if (target.kind === 'unavailable') {
    return {
      kind: target.kind,
      chatKey: null,
      chatLabel,
      followMode: snapshot.followMode,
      splitPaneNote: null,
      emptyKind: 'unavailable',
      emptyTitle: vscode.l10n.t('Active chat tracking is unavailable'),
      emptyBody: vscode.l10n.t(
        'VS Code Agents Window does not yet expose a stable active-chat API, and local state tracking could not read this window’s workspace state ({0}).',
        target.reason,
      ),
      emptyHint: vscode.l10n.t('Use "Switch Chat…" to pin a chat manually, or run "Check Setup" for diagnostics.'),
      runs: [],
    };
  }

  if (target.kind === 'new-chat') {
    return {
      kind: target.kind,
      chatKey: null,
      chatLabel,
      followMode: snapshot.followMode,
      splitPaneNote,
      emptyKind: 'new-chat',
      emptyTitle: vscode.l10n.t('New chat — no Antigravity task yet'),
      emptyBody: vscode.l10n.t(
        'This new chat has not started an Antigravity (Gemini) task yet. Runs from other chats are strictly isolated and hidden here.',
      ),
      emptyHint: vscode.l10n.t('Send a /gemini prompt in this chat or click "Run Task" once the chat is active.'),
      runs: [],
    };
  }

  if (target.kind === 'none') {
    return {
      kind: target.kind,
      chatKey: null,
      chatLabel,
      followMode: snapshot.followMode,
      splitPaneNote: null,
      emptyKind: 'no-chat',
      emptyTitle: vscode.l10n.t('No active chat selected'),
      emptyBody: vscode.l10n.t(
        'Open or select a chat in the Agents Window and this view will automatically follow its Antigravity (Gemini) task.',
      ),
      emptyHint: vscode.l10n.t('You can also click "Switch Chat…" to inspect any chat explicitly.'),
      runs: [],
    };
  }

  if (snapshot.hasAmbiguousLiveLaunch) {
    return {
      kind: target.kind,
      chatKey: target.chatKey,
      chatLabel,
      followMode: snapshot.followMode,
      splitPaneNote,
      emptyKind: 'ambiguous-live',
      emptyTitle: vscode.l10n.t('Multiple concurrent Antigravity runs cannot be safely disambiguated'),
      emptyBody: vscode.l10n.t(
        'Two or more chats started unnamed Antigravity runs in the same workspace at the same time. To avoid displaying or cancelling another chat’s task, Antigravity Bridge refuses to guess.',
      ),
      emptyHint: vscode.l10n.t(
        'Pass --run-id or --origin-chat-uri (built into /gemini and "Run Task"), or wait for completion output to link each run automatically.',
      ),
      runs: [],
    };
  }

  return {
    kind: target.kind,
    chatKey: target.chatKey,
    chatLabel,
    followMode: snapshot.followMode,
    splitPaneNote,
    emptyKind: 'no-run',
    emptyTitle: vscode.l10n.t('No Antigravity task in this chat yet'),
    emptyBody: vscode.l10n.t(
      'No Antigravity (Gemini) run is associated with "{0}". Tasks belonging to other chats are kept strictly isolated.',
      chatLabel,
    ),
    emptyHint: vscode.l10n.t('Invoke /gemini in this chat or use "Run Task" to start a linked run.'),
    runs: [],
  };
}

function buildAgentsPanelTitle(snapshot: AgentsTaskSnapshot | null): string {
  if (!snapshot) {
    return vscode.l10n.t('AGY · Chat Task');
  }
  if (snapshot.selectedRun) {
    return formatLivePanelTitle(snapshot.selectedRun.run);
  }
  const label = formatShortChatLabel(snapshot.target);
  const short = label.length > 24 ? `${label.slice(0, 23).trimEnd()}…` : label;
  return `AGY · ${short}`;
}

export function resolveFilePathForRun(
  run: Pick<ParsedRun, 'cwd' | 'originCwd' | 'runDir'>,
  rawPath: string,
  existsFn: (p: string) => boolean = fs.existsSync,
): string | null {
  const cleaned = rawPath.trim().replace(/^["'`]|["'`]$/g, '');
  if (!cleaned) {
    return null;
  }
  const bases = [run.cwd, run.originCwd, run.runDir].filter(
    (b, idx, arr): b is string => Boolean(b && b.trim()) && arr.indexOf(b) === idx,
  );
  if (bases.length === 0) {
    const resolved = resolveProgressFilePath(cleaned, '', existsFn);
    return resolved && existsFn(resolved) ? resolved : null;
  }
  for (const base of bases) {
    const candidate = resolveProgressFilePath(cleaned, base, existsFn);
    if (candidate && existsFn(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Per-chat Live Progress WebviewPanel for the VS Code Agents Window.
 *
 * Mirrors Editor mode's Live Progress experience (metrics, token labels, formatted warnings,
 * live clock, incremental timeline, filters, Keep/Undo diff review, brief/response, verified
 * cancel) while staying strictly scoped to the active Agents Window chat and surviving VS Code's
 * per-session working-set swaps cleanly.
 */
export class AgentsTaskViewController implements vscode.Disposable {
  private panel: vscode.WebviewPanel | null = null;
  private webviewReady = false;
  private disposed = false;

  private latestSnapshot: AgentsTaskSnapshot | null = null;
  private activeRunId: string | null = null;
  private activeRun: ParsedRun | null = null;
  private tailer = new ProgressTailer();
  private accumulator: LiveProgressAccumulator = createLiveProgressAccumulator();
  private finalizedProgress = false;
  private lastDeltaSig = '';
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly callbacks: AgentsTaskViewCallbacks,
    private readonly output: vscode.OutputChannel,
  ) {}

  public isOpen(): boolean {
    return this.panel !== null;
  }

  public show(snapshot: AgentsTaskSnapshot, options?: { preserveFocus?: boolean }): void {
    if (this.disposed) {
      return;
    }
    this.latestSnapshot = snapshot;
    const preserveFocus = options?.preserveFocus ?? false;

    if (this.panel) {
      this.panel.title = buildAgentsPanelTitle(snapshot);
      this.applySnapshot(snapshot);
      this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.Beside, preserveFocus);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'antigravity.agentsTaskView',
      buildAgentsPanelTitle(snapshot),
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
      },
    );
    this.panel = panel;
    this.webviewReady = false;
    panel.webview.html = buildAgentsTaskHtml(panel.webview.cspSource);

    panel.webview.onDidReceiveMessage(msg => {
      void this.handleMessage(msg);
    });
    panel.onDidDispose(() => {
      const wasCurrent = this.panel === panel;
      if (wasCurrent) {
        this.panel = null;
        this.webviewReady = false;
        this.stopPollTimer();
        this.callbacks.onPanelDisposed();
      }
    });

    this.callbacks.onPanelOpened();
    this.resetRunBuffer(snapshot.selectedRun?.run ?? null);
    this.syncPollTimer();
  }

  public syncSnapshot(snapshot: AgentsTaskSnapshot): void {
    if (this.disposed) {
      return;
    }
    this.latestSnapshot = snapshot;
    if (!this.panel) {
      return;
    }
    this.panel.title = buildAgentsPanelTitle(snapshot);
    this.applySnapshot(snapshot);
  }

  private resetRunBuffer(run: ParsedRun | null): void {
    this.activeRun = run;
    this.activeRunId = run?.runId ?? null;
    this.tailer = new ProgressTailer();
    this.accumulator = createLiveProgressAccumulator();
    this.finalizedProgress = false;
    this.lastDeltaSig = '';
    if (run) {
      const initial = this.tailer.readNewRecords(run.runDir, run.alive);
      if (initial.length > 0) {
        ingestProgressRecords(this.accumulator, initial);
      }
      if (!run.alive) {
        this.finalizedProgress = true;
      }
    }
  }

  private applySnapshot(snapshot: AgentsTaskSnapshot): void {
    const nextRun = snapshot.selectedRun?.run ?? null;
    const nextRunId = nextRun?.runId ?? null;
    const switchedRun = nextRunId !== this.activeRunId;

    if (switchedRun || snapshot.targetChanged) {
      this.resetRunBuffer(nextRun);
      this.postFullSnapshot(snapshot);
      this.syncPollTimer();
      return;
    }

    this.activeRun = nextRun;
    if (!nextRun) {
      const chatBanner = buildChatBannerDto(snapshot);
      const emptySig = `empty|${snapshot.generation}|${JSON.stringify(chatBanner)}`;
      if (emptySig !== this.lastDeltaSig) {
        this.postFullSnapshot(snapshot);
      }
      this.syncPollTimer();
      return;
    }

    this.pollAndPushDelta(snapshot);
    this.syncPollTimer();
  }

  private buildVmForRun(run: ParsedRun): LiveProgressViewModel {
    const liveChanges = this.callbacks.getLiveChangeCounts(run.runId);
    const effectiveRun: ParsedRun =
      liveChanges && (!run.changeCounts || liveChanges.total !== run.changeCounts.total)
        ? { ...run, changeCounts: liveChanges }
        : run;
    return snapshotLiveProgressViewModel(effectiveRun, this.accumulator, {
      canCancel: this.callbacks.canCancelRun(effectiveRun),
      liveChangeCounts: liveChanges,
    });
  }

  private buildMetaPayload(run: ParsedRun, vm: LiveProgressViewModel): AgentsTaskMetaPayload {
    const base = extractLiveProgressMetaPayload(vm);
    const changeReview = this.callbacks.getRunReviewState?.(run) ?? null;
    return {
      ...base,
      changeReview,
    };
  }

  private buildDeltaSignature(
    snapshot: AgentsTaskSnapshot,
    chatBanner: AgentsChatBannerDto,
    meta: AgentsTaskMetaPayload,
  ): string {
    const chg = meta.changeCounts
      ? `${meta.changeCounts.added}/${meta.changeCounts.modified}/${meta.changeCounts.deleted}`
      : '';
    const warn = meta.warnings.map(w => `${w.code}:${w.summary}`).join(',');
    const cr = meta.changeReview
      ? `${meta.changeReview.unacceptedCount}/${meta.changeReview.acceptedCount}:${meta.changeReview.files
          .map(f => `${f.changeKind[0]}:${f.accepted ? 1 : 0}:${f.relPath}`)
          .join(',')}`
      : '';
    const runsSig = chatBanner.runs
      .map(r => `${r.runId}:${r.alive ? 1 : 0}:${r.selected ? 1 : 0}:${r.label}`)
      .join(',');
    return [
      snapshot.generation,
      chatBanner.kind,
      chatBanner.chatKey ?? '',
      chatBanner.chatLabel,
      chatBanner.followMode,
      chatBanner.splitPaneNote ?? '',
      runsSig,
      meta.runId,
      meta.status,
      meta.alive ? '1' : '0',
      meta.model,
      meta.originCwd,
      meta.hasBrief ? '1' : '0',
      meta.hasResponse ? '1' : '0',
      meta.hasChanges ? '1' : '0',
      meta.canCancel ? '1' : '0',
      chg,
      cr,
      warn,
      meta.stats.steps,
      meta.stats.toolCalls,
      meta.stats.errors,
      meta.stats.warnings,
      meta.stats.tokensTotal ?? '',
      meta.heartbeat?.seq ?? '',
      meta.currentActivity ?? '',
      meta.alive ? '' : Math.floor(meta.elapsedSeconds),
    ].join('|');
  }

  private postFullSnapshot(snapshot: AgentsTaskSnapshot): void {
    if (!this.panel || !this.webviewReady || this.disposed) {
      return;
    }
    const chatBanner = buildChatBannerDto(snapshot);
    const run = snapshot.selectedRun?.run ?? null;
    if (!run) {
      this.lastDeltaSig = `empty|${snapshot.generation}|${JSON.stringify(chatBanner)}`;
      void this.panel.webview.postMessage({
        type: 'snapshot',
        generation: snapshot.generation,
        chat: chatBanner,
        meta: null,
        items: [],
      });
      return;
    }

    const vm = this.buildVmForRun(run);
    const meta = this.buildMetaPayload(run, vm);
    this.lastDeltaSig = this.buildDeltaSignature(snapshot, chatBanner, meta);
    void this.panel.webview.postMessage({
      type: 'snapshot',
      generation: snapshot.generation,
      chat: chatBanner,
      meta,
      items: vm.items,
    });
  }

  private pollAndPushDelta(snapshot: AgentsTaskSnapshot): void {
    if (!this.panel || !this.webviewReady || this.disposed || !this.activeRun) {
      return;
    }
    const run = this.activeRun;
    let delta = null;
    if (run.alive || !this.finalizedProgress) {
      const added = this.tailer.readNewRecords(run.runDir, run.alive);
      if (added.length > 0) {
        delta = ingestProgressRecords(this.accumulator, added);
      }
      if (!run.alive) {
        this.finalizedProgress = true;
      }
    }

    const vm = this.buildVmForRun(run);
    const meta = this.buildMetaPayload(run, vm);
    const chatBanner = buildChatBannerDto(snapshot);
    const nextSig = this.buildDeltaSignature(snapshot, chatBanner, meta);
    const hasTimelineDelta = Boolean(
      delta && (delta.addedItems.length > 0 || delta.updatedLastItem || delta.heartbeatChanged),
    );

    if (nextSig === this.lastDeltaSig && !hasTimelineDelta) {
      return;
    }
    this.lastDeltaSig = nextSig;

    void this.panel.webview.postMessage({
      type: 'delta',
      generation: snapshot.generation,
      chat: chatBanner,
      meta,
      updatedLastItem: delta?.updatedLastItem ?? null,
      addedItems: delta?.addedItems ?? [],
    });
  }

  private syncPollTimer(): void {
    const shouldPoll = Boolean(this.panel && !this.disposed && this.activeRun?.alive);
    if (shouldPoll && !this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (!this.panel || this.disposed || !this.activeRun || !this.latestSnapshot) {
          this.stopPollTimer();
          return;
        }
        try {
          this.pollAndPushDelta(this.latestSnapshot);
        } catch (err) {
          this.output.appendLine(
            `[AgentsTaskView] poll error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }, 1000);
    } else if (!shouldPoll && this.pollTimer) {
      this.stopPollTimer();
    }
  }

  private stopPollTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async handleMessage(msg: unknown): Promise<void> {
    if (!msg || typeof msg !== 'object' || this.disposed) {
      return;
    }
    const payload = msg as Record<string, unknown>;
    const type = typeof payload.type === 'string' ? payload.type : '';

    if (type === 'ready') {
      this.webviewReady = true;
      if (this.latestSnapshot) {
        this.postFullSnapshot(this.latestSnapshot);
      }
      return;
    }

    if (type === 'switchChat') {
      await this.callbacks.switchChat();
      return;
    }
    if (type === 'followActiveChat') {
      await this.callbacks.followActiveChat();
      return;
    }
    if (type === 'openTerminal') {
      await this.callbacks.openTerminal();
      return;
    }
    if (type === 'openOutput') {
      await this.callbacks.openOutput();
      return;
    }
    if (type === 'runTask') {
      await this.callbacks.runTask();
      return;
    }
    if (type === 'checkSetup') {
      await this.callbacks.checkSetup();
      return;
    }
    if (type === 'selectRun') {
      const chatKey = typeof payload.chatKey === 'string' ? payload.chatKey : '';
      const runId = typeof payload.runId === 'string' ? payload.runId : '';
      const activeChatKey =
        this.latestSnapshot?.target.kind === 'chat' ? this.latestSnapshot.target.chatKey : '';
      if (chatKey && runId && chatKey === activeChatKey) {
        this.callbacks.selectRunInChat(chatKey, runId);
      }
      return;
    }

    // Strict run-isolation guard: run-scoped actions MUST match the currently active chat's
    // selected run and generation so rapid chat switches can NEVER control another chat's task.
    const currentRun = this.latestSnapshot?.selectedRun?.run ?? null;
    const msgRunId = typeof payload.runId === 'string' ? payload.runId : '';
    const msgGen = typeof payload.generation === 'number' ? payload.generation : -1;
    if (
      !currentRun ||
      !this.latestSnapshot ||
      msgRunId !== currentRun.runId ||
      msgGen !== this.latestSnapshot.generation
    ) {
      this.output.appendLine(
        `[AgentsTaskView] Ignored stale run action "${type}" (msgRun=${msgRunId || 'none'} activeRun=${currentRun?.runId ?? 'none'}).`,
      );
      return;
    }

    if (type === 'openBrief') {
      await this.callbacks.openBrief(currentRun.runDir);
    } else if (type === 'openResponse') {
      await this.callbacks.openResponse(currentRun.runDir);
    } else if (type === 'openChanges') {
      await this.callbacks.openChanges(currentRun.runDir);
    } else if (type === 'keepAll') {
      await this.callbacks.keepAll?.(currentRun);
    } else if (type === 'undoAll') {
      await this.callbacks.undoAll?.(currentRun);
    } else if (type === 'restoreKept') {
      await this.callbacks.restoreKept?.(currentRun);
    } else if (type === 'openFileDiff' && typeof payload.relPath === 'string') {
      await this.callbacks.openFileDiff?.(currentRun, payload.relPath);
    } else if (type === 'keepFile' && typeof payload.relPath === 'string') {
      await this.callbacks.keepFile?.(currentRun, payload.relPath);
    } else if (type === 'undoFile' && typeof payload.relPath === 'string') {
      await this.callbacks.undoFile?.(currentRun, payload.relPath);
    } else if (type === 'openRunDir') {
      await this.callbacks.openRunDir(currentRun.runDir);
    } else if (type === 'cancelRun') {
      await this.callbacks.cancelRun(currentRun.runDir);
    } else if (type === 'openFile' && typeof payload.rawPath === 'string') {
      const resolved = resolveFilePathForRun(currentRun, payload.rawPath);
      if (resolved) {
        await this.callbacks.openFilePath(resolved);
      } else {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('Could not resolve file path: {0}', payload.rawPath),
        );
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.stopPollTimer();
    if (this.panel) {
      const p = this.panel;
      this.panel = null;
      this.webviewReady = false;
      p.dispose();
    }
  }
}

export interface BuildAgentsTaskHtmlOptions {
  strings?: AgentsTaskWebviewStrings;
  nonce?: string;
}

export function buildAgentsTaskHtml(
  cspSource = 'vscode-webview:',
  options?: BuildAgentsTaskHtmlOptions,
): string {
  const nonce = options?.nonce ?? crypto.randomBytes(16).toString('hex');
  const strings = options?.strings ?? buildAgentsTaskWebviewStrings();
  const safeLang = escapeHtml(strings.lang || 'en');
  const safeStringsJson = JSON.stringify(strings).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

  return `<!DOCTYPE html>
<html lang="${safeLang}">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(strings.defaultTitle)}</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-editor-foreground);
      --muted: var(--vscode-descriptionForeground);
      --border: var(--vscode-panel-border, var(--vscode-editorWidget-border, color-mix(in srgb, var(--fg) 20%, transparent)));
      --panel-bg: var(--vscode-sideBar-background, var(--vscode-editorWidget-background));
      --hover: var(--vscode-list-hoverBackground);
      --btn-bg: var(--vscode-button-secondaryBackground);
      --btn-fg: var(--vscode-button-secondaryForeground);
      --btn-hover: var(--vscode-button-secondaryHoverBackground);
      --btn-primary-bg: var(--vscode-button-background);
      --btn-primary-fg: var(--vscode-button-foreground);
      --btn-primary-hover: var(--vscode-button-hoverBackground);
      --badge-bg: var(--vscode-badge-background);
      --badge-fg: var(--vscode-badge-foreground);
      --link: var(--vscode-textLink-foreground);
      --link-active: var(--vscode-textLink-activeForeground, var(--link));
      --ok: var(--vscode-testing-iconPassed, var(--vscode-charts-green, #3fb950));
      --warn: var(--vscode-editorWarning-foreground, var(--vscode-charts-yellow, #d29922));
      --err: var(--vscode-errorForeground, var(--vscode-editorError-foreground, #f85149));
      --blue: var(--vscode-charts-blue, var(--vscode-focusBorder, #3794ff));
      --purple: var(--vscode-charts-purple, #b180d7);
      --orange: var(--vscode-charts-orange, #d18616);
      --mono: var(--vscode-editor-font-family, Consolas, 'Courier New', monospace);
      --sans: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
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
    .app { display: flex; flex-direction: column; height: 100vh; }

    .chat-bar {
      padding: 8px 14px;
      border-bottom: 1px solid var(--border);
      background: color-mix(in srgb, var(--panel-bg) 85%, var(--bg));
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px 12px;
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .chat-bar-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1 1 200px;
      flex-wrap: wrap;
    }
    .chat-mode-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid color-mix(in srgb, var(--blue) 35%, transparent);
      background: color-mix(in srgb, var(--blue) 12%, transparent);
      color: var(--blue);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .chat-mode-pill.pinned {
      border-color: color-mix(in srgb, var(--warn) 40%, transparent);
      background: color-mix(in srgb, var(--warn) 14%, transparent);
      color: var(--warn);
    }
    .chat-label {
      font-weight: 600;
      font-size: 12.5px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 340px;
    }
    .chat-split-note {
      font-size: 11px;
      color: var(--muted);
    }
    .chat-bar-right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .run-select {
      font-family: var(--sans);
      font-size: 12px;
      color: var(--vscode-dropdown-foreground, var(--fg));
      background: var(--vscode-dropdown-background, var(--panel-bg));
      border: 1px solid var(--vscode-dropdown-border, var(--border));
      border-radius: 4px;
      padding: 3px 8px;
      max-width: 280px;
    }
    .run-select.hidden { display: none; }

    .header {
      padding: 12px 16px 10px;
      border-bottom: 1px solid var(--border);
      background: var(--panel-bg);
      display: flex;
      flex-direction: column;
      gap: 8px;
      flex-shrink: 0;
    }
    .header.hidden { display: none; }
    .header-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .title-row { display: flex; align-items: flex-start; gap: 9px; min-width: 0; }

    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      border: 1px solid transparent;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .status-badge.running { color: var(--blue); background: color-mix(in srgb, var(--blue) 14%, transparent); border-color: color-mix(in srgb, var(--blue) 35%, transparent); }
    .status-badge.ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 14%, transparent); border-color: color-mix(in srgb, var(--ok) 35%, transparent); }
    .status-badge.warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 14%, transparent); border-color: color-mix(in srgb, var(--warn) 35%, transparent); }
    .status-badge.error { color: var(--err); background: color-mix(in srgb, var(--err) 14%, transparent); border-color: color-mix(in srgb, var(--err) 40%, transparent); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .status-badge.running .dot { animation: pulseDot 1.4s ease-in-out infinite; }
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
      overflow-wrap: anywhere;
    }
    .subtitle {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      display: flex;
      align-items: center;
      gap: 4px 8px;
      flex-wrap: wrap;
    }
    .sub-run-id {
      padding: 1px 6px;
      border-radius: 3px;
      background: color-mix(in srgb, var(--fg) 6%, transparent);
      user-select: all;
    }
    .sub-cwd {
      flex: 1 1 200px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sub-cwd.hidden { display: none; }

    .header-bottom {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px 12px;
      flex-wrap: wrap;
    }
    .metrics { display: flex; align-items: center; gap: 6px 8px; flex-wrap: wrap; font-size: 12px; }
    .metric-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 7px;
      border-radius: 4px;
      background: color-mix(in srgb, var(--fg) 6%, transparent);
      font-family: var(--mono);
      font-size: 11.5px;
    }
    .metric-pill .k { color: var(--muted); font-family: var(--sans); }
    .actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

    button {
      font-family: var(--sans);
      font-size: 12px;
      cursor: pointer;
      border: 1px solid transparent;
      border-radius: 4px;
      padding: 4px 10px;
      background: var(--btn-bg);
      color: var(--btn-fg);
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    button:hover { background: var(--btn-hover); }
    button.primary { background: var(--btn-primary-bg); color: var(--btn-primary-fg); }
    button.primary:hover { background: var(--btn-primary-hover); }
    button.danger { color: var(--err); border-color: color-mix(in srgb, var(--err) 40%, transparent); }
    button.small { padding: 2px 8px; font-size: 11.5px; }
    button.hidden { display: none !important; }

    .warnings {
      padding: 7px 16px;
      background: color-mix(in srgb, var(--err) 10%, transparent);
      border-bottom: 1px solid color-mix(in srgb, var(--err) 35%, transparent);
      color: var(--err);
      font-size: 12px;
      display: flex;
      flex-direction: column;
      gap: 3px;
      flex-shrink: 0;
    }
    .warnings.hidden { display: none; }

    .changes-drawer {
      padding: 6px 16px;
      border-bottom: 1px solid var(--border);
      background: color-mix(in srgb, var(--panel-bg) 75%, var(--bg));
      font-size: 12px;
      flex-shrink: 0;
    }
    .changes-drawer.hidden { display: none; }
    .changes-drawer summary {
      cursor: pointer;
      color: var(--fg);
      font-weight: 500;
      user-select: none;
    }
    .changes-list {
      margin-top: 6px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: 180px;
      overflow-y: auto;
    }
    .change-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 3px 6px;
      border-radius: 4px;
    }
    .change-row:hover { background: var(--hover); }
    .change-row-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1 1 auto;
    }
    .change-kind {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      border-radius: 3px;
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 700;
      flex-shrink: 0;
    }
    .change-kind.added { color: var(--ok); background: color-mix(in srgb, var(--ok) 14%, transparent); }
    .change-kind.modified { color: var(--orange); background: color-mix(in srgb, var(--orange) 14%, transparent); }
    .change-kind.deleted { color: var(--err); background: color-mix(in srgb, var(--err) 14%, transparent); }
    .change-path {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      text-align: left;
    }
    .change-row-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .kept-pill {
      font-size: 11px;
      color: var(--muted);
      padding: 1px 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--fg) 8%, transparent);
    }

    .toolbar {
      padding: 7px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .toolbar.hidden { display: none; }
    .filters { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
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
    .scroll-toggle.paused { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, transparent); }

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
    .hb-left { display: flex; align-items: center; gap: 7px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hb-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--blue); flex-shrink: 0; animation: pulseDot 1.6s ease-in-out infinite; }
    .hb-active { color: var(--fg); font-weight: 500; }
    .hb-meta { font-family: var(--mono); font-size: 11px; flex-shrink: 0; }

    .chat-empty-wrap {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 28px 20px;
      overflow-y: auto;
    }
    .chat-empty-wrap.hidden { display: none; }
    .chat-empty-card {
      max-width: 520px;
      width: 100%;
      padding: 22px 24px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--panel-bg);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .chat-empty-card.warn { border-color: color-mix(in srgb, var(--warn) 45%, transparent); }
    .chat-empty-title { font-size: 14.5px; font-weight: 600; }
    .chat-empty-body { font-size: 12.5px; color: var(--muted); }
    .chat-empty-hint {
      font-size: 12px;
      color: var(--fg);
      padding: 8px 10px;
      border-radius: 5px;
      background: color-mix(in srgb, var(--fg) 5%, transparent);
    }
    .chat-empty-hint.hidden { display: none; }
    .chat-empty-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }

    .timeline-wrap { flex: 1; overflow-y: auto; padding: 8px 14px 20px; position: relative; }
    .timeline-wrap.hidden { display: none; }
    .earlier-bar {
      display: flex; align-items: center; justify-content: center; gap: 8px;
      padding: 7px 10px; margin-bottom: 8px; border-radius: 6px;
      border: 1px dashed var(--border); background: var(--panel-bg); color: var(--muted); font-size: 12px;
    }
    .earlier-bar.hidden { display: none; }
    .timeline { display: flex; flex-direction: column; gap: 3px; }
    .empty-state { padding: 32px 16px; text-align: center; color: var(--muted); font-size: 13px; }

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
    .event-row.sev-error { border-left-color: var(--err); background: color-mix(in srgb, var(--err) 10%, transparent); }
    .event-row.sev-warning { border-left-color: var(--warn); background: color-mix(in srgb, var(--warn) 10%, transparent); }
    .event-row.sev-success { border-left-color: var(--ok); }
    .event-row.kind-says, .event-row.kind-thought, .event-row.kind-plan { border-left-color: var(--purple); background: color-mix(in srgb, var(--purple) 6%, transparent); }
    .event-row.kind-file_write { border-left-color: var(--orange); }

    .ev-clock { font-family: var(--mono); font-size: 11px; color: var(--muted); padding-top: 2px; text-align: right; user-select: none; }
    .ev-icon { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; padding-top: 1px; color: var(--muted); }
    .ev-icon.c-blue { color: var(--blue); }
    .ev-icon.c-purple { color: var(--purple); }
    .ev-icon.c-orange { color: var(--orange); }
    .ev-icon.c-ok { color: var(--ok); }
    .ev-icon.c-warn { color: var(--warn); }
    .ev-icon.c-err { color: var(--err); }
    .ev-kind {
      display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 600;
      padding: 1px 6px; border-radius: 4px; background: color-mix(in srgb, var(--fg) 10%, transparent);
      color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .ev-kind.c-purple { background: color-mix(in srgb, var(--purple) 14%, transparent); color: var(--purple); }
    .ev-kind.c-orange { background: color-mix(in srgb, var(--orange) 14%, transparent); color: var(--orange); }
    .ev-kind.c-blue { background: color-mix(in srgb, var(--blue) 14%, transparent); color: var(--blue); }
    .ev-kind.c-ok { background: color-mix(in srgb, var(--ok) 14%, transparent); color: var(--ok); }
    .ev-kind.c-warn { background: color-mix(in srgb, var(--warn) 14%, transparent); color: var(--warn); }
    .ev-kind.c-err { background: color-mix(in srgb, var(--err) 14%, transparent); color: var(--err); }

    .ev-body { min-width: 0; word-break: break-word; }
    .ev-main { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
    .ev-text { white-space: pre-wrap; word-break: break-word; }
    .ev-text.mono { font-family: var(--mono); font-size: 12px; }
    .file-link {
      background: transparent; border: none; padding: 0 2px; color: var(--link);
      font-family: var(--mono); font-size: 12px; text-decoration: underline; text-underline-offset: 2px; cursor: pointer;
    }
    .file-link:hover { color: var(--link-active); background: color-mix(in srgb, var(--blue) 14%, transparent); }
    .count-badge {
      display: inline-flex; align-items: center; padding: 0 6px; border-radius: 999px;
      font-family: var(--mono); font-size: 11px; font-weight: 700; background: var(--badge-bg); color: var(--badge-fg);
    }
    .meta-tag { font-family: var(--mono); font-size: 11px; color: var(--muted); padding: 0 5px; border-radius: 3px; background: color-mix(in srgb, var(--fg) 10%, transparent); }
    .ev-details { margin-top: 4px; }
    .ev-details summary { cursor: pointer; color: var(--muted); font-size: 11.5px; user-select: none; }
    .ev-details pre {
      margin: 4px 0 0; padding: 7px 9px; border-radius: 4px;
      background: color-mix(in srgb, var(--fg) 8%, transparent); border: 1px solid var(--border);
      font-family: var(--mono); font-size: 11.5px; white-space: pre-wrap; word-break: break-word;
      max-height: 240px; overflow-y: auto;
    }

    .done-card {
      margin-top: 14px; padding: 12px 14px; border-radius: 6px;
      border: 1px solid var(--border); background: var(--panel-bg);
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    }
    .done-card.hidden { display: none; }
    .done-card.ok { border-color: color-mix(in srgb, var(--ok) 45%, transparent); }
    .done-card.warn { border-color: color-mix(in srgb, var(--warn) 45%, transparent); }
    .done-card.error { border-color: color-mix(in srgb, var(--err) 45%, transparent); }
    .done-title { font-weight: 600; font-size: 13px; }
    .done-sub { color: var(--muted); font-size: 12px; margin-top: 2px; }

    .jump-bottom { position: fixed; right: 22px; bottom: 18px; z-index: 10; }
    .hidden { display: none !important; }

    @media (prefers-reduced-motion: reduce) {
      .status-badge.running .dot, .hb-dot { animation: none !important; }
    }
    body.vscode-high-contrast .chat-bar,
    body.vscode-high-contrast-light .chat-bar,
    body.vscode-high-contrast .changes-drawer,
    body.vscode-high-contrast-light .changes-drawer,
    body.vscode-high-contrast .chat-empty-card,
    body.vscode-high-contrast-light .chat-empty-card,
    body.vscode-high-contrast button,
    body.vscode-high-contrast-light button,
    body.vscode-high-contrast .run-select,
    body.vscode-high-contrast-light .run-select {
      border: 1px solid var(--vscode-contrastBorder);
    }
  </style>
</head>
<body>
  <div class="app">
    <div class="chat-bar">
      <div class="chat-bar-left">
        <span id="chatModePill" class="chat-mode-pill">${escapeHtml(strings.followingActive)}</span>
        <span id="chatLabel" class="chat-label">${escapeHtml(strings.loading)}</span>
        <span id="chatSplitNote" class="chat-split-note hidden"></span>
      </div>
      <div class="chat-bar-right">
        <select id="runSelect" class="run-select hidden" aria-label="${escapeHtml(strings.runPickerLabel)}"></select>
        <button id="btnFollowActive" type="button" class="small hidden">${escapeHtml(strings.btnFollowActive)}</button>
        <button id="btnTerminalTop" type="button" class="small" title="${escapeHtml(strings.btnTerminalTitle)}">${escapeHtml(strings.btnTerminal)}</button>
        <button id="btnSwitchChat" type="button" class="small" title="${escapeHtml(strings.btnSwitchChatTitle)}">${escapeHtml(strings.btnSwitchChat)}</button>
      </div>
    </div>

    <div id="runHeader" class="header hidden">
      <div class="header-main">
        <div class="title-row">
          <span id="statusBadge" class="status-badge running" role="status"><span class="dot" aria-hidden="true"></span><span id="statusText">${escapeHtml(strings.loading)}</span></span>
          <span id="taskTitle" class="title"></span>
        </div>
        <div class="subtitle">
          <span id="subRunId" class="sub-run-id"></span>
          <span id="subCwd" class="sub-cwd hidden"></span>
        </div>
      </div>
      <div class="header-bottom">
        <div id="metrics" class="metrics"></div>
        <div class="actions">
          <button id="btnBrief" type="button" class="hidden" title="${escapeHtml(strings.btnBriefTitle)}">${escapeHtml(strings.btnBrief)}</button>
          <button id="btnResponse" type="button" class="hidden" title="${escapeHtml(strings.btnResponseTitle)}">${escapeHtml(strings.btnResponse)}</button>
          <button id="btnChanges" type="button" class="hidden" title="${escapeHtml(strings.btnChangesTitle)}">${escapeHtml(strings.btnChanges)}</button>
          <button id="btnKeepAll" type="button" class="hidden" title="${escapeHtml(strings.btnKeepAllTitle)}">${escapeHtml(strings.btnKeepAll)}</button>
          <button id="btnUndoAll" type="button" class="hidden danger" title="${escapeHtml(strings.btnUndoAllTitle)}">${escapeHtml(strings.btnUndoAll)}</button>
          <button id="btnRestoreKept" type="button" class="hidden" title="${escapeHtml(strings.btnRestoreKeptTitle)}">${escapeHtml(strings.btnRestoreKept)}</button>
          <button id="btnDir" type="button" title="${escapeHtml(strings.btnDirTitle)}">${escapeHtml(strings.btnDir)}</button>
          <button id="btnCancel" type="button" class="hidden danger" title="${escapeHtml(strings.btnCancelTitle)}">${escapeHtml(strings.btnCancel)}</button>
        </div>
      </div>
    </div>

    <div id="warningsBar" class="warnings hidden" role="alert"></div>

    <details id="changesDrawer" class="changes-drawer hidden">
      <summary id="changesDrawerSummary"></summary>
      <div id="changesDrawerList" class="changes-list"></div>
    </details>

    <div id="toolbar" class="toolbar hidden">
      <div class="filters" id="filterGroup">
        <button type="button" class="filter-btn active" data-filter="all" aria-pressed="true">${escapeHtml(strings.filterAll)} <span id="cntAll">0</span></button>
        <button type="button" class="filter-btn" data-filter="tools" aria-pressed="false">${escapeHtml(strings.filterTools)} <span id="cntTools">0</span></button>
        <button type="button" class="filter-btn" data-filter="thinking" aria-pressed="false">${escapeHtml(strings.filterThinking)} <span id="cntThinking">0</span></button>
        <button type="button" class="filter-btn" data-filter="errors" aria-pressed="false">${escapeHtml(strings.filterErrors)} <span id="cntErrors">0</span></button>
      </div>
      <div>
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

    <div id="chatEmptyWrap" class="chat-empty-wrap">
      <div id="chatEmptyCard" class="chat-empty-card">
        <div id="chatEmptyTitle" class="chat-empty-title">${escapeHtml(strings.loading)}</div>
        <div id="chatEmptyBody" class="chat-empty-body"></div>
        <div id="chatEmptyHint" class="chat-empty-hint hidden"></div>
        <div class="chat-empty-actions">
          <button type="button" id="btnEmptyRunTask" class="primary hidden">${escapeHtml(strings.btnRunTask)}</button>
          <button type="button" id="btnEmptySwitchChat">${escapeHtml(strings.btnSwitchChat)}</button>
          <button type="button" id="btnEmptyOutput">${escapeHtml(strings.btnOutput)}</button>
          <button type="button" id="btnEmptyCheckSetup" class="hidden">${escapeHtml(strings.btnCheckSetup)}</button>
        </div>
      </div>
    </div>

    <div id="timelineWrap" class="timeline-wrap hidden">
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
          <button type="button" id="btnDoneKeepAll" class="hidden" title="${escapeHtml(strings.btnKeepAllTitle)}">${escapeHtml(strings.btnKeepAll)}</button>
          <button type="button" id="btnDoneUndoAll" class="hidden danger" title="${escapeHtml(strings.btnUndoAllTitle)}">${escapeHtml(strings.btnUndoAll)}</button>
          <button type="button" id="btnDoneRestoreKept" class="hidden" title="${escapeHtml(strings.btnRestoreKeptTitle)}">${escapeHtml(strings.btnRestoreKept)}</button>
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
        generation: 0,
        chat: null,
        meta: null,
        items: [],
        filter: 'all',
        autoScroll: true,
        userPaused: false,
        domCap: INITIAL_DOM_CAP,
      };

      const elChatModePill = document.getElementById('chatModePill');
      const elChatLabel = document.getElementById('chatLabel');
      const elChatSplitNote = document.getElementById('chatSplitNote');
      const elRunSelect = document.getElementById('runSelect');
      const btnFollowActive = document.getElementById('btnFollowActive');
      const btnTerminalTop = document.getElementById('btnTerminalTop');
      const btnSwitchChat = document.getElementById('btnSwitchChat');

      const elRunHeader = document.getElementById('runHeader');
      const elStatusBadge = document.getElementById('statusBadge');
      const elStatusText = document.getElementById('statusText');
      const elTaskTitle = document.getElementById('taskTitle');
      const elSubRunId = document.getElementById('subRunId');
      const elSubCwd = document.getElementById('subCwd');
      const elMetrics = document.getElementById('metrics');
      const elWarnings = document.getElementById('warningsBar');
      const elChangesDrawer = document.getElementById('changesDrawer');
      const elChangesDrawerSummary = document.getElementById('changesDrawerSummary');
      const elChangesDrawerList = document.getElementById('changesDrawerList');
      const elToolbar = document.getElementById('toolbar');
      const elHeartbeatBar = document.getElementById('heartbeatBar');
      const elHbText = document.getElementById('hbText');
      const elHbMeta = document.getElementById('hbMeta');

      const elChatEmptyWrap = document.getElementById('chatEmptyWrap');
      const elChatEmptyCard = document.getElementById('chatEmptyCard');
      const elChatEmptyTitle = document.getElementById('chatEmptyTitle');
      const elChatEmptyBody = document.getElementById('chatEmptyBody');
      const elChatEmptyHint = document.getElementById('chatEmptyHint');
      const btnEmptyRunTask = document.getElementById('btnEmptyRunTask');
      const btnEmptySwitchChat = document.getElementById('btnEmptySwitchChat');
      const btnEmptyOutput = document.getElementById('btnEmptyOutput');
      const btnEmptyCheckSetup = document.getElementById('btnEmptyCheckSetup');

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
      const btnKeepAll = document.getElementById('btnKeepAll');
      const btnUndoAll = document.getElementById('btnUndoAll');
      const btnRestoreKept = document.getElementById('btnRestoreKept');
      const btnDir = document.getElementById('btnDir');
      const btnCancel = document.getElementById('btnCancel');
      const btnDoneResponse = document.getElementById('btnDoneResponse');
      const btnDoneChanges = document.getElementById('btnDoneChanges');
      const btnDoneKeepAll = document.getElementById('btnDoneKeepAll');
      const btnDoneUndoAll = document.getElementById('btnDoneUndoAll');
      const btnDoneRestoreKept = document.getElementById('btnDoneRestoreKept');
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

      function postRunAction(type, extra) {
        if (!state.meta) return;
        vscode.postMessage(Object.assign({
          type,
          generation: state.generation,
          runId: state.meta.runId,
        }, extra || {}));
      }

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

      function renderChatBanner() {
        const c = state.chat;
        if (!c) return;
        const isPinned = c.followMode === 'pinned';
        elChatModePill.textContent = isPinned ? STR.pinnedChat : STR.followingActive;
        elChatModePill.classList.toggle('pinned', isPinned);
        btnFollowActive.classList.toggle('hidden', !isPinned);
        elChatLabel.textContent = c.chatLabel || '';
        elChatLabel.title = c.chatLabel || '';

        if (c.splitPaneNote) {
          elChatSplitNote.textContent = c.splitPaneNote;
          elChatSplitNote.classList.remove('hidden');
        } else {
          elChatSplitNote.textContent = '';
          elChatSplitNote.classList.add('hidden');
        }

        if (Array.isArray(c.runs) && c.runs.length > 1) {
          elRunSelect.classList.remove('hidden');
          const sig = c.runs.map(r => r.runId + ':' + r.label + ':' + (r.selected ? 1 : 0)).join('|');
          if (elRunSelect.dataset.sig !== sig) {
            elRunSelect.dataset.sig = sig;
            elRunSelect.textContent = '';
            for (const r of c.runs) {
              const opt = document.createElement('option');
              opt.value = r.runId;
              opt.textContent = r.label;
              opt.selected = Boolean(r.selected);
              elRunSelect.appendChild(opt);
            }
          }
        } else {
          elRunSelect.classList.add('hidden');
          elRunSelect.dataset.sig = '';
        }

        const hasRun = Boolean(state.meta);
        elRunHeader.classList.toggle('hidden', !hasRun);
        elToolbar.classList.toggle('hidden', !hasRun);
        elWrap.classList.toggle('hidden', !hasRun);
        elChatEmptyWrap.classList.toggle('hidden', hasRun);
        if (!hasRun) {
          elWarnings.classList.add('hidden');
          elChangesDrawer.classList.add('hidden');
          elChangesDrawerList.dataset.sig = '';
          elHeartbeatBar.classList.add('hidden');
          elJumpBottom.classList.add('hidden');
          elChatEmptyCard.classList.toggle('warn', c.emptyKind === 'ambiguous-live' || c.emptyKind === 'unavailable');
          elChatEmptyTitle.textContent = c.emptyTitle || '';
          elChatEmptyBody.textContent = c.emptyBody || '';
          if (c.emptyHint) {
            elChatEmptyHint.textContent = c.emptyHint;
            elChatEmptyHint.classList.remove('hidden');
          } else {
            elChatEmptyHint.textContent = '';
            elChatEmptyHint.classList.add('hidden');
          }
          btnEmptyRunTask.classList.toggle('hidden', c.emptyKind !== 'no-run');
          btnEmptyCheckSetup.classList.toggle('hidden', c.emptyKind !== 'unavailable');
        }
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
          link.addEventListener('click', () => postRunAction('openFile', { rawPath: item.filePath }));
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
        elSubRunId.title = fmt(STR.fullRunIdTooltip, m.runId) + (m.runDir ? '\\n' + m.runDir : '');
        if (m.cwd) {
          elSubCwd.textContent = m.cwd;
          elSubCwd.title = m.cwd + (m.originCwd ? '\\n' + fmt(STR.submittedFrom, m.originCwd) : '');
          elSubCwd.classList.remove('hidden');
        } else {
          elSubCwd.textContent = '';
          elSubCwd.classList.add('hidden');
        }

        btnBrief.classList.toggle('hidden', !m.hasBrief);
        btnResponse.classList.toggle('hidden', !m.hasResponse);
        const cr = m.changeReview;
        const unacceptedCount = cr ? cr.unacceptedCount : (m.changeCounts ? m.changeCounts.total : 0);
        const acceptedCount = cr ? cr.acceptedCount : 0;
        const canKeepAll = Boolean(cr && cr.unacceptedCount > 0);
        const canUndoAll = Boolean(!m.alive && cr && cr.unacceptedCount > 0);
        const canRestoreKept = Boolean(cr && cr.acceptedCount > 0);

        btnChanges.classList.toggle('hidden', !m.hasChanges);
        btnKeepAll.classList.toggle('hidden', !canKeepAll);
        btnUndoAll.classList.toggle('hidden', !canUndoAll);
        btnRestoreKept.classList.toggle('hidden', !(canRestoreKept && unacceptedCount === 0));
        btnRestoreKept.textContent = fmt(STR.btnRestoreKept, acceptedCount);
        btnCancel.classList.toggle('hidden', !m.canCancel);
        btnChanges.textContent = unacceptedCount > 0
          ? fmt(STR.btnChangesCount, unacceptedCount)
          : STR.btnChanges;

        if (cr && Array.isArray(cr.files) && cr.files.length > 0) {
          elChangesDrawer.classList.remove('hidden');
          elChangesDrawerSummary.textContent = cr.unacceptedCount > 0
            ? fmt(STR.changedFilesSummary, cr.unacceptedCount, cr.acceptedCount)
            : fmt(STR.changedFilesAllKept, cr.acceptedCount);
          const listSig = m.runId + '|' + (m.alive ? '1' : '0') + '|' + cr.files.map(f => f.changeKind + ':' + (f.accepted ? 1 : 0) + ':' + f.relPath).join('|');
          if (elChangesDrawerList.dataset.sig !== listSig) {
            elChangesDrawerList.dataset.sig = listSig;
            elChangesDrawerList.textContent = '';
            const frag = document.createDocumentFragment();
            for (const f of cr.files) {
              const row = document.createElement('div');
              row.className = 'change-row';
              const left = document.createElement('div');
              left.className = 'change-row-left';
              const badge = document.createElement('span');
              badge.className = 'change-kind ' + f.changeKind;
              badge.textContent = f.changeKind === 'added' ? 'A' : f.changeKind === 'deleted' ? 'D' : 'M';
              left.appendChild(badge);

              const link = document.createElement('button');
              link.type = 'button';
              link.className = 'file-link change-path';
              link.textContent = f.relPath;
              link.title = fmt(STR.openFileDiffTitle, f.relPath);
              link.addEventListener('click', () => postRunAction('openFileDiff', { relPath: f.relPath }));
              left.appendChild(link);
              row.appendChild(left);

              const right = document.createElement('div');
              right.className = 'change-row-actions';
              if (f.accepted) {
                const kept = document.createElement('span');
                kept.className = 'kept-pill';
                kept.textContent = STR.keptBadge;
                right.appendChild(kept);
              } else {
                const bKeep = document.createElement('button');
                bKeep.type = 'button';
                bKeep.className = 'small';
                bKeep.textContent = STR.btnKeepFile;
                bKeep.addEventListener('click', () => postRunAction('keepFile', { relPath: f.relPath }));
                right.appendChild(bKeep);

                if (!m.alive) {
                  const bUndo = document.createElement('button');
                  bUndo.type = 'button';
                  bUndo.className = 'small danger';
                  bUndo.textContent = STR.btnUndoFile;
                  bUndo.addEventListener('click', () => postRunAction('undoFile', { relPath: f.relPath }));
                  right.appendChild(bUndo);
                }
              }
              row.appendChild(right);
              frag.appendChild(row);
            }
            if (cr.acceptedCount > 0 && cr.unacceptedCount > 0) {
              const restoreRow = document.createElement('div');
              restoreRow.className = 'change-row';
              const restoreBtn = document.createElement('button');
              restoreBtn.type = 'button';
              restoreBtn.className = 'small';
              restoreBtn.textContent = fmt(STR.btnRestoreKept, cr.acceptedCount);
              restoreBtn.title = STR.btnRestoreKeptTitle;
              restoreBtn.addEventListener('click', () => postRunAction('restoreKept'));
              restoreRow.appendChild(restoreBtn);
              frag.appendChild(restoreRow);
            }
            elChangesDrawerList.appendChild(frag);
          }
        } else {
          elChangesDrawer.classList.add('hidden');
          elChangesDrawerList.dataset.sig = '';
        }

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
          btnDoneKeepAll.classList.toggle('hidden', !canKeepAll);
          btnDoneUndoAll.classList.toggle('hidden', !canUndoAll);
          btnDoneRestoreKept.classList.toggle('hidden', !(canRestoreKept && unacceptedCount === 0));
          btnDoneRestoreKept.textContent = fmt(STR.btnRestoreKept, acceptedCount);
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

      function scrollToBottom() { elWrap.scrollTop = elWrap.scrollHeight; }

      function updateScrollUI() {
        elBtnAutoScroll.textContent = state.autoScroll ? STR.autoScrollOn : STR.autoScrollPaused;
        elBtnAutoScroll.classList.toggle('paused', !state.autoScroll);
        elBtnAutoScroll.setAttribute('aria-pressed', state.autoScroll ? 'true' : 'false');
        const nearBottom = elWrap.scrollHeight - elWrap.scrollTop - elWrap.clientHeight <= 48;
        elJumpBottom.classList.toggle('hidden', !state.meta || (state.autoScroll && nearBottom));
      }

      function renderTimelineFull() {
        if (!state.meta) return;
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
            ? (state.meta.alive ? STR.emptyWaiting : STR.emptyNoEvents)
            : STR.emptyNoMatch;
          elTimeline.appendChild(empty);
        } else {
          const frag = document.createDocumentFragment();
          for (const item of visible) frag.appendChild(createEventRow(item));
          elTimeline.appendChild(frag);
        }
        if (state.autoScroll) scrollToBottom();
        updateScrollUI();
      }

      function applyDelta(msg) {
        state.generation = typeof msg.generation === 'number' ? msg.generation : state.generation;
        state.chat = msg.chat || state.chat;
        state.meta = msg.meta;
        renderChatBanner();
        renderHeader();
        if (!state.meta) return;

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
          for (const it of added) state.items.push(it);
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
          if (state.autoScroll) scrollToBottom();
          updateScrollUI();
        }
      }

      elRunSelect.addEventListener('change', () => {
        if (!state.chat || !state.chat.chatKey || !elRunSelect.value) return;
        vscode.postMessage({ type: 'selectRun', chatKey: state.chat.chatKey, runId: elRunSelect.value });
      });
      btnFollowActive.addEventListener('click', () => vscode.postMessage({ type: 'followActiveChat' }));
      btnTerminalTop.addEventListener('click', () => vscode.postMessage({ type: 'openTerminal' }));
      btnSwitchChat.addEventListener('click', () => vscode.postMessage({ type: 'switchChat' }));
      btnEmptySwitchChat.addEventListener('click', () => vscode.postMessage({ type: 'switchChat' }));
      btnEmptyOutput.addEventListener('click', () => vscode.postMessage({ type: 'openOutput' }));
      btnEmptyRunTask.addEventListener('click', () => vscode.postMessage({ type: 'runTask' }));
      btnEmptyCheckSetup.addEventListener('click', () => vscode.postMessage({ type: 'checkSetup' }));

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
        if (state.autoScroll) scrollToBottom();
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
        if (!nearBottom && state.autoScroll) state.autoScroll = false;
        else if (nearBottom && !state.autoScroll && !state.userPaused) state.autoScroll = true;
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

      btnBrief.addEventListener('click', () => postRunAction('openBrief'));
      btnDoneBrief.addEventListener('click', () => postRunAction('openBrief'));
      btnResponse.addEventListener('click', () => postRunAction('openResponse'));
      btnDoneResponse.addEventListener('click', () => postRunAction('openResponse'));
      btnChanges.addEventListener('click', () => postRunAction('openChanges'));
      btnDoneChanges.addEventListener('click', () => postRunAction('openChanges'));
      btnKeepAll.addEventListener('click', () => postRunAction('keepAll'));
      btnDoneKeepAll.addEventListener('click', () => postRunAction('keepAll'));
      btnUndoAll.addEventListener('click', () => postRunAction('undoAll'));
      btnDoneUndoAll.addEventListener('click', () => postRunAction('undoAll'));
      btnRestoreKept.addEventListener('click', () => postRunAction('restoreKept'));
      btnDoneRestoreKept.addEventListener('click', () => postRunAction('restoreKept'));
      btnDir.addEventListener('click', () => postRunAction('openRunDir'));
      btnCancel.addEventListener('click', () => postRunAction('cancelRun'));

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
            if (el) el.textContent = formatDurationLocal(Math.max(0, Date.now() / 1000 - cur.startedEpoch));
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
          const prevRunId = state.meta ? state.meta.runId : null;
          const nextRunId = msg.meta ? msg.meta.runId : null;
          const runChanged = prevRunId !== nextRunId;
          state.generation = typeof msg.generation === 'number' ? msg.generation : state.generation;
          state.chat = msg.chat || null;
          state.meta = msg.meta || null;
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
          renderChatBanner();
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
