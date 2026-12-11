import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TRANSCRIPT_MAX_BYTES,
  TRANSCRIPT_MAX_FILES,
  TranscriptStore,
  capTranscript,
  chatTranscriptText,
  cleanScrollback,
  parseSearchLimit,
  searchDocuments,
  stripAnsi,
  tokenizeQuery,
  validateSearchQuery,
  type TranscriptDoc,
} from "../src/transcripts.js";
import { ValidationError } from "../src/runtime/engines.js";

describe("transcript cleaning", () => {
  it("strips CSI, OSC, DCS and stray control characters", () => {
    const raw = "\u001b[1;31mred\u001b[0m \u001b]0;title\u0007ok\u001b]8;;http://x\u001b\\link\u001b[?25h\r\nnext\u0000\u001bPq#0\u001b\\ end\u001b=";
    expect(stripAnsi(raw)).toBe("red oklink\nnext end");
  });

  it("caps at the byte limit, keeps the newest text and starts at a line", () => {
    const text = Array.from({ length: 50_000 }, (_, i) => `line ${i} é`).join("\n");
    const capped = capTranscript(text, 1000);
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(1000);
    expect(capped.endsWith("line 49999 é")).toBe(true);
    expect(capped.startsWith("line ")).toBe(true);
    expect(capTranscript("short", 1000)).toBe("short");
  });

  it("trims trailing blank scrollback", () => {
    expect(cleanScrollback("$ ls   \nfile\n\n\n\n\n\n")).toBe("$ ls\nfile");
  });

  it("renders chat messages with role and tool names", () => {
    const text = chatTranscriptText([
      { id: "1", role: "user", content: "hi", timestamp: 0 },
      { id: "2", role: "tool", toolName: "Bash", content: "Tool call: Bash", timestamp: 0 },
    ]);
    expect(text).toBe("[1970-01-01T00:00:00.000Z] user: hi\n\n[1970-01-01T00:00:00.000Z] tool Bash: Tool call: Bash");
  });
});

describe("search", () => {
  const doc = (id: string, text: string, updatedAt = 0): TranscriptDoc => ({
    workspaceId: id,
    name: id,
    source: "tmux",
    live: false,
    updatedAt,
    text,
  });

  it("validates queries and limits", () => {
    expect(tokenizeQuery("Deploy the API, deploy!")).toEqual(["deploy", "the", "api"]);
    expect(() => validateSearchQuery("")).toThrow(ValidationError);
    expect(() => validateSearchQuery("!!!")).toThrow(/searchable/);
    expect(() => validateSearchQuery("x".repeat(300))).toThrow(/limited/);
    expect(parseSearchLimit(undefined)).toBe(10);
    expect(parseSearchLimit("5")).toBe(5);
    expect(() => parseSearchLimit("0")).toThrow(ValidationError);
    expect(() => parseSearchLimit("1000")).toThrow(ValidationError);
  });

  it("ranks by distinct tokens, then phrase, then frequency, then recency", () => {
    const docs = [
      doc("one-token", "kubernetes kubernetes kubernetes kubernetes"),
      doc("both-scattered", "rollout happened; later kubernetes"),
      doc("phrase", "the kubernetes rollout failed"),
      doc("none", "nothing relevant"),
      doc("phrase-newer", "kubernetes rollout again", 10),
    ];
    const hits = searchDocuments(docs, "Kubernetes rollout", 10);
    expect(hits.map((h) => h.workspaceId)).toEqual(["phrase-newer", "phrase", "both-scattered", "one-token"]);
    expect(searchDocuments(docs, "kubernetes", 2)).toHaveLength(2);
  });

  it("builds non-overlapping snippets around matches with ellipses", () => {
    const text = `${"a ".repeat(200)}needle here ${"b ".repeat(200)}other thing ${"c ".repeat(200)}`;
    const [hit] = searchDocuments([doc("d", text)], "needle other", 5);
    expect(hit.snippets).toHaveLength(2);
    expect(hit.snippets[0]).toMatch(/^….*needle here.*…$/);
    expect(hit.snippets[1]).toContain("other thing");
  });
});

