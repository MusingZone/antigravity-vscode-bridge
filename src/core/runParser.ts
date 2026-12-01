import * as fs from 'fs';
import * as path from 'path';
import { t } from './l10n';

export interface RunWarning {
  code: string;
  detail?: string;
  requested_model?: string;
  fallback_model?: string;
  client_selected_model?: string;
  previous_proxy?: string;
  fallback_proxy?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface RunMeta {
  run_id?: string;
  run_dir?: string;
  pid?: number | null;
  child_pid?: number | null;
  cwd?: string;
  origin_cwd?: string;
  origin_chat_uri?: string | null;
  origin_session_uri?: string | null;
  origin_chat_id?: string | null;
  brief_file?: string | null;
  brief_sha256?: string | null;
  lock_file?: string | null;
  started_at?: string;
  started_epoch?: number;
  finished_at?: string | null;
  status?: string;
  requested_model?: string | null;
  conversation_id?: string | null;
  source?: 'wrapper' | 'acp';
}

export interface FileChangeItem {
  path: string;
  before_sha256?: string | null;
  after_sha256?: string | null;
  before_size?: number;
  after_size?: number;
  is_binary?: boolean;
  oversized?: boolean;
  baseline_path?: string | null;
  lines_added?: number;
  lines_deleted?: number;
}

export interface ChangesDoc {
  run_id: string;
  run_dir: string;
  cwd: string;
  captured_at?: string;
  snapshot_truncated?: boolean;
  snapshot_truncation_reason?: string | null;
  counts: {
    added: number;
    modified: number;
    deleted: number;
    total: number;
  };
  lines?: {
    added: number;
    deleted: number;
  };
  added: FileChangeItem[];
  modified: FileChangeItem[];
  deleted: FileChangeItem[];
  diff_file?: string;
  baseline_dir?: string | null;
  git_diff_stat?: string | null;
}

export interface ProgressRecord {
  seq: number;
  ts?: string;
  elapsed_s?: number;
  kind: string;
  line: string;
  model?: string;
  cwd?: string;
  origin_cwd?: string;
  origin_chat_uri?: string;
  origin_session_uri?: string;
  origin_chat_id?: string;
  conversation_id?: string;
  code?: string;
  file?: string;
  tool?: string;
  cmd?: string;
  exit?: number | null;
  status?: string;
  duration_s?: number;
  tokens?: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    total_tokens?: number;
  };
  [key: string]: unknown;
}

export interface RunSummaryDoc {
  status: string;
  detail?: string | null;
  conversation_id?: string | null;
  requested_model?: string | null;
  model?: string | null;
  client_selected_model?: string | null;
  model_note?: string | null;
  warnings?: RunWarning[];
  cwd?: string;
  origin_cwd?: string;
  origin_chat_uri?: string | null;
  origin_session_uri?: string | null;
  origin_chat_id?: string | null;
  duration_s?: number;
  tool_steps?: number;
  changes?: {
    counts?: { added: number; modified: number; deleted: number; total: number };
    lines?: { added: number; deleted: number };
  } | null;
  response?: string;
  run_dir?: string;
}

export interface ParsedRun {
  runId: string;
  runDir: string;
  source: 'wrapper' | 'acp';
  status: string;
  alive: boolean;
  model: string;
  requestedModel: string | null;
  cwd: string;
  originCwd: string;
  originChatUri?: string | null;
  originSessionUri?: string | null;
  originChatId?: string | null;
  briefFile?: string | null;
  briefSha256?: string | null;
  startedEpoch: number;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedSeconds: number;
  lastProgressLine: string;
  lastProgressKind: string;
  lastActivitySummary: string | null;
  warnings: RunWarning[];
  hasCriticalWarning: boolean;
  /** Optional wrapper/CLI detail string from `summary.json` (never agent response prose). */
  summaryDetail?: string | null;
  conversationId: string | null;
  pid: number | null;
  childPid: number | null;
  lockFile: string | null;
  changeCounts: { added: number; modified: number; deleted: number; total: number } | null;
  briefTitle: string | null;
  hasBrief: boolean;
  hasResponse: boolean;
  hasChangesJson: boolean;
  /** True only when `summary.json` exists on disk AND parsed as a valid JSON object. */
  hasSummary?: boolean;
  /** True when `summary.json` exists on disk but could not be read/parsed (e.g. mid-write). */
  summaryUnreadable?: boolean;
  /** True when `run_meta.json` exists on disk but could not be read/parsed (e.g. transient replace contention). */
  metaUnreadable?: boolean;
  /** True when `cancel.json` exists in the run directory. */
  hasCancelMarker?: boolean;
  /** Best-effort finish timestamp in epoch ms when finished (null while alive or unknown). */
  finishedEpochMs?: number | null;
  /** `summary.json` file mtime in epoch ms when `summary.json` parsed cleanly. */
  summaryMtimeMs?: number | null;
}

