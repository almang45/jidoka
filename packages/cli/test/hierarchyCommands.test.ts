import type { Workspace } from "@nakhoda/shared";
import { describe, expect, it, vi } from "vitest";
import {
  EXIT_WAIT_TIMED_OUT,
  formatTreeLines,
  parseWaitArgs,
  runReport,
  runWait,
  treeOrder,
  type SocketCall,
} from "../src/hierarchyCommands.js";

function ws(id: string, parentId?: string): Workspace {
  return {
    id,
    name: `n-${id}`,
    status: "idle",
    engine: "claude",
    backend: "tmux",
    activity: "Ready",
    ...(parentId ? { parentId } : {}),
  } as unknown as Workspace;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { log: (l: string) => out.push(l), error: (l: string) => err.push(l) }, out, err };
}

describe("treeOrder", () => {
  it("lists each parent followed by its subtree", () => {
    const order = treeOrder([ws("c1", "p"), ws("p"), ws("g", "c1"), ws("q")]);
    expect(order.map((e) => [e.ws.id, e.depth])).toEqual([
      ["p", 0],
      ["c1", 1],
      ["g", 2],
      ["q", 0],
    ]);
  });

  it("treats a child of an unknown parent as a root and still lists cycles", () => {
    const order = treeOrder([ws("orphan", "gone"), ws("a", "b"), ws("b", "a")]);
    expect(order.map((e) => e.ws.id).sort()).toEqual(["a", "b", "orphan"]);
    expect(order.find((e) => e.ws.id === "orphan")?.depth).toBe(0);
  });

  it("formats nested rows with a branch marker", () => {
    const lines = formatTreeLines([ws("p"), ws("c", "p"), ws("g", "c")]);
    expect(lines[0]).toContain("n-p — Ready");
    expect(lines[1]).toContain("└ n-c");
    expect(lines[2]).toContain("  └ n-g");
  });
});

describe("runReport", () => {
  it("rejects an empty message and a missing workspace", async () => {
    const call = vi.fn<SocketCall>();
    const { io } = capture();
    await expect(runReport(["  "], "ws-1", call, io)).rejects.toThrow("Missing <message>");
    await expect(runReport(["hi"], undefined, call, io)).rejects.toThrow("NAKHODA_WORKSPACE is unset");
    expect(call).not.toHaveBeenCalled();
  });

  it("reports delivered and queued results", async () => {
    const { io, out } = capture();
    const call = vi
      .fn<SocketCall>()
      .mockResolvedValueOnce({ parentId: "p1", queued: false })
      .mockResolvedValueOnce({ parentId: "p1", queued: true });
    await runReport(["all", "done"], "ws-1", call, io);
    await runReport(["later"], "ws-1", call, io);
    expect(call).toHaveBeenNthCalledWith(1, "report", { message: "all done", fromWorkspace: "ws-1" });
    expect(out).toEqual(["Reported to p1", "Queued for p1 (parent is mid-turn or was interrupted)"]);
  });
});

describe("parseWaitArgs", () => {
  it("parses mode, timeout and target", () => {
    expect(parseWaitArgs(["--children", "all", "--timeout", "30", "lead"])).toEqual({
      children: "all",
      timeout: 30,
      target: "lead",
    });
    expect(parseWaitArgs(["--children", "any"])).toEqual({ children: "any", timeout: undefined, target: undefined });
  });

  it.each([
    [["--children", "some"]],
    [[]],
    [["--children", "all", "--timeout", "Infinity"]],
    [["--children", "all", "--timeout", "abc"]],
    [["--children", "all", "--timeout", "-5"]],
  ])("rejects %j", (argv) => {
    expect(() => parseWaitArgs(argv)).toThrow("Usage: nakhoda wait");
  });

  it("rejects unknown options", () => {
    expect(() => parseWaitArgs(["--children", "all", "--bogus"])).toThrow("Unknown option: --bogus");
  });
});

describe("runWait", () => {
  it("prints children and returns 0 when settled", async () => {
    const { io, out } = capture();
    const call = vi.fn<SocketCall>().mockResolvedValue({
      parentId: "p1",
      mode: "all",
      timedOut: false,
      children: [
        { id: "c1", name: "one", status: "done", outcome: "done" },
        { id: "c2", name: "two", status: "working", outcome: null },
      ],
    });
    await expect(runWait(["--children", "all"], "p1", call, io)).resolves.toBe(0);
    expect(call).toHaveBeenCalledWith(
      "wait",
      { children: "all", timeout: undefined, target: undefined, fromWorkspace: "p1" },
      { wait: true }
    );
    expect(out[0]).toMatch(/^c1 +done +done +one$/);
    expect(out[1]).toMatch(/^c2 +pending +working +two$/);
  });

  it("says when there are no children and returns the timeout exit code", async () => {
    const { io, out, err } = capture();
    const call = vi.fn<SocketCall>().mockResolvedValue({ parentId: "p1", mode: "any", timedOut: true, children: [] });
    await expect(runWait(["--children", "any", "--timeout", "1"], "p1", call, io)).resolves.toBe(EXIT_WAIT_TIMED_OUT);
    expect(out).toEqual(["p1 has no children."]);
    expect(err).toEqual(["Timed out waiting for any children of p1"]);
  });
});
