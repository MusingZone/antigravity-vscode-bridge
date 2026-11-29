import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { openFileWithFallback, resolveBriefFilePath } from '../../core/fileOpenStrategy';
import { ParsedRun, parseRunDirectory } from '../../core/runParser';
import {
  buildRunTreeFingerprint,
  computeTreeRefreshPlan,
  extractRunDirFromArg,
  extractRunFromArg,
} from '../../core/runTreeState';

function makeRun(overrides: Partial<ParsedRun> = {}): ParsedRun {
  return {
    runId: '20261128-100000-demo01',
    runDir: path.resolve('C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\20261128-100000-demo01'),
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
    elapsedSeconds: 840,
    lastProgressLine: 'tool read_file commands.mjs',
    lastProgressKind: 'tool',
    lastActivitySummary: 'read_file commands.mjs',
    warnings: [],
    hasCriticalWarning: false,
    conversationId: 'conv-1',
    pid: 10001,
    childPid: 10002,
    lockFile: null,
    changeCounts: null,
    briefTitle: 'Task: fix retry handler',
    hasBrief: true,
    hasResponse: false,
    hasChangesJson: false,
    ...overrides,
  };
}

describe('Problem 1 regression: running run tree refresh stability, arg extraction, and resilient file opening', () => {
  it('does NOT trigger a TreeView refresh when only elapsedSeconds ticks on a running run', () => {
    const runningT1 = makeRun({ elapsedSeconds: 840 });
    const finished = makeRun({
      runId: '20261128-090000-demo02',
      runDir: path.resolve('C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\20261128-090000-demo02'),
      alive: false,
      status: 'ok',
      elapsedSeconds: 771,
      hasResponse: true,
      hasChangesJson: true,
      changeCounts: { added: 0, modified: 3, deleted: 0, total: 3 },
    });

    const opts = (r: ParsedRun) => ({
      isSelectedInScm: r.runId === runningT1.runId,
      canCancel: r.alive,
      effectiveChangeCounts: r.changeCounts,
    });

    // Initial render -> root refresh
    const plan0 = computeTreeRefreshPlan([], new Map(), [runningT1, finished], opts);
    assert.equal(plan0.kind, 'root');

    // 1 second later: ONLY elapsedSeconds changed on the running run -> MUST be 'none'
    // (before fix: every 1s poll fired root onDidChangeTreeData, wiping ExtHostTreeView._elements
    //  and calling actionBar.clear() on the running row's inline buttons every second)
    const runningT2 = makeRun({ elapsedSeconds: 841 });
    assert.equal(
      buildRunTreeFingerprint(runningT1, opts(runningT1)),
      buildRunTreeFingerprint(runningT2, opts(runningT2)),
    );
    const plan1 = computeTreeRefreshPlan(plan0.nextOrder, plan0.nextFingerprints, [runningT2, finished], opts);
    assert.equal(plan1.kind, 'none');

    // When a real visible field changes on the running run (e.g. live changeCounts or lastProgressLine),
    // refresh MUST be element-scoped ('items'), NEVER a full 'root' wipe!
    const runningT3 = makeRun({
      elapsedSeconds: 845,
      lastProgressLine: 'tool edit_file commands.mjs',
      changeCounts: { added: 1, modified: 2, deleted: 0, total: 3 },
    });
    const plan2 = computeTreeRefreshPlan(plan1.nextOrder, plan1.nextFingerprints, [runningT3, finished], opts);
    assert.equal(plan2.kind, 'items');
    if (plan2.kind === 'items') {
      assert.deepEqual(plan2.changedRunDirs, [runningT3.runDir]);
    }
  });

  it('extracts running run (without summary.json) from RunItemNode, RunDetailNode, ParsedRun, string, or null', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-p1-'));
    try {
      const liveDir = path.join(tmpRoot, '20261128-100000-demo01');
      fs.mkdirSync(liveDir, { recursive: true });
      fs.writeFileSync(path.join(liveDir, 'brief.md'), '# Running Task Brief\n\nBody text.\n', 'utf8');
      fs.writeFileSync(
        path.join(liveDir, 'run_meta.json'),
        JSON.stringify({
          run_id: '20261128-100000-demo01',
          run_dir: liveDir,
          pid: 99999,
          cwd: 'C:\\repo\\demo',
          started_epoch: 1795831200,
          finished_at: null,
          status: 'running',
          requested_model: 'gemini-2.5-pro-xhigh',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(liveDir, 'progress.jsonl'),
        '{"seq":1,"elapsed_s":0.0,"kind":"start","line":"[agy 00:00] start","model":"gemini-2.5-pro-xhigh"}\n',
        'utf8',
      );

      const parsedRunning = parseRunDirectory(liveDir, { pidAliveFn: p => p === 99999, nowMs: 1795831260000 });
      assert.ok(parsedRunning);
      assert.equal(parsedRunning.alive, true);
      assert.equal(parsedRunning.hasBrief, true);
      assert.equal(parsedRunning.hasResponse, false);
      assert.equal(resolveBriefFilePath(parsedRunning.runDir), path.join(liveDir, 'brief.md'));

      const finished = makeRun({
        runId: '20261128-090000-demo02',
        runDir: path.join(tmpRoot, '20261128-090000-demo02'),
        alive: false,
        status: 'ok',
      });
      const runs = [parsedRunning, finished];

      // From RunItemNode / RunDetailNode carrier `{ run }`
      assert.equal(extractRunFromArg({ run: parsedRunning }, runs, finished)?.runId, parsedRunning.runId);
      assert.equal(extractRunDirFromArg({ run: parsedRunning }, runs, finished), parsedRunning.runDir);

      // From raw ParsedRun
      assert.equal(extractRunFromArg(parsedRunning, runs, finished)?.runId, parsedRunning.runId);

      // From string runDir (case-insensitive on Windows)
      const upperDir = process.platform === 'win32' ? liveDir.toUpperCase() : liveDir;
      assert.equal(extractRunFromArg(upperDir, runs, finished)?.runId, parsedRunning.runId);
      assert.equal(extractRunDirFromArg(upperDir, runs, finished), path.resolve(upperDir));

      // From null/undefined -> uses fallback cleanly
      assert.equal(extractRunFromArg(null, runs, parsedRunning)?.runId, parsedRunning.runId);
      assert.equal(extractRunFromArg(undefined, runs, undefined)?.runId, parsedRunning.runId);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('opens Markdown with preview:false, falls back to textDocument if vscode.open fails, and surfaces errors instead of silent no-op', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-openfallback-'));
    try {
      const briefPath = path.join(tmpDir, 'brief.md');
      fs.writeFileSync(briefPath, '# Brief\n', 'utf8');

      // 1. Happy path uses vscode.open with preview: false
      const calls: Array<{ kind: string; preview: boolean }> = [];
      const okRes = await openFileWithFallback(briefPath, {
        openWithAssociation: async (_fp, opts) => {
          calls.push({ kind: 'vscode.open', preview: opts.preview });
        },
        openAsTextDocument: async (_fp, opts) => {
          calls.push({ kind: 'textDocument', preview: opts.preview });
        },
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.openedWith, 'vscode.open');
      assert.equal(okRes.usedFallback, false);
      assert.deepEqual(calls, [{ kind: 'vscode.open', preview: false }]);

      // 2. If vscode.open throws (e.g. custom markdown preview failure on AppData file), falls back to textDocument
      let fallbackLogged = false;
      const fbRes = await openFileWithFallback(briefPath, {
        openWithAssociation: async () => {
          throw new Error('custom editor failed');
        },
        openAsTextDocument: async (_fp, opts) => {
          assert.equal(opts.preview, false);
        },
        onFallback: () => {
          fallbackLogged = true;
        },
      });
      assert.equal(fbRes.ok, true);
      assert.equal(fbRes.openedWith, 'textDocument');
      assert.equal(fbRes.usedFallback, true);
      assert.equal(fallbackLogged, true);

      // 3. Missing file returns structured error (never silent no-op)
      const missingRes = await openFileWithFallback(path.join(tmpDir, 'missing.md'), {
        openWithAssociation: async () => undefined,
        openAsTextDocument: async () => undefined,
      });
      assert.equal(missingRes.ok, false);
      assert.match(missingRes.error || '', /does not exist/);

      // 4. Both openers throw -> returns explicit error message
      const errRes = await openFileWithFallback(briefPath, {
        openWithAssociation: async () => {
          throw new Error('preview crashed');
        },
        openAsTextDocument: async () => {
          throw new Error('permission denied');
        },
      });
      assert.equal(errRes.ok, false);
      assert.match(errRes.error || '', /permission denied/);
      assert.match(errRes.error || '', /preview crashed/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
