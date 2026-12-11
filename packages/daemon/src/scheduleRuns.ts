import type { ScheduledPrompt, Workspace } from "@nakhoda/shared";
import type { RunOutcomeStatus } from "./delivery/index.js";
import { cleanExcerpt } from "./delivery/format.js";
import { errorMessage, logEvent } from "./log.js";
import { ValidationError } from "./runtime/engines.js";

export interface RunOutcome {
  status: RunOutcomeStatus;
  text: string;
}

export interface ScheduleRunHandle {
  /** Binds the run to the workspace it was sent to, once that is resolved. */
  attach(workspaceId: string): void;
  /** Call once the prompt reached the agent; starts screen polling for tmux workspaces. */
  dispatched(): void;
  /** Idempotent: only the first outcome of a run counts. */
  finish(outcome: RunOutcome): void;
}

export interface ScheduleRunTrackerDeps {
  getWorkspace(id: string): Workspace | undefined;
  captureScreen(externalRef: string, lines: number): Promise<string>;
  onFinish(scheduleId: string, outcome: RunOutcome): void;
}

export interface ScheduleRunTrackerOptions {
  timeoutMs?: number;
  pollMs?: number;
  screenLines?: number;
}

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_POLL_MS = 5_000;
const DEFAULT_SCREEN_LINES = 40;
// Bounds what is persisted in state.json and handed to formatters, which truncate further per platform.
export const MAX_RUN_EXCERPT_CHARS = 8_000;

export class ScheduleBusyError extends ValidationError {
  constructor(readonly scheduleName: string) {
    super(`Schedule "${scheduleName}" is still running; wait for it to finish`);
    this.name = "ScheduleBusyError";
  }
}

export function runTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.NAKHODA_SCHEDULE_TIMEOUT_MS);
  return Number.isInteger(configured) && configured >= 1000 ? configured : DEFAULT_TIMEOUT_MS;
}

/** Keeps the tail of long output: for an agent run the conclusion is at the end. */
export function excerptTail(text: string, maxChars = MAX_RUN_EXCERPT_CHARS): string {
  const clean = cleanExcerpt(text);
  if (clean.length <= maxChars) return clean;
  return `…${clean.slice(clean.length - maxChars + 1)}`;
}

function lastLines(screen: string, n: number): string {
  return cleanExcerpt(screen).split("\n").slice(-n).join("\n");
}

interface ActiveRun {
  scheduleId: string;
  workspaceId: string | undefined;
  timeout: NodeJS.Timeout;
  poll: NodeJS.Timeout | null;
  polling: boolean;
  done: boolean;
}

/**
 * Follows one in-flight run per schedule until it finishes: chat runs end via their turn callbacks,
 * tmux runs when the workspace leaves "working" (quiet output), and either kind on timeout.
 */
export class ScheduleRunTracker {
  private readonly active = new Map<string, ActiveRun>();
  private readonly timeoutMs: number;
  private readonly pollMs: number;
  private readonly screenLines: number;

  constructor(
    private readonly deps: ScheduleRunTrackerDeps,
    options: ScheduleRunTrackerOptions = {}
  ) {
    this.timeoutMs = options.timeoutMs ?? runTimeoutFromEnv();
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.screenLines = options.screenLines ?? DEFAULT_SCREEN_LINES;
  }

  isActive(scheduleId: string): boolean {
    return this.active.has(scheduleId);
  }

  /**
   * Claims the schedule's run slot synchronously, so callers can await target resolution afterwards
   * without a second trigger slipping in; the workspace can be attached once known.
   */
  begin(scheduleId: string, workspaceId?: string): ScheduleRunHandle {
    if (this.active.has(scheduleId)) throw new Error(`Run already active for ${scheduleId}`);
    const run: ActiveRun = {
      scheduleId,
      workspaceId,
      timeout: setTimeout(() => {
        this.onTimeout(run).catch((err: unknown) => {
          logEvent("error", "schedule", "timeout_handling_failed", { scheduleId, error: errorMessage(err) });
          this.complete(run, { status: "timeout", text: "" });
        });
      }, this.timeoutMs),
      poll: null,
      polling: false,
      done: false,
    };
    this.active.set(scheduleId, run);
    return {
      attach: (id) => {
        run.workspaceId = id;
      },
      dispatched: () => {
        const ws = run.workspaceId ? this.deps.getWorkspace(run.workspaceId) : undefined;
        if (run.done || ws?.backend !== "tmux") return;
        run.poll = setInterval(() => this.pollTmux(run), this.pollMs);
      },
      finish: (outcome) => this.complete(run, outcome),
    };
  }

