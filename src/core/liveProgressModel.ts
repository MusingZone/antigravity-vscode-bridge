import * as fs from 'fs';
import * as path from 'path';
import { t } from './l10n';
import {
  formatDuration,
  formatWarningSummary,
  isCriticalWarningCode,
  ParsedRun,
  ProgressRecord,
  RunWarning,
  stripProgressPrefix,
} from './runParser';

export type EventCategory = 'thinking' | 'tools' | 'errors' | 'system';
export type TimelineFilter = 'all' | 'tools' | 'thinking' | 'errors';

export type IconKey =
  | 'play'
  | 'sparkle'
  | 'thought'
  | 'plan'
  | 'file-read'
  | 'file-edit'
  | 'search'
  | 'terminal'
  | 'terminal-ok'
  | 'terminal-err'
  | 'tool'
  | 'agent'
  | 'workflow'
  | 'warning'
  | 'error'
  | 'check'
  | 'pulse';

export interface TimelineItem {
  id: string;
  firstSeq: number;
  lastSeq: number;
  elapsedSeconds: number;
  elapsedLabel: string;
  ts?: string;
  rawKind: string;
  displayKind: string;
  label: string;
  iconKey: IconKey;
  categories: EventCategory[];
  severity: 'normal' | 'info' | 'success' | 'warning' | 'error';
  text: string;
  fullText?: string;
  filePath?: string;
  fileLabel?: string;
  toolName?: string;
  meta?: string;
  count: number;
  dedupeKey: string;
}

export interface HeartbeatSnapshot {
  seq: number;
  elapsedSeconds: number;
  elapsedLabel: string;
  ts?: string;
  steps: number | null;
  toolSteps: number | null;
  tokens: {
    total?: number;
    input?: number;
    output?: number;
    thinking?: number;
    cacheRead?: number;
  } | null;
  activeRaw: string | null;
  activeLabel: string | null;
}

export interface LiveProgressStats {
  steps: number;
  toolCalls: number;
  errors: number;
  warnings: number;
  tokensTotal: number | null;
  tokensInput: number | null;
  tokensOutput: number | null;
  tokensThinking: number | null;
}

export interface LiveProgressViewModel {
  runId: string;
  runDir: string;
  title: string;
  model: string;
  requestedModel: string | null;
  cwd: string;
  originCwd: string;
  status: string;
  statusLabel: string;
  alive: boolean;
  startedEpoch: number;
  elapsedSeconds: number;
  elapsedLabel: string;
  hasBrief: boolean;
  hasResponse: boolean;
  hasChanges: boolean;
  canCancel: boolean;
  changeCounts: { added: number; modified: number; deleted: number; total: number } | null;
  warnings: RunWarning[];
  hasCriticalWarning: boolean;
  stats: LiveProgressStats;
  heartbeat: HeartbeatSnapshot | null;
  currentActivity: string | null;
  items: TimelineItem[];
  totalRawRecords: number;
}

export interface LiveProgressAccumulator {
  items: TimelineItem[];
  heartbeat: HeartbeatSnapshot | null;
  lastNonHeartbeatActivity: string | null;
  lastNonHeartbeatSeq: number;
  maxStepIndex: number;
  seenToolCalls: number;
  errorCount: number;
  warningCount: number;
  tokensTotal: number | null;
  tokensInput: number | null;
  tokensOutput: number | null;
  tokensThinking: number | null;
  totalRawRecords: number;
  doneChanges: { added: number; modified: number; deleted: number; total: number } | null;
  doneStatus: string | null;
  doneDurationSeconds: number | null;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatCompactModelLabel(modelSlug: string): string {
  const trimmed = (modelSlug || '').trim();
  if (!trimmed) {
    return 'unknown';
  }
  return trimmed.replace(/^gemini-[0-9.]+-/i, '');
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) {
    return '0';
  }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(tokens));
}

export function formatRunStatusLabel(status: string, alive: boolean): string {
  if (alive) {
    return t('Running');
  }
  switch (status) {
    case 'ok':
      return t('Done');
    case 'ok_with_warning':
      return t('Done · warnings');
    case 'cancelled':
      return t('Cancelled');
    case 'timeout':
      return t('Timed out');
    case 'error':
      return t('Failed');
    case 'stream_error':
      return t('Stream error');
    case 'no_output':
      return t('No output');
    case 'network_error':
      return t('Network error');
    case 'auth_required':
      return t('Auth required');
    case 'blocked':
      return t('Blocked');
    case 'xhigh_rejected':
      return t('Effort rejected');
    case 'unsupported_slash_command':
      return t('Unsupported command');
    case 'stopped_without_summary':
      return t('Stopped');
    case 'finalizing':
      return t('Finalizing');
    default:
      return status || t('Unknown');
  }
}

