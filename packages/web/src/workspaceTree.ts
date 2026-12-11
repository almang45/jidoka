import type { Workspace, WorkspaceStatus } from "@nakhoda/shared";

export interface WorkspaceTreeRow {
  workspace: Workspace;
  depth: number;
  /** Direct children only; empty for leaves. */
  children: Workspace[];
}

const SUMMARY_ORDER: WorkspaceStatus[] = ["blocked", "error", "working", "done", "idle"];

/** Pre-order rows (parent then its subtree), keeping the daemon's order among siblings. */
export function flattenWorkspaceTree(list: Workspace[]): WorkspaceTreeRow[] {
  const ids = new Set(list.map((w) => w.id));
  const byParent = new Map<string, Workspace[]>();
  for (const w of list) {
    if (!w.parentId || !ids.has(w.parentId)) continue;
    byParent.set(w.parentId, [...(byParent.get(w.parentId) ?? []), w]);
  }
  const rows: WorkspaceTreeRow[] = [];
  const seen = new Set<string>();
  const visit = (w: Workspace, depth: number): void => {
    if (seen.has(w.id)) return;
    seen.add(w.id);
    const children = byParent.get(w.id) ?? [];
    rows.push({ workspace: w, depth, children });
    for (const c of children) visit(c, depth + 1);
  };
  for (const w of list) if (!w.parentId || !ids.has(w.parentId)) visit(w, 0);
  // The daemon repairs cycles on load, but never hide a workspace if one slips through.
  for (const w of list) visit(w, 0);
  return rows;
}

/** e.g. "3 children · 1 blocked · 2 done" */
export function childStatusSummary(children: Workspace[]): string {
  const counts = new Map<WorkspaceStatus, number>();
  for (const c of children) counts.set(c.status, (counts.get(c.status) ?? 0) + 1);
  const parts = SUMMARY_ORDER.filter((s) => counts.has(s)).map((s) => `${counts.get(s)} ${s}`);
  const label = children.length === 1 ? "1 child" : `${children.length} children`;
  return [label, ...parts].join(" · ");
}

/** What the sidebar and pane header call a workspace: the session name its agent set, else its own name. */
export function workspaceLabel(w: Pick<Workspace, "name" | "title">): string {
  return w.title ?? w.name;
}
