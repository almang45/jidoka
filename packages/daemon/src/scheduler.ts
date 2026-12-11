import type { ScheduledPrompt } from "@nakhoda/shared";
import { errorMessage, logEvent } from "./log.js";
import { ValidationError } from "./runtime/engines.js";

/** A ValidationError so the HTTP layer answers 400 and the control socket returns the message. */
export class CronValidationError extends ValidationError {
  constructor(
    readonly expression: string,
    detail: string
  ) {
    super(`Invalid cron expression "${expression}": ${detail}`);
    this.name = "CronValidationError";
  }
}

export interface ParsedCron {
  readonly source: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  /** Vixie cron: a day field is "restricted" unless it starts with `*`. */
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
}

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  aliases?: Readonly<Record<string, number>>;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DOW_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const FIELDS: readonly FieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, aliases: Object.fromEntries(MONTH_NAMES.map((n, i) => [n, i + 1])) },
  // 7 is accepted as Sunday and folded to 0 after expansion.
  { name: "day-of-week", min: 0, max: 7, aliases: Object.fromEntries(DOW_NAMES.map((n, i) => [n, i])) },
];

// 2096 -> 2104 is the longest gap between Feb 29ths; anything rarer can never fire.
const MAX_LOOKAHEAD_YEARS = 9;

function parseValue(token: string, spec: FieldSpec, part: string, expr: string): number {
  const alias = spec.aliases?.[token.toLowerCase()];
  if (alias !== undefined) return alias;
  if (!/^\d+$/.test(token)) {
    throw new CronValidationError(expr, `${spec.name} field has invalid value "${part}"`);
  }
  const n = Number(token);
  if (n < spec.min || n > spec.max) {
    throw new CronValidationError(
      expr,
      `${spec.name} value ${n} in "${part}" is out of range ${spec.min}-${spec.max}`
    );
  }
  return n;
}

function parseField(field: string, spec: FieldSpec, expr: string): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    if (part === "") {
      throw new CronValidationError(expr, `${spec.name} field "${field}" has an empty list element`);
    }
    const [range, stepStr, ...extra] = part.split("/");
    if (extra.length > 0) {
      throw new CronValidationError(expr, `${spec.name} field has invalid value "${part}"`);
    }
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr) || Number(stepStr) < 1) {
        throw new CronValidationError(expr, `${spec.name} field "${part}" has invalid step "${stepStr}"`);
      }
      step = Number(stepStr);
    }

    let start: number;
    let end: number;
    if (range === "*") {
      start = spec.min;
      end = spec.max;
    } else if (range.includes("-")) {
      const bounds = range.split("-");
      if (bounds.length !== 2) {
        throw new CronValidationError(expr, `${spec.name} field has invalid value "${part}"`);
      }
      start = parseValue(bounds[0], spec, part, expr);
      end = parseValue(bounds[1], spec, part, expr);
      if (start > end) {
        throw new CronValidationError(
          expr,
          `${spec.name} range "${part}" has start ${start} greater than end ${end}`
        );
      }
    } else {
      start = parseValue(range, spec, part, expr);
      // Vixie cron treats `N/step` as `N-max/step`.
      end = stepStr === undefined ? start : spec.max;
    }

    for (let v = start; v <= end; v += step) values.add(v);
  }
  return values;
}

function compile(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) {
    throw new CronValidationError(
      expression,
      `expected 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`
    );
  }
  const [minutes, hours, daysOfMonth, months, rawDow] = fields.map((f, i) =>
    parseField(f, FIELDS[i], expression)
  );
  const daysOfWeek = new Set([...rawDow].map((d) => d % 7).sort((a, b) => a - b));
  return {
    source: expression,
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domRestricted: !fields[2].startsWith("*"),
    dowRestricted: !fields[4].startsWith("*"),
  };
}

/** Parses a 5-field cron expression; throws CronValidationError on any malformed field. */
export function parseCron(expression: string): ParsedCron {
  return compile(expression);
}

/**
 * Validates syntax and that the expression fires at least once in the lookahead window,
 * so schedules like `0 0 30 2 *` are rejected instead of being stored and never running.
 */
export function validateCron(expression: string, from = new Date()): ParsedCron {
  const parsed = compile(expression);
  if (findNext(parsed, from) === undefined) {
    throw new CronValidationError(expression, "never fires (no matching date exists)");
  }
  return parsed;
}

function dayMatches(c: ParsedCron, date: Date): boolean {
  const domOk = c.daysOfMonth.has(date.getDate());
  const dowOk = c.daysOfWeek.has(date.getDay());
  // Vixie cron: when both day fields are restricted, either one matching is enough.
  if (c.domRestricted && c.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

function toParsed(cron: string | ParsedCron): ParsedCron {
  return typeof cron === "string" ? compile(cron) : cron;
}

export function cronMatches(cron: string | ParsedCron, date: Date): boolean {
  const c = toParsed(cron);
  return (
    c.minutes.has(date.getMinutes()) &&
    c.hours.has(date.getHours()) &&
    c.months.has(date.getMonth() + 1) &&
    dayMatches(c, date)
  );
}

function findNext(c: ParsedCron, from: Date): number | undefined {
  const probe = new Date(from.getTime());
  probe.setSeconds(0, 0);
  probe.setMinutes(probe.getMinutes() + 1);
  const limit = new Date(probe.getTime());
  limit.setFullYear(limit.getFullYear() + MAX_LOOKAHEAD_YEARS);

  // Coarse-to-fine skipping: whole months, then days, then hours; at most ~60 minute steps per hour.
  while (probe.getTime() <= limit.getTime()) {
    if (!c.months.has(probe.getMonth() + 1)) {
      probe.setMonth(probe.getMonth() + 1, 1);
      probe.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(c, probe)) {
      probe.setDate(probe.getDate() + 1);
      probe.setHours(0, 0, 0, 0);
      continue;
    }
    if (!c.hours.has(probe.getHours())) {
      probe.setHours(probe.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!c.minutes.has(probe.getMinutes())) {
      probe.setMinutes(probe.getMinutes() + 1, 0, 0);
      continue;
    }
    return probe.getTime();
  }
  return undefined;
}

/**
 * Next fire time strictly after `from` (minute resolution, local time), or undefined if the
 * expression cannot fire within the lookahead window. Throws CronValidationError if malformed.
 */
export function nextCronRun(cron: string | ParsedCron, from = new Date()): number | undefined {
  return findNext(toParsed(cron), from);
}

export class PromptScheduler {
  private timer: NodeJS.Timeout | null = null;
  private lastMinuteKey = "";

  constructor(
    private getSchedules: () => ScheduledPrompt[],
    private onTrigger: (schedule: ScheduledPrompt) => Promise<void>
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 15_000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private tick(): void {
    const now = new Date();
    const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    if (key === this.lastMinuteKey) return;
    this.lastMinuteKey = key;

    for (const sched of this.getSchedules()) {
      if (!sched.enabled) continue;
      let due: boolean;
      try {
        due = cronMatches(sched.cron, now);
      } catch (err) {
        // Schedules persisted before validation existed may hold malformed crons; skip, don't abort the tick.
        logEvent("error", "scheduler", "invalid_stored_cron", {
          scheduleId: sched.id,
          scheduleName: sched.name,
          error: errorMessage(err),
        });
        continue;
      }
      if (!due) continue;
      this.onTrigger(sched).catch((err: unknown) => {
        logEvent("error", "scheduler", "trigger_failed", {
          scheduleId: sched.id,
          scheduleName: sched.name,
          error: errorMessage(err),
        });
      });
    }
  }
}
