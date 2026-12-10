import { t } from './l10n';
import { formatCompactModelLabel } from './liveProgressModel';
import {
  CRITICAL_WARNING_CODES,
  formatDuration,
  ParsedRun,
  RunWarning,
} from './runParser';
import { isRunOwnedByWorkspace, NormalizePathOptions } from './workspaceOwnership';

export type RunFinishSeverity = 'silent' | 'warning' | 'error';

export type OnRunFinishedNotificationMode = 'problems' | 'always' | 'never';

export interface RunFinishClassification {
  severity: RunFinishSeverity;
  reason: string;
  actionableWarningCodes: string[];
  isCancelled: boolean;
}

export type RunFinishNotificationPlan =
  | {
      kind: 'none';
      classification: RunFinishClassification;
    }
  | {
      kind: 'statusBar';
      text: string;
      timeoutMs: number;
      classification: RunFinishClassification;
    }
  | {
      kind: 'toast';
      level: 'info' | 'warning' | 'error';
      message: string;
      actions: string[];
      classification: RunFinishClassification;
    };

export const SILENT_FINISH_STATUS_BAR_TIMEOUT_MS = 8000;
export const DEFAULT_NOTIFICATION_TITLE_MAX_LEN = 40;

/**
 * Explicit allowlist of actionable warning codes from `agy_run.py` that warrant a user toast
 * when a run finishes with `ok` / `ok_with_warning`.
 *
 * Aligned 1:1 with `CRITICAL_WARNING_CODES` in `src/core/runParser.ts`:
 * - `MODEL_DOWNGRADE`: requested model (e.g. xhigh) was rejected and retried on fallback model.
 * - `MODEL_DOWNGRADE_ACTIVE`: auto-model stayed on fallback model due to recent xhigh rejection.
 * - `MODEL_SELECTION_MISMATCH`: CLI reported a different model than requested.
 * - `CLIENT_MODEL_UNREPORTED`: CLI did not report which model was actually selected.
 * - `PERMISSION_MODE_MISMATCH`: CLI reported a permission mode other than `always-proceed`.
 * - `PERMISSION_MODE_UNREPORTED`: CLI did not confirm its permission mode.
 * - `SWARM_ISOLATED_WORKSPACE_KILLED`: swarm worker(s) using isolated `share`/`branch` workspaces
 *   were killed; user should verify whether their edits were merged.
 */
export const ACTIONABLE_WARNING_CODES: ReadonlySet<string> = CRITICAL_WARNING_CODES;

/**
 * Known benign/informational warning codes from `agy_run.py` that stay silent on routine
 * completion (along with any unknown future non-allowlisted informational code):
 * - `RESUME_DEFAULT_MODEL`: `--resume` without `--model` fell back to default model setting.
 * - `UNRECOGNIZED_STREAM_EVENTS`: unrecognized JSON stream event(s) seen, but complete final
 *   result was received.
 * - `SUBAGENT_ACTIONS_UNLISTED`: subagents/workflows executed with internal steps not expanded
 *   in the parent stream.
 * - `PROXY_FALLBACK`: transparent failover from a 407/failed proxy to an authorized proxy.
 * - `MODEL_AUTO_UPGRADE`: CLI accepted preferred xhigh model again after earlier downgrade.
 * - `DMZ_PROBE_FAILED` / `DMZ_PROBE_ERROR` / `DMZ_PROBE_STALE` / `DMZ_DISABLED_NO_RETRY`:
 *   pre-task DMZ proxy probe diagnostics (when a run actually fails due to proxy/network, its
 *   `network_error` status already classifies as `error`).
 * - `PROBE_CLEANUP_UNVERIFIED` / `PROXY_STATE_UPDATE_FAILED`: auxiliary probe/state housekeeping.
 * - `IDLE_CHECK_UNVERIFIED`: idle watchdog kept the process alive when process-tree check was
 *   unreliable and the run subsequently succeeded.
 * - `GIT_SNAPSHOT_FAILED` / `GIT_DIFF_FAILED` / `WORKSPACE_SNAPSHOT_FAILED` /
 *   `WORKSPACE_DIFF_FAILED` / `LOCK_RELEASE_FAILED` / `CANCEL_WARNING`: auxiliary snapshot/diff/
 *   lock/cancel diagnostics.
 */