export const DEFAULT_BRIEF_TITLE_MAX_LEN = 160;

export function extractBriefTitle(rawBrief: string, maxLen = DEFAULT_BRIEF_TITLE_MAX_LEN): string | null {
  if (!rawBrief) {
    return null;
  }
  const lines = rawBrief.split(/\r?\n/);
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || /^[-*_]{3,}$/.test(line)) {
      continue;
    }
    // Strip leading slash directives like `/plan `, `/swarm `
    line = line.replace(/^(?:\/[a-z0-9_.:-]+\s*)+/i, '').trim();
    if (!line) {
      continue;
    }
    // Strip markdown heading prefixes and surrounding emphasis
    line = line.replace(/^#{1,6}\s+/, '').replace(/^\*+([^*]+)\*+$/, '$1').replace(/\s+/g, ' ').trim();
    if (!line) {
      continue;
    }
    if (maxLen > 0 && line.length > maxLen) {
      return maxLen === 1 ? '…' : `${line.slice(0, maxLen - 1).trimEnd()}…`;
    }
    return line;
  }
  return null;
}

function readBriefTitle(runDir: string): string | null {
  for (const name of ['brief.md', 'brief-full.md']) {
    const filePath = path.join(runDir, name);
    if (!fs.existsSync(filePath)) {
      continue;
    }
    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(2048);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        const title = extractBriefTitle(buf.subarray(0, bytesRead).toString('utf8'));
        if (title) {
          return title;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Ignore unreadable brief
    }
  }
  return null;
}

export const CRITICAL_WARNING_CODES = new Set<string>([
  'MODEL_DOWNGRADE',
  'MODEL_DOWNGRADE_ACTIVE',
  'MODEL_SELECTION_MISMATCH',
  'CLIENT_MODEL_UNREPORTED',
  'PERMISSION_MODE_MISMATCH',
  'PERMISSION_MODE_UNREPORTED',
  'SWARM_ISOLATED_WORKSPACE_KILLED',
]);

export function isCriticalWarningCode(code: string): boolean {
  return CRITICAL_WARNING_CODES.has(code);
}

export function isProcessAliveFast(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EPERM') {
      return true;
    }
    return false;
  }
}

export interface JsonReadResult<T> {
  exists: boolean;
  data: T | null;
  unreadable: boolean;
  mtimeMs: number | null;
}

export function safeReadJsonWithState<T>(filePath: string): JsonReadResult<T> {
  let mtimeMs: number | null = null;
  let raw: string;
  try {
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch (statErr: unknown) {
      const statCode = (statErr as NodeJS.ErrnoException)?.code;
      if (statCode === 'ENOENT' || statCode === 'ENOTDIR') {
        return { exists: false, data: null, unreadable: false, mtimeMs: null };
      }
      // Transient EBUSY/EPERM/EACCES on stat: attempt read or report unreadable.
      mtimeMs = null;
    }
    raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false, data: null, unreadable: false, mtimeMs: null };
    }
    return { exists: true, data: null, unreadable: true, mtimeMs };
  }

  if (!raw.trim()) {
    return { exists: true, data: null, unreadable: true, mtimeMs };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return { exists: true, data: parsed as T, unreadable: false, mtimeMs };
    }
    return { exists: true, data: null, unreadable: true, mtimeMs };
  } catch {
    return { exists: true, data: null, unreadable: true, mtimeMs };
  }
}

export function safeReadJson<T>(filePath: string): T | null {
  return safeReadJsonWithState<T>(filePath).data;
}

