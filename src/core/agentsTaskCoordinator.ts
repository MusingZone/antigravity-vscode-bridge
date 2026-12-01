import { ParsedRun } from './runParser';
import {
  AgentChatRecord,
  AgentHostCatalogSnapshot,
  AgentsWorkspaceStateSnapshot,
  findMatchingCatalogChat,
  lookupActiveChatForSession,
  normalizeChatUriKey,
} from './agentsChatState';
import {
  AssociatedRunEntry,
  ChatRunAssociationIndex,
  selectRunForChat,
} from './chatRunAssociation';
import {
  isPathEqualOrInside,
  normalizePathForComparison,
  NormalizePathOptions,
} from './workspaceOwnership';

export type AgentsActiveChatTarget =
  | {
      kind: 'chat';
      chatKey: string;
      sessionUri: string;
      chatUri: string;
      title: string | null;
      sdkSessionId: string | null;
      workingDirectories: string[];
      source: 'recency' | 'grid' | 'pinned';
    }
  | {
      kind: 'new-chat';
      reason: 'grid_empty_slot' | 'workspace_mismatch' | 'new_chat_action';
    }
  | {
      kind: 'none';
    }
  | {
      kind: 'unavailable';
      reason: string;
    };

export interface AgentsTaskSnapshot {
  generation: number;
  followMode: 'auto' | 'pinned';
  target: AgentsActiveChatTarget;
  /** Runs verified to belong ONLY to `target` (always empty for new-chat / none / unavailable). */
  chatRuns: AssociatedRunEntry[];
  /** Currently selected run for `target` (never from another chat). */
  selectedRun: AssociatedRunEntry | null;
  /** True when this chat currently has contended/ambiguous unnamed live launches. */
  hasAmbiguousLiveLaunch: boolean;
  /** Open pane count from `gridState` when available (> 1 indicates split chat panes). */
  openPaneCount: number;
  /** True if the panel should be re-opened after a VS Code working-set swap or auto-open trigger. */
  shouldOpenOrRevealPanel: boolean;
  /** True when auto-open should preserve focus on the chat composer. */
  preserveFocusOnOpen: boolean;
  /** True when the effective target chat or selected run changed since the last reconcile. */
  targetChanged: boolean;
  selectedRunChanged: boolean;
}

export interface ReconcileAgentsInput {
  workspaceState: AgentsWorkspaceStateSnapshot;
  catalog: AgentHostCatalogSnapshot;
  association: ChatRunAssociationIndex;
  currentWorkspaceFolders: readonly string[];
  newlyStartedRuns?: readonly ParsedRun[];
  autoOpen?: boolean;
  nowMs?: number;
  pathOptions?: NormalizePathOptions;
}

export interface AgentsCoordinatorOptions {
  /** Window (ms) after panel dispose during which a chat switch proves a VS Code working-set swap. */
  disposeConfirmWindowMs?: number;
}

const DEFAULT_DISPOSE_CONFIRM_WINDOW_MS = 600;

function targetIdentityKey(target: AgentsActiveChatTarget): string {
  if (target.kind === 'chat') {
    return `chat:${target.chatKey}`;
  }
  if (target.kind === 'new-chat') {
    return 'new-chat';
  }
  if (target.kind === 'unavailable') {
    return `unavailable:${target.reason}`;
  }
  return 'none';
}

function recencyHeadSignature(ws: AgentsWorkspaceStateSnapshot): string {
  const head = ws.recencyHistory[0];
  if (!head) {
    return '';
  }
  return `${normalizeChatUriKey(head.sessionUri)}|${normalizeChatUriKey(head.chatUri)}`;
}

function gridActiveSignature(ws: AgentsWorkspaceStateSnapshot): string {
  const g = ws.gridState;
  if (!g) {
    return '';
  }
  return `${g.activeSlotId ?? ''}|${g.activeIsNewChat ? '1' : '0'}|${normalizeChatUriKey(g.activeSessionUri)}|${normalizeChatUriKey(g.activeChatUri)}`;
}

