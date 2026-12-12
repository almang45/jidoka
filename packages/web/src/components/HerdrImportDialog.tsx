import { useCallback, useEffect, useState } from "react";
import { useEscape } from "../escape";
import type { HerdrTerminalList } from "@nakhoda/shared";
import { RefreshCw, X } from "lucide-react";
import { api } from "../api";

interface Props {
  onClose: () => void;
  /** Called with the workspace id after an import, or with the existing one for an imported terminal. */
  onOpenWorkspace: (workspaceId: string) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function HerdrImportDialog({ onClose, onOpenWorkspace }: Readonly<Props>) {
  const [list, setList] = useState<HerdrTerminalList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState<string | null>(null);
  useEscape(true, onClose);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setList(await api.listHerdrTerminals());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .listHerdrTerminals()
      .then((next) => {
        if (!cancelled) setList(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorText(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleImport = async (address: string) => {
    setImporting(address);
    setError(null);
    try {
      const ws = await api.importHerdrTerminal(address);
      onOpenWorkspace(ws.id);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setImporting(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div className="w-full max-w-lg space-y-3 rounded-xl border border-slate-700 bg-[#111622] p-5 text-xs">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-100">Import from Herdr</h2>
          <div className="flex items-center gap-2">
            <button onClick={() => void load()} disabled={loading} title="Refresh" className="text-slate-400 hover:text-white">
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button onClick={onClose} title="Close" className="text-slate-400 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <p className="text-[11px] text-slate-400">
          Each import opens a tmux workspace running <code className="text-slate-300">hc attach</code> on a live Herdr
          terminal. The Herdr terminal keeps running when you detach (ctrl+\) or delete the workspace.
        </p>
        {error && <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1.5 text-rose-300">{error}</div>}
        {list && !list.available && (
          <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-amber-200">{list.error}</div>
        )}
        {list?.available && list.terminals.length === 0 && (
          <div className="text-slate-400">No live Herdr terminals.</div>
        )}
        <div className="max-h-80 space-y-1.5 overflow-y-auto">
          {list?.terminals.map((t) => (
            <div key={t.address} className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-900/70 px-2.5 py-2">
              <div className="min-w-0">
                <div className="truncate font-medium text-slate-100">
                  {t.name ?? t.title ?? t.where ?? t.address} <span className="font-mono text-slate-500">{t.address}</span>
                </div>
                <div className="truncate text-[11px] text-slate-400">
                  {(t.name ?? t.title) && t.where ? `${t.where} · ` : ""}
                  {t.agent}
                  {t.status ? ` · ${t.status}` : ""}
                  {t.cwd ? ` · ${t.cwd}` : ""}
                </div>
              </div>
              {t.importedAs ? (
                <button
                  onClick={() => {
                    if (t.importedAs) onOpenWorkspace(t.importedAs);
                    onClose();
                  }}
                  className="shrink-0 rounded border border-slate-700 px-2 py-1 text-slate-300 hover:border-indigo-500"
                >
                  Open
                </button>
              ) : (
                <button
                  onClick={() => void handleImport(t.address)}
                  disabled={importing !== null}
                  className="shrink-0 rounded bg-indigo-600 px-2 py-1 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {importing === t.address ? "Importing…" : "Import"}
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
