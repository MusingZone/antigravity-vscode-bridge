# Antigravity Bridge UX Research & Design Notes (v0.2.0, Archived)

> **Archived note:** Historical UX survey written for `v0.2.0`. The `@antigravity` Chat Participant (`contributes.chatParticipants` / ACP client) described below was removed in `v0.2.1` after VS Code deprecated Chat Participants, and replaced by the per-run Live Progress Webview panel (`src/liveProgressPanel.ts`). For the current design, see [ARCHITECTURE.md](../ARCHITECTURE.md) and [RUN-DIRECTORY-PROTOCOL.md](../RUN-DIRECTORY-PROTOCOL.md).

This document summarizes current VS Code coding-agent UX patterns surveyed across leading IDE integrations and maps them to concrete improvements achievable with **100% Stable VS Code APIs** (`engines.vscode: "^1.100.0"`, `enabledApiProposals` empty).

## Reference Agents & Sources

1. **GitHub Copilot Agent Mode & Agent Sessions View (VS Code)**
   - [Use agent mode in VS Code](https://code.visualstudio.com/docs/copilot/chat/chat-agent-mode)
   - [Copilot Chat view modes & collapsible thinking/tool blocks](https://code.visualstudio.com/docs/copilot/chat/copilot-chat)
   - [VS Code Chat Participant API (Stable)](https://code.visualstudio.com/api/extension-guides/chat)
   - [VS Code Contribution Points (`viewsWelcome`)](https://code.visualstudio.com/api/references/contribution-points#contributes.viewsWelcome)
2. **Anthropic Claude Code VS Code Extension**
   - [Claude Code in VS Code (Focus View, Plan Review, Diff Review, Status Bar, `/tasks`)](https://docs.anthropic.com/en/docs/claude-code/ide-integrations)
3. **OpenAI Codex VS Code Extension (`openai.chatgpt`)**
   - [OpenAI Codex IDE Extension (Cloud delegation, reasoning effort selector, async task monitoring)](https://developers.openai.com/codex/ide)
4. **Cline & Roo Code**
   - [Cline (Plan vs. Act modes, transparent token/step metrics, step-by-step tool audit trail)](https://github.com/cline/cline)
   - [Roo Code (Scoped permission policies & clear mode status)](https://github.com/RooCodeInc/Roo-Code)
5. **Continue (VS Code Extension)**
   - [Continue Agent Mode (Context references, explicit slash commands, model transparency)](https://docs.continue.dev/features/agent/quick-start)
6. **Gemini Code Assist Agent Mode**
   - [Gemini Code Assist Agent Mode (Plan-before-execute, multi-file diffs, checkpoints & MCP)](https://developers.google.com/gemini-code-assist/docs/agent-mode)
7. **Zed ACP Agent Panel**
   - [Zed Agent Client Protocol (ACP) Panel (Structured tool locations, live plan checklists, decoupled agent host)](https://zed.dev/docs/ai/external-agents)

## Concrete Patterns Extracted

| Pattern | Seen In | Value for Local Antigravity Workflows |
|---|---|---|
| Compact turn status header (model, effort, mode, proxy/workspace) | Codex, Copilot, Cline | Immediately confirms the active model and reasoning effort without guessing or checking logs. |
| Phase-based progress updates (`Connecting` -> `Snapshotting` -> `Planning` -> `Tooling` -> `Finalizing`) | Copilot Agent Mode, Claude Code | Eliminates perceived stalls during long reasoning or workspace scans. |
| Collapsible tool/plan activity summary (`<details>`) | Copilot Compact View, Claude Code Focus View, Zed ACP | Keeps main chat responses scannable while preserving a full auditable tool/plan trace on demand. |
| Live plan checklist rendering (`[x]` / `[~]` / `[ ]`) | Gemini Code Assist, Claude Code Plan Mode, Zed ACP | Gives clear step-by-step progress whenever ACP emits structured `plan` updates. |
| File-change pills (`stream.anchor` / `stream.reference`) + one-click action buttons (`Review Changes`, `Keep All`, `Undo Run`, `Open Brief`) | Copilot, Claude Code, Gemini Code Assist | Bridges chat directly into VS Code's multi-diff review (`vscode.changes`) and SHA-256-safe revert. |
| Context-aware follow-up suggestions (`ChatFollowupProvider`) | GitHub Copilot Chat | One-click transitions from `/plan` -> implement, edits -> review/verify, or error -> `/status`. |
| Human-readable task titles in Runs/Sessions tree + inline actions + `viewsWelcome` empty state | Copilot Agent Sessions, Claude Code Activity Bar | Distinguishes recent runs at a glance (brief title instead of opaque timestamp ID) with 1-click diff/brief/cancel actions. |
| Status bar showing active task + live elapsed time, clicking opens Monitor; badge on Runs view | Claude Code, Codex, Copilot | Ambient awareness while coding elsewhere, without interrupting the editor. |
| Completion-only notifications with actionable buttons (`Show Changes`, `Open Response`) | Codex, Copilot | Alerts only when a run finishes (never mid-run spam) and jumps straight to diff or Markdown preview. |
| Respecting user editor associations (`vscode.open`) for Markdown briefs/responses | VS Code Native UX | Honors `"workbench.editorAssociations": {"*.md": "vscode.markdown.preview.editor"}` instead of forcing raw text tabs. |

## Adopted in v0.2.0 (100% Stable VS Code APIs)

- **Markdown Preview & Association-Aware File Opener (`src/core/fileOpenStrategy.ts`)**: `antigravity.openBrief` and `antigravity.openResponse` route `.md`/previewable files through `vscode.commands.executeCommand('vscode.open', uri, { preview: true })` so user `workbench.editorAssociations` apply automatically, while plain logs/JSON stay on `openTextDocument` + `showTextDocument`.
- **Chat Participant Polish (`src/chatParticipant.ts`, `src/core/chatFormat.ts`)**:
  - Compact codicon status header (`Model · Mode · Proxy · Workspace`).
  - Phase-aware `stream.progress` messages including live plan progress (`Plan 2/4: ...`) and tool step counters.
  - Structured turn footer with duration, tool count, and ACP `usage_update` token metrics, plus a collapsible `<details>` block summarizing plan checklist items and executed tool calls (using stable `MarkdownString` with `supportHtml = true` and `supportThemeIcons = true`).
  - Clickable `stream.anchor` + `stream.reference` links for changed files, paired with `Review Changes`, `Keep All`, `Undo Run`, and `Open Brief` / `Open Response` buttons.
  - `ChatFollowupProvider` suggesting context-specific next steps after `/plan`, edits, `/changes`, Q&A, or errors.
- **Runs Monitor & Status Bar Polish (`src/runMonitor.ts`, `src/core/runParser.ts`, `package.json`)**:
  - Extracts a concise `briefTitle` from `brief.md` so each tree item shows the actual task title alongside compact model/status/elapsed/change counts, with full run ID and warnings in a rich Markdown tooltip.
  - Adds `viewsWelcome` onboarding content with one-click `Chat with @antigravity` and `Refresh Runs` links when no runs exist.
  - Updates `TreeView.badge` and `TreeView.description` to surface active runs or pending unreviewed changes.
  - Adds one-click inline `Review Changes` (`antigravity.openRunChanges`) and `Open Task Brief` (`antigravity.openBrief`) actions on run tree items alongside verified `Cancel Run`.
  - Refines the status bar to display the running task title + live elapsed time (1s tick while active) with click -> focus the Runs monitor (`antigravity.focusMonitor`), keeping one-click `Review Changes` when idle with unreviewed diffs.
  - Consistent concise English titles, tooltips, and codicons across `package.json`, TreeView, SCM view, and Chat commands.

## Evaluated & Rejected (and Why)

| Pattern | Reason Rejected |
|---|---|
| Direct injection into Copilot's native Chat Editing Working Set (`stream.textEdit`) | Requires Proposed API `chatParticipantAdditions`, which is allowlisted in VS Code `product.json` and fails activation for private extensions. Our Stable SCM + QuickDiff + `vscode.changes` multi-diff delivers equivalent review/Keep/Undo safely. |
| Custom `ChatSessionsProvider` sidebar integration | Requires Proposed API `chatSessionsProvider` (allowlisted-only in VS Code 1.147 Stable). Our Activity Bar `Runs` TreeView + `viewsWelcome` + `TreeView.badge` uses 100% Stable APIs. |
| Custom Webview chat/diff panel (Cline / Claude Code style) | Duplicates VS Code's native Chat UI, SCM QuickDiff gutter bars, and `vscode.changes` multi-diff editor, increasing maintenance and losing native `#file`/selection attachments and theme fidelity. |
| Per-hunk inline CodeLens Keep/Undo buttons inside every edited file | Adds visual noise in user editors and requires fragile hunk-level patch inversion; our file-level SHA-256-verified `agy_run.py revert` + VS Code QuickDiff gutter preview ("Revert Selected Ranges" natively available in editor diff) is safer and cleaner. |
| Mid-run toast notifications per tool/step | Causes notification fatigue; completion-only notifications (configurable via `antigravityBridge.notifications.onRunFinished`) plus live status bar + Output channel are much quieter. |
