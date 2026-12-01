---
name: gemini
description: Delegate a task to the local Google Antigravity CLI (agy) via the Antigravity Bridge runner with live progress and diff review. Explicit /gemini invocation only; never silently runs another model if agy is unavailable.
argument-hint: Describe the task to delegate to local Antigravity CLI (agy)
user-invocable: true
disable-model-invocation: true
---

# Delegate to Local Antigravity CLI (`/gemini`)

Use this skill only when the user explicitly invokes `/gemini`.

## Hard Safety & Honesty Rules

1. **Never silently fall back to another model.** If the local Google Antigravity CLI (`agy`) is missing (`AGY_CLI_NOT_FOUND`), unauthenticated (`auth_required`), blocked by permissions (`blocked`), or errors out, **stop immediately** and report the exact failure and actionable setup steps to the user. Do **not** silently perform the task in Copilot's model instead.
2. **Respect permissions and workspace scope.** Never pass `--dangerously-skip-permissions` unless the user explicitly requested it in the current turn. Always keep edits scoped to the workspace the user asked about.
3. **Protect privacy and secrets.** Never copy credentials, API keys, tokens, cookies, or unrelated private files into the task brief or command arguments.

## Step 1: Locate the Portable Runner

The bundled runner script is located relative to this `SKILL.md` file at:

- `./scripts/agy-bridge-runner.mjs`

If the user explicitly configured a custom `antigravityBridge.runnerScriptPath` or asked to use their own runner, follow their preference. Otherwise run the portable Node.js runner above with `node`.

## Step 2: Check Setup If Needed

Before the first run (or if a launch fails), run:

```bash
node <runner> doctor --json
```

If `cli_found` is `false` or `cli_supported` is `false`, tell the user to install Google Antigravity CLI (`agy`) on `PATH` or set `AGY_EXE` (or pass `--cli-path <path-to-agy.exe>` for shell runs; `antigravityBridge.cliPath` configures VS Code's built-in commands), or run **Antigravity: Check Setup (Doctor)** in VS Code, and stop.

## Step 3: Run the Task

1. For multi-line or complex tasks, write the brief to a temporary UTF-8 file and pass `--brief-file <path>` (avoid raw shell escaping of user prose). For short one-line tasks, `--brief "<task>"` is acceptable.
2. Choose the narrowest safe mode:
   - Design/implementation planning (writes a plan without editing workspace files): `--mode plan`
   - User explicitly asked for workspace code edits: `--mode accept-edits`
   - Read-only Q&A, code review, or general tasks following `agy`'s default policy: omit `--mode` (and state in the brief not to edit files if read-only)
3. Always pass `--cwd <target_workspace>` and `--origin-workspace <current_workspace>` so **Antigravity Bridge** routes Live Progress, status bar activity, and diffs to the submitting VS Code window (if the user configured a custom runs directory, also set `AGY_RUN_RUNS_DIR` or pass `--runs-dir <dir>`). When delegating from the VS Code Agents Window or parallel chats, also pass a unique `--run-id <unique_id>` (and `--origin-chat-uri <uri>` / `--origin-chat-id <id>` if available) so the Agents Window per-chat task view immediately isolates and follows this chat's run:

```bash
node <runner> run --cwd "<target_workspace>" --origin-workspace "<current_workspace>" --run-id "<unique_run_id>" --brief-file "<brief_file>" --json
```

Optional flags: `--mode <plan|accept-edits|auto>`, `--model <slug>`, `--effort <low|medium|high|xhigh|max>`, `--sandbox`, `--scratch`, `--runs-dir <dir>`, `--run-id <id>`, `--origin-chat-uri <uri>`, `--origin-session-uri <uri>`, `--origin-chat-id <id>`, `--cli-path <path>`, `--resume <conversation_id>`.

## Step 4: Report the Result Concisely

Parse the final JSON summary (or `<run_dir>/summary.json` and `<run_dir>/response.md`) and report:

- **Status & model:** `status`, active `model` (note any `warnings` such as `MODEL_SELECTION_MISMATCH`)
- **Run ID & location:** `run_id` / `run_dir`
- **Changes summary:** added / modified / deleted counts (if any) and remind the user they can review diffs and **Keep** or **Undo** in **Source Control → Antigravity Changes** / the **Antigravity** Activity Bar view (Editor mode), or in the **Antigravity Chat Task View** (Agents Window)
- **Answer / next steps:** concise summary of `response.md` (or exact `detail` if `status` is not `ok`)

Clean up any temporary brief file you created after the run finishes.
