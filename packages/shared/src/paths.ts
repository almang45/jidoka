import os from "node:os";
import path from "node:path";

/** Node-only (imported as `@jidoka/shared/paths`); the web bundle must never import it. */
export interface JidokaPaths {
  dataDir: string;
  socketPath: string;
  /** Directory jidoka owns only for the socket; the daemon creates it with mode 0700. */
  privateSocketDir: string | null;
}

const SOCKET_NAME = "jidoka.sock";

type Env = Readonly<Record<string, string | undefined>>;

function absoluteOrNull(value: string | undefined): string | null {
  // XDG base directory spec: relative paths are invalid and must be ignored.
  return value && path.isAbsolute(value) ? value : null;
}

/**
 * Daemon and CLI share this so they always agree on where the control socket lives.
 * An explicit data dir (--data / JIDOKA_DATA) keeps the socket beside it so isolated instances never collide;
 * otherwise Linux follows XDG and macOS keeps the historical ~/.local/share/jidoka.
 */
export function resolveJidokaPaths(
  explicitDataDir?: string,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform
): JidokaPaths {
  const home = os.homedir();
  const pinned = explicitDataDir || env.JIDOKA_DATA;
  if (pinned) {
    return { dataDir: pinned, socketPath: path.join(pinned, SOCKET_NAME), privateSocketDir: null };
  }

  if (platform === "linux") {
    const dataHome = absoluteOrNull(env.XDG_DATA_HOME) ?? path.join(home, ".local", "share");
    const dataDir = path.join(dataHome, "jidoka");
    const runtimeDir = absoluteOrNull(env.XDG_RUNTIME_DIR);
    if (runtimeDir) {
      const socketDir = path.join(runtimeDir, "jidoka");
      return { dataDir, socketPath: path.join(socketDir, SOCKET_NAME), privateSocketDir: socketDir };
    }
    return { dataDir, socketPath: path.join(dataDir, SOCKET_NAME), privateSocketDir: null };
  }

  const dataDir = path.join(home, ".local", "share", "jidoka");
  return { dataDir, socketPath: path.join(dataDir, SOCKET_NAME), privateSocketDir: null };
}

/** CLI view: an inherited JIDOKA_SOCKET (set for every agent the daemon spawns) wins. */
export function resolveCliSocketPath(env: Env = process.env): string {
  return env.JIDOKA_SOCKET || resolveJidokaPaths(undefined, env).socketPath;
}
