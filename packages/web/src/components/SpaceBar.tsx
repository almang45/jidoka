import type { Space, Workspace } from "@nakhoda/shared";
import { Pencil, Plus } from "lucide-react";
import { countBySpace, type SpaceFilter } from "../spaceView";

interface Props {
  spaces: Space[];
  workspaces: Workspace[];
  filter: SpaceFilter;
  onFilter: (filter: SpaceFilter) => void;
  /** Opens the space dialog: a space to edit, or null for a new one. */
  onEdit: (space: Space | null) => void;
}

interface ChipProps {
  label: string;
  color?: string;
  active: boolean;
  total: number;
  attention: number;
  shortcut?: string;
  onClick: () => void;
}

function Chip({ label, color, active, total, attention, shortcut, onClick }: Readonly<ChipProps>) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={shortcut ? `${label} (${shortcut})` : label}
      className={`flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] ${
        active
          ? "border-indigo-500/50 bg-indigo-600/20 text-indigo-100"
          : "border-slate-800 text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
      }`}
    >
      {color && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />}
      <span className="truncate">{label}</span>
      <span className="text-[10px] text-slate-500">{total}</span>
      {attention > 0 && (
        <span aria-label={`${attention} need you`} className="h-1.5 w-1.5 shrink-0 rounded-full bg-orange-400" />
      )}
    </button>
  );
}

/** Space chips above the workspace list: All, each space, No space (when used), and + to add one. */
export function SpaceBar({ spaces, workspaces, filter, onFilter, onEdit }: Readonly<Props>) {
  const all = countBySpace(workspaces, "all", spaces);
  const none = countBySpace(workspaces, "none", spaces);
  const activeSpace = spaces.find((s) => s.id === filter) ?? null;

  return (
    <div className="flex flex-wrap items-center gap-1 px-1 pb-1" aria-label="Spaces">
      <Chip label="All" active={filter === "all"} shortcut="Alt+0" {...all} onClick={() => onFilter("all")} />
      {spaces.map((s, i) => (
        <Chip
          key={s.id}
          label={s.name}
          color={s.color}
          active={filter === s.id}
          shortcut={i < 9 ? `Alt+${i + 1}` : undefined}
          {...countBySpace(workspaces, s.id as SpaceFilter, spaces)}
          onClick={() => onFilter(s.id as SpaceFilter)}
        />
      ))}
      {spaces.length > 0 && (none.total > 0 || filter === "none") && (
        <Chip label="No space" active={filter === "none"} {...none} onClick={() => onFilter("none")} />
      )}
      {activeSpace && (
        <button
          type="button"
          onClick={() => onEdit(activeSpace)}
          title={`Edit ${activeSpace.name}`}
          aria-label={`Edit space ${activeSpace.name}`}
          className="rounded-md p-1 text-slate-500 hover:bg-slate-800/60 hover:text-slate-200"
        >
          <Pencil className="h-3 w-3" />
        </button>
      )}
      <button
        type="button"
        onClick={() => onEdit(null)}
        title="New space"
        aria-label="New space"
        className="rounded-md p-1 text-slate-500 hover:bg-slate-800/60 hover:text-slate-200"
      >
        <Plus className="h-3 w-3" />
      </button>
    </div>
  );
}
