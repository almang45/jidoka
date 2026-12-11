import { execFileSync } from "node:child_process";

// Isolate from the developer's git config (signing, hooks, templates) so tests behave the same everywhere.
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
}

/**
 * `git init` plus a repo-local identity with signing off. The daemon's own git calls read only this
 * local config (tests point GIT_CONFIG_GLOBAL at /dev/null), so checkpoints never prompt for a key.
 */
export function initRepo(dir: string, opts: { branch?: string } = {}): void {
  git(dir, "init", "-q", ...(opts.branch ? ["-b", opts.branch] : []));
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
}
