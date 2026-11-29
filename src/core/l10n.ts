export type L10nArg = string | number | boolean;
export type TranslateFn = (message: string, ...args: L10nArg[]) => string;

/**
 * Formats `{0}`, `{1}`, ... positional placeholders identically to `vscode.l10n.t`.
 */
export function formatL10nMessage(message: string, ...args: L10nArg[]): string {
  if (args.length === 0) {
    return message;
  }
  return message.replace(/\{(\d+)\}/g, (match, indexStr: string) => {
    const idx = Number(indexStr);
    return idx >= 0 && idx < args.length ? String(args[idx]) : match;
  });
}

let activeTranslator: TranslateFn = formatL10nMessage;

/**
 * Binds `src/core/*` localization calls to `vscode.l10n.t` (or a test bundle translator).
 * Pass `null` to restore the default English formatter.
 */
export function setCoreTranslator(fn: TranslateFn | null): void {
  activeTranslator = fn ?? formatL10nMessage;
}

export function getCoreTranslator(): TranslateFn {
  return activeTranslator;
}

/**
 * Translates a message key using the active translator (`vscode.l10n.t` inside VS Code,
 * or default English in standalone Node.js tests).
 */
export function t(message: string, ...args: L10nArg[]): string {
  return activeTranslator(message, ...args);
}

/**
 * Creates a translator backed by a VS Code l10n JSON bundle (`l10n/bundle.l10n.<locale>.json`).
 * Useful for hermetic unit tests and screenshot generation without an Extension Host.
 */
export function createBundleTranslator(bundle: Readonly<Record<string, string>>): TranslateFn {
  return (message: string, ...args: L10nArg[]): string => {
    const localized = Object.prototype.hasOwnProperty.call(bundle, message) ? bundle[message] : message;
    return formatL10nMessage(localized, ...args);
  };
}
