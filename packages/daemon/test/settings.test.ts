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

const { assertWorkdirsExist, normalizeSettings, normalizeWorkdir, parseSettingsPatch, resolveDefaultEngine, defaultSettings } = await import(
  "../src/settings.js"
);
const { ValidationError } = await import("../src/runtime/engines.js");
const { DataStore } = await import("../src/store.js");
const { startServer } = await import("../src/server.js");

type MockOps = InstanceType<typeof import("./runtimeMocks.js").MockOpsManager>;

let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-home-"));
  // os.homedir() honours HOME on macOS and Linux, so profile dirs resolve inside the temp home.
  vi.stubEnv("HOME", home);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

describe("normalizeSettings", () => {
  it.each([undefined, null, "x", 42])("defaults %j", (raw) => {
    expect(normalizeSettings(raw)).toEqual(defaultSettings());
  });

  it("keeps a valid profile and drops an invalid one", () => {
    expect(normalizeSettings({ defaultClaudeAccount: "personal" })).toEqual({ defaultClaudeAccount: "personal", workdirs: [], disabledMods: [] });
    expect(normalizeSettings({ defaultClaudeAccount: "../etc" })).toEqual({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] });
    expect(normalizeSettings({ defaultClaudeAccount: 7 })).toEqual({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] });
  });

  it("keeps valid workdirs, normalized and unique, and drops the rest", () => {
    expect(
      normalizeSettings({ workdirs: ["/repo/a/", "/repo/a", "relative", 3, "~/b", "/repo/../c"] }).workdirs
    ).toEqual(["/repo/a", path.join(os.homedir(), "b"), "/c"]);
    expect(normalizeSettings({ workdirs: "/repo" }).workdirs).toEqual([]);
  });
});

describe("normalizeWorkdir", () => {
  it.each([
    ["/a/b/", "/a/b"],
    ["/", "/"],
    ["  /x  ", "/x"],
    ["rel/path", null],
    ["~user/x", null],
    ["", null],
    ["/a\0b", null],
    [42, null],
  ] as const)("%j -> %j", (input, expected) => {
    expect(normalizeWorkdir(input)).toBe(expected);
  });

  it("expands ~ to home", () => {
    expect(normalizeWorkdir("~")).toBe(os.homedir());
  });
});

describe("parseSettingsPatch", () => {
  const accounts = ["personal", "work"];

  it("accepts a discovered account and clears with null or empty string", () => {
    expect(parseSettingsPatch({ defaultClaudeAccount: "work" }, accounts)).toEqual({ defaultClaudeAccount: "work" });
    expect(parseSettingsPatch({ defaultClaudeAccount: null }, accounts)).toEqual({ defaultClaudeAccount: null });
    expect(parseSettingsPatch({ defaultClaudeAccount: "" }, accounts)).toEqual({ defaultClaudeAccount: null });
    expect(parseSettingsPatch({}, accounts)).toEqual({});
  });

  it.each([
    [{ defaultClaudeAccount: "other" }, /Unknown Claude account "other" \(detected: personal, work\)/],
    [{ defaultClaudeAccount: "a/b" }, /profile name/],
    [{ defaultClaudeAccount: 3 }, /profile name/],
    [{ theme: "dark" }, /Unknown setting: theme/],
  ])("rejects %j", (body, message) => {
    expect(() => parseSettingsPatch(body, accounts)).toThrow(ValidationError);
    expect(() => parseSettingsPatch(body, accounts)).toThrow(message);
  });

  it("says when no accounts are detected", () => {
    expect(() => parseSettingsPatch({ defaultClaudeAccount: "personal" }, [])).toThrow(/detected: none detected/);
  });
});

describe("resolveDefaultEngine", () => {
  it("pins plain claude to an existing default profile", async () => {
    await fs.mkdir(path.join(home, ".claude-personal"));
    await expect(resolveDefaultEngine("claude", { defaultClaudeAccount: "personal" })).resolves.toBe("claude:personal");
  });

  it("leaves explicit engines and unset defaults alone", async () => {
    await fs.mkdir(path.join(home, ".claude-personal"));
    await expect(resolveDefaultEngine("claude:work", { defaultClaudeAccount: "personal" })).resolves.toBe("claude:work");
    await expect(resolveDefaultEngine("agy", { defaultClaudeAccount: "personal" })).resolves.toBe("agy");
    await expect(resolveDefaultEngine("claude", { defaultClaudeAccount: null })).resolves.toBe("claude");
  });

  it("falls back to plain claude when the profile directory is gone or a file", async () => {
    await expect(resolveDefaultEngine("claude", { defaultClaudeAccount: "personal" })).resolves.toBe("claude");
    await fs.writeFile(path.join(home, ".claude-work"), "");
    await expect(resolveDefaultEngine("claude", { defaultClaudeAccount: "work" })).resolves.toBe("claude");
  });
});

describe("parseSettingsPatch workdirs", () => {
  it("replaces the list, normalized, and leaves the account alone", () => {
    expect(parseSettingsPatch({ workdirs: ["/a/", "/a", "/b"] }, [])).toEqual({ workdirs: ["/a", "/b"] });
  });

  it.each([
    [{ workdirs: "/a" }, /array of absolute paths/],
    [{ workdirs: ["rel"] }, /absolute path/],
    [{ workdirs: Array.from({ length: 51 }, (_, i) => `/d${i}`) }, /at most 50/],
  ])("rejects %j", (body, message) => {
    expect(() => parseSettingsPatch(body, [])).toThrow(message);
  });
});

