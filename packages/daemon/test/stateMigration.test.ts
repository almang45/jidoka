import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { TeamJob, TeamMember, ScheduledPrompt, Workspace } from "@jidoka/shared";
import {
  killLegacyHerdrViewerSessions,
  migrateLegacyState,
  migrationChanged,
  type LegacyStateInput,
} from "../src/stateMigration.js";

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

function member(id: string, engine: string): TeamMember {
  return {
    id,
    name: id,
    role: "r",
    avatarColor: "#000",
    engine: engine as TeamMember["engine"],
    defaultCwd: "/tmp",
    personality: { verbosity: 3, formality: 3, warmth: 3, directness: 3, humor: 3 },
    memoryPath: `/tmp/${id}.md`,
    createdAt: 1,
    usage,
  };
}

function job(id: string, memberId: string): TeamJob {
  return { id, title: `title-${id}`, instructions: "i", memberId, cwd: "/tmp", status: "todo", createdAt: 1, updatedAt: 1, usage };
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
      team: [member("c1", "agy")],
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
      workspaces: [workspace("hc-a1", "claude", "herdr"), workspace("hc-a2", "shell", "herdr"), workspace("w1", "shell", "tmux")],
      team: [member("c1", "agy")],
      jobs: [job("j1", "c1")],
      schedules: [schedule("s1", "agy")],
    };
    const report = migrateLegacyState(state);
    expect(state.workspaces.map((w) => w.id)).toEqual(["w1"]);
    expect(state.team).toHaveLength(1);
    expect(state.jobs).toHaveLength(1);
    expect(state.schedules).toHaveLength(1);
    expect(migrationChanged(report)).toBe(true);
    expect(report.removedHerdrWorkspaces).toEqual([
      { id: "hc-a1", name: "name-hc-a1" },
      { id: "hc-a2", name: "name-hc-a2" },
    ]);
    expect(logged()).toEqual([
      expect.objectContaining({ level: "warn", component: "store", event: "legacy_herdr_workspaces_removed", count: 2 }),
    ]);
  });
});

describe("killLegacyHerdrViewerSessions", () => {
  let stderr: MockInstance<typeof process.stderr.write>;

  beforeEach(() => {
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const tmuxWith = (names: string[]) => ({
    listSessions: vi.fn(async () => names.map((name) => ({ name }))),
    killSession: vi.fn(async (_name: string): Promise<void> => undefined),
  });

  it("kills jdh- viewer sessions but spares workspace sessions", async () => {
    const tmux = tmuxWith(["jdh-hc-a1", "jd-abc123", "jdh-kept", "other"]);
    const kept = { ...workspace("w1", "shell", "tmux"), externalRef: "jdh-kept" };
    await expect(killLegacyHerdrViewerSessions(tmux, [kept])).resolves.toEqual(["jdh-hc-a1"]);
    expect(tmux.killSession.mock.calls).toEqual([["jdh-hc-a1"]]);
    expect(JSON.parse(String(stderr.mock.calls[0][0]))).toMatchObject({
      level: "warn",
      event: "legacy_herdr_viewer_sessions_killed",
      sessions: ["jdh-hc-a1"],
    });
  });

  it("does nothing and logs nothing when no viewer session is left", async () => {
    const tmux = tmuxWith(["jd-abc123"]);
    await expect(killLegacyHerdrViewerSessions(tmux, [])).resolves.toEqual([]);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it("logs and never throws when tmux fails", async () => {
    const tmux = tmuxWith([]);
    tmux.listSessions.mockRejectedValueOnce(new Error("no tmux"));
    await expect(killLegacyHerdrViewerSessions(tmux, [])).resolves.toEqual([]);
    expect(JSON.parse(String(stderr.mock.calls[0][0]))).toMatchObject({
      level: "warn",
      event: "legacy_herdr_viewer_sweep_failed",
      error: "no tmux",
    });
  });
});
