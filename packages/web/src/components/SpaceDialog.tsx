import { useState } from "react";
import { useEscape } from "../escape";
import { SPACE_COLORS, type Space } from "@nakhoda/shared";
import { Check, Trash2, X } from "lucide-react";
import { api } from "../api";

interface Props {
  /** The space to edit; null creates a new one. */
  space: Space | null;
  accounts: string[];
  /** Workspaces currently in the space, shown in the delete warning. */
  memberCount: number;
  onClose: () => void;
  /** Called with the created or saved space, or null after a delete. */
  onSaved: (space: Space | null) => void;
}

/** Create, edit or delete a space: name, color and the Claude account plain `claude` uses in it. */
export function SpaceDialog({ space, accounts, memberCount, onClose, onSaved }: Readonly<Props>) {
  const [name, setName] = useState(space?.name ?? "");
  const [color, setColor] = useState(space?.color ?? SPACE_COLORS[0]);
  const [account, setAccount] = useState(space?.account ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEscape(true, onClose);
  // Keep a stale account (profile dir removed) selectable so saving other fields does not clear it silently.
  const accountOptions = account && !accounts.includes(account) ? [...accounts, account] : accounts;

  const run = async (action: () => Promise<Space | null>) => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await action());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    const fields = { name: name.trim(), color, account: account || null };
    return run(() => (space ? api.updateSpace(space.id, fields) : api.createSpace(fields)));
  };

  const remove = () => {
    if (!space) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    void run(async () => {
      await api.deleteSpace(space.id);
      return null;
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div role="dialog" aria-label={space ? "Edit space" : "New space"} className="w-full max-w-sm space-y-3 rounded-xl border border-slate-700 bg-[#111622] p-5 text-xs">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-100">{space ? "Edit space" : "New space"}</h2>
          <button onClick={onClose} aria-label="Close" className="text-slate-400">
            <X className="h-4 w-4" />
          </button>
        </div>

        <label className="block">
          <span className="mb-1 block text-[10px] uppercase text-slate-400">Name</span>
          <input
            value={name}
            maxLength={40}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && name.trim()) void save();
            }}
            placeholder="e.g. Work"
            className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
          />
        </label>

        <fieldset>
          <legend className="mb-1 block text-[10px] uppercase text-slate-400">Color</legend>
          <div className="flex gap-1.5">
            {SPACE_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`Color ${c}`}
                aria-pressed={color === c}
                onClick={() => setColor(c)}
                style={{ backgroundColor: c }}
                className={`flex h-6 w-6 items-center justify-center rounded-full ${color === c ? "ring-2 ring-white/80" : ""}`}
              >
                {color === c && <Check className="h-3 w-3 text-white" />}
              </button>
            ))}
          </div>
        </fieldset>

        <label className="block">
          <span className="mb-1 block text-[10px] uppercase text-slate-400">Claude account for plain claude</span>
          <select
            value={account}
            onChange={(e) => setAccount(e.target.value)}
            className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-slate-100"
          >
            <option value="">Global default</option>
            {accountOptions.map((a) => (
              <option key={a} value={a}>
                {accounts.includes(a) ? a : `${a} (not detected)`}
              </option>
            ))}
          </select>
          <span className="mt-1 block text-[10px] text-slate-500">
            New workspaces on plain claude in this space run on this account.
          </span>
        </label>

        {error && <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">{error}</div>}

        <div className="flex items-center gap-2">
          {space && (
            <button
              type="button"
              onClick={remove}
              disabled={busy}
              className="flex items-center gap-1 rounded-lg border border-rose-500/40 px-3 py-2 text-rose-300 hover:bg-rose-500/10 disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {confirmDelete ? `Delete${memberCount > 0 ? ` (${memberCount} → No space)` : ""}?` : "Delete"}
            </button>
          )}
          <button
            type="button"
            onClick={() => void save()}
            disabled={busy || !name.trim()}
            className="flex-1 rounded-lg bg-indigo-600 py-2 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {space ? "Save" : "Create space"}
          </button>
        </div>
      </div>
    </div>
  );
}
