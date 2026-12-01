import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AntigravityBaselineContentProvider, buildBaselineUri } from './baselineProvider';
import { openFileWithFallback } from './core/fileOpenStrategy';
import { ChangesDoc, FileChangeItem, ParsedRun, parseRunDirectory, safeReadJson } from './core/runParser';
import { formatRevertRefusalMessage, invokeAgyRevert } from './core/revertRunner';
import {
  BaselineManifest,
  detectLiveChanges,
  loadOrBuildBaselineManifest,
  SNAPSHOT_IGNORED_DIRS,
} from './core/snapshot';
import { isRunRelevantToWorkspaceForScm } from './core/workspaceOwnership';

const ACCEPTED_STATE_KEY = 'antigravityBridge.acceptedFilesByRun';
const MAX_STORED_RUN_STATES = 100;

export interface AgyResourceState extends vscode.SourceControlResourceState {
  readonly runId: string;
  readonly runDir: string;
  readonly cwd: string;
  readonly relPath: string;
  readonly changeKind: 'added' | 'modified' | 'deleted';
  readonly leftUri: vscode.Uri;
  readonly rightUri: vscode.Uri;
}

export interface RunChangeReviewFile {
  readonly relPath: string;
  readonly changeKind: 'added' | 'modified' | 'deleted';
  readonly accepted: boolean;
}

export interface RunChangeReviewSummary {
  readonly unacceptedCount: number;
  readonly acceptedCount: number;
  readonly totalCount: number;
  readonly files: RunChangeReviewFile[];
}

