# Contributing to Antigravity Bridge

Thanks for your interest! Bug reports, protocol improvements, and focused pull requests are welcome.
For larger UI or protocol changes, please open an [issue](https://github.com/MusingZone/antigravity-vscode-bridge/issues) first so we can align on the design.

## Development setup

Requirements:

- Windows, macOS, or Linux (Windows recommended for testing `Win32_Process` cancellation verification).
- Node.js 22 LTS or newer.
- VS Code 1.100.0 or newer (1.109.0+ for `/gemini` Agent Skill discovery).
- Python 3.10+ *(optional — only needed if testing a custom Python `runnerScriptPath`; built-in SHA-256 Undo and `npm test` run in pure Node.js)*.

```bash
git clone https://github.com/MusingZone/antigravity-vscode-bridge.git
cd antigravity-vscode-bridge
npm ci
npm test
npm run package
```

`npm run package` outputs `dist/antigravity-vscode-bridge-<version>.vsix`.

## Architecture & coding rules

1. **100% Stable VS Code APIs only:**
   - Do not add `enabledApiProposals` or rely on Proposed APIs gated by VS Code's `product.json`. The extension must activate cleanly on standard VS Code Stable builds.
   - Keep `"dependencies"` empty in `package.json`; runtime code uses only Node.js built-ins and the `vscode` API.
2. **Keep `src/core/` free of `vscode` imports:**
   - Parsing, workspace ownership, tree fingerprinting, timeline modeling, panel reuse selection, snapshot diffing, notification classification, and toast deduplication belong in `src/core/*.ts` so they remain directly testable under `node --test` without an Electron host.
3. **Preserve extension identity & non-disruptive UX:**
   - Keep `"publisher": "MusingZone"` and `"name": "antigravity-vscode-bridge"`: the extension ID `MusingZone.antigravity-vscode-bridge` is how the Marketplace delivers updates. Never rename command, view or setting IDs without a migration.
   - Never steal editor focus during background refreshes or auto-open transitions (`preserveFocus: true`, respecting `getActiveViewColumn()`), and keep routine completions silent under `"problems"` mode.
4. **Tests & privacy hygiene required:**
   - Run `npm test` and `npm run package` before opening a PR.
   - Never commit hardcoded OS user-profile paths, cloud-synced directory paths, corporate hostnames, internal proxy URLs, non-public emails, or real run transcripts. Use generic placeholders (`%USERPROFILE%`, `~`, `<workspace>`, `C:\Home\demo`) in docs and test fixtures.

## License

By contributing, you agree that your contribution will be licensed under the [MIT License](LICENSE).
