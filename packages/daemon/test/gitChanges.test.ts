import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  capDiff,
  fileDiff,
  listChanges,
  parseNumstatZ,
  parsePorcelainZ,
  statusFromCode,
  untrackedDiff,
} from "../src/git/changes.js";
import { NotFoundError } from "../src/knowledgeRoutes.js";
import { ValidationError } from "../src/runtime/engines.js";
import { git, initRepo } from "./gitFixtures.js";

describe("change parsing", () => {
  it("maps porcelain codes to the change against HEAD", () => {
    expect(statusFromCode("??")).toBe("untracked");
    expect(statusFromCode("UU")).toBe("conflicted");
    expect(statusFromCode("A ")).toBe("added");
    expect(statusFromCode("AM")).toBe("added");
    expect(statusFromCode("AD")).toBeNull();
    expect(statusFromCode(" A")).toBe("added");
    expect(statusFromCode(" D")).toBe("deleted");
    expect(statusFromCode("D ")).toBe("deleted");
    expect(statusFromCode(" T")).toBe("typechange");
    expect(statusFromCode(" M")).toBe("modified");
    expect(statusFromCode("MM")).toBe("modified");
  });

  it("parses -z status records, skipping nested repos and no-op entries", () => {
    const out = " M a b.txt\0?? new.txt\0AD gone.txt\0?? nested/\0";
    expect(parsePorcelainZ(out)).toEqual([
      { path: "a b.txt", status: "modified" },
      { path: "new.txt", status: "untracked" },
    ]);
  });

  it("parses -z numstat records, with null counts for binaries", () => {
    const counts = parseNumstatZ("3\t1\tsrc/a.ts\0-\t-\timg.png\0garbage\0");
    expect(counts.get("src/a.ts")).toEqual({ additions: 3, deletions: 1, binary: false });
    expect(counts.get("img.png")).toEqual({ additions: null, deletions: null, binary: true });
    expect(counts.size).toBe(2);
  });

  it("synthesizes a new-file diff, marking a missing final newline", () => {
    expect(untrackedDiff("n.txt", "a\nb\n")).toBe(
      "diff --git a/n.txt b/n.txt\nnew file\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n"
    );
    expect(untrackedDiff("n.txt", "a")).toContain("+a\n\\ No newline at end of file\n");
    expect(untrackedDiff("e.txt", "")).not.toContain("@@");
  });

  it("caps a diff at a line boundary", () => {
    expect(capDiff("abc\n", 10)).toEqual({ diff: "abc\n", truncated: false });
    expect(capDiff("aaaa\nbbbb\ncccc\n", 11)).toEqual({ diff: "aaaa\nbbbb\n", truncated: true });
    expect(capDiff("x".repeat(20), 5)).toEqual({ diff: "xxxxx", truncated: true });
  });
});

