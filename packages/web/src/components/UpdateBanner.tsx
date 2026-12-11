import { useCallback, useEffect, useRef, useState } from "react";
import { Download, X } from "lucide-react";
import { tauriUpdater, type AvailableUpdate, type Updater } from "../updater";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "available"; update: AvailableUpdate }
  | { kind: "installing"; version: string; downloaded: number; total: number | null }
  | { kind: "restarting"; version: string }
  | { kind: "upToDate" }
  | { kind: "error"; message: string };

interface Props {
  updater?: Updater;
  intervalMs?: number;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const megabytes = (bytes: number): string => `${(bytes / 1_048_576).toFixed(1)} MB`;

function progressText(downloaded: number, total: number | null): string {
  if (!total) return `Downloading… ${megabytes(downloaded)}`;
  return `Downloading… ${Math.min(100, Math.round((downloaded / total) * 100))}%`;
}

/**
 * Desktop-only update flow: checks on launch, every six hours and on the tray's "Check for Updates…".
 * Automatic checks stay silent unless an update exists; only a requested check reports "up to date" or errors.
 */
export function UpdateBanner({ updater = tauriUpdater, intervalMs = SIX_HOURS_MS }: Readonly<Props>) {
  const [state, setState] = useState<UpdateState>({ kind: "idle" });
  // A version the user postponed is not offered again by automatic checks this session.
  const postponed = useRef<string | null>(null);
  const busy = useRef(false);
  // Separate from busy: a check that was already running must not reset the UI or release the lock mid-install.
  const installing = useRef(false);

  const runCheck = useCallback(
    async (requested: boolean) => {
      if (busy.current || installing.current) return;
      busy.current = true;
      if (requested) setState({ kind: "checking" });
      try {
        const update = await updater.check();
        if (installing.current) return;
        if (update && (requested || update.version !== postponed.current)) {
          setState({ kind: "available", update });
        } else if (requested) {
          setState({ kind: "upToDate" });
        }
      } catch (err) {
        if (requested && !installing.current) setState({ kind: "error", message: `Update check failed: ${errorText(err)}` });
        else console.warn(JSON.stringify({ component: "updater", event: "check_failed", error: errorText(err) }));
      } finally {
        busy.current = false;
      }
    },
    [updater]
  );

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let unlisten: (() => void) | undefined;
    updater
      .enabled()
      .then(async (enabled) => {
        if (!enabled || cancelled) return;
        void runCheck(false);
        timer = setInterval(() => void runCheck(false), intervalMs);
        const stop = await updater.onCheckRequest(() => void runCheck(true));
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch((err: unknown) => console.warn(JSON.stringify({ component: "updater", event: "init_failed", error: errorText(err) })));
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      unlisten?.();
    };
  }, [updater, intervalMs, runCheck]);

  const install = async (update: AvailableUpdate) => {
    if (installing.current) return;
    installing.current = true;
    setState({ kind: "installing", version: update.version, downloaded: 0, total: null });
    try {
      await update.install((downloaded, total) => setState({ kind: "installing", version: update.version, downloaded, total }));
    } catch (err) {
      installing.current = false;
      setState({ kind: "error", message: `Update failed: ${errorText(err)}. Nakhoda ${update.currentVersion} is still running.` });
      return;
    }
    setState({ kind: "restarting", version: update.version });
    try {
      await updater.stopDaemon();
      await updater.relaunch();
    } catch (err) {
      installing.current = false;
      setState({ kind: "error", message: `Nakhoda ${update.version} is installed but could not restart (${errorText(err)}). Quit and reopen Nakhoda.` });
    }
  };

  const postpone = (version: string) => {
    postponed.current = version;
    setState({ kind: "idle" });
  };

  if (state.kind === "idle") return null;

  const dismissible = state.kind === "upToDate" || state.kind === "error";

  return (
    <div role="status" className="rounded-xl border border-slate-700 bg-[#111622] p-3 text-xs text-slate-200 shadow-xl">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          {state.kind === "checking" && <p>Checking for updates…</p>}
          {state.kind === "upToDate" && <p>Nakhoda is up to date.</p>}
          {state.kind === "error" && <p className="text-rose-300">{state.message}</p>}
          {state.kind === "available" && (
            <>
              <p className="font-semibold text-slate-100">
                Nakhoda {state.update.version} is available (you have {state.update.currentVersion}).
              </p>
              {state.update.notes && <p className="line-clamp-4 whitespace-pre-line text-[11px] text-slate-400">{state.update.notes}</p>}
              <p className="text-[11px] text-slate-500">Running agents keep going: their tmux sessions survive the restart.</p>
            </>
          )}
          {state.kind === "installing" && (
            <p>
              Installing Nakhoda {state.version}. {progressText(state.downloaded, state.total)}
            </p>
          )}
          {state.kind === "restarting" && <p>Restarting into Nakhoda {state.version}…</p>}
        </div>
        {dismissible && (
          <button onClick={() => setState({ kind: "idle" })} title="Dismiss" className="text-slate-400 hover:text-white">
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {state.kind === "available" && (
        <div className="mt-2 flex justify-end gap-2">
          <button onClick={() => postpone(state.update.version)} className="rounded border border-slate-700 px-2 py-1 text-slate-300 hover:border-indigo-500">
            Later
          </button>
          <button
            onClick={() => void install(state.update)}
            className="flex items-center gap-1 rounded bg-indigo-600 px-2 py-1 font-semibold text-white hover:bg-indigo-500"
          >
            <Download className="h-3.5 w-3.5" /> Download & restart
          </button>
        </div>
      )}
    </div>
  );
}
