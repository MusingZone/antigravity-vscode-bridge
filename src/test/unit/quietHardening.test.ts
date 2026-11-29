import assert from 'node:assert/strict';
import * as fs from 'fs';
import Module from 'node:module';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { formatL10nMessage } from '../../core/l10n';
import {
  checkForNewerInstalledVersion,
  compareSemver,
} from '../../core/extensionVersionCheck';
import { findLegacyInstalls } from '../../core/legacyMigration';
import {
  GlobalStateLike,
  NOTIFIED_TOASTS_STATE_KEY,
  TOAST_MARKER_FILENAME,
  ToastDedupeStore,
} from '../../core/notificationDedupe';
import {
  classifyRunFinish,
  formatNotificationDiagLine,
  isPostActivationRun,
  isStartupBacklogRun,
  planCoalescedFinishToasts,
  planCoalescedStatusBarFlashes,
  planRunFinishNotification,
  shouldDeferRunFinishEvaluation,
} from '../../core/notificationPolicy';
import { ParsedRun, parseRunDirectory } from '../../core/runParser';
import { isRunRelevantToWorkspaceForScm } from '../../core/workspaceOwnership';

function makeRun(id: string, overrides: Partial<ParsedRun> = {}): ParsedRun {
  return {
    runId: id,
    runDir: path.resolve(`C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\${id}`),
    source: 'wrapper',
    status: 'ok',
    alive: false,
    model: 'gemini-2.5-pro-xhigh',
    requestedModel: 'gemini-2.5-pro-xhigh',
    cwd: 'C:\\repo\\target-b',
    originCwd: 'C:\\ws\\origin-a',
    startedEpoch: 1795860000,
    startedAt: '2026-11-28T18:00:00+08:00',
    finishedAt: '2026-11-28T18:02:00+08:00',
    elapsedSeconds: 120,
    lastProgressLine: 'done status=ok duration=120s',
    lastProgressKind: 'done',
    lastActivitySummary: null,
    warnings: [],
    hasCriticalWarning: false,
    summaryDetail: null,
    conversationId: `conv-${id}`,
    pid: 1000,
    childPid: 1001,
    lockFile: null,
    changeCounts: { added: 0, modified: 1, deleted: 0, total: 1 },
    briefTitle: `Task ${id}`,
    hasBrief: true,
    hasResponse: true,
    hasChangesJson: true,
    hasSummary: true,
    summaryUnreadable: false,
    metaUnreadable: false,
    hasCancelMarker: false,
    finishedEpochMs: 1795860120000,
    summaryMtimeMs: 1795860120000,
    ...overrides,
  };
}

function makeFakeGlobalState(initial: Record<string, unknown> = {}): GlobalStateLike & {
  backing: Record<string, unknown>;
} {
  const backing: Record<string, unknown> = { ...initial };
  return {
    backing,
    get: <T>(key: string) => backing[key] as T | undefined,
    update: (key: string, value: unknown) => {
      backing[key] = value;
    },
  };
}

