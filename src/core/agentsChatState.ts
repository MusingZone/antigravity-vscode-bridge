import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

export interface AgentsRecencyEntry {
  sessionUri: string;
  chatUri: string | null;
}

export interface AgentsGridSlot {
  id: string;
  sessionUri: string | null;
  chatUri: string | null;
}

export interface AgentsGridState {
  activeSlotId: string | null;
  activeSessionUri: string | null;
  activeChatUri: string | null;
  activeIsNewChat: boolean;
  openPaneCount: number;
  slots: AgentsGridSlot[];
}

export interface AgentsWorkspaceStateSnapshot {
  status: 'ok' | 'missing' | 'sqlite_unavailable' | 'error';
  error?: string;
  errorCode?: string;
  signature: string | null;
  recencyHistory: AgentsRecencyEntry[];
  gridState: AgentsGridState | null;
  activeChatBySession: Map<string, string>;
}

export interface AgentChatRecord {
  /** Canonical lookup key: normalized `chatUri` when present, otherwise normalized `ownerSessionUri`. */
  chatKey: string;
  chatUri: string;
  ownerSessionUri: string;
  originSessionUri: string | null;
  sdkSessionId: string | null;
  title: string | null;
  isDefault: boolean;
  chatOrder: number;
  workingDirectories: string[];
  scratchFolders: string[];
  /** Count of non-tombstoned, user-facing chats belonging to `ownerSessionUri`. */
  ownerSessionChatCount: number;
  /** True when synthesized transiently from `state.vscdb` before `agent-host.db` flushes the row. */
  isSynthetic?: boolean;
}

export interface ParsedAgentUri {
  raw: string;
  normalizedKey: string;
  scheme: string;
  /** Session leaf ID (lowercased) when known (from path leaf or decoded base64url in `ahp-chat://`). */
  sessionId: string | null;
  /** Decoded owner session URI when parsed from shaped `ahp-chat://<kind>/<base64url>[/...]`. */
  decodedOwnerSessionUri: string | null;
  /** Chat discriminator inside the session. */
  chatKind: 'default' | 'named' | 'subagent' | 'opaque';
  /** Named chat tab ID (`ahp-chat://<chatId>/<b64>` or `#<chatId>`), preserving original case. */
  chatId: string | null;
  /** Subagent ID (`ahp-chat://subagent/<b64>/<id>` or `#subagent/<id>`), preserving original case. */
  subagentId: string | null;
  /** Opaque leaf ID (lowercased) for non-shaped single-path URIs (`ahp-chat:/<uuid>`, `agent-host-copilotcli:/<uuid>`). */
  opaqueLeaf: string | null;
}

export interface AgentHostCatalogSnapshot {
  status: 'ok' | 'missing' | 'sqlite_unavailable' | 'error';
  error?: string;
  signature: string | null;
  chats: AgentChatRecord[];
}

export interface TranscriptRunEvidence {
  runId: string;
  source: 'explicit_launch' | 'launch_result' | 'dedicated_tool';
  toolCallId: string;
  startedAtMs: number | null;
  completed: boolean;
}

export interface TranscriptBriefFileEvidence {
  briefFilePath: string;
  toolCallId: string;
  startedAtMs: number | null;
  completed: boolean;
}

export interface TranscriptInlineBriefEvidence {
  briefSha256: string;
  toolCallId: string;
  startedAtMs: number | null;
  completed: boolean;
}

export interface TranscriptActiveUnnamedLaunch {
  toolCallId: string;
  startedAtMs: number | null;
  cwdArgs: string[];
  originWorkspaceArgs: string[];
}

export interface ChatTranscriptEvidence {
  sdkSessionId: string;
  transcriptPath: string;
  signature: string;
  runEvidences: TranscriptRunEvidence[];
  briefFileEvidences: TranscriptBriefFileEvidence[];
  inlineBriefEvidences: TranscriptInlineBriefEvidence[];
  activeUnnamedLaunches: TranscriptActiveUnnamedLaunch[];
}

