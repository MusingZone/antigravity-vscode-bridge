// Compiles TypeScript sources using local ./node_modules/typescript or an optional
// external dependency cache (AGY_BRIDGE_DEPS or <tmpdir>/agy-bridge-deps).
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const candidateNodeModules = [
  path.join(projectRoot, 'node_modules'),
  process.env.AGY_BRIDGE_DEPS ? path.join(process.env.AGY_BRIDGE_DEPS, 'node_modules') : '',
  path.join(os.tmpdir(), 'agy-bridge-deps', 'node_modules'),
].filter(Boolean);

const nmDir = candidateNodeModules.find(dir =>
  fs.existsSync(path.join(dir, 'typescript', 'bin', 'tsc')),
);
if (!nmDir) {
  console.error('ERROR: typescript not found. Run `npm install` or set AGY_BRIDGE_DEPS.');
  process.exit(1);
}

const tscBin = path.join(nmDir, 'typescript', 'bin', 'tsc');
const typesDir = path.join(nmDir, '@types');

fs.rmSync(path.join(projectRoot, 'out'), { recursive: true, force: true });

const res = spawnSync(
  process.execPath,
  [
    tscBin,
    '-p',
    path.join(projectRoot, 'tsconfig.json'),
    '--typeRoots',
    typesDir,
    '--types',
    'node,vscode',
  ],
  {
    cwd: projectRoot,
    stdio: 'inherit',
    windowsHide: true,
  },
);

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}
console.log('TypeScript compilation succeeded -> out/');
