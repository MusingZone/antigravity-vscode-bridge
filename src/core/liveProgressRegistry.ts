import { ParsedRun } from './runParser';
import { filterOwnedRuns, isRunOwnedByWorkspace, NormalizePathOptions } from './workspaceOwnership';

export interface ManagedRunPanel {
  runId: string;
  getRun(): ParsedRun;
  reveal(preserveFocus: boolean): void;
  syncRun(run: ParsedRun): void;
  rebindRun(run: ParsedRun, options: { preserveFocus: boolean }): void;
  isPolling(): boolean;
  dispose(): void;
}

export interface CreateRunPanelOptions {
  preserveFocus: boolean;
  onDidClose: () => void;
}

export type RunPanelFactory<TPanel extends ManagedRunPanel> = (
  run: ParsedRun,
  options: CreateRunPanelOptions,
) => TPanel;

/**
 * Formats a concise, run-identifying WebviewPanel tab title:
 * `<indicator> AGY · <short task title or run id>` (short label trimmed to <= 30 chars).
 */
export function formatLivePanelTitle(
  run: Pick<ParsedRun, 'runId' | 'briefTitle' | 'alive' | 'status' | 'hasCriticalWarning'>,
  maxLabelLen = 30,
): string {
  const rawLabel = (run.briefTitle || '').replace(/\s+/g, ' ').trim() || run.runId;
  const limit = Math.max(8, maxLabelLen);
  const shortLabel =
    rawLabel.length > limit ? `${rawLabel.slice(0, limit - 1).trimEnd()}…` : rawLabel;

  let indicator: string;
  if (run.alive) {
    indicator = '●';
  } else if (!run.status.startsWith('ok')) {
    indicator = '✕';
  } else if (run.hasCriticalWarning || run.status === 'ok_with_warning') {
    indicator = '⚠';
  } else {
    indicator = '✓';
  }

  return `${indicator} AGY · ${shortLabel}`;
}

/**
 * Selects the most recent active run (the run displayed in the VS Code status bar).
 */
export function selectStatusBarActiveRun(runs: readonly ParsedRun[]): ParsedRun | undefined {
  let best: ParsedRun | undefined;
  for (const r of runs) {
    if (!r.alive) {
      continue;
    }
    if (!best) {
      best = r;
      continue;
    }
    if (r.startedEpoch > best.startedEpoch) {
      best = r;
    } else if (r.startedEpoch === best.startedEpoch && r.runId.localeCompare(best.runId) > 0) {
      best = r;
    }
  }
  return best;
}

/**
 * Selects the most recent active run owned by the given workspace folders (by submitting
 * `originCwd` when present, or legacy `cwd` fallback). Returns `undefined` in empty or
 * non-owning windows.
 */
export function selectStatusBarActiveRunForWorkspace(
  runs: readonly ParsedRun[],
  workspaceFolders: readonly string[],
  pathOptions?: NormalizePathOptions,
): ParsedRun | undefined {
  return selectStatusBarActiveRun(filterOwnedRuns(runs, workspaceFolders, pathOptions));
}

export interface ReusablePanelCandidate<TPanel> {
  panel: TPanel;
  run: ParsedRun;
  /** Monotonic order recorded when this panel transitioned alive -> finished (0 if opened already finished). */
  finishedSeq?: number;
}

function parseExplicitFinishedMs(run: Pick<ParsedRun, 'finishedAt'>): number | null {
  if (typeof run.finishedAt !== 'string' || !run.finishedAt.trim()) {
    return null;
  }
  const ts = Date.parse(run.finishedAt);
  return Number.isFinite(ts) ? ts : null;
}

function estimateFinishedMs(run: Pick<ParsedRun, 'finishedAt' | 'startedEpoch' | 'elapsedSeconds'>): number {
  const explicit = parseExplicitFinishedMs(run);
  if (explicit !== null) {
    return explicit;
  }
  if (run.startedEpoch > 0) {
    return (run.startedEpoch + Math.max(0, run.elapsedSeconds || 0)) * 1000;
  }
  return 0;
}

/**
 * Chooses the best finished panel to reuse for a newly started run in the same window.
 *
 * Rules:
 * - Running panels (`run.alive === true`) are NEVER eligible for reuse.
 * - Both auto-opened and manually-opened panels are eligible once their run has finished.
 * - Prefers the most recently finished panel.
 */
