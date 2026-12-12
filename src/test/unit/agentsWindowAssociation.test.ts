import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
  AgentChatRecord,
  ChatTranscriptEvidence,
  computeSqliteSignature,
  extractChatUriLeaf,
  extractSessionUriLeaf,
  getBuiltinNodeSqlite,
  mergeSyntheticChatsFromWorkspaceState,
  normalizeChatUriKey,
  parseCopilotTranscriptEvidenceText,
  readAgentHostCatalog,
  readAgentsWorkspaceState,
} from '../../core/agentsChatState';
import { AgentsTaskCoordinator } from '../../core/agentsTaskCoordinator';
import {
  isAgentsWindowWorkspaceFile,
  resolveAgentsStoragePaths,
} from '../../core/agentsWindowDetection';
import {
  buildChatRunAssociationIndex,
  selectRunForChat,
} from '../../core/chatRunAssociation';
import { resolveBundledRunnerPath } from '../../core/paths';
import { ParsedRun, parseRunDirectory } from '../../core/runParser';

const CANDIDATE_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const REPO_ROOT =
  process.env.AGY_BRIDGE_REPO_ROOT ||
  (fs.existsSync(path.join(CANDIDATE_REPO_ROOT, 'src')) ? CANDIDATE_REPO_ROOT : process.cwd());
const BUNDLED_RUNNER = resolveBundledRunnerPath(REPO_ROOT);

const WIN_PATH_OPTS = { platform: 'win32' as const, homeDir: 'C:\\Users\\demo', env: {} };

function makeRun(id: string, overrides: Partial<ParsedRun> = {}): ParsedRun {
  return {
    runId: id,
    runDir: path.resolve(`C:\\Users\\demo\\AppData\\Local\\agy-run\\runs\\${id}`),
    source: 'wrapper',
    status: 'ok',
    alive: false,
    model: 'gemini-2.5-pro',
    requestedModel: 'gemini-2.5-pro',
    cwd: 'D:\\repos\\shared-repo',
    originCwd: 'D:\\repos\\shared-repo',
    originChatUri: null,
    originSessionUri: null,
    originChatId: null,
    briefFile: null,
    briefSha256: null,
    startedEpoch: 1796000000,
    startedAt: new Date(1796000000 * 1000).toISOString(),
    finishedAt: new Date(1796000060 * 1000).toISOString(),
    elapsedSeconds: 60,
    lastProgressLine: 'done status=ok',
    lastProgressKind: 'done',
    lastActivitySummary: null,
    warnings: [],
    hasCriticalWarning: false,
    summaryDetail: null,
    conversationId: `conv-${id}`,
    pid: 1234,
    childPid: 1235,
    lockFile: null,
    changeCounts: null,
    briefTitle: `Task ${id}`,
    hasBrief: true,
    hasResponse: true,
    hasChangesJson: false,
    ...overrides,
  };
}

function makeChat(id: string, overrides: Partial<AgentChatRecord> = {}): AgentChatRecord {
  const uri = overrides.chatUri ?? `agent-host-copilotcli:/${id}`;
  return {
    chatKey: uri.toLowerCase(),
    chatUri: uri,
    ownerSessionUri: overrides.ownerSessionUri ?? uri,
    originSessionUri: null,
    sdkSessionId: `sdk-${id}`,
    title: `Chat ${id}`,
    isDefault: true,
    chatOrder: 0,
    workingDirectories: ['D:\\repos\\shared-repo'],
    scratchFolders: [],
    ownerSessionChatCount: 1,
    ...overrides,
  };
}

describe('Agents Window detection, manifest capabilities, and storage boundaries', () => {
  it('detects agent-sessions.code-workspace stably across OS paths and ignores Editor workspaces', () => {
    assert.equal(
      isAgentsWindowWorkspaceFile({
        scheme: 'file',
        fsPath: 'C:\\Users\\demo\\AppData\\Roaming\\Code\\User\\agent-sessions.code-workspace',
      }),
      true,
    );
    assert.equal(
      isAgentsWindowWorkspaceFile({
        scheme: 'vscode-userdata',
        path: '/User/agent-sessions.code-workspace',
      }),
      true,
    );
    assert.equal(
      isAgentsWindowWorkspaceFile({
        scheme: 'file',
        fsPath: 'D:\\repos\\my-project\\my-project.code-workspace',
      }),
      false,
    );
    assert.equal(isAgentsWindowWorkspaceFile(undefined), false);
    assert.equal(isAgentsWindowWorkspaceFile({ scheme: 'untitled', path: '/agent-sessions.code-workspace' }), false);
  });

  it('resolves workspaceStateDbPath and agentHostDbPath strictly within extension storage boundaries', () => {
    const baseRoot = path.resolve(os.tmpdir(), 'isolated-vscode-user');
    const storageFsPath = path.join(
      baseRoot,
      'workspaceStorage',
      'abc123',
      'musingzone.antigravity-vscode-bridge',
    );
    const globalStorageFsPath = path.join(
      baseRoot,
      'globalStorage',
      'musingzone.antigravity-vscode-bridge',
    );
    const fakeHome = path.join(baseRoot, 'demo-home');
    const customCopilotState = path.join(baseRoot, 'custom-copilot-state');

    const resolved = resolveAgentsStoragePaths({
      storageFsPath,
      globalStorageFsPath,
      homeDir: fakeHome,
      env: {},
    });
    assert.equal(
      resolved.workspaceStateDbPath,
      path.join(baseRoot, 'workspaceStorage', 'abc123', 'state.vscdb'),
    );
    assert.equal(
      resolved.agentHostDbPath,
      path.join(baseRoot, 'globalStorage', 'agent-host.db'),
    );
    assert.equal(
      resolved.copilotSessionStateDir,
      path.join(fakeHome, '.copilot', 'session-state'),
    );

    const noStorage = resolveAgentsStoragePaths({
      storageFsPath: null,
      globalStorageFsPath: null,
      homeDir: fakeHome,
      env: { AGY_BRIDGE_COPILOT_STATE_DIR: customCopilotState },
    });
    assert.equal(noStorage.workspaceStateDbPath, null);
    assert.equal(noStorage.agentHostDbPath, null);
    assert.equal(noStorage.copilotSessionStateDir, path.resolve(customCopilotState));
  });

  it('declares stable Agents Window support without proposed APIs and gates menus on isSessionsWindow', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      enabledApiProposals?: unknown;
      capabilities?: { agentsWindow?: { supported?: boolean } };
      contributes?: {
        menus?: Record<string, Array<{ command: string; when?: string }>>;
      };
    };

    assert.equal(pkg.enabledApiProposals, undefined, 'must never enable proposed APIs');
    assert.equal(pkg.capabilities?.agentsWindow?.supported, true);

    const chatInputMenus = pkg.contributes?.menus?.['chat/input/status'] ?? [];
    assert.equal(chatInputMenus.length, 2);
    assert.ok(chatInputMenus.some(m => m.command === 'antigravity.openAgentsTaskView' && m.when === 'isSessionsWindow && !isNewChatSession'));
    assert.ok(chatInputMenus.some(m => m.command === 'antigravity.openAgentsNewChatTaskView' && m.when === 'isSessionsWindow && isNewChatSession'));

    const cmdPalette = pkg.contributes?.menus?.commandPalette ?? [];
    assert.ok(cmdPalette.some(m => m.command === 'antigravity.openAgentsNewChatTaskView' && m.when === 'false'));
  });
});

