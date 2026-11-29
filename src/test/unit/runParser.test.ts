import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
  formatDuration,
  formatProgressRecord,
  formatWarningSummary,
  listRunsFromDirectories,
  parseProgressText,
  parseRunDirectory,
  ProgressTailer,
} from '../../core/runParser';

describe('runParser and progress formatting', () => {
  it('formats durations and readable progress lines cleanly', () => {
    assert.equal(formatDuration(0), '00:00');
    assert.equal(formatDuration(75.8), '01:15');
    assert.equal(formatDuration(3661), '1:01:01');

    const warnLine = formatProgressRecord(
      {
        seq: 2,
        elapsed_s: 12,
        kind: 'warning',
        line: '[agy 00:12] warning MODEL_DOWNGRADE: gemini-2.5-pro-xhigh -> gemini-2.5-pro-high',
      },
      '20261125-190000-abc123',
    );
    assert.match(warnLine, /\[WARN\]/);
    assert.match(warnLine, /MODEL_DOWNGRADE/);

    const editLine = formatProgressRecord({
      seq: 3,
      elapsed_s: 45,
      kind: 'file_write',
      line: '[agy 00:45] tool edit_file src/index.ts',
    });
    assert.equal(editLine, '[00:45] [EDIT] tool edit_file src/index.ts');

    const warnSummary = formatWarningSummary({
      code: 'MODEL_DOWNGRADE',
      requested_model: 'gemini-2.5-pro-xhigh',
      fallback_model: 'gemini-2.5-pro-high',
    });
    assert.equal(warnSummary, 'MODEL_DOWNGRADE: gemini-2.5-pro-xhigh -> gemini-2.5-pro-high');
  });

  it('ignores incomplete trailing JSONL line while run is live and parses it once finished', () => {
    const raw =
      '{"seq":1,"elapsed_s":0.1,"kind":"start","line":"[agy 00:00] start"}\n' +
      '{"seq":2,"elapsed_s":2.5,"kind":"tool","line":"[agy 00:02] tool read_file"';

    const liveRecords = parseProgressText(raw, true);
    assert.equal(liveRecords.length, 1);
    assert.equal(liveRecords[0].seq, 1);

    const completeRaw = raw + '}\n';
    const doneRecords = parseProgressText(completeRaw, false);
    assert.equal(doneRecords.length, 2);
    assert.equal(doneRecords[1].seq, 2);
  });

  it('parses live and finished run directories and flags critical warnings', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-runparser-'));
    try {
      const liveDir = path.join(tmpRoot, '20261125-191000-live01');
      fs.mkdirSync(liveDir, { recursive: true });
      fs.writeFileSync(path.join(liveDir, 'brief.md'), 'Test brief', 'utf8');
      fs.writeFileSync(
        path.join(liveDir, 'run_meta.json'),
        JSON.stringify({
          run_id: '20261125-191000-live01',
          pid: 4242,
          cwd: 'C:\\repo\\demo',
          started_epoch: 1000,
          status: 'running',
          requested_model: 'gemini-2.5-pro-high',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(liveDir, 'progress.jsonl'),
        '{"seq":1,"elapsed_s":1.0,"kind":"init","model":"gemini-2.5-pro-high","conversation_id":"conv-1","line":"[agy 00:01] init"}\n' +
          '{"seq":2,"elapsed_s":4.0,"kind":"warning","code":"MODEL_DOWNGRADE","line":"[agy 00:04] warning MODEL_DOWNGRADE: xhigh -> high"}\n' +
          '{"seq":3,"elapsed_s":8.0,"kind":"file_write","file":"app.py","line":"[agy 00:08] tool edit_file app.py"}\n',
        'utf8',
      );

      const parsedLive = parseRunDirectory(liveDir, {
        pidAliveFn: pid => pid === 4242,
        nowMs: 1025 * 1000,
      });
      assert.ok(parsedLive);
      assert.equal(parsedLive.alive, true);
      assert.equal(parsedLive.status, 'running');
      assert.equal(parsedLive.model, 'gemini-2.5-pro-high');
      assert.equal(parsedLive.elapsedSeconds, 25);
      assert.equal(parsedLive.hasCriticalWarning, true);
      assert.equal(parsedLive.lastProgressLine, 'tool edit_file app.py');
      assert.equal(parsedLive.hasBrief, true);

      const doneDir = path.join(tmpRoot, '20261125-190500-acp-done02');
      fs.mkdirSync(doneDir, { recursive: true });
      fs.writeFileSync(path.join(doneDir, 'response.md'), 'Completed output', 'utf8');
      fs.writeFileSync(
        path.join(doneDir, 'summary.json'),
        JSON.stringify({
          status: 'ok',
          client_selected_model: 'gemini-2.5-flash-high',
          cwd: 'C:\\repo\\demo',
          duration_s: 14.2,
          warnings: [],
          changes: { counts: { added: 1, modified: 2, deleted: 0, total: 3 } },
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(doneDir, 'run_meta.json'),
        JSON.stringify({
          run_id: '20261125-190500-acp-done02',
          started_epoch: 900,
          finished_at: '2026-11-25T19:05:14+08:00',
          status: 'ok',
          source: 'acp',
        }),
        'utf8',
      );

      const runs = listRunsFromDirectories([tmpRoot], {
        pidAliveFn: pid => pid === 4242,
        nowMs: 1025 * 1000,
      });
      assert.equal(runs.length, 2);
      assert.equal(runs[0].runId, '20261125-191000-live01');
      assert.equal(runs[1].runId, '20261125-190500-acp-done02');
      assert.equal(runs[1].source, 'acp');
      assert.equal(runs[1].changeCounts?.total, 3);
      assert.equal(parsedLive.originCwd, '');
      assert.equal(runs[1].originCwd, '');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('parses origin_cwd with precedence summary.json > run_meta.json > progress.jsonl and defaults to empty string', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-origin-'));
    try {
      // 1. progress.jsonl only
      const dirProg = path.join(tmpRoot, 'r-prog');
      fs.mkdirSync(dirProg, { recursive: true });
      fs.writeFileSync(
        path.join(dirProg, 'progress.jsonl'),
        '{"seq":1,"elapsed_s":0.1,"kind":"start","cwd":"C:\\\\repo\\\\b","origin_cwd":"C:\\\\ws\\\\from-progress","line":"[agy 00:00] start"}\n',
        'utf8',
      );
      const parsedProg = parseRunDirectory(dirProg, { pidAliveFn: () => false });
      assert.equal(parsedProg?.originCwd, 'C:\\ws\\from-progress');

      // 2. run_meta.json overrides progress.jsonl
      const dirMeta = path.join(tmpRoot, 'r-meta');
      fs.mkdirSync(dirMeta, { recursive: true });
      fs.writeFileSync(
        path.join(dirMeta, 'run_meta.json'),
        JSON.stringify({ run_id: 'r-meta', cwd: 'C:\\repo\\b', origin_cwd: 'C:\\ws\\from-meta', status: 'running' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(dirMeta, 'progress.jsonl'),
        '{"seq":1,"elapsed_s":0.1,"kind":"start","origin_cwd":"C:\\\\ws\\\\from-progress","line":"[agy 00:00] start"}\n',
        'utf8',
      );
      const parsedMeta = parseRunDirectory(dirMeta, { pidAliveFn: () => false });
      assert.equal(parsedMeta?.originCwd, 'C:\\ws\\from-meta');

      // 3. summary.json overrides both run_meta.json and progress.jsonl
      const dirSummary = path.join(tmpRoot, 'r-summary');
      fs.mkdirSync(dirSummary, { recursive: true });
      fs.writeFileSync(
        path.join(dirSummary, 'run_meta.json'),
        JSON.stringify({ run_id: 'r-summary', cwd: 'C:\\repo\\b', origin_cwd: 'C:\\ws\\from-meta', status: 'ok' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(dirSummary, 'summary.json'),
        JSON.stringify({ status: 'ok', cwd: 'C:\\repo\\b', origin_cwd: 'C:\\ws\\from-summary' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(dirSummary, 'progress.jsonl'),
        '{"seq":1,"elapsed_s":0.1,"kind":"start","origin_cwd":"C:\\\\ws\\\\from-progress","line":"[agy 00:00] start"}\n',
        'utf8',
      );
      const parsedSummary = parseRunDirectory(dirSummary, { pidAliveFn: () => false });
      assert.equal(parsedSummary?.originCwd, 'C:\\ws\\from-summary');

      // 4. Absent everywhere -> ''
      const dirLegacy = path.join(tmpRoot, 'r-legacy');
      fs.mkdirSync(dirLegacy, { recursive: true });
      fs.writeFileSync(
        path.join(dirLegacy, 'run_meta.json'),
        JSON.stringify({ run_id: 'r-legacy', cwd: 'C:\\repo\\b', status: 'ok' }),
        'utf8',
      );
      const parsedLegacy = parseRunDirectory(dirLegacy, { pidAliveFn: () => false });
      assert.equal(parsedLegacy?.originCwd, '');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('tails progress.jsonl incrementally without re-emitting earlier lines', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-tailer-'));
    try {
      const progFile = path.join(tmpDir, 'progress.jsonl');
      fs.writeFileSync(
        progFile,
        '{"seq":1,"elapsed_s":0.5,"kind":"start","line":"[agy 00:00] start"}\n' +
          '{"seq":2,"elapsed_s":1.5,"kind":"tool","line":"[agy 00:01] partial',
        'utf8',
      );

      const tailer = new ProgressTailer();
      const batch1 = tailer.readNewRecords(tmpDir, true);
      assert.equal(batch1.length, 1);
      assert.equal(batch1[0].seq, 1);

      fs.appendFileSync(
        progFile,
        ' finished"}\n{"seq":3,"elapsed_s":3.0,"kind":"done","line":"[agy 00:03] done"}\n',
        'utf8',
      );
      const batch2 = tailer.readNewRecords(tmpDir, false);
      assert.equal(batch2.length, 2);
      assert.equal(batch2[0].seq, 2);
      assert.equal(batch2[1].seq, 3);

      const batch3 = tailer.readNewRecords(tmpDir, false);
      assert.equal(batch3.length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns non-final status "finalizing" instead of stopped_without_summary when run_meta.json or summary.json is transiently unreadable', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-unreadable-'));
    const nodeFs = require('fs') as typeof fs;
    const origReadFileSync = nodeFs.readFileSync;
    try {
      // 1. Truncated run_meta.json (mid-write) during an active run -> non-final 'finalizing', NOT 'stopped_without_summary'
      const truncMetaDir = path.join(tmpRoot, '20261128-190000-trunc-meta');
      fs.mkdirSync(truncMetaDir, { recursive: true });
      const truncMetaPath = path.join(truncMetaDir, 'run_meta.json');
      fs.writeFileSync(truncMetaPath, '{"run_id": "20261128-190000-trunc-meta", "pid":', 'utf8');
      fs.writeFileSync(
        path.join(truncMetaDir, 'progress.jsonl'),
        '{"seq":1,"elapsed_s":1.0,"kind":"start","cwd":"C:\\\\repo\\\\a","origin_cwd":"C:\\\\ws\\\\a","line":"start"}\n',
        'utf8',
      );
      const parsedTruncMeta = parseRunDirectory(truncMetaDir, { pidAliveFn: () => false });
      assert.ok(parsedTruncMeta);
      assert.equal(parsedTruncMeta.alive, false);
      assert.equal(parsedTruncMeta.metaUnreadable, true);
      assert.equal(parsedTruncMeta.status, 'finalizing');

      // 2. Transient Windows EBUSY lock on run_meta.json -> non-final 'finalizing', NOT 'stopped_without_summary'
      const lockedMetaDir = path.join(tmpRoot, '20261128-190001-locked-meta');
      fs.mkdirSync(lockedMetaDir, { recursive: true });
      const lockedMetaPath = path.join(lockedMetaDir, 'run_meta.json');
      fs.writeFileSync(
        lockedMetaPath,
        JSON.stringify({ run_id: '20261128-190001-locked-meta', pid: 4242, status: 'running' }),
        'utf8',
      );
      nodeFs.readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (typeof p === 'string' && path.resolve(p) === path.resolve(lockedMetaPath)) {
          const err = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return (origReadFileSync as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.readFileSync;

      const parsedLockedMeta = parseRunDirectory(lockedMetaDir, { pidAliveFn: pid => pid === 4242 });
      nodeFs.readFileSync = origReadFileSync;
      assert.ok(parsedLockedMeta);
      assert.equal(parsedLockedMeta.alive, false);
      assert.equal(parsedLockedMeta.metaUnreadable, true);
      assert.equal(parsedLockedMeta.status, 'finalizing');

      // 3. Unreadable half-written summary.json alongside run_meta.json -> non-final 'finalizing' (never final status)
      const truncSummaryDir = path.join(tmpRoot, '20261128-190002-trunc-summary');
      fs.mkdirSync(truncSummaryDir, { recursive: true });
      fs.writeFileSync(
        path.join(truncSummaryDir, 'run_meta.json'),
        JSON.stringify({
          run_id: '20261128-190002-trunc-summary',
          pid: 999999,
          finished_at: '2026-11-28T19:00:05+08:00',
          status: 'ok',
        }),
        'utf8',
      );
      fs.writeFileSync(path.join(truncSummaryDir, 'summary.json'), '{"status": "ok", "part', 'utf8');
      const parsedTruncSummary = parseRunDirectory(truncSummaryDir, { pidAliveFn: () => false });
      assert.ok(parsedTruncSummary);
      assert.equal(parsedTruncSummary.alive, false);
      assert.equal(parsedTruncSummary.summaryUnreadable, true);
      assert.equal(parsedTruncSummary.status, 'finalizing');
    } finally {
      nodeFs.readFileSync = origReadFileSync;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ProgressTailer catches transient EBUSY/EPERM/ENOENT I/O errors without losing offset and recovers on next read', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-tailer-io-'));
    const nodeFs = require('fs') as typeof fs;
    const origOpenSync = nodeFs.openSync;
    const origReadSync = nodeFs.readSync;
    const origCloseSync = nodeFs.closeSync;
    try {
      const progFile = path.join(tmpDir, 'progress.jsonl');
      fs.writeFileSync(
        progFile,
        '{"seq":1,"elapsed_s":0.5,"kind":"start","line":"[agy 00:00] start"}\n',
        'utf8',
      );

      const tailer = new ProgressTailer();
      const first = tailer.readNewRecords(tmpDir, true);
      assert.equal(first.length, 1);
      assert.equal(first[0].seq, 1);

      fs.appendFileSync(
        progFile,
        '{"seq":2,"elapsed_s":2.0,"kind":"tool","line":"[agy 00:02] tool read_file a.ts"}\n',
        'utf8',
      );

      // Transient openSync failures (EBUSY, EPERM, ENOENT) must return [] instead of throwing
      for (const code of ['EBUSY', 'EPERM', 'ENOENT']) {
        nodeFs.openSync = ((p: fs.PathLike, ...rest: unknown[]) => {
          if (typeof p === 'string' && path.resolve(p) === path.resolve(progFile)) {
            const err = new Error(`${code} simulated`) as NodeJS.ErrnoException;
            err.code = code;
            throw err;
          }
          return (origOpenSync as (...args: unknown[]) => unknown)(p, ...rest);
        }) as typeof fs.openSync;

        assert.deepEqual(
          tailer.readNewRecords(tmpDir, true),
          [],
          `openSync ${code} must return [] without throwing`,
        );
      }
      nodeFs.openSync = origOpenSync;

      // Transient readSync failure must catch, still close fd, keep prior offset, and return []
      let closeCalls = 0;
      nodeFs.readSync = (() => {
        const err = new Error('EBUSY during readSync') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }) as unknown as typeof fs.readSync;
      nodeFs.closeSync = ((fd: number) => {
        closeCalls += 1;
        return origCloseSync(fd);
      }) as typeof fs.closeSync;

      assert.deepEqual(tailer.readNewRecords(tmpDir, true), []);
      assert.equal(closeCalls, 1, 'fd opened before readSync failure must be closed');

      // Once I/O recovers, prior offset is preserved and seq=2 is delivered cleanly
      nodeFs.readSync = origReadSync;
      nodeFs.closeSync = origCloseSync;
      const recovered = tailer.readNewRecords(tmpDir, true);
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].seq, 2);
    } finally {
      nodeFs.openSync = origOpenSync;
      nodeFs.readSync = origReadSync;
      nodeFs.closeSync = origCloseSync;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
