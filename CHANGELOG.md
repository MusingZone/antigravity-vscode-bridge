# Changelog

All notable changes to **Antigravity Bridge (`MusingZone.antigravity-vscode-bridge`)** are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.5.5] - 2026-12-24

### Added
- Added an isolated `simulate-update` command that drives Antigravity version change, Bridge smoke, MAI max coding, injected verification failure, AI rescue, exact-run resume, and quota fingerprint deduplication without touching the user's repository.
- Added a bounded AI-rescue policy for recoverable update, smoke, MAI, and verification failures: exact MAI Code 2 max identity, one rescue per run, daily/cooldown limits, sanitized incidents, structured `result.json`, independent resume/verification gates, and a silent-by-default Paseo notification only for user action or repeated model failure. The unattended cycle budget is capped at 3000 credits total (2000 main + 1000 rescue).

### Fixed
- Make the hidden Windows scheduled-task launcher use `cscript.exe //B`, wait for Node, and propagate its exit code, so Task Scheduler retry-on-failure now covers the workflow rather than only script-host startup.
- Default quota-cycle fallback and managed scheduling to the Intel Friday 00:15 reset window, and exclude the standalone VS Code `copilot-shim` from headless MAI rescue launches.
- Resolve npm's Windows `copilot.cmd` shim to its Node loader before spawning, preserving multiline MAI prompts as one argument instead of failing with Copilot's "prompt was not quoted" error.

### 简体中文摘要
- 新增隔离的 `simulate-update` 全链路演练：可模拟 Antigravity 更新、注入故障、MAI AI rescue、原 run 续跑和额度指纹去重，全程不改用户仓库。
- 计划任务启动器现在会等待 Node 并回传真实退出码，默认改为周五 00:15；受限 AI rescue 只处理可恢复的更新/烟测/MAI/验证故障，不能自行提交或发布；只有需要人工介入或同类模型连续失败时才手机提醒。
- Windows MAI 启动会绕过 npm 的 `copilot.cmd` 参数重解析，直接调用其 Node loader，确保多行任务说明不会被误拆成多个命令参数。

## [0.5.4] - 2026-12-24

### Fixed
- Quote the Node.js executable in the hidden Windows Task Scheduler launcher, so installs under paths such as `C:\Program Files\nodejs` launch the quota-reset workflow instead of leaving `wscript.exe` running without a child process.

### 简体中文摘要
- 修复 Windows 计划任务隐藏启动器未引用带空格的 Node.js 路径；现在可正确启动额度重置工作流，不再留下无子进程的 `wscript.exe`。

## [0.5.3] - 2026-12-24

### Added
- Added an auditable quota-reset workflow that updates `agy`, uses an approved exact low-cost model, runs a read-only Bridge smoke, verifies a pinned MAI Code 2 max coding session, validates the package, and can gate the existing patch release pipeline.
- Added persistent quota fingerprints, exact-run cancellation, resumable structured stages, MAI-stage SHA-256 baselines for existing Keep/Undo, a managed Windows Task Scheduler installer, and explicit weekly-epoch fallback metadata when `agy usage` has no quota summary.

### Fixed
- Pass a process-scoped `git safe.directory` entry for the exact run workspace to Antigravity child sessions, preventing sandboxed `git status` from failing on Windows ownership while leaving global Git configuration unchanged.

### 简体中文摘要
- 新增额度重置后的完整审计工作流：更新 `agy`、固定低成本模型烟测、验证 MAI Code 2 max 编码会话、为现有保留/撤销生成 SHA-256 基线、执行测试与发版闸门，并支持可恢复的 Windows 计划任务。
- 只在当前 Antigravity 子进程中加入精确工作区的 `git safe.directory`，解决沙箱内 Windows 所有权报错，不改全局 Git 配置。

## [0.5.2] - 2026-12-12

### Fixed
- Read Agents Window workspace `state.vscdb` through a private file snapshot instead of opening VS Code's live rollback-journal database, avoiding reader locks that can make VS Code commits fail with `SQLITE_BUSY`.
- Preserve the last successfully tracked chat while a workspace-state write is in progress, then retry after the database signature changes.

### 简体中文摘要
- Agents 窗口通过私有快照读取 `state.vscdb`，不再给 VS Code 正在写入的回滚日志数据库加 SQLite 读锁；写入期间暂时保留上次有效聊天状态，并在后续轮询中重试。

## [0.5.1] - 2026-12-10

### Fixed
- Recognize Antigravity CLI 1.5.27's `individual weekly usage limit` diagnostics as quota exhaustion, so completion toasts report **Quota or rate limit reached** instead of the misleading generic **Execution failed** message.
- Document the expanded usage-limit matching in the finish-notification and Run Directory Protocol references.

## [0.5.0] - 2026-12-01

Brings Antigravity Bridge's live progress, read-only task terminal, and diff/Keep/Undo workflow into the **VS Code Agents Window** with strict per-chat task following and isolation, using 100% stable VS Code APIs (`capabilities.agentsWindow.supported: true`).

