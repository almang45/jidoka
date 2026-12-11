import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentEngine, NakhodaSettings } from "@nakhoda/shared";
import { CLAUDE_PROFILE_PATTERN, ValidationError } from "./runtime/engines.js";
import { errorMessage, logEvent } from "./log.js";

export function defaultSettings(): NakhodaSettings {
  return { defaultClaudeAccount: null };
}

/** Settings read from state.json; an invalid value is dropped (and logged) rather than failing startup. */
export function normalizeSettings(raw: unknown): NakhodaSettings {
  const settings = defaultSettings();
  if (typeof raw !== "object" || raw === null) return settings;
  const account = (raw as Record<string, unknown>).defaultClaudeAccount;
  if (typeof account === "string" && CLAUDE_PROFILE_PATTERN.test(account)) {
    settings.defaultClaudeAccount = account;
  } else if (account !== undefined && account !== null) {
    logEvent("warn", "settings", "invalid_default_account_dropped", { type: typeof account });
  }
  return settings;
}

/**
 * Validates a settings PATCH body. `defaultClaudeAccount` takes a discovered profile name, or
 * null/"" to go back to inheriting the daemon's CLAUDE_CONFIG_DIR.
 */
export function parseSettingsPatch(body: Record<string, unknown>, accounts: string[]): Partial<NakhodaSettings> {
  const unknownKeys = Object.keys(body).filter((k) => k !== "defaultClaudeAccount");
  if (unknownKeys.length > 0) throw new ValidationError(`Unknown setting: ${unknownKeys.join(", ")}`);
  if (!("defaultClaudeAccount" in body)) return {};
  const value = body.defaultClaudeAccount;
  if (value === null || value === "") return { defaultClaudeAccount: null };
  if (typeof value !== "string" || !CLAUDE_PROFILE_PATTERN.test(value)) {
    throw new ValidationError("defaultClaudeAccount must be a profile name ([A-Za-z0-9_-], max 64) or null");
  }
  if (!accounts.includes(value)) {
    const known = accounts.length > 0 ? accounts.join(", ") : "none detected";
    throw new ValidationError(`Unknown Claude account "${value}" (detected: ${known})`);
  }
  return { defaultClaudeAccount: value };
}

/** The config dir a profile maps to; matches engines.ts. */
export function claudeProfileDir(profile: string): string {
  return path.join(os.homedir(), `.claude-${profile}`);
}

/**
 * Pins plain `claude` to the default account at creation time, so the workspace shows (and keeps)
 * the account it really runs on. A default whose directory has since vanished is skipped with a warning.
 */
export async function resolveDefaultEngine(engine: AgentEngine, settings: NakhodaSettings): Promise<AgentEngine> {
  const account = settings.defaultClaudeAccount;
  if (engine !== "claude" || !account) return engine;
  try {
    const stat = await fs.stat(claudeProfileDir(account));
    if (stat.isDirectory()) return `claude:${account}`;
    logEvent("warn", "settings", "default_account_not_a_directory", { account });
  } catch (err) {
    logEvent("warn", "settings", "default_account_missing", { account, error: errorMessage(err) });
  }
  return engine;
}
