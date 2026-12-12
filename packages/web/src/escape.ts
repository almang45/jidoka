import { useEffect, useRef } from "react";

interface Entry {
  close: () => void;
}

// Open overlays, innermost last: Escape closes only the top one.
const stack: Entry[] = [];

function onKeyDown(e: KeyboardEvent): void {
  if (e.key !== "Escape" || e.defaultPrevented || stack.length === 0) return;
  // Escape typed into a terminal belongs to the program there (vim, Claude's interrupt).
  if (e.target instanceof Element && e.target.closest(".xterm")) return;
  e.preventDefault();
  stack[stack.length - 1].close();
}

/**
 * Closes a view, form or popup on Escape while `active`. `underneath` puts it below everything already open,
 * for a page that should only go back once no popup is left.
 */
export function useEscape(active: boolean, onClose: () => void, underneath = false): void {
  const latest = useRef(onClose);
  useEffect(() => {
    latest.current = onClose;
  });
  useEffect(() => {
    if (!active) return;
    const entry: Entry = { close: () => latest.current() };
    if (stack.length === 0) window.addEventListener("keydown", onKeyDown);
    if (underneath) stack.unshift(entry);
    else stack.push(entry);
    return () => {
      stack.splice(stack.indexOf(entry), 1);
      if (stack.length === 0) window.removeEventListener("keydown", onKeyDown);
    };
  }, [active, underneath]);
}
