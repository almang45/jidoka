import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type {
  AgentEngine,
  ChatMessage,
  Checkpoint,
  CrewJob,
  CrewMember,
  CrewPersonality,
  NotificationToast,
  OpsSnapshot,
  RuntimeBackend,
  ScheduledPrompt,
  RollbackResult,
  ServerEvent,
  Workspace,
  WorkspaceRemovalResult,
  WorkspaceWorktree,
} from "@jidoka/shared";
import { DataStore } from "./store.js";
import { TmuxBackend } from "./runtime/tmux.js";
import { ChatBusyError, ChatRunner } from "./runtime/chatRunner.js";
import {
  buildAgentEnv,
  ValidationError,
  claudeProfileFromEngine,
  engineCommand,
  isClaudeEngine,
  sessionEnv,
} from "./runtime/engines.js";
import { AgentHierarchy, hierarchyPromptNote } from "./hierarchy.js";
import { OpsManager } from "./ops/index.js";
import { errorMessage, logEvent } from "./log.js";
import { nextCronRun, PromptScheduler, validateCron } from "./scheduler.js";
import { AgentStatusService, type HookReply } from "./agentStatus/statusService.js";
import { killLegacyHerdrViewerSessions } from "./stateMigration.js";
import { prepareCliBinDir } from "./cliBin.js";
import { removeJidokaWorktree } from "./git/worktree.js";
import { createCheckpoint, listCheckpoints, restoreCheckpoint } from "./git/checkpoints.js";
import { autoCheckpoint, jidokaWorktreeRepos, prepareWorktree, releaseWorkspaceGit } from "./git/workspaceGit.js";

export type EventListener = (event: ServerEvent) => void;

const OPS_POLL_MS = 15_000;
// Screen rules need a quick look after output stops; list-sessions is cheap enough for this cadence.
const STATUS_POLL_MS = 3_000;

const DEFAULT_MAX_MESSAGES = 500;

function skippedNote(result: RollbackResult): string {
  const skipped = result.skippedPaths ?? [];
  return skipped.length > 0 ? ` Left untouched: ${skipped.join(", ")}.` : "";
}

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
  const configured = Number(process.env.JIDOKA_MAX_MESSAGES);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_MESSAGES;
}

