import assert from 'node:assert/strict';
import * as fs from 'fs';
import Module from 'node:module';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
  createBundleTranslator,
  formatL10nMessage,
  setCoreTranslator,
} from '../../core/l10n';
import {
  buildLiveProgressViewModel,
  formatRunStatusLabel,
} from '../../core/liveProgressModel';
import {
  planCoalescedFinishToasts,
  planRunFinishNotification,
} from '../../core/notificationPolicy';
import { ParsedRun } from '../../core/runParser';
import {
  ConfigInspectLike,
  ConfigReaderLike,
  resolveLiveProgressAutoOpen,
} from '../../core/settings';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function makeRun(id: string, overrides: Partial<ParsedRun> = {}): ParsedRun {
  return {
    runId: id,
    runDir: path.resolve(`C:\\Home\\demo\\AppData\\Local\\agy-run\\runs\\${id}`),
    source: 'wrapper',
    status: 'ok',
    alive: false,
    model: 'gemini-2.5-pro-xhigh',
    requestedModel: 'gemini-2.5-pro-xhigh',
    cwd: 'C:\\work\\demo',
    originCwd: 'C:\\work\\demo',
    startedEpoch: 1795860000,
    startedAt: '2026-11-28T18:00:00+08:00',
    finishedAt: '2026-11-28T18:02:00+08:00',
    elapsedSeconds: 42,
    lastProgressLine: 'done status=ok',
    lastProgressKind: 'done',
    lastActivitySummary: null,
    warnings: [],
    hasCriticalWarning: false,
    summaryDetail: null,
    conversationId: `conv-${id}`,
    pid: 1000,
    childPid: 1001,
    lockFile: null,
    changeCounts: { added: 1, modified: 2, deleted: 0, total: 3 },
    briefTitle: 'Refactor auth middleware',
    hasBrief: true,
    hasResponse: true,
    hasChangesJson: true,
    ...overrides,
  };
}

function makeInspectConfig(
  sections: Record<string, Record<string, ConfigInspectLike<boolean> | undefined>>,
): (section?: string) => ConfigReaderLike {
  return (section?: string) => {
    const entries = (section ? sections[section] : undefined) ?? {};
    return {
      get: <T>(key: string, defaultValue?: T): T => {
        const info = entries[key];
        const val =
          info?.workspaceFolderValue ??
          info?.workspaceValue ??
          info?.globalValue ??
          info?.defaultValue ??
          defaultValue;
        return val as T;
      },
      inspect: <T>(key: string) => entries[key] as ConfigInspectLike<T> | undefined,
    };
  };
}

describe('settings compatibility: antigravityBridge.liveProgress.autoOpen vs legacy antigravity.liveProgress.autoOpen', () => {
  it('prefers explicit antigravityBridge.liveProgress.autoOpen, falls back to legacy key, and defaults to true', () => {
    // 1. Neither explicitly set (even with schema defaultValue=true) -> true
    assert.equal(
      resolveLiveProgressAutoOpen(
        makeInspectConfig({
          antigravityBridge: { 'liveProgress.autoOpen': { defaultValue: true } },
          antigravity: { 'liveProgress.autoOpen': { defaultValue: true } },
        }),
      ),
      true,
    );

    // 2. Only legacy key explicitly set to false -> falls back to false!
    assert.equal(
      resolveLiveProgressAutoOpen(
        makeInspectConfig({
          antigravityBridge: { 'liveProgress.autoOpen': { defaultValue: true } },
          antigravity: { 'liveProgress.autoOpen': { defaultValue: true, globalValue: false } },
        }),
      ),
      false,
    );

    // 3. New key explicitly set to true overrides legacy false
    assert.equal(
      resolveLiveProgressAutoOpen(
        makeInspectConfig({
          antigravityBridge: { 'liveProgress.autoOpen': { defaultValue: true, globalValue: true } },
          antigravity: { 'liveProgress.autoOpen': { defaultValue: true, globalValue: false } },
        }),
      ),
      true,
    );

    // 4. New key explicitly set to false overrides legacy true
    assert.equal(
      resolveLiveProgressAutoOpen(
        makeInspectConfig({
          antigravityBridge: { 'liveProgress.autoOpen': { defaultValue: true, workspaceValue: false } },
          antigravity: { 'liveProgress.autoOpen': { defaultValue: true, globalValue: true } },
        }),
      ),
      false,
    );

    // 5. Workspace value on new key overrides global value on new key
    assert.equal(
      resolveLiveProgressAutoOpen(
        makeInspectConfig({
          antigravityBridge: {
            'liveProgress.autoOpen': { defaultValue: true, globalValue: false, workspaceValue: true },
          },
        }),
      ),
      true,
    );

    // 6. Minimal config reader without inspect() falls back cleanly via direct get()
    const directReader = (section?: string): ConfigReaderLike => ({
      get: <T>(key: string, defaultValue?: T): T => {
        if (section === 'antigravity' && key === 'liveProgress.autoOpen') {
          return false as unknown as T;
        }
        return defaultValue as T;
      },
    });
    assert.equal(resolveLiveProgressAutoOpen(directReader), false);
  });
});

