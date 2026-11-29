import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
  formatRevertRefusalMessage,
  invokeAgyRevert,
  verifyRunProcessIdentity,
} from '../../core/revertRunner';
import { createWorkspaceSnapshot, finalizeWorkspaceChanges } from '../../core/snapshot';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BUNDLED_RUNNER_PATH = path.join(REPO_ROOT, 'skills', 'gemini', 'scripts', 'agy-bridge-runner.mjs');

describe('revert invocation and process verification', () => {
  it('constructs CLI args for explicit external script override and formats post-run refusal clearly', async () => {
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

  it('uses built-in pure-Node SHA-256 revert by default (no Python or runnerScriptPath required)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-builtinrevert-'));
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

      // Simulate user editing modFile AFTER the run -> built-in revert must refuse
      fs.writeFileSync(modFile, 'v3-edited-by-user\n', 'utf8');
      const refusedRes = await invokeAgyRevert({ runDir, files: ['a.txt'] });
      assert.equal(refusedRes.status, 'refused');
      assert.equal(fs.readFileSync(modFile, 'utf8'), 'v3-edited-by-user\n');

      // Restore modFile to exact post-run state -> full built-in revert succeeds with zero external deps
      fs.writeFileSync(modFile, 'v2-by-agent\n', 'utf8');
      const okRes = await invokeAgyRevert({ runDir });
      assert.equal(okRes.status, 'ok');
      assert.equal(okRes.reverted.length, 3);
      assert.equal(fs.readFileSync(modFile, 'utf8'), 'v1\n');
      assert.equal(fs.readFileSync(delFile, 'utf8'), 'keep-me\n');
      assert.equal(fs.existsSync(addFile), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports explicit Node runner script override via runnerScriptPath', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-noderevert-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const runDir = path.join(tmpRoot, 'run-02');
    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });
      const target = path.join(wsDir, 'note.txt');
      fs.writeFileSync(target, 'original\n', 'utf8');
      const snap = createWorkspaceSnapshot(wsDir, runDir);
      fs.writeFileSync(target, 'edited\n', 'utf8');
      finalizeWorkspaceChanges(wsDir, runDir, snap);

      const okRes = await invokeAgyRevert({ runDir, runnerScriptPath: BUNDLED_RUNNER_PATH });
      assert.equal(okRes.status, 'ok');
      assert.equal(okRes.reverted.length, 1);
      assert.equal(fs.readFileSync(target, 'utf8'), 'original\n');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('verifies agy_run.py, bundled agy-bridge-runner.mjs, configured custom runners, and rejects recycled PIDs', () => {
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
      const goodPy = verifyRunProcessIdentity(tmpDir, [
        {
          ProcessId: 5000,
          ParentProcessId: 100,
          Name: 'python.exe',
          CommandLine: 'python.exe C:\\tools\\agy_run.py run --cwd C:\\repo',
          CreationEpochSec: 1700000002,
        },
      ]);
      assert.equal(goodPy.verifiable, true);
      assert.equal(goodPy.targetPid, 5000);

      // Matching bundled Node.js runner PID within start window -> verifiable
      const goodNode = verifyRunProcessIdentity(tmpDir, [
        {
          ProcessId: 5000,
          ParentProcessId: 100,
          Name: 'node.exe',
          CommandLine: 'node.exe C:\\ext\\skills\\gemini\\scripts\\agy-bridge-runner.mjs run --cwd C:\\repo',
          CreationEpochSec: 1700000001,
        },
      ]);
      assert.equal(goodNode.verifiable, true);
      assert.equal(goodNode.targetPid, 5000);

      // Out-of-window Node runner PID -> must reject
      const staleNode = verifyRunProcessIdentity(tmpDir, [
        {
          ProcessId: 5000,
          ParentProcessId: 100,
          Name: 'node.exe',
          CommandLine: 'node.exe C:\\ext\\skills\\gemini\\scripts\\agy-bridge-runner.mjs run --cwd C:\\repo',
          CreationEpochSec: 1700005000,
        },
      ]);
      assert.equal(staleNode.verifiable, false);

      // Configured custom runner script -> verifiable when explicitly passed
      const customRunner = verifyRunProcessIdentity(
        tmpDir,
        [
          {
            ProcessId: 5000,
            ParentProcessId: 100,
            Name: 'node.exe',
            CommandLine: 'node.exe C:\\custom\\my-wrapper.mjs run --cwd C:\\repo',
            CreationEpochSec: 1700000001,
          },
        ],
        { configuredRunnerScriptPath: 'C:\\custom\\my-wrapper.mjs' },
      );
      assert.equal(customRunner.verifiable, true);
      assert.equal(customRunner.targetPid, 5000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