export const BENIGN_WARNING_CODES: ReadonlySet<string> = new Set<string>([
  'RESUME_DEFAULT_MODEL',
  'UNRECOGNIZED_STREAM_EVENTS',
  'SUBAGENT_ACTIONS_UNLISTED',
  'PROXY_FALLBACK',
  'MODEL_AUTO_UPGRADE',
  'DMZ_PROBE_FAILED',
  'DMZ_PROBE_ERROR',
  'DMZ_PROBE_STALE',
  'DMZ_DISABLED_NO_RETRY',
  'PROBE_CLEANUP_UNVERIFIED',
  'PROXY_STATE_UPDATE_FAILED',
  'IDLE_CHECK_UNVERIFIED',
  'GIT_SNAPSHOT_FAILED',
  'GIT_DIFF_FAILED',
  'WORKSPACE_SNAPSHOT_FAILED',
  'WORKSPACE_DIFF_FAILED',
  'LOCK_RELEASE_FAILED',
  'CANCEL_WARNING',
]);

/**
 * Matches quota, usage-limit, spending-limit, rate-limit, `RESOURCE_EXHAUSTED`, or HTTP 429
 * error text inside wrapper warning metadata or `summary.detail` (never agent response prose).
 */
const QUOTA_OR_RATE_LIMIT_RE =
  /\bRESOURCE_EXHAUSTED\b|spending[\s_-]+limit|usage[\s_-]+limit(?:ed|s)?\b|quota[\s_-]+(?:exceeded|exhausted|limit|reached)|rate[\s_-]+limit(?:ed|s)?\b|(?:http|status|code|error)\s*[:=(]?\s*429\b|\b429\s+too\s+many\s+requests\b/i;

export function isActionableWarningCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && ACTIONABLE_WARNING_CODES.has(code);
}

/**
 * Normalizes `antigravityBridge.notifications.onRunFinished` with backward compatibility
 * for pre-0.2.5 boolean values:
 * - `true` -> `'problems'`
 * - `false` -> `'never'`
 * - `'problems' | 'always' | 'never'` -> preserved
 * - anything else / undefined -> `'problems'`
 */
export function normalizeOnRunFinishedMode(raw: unknown): OnRunFinishedNotificationMode {
  if (raw === 'problems' || raw === 'always' || raw === 'never') {
    return raw;
  }
  if (raw === true) {
    return 'problems';
  }
  if (raw === false) {
    return 'never';
  }
  return 'problems';
}

/**
 * Formats a concise single-line title for finish toasts and status-bar flashes,
 * falling back to `runId` and truncating cleanly to `maxLen` characters (~40 by default).
 */
export function truncateNotificationTitle(
  briefTitle: string | null | undefined,
  runId: string,
  maxLen = DEFAULT_NOTIFICATION_TITLE_MAX_LEN,
): string {
  const raw = (briefTitle || '').replace(/\s+/g, ' ').trim() || runId;
  const limit = Math.max(8, maxLen);
  if (raw.length <= limit) {
    return raw;
  }
  return `${raw.slice(0, limit - 1).trimEnd()}…`;
}

function warningIndicatesQuotaOrRateLimit(warning: RunWarning): boolean {
  const fields = [warning.code, warning.detail, warning.reason];
  for (const field of fields) {
    if (typeof field === 'string' && field && QUOTA_OR_RATE_LIMIT_RE.test(field)) {
      return true;
    }
  }
  return false;
}

function runIndicatesQuotaOrRateLimit(
  run: Pick<ParsedRun, 'warnings' | 'summaryDetail'>,
): boolean {
  if (typeof run.summaryDetail === 'string' && run.summaryDetail && QUOTA_OR_RATE_LIMIT_RE.test(run.summaryDetail)) {
    return true;
  }
  return run.warnings.some(w => warningIndicatesQuotaOrRateLimit(w));
}

