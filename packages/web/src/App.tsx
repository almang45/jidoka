import { useEffect, useMemo, useState } from "react";
import type {
  AgentEngine,
  CrewJob,
  CrewMember,
  NotificationToast,
  OpsSnapshot,
  RoleTemplate,
  RuntimeBackend,
  ScheduledPrompt,
  ServerEvent,
  Workspace,
} from "@jidoka/shared";
import {
  Bell,
  Bot,
  Brain,
  Clock,
  Plus,
  Terminal,
  Users,
  X,
} from "lucide-react";
import { api, getWsBase } from "./api";
import { UnauthorizedError, getToken, markUnauthorized, useAuthState, wsProtocols } from "./auth";
import { TopOpsBar } from "./components/TopOpsBar";
import { TerminalPane } from "./components/TerminalPane";
import { ChatPane } from "./components/ChatPane";
import { CrewBoard } from "./components/CrewBoard";
import { EngineSelect } from "./components/EngineSelect";
import { SchedulesSkillsView } from "./components/SchedulesSkillsView";
import { OpsDrawer } from "./components/OpsDrawer";
import { ApprovalPrompt } from "./components/ApprovalPrompt";
import { maybeOsNotify, requestOsNotifyPermissionOnFirstGesture } from "./osNotify";
import { childStatusSummary, flattenWorkspaceTree } from "./workspaceTree";
import { MemoryView } from "./components/MemoryView";

type NavMode = "workspace" | "crew" | "schedules" | "memory";

function statusDotClass(w: Workspace): string {
  if (w.status === "blocked" || w.needsAttention) {
    return "bg-orange-400 needs-attention-ring";
  }
  if (w.status === "working") return "bg-amber-400 animate-pulse";
  if (w.status === "done") return "bg-emerald-400";
  if (w.status === "error") return "bg-rose-500";
  return "bg-slate-500";
}

function UnauthorizedScreen() {
  return (
    <div className="flex h-screen flex-col items-center justify-center bg-[#090b10] p-6 text-center">
      <div className="mb-4 flex h-16 w-16 items-center justify-center overflow-hidden rounded-2xl border border-slate-700/80 shadow-lg">
        <img src="/icon-192.png" alt="Jidoka" className="h-full w-full object-cover" />
      </div>
      <h2 className="text-base font-semibold text-slate-100">Unauthorized</h2>
      <p className="mt-2 max-w-md text-xs leading-relaxed text-slate-400">
        This page needs the access token of your Jidoka daemon. Open the login URL the daemon
        printed on start (<code className="text-indigo-300">JIDOKA_LOGIN_URL=…</code>), or run{" "}
        <code className="text-indigo-300">jidoka login-url</code> on the daemon host.
      </p>
    </div>
  );
}

