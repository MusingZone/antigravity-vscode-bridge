# Run Directory Protocol Specification

**Antigravity Bridge (`MusingZone.antigravity-vscode-bridge`)** monitors a local directory of structured per-run folders produced by its bundled portable Node.js runner (`skills/gemini/scripts/agy-bridge-runner.mjs`) or any external wrapper script implementing this specification.

This specification documents the exact filesystem contract implemented in `src/core/paths.ts`, `src/core/runParser.ts`, `src/core/workspaceOwnership.ts`, `src/core/liveProgressModel.ts`, `src/core/notificationPolicy.ts`, `src/core/notificationDedupe.ts`, `src/core/snapshot.ts`, `src/core/builtInRevert.ts`, and `src/core/revertRunner.ts` so any custom wrapper can integrate cleanly.

---

## 1. Watched Root Directories

1. **Primary runs directory**:
   - Configured via `antigravityBridge.runsDir` (supports `%ENV_VAR%` and leading `~` expansion).
   - When empty (default), resolves to the platform-native state folder:
     - **Windows:** `%LOCALAPPDATA%\agy-run\runs` (fallback `~/AppData/Local/agy-run/runs`)
     - **macOS:** `~/Library/Application Support/agy-run/runs`
     - **Linux:** `${XDG_STATE_HOME:-~/.local/state}/agy-run/runs`
2. **Legacy ACP storage directory** *(optional)*:
   - `<context.globalStorageUri.fsPath>/acp-runs`, watched automatically only if the folder exists on disk.

Each child directory `<runs_root>/<run_id>/` represents a single run. `listRunsFromDirectories()` scans immediate subdirectories, parses each valid run folder, sorts newest-first by `startedEpoch` (tie-breaking on `runId` descending), and displays the 40 most recent runs. A directory is ignored until at least one of `run_meta.json`, `summary.json`, `progress.jsonl`, or `changes.json` exists inside it.

---

## 2. Per-Run Directory Layout

```text
<runs_root>/<run_id>/
├── run_meta.json                 # Initial & updated process/workspace metadata
├── brief.md                      # Task prompt (or brief-full.md; first non-directive line becomes briefTitle)
├── progress.jsonl                # Append-only UTF-8 newline-delimited JSON event stream
├── _baseline_stage/              # Optional pre-run file copies for live SCM diffing while running
├── _baseline_manifest.json       # Optional pre-run SHA-256 manifest for live SCM diffing
├── response.md                   # Final assistant Markdown response (when available)
├── changes.json                  # Finalized added/modified/deleted file list and SHA-256 hashes
├── changes.diff                  # Unified diff patch (capped at 10 MiB)
├── baseline/                     # Preserved pre-run copies of modified/deleted files for QuickDiff & Undo
├── summary.json                  # Authoritative terminal summary written when the run completes
├── cancel.json                   # Optional cancellation marker written before/on user cancellation
└── .vscode-bridge-notified.json  # Created atomically (O_CREAT|O_EXCL) by the extension to dedupe toasts
```

---

## 3. File Schemas

### 3.1 `run_meta.json` (`RunMeta`)

Written when a run starts and optionally updated as child PIDs or finish timestamps become known.

```json
{
  "run_id": "20261128-160000-a1b2c3",
  "run_dir": "C:\\...\\agy-run\\runs\\20261128-160000-a1b2c3",
  "pid": 18420,
  "child_pid": 21904,
  "cwd": "D:\\Projects\\target-repo",
  "origin_cwd": "D:\\Projects\\submitting-workspace",
  "lock_file": "C:\\...\\agy-run\\locks\\repo.lock.json",
  "started_at": "2026-11-28T16:00:00+08:00",
  "started_epoch": 1795852800.125,
  "finished_at": null,
  "status": "running",
  "requested_model": "gemini-2.5-pro-xhigh",
  "conversation_id": "00000000-0000-0000-0000-000000000001",
  "source": "wrapper"
}
```

