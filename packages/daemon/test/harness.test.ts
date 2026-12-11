import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamJob, ServerEvent, Workspace } from "@jidoka/shared";
import type { ChatTurnCallbacks } from "../src/runtime/chatRunner.js";
import type { PersistedState } from "../src/store.js";
import type { MockChatRunner } from "./runtimeMocks.js";

// External runtimes are replaced wholesale: no tmux or agent CLI is ever spawned.
vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({
  OpsManager: (await import("./runtimeMocks.js")).MockOpsManager,
}));

const { JidokaHarness } = await import("../src/harness.js");
const { CronValidationError } = await import("../src/scheduler.js");
const { ScheduleBusyError } = await import("../src/scheduleRuns.js");
const { ChatBusyError } = await import("../src/runtime/chatRunner.js");
const { ValidationError } = await import("../src/runtime/engines.js");
const { ContextFiles } = await import("../src/agentContext.js");

type Harness = InstanceType<typeof JidokaHarness>;

describe("JidokaHarness", () => {
  let dir: string;
  let harness: Harness;
  let events: ServerEvent[];
  let inflightSaves: Array<Promise<void>>;

  const chat = (): MockChatRunner => harness.chat as unknown as MockChatRunner;
  const lastTurn = (): { workspace: Workspace; prompt: string; opts: { systemPrompt?: string }; cb: ChatTurnCallbacks } =>
    chat().turns[chat().turns.length - 1];
  /** sendMessage reads memory/template files before starting a turn, so turns start after real I/O. */
  const turnStarted = async (count: number): Promise<void> => {
    await vi.waitFor(() => expect(chat().turns).toHaveLength(count));
  };
  const eventsOf = <T extends ServerEvent["type"]>(type: T) =>
    events.filter((e): e is Extract<ServerEvent, { type: T }> => e.type === type);

  const newHarness = async (): Promise<Harness> => {
    const h = new JidokaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await h.store.init();
    // Track debounced flushes so cleanup waits for them instead of racing the rm below.
    const flush = h.store.flush.bind(h.store);
    vi.spyOn(h.store, "flush").mockImplementation(() => {
      const p = flush();
      inflightSaves.push(p);
      return p;
    });
    h.subscribe((e) => events.push(e));
    return h;
  };

  /** Simulates a daemon restart: persist current state, then build a fresh harness on the same dir. */
  const restart = async (mutate?: (s: PersistedState) => void): Promise<Harness> => {
    mutate?.(harness.store.getState());
    await harness.store.flush();
    harness.stop();
    harness = await newHarness();
    return harness;
  };

  beforeEach(async () => {
    // Fake only timers so debounced saves never race the temp-dir cleanup.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-harness-"));
    inflightSaves = [];
    events = [];
    harness = await newHarness();
  });

  afterEach(async () => {
    harness.stop();
    vi.useRealTimers();
    await Promise.allSettled(inflightSaves);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("never touches the real data dir", () => {
    expect(harness.store.dataDir).toBe(dir);
    expect(harness.store.dataDir.startsWith(os.tmpdir())).toBe(true);
  });

  it("kills running chat turns on stop", () => {
    harness.stop();
    expect(harness.chat.killAll).toHaveBeenCalledTimes(1);
  });

  describe("init / restart reconciliation", () => {
    it("idles chat workspaces and fails chat-backed jobs left running by a dead daemon", async () => {
      const chatWs = await harness.createWorkspace({ engine: "claude", name: "chat" });
      const tmuxWs = await harness.createWorkspace({ engine: "shell", name: "term" });
      const jobs: Array<Partial<TeamJob>> = [
        { id: "job-chat", status: "in_progress", workspaceId: chatWs.id },
        { id: "job-orphan", status: "in_progress", workspaceId: "ws-gone" },
        { id: "job-tmux", status: "in_progress", workspaceId: tmuxWs.id },
        { id: "job-review", status: "review", workspaceId: chatWs.id },
      ];
      await restart((s) => {
        s.workspaces.find((w) => w.id === chatWs.id)!.status = "working";
        s.jobs = jobs as TeamJob[];
      });
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([
        { name: tmuxWs.externalRef!, currentCommand: "", activity: 0 },
      ] as never);

      await harness.init();

      expect(harness.findWorkspace(chatWs.id)).toMatchObject({
        status: "idle",
        activity: "Interrupted (daemon restarted)",
      });
      const status = (id: string) => harness.store.getState().jobs.find((j) => j.id === id)?.status;
      expect(status("job-chat")).toBe("failed");
      expect(status("job-orphan")).toBe("failed");
      expect(status("job-tmux")).toBe("in_progress");
      expect(status("job-review")).toBe("review");
      expect(harness.store.getState().jobs[0].resultSummary).toMatch(/daemon restarted/);
    });

    it("trims persisted history to JIDOKA_MAX_MESSAGES on load", async () => {
      vi.stubEnv("JIDOKA_MAX_MESSAGES", "3");
      const ws = await harness.createWorkspace({ engine: "claude" });
      await restart((s) => {
        s.workspaces[0].messages = Array.from({ length: 6 }, (_, i) => ({
          id: `m${i}`,
          role: "user" as const,
          content: `m${i}`,
          timestamp: i,
        }));
      });
      await harness.init();
      expect(harness.findWorkspace(ws.id)?.messages.map((m) => m.id)).toEqual(["m3", "m4", "m5"]);
    });
  });

  describe("external terminal sync", () => {
    it("marks ended tmux sessions idle", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
      ws.status = "working";
      await harness.store.flush();

      await harness.init();

      expect(harness.findWorkspace(ws.id)).toMatchObject({ status: "idle", activity: "Session ended" });
      expect(harness.store.getState().workspaces).toHaveLength(1);
      await expect(harness.getSnapshot()).resolves.toMatchObject({ type: "snapshot", ops: { stub: true } });
    });

    it("tracks tmux activity, and judges quiet tmux turns with screen rules", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
      await harness.sendMessage(ws.id, "make");
      await harness.store.flush();
      const ref = ws.externalRef!;
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([
        { name: ref, currentCommand: "make", activity: Date.now() },
      ] as never);
      await harness.init();
      expect(harness.findWorkspace(ws.id)).toMatchObject({ activity: "tmux · make", status: "working" });

      // Quiet output with the shell back in the foreground matches the shell:prompt screen rule.
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([
        { name: ref, currentCommand: "zsh", activity: Date.now() - 5_000 },
      ] as never);
      vi.mocked(harness.tmux.captureScreen).mockResolvedValue("~ $ ");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(harness.findWorkspace(ws.id)).toMatchObject({
        status: "idle",
        statusSource: { kind: "screen", rule: "shell:prompt" },
      });
      expect(harness.tmux.captureScreen).toHaveBeenCalledWith(ref, 0);
      expect(eventsOf("ops_updated").length).toBeGreaterThan(0);
    });

    it("logs and survives a failing ops poll", async () => {
      await harness.init();
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      // The status poll also lists sessions every 3s, so fail the ops-only step instead.
      vi.mocked(harness.ops.snapshot).mockRejectedValueOnce(new Error("ops died"));
      await vi.advanceTimersByTimeAsync(15_000);
      const logged = errSpy.mock.calls.map((call) => String(call[0]));
      expect(logged.some((line) => line.includes('"event":"ops_poll_failed"'))).toBe(true);
      // The poll reschedules itself after a failure.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(harness.ops.snapshot).toHaveBeenCalledTimes(3);
    });

    it("kills leftover herdr viewer sessions at startup", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([
        { name: "jdh-hc-a1", currentCommand: "hc", activity: 0 },
        { name: ws.externalRef!, currentCommand: "", activity: 0 },
      ] as never);
      await harness.init();
      expect(harness.tmux.killSession).toHaveBeenCalledTimes(1);
      expect(harness.tmux.killSession).toHaveBeenCalledWith("jdh-hc-a1");
    });
  });

  describe("workspaces", () => {
    it("creates a chat workspace by default for agent engines", async () => {
      const ws = await harness.createWorkspace({ engine: "claude:work", cwd: dir });
      expect(ws).toMatchObject({ backend: "chat", status: "idle", activity: "Ready", account: "work", cwd: dir });
      expect(ws.name).toMatch(/^claude:work-[0-9a-f]{4}$/);
      expect(harness.store.getState().workspaces[0]).toBe(ws);
      expect(eventsOf("workspace_updated")[0].workspace).toBe(ws);
      expect(harness.tmux.createSession).not.toHaveBeenCalled();
    });

    it("creates a tmux session carrying the agent session env", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: " my shell " });
      expect(ws).toMatchObject({ backend: "tmux", name: "my shell", activity: "tmux · shell", account: "default" });
      expect(ws.externalRef).toMatch(/^jd-[0-9a-f]{6}$/);
      const opts = vi.mocked(harness.tmux.createSession).mock.calls[0][0];
      expect(opts.sessionName).toBe(ws.externalRef);
      expect(opts.sessionEnv).toMatchObject({
        JIDOKA_WORKSPACE: ws.id,
        JIDOKA_SOCKET: harness.store.socketPath,
        JIDOKA_URL: "http://127.0.0.1:0",
      });
      expect(Object.keys(opts.sessionEnv ?? {}).every((k) => /^(PATH|JIDOKA_|CLAUDE_CONFIG_DIR)/.test(k))).toBe(true);
    });

    it("propagates backend failures without registering the workspace", async () => {
      vi.mocked(harness.tmux.createSession).mockRejectedValue(new Error("no tmux"));
      await expect(harness.createWorkspace({ engine: "shell" })).rejects.toThrow("no tmux");
      expect(harness.store.getState().workspaces).toEqual([]);
    });

    it("sends an initial prompt when given", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", prompt: "hi" });
      expect(lastTurn().prompt).toBe("hi");
      expect(ws.status).toBe("working");
    });

    it("finds workspaces by id or case-insensitive name", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", name: "Alpha" });
      expect(harness.findWorkspace(ws.id)).toBe(ws);
      expect(harness.findWorkspace("alpha")).toBe(ws);
      expect(harness.findWorkspace("beta")).toBeUndefined();
    });

    it.each([
      ["tmux", "shell", "sendText", "Sent to tmux"],
    ] as const)("sendMessage via %s marks the workspace working", async (backend, engine, method, activity) => {
      const ws = await harness.createWorkspace({ engine, backend });
      const result = await harness.sendMessage(ws.name, "do it", { fromWorkspace: "boss" });

      expect(result.workspace).toBe(ws);
      expect(ws).toMatchObject({ status: "working", activity, unread: 0 });
      expect(ws.messages.at(-1)).toMatchObject({ role: "user", content: "[from boss] do it", fromWorkspace: "boss" });
      expect((harness.tmux as unknown as Record<string, unknown>)[method]).toHaveBeenCalled();
      expect(chat().runTurn).not.toHaveBeenCalled();
    });

    it("sendMessage via chat runs a turn and tracks streamed messages", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      await harness.sendMessage(ws.id, "hello");
      expect(ws.status).toBe("working");

      const { cb, opts } = lastTurn();
      expect(opts.systemPrompt).toContain(`workspace "${ws.name}"`);
      cb.onMessage({ id: "m1", role: "assistant", content: "par", timestamp: 1 });
      cb.onMessage({ id: "m1", role: "assistant", content: "partial", timestamp: 2 });
      expect(ws.messages.filter((m) => m.id === "m1")).toEqual([
        { id: "m1", role: "assistant", content: "partial", timestamp: 2 },
      ]);

      cb.onComplete("all done");
      expect(eventsOf("toast").at(-1)?.toast).toMatchObject({ title: `${ws.name} finished`, level: "success" });
    });

    it("refuses a second chat turn while one is running and records nothing", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      await harness.sendMessage(ws.id, "first");
      const before = ws.messages.length;

      await expect(harness.sendMessage(ws.id, "second")).rejects.toBeInstanceOf(ChatBusyError);
      expect(ws.messages).toHaveLength(before);

      lastTurn().cb.onComplete("ok");
      await expect(harness.sendMessage(ws.id, "third")).resolves.toMatchObject({ workspace: ws });
    });

    it("caps chat history at JIDOKA_MAX_MESSAGES", async () => {
      vi.stubEnv("JIDOKA_MAX_MESSAGES", "4");
      const ws = await harness.createWorkspace({ engine: "claude" });
      for (let i = 0; i < 3; i++) {
        await harness.sendMessage(ws.id, `q${i}`);
        lastTurn().cb.onMessage({ id: `a${i}`, role: "assistant", content: `a${i}`, timestamp: i });
        lastTurn().cb.onComplete(`a${i}`);
      }
      expect(ws.messages.map((m) => m.content)).toEqual(["q1", "a1", "q2", "a2"]);
    });

    it("falls back to the default history cap for invalid JIDOKA_MAX_MESSAGES", async () => {
      vi.stubEnv("JIDOKA_MAX_MESSAGES", "-5");
      const ws = await harness.createWorkspace({ engine: "shell" });
      for (let i = 0; i < 5; i++) await harness.sendMessage(ws.id, `m${i}`);
      expect(ws.messages).toHaveLength(5);
    });

    it("sendMessage with wait resolves the reply, an interruption or an error", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      const pending = harness.sendMessage(ws.id, "q", { wait: true });
      await turnStarted(1);
      lastTurn().cb.onComplete("answer");
      await expect(pending).resolves.toMatchObject({ reply: "answer" });

      const interrupted = harness.sendMessage(ws.id, "q2", { wait: true });
      await turnStarted(2);
      lastTurn().cb.onInterrupted("half");
      await expect(interrupted).resolves.toMatchObject({ reply: "half\n[interrupted]" });
      const bare = harness.sendMessage(ws.id, "q3", { wait: true });
      await turnStarted(3);
      lastTurn().cb.onInterrupted("");
      await expect(bare).resolves.toMatchObject({ reply: "[interrupted]" });
      expect(eventsOf("toast").at(-1)?.toast.level).toBe("warning");

      const failing = harness.sendMessage(ws.id, "q4", { wait: true });
      await turnStarted(4);
      lastTurn().cb.onError("exit 1");
      await expect(failing).resolves.toMatchObject({ reply: "Error: exit 1" });
      expect(ws.messages.at(-1)).toMatchObject({ role: "system", content: "Error: exit 1" });
      expect(eventsOf("toast").at(-1)?.toast.level).toBe("error");
    });

    it("sendMessage rejects unknown workspaces", async () => {
      await expect(harness.sendMessage("nope", "x")).rejects.toThrow("Workspace not found: nope");
    });

    it.each([
      ["tmux", "shell"],
      ["chat", "claude"],
    ] as const)("interruptWorkspace on %s returns it to idle", async (backend, engine) => {
      const ws = await harness.createWorkspace({ engine, backend });
      await harness.sendMessage(ws.id, "go");
      expect(ws.status).toBe("working");

      await harness.interruptWorkspace(ws.id);
      expect(ws).toMatchObject({ status: "idle", activity: "Interrupted" });
      if (backend === "tmux") expect(harness.tmux.interrupt).toHaveBeenCalledWith(ws.externalRef);
      if (backend === "chat") expect(harness.chat.interrupt).toHaveBeenCalledWith(ws.id);
    });

    it("interruptWorkspace rejects unknown workspaces", async () => {
      await expect(harness.interruptWorkspace("nope")).rejects.toThrow("Workspace not found");
    });

    it.each([
      ["tmux", "shell"],
      ["chat", "claude"],
    ] as const)("removeWorkspace on %s tears down and emits removal", async (backend, engine) => {
      const ws = await harness.createWorkspace({ engine, backend });
      await harness.removeWorkspace(ws.id);
      expect(harness.findWorkspace(ws.id)).toBeUndefined();
      expect(eventsOf("workspace_removed")).toEqual([{ type: "workspace_removed", id: ws.id }]);
      if (backend === "tmux") expect(harness.tmux.killSession).toHaveBeenCalledWith(ws.externalRef);
      if (backend === "chat") expect(harness.chat.interrupt).toHaveBeenCalledWith(ws.id);
    });

    it("removeWorkspace ignores unknown workspaces", async () => {
      await expect(harness.removeWorkspace("nope")).resolves.toEqual({ ok: true });
      expect(eventsOf("workspace_removed")).toEqual([]);
    });

    it("readWorkspace returns screens for terminals and recent messages otherwise", async () => {
      const t = await harness.createWorkspace({ engine: "shell" });
      const c = await harness.createWorkspace({ engine: "claude" });
      for (let i = 0; i < 3; i++) {
        await harness.sendMessage(c.id, `m${i}`);
        lastTurn().cb.onComplete("");
      }

      await expect(harness.readWorkspace(t.id, { screen: true })).resolves.toEqual({ screen: "tmux screen" });
      const read = await harness.readWorkspace(c.id, { screen: true, lastN: 2 });
      expect(read.messages?.map((m) => m.content)).toEqual(["m1", "m2"]);
      await expect(harness.readWorkspace("nope")).rejects.toThrow("Workspace not found");
    });

    it("markRead clears unread and attention flags", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      ws.unread = 3;
      ws.needsAttention = true;
      harness.markRead(ws.id);
      expect(ws).toMatchObject({ unread: 0, needsAttention: false });
      expect(() => harness.markRead("nope")).not.toThrow();
    });

    it("keeps emitting to other listeners when one throws", () => {
      const seen: string[] = [];
      harness.subscribe(() => {
        throw new Error("bad listener");
      });
      const unsubscribe = harness.subscribe((e) => seen.push(e.type));
      harness.notify("t", "b");
      unsubscribe();
      harness.notify("t", "b");
      expect(seen).toEqual(["toast"]);
    });
  });

  describe("ensureTerminalSession", () => {
    it("rejects chat workspaces", async () => {
      const ws = await harness.createWorkspace({ engine: "claude" });
      await expect(harness.ensureTerminalSession(ws)).rejects.toBeInstanceOf(ValidationError);
    });

    it("recreates a dead tmux session under its stable name", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: dir });
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
      events = [];

      await expect(harness.ensureTerminalSession(ws)).resolves.toEqual({ sessionName: ws.externalRef, created: true });
      expect(vi.mocked(harness.tmux.ensureSession).mock.calls[0][0]).toMatchObject({
        sessionName: ws.externalRef,
        cwd: dir,
        sessionEnv: expect.objectContaining({ JIDOKA_WORKSPACE: ws.id }),
      });
      expect(eventsOf("workspace_updated")).toHaveLength(1);
    });

    it("leaves a live tmux session alone without rebuilding its context file", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: dir });
      vi.mocked(harness.tmux.hasSession).mockResolvedValue(true);
      const writeSpy = vi.spyOn(ContextFiles.prototype, "write");
      events = [];

      await expect(harness.ensureTerminalSession(ws)).resolves.toEqual({ sessionName: ws.externalRef, created: false });
      expect(harness.tmux.ensureSession).not.toHaveBeenCalled();
      expect(writeSpy).not.toHaveBeenCalled();
      expect(eventsOf("workspace_updated")).toEqual([]);
    });

    it("rebuilds the context file only when the session is (re)created", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: dir });
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(true);
      const writeSpy = vi.spyOn(ContextFiles.prototype, "write");
      await harness.ensureTerminalSession(ws);
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(writeSpy.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(harness.tmux.ensureSession).mock.invocationCallOrder[0]
      );
    });

    it("falls back to home for a missing cwd", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", cwd: path.join(dir, "gone") });
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(false);
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      events = [];

      await expect(harness.ensureTerminalSession(ws)).resolves.toMatchObject({ created: false });
      expect(vi.mocked(harness.tmux.ensureSession).mock.calls[0][0].cwd).toBe(os.homedir());
      expect(String(errSpy.mock.calls[0][0])).toContain('"event":"cwd_unavailable"');
      expect(eventsOf("workspace_updated")).toEqual([]);
    });

    it("assigns a session name to a tmux workspace that never had one", async () => {
      const ws = await harness.createWorkspace({ engine: "shell" });
      delete ws.externalRef;
      vi.mocked(harness.tmux.ensureSession).mockResolvedValue(false);
      const { sessionName } = await harness.ensureTerminalSession(ws);
      expect(sessionName).toBe(`jd-${ws.id.slice(-6)}`);
      expect(ws.externalRef).toBe(sessionName);
    });

  });

  describe("team jobs", () => {
    it("adds team members with a unique memory file and default personality", async () => {
      const member = await harness.addTeamMember({ name: "Dév Bot!", role: "builder", engine: "agy" });
      expect(member.memoryPath).toBe(path.join(harness.store.memoryDir, `dev-bot-${member.id}.md`));
      await expect(fs.readFile(member.memoryPath, "utf8")).resolves.toContain("Role: builder");
      expect(member.personality).toEqual({ verbosity: 3, formality: 3, warmth: 3, directness: 4, humor: 2 });
      expect(eventsOf("team_updated").at(-1)?.team).toContain(member);

      const twin = await harness.addTeamMember({ name: "Dév Bot!", role: "other", engine: "agy" });
      expect(twin.memoryPath).not.toBe(member.memoryPath);
      await expect(fs.readFile(member.memoryPath, "utf8")).resolves.toContain("Role: builder");
    });

    it("names memory files by id alone for non-Latin names", async () => {
      const member = await harness.addTeamMember({ name: "リナ", role: "lead", engine: "claude" });
      expect(path.basename(member.memoryPath)).toBe(`${member.id}.md`);
    });

    it("runs todo → in_progress → review → done", async () => {
      const job = await harness.addJob({
        title: "Fix bug",
        instructions: "repro then fix",
        memberId: "member-lead",
        autoStart: false,
      });
      expect(job.status).toBe("todo");
      expect(chat().runTurn).not.toHaveBeenCalled();

      await harness.startJob(job.id);
      expect(job.status).toBe("in_progress");
      const ws = harness.findWorkspace(job.workspaceId!);
      expect(ws).toMatchObject({ memberId: "member-lead", jobId: job.id, backend: "chat", status: "working" });
      expect(lastTurn().prompt).toContain("Job: Fix bug");
      expect(lastTurn().opts.systemPrompt).toContain("You are team member Rina");
      expect(lastTurn().opts.systemPrompt).toContain("Jidoka Lead Memory");

      ws!.usage = { inputTokens: 10, outputTokens: 5, costUsd: 0.01 };
      lastTurn().cb.onComplete("Fixed it");
      expect(job).toMatchObject({ status: "review", resultSummary: "Fixed it", usage: ws!.usage });
      expect(eventsOf("toast").some((e) => e.toast.title === "Job ready for review: Fix bug")).toBe(true);

      await harness.reviewJob(job.id, "approve");
      expect(job.status).toBe("done");
      expect(eventsOf("jobs_updated").at(-1)?.jobs).toContain(job);
    });

    it.each([
      ["errors", (cb: ChatTurnCallbacks) => cb.onError("exit 2"), "Error: exit 2"],
      ["is interrupted", (cb: ChatTurnCallbacks) => cb.onInterrupted("partial"), "Interrupted before completion."],
    ])("fails the job when its turn %s, and allows a restart", async (_label, end, summary) => {
      const job = await harness.addJob({ title: "T", instructions: "I", memberId: "member-lead" });
      end(lastTurn().cb);
      expect(job).toMatchObject({ status: "failed", resultSummary: summary });
      expect(eventsOf("toast").some((e) => e.toast.title === "Job failed: T")).toBe(true);

      await harness.startJob(job.id);
      expect(job.status).toBe("in_progress");
      expect(job.resultSummary).toBeUndefined();
    });

    it("refuses to start a job that is already in progress", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", memberId: "member-lead" });
      await expect(harness.startJob(job.id)).rejects.toBeInstanceOf(ValidationError);
    });

    it("marks the job failed when its workspace cannot be created", async () => {
      const member = await harness.addTeamMember({ name: "Ops", role: "ops", engine: "agy" });
      const job = await harness.addJob({ title: "T", instructions: "I", memberId: member.id, autoStart: false });
      vi.spyOn(harness, "createWorkspace").mockRejectedValue(new Error("spawn EACCES"));
      await expect(harness.startJob(job.id)).rejects.toThrow("spawn EACCES");
      expect(job).toMatchObject({ status: "failed", resultSummary: "Could not start: spawn EACCES" });
    });

    it("send_back returns the job to in_progress and forwards trimmed feedback", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", memberId: "member-lead" });
      lastTurn().cb.onComplete("first try");
      expect(job.status).toBe("review");

      await harness.reviewJob(job.id, "send_back", "  add tests  ");
      expect(job).toMatchObject({ status: "in_progress", feedback: "add tests" });
      expect(lastTurn().prompt).toBe("Review feedback — please address and re-verify:\nadd tests");
      expect(lastTurn().workspace.id).toBe(job.workspaceId);
    });

    it("send_back requires feedback and a live workspace", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", memberId: "member-lead" });
      lastTurn().cb.onComplete("done");
      await expect(harness.reviewJob(job.id, "send_back")).rejects.toThrow("feedback is required");
      await expect(harness.reviewJob(job.id, "send_back", "   ")).rejects.toBeInstanceOf(ValidationError);

      await harness.removeWorkspace(job.workspaceId!);
      await expect(harness.reviewJob(job.id, "send_back", "fix")).rejects.toThrow(/no workspace/);
      expect(job.status).toBe("review");
    });

    it("leaves the job in review when the feedback cannot be delivered", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", memberId: "member-lead" });
      lastTurn().cb.onComplete("done");
      // Another turn is already running on the job's workspace.
      await harness.sendMessage(job.workspaceId!, "side question");
      await expect(harness.reviewJob(job.id, "send_back", "fix")).rejects.toBeInstanceOf(ChatBusyError);
      expect(job.status).toBe("review");
      expect(job.feedback).toBeUndefined();
    });

    it("does not re-review a job that is no longer in progress", async () => {
      const job = await harness.addJob({ title: "T", instructions: "I", memberId: "member-lead" });
      await harness.reviewJob(job.id, "approve");
      lastTurn().cb.onComplete("late result");
      expect(job.status).toBe("done");
    });

    it("rejects unknown members and jobs", async () => {
      await expect(
        harness.addJob({ title: "T", instructions: "I", memberId: "member-missing" })
      ).rejects.toThrow("Team member not found: member-missing");
      await expect(harness.startJob("job-missing")).rejects.toThrow("Job not found");
      await expect(harness.reviewJob("job-missing", "approve")).rejects.toThrow("Job not found");

      const job = await harness.addJob({ title: "T", instructions: "I", memberId: "member-lead", autoStart: false });
      job.memberId = "member-gone";
      await expect(harness.startJob(job.id)).rejects.toThrow("Team member not found: member-gone");
    });
  });

  describe("schedules", () => {
    const base = { name: "nightly", prompt: "summarize", engine: "claude" as const, cwd: "/tmp" };

    it("adds a valid schedule with a computed next run", () => {
      const sched = harness.addSchedule({ ...base, cron: "0 3 * * *" });
      expect(sched).toMatchObject({ enabled: true, cron: "0 3 * * *" });
      expect(sched.nextRunAt).toBeGreaterThan(Date.now());
      expect(harness.store.getState().schedules).toContain(sched);
      expect(eventsOf("schedules_updated")).toHaveLength(1);
    });

    it.each(["5- * * * *", "*/x * * * *", "61 * * * *", "0 0 30 2 *", "* * *"])(
      "rejects invalid cron %j without storing it",
      (cron) => {
        expect(() => harness.addSchedule({ ...base, cron })).toThrow(CronValidationError);
        expect(harness.store.getState().schedules).toEqual([]);
        expect(eventsOf("schedules_updated")).toEqual([]);
      }
    );

    it("accepts sparse schedules beyond the old 14-day window", () => {
      const sched = harness.addSchedule({ ...base, cron: "0 0 29 2 *" });
      expect(new Date(sched.nextRunAt!).getDate()).toBe(29);
      expect(new Date(sched.nextRunAt!).getMonth()).toBe(1);
    });

    it("toggles schedules and clears next run when disabled", () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      expect(harness.toggleSchedule(sched.id, false)).toMatchObject({ enabled: false, nextRunAt: undefined });
      expect(harness.toggleSchedule(sched.id, true)?.nextRunAt).toBeGreaterThan(0);
      expect(harness.toggleSchedule("sched-missing", true)).toBeUndefined();
    });

    it("removes schedules", () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      harness.removeSchedule(sched.id);
      expect(harness.store.getState().schedules).toEqual([]);
      expect(eventsOf("schedules_updated").at(-1)?.schedules).toEqual([]);
    });

    it("trigger sends to the target workspace when it exists", async () => {
      const ws = await harness.createWorkspace({ engine: "shell", name: "target" });
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *", targetWorkspaceId: ws.id });
      await harness.triggerSchedule(sched.id);
      expect(harness.tmux.sendText).toHaveBeenCalledWith(ws.externalRef, "[scheduled: nightly] summarize", true);
      expect(sched.lastStatus).toBe("running");
      expect(sched.runWorkspaceId).toBeUndefined();
      expect(sched.lastRunAt).toBeGreaterThan(0);
    });

    it("trigger creates a run workspace once and reuses it on later fires", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *", targetWorkspaceId: "ws-gone" });
      await harness.triggerSchedule(sched.id);
      const ws = harness.findWorkspace("cron:nightly");
      expect(ws).toMatchObject({ backend: "chat", cwd: "/tmp", status: "working" });
      expect(sched).toMatchObject({ lastStatus: "running", runWorkspaceId: ws!.id });
      expect(lastTurn().prompt).toBe("summarize");
      lastTurn().cb.onComplete("summary");
      expect(sched).toMatchObject({ lastStatus: "ok", lastOutput: "summary" });

      await harness.triggerSchedule(sched.id);
      expect(harness.store.getState().workspaces).toHaveLength(1);
      expect(lastTurn().workspace.id).toBe(ws!.id);
      expect(sched.lastStatus).toBe("running");
    });

    it("trigger refuses a fire that would overlap a still-running previous run", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      await harness.triggerSchedule(sched.id);
      await expect(harness.triggerSchedule(sched.id)).rejects.toThrow(ScheduleBusyError);
      expect(chat().runTurn).toHaveBeenCalledTimes(1);
      expect(sched.lastStatus).toBe("running");
    });

    it("refuses the second of two concurrent triggers without touching the live run", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      // Untargeted, so the first trigger awaits workspace creation before sending.
      const first = harness.triggerSchedule(sched.id);
      const second = harness.triggerSchedule(sched.id);
      await expect(second).rejects.toThrow(ScheduleBusyError);
      await first;
      expect(chat().runTurn).toHaveBeenCalledTimes(1);
      expect(sched).toMatchObject({ lastStatus: "running", lastError: undefined });
      lastTurn().cb.onComplete("done");
      expect(sched).toMatchObject({ lastStatus: "ok", lastOutput: "done" });
    });

    it("advances nextRunAt when an overlapping fire is skipped", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      await harness.triggerSchedule(sched.id);
      sched.nextRunAt = 1;
      const emitted = eventsOf("schedules_updated").length;
      await expect(harness.triggerSchedule(sched.id)).rejects.toThrow(ScheduleBusyError);
      expect(sched.nextRunAt).toBeGreaterThan(Date.now());
      expect(eventsOf("schedules_updated").length).toBe(emitted + 1);
    });

    it("deleting a schedule cancels its in-flight run without reporting it", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      await harness.triggerSchedule(sched.id);
      const runs = (harness as unknown as { scheduleRuns: { isActive(id: string): boolean } }).scheduleRuns;
      expect(runs.isActive(sched.id)).toBe(true);
      harness.removeSchedule(sched.id);
      expect(runs.isActive(sched.id)).toBe(false);
      lastTurn().cb.onComplete("late");
      expect(sched.lastStatus).toBe("running");
      expect(sched).not.toHaveProperty("lastOutput");
    });

    it("records a busy target workspace as a failed run", async () => {
      const ws = await harness.createWorkspace({ engine: "claude", name: "busy" });
      await harness.sendMessage(ws.id, "user turn");
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *", targetWorkspaceId: ws.id });
      await harness.triggerSchedule(sched.id);
      expect(sched).toMatchObject({ lastStatus: "error", lastError: expect.stringMatching(/already running a turn/) });
    });

    it("trigger creates a fresh run workspace when the previous one was removed", async () => {
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *" });
      await harness.triggerSchedule(sched.id);
      const first = sched.runWorkspaceId!;
      await harness.removeWorkspace(first);
      expect(sched).toMatchObject({ lastStatus: "error", lastError: expect.stringMatching(/removed/) });
      await harness.triggerSchedule(sched.id);
      expect(sched.runWorkspaceId).toBeDefined();
      expect(sched.runWorkspaceId).not.toBe(first);
    });

    it("trigger records failures on the schedule", async () => {
      const ws = await harness.createWorkspace({ engine: "shell" });
      vi.mocked(harness.tmux.sendText).mockRejectedValue(new Error("pane gone"));
      const sched = harness.addSchedule({ ...base, cron: "*/5 * * * *", targetWorkspaceId: ws.id });
      await harness.triggerSchedule(sched.id);
      expect(sched).toMatchObject({ lastStatus: "error", lastOutput: "pane gone" });
    });

    it("trigger rejects unknown schedules", async () => {
      await expect(harness.triggerSchedule("sched-missing")).rejects.toThrow("Schedule not found");
    });

    describe("run completion, delivery, pause/resume and run-now", () => {
      const SLACK_URL = "https://hooks.slack.example.com/services/T0/B0/secretpath";
      let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
      const slackBodies = (): string[] =>
        fetchMock.mock.calls.map((c) => (JSON.parse(c[1]?.body as string) as { text: string }).text);

      beforeEach(() => {
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        vi.stubEnv("JIDOKA_SLACK_WEBHOOK_URL", SLACK_URL);
        fetchMock = vi.fn<typeof fetch>(async () => new Response("ok", { status: 200 }));
        vi.stubGlobal("fetch", fetchMock);
      });

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it("delivers the final chat reply when the run completes", async () => {
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *", deliver: ["slack"] });
        await harness.triggerSchedule(sched.id);
        expect(fetchMock).not.toHaveBeenCalled();
        lastTurn().cb.onComplete("All green.");
        expect(sched).toMatchObject({ lastStatus: "ok", lastOutput: "All green.", lastError: undefined });
        expect(sched.lastFinishedAt).toBeGreaterThan(0);
        await vi.waitFor(() => expect(sched.lastDelivery).toBeDefined());
        expect(sched.lastDelivery).toMatchObject({ delivered: ["slack"], failed: [] });
        expect(fetchMock).toHaveBeenCalledWith(SLACK_URL, expect.anything());
        expect(slackBodies()).toEqual(["nightly — succeeded\nAll green."]);
      });

      it("delivers chat errors as failures and respects notifyOn", async () => {
        const onFailure = harness.addSchedule({ ...base, name: "f", cron: "0 3 * * *", deliver: ["slack"], notifyOn: "failure" });
        await harness.triggerSchedule(onFailure.id);
        lastTurn().cb.onComplete("fine");
        await harness.triggerSchedule(onFailure.id);
        lastTurn().cb.onError("model overloaded");
        expect(onFailure).toMatchObject({ lastStatus: "error", lastError: "Error: model overloaded" });
        await vi.waitFor(() => expect(onFailure.lastDelivery).toBeDefined());
        expect(slackBodies()).toEqual(["f — failed\nError: model overloaded"]);
      });

      it("delivers the tmux screen tail once the workspace leaves working", async () => {
        const ws = await harness.createWorkspace({ engine: "shell", name: "term" });
        vi.mocked(harness.tmux.captureScreen).mockResolvedValue("$ make test\nok 12 tests\n");
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *", targetWorkspaceId: ws.id, deliver: ["slack"] });
        await harness.triggerSchedule(sched.id);
        expect(ws.status).toBe("working");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(sched.lastStatus).toBe("running");
        ws.status = "idle";
        await vi.advanceTimersByTimeAsync(5_000);
        expect(sched).toMatchObject({ lastStatus: "ok", lastOutput: "$ make test\nok 12 tests" });
        await vi.waitFor(() => expect(slackBodies()).toEqual(["nightly — succeeded\n$ make test\nok 12 tests"]));
      });

      it("delivers dispatch failures", async () => {
        const ws = await harness.createWorkspace({ engine: "shell" });
        vi.mocked(harness.tmux.sendText).mockRejectedValue(new Error("pane gone"));
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *", targetWorkspaceId: ws.id, deliver: ["slack"] });
        await harness.triggerSchedule(sched.id);
        await vi.waitFor(() => expect(slackBodies()).toEqual(["nightly — failed\npane gone"]));
      });

      it("records delivery failures without affecting the run status", async () => {
        fetchMock.mockResolvedValue(new Response("no_service", { status: 404 }));
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *", deliver: ["slack", "ghost"] });
        await harness.triggerSchedule(sched.id);
        lastTurn().cb.onComplete("ok");
        await vi.waitFor(() => expect(sched.lastDelivery).toBeDefined());
        expect(sched.lastStatus).toBe("ok");
        expect(sched.lastDelivery?.failed).toEqual([
          { channel: "slack", error: "HTTP 404: no_service" },
          { channel: "ghost", error: "channel not configured" },
        ]);
      });

      it("pauses and resumes by id or name; run-now works while paused without scheduling", async () => {
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *" });
        expect(harness.toggleSchedule("NIGHTLY", false)).toMatchObject({ enabled: false, nextRunAt: undefined });
        const ran = await harness.triggerSchedule("nightly");
        expect(ran).toBe(sched);
        expect(sched).toMatchObject({ enabled: false, nextRunAt: undefined, lastStatus: "running" });
        lastTurn().cb.onComplete("done");
        expect(harness.toggleSchedule(sched.id, true)?.nextRunAt).toBeGreaterThan(Date.now());
      });

      it("paused schedules are not fired by the scheduler", async () => {
        await harness.init();
        const sched = harness.addSchedule({ ...base, cron: "* * * * *" });
        harness.toggleSchedule(sched.id, false);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(sched.lastRunAt).toBeUndefined();
        expect(chat().runTurn).not.toHaveBeenCalled();
      });

      it("updates delivery settings and never persists channel secrets", async () => {
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *" });
        expect(harness.updateSchedule(sched.id, { deliver: ["slack"], notifyOn: "failure" })).toMatchObject({
          deliver: ["slack"],
          notifyOn: "failure",
        });
        expect(harness.updateSchedule(sched.id, { deliver: [] })?.deliver).toBeUndefined();
        expect(harness.updateSchedule("sched-missing", {})).toBeUndefined();
        await harness.store.flush();
        const persisted = await fs.readFile(path.join(dir, "state.json"), "utf8");
        expect(persisted).not.toContain("secretpath");
        expect(persisted).not.toContain("hooks.slack");
      });

      it("marks runs interrupted by a restart as failed", async () => {
        const sched = harness.addSchedule({ ...base, cron: "0 3 * * *" });
        await harness.triggerSchedule(sched.id);
        await restart();
        await harness.init();
        expect(harness.findSchedule(sched.id)).toMatchObject({ lastStatus: "error", lastError: expect.stringMatching(/restarted/) });
      });
    });

    it("fires due schedules from the running scheduler", async () => {
      await harness.init();
      const sched = harness.addSchedule({ ...base, cron: "* * * * *" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sched.lastStatus).toBe("running");
      expect(harness.findWorkspace("cron:nightly")).toBeDefined();
    });
  });
});
