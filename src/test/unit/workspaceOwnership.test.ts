import assert from 'node:assert/strict';
import * as path from 'path';
import { describe, it } from 'node:test';
import { selectStatusBarActiveRunForWorkspace } from '../../core/liveProgressRegistry';
import { ParsedRun } from '../../core/runParser';
import {
  isPathEqualOrInside,
  isRunOwnedByWorkspace,
  isScratchRun,
  normalizePathForComparison,
} from '../../core/workspaceOwnership';

function makeRun(id: string, overrides: Partial<ParsedRun> = {}): ParsedRun {
  return {
    runId: id,
    runDir: `C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\${id}`,
    source: 'wrapper',
    status: 'running',
    alive: true,
    model: 'gemini-2.5-pro-xhigh',
    requestedModel: 'gemini-2.5-pro-xhigh',
    cwd: 'C:\\a\\foo',
    originCwd: '',
    startedEpoch: 1795831200,
    startedAt: '2026-11-28T14:00:00+08:00',
    finishedAt: null,
    elapsedSeconds: 10,
    lastProgressLine: 'tool read_file a.ts',
    lastProgressKind: 'tool',
    lastActivitySummary: 'read_file a.ts',
    warnings: [],
    hasCriticalWarning: false,
    conversationId: `conv-${id}`,
    pid: 1000,
    childPid: 1001,
    lockFile: null,
    changeCounts: null,
    briefTitle: `Task ${id}`,
    hasBrief: true,
    hasResponse: false,
    hasChangesJson: false,
    ...overrides,
  };
}

const winOpts = {
  platform: 'win32' as const,
  homeDir: 'C:\\Home\\demo',
  env: { USERPROFILE: 'C:\\Home\\demo', WORKSPACE_ROOT: 'C:\\a\\foo' },
};

