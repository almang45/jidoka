import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Checkpoint } from "@jidoka/shared";
import { ValidationError } from "../runtime/engines.js";
import { errorCode, errorMessage, logEvent } from "../log.js";
import { GitCommandError, runGit, tryGit } from "./gitExec.js";
import { ensureJidokaExcluded, requireGitTopLevel } from "./worktree.js";

const REF_ROOT = "refs/jidoka/checkpoints";
const DEFAULT_MAX_CHECKPOINTS = 20;
const MAX_LABEL_LENGTH = 200;
// `add -A` and `checkout-index -a` walk the whole tree; give big repos room.
const TREE_WALK_TIMEOUT_MS = 120_000;

/** The snapshot commit could not be written (signing or identity failure); nothing was recorded. */
export class CheckpointError extends Error {}
const WORKSPACE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function maxCheckpointsPerWorkspace(): number {
  const configured = Number(process.env.JIDOKA_MAX_CHECKPOINTS);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_CHECKPOINTS;
}

/** One line, bounded: the label becomes the snapshot commit's subject. */
export function normalizeLabel(label: unknown, fallback: string): string {
  if (label === undefined || label === null) return fallback;
  if (typeof label !== "string") throw new ValidationError("label must be a string");
  const clean = label.replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_LABEL_LENGTH);
  return clean || fallback;
}

export function parseCheckpointId(value: unknown): number {
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new ValidationError("checkpoint must be a positive integer id (see `jidoka checkpoints <target>`)");
  }
  return n;
}

function refPrefix(workspaceKey: string): string {
  if (!WORKSPACE_KEY_PATTERN.test(workspaceKey)) {
    throw new ValidationError(`Invalid workspace key for checkpoint refs: ${workspaceKey}`);
  }
  return `${REF_ROOT}/${workspaceKey}`;
}

const locks = new Map<string, Promise<unknown>>();

/** Serialize snapshot/restore per work tree: two concurrent add -A / checkout-index runs would interleave. */
function serialized<T>(top: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(top) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  // The caller gets `run` (and its rejection); the chain only needs to know when it settled.
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  locks.set(top, tail);
  void tail.then(() => {
    if (locks.get(top) === tail) locks.delete(top);
  });
  return run;
}

