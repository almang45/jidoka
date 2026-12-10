import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { CrewJob, CrewMember, ScheduledPrompt, Workspace } from "@jidoka/shared";
import { migrateLegacyState, migrationChanged, type LegacyStateInput } from "../src/stateMigration.js";

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

function workspace(id: string, engine: string, backend: string): Workspace {
  return {
    id,
    name: `name-${id}`,
    engine: engine as Workspace["engine"],
    backend: backend as Workspace["backend"],
    cwd: "/tmp",
    status: "idle",
    activity: "",
    unread: 0,
    needsAttention: false,
    createdAt: 1,
    updatedAt: 1,
    usage,
    messages: [{ id: "m1", role: "user", content: "keep me", timestamp: 1 }],
  };
}

function crew(id: string, engine: string): CrewMember {
  return {
    id,
    name: id,
    role: "r",
    avatarColor: "#000",
    engine: engine as CrewMember["engine"],
    defaultCwd: "/tmp",
    personality: { verbosity: 3, formality: 3, warmth: 3, directness: 3, humor: 3 },
    memoryPath: `/tmp/${id}.md`,
    createdAt: 1,
    usage,
  };
}

function job(id: string, crewId: string): CrewJob {
  return { id, title: `title-${id}`, instructions: "i", crewId, cwd: "/tmp", status: "todo", createdAt: 1, updatedAt: 1, usage };
}

function schedule(id: string, engine: string): ScheduledPrompt {
  return { id, name: id, cron: "* * * * *", prompt: "p", engine: engine as ScheduledPrompt["engine"], cwd: "/tmp", enabled: true };
}

describe("migrateLegacyState", () => {
  let stderr: MockInstance<typeof process.stderr.write>;

  beforeEach(() => {
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const logged = (): Record<string, unknown>[] =>
    stderr.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

  it("leaves current state untouched and logs nothing", () => {
    const state: LegacyStateInput = {
      workspaces: [workspace("w1", "claude", "chat"), workspace("w2", "shell", "tmux")],
      crew: [crew("c1", "agy")],
      jobs: [job("j1", "c1")],
      schedules: [schedule("s1", "claude:work")],
    };
    const before = structuredClone(state);
    const report = migrateLegacyState(state);
    expect(migrationChanged(report)).toBe(false);
    expect(state).toEqual(before);
    expect(stderr).not.toHaveBeenCalled();
  });

  it("drops herdr workspaces and logs them once", () => {
    const state: LegacyStateInput = {
      workspaces: [workspace("hc-a1", "claude", "herdr"), workspace("hc-a2", "hermes", "herdr"), workspace("w1", "shell", "tmux")],
      crew: [],
      jobs: [],
      schedules: [],
    };
    const report = migrateLegacyState(state);
    expect(state.workspaces.map((w) => w.id)).toEqual(["w1"]);
    expect(report.removedHerdrWorkspaces).toEqual([
      { id: "hc-a1", name: "name-hc-a1" },
      { id: "hc-a2", name: "name-hc-a2" },
    ]);
    // A herdr workspace running hermes is reported once, as herdr.
    expect(report.removedHermesWorkspaces).toEqual([]);
    expect(logged()).toEqual([
      expect.objectContaining({ level: "warn", component: "store", event: "legacy_herdr_workspaces_removed", count: 2 }),
    ]);
  });

  it("drops hermes workspaces, crew with their jobs and schedules, keeping memory files", () => {
    const state: LegacyStateInput = {
      workspaces: [workspace("w1", "hermes", "chat"), workspace("w2", "agy", "tmux")],
      crew: [crew("c1", "hermes"), crew("c2", "claude")],
      jobs: [job("j1", "c1"), job("j2", "c2")],
      schedules: [schedule("s1", "hermes"), schedule("s2", "agy")],
    };
    const report = migrateLegacyState(state);

    expect(state.workspaces.map((w) => w.id)).toEqual(["w2"]);
    expect(state.crew.map((c) => c.id)).toEqual(["c2"]);
    expect(state.jobs.map((j) => j.id)).toEqual(["j2"]);
    expect(state.schedules.map((s) => s.id)).toEqual(["s2"]);
    expect(JSON.stringify(state)).not.toContain("hermes");
    expect(migrationChanged(report)).toBe(true);
    expect(report).toEqual({
      removedHerdrWorkspaces: [],
      removedHermesWorkspaces: [{ id: "w1", name: "name-w1" }],
      removedHermesCrew: [{ id: "c1", name: "c1" }],
      removedHermesJobs: [{ id: "j1", name: "title-j1" }],
      removedHermesSchedules: [{ id: "s1", name: "s1" }],
      keptMemoryFiles: ["/tmp/c1.md"],
    });
    expect(logged()).toEqual([
      expect.objectContaining({
        level: "warn",
        component: "store",
        event: "legacy_hermes_records_removed",
        count: 4,
        memoryFilesLeftInPlace: ["/tmp/c1.md"],
      }),
    ]);
  });
});
