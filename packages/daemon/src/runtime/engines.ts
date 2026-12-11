import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentEngine, RuntimeBackend } from "@jidoka/shared";
import { CHANNEL_ENV_VARS } from "../delivery/channels.js";
import { errorCode, errorMessage, logEvent } from "../log.js";

export interface ToolAvailability {
  tmux: boolean;
  claude: boolean;
  agy: boolean;
}

// Daemons started by launchd/systemd get a minimal PATH, so common install locations are searched first.
function binSearchDirs(): string[] {
  const extra = [
    path.join(os.homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/home/linuxbrew/.linuxbrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const fromPath = (process.env.PATH || "").split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  return [...new Set([...extra, ...fromPath])];
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    if (!stat.isFile()) return false;
    await fs.access(candidate, fsConstants.X_OK);
    return true;
  } catch (err) {
    const code = errorCode(err);
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES") {
      logEvent("debug", "engines", "bin_probe_failed", { candidate, error: errorMessage(err) });
    }
    return false;
  }
}

/** PATH lookup without shelling out, so it works identically on macOS and Linux. */
export async function whichBin(name: string): Promise<string | null> {
  if (!name || name.includes("/")) {
    return name && (await isExecutableFile(name)) ? name : null;
  }
  for (const dir of binSearchDirs()) {
    const candidate = path.join(dir, name);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export async function detectTools(): Promise<ToolAvailability> {
  const [tmux, claude, agy] = await Promise.all([whichBin("tmux"), whichBin("claude"), whichBin("agy")]);
  return {
    tmux: Boolean(tmux),
    claude: Boolean(claude),
    agy: Boolean(agy),
  };
}

const BASE_ENGINES: ReadonlySet<string> = new Set(["claude", "agy", "shell"]);
const RUNTIME_BACKENDS: ReadonlySet<string> = new Set(["tmux", "chat"]);
// The profile becomes a directory name (~/.claude-<profile>), so path separators and dots are banned.
export const CLAUDE_PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export class ValidationError extends Error {}

export function parseEngine(value: unknown, fallback: AgentEngine = "claude"): AgentEngine {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") throw new ValidationError("engine must be a string");
  if (BASE_ENGINES.has(value)) return value as AgentEngine;
  if (value.startsWith("claude:") && CLAUDE_PROFILE_PATTERN.test(value.slice("claude:".length))) {
    return value as AgentEngine;
  }
  throw new ValidationError(
    "engine must be one of claude, claude:<profile> ([A-Za-z0-9_-], max 64), agy, shell"
  );
}

/** Team members run job text as an agent prompt; on the shell engine that text would execute as a script. */
export function assertMemberEngine(engine: AgentEngine): AgentEngine {
  if (engine === "shell") {
    throw new ValidationError("team member engine must be one of claude, claude:<profile>, agy (shell is for workspaces only)");
  }
  return engine;
}

export function parseBackend(value: unknown): RuntimeBackend | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string" && RUNTIME_BACKENDS.has(value)) return value as RuntimeBackend;
  throw new ValidationError("backend must be one of tmux, chat");
}

export function claudeProfileFromEngine(engine: AgentEngine): string | null {
  if (!engine.startsWith("claude:")) return null;
  const profile = engine.slice("claude:".length);
  // Re-checked here because persisted state may predate request validation.
  if (!CLAUDE_PROFILE_PATTERN.test(profile)) {
    throw new ValidationError(`Invalid Claude profile name in engine "${engine}"`);
  }
  return profile;
}

export function isClaudeEngine(engine: AgentEngine): boolean {
  return engine === "claude" || engine.startsWith("claude:");
}

const API_KEY_ENV_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;
// Only what an agent needs to reach the daemon; never the API token or the full parent env.
const SESSION_ENV_KEYS = [
  "PATH",
  "JIDOKA_WORKSPACE",
  "JIDOKA_PARENT",
  "JIDOKA_SOCKET",
  "JIDOKA_URL",
  "CLAUDE_CONFIG_DIR",
] as const;

/**
 * Env vars agents must not inherit: API keys (so subscription CLIs never silently bill them, unless
 * opted in) and delivery channel secrets (always, since an agent could exfiltrate them).
 */
export function strippedEnvVars(): string[] {
  const stripped: string[] = process.env.JIDOKA_USE_API_KEY ? [] : [...API_KEY_ENV_VARS];
  stripped.push(...CHANNEL_ENV_VARS);
  // The daemon's git signing socket is its own; agents keep their inherited SSH_AUTH_SOCK.
  if (process.env.JIDOKA_SSH_AUTH_SOCK !== undefined) stripped.push("JIDOKA_SSH_AUTH_SOCK");
  return stripped;
}

/** The subset of an agent env that tmux sessions need explicitly set. */
export function sessionEnv(env: Record<string, string>): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const key of SESSION_ENV_KEYS) {
    if (env[key] !== undefined) picked[key] = env[key];
  }
  return picked;
}