export function translateActiveLabel(rawActive: string | null | undefined): string | null {
  if (!rawActive) {
    return null;
  }
  const s = rawActive.trim();
  if (!s) {
    return null;
  }
  if (s === 'thinking/responding') {
    return t('Thinking / responding');
  }
  if (s === 'subagent') {
    return t('Running subagent');
  }
  if (s === 'run_command') {
    return t('Running command');
  }
  if (s === 'run_workflow') {
    return t('Running workflow');
  }
  if (/^(read_file|view_file|view_file_outline|view_code_item)$/i.test(s)) {
    return t('Reading ({0})', s);
  }
  if (/^(write_file|edit_file|replace_file_content|multi_replace_file_content|create_file)$/i.test(s)) {
    return t('Editing ({0})', s);
  }
  return s;
}

const READ_FILE_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read_resource',
  'read_notebook',
]);

const SEARCH_TOOLS = new Set([
  'grep_search',
  'find_by_name',
  'list_dir',
  'search_web',
  'list_resources',
  'glob',
  'ripgrep',
]);

const FILE_PATH_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'fs/write_text_file',
  'fs/read_text_file',
]);

const LIKELY_FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|md|markdown|json|jsonl|yml|yaml|toml|ini|cfg|conf|css|scss|less|html|htm|svg|xml|txt|log|diff|patch|sh|bash|ps1|psm1|psd1|bat|cmd|rs|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sql|vue|svelte|csv)$/i;

export function looksLikeFileTarget(raw: string | undefined | null, toolName?: string): boolean {
  if (!raw || typeof raw !== 'string') {
    return false;
  }
  const s = raw.trim();
  if (!s || s.length > 300) {
    return false;
  }
  if (/^(https?:\/\/|mailto:|to=)/i.test(s)) {
    return false;
  }
  // Ignore grep/regex queries that start with regex symbols or contain spaces without path separators
  if (toolName && SEARCH_TOOLS.has(toolName.toLowerCase())) {
    if (!/[\\/]/.test(s) && !LIKELY_FILE_EXT_RE.test(s)) {
      return false;
    }
    if (/[*?|()[\]{}^$]/.test(s)) {
      return false;
    }
  }
  if (toolName && FILE_PATH_TOOLS.has(toolName.toLowerCase())) {
    return true;
  }
  if (/^[A-Za-z]:[\\/]/.test(s)) {
    return true;
  }
  if ((s.includes('/') || s.includes('\\')) && !/\s{2,}/.test(s) && !/[*?|()[\]{}]/.test(s)) {
    return true;
  }
  if (LIKELY_FILE_EXT_RE.test(s) && !/\s/.test(s)) {
    return true;
  }
  return false;
}

/**
 * Resolves a file target from `progress.jsonl` against the run's `cwd`.
 * Also handles wrapper-truncated 140-char paths gracefully when a unique prefix match exists on disk.
 */
