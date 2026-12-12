import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type {
  AgentEngine,
  NakhodaSettings,
  ChatMessage,
  Checkpoint,
  FileDiff,
  WorkspaceChanges,
  CrewJob,
  CrewMember,
  AgentPersonality,
  NotificationToast,
  OpsSnapshot,
  RuntimeBackend,
  ScheduleNotifyOn,
  ScheduledPrompt,
  RollbackResult,
  ServerEvent,
  Space,
  TranscriptSearchHit,
  HerdrLink,
  HerdrTerminalList,
  Workspace,
  WorkspaceRemovalResult,
  WorkspaceWorktree,
} from "@nakhoda/shared";
import { DataStore } from "./store.js";
import { TmuxBackend, type TmuxSessionInfo } from "./runtime/tmux.js";
import { ChatBusyError, ChatRunner } from "./runtime/chatRunner.js";
import { applyPaneTitles } from "./runtime/paneTitle.js";
import {
  buildAgentEnv,
  ValidationError,
  assertCrewEngine,
  claudeProfileFromEngine,
  engineCommand,
  sessionEnv,
} from "./runtime/engines.js";
import { AgentHierarchy, hierarchyPromptNote } from "./hierarchy.js";
import { OpsManager } from "./ops/index.js";
import { errorMessage, logEvent } from "./log.js";
import { nextCronRun, PromptScheduler, validateCron } from "./scheduler.js";
import { AgentStatusService, type HookReply } from "./agentStatus/statusService.js";
import { killLegacyHerdrViewerSessions } from "./stateMigration.js";
import { SkillManager } from "./ops/skillManager.js";
import { HerdrClient, HerdrUnavailableError, herdrWorkspaceName, isShellAgent, parseHerdrAddress } from "./herdr.js";
import { assertWorkdirsExist, parseSettingsPatch, resolveDefaultEngine } from "./settings.js";
import { SpaceService, herdrSpaceName, settingsForSpace } from "./spaces.js";
import { prepareCliBinDir } from "./cliBin.js";
import { removeNakhodaWorktree } from "./git/worktree.js";
import { fileDiff, listChanges } from "./git/changes.js";
import { createCheckpoint, listCheckpoints, restoreCheckpoint } from "./git/checkpoints.js";
import { autoCheckpoint, nakhodaWorktreeRepos, prepareWorktree, releaseWorkspaceGit } from "./git/workspaceGit.js";
import { TemplateStore } from "./templates.js";
import { MemoryStore } from "./memory.js";
import {
  ContextFiles,
  assembleAgentContext,
  contextPointer,
  prependContext,
  withContextFile,
} from "./agentContext.js";
import { TranscriptStore, chatTranscriptText, searchDocuments, type TranscriptDoc } from "./transcripts.js";
import { ChannelRegistry, ScheduleDelivery } from "./delivery/index.js";
import {
  ScheduleBusyError,
  ScheduleRunTracker,
  reconcileInterruptedRuns,
  type RunOutcome,
} from "./scheduleRuns.js";
import { applySchedulePatch, type SchedulePatch } from "./scheduleEdit.js";

export type EventListener = (event: ServerEvent) => void;

const OPS_POLL_MS = 15_000;
// Screen rules need a quick look after output stops; list-sessions is cheap enough for this cadence.
const STATUS_POLL_MS = 3_000;

const DEFAULT_MAX_MESSAGES = 500;

function skippedNote(result: RollbackResult): string {
  const skipped = result.skippedPaths ?? [];
  return skipped.length > 0 ? ` Left untouched: ${skipped.join(", ")}.` : "";
}

// Live tmux scrollback is snapshotted at most this often, so a session that dies still leaves a transcript.
const TRANSCRIPT_SNAPSHOT_MS = 120_000;

function tmuxSessionNameFor(workspaceId: string): string {
  return `jd-${workspaceId.slice(-6)}`;
}

async function existingDirOrHome(dir: string): Promise<string> {
  try {
    if ((await fs.stat(dir)).isDirectory()) return dir;
  } catch (err) {
    logEvent("warn", "harness", "cwd_unavailable", { cwd: dir, error: errorMessage(err) });
  }
  return os.homedir();
}

function maxMessagesPerWorkspace(): number {
  const configured = Number(process.env.NAKHODA_MAX_MESSAGES);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_MESSAGES;
}

export class NakhodaHarness {
  readonly store: DataStore;
  readonly tmux = new TmuxBackend();
  readonly chat = new ChatRunner();
  readonly ops = new OpsManager();
  /** Replaceable in tests; only the explicit Herdr import ever runs hc. */
  herdr = new HerdrClient();
  skills: SkillManager;
  // Addresses being imported: the duplicate check runs before several awaits, so concurrent imports need a reservation.
  private readonly herdrImports = new Set<string>();
  readonly agentStatus: AgentStatusService;
  readonly hierarchy: AgentHierarchy;
  readonly spaces: SpaceService;
  private scheduler: PromptScheduler;
  readonly delivery: ScheduleDelivery;
  private readonly scheduleRuns: ScheduleRunTracker;
  private listeners = new Set<EventListener>();
  private opsCache: OpsSnapshot | null = null;
  private opsTimer: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private serverUrl: string;
  /** `<dataDir>/bin` holding a `nakhoda` link to the desktop app's bundled CLI; prepended to agents' PATH. */
  private cliBinDir: string | undefined;
  readonly templates: TemplateStore;
  readonly memory: MemoryStore;
  readonly transcripts: TranscriptStore;
  private readonly contextFiles: ContextFiles;
  private readonly transcriptSnapshotAt = new Map<string, number>();

  constructor(options: { dataDir?: string; serverUrl: string }) {
    this.store = new DataStore(options.dataDir);
    this.serverUrl = options.serverUrl;
    this.agentStatus = new AgentStatusService({
      findWorkspace: (id) => this.store.getState().workspaces.find((w) => w.id === id),
      publish: (ws) => {
        this.emit({ type: "workspace_updated", workspace: ws });
        this.store.scheduleSave();
      },
      notify: (title, body, level, workspaceId) => this.notify(title, body, level, workspaceId, true),
    });
    this.skills = new SkillManager(this.store.dataDir);
    this.templates = new TemplateStore(path.join(this.store.dataDir, "templates"));
    this.memory = new MemoryStore(this.store.memoryDir);
    this.transcripts = new TranscriptStore(path.join(this.store.dataDir, "transcripts"));
    this.contextFiles = new ContextFiles(path.join(this.store.dataDir, "context"));
    this.scheduler = new PromptScheduler(
      () => this.store.getState().schedules,
      async (sched) => {
        await this.triggerSchedule(sched.id);
      }
    );
    this.hierarchy = new AgentHierarchy({
      workspaces: () => this.store.getState().workspaces,
      findWorkspace: (ref) => this.findWorkspace(ref),
      deliver: async (parentId, text, fromName) => {
        await this.sendMessage(parentId, text, { fromWorkspace: fromName });
      },
      touch: (ws) => {
        ws.updatedAt = Date.now();
        this.store.scheduleSave();
        this.emit({ type: "workspace_updated", workspace: ws });
      },
    });
    this.subscribe((event) => this.hierarchy.onEvent(event));
    this.spaces = new SpaceService({
      state: () => this.store.getState(),
      save: () => this.store.scheduleSave(),
      accounts: () => this.ops.discoverAccounts(),
      emitSpaces: (spaces) => this.emit({ type: "spaces_updated", spaces }),
      emitWorkspace: (ws) => this.emit({ type: "workspace_updated", workspace: ws }),
    });
    this.delivery = new ScheduleDelivery(new ChannelRegistry(this.store.dataDir));
    this.scheduleRuns = new ScheduleRunTracker({
      getWorkspace: (id) => this.store.getState().workspaces.find((w) => w.id === id),
      captureScreen: (ref, lines) => this.tmux.captureScreen(ref, lines),
      onFinish: (scheduleId, outcome) => this.finishScheduleRun(scheduleId, outcome),
    });
  }

