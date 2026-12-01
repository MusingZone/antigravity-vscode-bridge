import { ParsedRun } from './runParser';
import {
  AgentChatRecord,
  ChatTranscriptEvidence,
  doSessionUrisMatch,
  extractSessionUriLeaf,
  findMatchingCatalogChats,
  normalizeChatUriKey,
  parseAgentUri,
} from './agentsChatState';
import {
  isPathEqualOrInside,
  normalizePathForComparison,
  NormalizePathOptions,
} from './workspaceOwnership';

export type AssociationReason =
  | 'explicit_chat_uri'
  | 'explicit_chat_id'
  | 'explicit_session_uri'
  | 'transcript_explicit_launch'
  | 'transcript_launch_result'
  | 'transcript_dedicated_tool'
  | 'transcript_brief_file'
  | 'transcript_brief_hash'
  | 'scratch_folder'
  | 'copilot_chat_cwd'
  | 'unique_live_launch';

export interface AssociatedRunEntry {
  run: ParsedRun;
  chatKey: string;
  tier: 1 | 2 | 3 | 4;
  reason: AssociationReason;
}

export interface ChatRunAssociationIndex {
  /** Verified runs per canonical `chatKey`, sorted deterministically (live first, then newest). */
  runsByChatKey: Map<string, AssociatedRunEntry[]>;
  /** Authoritative chat assignment per `runId`. */
  assignmentByRunId: Map<string, AssociatedRunEntry>;
  /** Run IDs intentionally left unassigned because multiple chats contended ambiguously. */
  ambiguousRunIds: Set<string>;
  /** Chat keys that currently have an ambiguous live launch (surface honestly; never guess). */
  ambiguousChatKeys: Set<string>;
}

export interface BuildAssociationOptions {
  pathOptions?: NormalizePathOptions;
  /** Causal lower-bound tolerance (ms) for clock skew / launch ordering. Default 30s. */
  causalBeforeMs?: number;
  /** Causal upper-bound tolerance (ms) for tool start -> run_meta creation. Default 120s. */
  causalAfterMs?: number;
}

const DEFAULT_CAUSAL_BEFORE_MS = 30_000;
const DEFAULT_CAUSAL_AFTER_MS = 120_000;

export function extractCopilotCwdToken(dirPath: string | null | undefined): string | null {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    return null;
  }
  const normalized = dirPath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const m = /\/\.copilot\/(?:chats|session-state)\/([a-z0-9][a-z0-9._-]{5,80})(?:\/|$)/.exec(normalized);
  return m ? m[1] : null;
}

function sameNormalizedPath(
  a: string | null | undefined,
  b: string | null | undefined,
  pathOptions?: NormalizePathOptions,
): boolean {
  if (!a || !b) {
    return false;
  }
  const na = normalizePathForComparison(a, pathOptions);
  const nb = normalizePathForComparison(b, pathOptions);
  return Boolean(na && nb && na === nb);
}

function runMatchesDir(
  run: ParsedRun,
  dir: string | null | undefined,
  pathOptions?: NormalizePathOptions,
): boolean {
  if (!dir) {
    return false;
  }
  return (
    sameNormalizedPath(run.originCwd, dir, pathOptions) ||
    sameNormalizedPath(run.cwd, dir, pathOptions) ||
    (Boolean(run.cwd) && isPathEqualOrInside(run.cwd, dir, pathOptions))
  );
}

function isWithinCausalWindow(
  runStartMs: number | null,
  toolStartMs: number | null,
  beforeMs: number,
  afterMs: number,
): boolean {
  if (runStartMs === null || toolStartMs === null) {
    return true;
  }
  return runStartMs >= toolStartMs - beforeMs && runStartMs <= toolStartMs + afterMs;
}

