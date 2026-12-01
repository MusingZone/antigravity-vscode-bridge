import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { revertRunInProcess } from '../../core/builtInRevert';
import { buildLiveProgressViewModel } from '../../core/liveProgressModel';
import {
  findAgyCliExecutable,
  findRunnerScript,
  getAgyStateDir,
  getDefaultRunsDir,
  resolveBundledRunnerPath,
  resolveBundledSkillPath,
} from '../../core/paths';
import { parseProgressText, parseRunDirectory } from '../../core/runParser';
import { buildSetupCheckReport } from '../../core/setupCheck';
import {
  exportStandaloneGeminiSkill,
  parseSkillFrontmatter,
  rewriteSkillForStandaloneExport,
} from '../../core/skillExport';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BUNDLED_RUNNER = resolveBundledRunnerPath(REPO_ROOT);
const BUNDLED_SKILL = resolveBundledSkillPath(REPO_ROOT);

describe('contributed /gemini Agent Skill, paths, setup check, and skill export', () => {
  it('contributes /gemini via stable chatSkills (not deprecated chatParticipants or chatPromptFiles)', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      enabledApiProposals?: unknown;
      contributes?: {
        chatSkills?: Array<{ path: string }>;
        chatParticipants?: unknown;
        chatPromptFiles?: unknown;
      };
    };

    assert.equal(pkg.enabledApiProposals, undefined, 'extension must remain 100% Stable API');
    assert.equal(pkg.contributes?.chatParticipants, undefined, 'deprecated @participant must not be contributed');
    assert.equal(pkg.contributes?.chatPromptFiles, undefined, 'unsupported Agent Host prompt files must not be contributed');

    const skills = pkg.contributes?.chatSkills ?? [];
    assert.equal(skills.length, 1);
    assert.equal(skills[0].path, './skills/gemini/SKILL.md');

    const skillPath = path.resolve(REPO_ROOT, skills[0].path);
    assert.equal(fs.existsSync(skillPath), true);
    const md = fs.readFileSync(skillPath, 'utf8');
    const fm = parseSkillFrontmatter(md);

    assert.equal(fm.name, 'gemini');
    assert.equal(path.basename(path.dirname(skillPath)), fm.name, 'skill folder name must match frontmatter name');
    assert.equal(fm.userInvocable, true);
    assert.equal(fm.disableModelInvocation, true);
    assert.ok(fm.description && fm.description.length > 20);
    assert.ok(fm.argumentHint && fm.argumentHint.length > 5);
    assert.match(md, /Never silently fall back/i);
    assert.match(md, /\.\/scripts\/agy-bridge-runner\.mjs/);

    const resolvedRunner = path.resolve(path.dirname(skillPath), './scripts/agy-bridge-runner.mjs');
    assert.equal(fs.existsSync(resolvedRunner), true, 'runner script must live inside skills/gemini/ so VS Code Agent Host bundles it');
    assert.equal(resolvedRunner, BUNDLED_RUNNER);
  });

  it('exports standalone /gemini skill with rewritten runner path and refuses silent overwrite', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-skillexport-'));
    const targetDir = path.join(tmpRoot, '.github', 'skills', 'gemini');
    try {
      const first = exportStandaloneGeminiSkill({
        bundledSkillPath: BUNDLED_SKILL,
        bundledRunnerPath: BUNDLED_RUNNER,
        targetSkillDir: targetDir,
        overwrite: false,
      });
      assert.equal(first.status, 'exported');
      assert.equal(fs.existsSync(first.skillFile), true);
      assert.equal(fs.existsSync(first.runnerFile), true);

      const exportedMd = fs.readFileSync(first.skillFile, 'utf8');
      assert.equal(exportedMd.includes('../../resources/runner/agy-bridge-runner.mjs'), false);
      assert.ok(exportedMd.includes('./scripts/agy-bridge-runner.mjs'));
      assert.equal(rewriteSkillForStandaloneExport('run ../../resources/runner/agy-bridge-runner.mjs'), 'run ./scripts/agy-bridge-runner.mjs');

      // Second call without overwrite must return 'exists' without clobbering user edits
      fs.writeFileSync(first.skillFile, '# user custom edit\n', 'utf8');
      const blocked = exportStandaloneGeminiSkill({
        bundledSkillPath: BUNDLED_SKILL,
        bundledRunnerPath: BUNDLED_RUNNER,
        targetSkillDir: targetDir,
        overwrite: false,
      });
      assert.equal(blocked.status, 'exists');
      assert.equal(fs.readFileSync(first.skillFile, 'utf8'), '# user custom edit\n');

      // Explicit overwrite succeeds
      const forced = exportStandaloneGeminiSkill({
        bundledSkillPath: BUNDLED_SKILL,
        bundledRunnerPath: BUNDLED_RUNNER,
        targetSkillDir: targetDir,
        overwrite: true,
      });
      assert.equal(forced.status, 'exported');
      assert.ok(fs.readFileSync(first.skillFile, 'utf8').includes('./scripts/agy-bridge-runner.mjs'));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('resolves cross-platform runsDir, CLI lookup precedence, and keeps paths free of private locations', () => {
    assert.equal(
      getAgyStateDir({ platform: 'win32', homeDir: 'C:\\Users\\alice', env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' } }),
      'C:\\Users\\alice\\AppData\\Local\\agy-run',
    );
    assert.equal(
      getDefaultRunsDir('', { platform: 'darwin', homeDir: '/Users/alice', env: {} }),
      '/Users/alice/Library/Application Support/agy-run/runs',
    );
    assert.equal(
      getDefaultRunsDir('', { platform: 'linux', homeDir: '/home/alice', env: {} }),
      '/home/alice/.local/state/agy-run/runs',
    );
    assert.equal(
      getDefaultRunsDir('', { platform: 'linux', homeDir: '/home/alice', env: { XDG_STATE_HOME: '/var/state/alice' } }),
      '/var/state/alice/agy-run/runs',
    );
    assert.equal(
      getDefaultRunsDir('', { platform: 'linux', homeDir: '/home/alice', env: { AGY_RUN_RUNS_DIR: '~/custom-runs' } }),
      '/home/alice/custom-runs',
    );

    // Quoted Windows PATH entries are parsed cleanly
    const quotedWinPath = findAgyCliExecutable('', {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { PATH: '"C:\\Program Files\\Agy";C:\\Windows\\System32' },
      fileExistsFn: p => p === 'C:\\Program Files\\Agy\\agy.exe',
    });
    assert.equal(quotedWinPath.found, true);
    assert.equal(quotedWinPath.executablePath, 'C:\\Program Files\\Agy\\agy.exe');

    // Doctor marks Windows .cmd shims as unsupported for execution across all host OSes
    const foundShimReport = buildSetupCheckReport({
      extensionPath: REPO_ROOT,
      workspaceFolders: [],
      configuredCliPath: 'C:\\tools\\agy.cmd',
      pathOptions: {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: {},
        fileExistsFn: p => p === 'C:\\tools\\agy.cmd',
      },
    });
    assert.equal(foundShimReport.cli.found, true);
    assert.equal(foundShimReport.cli.unsupportedShim, true);
    assert.equal(foundShimReport.okForExecution, false);

    const missingShimReport = buildSetupCheckReport({
      extensionPath: REPO_ROOT,
      workspaceFolders: [],
      configuredCliPath: 'C:\\tools\\missing.cmd',
      pathOptions: {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: {},
        fileExistsFn: () => false,
      },
    });
    assert.equal(missingShimReport.cli.found, false);
    assert.equal(missingShimReport.cli.unsupportedShim, false);
    assert.equal(missingShimReport.okForExecution, false);

    // Explicit missing setting fails strictly instead of falling back
    const strictMiss = findAgyCliExecutable('/nonexistent/agy', {
      platform: 'linux',
      homeDir: '/home/alice',
      env: { PATH: '/usr/bin' },
      fileExistsFn: p => p === '/usr/bin/agy',
    });
    assert.equal(strictMiss.found, false);
    assert.equal(strictMiss.source, 'setting');

    // PATH hit works
    const pathHit = findAgyCliExecutable('', {
      platform: 'linux',
      homeDir: '/home/alice',
      env: { PATH: '/usr/local/bin:/usr/bin' },
      fileExistsFn: p => p === '/usr/local/bin/agy',
    });
    assert.equal(pathHit.found, true);
    assert.equal(pathHit.source, 'path');
    assert.equal(pathHit.executablePath, '/usr/local/bin/agy');

    // findRunnerScript throws cleanly when unset (no hidden cloud-sync or local-skill fallback)
    assert.throws(() => findRunnerScript(''), /No external runner script configured/);

    // Setup check report accurately reflects missing CLI + built-in Undo
    const report = buildSetupCheckReport({
      extensionPath: REPO_ROOT,
      workspaceFolders: [],
      configuredCliPath: '/does/not/exist/agy',
      pathOptions: { platform: 'linux', homeDir: '/home/alice', env: {} },
    });
    assert.equal(report.okForMonitoring, true);
    assert.equal(report.okForExecution, false);
    assert.equal(report.undo.mode, 'built-in');
    assert.equal(report.bundledRunner.exists, true);
    assert.equal(report.bundledSkill.exists, true);
    const reportText = report.summaryLines.join('\n');
    assert.match(reportText, /Agents Window.*works out of the box/i);
    assert.equal(/needed for VS Code Agents window/i.test(reportText), false);
  });
});

describe('bundled portable runner (agy-bridge-runner.mjs) end-to-end', () => {
  it('fails explicitly with AGY_CLI_NOT_FOUND when agy is missing (never silently falls back)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-nocli-'));
    try {
      const docRes = spawnSync(
        process.execPath,
        [BUNDLED_RUNNER, 'doctor', '--cli-path', path.join(tmpRoot, 'missing-agy.exe'), '--json'],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(docRes.status, 127);
      const docJson = JSON.parse(docRes.stdout);
      assert.equal(docJson.cli_found, false);

      const runRes = spawnSync(
        process.execPath,
        [
          BUNDLED_RUNNER,
          'run',
          '--cwd',
          tmpRoot,
          '--runs-dir',
          path.join(tmpRoot, 'runs'),
          '--cli-path',
          path.join(tmpRoot, 'missing-agy.exe'),
          '--brief',
          'Say hello',
          '--json',
        ],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(runRes.status, 127);
      const runJson = JSON.parse(runRes.stdout);
      assert.equal(runJson.status, 'error');
      assert.equal(runJson.code, 'AGY_CLI_NOT_FOUND');
      assert.equal(fs.existsSync(path.join(tmpRoot, 'runs')), false, 'must not create fake run dir when CLI missing');

      // Missing --brief-file returns structured JSON INVALID_BRIEF (exit 2) instead of crashing
      const dummyCli = path.join(tmpRoot, 'dummy-agy.mjs');
      fs.writeFileSync(dummyCli, 'process.exit(0);\n', 'utf8');
      const badBrief = spawnSync(
        process.execPath,
        [
          BUNDLED_RUNNER,
          'run',
          '--cwd',
          tmpRoot,
          '--cli-path',
          dummyCli,
          '--brief-file',
          path.join(tmpRoot, 'does-not-exist.md'),
          '--json',
        ],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(badBrief.status, 2);
      const badBriefJson = JSON.parse(badBrief.stdout);
      assert.equal(badBriefJson.status, 'error');
      assert.equal(badBriefJson.code, 'INVALID_BRIEF');

      // Path traversal --run-id (".." / ".") must be rejected before creating run files
      for (const badId of ['..', '.', '../escape', '.hidden']) {
        const badRun = spawnSync(
          process.execPath,
          [
            BUNDLED_RUNNER,
            'run',
            '--cwd',
            tmpRoot,
            '--runs-dir',
            path.join(tmpRoot, 'safe-runs'),
            '--run-id',
            badId,
            '--cli-path',
            dummyCli,
            '--brief',
            'Test invalid run id',
            '--json',
          ],
          { encoding: 'utf8', windowsHide: true },
        );
        assert.equal(badRun.status, 2, `expected exit 2 for --run-id ${badId}`);
        const badRunJson = JSON.parse(badRun.stdout);
        assert.equal(badRunJson.status, 'error');
        assert.equal(badRunJson.code, 'INVALID_RUN_ID');
      }
      assert.equal(fs.existsSync(path.join(tmpRoot, 'brief.md')), false, 'parent dir must not be written by --run-id ..');
      assert.equal(fs.existsSync(path.join(tmpRoot, 'safe-runs')), false, 'runs dir must not be created for invalid --run-id');

      // On Windows, .cmd/.bat shims must fail both doctor and run without creating run directories
      if (process.platform === 'win32') {
        const fakeShim = path.join(tmpRoot, 'agy.cmd');
        fs.writeFileSync(fakeShim, '@echo off\r\n', 'utf8');
        const shimDoc = spawnSync(
          process.execPath,
          [BUNDLED_RUNNER, 'doctor', '--cli-path', fakeShim, '--json'],
          { encoding: 'utf8', windowsHide: true },
        );
        assert.equal(shimDoc.status, 2);
        const shimDocJson = JSON.parse(shimDoc.stdout);
        assert.equal(shimDocJson.status, 'unsupported_cli_shim');
        assert.equal(shimDocJson.cli_supported, false);

        const shimRun = spawnSync(
          process.execPath,
          [
            BUNDLED_RUNNER,
            'run',
            '--cwd',
            tmpRoot,
            '--runs-dir',
            path.join(tmpRoot, 'shim-runs'),
            '--cli-path',
            fakeShim,
            '--brief',
            'Should reject shim',
            '--json',
          ],
          { encoding: 'utf8', windowsHide: true },
        );
        assert.equal(shimRun.status, 2);
        const shimRunJson = JSON.parse(shimRun.stdout);
        assert.equal(shimRunJson.code, 'UNSUPPORTED_CLI_SHIM');
        assert.equal(fs.existsSync(path.join(tmpRoot, 'shim-runs')), false, 'must not create run dir for unsupported shim');
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('runs a fake agy stream-json CLI end-to-end, feeds runParser/liveProgressModel, and reverts via built-in & CLI Undo', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-e2e-'));
    const wsDir = path.join(tmpRoot, 'workspace');
    const runsDir = path.join(tmpRoot, 'runs');
    const fakeCli = path.join(tmpRoot, 'fake-agy.mjs');
    const argsLog = path.join(tmpRoot, 'captured-argv.json');

    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'legacy.ts'), 'export const old = true;\n', 'utf8');

      // Fake agy CLI script that logs argv, emits real stream-json events, and modifies workspace files
      fs.writeFileSync(
        fakeCli,
        [
          'import * as fs from "node:fs";',
          'import * as path from "node:path";',
          'const argv = process.argv.slice(2);',
          'if (argv.includes("--version")) { console.log("agy-fake 1.0.0"); process.exit(0); }',
          `fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(argv), "utf8");`,
          'const emit = o => process.stdout.write(JSON.stringify(o) + "\\n");',
          'emit({ event: "init", conversation_id: "conv-e2e-1", init: { model: "gemini-demo-high", permission_mode: "accept-edits" } });',
          'emit({ event: "step_update", step_update: { step_type: "tool", step_index: 1, state: "DONE", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "app.ts" } } } });',
          'fs.writeFileSync(path.join(process.cwd(), "app.ts"), "export const v = 2;\\n", "utf8");',
          'fs.unlinkSync(path.join(process.cwd(), "legacy.ts"));',
          'fs.writeFileSync(path.join(process.cwd(), "added.ts"), "export const added = 1;\\n", "utf8");',
          'emit({ event: "step_update", step_update: { step_type: "tool", step_index: 2, state: "DONE", tool_name: "edit_file", tool_info: { name: "edit_file", parameters: { Path: "app.ts" } } } });',
          'emit({ event: "step_update", step_update: { step_type: "tool", step_index: 3, state: "ACTIVE", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "npm test" } } } });',
          'emit({ event: "step_update", step_update: { step_type: "tool", step_index: 3, state: "DONE", tool_name: "run_command", duration_seconds: 1.2, tool_info: { name: "run_command", parameters: { CommandLine: "npm test" }, output: "Command exited with code 0\\nAll tests passed" } } });',
          'emit({ event: "step_update", step_update: { step_type: "agent_response", step_index: 4, state: "DONE", text: "Updated app.ts, added added.ts, removed legacy.ts.", usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 } } });',
          'emit({ event: "result", result: { status: "SUCCESS", conversation_id: "conv-e2e-1", response: "Done updating workspace.", usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 } } });',
        ].join('\n'),
        'utf8',
      );

      // 1. Doctor succeeds against fake CLI
      const docRes = spawnSync(
        process.execPath,
        [BUNDLED_RUNNER, 'doctor', '--cli-path', fakeCli, '--runs-dir', runsDir, '--json'],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(docRes.status, 0);
      const docJson = JSON.parse(docRes.stdout);
      assert.equal(docJson.cli_found, true);
      assert.equal(docJson.cli_version, 'agy-fake 1.0.0');

      // 2. Run executes end-to-end
      const runRes = spawnSync(
        process.execPath,
        [
          BUNDLED_RUNNER,
          'run',
          '--cwd',
          wsDir,
          '--origin-workspace',
          wsDir,
          '--runs-dir',
          runsDir,
          '--run-id',
          '20261129-170000-e2e001',
          '--cli-path',
          fakeCli,
          '--model',
          'gemini-demo-high',
          '--mode',
          'accept-edits',
          '--brief',
          'Update app.ts and remove legacy.ts',
          '--heartbeat-interval',
          '0',
          '--json',
        ],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(runRes.status, 0, `runner stderr: ${runRes.stderr}`);
      const summary = JSON.parse(runRes.stdout);
      assert.equal(summary.status, 'ok');
      assert.equal(summary.run_id, '20261129-170000-e2e001');
      assert.deepEqual(summary.changes.counts, { added: 1, modified: 1, deleted: 1, total: 3 });

      // Verify safe CLI arguments (never passes --dangerously-skip-permissions!)
      const capturedArgv = JSON.parse(fs.readFileSync(argsLog, 'utf8')) as string[];
      assert.equal(capturedArgv.includes('--dangerously-skip-permissions'), false);
      assert.ok(capturedArgv.includes('--output-format'));
      assert.ok(capturedArgv.includes('stream-json'));
      assert.ok(capturedArgv.includes('--mode'));
      assert.ok(capturedArgv.includes('accept-edits'));
      assert.ok(capturedArgv.includes('-p'));

      // 3. Extension parser & Live Progress view-model consume the run directory cleanly
      const runDir = path.join(runsDir, '20261129-170000-e2e001');
      const parsed = parseRunDirectory(runDir);
      assert.ok(parsed);
      assert.equal(parsed.status, 'ok');
      assert.equal(parsed.alive, false);
      assert.equal(parsed.model, 'gemini-demo-high');
      assert.equal(parsed.originCwd, path.resolve(wsDir));
      assert.equal(parsed.briefTitle, 'Update app.ts and remove legacy.ts');
      assert.equal(parsed.hasBrief, true);
      assert.equal(parsed.hasResponse, true);
      assert.equal(parsed.hasChangesJson, true);
      assert.deepEqual(parsed.changeCounts, { added: 1, modified: 1, deleted: 1, total: 3 });

      const progRecords = parseProgressText(fs.readFileSync(path.join(runDir, 'progress.jsonl'), 'utf8'), false);
      const vm = buildLiveProgressViewModel(parsed, progRecords);
      assert.ok(vm.items.some(i => i.rawKind === 'start'));
      assert.ok(vm.items.some(i => i.rawKind === 'init'));
      assert.ok(vm.items.some(i => i.displayKind === 'read_file'));
      assert.ok(vm.items.some(i => i.displayKind === 'file_write'));
      assert.ok(vm.items.some(i => i.rawKind === 'cmd_done'));
      assert.ok(vm.items.some(i => i.rawKind === 'says'));
      assert.ok(vm.items.some(i => i.rawKind === 'done'));

      // 4. Runner CLI revert refuses without --yes
      const noYes = spawnSync(process.execPath, [BUNDLED_RUNNER, 'revert', runDir, '--json'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(noYes.status, 2);

      // 5. Built-in pure-Node Undo reverts all 3 files cleanly back to baseline
      const rev = revertRunInProcess({ runDir });
      assert.equal(rev.status, 'ok');
      assert.equal(rev.reverted.length, 3);
      assert.equal(fs.readFileSync(path.join(wsDir, 'app.ts'), 'utf8'), 'export const v = 1;\n');
      assert.equal(fs.readFileSync(path.join(wsDir, 'legacy.ts'), 'utf8'), 'export const old = true;\n');
      assert.equal(fs.existsSync(path.join(wsDir, 'added.ts')), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('cooperatively cancels an active run when cancel.json appears', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-cancel-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const runsDir = path.join(tmpRoot, 'runs');
    const fakeSlowCli = path.join(tmpRoot, 'slow-agy.mjs');
    const runId = '20261129-170500-can001';
    const runDir = path.join(runsDir, runId);

    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(
        fakeSlowCli,
        [
          'process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-slow", init: { model: "gemini-demo" } }) + "\\n");',
          'setTimeout(() => {}, 30000);',
        ].join('\n'),
        'utf8',
      );

      const child = spawn(
        process.execPath,
        [
          BUNDLED_RUNNER,
          'run',
          '--cwd',
          wsDir,
          '--runs-dir',
          runsDir,
          '--run-id',
          runId,
          '--cli-path',
          fakeSlowCli,
          '--brief',
          'Long running task',
          '--heartbeat-interval',
          '0',
          '--json',
        ],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );

      let stdout = '';
      child.stdout.on('data', d => {
        stdout += d.toString('utf8');
      });

      // Wait until run_meta.json appears with child_pid
      const metaPath = path.join(runDir, 'run_meta.json');
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (fs.existsSync(metaPath)) {
          try {
            const m = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            if (typeof m.child_pid === 'number' && m.child_pid > 0) {
              break;
            }
          } catch {
            // Keep waiting
          }
        }
        await new Promise(r => setTimeout(r, 50));
      }
      assert.equal(fs.existsSync(metaPath), true, 'run_meta.json should be written promptly');

      // Write cancel.json to trigger cooperative cancellation
      const cancelWrittenAt = Date.now();
      fs.writeFileSync(
        path.join(runDir, 'cancel.json'),
        JSON.stringify({ cancelled: true, reason: 'unit test cancel' }),
        'utf8',
      );

      const exitCode = await new Promise<number>(resolve => {
        child.on('close', code => resolve(typeof code === 'number' ? code : 1));
      });
      const cancelElapsedMs = Date.now() - cancelWrittenAt;
      assert.equal(exitCode, 0);
      assert.ok(cancelElapsedMs < 8000, `expected cooperative cancel well before 30s timer, took ${cancelElapsedMs}ms`);

      const summary = JSON.parse(stdout);
      assert.equal(summary.status, 'cancelled');
      const parsed = parseRunDirectory(runDir);
      assert.ok(parsed);
      assert.equal(parsed.status, 'cancelled');
      assert.equal(parsed.alive, false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
