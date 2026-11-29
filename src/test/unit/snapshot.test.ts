import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
  capturePreWriteBaseline,
  createWorkspaceSnapshot,
  detectLiveChanges,
  finalizeWorkspaceChanges,
  loadOrBuildBaselineManifest,
  resolveBaselineFileOnDisk,
} from '../../core/snapshot';

describe('workspace baseline snapshot and live change detection', () => {
  it('detects live added, modified, and deleted files from both _baseline_manifest.json and agy_run _baseline_stage', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-snap-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const runDir = path.join(tmpRoot, 'run-acp');
    const wrapperRunDir = path.join(tmpRoot, 'run-wrapper');

    try {
      fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
      fs.mkdirSync(path.join(wsDir, 'node_modules', 'pkg'), { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });

      fs.writeFileSync(path.join(wsDir, 'src', 'keep.ts'), 'export const keep = 1;\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'src', 'mod.ts'), 'export const v = "before";\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'src', 'del.ts'), 'export const gone = true;\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n', 'utf8');

      // 1. Snapshot via createWorkspaceSnapshot (creates _baseline_stage + _baseline_manifest.json)
      const snap = createWorkspaceSnapshot(wsDir, runDir);
      assert.ok(snap.files['src/keep.ts']);
      assert.equal(snap.files['.git/HEAD'], undefined);
      assert.equal(snap.files['node_modules/pkg/index.js'], undefined);

      // Simulate agy_run.py wrapper run directory (has _baseline_stage ONLY, no _baseline_manifest.json)
      fs.mkdirSync(path.join(wrapperRunDir, '_baseline_stage', 'src'), { recursive: true });
      fs.copyFileSync(path.join(wsDir, 'src', 'keep.ts'), path.join(wrapperRunDir, '_baseline_stage', 'src', 'keep.ts'));
      fs.copyFileSync(path.join(wsDir, 'src', 'mod.ts'), path.join(wrapperRunDir, '_baseline_stage', 'src', 'mod.ts'));
      fs.copyFileSync(path.join(wsDir, 'src', 'del.ts'), path.join(wrapperRunDir, '_baseline_stage', 'src', 'del.ts'));

      // Mutate workspace while run is "live"
      fs.writeFileSync(path.join(wsDir, 'src', 'mod.ts'), 'export const v = "after";\n', 'utf8');
      fs.unlinkSync(path.join(wsDir, 'src', 'del.ts'));
      fs.writeFileSync(path.join(wsDir, 'src', 'added.ts'), 'export const added = 42;\n', 'utf8');

      // Verify manifest-based live detection
      const manifestAcp = loadOrBuildBaselineManifest(runDir, wsDir);
      assert.ok(manifestAcp);
      assert.equal(manifestAcp.source, 'manifest');
      const liveAcp = detectLiveChanges(manifestAcp);
      assert.deepEqual(liveAcp.added.map(x => x.path), ['src/added.ts']);
      assert.deepEqual(liveAcp.modified.map(x => x.path), ['src/mod.ts']);
      assert.deepEqual(liveAcp.deleted.map(x => x.path), ['src/del.ts']);

      // Verify _baseline_stage-based live detection (for agy_run.py runs!)
      const manifestWrapper = loadOrBuildBaselineManifest(wrapperRunDir, wsDir);
      assert.ok(manifestWrapper);
      assert.equal(manifestWrapper.source, 'stage');
      const liveWrapper = detectLiveChanges(manifestWrapper);
      assert.deepEqual(liveWrapper.added.map(x => x.path), ['src/added.ts']);
      assert.deepEqual(liveWrapper.modified.map(x => x.path), ['src/mod.ts']);
      assert.deepEqual(liveWrapper.deleted.map(x => x.path), ['src/del.ts']);

      // Baseline file resolver works during live stage
      const liveModBaseline = resolveBaselineFileOnDisk(wrapperRunDir, 'src/mod.ts');
      assert.ok(liveModBaseline);
      assert.equal(fs.readFileSync(liveModBaseline, 'utf8'), 'export const v = "before";\n');

      // Finalize changes and verify baseline/ + changes.json + changes.diff
      const finalized = finalizeWorkspaceChanges(wsDir, runDir, snap);
      assert.equal(finalized.counts.total, 3);
      assert.equal(finalized.modified[0].baseline_path, 'baseline/src/mod.ts');
      assert.equal(finalized.deleted[0].baseline_path, 'baseline/src/del.ts');
      assert.equal(fs.existsSync(path.join(runDir, '_baseline_stage')), false);

      const postModBaseline = resolveBaselineFileOnDisk(runDir, 'src/mod.ts', 'baseline/src/mod.ts');
      assert.ok(postModBaseline);
      assert.equal(fs.readFileSync(postModBaseline, 'utf8'), 'export const v = "before";\n');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('records pre-write baseline for client fs/write_text_file when file was created/uncaptured earlier', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-prewrite-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const runDir = path.join(tmpRoot, 'run');
    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });

      const snap = createWorkspaceSnapshot(wsDir, runDir);
      const lateFile = path.join(wsDir, 'late.txt');
      fs.writeFileSync(lateFile, 'original-content\n', 'utf8');

      capturePreWriteBaseline(snap, runDir, lateFile);
      fs.writeFileSync(lateFile, 'updated-by-acp\n', 'utf8');

      const doc = finalizeWorkspaceChanges(wsDir, runDir, snap);
      assert.deepEqual(doc.modified.map(m => m.path), ['late.txt']);
      const savedPreImage = fs.readFileSync(path.join(runDir, 'baseline', 'late.txt'), 'utf8');
      assert.equal(savedPreImage, 'original-content\n');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
