import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { strippedEnvVars, whichBin, wrapCommandEnv } from "./engines.js";
import { LEGACY_APP_NAME } from "@nakhoda/shared/paths";
import { errorMessage, logEvent } from "../log.js";

const execFileAsync = promisify(execFile);
const DEFAULT_TMUX_SOCKET = "nakhoda";
// A wedged tmux server must not hang the ops poll or an API request indefinitely.
const TMUX_TIMEOUT_MS = 10_000;
// Control-mode features we depend on: refresh-client -C WxH, -f pause-after and -A (all tmux 3.2).
const MIN_TMUX_VERSION: readonly [number, number] = [3, 2];

/** tmux is missing or too old; the message is safe to show the user as-is. */
export class TmuxUnsupportedError extends Error {}

/** Parses `tmux -V` ("tmux 3.7b", "tmux next-3.6", "tmux 3.2a"); null when it carries no version number. */
export function parseTmuxVersion(output: string): [number, number] | null {
  const match = output.match(/(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

function versionAtLeast(actual: readonly [number, number], min: readonly [number, number]): boolean {
  return actual[0] > min[0] || (actual[0] === min[0] && actual[1] >= min[1]);
}

/** tmux session names cannot contain ':' or '.', and nakhoda keeps them shell- and log-friendly. */
export function sanitizeSessionName(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

export interface TmuxSessionInfo {
  name: string;
  windows: number;
  attached: boolean;
  activity: number;
  cwd: string;
  currentCommand: string;
  /** Title the program set with an OSC 0/2 escape; tmux defaults it to the host name. */
  title?: string;
}

/** Env for every tmux client we spawn, control-mode attaches included. */
export function tmuxClientEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of strippedEnvVars()) delete env[key];
  return env;
}

export class TmuxBackend {
  private supportedBin: string | null = null;
  private socket = process.env.NAKHODA_TMUX_SOCKET || DEFAULT_TMUX_SOCKET;

  private async run(args: string[], maxBuffer = 4 * 1024 * 1024): Promise<string> {
    const tmux = await this.ensureSupported();
    const { stdout } = await execFileAsync(tmux, ["-L", this.socket, ...args], {
      // The first command starts the nakhoda tmux server, whose global env every pane inherits.
      env: tmuxClientEnv(),
      timeout: TMUX_TIMEOUT_MS,
      maxBuffer,
    });
    return stdout;
  }

  private async runBestEffort(args: string[]): Promise<void> {
    try {
      await this.run(args);
    } catch (err) {
      logEvent("warn", "tmux", "command_failed", { command: args[0], error: errorMessage(err) });
    }
  }

  async isAvailable(): Promise<boolean> {
    return Boolean(await whichBin("tmux"));
  }

  /** Resolves the tmux binary and fails with a user-facing reason if it is missing or older than 3.2. */
  async ensureSupported(): Promise<string> {
    if (this.supportedBin) return this.supportedBin;
    const resolved = await whichBin("tmux");
    const minText = MIN_TMUX_VERSION.join(".");
    if (!resolved) {
      throw new TmuxUnsupportedError(`tmux is not installed or not on PATH; nakhoda terminals need tmux >= ${minText}`);
    }
    let output: string;
    try {
      ({ stdout: output } = await execFileAsync(resolved, ["-V"], { timeout: TMUX_TIMEOUT_MS }));
    } catch (err) {
      throw new TmuxUnsupportedError(`Cannot run ${resolved} -V: ${errorMessage(err)}`);
    }
    const version = parseTmuxVersion(output);
    // Builds from git ("tmux master") report no number; they are newer than any release we gate on.
    if (version && !versionAtLeast(version, MIN_TMUX_VERSION)) {
      throw new TmuxUnsupportedError(
        `${output.trim()} at ${resolved} is too old; nakhoda terminals need tmux >= ${minText} (control-mode flow control)`
      );
    }
    logEvent("info", "tmux", "version_ok", { bin: resolved, version: output.trim() });
    this.supportedBin = resolved;
    return resolved;
  }

  async hasSession(sessionName: string): Promise<boolean> {
    try {
      // "=" forces an exact match; a bare name would also match any session it is a prefix of.
      await this.run(["has-session", "-t", `=${sessionName}`]);
      return true;
    } catch (err) {
      logEvent("debug", "tmux", "has_session_false", { session: sessionName, error: errorMessage(err) });
      return false;
    }
  }

  /** Creates the session unless it already exists; returns true when it was created. */
  async ensureSession(options: Parameters<TmuxBackend["createSession"]>[0]): Promise<boolean> {
    if (await this.hasSession(options.sessionName)) return false;
    await this.createSession(options);
    return true;
  }

  async createSession(options: {
    sessionName: string;
    cwd: string;
    command: string[];
    /** Set on the session (tmux -e) so the first process and later splits see it. */
    sessionEnv?: Record<string, string>;
  }): Promise<void> {
    const unset = strippedEnvVars();
    const args = ["new-session", "-d", "-s", options.sessionName, "-c", options.cwd];
    for (const [key, value] of Object.entries(options.sessionEnv ?? {})) {
      args.push("-e", `${key}=${value}`);
    }
    // An already-running tmux server may hold the API key in its global env; env -u strips it.
    args.push(...wrapCommandEnv(options.command, { unset }));
    await this.run(args);
    // -r removes the vars for panes created later (split-window) as well.
    for (const key of unset) {
      await this.runBestEffort(["set-environment", "-t", options.sessionName, "-r", key]);
    }
    // Generous scrollback for capture-pane snapshots; mouse helps when a user attaches with a real tmux client.
    await this.runBestEffort(["set-option", "-t", options.sessionName, "history-limit", "20000"]);
    await this.runBestEffort(["set-option", "-t", options.sessionName, "mouse", "on"]);
    await this.runBestEffort(["set-option", "-t", options.sessionName, "status", "off"]);
  }

  async splitPane(sessionName: string, direction: "h" | "v", cwd?: string): Promise<void> {
    const args = ["split-window", direction === "h" ? "-h" : "-v", "-t", sessionName];
    if (cwd) args.push("-c", cwd);
    await this.run(args);
  }

  async sendText(sessionName: string, text: string, pressEnter = true): Promise<void> {
    await this.run(["send-keys", "-t", sessionName, "-l", text]);
    if (pressEnter) {
      await this.run(["send-keys", "-t", sessionName, "Enter"]);
    }
  }

  async sendKeys(sessionName: string, keys: string[]): Promise<void> {
    await this.run(["send-keys", "-t", sessionName, ...keys]);
  }

  async interrupt(sessionName: string): Promise<void> {
    await this.run(["send-keys", "-t", sessionName, "C-c"]);
  }

  async captureScreen(sessionName: string, lines = 200): Promise<string> {
    return this.run([
      "capture-pane",
      "-p",
      "-t",
      sessionName,
      "-S",
      `-${lines}`,
    ]);
  }

  /** Whole scrollback with wrapped lines joined (-J), for transcript snapshots. */
  async captureHistory(sessionName: string): Promise<string> {
    // 20000 history lines of wide output can exceed the default buffer.
    return this.run(["capture-pane", "-p", "-J", "-S", "-", "-E", "-", "-t", sessionName], 32 * 1024 * 1024);
  }

  async killSession(sessionName: string): Promise<void> {
    await this.runBestEffort(["kill-session", "-t", `=${sessionName}`]);
  }

  async listSessions(): Promise<TmuxSessionInfo[]> {
    try {
      const out = await this.run([
        "list-sessions",
        "-F",
        "#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_activity}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_title}",
      ]);
      return out
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          // The title goes last and may itself hold tabs.
          const [name, windows, attached, activity, cwd, currentCommand, ...title] = line.split("\t");
          return {
            name,
            windows: Number(windows) || 1,
            attached: attached === "1",
            activity: (Number(activity) || 0) * 1000,
            cwd: cwd || "",
            currentCommand: currentCommand || "",
            title: title.join("\t"),
          };
        });
    } catch {
      return [];
    }
  }

  getSocketName(): string {
    return this.socket;
  }

  /**
   * Stays on 0.2's `jidoka` tmux server while it still has sessions, so agents it started keep running and
   * stay attachable; the first start after they have all ended moves to the nakhoda socket. Call before any
   * other tmux command. A pinned NAKHODA_TMUX_SOCKET always wins.
   */
  async adoptLegacySocket(): Promise<boolean> {
    if (process.env.NAKHODA_TMUX_SOCKET) return false;
    let tmux: string;
    try {
      tmux = await this.ensureSupported();
    } catch (err) {
      // Reported to the user by the first real tmux call; there can be no legacy sessions without tmux.
      logEvent("debug", "tmux", "legacy_socket_check_skipped", { error: errorMessage(err) });
      return false;
    }
    let sessions: number;
    try {
      const { stdout } = await execFileAsync(tmux, ["-L", LEGACY_APP_NAME, "list-sessions", "-F", "#{session_name}"], {
        env: tmuxClientEnv(),
        timeout: TMUX_TIMEOUT_MS,
      });
      sessions = stdout.split("\n").filter(Boolean).length;
    } catch (err) {
      // Exit status 1 with "no server running": the usual case after the first restart.
      logEvent("debug", "tmux", "legacy_socket_absent", { error: errorMessage(err) });
      return false;
    }
    if (sessions === 0) return false;
    this.socket = LEGACY_APP_NAME;
    logEvent("warn", "tmux", "legacy_socket_in_use", {
      socket: LEGACY_APP_NAME,
      sessions,
      hint: "end these sessions and restart the daemon to move to the nakhoda tmux socket",
    });
    return true;
  }
}
