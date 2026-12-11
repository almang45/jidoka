import type {
  DeliveryChannelsState,
  ScheduleDeliveryResult,
  ScheduleNotifyOn,
  ScheduledPrompt,
} from "@nakhoda/shared";
import { errorMessage, logEvent } from "../log.js";
import { ValidationError } from "../runtime/engines.js";
import { CHANNEL_ID_PATTERN, channelSecrets, type ChannelRegistry } from "./channels.js";
import type { DeliveryMessage, RunOutcomeStatus } from "./format.js";
import { DEFAULT_RETRY_POLICY, DeliveryError, redact, sendToChannel, type RetryPolicy, type TransportDeps } from "./transport.js";

export { ChannelRegistry } from "./channels.js";
export type { RunOutcomeStatus } from "./format.js";

const MAX_DELIVER_CHANNELS = 8;
const NOTIFY_ON: ReadonlySet<string> = new Set(["success", "failure", "always"]);

/** Validates a schedule's `deliver` list: channel ids only, deduplicated; existence is checked at send time. */
export function parseDeliverList(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new ValidationError("deliver must be an array of channel ids");
  const ids = [...new Set(raw)];
  if (ids.length > MAX_DELIVER_CHANNELS) {
    throw new ValidationError(`deliver accepts at most ${MAX_DELIVER_CHANNELS} channels`);
  }
  for (const id of ids) {
    if (typeof id !== "string" || !CHANNEL_ID_PATTERN.test(id)) {
      throw new ValidationError("deliver entries must be channel ids matching [a-z0-9][a-z0-9_-]{0,31}");
    }
  }
  return ids as string[];
}

export function parseNotifyOn(raw: unknown): ScheduleNotifyOn | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string" && NOTIFY_ON.has(raw)) return raw as ScheduleNotifyOn;
  throw new ValidationError("notifyOn must be one of success, failure, always");
}

export function shouldNotify(notifyOn: ScheduleNotifyOn | undefined, status: RunOutcomeStatus): boolean {
  if (notifyOn === "success") return status === "ok";
  if (notifyOn === "failure") return status !== "ok";
  return true;
}

export class ChannelNotConfiguredError extends ValidationError {
  constructor(readonly channelId: string) {
    super(`Delivery channel not configured: ${channelId}`);
    this.name = "ChannelNotConfiguredError";
  }
}

/** Fans finished schedule runs out to the configured channels; never throws on delivery failure. */
export class ScheduleDelivery {
  constructor(
    readonly registry: ChannelRegistry,
    private readonly policy: RetryPolicy = DEFAULT_RETRY_POLICY,
    private readonly deps: TransportDeps = {}
  ) {}

  state(reload = false): Promise<DeliveryChannelsState> {
    return reload ? this.registry.reload().then(() => this.registry.state()) : this.registry.state();
  }

  /** Returns undefined when nothing was due for delivery (no channels, or notifyOn filtered it out). */
  async deliverRun(
    sched: ScheduledPrompt,
    outcome: { status: RunOutcomeStatus; text: string },
    finishedAt = Date.now()
  ): Promise<ScheduleDeliveryResult | undefined> {
    const targets = sched.deliver ?? [];
    if (targets.length === 0 || !shouldNotify(sched.notifyOn, outcome.status)) return undefined;
    const msg: DeliveryMessage = {
      scheduleId: sched.id,
      scheduleName: sched.name,
      status: outcome.status,
      excerpt: outcome.text,
      finishedAt,
    };
    const results = await Promise.all(targets.map((id) => this.sendOne(id, msg)));
    return {
      at: Date.now(),
      delivered: results.filter((r) => r.error === undefined).map((r) => r.channel),
      failed: results.flatMap((r) => (r.error === undefined ? [] : [{ channel: r.channel, error: r.error }])),
    };
  }

  /** Sends a fixed test message; throws ChannelNotConfiguredError or DeliveryError. */
  async sendTest(channelId: string): Promise<{ attempts: number }> {
    const channel = await this.registry.get(channelId);
    if (!channel) throw new ChannelNotConfiguredError(channelId);
    const result = await sendToChannel(
      channel,
      {
        scheduleId: "test",
        scheduleName: "Nakhoda test",
        status: "ok",
        excerpt: `Delivery channel "${channelId}" is working.`,
        finishedAt: Date.now(),
      },
      this.policy,
      this.deps
    );
    logEvent("info", "delivery", "test_sent", { channel: channel.id, type: channel.type, attempts: result.attempts });
    return result;
  }

  private async sendOne(channelId: string, msg: DeliveryMessage): Promise<{ channel: string; error?: string }> {
    const channel = await this.registry.get(channelId);
    if (!channel) {
      logEvent("warn", "delivery", "channel_missing", { scheduleId: msg.scheduleId, channel: channelId });
      return { channel: channelId, error: "channel not configured" };
    }
    try {
      const { attempts } = await sendToChannel(channel, msg, this.policy, this.deps);
      logEvent("info", "delivery", "delivered", {
        scheduleId: msg.scheduleId,
        channel: channel.id,
        type: channel.type,
        status: msg.status,
        attempts,
      });
      return { channel: channelId };
    } catch (err) {
      // DeliveryError messages are already redacted; anything else is unexpected and kept generic.
      const error = err instanceof DeliveryError ? err.message : redact(`unexpected error: ${errorMessage(err)}`, channelSecrets(channel));
      logEvent("error", "delivery", "delivery_failed", {
        scheduleId: msg.scheduleId,
        channel: channel.id,
        type: channel.type,
        attempts: err instanceof DeliveryError ? err.attempts : undefined,
        error,
      });
      return { channel: channelId, error };
    }
  }
}
