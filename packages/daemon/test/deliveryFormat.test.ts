import { describe, expect, it } from "vitest";
import {
  PLATFORM_LIMITS,
  TRUNCATION_MARKER,
  cleanExcerpt,
  encodeHeaderValue,
  escapeSlack,
  escapeTelegramMarkdown,
  ntfyPayload,
  plainText,
  slackText,
  telegramText,
  truncateText,
  webhookPayload,
  type DeliveryMessage,
} from "../src/delivery/format.js";

const msg = (overrides: Partial<DeliveryMessage> = {}): DeliveryMessage => ({
  scheduleId: "sched-1",
  scheduleName: "Nightly triage",
  status: "ok",
  excerpt: "All 3 PRs reviewed.",
  finishedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  ...overrides,
});

describe("plainText", () => {
  it("renders '<name> — <status>\\n<excerpt>'", () => {
    expect(plainText(msg(), "slack")).toBe("Nightly triage — succeeded\nAll 3 PRs reviewed.");
    expect(plainText(msg({ status: "error", excerpt: "boom" }), "slack")).toBe("Nightly triage — failed\nboom");
    expect(plainText(msg({ status: "timeout", excerpt: "" }), "slack")).toBe("Nightly triage — timed out");
  });

  it.each(Object.entries(PLATFORM_LIMITS))("fits the %s limit", (type, { max, unit }) => {
    const text = plainText(msg({ excerpt: "é".repeat(60_000) }), type as keyof typeof PLATFORM_LIMITS);
    const size = unit === "bytes" ? Buffer.byteLength(text) : text.length;
    expect(size).toBeLessThanOrEqual(max);
    expect(text.endsWith(TRUNCATION_MARKER)).toBe(true);
  });
});

describe("cleanExcerpt", () => {
  it("strips ANSI/OSC sequences and control chars, normalizes newlines and trims blank edges", () => {
    const raw = "\n\u001b[31mred\u001b[0m text  \r\nnext\u0007\u001b]0;title\u0007 line\t\n\n\n";
    expect(cleanExcerpt(raw)).toBe("red text\nnext line");
  });
});

describe("truncateText", () => {
  it("returns short text untouched", () => {
    expect(truncateText("abc", 10)).toBe("abc");
  });

  it("never splits a surrogate pair", () => {
    const out = truncateText("😀".repeat(20), 20);
    expect(out.length).toBeLessThanOrEqual(20);
    expect(out.replace(TRUNCATION_MARKER, "")).toMatch(/^(😀)+$/u);
  });

  it("measures bytes when asked", () => {
    const out = truncateText("ü".repeat(100), 50, "bytes");
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(50);
    expect(out.startsWith("ü")).toBe(true);
  });

  it("degrades to (part of) the marker when the limit is tiny", () => {
    expect(truncateText("abcdefghijklmnop", 3)).toBe(TRUNCATION_MARKER.slice(0, 3));
  });
});

describe("escaping", () => {
  it("escapes every Telegram MarkdownV2 reserved character", () => {
    const reserved = "_*[]()~`>#+-=|{}.!\\";
    expect(escapeTelegramMarkdown(reserved)).toBe(
      reserved
        .split("")
        .map((c) => `\\${c}`)
        .join("")
    );
    expect(escapeTelegramMarkdown("plain text 123")).toBe("plain text 123");
  });

  it("bolds the escaped headline and escapes the excerpt for Telegram", () => {
    expect(telegramText(msg({ scheduleName: "v1.2 [prod]", excerpt: "done! (2 files)" }))).toBe(
      "*v1\\.2 \\[prod\\] — succeeded*\ndone\\! \\(2 files\\)"
    );
  });

  it("falls back to plain escaping when the headline itself was truncated", () => {
    const text = telegramText(msg({ scheduleName: "x".repeat(5000) }));
    expect(text.startsWith("*")).toBe(false);
    expect(text.length).toBeLessThanOrEqual(PLATFORM_LIMITS.telegram.max * 2);
  });

  it("escapes Slack control characters so output cannot ping or link", () => {
    expect(escapeSlack("<!channel> a & b > c")).toBe("&lt;!channel&gt; a &amp; b &gt; c");
    expect(slackText(msg({ excerpt: "<@U123>" }))).toBe("Nightly triage — succeeded\n&lt;@U123&gt;");
  });
});

describe("ntfy / webhook payloads", () => {
  it("keeps ASCII titles verbatim and RFC 2047-encodes the rest; CR/LF never reach a header", () => {
    expect(encodeHeaderValue("Nightly — ok")).toBe(`=?UTF-8?B?${Buffer.from("Nightly — ok").toString("base64")}?=`);
    expect(encodeHeaderValue("a\r\nInjected: 1")).toBe("a Injected: 1");
    expect(ntfyPayload(msg({ scheduleName: "plain" }))).toEqual({
      title: encodeHeaderValue("plain — succeeded"),
      body: "All 3 PRs reviewed.",
      tags: "white_check_mark",
    });
    expect(ntfyPayload(msg({ status: "error", excerpt: "" })).tags).toBe("warning");
  });

  it("caps the ntfy body at 4096 bytes", () => {
    expect(Buffer.byteLength(ntfyPayload(msg({ excerpt: "ж".repeat(5000) })).body)).toBeLessThanOrEqual(4096);
  });

  it("sends structured JSON to generic webhooks", () => {
    expect(webhookPayload(msg())).toEqual({
      schedule: { id: "sched-1", name: "Nightly triage" },
      status: "ok",
      text: "Nightly triage — succeeded\nAll 3 PRs reviewed.",
      finishedAt: "2026-01-02T03:04:05.000Z",
    });
  });
});
