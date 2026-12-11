import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { DeliveryChannelInfo, DeliveryChannelsState } from "@nakhoda/shared";
import { isLoopbackHost } from "../auth.js";
import { errorCode, errorMessage, logEvent } from "../log.js";

export const CHANNELS_FILE = "channels.json";
const MAX_CHANNELS_FILE_BYTES = 256 * 1024;
const MAX_CHANNELS = 32;
export const CHANNEL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TELEGRAM_TOKEN_PATTERN = /^\d{3,20}:[A-Za-z0-9_-]{30,100}$/;
const TELEGRAM_CHAT_PATTERN = /^(-?\d{1,20}|@[A-Za-z]\w{4,31})$/;
const MASK = "••••";

/** Every env var that can carry a channel secret; agents must never inherit these. */
export const CHANNEL_ENV_VARS = [
  "NAKHODA_TELEGRAM_BOT_TOKEN",
  "NAKHODA_TELEGRAM_CHAT_ID",
  "NAKHODA_SLACK_WEBHOOK_URL",
  "NAKHODA_NTFY_URL",
  "NAKHODA_NTFY_TOKEN",
  "NAKHODA_WEBHOOK_URL",
  "NAKHODA_WEBHOOK_SECRET",
] as const;

interface ChannelBase {
  id: string;
  source: "env" | "file";
}

export type ChannelConfig =
  | (ChannelBase & { type: "telegram"; botToken: string; chatId: string })
  | (ChannelBase & { type: "slack"; webhookUrl: string })
  | (ChannelBase & { type: "ntfy"; topicUrl: string; token?: string })
  | (ChannelBase & { type: "webhook"; url: string; secret?: string });

export class ChannelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelConfigError";
  }
}

/**
 * Only https leaves the machine; plain http is tolerated for self-hosted ntfy/webhook receivers
 * on loopback, where there is no network hop to sniff.
 */
export function validateOutboundUrl(raw: unknown, field: string, allowLoopbackHttp: boolean): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new ChannelConfigError(`${field} is required`);
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ChannelConfigError(`${field} is not a valid URL`);
  }
  if (url.username || url.password) {
    throw new ChannelConfigError(`${field} must not embed credentials`);
  }
  if (url.protocol === "https:") return url.toString();
  if (url.protocol === "http:" && allowLoopbackHttp && isLoopbackHost(url.hostname)) return url.toString();
  throw new ChannelConfigError(
    allowLoopbackHttp ? `${field} must use https (http is only allowed on localhost)` : `${field} must use https`
  );
}

function optionalSecret(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || /\s/.test(raw) || raw.length > 512) {
    throw new ChannelConfigError(`${field} must be a non-empty string without whitespace (max 512 chars)`);
  }
  return raw;
}

/** Validates one raw channel definition; error messages name fields, never their values. */
export function parseChannel(raw: Record<string, unknown>, source: "env" | "file"): ChannelConfig {
  const id = raw.id;
  if (typeof id !== "string" || !CHANNEL_ID_PATTERN.test(id)) {
    throw new ChannelConfigError("id must match [a-z0-9][a-z0-9_-]{0,31}");
  }
  switch (raw.type) {
    case "telegram": {
      if (typeof raw.botToken !== "string" || !TELEGRAM_TOKEN_PATTERN.test(raw.botToken)) {
        throw new ChannelConfigError("botToken is missing or malformed");
      }
      const chatId = typeof raw.chatId === "number" ? String(raw.chatId) : raw.chatId;
      if (typeof chatId !== "string" || !TELEGRAM_CHAT_PATTERN.test(chatId)) {
        throw new ChannelConfigError("chatId must be a numeric chat id or @channelname");
      }
      return { id, source, type: "telegram", botToken: raw.botToken, chatId };
    }
    case "slack":
      return { id, source, type: "slack", webhookUrl: validateOutboundUrl(raw.webhookUrl, "webhookUrl", false) };
    case "ntfy":
      return {
        id,
        source,
        type: "ntfy",
        topicUrl: validateOutboundUrl(raw.topicUrl, "topicUrl", true),
        token: optionalSecret(raw.token, "token"),
      };
    case "webhook":
      return {
        id,
        source,
        type: "webhook",
        url: validateOutboundUrl(raw.url, "url", true),
        secret: optionalSecret(raw.secret, "secret"),
      };
    default:
      throw new ChannelConfigError("type must be one of telegram, slack, ntfy, webhook");
  }
}

