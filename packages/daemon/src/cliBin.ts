import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { LEGACY_APP_NAME } from "@nakhoda/shared/paths";
import { errorCode, errorMessage, logEvent } from "./log.js";

/** Set by the desktop shell (src-tauri/src/lib.rs) to the bundled `nakhoda-cli` sidecar. */
export const CLI_PATH_ENV = "NAKHODA_CLI_PATH";
/** Directory under the data dir that holds a `nakhoda` link to the bundled CLI, prepended to agents' PATH. */
export const CLI_BIN_DIR = "bin";
/** Name of the link inside CLI_BIN_DIR; stable across app restarts, moves and updates. */
export const CLI_LINK_NAME = "nakhoda";

/** `<dataDir>/bin/nakhoda`: the path hooks and agents use instead of the bundle's own (ephemeral) path. */
export function cliLinkPath(dataDir: string): string {
  return path.join(dataDir, CLI_BIN_DIR, CLI_LINK_NAME);
}

/**
 * Accepts only an absolute path to an executable regular file (symlinks resolved), so an env var
 * can never point hooks at a relative, missing or non-executable target. Returns the resolved path.
 */
export async function validateCliExecutable(candidate: string | undefined): Promise<string | null> {
  const value = candidate?.trim();
  if (!value) return null;
  if (!path.isAbsolute(value)) {
    logEvent("warn", "cli_bin", "cli_path_rejected", { reason: "not an absolute path" });
    return null;
  }
  try {
    const resolved = await fs.realpath(value);
    if (!(await fs.stat(resolved)).isFile()) {
      logEvent("warn", "cli_bin", "cli_path_rejected", { path: value, reason: "not a regular file" });
      return null;
    }
    await fs.access(resolved, fsConstants.X_OK);
    return resolved;
  } catch (err) {
    logEvent("warn", "cli_bin", "cli_path_rejected", { path: value, reason: errorCode(err) ?? errorMessage(err) });
    return null;
  }
}

/** The bundled CLI from NAKHODA_CLI_PATH, validated; null outside the desktop app. */
export function bundledCliPath(): Promise<string | null> {
  return validateCliExecutable(process.env[CLI_PATH_ENV]);
}

/**
 * Points `<dataDir>/bin/nakhoda` at the CLI so agents can run `nakhoda …`; the sidecar itself is named
 * `nakhoda-cli`. The link is swapped in by rename, so a concurrent lookup never sees it missing.
 */
export async function linkCliIntoDataDir(dataDir: string, cliPath: string, linkName = CLI_LINK_NAME): Promise<string> {
  const binDir = path.join(dataDir, CLI_BIN_DIR);
  await fs.mkdir(binDir, { recursive: true, mode: 0o700 });
  await fs.chmod(binDir, 0o700);
  const link = path.join(binDir, linkName);
  const tmp = `${link}.${process.pid}.tmp`;
  await fs.rm(tmp, { force: true });
  await fs.symlink(cliPath, tmp);
  await fs.rename(tmp, link);
  return binDir;
}

/**
 * `legacyLink` also keeps `<dataDir>/bin/jidoka` pointing at the CLI for 0.2 sessions still running, whose
 * Claude hooks call it by that name. Otherwise that link is removed, so `jidoka` on agents' PATH never
 * shadows the unrelated jidoka.sh CLI.
 */
async function syncLegacyCliLink(dataDir: string, cli: string, keep: boolean): Promise<void> {
  const link = path.join(dataDir, CLI_BIN_DIR, LEGACY_APP_NAME);
  try {
    if (keep) {
      await linkCliIntoDataDir(dataDir, cli, LEGACY_APP_NAME);
      logEvent("warn", "cli_bin", "legacy_cli_linked", { link });
    } else {
      await fs.rm(link, { force: true });
    }
  } catch (err) {
    // The nakhoda link is already in place; only hooks of 0.2 sessions are affected.
    logEvent("error", "cli_bin", "legacy_cli_link_failed", { link, keep, error: errorMessage(err) });
  }
}

/** Sets up the agent PATH dir when running inside the desktop app; null (and nothing written) otherwise. */
export async function prepareCliBinDir(dataDir: string, opts: { legacyLink?: boolean } = {}): Promise<string | null> {
  const cli = await bundledCliPath();
  if (!cli) return null;
  try {
    const binDir = await linkCliIntoDataDir(dataDir, cli);
    logEvent("info", "cli_bin", "cli_linked", { cli, binDir });
    await syncLegacyCliLink(dataDir, cli, opts.legacyLink ?? false);
    return binDir;
  } catch (err) {
    logEvent("error", "cli_bin", "cli_link_failed", { cli, error: errorMessage(err) });
    return null;
  }
}

/**
 * The stable `<dataDir>/bin/nakhoda` link for the given CLI, (re)pointing it first unless it already
 * targets that CLI. Null, logged, when the link cannot be made, so callers fall back to the CLI path.
 */
export async function ensureCliLink(dataDir: string, cliPath: string): Promise<string | null> {
  const link = cliLinkPath(dataDir);
  try {
    if ((await readLinkTarget(link)) !== cliPath) await linkCliIntoDataDir(dataDir, cliPath);
    return link;
  } catch (err) {
    logEvent("error", "cli_bin", "cli_link_failed", { cli: cliPath, error: errorMessage(err) });
    return null;
  }
}

async function readLinkTarget(link: string): Promise<string | null> {
  try {
    return await fs.readlink(link);
  } catch (err) {
    // Missing or not a symlink: the caller replaces it.
    if (errorCode(err) === "ENOENT" || errorCode(err) === "EINVAL") return null;
    throw err;
  }
}
