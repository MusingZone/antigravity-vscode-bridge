import * as vscode from 'vscode';
import { extractChatUriLeaf } from './core/agentsChatState';
import { AgentsActiveChatTarget, AgentsTaskSnapshot } from './core/agentsTaskCoordinator';
import { formatRunStatusLabel } from './core/liveProgressModel';
import {
  formatDuration,
  formatProgressRecord,
  ParsedRun,
  ProgressRecord,
  ProgressTailer,
} from './core/runParser';

const ANSI_RESET = '\x1b[0m';
const ANSI_BOLD = '\x1b[1m';
const ANSI_DIM = '\x1b[2m';
const ANSI_CYAN = '\x1b[36m';
const ANSI_GREEN = '\x1b[32m';
const ANSI_YELLOW = '\x1b[33m';
const ANSI_RED = '\x1b[31m';
const ANSI_MAGENTA = '\x1b[35m';
const ANSI_CLEAR = '\x1b[2J\x1b[3J\x1b[H';

function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

function formatChatLabelForTerminal(target: AgentsActiveChatTarget): string {
  if (target.kind === 'chat') {
    if (target.title && target.title.trim()) {
      return target.title.trim();
    }
    const leaf = extractChatUriLeaf(target.chatUri) ?? extractChatUriLeaf(target.sessionUri);
    return leaf ? `${leaf.slice(0, 12)}` : target.chatUri;
  }
  if (target.kind === 'new-chat') {
    return vscode.l10n.t('New Chat');
  }
  if (target.kind === 'unavailable') {
    return vscode.l10n.t('Tracking Unavailable');
  }
  return vscode.l10n.t('No Active Chat');
}

function colorizeProgressLine(rec: ProgressRecord, runId: string): string {
  const formatted = formatProgressRecord(rec, runId);
  if (rec.kind === 'cmd_failed' || rec.kind === 'step_error' || rec.kind === 'error') {
    return `${ANSI_RED}${formatted}${ANSI_RESET}`;
  }
  if (rec.kind === 'warning') {
    return `${ANSI_YELLOW}${formatted}${ANSI_RESET}`;
  }
  if (rec.kind === 'says' || rec.kind === 'thought' || rec.kind === 'plan') {
    return `${ANSI_MAGENTA}${formatted}${ANSI_RESET}`;
  }
  if (rec.kind === 'done') {
    return `${ANSI_GREEN}${formatted}${ANSI_RESET}`;
  }
  if (rec.kind === 'heartbeat') {
    return `${ANSI_DIM}${formatted}${ANSI_RESET}`;
  }
  return formatted;
}

/**
 * Extension-owned read-only Pseudoterminal for the VS Code Agents Window.
 *
 * VS Code's `sessionsTerminal` ignores extension-owned pseudoterminals, so this
 * terminal stays alive in the Agents Window Panel (`Terminal` view) and follows
 * the active chat's verified Gemini run cleanly with zero cross-chat bleed.
 */
export class AgentsTaskTerminalController implements vscode.Disposable {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<void>();
  private terminal: vscode.Terminal | null = null;
  private isOpen = false;
  private disposed = false;

  private latestSnapshot: AgentsTaskSnapshot | null = null;
  private renderedTargetKey = '';
  private renderedRunId: string | null = null;
  private renderedRunAlive = false;
  private renderedRunStatus = '';
  private tailer = new ProgressTailer();
  private pollTimer: NodeJS.Timeout | null = null;

  public openOrReveal(snapshot: AgentsTaskSnapshot | null): void {
    if (this.disposed) {
      return;
    }
    this.latestSnapshot = snapshot;

    if (!this.terminal) {
      const pty: vscode.Pseudoterminal = {
        onDidWrite: this.writeEmitter.event,
        onDidClose: this.closeEmitter.event,
        open: () => {
          this.isOpen = true;
          this.redrawFull();
          this.syncPollTimer();
        },
        close: () => {
          this.isOpen = false;
          this.stopPollTimer();
          this.terminal = null;
        },
      };
      this.terminal = vscode.window.createTerminal({
        name: vscode.l10n.t('Antigravity Task'),
        pty,
        iconPath: new vscode.ThemeIcon('sparkle'),
      });
    } else if (this.isOpen) {
      this.applySnapshot(snapshot);
    }

    this.terminal.show(false);
  }

