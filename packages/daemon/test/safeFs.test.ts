import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readRegularFile } from "../src/safeFs.js";

describe("readRegularFile", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-safefs-"));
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
