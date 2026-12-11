import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BUILTIN_MODS, type AgentEngine, type BuiltinModId, type NakhodaSettings } from "@nakhoda/shared";
import { CLAUDE_PROFILE_PATTERN, ValidationError } from "./runtime/engines.js";
import { errorMessage, logEvent } from "./log.js";

const MAX_WORKDIRS = 50;
const MAX_PATH_CHARS = 4096;

export function defaultSettings(): NakhodaSettings {
  return { defaultClaudeAccount: null, workdirs: [], disabledMods: [] };
}

/** An absolute, normalized directory path (a leading ~ means home), or null when the value is unusable. */
export function normalizeWorkdir(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_PATH_CHARS || trimmed.includes("\0")) return null;
  const expanded = trimmed === "~" || trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  // Keep a trailing-slash-free form so the same folder is never listed twice.
  return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
}

function isBuiltinMod(value: unknown): value is BuiltinModId {
  return typeof value === "string" && (BUILTIN_MODS as readonly string[]).includes(value);
}

/** Kept in BUILTIN_MODS order so the stored list does not depend on the order mods were switched off. */
function sortedMods(values: BuiltinModId[]): BuiltinModId[] {
  return BUILTIN_MODS.filter((id) => values.includes(id));
}

function uniqueWorkdirs(values: string[]): string[] {
  return [...new Set(values)].slice(0, MAX_WORKDIRS);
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
  const workdirs = (raw as Record<string, unknown>).workdirs;
  if (Array.isArray(workdirs)) {
    const valid = workdirs.map(normalizeWorkdir).filter((w): w is string => w !== null);
    if (valid.length !== workdirs.length) {
      logEvent("warn", "settings", "invalid_workdirs_dropped", { dropped: workdirs.length - valid.length });
    }
    settings.workdirs = uniqueWorkdirs(valid);
  } else if (workdirs !== undefined) {
    logEvent("warn", "settings", "invalid_workdirs_dropped", { type: typeof workdirs });
  }
  const disabled = (raw as Record<string, unknown>).disabledMods;
  if (Array.isArray(disabled)) {
    // An id from a newer build is dropped, not kept, so the list only holds mods this build can switch.
    settings.disabledMods = sortedMods(disabled.filter(isBuiltinMod));
  } else if (disabled !== undefined) {
    logEvent("warn", "settings", "invalid_disabled_mods_dropped", { type: typeof disabled });
  }
  return settings;
}

const SETTINGS_KEYS = new Set(["defaultClaudeAccount", "workdirs", "disabledMods"]);

/**
 * Validates a settings PATCH body. `defaultClaudeAccount` takes a discovered profile name, or
 * null/"" to go back to inheriting the daemon's CLAUDE_CONFIG_DIR. `workdirs` replaces the whole list.
 */
export function parseSettingsPatch(body: Record<string, unknown>, accounts: string[]): Partial<NakhodaSettings> {
  const unknownKeys = Object.keys(body).filter((k) => !SETTINGS_KEYS.has(k));
  if (unknownKeys.length > 0) throw new ValidationError(`Unknown setting: ${unknownKeys.join(", ")}`);
  const patch: Partial<NakhodaSettings> = {};
  if ("defaultClaudeAccount" in body) patch.defaultClaudeAccount = parseDefaultAccount(body.defaultClaudeAccount, accounts);
  if ("workdirs" in body) patch.workdirs = parseWorkdirs(body.workdirs);
  if ("disabledMods" in body) patch.disabledMods = parseDisabledMods(body.disabledMods);
  return patch;
}

function parseDisabledMods(value: unknown): BuiltinModId[] {
  if (!Array.isArray(value)) throw new ValidationError("disabledMods must be an array of mod ids");
  const unknown = value.filter((v) => !isBuiltinMod(v));
  if (unknown.length > 0) {
    throw new ValidationError(`Unknown mod: ${unknown.map(String).join(", ")} (known: ${BUILTIN_MODS.join(", ")})`);
  }
  return sortedMods(value as BuiltinModId[]);
}

function parseDefaultAccount(value: unknown, accounts: string[]): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !CLAUDE_PROFILE_PATTERN.test(value)) {
    throw new ValidationError("defaultClaudeAccount must be a profile name ([A-Za-z0-9_-], max 64) or null");
  }
  if (!accounts.includes(value)) {
    const known = accounts.length > 0 ? accounts.join(", ") : "none detected";
    throw new ValidationError(`Unknown Claude account "${value}" (detected: ${known})`);
  }
  return value;
}

function parseWorkdirs(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ValidationError("workdirs must be an array of absolute paths");
  if (value.length > MAX_WORKDIRS) throw new ValidationError(`workdirs holds at most ${MAX_WORKDIRS} entries`);
  return uniqueWorkdirs(
    value.map((entry) => {
      const dir = normalizeWorkdir(entry);
      if (!dir) throw new ValidationError("Each workdir must be an absolute path (or start with ~/)");
      return dir;
    })
  );
}

/** Rejects a workdir that is not an existing directory, so the launch form never offers a dead entry. */
export async function assertWorkdirsExist(workdirs: string[], previous: string[]): Promise<void> {
  for (const dir of workdirs) {
    // Already-registered entries may be on an unmounted volume; only new ones must exist now.
    if (previous.includes(dir)) continue;
    let isDir = false;
    try {
      isDir = (await fs.stat(dir)).isDirectory();
    } catch (err) {
      throw new ValidationError(`Workdir ${dir} is not accessible: ${errorMessage(err)}`);
    }
    if (!isDir) throw new ValidationError(`Workdir ${dir} is not a directory`);
  }
}

/** The config dir a profile maps to; matches engines.ts. */
export function claudeProfileDir(profile: string): string {
  return path.join(os.homedir(), `.claude-${profile}`);
}

/**
 * Pins plain `claude` to the default account at creation time, so the workspace shows (and keeps)
 * the account it really runs on. A default whose directory has since vanished is skipped with a warning.
 */
export async function resolveDefaultEngine(
  engine: AgentEngine,
  settings: Pick<NakhodaSettings, "defaultClaudeAccount">
): Promise<AgentEngine> {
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