export function choosePanelToReuse<TPanel>(
  candidates: readonly ReusablePanelCandidate<TPanel>[],
): TPanel | undefined {
  let best: ReusablePanelCandidate<TPanel> | undefined;
  let bestExplicitMs: number | null = null;
  let bestEstimatedMs = 0;

  for (const cand of candidates) {
    if (cand.run.alive) {
      continue;
    }
    const candExplicitMs = parseExplicitFinishedMs(cand.run);
    const candEstimatedMs = estimateFinishedMs(cand.run);
    if (!best) {
      best = cand;
      bestExplicitMs = candExplicitMs;
      bestEstimatedMs = candEstimatedMs;
      continue;
    }

    const candSeq = cand.finishedSeq ?? 0;
    const bestSeq = best.finishedSeq ?? 0;

    let isMoreRecent = false;
    if (candExplicitMs !== null && bestExplicitMs !== null && candExplicitMs !== bestExplicitMs) {
      isMoreRecent = candExplicitMs > bestExplicitMs;
    } else if ((candSeq > 0 || bestSeq > 0) && candSeq !== bestSeq) {
      isMoreRecent = candSeq > bestSeq;
    } else if (candEstimatedMs !== bestEstimatedMs) {
      isMoreRecent = candEstimatedMs > bestEstimatedMs;
    } else if (candSeq !== bestSeq) {
      isMoreRecent = candSeq > bestSeq;
    } else {
      isMoreRecent = cand.run.runId.localeCompare(best.run.runId) > 0;
    }

    if (isMoreRecent) {
      best = cand;
      bestExplicitMs = candExplicitMs;
      bestEstimatedMs = candEstimatedMs;
    }
  }

  return best?.panel;
}

/**
 * Pure per-run Live Progress panel registry (`Map<runId, TPanel>`).
 *
 * Guarantees:
 * 1. At most one panel per `runId`; manual opening reveals X's existing panel or creates a new one.
 * 2. Never re-points a running panel at a different `runId`.
 * 3. Auto-open only triggers for runs owned by this window's workspace folders (`preserveFocus: true`),
 *    reusing the most recently finished open panel in-place when available so tabs do not accumulate,
 *    or opening a separate panel if all open panels are still running.
 * 4. Never auto-closes user panels regardless of how many are open.
 * 5. Closing a panel or disposing the registry removes entries cleanly with zero leaked handles.
 */
export class LiveProgressPanelRegistry<TPanel extends ManagedRunPanel> {
  private readonly panels = new Map<string, TPanel>();
  private readonly autoOpenedRunIds = new Set<string>();
  private readonly liveTrackedPanels = new WeakSet<TPanel>();
  private readonly panelFinishedSeq = new WeakMap<TPanel, number>();
  private finishedSeqCounter = 0;
  private disposed = false;

  constructor(private readonly createPanel: RunPanelFactory<TPanel>) {}

  private refreshFinishedTracking(panel: TPanel): void {
    if (panel.getRun().alive) {
      this.liveTrackedPanels.add(panel);
      this.panelFinishedSeq.delete(panel);
    } else if (this.liveTrackedPanels.has(panel)) {
      this.liveTrackedPanels.delete(panel);
      this.panelFinishedSeq.set(panel, ++this.finishedSeqCounter);
    }
  }

  public get size(): number {
    return this.panels.size;
  }

  public has(runId: string): boolean {
    return this.panels.has(runId);
  }

  public get(runId: string): TPanel | undefined {
    return this.panels.get(runId);
  }

  public openRunIds(): string[] {
    return Array.from(this.panels.keys());
  }

  public values(): TPanel[] {
    return Array.from(this.panels.values());
  }

  public openOrReveal(
    run: ParsedRun,
    options?: { preserveFocus?: boolean },
  ): TPanel | null {
    if (this.disposed) {
      return null;
    }
    const preserveFocus = options?.preserveFocus ?? false;
    const existing = this.panels.get(run.runId);
    if (existing) {
      this.autoOpenedRunIds.add(run.runId);
      existing.syncRun(run);
      this.refreshFinishedTracking(existing);
      existing.reveal(preserveFocus);
      return existing;
    }

    this.autoOpenedRunIds.add(run.runId);
    let createdRef: TPanel | null = null;
    const created = this.createPanel(run, {
      preserveFocus,
      onDidClose: () => {
        if (createdRef) {
          const currentId = createdRef.runId;
          if (this.panels.get(currentId) === createdRef) {
            this.panels.delete(currentId);
          }
          this.liveTrackedPanels.delete(createdRef);
          this.panelFinishedSeq.delete(createdRef);
        }
      },
    });
    createdRef = created;
    // Handle synchronous disposal during creation defensively
    if (!this.disposed) {
      this.panels.set(run.runId, created);
      this.refreshFinishedTracking(created);
    }
    return created;
  }

