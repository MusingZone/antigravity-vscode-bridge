// Packages the extension VSIX into dist/antigravity-vscode-bridge-<version>.vsix using
// local ./node_modules/@vscode/vsce, AGY_BRIDGE_DEPS, or npx fallback.
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
const distDir = path.join(projectRoot, 'dist');
fs.mkdirSync(distDir, { recursive: true });

const outPath = path.join(distDir, `${pkg.name}-${pkg.version}.vsix`);
const extraArgs = process.argv.slice(2);

const candidateNodeModules = [
  path.join(projectRoot, 'node_modules'),
  process.env.AGY_BRIDGE_DEPS ? path.join(process.env.AGY_BRIDGE_DEPS, 'node_modules') : '',
  path.join(os.tmpdir(), 'agy-bridge-deps', 'node_modules'),
].filter(Boolean);

const vsceBinCandidates = candidateNodeModules.flatMap(dir => [
  path.join(dir, '@vscode', 'vsce', 'vsce'),
  path.join(dir, '@vscode', 'vsce', 'out', 'main.js'),
]);
const localVsce = vsceBinCandidates.find(p => fs.existsSync(p));

const vsceArgs = ['package', '--no-dependencies', '-o', outPath, ...extraArgs];

const res = localVsce
  ? spawnSync(process.execPath, [localVsce, ...vsceArgs], {
      cwd: projectRoot,
      stdio: 'inherit',
      windowsHide: true,
    })
  : spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--yes', '@vscode/vsce', ...vsceArgs], {
      cwd: projectRoot,
      stdio: 'inherit',
      shell: process.platform === 'win32',
      windowsHide: true,
    });

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}
console.log(`Packaged VSIX -> ${path.relative(projectRoot, outPath)}`);
