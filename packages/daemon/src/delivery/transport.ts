import crypto from "node:crypto";
import { errorMessage, logEvent } from "../log.js";
import { channelSecrets, type ChannelConfig } from "./channels.js";
import { ntfyPayload, slackText, telegramText, webhookPayload, type DeliveryMessage } from "./format.js";

export interface RetryPolicy {
  /** Total tries including the first one. */
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Per-attempt request timeout. */
  timeoutMs: number;
}

export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = {
  attempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 15_000,
  timeoutMs: 10_000,
};

export interface TransportDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** [0, 1); injectable so backoff jitter is deterministic in tests. */
  random?: () => number;
}

export interface OutboundRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

const MAX_ERROR_BODY_CHARS = 200;
const TELEGRAM_API = "https://api.telegram.org";

export class DeliveryError extends Error {
  constructor(
    message: string,
    readonly attempts: number,
    readonly retryable: boolean
  ) {
    super(message);
    this.name = "DeliveryError";
  }
}

/** Removes every secret (token, webhook URL or path) from a message before it is logged or returned. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...secrets].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Exponential backoff with full jitter in the upper half, capped; a server Retry-After wins if sooner than the cap. */
export function backoffDelay(attempt: number, policy: RetryPolicy, random: () => number, retryAfterMs?: number): number {
  if (retryAfterMs !== undefined) return Math.min(Math.max(retryAfterMs, 0), policy.maxDelayMs);
  const exp = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
  return Math.round(exp / 2 + (random() * exp) / 2);
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : date - Date.now();
}

const isRetryableStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

async function responseSnippet(res: Response): Promise<string> {
  try {
    const text = (await res.text()).replace(/\s+/g, " ").trim();
    return text.slice(0, MAX_ERROR_BODY_CHARS);
  } catch (err) {
    return `(body unreadable: ${errorMessage(err)})`;
  }
}

/** POSTs with a per-attempt timeout and bounded retries on network errors, timeouts, 408, 429 and 5xx. */
export async function postWithRetry(
  req: OutboundRequest,
  secrets: readonly string[],
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  deps: TransportDeps = {}
): Promise<{ attempts: number }> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  let lastError = "no attempt made";

  for (let attempt = 1; attempt <= policy.attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), policy.timeoutMs);
    let retryAfterMs: number | undefined;
    try {
      const res = await doFetch(req.url, {
        method: "POST",
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
        redirect: "error",
      });
      if (res.ok) {
        // Drain so the keep-alive socket is released.
        await res.arrayBuffer().catch((err: unknown) => {
          logEvent("debug", "delivery", "response_drain_failed", { error: redact(errorMessage(err), secrets) });
        });
        return { attempts: attempt };
      }
      const snippet = await responseSnippet(res);
      lastError = redact(`HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`, secrets);
      if (!isRetryableStatus(res.status)) throw new DeliveryError(lastError, attempt, false);
      retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
    } catch (err) {
      if (err instanceof DeliveryError) throw err;
      const cause = (err as { cause?: unknown }).cause;
      const detail = controller.signal.aborted
        ? `timed out after ${policy.timeoutMs}ms`
        : `${errorMessage(err)}${cause ? ` (${errorMessage(cause)})` : ""}`;
      lastError = redact(detail, secrets);
    } finally {
      clearTimeout(timer);
    }
    if (attempt < policy.attempts) await sleep(backoffDelay(attempt, policy, random, retryAfterMs));
  }
  throw new DeliveryError(lastError, policy.attempts, true);
}

/** Builds the platform-specific request for one channel. */
export function buildRequest(channel: ChannelConfig, msg: DeliveryMessage): OutboundRequest {
  switch (channel.type) {
    case "telegram":
      return {
        url: `${TELEGRAM_API}/bot${channel.botToken}/sendMessage`,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: channel.chatId,
          text: telegramText(msg),
          parse_mode: "MarkdownV2",
          disable_web_page_preview: true,
        }),
      };
    case "slack":
      return {
        url: channel.webhookUrl,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: slackText(msg) }),
      };
    case "ntfy": {
      const payload = ntfyPayload(msg);
      return {
        url: channel.topicUrl,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          Title: payload.title,
          Tags: payload.tags,
          ...(channel.token ? { Authorization: `Bearer ${channel.token}` } : {}),
        },
        body: payload.body,
      };
    }
    case "webhook": {
      const body = JSON.stringify(webhookPayload(msg));
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (channel.secret) {
        // Lets the receiver verify origin and integrity without a shared bearer on the wire.
        const signature = `sha256=${crypto.createHmac("sha256", channel.secret).update(body).digest("hex")}`;
        headers["X-Nakhoda-Signature"] = signature;
        // Receivers written for 0.2 verify the old header; drop it once they have moved.
        headers["X-Jidoka-Signature"] = signature;
      }
      return { url: channel.url, headers, body };
    }
  }
}

export async function sendToChannel(
  channel: ChannelConfig,
  msg: DeliveryMessage,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  deps: TransportDeps = {}
): Promise<{ attempts: number }> {
  return postWithRetry(buildRequest(channel, msg), channelSecrets(channel), policy, deps);
}