  async init(): Promise<void> {
    await this.store.init();
    const legacySessions = await this.tmux.adoptLegacySocket();
    this.cliBinDir = (await prepareCliBinDir(this.store.dataDir, { legacyLink: legacySessions })) ?? undefined;
    await this.agentStatus.prepare(this.store.dataDir);
    await killLegacyHerdrViewerSessions(this.tmux, this.store.getState().workspaces);
    this.reconcileAfterRestart();
    this.hierarchy.baseline();
    await this.syncExternalTerminals();
    this.opsCache = await this.opsSnapshot();
    this.scheduler.start();
    this.scheduleOpsPoll();
    this.scheduleStatusPoll();
  }

  private scheduleStatusPoll(): void {
    if (this.stopped) return;
    this.statusTimer = setTimeout(() => {
      void this.pollAgentStatus().finally(() => this.scheduleStatusPoll());
    }, STATUS_POLL_MS);
  }

  private async pollAgentStatus(): Promise<void> {
    try {
      const sessions = await this.tmux.listSessions();
      this.syncPaneTitles(sessions);
      // -S 0: the visible pane only; the rules look at what the user would see right now.
      await this.agentStatus.pollScreens(this.store.getState().workspaces, sessions, (name) =>
        this.tmux.captureScreen(name, 0)
      );
    } catch (err) {
      logEvent("error", "harness", "status_poll_failed", { error: errorMessage(err) });
    }
  }

  private syncPaneTitles(sessions: TmuxSessionInfo[]): void {
    const changed = applyPaneTitles(this.store.getState().workspaces, sessions);
    if (changed.length === 0) return;
    this.store.scheduleSave();
    for (const ws of changed) this.emit({ type: "workspace_updated", workspace: ws });
  }

  // Self-rescheduling so a slow poll (kubectl, gcloud, find, gh) never overlaps the next one.
  private scheduleOpsPoll(): void {
    if (this.stopped) return;
    this.opsTimer = setTimeout(() => {
      this.pollOps().finally(() => this.scheduleOpsPoll());
    }, OPS_POLL_MS);
  }

  private async pollOps(): Promise<void> {
    try {
      await this.snapshotLiveTranscripts(await this.syncExternalTerminals());
      this.opsCache = await this.opsSnapshot();
      this.emit({ type: "ops_updated", ops: this.opsCache });
    } catch (err) {
      logEvent("error", "harness", "ops_poll_failed", { error: errorMessage(err) });
    }
  }

  /** Turns die with the daemon, so nothing persisted as running can still be running. */
  private reconcileAfterRestart(): void {
    const state = this.store.getState();
    let changed = false;
    for (const ws of state.workspaces) {
      if (this.trimMessages(ws)) changed = true;
      // The hook processes that were waiting on these died with the old daemon.
      if (ws.pendingApprovals) {
        delete ws.pendingApprovals;
        changed = true;
      }
      if (ws.backend === "chat" && ws.status === "working") {
        ws.status = "idle";
        ws.activity = "Interrupted (daemon restarted)";
        changed = true;
      }
    }
    for (const job of state.jobs) {
      if (job.status !== "in_progress") continue;
      const ws = job.workspaceId ? state.workspaces.find((w) => w.id === job.workspaceId) : undefined;
      if (!ws || ws.backend === "chat") {
        job.status = "failed";
        job.resultSummary = "Interrupted: the daemon restarted while this job was running.";
        job.updatedAt = Date.now();
        changed = true;
      }
    }
    if (reconcileInterruptedRuns(state.schedules)) changed = true;
    if (changed) this.store.scheduleSave();
  }

  stop(): void {
    this.stopped = true;
    this.scheduler.stop();
    this.hierarchy.stop();
    this.scheduleRuns.stopAll();
    if (this.opsTimer) clearTimeout(this.opsTimer);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.agentStatus.stop();
    this.chat.killAll();
  }

