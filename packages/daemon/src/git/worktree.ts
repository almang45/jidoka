import fs from "node:fs/promises";
import path from "node:path";
import type { WorkspaceWorktree } from "@jidoka/shared";
import { ValidationError } from "../runtime/engines.js";
import { errorCode, errorMessage, logEvent } from "../log.js";
import { runGit, tryGit } from "./gitExec.js";

export const JIDOKA_DIR = ".jidoka";
const WORKTREES_SUBDIR = "worktrees";
const BRANCH_PREFIX = "jidoka/";
const EXCLUDE_PATTERN = `${JIDOKA_DIR}/`;
const MAX_SLUG_LENGTH = 40;
const MAX_COLLISION_SUFFIX = 100;
// Checking out a large repo is the slowest git step Jidoka runs.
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

/** Make git ignore .jidoka/ via the repo-local exclude file; tracked .gitignore files are never edited. */
export async function ensureJidokaExcluded(topLevel: string): Promise<void> {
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
  await fs.appendFile(excludeFile, `${sep}# Jidoka agent worktrees and state\n${EXCLUDE_PATTERN}\n`, "utf8");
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
 * Create <repo>/.jidoka/worktrees/<slug> on a new branch jidoka/<slug> from HEAD.
 * Returns the worktree plus the agent cwd (the same sub-directory of the repo the caller asked for).
 */
export async function createJidokaWorktree(opts: {
  cwd: string;
  name: string;
  fallbackSlug: string;
}): Promise<{ worktree: WorkspaceWorktree; agentCwd: string }> {
  const top = await requireGitTopLevel(opts.cwd);
  const head = await tryGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: top });
  if (!head) throw new ValidationError(`Repository has no commits yet, so there is no HEAD to branch from: ${top}`);
  const baseCommit = head.trim();

  await ensureJidokaExcluded(top);
  const root = path.join(top, JIDOKA_DIR, WORKTREES_SUBDIR);
  await fs.mkdir(root, { recursive: true });

  const base = slugify(opts.name, opts.fallbackSlug);
  let slug = "";
  for (let i = 1; i <= MAX_COLLISION_SUFFIX; i++) {
    const candidate = i === 1 ? base : `${base}-${i}`;
    if (!(await pathExists(path.join(root, candidate))) && !(await branchExists(top, `${BRANCH_PREFIX}${candidate}`))) {
      slug = candidate;
      break;
    }
  }
  if (!slug) throw new ValidationError(`Too many worktrees named "${base}" in ${top}; remove some first`);

  const branch = `${BRANCH_PREFIX}${slug}`;
  const wtPath = path.join(root, slug);
  await runGit(["worktree", "add", "-b", branch, "--", wtPath, baseCommit], {
    cwd: top,
    timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
  });

  const worktree: WorkspaceWorktree = { repoRoot: top, path: wtPath, branch, baseCommit };
  logEvent("info", "git", "worktree_created", { repo: top, path: wtPath, branch, baseCommit });
  return { worktree, agentCwd: await agentCwdIn(worktree, opts.cwd) };
}

/** The caller's sub-directory inside the worktree, so `--cwd repo/packages/x` lands in the same place. */
export async function agentCwdIn(wt: WorkspaceWorktree, cwd: string): Promise<string> {
  let real = cwd;
  try {
    real = await fs.realpath(cwd);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
  }
  const rel = path.relative(wt.repoRoot, real);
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

/** Remove a Jidoka worktree only when it has no uncommitted or untracked changes; never forces. */
export async function removeJidokaWorktree(wt: WorkspaceWorktree): Promise<WorktreeCleanupResult> {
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