describe('workspace ownership path checks', () => {
  it('matches equal paths, subfolders, case/separator/trailing-slash variations, and ~/env expansion', () => {
    // Equal path
    assert.equal(isRunOwnedByWorkspace(makeRun('r1', { cwd: 'C:\\a\\foo' }), ['C:\\a\\foo'], winOpts), true);

    // Subfolder inside workspace folder
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r2', { cwd: 'C:\\a\\foo\\packages\\web' }), ['C:\\a\\foo'], winOpts),
      true,
    );

    // Case, forward/back slash, dot segments, and trailing slash differences
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r3', { cwd: 'c:/A/FOO/sub/nested/../leaf/' }), ['C:\\a\\foo\\'], winOpts),
      true,
    );

    // ~ and %ENV% expansion
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r4', { cwd: '~\\repo\\sub' }), ['C:\\Home\\demo\\repo'], winOpts),
      true,
    );
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r5', { cwd: '%workspace_root%\\child' }), ['C:\\a\\foo'], winOpts),
      true,
    );

    // Drive root handling
    assert.equal(isPathEqualOrInside('C:\\a\\foo', 'c:/', winOpts), true);
    assert.equal(isPathEqualOrInside('D:\\a\\foo', 'C:\\', winOpts), false);
  });

  it('rejects sibling paths with a shared prefix and rejects parent-cwd (workspace inside run cwd)', () => {
    // Sibling with common prefix: C:\a\foo vs C:\a\foobar
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r-sib', { cwd: 'C:\\a\\foobar' }), ['C:\\a\\foo'], winOpts),
      false,
    );
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r-sib2', { cwd: 'C:\\a\\foobar\\sub' }), ['C:\\a\\foo'], winOpts),
      false,
    );

    // Workspace folder inside run cwd does NOT grant ownership
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r-parent', { cwd: 'C:\\a\\foo' }), ['C:\\a\\foo\\sub'], winOpts),
      false,
    );

    // Multi-root workspace: unrelated folder does not match; matching folder does
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r-multi', { cwd: 'D:\\other\\proj' }), ['C:\\a\\foo', 'C:\\b\\bar'], winOpts),
      false,
    );
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r-multi2', { cwd: 'C:\\b\\bar\\src' }), ['C:\\a\\foo', 'C:\\b\\bar'], winOpts),
      true,
    );
  });

  it('rejects empty windows, scratch runs, and unknown/non-absolute cwd', () => {
    // Empty window (no folders)
    assert.equal(isRunOwnedByWorkspace(makeRun('r-empty', { cwd: 'C:\\a\\foo' }), [], winOpts), false);

    // Scratch run: cwd is under runDir (<run_dir>\workspace) — never owned even if a window opens an ancestor dir
    const scratchRunDir = 'C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\20261128-140000-sc0001';
    const scratchRun = makeRun('20261128-140000-sc0001', {
      runDir: scratchRunDir,
      cwd: path.win32.join(scratchRunDir, 'workspace'),
    });
    assert.equal(isScratchRun(scratchRun, winOpts), true);
    assert.equal(isRunOwnedByWorkspace(scratchRun, ['C:\\Home\\demo'], winOpts), false);
    assert.equal(isRunOwnedByWorkspace(scratchRun, [scratchRunDir], winOpts), false);

    // Unknown, empty, relative, or unexpanded env var cwd
    assert.equal(isRunOwnedByWorkspace(makeRun('r-unk1', { cwd: '' }), ['C:\\a\\foo'], winOpts), false);
    assert.equal(isRunOwnedByWorkspace(makeRun('r-unk2', { cwd: '   ' }), ['C:\\a\\foo'], winOpts), false);
    assert.equal(isRunOwnedByWorkspace(makeRun('r-rel', { cwd: 'relative\\path' }), ['C:\\a\\foo'], winOpts), false);
    assert.equal(
      normalizePathForComparison('%UNSET_VAR_XYZ%\\foo', winOpts),
      null,
    );
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r-env', { cwd: '%UNSET_VAR_XYZ%\\foo' }), ['C:\\a\\foo'], winOpts),
      false,
    );
  });

  it('scopes status bar active run selection strictly to runs owned by the window', () => {
    const foreignActive = makeRun('r-foreign', { cwd: 'C:\\other\\repo', startedEpoch: 3000, alive: true });
    const scratchRunDir = 'C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\r-scratch';
    const scratchActive = makeRun('r-scratch', {
      runDir: scratchRunDir,
      cwd: `${scratchRunDir}\\workspace`,
      startedEpoch: 4000,
      alive: true,
    });
    const ownedOlder = makeRun('r-owned-old', { cwd: 'C:\\a\\foo', startedEpoch: 1500, alive: true });
    const ownedNewer = makeRun('r-owned-new', { cwd: 'C:\\a\\foo\\sub', startedEpoch: 2000, alive: true });
    const ownedFinished = makeRun('r-owned-fin', { cwd: 'C:\\a\\foo', startedEpoch: 5000, alive: false, status: 'ok' });

    const allRuns = [ownedFinished, scratchActive, foreignActive, ownedNewer, ownedOlder];

    // Owning window sees only its newest running owned run (ignores newer foreign/scratch runs)
    assert.equal(
      selectStatusBarActiveRunForWorkspace(allRuns, ['C:\\a\\foo'], winOpts)?.runId,
      ownedNewer.runId,
    );

    // Non-owning window and empty window get undefined (status bar hidden)
    assert.equal(selectStatusBarActiveRunForWorkspace(allRuns, ['C:\\unrelated'], winOpts), undefined);
    assert.equal(selectStatusBarActiveRunForWorkspace(allRuns, [], winOpts), undefined);
    // Even an ancestor of the scratch run dir never owns the scratch run
    assert.equal(selectStatusBarActiveRunForWorkspace([scratchActive], ['C:\\Home\\demo'], winOpts), undefined);
  });

  it('routes ownership by submitting originCwd (A vs B, scratch with origin, legacy fallback, empty window)', () => {
    // (a) cwd in repo B, originCwd in workspace A -> owned by A, NOT by B
    const crossRepoRun = makeRun('r-cross', {
      cwd: 'C:\\repos\\bridge-b',
      originCwd: 'C:\\Home\\demo\\Documents\\Workspace-A',
      startedEpoch: 6000,
    });
    assert.equal(
      isRunOwnedByWorkspace(crossRepoRun, ['C:\\Home\\demo\\Documents\\Workspace-A'], winOpts),
      true,
    );
    assert.equal(
      isRunOwnedByWorkspace(crossRepoRun, ['C:\\repos\\bridge-b'], winOpts),
      false,
    );
    // Case-insensitive + subfolder under workspace A + sibling-prefix safety on originCwd
    const subOriginRun = makeRun('r-cross-sub', {
      cwd: 'C:\\repos\\bridge-b',
      originCwd: 'c:/home/demo/documents/workspace-a/nested',
    });
    assert.equal(
      isRunOwnedByWorkspace(subOriginRun, ['C:\\Home\\demo\\Documents\\Workspace-A'], winOpts),
      true,
    );
    const siblingOriginRun = makeRun('r-cross-sib', {
      cwd: 'C:\\repos\\bridge-b',
      originCwd: 'C:\\Home\\demo\\Documents\\Workspace-A-Other',
    });
    assert.equal(
      isRunOwnedByWorkspace(siblingOriginRun, ['C:\\Home\\demo\\Documents\\Workspace-A'], winOpts),
      false,
    );
    // Status bar follows originCwd: A sees crossRepoRun, B sees nothing
    assert.equal(
      selectStatusBarActiveRunForWorkspace([crossRepoRun], ['C:\\Home\\demo\\Documents\\Workspace-A'], winOpts)?.runId,
      crossRepoRun.runId,
    );
    assert.equal(
      selectStatusBarActiveRunForWorkspace([crossRepoRun], ['C:\\repos\\bridge-b'], winOpts),
      undefined,
    );

    // (b) --scratch run WITH originCwd in workspace A -> owned by A (scratch exclusion is legacy-only)
    const scratchRunDir = 'C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\20261128-150000-scorig';
    const scratchWithOrigin = makeRun('20261128-150000-scorig', {
      runDir: scratchRunDir,
      cwd: path.win32.join(scratchRunDir, 'workspace'),
      originCwd: 'C:\\Home\\demo\\Documents\\Workspace-A',
      startedEpoch: 6100,
    });
    assert.equal(isScratchRun(scratchWithOrigin, winOpts), true);
    assert.equal(
      isRunOwnedByWorkspace(scratchWithOrigin, ['C:\\Home\\demo\\Documents\\Workspace-A'], winOpts),
      true,
    );
    assert.equal(
      isRunOwnedByWorkspace(scratchWithOrigin, ['C:\\repos\\bridge-b'], winOpts),
      false,
    );
    assert.equal(
      selectStatusBarActiveRunForWorkspace([scratchWithOrigin], ['C:\\Home\\demo\\Documents\\Workspace-A'], winOpts)?.runId,
      scratchWithOrigin.runId,
    );

    // (c) Legacy run without originCwd -> old cwd behaviour (owned by repo B; scratch still unowned)
    const legacyRepoB = makeRun('r-legacy-b', { cwd: 'C:\\repos\\bridge-b', originCwd: '' });
    assert.equal(isRunOwnedByWorkspace(legacyRepoB, ['C:\\repos\\bridge-b'], winOpts), true);
    assert.equal(
      isRunOwnedByWorkspace(legacyRepoB, ['C:\\Home\\demo\\Documents\\Workspace-A'], winOpts),
      false,
    );
    const legacyScratch = makeRun('r-legacy-sc', {
      runDir: scratchRunDir,
      cwd: path.win32.join(scratchRunDir, 'workspace'),
      originCwd: '',
    });
    assert.equal(isRunOwnedByWorkspace(legacyScratch, ['C:\\Home\\demo'], winOpts), false);

    // (d) Empty window owns nothing, even when originCwd is set
    assert.equal(isRunOwnedByWorkspace(crossRepoRun, [], winOpts), false);
    assert.equal(isRunOwnedByWorkspace(scratchWithOrigin, [], winOpts), false);
    assert.equal(selectStatusBarActiveRunForWorkspace([crossRepoRun, scratchWithOrigin], [], winOpts), undefined);

    // Relative / unexpanded originCwd falls back safely; owns nothing if cwd is also relative/empty/scratch
    assert.equal(
      isRunOwnedByWorkspace(makeRun('r-rel-orig', { cwd: '', originCwd: 'relative\\origin' }), ['C:\\a\\foo'], winOpts),
      false,
    );
    assert.equal(
      isRunOwnedByWorkspace(
        makeRun('r-rel-orig-fallback', { cwd: 'C:\\a\\foo', originCwd: 'relative\\origin' }),
        ['C:\\a\\foo'],
        winOpts,
      ),
      true,
    );
  });
});
