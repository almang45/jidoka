/** Find is Cmd+F on macOS; elsewhere Ctrl+Shift+F, since Ctrl+F is a shell key (readline forward-char). */
export function isFindShortcut(
  e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  mac: boolean
): boolean {
  if (e.key.toLowerCase() !== "f" || e.altKey) return false;
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey && !e.metaKey;
}

export function isMacPlatform(userAgent: string): boolean {
  return /Mac|iPhone|iPad/.test(userAgent);
}

/** The search addon throws on a bad pattern mid-typing; check first so the bar can say so. */
export function isValidRegex(pattern: string): boolean {
  try {
    return RegExp(pattern) instanceof RegExp;
  } catch {
    return false;
  }
}