### Added
- **VS Code Agents Window support (`capabilities.agentsWindow.supported: true`)**: automatically activates in Agents Window (`agent-sessions.code-workspace`) without proposed APIs, while preserving full Editor mode behavior unchanged.
- **Discoverable Agents Window entry points**: new commands **Open Chat Task View** (`antigravity.openAgentsTaskView`), **Open Chat Task Terminal** (`antigravity.openAgentsTerminal`), and **Switch Tracked Chat…** (`antigravity.selectAgentsChat`), surfaced in `chat/input/status`, built-in `Sessions` / `Changes` / `Terminal` / `Output` view titles, and the Command Palette.
- **Automatic per-chat task following (`AgentsWindowController` + `AgentsTaskCoordinator`)**: reads only the current window's own `state.vscdb` and `agent-host.db` in strict `{ readOnly: true }` mode (`node:sqlite`), maps real frontend/backend AHP chat URIs, filters internal subagent/archived rows, survives VS Code's per-session editor working-set swaps without fighting manual closes, supports split-grid pane focus and sticky empty New Chat slots, and offers manual chat pinning plus a per-chat multi-run switcher.
- **Strict zero-bleed chat↔run association (`src/core/chatRunAssociation.ts`)**: associates runs deterministically by (1) explicit origin-chat protocol metadata (`origin_chat_uri`, `origin_session_uri`, `origin_chat_id`), (2) causal Copilot transcript launch evidence (`--run-id`, launch stdout, `--brief-file`, `--brief` SHA-256), (3) per-chat scratch or `.copilot/(chats|session-state)/<id>` directories, or (4) unambiguous 1-to-1 live launches — never by workspace folder alone.
- **In-panel Keep/Undo drawer & per-chat SCM/QuickDiff isolation**: Agents Window scopes `Antigravity Changes` SCM/QuickDiff and finish-toast actions strictly to the active chat's selected run (clearing on empty chats) and adds `generation + runId`-guarded Keep All / Undo All / Show Kept and per-file Diff/Keep/Undo controls directly in the Chat Task View.
- **Chat-following read-only task terminal (`Antigravity Task`)**: extension-owned ANSI `Pseudoterminal` that automatically switches and streams progress for the active chat's verified run.
- **Run Directory Protocol & bundled runner additions**: added backward-compatible `origin_chat_uri`, `origin_session_uri`, `origin_chat_id`, `brief_file`, and `brief_sha256` fields across `run_meta.json`, `start` progress events, `summary.json`, `agy-bridge-runner.mjs` (`--origin-chat-uri`, `--origin-session-uri`, `--origin-chat-id`), and `/gemini` skill guidance, plus full Simplified Chinese l10n.

### Changed
- Shared `extractLiveProgressMetaPayload()` across Editor Live Progress and Agents Chat Task View so both render formatted warning summaries, token metrics, and O(Δ) incremental timeline updates without re-serializing all items on each poll tick.
- Updated `Check Setup (Doctor)` and bilingual README/architecture/protocol documentation to reflect out-of-the-box Agents Window support.

### Fixed
- Fixed `AntigravityScmController.undoAll()` when `currentRun` is `null` (e.g., workspaceless/unselected runs), prevented explicit target run directories from bypassing the active-run guard, and honored already-kept files during `Undo All`.
- Fixed 140-character wrapper-truncated file path recovery in Agents Chat Task View links.

### Known Limitations
- VS Code does not yet expose a stable extension API for the active Agents Window chat; switching between existing chats syncs automatically (~100–400 ms via read-only window state), while switching to an unsent **New Chat** in the *same* workspace folder updates on clicking the New Chat composer toolbar icon, grid-state flush, or sending the first message.
- UI-initiated **Cancel Run** remains Windows-only.

### 简体中文摘要
- **正式支持 VS Code Agents 窗口**：声明稳定版 `capabilities.agentsWindow.supported: true`，在 Agents 窗口自动启用，编辑器模式行为保持完全不变。
- **按对话自动跟随与严格隔离**：新增**打开当前对话任务视图**、**打开当前对话任务终端**与**切换跟踪的对话…**入口（位于对话输入栏状态工具条、内置 Sessions/Changes/Terminal/Output 视图标题栏及命令面板）；仅以只读模式读取当前窗口状态与运行因果证据，切换对话时自动切换对应 Gemini 任务、只读 ANSI 任务终端与 SCM/QuickDiff，严禁跨对话串台。
- **任务视图内审阅与多运行切换**：支持同对话多运行切换、手动固定对话、`generation + runId` 防误触校验，以及面板内直接 Diff / 保留 / 撤销操作；同步修复 `Undo All` 在未选中运行、运行中保护和已保留文件上的三处边界问题。
- **运行目录协议向后兼容扩展**：新增 `origin_chat_uri` / `origin_session_uri` / `origin_chat_id` / `brief_file` / `brief_sha256` 元数据及对应内置运行器参数与完整简体中文界面翻译。
- **已知限制**：因 VS Code 尚未提供稳定的活动对话查询 API，从已有对话切到*同一工作区*尚未发送消息的新对话时，需点击新对话输入栏按钮、等待网格状态落盘或发送首条消息后同步；界面取消运行目前仍仅支持 Windows。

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
