import type { MemoryFile, RoleTemplate, TranscriptSearchHit } from "@nakhoda/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseLimitArg, runKnowledgeCommand } from "../src/knowledge.js";

type Call = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

const reviewer: RoleTemplate = {
  slug: "reviewer",
  name: "Reviewer",
  description: "Careful code reviewer",
  engine: "claude",
  skills: ["code-review"],
  personality: { directness: 5 },
  body: "Review carefully.",
  updatedAt: 0,
};

const memFile: MemoryFile = {
  kind: "MEMORY",
  path: "/data/memory/MEMORY.md",
  content: "- deploys go through CI",
  bytes: 24,
  limitBytes: 8192,
};

let out: string[];
let err: string[];

beforeEach(() => {
  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((line?: string) => void out.push(line ?? ""));
  vi.spyOn(console, "error").mockImplementation((line?: string) => void err.push(line ?? ""));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runKnowledgeCommand", () => {
  it("returns false for other commands without calling the daemon", async () => {
    const call = vi.fn<Call>();
    await expect(runKnowledgeCommand(["list"], call)).resolves.toBe(false);
    expect(call).not.toHaveBeenCalled();
  });

  describe("template", () => {
    it("lists templates, with skills when present", async () => {
      const plain = { ...reviewer, slug: "plain", skills: [] };
      const call = vi.fn<Call>().mockResolvedValue([reviewer, plain]);
      await expect(runKnowledgeCommand(["template"], call)).resolves.toBe(true);
      expect(call).toHaveBeenCalledWith("template.list");
      expect(out[0]).toMatch(/^reviewer +claude +Reviewer — Careful code reviewer · skills: code-review$/);
      expect(out[1]).not.toContain("skills");
    });

    it("says when there are no templates", async () => {
      await runKnowledgeCommand(["templates", "ls"], vi.fn<Call>().mockResolvedValue([]));
      expect(out).toEqual(["No templates."]);
    });

    it("shows one template with its details", async () => {
      const call = vi.fn<Call>().mockResolvedValue(reviewer);
      await runKnowledgeCommand(["template", "show", "reviewer"], call);
      expect(call).toHaveBeenCalledWith("template.show", { slug: "reviewer" });
      expect(out).toEqual([
        "Reviewer (reviewer) [claude]",
        "Careful code reviewer",
        "skills: code-review",
        "personality: directness=5",
        "\nReview carefully.",
      ]);
    });

    it("shows a template without optional details", async () => {
      const bare = { ...reviewer, description: "", skills: [], personality: undefined };
      await runKnowledgeCommand(["template", "show", "reviewer"], vi.fn<Call>().mockResolvedValue(bare));
      expect(out).toEqual(["Reviewer (reviewer) [claude]", "\nReview carefully."]);
    });

    it("rejects a missing slug and unknown subcommands", async () => {
      const call = vi.fn<Call>();
      await expect(runKnowledgeCommand(["template", "show"], call)).rejects.toThrow("template show <slug>");
      await expect(runKnowledgeCommand(["template", "nope"], call)).rejects.toThrow("template list | show");
      expect(call).not.toHaveBeenCalled();
    });
  });

  describe("memory", () => {
    it("shows MEMORY by default, with its size on stderr", async () => {
      const call = vi.fn<Call>().mockResolvedValue(memFile);
      await runKnowledgeCommand(["memory"], call);
      expect(call).toHaveBeenCalledWith("memory.show", { kind: "MEMORY" });
      expect(out).toEqual(["- deploys go through CI"]);
      expect(err).toEqual(["(/data/memory/MEMORY.md: 24/8192 bytes)"]);
    });

    it("prints the edit path", async () => {
      const call = vi.fn<Call>().mockResolvedValue({ path: "/data/memory/USER.md" });
      await runKnowledgeCommand(["memory", "edit-path", "USER"], call);
      expect(call).toHaveBeenCalledWith("memory.path", { kind: "USER" });
      expect(out).toEqual(["/data/memory/USER.md"]);
    });

    it("appends with the calling workspace", async () => {
      vi.stubEnv("NAKHODA_WORKSPACE", "ws-1");
      const call = vi.fn<Call>().mockResolvedValue({ ...memFile, kind: "USER", bytes: 40 });
      await runKnowledgeCommand(["memory", "append", "USER", "prefers", "terse"], call);
      expect(call).toHaveBeenCalledWith("memory.append", { kind: "USER", text: "prefers terse", fromWorkspace: "ws-1" });
      expect(out).toEqual(["Appended to USER (40/8192 bytes)"]);
    });

    it("rejects an incomplete append and unknown subcommands", async () => {
      const call = vi.fn<Call>();
      await expect(runKnowledgeCommand(["memory", "append", "USER"], call)).rejects.toThrow("memory append");
      await expect(runKnowledgeCommand(["memory", "wipe"], call)).rejects.toThrow("Usage: nakhoda memory");
      expect(call).not.toHaveBeenCalled();
    });
  });

  describe("search", () => {
    const hit: TranscriptSearchHit = {
      workspaceId: "ws-1",
      name: "fixer",
      source: "tmux",
      live: false,
      score: 3,
      updatedAt: 0,
      snippets: ["flaky test in ci"],
    };

    it("passes the query and limit and prints hits", async () => {
      const call = vi.fn<Call>().mockResolvedValue([hit, { ...hit, live: true, snippets: [] }]);
      await runKnowledgeCommand(["search", "flaky", "-n", "5", "test"], call);
      expect(call).toHaveBeenCalledWith("search", { query: "flaky test", n: 5 });
      expect(out[0]).toBe("ws-1 fixer [tmux, archived] score=3 1970-01-01T00:00:00.000Z");
      expect(out[1]).toBe("  flaky test in ci");
      expect(out[3]).toContain("[tmux, live]");
    });

    it("says when nothing matches", async () => {
      await runKnowledgeCommand(["search", "nothing"], vi.fn<Call>().mockResolvedValue([]));
      expect(out).toEqual(["No matches."]);
    });

    it("rejects an empty query", async () => {
      await expect(runKnowledgeCommand(["search"], vi.fn<Call>())).rejects.toThrow("Usage: nakhoda search");
    });
  });
});

describe("parseLimitArg", () => {
  it.each(["1", "25", "999999"])("accepts %s", (value) => {
    expect(parseLimitArg(value)).toBe(Number(value));
  });

  it.each([undefined, "0", "-3", "abc", "1.5", "1234567"])("rejects %s", (value) => {
    expect(() => parseLimitArg(value)).toThrow("-n must be a positive integer");
  });
});
