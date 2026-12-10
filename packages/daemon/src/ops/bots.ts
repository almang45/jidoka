import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { whichBin } from "../runtime/engines.js";
import { errorCode, errorMessage, logEvent } from "../log.js";

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 5000;
const MAX_BOTS = 40;

/** A scheduled/background bot as the service manager sees it, before per-account "ok today" enrichment. */
export interface ServiceBot {
  label: string;
  name: string;
  schedule: string;
  state: string;
  exit: string | null;
  pid: string | null;
}

export interface BotListing {
  bots: ServiceBot[];
  /** Set when this platform or host cannot list bots; the panel shows it instead of an empty state. */
  unavailableReason: string | null;
}

/** One implementation per service manager; selected once per platform. */
export interface BotSource {
  list(prefixes: string[]): Promise<BotListing>;
}

function shortName(label: string): string {
  return label.split(".").slice(-1)[0] || label;
}

// ---------------------------------------------------------------- macOS: launchd

interface LaunchctlEntry {
  pid: string | null;
  exit: string | null;
}

/** `launchctl list` prints "PID\tStatus\tLabel"; PID is "-" when the job is not running. */
export function parseLaunchctlList(stdout: string): Map<string, LaunchctlEntry> {
  const entries = new Map<string, LaunchctlEntry>();
  for (const line of stdout.split("\n").slice(1)) {
    const [pid, status, label] = line.split("\t");
    if (!label) continue;
    entries.set(label.trim(), {
      pid: pid && pid !== "-" ? pid : null,
      exit: status && status !== "-" ? status : null,
    });
  }
  return entries;
}

export class LaunchdBotSource implements BotSource {
  constructor(private readonly home: string) {}

  async list(prefixes: string[]): Promise<BotListing> {
    const dir = path.join(this.home, "Library", "LaunchAgents");
    let files: string[];
    try {
      files = (await fs.readdir(dir)).filter((f) => f.endsWith(".plist"));
    } catch (err) {
      if (errorCode(err) === "ENOENT") return { bots: [], unavailableReason: null };
      return { bots: [], unavailableReason: `Cannot read ${dir}: ${errorMessage(err)}` };
    }

    const loaded = await this.loadedJobs();
    const bots: ServiceBot[] = [];
    for (const file of files.slice(0, MAX_BOTS)) {
      const bot = await this.readPlist(path.join(dir, file), prefixes, loaded);
      if (bot) bots.push(bot);
    }
    return { bots, unavailableReason: null };
  }

  private async loadedJobs(): Promise<Map<string, LaunchctlEntry> | null> {
    try {
      const { stdout } = await execFileAsync("launchctl", ["list"], { timeout: EXEC_TIMEOUT_MS });
      return parseLaunchctlList(stdout);
    } catch (err) {
      logEvent("warn", "ops", "launchctl_list_failed", { error: errorMessage(err) });
      return null;
    }
  }

  private async readPlist(
    file: string,
    prefixes: string[],
    loaded: Map<string, LaunchctlEntry> | null
  ): Promise<ServiceBot | null> {
    let plist: Record<string, unknown>;
    try {
      const { stdout } = await execFileAsync("plutil", ["-convert", "json", "-o", "-", file], {
        timeout: EXEC_TIMEOUT_MS,
      });
      plist = JSON.parse(stdout) as Record<string, unknown>;
    } catch (err) {
      logEvent("debug", "ops", "plist_unreadable", { file, error: errorMessage(err) });
      return null;
    }
    const label = String(plist.Label ?? path.basename(file, ".plist"));
    const args = Array.isArray(plist.ProgramArguments) ? plist.ProgramArguments.map(String) : [];
    const isBotScript = args.some((a) => a.includes("run-bot") || a.includes("bot"));
    if (!isBotScript && !prefixes.some((p) => label.startsWith(p))) return null;

    const job = loaded?.get(label);
    return {
      label,
      name: shortName(label),
      schedule: plist.StartCalendarInterval
        ? "calendar"
        : plist.StartInterval
          ? `every ${Math.round(Number(plist.StartInterval) / 60)}m`
          : plist.KeepAlive
            ? "service"
            : "manual",
      state: loaded === null ? "unknown" : job ? (job.pid ? "running" : "loaded") : "not loaded",
      exit: job?.exit ?? null,
      pid: job?.pid ?? null,
    };
  }
}

// ---------------------------------------------------------------- Linux: systemd user units

interface SystemdUnit {
  unit: string;
  active: string;
  sub: string;
}