describe("disabledMods", () => {
  it("normalizes to known ids in canonical order", () => {
    expect(normalizeSettings({ disabledMods: ["bots", "future", "andon", "bots"] }).disabledMods).toEqual(["andon", "bots"]);
    expect(normalizeSettings({ disabledMods: "bots" }).disabledMods).toEqual([]);
  });

  it("parses a patch and rejects unknown ids or a non-array", () => {
    expect(parseSettingsPatch({ disabledMods: ["worktrees", "infra"] }, [])).toEqual({ disabledMods: ["infra", "worktrees"] });
    expect(() => parseSettingsPatch({ disabledMods: ["nope"] }, [])).toThrow(/Unknown mod: nope/);
    expect(() => parseSettingsPatch({ disabledMods: "infra" }, [])).toThrow(/array of mod ids/);
  });
});

describe("assertWorkdirsExist", () => {
  it("accepts existing directories and already-registered entries, rejects new missing ones and files", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-workdirs-"));
    try {
      const file = path.join(dir, "f.txt");
      await fs.writeFile(file, "x");
      await expect(assertWorkdirsExist([dir, "/gone/old"], ["/gone/old"])).resolves.toBeUndefined();
      await expect(assertWorkdirsExist([path.join(dir, "missing")], [])).rejects.toThrow(/is not accessible/);
      await expect(assertWorkdirsExist([file], [])).rejects.toThrow(/is not a directory/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("settings persistence", () => {
  it("round-trips through state.json and normalizes what it loads", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-settings-"));
    try {
      const store = new DataStore(dir);
      await store.init();
      expect(store.getState().settings).toEqual({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] });
      store.getState().settings.defaultClaudeAccount = "personal";
      await store.flush();
      const reloaded = new DataStore(dir);
      await reloaded.init();
      expect(reloaded.getState().settings).toEqual({ defaultClaudeAccount: "personal", workdirs: [], disabledMods: [] });

      const file = path.join(dir, "state.json");
      const raw = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
      raw.settings = { defaultClaudeAccount: "../../x" };
      await fs.writeFile(file, JSON.stringify(raw));
      const sanitized = new DataStore(dir);
      await sanitized.init();
      expect(sanitized.getState().settings).toEqual({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("settings API", () => {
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
  const ops = (): MockOps => server.harness.ops as unknown as MockOps;

  beforeEach(async () => {
    vi.stubEnv("NAKHODA_TOKEN", "");
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-srv-settings-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
    ops().discoverAccounts.mockResolvedValue(["personal", "work"]);
    await fs.mkdir(path.join(home, ".claude-personal"));
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("GET returns defaults; PATCH validates, persists and refreshes ops with the default", async () => {
    expect(await (await api("/api/settings")).json()).toEqual({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] });

    const bad = await api("/api/settings", { method: "PATCH", body: JSON.stringify({ defaultClaudeAccount: "other" }) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/Unknown Claude account "other"/);

    const ok = await api("/api/settings", { method: "PATCH", body: JSON.stringify({ defaultClaudeAccount: "personal" }) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ defaultClaudeAccount: "personal", workdirs: [], disabledMods: [] });
    expect(server.harness.store.getState().settings.defaultClaudeAccount).toBe("personal");
    expect(ops().snapshot).toHaveBeenLastCalledWith(expect.any(Array), { defaultAccount: "personal", disabledMods: [] });

    const cleared = await api("/api/settings", { method: "PATCH", body: JSON.stringify({ defaultClaudeAccount: null }) });
    expect(await cleared.json()).toEqual({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] });
  });

  it("PATCH disabledMods persists and passes them to the ops snapshot", async () => {
    const res = await api("/api/settings", { method: "PATCH", body: JSON.stringify({ disabledMods: ["infra"] }) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { disabledMods: string[] }).disabledMods).toEqual(["infra"]);
    expect(ops().snapshot).toHaveBeenLastCalledWith(expect.any(Array), { defaultAccount: null, disabledMods: ["infra"] });
  });

  it("PATCH registers existing workdirs and rejects a missing one", async () => {
    const ok = await api("/api/settings", { method: "PATCH", body: JSON.stringify({ workdirs: [`${dir}/`] }) });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { workdirs: string[] }).workdirs).toEqual([dir]);
    expect(server.harness.store.getState().settings.workdirs).toEqual([dir]);

    const bad = await api("/api/settings", { method: "PATCH", body: JSON.stringify({ workdirs: [dir, `${dir}/missing`] }) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/is not accessible/);
    expect(server.harness.store.getState().settings.workdirs).toEqual([dir]);
  });

  it("new plain-claude workspaces are pinned to the default; explicit engines are kept", async () => {
    await server.harness.updateSettings({ defaultClaudeAccount: "personal" });
    const plain = await server.harness.createWorkspace({ engine: "claude" });
    expect(plain).toMatchObject({ engine: "claude:personal", account: "personal" });
    const explicit = await server.harness.createWorkspace({ engine: "claude:work" });
    expect(explicit).toMatchObject({ engine: "claude:work", account: "work" });
    const agy = await server.harness.createWorkspace({ engine: "agy" });
    expect(agy.engine).toBe("agy");
  });
});
