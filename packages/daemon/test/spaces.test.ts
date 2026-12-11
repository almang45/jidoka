import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Space, Workspace } from "@nakhoda/shared";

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

const {
  MAX_SPACES,
  herdrSpaceName,
  normalizeSpaces,
  normalizeWorkspaceSpaces,
  parseSpaceInput,
  parseSpaceName,
  settingsForSpace,
} = await import("../src/spaces.js");
const { parseSpaceRef } = await import("../src/spaceRoutes.js");
const { ValidationError } = await import("../src/runtime/engines.js");
const { DataStore } = await import("../src/store.js");
const { HerdrClient } = await import("../src/herdr.js");
const { startServer } = await import("../src/server.js");

type MockOps = InstanceType<typeof import("./runtimeMocks.js").MockOpsManager>;

const space = (over: Partial<Space> = {}): Space => ({
  id: "sp-1",
  name: "Work",
  color: "#6366f1",
  account: null,
  createdAt: 1,
  ...over,
});

const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
  ({ id, name: id, parentId: null, spaceId: null, ...over }) as Workspace;

let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-home-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("NAKHODA_TOKEN", "");
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

describe("space validation", () => {
  it("trims names and rejects empty, long or control-character names", () => {
    expect(parseSpaceName("  Work  ")).toBe("Work");
    for (const bad of ["", "   ", "x".repeat(41), "a\u0007b", "a\u202Eb", 5]) {
      expect(() => parseSpaceName(bad)).toThrow(ValidationError);
    }
  });

  it("checks every field and rejects unknown ones", () => {
    expect(parseSpaceInput({ name: "Pro", color: "#10B981", account: "personal" }, ["personal"])).toEqual({
      name: "Pro",
      color: "#10b981",
      account: "personal",
    });
    expect(parseSpaceInput({ account: "" }, [])).toEqual({ account: null });
    expect(() => parseSpaceInput({ color: "#123456" }, [])).toThrow(/color must be one of/);
    expect(() => parseSpaceInput({ account: "other" }, ["personal"])).toThrow(/Unknown Claude account "other"/);
    expect(() => parseSpaceInput({ account: "../x" }, [])).toThrow(/profile name/);
    expect(() => parseSpaceInput({ icon: "x" }, [])).toThrow(/Unknown space field: icon/);
  });

  it("parses space refs for moves", () => {
    expect(parseSpaceRef(undefined)).toBeNull();
    expect(parseSpaceRef("")).toBeNull();
    expect(parseSpaceRef("Work")).toBe("Work");
    expect(() => parseSpaceRef(3)).toThrow(ValidationError);
  });

  it("takes the space from Herdr's location label", () => {
    expect(herdrSpaceName("Work / pr-12 review")).toBe("Work");
    expect(herdrSpaceName("Terminal")).toBe("Terminal");
    expect(herdrSpaceName(null)).toBeNull();
    expect(herdrSpaceName(" / x")).toBeNull();
  });

  it("lets a space account replace the global default", () => {
    const settings = { defaultClaudeAccount: "personal" };
    expect(settingsForSpace(settings, space({ account: "work" }))).toEqual({ defaultClaudeAccount: "work" });
    expect(settingsForSpace(settings, space())).toBe(settings);
    expect(settingsForSpace(settings, null)).toBe(settings);
  });
});

