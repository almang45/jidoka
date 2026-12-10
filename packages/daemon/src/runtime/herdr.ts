import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { strippedEnvVars, whichBin, wrapCommandEnv } from "./engines.js";
import { errorMessage, logEvent } from "../log.js";

const execFileAsync = promisify(execFile);

export interface HerdrTerminal {
  address: string;
  name?: string;
  cwd?: string;
  status?: string;
  program?: string;
  pid?: number;
}

export class HerdrBackend {
  private binPath: string | null = null;

  async bin(): Promise<string | null> {
    if (this.binPath === null) {
      this.binPath = await whichBin("hc");
    }
    return this.binPath;
  }

  async isAvailable(): Promise<boolean> {
    return Boolean(await this.bin());
  }

  private async run(args: string[], env?: Record<string, string>): Promise<string> {
    const hc = await this.bin();
    if (!hc) throw new Error("herdr-core (hc) is not installed");
    const { stdout } = await execFileAsync(hc, args, {
      env: env ?? process.env,
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  }

  /** null when hc could not be queried, so callers never mistake a failure for "no terminals". */
  async listTerminals(): Promise<HerdrTerminal[] | null> {
    try {
      const out = await this.run(["ls", "--json"]);
      const parsed = JSON.parse(out);
      const list = Array.isArray(parsed) ? parsed : parsed?.terminals ?? [];
      return list.map((item: Record<string, unknown>) => ({
        address: String(item.address ?? item.id ?? ""),
        name: item.name ? String(item.name) : undefined,
        cwd: item.cwd ? String(item.cwd) : undefined,
        status: item.status ? String(item.status) : "idle",
        program:
          typeof item.program === "object" && item.program !== null
            ? String((item.program as Record<string, unknown>).key ?? "")
            : item.program
              ? String(item.program)
              : undefined,
        pid: typeof item.pid === "number" ? item.pid : undefined,
      }));
    } catch (err) {
      logEvent("warn", "herdr", "list_failed", { error: errorMessage(err) });
      return null;
    }
  }

  async spawn(options: {
    command: string[];
    cwd: string;
    name?: string;
    /** Full agent env; also re-applied on the command since the herdr server may spawn it. */
    env?: Record<string, string>;
    sessionEnv?: Record<string, string>;
  }): Promise<string> {
    const args = ["run", "--bg", "--cwd", options.cwd];
    if (options.name) {
      args.push("--label", `name=${options.name}`);
    }
    args.push(
      "--",
      ...wrapCommandEnv(options.command, { unset: strippedEnvVars(), set: options.sessionEnv })
    );
    const out = await this.run(args, options.env);
    return out.trim().split(/\s+/)[0] || out.trim();
  }

  async send(address: string, text: string): Promise<void> {
    await this.run(["send", address, text]);
  }

  async interrupt(address: string): Promise<void> {
    await this.run(["interrupt", address]);
  }

  async read(address: string): Promise<string> {
    return this.run(["read", address]);
  }

  async kill(address: string): Promise<void> {
    await this.run(["kill", address]).catch(() => {});
  }
}
