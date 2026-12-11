import { useEffect, useId, useState } from "react";
import { Bookmark, BookmarkCheck } from "lucide-react";
import { api } from "../api";

interface Props {
  value: string;
  onChange: (value: string) => void;
  /** Folders of existing workspaces, suggested after the registered ones. */
  recent?: string[];
  placeholder?: string;
}

/** Trailing slashes dropped, so "~/repo/" and "~/repo" are one entry. */
function comparable(dir: string): string {
  return dir.trim().replace(/(.)\/+$/, "$1");
}

/** Registered folders first, then recent ones not already listed. */
export function workdirSuggestions(registered: string[], recent: string[]): string[] {
  return [...new Set([...registered, ...recent.filter(Boolean)])];
}

/**
 * Working-directory field: pick a registered folder from the list or type any path. The bookmark
 * button registers the typed folder (or removes it) in the daemon's settings, shared by every client.
 */
export function WorkdirInput({ value, onChange, recent = [], placeholder = "Working directory (default: home)" }: Readonly<Props>) {
  const listId = useId();
  const [registered, setRegistered] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.getSettings().then(
      (settings) => {
        if (live) setRegistered(settings.workdirs ?? []);
      },
      (err: unknown) => {
        if (live) setError(`Could not load registered folders: ${err instanceof Error ? err.message : String(err)}`);
      }
    );
    return () => {
      live = false;
    };
  }, []);

  const current = comparable(value);
  const isRegistered = current !== "" && registered.includes(current);

  const toggle = async () => {
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const next = isRegistered ? registered.filter((d) => d !== current) : [...registered, current];
      const saved = await api.updateSettings({ workdirs: next });
      setRegistered(saved.workdirs);
      // The daemon expands ~ and normalizes; show the folder as it was stored.
      if (!isRegistered) {
        const stored = saved.workdirs.find((d) => !registered.includes(d));
        if (stored) onChange(stored);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="flex gap-1.5">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          list={listId}
          placeholder={registered.length > 0 ? "Working directory: pick a registered one or type a path" : placeholder}
          aria-label="Working directory"
          className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-black/40 px-3 py-2 font-mono text-slate-100"
        />
        <button
          type="button"
          onClick={() => void toggle()}
          disabled={busy || !current}
          title={isRegistered ? "Remove from registered folders" : "Register this folder"}
          aria-label={isRegistered ? "Remove from registered folders" : "Register this folder"}
          aria-pressed={isRegistered}
          className="shrink-0 rounded-lg border border-slate-700 bg-black/40 px-2.5 text-slate-300 hover:text-indigo-200 disabled:opacity-40"
        >
          {isRegistered ? <BookmarkCheck className="h-4 w-4 text-indigo-300" /> : <Bookmark className="h-4 w-4" />}
        </button>
      </div>
      <datalist id={listId}>
        {workdirSuggestions(registered, recent).map((dir) => (
          <option key={dir} value={dir} />
        ))}
      </datalist>
      {error && <div className="mt-1 text-[11px] text-rose-300">{error}</div>}
    </div>
  );
}
