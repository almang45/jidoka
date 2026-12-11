import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Checkpoint, RollbackResult } from "@nakhoda/shared";
import { LEGACY_APP_NAME } from "@nakhoda/shared/paths";
import { ValidationError } from "../runtime/engines.js";
import { errorCode, errorMessage, logEvent } from "../log.js";
import { GitCommandError, runGit, tryGit } from "./gitExec.js";
import { serialized } from "./repoLock.js";
import { SSH_AUTH_SOCK_ENV } from "./sshAuthSock.js";
import { ensureNakhodaExcluded, requireGitTopLevel } from "./worktree.js";

const REF_ROOT = "refs/nakhoda/checkpoints";
// Where 0.2 stored them; moved under REF_ROOT the first time a workspace's checkpoints are touched.
const LEGACY_REF_ROOT = `refs/${LEGACY_APP_NAME}/checkpoints`;
const DEFAULT_MAX_CHECKPOINTS = 20;
const MAX_LABEL_LENGTH = 200;
// `add -A` and `checkout-index -a` walk the whole tree; give big repos room.
const TREE_WALK_TIMEOUT_MS = 120_000;

/** The snapshot commit could not be written (signing or identity failure); nothing was recorded. */
export class CheckpointError extends Error {}
const WORKSPACE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function maxCheckpointsPerWorkspace(): number {
  const configured = Number(process.env.NAKHODA_MAX_CHECKPOINTS);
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
    throw new ValidationError("checkpoint must be a positive integer id (see `nakhoda checkpoints <target>`)");
  }
  return n;
}

function assertWorkspaceKey(workspaceKey: string): void {
  if (!WORKSPACE_KEY_PATTERN.test(workspaceKey)) {
    throw new ValidationError(`Invalid workspace key for checkpoint refs: ${workspaceKey}`);
  }
}

function refPrefix(workspaceKey: string): string {
  assertWorkspaceKey(workspaceKey);
  return `${REF_ROOT}/${workspaceKey}`;
}

/**
 * Moves a workspace's 0.2 checkpoint refs under REF_ROOT in one ref transaction: all move or none do.
 * A failure is logged and the old refs are kept, so no checkpoint is ever lost.
 */
async function adoptLegacyCheckpoints(top: string, workspaceKey: string): Promise<void> {
  const prefix = refPrefix(workspaceKey);
  const legacyPrefix = `${LEGACY_REF_ROOT}/${workspaceKey}`;
  const out = await runGit(["for-each-ref", "--format=%(refname)%09%(objectname)", `${legacyPrefix}/`], { cwd: top });
  const lines = out.split("\n").filter(Boolean);
  if (lines.length === 0) return;
  let input = "start\n";
  for (const line of lines) {
    const [ref, sha] = line.split("\t");
    input += `create ${prefix}${ref.slice(legacyPrefix.length)} ${sha}\ndelete ${ref} ${sha}\n`;
  }
  input += "prepare\ncommit\n";
  try {
    await runGit(["update-ref", "--stdin"], { cwd: top, input });
    logEvent("info", "git", "legacy_checkpoints_adopted", { workspaceKey, count: lines.length });
  } catch (err) {
    logEvent("warn", "git", "legacy_checkpoints_kept", { workspaceKey, error: errorMessage(err) });
  }
}

/** The workspace's ref prefix, after moving any 0.2 checkpoints into it. */
async function adoptedPrefix(top: string, workspaceKey: string): Promise<string> {
  await adoptLegacyCheckpoints(top, workspaceKey);
  return refPrefix(workspaceKey);
}

