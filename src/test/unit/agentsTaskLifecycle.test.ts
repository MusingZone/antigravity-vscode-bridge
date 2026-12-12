import assert from 'node:assert/strict';
import * as crypto from 'crypto';
import * as fs from 'fs';
import Module from 'node:module';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import { describe, it } from 'node:test';
import {
  AgentChatRecord,
  AgentHostCatalogSnapshot,
  AgentsWorkspaceStateSnapshot,
} from '../../core/agentsChatState';
import { AgentsTaskCoordinator } from '../../core/agentsTaskCoordinator';
import { buildChatRunAssociationIndex } from '../../core/chatRunAssociation';
import { ParsedRun } from '../../core/runParser';

const WIN_PATH_OPTS = { platform: 'win32' as const, homeDir: 'C:\\Users\\demo', env: {} };

function makeRun(id: string, overrides: Partial<ParsedRun> = {}): ParsedRun {
  return {
    runId: id,
    runDir: path.resolve(`C:\\Users\\demo\\AppData\\Local\\agy-run\\runs\\${id}`),
    source: 'wrapper',
    status: 'ok',
    alive: false,
    model: 'gemini-2.5-pro',
    requestedModel: 'gemini-2.5-pro',
    cwd: 'D:\\repos\\repo-a',
    originCwd: 'D:\\repos\\repo-a',
    originChatUri: null,
    originSessionUri: null,
    originChatId: null,
    briefFile: null,
    briefSha256: null,
    startedEpoch: 1796000000,
    startedAt: new Date(1796000000 * 1000).toISOString(),
    finishedAt: new Date(1796000030 * 1000).toISOString(),
    elapsedSeconds: 30,
    lastProgressLine: 'done status=ok',
    lastProgressKind: 'done',
    lastActivitySummary: null,
    warnings: [],
    hasCriticalWarning: false,
    summaryDetail: null,
    conversationId: `conv-${id}`,
    pid: 4000,
    childPid: 4001,
    lockFile: null,
    changeCounts: null,
    briefTitle: `Task ${id}`,
    hasBrief: true,
    hasResponse: true,
    hasChangesJson: false,
    ...overrides,
  };
}

function makeChat(id: string, overrides: Partial<AgentChatRecord> = {}): AgentChatRecord {
  const uri = overrides.chatUri ?? `agent-host-copilotcli:/${id}`;
  return {
    chatKey: uri.toLowerCase(),
    chatUri: uri,
    ownerSessionUri: overrides.ownerSessionUri ?? uri,
    originSessionUri: null,
    sdkSessionId: `sdk-${id}`,
    title: `Chat ${id}`,
    isDefault: true,
    chatOrder: 0,
    workingDirectories: ['D:\\repos\\repo-a'],
    scratchFolders: [],
    ownerSessionChatCount: 1,
    ...overrides,
  };
}

function makeWorkspaceState(
  recency: Array<{ sessionUri: string; chatUri?: string | null }>,
  gridOverride?: AgentsWorkspaceStateSnapshot['gridState'],
): AgentsWorkspaceStateSnapshot {
  return {
    status: 'ok',
    signature: JSON.stringify({ recency, gridOverride }),
    recencyHistory: recency.map(r => ({ sessionUri: r.sessionUri, chatUri: r.chatUri ?? null })),
    gridState: gridOverride ?? null,
    activeChatBySession: new Map(),
  };
}

