import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHANNEL_ENV_VARS,
  ChannelRegistry,
  channelSecrets,
  channelsFromEnv,
  maskChannel,
  parseChannel,
  readChannelsFile,
  validateOutboundUrl,
} from "../src/delivery/channels.js";

const BOT_TOKEN = "123456789:AAH-fake_token_value_for_tests_only_xyz";
const SLACK_URL = "https://hooks.slack.example.com/services/T000/B000/secretpath";
const NTFY_URL = "https://ntfy.example.com/private-topic-abc";

describe("validateOutboundUrl", () => {
  it("accepts https everywhere", () => {
    expect(validateOutboundUrl("https://example.com/x", "url", false)).toBe("https://example.com/x");
  });

  it("allows http only on loopback when permitted", () => {
    expect(validateOutboundUrl("http://127.0.0.1:8080/hook", "url", true)).toBe("http://127.0.0.1:8080/hook");
    expect(validateOutboundUrl("http://localhost/topic", "url", true)).toBe("http://localhost/topic");
    expect(() => validateOutboundUrl("http://example.com/hook", "url", true)).toThrow(/https/);
    expect(() => validateOutboundUrl("http://127.0.0.1/hook", "url", false)).toThrow(/must use https/);
  });

  it.each([
    ["", /required/],
    ["not a url", /not a valid URL/],
    ["ftp://example.com/x", /https/],
    ["https://user:pw@example.com/x", /credentials/],
  ])("rejects %j", (raw, message) => {
    expect(() => validateOutboundUrl(raw, "url", true)).toThrow(message);
  });
});

describe("parseChannel", () => {
  it("parses every channel type", () => {
    expect(parseChannel({ id: "tg", type: "telegram", botToken: BOT_TOKEN, chatId: -100123 }, "file")).toMatchObject({
      type: "telegram",
      chatId: "-100123",
    });
    expect(parseChannel({ id: "sl", type: "slack", webhookUrl: SLACK_URL }, "file")).toMatchObject({ type: "slack" });
    expect(parseChannel({ id: "nt", type: "ntfy", topicUrl: NTFY_URL, token: "tk_abc" }, "file")).toMatchObject({
      type: "ntfy",
      token: "tk_abc",
    });
    expect(parseChannel({ id: "wh", type: "webhook", url: "http://localhost:9000/x" }, "file")).toMatchObject({
      type: "webhook",
      secret: undefined,
    });
  });

  it("names the bad field without echoing secret values", () => {
    const attempt = (): unknown => parseChannel({ id: "tg", type: "telegram", botToken: "oops-secret", chatId: "1" }, "file");
    expect(attempt).toThrow(/botToken/);
    expect(attempt).not.toThrow(/oops-secret/);
  });

  it.each([
    [{ id: "Bad Id", type: "slack", webhookUrl: SLACK_URL }, /id must match/],
    [{ id: "x", type: "email" }, /type must be one of/],
    [{ id: "x", type: "telegram", botToken: BOT_TOKEN, chatId: "abc" }, /chatId/],
    [{ id: "x", type: "slack", webhookUrl: "http://localhost/x" }, /https/],
    [{ id: "x", type: "webhook", url: "https://e.com", secret: "has space" }, /secret/],
  ])("rejects %j", (raw, message) => {
    expect(() => parseChannel(raw as Record<string, unknown>, "file")).toThrow(message);
  });
});

describe("channelsFromEnv", () => {
  it("builds fixed-id channels from env vars", () => {
    const { channels, errors } = channelsFromEnv({
      NAKHODA_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      NAKHODA_TELEGRAM_CHAT_ID: "42",
      NAKHODA_SLACK_WEBHOOK_URL: SLACK_URL,
      NAKHODA_NTFY_URL: NTFY_URL,
      NAKHODA_WEBHOOK_URL: "https://hooks.example.com/in",
      NAKHODA_WEBHOOK_SECRET: "s3cret",
    });
    expect(errors).toEqual([]);
    expect(channels.map((c) => [c.id, c.type, c.source])).toEqual([
      ["telegram", "telegram", "env"],
      ["slack", "slack", "env"],
      ["ntfy", "ntfy", "env"],
      ["webhook", "webhook", "env"],
    ]);
  });

  it("reports half-configured telegram by variable name", () => {
    const { channels, errors } = channelsFromEnv({ NAKHODA_TELEGRAM_BOT_TOKEN: BOT_TOKEN });
    expect(channels).toEqual([]);
    expect(errors).toEqual([expect.stringMatching(/^NAKHODA_TELEGRAM_BOT_TOKEN\/NAKHODA_TELEGRAM_CHAT_ID: chatId/)]);
    expect(errors.join()).not.toContain(BOT_TOKEN);
  });
});

