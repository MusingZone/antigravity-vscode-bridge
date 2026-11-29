import assert from 'node:assert/strict';
import * as fs from 'fs';
import Module from 'node:module';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import * as vm from 'node:vm';
import { formatL10nMessage } from '../../core/l10n';
import {
  choosePanelToReuse,
  formatLivePanelTitle,
  LiveProgressPanelRegistry,
  ManagedRunPanel,
  selectStatusBarActiveRun,
} from '../../core/liveProgressRegistry';
import { ParsedRun } from '../../core/runParser';
import { extractRunFromArg } from '../../core/runTreeState';

const winPathOpts = { platform: 'win32' as const, homeDir: 'C:\\Home\\demo', env: {} };

function makeRun(id: string, overrides: Partial<ParsedRun> = {}): ParsedRun {
  return {
    runId: id,
    runDir: path.resolve(`C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\${id}`),
    source: 'wrapper',
    status: 'running',
    alive: true,
    model: 'gemini-2.5-pro-xhigh',
    requestedModel: 'gemini-2.5-pro-xhigh',
    cwd: 'C:\\repo\\demo',
    originCwd: '',
    startedEpoch: 1795831200,
    startedAt: '2026-11-28T10:00:00Z',
    finishedAt: null,
    elapsedSeconds: 30,
    lastProgressLine: 'tool read_file a.ts',
    lastProgressKind: 'tool',
    lastActivitySummary: 'read_file a.ts',
    warnings: [],
    hasCriticalWarning: false,
    conversationId: `conv-${id}`,
    pid: 1000,
    childPid: 1001,
    lockFile: null,
    changeCounts: null,
    briefTitle: `Task ${id}`,
    hasBrief: true,
    hasResponse: false,
    hasChangesJson: false,
    ...overrides,
  };
}

class FakeRunPanel implements ManagedRunPanel {
  public runId: string;
  private currentRun: ParsedRun;
  public title: string;
  public revealCalls: Array<{ preserveFocus: boolean }> = [];
  public rebindCalls: Array<{ fromRunId: string; toRunId: string; preserveFocus: boolean }> = [];
  public syncCount = 0;
  public disposed = false;
  private polling: boolean;
  private readonly onDidClose: () => void;

  constructor(
    initialRun: ParsedRun,
    public readonly initialPreserveFocus: boolean,
    onDidClose: () => void,
  ) {
    this.runId = initialRun.runId;
    this.currentRun = initialRun;
    this.title = formatLivePanelTitle(initialRun);
    this.polling = initialRun.alive;
    this.onDidClose = onDidClose;
  }

  public getRun(): ParsedRun {
    return this.currentRun;
  }

  public reveal(preserveFocus: boolean): void {
    assert.equal(this.disposed, false, 'should not reveal a disposed panel');
    this.revealCalls.push({ preserveFocus });
  }

  public syncRun(run: ParsedRun): void {
    // Enforce per-run invariant: syncRun must never re-point a panel at a different runId
    assert.equal(run.runId, this.runId, 'syncRun must never re-point to another runId');
    this.currentRun = run;
    this.title = formatLivePanelTitle(run);
    this.syncCount += 1;
    if (!run.alive) {
      this.polling = false;
    }
  }

  public rebindRun(run: ParsedRun, options: { preserveFocus: boolean }): void {
    assert.equal(this.disposed, false, 'should not rebind a disposed panel');
    assert.equal(this.currentRun.alive, false, 'must never replace a panel whose run is still running');
    const prevId = this.runId;
    this.runId = run.runId;
    this.currentRun = run;
    this.title = formatLivePanelTitle(run);
    this.polling = run.alive;
    this.rebindCalls.push({ fromRunId: prevId, toRunId: run.runId, preserveFocus: options.preserveFocus });
  }

  public isPolling(): boolean {
    return this.polling && !this.disposed;
  }

  public simulateUserCloseTab(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.polling = false;
    this.onDidClose();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.polling = false;
  }
}

