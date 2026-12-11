import { useState } from "react";
import type { OpsSnapshot } from "@nakhoda/shared";
import {
  Activity,
  Cloud,
  Columns2,
  PanelRight,
  RefreshCw,
  ShieldAlert,
  UserCheck,
  X,
} from "lucide-react";
import { api } from "../api";

interface Props {
  ops: OpsSnapshot | null;
  splitMode: boolean;
  onToggleSplit: () => void;
  opsDrawerOpen: boolean;
  onToggleOpsDrawer: () => void;
  onOpsUpdated: (ops: OpsSnapshot) => void;
}

export function TopOpsBar({
  ops,
  splitMode,
  onToggleSplit,
  opsDrawerOpen,
  onToggleOpsDrawer,
  onOpsUpdated,
}: Props) {
  const [infraOpen, setInfraOpen] = useState(false);
  const [acctOpen, setAcctOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [acctError, setAcctError] = useState<string | null>(null);

  const lamp = ops?.andon.lamp ?? "green";
  const lampCls =
    lamp === "red"
      ? "bg-rose-500 shadow-[0_0_10px_rgba(244,63,94,0.8)]"
      : lamp === "yellow"
        ? "bg-amber-400 shadow-[0_0_10px_rgba(251,191,36,0.7)]"
        : "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.6)]";

  const accountNames = ops?.accountGuard.availableAccounts ?? [];
  const pctStr = (v: number | null | undefined) =>
    v === null || v === undefined ? "–" : `${Math.round(v)}%`;

  const infra = ops?.infra;
  // Mods switched off in Settings; an older daemon sends no list, which means all on.
  const off = new Set(ops?.disabledMods ?? []);
  const drawerHasContent = !(off.has("worktrees") && off.has("bgJobs") && off.has("bots"));
  const defaultAccount = ops?.accountGuard.defaultAccount ?? null;

  const handleDefaultAccount = async (account: string) => {
    setBusy(true);
    setAcctError(null);
    try {
      await api.updateSettings({ defaultClaudeAccount: account || null });
      onOpsUpdated(await api.refreshOps());
    } catch (err) {
      setAcctError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchKube = async (ctx: string) => {
    setBusy(true);
    try {
      const next = await api.switchKubeContext(ctx);
      onOpsUpdated(next);
      setInfraOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchGcloud = async (cfg: string) => {
    setBusy(true);
    try {
      const next = await api.switchGcloudConfig(cfg);
      onOpsUpdated(next);
      setInfraOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <header className="relative flex h-11 shrink-0 items-center justify-between border-b border-slate-800/90 bg-[#0c1018] px-3 text-xs">
      {/* Left: Andon Lamp + Tool badges */}
      <div className="flex items-center gap-2.5 shrink-0">
        {!off.has("andon") && (
          <div
            title={`Andon Bridge (${ops?.andon.workingCount ?? 0} working, ${ops?.andon.blockedCount ?? 0} blocked)`}
            className="flex items-center gap-2 whitespace-nowrap rounded-full border border-slate-800 bg-slate-900/90 px-2.5 py-1"
          >
            <span className={`h-2.5 w-2.5 rounded-full ${lampCls}`} />
            <span className="font-medium text-slate-200">
              {lamp === "red"
                ? `${ops?.andon.blockedCount ?? 0} needs you`
                : lamp === "yellow"
                  ? `${ops?.andon.workingCount ?? 0} working`
                  : "All clear"}
            </span>
          </div>
        )}

        {ops && (
          <div className="hidden lg:flex items-center gap-1 text-[10px] font-mono">
            {(
              [
                ["tmux", ops.tools.tmux],
                ["claude", ops.tools.claude],
                ["agy", ops.tools.agy],
              ] as const
            ).map(([label, ok]) => (
              <span
                key={label}
                className={`rounded px-1.5 py-0.5 ${
                  ok
                    ? "bg-emerald-500/10 text-emerald-300 border border-emerald-500/20"
                    : "bg-slate-800/60 text-slate-500 border border-slate-800"
                }`}
              >
                {label}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Right: Account Guard Chip + Infra Chip + Split + Ops Drawer */}
      <div className="flex items-center gap-2">
        {/* Account Guard Chip */}
        <button
          onClick={() => {
            setAcctOpen((v) => !v);
            setInfraOpen(false);
          }}
          className="flex items-center gap-2 whitespace-nowrap shrink-0 rounded-lg border border-slate-700/80 bg-slate-900/90 px-2.5 py-1 hover:bg-slate-800"
        >
          <UserCheck className="h-3.5 w-3.5 text-indigo-400" />
          <span className="font-mono text-[11px]">
            {accountNames.length === 0 ? (
              <span className="text-slate-400">accounts</span>
            ) : (
              accountNames.map((acc, idx) => {
                const u = ops?.accountGuard.accounts[acc];
                return (
                  <span key={acc}>
                    {idx > 0 && <span className="mx-1.5 text-slate-600">|</span>}
                    <span className={idx % 2 === 0 ? "text-fuchsia-300" : "text-sky-300"}>
                      {acc}
                    </span>{" "}
                    {pctStr(u?.h5)}/{pctStr(u?.d7)}
                  </span>
                );
              })
            )}
          </span>
        </button>

        {/* Infra Chip (kube + gcloud, RED on prod!) */}
        {!off.has("infra") && (
          <button
            onClick={() => {
              setInfraOpen((v) => !v);
              setAcctOpen(false);
            }}
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[11px] transition ${
              infra?.isProd
                ? "border-rose-500/80 bg-rose-500/20 text-rose-200 animate-pulse"
                : "border-slate-700/80 bg-slate-900/90 text-slate-200 hover:bg-slate-800"
            }`}
          >
            {infra?.isProd ? (
              <ShieldAlert className="h-3.5 w-3.5 text-rose-400" />
            ) : (
              <Cloud className="h-3.5 w-3.5 text-cyan-400" />
            )}
            <span className="max-w-[140px] truncate">
              {infra?.kubeContext || "no-kube"}
            </span>
            {infra?.gcloudProject && (
              <>
                <span className="text-slate-500">·</span>
                <span className="max-w-[110px] truncate text-slate-300">
                  {infra.gcloudProject}
                </span>
              </>
            )}
          </button>
        )}

        <button
          onClick={onToggleSplit}
          title="Toggle side-by-side split pane"
          className={`flex items-center gap-1 rounded-lg border px-2 py-1 ${
            splitMode
              ? "border-indigo-500 bg-indigo-500/20 text-indigo-200"
              : "border-slate-700/80 bg-slate-900/90 text-slate-300 hover:bg-slate-800"
          }`}
        >
          <Columns2 className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Split</span>
        </button>

        {drawerHasContent && (
          <button
            onClick={onToggleOpsDrawer}
            title="Toggle Ops Panel (Worktrees, Bg Jobs, Bots)"
            className={`flex items-center gap-1 rounded-lg border px-2.5 py-1 ${
              opsDrawerOpen
                ? "border-indigo-500 bg-indigo-500/20 text-indigo-200"
                : "border-slate-700/80 bg-slate-900/90 text-slate-300 hover:bg-slate-800"
            }`}
          >
            <PanelRight className="h-3.5 w-3.5" />
            <span>Ops</span>
            {(ops?.bgJobs.filter((j) => j.state === "working" || j.state === "blocked")
              .length ?? 0) > 0 && (
              <span className="ml-0.5 rounded-full bg-amber-500/20 px-1.5 text-[10px] text-amber-300">
                {ops?.bgJobs.filter((j) => j.state === "working" || j.state === "blocked").length}
              </span>
            )}
          </button>
        )}
      </div>

      {/* Account Guard Popup */}
      {acctOpen && (
        <div className="absolute right-3 top-12 z-50 w-80 rounded-xl border border-slate-700 bg-[#111622] p-3.5 shadow-2xl">
          <div className="flex items-center justify-between mb-2.5">
            <span className="font-semibold text-slate-100 flex items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 text-indigo-400" /> Account Guard (5h / 7d)
            </span>
            <button onClick={() => setAcctOpen(false)} className="text-slate-400 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>
          {(accountNames.length > 0 || defaultAccount) && (
            <label className="mb-2.5 block text-[11px] text-slate-400">
              Default account for plain <code className="text-slate-300">claude</code>
              <select
                value={defaultAccount ?? ""}
                disabled={busy}
                onChange={(e) => void handleDefaultAccount(e.target.value)}
                className="mt-1 w-full rounded border border-slate-700 bg-black/40 px-2 py-1 text-xs text-slate-100"
              >
                <option value="">Inherit (daemon CLAUDE_CONFIG_DIR, else ~/.claude)</option>
                {/* Keep a default that dropped out of discovery visible, so it can be seen and cleared. */}
                {defaultAccount && !accountNames.includes(defaultAccount) && (
                  <option value={defaultAccount}>{defaultAccount} (not detected)</option>
                )}
                {accountNames.map((acc) => (
                  <option key={acc} value={acc}>
                    {acc} (~/.claude-{acc})
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-slate-500">
                Each new plain Claude workspace is pinned to it when created; crew jobs and schedule runs use the default current at each run.
              </span>
              {acctError && <span className="mt-1 block text-rose-400">{acctError}</span>}
            </label>
          )}
          <div className="space-y-2.5">
            {accountNames.length === 0 ? (
              <div className="text-[11px] text-slate-400">
                No multi-account <code className="text-slate-300">~/.claude-*</code> profiles detected.
              </div>
            ) : (
              accountNames.map((acc) => {
                const u = ops?.accountGuard.accounts[acc];
                return (
                  <div
                    key={acc}
                    className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5"
                  >
                    <div className="flex items-center justify-between text-xs mb-1">
                      <span className="font-semibold uppercase text-slate-200">
                        Claude ({acc}){acc === defaultAccount ? " · default" : ""}
                      </span>
                      <span className="text-[11px] text-slate-400">
                        Cap {u?.cap ?? 90}%
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
                      <div className="rounded bg-black/40 px-2 py-1">
                        <span className="text-slate-400">5h:</span>{" "}
                        <span className="text-slate-100">{pctStr(u?.h5)}</span>
                      </div>
                      <div className="rounded bg-black/40 px-2 py-1">
                        <span className="text-slate-400">7d:</span>{" "}
                        <span className="text-slate-100">{pctStr(u?.d7)}</span>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
          <p className="mt-2.5 text-[11px] text-slate-400">
            Reads <code className="text-slate-300">~/.local/state/session-migrate/usage-*.json</code>.
            {ops?.accountGuard.migrationAvailable
              ? " session-migrate script detected."
              : " Configure profiles via ~/.claude-* or NAKHODA_ACCOUNTS."}
          </p>
        </div>
      )}

      {/* Infra Switcher Popup */}
      {infraOpen && !off.has("infra") && (
        <div className="absolute right-3 top-12 z-50 w-96 rounded-xl border border-slate-700 bg-[#111622] p-3.5 shadow-2xl">
          <div className="flex items-center justify-between mb-2.5">
            <span className="font-semibold text-slate-100 flex items-center gap-1.5">
              <Cloud className="h-3.5 w-3.5 text-cyan-400" /> Infra Switcher
            </span>
            <div className="flex items-center gap-1.5">
              <button
                onClick={async () => onOpsUpdated(await api.refreshOps(false))}
                className="text-slate-400 hover:text-white"
                title="Refresh"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
              <button onClick={() => setInfraOpen(false)} className="text-slate-400 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400 mb-1.5">
                Kubernetes Contexts
              </div>
              <div className="max-h-36 overflow-y-auto space-y-1">
                {(infra?.availableContexts ?? []).length === 0 ? (
                  <div className="text-slate-500 text-[11px]">No kubectl contexts found.</div>
                ) : (
                  infra!.availableContexts.map((ctx) => (
                    <button
                      key={ctx}
                      disabled={busy}
                      onClick={() => handleSwitchKube(ctx)}
                      className={`w-full text-left rounded px-2.5 py-1.5 font-mono text-[11px] flex items-center justify-between ${
                        ctx === infra?.kubeContext
                          ? "bg-indigo-600/30 text-indigo-200 border border-indigo-500/50"
                          : "bg-slate-900/70 text-slate-300 hover:bg-slate-800"
                      }`}
                    >
                      <span className="truncate">{ctx}</span>
                      {ctx === infra?.kubeContext && (
                        <span className="text-[10px] text-indigo-300">active</span>
                      )}
                    </button>
                  ))
                )}
              </div>
            </div>

            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400 mb-1.5">
                GCloud Configurations
              </div>
              <div className="max-h-36 overflow-y-auto space-y-1">
                {(infra?.availableGcloudConfigs ?? []).length === 0 ? (
                  <div className="text-slate-500 text-[11px]">No gcloud configs found.</div>
                ) : (
                  infra!.availableGcloudConfigs.map((cfg) => (
                    <button
                      key={cfg}
                      disabled={busy}
                      onClick={() => handleSwitchGcloud(cfg)}
                      className={`w-full text-left rounded px-2.5 py-1.5 font-mono text-[11px] flex items-center justify-between ${
                        cfg === infra?.gcloudConfig
                          ? "bg-cyan-600/30 text-cyan-200 border border-cyan-500/50"
                          : "bg-slate-900/70 text-slate-300 hover:bg-slate-800"
                      }`}
                    >
                      <span className="truncate">{cfg}</span>
                      {cfg === infra?.gcloudConfig && (
                        <span className="text-[10px] text-cyan-300">active</span>
                      )}
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
