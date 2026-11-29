# Security Policy

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Instead, use GitHub's private vulnerability reporting: **Security → Report a vulnerability** at <https://github.com/MusingZone/antigravity-vscode-bridge/security>.

You can expect an initial response within 7 days.

## Security & privacy architecture

- **Zero network activity & no telemetry.**
  - Antigravity Bridge makes **no** HTTP, WebSocket, or telemetry requests and opens **no** local network ports.
  - It operates strictly on local filesystem directories (`%LOCALAPPDATA%\agy-run\runs` or your configured `antigravityBridge.runsDir`) and local child processes (`python` for explicit `Undo` actions; PowerShell `Win32_Process` inspection on Windows for verified `Cancel Run` actions).
- **Disabled in Untrusted & Virtual Workspaces.**
  - `package.json` declares `"untrustedWorkspaces": { "supported": false }` and `"virtualWorkspaces": false` so workspace-level settings in untrusted folders cannot redirect `antigravityBridge.runnerScriptPath` or `antigravityBridge.runsDir`.
  - Both `antigravityBridge.runnerScriptPath` and `antigravityBridge.runsDir` use `"scope": "machine"`, preventing `.vscode/settings.json` inside a repository from overriding executable or state paths.
- **Strict Webview Content Security Policy (`src/liveProgressPanel.ts`).**
  - Every Live Progress `WebviewPanel` generates a per-render cryptographic 128-bit hex nonce (`crypto.randomBytes(16)`), sets `localResourceRoots: []`, and enforces:
    `default-src 'none'; img-src data:; style-src 'nonce-<nonce>'; script-src 'nonce-<nonce>';`
  - All run titles, paths, warning messages, and timeline lines are HTML-escaped before insertion or rendered via `textContent` in DOM nodes.
- **Path-traversal containment on baseline & progress links.**
  - `resolveBaselineFileOnDisk()` (`src/core/snapshot.ts`) rejects relative paths containing `..` segments before reading `baseline/` or `_baseline_stage/`.
  - `isRunOwnedByWorkspace()` (`src/core/workspaceOwnership.ts`) enforces strict path-segment boundaries so sibling folders sharing a string prefix (`C:\work\app` vs `C:\work\app-other`) never cross-match.
- **SHA-256-verified Undo (`src/core/revertRunner.ts`).**
  - **Keep** modifies only extension `globalState` and never alters workspace files.
  - **Undo / Undo All** delegates to `<runner> revert <run_dir> [--file <path>] --yes --json`, which verifies that each target file's current on-disk SHA-256 still matches `after_sha256` from `changes.json` before restoring from `baseline/`, refusing to overwrite manual post-run edits, and refusing to run while a task is still active.
- **PID & creation-time verification before cancellation (`verifyRunProcessIdentity`).**
  - **Cancel Run** never calls `process.kill` blindly on a stored PID. On Windows, it inspects `Win32_Process` (`Name`, `CommandLine`, `ParentProcessId`, and `CreationDate` against `run_meta.json`'s `started_epoch`) to verify the process still belongs to that exact `agy_run.py` / `agy.exe` run, preventing accidental termination of recycled PIDs.