function formatErrorStatusReason(status: string): string {
  switch (status) {
    case 'timeout':
      return t('Timed out');
    case 'error':
      return t('Execution failed');
    case 'stream_error':
      return t('Event stream error');
    case 'no_output':
      return t('No output produced');
    case 'network_error':
      return t('Network or proxy error');
    case 'auth_required':
      return t('Authentication required');
    case 'blocked':
      return t('Blocked by permissions');
    case 'xhigh_rejected':
      return t('XHigh effort rejected without fallback');
    case 'unsupported_slash_command':
      return t('Unsupported slash command');
    case 'stopped_without_summary':
      return t('Stopped without summary');
    case 'finalizing':
      return t('Stopped before summary completed');
    default:
      return status ? t('Ended unexpectedly ({0})', status) : t('Ended unexpectedly');
  }
}

function formatSingleActionableWarning(w: RunWarning): string {
  switch (w.code) {
    case 'MODEL_DOWNGRADE': {
      if (w.requested_model && w.fallback_model) {
        return t(
          'Model downgraded ({0} → {1})',
          formatCompactModelLabel(w.requested_model),
          formatCompactModelLabel(w.fallback_model),
        );
      }
      return t('Model downgraded');
    }
    case 'MODEL_DOWNGRADE_ACTIVE': {
      if (w.fallback_model) {
        return t('Model downgrade active ({0})', formatCompactModelLabel(w.fallback_model));
      }
      return t('Model downgrade active');
    }
    case 'MODEL_SELECTION_MISMATCH': {
      if (w.requested_model && w.client_selected_model) {
        return t('Model mismatch ({0})', formatCompactModelLabel(w.client_selected_model));
      }
      return t('Selected model differs from requested');
    }
    case 'CLIENT_MODEL_UNREPORTED':
      return t('CLI did not report active model');
    case 'PERMISSION_MODE_MISMATCH': {
      const mode =
        typeof w.client_permission_mode === 'string' && w.client_permission_mode.trim()
          ? w.client_permission_mode.trim()
          : '';
      return mode ? t('Permission mode mismatch ({0})', mode) : t('Permission mode mismatch');
    }
    case 'PERMISSION_MODE_UNREPORTED':
      return t('CLI did not confirm permission mode');
    case 'SWARM_ISOLATED_WORKSPACE_KILLED':
      return t('Isolated swarm workspace was killed; verify edits were merged');
    default:
      return w.code;
  }
}

function formatActionableWarningsReason(warnings: readonly RunWarning[]): string {
  const uniqueParts: string[] = [];
  const seen = new Set<string>();
  for (const w of warnings) {
    const label = formatSingleActionableWarning(w);
    if (!seen.has(label)) {
      seen.add(label);
      uniqueParts.push(label);
    }
  }
  if (uniqueParts.length === 0) {
    return t('Actionable warning');
  }
  const sep = t('; ');
  if (uniqueParts.length <= 2) {
    return uniqueParts.join(sep);
  }
  return t('{0} ({1} warnings total)', uniqueParts.slice(0, 2).join(sep), uniqueParts.length);
}

/**
 * Classifies a finished run into:
 * - `'error'`: hard failures, timeouts, auth/network/stream/blocked/no_output/xhigh_rejected,
 *   unknown non-ok statuses, or quota / usage-limit / spending-limit /
 *   `RESOURCE_EXHAUSTED` / 429 indicators.
 * - `'warning'`: `ok` / `ok_with_warning` runs carrying an actionable warning (model downgrade,
 *   model mismatch/unreported, permission mode mismatch/unreported, killed isolated swarm worker,
 *   or `run.hasCriticalWarning`).
 * - `'silent'`: routine `ok`, `ok_with_warning` with only benign/informational warnings, or
 *   user-cancelled runs (`status === 'cancelled'` or `options.cancelledByUser === true`).
 *
 * Agent response prose (such as review verdicts like "REJECT") is never treated as a run problem.
 */