describe('Read-only SQLite state/catalog readers and Copilot transcript evidence parser', () => {
  it('reads the workspace state.vscdb without ever locking it while VS Code writes', () => {
    const rawSqlite = getBuiltinNodeSqlite() as unknown as {
      DatabaseSync: new (p: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...args: unknown[]): unknown };
        close(): void;
      };
    };
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-agents-lock-'));
    const stateDbPath = path.join(tmpDir, 'state.vscdb');
    const db = new rawSqlite.DatabaseSync(stateDbPath);
    try {
      db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
      const write = db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)');
      const recency = (session: string) => JSON.stringify([{ session, chat: null }]);
      write.run('agentSessions.recencyHistory', recency('agent-host-copilotcli:/sess-a'));
      const idleSignature = computeSqliteSignature(stateDbPath);
      assert.ok(idleSignature);
      assert.equal(
        readAgentsWorkspaceState(stateDbPath).recencyHistory[0]?.sessionUri,
        'agent-host-copilotcli:/sess-a',
      );

      db.exec('BEGIN EXCLUSIVE');
      write.run('agentSessions.recencyHistory', recency('agent-host-copilotcli:/sess-b'));
      assert.ok(fs.existsSync(`${stateDbPath}-journal`), 'the uncommitted write keeps a hot journal');
      assert.notEqual(
        computeSqliteSignature(stateDbPath),
        idleSignature,
        'the rollback journal invalidates the cached workspace signature',
      );
      const during = readAgentsWorkspaceState(stateDbPath);
      assert.equal(during.status, 'error', 'a write in progress is reported instead of reading a live lock');
      assert.equal(during.errorCode, 'SQLITE_BUSY');
      db.exec('COMMIT');

      const opened: string[] = [];
      const spy = {
        DatabaseSync: function (p: string, o?: { readOnly?: boolean }) {
          opened.push(path.resolve(p));
          const Ctor = rawSqlite.DatabaseSync as unknown as new (p: string, o?: object) => object;
          return o ? new Ctor(p, o) : new Ctor(p);
        },
      } as unknown as ReturnType<typeof getBuiltinNodeSqlite>;
      const after = readAgentsWorkspaceState(stateDbPath, { sqliteModule: spy });
      assert.equal(opened.length, 1);
      assert.notEqual(
        opened[0].toLowerCase(),
        path.resolve(stateDbPath).toLowerCase(),
        'the live database is never opened',
      );
      assert.equal(after.status, 'ok', after.error);
      assert.equal(after.recencyHistory[0]?.sessionUri, 'agent-host-copilotcli:/sess-b');
      assert.equal(fs.existsSync(opened[0]), false, 'the private snapshot is removed after reading');
      assert.deepEqual(
        fs.readdirSync(tmpDir).sort(),
        ['state.vscdb'],
        'no lock, journal or copy is left beside the database',
      );
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reads committed workspace state from a private WAL snapshot', () => {
    const rawSqlite = getBuiltinNodeSqlite() as unknown as {
      DatabaseSync: new (p: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...args: unknown[]): unknown };
        close(): void;
      };
    };
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-agents-wal-'));
    const stateDbPath = path.join(tmpDir, 'state.vscdb');
    const db = new rawSqlite.DatabaseSync(stateDbPath);
    try {
      db.exec('PRAGMA journal_mode=WAL');
      db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
      db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
        'agentSessions.recencyHistory',
        JSON.stringify([{ session: 'agent-host-copilotcli:/wal-session', chat: null }]),
      );
      assert.ok(fs.statSync(`${stateDbPath}-wal`).size > 0, 'the committed row is still in the WAL');

      const state = readAgentsWorkspaceState(stateDbPath);
      assert.equal(state.status, 'ok', state.error);
      assert.equal(state.recencyHistory[0]?.sessionUri, 'agent-host-copilotcli:/wal-session');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reads a state.vscdb snapshot and agent-host.db strictly read-only with node:sqlite', () => {
    const rawSqlite = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as
      | { DatabaseSync: new (p: string) => { prepare(sql: string): { run(...args: unknown[]): unknown }; close(): void } }
      | undefined;
    assert.ok(getBuiltinNodeSqlite(), 'Node 22+/24+ test runtime must provide node:sqlite');
    assert.ok(rawSqlite, 'node:sqlite DatabaseSync must be available for fixture setup');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-agents-db-'));
    try {
      const stateDbPath = path.join(tmpDir, 'state.vscdb');
      const stateDb = new rawSqlite.DatabaseSync(stateDbPath);
      stateDb.prepare('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)').run();
      stateDb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
        'agentSessions.recencyHistory',
        JSON.stringify([
          { session: 'agent-host-copilotcli:/sess-b', chat: 'agent-host-copilotcli:/chat-b2' },
          { session: 'agent-host-copilotcli:/sess-a', chat: 'agent-host-copilotcli:/chat-a1' },
        ]),
      );
      stateDb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
        'agentSessions.gridState',
        JSON.stringify({
          version: 1,
          active: 'slot-2',
          sessions: [
            { id: 'slot-1', resource: 'agent-host-copilotcli:/sess-a' },
            { id: 'slot-2', resource: 'agent-host-copilotcli:/sess-b', chatResource: 'agent-host-copilotcli:/chat-b2' },
          ],
        }),
      );
      stateDb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
        'agentSessions.activeSessionStates',
        JSON.stringify([
          { sessionResource: 'agent-host-copilotcli:/sess-a', activeChatResource: 'agent-host-copilotcli:/chat-a1' },
        ]),
      );
      stateDb.close();

      const wsState = readAgentsWorkspaceState(stateDbPath);
      assert.equal(wsState.status, 'ok');
      assert.equal(wsState.recencyHistory.length, 2);
      assert.equal(wsState.recencyHistory[0].sessionUri, 'agent-host-copilotcli:/sess-b');
      assert.equal(wsState.recencyHistory[0].chatUri, 'agent-host-copilotcli:/chat-b2');
      assert.equal(wsState.gridState?.openPaneCount, 2);
      assert.equal(wsState.gridState?.activeIsNewChat, false);
      assert.equal(wsState.activeChatBySession.get('agent-host-copilotcli:/sess-a'), 'agent-host-copilotcli:/chat-a1');

      const ahDbPath = path.join(tmpDir, 'agent-host.db');
      const ahDb = new rawSqlite.DatabaseSync(ahDbPath);
      ahDb.prepare(`
        CREATE TABLE chats_v2 (
          chat_uri TEXT PRIMARY KEY,
          owner_session_uri TEXT NOT NULL,
          origin_session_uri TEXT,
          chat_order INTEGER,
          provider_data TEXT,
          working_directories TEXT,
          metadata TEXT,
          tombstoned INTEGER NOT NULL DEFAULT 0
        )
      `).run();
      ahDb.prepare(`
        CREATE TABLE session_chat_state (
          session_uri TEXT NOT NULL,
          chat_uri TEXT NOT NULL,
          is_default INTEGER NOT NULL,
          title TEXT,
          working_directories TEXT,
          launch_working_directories TEXT
        )
      `).run();
      ahDb.prepare(`
        CREATE TABLE scratch_folders (
          folder TEXT PRIMARY KEY,
          chat_uri TEXT NOT NULL,
          state TEXT NOT NULL
        )
      `).run();

      ahDb.prepare(
        `INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'agent-host-copilotcli:/chat-a1',
        'agent-host-copilotcli:/sess-a',
        null,
        0,
        JSON.stringify({ sdkSessionId: 'sdk-aaa-111' }),
        JSON.stringify(['file:///D:/repos/shared-repo']),
        JSON.stringify({ title: 'Fix Auth' }),
        0,
      );
      ahDb.prepare(
        `INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'agent-host-copilotcli:/chat-b1',
        'agent-host-copilotcli:/sess-b',
        null,
        0,
        JSON.stringify({ sdkSessionId: 'sdk-bbb-111' }),
        JSON.stringify(['D:\\repos\\shared-repo']),
        JSON.stringify({}),
        0,
      );
      ahDb.prepare(
        `INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'agent-host-copilotcli:/chat-b2',
        'agent-host-copilotcli:/sess-b',
        null,
        1,
        JSON.stringify({ sdkSessionId: 'sdk-bbb-222' }),
        JSON.stringify(['D:\\repos\\shared-repo']),
        JSON.stringify({}),
        0,
      );
      // Tombstoned chat must be ignored
      ahDb.prepare(
        `INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'agent-host-copilotcli:/chat-deleted',
        'agent-host-copilotcli:/sess-a',
        null,
        2,
        JSON.stringify({ sdkSessionId: 'sdk-del-999' }),
        null,
        JSON.stringify({ title: 'Deleted' }),
        1,
      );
      ahDb.prepare(
        `INSERT INTO session_chat_state VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('agent-host-copilotcli:/sess-b', 'agent-host-copilotcli:/chat-b2', 0, 'Subchat B2 Title', null, null);
      ahDb.prepare(
        `INSERT INTO scratch_folders VALUES (?, ?, ?)`,
      ).run('C:\\Users\\demo\\.copilot\\chats\\scratch-a1', 'agent-host-copilotcli:/chat-a1', 'owned');
      ahDb.close();

      const catalog = readAgentHostCatalog(ahDbPath);
      assert.equal(catalog.status, 'ok');
      assert.equal(catalog.chats.length, 3);
      const chatA1 = catalog.chats.find(c => c.chatUri === 'agent-host-copilotcli:/chat-a1')!;
      const chatB2 = catalog.chats.find(c => c.chatUri === 'agent-host-copilotcli:/chat-b2')!;
      assert.equal(chatA1.ownerSessionChatCount, 1);
      assert.equal(chatA1.sdkSessionId, 'sdk-aaa-111');
      assert.equal(chatA1.scratchFolders.length, 1);
      assert.equal(chatB2.ownerSessionChatCount, 2);
      assert.equal(chatB2.title, 'Subchat B2 Title');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts causal Antigravity launch evidence from events.jsonl while ignoring here-strings, shell_id, and read-only commands', () => {
    const lines = [
      // Read-only doctor/progress command must NOT produce launch evidence
      JSON.stringify({
        type: 'tool.execution_start',
        timestamp: '2026-12-01T07:00:00.000Z',
        data: {
          toolCallId: 'tc-ro',
          toolName: 'powershell',
          arguments: { command: 'node agy-bridge-runner.mjs doctor --json', shell_id: '20261201-070000-dead00' },
        },
      }),
      // PowerShell command containing a pasted fake run ID inside a here-string must NOT extract the fake run ID
      JSON.stringify({
        type: 'tool.execution_start',
        timestamp: '2026-12-01T07:01:00.000Z',
        data: {
          toolCallId: 'tc-launch-1',
          toolName: 'powershell',
          arguments: {
            command: [
              "$brief = @'",
              'Investigate --run-id fake-herestring-run and agy-run/runs/20261201-010101-abcdef',
              "'@",
              'node ./scripts/agy-bridge-runner.mjs run --cwd "D:\\repos\\shared-repo" --run-id "run-real-001" --brief-file "C:\\tmp\\b1.md" --json',
            ].join('\n'),
          },
        },
      }),
      JSON.stringify({
        type: 'tool.execution_complete',
        timestamp: '2026-12-01T07:02:00.000Z',
        data: {
          toolCallId: 'tc-launch-1',
          toolName: 'powershell',
          success: true,
          result: JSON.stringify({ run_id: 'run-real-001', status: 'ok' }),
        },
      }),
      // Unnamed launch completed with auto-generated run_id in stdout
      JSON.stringify({
        type: 'tool.execution_start',
        timestamp: '2026-12-01T07:03:00.000Z',
        data: {
          toolCallId: 'tc-launch-2',
          toolName: 'powershell',
          arguments: { command: 'node agy-bridge-runner.mjs run --cwd "D:\\repos\\shared-repo" --brief "Refactor cache" --json' },
        },
      }),
      JSON.stringify({
        type: 'tool.execution_complete',
        timestamp: '2026-12-01T07:04:00.000Z',
        data: {
          toolCallId: 'tc-launch-2',
          toolName: 'powershell',
          success: true,
          result: '{"run_id":"20261201-070305-abc123","status":"ok"}',
        },
      }),
      // Active uncompleted unnamed launch without --brief/--brief-file/--run-id
      JSON.stringify({
        type: 'tool.execution_start',
        timestamp: '2026-12-01T07:05:00.000Z',
        data: {
          toolCallId: 'tc-launch-3',
          toolName: 'powershell',
          arguments: { command: 'python agy_run.py run --cwd "D:\\repos\\shared-repo" --continue-last' },
        },
      }),
    ].join('\n');

    const ev = parseCopilotTranscriptEvidenceText('sdk-test', 'events.jsonl', 'sig-1', lines);
    const runIds = ev.runEvidences.map(r => r.runId);
    assert.ok(runIds.includes('run-real-001'));
    assert.ok(runIds.includes('20261201-070305-abc123'));
    assert.equal(runIds.includes('fake-herestring-run'), false, 'must strip PowerShell here-strings');
    assert.equal(runIds.includes('20261201-070000-dead00'), false, 'must ignore shell_id and read-only commands');
    assert.equal(ev.briefFileEvidences.length, 1);
    assert.equal(ev.briefFileEvidences[0].briefFilePath, 'C:\\tmp\\b1.md');
    assert.equal(ev.inlineBriefEvidences.length, 1);
    assert.equal(
      ev.inlineBriefEvidences[0].briefSha256,
      crypto.createHash('sha256').update('Refactor cache', 'utf8').digest('hex'),
    );
    assert.equal(ev.activeUnnamedLaunches.length, 1);
    assert.equal(ev.activeUnnamedLaunches[0].toolCallId, 'tc-launch-3');
  });
});

describe('Bundled runner origin-chat metadata capture and parser integration', () => {
  it('persists explicit --origin-chat-uri/--origin-session-uri/--origin-chat-id and brief_file/brief_sha256', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-origin-meta-'));
    try {
      const fakeCli = path.join(tmpRoot, 'fake-agy.mjs');
      fs.writeFileSync(
        fakeCli,
        [
          'console.log(JSON.stringify({ event: "init", conversation_id: "conv-1", init: { model: "gemini-2.5-pro" } }));',
          'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: "conv-1", response: "Done!" } }));',
        ].join('\n'),
        'utf8',
      );
      const briefPath = path.join(tmpRoot, 'my-brief.md');
      fs.writeFileSync(briefPath, 'Check Agents Window metadata', 'utf8');
      const runsDir = path.join(tmpRoot, 'runs');

      const res = spawnSync(
        process.execPath,
        [
          BUNDLED_RUNNER,
          'run',
          '--cwd',
          tmpRoot,
          '--origin-workspace',
          tmpRoot,
          '--origin-chat-uri',
          'agent-host-copilotcli:/chat-explicit-1',
          '--origin-session-uri',
          'agent-host-copilotcli:/sess-explicit-1',
          '--origin-chat-id',
          'sdk-explicit-1',
          '--run-id',
          'run-meta-test-1',
          '--runs-dir',
          runsDir,
          '--cli-path',
          fakeCli,
          '--brief-file',
          briefPath,
          '--no-snapshot',
          '--json',
        ],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(res.status, 0, res.stderr);
      const parsed = parseRunDirectory(path.join(runsDir, 'run-meta-test-1'));
      assert.ok(parsed);
      assert.equal(parsed.originChatUri, 'agent-host-copilotcli:/chat-explicit-1');
      assert.equal(parsed.originSessionUri, 'agent-host-copilotcli:/sess-explicit-1');
      assert.equal(parsed.originChatId, 'sdk-explicit-1');
      assert.equal(parsed.briefFile, path.resolve(briefPath));
      assert.equal(
        parsed.briefSha256,
        crypto.createHash('sha256').update('Check Agents Window metadata', 'utf8').digest('hex'),
      );

      // Workspaceless /.copilot/chats/<uuid> auto-populates origin_chat_id when no explicit flag is passed
      const copilotChatDir = path.join(tmpRoot, '.copilot', 'chats', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890');
      fs.mkdirSync(copilotChatDir, { recursive: true });
      const res2 = spawnSync(
        process.execPath,
        [
          BUNDLED_RUNNER,
          'run',
          '--cwd',
          copilotChatDir,
          '--origin-workspace',
          copilotChatDir,
          '--run-id',
          'run-copilot-auto-1',
          '--runs-dir',
          runsDir,
          '--cli-path',
          fakeCli,
          '--brief',
          'Workspaceless check',
          '--no-snapshot',
          '--json',
        ],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(res2.status, 0, res2.stderr);
      const parsed2 = parseRunDirectory(path.join(runsDir, 'run-copilot-auto-1'));
      assert.ok(parsed2);
      assert.equal(parsed2.originChatId, 'a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Chat <-> Run strict isolation, parallel same-workspace chats, and deterministic ordering', () => {
  it('never infers chat association from workspace folder alone', () => {
    const chatA = makeChat('chat-a');
    const chatB = makeChat('chat-b');
    const runInSharedRepo = makeRun('run-shared-1', { alive: true, status: 'running' });

    const idx = buildChatRunAssociationIndex(
      [runInSharedRepo],
      [chatA, chatB],
      new Map(),
      { pathOptions: WIN_PATH_OPTS },
    );

    assert.deepEqual(idx.runsByChatKey.get(chatA.chatKey), []);
    assert.deepEqual(idx.runsByChatKey.get(chatB.chatKey), []);
    assert.equal(idx.assignmentByRunId.has('run-shared-1'), false);
  });

  it('strictly isolates parallel runs across two chats in the SAME workspace via explicit metadata, --run-id, brief_file, and brief_sha256', () => {
    const chatA = makeChat('chat-a');
    const chatB = makeChat('chat-b');
    const chatC = makeChat('chat-c'); // no runs at all, same repo!

    const briefHashB = crypto.createHash('sha256').update('Fix cache bug in B', 'utf8').digest('hex');

    const runA1 = makeRun('run-a1', {
      alive: false,
      startedEpoch: 1796000100,
      originChatUri: chatA.chatUri,
    });
    const runA2 = makeRun('run-a2', {
      alive: true,
      status: 'running',
      startedEpoch: 1796000200,
      briefFile: 'C:\\tmp\\brief-a2.md',
    });
    const runB1 = makeRun('run-b1', {
      alive: true,
      status: 'running',
      startedEpoch: 1796000205,
      briefSha256: briefHashB,
    });
    const runForeign = makeRun('run-foreign', {
      alive: true,
      status: 'running',
      startedEpoch: 1796000210,
      originChatUri: 'agent-host-copilotcli:/other-window-chat',
    });

    const transcripts = new Map<string, ChatTranscriptEvidence>([
      [
        chatA.chatKey,
        {
          sdkSessionId: chatA.sdkSessionId!,
          transcriptPath: 'a/events.jsonl',
          signature: 's1',
          runEvidences: [],
          briefFileEvidences: [
            { briefFilePath: 'C:\\tmp\\brief-a2.md', toolCallId: 'tc-a2', startedAtMs: 1796000195000, completed: false },
          ],
          inlineBriefEvidences: [],
          activeUnnamedLaunches: [],
        },
      ],
      [
        chatB.chatKey,
        {
          sdkSessionId: chatB.sdkSessionId!,
          transcriptPath: 'b/events.jsonl',
          signature: 's2',
          runEvidences: [],
          briefFileEvidences: [],
          inlineBriefEvidences: [
            { briefSha256: briefHashB, toolCallId: 'tc-b1', startedAtMs: 1796000200000, completed: false },
          ],
          activeUnnamedLaunches: [],
        },
      ],
    ]);

    const idx = buildChatRunAssociationIndex(
      [runA1, runA2, runB1, runForeign],
      [chatA, chatB, chatC],
      transcripts,
      { pathOptions: WIN_PATH_OPTS },
    );

    const aRuns = idx.runsByChatKey.get(chatA.chatKey) ?? [];
    const bRuns = idx.runsByChatKey.get(chatB.chatKey) ?? [];
    const cRuns = idx.runsByChatKey.get(chatC.chatKey) ?? [];

    assert.deepEqual(aRuns.map(e => e.run.runId), ['run-a2', 'run-a1'], 'live run must sort before completed run');
    assert.deepEqual(bRuns.map(e => e.run.runId), ['run-b1']);
    assert.deepEqual(cRuns, [], 'chat C with no runs must stay completely empty');
    assert.equal(idx.assignmentByRunId.has('run-foreign'), false, 'foreign origin_chat_uri must never fall back');

    // Deterministic default selection prefers live run; explicit selection stays within that chat only
    assert.equal(selectRunForChat(aRuns)?.run.runId, 'run-a2');
    assert.equal(selectRunForChat(aRuns, 'run-a1')?.run.runId, 'run-a1');
    assert.equal(selectRunForChat(aRuns, 'run-b1')?.run.runId, 'run-a2', 'another chat runId must never be selected');
  });

  it('refuses to guess when two parallel chats launch unnamed runs simultaneously in the same workspace', () => {
    const chatA = makeChat('chat-a');
    const chatB = makeChat('chat-b');
    const run1 = makeRun('run-unnamed-1', { alive: true, status: 'running', startedEpoch: 1796000500 });
    const run2 = makeRun('run-unnamed-2', { alive: true, status: 'running', startedEpoch: 1796000502 });

    const transcripts = new Map<string, ChatTranscriptEvidence>([
      [
        chatA.chatKey,
        {
          sdkSessionId: chatA.sdkSessionId!,
          transcriptPath: 'a/events.jsonl',
          signature: 's1',
          runEvidences: [],
          briefFileEvidences: [],
          inlineBriefEvidences: [],
          activeUnnamedLaunches: [
            { toolCallId: 'tc-a', startedAtMs: 1796000498000, cwdArgs: ['D:\\repos\\shared-repo'], originWorkspaceArgs: [] },
          ],
        },
      ],
      [
        chatB.chatKey,
        {
          sdkSessionId: chatB.sdkSessionId!,
          transcriptPath: 'b/events.jsonl',
          signature: 's2',
          runEvidences: [],
          briefFileEvidences: [],
          inlineBriefEvidences: [],
          activeUnnamedLaunches: [
            { toolCallId: 'tc-b', startedAtMs: 1796000499000, cwdArgs: ['D:\\repos\\shared-repo'], originWorkspaceArgs: [] },
          ],
        },
      ],
    ]);

    const idx = buildChatRunAssociationIndex(
      [run1, run2],
      [chatA, chatB],
      transcripts,
      { pathOptions: WIN_PATH_OPTS },
    );

    assert.deepEqual(idx.runsByChatKey.get(chatA.chatKey), []);
    assert.deepEqual(idx.runsByChatKey.get(chatB.chatKey), []);
    assert.equal(idx.ambiguousChatKeys.has(chatA.chatKey), true);
    assert.equal(idx.ambiguousChatKeys.has(chatB.chatKey), true);
    assert.equal(idx.ambiguousRunIds.has('run-unnamed-1'), true);
    assert.equal(idx.ambiguousRunIds.has('run-unnamed-2'), true);
  });

  it('binds a unique 1-to-1 live unnamed launch cleanly when uncontended and isolates sub-chats and scratch folders', () => {
    const sub1 = makeChat('sub-1', {
      ownerSessionUri: 'agent-host-copilotcli:/shared-session',
      ownerSessionChatCount: 2,
      scratchFolders: ['C:\\Users\\demo\\.copilot\\chats\\scratch-sub1'],
    });
    const sub2 = makeChat('sub-2', {
      ownerSessionUri: 'agent-host-copilotcli:/shared-session',
      ownerSessionChatCount: 2,
    });

    const scratchRun = makeRun('run-scratch-sub1', {
      cwd: 'C:\\Users\\demo\\.copilot\\chats\\scratch-sub1',
      originCwd: 'C:\\Users\\demo\\.copilot\\chats\\scratch-sub1',
    });
    const uniqueLive = makeRun('run-unique-sub2', {
      alive: true,
      status: 'running',
      startedEpoch: 1796000600,
    });
    const ambiguousSessionOnly = makeRun('run-session-only', {
      originSessionUri: 'agent-host-copilotcli:/shared-session',
    });

    const transcripts = new Map<string, ChatTranscriptEvidence>([
      [
        sub2.chatKey,
        {
          sdkSessionId: sub2.sdkSessionId!,
          transcriptPath: 'sub2/events.jsonl',
          signature: 's2',
          runEvidences: [],
          briefFileEvidences: [],
          inlineBriefEvidences: [],
          activeUnnamedLaunches: [
            { toolCallId: 'tc-sub2', startedAtMs: 1796000595000, cwdArgs: ['D:\\repos\\shared-repo'], originWorkspaceArgs: [] },
          ],
        },
      ],
    ]);

    const idx = buildChatRunAssociationIndex(
      [scratchRun, uniqueLive, ambiguousSessionOnly],
      [sub1, sub2],
      transcripts,
      { pathOptions: WIN_PATH_OPTS },
    );

    assert.deepEqual((idx.runsByChatKey.get(sub1.chatKey) ?? []).map(e => e.run.runId), ['run-scratch-sub1']);
    assert.deepEqual((idx.runsByChatKey.get(sub2.chatKey) ?? []).map(e => e.run.runId), ['run-unique-sub2']);
    assert.equal(idx.assignmentByRunId.has('run-session-only'), false, 'session-only URI with 2 sub-chats must not guess');
  });

  it('merges synthetic chats from workspaceState during the agent-host.db flush race window', () => {
    const merged = mergeSyntheticChatsFromWorkspaceState([], {
      status: 'ok',
      signature: 'sig',
      recencyHistory: [{ sessionUri: 'agent-host-copilotcli:/brand-new', chatUri: 'agent-host-copilotcli:/brand-new-chat' }],
      gridState: null,
      activeChatBySession: new Map(),
    });
    assert.equal(merged.length, 1);
    assert.equal(merged[0].chatUri, 'agent-host-copilotcli:/brand-new-chat');
    assert.equal(merged[0].isSynthetic, true);
  });

  it('translates real VS Code 1.147.0 frontend UI URIs to backend AHP base64url URIs without ghost synthetic chats', () => {
    const rawSqlite = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as
      | { DatabaseSync: new (p: string) => { prepare(sql: string): { run(...args: unknown[]): unknown }; close(): void } }
      | undefined;
    assert.ok(rawSqlite);

    const sessionUuid = '8e9326e5-1111-4444-8888-abcdef012345';
    const backendSessionUri = `ahp-session:/${sessionUuid}`;
    const b64Session = Buffer.from(backendSessionUri, 'utf8').toString('base64url');
    const backendDefaultChatUri = `ahp-chat://default/${b64Session}`;
    const backendTab2ChatUri = `ahp-chat://TabTwo/${b64Session}`;
    const frontendSessionUri = `agent-host-copilotcli:/${sessionUuid}`;
    const frontendTab2Uri = `${frontendSessionUri}#TabTwo`;

    // Case-sensitive base64url must NOT be lowercased by normalizeChatUriKey
    assert.equal(normalizeChatUriKey(backendDefaultChatUri), backendDefaultChatUri);
    assert.equal(normalizeChatUriKey(`AHP-CHAT://TabTwo/${b64Session}/`), backendTab2ChatUri);
    assert.equal(extractSessionUriLeaf(backendDefaultChatUri), sessionUuid);
    assert.equal(extractChatUriLeaf(backendDefaultChatUri), sessionUuid);
    assert.equal(extractChatUriLeaf(frontendTab2Uri), 'tabtwo');
    assert.equal(extractChatUriLeaf(`${frontendSessionUri}#subagent/sub-99`), 'sub-99');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ahp-uri-'));
    try {
      const stateDbPath = path.join(tmpDir, 'state.vscdb');
      const stateDb = new rawSqlite.DatabaseSync(stateDbPath);
      stateDb.prepare('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)').run();
      stateDb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
        'agentSessions.recencyHistory',
        JSON.stringify([{ session: frontendSessionUri }]),
      );
      stateDb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
        'agentSessions.activeSessionStates',
        JSON.stringify([{ sessionResource: frontendSessionUri, activeChatResource: frontendSessionUri }]),
      );
      stateDb.close();

      const ahDbPath = path.join(tmpDir, 'agent-host.db');
      const ahDb = new rawSqlite.DatabaseSync(ahDbPath);
      ahDb.prepare(`
        CREATE TABLE chats_v2 (
          chat_uri TEXT PRIMARY KEY,
          owner_session_uri TEXT NOT NULL,
          origin_session_uri TEXT,
          chat_order INTEGER,
          provider_data TEXT,
          working_directories TEXT,
          metadata TEXT,
          tombstoned INTEGER NOT NULL DEFAULT 0
        )
      `).run();
      ahDb.prepare(`INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        backendDefaultChatUri,
        backendSessionUri,
        null,
        0,
        JSON.stringify({ sdkSessionId: 'sdk-default-1111' }),
        JSON.stringify(['file:///D:/repos/shared-repo']),
        JSON.stringify({ title: 'Main AHP Chat' }),
        0,
      );
      ahDb.prepare(`INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        backendTab2ChatUri,
        backendSessionUri,
        null,
        1,
        JSON.stringify({ sdkSessionId: 'sdk-tabtwo-2222' }),
        JSON.stringify(['file:///D:/repos/shared-repo']),
        JSON.stringify({ title: 'Second Tab Chat' }),
        0,
      );
      ahDb.close();

      const wsState = readAgentsWorkspaceState(stateDbPath);
      const catalog = readAgentHostCatalog(ahDbPath);
      const merged = mergeSyntheticChatsFromWorkspaceState(catalog.chats, wsState);

      // Must NOT inject a duplicate ghost synthetic chat for frontendSessionUri!
      assert.equal(merged.length, 2, 'must not inject ghost synthetic chat when backend AHP chat exists');
      assert.equal(merged.some(c => c.isSynthetic), false);

      const runDefault = makeRun('run-ahp-default-1', { alive: true, status: 'running', startedEpoch: 1796001000 });
      const runTab2 = makeRun('run-ahp-tab2-1', {
        alive: false,
        status: 'ok',
        startedEpoch: 1796001010,
        originChatUri: frontendTab2Uri,
      });

      const transcripts = new Map<string, ChatTranscriptEvidence>([
        [
          normalizeChatUriKey(backendDefaultChatUri),
          parseCopilotTranscriptEvidenceText(
            'sdk-default-1111',
            'events.jsonl',
            's1',
            JSON.stringify({
              type: 'tool.execution_start',
              timestamp: '2026-12-01T08:00:00.000Z',
              data: {
                toolCallId: 'tc-1',
                toolName: 'powershell',
                arguments: { command: 'node agy-bridge-runner.mjs run --run-id run-ahp-default-1 --cwd "D:\\repos\\shared-repo"' },
              },
            }),
          ),
        ],
      ]);

      const assoc = buildChatRunAssociationIndex([runDefault, runTab2], merged, transcripts, {
        pathOptions: WIN_PATH_OPTS,
      });

      const coord = new AgentsTaskCoordinator();
      const snapDefault = coord.reconcile({
        workspaceState: wsState,
        catalog: { ...catalog, chats: merged },
        association: assoc,
        currentWorkspaceFolders: ['D:\\repos\\shared-repo'],
        nowMs: 1000,
        pathOptions: WIN_PATH_OPTS,
      });
      assert.equal(snapDefault.target.kind, 'chat');
      if (snapDefault.target.kind === 'chat') {
        assert.equal(snapDefault.target.chatUri, backendDefaultChatUri);
        assert.equal(snapDefault.target.title, 'Main AHP Chat');
        assert.equal(snapDefault.target.sdkSessionId, 'sdk-default-1111');
      }
      assert.equal(snapDefault.selectedRun?.run.runId, 'run-ahp-default-1');

      // Switching active recency entry to frontend #TabTwo resolves to backend ahp-chat://TabTwo/<b64>
      const wsTab2 = {
        ...wsState,
        recencyHistory: [{ sessionUri: frontendSessionUri, chatUri: frontendTab2Uri }],
      };
      const snapTab2 = coord.reconcile({
        workspaceState: wsTab2,
        catalog: { ...catalog, chats: merged },
        association: assoc,
        currentWorkspaceFolders: ['D:\\repos\\shared-repo'],
        nowMs: 2000,
        pathOptions: WIN_PATH_OPTS,
      });
      assert.equal(snapTab2.target.kind, 'chat');
      if (snapTab2.target.kind === 'chat') {
        assert.equal(snapTab2.target.chatUri, backendTab2ChatUri);
        assert.equal(snapTab2.target.title, 'Second Tab Chat');
      }
      assert.equal(snapTab2.selectedRun?.run.runId, 'run-ahp-tab2-1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('filters chat_order IS NULL subagents and archived chats, honors session_chat_catalogs.default_chat_uri, and guards optional columns', () => {
    const rawSqlite = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as
      | { DatabaseSync: new (p: string) => { prepare(sql: string): { run(...args: unknown[]): unknown }; close(): void } }
      | undefined;
    assert.ok(rawSqlite);

    const sessionUuid = '55555555-2222-3333-4444-666666666666';
    const backendSess = `ahp-session:/${sessionUuid}`;
    const b64 = Buffer.from(backendSess, 'utf8').toString('base64url');
    const mainChatUri = `ahp-chat://default/${b64}`;
    const subagentUri = `ahp-chat://subagent/${b64}/tool-call-1`;
    const detachedUri = `ahp-chat:/detached-child-999`;
    const archivedUri = `ahp-chat://old-archived/${b64}`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-subagent-db-'));
    try {
      const ahDbPath = path.join(tmpDir, 'agent-host.db');
      const db = new rawSqlite.DatabaseSync(ahDbPath);
      db.prepare(`
        CREATE TABLE chats_v2 (
          chat_uri TEXT PRIMARY KEY,
          owner_session_uri TEXT NOT NULL,
          chat_order INTEGER,
          parent_chat TEXT,
          origin TEXT,
          provider_data TEXT,
          working_directories TEXT,
          metadata TEXT,
          tombstoned INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0
        )
      `).run();
      db.prepare(`
        CREATE TABLE session_chat_catalogs (
          session_uri TEXT PRIMARY KEY,
          default_chat_uri TEXT NOT NULL
        )
      `).run();

      // Insert internal subagent (chat_order = NULL, origin.kind = tool) FIRST — SQLite ASC sorts NULL before 0!
      db.prepare(`INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        subagentUri,
        backendSess,
        null,
        mainChatUri,
        JSON.stringify({ kind: 'tool' }),
        JSON.stringify({ sdkSessionId: 'sdk-subagent-child' }),
        null,
        JSON.stringify({}),
        0,
        0,
      );
      // Detached/moved row (chat_order = NULL, no origin)
      db.prepare(`INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        detachedUri,
        backendSess,
        null,
        null,
        null,
        JSON.stringify({ sdkSessionId: 'sdk-detached' }),
        null,
        JSON.stringify({}),
        0,
        0,
      );
      // Archived row (archived = 1)
      db.prepare(`INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        archivedUri,
        backendSess,
        1,
        null,
        null,
        JSON.stringify({ sdkSessionId: 'sdk-archived' }),
        null,
        JSON.stringify({ title: 'Archived Tab' }),
        0,
        1,
      );
      // Real main chat (chat_order = 0)
      db.prepare(`INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        mainChatUri,
        backendSess,
        0,
        null,
        null,
        JSON.stringify({ sdkSessionId: 'sdk-main-chat' }),
        JSON.stringify(['D:\\repos\\shared-repo']),
        JSON.stringify({ title: 'Real Main Chat' }),
        0,
        0,
      );
      db.prepare(`INSERT INTO session_chat_catalogs VALUES (?, ?)`).run(backendSess, mainChatUri);
      db.close();

      const catalog = readAgentHostCatalog(ahDbPath);
      assert.equal(catalog.status, 'ok');
      assert.equal(catalog.chats.length, 1, 'subagents, detached NULL-order rows, and archived rows must be excluded');
      assert.equal(catalog.chats[0].chatUri, mainChatUri);
      assert.equal(catalog.chats[0].title, 'Real Main Chat');
      assert.equal(catalog.chats[0].sdkSessionId, 'sdk-main-chat');
      assert.equal(catalog.chats[0].isDefault, true);
      assert.equal(catalog.chats[0].ownerSessionChatCount, 1, 'subagents must not inflate ownerSessionChatCount');

      // Verify soleSessionToken works (was broken when subagent inflated ownerSessionChatCount to 2)
      const scratchCwdRun = makeRun('run-sole-sess', {
        cwd: `C:\\Users\\demo\\.copilot\\chats\\${sessionUuid}`,
        originCwd: `C:\\Users\\demo\\.copilot\\chats\\${sessionUuid}`,
      });
      const assoc = buildChatRunAssociationIndex([scratchCwdRun], catalog.chats, new Map(), {
        pathOptions: WIN_PATH_OPTS,
      });
      assert.equal(assoc.assignmentByRunId.get('run-sole-sess')?.chatKey, catalog.chats[0].chatKey);

      // Verify minimal schema (missing optional columns) reads cleanly via PRAGMA table_info
      const minDbPath = path.join(tmpDir, 'minimal-agent-host.db');
      const minDb = new rawSqlite.DatabaseSync(minDbPath);
      minDb.prepare(`CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT)`).run();
      minDb.prepare(`INSERT INTO chats_v2 VALUES (?, ?)`).run(mainChatUri, backendSess);
      minDb.close();
      const minCat = readAgentHostCatalog(minDbPath);
      assert.equal(minCat.status, 'ok');
      assert.equal(minCat.chats.length, 1);
      assert.equal(minCat.chats[0].isDefault, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
