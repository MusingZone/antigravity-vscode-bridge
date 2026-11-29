import * as fs from 'fs';
import * as vscode from 'vscode';
import { resolveBaselineFileOnDisk } from './core/snapshot';

export const BASELINE_SCHEME = 'agy-baseline';

export type BaselineUriKind = 'added' | 'modified' | 'deleted' | 'deleted-after';

export function buildBaselineUri(
  runDir: string,
  relPosixPath: string,
  kind: BaselineUriKind,
  explicitBaselineRel?: string | null,
): vscode.Uri {
  const cleanRel = relPosixPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const params = new URLSearchParams();
  params.set('runDir', runDir);
  params.set('kind', kind);
  if (explicitBaselineRel) {
    params.set('baselineRel', explicitBaselineRel);
  }
  return vscode.Uri.from({
    scheme: BASELINE_SCHEME,
    path: `/${cleanRel}`,
    query: params.toString(),
  });
}

export class AntigravityBaselineContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.onDidChangeEmitter.event;

  public provideTextDocumentContent(uri: vscode.Uri): string {
    const params = new URLSearchParams(uri.query);
    const kind = (params.get('kind') || 'modified') as BaselineUriKind;
    if (kind === 'added' || kind === 'deleted-after') {
      return '';
    }
    const runDir = params.get('runDir') || '';
    const baselineRel = params.get('baselineRel') || undefined;
    const relPosixPath = uri.path.replace(/^\/+/, '');
    if (!runDir || !relPosixPath) {
      return '';
    }

    const diskFile = resolveBaselineFileOnDisk(runDir, relPosixPath, baselineRel);
    if (!diskFile) {
      return '';
    }
    try {
      return fs.readFileSync(diskFile, 'utf8');
    } catch {
      return '';
    }
  }

  public fireDidChange(uri: vscode.Uri): void {
    this.onDidChangeEmitter.fire(uri);
  }

  public refreshOpenBaselineDocuments(): void {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === BASELINE_SCHEME) {
        this.onDidChangeEmitter.fire(doc.uri);
      }
    }
  }

  public dispose(): void {
    this.onDidChangeEmitter.dispose();
  }
}
