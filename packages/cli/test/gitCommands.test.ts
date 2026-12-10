import { describe, expect, it, vi } from "vitest";
import type { Checkpoint, RollbackResult, Workspace } from "@jidoka/shared";
import {
  GIT_COMMANDS,
  GIT_REQUEST_TIMEOUT_MS,
  formatCheckpoint,
  reportRemoval,
  reportWorktree,
  requestTimeoutMs,
  runGitCommand,
} from "../src/gitCommands.js";

const cp = (id: number, label: string): Checkpoint => ({
  id,
  ref: `refs/jidoka/checkpoints/ws-1/${id}`,
  commit: "0123456789abcdef0123456789abcdef01234567",
  tree: "f".repeat(40),
  label,
  createdAt: Date.UTC(2026, 0, 2, 3, 4, 5),
});

function harness(reply: unknown) {
  const call = vi.fn(async (_cmd: string, _args: Record<string, unknown>): Promise<unknown> => reply);
  const out = { log: vi.fn((_line: string): void => undefined), error: vi.fn((_line: string): void => undefined) };
  return { call, out };
}

describe("jidoka checkpoint / checkpoints / rollback", () => {
  it("knows exactly its commands", () => {
    expect([...GIT_COMMANDS].sort((a, b) => a.localeCompare(b))).toEqual(["checkpoint", "checkpoints", "rollback"]);
  });

  it("checkpoint sends the joined label and prints the new id", async () => {
    const { call, out } = harness(cp(3, "before refactor"));
    await runGitCommand(["checkpoint", "ws-1", "before", "refactor"], call, out);
    expect(call).toHaveBeenCalledWith("checkpoint", { target: "ws-1", label: "before refactor" });
    expect(out.log).toHaveBeenCalledWith("Checkpoint #3 0123456789 before refactor");
  });

  it("checkpoint without a label leaves the default to the daemon", async () => {
    const { call, out } = harness(cp(1, "manual"));
    await runGitCommand(["checkpoint", "ws-1"], call, out);
    expect(call).toHaveBeenCalledWith("checkpoint", { target: "ws-1", label: undefined });
  });

  it("requires a target", async () => {
    const { call, out } = harness(null);
    await expect(runGitCommand(["checkpoint"], call, out)).rejects.toThrow("Missing <target>");
    await expect(runGitCommand(["checkpoints"], call, out)).rejects.toThrow("Missing <target>");
    await expect(runGitCommand(["rollback", "ws-1"], call, out)).rejects.toThrow(/Usage: jidoka rollback/);
    expect(call).not.toHaveBeenCalled();
  });

  it("checkpoints prints one line per checkpoint or a placeholder", async () => {
    const empty = harness([]);
    await runGitCommand(["checkpoints", "ws-1"], empty.call, empty.out);
    expect(empty.out.log).toHaveBeenCalledWith("No checkpoints.");

    const full = harness([cp(1, "a"), cp(2, "b")]);
    await runGitCommand(["checkpoints", "ws-1"], full.call, full.out);
    expect(full.out.log.mock.calls.map((c) => c[0])).toEqual([formatCheckpoint(cp(1, "a")), formatCheckpoint(cp(2, "b"))]);
    expect(formatCheckpoint(cp(12, "x"))).toBe("#12   2026-01-02T03:04:05.000Z 0123456789 x");
  });

  it("rollback passes --force and prints how to undo", async () => {
    const result: RollbackResult = { restored: cp(2, "good"), preRollback: cp(5, "pre-rollback"), deletedFiles: 3 };
    const { call, out } = harness(result);
    await runGitCommand(["rollback", "ws-1", "2", "--force"], call, out);
    expect(call).toHaveBeenCalledWith("rollback", { target: "ws-1", checkpoint: "2", force: true });
    expect(out.log.mock.calls[0][0]).toBe(
      "Restored checkpoint #2 (good); deleted 3 file(s) added since. Undo with: jidoka rollback ws-1 5"
    );
  });

  it("rollback warns about every path it left untouched", async () => {
    const result: RollbackResult = {
      restored: cp(2, "good"),
      preRollback: cp(5, "pre-rollback"),
      deletedFiles: 0,
      skippedPaths: ["sub (kept: nested repository)"],
    };
    const { call, out } = harness(result);
    await runGitCommand(["rollback", "ws-1", "2"], call, out);
    expect(out.error).toHaveBeenCalledWith("warning: left untouched: sub (kept: nested repository)");
  });

  it("gives git-backed commands a socket timeout above the daemon's 120s git timeout", () => {
    expect(GIT_REQUEST_TIMEOUT_MS).toBeGreaterThan(120_000);
    for (const cmd of ["checkpoint", "checkpoints", "rollback", "new", "kill"]) {
      expect(requestTimeoutMs(cmd, 60_000)).toBe(GIT_REQUEST_TIMEOUT_MS);
    }
    expect(requestTimeoutMs("list", 60_000)).toBe(60_000);
  });

  it("rejects commands it does not own", async () => {
    const { call, out } = harness(null);
    await expect(runGitCommand(["list"], call, out)).rejects.toThrow(/Not a git command/);
  });
});

describe("worktree reporting", () => {
  it("prints the worktree of a new workspace and removal warnings", () => {
    const { out } = harness(null);
    reportWorktree({ worktree: { repoRoot: "/r", path: "/r/.jidoka/worktrees/a", branch: "jidoka/a", baseCommit: "x" } } as Workspace, out);
    reportWorktree({} as Workspace, out);
    expect(out.log.mock.calls).toEqual([["Worktree /r/.jidoka/worktrees/a on branch jidoka/a"]]);

    reportRemoval({ ok: true }, out);
    reportRemoval({ ok: true, warning: "Kept worktree /r/x" }, out);
    expect(out.error.mock.calls).toEqual([["warning: Kept worktree /r/x"]]);
  });
});
