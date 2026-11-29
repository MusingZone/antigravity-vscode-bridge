#!/usr/bin/env node
/**
 * Renders deterministic screenshots of the real Live Progress Webview HTML
 * (`src/liveProgressPanel.ts` -> `out/liveProgressPanel.js`) against synthetic demo runs
 * with VS Code Dark Modern theme CSS variables via headless Edge/Chrome, annotated replicas of
 * the Runs sidebar and the "Antigravity Changes" Source Control view, and optionally the
 * 256x256 `media/icon.png` rendered from its source `media/icon.svg`.
 *
 * Usage:
 *   npm run compile && node scripts/screenshots.js
 *   node scripts/screenshots.js --with-icon   # docs images + media/icon.png
 *   node scripts/screenshots.js --icon-only   # media/icon.png only
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const Module = require('module');
const path = require('path');
const { pathToFileURL } = require('url');

const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(REPO_ROOT, 'out');
const DOCS_IMAGES_DIR = path.join(REPO_ROOT, 'docs', 'images');
const MEDIA_DIR = path.join(REPO_ROOT, 'media');
const WITH_ICON = process.argv.includes('--with-icon');
const ICON_ONLY = process.argv.includes('--icon-only');

if (!fs.existsSync(path.join(OUT_DIR, 'liveProgressPanel.js'))) {
  console.error('ERROR: out/liveProgressPanel.js not found. Run `npm run compile` first.');
  process.exit(1);
}

const { createBundleTranslator, formatL10nMessage, setCoreTranslator } = require(
  path.join(OUT_DIR, 'core', 'l10n.js'),
);
const {
  buildLiveProgressViewModel,
  formatCompactModelLabel,
  formatRunStatusLabel,
} = require(path.join(OUT_DIR, 'core', 'liveProgressModel.js'));
const { formatDuration, formatWarningSummary, isCriticalWarningCode } = require(
  path.join(OUT_DIR, 'core', 'runParser.js'),
);

// Load compiled `out/liveProgressPanel.js` with a minimal `vscode` stub so we reuse the
// exact production `buildLiveProgressHtml()` and `extractLiveProgressMetaPayload()` functions.
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'vscode') {
    return {
      l10n: { t: formatL10nMessage },
      ViewColumn: { One: 1, Two: 2, Beside: -2 },
    };
  }
  return origLoad.call(this, request, parent, isMain);
};

let liveProgressPanelMod;
try {
  liveProgressPanelMod = require(path.join(OUT_DIR, 'liveProgressPanel.js'));
} finally {
  Module._load = origLoad;
}

const {
  buildLiveProgressHtml,
  buildLiveProgressWebviewStrings,
  extractLiveProgressMetaPayload,
} = liveProgressPanelMod;

const zhBundle = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'l10n', 'bundle.l10n.zh-cn.json'), 'utf8'),
);

// VS Code Dark Modern theme custom property defaults for authentic offline rendering
const VSCODE_DARK_THEME_CSS = `
  :root {
    --vscode-editor-background: #1f1f1f;
    --vscode-editor-foreground: #cccccc;
    --vscode-descriptionForeground: #9d9d9d;
    --vscode-sideBar-background: #181818;
    --vscode-editorWidget-background: #202020;
    --vscode-panel-border: #2b2b2b;
    --vscode-widget-border: #303031;
    --vscode-list-hoverBackground: #2a2d2e;
    --vscode-badge-background: #4d4d4d;
    --vscode-badge-foreground: #ffffff;
    --vscode-button-secondaryBackground: #313131;
    --vscode-button-secondaryForeground: #cccccc;
    --vscode-button-secondaryHoverBackground: #3c3c3c;
    --vscode-button-background: #0078d4;
    --vscode-button-foreground: #ffffff;
    --vscode-button-hoverBackground: #026ec1;
    --vscode-textLink-foreground: #4daafc;
    --vscode-textLink-activeForeground: #7cc4ff;
    --vscode-focusBorder: #0078d4;
    --vscode-errorForeground: #f85149;
    --vscode-editorWarning-foreground: #cca700;
    --vscode-testing-iconPassed: #73c991;
    --vscode-charts-blue: #3794ff;
    --vscode-charts-purple: #b180d7;
    --vscode-charts-orange: #d18616;
    --vscode-widget-shadow: rgba(0, 0, 0, 0.36);
    --vscode-editor-font-family: "Cascadia Code", Consolas, "Courier New", monospace;
    --vscode-font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif;
  }
  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-thumb { background: rgba(121, 121, 121, 0.4); border-radius: 4px; }
  ::-webkit-scrollbar-track { background: transparent; }
`;

function findBrowserBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }
  throw new Error('No headless Edge or Chrome binary found (set CHROME_BIN to override).');
}

function capturePng(browserBin, htmlPath, outPng, width, height, profileDir, deviceScale = 2, transparent = false) {
  fs.rmSync(outPng, { force: true });
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    '--disable-extensions',
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    `--force-device-scale-factor=${deviceScale}`,
    ...(transparent ? ['--default-background-color=00000000'] : []),
    `--screenshot=${outPng}`,
    pathToFileURL(htmlPath).href,
  ];
  execFileSync(browserBin, args, {
    stdio: 'ignore',
    timeout: 30_000,
    windowsHide: true,
  });
  // On Windows the Edge launcher can exit before the browser process has written the PNG.
  const deadline = Date.now() + 15_000;
  let lastSize = -1;
  while (Date.now() < deadline) {
    const size = fs.existsSync(outPng) ? fs.statSync(outPng).size : 0;
    if (size > 0 && size === lastSize) {
      break;
    }
    lastSize = size;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  if (!fs.existsSync(outPng) || fs.statSync(outPng).size === 0) {
    throw new Error(`Headless browser did not produce screenshot: ${outPng}`);
  }
}

// ─── Synthetic Demo Fixtures (100% fictional, zero personal/internal info) ───

const FIXED_STARTED_EPOCH = 1795852800; // 2026-11-28T08:00:00Z
const RUNNING_ELAPSED_SEC = 84;
const RUNNING_FROZEN_NOW_MS = (FIXED_STARTED_EPOCH + RUNNING_ELAPSED_SEC) * 1000;

function makeRunningFixture(isZh) {
  const run = {
    runId: '20261128-142000-a1b2c3',
    runDir: 'C:\\work\\demo\\.runs\\20261128-142000-a1b2c3',
    source: 'wrapper',
    status: 'running',
    alive: true,
    model: 'gemini-2.5-pro',
    requestedModel: 'gemini-2.5-pro',
    cwd: 'C:\\work\\demo',
    originCwd: 'C:\\work\\demo',
    startedEpoch: FIXED_STARTED_EPOCH,
    startedAt: '2026-11-28T14:20:00Z',
    finishedAt: null,
    elapsedSeconds: RUNNING_ELAPSED_SEC,
    lastProgressLine: 'cmd ok (exit 0) (3.4s): npm test',
    lastProgressKind: 'cmd_done',
    lastActivitySummary: 'npm test',
    warnings: [],
    hasCriticalWarning: false,
    summaryDetail: null,
    conversationId: 'demo-conv-001',
    pid: 12000,
    childPid: 12001,
    lockFile: null,
    changeCounts: { added: 1, modified: 2, deleted: 0, total: 3 },
    briefTitle: isZh
      ? '重构 JWT 鉴权中间件并补充滑动窗口限流单测'
      : 'Refactor JWT auth middleware and add sliding-window rate-limit tests',
    hasBrief: true,
    hasResponse: false,
    hasChangesJson: false,
  };

  const records = [
    {
      seq: 1,
      elapsed_s: 0,
      kind: 'start',
      model: 'gemini-2.5-pro',
      line: '[agy 00:00] start run_id=20261128-142000-a1b2c3 model=gemini-2.5-pro',
    },
    {
      seq: 2,
      elapsed_s: 2.1,
      kind: 'init',
      model: 'gemini-2.5-pro',
      permission_mode: 'always-proceed',
      line: '[agy 00:02] init model=gemini-2.5-pro mode=always-proceed',
    },
    {
      seq: 3,
      elapsed_s: 8,
      kind: 'plan',
      step_index: 1,
      text: isZh
        ? '1. 检查鉴权拦截器 2. 支持双密钥平滑轮换 3. 补充限流并发边界单测'
        : '1. Inspect auth guard 2. Support dual-key rotation 3. Add concurrent rate-limit tests',
      line: '[agy 00:08] plan',
    },
    {
      seq: 4,
      elapsed_s: 14,
      kind: 'tool',
      step_index: 2,
      tool: 'read_file',
      target: 'src/auth/middleware.ts',
      line: '[agy 00:14] tool read_file src/auth/middleware.ts',
    },
    {
      seq: 5,
      elapsed_s: 16,
      kind: 'tool',
      step_index: 3,
      tool: 'read_file',
      target: 'src/auth/middleware.ts',
      line: '[agy 00:16] tool read_file src/auth/middleware.ts',
    },
    {
      seq: 6,
      elapsed_s: 18,
      kind: 'tool',
      step_index: 4,
      tool: 'read_file',
      target: 'src/auth/middleware.ts',
      line: '[agy 00:18] tool read_file src/auth/middleware.ts',
    },
    {
      seq: 7,
      elapsed_s: 29,
      kind: 'tool',
      step_index: 5,
      tool: 'grep_search',
      target: 'verifyToken',
      line: '[agy 00:29] tool grep_search verifyToken',
    },
    {
      seq: 8,
      elapsed_s: 42,
      kind: 'file_write',
      step_index: 6,
      tool: 'edit_file',
      file: 'src/auth/middleware.ts',
      line: '[agy 00:42] tool edit_file src/auth/middleware.ts',
    },
    {
      seq: 9,
      elapsed_s: 55,
      kind: 'file_write',
      step_index: 7,
      tool: 'write_file',
      file: 'src/auth/rateLimit.test.ts',
      line: '[agy 00:55] tool write_file src/auth/rateLimit.test.ts',
    },
    {
      seq: 10,
      elapsed_s: 66,
      kind: 'cmd_start',
      step_index: 8,
      tool: 'run_command',
      cmd: 'npm test -- auth',
      line: '[agy 01:06] cmd start: npm test -- auth',
    },
    {
      seq: 11,
      elapsed_s: 70,
      kind: 'cmd_done',
      step_index: 8,
      tool: 'run_command',
      cmd: 'npm test -- auth',
      exit: 0,
      duration_s: 3.4,
      output_tail: 'PASS src/auth/middleware.test.ts (14 tests)\nPASS src/auth/rateLimit.test.ts (8 tests)\nTests: 22 passed, 22 total',
      line: '[agy 01:10] cmd ok (exit 0) (3.4s): npm test -- auth',
    },
    {
      seq: 12,
      elapsed_s: 78,
      kind: 'says',
      step_index: 9,
      text: isZh
        ? '22 项鉴权与限流单测全部通过，正在校验类型定义并整理改动摘要。'
        : 'All 22 auth and rate-limit tests passed. Verifying TypeScript types and preparing the final summary.',
      line: '[agy 01:18] says',
    },
    {
      seq: 13,
      elapsed_s: 84,
      kind: 'heartbeat',
      steps: 9,
      tool_steps: 8,
      active: 'thinking/responding',
      tokens: {
        input_tokens: 42800,
        output_tokens: 3120,
        thinking_tokens: 2450,
        total_tokens: 48370,
      },
      line: '[agy 01:24] heartbeat',
    },
  ];

  return { run, records, canCancel: true, frozenNowMs: RUNNING_FROZEN_NOW_MS };
}

function makeDoneFixture(isZh) {
  const run = {
    runId: '20261128-140500-d4e5f6',
    runDir: 'C:\\work\\demo\\.runs\\20261128-140500-d4e5f6',
    source: 'wrapper',
    status: 'ok_with_warning',
    alive: false,
    model: 'gemini-2.5-flash',
    requestedModel: 'gemini-2.5-pro',
    cwd: 'C:\\work\\demo',
    originCwd: 'C:\\work\\demo',
    startedEpoch: FIXED_STARTED_EPOCH - 900,
    startedAt: '2026-11-28T14:05:00Z',
    finishedAt: '2026-11-28T14:06:12Z',
    elapsedSeconds: 72,
    lastProgressLine: 'done status=ok_with_warning',
    lastProgressKind: 'done',
    lastActivitySummary: null,
    warnings: [
      {
        code: 'MODEL_DOWNGRADE',
        requested_model: 'gemini-2.5-pro',
        fallback_model: 'gemini-2.5-flash',
        reason: 'quota threshold reached',
      },
    ],
    hasCriticalWarning: true,
    summaryDetail: null,
    conversationId: 'demo-conv-002',
    pid: 11800,
    childPid: 11801,
    lockFile: null,
    changeCounts: { added: 0, modified: 2, deleted: 1, total: 3 },
    briefTitle: isZh
      ? '修复缓存层连接池超时泄漏并清理过期适配器'
      : 'Fix cache connection-pool timeout leak and remove deprecated adapter',
    hasBrief: true,
    hasResponse: true,
    hasChangesJson: true,
  };

  const records = [
    {
      seq: 1,
      elapsed_s: 0,
      kind: 'start',
      model: 'gemini-2.5-pro',
      line: '[agy 00:00] start model=gemini-2.5-pro',
    },
    {
      seq: 2,
      elapsed_s: 4,
      kind: 'warning',
      code: 'MODEL_DOWNGRADE',
      line: '[agy 00:04] warning MODEL_DOWNGRADE: gemini-2.5-pro -> gemini-2.5-flash (quota threshold reached)',
    },
    {
      seq: 3,
      elapsed_s: 15,
      kind: 'tool',
      step_index: 2,
      tool: 'read_file',
      target: 'src/cache/pool.ts',
      line: '[agy 00:15] tool read_file src/cache/pool.ts',
    },
    {
      seq: 4,
      elapsed_s: 31,
      kind: 'file_write',
      step_index: 3,
      tool: 'edit_file',
      file: 'src/cache/pool.ts',
      line: '[agy 00:31] tool edit_file src/cache/pool.ts',
    },
    {
      seq: 5,
      elapsed_s: 44,
      kind: 'cmd_failed',
      step_index: 4,
      tool: 'run_command',
      cmd: 'npm test -- pool',
      exit: 1,
      duration_s: 2.1,
      output_tail: 'FAIL src/cache/pool.test.ts\nExpected idle sockets to equal 0, received 1',
      line: '[agy 00:44] cmd FAILED (exit 1) (2.1s): npm test -- pool',
    },
    {
      seq: 6,
      elapsed_s: 58,
      kind: 'file_write',
      step_index: 5,
      tool: 'edit_file',
      file: 'src/cache/pool.ts',
      line: '[agy 00:58] tool edit_file src/cache/pool.ts',
    },
    {
      seq: 7,
      elapsed_s: 67,
      kind: 'cmd_done',
      step_index: 6,
      tool: 'run_command',
      cmd: 'npm test -- pool',
      exit: 0,
      duration_s: 2.3,
      line: '[agy 01:07] cmd ok (exit 0) (2.3s): npm test -- pool',
    },
    {
      seq: 8,
      elapsed_s: 70,
      kind: 'heartbeat',
      steps: 6,
      tool_steps: 5,
      tokens: {
        input_tokens: 28400,
        output_tokens: 1850,
        thinking_tokens: 1200,
        total_tokens: 31450,
      },
      line: '[agy 01:10] heartbeat',
    },
    {
      seq: 9,
      elapsed_s: 72,
      kind: 'done',
      status: 'ok_with_warning',
      duration_s: 72,
      tool_steps: 5,
      changes: { added: 0, modified: 2, deleted: 1, total: 3 },
      line: '[agy 01:12] done status=ok_with_warning',
    },
  ];

  return { run, records, canCancel: false, frozenNowMs: FIXED_STARTED_EPOCH * 1000 };
}

function buildRenderedSceneHtml(fixture, locale) {
  const isZh = locale === 'zh-cn';
  const tr = isZh ? createBundleTranslator(zhBundle) : formatL10nMessage;
  const nonce = '0123456789abcdef0123456789abcdef';

  setCoreTranslator(tr);
  let vm;
  let strings;
  try {
    vm = buildLiveProgressViewModel(fixture.run, fixture.records, {
      canCancel: fixture.canCancel,
      liveChangeCounts: fixture.run.changeCounts,
    });
    strings = buildLiveProgressWebviewStrings(tr);
  } finally {
    setCoreTranslator(null);
  }

  const snapshotMsg = {
    type: 'snapshot',
    meta: extractLiveProgressMetaPayload(vm),
    items: vm.items,
  };
  const safePayload = JSON.stringify(snapshotMsg).replace(/</g, '\\u003c');

  // Inject VS Code Dark Modern theme CSS tokens + deterministic Date.now + acquireVsCodeApi stub
  // using the exact same CSP nonce so production HTML & scripts run unmodified.
  const extraHeadHtml = `  <style nonce="${nonce}">${VSCODE_DARK_THEME_CSS}</style>
  <script nonce="${nonce}">
    (function () {
      const FROZEN_NOW = ${fixture.frozenNowMs};
      Date.now = function () { return FROZEN_NOW; };
      const SNAPSHOT = ${safePayload};
      window.acquireVsCodeApi = function () {
        return {
          postMessage: function (msg) {
            if (msg && msg.type === 'ready') {
              window.dispatchEvent(new MessageEvent('message', { data: SNAPSHOT }));
            }
          },
          getState: function () { return undefined; },
          setState: function () {},
        };
      };
    })();
  </script>`;

  return buildLiveProgressHtml(fixture.run.briefTitle, {
    strings,
    nonce,
    extraHeadHtml,
    bodyClass: 'vscode-dark',
  });
}

// ─── Sidebar & Source Control scenes (static HTML replicas of the VS Code workbench) ───
//
// The Runs tree and "Antigravity Changes" are native VS Code views, so they cannot be
// rendered from extension HTML. These scenes rebuild them with Dark Modern colors, the
// real codicon / Seti glyph outlines and the exact labels, descriptions, icons and menu
// entries produced by src/runMonitor.ts, src/scmView.ts and package.json.
// Codicon outlines: https://github.com/microsoft/vscode-codicons (CC BY 4.0).
// Seti TypeScript glyph: https://github.com/jesseweed/seti-ui (MIT).

const CODICON_PATHS = {
  'files':
    'M5.01 14.99L5.01 14.99L11.73 14.99Q11.47 15.47 11.01 15.73Q10.56 16 10.03 16L10.03 16L5.01 16Q3.89 16 2.99 15.47Q2.08 14.93 1.55 14Q1.01 13.07 1.01 12L1.01 12L1.01 4Q1.01 3.47 1.28 3.01Q1.55 2.56 2.03 2.29L2.03 2.29L2.03 12Q2.03 13.23 2.91 14.11Q3.79 14.99 5.01 14.99ZM13.97 5.44L14.03 5.44L14.03 12Q14.03 12.85 13.44 13.44Q12.85 14.03 12 14.03L12 14.03L5.01 14.03Q4.16 13.97 3.57 13.41Q2.99 12.85 2.99 12L2.99 12L2.99 1.97Q2.99 1.17 3.57 0.59Q4.16 0 5.01 0L5.01 0L8.59 0Q9.23 0 9.65 0.43L9.65 0.43L13.55 4.37Q14.03 4.8 13.97 5.44L13.97 5.44ZM9.01 1.23L9.01 4.48Q9.01 4.69 9.15 4.85Q9.28 5.01 9.49 5.01L9.49 5.01L12.8 5.01L9.01 1.23ZM13.01 12L13.01 12L13.01 5.97L9.49 5.97Q8.85 5.97 8.43 5.55Q8 5.12 8 4.48L8 4.48L8 1.01L5.01 1.01Q4.59 1.01 4.29 1.31Q4 1.6 4 2.03L4 2.03L4 12Q4 12.43 4.29 12.72Q4.59 13.01 5.01 13.01L5.01 13.01L12 13.01Q12.43 13.01 12.72 12.72Q13.01 12.43 13.01 12Z',
  'search':
    'M13.12 13.87L10.03 10.72Q9.28 11.36 8.37 11.68Q7.47 12 6.51 12L6.51 12Q5.01 12 3.73 11.25Q2.45 10.51 1.73 9.25Q1.01 8 1.01 6.51Q1.01 5.01 1.73 3.73Q2.45 2.45 3.73 1.73Q5.01 1.01 6.51 1.01Q8 1.01 9.25 1.73Q10.51 2.45 11.25 3.73Q12 5.01 12 6.51L12 6.51Q12 7.47 11.68 8.37Q11.36 9.28 10.72 10.03L10.72 10.03L13.87 13.12Q13.97 13.28 13.97 13.49Q13.97 13.71 13.84 13.84Q13.71 13.97 13.49 13.97Q13.28 13.97 13.12 13.87L13.12 13.87ZM10.99 6.51L10.99 6.51Q10.99 5.28 10.4 4.24Q9.81 3.2 8.77 2.61Q7.73 2.03 6.51 2Q5.28 1.97 4.24 2.59Q3.2 3.2 2.59 4.24Q1.97 5.28 2 6.51Q2.03 7.73 2.61 8.77Q3.2 9.81 4.24 10.4Q5.28 10.99 6.51 10.99Q7.73 10.99 8.77 10.4Q9.81 9.81 10.4 8.77Q10.99 7.73 10.99 6.51Z',
  'source-control':
    'M13.97 5.49L14.03 5.49Q14.03 4.48 13.28 3.73Q12.53 2.99 11.49 2.99Q10.45 2.99 9.73 3.73Q9.01 4.48 9.01 5.49L9.01 5.49Q9.01 6.4 9.55 7.07Q10.08 7.73 10.93 7.95L10.93 7.95Q10.77 8.37 10.4 8.69Q10.03 9.01 9.49 9.01L9.49 9.01L6.51 9.01Q5.65 9.01 5.01 9.49L5.01 9.49L5.01 4.96Q5.87 4.8 6.43 4.11Q6.99 3.41 6.99 2.51L6.99 2.51Q6.99 1.44 6.27 0.72Q5.55 0 4.51 0Q3.47 0 2.75 0.72Q2.03 1.44 2.03 2.51L2.03 2.51Q1.97 3.41 2.56 4.11Q3.15 4.8 4 4.96L4 4.96L4 11.04Q3.15 11.2 2.59 11.89Q2.03 12.59 2.03 13.49L2.03 13.49Q2.03 14.51 2.75 15.25Q3.47 16 4.51 16Q5.55 16 6.27 15.25Q6.99 14.51 6.99 13.49L6.99 13.49Q6.99 12.64 6.45 11.95Q5.92 11.25 5.07 11.09L5.07 11.09Q5.23 10.61 5.6 10.29Q5.97 9.97 6.51 9.97L6.51 9.97L9.49 9.97Q10.4 9.97 11.09 9.41Q11.79 8.85 11.95 7.95L11.95 7.95Q12.85 7.79 13.41 7.09Q13.97 6.4 13.97 5.49L13.97 5.49ZM2.99 2.51L2.99 2.51Q2.99 1.87 3.44 1.44Q3.89 1.01 4.51 1.01Q5.12 1.01 5.57 1.44Q6.03 1.87 6.03 2.51Q6.03 3.15 5.57 3.57Q5.12 4 4.51 4Q3.89 4 3.44 3.57Q2.99 3.15 2.99 2.51ZM6.03 13.49L6.03 13.49Q6.03 14.13 5.57 14.56Q5.12 14.99 4.51 14.99Q3.89 14.99 3.44 14.56Q2.99 14.13 2.99 13.49Q2.99 12.85 3.44 12.43Q3.89 12 4.51 12Q5.12 12 5.57 12.43Q6.03 12.85 6.03 13.49ZM11.52 6.99L11.52 6.99Q10.88 6.99 10.43 6.56Q9.97 6.13 10 5.49Q10.03 4.85 10.45 4.43Q10.88 4 11.49 4Q12.11 4 12.56 4.43Q13.01 4.85 13.01 5.49Q13.01 6.13 12.56 6.56Q12.11 6.99 11.52 6.99Z',
  'debug-alt':
    'M13.23 9.33L13.23 9.33L8.8 11.79Q8.53 11.31 8 11.09L8 11.09L12.75 8.43Q13.01 8.27 13.01 8Q13.01 7.73 12.75 7.57L12.75 7.57L4.75 3.04Q4.48 2.93 4.24 3.07Q4 3.2 4 3.52L4 3.52L4 6.99Q3.52 6.99 2.99 7.2L2.99 7.2L2.99 3.52Q2.99 2.93 3.33 2.53Q3.68 2.13 4.21 2.03Q4.75 1.92 5.23 2.19L5.23 2.19L13.23 6.67Q13.71 6.99 13.89 7.49Q14.08 8 13.89 8.51Q13.71 9.01 13.23 9.33L13.23 9.33ZM7.84 9.87L6.99 10.72L6.99 12L7.52 12Q7.73 12 7.87 12.13Q8 12.27 8 12.48Q8 12.69 7.87 12.85Q7.73 13.01 7.52 13.01L7.52 13.01L6.99 13.01Q6.99 13.55 6.77 14.08L6.77 14.08L7.84 15.15Q8 15.31 8 15.52Q8 15.73 7.87 15.87Q7.73 16 7.52 16Q7.31 16 7.15 15.84L7.15 15.84L6.24 14.99Q5.87 15.47 5.25 15.73Q4.64 16 4 16Q3.36 16 2.75 15.73Q2.13 15.47 1.76 14.99L1.76 14.99L0.85 15.84Q0.69 16 0.51 16Q0.32 16 0.16 15.87Q0 15.73 0 15.52Q0 15.31 0.16 15.15L0.16 15.15L1.23 14.08Q1.01 13.55 1.01 13.01L1.01 13.01L0.48 13.01Q0.27 13.01 0.13 12.85Q0 12.69 0 12.48Q0 12.27 0.13 12.13Q0.27 12 0.48 12L0.48 12L1.01 12L1.01 10.72L0.16 9.87Q0 9.71 0 9.49Q0 9.28 0.13 9.15Q0.27 9.01 0.48 9.01Q0.69 9.01 0.85 9.12L0.85 9.12L1.71 9.97L2.03 9.97Q2.03 9.17 2.59 8.59Q3.15 8 4 8Q4.85 8 5.44 8.59Q6.03 9.17 6.03 10.03L6.03 10.03L6.29 10.03L7.15 9.12Q7.31 9.01 7.52 9.01Q7.73 9.01 7.87 9.15Q8 9.28 8 9.49Q8 9.71 7.84 9.87L7.84 9.87ZM2.99 10.03L2.99 9.97L5.01 9.97Q5.01 9.6 4.72 9.31Q4.43 9.01 4 9.01Q3.57 9.01 3.28 9.31Q2.99 9.6 2.99 10.03L2.99 10.03ZM6.03 13.01L6.03 10.99L2.03 10.99L2.03 13.01Q2.03 13.81 2.59 14.4Q3.15 14.99 4 14.99Q4.85 14.99 5.44 14.4Q6.03 13.81 6.03 13.01L6.03 13.01Z',
  'extensions':
    'M14.99 4.96L14.99 4.96Q14.99 4.37 14.61 4L14.61 4L12 1.39Q11.63 1.01 11.04 1.01Q10.45 1.01 10.08 1.39L10.08 1.39L8 3.47L8 3.31Q8 2.72 7.6 2.32Q7.2 1.92 6.61 1.92L6.61 1.92L2.4 1.92Q1.81 1.92 1.41 2.32Q1.01 2.72 1.01 3.31L1.01 3.31L1.01 13.6Q1.01 14.19 1.41 14.59Q1.81 14.99 2.4 14.99L2.4 14.99L12.69 14.99Q13.23 14.99 13.65 14.59Q14.08 14.19 14.08 13.6L14.08 13.6L14.08 9.39Q14.08 8.8 13.65 8.4Q13.23 8 12.69 8L12.69 8L12.53 8L14.61 5.92Q14.99 5.55 14.99 4.96ZM2.4 2.88L2.4 2.88L6.61 2.88Q6.77 2.88 6.93 3.01Q7.09 3.15 7.09 3.31L7.09 3.31L7.09 8L1.92 8L1.92 3.31Q1.92 3.15 2.05 3.01Q2.19 2.88 2.4 2.88ZM1.92 13.6L1.92 13.6L1.92 8.91L7.09 8.91L7.09 14.08L2.4 14.08Q2.19 14.08 2.05 13.95Q1.92 13.81 1.92 13.6ZM13.12 9.39L13.12 9.39L13.12 13.6Q13.12 13.81 12.99 13.95Q12.85 14.08 12.69 14.08L12.69 14.08L8 14.08L8 8.91L12.69 8.91Q12.85 8.91 12.99 9.07Q13.12 9.23 13.12 9.39ZM9.55 8L8 8L8 6.45L9.55 8ZM13.92 5.28L13.92 5.28L11.36 7.84Q11.2 8 11.01 8Q10.83 8 10.72 7.84L10.72 7.84L8.11 5.28Q8 5.12 8 4.93Q8 4.75 8.11 4.64L8.11 4.64L10.72 2.03Q10.83 1.92 11.01 1.92Q11.2 1.92 11.36 2.03L11.36 2.03L13.92 4.64Q14.08 4.75 14.08 4.93Q14.08 5.12 13.92 5.28Z',
  'account':
    'M6.03 5.01L6.03 5.01Q6.03 4.16 6.59 3.57Q7.15 2.99 8 2.99Q8.85 2.99 9.41 3.57Q9.97 4.16 9.97 4.99Q9.97 5.81 9.41 6.4Q8.85 6.99 8 6.99Q7.15 6.99 6.59 6.4Q6.03 5.81 6.03 5.01ZM5.49 8L5.49 8L10.51 8Q11.15 8 11.57 8.43Q12 8.85 12 9.49L12 9.49Q12 11.15 10.77 12.11L10.77 12.11Q9.71 13.01 8 13.01Q6.29 13.01 5.23 12.11L5.23 12.11Q4 11.15 4 9.49L4 9.49Q4 8.85 4.43 8.43Q4.85 8 5.49 8ZM8 0L8 0Q5.81 0 3.97 1.07Q2.13 2.13 1.07 3.97Q0 5.81 0 8Q0 10.19 1.07 12.03Q2.13 13.87 3.97 14.93Q5.81 16 8 16Q10.19 16 12.03 14.93Q13.87 13.87 14.93 12.03Q16 10.19 16 8Q16 5.81 14.93 3.97Q13.87 2.13 12.03 1.07Q10.19 0 8 0ZM1.01 8L1.01 8Q1.01 6.08 1.95 4.48Q2.88 2.88 4.48 1.95Q6.08 1.01 8 1.01Q9.92 1.01 11.52 1.95Q13.12 2.88 14.05 4.48Q14.99 6.08 14.99 8Q14.99 9.92 14.05 11.52Q13.12 13.12 11.52 14.05Q9.92 14.99 8 14.99Q6.08 14.99 4.48 14.05Q2.88 13.12 1.95 11.52Q1.01 9.92 1.01 8Z',
  'settings-gear':
    'M8 5.97L8 5.97Q7.15 5.97 6.59 6.56Q6.03 7.15 6.03 8Q6.03 8.85 6.59 9.41Q7.15 9.97 8 9.97Q8.85 9.97 9.44 9.41Q10.03 8.85 10.03 8Q10.03 7.15 9.44 6.56Q8.85 5.97 8 5.97ZM8 9.01L8 9.01Q7.57 9.01 7.28 8.72Q6.99 8.43 6.99 8Q6.99 7.57 7.28 7.28Q7.57 6.99 8 6.99Q8.43 6.99 8.72 7.28Q9.01 7.57 9.01 8Q9.01 8.43 8.72 8.72Q8.43 9.01 8 9.01ZM14.56 9.71L14.56 9.71L13.28 8.64L13.17 8.53Q12.96 8.27 12.99 7.92Q13.01 7.57 13.28 7.36L13.28 7.36L14.56 6.29Q14.77 6.13 14.67 5.87L14.67 5.87Q14.24 4.43 13.23 3.31L13.23 3.31Q13.12 3.15 12.91 3.15L12.91 3.15L12.75 3.2L11.04 3.79L10.93 3.79Q10.61 3.79 10.37 3.6Q10.13 3.41 10.08 3.15L10.08 3.15L9.81 1.49Q9.76 1.23 9.49 1.17L9.49 1.17Q8.75 1.01 8 1.01Q7.25 1.01 6.51 1.17L6.51 1.17Q6.24 1.23 6.19 1.49L6.19 1.49L5.87 3.25Q5.76 3.52 5.55 3.65Q5.33 3.79 5.12 3.79L5.12 3.79Q4.96 3.79 4.8 3.79L4.8 3.79L3.25 3.2L3.09 3.15Q2.88 3.15 2.77 3.31L2.77 3.31Q1.76 4.43 1.33 5.87L1.33 5.87Q1.23 6.13 1.44 6.29L1.44 6.29L2.83 7.47Q3.04 7.73 3.01 8.08Q2.99 8.43 2.72 8.64L2.72 8.64L1.44 9.71Q1.23 9.92 1.33 10.13L1.33 10.13Q1.76 11.57 2.77 12.69L2.77 12.69Q2.88 12.85 3.09 12.85L3.09 12.85L3.25 12.8L4.96 12.21L5.12 12.21Q5.39 12.21 5.63 12.4Q5.87 12.59 5.92 12.85L5.92 12.85L6.19 14.51Q6.24 14.77 6.51 14.83L6.51 14.83Q7.25 14.99 8 14.99Q8.75 14.99 9.49 14.83L9.49 14.83Q9.76 14.77 9.81 14.51L9.81 14.51L10.13 12.75Q10.24 12.48 10.45 12.35Q10.67 12.21 10.93 12.21L10.93 12.21Q11.04 12.21 11.2 12.21L11.2 12.21L12.75 12.8L12.91 12.85Q13.12 12.85 13.23 12.69L13.23 12.69Q14.24 11.57 14.67 10.13L14.67 10.13Q14.77 9.92 14.56 9.71L14.56 9.71ZM12.75 11.73L12.75 11.73L11.52 11.31Q11.2 11.2 10.93 11.2L10.93 11.2Q10.35 11.2 9.87 11.52Q9.39 11.84 9.17 12.37L9.17 12.37L9.12 12.69L8.91 13.92Q8.43 13.97 8 13.97Q7.57 13.97 7.15 13.92L7.15 13.92L6.88 12.69Q6.77 12.05 6.27 11.63Q5.76 11.2 5.12 11.2L5.12 11.2L4.75 11.2L4.48 11.31L3.25 11.73Q2.72 11.04 2.4 10.24L2.4 10.24L3.36 9.39Q3.95 8.91 4 8.16Q4.05 7.41 3.57 6.83L3.57 6.83L3.36 6.61L2.4 5.76Q2.72 4.96 3.25 4.27L3.25 4.27L4.48 4.69Q4.8 4.8 5.12 4.8L5.12 4.8Q5.65 4.8 6.13 4.48Q6.61 4.16 6.83 3.63L6.83 3.63L6.88 3.31L7.15 2.08Q7.57 1.97 8 1.97Q8.43 1.97 8.91 2.08L8.91 2.08L9.12 3.31Q9.23 3.95 9.73 4.37Q10.24 4.8 10.88 4.8L10.88 4.8L11.25 4.8L11.52 4.69L12.75 4.27Q13.28 4.96 13.6 5.76L13.6 5.76L12.64 6.61Q12.05 7.09 12 7.84Q11.95 8.59 12.43 9.17L12.43 9.17L12.64 9.39L13.6 10.19Q13.28 11.04 12.75 11.73L12.75 11.73Z',
  'play':
    'M12.75 7.57L4.75 3.04Q4.48 2.93 4.24 3.07Q4 3.2 4 3.52L4 3.52L4 12.48Q4 12.8 4.24 12.93Q4.48 13.07 4.75 12.96L4.75 12.96L12.75 8.43Q13.01 8.27 13.01 8Q13.01 7.73 12.75 7.57L12.75 7.57ZM2.99 12.48L2.99 3.52Q2.99 2.93 3.33 2.53Q3.68 2.13 4.21 2.03Q4.75 1.92 5.23 2.19L5.23 2.19L13.23 6.67Q13.71 6.99 13.89 7.49Q14.08 8 13.89 8.51Q13.71 9.01 13.23 9.33L13.23 9.33L5.23 13.81Q4.75 14.08 4.21 13.97Q3.68 13.87 3.33 13.47Q2.99 13.07 2.99 12.48L2.99 12.48Z',
  'pulse':
    'M5.76 2.51L5.76 2.51Q5.92 2.51 6.05 2.61Q6.19 2.72 6.24 2.88L6.24 2.88L8.53 11.2L10.29 5.33Q10.29 5.23 10.43 5.12Q10.56 5.01 10.72 5.01Q10.88 5.01 11.01 5.09Q11.15 5.17 11.2 5.33L11.2 5.33L12.32 8L14.03 8Q14.19 8 14.35 8.13Q14.51 8.27 14.51 8.48Q14.51 8.69 14.35 8.85Q14.19 9.01 13.97 9.01L13.97 9.01L12 9.01Q11.68 9.01 11.52 8.69L11.52 8.69L10.83 6.99L8.96 13.12Q8.91 13.28 8.77 13.39Q8.64 13.49 8.48 13.49Q8.32 13.49 8.19 13.39Q8.05 13.28 8 13.12L8 13.12L5.71 4.75L4.48 8.64Q4.43 8.8 4.29 8.91Q4.16 9.01 4 9.01L4 9.01L1.97 9.01Q1.81 9.01 1.65 8.85Q1.49 8.69 1.49 8.48Q1.49 8.27 1.65 8.13Q1.81 8 1.97 8L1.97 8L3.63 8L5.28 2.83Q5.33 2.67 5.47 2.59Q5.6 2.51 5.76 2.51L5.76 2.51Z',
  'diff-multiple':
    'M13.01 12L13.01 12L13.01 4.43Q13.01 3.79 12.59 3.36L12.59 3.36L9.65 0.43Q9.23 0 8.59 0L8.59 0L4 0Q3.15 0 2.56 0.59Q1.97 1.17 1.97 2.03L1.97 2.03L1.97 12Q1.97 12.85 2.56 13.41Q3.15 13.97 4 14.03L4 14.03L10.99 14.03Q11.84 13.97 12.43 13.41Q13.01 12.85 13.01 12L13.01 12ZM2.99 12L2.99 12L2.99 1.97Q2.99 1.6 3.28 1.31Q3.57 1.01 4 1.01L4 1.01L8.59 1.01Q8.8 1.01 8.96 1.12L8.96 1.12L11.84 4.05Q12 4.21 12 4.43L12 4.43L12 12Q12 12.43 11.71 12.72Q11.41 13.01 10.99 13.01L10.99 13.01L4 13.01Q3.57 13.01 3.28 12.72Q2.99 12.43 2.99 12ZM14.99 6.4L14.99 6.4L14.99 12Q14.99 13.07 14.45 14Q13.92 14.93 13.01 15.47Q12.11 16 10.99 16L10.99 16L6.03 16Q5.44 16 4.99 15.73Q4.53 15.47 4.27 14.99L4.27 14.99L10.99 14.99Q12.21 14.99 13.12 14.11Q14.03 13.23 14.03 12L14.03 12L14.03 4.8L14.56 5.33Q14.99 5.81 14.99 6.4ZM9.97 5.49L10.03 5.49Q10.03 5.71 9.87 5.84Q9.71 5.97 9.49 5.97L9.49 5.97L8 5.97L8 7.52Q8 7.68 7.87 7.84Q7.73 8 7.52 8Q7.31 8 7.15 7.84Q6.99 7.68 6.99 7.52L6.99 7.52L6.99 5.97L5.49 5.97Q5.28 5.97 5.15 5.84Q5.01 5.71 5.01 5.49Q5.01 5.28 5.15 5.15Q5.28 5.01 5.49 5.01L5.49 5.01L6.99 5.01L6.99 3.52Q6.99 3.31 7.15 3.15Q7.31 2.99 7.52 2.99Q7.73 2.99 7.87 3.15Q8 3.31 8 3.52L8 3.52L8 5.01L9.49 5.01Q9.71 5.01 9.84 5.15Q9.97 5.28 9.97 5.49L9.97 5.49ZM9.97 10.51L10.03 10.51Q9.97 10.72 9.84 10.85Q9.71 10.99 9.49 10.99L9.49 10.99L5.49 10.99Q5.28 10.99 5.15 10.85Q5.01 10.72 5.01 10.51Q5.01 10.29 5.15 10.13Q5.28 9.97 5.49 9.97L5.49 9.97L9.49 9.97Q9.71 9.97 9.84 10.13Q9.97 10.29 9.97 10.51L9.97 10.51Z',
  'output':
    'M10.08 5.17L5.28 5.17Q5.07 5.17 4.93 5.31Q4.8 5.44 4.8 5.65Q4.8 5.87 4.93 6Q5.07 6.13 5.28 6.13L5.28 6.13L10.08 6.13Q10.29 6.13 10.43 6Q10.56 5.87 10.56 5.65Q10.56 5.44 10.43 5.31Q10.29 5.17 10.08 5.17L10.08 5.17ZM4.8 8.53L4.8 8.53Q4.8 8.32 4.93 8.19Q5.07 8.05 5.28 8.05L5.28 8.05L10.08 8.05Q10.29 8.05 10.43 8.19Q10.56 8.32 10.56 8.53Q10.56 8.75 10.43 8.88Q10.29 9.01 10.08 9.01L10.08 9.01L5.28 9.01Q5.07 9.01 4.93 8.88Q4.8 8.75 4.8 8.53ZM7.2 10.93L5.28 10.93Q5.07 10.93 4.93 11.07Q4.8 11.2 4.8 11.41Q4.8 11.63 4.93 11.76Q5.07 11.89 5.28 11.89L5.28 11.89L7.2 11.89Q7.41 11.89 7.55 11.76Q7.68 11.63 7.68 11.41Q7.68 11.2 7.55 11.07Q7.41 10.93 7.2 10.93L7.2 10.93ZM4.32 0.37L4.32 0.37Q4.11 0.37 3.97 0.51Q3.84 0.64 3.84 0.85L3.84 0.85L3.84 1.33L3.36 1.33Q2.77 1.33 2.35 1.76Q1.92 2.19 1.92 2.77L1.92 2.77L1.92 14.29Q1.92 14.88 2.35 15.31Q2.77 15.73 3.36 15.73L3.36 15.73L9.12 15.73Q9.33 15.73 9.44 15.57L9.44 15.57L13.28 11.73Q13.44 11.63 13.44 11.41L13.44 11.41L13.44 2.77Q13.44 2.19 13.01 1.76Q12.59 1.33 12 1.33L12 1.33L11.52 1.33L11.52 0.85Q11.52 0.64 11.39 0.51Q11.25 0.37 11.04 0.37Q10.83 0.37 10.69 0.51Q10.56 0.64 10.56 0.85L10.56 0.85L10.56 1.33L8.16 1.33L8.16 0.85Q8.16 0.64 8.03 0.51Q7.89 0.37 7.68 0.37Q7.47 0.37 7.33 0.51Q7.2 0.64 7.2 0.85L7.2 0.85L7.2 1.33L4.8 1.33L4.8 0.85Q4.8 0.64 4.67 0.51Q4.53 0.37 4.32 0.37ZM3.36 2.29L12 2.29Q12.21 2.29 12.35 2.43Q12.48 2.56 12.48 2.77L12.48 2.77L12.48 10.93L10.08 10.93Q9.49 10.93 9.07 11.36Q8.64 11.79 8.64 12.37L8.64 12.37L8.64 14.77L3.36 14.77Q3.15 14.77 3.01 14.64Q2.88 14.51 2.88 14.29L2.88 14.29L2.88 2.77Q2.88 2.56 3.01 2.43Q3.15 2.29 3.36 2.29L3.36 2.29ZM10.08 11.89L11.79 11.89L9.6 14.08L9.6 12.37Q9.6 12.16 9.73 12.03Q9.87 11.89 10.08 11.89L10.08 11.89Z',
  'refresh':
    'M2.99 8L2.99 8Q2.99 6.67 3.65 5.49Q4.32 4.32 5.49 3.65Q6.67 2.99 8 2.99L8 2.99Q9.23 2.99 10.27 3.52Q11.31 4.05 12 5.01L12 5.01L10.03 5.01Q9.81 5.01 9.65 5.15Q9.49 5.28 9.49 5.49Q9.49 5.71 9.65 5.87Q9.81 6.03 9.97 6.03L9.97 6.03L13.01 5.97Q13.23 6.03 13.36 5.87Q13.49 5.71 13.49 5.49L13.49 5.49L13.49 2.51Q13.49 2.29 13.36 2.13Q13.23 1.97 13.01 1.97Q12.8 1.97 12.64 2.13Q12.48 2.29 12.48 2.51L12.48 2.51L12.48 4.05Q11.68 3.09 10.51 2.56Q9.33 2.03 8 2.03L8 2.03Q6.35 1.97 4.99 2.8Q3.63 3.63 2.83 4.99Q2.03 6.35 2.03 8Q2.03 9.65 2.83 11.01Q3.63 12.37 4.99 13.17Q6.35 13.97 7.95 13.97Q9.55 13.97 10.85 13.25Q12.16 12.53 12.99 11.31Q13.81 10.08 13.97 8.53L13.97 8.53Q13.97 8.32 13.84 8.16Q13.71 8 13.52 8Q13.33 8 13.17 8.13Q13.01 8.27 12.96 8.48L12.96 8.48Q12.85 9.71 12.16 10.75Q11.47 11.79 10.37 12.4Q9.28 13.01 7.97 13.01Q6.67 13.01 5.49 12.35Q4.32 11.68 3.65 10.51Q2.99 9.33 2.99 8Z',
  'gear':
    'M8 5.97L8 5.97Q7.15 5.97 6.56 6.56Q5.97 7.15 5.97 8Q5.97 8.85 6.56 9.41Q7.15 9.97 8 9.97Q8.85 9.97 9.41 9.41Q9.97 8.85 9.97 8Q9.97 7.15 9.41 6.56Q8.85 5.97 8 5.97ZM8 9.01L8 9.01Q7.57 9.01 7.28 8.72Q6.99 8.43 6.99 8Q6.99 7.57 7.28 7.28Q7.57 6.99 8 6.99Q8.43 6.99 8.72 7.28Q9.01 7.57 9.01 8Q9.01 8.43 8.72 8.72Q8.43 9.01 8 9.01ZM14.56 9.71L14.56 9.71L13.28 8.64L13.17 8.53Q12.96 8.27 12.99 7.92Q13.01 7.57 13.28 7.36L13.28 7.36L14.56 6.29Q14.77 6.13 14.67 5.87L14.67 5.87Q14.24 4.43 13.23 3.31L13.23 3.31Q13.12 3.15 12.91 3.15L12.91 3.15L12.75 3.2L11.04 3.79L10.93 3.79Q10.61 3.79 10.37 3.6Q10.13 3.41 10.08 3.15L10.08 3.15L9.81 1.49Q9.76 1.23 9.49 1.17L9.49 1.17Q8.75 1.01 8 1.01Q7.25 1.01 6.51 1.17L6.51 1.17Q6.24 1.23 6.19 1.49L6.19 1.49L5.87 3.25Q5.76 3.52 5.55 3.65Q5.33 3.79 5.12 3.79L5.12 3.79Q4.96 3.79 4.8 3.79L4.8 3.79L3.25 3.2L3.09 3.15Q2.88 3.15 2.77 3.31L2.77 3.31Q1.76 4.43 1.33 5.87L1.33 5.87Q1.23 6.13 1.44 6.29L1.44 6.29L2.83 7.47Q3.04 7.73 3.01 8.08Q2.99 8.43 2.72 8.64L2.72 8.64L1.44 9.71Q1.23 9.92 1.33 10.13L1.33 10.13Q1.76 11.57 2.77 12.69L2.77 12.69Q2.88 12.85 3.09 12.85L3.09 12.85L3.25 12.8L4.96 12.21L5.12 12.21Q5.39 12.21 5.63 12.4Q5.87 12.59 5.92 12.85L5.92 12.85L6.19 14.51Q6.24 14.77 6.51 14.83L6.51 14.83Q7.25 14.99 8 14.99Q8.75 14.99 9.49 14.83L9.49 14.83Q9.76 14.77 9.81 14.51L9.81 14.51L10.13 12.75Q10.24 12.48 10.45 12.35Q10.67 12.21 10.93 12.21L10.93 12.21Q11.04 12.21 11.2 12.21L11.2 12.21L12.75 12.8L12.91 12.85Q13.12 12.85 13.23 12.69L13.23 12.69Q14.24 11.57 14.67 10.13L14.67 10.13Q14.77 9.92 14.56 9.71L14.56 9.71ZM12.75 11.73L12.75 11.73L11.52 11.31Q11.2 11.2 10.93 11.2L10.93 11.2Q10.35 11.2 9.87 11.52Q9.39 11.84 9.17 12.37L9.17 12.37L9.12 12.69L8.91 13.92Q8.43 13.97 8 13.97Q7.57 13.97 7.09 13.92L7.09 13.92L6.88 12.69Q6.77 12.05 6.27 11.63Q5.76 11.2 5.12 11.2L5.12 11.2L4.75 11.2L4.48 11.31L3.25 11.73Q2.72 11.04 2.4 10.24L2.4 10.24L3.36 9.39Q3.95 8.91 4 8.16Q4.05 7.41 3.57 6.83L3.57 6.83L3.36 6.61L2.4 5.76Q2.72 4.96 3.25 4.27L3.25 4.27L4.48 4.69Q4.8 4.8 5.12 4.8L5.12 4.8Q5.65 4.8 6.13 4.48Q6.61 4.16 6.83 3.63L6.83 3.63L6.88 3.31L7.09 2.08Q7.57 1.97 8 1.97Q8.43 1.97 8.91 2.08L8.91 2.08L9.12 3.31Q9.23 3.95 9.73 4.37Q10.24 4.8 10.88 4.8L10.88 4.8L11.25 4.8L11.52 4.69L12.75 4.27Q13.28 4.96 13.6 5.76L13.6 5.76L12.64 6.61Q12.05 7.09 12 7.84Q11.95 8.59 12.43 9.17L12.43 9.17L12.64 9.39L13.6 10.19Q13.28 11.04 12.75 11.73L12.75 11.73Z',
  'ellipsis':
    'M5.01 8L5.01 8Q5.01 8.43 4.72 8.72Q4.43 9.01 4 9.01Q3.57 9.01 3.28 8.72Q2.99 8.43 2.99 8Q2.99 7.57 3.28 7.28Q3.57 6.99 4 6.99Q4.43 6.99 4.72 7.28Q5.01 7.57 5.01 8ZM9.01 8L9.01 8Q9.01 8.43 8.72 8.72Q8.43 9.01 8 9.01Q7.57 9.01 7.28 8.72Q6.99 8.43 6.99 8Q6.99 7.57 7.28 7.28Q7.57 6.99 8 6.99Q8.43 6.99 8.72 7.28Q9.01 7.57 9.01 8ZM12 9.01L12 9.01Q12.43 9.01 12.72 8.72Q13.01 8.43 13.01 8Q13.01 7.57 12.72 7.28Q12.43 6.99 12 6.99Q11.57 6.99 11.28 7.28Q10.99 7.57 10.99 8Q10.99 8.43 11.28 8.72Q11.57 9.01 12 9.01Z',
  'chevron-right':
    'M6.13 3.15L6.13 3.15Q5.97 3.31 5.97 3.49Q5.97 3.68 6.13 3.84L6.13 3.84L10.29 8L6.13 12.16Q5.97 12.27 5.97 12.48Q5.97 12.69 6.13 12.85Q6.29 13.01 6.51 13.01Q6.72 13.01 6.83 12.85L6.83 12.85L11.36 8.37Q11.52 8.21 11.52 8Q11.52 7.79 11.36 7.63L11.36 7.63L6.83 3.15Q6.72 2.99 6.51 2.99Q6.29 2.99 6.13 3.15Z',
  'chevron-down':
    'M3.15 5.87L3.15 5.87L7.63 10.35Q7.79 10.51 8 10.51Q8.21 10.51 8.37 10.35L8.37 10.35L12.85 5.87Q13.01 5.71 13.01 5.49Q13.01 5.28 12.85 5.15Q12.69 5.01 12.48 5.01Q12.27 5.01 12.16 5.17L12.16 5.17L8 9.28L3.84 5.17Q3.73 5.01 3.52 5.01Q3.31 5.01 3.15 5.15Q2.99 5.28 2.99 5.49Q2.99 5.71 3.15 5.87Z',
  'sync':
    'M14.03 3.52L14.03 3.52L14.03 6.51Q14.03 6.72 13.87 6.85Q13.71 6.99 13.49 6.99L13.49 6.99L10.51 6.99Q10.29 6.99 10.13 6.85Q9.97 6.72 9.97 6.51Q9.97 6.29 10.13 6.13Q10.29 5.97 10.51 5.97L10.51 5.97L12.59 5.97Q12 4.64 10.75 3.81Q9.49 2.99 8 2.99L8 2.99Q6.35 2.99 4.99 4Q3.63 5.01 3.2 6.61L3.2 6.61Q3.15 6.83 3.01 6.91Q2.88 6.99 2.72 6.99L2.72 6.99L2.56 6.99Q2.35 6.93 2.27 6.75Q2.19 6.56 2.24 6.35L2.24 6.35Q2.77 4.43 4.37 3.2Q5.97 1.97 8 1.97L8 1.97Q9.55 2.03 10.85 2.72Q12.16 3.41 13.01 4.69L13.01 4.69L13.01 3.52Q13.01 3.31 13.15 3.15Q13.28 2.99 13.49 2.99Q13.71 2.99 13.87 3.15Q14.03 3.31 14.03 3.52ZM13.39 9.01L13.44 9.01Q13.23 8.96 13.04 9.07Q12.85 9.17 12.8 9.39L12.8 9.39Q12.32 10.99 10.99 12Q9.65 13.01 8 13.01L8 13.01Q6.51 13.01 5.25 12.19Q4 11.36 3.41 10.03L3.41 10.03L5.49 10.03Q5.71 10.03 5.84 9.87Q5.97 9.71 5.97 9.49Q5.97 9.28 5.84 9.15Q5.71 9.01 5.49 9.01L5.49 9.01L2.51 9.01Q2.29 9.01 2.13 9.15Q1.97 9.28 1.97 9.49L1.97 9.49L1.97 12.53Q1.97 12.69 2.13 12.85Q2.29 13.01 2.51 13.01Q2.72 13.01 2.85 12.85Q2.99 12.69 2.99 12.53L2.99 12.53L2.99 11.31Q3.79 12.59 5.12 13.31Q6.45 14.03 8 14.03L8 14.03Q9.97 14.03 11.6 12.8Q13.23 11.57 13.76 9.65L13.76 9.65Q13.81 9.44 13.71 9.25Q13.6 9.07 13.39 9.01L13.39 9.01Z',
  'pass':
    'M6.99 9.28L10.67 5.65Q10.77 5.49 10.99 5.49Q11.2 5.49 11.36 5.65Q11.52 5.81 11.52 6Q11.52 6.19 11.36 6.35L11.36 6.35L7.36 10.35Q7.2 10.51 6.99 10.51Q6.77 10.51 6.67 10.35L6.67 10.35L4.64 8.37Q4.48 8.21 4.48 8Q4.48 7.79 4.64 7.65Q4.8 7.52 5.01 7.52Q5.23 7.52 5.33 7.63L5.33 7.63L6.99 9.28ZM8 1.01L8 1.01Q9.92 1.01 11.52 1.95Q13.12 2.88 14.05 4.48Q14.99 6.08 14.99 8Q14.99 9.92 14.05 11.52Q13.12 13.12 11.52 14.05Q9.92 14.99 8 14.99Q6.08 14.99 4.48 14.05Q2.88 13.12 1.95 11.52Q1.01 9.92 1.01 8Q1.01 6.08 1.95 4.48Q2.88 2.88 4.48 1.95Q6.08 1.01 8 1.01ZM8 1.97L8 1.97Q6.35 1.97 4.99 2.8Q3.63 3.63 2.83 4.99Q2.03 6.35 2.03 8Q2.03 9.65 2.83 11.01Q3.63 12.37 4.99 13.17Q6.35 13.97 8 13.97Q9.65 13.97 11.01 13.17Q12.37 12.37 13.2 11.01Q14.03 9.65 14.03 8Q14.03 6.35 13.2 4.99Q12.37 3.63 11.01 2.8Q9.65 1.97 8 1.97Z',
  'warning':
    'M14.83 11.95L14.83 11.95L9.23 1.71Q9.01 1.39 8.69 1.2Q8.37 1.01 8 1.01Q7.63 1.01 7.31 1.2Q6.99 1.39 6.77 1.71L6.77 1.71L1.17 11.95Q1.01 12.27 1.01 12.64L1.01 12.64Q1.01 13.17 1.41 13.6Q1.81 14.03 2.4 14.03L2.4 14.03L13.6 14.03Q14.19 13.97 14.59 13.57Q14.99 13.17 14.99 12.64L14.99 12.64Q14.99 12.27 14.83 11.95ZM13.6 13.01L13.6 13.01L2.4 13.01Q2.24 13.01 2.13 12.91Q2.03 12.8 2.03 12.67Q2.03 12.53 2.03 12.43L2.03 12.43L7.68 2.19Q7.79 1.97 8 1.97Q8.21 1.97 8.32 2.19L8.32 2.19L13.97 12.43Q14.03 12.53 14.03 12.67Q14.03 12.8 13.89 12.91Q13.76 13.01 13.6 13.01ZM8.75 11.25L8.75 11.25Q8.75 11.57 8.53 11.79Q8.32 12 8 12Q7.68 12 7.47 11.79Q7.25 11.57 7.25 11.25Q7.25 10.93 7.47 10.72Q7.68 10.51 8 10.51Q8.32 10.51 8.53 10.72Q8.75 10.93 8.75 11.25ZM7.52 9.01L7.52 9.01L7.52 5.49Q7.52 5.28 7.65 5.15Q7.79 5.01 8 5.01Q8.21 5.01 8.35 5.15Q8.48 5.28 8.48 5.49L8.48 5.49L8.48 9.01Q8.48 9.23 8.35 9.36Q8.21 9.49 8 9.49Q7.79 9.49 7.65 9.36Q7.52 9.23 7.52 9.01Z',
  'error':
    'M8 1.01L8 1.01Q6.08 1.01 4.48 1.95Q2.88 2.88 1.95 4.48Q1.01 6.08 1.01 8Q1.01 9.92 1.95 11.52Q2.88 13.12 4.48 14.05Q6.08 14.99 8 14.99Q9.92 14.99 11.52 14.05Q13.12 13.12 14.05 11.52Q14.99 9.92 14.99 8Q14.99 6.08 14.05 4.48Q13.12 2.88 11.52 1.95Q9.92 1.01 8 1.01ZM8 13.97L8 13.97Q6.35 13.97 4.99 13.17Q3.63 12.37 2.83 11.01Q2.03 9.65 2.03 8Q2.03 6.35 2.83 4.99Q3.63 3.63 4.99 2.8Q6.35 1.97 8 1.97Q9.65 1.97 11.01 2.8Q12.37 3.63 13.2 4.99Q14.03 6.35 14.03 8Q14.03 9.65 13.2 11.01Q12.37 12.37 11.01 13.17Q9.65 13.97 8 13.97ZM10.83 5.87L10.88 5.87L8.69 8L10.88 10.13Q10.99 10.29 10.99 10.51Q10.99 10.72 10.85 10.85Q10.72 10.99 10.51 10.99Q10.29 10.99 10.13 10.83L10.13 10.83L8 8.69L5.87 10.83Q5.71 10.99 5.49 10.99Q5.28 10.99 5.15 10.85Q5.01 10.72 5.01 10.51Q5.01 10.29 5.12 10.13L5.12 10.13L7.31 8L5.12 5.87Q5.01 5.71 5.01 5.49Q5.01 5.28 5.15 5.15Q5.28 5.01 5.49 5.01Q5.71 5.01 5.87 5.17L5.87 5.17L8 7.31L10.13 5.17Q10.29 5.01 10.51 5.01Q10.72 5.01 10.85 5.15Q10.99 5.28 10.99 5.49Q10.99 5.71 10.83 5.87L10.83 5.87Z',
  'check-all':
    'M12.37 3.63L12.37 3.63Q12.21 3.52 12 3.52Q11.79 3.52 11.63 3.63L11.63 3.63L6.72 8.59L7.41 9.28L12.37 4.37Q12.48 4.21 12.48 4Q12.48 3.79 12.37 3.63ZM5.23 11.52L1.87 8.16Q1.71 8 1.49 8Q1.28 8 1.15 8.13Q1.01 8.27 1.01 8.48Q1.01 8.69 1.17 8.85L1.17 8.85L4.16 11.84Q4.27 12 4.48 12Q4.69 12 4.85 11.84L4.85 11.84L5.23 11.52ZM7.52 12L7.52 12Q7.31 12 7.15 11.84L7.15 11.84L4.16 8.85Q4 8.69 4 8.48Q4 8.27 4.13 8.13Q4.27 8 4.48 8Q4.69 8 4.85 8.16L4.85 8.16L7.52 10.77L14.67 3.63Q14.77 3.52 14.99 3.52Q15.2 3.52 15.36 3.65Q15.52 3.79 15.52 4Q15.52 4.21 15.36 4.37L15.36 4.37L7.84 11.84Q7.68 12 7.52 12L7.52 12Z',
  'git-compare':
    'M7.15 3.84L9.12 5.87Q9.28 6.03 9.49 6.03Q9.71 6.03 9.84 5.87Q9.97 5.71 9.97 5.49Q9.97 5.28 9.87 5.12L9.87 5.12L8.69 4L10.51 4Q11.15 4 11.57 4.43Q12 4.85 12 5.49L12 5.49L12 10.03Q11.15 10.24 10.59 10.93Q10.03 11.63 10.03 12.48L10.03 12.48Q10.03 13.55 10.75 14.27Q11.47 14.99 12.51 14.99Q13.55 14.99 14.27 14.27Q14.99 13.55 14.99 12.48L14.99 12.48Q14.99 11.63 14.43 10.93Q13.87 10.24 13.01 10.03L13.01 10.03L13.01 5.49Q13.01 4.48 12.27 3.73Q11.52 2.99 10.51 2.99L10.51 2.99L8.69 2.99L9.87 1.87Q9.97 1.71 9.97 1.49Q9.97 1.28 9.84 1.15Q9.71 1.01 9.49 1.01Q9.28 1.01 9.12 1.12L9.12 1.12L7.15 3.15Q6.99 3.31 6.99 3.52Q6.99 3.73 7.15 3.84L7.15 3.84ZM14.03 12.48L14.03 12.48Q14.03 13.12 13.57 13.55Q13.12 13.97 12.51 13.97Q11.89 13.97 11.44 13.55Q10.99 13.12 10.99 12.51Q10.99 11.89 11.44 11.44Q11.89 10.99 12.51 10.99Q13.12 10.99 13.57 11.44Q14.03 11.89 14.03 12.48ZM5.97 3.52L6.03 3.52Q6.03 4.37 5.44 5.07Q4.85 5.76 4 5.97L4 5.97L4 10.51Q4 11.15 4.43 11.57Q4.85 12 5.49 12L5.49 12L7.31 12L6.13 10.88Q5.97 10.72 5.97 10.51Q5.97 10.29 6.13 10.13Q6.29 9.97 6.51 9.97Q6.72 9.97 6.88 10.13L6.88 10.13L8.85 12.16Q9.01 12.27 9.01 12.48Q9.01 12.69 8.85 12.85L8.85 12.85L6.88 14.88Q6.72 14.99 6.51 14.99Q6.29 14.99 6.13 14.85Q5.97 14.72 5.97 14.51Q5.97 14.29 6.13 14.13L6.13 14.13L7.31 13.01L5.49 13.01Q4.48 13.01 3.73 12.27Q2.99 11.52 2.99 10.51L2.99 10.51L2.99 5.97Q2.13 5.76 1.57 5.07Q1.01 4.37 1.01 3.52L1.01 3.52Q1.01 2.45 1.73 1.73Q2.45 1.01 3.49 1.01Q4.53 1.01 5.25 1.73Q5.97 2.45 5.97 3.52L5.97 3.52ZM5.01 3.52L5.01 3.52Q5.01 2.88 4.56 2.43Q4.11 1.97 3.49 1.97Q2.88 1.97 2.45 2.43Q2.03 2.88 2.03 3.49Q2.03 4.11 2.45 4.56Q2.88 5.01 3.49 5.01Q4.11 5.01 4.56 4.56Q5.01 4.11 5.01 3.52Z',
  'book':
    'M5.97 1.97L2.51 1.97Q1.87 1.97 1.44 2.43Q1.01 2.88 1.01 3.52L1.01 3.52L1.01 12.48Q1.01 13.12 1.44 13.55Q1.87 13.97 2.51 13.97L2.51 13.97L6.03 13.97Q6.61 14.03 7.12 13.73Q7.63 13.44 8 13.01L8 13.01Q8.37 13.44 8.88 13.73Q9.39 14.03 9.97 14.03L9.97 14.03L13.49 14.03Q14.13 13.97 14.56 13.55Q14.99 13.12 14.99 12.48L14.99 12.48L14.99 3.52Q14.99 2.88 14.56 2.43Q14.13 1.97 13.49 1.97L13.49 1.97L10.03 1.97Q9.39 1.97 8.88 2.27Q8.37 2.56 8 2.99L8 2.99Q7.63 2.56 7.12 2.27Q6.61 1.97 5.97 1.97L5.97 1.97ZM7.52 4.48L7.52 4.48L7.52 11.52Q7.52 12.11 7.07 12.56Q6.61 13.01 6.03 13.01L6.03 13.01L2.51 13.01Q2.29 13.01 2.13 12.85Q1.97 12.69 1.97 12.48L1.97 12.48L1.97 3.52Q2.03 3.31 2.16 3.15Q2.29 2.99 2.51 2.99L2.51 2.99L6.03 2.99Q6.61 2.99 7.07 3.44Q7.52 3.89 7.52 4.48ZM8.48 11.52L8.48 11.52L8.48 4.48Q8.48 3.89 8.93 3.44Q9.39 2.99 9.97 2.99L9.97 2.99L13.49 2.99Q13.71 2.99 13.87 3.15Q14.03 3.31 14.03 3.52L14.03 3.52L14.03 12.48Q14.03 12.69 13.87 12.85Q13.71 13.01 13.49 13.01L13.49 13.01L10.03 13.01Q9.39 13.01 8.93 12.56Q8.48 12.11 8.48 11.52Z',
  'stop-circle':
    'M9.97 5.01L6.03 5.01Q5.6 5.01 5.31 5.31Q5.01 5.6 5.01 6.03L5.01 6.03L5.01 9.97Q5.01 10.4 5.31 10.69Q5.6 10.99 6.03 10.99L6.03 10.99L10.03 10.99Q10.4 10.99 10.69 10.69Q10.99 10.4 10.99 9.97L10.99 9.97L10.99 5.97Q10.99 5.6 10.69 5.31Q10.4 5.01 9.97 5.01L9.97 5.01ZM1.01 8L1.01 8Q1.01 6.08 1.95 4.48Q2.88 2.88 4.48 1.95Q6.08 1.01 8 1.01Q9.92 1.01 11.52 1.95Q13.12 2.88 14.05 4.48Q14.99 6.08 14.99 8Q14.99 9.92 14.05 11.52Q13.12 13.12 11.52 14.05Q9.92 14.99 8 14.99Q6.08 14.99 4.48 14.05Q2.88 13.12 1.95 11.52Q1.01 9.92 1.01 8ZM8 2.03L8 1.97Q6.35 1.97 4.99 2.8Q3.63 3.63 2.83 4.99Q2.03 6.35 2.03 8Q2.03 9.65 2.83 11.01Q3.63 12.37 4.99 13.17Q6.35 13.97 8 13.97Q9.65 13.97 11.01 13.17Q12.37 12.37 13.2 11.01Q14.03 9.65 14.03 8Q14.03 6.35 13.2 4.99Q12.37 3.63 11.01 2.8Q9.65 1.97 8 2.03L8 2.03Z',
  'markdown':
    'M9.01 3.52L9.01 3.52L9.01 11.52Q9.01 11.73 8.85 11.87Q8.69 12 8.48 12Q8.27 12 8.13 11.87Q8 11.73 8 11.52L8 11.52L8 4.85L5.39 7.84Q5.23 8 4.99 8Q4.75 8 4.64 7.84L4.64 7.84L2.03 4.85L2.03 11.52Q2.03 11.73 1.87 11.87Q1.71 12 1.49 12Q1.28 12 1.15 11.87Q1.01 11.73 1.01 11.52L1.01 11.52L1.01 3.52Q1.01 3.36 1.09 3.23Q1.17 3.09 1.33 3.04L1.33 3.04Q1.65 2.93 1.87 3.15L1.87 3.15L5.01 6.72L8.11 3.15Q8.37 2.93 8.69 3.04L8.69 3.04Q8.8 3.09 8.91 3.23Q9.01 3.36 9.01 3.52ZM14.88 9.17L14.88 9.12Q14.72 9.01 14.51 9.01Q14.29 9.01 14.13 9.12L14.13 9.12L13.01 10.29L13.01 3.52Q13.01 3.31 12.85 3.15Q12.69 2.99 12.51 2.99Q12.32 2.99 12.16 3.15Q12 3.31 12 3.52L12 3.52L12 10.29L10.88 9.17Q10.72 9.01 10.51 9.01Q10.29 9.01 10.16 9.15Q10.03 9.28 10.03 9.49Q10.03 9.71 10.13 9.87L10.13 9.87L12.16 11.84Q12.21 11.95 12.51 11.95Q12.8 11.95 12.85 11.84L12.85 11.84L14.88 9.87Q14.99 9.71 14.99 9.49Q14.99 9.28 14.88 9.17L14.88 9.17Z',
  'info':
    'M8.48 10.51L8.48 7.52Q8.48 7.31 8.35 7.15Q8.21 6.99 8 6.99Q7.79 6.99 7.65 7.15Q7.52 7.31 7.52 7.52L7.52 7.52L7.52 10.51Q7.52 10.72 7.65 10.85Q7.79 10.99 8 10.99Q8.21 10.99 8.35 10.85Q8.48 10.72 8.48 10.51L8.48 10.51ZM8.75 5.49L8.75 5.49Q8.75 5.81 8.53 6.03Q8.32 6.24 8 6.24Q7.68 6.24 7.47 6.03Q7.25 5.81 7.25 5.49Q7.25 5.17 7.47 4.96Q7.68 4.75 8 4.75Q8.32 4.75 8.53 4.96Q8.75 5.17 8.75 5.49ZM8 1.01L8 1.01Q6.08 1.01 4.48 1.95Q2.88 2.88 1.95 4.48Q1.01 6.08 1.01 8Q1.01 9.92 1.95 11.52Q2.88 13.12 4.48 14.05Q6.08 14.99 8 14.99Q9.92 14.99 11.52 14.05Q13.12 13.12 14.05 11.52Q14.99 9.92 14.99 8Q14.99 6.08 14.05 4.48Q13.12 2.88 11.52 1.95Q9.92 1.01 8 1.01ZM2.03 8L2.03 8Q1.97 6.35 2.8 4.99Q3.63 3.63 4.99 2.8Q6.35 1.97 8 1.97Q9.65 1.97 11.01 2.8Q12.37 3.63 13.2 4.99Q14.03 6.35 14.03 8Q14.03 9.65 13.2 11.01Q12.37 12.37 11.01 13.17Q9.65 13.97 8 14Q6.35 14.03 4.99 13.2Q3.63 12.37 2.83 11.01Q2.03 9.65 2.03 8Z',
  'folder':
    'M2.03 4.48L2.03 4.48L2.03 5.97L5.6 5.97Q5.81 5.97 5.92 5.87L5.92 5.87L7.31 4.48L5.92 3.15Q5.81 2.99 5.6 2.99L5.6 2.99L3.52 2.99Q2.88 2.99 2.45 3.44Q2.03 3.89 2.03 4.48ZM1.01 11.52L1.01 4.48Q1.01 3.47 1.73 2.75Q2.45 2.03 3.52 2.03L3.52 2.03L5.6 2.03Q6.19 1.97 6.67 2.45L6.67 2.45L8.21 4L12.48 4Q13.55 4 14.27 4.72Q14.99 5.44 14.99 6.51L14.99 6.51L14.99 11.52Q14.99 12.53 14.27 13.25Q13.55 13.97 12.48 13.97L12.48 13.97L3.52 13.97Q2.45 13.97 1.73 13.25Q1.01 12.53 1.01 11.52L1.01 11.52ZM5.6 6.99L2.03 6.99L2.03 11.52Q2.03 12.11 2.45 12.56Q2.88 13.01 3.52 13.01L3.52 13.01L12.48 13.01Q13.12 13.01 13.57 12.56Q14.03 12.11 14.03 11.52L14.03 11.52L14.03 6.51Q14.03 5.87 13.57 5.44Q13.12 5.01 12.48 5.01L12.48 5.01L8.21 5.01L6.67 6.56Q6.19 6.99 5.6 6.99L5.6 6.99Z',
  'folder-opened':
    'M2.03 4.48L2.03 4.48L2.03 9.12L2.93 7.52Q3.31 6.83 4 6.43Q4.69 6.03 5.55 6.03L5.55 6.03L11.89 5.97Q11.73 5.55 11.36 5.28Q10.99 5.01 10.51 5.01L10.51 5.01L6.99 5.01Q6.77 5.01 6.67 4.85L6.67 4.85L4.96 3.15Q4.8 2.99 4.59 2.99L4.59 2.99L3.52 2.99Q2.88 2.99 2.45 3.44Q2.03 3.89 2.03 4.48ZM10.45 13.97L7.09 13.97Q7.04 13.97 6.99 14.03L6.99 14.03L3.52 14.03Q2.45 13.97 1.73 13.25Q1.01 12.53 1.01 11.52L1.01 11.52L1.01 4.48Q1.01 3.47 1.73 2.75Q2.45 2.03 3.52 2.03L3.52 2.03L4.59 2.03Q5.23 1.97 5.65 2.45L5.65 2.45L7.2 4L10.51 4Q11.41 4 12.11 4.59Q12.8 5.17 12.96 6.03L12.96 6.03Q13.76 6.19 14.32 6.77Q14.88 7.36 14.99 8.19Q15.09 9.01 14.67 9.76L14.67 9.76L13.07 12.48Q12.69 13.17 12 13.57Q11.31 13.97 10.45 13.97L10.45 13.97ZM12.48 6.99L5.55 6.99Q4.96 6.99 4.51 7.25Q4.05 7.52 3.79 8L3.79 8L2.19 10.72Q1.92 11.25 2.03 11.76Q2.13 12.27 2.53 12.64Q2.93 13.01 3.52 13.01L3.52 13.01L10.45 13.01Q11.04 13.01 11.49 12.75Q11.95 12.48 12.21 12L12.21 12L13.81 9.23Q14.08 8.75 13.97 8.21Q13.87 7.68 13.47 7.33Q13.07 6.99 12.48 6.99L12.48 6.99Z',
  'check':
    'M5.49 10.83L13.65 3.15Q13.81 2.99 14.03 2.99Q14.24 2.99 14.37 3.15Q14.51 3.31 14.51 3.52Q14.51 3.73 14.35 3.84L14.35 3.84L5.87 11.84Q5.71 12 5.49 12Q5.28 12 5.12 11.84L5.12 11.84L1.65 8.37Q1.49 8.21 1.49 8Q1.49 7.79 1.65 7.65Q1.81 7.52 2 7.52Q2.19 7.52 2.35 7.63L2.35 7.63L5.49 10.83Z',
  'discard':
    'M2.99 7.41L2.99 2.51Q2.99 2.29 3.15 2.13Q3.31 1.97 3.52 1.97Q3.73 1.97 3.87 2.13Q4 2.29 4 2.51L4 2.51L4 6.35L7.15 3.15Q7.95 2.4 8.99 2.13Q10.03 1.87 11.04 2.13Q12.05 2.4 12.83 3.17Q13.6 3.95 13.87 4.99Q14.13 6.03 13.87 7.04Q13.6 8.05 12.85 8.85L12.85 8.85L7.79 13.87Q7.68 13.97 7.47 13.97Q7.25 13.97 7.09 13.84Q6.93 13.71 6.93 13.49Q6.93 13.28 7.09 13.12L7.09 13.12L12.11 8.11Q13.01 7.25 13.01 6Q13.01 4.75 12.13 3.87Q11.25 2.99 10 2.99Q8.75 2.99 7.89 3.89L7.89 3.89L4.75 6.99L8.48 6.99Q8.69 6.99 8.85 7.15Q9.01 7.31 9.01 7.52Q9.01 7.73 8.85 7.87Q8.69 8 8.48 8L8.48 8L3.63 8Q3.36 8 3.17 7.81Q2.99 7.63 2.99 7.41L2.99 7.41Z',
};
const SETI_TS_PATH =
  'M7.74 5.9L7.81 5.9L6.1 5.9L6.1 10.99L4.85 10.99L4.85 5.9L3.15 5.9L3.15 4.99L7.74 4.99L7.74 5.9ZM11.65 9.46L11.65 9.46Q11.65 9.28 11.58 9.15Q11.52 9.02 11.41 8.9L11.41 8.9Q11.31 8.82 11.12 8.72L11.12 8.72Q10.99 8.67 10.67 8.54L10.67 8.54L10.54 8.5Q9.5 8.19 8.9 7.74L8.9 7.74Q8.35 7.28 8.35 6.59L8.35 6.59Q8.35 5.84 9.01 5.39L9.01 5.39Q9.6 4.94 10.58 4.94Q11.57 4.94 12.21 5.5L12.21 5.5Q12.8 6.03 12.8 6.8L12.8 6.8L11.65 6.8Q11.65 6.58 11.58 6.42Q11.5 6.26 11.34 6.1L11.34 6.1Q11.02 5.86 10.54 5.86Q10.06 5.86 9.81 6.05Q9.55 6.24 9.55 6.59L9.55 6.59Q9.55 6.88 9.86 7.1L9.86 7.1Q9.98 7.2 10.24 7.3L10.24 7.3Q10.43 7.38 10.85 7.5L10.85 7.5Q11.82 7.79 12.34 8.23Q12.85 8.67 12.85 9.46L12.85 9.46Q12.85 9.84 12.7 10.15Q12.54 10.46 12.26 10.66L12.26 10.66Q11.65 11.1 10.66 11.1L10.66 11.1Q9.6 11.1 8.94 10.59L8.94 10.59Q8.19 10 8.26 9.15L8.26 9.15L9.46 9.15Q9.46 9.66 9.81 9.95L9.81 9.95Q9.95 10.06 10.19 10.13Q10.43 10.19 10.7 10.19L10.7 10.19Q11.25 10.19 11.46 10L11.46 10Q11.65 9.7 11.65 9.46Z';
const ORIGINAL_ZH_FALLBACKS = { 'command.openSettings': '打开设置' };

function readNls(isZh) {
  const file = isZh ? 'package.nls.zh-cn.json' : 'package.nls.json';
  const nls = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
  return key => {
    const value = nls[key];
    // Guard against a damaged translation (e.g. literal "????") leaking into the docs.
    if (isZh && (!value || /^\?+$/.test(value))) {
      return ORIGINAL_ZH_FALLBACKS[key] || key;
    }
    return value || key;
  };
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function codicon(name, color = 'currentColor', size = 16) {
  const d = CODICON_PATHS[name];
  if (!d) {
    throw new Error(`Unknown codicon: ${name}`);
  }
  return `<svg class="ci" width="${size}" height="${size}" viewBox="0 0 16 16"><path fill="${color}" d="${d}"/></svg>`;
}

function activityBarGlyph() {
  const svg = fs.readFileSync(path.join(MEDIA_DIR, 'antigravity.svg'), 'utf8');
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

const DARK_MODERN = {
  activityBar: '#181818',
  activityFg: '#d7d7d7',
  activityInactive: '#868686',
  activityActiveBorder: '#0078d4',
  badgeBg: '#0078d4',
  sideBar: '#181818',
  border: '#2b2b2b',
  editor: '#1f1f1f',
  fg: '#cccccc',
  desc: '#9d9d9d',
  hover: '#2a2d2e',
  iconFg: '#cccccc',
  countBadgeBg: '#616161',
  charts: { blue: '#3794ff' },
  error: '#f85149',
  warning: '#cca700',
  passed: '#73c991',
  callout: '#f5a623',
};

const WORKBENCH_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; overflow: hidden; }
  body {
    background: ${DARK_MODERN.editor};
    color: ${DARK_MODERN.fg};
    font-family: "Segoe UI", "Microsoft YaHei UI", "PingFang SC", -apple-system, sans-serif;
    font-size: 13px;
    -webkit-font-smoothing: antialiased;
  }
  .ci { display: block; flex: none; }
  .frame { position: absolute; inset: 0; display: flex; }
  .activitybar {
    width: 48px; flex: none; background: ${DARK_MODERN.activityBar};
    border-right: 1px solid ${DARK_MODERN.border}; display: flex; flex-direction: column;
  }
  .ab-item { position: relative; height: 48px; display: flex; align-items: center; justify-content: center; color: ${DARK_MODERN.activityInactive}; }
  .ab-item.active { color: ${DARK_MODERN.activityFg}; }
  .ab-item.active::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 2px; background: ${DARK_MODERN.activityActiveBorder}; }
  .ab-mask { width: 24px; height: 24px; background: currentColor; -webkit-mask: var(--glyph) center / 24px 24px no-repeat; }
  .ab-badge {
    position: absolute; left: 25px; top: 24px; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 8px;
    background: ${DARK_MODERN.badgeBg}; color: #fff; font-size: 9px; font-weight: 600; line-height: 16px; text-align: center;
  }
  .ab-spacer { flex: 1; }
  .sidebar { flex: none; background: ${DARK_MODERN.sideBar}; border-right: 1px solid ${DARK_MODERN.border}; position: relative; }
  .titlebar { height: 35px; display: flex; align-items: center; padding: 0 8px 0 20px; }
  .title { font-size: 11px; text-transform: uppercase; white-space: nowrap; }
  .title-desc { margin-left: 6px; font-size: 11px; color: ${DARK_MODERN.desc}; white-space: nowrap; }
  .actions { margin-left: auto; display: flex; gap: 0; }
  .act { width: 22px; height: 22px; margin-left: 2px; border-radius: 5px; display: flex; align-items: center; justify-content: center; color: ${DARK_MODERN.iconFg}; }
  .row { position: relative; height: 22px; display: flex; align-items: center; padding-right: 8px; white-space: nowrap; }
  .row.hover { background: ${DARK_MODERN.hover}; }
  .twistie { width: 16px; height: 22px; flex: none; display: flex; align-items: center; justify-content: center; color: ${DARK_MODERN.iconFg}; }
  .icon { width: 16px; height: 22px; flex: none; display: flex; align-items: center; justify-content: center; margin-right: 6px; }
  .labels { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .desc { color: ${DARK_MODERN.desc}; font-size: 12px; margin-left: 6px; }
  .strike .name { text-decoration: line-through; }
  .count { flex: none; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 11px; background: ${DARK_MODERN.countBadgeBg}; color: #f8f8f8; font-size: 11px; line-height: 18px; text-align: center; margin-left: 4px; }
  .inline { display: flex; flex: none; margin-left: 4px; }
  .inline .act { width: 20px; height: 20px; margin-left: 1px; }
  .editor { flex: 1; position: relative; background: ${DARK_MODERN.editor}; }
  .callout {
    position: absolute; width: 20px; height: 20px; border-radius: 10px; background: ${DARK_MODERN.callout}; color: #1b1b1b;
    font: 700 12px/20px "Segoe UI", sans-serif; text-align: center; box-shadow: 0 0 0 2px ${DARK_MODERN.editor};
    z-index: 5;
  }
  .ring { position: absolute; border: 2px solid ${DARK_MODERN.callout}; border-radius: 6px; z-index: 4; }
  .legend { position: absolute; left: 32px; right: 28px; top: 26px; }
  .legend h2 { margin: 0 0 14px; font-size: 15px; font-weight: 600; color: #e6e6e6; }
  .li { display: flex; align-items: flex-start; margin-bottom: 12px; line-height: 18px; }
  .li .callout { position: static; flex: none; margin-right: 10px; box-shadow: none; }
  .li b { font-weight: 600; color: #e6e6e6; }
  .chips { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; color: ${DARK_MODERN.desc}; font-size: 12px; }
  .chip { display: flex; align-items: center; gap: 5px; }
`;

function activityBarHtml(active, badges) {
  const items = [
    { key: 'files', glyph: codicon('files', 'currentColor', 24) },
    { key: 'search', glyph: codicon('search', 'currentColor', 24) },
    { key: 'scm', glyph: codicon('source-control', 'currentColor', 24) },
    { key: 'debug', glyph: codicon('debug-alt', 'currentColor', 24) },
    { key: 'extensions', glyph: codicon('extensions', 'currentColor', 24) },
    { key: 'antigravity', glyph: `<div class="ab-mask" style="--glyph:url('${activityBarGlyph()}')"></div>` },
  ];
  const cell = item =>
    `<div class="ab-item${item.key === active ? ' active' : ''}">${item.glyph}${
      badges[item.key] ? `<div class="ab-badge">${badges[item.key]}</div>` : ''
    }</div>`;
  return `<div class="activitybar">${items.map(cell).join('')}<div class="ab-spacer"></div>${cell({
    key: 'account',
    glyph: codicon('account', 'currentColor', 24),
  })}${cell({ key: 'manage', glyph: codicon('settings-gear', 'currentColor', 24) })}</div>`;
}

function treeRowHtml({ depth, twistie, icon, label, desc, hover, inline, strike, count, cls }) {
  const pad = 8 + depth * 8;
  const tw = twistie ? codicon(twistie === 'open' ? 'chevron-down' : 'chevron-right') : '';
  return `<div class="row${hover ? ' hover' : ''}${strike ? ' strike' : ''}${cls ? ` ${cls}` : ''}" style="padding-left:${pad}px">
    <div class="twistie">${tw}</div>${icon ? `<div class="icon">${icon}</div>` : ''}
    <div class="labels"><span class="name">${escapeHtml(label)}</span>${desc ? `<span class="desc">${escapeHtml(desc)}</span>` : ''}</div>
    ${inline ? `<div class="inline">${inline.map(n => `<div class="act">${codicon(n)}</div>`).join('')}</div>` : ''}
    ${count !== undefined ? `<div class="count">${count}</div>` : ''}
  </div>`;
}

function pageHtml(isZh, width, height, body) {
  return `<!DOCTYPE html>
<html lang="${isZh ? 'zh-CN' : 'en'}">
<head><meta charset="UTF-8" /><style>${WORKBENCH_CSS} html, body { width: ${width}px; height: ${height}px; }</style></head>
<body>${body}</body>
</html>`;
}

function legendItem(n, title, detail) {
  return `<div class="li"><div class="callout">${n}</div><div><b>${title}</b>${detail ? `<div class="chips">${detail}</div>` : ''}</div></div>`;
}

function chip(icon, text) {
  return `<span class="chip">${icon}${escapeHtml(text)}</span>`;
}

function makeSidebarRuns(isZh) {
  const base = { cwd: 'C:\\work\\demo', hasBrief: true };
  return [
    {
      ...base,
      runId: '20261128-142000-a1b2c3',
      status: 'running',
      alive: true,
      model: 'gemini-2.5-pro',
      elapsedSeconds: 84,
      changeCounts: { added: 1, modified: 2, deleted: 0, total: 3 },
      briefTitle: isZh ? '重构 JWT 鉴权中间件' : 'Refactor JWT auth middleware',
      warnings: [],
      hasCriticalWarning: false,
    },
    {
      ...base,
      runId: '20261128-141000-0c9d8e',
      status: 'ok',
      alive: false,
      model: 'gemini-2.5-pro',
      elapsedSeconds: 161,
      changeCounts: { added: 2, modified: 1, deleted: 1, total: 4 },
      briefTitle: isZh ? '拆分日期工具并补充单测' : 'Split date utils, add tests',
      warnings: [],
      hasCriticalWarning: false,
      selectedInScm: true,
    },
    {
      ...base,
      runId: '20261128-140500-d4e5f6',
      status: 'ok_with_warning',
      alive: false,
      model: 'gemini-2.5-flash',
      requestedModel: 'gemini-2.5-pro',
      elapsedSeconds: 72,
      changeCounts: { added: 0, modified: 2, deleted: 1, total: 3 },
      briefTitle: isZh ? '修复缓存连接池超时泄漏' : 'Fix cache pool timeout leak',
      warnings: [
        {
          code: 'MODEL_DOWNGRADE',
          requested_model: 'gemini-2.5-pro',
          fallback_model: 'gemini-2.5-flash',
          reason: 'quota threshold reached',
        },
      ],
      hasCriticalWarning: true,
      hasResponse: true,
      lastProgressLine: 'done status=ok_with_warning',
      expanded: true,
    },
    {
      ...base,
      runId: '20261128-135000-7f8a9b',
      status: 'error',
      alive: false,
      model: 'gemini-2.5-flash',
      elapsedSeconds: 37,
      changeCounts: null,
      briefTitle: isZh ? '构建升级到 Node 22' : 'Upgrade build to Node 22',
      warnings: [],
      hasCriticalWarning: false,
    },
  ];
}

// Mirrors RunItemNode in src/runMonitor.ts (description parts, icon and color rules).
function runRowParts(run) {
  const changes = run.changeCounts && run.changeCounts.total > 0
    ? [
      run.changeCounts.added > 0 ? `+${run.changeCounts.added}` : '',
      run.changeCounts.modified > 0 ? `~${run.changeCounts.modified}` : '',
      run.changeCounts.deleted > 0 ? `-${run.changeCounts.deleted}` : '',
    ].filter(Boolean).join(' ')
    : '';
  const desc = [
    formatRunStatusLabel(run.status, run.alive),
    formatCompactModelLabel(run.model),
    run.alive ? '' : formatDuration(run.elapsedSeconds),
    changes,
    path.win32.basename(run.cwd),
  ].filter(Boolean).join(' · ');
  let icon;
  if (run.alive) {
    icon = codicon('sync', run.hasCriticalWarning ? DARK_MODERN.error : DARK_MODERN.charts.blue);
  } else if (run.hasCriticalWarning || !run.status.startsWith('ok')) {
    icon = codicon(run.status.startsWith('ok') ? 'warning' : 'error', DARK_MODERN.error);
  } else if (run.warnings.length > 0) {
    icon = codicon('warning', DARK_MODERN.warning);
  } else {
    icon = codicon(run.selectedInScm ? 'check-all' : 'pass', DARK_MODERN.passed);
  }
  return { desc, icon };
}

// Mirrors RunsTreeProvider.getChildren(RunItemNode) in src/runMonitor.ts.
function runChildRows(run, tr) {
  const rows = [];
  for (const w of run.warnings) {
    const critical = isCriticalWarningCode(w.code);
    rows.push({ icon: codicon(critical ? 'error' : 'warning', critical ? DARK_MODERN.error : DARK_MODERN.warning), label: formatWarningSummary(w) });
  }
  rows.push({
    icon: codicon('pulse'),
    label: run.alive ? tr('Show Live Progress') : tr('Open Progress Timeline'),
    desc: run.lastActivitySummary || (run.lastProgressLine ? run.lastProgressLine.slice(0, 48) : tr('timeline')),
  });
  const chg = run.changeCounts;
  if (chg && chg.total > 0) {
    const countLabel = chg.total === 1 ? tr('1 file') : tr('{0} files', chg.total);
    rows.push({
      icon: codicon('git-compare'),
      label: tr('Review Changes (+{0}, ~{1}, -{2})', chg.added, chg.modified, chg.deleted),
      desc: run.alive ? tr('{0} · live', countLabel) : countLabel,
    });
  }
  if (run.hasBrief) {
    rows.push({ icon: codicon('book'), label: tr('Open Task Brief'), desc: 'Markdown' });
  }
  if (run.hasResponse) {
    rows.push({ icon: codicon('markdown'), label: tr('Open Run Response'), desc: 'Markdown' });
  }
  rows.push({
    icon: codicon('info'),
    label: run.runId,
    desc: `${run.model}${run.requestedModel && run.requestedModel !== run.model ? ` (${tr('requested: {0}', run.requestedModel)})` : ''}`,
  });
  rows.push({ icon: codicon('folder'), label: run.cwd, desc: tr('workspace') });
  rows.push({ icon: codicon('folder-opened'), label: tr('Open Run Folder') });
  return rows;
}

function buildSidebarRunsHtml(locale) {
  const isZh = locale === 'zh-cn';
  const tr = isZh ? createBundleTranslator(zhBundle) : formatL10nMessage;
  const nls = readNls(isZh);
  const runs = makeSidebarRuns(isZh);
  const W = 1000;
  const H = 440;
  const SIDEBAR_W = 470;

  setCoreTranslator(tr);
  let rows = '';
  let expandedChildCount = 0;
  try {
    runs.forEach((run, i) => {
      const { desc, icon } = runRowParts(run);
      const hover = i === 0;
      rows += treeRowHtml({
        depth: 0,
        twistie: run.expanded ? 'open' : 'closed',
        icon,
        label: run.briefTitle,
        desc,
        hover,
        // view/item/context inline group for a running, cancellable run with changes and a brief
        inline: hover ? ['pulse', 'git-compare', 'book', 'stop-circle'] : null,
      });
      if (run.expanded) {
        const children = runChildRows(run, tr);
        expandedChildCount = children.length;
        rows += children.map(c => treeRowHtml({ depth: 1, icon: c.icon, label: c.label, desc: c.desc })).join('');
      }
    });
  } finally {
    setCoreTranslator(null);
  }

  const runningCount = runs.filter(r => r.alive).length;
  const actionIcons = ['play', 'pulse', 'diff-multiple', 'output', 'refresh', 'gear', 'ellipsis'];
  const titleText = `${nls('viewContainer.antigravity')}: ${nls('view.runs')}`;
  const rowTop = i => 35 + i * 22;
  const actionsLeft = 48 + SIDEBAR_W - 8 - actionIcons.length * 24;
  const L = isZh
    ? {
      heading: 'Antigravity 侧边栏',
      a1: '活动栏图标 · 角标 = 运行中的任务数',
      a2: '视图工具栏',
      a3: '每次运行一行：状态 · 模型 · 耗时 · 文件变更 · 工作区',
      a4: '悬停行内按钮：实时进度 · 审阅本次变更 · 任务书 · 取消',
      a5: '展开查看警告、时间线、变更、任务书、回复与运行目录；右键有更多操作',
      more: '更多（…）：',
      done: '已完成',
      scm: '正在源代码管理中显示',
      warn: '有警告',
      fail: '失败 / 已取消 / 超时',
    }
    : {
      heading: 'The Antigravity sidebar',
      a1: 'Activity Bar icon · badge = runs in progress',
      a2: 'View toolbar',
      a3: 'One row per run: status · model · duration · file changes · workspace',
      a4: 'Hover buttons: Live Progress · Review Run Changes · Task Brief · Cancel',
      a5: 'Expand for warnings, timeline, changes, brief, response and run folder; right-click for more',
      more: 'More (…):',
      done: 'Done',
      scm: 'Shown in Source Control',
      warn: 'Warning',
      fail: 'Failed / cancelled / timed out',
    };

  const toolbarChips = [
    chip(codicon('play'), nls('command.runTask')),
    chip(codicon('pulse'), nls('command.showLiveProgress')),
    chip(codicon('diff-multiple'), nls('command.openAllChanges')),
    chip(codicon('output'), nls('command.showOutput')),
    chip(codicon('refresh'), nls('command.refreshRuns')),
    chip(codicon('gear'), nls('command.openSettings')),
    chip(codicon('ellipsis'), `${L.more} ${nls('command.checkSetup')} · ${nls('command.exportSkill')}`),
  ].join('');
  const statusChips = [
    chip(codicon('sync', DARK_MODERN.charts.blue), tr('Running')),
    chip(codicon('pass', DARK_MODERN.passed), L.done),
    chip(codicon('check-all', DARK_MODERN.passed), L.scm),
    chip(codicon('warning', DARK_MODERN.warning), L.warn),
    chip(codicon('error', DARK_MODERN.error), L.fail),
  ].join('');

  const body = `<div class="frame">
  ${activityBarHtml('antigravity', { antigravity: runningCount, scm: 4 })}
  <div class="sidebar" style="width:${SIDEBAR_W}px">
    <div class="titlebar">
      <span class="title">${escapeHtml(titleText)}</span><span class="title-desc">${escapeHtml(tr('{0} running', runningCount))}</span>
      <div class="actions">${actionIcons.map(n => `<div class="act">${codicon(n)}</div>`).join('')}</div>
    </div>
    ${rows}
  </div>
  <div class="editor">
    <div class="legend">
      <h2>${L.heading}</h2>
      ${legendItem(1, L.a1)}
      ${legendItem(2, L.a2, toolbarChips)}
      ${legendItem(3, L.a3, statusChips)}
      ${legendItem(4, L.a4)}
      ${legendItem(5, L.a5)}
    </div>
  </div>
  </div>
  <div class="ring" style="left:3px;top:${5 * 48 + 3}px;width:42px;height:42px"></div>
  <div class="callout" style="left:34px;top:${5 * 48 - 4}px">1</div>
  <div class="ring" style="left:${actionsLeft - 3}px;top:4px;width:${actionIcons.length * 24 + 4}px;height:28px"></div>
  <div class="callout" style="left:${actionsLeft - 26}px;top:8px">2</div>
  <div class="callout" style="left:${48 + SIDEBAR_W - 30}px;top:${rowTop(1) + 1}px">3</div>
  <div class="ring" style="left:${48 + SIDEBAR_W - 8 - 4 * 21 - 3}px;top:${rowTop(0)}px;width:${4 * 21 + 6}px;height:22px"></div>
  <div class="callout" style="left:${48 + SIDEBAR_W - 8 - 4 * 21 - 26}px;top:${rowTop(0) + 1}px">4</div>
  <div class="callout" style="left:${48 + 2}px;top:${rowTop(3) + 22 * Math.floor(expandedChildCount / 2) + 1}px">5</div>`;
  return { html: pageHtml(isZh, W, H, body), width: W, height: H };
}

function makeScmFiles() {
  return {
    modified: [{ path: 'src/utils/date.ts' }],
    added: [{ path: 'src/utils/dateParse.ts' }, { path: 'test/dateParse.test.ts' }],
    deleted: [{ path: 'src/utils/legacyDate.ts' }],
  };
}

function buildScmChangesHtml(locale) {
  const isZh = locale === 'zh-cn';
  const tr = isZh ? createBundleTranslator(zhBundle) : formatL10nMessage;
  const nls = readNls(isZh);
  const run = makeSidebarRuns(isZh).find(r => r.selectedInScm);
  const files = makeScmFiles();
  const W = 1000;
  const H = 330;
  const SIDEBAR_W = 470;
  const shortTitle = run.briefTitle.slice(0, 30) + (run.briefTitle.length > 30 ? '…' : '');
  const tsIcon = `<svg class="ci" width="16" height="16" viewBox="0 0 16 16"><path fill="#519aba" d="${SETI_TS_PATH}"/></svg>`;
  const fileRow = (item, kind, hover) => {
    const slash = item.path.lastIndexOf('/');
    return treeRowHtml({
      depth: 1,
      icon: tsIcon,
      label: item.path.slice(slash + 1),
      desc: item.path.slice(0, slash),
      strike: kind === 'deleted',
      hover,
      inline: hover ? ['check', 'discard'] : null,
    });
  };
  const groups = [
    { kind: 'modified', label: tr('Modified ({0})', shortTitle), items: files.modified },
    { kind: 'added', label: tr('Added ({0})', shortTitle), items: files.added },
    { kind: 'deleted', label: tr('Deleted ({0})', shortTitle), items: files.deleted },
  ];
  let rows = treeRowHtml({ depth: 0, twistie: 'closed', label: 'demo', desc: 'Git' });
  rows += treeRowHtml({
    depth: 0,
    twistie: 'open',
    label: tr('Antigravity Changes'),
    hover: true,
    inline: ['diff-multiple', 'check-all', 'discard', 'ellipsis'],
  });
  let rowIndex = 2;
  let hoveredFileRow = -1;
  let firstGroupRow = -1;
  for (const g of groups) {
    if (firstGroupRow < 0) {
      firstGroupRow = rowIndex;
    }
    rows += treeRowHtml({ depth: 0, twistie: 'open', label: g.label, count: g.items.length, cls: 'group' });
    rowIndex++;
    g.items.forEach((item, i) => {
      const hover = g.kind === 'added' && i === 0;
      if (hover) {
        hoveredFileRow = rowIndex;
      }
      rows += fileRow(item, g.kind, hover);
      rowIndex++;
    });
  }
  const L = isZh
    ? {
      title: '源代码管理',
      heading: '在源代码管理中审阅',
      a1: `${nls('command.openAllChanges')} · ${nls('command.keepAll')} · ${nls('command.undoAll')}；更多（…）：${nls('command.restoreDismissedChanges')}`,
      a2: '按 修改 / 新增 / 删除 分组，标题为任务名；运行中的任务带“运行中”标记',
      a3: `悬停文件：${nls('command.keepFile')} · ${nls('command.undoFile')}；单击文件打开与基线的对比`,
      a4: '已删除的文件显示删除线；仅当文件仍与本次运行写入的内容一致时，撤销才会恢复基线',
    }
    : {
      title: 'Source Control',
      heading: 'Review in Source Control',
      a1: `${nls('command.openAllChanges')} · ${nls('command.keepAll')} · ${nls('command.undoAll')}; More (…): ${nls('command.restoreDismissedChanges')}`,
      a2: 'Grouped into Modified / Added / Deleted and labeled with the task; live runs are marked “live”',
      a3: `Hover a file: ${nls('command.keepFile')} · ${nls('command.undoFile')}; click it to open the diff against the baseline`,
      a4: 'Deleted files are struck through; Undo restores the baseline only if the file still matches what the run wrote',
    };
  const rowTop = i => 35 + i * 22;
  const right = 48 + SIDEBAR_W - 8;
  const body = `<div class="frame">
  ${activityBarHtml('scm', { antigravity: 0, scm: 4 })}
  <div class="sidebar" style="width:${SIDEBAR_W}px">
    <div class="titlebar"><span class="title">${escapeHtml(L.title)}</span></div>
    ${rows}
  </div>
  <div class="editor">
    <div class="legend">
      <h2>${escapeHtml(L.heading)}</h2>
      ${legendItem(1, escapeHtml(L.a1))}
      ${legendItem(2, escapeHtml(L.a2))}
      ${legendItem(3, escapeHtml(L.a3))}
      ${legendItem(4, escapeHtml(L.a4))}
    </div>
  </div>
  </div>
  <div class="ring" style="left:${right - 4 * 21 - 3}px;top:${rowTop(1)}px;width:${4 * 21 + 6}px;height:22px"></div>
  <div class="callout" style="left:${right - 4 * 21 - 26}px;top:${rowTop(1) + 1}px">1</div>
  <div class="callout" style="left:${right - 48}px;top:${rowTop(firstGroupRow) + 1}px">2</div>
  <div class="ring" style="left:${right - 2 * 21 - 3}px;top:${rowTop(hoveredFileRow)}px;width:${2 * 21 + 6}px;height:22px"></div>
  <div class="callout" style="left:${right - 2 * 21 - 26}px;top:${rowTop(hoveredFileRow) + 1}px">3</div>
  <div class="callout" style="left:${48 + 2}px;top:${rowTop(rowIndex - 1) + 1}px">4</div>`;
  return { html: pageHtml(isZh, W, H, body), width: W, height: H };
}

function buildBrandIconHtml() {
  const svg = fs.readFileSync(path.join(MEDIA_DIR, 'icon.svg'), 'utf8');
  const src = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  html, body { margin: 0; padding: 0; width: 256px; height: 256px; overflow: hidden; background: transparent; }
  img { display: block; width: 256px; height: 256px; }
</style>
</head>
<body><img src="${src}" alt="" /></body>
</html>`;
}

function main() {
  const browserBin = findBrowserBinary();
  fs.mkdirSync(DOCS_IMAGES_DIR, { recursive: true });
  // Scratch HTML and the throwaway browser profile live under the git-ignored out/ folder.
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(OUT_DIR, '.screenshots-tmp-'));
  const profileDir = path.join(tmpDir, 'browser-profile');
  fs.mkdirSync(profileDir, { recursive: true });

  try {
    const scenes = [
      { name: 'live-progress-running.png', fixture: makeRunningFixture(false), locale: 'en', width: 680, height: 640 },
      { name: 'live-progress-done.png', fixture: makeDoneFixture(false), locale: 'en', width: 680, height: 640 },
      { name: 'live-progress-running-zh.png', fixture: makeRunningFixture(true), locale: 'zh-cn', width: 680, height: 640 },
      { name: 'live-progress-done-zh.png', fixture: makeDoneFixture(true), locale: 'zh-cn', width: 680, height: 640 },
    ];

    if (!ICON_ONLY) {
      for (const scene of scenes) {
        const htmlPath = path.join(tmpDir, scene.name.replace(/\.png$/, '.html'));
        const outPng = path.join(DOCS_IMAGES_DIR, scene.name);
        fs.writeFileSync(htmlPath, buildRenderedSceneHtml(scene.fixture, scene.locale), 'utf8');
        capturePng(browserBin, htmlPath, outPng, scene.width, scene.height, profileDir, 2);
        const kb = Math.round(fs.statSync(outPng).size / 1024);
        console.log(`Rendered docs/images/${scene.name} (${scene.width * 2}x${scene.height * 2}, ${kb} KB)`);
      }

      const workbenchScenes = [
        { name: 'sidebar-runs.png', build: () => buildSidebarRunsHtml('en') },
        { name: 'sidebar-runs-zh.png', build: () => buildSidebarRunsHtml('zh-cn') },
        { name: 'scm-changes.png', build: () => buildScmChangesHtml('en') },
        { name: 'scm-changes-zh.png', build: () => buildScmChangesHtml('zh-cn') },
      ];
      for (const scene of workbenchScenes) {
        const { html, width, height } = scene.build();
        const htmlPath = path.join(tmpDir, scene.name.replace(/\.png$/, '.html'));
        const outPng = path.join(DOCS_IMAGES_DIR, scene.name);
        fs.writeFileSync(htmlPath, html, 'utf8');
        capturePng(browserBin, htmlPath, outPng, width, height, profileDir, 2);
        const kb = Math.round(fs.statSync(outPng).size / 1024);
        console.log(`Rendered docs/images/${scene.name} (${width * 2}x${height * 2}, ${kb} KB)`);
      }
    }

    if (WITH_ICON || ICON_ONLY) {
      fs.mkdirSync(MEDIA_DIR, { recursive: true });
      const iconHtml = path.join(tmpDir, 'icon.html');
      const outIcon = path.join(MEDIA_DIR, 'icon.png');
      fs.writeFileSync(iconHtml, buildBrandIconHtml(), 'utf8');
      capturePng(browserBin, iconHtml, outIcon, 256, 256, profileDir, 1, true);
      const kb = Math.round(fs.statSync(outIcon).size / 1024);
      console.log(`Rendered media/icon.png (256x256, ${kb} KB)`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
}

main();
