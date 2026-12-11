import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adoptLegacyEnv,
  resolveCliSocketPaths,
  resolveLegacyDataDir,
  resolveNakhodaPaths,
} from "@nakhoda/shared/paths";
import { adoptLegacyDataDir, rewriteLegacyPaths } from "../src/legacyDataDir.js";
import { CLI_PATH_ENV, prepareCliBinDir } from "../src/cliBin.js";
import { createCheckpoint, listCheckpoints, restoreCheckpoint } from "../src/git/checkpoints.js";
import { DataStore } from "../src/store.js";
import { TmuxBackend } from "../src/runtime/tmux.js";
import { git, initRepo } from "./gitFixtures.js";

async function exists(p: string): Promise<boolean> {
  return fs.lstat(p).then(
    () => true,
    () => false
  );
}

describe("jidoka → nakhoda upgrade compatibility", () => {
  let tmp: string;

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-legacy-")));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  describe("adoptLegacyEnv", () => {
    it("moves JIDOKA_* to NAKHODA_* and removes the old names", () => {
      const env: NodeJS.ProcessEnv = { JIDOKA_PORT: "4000", JIDOKA_TOKEN: "old", NAKHODA_TOKEN: "new", PATH: "/bin" };
      const result = adoptLegacyEnv(env);
      expect(env).toEqual({ NAKHODA_PORT: "4000", NAKHODA_TOKEN: "new", PATH: "/bin" });
      expect(result).toEqual({ adopted: ["JIDOKA_PORT"], shadowed: ["JIDOKA_TOKEN"] });
    });

    it("is a no-op without legacy vars", () => {
      const env: NodeJS.ProcessEnv = { NAKHODA_PORT: "1" };
      expect(adoptLegacyEnv(env)).toEqual({ adopted: [], shadowed: [] });
      expect(env).toEqual({ NAKHODA_PORT: "1" });
    });
  });

  describe("path resolution", () => {
    it("derives the legacy dir from the same XDG rules, and none for a pinned dir", () => {
      const env = { XDG_DATA_HOME: "/xdg" };
      expect(resolveLegacyDataDir(undefined, env, "linux")).toBe("/xdg/jidoka");
      expect(resolveNakhodaPaths(undefined, env, "linux").dataDir).toBe("/xdg/nakhoda");
      expect(resolveLegacyDataDir(undefined, { NAKHODA_DATA: "/pinned" }, "linux")).toBeNull();
      expect(resolveLegacyDataDir("/explicit", {}, "darwin")).toBeNull();
      expect(resolveLegacyDataDir(undefined, {}, "darwin")).toBe(path.join(os.homedir(), ".local", "share", "jidoka"));
    });

    it("has the CLI try an inherited socket first, then the default", () => {
      const old = path.join(tmp, "jidoka.sock");
      const fallback = path.join(tmp, "nakhoda.sock");
      expect(resolveCliSocketPaths({ NAKHODA_SOCKET: old, NAKHODA_DATA: tmp })).toEqual([old, fallback]);
      expect(resolveCliSocketPaths({ NAKHODA_SOCKET: fallback, NAKHODA_DATA: tmp })).toEqual([fallback]);
      // An isolated instance's agent must never reach the default daemon when its own one is dead.
      const isolated = path.join(tmp, "other", "nakhoda.sock");
      expect(resolveCliSocketPaths({ NAKHODA_SOCKET: isolated, NAKHODA_DATA: tmp })).toEqual([isolated]);
      expect(resolveCliSocketPaths({ NAKHODA_DATA: tmp })).toEqual([fallback]);
    });
  });

  describe("adoptLegacyDataDir", () => {
    it("moves the old dir and leaves a relative symlink for running 0.2 sessions", async () => {
      const legacy = path.join(tmp, "jidoka");
      const next = path.join(tmp, "nakhoda");
      await fs.mkdir(path.join(legacy, "memory"), { recursive: true });
      await fs.writeFile(path.join(legacy, "memory", "lead.md"), "notes");

      await expect(adoptLegacyDataDir(legacy, next)).resolves.toBe(legacy);
      await expect(fs.readFile(path.join(next, "memory", "lead.md"), "utf8")).resolves.toBe("notes");
      await expect(fs.readlink(legacy)).resolves.toBe("nakhoda");
      await expect(fs.readFile(path.join(legacy, "memory", "lead.md"), "utf8")).resolves.toBe("notes");

      // Later starts: the old path is our symlink, so nothing moves but paths under it are still repointed.
      await expect(adoptLegacyDataDir(legacy, next)).resolves.toBe(legacy);
      await expect(fs.readlink(legacy)).resolves.toBe("nakhoda");

      // A link to somewhere else, or a dangling one, is not ours.
      const elsewhere = path.join(tmp, "elsewhere");
      await fs.mkdir(elsewhere);
      await expect(adoptLegacyDataDir(legacy, elsewhere)).resolves.toBeNull();
      await fs.rm(next, { recursive: true });
      await expect(adoptLegacyDataDir(legacy, next)).resolves.toBeNull();
    });

    it("never merges when both dirs exist", async () => {
      const legacy = path.join(tmp, "jidoka");
      const next = path.join(tmp, "nakhoda");
      await fs.mkdir(legacy);
      await fs.mkdir(next);
      await expect(adoptLegacyDataDir(legacy, next)).resolves.toBeNull();
      expect((await fs.lstat(legacy)).isDirectory()).toBe(true);
    });

    it("does nothing without a legacy dir", async () => {
      await expect(adoptLegacyDataDir(null, path.join(tmp, "nakhoda"))).resolves.toBeNull();
      await expect(adoptLegacyDataDir(path.join(tmp, "missing"), path.join(tmp, "nakhoda"))).resolves.toBeNull();
      expect(await exists(path.join(tmp, "nakhoda"))).toBe(false);
    });
  });

  describe("rewriteLegacyPaths", () => {
    it("rewrites only paths inside the old dir", () => {
      const state = {
        crew: [{ memoryPath: "/d/jidoka/memory/a.md" }, { memoryPath: "/d/jidoka-other/x" }],
        cwd: "/d/jidoka",
        n: 3,
      };
      const { value, rewritten } = rewriteLegacyPaths(state, "/d/jidoka", "/d/nakhoda");
      expect(rewritten).toBe(2);
      expect(value).toEqual({
        crew: [{ memoryPath: "/d/nakhoda/memory/a.md" }, { memoryPath: "/d/jidoka-other/x" }],
        cwd: "/d/nakhoda",
        n: 3,
      });
    });
  });

  describe("DataStore", () => {
    it("adopts a 0.2 data dir on init and repoints stored paths", async () => {
      vi.stubEnv("NAKHODA_DATA", undefined);
      vi.stubEnv("NAKHODA_TOKEN", undefined);
      // os.homedir() follows HOME, and with no XDG vars Linux and macOS both use ~/.local/share.
      vi.stubEnv("HOME", tmp);
      vi.stubEnv("XDG_DATA_HOME", undefined);
      vi.stubEnv("XDG_RUNTIME_DIR", undefined);
      const share = path.join(tmp, ".local", "share");
      const legacy = path.join(share, "jidoka");
      await fs.mkdir(path.join(legacy, "memory"), { recursive: true });
      const memoryPath = path.join(legacy, "memory", "jidoka-lead.md");
      await fs.writeFile(memoryPath, "# lead");
      const crew = [{ id: "crew-1", name: "Rina", role: "lead", avatarColor: "#000", engine: "claude", defaultCwd: tmp,
        personality: { verbosity: 3, formality: 3, warmth: 3, directness: 3, humor: 3 }, memoryPath, createdAt: 1,
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }];
      await fs.writeFile(path.join(legacy, "state.json"), JSON.stringify({ workspaces: [], crew, jobs: [], schedules: [] }));

      const store = new DataStore();
      await store.init();

      const next = path.join(share, "nakhoda");
      expect(store.dataDir).toBe(next);
      expect(store.getState().crew[0].memoryPath).toBe(path.join(next, "memory", "jidoka-lead.md"));
      const saved = JSON.parse(await fs.readFile(path.join(next, "state.json"), "utf8")) as { crew: Array<{ memoryPath: string }> };
      expect(saved.crew[0].memoryPath).toBe(path.join(next, "memory", "jidoka-lead.md"));
      await expect(fs.readlink(legacy)).resolves.toBe("nakhoda");

      // A crash before that flush leaves old paths behind: the next start still repoints them.
      const stale = JSON.parse(await fs.readFile(path.join(next, "state.json"), "utf8")) as { crew: Array<{ memoryPath: string }> };
      stale.crew[0].memoryPath = memoryPath;
      await fs.writeFile(path.join(next, "state.json"), JSON.stringify(stale));
      const again = new DataStore();
      await again.init();
      expect(again.getState().crew[0].memoryPath).toBe(path.join(next, "memory", "jidoka-lead.md"));
      expect(again.legacySocketPath).toBe(path.join(legacy, "jidoka.sock"));
    });
  });

  describe("prepareCliBinDir", () => {
    let cli: string;

    beforeEach(async () => {
      cli = path.join(tmp, "nakhoda-cli");
      await fs.writeFile(cli, "#!/bin/sh\n", { mode: 0o755 });
      vi.stubEnv(CLI_PATH_ENV, cli);
    });

    it("links bin/jidoka only while 0.2 sessions are alive, then removes it", async () => {
      const data = path.join(tmp, "data");
      await prepareCliBinDir(data, { legacyLink: true });
      await expect(fs.readlink(path.join(data, "bin", "jidoka"))).resolves.toBe(cli);
      await expect(fs.readlink(path.join(data, "bin", "nakhoda"))).resolves.toBe(cli);

      await prepareCliBinDir(data);
      expect(await exists(path.join(data, "bin", "jidoka"))).toBe(false);
      await expect(fs.readlink(path.join(data, "bin", "nakhoda"))).resolves.toBe(cli);
    });
  });

  describe("TmuxBackend.adoptLegacySocket", () => {
    it("keeps a pinned socket", async () => {
      vi.stubEnv("NAKHODA_TMUX_SOCKET", "pinned");
      const tmux = new TmuxBackend();
      await expect(tmux.adoptLegacySocket()).resolves.toBe(false);
      expect(tmux.getSocketName()).toBe("pinned");
    });

    async function fakeTmux(script: string): Promise<TmuxBackend> {
      const bin = path.join(tmp, "tmux");
      await fs.writeFile(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      vi.stubEnv("NAKHODA_TMUX_SOCKET", "");
      const tmux = new TmuxBackend();
      vi.spyOn(tmux, "ensureSupported").mockResolvedValue(bin);
      return tmux;
    }

    it("stays on the jidoka server while it still has sessions", async () => {
      const tmux = await fakeTmux('[ "$2" = jidoka ] && printf "a\\nb\\n"');
      await expect(tmux.adoptLegacySocket()).resolves.toBe(true);
      expect(tmux.getSocketName()).toBe("jidoka");
    });

    it("moves on when the jidoka server is empty, absent or tmux is unusable", async () => {
      const empty = await fakeTmux("exit 0");
      await expect(empty.adoptLegacySocket()).resolves.toBe(false);
      expect(empty.getSocketName()).toBe("nakhoda");

      const absent = await fakeTmux("echo 'no server running' >&2; exit 1");
      await expect(absent.adoptLegacySocket()).resolves.toBe(false);

      const missing = new TmuxBackend();
      vi.spyOn(missing, "ensureSupported").mockRejectedValue(new Error("tmux not found"));
      await expect(missing.adoptLegacySocket()).resolves.toBe(false);
    });
  });

  describe("legacy env adoption at daemon start", () => {
    it("adopts JIDOKA_* names and warns about shadowed ones", async () => {
      const writes = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      vi.stubEnv("JIDOKA_ONLY_OLD", "1");
      vi.stubEnv("JIDOKA_BOTH", "old");
      vi.stubEnv("NAKHODA_BOTH", "new");
      vi.resetModules();
      await import("../src/legacyEnv.js");
      expect(process.env.NAKHODA_ONLY_OLD).toBe("1");
      expect(process.env.NAKHODA_BOTH).toBe("new");
      expect(process.env.JIDOKA_ONLY_OLD).toBeUndefined();
      const events = writes.mock.calls.map((c) => String(c[0]));
      expect(events.some((e) => e.includes("legacy_env_adopted"))).toBe(true);
      expect(events.some((e) => e.includes("legacy_env_ignored"))).toBe(true);
      delete process.env.NAKHODA_ONLY_OLD;
    });
  });

  describe("checkpoints", { timeout: 30_000 }, () => {
    let repo: string;

    beforeEach(async () => {
      vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
      repo = path.join(tmp, "repo");
      await fs.mkdir(repo);
      initRepo(repo, { branch: "main" });
      await fs.writeFile(path.join(repo, "a.txt"), "v1\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "init");
    });

    it("moves 0.2 refs under refs/nakhoda and keeps them restorable", async () => {
      // Make a checkpoint the 0.3 way, then move it to where 0.2 stored it.
      const cp = await createCheckpoint(repo, "ws-1", "from 0.2");
      git(repo, "update-ref", "refs/jidoka/checkpoints/ws-1/1", cp.commit);
      git(repo, "update-ref", "-d", cp.ref);

      const list = await listCheckpoints(repo, "ws-1");
      expect(list.map((c) => [c.id, c.ref, c.label])).toEqual([[1, "refs/nakhoda/checkpoints/ws-1/1", "from 0.2"]]);
      expect(git(repo, "for-each-ref", "refs/jidoka/")).toBe("");

      await fs.writeFile(path.join(repo, "a.txt"), "v2\n");
      await restoreCheckpoint(repo, "ws-1", 1);
      await expect(fs.readFile(path.join(repo, "a.txt"), "utf8")).resolves.toBe("v1\n");
    });

    it("keeps the old refs when the new ones already exist", async () => {
      const cp = await createCheckpoint(repo, "ws-2", "new");
      git(repo, "update-ref", "refs/jidoka/checkpoints/ws-2/1", cp.commit);

      const list = await listCheckpoints(repo, "ws-2");
      expect(list).toHaveLength(1);
      expect(git(repo, "for-each-ref", "--format=%(refname)", "refs/jidoka/").trim()).toBe("refs/jidoka/checkpoints/ws-2/1");
    });
  });
});
