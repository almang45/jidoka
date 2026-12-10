import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type {
  AgentEngine,
  ChatMessage,
  CrewJob,
  CrewMember,
  CrewPersonality,
  NotificationToast,
  OpsSnapshot,
  RuntimeBackend,
  ScheduledPrompt,
  ServerEvent,
  Workspace,
} from "@jidoka/shared";
import { DataStore } from "./store.js";
import { TmuxBackend, sanitizeSessionName } from "./runtime/tmux.js";
import { HerdrBackend } from "./runtime/herdr.js";
import { ChatBusyError, ChatRunner } from "./runtime/chatRunner.js";
import {
  buildAgentEnv,
  ValidationError,
  claudeProfileFromEngine,
  engineCommand,
  sessionEnv,
} from "./runtime/engines.js";
import { OpsManager } from "./ops/index.js";
import { errorMessage, logEvent } from "./log.js";
import { nextCronRun, PromptScheduler, validateCron } from "./scheduler.js";

export type EventListener = (event: ServerEvent) => void;

const OPS_POLL_MS = 15_000;

const DEFAULT_MAX_MESSAGES = 500;
// tmux gives no "agent busy" signal; quiet output for this long means the sent turn is done.
const TMUX_IDLE_AFTER_MS = 30_000;

/** tmux session that hosts `hc attach` for a herdr terminal, since hc needs a real TTY to attach. */
export function herdrViewerSessionName(address: string): string {
  return sanitizeSessionName(`jdh-${address}`);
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
  readonly herdr = new HerdrBackend();
  readonly chat = new ChatRunner();
  readonly ops = new OpsManager();
  private scheduler: PromptScheduler;
  private listeners = new Set<EventListener>();
  private opsCache: OpsSnapshot | null = null;
  private opsTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private serverUrl: string;

  constructor(options: { dataDir?: string; serverUrl: string }) {
    this.store = new DataStore(options.dataDir);
    this.serverUrl = options.serverUrl;
    this.scheduler = new PromptScheduler(
      () => this.store.getState().schedules,
      async (sched) => {
        await this.triggerSchedule(sched.id);
      }
    );
  }

  async init(): Promise<void> {
    await this.store.init();
    this.reconcileAfterRestart();
    await this.syncExternalTerminals();
    this.opsCache = await this.ops.snapshot(this.store.getState().workspaces);
    this.scheduler.start();
    this.scheduleOpsPoll();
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
    if (this.opsTimer) clearTimeout(this.opsTimer);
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
    workspaceId?: string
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
      await this.ops.readWorktrees(true);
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
    const now = Date.now();

    let changed = false;
    const touched = new Set<Workspace>();
    for (const w of state.workspaces) {
      if (w.backend === "tmux" && w.externalRef) {
        const live = tmuxByName.get(w.externalRef);
        if (live) {
          const nextActivity = live.currentCommand
            ? `tmux · ${live.currentCommand}`
            : "tmux session";
          if (w.activity !== nextActivity) {
            w.activity = nextActivity;
            touched.add(w);
          }
          if (w.status === "working" && live.activity > 0 && now - live.activity >= TMUX_IDLE_AFTER_MS) {
            w.status = "idle";
            touched.add(w);
          }
        } else if (w.status !== "idle") {
          w.status = "idle";
          w.activity = "Session ended";
          touched.add(w);
        }
      }
    }

    // Discover live Herdr Core (hc) terminals so they appear seamlessly in the sidebar!
    const hcTerms = (await this.herdr.isAvailable()) ? await this.herdr.listTerminals() : null;
    if (hcTerms) {
      const liveAddresses = new Set(hcTerms.map((t) => t.address).filter(Boolean));
      for (const w of state.workspaces) {
        // Keep vanished terminals visible (the user may have created them) but stop showing them as live.
        if (w.backend !== "herdr" || !w.externalRef || liveAddresses.has(w.externalRef)) continue;
        if (w.status !== "idle" || w.activity !== "Terminal ended" || w.needsAttention) {
          w.status = "idle";
          w.activity = "Terminal ended";
          w.needsAttention = false;
          w.updatedAt = now;
          touched.add(w);
        }
      }
      for (const t of hcTerms) {
        if (!t.address) continue;
        const existing = state.workspaces.find(
          (w) => w.backend === "herdr" && w.externalRef === t.address
        );
        const mappedStatus =
          t.status === "blocked"
            ? "blocked"
            : t.status === "working"
              ? "working"
              : t.status === "done"
                ? "done"
                : "idle";
        if (existing) {
          if (existing.status !== mappedStatus) {
            existing.status = mappedStatus;
            existing.needsAttention = mappedStatus === "blocked";
            existing.updatedAt = Date.now();
            this.emit({ type: "workspace_updated", workspace: existing });
            changed = true;
          }
        } else {
          const engine: AgentEngine = t.program?.includes("claude")
            ? "claude"
            : t.program?.includes("agy")
              ? "agy"
              : t.program?.includes("hermes")
                ? "hermes"
                : "shell";
          const ws: Workspace = {
            id: `hc-${t.address}`,
            name: t.name || `hc:${t.address}`,
            engine,
            backend: "herdr",
            cwd: t.cwd || os.homedir(),
            status: mappedStatus,
            activity: `herdr · ${t.program || "terminal"}`,
            unread: 0,
            needsAttention: mappedStatus === "blocked",
            externalRef: t.address,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
            messages: [],
          };
          state.workspaces.push(ws);
          this.emit({ type: "workspace_updated", workspace: ws });
          changed = true;
        }
      }
    }

    for (const w of touched) {
      this.emit({ type: "workspace_updated", workspace: w });
    }
    if (changed || touched.size > 0) {
      this.store.scheduleSave();
    }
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
  }): Promise<Workspace> {
    const id = `ws-${crypto.randomBytes(4).toString("hex")}`;
    const cwd = opts.cwd || os.homedir();
    const backend: RuntimeBackend =
      opts.backend || (opts.engine === "shell" ? "tmux" : "chat");
    const name =
      opts.name?.trim() || `${opts.engine}-${id.slice(-4)}`;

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
      account: claudeProfileFromEngine(opts.engine) ?? "default",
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
            socketPath: this.store.socketPath,
            serverUrl: this.serverUrl,
          });

    if (backend === "tmux" && agentEnv) {
      const sessionName = tmuxSessionNameFor(id);
      await this.tmux.createSession({
        sessionName,
        cwd,
        command: engineCommand(opts.engine),
        sessionEnv: sessionEnv(agentEnv),
      });
      ws.externalRef = sessionName;
      ws.activity = `tmux · ${opts.engine}`;
    } else if (backend === "herdr" && agentEnv) {
      const addr = await this.herdr.spawn({
        command: engineCommand(opts.engine),
        cwd,
        name,
        env: agentEnv,
        sessionEnv: sessionEnv(agentEnv),
      });
      ws.externalRef = addr;
      ws.activity = `herdr · ${addr}`;
    }

    this.store.getState().workspaces.unshift(ws);
    this.store.scheduleSave();
    this.emit({ type: "workspace_updated", workspace: ws });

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
      ws.status = "working";
      ws.activity = "Sent to tmux";
      this.emit({ type: "workspace_updated", workspace: ws });
      return { workspace: ws };
    }

    if (ws.backend === "herdr" && ws.externalRef) {
      await this.herdr.send(ws.externalRef, formatted);
      ws.status = "working";
      ws.activity = "Sent to herdr";
      this.emit({ type: "workspace_updated", workspace: ws });
      return { workspace: ws };
    }

    // Build crew + inter-agent system prompt
    let systemPrompt =
      `You are running inside Jidoka Harness (workspace "${ws.name}", id "${ws.id}"). ` +
      `You can orchestrate other agents with the \`jidoka\` CLI: list, new, send (add --wait to block for the reply), ` +
      `read, interrupt, kill, notify, crew, job add, ops.`;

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
            Object.assign(ws, patch);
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
      if (ws.backend === "herdr" && ws.externalRef) {
        return { screen: await this.herdr.read(ws.externalRef) };
      }
    }
    const n = opts?.lastN ?? 10;
    return { messages: ws.messages.slice(-n) };
  }

  async interruptWorkspace(idOrName: string): Promise<void> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) throw new Error(`Workspace not found: ${idOrName}`);
    if (ws.backend === "tmux" && ws.externalRef) {
      await this.tmux.interrupt(ws.externalRef);
    } else if (ws.backend === "herdr" && ws.externalRef) {
      await this.herdr.interrupt(ws.externalRef);
    } else {
      this.chat.interrupt(ws.id);
    }
    ws.status = "idle";
    ws.activity = "Interrupted";
    ws.updatedAt = Date.now();
    this.emit({ type: "workspace_updated", workspace: ws });
    this.store.scheduleSave();
  }

  /**
   * Every terminal is a tmux session streamed over control mode: make sure it exists before attaching.
   * A tmux workspace whose session died (or never got one) is given a fresh one under its stable name;
   * a herdr terminal is wrapped in a viewer session running `hc attach`.
   */
  async ensureTerminalSession(ws: Workspace): Promise<{ sessionName: string; created: boolean }> {
    if (ws.backend === "chat") {
      throw new ValidationError("Chat workspaces have no terminal; open them in the chat view");
    }
    const agentEnv = buildAgentEnv({
      engine: ws.engine,
      workspaceId: ws.id,
      socketPath: this.store.socketPath,
      serverUrl: this.serverUrl,
    });
    const cwd = await existingDirOrHome(ws.cwd);

    if (ws.backend === "herdr") {
      if (!ws.externalRef) throw new ValidationError("herdr workspace has no terminal address");
      const hc = await this.herdr.bin();
      if (!hc) throw new Error("herdr-core (hc) is not installed");
      const sessionName = herdrViewerSessionName(ws.externalRef);
      const created = await this.tmux.ensureSession({
        sessionName,
        cwd,
        command: [hc, "attach", ws.externalRef],
        sessionEnv: sessionEnv(agentEnv),
      });
      return { sessionName, created };
    }

    const sessionName = ws.externalRef || tmuxSessionNameFor(ws.id);
    const created = await this.tmux.ensureSession({
      sessionName,
      cwd,
      command: engineCommand(ws.engine),
      sessionEnv: sessionEnv(agentEnv),
    });
    if (created || ws.externalRef !== sessionName) {
      logEvent("info", "harness", "terminal_session_created", { workspaceId: ws.id, session: sessionName });
      ws.externalRef = sessionName;
      ws.activity = `tmux · ${ws.engine}`;
      ws.updatedAt = Date.now();
      this.store.scheduleSave();
      this.emit({ type: "workspace_updated", workspace: ws });
    }
    return { sessionName, created };
  }

  async removeWorkspace(idOrName: string): Promise<void> {
    const ws = this.findWorkspace(idOrName);
    if (!ws) return;
    if (ws.backend === "tmux" && ws.externalRef) {
      await this.tmux.killSession(ws.externalRef);
    } else if (ws.backend === "herdr" && ws.externalRef) {
      await this.herdr.kill(ws.externalRef);
      if (await this.tmux.hasSession(herdrViewerSessionName(ws.externalRef))) {
        await this.tmux.killSession(herdrViewerSessionName(ws.externalRef));
      }
    } else {
      this.chat.interrupt(ws.id);
    }
    const state = this.store.getState();
    state.workspaces = state.workspaces.filter((w) => w.id !== ws.id);
    this.store.scheduleSave();
    this.emit({ type: "workspace_removed", id: ws.id });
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

  // ---- Scheduled Prompts (Hermes-style) ----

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
