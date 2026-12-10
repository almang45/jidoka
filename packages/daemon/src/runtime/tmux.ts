import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { strippedEnvVars, whichBin, wrapCommandEnv } from "./engines.js";
import { errorMessage, logEvent } from "../log.js";

const execFileAsync = promisify(execFile);
const TMUX_SOCKET = process.env.JIDOKA_TMUX_SOCKET || "jidoka";
// A wedged tmux server must not hang the ops poll or an API request indefinitely.
const TMUX_TIMEOUT_MS = 10_000;

export interface TmuxSessionInfo {
  name: string;
  windows: number;
  attached: boolean;
  activity: number;
  cwd: string;
  currentCommand: string;
}

function clientEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of strippedEnvVars()) delete env[key];
  return env;
}

export class TmuxBackend {
  private binPath: string | null = null;

  async bin(): Promise<string> {
    if (!this.binPath) {
      this.binPath = (await whichBin("tmux")) || "tmux";
    }
    return this.binPath;
  }

  private async run(args: string[]): Promise<string> {
    const tmux = await this.bin();
    const { stdout } = await execFileAsync(tmux, ["-L", TMUX_SOCKET, ...args], {
      // The first command starts the jidoka tmux server, whose global env every pane inherits.
      env: clientEnv(),
      timeout: TMUX_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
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
    // Keep scrollback generous and mouse enabled for xterm.js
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

  async killSession(sessionName: string): Promise<void> {
    await this.run(["kill-session", "-t", sessionName]).catch(() => {});
  }

  async listSessions(): Promise<TmuxSessionInfo[]> {
    try {
      const out = await this.run([
        "list-sessions",
        "-F",
        "#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_activity}\t#{pane_current_path}\t#{pane_current_command}",
      ]);
      return out
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [name, windows, attached, activity, cwd, currentCommand] = line.split("\t");
          return {
            name,
            windows: Number(windows) || 1,
            attached: attached === "1",
            activity: (Number(activity) || 0) * 1000,
            cwd: cwd || "",
            currentCommand: currentCommand || "",
          };
        });
    } catch {
      return [];
    }
  }

  getSocketName(): string {
    return TMUX_SOCKET;
  }
}