  public isTerminalOpen(): boolean {
    return this.terminal !== null && this.isOpen;
  }

  public syncSnapshot(snapshot: AgentsTaskSnapshot): void {
    if (this.disposed) {
      return;
    }
    this.latestSnapshot = snapshot;
    if (!this.isOpen || !this.terminal) {
      return;
    }
    this.applySnapshot(snapshot);
  }

  private computeTargetKey(snapshot: AgentsTaskSnapshot | null): string {
    if (!snapshot) {
      return 'none';
    }
    const t = snapshot.target;
    if (t.kind === 'chat') {
      return `chat:${t.chatKey}|amb=${snapshot.hasAmbiguousLiveLaunch ? 1 : 0}|mode=${snapshot.followMode}`;
    }
    if (t.kind === 'new-chat') {
      return `new-chat:${t.reason}`;
    }
    if (t.kind === 'unavailable') {
      return `unavailable:${t.reason}`;
    }
    return 'none';
  }

  private applySnapshot(snapshot: AgentsTaskSnapshot | null): void {
    const nextTargetKey = this.computeTargetKey(snapshot);
    const nextRun = snapshot?.selectedRun?.run ?? null;
    const nextRunId = nextRun?.runId ?? null;
    const nextAlive = Boolean(nextRun?.alive);
    const nextStatus = nextRun?.status ?? '';

    const switchedTargetOrRun =
      nextTargetKey !== this.renderedTargetKey || nextRunId !== this.renderedRunId;

    if (switchedTargetOrRun) {
      this.redrawFull();
      this.syncPollTimer();
      return;
    }

    if (nextRun) {
      this.appendLiveDelta(nextRun);
      if (nextAlive !== this.renderedRunAlive || nextStatus !== this.renderedRunStatus) {
        this.renderedRunAlive = nextAlive;
        this.renderedRunStatus = nextStatus;
        if (!nextAlive) {
          this.writeLine('');
          this.writeLine(
            `${ANSI_BOLD}${ANSI_GREEN}── ${vscode.l10n.t(
              'Run finished: {0} ({1})',
              formatRunStatusLabel(nextRun.status, false),
              formatDuration(nextRun.elapsedSeconds),
            )} ──${ANSI_RESET}`,
          );
        }
      }
    }
    this.syncPollTimer();
  }

