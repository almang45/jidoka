import os from "node:os";
import path from "node:path";

/** Node-only (imported as `@nakhoda/shared/paths`); the web bundle must never import it. */
export interface NakhodaPaths {
  dataDir: string;
  socketPath: string;
  /** Directory nakhoda owns only for the socket; the daemon creates it with mode 0700. */
  privateSocketDir: string | null;
}

const SOCKET_NAME = "nakhoda.sock";

type Env = Readonly<Record<string, string | undefined>>;

function absoluteOrNull(value: string | undefined): string | null {
  // XDG base directory spec: relative paths are invalid and must be ignored.
  return value && path.isAbsolute(value) ? value : null;
}

/**
 * Daemon and CLI share this so they always agree on where the control socket lives.
 * An explicit data dir (--data / NAKHODA_DATA) keeps the socket beside it so isolated instances never collide;
 * otherwise Linux follows XDG and macOS keeps the historical ~/.local/share/nakhoda.
 */
export function resolveNakhodaPaths(
  explicitDataDir?: string,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform
): NakhodaPaths {
  const home = os.homedir();
  const pinned = explicitDataDir || env.NAKHODA_DATA;
  if (pinned) {
    return { dataDir: pinned, socketPath: path.join(pinned, SOCKET_NAME), privateSocketDir: null };
  }

  if (platform === "linux") {
    const dataHome = absoluteOrNull(env.XDG_DATA_HOME) ?? path.join(home, ".local", "share");
    const dataDir = path.join(dataHome, "nakhoda");
    const runtimeDir = absoluteOrNull(env.XDG_RUNTIME_DIR);
    if (runtimeDir) {
      const socketDir = path.join(runtimeDir, "nakhoda");
      return { dataDir, socketPath: path.join(socketDir, SOCKET_NAME), privateSocketDir: socketDir };
    }
    return { dataDir, socketPath: path.join(dataDir, SOCKET_NAME), privateSocketDir: null };
  }

  const dataDir = path.join(home, ".local", "share", "nakhoda");
  return { dataDir, socketPath: path.join(dataDir, SOCKET_NAME), privateSocketDir: null };
}

/** CLI view: an inherited NAKHODA_SOCKET (set for every agent the daemon spawns) wins. */
export function resolveCliSocketPath(env: Env = process.env): string {
  return env.NAKHODA_SOCKET || resolveNakhodaPaths(undefined, env).socketPath;
}