export function classifyRunFinish(
  run: Pick<ParsedRun, 'status' | 'warnings' | 'hasCriticalWarning' | 'summaryDetail'>,
  options?: { cancelledByUser?: boolean },
): RunFinishClassification {
  const status = (run.status || '').trim();

  if (options?.cancelledByUser || status === 'cancelled') {
    return {
      severity: 'silent',
      reason: t('Cancelled'),
      actionableWarningCodes: [],
      isCancelled: true,
    };
  }

  if (runIndicatesQuotaOrRateLimit(run)) {
    return {
      severity: 'error',
      reason: t('Quota or rate limit reached'),
      actionableWarningCodes: [],
      isCancelled: false,
    };
  }

  if (status !== 'ok' && status !== 'ok_with_warning') {
    return {
      severity: 'error',
      reason: formatErrorStatusReason(status),
      actionableWarningCodes: [],
      isCancelled: false,
    };
  }

  const actionable = run.warnings.filter(w => isActionableWarningCode(w.code));
  if (actionable.length > 0) {
    return {
      severity: 'warning',
      reason: formatActionableWarningsReason(actionable),
      actionableWarningCodes: actionable.map(w => w.code),
      isCancelled: false,
    };
  }

  if (run.hasCriticalWarning) {
    return {
      severity: 'warning',
      reason: t('Actionable warning'),
      actionableWarningCodes: [],
      isCancelled: false,
    };
  }

  return {
    severity: 'silent',
    reason: t('Done'),
    actionableWarningCodes: [],
    isCancelled: false,
  };
}

export interface PlanRunFinishNotificationOptions {
  mode: unknown;
  workspaceFolders: readonly string[];
  cancelledByUser?: boolean;
  effectiveChangeTotal?: number | null;
  pathOptions?: NormalizePathOptions;
}

/**
 * Pure notification planner combining workspace ownership (`isRunOwnedByWorkspace`),
 * setting normalization (including legacy boolean back-compat), finish classification,
 * and UI copy/action formatting.
 */
export function planRunFinishNotification(
  run: ParsedRun,
  options: PlanRunFinishNotificationOptions,
): RunFinishNotificationPlan {
  const classification = classifyRunFinish(run, {
    cancelledByUser: options.cancelledByUser,
  });

  if (!isRunOwnedByWorkspace(run, options.workspaceFolders, options.pathOptions)) {
    return { kind: 'none', classification };
  }

  const mode = normalizeOnRunFinishedMode(options.mode);
  if (mode === 'never') {
    return { kind: 'none', classification };
  }

  const shortTitle = truncateNotificationTitle(run.briefTitle, run.runId);
  const chgTotal = options.effectiveChangeTotal ?? run.changeCounts?.total ?? 0;
  const actions: string[] = [];
  if (chgTotal > 0) {
    actions.push(t('Review Changes'));
  }
  if (run.hasResponse) {
    actions.push(t('Open Response'));
  }
  actions.push(t('Live Progress'));

  if (classification.severity === 'error') {
    return {
      kind: 'toast',
      level: 'error',
      message: t('Antigravity run needs attention: {0} — {1}', shortTitle, classification.reason),
      actions,
      classification,
    };
  }

  if (classification.severity === 'warning') {
    return {
      kind: 'toast',
      level: 'warning',
      message: t('Antigravity run needs attention: {0} — {1}', shortTitle, classification.reason),
      actions,
      classification,
    };
  }

  // Silent classification: toast only when mode === 'always'; otherwise non-modal status-bar flash.
  if (mode === 'always') {
    if (classification.isCancelled) {
      return {
        kind: 'toast',
        level: 'info',
        message: t('Antigravity run cancelled: {0}', shortTitle),
        actions,
        classification,
      };
    }
    const dur = formatDuration(run.elapsedSeconds);
    const message =
      chgTotal > 0
        ? t('Antigravity run finished: {0} ({1}, {2} file changes)', shortTitle, dur, chgTotal)
        : t('Antigravity run finished: {0} ({1})', shortTitle, dur);
    return {
      kind: 'toast',
      level: 'info',
      message,
      actions,
      classification,
    };
  }

  const statusBarText = classification.isCancelled
    ? t('$(circle-slash) AGY cancelled: {0}', shortTitle)
    : t('$(check) AGY done: {0}', shortTitle);

  return {
    kind: 'statusBar',
    text: statusBarText,
    timeoutMs: SILENT_FINISH_STATUS_BAR_TIMEOUT_MS,
    classification,
  };
}

