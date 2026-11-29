import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import {
  resolveBriefFilePath,
  resolveResponseFilePath,
  selectFileOpenStrategy,
} from '../../core/fileOpenStrategy';
import {
  formatCompactModelLabel,
  formatTokenCount,
} from '../../core/liveProgressModel';
import { extractBriefTitle } from '../../core/runParser';

describe('file opening strategy (workbench.editorAssociations)', () => {
  it('routes Markdown and previewable files through vscode.open while keeping logs/json in textDocument', () => {
    assert.equal(selectFileOpenStrategy('C:\\runs\\r1\\brief.md'), 'vscode.open');
    assert.equal(selectFileOpenStrategy('C:\\runs\\r1\\response.MD'), 'vscode.open');
    assert.equal(selectFileOpenStrategy('C:\\runs\\r1\\notes.copilotmd'), 'vscode.open');
    assert.equal(selectFileOpenStrategy('C:\\runs\\r1\\report.html'), 'vscode.open');
    assert.equal(selectFileOpenStrategy('C:\\runs\\r1\\stderr-1.log'), 'textDocument');
    assert.equal(selectFileOpenStrategy('C:\\runs\\r1\\summary.json'), 'textDocument');
    assert.equal(selectFileOpenStrategy('C:\\runs\\r1\\progress.jsonl'), 'textDocument');
    assert.equal(selectFileOpenStrategy('C:\\runs\\r1\\changes.diff'), 'textDocument');
  });

  it('prefers brief-full.md over brief.md and resolves response.md cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-opener-'));
    try {
      assert.equal(resolveBriefFilePath(tmpDir), null);
      assert.equal(resolveResponseFilePath(tmpDir), null);

      fs.writeFileSync(path.join(tmpDir, 'brief.md'), '# Short brief\n', 'utf8');
      assert.equal(resolveBriefFilePath(tmpDir), path.join(tmpDir, 'brief.md'));

      fs.writeFileSync(path.join(tmpDir, 'brief-full.md'), '# Full brief\n', 'utf8');
      assert.equal(resolveBriefFilePath(tmpDir), path.join(tmpDir, 'brief-full.md'));

      fs.writeFileSync(path.join(tmpDir, 'response.md'), 'Done.\n', 'utf8');
      assert.equal(resolveResponseFilePath(tmpDir), path.join(tmpDir, 'response.md'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('compact formatting and brief titles', () => {
  it('formats compact model labels and token counts cleanly', () => {
    assert.equal(formatCompactModelLabel('gemini-2.5-pro-xhigh'), 'pro-xhigh');
    assert.equal(formatCompactModelLabel('gemini-2.5-flash-high'), 'flash-high');
    assert.equal(formatTokenCount(850), '850');
    assert.equal(formatTokenCount(1460), '1.5k');
    assert.equal(formatTokenCount(1_250_000), '1.3M');
  });

  it('extracts readable brief titles stripping markdown headers and leading slash directives', () => {
    assert.equal(extractBriefTitle('# Task: fix brief preview\n\nDetails...'), 'Task: fix brief preview');
    assert.equal(extractBriefTitle('/plan Add viewsWelcome to Runs view\nBody'), 'Add viewsWelcome to Runs view');
    assert.equal(extractBriefTitle('/swarm\n\n## Multi-agent refactor\nBody'), 'Multi-agent refactor');
    assert.equal(extractBriefTitle('   \n---\nActual first line here'), 'Actual first line here');
    assert.equal(extractBriefTitle(''), null);

    // Titles longer than the old 52-char cap are preserved cleanly up to the default 160-char ceiling
    const probeTitle =
      'Diagnostic probe only. Do not edit any files. Run echo hello and report the exact working directory and timing.';
    assert.ok(probeTitle.length > 100 && probeTitle.length <= 160);
    assert.equal(extractBriefTitle(probeTitle), probeTitle);

    // Very long single-line briefs still cap cleanly with ellipsis
    const hugeTitle = 'A'.repeat(200);
    const capped = extractBriefTitle(hugeTitle);
    assert.ok(capped);
    assert.equal(capped.length, 160);
    assert.ok(capped.endsWith('…'));

    // Explicit custom maxLen override continues to work
    assert.equal(extractBriefTitle('Diagnostic probe only. Do not edit any files.', 20), 'Diagnostic probe on…');
  });
});