/** Env channels use fixed ids so `deliver: ["telegram"]` works without any file. */
export function channelsFromEnv(env: NodeJS.ProcessEnv): { channels: ChannelConfig[]; errors: string[] } {
  const channels: ChannelConfig[] = [];
  const errors: string[] = [];
  const v = (name: string): string | undefined => env[name]?.trim() || undefined;
  const candidates: Array<{ vars: string; raw: Record<string, unknown> | null }> = [
    {
      vars: "NAKHODA_TELEGRAM_BOT_TOKEN/NAKHODA_TELEGRAM_CHAT_ID",
      raw:
        v("NAKHODA_TELEGRAM_BOT_TOKEN") || v("NAKHODA_TELEGRAM_CHAT_ID")
          ? { id: "telegram", type: "telegram", botToken: v("NAKHODA_TELEGRAM_BOT_TOKEN"), chatId: v("NAKHODA_TELEGRAM_CHAT_ID") }
          : null,
    },
    {
      vars: "NAKHODA_SLACK_WEBHOOK_URL",
      raw: v("NAKHODA_SLACK_WEBHOOK_URL") ? { id: "slack", type: "slack", webhookUrl: v("NAKHODA_SLACK_WEBHOOK_URL") } : null,
    },
    {
      vars: "NAKHODA_NTFY_URL",
      raw: v("NAKHODA_NTFY_URL")
        ? { id: "ntfy", type: "ntfy", topicUrl: v("NAKHODA_NTFY_URL"), token: v("NAKHODA_NTFY_TOKEN") }
        : null,
    },
    {
      vars: "NAKHODA_WEBHOOK_URL",
      raw: v("NAKHODA_WEBHOOK_URL")
        ? { id: "webhook", type: "webhook", url: v("NAKHODA_WEBHOOK_URL"), secret: v("NAKHODA_WEBHOOK_SECRET") }
        : null,
    },
  ];
  for (const { vars, raw } of candidates) {
    if (!raw) continue;
    try {
      channels.push(parseChannel(raw, "env"));
    } catch (err) {
      errors.push(`${vars}: ${errorMessage(err)}`);
    }
  }
  return { channels, errors };
}

/**
 * Reads the channels file through one descriptor (no symlinks) so the permission check and the
 * read see the same inode; a group/world-readable or foreign-owned file is refused outright.
 */
export async function readChannelsFile(file: string): Promise<{ channels: ChannelConfig[]; errors: string[] }> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return { channels: [], errors: [] };
    if (errorCode(err) === "ELOOP") throw new ChannelConfigError(`${file} must not be a symlink`);
    throw err;
  }
  let raw: string;
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new ChannelConfigError(`${file} is not a regular file`);
    if ((st.mode & 0o077) !== 0) {
      throw new ChannelConfigError(
        `${file} is accessible by group/others (mode ${(st.mode & 0o777).toString(8)}); run chmod 600 on it`
      );
    }
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) {
      throw new ChannelConfigError(`${file} is not owned by the daemon user`);
    }
    if (st.size > MAX_CHANNELS_FILE_BYTES) throw new ChannelConfigError(`${file} is larger than 256 KiB`);
    raw = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The parser's message can quote file content, i.e. secrets.
    throw new ChannelConfigError(`${file} is not valid JSON`);
  }
  const list = (parsed as { channels?: unknown } | null)?.channels;
  if (!Array.isArray(list)) throw new ChannelConfigError(`${file} must be an object with a "channels" array`);
  if (list.length > MAX_CHANNELS) throw new ChannelConfigError(`${file} defines more than ${MAX_CHANNELS} channels`);

  const channels: ChannelConfig[] = [];
  const errors: string[] = [];
  list.forEach((entry, i) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      errors.push(`${CHANNELS_FILE} channels[${i}]: must be an object`);
      return;
    }
    try {
      channels.push(parseChannel(entry as Record<string, unknown>, "file"));
    } catch (err) {
      errors.push(`${CHANNELS_FILE} channels[${i}]: ${errorMessage(err)}`);
    }
  });
  return { channels, errors };
}

