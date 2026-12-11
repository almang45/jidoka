import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledPrompt } from "@nakhoda/shared";
import {
  CronValidationError,
  cronMatches,
  nextCronRun,
  parseCron,
  PromptScheduler,
  validateCron,
} from "../src/scheduler.js";
import { ValidationError } from "../src/runtime/engines.js";

const stderrEvents = (spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> =>
  spy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

// Local-time constructor keeps the tests independent of the runner's TZ.
const at = (y: number, mo: number, d: number, h = 0, mi = 0): Date =>
  new Date(y, mo - 1, d, h, mi, 0, 0);

describe("parseCron / validateCron", () => {
  it.each([
    "* * * * *",
    "*/15 * * * *",
    "0 9-17 * * 1-5",
    "0,30 8,20 1,15 * *",
    "5/10 * * * *",
    "0 0 * * 7",
    "0 0 1-31/2 * *",
    "  0   0  *  *  *  ",
    "0 0 * jan,DEC sun-sat",
  ])("accepts %j", (expr) => {
    expect(() => validateCron(expr)).not.toThrow();
  });

  it.each([
    ["", /expected 5 fields/],
    ["* * * *", /expected 5 fields/],
    ["* * * * * *", /expected 5 fields/],
    ["5- * * * *", /minute.*"5-"/],
    ["a-b * * * *", /minute.*"a-b"/],
    ["*/x * * * *", /minute.*step/],
    ["*/0 * * * *", /minute.*step/],
    ["60 * * * *", /minute.*out of range 0-59/],
    ["* 24 * * *", /hour.*out of range 0-23/],
    ["* * 0 * *", /day-of-month.*out of range 1-31/],
    ["* * 32 * *", /day-of-month.*out of range 1-31/],
    ["* * * 13 *", /month.*out of range 1-12/],
    ["* * * * 8", /day-of-week.*out of range 0-7/],
    ["10-5 * * * *", /minute.*start 10 greater than end 5/],
    ["1,,2 * * * *", /minute.*empty/],
    ["1.5 * * * *", /minute/],
    ["-1 * * * *", /minute/],
    ["* * * foo *", /month/],
  ])("rejects %j with a descriptive error", (expr, message) => {
    expect(() => validateCron(expr)).toThrow(CronValidationError);
    expect(() => validateCron(expr)).toThrow(message);
  });

  it("maps day-of-week 7 to Sunday (0)", () => {
    const parsed = parseCron("0 0 * * 7");
    expect([...parsed.daysOfWeek]).toEqual([0]);
  });

  it("expands steps over explicit ranges and single starts", () => {
    expect([...parseCron("1-10/3 * * * *").minutes]).toEqual([1, 4, 7, 10]);
    expect([...parseCron("50/5 * * * *").minutes]).toEqual([50, 55]);
  });

  it("flags day fields restricted only when they do not start with *", () => {
    expect(parseCron("0 0 */2 * 1")).toMatchObject({ domRestricted: false, dowRestricted: true });
    expect(parseCron("0 0 1 * *")).toMatchObject({ domRestricted: true, dowRestricted: false });
  });

  it("is a ValidationError so callers map it to a client error", () => {
    expect(() => validateCron("*/x * * * *")).toThrow(ValidationError);
  });

  it("rejects expressions that can never fire", () => {
    expect(() => validateCron("0 0 30 2 *")).toThrow(/never fires/);
    expect(() => validateCron("0 0 31 4,6,9,11 *")).toThrow(/never fires/);
  });
});

describe("cronMatches", () => {
  it("matches wildcards and exact values", () => {
    expect(cronMatches("* * * * *", at(2025, 3, 4, 5, 6))).toBe(true);
    expect(cronMatches("30 14 * * *", at(2025, 3, 4, 14, 30))).toBe(true);
    expect(cronMatches("30 14 * * *", at(2025, 3, 4, 14, 31))).toBe(false);
  });

  it("matches steps, ranges and lists", () => {
    expect(cronMatches("*/15 * * * *", at(2025, 1, 1, 0, 45))).toBe(true);
    expect(cronMatches("*/15 * * * *", at(2025, 1, 1, 0, 46))).toBe(false);
    expect(cronMatches("0 9-17 * * *", at(2025, 1, 1, 17, 0))).toBe(true);
    expect(cronMatches("0 9-17 * * *", at(2025, 1, 1, 18, 0))).toBe(false);
    expect(cronMatches("0 8,20 * * *", at(2025, 1, 1, 20, 0))).toBe(true);
  });

  it("treats day-of-week 7 as Sunday", () => {
    // 2025-03-02 is a Sunday.
    expect(cronMatches("0 0 * * 7", at(2025, 3, 2))).toBe(true);
    expect(cronMatches("0 0 * * 5-7", at(2025, 3, 2))).toBe(true);
    expect(cronMatches("0 0 * * 7", at(2025, 3, 3))).toBe(false);
  });

  it("fires when EITHER day-of-month or day-of-week matches if both are restricted", () => {
    // 2025-03-15 is a Saturday, 2025-03-17 is a Monday.
    expect(cronMatches("0 0 15 * 1", at(2025, 3, 15))).toBe(true);
    expect(cronMatches("0 0 15 * 1", at(2025, 3, 17))).toBe(true);
    expect(cronMatches("0 0 15 * 1", at(2025, 3, 16))).toBe(false);
  });

  it("ANDs day fields when one of them starts with *", () => {
    // 2025-03-17 is a Monday and an odd day; */2 from 1 means odd days.
    expect(cronMatches("0 0 */2 * 1", at(2025, 3, 17))).toBe(true);
    expect(cronMatches("0 0 */2 * 1", at(2025, 3, 24))).toBe(false);
    expect(cronMatches("0 0 * * 1", at(2025, 3, 18))).toBe(false);
  });

  it("matches month and weekday names", () => {
    expect(cronMatches("0 0 * feb mon-fri", at(2025, 2, 3))).toBe(true);
    expect(cronMatches("0 0 * feb mon-fri", at(2025, 2, 2))).toBe(false);
  });

  it("throws on invalid expressions instead of silently never matching", () => {
    expect(() => cronMatches("5- * * * *", new Date())).toThrow(CronValidationError);
  });

  it("accepts a pre-parsed expression", () => {
    expect(cronMatches(parseCron("0 12 * * *"), at(2025, 6, 1, 12, 0))).toBe(true);
  });
});

describe("nextCronRun", () => {
  it("returns the next matching minute strictly after `from`", () => {
    const from = at(2025, 1, 1, 10, 0);
    expect(nextCronRun("* * * * *", from)).toBe(at(2025, 1, 1, 10, 1).getTime());
    expect(nextCronRun("0 * * * *", from)).toBe(at(2025, 1, 1, 11, 0).getTime());
  });

  it("ignores seconds in `from`", () => {
    const from = new Date(2025, 0, 1, 10, 0, 59, 999);
    expect(nextCronRun("1 10 * * *", from)).toBe(at(2025, 1, 1, 10, 1).getTime());
  });

  it("rolls over day, month and year boundaries", () => {
    expect(nextCronRun("30 9 * * *", at(2025, 1, 31, 23, 59))).toBe(at(2025, 2, 1, 9, 30).getTime());
    expect(nextCronRun("0 0 1 1 *", at(2025, 6, 15))).toBe(at(2026, 1, 1).getTime());
  });

  it("finds the next leap day", () => {
    expect(nextCronRun("0 0 29 2 *", at(2025, 3, 1))).toBe(at(2028, 2, 29).getTime());
    expect(nextCronRun("0 0 29 2 *", at(2024, 2, 29, 0, 0))).toBe(at(2028, 2, 29).getTime());
  });

  it("skips the non-leap century year 2100", () => {
    expect(nextCronRun("0 0 29 2 *", at(2097, 1, 1))).toBe(at(2104, 2, 29).getTime());
  });

  it("finds the 31st beyond a two-week horizon", () => {
    expect(nextCronRun("0 0 31 * *", at(2025, 4, 1))).toBe(at(2025, 5, 31).getTime());
  });

  it("uses OR semantics for restricted day-of-month and day-of-week", () => {
    // From Sun 2025-03-02: next Monday (03-03) comes before the 15th.
    expect(nextCronRun("0 0 15 * 1", at(2025, 3, 2, 12))).toBe(at(2025, 3, 3).getTime());
  });

  it("finds weekday-only schedules across a weekend", () => {
    // Fri 2025-03-07 18:00 -> Mon 2025-03-10 09:00
    expect(nextCronRun("0 9 * * 1-5", at(2025, 3, 7, 18))).toBe(at(2025, 3, 10, 9).getTime());
  });

  it("returns undefined for expressions that can never fire", () => {
    expect(nextCronRun("0 0 30 2 *", at(2025, 1, 1))).toBeUndefined();
  });

  it("is fast for sparse schedules", () => {
    const started = performance.now();
    for (let i = 0; i < 50; i++) nextCronRun("59 23 29 2 *", at(2097, 1, 1));
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("throws on invalid expressions", () => {
    expect(() => nextCronRun("*/x * * * *")).toThrow(CronValidationError);
  });
});

describe("PromptScheduler", () => {
  const sched = (overrides: Partial<ScheduledPrompt>): ScheduledPrompt => ({
    id: "s1",
    name: "every-minute",
    cron: "* * * * *",
    prompt: "hello",
    engine: "claude",
    cwd: "/tmp",
    enabled: true,
    ...overrides,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(at(2025, 1, 1, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("triggers matching enabled schedules once per minute", async () => {
    const onTrigger = vi.fn().mockResolvedValue(undefined);
    const schedules = [
      sched({ id: "a" }),
      sched({ id: "b", enabled: false }),
      sched({ id: "c", cron: "5 * * * *" }),
    ];
    const scheduler = new PromptScheduler(() => schedules, onTrigger);
    scheduler.start();

    // Four 15s ticks inside the same minute fire only once.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger.mock.calls[0][0].id).toBe("a");

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const ids = onTrigger.mock.calls.map((c) => c[0].id);
    expect(ids.filter((id) => id === "a")).toHaveLength(6);
    expect(ids.filter((id) => id === "c")).toHaveLength(1);
    expect(ids).not.toContain("b");
    scheduler.stop();
  });

  it("is idempotent on start and stops cleanly", async () => {
    const onTrigger = vi.fn().mockResolvedValue(undefined);
    const scheduler = new PromptScheduler(() => [sched({})], onTrigger);
    scheduler.start();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onTrigger).toHaveBeenCalledTimes(1);

    scheduler.stop();
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it("logs trigger failures without stopping other schedules", async () => {
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const onTrigger = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(undefined);
    const scheduler = new PromptScheduler(
      () => [sched({ id: "a" }), sched({ id: "b" })],
      onTrigger
    );
    scheduler.start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onTrigger).toHaveBeenCalledTimes(2);
    expect(stderrEvents(errSpy)).toEqual([
      expect.objectContaining({ level: "error", component: "scheduler", event: "trigger_failed", scheduleId: "a", error: "boom" }),
    ]);
    scheduler.stop();
  });

  it("skips and logs stored schedules with invalid crons instead of crashing the tick", async () => {
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const onTrigger = vi.fn().mockResolvedValue(undefined);
    const scheduler = new PromptScheduler(
      () => [sched({ id: "bad", cron: "5- * * * *" }), sched({ id: "good" })],
      onTrigger
    );
    scheduler.start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger.mock.calls[0][0].id).toBe("good");
    expect(stderrEvents(errSpy)).toEqual([
      expect.objectContaining({ event: "invalid_stored_cron", scheduleId: "bad" }),
    ]);
    scheduler.stop();
  });
});
