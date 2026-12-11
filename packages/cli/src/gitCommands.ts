import type { ChangedFile, ChangeStatus, Checkpoint, FileDiff, RollbackResult, Workspace, WorkspaceChanges, WorkspaceRemovalResult } from "@nakhoda/shared";

export type SocketCall = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;

export interface CliOutput {
  log(line: string): void;
  error(line: string): void;
}

export const GIT_COMMANDS: ReadonlySet<string> = new Set(["checkpoint", "checkpoints", "rollback", "changes", "diff"]);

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

const STATUS_LETTER: Record<ChangeStatus, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  untracked: "?",
  conflicted: "U",
  typechange: "T",
};

function changeCounts(f: ChangedFile): string {
  if (f.binary) return "binary";
  if (f.additions === null) return "large";
  return `+${f.additions} -${f.deletions ?? 0}`;
}

export function formatChange(f: ChangedFile): string {
  return `${STATUS_LETTER[f.status]} ${changeCounts(f).padEnd(12)} ${f.path}`;
}

function printDiff(d: FileDiff, out: CliOutput): void {
  if (d.binary) out.log(`Binary file ${d.path} changed`);
  else if (d.diff) out.log(d.diff.replace(/\n$/, ""));
  else if (d.truncated) out.log(`${d.path}: too large to show`);
  if (d.truncated && d.diff) out.error(`warning: diff of ${d.path} truncated`);
}

async function runChanges(argv: readonly string[], call: SocketCall, out: CliOutput): Promise<void> {
  const target = requireTarget(argv);
  const changes = (await call("changes", { target })) as WorkspaceChanges;
  if (!changes.isRepo) {
    out.log("Not a git repository.");
    return;
  }
  const where = `${changes.branch ?? "detached"}${changes.head ? ` @ ${changes.head}` : " (no commits)"}`;
  if (argv[0] === "changes") {
    out.log(changes.files.length === 0 ? `No uncommitted changes on ${where}.` : `${changes.files.length} changed on ${where}:`);
    for (const f of changes.files) out.log(formatChange(f));
  } else {
    const paths = argv.length > 2 ? argv.slice(2) : changes.files.map((f) => f.path);
    for (const file of paths) printDiff((await call("diff", { target, path: file })) as FileDiff, out);
  }
  if (changes.truncated) out.error("warning: more files changed than listed");
}

/** `nakhoda checkpoint|checkpoints|rollback|changes|diff ...`; argv[0] is the command name. */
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
    if (!target || !checkpoint) throw new Error("Usage: nakhoda rollback <target> <checkpoint-id> [--force]");
    const force = rest.includes("--force");
    const res = (await call("rollback", { target, checkpoint, force })) as RollbackResult;
    out.log(
      `Restored checkpoint #${res.restored.id} (${res.restored.label}); deleted ${res.deletedFiles} file(s) added since. ` +
        `Undo with: nakhoda rollback ${target} ${res.preRollback.id}`
    );
    for (const skipped of res.skippedPaths ?? []) out.error(`warning: left untouched: ${skipped}`);
    return;
  }
  if (cmd === "changes" || cmd === "diff") {
    await runChanges(argv, call, out);
    return;
  }
  throw new Error(`Not a git command: ${cmd}`);
}

/** Extra lines printed after `nakhoda new` / `nakhoda kill` for worktree workspaces. */
export function reportWorktree(ws: Workspace, out: CliOutput): void {
  if (ws.worktree) out.log(`Worktree ${ws.worktree.path} on branch ${ws.worktree.branch}`);
}

export function reportRemoval(res: WorkspaceRemovalResult, out: CliOutput): void {
  if (res.warning) out.error(`warning: ${res.warning}`);
}