interface SqliteStatementLike {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

interface NodeSqliteModuleLike {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabaseLike;
}

const AGY_RUN_ID_VALID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const AGY_TRUNCATED_TIMESTAMP_ID_RE = /^20\d{6}-\d{6}-[a-f0-9]{1,5}$/i;
const AGY_FILENAME_EXT_RE =
  /\.(?:md|py|ps1|psm1|psd1|json|jsonl|log|txt|mjs|cjs|js|ts|tsx|jsx|yml|yaml|toml|ini|cfg|bat|cmd|sh|diff|patch|csv|html|css|xml|zip|gz|bak|tmp|lock|exe|dll)$/i;
const AGY_RESERVED_NON_RUN_IDS = new Set([
  'agy-run',
  'agy-tools',
  'none',
  'null',
  'undefined',
  'unknown',
  'true',
  'false',
  'string',
  'run_id',
  'runid',
]);
const AGY_READONLY_SUBCMD_RE =
  /\b(?:agy_run\.py|agy-bridge-runner\.mjs)["'`]?(?:\s*,\s*|\s+)["'`]?(?:progress|status|changes|open-diffs|revert|cancel|last|doctor|ls|list)\b/i;

const EXPLICIT_LAUNCH_RUN_ID_PATTERNS = [
  /--run-id(?:=|\s+)["']?([A-Za-z0-9][A-Za-z0-9._-]{0,80})["']?/gi,
  /["']--run-id["']\s*,\s*["']([A-Za-z0-9][A-Za-z0-9._-]{0,80})["']/gi,
  /\$?run_?id\s*=\s*["']([A-Za-z0-9][A-Za-z0-9._-]{0,80})["']/gi,
];

const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024; // 16 MB safety bound

let cachedSqliteMod: NodeSqliteModuleLike | null | undefined;

export function getBuiltinNodeSqlite(): NodeSqliteModuleLike | null {
  if (cachedSqliteMod !== undefined) {
    return cachedSqliteMod;
  }
  try {
    const proc = process as unknown as {
      getBuiltinModule?: (id: string) => unknown;
    };
    const mod =
      typeof proc.getBuiltinModule === 'function'
        ? (proc.getBuiltinModule('node:sqlite') as NodeSqliteModuleLike | undefined)
        : undefined;
    if (mod && typeof mod.DatabaseSync === 'function') {
      cachedSqliteMod = mod;
      return cachedSqliteMod;
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const reqMod = require('node:sqlite') as NodeSqliteModuleLike | undefined;
    cachedSqliteMod = reqMod && typeof reqMod.DatabaseSync === 'function' ? reqMod : null;
  } catch {
    cachedSqliteMod = null;
  }
  return cachedSqliteMod;
}

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function tryDecodeBase64UrlUri(rawSegment: string): string | null {
  const cleaned = safeDecodeUriComponent(rawSegment).trim();
  if (!cleaned || !/^[A-Za-z0-9_-]{4,}={0,2}$/.test(cleaned)) {
    return null;
  }
  try {
    let b64 = cleaned.replace(/-/g, '+').replace(/_/g, '/');
    const rem = b64.length % 4;
    if (rem === 1) {
      return null;
    }
    if (rem > 0) {
      b64 += '='.repeat(4 - rem);
    }
    const decoded = Buffer.from(b64, 'base64').toString('utf8').trim();
    if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) {
      return null;
    }
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:.+/.test(decoded)) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function extractPathLeafToken(rawPath: string): string | null {
  const withoutQuery = rawPath.split('?')[0].replace(/\/+$/, '');
  if (!withoutQuery) {
    return null;
  }
  const lastSlash = withoutQuery.lastIndexOf('/');
  const seg = lastSlash >= 0 ? withoutQuery.slice(lastSlash + 1) : withoutQuery;
  const decoded = safeDecodeUriComponent(seg).trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{1,128}$/i.test(decoded) ? decoded : null;
}

/**
 * Normalizes a VS Code Agents Window session/chat URI into a stable map key.
 * Preserves case for case-sensitive base64url segments in shaped `ahp-chat://...`
 * URIs and `#fragment` discriminators while normalizing scheme and trailing slashes.
 */
export function normalizeChatUriKey(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  const hashIdx = trimmed.indexOf('#');
  const baseRaw = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
  const base = baseRaw.replace(/\/+$/, '');
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/.exec(base);
  if (!schemeMatch) {
    return `${base}${fragment}`.toLowerCase();
  }
  const scheme = schemeMatch[1].toLowerCase();
  const rest = schemeMatch[2];
  // Shaped `ahp-chat://<kindOrId>/<base64url(ownerSessionUri)>[/<subagentId>]` carries
  // case-sensitive base64url segments and tab IDs — never lowercase them.
  if (scheme === 'ahp-chat' && rest.startsWith('//')) {
    return `${scheme}:${rest}${fragment}`;
  }
  if (fragment) {
    return `${scheme}:${rest.toLowerCase()}${fragment}`;
  }
  return `${scheme}:${rest.toLowerCase()}`;
}

function parseAgentUriInternal(raw: string, depth: number): ParsedAgentUri | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const normalizedKey = normalizeChatUriKey(trimmed);
  const hashIdx = trimmed.indexOf('#');
  const baseRaw = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : '';
  const base = baseRaw.replace(/\/+$/, '');
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/.exec(base);

  if (!schemeMatch) {
    const leaf = extractPathLeafToken(base);
    return {
      raw: trimmed,
      normalizedKey,
      scheme: '',
      sessionId: leaf,
      decodedOwnerSessionUri: null,
      chatKind: 'opaque',
      chatId: null,
      subagentId: null,
      opaqueLeaf: leaf,
    };
  }

  const scheme = schemeMatch[1].toLowerCase();
  const rest = schemeMatch[2];

  // 1. Backend shaped AHP chat URI:
  //    - ahp-chat://default/<base64url(owner_session_uri)>
  //    - ahp-chat://<chatId>/<base64url(owner_session_uri)>
  //    - ahp-chat://subagent/<base64url(owner_session_uri)>/<id>
  if (scheme === 'ahp-chat' && rest.startsWith('//')) {
    const afterSlashes = rest.slice(2).split('?')[0];
    const parts = afterSlashes.split('/').filter(p => p.length > 0);
    const authority = safeDecodeUriComponent(parts[0] || '');
    const b64Seg = parts[1] || '';
    const decodedOwner = b64Seg ? tryDecodeBase64UrlUri(b64Seg) : null;
    let sessionId: string | null = null;
    if (decodedOwner && depth < 3) {
      const inner = parseAgentUriInternal(decodedOwner, depth + 1);
      sessionId = inner?.sessionId ?? inner?.opaqueLeaf ?? null;
    }

    const authLower = authority.toLowerCase();
    if (authLower === 'default') {
      return {
        raw: trimmed,
        normalizedKey,
        scheme,
        sessionId,
        decodedOwnerSessionUri: decodedOwner,
        chatKind: 'default',
        chatId: null,
        subagentId: null,
        opaqueLeaf: null,
      };
    }
    if (authLower === 'subagent') {
      const subId = parts.slice(2).map(safeDecodeUriComponent).join('/').trim() || null;
      return {
        raw: trimmed,
        normalizedKey,
        scheme,
        sessionId,
        decodedOwnerSessionUri: decodedOwner,
        chatKind: 'subagent',
        chatId: null,
        subagentId: subId,
        opaqueLeaf: null,
      };
    }
    return {
      raw: trimmed,
      normalizedKey,
      scheme,
      sessionId,
      decodedOwnerSessionUri: decodedOwner,
      chatKind: 'named',
      chatId: authority || null,
      subagentId: null,
      opaqueLeaf: null,
    };
  }

  const leaf = extractPathLeafToken(rest);

  // 2. Frontend UI URI with #fragment discriminator:
  //    - agent-host-copilotcli:/<sessionUuid>#<chatId>
  //    - agent-host-copilotcli:/<sessionUuid>#subagent/<id>
  if (fragment) {
    if (/^subagent\//i.test(fragment)) {
      const subId = safeDecodeUriComponent(fragment.slice('subagent/'.length)).trim() || null;
      return {
        raw: trimmed,
        normalizedKey,
        scheme,
        sessionId: leaf,
        decodedOwnerSessionUri: null,
        chatKind: 'subagent',
        chatId: null,
        subagentId: subId,
        opaqueLeaf: null,
      };
    }
    if (fragment.toLowerCase() === 'default') {
      return {
        raw: trimmed,
        normalizedKey,
        scheme,
        sessionId: leaf,
        decodedOwnerSessionUri: null,
        chatKind: 'default',
        chatId: null,
        subagentId: null,
        opaqueLeaf: null,
      };
    }
    return {
      raw: trimmed,
      normalizedKey,
      scheme,
      sessionId: leaf,
      decodedOwnerSessionUri: null,
      chatKind: 'named',
      chatId: safeDecodeUriComponent(fragment).trim() || null,
      subagentId: null,
      opaqueLeaf: null,
    };
  }

  // 3. Opaque backend chat URI (`ahp-chat:/<chatUuid>`) vs session/default URI
  //    (`ahp-session:/<uuid>`, `copilotcli:/<uuid>`, `agent-host-copilotcli:/<uuid>`).
  return {
    raw: trimmed,
    normalizedKey,
    scheme,
    sessionId: scheme === 'ahp-chat' ? null : leaf,
    decodedOwnerSessionUri: null,
    chatKind: 'opaque',
    chatId: null,
    subagentId: null,
    opaqueLeaf: leaf,
  };
}

export function parseAgentUri(raw: string | null | undefined): ParsedAgentUri | null {
  if (typeof raw !== 'string') {
    return null;
  }
  return parseAgentUriInternal(raw, 0);
}

/**
 * Extracts the lowercased session identifier from either a frontend UI URI
 * (`agent-host-copilotcli:/<uuid>[#...]`), a backend session URI
 * (`ahp-session:/<uuid>`, `copilotcli:/<uuid>`), or a shaped backend chat URI
 * (`ahp-chat://<kind>/<base64url(owner_session_uri)>[/...]`).
 */
export function extractSessionUriLeaf(raw: string | null | undefined): string | null {
  const parsed = parseAgentUri(raw);
  return parsed?.sessionId ?? null;
}

/**
 * Extracts a concise human-readable/matchable leaf token from a chat or session URI,
 * properly handling `#fragment` UI URIs and shaped `ahp-chat://.../<base64url>` URIs.
 */
export function extractChatUriLeaf(raw: string | null | undefined): string | null {
  const parsed = parseAgentUri(raw);
  if (!parsed) {
    return null;
  }
  if (parsed.chatKind === 'subagent') {
    return (parsed.subagentId || parsed.sessionId)?.toLowerCase() ?? null;
  }
  if (parsed.chatKind === 'named') {
    return (parsed.chatId || parsed.sessionId)?.toLowerCase() ?? null;
  }
  if (parsed.chatKind === 'default') {
    return parsed.sessionId;
  }
  return parsed.opaqueLeaf;
}

/**
 * Returns true when two session URIs refer to the same logical VS Code session
 * across frontend (`agent-host-copilotcli:/<uuid>`) and backend (`ahp-session:/<uuid>`,
 * `copilotcli:/<uuid>`) schemes.
 */
export function doSessionUrisMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const ka = normalizeChatUriKey(a);
  const kb = normalizeChatUriKey(b);
  if (!ka || !kb) {
    return false;
  }
  if (ka === kb) {
    return true;
  }
  const sa = extractSessionUriLeaf(a);
  const sb = extractSessionUriLeaf(b);
  return Boolean(sa && sb && sa === sb);
}

export function lookupActiveChatForSession(
  activeChatBySession: ReadonlyMap<string, string>,
  sessionUri: string | null | undefined,
): string | null {
  if (!sessionUri || activeChatBySession.size === 0) {
    return null;
  }
  const exact = activeChatBySession.get(normalizeChatUriKey(sessionUri));
  if (exact) {
    return exact;
  }
  const targetSessionId = extractSessionUriLeaf(sessionUri);
  if (!targetSessionId) {
    return null;
  }
  for (const [key, val] of activeChatBySession.entries()) {
    if (extractSessionUriLeaf(key) === targetSessionId) {
      return val;
    }
  }
  return null;
}

function getCatalogSessionId(chat: AgentChatRecord): string | null {
  return (
    extractSessionUriLeaf(chat.ownerSessionUri) ??
    extractSessionUriLeaf(chat.chatUri) ??
    (chat.originSessionUri ? extractSessionUriLeaf(chat.originSessionUri) : null)
  );
}

function sortSessionChatsDefaultFirst(chats: readonly AgentChatRecord[]): AgentChatRecord[] {
  return [...chats].sort((a, b) => {
    if (a.isDefault !== b.isDefault) {
      return a.isDefault ? -1 : 1;
    }
    if (a.chatOrder !== b.chatOrder) {
      return a.chatOrder - b.chatOrder;
    }
    return a.chatUri.localeCompare(b.chatUri);
  });
}

function pickDefaultChatFromPool(pool: readonly AgentChatRecord[]): AgentChatRecord | undefined {
  if (pool.length === 0) {
    return undefined;
  }
  const sorted = sortSessionChatsDefaultFirst(pool);
  return (
    sorted.find(c => c.isDefault) ??
    sorted.find(c => parseAgentUri(c.chatUri)?.chatKind === 'default') ??
    sorted[0]
  );
}

function filterChatsForSession(
  chats: readonly AgentChatRecord[],
  sessionUri: string | null | undefined,
  sessionId: string | null,
): AgentChatRecord[] {
  const sessionKey = normalizeChatUriKey(sessionUri);
  const exact: AgentChatRecord[] = [];
  const byId: AgentChatRecord[] = [];

  for (const c of chats) {
    const ownerKey = normalizeChatUriKey(c.ownerSessionUri);
    const originKey = c.originSessionUri ? normalizeChatUriKey(c.originSessionUri) : '';
    if (sessionKey && (ownerKey === sessionKey || originKey === sessionKey)) {
      exact.push(c);
      continue;
    }
    if (sessionId) {
      const cSessId = getCatalogSessionId(c);
      if (cSessId && cSessId === sessionId) {
        byId.push(c);
      }
    }
  }

  return sortSessionChatsDefaultFirst(exact.length > 0 ? exact : byId);
}

/**
 * Resolves a frontend UI or backend AHP `(sessionUri, chatUri)` reference to matching
 * catalog records, translating cleanly between `agent-host-copilotcli:/<uuid>[#<tab>]`
 * and `ahp-session:/<uuid>` / `ahp-chat://<kind>/<base64url>` without creating ghost entries.
 */
export function findMatchingCatalogChats(
  chats: readonly AgentChatRecord[],
  sessionUri: string | null | undefined,
  chatUri?: string | null,
  activeChatBySession?: ReadonlyMap<string, string>,
): AgentChatRecord[] {
  if (chats.length === 0) {
    return [];
  }

  const cleanSession = typeof sessionUri === 'string' ? sessionUri.trim() : '';
  const explicitChat = typeof chatUri === 'string' ? chatUri.trim() : '';
  const preferredChatUri =
    explicitChat ||
    (cleanSession && activeChatBySession
      ? lookupActiveChatForSession(activeChatBySession, cleanSession)
      : null) ||
    '';

  const targetSessionId = extractSessionUriLeaf(cleanSession);
  const sessionPool = cleanSession ? filterChatsForSession(chats, cleanSession, targetSessionId) : [];

  if (preferredChatUri) {
    const pChat = parseAgentUri(preferredChatUri);
    if (!pChat) {
      return [];
    }

    // 1. Exact canonical chatKey match
    const exact = chats.find(c => c.chatKey === pChat.normalizedKey);
    if (exact) {
      return [exact];
    }

    const effSessionId = pChat.sessionId ?? targetSessionId;
    const effPool =
      effSessionId && effSessionId !== targetSessionId
        ? filterChatsForSession(chats, pChat.decodedOwnerSessionUri ?? cleanSession, effSessionId)
        : sessionPool.length > 0
          ? sessionPool
          : effSessionId
            ? filterChatsForSession(chats, pChat.decodedOwnerSessionUri, effSessionId)
            : [];
    const searchPool = effSessionId ? effPool : chats;

    // 2. Subagent chat URI (`#subagent/<id>` <-> `ahp-chat://subagent/<b64>/<id>`)
    if (pChat.chatKind === 'subagent' && pChat.subagentId) {
      const exactSub = searchPool.filter(c => {
        const pc = parseAgentUri(c.chatUri);
        return pc?.chatKind === 'subagent' && pc.subagentId === pChat.subagentId;
      });
      if (exactSub.length > 0) {
        return exactSub;
      }
      const lowerSub = pChat.subagentId.toLowerCase();
      return searchPool.filter(c => {
        const pc = parseAgentUri(c.chatUri);
        return pc?.chatKind === 'subagent' && pc.subagentId?.toLowerCase() === lowerSub;
      });
    }

    // 3. Named non-default tab (`#<chatId>` <-> `ahp-chat://<chatId>/<b64>` or opaque leaf)
    if (pChat.chatKind === 'named' && pChat.chatId) {
      const exactNamed = searchPool.filter(c => {
        const pc = parseAgentUri(c.chatUri);
        return pc?.chatKind === 'named' && pc.chatId === pChat.chatId;
      });
      if (exactNamed.length > 0) {
        return exactNamed;
      }
      const lowerId = pChat.chatId.toLowerCase();
      const ciNamed = searchPool.filter(c => {
        const pc = parseAgentUri(c.chatUri);
        return (
          (pc?.chatKind === 'named' && pc.chatId?.toLowerCase() === lowerId) ||
          (pc?.chatKind === 'opaque' && pc.opaqueLeaf === lowerId) ||
          c.sdkSessionId?.toLowerCase() === lowerId
        );
      });
      return ciNamed;
    }

    // 4. Explicit default shaped URI (`ahp-chat://default/<b64>` or `#default`)
    if (pChat.chatKind === 'default') {
      const def = pickDefaultChatFromPool(effPool);
      return def ? [def] : [];
    }

    // 5. Opaque URI (`agent-host-copilotcli:/<uuid>`, `ahp-chat:/<uuid>`, etc.)
    if (pChat.opaqueLeaf) {
      // First check direct opaque chat URI or sdkSessionId match (within session pool when distinct, or global)
      const directPool = effPool.length > 0 ? effPool : chats;
      const directHits = directPool.filter(c => {
        const pc = parseAgentUri(c.chatUri);
        return (
          (pc?.chatKind === 'opaque' && pc.opaqueLeaf === pChat.opaqueLeaf) ||
          c.sdkSessionId?.toLowerCase() === pChat.opaqueLeaf
        );
      });
      if (directHits.length > 0) {
        return directHits;
      }

      // If opaque chat URI doesn't match directly in sessionPool (e.g. `session=sess-b, chat=chat-b2`
      // where chat-b2's leaf != sess-b), also check all chats by direct opaque leaf / sdkSessionId.
      if (effPool.length === 0 || (targetSessionId && pChat.opaqueLeaf !== targetSessionId)) {
        const globalDirect = chats.filter(c => {
          const pc = parseAgentUri(c.chatUri);
          return (
            (pc?.chatKind === 'opaque' && pc.opaqueLeaf === pChat.opaqueLeaf) ||
            c.sdkSessionId?.toLowerCase() === pChat.opaqueLeaf
          );
        });
        if (globalDirect.length > 0) {
          return globalDirect;
        }
      }

      // Frontend session/default URI (`agent-host-copilotcli:/<sessionUuid>`) resolves to the
      // session's default backend chat (`ahp-chat://default/<b64>` or default opaque chat).
      if (effPool.length > 0 && (!targetSessionId || pChat.opaqueLeaf === targetSessionId)) {
        const def = pickDefaultChatFromPool(effPool);
        return def ? [def] : [];
      }
    }

    return [];
  }

  // No explicit chatUri: resolve sessionUri to the session's default chat
  if (sessionPool.length > 0) {
    const def = pickDefaultChatFromPool(sessionPool);
    return def ? [def] : [];
  }

  if (cleanSession) {
    const sKey = normalizeChatUriKey(cleanSession);
    const direct = chats.find(c => c.chatKey === sKey);
    if (direct) {
      return [direct];
    }
    if (targetSessionId) {
      return chats.filter(c => {
        const pc = parseAgentUri(c.chatUri);
        return (
          (pc?.chatKind === 'opaque' && pc.opaqueLeaf === targetSessionId) ||
          c.sdkSessionId?.toLowerCase() === targetSessionId
        );
      });
    }
  }

  return [];
}

export function findMatchingCatalogChat(
  chats: readonly AgentChatRecord[],
  sessionUri: string | null | undefined,
  chatUri?: string | null,
  activeChatBySession?: ReadonlyMap<string, string>,
): AgentChatRecord | undefined {
  const matches = findMatchingCatalogChats(chats, sessionUri, chatUri, activeChatBySession);
  return matches.length > 0 ? matches[0] : undefined;
}

export function computeSqliteSignature(dbPath: string): string | null {
  try {
    const st = fs.statSync(dbPath);
    if (!st.isFile()) {
      return null;
    }
    const sidecar = (suffix: string): string => {
      try {
        const sst = fs.statSync(`${dbPath}${suffix}`);
        return sst.isFile() ? `${sst.mtimeMs}:${sst.size}` : '0:0';
      } catch {
        return '0:0';
      }
    };
    return `${st.mtimeMs}:${st.size}:${sidecar('-wal')}:${sidecar('-journal')}`;
  } catch {
    return null;
  }
}

/**
 * Copies a live SQLite database and WAL to a private temp file so it can be
 * queried without taking any lock on the original. Plain file reads do not
 * touch SQLite's byte-range locks and therefore cannot block VS Code commits.
 */
export function snapshotSqliteDatabase(dbPath: string, attempts = 3): string {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const before = computeSqliteSignature(dbPath);
    if (!before) {
      throw Object.assign(new Error(`SQLite database not found: ${dbPath}`), { code: 'ENOENT' });
    }
    let journalSize = 0;
    try {
      journalSize = fs.statSync(`${dbPath}-journal`).size;
    } catch {
      // No rollback journal: no write in progress
    }
    if (journalSize > 0) {
      continue;
    }
    const main = fs.readFileSync(dbPath);
    let wal: Buffer | null = null;
    try {
      wal = fs.readFileSync(`${dbPath}-wal`);
    } catch {
      // No WAL sidecar present
    }
    if (computeSqliteSignature(dbPath) !== before) {
      continue;
    }
    const copy = path.join(
      os.tmpdir(),
      `agents-bridge-state-${process.pid}-${crypto.randomBytes(6).toString('hex')}.db`,
    );
    try {
      fs.writeFileSync(copy, main);
      if (wal && wal.length > 0) {
        fs.writeFileSync(`${copy}-wal`, wal);
      }
    } catch (err) {
      removeSqliteSnapshot(copy);
      throw err;
    }
    return copy;
  }
  throw Object.assign(new Error(`SQLite database is busy: ${dbPath}`), { code: 'SQLITE_BUSY' });
}

export function removeSqliteSnapshot(copy: string | null): void {
  if (!copy) {
    return;
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      fs.rmSync(`${copy}${suffix}`, { force: true });
    } catch {
      // Best effort cleanup of a private temp file
    }
  }
}

function parseJsonSafe<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function normalizeDirectoryUriOrPath(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      // Fall back to basic URI decoding for non-standard file URIs
      try {
        let p = decodeURIComponent(trimmed.replace(/^file:\/+/i, ''));
        if (/^[a-z]:/i.test(p)) {
          return p.replace(/\//g, '\\');
        }
        return `/${p}`;
      } catch {
        return null;
      }
    }
  }
  return trimmed;
}

function extractWorkingDirectories(raw: unknown): string[] {
  const list =
    typeof raw === 'string'
      ? parseJsonSafe<unknown[]>(raw)
      : Array.isArray(raw)
        ? raw
        : null;
  if (!Array.isArray(list)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    let dir: string | null = null;
    if (typeof item === 'string') {
      dir = normalizeDirectoryUriOrPath(item);
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      dir =
        normalizeDirectoryUriOrPath(rec.workingDirectory) ??
        normalizeDirectoryUriOrPath(rec.path) ??
        normalizeDirectoryUriOrPath(rec.fsPath) ??
        normalizeDirectoryUriOrPath(rec.uri) ??
        normalizeDirectoryUriOrPath(rec.root);
    }
    if (dir) {
      const key = dir.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(dir);
      }
    }
  }
  return out;
}

