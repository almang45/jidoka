import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpsManager } from "../src/ops/index.js";
import { createJidokaWorktree } from "../src/git/worktree.js";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

async function makeRepo(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(dir, "f.txt"), "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
}

describe("Worktree Board", { timeout: 30_000 }, () => {
  let tmp: string;

  beforeEach(async () => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-ops-")));
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("discovers .jidoka/worktrees under the scan roots and flags them as Jidoka-managed", async () => {
    const roots = path.join(tmp, "roots");
    const repo = path.join(roots, "proj");
    await makeRepo(repo);
    await createJidokaWorktree({ cwd: repo, name: "agent", fallbackSlug: "x" });
    vi.stubEnv("JIDOKA_WORKTREE_ROOTS", roots);

    const repos = await new OpsManager().readWorktrees(true);
    expect(repos.map((r) => r.path)).toEqual([repo]);
    const items = repos[0].worktrees;
    expect(items.find((w) => w.isMain)?.jidoka).toBeUndefined();
    expect(items.find((w) => w.branch === "jidoka/agent")).toMatchObject({ jidoka: true, dirty: 0 });
  });

  it("always lists repos hosting workspace worktrees, rescanning when that set changes", async () => {
    vi.stubEnv("JIDOKA_WORKTREE_ROOTS", path.join(tmp, "empty-root"));
    await fs.mkdir(path.join(tmp, "empty-root"));
    const a = path.join(tmp, "a");
    const b = path.join(tmp, "b");
    await makeRepo(a);
    await makeRepo(b);
    const ops = new OpsManager();

    expect(await ops.readWorktrees(false)).toEqual([]);
    expect((await ops.readWorktrees(false, [a, a])).map((r) => r.path)).toEqual([a]);
    // An unchanged set within the cache window is served from cache.
    const cached = await ops.readWorktrees(false, [a]);
    expect(cached.map((r) => r.path)).toEqual([a]);
    expect((await ops.readWorktrees(false, [b, a])).map((r) => r.path).sort((x, y) => x.localeCompare(y))).toEqual([a, b]);
  });
});