describe("channelSecrets", () => {
  it("covers the webhook URL, its path and a credential-bearing query", () => {
    const ch = parseChannel({ id: "wh", type: "webhook", url: "https://hooks.example.com/in/abc?key=k3y", secret: "s3cret" }, "file");
    expect(channelSecrets(ch)).toEqual(["https://hooks.example.com/in/abc?key=k3y", "/in/abc", "?key=k3y", "s3cret"]);
  });

  it("skips trivial path and query parts that would redact unrelated text", () => {
    const ch = parseChannel({ id: "wh", type: "webhook", url: "https://hooks.example.com/" }, "file");
    expect(channelSecrets(ch)).toEqual(["https://hooks.example.com/"]);
  });

  it("covers slack and ntfy paths plus the ntfy token", () => {
    const slack = parseChannel({ id: "sl", type: "slack", webhookUrl: SLACK_URL }, "file");
    const ntfy = parseChannel({ id: "nt", type: "ntfy", topicUrl: NTFY_URL, token: "tk_secret" }, "file");
    expect(channelSecrets(slack)).toEqual([SLACK_URL, "/services/T000/B000/secretpath"]);
    expect(channelSecrets(ntfy)).toEqual([NTFY_URL, "/private-topic-abc", "tk_secret"]);
  });
});

describe("CHANNEL_ENV_VARS", () => {
  it("lists every env var channelsFromEnv reads", () => {
    const env = Object.fromEntries(CHANNEL_ENV_VARS.map((name) => [name, "x"]));
    const read = new Set<string>();
    const tracked = new Proxy(env, {
      get(target, key) {
        if (typeof key === "string") read.add(key);
        return Reflect.get(target, key) as unknown;
      },
    });
    channelsFromEnv(tracked);
    expect([...read].filter((k) => k.startsWith("NAKHODA_")).sort()).toEqual([...CHANNEL_ENV_VARS].sort());
  });
});

describe("maskChannel", () => {
  it("never exposes tokens, topics or webhook paths", () => {
    const views = [
      parseChannel({ id: "tg", type: "telegram", botToken: BOT_TOKEN, chatId: "-1001234567" }, "env"),
      parseChannel({ id: "sl", type: "slack", webhookUrl: SLACK_URL }, "file"),
      parseChannel({ id: "nt", type: "ntfy", topicUrl: NTFY_URL, token: "tk_secret" }, "file"),
      parseChannel({ id: "wh", type: "webhook", url: "https://hooks.example.com/in/abc", secret: "s3cret" }, "file"),
    ].map(maskChannel);
    expect(views).toEqual([
      { id: "tg", type: "telegram", source: "env", target: "chat ••••4567" },
      { id: "sl", type: "slack", source: "file", target: "https://hooks.slack.example.com/••••" },
      { id: "nt", type: "ntfy", source: "file", target: "https://ntfy.example.com/••••" },
      { id: "wh", type: "webhook", source: "file", target: "https://hooks.example.com/••••" },
    ]);
    const json = JSON.stringify(views);
    for (const secret of [BOT_TOKEN, "secretpath", "private-topic-abc", "tk_secret", "s3cret", "/in/abc"]) {
      expect(json).not.toContain(secret);
    }
  });
});