export function parseProgressText(rawText: string, isLiveRun: boolean): ProgressRecord[] {
  const records: ProgressRecord[] = [];
  if (!rawText) {
    return records;
  }
  const hasTrailingNewline = rawText.endsWith('\n');
  const lines = rawText.split(/\r?\n/);
  const limit = !hasTrailingNewline && isLiveRun ? Math.max(0, lines.length - 1) : lines.length;

  for (let i = 0; i < limit; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      continue;
    }
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && typeof obj.kind === 'string') {
        records.push(obj as ProgressRecord);
      }
    } catch {
      // Ignore malformed or mid-write JSONL line
    }
  }
  return records;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return '--:--';
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function stripProgressPrefix(line: string): string {
  return line.replace(/^\[agy\s+\d{2,}:\d{2}\]\s*/i, '').trim();
}

export function formatProgressRecord(rec: ProgressRecord, runId?: string): string {
  const clock = formatDuration(rec.elapsed_s ?? 0);
  const runTag = runId ? `[${runId.slice(0, 15)}] ` : '';
  const body = stripProgressPrefix(rec.line || '');
  switch (rec.kind) {
    case 'warning':
      return `${runTag}[${clock}] [WARN] ${body}`;
    case 'cmd_failed':
    case 'step_error':
      return `${runTag}[${clock}] [FAIL] ${body}`;
    case 'file_write':
      return `${runTag}[${clock}] [EDIT] ${body}`;
    case 'says':
      return `${runTag}[${clock}] [AGENT] ${body.replace(/^says:\s*/i, '')}`;
    case 'thought':
      return `${runTag}[${clock}] [THINK] ${body}`;
    case 'done':
      return `${runTag}[${clock}] [DONE] ${body}`;
    case 'start':
      return `${runTag}[${clock}] [START] ${body}`;
    default:
      return `${runTag}[${clock}] ${body}`;
  }
}

export function formatWarningSummary(w: RunWarning): string {
  if (w.code === 'MODEL_DOWNGRADE' || w.code === 'MODEL_DOWNGRADE_ACTIVE') {
    const req = w.requested_model || 'requested model';
    const fb = w.fallback_model || 'fallback model';
    return `${w.code}: ${req} -> ${fb}${w.reason ? ` (${w.reason})` : ''}`;
  }
  if (w.code === 'MODEL_SELECTION_MISMATCH') {
    return `${w.code}: requested ${w.requested_model || '?'}, agent reported ${w.client_selected_model || '?'}`;
  }
  if (w.code === 'PROXY_FALLBACK') {
    return `${w.code}: ${w.previous_proxy || '?'} -> ${w.fallback_proxy || '?'}${w.reason ? ` (${w.reason})` : ''}`;
  }
  if (w.detail) {
    return `${w.code}: ${w.detail}`;
  }
  return w.code;
}