function getRunStartedMs(run: ParsedRun): number | null {
  if (typeof run.startedEpoch === 'number' && Number.isFinite(run.startedEpoch) && run.startedEpoch > 0) {
    return run.startedEpoch * 1000;
  }
  if (typeof run.startedAt === 'string' && run.startedAt.trim()) {
    const parsed = Date.parse(run.startedAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

export function compareAssociatedRuns(a: ParsedRun, b: ParsedRun): number {
  if (a.alive !== b.alive) {
    return a.alive ? -1 : 1;
  }
  if (b.startedEpoch !== a.startedEpoch) {
    return b.startedEpoch - a.startedEpoch;
  }
  return b.runId.localeCompare(a.runId);
}

interface ChatIdentityInfo {
  chat: AgentChatRecord;
  /** Exact tokens owned solely by this chat (`chatUri` leaf, `sdkSessionId`). */
  directTokens: Set<string>;
  /** Session-level leaf token (safe ONLY when `ownerSessionChatCount === 1`). */
  soleSessionToken: string | null;
  ownerSessionKey: string;
  originSessionKey: string | null;
  normalizedScratchDirs: string[];
}

function buildChatIdentityTable(
  chats: readonly AgentChatRecord[],
  pathOptions?: NormalizePathOptions,
): Map<string, ChatIdentityInfo> {
  const table = new Map<string, ChatIdentityInfo>();
  for (const chat of chats) {
    const directTokens = new Set<string>();
    const parsedChat = parseAgentUri(chat.chatUri);
    const sessionLeaf =
      extractSessionUriLeaf(chat.ownerSessionUri) ?? parsedChat?.sessionId ?? null;
    // Only chat-exclusive tokens belong in `directTokens` (never a shared session UUID
    // when a session owns multiple tabs).
    if (
      parsedChat?.chatKind === 'opaque' &&
      parsedChat.opaqueLeaf &&
      (parsedChat.opaqueLeaf !== sessionLeaf || chat.ownerSessionChatCount <= 1)
    ) {
      directTokens.add(parsedChat.opaqueLeaf);
    }
    if (chat.sdkSessionId && chat.sdkSessionId.trim()) {
      directTokens.add(chat.sdkSessionId.trim().toLowerCase());
    }
    const soleSessionToken = chat.ownerSessionChatCount <= 1 ? sessionLeaf : null;
    const normalizedScratchDirs = chat.scratchFolders
      .map(d => normalizePathForComparison(d, pathOptions))
      .filter((d): d is string => Boolean(d));

    table.set(chat.chatKey, {
      chat,
      directTokens,
      soleSessionToken,
      ownerSessionKey: normalizeChatUriKey(chat.ownerSessionUri),
      originSessionKey: chat.originSessionUri ? normalizeChatUriKey(chat.originSessionUri) : null,
      normalizedScratchDirs,
    });
  }
  return table;
}

function hasExplicitOriginRestriction(run: ParsedRun): boolean {
  return Boolean(
    (run.originChatUri && run.originChatUri.trim()) ||
      (run.originChatId && run.originChatId.trim()) ||
      (run.originSessionUri && run.originSessionUri.trim()),
  );
}

function matchExplicitOrigin(
  run: ParsedRun,
  chats: readonly AgentChatRecord[],
  identities: ReadonlyMap<string, ChatIdentityInfo>,
): { kind: 'matched'; chatKey: string; reason: AssociationReason } | { kind: 'blocked' } | { kind: 'none' } {
  const rawChatUri = run.originChatUri?.trim() || '';
  const rawChatId = run.originChatId?.trim().toLowerCase() || '';
  const rawSessionUri = run.originSessionUri?.trim() || '';

  if (rawChatUri) {
    const targetKey = normalizeChatUriKey(rawChatUri);
    const exact = identities.get(targetKey);
    if (exact) {
      return { kind: 'matched', chatKey: exact.chat.chatKey, reason: 'explicit_chat_uri' };
    }
    // Structured frontend <-> backend AHP URI translation (`agent-host-copilotcli:/<uuid>[#<tab>]`
    // <-> `ahp-chat://<kind>/<base64url>`).
    const structuredMatches = findMatchingCatalogChats(chats, rawSessionUri || null, rawChatUri);
    if (structuredMatches.length === 1) {
      return { kind: 'matched', chatKey: structuredMatches[0].chatKey, reason: 'explicit_chat_uri' };
    }
    const parsedRaw = parseAgentUri(rawChatUri);
    if (parsedRaw?.chatKind === 'opaque' && parsedRaw.opaqueLeaf) {
      const leafHits: string[] = [];
      for (const info of identities.values()) {
        if (info.directTokens.has(parsedRaw.opaqueLeaf)) {
          leafHits.push(info.chat.chatKey);
        }
      }
      if (leafHits.length === 1) {
        return { kind: 'matched', chatKey: leafHits[0], reason: 'explicit_chat_uri' };
      }
    }
    // Explicit chat URI was specified but did not uniquely match any known chat:
    // NEVER allow lower tiers to assign this run to some other chat.
    return { kind: 'blocked' };
  }

  if (rawChatId) {
    const directHits: string[] = [];
    const soleSessionHits: string[] = [];
    for (const info of identities.values()) {
      if (info.directTokens.has(rawChatId)) {
        directHits.push(info.chat.chatKey);
      } else if (info.soleSessionToken && info.soleSessionToken === rawChatId) {
        soleSessionHits.push(info.chat.chatKey);
      }
    }
    if (directHits.length === 1) {
      return { kind: 'matched', chatKey: directHits[0], reason: 'explicit_chat_id' };
    }
    if (directHits.length === 0 && soleSessionHits.length === 1) {
      return { kind: 'matched', chatKey: soleSessionHits[0], reason: 'explicit_chat_id' };
    }
    return { kind: 'blocked' };
  }

  if (rawSessionUri) {
    const sessionChats: ChatIdentityInfo[] = [];
    for (const info of identities.values()) {
      if (
        doSessionUrisMatch(info.chat.ownerSessionUri, rawSessionUri) ||
        (info.chat.originSessionUri && doSessionUrisMatch(info.chat.originSessionUri, rawSessionUri))
      ) {
        sessionChats.push(info);
      }
    }
    if (sessionChats.length === 1 && sessionChats[0].chat.ownerSessionChatCount <= 1) {
      return { kind: 'matched', chatKey: sessionChats[0].chat.chatKey, reason: 'explicit_session_uri' };
    }
    // If the session has multiple sub-chats, allow Tier 2 transcript evidence to disambiguate
    // strictly AMONG those sub-chats (never outside that session).
    if (sessionChats.length > 1) {
      return { kind: 'none' };
    }
    return { kind: 'blocked' };
  }

  return { kind: 'none' };
}

function isAllowedBySessionScope(run: ParsedRun, info: ChatIdentityInfo): boolean {
  const rawSessionUri = run.originSessionUri?.trim();
  if (!rawSessionUri) {
    return true;
  }
  return (
    doSessionUrisMatch(info.chat.ownerSessionUri, rawSessionUri) ||
    Boolean(info.chat.originSessionUri && doSessionUrisMatch(info.chat.originSessionUri, rawSessionUri))
  );
}

function isAllowedByCopilotCwdExclusivity(run: ParsedRun, info: ChatIdentityInfo): boolean {
  const token = extractCopilotCwdToken(run.originCwd) ?? extractCopilotCwdToken(run.cwd);
  if (!token) {
    return true;
  }
  return info.directTokens.has(token) || info.soleSessionToken === token;
}

/**
 * Builds a deterministic, strictly isolated global Chat <-> Run association index.
 *
 * Guarantees:
 * - Never infers chat association from workspace folder alone.
 * - Never bleeds runs across chats sharing the same workspace folder.
 * - Hard-blocks runs with foreign explicit origin metadata or foreign `.copilot/chats/<uuid>`.
 * - Refuses to guess when two live unnamed launches in the same folder are indistinguishable.
 */
export function buildChatRunAssociationIndex(
  runs: readonly ParsedRun[],
  chats: readonly AgentChatRecord[],
  transcriptsByChatKey: ReadonlyMap<string, ChatTranscriptEvidence>,
  options: BuildAssociationOptions = {},
): ChatRunAssociationIndex {
  const pathOptions = options.pathOptions;
  const causalBeforeMs = options.causalBeforeMs ?? DEFAULT_CAUSAL_BEFORE_MS;
  const causalAfterMs = options.causalAfterMs ?? DEFAULT_CAUSAL_AFTER_MS;

  const runsByChatKey = new Map<string, AssociatedRunEntry[]>();
  const assignmentByRunId = new Map<string, AssociatedRunEntry>();
  const ambiguousRunIds = new Set<string>();
  const ambiguousChatKeys = new Set<string>();

  for (const chat of chats) {
    runsByChatKey.set(chat.chatKey, []);
  }

  const identities = buildChatIdentityTable(chats, pathOptions);
  const blockedRunIds = new Set<string>();

  const assign = (run: ParsedRun, chatKey: string, tier: 1 | 2 | 3 | 4, reason: AssociationReason): void => {
    const entry: AssociatedRunEntry = { run, chatKey, tier, reason };
    assignmentByRunId.set(run.runId, entry);
    let list = runsByChatKey.get(chatKey);
    if (!list) {
      list = [];
      runsByChatKey.set(chatKey, list);
    }
    list.push(entry);
  };

  // --- Tier 1: Explicit protocol origin metadata ---
  for (const run of runs) {
    const res = matchExplicitOrigin(run, chats, identities);
    if (res.kind === 'matched') {
      assign(run, res.chatKey, 1, res.reason);
    } else if (res.kind === 'blocked') {
      blockedRunIds.add(run.runId);
    }
  }

  // --- Tier 2a: Exact transcript runId launch evidence (--run-id / launch output / dedicated tool) ---
  for (const run of runs) {
    if (assignmentByRunId.has(run.runId) || blockedRunIds.has(run.runId)) {
      continue;
    }
    const candidates: Array<{ chatKey: string; rank: number; reason: AssociationReason }> = [];
    for (const [chatKey, transcript] of transcriptsByChatKey.entries()) {
      const info = identities.get(chatKey);
      if (!info || !isAllowedBySessionScope(run, info) || !isAllowedByCopilotCwdExclusivity(run, info)) {
        continue;
      }
      let bestRank = 99;
      let bestReason: AssociationReason | null = null;
      for (const ev of transcript.runEvidences) {
        if (ev.runId !== run.runId) {
          continue;
        }
        const rank =
          ev.source === 'explicit_launch' ? 1 : ev.source === 'launch_result' ? 2 : 3;
        if (rank < bestRank) {
          bestRank = rank;
          bestReason =
            ev.source === 'explicit_launch'
              ? 'transcript_explicit_launch'
              : ev.source === 'launch_result'
                ? 'transcript_launch_result'
                : 'transcript_dedicated_tool';
        }
      }
      if (bestReason) {
        candidates.push({ chatKey, rank: bestRank, reason: bestReason });
      }
    }
    if (candidates.length === 1) {
      assign(run, candidates[0].chatKey, 2, candidates[0].reason);
    } else if (candidates.length > 1) {
      candidates.sort((a, b) => a.rank - b.rank);
      if (candidates[0].rank < candidates[1].rank) {
        assign(run, candidates[0].chatKey, 2, candidates[0].reason);
      } else {
        ambiguousRunIds.add(run.runId);
        for (const c of candidates) {
          ambiguousChatKeys.add(c.chatKey);
        }
      }
    }
  }

  // --- Tier 2b: Exact brief_file or brief_sha256 match from confirmed launch tool calls ---
  for (const run of runs) {
    if (assignmentByRunId.has(run.runId) || blockedRunIds.has(run.runId) || ambiguousRunIds.has(run.runId)) {
      continue;
    }
    const runStartMs = getRunStartedMs(run);

    if (run.briefFile) {
      const hits: string[] = [];
      for (const [chatKey, transcript] of transcriptsByChatKey.entries()) {
        const info = identities.get(chatKey);
        if (!info || !isAllowedBySessionScope(run, info) || !isAllowedByCopilotCwdExclusivity(run, info)) {
          continue;
        }
        const matched = transcript.briefFileEvidences.some(
          bf =>
            sameNormalizedPath(bf.briefFilePath, run.briefFile, pathOptions) &&
            isWithinCausalWindow(runStartMs, bf.startedAtMs, causalBeforeMs, causalAfterMs),
        );
        if (matched) {
          hits.push(chatKey);
        }
      }
      if (hits.length === 1) {
        assign(run, hits[0], 2, 'transcript_brief_file');
        continue;
      } else if (hits.length > 1) {
        ambiguousRunIds.add(run.runId);
        for (const k of hits) {
          ambiguousChatKeys.add(k);
        }
        continue;
      }
    }

    if (run.briefSha256) {
      const hits: string[] = [];
      for (const [chatKey, transcript] of transcriptsByChatKey.entries()) {
        const info = identities.get(chatKey);
        if (!info || !isAllowedBySessionScope(run, info) || !isAllowedByCopilotCwdExclusivity(run, info)) {
          continue;
        }
        const matched = transcript.inlineBriefEvidences.some(
          ib =>
            ib.briefSha256 === run.briefSha256 &&
            isWithinCausalWindow(runStartMs, ib.startedAtMs, causalBeforeMs, causalAfterMs),
        );
        if (matched) {
          hits.push(chatKey);
        }
      }
      if (hits.length === 1) {
        assign(run, hits[0], 2, 'transcript_brief_hash');
        continue;
      } else if (hits.length > 1) {
        ambiguousRunIds.add(run.runId);
        for (const k of hits) {
          ambiguousChatKeys.add(k);
        }
        continue;
      }
    }
  }

  // --- Tier 3: Exclusive per-chat scratch folder or `.copilot/(chats|session-state)/<token>` ---
  for (const run of runs) {
    if (assignmentByRunId.has(run.runId) || blockedRunIds.has(run.runId) || ambiguousRunIds.has(run.runId)) {
      continue;
    }
    const scratchHits: string[] = [];
    for (const info of identities.values()) {
      if (!isAllowedBySessionScope(run, info)) {
        continue;
      }
      if (
        info.normalizedScratchDirs.some(
          sf =>
            (run.originCwd && isPathEqualOrInside(run.originCwd, sf, pathOptions)) ||
            (run.cwd && isPathEqualOrInside(run.cwd, sf, pathOptions)),
        )
      ) {
        scratchHits.push(info.chat.chatKey);
      }
    }
    if (scratchHits.length === 1) {
      assign(run, scratchHits[0], 3, 'scratch_folder');
      continue;
    }

    const cwdToken = extractCopilotCwdToken(run.originCwd) ?? extractCopilotCwdToken(run.cwd);
    if (cwdToken) {
      const directHits: string[] = [];
      const soleHits: string[] = [];
      for (const info of identities.values()) {
        if (!isAllowedBySessionScope(run, info)) {
          continue;
        }
        if (info.directTokens.has(cwdToken)) {
          directHits.push(info.chat.chatKey);
        } else if (info.soleSessionToken === cwdToken) {
          soleHits.push(info.chat.chatKey);
        }
      }
      if (directHits.length === 1) {
        assign(run, directHits[0], 3, 'copilot_chat_cwd');
      } else if (directHits.length === 0 && soleHits.length === 1) {
        assign(run, soleHits[0], 3, 'copilot_chat_cwd');
      } else {
        // Run clearly belongs to a workspaceless copilot chat token that is foreign/ambiguous
        blockedRunIds.add(run.runId);
      }
    }
  }

  // --- Tier 4: Strict 1-to-1 unambiguous live unnamed launch binding ---
  // Only considers live runs not claimed above, and chats with an active uncompleted Antigravity launch.
  // Any contention (2+ chats for 1 run, or 2+ live runs for 1 chat) is left unassigned & marked ambiguous.
  const unassignedLiveRuns = runs.filter(
    r =>
      r.alive &&
      !assignmentByRunId.has(r.runId) &&
      !blockedRunIds.has(r.runId) &&
      !ambiguousRunIds.has(r.runId) &&
      !hasExplicitOriginRestriction(r),
  );

  if (unassignedLiveRuns.length > 0) {
    const compatibleChatsByRunId = new Map<string, Set<string>>();
    const compatibleRunsByChatKey = new Map<string, Set<string>>();

    for (const run of unassignedLiveRuns) {
      const runStartMs = getRunStartedMs(run);
      for (const [chatKey, transcript] of transcriptsByChatKey.entries()) {
        if (transcript.activeUnnamedLaunches.length === 0) {
          continue;
        }
        const info = identities.get(chatKey);
        if (!info || !isAllowedBySessionScope(run, info) || !isAllowedByCopilotCwdExclusivity(run, info)) {
          continue;
        }
        const matchesAnyLaunch = transcript.activeUnnamedLaunches.some(launch => {
          if (!isWithinCausalWindow(runStartMs, launch.startedAtMs, causalBeforeMs, causalAfterMs)) {
            return false;
          }
          const launchDirs = [...launch.originWorkspaceArgs, ...launch.cwdArgs];
          if (launchDirs.length > 0) {
            return launchDirs.some(d => runMatchesDir(run, d, pathOptions));
          }
          return info.chat.workingDirectories.some(d => runMatchesDir(run, d, pathOptions));
        });
        if (!matchesAnyLaunch) {
          continue;
        }
        let cSet = compatibleChatsByRunId.get(run.runId);
        if (!cSet) {
          cSet = new Set();
          compatibleChatsByRunId.set(run.runId, cSet);
        }
        cSet.add(chatKey);

        let rSet = compatibleRunsByChatKey.get(chatKey);
        if (!rSet) {
          rSet = new Set();
          compatibleRunsByChatKey.set(chatKey, rSet);
        }
        rSet.add(run.runId);
      }
    }

    for (const run of unassignedLiveRuns) {
      const chatSet = compatibleChatsByRunId.get(run.runId);
      if (!chatSet || chatSet.size === 0) {
        continue;
      }
      if (chatSet.size === 1) {
        const onlyChatKey = Array.from(chatSet)[0];
        const runSet = compatibleRunsByChatKey.get(onlyChatKey);
        if (runSet && runSet.size === 1) {
          assign(run, onlyChatKey, 4, 'unique_live_launch');
        } else {
          ambiguousRunIds.add(run.runId);
          ambiguousChatKeys.add(onlyChatKey);
        }
      } else {
        ambiguousRunIds.add(run.runId);
        for (const ck of chatSet) {
          ambiguousChatKeys.add(ck);
        }
      }
    }
  }

  // Deterministic sort per chat: live first, then startedEpoch desc, then runId desc.
  for (const list of runsByChatKey.values()) {
    list.sort((a, b) => compareAssociatedRuns(a.run, b.run));
  }

  return {
    runsByChatKey,
    assignmentByRunId,
    ambiguousRunIds,
    ambiguousChatKeys,
  };
}

/**
 * Selects which run to display for a given chat deterministically:
 * 1. If the chat has no runs -> undefined.
 * 2. If a preferred/manually selected runId belongs to THIS chat AND no brand-new live
 *    run supersedes it (or `respectManualSelection` is true), select it.
 * 3. Otherwise pick the first entry (newest live run, or newest completed run).
 */
export function selectRunForChat(
  entries: readonly AssociatedRunEntry[],
  preferredRunId?: string | null,
): AssociatedRunEntry | undefined {
  if (entries.length === 0) {
    return undefined;
  }
  if (preferredRunId) {
    const found = entries.find(e => e.run.runId === preferredRunId);
    if (found) {
      return found;
    }
  }
  return entries[0];
}
