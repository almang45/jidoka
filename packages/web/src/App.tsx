import { useEffect, useMemo, useState } from "react";
import type {
  CrewJob,
  CrewMember,
  NotificationToast,
  OpsSnapshot,
  RoleTemplate,
  RuntimeBackend,
  ScheduledPrompt,
  ServerEvent,
  Space,
  Workspace,
} from "@nakhoda/shared";
import {
  Bell,
  Brain,
  Clock,
  Plus,
  Settings,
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
import { EngineSelect, useEngineChoice } from "./components/EngineSelect";
import { WorkdirInput } from "./components/WorkdirInput";
import { WelcomeScreen } from "./components/WelcomeScreen";
import { HerdrImportDialog } from "./components/HerdrImportDialog";
import { SchedulesSkillsView } from "./components/SchedulesSkillsView";
import { OpsDrawer } from "./components/OpsDrawer";
import { maybeOsNotify, requestOsNotifyPermissionOnFirstGesture } from "./osNotify";
import { flattenWorkspaceTree } from "./workspaceTree";
import { SpaceBar } from "./components/SpaceBar";
import { SpaceDialog } from "./components/SpaceDialog";
import { WorkspaceList } from "./components/WorkspaceList";
import {
  filterBySpace,
  filterFor,
  filterForDigit,
  loadSpaceFilter,
  needsYou,
  saveSpaceFilter,
  type SpaceFilter,
  groupRowsBySpace,
} from "./spaceView";
import { MemoryView } from "./components/MemoryView";
import { UpdateBanner } from "./components/UpdateBanner";
import { isDesktop, onOpenSettings } from "./updater";
import { SettingsView } from "./components/SettingsView";
import { useEscape } from "./escape";

type NavMode = "workspace" | "crew" | "schedules" | "memory" | "settings";

function UnauthorizedScreen() {
  return (
    <div className="flex h-screen flex-col items-center justify-center bg-[#090b10] p-6 text-center">
      <div className="mb-4 flex h-16 w-16 items-center justify-center overflow-hidden rounded-2xl border border-slate-700/80 shadow-lg">
        <img src="/icon-192.png" alt="Nakhoda" className="h-full w-full object-cover" />
      </div>
      <h2 className="text-base font-semibold text-slate-100">Unauthorized</h2>
      <p className="mt-2 max-w-md text-xs leading-relaxed text-slate-400">
        This page needs the access token of your Nakhoda daemon. Open the login URL the daemon
        printed on start (<code className="text-indigo-300">NAKHODA_LOGIN_URL=…</code>), or run{" "}
        <code className="text-indigo-300">nakhoda login-url</code> on the daemon host.
      </p>
    </div>
  );
}

export function App() {
  const unauthorized = useAuthState() === "unauthorized";
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  const [storedFilter, setSpaceFilterState] = useState<SpaceFilter>(loadSpaceFilter);
  // A filter for a deleted space (here or in another window) reads as All once spaces are known.
  const spaceFilter: SpaceFilter =
    snapshotLoaded && storedFilter.startsWith("sp-") && !spaces.some((s) => s.id === storedFilter) ? "all" : storedFilter;
  const [editingSpace, setEditingSpace] = useState<Space | null | undefined>(undefined);
  const visibleWorkspaces = useMemo(
    () => filterBySpace(workspaces, spaceFilter, spaces),
    [workspaces, spaceFilter, spaces]
  );
  const groupedBySpace = spaceFilter === "all" && spaces.length > 0;
  // Sidebar rendering and Alt+Up/Down must walk the same order: the pre-order tree, sectioned by space when grouped.
  const treeRows = useMemo(() => {
    const rows = flattenWorkspaceTree(visibleWorkspaces);
    return groupedBySpace ? groupRowsBySpace(rows, spaces).flatMap((section) => section.rows) : rows;
  }, [visibleWorkspaces, groupedBySpace, spaces]);
  const [crew, setCrew] = useState<CrewMember[]>([]);
  const [jobs, setJobs] = useState<CrewJob[]>([]);
  const [schedules, setSchedules] = useState<ScheduledPrompt[]>([]);
  const [ops, setOps] = useState<OpsSnapshot | null>(null);
  const accounts = useMemo(() => ops?.accountGuard.availableAccounts ?? [], [ops]);
  const defaultAccount = ops?.accountGuard.defaultAccount ?? null;
  const [toasts, setToasts] = useState<NotificationToast[]>([]);

  const [nav, setNav] = useState<NavMode>("workspace");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [secondaryId, setSecondaryId] = useState<string | null>(null);
  const [splitMode, setSplitMode] = useState(false);
  const [opsDrawerOpen, setOpsDrawerOpen] = useState(false);

  // New workspace modal
  const [showNew, setShowNew] = useState(false);
  const [showHerdr, setShowHerdr] = useState(false);
  const [newName, setNewName] = useState("");
  const [newEngine, setNewEngine] = useEngineChoice(accounts, defaultAccount);
  const [newBackend, setNewBackend] = useState<RuntimeBackend>("tmux");
  const [newCwd, setNewCwd] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const [newWorktree, setNewWorktree] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);
  const [newTemplate, setNewTemplate] = useState("");
  const [newSpace, setNewSpace] = useState("");
  const [templates, setTemplates] = useState<RoleTemplate[]>([]);

  const setSpaceFilter = (filter: SpaceFilter) => {
    setSpaceFilterState(filter);
    saveSpaceFilter(filter);
  };
  /** Space new workspaces land in: the one being viewed, if any. */
  const currentSpaceId = spaces.some((s) => s.id === spaceFilter) ? spaceFilter : undefined;


  // "Settings…" in the macOS app menu (⌘,) and the tray.
  useEffect(() => {
    if (!isDesktop()) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    onOpenSettings(() => setNav("settings")).then(
      (stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      },
      (err: unknown) => console.warn(JSON.stringify({ component: "settings", event: "menu_listen_failed", error: String(err) }))
    );
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  useEscape(showNew, () => setShowNew(false));
  useEscape(opsDrawerOpen, () => setOpsDrawerOpen(false));
  // Crew, Schedules, Memory and Settings go back to the workspaces once no popup is left open.
  useEscape(nav !== "workspace", () => setNav("workspace"), true);

  useEffect(() => {
    if (!showNew) return;
    api.listTemplates().then(setTemplates, (err: unknown) => {
      console.warn("[nakhoda] could not load role templates", err);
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
          console.warn("[nakhoda] daemon unreachable, retrying", err);
          retryTimer = window.setTimeout(connect, 2000);
        });
    };

    const connect = () => {
      ws = new WebSocket(`${getWsBase()}/ws/events`, wsProtocols());
      ws.onmessage = (evt) => {
        const msg = JSON.parse(evt.data as string) as ServerEvent;
        if (msg.type === "snapshot") {
          setWorkspaces(msg.workspaces);
          setSpaces(msg.spaces);
          setSnapshotLoaded(true);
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
        } else if (msg.type === "spaces_updated") {
          setSpaces(msg.spaces);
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
        // Urgent work in another space is still urgent: jump there, switching the filter if needed.
        const urgent = visibleWorkspaces.find(needsYou) ?? workspaces.find(needsYou);
        if (urgent) {
          if (!visibleWorkspaces.includes(urgent)) setSpaceFilter(filterFor(urgent, spaces));
          setActiveId(urgent.id);
          setNav("workspace");
          api.markRead(urgent.id);
        }
      } else if (e.altKey && /^Digit\d$/.test(e.code)) {
        // e.code, not e.key: on macOS Option+digit types a symbol (Option+1 is "¡").
        const next = filterForDigit(Number(e.code.slice(5)), spaces);
        if (next) {
          e.preventDefault();
          setSpaceFilter(next);
          setNav("workspace");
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
  }, [workspaces, visibleWorkspaces, spaces, treeRows, activeId]);

  /** Shows a workspace, switching the space filter when it lives in another space. */
  const openWorkspace = (target: Workspace | string) => {
    const w = typeof target === "string" ? workspaces.find((x) => x.id === target) : target;
    if (w && spaceFilter !== "all") {
      const home = filterFor(w, spaces);
      if (home !== spaceFilter) setSpaceFilter(home);
    }
    setActiveId(typeof target === "string" ? target : target.id);
    setNav("workspace");
  };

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
        space: newSpace || undefined,
      });
    } catch (err) {
      // e.g. "Not inside a git repository" for a worktree launch: keep the form open with the reason.
      setNewError(err instanceof Error ? err.message : String(err));
      return;
    }
    openWorkspace(ws);
    setShowNew(false);
    setNewName("");
    setNewPrompt("");
    setNewWorktree(false);
  };

  // Switching space shows that space's workspaces; the selection elsewhere is kept for when you come back.
  const activeWs = visibleWorkspaces.find((w) => w.id === activeId) ?? visibleWorkspaces[0] ?? null;
  const secondaryWs =
    workspaces.find((w) => w.id === secondaryId) ??
    visibleWorkspaces.find((w) => w.id !== activeWs?.id) ??
    null;

  const openNewWorkspace = () => {
    setNewSpace(currentSpaceId ?? "");
    setShowNew(true);
  };

  const moveToSpace = (w: Workspace, spaceId: string | null) => {
    api.moveWorkspaceToSpace(w.id, spaceId).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      setToasts((prev) => [
        { id: `move-${w.id}-${Date.now()}`, title: "Could not move workspace", body: message, level: "error" as const, timestamp: Date.now() },
        ...prev,
      ].slice(0, 4));
    });
  };

  const reviewCount = jobs.filter((j) => j.status === "review").length;

  const renderWorkspacePane = (ws: Workspace | null) => {
    if (!ws) {
      return (
        <WelcomeScreen
          accounts={accounts}
          defaultAccount={defaultAccount}
          onCreate={async (engine, backend) => {
            const created = await api.createWorkspace({ engine, backend, space: currentSpaceId });
            openWorkspace(created);
          }}
          onImportHerdr={() => setShowHerdr(true)}
        />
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
            <img src="/icon-192.png" alt="Nakhoda" className="h-5 w-5 rounded" />
            <span className="text-sm font-bold tracking-tight text-slate-100">nakhoda</span>
            <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[9px] font-mono uppercase text-indigo-300">
              harness
            </span>
          </div>
          <button
            onClick={openNewWorkspace}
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

        </div>

        {/* Live Workspaces List (cmux sidebar with status dots & orange notification rings) */}
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            Active Agents & Terminals
          </div>
          <SpaceBar
            spaces={spaces}
            workspaces={workspaces}
            filter={spaceFilter}
            onFilter={(f) => {
              setSpaceFilter(f);
              setNav("workspace");
            }}
            onEdit={setEditingSpace}
          />
          {visibleWorkspaces.length === 0 ? (
            <div className="px-2 py-4 text-center text-[11px] text-slate-500">
              {workspaces.length === 0 ? "No active workspaces." : "Nothing in this space yet."} Click{" "}
              <span className="text-indigo-400">+</span> to spawn one.
            </div>
          ) : (
            <WorkspaceList
              rows={treeRows}
              spaces={spaces}
              grouped={groupedBySpace}
              selectedId={nav === "workspace" ? (activeWs?.id ?? null) : null}
              secondaryId={nav === "workspace" && splitMode ? (secondaryWs?.id ?? null) : null}
              onSelect={handleSelectWorkspace}
              onMove={moveToSpace}
            />
          )}
        </div>

        {/* Secondary navigation, kept at the bottom so the workspace list sits right under the main views */}
        <div className="p-2 space-y-0.5 border-t border-slate-800/80 text-xs">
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

          <button
            onClick={() => setNav("settings")}
            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-medium ${
              nav === "settings"
                ? "bg-indigo-600/20 text-indigo-200"
                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            }`}
          >
            <span className="flex items-center gap-2">
              <Settings className="h-3.5 w-3.5" /> Settings
            </span>
          </button>
        </div>

        {/* Footer Hints */}
        <div className="border-t border-slate-800/90 px-3 py-2 text-[10px] text-slate-500 font-mono flex items-center justify-between">
          <span>Alt+U urgent · Alt+↑↓ nav{spaces.length > 0 ? " · Alt+0-9 space" : ""}</span>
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
          onOpenSettings={() => setNav("settings")}
        />

        <div className="flex flex-1 min-h-0 overflow-hidden">
          <main className="flex-1 min-w-0 h-full overflow-hidden">
            {nav === "crew" ? (
              <CrewBoard
                crew={crew}
                jobs={jobs}
                accounts={accounts}
                defaultAccount={defaultAccount}
                onOpenWorkspace={(id) => {
                  openWorkspace(id);
                }}
              />
            ) : nav === "schedules" ? (
              <SchedulesSkillsView schedules={schedules} accounts={accounts} defaultAccount={defaultAccount} />
            ) : nav === "settings" ? (
              <SettingsView ops={ops} />
            ) : nav === "memory" ? (
              <MemoryView
                onOpenWorkspace={(id) => {
                  openWorkspace(id);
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
                const ws = await api.createWorkspace({ ...opts, space: currentSpaceId });
                openWorkspace(ws);
              }}
            />
          )}
        </div>
      </div>

      {editingSpace !== undefined && (
        <SpaceDialog
          space={editingSpace}
          accounts={accounts}
          memberCount={editingSpace ? workspaces.filter((w) => w.spaceId === editingSpace.id).length : 0}
          onClose={() => setEditingSpace(undefined)}
          onSaved={(saved) => {
            if (saved && !editingSpace) setSpaceFilter(saved.id as SpaceFilter);
          }}
        />
      )}

      {showHerdr && (
        <HerdrImportDialog
          onClose={() => setShowHerdr(false)}
          onOpenWorkspace={(id) => {
            openWorkspace(id);
          }}
        />
      )}

      {/* New Workspace Modal */}
      {showNew && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-700 bg-[#111622] p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">Launch Agent / Terminal</h2>
              <div className="flex items-center gap-3">
                <button
                  onClick={() => {
                    setShowNew(false);
                    setShowHerdr(true);
                  }}
                  className="text-[11px] text-indigo-300 hover:text-indigo-200"
                >
                  Import from Herdr…
                </button>
                <button onClick={() => setShowNew(false)} title="Close (Esc)" aria-label="Close" className="text-slate-400">
                  <X className="h-4 w-4" />
                </button>
              </div>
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
                  defaultAccount={defaultAccount}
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
            {spaces.length > 0 && (
              <div>
                <label htmlFor="new-workspace-space" className="block text-[10px] uppercase text-slate-400 mb-1">
                  Space
                </label>
                <select
                  id="new-workspace-space"
                  value={newSpace}
                  onChange={(e) => setNewSpace(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-slate-100"
                >
                  <option value="">No space</option>
                  {spaces.map((sp) => (
                    <option key={sp.id} value={sp.id}>
                      {sp.name}
                      {sp.account ? ` (claude: ${sp.account})` : ""}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <WorkdirInput value={newCwd} onChange={setNewCwd} recent={workspaces.map((w) => w.cwd)} />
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
                  New branch nakhoda/&lt;name&gt; from HEAD under &lt;repo&gt;/.nakhoda/worktrees (working directory must be in a git repo)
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

      {/* Update card and toasts share one stack so neither covers the other */}
      <div className="pointer-events-none fixed bottom-4 right-4 z-50 w-80 space-y-2 [&>*]:pointer-events-auto">
        {isDesktop() && <UpdateBanner />}
        {toasts.map((t) => (
          <div
            key={t.id}
            onClick={() => {
              if (t.workspaceId) {
                openWorkspace(t.workspaceId);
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
    </div>
  );
}