export function App() {
  const unauthorized = useAuthState() === "unauthorized";
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  // Sidebar rendering and Alt+Up/Down must walk the same pre-order tree, not the daemon's flat order.
  const treeRows = useMemo(() => flattenWorkspaceTree(workspaces), [workspaces]);
  const [crew, setCrew] = useState<CrewMember[]>([]);
  const [jobs, setJobs] = useState<CrewJob[]>([]);
  const [schedules, setSchedules] = useState<ScheduledPrompt[]>([]);
  const [ops, setOps] = useState<OpsSnapshot | null>(null);
  const accounts = useMemo(() => ops?.accountGuard.availableAccounts ?? [], [ops]);
  // "" keeps plain `claude`, which uses the daemon's default account.
  const [welcomeAccount, setWelcomeAccount] = useState("");
  const claudeEngine: AgentEngine = welcomeAccount ? `claude:${welcomeAccount}` : "claude";
  const [toasts, setToasts] = useState<NotificationToast[]>([]);

  const [nav, setNav] = useState<NavMode>("workspace");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [secondaryId, setSecondaryId] = useState<string | null>(null);
  const [splitMode, setSplitMode] = useState(false);
  const [opsDrawerOpen, setOpsDrawerOpen] = useState(false);

  // New workspace modal
  const [showNew, setShowNew] = useState(false);
  const [newName, setNewName] = useState("");
  const [newEngine, setNewEngine] = useState<AgentEngine>("claude");
  const [newBackend, setNewBackend] = useState<RuntimeBackend>("tmux");
  const [newCwd, setNewCwd] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const [newWorktree, setNewWorktree] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);
  const [newTemplate, setNewTemplate] = useState("");
  const [templates, setTemplates] = useState<RoleTemplate[]>([]);

  useEffect(() => {
    if (!showNew) return;
    api.listTemplates().then(setTemplates, (err: unknown) => {
      console.warn("[jidoka] could not load role templates", err);
    });
  }, [showNew]);

  useEffect(() => {
    if (unauthorized) return;
    if (!getToken()) {
      markUnauthorized();
      return;
    }

    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;
    let disposed = false;

    const scheduleReconnect = () => {
      // A WS handshake rejection is indistinguishable from a network drop, so ask the REST API why.
      api
        .checkAuth()
        .then(() => {
          if (!disposed) retryTimer = window.setTimeout(connect, 2000);
        })
        .catch((err: unknown) => {
          if (disposed || err instanceof UnauthorizedError) return;
          console.warn("[jidoka] daemon unreachable, retrying", err);
          retryTimer = window.setTimeout(connect, 2000);
        });
    };

    const connect = () => {
      ws = new WebSocket(`${getWsBase()}/ws/events`, wsProtocols());
      ws.onmessage = (evt) => {
        const msg = JSON.parse(evt.data as string) as ServerEvent;
        if (msg.type === "snapshot") {
          setWorkspaces(msg.workspaces);
          setCrew(msg.crew);
          setJobs(msg.jobs);
          setSchedules(msg.schedules);
          setOps(msg.ops);
          setActiveId((prev) => prev || msg.workspaces[0]?.id || null);
        } else if (msg.type === "workspace_updated") {
          setWorkspaces((prev) => {
            const exists = prev.some((w) => w.id === msg.workspace.id);
            return exists
              ? prev.map((w) => (w.id === msg.workspace.id ? msg.workspace : w))
              : [msg.workspace, ...prev];
          });
        } else if (msg.type === "workspace_removed") {
          setWorkspaces((prev) => prev.filter((w) => w.id !== msg.id));
          setActiveId((prev) => (prev === msg.id ? null : prev));
          setSecondaryId((prev) => (prev === msg.id ? null : prev));
        } else if (msg.type === "crew_updated") {
          setCrew(msg.crew);
        } else if (msg.type === "jobs_updated") {
          setJobs(msg.jobs);
        } else if (msg.type === "schedules_updated") {
          setSchedules(msg.schedules);
        } else if (msg.type === "ops_updated") {
          setOps(msg.ops);
        } else if (msg.type === "toast") {
          maybeOsNotify(msg.toast);
          setToasts((prev) => [msg.toast, ...prev].slice(0, 4));
          window.setTimeout(() => {
            setToasts((prev) => prev.filter((t) => t.id !== msg.toast.id));
          }, 5000);
        }
      };
      ws.onclose = () => {
        if (!disposed) scheduleReconnect();
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [unauthorized]);

  useEffect(() => requestOsNotifyPermissionOnFirstGesture(), []);

  // Keyboard shortcuts (cmux / awak style)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && e.key.toLowerCase() === "u") {
        e.preventDefault();
        const urgent = workspaces.find((w) => w.needsAttention || w.status === "blocked" || w.unread > 0);
        if (urgent) {
          setActiveId(urgent.id);
          setNav("workspace");
          api.markRead(urgent.id);
        }
      } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        if (treeRows.length === 0) return;
        const idx = treeRows.findIndex((r) => r.workspace.id === activeId);
        const delta = e.key === "ArrowUp" ? -1 : 1;
        const next = treeRows[(idx + delta + treeRows.length) % treeRows.length]?.workspace;
        if (next) {
          setActiveId(next.id);
          setNav("workspace");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [workspaces, treeRows, activeId]);

  const handleSelectWorkspace = (w: Workspace, asSecondary = false) => {
    setNav("workspace");
    if (asSecondary && splitMode) {
      setSecondaryId(w.id);
    } else {
      setActiveId(w.id);
    }
    if (w.unread > 0 || w.needsAttention) {
      api.markRead(w.id).catch(() => {});
    }
  };

  const handleCreateWorkspace = async () => {
    setNewError(null);
    let ws: Workspace;
    try {
      ws = await api.createWorkspace({
        name: newName.trim() || undefined,
        engine: newEngine,
        backend: newBackend,
        cwd: newCwd.trim() || undefined,
        prompt: newPrompt.trim() || undefined,
        worktree: newWorktree || undefined,
        templateSlug: newTemplate || undefined,
      });
    } catch (err) {
      // e.g. "Not inside a git repository" for a worktree launch: keep the form open with the reason.
      setNewError(err instanceof Error ? err.message : String(err));
      return;
    }
    setActiveId(ws.id);
    setNav("workspace");
    setShowNew(false);
    setNewName("");
    setNewPrompt("");
    setNewWorktree(false);
  };

  const activeWs = workspaces.find((w) => w.id === activeId) ?? workspaces[0] ?? null;
  const secondaryWs =
    workspaces.find((w) => w.id === secondaryId) ??
    workspaces.find((w) => w.id !== activeWs?.id) ??
    null;

  const reviewCount = jobs.filter((j) => j.status === "review").length;

  const renderWorkspacePane = (ws: Workspace | null) => {
    if (!ws) {
      return (
        <div className="flex h-full flex-col items-center justify-center bg-[#0b0e14] p-6 text-center">
          <div className="mb-4 flex h-16 w-16 items-center justify-center overflow-hidden rounded-2xl border border-slate-700/80 shadow-lg">
            <img src="/icon-192.png" alt="Jidoka" className="h-full w-full object-cover" />
          </div>
          <h2 className="text-base font-semibold text-slate-100">Welcome to Jidoka</h2>
          <p className="mt-1 max-w-md text-xs text-slate-400 leading-relaxed">
            Unified AI Agent Factory Harness running Claude CLI and Antigravity CLI on tmux, with
            split panes, Crew Kanban, scheduled prompts, and Andon ops telemetry.
          </p>
          {accounts.length > 0 && (
            <label className="mt-5 flex items-center gap-2 text-xs text-slate-400">
              Claude account
              <select
                value={welcomeAccount}
                onChange={(e) => setWelcomeAccount(e.target.value)}
                className="rounded border border-slate-700 bg-black/40 px-2 py-1 text-slate-100"
              >
                <option value="">default</option>
                {accounts.map((acc) => (
                  <option key={acc} value={acc}>
                    {acc}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            {(
              [
                ["Claude Tmux", claudeEngine, "tmux", "Interactive Claude Code in a tmux session: status hooks, web permission approvals, attachable from a terminal"],
                ["Claude Chat", claudeEngine, "chat", "Headless `claude -p` per message, shown in the web chat: no terminal, and tools that need permission are refused"],
                ["Antigravity (agy)", "agy", "tmux", "Antigravity CLI in a tmux session"],
                ["Tmux Shell", "shell", "tmux", "Your login shell in a tmux session"],
              ] as const
            ).map(([label, engine, backend, hint]) => (
              <button
                key={label}
                title={hint}
                onClick={async () => {
                  const created = await api.createWorkspace({ engine, backend });
                  setActiveId(created.id);
                  setNav("workspace");
                }}
                className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 hover:border-indigo-500 hover:bg-slate-800"
              >
                + {label}
                {engine === claudeEngine && welcomeAccount ? ` (${welcomeAccount})` : ""}
              </button>
            ))}
          </div>
        </div>
      );
    }

    const onDelete = () => api.deleteWorkspace(ws.id);
    return ws.backend === "chat" ? (
      <ChatPane key={ws.id} workspace={ws} onDelete={onDelete} />
    ) : (
      <TerminalPane key={ws.id} workspace={ws} onDelete={onDelete} />
    );
  };

  if (unauthorized) return <UnauthorizedScreen />;

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#090b10] text-slate-100">
      {/* Left cmux-style Vertical Sidebar */}
      <aside className="flex w-64 shrink-0 flex-col border-r border-slate-800/90 bg-[#0c1018]">
        {/* Brand */}
        <div className="flex h-11 items-center justify-between border-b border-slate-800/90 px-3.5">
          <div className="flex items-center gap-2">
            <img src="/icon-192.png" alt="Jidoka" className="h-5 w-5 rounded" />
            <span className="text-sm font-bold tracking-tight text-slate-100">jidoka</span>
            <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[9px] font-mono uppercase text-indigo-300">
              harness
            </span>
          </div>
          <button
            onClick={() => setShowNew(true)}
            title="New Agent or Terminal"
            className="flex h-6 w-6 items-center justify-center rounded-md bg-indigo-600 text-white hover:bg-indigo-500"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Top Navigation */}
        <div className="p-2 space-y-0.5 border-b border-slate-800/80 text-xs">
          <button
            onClick={() => setNav("workspace")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "workspace"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Terminal className="h-3.5 w-3.5" /> Workspaces
            </span>
            <span className="rounded bg-black/40 px-1.5 text-[10px]">{workspaces.length}</span>
          </button>

          <button
            onClick={() => setNav("crew")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "crew"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Users className="h-3.5 w-3.5" /> Crew & Board
            </span>
            {reviewCount > 0 && (
              <span className="rounded-full bg-orange-500/20 border border-orange-500/40 px-1.5 text-[10px] text-orange-300">
                {reviewCount} review
              </span>
            )}
          </button>

          <button
            onClick={() => setNav("schedules")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "schedules"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Clock className="h-3.5 w-3.5" /> Schedules & Skills
            </span>
            <span className="rounded bg-black/40 px-1.5 text-[10px]">{schedules.length}</span>
          </button>

          <button
            onClick={() => setNav("memory")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "memory"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Brain className="h-3.5 w-3.5" /> Memory & Search
            </span>
          </button>
        </div>

        {/* Live Workspaces List (cmux sidebar with status dots & orange notification rings) */}
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            Active Agents & Terminals
          </div>
          {workspaces.length === 0 ? (
            <div className="px-2 py-4 text-center text-[11px] text-slate-500">
              No active workspaces. Click <span className="text-indigo-400">+</span> to spawn one.
            </div>
          ) : (
            treeRows.map(({ workspace: w, depth, children }) => {
              const isSelected = nav === "workspace" && activeWs?.id === w.id;
              const isSecond = nav === "workspace" && splitMode && secondaryWs?.id === w.id;
              return (
                <div key={w.id}>
                <button
                  onClick={(e) => handleSelectWorkspace(w, e.shiftKey)}
                  style={depth > 0 ? { marginLeft: `${Math.min(depth, 4) * 0.75}rem`, width: `calc(100% - ${Math.min(depth, 4) * 0.75}rem)` } : undefined}
                  className={`group flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
                    w.needsAttention || w.status === "blocked"
                      ? "border border-orange-500/60 bg-orange-500/10"
                      : isSelected
                        ? "bg-slate-800/90 border border-indigo-500/40"
                        : isSecond
                          ? "bg-slate-800/50 border border-cyan-500/30"
                          : "border border-transparent hover:bg-slate-800/50"
                  }`}
                >
                  <span
                    className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${statusDotClass(w)}`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate text-xs font-medium text-slate-100">
                        {w.name}
                      </span>
                      {w.unread > 0 && (
                        <span className="rounded-full bg-indigo-500 px-1.5 text-[10px] font-semibold text-white">
                          {w.unread}
                        </span>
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
                          <span key={c.id} title={`${c.name}: ${c.status}`} className={`h-1.5 w-1.5 rounded-full ${statusDotClass(c)}`} />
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
            })
          )}
        </div>

        {/* Footer Hints */}
        <div className="border-t border-slate-800/90 px-3 py-2 text-[10px] text-slate-500 font-mono flex items-center justify-between">
          <span>Alt+U urgent · Alt+↑↓ nav</span>
          {splitMode && <span className="text-cyan-400">Shift+click = R</span>}
        </div>
      </aside>

      {/* Right Main Area */}
      <div className="flex flex-1 flex-col min-w-0">
        <TopOpsBar
          ops={ops}
          splitMode={splitMode}
          onToggleSplit={() => setSplitMode((v) => !v)}
          opsDrawerOpen={opsDrawerOpen}
          onToggleOpsDrawer={() => setOpsDrawerOpen((v) => !v)}
          onOpsUpdated={setOps}
        />

        <div className="flex flex-1 min-h-0 overflow-hidden">
          <main className="flex-1 min-w-0 h-full overflow-hidden">
            {nav === "crew" ? (
              <CrewBoard
                crew={crew}
                jobs={jobs}
                accounts={accounts}
                onOpenWorkspace={(id) => {
                  setActiveId(id);
                  setNav("workspace");
                }}
              />
            ) : nav === "schedules" ? (
              <SchedulesSkillsView schedules={schedules} accounts={accounts} />
            ) : nav === "memory" ? (
              <MemoryView
                onOpenWorkspace={(id) => {
                  setActiveId(id);
                  setNav("workspace");
                }}
              />
            ) : splitMode ? (
              <div className="grid h-full grid-cols-2 divide-x divide-slate-800">
                <div className="min-w-0 h-full overflow-hidden">
                  {renderWorkspacePane(activeWs)}
                </div>
                <div className="min-w-0 h-full overflow-hidden">
                  {renderWorkspacePane(secondaryWs)}
                </div>
              </div>
            ) : (
              renderWorkspacePane(activeWs)
            )}
          </main>

          {opsDrawerOpen && (
            <OpsDrawer
              ops={ops}
              onClose={() => setOpsDrawerOpen(false)}
              onRefresh={async () => setOps(await api.refreshOps(true))}
              onSpawnWorkspace={async (opts) => {
                const ws = await api.createWorkspace(opts);
                setActiveId(ws.id);
                setNav("workspace");
              }}
            />
          )}
        </div>
      </div>

      {/* New Workspace Modal */}
      {showNew && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-700 bg-[#111622] p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">Launch Agent / Terminal</h2>
              <button onClick={() => setShowNew(false)} className="text-slate-400">
                <X className="h-4 w-4" />
              </button>
            </div>
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Workspace name (optional)"
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            />
            <div>
              <label htmlFor="new-workspace-template" className="block text-[10px] uppercase text-slate-400 mb-1">
                Role template
              </label>
              <select
                id="new-workspace-template"
                value={newTemplate}
                onChange={(e) => {
                  setNewTemplate(e.target.value);
                  const t = templates.find((x) => x.slug === e.target.value);
                  if (t) setNewEngine(t.engine);
                }}
                className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-slate-100"
              >
                <option value="">None</option>
                {templates.map((t) => (
                  <option key={t.slug} value={t.slug}>
                    {t.name} — {t.description}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase text-slate-400 mb-1">Engine</label>
                <EngineSelect
                  value={newEngine}
                  onChange={setNewEngine}
                  accounts={accounts}
                  shell
                  className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase text-slate-400 mb-1">Runtime Backend</label>
                <select
                  value={newBackend}
                  onChange={(e) => setNewBackend(e.target.value as RuntimeBackend)}
                  className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-slate-100"
                >
                  <option value="tmux">Tmux (persistent TUI)</option>
                  <option value="chat">Structured Chat Stream</option>
                </select>
              </div>
            </div>
            <input
              value={newCwd}
              onChange={(e) => setNewCwd(e.target.value)}
              placeholder="Working directory (default: home)"
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 font-mono text-slate-100"
            />
            <textarea
              value={newPrompt}
              onChange={(e) => setNewPrompt(e.target.value)}
              placeholder="Initial prompt (optional)"
              rows={2}
              className="w-full rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-slate-100"
            />
            <label className="flex items-start gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={newWorktree}
                onChange={(e) => setNewWorktree(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                Isolated git worktree
                <span className="block text-[10px] text-slate-500">
                  New branch jidoka/&lt;name&gt; from HEAD under &lt;repo&gt;/.jidoka/worktrees (working directory must be in a git repo)
                </span>
              </span>
            </label>
            {newError && (
              <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">{newError}</div>
            )}
            <button
              onClick={handleCreateWorkspace}
              className="w-full rounded-lg bg-indigo-600 py-2 font-semibold text-white hover:bg-indigo-500"
            >
              Launch
            </button>
          </div>
        </div>
      )}

      {/* Toasts */}
      {toasts.length > 0 && (
        <div className="fixed bottom-4 right-4 z-50 space-y-2 w-80">
          {toasts.map((t) => (
            <div
              key={t.id}
              onClick={() => {
                if (t.workspaceId) {
                  setActiveId(t.workspaceId);
                  setNav("workspace");
                }
              }}
              className="cursor-pointer rounded-xl border border-slate-700 bg-[#121826]/95 p-3 shadow-2xl backdrop-blur"
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                <Bell className="h-3.5 w-3.5 text-indigo-400" />
                {t.title}
              </div>
              <p className="mt-0.5 text-[11px] text-slate-400 line-clamp-2">{t.body}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
