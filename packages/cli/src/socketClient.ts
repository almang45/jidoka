import net from "node:net";
import { requestTimeoutMs } from "./gitCommands.js";

// Non-waiting commands answer quickly; `ops` refreshes kubectl/gcloud/gh and is the slowest.
const REQUEST_TIMEOUT_MS = 60_000;
// Nothing listens there: a socket file left by a killed 0.2 daemon, or no file at all.
const DEAD_SOCKET_CODES = new Set(["ECONNREFUSED", "ENOENT"]);

export interface RequestOptions {
  wait?: boolean;
  timeoutMs?: number;
}

/** The daemon could not be reached at all; no request bytes were sent. */
export class DaemonUnreachableError extends Error {
  constructor(
    readonly socketPath: string,
    readonly code: string | undefined,
    cause: Error
  ) {
    super(`Cannot connect to Nakhoda daemon at ${socketPath} (${cause.message}). Is the daemon running?`, { cause });
    this.name = "DaemonUnreachableError";
  }
}

/** One newline-delimited JSON request on one control socket. */
export function requestAt(
  socketPath: string,
  cmd: string,
  args: Record<string, unknown> = {},
  opts: RequestOptions = {}
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let buf = "";
    let settled = false;
    let connected = false;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };

    // `send --wait` blocks for a whole agent turn, so only bounded commands get a timeout.
    const timeoutMs = opts.timeoutMs ?? requestTimeoutMs(cmd, REQUEST_TIMEOUT_MS);
    const timer = opts.wait
      ? null
      : setTimeout(() => {
          settle(() => reject(new Error(`Timed out after ${timeoutMs / 1000}s waiting for the daemon (${cmd})`)));
          conn.destroy();
        }, timeoutMs);

    conn.on("connect", () => {
      connected = true;
      conn.write(`${JSON.stringify({ cmd, args })}\n`);
    });

    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx < 0) return;
      const line = buf.slice(0, idx);
      conn.end();
      settle(() => {
        try {
          const parsed = JSON.parse(line) as { ok: boolean; data?: unknown; error?: string };
          if (parsed.ok) resolve(parsed.data);
          else reject(new Error(parsed.error || "Unknown daemon error"));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });

    conn.on("error", (err: NodeJS.ErrnoException) => {
      settle(() =>
        reject(
          connected
            ? new Error(`Lost the Nakhoda daemon connection at ${socketPath} (${err.message})`)
            : new DaemonUnreachableError(socketPath, err.code, err)
        )
      );
    });

    conn.on("close", () => {
      settle(() => reject(new Error(`Nakhoda daemon closed the connection without a response (${cmd})`)));
    });
  });
}

/**
 * Tries each socket in order, moving on only when nothing listens on one, so a request is never sent twice.
 * An agent started by 0.2 inherits a socket path that may still exist as a dead file after the upgrade.
 */
export async function request(
  socketPaths: readonly string[],
  cmd: string,
  args: Record<string, unknown> = {},
  opts: RequestOptions = {}
): Promise<unknown> {
  if (socketPaths.length === 0) throw new Error("No Nakhoda daemon socket to connect to");
  const last = socketPaths.length - 1;
  for (let i = 0; i < last; i++) {
    try {
      return await requestAt(socketPaths[i], cmd, args, opts);
    } catch (err) {
      if (!(err instanceof DaemonUnreachableError && DEAD_SOCKET_CODES.has(err.code ?? ""))) throw err;
    }
  }
  return requestAt(socketPaths[last], cmd, args, opts);
}
