import type { DeliveryChannelType } from "@nakhoda/shared";

export type RunOutcomeStatus = "ok" | "error" | "timeout";

export interface DeliveryMessage {
  scheduleId: string;
  scheduleName: string;
  status: RunOutcomeStatus;
  excerpt: string;
  finishedAt: number;
}

export const STATUS_LABEL: Readonly<Record<RunOutcomeStatus, string>> = {
  ok: "succeeded",
  error: "failed",
  timeout: "timed out",
};

/**
 * Telegram counts UTF-16 units after entity parsing; ntfy turns bodies over 4096 bytes into
 * attachments; Slack truncates incoming-webhook text at 40k chars. The webhook cap is our own.
 */
export const PLATFORM_LIMITS: Readonly<Record<DeliveryChannelType, { max: number; unit: "chars" | "bytes" }>> = {
  telegram: { max: 4096, unit: "chars" },
  slack: { max: 40_000, unit: "chars" },
  ntfy: { max: 4096, unit: "bytes" },
  webhook: { max: 16_384, unit: "chars" },
};

export const TRUNCATION_MARKER = "\n…[truncated]";

// CSI/OSC escape sequences from terminal captures, then remaining C0 controls except \t and \n.
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// eslint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** Makes agent output safe to embed: no escape sequences, CRLF normalized, trailing blank lines gone. */
export function cleanExcerpt(text: string): string {
  const normalized = text.replace(ANSI_PATTERN, "").replace(/\r\n?/g, "\n").replace(CONTROL_PATTERN, "");
  // trimEnd per line and an outer newline trim are linear, unlike anchored `[ \t]+$` / `\n+$` regexes.
  return trimNewlines(
    normalized
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
  );
}

function trimNewlines(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "\n") start++;
  while (end > start && text[end - 1] === "\n") end--;
  return text.slice(start, end);
}

const utf8Length = (s: string): number => Buffer.byteLength(s, "utf8");
const unitLength = (s: string): number => s.length;

/** Cuts on a code-point boundary so a surrogate pair is never split, then appends the marker. */
export function truncateText(text: string, max: number, unit: "chars" | "bytes" = "chars"): string {
  const measure = unit === "bytes" ? utf8Length : unitLength;
  if (measure(text) <= max) return text;
  const budget = max - measure(TRUNCATION_MARKER);
  if (budget <= 0) return TRUNCATION_MARKER.slice(0, Math.max(0, max));
  const points = Array.from(text);
  let lo = 0;
  let hi = points.length;
  // Largest prefix (in code points) whose measured size fits the budget.
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(points.slice(0, mid).join("")) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return `${points.slice(0, lo).join("")}${TRUNCATION_MARKER}`;
}

const TELEGRAM_SPECIALS = /[_*[\]()~`>#+\-=|{}.!\\]/g;

/** MarkdownV2 requires every reserved character outside entities to be backslash-escaped. */
export function escapeTelegramMarkdown(text: string): string {
  return text.replace(TELEGRAM_SPECIALS, (c) => `\\${c}`);
}

/** Slack mrkdwn only reserves &, < and > (they would otherwise form links and mentions). */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function headline(msg: DeliveryMessage): string {
  return `${msg.scheduleName} — ${STATUS_LABEL[msg.status]}`;
}

/** "<schedule name> — <status>\n<result excerpt>", fitted to the platform limit before escaping. */
export function plainText(msg: DeliveryMessage, type: DeliveryChannelType): string {
  const { max, unit } = PLATFORM_LIMITS[type];
  const excerpt = cleanExcerpt(msg.excerpt);
  return truncateText(excerpt ? `${headline(msg)}\n${excerpt}` : headline(msg), max, unit);
}

export function telegramText(msg: DeliveryMessage): string {
  const text = plainText(msg, "telegram");
  const head = headline(msg);
  // Bold the headline only when truncation left it intact (an absurdly long name may not be).
  if (!text.startsWith(head)) return escapeTelegramMarkdown(text);
  return `*${escapeTelegramMarkdown(head)}*${escapeTelegramMarkdown(text.slice(head.length))}`;
}

export function slackText(msg: DeliveryMessage): string {
  return escapeSlack(plainText(msg, "slack"));
}

/** ntfy reads RFC 2047 encoded-words in headers; raw UTF-8 or CR/LF in a header is unsafe. */
export function encodeHeaderValue(value: string): string {
  const flat = value.replace(/[\r\n]+/g, " ").trim();
  if (/^[\x20-\x7e]*$/.test(flat)) return flat;
  return `=?UTF-8?B?${Buffer.from(flat, "utf8").toString("base64")}?=`;
}

export function ntfyPayload(msg: DeliveryMessage): { title: string; body: string; tags: string } {
  const excerpt = cleanExcerpt(msg.excerpt) || headline(msg);
  const { max } = PLATFORM_LIMITS.ntfy;
  return {
    title: encodeHeaderValue(truncateText(headline(msg), 200)),
    body: truncateText(excerpt, max, "bytes"),
    tags: msg.status === "ok" ? "white_check_mark" : "warning",
  };
}

export function webhookPayload(msg: DeliveryMessage): Record<string, unknown> {
  return {
    schedule: { id: msg.scheduleId, name: msg.scheduleName },
    status: msg.status,
    text: plainText(msg, "webhook"),
    finishedAt: new Date(msg.finishedAt).toISOString(),
  };
}
