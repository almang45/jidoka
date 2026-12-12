import { useCallback, useMemo, useRef, useState } from "react";
import { useEscape } from "../escape";
import type { ChangedFile, ChangeStatus, FileDiff, Workspace, WorkspaceChanges } from "@nakhoda/shared";
import { FileDiff as FileDiffIcon, GitCompare, RefreshCw, X } from "lucide-react";
import { api } from "../api";
import { parseDiffLines, type DiffLineKind } from "../diffView";

interface Props {
  workspace: Workspace;
}

const STATUS_STYLE: Record<ChangeStatus, { letter: string; className: string }> = {
  added: { letter: "A", className: "text-emerald-300" },
  untracked: { letter: "?", className: "text-emerald-300" },
  modified: { letter: "M", className: "text-amber-300" },
  typechange: { letter: "T", className: "text-amber-300" },
  deleted: { letter: "D", className: "text-rose-300" },
  conflicted: { letter: "!", className: "text-rose-400" },
};

const LINE_STYLE: Record<DiffLineKind, string> = {
  meta: "text-slate-500",
  hunk: "bg-cyan-500/10 text-cyan-300",
  add: "bg-emerald-500/10 text-emerald-200",
  del: "bg-rose-500/10 text-rose-200",
  context: "text-slate-300",
  note: "italic text-slate-500",
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function Counts({ file }: { file: ChangedFile }) {
  if (file.binary) return <span className="text-slate-500">bin</span>;
  if (file.additions === null) return <span className="text-slate-500" title="Too large to count">large</span>;
  return (
    <span className="font-mono">
      <span className="text-emerald-400">+{file.additions}</span>{" "}
      <span className="text-rose-400">-{file.deletions ?? 0}</span>
    </span>
  );
}

function DiffBody({ diff }: { diff: FileDiff }) {
  const lines = useMemo(() => parseDiffLines(diff.diff), [diff.diff]);
  if (diff.binary) return <p className="p-4 text-xs text-slate-400">Binary file: no text diff.</p>;
  if (lines.length === 0) {
    return (
      <p className="p-4 text-xs text-slate-400">
        {diff.truncated ? "Too large to show here; use `nakhoda diff` in a terminal." : "No textual change (mode or empty file)."}
      </p>
    );
  }
  return (
    <div className="min-w-full w-max font-mono text-[11.5px] leading-5">
      {lines.map((l) => (
        <div key={l.id} className={`flex ${LINE_STYLE[l.kind]}`}>
          <span className="w-10 shrink-0 select-none pr-1 text-right text-slate-600">{l.oldNo ?? ""}</span>
          <span className="w-10 shrink-0 select-none pr-2 text-right text-slate-600">{l.newNo ?? ""}</span>
          <span className="whitespace-pre pr-4">{l.text}</span>
        </div>
      ))}
      {diff.truncated && <p className="px-4 py-2 text-amber-300">Diff truncated.</p>}
    </div>
  );
}

/** Header button + drawer listing uncommitted changes (against HEAD) with a per-file diff. */
export function ChangesPanel({ workspace }: Props) {
  const [open, setOpen] = useState(false);
  useEscape(open, () => setOpen(false));
  const [changes, setChanges] = useState<WorkspaceChanges | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Only the newest diff request may land: a slow earlier one must not overwrite the file now selected.
  const diffRequest = useRef(0);
  // Refresh reads the selection through a ref so a click made while the list loads is kept.
  const selectedRef = useRef<string | null>(null);

  const select = useCallback((file: string | null) => {
    selectedRef.current = file;
    setSelected(file);
  }, []);

  const showDiff = useCallback(
    async (file: string) => {
      select(file);
      const request = ++diffRequest.current;
      try {
        const next = await api.getFileDiff(workspace.id, file);
        if (request !== diffRequest.current) return;
        setDiff(next);
        setError(null);
      } catch (err) {
        if (request !== diffRequest.current) return;
        setDiff(null);
        setError(errorText(err));
      }
    },
    [workspace.id, select]
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api.getChanges(workspace.id);
      setChanges(next);
      setError(null);
      const keep = next.files.find((f) => f.path === selectedRef.current)?.path ?? next.files[0]?.path ?? null;
      if (keep) await showDiff(keep);
      else {
        diffRequest.current++;
        select(null);
        setDiff(null);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [workspace.id, showDiff, select]);

  // Fetched on open and on Refresh: a diff of a busy agent's tree is stale within seconds anyway.
  const openPanel = () => {
    setOpen(true);
    void load();
  };

  const count = changes?.files.length ?? 0;

  return (
    <>
      <button
        onClick={() => (open ? setOpen(false) : openPanel())}
        title="Uncommitted changes in this workspace's repository"
        aria-expanded={open}
        className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
      >
        <GitCompare className="h-3 w-3" /> Changes
        {open && changes?.isRepo && <span className="text-slate-400">({count})</span>}
      </button>
      {open && (
        <section
          aria-label="Changes"
          className="fixed inset-y-0 right-0 z-40 flex w-[min(64rem,70vw)] flex-col border-l border-slate-800 bg-[#0b0e14] shadow-2xl"
        >
          <header className="flex items-center gap-2 border-b border-slate-800 px-3 py-2 text-xs">
            <GitCompare className="h-3.5 w-3.5 text-indigo-400" />
            <span className="font-medium text-slate-100">Changes · {workspace.name}</span>
            {changes?.isRepo && (
              <span className="font-mono text-[11px] text-slate-500">
                {changes.branch ?? "detached"}
                {changes.head ? ` @ ${changes.head}` : " (no commits)"} vs HEAD
              </span>
            )}
            <button
              onClick={() => void load()}
              disabled={loading}
              title="Refresh"
              aria-label="Refresh changes"
              className="ml-auto rounded p-1 text-slate-300 hover:bg-slate-700 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button onClick={() => setOpen(false)} aria-label="Close changes" className="rounded p-1 text-slate-400 hover:bg-slate-700">
              <X className="h-3.5 w-3.5" />
            </button>
          </header>
          {error && <p className="border-b border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-300">{error}</p>}
          {changes && !changes.isRepo && <p className="p-4 text-xs text-slate-400">{workspace.cwd} is not inside a git repository.</p>}
          {changes?.isRepo && count === 0 && <p className="p-4 text-xs text-slate-400">No uncommitted changes.</p>}
          {changes?.isRepo && count > 0 && (
            <div className="flex min-h-0 flex-1">
              <ul className="w-72 shrink-0 overflow-y-auto border-r border-slate-800 py-1 text-xs">
                {changes.files.map((f) => (
                  <li key={f.path}>
                    <button
                      onClick={() => void showDiff(f.path)}
                      aria-current={f.path === selected}
                      title={`${f.status}: ${f.path}`}
                      className={`flex w-full items-center gap-2 px-3 py-1 text-left hover:bg-slate-800/70 ${
                        f.path === selected ? "bg-slate-800" : ""
                      }`}
                    >
                      <span className={`w-3 font-mono font-bold ${STATUS_STYLE[f.status].className}`}>
                        {STATUS_STYLE[f.status].letter}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-slate-200">
                        {f.path}
                      </span>
                      <Counts file={f} />
                    </button>
                  </li>
                ))}
                {changes.truncated && <li className="px-3 py-1 text-amber-300">More files changed than listed.</li>}
              </ul>
              <div className="min-w-0 flex-1 overflow-auto">
                {diff ? (
                  <DiffBody diff={diff} />
                ) : (
                  <p className="flex items-center gap-2 p-4 text-xs text-slate-500">
                    <FileDiffIcon className="h-3.5 w-3.5" /> Select a file.
                  </p>
                )}
              </div>
            </div>
          )}
        </section>
      )}
    </>
  );
}
