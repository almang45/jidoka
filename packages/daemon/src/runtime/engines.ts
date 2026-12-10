import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import type { AgentEngine } from "@jidoka/shared";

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

export function claudeProfileFromEngine(engine: AgentEngine): string | null {
  if (engine.startsWith("claude:")) {
    return engine.slice("claude:".length) || null;
  }
  return null;
}

export function isClaudeEngine(engine: AgentEngine): boolean {
  return engine === "claude" || engine.startsWith("claude:");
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
  if (!process.env.JIDOKA_USE_API_KEY) {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
  }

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
