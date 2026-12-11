import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledPrompt } from "@nakhoda/shared";
import { parseChannel, type ChannelConfig, type ChannelRegistry } from "../src/delivery/channels.js";
import type { DeliveryMessage } from "../src/delivery/format.js";
import {
  ChannelNotConfiguredError,
  ScheduleDelivery,
  parseDeliverList,
  parseNotifyOn,
  shouldNotify,
} from "../src/delivery/index.js";
import {
  DeliveryError,
  backoffDelay,
  buildRequest,
  postWithRetry,
  redact,
  type RetryPolicy,
} from "../src/delivery/transport.js";
import { ValidationError } from "../src/runtime/engines.js";

const BOT_TOKEN = "123456789:AAH-fake_token_value_for_tests_only_xyz";
const SLACK_URL = "https://hooks.slack.example.com/services/T000/B000/secretpath";
const POLICY: RetryPolicy = { attempts: 3, baseDelayMs: 100, maxDelayMs: 1000, timeoutMs: 50 };

const msg: DeliveryMessage = {
  scheduleId: "sched-1",
  scheduleName: "Nightly",
  status: "ok",
  excerpt: "done.",
  finishedAt: 0,
};

const response = (status: number, body = "", headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers });

describe("backoffDelay", () => {
  it("grows exponentially with jitter in the upper half and is capped", () => {
    expect(backoffDelay(1, POLICY, () => 0)).toBe(50);
    expect(backoffDelay(1, POLICY, () => 0.999)).toBe(100);
    expect(backoffDelay(3, POLICY, () => 1)).toBe(400);
    expect(backoffDelay(10, POLICY, () => 1)).toBe(1000);
  });

  it("honours Retry-After but never beyond the cap", () => {
    expect(backoffDelay(1, POLICY, () => 0, 300)).toBe(300);
    expect(backoffDelay(1, POLICY, () => 0, 60_000)).toBe(1000);
    expect(backoffDelay(1, POLICY, () => 0, -5)).toBe(0);
  });
});

describe("redact", () => {
  it("replaces every secret occurrence, longest first", () => {
    expect(redact(`bad ${SLACK_URL} and /services/T000/B000/secretpath`, [SLACK_URL, "/services/T000/B000/secretpath"])).toBe(
      "bad [redacted] and [redacted]"
    );
    expect(redact("abc", ["", "ab"])).toBe("abc");
  });
});

