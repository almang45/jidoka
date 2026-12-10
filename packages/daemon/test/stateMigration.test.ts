import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { CrewMember, ScheduledPrompt, Workspace } from "@jidoka/shared";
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
    memoryPath: "/tmp/m.md",
    createdAt: 1,
    usage,
  };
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
      schedules: [],
    };
    const report = migrateLegacyState(state);
    expect(state.workspaces.map((w) => w.id)).toEqual(["w1"]);
    expect(report.removedHerdrWorkspaces).toEqual([
      { id: "hc-a1", name: "name-hc-a1" },
      { id: "hc-a2", name: "name-hc-a2" },
    ]);
    // A dropped herdr workspace is not also reported as an engine conversion.
    expect(report.convertedWorkspaces).toEqual([]);
    expect(logged()).toEqual([
      expect.objectContaining({ level: "warn", component: "store", event: "legacy_herdr_workspaces_removed", count: 2 }),
    ]);
  });

  it("keeps hermes records, moving them to shell and disabling crew and schedules", () => {
    const state: LegacyStateInput = {
      workspaces: [workspace("w1", "hermes", "chat")],
      crew: [crew("c1", "hermes"), crew("c2", "claude")],
      schedules: [schedule("s1", "hermes"), schedule("s2", "agy")],
    };
    const report = migrateLegacyState(state);

    expect(state.workspaces[0]).toMatchObject({ engine: "shell", backend: "chat" });
    expect(state.workspaces[0].messages).toHaveLength(1);
    expect(state.crew[0]).toMatchObject({ engine: "shell", archived: true });
    expect(state.crew[1]).not.toHaveProperty("archived");
    expect(state.schedules[0]).toMatchObject({ engine: "shell", enabled: false });
    expect(state.schedules[1]).toMatchObject({ engine: "agy", enabled: true });
    expect(report).toEqual({
      removedHerdrWorkspaces: [],
      convertedWorkspaces: ["w1"],
      disabledCrew: ["c1"],
      disabledSchedules: ["s1"],
    });
    expect(logged()).toEqual([
      expect.objectContaining({ level: "warn", event: "legacy_hermes_engine_migrated", disabledSchedules: ["s1"] }),
    ]);
  });
});