export const DEFAULT_FINALIZE_GRACE_MS = 4000;
export const DEFAULT_TOAST_COALESCE_MS = 1500;
const STARTUP_BACKLOG_CLOCK_SKEW_MS = 2000;

/**
 * Returns `true` when a non-alive run should wait briefly before triggering finish notifications
 * because its authoritative `summary.json` is not yet written or is transiently unreadable
 * (e.g. `agy_run.py` wrote `run_meta.json` `finished_at` milliseconds before `summary.json`,
 * `summary.json` is half-written via non-atomic `write_text`, or Windows `os.replace` contention
 * made `run_meta.json` momentarily unreadable).
 */
export function shouldDeferRunFinishEvaluation(
  run: Pick<ParsedRun, 'alive' | 'hasSummary' | 'summaryUnreadable' | 'metaUnreadable' | 'hasCancelMarker'>,
): boolean {
  if (run.alive) {
    return false;
  }
  if (run.hasSummary && !run.summaryUnreadable) {
    return false;
  }
  if (run.hasCancelMarker) {
    return false;
  }
  return true;
}

/**
 * Returns `true` when `run` clearly finished BEFORE the extension host activated (`activatedAtMs`).
 * Checks `summaryMtimeMs` when available (immune to synthetic ISO timestamps in tests and 1-second
 * ISO truncation), or falls back to `finishedEpochMs` when no freshly written `summary.json` exists.
 */
export function isStartupBacklogRun(
  run: Pick<ParsedRun, 'alive' | 'finishedEpochMs' | 'summaryMtimeMs'>,
  activatedAtMs: number,
): boolean {
  if (run.alive || !Number.isFinite(activatedAtMs) || activatedAtMs <= 0) {
    return false;
  }
  const threshold = activatedAtMs - STARTUP_BACKLOG_CLOCK_SKEW_MS;
  if (typeof run.summaryMtimeMs === 'number' && Number.isFinite(run.summaryMtimeMs)) {
    return run.summaryMtimeMs < threshold;
  }
  if (typeof run.finishedEpochMs === 'number' && Number.isFinite(run.finishedEpochMs)) {
    return run.finishedEpochMs < threshold;
  }
  return false;
}

/**
 * Returns `true` when a finished run started at or after extension activation (`activatedAtMs`)
 * and is NOT startup backlog. Used so fast post-activation runs (e.g. failing within the 250 ms
 * watcher debounce or between idle poll ticks before ever being observed with `alive: true`)
 * still enter the finish-notification path while historical pre-activation runs stay silent.
 */
export function isPostActivationRun(
  run: Pick<ParsedRun, 'alive' | 'startedEpoch' | 'finishedEpochMs' | 'summaryMtimeMs'>,
  activatedAtMs: number,
): boolean {
  if (run.alive || !Number.isFinite(activatedAtMs) || activatedAtMs <= 0) {
    return false;
  }
  if (isStartupBacklogRun(run, activatedAtMs)) {
    return false;
  }
  if (typeof run.startedEpoch !== 'number' || !Number.isFinite(run.startedEpoch) || run.startedEpoch <= 0) {
    return false;
  }
  return Number.isInteger(run.startedEpoch)
    ? run.startedEpoch >= Math.floor(activatedAtMs / 1000)
    : run.startedEpoch * 1000 >= activatedAtMs;
}

export interface CoalescedToastCandidate {
  run: ParsedRun;
  plan: Extract<RunFinishNotificationPlan, { kind: 'toast' }>;
}

export interface CoalescedToastPlan {
  level: 'info' | 'warning' | 'error';
  message: string;
  actions: string[];
  primaryRun: ParsedRun;
  runs: ParsedRun[];
  coalesced: boolean;
}

function toastLevelRank(level: 'info' | 'warning' | 'error'): number {
  if (level === 'error') {
    return 3;
  }
  if (level === 'warning') {
    return 2;
  }
  return 1;
}

/**
 * Coalesces one or more pending finish toasts into a single toast so concurrent failures
 * never stack multiple bottom-right popups.
 */
