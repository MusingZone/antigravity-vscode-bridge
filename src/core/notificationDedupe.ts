import * as fs from 'fs';
import * as path from 'path';

export const NOTIFIED_TOASTS_STATE_KEY = 'antigravityBridge.notifiedFinishToasts';
export const TOAST_MARKER_FILENAME = '.vscode-bridge-notified.json';
export const MAX_STORED_NOTIFIED_RUNS = 300;

export interface GlobalStateLike {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void> | Promise<void> | void;
}

export interface PersistedToastRecord {
  status: string;
  level?: string;
  notifiedAtMs: number;
}

export interface ToastClaimResult {
  claimed: boolean;
  reason:
    | 'claimed'
    | 'already-notified-memory'
    | 'already-notified-globalState'
    | 'already-notified-marker';
}

/**
 * Persistent finish-notification deduplication across poll ticks, VS Code reloads,
 * and multiple concurrent VS Code windows:
 * 1. In-memory set for zero-I/O dedupe within the current extension host.
 * 2. VS Code `globalState` (keyed by `runId`, storing `status` + timestamp, bounded LRU)
 *    so reloads never re-toast a run.
 * 3. Atomic OS-level exclusive marker file (`runDir/.vscode-bridge-notified.json` created
 *    via `O_CREAT | O_EXCL` / `'wx'`) claimed only when a toast is actually emitted, so at
 *    most ONE window ever pops a toast for a given run even with overlapping workspaces.
 */
export class ToastDedupeStore {
  private readonly memoryHandled = new Set<string>();
  private readonly memoryToasted = new Set<string>();

  constructor(private readonly globalState?: GlobalStateLike) {}

  public isHandledLocally(runId: string): boolean {
    return this.memoryHandled.has(runId) || this.memoryToasted.has(runId);
  }

  public markHandledLocally(runId: string): void {
    this.memoryHandled.add(runId);
  }

  public hasPersistedToast(runDir: string, runId: string): {
    notified: boolean;
    source?: 'memory' | 'globalState' | 'marker';
  } {
    if (this.memoryToasted.has(runId)) {
      return { notified: true, source: 'memory' };
    }
    const store = this.readGlobalStore();
    if (Object.prototype.hasOwnProperty.call(store, runId)) {
      this.memoryToasted.add(runId);
      this.memoryHandled.add(runId);
      return { notified: true, source: 'globalState' };
    }
    if (runDir) {
      const markerPath = path.join(runDir, TOAST_MARKER_FILENAME);
      try {
        if (fs.existsSync(markerPath)) {
          this.memoryToasted.add(runId);
          this.memoryHandled.add(runId);
          return { notified: true, source: 'marker' };
        }
      } catch {
        // Ignore stat errors
      }
    }
    return { notified: false };
  }

  /**
   * Atomically claims the right to emit a toast for `runId`.
   * Returns `{ claimed: true }` for at most ONE caller across all windows and reloads.
   */
  public tryClaimToast(
    runDir: string,
    runId: string,
    status: string,
    meta?: { level?: string; nowMs?: number },
  ): ToastClaimResult {
    if (this.memoryToasted.has(runId)) {
      return { claimed: false, reason: 'already-notified-memory' };
    }

    const store = this.readGlobalStore();
    if (Object.prototype.hasOwnProperty.call(store, runId)) {
      this.memoryToasted.add(runId);
      this.memoryHandled.add(runId);
      return { claimed: false, reason: 'already-notified-globalState' };
    }

    const nowMs = meta?.nowMs ?? Date.now();
    if (runDir && fs.existsSync(runDir)) {
      const markerPath = path.join(runDir, TOAST_MARKER_FILENAME);
      try {
        const fd = fs.openSync(markerPath, 'wx');
        try {
          const payload = JSON.stringify({
            run_id: runId,
            status,
            level: meta?.level ?? null,
            notified_at: new Date(nowMs).toISOString(),
          });
          fs.writeSync(fd, `${payload}\n`, undefined, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') {
          this.memoryToasted.add(runId);
          this.memoryHandled.add(runId);
          this.persistToGlobalState(store, runId, status, meta?.level, nowMs);
          return { claimed: false, reason: 'already-notified-marker' };
        }
        // If runDir is read-only or transiently unavailable, fall back cleanly to memory + globalState
      }
    }

    this.memoryToasted.add(runId);
    this.memoryHandled.add(runId);
    this.persistToGlobalState(store, runId, status, meta?.level, nowMs);
    return { claimed: true, reason: 'claimed' };
  }

  private readGlobalStore(): Record<string, PersistedToastRecord> {
    if (!this.globalState || typeof this.globalState.get !== 'function') {
      return {};
    }
    const raw = this.globalState.get<Record<string, PersistedToastRecord>>(NOTIFIED_TOASTS_STATE_KEY);
    return raw && typeof raw === 'object' ? { ...raw } : {};
  }

  private persistToGlobalState(
    store: Record<string, PersistedToastRecord>,
    runId: string,
    status: string,
    level: string | undefined,
    nowMs: number,
  ): void {
    if (!this.globalState || typeof this.globalState.update !== 'function') {
      return;
    }
    delete store[runId];
    store[runId] = {
      status,
      level,
      notifiedAtMs: nowMs,
    };
    const keys = Object.keys(store);
    while (keys.length > MAX_STORED_NOTIFIED_RUNS) {
      const oldest = keys.shift();
      if (oldest) {
        delete store[oldest];
      }
    }
    try {
      void this.globalState.update(NOTIFIED_TOASTS_STATE_KEY, store);
    } catch {
      // Never throw on state persistence
    }
  }
}
