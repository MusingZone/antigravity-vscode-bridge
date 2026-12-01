import * as fs from 'fs';
import {
  CliLookupResult,
  expandEnvPath,
  findAgyCliExecutable,
  getDefaultRunsDir,
  getSkillExportTargets,
  isUnsupportedWindowsShim,
  PathResolveOptions,
  resolveBundledRunnerPath,
  resolveBundledSkillPath,
} from './paths';

export interface SetupCheckInput {
  extensionPath: string;
  workspaceFolders: readonly string[];
  configuredCliPath?: string;
  configuredRunsDir?: string;
  configuredRunnerScriptPath?: string;
  configuredDefaultModel?: string;
  cliVersion?: string | null;
  cliVersionError?: string | null;
  pathOptions?: PathResolveOptions & { fileExistsFn?: (p: string) => boolean };
}

export interface SetupCheckReport {
  okForMonitoring: boolean;
  okForExecution: boolean;
  cli: CliLookupResult & { unsupportedShim: boolean; version: string | null; versionError: string | null };
  runsDir: { path: string; exists: boolean; custom: boolean };
  undo: { mode: 'built-in' | 'custom'; scriptPath: string | null; scriptExists: boolean };
  bundledRunner: { path: string; exists: boolean };
  bundledSkill: { path: string; exists: boolean };
  exportedSkills: Array<{ scope: 'workspace' | 'personal'; skillFile: string; exists: boolean }>;
  defaultModel: string | null;
  summaryLines: string[];
}

export function buildSetupCheckReport(input: SetupCheckInput): SetupCheckReport {
  const cliLookup = findAgyCliExecutable(input.configuredCliPath, input.pathOptions);
  const runsDirPath = getDefaultRunsDir(input.configuredRunsDir, input.pathOptions);
  const runsDirExists = fs.existsSync(runsDirPath);

  const customUndoRaw = input.configuredRunnerScriptPath?.trim() || '';
  const customUndoPath = customUndoRaw ? expandEnvPath(customUndoRaw, input.pathOptions) : '';
  const undoMode: 'built-in' | 'custom' = customUndoPath ? 'custom' : 'built-in';
  const customUndoExists = customUndoPath ? fs.existsSync(customUndoPath) : false;

  const bundledRunnerPath = resolveBundledRunnerPath(input.extensionPath);
  const bundledRunnerExists = fs.existsSync(bundledRunnerPath);
  const bundledSkillPath = resolveBundledSkillPath(input.extensionPath);
  const bundledSkillExists = fs.existsSync(bundledSkillPath);

  const exportTargets = getSkillExportTargets(input.workspaceFolders, input.pathOptions);
  const exportedSkills = exportTargets.map(tgt => ({
    scope: tgt.scope,
    skillFile: tgt.skillFile,
    exists: fs.existsSync(tgt.skillFile),
  }));

  const platform = input.pathOptions?.platform ?? process.platform;
  const unsupportedShim = Boolean(
    cliLookup.found && cliLookup.executablePath && isUnsupportedWindowsShim(cliLookup.executablePath, platform),
  );
  const defaultModel = input.configuredDefaultModel?.trim() || null;
  const okForMonitoring = true;
  const okForExecution = cliLookup.found && !unsupportedShim && bundledRunnerExists;

  const cliStatusLine = !cliLookup.found
    ? `NOT FOUND (${cliLookup.error || 'install agy CLI or set antigravityBridge.cliPath'})`
    : unsupportedShim
      ? `UNSUPPORTED SHIM (${cliLookup.executablePath}, source=${cliLookup.source} — point antigravityBridge.cliPath to agy.exe directly)`
      : `FOUND (${cliLookup.executablePath}, source=${cliLookup.source}${input.cliVersion ? `, version=${input.cliVersion}` : ''})`;

  const summaryLines: string[] = [
    '=== Antigravity Bridge Setup Check ===',
    `Antigravity CLI (agy): ${cliStatusLine}`,
  ];
  if (input.cliVersionError) {
    summaryLines.push(`  Version probe note: ${input.cliVersionError}`);
  }
  summaryLines.push(
    `Bundled portable runner: ${bundledRunnerExists ? `OK (${bundledRunnerPath})` : `MISSING (${bundledRunnerPath})`}`,
    `Watched runs directory: ${runsDirPath} (${runsDirExists ? 'exists' : 'will be created on first run'}${input.configuredRunsDir?.trim() ? ', custom' : ', default'})`,
    `SHA-256 Undo mode: ${
      undoMode === 'built-in'
        ? 'Built-in Node.js verifier (no Python or external script required)'
        : `Custom runner script (${customUndoPath} — ${customUndoExists ? 'exists' : 'NOT FOUND'})`
    }`,
    `Default model override: ${defaultModel || '(none — uses agy CLI default)'}`,
    `Bundled /gemini skill (contributes.chatSkills — Editor Chat & Agents Window): ${bundledSkillExists ? `OK (${bundledSkillPath})` : `MISSING (${bundledSkillPath})`}`,
    'Standalone /gemini skill exports (optional — needed for terminal Copilot CLI):',
  );
  for (const exp of exportedSkills) {
    summaryLines.push(`  - [${exp.scope}] ${exp.skillFile}: ${exp.exists ? 'installed' : 'not exported'}`);
  }
  summaryLines.push(
    '',
    'Chat surface & configuration notes:',
    '  - VS Code Editor Chat (Copilot harness or Local harness >= 1.109): type `/gemini <task>` (not `@Gem`, which triggers file suggestions in Copilot harness).',
    '  - VS Code Agents Window: `/gemini <task>` works out of the box via the extension (also use "Antigravity: Open Chat Task View"); export once only if using standalone terminal Copilot CLI too.',
    '  - Terminal Copilot CLI: run "Antigravity: Export /gemini Skill for Agents Window & CLI" once, then invoke `/gemini <task>`.',
    '  - Without Copilot Chat: run "Antigravity: Run Task with Antigravity CLI" from the Command Palette or Runs view.',
    '  - Shell /gemini runs use AGY_EXE, PATH, or standard install paths (and AGY_RUN_RUNS_DIR / --runs-dir); antigravityBridge.cliPath configures VS Code commands directly.',
  );

  return {
    okForMonitoring,
    okForExecution,
    cli: {
      ...cliLookup,
      unsupportedShim,
      version: input.cliVersion ?? null,
      versionError: input.cliVersionError ?? null,
    },
    runsDir: {
      path: runsDirPath,
      exists: runsDirExists,
      custom: Boolean(input.configuredRunsDir?.trim()),
    },
    undo: {
      mode: undoMode,
      scriptPath: customUndoPath || null,
      scriptExists: customUndoExists,
    },
    bundledRunner: {
      path: bundledRunnerPath,
      exists: bundledRunnerExists,
    },
    bundledSkill: {
      path: bundledSkillPath,
      exists: bundledSkillExists,
    },
    exportedSkills,
    defaultModel,
    summaryLines,
  };
}
