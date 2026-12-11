import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

const { startServer } = await import("../src/server.js");

type Server = Awaited<ReturnType<typeof startServer>>;

/** Sends one control-socket command and resolves with the first reply line. */
function socketCommand(socketPath: string, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let buf = "";
    conn.on("error", reject);
    conn.on("connect", () => conn.write(`${JSON.stringify(payload)}\n`));
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        conn.end();
        resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      }
    });
  });
}

describe("startup next to a 0.2 daemon", () => {
  it("refuses to start while a Jidoka 0.2 daemon owns the same data", async () => {
    vi.stubEnv("NAKHODA_TOKEN", "");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-old-"));
    const old = net.createServer();
    await new Promise<void>((resolve) => old.listen(path.join(dir, "jidoka.sock"), resolve));
    try {
      await expect(startServer({ host: "127.0.0.1", port: 0, dataDir: dir })).rejects.toThrow(/Jidoka 0.2 is still running/);
      await expect(fs.stat(path.join(dir, "state.json"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await new Promise<void>((resolve) => old.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("server error mapping", () => {
  let dir: string;
  let server: Server;
  let baseUrl: string;

  const api = (pathname: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: {
        authorization: `Bearer ${server.harness.store.getToken()}`,
        "content-type": "application/json",
        ...init.headers,
      },
    });

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_TOKEN", "");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-srv-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("CORS preflight from an allowed origin permits PUT (memory and template saves)", async () => {
    const res = await fetch(`${baseUrl}/api/memory/MEMORY`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "PUT",
        "access-control-request-headers": "authorization, content-type",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    const methods = (res.headers.get("access-control-allow-methods") ?? "").split(",").map((m) => m.trim());
    expect(methods).toContain("PUT");
  });

  it.each([
    ["5- * * * *", /minute field has invalid value "5-"/],
    ["0 0 30 2 *", /never fires/],
  ])("POST /api/schedules answers 400 for cron %j", async (cron, message) => {
    const res = await api("/api/schedules", {
      method: "POST",
      body: JSON.stringify({ name: "bad", cron, prompt: "p" }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(message);
    expect(server.harness.store.getState().schedules).toEqual([]);
  });

  it("POST /api/schedules answers 201 for a valid cron", async () => {
    const res = await api("/api/schedules", {
      method: "POST",
      body: JSON.stringify({ name: "ok", cron: "0 9 * * mon-fri", prompt: "p" }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ cron: "0 9 * * mon-fri", enabled: true });
  });

  it("toggling a stored schedule with a legacy invalid cron answers 400, not 500", async () => {
    server.harness.store.getState().schedules.push({
      id: "sched-legacy",
      name: "legacy",
      cron: "*/x * * * *",
      prompt: "p",
      engine: "claude",
      cwd: dir,
      enabled: false,
    });
    const res = await api("/api/schedules/sched-legacy/toggle", {
      method: "POST",
      body: JSON.stringify({ enabled: true }),
    });
    expect(res.status).toBe(400);
  });

  it("control socket returns validation failures as a clean { ok: false, error }", async () => {
    const reply = await socketCommand(server.harness.store.socketPath, {
      cmd: "new",
      args: { engine: "not-an-engine" },
    });
    expect(reply).toEqual({ ok: false, error: expect.stringMatching(/engine/) });
  });

  it("control socket creates children, reports, and cleans up a wait when the client disconnects", async () => {
    const sock = server.harness.store.socketPath;
    const parent = await socketCommand(sock, { cmd: "new", args: { engine: "claude", backend: "tmux", name: "boss" } });
    const parentId = (parent.data as { id: string }).id;
    const child = await socketCommand(sock, {
      cmd: "new",
      args: { engine: "shell", name: "kid", parent: "boss", notify: false, outliveParent: true },
    });
    expect(child.data).toMatchObject({ parentId, notifyParent: false, outliveParent: true });

    const orphanReport = await socketCommand(sock, { cmd: "report", args: { message: "hi" } });
    expect(orphanReport.ok).toBe(false);
    expect(String(orphanReport.error)).toMatch(/NAKHODA_WORKSPACE/);
    await expect(
      socketCommand(sock, { cmd: "report", args: { message: "hi", fromWorkspace: "kid" } })
    ).resolves.toEqual({ ok: true, data: { parentId, queued: false } });
    const badWait = await socketCommand(sock, { cmd: "wait", args: { children: "some", target: "boss" } });
    expect(badWait.ok).toBe(false);
    expect(String(badWait.error)).toMatch(/any, all/);

    const conn = net.createConnection(sock);
    await new Promise<void>((resolve) => conn.once("connect", resolve));
    conn.write(`${JSON.stringify({ cmd: "wait", args: { children: "all", fromWorkspace: parentId } })}\n`);
    await vi.waitFor(() => expect(server.harness.hierarchy.pendingWaiterCount()).toBe(1));
    conn.destroy();
    await vi.waitFor(() => expect(server.harness.hierarchy.pendingWaiterCount()).toBe(0));
  });

  describe("schedule delivery endpoints", () => {
    let receiver: http.Server;
    let receiverUrl: string;
    let received: Array<{ path: string; body: string }>;
    let replyStatus: number;

    beforeEach(async () => {
      received = [];
      replyStatus = 200;
      receiver = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c: Buffer) => (body += c.toString("utf8")));
        req.on("end", () => {
          received.push({ path: req.url ?? "", body });
          res.writeHead(replyStatus).end(replyStatus === 200 ? "ok" : "rejected");
        });
      });
      await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
      receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook-secret-path`;
      vi.stubEnv("NAKHODA_WEBHOOK_URL", receiverUrl);
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
    });

    const schedule = async (extra: Record<string, unknown> = {}): Promise<{ id: string }> => {
      const res = await api("/api/schedules", {
        method: "POST",
        body: JSON.stringify({ name: "nightly", cron: "0 3 * * *", prompt: "p", ...extra }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { id: string };
    };

    it("GET /api/channels returns masked channels only", async () => {
      const res = await api("/api/channels?reload=1");
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({
        channels: [{ id: "webhook", type: "webhook", source: "env", target: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/••••$/) }],
        errors: [],
      });
      expect(text).not.toContain("hook-secret-path");
    });

    it("POST /api/channels/:id/test sends, maps failures to 502 and unknown ids to 400", async () => {
      expect((await api("/api/channels/webhook/test", { method: "POST" })).status).toBe(200);
      expect(JSON.parse(received[0].body)).toMatchObject({ status: "ok", text: expect.stringMatching(/Nakhoda test/) });

      replyStatus = 400;
      const failed = await api("/api/channels/webhook/test", { method: "POST" });
      expect(failed.status).toBe(502);
      expect(((await failed.json()) as { error: string }).error).toBe("Test delivery failed: HTTP 400: rejected");

      expect((await api("/api/channels/nope/test", { method: "POST" })).status).toBe(400);
    });

    it("POST /api/schedules validates deliver and notifyOn", async () => {
      const bad = await api("/api/schedules", {
        method: "POST",
        body: JSON.stringify({ name: "n", cron: "0 3 * * *", prompt: "p", deliver: ["Not Valid"] }),
      });
      expect(bad.status).toBe(400);
      const badNotify = await api("/api/schedules", {
        method: "POST",
        body: JSON.stringify({ name: "n", cron: "0 3 * * *", prompt: "p", notifyOn: "sometimes" }),
      });
      expect(badNotify.status).toBe(400);
      const created = await schedule({ deliver: ["webhook"], notifyOn: "failure" });
      expect(server.harness.findSchedule(created.id)).toMatchObject({ deliver: ["webhook"], notifyOn: "failure" });
    });

    it("PATCH edits prompt, cron and engine and answers 400 without applying invalid fields", async () => {
      const { id } = await schedule({ deliver: ["webhook"] });
      const ok = await api(`/api/schedules/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ name: "renamed", prompt: "new prompt", cron: "*/10 * * * *", engine: "agy" }),
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({
        name: "renamed",
        prompt: "new prompt",
        cron: "*/10 * * * *",
        engine: "agy",
        deliver: ["webhook"],
      });

      for (const body of [{ cron: "*/x * * * *" }, { engine: "gpt" }, { name: "" }, { enabled: false }]) {
        const res = await api(`/api/schedules/${id}`, {
          method: "PATCH",
          body: JSON.stringify({ prompt: "must not stick", ...body }),
        });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBeTruthy();
      }
      expect(server.harness.findSchedule(id)).toMatchObject({ prompt: "new prompt", cron: "*/10 * * * *" });
      expect((await api("/api/schedules/sched-nope", { method: "PATCH", body: "{}" })).status).toBe(404);
    });

    it("PATCH updates delivery settings", async () => {
      const { id } = await schedule();
      const res = await api(`/api/schedules/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ deliver: ["webhook"], notifyOn: "always" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ deliver: ["webhook"], notifyOn: "always" });
    });

    it("pause / resume / run answer 404 for unknown schedules and 409 for overlapping runs", async () => {
      for (const action of ["pause", "resume", "run", "toggle"]) {
        expect((await api(`/api/schedules/sched-nope/${action}`, { method: "POST" })).status).toBe(404);
      }
      const { id } = await schedule();
      expect(await (await api(`/api/schedules/${id}/pause`, { method: "POST" })).json()).toMatchObject({ enabled: false });
      const run = await api(`/api/schedules/${id}/run`, { method: "POST" });
      expect(run.status).toBe(200);
      expect(await run.json()).toMatchObject({ lastStatus: "running", enabled: false });
      const overlap = await api(`/api/schedules/${id}/run`, { method: "POST" });
      expect(overlap.status).toBe(409);
      expect(await overlap.json()).toMatchObject({ code: "schedule_busy" });
      expect(await (await api(`/api/schedules/${id}/resume`, { method: "POST" })).json()).toMatchObject({ enabled: true });
    });

    it("control socket lists, pauses, resumes and runs schedules", async () => {
      const { id } = await schedule();
      const sock = server.harness.store.socketPath;
      expect(await socketCommand(sock, { cmd: "schedule.list", args: {} })).toMatchObject({
        ok: true,
        data: [expect.objectContaining({ id })],
      });
      expect(await socketCommand(sock, { cmd: "schedule.pause", args: { target: "nightly" } })).toMatchObject({
        ok: true,
        data: { enabled: false },
      });
      expect(await socketCommand(sock, { cmd: "schedule.resume", args: { target: id } })).toMatchObject({
        ok: true,
        data: { enabled: true },
      });
      expect(await socketCommand(sock, { cmd: "schedule.run", args: { target: id } })).toMatchObject({
        ok: true,
        data: { lastStatus: "running" },
      });
      expect(await socketCommand(sock, { cmd: "schedule.pause", args: { target: "ghost" } })).toEqual({
        ok: false,
        error: "Schedule not found: ghost",
      });
    });
  });

  it("close() flushes state even with a debounced save pending", async () => {
    server.harness.store.getState().schedules.push({
      id: "sched-at-shutdown",
      name: "n",
      cron: "* * * * *",
      prompt: "p",
      engine: "claude",
      cwd: dir,
      enabled: true,
    });
    server.harness.store.scheduleSave();
    await server.close();
    const persisted = JSON.parse(await fs.readFile(path.join(dir, "state.json"), "utf8")) as {
      schedules: Array<{ id: string }>;
    };
    expect(persisted.schedules.map((s) => s.id)).toEqual(["sched-at-shutdown"]);
    // afterEach closes again; that must be harmless.
  });
  describe("hooks, explain and approvals", () => {
    const shellWorkspace = () => server.harness.createWorkspace({ engine: "shell", name: "agent", cwd: dir });

    it("rejects hook calls for unknown workspaces over the control socket", async () => {
      const reply = await socketCommand(server.harness.store.socketPath, {
        cmd: "hook",
        args: { workspace: "ws-deadbeef", event: "Stop", payload: {} },
      });
      expect(reply).toEqual({ ok: false, error: expect.stringMatching(/unknown workspace/) });
    });

    it("applies a hook and explains it over the socket and HTTP", async () => {
      const ws = await shellWorkspace();
      const hookReply = await socketCommand(server.harness.store.socketPath, {
        cmd: "hook",
        args: { workspace: ws.id, event: "UserPromptSubmit", payload: { hook_event_name: "UserPromptSubmit" } },
      });
      expect(hookReply).toEqual({ ok: true, data: {} });

      const explained = await socketCommand(server.harness.store.socketPath, { cmd: "explain", args: { target: "agent" } });
      expect(explained).toMatchObject({ ok: true, data: { status: "working", source: { kind: "hook", event: "UserPromptSubmit" } } });

      const res = await api(`/api/workspaces/${ws.id}/explain`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ workspaceId: ws.id, status: "working" });
    });

    it("round-trips a permission approval from the hook to the web UI", async () => {
      const ws = await shellWorkspace();
      server.harness.agentStatus.setViewerProbe(() => true);
      const pending = socketCommand(server.harness.store.socketPath, {
        cmd: "hook",
        args: {
          workspace: ws.id,
          event: "PermissionRequest",
          payload: { session_id: "s1", tool_name: "Bash", tool_input: { command: "make deploy" } },
        },
      });
      await vi.waitFor(() => expect(server.harness.findWorkspace(ws.id)?.pendingApprovals).toHaveLength(1));
      const approval = server.harness.findWorkspace(ws.id)!.pendingApprovals![0];
      expect(approval).toMatchObject({ toolName: "Bash", inputSummary: "make deploy" });

      const bad = await api(`/api/workspaces/${ws.id}/approvals/${approval.id}`, {
        method: "POST",
        body: JSON.stringify({ decision: "maybe" }),
      });
      expect(bad.status).toBe(400);

      const ok = await api(`/api/workspaces/${ws.id}/approvals/${approval.id}`, {
        method: "POST",
        body: JSON.stringify({ decision: "allow" }),
      });
      expect(ok.status).toBe(200);
      await expect(pending).resolves.toEqual({ ok: true, data: { decision: { behavior: "allow" } } });

      const again = await api(`/api/workspaces/${ws.id}/approvals/${approval.id}`, {
        method: "POST",
        body: JSON.stringify({ decision: "allow" }),
      });
      expect(again.status).toBe(404);
    });

    it("requires the bearer token for approvals", async () => {
      const res = await fetch(`${baseUrl}/api/workspaces/ws-00000000/approvals/ap-1`, {
        method: "POST",
        body: JSON.stringify({ decision: "allow" }),
      });
      expect(res.status).toBe(401);
    });
  });
});
