import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockChatRunner, MockTmuxBackend } from "./runtimeMocks.js";

// Templates, memory injection, transcripts and team member engine rules, wired through the harness and the server.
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
const { TemplateNotFoundError } = await import("../src/templates.js");

type Server = Awaited<ReturnType<typeof startServer>>;

function socketCommand(socketPath: string, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let buf = "";
    conn.on("error", reject);
    conn.on("connect", () => conn.write(`${JSON.stringify(payload)}\n`));
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        conn.end();
        resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      }
    });
  });
}

describe("role templates, memory and transcripts", () => {
  let dir: string;
  let server: Server;
  let baseUrl: string;

  const harness = () => server.harness;
  const tmux = (): MockTmuxBackend => harness().tmux as unknown as MockTmuxBackend;
  const chat = (): MockChatRunner => harness().chat as unknown as MockChatRunner;
  const api = (pathname: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: {
        authorization: `Bearer ${harness().store.getToken()}`,
        "content-type": "application/json",
        ...init.headers,
      },
    });

  beforeEach(async () => {
    vi.stubEnv("JIDOKA_TOKEN", "");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-know-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
    await harness().memory.write("MEMORY", "# Shared\n- deploys go through CI\n");
    await harness().memory.write("USER", "# User\n- prefers terse answers\n");
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe("context injection", () => {
    it("launches a Claude tmux workspace from a template with the context file", async () => {
      const ws = await harness().createWorkspace({ templateSlug: "reviewer", backend: "tmux" });
      expect(ws).toMatchObject({ engine: "claude", templateSlug: "reviewer" });
      expect(ws.name).toMatch(/^reviewer-/);

      const { command } = tmux().createSession.mock.calls[0][0];
      expect(command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
      expect(command[5]).toBe("claude");
      const contextFile = command[4];
      const context = await fs.readFile(contextFile, "utf8");
      expect(context).toContain("## Role: Reviewer");
      expect(context).toContain("Skills relevant to this role: code-review, security-review");
      expect(context).toContain("- deploys go through CI");
      expect(context).toContain("- prefers terse answers");

      await harness().removeWorkspace(ws.id);
      await expect(fs.access(contextFile)).rejects.toThrow();
    });

    it("gives agy in tmux a one-line pointer before the first prompt, without recording it", async () => {
      const ws = await harness().createWorkspace({ engine: "agy", backend: "tmux", prompt: "fix the bug" });
      const [, sent] = tmux().sendText.mock.calls[0];
      expect(sent).toMatch(/^\[jidoka\] Before you start, read .*\.md and follow it\. fix the bug$/);
      expect(ws.messages.at(-1)?.content).toBe("fix the bug");
      expect(tmux().createSession.mock.calls[0][0].command).toEqual(["agy"]);
    });

    it("leaves shell prompts untouched", async () => {
      await harness().createWorkspace({ engine: "shell", backend: "tmux", prompt: "ls" });
      expect(tmux().sendText.mock.calls[0][1]).toBe("ls");
    });

    it("passes the context as the Claude system prompt and prepends it for agy chat turns", async () => {
      const claudeWs = await harness().createWorkspace({ engine: "claude", backend: "chat", templateSlug: "implementer" });
      await harness().sendMessage(claudeWs.id, "hello");
      const claudeTurn = chat().turns.at(-1)!;
      expect(claudeTurn.prompt).toBe("hello");
      expect(claudeTurn.opts.systemPrompt).toContain("## Role: Implementer");
      expect(claudeTurn.opts.systemPrompt).toContain("<shared-memory>");

      const agyWs = await harness().createWorkspace({ engine: "agy", backend: "chat" });
      await harness().sendMessage(agyWs.id, "hi agy");
      const agyTurn = chat().turns.at(-1)!;
      expect(agyTurn.prompt).toMatch(/<user-profile>[\s\S]*---\n\nhi agy$/);
      expect(agyWs.messages.at(-1)?.content).toBe("hi agy");
    });

    it("rejects unknown templates before creating anything", async () => {
      await expect(harness().createWorkspace({ templateSlug: "ghost" })).rejects.toThrow(TemplateNotFoundError);
      expect(harness().store.getState().workspaces).toEqual([]);
    });

    it("adds team members from a template and injects its role and skills into jobs", async () => {
      const member = await harness().addTeamMember({ name: "Sam", templateSlug: "reviewer" });
      expect(member).toMatchObject({
        templateSlug: "reviewer",
        engine: "claude",
        skills: ["code-review", "security-review"],
        personality: { directness: 5, verbosity: 2 },
      });
      expect(member.role).toMatch(/Careful code reviewer/);
      await harness().addJob({ title: "Review", instructions: "PR 1", memberId: member.id });
      await vi.waitFor(() => expect(chat().turns).toHaveLength(1));
      const prompt = chat().turns[0].opts.systemPrompt!;
      expect(prompt).toContain("## Role: Reviewer");
      expect(prompt).toContain("You are team member Sam");
      expect(prompt).toContain("<member-memory>");
    });
  });

  describe("transcripts", () => {
    it("snapshots tmux scrollback on kill and chat history on removal, then searches both", async () => {
      const term = await harness().createWorkspace({ name: "term", engine: "shell", backend: "tmux" });
      tmux().hasSession.mockResolvedValue(true);
      tmux().captureHistory.mockResolvedValue("\u001b[31m$ kubectl rollout status\u001b[0m\nrollout complete\n\n\n");
      await harness().removeWorkspace(term.id);
      expect(tmux().captureHistory).toHaveBeenCalledWith(term.externalRef);

      const talk = await harness().createWorkspace({ name: "talk", engine: "claude", backend: "chat" });
      await harness().sendMessage(talk.id, "explain the rollout plan");

      const hits = await harness().searchTranscripts("rollout", 10);
      expect(hits.map((h) => [h.name, h.source, h.live])).toEqual(
        expect.arrayContaining([
          ["term", "tmux", false],
          ["talk", "chat", true],
        ])
      );
      expect(hits.find((h) => h.name === "term")?.snippets[0]).not.toContain("\u001b");

      await harness().removeWorkspace(talk.id);
      const saved = await fs.readFile(path.join(dir, "transcripts", `${talk.id}.txt`), "utf8");
      expect(saved).toContain("user: explain the rollout plan");
    });

    it("still removes a workspace whose snapshot fails", async () => {
      const ws = await harness().createWorkspace({ engine: "shell", backend: "tmux" });
      tmux().hasSession.mockResolvedValue(true);
      tmux().captureHistory.mockRejectedValue(new Error("pane gone"));
      await harness().removeWorkspace(ws.id);
      expect(harness().findWorkspace(ws.id)).toBeUndefined();
      expect(tmux().killSession).toHaveBeenCalled();
    });
  });

  describe("team member engines", () => {
    it("refuses to add team members on the shell engine, directly or through a template", async () => {
      const res = await api("/api/team", { method: "POST", body: JSON.stringify({ name: "Ops", engine: "shell" }) });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/team member engine must be one of claude/);

      await harness().templates.save(
        "ops",
        { name: "Ops", description: "ops", engine: "shell", body: "Run it" },
        { create: true }
      );
      await expect(harness().addTeamMember({ name: "Ops", templateSlug: "ops" })).rejects.toThrow(/shell is for workspaces only/);
      expect(harness().store.getState().team.some((c) => c.name === "Ops")).toBe(false);
    });

    it("will not start a job for shell members persisted before the check", async () => {
      const member = await harness().addTeamMember({ name: "Legacy", role: "ops", engine: "agy" });
      member.engine = "shell";
      const job = await harness().addJob({ title: "T", instructions: "rm -rf /", memberId: member.id, autoStart: false });
      await expect(harness().startJob(job.id)).rejects.toThrow(/team member engine must be one of/);
      expect(job.status).toBe("todo");
    });

    it("no longer exposes an un-archive endpoint", async () => {
      const member = await harness().addTeamMember({ name: "Any", role: "x", engine: "agy" });
      expect((await api(`/api/team/${member.id}/unarchive`, { method: "POST" })).status).toBe(404);
    });
  });

  describe("HTTP API", () => {
    it("serves template CRUD with validation and 404s", async () => {
      expect(((await (await api("/api/templates")).json()) as Array<{ slug: string }>).map((t) => t.slug)).toEqual([
        "implementer",
        "researcher",
        "reviewer",
      ]);
      const created = await api("/api/templates", {
        method: "POST",
        body: JSON.stringify({ slug: "ops", name: "Ops", engine: "shell", skills: ["k8s"], body: "Run it" }),
      });
      expect(created.status).toBe(201);
      expect((await api("/api/templates", { method: "POST", body: JSON.stringify({ slug: "ops", name: "x" }) })).status).toBe(400);
      expect((await api("/api/templates", { method: "POST", body: JSON.stringify({ slug: "../x", name: "x" }) })).status).toBe(400);

      const updated = await api("/api/templates/ops", { method: "PUT", body: JSON.stringify({ name: "Ops 2" }) });
      expect(await updated.json()).toMatchObject({ name: "Ops 2", engine: "claude" });
      expect((await api("/api/templates/ghost")).status).toBe(404);
      expect((await api("/api/templates/ghost", { method: "PUT", body: JSON.stringify({ name: "g" }) })).status).toBe(404);
      expect((await api("/api/templates/ops", { method: "DELETE" })).status).toBe(200);
      expect((await api("/api/templates/ops")).status).toBe(404);

      const ws = await api("/api/workspaces", { method: "POST", body: JSON.stringify({ templateSlug: "researcher" }) });
      expect(await ws.json()).toMatchObject({ templateSlug: "researcher", engine: "claude", backend: "chat" });
    });

    it("reads, writes and appends memory with caps", async () => {
      const all = (await (await api("/api/memory")).json()) as { memory: { kind: string }; user: { kind: string } };
      expect([all.memory.kind, all.user.kind]).toEqual(["MEMORY", "USER"]);

      const put = await api("/api/memory/user", { method: "PUT", body: JSON.stringify({ content: "# U\n" }) });
      expect(await put.json()).toMatchObject({ kind: "USER", content: "# U\n" });
      const tooBig = await api("/api/memory/USER", { method: "PUT", body: JSON.stringify({ content: "x".repeat(9000) }) });
      expect(tooBig.status).toBe(400);

      const appended = await api("/api/memory/MEMORY/append", { method: "POST", body: JSON.stringify({ text: "new fact" }) });
      expect(((await appended.json()) as { content: string }).content).toContain("- new fact\n");
      expect((await api("/api/memory/SECRETS")).status).toBe(400);
    });

    it("searches transcripts with validated parameters", async () => {
      const ws = await harness().createWorkspace({ name: "finder", engine: "claude", backend: "chat" });
      await harness().sendMessage(ws.id, "the flaky integration test");
      const res = await api("/api/search?q=flaky%20test&n=5");
      expect(await res.json()).toEqual([expect.objectContaining({ workspaceId: ws.id, live: true })]);
      expect((await api("/api/search?q=")).status).toBe(400);
      expect((await api("/api/search?q=x&n=500")).status).toBe(400);
    });

    it("answers unexpected failures with a generic 500 and logs the detail", async () => {
      const errSpy = vi.mocked(process.stderr.write);
      vi.spyOn(harness().templates, "list").mockRejectedValue(new Error("EACCES: open '/private/data/templates'"));
      const res = await api("/api/templates");
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Internal server error" });
      expect(errSpy.mock.calls.map((c) => String(c[0])).join("")).toContain("knowledge_route_failed");
      // The server's own HTTP errors still pass through the route wrapper with their status.
      const tooBig = await api("/api/memory/USER", { method: "PUT", body: JSON.stringify({ content: "x".repeat(1100 * 1024) }) });
      expect(tooBig.status).toBe(413);
    });

    it("requires the bearer token for the new routes", async () => {
      for (const p of ["/api/templates", "/api/memory", "/api/search?q=x"]) {
        expect((await fetch(`${baseUrl}${p}`)).status).toBe(401);
      }
    });
  });

  describe("control socket", () => {
    it("handles template, memory and search commands", async () => {
      const sock = harness().store.socketPath;
      const list = await socketCommand(sock, { cmd: "template.list" });
      expect((list.data as unknown[]).length).toBe(3);
      expect(await socketCommand(sock, { cmd: "template.show", args: { slug: "ghost" } })).toEqual({
        ok: false,
        error: "Template not found: ghost",
      });

      const appended = await socketCommand(sock, {
        cmd: "memory.append",
        args: { kind: "USER", text: "uses vim", fromWorkspace: "ws-1" },
      });
      expect((appended.data as { content: string }).content).toContain("- uses vim");
      const p = await socketCommand(sock, { cmd: "memory.path", args: { kind: "MEMORY" } });
      expect(p.data).toEqual({ path: path.join(dir, "memory", "MEMORY.md") });

      const search = await socketCommand(sock, { cmd: "search", args: { query: "nothing-matches-this" } });
      expect(search).toEqual({ ok: true, data: [] });
      const created = await socketCommand(sock, { cmd: "new", args: { templateSlug: "reviewer", backend: "chat" } });
      expect(created.data).toMatchObject({ templateSlug: "reviewer" });
    });
  });
});