export function resolveProgressFilePath(
  rawTarget: string,
  cwd: string,
  existsFn: (p: string) => boolean = fs.existsSync,
): string | null {
  const cleaned = (rawTarget || '').trim().replace(/^["'`]|["'`]$/g, '');
  if (!cleaned) {
    return null;
  }
  const candidates: string[] = [];
  if (path.isAbsolute(cleaned)) {
    candidates.push(path.normalize(cleaned));
  } else if (cwd) {
    candidates.push(path.resolve(cwd, cleaned));
  } else {
    candidates.push(path.resolve(cleaned));
  }

  for (const cand of candidates) {
    if (existsFn(cand)) {
      return cand;
    }
  }

  // Wrapper truncates `_format_tool_target` at 140 chars (e.g. `...\SKILL.m`).
  // If parent directory exists and a unique file starts with the truncated basename, resolve it.
  if (cleaned.length >= 135) {
    const primary = candidates[0];
    const dir = path.dirname(primary);
    const prefix = path.basename(primary).toLowerCase();
    try {
      if (prefix && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        const matches = fs
          .readdirSync(dir)
          .filter(name => name.toLowerCase().startsWith(prefix));
        if (matches.length === 1) {
          const recovered = path.join(dir, matches[0]);
          if (existsFn(recovered)) {
            return recovered;
          }
        }
      }
    } catch {
      // Ignore directory read errors
    }
  }

  return candidates[0] ?? null;
}

function shortenDisplayPath(raw: string): string {
  const norm = raw.replace(/\\/g, '/');
  if (norm.length <= 72) {
    return raw;
  }
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 3) {
    return raw;
  }
  return `…/${parts.slice(-3).join('/')}`;
}

function basenameOfTarget(raw: string): string {
  const cleaned = raw.trim().replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

function parseHeartbeatRecord(rec: ProgressRecord): HeartbeatSnapshot {
  const elapsedSeconds = typeof rec.elapsed_s === 'number' && Number.isFinite(rec.elapsed_s) ? rec.elapsed_s : 0;
  const steps = typeof rec.steps === 'number' && Number.isFinite(rec.steps) ? rec.steps : null;
  const toolSteps = typeof rec.tool_steps === 'number' && Number.isFinite(rec.tool_steps) ? rec.tool_steps : null;
  const rawTokens = rec.tokens && typeof rec.tokens === 'object' ? rec.tokens : null;
  const tokens = rawTokens
    ? {
        total: typeof rawTokens.total_tokens === 'number' ? rawTokens.total_tokens : undefined,
        input: typeof rawTokens.input_tokens === 'number' ? rawTokens.input_tokens : undefined,
        output: typeof rawTokens.output_tokens === 'number' ? rawTokens.output_tokens : undefined,
        thinking: typeof rawTokens.thinking_tokens === 'number' ? rawTokens.thinking_tokens : undefined,
        cacheRead:
          typeof (rawTokens as { cache_read_tokens?: unknown }).cache_read_tokens === 'number'
            ? ((rawTokens as { cache_read_tokens: number }).cache_read_tokens)
            : undefined,
      }
    : null;
  const activeRaw = typeof rec.active === 'string' && rec.active.trim() ? rec.active.trim() : null;
  return {
    seq: typeof rec.seq === 'number' ? rec.seq : 0,
    elapsedSeconds,
    elapsedLabel: formatDuration(elapsedSeconds),
    ts: rec.ts,
    steps,
    toolSteps,
    tokens,
    activeRaw,
    activeLabel: translateActiveLabel(activeRaw),
  };
}

export function classifyProgressRecord(rec: ProgressRecord): TimelineItem | null {
  if (!rec || typeof rec.kind !== 'string') {
    return null;
  }
  if (rec.kind === 'heartbeat') {
    return null;
  }

  const seq = typeof rec.seq === 'number' ? rec.seq : 0;
  const elapsedSeconds = typeof rec.elapsed_s === 'number' && Number.isFinite(rec.elapsed_s) ? rec.elapsed_s : 0;
  const elapsedLabel = formatDuration(elapsedSeconds);
  const body = stripProgressPrefix(rec.line || '');
  const toolName = typeof rec.tool === 'string' ? rec.tool : undefined;
  const targetStr =
    typeof rec.file === 'string' && rec.file.trim()
      ? rec.file.trim()
      : typeof rec.target === 'string' && rec.target.trim()
        ? rec.target.trim()
        : undefined;

  const base = {
    id: `seq-${seq}`,
    firstSeq: seq,
    lastSeq: seq,
    elapsedSeconds,
    elapsedLabel,
    ts: rec.ts,
    rawKind: rec.kind,
    count: 1,
  };

  switch (rec.kind) {
    case 'start': {
      const modelPart = typeof rec.model === 'string' ? rec.model : '';
      const text = modelPart ? t('Started · model {0}', modelPart) : body || t('Started');
      return {
        ...base,
        displayKind: 'start',
        label: t('Start'),
        iconKey: 'play',
        categories: ['system'],
        severity: 'info',
        text,
        dedupeKey: `start|${text}`,
      };
    }

    case 'init': {
      const modelPart = typeof rec.model === 'string' ? rec.model : 'unknown';
      const modePart = typeof rec.permission_mode === 'string' ? t(' · mode {0}', rec.permission_mode) : '';
      const text = t('Session initialized · {0}{1}', modelPart, modePart);
      return {
        ...base,
        displayKind: 'init',
        label: t('Init'),
        iconKey: 'sparkle',
        categories: ['system'],
        severity: 'info',
        text,
        dedupeKey: `init|${text}`,
      };
    }

    case 'thought': {
      const text = (typeof rec.text === 'string' && rec.text.trim()) || body.replace(/^thought:\s*/i, '') || t('Thinking');
      const fullText = typeof rec.full_text === 'string' && rec.full_text.trim() !== text ? rec.full_text.trim() : undefined;
      return {
        ...base,
        displayKind: 'thought',
        label: t('Thinking'),
        iconKey: 'thought',
        categories: ['thinking'],
        severity: 'normal',
        text,
        fullText,
        dedupeKey: `thought|${text}`,
      };
    }

    case 'plan': {
      const text = (typeof rec.text === 'string' && rec.text.trim()) || body.replace(/^plan:\s*/i, '') || t('Updating plan');
      return {
        ...base,
        displayKind: 'plan',
        label: t('Plan'),
        iconKey: 'plan',
        categories: ['thinking'],
        severity: 'info',
        text,
        dedupeKey: `plan|${text}`,
      };
    }

    case 'says': {
      const text = (typeof rec.text === 'string' && rec.text.trim()) || body.replace(/^says:\s*/i, '').trim() || body;
      const rawFull = typeof rec.full_text === 'string' ? rec.full_text.trim() : '';
      const fullText = rawFull && rawFull.length > text.length + 10 ? rawFull : undefined;
      const isPlanLike = /^(?:plan\b|计划[:：\s])/i.test(text);
      return {
        ...base,
        displayKind: isPlanLike ? 'plan' : 'says',
        label: isPlanLike ? t('Plan') : t('Thinking'),
        iconKey: isPlanLike ? 'plan' : 'thought',
        categories: ['thinking'],
        severity: 'normal',
        text,
        fullText,
        dedupeKey: `${isPlanLike ? 'plan' : 'says'}|${text}`,
      };
    }

    case 'file_write': {
      const fileTarget = targetStr;
      const toolLabel = toolName || 'write_file';
      const text = fileTarget ? `${toolLabel}` : body.replace(/^tool\s+/i, '');
      return {
        ...base,
        displayKind: 'file_write',
        label: t('Edit'),
        iconKey: 'file-edit',
        categories: ['tools'],
        severity: 'info',
        text,
        toolName: toolLabel,
        filePath: fileTarget,
        fileLabel: fileTarget ? shortenDisplayPath(fileTarget) : undefined,
        dedupeKey: `file_write|${toolLabel}|${fileTarget || text}`,
      };
    }

    case 'tool': {
      const tLow = (toolName || '').toLowerCase();
      const isRead = READ_FILE_TOOLS.has(tLow);
      const isSearch = SEARCH_TOOLS.has(tLow);
      const isPlan = tLow.includes('plan') || /^Plan\s*\(\d+\/\d+\)/i.test(body);
      const isFileLink = looksLikeFileTarget(targetStr, toolName);

      let displayKind = 'tool';
      let label = t('Tool');
      let iconKey: IconKey = 'tool';
      let categories: EventCategory[] = ['tools'];

      if (isRead) {
        displayKind = 'read_file';
        label = t('Read');
        iconKey = 'file-read';
      } else if (isPlan) {
        displayKind = 'plan';
        label = t('Plan');
        iconKey = 'plan';
        categories = ['thinking', 'tools'];
      } else if (isSearch) {
        displayKind = 'search';
        label = t('Search');
        iconKey = 'search';
      }

      const text = isFileLink
        ? toolName || displayKind
        : targetStr
          ? `${toolName || 'tool'} ${targetStr}`
          : body.replace(/^tool\s+/i, '') || toolName || 'tool';

      return {
        ...base,
        displayKind,
        label,
        iconKey,
        categories,
        severity: 'normal',
        text,
        toolName,
        filePath: isFileLink ? targetStr : undefined,
        fileLabel: isFileLink && targetStr ? shortenDisplayPath(targetStr) : undefined,
        dedupeKey: `${displayKind}|${toolName || ''}|${targetStr || text}`,
      };
    }

    case 'tool_done': {
      const text = body.replace(/^tool\s+/i, '') || t('{0} done', toolName || 'tool');
      return {
        ...base,
        displayKind: 'tool_done',
        label: t('Tool'),
        iconKey: 'tool',
        categories: ['tools'],
        severity: 'normal',
        text,
        toolName,
        dedupeKey: `tool_done|${toolName || ''}|${text}`,
      };
    }

    case 'cmd_start': {
      const cmd = (typeof rec.cmd === 'string' && rec.cmd.trim()) || body.replace(/^cmd\s+start:\s*/i, '');
      return {
        ...base,
        displayKind: 'cmd_start',
        label: t('Command'),
        iconKey: 'terminal',
        categories: ['tools'],
        severity: 'normal',
        text: cmd,
        toolName: toolName || 'run_command',
        dedupeKey: `cmd_start|${cmd}`,
      };
    }

    case 'cmd_done': {
      const cmd = (typeof rec.cmd === 'string' && rec.cmd.trim()) || body.replace(/^cmd\s+ok[^:]*:\s*/i, '');
      const exitStr = typeof rec.exit === 'number' ? `exit ${rec.exit}` : 'done';
      const durStr = typeof rec.duration_s === 'number' ? `${rec.duration_s.toFixed(1)}s` : '';
      const meta = [exitStr, durStr].filter(Boolean).join(' · ');
      const outputTail = typeof rec.output_tail === 'string' && rec.output_tail.trim() ? rec.output_tail.trim() : undefined;
      return {
        ...base,
        displayKind: 'cmd_done',
        label: t('Command'),
        iconKey: 'terminal-ok',
        categories: ['tools'],
        severity: 'success',
        text: cmd,
        fullText: outputTail,
        toolName: toolName || 'run_command',
        meta,
        dedupeKey: `cmd_done|${cmd}|${meta}`,
      };
    }

    case 'cmd_failed': {
      const cmd = (typeof rec.cmd === 'string' && rec.cmd.trim()) || body.replace(/^cmd\s+FAILED[^:]*:\s*/i, '');
      const exitStr = typeof rec.exit === 'number' ? `exit ${rec.exit}` : 'failed';
      const durStr = typeof rec.duration_s === 'number' ? `${rec.duration_s.toFixed(1)}s` : '';
      const meta = [exitStr, durStr].filter(Boolean).join(' · ');
      const outputTail = typeof rec.output_tail === 'string' && rec.output_tail.trim() ? rec.output_tail.trim() : undefined;
      return {
        ...base,
        displayKind: 'cmd_failed',
        label: t('Error'),
        iconKey: 'terminal-err',
        categories: ['errors', 'tools'],
        severity: 'error',
        text: t('Command failed: {0}', cmd),
        fullText: outputTail,
        toolName: toolName || 'run_command',
        meta,
        dedupeKey: `cmd_failed|${cmd}|${meta}`,
      };
    }

    case 'step_error': {
      const text = body.replace(/^step\s+error:\s*/i, '') || body || t('Step error');
      return {
        ...base,
        displayKind: 'error',
        label: t('Error'),
        iconKey: 'error',
        categories: ['errors'],
        severity: 'error',
        text,
        dedupeKey: `step_error|${text}`,
      };
    }

    case 'warning': {
      const code = typeof rec.code === 'string' ? rec.code : '';
      const detail = body.replace(/^warning\s+/i, '');
      const isCrit = code ? isCriticalWarningCode(code) : false;
      return {
        ...base,
        displayKind: 'warning',
        label: isCrit ? t('Critical') : t('Warning'),
        iconKey: 'warning',
        categories: ['errors'],
        severity: isCrit ? 'error' : 'warning',
        text: detail || code || t('Warning'),
        meta: code || undefined,
        dedupeKey: `warning|${code}|${detail}`,
      };
    }

    case 'subagent_start':
    case 'subagent_finish': {
      const isStart = rec.kind === 'subagent_start';
      const text = body.replace(/^subagent\s+(?:start|done):\s*/i, '');
      return {
        ...base,
        displayKind: rec.kind,
        label: isStart ? t('Subagent') : t('Subagent done'),
        iconKey: 'agent',
        categories: ['tools'],
        severity: isStart ? 'info' : 'success',
        text: text || (isStart ? t('Starting subagent') : t('Subagent finished')),
        dedupeKey: `${rec.kind}|${text}`,
      };
    }

    case 'swarm_starting':
    case 'swarm_start':
    case 'swarm_finish':
    case 'swarm_status':
    case 'swarm': {
      return {
        ...base,
        displayKind: 'swarm',
        label: t('Swarm'),
        iconKey: 'agent',
        categories: ['tools'],
        severity: 'info',
        text: body || 'swarm',
        dedupeKey: `swarm|${rec.kind}|${body}`,
      };
    }

    case 'workflow_start':
    case 'workflow_finish': {
      return {
        ...base,
        displayKind: rec.kind,
        label: t('Workflow'),
        iconKey: 'workflow',
        categories: ['tools'],
        severity: rec.kind === 'workflow_finish' ? 'success' : 'info',
        text: body || 'workflow',
        dedupeKey: `${rec.kind}|${body}`,
      };
    }

    case 'command_result': {
      const cmdName = typeof rec.command === 'string' ? `/${rec.command}` : '';
      return {
        ...base,
        displayKind: 'command_result',
        label: t('Slash cmd'),
        iconKey: 'tool',
        categories: ['tools'],
        severity: 'info',
        text: cmdName ? t('Finished {0}', cmdName) : body,
        dedupeKey: `command_result|${cmdName}|${body}`,
      };
    }

    case 'done': {
      const st = typeof rec.status === 'string' ? rec.status : 'ok';
      const isErr = !st.startsWith('ok');
      const dur = typeof rec.duration_s === 'number' ? `${rec.duration_s.toFixed(1)}s` : '';
      const tools = typeof rec.tool_steps === 'number' ? t('{0} tools', rec.tool_steps) : '';
      const statusLabel = formatRunStatusLabel(st, false);
      const meta = [dur, tools].filter(Boolean).join(' · ');
      return {
        ...base,
        displayKind: 'done',
        label: isErr ? t('Error') : t('Done'),
        iconKey: isErr ? 'error' : 'check',
        categories: isErr ? ['errors', 'system'] : ['system'],
        severity: isErr ? 'error' : st === 'ok_with_warning' ? 'warning' : 'success',
        text: `${statusLabel}${body ? ` · ${body.replace(/^done\s*/i, '')}` : ''}`,
        meta: meta || undefined,
        dedupeKey: `done|${st}|${meta}`,
      };
    }

    default: {
      return {
        ...base,
        displayKind: rec.kind,
        label: t('Event'),
        iconKey: 'pulse',
        categories: ['system'],
        severity: 'normal',
        text: body || rec.kind,
        dedupeKey: `${rec.kind}|${body}`,
      };
    }
  }
}

export function createLiveProgressAccumulator(): LiveProgressAccumulator {
  return {
    items: [],
    heartbeat: null,
    lastNonHeartbeatActivity: null,
    lastNonHeartbeatSeq: 0,
    maxStepIndex: 0,
    seenToolCalls: 0,
    errorCount: 0,
    warningCount: 0,
    tokensTotal: null,
    tokensInput: null,
    tokensOutput: null,
    tokensThinking: null,
    totalRawRecords: 0,
    doneChanges: null,
    doneStatus: null,
    doneDurationSeconds: null,
  };
}

function summarizeRecordForActivity(rec: ProgressRecord): string | null {
  if (!rec || !rec.kind || rec.kind === 'heartbeat' || rec.kind === 'start' || rec.kind === 'init') {
    return null;
  }
  const tool = typeof rec.tool === 'string' ? rec.tool.trim() : '';
  const target =
    typeof rec.file === 'string' && rec.file.trim()
      ? rec.file.trim()
      : typeof rec.target === 'string' && rec.target.trim()
        ? rec.target.trim()
        : '';

  switch (rec.kind) {
    case 'file_write':
    case 'tool': {
      if (tool && target) {
        const shortTarg = looksLikeFileTarget(target, tool) ? basenameOfTarget(target) : target;
        return `${tool} ${shortTarg}`;
      }
      if (tool) {
        return tool;
      }
      return stripProgressPrefix(rec.line || '').replace(/^tool\s+/i, '') || null;
    }
    case 'cmd_start': {
      const cmd = (typeof rec.cmd === 'string' && rec.cmd.trim()) || stripProgressPrefix(rec.line || '').replace(/^cmd\s+start:\s*/i, '');
      return cmd ? `cmd: ${cmd}` : 'run_command';
    }
    case 'cmd_done': {
      const cmd = (typeof rec.cmd === 'string' && rec.cmd.trim()) || '';
      return cmd ? `cmd ok: ${cmd}` : 'cmd ok';
    }
    case 'cmd_failed': {
      const cmd = (typeof rec.cmd === 'string' && rec.cmd.trim()) || '';
      return cmd ? `cmd fail: ${cmd}` : 'cmd failed';
    }
    case 'says': {
      const txt = (typeof rec.text === 'string' && rec.text.trim()) || stripProgressPrefix(rec.line || '').replace(/^says:\s*/i, '');
      return txt || t('Thinking');
    }
    case 'thought':
      return t('Thinking');
    case 'plan':
      return t('Updating plan');
    case 'subagent_start':
      return 'subagent';
    case 'workflow_start':
      return 'workflow';
    case 'swarm_starting':
    case 'swarm_start':
      return typeof rec.worker === 'string' && rec.worker ? `swarm ${rec.worker}` : 'swarm';
    case 'step_error':
      return t('Step error');
    case 'warning':
      return typeof rec.code === 'string' ? rec.code : 'warning';
    case 'done':
      return null;
    default:
      return null;
  }
}

export interface IngestDelta {
  addedItems: TimelineItem[];
  updatedLastItem: TimelineItem | null;
  heartbeatChanged: boolean;
}

export function ingestProgressRecords(
  acc: LiveProgressAccumulator,
  records: readonly ProgressRecord[],
): IngestDelta {
  const preBatchLast = acc.items.length > 0 ? acc.items[acc.items.length - 1] : null;
  const addedItems: TimelineItem[] = [];
  let updatedLastItem: TimelineItem | null = null;
  let heartbeatChanged = false;

  for (const rec of records) {
    if (!rec || typeof rec.kind !== 'string') {
      continue;
    }
    acc.totalRawRecords += 1;

    if (typeof rec.step_index === 'number' && Number.isFinite(rec.step_index)) {
      if (rec.step_index > acc.maxStepIndex) {
        acc.maxStepIndex = rec.step_index;
      }
    }

    if (rec.kind === 'heartbeat') {
      const hb = parseHeartbeatRecord(rec);
      acc.heartbeat = hb;
      heartbeatChanged = true;
      if (hb.steps !== null && hb.steps > acc.maxStepIndex) {
        acc.maxStepIndex = hb.steps;
      }
      if (hb.toolSteps !== null && hb.toolSteps > acc.seenToolCalls) {
        acc.seenToolCalls = hb.toolSteps;
      }
      if (hb.tokens) {
        if (typeof hb.tokens.total === 'number') {
          acc.tokensTotal = hb.tokens.total;
        }
        if (typeof hb.tokens.input === 'number') {
          acc.tokensInput = hb.tokens.input;
        }
        if (typeof hb.tokens.output === 'number') {
          acc.tokensOutput = hb.tokens.output;
        }
        if (typeof hb.tokens.thinking === 'number') {
          acc.tokensThinking = hb.tokens.thinking;
        }
      }
      continue;
    }

    if (
      rec.kind === 'tool' ||
      rec.kind === 'file_write' ||
      rec.kind === 'cmd_done' ||
      rec.kind === 'cmd_failed' ||
      rec.kind === 'workflow_finish'
    ) {
      acc.seenToolCalls += 1;
    }
    if (rec.kind === 'cmd_failed' || rec.kind === 'step_error') {
      acc.errorCount += 1;
    }
    if (rec.kind === 'warning') {
      acc.warningCount += 1;
    }
    if (rec.kind === 'done') {
      if (typeof rec.tool_steps === 'number' && rec.tool_steps > acc.seenToolCalls) {
        acc.seenToolCalls = rec.tool_steps;
      }
      if (typeof rec.status === 'string') {
        acc.doneStatus = rec.status;
      }
      if (typeof rec.duration_s === 'number') {
        acc.doneDurationSeconds = rec.duration_s;
      }
      const ch = rec.changes as { added?: number; modified?: number; deleted?: number; total?: number } | undefined;
      if (ch && typeof ch === 'object' && typeof ch.total === 'number') {
        acc.doneChanges = {
          added: ch.added ?? 0,
          modified: ch.modified ?? 0,
          deleted: ch.deleted ?? 0,
          total: ch.total,
        };
      }
    }

    const act = summarizeRecordForActivity(rec);
    if (act) {
      acc.lastNonHeartbeatActivity = act;
      acc.lastNonHeartbeatSeq = typeof rec.seq === 'number' ? rec.seq : acc.totalRawRecords;
    }

    const item = classifyProgressRecord(rec);
    if (!item) {
      continue;
    }

    const prev = acc.items.length > 0 ? acc.items[acc.items.length - 1] : null;
    if (prev && prev.dedupeKey === item.dedupeKey) {
      prev.count += 1;
      prev.lastSeq = item.lastSeq;
      prev.elapsedSeconds = item.elapsedSeconds;
      prev.elapsedLabel = item.elapsedLabel;
      if (item.ts) {
        prev.ts = item.ts;
      }
      if (prev === preBatchLast) {
        updatedLastItem = { ...prev };
      }
    } else {
      acc.items.push(item);
      addedItems.push(item);
    }
  }

  return { addedItems, updatedLastItem, heartbeatChanged };
}

export function resolveCurrentActivity(acc: LiveProgressAccumulator): string | null {
  if (
    acc.heartbeat &&
    acc.heartbeat.activeRaw &&
    acc.heartbeat.seq >= acc.lastNonHeartbeatSeq
  ) {
    return acc.heartbeat.activeLabel || acc.heartbeat.activeRaw;
  }
  return acc.lastNonHeartbeatActivity || acc.heartbeat?.activeLabel || null;
}

export function snapshotLiveProgressViewModel(
  run: ParsedRun,
  acc: LiveProgressAccumulator,
  options?: {
    canCancel?: boolean;
    liveChangeCounts?: { added: number; modified: number; deleted: number; total: number } | null;
  },
): LiveProgressViewModel {
  const effectiveChanges = options?.liveChangeCounts ?? run.changeCounts ?? acc.doneChanges;
  const effectiveStatus = run.alive ? 'running' : run.status || acc.doneStatus || 'unknown';
  const elapsedSeconds = run.alive
    ? run.elapsedSeconds
    : run.elapsedSeconds > 0
      ? run.elapsedSeconds
      : acc.doneDurationSeconds ?? 0;

  return {
    runId: run.runId,
    runDir: run.runDir,
    title: run.briefTitle || run.runId,
    model: run.model,
    requestedModel: run.requestedModel,
    cwd: run.cwd,
    originCwd: run.originCwd,
    status: effectiveStatus,
    statusLabel: formatRunStatusLabel(effectiveStatus, run.alive),
    alive: run.alive,
    startedEpoch: run.startedEpoch,
    elapsedSeconds,
    elapsedLabel: formatDuration(elapsedSeconds),
    hasBrief: run.hasBrief,
    hasResponse: run.hasResponse,
    hasChanges: Boolean((effectiveChanges && effectiveChanges.total > 0) || run.hasChangesJson),
    canCancel: Boolean(run.alive && options?.canCancel),
    changeCounts: effectiveChanges,
    warnings: run.warnings,
    hasCriticalWarning: run.hasCriticalWarning,
    stats: {
      steps: Math.max(acc.maxStepIndex, acc.heartbeat?.steps ?? 0),
      toolCalls: Math.max(acc.seenToolCalls, acc.heartbeat?.toolSteps ?? 0),
      errors: acc.errorCount,
      warnings: Math.max(acc.warningCount, run.warnings.length),
      tokensTotal: acc.tokensTotal,
      tokensInput: acc.tokensInput,
      tokensOutput: acc.tokensOutput,
      tokensThinking: acc.tokensThinking,
    },
    heartbeat: acc.heartbeat,
    currentActivity: run.alive ? resolveCurrentActivity(acc) : null,
    items: acc.items,
    totalRawRecords: acc.totalRawRecords,
  };
}

export interface LiveProgressMetaPayload {
  runId: string;
  runDir: string;
  title: string;
  model: string;
  requestedModel: string | null;
  cwd: string;
  originCwd: string;
  status: string;
  statusLabel: string;
  alive: boolean;
  startedEpoch: number;
  elapsedSeconds: number;
  elapsedLabel: string;
  hasBrief: boolean;
  hasResponse: boolean;
  hasChanges: boolean;
  canCancel: boolean;
  changeCounts: { added: number; modified: number; deleted: number; total: number } | null;
  warnings: Array<{ code: string; summary: string }>;
  hasCriticalWarning: boolean;
  stats: LiveProgressStats & {
    tokensTotalLabel: string | null;
    tokensInputLabel: string | null;
    tokensOutputLabel: string | null;
    tokensThinkingLabel: string | null;
  };
  heartbeat: (HeartbeatSnapshot & { tokensTotalLabel: string | null }) | null;
  currentActivity: string | null;
  totalRawRecords: number;
}

/**
 * Extracts the webview-ready header/metadata payload from a `LiveProgressViewModel`,
 * formatting warning summaries and token labels while omitting `items` so delta updates
 * remain O(1) instead of re-serializing the full timeline array.
 */
export function extractLiveProgressMetaPayload(vm: LiveProgressViewModel): LiveProgressMetaPayload {
  return {
    runId: vm.runId,
    runDir: vm.runDir,
    title: vm.title,
    model: vm.model,
    requestedModel: vm.requestedModel,
    cwd: vm.cwd,
    originCwd: vm.originCwd,
    status: vm.status,
    statusLabel: vm.statusLabel,
    alive: vm.alive,
    startedEpoch: vm.startedEpoch,
    elapsedSeconds: vm.elapsedSeconds,
    elapsedLabel: vm.elapsedLabel,
    hasBrief: vm.hasBrief,
    hasResponse: vm.hasResponse,
    hasChanges: vm.hasChanges,
    canCancel: vm.canCancel,
    changeCounts: vm.changeCounts,
    warnings: vm.warnings.map(w => ({
      code: w.code,
      summary: formatWarningSummary(w),
    })),
    hasCriticalWarning: vm.hasCriticalWarning,
    stats: {
      ...vm.stats,
      tokensTotalLabel: vm.stats.tokensTotal !== null ? formatTokenCount(vm.stats.tokensTotal) : null,
      tokensInputLabel: vm.stats.tokensInput !== null ? formatTokenCount(vm.stats.tokensInput) : null,
      tokensOutputLabel: vm.stats.tokensOutput !== null ? formatTokenCount(vm.stats.tokensOutput) : null,
      tokensThinkingLabel: vm.stats.tokensThinking !== null ? formatTokenCount(vm.stats.tokensThinking) : null,
    },
    heartbeat: vm.heartbeat
      ? {
          ...vm.heartbeat,
          tokensTotalLabel:
            typeof vm.heartbeat.tokens?.total === 'number'
              ? formatTokenCount(vm.heartbeat.tokens.total)
              : null,
        }
      : null,
    currentActivity: vm.currentActivity,
    totalRawRecords: vm.totalRawRecords,
  };
}

export function buildLiveProgressViewModel(
  run: ParsedRun,
  records: readonly ProgressRecord[],
  options?: {
    canCancel?: boolean;
    liveChangeCounts?: { added: number; modified: number; deleted: number; total: number } | null;
  },
): LiveProgressViewModel {
  const acc = createLiveProgressAccumulator();
  ingestProgressRecords(acc, records);
  return snapshotLiveProgressViewModel(run, acc, options);
}

export function filterTimelineItems(items: readonly TimelineItem[], filter: TimelineFilter): TimelineItem[] {
  if (filter === 'all') {
    return [...items];
  }
  return items.filter(item => item.categories.includes(filter));
}

/**
 * Extracts a concise current activity string from progress records (for the VS Code status bar).
 * Prefers the latest concrete tool/file/command action; falls back to heartbeat `active` when newer.
 */
export function extractCurrentActivityFromRecords(records: readonly ProgressRecord[]): string | null {
  let latestConcrete: { seq: number; text: string } | null = null;
  let latestHeartbeat: { seq: number; active: string } | null = null;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const seq = typeof rec.seq === 'number' ? rec.seq : i + 1;
    if (rec.kind === 'heartbeat') {
      if (typeof rec.active === 'string' && rec.active.trim()) {
        latestHeartbeat = { seq, active: rec.active.trim() };
      }
      continue;
    }
    const summary = summarizeRecordForActivity(rec);
    if (summary) {
      latestConcrete = { seq, text: summary };
    }
  }

  if (latestHeartbeat && (!latestConcrete || latestHeartbeat.seq > latestConcrete.seq)) {
    return translateActiveLabel(latestHeartbeat.active) || latestHeartbeat.active;
  }
  return latestConcrete?.text ?? null;
}

/**
 * Formats the VS Code status bar text for a running Antigravity run, e.g.:
 * `$(sync~spin) AGY 12:01 · read_file commands.mjs`
 */
export function formatStatusBarRunningText(
  run: Pick<ParsedRun, 'elapsedSeconds' | 'briefTitle' | 'model' | 'lastActivitySummary' | 'lastProgressLine'>,
  maxActivityLen = 36,
): string {
  const clock = formatDuration(run.elapsedSeconds);
  const rawActivity =
    (run.lastActivitySummary || '').trim() ||
    (run.briefTitle || '').trim() ||
    formatCompactModelLabel(run.model);
  const clean = rawActivity.replace(/\s+/g, ' ').trim();
  const clipped = clean.length > maxActivityLen ? `${clean.slice(0, maxActivityLen - 1).trimEnd()}…` : clean;
  return clipped ? `$(sync~spin) AGY ${clock} · ${clipped}` : `$(sync~spin) AGY ${clock}`;
}
