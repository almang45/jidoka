import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { errorCode } from "./log.js";

export interface BoundedRead {
  text: string;
  /** Size on disk, which may exceed the bytes actually read. */
  size: number;
  mtimeMs: number;
}

/**
 * Reads at most maxBytes of a regular file through one handle, so the type/size check and the read
 * cannot race a swap of the path. O_NOFOLLOW refuses symlinks; O_NONBLOCK keeps a FIFO from hanging
 * the open. Returns null when the path is missing or not a regular file.
 */
export async function readRegularFile(file: string, maxBytes: number): Promise<BoundedRead | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    const code = errorCode(err);
    // ELOOP: the path is a symlink, which these data directories never legitimately contain.
    if (code === "ENOENT" || code === "ELOOP") return null;
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const length = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    return { text: buf.subarray(0, bytesRead).toString("utf8"), size: stat.size, mtimeMs: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}