/**
 * Reads the Agents Window workspace `state.vscdb` through a private snapshot.
 * The live database and its SQLite sidecars are never opened or modified.
 */
export function readAgentsWorkspaceState(
  stateDbPath: string | null | undefined,
  options?: { sqliteModule?: NodeSqliteModuleLike | null },
): AgentsWorkspaceStateSnapshot {
  const empty = (
    status: AgentsWorkspaceStateSnapshot['status'],
    error?: string,
    signature: string | null = null,
  ): AgentsWorkspaceStateSnapshot => ({
    status,
    ...(error ? { error } : {}),
    signature,
    recencyHistory: [],
    gridState: null,
    activeChatBySession: new Map(),
  });

  if (!stateDbPath || !stateDbPath.trim()) {
    return empty('missing', 'Workspace storage path is unavailable.');
  }
  const sig = computeSqliteSignature(stateDbPath);
  if (!sig) {
    return empty('missing', `Agents workspace state database not found: ${stateDbPath}`);
  }
  const sqlite = options?.sqliteModule !== undefined ? options.sqliteModule : getBuiltinNodeSqlite();
  if (!sqlite?.DatabaseSync) {
    return empty('sqlite_unavailable', 'Built-in node:sqlite DatabaseSync is unavailable in this host.', sig);
  }

  let db: SqliteDatabaseLike | null = null;
  let snapshot: string | null = null;
  try {
    snapshot = snapshotSqliteDatabase(stateDbPath);
    // The copy may need to replay its copied WAL; only the private snapshot is writable.
    db = new sqlite.DatabaseSync(snapshot);
    const rows = db
      .prepare(
        `SELECT key, value FROM ItemTable WHERE key IN ('agentSessions.recencyHistory', 'agentSessions.gridState', 'agentSessions.activeSessionStates')`,
      )
      .all();

    const byKey = new Map<string, string>();
    for (const row of rows) {
      if (typeof row.key === 'string' && typeof row.value === 'string') {
        byKey.set(row.key, row.value);
      } else if (typeof row.key === 'string' && row.value instanceof Uint8Array) {
        byKey.set(row.key, Buffer.from(row.value).toString('utf8'));
      }
    }

    const recencyHistory: AgentsRecencyEntry[] = [];
    const parsedRecency = parseJsonSafe<unknown[]>(byKey.get('agentSessions.recencyHistory'));
    if (Array.isArray(parsedRecency)) {
      for (const item of parsedRecency) {
        if (!item || typeof item !== 'object') {
          continue;
        }
        const rec = item as Record<string, unknown>;
        const sessionUri = typeof rec.session === 'string' ? rec.session.trim() : '';
        if (!sessionUri) {
          continue;
        }
        const chatUri = typeof rec.chat === 'string' && rec.chat.trim() ? rec.chat.trim() : null;
        recencyHistory.push({ sessionUri, chatUri });
      }
    }

    const activeChatBySession = new Map<string, string>();
    const parsedActiveStates = parseJsonSafe<unknown[]>(byKey.get('agentSessions.activeSessionStates'));
    if (Array.isArray(parsedActiveStates)) {
      for (const item of parsedActiveStates) {
        if (!item || typeof item !== 'object') {
          continue;
        }
        const rec = item as Record<string, unknown>;
        const sessionRes = typeof rec.sessionResource === 'string' ? rec.sessionResource.trim() : '';
        const activeChat = typeof rec.activeChatResource === 'string' ? rec.activeChatResource.trim() : '';
        if (sessionRes && activeChat) {
          activeChatBySession.set(normalizeChatUriKey(sessionRes), activeChat);
        }
      }
    }

    let gridState: AgentsGridState | null = null;
    const parsedGrid = parseJsonSafe<Record<string, unknown>>(byKey.get('agentSessions.gridState'));
    if (parsedGrid && typeof parsedGrid === 'object' && Array.isArray(parsedGrid.sessions)) {
      const slots: AgentsGridSlot[] = [];
      for (const rawSlot of parsedGrid.sessions) {
        if (!rawSlot || typeof rawSlot !== 'object') {
          continue;
        }
        const slot = rawSlot as Record<string, unknown>;
        const id = typeof slot.id === 'string' ? slot.id : '';
        if (!id) {
          continue;
        }
        const sessionUri = typeof slot.resource === 'string' && slot.resource.trim() ? slot.resource.trim() : null;
        const chatUri =
          typeof slot.chatResource === 'string' && slot.chatResource.trim() ? slot.chatResource.trim() : null;
        slots.push({ id, sessionUri, chatUri });
      }
      const activeSlotId = typeof parsedGrid.active === 'string' ? parsedGrid.active : null;
      const activeSlot =
        (activeSlotId ? slots.find(s => s.id === activeSlotId) : undefined) ?? slots[0] ?? null;
      gridState = {
        activeSlotId,
        activeSessionUri: activeSlot?.sessionUri ?? null,
        activeChatUri: activeSlot?.chatUri ?? null,
        activeIsNewChat: Boolean(activeSlot && !activeSlot.sessionUri),
        openPaneCount: slots.length,
        slots,
      };
    }

    return {
      status: 'ok',
      signature: sig,
      recencyHistory,
      gridState,
      activeChatBySession,
    };
  } catch (err) {
    const errorCode =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
    return {
      ...empty('error', err instanceof Error ? err.message : String(err), sig),
      ...(errorCode ? { errorCode } : {}),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure
    }
    removeSqliteSnapshot(snapshot);
  }
}

