#!/usr/bin/env node
/**
 * Renders deterministic screenshots of the real Live Progress Webview HTML
 * (`src/liveProgressPanel.ts` -> `out/liveProgressPanel.js`) against synthetic demo runs
 * with VS Code Dark Modern theme CSS variables via headless Edge/Chrome, plus optionally
 * renders the 256x256 `media/icon.png` matching `media/antigravity.svg`.
 *
 * Usage:
 *   npm run compile && node scripts/screenshots.js
 *   node scripts/screenshots.js --with-icon
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const Module = require('module');
const os = require('os');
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
const { buildLiveProgressViewModel } = require(path.join(OUT_DIR, 'core', 'liveProgressModel.js'));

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

function buildBrandIconHtml() {
  // 256x256 color brand icon sharing the exact Bridge + Diff silhouette of media/antigravity.svg
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 256px;
    height: 256px;
    overflow: hidden;
    background: transparent;
  }
  svg { display: block; width: 256px; height: 256px; }
</style>
</head>
<body>
  <svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#0f172a"/>
        <stop offset="100%" stop-color="#1e293b"/>
      </linearGradient>
      <linearGradient id="bridge" gradientUnits="userSpaceOnUse" x1="2.5" y1="0" x2="21.5" y2="0">
        <stop offset="0%" stop-color="#38bdf8"/>
        <stop offset="50%" stop-color="#60a5fa"/>
        <stop offset="100%" stop-color="#818cf8"/>
      </linearGradient>
      <radialGradient id="glow" cx="50%" cy="34%" r="55%">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.22"/>
        <stop offset="100%" stop-color="#38bdf8" stop-opacity="0"/>
      </radialGradient>
    </defs>

    <!-- Rounded app tile -->
    <rect x="8" y="8" width="240" height="240" rx="52" fill="url(#bg)"/>
    <rect x="8" y="8" width="240" height="240" rx="52" fill="url(#glow)"/>
    <rect x="10" y="10" width="236" height="236" rx="50" fill="none" stroke="#334155" stroke-width="4"/>

    <!-- Bridge arch, suspension cables, and deck (same 24x24 geometry scaled into 256x256) -->
    <g transform="translate(20, 20) scale(9)" fill="none" stroke-linecap="round" stroke-linejoin="round">
      <path d="M8.5 6.8V12.5" stroke="#7dd3fc" stroke-width="1.5"/>
      <path d="M15.5 6.8V12.5" stroke="#a5b4fc" stroke-width="1.5"/>
      <path d="M3 12.5Q12 -3.5 21 12.5" stroke="url(#bridge)" stroke-width="2.1"/>
      <path d="M2.5 12.5H21.5" stroke="url(#bridge)" stroke-width="2.1"/>
      <!-- Diff minus (left, rose) & plus (right, emerald) -->
      <path d="M4 18H9.5" stroke="#fb7185" stroke-width="2.1"/>
      <path d="M14.5 18H20" stroke="#34d399" stroke-width="2.1"/>
      <path d="M17.25 15.25V20.75" stroke="#34d399" stroke-width="2.1"/>
    </g>
  </svg>
</body>
</html>`;
}

function main() {
  const browserBin = findBrowserBinary();
  fs.mkdirSync(DOCS_IMAGES_DIR, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-shots-'));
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