describe('per-run Live Progress panel registry, titles, auto-open, status bar, and lifecycle', () => {
  it('creates one panel per runId, reveals existing panel on repeat click, and never re-points a panel', () => {
    const created: FakeRunPanel[] = [];
    const registry = new LiveProgressPanelRegistry<FakeRunPanel>((run, opts) => {
      const p = new FakeRunPanel(run, opts.preserveFocus, opts.onDidClose);
      created.push(p);
      return p;
    });

    const runA = makeRun('20261125-231000-aaaaaa', { briefTitle: 'Investigate auth flow' });
    const runB = makeRun('20261125-231100-bbbbbb', { briefTitle: 'Fix Live Progress singleton' });

    const panelA1 = registry.openOrReveal(runA, { preserveFocus: false });
    const panelB1 = registry.openOrReveal(runB, { preserveFocus: false });

    assert.ok(panelA1);
    assert.ok(panelB1);
    assert.notEqual(panelA1, panelB1);
    assert.equal(registry.size, 2);
    assert.deepEqual(registry.openRunIds(), [runA.runId, runB.runId]);
    assert.equal(panelA1.runId, runA.runId);
    assert.equal(panelB1.runId, runB.runId);

    // Clicking run A again reveals A's existing panel instead of creating a duplicate or touching B
    const runAUpdated = { ...runA, elapsedSeconds: 95, lastProgressLine: 'tool edit_file auth.ts' };
    const panelA2 = registry.openOrReveal(runAUpdated, { preserveFocus: false });
    assert.equal(panelA2, panelA1);
    assert.equal(created.length, 2);
    assert.equal(panelA1.revealCalls.length, 1);
    assert.equal(panelA1.revealCalls[0].preserveFocus, false);
    assert.equal(panelA1.getRun().elapsedSeconds, 95);
    assert.equal(panelB1.getRun().runId, runB.runId);
    assert.equal(panelB1.revealCalls.length, 0);
  });

  it('formats panel titles as "<indicator> AGY · <short title or runId>" trimmed to ~30 chars', () => {
    const runningShort = makeRun('20261128-100000-demo01', {
      alive: true,
      briefTitle: 'Fix webhook retry handler',
    });
    assert.equal(formatLivePanelTitle(runningShort), '● AGY · Fix webhook retry handler');

    const runningLong = makeRun('20261128-100000-demo01', {
      alive: true,
      briefTitle: 'Make the Live Progress panel per-run across multiple concurrent tasks',
    });
    const longTitle = formatLivePanelTitle(runningLong);
    assert.ok(longTitle.startsWith('● AGY · '));
    const shortPart = longTitle.slice('● AGY · '.length);
    assert.ok(shortPart.length <= 30, `expected <= 30 chars, got ${shortPart.length}: "${shortPart}"`);
    assert.ok(shortPart.endsWith('…'));

    // Fallback to runId when briefTitle is absent
    const noBrief = makeRun('20261128-100000-demo01', { alive: true, briefTitle: null });
    assert.equal(formatLivePanelTitle(noBrief), '● AGY · 20261128-100000-demo01');

    // Finished status indicators: ok -> ✓, warning -> ⚠, error/cancelled -> ✕
    assert.equal(
      formatLivePanelTitle({ ...runningShort, alive: false, status: 'ok' }),
      '✓ AGY · Fix webhook retry handler',
    );
    assert.equal(
      formatLivePanelTitle({ ...runningShort, alive: false, status: 'ok_with_warning' }),
      '⚠ AGY · Fix webhook retry handler',
    );
    assert.equal(
      formatLivePanelTitle({ ...runningShort, alive: false, status: 'cancelled' }),
      '✕ AGY · Fix webhook retry handler',
    );
  });

  it('auto-opens a non-focus-stealing panel for each newly started run without duplicates', () => {
    const registry = new LiveProgressPanelRegistry<FakeRunPanel>(
      (run, opts) => new FakeRunPanel(run, opts.preserveFocus, opts.onDidClose),
    );

    const run1 = makeRun('20261125-232000-r1', { startedEpoch: 1000 });
    const run2 = makeRun('20261125-232005-r2', { startedEpoch: 1005 });

    const ownedFolders = ['C:\\repo\\demo'];

    // Disabled -> opens nothing
    assert.equal(registry.autoOpenNewRuns([run2, run1], false, ownedFolders, winPathOpts).length, 0);
    assert.equal(registry.size, 0);

    // Enabled with two runs starting in the same refresh -> opens BOTH chronologically with preserveFocus: true
    const opened = registry.autoOpenNewRuns([run2, run1], true, ownedFolders, winPathOpts);
    assert.equal(opened.length, 2);
    assert.deepEqual(
      opened.map(p => p.runId),
      [run1.runId, run2.runId],
    );
    assert.equal(opened[0].initialPreserveFocus, true);
    assert.equal(opened[1].initialPreserveFocus, true);

    // Repeat autoOpen call with same runs + a manually pre-opened run3 -> zero duplicates
    const run3 = makeRun('20261125-232010-r3', { startedEpoch: 1010 });
    registry.openOrReveal(run3, { preserveFocus: false });
    const openedAgain = registry.autoOpenNewRuns([run1, run2, run3], true, ownedFolders, winPathOpts);
    assert.equal(openedAgain.length, 0);
    assert.equal(registry.size, 3);

    // If user closes run1's panel while run1 is still alive, autoOpen must NOT re-pop it
    registry.get(run1.runId)!.simulateUserCloseTab();
    assert.equal(registry.has(run1.runId), false);
    assert.equal(registry.autoOpenNewRuns([run1], true, ownedFolders, winPathOpts).length, 0);

    // Manual click on run1 still re-opens a fresh panel cleanly
    const reopened = registry.openOrReveal(run1, { preserveFocus: false });
    assert.ok(reopened);
    assert.equal(registry.has(run1.runId), true);
  });

  it('scopes auto-open to owning workspace and reuses the most recently finished panel without replacing running panels', () => {
    const created: FakeRunPanel[] = [];
    const registry = new LiveProgressPanelRegistry<FakeRunPanel>((run, opts) => {
      const p = new FakeRunPanel(run, opts.preserveFocus, opts.onDidClose);
      created.push(p);
      return p;
    });

    const ownedFolders = ['C:\\repo\\demo'];
    const runForeign = makeRun('20261128-140000-foreign', { cwd: 'C:\\repo\\other', startedEpoch: 100 });
    const scratchDir = 'C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\20261128-140001-scratch';
    const runScratch = makeRun('20261128-140001-scratch', {
      runDir: scratchDir,
      cwd: `${scratchDir}\\workspace`,
      startedEpoch: 101,
    });
    const runUnknown = makeRun('20261128-140002-unknown', { cwd: '', startedEpoch: 102 });

    // Non-owning window / empty window / foreign / scratch / unknown cwd -> zero auto-opens
    assert.equal(registry.autoOpenNewRuns([runForeign, runScratch, runUnknown], true, ownedFolders, winPathOpts).length, 0);
    assert.equal(registry.autoOpenNewRuns([makeRun('20261128-140003-owned')], true, [], winPathOpts).length, 0);
    assert.equal(registry.size, 0);

    // Start two concurrent owned runs -> two separate panels opened (neither replaces the other)
    const runA = makeRun('20261128-140100-runA', { startedEpoch: 200, cwd: 'C:\\repo\\demo' });
    const runB = makeRun('20261128-140110-runB', { startedEpoch: 210, cwd: 'C:\\repo\\demo\\sub' });
    const runManualFin = makeRun('20261128-135000-manual', {
      startedEpoch: 100,
      alive: false,
      status: 'ok',
      finishedAt: '2026-11-28T13:52:00+08:00',
    });

    registry.autoOpenNewRuns([runA], true, ownedFolders, winPathOpts);
    registry.autoOpenNewRuns([runB], true, ownedFolders, winPathOpts);
    assert.equal(registry.size, 2);
    assert.equal(created.length, 2);

    // Pure choosePanelToReuse returns undefined when all open panels are still running
    assert.equal(
      choosePanelToReuse([
        { panel: 'pA', run: runA, finishedSeq: 0 },
        { panel: 'pB', run: runB, finishedSeq: 0 },
      ]),
      undefined,
    );

    // Manually open an older finished run -> still allowed as a reuse candidate once finished
    const panelManual = registry.openOrReveal(runManualFin, { preserveFocus: false })!;
    assert.equal(registry.size, 3);
    assert.equal(created.length, 3);

    // Run A finishes later than runManualFin, while Run B stays running
    const runAFinished: ParsedRun = {
      ...runA,
      alive: false,
      status: 'ok',
      finishedAt: '2026-11-28T14:03:00+08:00',
    };
    registry.syncRuns([runAFinished, runB, runManualFin]);

    // Pure choosePanelToReuse picks most recently finished (pA over pManual) and ignores running pB
    assert.equal(
      choosePanelToReuse([
        { panel: 'pManual', run: runManualFin, finishedSeq: 0 },
        { panel: 'pA', run: runAFinished, finishedSeq: 1 },
        { panel: 'pB', run: runB, finishedSeq: 0 },
      ]),
      'pA',
    );

    // New owned Run C starts -> reuses Run A's finished panel in-place (no 4th tab, Run B untouched)
    const runC = makeRun('20261128-140400-runC', { startedEpoch: 300, cwd: 'C:\\repo\\demo' });
    const panelA = created[0];
    const openedC = registry.autoOpenNewRuns([runC], true, ownedFolders, winPathOpts);
    assert.equal(openedC.length, 1);
    assert.equal(openedC[0], panelA);
    assert.equal(created.length, 3, 'must reuse existing finished panel rather than creating a new tab');
    assert.equal(registry.size, 3);
    assert.equal(registry.has(runA.runId), false);
    assert.equal(registry.has(runC.runId), true);
    assert.equal(registry.has(runB.runId), true);
    assert.equal(panelA.rebindCalls.length, 1);
    assert.deepEqual(panelA.rebindCalls[0], {
      fromRunId: runA.runId,
      toRunId: runC.runId,
      preserveFocus: true,
    });

    // Another new owned Run D starts while Run B and Run C are still running -> reuses manually-opened finished panel
    const runD = makeRun('20261128-140410-runD', { startedEpoch: 310, cwd: 'C:\\repo\\demo' });
    const openedD = registry.autoOpenNewRuns([runD], true, ownedFolders, winPathOpts);
    assert.equal(openedD.length, 1);
    assert.equal(openedD[0], panelManual);
    assert.equal(created.length, 3);
    assert.equal(registry.has(runManualFin.runId), false);
    assert.equal(registry.has(runD.runId), true);

    // Yet another concurrent owned Run E starts while ALL 3 panels (B, C, D) are running -> opens a 4th panel
    const runE = makeRun('20261128-140420-runE', { startedEpoch: 320, cwd: 'C:\\repo\\demo' });
    const openedE = registry.autoOpenNewRuns([runE], true, ownedFolders, winPathOpts);
    assert.equal(openedE.length, 1);
    assert.equal(created.length, 4);
    assert.equal(registry.size, 4);

    // Closing the rebound panel (now Run C) cleans up Run C's entry properly
    panelA.simulateUserCloseTab();
    assert.equal(registry.has(runC.runId), false);
    assert.equal(registry.size, 3);

    // Manual open of previously replaced Run A still works in any window
    const reopenedA = registry.openOrReveal(runAFinished, { preserveFocus: false });
    assert.ok(reopenedA);
    assert.equal(registry.has(runA.runId), true);
  });

  it('auto-opens cross-repo and scratch runs in the submitting originCwd window only, never in the cwd-only or empty window', () => {
    const regWindowA = new LiveProgressPanelRegistry<FakeRunPanel>(
      (run, opts) => new FakeRunPanel(run, opts.preserveFocus, opts.onDidClose),
    );
    const regWindowB = new LiveProgressPanelRegistry<FakeRunPanel>(
      (run, opts) => new FakeRunPanel(run, opts.preserveFocus, opts.onDidClose),
    );
    const regEmpty = new LiveProgressPanelRegistry<FakeRunPanel>(
      (run, opts) => new FakeRunPanel(run, opts.preserveFocus, opts.onDidClose),
    );

    const workspaceA = ['C:\\Home\\demo\\Documents\\Workspace-A'];
    const workspaceB = ['C:\\repos\\bridge-repo'];
    const winOpts = winPathOpts;

    // Submitted from workspace A targeting repo B
    const crossRun = makeRun('20261128-150500-cross', {
      cwd: 'C:\\repos\\bridge-repo',
      originCwd: 'C:\\Home\\demo\\Documents\\Workspace-A',
      startedEpoch: 500,
    });
    assert.equal(regWindowA.autoOpenNewRuns([crossRun], true, workspaceA, winOpts).length, 1);
    assert.equal(regWindowB.autoOpenNewRuns([crossRun], true, workspaceB, winOpts).length, 0);
    assert.equal(regEmpty.autoOpenNewRuns([crossRun], true, [], winOpts).length, 0);
    assert.equal(regWindowA.has(crossRun.runId), true);
    assert.equal(regWindowB.size, 0);

    // crossRun finishes in window A; a subsequent --scratch run submitted from A reuses crossRun's finished panel in A
    const crossFinished: ParsedRun = {
      ...crossRun,
      alive: false,
      status: 'ok',
      finishedAt: '2026-11-28T15:06:00+08:00',
    };
    regWindowA.syncRuns([crossFinished]);

    const scratchDir = 'C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\20261128-150700-scratchA';
    const scratchFromA = makeRun('20261128-150700-scratchA', {
      runDir: scratchDir,
      cwd: `${scratchDir}\\workspace`,
      originCwd: 'C:\\Home\\demo\\Documents\\Workspace-A',
      startedEpoch: 520,
    });
    const openedScratch = regWindowA.autoOpenNewRuns([scratchFromA], true, workspaceA, winOpts);
    assert.equal(openedScratch.length, 1);
    assert.equal(regWindowA.size, 1, 'scratch run from A reuses finished panel in A');
    assert.equal(regWindowA.has(scratchFromA.runId), true);
    assert.equal(regWindowB.autoOpenNewRuns([scratchFromA], true, workspaceB, winOpts).length, 0);
    assert.equal(regEmpty.autoOpenNewRuns([scratchFromA], true, [], winOpts).length, 0);

    // Manual open still works in non-owning window B
    assert.ok(regWindowB.openOrReveal(crossRun, { preserveFocus: false }));
    assert.equal(regWindowB.has(crossRun.runId), true);
  });

  it('selects the most recent active run for status bar display and click resolution', () => {
    const finishedNewest = makeRun('20261125-233000-fin', { alive: false, status: 'ok', startedEpoch: 3000 });
    const activeOlder = makeRun('20261125-232000-old', { alive: true, startedEpoch: 2000 });
    const activeNewer = makeRun('20261125-232500-new', { alive: true, startedEpoch: 2500 });

    const runs = [finishedNewest, activeNewer, activeOlder];
    const statusRun = selectStatusBarActiveRun(runs);
    assert.equal(statusRun?.runId, activeNewer.runId);

    // Status bar click passes activeNewer.runDir (and fallback with undefined also resolves activeNewer)
    assert.equal(extractRunFromArg(activeNewer.runDir, runs, statusRun)?.runId, activeNewer.runId);
    assert.equal(extractRunFromArg(activeOlder.runId, runs, statusRun)?.runId, activeOlder.runId);
    assert.equal(extractRunFromArg(undefined, runs, statusRun)?.runId, activeNewer.runId);
  });

  it('keeps finished panel open while stopping its polling, cleans up on close/dispose, and keeps >6 user panels open', () => {
    const registry = new LiveProgressPanelRegistry<FakeRunPanel>(
      (run, opts) => new FakeRunPanel(run, opts.preserveFocus, opts.onDidClose),
    );

    // Open 8 concurrent runs -> do NOT auto-close user panels (>6 allowed)
    const eightRuns = Array.from({ length: 8 }, (_, idx) =>
      makeRun(`20261125-23400${idx}-run${idx}`, { startedEpoch: 4000 + idx }),
    );
    registry.autoOpenNewRuns(eightRuns, true, ['C:\\repo\\demo'], winPathOpts);
    assert.equal(registry.size, 8);
    assert.ok(registry.values().every(p => p.isPolling()));

    // Run 0 finishes while Runs 1..7 keep running
    const finished0: ParsedRun = {
      ...eightRuns[0],
      alive: false,
      status: 'ok',
      hasResponse: true,
      elapsedSeconds: 120,
    };
    registry.syncRuns([finished0, ...eightRuns.slice(1)]);

    const p0 = registry.get(eightRuns[0].runId)!;
    const p1 = registry.get(eightRuns[1].runId)!;
    assert.equal(registry.size, 8, 'finished panel must stay open');
    assert.equal(p0.isPolling(), false, 'finished panel must stop polling');
    assert.ok(p0.title.startsWith('✓ AGY · '), 'finished panel title updates indicator');
    assert.equal(p1.isPolling(), true, 'other active panels continue polling');

    // User closes Run 0's panel -> disposed and removed from registry map
    p0.simulateUserCloseTab();
    assert.equal(p0.disposed, true);
    assert.equal(registry.has(eightRuns[0].runId), false);
    assert.equal(registry.size, 7);

    // Disposing the registry disposes all remaining panels and clears the map
    const remaining = registry.values();
    registry.dispose();
    assert.equal(registry.size, 0);
    assert.ok(remaining.every(p => p.disposed && !p.isPolling()));
  });

  it('exercises LiveProgressPanelController end-to-end across two runs, inline JS syntax, file routing, and timer cleanup', async () => {
    interface FakeWebviewPanelInstance {
      viewType: string;
      title: string;
      viewColumn: number | undefined;
      visible: boolean;
      preserveFocusOnCreate: boolean;
      postedMessages: Array<{ type: string; meta?: { runId: string; alive: boolean; status: string }; [k: string]: unknown }>;
      revealCalls: Array<{ viewColumn: number | undefined; preserveFocus: boolean | undefined }>;
      disposed: boolean;
      webview: {
        html: string;
        postMessage: (msg: unknown) => Promise<boolean>;
        onDidReceiveMessage: (cb: (msg: unknown) => unknown) => { dispose: () => void };
      };
      onDidDispose: (cb: () => void) => { dispose: () => void };
      reveal: (viewColumn?: number, preserveFocus?: boolean) => void;
      dispose: () => void;
      emitMessage: (msg: unknown) => Promise<void>;
    }

    const createdPanels: FakeWebviewPanelInstance[] = [];
    const vscodeStub = {
      l10n: { t: formatL10nMessage },
      ViewColumn: { One: 1, Two: 2, Beside: -2 },
      window: {
        activeTextEditor: { viewColumn: 1 },
        showWarningMessage: async () => undefined,
        createWebviewPanel: (
          viewType: string,
          title: string,
          showOptions: { viewColumn: number; preserveFocus?: boolean },
        ): FakeWebviewPanelInstance => {
          const disposeListeners: Array<() => void> = [];
          const msgListeners: Array<(msg: unknown) => unknown> = [];
          const instance: FakeWebviewPanelInstance = {
            viewType,
            title,
            viewColumn: showOptions.viewColumn === -2 ? 2 : showOptions.viewColumn,
            visible: true,
            preserveFocusOnCreate: Boolean(showOptions.preserveFocus),
            postedMessages: [],
            revealCalls: [],
            disposed: false,
            webview: {
              html: '',
              postMessage: async (msg: unknown) => {
                instance.postedMessages.push(msg as FakeWebviewPanelInstance['postedMessages'][number]);
                return true;
              },
              onDidReceiveMessage: cb => {
                msgListeners.push(cb);
                return {
                  dispose: () => {
                    const idx = msgListeners.indexOf(cb);
                    if (idx >= 0) msgListeners.splice(idx, 1);
                  },
                };
              },
            },
            onDidDispose: cb => {
              disposeListeners.push(cb);
              return {
                dispose: () => {
                  const idx = disposeListeners.indexOf(cb);
                  if (idx >= 0) disposeListeners.splice(idx, 1);
                },
              };
            },
            reveal: (vc, pf) => {
              instance.revealCalls.push({ viewColumn: vc, preserveFocus: pf });
            },
            dispose: () => {
              if (instance.disposed) return;
              instance.disposed = true;
              for (const fn of [...disposeListeners]) {
                fn();
              }
            },
            emitMessage: async (msg: unknown) => {
              for (const fn of [...msgListeners]) {
                await fn(msg);
              }
            },
          };
          createdPanels.push(instance);
          return instance;
        },
      },
    };

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
      if (request === 'vscode') {
        return vscodeStub;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-multi-panel-'));
    try {
      // Load controller with stubbed vscode
      const panelModPath = require.resolve('../../liveProgressPanel');
      delete require.cache[panelModPath];
      const { LiveProgressPanelController } = require('../../liveProgressPanel') as typeof import('../../liveProgressPanel');

      const cwdA = path.join(tmpRoot, 'repo-a');
      const cwdB = path.join(tmpRoot, 'repo-b');
      const runDirA = path.join(tmpRoot, 'runs', '20261125-235000-runA');
      const runDirB = path.join(tmpRoot, 'runs', '20261125-235010-runB');
      fs.mkdirSync(cwdA, { recursive: true });
      fs.mkdirSync(cwdB, { recursive: true });
      fs.mkdirSync(runDirA, { recursive: true });
      fs.mkdirSync(runDirB, { recursive: true });
      fs.writeFileSync(path.join(cwdA, 'target.ts'), '// A\n', 'utf8');
      fs.writeFileSync(path.join(cwdB, 'target.ts'), '// B\n', 'utf8');
      fs.writeFileSync(
        path.join(runDirA, 'progress.jsonl'),
        '{"seq":1,"elapsed_s":1,"kind":"tool","tool":"read_file","target":"target.ts","line":"[agy 00:01] tool read_file target.ts"}\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(runDirB, 'progress.jsonl'),
        '{"seq":1,"elapsed_s":2,"kind":"cmd_start","tool":"run_command","cmd":"npm.cmd test","line":"[agy 00:02] cmd start: npm.cmd test"}\n',
        'utf8',
      );

      const openedFiles: string[] = [];
      const controller = new LiveProgressPanelController(
        {
          openFilePath: async fp => {
            openedFiles.push(fp);
          },
          openBrief: async () => undefined,
          openResponse: async () => undefined,
          openChanges: async () => undefined,
          openRunDir: async () => undefined,
          cancelRun: async () => undefined,
          getLiveChangeCounts: () => null,
          canCancelRun: () => false,
        },
        { appendLine: () => undefined } as unknown as import('vscode').OutputChannel,
      );

      const runA = makeRun('20261125-235000-runA', {
        runDir: runDirA,
        cwd: cwdA,
        briefTitle: 'Run Alpha Task',
      });
      const runB = makeRun('20261125-235010-runB', {
        runDir: runDirB,
        cwd: cwdB,
        briefTitle: 'Run Beta Task',
      });

      try {
        controller.show(runA);
        controller.show(runB);

        assert.equal(controller.getOpenCount(), 2);
        assert.equal(createdPanels.length, 2);
        assert.equal(createdPanels[0].title, '● AGY · Run Alpha Task');
        assert.equal(createdPanels[1].title, '● AGY · Run Beta Task');
        // Second panel reuses the side column (2) instead of splitting into a 3rd column
        assert.equal(createdPanels[0].viewColumn, 2);
        assert.equal(createdPanels[1].viewColumn, 2);

        // Validate inline <script> syntax and full-runId header DOM element
        const html = createdPanels[0].webview.html;
        assert.match(html, /id="subRunId"/);
        assert.match(html, /Run ID: /);
        const scriptMatch = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
        assert.ok(scriptMatch, 'expected inline script in webview HTML');
        assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));

        // Clicking Run A again reveals Panel 0 without touching Panel 1
        controller.show(runA);
        assert.equal(createdPanels.length, 2);
        assert.equal(createdPanels[0].revealCalls.length, 1);
        assert.equal(createdPanels[1].revealCalls.length, 0);

        // Both webviews report ready -> each receives its own run's snapshot
        await createdPanels[0].emitMessage({ type: 'ready' });
        await createdPanels[1].emitMessage({ type: 'ready' });
        assert.equal(createdPanels[0].postedMessages[0]?.meta?.runId, runA.runId);
        assert.equal(createdPanels[1].postedMessages[0]?.meta?.runId, runB.runId);

        // Relative file clicks route to each panel's own run cwd
        await createdPanels[0].emitMessage({ type: 'openFile', rawPath: 'target.ts' });
        await createdPanels[1].emitMessage({ type: 'openFile', rawPath: 'target.ts' });
        assert.deepEqual(openedFiles, [
          path.join(cwdA, 'target.ts'),
          path.join(cwdB, 'target.ts'),
        ]);

        // Run A finishes -> Panel A stays open with final state & updated title, Panel B stays running
        const finishedA: ParsedRun = {
          ...runA,
          alive: false,
          status: 'ok',
          hasResponse: true,
          elapsedSeconds: 45,
          finishedAt: '2026-11-28T14:05:00+08:00',
        };
        controller.syncRuns([finishedA, runB]);
        assert.equal(createdPanels[0].title, '✓ AGY · Run Alpha Task');
        assert.equal(createdPanels[0].disposed, false);
        const lastMsgA = createdPanels[0].postedMessages[createdPanels[0].postedMessages.length - 1];
        assert.equal(lastMsgA?.type, 'delta');
        assert.equal(lastMsgA?.meta?.alive, false);

        // Foreign new run does NOT auto-open or replace Panel A
        const runForeign = makeRun('20261128-140600-foreign', {
          runDir: path.join(tmpRoot, 'runs', '20261128-140600-foreign'),
          cwd: path.join(tmpRoot, 'unrelated-repo'),
          briefTitle: 'Foreign Task',
        });
        controller.autoOpenNewRuns([runForeign], true, [cwdA]);
        assert.equal(createdPanels.length, 2);
        assert.equal(controller.hasPanelForRun(runA.runId), true);

        // New owned Run C starts -> reuses finished Panel 0 in Column 2 with fresh snapshot & updated title
        const runDirC = path.join(tmpRoot, 'runs', '20261128-140610-runC');
        fs.mkdirSync(runDirC, { recursive: true });
        fs.writeFileSync(
          path.join(runDirC, 'progress.jsonl'),
          '{"seq":1,"elapsed_s":1,"kind":"tool","tool":"read_file","target":"target.ts","line":"[agy 00:01] tool read_file target.ts"}\n',
          'utf8',
        );
        const runC = makeRun('20261128-140610-runC', {
          runDir: runDirC,
          cwd: cwdA,
          briefTitle: 'Run Gamma Task',
          startedEpoch: 1795620000,
        });
        controller.autoOpenNewRuns([runC], true, [cwdA]);
        assert.equal(createdPanels.length, 2, 'must reuse Panel 0 in place');
        assert.equal(controller.hasPanelForRun(runA.runId), false);
        assert.equal(controller.hasPanelForRun(runC.runId), true);
        assert.equal(controller.hasPanelForRun(runB.runId), true);
        assert.equal(createdPanels[0].title, '● AGY · Run Gamma Task');
        const lastReveal0 = createdPanels[0].revealCalls[createdPanels[0].revealCalls.length - 1];
        assert.deepEqual(lastReveal0, { viewColumn: 2, preserveFocus: true });
        const lastSnapshot0 = createdPanels[0].postedMessages[createdPanels[0].postedMessages.length - 1];
        assert.equal(lastSnapshot0?.type, 'snapshot');
        assert.equal(lastSnapshot0?.meta?.runId, runC.runId);
        assert.equal(lastSnapshot0?.meta?.alive, true);

        // If a finished panel is tucked behind the user's active code tab in Column 1 (visible: false),
        // auto-reusing it must update silently WITHOUT calling reveal() so it never interrupts typing!
        const finishedC: ParsedRun = {
          ...runC,
          alive: false,
          status: 'ok',
          finishedAt: '2026-11-28T14:07:00+08:00',
        };
        controller.syncRuns([finishedC, runB]);
        createdPanels[0].viewColumn = 1;
        createdPanels[0].visible = false;
        const revealsBefore = createdPanels[0].revealCalls.length;

        const runDirD = path.join(tmpRoot, 'runs', '20261128-140710-runD');
        fs.mkdirSync(runDirD, { recursive: true });
        const runD = makeRun('20261128-140710-runD', {
          runDir: runDirD,
          cwd: cwdA,
          briefTitle: 'Run Delta Silent Reuse',
          startedEpoch: 1795620100,
        });
        controller.autoOpenNewRuns([runD], true, [cwdA]);
        assert.equal(controller.hasPanelForRun(runD.runId), true);
        assert.equal(createdPanels[0].title, '● AGY · Run Delta Silent Reuse');
        assert.equal(
          createdPanels[0].revealCalls.length,
          revealsBefore,
          'must NOT reveal hidden panel in active editor column during auto-open reuse',
        );

        // Closing Panel 0 now removes Run D cleanly while Panel B remains open
        createdPanels[0].dispose();
        assert.equal(controller.hasPanelForRun(runD.runId), false);
        assert.equal(controller.hasPanelForRun(runB.runId), true);
        assert.equal(controller.getOpenCount(), 1);
      } finally {
        controller.dispose();
        assert.equal(controller.getOpenCount(), 0);
      }
    } finally {
      modAny._load = origLoad;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('uses tabGroups.activeTabGroup.viewColumn fallback in rebindRun when activeTextEditor is undefined (non-text active tab)', () => {
    interface StubPanel {
      title: string;
      viewColumn: number | undefined;
      visible: boolean;
      revealCalls: Array<{ viewColumn: number | undefined; preserveFocus: boolean | undefined }>;
      webview: {
        html: string;
        postMessage: (msg: unknown) => Promise<boolean>;
        onDidReceiveMessage: (cb: (msg: unknown) => unknown) => { dispose: () => void };
      };
      onDidDispose: (cb: () => void) => { dispose: () => void };
      reveal: (viewColumn?: number, preserveFocus?: boolean) => void;
      dispose: () => void;
    }

    const createdPanels: StubPanel[] = [];
    const vscodeStub = {
      l10n: { t: formatL10nMessage },
      ViewColumn: { One: 1, Two: 2, Beside: -2 },
      window: {
        // Non-text active tab (e.g. Settings UI, notebook, custom editor, webview) in Column 1
        activeTextEditor: undefined as { viewColumn: number } | undefined,
        tabGroups: {
          activeTabGroup: { viewColumn: 1 },
        },
        showWarningMessage: async () => undefined,
        createWebviewPanel: (
          _viewType: string,
          title: string,
          showOptions: { viewColumn: number; preserveFocus?: boolean },
        ): StubPanel => {
          const disposeListeners: Array<() => void> = [];
          const panel: StubPanel = {
            title,
            viewColumn: showOptions.viewColumn === -2 ? 2 : showOptions.viewColumn,
            visible: true,
            revealCalls: [],
            webview: {
              html: '',
              postMessage: async () => true,
              onDidReceiveMessage: () => ({ dispose: () => undefined }),
            },
            onDidDispose: cb => {
              disposeListeners.push(cb);
              return { dispose: () => undefined };
            },
            reveal: (vc, pf) => {
              panel.revealCalls.push({ viewColumn: vc, preserveFocus: pf });
            },
            dispose: () => {
              for (const fn of [...disposeListeners]) fn();
            },
          };
          createdPanels.push(panel);
          return panel;
        },
      },
    };

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
      if (request === 'vscode') {
        return vscodeStub;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-rebind-nontext-'));
    try {
      delete require.cache[require.resolve('../../liveProgressPanel')];
      const { LiveProgressPanelController } = require('../../liveProgressPanel') as typeof import('../../liveProgressPanel');

      const cwdA = path.join(tmpRoot, 'repo-a');
      const runDirA = path.join(tmpRoot, 'runs', '20261128-191000-rA');
      const runDirB = path.join(tmpRoot, 'runs', '20261128-191010-rB');
      fs.mkdirSync(cwdA, { recursive: true });
      fs.mkdirSync(runDirA, { recursive: true });
      fs.mkdirSync(runDirB, { recursive: true });

      const controller = new LiveProgressPanelController(
        {
          openFilePath: async () => undefined,
          openBrief: async () => undefined,
          openResponse: async () => undefined,
          openChanges: async () => undefined,
          openRunDir: async () => undefined,
          cancelRun: async () => undefined,
          getLiveChangeCounts: () => null,
          canCancelRun: () => false,
        },
        { appendLine: () => undefined } as unknown as import('vscode').OutputChannel,
      );

      try {
        const finishedA = makeRun('20261128-191000-rA', {
          runDir: runDirA,
          cwd: cwdA,
          alive: false,
          status: 'ok',
          briefTitle: 'Finished Panel',
          finishedAt: '2026-11-28T19:10:05+08:00',
        });
        controller.show(finishedA, { viewColumn: 1 });
        assert.equal(createdPanels.length, 1);
        // Panel is tucked behind the user's active Settings/Notebook/Webview tab in Column 1
        createdPanels[0].viewColumn = 1;
        createdPanels[0].visible = false;
        const revealsBefore = createdPanels[0].revealCalls.length;

        const runB = makeRun('20261128-191010-rB', {
          runDir: runDirB,
          cwd: cwdA,
          alive: true,
          status: 'running',
          briefTitle: 'Reuse Behind Settings',
          startedEpoch: 1795864210,
        });
        controller.autoOpenNewRuns([runB], true, [cwdA]);

        assert.equal(createdPanels.length, 1, 'must reuse existing finished panel in place');
        assert.equal(createdPanels[0].title, '● AGY · Reuse Behind Settings');
        assert.equal(
          createdPanels[0].revealCalls.length,
          revealsBefore,
          'must NOT reveal hidden panel in activeTabGroup column when activeTextEditor is undefined',
        );
      } finally {
        controller.dispose();
      }
    } finally {
      modAny._load = origLoad;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('uses tabGroups.activeTabGroup.viewColumn fallback in resolveNewPanelColumn so new panels never cover an active non-text tab', () => {
    const requestedColumns: number[] = [];
    const createdPanels: Array<{
      viewColumn: number | undefined;
      visible: boolean;
      dispose: () => void;
    }> = [];

    const vscodeStub = {
      l10n: { t: formatL10nMessage },
      ViewColumn: { One: 1, Two: 2, Beside: -2 },
      window: {
        // Non-text active tab (e.g. Settings UI, notebook, custom editor, webview) in Column 1
        activeTextEditor: undefined as { viewColumn: number } | undefined,
        tabGroups: {
          activeTabGroup: { viewColumn: 1 },
        },
        showWarningMessage: async () => undefined,
        createWebviewPanel: (
          _viewType: string,
          _title: string,
          showOptions: { viewColumn: number; preserveFocus?: boolean },
        ) => {
          requestedColumns.push(showOptions.viewColumn);
          const disposeListeners: Array<() => void> = [];
          const panel = {
            title: _title,
            viewColumn: showOptions.viewColumn === -2 ? 2 : showOptions.viewColumn,
            visible: true,
            webview: {
              html: '',
              postMessage: async () => true,
              onDidReceiveMessage: () => ({ dispose: () => undefined }),
            },
            onDidDispose: (cb: () => void) => {
              disposeListeners.push(cb);
              return { dispose: () => undefined };
            },
            reveal: () => undefined,
            dispose: () => {
              for (const fn of [...disposeListeners]) fn();
            },
          };
          createdPanels.push(panel);
          return panel;
        },
      },
    };

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
      if (request === 'vscode') {
        return vscodeStub;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-col-nontext-'));
    try {
      delete require.cache[require.resolve('../../liveProgressPanel')];
      const { LiveProgressPanelController } = require('../../liveProgressPanel') as typeof import('../../liveProgressPanel');

      const cwdA = path.join(tmpRoot, 'repo-a');
      const runDir1 = path.join(tmpRoot, 'runs', '20261128-191100-r1');
      const runDir2 = path.join(tmpRoot, 'runs', '20261128-191101-r2');
      const runDir3 = path.join(tmpRoot, 'runs', '20261128-191102-r3');
      fs.mkdirSync(cwdA, { recursive: true });
      fs.mkdirSync(runDir1, { recursive: true });
      fs.mkdirSync(runDir2, { recursive: true });
      fs.mkdirSync(runDir3, { recursive: true });

      const controller = new LiveProgressPanelController(
        {
          openFilePath: async () => undefined,
          openBrief: async () => undefined,
          openResponse: async () => undefined,
          openChanges: async () => undefined,
          openRunDir: async () => undefined,
          cancelRun: async () => undefined,
          getLiveChangeCounts: () => null,
          canCancelRun: () => false,
        },
        { appendLine: () => undefined } as unknown as import('vscode').OutputChannel,
      );

      try {
        // Active Run 1 panel lives in Column 1 (hidden behind the user's Settings/Webview tab in Column 1)
        const run1 = makeRun('20261128-191100-r1', { runDir: runDir1, cwd: cwdA, startedEpoch: 100 });
        controller.show(run1, { viewColumn: 1 });
        createdPanels[0].viewColumn = 1;
        createdPanels[0].visible = false;

        // Second concurrent Run 2 auto-opens -> must NOT reuse Column 1 (active non-text tab column!); must use Beside (-2 -> Col 2)
        const run2 = makeRun('20261128-191101-r2', { runDir: runDir2, cwd: cwdA, startedEpoch: 101 });
        controller.autoOpenNewRuns([run2], true, [cwdA]);
        assert.equal(
          requestedColumns[1],
          vscodeStub.ViewColumn.Beside,
          'must open Beside instead of reusing activeTabGroup Column 1 when activeTextEditor is undefined',
        );
        assert.equal(createdPanels[1].viewColumn, 2);

        // Third concurrent Run 3 auto-opens -> now reuses side Column 2 (different from activeTabGroup Column 1)
        const run3 = makeRun('20261128-191102-r3', { runDir: runDir3, cwd: cwdA, startedEpoch: 102 });
        controller.autoOpenNewRuns([run3], true, [cwdA]);
        assert.equal(requestedColumns[2], 2);
      } finally {
        controller.dispose();
      }
    } finally {
      modAny._load = origLoad;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
