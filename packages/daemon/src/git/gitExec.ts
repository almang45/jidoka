import { execFile } from "node:child_process";
import { errorMessage, logEvent } from "../log.js";
import { whichBin } from "../runtime/engines.js";
import { gitSshAuthSockOverride } from "./sshAuthSock.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
// Inherited from a parent git process (hooks, `git rebase -x`) they would redirect every command to another repo.
const LEAKY_GIT_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"] as const;

export class GitCommandError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly stderr: string,
    readonly exitCode: number | string | null,
    cause: unknown
  ) {
    super(`git ${args.join(" ")} failed: ${stderr.trim() || errorMessage(cause)}`);
  }
}

export interface GitRunOptions {
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Written to git's stdin, for --stdin / --pathspec-from-file=- lists too long for argv. */
  input?: string;
}

function gitEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of LEAKY_GIT_ENV) delete env[key];
  // A daemon has no TTY: never block on a credential or editor prompt.
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_EDITOR = "true";
  // Only git sees the override; agents keep the SSH_AUTH_SOCK they inherited.
  const sshAuthSock = gitSshAuthSockOverride();
  if (sshAuthSock) env.SSH_AUTH_SOCK = sshAuthSock;
  return { ...env, ...extra };
}

let gitBin: Promise<string> | null = null;

/** Absolute path of git, resolved once: never let a writable PATH entry decide which binary runs. */
export function resolveGitBin(): Promise<string> {
  gitBin ??= whichBin("git").then((bin) => {
    if (!bin) {
      gitBin = null;
      throw new Error("git executable not found; install git to use worktrees and checkpoints");
    }
    return bin;
  });
  return gitBin;
}

/** Run git with an argument array (never a shell); rejects with GitCommandError carrying stderr. */
export async function runGit(args: readonly string[], opts: GitRunOptions): Promise<string> {
  const bin = await resolveGitBin();
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      [...args],
      {
        cwd: opts.cwd,
        env: gitEnv(opts.env),
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException & { code?: number | string }).code ?? null;
          reject(new GitCommandError(args, stderr, code, err));
          return;
        }
        resolve(stdout);
      }
    );
    if (opts.input !== undefined) {
      // git exiting early closes the pipe; its exit status is what reports the failure.
      child.stdin?.on("error", (err) => {
        logEvent("debug", "git", "stdin_write_failed", { args: args.slice(0, 2), error: errorMessage(err) });
      });
      child.stdin?.end(opts.input);
    }
  });
}

/** Like runGit but resolves null on a non-zero exit, for probes such as `rev-parse --verify`. */
export async function tryGit(args: readonly string[], opts: GitRunOptions): Promise<string | null> {
  try {
    return await runGit(args, opts);
  } catch (err) {
    // Exit status 1/128 is the probe's "no"; a missing git binary or timeout is a real failure.
    if (err instanceof GitCommandError && typeof err.exitCode === "number") return null;
    throw err;
  }
}
