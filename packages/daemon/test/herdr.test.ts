import fs from "node:fs/promises";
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

const { HerdrClient, HerdrUnavailableError, herdrWorkspaceName, parseHerdrAddress, parseHerdrList } = await import(
  "../src/herdr.js"
);
const { ValidationError } = await import("../src/runtime/engines.js");
const { startServer } = await import("../src/server.js");

type MockTmux = InstanceType<typeof import("./runtimeMocks.js").MockTmuxBackend>;

const HC_LS = JSON.stringify({
  hidden_finished: 1,
  terminals: [
    { address: "t2p", agent: "claude-code", cwd: "/repo", state: "live", status: "working", where: "Pro / 1" },
    { address: "t2r", name: "pr123-review", agent: "env", cwd: "/acme", state: "live", where: "ACME / pr123-review" },
    { address: "t4", agent: "bash", cwd: "/acme", state: "finished", where: "GKE / 1" },
    { address: "bad address", agent: "bash", state: "live" },
    "junk",
    { address: "t9", agent: "bash\u0007\u001b[31m", cwd: "relative/dir", state: "live", where: "  \u0000Term / 2  " },
  ],
});

describe("parseHerdrList", () => {
  it("keeps live terminals with valid addresses and sanitizes labels", () => {
    expect(parseHerdrList(HC_LS)).toEqual([
      { address: "t2p", name: null, title: null, agent: "claude-code", cwd: "/repo", status: "working", where: "Pro / 1" },
      { address: "t2r", name: "pr123-review", title: null, agent: "env", cwd: "/acme", status: null, where: "ACME / pr123-review" },
      { address: "t9", name: null, title: null, agent: "bash[31m", cwd: null, status: null, where: "Term / 2" },
    ]);
  });

  it.each([
    ["not json", /invalid JSON/],
    ["null", /no terminals array/],
    ['{"terminals": {}}', /no terminals array/],
  ])("rejects %j", (stdout, message) => {
    expect(() => parseHerdrList(stdout)).toThrow(HerdrUnavailableError);
    expect(() => parseHerdrList(stdout)).toThrow(message);
  });

  it("defaults a missing agent", () => {
    expect(parseHerdrList('{"terminals":[{"address":"t1","state":"live"}]}')[0].agent).toBe("unknown");
  });
});

describe("herdr helpers", () => {
  it("names workspaces from the hc name, else the location", () => {
    expect(herdrWorkspaceName({ address: "t2r", name: "pr123-review", where: "ACME / x" })).toBe("pr123-review (t2r)");
    expect(herdrWorkspaceName({ address: "t2p", name: null, where: "Pro / 1" })).toBe("Pro / 1 (t2p)");
    expect(herdrWorkspaceName({ address: "t1", name: null, where: null })).toBe("herdr (t1)");
  });

  it.each(["", "t 1", "t1;rm -rf /", 5, null, "x".repeat(33)])("rejects address %j", (value) => {
    expect(() => parseHerdrAddress(value)).toThrow(ValidationError);
  });
});

describe("HerdrClient", () => {
  it("runs hc ls --json through the resolved binary and builds the attach command", async () => {
    const run = vi.fn(async (_bin: string, args: string[]) => (args[0] === "ls" ? HC_LS : "{}"));
    const client = new HerdrClient(run, async () => "/opt/hc");
    expect((await client.listLive()).map((t) => t.address)).toEqual(["t2p", "t2r", "t9"]);
    expect(run).toHaveBeenCalledWith("/opt/hc", ["ls", "--json"]);
    await expect(client.attachCommand("t2p")).resolves.toEqual(["/opt/hc", "attach", "t2p"]);
    await expect(client.attachCommand("t2p; x")).rejects.toThrow(ValidationError);
  });

  it("adds each terminal's session title from hc get, and survives a failed read", async () => {
    const run = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === "ls") return HC_LS;
      if (args[1] === "t2p") return JSON.stringify({ address: "t2p", title: "✳ Orchestrator plugin" });
      if (args[1] === "t2r") return JSON.stringify({ address: "t2r", title: null });
      throw new Error("gone");
    });
    const client = new HerdrClient(run, async () => "/opt/hc");
    const live = await client.listLive();
    expect(run).toHaveBeenCalledTimes(1);
    const shell = { ...live[0], address: "t5", agent: "zsh" };
    const titles = (await client.withTitles([...live, shell])).map((t) => [t.address, t.title]);
    expect(titles).toEqual([
      ["t2p", "Orchestrator plugin"],
      ["t2r", null],
      ["t9", null],
      ["t5", null],
    ]);
    expect(run).toHaveBeenCalledWith("/opt/hc", ["get", "t2p"]);
    expect(run).not.toHaveBeenCalledWith("/opt/hc", ["get", "t5"]);
  });

  it("reports a missing binary or a failing hc as unavailable", async () => {
    await expect(new HerdrClient(vi.fn(), async () => null).listLive()).rejects.toThrow(/not installed/);
    const failing = new HerdrClient(
      vi.fn(async () => {
        throw new Error("server not running");
      }),
      async () => "/opt/hc"
    );
    await expect(failing.listLive()).rejects.toThrow(/hc ls failed: server not running/);
  });
});

