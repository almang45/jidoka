import os from "node:os";
import path from "node:path";

/** Node-only (imported as `@nakhoda/shared/paths`); the web bundle must never import it. */
export interface NakhodaPaths {
  dataDir: string;
  socketPath: string;
  /** Directory nakhoda owns only for the socket; the daemon creates it with mode 0700. */
  privateSocketDir: string | null;
}

const APP_NAME = "nakhoda";
/** The 0.2 name: its env vars, data dir, tmux socket and git refs are adopted on upgrade. */
export const LEGACY_APP_NAME = "jidoka";
const ENV_PREFIX = "NAKHODA_";
const LEGACY_ENV_PREFIX = "JIDOKA_";

type Env = Readonly<Record<string, string | undefined>>;

function absoluteOrNull(value: string | undefined): string | null {
  // XDG base directory spec: relative paths are invalid and must be ignored.
  return value && path.isAbsolute(value) ? value : null;
}

function resolveFor(
  name: string,
  explicitDataDir: string | undefined,
  env: Env,
  platform: NodeJS.Platform
): NakhodaPaths {
  const home = os.homedir();
  const socketName = `${name}.sock`;
  const pinned = explicitDataDir || env.NAKHODA_DATA;
  if (pinned) {
    return { dataDir: pinned, socketPath: path.join(pinned, socketName), privateSocketDir: null };
  }

  if (platform === "linux") {
    const dataHome = absoluteOrNull(env.XDG_DATA_HOME) ?? path.join(home, ".local", "share");
    const dataDir = path.join(dataHome, name);
    const runtimeDir = absoluteOrNull(env.XDG_RUNTIME_DIR);
    if (runtimeDir) {
      const socketDir = path.join(runtimeDir, name);
      return { dataDir, socketPath: path.join(socketDir, socketName), privateSocketDir: socketDir };
    }
    return { dataDir, socketPath: path.join(dataDir, socketName), privateSocketDir: null };
  }

  const dataDir = path.join(home, ".local", "share", name);
  return { dataDir, socketPath: path.join(dataDir, socketName), privateSocketDir: null };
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
  return resolveFor(APP_NAME, explicitDataDir, env, platform);
}

/** Where 0.2 kept its data; null for a pinned data dir, which keeps its own path across the rename. */
export function resolveLegacyDataDir(
  explicitDataDir?: string,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (explicitDataDir || env.NAKHODA_DATA) return null;
  return resolveFor(LEGACY_APP_NAME, undefined, env, platform).dataDir;
}

/** Where a 0.2 daemon for the same data dir listens, so startup can refuse to migrate under it. */
export function resolveLegacySocketPath(
  explicitDataDir?: string,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  return resolveFor(LEGACY_APP_NAME, explicitDataDir, env, platform).socketPath;
}

/**
 * CLI view, in the order to try. An inherited NAKHODA_SOCKET (set for every agent the daemon spawns) is the
 * daemon that agent belongs to, so a dead one must fail rather than reach another instance. Only agents started
 * by 0.2 (whose old socket may linger as a dead file after the upgrade) fall through to the default.
 */
export function resolveCliSocketPaths(env: Env = process.env): string[] {
  const fallback = resolveNakhodaPaths(undefined, env).socketPath;
  const inherited = env.NAKHODA_SOCKET;
  if (!inherited || inherited === fallback) return [fallback];
  return path.basename(inherited) === `${LEGACY_APP_NAME}.sock` ? [inherited, fallback] : [inherited];
}

export interface LegacyEnvAdoption {
  /** JIDOKA_* names copied to their NAKHODA_* name. */
  adopted: string[];
  /** JIDOKA_* names dropped because the NAKHODA_* name was already set. */
  shadowed: string[];
}

/**
 * Moves every JIDOKA_* variable to its NAKHODA_* name (an existing NAKHODA_* value wins) and deletes the
 * old name, so 0.2 configs keep working and the old names never reach agents' environments.
 */
export function adoptLegacyEnv(env: NodeJS.ProcessEnv = process.env): LegacyEnvAdoption {
  const result: LegacyEnvAdoption = { adopted: [], shadowed: [] };
  for (const key of Object.keys(env)) {
    if (!key.startsWith(LEGACY_ENV_PREFIX)) continue;
    const target = ENV_PREFIX + key.slice(LEGACY_ENV_PREFIX.length);
    if (env[target] === undefined) {
      env[target] = env[key];
      result.adopted.push(key);
    } else {
      result.shadowed.push(key);
    }
    delete env[key];
  }
  return result;
}
