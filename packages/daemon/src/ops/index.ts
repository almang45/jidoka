import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type {
  AccountGuardState,
  AccountUsageWindow,
  AndonState,
  BgJobItem,
  BuiltinModId,
  InfraState,
  LaunchdBotItem,
  OpsSnapshot,
  Workspace,
  WorktreeItem,
  WorktreeRepo,
} from "@nakhoda/shared";
import { ValidationError, detectTools } from "../runtime/engines.js";
import { botSourceForPlatform, type BotSource } from "./bots.js";
import { errorCode, errorMessage, logEvent } from "../log.js";
import { nakhodaWorktreeRepos } from "../git/workspaceGit.js";
import { LEGACY_APP_NAME } from "@nakhoda/shared/paths";

export function emptyInfra(): InfraState {
  return {
    kubeContext: null,
    kubeNamespace: null,
    kubeIsProd: false,
    gcloudConfig: null,
    gcloudProject: null,
    gcloudIsProd: false,
    isProd: false,
    availableContexts: [],
    availableGcloudConfigs: [],
  };
}

const execFileAsync = promisify(execFile);

const DEFAULT_CAP = 90;
const WORKTREE_CACHE_MS = 120_000;
// kubectl context names come from kubeconfig (EKS ARNs, GKE ids, user@cluster); a leading '-' would be a flag.
const KUBE_CONTEXT_PATTERN = /^[A-Za-z0-9_.:@/+=~][A-Za-z0-9_.:@/+=~-]{0,252}$/;
// gcloud's own rule for configuration names.
const GCLOUD_CONFIG_PATTERN = /^[a-z][-a-z0-9]{0,62}$/;
const STALE_S = 15 * 60;

export interface NakhodaLocalConfig {
  accounts?: string[];
  worktreeRoots?: string[];
  botPrefixes?: string[];
}

export function isProdName(name: string | null | undefined): boolean {
  if (!name) return false;
  if (/(non|pre)[-_]?prod/i.test(name)) return false;
  return /(^|[^a-z])(prod|prd|production)([^a-z]|$)/i.test(name);
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** A bot writes YYYY-MM-DD to <name>.ok after a successful run; a missing marker just means "not yet". */
async function readOkMarker(filePath: string): Promise<string> {
  try {
    return (await fs.readFile(filePath, "utf8")).trim();
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      logEvent("debug", "ops", "bot_marker_unreadable", { file: filePath, error: errorMessage(err) });
    }
    return "";
  }
}

function parseWindowPct(
  w: Record<string, unknown> | undefined,
  updated: number,
  nowS: number
): number | null {
  if (!w || nowS - updated > STALE_S) return null;
  const resetsAt = typeof w.resets_at === "number" ? w.resets_at : null;
  if (resetsAt && resetsAt <= nowS) return 0;
  return typeof w.used_percentage === "number" ? w.used_percentage : null;
}

function iniValue(text: string, section: string, key: string): string | null {
  let cur: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const s = line.match(/^\[(.+)\]$/);
    if (s) {
      cur = s[1].trim();
      continue;
    }
    if (cur !== section) continue;
    const kv = line.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (kv && kv[1] === key) return kv[2].trim();
  }
  return null;
}

// Must match every pattern the find below prunes at, or a 0.2 repo is listed by its worktrees folder.
const WORKTREE_PARENT_RE = new RegExp(String.raw`/\.(claude|nakhoda|${LEGACY_APP_NAME})/worktrees$`);

export class OpsManager {
  private readonly home = os.homedir();
  private readonly andonDir = path.join(this.home, ".cache", "claude-andon", "sessions");
  private readonly botSource: BotSource = botSourceForPlatform(process.platform, this.home);
  private lastWorktrees: WorktreeRepo[] = [];
  private lastWorktreeScan = 0;
  private worktreeScanInFlight: Promise<WorktreeRepo[]> | null = null;
  private lastExtraRepoKey = "";

  private async loadConfig(): Promise<NakhodaLocalConfig> {
    const cfg =
      (await readJsonSafe(path.join(this.home, ".config", "nakhoda", "config.json"))) ??
      // 0.2 kept it under its old name; read it until the user moves it.
      (await readJsonSafe(path.join(this.home, ".config", LEGACY_APP_NAME, "config.json")));
    return (cfg ?? {}) as NakhodaLocalConfig;
  }

