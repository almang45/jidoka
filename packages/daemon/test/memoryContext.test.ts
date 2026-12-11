import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MEMORY_APPEND_MAX_BYTES,
  MEMORY_LIMIT_BYTES,
  MemoryStore,
  appendMemoryEntry,
  normalizeMemoryEntry,
  parseMemoryKind,
  truncateUtf8,
} from "../src/memory.js";
import {
  MEMBER_MEMORY_INJECT_BYTES,
  ContextFiles,
  MAX_CONTEXT_BYTES,
  assembleAgentContext,
  contextPointer,
  prependContext,
  withContextFile,
} from "../src/agentContext.js";
import { ValidationError } from "../src/runtime/engines.js";

describe("memory helpers", () => {
  it("parses memory kinds case-insensitively", () => {
    expect(parseMemoryKind("memory")).toBe("MEMORY");
    expect(parseMemoryKind("USER.md")).toBe("USER");
    expect(() => parseMemoryKind("../etc")).toThrow(ValidationError);
    expect(() => parseMemoryKind(3)).toThrow(ValidationError);
  });

  it("folds an entry onto one line and strips control characters", () => {
    expect(normalizeMemoryEntry("  a\n\n# heading\u0007 \n- b ")).toBe("a # heading - b");
    expect(() => normalizeMemoryEntry("  \n ")).toThrow(/empty/);
    expect(() => normalizeMemoryEntry("x".repeat(MEMORY_APPEND_MAX_BYTES + 1))).toThrow(/limited/);
  });

  it("appends bullets and refuses to exceed the cap", () => {
    expect(appendMemoryEntry("# T", "fact")).toBe("# T\n- fact\n");
    const nearlyFull = "x".repeat(MEMORY_LIMIT_BYTES - 5);
    expect(() => appendMemoryEntry(nearlyFull, "too long")).toThrow(/memory is full/);
  });

  it("truncates on UTF-8 character boundaries", () => {
    expect(truncateUtf8("aé", 2)).toBe("a");
    expect(truncateUtf8("abc", 10)).toBe("abc");
  });
});

describe("MemoryStore", () => {
  let dir: string;
  let store: MemoryStore;

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-mem-"));
    store = new MemoryStore(dir);
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("seeds both files on first read", async () => {
    const mem = await store.read("MEMORY");
    expect(mem.content).toContain("# Shared Memory");
    expect(mem.limitBytes).toBe(MEMORY_LIMIT_BYTES);
    expect(await fs.readFile(path.join(dir, "USER.md"), "utf8").catch(() => null)).toBeNull();
    expect((await store.read("USER")).content).toContain("# User Profile");
  });

  it("enforces the cap on write and keeps the old content", async () => {
    await store.write("USER", "# U\n- likes tea\n");
    await expect(store.write("USER", "x".repeat(MEMORY_LIMIT_BYTES + 1))).rejects.toThrow(/limit/);
    await expect(store.write("USER", 42)).rejects.toThrow(/string/);
    expect((await store.read("USER")).content).toBe("# U\n- likes tea\n");
  });

  it("serializes concurrent appends without losing entries", async () => {
    await store.write("MEMORY", "# M\n");
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.append("MEMORY", `fact ${i}`)));
    const lines = (await store.read("MEMORY")).content.split("\n").filter((l) => l.startsWith("- "));
    expect(lines).toHaveLength(20);
  });

  it("never lets a first-read seed overwrite a concurrent write or append", async () => {
    const [, written] = await Promise.all([store.read("USER"), store.write("USER", "# U\n- written\n")]);
    expect(written.content).toBe("# U\n- written\n");
    expect((await store.read("USER")).content).toBe("# U\n- written\n");

    await Promise.all([store.read("MEMORY"), store.append("MEMORY", "kept"), store.read("MEMORY")]);
    const content = (await store.read("MEMORY")).content;
    expect(content).toContain("# Shared Memory");
    expect(content).toContain("- kept");
  });

  it("keeps a file created by hand between the missing read and the seed", async () => {
    const real = fs.writeFile.bind(fs);
    const spy = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (file, data, opts) => {
      await real(store.pathFor("USER"), "# Hand made\n");
      return real(file, data, opts);
    });
    expect((await store.read("USER")).content).toBe("# Hand made\n");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("truncates hand-edited oversize files for injection only", async () => {
    await fs.writeFile(store.pathFor("MEMORY"), "y".repeat(MEMORY_LIMIT_BYTES * 2));
    expect(Buffer.byteLength(await store.readForInjection("MEMORY"))).toBe(MEMORY_LIMIT_BYTES);
    expect((await store.read("MEMORY")).bytes).toBe(MEMORY_LIMIT_BYTES * 2);
    await expect(store.append("MEMORY", "more")).rejects.toThrow(/memory is full/);
  });
});