describe("postWithRetry", () => {
  let sleep: ReturnType<typeof vi.fn<(ms: number) => Promise<void>>>;
  const req = { url: "https://example.com/hook/s3cret", headers: {}, body: "{}" };

  beforeEach(() => {
    sleep = vi.fn(async () => undefined);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  it("returns on the first success", async () => {
    const fetchMock = vi.fn(async () => response(200, "ok"));
    await expect(postWithRetry(req, [], POLICY, { fetch: fetchMock, sleep })).resolves.toEqual({ attempts: 1 });
    expect(fetchMock).toHaveBeenCalledWith(
      req.url,
      expect.objectContaining({ method: "POST", body: "{}", redirect: "error", signal: expect.any(AbortSignal) })
    );
    expect(sleep).not.toHaveBeenCalled();
  });

  it("retries 5xx, 429 and network errors with backoff, then succeeds", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(503))
      .mockResolvedValueOnce(response(429, "", { "retry-after": "0.2" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(postWithRetry(req, [], POLICY, { fetch: fetchMock, sleep, random: () => 0 })).resolves.toEqual({
      attempts: 3,
    });
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([50, 200]);
  });

  it("gives up after the bounded number of attempts with a redacted error", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: new Error(`connect ECONNREFUSED ${req.url}`) });
    });
    const err = await postWithRetry(req, ["s3cret"], POLICY, { fetch: fetchMock, sleep }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeliveryError);
    expect(err).toMatchObject({ attempts: 3, retryable: true });
    expect((err as Error).message).toMatch(/fetch failed \(connect ECONNREFUSED/);
    expect((err as Error).message).not.toContain("s3cret");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry other 4xx responses", async () => {
    const fetchMock = vi.fn(async () => response(400, '{"description":"Bad Request: can\'t parse entities"}'));
    await expect(postWithRetry(req, [], POLICY, { fetch: fetchMock, sleep })).rejects.toMatchObject({
      message: expect.stringMatching(/^HTTP 400: .*can't parse entities/),
      attempts: 1,
      retryable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts a hanging request after the per-attempt timeout", async () => {
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        })
    );
    await expect(
      postWithRetry(req, [], { ...POLICY, attempts: 2 }, { fetch: fetchMock, sleep })
    ).rejects.toThrow("timed out after 50ms");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("buildRequest", () => {
  it("targets the Telegram Bot API with MarkdownV2", () => {
    const ch = parseChannel({ id: "tg", type: "telegram", botToken: BOT_TOKEN, chatId: "42" }, "env");
    const req = buildRequest(ch, msg);
    expect(req.url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);
    expect(JSON.parse(req.body)).toEqual({
      chat_id: "42",
      text: "*Nightly — succeeded*\ndone\\.",
      parse_mode: "MarkdownV2",
      disable_web_page_preview: true,
    });
  });

  it("posts Slack text to the incoming webhook", () => {
    const req = buildRequest(parseChannel({ id: "sl", type: "slack", webhookUrl: SLACK_URL }, "env"), msg);
    expect(req.url).toBe(SLACK_URL);
    expect(JSON.parse(req.body)).toEqual({ text: "Nightly — succeeded\ndone." });
  });

  it("publishes to an ntfy topic with title, tags and optional bearer", () => {
    const ch = parseChannel({ id: "nt", type: "ntfy", topicUrl: "http://localhost:8080/t", token: "tk_1" }, "env");
    const req = buildRequest(ch, msg);
    expect(req).toEqual({
      url: "http://localhost:8080/t",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        Title: expect.any(String),
        Tags: "white_check_mark",
        Authorization: "Bearer tk_1",
      },
      body: "done.",
    });
  });

  it("signs generic webhook bodies with HMAC-SHA256 when a secret is set", () => {
    const ch = parseChannel({ id: "wh", type: "webhook", url: "https://hooks.example.com/x", secret: "s3cret" }, "env");
    const req = buildRequest(ch, msg);
    const expected = crypto.createHmac("sha256", "s3cret").update(req.body).digest("hex");
    expect(req.headers["X-Nakhoda-Signature"]).toBe(`sha256=${expected}`);
    expect(req.headers["X-Jidoka-Signature"]).toBe(`sha256=${expected}`);
    const unsigned = buildRequest(parseChannel({ id: "wh", type: "webhook", url: "https://hooks.example.com/x" }, "env"), msg);
    expect(unsigned.headers["X-Nakhoda-Signature"]).toBeUndefined();
  });
});

describe("schedule delivery options", () => {
  it("validates deliver lists", () => {
    expect(parseDeliverList(undefined)).toBeUndefined();
    expect(parseDeliverList(["slack", "slack", "ops-tg"])).toEqual(["slack", "ops-tg"]);
    expect(() => parseDeliverList("slack")).toThrow(ValidationError);
    expect(() => parseDeliverList(["Bad Id"])).toThrow(/channel ids/);
    expect(() => parseDeliverList([1])).toThrow(/channel ids/);
    expect(() => parseDeliverList(Array.from({ length: 9 }, (_, i) => `c${i}`))).toThrow(/at most 8/);
  });

  it("validates notifyOn", () => {
    expect(parseNotifyOn(undefined)).toBeUndefined();
    expect(parseNotifyOn("failure")).toBe("failure");
    expect(() => parseNotifyOn("never")).toThrow(ValidationError);
  });

  it.each([
    [undefined, "ok", true],
    [undefined, "error", true],
    ["always", "timeout", true],
    ["success", "ok", true],
    ["success", "error", false],
    ["failure", "ok", false],
    ["failure", "error", true],
    ["failure", "timeout", true],
  ] as const)("notifyOn %s / status %s -> %s", (notifyOn, status, expected) => {
    expect(shouldNotify(notifyOn, status)).toBe(expected);
  });
});

describe("ScheduleDelivery", () => {
  const channels = new Map<string, ChannelConfig>([
    ["slack", parseChannel({ id: "slack", type: "slack", webhookUrl: SLACK_URL }, "env")],
    ["hook", parseChannel({ id: "hook", type: "webhook", url: "https://hooks.example.com/x" }, "file")],
  ]);
  const registry = {
    get: async (id: string) => channels.get(id),
    state: async () => ({ channels: [], configPath: "/x", errors: [] }),
    reload: async () => undefined,
  } as unknown as ChannelRegistry;
  const sched = (overrides: Partial<ScheduledPrompt> = {}): ScheduledPrompt => ({
    id: "sched-1",
    name: "Nightly",
    cron: "0 3 * * *",
    prompt: "p",
    engine: "claude",
    cwd: "/tmp",
    enabled: true,
    deliver: ["slack", "hook", "missing"],
    ...overrides,
  });

  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  it("fans out to every channel and reports per-channel results without secrets", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url === SLACK_URL ? response(200) : response(404, `no such hook ${url}`)
    );
    const delivery = new ScheduleDelivery(registry, POLICY, { fetch: fetchMock as unknown as typeof fetch, sleep: async () => undefined });
    const result = await delivery.deliverRun(sched(), { status: "ok", text: "done" });
    expect(result).toMatchObject({
      delivered: ["slack"],
      failed: [
        { channel: "hook", error: "HTTP 404: no such hook [redacted]" },
        { channel: "missing", error: "channel not configured" },
      ],
    });
    const logged = vi.mocked(process.stderr.write).mock.calls.map((c) => String(c[0])).join("");
    expect(logged).not.toContain("secretpath");
    expect(logged).toContain('"event":"delivered"');
  });

  it("skips delivery when notifyOn filters the outcome or nothing is configured", async () => {
    const fetchMock = vi.fn(async () => response(200));
    const delivery = new ScheduleDelivery(registry, POLICY, { fetch: fetchMock });
    await expect(delivery.deliverRun(sched({ notifyOn: "failure" }), { status: "ok", text: "" })).resolves.toBeUndefined();
    await expect(delivery.deliverRun(sched({ deliver: undefined }), { status: "error", text: "" })).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends test messages and rejects unknown channels", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => response(200));
    const delivery = new ScheduleDelivery(registry, POLICY, { fetch: fetchMock });
    await expect(delivery.sendTest("slack")).resolves.toEqual({ attempts: 1 });
    expect((JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as { text: string }).text).toMatch(/Nakhoda test — succeeded/);
    await expect(delivery.sendTest("nope")).rejects.toBeInstanceOf(ChannelNotConfiguredError);
  });
});
