import type { Space, Workspace } from "@nakhoda/shared";
import type { WorkspaceTreeRow } from "./workspaceTree";

/** Sidebar filter: every workspace, only unassigned ones, or one space by id. */
export type SpaceFilter = "all" | "none" | `sp-${string}`;

const STORAGE_KEY = "nakhoda.spaceFilter";

export interface SpaceSection {
  key: string;
  /** null for the "No space" group. */
  space: Space | null;
  rows: WorkspaceTreeRow[];
}

export interface SpaceCounts {
  total: number;
  /** Blocked, needing attention or unread: what the orange marker on a space chip means. */
  attention: number;
}

function inSpace(w: Workspace, spaceId: string | null, known: Set<string>): boolean {
  const own = w.spaceId && known.has(w.spaceId) ? w.spaceId : null;
  return own === spaceId;
}

export function needsYou(w: Workspace): boolean {
  return w.needsAttention || w.status === "blocked" || w.unread > 0;
}

export function filterBySpace(list: Workspace[], filter: SpaceFilter, spaces: Space[]): Workspace[] {
  if (filter === "all") return list;
  const known = new Set(spaces.map((s) => s.id));
  return list.filter((w) => inSpace(w, filter === "none" ? null : filter, known));
}

/** Tree rows split per space in the spaces' order, "No space" last; empty groups are left out. */
export function groupRowsBySpace(rows: WorkspaceTreeRow[], spaces: Space[]): SpaceSection[] {
  const known = new Set(spaces.map((s) => s.id));
  const sections: SpaceSection[] = [...spaces, null].map((space) => ({
    key: space?.id ?? "none",
    space,
    rows: rows.filter((r) => inSpace(r.workspace, space?.id ?? null, known)),
  }));
  return sections.filter((s) => s.rows.length > 0);
}

export function countBySpace(list: Workspace[], filter: SpaceFilter, spaces: Space[]): SpaceCounts {
  const members = filterBySpace(list, filter, spaces);
  return { total: members.length, attention: members.filter(needsYou).length };
}

/** The filter that shows `w`: its space, or "No space". */
export function filterFor(w: Workspace, spaces: Space[]): SpaceFilter {
  return w.spaceId && spaces.some((s) => s.id === w.spaceId) ? (w.spaceId as SpaceFilter) : "none";
}

export function isSpaceFilter(value: unknown): value is SpaceFilter {
  return value === "all" || value === "none" || (typeof value === "string" && /^sp-[0-9a-f]{1,32}$/.test(value));
}

/** Filters reachable with Alt+0..9: 0 is All, 1..9 the spaces in order. */
export function filterForDigit(digit: number, spaces: Space[]): SpaceFilter | null {
  if (digit === 0) return "all";
  const space = spaces[digit - 1];
  return space ? (space.id as SpaceFilter) : null;
}

export function loadSpaceFilter(): SpaceFilter {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return isSpaceFilter(stored) ? stored : "all";
  } catch {
    // Storage can be disabled (private mode, sandboxed webview); the filter then lasts for the session.
    return "all";
  }
}

export function saveSpaceFilter(filter: SpaceFilter): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, filter);
  } catch (err) {
    console.warn("[nakhoda] could not persist the space filter", err);
  }
}
