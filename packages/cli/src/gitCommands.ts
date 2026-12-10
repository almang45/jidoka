import type { Checkpoint, RollbackResult, Workspace, WorkspaceRemovalResult } from "@jidoka/shared";

export type SocketCall = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;

export interface CliOutput {
  log(line: string): void;
  error(line: string): void;
}

export const GIT_COMMANDS: ReadonlySet<string> = new Set(["checkpoint", "checkpoints", "rollback"]);

// The daemon gives one git step up to 120s and a rollback or worktree launch chains several.
export const GIT_REQUEST_TIMEOUT_MS = 600_000;
// Commands that may run git in the daemon: checkpoints, rollback, worktree create (new) and remove (kill).
const GIT_BACKED_COMMANDS: ReadonlySet<string> = new Set([...GIT_COMMANDS, "new", "kill"]);

/** Socket timeout for `cmd`: git-backed commands outlast the daemon's own git timeouts. */
export function requestTimeoutMs(cmd: string, defaultMs: number): number {
  return GIT_BACKED_COMMANDS.has(cmd) ? Math.max(defaultMs, GIT_REQUEST_TIMEOUT_MS) : defaultMs;
}

function requireTarget(argv: readonly string[]): string {
  const target = argv[1];
  if (!target) throw new Error("Missing <target>");
  return target;
}

export function formatCheckpoint(cp: Checkpoint): string {
  return `#${String(cp.id).padEnd(4)} ${new Date(cp.createdAt).toISOString()} ${cp.commit.slice(0, 10)} ${cp.label}`;
}

/** `jidoka checkpoint|checkpoints|rollback ...`; argv[0] is the command name. */
export async function runGitCommand(argv: readonly string[], call: SocketCall, out: CliOutput): Promise<void> {
  const cmd = argv[0];
  if (cmd === "checkpoint") {
    const target = requireTarget(argv);
    const label = argv.slice(2).join(" ").trim() || undefined;
    const cp = (await call("checkpoint", { target, label })) as Checkpoint;
    out.log(`Checkpoint #${cp.id} ${cp.commit.slice(0, 10)} ${cp.label}`);
    return;
  }
  if (cmd === "checkpoints") {
    const list = (await call("checkpoints", { target: requireTarget(argv) })) as Checkpoint[];
    if (list.length === 0) out.log("No checkpoints.");
    for (const cp of list) out.log(formatCheckpoint(cp));
    return;
  }
  if (cmd === "rollback") {
    const [, target, checkpoint, ...rest] = argv;
    if (!target || !checkpoint) throw new Error("Usage: jidoka rollback <target> <checkpoint-id> [--force]");
    const force = rest.includes("--force");
    const res = (await call("rollback", { target, checkpoint, force })) as RollbackResult;
    out.log(
      `Restored checkpoint #${res.restored.id} (${res.restored.label}); deleted ${res.deletedFiles} file(s) added since. ` +
        `Undo with: jidoka rollback ${target} ${res.preRollback.id}`
    );
    for (const skipped of res.skippedPaths ?? []) out.error(`warning: left untouched: ${skipped}`);
    return;
  }
  throw new Error(`Not a git command: ${cmd}`);
}

/** Extra lines printed after `jidoka new` / `jidoka kill` for worktree workspaces. */
export function reportWorktree(ws: Workspace, out: CliOutput): void {
  if (ws.worktree) out.log(`Worktree ${ws.worktree.path} on branch ${ws.worktree.branch}`);
}

export function reportRemoval(res: WorkspaceRemovalResult, out: CliOutput): void {
  if (res.warning) out.error(`warning: ${res.warning}`);
}