function maskUrl(raw: string): string {
  const url = new URL(raw);
  return `${url.protocol}//${url.host}/${MASK}`;
}

export function maskChannel(ch: ChannelConfig): DeliveryChannelInfo {
  let target: string;
  switch (ch.type) {
    case "telegram":
      target = `chat ${MASK}${ch.chatId.slice(-4)}`;
      break;
    case "slack":
      target = maskUrl(ch.webhookUrl);
      break;
    case "ntfy":
      target = maskUrl(ch.topicUrl);
      break;
    case "webhook":
      target = maskUrl(ch.url);
      break;
  }
  return { id: ch.id, type: ch.type, source: ch.source, target };
}

// Receivers may carry the credential in the path or the query; a bare "/" or "?" is not secret.
function urlParts(raw: string): string[] {
  const url = new URL(raw);
  return [url.pathname, url.search].filter((part) => part.length > 1);
}

/** Values that must never appear in logs or API errors for this channel. */
export function channelSecrets(ch: ChannelConfig): string[] {
  switch (ch.type) {
    case "telegram":
      return [ch.botToken];
    case "slack":
      return [ch.webhookUrl, ...urlParts(ch.webhookUrl)];
    case "ntfy":
      return [ch.topicUrl, ...urlParts(ch.topicUrl), ...(ch.token ? [ch.token] : [])];
    case "webhook":
      return [ch.url, ...urlParts(ch.url), ...(ch.secret ? [ch.secret] : [])];
  }
}

/** Secrets live only here, in memory: loaded from env and the 0600 file, never persisted or returned. */
export class ChannelRegistry {
  private channels = new Map<string, ChannelConfig>();
  private errors: string[] = [];
  private loaded: Promise<void> | null = null;
  readonly configPath: string;

  constructor(
    dataDir: string,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {
    this.configPath = path.join(dataDir, CHANNELS_FILE);
  }

  /** Re-reads env and the channels file; a refused file disables only the file's channels. */
  async reload(): Promise<void> {
    const next = new Map<string, ChannelConfig>();
    const errors: string[] = [];
    let fromFile: ChannelConfig[] = [];
    try {
      const result = await readChannelsFile(this.configPath);
      fromFile = result.channels;
      errors.push(...result.errors);
    } catch (err) {
      errors.push(errorMessage(err));
    }
    for (const ch of fromFile) {
      if (next.has(ch.id)) errors.push(`${CHANNELS_FILE}: duplicate channel id "${ch.id}" ignored`);
      else next.set(ch.id, ch);
    }
    const fromEnv = channelsFromEnv(this.env);
    errors.push(...fromEnv.errors);
    for (const ch of fromEnv.channels) {
      // Env wins so a supervisor can override a file entry without editing it.
      next.set(ch.id, ch);
    }
    this.channels = next;
    this.errors = errors;
    this.loaded = Promise.resolve();
    for (const error of errors) logEvent("warn", "delivery", "channel_config_problem", { error });
    logEvent("info", "delivery", "channels_loaded", {
      channels: [...next.values()].map((c) => ({ id: c.id, type: c.type, source: c.source })),
    });
  }

  private ensureLoaded(): Promise<void> {
    this.loaded ??= this.reload();
    return this.loaded;
  }

  async get(id: string): Promise<ChannelConfig | undefined> {
    await this.ensureLoaded();
    return this.channels.get(id);
  }

  async state(): Promise<DeliveryChannelsState> {
    await this.ensureLoaded();
    return {
      channels: [...this.channels.values()].map(maskChannel).sort((a, b) => a.id.localeCompare(b.id)),
      configPath: this.configPath,
      errors: [...this.errors],
    };
  }
}
