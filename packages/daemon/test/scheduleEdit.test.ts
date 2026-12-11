import { describe, expect, it } from "vitest";
import type { ScheduledPrompt } from "@nakhoda/shared";
import { applySchedulePatch, parseSchedulePatch } from "../src/scheduleEdit.js";
import { CronValidationError } from "../src/scheduler.js";
import { ValidationError } from "../src/runtime/engines.js";

const sched = (overrides: Partial<ScheduledPrompt> = {}): ScheduledPrompt => ({
  id: "sched-1",
  name: "nightly",
  cron: "0 3 * * *",
  prompt: "summarize",
  engine: "claude",
  cwd: "/tmp",
  enabled: true,
  nextRunAt: 1,
  runWorkspaceId: "ws-1",
  ...overrides,
});

describe("parseSchedulePatch", () => {
  it("accepts and normalizes every editable field", () => {
    expect(
      parseSchedulePatch({
        name: "  Morning  ",
        cron: "*/15 * * * *",
        prompt: " triage ",
        engine: "claude:work",
        deliver: ["slack", "slack"],
        notifyOn: "failure",
      })
    ).toEqual({
      name: "Morning",
      cron: "*/15 * * * *",
      prompt: "triage",
      engine: "claude:work",
      deliver: ["slack"],
      notifyOn: "failure",
    });
  });

  it("maps cleared delivery fields to their reset values", () => {
    expect(parseSchedulePatch({ deliver: null, notifyOn: "" })).toEqual({ deliver: [], notifyOn: "always" });
  });

  it.each([
    [{}, /Nothing to update/],
    [{ enabled: true }, /Unknown schedule field\(s\): enabled/],
    [{ name: "" }, /name must be a non-empty string/],
    [{ name: 5 }, /name must be a non-empty string/],
    [{ name: "x".repeat(121) }, /name must be at most 120/],
    [{ prompt: "   " }, /prompt must be a non-empty string/],
    [{ prompt: "x".repeat(20_001) }, /prompt must be at most 20000/],
    [{ cron: "" }, /cron must be a non-empty string/],
    [{ engine: "" }, /engine must not be empty/],
    [{ engine: "gpt" }, /engine must be one of/],
    [{ deliver: "slack" }, /deliver must be an array/],
    [{ notifyOn: "never" }, /notifyOn must be one of/],
  ])("rejects %j", (body, message) => {
    expect(() => parseSchedulePatch(body)).toThrow(ValidationError);
    expect(() => parseSchedulePatch(body)).toThrow(message);
  });

  it("rejects crons that are malformed or never fire", () => {
    expect(() => parseSchedulePatch({ cron: "5- * * * *" })).toThrow(CronValidationError);
    expect(() => parseSchedulePatch({ cron: "0 0 30 2 *" })).toThrow(/never fires/);
  });
});

describe("applySchedulePatch", () => {
  it("recomputes the next run when the cron changes on an enabled schedule", () => {
    const s = sched();
    expect(applySchedulePatch(s, { cron: "*/5 * * * *" })).toBe(true);
    expect(s.cron).toBe("*/5 * * * *");
    expect(s.nextRunAt).toBeGreaterThan(Date.now());
  });

  it("keeps a paused schedule unscheduled", () => {
    const s = sched({ enabled: false, nextRunAt: undefined });
    applySchedulePatch(s, { cron: "*/5 * * * *" });
    expect(s.nextRunAt).toBeUndefined();
  });

  it("drops the reused run workspace only when the engine actually changes", () => {
    const s = sched();
    applySchedulePatch(s, { engine: "claude" });
    expect(s.runWorkspaceId).toBe("ws-1");
    applySchedulePatch(s, { engine: "agy" });
    expect(s).toMatchObject({ engine: "agy", runWorkspaceId: undefined });
  });

  it("applies text and delivery fields and reports no-op patches", () => {
    const s = sched({ deliver: ["slack"] });
    expect(applySchedulePatch(s, { name: "n2", prompt: "p2", deliver: [], notifyOn: "success" })).toBe(true);
    expect(s).toMatchObject({ name: "n2", prompt: "p2", deliver: undefined, notifyOn: "success" });
    expect(applySchedulePatch(s, { name: "n2", cron: s.cron })).toBe(false);
  });
});
