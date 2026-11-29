# Releasing Antigravity Bridge

Checklist for building and cutting a tagged GitHub release of `MusingZone/antigravity-vscode-bridge`.

> **Publisher ID note:** `package.json` intentionally keeps `"publisher": "local"` so the extension ID remains `local.antigravity-bridge` for side-loaded VSIX installations without breaking existing local setups or `globalState` history. Releases are distributed as `.vsix` assets on GitHub Releases rather than published to the Visual Studio Marketplace.

## Versioning rules

This project follows [Semantic Versioning](https://semver.org/):

- **Patch (`0.2.x`):** Bug fixes, transient file-lock/polling hardening, UI layout polish, notification tuning, or documentation updates.
- **Minor (`0.x.0`):** New views, commands, settings, or backward-compatible additions to the [Run Directory Protocol](docs/RUN-DIRECTORY-PROTOCOL.md).
- **Major (`x.0.0`):** Breaking changes to settings keys, command IDs, or run-directory schema requirements.

## Pre-release checklist

1. Bump `"version"` in `package.json` (for example `npm version patch --no-git-tag-version`).
2. Move `[Unreleased]` notes into a dated `## [X.Y.Z] - YYYY-MM-DD` section in `CHANGELOG.md`.
3. Run a clean install, compile, unit test suite, and VSIX build:
   ```bash
   npm ci
   npm test
   npm run package
   ```
4. Inspect the packaged VSIX contents to verify no `src/`, `docs/`, `dist/`, `out/test/`, `.map`, or private notes leaked into the archive:
   ```bash
   npx @vscode/vsce ls
   ```
5. Compute and record the SHA-256 checksum of `dist/antigravity-bridge-X.Y.Z.vsix`:
   ```powershell
   Get-FileHash .\dist\antigravity-bridge-X.Y.Z.vsix -Algorithm SHA256
   ```
6. Run a privacy and secret check across tracked files before committing to verify no personal profile paths, cloud-sync folders, internal hostnames, maintainer local notes, or tokens are staged.
7. Commit, tag, push with the `MusingZone` GitHub account, and attach the `.vsix` to a GitHub Release:
   ```bash
   git status
   git add -p
   git commit -m "chore: release vX.Y.Z"
   git push origin main
   git tag vX.Y.Z
   git push origin vX.Y.Z
   gh release create vX.Y.Z dist/antigravity-bridge-X.Y.Z.vsix --title "vX.Y.Z" --notes-from-tag
   ```
8. Archive older `.vsix` builds under `dist/archive/` locally (`dist/` is git-ignored).