function getSqliteTableColumns(db: SqliteDatabaseLike, tableName: string): Set<string> {
  const cols = new Set<string>();
  try {
    const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all();
    for (const row of rows) {
      if (typeof row.name === 'string' && row.name.trim()) {
        cols.add(row.name.trim().toLowerCase());
      }
    }
  } catch {
    // Ignore introspection errors; caller checks required columns
  }
  return cols;
}

function isInternalToolOrSubagentOrigin(rawOrigin: unknown): boolean {
  const parsed =
    typeof rawOrigin === 'string'
      ? parseJsonSafe<Record<string, unknown>>(rawOrigin)
      : rawOrigin && typeof rawOrigin === 'object'
        ? (rawOrigin as Record<string, unknown>)
        : null;
  if (!parsed || typeof parsed !== 'object') {
    return false;
  }
  const kind = typeof parsed.kind === 'string' ? parsed.kind.trim().toLowerCase() : '';
  return kind === 'tool' || kind === 'subagent';
}

function hasFiniteChatOrder(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === '') {
    return false;
  }
  return Number.isFinite(Number(raw));
}

/**
 * Strictly read-only reader for VS Code's `agent-host.db` chat catalog.
 * Guards optional schema columns via `PRAGMA table_info`, honors
 * `session_chat_catalogs.default_chat_uri`, and excludes tombstoned, archived,
 * and internal subagent/tool (`chat_order IS NULL`) chats so they never hijack
 * default chat resolution or inflate `ownerSessionChatCount`.
 */
