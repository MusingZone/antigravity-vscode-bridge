import assert from 'node:assert/strict';
import * as fs from 'fs';
import Module from 'node:module';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { formatL10nMessage } from '../../core/l10n';
import {
  ACTIONABLE_WARNING_CODES,
  BENIGN_WARNING_CODES,
  classifyRunFinish,
  normalizeOnRunFinishedMode,
  planRunFinishNotification,
  SILENT_FINISH_STATUS_BAR_TIMEOUT_MS,
  truncateNotificationTitle,
} from '../../core/notificationPolicy';
import {
  CRITICAL_WARNING_CODES,
  ParsedRun,
  parseRunDirectory,
} from '../../core/runParser';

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
    startedEpoch: 1795620000,
    startedAt: '2026-11-28T16:00:00+08:00',
    finishedAt: '2026-11-28T16:02:00+08:00',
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
    changeCounts: { added: 1, modified: 2, deleted: 0, total: 3 },
    briefTitle: `Task ${id}`,
    hasBrief: true,
    hasResponse: true,
    hasChangesJson: true,
    ...overrides,
  };
}

const winOpts = {
  platform: 'win32' as const,
  homeDir: 'C:\\Home\\demo',
  env: { USERPROFILE: 'C:\\Home\\demo' },
};

describe('notificationPolicy classification, settings back-compat, and formatting', () => {
  it('classifies ok, benign ok_with_warning (incl. RESUME_DEFAULT_MODEL + REJECT prose), and cancelled runs as silent', () => {
    // 1. Clean ok
    const okRes = classifyRunFinish(makeRun('r-ok', { status: 'ok', warnings: [] }));
    assert.equal(okRes.severity, 'silent');
    assert.equal(okRes.isCancelled, false);

    // 2. User-reported noisy case: RESUME_DEFAULT_MODEL + "结论为 REJECT" in title + 10 file changes
    const rejectBenign = classifyRunFinish(
      makeRun('r-resume-reject', {
        status: 'ok_with_warning',
        briefTitle: '代码审查：结论为 REJECT — 请核对边界条件',
        changeCounts: { added: 2, modified: 8, deleted: 0, total: 10 },
        warnings: [{ code: 'RESUME_DEFAULT_MODEL', requested_model: 'gemini-2.5-pro-xhigh' }],
        hasCriticalWarning: false,
      }),
    );
    assert.equal(rejectBenign.severity, 'silent');
    assert.deepEqual(rejectBenign.actionableWarningCodes, []);

    // 3. Every documented benign/informational warning code from agy_run.py -> silent
    assert.ok(BENIGN_WARNING_CODES.size >= 15);
    for (const code of BENIGN_WARNING_CODES) {
      const res = classifyRunFinish(
        makeRun(`r-benign-${code}`, {
          status: 'ok_with_warning',
          warnings: [{ code, detail: 'informational notice' }],
          hasCriticalWarning: false,
        }),
      );
      assert.equal(res.severity, 'silent', `expected benign warning ${code} to be silent`);
    }

    // 4. Unknown future informational warning code -> silent (explicit actionable allowlist)
    const unknownInfo = classifyRunFinish(
      makeRun('r-unknown-warn', {
        status: 'ok_with_warning',
        warnings: [{ code: 'FUTURE_INFO_HINT', detail: 'some telemetry hint' }],
        hasCriticalWarning: false,
      }),
    );
    assert.equal(unknownInfo.severity, 'silent');

    // 5. Cancelled via status === 'cancelled' (even if earlier warnings existed) -> silent
    const cancelledStatus = classifyRunFinish(
      makeRun('r-cancel-status', {
        status: 'cancelled',
        warnings: [{ code: 'MODEL_DOWNGRADE', requested_model: 'gemini-2.5-pro-xhigh', fallback_model: 'gemini-2.5-pro-high' }],
        hasCriticalWarning: true,
      }),
    );
    assert.equal(cancelledStatus.severity, 'silent');
    assert.equal(cancelledStatus.isCancelled, true);
    assert.equal(cancelledStatus.reason, 'Cancelled');

    // 6. Cancelled via extension Cancel Run (process killed -> stopped_without_summary) -> silent
    const cancelledExt = classifyRunFinish(
      makeRun('r-cancel-ext', {
        status: 'stopped_without_summary',
      }),
      { cancelledByUser: true },
    );
    assert.equal(cancelledExt.severity, 'silent');
    assert.equal(cancelledExt.isCancelled, true);
  });

  it('classifies every actionable warning code (aligned with CRITICAL_WARNING_CODES) as warning', () => {
    // Actionable allowlist stays 1:1 aligned with runParser CRITICAL_WARNING_CODES
    assert.deepEqual(
      Array.from(ACTIONABLE_WARNING_CODES).sort(),
      Array.from(CRITICAL_WARNING_CODES).sort(),
    );

    const expectedActionable = [
      'MODEL_DOWNGRADE',
      'MODEL_DOWNGRADE_ACTIVE',
      'MODEL_SELECTION_MISMATCH',
      'CLIENT_MODEL_UNREPORTED',
      'PERMISSION_MODE_MISMATCH',
      'PERMISSION_MODE_UNREPORTED',
      'SWARM_ISOLATED_WORKSPACE_KILLED',
    ];
    for (const code of expectedActionable) {
      assert.equal(ACTIONABLE_WARNING_CODES.has(code), true, `${code} must be in ACTIONABLE_WARNING_CODES`);
      const res = classifyRunFinish(
        makeRun(`r-act-${code}`, {
          status: 'ok_with_warning',
          warnings: [
            { code: 'RESUME_DEFAULT_MODEL' },
            {
              code,
              requested_model: 'gemini-2.5-pro-xhigh',
              fallback_model: 'gemini-2.5-pro-high',
              client_selected_model: 'gemini-2.5-flash-high',
            },
          ],
          hasCriticalWarning: true,
        }),
      );
      assert.equal(res.severity, 'warning', `expected actionable warning ${code} to classify as warning`);
      assert.deepEqual(res.actionableWarningCodes, [code]);
      assert.ok(res.reason.length > 0, `expected non-empty Chinese reason for ${code}`);
    }

    // Specific English copy check for MODEL_DOWNGRADE
    const dg = classifyRunFinish(
      makeRun('r-dg', {
        status: 'ok_with_warning',
        warnings: [
          {
            code: 'MODEL_DOWNGRADE',
            requested_model: 'gemini-2.5-pro-xhigh',
            fallback_model: 'gemini-2.5-pro-high',
          },
        ],
        hasCriticalWarning: true,
      }),
    );
    assert.equal(dg.severity, 'warning');
    assert.match(dg.reason, /Model downgraded.*pro-xhigh.*pro-high/);

    // Defensive check: synthetic hasCriticalWarning=true even if warning code not listed
    const syntheticCrit = classifyRunFinish(
      makeRun('r-synth-crit', {
        status: 'ok',
        warnings: [],
        hasCriticalWarning: true,
      }),
    );
    assert.equal(syntheticCrit.severity, 'warning');
  });

  it('classifies error statuses, unknown non-ok statuses, and quota/429/RESOURCE_EXHAUSTED as error', () => {
    const errorStatuses = [
      'error',
      'timeout',
      'stream_error',
      'no_output',
      'network_error',
      'auth_required',
      'blocked',
      'xhigh_rejected',
      'unsupported_slash_command',
      'stopped_without_summary',
      'unexpected_future_status',
      '',
    ];
    for (const status of errorStatuses) {
      const res = classifyRunFinish(makeRun(`r-err-${status || 'empty'}`, { status }));
      assert.equal(res.severity, 'error', `expected status "${status}" to classify as error`);
      assert.ok(res.reason.length > 0);
    }

    // Timeout reason check
    assert.equal(classifyRunFinish(makeRun('r-to', { status: 'timeout' })).reason, 'Timed out');

    // Quota / spending limit / RESOURCE_EXHAUSTED / 429 in warning or summaryDetail -> error
    const quotaCases: Array<Partial<ParsedRun>> = [
      { status: 'ok_with_warning', warnings: [{ code: 'SOME_WARN', detail: 'RESOURCE_EXHAUSTED: quota exceeded' }] },
      { status: 'error', summaryDetail: 'Monthly spending limit reached for account' },
      { status: 'ok_with_warning', warnings: [{ code: 'PROXY_FALLBACK', reason: 'HTTP 429 Too Many Requests' }] },
      { status: 'error', summaryDetail: 'API failed with code 429' },
      {
        status: 'error',
        summaryDetail:
          "You've reached your individual weekly usage limit set by your administrator. It resets in 155h9m0s.",
      },
    ];
    for (const overrides of quotaCases) {
      const res = classifyRunFinish(makeRun('r-quota', overrides));
      assert.equal(res.severity, 'error');
      assert.match(res.reason, /Quota|rate limit/i);
    }

    const weeklyLimitPlan = planRunFinishNotification(
      makeRun('r-weekly-limit', {
        status: 'error',
        summaryDetail:
          "You've reached your individual weekly usage limit set by your administrator. It resets in 155h9m0s.",
      }),
      {
        mode: 'problems',
        workspaceFolders: ['C:\\ws\\origin-a'],
        pathOptions: winOpts,
      },
    );
    assert.equal(weeklyLimitPlan.kind, 'toast');
    if (weeklyLimitPlan.kind === 'toast') {
      assert.equal(weeklyLimitPlan.level, 'error');
      assert.match(weeklyLimitPlan.message, /Quota or rate limit reached/i);
      assert.doesNotMatch(weeklyLimitPlan.message, /Execution failed/i);
    }

    // Non-quota numbers like "429 files" must NOT trigger false quota error
    const nonQuota = classifyRunFinish(
      makeRun('r-non-quota', {
        status: 'ok_with_warning',
        summaryDetail: null,
        warnings: [{ code: 'SUBAGENT_ACTIONS_UNLISTED', detail: 'checked 429 files cleanly' }],
      }),
    );
    assert.equal(nonQuota.severity, 'silent');
  });

  it('parses summaryDetail and marks PERMISSION_MODE_UNREPORTED as critical in parseRunDirectory', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-notif-parse-'));
    try {
      const runDir = path.join(tmpRoot, '20261128-160000-p1');
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(
        path.join(runDir, 'summary.json'),
        JSON.stringify({
          status: 'ok_with_warning',
          detail: 'RESOURCE_EXHAUSTED (code 429)',
          cwd: 'C:\\repo\\b',
          origin_cwd: 'C:\\ws\\a',
          warnings: [{ code: 'PERMISSION_MODE_UNREPORTED' }],
        }),
        'utf8',
      );
      const parsed = parseRunDirectory(runDir, { pidAliveFn: () => false });
      assert.ok(parsed);
      assert.equal(parsed.hasCriticalWarning, true);
      assert.equal(parsed.summaryDetail, 'RESOURCE_EXHAUSTED (code 429)');
      assert.equal(classifyRunFinish(parsed).severity, 'error');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('maps antigravityBridge.notifications.onRunFinished values with boolean back-compat', () => {
    assert.equal(normalizeOnRunFinishedMode('problems'), 'problems');
    assert.equal(normalizeOnRunFinishedMode('always'), 'always');
    assert.equal(normalizeOnRunFinishedMode('never'), 'never');
    assert.equal(normalizeOnRunFinishedMode(true), 'problems');
    assert.equal(normalizeOnRunFinishedMode(false), 'never');
    assert.equal(normalizeOnRunFinishedMode(undefined), 'problems');
    assert.equal(normalizeOnRunFinishedMode(null), 'problems');
    assert.equal(normalizeOnRunFinishedMode('invalid-value'), 'problems');
  });

  it('truncates long titles to <= 40 chars and formats concise toasts and status-bar flashes', () => {
    const longTitle = '这是一个非常非常非常长的 Antigravity 委派任务标题用于测试通知文本截断到大约四十字符以内';
    const short = truncateNotificationTitle(longTitle, '20261128-160000-abc');
    assert.ok(short.length <= 40, `expected <= 40 chars, got ${short.length}: ${short}`);
    assert.ok(short.endsWith('…'));
    assert.equal(truncateNotificationTitle(null, '20261128-160000-abc'), '20261128-160000-abc');

    const warnPlan = planRunFinishNotification(
      makeRun('r-warn-fmt', {
        status: 'ok_with_warning',
        briefTitle: longTitle,
        warnings: [{ code: 'MODEL_DOWNGRADE', requested_model: 'gemini-2.5-pro-xhigh', fallback_model: 'gemini-2.5-pro-high' }],
        hasCriticalWarning: true,
        changeCounts: { added: 0, modified: 2, deleted: 0, total: 2 },
        hasResponse: true,
      }),
      {
        mode: 'problems',
        workspaceFolders: ['C:\\ws\\origin-a'],
        pathOptions: winOpts,
      },
    );
    assert.equal(warnPlan.kind, 'toast');
    if (warnPlan.kind === 'toast') {
      assert.equal(warnPlan.level, 'warning');
      assert.ok(warnPlan.message.startsWith('Antigravity run needs attention: '));
      assert.ok(warnPlan.message.includes(' — Model downgraded'));
      assert.deepEqual(warnPlan.actions, ['Review Changes', 'Open Response', 'Live Progress']);
    }

    const silentPlan = planRunFinishNotification(
      makeRun('r-silent-fmt', {
        status: 'ok_with_warning',
        briefTitle: 'Review verdict: REJECT',
        warnings: [{ code: 'RESUME_DEFAULT_MODEL' }],
      }),
      {
        mode: 'problems',
        workspaceFolders: ['C:\\ws\\origin-a'],
        pathOptions: winOpts,
      },
    );
    assert.equal(silentPlan.kind, 'statusBar');
    if (silentPlan.kind === 'statusBar') {
      assert.equal(silentPlan.text, '$(check) AGY done: Review verdict: REJECT');
      assert.equal(silentPlan.timeoutMs, SILENT_FINISH_STATUS_BAR_TIMEOUT_MS);
    }

    // Legacy boolean true -> 'problems', false -> 'never'
    const legacyTrue = planRunFinishNotification(makeRun('r-leg-t', { status: 'ok' }), {
      mode: true,
      workspaceFolders: ['C:\\ws\\origin-a'],
      pathOptions: winOpts,
    });
    assert.equal(legacyTrue.kind, 'statusBar');

    const legacyFalse = planRunFinishNotification(makeRun('r-leg-f', { status: 'timeout' }), {
      mode: false,
      workspaceFolders: ['C:\\ws\\origin-a'],
      pathOptions: winOpts,
    });
    assert.equal(legacyFalse.kind, 'none');

    // 'always' produces info toast in owning window, still none in non-owning/empty windows
    const alwaysOwned = planRunFinishNotification(makeRun('r-alw', { status: 'ok' }), {
      mode: 'always',
      workspaceFolders: ['C:\\ws\\origin-a'],
      pathOptions: winOpts,
    });
    assert.equal(alwaysOwned.kind, 'toast');
    if (alwaysOwned.kind === 'toast') {
      assert.equal(alwaysOwned.level, 'info');
    }

    const alwaysForeign = planRunFinishNotification(makeRun('r-alw-f', { status: 'ok' }), {
      mode: 'always',
      workspaceFolders: ['C:\\repo\\target-b'],
      pathOptions: winOpts,
    });
    assert.equal(alwaysForeign.kind, 'none');

    const alwaysEmpty = planRunFinishNotification(makeRun('r-alw-e', { status: 'timeout' }), {
      mode: 'always',
      workspaceFolders: [],
      pathOptions: winOpts,
    });
    assert.equal(alwaysEmpty.kind, 'none');
  });
});

describe('RunMonitorController finish notification scoping, dedup, and mocked vscode integration', () => {
  it('scopes toasts and status-bar flashes strictly to owning window, deduplicates, and ignores pre-finished runs', async () => {
    const infoToasts: Array<{ msg: string; actions: string[] }> = [];
    const warnToasts: Array<{ msg: string; actions: string[] }> = [];
    const errorToasts: Array<{ msg: string; actions: string[] }> = [];
    const statusBarMessages: Array<{ text: string; timeoutMs: number | undefined }> = [];

    let configuredMode: unknown = 'problems';
    let currentWorkspaceFolders: Array<{ uri: { scheme: string; fsPath: string } }> = [];
    let currentRunsDir = '';

    class FakeEventEmitter<T> {
      public readonly event = () => ({ dispose: () => undefined });
      public fire(_val?: T): void {}
      public dispose(): void {}
    }

    class FakeTreeItem {
      public label?: string;
      public collapsibleState?: number;
      constructor(label?: string, collapsibleState?: number) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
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
      Uri: {
        file: (fsPath: string) => ({ scheme: 'file', fsPath }),
      },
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
            if ((section === 'antigravityBridge' || section === 'antigravity') && key === 'liveProgress.autoOpen') {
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
      commands: {
        executeCommand: async () => undefined,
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

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-runmon-notif-'));
    try {
      const runsDir = path.join(tmpRoot, 'runs');
      const wsOrigin = path.join(tmpRoot, 'ws-origin');
      const wsUnrelated = path.join(tmpRoot, 'ws-unrelated');
      const repoTarget = path.join(tmpRoot, 'repo-target');
      fs.mkdirSync(runsDir, { recursive: true });
      fs.mkdirSync(wsOrigin, { recursive: true });
      fs.mkdirSync(wsUnrelated, { recursive: true });
      fs.mkdirSync(repoTarget, { recursive: true });
      currentRunsDir = runsDir;

      // Clear module cache so RunMonitorController picks up stubbed vscode
      for (const rel of ['../../runMonitor', '../../liveProgressPanel', '../../scmView']) {
        const resolved = require.resolve(rel);
        delete require.cache[resolved];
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

      const fakeContext = {} as unknown as import('vscode').ExtensionContext;
      const fakeOutput = { appendLine: () => undefined } as unknown as import('vscode').OutputChannel;

      const writeRun = (
        runId: string,
        opts: {
          alive: boolean;
          originCwd: string;
          cwd: string;
          brief: string;
          summary?: Record<string, unknown>;
          hasResponse?: boolean;
        },
      ) => {
        const dir = path.join(runsDir, runId);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'brief.md'), opts.brief, 'utf8');
        if (opts.hasResponse) {
          fs.writeFileSync(path.join(dir, 'response.md'), 'Response body\n', 'utf8');
        }
        fs.writeFileSync(
          path.join(dir, 'run_meta.json'),
          JSON.stringify({
            run_id: runId,
            run_dir: dir,
            pid: opts.alive ? process.pid : 999999,
            cwd: opts.cwd,
            origin_cwd: opts.originCwd,
            started_epoch: Math.floor(Date.now() / 1000),
            finished_at: opts.alive ? null : '2026-11-28T16:05:00+08:00',
            status: opts.alive ? 'running' : (opts.summary?.status as string) || 'ok',
          }),
          'utf8',
        );
        if (opts.summary) {
          fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(opts.summary), 'utf8');
        }
      };

      const resetCaptured = () => {
        infoToasts.length = 0;
        warnToasts.length = 0;
        errorToasts.length = 0;
        statusBarMessages.length = 0;
      };

      // Pre-existing already-finished error run on disk BEFORE window starts
      writeRun('20261128-155000-prefin', {
        alive: false,
        originCwd: wsOrigin,
        cwd: repoTarget,
        brief: '# Already finished timeout',
        summary: { status: 'timeout', cwd: repoTarget, origin_cwd: wsOrigin, warnings: [] },
      });

      // Helper to run an owning, unrelated, or empty monitor instance through a live->finished transition
      const createMonitor = (folders: string[]) => {
        currentWorkspaceFolders = folders.map(f => ({ uri: { scheme: 'file', fsPath: f } }));
        return new RunMonitorController(fakeContext, '', fakeScm, fakeOutput, {
          toastCoalesceMs: 0,
          disableWatchers: true,
        });
      };

      // 1. Owning window startup: pre-finished timeout run must NOT toast or flash status bar
      const owningMonitor = createMonitor([wsOrigin]);
      try {
        owningMonitor.refreshNow();
        assert.equal(infoToasts.length + warnToasts.length + errorToasts.length, 0);
        assert.equal(statusBarMessages.length, 0);

        // 2. Live run starts -> finishes as ok_with_warning (RESUME_DEFAULT_MODEL + REJECT title) -> SILENT status-bar flash only!
        writeRun('20261128-160100-benign', {
          alive: true,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# PR Review 结论为 REJECT',
        });
        owningMonitor.refreshNow();

        writeRun('20261128-160100-benign', {
          alive: false,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# PR Review 结论为 REJECT',
          hasResponse: true,
          summary: {
            status: 'ok_with_warning',
            cwd: repoTarget,
            origin_cwd: wsOrigin,
            warnings: [{ code: 'RESUME_DEFAULT_MODEL', requested_model: 'gemini-2.5-pro-xhigh' }],
            changes: { counts: { added: 0, modified: 10, deleted: 0, total: 10 } },
          },
        });
        owningMonitor.refreshNow();
        await new Promise(resolve => setImmediate(resolve));

        assert.equal(infoToasts.length, 0);
        assert.equal(warnToasts.length, 0);
        assert.equal(errorToasts.length, 0);
        assert.equal(statusBarMessages.length, 1);
        assert.equal(statusBarMessages[0].text, '$(check) AGY done: PR Review 结论为 REJECT');
        assert.equal(statusBarMessages[0].timeoutMs, 8000);

        // Re-running refreshNow must NOT re-emit status bar or toast (dedup)
        owningMonitor.refreshNow();
        assert.equal(statusBarMessages.length, 1);

        // 3. Live run finishes with MODEL_DOWNGRADE -> ONE concise Chinese warning toast, deduped on next refresh
        resetCaptured();
        writeRun('20261128-160200-downgrade', {
          alive: true,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# Refactor notification policy cleanly',
        });
        owningMonitor.refreshNow();

        writeRun('20261128-160200-downgrade', {
          alive: false,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# Refactor notification policy cleanly',
          hasResponse: true,
          summary: {
            status: 'ok_with_warning',
            cwd: repoTarget,
            origin_cwd: wsOrigin,
            warnings: [
              {
                code: 'MODEL_DOWNGRADE',
                requested_model: 'gemini-2.5-pro-xhigh',
                fallback_model: 'gemini-2.5-pro-high',
              },
            ],
            changes: { counts: { added: 1, modified: 1, deleted: 0, total: 2 } },
          },
        });
        owningMonitor.refreshNow();
        await new Promise(resolve => setImmediate(resolve));

        assert.equal(warnToasts.length, 1);
        assert.equal(errorToasts.length, 0);
        assert.equal(infoToasts.length, 0);
        assert.match(warnToasts[0].msg, /^Antigravity run needs attention: Refactor notification policy cleanly — Model downgraded/);
        assert.deepEqual(warnToasts[0].actions, ['Review Changes', 'Open Response', 'Live Progress']);

        // Second refresh must NOT re-toast
        owningMonitor.refreshNow();
        assert.equal(warnToasts.length, 1);

        // 4. Live run finishes with timeout -> ONE error toast
        resetCaptured();
        writeRun('20261128-160300-timeout', {
          alive: true,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# Long running task',
        });
        owningMonitor.refreshNow();

        writeRun('20261128-160300-timeout', {
          alive: false,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# Long running task',
          summary: { status: 'timeout', cwd: repoTarget, origin_cwd: wsOrigin, warnings: [] },
        });
        owningMonitor.refreshNow();
        await new Promise(resolve => setImmediate(resolve));

        assert.equal(errorToasts.length, 1);
        assert.equal(errorToasts[0].msg, 'Antigravity run needs attention: Long running task — Timed out');

        // 5. Cancelled run -> NO toast, status-bar cancelled flash; legacy boolean true -> 'problems'
        resetCaptured();
        configuredMode = true;
        writeRun('20261128-160350-cancelled', {
          alive: true,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# User cancelled run',
        });
        owningMonitor.refreshNow();
        writeRun('20261128-160350-cancelled', {
          alive: false,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# User cancelled run',
          summary: { status: 'cancelled', cwd: repoTarget, origin_cwd: wsOrigin, warnings: [] },
        });
        owningMonitor.refreshNow();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(infoToasts.length + warnToasts.length + errorToasts.length, 0);
        assert.equal(statusBarMessages.length, 1);
        assert.equal(statusBarMessages[0].text, '$(circle-slash) AGY cancelled: User cancelled run');

        // 6. Setting 'always' in owning window toasts routine ok; legacy boolean false silences even errors
        resetCaptured();
        configuredMode = 'always';
        writeRun('20261128-160400-always-ok', {
          alive: true,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# Routine ok under always',
        });
        owningMonitor.refreshNow();

        writeRun('20261128-160400-always-ok', {
          alive: false,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# Routine ok under always',
          summary: { status: 'ok', cwd: repoTarget, origin_cwd: wsOrigin, duration_s: 15, warnings: [] },
        });
        owningMonitor.refreshNow();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(infoToasts.length, 1);

        resetCaptured();
        configuredMode = false;
        writeRun('20261128-160500-never-err', {
          alive: true,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# Error under legacy false',
        });
        owningMonitor.refreshNow();
        writeRun('20261128-160500-never-err', {
          alive: false,
          originCwd: wsOrigin,
          cwd: repoTarget,
          brief: '# Error under legacy false',
          summary: { status: 'error', cwd: repoTarget, origin_cwd: wsOrigin, warnings: [] },
        });
        owningMonitor.refreshNow();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(infoToasts.length + warnToasts.length + errorToasts.length, 0);
        assert.equal(statusBarMessages.length, 0);
      } finally {
        owningMonitor.dispose();
      }

      // 6. Unrelated window AND empty window: even under mode='always' with an error run -> ZERO toasts and ZERO status bar flashes!
      for (const nonOwningFolders of [[wsUnrelated], [repoTarget], []]) {
        resetCaptured();
        configuredMode = 'always';
        const foreignMonitor = createMonitor(nonOwningFolders);
        try {
          foreignMonitor.refreshNow();
          const runId = `20261128-160600-foreign-${nonOwningFolders.length}-${nonOwningFolders[0] ? path.basename(nonOwningFolders[0]) : 'empty'}`;
          writeRun(runId, {
            alive: true,
            originCwd: wsOrigin,
            cwd: repoTarget,
            brief: '# Should never notify foreign window',
          });
          foreignMonitor.refreshNow();

          writeRun(runId, {
            alive: false,
            originCwd: wsOrigin,
            cwd: repoTarget,
            brief: '# Should never notify foreign window',
            summary: { status: 'timeout', cwd: repoTarget, origin_cwd: wsOrigin, warnings: [] },
          });
          foreignMonitor.refreshNow();
          await new Promise(resolve => setImmediate(resolve));

          assert.equal(
            infoToasts.length + warnToasts.length + errorToasts.length,
            0,
            `non-owning window (${JSON.stringify(nonOwningFolders)}) must never toast`,
          );
          assert.equal(
            statusBarMessages.length,
            0,
            `non-owning window (${JSON.stringify(nonOwningFolders)}) must never flash status bar`,
          );
        } finally {
          foreignMonitor.dispose();
        }
      }
    } finally {
      modAny._load = origLoad;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