describe("space normalization", () => {
  it("drops invalid, duplicate and excess spaces", () => {
    const many = Array.from({ length: MAX_SPACES + 2 }, (_, i) => space({ id: `sp-${i}`, name: `S${i}` }));
    expect(normalizeSpaces(many)).toHaveLength(MAX_SPACES);
    expect(normalizeSpaces(undefined)).toEqual([]);
    expect(normalizeSpaces("x")).toEqual([]);
    expect(
      normalizeSpaces([
        space(),
        space({ id: "sp-1", name: "Dup id" }),
        space({ id: "sp-2", name: "work" }),
        space({ id: "sp-3", color: "red" }),
        space({ id: "sp-4", name: "Ok", account: "../x" }),
        { ...space({ id: "sp-5", name: "Extra" }), extra: true },
        null,
      ]).map((s) => s.id)
    ).toEqual(["sp-1", "sp-5"]);
  });

  it("clears dangling ids and moves children to their root's space", () => {
    const list = [
      ws("a", { spaceId: "sp-1" }),
      ws("b", { parentId: "a", spaceId: null }),
      ws("c", { parentId: "b", spaceId: "gone" }),
      ws("d", { spaceId: "gone" }),
      ws("e"),
    ];
    expect(normalizeWorkspaceSpaces(list, [space()])).toBe(4);
    expect(list.map((w) => w.spaceId)).toEqual(["sp-1", "sp-1", "sp-1", null, null]);
    expect(normalizeWorkspaceSpaces(list, [space()])).toBe(0);
  });

  it("repairs state.json on load", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-spaces-"));
    try {
      await fs.writeFile(
        path.join(dir, "state.json"),
        JSON.stringify({
          workspaces: [ws("a", { spaceId: "sp-1" }), ws("b", { parentId: "a" }), ws("c", { spaceId: "gone" })],
          spaces: [space(), "junk"],
        })
      );
      const store = new DataStore(dir);
      await store.init();
      expect(store.getState().spaces).toEqual([space()]);
      expect(store.getState().workspaces.map((w) => w.spaceId)).toEqual(["sp-1", "sp-1", null]);
      const saved = JSON.parse(await fs.readFile(path.join(dir, "state.json"), "utf8")) as { workspaces: Workspace[] };
      expect(saved.workspaces.map((w) => w.spaceId)).toEqual(["sp-1", "sp-1", null]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

function socketCommand(socketPath: string, payload: unknown): Promise<{ ok: boolean; data?: unknown; error?: string }> {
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
        resolve(JSON.parse(buf.slice(0, nl)) as { ok: boolean; data?: unknown; error?: string });
      }
    });
  });
}

