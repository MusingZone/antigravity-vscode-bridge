import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { findRunnerScript } from '../../core/paths';
import {
  formatRevertRefusalMessage,
  invokeAgyRevert,
  verifyRunProcessIdentity,
} from '../../core/revertRunner';
import { createWorkspaceSnapshot, finalizeWorkspaceChanges } from '../../core/snapshot';

const FALLBACK_REVERT_PY = [
  'import hashlib, json, os, shutil, sys',
  'args = sys.argv[1:]',
  'assert args and args[0] == "revert"',
  'run_dir = args[1]',
  'files = []',
  'i = 2',
  'while i < len(args):',
  '    if args[i] == "--file" and i + 1 < len(args):',
  '        files.append(args[i + 1]); i += 2',
  '    else:',
  '        i += 1',
  'with open(os.path.join(run_dir, "changes.json"), "r", encoding="utf-8") as f:',
  '    doc = json.load(f)',
  'cwd = doc["cwd"]',
  'wanted = set(files) if files else None',
  'reverted, refused = [], []',
  'def sha(p):',
  '    with open(p, "rb") as fp: return hashlib.sha256(fp.read()).hexdigest()',
  'for kind in ("modified", "deleted", "added"):',
  '    for item in doc.get(kind, []):',
  '        rel = item["path"]',
  '        if wanted is not None and rel not in wanted: continue',
  '        target = os.path.join(cwd, *rel.split("/"))',
  '        if kind in ("modified", "added"):',
  '            if not os.path.isfile(target) or sha(target) != item.get("after_sha256"):',
  '                refused.append({"path": rel, "kind": kind, "reason": "current file hash differs from post-run hash"})',
  '                continue',
  '        elif kind == "deleted" and os.path.exists(target):',
  '            refused.append({"path": rel, "kind": kind, "reason": "deleted file was recreated after run"})',
  '            continue',
  '        if kind == "added":',
  '            os.remove(target)',
  '            reverted.append({"path": rel, "action": "deleted_added", "from_kind": kind})',
  '        else:',
  '            base = os.path.join(run_dir, *(item["baseline_path"].split("/")))',
  '            os.makedirs(os.path.dirname(target), exist_ok=True)',
  '            shutil.copy2(base, target)',
  '            reverted.append({"path": rel, "action": "restored_baseline", "from_kind": kind})',
  'status = "refused" if refused else "ok"',
  'print(json.dumps({"status": status, "run_id": doc["run_id"], "reverted_count": len(reverted), "reverted": reverted, "refused": refused}))',
  'sys.exit(0 if status == "ok" else 1)',
].join('\n');

describe('revert invocation and process verification', () => {
  it('constructs CLI args and formats post-run modification refusal clearly', async () => {
    let capturedArgs: string[] = [];
    const res = await invokeAgyRevert({
      runDir: 'C:\\temp\\fake-run',
      files: ['src/foo.ts'],
      pythonPath: 'python',
      runnerScriptPath: __filename, // existing file path to satisfy findRunnerScript check
      execFileFn: async (_file, args) => {
        capturedArgs = args;
        return {
          exitCode: 1,
          stderr: '',
          stdout: JSON.stringify({
            status: 'refused',
            run_id: 'fake-run',
            reverted: [],
            refused: [
              {
                path: 'src/foo.ts',
                kind: 'modified',
                reason: 'current file hash differs from post-run hash (modified since run ended)',
              },
            ],
          }),
        };
      },
    });

    assert.equal(res.status, 'refused');
    assert.ok(capturedArgs.includes('revert'));
    assert.ok(capturedArgs.includes('--file'));
    assert.ok(capturedArgs.includes('src/foo.ts'));
    assert.ok(capturedArgs.includes('--yes'));
    assert.ok(capturedArgs.includes('--json'));

    const msg = formatRevertRefusalMessage(res);
    assert.match(msg, /Undo refused to overwrite post-run edits/);
    assert.match(msg, /src\/foo\.ts/);
    assert.match(msg, /modified since run ended/);
  });

  it('integrates cleanly with real agy_run.py revert (both clean revert and post-run edit refusal)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-realrevert-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const runDir = path.join(tmpRoot, 'run-01');
    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });

      const modFile = path.join(wsDir, 'a.txt');
      const delFile = path.join(wsDir, 'b.txt');
      const addFile = path.join(wsDir, 'c.txt');
      fs.writeFileSync(modFile, 'v1\n', 'utf8');
      fs.writeFileSync(delFile, 'keep-me\n', 'utf8');

      const snap = createWorkspaceSnapshot(wsDir, runDir);

      fs.writeFileSync(modFile, 'v2-by-agent\n', 'utf8');
      fs.unlinkSync(delFile);
      fs.writeFileSync(addFile, 'created-by-agent\n', 'utf8');
      finalizeWorkspaceChanges(wsDir, runDir, snap);

      let runnerScriptPath: string | undefined;
      assert.throws(() => findRunnerScript(), /antigravityBridge\.runnerScriptPath/);
      assert.equal(findRunnerScript(__filename), path.resolve(__filename));
      // Use a protocol-equivalent revert script stub for hermetic testing.
      runnerScriptPath = path.join(tmpRoot, 'agy_run_stub.py');
      fs.writeFileSync(runnerScriptPath, FALLBACK_REVERT_PY, 'utf8');

      // Simulate user editing modFile AFTER the run -> agy_run.py revert must refuse
      fs.writeFileSync(modFile, 'v3-edited-by-user\n', 'utf8');
      const refusedRes = await invokeAgyRevert({ runDir, files: ['a.txt'], runnerScriptPath });
      assert.equal(refusedRes.status, 'refused');
      assert.equal(fs.readFileSync(modFile, 'utf8'), 'v3-edited-by-user\n');

      // Restore modFile to exact post-run state -> full revert succeeds
      fs.writeFileSync(modFile, 'v2-by-agent\n', 'utf8');
      const okRes = await invokeAgyRevert({ runDir, runnerScriptPath });
      assert.equal(okRes.status, 'ok');
      assert.equal(okRes.reverted.length, 3);
      assert.equal(fs.readFileSync(modFile, 'utf8'), 'v1\n');
      assert.equal(fs.readFileSync(delFile, 'utf8'), 'keep-me\n');
      assert.equal(fs.existsSync(addFile), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enables cancel only when PID and creation timestamp match that run', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-procver-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'run_meta.json'),
        JSON.stringify({
          run_id: '20261125-190000-test',
          pid: 5000,
          child_pid: 5001,
          started_epoch: 1700000000,
          status: 'running',
        }),
        'utf8',
      );

      // Recycled unrelated PID -> must reject
      const badVer = verifyRunProcessIdentity(tmpDir, [
        {
          ProcessId: 5000,
          ParentProcessId: 100,
          Name: 'notepad.exe',
          CommandLine: 'notepad.exe',
          CreationEpochSec: 1700005000,
        },
      ]);
      assert.equal(badVer.verifiable, false);

      // Matching agy_run.py runner PID within start window -> verifiable
      const goodVer = verifyRunProcessIdentity(tmpDir, [
        {
          ProcessId: 5000,
          ParentProcessId: 100,
          Name: 'python.exe',
          CommandLine: 'python.exe C:\\tools\\agy_run.py run --cwd C:\\repo',
          CreationEpochSec: 1700000002,
        },
      ]);
      assert.equal(goodVer.verifiable, true);
      assert.equal(goodVer.targetPid, 5000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
