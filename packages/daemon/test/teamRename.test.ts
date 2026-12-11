import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledPrompt, TeamJob, TeamMember } from "@jidoka/shared";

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

const { migrateCrewToTeam } = await import("../src/stateMigration.js");
const { DataStore } = await import("../src/store.js");
const { startServer } = await import("../src/server.js");

beforeEach(() => {
  vi.stubEnv("JIDOKA_TOKEN", "");
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("migrateCrewToTeam", () => {
  it("renames the pre-0.3 crew fields and keeps ids", () => {
    const raw: Record<string, unknown> = {
      crew: [{ id: "crew-concierge" }],
      workspaces: [{ id: "w1", crewId: "crew-concierge" }, { id: "w2" }],
      jobs: [{ id: "j1", crewId: "crew-concierge" }],
      schedules: [{ id: "s1", targetCrewId: "crew-concierge" }, "junk"],
    };
    expect(migrateCrewToTeam(raw)).toBe(4);
    expect(raw).toEqual({
      team: [{ id: "crew-concierge" }],
      workspaces: [{ id: "w1", memberId: "crew-concierge" }, { id: "w2" }],
      jobs: [{ id: "j1", memberId: "crew-concierge" }],
      schedules: [{ id: "s1", targetMemberId: "crew-concierge" }, "junk"],
    });
    expect(migrateCrewToTeam(raw)).toBe(0);
  });

  it("never overwrites a field that already has the new name", () => {
    const raw: Record<string, unknown> = { crew: [{ id: "old" }], team: [{ id: "new" }], workspaces: "x" };
    expect(migrateCrewToTeam(raw)).toBe(1);
    expect(raw).toEqual({ team: [{ id: "new" }], workspaces: "x" });
  });

  it("rewrites state.json once on load", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-team-"));
    try {
      const file = path.join(dir, "state.json");
      await fs.writeFile(
        file,
        JSON.stringify({ crew: [{ id: "crew-concierge", name: "Rina" }], jobs: [{ id: "j1", crewId: "crew-concierge" }] })
      );
      const store = new DataStore(dir);
      await store.init();
      expect(store.getState().team.map((m) => m.id)).toEqual(["crew-concierge"]);
      expect(store.getState().jobs[0].memberId).toBe("crew-concierge");
      const saved = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
      expect(saved).toHaveProperty("team");
      expect(saved).not.toHaveProperty("crew");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

function socketCommand(socketPath: string, payload: unknown): Promise<{ ok: boolean; data?: unknown }> {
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
        resolve(JSON.parse(buf.slice(0, nl)) as { ok: boolean; data?: unknown });
      }
    });
  });
}

describe("legacy crew aliases", () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  let baseUrl: string;

  const api = (pathname: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: {
        authorization: `Bearer ${server.harness.store.getToken()}`,
        "content-type": "application/json",
        ...init.headers,
      },
    });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-srv-team-"));
    server = await startServer({ host: "127.0.0.1", port: 0, dataDir: dir });
    baseUrl = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("serves /api/crew as /api/team, including member memory", async () => {
    const team = (await (await api("/api/team")).json()) as TeamMember[];
    expect(await (await api("/api/crew")).json()).toEqual(team);
    const lead = team[0];
    expect(lead.id).toBe("member-lead");

    const added = await api("/api/crew", { method: "POST", body: JSON.stringify({ engine: "agy" }) });
    expect(added.status).toBe(201);
    const member = (await added.json()) as TeamMember;
    expect(member).toMatchObject({ name: "Member", engine: "agy" });
    expect(member.id).toMatch(/^member-[0-9a-f]{8}$/);

    const saved = await api(`/api/crew/${lead.id}/memory`, { method: "POST", body: JSON.stringify({ content: "- fact" }) });
    expect(saved.status).toBe(200);
    expect(await (await api(`/api/team/${lead.id}/memory`)).json()).toMatchObject({ content: "- fact" });
    expect((await api("/api/team/nope/memory")).status).toBe(404);
  });

  it("accepts crewId and targetCrewId from older clients", async () => {
    const member = await server.harness.addTeamMember({ name: "Sam", engine: "agy" });
    const res = await api("/api/jobs", {
      method: "POST",
      body: JSON.stringify({ title: "T", instructions: "I", crewId: member.id, autoStart: false }),
    });
    expect(((await res.json()) as TeamJob).memberId).toBe(member.id);

    const sched = await api("/api/schedules", {
      method: "POST",
      body: JSON.stringify({ name: "S", cron: "0 9 * * *", prompt: "p", engine: "agy", targetCrewId: member.id }),
    });
    expect(((await sched.json()) as ScheduledPrompt).targetMemberId).toBe(member.id);

    const sock = server.harness.store.socketPath;
    const viaSocket = await socketCommand(sock, { cmd: "job.add", args: { title: "S", instructions: "x", crewId: member.id } });
    expect((viaSocket.data as TeamJob).memberId).toBe(member.id);
    for (const cmd of ["team", "crew"]) {
      const listed = await socketCommand(sock, { cmd, args: {} });
      expect((listed.data as { team: TeamMember[] }).team.map((m) => m.name)).toContain("Sam");
    }
  });
});
