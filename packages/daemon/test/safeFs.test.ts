import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readRegularFile, writeFileAtomic } from "../src/safeFs.js";

describe("readRegularFile", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-safefs-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reads at most maxBytes and reports the real size", async () => {
    const file = path.join(dir, "a.txt");
    await fs.writeFile(file, "hello world");
    expect(await readRegularFile(file, 5)).toMatchObject({ text: "hello", size: 11 });
    expect((await readRegularFile(file, 100))?.text).toBe("hello world");
  });

  it("returns null for missing files, directories and symlinks", async () => {
    const target = path.join(dir, "target.txt");
    await fs.writeFile(target, "secret");
    await fs.symlink(target, path.join(dir, "link.txt"));
    await fs.mkdir(path.join(dir, "sub"));
    expect(await readRegularFile(path.join(dir, "missing.txt"), 10)).toBeNull();
    expect(await readRegularFile(path.join(dir, "sub"), 10)).toBeNull();
    expect(await readRegularFile(path.join(dir, "link.txt"), 10)).toBeNull();
  });
});

describe("writeFileAtomic", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-atomic-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("survives concurrent writers to the same file and leaves no temp files", async () => {
    const file = path.join(dir, "state.json");
    const contents = Array.from({ length: 25 }, (_, i) => `content ${i}`);
    await Promise.all(contents.map((c) => writeFileAtomic(file, c)));
    expect(contents).toContain(await fs.readFile(file, "utf8"));
    expect(await fs.readdir(dir)).toEqual(["state.json"]);
  });

  it("applies the requested mode", async () => {
    const file = path.join(dir, "ctx.md");
    await writeFileAtomic(file, "secret", { mode: 0o600 });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it("removes its temp file when the rename fails", async () => {
    // Renaming a file over a non-empty directory fails, after the temp file was written.
    const target = path.join(dir, "busy");
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "keep"), "x");
    await expect(writeFileAtomic(target, "data")).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual(["busy"]);
  });
});
