import fs from "node:fs/promises";
import path from "node:path";
import type { ChatMessage, TranscriptSearchHit, Workspace } from "@jidoka/shared";
import { ValidationError } from "./runtime/engines.js";
import { truncateUtf8 } from "./memory.js";
import { errorCode, errorMessage, logEvent } from "./log.js";

export const TRANSCRIPT_MAX_BYTES = 256 * 1024;
/** Oldest transcripts beyond this are pruned so the directory (and every search) stays bounded. */
export const TRANSCRIPT_MAX_FILES = 300;
export const SEARCH_MAX_QUERY_CHARS = 256;
export const SEARCH_MAX_RESULTS = 50;
const SEARCH_MAX_TOKENS = 16;
const SNIPPET_RADIUS = 80;
const MAX_SNIPPETS = 3;
// Counting stops here per token so a log full of one word cannot dominate the ranking.
const MAX_COUNTED_OCCURRENCES = 50;

const FILE_PATTERN = /^([A-Za-z0-9_-]{1,64})\.txt$/;
const HEADER_PREFIX = "# jidoka-transcript ";

// CSI (incl. private modes), OSC (BEL or ST terminated), DCS/PM/APC strings, and two-byte ESC sequences (Fp/Fe, e.g. ESC = or ESC 7).
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex -- matching escape sequences is the point
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[PX^_][^\u001b]*\u001b\\|\u001b[0-?@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex -- remaining C0/C1 controls except tab and newline
const CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "").replace(/\r\n?/g, "\n").replace(CONTROL_PATTERN, "");
}

/** Keeps the newest maxBytes, starting at a line boundary when one is close. */
export function capTranscript(text: string, maxBytes = TRANSCRIPT_MAX_BYTES): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  // Skip UTF-8 continuation bytes so the cut never splits a character.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  const tail = buf.subarray(start).toString("utf8");
  const nl = tail.indexOf("\n");
  return nl >= 0 && nl < 1024 ? tail.slice(nl + 1) : tail;
}

