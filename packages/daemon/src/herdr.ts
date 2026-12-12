import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HerdrTerminal } from "@nakhoda/shared";
import { ValidationError, whichBin } from "./runtime/engines.js";
import { cleanPaneTitle } from "./runtime/paneTitle.js";
import { errorMessage, logEvent } from "./log.js";

const execFileAsync = promisify(execFile);
const HC_TIMEOUT_MS = 10_000;
const HC_MAX_BUFFER = 4 * 1024 * 1024;
// hc addresses look like t7 or t1b; anything else never reaches a command line.
const ADDRESS_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_LABEL_CHARS = 120;
const SHELL_AGENTS = new Set(["bash", "zsh", "sh", "fish", "dash", "ksh", "tcsh", "csh", "nu", "pwsh"]);

/** True when hc detected a plain shell rather than an agent. */
export function isShellAgent(agent: string): boolean {
  return SHELL_AGENTS.has(agent);
}

export class HerdrUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HerdrUnavailableError";
  }
}

export type HcRunner = (bin: string, args: string[]) => Promise<string>;

const defaultRunner: HcRunner = async (bin, args) => {
  const { stdout } = await execFileAsync(bin, args, { timeout: HC_TIMEOUT_MS, maxBuffer: HC_MAX_BUFFER });
  return stdout;
};

export function isHerdrAddress(value: unknown): value is string {
  return typeof value === "string" && ADDRESS_PATTERN.test(value);
}

export function parseHerdrAddress(value: unknown): string {
  if (!isHerdrAddress(value)) throw new ValidationError("address must be an hc terminal address like t2p");
  return value;
}

function optionalLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Control characters would garble terminal titles and logs.
  const printable = [...value].filter((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code >= 0x20 && code !== 0x7f;
  });
  const clean = printable.join("").trim().slice(0, MAX_LABEL_CHARS);
  return clean || null;
}

/** Live terminals from `hc ls --json`; finished ones cannot be attached and are skipped. */
export function parseHerdrList(stdout: string): Omit<HerdrTerminal, "importedAs">[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new HerdrUnavailableError(`hc ls returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const terminals = (parsed as { terminals?: unknown } | null)?.terminals;
  if (!Array.isArray(terminals)) throw new HerdrUnavailableError("hc ls returned no terminals array");
  const live: Omit<HerdrTerminal, "importedAs">[] = [];
  for (const raw of terminals) {
    if (typeof raw !== "object" || raw === null) continue;
    const t = raw as Record<string, unknown>;
    if (t.state !== "live" || !isHerdrAddress(t.address)) continue;
    live.push({
      address: t.address,
      name: optionalLabel(t.name),
      // hc ls has no title; withTitles fills it from hc get.
      title: null,
      agent: optionalLabel(t.agent) ?? "unknown",
      cwd: typeof t.cwd === "string" && t.cwd.startsWith("/") ? t.cwd : null,
      status: optionalLabel(t.status),
      where: optionalLabel(t.where),
    });
  }
  return live;
}

/** Workspace name for an imported terminal: its hc name, else its location, plus the address. */
export function herdrWorkspaceName(t: Pick<HerdrTerminal, "address" | "name" | "where">): string {
  return `${t.name ?? t.where ?? "herdr"} (${t.address})`;
}

export class HerdrClient {
  private bin: string | null = null;

  constructor(
    private readonly run: HcRunner = defaultRunner,
    private readonly findBin: () => Promise<string | null> = () => whichBin("hc")
  ) {}

  /** Absolute path to hc, so the tmux session does not depend on its PATH. */
  async resolveBin(): Promise<string> {
    if (this.bin) return this.bin;
    const found = await this.findBin();
    if (!found) throw new HerdrUnavailableError("Herdr's hc CLI is not installed or not on PATH");
    this.bin = found;
    return found;
  }

  async listLive(): Promise<Omit<HerdrTerminal, "importedAs">[]> {
    const bin = await this.resolveBin();
    let stdout: string;
    try {
      stdout = await this.run(bin, ["ls", "--json"]);
    } catch (err) {
      throw new HerdrUnavailableError(`hc ls failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return parseHerdrList(stdout);
  }

  /** Fills each agent's session title (one hc get each, a few ms); shells keep null, a failure loses one title. */
  async withTitles(live: Omit<HerdrTerminal, "importedAs">[]): Promise<Omit<HerdrTerminal, "importedAs">[]> {
    const bin = await this.resolveBin();
    return Promise.all(
      live.map(async (t) => ({ ...t, title: isShellAgent(t.agent) ? null : await this.title(bin, t.address) }))
    );
  }

  private async title(bin: string, address: string): Promise<string | null> {
    try {
      const detail = JSON.parse(await this.run(bin, ["get", address])) as { title?: unknown } | null;
      return typeof detail?.title === "string" ? cleanPaneTitle(detail.title) : null;
    } catch (err) {
      logEvent("warn", "herdr", "title_read_failed", { address, error: errorMessage(err) });
      return null;
    }
  }

  async attachCommand(address: string): Promise<string[]> {
    return [await this.resolveBin(), "attach", parseHerdrAddress(address)];
  }
}
