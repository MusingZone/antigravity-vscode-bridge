import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
  buildLiveProgressViewModel,
  createLiveProgressAccumulator,
  extractCurrentActivityFromRecords,
  filterTimelineItems,
  formatStatusBarRunningText,
  ingestProgressRecords,
  looksLikeFileTarget,
  resolveProgressFilePath,
  snapshotLiveProgressViewModel,
} from '../../core/liveProgressModel';
import { ParsedRun, parseRunDirectory, ProgressRecord } from '../../core/runParser';

function makeSampleRun(overrides: Partial<ParsedRun> = {}): ParsedRun {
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
    elapsedSeconds: 721,
    lastProgressLine: 'tool read_file scripts/lib/commands.mjs',
    lastProgressKind: 'tool',
    lastActivitySummary: 'read_file commands.mjs',
    warnings: [],
    hasCriticalWarning: false,
    conversationId: 'conv-1',
    pid: 10001,
    childPid: 10002,
    lockFile: null,
    changeCounts: null,
    briefTitle: 'Fix webhook retry handler',
    hasBrief: true,
    hasResponse: false,
    hasChangesJson: false,
    ...overrides,
  };
}

describe('liveProgressModel (localized labels, deduplication, heartbeat handling, filtering, status bar)', () => {
  it('maps event kinds to readable labels, collapses consecutive duplicates, and keeps heartbeats out of the timeline', () => {
    const records: ProgressRecord[] = [
      { seq: 1, elapsed_s: 0, kind: 'start', line: '[agy 00:00] start run_id=r1 model=gemini-2.5-pro-xhigh', model: 'gemini-2.5-pro-xhigh' },
      { seq: 2, elapsed_s: 3.5, kind: 'init', line: '[agy 00:03] init conv=c1 model=gemini-2.5-pro-xhigh mode=always-proceed', model: 'gemini-2.5-pro-xhigh', permission_mode: 'always-proceed' },
      { seq: 3, elapsed_s: 12, kind: 'says', step_index: 1, text: 'Inspecting repo structure.', full_text: 'Inspecting repo structure in full detail with extra notes.', line: '[agy 00:12] says: Inspecting repo structure.' },
      { seq: 4, elapsed_s: 15, kind: 'tool', step_index: 2, tool: 'read_file', target: 'scripts/lib/commands.mjs', line: '[agy 00:15] tool read_file scripts/lib/commands.mjs' },
      { seq: 5, elapsed_s: 16, kind: 'tool', step_index: 3, tool: 'read_file', target: 'scripts/lib/commands.mjs', line: '[agy 00:16] tool read_file scripts/lib/commands.mjs' },
      { seq: 6, elapsed_s: 17, kind: 'tool', step_index: 4, tool: 'read_file', target: 'scripts/lib/commands.mjs', line: '[agy 00:17] tool read_file scripts/lib/commands.mjs' },
      {
        seq: 7,
        elapsed_s: 60,
        kind: 'heartbeat',
        line: '[agy 01:00] heartbeat elapsed=60s steps=4 tools=3 tokens=125000 active=thinking/responding',
        steps: 4,
        tool_steps: 3,
        tokens: { input_tokens: 110000, output_tokens: 15000, thinking_tokens: 4000, total_tokens: 125000 },
        active: 'thinking/responding',
      },
      { seq: 8, elapsed_s: 65, kind: 'file_write', step_index: 5, tool: 'edit_file', file: 'src\\server\\subscriptions.ts', line: '[agy 01:05] tool edit_file src\\server\\subscriptions.ts' },
      { seq: 9, elapsed_s: 66, kind: 'file_write', step_index: 6, tool: 'edit_file', file: 'src\\server\\subscriptions.ts', line: '[agy 01:06] tool edit_file src\\server\\subscriptions.ts' },
      { seq: 10, elapsed_s: 70, kind: 'cmd_start', step_index: 7, tool: 'run_command', cmd: 'npm.cmd test', line: '[agy 01:10] cmd start: npm.cmd test' },
      { seq: 11, elapsed_s: 74, kind: 'cmd_failed', step_index: 7, tool: 'run_command', cmd: 'npm.cmd test', exit: 1, duration_s: 4.1, output_tail: 'AssertionError: boom', line: '[agy 01:14] cmd FAILED (exit 1) (4.1s): npm.cmd test' },
      { seq: 12, elapsed_s: 75, kind: 'warning', code: 'MODEL_DOWNGRADE', line: '[agy 01:15] warning MODEL_DOWNGRADE: xhigh -> high' },
      { seq: 13, elapsed_s: 76, kind: 'plan', text: '1. 修复错误 2. 重跑测试', line: '[agy 01:16] plan: 1. 修复错误 2. 重跑测试' },
      { seq: 14, elapsed_s: 80, kind: 'done', status: 'ok', duration_s: 80, tool_steps: 6, changes: { added: 0, modified: 1, deleted: 0, total: 1 }, line: '[agy 01:20] done status=ok' },
    ];

    const vm = buildLiveProgressViewModel(makeSampleRun({ alive: false, status: 'ok', hasResponse: true }), records);

    // Heartbeat must NOT appear in timeline items
    assert.equal(vm.items.some(it => it.rawKind === 'heartbeat'), false);
    assert.ok(vm.heartbeat);
    assert.equal(vm.heartbeat.steps, 4);
    assert.equal(vm.heartbeat.activeLabel, 'Thinking / responding');
    assert.equal(vm.stats.tokensTotal, 125000);
    assert.equal(vm.stats.tokensThinking, 4000);
    assert.equal(vm.stats.errors, 1);

    // Consecutive duplicates collapsed: 3x read_file -> count 3; 2x edit_file -> count 2
    const readItem = vm.items.find(it => it.displayKind === 'read_file');
    assert.ok(readItem);
    assert.equal(readItem.label, 'Read');
    assert.equal(readItem.count, 3);
    assert.equal(readItem.filePath, 'scripts/lib/commands.mjs');

    const writeItem = vm.items.find(it => it.displayKind === 'file_write');
    assert.ok(writeItem);
    assert.equal(writeItem.label, 'Edit');
    assert.equal(writeItem.count, 2);
    assert.equal(writeItem.filePath, 'src\\server\\subscriptions.ts');

    // Verify default English labels across kinds
    assert.equal(vm.items.find(it => it.rawKind === 'start')?.label, 'Start');
    assert.equal(vm.items.find(it => it.rawKind === 'init')?.label, 'Init');
    assert.equal(vm.items.find(it => it.rawKind === 'says')?.label, 'Thinking');
    assert.equal(vm.items.find(it => it.rawKind === 'cmd_start')?.label, 'Command');
    assert.equal(vm.items.find(it => it.rawKind === 'cmd_failed')?.label, 'Error');
    assert.equal(vm.items.find(it => it.rawKind === 'warning')?.label, 'Critical');
    assert.equal(vm.items.find(it => it.rawKind === 'plan')?.label, 'Plan');
    assert.equal(vm.items.find(it => it.rawKind === 'done')?.label, 'Done');

    // Verify filtering (all / tools / thinking / errors)
    assert.equal(filterTimelineItems(vm.items, 'all').length, vm.items.length);
    const toolItems = filterTimelineItems(vm.items, 'tools');
    assert.ok(toolItems.some(i => i.displayKind === 'read_file'));
    assert.ok(toolItems.some(i => i.displayKind === 'file_write'));
    assert.ok(toolItems.some(i => i.displayKind === 'cmd_start'));
    assert.ok(toolItems.some(i => i.displayKind === 'cmd_failed'));
    assert.equal(toolItems.some(i => i.rawKind === 'says'), false);

    const thinkingItems = filterTimelineItems(vm.items, 'thinking');
    assert.equal(thinkingItems.length, 2); // says + plan

    const errorItems = filterTimelineItems(vm.items, 'errors');
    assert.equal(errorItems.length, 2); // cmd_failed + warning
  });

  it('supports incremental ingestion with duplicate collapse across batches', () => {
    const acc = createLiveProgressAccumulator();
    const d1 = ingestProgressRecords(acc, [
      { seq: 1, elapsed_s: 5, kind: 'tool', tool: 'read_file', target: 'a.ts', line: '[agy 00:05] tool read_file a.ts' },
    ]);
    assert.equal(d1.addedItems.length, 1);
    assert.equal(d1.updatedLastItem, null);

    const d2 = ingestProgressRecords(acc, [
      { seq: 2, elapsed_s: 6, kind: 'tool', tool: 'read_file', target: 'a.ts', line: '[agy 00:06] tool read_file a.ts' },
      { seq: 3, elapsed_s: 7, kind: 'file_write', tool: 'edit_file', file: 'b.ts', line: '[agy 00:07] tool edit_file b.ts' },
    ]);
    assert.equal(d2.addedItems.length, 1);
    assert.equal(d2.addedItems[0].filePath, 'b.ts');
    assert.ok(d2.updatedLastItem);
    assert.equal(d2.updatedLastItem.count, 2);

    const vm = snapshotLiveProgressViewModel(makeSampleRun(), acc);
    assert.equal(vm.items.length, 2);
    assert.equal(vm.items[0].count, 2);
    assert.equal(vm.items[1].count, 1);
  });

  it('distinguishes clickable file targets from URLs/regexes and resolves relative or truncated paths', () => {
    assert.equal(looksLikeFileTarget('src/core/runParser.ts', 'read_file'), true);
    assert.equal(looksLikeFileTarget('https://code.visualstudio.com/docs', 'search_web'), false);
    assert.equal(looksLikeFileTarget('to=worker-1', 'send_message'), false);
    assert.equal(looksLikeFileTarget('foo|bar.*', 'grep_search'), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-pathres-'));
    try {
      const subDir = path.join(tmpDir, 'skills', 'very-long-folder-name-for-truncation-check-' + 'x'.repeat(80));
      fs.mkdirSync(subDir, { recursive: true });
      const skillFile = path.join(subDir, 'SKILL.md');
      fs.writeFileSync(skillFile, '# Skill\n', 'utf8');

      // Relative path resolution
      const rel = path.relative(tmpDir, skillFile);
      assert.equal(resolveProgressFilePath(rel, tmpDir), skillFile);

      // Wrapper-truncated 140-char absolute path recovery (`...\SKILL.m` -> `...\SKILL.md`)
      const truncated = skillFile.slice(0, skillFile.length - 1);
      assert.ok(truncated.length >= 135);
      assert.equal(resolveProgressFilePath(truncated, tmpDir), skillFile);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('formats status bar running activity concisely and extracts it during parseRunDirectory', () => {
    const records: ProgressRecord[] = [
      { seq: 1, elapsed_s: 1, kind: 'start', line: '[agy 00:01] start' },
      { seq: 2, elapsed_s: 721, kind: 'tool', tool: 'read_file', target: 'scripts/lib/commands.mjs', line: '[agy 12:01] tool read_file scripts/lib/commands.mjs' },
    ];
    assert.equal(extractCurrentActivityFromRecords(records), 'read_file commands.mjs');

    const statusBar = formatStatusBarRunningText(
      makeSampleRun({ elapsedSeconds: 721, lastActivitySummary: 'read_file commands.mjs' }),
    );
    assert.equal(statusBar, '$(sync~spin) AGY 12:01 · read_file commands.mjs');

    // Verify parseRunDirectory populates lastActivitySummary on real disk fixture
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-act-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'run_meta.json'),
        JSON.stringify({ run_id: 'r-act', pid: 4444, started_epoch: 1000, status: 'running' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'progress.jsonl'),
        '{"seq":1,"elapsed_s":10,"kind":"tool","tool":"read_file","target":"scripts/lib/commands.mjs","line":"[agy 00:10] tool read_file scripts/lib/commands.mjs"}\n',
        'utf8',
      );
      const parsed = parseRunDirectory(tmpDir, { pidAliveFn: p => p === 4444, nowMs: 1721000 });
      assert.ok(parsed);
      assert.equal(parsed.lastActivitySummary, 'read_file commands.mjs');
      assert.equal(formatStatusBarRunningText(parsed), '$(sync~spin) AGY 12:01 · read_file commands.mjs');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
