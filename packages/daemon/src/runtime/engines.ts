import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import type { AgentEngine, RuntimeBackend } from "@jidoka/shared";

const execFileAsync = promisify(execFile);

export interface ToolAvailability {
  tmux: boolean;
  herdr: boolean;
  claude: boolean;
  agy: boolean;
  hermes: boolean;
}

export async function whichBin(name: string): Promise<string | null> {
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync("where.exe", [name]);
      return stdout.trim().split(/\r?\n/)[0] || null;
    } catch {
      return null;
    }
  }
  const extraPaths = [
    path.join(os.homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const env = {
    ...process.env,
    PATH: [...extraPaths, process.env.PATH || ""].filter(Boolean).join(":"),
  };
  try {
    const { stdout } = await execFileAsync("/usr/bin/which", [name], { env });
    const resolved = stdout.trim().split("\n")[0];
    return resolved || null;
  } catch {
    return null;
  }
}

export async function detectTools(): Promise<ToolAvailability> {
  const [tmux, herdr, claude, agy, hermes] = await Promise.all([
    whichBin("tmux"),
    whichBin("hc"),
    whichBin("claude"),
    whichBin("agy"),
    whichBin("hermes"),
  ]);
  return {
    tmux: Boolean(tmux),
    herdr: Boolean(herdr),
    claude: Boolean(claude),
    agy: Boolean(agy),
    hermes: Boolean(hermes),
  };
}

const BASE_ENGINES: ReadonlySet<string> = new Set(["claude", "agy", "hermes", "shell"]);
const RUNTIME_BACKENDS: ReadonlySet<string> = new Set(["tmux", "herdr", "chat"]);
// The profile becomes a directory name (~/.claude-<profile>), so path separators and dots are banned.
const CLAUDE_PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export class ValidationError extends Error {}

export function parseEngine(value: unknown, fallback: AgentEngine = "claude"): AgentEngine {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") throw new ValidationError("engine must be a string");
  if (BASE_ENGINES.has(value)) return value as AgentEngine;
  if (value.startsWith("claude:") && CLAUDE_PROFILE_PATTERN.test(value.slice("claude:".length))) {
    return value as AgentEngine;
  }
  throw new ValidationError(
    "engine must be one of claude, claude:<profile> ([A-Za-z0-9_-], max 64), agy, hermes, shell"
  );
}

export function parseBackend(value: unknown): RuntimeBackend | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string" && RUNTIME_BACKENDS.has(value)) return value as RuntimeBackend;
  throw new ValidationError("backend must be one of tmux, herdr, chat");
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
const SESSION_ENV_KEYS = ["PATH", "JIDOKA_WORKSPACE", "JIDOKA_SOCKET", "JIDOKA_URL", "CLAUDE_CONFIG_DIR"] as const;

/** Env vars agents must not inherit, so subscription CLIs never silently bill the API key. */
export function strippedEnvVars(): string[] {
  return process.env.JIDOKA_USE_API_KEY ? [] : [...API_KEY_ENV_VARS];
}

/** The subset of an agent env that tmux/herdr sessions need explicitly set. */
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

  // Prevent accidental API billing unless explicitly opted in
  for (const key of strippedEnvVars()) delete env[key];

  env.PATH = basePath;
  env.TERM = env.TERM || "xterm-256color";
  env.JIDOKA_WORKSPACE = options.workspaceId;
  env.JIDOKA_SOCKET = options.socketPath;
  env.JIDOKA_URL = options.serverUrl;

  const profile = claudeProfileFromEngine(options.engine);
  if (profile) {
    env.CLAUDE_CONFIG_DIR = path.join(home, `.claude-${profile}`);
  }

  return env;
}

export function engineCommand(engine: AgentEngine): string[] {
  const home = os.homedir();
  const profile = claudeProfileFromEngine(engine);
  if (profile) {
    return ["env", `CLAUDE_CONFIG_DIR=${path.join(home, `.claude-${profile}`)}`, "claude"];
  }
  switch (engine) {
    case "claude":
      return ["claude"];
    case "agy":
      return ["agy"];
    case "hermes":
      return ["hermes"];
    case "shell":
    default:
      return [
        process.platform === "win32"
          ? process.env.COMSPEC || "powershell.exe"
          : process.env.SHELL || "/bin/zsh",
      ];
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
    case "hermes":
      return "Hermes Agent";
    case "shell":
      return "Shell";
    default:
      return engine;
  }
}