/** tmux scrollback ends in a screenful of blank lines; they carry nothing searchable. */
export function cleanScrollback(raw: string): string {
  return capTranscript(
    stripAnsi(raw)
      .split("\n")
      .map((l) => l.trimEnd())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

export function chatTranscriptText(messages: ChatMessage[]): string {
  return messages
    .map((m) => {
      const who = m.role === "tool" ? `tool ${m.toolName ?? ""}`.trim() : m.role;
      return `[${new Date(m.timestamp).toISOString()}] ${who}: ${m.content}`;
    })
    .join("\n\n");
}

export interface TranscriptDoc {
  workspaceId: string;
  name: string;
  source: "chat" | "tmux";
  live: boolean;
  updatedAt: number;
  text: string;
}

interface Header {
  workspaceId: string;
  name: string;
  source: "chat" | "tmux";
  savedAt: number;
}

function parseHeader(line: string): Header | null {
  if (!line.startsWith(HEADER_PREFIX)) return null;
  try {
    const h = JSON.parse(line.slice(HEADER_PREFIX.length)) as Partial<Header>;
    if (typeof h.workspaceId !== "string" || typeof h.name !== "string") return null;
    return {
      workspaceId: h.workspaceId,
      name: h.name,
      source: h.source === "chat" ? "chat" : "tmux",
      savedAt: typeof h.savedAt === "number" ? h.savedAt : 0,
    };
  } catch (err) {
    logEvent("debug", "transcripts", "header_unparseable", { error: errorMessage(err) });
    return null;
  }
}

/** Persists transcripts as `<dir>/<workspaceId>.txt` (JSON header line, then plain text). */
export class TranscriptStore {
  constructor(readonly dir: string) {}

  fileFor(workspaceId: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspaceId)) {
      throw new ValidationError(`Unsafe workspace id for transcript: ${workspaceId}`);
    }
    return path.join(this.dir, `${workspaceId}.txt`);
  }

  async save(ws: Pick<Workspace, "id" | "name">, source: "chat" | "tmux", text: string): Promise<string | null> {
    const body = source === "tmux" ? cleanScrollback(text) : capTranscript(stripAnsi(text));
    if (!body.trim()) return null;
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const header: Header = { workspaceId: ws.id, name: ws.name, source, savedAt: Date.now() };
    const file = this.fileFor(ws.id);
    const tmp = `${file}.tmp.${process.pid}`;
    await fs.writeFile(tmp, `${HEADER_PREFIX}${JSON.stringify(header)}\n${body}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, file);
    await this.prune();
    return file;
  }

  /** Drops the oldest files beyond TRANSCRIPT_MAX_FILES. */
  private async prune(): Promise<void> {
    const entries = (await fs.readdir(this.dir)).filter((e) => FILE_PATTERN.test(e));
    if (entries.length <= TRANSCRIPT_MAX_FILES) return;
    const stats = await Promise.all(
      entries.map(async (e) => ({ e, mtime: (await fs.stat(path.join(this.dir, e))).mtimeMs }))
    );
    stats.sort((a, b) => a.mtime - b.mtime);
    for (const { e } of stats.slice(0, stats.length - TRANSCRIPT_MAX_FILES)) {
      await fs.unlink(path.join(this.dir, e));
    }
    logEvent("info", "transcripts", "transcripts_pruned", { removed: stats.length - TRANSCRIPT_MAX_FILES });
  }

  async loadDocs(): Promise<TranscriptDoc[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.dir);
    } catch (err) {
      if (errorCode(err) === "ENOENT") return [];
      throw err;
    }
    const docs: TranscriptDoc[] = [];
    for (const entry of entries) {
      const match = FILE_PATTERN.exec(entry);
      if (!match) continue;
      const file = path.join(this.dir, entry);
      let raw: string;
      try {
        const stat = await fs.stat(file);
        // Files are written capped; anything larger was put there by hand and is read only partially.
        raw = truncateUtf8(await fs.readFile(file, "utf8"), TRANSCRIPT_MAX_BYTES + 4096);
        const nl = raw.indexOf("\n");
        const header = parseHeader(nl >= 0 ? raw.slice(0, nl) : raw);
        docs.push({
          // The validated file name is authoritative; the header is only descriptive.
          workspaceId: match[1],
          name: header?.name ?? match[1],
          source: header?.source ?? "tmux",
          live: false,
          updatedAt: header?.savedAt || Math.round(stat.mtimeMs),
          text: header ? raw.slice(nl + 1) : raw,
        });
      } catch (err) {
        // A file deleted mid-scan (prune, concurrent kill) is not an error for search.
        if (errorCode(err) === "ENOENT") continue;
        throw err;
      }
    }
    return docs;
  }
}

export function tokenizeQuery(query: string): string[] {
  const tokens = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(tokens)].slice(0, SEARCH_MAX_TOKENS);
}

export function validateSearchQuery(query: unknown): string {
  if (typeof query !== "string" || !query.trim()) throw new ValidationError("query must be a non-empty string");
  if (query.length > SEARCH_MAX_QUERY_CHARS) {
    throw new ValidationError(`query is limited to ${SEARCH_MAX_QUERY_CHARS} characters`);
  }
  if (tokenizeQuery(query).length === 0) throw new ValidationError("query has no searchable words");
  return query.trim();
}

export function parseSearchLimit(value: unknown, fallback = 10): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > SEARCH_MAX_RESULTS) {
    throw new ValidationError(`n must be an integer 1-${SEARCH_MAX_RESULTS}`);
  }
  return n;
}

function countOccurrences(haystack: string, needle: string): { count: number; first: number } {
  let count = 0;
  let first = -1;
  let idx = haystack.indexOf(needle);
  while (idx >= 0 && count < MAX_COUNTED_OCCURRENCES) {
    if (first < 0) first = idx;
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return { count, first };
}

function snippetAt(text: string, index: number, length: number): string {
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(text.length, index + length + SNIPPET_RADIUS);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

/**
 * Case-insensitive token search. Rank: distinct query tokens matched dominates, then an exact
 * phrase bonus, then log-damped occurrence counts; newer transcripts win ties.
 */
export function searchDocuments(docs: TranscriptDoc[], query: string, limit: number): TranscriptSearchHit[] {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];
  const phrase = query.trim().toLowerCase().replace(/\s+/g, " ");

  const hits: TranscriptSearchHit[] = [];
  for (const doc of docs) {
    const lower = doc.text.toLowerCase();
    let distinct = 0;
    let weight = 0;
    const positions: Array<{ index: number; length: number }> = [];
    for (const token of tokens) {
      const { count, first } = countOccurrences(lower, token);
      if (count === 0) continue;
      distinct++;
      weight += Math.log1p(count);
      positions.push({ index: first, length: token.length });
    }
    if (distinct === 0) continue;

    const phraseIndex = tokens.length > 1 ? lower.indexOf(phrase) : -1;
    const score = distinct * 10 + (phraseIndex >= 0 ? 5 : 0) + weight;

    const ordered = phraseIndex >= 0 ? [{ index: phraseIndex, length: phrase.length }, ...positions] : positions;
    const snippets: string[] = [];
    const covered: Array<[number, number]> = [];
    for (const pos of ordered) {
      if (snippets.length >= MAX_SNIPPETS) break;
      if (covered.some(([a, b]) => pos.index >= a && pos.index <= b)) continue;
      // Snippets come from the original text: lowercasing keeps indexes for the scripts we tokenize.
      snippets.push(snippetAt(doc.text, pos.index, pos.length));
      covered.push([pos.index - SNIPPET_RADIUS, pos.index + pos.length + SNIPPET_RADIUS]);
    }

    hits.push({
      workspaceId: doc.workspaceId,
      name: doc.name,
      source: doc.source,
      live: doc.live,
      updatedAt: doc.updatedAt,
      score: Math.round(score * 100) / 100,
      snippets,
    });
  }

  hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  return hits.slice(0, limit);
}