function normalizeFolderSet(folders: readonly string[], pathOptions?: NormalizePathOptions): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of folders) {
    const n = normalizePathForComparison(f, pathOptions);
    if (n && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  out.sort();
  return out;
}

function areWorkspaceFoldersCompatibleWithChat(
  currentFolders: readonly string[],
  chat: AgentChatRecord | undefined,
  pathOptions?: NormalizePathOptions,
): boolean {
  if (!chat) {
    return true;
  }
  const chatDirs = normalizeFolderSet(chat.workingDirectories, pathOptions);
  const curDirs = normalizeFolderSet(currentFolders, pathOptions);
  // Transient synthetic chat synthesized from `state.vscdb` before `agent-host.db` flushes
  // has unknown workingDirectories — never treat it as a workspace mismatch.
  if (chat.isSynthetic && chatDirs.length === 0 && chat.scratchFolders.length === 0) {
    return true;
  }
  // If the chat has no recorded workingDirectories (workspaceless or legacy), only mismatch if
  // the current window mounted a non-scratch workspace folder explicitly.
  if (chatDirs.length === 0) {
    if (curDirs.length === 0) {
      return true;
    }
    const scratchNorm = normalizeFolderSet(chat.scratchFolders, pathOptions);
    if (scratchNorm.length > 0) {
      return curDirs.every(cd => scratchNorm.some(sd => isPathEqualOrInside(cd, sd, pathOptions)));
    }
    return false;
  }
  // Chat has known workingDirectories: if current folders became empty (e.g. switched to
  // workspaceless new chat) or point to a totally different directory, it's a mismatch.
  if (curDirs.length === 0) {
    return false;
  }
  return curDirs.some(cd =>
    chatDirs.some(wd => cd === wd || isPathEqualOrInside(cd, wd, pathOptions) || isPathEqualOrInside(wd, cd, pathOptions)),
  );
}

/**
 * Pure, deterministic coordinator for the VS Code Agents Window per-chat Gemini task experience.
 *
 * Manages:
 * - Active chat tracking (`recencyHistory`, `gridState`, workspace-mismatch new-chat detection, manual pin)
 * - Per-chat run selection (live-first, deterministic multi-run switcher, zero cross-chat bleed)
 * - Panel survival across VS Code's `ose._applyWorkingSet` editor swaps without fighting manual user closes
 * - Monotonic generation numbers to prevent stale async races during rapid chat switches
 */
export class AgentsTaskCoordinator {
  private readonly disposeConfirmWindowMs: number;
  private generation = 0;
  private followMode: 'auto' | 'pinned' = 'auto';
  private pinnedChatKey: string | null = null;
  private manualNewChatOverride = false;
  private lastRecencyHeadSig: string | null = null;
  private lastGridActiveSig: string | null = null;
  private lastWorkspaceFoldersSig: string | null = null;
  private workspaceMismatchNewChat = false;
  private gridEmptyNewChat = false;
  private preferGridActivePane = false;
  private justResumedAutoFollow = false;

  private lastTarget: AgentsActiveChatTarget = { kind: 'none' };
  private lastSelectedRunId: string | null = null;

  /** Per-chat manual run selection (strictly keyed by `chatKey`, never shared across chats). */
  private readonly selectedRunIdByChat = new Map<string, string>();
  /** Known live run IDs per chat so a brand-new live run in the active chat supersedes an older manual selection. */
  private readonly observedLiveRunIdsByChat = new Map<string, Set<string>>();

  /** Tracks whether the user wants the Agents Task View open across chat switches. */
  private userWantedPanelOpen = false;
  private panelCurrentlyOpen = false;
  private pendingDispose: { atMs: number; targetKey: string } | null = null;

  constructor(options?: AgentsCoordinatorOptions) {
    this.disposeConfirmWindowMs = options?.disposeConfirmWindowMs ?? DEFAULT_DISPOSE_CONFIRM_WINDOW_MS;
  }

  public getGeneration(): number {
    return this.generation;
  }

  public getFollowMode(): 'auto' | 'pinned' {
    return this.followMode;
  }

  public getPinnedChatKey(): string | null {
    return this.pinnedChatKey;
  }

  public isUserWantingPanelOpen(): boolean {
    return this.userWantedPanelOpen;
  }

  public getLastTarget(): AgentsActiveChatTarget {
    return this.lastTarget;
  }

  public onPanelOpened(): void {
    this.userWantedPanelOpen = true;
    this.panelCurrentlyOpen = true;
    this.pendingDispose = null;
  }

  public onPanelDisposed(nowMs: number): void {
    this.panelCurrentlyOpen = false;
    if (!this.userWantedPanelOpen) {
      this.pendingDispose = null;
      return;
    }
    this.pendingDispose = {
      atMs: nowMs,
      targetKey: targetIdentityKey(this.lastTarget),
    };
  }

  /**
   * Called after `disposeConfirmWindowMs` elapses following `onPanelDisposed`.
   * If no chat switch happened in that window, treat the close as an explicit user close.
   */
  public confirmPendingDispose(nowMs: number): boolean {
    if (!this.pendingDispose) {
      return false;
    }
    if (nowMs - this.pendingDispose.atMs < this.disposeConfirmWindowMs) {
      return false;
    }
    if (targetIdentityKey(this.lastTarget) === this.pendingDispose.targetKey) {
      this.userWantedPanelOpen = false;
      this.pendingDispose = null;
      return true;
    }
    this.pendingDispose = null;
    return false;
  }

  public pinChat(chatKey: string): void {
    const norm = normalizeChatUriKey(chatKey);
    if (!norm) {
      return;
    }
    this.followMode = 'pinned';
    this.pinnedChatKey = norm;
    this.manualNewChatOverride = false;
    this.workspaceMismatchNewChat = false;
    this.gridEmptyNewChat = false;
    this.preferGridActivePane = false;
    this.justResumedAutoFollow = false;
  }

  public followActiveChat(): void {
    this.followMode = 'auto';
    this.pinnedChatKey = null;
    this.manualNewChatOverride = false;
    this.workspaceMismatchNewChat = false;
    this.gridEmptyNewChat = false;
    this.preferGridActivePane = false;
    this.justResumedAutoFollow = true;
  }

  /**
   * Explicitly marks the active view as a New Chat (e.g. triggered from the
   * `chat/input/status` composer action when VS Code's `isNewChatSession` context key is true).
   * Automatically clears as soon as `recencyHistory[0]` changes (sending a message or switching chats).
   */
  public markNewChatActive(): void {
    this.followMode = 'auto';
    this.pinnedChatKey = null;
    this.manualNewChatOverride = true;
    this.workspaceMismatchNewChat = false;
    this.gridEmptyNewChat = false;
    this.preferGridActivePane = false;
    this.justResumedAutoFollow = false;
  }

  /**
   * Explicitly selects a specific run inside a specific chat (from the multi-run switcher).
   * Ignored unless `chatKey` matches the run's owning chat.
   */
  public selectRunInChat(chatKey: string, runId: string): void {
    const normKey = normalizeChatUriKey(chatKey);
    if (!normKey || !runId) {
      return;
    }
    this.selectedRunIdByChat.set(normKey, runId);
  }

  public clearManualRunSelection(chatKey: string): void {
    this.selectedRunIdByChat.delete(normalizeChatUriKey(chatKey));
  }

  private resolveChatRecord(
    catalog: AgentHostCatalogSnapshot,
    sessionUri: string,
    chatUri: string | null,
    activeChatBySession: ReadonlyMap<string, string>,
  ): { chatKey: string; sessionUri: string; chatUri: string; record?: AgentChatRecord } {
    const found = findMatchingCatalogChat(catalog.chats, sessionUri, chatUri, activeChatBySession);
    if (found) {
      return {
        chatKey: found.chatKey,
        sessionUri: found.ownerSessionUri,
        chatUri: found.chatUri,
        record: found,
      };
    }

    const preferredChatUri = chatUri || lookupActiveChatForSession(activeChatBySession, sessionUri) || null;
    if (preferredChatUri) {
      return {
        chatKey: normalizeChatUriKey(preferredChatUri),
        sessionUri,
        chatUri: preferredChatUri,
      };
    }

    return {
      chatKey: normalizeChatUriKey(sessionUri),
      sessionUri,
      chatUri: sessionUri,
    };
  }

  private resolveTarget(input: ReconcileAgentsInput): AgentsActiveChatTarget {
    const { workspaceState, catalog, currentWorkspaceFolders, pathOptions } = input;

    const hasWorkspaceState = workspaceState.status === 'ok';
    const curRecencySig = hasWorkspaceState ? recencyHeadSignature(workspaceState) : null;
    const curGridSig = hasWorkspaceState ? gridActiveSignature(workspaceState) : null;
    const curFoldersSig = normalizeFolderSet(currentWorkspaceFolders, pathOptions).join('|');

    const isInitialObservation = this.lastRecencyHeadSig === null;
    const recencyChanged =
      hasWorkspaceState && !isInitialObservation && curRecencySig !== this.lastRecencyHeadSig;
    const gridChanged =
      hasWorkspaceState && !isInitialObservation && curGridSig !== this.lastGridActiveSig;
    const foldersChanged =
      this.lastWorkspaceFoldersSig !== null && curFoldersSig !== this.lastWorkspaceFoldersSig;

    // Always keep observed workspace signatures up to date — even in pinned mode — so
    // switching back to `auto` never fires stale change edges.
    if (hasWorkspaceState) {
      this.lastRecencyHeadSig = curRecencySig;
      this.lastGridActiveSig = curGridSig;
    }
    this.lastWorkspaceFoldersSig = curFoldersSig;

    // 1. Pinned mode always tracks the explicitly chosen chat cleanly
    if (this.followMode === 'pinned' && this.pinnedChatKey) {
      const found =
        catalog.chats.find(c => c.chatKey === this.pinnedChatKey) ??
        findMatchingCatalogChat(catalog.chats, this.pinnedChatKey, this.pinnedChatKey);
      if (found) {
        return {
          kind: 'chat',
          chatKey: found.chatKey,
          sessionUri: found.ownerSessionUri,
          chatUri: found.chatUri,
          title: found.title,
          sdkSessionId: found.sdkSessionId,
          workingDirectories: found.workingDirectories,
          source: 'pinned',
        };
      }
      return {
        kind: 'chat',
        chatKey: this.pinnedChatKey,
        sessionUri: this.pinnedChatKey,
        chatUri: this.pinnedChatKey,
        title: null,
        sdkSessionId: null,
        workingDirectories: [],
        source: 'pinned',
      };
    }

    // 2. Check workspace state availability
    if (!hasWorkspaceState) {
      return {
        kind: 'unavailable',
        reason: workspaceState.error || `Agents Window state unavailable (${workspaceState.status})`,
      };
    }

    const treatAsFreshObservation = isInitialObservation || this.justResumedAutoFollow;
    this.justResumedAutoFollow = false;

    const activeIsNewChat = Boolean(workspaceState.gridState?.activeIsNewChat);
    const gridActiveSessionUri = workspaceState.gridState?.activeSessionUri ?? null;
    const gridActiveChatUri = workspaceState.gridState?.activeChatUri ?? null;

    if (recencyChanged) {
      // User opened/switched to a real session/chat or sent the first message in a new chat
      this.manualNewChatOverride = false;
      this.workspaceMismatchNewChat = false;
      this.gridEmptyNewChat = false;
      this.preferGridActivePane = false;
    } else if (gridChanged) {
      if (activeIsNewChat) {
        // User switched to an empty New Chat slot in gridState — sticky across subsequent polls
        // until recencyHistory updates or gridState leaves the empty slot.
        this.manualNewChatOverride = false;
        this.workspaceMismatchNewChat = false;
        this.gridEmptyNewChat = true;
        this.preferGridActivePane = false;
      } else if (gridActiveSessionUri) {
        // User focused a different split-grid pane without recencyHistory changing — sticky
        // across subsequent polls until recencyHistory or gridState changes again.
        this.manualNewChatOverride = false;
        this.workspaceMismatchNewChat = false;
        this.gridEmptyNewChat = false;
        this.preferGridActivePane = true;
      } else {
        this.gridEmptyNewChat = false;
        this.preferGridActivePane = false;
      }
    }

    if (treatAsFreshObservation && activeIsNewChat) {
      this.gridEmptyNewChat = true;
      this.workspaceMismatchNewChat = false;
      this.preferGridActivePane = false;
    }

    if (!activeIsNewChat) {
      this.gridEmptyNewChat = false;
    }

    if (this.manualNewChatOverride) {
      return { kind: 'new-chat', reason: 'new_chat_action' };
    }

    // Sticky empty New Chat guard: never snap back to recencyHistory[0] on subsequent poll ticks
    // while gridState still reports an empty New Chat slot and no newer recency change happened.
    if (this.gridEmptyNewChat && activeIsNewChat) {
      return { kind: 'new-chat', reason: 'grid_empty_slot' };
    }

    const resolveWithWorkspaceGuard = (
      sessionUri: string,
      chatUri: string | null,
      source: 'recency' | 'grid',
    ): AgentsActiveChatTarget => {
      const resolved = this.resolveChatRecord(
        catalog,
        sessionUri,
        chatUri,
        workspaceState.activeChatBySession,
      );

      // Workspace-mismatch guard: if workspaceFolders changed (e.g. switched from Chat A in Repo 1
      // to a New Chat in empty/Repo 2) WITHOUT recencyHistory or gridState changing, NEVER keep
      // displaying Chat A!
      if (!recencyChanged && !gridChanged && (foldersChanged || this.workspaceMismatchNewChat)) {
        const compatible = areWorkspaceFoldersCompatibleWithChat(
          currentWorkspaceFolders,
          resolved.record,
          pathOptions,
        );
        if (!compatible) {
          this.workspaceMismatchNewChat = true;
          return { kind: 'new-chat', reason: 'workspace_mismatch' };
        }
        this.workspaceMismatchNewChat = false;
      }

      return {
        kind: 'chat',
        chatKey: resolved.chatKey,
        sessionUri: resolved.sessionUri,
        chatUri: resolved.chatUri,
        title: resolved.record?.title ?? null,
        sdkSessionId: resolved.record?.sdkSessionId ?? null,
        workingDirectories: resolved.record?.workingDirectories ?? [],
        source,
      };
    };

    // Honor split-grid active pane focus when gridState updated more recently than recencyHistory
    if (this.preferGridActivePane && gridActiveSessionUri) {
      return resolveWithWorkspaceGuard(gridActiveSessionUri, gridActiveChatUri, 'grid');
    }

    const head = workspaceState.recencyHistory[0];
    if (head) {
      return resolveWithWorkspaceGuard(head.sessionUri, head.chatUri, 'recency');
    }

    if (gridActiveSessionUri) {
      return resolveWithWorkspaceGuard(gridActiveSessionUri, gridActiveChatUri, 'grid');
    }

    return { kind: 'none' };
  }

  public reconcile(input: ReconcileAgentsInput): AgentsTaskSnapshot {
    const nowMs = input.nowMs ?? Date.now();
    const prevTargetKey = targetIdentityKey(this.lastTarget);
    const prevSelectedRunId = this.lastSelectedRunId;

    const target = this.resolveTarget(input);
    const nextTargetKey = targetIdentityKey(target);
    const targetChanged = nextTargetKey !== prevTargetKey;

    if (targetChanged) {
      this.generation += 1;
    }

    // Resolve runs strictly isolated to `target`
    let chatRuns: AssociatedRunEntry[] = [];
    let selectedRun: AssociatedRunEntry | null = null;
    let hasAmbiguousLiveLaunch = false;
    let newlyStartedInTargetChat = false;

    if (target.kind === 'chat') {
      chatRuns = input.association.runsByChatKey.get(target.chatKey) ?? [];
      hasAmbiguousLiveLaunch = input.association.ambiguousChatKeys.has(target.chatKey);

      let seenLive = this.observedLiveRunIdsByChat.get(target.chatKey);
      if (!seenLive) {
        seenLive = new Set();
        this.observedLiveRunIdsByChat.set(target.chatKey, seenLive);
      }

      const newlyStartedIds = new Set((input.newlyStartedRuns ?? []).map(r => r.runId));
      let freshLiveRunId: string | null = null;
      for (const entry of chatRuns) {
        if (entry.run.alive) {
          if (!seenLive.has(entry.run.runId)) {
            seenLive.add(entry.run.runId);
            if (newlyStartedIds.has(entry.run.runId)) {
              newlyStartedInTargetChat = true;
              if (!freshLiveRunId) {
                freshLiveRunId = entry.run.runId;
              }
            }
          }
        }
      }

      // If a brand-new live run started in THIS chat, auto-follow it instead of staying on an old run
      if (freshLiveRunId) {
        this.selectedRunIdByChat.delete(target.chatKey);
      }

      const preferred = this.selectedRunIdByChat.get(target.chatKey) ?? null;
      selectedRun = selectRunForChat(chatRuns, preferred) ?? null;
      // Drop stale manual selection if that run no longer exists in this chat
      if (preferred && (!selectedRun || selectedRun.run.runId !== preferred)) {
        this.selectedRunIdByChat.delete(target.chatKey);
      }
    }

    const nextSelectedRunId = selectedRun?.run.runId ?? null;
    const selectedRunChanged = targetChanged || nextSelectedRunId !== prevSelectedRunId;
    if (!targetChanged && selectedRunChanged) {
      this.generation += 1;
    }

    this.lastTarget = target;
    this.lastSelectedRunId = nextSelectedRunId;

    // Panel survival across VS Code working-set swap & auto-open for active chat's new live run
    let shouldOpenOrRevealPanel = false;
    let preserveFocusOnOpen = true;

    if (this.pendingDispose) {
      if (targetChanged && nowMs - this.pendingDispose.atMs <= this.disposeConfirmWindowMs) {
        // Panel was closed by VS Code's `ose._applyWorkingSet` during chat switch -> re-open for new chat!
        this.pendingDispose = null;
        if (this.userWantedPanelOpen && !this.panelCurrentlyOpen) {
          shouldOpenOrRevealPanel = true;
          preserveFocusOnOpen = true;
        }
      } else if (nowMs - this.pendingDispose.atMs >= this.disposeConfirmWindowMs) {
        this.userWantedPanelOpen = false;
        this.pendingDispose = null;
      }
    } else if (this.userWantedPanelOpen && !this.panelCurrentlyOpen && targetChanged) {
      shouldOpenOrRevealPanel = true;
      preserveFocusOnOpen = true;
    }

    if (
      !shouldOpenOrRevealPanel &&
      input.autoOpen &&
      newlyStartedInTargetChat &&
      target.kind === 'chat' &&
      selectedRun?.run.alive &&
      !this.panelCurrentlyOpen
    ) {
      this.userWantedPanelOpen = true;
      shouldOpenOrRevealPanel = true;
      preserveFocusOnOpen = true;
    }

    return {
      generation: this.generation,
      followMode: this.followMode,
      target,
      chatRuns,
      selectedRun,
      hasAmbiguousLiveLaunch,
      openPaneCount: input.workspaceState.gridState?.openPaneCount ?? 0,
      shouldOpenOrRevealPanel,
      preserveFocusOnOpen,
      targetChanged,
      selectedRunChanged,
    };
  }
}