export function readAgentHostCatalog(
  agentHostDbPath: string | null | undefined,
  options?: { sqliteModule?: NodeSqliteModuleLike | null },
): AgentHostCatalogSnapshot {
  const empty = (
    status: AgentHostCatalogSnapshot['status'],
    error?: string,
    signature: string | null = null,
  ): AgentHostCatalogSnapshot => ({
    status,
    ...(error ? { error } : {}),
    signature,
    chats: [],
  });

  if (!agentHostDbPath || !agentHostDbPath.trim()) {
    return empty('missing', 'Agent host database path is unavailable.');
  }
  const sig = computeSqliteSignature(agentHostDbPath);
  if (!sig) {
    return empty('missing', `Agent host database not found: ${agentHostDbPath}`);
  }
  const sqlite = options?.sqliteModule !== undefined ? options.sqliteModule : getBuiltinNodeSqlite();
  if (!sqlite?.DatabaseSync) {
    return empty('sqlite_unavailable', 'Built-in node:sqlite DatabaseSync is unavailable in this host.', sig);
  }

  let db: SqliteDatabaseLike | null = null;
  try {
    db = new sqlite.DatabaseSync(agentHostDbPath, { readOnly: true });
    const tables = new Set(
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all()
        .map(r => (typeof r.name === 'string' ? r.name : ''))
        .filter(Boolean),
    );

    // 1. Read authoritative session default chat URIs when `session_chat_catalogs` exists
    const defaultChatBySessionKey = new Map<string, string>();
    const defaultChatBySessionId = new Map<string, string>();
    if (tables.has('session_chat_catalogs')) {
      const catCols = getSqliteTableColumns(db, 'session_chat_catalogs');
      if (catCols.has('session_uri') && catCols.has('default_chat_uri')) {
        const catRows = db
          .prepare(`SELECT session_uri, default_chat_uri FROM session_chat_catalogs`)
          .all();
        for (const row of catRows) {
          const sessUri = typeof row.session_uri === 'string' ? row.session_uri.trim() : '';
          const defUri = typeof row.default_chat_uri === 'string' ? row.default_chat_uri.trim() : '';
          if (!sessUri || !defUri) {
            continue;
          }
          const defKey = normalizeChatUriKey(defUri);
          const sessKey = normalizeChatUriKey(sessUri);
          if (sessKey) {
            defaultChatBySessionKey.set(sessKey, defKey);
          }
          const sessId = extractSessionUriLeaf(sessUri);
          if (sessId) {
            defaultChatBySessionId.set(sessId, defKey);
          }
        }
      }
    }

    const lookupCatalogDefaultChatKey = (ownerSessionUri: string): string | null => {
      const byKey = defaultChatBySessionKey.get(normalizeChatUriKey(ownerSessionUri));
      if (byKey) {
        return byKey;
      }
      const sessId = extractSessionUriLeaf(ownerSessionUri);
      return sessId ? defaultChatBySessionId.get(sessId) ?? null : null;
    };

    // 2. Read `session_chat_state` (column-guarded)
    const stateByChatKey = new Map<
      string,
      { sessionUri: string; chatUri: string; title: string | null; isDefault: boolean; workingDirectories: string[] }
    >();
    if (tables.has('session_chat_state')) {
      const stateCols = getSqliteTableColumns(db, 'session_chat_state');
      if (stateCols.has('chat_uri')) {
        const selectParts = [
          stateCols.has('session_uri') ? 'session_uri' : 'NULL AS session_uri',
          'chat_uri',
          stateCols.has('is_default') ? 'is_default' : '0 AS is_default',
          stateCols.has('title') ? 'title' : 'NULL AS title',
          stateCols.has('working_directories') ? 'working_directories' : 'NULL AS working_directories',
          stateCols.has('launch_working_directories')
            ? 'launch_working_directories'
            : 'NULL AS launch_working_directories',
        ];
        const stateRows = db.prepare(`SELECT ${selectParts.join(', ')} FROM session_chat_state`).all();
        for (const row of stateRows) {
          const chatUri = typeof row.chat_uri === 'string' ? row.chat_uri.trim() : '';
          if (!chatUri) {
            continue;
          }
          const sessionUri =
            typeof row.session_uri === 'string' && row.session_uri.trim()
              ? row.session_uri.trim()
              : chatUri;
          const key = normalizeChatUriKey(chatUri);
          const dirs = [
            ...extractWorkingDirectories(row.working_directories),
            ...extractWorkingDirectories(row.launch_working_directories),
          ];
          const uniqueDirs = Array.from(new Map(dirs.map(d => [d.toLowerCase(), d])).values());
          stateByChatKey.set(key, {
            sessionUri,
            chatUri,
            title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : null,
            isDefault: Number(row.is_default) === 1,
            workingDirectories: uniqueDirs,
          });
        }
      }
    }

    // 3. Read `scratch_folders` (column-guarded)
    const scratchByChatKey = new Map<string, string[]>();
    if (tables.has('scratch_folders')) {
      const scratchCols = getSqliteTableColumns(db, 'scratch_folders');
      if (scratchCols.has('folder') && scratchCols.has('chat_uri')) {
        const whereClause = scratchCols.has('state') ? `WHERE state != 'removing'` : '';
        const scratchRows = db
          .prepare(`SELECT folder, chat_uri FROM scratch_folders ${whereClause}`)
          .all();
        for (const row of scratchRows) {
          const folder = normalizeDirectoryUriOrPath(row.folder);
          const chatUri = typeof row.chat_uri === 'string' ? row.chat_uri.trim() : '';
          if (!folder || !chatUri) {
            continue;
          }
          const key = normalizeChatUriKey(chatUri);
          const list = scratchByChatKey.get(key) ?? [];
          if (!list.some(existing => existing.toLowerCase() === folder.toLowerCase())) {
            list.push(folder);
          }
          scratchByChatKey.set(key, list);
        }
      }
    }

    const rawChats: Array<Omit<AgentChatRecord, 'ownerSessionChatCount'>> = [];
    const seenChatKeys = new Set<string>();
    const excludedChatKeys = new Set<string>();

    // 4. Read `chats_v2` (column-guarded, NULL chat_order sorted LAST, excluding tombstoned/archived/subagents)
    if (tables.has('chats_v2')) {
      const cols = getSqliteTableColumns(db, 'chats_v2');
      if (cols.has('chat_uri')) {
        const selectParts = [
          'chat_uri',
          cols.has('owner_session_uri') ? 'owner_session_uri' : 'NULL AS owner_session_uri',
          cols.has('origin_session_uri') ? 'origin_session_uri' : 'NULL AS origin_session_uri',
          cols.has('chat_order') ? 'chat_order' : 'NULL AS chat_order',
          cols.has('provider_data') ? 'provider_data' : 'NULL AS provider_data',
          cols.has('working_directories') ? 'working_directories' : 'NULL AS working_directories',
          cols.has('metadata') ? 'metadata' : 'NULL AS metadata',
          cols.has('tombstoned') ? 'tombstoned' : '0 AS tombstoned',
          cols.has('archived') ? 'archived' : '0 AS archived',
          cols.has('parent_chat') ? 'parent_chat' : 'NULL AS parent_chat',
          cols.has('origin') ? 'origin' : 'NULL AS origin',
          cols.has('is_default') ? 'is_default' : 'NULL AS is_default',
        ];
        const orderClause = cols.has('chat_order')
          ? `ORDER BY CASE WHEN chat_order IS NULL THEN 1 ELSE 0 END ASC, chat_order ASC`
          : '';
        const chatRows = db
          .prepare(`SELECT ${selectParts.join(', ')} FROM chats_v2 ${orderClause}`)
          .all();

        for (const row of chatRows) {
          const chatUri = typeof row.chat_uri === 'string' ? row.chat_uri.trim() : '';
          if (!chatUri) {
            continue;
          }
          const chatKey = normalizeChatUriKey(chatUri);
          const ownerSessionUri =
            typeof row.owner_session_uri === 'string' && row.owner_session_uri.trim()
              ? row.owner_session_uri.trim()
              : chatUri;

          // Exclude tombstoned or archived rows (and keep session_chat_state from resurrecting them)
          if (Number(row.tombstoned) === 1 || Number(row.archived) === 1) {
            excludedChatKeys.add(chatKey);
            continue;
          }

          const parsedUri = parseAgentUri(chatUri);
          const parentChat = typeof row.parent_chat === 'string' ? row.parent_chat.trim() : '';
          const stateInfo = stateByChatKey.get(chatKey);
          const catalogDefaultKey = lookupCatalogDefaultChatKey(ownerSessionUri);
          const isExplicitCatalogDefault = catalogDefaultKey !== null && catalogDefaultKey === chatKey;
          const finiteOrder = hasFiniteChatOrder(row.chat_order);

          // Exclude internal subagent/tool chats (`origin: {"kind":"tool"}`, `ahp-chat://subagent/...`,
          // or `chat_order IS NULL` privateDescendants/detached rows unless explicitly the session's default chat).
          const isToolSubagent =
            isInternalToolOrSubagentOrigin(row.origin) || parsedUri?.chatKind === 'subagent';
          const isUnorderedNonDefault =
            cols.has('chat_order') &&
            !finiteOrder &&
            !isExplicitCatalogDefault &&
            !(stateInfo?.isDefault && !parentChat);

          if (isToolSubagent || isUnorderedNonDefault) {
            excludedChatKeys.add(chatKey);
            continue;
          }

          seenChatKeys.add(chatKey);

          const providerData = parseJsonSafe<Record<string, unknown>>(row.provider_data);
          const metadata = parseJsonSafe<Record<string, unknown>>(row.metadata);
          const sdkSessionIdRaw =
            (typeof providerData?.sdkSessionId === 'string' && providerData.sdkSessionId.trim()) ||
            (typeof providerData?.sessionId === 'string' && providerData.sessionId.trim()) ||
            null;
          const metaTitle =
            typeof metadata?.title === 'string' && metadata.title.trim() ? metadata.title.trim() : null;
          const dirs = [
            ...extractWorkingDirectories(row.working_directories),
            ...(stateInfo?.workingDirectories ?? []),
          ];
          const uniqueDirs = Array.from(new Map(dirs.map(d => [d.toLowerCase(), d])).values());

          const chatOrder = finiteOrder ? Number(row.chat_order) : Number.MAX_SAFE_INTEGER;
          let isDefault: boolean;
          if (catalogDefaultKey !== null) {
            isDefault = isExplicitCatalogDefault;
          } else if (stateInfo) {
            isDefault = stateInfo.isDefault;
          } else if (row.is_default !== null && row.is_default !== undefined) {
            isDefault = Number(row.is_default) === 1;
          } else {
            isDefault = parsedUri?.chatKind === 'default' || (finiteOrder && chatOrder === 0);
          }

          rawChats.push({
            chatKey,
            chatUri,
            ownerSessionUri,
            originSessionUri:
              typeof row.origin_session_uri === 'string' && row.origin_session_uri.trim()
                ? row.origin_session_uri.trim()
                : null,
            sdkSessionId: sdkSessionIdRaw,
            title: stateInfo?.title ?? metaTitle,
            isDefault,
            chatOrder,
            workingDirectories: uniqueDirs,
            scratchFolders: scratchByChatKey.get(chatKey) ?? [],
          });
        }
      }
    }

    // 5. Fallback: include user-facing chats present only in `session_chat_state`
    for (const [chatKey, stateInfo] of stateByChatKey.entries()) {
      if (seenChatKeys.has(chatKey) || excludedChatKeys.has(chatKey)) {
        continue;
      }
      if (parseAgentUri(stateInfo.chatUri)?.chatKind === 'subagent') {
        continue;
      }
      seenChatKeys.add(chatKey);
      const catalogDefaultKey = lookupCatalogDefaultChatKey(stateInfo.sessionUri);
      const isDefault =
        catalogDefaultKey !== null ? catalogDefaultKey === chatKey : stateInfo.isDefault;
      rawChats.push({
        chatKey,
        chatUri: stateInfo.chatUri,
        ownerSessionUri: stateInfo.sessionUri,
        originSessionUri: null,
        sdkSessionId: null,
        title: stateInfo.title,
        isDefault,
        chatOrder: isDefault ? 0 : 1,
        workingDirectories: stateInfo.workingDirectories,
        scratchFolders: scratchByChatKey.get(chatKey) ?? [],
      });
    }

    rawChats.sort((a, b) => {
      if (a.isDefault !== b.isDefault) {
        return a.isDefault ? -1 : 1;
      }
      if (a.chatOrder !== b.chatOrder) {
        return a.chatOrder - b.chatOrder;
      }
      return a.chatUri.localeCompare(b.chatUri);
    });

    const sessionGroupKey = (ownerSessionUri: string): string =>
      extractSessionUriLeaf(ownerSessionUri) ?? normalizeChatUriKey(ownerSessionUri);

    const sessionCounts = new Map<string, number>();
    for (const chat of rawChats) {
      const sKey = sessionGroupKey(chat.ownerSessionUri);
      sessionCounts.set(sKey, (sessionCounts.get(sKey) ?? 0) + 1);
    }

    const chats: AgentChatRecord[] = rawChats.map(chat => ({
      ...chat,
      ownerSessionChatCount: sessionCounts.get(sessionGroupKey(chat.ownerSessionUri)) ?? 1,
    }));

    return {
      status: 'ok',
      signature: sig,
      chats,
    };
  } catch (err) {
    return empty('error', err instanceof Error ? err.message : String(err), sig);
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure
    }
  }
}