/** `systemctl --output=json` (systemd >= 246) gives an array of {unit, load, active, sub, description}. */
export function parseSystemdJson(stdout: string): SystemdUnit[] {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) throw new Error("systemctl JSON output is not an array");
  return parsed
    .filter((u): u is Record<string, unknown> => typeof u === "object" && u !== null)
    .map((u) => ({ unit: String(u.unit ?? ""), active: String(u.active ?? ""), sub: String(u.sub ?? "") }))
    .filter((u) => u.unit);
}

/** Plain `--no-legend --plain` columns: UNIT LOAD ACTIVE SUB DESCRIPTION... */
export function parseSystemdPlain(stdout: string): SystemdUnit[] {
  const units: SystemdUnit[] = [];
  for (const line of stdout.split("\n")) {
    const [unit, , active, sub] = line.trim().split(/\s+/);
    if (unit && active && sub) units.push({ unit, active, sub });
  }
  return units;
}

/** `systemctl show` prints KEY=VALUE blocks separated by blank lines, one per unit. */
export function parseSystemctlShow(stdout: string): Map<string, Record<string, string>> {
  const byId = new Map<string, Record<string, string>>();
  for (const block of stdout.split(/\n\s*\n/)) {
    const props: Record<string, string> = {};
    for (const line of block.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) props[line.slice(0, eq)] = line.slice(eq + 1);
    }
    if (props.Id) byId.set(props.Id, props);
  }
  return byId;
}

export class SystemdUserBotSource implements BotSource {
  async list(prefixes: string[]): Promise<BotListing> {
    const systemctl = await whichBin("systemctl");
    if (!systemctl) return { bots: [], unavailableReason: "systemctl not found; systemd user units are unavailable" };

    let units: SystemdUnit[];
    try {
      units = await this.listUnits(systemctl);
    } catch (err) {
      // No user manager (containers, SSH without lingering) is common and not a daemon fault.
      logEvent("warn", "ops", "systemd_list_failed", { error: errorMessage(err) });
      return { bots: [], unavailableReason: `systemctl --user failed: ${errorMessage(err).split("\n")[0]}` };
    }

    const matched = units
      .filter((u) => u.unit.endsWith(".service") && prefixes.some((p) => u.unit.startsWith(p)))
      .slice(0, MAX_BOTS);
    const details = await this.showUnits(systemctl, matched.map((u) => u.unit));

    const bots = matched.map((u): ServiceBot => {
      const label = u.unit.replace(/\.service$/, "");
      const props = details.get(u.unit);
      const pid = props?.MainPID && props.MainPID !== "0" ? props.MainPID : null;
      return {
        label,
        name: shortName(label),
        schedule: props?.TriggeredBy ? `timer (${props.TriggeredBy})` : "service",
        state: `${u.active}/${u.sub}`,
        exit: props?.ExecMainStatus ?? null,
        pid,
      };
    });
    return { bots, unavailableReason: null };
  }

  private async listUnits(systemctl: string): Promise<SystemdUnit[]> {
    const base = ["--user", "list-units", "--type=service", "--all", "--no-pager"];
    try {
      const { stdout } = await execFileAsync(systemctl, [...base, "--output=json"], { timeout: EXEC_TIMEOUT_MS });
      return parseSystemdJson(stdout);
    } catch (err) {
      // systemd < 246 rejects --output=json; fall back to the stable plain columns.
      logEvent("debug", "ops", "systemd_json_unsupported", { error: errorMessage(err) });
      const { stdout } = await execFileAsync(systemctl, [...base, "--no-legend", "--plain"], {
        timeout: EXEC_TIMEOUT_MS,
      });
      return parseSystemdPlain(stdout);
    }
  }

  private async showUnits(systemctl: string, units: string[]): Promise<Map<string, Record<string, string>>> {
    if (units.length === 0) return new Map();
    try {
      const { stdout } = await execFileAsync(
        systemctl,
        ["--user", "show", "--no-pager", "--property=Id,MainPID,ExecMainStatus,TriggeredBy", "--", ...units],
        { timeout: EXEC_TIMEOUT_MS }
      );
      return parseSystemctlShow(stdout);
    } catch (err) {
      logEvent("warn", "ops", "systemd_show_failed", { error: errorMessage(err) });
      return new Map();
    }
  }
}

// ---------------------------------------------------------------- selection

class UnsupportedBotSource implements BotSource {
  constructor(private readonly platform: string) {}

  list(): Promise<BotListing> {
    return Promise.resolve({ bots: [], unavailableReason: `Bot discovery is not supported on ${this.platform}` });
  }
}

export function botSourceForPlatform(platform: NodeJS.Platform, home: string): BotSource {
  if (platform === "darwin") return new LaunchdBotSource(home);
  if (platform === "linux") return new SystemdUserBotSource();
  return new UnsupportedBotSource(platform);
}
