import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/herdr.js", async () => ({
  HerdrBackend: (await import("./runtimeMocks.js")).MockHerdrBackend,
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
    vi.stubEnv("JIDOKA_TOKEN", "");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-srv-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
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
});