export function stripPowerShellHereStrings(text: string): string {
  if (typeof text !== 'string' || !text) {
    return '';
  }
  if (!text.includes("@'") && !text.includes('@"')) {
    return text;
  }
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let activeQuote: string | null = null;
  for (const line of lines) {
    if (activeQuote === null) {
      let end = line.length;
      while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) {
        end -= 1;
      }
      if (
        end >= 2 &&
        line[end - 2] === '@' &&
        (line[end - 1] === "'" || line[end - 1] === '"') &&
        (end === 2 || line[end - 3] !== '`')
      ) {
        out.push(line.slice(0, end - 2));
        activeQuote = line[end - 1];
      } else {
        out.push(line);
      }
    } else {
      const closeToken = activeQuote + '@';
      if (line.startsWith(closeToken)) {
        out.push(line.slice(closeToken.length));
        activeQuote = null;
      }
    }
  }
  return out.join('\n');
}

function isPlausibleAgyRunId(raw: string): boolean {
  if (typeof raw !== 'string') {
    return false;
  }
  if (!AGY_RUN_ID_VALID_RE.test(raw)) {
    return false;
  }
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0') || raw.includes(':')) {
    return false;
  }
  if (/[-._]$/.test(raw)) {
    return false;
  }
  if (AGY_TRUNCATED_TIMESTAMP_ID_RE.test(raw)) {
    return false;
  }
  if (AGY_FILENAME_EXT_RE.test(raw)) {
    return false;
  }
  if (AGY_RESERVED_NON_RUN_IDS.has(raw.toLowerCase())) {
    return false;
  }
  return true;
}

function stripShellIdFields(text: string): string {
  return text
    .replace(/(["'`]?\bshell_?id["'`]?\s*[:=]\s*["'`]?)([A-Za-z0-9._-]+)(["'`]?)/gi, '$1 $3')
    .replace(/(\bshell_?id\s+["'`])([A-Za-z0-9._-]+)(["'`])/gi, '$1 $3')
    .replace(/\bshell:([A-Za-z0-9._-]+)/gi, 'shell: ');
}

function isAgyCapableToolName(name: unknown): boolean {
  if (typeof name !== 'string' || !name.trim()) {
    return false;
  }
  return /powershell|shell|terminal|command|bash|exec|agy|antigravity/i.test(name);
}

function isDedicatedAgyLaunchToolName(name: unknown): boolean {
  if (typeof name !== 'string' || !name.trim()) {
    return false;
  }
  const trimmed = name.trim();
  if (!/(?:\bagy\b|antigravity|^agy[_-])/i.test(trimmed)) {
    return false;
  }
  if (/(?:progress|status|changes|open[-_]?diffs?|revert|cancel|last|doctor|list|ls|read|view|get)/i.test(trimmed)) {
    return false;
  }
  return true;
}

function extractCommandTextFromValue(raw: unknown): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return '';
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      const parsed = parseJsonSafe<Record<string, unknown>>(trimmed);
      if (parsed && !Array.isArray(parsed)) {
        return extractCommandTextFromValue(parsed);
      }
    }
    return trimmed;
  }
  if (Array.isArray(raw)) {
    return raw.map(item => extractCommandTextFromValue(item)).filter(Boolean).join('\n');
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const commandKeys = ['command', 'cmd', 'commandLine', 'script', 'code'];
    const parts: string[] = [];
    for (const k of commandKeys) {
      if (typeof rec[k] === 'string' && rec[k].trim()) {
        parts.push((rec[k] as string).trim());
      }
    }
    if (parts.length > 0) {
      return parts.join('\n');
    }
    for (const [k, v] of Object.entries(rec)) {
      if (/^shell_?id$/i.test(k)) {
        continue;
      }
      if (typeof v === 'string' && v.trim()) {
        parts.push(v.trim());
      }
    }
    return parts.join('\n');
  }
  return '';
}

/**
 * Returns true ONLY when a shell command genuinely launches an Antigravity run
 * (`agy-bridge-runner.mjs run ...`, `agy_run.py run ...`, or direct `agy run`/`agy -p`).
 */
