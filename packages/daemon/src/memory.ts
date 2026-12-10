import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { MemoryFile, MemoryKind } from "@jidoka/shared";
import { ValidationError } from "./runtime/engines.js";
import { errorCode, logEvent } from "./log.js";

/** Each file is injected into every agent's context, so it stays small and curated. */
export const MEMORY_LIMIT_BYTES = 8 * 1024;
export const MEMORY_APPEND_MAX_BYTES = 1024;

const FILE_NAMES: Record<MemoryKind, string> = { MEMORY: "MEMORY.md", USER: "USER.md" };
const SEED: Record<MemoryKind, string> = {
  MEMORY: "# Shared Memory\n\nFacts every Jidoka agent should know (environment, conventions, lessons).\n",
  USER: "# User Profile\n\nWho the user is and how they like to work.\n",
};

export function parseMemoryKind(value: unknown): MemoryKind {
  if (typeof value === "string") {
    const upper = value.trim().toUpperCase().replace(/\.MD$/, "");
    if (upper === "MEMORY" || upper === "USER") return upper;
  }
  throw new ValidationError("memory kind must be MEMORY or USER");
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Validates a full replacement written from the UI or API. */
export function validateMemoryContent(content: unknown): string {
  if (typeof content !== "string") throw new ValidationError("content must be a string");
  if (content.includes("\0")) throw new ValidationError("content must not contain NUL bytes");
  const bytes = byteLength(content);
  if (bytes > MEMORY_LIMIT_BYTES) {
    throw new ValidationError(`content is ${bytes} bytes; the limit is ${MEMORY_LIMIT_BYTES}`);
  }
  return content;
}

// C0 controls except tab and newline, plus DEL; newlines are folded separately.
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** One bullet per append; newlines are folded so an entry cannot forge headings or extra bullets. */
export function normalizeMemoryEntry(text: unknown): string {
  if (typeof text !== "string") throw new ValidationError("text must be a string");
  const entry = text
    .replace(CONTROL_CHARS, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
  if (!entry) throw new ValidationError("text must not be empty");
  if (byteLength(entry) > MEMORY_APPEND_MAX_BYTES) {
    throw new ValidationError(`an entry is limited to ${MEMORY_APPEND_MAX_BYTES} bytes`);
  }
  return entry;
}

/** Returns the content with the entry appended, or throws when the file would exceed its cap. */
export function appendMemoryEntry(current: string, entry: string): string {
  const base = current.length === 0 || current.endsWith("\n") ? current : `${current}\n`;
  const next = `${base}- ${entry}\n`;
  const bytes = byteLength(next);
  if (bytes > MEMORY_LIMIT_BYTES) {
    throw new ValidationError(
      `memory is full (${bytes} > ${MEMORY_LIMIT_BYTES} bytes); consolidate or remove entries first`
    );
  }
  return next;
}

/** Cuts text to at most maxBytes without splitting a UTF-8 sequence. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  // Back off continuation bytes (10xxxxxx) so the cut lands on a character boundary.
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

export class MemoryStore {
  // Writes per file are serialized so concurrent appends from several agents never lose an entry.
  private chains: Record<MemoryKind, Promise<unknown>> = { MEMORY: Promise.resolve(), USER: Promise.resolve() };

  constructor(readonly dir: string) {}

  pathFor(kind: MemoryKind): string {
    return path.join(this.dir, FILE_NAMES[kind]);
  }

  private async readRaw(kind: MemoryKind): Promise<string> {
    try {
      return await fs.readFile(this.pathFor(kind), "utf8");
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
      await this.writeAtomic(kind, SEED[kind]);
      return SEED[kind];
    }
  }

  async read(kind: MemoryKind): Promise<MemoryFile> {
    const content = await this.readRaw(kind);
    return {
      kind,
      path: this.pathFor(kind),
      content,
      bytes: byteLength(content),
      limitBytes: MEMORY_LIMIT_BYTES,
    };
  }

  /** Content as injected into agents: hand edits via edit-path can exceed the cap, so it is enforced here too. */
  async readForInjection(kind: MemoryKind): Promise<string> {
    const content = await this.readRaw(kind);
    if (byteLength(content) <= MEMORY_LIMIT_BYTES) return content;
    logEvent("warn", "memory", "memory_over_limit_truncated", {
      kind,
      bytes: byteLength(content),
      limit: MEMORY_LIMIT_BYTES,
    });
    return truncateUtf8(content, MEMORY_LIMIT_BYTES);
  }

  async write(kind: MemoryKind, content: unknown): Promise<MemoryFile> {
    const valid = validateMemoryContent(content);
    return await this.serialize(kind, async () => {
      await this.writeAtomic(kind, valid);
      logEvent("info", "memory", "memory_written", { kind, bytes: byteLength(valid) });
      return this.read(kind);
    });
  }

  async append(kind: MemoryKind, text: unknown, source?: string): Promise<MemoryFile> {
    const entry = normalizeMemoryEntry(text);
    return await this.serialize(kind, async () => {
      const next = appendMemoryEntry(await this.readRaw(kind), entry);
      await this.writeAtomic(kind, next);
      logEvent("info", "memory", "memory_appended", { kind, bytes: byteLength(next), source: source ?? null });
      return this.read(kind);
    });
  }

  private serialize<T>(kind: MemoryKind, fn: () => Promise<T>): Promise<T> {
    const run = this.chains[kind].then(fn);
    // The chain only orders writes; each caller still sees its own failure.
    this.chains[kind] = Promise.allSettled([run]);
    return run;
  }

  private async writeAtomic(kind: MemoryKind, content: string): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const file = this.pathFor(kind);
    // Unique per write: a first-read seed may run beside a queued write to the same file.
    const tmp = `${file}.tmp.${process.pid}.${crypto.randomUUID()}`;
    await fs.writeFile(tmp, content, "utf8");
    await fs.rename(tmp, file);
  }
}
