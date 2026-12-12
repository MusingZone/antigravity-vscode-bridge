# Architecture & Design

**Antigravity Bridge (`MusingZone.antigravity-vscode-bridge`)** is an unofficial, zero-dependency VS Code extension built strictly on **100% Stable VS Code APIs** (`engines.vscode: "^1.100.0"`, no `enabledApiProposals`). It contributes the `/gemini` Agent Skill (`contributes.chatSkills`, VS Code ≥ 1.109), bundles a portable Node.js runner (`skills/gemini/scripts/agy-bridge-runner.mjs`) for local Google Antigravity CLI (`agy`) runs, monitors any run directory following the [Run Directory Protocol](RUN-DIRECTORY-PROTOCOL.md), and provides per-run Live Progress webviews, Activity Bar monitoring, Source Control QuickDiff review, built-in pure-Node SHA-256 Keep/Undo, and quiet workspace-scoped finish notifications with built-in English and Simplified Chinese l10n.

---

## High-Level Data Flow

```mermaid
flowchart LR
  subgraph Entry["Invocation"]
    SKILL["/gemini Agent Skill (contributes.chatSkills / exported)"]
    CMD["Antigravity: Run Task Command"]
  end

  subgraph Runner["Runner"]
    CLI["Bundled Node Runner (agy-bridge-runner.mjs) or Custom Runner"]
    AGY["External Local Antigravity CLI (agy)"]
  end

  subgraph FileSystem["File System"]
    META["run_meta.json / summary.json / cancel.json"]
    PROG["progress.jsonl / brief.md / response.md"]
    BASE["_baseline_stage/ -> baseline/ + changes.json"]
    MARK[".vscode-bridge-notified.json"]
  end

  subgraph Extension["Extension"]
    CORE["Pure Core (src/core/*.ts: paths, builtInRevert, revertRunner, runParser, workspaceOwnership, liveProgressModel, liveProgressRegistry, snapshot, notificationPolicy, notificationDedupe, skillExport, setupCheck, settings, l10n)"]
    MON["RunMonitorController (Runs TreeView + Status Bar + Output)"]
    PANEL["LiveProgressPanelController (Map<runId, WebviewPanel>)"]
    SCM["AntigravityScmController (SCM + QuickDiff + agy-baseline:)"]
  end

  SKILL --> CLI
  CMD --> CLI
  CLI --> AGY
  CLI --> META
  CLI --> PROG
  CLI --> BASE
  META --> CORE
  PROG --> CORE
  BASE --> CORE
  CORE --> MON
  CORE --> PANEL
  CORE --> SCM
  MON --> PANEL
  MON --> SCM
  MON <--> MARK
  SCM -->|"Undo / Undo All (Built-in SHA-256 or custom override)"| CORE
```

---

## Design Principles

1. **100% Stable VS Code APIs, zero runtime npm dependencies.**
   - Private VS Code extensions cannot enable allowlist-gated Proposed APIs (`chatSessionsProvider`, `chatParticipantAdditions`) on standard VS Code Stable installations without modifying `product.json`.
   - Antigravity Bridge achieves equivalent UX using `vscode.scm.createSourceControl`, `QuickDiffProvider`, `TextDocumentContentProvider` (`agy-baseline:`), `vscode.changes` multi-file diff, `TreeDataProvider` with badges/inline actions, `vscode.l10n.t`, and nonce-CSP `WebviewPanel`s—with `"dependencies"` completely empty.
2. **Strict `src/core/` vs. `src/` boundary for fast hermetic tests.**
   - Every nontrivial state machine, parser, path normalizer, ownership rule, tree-refresh planner, timeline aggregator, notification classifier, cross-window deduplicator, l10n formatter, and settings compatibility resolver lives in `src/core/*.ts` with **zero** `vscode` module imports.
   - `npm test` (`node scripts/test.js`, invoking `node --test` over compiled `out/test/unit/**/*.test.js` files) executes the full unit test suite in a few seconds under standard Node.js without launching an Electron Extension Host.
3. **Quiet multi-window isolation (`origin_cwd` routing).**
   - Every open VS Code window watches the shared runs folder, yet only the window owning the submitting workspace (`origin_cwd`, falling back to non-scratch `cwd` on legacy runs) auto-opens Live Progress panels, lights up the status bar, badges the Activity Bar, or shows finish notifications. Empty and unrelated windows stay silent.
4. **Resilience to Windows file-locking and partial writes.**
   - Concurrent readers and Python `os.replace` / non-atomic `write_text` calls on Windows can momentarily yield `EBUSY`/`EPERM` or truncated JSON. All JSON readers, JSONL tailers, directory scanners, and poll timers treat mid-write contention as a non-final `'finalizing'` state and preserve the last known live snapshot across a 4-second grace window.

---

