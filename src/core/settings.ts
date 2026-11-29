export interface ConfigInspectLike<T> {
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
  defaultLanguageValue?: T;
  globalLanguageValue?: T;
  workspaceLanguageValue?: T;
  workspaceFolderLanguageValue?: T;
}

export interface ConfigReaderLike {
  get<T>(section: string): T | undefined;
  get<T>(section: string, defaultValue: T): T;
  inspect?<T>(section: string): ConfigInspectLike<T> | undefined;
}

export type GetConfigurationFn = (section?: string) => ConfigReaderLike;

function readExplicitInspectValue<T>(info: ConfigInspectLike<T> | undefined): T | undefined {
  if (!info) {
    return undefined;
  }
  if (info.workspaceFolderLanguageValue !== undefined) {
    return info.workspaceFolderLanguageValue;
  }
  if (info.workspaceFolderValue !== undefined) {
    return info.workspaceFolderValue;
  }
  if (info.workspaceLanguageValue !== undefined) {
    return info.workspaceLanguageValue;
  }
  if (info.workspaceValue !== undefined) {
    return info.workspaceValue;
  }
  if (info.globalLanguageValue !== undefined) {
    return info.globalLanguageValue;
  }
  if (info.globalValue !== undefined) {
    return info.globalValue;
  }
  return undefined;
}

/**
 * Reads `antigravityBridge.liveProgress.autoOpen` with backward-compatible fallback to the
 * deprecated `antigravity.liveProgress.autoOpen` key when the new key is not explicitly set.
 */
export function resolveLiveProgressAutoOpen(
  getConfiguration: GetConfigurationFn,
  defaultValue = true,
): boolean {
  const newCfg = getConfiguration('antigravityBridge');
  if (typeof newCfg.inspect === 'function') {
    const newExplicit = readExplicitInspectValue(newCfg.inspect<boolean>('liveProgress.autoOpen'));
    if (typeof newExplicit === 'boolean') {
      return newExplicit;
    }
  } else {
    const directNew = newCfg.get<boolean | undefined>('liveProgress.autoOpen');
    if (typeof directNew === 'boolean') {
      return directNew;
    }
  }

  const legacyCfg = getConfiguration('antigravity');
  if (typeof legacyCfg.inspect === 'function') {
    const legacyExplicit = readExplicitInspectValue(legacyCfg.inspect<boolean>('liveProgress.autoOpen'));
    if (typeof legacyExplicit === 'boolean') {
      return legacyExplicit;
    }
  } else {
    const directLegacy = legacyCfg.get<boolean | undefined>('liveProgress.autoOpen');
    if (typeof directLegacy === 'boolean') {
      return directLegacy;
    }
  }

  return defaultValue;
}
