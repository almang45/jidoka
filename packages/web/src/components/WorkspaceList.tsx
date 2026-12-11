import { useEffect, useState, type MouseEvent } from "react";
import type { Space, Workspace } from "@nakhoda/shared";
import { Bot, Check, Terminal } from "lucide-react";
import { ApprovalPrompt } from "./ApprovalPrompt";
import { childStatusSummary, workspaceLabel, type WorkspaceTreeRow } from "../workspaceTree";
import { groupRowsBySpace } from "../spaceView";

export function statusDotClass(w: Workspace): string {
  if (w.status === "blocked" || w.needsAttention) {
    return "bg-orange-400 needs-attention-ring";
  }
  if (w.status === "working") return "bg-amber-400 animate-pulse";
  if (w.status === "done") return "bg-emerald-400";
  if (w.status === "error") return "bg-rose-500";
  return "bg-slate-500";
}

interface Props {
  rows: WorkspaceTreeRow[];
  spaces: Space[];
  /** Show a header per space (the "All" view); a single-space view lists rows bare. */
  grouped: boolean;
  selectedId: string | null;
  secondaryId: string | null;
  onSelect: (w: Workspace, asSecondary: boolean) => void;
  onMove: (w: Workspace, spaceId: string | null) => void;
}

interface MenuState {
  workspace: Workspace;
  x: number;
  y: number;
}

function Row({
  row,
  selected,
  secondary,
  onSelect,
  onContextMenu,
}: Readonly<{
  row: WorkspaceTreeRow;
  selected: boolean;
  secondary: boolean;
  onSelect: Props["onSelect"];
  onContextMenu?: (e: MouseEvent) => void;
}>) {
  const { workspace: w, depth, children } = row;
  const indent = Math.min(depth, 4) * 0.75;
  let tone = "border border-transparent hover:bg-slate-800/50";
  if (w.needsAttention || w.status === "blocked") tone = "border border-orange-500/60 bg-orange-500/10";
  else if (selected) tone = "bg-slate-800/90 border border-indigo-500/40";
  else if (secondary) tone = "bg-slate-800/50 border border-cyan-500/30";
  return (
    <div>
      <button
        onClick={(e) => onSelect(w, e.shiftKey)}
        onContextMenu={onContextMenu}
        style={depth > 0 ? { marginLeft: `${indent}rem`, width: `calc(100% - ${indent}rem)` } : undefined}
        className={`group flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${tone}`}
      >
        <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${statusDotClass(w)}`} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1">
            <span className="truncate text-xs font-medium text-slate-100" title={w.title ? w.name : undefined}>
              {workspaceLabel(w)}
            </span>
            {w.unread > 0 && (
              <span className="rounded-full bg-indigo-500 px-1.5 text-[10px] font-semibold text-white">{w.unread}</span>
            )}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-400">
            {w.backend === "chat" ? (
              <Bot className="h-2.5 w-2.5 shrink-0 text-indigo-400" />
            ) : (
              <Terminal className="h-2.5 w-2.5 shrink-0 text-emerald-400" />
            )}
            <span className="truncate">{w.activity}</span>
          </div>
          {children.length > 0 && (
            <div className="mt-1 flex items-center gap-1 text-[10px] text-slate-500">
              {children.map((c) => (
                <span key={c.id} title={`${workspaceLabel(c)}: ${c.status}`} className={`h-1.5 w-1.5 rounded-full ${statusDotClass(c)}`} />
              ))}
              <span className="ml-0.5 truncate">{childStatusSummary(children)}</span>
            </div>
          )}
        </div>
      </button>
      {(w.pendingApprovals ?? []).map((ap) => (
        <ApprovalPrompt key={ap.id} workspaceId={w.id} approval={ap} />
      ))}
    </div>
  );
}

function MoveMenu({
  menu,
  spaces,
  onMove,
  onClose,
}: Readonly<{ menu: MenuState; spaces: Space[]; onMove: Props["onMove"]; onClose: () => void }>) {
  const w = menu.workspace;
  const current = w.spaceId ?? null;
  const targets: Array<{ id: string | null; name: string; color?: string }> = [
    ...spaces.map((s) => ({ id: s.id, name: s.name, color: s.color })),
    { id: null, name: "No space" },
  ];
  return (
    <div
      role="menu"
      tabIndex={-1}
      aria-label={`Move ${workspaceLabel(w)} to space`}
      onClick={(e) => e.stopPropagation()}
      style={{ left: menu.x, top: menu.y }}
      className="fixed z-50 min-w-44 rounded-lg border border-slate-700 bg-[#121826] p-1 text-xs shadow-2xl"
    >
      <div className="px-2 py-1 text-[10px] uppercase tracking-wider text-slate-500">Move to space</div>
      {w.parentId ? (
        <div className="px-2 py-1.5 text-slate-400">Child agents stay in their root workspace's space.</div>
      ) : (
        targets.map((t) => (
          <button
            key={t.id ?? "none"}
            role="menuitem"
            disabled={t.id === current}
            onClick={() => {
              onMove(w, t.id);
              onClose();
            }}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-slate-200 hover:bg-slate-800 disabled:cursor-default disabled:text-slate-500 disabled:hover:bg-transparent"
          >
            <span className="h-2 w-2 shrink-0 rounded-full border border-slate-600" style={t.color ? { backgroundColor: t.color, borderColor: t.color } : undefined} />
            <span className="flex-1 truncate">{t.name}</span>
            {t.id === current && <Check className="h-3 w-3" />}
          </button>
        ))
      )}
    </div>
  );
}

/** cmux-style sidebar list: status dots, attention rings, child summaries, grouped by space in the All view. */
export function WorkspaceList({ rows, spaces, grouped, selectedId, secondaryId, onSelect, onMove }: Readonly<Props>) {
  const [menu, setMenu] = useState<MenuState | null>(null);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const renderRow = (row: WorkspaceTreeRow) => (
    <Row
      key={row.workspace.id}
      row={row}
      selected={selectedId === row.workspace.id}
      secondary={secondaryId === row.workspace.id}
      onSelect={onSelect}
      onContextMenu={
        spaces.length > 0
          ? (e) => {
              e.preventDefault();
              setMenu({ workspace: row.workspace, x: e.clientX, y: e.clientY });
            }
          : undefined
      }
    />
  );

  return (
    <>
      {grouped
        ? groupRowsBySpace(rows, spaces).map((section) => (
            <section key={section.key} aria-label={section.space?.name ?? "No space"} className="space-y-1">
              <div className="flex items-center gap-1.5 px-2 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {section.space && <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: section.space.color }} />}
                <span className="truncate">{section.space?.name ?? "No space"}</span>
              </div>
              {section.rows.map(renderRow)}
            </section>
          ))
        : rows.map(renderRow)}
      {menu && <MoveMenu menu={menu} spaces={spaces} onMove={onMove} onClose={() => setMenu(null)} />}
    </>
  );
}
