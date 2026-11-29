# Changelog

All notable changes to **Antigravity Bridge (`MusingZone.antigravity-vscode-bridge`)** are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.4.2] - 2026-11-29

### Changed
- Refined the extension display name to highlight VS Code and Copilot integration, `/gemini`, live progress and diff review.
- Improved Marketplace descriptions and search terms, including Chinese keywords.

## [0.4.1] - 2026-11-29

### Changed
- Clarified the Marketplace name and introduction to describe Antigravity's Gemini agent integration with VS Code and Copilot. The extension ID and settings are unchanged.
- Refined the Marketplace and activity-bar icons, and documented desktop platform support and the Windows-only cancellation limitation.

## [0.4.0] - 2026-11-29

First release on the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=MusingZone.antigravity-vscode-bridge). Install it from the Extensions view; VS Code keeps it up to date.

### Changed
- The extension ID is now `MusingZone.antigravity-vscode-bridge` (previously the side-loaded `local.antigravity-bridge`). Settings carry over unchanged. Files you marked **Keep** in earlier runs may show up again once.
- Releases are published to the Marketplace by the tag workflow (Trusted Publishing, no stored token); the VSIX is still attached to each GitHub release.

- New icon, a cleaner Live Progress panel and a README that walks through the sidebar, Live Progress and Source Control views.

### Added
- **Open Settings** (gear) button in the **Runs** view title bar, showing only this extension's settings.
- One-time migration: if the old `local.antigravity-bridge` is still installed, the Marketplace version stays inactive, uninstalls the old copy and asks for one window reload, so the two never run side by side.

## [0.3.1] - 2026-11-29

Conservative version bump over `0.3.0` delivering the `/gemini` Agent Skill, bundled portable Node.js runner, built-in SHA-256 Undo, and setup/task commands while remaining fully backward-compatible with `0.3.0` settings and the Run Directory Protocol.