## Repository Module Map

| Layer | File | Responsibility |
| --- | --- | --- |
| **Activation** | `src/extension.ts` | Binds `src/core/l10n.ts` to `vscode.l10n.t`, detects Editor vs. Agents Window (`agent-sessions.code-workspace`), registers `Antigravity Progress` OutputChannel, `agy-baseline:` content provider, SCM controller, Runs `TreeView`, Agents Window controller (when in Agents Window), all `antigravity.*` commands, config/workspace listeners, and outdated-host watcher. |
| **Agents Window Controller & UI** | `src/agentsWindowController.ts`, `src/agentsTaskView.ts`, `src/agentsTaskTerminal.ts` | Read-only per-window active-chat tracking (`state.vscdb` through a private snapshot + `agent-host.db` + Copilot `events.jsonl`), per-chat Live Progress `WebviewPanel` with multi-run switcher and working-set swap survival, and chat-following read-only `Antigravity Task` `Pseudoterminal`. |
| **Core: Agents Window & Association** | `src/core/agentsWindowDetection.ts`, `src/core/agentsChatState.ts`, `src/core/chatRunAssociation.ts`, `src/core/agentsTaskCoordinator.ts` | Stable Agents Window detection, lock-safe `state.vscdb` snapshots plus `{ readOnly: true }` `agent-host.db`/transcript readers (`node:sqlite`), zero-bleed 4-tier chat↔run association index (explicit metadata → transcript launch/brief evidence → per-chat scratch/session dir → strict 1-to-1 unambiguous live launch; never workspace alone), and active-chat/panel-lifecycle state machine. |
| **Task & Setup Commands** | `src/extensionCommands.ts` | Implements `Antigravity: Run Task with Antigravity CLI`, `Antigravity: Check Setup (Doctor)`, and `Antigravity: Export /gemini Skill for Agents Window & CLI` using safe Node spawning (never launching Electron GUI) and explicit user confirmation. |
| **Agent Skill & Runner** | `skills/gemini/SKILL.md`, `skills/gemini/scripts/agy-bridge-runner.mjs` | Contributed `/gemini` Agent Skill (`contributes.chatSkills`, `disable-model-invocation: true`) with co-located zero-dependency cross-platform Node.js runner (`doctor`, `run`, `revert`) so VS Code's Agent Host skill bundler includes the runner automatically. |
| **Runs Monitor** | `src/runMonitor.ts` | Polls watched run directories (1 s active / 5 s idle + `fs.watch` 250 ms debounce), manages 4 s finalize grace & live snapshot preservation, updates Status Bar (`AGY` text / `Antigravity Bridge` tooltips) and `TreeView` (readable statuses, tooltip-only warnings), verifies PIDs for `Cancel Run`, and dispatches finish notifications. |
| **Live Progress UI** | `src/liveProgressPanel.ts` | Manages `SingleLiveProgressPanel` instances (`WebviewPanel` with strict nonce CSP, localized strings, ARIA landmarks/toggles, theme `color-mix` tokens, high-contrast support), delta/snapshot postMessage updates, file-link click routing, and non-focus-stealing tab reuse (`getActiveViewColumn()`). |
| **SCM & QuickDiff** | `src/scmView.ts` | Implements `Antigravity Changes` Source Control provider (`Added`, `Modified`, `Deleted`), live in-progress diffing (`_baseline_stage/` + `_baseline_manifest.json`), post-run diffing (`baseline/` + `changes.json`), editor gutter QuickDiff, `vscode.changes` multi-diff, `globalState`-persisted Keep, and Undo via `revertRunner.ts` / `builtInRevert.ts`. |
| **Baseline URI** | `src/baselineProvider.ts` | Read-only `TextDocumentContentProvider` serving pre-run baseline file contents under the `agy-baseline:` URI scheme. |
| **Core: l10n & Settings** | `src/core/l10n.ts`, `src/core/settings.ts` | Zero-dependency `{0}` message translator bridged to `vscode.l10n.t` (with JSON bundle support for tests/screenshots) and backward-compatible `antigravityBridge.liveProgress.autoOpen` → `antigravity.liveProgress.autoOpen` resolution. |
| **Core: Protocol** | `src/core/runParser.ts` | Parses `run_meta.json`, `summary.json`, `progress.jsonl`, `changes.json`, `brief.md`, and `cancel.json`; implements byte-offset `ProgressTailer` with partial-line buffering and transient lock recovery. |
| **Core: Paths & Diagnostics** | `src/core/paths.ts`, `src/core/setupCheck.ts`, `src/core/skillExport.ts` | Expands `%ENV%` / `~`, resolves platform-native `runsDir`, locates `agy` CLI and standalone `node`, builds setup doctor reports, parses `SKILL.md` frontmatter, and exports standalone skills with overwrite protection. |
| **Core: Ownership** | `src/core/workspaceOwnership.ts` | Lexical cross-platform path normalization, segment-boundary containment checks, `--scratch` detection, `origin_cwd` window ownership, and SCM workspace relevance. |
| **Core: Timeline** | `src/core/liveProgressModel.ts` | Maps raw `ProgressRecord` events into localized timeline items (English default, Simplified Chinese via l10n), collapses consecutive duplicates (`×N`), extracts heartbeat metrics, and recovers 140-char wrapper-truncated file paths. |
| **Core: Panel Registry** | `src/core/liveProgressRegistry.ts` | `Map<runId, Panel>` registry enforcing one panel per `runId`, never overwriting running panels, and reusing the most recently finished panel on auto-open. |
| **Core: Tree Diff** | `src/core/runTreeState.ts` | Computes minimal TreeView refresh plans (`none` / element-scoped `items` / `root`) and extracts `ParsedRun` targets from command arguments. |
| **Core: Snapshots** | `src/core/snapshot.ts` | Scans workspaces, reads `_baseline_manifest.json` and `_baseline_stage/` for live in-progress diffs, and resolves baseline files safely without path traversal. |
| **Core: Revert & PID** | `src/core/builtInRevert.ts`, `src/core/revertRunner.ts` | Pure-Node all-or-nothing SHA-256 revert (plus optional custom external script override), post-run edit refusal diagnostics, `Win32_Process` inspection, runner/child PID + creation-time verification, and process-tree termination. |
| **Core: Notifications** | `src/core/notificationPolicy.ts` | Classifies run finishes (`silent` / `warning` / `error`), enforces actionable warning allowlists, detects startup backlog & fast post-activation runs, and coalesces concurrent toasts/flashes. |
| **Core: Toast Dedupe** | `src/core/notificationDedupe.ts` | Three-tier toast deduplication across poll ticks (memory), window reloads (`globalState` LRU), and concurrent windows (`O_CREAT | O_EXCL` `.vscode-bridge-notified.json`). |
| **Core: File Opener** | `src/core/fileOpenStrategy.ts` | Routes Markdown/previewable files through `vscode.open` (honoring `workbench.editorAssociations`) with automatic fallback to `openTextDocument`. |
| **Core: Host Version** | `src/core/extensionVersionCheck.ts` | Compares loaded extension version against VS Code's `extensions.json` to display a non-modal status-bar reload hint when a newer VSIX is installed. |

