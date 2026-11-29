import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { revertRunInProcess } from '../../core/builtInRevert';
import { createWorkspaceSnapshot, finalizeWorkspaceChanges } from '../../core/snapshot';

describe('builtInRevert (all-or-nothing SHA-256 verification and path safety)', () => {
  it('enforces all-or-nothing refusal when one of multiple files was modified after the run', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-atomicrev-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const runDir = path.join(tmpRoot, 'run-atomic');
    try {
      fs.mkdirSync(path.join(wsDir, 'sub'), { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });

      const f1 = path.join(wsDir, 'sub', 'one.txt');
      const f2 = path.join(wsDir, 'two.txt');
      const f3 = path.join(wsDir, 'added.txt');
      fs.writeFileSync(f1, 'one-v1\n', 'utf8');
      fs.writeFileSync(f2, 'two-v1\n', 'utf8');

      const snap = createWorkspaceSnapshot(wsDir, runDir);
      fs.writeFileSync(f1, 'one-v2\n', 'utf8');
      fs.unlinkSync(f2);
      fs.writeFileSync(f3, 'added-v1\n', 'utf8');
      finalizeWorkspaceChanges(wsDir, runDir, snap);

      // User edits f1 after run; f2 and f3 remain untouched
      fs.writeFileSync(f1, 'one-user-edit\n', 'utf8');

      const res = revertRunInProcess({ runDir });
      assert.equal(res.status, 'refused');
      assert.equal(res.reverted.length, 0);
      assert.equal(res.refused.length, 1);
      assert.equal(res.refused[0].path, 'sub/one.txt');

      // Crucial atomicity check: f2 must STILL be deleted and f3 must STILL exist
      assert.equal(fs.readFileSync(f1, 'utf8'), 'one-user-edit\n');
      assert.equal(fs.existsSync(f2), false);
      assert.equal(fs.readFileSync(f3, 'utf8'), 'added-v1\n');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('refuses when a deleted file was recreated after the run', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-delrecreate-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const runDir = path.join(tmpRoot, 'run-del');
    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });
      const doomed = path.join(wsDir, 'old.txt');
      fs.writeFileSync(doomed, 'before-delete\n', 'utf8');

      const snap = createWorkspaceSnapshot(wsDir, runDir);
      fs.unlinkSync(doomed);
      finalizeWorkspaceChanges(wsDir, runDir, snap);

      // User recreates deleted file after run
      fs.writeFileSync(doomed, 'recreated-by-user\n', 'utf8');

      const res = revertRunInProcess({ runDir });
      assert.equal(res.status, 'refused');
      assert.match(res.refused[0].reason, /recreated/);
      assert.equal(fs.readFileSync(doomed, 'utf8'), 'recreated-by-user\n');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects path traversal entries in changes.json and missing after_sha256 hashes', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-traversal-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const runDir = path.join(tmpRoot, 'run-bad');
    const outsideFile = path.join(tmpRoot, 'outside.txt');
    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(outsideFile, 'must-not-be-touched\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'oversized.bin'), 'bytes', 'utf8');

      fs.writeFileSync(
        path.join(runDir, 'changes.json'),
        JSON.stringify({
          run_id: 'run-bad',
          run_dir: runDir,
          cwd: wsDir,
          counts: { added: 2, modified: 0, deleted: 0, total: 2 },
          added: [
            { path: '../outside.txt', after_sha256: 'deadbeef' },
            { path: 'oversized.bin', after_sha256: null },
          ],
          modified: [],
          deleted: [],
        }),
        'utf8',
      );

      const res = revertRunInProcess({ runDir });
      assert.equal(res.status, 'refused');
      assert.equal(res.refused.length, 2);
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'must-not-be-touched\n');
      assert.equal(fs.existsSync(path.join(wsDir, 'oversized.bin')), true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reverts legitimate filenames containing ".." (such as foo..bar.txt) cleanly', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-double-dot-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const runDir = path.join(tmpRoot, 'run-dots');
    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });
      const target = path.join(wsDir, 'foo..bar.txt');
      fs.writeFileSync(target, 'original-dots\n', 'utf8');

      const snap = createWorkspaceSnapshot(wsDir, runDir);
      fs.writeFileSync(target, 'edited-dots\n', 'utf8');
      finalizeWorkspaceChanges(wsDir, runDir, snap);

      const res = revertRunInProcess({ runDir });
      assert.equal(res.status, 'ok');
      assert.equal(res.reverted.length, 1);
      assert.equal(fs.readFileSync(target, 'utf8'), 'original-dots\n');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
