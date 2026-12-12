import { useCallback, useState } from "react";
import { useEscape } from "../escape";
import type { Checkpoint, Workspace } from "@nakhoda/shared";
import { GitBranch, History, RotateCcw, Save, X } from "lucide-react";
import { api } from "../api";

interface Props {
  workspace: Workspace;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Header button + panel for workspace checkpoints; rollback always goes through an explicit confirmation. */
export function CheckpointsButton({ workspace }: Props) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Checkpoint[]>([]);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Checkpoint | null>(null);
  const [force, setForce] = useState(false);
  useEscape(open, () => setOpen(false));
  useEscape(confirm !== null, () => setConfirm(null));
  const working = workspace.status === "working";

  const load = useCallback(async () => {
    try {
      setList((await api.listCheckpoints(workspace.id)).slice().reverse());
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, [workspace.id]);

  // Loaded on open rather than in an effect: the list only matters while the panel is visible.
  const openPanel = () => {
    setOpen(true);
    void load();
  };

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const doRollback = async (cp: Checkpoint) => {
    await run(async () => {
      await api.rollback(workspace.id, cp.id, force);
      setConfirm(null);
      setForce(false);
    });
  };

  return (
    <>
      {workspace.worktree && (
        <span
          title={`Worktree ${workspace.worktree.path}`}
          className="hidden md:flex items-center gap-1 rounded bg-emerald-500/10 border border-emerald-500/30 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300"
        >
          <GitBranch className="h-3 w-3" /> {workspace.worktree.branch}
        </span>
      )}
      <button
        onClick={openPanel}
        title="Checkpoints & rollback"
        className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
      >
        <History className="h-3 w-3" /> Checkpoints
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-lg rounded-xl border border-slate-700 bg-[#111622] p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">Checkpoints · {workspace.name}</h2>
              <button onClick={() => setOpen(false)} className="text-slate-400" title="Close">
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-[11px] text-slate-400">
              Snapshots of the working tree (tracked and untracked, ignored files excluded). They never touch HEAD,
              the index or the stash.
            </p>

            <div className="flex gap-2">
              <input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="Label (optional)"
                maxLength={200}
                className="flex-1 rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
              />
              <button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await api.createCheckpoint(workspace.id, label.trim() || undefined);
                    setLabel("");
                  })
                }
                className="flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-2 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" /> Checkpoint
              </button>
            </div>

            {error && <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">{error}</div>}

            <div className="max-h-72 overflow-y-auto divide-y divide-slate-800 rounded-lg border border-slate-800">
              {list.length === 0 ? (
                <div className="p-3 text-center text-slate-500">No checkpoints yet.</div>
              ) : (
                list.map((cp) => (
                  <div key={cp.id} className="flex items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <div className="truncate text-slate-200">
                        <span className="font-mono text-indigo-300">#{cp.id}</span> {cp.label}
                      </div>
                      <div className="font-mono text-[10px] text-slate-500">
                        {new Date(cp.createdAt).toLocaleString()} · {cp.commit.slice(0, 10)}
                      </div>
                    </div>
                    <button
                      disabled={busy}
                      onClick={() => setConfirm(cp)}
                      className="flex shrink-0 items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
                    >
                      <RotateCcw className="h-3 w-3" /> Roll back
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {confirm && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4" role="alertdialog" aria-modal="true">
          <div className="w-full max-w-md rounded-xl border border-amber-500/40 bg-[#141a27] p-5 space-y-3 text-xs">
            <h3 className="text-sm font-semibold text-amber-200">
              Roll back to #{confirm.id}?
            </h3>
            <p className="text-slate-300">
              Files in <code className="text-slate-100">{workspace.cwd}</code> will be restored to “{confirm.label}”.
              Files created after that checkpoint are deleted. The current state is saved first as a
              “pre-rollback” checkpoint, so this can be undone. HEAD, branch and index are left unchanged.
            </p>
            {error && <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">{error}</div>}
            {working && (
              <label className="flex items-start gap-2 rounded border border-rose-500/40 bg-rose-500/10 p-2 text-rose-200">
                <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} className="mt-0.5" />
                <span>The agent is working. Interrupt it and roll back anyway.</span>
              </label>
            )}
            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setConfirm(null);
                  setForce(false);
                }}
                className="rounded-lg border border-slate-700 px-3 py-2 text-slate-200 hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                disabled={busy || (working && !force)}
                onClick={() => void doRollback(confirm)}
                className="rounded-lg bg-amber-600 px-3 py-2 font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
              >
                Roll back
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