describe("listChanges / fileDiff", { timeout: 30_000 }, () => {
  let tmp: string;
  let repo: string;

  beforeEach(async () => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-changes-")));
    repo = path.join(tmp, "repo");
    await fs.mkdir(repo);
    initRepo(repo, { branch: "main" });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const write = (rel: string, data: string | Buffer) => fs.writeFile(path.join(repo, rel), data);

  it("reports a non-repository without failing", async () => {
    const plain = path.join(tmp, "plain");
    await fs.mkdir(plain);
    expect(await listChanges(plain)).toEqual({ isRepo: false, branch: null, head: null, files: [], truncated: false });
    await expect(fileDiff(plain, "x")).rejects.toBeInstanceOf(ValidationError);
  });

  it("compares with the empty tree before the first commit", async () => {
    await write("first.txt", "one\n");
    git(repo, "add", "first.txt");
    const changes = await listChanges(repo);
    expect(changes).toMatchObject({ isRepo: true, branch: "main", head: null });
    expect(changes.files).toEqual([{ path: "first.txt", status: "added", additions: 1, deletions: 0, binary: false }]);
    expect((await fileDiff(repo, "first.txt")).diff).toContain("+one");
  });

  it("lists modified, deleted, untracked and binary changes with counts", async () => {
    await write("keep.txt", "a\nb\n");
    await write("drop.txt", "x\n");
    await write("bin.dat", Buffer.from([1, 0, 2]));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");

    await write("keep.txt", "a\nB\nc\n");
    await fs.rm(path.join(repo, "drop.txt"));
    await write("bin.dat", Buffer.from([1, 0, 3]));
    await write("new file.txt", "n1\nn2\n");
    await write("blob.bin", Buffer.from([0, 0, 0]));

    const changes = await listChanges(repo);
    expect(changes.head).toMatch(/^[0-9a-f]{7,}$/);
    expect(changes.files).toEqual([
      { path: "bin.dat", status: "modified", additions: null, deletions: null, binary: true },
      { path: "blob.bin", status: "untracked", additions: null, deletions: 0, binary: true },
      { path: "drop.txt", status: "deleted", additions: 0, deletions: 1, binary: false },
      { path: "keep.txt", status: "modified", additions: 2, deletions: 1, binary: false },
      { path: "new file.txt", status: "untracked", additions: 2, deletions: 0, binary: false },
    ]);

    const keep = await fileDiff(repo, "keep.txt");
    expect(keep).toMatchObject({ status: "modified", binary: false, truncated: false });
    expect(keep.diff).toMatch(/^-b$/m);
    expect(keep.diff).toMatch(/^\+B$/m);
    expect(await fileDiff(repo, "bin.dat")).toMatchObject({ binary: true, diff: "" });
    expect(await fileDiff(repo, "blob.bin")).toMatchObject({ status: "untracked", binary: true, diff: "" });
    expect((await fileDiff(repo, "new file.txt")).diff).toContain("+++ b/new file.txt");
    expect((await fileDiff(repo, "drop.txt")).diff).toMatch(/^-x$/m);
  });

  it("lists an intent-to-add file as added, with its diff", async () => {
    await write("seed.txt", "s\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    await write("later.txt", "l1\nl2\n");
    git(repo, "add", "-N", "later.txt");
    expect((await listChanges(repo)).files).toEqual([
      { path: "later.txt", status: "added", additions: 2, deletions: 0, binary: false },
    ]);
    expect(await fileDiff(repo, "later.txt")).toMatchObject({ status: "added", binary: false });
  });

  it.skipIf(process.getuid?.() === 0)("still lists the other changes when an untracked file is unreadable", async () => {
    await write("seed.txt", "s\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    await write("locked.txt", "secret\n");
    await fs.chmod(path.join(repo, "locked.txt"), 0o000);
    await write("open.txt", "o\n");
    try {
      expect((await listChanges(repo)).files).toEqual([
        { path: "locked.txt", status: "untracked", additions: null, deletions: 0, binary: false },
        { path: "open.txt", status: "untracked", additions: 1, deletions: 0, binary: false },
      ]);
      await expect(fileDiff(repo, "locked.txt")).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await fs.chmod(path.join(repo, "locked.txt"), 0o600);
    }
  });

  it("serves only paths git reports as changed", async () => {
    await write("clean.txt", "c\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    await expect(fileDiff(repo, "clean.txt")).rejects.toBeInstanceOf(NotFoundError);
    await expect(fileDiff(repo, "../../etc/passwd")).rejects.toBeInstanceOf(NotFoundError);
    await expect(fileDiff(repo, ":(glob)*")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("shows an untracked symlink as its target without following it", async () => {
    await write("seed.txt", "s\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    await fs.symlink("/etc/hosts", path.join(repo, "link"));
    const diff = await fileDiff(repo, "link");
    expect(diff.diff).toContain("+/etc/hosts");
    expect(diff.diff).toContain("No newline at end of file");
  });

  it("flags an untracked file too large to show", async () => {
    await write("seed.txt", "s\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    await write("huge.txt", "x".repeat(300 * 1024));
    expect((await listChanges(repo)).files[0]).toMatchObject({ path: "huge.txt", additions: null, binary: false });
    expect(await fileDiff(repo, "huge.txt")).toMatchObject({ binary: false, truncated: true, diff: "" });
  });

  it("never serves a FIFO: git does not list one as a change", async () => {
    await write("seed.txt", "s\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    execFileSync("mkfifo", [path.join(repo, "pipe")]);
    expect((await listChanges(repo)).files).toEqual([]);
    await expect(fileDiff(repo, "pipe")).rejects.toBeInstanceOf(NotFoundError);
  });
});