export function parseRunDirectory(
  runDir: string,
  options?: { pidAliveFn?: (pid: number | null | undefined) => boolean; nowMs?: number },
): ParsedRun | null {
  const pidAlive = options?.pidAliveFn ?? isProcessAliveFast;
  const nowSec = (options?.nowMs ?? Date.now()) / 1000;

  const metaPath = path.join(runDir, 'run_meta.json');
  const summaryPath = path.join(runDir, 'summary.json');
  const progressPath = path.join(runDir, 'progress.jsonl');
  const changesPath = path.join(runDir, 'changes.json');
  const briefPath = path.join(runDir, 'brief.md');
  const responsePath = path.join(runDir, 'response.md');
  const cancelPath = path.join(runDir, 'cancel.json');

  const metaRead = safeReadJsonWithState<RunMeta>(metaPath);
  const summaryRead = safeReadJsonWithState<RunSummaryDoc>(summaryPath);
  const hasProgress = fs.existsSync(progressPath);
  const hasChangesJson = fs.existsSync(changesPath);
  const hasCancelMarker = fs.existsSync(cancelPath);

  if (!metaRead.exists && !summaryRead.exists && !hasProgress && !hasChangesJson) {
    return null;
  }

  const meta = metaRead.data ?? {};
  const summary = summaryRead.data;
  const changesDoc = hasChangesJson ? safeReadJson<ChangesDoc>(changesPath) : null;

  const runId = summary ? path.basename(runDir) : meta.run_id || path.basename(runDir);
  const source: 'wrapper' | 'acp' =
    meta.source === 'acp' || runId.includes('-acp-') || runId.startsWith('acp-') ? 'acp' : 'wrapper';

  const pid = typeof meta.pid === 'number' ? meta.pid : null;
  const childPid = typeof meta.child_pid === 'number' ? meta.child_pid : null;
  const lockFile = typeof meta.lock_file === 'string' ? meta.lock_file : null;

  let lockOwnerAlive = false;
  if (!summary && lockFile && fs.existsSync(lockFile)) {
    const lockObj = safeReadJson<{ pid?: number }>(lockFile);
    if (lockObj && typeof lockObj.pid === 'number') {
      lockOwnerAlive = pidAlive(lockObj.pid);
    }
  }

  const procAlive = pidAlive(pid) || pidAlive(childPid) || lockOwnerAlive;

  // Read progress.jsonl early so a recorded terminal `done` record can inform fallback status
  // when `summary.json` is missing, while still ignoring partial trailing lines while live.
  let rawProg = '';
  if (hasProgress) {
    try {
      rawProg = fs.readFileSync(progressPath, 'utf8');
    } catch {
      rawProg = '';
    }
  }
  const prelimAlive = !summary && procAlive;
  let progressRecords: ProgressRecord[] = rawProg ? parseProgressText(rawProg, prelimAlive) : [];

  let doneProgressStatus: string | null = null;
  for (let i = progressRecords.length - 1; i >= 0; i--) {
    const rec = progressRecords[i];
    if (rec.kind === 'done' && typeof rec.status === 'string' && rec.status.trim()) {
      doneProgressStatus = rec.status.trim();
      break;
    }
  }

  let alive = false;
  let status = 'unknown';
  if (summary) {
    alive = false;
    status = summary.status || 'ok';
  } else if (procAlive) {
    // Process (wrapper, child, or lock owner) is still alive — never treat missing/half-written
    // summary.json or an early `meta.finished_at` write as a completed failure yet.
    alive = true;
    status = 'running';
  } else if (hasCancelMarker) {
    alive = false;
    status = 'cancelled';
  } else if (summaryRead.unreadable || metaRead.unreadable) {
    // summary.json or run_meta.json exists on disk but is empty/truncated/locked mid-write
    // (e.g. Windows os.replace contention). Report a non-final state rather than a terminal failure.
    alive = false;
    status = 'finalizing';
  } else if (meta.finished_at) {
    alive = false;
    status =
      meta.status && meta.status !== 'running'
        ? meta.status
        : doneProgressStatus || 'finalizing';
  } else {
    alive = false;
    status =
      meta.status && meta.status !== 'running'
        ? meta.status
        : doneProgressStatus || 'stopped_without_summary';
  }

  if (rawProg && alive !== prelimAlive) {
    progressRecords = parseProgressText(rawProg, alive);
  }

  let startedEpoch = typeof meta.started_epoch === 'number' ? meta.started_epoch : 0;
  if (!startedEpoch) {
    if (meta.started_at) {
      const parsedTs = Date.parse(meta.started_at);
      if (!Number.isNaN(parsedTs)) {
        startedEpoch = parsedTs / 1000;
      }
    }
    if (!startedEpoch) {
      try {
        startedEpoch = fs.statSync(runDir).mtimeMs / 1000;
      } catch {
        startedEpoch = nowSec;
      }
    }
  }

  let model =
    summary?.client_selected_model ||
    summary?.model ||
    meta.requested_model ||
    '';
  let conversationId = summary?.conversation_id || meta.conversation_id || null;
  let cwd = summary?.cwd || meta.cwd || changesDoc?.cwd || '';
  let originCwd =
    (typeof summary?.origin_cwd === 'string' && summary.origin_cwd.trim()) ||
    (typeof meta.origin_cwd === 'string' && meta.origin_cwd.trim()) ||
    '';
  let originChatUri =
    (typeof summary?.origin_chat_uri === 'string' && summary.origin_chat_uri.trim()) ||
    (typeof meta.origin_chat_uri === 'string' && meta.origin_chat_uri.trim()) ||
    null;
  let originSessionUri =
    (typeof summary?.origin_session_uri === 'string' && summary.origin_session_uri.trim()) ||
    (typeof meta.origin_session_uri === 'string' && meta.origin_session_uri.trim()) ||
    null;
  let originChatId =
    (typeof summary?.origin_chat_id === 'string' && summary.origin_chat_id.trim()) ||
    (typeof meta.origin_chat_id === 'string' && meta.origin_chat_id.trim()) ||
    null;
  const briefFile =
    typeof meta.brief_file === 'string' && meta.brief_file.trim() ? meta.brief_file.trim() : null;
  const briefSha256 =
    typeof meta.brief_sha256 === 'string' && meta.brief_sha256.trim()
      ? meta.brief_sha256.trim().toLowerCase()
      : null;

  const warnings: RunWarning[] = Array.isArray(summary?.warnings) ? [...summary!.warnings!] : [];
  const seenWarnCodes = new Set(warnings.map(w => w.code));

  for (const ev of progressRecords) {
    if (typeof ev.model === 'string' && ev.model) {
      model = summary?.client_selected_model || ev.model;
    }
    if (!conversationId && typeof ev.conversation_id === 'string' && ev.conversation_id) {
      conversationId = ev.conversation_id;
    }
    if (!cwd && typeof ev.cwd === 'string' && ev.cwd) {
      cwd = ev.cwd;
    }
    if (!originCwd && typeof ev.origin_cwd === 'string' && ev.origin_cwd.trim()) {
      originCwd = ev.origin_cwd.trim();
    }
    if (!originChatUri && typeof ev.origin_chat_uri === 'string' && ev.origin_chat_uri.trim()) {
      originChatUri = ev.origin_chat_uri.trim();
    }
    if (!originSessionUri && typeof ev.origin_session_uri === 'string' && ev.origin_session_uri.trim()) {
      originSessionUri = ev.origin_session_uri.trim();
    }
    if (!originChatId && typeof ev.origin_chat_id === 'string' && ev.origin_chat_id.trim()) {
      originChatId = ev.origin_chat_id.trim();
    }
    if (ev.kind === 'warning' && typeof ev.code === 'string' && !seenWarnCodes.has(ev.code)) {
      seenWarnCodes.add(ev.code);
      warnings.push({
        code: ev.code,
        detail: stripProgressPrefix(ev.line).replace(/^warning\s+[A-Z0-9_]+:\s*/i, ''),
      });
    }
  }

  if (!model) {
    model = 'unknown';
  }

  let elapsedSeconds = typeof summary?.duration_s === 'number' ? summary.duration_s : -1;
  if (elapsedSeconds < 0) {
    if (alive && startedEpoch > 0) {
      elapsedSeconds = Math.max(0, Math.round((nowSec - startedEpoch) * 10) / 10);
    } else if (progressRecords.length > 0 && typeof progressRecords[progressRecords.length - 1].elapsed_s === 'number') {
      elapsedSeconds = progressRecords[progressRecords.length - 1].elapsed_s!;
    } else {
      elapsedSeconds = 0;
    }
  }

  let lastProgressLine = '';
  let lastProgressKind = '';
  let latestConcreteActivity: { seq: number; text: string; tool?: string } | null = null;
  let latestHeartbeatActive: { seq: number; active: string } | null = null;

  for (let i = 0; i < progressRecords.length; i++) {
    const rec = progressRecords[i];
    const seq = typeof rec.seq === 'number' ? rec.seq : i + 1;
    if (rec.line) {
      lastProgressLine = stripProgressPrefix(rec.line);
      lastProgressKind = rec.kind;
    }
    if (rec.kind === 'heartbeat') {
      if (typeof rec.active === 'string' && rec.active.trim()) {
        latestHeartbeatActive = { seq, active: rec.active.trim() };
      }
      continue;
    }
    if (rec.kind === 'tool' || rec.kind === 'file_write') {
      const tool = typeof rec.tool === 'string' ? rec.tool.trim() : '';
      const rawTarg =
        typeof rec.file === 'string' && rec.file.trim()
          ? rec.file.trim()
          : typeof rec.target === 'string' && rec.target.trim()
            ? rec.target.trim()
            : '';
      const shortTarg = rawTarg ? rawTarg.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || rawTarg : '';
      const text = tool && shortTarg ? `${tool} ${shortTarg}` : tool || stripProgressPrefix(rec.line || '').replace(/^tool\s+/i, '');
      if (text) {
        latestConcreteActivity = { seq, text, tool: tool || undefined };
      }
    } else if (rec.kind === 'cmd_start') {
      const cmd = typeof rec.cmd === 'string' ? rec.cmd.trim() : stripProgressPrefix(rec.line || '').replace(/^cmd\s+start:\s*/i, '');
      latestConcreteActivity = { seq, text: cmd ? `cmd: ${cmd}` : 'run_command', tool: 'run_command' };
    } else if (rec.kind === 'cmd_done' || rec.kind === 'cmd_failed') {
      const cmd = typeof rec.cmd === 'string' ? rec.cmd.trim() : '';
      const prefix = rec.kind === 'cmd_failed' ? 'cmd fail' : 'cmd ok';
      latestConcreteActivity = { seq, text: cmd ? `${prefix}: ${cmd}` : prefix, tool: 'run_command' };
    } else if (rec.kind === 'says') {
      const txt = typeof rec.text === 'string' && rec.text.trim()
        ? rec.text.trim()
        : stripProgressPrefix(rec.line || '').replace(/^says:\s*/i, '').trim();
      if (txt) {
        latestConcreteActivity = { seq, text: txt };
      }
    } else if (rec.kind === 'thought') {
      latestConcreteActivity = { seq, text: t('Thinking') };
    } else if (rec.kind === 'subagent_start') {
      latestConcreteActivity = { seq, text: t('Running subagent'), tool: 'subagent' };
    } else if (rec.kind === 'workflow_start') {
      latestConcreteActivity = { seq, text: t('Running workflow'), tool: 'run_workflow' };
    }
  }
  if (!lastProgressLine && summary?.detail) {
    lastProgressLine = summary.detail;
  }

  let lastActivitySummary: string | null = latestConcreteActivity?.text ?? null;
  if (latestHeartbeatActive && (!latestConcreteActivity || latestHeartbeatActive.seq > latestConcreteActivity.seq)) {
    const act = latestHeartbeatActive.active;
    if (act === 'thinking/responding') {
      lastActivitySummary = t('Thinking / responding');
    } else if (act === 'subagent') {
      lastActivitySummary = t('Running subagent');
    } else if (!latestConcreteActivity || latestConcreteActivity.tool !== act) {
      lastActivitySummary = act;
    }
  }

  const changeCounts =
    changesDoc?.counts ??
    summary?.changes?.counts ??
    null;

  const hasCriticalWarning = warnings.some(w => isCriticalWarningCode(w.code));
  const hasBrief = fs.existsSync(briefPath) || fs.existsSync(path.join(runDir, 'brief-full.md'));
  const briefTitle = hasBrief ? readBriefTitle(runDir) : null;

  let finishedEpochMs: number | null = null;
  if (!alive) {
    if (typeof meta.finished_at === 'string' && meta.finished_at.trim()) {
      const parsedFin = Date.parse(meta.finished_at);
      if (Number.isFinite(parsedFin)) {
        finishedEpochMs = parsedFin;
      }
    }
    if (finishedEpochMs === null && summaryRead.mtimeMs !== null) {
      finishedEpochMs = summaryRead.mtimeMs;
    }
    if (finishedEpochMs === null && hasCancelMarker) {
      try {
        finishedEpochMs = fs.statSync(cancelPath).mtimeMs;
      } catch {
        // Ignore
      }
    }
    if (finishedEpochMs === null && hasProgress) {
      try {
        finishedEpochMs = fs.statSync(progressPath).mtimeMs;
      } catch {
        // Ignore
      }
    }
  }

  return {
    runId,
    runDir: path.resolve(runDir),
    source,
    status,
    alive,
    model,
    requestedModel: summary?.requested_model ?? meta.requested_model ?? null,
    cwd,
    originCwd,
    originChatUri,
    originSessionUri,
    originChatId,
    briefFile,
    briefSha256,
    startedEpoch,
    startedAt: meta.started_at ?? null,
    finishedAt: summary ? meta.finished_at ?? 'done' : meta.finished_at ?? null,
    elapsedSeconds,
    lastProgressLine,
    lastProgressKind,
    lastActivitySummary,
    warnings,
    hasCriticalWarning,
    summaryDetail: typeof summary?.detail === 'string' && summary.detail.trim() ? summary.detail.trim() : null,
    conversationId,
    pid,
    childPid,
    lockFile,
    changeCounts,
    briefTitle,
    hasBrief,
    hasResponse: fs.existsSync(responsePath),
    hasChangesJson,
    hasSummary: summary !== null,
    summaryUnreadable: summaryRead.unreadable,
    metaUnreadable: metaRead.unreadable,
    hasCancelMarker,
    finishedEpochMs,
    summaryMtimeMs: summary !== null ? summaryRead.mtimeMs : null,
  };
}