---

## Key Subsystem Mechanics

### 1. Element-Scoped TreeView Refresh (`runTreeState.ts`)
In VS Code's `ExtHostTreeView`, firing a root-level `onDidChangeTreeData.fire(undefined)` clears `_elements` and rebuilds inline action bars (`actionBar.clear()`), which swallows mouse clicks on inline buttons if fired every second while a run is active.
`buildRunTreeFingerprint()` deliberately omits ticking `elapsedSeconds` on live rows (live clocks tick in the Status Bar and Live Progress panel instead), fires **zero** events when visible fields are unchanged, and uses element-scoped `fire(node)` updates whenever an existing row's activity or change count updates.

### 2. Non-Intrusive Live Progress Panel Reuse (`liveProgressRegistry.ts` + `liveProgressPanel.ts`)
- Manual **Show Live Progress** opens or focuses the panel bound to that `runId` (`Map<runId, SingleLiveProgressPanel>`).
- Automatic opening (`antigravityBridge.liveProgress.autoOpen = true`, with fallback to deprecated `antigravity.liveProgress.autoOpen`) triggers only for newly started runs owned by the window (`preserveFocus: true`).
- If an open panel in the window already finished, `choosePanelToReuse()` rebinds the most recently finished panel in place to prevent tab sprawl—**never** replacing a still-running panel, and **never** calling `reveal()` when the reused panel is hidden behind the user's active code, Settings UI, Notebook, or Webview tab (`getActiveViewColumn()`).
- When a run finishes, both the extension-side `tickTimer` and the webview's `setInterval` clock stop immediately.

### 3. Live & Post-Run Baseline Diffing (`snapshot.ts` + `scmView.ts` + `baselineProvider.ts`)
- While a run is live, `AntigravityScmController` watches `cwd` (250 ms debounce) and diffs against `_baseline_manifest.json` or pre-staged copies in `_baseline_stage/`.
- Once `changes.json` and `baseline/` are written on completion, the live watcher is disposed and `AntigravityBaselineContentProvider` serves pre-run file contents under the `agy-baseline:` URI scheme for editor QuickDiff gutters and `vscode.changes` multi-file review.

