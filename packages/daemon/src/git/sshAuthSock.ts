import fs from "node:fs/promises";
import path from "node:path";
import { errorCode, errorMessage, logEvent } from "../log.js";

export const SSH_AUTH_SOCK_ENV = "NAKHODA_SSH_AUTH_SOCK";

let gitSshAuthSock: string | undefined;

/** SSH agent socket the daemon's own git commands use (signing), or undefined to inherit SSH_AUTH_SOCK. */
export function gitSshAuthSockOverride(): string | undefined {
  return gitSshAuthSock;
}

async function socketProblem(value: string): Promise<string | null> {
  if (!path.isAbsolute(value)) return "not an absolute path";
  try {
    // stat follows symlinks: ~/.1password/agent.sock is commonly a link to the real socket.
    return (await fs.stat(value)).isSocket() ? null : "not a unix socket";
  } catch (err) {
    return errorCode(err) === "ENOENT" ? "does not exist" : `cannot be read (${errorMessage(err)})`;
  }
}

/**
 * Read NAKHODA_SSH_AUTH_SOCK once at startup. launchd / GUI-launched daemons inherit the system agent,
 * not e.g. 1Password's, so signed checkpoints need an explicit socket. An invalid value is ignored, never fatal.
 */
export async function configureGitSshAuthSock(value: string | undefined = process.env[SSH_AUTH_SOCK_ENV]): Promise<string | undefined> {
  gitSshAuthSock = undefined;
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const problem = await socketProblem(trimmed);
  if (problem) {
    logEvent("warn", "git", "ssh_auth_sock_ignored", { variable: SSH_AUTH_SOCK_ENV, path: trimmed, reason: problem });
    return undefined;
  }
  gitSshAuthSock = trimmed;
  logEvent("info", "git", "ssh_auth_sock_configured", { variable: SSH_AUTH_SOCK_ENV, path: trimmed });
  return trimmed;
}