describe("agent context assembly", () => {
  const base = {
    workspace: { id: "ws-1", name: "alpha" },
    sharedMemory: "# Shared\n- repo uses pnpm",
    userProfile: "# User\n- prefers Go",
  };
  const member = {
    name: "Rina",
    role: "Reviewer",
    personality: { verbosity: 2, formality: 3, warmth: 4, directness: 5, humor: 1 },
    skills: ["security-review"],
  };

  it("orders identity, role, skills, team member, memory and user profile", () => {
    const ctx = assembleAgentContext({
      ...base,
      template: { name: "Reviewer", body: "Review carefully.", skills: ["code-review", "security-review"] },
      member,
      memberMemory: "- learned X",
    });
    const order = [
      'workspace "alpha", id "ws-1"',
      "jidoka memory append MEMORY",
      "## Role: Reviewer\n\nReview carefully.",
      "Skills relevant to this role: code-review, security-review.",
      "You are team member Rina. Role: Reviewer.",
      "<member-memory>\n- learned X\n</member-memory>",
      "<shared-memory>\n# Shared\n- repo uses pnpm\n</shared-memory>",
      "<user-profile>\n# User\n- prefers Go\n</user-profile>",
    ].map((needle) => ctx.indexOf(needle));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("omits empty sections", () => {
    const ctx = assembleAgentContext({ ...base, sharedMemory: "  ", userProfile: "" });
    expect(ctx).not.toContain("<shared-memory>");
    expect(ctx).not.toContain("<user-profile>");
    expect(ctx).not.toContain("## Role");
    expect(ctx).not.toContain("Skills relevant");
  });

  it("caps team member memory, memory files and the whole context", () => {
    const ctx = assembleAgentContext({
      ...base,
      sharedMemory: "m".repeat(MEMORY_LIMIT_BYTES * 3),
      member,
      memberMemory: "c".repeat(MEMBER_MEMORY_INJECT_BYTES * 3),
      template: { name: "Big", body: "b".repeat(64 * 1024), skills: [] },
    });
    expect(ctx).not.toContain("c".repeat(MEMBER_MEMORY_INJECT_BYTES + 1));
    expect(Buffer.byteLength(ctx)).toBeLessThanOrEqual(MAX_CONTEXT_BYTES);
  });

  it("wraps only Claude commands with the context file", () => {
    expect(withContextFile("agy", ["agy"], "/c.md")).toEqual(["agy"]);
    const wrapped = withContextFile("claude:work", ["env", "CLAUDE_CONFIG_DIR=/x", "claude"], "/c.md");
    expect(wrapped.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(wrapped.slice(3)).toEqual(["jidoka-context", "/c.md", "env", "CLAUDE_CONFIG_DIR=/x", "claude"]);
    expect(contextPointer("/c.md")).not.toContain("\n");
    expect(prependContext("CTX", "do it")).toBe("CTX\n\n---\n\ndo it");
  });

  it("writes context files owner-only and validates ids", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jidoka-ctx-"));
    try {
      const files = new ContextFiles(dir);
      const file = await files.write("ws-abc", "hello");
      expect(await fs.readFile(file, "utf8")).toBe("hello");
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      await files.remove("ws-abc");
      await files.remove("ws-abc");
      expect(() => files.pathFor("../x")).toThrow(/Unsafe/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
