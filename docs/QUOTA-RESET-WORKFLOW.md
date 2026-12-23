# Quota-reset adaptation workflow

The bundled `skills/gemini/scripts/agy-quota-cycle.mjs` command orchestrates a full,
persisted Antigravity compatibility cycle with no extra model wrapper:

1. Probe `agy --version`, `agy models`, and `agy usage --json`.
2. Derive and de-duplicate the quota cycle fingerprint.
3. Run the supported `agy update` command and require a verified resulting version.
4. Use the first exact slug available in `skills/gemini/quota-model-policy.json`.
5. Run a read-only, low-effort Gemini smoke through the bundled Bridge runner.
6. Launch exactly one `mai-code-2` Copilot CLI session at `max` reasoning and a
   2000-credit ceiling; read its local session metadata back after completion.
7. Run `git diff --check`, `npm test`, `npm run package`, and the changed-file secret scan.
8. When `--release` is present and the starting worktree was clean, allow only a
   patch bump, commit, push as `MusingZone`, and verify the tag-driven release workflow
   and attached VSIX.
9. For a recoverable compatibility/verification failure, run one bounded MAI rescue,
   persist its verified `result.json`, and mark the exact run for an independent
   resume. Rescue never authorizes a commit, push, tag, or release by itself.

The workflow never silently changes provider, model, or reasoning effort. If an
approved model is unavailable, quota/rate-limit text appears, the MAI identity cannot
be verified, or validation fails, the run is recorded as an explicit failure and later
stages do not run.

## Immediate use

Run from the repository root with Node.js 22 or newer:

```powershell
node skills\gemini\scripts\agy-quota-cycle.mjs dry-run --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs simulate-update --cwd .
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

`simulate-update` builds a disposable Git repository under `%TEMP%`, simulates an
Antigravity `1.6.3 -> 1.6.4` update, runs the real bundled Bridge runner protocol,
injects one verification failure, verifies a bounded MAI rescue, resumes the exact
workflow, and confirms the same quota fingerprint is de-duplicated. Add
`--keep-simulation` only when retaining the isolated evidence is useful; the default
removes the whole fixture after the JSON report is written.

## Quota fingerprint

If `agy usage --json` returns stable reset/cycle/period fields, the workflow hashes
those fields and de-duplicates that exact fingerprint. This account currently reports
`no quota summary is available`, so the script uses the documented fallback:

```text
weekly-local-v1:<IANA-time-zone>:<local Friday 00:15 epoch>
```

The fallback is a warning, not a success-shaped quota proof. The default is the
Intel Friday reset window; use `--reset-day` and `--reset-time` only when this account's
actual reset window differs. The completed fingerprint history is
retained for 52 cycles in `%LOCALAPPDATA%\AntigravityBridge\quota-reset\state.json`.
When upgrading from an earlier same-week schedule (for example Monday 00:15 to the
Friday 00:15 immediately before it), the workflow maps the already completed fallback
fingerprint into the new window once. A later reset epoch never inherits the prior
cycle, so the next Friday still performs a fresh update and probe.

## Windows scheduled task

On Windows, install, inspect, repair, and remove the managed task explicitly:

```powershell
node skills\gemini\scripts\agy-quota-cycle.mjs install-task --cwd . --dry-run
node skills\gemini\scripts\agy-quota-cycle.mjs install-task --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs status
node skills\gemini\scripts\agy-quota-cycle.mjs repair-task --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs uninstall-task
```

The task name is `Antigravity Bridge\Quota Reset Adaptation`. Its hidden
`cscript.exe //nologo //B` launcher runs under the current Windows user with
interactive-token credentials. It
has a Friday 00:15 weekly trigger plus a logon trigger, starts when available after a
missed restart, rejects concurrent instances, and calls the same stateful `run` entry
with a release gate. The VBS launcher waits for Node and returns its real exit code
through `WScript.Quit`, so Task Scheduler's six retries at ten-minute intervals now
cover update, smoke, MAI, rescue, and verification failures rather than only `wscript`
startup. It never replaces an existing task unless the exact Antigravity Bridge
management marker is present.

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

## AI rescue policy

The rescue rules live in `skills/gemini/quota-rescue-policy.json`:

- exact `mai-code-2` / `max`, with a 1000-credit rescue ceiling;
- at most two AI rescues per day, one per workflow, and one incident in flight;
- 60-minute per-failure cooldown (`no-AI` startup failures use 15 minutes);
- silent for `resolved`, `not_needed`, and a first failed attempt; only `needs_user`
  or two verified model failures in 24 hours use the optional local Paseo push hook;
- eligible only for update, smoke, MAI coding, and verification stages;
- no rescue for quota/rate limits, model downgrade/mismatch, dirty worktrees, identity
  or credential failures, secret findings, cancellation, or release/push/tag errors.

The parent run therefore has a hard cumulative ceiling of 3000 credits (2000 for the
normal MAI coding stage plus 1000 for one rescue). A rescue cannot start a subagent or
increment the parent cycle budget.

The rescue session receives a sanitized local incident, must write a valid
`result.json`, and is independently checked for exact model/effort. `resolved` and
`not_needed` only create `pending_resume` state. The Task Scheduler receives a
non-zero exit, waits ten minutes, then the workflow automatically resumes the exact
run ID and repeats the real verification gates. A two-line model claim is never
treated as a completed release.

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
  an explicit session UUID. `mai-code-2`, `max`, and a cumulative 3000-credit ceiling are all
  required.
- A rescue result is single-flight, rate-limited, and resumable. It can repair the
  repository, but cannot commit/publish; the resumed parent run must independently
  recapture changes, rerun verification and satisfy the release gates.
- Release is blocked for dirty-start repositories, non-patch versions, missing
  changelog entries, failed validation, credential-like content, model mismatches,
  quota warnings, or failed CI/release verification.