/** Runs `fn` with a throwaway index so the user's index, stash and HEAD are never touched. */
async function withTempIndex<T>(fn: (indexFile: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-index-"));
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

/** Untracked embedded repositories: `git ls-files -o` lists each as one `dir/` entry. */
async function untrackedEmbeddedRepos(top: string, env: Record<string, string>): Promise<string[]> {
  const out = await runGit(["ls-files", "-z", "--others", "--exclude-standard"], { cwd: top, env, timeoutMs: TREE_WALK_TIMEOUT_MS });
  return out.split("\0").filter((p) => p.endsWith("/"));
}

function pathspecList(paths: readonly string[]): string {
  return paths.map((p) => `${p}\0`).join("");
}

/**
 * Tree of the work tree as `git add -A` sees it (tracked + untracked, minus ignored), plus `forcePaths`
 * even when ignored. Untracked embedded repos are left out: git cannot snapshot one without a commit,
 * and a gitlink would not capture its files anyway.
 */
async function snapshotTree(top: string, forcePaths: readonly string[] = []): Promise<string> {
  return withTempIndex(async (indexFile) => {
    const env = { GIT_INDEX_FILE: indexFile };
    // Seeding from a copy of the real index keeps tracked-but-ignored files and reuses its stat cache.
    const realIndex = path.resolve(top, (await runGit(["rev-parse", "--git-path", "index"], { cwd: top })).trim());
    try {
      const { atime, mtime } = await fs.stat(realIndex);
      await fs.copyFile(realIndex, indexFile);
      // Keep the index mtime: git's racy-clean check compares it with entry mtimes, and a fresh copy's newer
      // mtime would let a same-size edit made in the index's last tick pass as unchanged.
      await fs.utimes(indexFile, atime, mtime);
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
      if (await headCommit(top)) await runGit(["read-tree", "HEAD"], { cwd: top, env });
    }
    const embedded = await untrackedEmbeddedRepos(top, env);
    if (embedded.length > 0) logEvent("warn", "git", "checkpoint_skipped_embedded_repos", { repo: top, paths: embedded });
    const specs = [".", ...embedded.map((p) => `:(exclude,literal)${p.slice(0, -1)}`)];
    await runGit(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      cwd: top,
      env,
      input: pathspecList(specs),
      timeoutMs: TREE_WALK_TIMEOUT_MS,
    });
    if (forcePaths.length > 0) {
      await runGit(["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], {
        cwd: top,
        env,
        input: pathspecList(forcePaths.map((p) => `:(literal)${p}`)),
        timeoutMs: TREE_WALK_TIMEOUT_MS,
      });
    }
    return (await runGit(["write-tree"], { cwd: top, env })).trim();
  });
}

export async function listCheckpoints(dir: string, workspaceKey: string): Promise<Checkpoint[]> {
  const top = await requireGitTopLevel(dir);
  return listAt(top, await adoptedPrefix(top, workspaceKey));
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

/** Snapshot the work tree into refs/nakhoda/checkpoints/<workspaceKey>/<n>, then prune to the newest N. */
export async function createCheckpoint(dir: string, workspaceKey: string, label: string): Promise<Checkpoint> {
  const top = await requireGitTopLevel(dir);
  assertWorkspaceKey(workspaceKey);
  const subject = normalizeLabel(label, "checkpoint");
  return serialized(top, async () => createAt(top, await adoptedPrefix(top, workspaceKey), workspaceKey, subject));
}

async function createAt(
  top: string,
  prefix: string,
  workspaceKey: string,
  label: string,
  opts: { prune?: boolean; forcePaths?: readonly string[] } = {}
): Promise<Checkpoint> {
  // Nested Nakhoda worktrees would otherwise be snapshotted as embedded repositories.
  await ensureNakhodaExcluded(top);

  const tree = await snapshotTree(top, opts.forcePaths);
  const parent = await headCommit(top);
  const message = `${label}\n\nNakhoda-Workspace: ${workspaceKey}\n`;
  const commit = await commitSnapshot(top, workspaceKey, tree, parent, message);

  const existing = await listAt(top, prefix);
  const id = (existing.at(-1)?.id ?? 0) + 1;
  const ref = `${prefix}/${id}`;
  // The empty old-value makes this create-only, so a concurrent writer can't be silently overwritten.
  await runGit(["update-ref", "-m", `nakhoda checkpoint: ${label}`, ref, commit, ""], { cwd: top });

  const created = (await listAt(top, prefix)).find((c) => c.id === id);
  if (!created) throw new Error(`Checkpoint ${ref} vanished right after it was written`);
  logEvent("info", "git", "checkpoint_created", { workspaceId: workspaceKey, id, commit, label });
  if (opts.prune !== false) await pruneAt(top, prefix, maxCheckpointsPerWorkspace());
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
        ? ` Checkpoints are signed per your git config (commit.gpgsign); the daemon needs access to your signing agent (gpg-agent, or an SSH agent via SSH_AUTH_SOCK; set ${SSH_AUTH_SOCK_ENV} to point the daemon's git at e.g. 1Password's agent socket).`
        : "";
    logEvent("error", "git", "checkpoint_commit_failed", { workspaceId: workspaceKey, repo: top, signed: sign.length > 0, error: detail });
    throw new CheckpointError(`Checkpoint failed: could not write the snapshot commit: ${detail}.${hint}`);
  }
}

/** Delete the oldest checkpoints until at most `keep` remain; `protect`ed ids survive even past the limit. */
async function pruneAt(top: string, prefix: string, keep: number, protect: ReadonlySet<number> = new Set()): Promise<number> {
  const list = await listAt(top, prefix);
  const excess = Math.max(0, list.length - keep);
  const stale = list.filter((c) => !protect.has(c.id)).slice(0, excess);
  for (const cp of stale) {
    await runGit(["update-ref", "-d", cp.ref, cp.commit], { cwd: top });
  }
  if (stale.length > 0) logEvent("info", "git", "checkpoints_pruned", { prefix, removed: stale.length, keep });
  return stale.length;
}

/** Keep only the newest `keep` checkpoints of a workspace; returns how many were deleted. */
export async function pruneCheckpoints(dir: string, workspaceKey: string, keep: number): Promise<number> {
  const top = await requireGitTopLevel(dir);
  return pruneAt(top, await adoptedPrefix(top, workspaceKey), keep);
}

/** Delete every checkpoint ref of a workspace (on workspace removal). */
export async function deleteAllCheckpoints(dir: string, workspaceKey: string): Promise<number> {
  const top = await requireGitTopLevel(dir);
  return pruneAt(top, await adoptedPrefix(top, workspaceKey), 0);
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

const GITLINK_MODE = "160000";
// Bounded parallelism for per-path lstat checks over large trees.
const LSTAT_BATCH = 256;
// Errors that mean "this path cannot be removed as a file", not a broken rollback.
const UNREMOVABLE_CODES = new Set(["EISDIR", "EPERM", "EACCES", "EBUSY"]);

interface TreeEntry {
  mode: string;
  path: string;
}

/** Every blob/gitlink of `tree` with its mode (`ls-tree -r -z`: "<mode> <type> <oid>\t<path>"). */
async function treeEntries(top: string, tree: string): Promise<TreeEntry[]> {
  const out = await runGit(["ls-tree", "-r", "-z", "--full-tree", tree], { cwd: top, timeoutMs: TREE_WALK_TIMEOUT_MS });
  const entries: TreeEntry[] = [];
  for (const record of out.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    entries.push({ mode: record.slice(0, record.indexOf(" ")), path: record.slice(tab + 1) });
  }
  return entries;
}

/** Paths in `to` but not in `from`, with their mode (raw `diff-tree -z`: ":<old> <new> <oid> <oid> A\0<path>\0"). */
async function addedEntries(top: string, from: string, to: string): Promise<TreeEntry[]> {
  const out = await runGit(["diff-tree", "-r", "-z", "--no-renames", "--diff-filter=A", from, to], { cwd: top });
  const records = out.split("\0");
  const entries: TreeEntry[] = [];
  for (let i = 0; i + 1 < records.length; i++) {
    const meta = records[i];
    if (!meta.startsWith(":")) continue;
    entries.push({ mode: meta.slice(1).split(" ")[1] ?? "", path: records[i + 1] });
    i++;
  }
  return entries;
}

async function lstatOrNull(abs: string): Promise<Stats | null> {
  try {
    return await fs.lstat(abs);
  } catch (err) {
    if (errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR") return null;
    throw err;
  }
}

async function inBatches<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += LSTAT_BATCH) {
    results.push(...(await Promise.all(items.slice(i, i + LSTAT_BATCH).map(fn))));
  }
  return results;
}

/**
 * Target paths git would overwrite although they are ignored (so outside a normal snapshot) and exist
 * on disk: the pre-rollback checkpoint force-includes them so the rollback can be undone without loss.
 */
async function ignoredPresentPaths(top: string, entries: readonly TreeEntry[]): Promise<string[]> {
  const files = entries.filter((e) => e.mode !== GITLINK_MODE).map((e) => e.path);
  if (files.length === 0) return [];
  let out: string;
  try {
    // check-ignore skips paths tracked in the real index; those are in every snapshot anyway.
    out = await runGit(["check-ignore", "-z", "--stdin"], { cwd: top, input: pathspecList(files), timeoutMs: TREE_WALK_TIMEOUT_MS });
  } catch (err) {
    // Exit 1 is check-ignore's "none of these paths is ignored".
    if (err instanceof GitCommandError && err.exitCode === 1) return [];
    throw err;
  }
  const ignored = out.split("\0").filter(Boolean);
  const present = await inBatches(ignored, async (rel) => {
    const st = await lstatOrNull(insideTop(top, rel));
    return st && !st.isDirectory() ? rel : null;
  });
  return present.filter((p): p is string => p !== null);
}

type RemoveOutcome = { kind: "deleted" } | { kind: "missing" } | { kind: "skipped"; reason: string };

/** Delete one file added since the checkpoint; directories (nested repos, ignored content) are never recursed into. */
async function removeAddedPath(top: string, entry: TreeEntry): Promise<RemoveOutcome> {
  if (entry.mode === GITLINK_MODE) return { kind: "skipped", reason: "nested repository" };
  const abs = insideTop(top, entry.path);
  const st = await lstatOrNull(abs);
  if (!st) return { kind: "missing" };
  if (st.isDirectory()) return { kind: "skipped", reason: "now a directory" };
  try {
    await fs.unlink(abs);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT") return { kind: "missing" };
    if (code && UNREMOVABLE_CODES.has(code)) return { kind: "skipped", reason: code };
    throw err;
  }
  await pruneEmptyParents(top, abs);
  return { kind: "deleted" };
}

/**
 * Why checkout-index must not write `rel`, or null when it may. Anything still in the way after the
 * deletions is outside the pre-rollback snapshot (ignored, nested repo), and `checkout-index -f` would
 * delete it, directories recursively.
 */
async function restoreBlocker(top: string, rel: string, dirCache: Map<string, string | null>): Promise<string | null> {
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    let blocker = dirCache.get(dir);
    if (blocker === undefined) {
      const st = await lstatOrNull(insideTop(top, dir));
      blocker = st && !st.isDirectory() ? `${dir} is not a directory` : null;
      dirCache.set(dir, blocker);
    }
    if (blocker) return blocker;
  }
  const st = await lstatOrNull(insideTop(top, rel));
  return st?.isDirectory() ? "a directory is in the way" : null;
}

