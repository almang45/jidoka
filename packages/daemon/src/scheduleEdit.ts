import type { AgentEngine, ScheduleNotifyOn, ScheduledPrompt } from "@nakhoda/shared";
import { parseDeliverList, parseNotifyOn } from "./delivery/index.js";
import { ValidationError, parseEngine } from "./runtime/engines.js";
import { nextCronRun, validateCron } from "./scheduler.js";

export interface SchedulePatch {
  name?: string;
  cron?: string;
  prompt?: string;
  engine?: AgentEngine;
  deliver?: string[];
  notifyOn?: ScheduleNotifyOn;
}

const EDITABLE_FIELDS: ReadonlySet<string> = new Set(["name", "cron", "prompt", "engine", "deliver", "notifyOn"]);
const MAX_NAME_CHARS = 120;
const MAX_PROMPT_CHARS = 20_000;

function nonEmptyText(raw: unknown, field: string, max: number): string {
  if (typeof raw !== "string" || raw.trim() === "") throw new ValidationError(`${field} must be a non-empty string`);
  const value = raw.trim();
  if (value.length > max) throw new ValidationError(`${field} must be at most ${max} characters`);
  return value;
}

/**
 * Validates a PATCH body completely before anything is applied, so a bad field never leaves a
 * schedule half-edited. Unknown fields are rejected to surface client typos instead of ignoring them.
 */
export function parseSchedulePatch(body: Record<string, unknown>): SchedulePatch {
  const unknown = Object.keys(body).filter((k) => !EDITABLE_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ValidationError(`Unknown schedule field(s): ${unknown.join(", ")}`);
  }
  const patch: SchedulePatch = {};
  if (body.name !== undefined) patch.name = nonEmptyText(body.name, "name", MAX_NAME_CHARS);
  if (body.prompt !== undefined) patch.prompt = nonEmptyText(body.prompt, "prompt", MAX_PROMPT_CHARS);
  if (body.cron !== undefined) {
    const cron = nonEmptyText(body.cron, "cron", 200);
    validateCron(cron);
    patch.cron = cron;
  }
  if (body.engine !== undefined) {
    if (body.engine === null || body.engine === "") throw new ValidationError("engine must not be empty");
    patch.engine = parseEngine(body.engine);
  }
  if (body.deliver !== undefined) patch.deliver = parseDeliverList(body.deliver) ?? [];
  if (body.notifyOn !== undefined) patch.notifyOn = parseNotifyOn(body.notifyOn) ?? "always";
  if (Object.keys(patch).length === 0) throw new ValidationError("Nothing to update");
  return patch;
}

/** Applies an already-validated patch; true when the schedule changed. */
export function applySchedulePatch(sched: ScheduledPrompt, patch: SchedulePatch): boolean {
  const before = JSON.stringify(sched);
  if (patch.name !== undefined) sched.name = patch.name;
  if (patch.prompt !== undefined) sched.prompt = patch.prompt;
  if (patch.cron !== undefined && patch.cron !== sched.cron) {
    sched.cron = patch.cron;
    sched.nextRunAt = sched.enabled ? nextCronRun(patch.cron) : undefined;
  }
  if (patch.engine !== undefined && patch.engine !== sched.engine) {
    sched.engine = patch.engine;
    // The reused run workspace was started on the old engine; the next fire creates a fresh one.
    sched.runWorkspaceId = undefined;
  }
  if (patch.deliver !== undefined) sched.deliver = patch.deliver.length ? patch.deliver : undefined;
  if (patch.notifyOn !== undefined) sched.notifyOn = patch.notifyOn;
  return JSON.stringify(sched) !== before;
}