describe("channels file", () => {
  let dir: string;
  let file: string;

  const write = async (content: unknown, mode = 0o600): Promise<void> => {
    await fs.writeFile(file, typeof content === "string" ? content : JSON.stringify(content), { mode });
    await fs.chmod(file, mode);
  };

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-channels-"));
    file = path.join(dir, "channels.json");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("treats a missing file as no channels", async () => {
    await expect(readChannelsFile(file)).resolves.toEqual({ channels: [], errors: [] });
  });

  it("loads a 0600 file and reports bad entries individually", async () => {
    await write({
      channels: [
        { id: "ops", type: "slack", webhookUrl: SLACK_URL },
        { id: "bad", type: "slack", webhookUrl: "http://example.com" },
        "nope",
      ],
    });
    const { channels, errors } = await readChannelsFile(file);
    expect(channels.map((c) => c.id)).toEqual(["ops"]);
    expect(errors).toEqual([
      expect.stringMatching(/channels\[1\]: webhookUrl must use https/),
      expect.stringMatching(/channels\[2\]: must be an object/),
    ]);
  });

  it.each([0o640, 0o604, 0o644, 0o660])("refuses a file with mode %s", async (mode) => {
    await write({ channels: [] }, mode);
    await expect(readChannelsFile(file)).rejects.toThrow(/group\/others.*chmod 600/);
  });

  it("refuses symlinks", async () => {
    const real = path.join(dir, "real.json");
    await fs.writeFile(real, JSON.stringify({ channels: [] }), { mode: 0o600 });
    await fs.symlink(real, file);
    await expect(readChannelsFile(file)).rejects.toThrow(/symlink/);
  });

  it("does not leak file content through JSON parse errors", async () => {
    await write(`{"channels": [{"botToken": "${BOT_TOKEN}"`);
    const err = (await readChannelsFile(file).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/not valid JSON/);
    expect(err.message).not.toContain(BOT_TOKEN);
  });

  it("rejects a file without a channels array", async () => {
    await write({ telegram: {} });
    await expect(readChannelsFile(file)).rejects.toThrow(/"channels" array/);
  });

  describe("ChannelRegistry", () => {
    it("merges file and env (env wins), exposes masked state and records problems", async () => {
      await write({
        channels: [
          { id: "slack", type: "slack", webhookUrl: "https://file.example.com/hook" },
          { id: "ops", type: "ntfy", topicUrl: NTFY_URL },
          { id: "ops", type: "ntfy", topicUrl: NTFY_URL },
        ],
      });
      const registry = new ChannelRegistry(dir, { NAKHODA_SLACK_WEBHOOK_URL: SLACK_URL });
      const state = await registry.state();
      expect(state.configPath).toBe(file);
      expect(state.channels).toEqual([
        { id: "ops", type: "ntfy", source: "file", target: "https://ntfy.example.com/••••" },
        { id: "slack", type: "slack", source: "env", target: "https://hooks.slack.example.com/••••" },
      ]);
      expect(state.errors).toEqual([expect.stringMatching(/duplicate channel id "ops"/)]);
      expect((await registry.get("slack"))?.source).toBe("env");
    });

    it("keeps env channels when the file is refused, and picks up fixes on reload", async () => {
      await write({ channels: [{ id: "ops", type: "ntfy", topicUrl: NTFY_URL }] }, 0o644);
      const registry = new ChannelRegistry(dir, { NAKHODA_NTFY_URL: NTFY_URL });
      let state = await registry.state();
      expect(state.channels.map((c) => c.id)).toEqual(["ntfy"]);
      expect(state.errors).toEqual([expect.stringMatching(/chmod 600/)]);

      await fs.chmod(file, 0o600);
      await registry.reload();
      state = await registry.state();
      expect(state.channels.map((c) => c.id)).toEqual(["ntfy", "ops"]);
      expect(state.errors).toEqual([]);
    });

    it("never logs secrets while loading", async () => {
      const spy = vi.mocked(process.stderr.write);
      await write({ channels: [{ id: "tg", type: "telegram", botToken: BOT_TOKEN, chatId: "1" }] });
      await new ChannelRegistry(dir, { NAKHODA_SLACK_WEBHOOK_URL: SLACK_URL }).reload();
      const logged = spy.mock.calls.map((c) => String(c[0])).join("");
      expect(logged).toContain("channels_loaded");
      expect(logged).not.toContain(BOT_TOKEN);
      expect(logged).not.toContain("secretpath");
    });
  });
});