describe("spaces API", () => {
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
  const post = (pathname: string, body: unknown, method = "POST") =>
    api(pathname, { method, body: JSON.stringify(body) });
  const ops = (): MockOps => server.harness.ops as unknown as MockOps;
  const events: unknown[] = [];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-srv-spaces-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
    ops().discoverAccounts.mockResolvedValue(["personal", "work"]);
    events.length = 0;
    server.harness.subscribe((e) => events.push(e));
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("creates, lists, edits and deletes spaces, broadcasting each change", async () => {
    const created = await post("/api/spaces", { name: "Work", account: "work" });
    expect(created.status).toBe(201);
    const work = (await created.json()) as Space;
    expect(work).toMatchObject({ name: "Work", color: "#6366f1", account: "work" });
    expect(work.id).toMatch(/^sp-[0-9a-f]{8}$/);

    const pro = (await (await post("/api/spaces", { name: "Pro" })).json()) as Space;
    expect(pro.color).toBe("#10b981");
    expect(events).toContainEqual({ type: "spaces_updated", spaces: [work, pro] });

    expect((await post("/api/spaces", { name: "work" })).status).toBe(400);
    expect((await post("/api/spaces", {})).status).toBe(400);
    expect((await post("/api/spaces", { name: "X", color: "#000000" })).status).toBe(400);

    const renamed = await post(`/api/spaces/${pro.id}`, { name: "Personal", color: "#f59e0b" }, "PATCH");
    expect(await renamed.json()).toMatchObject({ id: pro.id, name: "Personal", color: "#f59e0b" });
    expect((await post("/api/spaces/Personal", { name: "Work" }, "PATCH")).status).toBe(400);
    expect((await post("/api/spaces/nope", { name: "Y" }, "PATCH")).status).toBe(404);

    expect(((await (await api("/api/spaces")).json()) as Space[]).map((s) => s.name)).toEqual(["Work", "Personal"]);
    const snapshot = await server.harness.getSnapshot();
    expect(snapshot.spaces.map((s) => s.name)).toEqual(["Work", "Personal"]);

    const removed = await api("/api/spaces/Personal", { method: "DELETE" });
    expect(await removed.json()).toEqual({ ok: true, moved: 0 });
    expect((await api("/api/spaces/Personal", { method: "DELETE" })).status).toBe(404);
  });

  it("creates workspaces in a space and pins plain claude to the space account", async () => {
    await fs.mkdir(path.join(home, ".claude-work"));
    await server.harness.updateSettings({ defaultClaudeAccount: "personal" });
    const work = await server.harness.spaces.create({ name: "Work", account: "work" });

    const res = await post("/api/workspaces", { engine: "claude", backend: "tmux", space: "work" });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ spaceId: work.id, engine: "claude:work", account: "work" });

    const plain = await server.harness.createWorkspace({ engine: "agy" });
    expect(plain.spaceId).toBeNull();
    expect((await post("/api/workspaces", { engine: "agy", space: "missing" })).status).toBe(404);
  });

  it("puts children in their parent's space and refuses a different one", async () => {
    const work = await server.harness.spaces.create({ name: "Work" });
    await server.harness.spaces.create({ name: "Pro" });
    const parent = await server.harness.createWorkspace({ engine: "claude", backend: "tmux", space: "Work" });
    const child = await server.harness.createWorkspace({ engine: "agy", backend: "tmux", parent: parent.id });
    expect(child.spaceId).toBe(work.id);
    await expect(
      server.harness.createWorkspace({ engine: "agy", backend: "tmux", parent: parent.id, space: "Work" })
    ).resolves.toMatchObject({ spaceId: work.id });
    await expect(
      server.harness.createWorkspace({ engine: "agy", backend: "tmux", parent: parent.id, space: "Pro" })
    ).rejects.toThrow(/parent's space \(Work\)/);
  });

  it("moves a root with its subtree, refuses children, and frees workspaces when a space is deleted", async () => {
    const work = await server.harness.spaces.create({ name: "Work" });
    const root = await server.harness.createWorkspace({ engine: "claude", backend: "tmux" });
    const child = await server.harness.createWorkspace({ engine: "agy", backend: "tmux", parent: root.id });
    const other = await server.harness.createWorkspace({ engine: "agy", backend: "tmux" });

    const moved = await post(`/api/workspaces/${root.id}/space`, { space: "Work" });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as Workspace[]).map((w) => w.id)).toEqual([root.id, child.id]);
    expect(server.harness.findWorkspace(child.id)?.spaceId).toBe(work.id);
    expect(server.harness.findWorkspace(other.id)?.spaceId).toBeNull();
    expect(events.filter((e) => (e as { type: string }).type === "workspace_updated").length).toBeGreaterThanOrEqual(2);

    const again = await post(`/api/workspaces/${root.id}/space`, { space: work.id });
    expect(await again.json()).toEqual([]);

    const childMove = await post(`/api/workspaces/${child.id}/space`, { space: null });
    expect(childMove.status).toBe(400);
    expect(((await childMove.json()) as { error: string }).error).toMatch(/child agent; move its root/);
    expect((await post("/api/workspaces/nope/space", { space: null })).status).toBe(400);

    expect(server.harness.spaces.remove("Work")).toEqual({ ok: true, moved: 2 });
    expect(server.harness.findWorkspace(root.id)?.spaceId).toBeNull();
    expect(server.harness.findWorkspace(child.id)?.spaceId).toBeNull();
  });

  it("keeps a vanished account on rename but still rejects other unknown accounts", async () => {
    const work = await server.harness.spaces.create({ name: "Work", account: "work" });
    ops().discoverAccounts.mockResolvedValue(["personal"]);
    const res = await post(`/api/spaces/${work.id}`, { name: "Day job", color: "#ef4444", account: "work" }, "PATCH");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: "Day job", account: "work" });
    expect((await post(`/api/spaces/${work.id}`, { account: "other" }, "PATCH")).status).toBe(400);
  });

  it("re-checks the space after the slow launch steps", async () => {
    const work = await server.harness.spaces.create({ name: "Work" });
    const pro = await server.harness.spaces.create({ name: "Pro" });
    const tmux = server.harness.tmux as unknown as InstanceType<typeof import("./runtimeMocks.js").MockTmuxBackend>;

    tmux.createSession.mockImplementationOnce(async () => {
      server.harness.spaces.remove(work.id);
    });
    const orphan = await server.harness.createWorkspace({ engine: "agy", backend: "tmux", space: "Work" });
    expect(orphan.spaceId).toBeNull();

    const root = await server.harness.createWorkspace({ engine: "claude", backend: "tmux", space: "Pro" });
    tmux.createSession.mockImplementationOnce(async () => {
      server.harness.spaces.move(root, null);
    });
    const child = await server.harness.createWorkspace({ engine: "agy", backend: "tmux", parent: root.id });
    expect(root.spaceId).toBeNull();
    expect(child.spaceId).not.toBe(pro.id);
    expect(child.spaceId).toBeNull();
  });

  it("caps the number of spaces", async () => {
    for (let i = 0; i < MAX_SPACES; i++) await server.harness.spaces.create({ name: `S${i}` });
    await expect(server.harness.spaces.create({ name: "One more" })).rejects.toThrow(/At most/);
    expect(server.harness.spaces.ensureNamed("Herdr space")).toBeNull();
  });

  it("imports Herdr terminals into the space they had in Herdr", async () => {
    server.harness.herdr = new HerdrClient(
      async () =>
        JSON.stringify({
          terminals: [
            { address: "t1", agent: "claude-code", cwd: "/repo", state: "live", where: "Work / 1" },
            { address: "t2", agent: "bash", cwd: "/repo", state: "live", where: "work / 2" },
            { address: "t3", agent: "bash", cwd: "/repo", state: "live" },
          ],
        }),
      async () => "/opt/hc"
    );
    const a = await server.harness.importHerdrTerminal("t1");
    const b = await server.harness.importHerdrTerminal("t2");
    const c = await server.harness.importHerdrTerminal("t3");
    const spaces = server.harness.spaces.list();
    expect(spaces.map((s) => s.name)).toEqual(["Work"]);
    expect([a.spaceId, b.spaceId, c.spaceId]).toEqual([spaces[0].id, spaces[0].id, null]);
  });

  it("serves the space commands over the control socket", async () => {
    const sock = server.harness.store.socketPath;
    const added = await socketCommand(sock, { cmd: "space.add", args: { name: "Work", color: "#ef4444" } });
    expect(added).toMatchObject({ ok: true, data: { name: "Work", color: "#ef4444", account: null } });

    const updated = await socketCommand(sock, { cmd: "space.update", args: { target: "Work", account: "work" } });
    expect(updated).toMatchObject({ ok: true, data: { name: "Work", account: "work" } });

    const created = await socketCommand(sock, { cmd: "new", args: { engine: "agy", backend: "tmux", space: "Work" } });
    const wsId = (created.data as Workspace).id;
    expect((created.data as Workspace).spaceId).toBe((added.data as Space).id);

    expect(await socketCommand(sock, { cmd: "space.move", args: { workspace: wsId, space: null } })).toMatchObject({
      ok: true,
      data: [{ id: wsId, spaceId: null }],
    });
    expect(await socketCommand(sock, { cmd: "space.list", args: {} })).toMatchObject({ ok: true, data: [{ name: "Work" }] });
    const missing = await socketCommand(sock, { cmd: "space.rm", args: {} });
    expect(missing.ok).toBe(false);
    expect(missing.error).toMatch(/Missing/);
    expect(await socketCommand(sock, { cmd: "space.rm", args: { target: "Work" } })).toEqual({ ok: true, data: { ok: true, moved: 0 } });
  });
});