describe('v0.2.7 quiet hardening: partial summaries, cancel markers, dedupe, coalescing, and version check', () => {
  it('never treats live runs with missing or half-written summary.json as failed, and recognizes cancel.json', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-partial-'));
    try {
      // 1. Live run whose process is alive while summary.json is half-written AND meta.finished_at was just set
      const liveMidWrite = path.join(tmpRoot, '20261128-181000-midwrite');
      fs.mkdirSync(liveMidWrite, { recursive: true });
      fs.writeFileSync(
        path.join(liveMidWrite, 'run_meta.json'),
        JSON.stringify({
          run_id: '20261128-181000-midwrite',
          pid: 4242,
          cwd: 'C:\\repo\\a',
          origin_cwd: 'C:\\ws\\a',
          started_epoch: 1795860600,
          finished_at: '2026-11-28T18:10:30+08:00',
          status: 'ok',
        }),
        'utf8',
      );
      fs.writeFileSync(path.join(liveMidWrite, 'summary.json'), '{"status": "ok", "trunc', 'utf8');

      const parsedLive = parseRunDirectory(liveMidWrite, { pidAliveFn: pid => pid === 4242 });
      assert.ok(parsedLive);
      assert.equal(parsedLive.alive, true, 'live process with mid-write summary must stay alive');
      assert.equal(parsedLive.status, 'running');
      assert.equal(parsedLive.hasSummary, false);
      assert.equal(parsedLive.summaryUnreadable, true);

      // 2. Process just exited while summary.json is still mid-write -> finalizing (deferred, NOT stopped_without_summary)
      const parsedMidDead = parseRunDirectory(liveMidWrite, { pidAliveFn: () => false });
      assert.ok(parsedMidDead);
      assert.equal(parsedMidDead.alive, false);
      assert.equal(parsedMidDead.hasSummary, false);
      assert.equal(parsedMidDead.summaryUnreadable, true);
      assert.equal(shouldDeferRunFinishEvaluation(parsedMidDead), true);

      // 3. Cross-window cancel: cancel.json exists without summary.json -> status === 'cancelled' (silent!)
      const cancelledDir = path.join(tmpRoot, '20261128-181100-cancelled');
      fs.mkdirSync(cancelledDir, { recursive: true });
      fs.writeFileSync(
        path.join(cancelledDir, 'run_meta.json'),
        JSON.stringify({
          run_id: '20261128-181100-cancelled',
          pid: 999999,
          cwd: 'C:\\repo\\a',
          origin_cwd: 'C:\\ws\\a',
          started_epoch: 1795860660,
          finished_at: null,
          status: 'running',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(cancelledDir, 'cancel.json'),
        JSON.stringify({ cancelled: true, reason: 'cancelled from VS Code' }),
        'utf8',
      );
      const parsedCancelled = parseRunDirectory(cancelledDir, { pidAliveFn: () => false });
      assert.ok(parsedCancelled);
      assert.equal(parsedCancelled.alive, false);
      assert.equal(parsedCancelled.status, 'cancelled');
      assert.equal(parsedCancelled.hasCancelMarker, true);
      assert.equal(classifyRunFinish(parsedCancelled).severity, 'silent');
      assert.equal(classifyRunFinish(parsedCancelled).isCancelled, true);

      // 4. Process exited cleanly after emitting progress.jsonl done record, before summary.json existed -> uses done status
      const doneProgDir = path.join(tmpRoot, '20261128-181200-doneprog');
      fs.mkdirSync(doneProgDir, { recursive: true });
      fs.writeFileSync(
        path.join(doneProgDir, 'run_meta.json'),
        JSON.stringify({
          run_id: '20261128-181200-doneprog',
          pid: 999999,
          cwd: 'C:\\repo\\a',
          origin_cwd: 'C:\\ws\\a',
          started_epoch: 1795860720,
          finished_at: null,
          status: 'running',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(doneProgDir, 'progress.jsonl'),
        '{"seq":1,"elapsed_s":5.0,"kind":"done","status":"ok","line":"[agy 00:05] done status=ok"}\n',
        'utf8',
      );
      const parsedDoneProg = parseRunDirectory(doneProgDir, { pidAliveFn: () => false });
      assert.ok(parsedDoneProg);
      assert.equal(parsedDoneProg.status, 'ok');
      assert.equal(shouldDeferRunFinishEvaluation(parsedDoneProg), true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('persists toast dedupe across reloads (globalState) and across multiple windows (atomic runDir marker)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-dedupe-'));
    try {
      const runDir = path.join(tmpRoot, '20261128-181500-err1');
      fs.mkdirSync(runDir, { recursive: true });

      const gsWindowA = makeFakeGlobalState();
      const gsWindowB = makeFakeGlobalState();
      const storeA = new ToastDedupeStore(gsWindowA);
      const storeB = new ToastDedupeStore(gsWindowB);

      // Window A claims the toast atomically -> creates marker file + writes globalState
      const claimA1 = storeA.tryClaimToast(runDir, '20261128-181500-err1', 'timeout', { level: 'error' });
      assert.equal(claimA1.claimed, true);
      assert.equal(claimA1.reason, 'claimed');
      assert.equal(fs.existsSync(path.join(runDir, TOAST_MARKER_FILENAME)), true);
      assert.ok(gsWindowA.backing[NOTIFIED_TOASTS_STATE_KEY]);

      // Repeat claim in Window A -> suppressed by memory
      const claimA2 = storeA.tryClaimToast(runDir, '20261128-181500-err1', 'timeout', { level: 'error' });
      assert.equal(claimA2.claimed, false);
      assert.equal(claimA2.reason, 'already-notified-memory');

      // Independent Window B (separate globalState) -> suppressed by cross-window atomic marker
      const claimB = storeB.tryClaimToast(runDir, '20261128-181500-err1', 'timeout', { level: 'error' });
      assert.equal(claimB.claimed, false);
      assert.equal(claimB.reason, 'already-notified-marker');

      // Reloaded Window A (same globalState, even if marker file were removed) -> suppressed by globalState
      fs.unlinkSync(path.join(runDir, TOAST_MARKER_FILENAME));
      const storeAReloaded = new ToastDedupeStore(gsWindowA);
      const claimReload = storeAReloaded.tryClaimToast(runDir, '20261128-181500-err1', 'timeout', { level: 'error' });
      assert.equal(claimReload.claimed, false);
      assert.equal(claimReload.reason, 'already-notified-globalState');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('coalesces multiple problem toasts into one combined toast and coalesces silent status-bar flashes', () => {
    const winOpts = { platform: 'win32' as const, homeDir: 'C:\\Home\\demo', env: {} };
    const ws = ['C:\\ws\\origin-a'];

    const warnRun = makeRun('r-warn', {
      status: 'ok_with_warning',
      briefTitle: 'First task downgraded',
      startedEpoch: 100,
      warnings: [{ code: 'MODEL_DOWNGRADE', requested_model: 'gemini-2.5-pro-xhigh', fallback_model: 'gemini-2.5-pro-high' }],
      hasCriticalWarning: true,
    });
    const errRun = makeRun('r-err', {
      status: 'timeout',
      briefTitle: 'Second task timed out',
      startedEpoch: 90,
    });
    const errRun2 = makeRun('r-err2', {
      status: 'auth_required',
      briefTitle: 'Third task needs auth',
      startedEpoch: 110,
    });

    const pWarn = planRunFinishNotification(warnRun, { mode: 'problems', workspaceFolders: ws, pathOptions: winOpts });
    const pErr = planRunFinishNotification(errRun, { mode: 'problems', workspaceFolders: ws, pathOptions: winOpts });
    const pErr2 = planRunFinishNotification(errRun2, { mode: 'problems', workspaceFolders: ws, pathOptions: winOpts });
    assert.equal(pWarn.kind, 'toast');
    assert.equal(pErr.kind, 'toast');
    assert.equal(pErr2.kind, 'toast');
    if (pWarn.kind !== 'toast' || pErr.kind !== 'toast' || pErr2.kind !== 'toast') {
      throw new Error('expected toast plans');
    }

    // Single toast stays unchanged
    const single = planCoalescedFinishToasts([{ run: warnRun, plan: pWarn }]);
    assert.ok(single);
    assert.equal(single.coalesced, false);
    assert.equal(single.level, 'warning');
    assert.equal(single.message, pWarn.message);

    // Three problem runs coalesce into ONE error toast with highest-severity newest run as primary
    const batch = planCoalescedFinishToasts([
      { run: warnRun, plan: pWarn },
      { run: errRun, plan: pErr },
      { run: errRun2, plan: pErr2 },
    ]);
    assert.ok(batch);
    assert.equal(batch.coalesced, true);
    assert.equal(batch.level, 'error');
    assert.equal(batch.primaryRun.runId, 'r-err2');
    assert.equal(batch.runs.length, 3);
    assert.match(batch.message, /Antigravity has 3 runs needing attention/);
    assert.deepEqual(batch.actions, ['Focus Runs Monitor', 'Live Progress']);

    // Silent status bar flashes coalesce cleanly
    const s1 = planRunFinishNotification(makeRun('s1', { status: 'ok' }), {
      mode: 'problems',
      workspaceFolders: ws,
      pathOptions: winOpts,
    });
    const s2 = planRunFinishNotification(makeRun('s2', { status: 'ok' }), {
      mode: 'problems',
      workspaceFolders: ws,
      pathOptions: winOpts,
    });
    assert.equal(s1.kind, 'statusBar');
    assert.equal(s2.kind, 'statusBar');
    if (s1.kind === 'statusBar' && s2.kind === 'statusBar') {
      const mergedFlash = planCoalescedStatusBarFlashes([s1, s2]);
      assert.equal(mergedFlash?.text, '$(check) AGY finished 2 runs');
    }

    // Startup backlog helper detects pre-activation mtimes while tolerating same-second timestamps
    const activatedAt = 1_795_861_000_000;
    assert.equal(isStartupBacklogRun(makeRun('old', { summaryMtimeMs: activatedAt - 5000 }), activatedAt), true);
    assert.equal(isStartupBacklogRun(makeRun('fresh', { summaryMtimeMs: activatedAt + 100 }), activatedAt), false);
    assert.equal(isStartupBacklogRun(makeRun('live', { alive: true, summaryMtimeMs: null }), activatedAt), false);

    // Diagnostics formatter includes runId, severity, plan, decision, reason
    const diag = formatNotificationDiagLine({
      runId: 'r-err',
      status: 'timeout',
      severity: 'error',
      mode: 'problems',
      planKind: 'toast',
      decision: 'shown',
      level: 'error',
      reason: '执行超时',
    });
    assert.match(diag, /^\[Notify\] run=r-err status=timeout severity=error mode=problems plan=toast decision=shown level=error reason=执行超时$/);
  });

  it('scopes SCM relevance to owning or target-cwd workspaces and detects outdated extension hosts via extensions.json', () => {
    const winOpts = { platform: 'win32' as const, homeDir: 'C:\\Home\\demo', env: {} };
    const crossRun = makeRun('cross', {
      originCwd: 'C:\\ws\\origin-a',
      cwd: 'C:\\repo\\target-b',
    });
    assert.equal(isRunRelevantToWorkspaceForScm(crossRun, ['C:\\ws\\origin-a'], winOpts), true);
    assert.equal(isRunRelevantToWorkspaceForScm(crossRun, ['C:\\repo\\target-b'], winOpts), true);
    assert.equal(isRunRelevantToWorkspaceForScm(crossRun, ['C:\\repo\\unrelated-c'], winOpts), false);
    assert.equal(isRunRelevantToWorkspaceForScm(crossRun, [], winOpts), false);

    // Semver and extensions.json version check
    assert.ok(compareSemver('0.2.8', '0.2.7') > 0);
    assert.ok(compareSemver('0.2.7', '0.2.7') === 0);
    assert.ok(compareSemver('0.2.6', '0.2.7') < 0);

    const tmpExtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-extver-'));
    try {
      const EXT_ID = 'MusingZone.antigravity-vscode-bridge';
      const runningExtDir = path.join(tmpExtRoot, 'musingzone.antigravity-vscode-bridge-0.2.7');
      fs.mkdirSync(runningExtDir, { recursive: true });

      // No extensions.json (dev host) -> never outdated
      assert.equal(checkForNewerInstalledVersion('0.2.7', runningExtDir, EXT_ID).outdated, false);

      // Same version in extensions.json -> not outdated
      fs.writeFileSync(
        path.join(tmpExtRoot, 'extensions.json'),
        JSON.stringify([{ identifier: { id: 'musingzone.antigravity-vscode-bridge' }, version: '0.2.7' }]),
        'utf8',
      );
      assert.equal(checkForNewerInstalledVersion('0.2.7', runningExtDir, EXT_ID).outdated, false);

      // Newer version installed in extensions.json -> outdated: true
      fs.writeFileSync(
        path.join(tmpExtRoot, 'extensions.json'),
        JSON.stringify([{ identifier: { id: 'musingzone.antigravity-vscode-bridge' }, version: '0.2.8' }]),
        'utf8',
      );
      const res = checkForNewerInstalledVersion('0.2.7', runningExtDir, EXT_ID);
      assert.equal(res.outdated, true);
      assert.equal(res.installedVersion, '0.2.8');

      // Rolled back to older version -> not outdated
      fs.writeFileSync(
        path.join(tmpExtRoot, 'extensions.json'),
        JSON.stringify([{ identifier: { id: 'musingzone.antigravity-vscode-bridge' }, version: '0.2.6' }]),
        'utf8',
      );
      assert.equal(checkForNewerInstalledVersion('0.2.7', runningExtDir, EXT_ID).outdated, false);
    } finally {
      fs.rmSync(tmpExtRoot, { recursive: true, force: true });
    }
  });

  it('Marketplace build yields to a still-enabled side-loaded local.antigravity-bridge, but never to itself', () => {
    const installed = new Set(['local.antigravity-bridge']);
    const isInstalled = (id: string) => installed.has(id);
    assert.deepEqual(findLegacyInstalls('MusingZone.antigravity-vscode-bridge', isInstalled), ['local.antigravity-bridge']);
    assert.deepEqual(findLegacyInstalls('LOCAL.antigravity-bridge', isInstalled), []);
    installed.clear();
    assert.deepEqual(findLegacyInstalls('MusingZone.antigravity-vscode-bridge', isInstalled), []);
  });

  it('RunMonitorController end-to-end: settle grace suppresses partial-summary false errors, coalesces concurrent problem toasts, dedupes across 2 windows, suppresses startup backlog, and logs diagnostics', async () => {
    const infoToasts: Array<{ msg: string; actions: string[] }> = [];
    const warnToasts: Array<{ msg: string; actions: string[] }> = [];
    const errorToasts: Array<{ msg: string; actions: string[] }> = [];
    const statusBarMessages: Array<{ text: string; timeoutMs: number | undefined }> = [];
    const outputLines: string[] = [];

    let configuredMode: unknown = 'problems';
    let currentWorkspaceFolders: Array<{ uri: { scheme: string; fsPath: string } }> = [];
    let currentRunsDir = '';

    class FakeEventEmitter<T> {
      public readonly event = () => ({ dispose: () => undefined });
      public fire(_val?: T): void {}
      public dispose(): void {}
    }
    class FakeTreeItem {
      constructor(public label?: string, public collapsibleState?: number) {}
    }
    class FakeMarkdownString {
      public value = '';
      public supportThemeIcons = false;
      public appendMarkdown(s: string): this {
        this.value += s;
        return this;
      }
    }
    class FakeThemeIcon {
      constructor(public readonly id: string, public readonly color?: unknown) {}
    }
    class FakeThemeColor {
      constructor(public readonly id: string) {}
    }

    const vscodeStub = {
      l10n: { t: formatL10nMessage },
      EventEmitter: FakeEventEmitter,
      TreeItem: FakeTreeItem,
      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
      MarkdownString: FakeMarkdownString,
      ThemeIcon: FakeThemeIcon,
      ThemeColor: FakeThemeColor,
      StatusBarAlignment: { Left: 1, Right: 2 },
      ViewColumn: { One: 1, Two: 2, Beside: -2 },
      Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
      workspace: {
        get workspaceFolders() {
          return currentWorkspaceFolders;
        },
        getConfiguration: (section?: string) => ({
          get: <T>(key: string, defaultValue?: T): T => {
            if (section === 'antigravityBridge' && key === 'runsDir') {
              return currentRunsDir as unknown as T;
            }
            if (section === 'antigravityBridge' && key === 'notifications.onRunFinished') {
              return configuredMode as T;
            }
            if (section === 'antigravity' && key === 'liveProgress.autoOpen') {
              return false as unknown as T;
            }
            return defaultValue as T;
          },
        }),
      },
      window: {
        createStatusBarItem: () => ({
          name: '',
          text: '',
          tooltip: undefined,
          command: undefined,
          backgroundColor: undefined,
          show: () => undefined,
          hide: () => undefined,
          dispose: () => undefined,
        }),
        setStatusBarMessage: (text: string, hideAfterTimeout?: number) => {
          statusBarMessages.push({ text, timeoutMs: hideAfterTimeout });
          return { dispose: () => undefined };
        },
        showInformationMessage: async (msg: string, ...actions: string[]) => {
          infoToasts.push({ msg, actions });
          return undefined;
        },
        showWarningMessage: async (msg: string, ...actions: string[]) => {
          warnToasts.push({ msg, actions });
          return undefined;
        },
        showErrorMessage: async (msg: string, ...actions: string[]) => {
          errorToasts.push({ msg, actions });
          return undefined;
        },
      },
      commands: { executeCommand: async () => undefined },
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

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-quiet-e2e-'));
    try {
      const runsDir = path.join(tmpRoot, 'runs');
      const wsParent = path.join(tmpRoot, 'ws');
      const wsChild = path.join(wsParent, 'origin-a');
      const repoTarget = path.join(tmpRoot, 'repo-target');
      fs.mkdirSync(runsDir, { recursive: true });
      fs.mkdirSync(wsChild, { recursive: true });
      fs.mkdirSync(repoTarget, { recursive: true });
      currentRunsDir = runsDir;

      for (const rel of ['../../runMonitor', '../../liveProgressPanel', '../../scmView']) {
        delete require.cache[require.resolve(rel)];
      }
      const { RunMonitorController } = require('../../runMonitor') as typeof import('../../runMonitor');

      const fakeScm = {
        onDidUpdate: () => ({ dispose: () => undefined }),
        syncWithRuns: () => undefined,
        getLiveChangeCounts: () => null,
        getSelectedRun: () => undefined,
        getUnacceptedCount: () => 0,
        selectRun: () => undefined,
        openAllChanges: async () => undefined,
      } as unknown as import('../../scmView').AntigravityScmController;

      const fakeOutput = {
        appendLine: (line: string) => {
          outputLines.push(line);
        },
      } as unknown as import('vscode').OutputChannel;

      let fakeNow = Date.now();
      const writeJsonAtFakeNow = (filePath: string, obj: unknown) => {
        fs.writeFileSync(filePath, JSON.stringify(obj), 'utf8');
        const tsSec = fakeNow / 1000;
        fs.utimesSync(filePath, tsSec, tsSec);
      };
      const resetCaptured = () => {
        infoToasts.length = 0;
        warnToasts.length = 0;
        errorToasts.length = 0;
        statusBarMessages.length = 0;
        outputLines.length = 0;
      };

      // Pre-existing finished error run BEFORE window starts (startup backlog)
      const preDir = path.join(runsDir, '20261128-180000-backlog');
      fs.mkdirSync(preDir, { recursive: true });
      fs.writeFileSync(path.join(preDir, 'brief.md'), '# Backlog timeout', 'utf8');
      fs.writeFileSync(
        path.join(preDir, 'run_meta.json'),
        JSON.stringify({
          run_id: '20261128-180000-backlog',
          pid: 999999,
          cwd: repoTarget,
          origin_cwd: wsChild,
          started_epoch: Math.floor(fakeNow / 1000) - 600,
          finished_at: new Date(fakeNow - 300_000).toISOString(),
          status: 'timeout',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(preDir, 'summary.json'),
        JSON.stringify({ status: 'timeout', cwd: repoTarget, origin_cwd: wsChild, warnings: [] }),
        'utf8',
      );

      currentWorkspaceFolders = [{ uri: { scheme: 'file', fsPath: wsChild } }];
      const gsWin1 = makeFakeGlobalState();
      const mon1 = new RunMonitorController(
        { globalState: gsWin1 } as unknown as import('vscode').ExtensionContext,
        '',
        fakeScm,
        fakeOutput,
        {
          nowFn: () => fakeNow,
          finalizeGraceMs: 4000,
          toastCoalesceMs: 30,
          disableWatchers: true,
        },
      );

      try {
        // 1. Startup backlog must NOT toast and must log startup-backlog
        mon1.refreshNow();
        await mon1.flushPendingToasts();
        assert.equal(infoToasts.length + warnToasts.length + errorToasts.length, 0);
        assert.ok(outputLines.some(l => l.includes('startup-backlog suppressed=1')));

        // 2. Partial summary / mid-write race on a healthy run -> ZERO error toast!
        resetCaptured();
        const raceDir = path.join(runsDir, '20261128-181000-race-ok');
        fs.mkdirSync(raceDir, { recursive: true });
        fs.writeFileSync(path.join(raceDir, 'brief.md'), '# Healthy run with slow summary', 'utf8');
        fs.writeFileSync(
          path.join(raceDir, 'run_meta.json'),
          JSON.stringify({
            run_id: '20261128-181000-race-ok',
            pid: process.pid,
            cwd: repoTarget,
            origin_cwd: wsChild,
            started_epoch: Math.floor(fakeNow / 1000),
            finished_at: null,
            status: 'running',
          }),
          'utf8',
        );
        mon1.refreshNow();

        // Simulate transient unreadable run_meta.json while live -> deferred, NO error toast!
        fs.writeFileSync(path.join(raceDir, 'run_meta.json'), '{truncated', 'utf8');
        fs.writeFileSync(path.join(raceDir, 'progress.jsonl'), '{"seq":1,"kind":"start","line":"start"}\n', 'utf8');
        fakeNow += 1000;
        mon1.refreshNow();
        await mon1.flushPendingToasts();
        assert.equal(errorToasts.length, 0, 'transient unreadable run_meta.json must not fire error toast');
        assert.ok(outputLines.some(l => l.includes('decision=deferred')));

        // Wrapper exits & writes half-written summary.json -> still deferred!
        fs.writeFileSync(
          path.join(raceDir, 'run_meta.json'),
          JSON.stringify({
            run_id: '20261128-181000-race-ok',
            pid: 999999,
            cwd: repoTarget,
            origin_cwd: wsChild,
            started_epoch: Math.floor(fakeNow / 1000) - 5,
            finished_at: new Date(fakeNow).toISOString(),
            status: 'ok',
          }),
          'utf8',
        );
        fs.writeFileSync(path.join(raceDir, 'summary.json'), '{"status": "ok_with_warn', 'utf8');
        fakeNow += 1000;
        mon1.refreshNow();
        await mon1.flushPendingToasts();
        assert.equal(errorToasts.length, 0, 'half-written summary.json must not fire error toast');

        // Summary finishes flushing as ok_with_warning (SUBAGENT_ACTIONS_UNLISTED only) -> silent status-bar flash, ZERO toast!
        fs.writeFileSync(
          path.join(raceDir, 'summary.json'),
          JSON.stringify({
            status: 'ok_with_warning',
            cwd: repoTarget,
            origin_cwd: wsChild,
            warnings: [{ code: 'SUBAGENT_ACTIONS_UNLISTED' }],
          }),
          'utf8',
        );
        fakeNow += 500;
        mon1.refreshNow();
        await mon1.flushPendingToasts();
        assert.equal(infoToasts.length + warnToasts.length + errorToasts.length, 0);
        assert.equal(statusBarMessages.length, 1);
        assert.match(statusBarMessages[0].text, /AGY done: Healthy run with slow summary/);
        assert.ok(outputLines.some(l => l.includes('run=20261128-181000-race-ok') && l.includes('plan=statusBar')));

        // 3. Coalescing: 2 problem runs finish within the coalesce window -> ONE combined toast!
        resetCaptured();
        for (const id of ['20261128-181100-p1', '20261128-181101-p2']) {
          const d = path.join(runsDir, id);
          fs.mkdirSync(d, { recursive: true });
          fs.writeFileSync(path.join(d, 'brief.md'), `# Problem ${id}`, 'utf8');
          fs.writeFileSync(
            path.join(d, 'run_meta.json'),
            JSON.stringify({
              run_id: id,
              pid: process.pid,
              cwd: repoTarget,
              origin_cwd: wsChild,
              started_epoch: Math.floor(fakeNow / 1000),
              finished_at: null,
              status: 'running',
            }),
            'utf8',
          );
        }
        mon1.refreshNow();

        // Both fail across two ticks within the 30ms coalesce window
        fs.writeFileSync(
          path.join(runsDir, '20261128-181100-p1', 'summary.json'),
          JSON.stringify({ status: 'timeout', cwd: repoTarget, origin_cwd: wsChild, warnings: [] }),
          'utf8',
        );
        mon1.refreshNow();
        fs.writeFileSync(
          path.join(runsDir, '20261128-181101-p2', 'summary.json'),
          JSON.stringify({
            status: 'ok_with_warning',
            cwd: repoTarget,
            origin_cwd: wsChild,
            warnings: [{ code: 'MODEL_DOWNGRADE', requested_model: 'gemini-2.5-pro-xhigh', fallback_model: 'gemini-2.5-pro-high' }],
          }),
          'utf8',
        );
        mon1.refreshNow();

        // Wait for the 30ms coalesce timer to flush naturally
        await new Promise(resolve => setTimeout(resolve, 70));
        assert.equal(errorToasts.length, 1, 'two concurrent problem runs must coalesce into ONE error toast');
        assert.equal(warnToasts.length, 0);
        assert.match(errorToasts[0].msg, /Antigravity has 2 runs needing attention/);
        assert.ok(outputLines.some(l => l.includes('decision=coalesced')));

        // 4. Overlapping second window (parent folder wsParent ALSO owns wsChild!) -> cross-window marker guarantees ONLY ONE toast!
        resetCaptured();
        const gsWin2 = makeFakeGlobalState();
        currentWorkspaceFolders = [{ uri: { scheme: 'file', fsPath: wsParent } }];
        const mon2 = new RunMonitorController(
          { globalState: gsWin2 } as unknown as import('vscode').ExtensionContext,
          '',
          fakeScm,
          fakeOutput,
          {
            nowFn: () => fakeNow,
            finalizeGraceMs: 4000,
            toastCoalesceMs: 0,
            disableWatchers: true,
          },
        );
        try {
          mon2.refreshNow(); // initial scan
          const sharedId = '20261128-181200-shared-err';
          const sharedDir = path.join(runsDir, sharedId);
          fs.mkdirSync(sharedDir, { recursive: true });
          fs.writeFileSync(path.join(sharedDir, 'brief.md'), '# Shared window failure', 'utf8');
          fs.writeFileSync(
            path.join(sharedDir, 'run_meta.json'),
            JSON.stringify({
              run_id: sharedId,
              pid: process.pid,
              cwd: repoTarget,
              origin_cwd: wsChild,
              started_epoch: Math.floor(fakeNow / 1000),
              finished_at: null,
              status: 'running',
            }),
            'utf8',
          );

          // Both windows observe the run live
          currentWorkspaceFolders = [{ uri: { scheme: 'file', fsPath: wsChild } }];
          mon1.refreshNow();
          currentWorkspaceFolders = [{ uri: { scheme: 'file', fsPath: wsParent } }];
          mon2.refreshNow();

          // Run fails with auth_required (stamped at fakeNow so mon2 doesn't treat it as startup-backlog)
          writeJsonAtFakeNow(path.join(sharedDir, 'summary.json'), {
            status: 'auth_required',
            cwd: repoTarget,
            origin_cwd: wsChild,
            warnings: [],
          });

          // Window 1 refreshes & flushes -> emits 1 toast & creates marker file
          currentWorkspaceFolders = [{ uri: { scheme: 'file', fsPath: wsChild } }];
          mon1.refreshNow();
          await mon1.flushPendingToasts();
          assert.equal(errorToasts.length, 1);

          // Window 2 refreshes -> sees cross-window marker -> emits ZERO additional toasts!
          currentWorkspaceFolders = [{ uri: { scheme: 'file', fsPath: wsParent } }];
          mon2.refreshNow();
          await mon2.flushPendingToasts();
          assert.equal(errorToasts.length, 1, 'second overlapping window must NOT pop a duplicate toast');
          assert.ok(outputLines.some(l => l.includes('already-notified-marker')));

          // 5. Real crash (dead PID, no summary.json, no cancel.json): suppressed during grace, fires ONCE after grace expires
          resetCaptured();
          configuredMode = 'problems';
          currentWorkspaceFolders = [{ uri: { scheme: 'file', fsPath: wsChild } }];
          const crashId = '20261128-181300-real-crash';
          const crashDir = path.join(runsDir, crashId);
          fs.mkdirSync(crashDir, { recursive: true });
          fs.writeFileSync(path.join(crashDir, 'brief.md'), '# Hard crash run', 'utf8');
          fs.writeFileSync(
            path.join(crashDir, 'run_meta.json'),
            JSON.stringify({
              run_id: crashId,
              pid: process.pid,
              cwd: repoTarget,
              origin_cwd: wsChild,
              started_epoch: Math.floor(fakeNow / 1000),
              finished_at: null,
              status: 'running',
            }),
            'utf8',
          );
          mon1.refreshNow();

          // Process dies without writing summary.json
          fs.writeFileSync(
            path.join(crashDir, 'run_meta.json'),
            JSON.stringify({
              run_id: crashId,
              pid: 999999,
              cwd: repoTarget,
              origin_cwd: wsChild,
              started_epoch: Math.floor(fakeNow / 1000),
              finished_at: null,
              status: 'running',
            }),
            'utf8',
          );
          mon1.refreshNow();
          await mon1.flushPendingToasts();
          assert.equal(errorToasts.length, 0, 'must wait out finalizeGraceMs before declaring stopped_without_summary');

          // Advance past finalizeGraceMs (4000ms) -> fires ONE error toast
          fakeNow += 4500;
          mon1.refreshNow();
          await mon1.flushPendingToasts();
          assert.equal(errorToasts.length, 1);
          assert.match(errorToasts[0].msg, /Stopped without summary/);

          // 6. Mode 'never' suppresses all toasts & status bar flashes AND does not write marker file
          resetCaptured();
          configuredMode = 'never';
          const neverId = '20261128-181400-mode-never';
          const neverDir = path.join(runsDir, neverId);
          fs.mkdirSync(neverDir, { recursive: true });
          fs.writeFileSync(path.join(neverDir, 'brief.md'), '# Suppressed by mode=never', 'utf8');
          fs.writeFileSync(
            path.join(neverDir, 'run_meta.json'),
            JSON.stringify({
              run_id: neverId,
              pid: process.pid,
              cwd: repoTarget,
              origin_cwd: wsChild,
              started_epoch: Math.floor(fakeNow / 1000),
              finished_at: null,
              status: 'running',
            }),
            'utf8',
          );
          mon1.refreshNow();
          fs.writeFileSync(
            path.join(neverDir, 'summary.json'),
            JSON.stringify({ status: 'timeout', cwd: repoTarget, origin_cwd: wsChild, warnings: [] }),
            'utf8',
          );
          mon1.refreshNow();
          await mon1.flushPendingToasts();
          assert.equal(infoToasts.length + warnToasts.length + errorToasts.length, 0);
          assert.equal(statusBarMessages.length, 0);
          assert.equal(fs.existsSync(path.join(neverDir, TOAST_MARKER_FILENAME)), false);
          assert.ok(outputLines.some(l => l.includes('reason=mode-never')));

          // 7. Mode 'always' coalesces multiple routine ok finishes into ONE info toast
          resetCaptured();
          configuredMode = 'always';
          for (const id of ['20261128-181500-alw1', '20261128-181501-alw2']) {
            const d = path.join(runsDir, id);
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, 'brief.md'), `# Always ${id}`, 'utf8');
            fs.writeFileSync(
              path.join(d, 'run_meta.json'),
              JSON.stringify({
                run_id: id,
                pid: process.pid,
                cwd: repoTarget,
                origin_cwd: wsChild,
                started_epoch: Math.floor(fakeNow / 1000),
                finished_at: null,
                status: 'running',
              }),
              'utf8',
            );
          }
          mon1.refreshNow();
          for (const id of ['20261128-181500-alw1', '20261128-181501-alw2']) {
            writeJsonAtFakeNow(path.join(runsDir, id, 'summary.json'), {
              status: 'ok',
              cwd: repoTarget,
              origin_cwd: wsChild,
              warnings: [],
            });
          }
          mon1.refreshNow();
          await mon1.flushPendingToasts();
          assert.equal(infoToasts.length, 1);
          assert.match(infoToasts[0].msg, /Antigravity finished 2 runs/);
        } finally {
          mon2.dispose();
        }
      } finally {
        mon1.dispose();
      }
    } finally {
      modAny._load = origLoad;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('v0.2.8 review hardening: live snapshot grace preservation, poll resilience, and fast post-activation failures', () => {
  it('classifies post-activation finished runs cleanly across float/integer startedEpoch and rejects startup backlog', () => {
    const activatedAtMs = 1_795_861_000_850; // .850s within second 1795861000

    // Float startedEpoch strictly >= activatedAtMs -> true
    assert.equal(
      isPostActivationRun(
        makeRun('fast-float', {
          alive: false,
          startedEpoch: 1_795_861_000.9,
          summaryMtimeMs: activatedAtMs + 120,
          finishedEpochMs: activatedAtMs + 120,
        }),
        activatedAtMs,
      ),
      true,
    );

    // Integer startedEpoch truncated to same second as activation -> true
    assert.equal(
      isPostActivationRun(
        makeRun('fast-int-same-sec', {
          alive: false,
          startedEpoch: 1_795_861_000,
          summaryMtimeMs: activatedAtMs + 100,
          finishedEpochMs: activatedAtMs + 100,
        }),
        activatedAtMs,
      ),
      true,
    );

    // Float startedEpoch before activation -> false
    assert.equal(
      isPostActivationRun(
        makeRun('pre-float', {
          alive: false,
          startedEpoch: 1_795_861_000.2,
          summaryMtimeMs: activatedAtMs + 100,
          finishedEpochMs: activatedAtMs + 100,
        }),
        activatedAtMs,
      ),
      false,
    );

    // Integer startedEpoch from earlier second (even with fresh summary mtime) -> false
    assert.equal(
      isPostActivationRun(
        makeRun('pre-int', {
          alive: false,
          startedEpoch: 1_795_860_999,
          summaryMtimeMs: activatedAtMs + 500,
          finishedEpochMs: activatedAtMs + 500,
        }),
        activatedAtMs,
      ),
      false,
    );

    // Pre-activation summaryMtimeMs (startup backlog) -> false
    assert.equal(
      isPostActivationRun(
        makeRun('backlog', {
          alive: false,
          startedEpoch: 1_795_861_001,
          summaryMtimeMs: activatedAtMs - 5000,
          finishedEpochMs: activatedAtMs - 5000,
        }),
        activatedAtMs,
      ),
      false,
    );

    // Live run -> false (handled by live path)
    assert.equal(
      isPostActivationRun(
        makeRun('live', {
          alive: true,
          startedEpoch: 1_795_861_002,
          summaryMtimeMs: null,
          finishedEpochMs: null,
        }),
        activatedAtMs,
      ),
      false,
    );
  });

  it('preserves last known live snapshot across TreeView, Status Bar, SCM, and Live Progress panel while run_meta.json is transiently unreadable within grace', async () => {
    const errorToasts: string[] = [];
    const outputLines: string[] = [];
    const scmSnapshots: Array<{ runId: string; alive: boolean; status: string; cwd: string }[]> = [];
    let statusBarVisible = false;
    let statusBarText = '';
    const treeChangeEvents: unknown[] = [];

    interface MockPanel {
      title: string;
      viewColumn: number | undefined;
      visible: boolean;
      postedMessages: Array<{ type: string; meta?: { alive: boolean; status: string; runId: string } }>;
      webview: {
        html: string;
        postMessage: (msg: unknown) => Promise<boolean>;
        onDidReceiveMessage: (cb: (msg: unknown) => unknown) => { dispose: () => void };
      };
      onDidDispose: (cb: () => void) => { dispose: () => void };
      reveal: () => void;
      dispose: () => void;
      emitReady: () => Promise<void>;
    }
    const createdPanels: MockPanel[] = [];

    let currentRunsDir = '';
    let currentWorkspaceFolders: Array<{ uri: { scheme: string; fsPath: string } }> = [];

    class FakeEventEmitter<T> {
      public readonly event = () => ({ dispose: () => undefined });
      public fire(val?: T): void {
        treeChangeEvents.push(val);
      }
      public dispose(): void {}
    }
    class FakeTreeItem {
      constructor(public label?: string, public collapsibleState?: number) {}
    }
    class FakeMarkdownString {
      public value = '';
      public supportThemeIcons = false;
      public appendMarkdown(s: string): this {
        this.value += s;
        return this;
      }
    }
    class FakeThemeIcon {
      constructor(public readonly id: string, public readonly color?: unknown) {}
    }
    class FakeThemeColor {
      constructor(public readonly id: string) {}
    }

    const vscodeStub = {
      l10n: { t: formatL10nMessage },
      EventEmitter: FakeEventEmitter,
      TreeItem: FakeTreeItem,
      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
      MarkdownString: FakeMarkdownString,
      ThemeIcon: FakeThemeIcon,
      ThemeColor: FakeThemeColor,
      StatusBarAlignment: { Left: 1, Right: 2 },
      ViewColumn: { One: 1, Two: 2, Beside: -2 },
      Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
      workspace: {
        get workspaceFolders() {
          return currentWorkspaceFolders;
        },
        getConfiguration: (section?: string) => ({
          get: <T>(key: string, defaultValue?: T): T => {
            if (section === 'antigravityBridge' && key === 'runsDir') {
              return currentRunsDir as unknown as T;
            }
            if (section === 'antigravityBridge' && key === 'notifications.onRunFinished') {
              return 'problems' as unknown as T;
            }
            if (section === 'antigravity' && key === 'liveProgress.autoOpen') {
              return true as unknown as T;
            }
            return defaultValue as T;
          },
        }),
      },
      window: {
        activeTextEditor: { viewColumn: 1 },
        createStatusBarItem: () => ({
          name: '',
          get text() {
            return statusBarText;
          },
          set text(v: string) {
            statusBarText = v;
          },
          tooltip: undefined,
          command: undefined,
          backgroundColor: undefined,
          show: () => {
            statusBarVisible = true;
          },
          hide: () => {
            statusBarVisible = false;
          },
          dispose: () => undefined,
        }),
        createWebviewPanel: (_vt: string, title: string, opts: { viewColumn: number }): MockPanel => {
          const msgListeners: Array<(m: unknown) => unknown> = [];
          const disposeListeners: Array<() => void> = [];
          const p: MockPanel = {
            title,
            viewColumn: opts.viewColumn === -2 ? 2 : opts.viewColumn,
            visible: true,
            postedMessages: [],
            webview: {
              html: '',
              postMessage: async msg => {
                p.postedMessages.push(msg as MockPanel['postedMessages'][number]);
                return true;
              },
              onDidReceiveMessage: cb => {
                msgListeners.push(cb);
                return { dispose: () => undefined };
              },
            },
            onDidDispose: cb => {
              disposeListeners.push(cb);
              return { dispose: () => undefined };
            },
            reveal: () => undefined,
            dispose: () => {
              for (const fn of [...disposeListeners]) fn();
            },
            emitReady: async () => {
              for (const fn of [...msgListeners]) await fn({ type: 'ready' });
            },
          };
          createdPanels.push(p);
          return p;
        },
        setStatusBarMessage: () => ({ dispose: () => undefined }),
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async (msg: string) => {
          errorToasts.push(msg);
          return undefined;
        },
      },
      commands: { executeCommand: async () => undefined },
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

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-live-grace-'));
    try {
      const runsDir = path.join(tmpRoot, 'runs');
      const wsOrigin = path.join(tmpRoot, 'ws-origin');
      const repoTarget = path.join(tmpRoot, 'repo-target');
      fs.mkdirSync(runsDir, { recursive: true });
      fs.mkdirSync(wsOrigin, { recursive: true });
      fs.mkdirSync(repoTarget, { recursive: true });
      currentRunsDir = runsDir;
      currentWorkspaceFolders = [{ uri: { scheme: 'file', fsPath: wsOrigin } }];

      for (const rel of ['../../runMonitor', '../../liveProgressPanel', '../../scmView']) {
        delete require.cache[require.resolve(rel)];
      }
      const { RunMonitorController } = require('../../runMonitor') as typeof import('../../runMonitor');

      const fakeScm = {
        onDidUpdate: () => ({ dispose: () => undefined }),
        syncWithRuns: (runs: ParsedRun[]) => {
          scmSnapshots.push(runs.map(r => ({ runId: r.runId, alive: r.alive, status: r.status, cwd: r.cwd })));
        },
        getLiveChangeCounts: () => null,
        getSelectedRun: () => undefined,
        getUnacceptedCount: () => 0,
        selectRun: () => undefined,
        openAllChanges: async () => undefined,
      } as unknown as import('../../scmView').AntigravityScmController;

      const fakeTreeView = {
        description: undefined as string | undefined,
        badge: undefined as { value: number; tooltip: string } | undefined,
      } as unknown as import('vscode').TreeView<import('../../runMonitor').RunTreeElement>;

      let fakeNow = Date.now();
      const mon = new RunMonitorController(
        { globalState: makeFakeGlobalState() } as unknown as import('vscode').ExtensionContext,
        '',
        fakeScm,
        { appendLine: (l: string) => outputLines.push(l) } as unknown as import('vscode').OutputChannel,
        {
          nowFn: () => fakeNow,
          finalizeGraceMs: 4000,
          toastCoalesceMs: 0,
          disableWatchers: true,
        },
      );
      mon.attachTreeView(fakeTreeView);

      try {
        mon.refreshNow(); // initialized

        // Start a live run -> auto-opens Live Progress panel & activates status bar / tree badge / SCM
        const runId = '20261128-191500-grace-live';
        const runDir = path.join(runsDir, runId);
        fs.mkdirSync(runDir, { recursive: true });
        fs.writeFileSync(path.join(runDir, 'brief.md'), '# Stable live run', 'utf8');
        const liveMeta = {
          run_id: runId,
          pid: process.pid,
          cwd: repoTarget,
          origin_cwd: wsOrigin,
          started_epoch: Math.floor(fakeNow / 1000),
          finished_at: null,
          status: 'running',
        };
        fs.writeFileSync(path.join(runDir, 'run_meta.json'), JSON.stringify(liveMeta), 'utf8');

        mon.refreshNow();
        assert.equal(createdPanels.length, 1, 'auto-open should open Live Progress panel');
        await createdPanels[0].emitReady();
        assert.equal(createdPanels[0].title, '● AGY · Stable live run');
        assert.equal(statusBarVisible, true);
        assert.equal(fakeTreeView.badge?.value, 1);
        assert.equal(fakeTreeView.description, '1 running');

        const treeEventsBeforeGlitch = treeChangeEvents.length;
        const messagesBeforeGlitch = createdPanels[0].postedMessages.length;

        // Simulate transient Windows os.replace lock/truncation on run_meta.json for 1 tick (within 4s grace)
        fs.writeFileSync(path.join(runDir, 'run_meta.json'), '{"truncated', 'utf8');
        fakeNow += 1000;
        mon.refreshNow();
        await mon.flushPendingToasts();

        // ALL views must retain the last known live snapshot — zero failure flash!
        assert.equal(errorToasts.length, 0);
        assert.equal(mon.getRuns()[0]?.alive, true, 'runMonitor.getRuns() must stay alive during grace');
        assert.equal(mon.getRuns()[0]?.status, 'running');
        assert.equal(mon.getRuns()[0]?.cwd, repoTarget);

        const lastScm = scmSnapshots[scmSnapshots.length - 1];
        assert.equal(lastScm[0]?.alive, true, 'SCM must keep seeing alive: true during grace');
        assert.equal(lastScm[0]?.status, 'running');
        assert.equal(lastScm[0]?.cwd, repoTarget);

        assert.equal(statusBarVisible, true, 'status bar must stay visible during grace');
        assert.equal(fakeTreeView.badge?.value, 1, 'treeView badge must stay 1 running during grace');
        assert.equal(fakeTreeView.description, '1 running');
        assert.equal(treeChangeEvents.length, treeEventsBeforeGlitch, 'treeView must not flicker/re-render during grace');

        assert.equal(createdPanels[0].title, '● AGY · Stable live run', 'Live Progress panel title must stay running');
        const newPanelMsgs = createdPanels[0].postedMessages.slice(messagesBeforeGlitch);
        assert.equal(
          newPanelMsgs.some(m => m.meta && !m.meta.alive),
          false,
          'Live Progress panel must NEVER receive alive: false during grace',
        );

        // Lock clears and run is still live -> continues cleanly without spawning a duplicate panel
        fs.writeFileSync(path.join(runDir, 'run_meta.json'), JSON.stringify(liveMeta), 'utf8');
        fakeNow += 1000;
        mon.refreshNow();
        assert.equal(createdPanels.length, 1);
        assert.equal(createdPanels[0].title, '● AGY · Stable live run');

        // Run completes cleanly -> now transitions to finished ok across all views
        fs.writeFileSync(
          path.join(runDir, 'summary.json'),
          JSON.stringify({ status: 'ok', cwd: repoTarget, origin_cwd: wsOrigin, warnings: [] }),
          'utf8',
        );
        fakeNow += 500;
        mon.refreshNow();
        assert.equal(mon.getRuns()[0]?.alive, false);
        assert.equal(mon.getRuns()[0]?.status, 'ok');
        assert.equal(createdPanels[0].title, '✓ AGY · Stable live run');
      } finally {
        mon.dispose();
      }
    } finally {
      modAny._load = origLoad;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps poll loop rescheduling via try/finally and logs errors to output channel when a poll tick throws', async () => {
    const outputLines: string[] = [];
    let currentRunsDir = '';

    class FakeEventEmitter<T> {
      public readonly event = () => ({ dispose: () => undefined });
      public fire(_val?: T): void {}
      public dispose(): void {}
    }
    class FakeTreeItem {
      constructor(public label?: string, public collapsibleState?: number) {}
    }
    class FakeMarkdownString {
      public value = '';
      public supportThemeIcons = false;
      public appendMarkdown(s: string): this {
        this.value += s;
        return this;
      }
    }
    class FakeThemeIcon {
      constructor(public readonly id: string, public readonly color?: unknown) {}
    }
    class FakeThemeColor {
      constructor(public readonly id: string) {}
    }

    const vscodeStub = {
      l10n: { t: formatL10nMessage },
      EventEmitter: FakeEventEmitter,
      TreeItem: FakeTreeItem,
      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
      MarkdownString: FakeMarkdownString,
      ThemeIcon: FakeThemeIcon,
      ThemeColor: FakeThemeColor,
      StatusBarAlignment: { Left: 1, Right: 2 },
      ViewColumn: { One: 1, Two: 2, Beside: -2 },
      Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
      workspace: {
        workspaceFolders: [],
        getConfiguration: (section?: string) => ({
          get: <T>(key: string, defaultValue?: T): T => {
            if (section === 'antigravityBridge' && key === 'runsDir') {
              return currentRunsDir as unknown as T;
            }
            return defaultValue as T;
          },
        }),
      },
      window: {
        createStatusBarItem: () => ({
          name: '',
          text: '',
          tooltip: undefined,
          command: undefined,
          backgroundColor: undefined,
          show: () => undefined,
          hide: () => undefined,
          dispose: () => undefined,
        }),
        setStatusBarMessage: () => ({ dispose: () => undefined }),
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined,
      },
      commands: { executeCommand: async () => undefined },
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

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-poll-reschedule-'));
    try {
      const runsDir = path.join(tmpRoot, 'runs');
      fs.mkdirSync(runsDir, { recursive: true });
      currentRunsDir = runsDir;

      for (const rel of ['../../runMonitor', '../../liveProgressPanel', '../../scmView']) {
        delete require.cache[require.resolve(rel)];
      }
      const { RunMonitorController } = require('../../runMonitor') as typeof import('../../runMonitor');

      let scmSyncCalls = 0;
      const fakeScm = {
        onDidUpdate: () => ({ dispose: () => undefined }),
        syncWithRuns: () => {
          scmSyncCalls += 1;
          if (scmSyncCalls === 2) {
            throw new Error('simulated transient poll sync error');
          }
        },
        getLiveChangeCounts: () => null,
        getSelectedRun: () => undefined,
        getUnacceptedCount: () => 0,
        selectRun: () => undefined,
        openAllChanges: async () => undefined,
      } as unknown as import('../../scmView').AntigravityScmController;

      const mon = new RunMonitorController(
        { globalState: makeFakeGlobalState() } as unknown as import('vscode').ExtensionContext,
        '',
        fakeScm,
        { appendLine: (l: string) => outputLines.push(l) } as unknown as import('vscode').OutputChannel,
        {
          disableWatchers: true,
          activePollIntervalMs: 20,
          idlePollIntervalMs: 20,
        },
      );

      // Also verify that even if refreshNow itself throws directly on a poll tick, scheduleNextTick's try/finally still reschedules!
      let refreshInvocations = 0;
      const origRefreshNow = mon.refreshNow.bind(mon);
      mon.refreshNow = () => {
        refreshInvocations += 1;
        if (refreshInvocations === 3) {
          throw new Error('simulated direct refreshNow throw');
        }
        origRefreshNow();
      };

      try {
        mon.start(); // invocation 1 (scmSyncCalls=1)
        // Wait for several 20ms poll ticks (covers invocation 2 throwing in scmSyncCalls, invocation 3 throwing directly, and recovery on 4+)
        const deadline = Date.now() + 800;
        while (refreshInvocations < 4 && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.ok(
          refreshInvocations >= 4,
          `poll loop must keep rescheduling after thrown ticks, got only ${refreshInvocations} invocations`,
        );
        assert.ok(
          outputLines.some(l => l.includes('[PollError]') && l.includes('simulated transient poll sync error')),
          'internal refreshNow error must be logged to OutputChannel',
        );
        assert.ok(
          outputLines.some(l => l.includes('[PollError]') && l.includes('simulated direct refreshNow throw')),
          'direct poll tick error must be caught and logged to OutputChannel',
        );
      } finally {
        mon.dispose();
      }
    } finally {
      modAny._load = origLoad;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reports urgent failures for fast post-activation runs that finish before ever entering observedLiveRunIds, while keeping routine ok silent and pre-activation backlog suppressed', async () => {
    const infoToasts: string[] = [];
    const warnToasts: string[] = [];
    const errorToasts: string[] = [];
    const statusBarMessages: string[] = [];
    const outputLines: string[] = [];

    let currentRunsDir = '';
    let currentWorkspaceFolders: Array<{ uri: { scheme: string; fsPath: string } }> = [];

    class FakeEventEmitter<T> {
      public readonly event = () => ({ dispose: () => undefined });
      public fire(_val?: T): void {}
      public dispose(): void {}
    }
    class FakeTreeItem {
      constructor(public label?: string, public collapsibleState?: number) {}
    }
    class FakeMarkdownString {
      public value = '';
      public supportThemeIcons = false;
      public appendMarkdown(s: string): this {
        this.value += s;
        return this;
      }
    }
    class FakeThemeIcon {
      constructor(public readonly id: string, public readonly color?: unknown) {}
    }
    class FakeThemeColor {
      constructor(public readonly id: string) {}
    }

    const vscodeStub = {
      l10n: { t: formatL10nMessage },
      EventEmitter: FakeEventEmitter,
      TreeItem: FakeTreeItem,
      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
      MarkdownString: FakeMarkdownString,
      ThemeIcon: FakeThemeIcon,
      ThemeColor: FakeThemeColor,
      StatusBarAlignment: { Left: 1, Right: 2 },
      ViewColumn: { One: 1, Two: 2, Beside: -2 },
      Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
      workspace: {
        get workspaceFolders() {
          return currentWorkspaceFolders;
        },
        getConfiguration: (section?: string) => ({
          get: <T>(key: string, defaultValue?: T): T => {
            if (section === 'antigravityBridge' && key === 'runsDir') {
              return currentRunsDir as unknown as T;
            }
            if (section === 'antigravityBridge' && key === 'notifications.onRunFinished') {
              return 'problems' as unknown as T;
            }
            if (section === 'antigravity' && key === 'liveProgress.autoOpen') {
              return false as unknown as T;
            }
            return defaultValue as T;
          },
        }),
      },
      window: {
        createStatusBarItem: () => ({
          name: '',
          text: '',
          tooltip: undefined,
          command: undefined,
          backgroundColor: undefined,
          show: () => undefined,
          hide: () => undefined,
          dispose: () => undefined,
        }),
        setStatusBarMessage: (text: string) => {
          statusBarMessages.push(text);
          return { dispose: () => undefined };
        },
        showInformationMessage: async (msg: string) => {
          infoToasts.push(msg);
          return undefined;
        },
        showWarningMessage: async (msg: string) => {
          warnToasts.push(msg);
          return undefined;
        },
        showErrorMessage: async (msg: string) => {
          errorToasts.push(msg);
          return undefined;
        },
      },
      commands: { executeCommand: async () => undefined },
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

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-fast-fail-'));
    try {
      const runsDir = path.join(tmpRoot, 'runs');
      const wsOrigin = path.join(tmpRoot, 'ws-origin');
      const repoTarget = path.join(tmpRoot, 'repo-target');
      fs.mkdirSync(runsDir, { recursive: true });
      fs.mkdirSync(wsOrigin, { recursive: true });
      fs.mkdirSync(repoTarget, { recursive: true });
      currentRunsDir = runsDir;
      currentWorkspaceFolders = [{ uri: { scheme: 'file', fsPath: wsOrigin } }];

      for (const rel of ['../../runMonitor', '../../liveProgressPanel', '../../scmView']) {
        delete require.cache[require.resolve(rel)];
      }
      const { RunMonitorController } = require('../../runMonitor') as typeof import('../../runMonitor');

      const fakeScm = {
        onDidUpdate: () => ({ dispose: () => undefined }),
        syncWithRuns: () => undefined,
        getLiveChangeCounts: () => null,
        getSelectedRun: () => undefined,
        getUnacceptedCount: () => 0,
        selectRun: () => undefined,
        openAllChanges: async () => undefined,
      } as unknown as import('../../scmView').AntigravityScmController;

      // Choose a sub-second activation timestamp (e.g. .750) to verify integer started_epoch handling too
      let fakeNow = Math.floor(Date.now() / 1000) * 1000 + 750;
      const writeStampedJson = (filePath: string, obj: unknown, tsMs: number) => {
        fs.writeFileSync(filePath, JSON.stringify(obj), 'utf8');
        const tsSec = tsMs / 1000;
        fs.utimesSync(filePath, tsSec, tsSec);
      };

      const mon = new RunMonitorController(
        { globalState: makeFakeGlobalState() } as unknown as import('vscode').ExtensionContext,
        '',
        fakeScm,
        { appendLine: (l: string) => outputLines.push(l) } as unknown as import('vscode').OutputChannel,
        {
          nowFn: () => fakeNow,
          finalizeGraceMs: 4000,
          toastCoalesceMs: 0,
          disableWatchers: true,
        },
      );

      try {
        mon.refreshNow(); // initial scan at activation (t = 0ms)

        // 1. Fast run starts at +50ms and fails with auth_required by +150ms (NEVER observed live before +250ms debounce)
        const fastFailId = '20261128-192000-fast-auth';
        const fastFailDir = path.join(runsDir, fastFailId);
        fs.mkdirSync(fastFailDir, { recursive: true });
        fs.writeFileSync(path.join(fastFailDir, 'brief.md'), '# Instant auth failure', 'utf8');
        writeStampedJson(
          path.join(fastFailDir, 'run_meta.json'),
          {
            run_id: fastFailId,
            pid: 999999,
            cwd: repoTarget,
            origin_cwd: wsOrigin,
            started_epoch: Math.floor((fakeNow + 50) / 1000),
            finished_at: new Date(fakeNow + 150).toISOString(),
            status: 'auth_required',
          },
          fakeNow + 150,
        );
        writeStampedJson(
          path.join(fastFailDir, 'summary.json'),
          { status: 'auth_required', cwd: repoTarget, origin_cwd: wsOrigin, warnings: [] },
          fakeNow + 150,
        );

        // 2. Fast post-activation routine OK run (never seen live) -> silent status-bar flash ONLY, zero toast
        const fastOkId = '20261128-192001-fast-ok';
        const fastOkDir = path.join(runsDir, fastOkId);
        fs.mkdirSync(fastOkDir, { recursive: true });
        fs.writeFileSync(path.join(fastOkDir, 'brief.md'), '# Fast routine success', 'utf8');
        writeStampedJson(
          path.join(fastOkDir, 'run_meta.json'),
          {
            run_id: fastOkId,
            pid: 999999,
            cwd: repoTarget,
            origin_cwd: wsOrigin,
            started_epoch: (fakeNow + 60) / 1000,
            finished_at: new Date(fakeNow + 180).toISOString(),
            status: 'ok',
          },
          fakeNow + 180,
        );
        writeStampedJson(
          path.join(fastOkDir, 'summary.json'),
          { status: 'ok', cwd: repoTarget, origin_cwd: wsOrigin, warnings: [] },
          fakeNow + 180,
        );

        // 3. Pre-activation historical failure appearing later (not seen on initial scan) -> MUST stay suppressed!
        const oldBacklogId = '20261128-191000-old-resurfaced';
        const oldBacklogDir = path.join(runsDir, oldBacklogId);
        fs.mkdirSync(oldBacklogDir, { recursive: true });
        fs.writeFileSync(path.join(oldBacklogDir, 'brief.md'), '# Pre-activation resurfaced error', 'utf8');
        writeStampedJson(
          path.join(oldBacklogDir, 'run_meta.json'),
          {
            run_id: oldBacklogId,
            pid: 999999,
            cwd: repoTarget,
            origin_cwd: wsOrigin,
            started_epoch: Math.floor((fakeNow - 60_000) / 1000),
            finished_at: new Date(fakeNow - 55_000).toISOString(),
            status: 'timeout',
          },
          fakeNow - 55_000,
        );
        writeStampedJson(
          path.join(oldBacklogDir, 'summary.json'),
          { status: 'timeout', cwd: repoTarget, origin_cwd: wsOrigin, warnings: [] },
          fakeNow - 55_000,
        );

        // First post-activation refresh at +250ms (simulating refreshSoon debounce)
        fakeNow += 250;
        mon.refreshNow();
        await mon.flushPendingToasts();

        assert.equal(errorToasts.length, 1, 'fast post-activation failure must report ONE urgent error toast');
        assert.match(errorToasts[0], /Instant auth failure — Authentication required/);
        assert.equal(infoToasts.length + warnToasts.length, 0);
        assert.equal(statusBarMessages.length, 1, 'fast post-activation routine ok should only flash status bar');
        assert.match(statusBarMessages[0], /AGY done: Fast routine success/);

        // Repeat refresh must NEVER duplicate the toast or status bar flash
        fakeNow += 1000;
        mon.refreshNow();
        await mon.flushPendingToasts();
        assert.equal(errorToasts.length, 1);
        assert.equal(statusBarMessages.length, 1);
      } finally {
        mon.dispose();
      }
    } finally {
      modAny._load = origLoad;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