export class JidokaHarness {
  readonly store: DataStore;
  readonly tmux = new TmuxBackend();
  readonly chat = new ChatRunner();
  readonly ops = new OpsManager();
  readonly agentStatus: AgentStatusService;
  readonly hierarchy: AgentHierarchy;
  private scheduler: PromptScheduler;
  private listeners = new Set<EventListener>();
  private opsCache: OpsSnapshot | null = null;
  private opsTimer: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private serverUrl: string;
  /** `<dataDir>/bin` holding a `jidoka` link to the desktop app's bundled CLI; prepended to agents' PATH. */
  private cliBinDir: string | undefined;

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
  }

  async init(): Promise<void> {
    await this.store.init();
    this.cliBinDir = (await prepareCliBinDir(this.store.dataDir)) ?? undefined;
    await this.agentStatus.prepare(this.store.dataDir);
    await killLegacyHerdrViewerSessions(this.tmux, this.store.getState().workspaces);
    this.reconcileAfterRestart();
    this.hierarchy.baseline();
    await this.syncExternalTerminals();
    this.opsCache = await this.ops.snapshot(this.store.getState().workspaces);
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
      // -S 0: the visible pane only; the rules look at what the user would see right now.
      await this.agentStatus.pollScreens(this.store.getState().workspaces, sessions, (name) =>
        this.tmux.captureScreen(name, 0)
      );
    } catch (err) {
      logEvent("error", "harness", "status_poll_failed", { error: errorMessage(err) });
    }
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
      await this.syncExternalTerminals();
      this.opsCache = await this.ops.snapshot(this.store.getState().workspaces);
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
    if (changed) this.store.scheduleSave();
  }

  stop(): void {
    this.stopped = true;
    this.scheduler.stop();
    this.hierarchy.stop();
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
      this.opsCache = await this.ops.snapshot(this.store.getState().workspaces);
    }
    const s = this.store.getState();
    return {
      type: "snapshot",
      workspaces: s.workspaces,
      crew: s.crew,
      jobs: s.jobs,
      schedules: s.schedules,
      ops: this.opsCache,
    };
  }

  async refreshOps(forceWorktrees = false): Promise<OpsSnapshot> {
    if (forceWorktrees) {
      await this.ops.readWorktrees(true, jidokaWorktreeRepos(this.store.getState().workspaces));
    }
    this.opsCache = await this.ops.snapshot(this.store.getState().workspaces);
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

  private async syncExternalTerminals(): Promise<void> {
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
  }

  /** Interactive Claude gets the tree note on its command line; chat turns get it in sendMessage. */
  private agentCommand(ws: Pick<Workspace, "engine" | "parentId">): string[] {
    const command = engineCommand(ws.engine, { claudeSettingsPath: this.agentStatus.claudeSettingsPath });
    return isClaudeEngine(ws.engine) ? [...command, "--append-system-prompt", hierarchyPromptNote(ws)] : command;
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
    engine: AgentEngine;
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
  }): Promise<Workspace> {
    const parent = opts.parent ? this.hierarchy.resolveParent(opts.parent) : null;
    const id = `ws-${crypto.randomBytes(4).toString("hex")}`;
    let cwd = opts.cwd || os.homedir();
    const backend: RuntimeBackend =
      opts.backend || (opts.engine === "shell" ? "tmux" : "chat");
    const name =
      opts.name?.trim() || `${opts.engine}-${id.slice(-4)}`;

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
      engine: opts.engine,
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
      account: claudeProfileFromEngine(opts.engine) ?? "default",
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
            engine: opts.engine,
            workspaceId: id,
            parentId: ws.parentId,
            socketPath: this.store.socketPath,
            serverUrl: this.serverUrl,
            cliBinDir: this.cliBinDir,
          });

    if (backend === "tmux" && agentEnv) {
      const sessionName = tmuxSessionNameFor(id);
      try {
        await this.tmux.createSession({
          sessionName,
          cwd,
          command: this.agentCommand(ws),
          sessionEnv: sessionEnv(agentEnv),
        });
      } catch (err) {
        // Roll back the fresh (still clean) worktree so a failed launch leaves nothing behind.
        if (worktree && worktreeCreated) await this.discardWorktree(worktree);
        throw err;
      }
      ws.externalRef = sessionName;
      ws.activity = `tmux · ${opts.engine}`;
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

    this.store.getState().workspaces.unshift(ws);
    if (ws.externalRef) this.hierarchy.markSessionStarted(ws.id);
    this.store.scheduleSave();
    this.emit({ type: "workspace_updated", workspace: ws });
    if (worktree) this.refreshWorktreeBoard();
    if (opts.checkpointLabel) await this.startCheckpoint(ws, opts.checkpointLabel);

    if (opts.prompt) {
      await this.sendMessage(ws.id, opts.prompt);
    }

    return ws;
  }

  async sendMessage(
    idOrName: string,
    text: string,
    opts?: { fromWorkspace?: string; wait?: boolean }
  ): Promise<{ workspace: Workspace; reply?: string }> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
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
      await this.tmux.sendText(ws.externalRef, formatted, true);
      this.agentStatus.runtimeTransition(ws, { status: "working", activity: "Sent to tmux" }, "prompt sent to tmux");
      this.emit({ type: "workspace_updated", workspace: ws });
      return { workspace: ws };
    }

    // Build crew + inter-agent system prompt
    let systemPrompt =
      `You are running inside Jidoka Harness (workspace "${ws.name}", id "${ws.id}"). ` +
      `You can orchestrate other agents with the \`jidoka\` CLI: list, new, send (add --wait to block for the reply), ` +
      `read, interrupt, kill, notify, report, wait, crew, job add, ops. ${hierarchyPromptNote(ws)}`;

    if (ws.crewId) {
      const member = this.store.getState().crew.find((c) => c.id === ws.crewId);
      if (member) {
        const mem = await fs.readFile(member.memoryPath, "utf8").catch(() => "");
        systemPrompt +=
          `\nYou are crew member ${member.name}. Role: ${member.role}. ` +
          `Style sliders (1-5): verbosity=${member.personality.verbosity}, formality=${member.personality.formality}, warmth=${member.personality.warmth}, directness=${member.personality.directness}, humor=${member.personality.humor}.` +
          (mem ? `\nYour persistent memory:\n${mem.slice(0, 2000)}` : "");
      }
    }

    const turnPromise = new Promise<string>((resolve) => {
      this.chat.runTurn(
        ws,
        formatted,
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
            resolve(finalText);
          },
          onInterrupted: (partialText) => {
            this.notify(`${ws.name} interrupted`, "Turn stopped before completion", "warning", ws.id);
            this.emit({ type: "workspace_updated", workspace: ws });
            this.store.scheduleSave();
            this.failJob(ws, "Interrupted before completion.");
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
    const created = await this.tmux.ensureSession({
      sessionName,
      cwd,
      command: this.agentCommand(ws),
      sessionEnv: sessionEnv(agentEnv),
    });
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
    if (ws.backend === "tmux" && ws.externalRef) {
      await this.tmux.killSession(ws.externalRef);
    } else {
      this.chat.interrupt(ws.id);
    }
    this.agentStatus.forget(ws.id);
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
      const res = await removeJidokaWorktree(worktree);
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

  /** Forwarded from `jidoka hook <event>`; `signal` aborts when the hook process disconnects. */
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

  // ---- Crew & Kanban Jobs ----

  async hireCrew(opts: {
    name: string;
    role: string;
    engine: AgentEngine;
    defaultCwd?: string;
    avatarColor?: string;
    personality?: Partial<CrewPersonality>;
  }): Promise<CrewMember> {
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
      `# ${opts.name} — Memory\n\nRole: ${opts.role}\n\n## Notes & Lessons\n`,
      // "wx" refuses to truncate an existing memory file.
      { encoding: "utf8", flag: "wx" }
    );
    const member: CrewMember = {
      id,
      name: opts.name,
      role: opts.role,
      avatarColor: opts.avatarColor || "#10b981",
      engine: opts.engine,
      defaultCwd: opts.defaultCwd || os.homedir(),
      personality: {
        verbosity: opts.personality?.verbosity ?? 3,
        formality: opts.personality?.formality ?? 3,
        warmth: opts.personality?.warmth ?? 3,
        directness: opts.personality?.directness ?? 4,
        humor: opts.personality?.humor ?? 2,
      },
      memoryPath,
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
    };
    this.store.getState().schedules.push(sched);
    this.store.scheduleSave();
    this.emit({ type: "schedules_updated", schedules: this.store.getState().schedules });
    return sched;
  }

  toggleSchedule(id: string, enabled: boolean): ScheduledPrompt | undefined {
    const sched = this.store.getState().schedules.find((s) => s.id === id);
    if (!sched) return undefined;
    sched.enabled = enabled;
    sched.nextRunAt = enabled ? nextCronRun(sched.cron) : undefined;
    this.store.scheduleSave();
    this.emit({ type: "schedules_updated", schedules: this.store.getState().schedules });
    return sched;
  }

  removeSchedule(id: string): void {
    const s = this.store.getState();
    s.schedules = s.schedules.filter((x) => x.id !== id);
    this.store.scheduleSave();
    this.emit({ type: "schedules_updated", schedules: s.schedules });
  }

  async triggerSchedule(id: string): Promise<void> {
    const sched = this.store.getState().schedules.find((s) => s.id === id);
    if (!sched) throw new Error(`Schedule not found: ${id}`);
    sched.lastRunAt = Date.now();
    sched.nextRunAt = nextCronRun(sched.cron);

    try {
      if (sched.targetWorkspaceId && this.findWorkspace(sched.targetWorkspaceId)) {
        await this.sendMessage(sched.targetWorkspaceId, `[scheduled: ${sched.name}] ${sched.prompt}`);
      } else {
        const reused = sched.runWorkspaceId
          ? this.store.getState().workspaces.find((w) => w.id === sched.runWorkspaceId)
          : undefined;
        if (reused) {
          // A still-running previous fire makes this throw busy, which skips the overlap.
          await this.sendMessage(reused.id, sched.prompt);
        } else {
          const ws = await this.createWorkspace({
            name: `cron:${sched.name}`,
            engine: sched.engine,
            backend: "chat",
            cwd: sched.cwd,
            crewId: sched.targetCrewId,
          });
          sched.runWorkspaceId = ws.id;
          await this.sendMessage(ws.id, sched.prompt);
        }
      }
      sched.lastStatus = "ok";
    } catch (err) {
      sched.lastStatus = "error";
      sched.lastOutput = err instanceof Error ? err.message : String(err);
    }
    this.store.scheduleSave();
    this.emit({ type: "schedules_updated", schedules: this.store.getState().schedules });
  }
}