  public autoOpenNewRuns(
    newlyStartedRuns: readonly ParsedRun[],
    autoOpenEnabled: boolean,
    workspaceFolders: readonly string[],
    pathOptions?: NormalizePathOptions,
  ): TPanel[] {
    if (
      this.disposed ||
      !autoOpenEnabled ||
      newlyStartedRuns.length === 0 ||
      !workspaceFolders ||
      workspaceFolders.length === 0
    ) {
      return [];
    }

    for (const panel of this.panels.values()) {
      this.refreshFinishedTracking(panel);
    }

    // Open in chronological order (oldest -> newest) so the newest tab sits on top
    const ordered = [...newlyStartedRuns].sort((a, b) => {
      if (a.startedEpoch !== b.startedEpoch) {
        return a.startedEpoch - b.startedEpoch;
      }
      return a.runId.localeCompare(b.runId);
    });

    const opened: TPanel[] = [];
    for (const run of ordered) {
      if (!run.alive) {
        continue;
      }
      if (!isRunOwnedByWorkspace(run, workspaceFolders, pathOptions)) {
        continue;
      }
      if (this.autoOpenedRunIds.has(run.runId)) {
        continue;
      }
      this.autoOpenedRunIds.add(run.runId);

      const existing = this.panels.get(run.runId);
      if (existing) {
        existing.syncRun(run);
        this.refreshFinishedTracking(existing);
        continue;
      }

      const candidates: ReusablePanelCandidate<TPanel>[] = [];
      for (const panel of this.panels.values()) {
        candidates.push({
          panel,
          run: panel.getRun(),
          finishedSeq: this.panelFinishedSeq.get(panel) ?? 0,
        });
      }
      const reusable = choosePanelToReuse(candidates);
      if (reusable) {
        const prevRunId = reusable.runId;
        this.panels.delete(prevRunId);
        this.liveTrackedPanels.delete(reusable);
        this.panelFinishedSeq.delete(reusable);
        reusable.rebindRun(run, { preserveFocus: true });
        this.panels.set(run.runId, reusable);
        this.refreshFinishedTracking(reusable);
        opened.push(reusable);
        continue;
      }

      const panel = this.openOrReveal(run, { preserveFocus: true });
      if (panel) {
        opened.push(panel);
      }
    }
    return opened;
  }

  public syncRuns(
    runs: readonly ParsedRun[],
    fallbackResolveRun?: (prevRun: ParsedRun) => ParsedRun | null,
  ): void {
    if (this.disposed || this.panels.size === 0) {
      return;
    }
    const byId = new Map<string, ParsedRun>();
    for (const r of runs) {
      byId.set(r.runId, r);
    }
    for (const [runId, panel] of this.panels.entries()) {
      const matched = byId.get(runId);
      if (matched) {
        panel.syncRun(matched);
      } else if (panel.getRun().alive && fallbackResolveRun) {
        const resolved = fallbackResolveRun(panel.getRun());
        if (resolved && resolved.runId === runId) {
          panel.syncRun(resolved);
        }
      }
      this.refreshFinishedTracking(panel);
    }
  }

  public syncRunIfOpen(run: ParsedRun): void {
    if (this.disposed) {
      return;
    }
    const existing = this.panels.get(run.runId);
    if (existing) {
      existing.syncRun(run);
      this.refreshFinishedTracking(existing);
    }
  }

  public close(runId: string): boolean {
    const panel = this.panels.get(runId);
    if (!panel) {
      return false;
    }
    this.panels.delete(runId);
    this.liveTrackedPanels.delete(panel);
    this.panelFinishedSeq.delete(panel);
    panel.dispose();
    return true;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const openPanels = Array.from(this.panels.values());
    this.panels.clear();
    for (const p of openPanels) {
      this.liveTrackedPanels.delete(p);
      this.panelFinishedSeq.delete(p);
      p.dispose();
    }
  }
}
