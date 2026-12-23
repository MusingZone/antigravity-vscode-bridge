# Antigravity for VS Code & Copilot — /gemini, Live Progress & Diff Review

[![Visual Studio Marketplace](https://img.shields.io/visual-studio-marketplace/v/MusingZone.antigravity-vscode-bridge?label=Marketplace)](https://marketplace.visualstudio.com/items?itemName=MusingZone.antigravity-vscode-bridge)
[![Installs](https://img.shields.io/visual-studio-marketplace/i/MusingZone.antigravity-vscode-bridge)](https://marketplace.visualstudio.com/items?itemName=MusingZone.antigravity-vscode-bridge)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

**Bring the Google Antigravity CLI's Gemini agent into your VS Code workflow.** Delegate from Copilot Chat, Copilot CLI or the Command Palette, watch tasks run live, and review their changes. This is a task-delegation integration, not a Gemini model provider for Copilot.

<p align="center">
  <img src="docs/images/live-progress-running.png" alt="Live Progress panel showing a running task: plan, file reads and edits, a test command and elapsed time" width="680">
</p>

## How it works

1. **Start** — type `/gemini <task>` in Chat, or click **▷ Run Task** in the Antigravity sidebar.
2. **Watch** — a Live Progress panel opens beside your editor, and the **Runs** view tracks every run.
3. **Review** — the run's edits land in **Source Control → Antigravity Changes**. **Keep** what you like, **Undo** the rest.

## Quick start

1. Install **Antigravity for VS Code & Copilot** from the Extensions view, or run `code --install-extension MusingZone.antigravity-vscode-bridge`.
2. Install [Google Antigravity CLI](https://antigravity.google) (`agy`) and sign in. Then run **Antigravity: Check Setup (Doctor)**.
3. Type `/gemini <task>` in Chat, or run **Antigravity: Run Task with Antigravity CLI…**.

> Monitoring, review and Undo need no `agy`: they work with any run folder written by a runner that follows the [Run Directory Protocol](docs/RUN-DIRECTORY-PROTOCOL.md).

## A quick tour

### 1 · The Antigravity sidebar

Click the **Antigravity** icon in the Activity Bar. The **Runs** view lists recent runs, newest first. Its badge counts runs in progress, or unreviewed file changes when nothing is running.

<p align="center">
  <img src="docs/images/sidebar-runs.png" alt="Antigravity sidebar: Activity Bar icon with a badge, the Runs view toolbar, runs that are running, done, done with a model-downgrade warning and failed, one run expanded with its details" width="800">
</p>

- **Toolbar:** Run Task · Show Live Progress · Review All Changes · Show Output · Refresh Runs · Open Settings. The **…** menu has Check Setup (Doctor) and Export /gemini Skill.
- **Each row** shows status · model · duration · files changed (`+added ~modified -deleted`) · workspace. A red icon means the run needs a look, for example the model was downgraded.
- **Click a running run** to open its Live Progress. **Hover** for quick buttons, **expand** for details, **right-click** for Show Changes in Source Control, Open Run Folder and more.

### 2 · Live Progress

One calm panel per run: plan, tool calls, commands, tokens and elapsed time, with clickable files and filters. It never steals focus. When the run ends, it summarizes warnings and offers the response and the changes.

<p align="center">
  <img src="docs/images/live-progress-done.png" alt="Finished run with a model-downgrade warning, a failed then passing test command, and buttons to open the response and review changes" width="680">
</p>

### 3 · Review, Keep and Undo

The run's edits appear in **Source Control → Antigravity Changes**, grouped into Modified, Added and Deleted. Click a file to see its diff against the pre-run baseline.

<p align="center">
  <img src="docs/images/scm-changes.png" alt="Source Control view: the Antigravity Changes provider with Review All, Keep All and Undo All buttons, Modified, Added and Deleted groups, and Keep and Undo buttons on a hovered file" width="800">
</p>

| Action | What happens |
| --- | --- |
| **Keep** (file or all) | Marks changes as reviewed and hides them. Files on disk are not touched. **Show Kept Files Again** brings them back. |
| **Undo** (file or all) | Restores the pre-run content. Each file's SHA-256 must still match what the run wrote; if any file was edited afterwards, nothing changes and **Open Diff** is offered instead. Unavailable while the run is active. |

Only the window that started a run shows it. Routine finishes flash in the status bar; failures and actionable warnings raise one notification.

### 4 · VS Code Agents Window (per-chat task view)

Antigravity Bridge also activates inside the **VS Code Agents Window** (`capabilities.agentsWindow.supported: true`) using stable VS Code APIs only:

- **Discoverable entry points:** click the **Open Chat Task View** icon in the chat composer status toolbar, in the **Sessions / Changes / Terminal / Output** view titles, or run **Antigravity: Open Chat Task View** / **Open Chat Task Terminal** from the Command Palette.
- **Follows the active chat:** switching chats automatically updates the Live Progress panel and the optional **Antigravity Task** terminal to that chat's associated Gemini run (running or completed), switches cleanly to an empty state when a chat has no task, and offers a per-chat run selector when a chat has multiple runs.
- **Strict per-chat isolation:** runs are matched via explicit origin-chat metadata, causal Copilot launch evidence (`--run-id`, brief match, launch output), or per-chat scratch directories—never by workspace folder alone. Tasks from other chats are never shown or controlled from the wrong chat. Use **Antigravity: Switch Tracked Chat…** to pin a specific chat or return to automatic following.
- **Known VS Code Agents Window limits:** Agents Window currently has no Activity Bar, Status Bar, or custom extension sidebar views, and VS Code does not yet expose a stable active-chat API. Switching between existing chats updates automatically (~100–400 ms via read-only window state); switching to an unsent **New Chat** in the *same* workspace folder updates when you click the New Chat toolbar button, when VS Code saves grid state, or as soon as you send the first message.

## Where you can start a task

| Surface | How |
| --- | --- |
| VS Code Chat (1.109+) | `/gemini <task>` |
| Agents window | `/gemini <task>` (or **Antigravity: Run Task with Antigravity CLI…**; export once if using standalone Copilot CLI too) |
| Copilot CLI | Run **Antigravity: Export /gemini Skill…** once, then `/gemini <task>` |
| Command Palette, **Runs** view | **Antigravity: Run Task with Antigravity CLI…** — pick a workspace, describe the task, choose a permission mode |
| Your own runner | Write run folders as described in the [Run Directory Protocol](docs/RUN-DIRECTORY-PROTOCOL.md) |

If `agy` is missing, not signed in or blocked, the task stops with a clear error. It never falls back to another model, and `--dangerously-skip-permissions` is never added for you.

### Quota-reset adaptation workflow

The bundled workflow adds a reproducible command for Antigravity CLI updates and
post-reset compatibility checks:

```powershell
node skills\gemini\scripts\agy-quota-cycle.mjs dry-run --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs simulate-update --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs install-task --cwd .
node skills\gemini\scripts\agy-quota-cycle.mjs status
```

It de-duplicates quota fingerprints, selects only an exact approved low-cost model,
runs a read-only Bridge smoke, verifies a pinned **MAI Code 2 / max** coding session,
and writes auditable run/state files outside OneDrive. The Windows task is hidden,
current-user, retrying, recoverable after reboot, and single-instance. The scheduler
defaults to the Intel Friday 00:15 reset window and propagates the real workflow exit
code into Task Scheduler. Recoverable update/smoke/MAI/verification failures can use
one bounded MAI rescue; the same run then resumes for independent verification.
`simulate-update` exercises the update, injected failure, rescue, resume and
fingerprint-deduplication path in a disposable repository. See the
[Quota-reset workflow](docs/QUOTA-RESET-WORKFLOW.md) for cancellation, fallback quota
semantics, dirty-worktree protection and release gates.

<details>
<summary>Why <code>/gemini</code> instead of <code>@gemini</code>?</summary>

VS Code's current Chat harness no longer supports extension chat participants (`@name`), so typing `@Gem` opens file suggestions instead. Agent Skills use the `/` menu and work in Chat, the Agents window and Copilot CLI. The skill only runs when you invoke it explicitly.

Terminal Copilot CLI does not load VS Code extensions, which is why it needs the one-time export to `~/.copilot/skills/gemini/` or `.github/skills/gemini/`. In terminal shells the skill runs the bundled runner with `node`; the **Run Task** command needs no separate Node.js install.
</details>

## Settings

Most people need none. Click the **⚙ Open Settings** button in the Runs view to see them all.

<details>
<summary>All settings</summary>

| Setting | Default | Purpose |
| --- | --- | --- |
| `antigravityBridge.cliPath` | auto-detect | Path to `agy` for **Run Task** and **Check Setup**. Chat and CLI runs find `agy` via `AGY_EXE` or `PATH`. |
| `antigravityBridge.defaultModel` | `agy` default | Model passed to `agy --model` by **Run Task**. |
| `antigravityBridge.liveProgress.autoOpen` | `true` | Open Live Progress beside the editor when a run starts in this workspace. |
| `antigravityBridge.notifications.onRunFinished` | `problems` | `problems`: notify on errors and actionable warnings only. `always`: every run. `never`: silent. |
| `antigravityBridge.runsDir` | platform default | Folder watched for runs. Supports `~` and `%ENV%`. |
| `antigravityBridge.runnerScriptPath` | built-in Undo | Optional custom `revert` script used by **Undo**. |

Default runs folder: `AGY_RUN_RUNS_DIR` if set, otherwise:

- Windows: `%LOCALAPPDATA%\agy-run\runs`
- macOS: `~/Library/Application Support/agy-run/runs`
- Linux: `${XDG_STATE_HOME:-~/.local/state}/agy-run/runs`
</details>

## Commands

All commands start with **Antigravity:** in the Command Palette. The ones you'll use most:

- **Run Task with Antigravity CLI…** — start a task without Chat.
- **Check Setup (Doctor)** — check `agy`, the runs folder, Undo mode and the `/gemini` skill.
- **Show Live Progress** · **Review All Changes** · **Cancel Run**

<details>
<summary>All commands and IDs (for keybindings)</summary>

| Command | ID |
| --- | --- |
| Run Task with Antigravity CLI… | `antigravity.runTask` |
| Check Setup (Doctor) | `antigravity.checkSetup` |
| Export /gemini Skill for Agents Window & CLI… | `antigravity.exportSkill` |
| Show Live Progress | `antigravity.showLiveProgress` |
| Open Chat Task View (Agents Window) | `antigravity.openAgentsTaskView` |
| Open Chat Task Terminal (Agents Window) | `antigravity.openAgentsTerminal` |
| Switch Tracked Chat… (Agents Window) | `antigravity.selectAgentsChat` |
| Focus Runs Monitor | `antigravity.focusMonitor` |
| Refresh Runs | `antigravity.refreshRuns` |
| Review All Changes | `antigravity.openAllChanges` |
| Review Run Changes | `antigravity.openRunChanges` |
| Show Changes in Source Control | `antigravity.selectRunChanges` |
| Open Diff Against Baseline | `antigravity.openFileDiff` |
| Open File | `antigravity.openChangedFile` |
| Keep File Changes / Keep All Changes | `antigravity.keepFile` / `antigravity.keepAll` |
| Undo File Changes / Undo All Changes | `antigravity.undoFile` / `antigravity.undoAll` |
| Show Kept Files Again | `antigravity.restoreDismissedChanges` |
| Open Task Brief / Open Run Response | `antigravity.openBrief` / `antigravity.openResponse` |
| Open Run Folder | `antigravity.openRunDir` |
| Show Output | `antigravity.showOutput` |
| Open Settings | `antigravity.openSettings` |
| Cancel Run | `antigravity.cancelRun` |
</details>

## Good to know

- **Desktop platforms:** one universal VSIX is published for Windows, macOS and Linux; CI compiles, tests and packages on all three. Task execution also requires a compatible, signed-in `agy` installation. This extension does not run in browser-only VS Code.
- **Trusted local folders only.** The extension is disabled in Restricted Mode and virtual workspaces.
- **Private by design.** The extension itself sends no network requests and no telemetry; only `agy` talks to Google when you start a task. See [SECURITY.md](SECURITY.md).
- **Cancel Run is Windows-only in the UI**, because process ownership verification is currently implemented only on Windows.
- **Languages:** English and Simplified Chinese, following your VS Code display language.

## Other ways to install

- **VSIX:** download it from [GitHub Releases](https://github.com/MusingZone/antigravity-vscode-bridge/releases), then `code --install-extension antigravity-vscode-bridge-<version>.vsix`.
- **From source** (Node.js 22+): `npm ci`, `npm test`, `npm run package`, then install the VSIX from `dist/`.

## Learn more

- [Run Directory Protocol](docs/RUN-DIRECTORY-PROTOCOL.md) — run folder format, status and warning codes, bundled runner options
- [Quota-reset workflow](docs/QUOTA-RESET-WORKFLOW.md) — auditable update, smoke, MAI adaptation, verification and scheduled execution
- [Architecture](docs/ARCHITECTURE.md) — modules, data flow and notification policy
- [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

---

Antigravity Bridge is an unofficial community project, not affiliated with or endorsed by Google or Microsoft. [MIT License](LICENSE) © 2026 MusingZone.