/** Runs `fn` with a throwaway index so the user's index, stash and HEAD are never touched. */
async function withTempIndex<T>(fn: (indexFile: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-index-"));
  try {
    return await fn(path.join(dir, "index"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch((err: unknown) => {
      logEvent("warn", "git", "temp_index_cleanup_failed", { dir, error: errorMessage(err) });
    });
  }
}

async function headCommit(top: string): Promise<string | null> {
  const out = await tryGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: top });
  return out ? out.trim() : null;
}

/** Tree of the work tree as `git add -A` sees it (tracked + untracked, minus ignored). */
async function snapshotTree(top: string): Promise<string> {
  return withTempIndex(async (indexFile) => {
    const env = { GIT_INDEX_FILE: indexFile };
    // Seeding from a copy of the real index keeps tracked-but-ignored files and reuses its stat cache.
    const realIndex = path.resolve(top, (await runGit(["rev-parse", "--git-path", "index"], { cwd: top })).trim());
    try {
      await fs.copyFile(realIndex, indexFile);
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
      if (await headCommit(top)) await runGit(["read-tree", "HEAD"], { cwd: top, env });
    }
    await runGit(["add", "-A", "--", "."], { cwd: top, env, timeoutMs: TREE_WALK_TIMEOUT_MS });
    return (await runGit(["write-tree"], { cwd: top, env })).trim();
  });
}

export async function listCheckpoints(dir: string, workspaceKey: string): Promise<Checkpoint[]> {
  const top = await requireGitTopLevel(dir);
  return listAt(top, refPrefix(workspaceKey));
}

async function listAt(top: string, prefix: string): Promise<Checkpoint[]> {
  const out = await runGit(
    ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(tree)%09%(creatordate:unix)%09%(contents:subject)", `${prefix}/`],
    { cwd: top }
  );
  const list: Checkpoint[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [ref, commit, tree, date, ...subject] = line.split("\t");
    const id = Number(ref.slice(prefix.length + 1));
    if (!Number.isSafeInteger(id) || id < 1) continue;
    list.push({ id, ref, commit, tree, label: subject.join("\t"), createdAt: Number(date) * 1000 });
  }
  return list.sort((a, b) => a.id - b.id);
}

/** Snapshot the work tree into refs/jidoka/checkpoints/<workspaceKey>/<n>, then prune to the newest N. */
export async function createCheckpoint(dir: string, workspaceKey: string, label: string): Promise<Checkpoint> {
  const top = await requireGitTopLevel(dir);
  const prefix = refPrefix(workspaceKey);
  const subject = normalizeLabel(label, "checkpoint");
  return serialized(top, () => createAt(top, prefix, workspaceKey, subject));
}

async function createAt(top: string, prefix: string, workspaceKey: string, label: string): Promise<Checkpoint> {
  // Nested Jidoka worktrees would otherwise be snapshotted as embedded repositories.
  await ensureJidokaExcluded(top);

  const tree = await snapshotTree(top);
  const parent = await headCommit(top);
  const message = `${label}\n\nJidoka-Workspace: ${workspaceKey}\n`;
  const commit = await commitSnapshot(top, workspaceKey, tree, parent, message);

  const existing = await listAt(top, prefix);
  const id = (existing.at(-1)?.id ?? 0) + 1;
  const ref = `${prefix}/${id}`;
  // The empty old-value makes this create-only, so a concurrent writer can't be silently overwritten.
  await runGit(["update-ref", "-m", `jidoka checkpoint: ${label}`, ref, commit, ""], { cwd: top });

  const created = (await listAt(top, prefix)).find((c) => c.id === id);
  if (!created) throw new Error(`Checkpoint ${ref} vanished right after it was written`);
  logEvent("info", "git", "checkpoint_created", { workspaceId: workspaceKey, id, commit, label });
  await pruneAt(top, prefix, maxCheckpointsPerWorkspace());
  return created;
}

/** commit-tree ignores commit.gpgSign, so the repo's own setting is read and applied explicitly. */
async function signingArgs(top: string): Promise<string[]> {
  const value = await tryGit(["config", "--type=bool", "--get", "commit.gpgsign"], { cwd: top });
  return value?.trim() === "true" ? ["-S"] : [];
}

/**
 * Write the snapshot commit with the repo's identity and signing config. A signing failure is never
 * retried unsigned: the caller gets a CheckpointError and no ref is created.
 */
async function commitSnapshot(
  top: string,
  workspaceKey: string,
  tree: string,
  parent: string | null,
  message: string
): Promise<string> {
  const sign = await signingArgs(top);
  try {
    const out = await runGit(["commit-tree", ...sign, ...(parent ? ["-p", parent] : []), "-m", message, tree], { cwd: top });
    return out.trim();
  } catch (err) {
    const detail = err instanceof GitCommandError ? err.stderr.trim() || err.message : errorMessage(err);
    const hint =
      sign.length > 0
        ? " Checkpoints are signed per your git config (commit.gpgsign); the daemon needs access to your signing agent (e.g. SSH_AUTH_SOCK or gpg-agent)."
        : "";
    logEvent("error", "git", "checkpoint_commit_failed", { workspaceId: workspaceKey, repo: top, signed: sign.length > 0, error: detail });
    throw new CheckpointError(`Checkpoint failed: could not write the snapshot commit: ${detail}.${hint}`);
  }
}

async function pruneAt(top: string, prefix: string, keep: number): Promise<number> {
  const list = await listAt(top, prefix);
  const stale = list.slice(0, Math.max(0, list.length - keep));
  for (const cp of stale) {
    await runGit(["update-ref", "-d", cp.ref, cp.commit], { cwd: top });
  }
  if (stale.length > 0) logEvent("info", "git", "checkpoints_pruned", { prefix, removed: stale.length, keep });
  return stale.length;
}

/** Keep only the newest `keep` checkpoints of a workspace; returns how many were deleted. */
export async function pruneCheckpoints(dir: string, workspaceKey: string, keep: number): Promise<number> {
  return pruneAt(await requireGitTopLevel(dir), refPrefix(workspaceKey), keep);
}

/** Delete every checkpoint ref of a workspace (on workspace removal). */
export async function deleteAllCheckpoints(dir: string, workspaceKey: string): Promise<number> {
  return pruneAt(await requireGitTopLevel(dir), refPrefix(workspaceKey), 0);
}

function insideTop(top: string, rel: string): string {
  const abs = path.resolve(top, rel);
  if (abs === top || !abs.startsWith(`${top}${path.sep}`)) {
    throw new Error(`Refusing to touch a path outside the work tree: ${rel}`);
  }
  return abs;
}

/** Remove now-empty directories from `file`'s parent up to (not including) `top`. */
async function pruneEmptyParents(top: string, file: string): Promise<void> {
  let dir = path.dirname(file);
  while (dir !== top && dir.startsWith(`${top}${path.sep}`)) {
    try {
      await fs.rmdir(dir);
    } catch (err) {
      const code = errorCode(err);
      // Not empty (ignored files, other tracked files) or already gone: stop climbing.
      if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOENT") return;
      throw err;
    }
    dir = path.dirname(dir);
  }
}

/**
 * Restore the work tree to checkpoint `id` after snapshotting the current state as "pre-rollback".
 * Files added since the checkpoint are deleted; ignored files, HEAD, the branch and the index are left alone.
 */
export async function restoreCheckpoint(
  dir: string,
  workspaceKey: string,
  id: number
): Promise<{ restored: Checkpoint; preRollback: Checkpoint; deletedFiles: number }> {
  const top = await requireGitTopLevel(dir);
  const prefix = refPrefix(workspaceKey);
  return serialized(top, () => restoreAt(top, prefix, workspaceKey, id));
}

async function restoreAt(
  top: string,
  prefix: string,
  workspaceKey: string,
  id: number
): Promise<{ restored: Checkpoint; preRollback: Checkpoint; deletedFiles: number }> {
  const target = (await listAt(top, prefix)).find((c) => c.id === id);
  if (!target) throw new ValidationError(`Checkpoint ${id} not found for workspace ${workspaceKey}`);

  const preRollback = await createAt(top, prefix, workspaceKey, `pre-rollback (before restoring #${id})`);

  const added = (
    await runGit(["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--diff-filter=A", target.tree, preRollback.tree], {
      cwd: top,
    })
  )
    .split("\0")
    .filter(Boolean);
  for (const rel of added) {
    const abs = insideTop(top, rel);
    try {
      await fs.unlink(abs);
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
    }
    await pruneEmptyParents(top, abs);
  }

  await withTempIndex(async (indexFile) => {
    const env = { GIT_INDEX_FILE: indexFile };
    await runGit(["read-tree", target.tree], { cwd: top, env });
    await runGit(["checkout-index", "-a", "-f"], { cwd: top, env, timeoutMs: TREE_WALK_TIMEOUT_MS });
  });

  logEvent("info", "git", "checkpoint_restored", {
    workspaceId: workspaceKey,
    id,
    preRollbackId: preRollback.id,
    deletedFiles: added.length,
  });
  return { restored: target, preRollback, deletedFiles: added.length };
}
