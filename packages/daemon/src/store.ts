import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { assertValidToken } from "./auth.js";
import type {
  CrewJob,
  CrewMember,
  ScheduledPrompt,
  Workspace,
} from "@jidoka/shared";

export interface PersistedState {
  workspaces: Workspace[];
  crew: CrewMember[];
  jobs: CrewJob[];
  schedules: ScheduledPrompt[];
}

export class DataStore {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly memoryDir: string;
  private state: PersistedState = {
    workspaces: [],
    crew: [],
    jobs: [],
    schedules: [],
  };
  private token = "";
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(dataDir?: string) {
    const defaultBase =
      process.platform === "win32"
        ? path.join(process.env.APPDATA || os.homedir(), "jidoka")
        : path.join(os.homedir(), ".local", "share", "jidoka");
    this.dataDir = dataDir || process.env.JIDOKA_DATA || defaultBase;
    this.socketPath =
      process.platform === "win32"
        ? "\\\\.\\pipe\\jidoka"
        : path.join(this.dataDir, "jidoka.sock");
    this.memoryDir = path.join(this.dataDir, "memory");
  }

  async init(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.mkdir(this.memoryDir, { recursive: true });

    this.token = await this.loadToken();

    const stateFile = path.join(this.dataDir, "state.json");
    try {
      const raw = await fs.readFile(stateFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      this.state = {
        workspaces: parsed.workspaces ?? [],
        crew: parsed.crew ?? [],
        jobs: parsed.jobs ?? [],
        schedules: parsed.schedules ?? [],
      };
    } catch {
      // Seed default crew member if brand new
      const defaultCrewId = "crew-concierge";
      const memPath = path.join(this.memoryDir, "jidoka-lead.md");
      await fs.writeFile(
        memPath,
        "# Jidoka Lead Memory\n\n- Coordinates multi-agent tasks across Claude, Antigravity, and Hermes.\n",
        "utf8"
      );
      this.state.crew = [
        {
          id: defaultCrewId,
          name: "Rina",
          role: "Tech Lead & Code Reviewer — careful, thorough, verifies every change.",
          avatarColor: "#6366f1",
          engine: "claude",
          defaultCwd: os.homedir(),
          personality: {
            verbosity: 3,
            formality: 3,
            warmth: 4,
            directness: 4,
            humor: 2,
          },
          memoryPath: memPath,
          createdAt: Date.now(),
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        },
      ];
      await this.flush();
    }
  }

  /** JIDOKA_TOKEN wins so a supervisor (e.g. the desktop shell) can pin the secret without touching disk. */
  private async loadToken(): Promise<string> {
    const override = process.env.JIDOKA_TOKEN?.trim();
    if (override) {
      assertValidToken(override, "JIDOKA_TOKEN");
      return override;
    }

    const tokenFile = path.join(this.dataDir, "token");
    try {
      const existing = (await fs.readFile(tokenFile, "utf8")).trim();
      assertValidToken(existing, `Token file ${tokenFile}`);
      if (process.platform !== "win32") await fs.chmod(tokenFile, 0o600);
      return existing;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    const generated = crypto.randomBytes(32).toString("hex");
    // "wx" fails instead of clobbering a token another daemon instance just wrote.
    await fs.writeFile(tokenFile, `${generated}\n`, { mode: 0o600, flag: "wx" });
    return generated;
  }

  getToken(): string {
    return this.token;
  }

  getState(): PersistedState {
    return this.state;
  }

  scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush().catch((err) => {
        console.error("[store] failed to save state:", err);
      });
    }, 250);
  }

  async flush(): Promise<void> {
    const stateFile = path.join(this.dataDir, "state.json");
    const tmpFile = `${stateFile}.tmp.${process.pid}`;
    await fs.writeFile(tmpFile, JSON.stringify(this.state, null, 2), "utf8");
    await fs.rename(tmpFile, stateFile);
  }
}
