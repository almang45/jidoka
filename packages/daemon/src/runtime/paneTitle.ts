import os from "node:os";
import type { Workspace } from "@nakhoda/shared";

const MAX_TITLE_CHARS = 120;
// Titles that say nothing about the session: tmux's default (the host name) and Claude Code before it names one.
const PLACEHOLDER_TITLES = new Set(["claude code", "claude"]);

function hostNames(): Set<string> {
  const full = os.hostname().toLowerCase();
  return new Set([full, full.split(".")[0], "localhost"]);
}

/**
 * The session name in a pane title, or null for a placeholder. Claude Code prefixes its title with a
 * status glyph (✳, a spinner frame) that changes every turn, so leading non-alphanumerics are dropped.
 */
export function cleanPaneTitle(raw: string | undefined, hosts: Set<string> = hostNames()): string | null {
  if (!raw) return null;
  const printable = [...raw]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join("");
  const title = printable.replace(/^[^\p{L}\p{N}]+/u, "").trim().slice(0, MAX_TITLE_CHARS);
  if (!title) return null;
  const lower = title.toLowerCase();
  if (hosts.has(lower) || PLACEHOLDER_TITLES.has(lower)) return null;
  return title;
}

/**
 * Copies each tmux session's pane title onto its workspace; returns the workspaces whose title changed.
 * A placeholder title keeps the last real one, so a brief reset between turns does not flicker the label.
 */
export function applyPaneTitles(
  workspaces: Workspace[],
  sessions: ReadonlyArray<{ name: string; title?: string }>,
  hosts: Set<string> = hostNames()
): Workspace[] {
  const titles = new Map(sessions.map((s) => [s.name, cleanPaneTitle(s.title, hosts)]));
  const changed: Workspace[] = [];
  for (const ws of workspaces) {
    if (ws.backend !== "tmux" || !ws.externalRef) continue;
    // A shell's prompt sets titles like "user@host: ~/dir"; a Herdr import of an agent carries the agent's title.
    if (ws.engine === "shell" && (!ws.herdr || ws.herdr.shell)) continue;
    const title = titles.get(ws.externalRef);
    if (!title || title === ws.title) continue;
    ws.title = title;
    changed.push(ws);
  }
  return changed;
}
