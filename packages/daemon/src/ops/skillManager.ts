import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isSkillFolderName, type SkillAction, type SkillActionResult, type SkillManagerState, type SkillUpdateStatus } from "@nakhoda/shared";
import { ValidationError, whichBin } from "../runtime/engines.js";
import { discoverSkills } from "./skills.js";
import { gitSshAuthSockOverride } from "../git/sshAuthSock.js";
import { errorMessage, logEvent } from "../log.js";

// Installs clone git repos and run skillshare's security audit, so allow minutes, not seconds.
const RUN_TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;
const MAX_SOURCE_CHARS = 512;
const MAX_MESSAGE_CHARS = 400;

const ANSI_PATTERN = new RegExp(`${String.fromCodePoint(0x1b)}\\[[0-9;?]*[A-Za-z]`, "g");

export class SkillshareUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillshareUnavailableError";
  }
}

/** skillshare ran and refused or failed; the message is its own explanation. */
export class SkillshareCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillshareCommandError";
  }
}

export class SkillNotFoundError extends Error {
  constructor(name: string) {
    super(`Skill "${name}" is not installed`);
    this.name = "SkillNotFoundError";
  }
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type SkillshareRunner = (bin: string, args: string[]) => Promise<RunResult>;

const appendCapped = (acc: string, chunk: string): string =>
  acc.length >= MAX_OUTPUT_CHARS ? acc : acc + chunk.slice(0, MAX_OUTPUT_CHARS - acc.length);

/**
 * skillshare runs git, and git or ssh may prompt on /dev/tty for credentials or host keys even with stdin closed.
 * Disable those prompts the way the daemon's own git does, so a private repo fails fast instead of holding the queue.
 */
export function skillshareEnv(base: NodeJS.ProcessEnv = process.env, sshAuthSock = gitSshAuthSockOverride()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, NO_COLOR: "1", GIT_TERMINAL_PROMPT: "0" };
  env.GIT_SSH_COMMAND ??= "ssh -o BatchMode=yes";
  if (sshAuthSock) env.SSH_AUTH_SOCK = sshAuthSock;
  return env;
}

/**
 * Runs skillshare in its own session (detached, so no controlling tty to prompt on) with stdin closed.
 * On timeout the whole process group is killed, including git/ssh children.
 */
export function createRunner(timeoutMs = RUN_TIMEOUT_MS): SkillshareRunner {
  return (bin, args) =>
    new Promise((resolve, reject) => {
      const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: skillshareEnv(), detached: true });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch (err) {
          logEvent("warn", "skills", "skillshare_kill_failed", { error: errorMessage(err) });
        }
      }, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout = appendCapped(stdout, chunk)));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = appendCapped(stderr, chunk)));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: timedOut ? null : code, stdout, stderr });
      });
    });
}

const defaultRunner = createRunner();

function clip(text: string): string {
  const clean = text.replace(ANSI_PATTERN, "").trim();
  return clean.length > MAX_MESSAGE_CHARS ? `…${clean.slice(-MAX_MESSAGE_CHARS)}` : clean;
}