### 4. VS Code Agents Window Per-Chat Task Experience (`agentsWindowController.ts` + `src/core/agents*`)
- Declares `"capabilities": { "agentsWindow": { "supported": true } }` in `package.json` using **100% Stable VS Code APIs** (no `enabledApiProposals`).
- Because VS Code 1.147's Agents Window omits the Activity Bar and Status Bar and disables custom extension views/containers, Antigravity Bridge surfaces discoverable entry points through stable menus that render in Agents Window (`chat/input/status`, `view/title` on built-in Sessions/Changes/Terminal/Output views, and Command Palette), opening a per-chat Live Progress `WebviewPanel` beside the chat and an optional chat-following read-only `Pseudoterminal` (`Antigravity Task`).
- **Chat↔run isolation:** Runs are associated strictly by explicit origin metadata (`origin_chat_uri`/`origin_session_uri`/`origin_chat_id`), causal transcript launch evidence (`--run-id`, launch stdout, `--brief-file`, `--brief` SHA-256), per-chat scratch/session-state folders, or a strict 1-to-1 unambiguous active launch—never by workspace folder alone. Unrelated chats show a clean empty state and cannot display or cancel another chat's run.
- **Known VS Code API limitation:** VS Code does not yet expose a stable extension API for the active Agents Window chat (`vscode.chat.activeChatPanelSessionResource` is proposed-only). The extension reads only this window's own `workspaceStorage/<hash>/state.vscdb`, copying it to a private snapshot before SQLite opens that copy so the extension never acquires a lock on VS Code's rollback-journal database; `globalStorage/agent-host.db` remains directly read-only because it uses WAL mode. Switching between existing chats updates `agentSessions.recencyHistory` within ~100 ms; switching from an existing chat to an unsent **New Chat targeting the exact same workspace folder** is detected immediately when clicking the New Chat composer button or when `agentSessions.gridState` flushes (or immediately on sending the first message), while switching to a New Chat in a different or empty workspace is detected immediately via workspace-folder mismatch.

---

## Finish Notification Policy

To eliminate multi-window notification fatigue, finish alerts enforce five layers of protection (`src/core/notificationPolicy.ts` & `src/core/notificationDedupe.ts`):

1. **Owning-window scoping:** Empty windows and unrelated workspace windows emit **zero** toasts and **zero** status-bar flashes—even under `"always"` mode.
2. **Severity classification (default `"problems"` mode):**
   - **Silent (`silent` → 8 s status-bar flash `$(check) AGY done: <title>`, no popup):** `ok`, `cancelled` (including `cancel.json` or extension **Cancel Run**), and `ok_with_warning` carrying only informational warnings (`RESUME_DEFAULT_MODEL`, `UNRECOGNIZED_STREAM_EVENTS`, `SUBAGENT_ACTIONS_UNLISTED`, `PROXY_FALLBACK`, `MODEL_AUTO_UPGRADE`, `DMZ_*`, snapshot/diff/lock diagnostics, etc.). Assistant response prose (such as a `"REJECT"` code-review verdict) is never treated as a run failure.
   - **Actionable warnings (`warning` → warning toast):** explicit 7-code allowlist:
     - `MODEL_DOWNGRADE`
     - `MODEL_DOWNGRADE_ACTIVE`
     - `MODEL_SELECTION_MISMATCH`
     - `CLIENT_MODEL_UNREPORTED`
     - `PERMISSION_MODE_MISMATCH`
     - `PERMISSION_MODE_UNREPORTED`
     - `SWARM_ISOLATED_WORKSPACE_KILLED`
   - **Errors (`error` → error toast):** `error`, `timeout`, `stream_error`, `no_output`, `network_error`, `auth_required`, `blocked`, `xhigh_rejected`, `unsupported_slash_command`, `stopped_without_summary`, unknown non-`ok` statuses, or quota / rate-limit indicators (`RESOURCE_EXHAUSTED`, `weekly usage limit`, `spending limit`, `quota exceeded`, `rate limit`, HTTP `429`) in `summary.detail` or warnings.
3. **4-second settle grace window:** Transient Windows file locks (`EBUSY`/`EPERM`) or mid-write `summary.json` / `run_meta.json` updates stay in a non-final `'finalizing'` state while all views retain the last known live snapshot, eliminating false `stopped_without_summary` popups.
4. **3-tier persistent deduplication & startup suppression:** Each `runId` can toast at most **once** across poll ticks (in-memory set), window reloads (`globalState` 300-entry LRU), and overlapping VS Code windows (atomic `O_CREAT | O_EXCL` `.vscode-bridge-notified.json` marker). Runs already finished before window activation never replay popups, while post-activation fast failures (`< 250 ms`, detected via `isPostActivationRun`) are still captured.
5. **1.5-second toast coalescing:** Multiple problem runs finishing together coalesce into a single combined notification instead of stacking popups. Every decision is logged to the `Antigravity Progress` Output Channel (`[Notify] ...`).
