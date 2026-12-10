import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DataStore, type PersistedState } from "../src/store.js";

describe("DataStore", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-store-"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const readState = async (): Promise<PersistedState> =>
    JSON.parse(await fs.readFile(path.join(dir, "state.json"), "utf8")) as PersistedState;

  it("keeps the socket beside an explicit data dir", () => {
    const store = new DataStore(dir);
    expect(store.dataDir).toBe(dir);
    expect(store.memoryDir).toBe(path.join(dir, "memory"));
    expect(store.socketPath).toBe(path.join(dir, "jidoka.sock"));
    expect(store.privateSocketDir).toBeNull();
  });

  it("falls back to JIDOKA_DATA when no dir is passed", () => {
    vi.stubEnv("JIDOKA_DATA", dir);
    expect(new DataStore().dataDir).toBe(dir);
  });

  it("seeds a default crew member and persists it on first run", async () => {
    const store = new DataStore(dir);
    await store.init();

    const state = store.getState();
    expect(state.workspaces).toEqual([]);
    expect(state.jobs).toEqual([]);
    expect(state.schedules).toEqual([]);
    expect(state.crew).toHaveLength(1);
    expect(state.crew[0]).toMatchObject({ id: "crew-concierge", engine: "claude" });
    await expect(fs.readFile(state.crew[0].memoryPath, "utf8")).resolves.toContain("Jidoka Lead Memory");
    expect((await readState()).crew[0].id).toBe("crew-concierge");
  });

  describe("token", () => {
    const tokenFile = (): string => path.join(dir, "token");
    const mode = async (): Promise<number> => (await fs.stat(tokenFile())).mode & 0o777;

    beforeEach(() => {
      vi.stubEnv("JIDOKA_TOKEN", "");
    });

    it("generates a 256-bit hex token with mode 0600 once and reuses it", async () => {
      const first = new DataStore(dir);
      await first.init();
      const token = first.getToken();
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(await mode()).toBe(0o600);

      const second = new DataStore(dir);
      await second.init();
      expect(second.getToken()).toBe(token);
    });

    it("tightens a loosely-permissioned existing token file", async () => {
      const token = "a".repeat(64);
      await fs.writeFile(tokenFile(), `${token}\n`, { mode: 0o644 });
      await fs.chmod(tokenFile(), 0o644);
      const store = new DataStore(dir);
      await store.init();
      expect(store.getToken()).toBe(token);
      expect(await mode()).toBe(0o600);
    });

    it("refuses a weak token file instead of replacing it", async () => {
      await fs.writeFile(tokenFile(), "short\n", { mode: 0o600 });
      await expect(new DataStore(dir).init()).rejects.toThrow(/must be 32-256 characters/);
      await expect(fs.readFile(tokenFile(), "utf8")).resolves.toBe("short\n");
    });

    it("prefers JIDOKA_TOKEN and never writes it to disk", async () => {
      const pinned = "pinned-token_0123456789abcdef0123456789";
      vi.stubEnv("JIDOKA_TOKEN", `  ${pinned}  `);
      const store = new DataStore(dir);
      await store.init();
      expect(store.getToken()).toBe(pinned);
      await expect(fs.stat(tokenFile())).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("rejects a malformed JIDOKA_TOKEN", async () => {
      vi.stubEnv("JIDOKA_TOKEN", "has spaces in it and is long enough to pass length");
      await expect(new DataStore(dir).init()).rejects.toThrow(/JIDOKA_TOKEN must be/);
    });

    it("propagates unexpected token read errors", async () => {
      await fs.mkdir(tokenFile());
      await expect(new DataStore(dir).init()).rejects.toThrow(/EISDIR/);
    });
  });

  it("loads existing state and defaults missing collections", async () => {
    await fs.writeFile(
      path.join(dir, "state.json"),
      JSON.stringify({ jobs: [{ id: "job-1" }] }),
      "utf8"
    );
    const store = new DataStore(dir);
    await store.init();
    expect(store.getState()).toEqual({
      workspaces: [],
      crew: [],
      jobs: [{ id: "job-1" }],
      schedules: [],
    });
  });

  it("migrates legacy herdr/hermes state once and persists the result", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await fs.writeFile(
      path.join(dir, "state.json"),
      JSON.stringify({
        workspaces: [
          { id: "hc-a1", name: "t", engine: "claude", backend: "herdr", messages: [] },
          { id: "w1", name: "h", engine: "hermes", backend: "chat", messages: [] },
        ],
        crew: [
          { id: "c1", name: "old", engine: "hermes", memoryPath: path.join(dir, "memory", "old.md") },
          { id: "c2", name: "keep", engine: "claude", memoryPath: path.join(dir, "memory", "keep.md") },
        ],
        jobs: [
          { id: "j1", title: "gone", crewId: "c1" },
          { id: "j2", title: "kept", crewId: "c2" },
        ],
        schedules: [
          { id: "s1", name: "gone", engine: "hermes", enabled: true },
          { id: "s2", name: "kept", engine: "agy", enabled: true },
        ],
      }),
      "utf8"
    );
    await fs.mkdir(path.join(dir, "memory"), { recursive: true });
    await fs.writeFile(path.join(dir, "memory", "old.md"), "notes", "utf8");
    const store = new DataStore(dir);
    await store.init();

    await expect(fs.readFile(path.join(dir, "memory", "old.md"), "utf8")).resolves.toBe("notes");
    const persisted = await readState();
    expect(persisted.workspaces).toEqual([]);
    expect(persisted.crew.map((c) => c.id)).toEqual(["c2"]);
    expect(persisted.jobs.map((j) => j.id)).toEqual(["j2"]);
    expect(persisted.schedules.map((s) => s.id)).toEqual(["s2"]);
    expect(JSON.stringify(persisted)).not.toContain("hermes");
    const warnings = stderr.mock.calls.length;
    expect(warnings).toBe(2);

    await new DataStore(dir).init();
    expect(stderr.mock.calls.length).toBe(warnings);
  });

  it("flushes atomically via a temp file and leaves no temp behind", async () => {
    const store = new DataStore(dir);
    await store.init();
    store.getState().schedules.push({
      id: "sched-1",
      name: "n",
      cron: "* * * * *",
      prompt: "p",
      engine: "claude",
      cwd: dir,
      enabled: true,
    });
    const renameSpy = vi.spyOn(fs, "rename");
    await store.flush();

    expect(renameSpy).toHaveBeenCalledWith(
      path.join(dir, `state.json.tmp.${process.pid}`),
      path.join(dir, "state.json")
    );
    expect((await readState()).schedules[0].id).toBe("sched-1");
    expect((await fs.readdir(dir)).filter((f) => f.includes(".tmp."))).toEqual([]);
  });

  it("serializes overlapping flushes so the latest state wins", async () => {
    const store = new DataStore(dir);
    await store.init();
    const flushes = [1, 2, 3, 4, 5].map((n) => {
      store.getState().jobs = [{ id: `job-${n}` } as PersistedState["jobs"][number]];
      return store.flush();
    });
    await expect(Promise.all(flushes)).resolves.toBeDefined();
    expect((await readState()).jobs).toEqual([{ id: "job-5" }]);
  });

  it("lets an explicit (shutdown) flush supersede a pending debounced save", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const store = new DataStore(dir);
    await store.init();
    const writeSpy = vi.spyOn(fs, "writeFile");

    store.getState().jobs = [{ id: "job-final" } as PersistedState["jobs"][number]];
    store.scheduleSave();
    await store.flush();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect((await readState()).jobs).toEqual([{ id: "job-final" }]);
    // The debounce slot is free again, so later changes still get saved.
    store.scheduleSave();
    await vi.advanceTimersByTimeAsync(250);
    expect(writeSpy).toHaveBeenCalledTimes(2);
    await store.flush(); // drain the in-flight save before cleanup removes the dir
  });

  it("serializes a shutdown flush behind an in-flight debounced save", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const store = new DataStore(dir);
    await store.init();
    const order: string[] = [];
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      order.push("rename-start");
      await new Promise((r) => setImmediate(r));
      await rename(from, to);
      order.push("rename-end");
    });

    store.scheduleSave();
    await vi.advanceTimersByTimeAsync(250); // debounced flush now in flight
    store.getState().jobs = [{ id: "job-shutdown" } as PersistedState["jobs"][number]];
    await store.flush();

    expect(order).toEqual(["rename-start", "rename-end", "rename-start", "rename-end"]);
    expect((await readState()).jobs).toEqual([{ id: "job-shutdown" }]);
  });

  it("keeps flushing after a failed write", async () => {
    const store = new DataStore(dir);
    await store.init();
    vi.spyOn(fs, "writeFile").mockRejectedValueOnce(new Error("EIO"));
    await expect(store.flush()).rejects.toThrow("EIO");
    store.getState().jobs = [{ id: "job-after" } as PersistedState["jobs"][number]];
    await store.flush();
    expect((await readState()).jobs).toEqual([{ id: "job-after" }]);
  });

  it("debounces scheduleSave into a single flush", async () => {
    vi.useFakeTimers();
    const store = new DataStore(dir);
    await store.init();
    const flushSpy = vi.spyOn(store, "flush").mockResolvedValue(undefined);

    store.scheduleSave();
    store.scheduleSave();
    store.scheduleSave();
    expect(flushSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(flushSpy).toHaveBeenCalledTimes(1);

    store.scheduleSave();
    await vi.advanceTimersByTimeAsync(250);
    expect(flushSpy).toHaveBeenCalledTimes(2);
  });

  it("logs, rather than throws, when a debounced save fails", async () => {
    vi.useFakeTimers();
    const store = new DataStore(dir);
    await store.init();
    vi.spyOn(store, "flush").mockRejectedValue(new Error("disk full"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    store.scheduleSave();
    await vi.advanceTimersByTimeAsync(250);
    expect(errSpy).toHaveBeenCalledWith("[store] failed to save state:", expect.any(Error));
  });

  describe("corrupt state.json", () => {
    const corrupt = '{"workspaces": [ {"id": "ws-1"'; // truncated write

    it("backs up the corrupt file before reseeding instead of overwriting it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2025-03-04T05:06:07.890Z"));
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      await fs.writeFile(path.join(dir, "state.json"), corrupt, "utf8");

      const store = new DataStore(dir);
      await store.init();

      const backups = (await fs.readdir(dir)).filter((f) => f.startsWith("state.json.corrupt-"));
      expect(backups).toEqual(["state.json.corrupt-2025-03-04T05-06-07-890Z"]);
      await expect(fs.readFile(path.join(dir, backups[0]), "utf8")).resolves.toBe(corrupt);

      // Daemon still boots with a seeded state.
      expect(store.getState().crew[0].id).toBe("crew-concierge");
      expect((await readState()).crew[0].id).toBe("crew-concierge");

      const logged = JSON.parse(String(errSpy.mock.calls[0][0]));
      expect(logged).toMatchObject({
        level: "error",
        component: "store",
        event: "state_corrupt_backed_up",
        backupPath: path.join(dir, backups[0]),
      });
    });

    it.each([["null"], ["[]"], ['"text"']])("treats non-object JSON %s as corrupt", async (raw) => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      await fs.writeFile(path.join(dir, "state.json"), raw, "utf8");
      const store = new DataStore(dir);
      await store.init();
      const backups = (await fs.readdir(dir)).filter((f) => f.startsWith("state.json.corrupt-"));
      expect(backups).toHaveLength(1);
      expect(store.getState().crew).toHaveLength(1);
    });

    it("does not reseed or overwrite when state.json exists but is unreadable", async () => {
      await fs.mkdir(path.join(dir, "state.json")); // EISDIR on read
      const store = new DataStore(dir);
      await expect(store.init()).rejects.toThrow(/EISDIR/);
      expect((await fs.stat(path.join(dir, "state.json"))).isDirectory()).toBe(true);
    });
  });
});
