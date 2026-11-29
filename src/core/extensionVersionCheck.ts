import * as fs from 'fs';
import * as path from 'path';

interface InstalledExtensionEntry {
  identifier?: { id?: string };
  version?: string;
}

export interface VersionCheckResult {
  outdated: boolean;
  runningVersion: string;
  installedVersion: string | null;
  extensionsJsonMtimeMs: number | null;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const m = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) {
    return null;
  }
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? '',
  };
}

/**
 * Compares two semantic versions. Returns >0 if `a > b`, <0 if `a < b`, 0 if equal or unparseable.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return 0;
  }
  if (pa.major !== pb.major) {
    return pa.major - pb.major;
  }
  if (pa.minor !== pb.minor) {
    return pa.minor - pb.minor;
  }
  if (pa.patch !== pb.patch) {
    return pa.patch - pb.patch;
  }
  if (pa.prerelease === pb.prerelease) {
    return 0;
  }
  if (!pa.prerelease) {
    return 1;
  }
  if (!pb.prerelease) {
    return -1;
  }
  return pa.prerelease.localeCompare(pb.prerelease);
}

/**
 * Reads VS Code's `extensions.json` under `extensionsRootDir` to find the currently active
 * installed version of `extensionId`. Returns `null` when unavailable (e.g. dev host).
 */
export function readInstalledExtensionVersion(
  extensionsRootDir: string,
  extensionId = 'local.antigravity-bridge',
): { version: string | null; mtimeMs: number | null } {
  if (!extensionsRootDir) {
    return { version: null, mtimeMs: null };
  }
  const registryPath = path.join(extensionsRootDir, 'extensions.json');
  let mtimeMs: number | null = null;
  try {
    if (!fs.existsSync(registryPath)) {
      return { version: null, mtimeMs: null };
    }
    mtimeMs = fs.statSync(registryPath).mtimeMs;
    const raw = fs.readFileSync(registryPath, 'utf8').replace(/^\uFEFF/, '');
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries)) {
      return { version: null, mtimeMs };
    }
    const targetId = extensionId.toLowerCase();
    let bestVersion: string | null = null;
    for (const item of entries as InstalledExtensionEntry[]) {
      const id = item?.identifier?.id;
      const ver = item?.version;
      if (typeof id === 'string' && id.toLowerCase() === targetId && typeof ver === 'string' && parseSemver(ver)) {
        if (!bestVersion || compareSemver(ver, bestVersion) > 0) {
          bestVersion = ver.trim();
        }
      }
    }
    return { version: bestVersion, mtimeMs };
  } catch {
    return { version: null, mtimeMs };
  }
}

/**
 * Checks whether VS Code's `extensions.json` next to `extensionPath` points to a newer version
 * of `local.antigravity-bridge` than the currently loaded extension host's `runningVersion`.
 *
 * Cheap and safe: returns `outdated: false` in Extension Development Host / source checkouts
 * where `extensions.json` does not exist.
 */
export function checkForNewerInstalledVersion(
  runningVersion: string,
  extensionPath: string,
  extensionId = 'local.antigravity-bridge',
): VersionCheckResult {
  if (!runningVersion || !extensionPath) {
    return {
      outdated: false,
      runningVersion: runningVersion || '',
      installedVersion: null,
      extensionsJsonMtimeMs: null,
    };
  }
  const extensionsRootDir = path.dirname(path.resolve(extensionPath));
  const { version: installedVersion, mtimeMs } = readInstalledExtensionVersion(extensionsRootDir, extensionId);
  const outdated = Boolean(installedVersion && compareSemver(installedVersion, runningVersion) > 0);
  return {
    outdated,
    runningVersion,
    installedVersion,
    extensionsJsonMtimeMs: mtimeMs,
  };
}
