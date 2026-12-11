import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CheckpointError,
  createCheckpoint,
  deleteAllCheckpoints,
  listCheckpoints,
  normalizeLabel,
  parseCheckpointId,
  pruneCheckpoints,
  restoreCheckpoint,
} from "../src/git/checkpoints.js";
import { createNakhodaWorktree, ensureNakhodaExcluded, gitTopLevel, removeNakhodaWorktree, slugify } from "../src/git/worktree.js";
import { GitCommandError, resolveGitBin, runGit, tryGit } from "../src/git/gitExec.js";
import { autoCheckpoint, nakhodaWorktreeRepos, releaseWorkspaceGit } from "../src/git/workspaceGit.js";
import type { Workspace } from "@nakhoda/shared";
import { ValidationError } from "../src/runtime/engines.js";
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

// Each git spawn costs ~100ms on some hosts and a rollback runs about twenty of them.
describe("git worktrees and checkpoints", { timeout: 30_000 }, () => {
  let tmp: string;
  let repo: string;

  beforeEach(async () => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-git-")));
    repo = path.join(tmp, "repo");
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
    await write(path.join(repo, "README.md"), "hello\n");
    await write(path.join(repo, "src", "a.txt"), "a1\n");
    await write(path.join(repo, ".gitignore"), "node_modules/\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  describe("worktrees", () => {
    it("creates a worktree on nakhoda/<slug> from HEAD and excludes .nakhoda/ without editing .gitignore", async () => {
      const head = git(repo, "rev-parse", "HEAD").trim();
      const { worktree, agentCwd } = await createNakhodaWorktree({ cwd: repo, name: "Fix Auth Bug!", fallbackSlug: "ws-1" });

      expect(worktree.path).toBe(path.join(repo, ".nakhoda", "worktrees", "fix-auth-bug"));
      expect(worktree.branch).toBe("nakhoda/fix-auth-bug");
      expect(worktree.baseCommit).toBe(head);
      expect(worktree.repoRoot).toBe(repo);
      expect(agentCwd).toBe(worktree.path);
      expect(git(worktree.path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("nakhoda/fix-auth-bug");
      expect(await fs.readFile(path.join(repo, ".git", "info", "exclude"), "utf8")).toMatch(/^\.nakhoda\/$/m);
      expect(await fs.readFile(path.join(repo, ".gitignore"), "utf8")).toBe("node_modules/\n");
      // The main checkout must not see the worktree as untracked noise.
      expect(git(repo, "status", "--porcelain")).toBe("");
    });

    it("keeps the caller's sub-directory as the agent cwd", async () => {
      const { worktree, agentCwd } = await createNakhodaWorktree({ cwd: path.join(repo, "src"), name: "sub", fallbackSlug: "x" });
      expect(agentCwd).toBe(path.join(worktree.path, "src"));
    });

    it("resolves slug collisions with a numeric suffix (existing dir or branch)", async () => {
      const first = await createNakhodaWorktree({ cwd: repo, name: "task", fallbackSlug: "x" });
      git(repo, "branch", "nakhoda/task-2");
      const second = await createNakhodaWorktree({ cwd: repo, name: "task", fallbackSlug: "x" });
      expect(first.worktree.branch).toBe("nakhoda/task");
      expect(second.worktree.branch).toBe("nakhoda/task-3");
      expect(second.worktree.path).toBe(path.join(repo, ".nakhoda", "worktrees", "task-3"));
    });

    it("falls back to the given slug for names without usable characters", () => {
      expect(slugify("日本語", "ws-abcd")).toBe("ws-abcd");
      expect(slugify("  Hello / World  ", "x")).toBe("hello-world");
    });

    it("rejects a directory outside any git repo with a ValidationError", async () => {
      const plain = path.join(tmp, "plain");
      await fs.mkdir(plain);
      await expect(createNakhodaWorktree({ cwd: plain, name: "x", fallbackSlug: "x" })).rejects.toBeInstanceOf(ValidationError);
      await expect(createNakhodaWorktree({ cwd: plain, name: "x", fallbackSlug: "x" })).rejects.toThrow(/Not inside a git repository/);
    });

    it("removes a clean worktree and its unused branch", async () => {
      const { worktree } = await createNakhodaWorktree({ cwd: repo, name: "clean", fallbackSlug: "x" });
      const res = await removeNakhodaWorktree(worktree);
      expect(res).toEqual({ removed: true, branchDeleted: true });
      expect(await exists(worktree.path)).toBe(false);
      expect(git(repo, "branch", "--list", "nakhoda/clean").trim()).toBe("");
    });

    it("keeps the branch when it has commits beyond its base", async () => {
      const { worktree } = await createNakhodaWorktree({ cwd: repo, name: "work", fallbackSlug: "x" });
      await write(path.join(worktree.path, "new.txt"), "x\n");
      git(worktree.path, "add", "-A");
      git(worktree.path, "commit", "-q", "-m", "work");
      const res = await removeNakhodaWorktree(worktree);
      expect(res).toEqual({ removed: true, branchDeleted: false });
      expect(git(repo, "branch", "--list", "nakhoda/work").trim()).toContain("nakhoda/work");
    });

    it("keeps a dirty worktree and returns a warning", async () => {
      const { worktree } = await createNakhodaWorktree({ cwd: repo, name: "dirty", fallbackSlug: "x" });
      await write(path.join(worktree.path, "untracked.txt"), "wip\n");
      const res = await removeNakhodaWorktree(worktree);
      expect(res.removed).toBe(false);
      expect(res.warning).toMatch(/uncommitted change/);
      expect(await exists(path.join(worktree.path, "untracked.txt"))).toBe(true);
    });

    it("refuses a repository without commits", async () => {
      const fresh = path.join(tmp, "empty-repo");
      await fs.mkdir(fresh);
      initRepo(fresh);
      await expect(createNakhodaWorktree({ cwd: fresh, name: "x", fallbackSlug: "x" })).rejects.toThrow(/no commits yet/);
    });

    it("gitTopLevel answers null for missing paths, files and plain directories", async () => {
      expect(await gitTopLevel(path.join(tmp, "missing"))).toBeNull();
      expect(await gitTopLevel(path.join(repo, "README.md"))).toBeNull();
      expect(await gitTopLevel(tmp)).toBeNull();
      expect(await gitTopLevel(path.join(repo, "src"))).toBe(repo);
    });

    it("adds the exclude entry once, even when called repeatedly", async () => {
      await ensureNakhodaExcluded(repo);
      await ensureNakhodaExcluded(repo);
      const exclude = await fs.readFile(path.join(repo, ".git", "info", "exclude"), "utf8");
      expect(exclude.match(/^\.nakhoda\/$/gm)).toHaveLength(1);
    });

    it("prunes git's bookkeeping for a worktree deleted by hand", async () => {
      const { worktree } = await createNakhodaWorktree({ cwd: repo, name: "gone", fallbackSlug: "x" });
      await fs.rm(worktree.path, { recursive: true, force: true });
      expect(await removeNakhodaWorktree(worktree)).toEqual({ removed: true, branchDeleted: true });
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("gone");
    });

    it("keeps a locked worktree and reports git's refusal", async () => {
      const { worktree } = await createNakhodaWorktree({ cwd: repo, name: "locked", fallbackSlug: "x" });
      git(repo, "worktree", "lock", worktree.path);
      const res = await removeNakhodaWorktree(worktree);
      expect(res.removed).toBe(false);
      expect(res.warning).toMatch(/Kept worktree .*locked/);
    });

    it("keeps a worktree whose status cannot be read", async () => {
      const plain = path.join(tmp, "not-a-worktree");
      await fs.mkdir(plain);
      const res = await removeNakhodaWorktree({ repoRoot: repo, path: plain, branch: "nakhoda/x", baseCommit: "HEAD" });
      expect(res.removed).toBe(false);
      expect(res.warning).toMatch(/cannot read its status/);
    });
  });

  describe("checkpoints", () => {
    it("snapshots tracked and untracked files without touching index, stash or HEAD", async () => {
      await write(path.join(repo, "src", "a.txt"), "stashed\n");
      git(repo, "stash", "push", "-q", "-m", "keep-me");
      await write(path.join(repo, "README.md"), "staged change\n");
      git(repo, "add", "README.md");
      await write(path.join(repo, "src", "a.txt"), "unstaged change\n");
      await write(path.join(repo, "new.txt"), "untracked\n");
      await write(path.join(repo, "node_modules", "dep.js"), "ignored\n");

      // status may refresh the index's stat cache, so it runs before the byte snapshot.
      const status = git(repo, "status", "--porcelain");
      const before = {
        head: git(repo, "rev-parse", "HEAD"),
        index: await fs.readFile(path.join(repo, ".git", "index")),
        cached: git(repo, "diff", "--cached", "--name-status"),
        stash: git(repo, "stash", "list"),
      };
      expect(before.stash).toContain("keep-me");

      const cp = await createCheckpoint(repo, "ws-test", "first");

      expect(await fs.readFile(path.join(repo, ".git", "index"))).toEqual(before.index);
      expect(git(repo, "rev-parse", "HEAD")).toBe(before.head);
      expect(git(repo, "diff", "--cached", "--name-status")).toBe(before.cached);
      expect(git(repo, "stash", "list")).toBe(before.stash);
      expect(git(repo, "status", "--porcelain")).toBe(status);

      expect(cp).toMatchObject({ id: 1, ref: "refs/nakhoda/checkpoints/ws-test/1", label: "first" });
      const files = git(repo, "ls-tree", "-r", "--name-only", cp.tree).split("\n").filter(Boolean);
      expect(files).toEqual(expect.arrayContaining(["README.md", "src/a.txt", "new.txt", ".gitignore"]));
      expect(files).not.toContain("node_modules/dep.js");
      expect(git(repo, "show", `${cp.tree}:src/a.txt`)).toBe("unstaged change\n");
      expect(git(repo, "show", `${cp.tree}:README.md`)).toBe("staged change\n");
      expect(git(repo, "rev-parse", `${cp.commit}^`)).toBe(before.head);
    });

    it("lists checkpoints in order and strips newlines from labels", async () => {
      await createCheckpoint(repo, "ws-test", "one");
      await createCheckpoint(repo, "ws-test", "two\nlines");
      await createCheckpoint(repo, "ws-other", "elsewhere");
      const list = await listCheckpoints(repo, "ws-test");
      expect(list.map((c) => [c.id, c.label])).toEqual([
        [1, "one"],
        [2, "two lines"],
      ]);
      expect(list[0].createdAt).toBeGreaterThan(0);
    });

    it("works in a repository without commits", async () => {
      const fresh = path.join(tmp, "fresh");
      await fs.mkdir(fresh);
      initRepo(fresh);
      await write(path.join(fresh, "f.txt"), "x\n");
      const cp = await createCheckpoint(fresh, "ws-test", "initial");
      expect(git(fresh, "ls-tree", "-r", "--name-only", cp.tree).trim()).toBe("f.txt");
    });

    it("rejects a non-repo directory", async () => {
      await expect(createCheckpoint(tmp, "ws-test", "x")).rejects.toBeInstanceOf(ValidationError);
    });

    it("prunes to the newest N, honouring NAKHODA_MAX_CHECKPOINTS", async () => {
      vi.stubEnv("NAKHODA_MAX_CHECKPOINTS", "3");
      for (let i = 1; i <= 5; i++) await createCheckpoint(repo, "ws-test", `cp${i}`);
      expect((await listCheckpoints(repo, "ws-test")).map((c) => c.id)).toEqual([3, 4, 5]);

      expect(await pruneCheckpoints(repo, "ws-test", 1)).toBe(2);
      expect((await listCheckpoints(repo, "ws-test")).map((c) => c.id)).toEqual([5]);

      expect(await deleteAllCheckpoints(repo, "ws-test")).toBe(1);
      expect(await listCheckpoints(repo, "ws-test")).toEqual([]);
      // Ids follow the newest surviving ref, so numbering restarts only once every ref is gone.
      await createCheckpoint(repo, "ws-test", "again");
      expect((await listCheckpoints(repo, "ws-test"))[0].id).toBe(1);
    });

    it("rollback restores files, deletes files added later and keeps a pre-rollback checkpoint", async () => {
      await write(path.join(repo, "untracked-old.txt"), "old untracked\n");
      const cp = await createCheckpoint(repo, "ws-test", "good state");
      const head = git(repo, "rev-parse", "HEAD");
      git(repo, "status", "--porcelain");
      const indexBefore = await fs.readFile(path.join(repo, ".git", "index"));

      await write(path.join(repo, "src", "a.txt"), "broken\n");
      await fs.rm(path.join(repo, "README.md"));
      await fs.rm(path.join(repo, "untracked-old.txt"));
      await write(path.join(repo, "added.txt"), "new\n");
      await write(path.join(repo, "deep", "nested", "added.txt"), "new\n");
      await write(path.join(repo, "node_modules", "dep.js"), "ignored\n");

      const res = await restoreCheckpoint(repo, "ws-test", cp.id);

      expect(await fs.readFile(path.join(repo, "src", "a.txt"), "utf8")).toBe("a1\n");
      expect(await fs.readFile(path.join(repo, "README.md"), "utf8")).toBe("hello\n");
      expect(await fs.readFile(path.join(repo, "untracked-old.txt"), "utf8")).toBe("old untracked\n");
      expect(await exists(path.join(repo, "added.txt"))).toBe(false);
      expect(await exists(path.join(repo, "deep"))).toBe(false);
      // Ignored files are outside the snapshot and must survive.
      expect(await exists(path.join(repo, "node_modules", "dep.js"))).toBe(true);
      expect(res.deletedFiles).toBe(2);

      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
      expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
      expect(await fs.readFile(path.join(repo, ".git", "index"))).toEqual(indexBefore);

      expect(res.restored.id).toBe(cp.id);
      expect(res.preRollback.label).toBe(`pre-rollback (before restoring #${cp.id})`);
      expect(git(repo, "show", `${res.preRollback.tree}:added.txt`)).toBe("new\n");
      expect((await listCheckpoints(repo, "ws-test")).map((c) => c.id)).toEqual([cp.id, res.preRollback.id]);

      // The pre-rollback checkpoint undoes the rollback.
      await restoreCheckpoint(repo, "ws-test", res.preRollback.id);
      expect(await fs.readFile(path.join(repo, "src", "a.txt"), "utf8")).toBe("broken\n");
      expect(await exists(path.join(repo, "deep", "nested", "added.txt"))).toBe(true);
      expect(await exists(path.join(repo, "README.md"))).toBe(false);
    });


    it("snapshots committed files when the repository has no index file yet", async () => {
      await fs.rm(path.join(repo, ".git", "index"));
      const cp = await createCheckpoint(repo, "ws-test", "no index");
      expect(git(repo, "ls-tree", "-r", "--name-only", cp.tree)).toContain("src/a.txt");
    });

    it("ignores foreign refs under the checkpoint prefix", async () => {
      const cp = await createCheckpoint(repo, "ws-test", "real");
      git(repo, "update-ref", "refs/nakhoda/checkpoints/ws-test/not-a-number", cp.commit);
      expect((await listCheckpoints(repo, "ws-test")).map((c) => c.id)).toEqual([1]);
    });

    it("rollback stops pruning directories that still hold ignored files", async () => {
      await write(path.join(repo, ".gitignore"), "node_modules/\n*.log\n");
      const cp = await createCheckpoint(repo, "ws-test", "before logs");
      await write(path.join(repo, "logs", "new.txt"), "added\n");
      await write(path.join(repo, "logs", "debug.log"), "ignored\n");
      const res = await restoreCheckpoint(repo, "ws-test", cp.id);
      expect(res.deletedFiles).toBe(1);
      expect(await exists(path.join(repo, "logs", "new.txt"))).toBe(false);
      expect(await exists(path.join(repo, "logs", "debug.log"))).toBe(true);
    });

    it("uses the repo's own identity for snapshot commits", async () => {
      const cp = await createCheckpoint(repo, "ws-test", "who");
      expect(git(repo, "log", "-1", "--format=%an <%ae>", cp.commit).trim()).toBe("Test <test@example.com>");
    });

    it("signs when commit.gpgsign is set and fails, without an unsigned fallback, when signing fails", async () => {
      git(repo, "config", "commit.gpgsign", "true");
      git(repo, "config", "gpg.program", "false");
      const err: unknown = await createCheckpoint(repo, "ws-test", "must sign").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CheckpointError);
      expect((err as Error).message).toMatch(/gpg failed to sign/);
      expect((err as Error).message).toMatch(/signing agent/);
      expect(await listCheckpoints(repo, "ws-test")).toEqual([]);
      expect(git(repo, "for-each-ref", "refs/nakhoda/")).toBe("");
    });

    it("aborts a rollback when the pre-rollback checkpoint cannot be signed", async () => {
      const cp = await createCheckpoint(repo, "ws-test", "good");
      await write(path.join(repo, "src", "a.txt"), "keep me\n");
      git(repo, "config", "commit.gpgsign", "true");
      git(repo, "config", "gpg.program", "false");
      await expect(restoreCheckpoint(repo, "ws-test", cp.id)).rejects.toBeInstanceOf(CheckpointError);
      expect(await fs.readFile(path.join(repo, "src", "a.txt"), "utf8")).toBe("keep me\n");
      expect((await listCheckpoints(repo, "ws-test")).map((c) => c.id)).toEqual([cp.id]);
    });

    it("rejects an unknown checkpoint id", async () => {
      await expect(restoreCheckpoint(repo, "ws-test", 42)).rejects.toThrow(/Checkpoint 42 not found/);
    });

    it("checkpoints inside a Nakhoda worktree do not include sibling worktrees", async () => {
      const { worktree } = await createNakhodaWorktree({ cwd: repo, name: "agent", fallbackSlug: "x" });
      const main = await createCheckpoint(repo, "ws-main", "main");
      const files = git(repo, "ls-tree", "-r", "--name-only", main.tree);
      expect(files).not.toContain(".nakhoda");
      await write(path.join(worktree.path, "agent.txt"), "x\n");
      const wt = await createCheckpoint(worktree.path, "ws-agent", "agent");
      expect(git(worktree.path, "ls-tree", "-r", "--name-only", wt.tree)).toContain("agent.txt");
      // Refs are shared through the common dir, so the main checkout can list them too.
      expect((await listCheckpoints(repo, "ws-agent")).map((c) => c.id)).toEqual([1]);
    });
  });


  describe("git runner", () => {
    it("resolves git to an absolute path", async () => {
      expect(path.isAbsolute(await resolveGitBin())).toBe(true);
    });

    it("surfaces stderr in GitCommandError and treats a non-zero exit as a probe's no", async () => {
      await expect(runGit(["rev-parse", "--verify", "no-such-ref"], { cwd: repo })).rejects.toBeInstanceOf(GitCommandError);
      expect(await tryGit(["rev-parse", "--verify", "--quiet", "no-such-ref"], { cwd: repo })).toBeNull();
    });

    it("rethrows spawn failures from tryGit instead of hiding them", async () => {
      await expect(tryGit(["status"], { cwd: path.join(tmp, "missing-dir") })).rejects.toThrow(GitCommandError);
    });
  });

  describe("workspace helpers", () => {
    const ws = (patch: Partial<Workspace>): Workspace => ({
      id: "ws-helper",
      name: "helper",
      engine: "shell",
      backend: "tmux",
      cwd: repo,
      status: "idle",
      activity: "",
      unread: 0,
      needsAttention: false,
      createdAt: 0,
      updatedAt: 0,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      messages: [],
      ...patch,
    });

    it("autoCheckpoint skips non-repos and never throws", async () => {
      expect(await autoCheckpoint(ws({ cwd: tmp }), "x")).toEqual({ kind: "skipped" });
      const failed = await autoCheckpoint(ws({ id: "../bad" }), "x");
      expect(failed.kind).toBe("failed");
      const created = await autoCheckpoint(ws({}), "ok");
      expect(created.kind === "created" && created.checkpoint.label).toBe("ok");
    });

    it("releaseWorkspaceGit turns git failures into a warning", async () => {
      const warning = await releaseWorkspaceGit(
        ws({ worktree: { repoRoot: path.join(tmp, "vanished"), path: path.join(tmp, "vanished", "wt"), branch: "nakhoda/x", baseCommit: "HEAD" } })
      );
      expect(warning).toMatch(/Git cleanup for helper failed/);
      expect(await releaseWorkspaceGit(ws({ cwd: tmp }))).toBeUndefined();
    });

    it("lists the repos hosting workspace worktrees", () => {
      const wt = { repoRoot: repo, path: path.join(repo, ".nakhoda", "worktrees", "a"), branch: "nakhoda/a", baseCommit: "x" };
      expect(nakhodaWorktreeRepos([ws({}), ws({ worktree: wt })])).toEqual([repo]);
    });
  });

  describe("input validation", () => {
    it("parses checkpoint ids strictly", () => {
      expect(parseCheckpointId(3)).toBe(3);
      expect(parseCheckpointId("12")).toBe(12);
      for (const bad of [0, -1, 1.5, "1; rm -rf /", "", null, "abc"]) {
        expect(() => parseCheckpointId(bad)).toThrow(ValidationError);
      }
    });

    it("normalizes labels", () => {
      expect(normalizeLabel(undefined, "manual")).toBe("manual");
      expect(normalizeLabel("  ", "manual")).toBe("manual");
      expect(normalizeLabel("a\tb\nc", "manual")).toBe("a b c");
      expect(normalizeLabel("x".repeat(500), "m")).toHaveLength(200);
      expect(() => normalizeLabel(5, "m")).toThrow(ValidationError);
    });

    it("rejects workspace keys that are not ref-safe", async () => {
      await expect(createCheckpoint(repo, "../evil", "x")).rejects.toBeInstanceOf(ValidationError);
    });
  });
});
