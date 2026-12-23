import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { revertRunInProcess } from '../../core/builtInRevert';
import { verifyRunProcessIdentity } from '../../core/revertRunner';

const CANDIDATE_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const REPO_ROOT =
  process.env.AGY_BRIDGE_REPO_ROOT ||
  (fs.existsSync(path.join(CANDIDATE_REPO_ROOT, 'src')) ? CANDIDATE_REPO_ROOT : process.cwd());
const WORKFLOW_SCRIPT = path.join(
  REPO_ROOT,
  'skills',
  'gemini',
  'scripts',
  'agy-quota-cycle.mjs',
);
const BRIDGE_RUNNER = path.join(
  REPO_ROOT,
  'skills',
  'gemini',
  'scripts',
  'agy-bridge-runner.mjs',
);
const importModule = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<Record<string, unknown>>;

describe('quota reset workflow policy and evidence', () => {
  it('selects only an available approved low-effort model without implicit fallback', async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      parseModelCatalog: (raw: string) => Array<{ slug: string; label: string }>;
      selectLightweightModel: (
        models: Array<{ slug: string; label: string }>,
        policy: Record<string, unknown>,
        explicit?: string,
      ) => { model: string; effort: string };
      WorkflowError: new (code: string, detail: string) => Error & { code: string };
    };
    const models = module.parseModelCatalog([
      'gemini-4-neon-xhigh\tGemini Neon (Extra High)',
      'gemini-4-hydrogen-low\tGemini Hydrogen (Low)',
      'gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)',
    ].join('\n'));
    const policy = {
      preferred_lightweight_models: ['gemini-4-hydrogen-low'],
      effort: 'low',
    };

    assert.deepEqual(module.selectLightweightModel(models, policy), {
      model: 'gemini-4-hydrogen-low',
      effort: 'low',
      source: 'policy',
    });
    assert.throws(
      () => module.selectLightweightModel(models.slice(0, 1), policy),
      (error: unknown) =>
        Boolean(
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'MODEL_POLICY_EXHAUSTED',
        ),
    );
  });

  it('derives stable official reset fingerprints and an explicit weekly fallback', async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      deriveQuotaFingerprint: (options: Record<string, unknown>) => Record<string, unknown>;
      migrateCompletedFallbackFingerprint: (
        state: Record<string, unknown>,
        quota: Record<string, unknown>,
      ) => Record<string, unknown>;
    };
    const officialA = module.deriveQuotaFingerprint({
      usageJson: {
        used: 12,
        reset_at: '2026-12-31T00:00:00+08:00',
      },
    });
    const officialB = module.deriveQuotaFingerprint({
      usageJson: {
        reset_at: '2026-12-31T00:00:00+08:00',
        used: 99,
      },
    });
    assert.equal(officialA.source, 'agy-usage');
    assert.equal(officialA.fingerprint, officialB.fingerprint);

    const fallbackA = module.deriveQuotaFingerprint({
      now: new Date(2026, 11, 24, 12, 0, 0),
      resetWeekday: 1,
      resetTime: { hour: 0, minute: 15 },
      timeZone: 'Asia/Shanghai',
    });
    const fallbackB = module.deriveQuotaFingerprint({
      now: new Date(2026, 11, 25, 12, 0, 0),
      resetWeekday: 1,
      resetTime: { hour: 0, minute: 15 },
      timeZone: 'Asia/Shanghai',
    });
    assert.equal(fallbackA.source, 'weekly-epoch-fallback');
    assert.equal(fallbackA.fingerprint, fallbackB.fingerprint);
    assert.deepEqual((fallbackA.warnings as Array<{ code: string }>).map(item => item.code), [
      'QUOTA_USAGE_UNAVAILABLE',
    ]);
    const fridayDefault = module.deriveQuotaFingerprint({
      now: new Date(2026, 11, 24, 12, 0, 0),
      resetTime: { hour: 0, minute: 15 },
      timeZone: 'Asia/Shanghai',
    });
    assert.equal(fridayDefault.reset_epoch_local, '2026-12-18T00:15');

    const migration = module.migrateCompletedFallbackFingerprint(
      {
        last_completed_fingerprint: 'weekly-local-v1:Asia/Shanghai:2026-12-21T00:15',
        completed_fingerprints: ['weekly-local-v1:Asia/Shanghai:2026-12-21T00:15'],
      },
      {
        fingerprint: 'weekly-local-v1:Asia/Shanghai:2026-12-18T00:15',
      },
    );
    assert.equal(migration.migrated, true);
    assert.deepEqual(migration.completed_fingerprints, [
      'weekly-local-v1:Asia/Shanghai:2026-12-21T00:15',
      'weekly-local-v1:Asia/Shanghai:2026-12-18T00:15',
    ]);
    assert.equal(
      module.migrateCompletedFallbackFingerprint(
        {
          last_completed_fingerprint: 'weekly-local-v1:Asia/Shanghai:2026-12-21T00:15',
          completed_fingerprints: migration.completed_fingerprints,
        },
        { fingerprint: 'weekly-local-v1:Asia/Shanghai:2026-12-18T00:15' },
      ).adopt_completed,
      true,
    );
    assert.equal(
      module.migrateCompletedFallbackFingerprint(
        {
          last_completed_fingerprint: 'weekly-local-v1:Asia/Shanghai:2026-12-21T00:15',
          completed_fingerprints: ['weekly-local-v1:Asia/Shanghai:2026-12-21T00:15'],
        },
        {
          fingerprint: 'weekly-local-v1:Asia/Shanghai:2026-12-25T00:15',
        },
      ).migrated,
      false,
      'a later reset epoch must not inherit the previous cycle',
    );
  });

  it('requires exact MAI model, max effort, bounded credits, and a session id', async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      validateMaiProof: (proof: Record<string, unknown>) => Record<string, unknown>;
    };
    const valid = {
      session_id: '4f9a2d55-9d7d-4c50-8b0e-7d4d31d2ac4a',
      model: 'mai-code-2',
      reasoning_effort: 'max',
      max_ai_credits: 3000,
      usage_model: 'mai-code-2',
      usage_reasoning_effort: 'max',
      source: 'session.usage_record',
    };
    assert.equal(module.validateMaiProof(valid).model, 'mai-code-2');
    assert.throws(
      () => module.validateMaiProof({ ...valid, reasoning_effort: 'high' }),
      /Expected mai-code-2/,
    );
    assert.throws(
      () => module.validateMaiProof({ ...valid, max_ai_credits: 3001 }),
      /at most 3000/,
    );
  });

  it('limits AI rescue to recoverable stages and blocks quota, identity, dirty, and release failures', async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      loadRescuePolicy: (policyPath?: string) => Record<string, unknown>;
      shouldRequestAiRescue: (
        policy: Record<string, unknown>,
        stage: string,
        code: string,
        dirtyEntries?: number,
      ) => boolean;
      rescueBudgetWithinLimit: (mainCredits: number, rescueCredits: number) => boolean;
      validateRescueResult: (result: Record<string, unknown>) => Record<string, unknown>;
      rescueNotificationDecision: (
        state: Record<string, unknown>,
        kind: string,
        result: Record<string, unknown>,
        threshold?: number,
      ) => Record<string, unknown>;
      WorkflowError: new (code: string, detail: string) => Error & { code: string };
    };
    const policy = module.loadRescuePolicy(
      path.join(REPO_ROOT, 'skills', 'gemini', 'quota-rescue-policy.json'),
    );
    assert.equal(policy.model, 'mai-code-2');
    assert.equal(policy.reasoning_effort, 'max');
    assert.equal(policy.max_ai_credits, 1000);
    assert.equal(
      module.shouldRequestAiRescue(policy, 'verification', 'VERIFICATION_FAILED'),
      true,
    );
    for (const code of [
      'QUOTA_OR_RATE_LIMIT',
      'MODEL_UNVERIFIED',
      'DIRTY_WORKTREE_CONFLICT',
      'RELEASE_WORKFLOW_FAILED',
      'GITHUB_AUTH_REQUIRED',
    ]) {
      assert.equal(
        module.shouldRequestAiRescue(policy, 'verification', code),
        false,
        code,
      );
    }
    assert.equal(
      module.shouldRequestAiRescue(policy, 'verification', 'VERIFICATION_FAILED', 1),
      false,
    );
    assert.equal(
      module.validateRescueResult({
        outcome: 'resolved',
        summary: 'A deterministic repair was verified.',
        actions: ['focused test passed'],
        followup: '',
      }).outcome,
      'resolved',
    );
    assert.equal(module.rescueBudgetWithinLimit(2000, 1000), true);
    assert.equal(module.rescueBudgetWithinLimit(3000, 1000), false);
    assert.equal(
      module.rescueNotificationDecision(
        {},
        'verification:VERIFICATION_FAILED',
        {
          outcome: 'needs_user',
          followup: 'Sign in to the configured Copilot account.',
        },
      ).notify,
      true,
    );
    const repeated = {
      rescue_events: [
        {
          kind: 'verification:VERIFICATION_FAILED',
          status: 'completed',
          outcome: 'failed',
          no_ai: false,
          at: new Date().toISOString(),
        },
        {
          kind: 'verification:VERIFICATION_FAILED',
          status: 'completed',
          outcome: 'failed',
          no_ai: false,
          at: new Date().toISOString(),
        },
      ],
    };
    assert.equal(
      module.rescueNotificationDecision(
        { rescue_events: [repeated.rescue_events[0]] },
        'verification:VERIFICATION_FAILED',
        { outcome: 'failed', no_ai: false },
        2,
      ).notify,
      false,
    );
    assert.equal(
      module.rescueNotificationDecision(
        repeated,
        'verification:VERIFICATION_FAILED',
        { outcome: 'failed', no_ai: false },
        2,
      ).notify,
      true,
    );
    assert.throws(
      () => module.validateRescueResult({
        outcome: 'needs_user',
        summary: 'Blocked',
        actions: [],
        followup: '',
      }),
      /concrete follow-up/,
    );
  });

  it('rejects the VS Code GUI shim for headless MAI rescue', async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      resolveHeadlessCopilot: (explicitPath: string) => string;
    };
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-copilot-shim-'));
    const shim = path.join(temp, 'copilot-shim', process.platform === 'win32' ? 'copilot.exe' : 'copilot');
    try {
      fs.mkdirSync(path.dirname(shim), { recursive: true });
      fs.writeFileSync(shim, 'launcher\n', 'utf8');
      assert.throws(
        () => module.resolveHeadlessCopilot(shim),
        /copilot-shim|headless/i,
      );
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('bypasses npm CMD shims so multiline Copilot prompts stay one argument', async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      resolveHeadlessCopilot: (explicitPath: string) => string;
      runCommand: (
        command: string,
        args: string[],
        options: Record<string, unknown>,
      ) => Promise<{ exitCode: number; stderr: string }>;
    };
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-copilot-cmd-'));
    const shim = path.join(temp, 'npm', 'copilot.cmd');
    const loader = path.join(temp, 'npm', 'node_modules', '@github', 'copilot', 'npm-loader.js');
    const output = path.join(temp, 'argv.json');
    try {
      fs.mkdirSync(path.dirname(loader), { recursive: true });
      fs.writeFileSync(shim, '@echo off\nnode npm-loader.js %*\n', 'utf8');
      fs.writeFileSync(
        loader,
        "require('node:fs').writeFileSync(process.env.ARG_OUTPUT, JSON.stringify(process.argv.slice(2)));",
        'utf8',
      );
      const resolved = module.resolveHeadlessCopilot(shim);
      assert.equal(resolved, loader);
      const result = await module.runCommand(
        resolved,
        ['-p', 'Read the task brief.\nThen complete it.'],
        {
          cwd: temp,
          env: { ...process.env, ARG_OUTPUT: output },
        },
      );
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), [
        '-p',
        'Read the task brief.\nThen complete it.',
      ]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('enforces rescue daily caps, cooldowns, and single-flight state', async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      rescueBlockReason: (
        state: Record<string, unknown>,
        kind: string,
        policy: Record<string, unknown>,
        runId: string,
      ) => string | null;
    };
    const policy = {
      max_per_day: 2,
      cooldown_minutes: 60,
      no_ai_cooldown_minutes: 15,
      timeout_minutes: 30,
    };
    const recent = {
      rescue_events: [{
        at: new Date(Date.now() - 5 * 60_000).toISOString(),
        kind: 'verification:VERIFICATION_FAILED',
        status: 'completed',
        outcome: 'resolved',
      }],
    };
    assert.match(
      module.rescueBlockReason(
        recent,
        'verification:VERIFICATION_FAILED',
        policy,
        'run-1',
      ) || '',
      /cooldown/,
    );
    assert.match(
      module.rescueBlockReason(
        {
          rescue_events: [{
            at: new Date().toISOString(),
            kind: 'other',
            status: 'running',
          }],
        },
        'verification:VERIFICATION_FAILED',
        policy,
        'run-2',
      ) || '',
      /in flight/,
    );
    const noAi = {
      rescue_events: [{
        at: new Date(Date.now() - 5 * 60_000).toISOString(),
        kind: 'update:AGY_UPDATE_FAILED',
        status: 'completed',
        outcome: 'failed',
        no_ai: true,
      }],
    };
    assert.match(
      module.rescueBlockReason(noAi, 'update:AGY_UPDATE_FAILED', policy, 'run-3') || '',
      /cooldown/,
    );
  });

  it('rejects imported smoke evidence with model mismatch or workspace changes', async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      validateProbeRun: (runDir: string, expectedModel: string) => Record<string, unknown>;
    };
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-proof-'));
    const writeProof = (summary: Record<string, unknown>): void => {
      fs.writeFileSync(path.join(temp, 'summary.json'), JSON.stringify(summary), 'utf8');
      fs.writeFileSync(
        path.join(temp, 'progress.jsonl'),
        [
          '{ "kind": "start" }',
          '{ "kind": "init" }',
          '{ "kind": "done" }',
        ].join('\n'),
        'utf8',
      );
    };
    try {
      const valid = {
        run_id: 'probe-exact',
        status: 'ok',
        requested_model: 'gemini-4-hydrogen-low',
        model: 'gemini-4-hydrogen-low',
        client_selected_model: 'gemini-4-hydrogen-low',
        backend_model_verified: false,
        warnings: [],
        changes: { counts: { added: 0, modified: 0, deleted: 0, total: 0 } },
      };
      writeProof(valid);
      const accepted = module.validateProbeRun(temp, 'gemini-4-hydrogen-low');
      assert.equal(accepted.backend_model_verified, false);
      assert.equal(accepted.status, 'ok');

      writeProof({ ...valid, model: 'gemini-4-neon-low', client_selected_model: 'gemini-4-neon-low' });
      assert.throws(() => module.validateProbeRun(temp, 'gemini-4-hydrogen-low'), /does not match/);

      writeProof({
        ...valid,
        changes: { counts: { added: 0, modified: 1, deleted: 0, total: 1 } },
      });
      assert.throws(() => module.validateProbeRun(temp, 'gemini-4-hydrogen-low'), /changed the workspace/);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('builds a hidden, retrying, single-instance scheduled task definition', async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      buildTaskXml: (options: Record<string, unknown>) => string;
      buildHiddenLauncherVbs: (nodePath: string, args: string[]) => string;
    };
    const xml = module.buildTaskXml({
      taskName: 'Antigravity Bridge\\Quota Reset Adaptation',
      userSid: 'S-1-5-21-1',
      startBoundary: '2026-12-25T00:15:00',
      weekday: 5,
      commandPath: 'C:\\Windows\\System32\\cscript.exe',
      taskArguments: '//nologo //B "C:\\Temp\\run-quota-cycle.vbs"',
    });
    assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
    assert.match(xml, /<RestartOnFailure>/);
    assert.match(xml, /<Hidden>true<\/Hidden>/);
    assert.match(xml, /<RunOnlyIfNetworkAvailable>true<\/RunOnlyIfNetworkAvailable>/);
    assert.match(xml, /<StartWhenAvailable>true<\/StartWhenAvailable>/);
    assert.match(xml, /cscript\.exe/);
    assert.match(xml, /\/\/nologo \/\/B/);
    assert.match(xml, /<Friday \/>/);

    const launcher = module.buildHiddenLauncherVbs('C:\\Program Files\\nodejs\\node.exe', [
      'C:\\repo\\skills\\gemini\\scripts\\agy-quota-cycle.mjs',
      'run',
      '--cwd',
      'C:\\repo with spaces',
    ]);
    assert.match(
      launcher,
      /command = Chr\(34\) & "C:\\Program Files\\nodejs\\node\.exe" & Chr\(34\)/,
    );
    assert.match(launcher, /exitCode = shell\.Run\(command, 0, True\)/);
    assert.match(launcher, /WScript\.Quit exitCode/);
  });

  it('propagates the workflow child exit code through the Windows script host', {
    skip: process.platform !== 'win32',
  }, async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      buildHiddenLauncherVbs: (nodePath: string, args: string[]) => string;
    };
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-cscript-'));
    const launcher = path.join(temp, 'launcher.vbs');
    try {
      fs.writeFileSync(
        launcher,
        module.buildHiddenLauncherVbs(process.execPath, ['-e', 'process.exit(11)']),
        'utf8',
      );
      const result = spawnSync('cscript.exe', ['//nologo', '//B', launcher], {
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(result.status, 11, result.stderr || result.stdout);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('allows the VS Code cancel gate to identify the exact workflow PID', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-pid-'));
    try {
      fs.writeFileSync(
        path.join(temp, 'run_meta.json'),
        JSON.stringify({
          run_id: 'quota-pid',
          pid: 6200,
          started_epoch: 1700000000,
          finished_at: null,
        }),
        'utf8',
      );
      const result = verifyRunProcessIdentity(temp, [
        {
          ProcessId: 6200,
          ParentProcessId: 400,
          Name: 'node.exe',
          CommandLine: 'node.exe C:\\ext\\skills\\gemini\\scripts\\agy-quota-cycle.mjs run --cwd C:\\repo',
          CreationEpochSec: 1700000002,
        },
      ]);
      assert.equal(result.verifiable, true);
      assert.equal(result.targetPid, 6200);
      assert.match(result.reason, /agy-quota-cycle/);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('captures MAI-stage changes and restores them through existing SHA-256 Undo', async () => {
    const module = await importModule(pathToFileURL(WORKFLOW_SCRIPT).href) as {
      captureWorkflowChanges: (run: {
        id: string;
        cwd: string;
        runDir: string;
      }) => Promise<{ counts: { added: number; modified: number; deleted: number; total: number } }>;
    };
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-changes-'));
    const repo = path.join(temp, 'repo');
    const runDir = path.join(temp, 'run');
    const git = (args: string[]): void => {
      const result = spawnSync('git', args, {
        cwd: repo,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
    };
    try {
      fs.mkdirSync(repo, { recursive: true });
      git(['init', '-q']);
      git(['config', 'user.name', 'Test']);
      git(['config', 'user.email', 'test@example.com']);
      fs.writeFileSync(path.join(repo, 'app.ts'), 'export const value = 1;\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'old.ts'), 'export const old = true;\n', 'utf8');
      git(['add', '.']);
      git(['commit', '-q', '-m', 'baseline']);

      fs.writeFileSync(path.join(repo, 'app.ts'), 'export const value = 2;\n', 'utf8');
      fs.unlinkSync(path.join(repo, 'old.ts'));
      fs.writeFileSync(path.join(repo, 'added.ts'), 'export const added = true;\n', 'utf8');
      fs.mkdirSync(runDir, { recursive: true });

      const captured = await module.captureWorkflowChanges({
        id: 'quota-change-test',
        cwd: repo,
        runDir,
      });
      assert.deepEqual(captured.counts, { added: 1, modified: 1, deleted: 1, total: 3 });
      assert.equal(fs.existsSync(path.join(runDir, 'changes.diff')), true);
      assert.equal(fs.existsSync(path.join(runDir, 'baseline', 'app.ts')), true);
      assert.equal(fs.existsSync(path.join(runDir, 'baseline', 'old.ts')), true);

      const reverted = revertRunInProcess({ runDir });
      assert.equal(reverted.status, 'ok');
      assert.equal(reverted.reverted_count, 3);
      assert.equal(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8'), 'export const value = 1;\n');
      assert.equal(fs.readFileSync(path.join(repo, 'old.ts'), 'utf8'), 'export const old = true;\n');
      assert.equal(fs.existsSync(path.join(repo, 'added.ts')), false);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe('quota reset workflow command integration', () => {
  it('simulates an Antigravity update, AI rescue, exact resume, and quota dedupe end to end', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-update-sim-test-'));
    const simulation = path.join(temp, 'simulation');
    try {
      const result = spawnSync(
        process.execPath,
        [
          WORKFLOW_SCRIPT,
          'simulate-update',
          '--cwd',
          REPO_ROOT,
          '--simulation-dir',
          simulation,
          '--keep-simulation',
          '--json',
        ],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 60_000,
        },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const report = JSON.parse(result.stdout) as {
        status: string;
        update: { changed: boolean; before_version: string; after_version: string; update_count: number };
        smoke: { status: string; model: string };
        mai: { arguments_verified: boolean; model: string; effort: string; max_ai_credits: number };
        ai_rescue: {
          exercised: boolean;
          outcome: string;
          max_ai_credits: number;
          incident_directory_verified: boolean;
        };
        resume: { status: string };
        duplicate: { status: string };
        reset_day: string;
      };
      assert.equal(report.status, 'ok');
      assert.deepEqual(report.update, {
        before_version: '1.6.3',
        after_version: '1.6.4',
        changed: true,
        update_count: 1,
      });
      assert.equal(report.smoke.model, 'gemini-4-hydrogen-low');
      assert.equal(report.mai.model, 'mai-code-2');
      assert.equal(report.mai.effort, 'max');
      assert.equal(report.mai.max_ai_credits, 2000);
      assert.equal(report.mai.arguments_verified, true);
      assert.equal(report.ai_rescue.exercised, true);
      assert.equal(report.ai_rescue.outcome, 'resolved');
      assert.equal(report.ai_rescue.max_ai_credits, 1000);
      assert.equal(report.ai_rescue.incident_directory_verified, true);
      assert.equal(report.resume.status, 'ok');
      assert.equal(report.duplicate.status, 'skipped_duplicate');
      assert.equal(report.reset_day, 'FRI');
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('dry-runs against an explicit fake CLI and records fallback limitations', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-dry-run-'));
    const fakeCli = path.join(temp, 'fake-agy.mjs');
    try {
      fs.writeFileSync(
        fakeCli,
        [
          'const args = process.argv.slice(2);',
          'if (args.includes("--version")) { console.log("agy-fake 9.9.9"); }',
          'else if (args[0] === "models") {',
          '  console.error("Fetching available models...");',
          '  console.log("gemini-4-hydrogen-low\\tGemini Hydrogen (Low)");',
          '}',
          'else if (args[0] === "usage") {',
          '  console.error("Error: no quota summary is available for this account");',
          '  process.exit(1);',
          '}',
          'else { console.error("unexpected " + args.join(" ")); process.exit(2); }',
        ].join('\n'),
        'utf8',
      );
      const result = spawnSync(
        process.execPath,
        [
          WORKFLOW_SCRIPT,
          'dry-run',
          '--cwd',
          REPO_ROOT,
          '--state-dir',
          path.join(temp, 'state'),
          '--runs-dir',
          path.join(temp, 'runs'),
          '--cli-path',
          fakeCli,
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const report = JSON.parse(result.stdout) as {
        status: string;
        model: string;
        quota_source: string;
        warnings: Array<{ code: string }>;
      };
      assert.equal(report.status, 'dry-run');
      assert.equal(report.model, 'gemini-4-hydrogen-low');
      assert.equal(report.quota_source, 'weekly-epoch-fallback');
      assert.ok(report.warnings.some(item => item.code === 'QUOTA_USAGE_UNAVAILABLE'));
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('blocks quota/rate-limit output instead of downgrading or retrying', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-limit-'));
    const fakeCli = path.join(temp, 'fake-agy.mjs');
    try {
      fs.writeFileSync(
        fakeCli,
        [
          'const args = process.argv.slice(2);',
          'if (args.includes("--version")) { console.log("agy-fake 9.9.9"); }',
          'else if (args[0] === "models") { console.log("gemini-4-hydrogen-low\\tGemini Hydrogen (Low)"); }',
          'else if (args[0] === "usage") { console.error("RESOURCE_EXHAUSTED (HTTP 429): spending limit reached"); process.exit(1); }',
          'else { process.exit(2); }',
        ].join('\n'),
        'utf8',
      );
      const result = spawnSync(
        process.execPath,
        [
          WORKFLOW_SCRIPT,
          'dry-run',
          '--cwd',
          REPO_ROOT,
          '--state-dir',
          path.join(temp, 'state'),
          '--runs-dir',
          path.join(temp, 'runs'),
          '--cli-path',
          fakeCli,
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
      );
      assert.equal(result.status, 1, result.stderr || result.stdout);
      const report = JSON.parse(result.stdout) as { code: string };
      assert.equal(report.code, 'QUOTA_OR_RATE_LIMIT');
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('cancels only the exact run ID shown by state', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-cancel-'));
    const runs = path.join(temp, 'runs');
    const runId = 'quota-exact-cancel';
    const runDir = path.join(runs, runId);
    try {
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(
        path.join(runDir, 'run_meta.json'),
        JSON.stringify({ run_id: runId, finished_at: null }),
        'utf8',
      );
      const result = spawnSync(
        process.execPath,
        [
          WORKFLOW_SCRIPT,
          'cancel',
          '--cwd',
          REPO_ROOT,
          '--state-dir',
          path.join(temp, 'state'),
          '--runs-dir',
          runs,
          '--run-id',
          runId,
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const marker = JSON.parse(fs.readFileSync(path.join(runDir, 'cancel.json'), 'utf8')) as {
        run_id: string;
        cancelled: boolean;
      };
      assert.equal(marker.run_id, runId);
      assert.equal(marker.cancelled, true);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('rejects path-like run IDs before creating workflow artifacts', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-run-id-'));
    const runs = path.join(temp, 'runs');
    try {
      const result = spawnSync(
        process.execPath,
        [
          WORKFLOW_SCRIPT,
          'run',
          '--cwd',
          REPO_ROOT,
          '--state-dir',
          path.join(temp, 'state'),
          '--runs-dir',
          runs,
          '--run-id',
          '..',
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
      );
      assert.equal(result.status, 1, result.stderr || result.stdout);
      const report = JSON.parse(result.stdout) as { code: string };
      assert.equal(report.code, 'INVALID_RUN_ID');
      assert.equal(fs.existsSync(runs), false);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('passes a process-scoped git safe.directory into Antigravity CLI child sessions', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-safe-dir-'));
    const workspace = path.join(temp, 'workspace');
    const runs = path.join(temp, 'runs');
    const fakeCli = path.join(temp, 'fake-agy.mjs');
    const envLog = path.join(temp, 'child-env.json');
    try {
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(
        fakeCli,
        [
          'import fs from "node:fs";',
          'const args = process.argv.slice(2);',
          'if (args.includes("--version")) { console.log("agy-fake 1.0.0"); process.exit(0); }',
          `fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({`,
          '  count: process.env.GIT_CONFIG_COUNT,',
          '  keys: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("GIT_CONFIG_KEY_"))),',
          '  values: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("GIT_CONFIG_VALUE_")))',
          '}), "utf8");',
          'const emit = value => process.stdout.write(JSON.stringify(value) + "\\n");',
          'emit({ event: "init", conversation_id: "safe-dir", init: { model: "gemini-4-hydrogen-low" } });',
          'emit({ event: "result", result: { status: "SUCCESS", response: "ok" } });',
        ].join('\n'),
        'utf8',
      );
      const result = spawnSync(
        process.execPath,
        [
          BRIDGE_RUNNER,
          'run',
          '--cwd',
          workspace,
          '--runs-dir',
          runs,
          '--run-id',
          'safe-dir-test',
          '--cli-path',
          fakeCli,
          '--model',
          'gemini-4-hydrogen-low',
          '--brief',
          'Read only',
          '--mode',
          'plan',
          '--sandbox',
          '--heartbeat-interval',
          '0',
          '--json',
        ],
        { cwd: workspace, encoding: 'utf8', windowsHide: true },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const childEnv = JSON.parse(fs.readFileSync(envLog, 'utf8')) as {
        count: string;
        keys: Record<string, string>;
        values: Record<string, string>;
      };
      const appendedIndex = Number(childEnv.count) - 1;
      assert.ok(appendedIndex >= 0);
      assert.equal(childEnv.keys[`GIT_CONFIG_KEY_${appendedIndex}`], 'safe.directory');
      assert.equal(
        path.resolve(childEnv.values[`GIT_CONFIG_VALUE_${appendedIndex}`]),
        path.resolve(workspace),
      );
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
