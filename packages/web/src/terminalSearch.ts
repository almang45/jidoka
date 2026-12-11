/** Find is Cmd+F on macOS; elsewhere Ctrl+Shift+F, since Ctrl+F is a shell key (readline forward-char). */
export function isFindShortcut(
  e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  mac: boolean
): boolean {
  if (e.key.toLowerCase() !== "f" || e.altKey) return false;
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey && !e.metaKey;
}

/** xterm key handler: opens the find bar on the shortcut; returning false keeps the key from the shell. */
export function findKeyHandler(mac: boolean, openFind: () => void): (e: KeyboardEvent) => boolean {
  return (e) => {
    if (e.type !== "keydown" || !isFindShortcut(e, mac)) return true;
    // Returning false only stops xterm; without this the browser opens its own find bar too.
    e.preventDefault();
    openFind();
    return false;
  };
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