### Added
- Contributed `/gemini` Agent Skill (`contributes.chatSkills` → `skills/gemini/SKILL.md`, `user-invocable: true`, `disable-model-invocation: true`) so VS Code Editor Chat users (Copilot harness and Local harness ≥ 1.109) can deterministically complete `/gem` → `/gemini` in the `/` slash menu without colliding with `@` file/attachment suggestions. (`@Gemini` completion itself is not provided because VS Code's public API deprecates `@` participants in the Copilot Agent Host harness.)
- Bundled portable, zero-dependency, cross-platform Node.js runner co-located in the skill folder (`skills/gemini/scripts/agy-bridge-runner.mjs`) supporting `doctor`, `run`, and `revert` with safe default permissions (never passes `--dangerously-skip-permissions` automatically), rejection of Windows `.cmd`/`.bat` shims, and strict no-silent-fallback failure reporting (`AGY_CLI_NOT_FOUND`).
- Built-in pure-Node all-or-nothing SHA-256-verified Undo (`src/core/builtInRevert.ts`), removing the external Python and `agy_run.py` requirement when `antigravityBridge.runnerScriptPath` is unset (explicit custom `runnerScriptPath` overrides remain supported).
- Three new localized commands: **Antigravity: Run Task with Antigravity CLI…** (`antigravity.runTask`), **Antigravity: Check Setup (Doctor)** (`antigravity.checkSetup`), and **Antigravity: Export /gemini Skill for Agents Window & CLI…** (`antigravity.exportSkill`).
- Two new settings: `antigravityBridge.cliPath` (`scope: "machine"`) and `antigravityBridge.defaultModel` (`scope: "application"`).
- Platform-native default `runsDir` resolution (`%LOCALAPPDATA%\agy-run\runs` on Windows, `~/Library/Application Support/agy-run/runs` on macOS, `${XDG_STATE_HOME:-~/.local/state}/agy-run/runs` on Linux).

### Changed
- Extended verified PID cancellation (`verifyRunProcessIdentity`) to recognize the bundled Node.js runner (`agy-bridge-runner.mjs`) and configured custom runner script basenames alongside `agy_run.py` and `agy`/`agy.exe`.
- Updated `viewsWelcome`, READMEs (EN & zh-CN), `docs/RUN-DIRECTORY-PROTOCOL.md`, `docs/ARCHITECTURE.md`, and `SECURITY.md` with explicit chat-surface support guidance (including one-time skill export for VS Code Agents window and terminal Copilot CLI), out-of-box onboarding, and external `agy` CLI prerequisites.

## [0.3.0] - 2026-11-29

### Added
- Full bilingual l10n (`package.nls.json`, `package.nls.zh-cn.json`, `l10n/bundle.l10n.zh-cn.json`, `"l10n": "./l10n"`) with English default UI and Simplified Chinese translations across commands, settings, notifications, status bar, tooltips, Runs tree, SCM, and Live Progress webview.
- Unified `antigravityBridge.liveProgress.autoOpen` setting with backward-compatible fallback to deprecated `antigravity.liveProgress.autoOpen` and unit test coverage.
- Live Progress webview accessibility (`aria-pressed` on filter and auto-scroll controls, `role="log" aria-live="polite"`, `role="status"`, `:focus-visible`, `@media (prefers-reduced-motion: reduce)`) and `vscode-high-contrast` / `vscode-high-contrast-light` styling.
- Deterministic headless screenshot generator (`scripts/screenshots.js`) and real Live Progress screenshots under `docs/images/` (English and Simplified Chinese).
- Open-source documentation (`README.md`, `README.zh-CN.md`, `docs/RUN-DIRECTORY-PROTOCOL.md`, `docs/ARCHITECTURE.md`, `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`, `RELEASING.md`), `scripts/package.js`, `package-lock.json`, and 3-OS GitHub Actions CI (`windows-latest`, `ubuntu-latest`, `macos-latest`).

### Changed
- Redesigned `media/antigravity.svg` (monochrome Bridge + Diff icon) and rendered 256×256 `media/icon.png`; updated extension description to clearly mark it as an unofficial companion.
- Renamed command titles (`Keep File Changes`, `Undo File Changes`, `Undo All Changes`, `Show Output`, `Show Kept Files Again`) and distinguished icons (`$(discard)` on `undoAll`, `$(git-compare)` on `openRunChanges`).
- Replaced raw tree statuses (`RUNNING`, `ok_with_warning`) with readable localized labels (`Running`, `Done · warnings`, `Failed`, `Cancelled`) and moved warning codes exclusively to hover tooltips.
- Standardized status bar labels to `AGY` with full `Antigravity Bridge` details in tooltips, and updated `viewsWelcome` with protocol link and `[Open Settings]` shortcut.
- Replaced hardcoded `rgba(...)` webview colors with `color-mix(in srgb, <theme-var> ..., transparent)` tokens.
- Overhauled English and Simplified Chinese READMEs with Quick Start, external-runner disclaimer, UI-aligned labels, real screenshots, and architecture subgraph/notification policy reorganization; excluded local maintainer journal from Git tracking.
- Moved local `.vsix` build outputs to git-ignored `dist/`, tightened `.vscodeignore`, and sanitized test fixtures with a protocol-compliant fallback revert stub for CI.

### Fixed
- Corrected `docs/RUN-DIRECTORY-PROTOCOL.md` timeline categories for plan-like `tool` events (`thinking`, `tools`) and non-`ok` `done` events (`errors`, `system`).
- Replaced directory-argument `node --test out/test/unit/` with a portable file-list runner (`scripts/test.js`) so `npm test` discovers and runs all unit tests cleanly on Node.js 20/22 LTS across Windows, macOS, and Linux.

## [0.2.8] - 2026-11-28

### Added
- Post-activation fast-failure detection (`isPostActivationRun`) so runs failing within the 250 ms watcher debounce still flow through finalize-grace and finish-notification handling.

### Changed
- Treated transiently locked/truncated `run_meta.json` or `summary.json` (`EBUSY`/`EPERM`/`EACCES`) as non-final `'finalizing'` while preserving the last live snapshot across TreeView, Status Bar, SCM, and Live Progress during the grace window.
- Used `tabGroups.activeTabGroup.viewColumn` fallback (`getActiveViewColumn`) so auto-reusing or opening Live Progress panels never switches away active non-text tabs (Settings, Notebooks, Custom Editors, Webviews).

### Fixed
- Caught transient file-lock I/O errors in `ProgressTailer.readNewRecords()` without losing byte offsets or partial-line buffers.
- Wrapped `RunMonitorController` polling ticks in `try/catch/finally` (`[PollError]` logging) and hardened watchers, SCM sync, Live Progress fallback ticks, and host version checks so polling never stalls permanently.

## [0.2.7] - 2026-11-28

### Added
- Three-tier persistent toast deduplication (`src/core/notificationDedupe.ts`) across poll ticks, reloads (`globalState` LRU), and concurrent windows (atomic `O_CREAT | O_EXCL` `.vscode-bridge-notified.json`).
- 4-second settle grace period (`shouldDeferRunFinishEvaluation`), 1.5-second problem-toast coalescing, startup backlog suppression, and `[Notify]` diagnostics logging.
- Non-modal outdated extension-host version detection (`src/core/extensionVersionCheck.ts`) displaying a click-to-reload status-bar hint.

### Changed
- `Cancel Run` writes `cancel.json` atomically before stopping the verified process tree and reports cancellation in the status bar instead of a modal/toast.
- Scoped `TreeView.badge` and unpinned SCM watchers to workspace-relevant runs and cleanly re-attached watchers when `antigravityBridge.runsDir` changes.

### Fixed
- Eliminated false `stopped_without_summary` errors during mid-write `summary.json` / `run_meta.json` updates and stopped silent panel reuse from calling `reveal()` on hidden tabs in the active editor column.

## [0.2.6] - 2026-11-28

### Changed
- Refactored Live Progress panel header layout to avoid button crowding at narrow/medium widths and raised `extractBriefTitle()` default limit to 160 characters.

## [0.2.5] - 2026-11-28

### Added
- `src/core/notificationPolicy.ts` with workspace-scoped finish notifications, actionable warning allowlist, 8-second status-bar flash for routine completions, and `antigravityBridge.notifications.onRunFinished` (`problems` | `always` | `never`) with legacy boolean back-compat.

## [0.2.4] - 2026-11-28

### Changed
- Routed Live Progress auto-open and status bar activity by submitting workspace (`origin_cwd`) with legacy `cwd` fallback.

## [0.2.3] - 2026-11-28

### Added
- Workspace-scoped Live Progress auto-open and status bar activity plus in-place reuse of the most recently finished panel.

## [0.2.2] - 2026-11-26

### Changed
- Replaced singleton Live Progress panel with a per-run `Map<runId, Panel>` registry providing concurrent-run isolation and full timer cleanup.

## [0.2.1] - 2026-11-25

### Added
- Per-run Live Progress webview panel and element-scoped TreeView refreshes to prevent inline button clicks from being swallowed during active runs.

### Changed
- Removed the deprecated `@antigravity` Chat Participant (`contributes.chatParticipants`).

## [0.2.0] - 2026-11-25

### Added
- Association-aware file opener (`src/core/fileOpenStrategy.ts`) honoring `workbench.editorAssociations` for Markdown briefs and responses.
- Readable `briefTitle` extraction, `viewsWelcome`, `TreeView.badge`, and inline Runs actions.

## [0.1.1] - 2026-11-25

### Changed
- Updated default model and reasoning-effort selection with `MODEL_DOWNGRADE` warning reporting.

## [0.1.0] - 2026-11-25

### Added
- Initial local release using 100% Stable VS Code APIs with Runs monitor, SCM QuickDiff gutters, and SHA-256-verified Keep/Undo via `agy_run.py revert`.
