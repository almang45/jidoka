import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@nakhoda/shared";
import { ApprovalBroker, approvalKey, approvalTimeoutMs } from "../src/agentStatus/approvals.js";
import crypto from "node:crypto";
import {
  type AgentStatusDeps,
  AgentStatusService,
  HOOK_STALE_MS,
  SCREEN_QUIET_MS,
} from "../src/agentStatus/statusService.js";
import { ValidationError } from "../src/runtime/engines.js";

const TIMEOUT_MS = 10_000;

const sha256 = (text: string): string => crypto.createHash("sha256").update(text, "utf8").digest("hex");
/** A Bash PermissionRequest payload as the CLI sends it: display command plus the hash of the full one. */
const bash = (command: string, fullCommand = command) => ({
  tool_name: "Bash",
  tool_input: { command },
  command_sha256: sha256(fullCommand),
});

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-0000aaaa",
    name: "agent",
    engine: "claude",
    backend: "tmux",
    cwd: "/tmp",
    status: "idle",
    activity: "tmux · claude",
    unread: 0,
    needsAttention: false,
    externalRef: "jd-00aaaa",
    createdAt: 0,
    updatedAt: 0,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages: [],
    ...overrides,
  };
}

describe("AgentStatusService", () => {
  let workspaces: Workspace[];
  let publish: ReturnType<typeof vi.fn<AgentStatusDeps["publish"]>>;
  let notify: ReturnType<typeof vi.fn<AgentStatusDeps["notify"]>>;
  let service: AgentStatusService;
  let ws: Workspace;

  const hook = (event: string, payload: Record<string, unknown> = {}, signal?: AbortSignal) =>
    service.handleHook({ workspace: ws.id, event, payload: { hook_event_name: event, session_id: "s1", ...payload } }, signal);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    ws = workspace();
    workspaces = [ws];
    publish = vi.fn<AgentStatusDeps["publish"]>();
    notify = vi.fn<AgentStatusDeps["notify"]>();
    service = new AgentStatusService(
      { findWorkspace: (id) => workspaces.find((w) => w.id === id), publish, notify },
      new ApprovalBroker(TIMEOUT_MS)
    );
    service.setViewerProbe(() => true);
  });

  afterEach(() => {
    service.stop();
    vi.useRealTimers();
  });

  describe("hooks", () => {
    it("rejects hooks for unknown workspaces, even by name", async () => {
      await expect(
        service.handleHook({ workspace: "ws-ffffffff", event: "Stop", payload: {} })
      ).rejects.toThrow(ValidationError);
      expect(publish).not.toHaveBeenCalled();
    });

    it("maps events to status, records the source and notifies once per transition", async () => {
      await hook("UserPromptSubmit");
      await hook("PreToolUse", { tool_name: "Bash" });
      await hook("PostToolUse", { tool_name: "Bash" });
      expect(ws).toMatchObject({ status: "working", activity: "Used Bash" });
      expect(notify).not.toHaveBeenCalled();

      await hook("Notification", { notification_type: "permission_prompt", message: "Claude needs permission" });
      await hook("Notification", { notification_type: "permission_prompt" });
      expect(ws).toMatchObject({ status: "blocked", needsAttention: true });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenLastCalledWith("agent needs you", "Claude needs permission", "warning", ws.id);

      await hook("PreToolUse", { tool_name: "Bash" });
      expect(ws.needsAttention).toBe(false);
      await hook("Stop");
      await hook("Stop");
      expect(ws).toMatchObject({ status: "done", unread: 1 });
      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify).toHaveBeenLastCalledWith("agent finished", "Turn finished", "success", ws.id);
      expect(ws.statusSource).toMatchObject({ kind: "hook", event: "Stop" });
      expect(service.usesHooks(ws)).toBe(true);
    });

    it("leaves chat completion notifications to the chat runner", async () => {
      ws.backend = "chat";
      ws.status = "working";
      await hook("Stop");
      expect(ws.status).toBe("done");
      expect(notify).not.toHaveBeenCalled();
    });

    it("keeps status and source for informational events", async () => {
      await hook("Stop");
      const source = ws.statusSource;
      await hook("Notification", { notification_type: "auth_success" });
      expect(ws.statusSource).toBe(source);
    });
  });

  describe("permission approvals", () => {
    it("allows when the web UI allows, then returns to working", async () => {
      const reply = hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls\u001b[2J" } });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      const [pending] = ws.pendingApprovals!;
      expect(pending).toMatchObject({ toolName: "Bash", inputSummary: "ls[2J" });
      expect(ws.status).toBe("blocked");
      expect(notify).toHaveBeenCalledTimes(1);

      expect(service.decide(ws.id, pending.id, "allow")).toBe(true);
      await expect(reply).resolves.toEqual({ decision: { behavior: "allow" } });
      expect(ws).toMatchObject({ status: "working", pendingApprovals: undefined });
      expect(service.decide(ws.id, pending.id, "allow")).toBe(false);
    });

    it("denies with a message", async () => {
      const reply = hook("PermissionRequest", { tool_name: "Write", tool_input: { file_path: "/etc/hosts" } });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "deny");
      const result = await reply;
      expect(result.decision).toMatchObject({ behavior: "deny" });
      expect(ws.statusSource).toMatchObject({ kind: "hook", detail: "decision: deny" });
    });

    it("times out to no decision (Claude asks in the terminal), never auto-allowing", async () => {
      const reply = hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "make" } });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
      await expect(reply).resolves.toEqual({});
      expect(ws).toMatchObject({ status: "blocked", pendingApprovals: undefined });
      expect(ws.activity).toMatch(/timed out/);
      // Still blocked: no second "needs you" notification for the same episode.
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it("cancels when the hook process disconnects", async () => {
      const ac = new AbortController();
      const reply = hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "make" } }, ac.signal);
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      ac.abort();
      await expect(reply).resolves.toEqual({});
      expect(ws.pendingApprovals).toBeUndefined();
    });

    it("remembers always-allow for the same command in the same session only", async () => {
      const first = hook("PermissionRequest", bash("pnpm test"));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "always");
      await first;

      await expect(hook("PermissionRequest", bash("pnpm test"))).resolves.toEqual({
        decision: { behavior: "allow" },
      });

      // A different command still asks.
      const other = hook("PermissionRequest", bash("rm -rf /"));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "deny");
      await other;

      // A new Claude session starts with nothing allowed.
      const nextSession = service.handleHook({
        workspace: ws.id,
        event: "PermissionRequest",
        payload: { session_id: "s2", ...bash("pnpm test") },
      });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "allow");
      await nextSession;
    });

    it("keys always-allow on the full command, not its trimmed display prefix", async () => {
      const prefix = "x".repeat(4000);
      const first = hook("PermissionRequest", bash(`${prefix}…`, `${prefix} && echo safe`));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "always");
      await first;

      // Same display text, different full command: must ask again.
      const other = hook("PermissionRequest", bash(`${prefix}…`, `${prefix} && rm -rf ~`));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "deny");
      await expect(other).resolves.toMatchObject({ decision: { behavior: "deny" } });
    });

    it("never remembers always-allow for a Bash command without its hash", async () => {
      const payload = { tool_name: "Bash", tool_input: { command: "pnpm test" } };
      const first = hook("PermissionRequest", payload);
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "always");
      await expect(first).resolves.toEqual({ decision: { behavior: "allow" } });

      const again = hook("PermissionRequest", payload);
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      service.decide(ws.id, ws.pendingApprovals![0].id, "deny");
      await again;
    });

    it("stays blocked on the next request while other approvals are pending", async () => {
      const first = hook("PermissionRequest", bash("make"));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      const second = hook("PermissionRequest", { tool_name: "Write", tool_input: { file_path: "/tmp/x" } });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(2));
      const [a, b] = ws.pendingApprovals!;

      service.decide(ws.id, a.id, "allow");
      await first;
      expect(ws).toMatchObject({ status: "blocked", activity: "Needs approval: Write", needsAttention: true });
      expect(ws.pendingApprovals).toHaveLength(1);

      service.decide(ws.id, b.id, "allow");
      await second;
      expect(ws).toMatchObject({ status: "working", needsAttention: false, pendingApprovals: undefined });
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it("skips the long-poll when no web UI is connected", async () => {
      service.setViewerProbe(() => false);
      await expect(hook("PermissionRequest", { tool_name: "Bash" })).resolves.toEqual({});
      expect(ws.status).toBe("blocked");
      expect(ws.pendingApprovals).toBeUndefined();
    });

    it("validates decisions", () => {
      expect(() => service.decide(ws.id, "ap-1", "yolo")).toThrow(ValidationError);
      expect(service.decide(ws.id, "ap-unknown", "allow")).toBe(false);
    });

    it("cancels pending approvals when the workspace is forgotten", async () => {
      const reply = hook("PermissionRequest", { tool_name: "Bash" });
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      workspaces = [];
      service.forget(ws.id);
      await expect(reply).resolves.toEqual({});
    });
  });

  describe("screen rules", () => {
    const capture = vi.fn(async (_name: string) => "");

    it("judges quiet tmux panes once per burst of output", async () => {
      ws.engine = "shell";
      ws.status = "working";
      const now = Date.now();
      const sessions = [{ name: "jd-00aaaa", windows: 1, attached: false, activity: now - SCREEN_QUIET_MS, cwd: "", currentCommand: "zsh" }];
      capture.mockResolvedValue("~ $");

      await service.pollScreens(workspaces, sessions, capture, now);
      expect(ws).toMatchObject({ status: "idle", statusSource: { kind: "screen", rule: "shell:prompt" } });
      await service.pollScreens(workspaces, sessions, capture, now + 5000);
      expect(capture).toHaveBeenCalledTimes(1);
    });

    it("waits for output to go quiet", async () => {
      ws.engine = "agy";
      const now = Date.now();
      await service.pollScreens(
        workspaces,
        [{ name: "jd-00aaaa", windows: 1, attached: false, activity: now - 100, cwd: "", currentCommand: "agy" }],
        capture,
        now
      );
      expect(capture).not.toHaveBeenCalled();
    });

    it("marks a finished agent turn done but never turns a fresh pane done", async () => {
      ws.engine = "agy";
      const now = Date.now();
      const session = (activity: number) => [{ name: "jd-00aaaa", windows: 1, attached: false, activity, cwd: "", currentCommand: "agy" }];
      capture.mockResolvedValue("All done");
      await service.pollScreens(workspaces, session(now - 3000), capture, now);
      expect(ws.status).toBe("idle");

      ws.status = "working";
      await service.pollScreens(workspaces, session(now - 2500), capture, now);
      expect(ws.status).toBe("done");
      expect(notify).toHaveBeenCalledWith("agent finished", expect.any(String), "success", ws.id);
    });

    it("replaces the blocked activity when the screen leaves blocked", async () => {
      ws.engine = "shell";
      ws.status = "blocked";
      ws.activity = "Needs you: Confirmation prompt";
      ws.needsAttention = true;
      const now = Date.now();
      capture.mockResolvedValue("~ $");
      await service.pollScreens(
        workspaces,
        [{ name: "jd-00aaaa", windows: 1, attached: false, activity: now - 3000, cwd: "", currentCommand: "zsh" }],
        capture,
        now
      );
      expect(ws).toMatchObject({ status: "idle", activity: "Waiting for input", needsAttention: false });
    });

    it("re-judges a hook pane only after a long quiet spell while working", async () => {
      await hook("PreToolUse", { tool_name: "Bash" });
      const session = (activity: number) => [
        { name: "jd-00aaaa", windows: 1, attached: false, activity, cwd: "", currentCommand: "claude" },
      ];
      capture.mockClear();
      capture.mockResolvedValue("All done");

      // Quiet, but not for long: hooks stay in charge.
      const t0 = Date.now();
      await service.pollScreens(workspaces, session(t0 - 3000), capture, t0);
      expect(capture).not.toHaveBeenCalled();

      // Pane output is old but the last hook is recent: still hooks.
      await service.pollScreens(workspaces, session(t0 - HOOK_STALE_MS), capture, t0 + 1000);
      expect(capture).not.toHaveBeenCalled();

      // No hook and no output for HOOK_STALE_MS: the missed Stop is corrected from the screen.
      const later = t0 + HOOK_STALE_MS;
      await service.pollScreens(workspaces, session(t0), capture, later);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(ws).toMatchObject({ status: "done", statusSource: { kind: "screen" } });
      expect(service.usesHooks(ws)).toBe(true);

      // Hooks resume control as soon as one arrives.
      await hook("UserPromptSubmit");
      expect(ws).toMatchObject({ status: "working", statusSource: { kind: "hook" } });
    });

    it("keeps the hook source when a stale pane's screen agrees, and waits on web approvals", async () => {
      await hook("PreToolUse", { tool_name: "Bash" });
      const t0 = Date.now();
      const sessions = [{ name: "jd-00aaaa", windows: 1, attached: false, activity: t0, cwd: "", currentCommand: "claude" }];
      capture.mockClear();
      capture.mockResolvedValue("✻ Thinking… (esc to interrupt)");
      await service.pollScreens(workspaces, sessions, capture, t0 + HOOK_STALE_MS);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(ws.statusSource).toMatchObject({ kind: "hook", event: "PreToolUse" });

      const reply = hook("PermissionRequest", bash("make"));
      await vi.waitFor(() => expect(ws.pendingApprovals).toHaveLength(1));
      capture.mockClear();
      const late = Date.now() + 2 * HOOK_STALE_MS;
      await service.pollScreens(workspaces, [{ ...sessions[0], activity: late - HOOK_STALE_MS }], capture, late);
      expect(capture).not.toHaveBeenCalled();
      service.decide(ws.id, ws.pendingApprovals![0].id, "deny");
      await reply;
    });

    it("skips Claude panes once hooks report, and survives capture failures", async () => {
      const now = Date.now();
      const sessions = [{ name: "jd-00aaaa", windows: 1, attached: false, activity: now - 3000, cwd: "", currentCommand: "claude" }];
      capture.mockRejectedValueOnce(new Error("tmux gone"));
      await service.pollScreens(workspaces, sessions, capture, now);
      expect(publish).not.toHaveBeenCalled();

      await hook("Stop");
      capture.mockClear();
      await service.pollScreens(workspaces, sessions, capture, now + 1);
      expect(capture).not.toHaveBeenCalled();
    });
  });

  it("clears attention when the runtime moves a blocked workspace on", async () => {
    await hook("Notification", { notification_type: "permission_prompt" });
    expect(ws.needsAttention).toBe(true);
    publish.mockClear();
    service.runtimeTransition(ws, { status: "idle", activity: "Interrupted" }, "interrupted by user");
    expect(ws).toMatchObject({ status: "idle", needsAttention: false, statusSource: { kind: "runtime" } });
    // The runtime caller broadcasts itself.
    expect(publish).not.toHaveBeenCalled();
  });

  it("explains the current status", async () => {
    expect(service.explain(ws)).toMatchObject({ status: "idle", source: null, hooksEnabled: false, pendingApprovals: [] });
    await hook("PreToolUse", { tool_name: "Grep" });
    expect(service.explain(ws)).toMatchObject({
      status: "working",
      source: { kind: "hook", event: "PreToolUse", detail: "Grep" },
      hooksEnabled: true,
    });
  });
});

