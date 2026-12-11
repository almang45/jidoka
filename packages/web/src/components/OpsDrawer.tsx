import { useState } from "react";
import type { AgentEngine, BuiltinModId, OpsSnapshot, RuntimeBackend } from "@nakhoda/shared";
import {
  Bot,
  Briefcase,
  GitBranch,
  Play,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import { api } from "../api";

interface Props {
  ops: OpsSnapshot | null;
  onClose: () => void;
  onRefresh: () => void;
  onSpawnWorkspace: (opts: {
    name: string;
    engine: AgentEngine;
    backend: RuntimeBackend;
    cwd: string;
  }) => void;
}

type DrawerTab = "worktrees" | "jobs" | "bots";

const TAB_MOD: Record<DrawerTab, BuiltinModId> = { worktrees: "worktrees", jobs: "bgJobs", bots: "bots" };

export function OpsDrawer({ ops, onClose, onRefresh, onSpawnWorkspace }: Props) {
  const [picked, setPicked] = useState<DrawerTab>("worktrees");
  const off = new Set(ops?.disabledMods ?? []);
  const tabs = (
    [
      ["worktrees", "Worktrees", GitBranch, ops?.worktrees.length ?? 0],
      ["jobs", "Bg Jobs", Briefcase, ops?.bgJobs.length ?? 0],
      ["bots", "Bots", Bot, ops?.bots.length ?? 0],
    ] as const
  ).filter(([key]) => !off.has(TAB_MOD[key]));
  // A tab whose mod was switched off falls back to the first one still on.
  const tab: DrawerTab | undefined = tabs.some(([key]) => key === picked) ? picked : tabs[0]?.[0];

  return (
    <aside className="flex h-full w-96 shrink-0 flex-col border-l border-slate-800 bg-[#0d111a] text-xs">
      <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2.5">
        <div className="flex items-center gap-1">
          {tabs.map(([key, label, Icon, count]) => (
            <button
              key={key}
              onClick={() => setPicked(key)}
              className={`flex items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1.5 font-medium transition ${
                tab === key
                  ? "bg-indigo-600/25 text-indigo-200 border border-indigo-500/40"
                  : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
              <span className="rounded bg-black/40 px-1 text-[10px]">{count}</span>
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={onRefresh}
            title="Refresh Ops"
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={onClose}
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
        {tab === undefined && (
          <p className="text-slate-500">Every Ops mod is off. Switch them on in Settings → Mods.</p>
        )}
        {tab === "worktrees" && (
          <>
            {(ops?.worktrees ?? []).length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-800 p-4 text-center text-slate-500">
                No <code className="text-slate-300">.claude/worktrees</code> or{" "}
                <code className="text-slate-300">.nakhoda/worktrees</code> repos discovered under your workspace roots.
              </div>
            ) : (
              ops!.worktrees.map((repo) => (
                <div
                  key={repo.path}
                  className="rounded-lg border border-slate-800 bg-slate-900/60 overflow-hidden"
                >
                  <div className="flex items-center justify-between border-b border-slate-800/80 px-3 py-2 bg-slate-900">
                    <span className="font-semibold text-slate-200 truncate">{repo.name}</span>
                    {repo.account && (
                      <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-mono text-indigo-300">
                        {repo.account}
                      </span>
                    )}
                  </div>
                  <div className="divide-y divide-slate-800/60">
                    {repo.worktrees.map((w) => (
                      <div key={w.path} className="px-3 py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 font-mono text-[11px] text-slate-200 truncate">
                            {w.branch || w.head}
                            {w.nakhoda && (
                              <span className="rounded bg-emerald-500/15 px-1 text-[9px] uppercase text-emerald-300">
                                nakhoda
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-slate-500">
                            {w.dirty > 0 ? `${w.dirty} changed` : "clean"}
                            {w.ahead > 0 ? ` · ↑${w.ahead}` : ""}
                            {w.behind > 0 ? ` · ↓${w.behind}` : ""}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            onClick={() =>
                              onSpawnWorkspace({
                                name: `${repo.name}:${w.branch || w.head}`,
                                engine: "shell",
                                backend: "tmux",
                                cwd: w.path,
                              })
                            }
                            title="Open tmux shell here"
                            className="rounded border border-slate-700 bg-slate-800 px-1.5 py-1 text-[10px] text-slate-200 hover:bg-slate-700"
                          >
                            <Terminal className="h-3 w-3" />
                          </button>
                          <button
                            onClick={() =>
                              onSpawnWorkspace({
                                name: `${repo.name}:${w.branch || w.head}`,
                                engine: repo.account ? (`claude:${repo.account}` as AgentEngine) : "claude",
                                backend: "chat",
                                cwd: w.path,
                              })
                            }
                            className="flex items-center gap-1 rounded bg-indigo-600 px-2 py-1 text-[10px] font-medium text-white hover:bg-indigo-500"
                          >
                            <Play className="h-2.5 w-2.5" /> Agent
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))
            )}
          </>
        )}

        {tab === "jobs" && (
          <>
            {(ops?.bgJobs ?? []).length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-800 p-4 text-center text-slate-500">
                No background jobs found in <code className="text-slate-300">~/.claude*/jobs</code>.
              </div>
            ) : (
              ops!.bgJobs.map((j) => (
                <div
                  key={j.key}
                  className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-200 truncate">{j.name}</span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono text-slate-300">
                      {j.account} · {j.state}
                    </span>
                  </div>
                  {j.intent && (
                    <p className="text-[11px] text-slate-400 line-clamp-2">{j.intent}</p>
                  )}
                  <div className="flex items-center justify-between pt-1 text-[10px] text-slate-500 font-mono">
                    <span className="truncate max-w-[200px]">{j.cwd}</span>
                    <span>{j.tokens.toLocaleString()} tok</span>
                  </div>
                </div>
              ))
            )}
          </>
        )}

        {tab === "bots" && (
          <>
            {(ops?.bots ?? []).length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-800 p-4 text-center text-slate-500">
                {ops?.botsUnavailableReason ?? (
                  <>
                    No launchd (macOS) or systemd user (Linux) bots found. Configure prefixes via{" "}
                    <code className="text-slate-300">NAKHODA_BOT_PREFIXES</code>.
                  </>
                )}
              </div>
            ) : (
              ops!.bots.map((b) => (
                <div
                  key={b.label}
                  className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-slate-200 truncate">{b.name}</div>
                    <div className="text-[10px] text-slate-500 font-mono">
                      {b.schedule} · {b.state}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      b.okToday
                        ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                        : "bg-slate-800 text-slate-400"
                    }`}
                  >
                    {b.okToday ? "OK today" : "Pending"}
                  </span>
                </div>
              ))
            )}
          </>
        )}
      </div>

      {/* Quick link to open skills */}
      <div className="border-t border-slate-800 px-3 py-2 text-[11px] text-slate-500 flex items-center justify-between">
        <span>{off.has("andon") ? "Andon bridge off" : "Andon bridge: ~/.cache/claude-andon"}</span>
        <button
          onClick={() => api.refreshOps(true)}
          className="text-indigo-400 hover:text-indigo-300"
        >
          Rescan
        </button>
      </div>
    </aside>
  );
}
