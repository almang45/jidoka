import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckpointError, createCheckpoint, listCheckpoints, restoreCheckpoint } from "../src/git/checkpoints.js";
import { agentCwdIn, createNakhodaWorktree, mainWorktreeOf, removeNakhodaWorktree } from "../src/git/worktree.js";
import { git, initRepo } from "./gitFixtures.js";

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, "utf8");
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false
  );
}

/** A nested repository at `dir`, optionally with one commit. */
async function nestedRepo(dir: string, opts: { commit: boolean }): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  initRepo(dir);
  await write(path.join(dir, "inner.txt"), "inner\n");
  if (opts.commit) {
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "inner");
  }
}

describe("git edge cases", { timeout: 60_000 }, () => {
  let tmp: string;
  let repo: string;

  beforeEach(async () => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-edge-")));
    repo = path.join(tmp, "repo");
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
    await write(path.join(repo, "README.md"), "hello\n");
    await write(path.join(repo, "src", "a.txt"), "a1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  describe("worktrees created from inside a linked worktree", () => {
    it("go under the main worktree, branch from the caller's HEAD and keep the sub-directory", async () => {
      const parent = await createNakhodaWorktree({ cwd: repo, name: "parent", fallbackSlug: "x" });
      await write(path.join(parent.worktree.path, "src", "p.txt"), "p\n");
      git(parent.worktree.path, "add", "-A");
      git(parent.worktree.path, "commit", "-q", "-m", "parent work");
      const parentHead = git(parent.worktree.path, "rev-parse", "HEAD").trim();

      const child = await createNakhodaWorktree({ cwd: path.join(parent.worktree.path, "src"), name: "child", fallbackSlug: "x" });

      expect(child.worktree.repoRoot).toBe(repo);
      expect(child.worktree.path).toBe(path.join(repo, ".nakhoda", "worktrees", "child"));
      expect(child.worktree.baseCommit).toBe(parentHead);
      expect(child.agentCwd).toBe(path.join(child.worktree.path, "src"));

      // Removing the parent must not take the child with it.
      git(parent.worktree.path, "status", "--porcelain");
      expect((await removeNakhodaWorktree(parent.worktree)).removed).toBe(true);
      expect(await exists(path.join(child.worktree.path, "src", "p.txt"))).toBe(true);
    });

    it("maps the agent cwd relative to the caller's checkout, falling back to the worktree root", async () => {
      const { worktree } = await createNakhodaWorktree({ cwd: repo, name: "map", fallbackSlug: "x" });
      expect(await agentCwdIn(worktree, path.join(repo, "src"))).toBe(path.join(worktree.path, "src"));
      expect(await agentCwdIn(worktree, path.join(tmp, "missing"))).toBe(worktree.path);
    });

    it("keeps the given top level for a bare repository", async () => {
      const bare = path.join(tmp, "bare.git");
      git(tmp, "clone", "-q", "--bare", repo, bare);
      const linked = path.join(tmp, "linked");
      git(bare, "worktree", "add", "-q", linked, "main");
      const linkedTop = await fs.realpath(linked);
      expect(await mainWorktreeOf(linkedTop)).toBe(linkedTop);
      expect(await mainWorktreeOf(repo)).toBe(repo);
    });
  });

  it("serializes concurrent worktree creation for one repository", async () => {
    const results = await Promise.all(
      [1, 2, 3].map(() => createNakhodaWorktree({ cwd: repo, name: "same", fallbackSlug: "x" }))
    );
    expect(results.map((r) => r.worktree.branch).sort((a, b) => a.localeCompare(b))).toEqual([
      "nakhoda/same",
      "nakhoda/same-2",
      "nakhoda/same-3",
    ]);
  });

  describe("nested repositories", () => {
    it("snapshots a work tree that contains untracked embedded repos, with or without commits", async () => {
      await nestedRepo(path.join(repo, "empty-nested"), { commit: false });
      await nestedRepo(path.join(repo, "nested"), { commit: true });
      await write(path.join(repo, "new.txt"), "x\n");
      const cp = await createCheckpoint(repo, "ws-test", "with nested");
      const files = git(repo, "ls-tree", "-r", "--name-only", cp.tree).split("\n").filter(Boolean);
      expect(files).toContain("new.txt");
      expect(files.some((f) => f.startsWith("nested") || f.startsWith("empty-nested"))).toBe(false);
    });

    it("rollback keeps a nested repo added (as a gitlink) since the checkpoint", async () => {
      const cp = await createCheckpoint(repo, "ws-test", "before nested");
      await nestedRepo(path.join(repo, "sub"), { commit: true });
      git(repo, "add", "sub");
      await write(path.join(repo, "added.txt"), "x\n");

      const res = await restoreCheckpoint(repo, "ws-test", cp.id);

      expect(git(repo, "ls-tree", res.preRollback.tree, "sub")).toMatch(/^160000 commit /);
      expect(await fs.readFile(path.join(repo, "sub", "inner.txt"), "utf8")).toBe("inner\n");
      expect(await exists(path.join(repo, "sub", ".git"))).toBe(true);
      expect(await exists(path.join(repo, "added.txt"))).toBe(false);
      expect(res.deletedFiles).toBe(1);
      expect(res.skippedPaths).toEqual(["sub (kept: nested repository)"]);
    });

    it("never lets checkout replace a nested repo that now sits where the checkpoint had a file", async () => {
      await write(path.join(repo, "thing"), "file\n");
      const cp = await createCheckpoint(repo, "ws-test", "thing is a file");
      await fs.rm(path.join(repo, "thing"));
      await nestedRepo(path.join(repo, "thing"), { commit: false });
      await write(path.join(repo, "src", "a.txt"), "broken\n");

      const res = await restoreCheckpoint(repo, "ws-test", cp.id);

      expect(await fs.readFile(path.join(repo, "thing", "inner.txt"), "utf8")).toBe("inner\n");
      expect(await fs.readFile(path.join(repo, "src", "a.txt"), "utf8")).toBe("a1\n");
      expect(res.skippedPaths).toEqual(["thing (not restored: a directory is in the way)"]);
    });

    it("skips files whose parent directory is now an ignored file", async () => {
      await write(path.join(repo, ".gitignore"), "cache\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "ignore cache");
      // The checkpoint has cache/x (force-added); on disk `cache` becomes an ignored regular file.
      await write(path.join(repo, "cache", "x"), "old\n");
      git(repo, "add", "-f", "cache/x");
      const cp = await createCheckpoint(repo, "ws-test", "cache dir");
      git(repo, "rm", "-q", "--cached", "cache/x");
      await fs.rm(path.join(repo, "cache"), { recursive: true });
      await write(path.join(repo, "cache"), "ignored file\n");

      const res = await restoreCheckpoint(repo, "ws-test", cp.id);

      expect(await fs.readFile(path.join(repo, "cache"), "utf8")).toBe("ignored file\n");
      expect(res.skippedPaths).toEqual(["cache/x (not restored: cache is not a directory)"]);
    });
  });

  it("restoring the oldest checkpoint at the limit keeps it and the pre-rollback checkpoint", async () => {
    vi.stubEnv("NAKHODA_MAX_CHECKPOINTS", "3");
    for (let i = 1; i <= 3; i++) {
      await write(path.join(repo, "src", "a.txt"), `v${i}\n`);
      await createCheckpoint(repo, "ws-test", `cp${i}`);
    }
    const res = await restoreCheckpoint(repo, "ws-test", 1);
    expect(await fs.readFile(path.join(repo, "src", "a.txt"), "utf8")).toBe("v1\n");
    expect(res.preRollback.id).toBe(4);
    expect((await listCheckpoints(repo, "ws-test")).map((c) => c.id)).toEqual([1, 3, 4]);
    // Undo still works: the pre-rollback checkpoint survived pruning.
    await restoreCheckpoint(repo, "ws-test", 4);
    expect(await fs.readFile(path.join(repo, "src", "a.txt"), "utf8")).toBe("v3\n");
  });

  it("saves now-ignored files the rollback overwrites in the pre-rollback checkpoint", async () => {
    await write(path.join(repo, "local.env"), "old secret\n");
    const cp = await createCheckpoint(repo, "ws-test", "env untracked");
    await write(path.join(repo, ".gitignore"), "*.env\n");
    await write(path.join(repo, "local.env"), "new secret\n");

    const res = await restoreCheckpoint(repo, "ws-test", cp.id);

    expect(await fs.readFile(path.join(repo, "local.env"), "utf8")).toBe("old secret\n");
    expect(git(repo, "show", `${res.preRollback.tree}:local.env`)).toBe("new secret\n");
    expect(await exists(path.join(repo, ".gitignore"))).toBe(false);

    await restoreCheckpoint(repo, "ws-test", res.preRollback.id);
    expect(await fs.readFile(path.join(repo, "local.env"), "utf8")).toBe("new secret\n");
    expect(await fs.readFile(path.join(repo, ".gitignore"), "utf8")).toBe("*.env\n");
  });

  it("sees a same-size edit made in the index's last timestamp tick (racy-git)", async () => {
    git(repo, "config", "core.trustctime", "false");
    // Same size, same mtime as the index entry, and the index written in that same tick: only a racy check catches it.
    const handle = await fs.open(path.join(repo, "src", "a.txt"), "r+");
    let mtime: Date;
    try {
      mtime = (await handle.stat()).mtime;
      await handle.write("zz\n", 0, "utf8");
      await handle.utimes(mtime, mtime);
    } finally {
      await handle.close();
    }
    await fs.utimes(path.join(repo, ".git", "index"), mtime, mtime);
    const cp = await createCheckpoint(repo, "ws-test", "racy");
    expect(git(repo, "show", `${cp.tree}:src/a.txt`)).toBe("zz\n");
  });

  it("names NAKHODA_SSH_AUTH_SOCK when signing fails", async () => {
    git(repo, "config", "commit.gpgsign", "true");
    git(repo, "config", "gpg.program", "false");
    const err: unknown = await createCheckpoint(repo, "ws-test", "must sign").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CheckpointError);
    expect((err as Error).message).toMatch(/NAKHODA_SSH_AUTH_SOCK/);
  });
});
