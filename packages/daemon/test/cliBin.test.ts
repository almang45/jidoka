import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveHookCommand } from "../src/agentStatus/claudeHooks.js";
import {
  CLI_PATH_ENV,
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
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-cli-")));
    cli = path.join(dir, "jidoka-cli");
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
      ["relative", () => "bin/jidoka-cli"],
      ["missing", () => "/nonexistent/jidoka-cli"],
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

  it("links <dataDir>/bin/jidoka to the CLI and replaces a stale link", async () => {
    const data = path.join(dir, "data");
    const other = path.join(dir, "old-cli");
    await fs.writeFile(other, "#!/bin/sh\n", { mode: 0o755 });
    await linkCliIntoDataDir(data, other);

    const binDir = await linkCliIntoDataDir(data, cli);

    expect(binDir).toBe(path.join(data, "bin"));
    expect(await fs.readlink(path.join(binDir, "jidoka"))).toBe(cli);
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
    it("prefers JIDOKA_HOOK_COMMAND, then the bundled sidecar", async () => {
      const override = path.join(dir, "override");
      await fs.writeFile(override, "#!/bin/sh\n", { mode: 0o755 });
      vi.stubEnv(CLI_PATH_ENV, cli);
      vi.stubEnv("JIDOKA_HOOK_COMMAND", override);
      await expect(resolveHookCommand()).resolves.toBe(`'${override}'`);

      vi.stubEnv("JIDOKA_HOOK_COMMAND", "");
      await expect(resolveHookCommand()).resolves.toBe(`'${cli}'`);
    });

    it("refuses a non-executable override instead of falling back", async () => {
      const plain = path.join(dir, "plain");
      await fs.writeFile(plain, "x", { mode: 0o644 });
      vi.stubEnv(CLI_PATH_ENV, cli);
      vi.stubEnv("JIDOKA_HOOK_COMMAND", plain);
      await expect(resolveHookCommand()).resolves.toBeNull();
    });

    it("ignores an invalid sidecar path and falls through to the other sources", async () => {
      vi.stubEnv(CLI_PATH_ENV, path.join(dir, "missing"));
      const resolved = await resolveHookCommand();
      expect(resolved ?? "").not.toContain("missing");
    });
  });
});
