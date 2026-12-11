import { constants as fsConstants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { ChangedFile, ChangeStatus, FileDiff, WorkspaceChanges } from "@nakhoda/shared";
import { NotFoundError } from "../knowledgeRoutes.js";
import { errorCode, errorMessage, logEvent } from "../log.js";
import { ValidationError } from "../runtime/engines.js";
import { runGit, tryGit } from "./gitExec.js";
import { gitTopLevel } from "./worktree.js";

export const MAX_CHANGED_FILES = 500;
export const MAX_DIFF_CHARS = 512 * 1024;
const MAX_UNTRACKED_BYTES = 256 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
// Repo config can name external diff drivers and textconv filters: never let viewing a diff run them.
const SAFE_DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"] as const;
const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

interface StatusEntry {
  path: string;
  status: ChangeStatus;
}

/** Maps a porcelain v1 XY code to the change against HEAD; null when the file matches HEAD (e.g. "AD"). */
export function statusFromCode(code: string): ChangeStatus | null {
  if (code === "??") return "untracked";
  if (CONFLICT_CODES.has(code)) return "conflicted";
  const [x, y] = [code[0], code[1]];
  // " A" is an intent-to-add (git add -N) file: new in the working tree, nothing staged yet.
  if (x === "A" || y === "A") return y === "D" ? null : "added";
  if (x === "D" || y === "D") return "deleted";
  if (x === "T" || y === "T") return "typechange";
  return "modified";
}

export function parsePorcelainZ(out: string): StatusEntry[] {
  const entries: StatusEntry[] = [];
  for (const record of out.split("\0")) {
    if (record.length < 4) continue;
    const status = statusFromCode(record.slice(0, 2));
    const file = record.slice(3);
    // A nested repository is listed as "dir/": there is nothing to diff inside it.
    if (status && !file.endsWith("/")) entries.push({ path: file, status });
  }
  return entries;
}

type Counts = Pick<ChangedFile, "additions" | "deletions" | "binary">;

export function parseNumstatZ(out: string): Map<string, Counts> {
  const counts = new Map<string, Counts>();
  for (const record of out.split("\0")) {
    const match = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(record);
    if (!match) continue;
    counts.set(match[3], {
      additions: match[1] === "-" ? null : Number(match[1]),
      deletions: match[2] === "-" ? null : Number(match[2]),
      binary: match[1] === "-",
    });
  }
  return counts;
}

async function baseRev(top: string): Promise<{ rev: string; head: string | null }> {
  const head = await tryGit(["rev-parse", "--verify", "--quiet", "--short", "HEAD^{commit}"], { cwd: top });
  if (head) return { rev: "HEAD", head: head.trim() };
  // Before the first commit everything is compared with the empty tree (sha1 or sha256, whichever the repo uses).
  const empty = await runGit(["hash-object", "-t", "tree", "--stdin"], { cwd: top, input: "" });
  return { rev: empty.trim(), head: null };
}

function insideTop(top: string, rel: string): string {
  const abs = path.resolve(top, rel);
  if (abs !== top && !abs.startsWith(top + path.sep)) throw new ValidationError(`Path escapes the repository: ${rel}`);
  return abs;
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

type UntrackedContent = { kind: "text"; text: string } | { kind: "binary" } | { kind: "too_large" };

// O_NOFOLLOW: never read through a symlink; O_NONBLOCK: opening a FIFO must not hang the request.
const OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

async function openNoFollow(abs: string): Promise<FileHandle | null> {
  try {
    return await fs.open(abs, OPEN_FLAGS);
  } catch (err) {
    if (errorCode(err) === "ELOOP") return null;
    throw err;
  }
}

/** Reads through one handle, so the type and size checked are those of the bytes read. */
async function readUntracked(top: string, rel: string): Promise<UntrackedContent> {
  const abs = insideTop(top, rel);
  const handle = await openNoFollow(abs);
  // Git stores a symlink as its target; show that rather than following it out of the repo.
  if (!handle) return { kind: "text", text: await fs.readlink(abs) };
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { kind: "binary" };
    if (stat.size > MAX_UNTRACKED_BYTES) return { kind: "too_large" };
    const buf = await handle.readFile();
    return isBinary(buf) ? { kind: "binary" } : { kind: "text", text: buf.toString("utf8") };
  } finally {
    await handle.close();
  }
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function untrackedDiff(rel: string, text: string): string {
  const lines = splitLines(text);
  const header = `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n`;
  if (lines.length === 0) return header;
  const body = lines.map((l) => `+${l}`).join("\n");
  const eof = text.endsWith("\n") ? "" : "\n\\ No newline at end of file";
  return `${header}@@ -0,0 +1,${lines.length} @@\n${body}${eof}\n`;
}

/** Cuts at a line boundary so the client never renders half a line. */
export function capDiff(diff: string, max = MAX_DIFF_CHARS): { diff: string; truncated: boolean } {
  if (diff.length <= max) return { diff, truncated: false };
  const cut = diff.lastIndexOf("\n", max);
  return { diff: diff.slice(0, cut > 0 ? cut + 1 : max), truncated: true };
}

async function untrackedCounts(top: string, rel: string): Promise<Counts> {
  try {
    const content = await readUntracked(top, rel);
    if (content.kind === "text") return { additions: splitLines(content.text).length, deletions: 0, binary: false };
    return { additions: null, deletions: 0, binary: content.kind === "binary" };
  } catch (err) {
    const code = errorCode(err);
    if (!code) throw err;
    // Counts are cosmetic: a file that vanished mid-write or that git lists but we cannot read (EACCES from a
    // container's root-owned output) must not take the whole list down; its diff request reports the error.
    if (code !== "ENOENT" && code !== "ENOTDIR") logEvent("debug", "git", "untracked_count_skipped", { path: rel, code, error: errorMessage(err) });
    return { additions: null, deletions: 0, binary: false };
  }
}

async function statusEntries(top: string): Promise<StatusEntry[]> {
  const out = await runGit(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: top });
  return parsePorcelainZ(out);
}

export async function listChanges(dir: string): Promise<WorkspaceChanges> {
  const top = await gitTopLevel(dir);
  if (!top) return { isRepo: false, branch: null, head: null, files: [], truncated: false };
  const [{ rev, head }, branchOut, entries] = await Promise.all([
    baseRev(top),
    tryGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: top }),
    statusEntries(top),
  ]);
  const numstat = parseNumstatZ(await runGit(["diff", ...SAFE_DIFF_FLAGS, "--numstat", "-z", rev, "--"], { cwd: top }));
  const listed = entries.slice(0, MAX_CHANGED_FILES).sort((a, b) => a.path.localeCompare(b.path));
  const files: ChangedFile[] = await Promise.all(
    listed.map(async (e) => ({
      ...e,
      ...(e.status === "untracked"
        ? await untrackedCounts(top, e.path)
        : (numstat.get(e.path) ?? { additions: null, deletions: null, binary: false })),
    }))
  );
  return {
    isRepo: true,
    branch: branchOut?.trim() || null,
    head,
    files,
    truncated: entries.length > MAX_CHANGED_FILES,
  };
}

/** Diff of one changed file against HEAD; only paths git currently reports as changed are served. */
export async function fileDiff(dir: string, rel: string): Promise<FileDiff> {
  const top = await gitTopLevel(dir);
  if (!top) throw new ValidationError(`Not inside a git repository: ${dir}`);
  const entry = (await statusEntries(top)).find((e) => e.path === rel);
  if (!entry) throw new NotFoundError(`No uncommitted change to ${rel}`);
  insideTop(top, rel);

  if (entry.status === "untracked") {
    const content = await readUntracked(top, rel);
    if (content.kind === "text") return { path: rel, status: entry.status, binary: false, ...capDiff(untrackedDiff(rel, content.text)) };
    return { path: rel, status: entry.status, binary: content.kind === "binary", diff: "", truncated: content.kind === "too_large" };
  }

  const { rev } = await baseRev(top);
  const out = await runGit(["diff", ...SAFE_DIFF_FLAGS, rev, "--", `:(literal)${rel}`], { cwd: top });
  if (/^Binary files .* differ$/m.test(out)) {
    return { path: rel, status: entry.status, binary: true, diff: "", truncated: false };
  }
  return { path: rel, status: entry.status, binary: false, ...capDiff(out) };
}
