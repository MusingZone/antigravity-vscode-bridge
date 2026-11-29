# Antigravity Bridge — Live Progress & Diff Review for Background AI Runs

[![CI](https://github.com/MusingZone/antigravity-vscode-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MusingZone/antigravity-vscode-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/MusingZone/antigravity-vscode-bridge?include_prereleases)](https://github.com/MusingZone/antigravity-vscode-bridge/releases)
[![VS Code](https://img.shields.io/badge/VS%20Code-%E2%89%A51.100.0-007ACC)](https://code.visualstudio.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**English** | [简体中文](README.zh-CN.md)

**Watch background AI coding runs live and review every edit before you keep it.** Antigravity Bridge (`local.antigravity-bridge`) is an **unofficial** VS Code companion that watches local run directories written by an external Antigravity CLI runner (or any custom runner implementing the [Run Directory Protocol](docs/RUN-DIRECTORY-PROTOCOL.md)), giving you per-run **Live Progress** panels, an Activity Bar **Runs** monitor, inline **Source Control QuickDiff** gutters, SHA-256-verified **Keep / Undo** review, and quiet workspace-scoped finish notifications—using **100% Stable VS Code APIs**, zero runtime npm dependencies, and built-in English & Simplified Chinese localization.

- **Zero focus stealing:** Auto-opened Live Progress panels open beside your active editor without stealing focus or switching tabs, reusing finished panels automatically while leaving active runs untouched.
- **Live & post-run diff review:** Track Added, Modified, and Deleted files while a run is executing and after completion with inline editor gutter diffs, multi-file diff review, non-destructive Keep, and SHA-256-verified Undo.
- **Quiet across multiple windows:** Only the VS Code window that submitted a run auto-opens panels, shows status-bar activity, or emits finish alerts; routine completions stay silent while errors and actionable warnings deduplicate and coalesce.

> **Important — external runner required:** This extension is a monitoring and review companion and **does not bundle a CLI runner** (`agy_run.py` is not included). Without a compatible runner writing to the watched runs directory, the **Runs** view stays empty. See [docs/RUN-DIRECTORY-PROTOCOL.md](docs/RUN-DIRECTORY-PROTOCOL.md) to integrate your own runner. Unofficial project—not affiliated with or endorsed by Google or Microsoft. Screenshots below are rendered from the real Live Progress webview with synthetic demo data ([`scripts/screenshots.js`](scripts/screenshots.js)).

| Live Progress (Active Run) | Completed Run & Warning Banner |
| :---: | :---: |
| <picture><img src="docs/images/live-progress-running.png" alt="Live Progress panel showing an active run with tool timeline, clickable file links, and heartbeat bar" width="420"></picture> | <picture><img src="docs/images/live-progress-done.png" alt="Live Progress panel showing a completed run with model downgrade warning banner and summary actions" width="420"></picture> |

## Quick start

1. **Install the VSIX:** Download `antigravity-bridge-<version>.vsix` from [Releases](https://github.com/MusingZone/antigravity-vscode-bridge/releases) (or build locally below) and run:
   ```bash
   code --install-extension antigravity-bridge-<version>.vsix
   ```
   Reload VS Code (**Developer: Reload Window**) to activate the extension.
2. **Prepare a runner:** Point your existing `agy_run.py` wrapper at `%LOCALAPPDATA%\agy-run\runs` (or configure `antigravityBridge.runsDir`), or implement a minimal runner following [docs/RUN-DIRECTORY-PROTOCOL.md](docs/RUN-DIRECTORY-PROTOCOL.md).
3. **Open Antigravity in the Activity Bar:** Click the **Antigravity** bridge icon in the Activity Bar to inspect **Runs**, open **Live Progress**, and review edits in **Source Control → Antigravity Changes**.

## UI Surfaces

| Surface | Location | What it shows |
| --- | --- | --- |
| **Live Progress Panel** | Editor side column | Task title, status badge (`Running`, `Done`, `Done · warnings`, `Failed`, `Cancelled`), model & requested-model note, live elapsed clock, step/tool/token/change pills, clickable file paths, `×N` duplicate collapsing, category filters (`All` / `Tools` / `Thinking` / `Errors / Warnings`), `Auto-scroll: On` toggle, and quick actions (`Task Brief`, `Response`, `Review Changes`, `Run Folder`, `Cancel`). |
| **Runs Monitor** | Activity Bar → **Antigravity** → **Runs** | 40 most recent runs sorted newest-first with readable status text, active/unreviewed badge, inline actions (`Show Live Progress`, `Review Run Changes`, `Open Task Brief`, verified `Cancel Run`), hover tooltips with full warning codes, and expandable artifact/warning nodes. |
| **Antigravity Changes** | Activity Bar → **Source Control** → **Antigravity Changes** | `Modified`, `Added`, and `Deleted` resource groups, inline editor QuickDiff gutters, single-file and multi-file diff review, **Keep File Changes / Keep All Changes**, and SHA-256-verified **Undo File Changes / Undo All Changes**. |
| **Status Bar (`AGY`)** | Bottom-left Status Bar | Owning window only: live spinner + elapsed clock + active tool while running, `AGY: N changes` when idle, 8 s non-modal completion flash, and non-modal reload hint when a newer VSIX is installed; tooltips show full **Antigravity Bridge** details. |

## Finish Notifications

By default (`antigravityBridge.notifications.onRunFinished = "problems"`), only the owning window alerts you: routine completions and cancellations flash briefly in the status bar, while hard failures and actionable warnings (such as model downgrades or permission-mode mismatches) emit a single deduplicated, coalesced toast across windows and reloads. See [docs/ARCHITECTURE.md#finish-notification-policy](docs/ARCHITECTURE.md#finish-notification-policy) for the 5-layer protection design and full warning-code classification.

## Installation (VSIX)

Because `"publisher"` is kept as `"local"` (`local.antigravity-bridge`) for side-loaded stability, install from a GitHub Release `.vsix` or build locally from source:

### Option 1: Install from GitHub Releases

Download `antigravity-bridge-<version>.vsix` from [Releases](https://github.com/MusingZone/antigravity-vscode-bridge/releases) and run:

```bash
code --install-extension antigravity-bridge-<version>.vsix
```

### Option 2: Build and package from source

Requirements: **Node.js 22 LTS+** and **VS Code ≥ 1.100.0**.

```bash
git clone https://github.com/MusingZone/antigravity-vscode-bridge.git
cd antigravity-vscode-bridge
npm ci
npm test
npm run package
code --install-extension dist/antigravity-bridge-<version>.vsix
```

After upgrading while VS Code windows are already open, run **Developer: Reload Window** (or click the non-modal `$(sync) AGY <old>→<new>` item in the bottom-left status bar).

## Keep vs. Undo Safety Semantics

| Action | Behavior & Safety Boundary |
| --- | --- |
| **Keep File Changes / Keep All Changes** | Marks the file (or all files in the selected run) as reviewed in VS Code `globalState` (up to 100 recent runs), removing it from **Antigravity Changes** and hiding baseline gutter decorations. **Never modifies files on disk.** Reversible anytime via **Antigravity: Show Kept Files Again**. |
| **Undo File Changes / Undo All Changes** | Invokes `<python> <runnerScriptPath> revert <run_dir> [--file <path>] --yes --json` to restore pre-run baseline contents (or remove newly added files). **Strict SHA-256 guard:** refuses to overwrite any file modified on disk after the run ended and offers a one-click **Open Diff** button instead. Disabled while a run is still active. |

## Configuration

| Setting | Type | Default | Scope | Description |
| --- | --- | --- | --- | --- |
| `antigravityBridge.liveProgress.autoOpen` | `boolean` | `true` | `application` | Automatically open a Live Progress panel beside the active editor when a new run starts in this window's workspace (never steals focus or switches active tabs). Falls back to deprecated `antigravity.liveProgress.autoOpen` if unset. |
| `antigravityBridge.runsDir` | `string` | `""` | `machine` | Runs directory watched by Antigravity Changes and the Runs monitor. Leave empty to use `%LOCALAPPDATA%\agy-run\runs` (supports `%ENV%` and `~`). |
| `antigravityBridge.runnerScriptPath` | `string` | `""` | `machine` | Path to `agy_run.py` (or a compatible revert script implementing the Run Directory Protocol) for SHA-256-verified Undo. Required to run Undo actions. |
| `antigravityBridge.notifications.onRunFinished` | `"problems" \| "always" \| "never"` | `"problems"` | `application` | Controls run-finished notifications in the owning window (startup backlog suppressed; legacy booleans map `true` to `problems` and `false` to `never`). |

## Commands

Open the Command Palette (`Ctrl+Shift+P` / `⌘⇧P`) and type `Antigravity`:

| Command | Description |
| --- | --- |
| **Antigravity: Show Live Progress** | Open or focus the per-run Live Progress panel |
| **Antigravity: Focus Runs Monitor** | Refresh and focus the Activity Bar **Runs** view |
| **Antigravity: Refresh Runs** | Immediately rescan run directories and SCM state |
| **Antigravity: Review All Changes** | Open all unreviewed edits in VS Code's multi-file diff editor |
| **Antigravity: Review Run Changes** | Select a specific run in Source Control and open its multi-file diff |
| **Antigravity: Show Changes in Source Control** | Load a specific run's changes into **Antigravity Changes** |
| **Antigravity: Open Diff Against Baseline** | Compare a single file against its pre-run baseline snapshot |
| **Antigravity: Open File** | Open the current workspace file (honoring `workbench.editorAssociations`) |
| **Antigravity: Keep File Changes** / **Keep All Changes** | Mark a single file or all changes as reviewed without touching disk |
| **Antigravity: Undo File Changes** / **Undo All Changes** | Revert a single file or the entire run via SHA-256-verified runner `revert` |
| **Antigravity: Show Kept Files Again** | Re-display files previously marked Keep for the current run |
| **Antigravity: Open Task Brief** / **Open Run Response** | Open `brief-full.md` / `brief.md` or `response.md` respecting Markdown preview associations |
| **Antigravity: Open Run Folder** | Reveal the run directory in the OS file manager |
| **Antigravity: Show Output** | Show the `Antigravity Progress` Output Channel |
| **Antigravity: Cancel Run** | Write `cancel.json` and stop a live run after verifying PID & start-time ownership |

<details>
<summary><b>Command IDs (for custom keybindings)</b></summary>

`antigravity.showLiveProgress`, `antigravity.focusMonitor`, `antigravity.refreshRuns`, `antigravity.openAllChanges`, `antigravity.openRunChanges`, `antigravity.selectRunChanges`, `antigravity.openFileDiff`, `antigravity.openChangedFile`, `antigravity.keepFile`, `antigravity.keepAll`, `antigravity.undoFile`, `antigravity.undoAll`, `antigravity.restoreDismissedChanges`, `antigravity.openBrief`, `antigravity.openResponse`, `antigravity.openRunDir`, `antigravity.showOutput`, `antigravity.cancelRun`.

</details>

## Limitations & Known Boundaries

- **External runner required for task execution & Undo:** Antigravity Bridge is a monitoring and review companion. Launching tasks requires an external runner writing to `runsDir`, and **Undo** requires `agy_run.py` (or a compatible `revert` script configured in `antigravityBridge.runnerScriptPath`).
- **Windows-specific process verification for `Cancel Run`:** Process-ownership verification inspects `Win32_Process` on Windows before enabling **Cancel Run**. On macOS/Linux, monitoring, Live Progress, and SCM diff review work normally, while PID-verified cancellation stays disabled.
- **Default runs path convention:** When `antigravityBridge.runsDir` is empty, the default path resolves `%LOCALAPPDATA%\agy-run\runs` (or `~/AppData/Local/agy-run/runs`). On macOS or Linux, set `antigravityBridge.runsDir` explicitly (for example `~/.local/state/agy-run/runs`).
- **Trusted local workspaces only:** Disabled in Untrusted Workspaces and Virtual Workspaces by design.

## Documentation

- [docs/RUN-DIRECTORY-PROTOCOL.md](docs/RUN-DIRECTORY-PROTOCOL.md) — File schemas, event types, status/warning codes, `origin_cwd` routing, and `revert` CLI contract.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Module map, data-flow diagram, panel registry, TreeView diffing, and finish notification policy.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Local build, hermetic unit tests (`npm test`), and coding guidelines.
- [SECURITY.md](SECURITY.md) — Workspace trust, nonce CSP, SHA-256 revert guard, and PID verification boundaries.
- [RELEASING.md](RELEASING.md) & [CHANGELOG.md](CHANGELOG.md) — Maintainer release checklist and version history.

## License

[MIT](LICENSE) © 2026 MusingZone.