/** Prefix a command with `env -u … KEY=VAL …` so it holds even when a long-lived server spawns it. */
export function wrapCommandEnv(
  command: string[],
  options: { unset: string[]; set?: Record<string, string> }
): string[] {
  const set = Object.entries(options.set ?? {}).map(([k, v]) => `${k}=${v}`);
  if (options.unset.length === 0 && set.length === 0) return command;
  return ["env", ...options.unset.flatMap((key) => ["-u", key]), ...set, ...command];
}

export function buildAgentEnv(options: {
  engine: AgentEngine;
  workspaceId: string;
  /** Set for child agents so `jidoka report` and scripts can see who spawned them. */
  parentId?: string | null;
  socketPath: string;
  serverUrl: string;
  cliBinDir?: string;
}): Record<string, string> {
  const home = os.homedir();
  const basePath = [
    options.cliBinDir,
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    process.env.PATH || "/usr/bin:/bin",
  ]
    .filter(Boolean)
    .join(":");

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }

  for (const key of strippedEnvVars()) delete env[key];

  env.PATH = basePath;
  env.TERM = env.TERM || "xterm-256color";
  env.JIDOKA_WORKSPACE = options.workspaceId;
  env.JIDOKA_SOCKET = options.socketPath;
  env.JIDOKA_URL = options.serverUrl;
  // An inherited value would point a root agent at its launcher's parent.
  delete env.JIDOKA_PARENT;
  if (options.parentId) env.JIDOKA_PARENT = options.parentId;

  const profile = claudeProfileFromEngine(options.engine);
  if (profile) {
    env.CLAUDE_CONFIG_DIR = path.join(home, `.claude-${profile}`);
  }

  return env;
}

/** Extra `claude` args that load Jidoka's hook settings on top of the user's own (never replacing them). */
export function claudeSettingsArgs(settingsPath: string | null | undefined): string[] {
  return settingsPath ? ["--settings", settingsPath] : [];
}

export function engineCommand(engine: AgentEngine, opts: { claudeSettingsPath?: string | null } = {}): string[] {
  const home = os.homedir();
  const profile = claudeProfileFromEngine(engine);
  const settings = claudeSettingsArgs(opts.claudeSettingsPath);
  if (profile) {
    return ["env", `CLAUDE_CONFIG_DIR=${path.join(home, `.claude-${profile}`)}`, "claude", ...settings];
  }
  switch (engine) {
    case "claude":
      return ["claude", ...settings];
    case "agy":
      return ["agy"];
    case "shell":
    default:
      return [process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh")];
  }
}

export function engineLabel(engine: AgentEngine): string {
  const profile = claudeProfileFromEngine(engine);
  if (profile) return `Claude (${profile})`;
  switch (engine) {
    case "claude":
      return "Claude CLI";
    case "agy":
      return "Antigravity CLI";
    case "shell":
      return "Shell";
    default:
      return engine;
  }
}
