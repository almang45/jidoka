import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { whichBin } from "./engines.js";

const execFileAsync = promisify(execFile);
const TMUX_SOCKET = process.env.JIDOKA_TMUX_SOCKET || "jidoka";

export interface TmuxSessionInfo {
  name: string;
  windows: number;
  attached: boolean;
  activity: number;
  cwd: string;
  currentCommand: string;
}

export class TmuxBackend {
  private binPath: string | null = null;

  async bin(): Promise<string> {
    if (!this.binPath) {
      this.binPath = (await whichBin("tmux")) || "tmux";
    }
    return this.binPath;
  }

  private async run(args: string[], env?: Record<string, string>): Promise<string> {
    const tmux = await this.bin();
    const { stdout } = await execFileAsync(tmux, ["-L", TMUX_SOCKET, ...args], {
      env: env ?? process.env,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  }

  async isAvailable(): Promise<boolean> {
    return Boolean(await whichBin("tmux"));
  }

  async createSession(options: {
    sessionName: string;
    cwd: string;
    command: string[];
    env?: Record<string, string>;
  }): Promise<void> {
    const args = [
      "new-session",
      "-d",
      "-s",
      options.sessionName,
      "-c",
      options.cwd,
      ...options.command,
    ];
    await this.run(args, options.env);
    // Keep scrollback generous and mouse enabled for xterm.js
    await this.run(["set-option", "-t", options.sessionName, "history-limit", "20000"]).catch(() => {});
    await this.run(["set-option", "-t", options.sessionName, "mouse", "on"]).catch(() => {});
    await this.run(["set-option", "-t", options.sessionName, "status", "off"]).catch(() => {});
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
