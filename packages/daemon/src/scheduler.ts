import type { ScheduledPrompt } from "@jidoka/shared";

function matchField(expr: string, value: number, min: number, max: number): boolean {
  if (expr === "*") return true;
  for (const part of expr.split(",")) {
    if (part.includes("/")) {
      const [range, stepStr] = part.split("/");
      const step = Math.max(1, Number(stepStr) || 1);
      if (range === "*") {
        if ((value - min) % step === 0) return true;
      } else if (range.includes("-")) {
        const [a, b] = range.split("-").map(Number);
        if (value >= a && value <= b && (value - a) % step === 0) return true;
      }
    } else if (part.includes("-")) {
      const [a, b] = part.split("-").map(Number);
      if (value >= a && value <= b) return true;
    } else {
      const num = Number(part);
      if (!Number.isNaN(num) && num >= min && num <= max && num === value) return true;
    }
  }
  return false;
}

export function cronMatches(cron: string, date: Date): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [min, hour, dom, mon, dow] = parts;
  return (
    matchField(min, date.getMinutes(), 0, 59) &&
    matchField(hour, date.getHours(), 0, 23) &&
    matchField(dom, date.getDate(), 1, 31) &&
    matchField(mon, date.getMonth() + 1, 1, 12) &&
    matchField(dow, date.getDay(), 0, 6)
  );
}

export function nextCronRun(cron: string, from = new Date()): number | undefined {
  const probe = new Date(from.getTime());
  probe.setSeconds(0, 0);
  probe.setMinutes(probe.getMinutes() + 1);
  // Look ahead up to 14 days
  for (let i = 0; i < 14 * 24 * 60; i++) {
    if (cronMatches(cron, probe)) {
      return probe.getTime();
    }
    probe.setMinutes(probe.getMinutes() + 1);
  }
  return undefined;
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
    this.timer = setInterval(() => {
      const now = new Date();
      const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
      if (key === this.lastMinuteKey) return;
      this.lastMinuteKey = key;

      for (const sched of this.getSchedules()) {
        if (!sched.enabled) continue;
        if (cronMatches(sched.cron, now)) {
          this.onTrigger(sched).catch((err) => {
            console.error(`[scheduler] failed trigger ${sched.name}:`, err);
          });
        }
      }
    }, 15_000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