describe("Herdr import API", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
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
  const importTerminal = (address: unknown) =>
    api("/api/herdr/import", { method: "POST", body: JSON.stringify({ address }) });
  const tmux = (): MockTmux => server.harness.tmux as unknown as MockTmux;

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_TOKEN", "");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-herdr-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
    server.harness.herdr = new HerdrClient(async () => HC_LS, async () => "/opt/hc");
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("imports one terminal once even when two requests race", async () => {
    const [a, b] = await Promise.all([importTerminal("t2r"), importTerminal("t2r")]);
    expect([a.status, b.status].sort()).toEqual([201, 400]);
    const loser = a.status === 400 ? a : b;
    expect(((await loser.json()) as { error: string }).error).toMatch(/already (being )?imported/);
    expect(server.harness.store.getState().workspaces.filter((w) => w.herdr?.address === "t2r")).toHaveLength(1);
    expect((await importTerminal("t2r")).status).toBe(400);
  });

  it("imports a live terminal as a tmux workspace attached with hc, once", async () => {
    const res = await importTerminal("t2r");
    expect(res.status).toBe(201);
    const ws = (await res.json()) as { id: string; name: string; engine: string; backend: string; cwd: string };
    expect(ws).toMatchObject({ name: "pr123-review (t2r)", engine: "shell", backend: "tmux", cwd: "/acme", herdr: { address: "t2r" } });
    expect(tmux().createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ command: ["/opt/hc", "attach", "t2r"], cwd: "/acme" })
    );

    const list = (await (await api("/api/herdr/terminals")).json()) as { available: boolean; terminals: Array<{ address: string; importedAs: string | null }> };
    expect(list.available).toBe(true);
    expect(list.terminals.find((t) => t.address === "t2r")?.importedAs).toBe(ws.id);
    expect(list.terminals.find((t) => t.address === "t2p")?.importedAs).toBeNull();

    const again = await importTerminal("t2r");
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toMatch(/already imported as "pr123-review \(t2r\)"/);
  });

  it("reattaches with hc when the session is recreated", async () => {
    const ws = (await (await importTerminal("t2p")).json()) as { id: string };
    const workspace = server.harness.findWorkspace(ws.id);
    if (!workspace) throw new Error("workspace missing");
    tmux().ensureSession.mockResolvedValueOnce(true);
    await server.harness.ensureTerminalSession(workspace);
    expect(tmux().ensureSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ command: ["/opt/hc", "attach", "t2p"] })
    );
  });

  it("rejects unknown, finished and malformed addresses", async () => {
    for (const [address, message] of [
      ["t77", /No live Herdr terminal t77/],
      ["t4", /No live Herdr terminal t4/],
      ["t1; reboot", /hc terminal address/],
      [undefined, /hc terminal address/],
    ] as const) {
      const res = await importTerminal(address);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(message);
    }
    expect(server.harness.store.getState().workspaces).toEqual([]);
  });

  it("reports hc as unavailable in the list and with 503 on import", async () => {
    server.harness.herdr = new HerdrClient(vi.fn(), async () => null);
    expect(await (await api("/api/herdr/terminals")).json()).toEqual({
      available: false,
      error: "Herdr's hc CLI is not installed or not on PATH",
      terminals: [],
    });
    const res = await importTerminal("t2p");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "herdr_unavailable" });
  });
});
