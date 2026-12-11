import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerEvent } from "@jidoka/shared";
import type { MockChatRunner, MockTmuxBackend } from "./runtimeMocks.js";
import { git, initRepo } from "./gitFixtures.js";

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

const { JidokaHarness } = await import("../src/harness.js");
const { ValidationError } = await import("../src/runtime/engines.js");
const { listCheckpoints } = await import("../src/git/checkpoints.js");

type Harness = InstanceType<typeof JidokaHarness>;

describe("JidokaHarness git worktrees & checkpoints", { timeout: 30_000 }, () => {
  let tmp: string;
  let repo: string;
  let harness: Harness;
  let events: ServerEvent[];

  const chat = (): MockChatRunner => harness.chat as unknown as MockChatRunner;
  const tmux = (): MockTmuxBackend => harness.tmux as unknown as MockTmuxBackend;
  const toasts = () => events.flatMap((e) => (e.type === "toast" ? [e.toast] : []));

  beforeEach(async () => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-hgit-")));
    repo = path.join(tmp, "repo");
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
    await fs.writeFile(path.join(repo, "file.txt"), "v1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");

    events = [];
    harness = new JidokaHarness({ dataDir: path.join(tmp, "data"), serverUrl: "http://127.0.0.1:0" });
    await harness.store.init();
    harness.subscribe((e) => events.push(e));
  });

  afterEach(async () => {
    harness.stop();
    await harness.store.flush();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("runs a worktree workspace inside <repo>/.jidoka/worktrees on a jidoka/ branch", async () => {
    const ws = await harness.createWorkspace({ name: "Reviewer", engine: "shell", backend: "tmux", cwd: repo, worktree: true });
    const expected = path.join(repo, ".jidoka", "worktrees", "reviewer");
    expect(ws.cwd).toBe(expected);
    expect(ws.worktree).toMatchObject({ repoRoot: repo, path: expected, branch: "jidoka/reviewer" });
    expect(tmux().createSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: expected }));
  });

  it("refuses worktree mode outside a git repo and creates nothing", async () => {
    await expect(
      harness.createWorkspace({ engine: "shell", backend: "tmux", cwd: tmp, worktree: true })
    ).rejects.toBeInstanceOf(ValidationError);
    expect(harness.store.getState().workspaces).toHaveLength(0);
    expect(tmux().createSession).not.toHaveBeenCalled();
  });

  it("removes the fresh worktree when the tmux session cannot start", async () => {
    tmux().createSession.mockRejectedValueOnce(new Error("tmux exploded"));
    await expect(
      harness.createWorkspace({ name: "boom", engine: "shell", backend: "tmux", cwd: repo, worktree: true })
    ).rejects.toThrow("tmux exploded");
    await expect(fs.access(path.join(repo, ".jidoka", "worktrees", "boom"))).rejects.toThrow();
    expect(git(repo, "branch", "--list", "jidoka/boom").trim()).toBe("");
  });

  it("removes a clean worktree on workspace removal and keeps a dirty one with a warning", async () => {
    const clean = await harness.createWorkspace({ name: "clean", engine: "shell", backend: "tmux", cwd: repo, worktree: true });
    expect(await harness.removeWorkspace(clean.id)).toEqual({ ok: true });
    await expect(fs.access(clean.cwd)).rejects.toThrow();

    const dirty = await harness.createWorkspace({ name: "dirty", engine: "shell", backend: "tmux", cwd: repo, worktree: true });
    await harness.checkpointWorkspace(dirty.id, "before edit");
    await fs.writeFile(path.join(dirty.cwd, "wip.txt"), "wip\n");
    const res = await harness.removeWorkspace(dirty.id);
    expect(res.warning).toMatch(/Kept worktree .*dirty/);
    expect(await fs.readFile(path.join(dirty.cwd, "wip.txt"), "utf8")).toBe("wip\n");
    expect(toasts().some((t) => t.level === "warning" && t.title.includes("worktree kept"))).toBe(true);
    // Checkpoints of a kept worktree are the only way back, so they survive too.
    expect(await listCheckpoints(repo, dirty.id)).toHaveLength(1);
  });

  it("deletes checkpoint refs of a removed non-worktree workspace", async () => {
    const ws = await harness.createWorkspace({ engine: "shell", backend: "tmux", cwd: repo });
    await harness.checkpointWorkspace(ws.id, "one");
    await harness.removeWorkspace(ws.id);
    expect(await listCheckpoints(repo, ws.id)).toEqual([]);
  });

  it("checkpoints a job workspace at start, before the prompt is sent", async () => {
    const member = await harness.addTeamMember({ name: "Dev", role: "dev", engine: "claude", defaultCwd: repo });
    const job = await harness.addJob({ title: "Refactor", instructions: "do it", memberId: member.id, worktree: true });
    const ws = harness.findWorkspace(job.workspaceId ?? "");
    expect(ws?.worktree?.branch).toBe("jidoka/dev-refactor");
    expect(chat().turns).toHaveLength(1);
    const cps = await harness.listWorkspaceCheckpoints(ws?.id ?? "");
    expect(cps.map((c) => c.label)).toEqual(["job start: Refactor"]);
  });

  it("starts a job even when its start checkpoint fails, with a visible warning", async () => {
    git(repo, "config", "commit.gpgsign", "true");
    git(repo, "config", "gpg.program", "false");
    const member = await harness.addTeamMember({ name: "Dev", role: "dev", engine: "claude", defaultCwd: repo });
    const job = await harness.addJob({ title: "Signed", instructions: "x", memberId: member.id, worktree: true });
    expect(job.status).toBe("in_progress");
    expect(chat().turns).toHaveLength(1);
    const ws = harness.findWorkspace(job.workspaceId ?? "");
    expect(ws?.messages.some((m) => m.role === "system" && m.content.includes("start checkpoint not created"))).toBe(true);
    expect(toasts().some((t) => t.level === "warning" && t.title.includes("checkpoint failed"))).toBe(true);
    await expect(harness.checkpointWorkspace(ws?.id ?? "", "manual")).rejects.toThrow(/gpg failed to sign/);
  });

  it("reuses a retried job's worktree while it exists and recreates it once it is gone", async () => {
    const member = await harness.addTeamMember({ name: "Dev", role: "dev", engine: "claude", defaultCwd: repo });
    const job = await harness.addJob({ title: "Retry", instructions: "x", memberId: member.id, worktree: true });
    const first = harness.findWorkspace(job.workspaceId ?? "");
    const wt = first?.worktree;
    expect(wt?.branch).toBe("jidoka/dev-retry");
    await fs.writeFile(path.join(wt?.path ?? "", "progress.txt"), "half done\n");
    chat().turns[0].cb.onError("boom");
    expect(job.status).toBe("failed");

    await harness.startJob(job.id);
    const second = harness.findWorkspace(job.workspaceId ?? "");
    expect(second?.id).not.toBe(first?.id);
    expect(second?.worktree).toEqual(wt);
    expect(second?.cwd).toBe(wt?.path);
    expect(await fs.readFile(path.join(wt?.path ?? "", "progress.txt"), "utf8")).toBe("half done\n");

    // Removing the old workspace must not pull the worktree out from under the retry.
    expect(await harness.removeWorkspace(first?.id ?? "")).toEqual({ ok: true });
    expect(await fs.readFile(path.join(wt?.path ?? "", "progress.txt"), "utf8")).toBe("half done\n");

    chat().turns[1].cb.onError("boom again");
    git(repo, "worktree", "remove", "--force", wt?.path ?? "");
    await harness.startJob(job.id);
    const third = harness.findWorkspace(job.workspaceId ?? "");
    expect(third?.worktree?.path).not.toBe(wt?.path);
    expect(third?.worktree?.branch).toBe("jidoka/dev-retry-2");
    expect(job.worktreeInfo).toEqual(third?.worktree);
  });

  it("refuses rollback while the agent works unless forced, then interrupts first", async () => {
    const ws = await harness.createWorkspace({ name: "agent", engine: "claude", backend: "chat", cwd: repo, worktree: true });
    const cp = await harness.checkpointWorkspace(ws.id, "good");
    await fs.writeFile(path.join(ws.cwd, "file.txt"), "broken\n");
    await fs.writeFile(path.join(ws.cwd, "junk.txt"), "junk\n");

    await harness.sendMessage(ws.id, "go");
    expect(chat().isRunning(ws.id)).toBe(true);
    await expect(harness.rollbackWorkspace(ws.id, cp.id)).rejects.toThrow(/is working/);
    expect(await fs.readFile(path.join(ws.cwd, "file.txt"), "utf8")).toBe("broken\n");

    const res = await harness.rollbackWorkspace(ws.id, cp.id, { force: true });
    expect(chat().interrupt).toHaveBeenCalledWith(ws.id);
    expect(await fs.readFile(path.join(ws.cwd, "file.txt"), "utf8")).toBe("v1\n");
    await expect(fs.access(path.join(ws.cwd, "junk.txt"))).rejects.toThrow();
    expect(res.preRollback.label).toContain("pre-rollback");
    expect(git(ws.cwd, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("jidoka/agent");
    expect(ws.messages.at(-1)?.content).toMatch(/Rolled back files to checkpoint #1/);
  });

  it("reports an unknown workspace as a validation error", async () => {
    await expect(harness.listWorkspaceCheckpoints("nope")).rejects.toBeInstanceOf(ValidationError);
  });
});