export function isAntigravityLaunchCommand(raw: unknown): boolean {
  const text = extractCommandTextFromValue(raw);
  if (!text) {
    return false;
  }
  const stripped = stripPowerShellHereStrings(text).trim();
  if (!stripped) {
    return false;
  }
  if (/\b(?:agy-bridge-runner\.mjs|agy_run\.py)["'`]?(?:\s*,\s*|\s+)["'`]?run\b/i.test(stripped)) {
    return true;
  }
  if (/\b(?:agy-bridge-runner\.mjs|agy_run\.py)\b/i.test(stripped)) {
    if (/(?:^|[\s,(&|;"'`])run(?:\s+|["'`]\s*,\s*)(?:--?[a-z]|["'`])/i.test(stripped)) {
      return true;
    }
    if (
      !AGY_READONLY_SUBCMD_RE.test(stripped) &&
      /(?:--run-id|--brief-file|--brief|--scratch|--swarm|--resume|--continue-last)\b/i.test(stripped)
    ) {
      return true;
    }
    return false;
  }
  if (/(?:^|[\s;&|"'`])agy(?:\.exe)?\s+(?:run|-p|--prompt|--output-format)\b/i.test(stripped)) {
    return true;
  }
  return false;
}

function collectPatternMatches(cleaned: string, patterns: readonly RegExp[]): Array<{ index: number; id: string }> {
  const matches: Array<{ index: number; id: string }> = [];
  for (const re of patterns) {
    for (const m of cleaned.matchAll(re)) {
      const matchIdx = typeof m.index === 'number' ? m.index : 0;
      const tail = cleaned.slice(matchIdx + m[0].length);
      if (tail.startsWith('*') || tail.startsWith('?') || tail.startsWith('…') || tail.startsWith('...')) {
        continue;
      }
      if ((m[0].endsWith('"') || m[0].endsWith("'")) && /^\s*\+/.test(tail)) {
        continue;
      }
      const id = (m[1] || '').replace(/[.,;:!?)'"`]+$/, '');
      if (isPlausibleAgyRunId(id)) {
        matches.push({ index: matchIdx, id });
      }
    }
  }
  return matches;
}

export function extractExplicitLaunchRunIds(raw: unknown): string[] {
  const cmdText = extractCommandTextFromValue(raw);
  if (!cmdText) {
    return [];
  }
  const cleaned = stripShellIdFields(stripPowerShellHereStrings(cmdText));
  const matches = collectPatternMatches(cleaned, EXPLICIT_LAUNCH_RUN_ID_PATTERNS);
  matches.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      out.push(m.id);
    }
  }
  return out;
}

export function extractRunIdsFromLaunchOutput(
  raw: unknown,
  knownRunIds?: ReadonlySet<string>,
): string[] {
  const text = extractCommandTextFromValue(raw);
  if (!text) {
    return [];
  }
  const cleaned = stripShellIdFields(stripPowerShellHereStrings(text));
  const patterns: RegExp[] = [
    ...EXPLICIT_LAUNCH_RUN_ID_PATTERNS,
    /agy-run[\\/]+runs[\\/]+([A-Za-z0-9][A-Za-z0-9._-]{0,80})(?:[\\/]|["'\s`]|$)/gi,
    /(?:SUMMARY_FILE|RUN_DIR|PROGRESS_FILE|RESPONSE_FILE)\s*=\s*["']?[^\r\n"']*[\\/]runs[\\/]([A-Za-z0-9][A-Za-z0-9._-]{0,80})(?:[\\/]|["'\s`]|$)/gi,
    /(?:["']?run[_ ]id["']?)\s*(?:[:=])\s*[`"']?([A-Za-z0-9][A-Za-z0-9._-]{2,80})[`"']?/gi,
    /(?<![A-Za-z0-9._-])(20\d{6}-\d{6}-[a-f0-9]{6})(?![A-Za-z0-9._-])/g,
  ];
  const matches = collectPatternMatches(cleaned, patterns);

  if (knownRunIds && knownRunIds.size > 0) {
    const bareRe = /\b([A-Za-z0-9][A-Za-z0-9._-]{3,80})\b/g;
    for (const m of cleaned.matchAll(bareRe)) {
      const tok = m[1];
      if (knownRunIds.has(tok) && isPlausibleAgyRunId(tok)) {
        matches.push({ index: typeof m.index === 'number' ? m.index : 0, id: tok });
      }
    }
  }

  matches.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      out.push(m.id);
    }
  }
  return out;
}

function extractFlagValues(cmd: string, flagName: string): string[] {
  const stripped = stripPowerShellHereStrings(cmd);
  const escaped = flagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `${escaped}(?:=|\\s+)(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)'|([^\\s"'\\r\\n;]+))`,
    'gi',
  );
  const out: string[] = [];
  for (const m of stripped.matchAll(re)) {
    const val = (m[1] || m[2] || m[3] || '').trim();
    if (!val || val.startsWith('$') || val.startsWith('%')) {
      continue;
    }
    if (!out.includes(val)) {
      out.push(val);
    }
  }
  return out;
}

function sha256Trimmed(text: string): string {
  return crypto.createHash('sha256').update(text.trim(), 'utf8').digest('hex');
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

interface TrackedToolCall {
  toolCallId: string;
  toolName: string;
  isDedicated: boolean;
  isLaunch: boolean;
  startedAtMs: number | null;
  completed: boolean;
  hasExplicitResolution: boolean;
  cwdArgs: string[];
  originWorkspaceArgs: string[];
}

/**
 * Parses a Copilot SDK `events.jsonl` transcript (strictly read-only) into
 * causal Antigravity launch evidence belonging strictly to that `sdkSessionId`.
 */
export function parseCopilotTranscriptEvidenceText(
  sdkSessionId: string,
  transcriptPath: string,
  signature: string,
  rawText: string,
  knownRunIds?: ReadonlySet<string>,
): ChatTranscriptEvidence {
  const runEvidences: TranscriptRunEvidence[] = [];
  const briefFileEvidences: TranscriptBriefFileEvidence[] = [];
  const inlineBriefEvidences: TranscriptInlineBriefEvidence[] = [];
  const toolCalls = new Map<string, TrackedToolCall>();

  const seenRunKeys = new Set<string>();
  const addRunEvidence = (ev: TranscriptRunEvidence): void => {
    const key = `${ev.runId}|${ev.toolCallId}|${ev.source}`;
    if (seenRunKeys.has(key)) {
      return;
    }
    seenRunKeys.add(key);
    runEvidences.push(ev);
  };

  const inspectLaunchArgs = (tc: TrackedToolCall, rawArgs: unknown): void => {
    const cmdText = extractCommandTextFromValue(rawArgs);
    if (tc.isDedicated) {
      const ids = extractRunIdsFromLaunchOutput(rawArgs, knownRunIds);
      for (const id of ids) {
        tc.hasExplicitResolution = true;
        addRunEvidence({
          runId: id,
          source: 'dedicated_tool',
          toolCallId: tc.toolCallId,
          startedAtMs: tc.startedAtMs,
          completed: tc.completed,
        });
      }
      return;
    }

    const explicitIds = extractExplicitLaunchRunIds(rawArgs);
    for (const id of explicitIds) {
      tc.hasExplicitResolution = true;
      addRunEvidence({
        runId: id,
        source: 'explicit_launch',
        toolCallId: tc.toolCallId,
        startedAtMs: tc.startedAtMs,
        completed: tc.completed,
      });
    }

    if (cmdText) {
      for (const bf of extractFlagValues(cmdText, '--brief-file')) {
        tc.hasExplicitResolution = true;
        if (!briefFileEvidences.some(b => b.toolCallId === tc.toolCallId && b.briefFilePath === bf)) {
          briefFileEvidences.push({
            briefFilePath: bf,
            toolCallId: tc.toolCallId,
            startedAtMs: tc.startedAtMs,
            completed: tc.completed,
          });
        }
      }
      for (const inlineBrief of extractFlagValues(cmdText, '--brief')) {
        const hash = sha256Trimmed(inlineBrief);
        tc.hasExplicitResolution = true;
        if (!inlineBriefEvidences.some(b => b.toolCallId === tc.toolCallId && b.briefSha256 === hash)) {
          inlineBriefEvidences.push({
            briefSha256: hash,
            toolCallId: tc.toolCallId,
            startedAtMs: tc.startedAtMs,
            completed: tc.completed,
          });
        }
      }
      for (const c of extractFlagValues(cmdText, '--cwd')) {
        if (!tc.cwdArgs.includes(c)) {
          tc.cwdArgs.push(c);
        }
      }
      for (const o of extractFlagValues(cmdText, '--origin-workspace')) {
        if (!tc.originWorkspaceArgs.includes(o)) {
          tc.originWorkspaceArgs.push(o);
        }
      }
    }
  };

  let syntheticCounter = 0;
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = typeof ev.type === 'string' ? ev.type : '';
    const data = ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : {};
    const tsMs = parseTimestampMs(ev.timestamp);

    if (type === 'assistant.message' && Array.isArray(data.toolRequests)) {
      for (const reqRaw of data.toolRequests) {
        if (!reqRaw || typeof reqRaw !== 'object') {
          continue;
        }
        const req = reqRaw as Record<string, unknown>;
        const toolCallId =
          typeof req.toolCallId === 'string' && req.toolCallId.trim()
            ? req.toolCallId.trim()
            : `req-${++syntheticCounter}`;
        const toolName = typeof req.name === 'string' ? req.name : 'tool';
        const isDedicated = isDedicatedAgyLaunchToolName(toolName);
        const isLaunch =
          isDedicated || (isAgyCapableToolName(toolName) && isAntigravityLaunchCommand(req.arguments));
        if (!isLaunch) {
          continue;
        }
        let tc = toolCalls.get(toolCallId);
        if (!tc) {
          tc = {
            toolCallId,
            toolName,
            isDedicated,
            isLaunch: true,
            startedAtMs: tsMs,
            completed: false,
            hasExplicitResolution: false,
            cwdArgs: [],
            originWorkspaceArgs: [],
          };
          toolCalls.set(toolCallId, tc);
        } else if (tc.startedAtMs === null && tsMs !== null) {
          tc.startedAtMs = tsMs;
        }
        inspectLaunchArgs(tc, req.arguments);
      }
    } else if (type === 'tool.execution_start') {
      const toolCallId =
        typeof data.toolCallId === 'string' && data.toolCallId.trim()
          ? data.toolCallId.trim()
          : `start-${++syntheticCounter}`;
      const existing = toolCalls.get(toolCallId);
      const toolName = typeof data.toolName === 'string' ? data.toolName : existing?.toolName ?? 'tool';
      const isDedicated = existing?.isDedicated || isDedicatedAgyLaunchToolName(toolName);
      const isLaunch =
        Boolean(existing?.isLaunch) ||
        isDedicated ||
        (isAgyCapableToolName(toolName) && isAntigravityLaunchCommand(data.arguments));
      if (!isLaunch) {
        continue;
      }
      const tc: TrackedToolCall = existing ?? {
        toolCallId,
        toolName,
        isDedicated,
        isLaunch: true,
        startedAtMs: tsMs,
        completed: false,
        hasExplicitResolution: false,
        cwdArgs: [],
        originWorkspaceArgs: [],
      };
      if (tsMs !== null) {
        tc.startedAtMs = tsMs;
      }
      toolCalls.set(toolCallId, tc);
      inspectLaunchArgs(tc, data.arguments);
    } else if (type === 'tool.execution_complete') {
      const toolCallId =
        typeof data.toolCallId === 'string' && data.toolCallId.trim() ? data.toolCallId.trim() : '';
      const existing = toolCallId ? toolCalls.get(toolCallId) : undefined;
      const toolName = typeof data.toolName === 'string' ? data.toolName : existing?.toolName ?? '';
      const isDedicated = existing?.isDedicated || isDedicatedAgyLaunchToolName(toolName);
      if (!existing && !isDedicated) {
        continue;
      }
      if (existing) {
        existing.completed = true;
      }
      const resultIds = extractRunIdsFromLaunchOutput(data.result, knownRunIds);
      for (const id of resultIds) {
        if (existing) {
          existing.hasExplicitResolution = true;
        }
        addRunEvidence({
          runId: id,
          source: isDedicated ? 'dedicated_tool' : 'launch_result',
          toolCallId: toolCallId || `complete-${++syntheticCounter}`,
          startedAtMs: existing?.startedAtMs ?? tsMs,
          completed: true,
        });
      }
    }
  }

  // Mark completion status on earlier brief/run entries if their toolCall completed later
  for (const ev of runEvidences) {
    const tc = toolCalls.get(ev.toolCallId);
    if (tc?.completed) {
      ev.completed = true;
    }
  }
  for (const bf of briefFileEvidences) {
    const tc = toolCalls.get(bf.toolCallId);
    if (tc?.completed) {
      bf.completed = true;
    }
  }
  for (const ib of inlineBriefEvidences) {
    const tc = toolCalls.get(ib.toolCallId);
    if (tc?.completed) {
      ib.completed = true;
    }
  }

  const activeUnnamedLaunches: TranscriptActiveUnnamedLaunch[] = [];
  for (const tc of toolCalls.values()) {
    if (!tc.isLaunch || tc.completed || tc.hasExplicitResolution) {
      continue;
    }
    activeUnnamedLaunches.push({
      toolCallId: tc.toolCallId,
      startedAtMs: tc.startedAtMs,
      cwdArgs: tc.cwdArgs,
      originWorkspaceArgs: tc.originWorkspaceArgs,
    });
  }

  return {
    sdkSessionId,
    transcriptPath,
    signature,
    runEvidences,
    briefFileEvidences,
    inlineBriefEvidences,
    activeUnnamedLaunches,
  };
}

/**
 * Ensures any chat/session referenced by `recencyHistory` or `gridState` is present in
 * the chat list even during the brief race window before `agent-host.db` flushes a newly
 * created chat row, so explicit origin-chat metadata and scratch-folder matching work immediately.
 */
export function mergeSyntheticChatsFromWorkspaceState(
  catalogChats: readonly AgentChatRecord[],
  workspaceState: AgentsWorkspaceStateSnapshot,
): AgentChatRecord[] {
  const out: AgentChatRecord[] = [...catalogChats];
  const byChatKey = new Set<string>(catalogChats.map(c => c.chatKey));

  const addIfMissing = (sessionUri: string | null | undefined, chatUri: string | null | undefined): void => {
    const cleanSession = typeof sessionUri === 'string' ? sessionUri.trim() : '';
    const cleanChat = typeof chatUri === 'string' ? chatUri.trim() : '';
    if (!cleanSession && !cleanChat) {
      return;
    }
    // Check structured frontend <-> backend AHP URI equivalence so real catalog rows
    // (`ahp-session:/<uuid>` + `ahp-chat://default/<b64>`) are NEVER duplicated by
    // frontend UI URIs (`agent-host-copilotcli:/<uuid>[#<tab>]`).
    if (findMatchingCatalogChat(out, cleanSession || null, cleanChat || null)) {
      return;
    }
    const effectiveSession = cleanSession || cleanChat;
    const effectiveChat = cleanChat || cleanSession;
    const chatKey = normalizeChatUriKey(effectiveChat);
    if (!chatKey || byChatKey.has(chatKey)) {
      return;
    }
    const parsed = parseAgentUri(effectiveChat);
    if (parsed?.chatKind === 'subagent') {
      return;
    }
    const synth: AgentChatRecord = {
      chatKey,
      chatUri: effectiveChat,
      ownerSessionUri: effectiveSession,
      originSessionUri: null,
      sdkSessionId: null,
      title: null,
      isDefault: parsed?.chatKind !== 'named',
      chatOrder: parsed?.chatKind === 'named' ? 1 : 0,
      workingDirectories: [],
      scratchFolders: [],
      ownerSessionChatCount: 1,
      isSynthetic: true,
    };
    byChatKey.add(chatKey);
    out.push(synth);
  };

  for (const entry of workspaceState.recencyHistory) {
    const fallbackChat =
      entry.chatUri ??
      lookupActiveChatForSession(workspaceState.activeChatBySession, entry.sessionUri) ??
      null;
    addIfMissing(entry.sessionUri, fallbackChat);
  }
  if (workspaceState.gridState) {
    for (const slot of workspaceState.gridState.slots) {
      if (slot.sessionUri || slot.chatUri) {
        const fallbackChat =
          slot.chatUri ??
          (slot.sessionUri
            ? lookupActiveChatForSession(workspaceState.activeChatBySession, slot.sessionUri) ?? null
            : null);
        addIfMissing(slot.sessionUri, fallbackChat);
      }
    }
  }

  return out;
}

export class TranscriptEvidenceCache {
  private readonly entries = new Map<string, ChatTranscriptEvidence>();

  public read(
    sdkSessionId: string,
    stateDir: string,
    knownRunIds?: ReadonlySet<string>,
  ): ChatTranscriptEvidence | null {
    const cleanId = sdkSessionId.trim();
    if (!cleanId || !/^[A-Za-z0-9][A-Za-z0-9._-]{5,80}$/.test(cleanId)) {
      return null;
    }
    const baseDir = path.resolve(stateDir);
    const transcriptPath = path.resolve(baseDir, cleanId, 'events.jsonl');
    if (path.dirname(path.dirname(transcriptPath)) !== baseDir) {
      return null;
    }
    let st: fs.Stats;
    try {
      const lst = fs.lstatSync(transcriptPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return null;
      }
      st = lst;
    } catch {
      this.entries.delete(transcriptPath);
      return null;
    }

    const knownSig = knownRunIds ? Array.from(knownRunIds).sort().join(',') : '';
    const sig = `${st.mtimeMs}:${st.size}:${knownSig}`;
    const cached = this.entries.get(transcriptPath);
    if (cached && cached.signature === sig) {
      return cached;
    }

    let rawText = '';
    try {
      if (st.size <= MAX_TRANSCRIPT_BYTES) {
        rawText = fs.readFileSync(transcriptPath, 'utf8');
      } else {
        // Bounded tail read for unusually large transcripts
        const fd = fs.openSync(transcriptPath, 'r');
        try {
          const buf = Buffer.alloc(MAX_TRANSCRIPT_BYTES);
          const bytesRead = fs.readSync(fd, buf, 0, MAX_TRANSCRIPT_BYTES, st.size - MAX_TRANSCRIPT_BYTES);
          const slice = buf.subarray(0, bytesRead).toString('utf8');
          const firstNl = slice.indexOf('\n');
          rawText = firstNl >= 0 ? slice.slice(firstNl + 1) : slice;
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      return cached ?? null;
    }

    const parsed = parseCopilotTranscriptEvidenceText(cleanId, transcriptPath, sig, rawText, knownRunIds);
    this.entries.set(transcriptPath, parsed);
    if (this.entries.size > 128) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    return parsed;
  }

  public clear(): void {
    this.entries.clear();
  }
}
