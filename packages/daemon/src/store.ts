import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { resolveJidokaPaths } from "@jidoka/shared/paths";
import { assertValidToken } from "./auth.js";
import { logEvent } from "./log.js";
import { migrateCrewToTeam, migrateLegacyState, migrationChanged } from "./stateMigration.js";
import { normalizeHierarchy } from "./hierarchy.js";
import { writeFileAtomic } from "./safeFs.js";
import { defaultSettings, normalizeSettings } from "./settings.js";
import { normalizeSpaces, normalizeWorkspaceSpaces } from "./spaces.js";
import type {
  TeamJob,
  TeamMember,
  JidokaSettings,
  ScheduledPrompt,
  Space,
  Workspace,
} from "@jidoka/shared";

export interface PersistedState {
  workspaces: Workspace[];
  spaces: Space[];
  team: TeamMember[];
  jobs: TeamJob[];
  schedules: ScheduledPrompt[];
  settings: JidokaSettings;
}

export class DataStore {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly privateSocketDir: string | null;
  readonly memoryDir: string;
  private state: PersistedState = {
    workspaces: [],
    spaces: [],
    team: [],
    jobs: [],
    schedules: [],
    settings: defaultSettings(),
  };
  private token = "";
  /** Fields renamed by migrateCrewToTeam while loading; non-zero makes init persist the new names. */
  private renamedOnLoad = 0;
  private saveTimer: NodeJS.Timeout | null = null;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(dataDir?: string) {
    const paths = resolveJidokaPaths(dataDir);
    this.dataDir = paths.dataDir;
    this.socketPath = paths.socketPath;
    this.privateSocketDir = paths.privateSocketDir;
    this.memoryDir = path.join(this.dataDir, "memory");
  }

  async init(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.mkdir(this.memoryDir, { recursive: true });

    this.token = await this.loadToken();

    const stateFile = path.join(this.dataDir, "state.json");
    const loaded = await this.loadState(stateFile);
    if (loaded) {
      this.state = loaded;
      // Persist right away so the migration (and its warning) runs once, not on every start.
      const legacyChanged = migrationChanged(migrateLegacyState(this.state));
      const tree = normalizeHierarchy(this.state.workspaces);
      // After the tree repair, so children follow the root they are attached to now.
      const spacesFixed = normalizeWorkspaceSpaces(this.state.workspaces, this.state.spaces);
      const repaired = tree.defaulted > 0 || tree.detached.length > 0 || spacesFixed > 0;
      if (legacyChanged || repaired || this.renamedOnLoad > 0) await this.flush();
    } else {
      // Seed a default team member if brand new
      const defaultMemberId = "member-lead";
      const memPath = path.join(this.memoryDir, "jidoka-lead.md");
      await fs.writeFile(
        memPath,
        "# Jidoka Lead Memory\n\n- Coordinates multi-agent tasks across Claude, Antigravity, and shell agents.\n",
        "utf8"
      );
      this.state.team = [
        {
          id: defaultMemberId,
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
      await fs.chmod(tokenFile, 0o600);
      return existing;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    const generated = crypto.randomBytes(32).toString("hex");
    // "wx" fails instead of clobbering a token another daemon instance just wrote.
    await fs.writeFile(tokenFile, `${generated}\n`, { mode: 0o600, flag: "wx" });
    return generated;
  }

  /**
   * Returns the persisted state, or null when there is none to load (first run, or a corrupt
   * file that has been moved aside). Other read errors propagate so state is never overwritten.
   */
  private async loadState(stateFile: string): Promise<PersistedState | null> {
    let raw: string;
    try {
      raw = await fs.readFile(stateFile, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }

    let parsed: unknown;
    let parseError: string | null = null;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err);
    }
    if (parseError === null && (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))) {
      parseError = "top-level value is not an object";
    }
    if (parseError !== null) {
      // Keep the unreadable file for manual recovery; reseeding over it would be silent data loss.
      const backupPath = `${stateFile}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      await fs.rename(stateFile, backupPath);
      logEvent("error", "store", "state_corrupt_backed_up", { error: parseError, backupPath });
      return null;
    }

    this.renamedOnLoad = migrateCrewToTeam(parsed as Record<string, unknown>);
    const state = parsed as Partial<PersistedState>;
    return {
      workspaces: state.workspaces ?? [],
      spaces: normalizeSpaces(state.spaces),
      team: state.team ?? [],
      jobs: state.jobs ?? [],
      schedules: state.schedules ?? [],
      settings: normalizeSettings(state.settings),
    };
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

  /**
   * Writes are serialized so overlapping flushes (debounced save, shutdown) land in call order and an
   * older snapshot can never rename over a newer one.
   * Each write serializes the state current at its turn, so a pending debounced save is redundant.
   */
  flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const run = this.flushChain.then(() => this.writeState());
    // A failed write rejects its own caller's promise; the chain only waits for it to settle.
    this.flushChain = Promise.allSettled([run]).then(() => undefined);
    return run;
  }

  private async writeState(): Promise<void> {
    const stateFile = path.join(this.dataDir, "state.json");
    await writeFileAtomic(stateFile, JSON.stringify(this.state, null, 2));
  }
}