export function listRunsFromDirectories(
  dirs: string[],
  options?: { limit?: number; pidAliveFn?: (pid: number | null | undefined) => boolean; nowMs?: number },
): ParsedRun[] {
  const limit = options?.limit ?? 40;
  const seenDirs = new Set<string>();
  const parsedRuns: ParsedRun[] = [];

  for (const rootDir of dirs) {
    if (!rootDir || !fs.existsSync(rootDir)) {
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const fullDir = path.resolve(rootDir, entry.name);
      const normKey = process.platform === 'win32' ? fullDir.toLowerCase() : fullDir;
      if (seenDirs.has(normKey)) {
        continue;
      }
      seenDirs.add(normKey);
      try {
        const parsed = parseRunDirectory(fullDir, options);
        if (parsed) {
          parsedRuns.push(parsed);
        }
      } catch {
        // Ignore transient directory I/O errors for an individual run directory
      }
    }
  }

  parsedRuns.sort((a, b) => {
    if (b.startedEpoch !== a.startedEpoch) {
      return b.startedEpoch - a.startedEpoch;
    }
    return b.runId.localeCompare(a.runId);
  });

  return parsedRuns.slice(0, limit);
}

export class ProgressTailer {
  private offsets = new Map<string, number>();
  private remainders = new Map<string, string>();

