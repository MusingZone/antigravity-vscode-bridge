import * as fs from 'fs';
import * as path from 'path';
import { t } from './l10n';

export type FileOpenStrategy = 'vscode.open' | 'textDocument';

/**
 * File extensions that should be opened via `vscode.open` so VS Code honors
 * user `workbench.editorAssociations` (for example opening `*.md` in
 * `vscode.markdown.preview.editor`) instead of forcing a plain text editor.
 */
export const EDITOR_ASSOCIATION_EXTENSIONS = new Set<string>([
  '.md',
  '.markdown',
  '.mdown',
  '.mkd',
  '.copilotmd',
  '.mdx',
  '.html',
  '.htm',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.pdf',
]);

export function selectFileOpenStrategy(filePath: string): FileOpenStrategy {
  const ext = path.extname(filePath || '').toLowerCase();
  if (EDITOR_ASSOCIATION_EXTENSIONS.has(ext)) {
    return 'vscode.open';
  }
  return 'textDocument';
}

export function resolveBriefFilePath(runDir: string): string | null {
  const fullBrief = path.join(runDir, 'brief-full.md');
  if (fs.existsSync(fullBrief)) {
    return fullBrief;
  }
  const brief = path.join(runDir, 'brief.md');
  if (fs.existsSync(brief)) {
    return brief;
  }
  return null;
}

export function resolveResponseFilePath(runDir: string): string | null {
  const resp = path.join(runDir, 'response.md');
  return fs.existsSync(resp) ? resp : null;
}

export interface FileOpenExecutor {
  existsSync?: (filePath: string) => boolean;
  openWithAssociation: (filePath: string, options: { preview: boolean }) => Promise<void>;
  openAsTextDocument: (filePath: string, options: { preview: boolean }) => Promise<void>;
  onFallback?: (filePath: string, err: unknown) => void;
}

export interface FileOpenResult {
  ok: boolean;
  openedWith?: 'vscode.open' | 'textDocument';
  usedFallback?: boolean;
  error?: string;
}

/**
 * Opens a file reliably: verifies existence first, uses `preview: false` so user-opened
 * artifacts (brief/response/progress links) open cleanly as durable tabs, and falls back
 * from `vscode.open` to a plain text editor if an associated custom editor fails.
 */
export async function openFileWithFallback(
  filePath: string,
  executor: FileOpenExecutor,
  options?: { preview?: boolean },
): Promise<FileOpenResult> {
  const cleanPath = (filePath || '').trim();
  if (!cleanPath) {
    return { ok: false, error: t('File path is empty.') };
  }
  const exists = executor.existsSync ?? fs.existsSync;
  if (!exists(cleanPath)) {
    return { ok: false, error: t('File does not exist: {0}', cleanPath) };
  }

  const preview = options?.preview ?? false;
  const strategy = selectFileOpenStrategy(cleanPath);

  if (strategy === 'vscode.open') {
    try {
      await executor.openWithAssociation(cleanPath, { preview });
      return { ok: true, openedWith: 'vscode.open', usedFallback: false };
    } catch (assocErr) {
      executor.onFallback?.(cleanPath, assocErr);
      try {
        await executor.openAsTextDocument(cleanPath, { preview });
        return { ok: true, openedWith: 'textDocument', usedFallback: true };
      } catch (textErr) {
        const msg1 = assocErr instanceof Error ? assocErr.message : String(assocErr);
        const msg2 = textErr instanceof Error ? textErr.message : String(textErr);
        return {
          ok: false,
          error: t('Failed to open {0}: {1} (after vscode.open error: {2})', path.basename(cleanPath), msg2, msg1),
        };
      }
    }
  }

  try {
    await executor.openAsTextDocument(cleanPath, { preview });
    return { ok: true, openedWith: 'textDocument', usedFallback: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: t('Failed to open {0}: {1}', path.basename(cleanPath), msg) };
  }
}
