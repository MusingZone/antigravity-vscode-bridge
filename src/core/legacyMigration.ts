/**
 * Extension IDs used before Antigravity Bridge moved to the Visual Studio Marketplace.
 * They contribute the same command and view IDs, so they must never run side by side.
 */
export const LEGACY_EXTENSION_IDS: readonly string[] = ['local.antigravity-bridge'];

/**
 * Returns the legacy IDs that are installed and enabled next to the running extension.
 * `isInstalled` is normally `id => vscode.extensions.getExtension(id) !== undefined`.
 */
export function findLegacyInstalls(selfId: string, isInstalled: (id: string) => boolean): string[] {
  const self = (selfId || '').toLowerCase();
  return LEGACY_EXTENSION_IDS.filter(id => id.toLowerCase() !== self && isInstalled(id));
}