  subscribe(fn: EventListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event: ServerEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // ignore listener failure
      }
    }
  }

  notify(
    title: string,
    body: string,
    level: NotificationToast["level"] = "info",
    workspaceId?: string,
    osNotify?: boolean
  ): void {
    this.emit({
      type: "toast",
      toast: {
        id: crypto.randomUUID(),
        title,
        body,
        level,
        workspaceId,
        timestamp: Date.now(),
        ...(osNotify ? { osNotify } : {}),
      },
    });
  }

  async getSnapshot(): Promise<Extract<ServerEvent, { type: "snapshot" }>> {
    if (!this.opsCache) {
      this.opsCache = await this.opsSnapshot();
    }
    const s = this.store.getState();
    return {
      type: "snapshot",
      workspaces: s.workspaces,
      spaces: s.spaces,
      crew: s.crew,
      jobs: s.jobs,
      schedules: s.schedules,
      ops: this.opsCache,
    };
  }

  private opsSnapshot(): Promise<OpsSnapshot> {
    const state = this.store.getState();
    return this.ops.snapshot(state.workspaces, {
      defaultAccount: state.settings.defaultClaudeAccount,
      disabledMods: state.settings.disabledMods,
    });
  }

  getSettings(): NakhodaSettings {
    return { ...this.store.getState().settings };
  }

  /** Applies a validated settings patch, persists it and pushes fresh ops so every client sees it. */
  async updateSettings(body: Record<string, unknown>): Promise<NakhodaSettings> {
    const patch = parseSettingsPatch(body, await this.ops.discoverAccounts());
    const state = this.store.getState();
    if (patch.workdirs) await assertWorkdirsExist(patch.workdirs, state.settings.workdirs);
    state.settings = { ...state.settings, ...patch };
    this.store.scheduleSave();
    // Paths can name private folders; log which settings changed, not their values.
    logEvent("info", "settings", "settings_updated", {
      ...(patch.defaultClaudeAccount === undefined ? {} : { defaultClaudeAccount: patch.defaultClaudeAccount }),
      ...(patch.workdirs ? { workdirs: patch.workdirs.length } : {}),
      ...(patch.disabledMods ? { disabledMods: patch.disabledMods } : {}),
    });
    await this.refreshOps();
    return this.getSettings();
  }

  async refreshOps(forceWorktrees = false): Promise<OpsSnapshot> {
    if (forceWorktrees && !this.store.getState().settings.disabledMods.includes("worktrees")) {
      await this.ops.readWorktrees(true, nakhodaWorktreeRepos(this.store.getState().workspaces));
    }
    this.opsCache = await this.opsSnapshot();
    this.emit({ type: "ops_updated", ops: this.opsCache });
    return this.opsCache;
  }

  /** Drop the oldest messages beyond the cap; true when anything was removed. */
  private trimMessages(ws: Workspace): boolean {
    const excess = ws.messages.length - maxMessagesPerWorkspace();
    if (excess <= 0) return false;
    ws.messages.splice(0, excess);
    return true;
  }

  private appendMessage(ws: Workspace, msg: ChatMessage): void {
    ws.messages.push(msg);
    this.trimMessages(ws);
  }

  /** Returns the live tmux sessions so callers in the same poll need not list them again. */
  private async syncExternalTerminals(): Promise<TmuxSessionInfo[]> {
    const state = this.store.getState();
    const tmuxSessions = await this.tmux.listSessions();
    const tmuxByName = new Map(tmuxSessions.map((s) => [s.name, s]));
    const touched = new Set<Workspace>();
    for (const w of state.workspaces) {
      if (w.backend === "tmux" && w.externalRef) {
        const live = tmuxByName.get(w.externalRef);
        if (live) {
          const nextActivity = live.currentCommand
            ? `tmux · ${live.currentCommand}`
            : "tmux session";
          // Hook activity ("Using Bash…") and a blocked reason are more useful than the foreground command.
          if (w.activity !== nextActivity && w.statusSource?.kind !== "hook" && w.status !== "blocked") {
            w.activity = nextActivity;
            touched.add(w);
          }
        } else if (w.status !== "idle") {
          this.agentStatus.runtimeTransition(w, { status: "idle", activity: "Session ended" }, "tmux session not found");
          touched.add(w);
        }
      }
    }

    for (const w of touched) {
      this.emit({ type: "workspace_updated", workspace: w });
    }
    if (touched.size > 0) {
      this.store.scheduleSave();
    }
    this.hierarchy.observeTmuxLiveness(new Set(tmuxByName.keys()));
    return tmuxSessions;
  }

  /** What a workspace's tmux session runs: `hc attach` for a Herdr import, else the agent. */
  private async sessionCommand(ws: Pick<Workspace, "engine" | "herdr">, contextFile: string): Promise<string[]> {
    if (ws.herdr) return this.herdr.attachCommand(ws.herdr.address);
    return this.agentCommand(ws, contextFile);
  }

  /** Live Herdr terminals, each marked with the workspace already attached to it. */
  async listHerdrTerminals(): Promise<HerdrTerminalList> {
    try {
      const live = await this.herdr.withTitles(await this.herdr.listLive());
      const imported = new Map(
        this.store
          .getState()
          .workspaces.filter((w) => w.herdr)
          .map((w) => [w.herdr?.address, w.id] as const)
      );
      return {
        available: true,
        terminals: live.map((t) => ({ ...t, importedAs: imported.get(t.address) ?? null })),
      };
    } catch (err) {
      if (!(err instanceof HerdrUnavailableError)) throw err;
      logEvent("warn", "herdr", "list_failed", { error: err.message });
      return { available: false, error: err.message, terminals: [] };
    }
  }

  /** Creates a tmux workspace running `hc attach <address>`; the Herdr terminal itself is never modified. */
  async importHerdrTerminal(address: unknown): Promise<Workspace> {
    const target = parseHerdrAddress(address);
    const existing = this.store.getState().workspaces.find((w) => w.herdr?.address === target);
    if (existing) throw new ValidationError(`Herdr terminal ${target} is already imported as "${existing.name}"`);
    if (this.herdrImports.has(target)) throw new ValidationError(`Herdr terminal ${target} is already being imported`);
    this.herdrImports.add(target);
    try {
      const terminal = (await this.herdr.listLive()).find((t) => t.address === target);
      if (!terminal) throw new ValidationError(`No live Herdr terminal ${target}`);
      // Herdr's space carries over, so imported work lands in the same group it had there.
      const space = this.spaces.ensureNamed(herdrSpaceName(terminal.where));
      const ws = await this.createWorkspace({
        engine: "shell",
        backend: "tmux",
        name: herdrWorkspaceName(terminal),
        cwd: terminal.cwd ?? undefined,
        herdr: { address: target, ...(isShellAgent(terminal.agent) ? { shell: true } : {}) },
        space: space?.id,
      });
      logEvent("info", "herdr", "terminal_imported", { address: target, workspaceId: ws.id, agent: terminal.agent });
      return ws;
    } finally {
      this.herdrImports.delete(target);
    }
  }

  /** Claude reads the context file (role, memory, tree note) through the --append-system-prompt wrapper. */
  private agentCommand(ws: Pick<Workspace, "engine">, contextFile: string): string[] {
    const command = engineCommand(ws.engine, { claudeSettingsPath: this.agentStatus.claudeSettingsPath });
    return withContextFile(ws.engine, command, contextFile);
  }

  /** A child inherits its parent's space; naming a different one is an error rather than a silent override. */
  private workspaceSpace(parent: Workspace | null, ref: string | undefined): Space | null {
    if (!parent) return this.spaces.resolveOptional(ref);
    const inherited = parent.spaceId ? (this.spaces.find(parent.spaceId) ?? null) : null;
    if (ref && this.spaces.require(ref).id !== inherited?.id) {
      throw new ValidationError(`Child agents live in their parent's space (${inherited?.name ?? "no space"})`);
    }
    return inherited;
  }

  /** Moves a root workspace (and its children) to a space, or to "No space" with null. */
  moveWorkspaceToSpace(idOrName: string, space: string | null): Workspace[] {
    return this.spaces.move(this.requireWorkspace(idOrName), space);
  }

  findWorkspace(idOrName: string): Workspace | undefined {
    const list = this.store.getState().workspaces;
    return (
      list.find((w) => w.id === idOrName) ||
      list.find((w) => w.name.toLowerCase() === idOrName.toLowerCase())
    );
  }

  async createWorkspace(opts: {
    name?: string;
    /** Defaults to the template's engine, then claude. */
    engine?: AgentEngine;
    backend?: RuntimeBackend;
    cwd?: string;
    prompt?: string;
    crewId?: string;
    jobId?: string;
    /** Parent workspace id or name; validated against depth and fan-out limits. */
    parent?: string;
    notifyParent?: boolean;
    outliveParent?: boolean;
    /** Run in a fresh git worktree branched from HEAD of the repo containing cwd. */
    worktree?: boolean;
    /** A retried job's previous worktree, reused while git still has it registered. */
    reuseWorktree?: WorkspaceWorktree;
    /** Checkpoint taken before the initial prompt is sent (job start). */
    checkpointLabel?: string;
    templateSlug?: string;
    /** Attach a live Herdr terminal instead of starting an agent (shell engine, tmux backend only). */
    herdr?: HerdrLink;
    /** Space id or name; a child always joins its parent's space. */
    space?: string;
  }): Promise<Workspace> {
    const template = opts.templateSlug ? await this.templates.require(opts.templateSlug) : null;
    const parent = opts.parent ? this.hierarchy.resolveParent(opts.parent) : null;
    const space = this.workspaceSpace(parent, opts.space);
    const engine = await resolveDefaultEngine(
      opts.engine ?? template?.engine ?? "claude",
      settingsForSpace(this.store.getState().settings, space)
    );
    const id = `ws-${crypto.randomBytes(4).toString("hex")}`;
    let cwd = opts.cwd || os.homedir();
    const backend: RuntimeBackend =
      opts.backend || (engine === "shell" ? "tmux" : "chat");
    const name =
      opts.name?.trim() || `${template?.slug ?? engine}-${id.slice(-4)}`;

    let worktree: WorkspaceWorktree | undefined;
    let worktreeCreated = false;
    if (opts.worktree) {
      const prepared = await prepareWorktree({ cwd, name, fallbackSlug: id, previous: opts.reuseWorktree });
      worktree = prepared.worktree;
      worktreeCreated = prepared.created;
      cwd = prepared.agentCwd;
    }

    const ws: Workspace = {
      id,
      name,
      engine,
      backend,
      cwd,
      status: "idle",
      activity: backend === "chat" ? "Ready" : `Starting ${backend}…`,
      unread: 0,
      needsAttention: false,
      crewId: opts.crewId,
      jobId: opts.jobId,
      parentId: parent?.id ?? null,
      ...(parent && opts.notifyParent === false ? { notifyParent: false } : {}),
      ...(parent && opts.outliveParent ? { outliveParent: true } : {}),
      templateSlug: template?.slug,
      spaceId: space?.id ?? null,
      ...(opts.herdr ? { herdr: { address: opts.herdr.address, ...(opts.herdr.shell ? { shell: true } : {}) } } : {}),
      account: claudeProfileFromEngine(engine) ?? "default",
      worktree,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      messages: [],
    };

    const agentEnv =
      backend === "chat"
        ? null
        : buildAgentEnv({
            engine,
            workspaceId: id,
            parentId: ws.parentId,
            socketPath: this.store.socketPath,
            serverUrl: this.serverUrl,
            cliBinDir: this.cliBinDir,
          });

    let preamble: string | undefined;
    if (backend === "tmux" && agentEnv) {
      const sessionName = tmuxSessionNameFor(id);
      const contextFile = await this.contextFiles.write(id, await this.buildAgentContext(ws));
      try {
        await this.tmux.createSession({
          sessionName,
          cwd,
          command: await this.sessionCommand(ws, contextFile),
          sessionEnv: sessionEnv(agentEnv),
        });
      } catch (err) {
        // Roll back the fresh (still clean) worktree so a failed launch leaves nothing behind.
        if (worktree && worktreeCreated) await this.discardWorktree(worktree);
        throw err;
      }
      ws.externalRef = sessionName;
      ws.activity = `tmux · ${engine}`;
      // A shell prompt is a command, so only agy (no system-prompt flag) gets the pointer.
      if (engine === "agy") preamble = contextPointer(contextFile);
    }

    if (parent) {
      // Re-check after the await: a concurrent create may have used the last child slot or killed the parent.
      try {
        this.hierarchy.resolveParent(parent.id);
      } catch (err) {
        if (ws.externalRef) await this.tmux.killSession(ws.externalRef);
        throw err;
      }
    }

    // The awaits above leave room for the space to be deleted or the root moved; spaces only fix stored workspaces.
    if (parent) ws.spaceId = parent.spaceId ?? null;
    else if (ws.spaceId && this.spaces.find(ws.spaceId)?.id !== ws.spaceId) ws.spaceId = null;
    this.store.getState().workspaces.unshift(ws);
    if (ws.externalRef) this.hierarchy.markSessionStarted(ws.id);
    this.store.scheduleSave();
    this.emit({ type: "workspace_updated", workspace: ws });
    if (worktree) this.refreshWorktreeBoard();
    if (opts.checkpointLabel) await this.startCheckpoint(ws, opts.checkpointLabel);

    if (opts.prompt) {
      await this.sendMessage(ws.id, opts.prompt, { preamble });
    }

    return ws;
  }

  async sendMessage(
    idOrName: string,
    text: string,
    opts?: { fromWorkspace?: string; wait?: boolean; preamble?: string; onTurnEnd?: (outcome: RunOutcome) => void }
  ): Promise<{ workspace: Workspace; reply?: string }> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    // Built before the busy check: no await may separate that check from runTurn, or two sends could both pass it.
    const systemPrompt = ws.backend === "chat" ? await this.buildAgentContext(ws) : "";
    // Reject before recording the message so a refused send leaves no trace in the transcript.
    if (ws.backend === "chat" && this.chat.isRunning(ws.id)) throw new ChatBusyError(ws.id);

    const formatted = opts?.fromWorkspace
      ? `[from ${opts.fromWorkspace}] ${text}`
      : text;

    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content: formatted,
      fromWorkspace: opts?.fromWorkspace,
      timestamp: Date.now(),
    };
    this.appendMessage(ws, userMsg);
    ws.unread = 0;
    ws.updatedAt = Date.now();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();

    if (ws.backend === "tmux" && ws.externalRef) {
      // The preamble is delivered but not recorded, so the transcript shows what the user typed.
      await this.tmux.sendText(ws.externalRef, opts?.preamble ? `${opts.preamble} ${formatted}` : formatted, true);
      this.agentStatus.runtimeTransition(ws, { status: "working", activity: "Sent to tmux" }, "prompt sent to tmux");
      this.emit({ type: "workspace_updated", workspace: ws });
      return { workspace: ws };
    }

    // `agy -p` is stateless and has no system-prompt flag, so every turn carries the context.
    const turnPrompt = ws.engine === "agy" ? prependContext(systemPrompt, formatted) : formatted;

    const turnPromise = new Promise<string>((resolve) => {
      this.chat.runTurn(
        ws,
        turnPrompt,
        {
          socketPath: this.store.socketPath,
          serverUrl: this.serverUrl,
          systemPrompt,
          claudeSettingsPath: this.agentStatus.claudeSettingsPath,
          cliBinDir: this.cliBinDir,
        },
        {
          onMessage: (msg) => {
            const idx = ws.messages.findIndex((m) => m.id === msg.id);
            if (idx >= 0) ws.messages[idx] = msg;
            else this.appendMessage(ws, msg);
            this.emit({ type: "workspace_updated", workspace: ws });
            this.store.scheduleSave();
          },
          onUpdateWorkspace: (patch) => {
            const { status, activity, ...rest } = patch;
            Object.assign(ws, rest);
            if (status) {
              const change = { status, activity: activity ?? ws.activity };
              this.agentStatus.runtimeTransition(ws, change, `chat turn: ${activity ?? status}`);
            } else if (activity !== undefined) {
              ws.activity = activity;
            }
            this.emit({ type: "workspace_updated", workspace: ws });
            this.store.scheduleSave();
          },
          onComplete: (finalText) => {
            this.notify(
              `${ws.name} finished`,
              finalText.slice(0, 120) || "Turn complete",
              "success",
              ws.id
            );
            this.checkJobCompletion(ws, finalText);
            opts?.onTurnEnd?.({ status: "ok", text: finalText });
            resolve(finalText);
          },
          onInterrupted: (partialText) => {
            this.notify(`${ws.name} interrupted`, "Turn stopped before completion", "warning", ws.id);
            this.emit({ type: "workspace_updated", workspace: ws });
            this.store.scheduleSave();
            this.failJob(ws, "Interrupted before completion.");
            opts?.onTurnEnd?.({ status: "error", text: `Interrupted before completion.\n${partialText}` });
            resolve(partialText ? `${partialText}\n[interrupted]` : "[interrupted]");
          },
          onError: (err) => {
            this.appendMessage(ws, {
              id: crypto.randomUUID(),
              role: "system",
              content: `Error: ${err}`,
              timestamp: Date.now(),
            });
            this.notify(`${ws.name} error`, err.slice(0, 140), "error", ws.id);
            this.emit({ type: "workspace_updated", workspace: ws });
            this.store.scheduleSave();
            this.failJob(ws, `Error: ${err}`);
            opts?.onTurnEnd?.({ status: "error", text: `Error: ${err}` });
            resolve(`Error: ${err}`);
          },
        }
      );
    });

    if (opts?.wait) {
      const reply = await turnPromise;
      return { workspace: ws, reply };
    }
    return { workspace: ws };
  }

  private checkJobCompletion(ws: Workspace, summary: string): void {
    if (!ws.jobId) return;
    const job = this.store.getState().jobs.find((j) => j.id === ws.jobId);
    if (!job || job.status !== "in_progress") return;
    job.status = "review";
    job.resultSummary = summary.slice(0, 800);
    job.usage = { ...ws.usage };
    job.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emit({ type: "jobs_updated", jobs: this.store.getState().jobs });
    this.notify(
      `Job ready for review: ${job.title}`,
      "Open Crew Board to Approve or Send Back with feedback.",
      "warning",
      ws.id
    );
  }

  private failJob(ws: Workspace, reason: string): void {
    if (!ws.jobId) return;
    const job = this.store.getState().jobs.find((j) => j.id === ws.jobId);
    if (!job || job.status !== "in_progress") return;
    job.status = "failed";
    job.resultSummary = reason.slice(0, 800);
    job.usage = { ...ws.usage };
    job.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emit({ type: "jobs_updated", jobs: this.store.getState().jobs });
    this.notify(`Job failed: ${job.title}`, "Open Crew Board to retry it.", "error", ws.id);
  }

  async readWorkspace(
    idOrName: string,
    opts?: { screen?: boolean; lastN?: number }
  ): Promise<{ screen?: string; messages?: ChatMessage[] }> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    if (opts?.screen) {
      if (ws.backend === "tmux" && ws.externalRef) {
        return { screen: await this.tmux.captureScreen(ws.externalRef, 200) };
      }
    }
    const n = opts?.lastN ?? 10;
    return { messages: ws.messages.slice(-n) };
  }

  async interruptWorkspace(idOrName: string): Promise<void> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    // Before interrupting: the interrupt's own status events must not flush queued child notes.
    this.hierarchy.holdNotesAfterInterrupt(ws.id);
    if (ws.backend === "tmux" && ws.externalRef) {
      await this.tmux.interrupt(ws.externalRef);
    } else {
      this.chat.interrupt(ws.id);
    }
    this.agentStatus.runtimeTransition(ws, { status: "idle", activity: "Interrupted" }, "interrupted by user");
    ws.updatedAt = Date.now();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
  }

  /**
   * Every terminal is a tmux session streamed over control mode: make sure it exists before attaching.
   * A tmux workspace whose session died (or never got one) is given a fresh one under its stable name.
   */
  async ensureTerminalSession(ws: Workspace): Promise<{ sessionName: string; created: boolean }> {
    if (ws.backend === "chat") {
      throw new ValidationError("Chat workspaces have no terminal; open them in the chat view");
    }
    const agentEnv = buildAgentEnv({
      engine: ws.engine,
      workspaceId: ws.id,
      parentId: ws.parentId,
      socketPath: this.store.socketPath,
      serverUrl: this.serverUrl,
      cliBinDir: this.cliBinDir,
    });
    const cwd = await existingDirOrHome(ws.cwd);

    const sessionName = ws.externalRef || tmuxSessionNameFor(ws.id);
    let created = false;
    // A live session already read its context; only a (re)created one needs it rebuilt from current memory.
    if (!(await this.tmux.hasSession(sessionName))) {
      const contextFile = await this.contextFiles.write(ws.id, await this.buildAgentContext(ws));
      created = await this.tmux.ensureSession({
        sessionName,
        cwd,
        command: await this.sessionCommand(ws, contextFile),
        sessionEnv: sessionEnv(agentEnv),
      });
    }
    if (created || ws.externalRef !== sessionName) {
      logEvent("info", "harness", "terminal_session_created", { workspaceId: ws.id, session: sessionName });
      ws.externalRef = sessionName;
      ws.activity = `tmux · ${ws.engine}`;
      ws.updatedAt = Date.now();
      this.hierarchy.markSessionStarted(ws.id);
      this.store.scheduleSave();
      this.emit({ type: "workspace_updated", workspace: ws });
    }
    return { sessionName, created };
  }

  /** Kills ws and its descendants (except --outlive-parent children, which become roots). */
  async removeWorkspace(idOrName: string): Promise<WorkspaceRemovalResult> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) return { ok: true };
    const warnings: string[] = [];
    await this.hierarchy.removeTree(ws, async (w) => {
      const warning = await this.removeSingleWorkspace(w);
      if (warning) warnings.push(w.id === ws.id ? warning : `${w.name}: ${warning}`);
    });
    return warnings.length > 0 ? { ok: true, warning: warnings.join("; ") } : { ok: true };
  }

  /** Returns a warning when git cleanup left something behind (a dirty worktree that was kept). */
  private async removeSingleWorkspace(ws: Workspace): Promise<string | undefined> {
    // Before the kill, while the scrollback still exists; a failed snapshot must not block removal.
    await this.saveTranscript(ws);
    if (ws.backend === "tmux" && ws.externalRef) {
      await this.tmux.killSession(ws.externalRef);
    } else {
      this.chat.interrupt(ws.id);
    }
    this.agentStatus.forget(ws.id);
    this.transcriptSnapshotAt.delete(ws.id);
    await this.contextFiles.remove(ws.id).catch((err: unknown) => {
      logEvent("warn", "harness", "context_file_remove_failed", { workspaceId: ws.id, error: errorMessage(err) });
    });
    this.scheduleRuns.workspaceRemoved(ws.id);
    const state = this.store.getState();
    state.workspaces = state.workspaces.filter((w) => w.id !== ws.id);
    this.store.scheduleSave();
    this.emit({ type: "workspace_removed", id: ws.id });

    const worktreeInUse = Boolean(ws.worktree) && state.workspaces.some((w) => w.worktree?.path === ws.worktree?.path);
    const warning = await releaseWorkspaceGit(ws, { worktreeInUse });
    if (warning) this.notify(`${ws.name}: worktree kept`, warning, "warning");
    if (ws.worktree) this.refreshWorktreeBoard();
    return warning;
  }

  // ---- Git worktrees & checkpoints ----

  private async discardWorktree(worktree: WorkspaceWorktree): Promise<void> {
    try {
      const res = await removeNakhodaWorktree(worktree);
      if (res.warning) logEvent("warn", "harness", "worktree_rollback_incomplete", { path: worktree.path, warning: res.warning });
    } catch (err) {
      logEvent("error", "harness", "worktree_rollback_failed", { path: worktree.path, error: errorMessage(err) });
    }
  }

  /** A failed start checkpoint must not block the agent, but the user has to see it. */
  private async startCheckpoint(ws: Workspace, label: string): Promise<void> {
    const res = await autoCheckpoint(ws, label);
    if (res.kind !== "failed") return;
    this.appendMessage(ws, {
      id: crypto.randomUUID(),
      role: "system",
      content: `Warning: start checkpoint not created, rollback to the start state is unavailable. ${res.error}`,
      timestamp: Date.now(),
    });
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
    this.notify(`${ws.name}: checkpoint failed`, res.error.slice(0, 200), "warning", ws.id);
  }

  private refreshWorktreeBoard(): void {
    this.refreshOps(true).catch((err: unknown) => {
      logEvent("warn", "harness", "worktree_board_refresh_failed", { error: errorMessage(err) });
    });
  }

  private requireWorkspace(idOrName: string): Workspace {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new ValidationError(`Workspace not found: ${idOrName}`);
    return ws;
  }

  async checkpointWorkspace(idOrName: string, label: string): Promise<Checkpoint> {
    const ws = this.requireWorkspace(idOrName);
    return createCheckpoint(ws.cwd, ws.id, label);
  }

  /** Uncommitted changes (staged, unstaged and untracked) in the workspace's repository, against HEAD. */
  async workspaceChanges(idOrName: string): Promise<WorkspaceChanges> {
    return listChanges(this.requireWorkspace(idOrName).cwd);
  }

  async workspaceFileDiff(idOrName: string, file: string): Promise<FileDiff> {
    return fileDiff(this.requireWorkspace(idOrName).cwd, file);
  }

  async listWorkspaceCheckpoints(idOrName: string): Promise<Checkpoint[]> {
    const ws = this.requireWorkspace(idOrName);
    return listCheckpoints(ws.cwd, ws.id);
  }

  /** Restore a checkpoint: refuses while the agent works unless forced; always interrupts and snapshots first. */
  async rollbackWorkspace(idOrName: string, checkpointId: number, opts: { force?: boolean } = {}): Promise<RollbackResult> {
    const ws = this.requireWorkspace(idOrName);
    const busy = ws.status === "working" || this.chat.isRunning(ws.id);
    if (busy && !opts.force) {
      throw new ValidationError(`${ws.name} is working; interrupt it first or pass force to roll back anyway`);
    }
    // An agent writing files mid-restore would interleave with checkout-index.
    if (busy) await this.interruptWorkspace(ws.id);
    const result = await restoreCheckpoint(ws.cwd, ws.id, checkpointId);
    this.appendMessage(ws, {
      id: crypto.randomUUID(),
      role: "system",
      content: `Rolled back files to checkpoint #${result.restored.id} (${result.restored.label}); previous state saved as #${result.preRollback.id}.${skippedNote(result)}`,
      timestamp: Date.now(),
    });
    ws.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.notify(`${ws.name} rolled back`, `Restored checkpoint #${result.restored.id}; undo with #${result.preRollback.id}.`, "success", ws.id);
    return result;
  }

  /** Forwarded from `nakhoda hook <event>`; `signal` aborts when the hook process disconnects. */
  handleHook(args: Record<string, unknown>, signal?: AbortSignal): Promise<HookReply> {
    return this.agentStatus.handleHook(args, signal);
  }

  explainWorkspace(idOrName: string): ReturnType<AgentStatusService["explain"]> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    return this.agentStatus.explain(ws);
  }

  markRead(id: string): void {
    const ws = this.findWorkspace(id);
    if (!ws) return;
    ws.unread = 0;
    ws.needsAttention = false;
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
  }

  // ---- Agent context, memory & transcripts ----

  /** The context injected into every agent turn/session; unreadable pieces are logged and left out. */
  async buildAgentContext(ws: Pick<Workspace, "id" | "name" | "crewId" | "templateSlug" | "parentId">): Promise<string> {
    const member = ws.crewId ? this.store.getState().crew.find((c) => c.id === ws.crewId) : undefined;
    const slug = ws.templateSlug ?? member?.templateSlug;
    const optional = async <T>(what: string, read: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await read();
      } catch (err) {
        logEvent("warn", "harness", "context_part_unavailable", { workspaceId: ws.id, part: what, error: errorMessage(err) });
        return fallback;
      }
    };
    const [sharedMemory, userProfile, template, crewMemory] = await Promise.all([
      optional("MEMORY.md", () => this.memory.readForInjection("MEMORY"), ""),
      optional("USER.md", () => this.memory.readForInjection("USER"), ""),
      slug ? optional(`template:${slug}`, () => this.templates.get(slug), null) : Promise.resolve(null),
      member ? optional("crew memory", () => fs.readFile(member.memoryPath, "utf8"), "") : Promise.resolve(""),
    ]);
    return assembleAgentContext({
      workspace: { id: ws.id, name: ws.name },
      sharedMemory,
      userProfile,
      template,
      crew: member ?? null,
      crewMemory,
      hierarchyNote: hierarchyPromptNote(ws),
    });
  }

  private async saveTranscript(ws: Workspace): Promise<void> {
    try {
      if (ws.backend === "tmux") {
        if (!ws.externalRef || !(await this.tmux.hasSession(ws.externalRef))) return;
        await this.transcripts.save(ws, "tmux", await this.tmux.captureHistory(ws.externalRef));
      } else if (ws.messages.length > 0) {
        await this.transcripts.save(ws, "chat", chatTranscriptText(ws.messages));
      }
    } catch (err) {
      logEvent("warn", "harness", "transcript_save_failed", { workspaceId: ws.id, error: errorMessage(err) });
    }
  }

  /** Throttled snapshots of tmux sessions that produced output since their last snapshot. */
  private async snapshotLiveTranscripts(sessions: TmuxSessionInfo[]): Promise<void> {
    const live = new Map(sessions.map((s) => [s.name, s]));
    const now = Date.now();
    for (const ws of this.store.getState().workspaces) {
      if (ws.backend !== "tmux" || !ws.externalRef) continue;
      const session = live.get(ws.externalRef);
      const last = this.transcriptSnapshotAt.get(ws.id) ?? 0;
      if (!session || session.activity <= last || now - last < TRANSCRIPT_SNAPSHOT_MS) continue;
      this.transcriptSnapshotAt.set(ws.id, now);
      await this.saveTranscript(ws);
    }
  }

  /** Searches live chat workspaces plus saved transcripts; a live chat supersedes its own file. */
  async searchTranscripts(query: string, limit: number): Promise<TranscriptSearchHit[]> {
    const state = this.store.getState();
    const liveIds = new Set(state.workspaces.map((w) => w.id));
    const docs: TranscriptDoc[] = state.workspaces
      .filter((w) => w.backend === "chat" && w.messages.length > 0)
      .map((w) => ({
        workspaceId: w.id,
        name: w.name,
        source: "chat" as const,
        live: true,
        updatedAt: w.updatedAt,
        text: chatTranscriptText(w.messages),
      }));
    const chatIds = new Set(docs.map((d) => d.workspaceId));
    for (const doc of await this.transcripts.loadDocs()) {
      if (chatIds.has(doc.workspaceId)) continue;
      docs.push({ ...doc, live: liveIds.has(doc.workspaceId) });
    }
    return searchDocuments(docs, query, limit);
  }

  // ---- Crew & Kanban Jobs ----

  async hireCrew(opts: {
    name: string;
    /** Defaults to the template's description. */
    role?: string;
    /** Defaults to the template's engine, then claude. */
    engine?: AgentEngine;
    defaultCwd?: string;
    avatarColor?: string;
    personality?: Partial<AgentPersonality>;
    templateSlug?: string;
  }): Promise<CrewMember> {
    const template = opts.templateSlug ? await this.templates.require(opts.templateSlug) : null;
    const role = opts.role?.trim() || template?.description || template?.name || "Generalist engineer";
    const engine = assertCrewEngine(opts.engine ?? template?.engine ?? "claude");
    const personality = { ...template?.personality, ...opts.personality };
    const id = `crew-${crypto.randomBytes(4).toString("hex")}`;
    const slug = opts.name
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/, "");
    // The id suffix keeps same-named hires apart; non-Latin names fall back to the id alone.
    const memoryPath = path.join(this.store.memoryDir, slug ? `${slug}-${id}.md` : `${id}.md`);
    await fs.writeFile(
      memoryPath,
      `# ${opts.name} — Memory\n\nRole: ${role}\n\n## Notes & Lessons\n`,
      // "wx" refuses to truncate an existing memory file.
      { encoding: "utf8", flag: "wx" }
    );
    const member: CrewMember = {
      id,
      name: opts.name,
      role,
      avatarColor: opts.avatarColor || "#10b981",
      engine,
      defaultCwd: opts.defaultCwd || os.homedir(),
      personality: {
        verbosity: personality.verbosity ?? 3,
        formality: personality.formality ?? 3,
        warmth: personality.warmth ?? 3,
        directness: personality.directness ?? 4,
        humor: personality.humor ?? 2,
      },
      memoryPath,
      ...(template ? { templateSlug: template.slug, skills: [...template.skills] } : {}),
      createdAt: Date.now(),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    this.store.getState().crew.push(member);
    this.store.scheduleSave();
    this.emit({ type: "crew_updated", crew: this.store.getState().crew });
    return member;
  }

  async addJob(opts: {
    title: string;
    instructions: string;
    crewId: string;
    cwd?: string;
    autoStart?: boolean;
    worktree?: boolean;
  }): Promise<CrewJob> {
    const member = this.store.getState().crew.find((c) => c.id === opts.crewId);
    if (!member) throw new Error(`Crew member not found: ${opts.crewId}`);

    const job: CrewJob = {
      id: `job-${crypto.randomBytes(4).toString("hex")}`,
      title: opts.title,
      instructions: opts.instructions,
      crewId: member.id,
      cwd: opts.cwd || member.defaultCwd,
      status: "todo",
      worktree: opts.worktree === true ? true : undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    this.store.getState().jobs.unshift(job);
    this.store.scheduleSave();
    this.emit({ type: "jobs_updated", jobs: this.store.getState().jobs });

    if (opts.autoStart !== false) {
      await this.startJob(job.id);
    }
    return job;
  }

  async startJob(jobId: string): Promise<CrewJob> {
    const job = this.store.getState().jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    const member = this.store.getState().crew.find((c) => c.id === job.crewId);
    if (!member) throw new Error(`Crew not found: ${job.crewId}`);
    // Crew persisted before shell was refused at hire time must not run job text as a script.
    assertCrewEngine(member.engine);
    if (job.status === "in_progress") {
      throw new ValidationError(`Job ${job.id} is already in progress`);
    }

    job.status = "in_progress";
    job.resultSummary = undefined;
    job.updatedAt = Date.now();
    let ws: Workspace;
    try {
      ws = await this.createWorkspace({
        name: `${member.name}: ${job.title.slice(0, 24)}`,
        engine: member.engine,
        backend: "chat",
        cwd: job.cwd,
        crewId: member.id,
        jobId: job.id,
        worktree: job.worktree === true,
        reuseWorktree: job.worktreeInfo,
        checkpointLabel: `job start: ${job.title}`,
        prompt: `Job: ${job.title}\n\nInstructions:\n${job.instructions}`,
      });
    } catch (err) {
      job.status = "failed";
      job.resultSummary = `Could not start: ${err instanceof Error ? err.message : String(err)}`.slice(0, 800);
      job.updatedAt = Date.now();
      this.store.scheduleSave();
      this.emit({ type: "jobs_updated", jobs: this.store.getState().jobs });
      throw err;
    }
    job.workspaceId = ws.id;
    if (ws.worktree) job.worktreeInfo = ws.worktree;
    this.store.scheduleSave();
    this.emit({ type: "jobs_updated", jobs: this.store.getState().jobs });
    return job;
  }

  async reviewJob(
    jobId: string,
    decision: "approve" | "send_back",
    feedback?: string
  ): Promise<CrewJob> {
    const job = this.store.getState().jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    if (decision === "approve") {
      job.status = "done";
      job.updatedAt = Date.now();
    } else {
      const text = feedback?.trim();
      if (!text) throw new ValidationError("feedback is required to send a job back");
      if (!job.workspaceId || !this.findWorkspace(job.workspaceId)) {
        throw new ValidationError("Job has no workspace to send feedback to; start it again instead");
      }
      // Status moves only once the turn is actually running, so a failed send leaves it in review.
      await this.sendMessage(
        job.workspaceId,
        `Review feedback — please address and re-verify:\n${text}`
      );
      job.status = "in_progress";
      job.feedback = text;
      job.updatedAt = Date.now();
    }
    this.store.scheduleSave();
    this.emit({ type: "jobs_updated", jobs: this.store.getState().jobs });
    return job;
  }

  // ---- Scheduled Prompts ----

  addSchedule(opts: {
    name: string;
    cron: string;
    prompt: string;
    engine: AgentEngine;
    cwd?: string;
    targetWorkspaceId?: string;
    targetCrewId?: string;
    deliver?: string[];
    notifyOn?: ScheduleNotifyOn;
  }): ScheduledPrompt {
    // Throws CronValidationError so a schedule that could never fire is not persisted.
    const parsed = validateCron(opts.cron);
    const sched: ScheduledPrompt = {
      id: `sched-${crypto.randomBytes(4).toString("hex")}`,
      name: opts.name,
      cron: opts.cron,
      prompt: opts.prompt,
      engine: opts.engine,
      cwd: opts.cwd || os.homedir(),
      targetWorkspaceId: opts.targetWorkspaceId,
      targetCrewId: opts.targetCrewId,
      enabled: true,
      nextRunAt: nextCronRun(parsed),
      deliver: opts.deliver?.length ? opts.deliver : undefined,
      notifyOn: opts.notifyOn,
    };
    this.store.getState().schedules.push(sched);
    this.emitSchedules();
    return sched;
  }

  findSchedule(idOrName: string): ScheduledPrompt | undefined {
    const list = this.store.getState().schedules;
    return list.find((s) => s.id === idOrName) || list.find((s) => s.name.toLowerCase() === idOrName.toLowerCase());
  }

  private emitSchedules(): void {
    this.store.scheduleSave();
    this.emit({ type: "schedules_updated", schedules: this.store.getState().schedules });
  }

  /** Pause/resume: a paused schedule keeps its config and can still be run on demand. */
  toggleSchedule(idOrName: string, enabled: boolean): ScheduledPrompt | undefined {
    const sched = this.findSchedule(idOrName);
    if (!sched) return undefined;
    sched.enabled = enabled;
    sched.nextRunAt = enabled ? nextCronRun(sched.cron) : undefined;
    this.emitSchedules();
    return sched;
  }

  /** `patch` must come from parseSchedulePatch, which validates every field up front. */
  updateSchedule(idOrName: string, patch: SchedulePatch): ScheduledPrompt | undefined {
    const sched = this.findSchedule(idOrName);
    if (!sched) return undefined;
    if (applySchedulePatch(sched, patch)) this.emitSchedules();
    return sched;
  }

  removeSchedule(id: string): void {
    // A deleted schedule has nothing to report to, so its in-flight run is dropped without delivery.
    if (this.scheduleRuns.cancel(id)) logEvent("info", "schedule", "run_cancelled", { scheduleId: id, reason: "deleted" });
    const s = this.store.getState();
    s.schedules = s.schedules.filter((x) => x.id !== id);
    this.emitSchedules();
  }

  /**
   * Dispatches one run and returns as soon as the prompt is sent; completion (and delivery) is
   * reported later through the run tracker. Overlapping runs of one schedule are refused.
   */
  async triggerSchedule(idOrName: string): Promise<ScheduledPrompt> {
    const sched = this.findSchedule(idOrName);
    if (!sched) throw new Error(`Schedule not found: ${idOrName}`);
    if (this.scheduleRuns.isActive(sched.id)) {
      // A skipped cron fire still consumes its slot, so nextRunAt must not stay in the past.
      sched.nextRunAt = sched.enabled ? nextCronRun(sched.cron) : undefined;
      this.emitSchedules();
      logEvent("warn", "schedule", "overlap_skipped", { scheduleId: sched.id, scheduleName: sched.name });
      throw new ScheduleBusyError(sched.name);
    }
    // Claimed before any await so a concurrent trigger sees the slot taken.
    const run = this.scheduleRuns.begin(sched.id);
    sched.lastRunAt = Date.now();
    sched.nextRunAt = sched.enabled ? nextCronRun(sched.cron) : undefined;
    sched.lastStatus = "running";
    sched.lastError = undefined;
    sched.lastFinishedAt = undefined;
    this.emitSchedules();

    try {
      const { workspace, text } = await this.resolveScheduleTarget(sched);
      run.attach(workspace.id);
      await this.sendMessage(workspace.id, text, { onTurnEnd: (outcome) => run.finish(outcome) });
      run.dispatched();
    } catch (err) {
      run.finish({ status: "error", text: errorMessage(err) });
    }
    return sched;
  }

  private async resolveScheduleTarget(sched: ScheduledPrompt): Promise<{ workspace: Workspace; text: string }> {
    const target = sched.targetWorkspaceId ? this.findWorkspace(sched.targetWorkspaceId) : undefined;
    if (target) return { workspace: target, text: `[scheduled: ${sched.name}] ${sched.prompt}` };
    const reused = sched.runWorkspaceId
      ? this.store.getState().workspaces.find((w) => w.id === sched.runWorkspaceId)
      : undefined;
    if (reused) return { workspace: reused, text: sched.prompt };
    const ws = await this.createWorkspace({
      name: `cron:${sched.name}`,
      engine: sched.engine,
      backend: "chat",
      cwd: sched.cwd,
      crewId: sched.targetCrewId,
    });
    sched.runWorkspaceId = ws.id;
    return { workspace: ws, text: sched.prompt };
  }

  private finishScheduleRun(scheduleId: string, outcome: RunOutcome): void {
    const sched = this.store.getState().schedules.find((s) => s.id === scheduleId);
    if (!sched) return;
    sched.lastStatus = outcome.status;
    sched.lastFinishedAt = Date.now();
    sched.lastOutput = outcome.text;
    sched.lastError = outcome.status === "ok" ? undefined : outcome.text.split("\n")[0] || outcome.status;
    logEvent(outcome.status === "ok" ? "info" : "warn", "schedule", "run_finished", {
      scheduleId: sched.id,
      scheduleName: sched.name,
      status: outcome.status,
    });
    this.emitSchedules();
    this.delivery
      .deliverRun(sched, outcome, sched.lastFinishedAt)
      .then((result) => {
        if (!result) return;
        sched.lastDelivery = result;
        this.emitSchedules();
      })
      .catch((err: unknown) => {
        logEvent("error", "delivery", "deliver_run_failed", { scheduleId: sched.id, error: errorMessage(err) });
      });
  }
}