  /** A removed workspace can never report completion, so its run fails now instead of at timeout. */
  workspaceRemoved(workspaceId: string): void {
    for (const run of [...this.active.values()]) {
      if (run.workspaceId === workspaceId) {
        this.complete(run, { status: "error", text: "Workspace was removed before the run finished" });
      }
    }
  }

  /** Drops a run without reporting an outcome (its schedule is gone); true when one was active. */
  cancel(scheduleId: string): boolean {
    const run = this.active.get(scheduleId);
    if (!run) return false;
    run.done = true;
    this.clearTimers(run);
    this.active.delete(scheduleId);
    return true;
  }

  /** Drops timers without finishing runs: the daemon is going away and restart reconciles them. */
  stopAll(): void {
    for (const run of this.active.values()) this.clearTimers(run);
    this.active.clear();
  }

  private clearTimers(run: ActiveRun): void {
    clearTimeout(run.timeout);
    if (run.poll) clearInterval(run.poll);
    run.poll = null;
  }

  private complete(run: ActiveRun, outcome: RunOutcome): void {
    if (run.done) return;
    run.done = true;
    this.clearTimers(run);
    this.active.delete(run.scheduleId);
    try {
      this.deps.onFinish(run.scheduleId, { status: outcome.status, text: excerptTail(outcome.text) });
    } catch (err) {
      logEvent("error", "schedule", "finish_handler_failed", { scheduleId: run.scheduleId, error: errorMessage(err) });
    }
  }

  private async captureTail(ws: Workspace): Promise<string> {
    if (!ws.externalRef) return "";
    try {
      return lastLines(await this.deps.captureScreen(ws.externalRef, this.screenLines), this.screenLines);
    } catch (err) {
      logEvent("warn", "schedule", "screen_capture_failed", { workspaceId: ws.id, error: errorMessage(err) });
      return `(screen unavailable: ${errorMessage(err)})`;
    }
  }

  private pollTmux(run: ActiveRun): void {
    if (run.polling || run.done) return;
    const ws = run.workspaceId ? this.deps.getWorkspace(run.workspaceId) : undefined;
    if (!ws) {
      this.complete(run, { status: "error", text: "Workspace was removed before the run finished" });
      return;
    }
    if (ws.status === "working") return;
    run.polling = true;
    void this.captureTail(ws)
      .then((text) => this.complete(run, { status: "ok", text }))
      .finally(() => {
        run.polling = false;
      });
  }

  private async onTimeout(run: ActiveRun): Promise<void> {
    if (run.done) return;
    const ws = run.workspaceId ? this.deps.getWorkspace(run.workspaceId) : undefined;
    const screen = ws?.backend === "tmux" ? await this.captureTail(ws) : "";
    const note = `No result after ${Math.round(this.timeoutMs / 1000)}s`;
    this.complete(run, { status: "timeout", text: screen ? `${note}\n${screen}` : note });
  }
}

/** Runs persisted as running died with the previous daemon; true when anything changed. */
export function reconcileInterruptedRuns(schedules: ScheduledPrompt[], now = Date.now()): boolean {
  let changed = false;
  for (const sched of schedules) {
    if (sched.lastStatus !== "running") continue;
    sched.lastStatus = "error";
    sched.lastError = "Interrupted: the daemon restarted while this run was in progress.";
    sched.lastOutput = sched.lastError;
    sched.lastFinishedAt = now;
    changed = true;
  }
  return changed;
}
