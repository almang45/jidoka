import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveHookCommand } from "../src/agentStatus/claudeHooks.js";
import {
  CLI_PATH_ENV,
  cliLinkPath,
  ensureCliLink,
  linkCliIntoDataDir,
  prepareCliBinDir,
  validateCliExecutable,
} from "../src/cliBin.js";
import { buildAgentEnv } from "../src/runtime/engines.js";

describe("bundled CLI resolution", () => {
  let dir: string;
  let cli: string;

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // Hermetic: ignore whatever the developer's or CI shell exports; unstubEnvs restores them after.
    vi.stubEnv(CLI_PATH_ENV, undefined);
    vi.stubEnv("NAKHODA_HOOK_COMMAND", undefined);
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-cli-")));
    cli = path.join(dir, "nakhoda-cli");
    await fs.writeFile(cli, "#!/bin/sh\n", { mode: 0o755 });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe("validateCliExecutable", () => {
    it("accepts an absolute executable regular file", async () => {
      await expect(validateCliExecutable(cli)).resolves.toBe(cli);
    });

    it("resolves symlinks to the real file", async () => {
      const link = path.join(dir, "link");
      await fs.symlink(cli, link);
      await expect(validateCliExecutable(link)).resolves.toBe(cli);
    });

    it.each([
      ["unset", () => undefined],
      ["empty", () => "  "],
      ["relative", () => "bin/nakhoda-cli"],
      ["missing", () => "/nonexistent/nakhoda-cli"],
    ])("rejects %s paths", async (_label, value) => {
      await expect(validateCliExecutable(value())).resolves.toBeNull();
    });

    it("rejects directories and non-executable files", async () => {
      await expect(validateCliExecutable(dir)).resolves.toBeNull();
      const plain = path.join(dir, "plain");
      await fs.writeFile(plain, "x", { mode: 0o644 });
      await expect(validateCliExecutable(plain)).resolves.toBeNull();
    });
  });

  it("links <dataDir>/bin/nakhoda to the CLI and replaces a stale link", async () => {
    const data = path.join(dir, "data");
    const other = path.join(dir, "old-cli");
    await fs.writeFile(other, "#!/bin/sh\n", { mode: 0o755 });
    await linkCliIntoDataDir(data, other);

    const binDir = await linkCliIntoDataDir(data, cli);

    expect(binDir).toBe(path.join(data, "bin"));
    expect(await fs.readlink(path.join(binDir, "nakhoda"))).toBe(cli);
    expect((await fs.stat(binDir)).mode & 0o777).toBe(0o700);
  });

  it("prepares the bin dir only when the desktop shell passed a valid CLI path", async () => {
    const data = path.join(dir, "data");
    await expect(prepareCliBinDir(data)).resolves.toBeNull();
    vi.stubEnv(CLI_PATH_ENV, "relative/cli");
    await expect(prepareCliBinDir(data)).resolves.toBeNull();
    vi.stubEnv(CLI_PATH_ENV, cli);
    await expect(prepareCliBinDir(data)).resolves.toBe(path.join(data, "bin"));
  });

  describe("ensureCliLink", () => {
    it("creates the link, keeps a current one and repoints a stale one", async () => {
      const data = path.join(dir, "data");
      const link = cliLinkPath(data);
      await expect(ensureCliLink(data, cli)).resolves.toBe(link);
      const firstIno = (await fs.lstat(link)).ino;
      await expect(ensureCliLink(data, cli)).resolves.toBe(link);
      expect((await fs.lstat(link)).ino).toBe(firstIno);

      const updated = path.join(dir, "new-cli");
      await fs.writeFile(updated, "#!/bin/sh\n", { mode: 0o755 });
      await expect(ensureCliLink(data, updated)).resolves.toBe(link);
      expect(await fs.readlink(link)).toBe(updated);
    });

    it("replaces a regular file left where the link belongs", async () => {
      const data = path.join(dir, "data");
      await fs.mkdir(path.join(data, "bin"), { recursive: true });
      await fs.writeFile(cliLinkPath(data), "stale");
      await expect(ensureCliLink(data, cli)).resolves.toBe(cliLinkPath(data));
      expect(await fs.readlink(cliLinkPath(data))).toBe(cli);
    });

    it("returns null when the data dir cannot hold the link", async () => {
      const blocker = path.join(dir, "file");
      await fs.writeFile(blocker, "x");
      await expect(ensureCliLink(blocker, cli)).resolves.toBeNull();
    });
  });

  it("puts the CLI bin dir first on agents' PATH", () => {
    const env = buildAgentEnv({
      engine: "shell",
      workspaceId: "ws-00000000",
      socketPath: "/tmp/s.sock",
      serverUrl: "http://127.0.0.1:1",
      cliBinDir: "/data/bin",
    });
    expect(env.PATH.split(":")[0]).toBe("/data/bin");
  });

  describe("resolveHookCommand", () => {
    let data: string;

    beforeEach(() => {
      data = path.join(dir, "data");
    });

    it("prefers NAKHODA_HOOK_COMMAND, then the bundled sidecar via the stable data-dir link", async () => {
      const override = path.join(dir, "override");
      await fs.writeFile(override, "#!/bin/sh\n", { mode: 0o755 });
      vi.stubEnv(CLI_PATH_ENV, cli);
      vi.stubEnv("NAKHODA_HOOK_COMMAND", override);
      await expect(resolveHookCommand(data)).resolves.toBe(`'${override}'`);

      vi.stubEnv("NAKHODA_HOOK_COMMAND", "");
      await expect(resolveHookCommand(data)).resolves.toBe(`'${cliLinkPath(data)}'`);
      expect(await fs.readlink(cliLinkPath(data))).toBe(cli);
    });

    it("keeps the same hook command when the bundled CLI moves, repointing the link", async () => {
      vi.stubEnv(CLI_PATH_ENV, cli);
      const before = await resolveHookCommand(data);
      const moved = path.join(dir, "moved-cli");
      await fs.rename(cli, moved);
      vi.stubEnv(CLI_PATH_ENV, moved);

      await expect(resolveHookCommand(data)).resolves.toBe(before);
      expect(await fs.readlink(cliLinkPath(data))).toBe(moved);
    });

    it("falls back to the bundled CLI path when the link cannot be created", async () => {
      const blocker = path.join(dir, "file");
      await fs.writeFile(blocker, "x");
      vi.stubEnv(CLI_PATH_ENV, cli);
      await expect(resolveHookCommand(blocker)).resolves.toBe(`'${cli}'`);
    });

    it("refuses a non-executable override instead of falling back", async () => {
      const plain = path.join(dir, "plain");
      await fs.writeFile(plain, "x", { mode: 0o644 });
      vi.stubEnv(CLI_PATH_ENV, cli);
      vi.stubEnv("NAKHODA_HOOK_COMMAND", plain);
      await expect(resolveHookCommand(data)).resolves.toBeNull();
    });

    it("ignores an invalid sidecar path and falls through to the other sources", async () => {
      vi.stubEnv(CLI_PATH_ENV, path.join(dir, "missing"));
      const resolved = await resolveHookCommand(data);
      expect(resolved ?? "").not.toContain("missing");
    });
  });
});