describe('AgentsTaskCoordinator: switching, multi-run, new chat, working-set survival, and reload', () => {
  it('follows active chat switches across running, completed, empty, new-chat, and switching back', () => {
    const chatA = makeChat('chat-a', { workingDirectories: ['D:\\repos\\repo-a'] });
    const chatB = makeChat('chat-b', { workingDirectories: ['D:\\repos\\repo-a'] });
    const chatC = makeChat('chat-c', { workingDirectories: ['D:\\repos\\repo-a'] });

    const runA = makeRun('run-a-live', { alive: true, status: 'running', originChatUri: chatA.chatUri, startedEpoch: 200 });
    const runB = makeRun('run-b-done', { alive: false, status: 'ok', originChatUri: chatB.chatUri, startedEpoch: 150 });
    const catalog: AgentHostCatalogSnapshot = { status: 'ok', signature: 'c1', chats: [chatA, chatB, chatC] };
    const association = buildChatRunAssociationIndex([runA, runB], catalog.chats, new Map(), { pathOptions: WIN_PATH_OPTS });

    const coord = new AgentsTaskCoordinator({ disposeConfirmWindowMs: 500 });
    coord.onPanelOpened();

    // 1. Active chat A (running)
    const s1 = coord.reconcile({
      workspaceState: makeWorkspaceState([{ sessionUri: chatA.ownerSessionUri, chatUri: chatA.chatUri }]),
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 1000,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(s1.target.kind, 'chat');
    assert.equal(s1.selectedRun?.run.runId, 'run-a-live');

    // 2. Switch to chat B (completed)
    const s2 = coord.reconcile({
      workspaceState: makeWorkspaceState([
        { sessionUri: chatB.ownerSessionUri, chatUri: chatB.chatUri },
        { sessionUri: chatA.ownerSessionUri, chatUri: chatA.chatUri },
      ]),
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 2000,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(s2.target.kind, 'chat');
    assert.equal(s2.target.chatKey, chatB.chatKey);
    assert.equal(s2.selectedRun?.run.runId, 'run-b-done');
    assert.ok(s2.generation > s1.generation);

    // 3. Switch to chat C (no task) -> strictly empty, never shows B's run
    const s3 = coord.reconcile({
      workspaceState: makeWorkspaceState([
        { sessionUri: chatC.ownerSessionUri, chatUri: chatC.chatUri },
        { sessionUri: chatB.ownerSessionUri, chatUri: chatB.chatUri },
      ]),
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 3000,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(s3.target.kind, 'chat');
    assert.equal(s3.selectedRun, null);
    assert.deepEqual(s3.chatRuns, []);

    // 4. Switch to workspaceless New Chat (workspaceFolders becomes [] while recencyHistory stays on chat C/B)
    const s4 = coord.reconcile({
      workspaceState: makeWorkspaceState([
        { sessionUri: chatC.ownerSessionUri, chatUri: chatC.chatUri },
        { sessionUri: chatB.ownerSessionUri, chatUri: chatB.chatUri },
      ]),
      catalog,
      association,
      currentWorkspaceFolders: [],
      nowMs: 4000,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(s4.target.kind, 'new-chat');
    assert.equal(s4.selectedRun, null);

    // 5. Switch back to chat A -> live run immediately restored
    const s5 = coord.reconcile({
      workspaceState: makeWorkspaceState([
        { sessionUri: chatA.ownerSessionUri, chatUri: chatA.chatUri },
        { sessionUri: chatC.ownerSessionUri, chatUri: chatC.chatUri },
      ]),
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 5000,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(s5.target.kind, 'chat');
    assert.equal(s5.target.chatKey, chatA.chatKey);
    assert.equal(s5.selectedRun?.run.runId, 'run-a-live');
  });

  it('handles multiple runs per chat deterministically and auto-switches when a new live run starts in that chat', () => {
    const chatA = makeChat('chat-a');
    const chatB = makeChat('chat-b');
    const runOld = makeRun('run-a-1', { alive: false, originChatUri: chatA.chatUri, startedEpoch: 100 });
    const runNewer = makeRun('run-a-2', { alive: false, originChatUri: chatA.chatUri, startedEpoch: 200 });
    const catalog: AgentHostCatalogSnapshot = { status: 'ok', signature: 'c1', chats: [chatA, chatB] };

    const coord = new AgentsTaskCoordinator();
    const assoc1 = buildChatRunAssociationIndex([runOld, runNewer], catalog.chats, new Map(), { pathOptions: WIN_PATH_OPTS });
    const wsA = makeWorkspaceState([{ sessionUri: chatA.ownerSessionUri, chatUri: chatA.chatUri }]);

    // Default picks newest completed run
    const s1 = coord.reconcile({ workspaceState: wsA, catalog, association: assoc1, currentWorkspaceFolders: ['D:\\repos\\repo-a'], nowMs: 1000, pathOptions: WIN_PATH_OPTS });
    assert.equal(s1.selectedRun?.run.runId, 'run-a-2');

    // User manually selects older run in Chat A -> persists even across switching to Chat B and back
    coord.selectRunInChat(chatA.chatKey, 'run-a-1');
    const s2 = coord.reconcile({ workspaceState: wsA, catalog, association: assoc1, currentWorkspaceFolders: ['D:\\repos\\repo-a'], nowMs: 1100, pathOptions: WIN_PATH_OPTS });
    assert.equal(s2.selectedRun?.run.runId, 'run-a-1');

    // Switch to Chat B -> Chat A's manual selection NEVER leaks to Chat B
    const wsB = makeWorkspaceState([{ sessionUri: chatB.ownerSessionUri, chatUri: chatB.chatUri }]);
    const sB = coord.reconcile({ workspaceState: wsB, catalog, association: assoc1, currentWorkspaceFolders: ['D:\\repos\\repo-a'], nowMs: 1200, pathOptions: WIN_PATH_OPTS });
    assert.equal(sB.selectedRun, null);

    // Switch back to Chat A -> still inspecting run-a-1
    const sBack = coord.reconcile({ workspaceState: wsA, catalog, association: assoc1, currentWorkspaceFolders: ['D:\\repos\\repo-a'], nowMs: 1300, pathOptions: WIN_PATH_OPTS });
    assert.equal(sBack.selectedRun?.run.runId, 'run-a-1');

    // A brand-new live run starts in Chat A -> auto-follows the live run and triggers autoOpen
    const runLive = makeRun('run-a-3', { alive: true, status: 'running', originChatUri: chatA.chatUri, startedEpoch: 300 });
    const assoc2 = buildChatRunAssociationIndex([runOld, runNewer, runLive], catalog.chats, new Map(), { pathOptions: WIN_PATH_OPTS });
    const s3 = coord.reconcile({
      workspaceState: wsA,
      catalog,
      association: assoc2,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      newlyStartedRuns: [runLive],
      autoOpen: true,
      nowMs: 1400,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(s3.selectedRun?.run.runId, 'run-a-3');
    assert.equal(s3.shouldOpenOrRevealPanel, true);
    assert.equal(s3.preserveFocusOnOpen, true);
  });

  it('distinguishes VS Code working-set panel dispose on chat switch from explicit manual user close', () => {
    const chatA = makeChat('chat-a');
    const chatB = makeChat('chat-b');
    const catalog: AgentHostCatalogSnapshot = { status: 'ok', signature: 'c1', chats: [chatA, chatB] };
    const association = buildChatRunAssociationIndex([], catalog.chats, new Map());

    const coord = new AgentsTaskCoordinator({ disposeConfirmWindowMs: 500 });
    coord.onPanelOpened();
    const wsA = makeWorkspaceState([{ sessionUri: chatA.ownerSessionUri, chatUri: chatA.chatUri }]);
    const wsB = makeWorkspaceState([{ sessionUri: chatB.ownerSessionUri, chatUri: chatB.chatUri }]);

    coord.reconcile({ workspaceState: wsA, catalog, association, currentWorkspaceFolders: ['D:\\repos\\repo-a'], nowMs: 1000, pathOptions: WIN_PATH_OPTS });

    // Case 1: VS Code working-set swap disposes panel at t=2000ms, then state.vscdb flushes Chat B at t=2120ms -> MUST re-open
    coord.onPanelDisposed(2000);
    const afterSwap = coord.reconcile({ workspaceState: wsB, catalog, association, currentWorkspaceFolders: ['D:\\repos\\repo-a'], nowMs: 2120, pathOptions: WIN_PATH_OPTS });
    assert.equal(afterSwap.shouldOpenOrRevealPanel, true, 'must re-open panel after working-set chat switch');
    assert.equal(afterSwap.preserveFocusOnOpen, true);
    coord.onPanelOpened();

    // Case 2: User manually clicks X on Chat B at t=3000ms with NO chat switch -> confirmed closed at t=3600ms
    coord.onPanelDisposed(3000);
    assert.equal(coord.confirmPendingDispose(3200), false, 'must wait for confirm window');
    assert.equal(coord.confirmPendingDispose(3600), true, 'must confirm manual close after window');
    assert.equal(coord.isUserWantingPanelOpen(), false);

    // Subsequent chat switch back to Chat A must NOT forcibly re-open after manual close
    const afterManualCloseSwitch = coord.reconcile({ workspaceState: wsA, catalog, association, currentWorkspaceFolders: ['D:\\repos\\repo-a'], nowMs: 4000, pathOptions: WIN_PATH_OPTS });
    assert.equal(afterManualCloseSwitch.shouldOpenOrRevealPanel, false);
  });

  it('never auto-opens for a background chat run and honors reload on empty new-chat grid slot', () => {
    const chatA = makeChat('chat-a');
    const chatB = makeChat('chat-b');
    const runB = makeRun('run-bg-b', { alive: true, status: 'running', originChatUri: chatB.chatUri, startedEpoch: 300 });
    const catalog: AgentHostCatalogSnapshot = { status: 'ok', signature: 'c1', chats: [chatA, chatB] };
    const association = buildChatRunAssociationIndex([runB], catalog.chats, new Map());

    const coord = new AgentsTaskCoordinator();
    const s1 = coord.reconcile({
      workspaceState: makeWorkspaceState([{ sessionUri: chatA.ownerSessionUri, chatUri: chatA.chatUri }]),
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      newlyStartedRuns: [runB],
      autoOpen: true,
      nowMs: 1000,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(s1.selectedRun, null);
    assert.equal(s1.shouldOpenOrRevealPanel, false, 'background chat run must never auto-open in active chat A');

    // Reload on empty new-chat grid slot must start cleanly in new-chat state (never displaying recencyHistory[0])
    const reloadedCoord = new AgentsTaskCoordinator();
    const sReload = reloadedCoord.reconcile({
      workspaceState: makeWorkspaceState(
        [{ sessionUri: chatB.ownerSessionUri, chatUri: chatB.chatUri }],
        {
          activeSlotId: 'slot-new',
          activeSessionUri: null,
          activeChatUri: null,
          activeIsNewChat: true,
          openPaneCount: 1,
          slots: [{ id: 'slot-new', sessionUri: null, chatUri: null }],
        },
      ),
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 2000,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(sReload.target.kind, 'new-chat');
    assert.equal(sReload.selectedRun, null);
  });

  it('supports explicit pinChat / followActiveChat and surfaces unavailable state honestly', () => {
    const chatA = makeChat('chat-a');
    const chatB = makeChat('chat-b');
    const runB = makeRun('run-b', { originChatUri: chatB.chatUri });
    const catalog: AgentHostCatalogSnapshot = { status: 'ok', signature: 'c1', chats: [chatA, chatB] };
    const association = buildChatRunAssociationIndex([runB], catalog.chats, new Map());

    const coord = new AgentsTaskCoordinator();
    const unavailableWs: AgentsWorkspaceStateSnapshot = {
      status: 'missing',
      error: 'state.vscdb not found',
      signature: null,
      recencyHistory: [],
      gridState: null,
      activeChatBySession: new Map(),
    };
    const sUnavail = coord.reconcile({
      workspaceState: unavailableWs,
      catalog,
      association,
      currentWorkspaceFolders: [],
      nowMs: 1000,
    });
    assert.equal(sUnavail.target.kind, 'unavailable');
    assert.equal(sUnavail.selectedRun, null);

    // Pinning Chat B still works cleanly even when state.vscdb is unavailable!
    coord.pinChat(chatB.chatKey);
    const sPinned = coord.reconcile({
      workspaceState: unavailableWs,
      catalog,
      association,
      currentWorkspaceFolders: [],
      nowMs: 1100,
    });
    assert.equal(sPinned.followMode, 'pinned');
    assert.equal(sPinned.target.kind, 'chat');
    assert.equal(sPinned.selectedRun?.run.runId, 'run-b');

    coord.followActiveChat();
    const sBack = coord.reconcile({
      workspaceState: makeWorkspaceState([{ sessionUri: chatA.ownerSessionUri, chatUri: chatA.chatUri }]),
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 1200,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(sBack.followMode, 'auto');
    assert.equal(sBack.target.kind, 'chat');
    assert.equal(sBack.target.chatKey, chatA.chatKey);
    assert.equal(sBack.selectedRun, null);
  });

  it('keeps empty New Chat sticky across repeated polls, honors split-grid pane focus, and keeps signatures fresh while pinned', () => {
    const chatA = makeChat('chat-a', { workingDirectories: ['D:\\repos\\repo-a'] });
    const chatB = makeChat('chat-b', { workingDirectories: ['D:\\repos\\repo-a'] });
    const chatC = makeChat('chat-c', { workingDirectories: ['D:\\repos\\repo-c'] });
    const runA = makeRun('run-a-old', { alive: false, originChatUri: chatA.chatUri, startedEpoch: 100 });
    const runB = makeRun('run-b-live', { alive: true, status: 'running', originChatUri: chatB.chatUri, startedEpoch: 200 });
    const catalog: AgentHostCatalogSnapshot = { status: 'ok', signature: 'c1', chats: [chatA, chatB, chatC] };
    const association = buildChatRunAssociationIndex([runA, runB], catalog.chats, new Map(), { pathOptions: WIN_PATH_OPTS });

    const emptyNewChatWs = makeWorkspaceState(
      [{ sessionUri: chatB.ownerSessionUri, chatUri: chatB.chatUri }],
      {
        activeSlotId: 'slot-new',
        activeSessionUri: null,
        activeChatUri: null,
        activeIsNewChat: true,
        openPaneCount: 1,
        slots: [{ id: 'slot-new', sessionUri: null, chatUri: null }],
      },
    );

    // 1. Reload on empty New Chat: Tick 1 AND subsequent unchanged poll ticks MUST stay `new-chat` (no snap-back!)
    const coord = new AgentsTaskCoordinator();
    const tick1 = coord.reconcile({
      workspaceState: emptyNewChatWs,
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 1000,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(tick1.target.kind, 'new-chat');
    assert.equal(tick1.selectedRun, null);

    const tick2 = coord.reconcile({
      workspaceState: emptyNewChatWs,
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 1600,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(tick2.target.kind, 'new-chat', 'unchanged poll tick must NOT snap back to recencyHistory[0]');
    assert.equal(tick2.selectedRun, null);

    // 2. Sending a message or clicking Chat A updates recencyHistory[0] -> exits new-chat immediately even if gridState lags
    const sentWs = makeWorkspaceState(
      [
        { sessionUri: chatA.ownerSessionUri, chatUri: chatA.chatUri },
        { sessionUri: chatB.ownerSessionUri, chatUri: chatB.chatUri },
      ],
      emptyNewChatWs.gridState,
    );
    const tick3 = coord.reconcile({
      workspaceState: sentWs,
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 2200,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(tick3.target.kind, 'chat');
    assert.equal(tick3.selectedRun?.run.runId, 'run-a-old');

    // 3. Focusing a split-grid pane (gridChanged && !recencyChanged) selects that pane and stays sticky across polls
    const splitPaneBWs = makeWorkspaceState(
      [
        { sessionUri: chatA.ownerSessionUri, chatUri: chatA.chatUri },
        { sessionUri: chatB.ownerSessionUri, chatUri: chatB.chatUri },
      ],
      {
        activeSlotId: 'slot-b',
        activeSessionUri: chatB.ownerSessionUri,
        activeChatUri: chatB.chatUri,
        activeIsNewChat: false,
        openPaneCount: 2,
        slots: [
          { id: 'slot-a', sessionUri: chatA.ownerSessionUri, chatUri: chatA.chatUri },
          { id: 'slot-b', sessionUri: chatB.ownerSessionUri, chatUri: chatB.chatUri },
        ],
      },
    );
    const tick4 = coord.reconcile({
      workspaceState: splitPaneBWs,
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 3000,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(tick4.target.kind, 'chat');
    if (tick4.target.kind === 'chat') {
      assert.equal(tick4.target.source, 'grid');
      assert.equal(tick4.target.chatKey, chatB.chatKey);
    }
    assert.equal(tick4.selectedRun?.run.runId, 'run-b-live');

    const tick5 = coord.reconcile({
      workspaceState: splitPaneBWs,
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-a'],
      nowMs: 3600,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(tick5.target.kind, 'chat');
    assert.equal(tick5.selectedRun?.run.runId, 'run-b-live', 'focused split-grid pane must stay sticky across polls');

    // 4. Pinning Chat A while VS Code switches to Chat C in Repo C keeps signatures fresh on return to auto
    coord.pinChat(chatA.chatKey);
    const chatCWs = makeWorkspaceState([{ sessionUri: chatC.ownerSessionUri, chatUri: chatC.chatUri }]);
    const tickPinned = coord.reconcile({
      workspaceState: chatCWs,
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-c'],
      nowMs: 4200,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(tickPinned.followMode, 'pinned');
    assert.equal(tickPinned.selectedRun?.run.runId, 'run-a-old');

    coord.followActiveChat();
    const tickAutoBack = coord.reconcile({
      workspaceState: chatCWs,
      catalog,
      association,
      currentWorkspaceFolders: ['D:\\repos\\repo-c'],
      nowMs: 4800,
      pathOptions: WIN_PATH_OPTS,
    });
    assert.equal(tickAutoBack.followMode, 'auto');
    assert.equal(tickAutoBack.target.kind, 'chat');
    if (tickAutoBack.target.kind === 'chat') {
      assert.equal(tickAutoBack.target.chatKey, chatC.chatKey);
    }
    assert.equal(tickAutoBack.selectedRun, null);
  });
});

describe('AgentsTaskViewController & AgentsTaskTerminalController end-to-end (mocked vscode host)', () => {
  it('validates inline Webview JS syntax, enforces stale-action isolation on chat switch, and syncs Pseudoterminal cleanly', async () => {
    const postedMessages: Array<Record<string, unknown>> = [];
    const handlers: { onMessage: ((msg: unknown) => void) | null; onDispose: (() => void) | null } = {
      onMessage: null,
      onDispose: null,
    };
    let webviewHtml = '';
    const terminalChunks: string[] = [];
    let openedPty: { open(): void; close(): void } | null = null;

    class FakeEventEmitter<T> {
      private listeners: Array<(e: T) => void> = [];
      public readonly event = (listener: (e: T) => void) => {
        this.listeners.push(listener);
        return { dispose: () => undefined };
      };
      public fire(data: T): void {
        for (const l of this.listeners) l(data);
      }
      public dispose(): void {
        this.listeners = [];
      }
    }

    const fakeVscode = {
      ViewColumn: { Beside: -2 },
      ThemeIcon: class { constructor(public readonly id: string) {} },
      EventEmitter: FakeEventEmitter,
      l10n: {
        t: (msg: string, ...args: unknown[]) =>
          msg.replace(/\{(\d+)\}/g, (_m, i) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : _m)),
      },
      window: {
        createWebviewPanel: (_vt: string, title: string) => ({
          title,
          viewColumn: -2,
          webview: {
            cspSource: 'vscode-webview:',
            get html() { return webviewHtml; },
            set html(v: string) { webviewHtml = v; },
            postMessage: (m: Record<string, unknown>) => {
              postedMessages.push(m);
              return Promise.resolve(true);
            },
            onDidReceiveMessage: (cb: (msg: unknown) => void) => {
              handlers.onMessage = cb;
              return { dispose: () => undefined };
            },
          },
          reveal: () => undefined,
          onDidDispose: (cb: () => void) => {
            handlers.onDispose = cb;
            return { dispose: () => undefined };
          },
          dispose: () => {
            handlers.onDispose?.();
          },
        }),
        createTerminal: (opts: { pty: { onDidWrite: (cb: (s: string) => void) => void; open(): void; close(): void } }) => {
          opts.pty.onDidWrite(s => terminalChunks.push(s));
          openedPty = opts.pty;
          return {
            show: () => {
              opts.pty.open();
            },
            dispose: () => {
              opts.pty.close();
            },
          };
        },
        showInformationMessage: () => Promise.resolve(undefined),
      },
    };

    const modWithLoad = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modWithLoad._load;
    modWithLoad._load = function (
      request: string,
      parent: unknown,
      isMain: boolean,
    ) {
      if (request === 'vscode') {
        return fakeVscode;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-agents-ui-'));
    try {
      const { AgentsTaskViewController } = require('../../agentsTaskView') as typeof import('../../agentsTaskView');
      const { AgentsTaskTerminalController } = require('../../agentsTaskTerminal') as typeof import('../../agentsTaskTerminal');

      const runDirA = path.join(tmpDir, 'run-a');
      fs.mkdirSync(runDirA, { recursive: true });
      fs.writeFileSync(
        path.join(runDirA, 'progress.jsonl'),
        `${JSON.stringify({ seq: 1, elapsed_s: 2, kind: 'start', line: '[agy 00:02] start run-a' })}\n`,
        'utf8',
      );

      const runA = makeRun('run-a', { runDir: runDirA, alive: true, status: 'running', briefTitle: 'Fix login bug' });
      const chatA = makeChat('chat-a', { title: 'Login Chat' });
      const chatB = makeChat('chat-b', { title: 'Empty Chat' });

      const cancelledDirs: string[] = [];
      const output = { appendLine: () => undefined, show: () => undefined } as unknown as import('vscode').OutputChannel;

      const view = new AgentsTaskViewController(
        {
          openFilePath: async () => undefined,
          openBrief: async () => undefined,
          openResponse: async () => undefined,
          openChanges: async () => undefined,
          openRunDir: async () => undefined,
          cancelRun: async dir => { cancelledDirs.push(dir); },
          openTerminal: async () => undefined,
          openOutput: async () => undefined,
          switchChat: async () => undefined,
          followActiveChat: async () => undefined,
          selectRunInChat: () => undefined,
          runTask: async () => undefined,
          checkSetup: async () => undefined,
          getLiveChangeCounts: () => null,
          canCancelRun: () => true,
          onPanelOpened: () => undefined,
          onPanelDisposed: () => undefined,
        },
        output,
      );

      const snapA = {
        generation: 1,
        followMode: 'auto' as const,
        target: {
          kind: 'chat' as const,
          chatKey: chatA.chatKey,
          sessionUri: chatA.ownerSessionUri,
          chatUri: chatA.chatUri,
          title: chatA.title,
          sdkSessionId: chatA.sdkSessionId,
          workingDirectories: chatA.workingDirectories,
          source: 'recency' as const,
        },
        chatRuns: [{ run: runA, chatKey: chatA.chatKey, tier: 1 as const, reason: 'explicit_chat_uri' as const }],
        selectedRun: { run: runA, chatKey: chatA.chatKey, tier: 1 as const, reason: 'explicit_chat_uri' as const },
        hasAmbiguousLiveLaunch: false,
        openPaneCount: 1,
        shouldOpenOrRevealPanel: false,
        preserveFocusOnOpen: true,
        targetChanged: true,
        selectedRunChanged: true,
      };

      const snapB = {
        ...snapA,
        generation: 2,
        target: {
          kind: 'chat' as const,
          chatKey: chatB.chatKey,
          sessionUri: chatB.ownerSessionUri,
          chatUri: chatB.chatUri,
          title: chatB.title,
          sdkSessionId: chatB.sdkSessionId,
          workingDirectories: chatB.workingDirectories,
          source: 'recency' as const,
        },
        chatRuns: [],
        selectedRun: null,
      };

      view.show(snapA);

      // Verify inline JS in Webview HTML parses cleanly with zero syntax errors
      const scriptMatch = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(webviewHtml);
      assert.ok(scriptMatch && scriptMatch[1], 'expected inline script block in Agents Task View HTML');
      assert.doesNotThrow(() => new vm.Script(scriptMatch[1]), 'Agents Task View inline JS must have valid syntax');

      // Ready handshake posts Chat A snapshot
      assert.ok(handlers.onMessage);
      handlers.onMessage({ type: 'ready' });
      assert.equal(postedMessages.length, 1);
      assert.equal((postedMessages[0].meta as { runId: string }).runId, 'run-a');

      // Switch view to Chat B (empty), then fire a STALE cancelRun from Chat A -> MUST BE REJECTED!
      view.syncSnapshot(snapB);
      assert.equal(postedMessages.length, 2);
      assert.equal(postedMessages[1].meta, null);
      handlers.onMessage({ type: 'cancelRun', generation: 1, runId: 'run-a' });
      await new Promise(r => setTimeout(r, 10));
      assert.deepEqual(cancelledDirs, [], 'stale cancelRun from previous chat must NEVER execute');

      // Switch back to Chat A and send matching generation+runId cancel -> accepted!
      const snapABack = { ...snapA, generation: 3 };
      view.syncSnapshot(snapABack);
      handlers.onMessage({ type: 'cancelRun', generation: 3, runId: 'run-a' });
      await new Promise(r => setTimeout(r, 10));
      assert.deepEqual(cancelledDirs, [runDirA]);

      // Terminal follows Chat A -> prints run-a, then switches to Chat B -> clears and prints empty state
      const term = new AgentsTaskTerminalController();
      term.openOrReveal(snapA);
      assert.ok(openedPty);
      const outputA = terminalChunks.join('');
      assert.match(outputA, /Login Chat/);
      assert.match(outputA, /run-a/);

      terminalChunks.length = 0;
      term.syncSnapshot(snapB);
      const outputB = terminalChunks.join('');
      assert.match(outputB, /Empty Chat/);
      assert.equal(outputB.includes('run-a'), false, 'Chat B terminal output must never leak Chat A run');

      term.dispose();
      view.dispose();
    } finally {
      modWithLoad._load = origLoad;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('formats warning summaries and token metrics, sends O(delta) meta without items, recovers 140-char paths, and gates Keep/Undo actions', async () => {
    const postedMessages: Array<Record<string, unknown>> = [];
    const handlers: { onMessage: ((msg: unknown) => void) | null } = { onMessage: null };

    const fakeVscode = {
      ViewColumn: { Beside: -2 },
      l10n: {
        t: (msg: string, ...args: unknown[]) =>
          msg.replace(/\{(\d+)\}/g, (_m, i) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : _m)),
      },
      window: {
        createWebviewPanel: (_vt: string, title: string) => ({
          title,
          viewColumn: -2,
          webview: {
            cspSource: 'vscode-webview:',
            html: '',
            postMessage: (m: Record<string, unknown>) => {
              postedMessages.push(m);
              return Promise.resolve(true);
            },
            onDidReceiveMessage: (cb: (msg: unknown) => void) => {
              handlers.onMessage = cb;
              return { dispose: () => undefined };
            },
          },
          reveal: () => undefined,
          onDidDispose: () => ({ dispose: () => undefined }),
          dispose: () => undefined,
        }),
        showInformationMessage: () => Promise.resolve(undefined),
      },
    };

    const modWithLoad = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modWithLoad._load;
    modWithLoad._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'vscode') {
        return fakeVscode;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-agents-meta-'));
    try {
      delete require.cache[require.resolve('../../agentsTaskView')];
      const { AgentsTaskViewController, resolveFilePathForRun } =
        require('../../agentsTaskView') as typeof import('../../agentsTaskView');

      // 140-char truncated path recovery check
      const deepDir = path.join(tmpDir, 'a'.repeat(50), 'b'.repeat(50), 'c'.repeat(35));
      fs.mkdirSync(deepDir, { recursive: true });
      const longFile = path.join(deepDir, 'SKILL.md');
      fs.writeFileSync(longFile, '# ok\n', 'utf8');
      const truncatedRel = path.relative(tmpDir, longFile).slice(0, 140);
      assert.ok(truncatedRel.length >= 135 && truncatedRel.length < path.relative(tmpDir, longFile).length);
      assert.equal(
        resolveFilePathForRun({ cwd: tmpDir, originCwd: tmpDir, runDir: tmpDir }, truncatedRel),
        longFile,
        'must recover 140-char wrapper-truncated file paths',
      );

      const runDir = path.join(tmpDir, 'run-metrics');
      fs.mkdirSync(runDir, { recursive: true });
      const progPath = path.join(runDir, 'progress.jsonl');
      fs.writeFileSync(
        progPath,
        [
          JSON.stringify({ seq: 1, elapsed_s: 1, kind: 'start', model: 'gemini-2.5-pro-high', line: '[agy 00:01] start' }),
          JSON.stringify({
            seq: 2,
            elapsed_s: 4,
            kind: 'heartbeat',
            steps: 3,
            tool_steps: 2,
            active: 'thinking/responding',
            tokens: { total_tokens: 12345, input_tokens: 8000, output_tokens: 3000, thinking_tokens: 1345 },
            line: '[agy 00:04] heartbeat',
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const runA = makeRun('run-metrics', {
        runDir,
        cwd: tmpDir,
        alive: true,
        status: 'running',
        model: 'gemini-2.5-pro-high',
        requestedModel: 'gemini-2.5-pro-xhigh',
        warnings: [{ code: 'MODEL_DOWNGRADE', requested_model: 'gemini-2.5-pro-xhigh', fallback_model: 'gemini-2.5-pro-high' }],
        hasCriticalWarning: true,
        hasChangesJson: true,
        changeCounts: { added: 1, modified: 1, deleted: 0, total: 2 },
      });
      const chatA = makeChat('chat-a', { title: 'Metrics Chat' });
      const actionCalls: string[] = [];

      const view = new AgentsTaskViewController(
        {
          openFilePath: async () => undefined,
          openBrief: async () => undefined,
          openResponse: async () => undefined,
          openChanges: async () => undefined,
          openFileDiff: async (_r, rel) => { actionCalls.push(`diff:${rel}`); },
          keepFile: async (_r, rel) => { actionCalls.push(`keepFile:${rel}`); },
          undoFile: async (_r, rel) => { actionCalls.push(`undoFile:${rel}`); },
          keepAll: async r => { actionCalls.push(`keepAll:${r.runId}`); },
          undoAll: async r => { actionCalls.push(`undoAll:${r.runId}`); },
          restoreKept: async r => { actionCalls.push(`restoreKept:${r.runId}`); },
          openRunDir: async () => undefined,
          cancelRun: async () => undefined,
          openTerminal: async () => undefined,
          openOutput: async () => undefined,
          switchChat: async () => undefined,
          followActiveChat: async () => undefined,
          selectRunInChat: () => undefined,
          runTask: async () => undefined,
          checkSetup: async () => undefined,
          getLiveChangeCounts: () => ({ added: 1, modified: 1, deleted: 0, total: 2 }),
          getRunReviewState: () => ({
            unacceptedCount: 1,
            acceptedCount: 1,
            totalCount: 2,
            files: [
              { relPath: 'a.ts', changeKind: 'modified', accepted: false },
              { relPath: 'b.ts', changeKind: 'added', accepted: true },
            ],
          }),
          canCancelRun: () => true,
          onPanelOpened: () => undefined,
          onPanelDisposed: () => undefined,
        },
        { appendLine: () => undefined, show: () => undefined } as unknown as import('vscode').OutputChannel,
      );

      const snapA = {
        generation: 7,
        followMode: 'auto' as const,
        target: {
          kind: 'chat' as const,
          chatKey: chatA.chatKey,
          sessionUri: chatA.ownerSessionUri,
          chatUri: chatA.chatUri,
          title: chatA.title,
          sdkSessionId: chatA.sdkSessionId,
          workingDirectories: chatA.workingDirectories,
          source: 'recency' as const,
        },
        chatRuns: [{ run: runA, chatKey: chatA.chatKey, tier: 1 as const, reason: 'explicit_chat_uri' as const }],
        selectedRun: { run: runA, chatKey: chatA.chatKey, tier: 1 as const, reason: 'explicit_chat_uri' as const },
        hasAmbiguousLiveLaunch: false,
        openPaneCount: 1,
        shouldOpenOrRevealPanel: false,
        preserveFocusOnOpen: true,
        targetChanged: true,
        selectedRunChanged: true,
      };

      view.show(snapA);
      handlers.onMessage?.({ type: 'ready' });
      assert.equal(postedMessages.length, 1);
      const snapMsg = postedMessages[0];
      const meta = snapMsg.meta as {
        warnings: Array<{ code: string; summary?: string }>;
        stats: { tokensTotalLabel: string | null; tokensInputLabel: string | null; tokensOutputLabel: string | null; tokensThinkingLabel: string | null };
        heartbeat: { tokensTotalLabel: string | null } | null;
        changeReview: { unacceptedCount: number; acceptedCount: number } | null;
        items?: unknown;
      };
      assert.equal(meta.warnings.length, 1);
      assert.ok(typeof meta.warnings[0].summary === 'string' && meta.warnings[0].summary.length > 0, 'warning summary must never be undefined');
      assert.equal(meta.stats.tokensTotalLabel, '12.3k');
      assert.equal(meta.stats.tokensInputLabel, '8.0k');
      assert.equal(meta.stats.tokensOutputLabel, '3.0k');
      assert.equal(meta.stats.tokensThinkingLabel, '1.3k');
      assert.equal(meta.heartbeat?.tokensTotalLabel, '12.3k');
      assert.equal(meta.changeReview?.unacceptedCount, 1);
      assert.equal(meta.changeReview?.acceptedCount, 1);
      assert.equal('items' in meta, false, 'meta payload must omit full items array');

      // Unchanged poll tick must NOT spam redundant delta messages
      view.syncSnapshot({ ...snapA, targetChanged: false, selectedRunChanged: false });
      assert.equal(postedMessages.length, 1, 'unchanged poll must not emit redundant delta');

      // Appending 1 new progress event emits O(1) incremental delta without items in meta
      fs.appendFileSync(
        progPath,
        `${JSON.stringify({ seq: 3, elapsed_s: 6, kind: 'tool', tool: 'read_file', file: 'a.ts', line: '[agy 00:06] tool read_file a.ts' })}\n`,
        'utf8',
      );
      view.syncSnapshot({ ...snapA, targetChanged: false, selectedRunChanged: false });
      assert.equal(postedMessages.length, 2);
      const deltaMsg = postedMessages[1];
      assert.equal(deltaMsg.type, 'delta');
      assert.equal((deltaMsg.addedItems as unknown[]).length, 1);
      assert.equal('items' in (deltaMsg.meta as Record<string, unknown>), false, 'delta meta must never re-serialize full items array');

      // Keep/Undo actions pass with matching generation+runId, and reject stale generation
      handlers.onMessage?.({ type: 'keepAll', generation: 6, runId: 'run-metrics' });
      handlers.onMessage?.({ type: 'undoAll', generation: 7, runId: 'other-run' });
      handlers.onMessage?.({ type: 'keepAll', generation: 7, runId: 'run-metrics' });
      handlers.onMessage?.({ type: 'undoAll', generation: 7, runId: 'run-metrics' });
      handlers.onMessage?.({ type: 'restoreKept', generation: 7, runId: 'run-metrics' });
      handlers.onMessage?.({ type: 'keepFile', generation: 7, runId: 'run-metrics', relPath: 'a.ts' });
      handlers.onMessage?.({ type: 'undoFile', generation: 7, runId: 'run-metrics', relPath: 'a.ts' });
      handlers.onMessage?.({ type: 'openFileDiff', generation: 7, runId: 'run-metrics', relPath: 'a.ts' });
      await new Promise(r => setTimeout(r, 10));
      assert.deepEqual(actionCalls, [
        'keepAll:run-metrics',
        'undoAll:run-metrics',
        'restoreKept:run-metrics',
        'keepFile:a.ts',
        'undoFile:a.ts',
        'diff:a.ts',
      ]);

      view.dispose();
    } finally {
      modWithLoad._load = origLoad;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces SCM per-chat isolation, fixes all three undoAll defects, and routes Agents Window finish-toast actions cleanly', async () => {
    const warnings: string[] = [];
    const infos: string[] = [];
    const globalStateBacking: Record<string, unknown> = {};

    class FakeEventEmitter<T> {
      private listeners: Array<(e: T) => void> = [];
      public readonly event = (cb: (e: T) => void) => {
        this.listeners.push(cb);
        return { dispose: () => undefined };
      };
      public fire(v?: T): void {
        for (const l of this.listeners) l(v as T);
      }
      public dispose(): void {
        this.listeners = [];
      }
    }
    class FakeUri {
      constructor(public readonly scheme: string, public readonly fsPath: string, public readonly query = '') {}
      public toString(): string {
        return `${this.scheme}://${this.fsPath}${this.query ? `?${this.query}` : ''}`;
      }
      public static file(p: string): FakeUri {
        return new FakeUri('file', path.resolve(p));
      }
      public static from(parts: { scheme: string; path?: string; query?: string }): FakeUri {
        return new FakeUri(parts.scheme, parts.path ?? '', parts.query ?? '');
      }
    }

    const fakeVscode = {
      Uri: FakeUri,
      EventEmitter: FakeEventEmitter,
      RelativePattern: class { constructor(public base: unknown, public pattern: string) {} },
      ThemeIcon: class { constructor(public id: string) {} },
      ThemeColor: class { constructor(public id: string) {} },
      TreeItem: class { constructor(public label?: string, public collapsibleState?: number) {} },
      TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
      StatusBarAlignment: { Left: 1, Right: 2 },
      ViewColumn: { One: 1, Beside: -2 },
      MarkdownString: class { public value = ''; appendMarkdown(s: string) { this.value += s; return this; } },
      l10n: {
        t: (msg: string, ...args: unknown[]) =>
          msg.replace(/\{(\d+)\}/g, (_m, i) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : _m)),
      },
      scm: {
        createSourceControl: () => ({
          inputBox: { placeholder: '', visible: true },
          count: 0,
          quickDiffProvider: undefined,
          createResourceGroup: () => ({ label: '', hideWhenEmpty: true, resourceStates: [] }),
          dispose: () => undefined,
        }),
      },
      workspace: {
        workspaceFolders: [] as Array<{ uri: FakeUri }>,
        textDocuments: [] as unknown[],
        getConfiguration: () => ({
          get: <T>(_k: string, d?: T) => d as T,
        }),
        createFileSystemWatcher: () => ({
          onDidCreate: () => ({ dispose: () => undefined }),
          onDidChange: () => ({ dispose: () => undefined }),
          onDidDelete: () => ({ dispose: () => undefined }),
          dispose: () => undefined,
        }),
      },
      commands: {
        executeCommand: async () => undefined,
      },
      window: {
        createStatusBarItem: () => ({ show: () => undefined, hide: () => undefined, dispose: () => undefined }),
        createWebviewPanel: () => {
          throw new Error('Editor LiveProgressPanel must NOT be opened by Agents Window toast actions');
        },
        showWarningMessage: async (msg: string) => {
          warnings.push(msg);
          return undefined;
        },
        showInformationMessage: async (msg: string, ...actions: string[]) => {
          infos.push(msg);
          return actions[0];
        },
        showErrorMessage: async (_msg: string, ...actions: string[]) => actions.find(a => a === 'Live Progress') ?? actions[0],
        setStatusBarMessage: () => undefined,
      },
    };

    const modWithLoad = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modWithLoad._load;
    modWithLoad._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'vscode') {
        return fakeVscode;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scm-iso-'));
    const disposables: Array<{ dispose(): void }> = [];
    try {
      for (const rel of ['../../scmView', '../../baselineProvider', '../../runMonitor']) {
        delete require.cache[require.resolve(rel)];
      }
      const { AntigravityBaselineContentProvider } =
        require('../../baselineProvider') as typeof import('../../baselineProvider');
      const { AntigravityScmController } =
        require('../../scmView') as typeof import('../../scmView');
      const { RunMonitorController } =
        require('../../runMonitor') as typeof import('../../runMonitor');

      const wsDir = path.join(tmpRoot, 'repo');
      fs.mkdirSync(wsDir, { recursive: true });
      const file1 = path.join(wsDir, 'keep-me.ts');
      const file2 = path.join(wsDir, 'undo-me.ts');
      fs.writeFileSync(file1, 'export const a = 2;\n', 'utf8');
      fs.writeFileSync(file2, 'export const b = 2;\n', 'utf8');

      const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

      const runDirA = path.join(tmpRoot, 'runs', 'run-finished-a');
      fs.mkdirSync(path.join(runDirA, 'baseline'), { recursive: true });
      fs.writeFileSync(path.join(runDirA, 'baseline', 'keep-me.ts'), 'export const a = 1;\n', 'utf8');
      fs.writeFileSync(path.join(runDirA, 'baseline', 'undo-me.ts'), 'export const b = 1;\n', 'utf8');
      fs.writeFileSync(
        path.join(runDirA, 'run_meta.json'),
        JSON.stringify({ run_id: 'run-finished-a', cwd: wsDir, origin_cwd: wsDir, status: 'ok', started_epoch: 1796000000 }),
        'utf8',
      );
      fs.writeFileSync(path.join(runDirA, 'summary.json'), JSON.stringify({ status: 'ok', cwd: wsDir }), 'utf8');
      fs.writeFileSync(
        path.join(runDirA, 'changes.json'),
        JSON.stringify({
          run_id: 'run-finished-a',
          run_dir: runDirA,
          cwd: wsDir,
          counts: { added: 0, modified: 2, deleted: 0, total: 2 },
          added: [],
          modified: [
            { path: 'keep-me.ts', before_sha256: sha('export const a = 1;\n'), after_sha256: sha('export const a = 2;\n'), baseline_path: 'baseline/keep-me.ts' },
            { path: 'undo-me.ts', before_sha256: sha('export const b = 1;\n'), after_sha256: sha('export const b = 2;\n'), baseline_path: 'baseline/undo-me.ts' },
          ],
          deleted: [],
        }),
        'utf8',
      );

      // Live run (using current process.pid so parseRunDirectory reports alive === true!)
      const runDirLive = path.join(tmpRoot, 'runs', 'run-live-b');
      fs.mkdirSync(runDirLive, { recursive: true });
      fs.writeFileSync(
        path.join(runDirLive, 'run_meta.json'),
        JSON.stringify({ run_id: 'run-live-b', pid: process.pid, cwd: wsDir, origin_cwd: wsDir, status: 'running', started_epoch: 1796000100 }),
        'utf8',
      );

      const fakeContext = {
        globalState: {
          get: <T>(k: string) => globalStateBacking[k] as T | undefined,
          update: async (k: string, v: unknown) => { globalStateBacking[k] = v; },
        },
      } as unknown as import('vscode').ExtensionContext;
      const output = { appendLine: () => undefined, show: () => undefined } as unknown as import('vscode').OutputChannel;
      const baseline = new AntigravityBaselineContentProvider();
      disposables.push(baseline);
      const scm = new AntigravityScmController(fakeContext, baseline, output);
      disposables.push(scm);

      const runA = makeRun('run-finished-a', { runDir: runDirA, cwd: wsDir, originCwd: wsDir, alive: false, hasChangesJson: true });

      // 1. syncExplicitRun isolates QuickDiff to Chat A, then clears completely when switching to empty Chat C
      scm.syncExplicitRun(runA);
      assert.ok(scm.provideOriginalResource(FakeUri.file(file1) as unknown as import('vscode').Uri));
      assert.equal(scm.getUnacceptedCount(), 2);

      scm.syncExplicitRun(null);
      assert.equal(scm.getSelectedRun(), null);
      assert.equal(scm.getUnacceptedCount(), 0);
      assert.equal(scm.provideOriginalResource(FakeUri.file(file1) as unknown as import('vscode').Uri), undefined);

      // 2. Bug fix #1 & #3: even when currentRun === null (e.g. workspaceless --scratch), Keep file1 then undoAll(runDirA)
      //    MUST revert ONLY file2 and leave Kept file1 untouched!
      await scm.keepFileByRelPath(runA, 'keep-me.ts');
      await scm.undoAll(runDirA);
      assert.equal(fs.readFileSync(file1, 'utf8'), 'export const a = 2;\n', 'Kept file must NEVER be reverted by undoAll(targetRunDir)');
      assert.equal(fs.readFileSync(file2, 'utf8'), 'export const b = 1;\n', 'Unreviewed file must be reverted even when currentRun was null');

      // 3. Bug fix #2: undoAll(runDirLive) while currentRun holds finished runA MUST refuse live run (never fabricate alive: false!)
      scm.syncExplicitRun(runA);
      warnings.length = 0;
      await scm.undoAll(runDirLive);
      assert.ok(warnings.some(w => w.includes('run-live-b') && w.includes('still running')), 'live targetRunDir must hit alive guard');

      // 4. RunMonitorController in Agents Window must NOT call scm.syncWithRuns and must route toast actions to agentsRunActionHandler
      let syncWithRunsCalls = 0;
      const routedToastActions: Array<{ action: string; runId: string }> = [];
      const scmProxy = {
        onDidUpdate: () => ({ dispose: () => undefined }),
        syncWithRuns: () => { syncWithRunsCalls += 1; },
        getSelectedRun: () => null,
        getUnacceptedCount: () => 0,
        getLiveChangeCounts: () => null,
        selectRun: () => { throw new Error('Agents Window toast must not directly mutate scmController.selectRun'); },
        openAllChanges: async () => undefined,
      } as unknown as import('../../scmView').AntigravityScmController;

      fakeVscode.workspace.workspaceFolders = [{ uri: FakeUri.file(wsDir) }];
      const runsRoot = path.join(tmpRoot, 'runs-mon');
      fs.mkdirSync(runsRoot, { recursive: true });
      fakeVscode.workspace.getConfiguration = () => ({
        get: <T>(k: string, d?: T) => (k === 'runsDir' ? (runsRoot as unknown as T) : (d as T)),
      });

      let clockMs = 1796005000000;
      const mon = new RunMonitorController(fakeContext, path.join(tmpRoot, 'legacy'), scmProxy, output, {
        isAgentsWindow: true,
        disableWatchers: true,
        nowFn: () => clockMs,
        toastCoalesceMs: 0,
        finalizeGraceMs: 0,
      });
      disposables.push(mon);
      mon.setAgentsRunActionHandler(async (action, r) => {
        routedToastActions.push({ action, runId: r.runId });
      });

      // Seed initialization
      mon.refreshNow();
      assert.equal(syncWithRunsCalls, 0, 'Agents Window must never call workspace-scoped scmController.syncWithRuns');

      // Add a post-activation failed run to trigger a finish toast whose error action selects 'Live Progress'
      clockMs += 5000;
      const failedRunDir = path.join(runsRoot, 'run-toast-fail');
      fs.mkdirSync(failedRunDir, { recursive: true });
      fs.writeFileSync(
        path.join(failedRunDir, 'run_meta.json'),
        JSON.stringify({ run_id: 'run-toast-fail', cwd: wsDir, origin_cwd: wsDir, started_epoch: clockMs / 1000 - 2 }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(failedRunDir, 'summary.json'),
        JSON.stringify({ status: 'timeout', cwd: wsDir, origin_cwd: wsDir }),
        'utf8',
      );
      mon.refreshNow();
      await mon.flushPendingToasts();
      await new Promise(r => setTimeout(r, 15));

      assert.equal(syncWithRunsCalls, 0);
      assert.deepEqual(routedToastActions, [{ action: 'liveProgress', runId: 'run-toast-fail' }]);

      // 5. AgentsWindowController end-to-end: real AHP URI sync scopes SCM to active chat,
      //    clears SCM on empty chat switch, deduplicates pickTrackedChat, and routes toast actions safely
      const rawSqlite = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as
        | {
            DatabaseSync: new (p: string) => {
              exec(sql: string): void;
              prepare(sql: string): { run(...args: unknown[]): unknown };
              close(): void;
            };
          }
        | undefined;
      assert.ok(rawSqlite);

      const stateDbPath = path.join(tmpRoot, 'aw-state.vscdb');
      const ahDbPath = path.join(tmpRoot, 'aw-agent-host.db');
      const copilotDir = path.join(tmpRoot, 'copilot-state');
      fs.mkdirSync(copilotDir, { recursive: true });

      const sessA = 'aaaa1111-2222-3333-4444-555566667777';
      const sessB = 'bbbb1111-2222-3333-4444-555566667777';
      const backendSessA = `ahp-session:/${sessA}`;
      const backendSessB = `ahp-session:/${sessB}`;
      const chatUriA = `ahp-chat://default/${Buffer.from(backendSessA, 'utf8').toString('base64url')}`;
      const chatUriB = `ahp-chat://default/${Buffer.from(backendSessB, 'utf8').toString('base64url')}`;
      const frontSessA = `agent-host-copilotcli:/${sessA}`;
      const frontSessB = `agent-host-copilotcli:/${sessB}`;

      const sdb = new rawSqlite.DatabaseSync(stateDbPath);
      sdb.prepare('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)').run();
      sdb.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
        'agentSessions.recencyHistory',
        JSON.stringify([{ session: frontSessA }, { session: frontSessB }]),
      );
      sdb.close();

      const adb = new rawSqlite.DatabaseSync(ahDbPath);
      adb.prepare(`
        CREATE TABLE chats_v2 (
          chat_uri TEXT PRIMARY KEY,
          owner_session_uri TEXT NOT NULL,
          chat_order INTEGER,
          provider_data TEXT,
          working_directories TEXT,
          metadata TEXT,
          tombstoned INTEGER NOT NULL DEFAULT 0
        )
      `).run();
      adb.prepare(`INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        chatUriA,
        backendSessA,
        0,
        JSON.stringify({ sdkSessionId: 'sdk-e2e-a' }),
        JSON.stringify([wsDir]),
        JSON.stringify({ title: 'Alpha Chat' }),
        0,
      );
      adb.prepare(`INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        chatUriB,
        backendSessB,
        0,
        JSON.stringify({ sdkSessionId: 'sdk-e2e-b' }),
        JSON.stringify([wsDir]),
        JSON.stringify({ title: 'Beta Chat' }),
        0,
      );
      adb.close();

      const quickPickSnapshots: Array<Array<{ label: string; detail?: string }>> = [];
      const createdPanels: Array<{ title: string }> = [];
      (fakeVscode.window as unknown as Record<string, unknown>).createWebviewPanel = (_vt: string, title: string) => {
        createdPanels.push({ title });
        return {
          title,
          viewColumn: -2,
          webview: {
            cspSource: 'vscode-webview:',
            html: '',
            postMessage: () => Promise.resolve(true),
            onDidReceiveMessage: () => ({ dispose: () => undefined }),
          },
          reveal: () => undefined,
          onDidDispose: () => ({ dispose: () => undefined }),
          dispose: () => undefined,
        };
      };
      (fakeVscode.window as unknown as Record<string, unknown>).showQuickPick = async (
        items: Array<{ label: string; detail?: string }>,
      ) => {
        quickPickSnapshots.push(items);
        return undefined;
      };

      for (const rel of ['../../agentsTaskView', '../../agentsTaskTerminal', '../../agentsWindowController']) {
        delete require.cache[require.resolve(rel)];
      }
      const { AgentsWindowController } =
        require('../../agentsWindowController') as typeof import('../../agentsWindowController');

      const fakeRunMon = {
        getRuns: () => [runA],
        isRunCancellable: () => false,
        openBrief: async () => undefined,
        openResponse: async () => undefined,
        openRunChanges: async () => undefined,
        openRunDir: async () => undefined,
        cancelRun: async () => undefined,
      } as unknown as import('../../runMonitor').RunMonitorController;

      const runLinkedA = makeRun('run-finished-a', {
        runDir: runDirA,
        cwd: wsDir,
        originCwd: wsDir,
        originChatUri: frontSessA,
        alive: false,
        hasChangesJson: true,
      });
      const runUnlinked = makeRun('run-unlinked-z', {
        runDir: path.join(tmpRoot, 'runs', 'run-unlinked-z'),
        cwd: wsDir,
        originCwd: wsDir,
        alive: false,
      });

      const aw = new AgentsWindowController(fakeContext, fakeRunMon, scm, output, {
        storagePaths: {
          workspaceStateDbPath: stateDbPath,
          agentHostDbPath: ahDbPath,
          copilotSessionStateDir: copilotDir,
        },
        disableWatchers: true,
        activePollMs: 60000,
        idlePollMs: 60000,
      });
      disposables.push(aw);
      aw.onRunsUpdated([runLinkedA, runUnlinked], []);

      // Active chat is Alpha Chat -> SCM scoped to runLinkedA
      assert.equal(aw.getSelectedRun()?.runId, 'run-finished-a');
      assert.equal(scm.getSelectedRun()?.runId, 'run-finished-a');

      const busyDb = new rawSqlite.DatabaseSync(stateDbPath);
      let busyTransactionOpen = false;
      try {
        busyDb.exec('BEGIN EXCLUSIVE');
        busyTransactionOpen = true;
        busyDb.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run(
          JSON.stringify([{ session: frontSessB }, { session: frontSessA }]),
          'agentSessions.recencyHistory',
        );
        assert.ok(fs.existsSync(`${stateDbPath}-journal`), 'the active VS Code write holds a rollback journal');
        aw.syncNow();
        assert.equal(
          aw.getSelectedRun()?.runId,
          'run-finished-a',
          'a busy state database must preserve the last successfully tracked chat',
        );
        busyDb.exec('ROLLBACK');
        busyTransactionOpen = false;
      } finally {
        if (busyTransactionOpen) {
          busyDb.exec('ROLLBACK');
        }
        busyDb.close();
      }

      const validStateDb = fs.readFileSync(stateDbPath);
      try {
        fs.writeFileSync(stateDbPath, 'not a SQLite database');
        aw.syncNow();
        assert.equal(aw.getSelectedRun(), undefined, 'non-busy database errors must not preserve a stale chat');
        assert.equal(scm.getSelectedRun(), null);
      } finally {
        fs.writeFileSync(stateDbPath, validStateDb);
      }
      aw.syncNow();
      assert.equal(aw.getSelectedRun()?.runId, 'run-finished-a', 'the tracked chat recovers when the database is readable');

      // pickTrackedChat must list Alpha & Beta once each (no ghost duplicates) in recency order!
      await aw.pickTrackedChat();
      assert.equal(quickPickSnapshots.length, 1);
      const chatLabels = quickPickSnapshots[0].slice(1).map(i => i.label);
      assert.equal(chatLabels.length, 2, 'Switch Tracked Chat must not list duplicate ghost chats');
      assert.match(chatLabels[0], /Alpha Chat/);
      assert.match(chatLabels[1], /Beta Chat/);

      // Clicking toast for an unlinked run must NOT hijack SCM away from Alpha Chat
      infos.length = 0;
      await aw.handleToastRunAction('reviewChanges', runUnlinked);
      assert.equal(scm.getSelectedRun()?.runId, 'run-finished-a');
      assert.ok(infos.some(m => m.includes('run-unlinked-z')));

      // Switch state.vscdb recency to Beta Chat (no run) -> SCM MUST clear completely!
      const sdb2 = new rawSqlite.DatabaseSync(stateDbPath);
      sdb2.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run(
        JSON.stringify([{ session: frontSessB }, { session: frontSessA }]),
        'agentSessions.recencyHistory',
      );
      sdb2.close();
      // Bump mtime explicitly so cached signature sees the update even within same filesystem tick
      const futureTime = new Date(Date.now() + 5000);
      fs.utimesSync(stateDbPath, futureTime, futureTime);

      aw.syncNow();
      assert.equal(aw.getSelectedRun(), undefined);
      assert.equal(scm.getSelectedRun(), null, 'switching to empty Beta Chat must clear SCM immediately');

      // Clicking toast for Alpha's run while on Beta Chat pins Alpha and opens AgentsTaskView cleanly
      await aw.handleToastRunAction('liveProgress', runLinkedA);
      assert.equal(aw.getSelectedRun()?.runId, 'run-finished-a');
      assert.equal(scm.getSelectedRun()?.runId, 'run-finished-a');
      assert.ok(createdPanels.length >= 1);
    } finally {
      for (const d of disposables.reverse()) {
        try {
          d.dispose();
        } catch {
          // Ignore teardown errors
        }
      }
      modWithLoad._load = origLoad;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
