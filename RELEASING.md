# Releasing Antigravity Bridge

Maintainer checklist for `MusingZone.antigravity-vscode-bridge`. A pushed `v*` tag does the rest: the [Release workflow](.github/workflows/release.yml) runs the 3-OS tests, builds the VSIX, attaches it to a GitHub release and publishes it to the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=MusingZone.antigravity-vscode-bridge). Installed copies then update through VS Code itself.

## One-time setup

1. **Publisher:** `MusingZone` on <https://marketplace.visualstudio.com/manage>. It must equal `"publisher"` in `package.json`.
2. **Trusted Publishing** (no stored token): on the publisher page, **Trusted Publishing → Create** with
   - Repository owner `MusingZone`, repository `antigravity-vscode-bridge`, workflow `release.yml`, environment empty.

   `release.yml` already has `id-token: write` and runs `vsce publish --oidc`. See the [official guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#secure-automated-publishing-to-visual-studio-marketplace).

## Versioning

[Semantic Versioning](https://semver.org/): patch for fixes and polish, minor for new commands, views, settings or backward-compatible [Run Directory Protocol](docs/RUN-DIRECTORY-PROTOCOL.md) additions, major for breaking IDs or schema. The extension ID, command IDs, view IDs and setting keys are public contracts.

## Release

1. Bump `"version"` in `package.json` and `package-lock.json` (`npm version <x.y.z> --no-git-tag-version`).
2. Add a `## [x.y.z] - YYYY-MM-DD` section to `CHANGELOG.md`. The workflow uses it as the release notes and fails without it.
3. Verify locally:
   ```bash
   npm ci
   npm test
   npm run package
   npx @vscode/vsce ls        # no src/, docs/, out/test/, *.map or private notes
   ```
4. Install `dist/antigravity-vscode-bridge-x.y.z.vsix` and try it before tagging.
5. Check that no personal paths, internal hostnames or tokens are staged.
6. Commit, tag and push as `MusingZone`:
   ```bash
   git commit -am "Release x.y.z: <headline>"
   git tag vx.y.z
   git push origin main vx.y.z
   ```
7. Watch the run (`gh run watch`). The workflow refuses a tag that differs from `package.json`. The Marketplace listing can lag a few minutes behind a successful publish.

If publishing fails after the GitHub release was created, fix the cause and re-run the workflow: the release step uploads with `--clobber` and `vsce publish --skip-duplicate` ignores versions already published. Never re-use a version number that reached the Marketplace.