function normFsKey(fsPath: string): string {
  const resolved = path.resolve(fsPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export class AntigravityScmController implements vscode.QuickDiffProvider, vscode.Disposable {
  public readonly scm: vscode.SourceControl;
  private readonly modifiedGroup: vscode.SourceControlResourceGroup;
  private readonly addedGroup: vscode.SourceControlResourceGroup;
  private readonly deletedGroup: vscode.SourceControlResourceGroup;

  private currentRun: ParsedRun | null = null;
  private currentChanges: ChangesDoc | null = null;
  private pinnedRunId: string | null = null;

  private readonly quickDiffByFsKey = new Map<string, vscode.Uri>();
  private readonly statesByRelPath = new Map<string, AgyResourceState>();

  private liveWatcher: vscode.FileSystemWatcher | null = null;
  private liveWatcherCwdKey: string | null = null;
  private liveManifestCache: { key: string; manifest: BaselineManifest } | null = null;
  private liveDebounceTimer: NodeJS.Timeout | null = null;
  private lastEmittedSignature = '';

  private readonly onDidUpdateEmitter = new vscode.EventEmitter<void>();
  public readonly onDidUpdate = this.onDidUpdateEmitter.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly baselineProvider: AntigravityBaselineContentProvider,
    private readonly output: vscode.OutputChannel,
  ) {
    this.scm = vscode.scm.createSourceControl('antigravity', vscode.l10n.t('Antigravity Changes'));
    this.scm.quickDiffProvider = this;
    this.scm.inputBox.placeholder = vscode.l10n.t(
      'Antigravity run changes (use Keep / Undo actions above)',
    );
    if ('visible' in this.scm.inputBox) {
      (this.scm.inputBox as unknown as { visible: boolean }).visible = false;
    }

    this.modifiedGroup = this.scm.createResourceGroup('modified', vscode.l10n.t('Modified'));
    this.modifiedGroup.hideWhenEmpty = true;

    this.addedGroup = this.scm.createResourceGroup('added', vscode.l10n.t('Added'));
    this.addedGroup.hideWhenEmpty = true;

    this.deletedGroup = this.scm.createResourceGroup('deleted', vscode.l10n.t('Deleted'));
    this.deletedGroup.hideWhenEmpty = true;
  }

  public getSelectedRun(): ParsedRun | null {
    return this.currentRun;
  }

  public getUnacceptedCount(): number {
    return this.statesByRelPath.size;
  }

  public getLiveChangeCounts(runId: string): { added: number; modified: number; deleted: number; total: number } | null {
    if (!this.currentRun || this.currentRun.runId !== runId || !this.currentChanges) {
      return null;
    }
    return this.currentChanges.counts;
  }

  public getCurrentChangesSummary(): {
    run: ParsedRun | null;
    unaccepted: AgyResourceState[];
    acceptedCount: number;
  } {
    const acceptedSet = this.currentRun ? this.getAcceptedSet(this.currentRun.runId) : new Set<string>();
    return {
      run: this.currentRun,
      unaccepted: Array.from(this.statesByRelPath.values()),
      acceptedCount: acceptedSet.size,
    };
  }

  public provideOriginalResource(uri: vscode.Uri): vscode.ProviderResult<vscode.Uri> {
    if (uri.scheme !== 'file') {
      return undefined;
    }
    return this.quickDiffByFsKey.get(normFsKey(uri.fsPath));
  }

  public selectRun(run: ParsedRun, pinSelection = true): void {
    if (pinSelection) {
      this.pinnedRunId = run.runId;
    }
    this.applyRun(run);
  }

  /**
   * Explicitly scopes SCM, QuickDiff gutters, and live change counts to one exact run
   * (or clears everything when `run` is null). Used by Agents Window to enforce strict
   * per-chat isolation without workspace-folder cross-chat bleeding.
   */
  public syncExplicitRun(run: ParsedRun | null, options?: { refreshIfSame?: boolean }): void {
    this.pinnedRunId = null;
    if (!run) {
      this.clearView();
      return;
    }
    const sameRun =
      this.currentRun !== null &&
      normFsKey(this.currentRun.runDir) === normFsKey(run.runDir) &&
      this.currentRun.alive === run.alive &&
      this.currentRun.hasChangesJson === run.hasChangesJson &&
      this.currentRun.status === run.status;
    if (sameRun && !options?.refreshIfSame) {
      this.currentRun = run;
      return;
    }
    this.applyRun(run);
  }

  /**
   * Returns a read-only summary of unreviewed vs. kept files for a specific run
   * (supporting both live in-progress runs when currently tracked and finalized runs
   * with `changes.json`, including workspaceless `--scratch` runs).
   */
  public getRunReviewState(run: ParsedRun): RunChangeReviewSummary | null {
    const doc = this.loadChangesDocForRun(run);
    if (!doc) {
      return null;
    }
    const acceptedSet = this.getAcceptedSet(run.runId);
    const files: RunChangeReviewFile[] = [];
    for (const item of doc.modified ?? []) {
      files.push({ relPath: item.path, changeKind: 'modified', accepted: acceptedSet.has(item.path) });
    }
    for (const item of doc.added ?? []) {
      files.push({ relPath: item.path, changeKind: 'added', accepted: acceptedSet.has(item.path) });
    }
    for (const item of doc.deleted ?? []) {
      files.push({ relPath: item.path, changeKind: 'deleted', accepted: acceptedSet.has(item.path) });
    }
    if (files.length === 0) {
      return null;
    }
    let acceptedCount = 0;
    for (const f of files) {
      if (f.accepted) {
        acceptedCount += 1;
      }
    }
    return {
      unacceptedCount: files.length - acceptedCount,
      acceptedCount,
      totalCount: files.length,
      files,
    };
  }

  private loadChangesDocForRun(run: ParsedRun): ChangesDoc | null {
    if (this.currentRun && normFsKey(this.currentRun.runDir) === normFsKey(run.runDir) && this.currentChanges) {
      return this.currentChanges;
    }
    try {
      const changesFile = path.join(run.runDir, 'changes.json');
      if (fs.existsSync(changesFile)) {
        return safeReadJson<ChangesDoc>(changesFile);
      }
    } catch {
      // Ignore transient read errors
    }
    return null;
  }

  private computeUnacceptedFilesForRun(run: ParsedRun): string[] | undefined {
    if (this.currentRun && normFsKey(this.currentRun.runDir) === normFsKey(run.runDir) && this.currentChanges) {
      return Array.from(this.statesByRelPath.keys());
    }
    const doc = this.loadChangesDocForRun(run);
    const accepted = this.getAcceptedSet(run.runId);
    if (doc) {
      const all: string[] = [];
      for (const item of doc.modified ?? []) {
        if (!accepted.has(item.path)) {
          all.push(item.path);
        }
      }
      for (const item of doc.added ?? []) {
        if (!accepted.has(item.path)) {
          all.push(item.path);
        }
      }
      for (const item of doc.deleted ?? []) {
        if (!accepted.has(item.path)) {
          all.push(item.path);
        }
      }
      return all;
    }
    return accepted.size === 0 ? undefined : [];
  }

  /**
   * Called by RunMonitor whenever the list of runs refreshes.
   * Automatically follows the newest active run or newest run with changes relevant to this
   * window unless the user pinned an older run (while still switching automatically when a
   * brand-new relevant active run starts). Unrelated/empty windows stay quiet instead of
   * showing foreign SCM badges or spawning watchers on other workspaces.
   */
  public syncWithRuns(runs: ParsedRun[], workspaceFolders?: readonly string[]): void {
    if (runs.length === 0) {
      this.clearView();
      return;
    }

    const candidateRuns =
      workspaceFolders !== undefined
        ? runs.filter(r => isRunRelevantToWorkspaceForScm(r, workspaceFolders))
        : runs;

    const activeRun = candidateRuns.find(r => r.alive);
    if (activeRun && (!this.currentRun || this.currentRun.runId !== activeRun.runId)) {
      // Automatically switch to a newly active run so live changes appear immediately
      this.pinnedRunId = null;
      this.applyRun(activeRun);
      return;
    }

    if (this.pinnedRunId) {
      const pinned = runs.find(r => r.runId === this.pinnedRunId);
      if (pinned) {
        this.applyRun(pinned);
        return;
      }
      this.pinnedRunId = null;
    }

    if (candidateRuns.length === 0) {
      this.clearView();
      return;
    }

    const preferred =
      activeRun ??
      candidateRuns.find(r => (r.changeCounts?.total ?? 0) > 0 || r.hasChangesJson) ??
      candidateRuns[0];

    this.applyRun(preferred);
  }

  private applyRun(run: ParsedRun): void {
    this.currentRun = run;

    let doc: ChangesDoc | null = null;
    try {
      const changesFile = path.join(run.runDir, 'changes.json');
      if (fs.existsSync(changesFile)) {
        doc = safeReadJson<ChangesDoc>(changesFile);
        this.disposeLiveWatcher();
      } else if (run.alive && run.cwd && fs.existsSync(run.cwd)) {
        this.ensureLiveWatcher(run);
        const manifest = this.getOrLoadLiveManifest(run);
        if (manifest) {
          doc = detectLiveChanges(manifest);
        }
      } else {
        this.disposeLiveWatcher();
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[SCM] transient error reading changes for ${run.runId}: ${detail}`);
    }

    this.currentChanges = doc;
    this.rebuildResourceGroups();
  }

  private getOrLoadLiveManifest(run: ParsedRun): BaselineManifest | null {
    const cacheKey = `${run.runDir}::${run.cwd}`;
    if (this.liveManifestCache && this.liveManifestCache.key === cacheKey) {
      return this.liveManifestCache.manifest;
    }
    const manifest = loadOrBuildBaselineManifest(run.runDir, run.cwd);
    if (manifest) {
      this.liveManifestCache = { key: cacheKey, manifest };
    }
    return manifest;
  }

  private ensureLiveWatcher(run: ParsedRun): void {
    const cwdKey = normFsKey(run.cwd);
    if (this.liveWatcher && this.liveWatcherCwdKey === cwdKey) {
      return;
    }
    this.disposeLiveWatcher();
    this.liveWatcherCwdKey = cwdKey;

    const pattern = new vscode.RelativePattern(vscode.Uri.file(run.cwd), '**/*');
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const onFsEvent = (uri: vscode.Uri) => {
      const rel = path.relative(run.cwd, uri.fsPath);
      const segments = rel.split(/[\\/]/);
      if (segments.some(seg => SNAPSHOT_IGNORED_DIRS.has(seg.toLowerCase()))) {
        return;
      }
      if (this.liveDebounceTimer) {
        clearTimeout(this.liveDebounceTimer);
      }
      this.liveDebounceTimer = setTimeout(() => {
        try {
          if (this.currentRun && this.currentRun.alive) {
            // Reload manifest if _baseline_manifest.json was updated (e.g. client fs write)
            if (fs.existsSync(path.join(this.currentRun.runDir, '_baseline_manifest.json'))) {
              this.liveManifestCache = null;
            }
            const manifest = this.getOrLoadLiveManifest(this.currentRun);
            if (manifest) {
              this.currentChanges = detectLiveChanges(manifest);
              this.rebuildResourceGroups();
            }
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          this.output.appendLine(`[SCM] live watcher diff error: ${detail}`);
        }
      }, 250);
    };

    watcher.onDidCreate(onFsEvent);
    watcher.onDidChange(onFsEvent);
    watcher.onDidDelete(onFsEvent);
    this.liveWatcher = watcher;
  }

  private disposeLiveWatcher(): void {
    if (this.liveDebounceTimer) {
      clearTimeout(this.liveDebounceTimer);
      this.liveDebounceTimer = null;
    }
    if (this.liveWatcher) {
      this.liveWatcher.dispose();
      this.liveWatcher = null;
    }
    this.liveWatcherCwdKey = null;
    this.liveManifestCache = null;
  }

  private clearView(): void {
    this.disposeLiveWatcher();
    this.currentRun = null;
    this.currentChanges = null;
    this.modifiedGroup.resourceStates = [];
    this.addedGroup.resourceStates = [];
    this.deletedGroup.resourceStates = [];
    this.scm.count = 0;
    this.quickDiffByFsKey.clear();
    this.statesByRelPath.clear();
    this.emitUpdateIfChanged('empty');
  }

  private emitUpdateIfChanged(signature: string): void {
    if (signature === this.lastEmittedSignature) {
      return;
    }
    this.lastEmittedSignature = signature;
    this.onDidUpdateEmitter.fire();
  }

  private rebuildResourceGroups(): void {
    this.quickDiffByFsKey.clear();
    this.statesByRelPath.clear();

    const run = this.currentRun;
    const doc = this.currentChanges;
    if (!run || !doc) {
      this.modifiedGroup.resourceStates = [];
      this.addedGroup.resourceStates = [];
      this.deletedGroup.resourceStates = [];
      this.scm.count = 0;
      this.emitUpdateIfChanged(run ? `nodoc:${run.runId}:${run.alive ? 1 : 0}` : 'empty');
      return;
    }

    const accepted = this.getAcceptedSet(run.runId);
    const cwd = doc.cwd || run.cwd;
    const shortTitle = run.briefTitle
      ? run.briefTitle.slice(0, 30) + (run.briefTitle.length > 30 ? '…' : '')
      : run.runId;
    const tag = run.alive ? vscode.l10n.t('{0} · live', shortTitle) : shortTitle;

    this.modifiedGroup.label = vscode.l10n.t('Modified ({0})', tag);
    this.addedGroup.label = vscode.l10n.t('Added ({0})', tag);
    this.deletedGroup.label = vscode.l10n.t('Deleted ({0})', tag);

    const makeState = (item: FileChangeItem, kind: 'added' | 'modified' | 'deleted'): AgyResourceState => {
      const absFile = path.join(cwd, ...item.path.split('/'));
      const fileUri = vscode.Uri.file(absFile);

      const leftUri = buildBaselineUri(
        run.runDir,
        item.path,
        kind === 'added' ? 'added' : kind,
        item.baseline_path,
      );
      const rightUri =
        kind === 'deleted'
          ? buildBaselineUri(run.runDir, item.path, 'deleted-after')
          : fileUri;

      const badge = kind === 'added' ? 'A' : kind === 'modified' ? 'M' : 'D';
      const tooltipParts = [`[${badge}] ${item.path} (${run.runId})`];
      if (typeof item.lines_added === 'number' || typeof item.lines_deleted === 'number') {
        tooltipParts.push(
          vscode.l10n.t('+{0} / -{1} lines', item.lines_added ?? 0, item.lines_deleted ?? 0),
        );
      }

      const state: AgyResourceState = {
        resourceUri: fileUri,
        runId: run.runId,
        runDir: run.runDir,
        cwd,
        relPath: item.path,
        changeKind: kind,
        leftUri,
        rightUri,
        contextValue: `agyChange.${kind}`,
        decorations: {
          strikeThrough: kind === 'deleted',
          tooltip: tooltipParts.join(' — '),
        },
        command: {
          command: 'antigravity.openFileDiff',
          title: vscode.l10n.t('Open Diff Against Baseline'),
          arguments: [
            {
              relPath: item.path,
              changeKind: kind,
              leftUri,
              rightUri,
              runId: run.runId,
            },
          ],
        },
      };
      return state;
    };

    const modStates: AgyResourceState[] = [];
    for (const item of doc.modified ?? []) {
      if (accepted.has(item.path)) {
        continue;
      }
      const st = makeState(item, 'modified');
      modStates.push(st);
      this.statesByRelPath.set(item.path, st);
      this.quickDiffByFsKey.set(normFsKey(st.resourceUri.fsPath), st.leftUri);
    }

    const addStates: AgyResourceState[] = [];
    for (const item of doc.added ?? []) {
      if (accepted.has(item.path)) {
        continue;
      }
      const st = makeState(item, 'added');
      addStates.push(st);
      this.statesByRelPath.set(item.path, st);
      this.quickDiffByFsKey.set(normFsKey(st.resourceUri.fsPath), st.leftUri);
    }

    const delStates: AgyResourceState[] = [];
    for (const item of doc.deleted ?? []) {
      if (accepted.has(item.path)) {
        continue;
      }
      const st = makeState(item, 'deleted');
      delStates.push(st);
      this.statesByRelPath.set(item.path, st);
    }

    this.modifiedGroup.resourceStates = modStates;
    this.addedGroup.resourceStates = addStates;
    this.deletedGroup.resourceStates = delStates;
    this.scm.count = modStates.length + addStates.length + delStates.length;

    const sig = [
      run.runId,
      run.alive ? '1' : '0',
      doc.counts.added,
      doc.counts.modified,
      doc.counts.deleted,
      modStates.map(s => s.relPath).join(','),
      addStates.map(s => s.relPath).join(','),
      delStates.map(s => s.relPath).join(','),
    ].join('|');

    if (sig !== this.lastEmittedSignature) {
      this.baselineProvider.refreshOpenBaselineDocuments();
      this.emitUpdateIfChanged(sig);
    }
  }

  public async openFileDiff(arg?: Partial<AgyResourceState> | vscode.Uri): Promise<void> {
    const resolved = this.resolveStateArg(arg);
    if (!resolved) {
      return;
    }
    const kindTitle =
      resolved.changeKind === 'added'
        ? vscode.l10n.t('Added by Antigravity')
        : resolved.changeKind === 'deleted'
          ? vscode.l10n.t('Deleted by Antigravity')
          : vscode.l10n.t('Antigravity Baseline ↔ Current');
    const title = `${resolved.relPath} (${kindTitle})`;
    await vscode.commands.executeCommand('vscode.diff', resolved.leftUri, resolved.rightUri, title);
  }

  public async openChangedFile(arg?: Partial<AgyResourceState> | vscode.Uri): Promise<void> {
    const resolved = this.resolveStateArg(arg);
    if (!resolved) {
      return;
    }
    if (resolved.changeKind === 'deleted' || !fs.existsSync(resolved.resourceUri.fsPath)) {
      await this.openFileDiff(resolved);
      return;
    }
    const result = await openFileWithFallback(
      resolved.resourceUri.fsPath,
      {
        openWithAssociation: async (fp, opts) => {
          await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(fp), { preview: opts.preview });
        },
        openAsTextDocument: async (fp, opts) => {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(fp));
          await vscode.window.showTextDocument(doc, { preview: opts.preview });
        },
        onFallback: (fp, err) => {
          this.output.appendLine(
            `[OpenFile] vscode.open failed for ${fp} (${err instanceof Error ? err.message : String(err)}); falling back to text editor.`,
          );
        },
      },
      { preview: false },
    );
    if (!result.ok) {
      void vscode.window.showErrorMessage(
        result.error || vscode.l10n.t('Failed to open {0}.', resolved.relPath),
      );
    }
  }

  public async openAllChanges(): Promise<void> {
    const states = Array.from(this.statesByRelPath.values());
    if (!this.currentRun || states.length === 0) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('No unreviewed Antigravity changes to display.'),
      );
      return;
    }

    const triples: Array<[vscode.Uri, vscode.Uri | undefined, vscode.Uri | undefined]> = states.map(st => [
      st.resourceUri,
      st.leftUri,
      st.rightUri,
    ]);

    const title = vscode.l10n.t('Antigravity Changes ({0})', this.currentRun.runId);
    try {
      await vscode.commands.executeCommand('vscode.changes', title, triples);
    } catch {
      // Fallback if vscode.changes fails in an older host
      for (const st of states.slice(0, 10)) {
        await this.openFileDiff(st);
      }
    }
  }

  public async keepFile(arg?: Partial<AgyResourceState> | vscode.Uri): Promise<void> {
    if (!this.currentRun) {
      return;
    }
    const st = this.resolveStateArg(arg);
    if (!st) {
      return;
    }
    await this.addAcceptedPaths(this.currentRun.runId, [st.relPath]);
    this.rebuildResourceGroups();
  }

  public async keepAll(targetRun?: ParsedRun): Promise<void> {
    const run = targetRun ?? this.currentRun;
    if (!run) {
      return;
    }
    const unaccepted = this.computeUnacceptedFilesForRun(run) ?? [];
    if (unaccepted.length === 0) {
      return;
    }
    await this.addAcceptedPaths(run.runId, unaccepted);
    if (this.currentRun && normFsKey(this.currentRun.runDir) === normFsKey(run.runDir)) {
      this.rebuildResourceGroups();
    } else {
      this.onDidUpdateEmitter.fire();
    }
    void vscode.window.setStatusBarMessage(
      vscode.l10n.t('AGY: Kept {0} change(s) for {1}.', unaccepted.length, run.runId),
      4000,
    );
  }

  public async restoreDismissedChanges(targetRun?: ParsedRun): Promise<void> {
    const run = targetRun ?? this.currentRun;
    if (!run) {
      return;
    }
    const store = this.readAcceptedStore();
    delete store[run.runId];
    await this.context.globalState.update(ACCEPTED_STATE_KEY, store);
    if (this.currentRun && normFsKey(this.currentRun.runDir) === normFsKey(run.runDir)) {
      this.rebuildResourceGroups();
    } else {
      this.onDidUpdateEmitter.fire();
    }
  }

  public async openFileDiffByRelPath(run: ParsedRun, relPath: string): Promise<void> {
    if (!relPath) {
      return;
    }
    if (!this.currentRun || normFsKey(this.currentRun.runDir) !== normFsKey(run.runDir)) {
      this.syncExplicitRun(run);
    }
    const existing = this.statesByRelPath.get(relPath);
    if (existing) {
      await this.openFileDiff(existing);
      return;
    }
    // File may already be Kept (accepted): still allow inspecting its diff against baseline
    const doc = this.loadChangesDocForRun(run);
    if (!doc) {
      return;
    }
    const cwd = doc.cwd || run.cwd;
    const findItem = (
      list: readonly FileChangeItem[] | undefined,
      kind: 'added' | 'modified' | 'deleted',
    ): { item: FileChangeItem; kind: 'added' | 'modified' | 'deleted' } | null => {
      const hit = (list ?? []).find(i => i.path === relPath);
      return hit ? { item: hit, kind } : null;
    };
    const match =
      findItem(doc.modified, 'modified') ??
      findItem(doc.added, 'added') ??
      findItem(doc.deleted, 'deleted');
    if (!match) {
      return;
    }
    const absFile = path.join(cwd, ...match.item.path.split('/'));
    const fileUri = vscode.Uri.file(absFile);
    const leftUri = buildBaselineUri(
      run.runDir,
      match.item.path,
      match.kind === 'added' ? 'added' : match.kind,
      match.item.baseline_path,
    );
    const rightUri =
      match.kind === 'deleted'
        ? buildBaselineUri(run.runDir, match.item.path, 'deleted-after')
        : fileUri;
    await this.openFileDiff({
      resourceUri: fileUri,
      runId: run.runId,
      runDir: run.runDir,
      cwd,
      relPath: match.item.path,
      changeKind: match.kind,
      leftUri,
      rightUri,
    });
  }

  public async keepFileByRelPath(run: ParsedRun, relPath: string): Promise<void> {
    if (!relPath) {
      return;
    }
    await this.addAcceptedPaths(run.runId, [relPath]);
    if (this.currentRun && normFsKey(this.currentRun.runDir) === normFsKey(run.runDir)) {
      this.rebuildResourceGroups();
    } else {
      this.onDidUpdateEmitter.fire();
    }
  }

  public async undoFileByRelPath(run: ParsedRun, relPath: string): Promise<void> {
    if (!relPath) {
      return;
    }
    if (run.alive) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t(
          'Run {0} is still running. Wait for it to finish or cancel it before reverting.',
          run.runId,
        ),
      );
      return;
    }
    await this.executeUndo(run, [relPath]);
  }

  public async undoFile(arg?: Partial<AgyResourceState> | vscode.Uri): Promise<void> {
    if (!this.currentRun) {
      return;
    }
    if (this.currentRun.alive) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t(
          'Run {0} is still running. Wait for it to finish or cancel it before reverting.',
          this.currentRun.runId,
        ),
      );
      return;
    }
    const st = this.resolveStateArg(arg);
    if (!st) {
      return;
    }
    await this.executeUndo(this.currentRun, [st.relPath]);
  }

  public async undoAll(target?: string | ParsedRun): Promise<void> {
    let run: ParsedRun | null = null;
    if (target && typeof target === 'object') {
      run = target;
    } else if (typeof target === 'string' && target.trim()) {
      const trimmed = target.trim();
      if (this.currentRun && normFsKey(trimmed) === normFsKey(this.currentRun.runDir)) {
        run = this.currentRun;
      } else {
        // Parse live metadata from disk so workspaceless/unselected runs work even when
        // `this.currentRun` is null and `run.alive` is NEVER fabricated as false.
        run = parseRunDirectory(trimmed);
      }
    } else {
      run = this.currentRun;
    }

    if (!run) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('No Antigravity run selected.'),
      );
      return;
    }
    if (run.alive) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t(
          'Run {0} is still running. Wait for it to finish or cancel it before reverting.',
          run.runId,
        ),
      );
      return;
    }

    // Always honor Kept (`accepted`) files for `run`, even when an explicit runDir/run was passed.
    const filesToUndo = this.computeUnacceptedFilesForRun(run);
    if (filesToUndo !== undefined && filesToUndo.length === 0) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('No unreviewed changes left to undo in this run.'),
      );
      return;
    }
    await this.executeUndo(run, filesToUndo);
  }

  private async executeUndo(run: ParsedRun, files?: string[]): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('antigravityBridge');
    const runnerScriptPath = cfg.get<string>('runnerScriptPath', '');

    try {
      const result = await invokeAgyRevert({
        runDir: run.runDir,
        files,
        runnerScriptPath,
      });

      if (result.status === 'ok') {
        const revertedPaths = result.reverted.map(r => r.path);
        await this.addAcceptedPaths(run.runId, revertedPaths);
        if (this.currentRun && normFsKey(this.currentRun.runDir) === normFsKey(run.runDir)) {
          this.rebuildResourceGroups();
        } else {
          this.onDidUpdateEmitter.fire();
        }
        this.output.appendLine(
          `[Revert ${run.runId}] Reverted ${revertedPaths.length} file(s): ${revertedPaths.join(', ')}`,
        );
        void vscode.window.showInformationMessage(
          vscode.l10n.t('Reverted {0} file(s) from run {1} to baseline.', revertedPaths.length, run.runId),
        );
        return;
      }

      const msg = formatRevertRefusalMessage(result);
      this.output.appendLine(`[Revert ${run.runId}] ${msg}`);
      const firstRefused = result.refused[0]?.path;
      const st = firstRefused ? this.statesByRelPath.get(firstRefused) : undefined;

      if (st) {
        const openDiffLabel = vscode.l10n.t('Open Diff');
        const action = await vscode.window.showWarningMessage(msg, openDiffLabel);
        if (action === openDiffLabel) {
          await this.openFileDiff(st);
        }
      } else {
        void vscode.window.showWarningMessage(msg);
      }
    } catch (err) {
      const errMsg = vscode.l10n.t('Undo failed: {0}', (err as Error).message);
      this.output.appendLine(`[Revert ${run.runId}] ${errMsg}`);
      void vscode.window.showErrorMessage(errMsg);
    }
  }

  private resolveStateArg(arg?: Partial<AgyResourceState> | vscode.Uri): AgyResourceState | undefined {
    if (!arg) {
      const activeEditor = vscode.window.activeTextEditor;
      if (activeEditor && activeEditor.document.uri.scheme === 'file' && this.currentRun) {
        const rel = path
          .relative(this.currentRun.cwd, activeEditor.document.uri.fsPath)
          .split(path.sep)
          .join('/');
        return this.statesByRelPath.get(rel);
      }
      return undefined;
    }
    if (arg instanceof vscode.Uri) {
      if (!this.currentRun) {
        return undefined;
      }
      const rel = path.relative(this.currentRun.cwd, arg.fsPath).split(path.sep).join('/');
      return this.statesByRelPath.get(rel);
    }
    if (arg.relPath && this.statesByRelPath.has(arg.relPath)) {
      return this.statesByRelPath.get(arg.relPath);
    }
    if (arg.leftUri && arg.rightUri && arg.relPath && arg.changeKind) {
      return arg as AgyResourceState;
    }
    return undefined;
  }

  private readAcceptedStore(): Record<string, string[]> {
    const raw = this.context.globalState.get<Record<string, string[]>>(ACCEPTED_STATE_KEY);
    return raw && typeof raw === 'object' ? { ...raw } : {};
  }

  private getAcceptedSet(runId: string): Set<string> {
    const store = this.readAcceptedStore();
    return new Set<string>(Array.isArray(store[runId]) ? store[runId] : []);
  }

  private async addAcceptedPaths(runId: string, paths: string[]): Promise<void> {
    const store = this.readAcceptedStore();
    const cur = new Set<string>(Array.isArray(store[runId]) ? store[runId] : []);
    for (const p of paths) {
      cur.add(p);
    }
    delete store[runId];
    store[runId] = Array.from(cur);

    const keys = Object.keys(store);
    while (keys.length > MAX_STORED_RUN_STATES) {
      const oldest = keys.shift();
      if (oldest) {
        delete store[oldest];
      }
    }
    await this.context.globalState.update(ACCEPTED_STATE_KEY, store);
  }

  public dispose(): void {
    this.disposeLiveWatcher();
    this.onDidUpdateEmitter.dispose();
    this.scm.dispose();
  }
}
