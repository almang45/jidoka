import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "@nakhoda/shared";
import { OpsManager, emptyInfra } from "../src/ops/index.js";

describe("OpsManager built-in mods", () => {
  let home: string;
  let andonDir: string;

  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-mods-")));
    andonDir = path.join(home, ".cache", "claude-andon", "sessions");
    vi.spyOn(os, "homedir").mockReturnValue(home);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
  });

  const ws = { id: "ws-1", status: "working", needsAttention: false, cwd: "/", engine: "claude", backend: "tmux" } as Workspace;

  it("does not poll switched-off mods and returns empty values for them", async () => {
    const ops = new OpsManager();
    const infra = vi.spyOn(ops, "readInfra");
    const bgJobs = vi.spyOn(ops, "readBgJobs");
    const bots = vi.spyOn(ops, "readBots");
    const worktrees = vi.spyOn(ops, "readWorktrees");
    const snap = await ops.snapshot([ws], { disabledMods: ["infra", "bgJobs", "bots", "worktrees"] });
    expect(infra).not.toHaveBeenCalled();
    expect(bgJobs).not.toHaveBeenCalled();
    expect(bots).not.toHaveBeenCalled();
    expect(worktrees).not.toHaveBeenCalled();
    expect(snap).toMatchObject({
      infra: emptyInfra(),
      bgJobs: [],
      bots: [],
      botsUnavailableReason: null,
      worktrees: [],
      disabledMods: ["infra", "bgJobs", "bots", "worktrees"],
    });
    expect(snap.andon.lamp).toBe("yellow");
  });

  it("andon off keeps the lamp but removes our bridge files and leaves others alone", async () => {
    const ops = new OpsManager();
    await ops.syncAndonBridge([ws]);
    await fs.writeFile(path.join(andonDir, "other-tool.json"), "{}");
    expect((await fs.readdir(andonDir)).sort()).toEqual(["nakhoda-ws-1.json", "other-tool.json"]);

    const andon = await ops.syncAndonBridge([ws], false);
    expect(andon.lamp).toBe("yellow");
    expect(await fs.readdir(andonDir)).toEqual(["other-tool.json"]);
  });

  it("andon off does not create the bridge directory", async () => {
    await new OpsManager().syncAndonBridge([ws], false);
    await expect(fs.stat(andonDir)).rejects.toThrow();
  });
});
