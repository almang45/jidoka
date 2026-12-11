import fs from "node:fs/promises";
import path from "node:path";
import type { WorkspaceWorktree } from "@nakhoda/shared";
import { ValidationError } from "../runtime/engines.js";
import { errorCode, errorMessage, logEvent } from "../log.js";
import { GitCommandError, runGit, tryGit } from "./gitExec.js";
import { serialized } from "./repoLock.js";

export const NAKHODA_DIR = ".nakhoda";
const WORKTREES_SUBDIR = "worktrees";
const BRANCH_PREFIX = "nakhoda/";
const EXCLUDE_PATTERN = `${NAKHODA_DIR}/`;
const MAX_SLUG_LENGTH = 40;
const MAX_COLLISION_SUFFIX = 100;
// Checking out a large repo is the slowest git step Nakhoda runs.
const WORKTREE_ADD_TIMEOUT_MS = 120_000;

/** Top level of the checkout containing `dir`, or null when `dir` is not inside a git work tree. */
export async function gitTopLevel(dir: string): Promise<string | null> {
  try {
    if (!(await fs.stat(dir)).isDirectory()) return null;
  } catch (err) {
    if (errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR") return null;
    throw err;
  }
  const out = await tryGit(["rev-parse", "--show-toplevel"], { cwd: dir });
  // realpath keeps comparisons stable on macOS where /tmp and /var are symlinks.
  return out ? fs.realpath(out.trim()) : null;
}

export async function requireGitTopLevel(dir: string): Promise<string> {
  const top = await gitTopLevel(dir);
  if (!top) throw new ValidationError(`Not inside a git repository: ${dir}`);
  return top;
}

/** Make git ignore .nakhoda/ via the repo-local exclude file; tracked .gitignore files are never edited. */
export async function ensureNakhodaExcluded(topLevel: string): Promise<void> {
  // --git-common-dir: linked worktrees share the main repository's info/exclude.
  const commonDir = path.resolve(topLevel, (await runGit(["rev-parse", "--git-common-dir"], { cwd: topLevel })).trim());
  const excludeFile = path.join(commonDir, "info", "exclude");
  let current = "";
  try {
    current = await fs.readFile(excludeFile, "utf8");
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
  }
  const lines = current.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(EXCLUDE_PATTERN) || lines.includes(`/${EXCLUDE_PATTERN}`)) return;
  await fs.mkdir(path.dirname(excludeFile), { recursive: true });
  const sep = current === "" || current.endsWith("\n") ? "" : "\n";
  await fs.appendFile(excludeFile, `${sep}# Nakhoda agent worktrees and state\n${EXCLUDE_PATTERN}\n`, "utf8");
  logEvent("info", "git", "exclude_added", { excludeFile, pattern: EXCLUDE_PATTERN });
}

/** Strip leading/trailing '-' without a regex: anchored `-+$` patterns backtrack quadratically. */
function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") start++;
  while (end > start && value[end - 1] === "-") end--;
  return value.slice(start, end);
}

/** Lowercase [a-z0-9-] slug usable both as a directory and as a branch component. */
export function slugify(name: string, fallback: string): string {
  const collapsed = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  const slug = trimDashes(trimDashes(collapsed).slice(0, MAX_SLUG_LENGTH));
  return slug || fallback;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return false;
    throw err;
  }
}

async function branchExists(topLevel: string, branch: string): Promise<boolean> {
  return (await tryGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: topLevel })) !== null;
}

/**
 * The repository's main worktree. Creating under a linked worktree (e.g. a Nakhoda one) would nest the
 * new worktree inside it and `git worktree remove` of the parent would wipe it. Bare repos keep `top`.
 */
export async function mainWorktreeOf(top: string): Promise<string> {
  const listing = await runGit(["worktree", "list", "--porcelain"], { cwd: top });
  const firstBlock = listing.split("\n\n")[0]?.split("\n") ?? [];
  const head = firstBlock[0] ?? "";
  if (!head.startsWith("worktree ") || firstBlock.includes("bare")) return top;
  try {
    return await fs.realpath(head.slice("worktree ".length));
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
    logEvent("warn", "git", "main_worktree_missing", { repo: top, listed: head });
    return top;
  }
}

function isAlreadyExistsError(err: unknown): boolean {
  return err instanceof GitCommandError && err.stderr.includes("already exists");
}

/**
 * Create <main-repo>/.nakhoda/worktrees/<slug> on a new branch nakhoda/<slug> from the caller's HEAD.
 * Returns the worktree plus the agent cwd (the same sub-directory of the checkout the caller asked for).
 */
export async function createNakhodaWorktree(opts: {
  cwd: string;
  name: string;
  fallbackSlug: string;
}): Promise<{ worktree: WorkspaceWorktree; agentCwd: string }> {
  const top = await requireGitTopLevel(opts.cwd);
  const head = await tryGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: top });
  if (!head) throw new ValidationError(`Repository has no commits yet, so there is no HEAD to branch from: ${top}`);
  const baseCommit = head.trim();
  const repoRoot = await mainWorktreeOf(top);

  // Slug/branch selection is check-then-create: serialize it per repository within the daemon.
  const worktree = await serialized(`worktree:${repoRoot}`, () => addWorktree(repoRoot, baseCommit, opts));
  logEvent("info", "git", "worktree_created", { repo: repoRoot, from: top, path: worktree.path, branch: worktree.branch, baseCommit });
  return { worktree, agentCwd: await agentCwdIn(worktree, opts.cwd) };
}