describe("approval helpers", () => {
  it("scopes always-allow keys to the hash of the full Bash command", () => {
    expect(approvalKey("Bash", { command: "ls" }, sha256("ls"))).not.toBe(approvalKey("Bash", { command: "ls" }, sha256("rm")));
    expect(approvalKey("Bash", { command: "ls" })).toBeNull();
    expect(approvalKey("Bash", undefined, sha256("ls"))).toBeNull();
    expect(approvalKey("Edit", { file_path: "/a" })).toBe(approvalKey("Edit", { file_path: "/b" }));
  });

  it("never matches or remembers a null key", () => {
    const broker = new ApprovalBroker(1000);
    broker.rememberAlwaysAllow("ws-1", "s1", null);
    expect(broker.isAlwaysAllowed("ws-1", "s1", null)).toBe(false);
  });

  it("bounds the configured approval timeout", () => {
    vi.stubEnv("NAKHODA_APPROVAL_TIMEOUT_SEC", "30");
    expect(approvalTimeoutMs()).toBe(30_000);
    vi.stubEnv("NAKHODA_APPROVAL_TIMEOUT_SEC", "100000");
    expect(approvalTimeoutMs()).toBe(60_000);
  });

  it("refuses more than the per-workspace pending cap", () => {
    const broker = new ApprovalBroker(1000);
    const made = Array.from({ length: 9 }, () => broker.request("ws-1", { toolName: "Bash", inputSummary: "" }));
    expect(made.filter(Boolean)).toHaveLength(8);
    broker.cancelAll();
  });
});
