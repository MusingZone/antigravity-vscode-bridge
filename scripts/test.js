// Runs compiled unit test files under out/test/unit/ via Node's built-in test
// runner by expanding *.test.js explicitly (portable across Node 20/22+ and OSes).
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const unitTestRoot = path.join(projectRoot, 'out', 'test', 'unit');

function collectTestFiles(dir, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      out.push(path.relative(projectRoot, fullPath).split(path.sep).join('/'));
    }
  }
}

if (!fs.existsSync(unitTestRoot) || !fs.statSync(unitTestRoot).isDirectory()) {
  console.error(
    `ERROR: compiled unit test directory not found: ${path.relative(projectRoot, unitTestRoot)}. Run \`npm run compile\` first.`,
  );
  process.exit(1);
}

const testFiles = [];
collectTestFiles(unitTestRoot, testFiles);
testFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

if (testFiles.length === 0) {
  console.error(
    `ERROR: no *.test.js files found under ${path.relative(projectRoot, unitTestRoot)}. Run \`npm run compile\` first.`,
  );
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const res = spawnSync(process.execPath, ['--test', ...extraArgs, ...testFiles], {
  cwd: projectRoot,
  stdio: 'inherit',
  windowsHide: true,
});

if (res.error) {
  console.error(`ERROR: failed to launch test runner: ${res.error.message}`);
  process.exit(1);
}
if (res.signal) {
  console.error(`ERROR: test runner terminated by signal ${res.signal}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