function parseJson(stdout: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap((item) => {
        if (typeof item === "string") return [item];
        const name = (item as { name?: unknown } | null)?.name;
        return typeof name === "string" ? [name] : [];
      })
    : [];

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** The JSON body of a successful run; throws with skillshare's own reason otherwise. */
export function readOutcome(command: string, result: RunResult): Record<string, unknown> {
  const json = parseJson(result.stdout);
  const reason = typeof json?.error === "string" ? json.error : null;
  if (result.code === 0 && json && !reason) return json;
  const failed = strings(json?.failed);
  const detail = [reason, ...failed].filter(Boolean).join("; ");
  if (detail) throw new SkillshareCommandError(`skillshare ${command} failed: ${clip(detail)}`);
  const output = clip(result.stderr) || clip(result.stdout);
  const status = result.code === null ? "was stopped (timeout)" : `exited with code ${result.code}`;
  throw new SkillshareCommandError(`skillshare ${command} ${status}${output ? `: ${output}` : ""}`);
}

export function parseSkillSource(value: unknown): string {
  if (typeof value !== "string") throw new ValidationError("source must be a string");
  const source = value.trim();
  if (!source || source.length > MAX_SOURCE_CHARS) {
    throw new ValidationError(`source must be 1-${MAX_SOURCE_CHARS} characters`);
  }
  if (source.startsWith("-")) throw new ValidationError("source must not start with '-'");
  if ([...source].some((ch) => (ch.codePointAt(0) ?? 0) < 0x20 || ch === "\u007f")) {
    throw new ValidationError("source must not contain control characters");
  }
  return source;
}

export function parseSkillName(value: unknown): string {
  if (typeof value !== "string" || !isSkillFolderName(value)) {
    throw new ValidationError("name must be a skill folder name (letters, digits, '.', '_', '-')");
  }
  return value;
}

export function parseCheck(json: Record<string, unknown>): SkillUpdateStatus[] {
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);
  const rows = [...list(json.tracked_repos), ...list(json.skills)];
  const statuses: SkillUpdateStatus[] = [];
  for (const raw of rows) {
    const row = raw as Record<string, unknown> | null;
    if (typeof row?.name !== "string" || typeof row.status !== "string") continue;
    statuses.push({
      name: row.name,
      status: row.status,
      ...(typeof row.message === "string" ? { message: clip(row.message) } : {}),
    });
  }
  return statuses;
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

function describe(action: Exclude<SkillAction, "remove">, json: Record<string, unknown>): string {
  switch (action) {
    case "install": {
      const installed = strings(json.skills);
      const skipped = strings(json.skipped);
      const head = installed.length ? `Installed ${installed.join(", ")}` : "Nothing new installed";
      return skipped.length ? `${head}; skipped ${skipped.join(", ")}` : head;
    }
    case "uninstall":
      return `Removed ${strings(json.removed).join(", ") || "nothing"} (kept in skillshare's trash for 7 days)`;
    case "update": {
      const blocked = count(json.security_failed);
      const base = `Updated ${plural(count(json.updated), "skill")}, skipped ${count(json.skipped)}`;
      return blocked ? `${base}, ${blocked} blocked by the security audit` : base;
    }
    case "sync":
      return `Synced to ${plural(count(json.targets), "target")} (${count(json.linked)} linked, ${count(json.pruned)} pruned)`;
  }
}

/**
 * Add, update, remove and sync skills from the UI. skillshare owns its skills; Nakhoda's own folder
 * is plain files; ~/.agents and ~/.gemini belong to other tools and stay read-only here.
 */
export class SkillManager {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    private readonly run: SkillshareRunner = defaultRunner,
    private readonly findBin: () => Promise<string | null> = () => whichBin("skillshare"),
    private readonly home: string = os.homedir()
  ) {}

  private get nakhodaSkillsDir(): string {
    return path.join(this.dataDir, "skills");
  }

  // One skillshare process at a time: concurrent installs and syncs race on its source and targets.
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async bin(): Promise<string> {
    const found = await this.findBin();
    if (!found) throw new SkillshareUnavailableError("The skillshare CLI is not installed or not on PATH");
    return found;
  }

  private async skillshare(command: string, args: string[]): Promise<Record<string, unknown>> {
    const bin = await this.bin();
    let result: RunResult;
    try {
      result = await this.run(bin, [command, ...args, "-g", "--json"]);
    } catch (err) {
      throw new SkillshareUnavailableError(`skillshare ${command} could not start: ${err instanceof Error ? err.message : String(err)}`);
    }
    return readOutcome(command, result);
  }

  /** Runs a change, then syncs so every target (Claude, Gemini, agy...) sees it. */
  private async changeAndSync(action: Exclude<SkillAction, "remove" | "sync">, args: string[]): Promise<SkillActionResult> {
    return this.exclusive(async () => {
      const message = describe(action, await this.skillshare(action, args));
      try {
        await this.skillshare("sync", []);
        return { action, message, synced: true };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return { action, message: `${message}; ${reason}`, synced: false };
      }
    });
  }

  async state(): Promise<SkillManagerState> {
    const found = await this.findBin();
    return found
      ? { skillshare: true, nakhodaSkillsDir: this.nakhodaSkillsDir }
      : { skillshare: false, error: "The skillshare CLI is not installed or not on PATH", nakhodaSkillsDir: this.nakhodaSkillsDir };
  }

  install(source: unknown): Promise<SkillActionResult> {
    return this.changeAndSync("install", [parseSkillSource(source)]);
  }

  /** Updates one skill, or every skill with install metadata when name is absent. */
  update(name: unknown): Promise<SkillActionResult> {
    const args = name === undefined || name === null || name === "" ? ["--all"] : [parseSkillName(name)];
    return this.changeAndSync("update", args);
  }

  sync(): Promise<SkillActionResult> {
    return this.exclusive(async () => ({ action: "sync", message: describe("sync", await this.skillshare("sync", [])), synced: true }));
  }

  check(): Promise<SkillUpdateStatus[]> {
    return this.exclusive(async () => parseCheck(await this.skillshare("check", [])));
  }

  /** Removes a skill by the name the skills list shows, using whichever tool owns it. */
  async remove(name: unknown): Promise<SkillActionResult> {
    if (typeof name !== "string" || !name) throw new ValidationError("name must be a skill name");
    const entry = (await discoverSkills(this.dataDir, this.home)).find((s) => s.name === name);
    if (!entry) throw new SkillNotFoundError(name);
    const folder = path.dirname(entry.path);
    if (entry.source === "skillshare") return this.changeAndSync("uninstall", [parseSkillName(path.basename(folder))]);
    if (entry.source === "nakhoda") {
      // Guard against a SKILL.md path that is not a direct child of Nakhoda's skills folder.
      if (path.dirname(folder) !== this.nakhodaSkillsDir) throw new ValidationError(`"${name}" is outside ${this.nakhodaSkillsDir}`);
      await fs.rm(folder, { recursive: true, force: true });
      return { action: "remove", message: `Deleted ${folder}`, synced: false };
    }
    throw new ValidationError(`"${name}" comes from ~/.${entry.source === "agents" ? "agents" : "gemini/config"}/skills; remove it with the tool that installed it`);
  }
}