export function planCoalescedFinishToasts(
  candidates: readonly CoalescedToastCandidate[],
): CoalescedToastPlan | null {
  if (!candidates || candidates.length === 0) {
    return null;
  }
  if (candidates.length === 1) {
    const only = candidates[0];
    return {
      level: only.plan.level,
      message: only.plan.message,
      actions: [...only.plan.actions],
      primaryRun: only.run,
      runs: [only.run],
      coalesced: false,
    };
  }

  const ordered = [...candidates].sort((a, b) => {
    const rankDiff = toastLevelRank(b.plan.level) - toastLevelRank(a.plan.level);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    if (b.run.startedEpoch !== a.run.startedEpoch) {
      return b.run.startedEpoch - a.run.startedEpoch;
    }
    return b.run.runId.localeCompare(a.run.runId);
  });

  const level = ordered[0].plan.level;
  const primaryRun = ordered[0].run;
  const runs = ordered.map(c => c.run);

  const listSep = t(', ');
  const sampleTitles = ordered
    .slice(0, 2)
    .map(c => truncateNotificationTitle(c.run.briefTitle, c.run.runId, 24));
  const titleSummary =
    ordered.length > 2 ? t('{0}, and more', sampleTitles.join(listSep)) : sampleTitles.join(listSep);

  const uniqueReasons: string[] = [];
  const seenReasons = new Set<string>();
  for (const c of ordered) {
    const r = c.plan.classification.reason;
    if (r && !seenReasons.has(r)) {
      seenReasons.add(r);
      uniqueReasons.push(r);
    }
  }
  const reasonSep = t('; ');
  const reasonSummary =
    uniqueReasons.length <= 2
      ? uniqueReasons.join(reasonSep)
      : t('{0}, and more', uniqueReasons.slice(0, 2).join(reasonSep));

  const message =
    level === 'info'
      ? t('Antigravity finished {0} runs: {1}', ordered.length, titleSummary)
      : reasonSummary
        ? t('Antigravity has {0} runs needing attention: {1} ({2})', ordered.length, titleSummary, reasonSummary)
        : t('Antigravity has {0} runs needing attention: {1}', ordered.length, titleSummary);

  return {
    level,
    message,
    actions: [t('Focus Runs Monitor'), t('Live Progress')],
    primaryRun,
    runs,
    coalesced: true,
  };
}

export function planCoalescedStatusBarFlashes(
  flashes: ReadonlyArray<Extract<RunFinishNotificationPlan, { kind: 'statusBar' }>>,
): { text: string; timeoutMs: number } | null {
  if (!flashes || flashes.length === 0) {
    return null;
  }
  if (flashes.length === 1) {
    return {
      text: flashes[0].text,
      timeoutMs: flashes[0].timeoutMs,
    };
  }
  const allCancelled = flashes.every(f => f.classification.isCancelled);
  const text = allCancelled
    ? t('$(circle-slash) AGY cancelled {0} runs', flashes.length)
    : t('$(check) AGY finished {0} runs', flashes.length);
  return {
    text,
    timeoutMs: SILENT_FINISH_STATUS_BAR_TIMEOUT_MS,
  };
}

export interface NotificationDiagEntry {
  runId: string;
  status: string;
  severity: RunFinishSeverity;
  mode: OnRunFinishedNotificationMode;
  planKind: RunFinishNotificationPlan['kind'] | 'coalesced-toast';
  decision: 'shown' | 'queued' | 'coalesced' | 'suppressed' | 'deferred';
  reason: string;
  level?: 'info' | 'warning' | 'error';
  warningCodes?: readonly string[];
}

export function formatNotificationDiagLine(entry: NotificationDiagEntry): string {
  const parts = [
    `[Notify]`,
    `run=${entry.runId}`,
    `status=${entry.status || 'unknown'}`,
    `severity=${entry.severity}`,
    `mode=${entry.mode}`,
    `plan=${entry.planKind}`,
    `decision=${entry.decision}`,
  ];
  if (entry.level) {
    parts.push(`level=${entry.level}`);
  }
  if (entry.warningCodes && entry.warningCodes.length > 0) {
    parts.push(`warnings=${entry.warningCodes.join(',')}`);
  }
  parts.push(`reason=${entry.reason}`);
  return parts.join(' ');
}
