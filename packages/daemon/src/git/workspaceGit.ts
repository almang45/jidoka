import type { Checkpoint, Workspace } from "@jidoka/shared";
import { errorMessage, logEvent } from "../log.js";
import { createCheckpoint, deleteAllCheckpoints } from "./checkpoints.js";
import { gitTopLevel, removeJidokaWorktree } from "./worktree.js";

/** Automatic checkpoint (job start): a non-repo cwd is normal and skipped, git failures are logged, never fatal. */
export async function autoCheckpoint(ws: Workspace, label: string): Promise<Checkpoint | null> {
  try {
    if (!(await gitTopLevel(ws.cwd))) {
      logEvent("debug", "git", "auto_checkpoint_skipped", { workspaceId: ws.id, reason: "not_a_git_repo" });
      return null;
    }
    return await createCheckpoint(ws.cwd, ws.id, label);
  } catch (err) {
    logEvent("warn", "git", "auto_checkpoint_failed", { workspaceId: ws.id, label, error: errorMessage(err) });
    return null;
  }
}

/**
 * Release a removed workspace's git resources. A dirty worktree (and its checkpoints, the only
 * way back to earlier states) is kept; the returned warning tells the user what was left behind.
 */
export async function releaseWorkspaceGit(ws: Workspace): Promise<string | undefined> {
  try {
    if (ws.worktree) {
      const res = await removeJidokaWorktree(ws.worktree);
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

/** Repos that host a Jidoka worktree of some workspace, so the board shows them wherever they live. */
export function jidokaWorktreeRepos(workspaces: Workspace[]): string[] {
  return workspaces.flatMap((w) => (w.worktree ? [w.worktree.repoRoot] : []));
}
