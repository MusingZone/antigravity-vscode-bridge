# Security Policy

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Instead, use GitHub's private vulnerability reporting: **Security → Report a vulnerability** at <https://github.com/MusingZone/antigravity-vscode-bridge/security>.

You can expect an initial response within 7 days.

## Security & privacy architecture

- **Zero extension network activity & no telemetry.**
  - Antigravity Bridge makes **no** HTTP, WebSocket, or telemetry requests and opens **no** local network ports.
  - It operates strictly on local filesystem directories (platform default `runsDir` or your configured `antigravityBridge.runsDir`) and local child processes (the bundled portable runner or user-configured `agy` CLI / custom revert script on explicit user commands, plus PowerShell `Win32_Process` inspection on Windows for verified `Cancel Run` actions).
  - Network traffic occurs only inside the external Google Antigravity CLI (`agy`) when you explicitly launch a task.
- **Disabled in Untrusted & Virtual Workspaces.**
  - `package.json` declares `"untrustedWorkspaces": { "supported": false }` and `"virtualWorkspaces": false` so untrusted folders cannot activate the extension or redirect executables/paths.
  - All executable and filesystem path settings (`antigravityBridge.cliPath`, `antigravityBridge.runnerScriptPath`, and `antigravityBridge.runsDir`) use `"scope": "machine"`, preventing repository `.vscode/settings.json` files from overriding binaries or watched directories.
- **Safe task execution defaults & no silent model fallback.**
  - **Antigravity: Run Task with Antigravity CLI** and the bundled `skills/gemini/scripts/agy-bridge-runner.mjs` runner spawn `agy` directly via argument arrays (`shell: false`), reject Windows `.cmd`/`.bat` shims, and **never** pass `--dangerously-skip-permissions` automatically.
  - The `/gemini` Agent Skill (`skills/gemini/SKILL.md`) sets `disable-model-invocation: true` (explicit `/gemini` invocation only) and explicitly forbids silently substituting another model if `agy` is missing, unauthenticated, or fails.
  - **Export /gemini Skill** writes only to the folder you explicitly select and prompts with a modal confirmation before overwriting existing files.
- **Strict Webview Content Security Policy (`src/liveProgressPanel.ts`).**
  - Every Live Progress `WebviewPanel` generates a per-render cryptographic 128-bit hex nonce (`crypto.randomBytes(16)`), sets `localResourceRoots: []`, and enforces:
    `default-src 'none'; img-src data:; style-src 'nonce-<nonce>'; script-src 'nonce-<nonce>';`
  - All run titles, paths, warning messages, and timeline lines are HTML-escaped before insertion or rendered via `textContent` in DOM nodes.
- **Path-traversal & symlink containment (`src/core/snapshot.ts`, `src/core/builtInRevert.ts`).**
  - `resolveBaselineFileOnDisk()` and `revertRunInProcess()` reject relative paths containing `..` segments, null bytes, workspace-escaping paths, and symlinks/reparse points before reading or modifying files.
  - `isRunOwnedByWorkspace()` (`src/core/workspaceOwnership.ts`) enforces strict path-segment boundaries so sibling folders sharing a string prefix (`C:\work\app` vs `C:\work\app-other`) never cross-match.
- **All-or-nothing SHA-256-verified Undo (`src/core/builtInRevert.ts`, `src/core/revertRunner.ts`).**
  - **Keep** modifies only extension `globalState` and never alters workspace files.
  - **Undo / Undo All** runs built-in pure-Node SHA-256 verification by default (or delegates to `antigravityBridge.runnerScriptPath` when explicitly configured), verifying every requested file's on-disk SHA-256 against `after_sha256` from `changes.json` before touching disk. If any file was edited or recreated after the run, zero files are modified and an **Open Diff** action is offered instead. Disabled while a run is active.
- **PID & creation-time verification before cancellation (`verifyRunProcessIdentity`).**
  - **Cancel Run** never calls `process.kill` blindly on a stored PID. On Windows, it inspects `Win32_Process` (`Name`, `CommandLine`, `ParentProcessId`, and `CreationDate` against `run_meta.json`'s `started_epoch`) to verify the process still belongs to that exact `agy-bridge-runner.mjs`, `agy_run.py`, configured custom runner, or `agy`/`agy.exe` process before stopping the tree, preventing accidental termination of recycled PIDs.