  /**
   * Auto-discovers multi-account Claude config directories (~/.claude-<name>)
   * unless overridden by NAKHODA_ACCOUNTS or ~/.config/nakhoda/config.json.
   */
  async discoverAccounts(): Promise<string[]> {
    if (process.env.NAKHODA_ACCOUNTS) {
      return process.env.NAKHODA_ACCOUNTS.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    const localCfg = await this.loadConfig();
    if (Array.isArray(localCfg.accounts) && localCfg.accounts.length > 0) {
      return localCfg.accounts;
    }

    const found: string[] = [];
    try {
      const entries = await fs.readdir(this.home);
      for (const name of entries) {
        if (!name.startsWith(".claude-")) continue;
        if (name.includes("shared") || name.includes("andon")) continue;
        const suffix = name.slice(".claude-".length);
        if (suffix && /^[a-zA-Z0-9_-]+$/.test(suffix)) {
          const stat = await fs.stat(path.join(this.home, name)).catch(() => null);
          if (stat?.isDirectory()) found.push(suffix);
        }
      }
    } catch {
      // ignore
    }
    return found.sort();
  }

  async readAccountGuard(defaultAccount: string | null = null): Promise<AccountGuardState> {
    const nowS = Date.now() / 1000;
    const discovered = await this.discoverAccounts();
    const cfg = await readJsonSafe(
      path.join(this.home, ".config", "session-migrate", "config.json")
    );
    const accountsCfg = (cfg?.accounts ?? {}) as Record<string, { cap?: number }>;
    const defaultCap = Number(cfg?.cap ?? DEFAULT_CAP);

    const accounts: Record<string, AccountUsageWindow> = {};
    for (const acc of discovered) {
      const d = await readJsonSafe(
        path.join(this.home, ".local", "state", "session-migrate", `usage-${acc}.json`)
      );
      const updated = Number(d?.updated ?? 0);
      const fiveHour = d?.five_hour as Record<string, unknown> | undefined;
      const sevenDay = d?.seven_day as Record<string, unknown> | undefined;
      accounts[acc] = {
        h5: parseWindowPct(fiveHour, updated, nowS),
        d7: parseWindowPct(sevenDay, updated, nowS),
        h5Reset: typeof fiveHour?.resets_at === "number" ? fiveHour.resets_at : null,
        d7Reset: typeof sevenDay?.resets_at === "number" ? sevenDay.resets_at : null,
        updated: updated || null,
        cap: Number(accountsCfg[acc]?.cap ?? defaultCap),
      };
    }

    const migrateScript = path.join(
      this.home,
      ".config",
      "skillshare",
      "skills",
      "session-migrate",
      "scripts",
      "migrate_session.py"
    );
    let migrationAvailable = false;
    try {
      await fs.access(migrateScript);
      migrationAvailable = true;
    } catch {
      migrationAvailable = false;
    }

    const activeFromEnv = process.env.CLAUDE_CONFIG_DIR
      ? path.basename(process.env.CLAUDE_CONFIG_DIR).replace(/^\.?claude-?/, "")
      : discovered[0] || "default";

    return {
      accounts,
      activeAccount: activeFromEnv || "default",
      availableAccounts: discovered,
      migrationAvailable,
      defaultAccount,
    };
  }

  async readInfra(): Promise<InfraState> {
    let kubeContext: string | null = null;
    let kubeNamespace: string | null = null;
    let availableContexts: string[] = [];

    try {
      const [ctxRes, nsRes, allRes] = await Promise.all([
        execFileAsync("kubectl", ["config", "current-context"], { timeout: 5000 }).catch(
          () => ({ stdout: "" })
        ),
        execFileAsync(
          "kubectl",
          ["config", "view", "--minify", "-o", "jsonpath={..namespace}"],
          { timeout: 5000 }
        ).catch(() => ({ stdout: "" })),
        execFileAsync("kubectl", ["config", "get-contexts", "-o", "name"], {
          timeout: 5000,
        }).catch(() => ({ stdout: "" })),
      ]);
      kubeContext = ctxRes.stdout.trim() || null;
      kubeNamespace = nsRes.stdout.trim() || (kubeContext ? "default" : null);
      availableContexts = allRes.stdout.split("\n").filter(Boolean);
    } catch {
      // kubectl not installed or inaccessible
    }

    const gcloudDir = path.join(this.home, ".config", "gcloud");
    let gcloudConfig: string | null = null;
    let gcloudProject: string | null = null;
    let availableGcloudConfigs: string[] = [];

    try {
      gcloudConfig = (
        await fs.readFile(path.join(gcloudDir, "active_config"), "utf8")
      ).trim();
      const ini = await fs
        .readFile(path.join(gcloudDir, "configurations", `config_${gcloudConfig}`), "utf8")
        .catch(() => "");
      gcloudProject = iniValue(ini, "core", "project");
      const files = await fs
        .readdir(path.join(gcloudDir, "configurations"))
        .catch(() => []);
      availableGcloudConfigs = files
        .filter((f) => f.startsWith("config_"))
        .map((f) => f.slice(7));
    } catch {
      // gcloud not configured
    }

    const kubeIsProd = isProdName(kubeContext) || isProdName(kubeNamespace);
    const gcloudIsProd = isProdName(gcloudProject) || isProdName(gcloudConfig);

    return {
      kubeContext,
      kubeNamespace,
      kubeIsProd,
      gcloudConfig,
      gcloudProject,
      gcloudIsProd,
      isProd: kubeIsProd || gcloudIsProd,
      availableContexts,
      availableGcloudConfigs,
    };
  }

  async switchKubeContext(context: string): Promise<void> {
    if (!KUBE_CONTEXT_PATTERN.test(context)) {
      throw new ValidationError("context must be a kubeconfig context name (no leading '-', no whitespace)");
    }
    await execFileAsync("kubectl", ["config", "use-context", "--", context], {
      timeout: 10000,
    });
  }

  async switchGcloudConfig(configName: string): Promise<void> {
    // gcloud reserves `--` for pass-through args, so the strict name pattern is the guard here.
    if (!GCLOUD_CONFIG_PATTERN.test(configName)) {
      throw new ValidationError("config must be a gcloud configuration name ([a-z][-a-z0-9]*)");
    }
    await execFileAsync("gcloud", ["config", "configurations", "activate", configName], {
      timeout: 20000,
    });
  }

  /** With mirror off (the andon mod disabled) the lamp is still computed, but our bridge files are removed. */
  async syncAndonBridge(workspaces: Workspace[], mirror = true): Promise<AndonState> {
    const blockedCount = workspaces.filter(
      (w) => w.status === "blocked" || w.status === "error" || w.needsAttention
    ).length;
    const workingCount = workspaces.filter((w) => w.status === "working").length;
    const lamp: "red" | "yellow" | "green" =
      blockedCount > 0 ? "red" : workingCount > 0 ? "yellow" : "green";

    // Mirror status to ~/.cache/claude-andon/sessions/nakhoda-<id>.json (atomic write)
    try {
      if (mirror) await fs.mkdir(this.andonDir, { recursive: true });
      const keepFiles = new Set<string>();
      const nowS = Math.floor(Date.now() / 1000);

      for (const w of mirror ? workspaces : []) {
        const safeId = w.id.replace(/[^A-Za-z0-9._-]/g, "_");
        const filename = `nakhoda-${safeId}.json`;
        keepFiles.add(filename);
        const state =
          w.status === "blocked" || w.status === "error" || w.needsAttention
            ? "red"
            : w.status === "working"
              ? "yellow"
              : "green";
        const body = JSON.stringify({
          id: `nakhoda-${w.id}`,
          state,
          cwd: w.cwd,
          pane: w.externalRef ? `${w.backend}:${w.externalRef}` : `nakhoda:${w.id}`,
          app: w.engine,
          source: "nakhoda",
          ts: nowS,
        });
        const target = path.join(this.andonDir, filename);
        const tmp = path.join(this.andonDir, `.${filename}.${process.pid}.tmp`);
        await fs.writeFile(tmp, body, "utf8");
        await fs.rename(tmp, target);
      }

      const existing = await fs.readdir(this.andonDir).catch(() => []);
      for (const f of existing) {
        // 0.2 wrote `jidoka-*` files; they would light the lamp forever if left behind.
        const ours = f.startsWith("nakhoda-") || f.startsWith(`${LEGACY_APP_NAME}-`);
        if (ours && f.endsWith(".json") && !keepFiles.has(f)) {
          await fs.unlink(path.join(this.andonDir, f)).catch(() => {});
        }
      }
    } catch {
      // Non-fatal if cache directory is unavailable in sandboxed mode
    }

    return {
      lamp,
      blockedCount,
      workingCount,
      totalCount: workspaces.length,
      bridgeDir: this.andonDir,
    };
  }

  async readBgJobs(): Promise<BgJobItem[]> {
    const accounts = await this.discoverAccounts();
    const dirs = [
      { account: "default", dir: path.join(this.home, ".claude", "jobs") },
      ...accounts.map((acc) => ({
        account: acc,
        dir: path.join(this.home, `.claude-${acc}`, "jobs"),
      })),
    ];

    const out: BgJobItem[] = [];
    for (const { account, dir } of dirs) {
      let ids: string[] = [];
      try {
        ids = await fs.readdir(dir);
      } catch {
        continue;
      }
      for (const id of ids) {
        const s = await readJsonSafe(path.join(dir, id, "state.json"));
        if (!s) continue;
        const outputObj = s.output as Record<string, unknown> | undefined;
        out.push({
          key: `${account}/${id}`,
          account,
          id,
          short: String(s.daemonShort ?? id),
          state: String(s.state ?? "unknown"),
          detail: String(s.detail ?? ""),
          result: typeof outputObj?.result === "string" ? outputObj.result : null,
          name: String(s.name ?? id),
          intent: String(s.intent ?? ""),
          cwd: String(s.cwd ?? s.originCwd ?? ""),
          tokens: Number(s.tokens ?? 0),
          updated: Date.parse(String(s.updatedAt ?? "")) || 0,
          created: Date.parse(String(s.createdAt ?? "")) || 0,
        });
      }
    }
    return out.sort((a, b) => b.updated - a.updated);
  }

  /** launchd on macOS, systemd user units on Linux; filtered by the configured bot prefixes. */
  async readBots(): Promise<{ bots: LaunchdBotItem[]; unavailableReason: string | null }> {
    const localCfg = await this.loadConfig();
    const prefixes = process.env.NAKHODA_BOT_PREFIXES
      ? process.env.NAKHODA_BOT_PREFIXES.split(",").map((s) => s.trim()).filter(Boolean)
      : localCfg.botPrefixes ?? ["actions.runner."];

    const listing = await this.botSource.list(prefixes);
    if (listing.bots.length === 0) return { bots: [], unavailableReason: listing.unavailableReason };

    const today = new Date().toISOString().slice(0, 10);
    const accounts = await this.discoverAccounts();
    const bots: LaunchdBotItem[] = [];
    for (const bot of listing.bots) {
      let okToday = false;
      for (const acc of accounts) {
        const okPath = path.join(this.home, `.claude-${acc}`, "state", "bots", `${bot.name}.ok`);
        if ((await readOkMarker(okPath)) === today) okToday = true;
      }
      bots.push({ ...bot, runs: 0, okToday, attemptsToday: 0 });
    }
    return { bots, unavailableReason: listing.unavailableReason };
  }

  /** `extraRepos`: repos hosting Nakhoda worktrees, listed even when they sit outside the scan roots. */
  async readWorktrees(force = false, extraRepos: readonly string[] = []): Promise<WorktreeRepo[]> {
    const extraKey = [...new Set(extraRepos)].sort((a, b) => a.localeCompare(b)).join("\0");
    const extraChanged = extraKey !== this.lastExtraRepoKey;
    // Time-based regardless of result: an empty scan is just as expensive to repeat.
    if (
      !force &&
      !extraChanged &&
      this.lastWorktreeScan > 0 &&
      Date.now() - this.lastWorktreeScan < WORKTREE_CACHE_MS
    ) {
      return this.lastWorktrees;
    }
    if (this.worktreeScanInFlight) return this.worktreeScanInFlight;
    this.lastExtraRepoKey = extraKey;
    this.worktreeScanInFlight = this.scanWorktrees(extraKey ? extraKey.split("\0") : []).finally(() => {
      this.worktreeScanInFlight = null;
    });
    return this.worktreeScanInFlight;
  }

  private async scanWorktrees(extraRepos: string[]): Promise<WorktreeRepo[]> {

    const localCfg = await this.loadConfig();
    const roots = (
      process.env.NAKHODA_WORKTREE_ROOTS
        ? process.env.NAKHODA_WORKTREE_ROOTS.split(":")
        : localCfg.worktreeRoots ?? [
            path.join(this.home, "Workspaces"),
            path.join(this.home, "Projects"),
            path.join(this.home, "dev"),
          ]
    ).filter(Boolean);

    const existingRoots: string[] = [];
    for (const r of roots) {
      try {
        await fs.access(r);
        existingRoots.push(r);
      } catch {
        // ignore missing roots
      }
    }

    const repos: WorktreeRepo[] = [];
    const seen = new Set<string>();
    const addRepo = async (repoPath: string): Promise<void> => {
      if (seen.has(repoPath)) return;
      seen.add(repoPath);
      const worktrees = await this.inspectRepoWorktrees(repoPath);
      const relParent = path
        .relative(this.home, path.dirname(repoPath))
        .split(path.sep)
        .slice(0, 2)
        .join("/");
      repos.push({
        path: repoPath,
        name: path.basename(repoPath),
        group: relParent || "workspace",
        account: null,
        worktrees,
      });
    };

    // The discovered list is capped; repos hosting Nakhoda worktrees are appended below regardless.
    const discovered = existingRoots.length > 0 ? await this.findWorktreeRepos(existingRoots) : [];
    for (const repoPath of discovered) await addRepo(repoPath);
    for (const repoPath of extraRepos) await addRepo(repoPath);

    this.lastWorktrees = repos;
    this.lastWorktreeScan = Date.now();
    return repos;
  }

  private async findWorktreeRepos(existingRoots: string[]): Promise<string[]> {
    try {
      const { stdout } = await execFileAsync(
        "/usr/bin/find",
        [
          ...existingRoots,
          "-maxdepth",
          "5",
          "(",
          "-name",
          "node_modules",
          "-o",
          "-name",
          ".git",
          ")",
          "-prune",
          "-o",
          "-type",
          "d",
          "(",
          "-path",
          "*/.claude/worktrees",
          "-o",
          "-path",
          "*/.nakhoda/worktrees",
          "-o",
          "-path",
          `*/.${LEGACY_APP_NAME}/worktrees`,
          ")",
          "-print",
          "-prune",
        ],
        { timeout: 15000 }
      );

      return stdout
        .split("\n")
        .filter(Boolean)
        .slice(0, 15)
        .map((dir) => dir.replace(WORKTREE_PARENT_RE, ""));
    } catch (err) {
      logEvent("debug", "ops", "worktree_scan_failed", { error: errorMessage(err) });
      return [];
    }
  }

  private async inspectRepoWorktrees(repoPath: string): Promise<WorktreeItem[]> {
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["-C", repoPath, "worktree", "list", "--porcelain"],
        { timeout: 10000 }
      );
      const blocks = stdout.trim().split(/\n\n+/).filter(Boolean);
      const items: WorktreeItem[] = [];
      for (const block of blocks) {
        const kv: Record<string, string | boolean> = {};
        for (const line of block.split("\n")) {
          const i = line.indexOf(" ");
          if (i < 0) kv[line] = true;
          else kv[line.slice(0, i)] = line.slice(i + 1);
        }
        const wtPath = String(kv.worktree ?? "");
        const prunable = Boolean(kv.prunable);
        let dirty = 0;
        let ahead = 0;
        let behind = 0;
        let upstream = false;
        if (!prunable && wtPath) {
          try {
            const st = await execFileAsync(
              "git",
              ["-C", wtPath, "status", "--porcelain=v1", "-b"],
              { timeout: 5000 }
            );
            const lines = st.stdout.split("\n").filter(Boolean);
            const head = lines[0] ?? "";
            dirty = Math.max(0, lines.length - 1);
            ahead = Number(head.match(/ahead (\d+)/)?.[1] ?? 0);
            behind = Number(head.match(/behind (\d+)/)?.[1] ?? 0);
            upstream = head.includes("...");
          } catch {
            // ignore
          }
        }
        items.push({
          path: wtPath,
          head: String(kv.HEAD ?? "").slice(0, 8),
          branch:
            typeof kv.branch === "string"
              ? kv.branch.replace(/^refs\/heads\//, "")
              : null,
          detached: Boolean(kv.detached),
          prunable,
          dirty,
          ahead,
          behind,
          upstream,
          isMain: wtPath === repoPath,
          nakhoda: wtPath.includes(`${path.sep}.nakhoda${path.sep}worktrees${path.sep}`) || undefined,
        });
      }
      return items;
    } catch {
      return [];
    }
  }

