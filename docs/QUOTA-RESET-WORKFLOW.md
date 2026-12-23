# Quota-reset adaptation workflow

The bundled `skills/gemini/scripts/agy-quota-cycle.mjs` command orchestrates a full,
persisted Antigravity compatibility cycle with no extra model wrapper:

1. Probe `agy --version`, `agy models`, and `agy usage --json`.
2. Derive and de-duplicate the quota cycle fingerprint.
3. Run the supported `agy update` command and require a verified resulting version.
4. Use the first exact slug available in `skills/gemini/quota-model-policy.json`.
5. Run a read-only, low-effort Gemini smoke through the bundled Bridge runner.
6. Launch exactly one `mai-code-2` Copilot CLI session at `max` reasoning and a
   3000-credit ceiling; read its local session metadata back after completion.
7. Run `git diff --check`, `npm test`, `npm run package`, and the changed-file secret scan.
8. When `--release` is present and the starting worktree was clean, allow only a
   patch bump, commit, push as `MusingZone`, and verify the tag-driven release workflow
   and attached VSIX.

The workflow never silently changes provider, model, or reasoning effort. If an
approved model is unavailable, quota/rate-limit text appears, the MAI identity cannot
be verified, or validation fails, the run is recorded as an explicit failure and later
stages do not run.

## Immediate use

Run from the repository root with Node.js 22 or newer:

```powershell
node skills\gemini\scripts\agy-quota-cycle.mjs dry-run --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs run --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs status
node skills\gemini\scripts\agy-quota-cycle.mjs cancel --run-id <exact-id>
```

Automatic editing is intentionally fail-closed on a dirty repository. The run first
captures `git status`, the index listing, and binary staged/unstaged patches under its
Run Directory Protocol folder, so the failure remains resumable without touching user
changes. Use `--resume <exact-id>` only after resolving the reported condition.

When accepting a foreground handoff on a dirty maintainer checkout, prepare an
independent clean candidate tree outside OneDrive and pass it as
`--verify-cwd <candidate>`. The workflow then runs its full test/package/secret gates
against that exact `HEAD + task hunks` tree while the repository's original index and
working files remain untouched.

To execute the complete coding-and-release path on a clean repository:

```powershell
node skills\gemini\scripts\agy-quota-cycle.mjs run --cwd . --release
```

`--smoke-run-dir` and `--mai-proof` import pre-existing, independently generated
evidence for a foreground handoff. They do not synthesize model identity and are not
used by the scheduled task.

## Quota fingerprint

If `agy usage --json` returns stable reset/cycle/period fields, the workflow hashes
those fields and de-duplicates that exact fingerprint. This account currently reports
`no quota summary is available`, so the script uses the documented fallback:

```text
weekly-local-v1:<IANA-time-zone>:<local Monday 00:15 epoch>
```

The fallback is a warning, not a success-shaped quota proof. Change `--reset-day` and
`--reset-time` to match the actual reset window. The completed fingerprint history is
retained for 52 cycles in `%LOCALAPPDATA%\AntigravityBridge\quota-reset\state.json`.

## Windows scheduled task

On Windows, install, inspect, repair, and remove the managed task explicitly:

```powershell
node skills\gemini\scripts\agy-quota-cycle.mjs install-task --cwd . --dry-run
node skills\gemini\scripts\agy-quota-cycle.mjs install-task --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs status
node skills\gemini\scripts\agy-quota-cycle.mjs repair-task --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs uninstall-task
```

The task name is `Antigravity Bridge\Quota Reset Adaptation`. Its hidden `wscript.exe`
launcher runs under the current Windows user with interactive-token credentials. It
has logon and weekly triggers, starts when available after a missed restart, retries
six times at ten-minute intervals, rejects concurrent instances, and calls the same
stateful `run` entry with a release gate. It never replaces an existing task unless
the exact Antigravity Bridge management marker is present.

State, logs, cancellation markers, and scheduler files live outside the OneDrive
repository. Run directories remain in the configured/default `agy-run\runs` folder so
the VS Code Runs view receives live progress and finish notifications.

## Model policy maintenance

`skills/gemini/quota-model-policy.json` is the only default model-order source:

```json
{
  "strategy": "first-available-exact-no-silent-fallback",
  "preferred_lightweight_models": ["gemini-4-hydrogen-low"],
  "effort": "low"
}
```

The catalog is fetched at runtime from `agy models`. A model that is missing from the
catalog blocks the run even if a higher-cost model is available. Update the ordered
list only after observing the exact slug in the same CLI release, and keep
`backend_model_verification` explicit because Antigravity's client label is not an
independent proof of the backend model.

## Safety and recovery

- `active.lock` contains the exact owning PID and run ID. A stale lock is reclaimed
  only when that PID is no longer alive.
- `cancel --run-id` writes `cancel.json`; active child commands observe it without
  guessing a latest run.
- A clean-start MAI run emits `changes.json`, `changes.diff`, per-file pre-run
  SHA-256 baselines, and baseline files, so the existing Antigravity Keep/Undo UI can
  review and restore the coding stage.
- Every stage writes `workflow.json`. `--resume` skips only stages already marked
  complete and reruns verification.
- Release checkpoints the exact commit/tag/push/CI transition. A resume adopts only a
  HEAD commit containing its own exact workflow run ID and rechecks the captured file
  hashes before staging.
- The Antigravity child receives a process-scoped Git `safe.directory` entry for the
  exact workspace, avoiding global Git configuration changes.
- MAI proof comes from the exact `session.start` / `session.usage_record` records for
  an explicit session UUID. `mai-code-2`, `max`, and a 3000-credit ceiling are all
  required.
- Release is blocked for dirty-start repositories, non-patch versions, missing
  changelog entries, failed validation, credential-like content, model mismatches,
  quota warnings, or failed CI/release verification.