describe('l10n bundles, bilingual runtime strings, webview a11y/theming, and readable TreeView status', () => {
  it('ensures every package.json %key% exists in package.nls.json and package.nls.zh-cn.json', () => {
    const pkgRaw = fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8');
    const nlsEn = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.nls.json'), 'utf8')) as Record<string, string>;
    const nlsZh = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.nls.zh-cn.json'), 'utf8')) as Record<string, string>;

    const placeholders = new Set<string>();
    const re = /"%([a-zA-Z0-9._-]+)%"/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(pkgRaw)) !== null) {
      placeholders.add(match[1]);
    }
    assert.ok(placeholders.size >= 25, `expected >= 25 nls placeholders, found ${placeholders.size}`);

    for (const key of placeholders) {
      assert.equal(typeof nlsEn[key], 'string', `missing key "${key}" in package.nls.json`);
      assert.ok(nlsEn[key].trim().length > 0, `empty key "${key}" in package.nls.json`);
      assert.equal(typeof nlsZh[key], 'string', `missing key "${key}" in package.nls.zh-cn.json`);
      assert.ok(nlsZh[key].trim().length > 0, `empty key "${key}" in package.nls.zh-cn.json`);
    }
  });

  it('ensures every runtime l10n key in src/ exists in l10n/bundle.l10n.zh-cn.json', () => {
    const zhBundle = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'l10n', 'bundle.l10n.zh-cn.json'), 'utf8'),
    ) as Record<string, string>;

    const walkTs = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          return entry.name === 'test' ? [] : walkTs(full);
        }
        return entry.name.endsWith('.ts') ? [full] : [];
      });

    const missing: string[] = [];
    const keyRe = /(?:vscode\.l10n\.t|\bt|\btr)\(\s*'((?:\\'|[^'])*)'/g;
    for (const file of walkTs(path.join(REPO_ROOT, 'src'))) {
      const content = fs.readFileSync(file, 'utf8');
      let m: RegExpExecArray | null;
      while ((m = keyRe.exec(content)) !== null) {
        const key = m[1].replace(/\\'/g, "'");
        if (!Object.prototype.hasOwnProperty.call(zhBundle, key)) {
          missing.push(`${path.relative(REPO_ROOT, file)}: ${key}`);
        }
      }
    }

    assert.deepEqual(missing, [], `Missing zh-CN bundle keys:\n${missing.join('\n')}`);
  });

  it('switches cleanly between English default and Simplified Chinese via core translator', () => {
    const zhBundle = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'l10n', 'bundle.l10n.zh-cn.json'), 'utf8'),
    ) as Record<string, string>;
    const winOpts = { platform: 'win32' as const, homeDir: 'C:\\Home\\demo', env: {} };

    // Default English
    assert.equal(formatRunStatusLabel('running', true), 'Running');
    assert.equal(formatRunStatusLabel('ok', false), 'Done');
    assert.equal(formatRunStatusLabel('ok_with_warning', false), 'Done · warnings');
    assert.equal(formatRunStatusLabel('error', false), 'Failed');
    assert.equal(formatRunStatusLabel('cancelled', false), 'Cancelled');

    const runWarn = makeRun('r-l10n', {
      status: 'ok_with_warning',
      warnings: [{ code: 'MODEL_DOWNGRADE', requested_model: 'gemini-2.5-pro-xhigh', fallback_model: 'gemini-2.5-pro-high' }],
      hasCriticalWarning: true,
    });
    const enPlan = planRunFinishNotification(runWarn, {
      mode: 'problems',
      workspaceFolders: ['C:\\work\\demo'],
      pathOptions: winOpts,
    });
    assert.equal(enPlan.kind, 'toast');
    if (enPlan.kind === 'toast') {
      assert.match(enPlan.message, /^Antigravity run needs attention:/);
      assert.deepEqual(enPlan.actions, ['Review Changes', 'Open Response', 'Live Progress']);
    }

    // Simplified Chinese via bundle translator
    setCoreTranslator(createBundleTranslator(zhBundle));
    try {
      assert.equal(formatRunStatusLabel('running', true), '运行中');
      assert.equal(formatRunStatusLabel('ok', false), '已完成');
      assert.equal(formatRunStatusLabel('ok_with_warning', false), '完成（有警告）');
      assert.equal(formatRunStatusLabel('error', false), '失败');
      assert.equal(formatRunStatusLabel('cancelled', false), '已取消');

      const zhVm = buildLiveProgressViewModel(runWarn, [
        { seq: 1, elapsed_s: 1, kind: 'start', model: 'gemini-2.5-pro-xhigh', line: '[agy 00:01] start' },
        { seq: 2, elapsed_s: 5, kind: 'tool', tool: 'read_file', target: 'src/app.ts', line: '[agy 00:05] tool read_file src/app.ts' },
      ]);
      assert.equal(zhVm.statusLabel, '完成（有警告）');
      assert.equal(zhVm.items[0].label, '启动');
      assert.equal(zhVm.items[1].label, '读文件');

      const zhPlan = planRunFinishNotification(runWarn, {
        mode: 'problems',
        workspaceFolders: ['C:\\work\\demo'],
        pathOptions: winOpts,
      });
      assert.equal(zhPlan.kind, 'toast');
      if (zhPlan.kind === 'toast') {
        assert.match(zhPlan.message, /^Antigravity 任务需要关注：.*模型降档/);
        assert.deepEqual(zhPlan.actions, ['审阅变更', '打开回复', '实时进度']);

        const zhCoalesced = planCoalescedFinishToasts([
          { run: runWarn, plan: zhPlan },
          { run: makeRun('r-l10n-2', { status: 'timeout' }), plan: zhPlan },
        ]);
        assert.ok(zhCoalesced);
        assert.match(zhCoalesced.message, /^Antigravity 有 2 个任务需要关注/);
        assert.deepEqual(zhCoalesced.actions, ['聚焦运行监控', '实时进度']);
      }
    } finally {
      setCoreTranslator(null);
    }
  });

  it('renders accessible, theme-tokened, high-contrast Live Progress HTML and readable RunItemNode descriptions', () => {
    const zhBundle = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'l10n', 'bundle.l10n.zh-cn.json'), 'utf8'),
    ) as Record<string, string>;

    class FakeTreeItem {
      public label?: string;
      public description?: string;
      public tooltip?: unknown;
      public iconPath?: unknown;
      public command?: unknown;
      public contextValue?: string;
      public id?: string;
      constructor(label?: string, public collapsibleState?: number) {
        this.label = label;
      }
    }
    class FakeMarkdownString {
      public value = '';
      public supportThemeIcons = false;
      public appendMarkdown(s: string): this {
        this.value += s;
        return this;
      }
    }
    class FakeThemeIcon {
      constructor(public readonly id: string, public readonly color?: unknown) {}
    }
    class FakeThemeColor {
      constructor(public readonly id: string) {}
    }
    class FakeEventEmitter<T> {
      public readonly event = () => ({ dispose: () => undefined });
      public fire(_v?: T): void {}
      public dispose(): void {}
    }

    const vscodeStub = {
      l10n: { t: formatL10nMessage },
      TreeItem: FakeTreeItem,
      TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
      MarkdownString: FakeMarkdownString,
      ThemeIcon: FakeThemeIcon,
      ThemeColor: FakeThemeColor,
      EventEmitter: FakeEventEmitter,
      StatusBarAlignment: { Left: 1, Right: 2 },
      ViewColumn: { One: 1, Two: 2, Beside: -2 },
      Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
    };

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
      if (request === 'vscode') {
        return vscodeStub;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      for (const rel of ['../../liveProgressPanel', '../../agentsTaskView', '../../runMonitor']) {
        delete require.cache[require.resolve(rel)];
      }
      const { buildLiveProgressHtml, buildLiveProgressWebviewStrings } =
        require('../../liveProgressPanel') as typeof import('../../liveProgressPanel');
      const { buildAgentsTaskHtml, buildAgentsTaskWebviewStrings } =
        require('../../agentsTaskView') as typeof import('../../agentsTaskView');
      const { RunItemNode } = require('../../runMonitor') as typeof import('../../runMonitor');

      // 1. Live Progress HTML accessibility, theme tokens (zero rgba), and high contrast
      const htmlEn = buildLiveProgressHtml();
      assert.match(htmlEn, /<html lang="en">/);
      assert.match(htmlEn, /role="status"/);
      assert.match(htmlEn, /role="log" aria-live="polite"/);
      assert.match(htmlEn, /data-filter="all" aria-pressed="true"/);
      assert.match(htmlEn, /id="btnAutoScroll" class="scroll-toggle" aria-pressed="true"/);
      assert.match(htmlEn, /:focus-visible\s*\{[^}]*var\(--vscode-focusBorder\)/);
      assert.match(htmlEn, /@media \(prefers-reduced-motion: reduce\)/);
      assert.match(htmlEn, /color-mix\(in srgb,/);
      assert.equal(/rgba\(/.test(htmlEn), false, 'HTML CSS must not contain hardcoded rgba(...) colors');
      assert.match(htmlEn, /body\.vscode-high-contrast/);
      assert.match(htmlEn, /body\.vscode-high-contrast-light/);
      assert.match(htmlEn, /var\(--vscode-contrastBorder\)/);

      // Localized Chinese webview HTML
      const zhStrings = buildLiveProgressWebviewStrings(createBundleTranslator(zhBundle));
      const htmlZh = buildLiveProgressHtml(undefined, { strings: zhStrings });
      assert.match(htmlZh, /<html lang="zh-CN">/);
      assert.match(htmlZh, />任务书</);
      assert.match(htmlZh, />自动滚动：开</);

      // 1b. Agents Task View HTML parity: localized <html lang>, :focus-visible, zero rgba, high contrast, Keep/Undo controls
      const agentsHtmlEn = buildAgentsTaskHtml();
      assert.match(agentsHtmlEn, /<html lang="en">/);
      assert.match(agentsHtmlEn, /:focus-visible\s*\{[^}]*var\(--vscode-focusBorder\)/);
      assert.equal(/rgba\(/.test(agentsHtmlEn), false, 'Agents Task View CSS must not contain hardcoded rgba(...) colors');
      assert.match(agentsHtmlEn, /id="btnKeepAll"/);
      assert.match(agentsHtmlEn, /id="btnUndoAll"/);
      assert.match(agentsHtmlEn, /id="changesDrawer"/);

      const agentsZhStrings = buildAgentsTaskWebviewStrings(createBundleTranslator(zhBundle));
      const agentsHtmlZh = buildAgentsTaskHtml('vscode-webview:', { strings: agentsZhStrings });
      assert.match(agentsHtmlZh, /<html lang="zh-CN">/);
      assert.match(agentsHtmlZh, />全部保留</);
      assert.match(agentsHtmlZh, />全部撤销</);

      // 2. RunItemNode readable status & tooltip-only warning codes
      const warnRun = makeRun('20261128-180000-warn1', {
        status: 'ok_with_warning',
        alive: false,
        warnings: [{ code: 'MODEL_DOWNGRADE', requested_model: 'gemini-2.5-pro-xhigh', fallback_model: 'gemini-2.5-pro-high' }],
        hasCriticalWarning: true,
      });
      const node = new RunItemNode(warnRun, false, false, warnRun.changeCounts);
      assert.ok(typeof node.description === 'string');
      assert.ok(node.description.startsWith('Done · warnings'), `expected readable status, got: ${node.description}`);
      assert.equal(node.description.includes('ok_with_warning'), false, 'raw status must not appear in description');
      assert.equal(node.description.includes('MODEL_DOWNGRADE'), false, 'warning codes must not be appended to description');
      const tipVal = (node.tooltip as unknown as FakeMarkdownString).value;
      assert.ok(tipVal.includes('MODEL_DOWNGRADE'), 'warning code must appear in tooltip');

      const liveNode = new RunItemNode(makeRun('20261128-180100-live', { alive: true, status: 'running' }), false, false, null);
      assert.ok((liveNode.description as string).startsWith('Running'));
      assert.equal((liveNode.description as string).includes('RUNNING'), false);
    } finally {
      modAny._load = origLoad;
    }
  });
});
