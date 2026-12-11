import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorCode, errorMessage, logEvent } from "../log.js";
import { whichBin } from "../runtime/engines.js";
import { bundledCliPath, ensureCliLink, validateCliExecutable } from "../cliBin.js";
import { HOOK_EVENTS, type HookEventName } from "./hookPayload.js";

/**
 * Nakhoda's own Claude Code settings file, passed with `claude --settings <path>`. Claude merges it
 * with the user's settings (hooks from every source run), so ~/.claude* is never read or written.
 */
export const HOOK_SETTINGS_DIR = "hooks";
export const HOOK_SETTINGS_FILE = "claude-settings.json";

// Status hooks only forward one small JSON message; a stuck daemon must not stall Claude for long.
const STATUS_HOOK_TIMEOUT_SEC = 10;
// The approval hook outlives the daemon's long-poll so the daemon, not Claude, decides the timeout.
const APPROVAL_HOOK_MARGIN_SEC = 15;
const TOOL_EVENTS: ReadonlySet<HookEventName> = new Set(["PreToolUse", "PostToolUse", "PermissionRequest"]);

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
// Same relative layout from src/ (tsx) and dist/ (tsc): packages/daemon/{src,dist}/agentStatus.
const WORKSPACE_CLI = path.resolve(MODULE_DIR, "../../../cli/dist/index.js");

/** NAKHODA_CLAUDE_HOOKS=0 turns hook-based status off; screen rules then cover Claude too. */
export function claudeHooksEnabled(): boolean {
  return process.env.NAKHODA_CLAUDE_HOOKS !== "0";
}

/** POSIX single-quote escaping: hook commands are run by Claude through `sh -c`. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch (err) {
    if (errorCode(err) !== "ENOENT" && errorCode(err) !== "ENOTDIR") {
      logEvent("debug", "hooks", "cli_probe_failed", { candidate, error: errorMessage(err) });
    }
    return false;
  }
}

/**
 * The shell-quoted command prefix that runs `nakhoda`, so hooks work without the CLI on PATH:
 * NAKHODA_HOOK_COMMAND, then the desktop app's bundled sidecar (NAKHODA_CLI_PATH), then the CLI built
 * next to this daemon, then `nakhoda` on PATH. Null when none exists.
 *
 * The sidecar is referenced through `<dataDir>/bin/nakhoda`, not its own path: an AppImage mount or
 * .app location changes across restarts and updates, while Claude sessions keep the old command.
 */
export async function resolveHookCommand(dataDir: string): Promise<string | null> {
  const override = process.env.NAKHODA_HOOK_COMMAND?.trim();
  if (override) {
    const valid = await validateCliExecutable(override);
    if (!valid) {
      logEvent("warn", "hooks", "hook_command_invalid", {
        reason: "NAKHODA_HOOK_COMMAND must be an absolute path to the executable nakhoda CLI",
      });
    }
    return valid ? shellQuote(valid) : null;
  }
  const bundled = await bundledCliPath();
  if (bundled) {
    const link = await ensureCliLink(dataDir, bundled);
    if (!link) {
      logEvent("warn", "hooks", "hook_command_unstable", {
        reason: "using the bundled CLI path directly; hooks in running sessions break if the app moves or restarts",
      });
    }
    return shellQuote(link ?? bundled);
  }
  if (await isFile(WORKSPACE_CLI)) return `${shellQuote(process.execPath)} ${shellQuote(WORKSPACE_CLI)}`;
  const onPath = await whichBin("nakhoda");
  return onPath ? shellQuote(onPath) : null;
}

interface CommandHook {
  type: "command";
  command: string;
  timeout: number;
}

interface HookMatcher {
  matcher?: string;
  hooks: CommandHook[];
}

export interface ClaudeHookSettings {
  hooks: Record<string, HookMatcher[]>;
}

export function buildHookSettings(commandPrefix: string, approvalTimeoutMs: number): ClaudeHookSettings {
  const hooks: Record<string, HookMatcher[]> = {};
  for (const event of HOOK_EVENTS) {
    const timeout =
      event === "PermissionRequest"
        ? Math.ceil(approvalTimeoutMs / 1000) + APPROVAL_HOOK_MARGIN_SEC
        : STATUS_HOOK_TIMEOUT_SEC;
    const entry: HookMatcher = { hooks: [{ type: "command", command: `${commandPrefix} hook ${event}`, timeout }] };
    if (TOOL_EVENTS.has(event)) entry.matcher = "*";
    hooks[event] = [entry];
  }
  return { hooks };
}

/** Writes the settings file owner-only (dir 0700, file 0600) via rename, so Claude never reads a partial file. */
export async function writeHookSettings(dataDir: string, settings: ClaudeHookSettings): Promise<string> {
  const dir = path.join(dataDir, HOOK_SETTINGS_DIR);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  const file = path.join(dir, HOOK_SETTINGS_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(tmp, 0o600);
  await fs.rename(tmp, file);
  return file;
}

/** Writes the hook settings and returns their path, or null when hooks are off or the CLI cannot be found. */
export async function prepareClaudeHooks(dataDir: string, approvalTimeoutMs: number): Promise<string | null> {
  if (!claudeHooksEnabled()) {
    logEvent("info", "hooks", "claude_hooks_disabled", { reason: "NAKHODA_CLAUDE_HOOKS=0" });
    return null;
  }
  const prefix = await resolveHookCommand(dataDir);
  if (!prefix) {
    logEvent("warn", "hooks", "claude_hooks_unavailable", {
      reason: "nakhoda CLI not found; set NAKHODA_HOOK_COMMAND or put nakhoda on PATH. Falling back to screen rules.",
    });
    return null;
  }
  const file = await writeHookSettings(dataDir, buildHookSettings(prefix, approvalTimeoutMs));
  logEvent("info", "hooks", "claude_hooks_ready", { settings: file });
  return file;
}