async function addWorktree(
  repoRoot: string,
  baseCommit: string,
  opts: { name: string; fallbackSlug: string }
): Promise<WorkspaceWorktree> {
  await ensureNakhodaExcluded(repoRoot);
  const root = path.join(repoRoot, NAKHODA_DIR, WORKTREES_SUBDIR);
  await fs.mkdir(root, { recursive: true });

  const base = slugify(opts.name, opts.fallbackSlug);
  for (let i = 1; i <= MAX_COLLISION_SUFFIX; i++) {
    const slug = i === 1 ? base : `${base}-${i}`;
    const branch = `${BRANCH_PREFIX}${slug}`;
    const wtPath = path.join(root, slug);
    if ((await pathExists(wtPath)) || (await branchExists(repoRoot, branch))) continue;
    try {
      await runGit(["worktree", "add", "-b", branch, "--", wtPath, baseCommit], {
        cwd: repoRoot,
        timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
      });
    } catch (err) {
      // Another process (a second daemon, the user's shell) took this name between the check and the add.
      if (!isAlreadyExistsError(err)) throw err;
      logEvent("info", "git", "worktree_name_taken", { repo: repoRoot, branch, path: wtPath });
      continue;
    }
    return { repoRoot, path: wtPath, branch, baseCommit };
  }
  throw new ValidationError(`Too many worktrees named "${base}" in ${repoRoot}; remove some first`);
}

/** The caller's sub-directory inside the worktree, so `--cwd repo/packages/x` lands in the same place. */
export async function agentCwdIn(wt: WorkspaceWorktree, cwd: string): Promise<string> {
  let real = cwd;
  try {
    real = await fs.realpath(cwd);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
  }
  // Relative to the caller's own checkout, which may be a linked worktree rather than wt.repoRoot.
  const sourceTop = (await gitTopLevel(real)) ?? wt.repoRoot;
  const rel = path.relative(sourceTop, real);
  const sub = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? path.join(wt.path, rel) : wt.path;
  return (await pathExists(sub)) ? sub : wt.path;
}

/** True when the worktree directory exists and git still lists it for its repo. */
export async function isRegisteredWorktree(wt: WorkspaceWorktree): Promise<boolean> {
  if (!(await pathExists(wt.repoRoot)) || !(await pathExists(wt.path))) return false;
  const listing = await tryGit(["worktree", "list", "--porcelain"], { cwd: wt.repoRoot });
  if (!listing) return false;
  const target = await fs.realpath(wt.path);
  for (const line of listing.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const listed = line.slice("worktree ".length);
    if (listed === wt.path || listed === target) return true;
  }
  return false;
}

export interface WorktreeCleanupResult {
  removed: boolean;
  branchDeleted: boolean;
  warning?: string;
}

/** Remove a Nakhoda worktree only when it has no uncommitted or untracked changes; never forces. */
export async function removeNakhodaWorktree(wt: WorkspaceWorktree): Promise<WorktreeCleanupResult> {
  if (!(await pathExists(wt.path))) {
    // Already deleted by hand: drop git's stale bookkeeping for it.
    await runGit(["worktree", "prune"], { cwd: wt.repoRoot });
    return { removed: true, branchDeleted: await deleteBranchIfUnused(wt) };
  }

  let status: string;
  try {
    status = await runGit(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: wt.path });
  } catch (err) {
    return { removed: false, branchDeleted: false, warning: `Kept worktree ${wt.path}: cannot read its status (${errorMessage(err)})` };
  }
  const dirty = status.split("\n").filter(Boolean).length;
  if (dirty > 0) {
    return {
      removed: false,
      branchDeleted: false,
      warning: `Kept worktree ${wt.path} (branch ${wt.branch}): ${dirty} uncommitted change(s). Commit or discard them, then run git worktree remove.`,
    };
  }

  try {
    await runGit(["worktree", "remove", "--", wt.path], { cwd: wt.repoRoot });
  } catch (err) {
    return { removed: false, branchDeleted: false, warning: `Kept worktree ${wt.path}: ${errorMessage(err)}` };
  }
  logEvent("info", "git", "worktree_removed", { path: wt.path, branch: wt.branch });
  return { removed: true, branchDeleted: await deleteBranchIfUnused(wt) };
}

/** A branch with no commits beyond its base holds no work; delete it atomically only in that case. */
async function deleteBranchIfUnused(wt: WorkspaceWorktree): Promise<boolean> {
  // update-ref with an expected old value refuses if the branch moved, so committed work always survives.
  const deleted =
    (await tryGit(["update-ref", "-d", `refs/heads/${wt.branch}`, wt.baseCommit], { cwd: wt.repoRoot })) !== null;
  if (deleted) logEvent("info", "git", "worktree_branch_deleted", { branch: wt.branch });
  return deleted;
}