| Field | Type | Notes |
| --- | --- | --- |
| `run_id` | `string` | Defaults to `path.basename(runDir)` if omitted (and always uses folder basename once `summary.json` exists). |
| `pid` / `child_pid` | `number \| null` | Runner wrapper PID and spawned CLI child PID. Used for fast liveness checks (`process.kill(pid, 0)`) and verified cancellation. |
| `lock_file` | `string \| null` | Optional JSON lock file containing `{ "pid": <number> }`; checked as a third liveness signal before `summary.json` exists. |
| `cwd` | `string` | Target workspace directory where the agent executes tools and edits files. |
| `origin_cwd` | `string` | Workspace directory from which the run was submitted (see [Section 5](#5-workspace-ownership--origin_cwd-routing)). |
| `origin_chat_uri` | `string \| null` | Optional originating VS Code chat URI (e.g. `agent-host-copilotcli:/<id>`) for deterministic Agents Window per-chat isolation. Set via `--origin-chat-uri` or `AGY_ORIGIN_CHAT_URI`. |
| `origin_session_uri` | `string \| null` | Optional originating VS Code session URI when distinct from `origin_chat_uri`. Set via `--origin-session-uri` or `AGY_ORIGIN_SESSION_URI`. |
| `origin_chat_id` | `string \| null` | Optional normalized originating chat/session identifier (auto-populated when `origin_cwd` is under `/.copilot/chats/<id>` or `/.copilot/session-state/<id>`). Set via `--origin-chat-id` or `AGY_ORIGIN_CHAT_ID`. |
| `brief_file` | `string \| null` | Optional resolved path of `--brief-file` passed to the runner, enabling immediate launch-time correlation across parallel chats. |
| `brief_sha256` | `string \| null` | Optional lowercase SHA-256 hex digest of the trimmed UTF-8 brief text, enabling immediate launch-time correlation for inline `--brief` invocations. |
| `started_epoch` | `number` | Unix timestamp in seconds (float or integer). Falls back to `Date.parse(started_at) / 1000`, then directory `mtimeMs / 1000`. |
| `finished_at` | `string \| null` | ISO-8601 finish timestamp, or `null` while running. |
| `status` | `string` | `"running"` while active, or a terminal status string. |
| `requested_model` | `string \| null` | Model slug requested by the caller. |
| `source` | `"wrapper" \| "acp"` | Defaults to `"acp"` if `run_id` starts with `acp-` or contains `-acp-`, otherwise `"wrapper"`. |

---

### 3.2 `progress.jsonl` (`ProgressRecord`)

Append-only UTF-8 JSON Lines file tailed incrementally by `ProgressTailer` using byte offsets.
While a run is live (`alive === true`), any trailing line without a terminating `\n` is buffered in memory until completed on a subsequent poll tick so half-flushed writes are never dropped or misparsed.

Common fields on every JSON object:

| Field | Type | Description |
| --- | --- | --- |
| `seq` | `number` | Monotonically increasing 1-based sequence number. |
| `ts` | `string?` | ISO-8601 event timestamp. |
| `elapsed_s` | `number?` | Seconds elapsed since run start. |
| `kind` | `string` | Event discriminator (required; lines without `typeof kind === "string"` are skipped). |
| `line` | `string` | Human-readable single-line summary (optional `[agy MM:SS]` prefix is stripped automatically). |

Recognized `kind` values and kind-specific fields:

| `kind` | Timeline Category | Optional Fields & Behavior |
| --- | --- | --- |
| `start` | `system` (`Start`) | `model`, `cwd`, `origin_cwd`, `origin_chat_uri`, `origin_session_uri`, `origin_chat_id`, `conversation_id`. |
| `init` | `system` (`Init`) | `model`, `permission_mode`, `conversation_id`. |
| `thought` | `thinking` (`Thinking`) | `text`, `full_text` (expandable detail), `step_index`. |
| `plan` | `thinking` (`Plan`) | `text`, `step_index`. |
| `says` | `thinking` (`Thinking`/`Plan`) | `text`, `full_text` (lines starting with `Plan` or `计划` render under `Plan`). |
| `tool` | `tools` (`Read`/`Search`/`Tool`), or `thinking`, `tools` (`Plan`) | `tool` (tool name), `file` or `target` (clickable in Live Progress when file-like), `step_index`. Plan-like tools (`tool` containing `plan` or `Plan (x/y)`) belong to both `thinking` and `tools`. Consecutive identical `dedupeKey` items collapse into `×N`. |
| `file_write` | `tools` (`Edit`) | `tool`, `file` or `target` (clickable file link). |
| `tool_done` | `tools` (`Tool`) | `tool`. |
| `cmd_start` | `tools` (`Command`) | `cmd`, `tool`. |
| `cmd_done` | `tools` (`Command`) | `cmd`, `exit` (`number`), `duration_s` (`number`), `output_tail` (expandable). |
| `cmd_failed` | `errors`, `tools` (`Error`) | `cmd`, `exit` (`number`), `duration_s` (`number`), `output_tail` (increments error count). |
| `step_error` | `errors` (`Error`) | Increments error count. |
| `warning` | `errors` (`Critical`/`Warning`) | `code` (`string`). Actionable codes highlight in red; merged into `ParsedRun.warnings` if not already in `summary.json`. |
| `subagent_start` / `subagent_finish` | `tools` (`Subagent`/`Subagent done`) | Subagent lifecycle events. |
| `swarm_starting` / `swarm_start` / `swarm_status` / `swarm_finish` / `swarm` | `tools` (`Swarm`) | Multi-agent swarm events. |
| `workflow_start` / `workflow_finish` | `tools` (`Workflow`) | Workflow script events. |
| `command_result` | `tools` (`Slash cmd`) | `command` (slash command name without leading `/`). |
| `heartbeat` | *(Header status bar only)* | Never appended to the scrolling timeline. Updates header metrics: `steps`, `tool_steps`, `active` (`"thinking/responding"`, `"subagent"`, `"run_command"`, `"run_workflow"`, or tool name), and `tokens` (`{ total_tokens, input_tokens, output_tokens, thinking_tokens, cache_read_tokens }`). |
| `done` | `system` (`Done`), or `errors`, `system` (`Error` for non-`ok` statuses) | `status`, `duration_s`, `tool_steps`, `changes` (`{ added, modified, deleted, total }`). Non-`ok` statuses belong to both `errors` and `system`. Also used as fallback status if `summary.json` is not yet present. |

---

### 3.3 `summary.json` (`RunSummaryDoc`)

Written when the run finishes. Readers treat a valid JSON object in `summary.json` as the authoritative end-of-run record (`hasSummary: true`, `alive: false`). Writers should write `summary.json` atomically (write to temp file + rename) whenever possible.

```json
{
  "status": "ok_with_warning",
  "detail": null,
  "conversation_id": "00000000-0000-0000-0000-000000000001",
  "requested_model": "gemini-2.5-pro-xhigh",
  "model": "gemini-2.5-pro-high",
  "client_selected_model": "gemini-2.5-pro-high",
  "model_note": "downgraded on xhigh rejection",
  "warnings": [
    {
      "code": "MODEL_DOWNGRADE",
      "requested_model": "gemini-2.5-pro-xhigh",
      "fallback_model": "gemini-2.5-pro-high",
      "reason": "xhigh unavailable"
    }
  ],
  "cwd": "D:\\Projects\\target-repo",
  "origin_cwd": "D:\\Projects\\submitting-workspace",
  "duration_s": 84.3,
  "tool_steps": 11,
  "changes": {
    "counts": { "added": 1, "modified": 2, "deleted": 0, "total": 3 },
    "lines": { "added": 48, "deleted": 12 }
  },
  "run_dir": "C:\\...\\agy-run\\runs\\20261128-160000-a1b2c3"
}
```

> **Important:** `detail` is reserved for wrapper/CLI diagnostic text (for example quota or HTTP `429` messages). Never copy assistant response prose into `detail`—assistant prose belongs in `response.md` (and optional `response`).

---

### 3.4 `changes.json`, `_baseline_stage/`, and `baseline/`

#### Live in-progress diffing (`alive === true` before `changes.json` exists)
While a run is active in `cwd`, `AntigravityScmController` detects live edits on a 250 ms debounced `FileSystemWatcher` if either pre-run baseline source exists in `<run_dir>`:
1. `_baseline_manifest.json`: `{ "cwd": "...", "maxFiles": 10000, "maxFileBytes": 2097152, "files": { "<posix/rel/path>": { "sha256": "...", "size": 123, "isBinary": false, "oversized": false, "baselineRelPath": "_baseline_stage/<posix/rel/path>" } } }`
2. `_baseline_stage/<posix/rel/path>`: Raw pre-run copies of workspace files staged when the run starts.

#### Post-run `changes.json` (`ChangesDoc`)
When the run finishes, staged originals for modified and deleted files are moved into `baseline/<posix/rel/path>`, `_baseline_stage/` is removed, `changes.diff` is written, and `changes.json` records SHA-256 hashes before and after the run:

```json
{
  "run_id": "20261128-160000-a1b2c3",
  "run_dir": "C:\\...\\agy-run\\runs\\20261128-160000-a1b2c3",
  "cwd": "D:\\Projects\\target-repo",
  "captured_at": "2026-11-28T16:01:24.300Z",
  "snapshot_truncated": false,
  "snapshot_truncation_reason": null,
  "counts": { "added": 1, "modified": 1, "deleted": 1, "total": 3 },
  "lines": { "added": 30, "deleted": 14 },
  "added": [
    { "path": "src/newFile.ts", "after_sha256": "...", "after_size": 512, "is_binary": false, "oversized": false, "lines_added": 20 }
  ],
  "modified": [
    { "path": "src/existing.ts", "before_sha256": "...", "after_sha256": "...", "before_size": 400, "after_size": 480, "is_binary": false, "oversized": false, "baseline_path": "baseline/src/existing.ts", "lines_added": 10, "lines_deleted": 4 }
  ],
  "deleted": [
    { "path": "src/old.ts", "before_sha256": "...", "before_size": 210, "is_binary": false, "oversized": false, "baseline_path": "baseline/src/old.ts", "lines_deleted": 10 }
  ],
  "diff_file": "C:\\...\\changes.diff",
  "baseline_dir": "C:\\...\\baseline"
}
```

All `path` entries use forward-slash (`POSIX`) paths relative to `cwd`. `resolveBaselineFileOnDisk()` rejects any path containing `..` traversal segments and resolves QuickDiff virtual documents (`agy-baseline:/<relPath>?runDir=...&kind=...`) from explicit `baseline_path`, `baseline/<relPath>`, or `_baseline_stage/<relPath>`.

---

## 4. Run Status & Warning Codes

### 4.1 Status Resolution Order (`parseRunDirectory`)

1. **`summary.json` parsed cleanly** → `alive = false`, `status = summary.status || "ok"`.
2. **Process alive** (`pid`, `child_pid`, or `lock_file.pid` alive) → `alive = true`, `status = "running"`.
3. **`cancel.json` exists** → `alive = false`, `status = "cancelled"`.
4. **Transient lock / partial write** (`summary.json` or `run_meta.json` exists on disk but is empty, truncated JSON, or threw `EBUSY`/`EPERM`/`EACCES`) → `alive = false`, `status = "finalizing"` (non-final).
5. **`run_meta.json` has `finished_at`** → `alive = false`, `status = meta.status` (if not `"running"`), else terminal `done` event status from `progress.jsonl`, else `"finalizing"`.
6. **Dead process without `finished_at` or `summary.json`** → `meta.status` (if not `"running"`), else `done` event status from `progress.jsonl`, else `"stopped_without_summary"`.

During the **4-second finalize grace window** (`DEFAULT_FINALIZE_GRACE_MS = 4000`), `RunMonitorController` holds runs without a clean `summary.json` (and without `cancel.json`) in a settling queue while preserving the last known live snapshot across all views so Windows file-replace contention never causes false error toasts or UI flicker.

### 4.2 Terminal Status Values & Notification Severity

| Status | Severity | Meaning |
| --- | --- | --- |
| `ok` | `silent` (or `warning` if actionable warning present) | Completed normally. |
| `ok_with_warning` | `silent` or `warning` | Completed with warnings; only allowlisted actionable codes trigger a warning toast. |
| `cancelled` | `silent` | Cancelled by user or via `cancel.json`. |
| `timeout` | `error` | Timed out. |
| `error` | `error` | General execution failure. |
| `stream_error` | `error` | Event stream failure. |
| `no_output` | `error` | Runner exited without producing valid output. |
| `network_error` | `error` | Network or proxy failure. |
| `auth_required` | `error` | Authentication required. |
| `blocked` | `error` | Blocked by permissions or policy. |
| `xhigh_rejected` | `error` | Requested `xhigh` effort rejected without fallback. |
| `unsupported_slash_command` | `error` | Unsupported slash command. |
| `stopped_without_summary` | `error` | Process exited without writing `summary.json` after grace period. |

Additionally, if `summary.detail` or any warning's `code`/`detail`/`reason` matches `RESOURCE_EXHAUSTED`, `usage limit` (including `individual weekly usage limit`), `spending limit`, `quota exceeded`, `rate limit`, or HTTP `429`, finish severity escalates to `error` (`Quota or rate limit reached`).

### 4.3 Warning Codes

- **Actionable warning allowlist (`CRITICAL_WARNING_CODES` / `ACTIONABLE_WARNING_CODES`)** — highlighted in the status bar / Runs tree and emit a warning toast under `"problems"` mode:
  - `MODEL_DOWNGRADE`
  - `MODEL_DOWNGRADE_ACTIVE`
  - `MODEL_SELECTION_MISMATCH`
  - `CLIENT_MODEL_UNREPORTED`
  - `PERMISSION_MODE_MISMATCH`
  - `PERMISSION_MODE_UNREPORTED`
  - `SWARM_ISOLATED_WORKSPACE_KILLED`
- **Informational warning codes (`BENIGN_WARNING_CODES`)** — displayed in run details/tooltips, never trigger finish popups under `"problems"` mode:
  - `RESUME_DEFAULT_MODEL`, `UNRECOGNIZED_STREAM_EVENTS`, `SUBAGENT_ACTIONS_UNLISTED`, `PROXY_FALLBACK`, `MODEL_AUTO_UPGRADE`, `DMZ_PROBE_FAILED`, `DMZ_PROBE_ERROR`, `DMZ_PROBE_STALE`, `DMZ_DISABLED_NO_RETRY`, `PROBE_CLEANUP_UNVERIFIED`, `PROXY_STATE_UPDATE_FAILED`, `IDLE_CHECK_UNVERIFIED`, `GIT_SNAPSHOT_FAILED`, `GIT_DIFF_FAILED`, `WORKSPACE_SNAPSHOT_FAILED`, `WORKSPACE_DIFF_FAILED`, `LOCK_RELEASE_FAILED`, `CANCEL_WARNING` (plus any unknown future non-allowlisted informational code).

---

## 5. Workspace Ownership & `origin_cwd` Routing

Multiple VS Code windows watch the same `<runs_root>` directory simultaneously. To prevent foreign popups and status-bar noise:

- **Precedence (`parseRunDirectory`)**: `originCwd` is resolved from `summary.json` → `run_meta.json` → `progress.jsonl` (`""` when absent).
- **Owning window (`isRunOwnedByWorkspace`)** — controls **Live Progress auto-open**, **Status Bar activity**, **Runs view active badge**, and **Finish notifications**:
  1. Empty windows (`workspaceFolders.length === 0`) own **nothing**.
  2. When `origin_cwd` is a valid absolute path, a window owns the run iff `origin_cwd` equals or is strictly inside one of the window's `workspaceFolders` on a path-segment boundary (including `--scratch` runs whose `cwd` is `<run_dir>/workspace`).
  3. When `origin_cwd` is absent (legacy runs), ownership falls back to `cwd`, excluding scratch runs (`cwd` inside `run_dir`).
- **SCM relevance (`isRunRelevantToWorkspaceForScm`)** — controls **Antigravity Changes SCM auto-selection** and live `FileSystemWatcher` attachment:
  - True when the window owns the run (`origin_cwd`) **or** when `cwd` (non-scratch) is inside one of the window's `workspaceFolders`, so cross-repository delegations can still be diffed in a window opened on the target repository.

---

## 6. Cancellation & Verified Revert Contracts

### 6.1 Safe Cancellation (`cancel.json` + Process Identity Verification)

When the user clicks **Cancel Run** (`antigravity.cancelRun`):
1. On Windows, `queryWindowsProcessesByPid()` queries `Win32_Process` (`ProcessId`, `ParentProcessId`, `Name`, `CommandLine`, `CreationDate`).
2. `verifyRunProcessIdentity()` enables cancellation **only** if `summary.json` does not exist, `run_meta.json` has no `finished_at`, and either:
   - `meta.pid` is a live runner process whose creation time is within `[started_epoch - 60s, started_epoch + 120s]` and matches one of:
     - `node` / `node.exe` running `agy-bridge-runner.mjs`
     - `node` / `node.exe` running `agy-quota-cycle.mjs`
     - `python` running `agy_run.py`
     - `node` or `python` running the basename of an explicitly configured `antigravityBridge.runnerScriptPath`
   - **or** `meta.child_pid` is a live `agy` / `agy.exe` process whose `ParentProcessId === meta.pid` or creation time is `>= started_epoch - 60s`.
3. Before stopping the verified process tree, the extension atomically writes `cancel.json` (`tmp` + `rename`):
   ```json
   {
     "cancelled": true,
     "requested_at": "2026-11-28T18:30:00.000Z",
     "reason": "cancelled from VS Code Antigravity Bridge",
     "source": "vscode-extension"
   }
   ```
   All open VS Code windows see `cancel.json` and classify the run as `cancelled` (`silent`) rather than `stopped_without_summary`. The bundled runner also polls `cancel.json` every 500 ms for cooperative cancellation.

### 6.2 Verified Revert Contract (`Undo` / `Undo All`)

**Keep** is purely UI state stored in VS Code `globalState` (`antigravityBridge.acceptedFilesByRun`) and never touches disk files.
**Undo** executes **built-in pure-Node all-or-nothing SHA-256 verification** (`src/core/builtInRevert.ts`) by default when `antigravityBridge.runnerScriptPath` is empty—no Python or external script is required.

When `antigravityBridge.runnerScriptPath` is explicitly configured to a custom script, Antigravity Bridge invokes:

```text
<runtime> <runner_script> revert <run_dir> [--file <posix_rel_path> ...] --yes --json
```

Expected UTF-8 JSON on `stdout`:

```json
{
  "status": "ok",
  "run_id": "20261128-160000-a1b2c3",
  "reverted_count": 1,
  "reverted": [
    { "path": "src/existing.ts", "action": "restored_baseline", "from_kind": "modified" }
  ],
  "refused": []
}
```

If any requested file was modified on disk after the run finished (its current SHA-256 differs from `after_sha256` in `changes.json`, or a deleted file was recreated), the revert **must refuse** to overwrite user edits and return `"status": "refused"` with `refused: [{ "path": "...", "kind": "modified", "reason": "..." }]`.

---

## 7. Bundled Portable Runner & Custom Runner Checklist

### Bundled Runner (`skills/gemini/scripts/agy-bridge-runner.mjs`)

Antigravity Bridge bundles a zero-dependency cross-platform Node.js ESM runner supporting:
- `node agy-bridge-runner.mjs doctor [--cli-path <path>] [--runs-dir <dir>] [--json]`
- `node agy-bridge-runner.mjs run --cwd <dir> (--brief <text> | --brief-file <file>) [--origin-workspace <dir>] [--mode <plan|accept-edits|auto>] [--model <slug>] [--effort <lvl>] [--sandbox] [--scratch] [--json]`
- `node agy-bridge-runner.mjs revert <run_dir> [--file <posix_rel>]... --yes [--json]`

### Minimal Custom Runner Checklist

To integrate your own script:

1. Create `<runs_dir>/<run_id>/` and write `brief.md` + `run_meta.json` (`pid`, `cwd`, `origin_cwd`, `started_epoch`, `status: "running"`).
2. *(Optional, for live in-progress diffs)* Copy workspace files into `_baseline_stage/<rel_path>` (and optional `_baseline_manifest.json`) before launching the agent.
3. Stream newline-terminated JSON events (`start`, `thought`, `tool`, `file_write`, `cmd_start`, `cmd_done`, `heartbeat`, `done`) to `progress.jsonl`.
4. On completion, write `response.md`, move modified/deleted pre-images into `baseline/<rel_path>`, write `changes.json`, and atomically write `summary.json`.
5. Built-in SHA-256 Undo works automatically from `changes.json` and `baseline/`; optionally set `antigravityBridge.runnerScriptPath` if you prefer a custom `revert` CLI.