  async snapshot(
    workspaces: Workspace[],
    opts: { defaultAccount?: string | null; disabledMods?: BuiltinModId[] } = {}
  ): Promise<OpsSnapshot> {
    const disabledMods = opts.disabledMods ?? [];
    const on = (id: BuiltinModId) => !disabledMods.includes(id);
    // A disabled mod is not polled at all: infra and bots shell out to kubectl, gcloud, launchctl or systemctl.
    const [accountGuard, infra, andon, bgJobs, bots, worktrees, tools] =
      await Promise.all([
        this.readAccountGuard(opts.defaultAccount ?? null),
        on("infra") ? this.readInfra() : Promise.resolve(emptyInfra()),
        this.syncAndonBridge(workspaces, on("andon")),
        on("bgJobs") ? this.readBgJobs() : Promise.resolve([]),
        on("bots") ? this.readBots() : Promise.resolve({ bots: [], unavailableReason: null }),
        on("worktrees") ? this.readWorktrees(false, nakhodaWorktreeRepos(workspaces)) : Promise.resolve([]),
        detectTools(),
      ]);

    return {
      accountGuard,
      infra,
      andon,
      bgJobs,
      bots: bots.bots,
      botsUnavailableReason: bots.unavailableReason,
      worktrees,
      disabledMods,
      tools,
    };
  }
}
