import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { errorCode, errorMessage, logEvent } from "./log.js";

async function lstatOrNull(p: string): Promise<Stats | null> {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return null;
    throw err;
  }
}

async function linksTo(link: string, dir: string): Promise<boolean> {
  try {
    return (await fs.realpath(link)) === (await fs.realpath(dir));
  } catch (err) {
    // A dangling link points nowhere we own.
    if (errorCode(err) === "ENOENT") return false;
    throw err;
  }
}

/**
 * Moves the 0.2 data dir to its nakhoda path and leaves a symlink behind, because sessions started by 0.2
 * keep running and their Claude hooks call `<old data dir>/bin/jidoka`. Returns the old dir when it has been
 * adopted, now or on an earlier start, so its stored paths keep being repointed until that sticks.
 * Never merges: when both dirs exist the old one is left alone and logged.
 */
export async function adoptLegacyDataDir(legacyDir: string | null, dataDir: string): Promise<string | null> {
  if (!legacyDir || legacyDir === dataDir) return null;
  const legacy = await lstatOrNull(legacyDir);
  if (legacy?.isSymbolicLink()) return (await linksTo(legacyDir, dataDir)) ? legacyDir : null;
  if (!legacy?.isDirectory()) return null;

  if (await lstatOrNull(dataDir)) {
    logEvent("warn", "store", "legacy_data_dir_ignored", {
      legacyDir,
      dataDir,
      reason: "both exist; nothing was moved. Merge or delete the old dir by hand",
    });
    return null;
  }

  await fs.mkdir(path.dirname(dataDir), { recursive: true });
  await fs.rename(legacyDir, dataDir);
  try {
    // Relative when they share a parent (the usual case), so the link survives a moved home dir.
    const target = path.dirname(legacyDir) === path.dirname(dataDir) ? path.basename(dataDir) : dataDir;
    await fs.symlink(target, legacyDir);
  } catch (err) {
    // The move itself succeeded; only 0.2 sessions still running lose their hooks.
    logEvent("warn", "store", "legacy_data_dir_link_failed", { legacyDir, error: errorMessage(err) });
  }
  logEvent("warn", "store", "legacy_data_dir_moved", { from: legacyDir, to: dataDir });
  return legacyDir;
}

/** Rewrites absolute paths under the old data dir (crew memory files and the like) to the new one. */
export function rewriteLegacyPaths<T>(value: T, legacyDir: string, dataDir: string): { value: T; rewritten: number } {
  const prefix = legacyDir + path.sep;
  let rewritten = 0;
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (node !== legacyDir && !node.startsWith(prefix)) return node;
      rewritten++;
      return dataDir + node.slice(legacyDir.length);
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(node)) out[key] = walk(child);
      return out;
    }
    return node;
  };
  return { value: walk(value) as T, rewritten };
}
