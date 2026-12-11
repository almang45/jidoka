import type { Checkpoint, Workspace, WorkspaceWorktree } from "@nakhoda/shared";
import { errorMessage, logEvent } from "../log.js";
import { createCheckpoint, deleteAllCheckpoints } from "./checkpoints.js";
import { agentCwdIn, createNakhodaWorktree, gitTopLevel, isRegisteredWorktree, removeNakhodaWorktree } from "./worktree.js";

export type AutoCheckpointResult =
  | { kind: "created"; checkpoint: Checkpoint }
  | { kind: "skipped" }
  | { kind: "failed"; error: string };

/** Automatic checkpoint (job start): a non-repo cwd is skipped; a git failure is reported, never thrown. */
export async function autoCheckpoint(ws: Workspace, label: string): Promise<AutoCheckpointResult> {
  try {
    if (!(await gitTopLevel(ws.cwd))) {
      logEvent("debug", "git", "auto_checkpoint_skipped", { workspaceId: ws.id, reason: "not_a_git_repo" });
      return { kind: "skipped" };
    }
    return { kind: "created", checkpoint: await createCheckpoint(ws.cwd, ws.id, label) };
  } catch (err) {
    logEvent("warn", "git", "auto_checkpoint_failed", { workspaceId: ws.id, label, error: errorMessage(err) });
    return { kind: "failed", error: errorMessage(err) };
  }
}

/**
 * Worktree for a new workspace: reuse `previous` (a retried job's) while git still has it registered,
 * otherwise create a fresh one. `created` tells the caller whether a failed launch should remove it.
 */
export async function prepareWorktree(opts: {
  cwd: string;
  name: string;
  fallbackSlug: string;
  previous?: WorkspaceWorktree;
}): Promise<{ worktree: WorkspaceWorktree; agentCwd: string; created: boolean }> {
  if (opts.previous && (await isRegisteredWorktree(opts.previous))) {
    logEvent("info", "git", "worktree_reused", { path: opts.previous.path, branch: opts.previous.branch });
    return { worktree: opts.previous, agentCwd: await agentCwdIn(opts.previous, opts.cwd), created: false };
  }
  return { ...(await createNakhodaWorktree(opts)), created: true };
}

/**
 * Release a removed workspace's git resources. A dirty worktree, or one another workspace still runs
 * in, is kept along with what it needs; the returned warning tells the user what was left behind.
 */
export async function releaseWorkspaceGit(ws: Workspace, opts: { worktreeInUse?: boolean } = {}): Promise<string | undefined> {
  try {
    if (ws.worktree) {
      if (opts.worktreeInUse) {
        await deleteAllCheckpoints(ws.worktree.repoRoot, ws.id);
        return undefined;
      }
      const res = await removeNakhodaWorktree(ws.worktree);
      if (!res.removed) {
        logEvent("warn", "git", "worktree_kept", { workspaceId: ws.id, path: ws.worktree.path, reason: res.warning });
        return res.warning;
      }
      await deleteAllCheckpoints(ws.worktree.repoRoot, ws.id);
      return undefined;
    }
    if (await gitTopLevel(ws.cwd)) await deleteAllCheckpoints(ws.cwd, ws.id);
    return undefined;
  } catch (err) {
    const warning = `Git cleanup for ${ws.name} failed: ${errorMessage(err)}`;
    logEvent("warn", "git", "workspace_git_cleanup_failed", { workspaceId: ws.id, error: errorMessage(err) });
    return warning;
  }
}

/** Repos that host a Nakhoda worktree of some workspace, so the board shows them wherever they live. */
export function nakhodaWorktreeRepos(workspaces: Workspace[]): string[] {
  return workspaces.flatMap((w) => (w.worktree ? [w.worktree.repoRoot] : []));
}
