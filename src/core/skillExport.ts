import * as fs from 'fs';
import * as path from 'path';

export interface ParsedSkillFrontmatter {
  name: string | null;
  description: string | null;
  userInvocable: boolean | null;
  disableModelInvocation: boolean | null;
  argumentHint: string | null;
}

export interface SkillExportResult {
  status: 'exported' | 'exists' | 'error';
  skillDir: string;
  skillFile: string;
  runnerFile: string;
  detail?: string;
}

const BUNDLED_RUNNER_REL = '../../resources/runner/agy-bridge-runner.mjs';
const EXPORTED_RUNNER_REL = './scripts/agy-bridge-runner.mjs';

/**
 * Parses the leading YAML frontmatter block of a `SKILL.md` file without external YAML deps.
 */
export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
  const result: ParsedSkillFrontmatter = {
    name: null,
    description: null,
    userInvocable: null,
    disableModelInvocation: null,
    argumentHint: null,
  };
  const m = markdown.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) {
    return result;
  }
  const lines = m[1].split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const idx = line.indexOf(':');
    if (idx <= 0) {
      continue;
    }
    const key = line.slice(0, idx).trim();
    const rawVal = line.slice(idx + 1).trim();
    const val = rawVal.replace(/^['"](.*)['"]$/, '$1').trim();
    if (key === 'name') {
      result.name = val;
    } else if (key === 'description') {
      result.description = val;
    } else if (key === 'argument-hint') {
      result.argumentHint = val;
    } else if (key === 'user-invocable') {
      if (val === 'true') {
        result.userInvocable = true;
      } else if (val === 'false') {
        result.userInvocable = false;
      }
    } else if (key === 'disable-model-invocation') {
      if (val === 'true') {
        result.disableModelInvocation = true;
      } else if (val === 'false') {
        result.disableModelInvocation = false;
      }
    }
  }
  return result;
}

/**
 * Normalizes any legacy bundled runner path in `SKILL.md` to the skill-relative
 * `./scripts/agy-bridge-runner.mjs` path (bundled and exported skills now both use this layout).
 */
export function rewriteSkillForStandaloneExport(skillMarkdown: string): string {
  return skillMarkdown.split(BUNDLED_RUNNER_REL).join(EXPORTED_RUNNER_REL);
}

/**
 * Exports the bundled `/gemini` Agent Skill and its portable runner script into a standalone
 * skill folder (`<targetDir>/SKILL.md` and `<targetDir>/scripts/agy-bridge-runner.mjs`).
 *
 * Refuses to overwrite an existing `SKILL.md` unless `overwrite: true` is explicitly passed.
 */
export function exportStandaloneGeminiSkill(options: {
  bundledSkillPath: string;
  bundledRunnerPath: string;
  targetSkillDir: string;
  overwrite?: boolean;
}): SkillExportResult {
  const skillDir = path.resolve(options.targetSkillDir);
  const skillFile = path.join(skillDir, 'SKILL.md');
  const scriptsDir = path.join(skillDir, 'scripts');
  const runnerFile = path.join(scriptsDir, 'agy-bridge-runner.mjs');

  if (!fs.existsSync(options.bundledSkillPath)) {
    return {
      status: 'error',
      skillDir,
      skillFile,
      runnerFile,
      detail: `Bundled SKILL.md not found: ${options.bundledSkillPath}`,
    };
  }
  if (!fs.existsSync(options.bundledRunnerPath)) {
    return {
      status: 'error',
      skillDir,
      skillFile,
      runnerFile,
      detail: `Bundled runner not found: ${options.bundledRunnerPath}`,
    };
  }

  if (!options.overwrite && (fs.existsSync(skillFile) || fs.existsSync(runnerFile))) {
    return {
      status: 'exists',
      skillDir,
      skillFile,
      runnerFile,
      detail: 'Target skill files already exist.',
    };
  }

  try {
    const rawSkill = fs.readFileSync(options.bundledSkillPath, 'utf8');
    const exportedSkill = rewriteSkillForStandaloneExport(rawSkill);
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.writeFileSync(skillFile, exportedSkill, 'utf8');
    fs.copyFileSync(options.bundledRunnerPath, runnerFile);
    return { status: 'exported', skillDir, skillFile, runnerFile };
  } catch (err) {
    return {
      status: 'error',
      skillDir,
      skillFile,
      runnerFile,
      detail: (err as Error).message,
    };
  }
}