  public readNewRecords(runDir: string, isAlive: boolean): ProgressRecord[] {
    const progPath = path.join(runDir, 'progress.jsonl');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(progPath);
    } catch {
      return [];
    }

    const key = path.resolve(progPath);
    const prevOffset = this.offsets.get(key) ?? 0;
    const truncated = stat.size < prevOffset;
    let offset = truncated ? 0 : prevOffset;
    if (stat.size === offset && (truncated || !this.remainders.get(key))) {
      if (truncated) {
        this.offsets.set(key, 0);
        this.remainders.delete(key);
      }
      return [];
    }

    let chunkText = '';
    if (stat.size > offset) {
      let fd: number | null = null;
      try {
        fd = fs.openSync(progPath, 'r');
        const length = stat.size - offset;
        const buf = Buffer.alloc(length);
        const bytesRead = fs.readSync(fd, buf, 0, length, offset);
        if (truncated) {
          this.remainders.delete(key);
        }
        offset += bytesRead;
        this.offsets.set(key, offset);
        chunkText = buf.subarray(0, bytesRead).toString('utf8');
      } catch {
        // Transient EBUSY/EPERM/EACCES/ENOENT race: keep prior offset/remainder for next tick
        return [];
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore close errors
          }
        }
      }
    } else if (truncated) {
      this.offsets.set(key, 0);
      this.remainders.delete(key);
    }

    const combined = (this.remainders.get(key) ?? '') + chunkText;
    if (!combined) {
      return [];
    }

    const endsWithNewline = combined.endsWith('\n');
    const lines = combined.split(/\r?\n/);
    if (!endsWithNewline && isAlive) {
      this.remainders.set(key, lines.pop() ?? '');
    } else {
      this.remainders.delete(key);
    }

    const out: ProgressRecord[] = [];
    for (const ln of lines) {
      const trimmed = ln.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && typeof obj.kind === 'string') {
          out.push(obj as ProgressRecord);
        }
      } catch {
        // Skip invalid line
      }
    }
    return out;
  }

  public reset(runDir?: string): void {
    if (!runDir) {
      this.offsets.clear();
      this.remainders.clear();
      return;
    }
    const key = path.resolve(runDir, 'progress.jsonl');
    this.offsets.delete(key);
    this.remainders.delete(key);
  }
}