  private redrawFull(): void {
    if (!this.isOpen) {
      return;
    }
    const snap = this.latestSnapshot;
    this.renderedTargetKey = this.computeTargetKey(snap);
    const run = snap?.selectedRun?.run ?? null;
    this.renderedRunId = run?.runId ?? null;
    this.renderedRunAlive = Boolean(run?.alive);
    this.renderedRunStatus = run?.status ?? '';
    this.tailer = new ProgressTailer();

    this.writeRaw(ANSI_CLEAR);

    if (!snap) {
      this.writeLine(`${ANSI_BOLD}${ANSI_CYAN}Antigravity Bridge${ANSI_RESET}`);
      this.writeLine(`${ANSI_DIM}${vscode.l10n.t('Waiting for Agents Window chat state...')}${ANSI_RESET}`);
      return;
    }

    const chatLabel = formatChatLabelForTerminal(snap.target);
    const modeLabel =
      snap.followMode === 'pinned'
        ? vscode.l10n.t('Pinned chat')
        : vscode.l10n.t('Following active chat');
    this.writeLine(
      `${ANSI_BOLD}${ANSI_CYAN}Antigravity Task${ANSI_RESET}  ${ANSI_DIM}[${modeLabel}]${ANSI_RESET}  ${ANSI_BOLD}${chatLabel}${ANSI_RESET}`,
    );

    if (snap.target.kind === 'unavailable') {
      this.writeLine(`${ANSI_YELLOW}${vscode.l10n.t('Active chat tracking is unavailable: {0}', snap.target.reason)}${ANSI_RESET}`);
      this.writeLine(
        `${ANSI_DIM}${vscode.l10n.t('Use "Antigravity: Switch Tracked Chat..." to pin a chat manually.')}${ANSI_RESET}`,
      );
      return;
    }

    if (snap.target.kind === 'new-chat') {
      this.writeLine(`${ANSI_DIM}${vscode.l10n.t('This new chat does not have an Antigravity task yet.')}${ANSI_RESET}`);
      return;
    }

    if (snap.target.kind === 'none') {
      this.writeLine(`${ANSI_DIM}${vscode.l10n.t('Select a chat in the Agents Window to view its Antigravity task output.')}${ANSI_RESET}`);
      return;
    }

    if (!run) {
      if (snap.hasAmbiguousLiveLaunch) {
        this.writeLine(
          `${ANSI_YELLOW}${vscode.l10n.t('Multiple unnamed Antigravity runs are active in the same workspace and cannot be safely attributed to this chat.')}${ANSI_RESET}`,
        );
        this.writeLine(
          `${ANSI_DIM}${vscode.l10n.t('Pass --run-id or --origin-chat-uri when launching parallel runs to keep chat output isolated.')}${ANSI_RESET}`,
        );
      } else {
        this.writeLine(
          `${ANSI_DIM}${vscode.l10n.t('No Antigravity (Gemini) task is associated with this chat yet.')}${ANSI_RESET}`,
        );
      }
      return;
    }

    const statusLabel = formatRunStatusLabel(run.status, run.alive);
    const statusColor = run.alive
      ? ANSI_CYAN
      : run.hasCriticalWarning || !run.status.startsWith('ok')
        ? ANSI_RED
        : run.status === 'ok_with_warning'
          ? ANSI_YELLOW
          : ANSI_GREEN;
    const title = run.briefTitle || run.runId;
    this.writeLine(
      `${ANSI_BOLD}${title}${ANSI_RESET}  ${statusColor}[${statusLabel}]${ANSI_RESET}  ${ANSI_DIM}run=${run.runId} · model=${run.model}${ANSI_RESET}`,
    );
    if (run.cwd) {
      this.writeLine(`${ANSI_DIM}${vscode.l10n.t('Workspace: {0}', run.cwd)}${ANSI_RESET}`);
    }
    this.writeLine(`${ANSI_DIM}${'─'.repeat(72)}${ANSI_RESET}`);

    const records = this.tailer.readNewRecords(run.runDir, run.alive);
    if (records.length === 0) {
      this.writeLine(
        `${ANSI_DIM}${
          run.alive
            ? vscode.l10n.t('Waiting for progress events...')
            : vscode.l10n.t('No progress events recorded for this run.')
        }${ANSI_RESET}`,
      );
    } else {
      for (const rec of records) {
        this.writeLine(colorizeProgressLine(rec, run.runId));
      }
    }
  }

  private appendLiveDelta(run: ParsedRun): void {
    if (!this.isOpen) {
      return;
    }
    try {
      const records = this.tailer.readNewRecords(run.runDir, run.alive);
      for (const rec of records) {
        this.writeLine(colorizeProgressLine(rec, run.runId));
      }
    } catch {
      // Non-fatal tail error; next poll retries
    }
  }

  private syncPollTimer(): void {
    const activeRun = this.latestSnapshot?.selectedRun?.run ?? null;
    const shouldPoll = Boolean(this.isOpen && !this.disposed && activeRun?.alive);
    if (shouldPoll && !this.pollTimer) {
      this.pollTimer = setInterval(() => {
        const cur = this.latestSnapshot?.selectedRun?.run;
        if (!cur || !cur.alive || !this.isOpen || this.disposed) {
          this.stopPollTimer();
          return;
        }
        this.appendLiveDelta(cur);
      }, 1000);
    } else if (!shouldPoll && this.pollTimer) {
      this.stopPollTimer();
    }
  }

  private stopPollTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private writeRaw(text: string): void {
    if (!this.disposed && this.isOpen) {
      this.writeEmitter.fire(toCrlf(text));
    }
  }

  private writeLine(line: string): void {
    this.writeRaw(`${line}\r\n`);
  }

  public dispose(): void {
    this.disposed = true;
    this.isOpen = false;
    this.stopPollTimer();
    if (this.terminal) {
      try {
        this.terminal.dispose();
      } catch {
        // Ignore
      }
      this.terminal = null;
    }
    this.closeEmitter.fire();
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
  }
}
