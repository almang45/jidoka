import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledPrompt, Workspace } from "@nakhoda/shared";
import {
  MAX_RUN_EXCERPT_CHARS,
  ScheduleRunTracker,
  excerptTail,
  reconcileInterruptedRuns,
  runTimeoutFromEnv,
  type RunOutcome,
} from "../src/scheduleRuns.js";

const ws = (overrides: Partial<Workspace>): Workspace =>
  ({ id: "ws-1", backend: "tmux", status: "working", externalRef: "jd-1", ...overrides }) as Workspace;

describe("ScheduleRunTracker", () => {
  let workspaces: Map<string, Workspace>;
  let finished: Array<[string, RunOutcome]>;
  let captureScreen: ReturnType<typeof vi.fn<(ref: string, lines: number) => Promise<string>>>;
  let tracker: ScheduleRunTracker;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    workspaces = new Map();
    finished = [];
    captureScreen = vi.fn(async () => "line1\nline2\nline3\n\n");
    tracker = new ScheduleRunTracker(
      {
        getWorkspace: (id) => workspaces.get(id),
        captureScreen,
        onFinish: (id, outcome) => finished.push([id, outcome]),
      },
      { timeoutMs: 60_000, pollMs: 1000, screenLines: 2 }
    );
  });

  afterEach(() => {
    tracker.stopAll();
    vi.useRealTimers();
  });

  it("finishes chat runs through the handle, once", () => {
    workspaces.set("ws-1", ws({ backend: "chat" }));
    const run = tracker.begin("s1", "ws-1");
    run.dispatched();
    expect(tracker.isActive("s1")).toBe(true);
    run.finish({ status: "ok", text: "reply\n" });
    run.finish({ status: "error", text: "late" });
    expect(finished).toEqual([["s1", { status: "ok", text: "reply" }]]);
    expect(tracker.isActive("s1")).toBe(false);
  });

  it("refuses a second active run for the same schedule", () => {
    tracker.begin("s1", "ws-1");
    expect(() => tracker.begin("s1", "ws-1")).toThrow(/already active/);
  });

  it("finishes tmux runs with the last N screen lines once the workspace leaves working", async () => {
    const w = ws({});
    workspaces.set(w.id, w);
    tracker.begin("s1", w.id).dispatched();
    await vi.advanceTimersByTimeAsync(3000);
    expect(finished).toEqual([]);
    w.status = "idle";
    await vi.advanceTimersByTimeAsync(1000);
    expect(captureScreen).toHaveBeenCalledWith("jd-1", 2);
    expect(finished).toEqual([["s1", { status: "ok", text: "line2\nline3" }]]);
  });

  it("times out tmux runs with the screen tail", async () => {
    workspaces.set("ws-1", ws({}));
    tracker.begin("s1", "ws-1").dispatched();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(finished).toEqual([["s1", { status: "timeout", text: "No result after 60s\nline2\nline3" }]]);
  });

  it("times out chat runs and ignores the late turn end", async () => {
    workspaces.set("ws-1", ws({ backend: "chat" }));
    const run = tracker.begin("s1", "ws-1");
    await vi.advanceTimersByTimeAsync(60_000);
    run.finish({ status: "ok", text: "late" });
    expect(finished).toEqual([["s1", { status: "timeout", text: "No result after 60s" }]]);
  });

  it("reports capture failures in the excerpt instead of failing the run", async () => {
    captureScreen.mockRejectedValue(new Error("no pane"));
    workspaces.set("ws-1", ws({ status: "idle" }));
    tracker.begin("s1", "ws-1").dispatched();
    await vi.advanceTimersByTimeAsync(1000);
    expect(finished).toEqual([["s1", { status: "ok", text: "(screen unavailable: no pane)" }]]);
  });

  it("fails runs whose workspace disappears or is removed", async () => {
    workspaces.set("ws-1", ws({}));
    tracker.begin("s1", "ws-1").dispatched();
    workspaces.delete("ws-1");
    await vi.advanceTimersByTimeAsync(1000);
    tracker.begin("s2", "ws-2");
    tracker.workspaceRemoved("ws-2");
    expect(finished.map(([id, o]) => [id, o.status])).toEqual([
      ["s1", "error"],
      ["s2", "error"],
    ]);
  });

  it("claims the slot before the workspace is known and polls once one is attached", async () => {
    const run = tracker.begin("s1");
    expect(tracker.isActive("s1")).toBe(true);
    expect(() => tracker.begin("s1")).toThrow(/already active/);
    tracker.workspaceRemoved("ws-1");
    expect(tracker.isActive("s1")).toBe(true);
    workspaces.set("ws-1", ws({ status: "idle" }));
    run.attach("ws-1");
    run.dispatched();
    await vi.advanceTimersByTimeAsync(1000);
    expect(finished).toEqual([["s1", { status: "ok", text: "line2\nline3" }]]);
  });

  it("times out an unattached run without a screen", async () => {
    tracker.begin("s1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(finished).toEqual([["s1", { status: "timeout", text: "No result after 60s" }]]);
  });

  it("cancel drops a run without reporting and ignores its late outcome", async () => {
    workspaces.set("ws-1", ws({}));
    const run = tracker.begin("s1", "ws-1");
    run.dispatched();
    expect(tracker.cancel("s1")).toBe(true);
    expect(tracker.cancel("s1")).toBe(false);
    expect(tracker.isActive("s1")).toBe(false);
    run.finish({ status: "ok", text: "late" });
    run.dispatched();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(finished).toEqual([]);
    expect(captureScreen).not.toHaveBeenCalled();
  });

  it("stopAll drops timers without reporting", async () => {
    workspaces.set("ws-1", ws({}));
    tracker.begin("s1", "ws-1").dispatched();
    tracker.stopAll();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(finished).toEqual([]);
  });

  it("survives a throwing finish handler", () => {
    const t = new ScheduleRunTracker(
      {
        getWorkspace: () => undefined,
        captureScreen,
        onFinish: () => {
          throw new Error("handler");
        },
      },
      { timeoutMs: 1000 }
    );
    expect(() => t.begin("s1", "ws").finish({ status: "ok", text: "" })).not.toThrow();
    expect(t.isActive("s1")).toBe(false);
  });
});

describe("helpers", () => {
  it("keeps the tail of long excerpts", () => {
    const out = excerptTail(`${"a".repeat(MAX_RUN_EXCERPT_CHARS)}END`);
    expect(out).toHaveLength(MAX_RUN_EXCERPT_CHARS);
    expect(out.startsWith("…")).toBe(true);
    expect(out.endsWith("END")).toBe(true);
  });

  it("reads the run timeout from env with a sane floor", () => {
    expect(runTimeoutFromEnv({ NAKHODA_SCHEDULE_TIMEOUT_MS: "120000" })).toBe(120_000);
    expect(runTimeoutFromEnv({ NAKHODA_SCHEDULE_TIMEOUT_MS: "5" })).toBe(30 * 60_000);
    expect(runTimeoutFromEnv({})).toBe(30 * 60_000);
  });

  it("marks runs left 'running' by a dead daemon as interrupted", () => {
    const schedules = [
      { id: "a", lastStatus: "running" },
      { id: "b", lastStatus: "ok" },
    ] as ScheduledPrompt[];
    expect(reconcileInterruptedRuns(schedules, 5)).toBe(true);
    expect(schedules[0]).toMatchObject({ lastStatus: "error", lastFinishedAt: 5, lastError: expect.stringMatching(/restarted/) });
    expect(schedules[1].lastStatus).toBe("ok");
    expect(reconcileInterruptedRuns(schedules)).toBe(false);
  });
});
