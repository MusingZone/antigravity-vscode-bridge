# Antigravity Bridge — Live Progress, Diff Review & `/gemini` Skill for Antigravity CLI

[![CI](https://github.com/MusingZone/antigravity-vscode-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MusingZone/antigravity-vscode-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/MusingZone/antigravity-vscode-bridge?include_prereleases)](https://github.com/MusingZone/antigravity-vscode-bridge/releases)
[![VS Code](https://img.shields.io/badge/VS%20Code-%E2%89%A51.100.0-007ACC)](https://code.visualstudio.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**English** | [简体中文](README.zh-CN.md)

**Launch or monitor background Antigravity CLI runs and review every file edit before you keep it.** Antigravity Bridge (`local.antigravity-bridge`) is an **unofficial** VS Code companion built on **100% Stable VS Code APIs** with zero runtime npm dependencies and built-in English & Simplified Chinese localization. It includes a contributed **`/gemini` Agent Skill**, a **bundled portable Node.js runner**, **built-in pure-Node SHA-256-verified Keep/Undo** (no Python required), per-run **Live Progress** panels, an Activity Bar **Runs** monitor, inline **Source Control QuickDiff** gutters, and quiet workspace-scoped finish notifications.

- **Clean `/gemini` chat invocation (no `@Gem` file-suggestion collision):** Contributes a standard Agent Skill (`contributes.chatSkills`) so typing `/gem` completes cleanly to `/gemini` in VS Code Editor Chat (≥ 1.109), avoiding `@` file/attachment fuzzy suggestions in the Copilot Agent Host harness.
- **Self-contained out of the box:** Bundles a zero-dependency Node.js runner (`skills/gemini/scripts/agy-bridge-runner.mjs`) and pure-Node SHA-256 Undo. You only need your own external Google Antigravity CLI (`agy`) installation and sign-in to run tasks—no hidden personal skills, Python scripts, or enterprise accounts required. Any custom runner implementing the [Run Directory Protocol](docs/RUN-DIRECTORY-PROTOCOL.md) also works seamlessly.
- **Zero focus stealing & multi-window quietness:** Live Progress panels open beside your active editor without stealing focus or switching tabs, reusing finished panels in place; only the submitting window shows status-bar activity or finish alerts, while routine completions stay non-modal.

> **Prerequisite — external Antigravity CLI (`agy`) for task execution:** Antigravity Bridge does **not** bundle Google's `agy` CLI binary or substitute another model. Monitoring, Live Progress, diff review, and built-in SHA-256 Undo work immediately on any protocol-compliant run folder; running tasks via `/gemini` or **Antigravity: Run Task with Antigravity CLI** requires your local `agy` CLI installed and signed in (run **Antigravity: Check Setup (Doctor)** to verify). Unofficial project—not affiliated with or endorsed by Google or Microsoft. Screenshots below are rendered from the real Live Progress webview with synthetic demo data ([`scripts/screenshots.js`](scripts/screenshots.js)).

| Live Progress (Active Run) | Completed Run & Warning Banner |
| :---: | :---: |
| <picture><img src="docs/images/live-progress-running.png" alt="Live Progress panel showing an active run with tool timeline, clickable file links, and heartbeat bar" width="420"></picture> | <picture><img src="docs/images/live-progress-done.png" alt="Live Progress panel showing a completed run with model downgrade warning banner and summary actions" width="420"></picture> |

## Quick start

1. **Install the VSIX:** Download `antigravity-bridge-<version>.vsix` from [Releases](https://github.com/MusingZone/antigravity-vscode-bridge/releases) (or build locally below) and run:
   ```bash
   code --install-extension antigravity-bridge-<version>.vsix
   ```
   Reload VS Code (**Developer: Reload Window**) to activate the extension.
2. **Verify your local setup:** Open the Command Palette (`Ctrl+Shift+P` / `⌘⇧P`) and run **Antigravity: Check Setup (Doctor)**. If `agy` is installed outside your `PATH` and standard user directories, set `antigravityBridge.cliPath` for VS Code commands and set the `AGY_EXE` environment variable (or add `agy` to `PATH`) so `/gemini` shell runs find it too.
3. **Start a task (three supported ways):**
   - **In VS Code Editor Chat (≥ 1.109):** Type `/gemini <your task>` (type `/gem` to autocomplete cleanly without triggering `@` file suggestions).
   - **In VS Code Agents window or terminal GitHub Copilot CLI:** Run **Antigravity: Export /gemini Skill for Agents Window & CLI…** once to export `SKILL.md` + the portable runner to `~/.copilot/skills/gemini/` or `.github/skills/gemini/`, then type `/gemini <your task>`.
   - **Without Copilot Chat (any VS Code ≥ 1.100):** Run **Antigravity: Run Task with Antigravity CLI…** from the Command Palette or the **Antigravity → Runs** view.
4. **Monitor & review edits:** Watch the **Live Progress** panel beside your editor, then inspect diffs and click **Keep** or **Undo** in **Source Control → Antigravity Changes**.

## Supported Chat & Execution Surfaces

Why `/gemini` instead of `@Gemini`? In current VS Code Chat running the **Copilot harness / Agent Host** (`copilotcli`), legacy `contributes.chatParticipants` (`@participant`) is deprecated and unsupported (VS Code flags extension chat participants for replacement with supported customizations), and Agent Host harnesses do not load `*.prompt.md` prompt files. Typing `@Gem` therefore invokes `@` file/attachment fuzzy matching and highlights an unrelated file. Standard **Agent Skills (`contributes.chatSkills`)** use the `/` slash menu and work across modern VS Code surfaces without colliding with `@` mentions.

| Surface | Invocation | Supported | Requirements & Notes |
| --- | --- | :---: | --- |
| **VS Code Editor Chat (Copilot harness / Agent Host, ≥ 1.109)** | `/gemini <task>` | Yes | Built-in via `contributes.chatSkills` (`disable-model-invocation: true`, explicit `/gemini` only). Typing `/gem` completes cleanly; `@Gem` is **not** supported by VS Code's public API in this harness. |
| **VS Code Editor Chat (Legacy Local harness, ≥ 1.109)** | `/gemini <task>` | Yes | Supported via `contributes.chatSkills`. Legacy `@participant` is intentionally not contributed because it is unsupported in Copilot harness and deprecated. |
| **VS Code Agents / Sessions Window** | `/gemini <task>` | Via Export | The Agents window restricts third-party extensions via VS Code's built-in extension allowlist. Run **Antigravity: Export /gemini Skill…** once to install into `~/.copilot/skills/gemini/` or `.github/skills/gemini/`. |
| **Terminal GitHub Copilot CLI (`copilot`)** | `/gemini <task>` | Via Export | Loads Agent Skills from `~/.copilot/skills/gemini/` or `.github/skills/gemini/` after running **Antigravity: Export /gemini Skill…**. (`@` is reserved for file mentions in Copilot CLI.) |
| **VS Code Command Palette / Runs View (no Copilot required)** | **Antigravity: Run Task…** | Yes (≥ 1.100) | Prompts for workspace, task brief, and permission mode (`plan`, `accept-edits`, or `agy` default), then launches the bundled runner directly. |
| **External / Custom Runners** | Run Directory Protocol | Yes (≥ 1.100) | Any wrapper writing `<runsDir>/<run_id>/` per [docs/RUN-DIRECTORY-PROTOCOL.md](docs/RUN-DIRECTORY-PROTOCOL.md) gets full Live Progress, SCM QuickDiff, and built-in SHA-256 Undo. |

> **No silent model fallback:** Both `/gemini` and **Antigravity: Run Task with Antigravity CLI** verify `agy` first and fail explicitly (`AGY_CLI_NOT_FOUND` / `auth_required` / `blocked`) rather than silently completing work in Copilot's model or bypassing permission checks (`--dangerously-skip-permissions` is never passed automatically).

## UI Surfaces

| Surface | Location | What it shows |
| --- | --- | --- |
| **Live Progress Panel** | Editor side column | Task title, status badge (`Running`, `Done`, `Done · warnings`, `Failed`, `Cancelled`), model & requested-model note, live elapsed clock, step/tool/token/change pills, clickable file paths, `×N` duplicate collapsing, category filters (`All` / `Tools` / `Thinking` / `Errors / Warnings`), `Auto-scroll: On` toggle, and quick actions (`Task Brief`, `Response`, `Review Changes`, `Run Folder`, `Cancel`). |
| **Runs Monitor** | Activity Bar → **Antigravity** → **Runs** | 40 most recent runs sorted newest-first with readable status text, active/unreviewed badge, toolbar `Run Task` + setup/export menu, inline actions (`Show Live Progress`, `Review Run Changes`, `Open Task Brief`, verified `Cancel Run`), hover tooltips with full warning codes, and expandable artifact/warning nodes. |
| **Antigravity Changes** | Activity Bar → **Source Control** → **Antigravity Changes** | `Modified`, `Added`, and `Deleted` resource groups, inline editor QuickDiff gutters, single-file and multi-file diff review, **Keep File Changes / Keep All Changes**, and built-in SHA-256-verified **Undo File Changes / Undo All Changes**. |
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

Requirements: **Node.js 22 LTS+** and **VS Code ≥ 1.100.0** (VS Code **≥ 1.109.0** for built-in `/gemini` Agent Skill discovery).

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
| **Undo File Changes / Undo All Changes** | Runs **built-in pure-Node all-or-nothing SHA-256 verification** against `changes.json` and `baseline/` by default (no Python or external script needed), or delegates to `antigravityBridge.runnerScriptPath` when explicitly configured. Refuses to overwrite any file modified or recreated on disk after the run ended, rejects symlinks and path traversal, and offers a one-click **Open Diff** button instead. Disabled while a run is still active. |

## Configuration

| Setting | Type | Default | Scope | Description |
| --- | --- | --- | --- | --- |
| `antigravityBridge.cliPath` | `string` | `""` | `machine` | Optional path to the external Google Antigravity CLI (`agy` / `agy.exe`) for VS Code commands (`Run Task` / `Check Setup`). Leave empty to auto-detect from `AGY_EXE`, `PATH`, or standard user install locations. Shell `/gemini` runs use `AGY_EXE`, `PATH`, standard locations, or `--cli-path`. |
| `antigravityBridge.defaultModel` | `string` | `""` | `application` | Optional model slug passed to `agy --model` when launching tasks via **Antigravity: Run Task with Antigravity CLI**. Leave empty to use your local `agy` CLI default. |
| `antigravityBridge.liveProgress.autoOpen` | `boolean` | `true` | `application` | Automatically open a Live Progress panel beside the active editor when a new run starts in this window's workspace (never steals focus or switches active tabs). Falls back to deprecated `antigravity.liveProgress.autoOpen` if unset. |
| `antigravityBridge.runsDir` | `string` | `""` | `machine` | Runs directory watched by Antigravity Changes and the Runs monitor. Leave empty to use `AGY_RUN_RUNS_DIR` (if set) or the platform default (`%LOCALAPPDATA%\agy-run\runs` on Windows, `~/Library/Application Support/agy-run/runs` on macOS, `${XDG_STATE_HOME:-~/.local/state}/agy-run/runs` on Linux). Supports `%ENV%` and `~`. |
| `antigravityBridge.runnerScriptPath` | `string` | `""` | `machine` | Optional override path to a custom `revert` script (`revert <run_dir> [--file ...] --yes --json`). Leave empty to use Antigravity Bridge's built-in pure-Node SHA-256 Undo. |
| `antigravityBridge.notifications.onRunFinished` | `"problems" \| "always" \| "never"` | `"problems"` | `application` | Controls run-finished notifications in the owning window (startup backlog suppressed; legacy booleans map `true` to `problems` and `false` to `never`). |

## Commands

Open the Command Palette (`Ctrl+Shift+P` / `⌘⇧P`) and type `Antigravity`:

| Command | Description |
| --- | --- |
| **Antigravity: Run Task with Antigravity CLI…** | Prompt for workspace, brief, and permission mode, then launch local `agy` via the bundled portable runner |
| **Antigravity: Check Setup (Doctor)** | Verify `agy` CLI detection/version, watched `runsDir`, Undo mode, and `/gemini` skill status |
| **Antigravity: Export /gemini Skill for Agents Window & CLI…** | Export standalone `SKILL.md` + portable runner to `~/.copilot/skills/gemini/` or `.github/skills/gemini/` (with overwrite confirmation) |
| **Antigravity: Show Live Progress** | Open or focus the per-run Live Progress panel |
| **Antigravity: Focus Runs Monitor** | Refresh and focus the Activity Bar **Runs** view |
| **Antigravity: Refresh Runs** | Immediately rescan run directories and SCM state |
| **Antigravity: Review All Changes** | Open all unreviewed edits in VS Code's multi-file diff editor |
| **Antigravity: Review Run Changes** | Select a specific run in Source Control and open its multi-file diff |
| **Antigravity: Show Changes in Source Control** | Load a specific run's changes into **Antigravity Changes** |
| **Antigravity: Open Diff Against Baseline** | Compare a single file against its pre-run baseline snapshot |
| **Antigravity: Open File** | Open the current workspace file (honoring `workbench.editorAssociations`) |
| **Antigravity: Keep File Changes** / **Keep All Changes** | Mark a single file or all changes as reviewed without touching disk |
| **Antigravity: Undo File Changes** / **Undo All Changes** | Revert a single file or the entire run with all-or-nothing SHA-256 verification |
| **Antigravity: Show Kept Files Again** | Re-display files previously marked Keep for the current run |
| **Antigravity: Open Task Brief** / **Open Run Response** | Open `brief-full.md` / `brief.md` or `response.md` respecting Markdown preview associations |
| **Antigravity: Open Run Folder** | Reveal the run directory in the OS file manager |
| **Antigravity: Show Output** | Show the `Antigravity Progress` Output Channel |
| **Antigravity: Cancel Run** | Write `cancel.json` and stop a live run after verifying PID & start-time ownership |

<details>
<summary><b>Command IDs (for custom keybindings)</b></summary>

`antigravity.runTask`, `antigravity.checkSetup`, `antigravity.exportSkill`, `antigravity.showLiveProgress`, `antigravity.focusMonitor`, `antigravity.refreshRuns`, `antigravity.openAllChanges`, `antigravity.openRunChanges`, `antigravity.selectRunChanges`, `antigravity.openFileDiff`, `antigravity.openChangedFile`, `antigravity.keepFile`, `antigravity.keepAll`, `antigravity.undoFile`, `antigravity.undoAll`, `antigravity.restoreDismissedChanges`, `antigravity.openBrief`, `antigravity.openResponse`, `antigravity.openRunDir`, `antigravity.showOutput`, `antigravity.cancelRun`.

</details>

## Limitations & Known Boundaries

- **External `agy` CLI required to execute tasks:** You must install and authenticate Google Antigravity CLI (`agy`) separately to run tasks via `/gemini` or **Antigravity: Run Task**. Monitoring, Live Progress, diff review, and built-in SHA-256 Undo require no external CLI or Python.
- **No `@Gemini` completion in Copilot harness / Agent Host:** VS Code's public stable extension API does not support registering `@` chat participants or custom `@` completions in the Copilot Agent Host harness. Use `/gemini` instead.
- **Agents window & Copilot CLI require one-time skill export:** Because VS Code's Agents window only loads an allowlist of built-in extensions (and terminal Copilot CLI does not load VS Code extensions), run **Antigravity: Export /gemini Skill for Agents Window & CLI…** once if you use those surfaces.
- **Windows-specific process verification for `Cancel Run`:** Process-ownership verification inspects `Win32_Process` on Windows before enabling **Cancel Run**. On macOS/Linux, monitoring, Live Progress, diff review, built-in Undo, and task launching work normally while PID-verified cancellation in the UI stays disabled (writing `cancel.json` in a run folder still triggers cooperative cancellation in the bundled runner).
- **Trusted local workspaces only:** Disabled in Untrusted Workspaces and Virtual Workspaces by design.

## Documentation

- [docs/RUN-DIRECTORY-PROTOCOL.md](docs/RUN-DIRECTORY-PROTOCOL.md) — File schemas, event types, status/warning codes, `origin_cwd` routing, bundled runner CLI, and `revert` contract.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Module map, data-flow diagram, panel registry, TreeView diffing, and finish notification policy.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Local build, hermetic unit tests (`npm test`), and coding guidelines.
- [SECURITY.md](SECURITY.md) — Workspace trust, safe execution defaults, nonce CSP, SHA-256 revert guard, and PID verification boundaries.
- [RELEASING.md](RELEASING.md) & [CHANGELOG.md](CHANGELOG.md) — Maintainer release checklist and version history.

## License

[MIT](LICENSE) © 2026 MusingZone.