/**
 * Restore the work tree to checkpoint `id` after snapshotting the current state as "pre-rollback".
 * Files added since the checkpoint are deleted; ignored files, HEAD, the branch and the index are left alone.
 * Paths that cannot be restored without destroying unsnapshotted data are skipped and reported.
 */
export async function restoreCheckpoint(dir: string, workspaceKey: string, id: number): Promise<RollbackResult> {
  const top = await requireGitTopLevel(dir);
  assertWorkspaceKey(workspaceKey);
  return serialized(top, async () => restoreAt(top, await adoptedPrefix(top, workspaceKey), workspaceKey, id));
}

async function restoreAt(top: string, prefix: string, workspaceKey: string, id: number): Promise<RollbackResult> {
  const target = (await listAt(top, prefix)).find((c) => c.id === id);
  if (!target) throw new ValidationError(`Checkpoint ${id} not found for workspace ${workspaceKey}`);

  const targetEntries = await treeEntries(top, target.tree);
  const forcePaths = await ignoredPresentPaths(top, targetEntries);
  // No pruning here: with N checkpoints already, pruning would delete the very checkpoint being restored.
  const preRollback = await createAt(top, prefix, workspaceKey, `pre-rollback (before restoring #${id})`, {
    prune: false,
    forcePaths,
  });

  const skippedPaths: string[] = [];
  let deletedFiles = 0;
  for (const entry of await addedEntries(top, target.tree, preRollback.tree)) {
    const outcome = await removeAddedPath(top, entry);
    if (outcome.kind === "deleted") deletedFiles++;
    else if (outcome.kind === "skipped") skippedPaths.push(`${entry.path} (kept: ${outcome.reason})`);
  }

  const dirCache = new Map<string, string | null>();
  // A gitlink has no content to check out; never touch the nested repository.
  const files = targetEntries.filter((e) => e.mode !== GITLINK_MODE);
  const checks = await inBatches(files, async (e) => ({ path: e.path, blocker: await restoreBlocker(top, e.path, dirCache) }));
  const restorable: string[] = [];
  for (const { path: rel, blocker } of checks) {
    if (blocker) skippedPaths.push(`${rel} (not restored: ${blocker})`);
    else restorable.push(rel);
  }

  if (restorable.length > 0) {
    await withTempIndex(async (indexFile) => {
      const env = { GIT_INDEX_FILE: indexFile };
      await runGit(["read-tree", target.tree], { cwd: top, env });
      await runGit(["checkout-index", "-f", "-z", "--stdin"], {
        cwd: top,
        env,
        input: pathspecList(restorable),
        timeoutMs: TREE_WALK_TIMEOUT_MS,
      });
    });
  }

  await pruneAt(top, prefix, maxCheckpointsPerWorkspace(), new Set([target.id, preRollback.id]));

  logEvent(skippedPaths.length > 0 ? "warn" : "info", "git", "checkpoint_restored", {
    workspaceId: workspaceKey,
    id,
    preRollbackId: preRollback.id,
    deletedFiles,
    forcedIntoPreRollback: forcePaths.length,
    skippedPaths,
  });
  return { restored: target, preRollback, deletedFiles, skippedPaths };
}
