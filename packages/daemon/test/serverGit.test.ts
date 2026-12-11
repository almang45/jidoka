import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Checkpoint, TeamJob, RollbackResult, Workspace } from "@jidoka/shared";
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

const { startServer } = await import("../src/server.js");

type Server = Awaited<ReturnType<typeof startServer>>;

function socketCommand(socketPath: string, cmd: string, args: Record<string, unknown>): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let buf = "";
    conn.on("error", reject);
    conn.on("connect", () => conn.write(`${JSON.stringify({ cmd, args })}\n`));
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        conn.end();
        resolve(JSON.parse(buf.slice(0, nl)) as { ok: boolean; data?: unknown; error?: string });
      }
    });
  });
}

describe("worktree & checkpoint API", { timeout: 30_000 }, () => {
  let tmp: string;
  let repo: string;
  let server: Server;
  let baseUrl: string;

  const api = async <T>(pathname: string, init: RequestInit = {}): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: {
        authorization: `Bearer ${server.harness.store.getToken()}`,
        "content-type": "application/json",
      },
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const post = <T>(pathname: string, body: unknown) => api<T>(pathname, { method: "POST", body: JSON.stringify(body) });
  const sock = (cmd: string, args: Record<string, unknown>) => socketCommand(server.harness.store.socketPath, cmd, args);

  beforeEach(async () => {
    vi.stubEnv("JIDOKA_TOKEN", "");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-srvgit-")));
    repo = path.join(tmp, "repo");
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
    await fs.writeFile(path.join(repo, "f.txt"), "v1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: path.join(tmp, "data") });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("creates a worktree workspace, checkpoints, rolls back and removes it over HTTP", async () => {
    const created = await post<Workspace>("/api/workspaces", { name: "api", engine: "shell", backend: "tmux", cwd: repo, worktree: true });
    expect(created.status).toBe(201);
    const ws = created.body;
    expect(ws.worktree?.branch).toBe("jidoka/api");

    const cp = await post<Checkpoint>(`/api/workspaces/${ws.id}/checkpoints`, { label: "clean" });
    expect(cp.status).toBe(201);
    expect(cp.body).toMatchObject({ id: 1, label: "clean" });

    await fs.writeFile(path.join(ws.cwd, "f.txt"), "changed\n");
    const rb = await post<RollbackResult>(`/api/workspaces/${ws.id}/rollback`, { checkpoint: 1 });
    expect(rb.status).toBe(200);
    expect(rb.body.preRollback.id).toBe(2);
    expect(await fs.readFile(path.join(ws.cwd, "f.txt"), "utf8")).toBe("v1\n");

    const list = await api<Checkpoint[]>(`/api/workspaces/${ws.id}/checkpoints`);
    expect(list.body.map((c) => c.id)).toEqual([1, 2]);

    // The rollback left f.txt identical to HEAD, so the worktree is clean and gets removed.
    const del = await api<{ ok: boolean; warning?: string }>(`/api/workspaces/${ws.id}`, { method: "DELETE" });
    expect(del.body).toEqual({ ok: true });
  });

  it("validates worktree, checkpoint and force inputs with 400s", async () => {
    expect((await post("/api/workspaces", { engine: "shell", cwd: repo, worktree: "yes" })).status).toBe(400);
    expect((await post("/api/workspaces", { engine: "shell", cwd: tmp, worktree: true })).status).toBe(400);
    const ws = (await post<Workspace>("/api/workspaces", { engine: "shell", backend: "tmux", cwd: repo })).body;
    expect((await post(`/api/workspaces/${ws.id}/rollback`, { checkpoint: "1; rm" })).status).toBe(400);
    expect((await post(`/api/workspaces/${ws.id}/rollback`, { checkpoint: 1, force: "true" })).status).toBe(400);
    expect((await post(`/api/workspaces/${ws.id}/rollback`, { checkpoint: 9 })).status).toBe(400);
    expect((await post(`/api/workspaces/${ws.id}/checkpoints`, { label: 42 })).status).toBe(400);
  });

  it("answers 422 with the git error when a checkpoint cannot be signed", async () => {
    const ws = (await post<Workspace>("/api/workspaces", { engine: "shell", backend: "tmux", cwd: repo })).body;
    git(repo, "config", "commit.gpgsign", "true");
    git(repo, "config", "gpg.program", "false");
    const res = await post<{ error: string; code: string }>(`/api/workspaces/${ws.id}/checkpoints`, { label: "x" });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("checkpoint_failed");
    expect(res.body.error).toMatch(/gpg failed to sign/);
  });

  it("accepts worktree on POST /api/jobs", async () => {
    const member = server.harness.store.getState().team[0];
    member.defaultCwd = repo;
    const res = await post<TeamJob>("/api/jobs", { title: "Job", instructions: "x", memberId: member.id, worktree: true });
    expect(res.status).toBe(201);
    expect(res.body.worktree).toBe(true);
    const ws = server.harness.findWorkspace(res.body.workspaceId ?? "");
    expect(ws?.worktree?.branch).toBe("jidoka/rina-job");
  });

  it("exposes new/checkpoint/checkpoints/rollback/kill/job.add on the control socket", async () => {
    const created = await sock("new", { name: "sock", engine: "shell", backend: "tmux", cwd: repo, worktree: true });
    expect(created.ok).toBe(true);
    const ws = created.data as Workspace;

    expect((await sock("checkpoint", { target: ws.id, label: "one" })).data).toMatchObject({ id: 1, label: "one" });
    expect(((await sock("checkpoints", { target: ws.id })).data as Checkpoint[]).map((c) => c.id)).toEqual([1]);
    await fs.writeFile(path.join(ws.cwd, "extra.txt"), "x\n");
    const rb = await sock("rollback", { target: ws.id, checkpoint: "1", force: false });
    expect((rb.data as RollbackResult).deletedFiles).toBe(1);
    const refused = await sock("rollback", { target: ws.id, checkpoint: 0 });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/positive integer/);

    await fs.writeFile(path.join(ws.cwd, "dirty.txt"), "x\n");
    const killed = await sock("kill", { target: ws.id });
    expect((killed.data as { warning?: string }).warning).toMatch(/Kept worktree/);

    const member = server.harness.store.getState().team[0];
    const job = await sock("job.add", { title: "Sock job", instructions: "x", memberId: member.id, cwd: repo, worktree: true });
    expect((job.data as TeamJob).worktree).toBe(true);
  });
});
