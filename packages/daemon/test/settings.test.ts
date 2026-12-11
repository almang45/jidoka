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

const { normalizeSettings, parseSettingsPatch, resolveDefaultEngine, defaultSettings } = await import(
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
    expect(normalizeSettings({ defaultClaudeAccount: "personal" })).toEqual({ defaultClaudeAccount: "personal" });
    expect(normalizeSettings({ defaultClaudeAccount: "../etc" })).toEqual({ defaultClaudeAccount: null });
    expect(normalizeSettings({ defaultClaudeAccount: 7 })).toEqual({ defaultClaudeAccount: null });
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

describe("settings persistence", () => {
  it("round-trips through state.json and normalizes what it loads", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-settings-"));
    try {
      const store = new DataStore(dir);
      await store.init();
      expect(store.getState().settings).toEqual({ defaultClaudeAccount: null });
      store.getState().settings.defaultClaudeAccount = "personal";
      await store.flush();
      const reloaded = new DataStore(dir);
      await reloaded.init();
      expect(reloaded.getState().settings).toEqual({ defaultClaudeAccount: "personal" });

      const file = path.join(dir, "state.json");
      const raw = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
      raw.settings = { defaultClaudeAccount: "../../x" };
      await fs.writeFile(file, JSON.stringify(raw));
      const sanitized = new DataStore(dir);
      await sanitized.init();
      expect(sanitized.getState().settings).toEqual({ defaultClaudeAccount: null });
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
    expect(await (await api("/api/settings")).json()).toEqual({ defaultClaudeAccount: null });

    const bad = await api("/api/settings", { method: "PATCH", body: JSON.stringify({ defaultClaudeAccount: "other" }) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/Unknown Claude account "other"/);

    const ok = await api("/api/settings", { method: "PATCH", body: JSON.stringify({ defaultClaudeAccount: "personal" }) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ defaultClaudeAccount: "personal" });
    expect(server.harness.store.getState().settings.defaultClaudeAccount).toBe("personal");
    expect(ops().snapshot).toHaveBeenLastCalledWith(expect.any(Array), { defaultAccount: "personal" });

    const cleared = await api("/api/settings", { method: "PATCH", body: JSON.stringify({ defaultClaudeAccount: null }) });
    expect(await cleared.json()).toEqual({ defaultClaudeAccount: null });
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