describe("TranscriptStore", () => {
  let dir: string;
  let store: TranscriptStore;

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-tr-"));
    store = new TranscriptStore(path.join(dir, "transcripts"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("saves capped, ANSI-free text with a header and loads it back", async () => {
    const file = await store.save(
      { id: "ws-1", name: "alpha" },
      "tmux",
      `\u001b[32m${"x".repeat(TRANSCRIPT_MAX_BYTES)}\u001b[0m\nlast line`
    );
    expect(file).not.toBeNull();
    expect((await fs.stat(file!)).mode & 0o777).toBe(0o600);
    const [loaded] = await store.loadDocs();
    expect(loaded).toMatchObject({ workspaceId: "ws-1", name: "alpha", source: "tmux", live: false });
    expect(loaded.text).not.toContain("\u001b");
    expect(Buffer.byteLength(loaded.text)).toBeLessThanOrEqual(TRANSCRIPT_MAX_BYTES + 1);
    expect(loaded.text.trimEnd().endsWith("last line")).toBe(true);
  });

  it("skips empty transcripts and rejects unsafe ids", async () => {
    expect(await store.save({ id: "ws-2", name: "n" }, "tmux", "\n\n  \n")).toBeNull();
    await expect(store.save({ id: "../evil", name: "n" }, "chat", "text")).rejects.toThrow(/Unsafe/);
    expect(await store.loadDocs()).toEqual([]);
  });

  it("uses the file name as the id and tolerates files without a header", async () => {
    await fs.mkdir(store.dir, { recursive: true });
    await fs.writeFile(path.join(store.dir, "ws-raw.txt"), "plain text");
    await fs.writeFile(path.join(store.dir, "ignored.log"), "x");
    const docs = await store.loadDocs();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ workspaceId: "ws-raw", text: "plain text" });
  });

  it("prunes the oldest files beyond the limit", async () => {
    await fs.mkdir(store.dir, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    for (let i = 0; i < TRANSCRIPT_MAX_FILES; i++) {
      const f = path.join(store.dir, `ws-${i}.txt`);
      await fs.writeFile(f, "x");
      await fs.utimes(f, old, old);
    }
    await store.save({ id: "ws-new", name: "n" }, "chat", "fresh");
    const entries = await fs.readdir(store.dir);
    expect(entries).toHaveLength(TRANSCRIPT_MAX_FILES);
    expect(entries).toContain("ws-new.txt");
  });

  it("tolerates concurrent saves and prunes over the same files", async () => {
    await fs.mkdir(store.dir, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    for (let i = 0; i < TRANSCRIPT_MAX_FILES; i++) {
      const f = path.join(store.dir, `ws-${i}.txt`);
      await fs.writeFile(f, "x");
      await fs.utimes(f, old, old);
    }
    await Promise.all(
      Array.from({ length: 5 }, (_, i) => store.save({ id: `ws-new-${i}`, name: "n" }, "chat", `fresh ${i}`))
    );
    await Promise.all([store.prune(), store.prune()]);
    const entries = await fs.readdir(store.dir);
    expect(entries).toHaveLength(TRANSCRIPT_MAX_FILES);
    expect(entries.filter((e) => e.startsWith("ws-new-"))).toHaveLength(5);
  });

  it("skips files that vanish while pruning", async () => {
    await fs.mkdir(store.dir, { recursive: true });
    for (let i = 0; i <= TRANSCRIPT_MAX_FILES; i++) await fs.writeFile(path.join(store.dir, `ws-${i}.txt`), "x");
    const realUnlink = fs.unlink.bind(fs);
    vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
      await realUnlink(file);
      return realUnlink(file);
    });
    await expect(store.prune()).resolves.toBeUndefined();
    expect(await fs.readdir(store.dir)).toHaveLength(TRANSCRIPT_MAX_FILES);
  });
});
