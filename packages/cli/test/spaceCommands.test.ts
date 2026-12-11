import type { Space, Workspace } from "@nakhoda/shared";
import { describe, expect, it, vi } from "vitest";
import { formatSpaceGroups, runSpaceCommand } from "../src/spaceCommands.js";

const work: Space = { id: "sp-1", name: "Work", color: "#6366f1", account: "work", createdAt: 0 };
const pro: Space = { id: "sp-2", name: "Pro", color: "#10b981", account: null, createdAt: 0 };

const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
  ({
    id,
    name: id,
    status: "idle",
    engine: "claude",
    backend: "tmux",
    activity: "Ready",
    parentId: null,
    spaceId: null,
    ...over,
  }) as Workspace;

function run(argv: string[], reply: unknown = {}) {
  const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => reply);
  const lines: string[] = [];
  return { call, lines, done: runSpaceCommand(argv, call, { log: (l) => lines.push(l) }) };
}

describe("formatSpaceGroups", () => {
  it("stays flat without spaces", () => {
    expect(formatSpaceGroups([ws("a")], [])).toHaveLength(1);
  });

  it("groups by space, skips empty groups and puts unassigned last", () => {
    const lines = formatSpaceGroups(
      [ws("a", { spaceId: "sp-1" }), ws("b"), ws("c", { spaceId: "gone" }), ws("d", { spaceId: "sp-1", parentId: "a" })],
      [work, pro]
    );
    expect(lines[0]).toBe("[Work (claude: work)]");
    expect(lines[1]).toMatch(/^a /);
    expect(lines[2]).toMatch(/└ d/);
    expect(lines[3]).toBe("");
    expect(lines[4]).toBe("[No space]");
    expect(lines.slice(5).map((l) => l.split(" ")[0])).toEqual(["b", "c"]);
    expect(lines.join("\n")).not.toMatch(/\[Pro\]/);
  });
});

describe("runSpaceCommand", () => {
  it("ignores other commands", async () => {
    expect(await run(["list"]).done).toBe(false);
  });

  it("lists spaces", async () => {
    const { lines, call, done } = run(["space"], [work, pro]);
    await done;
    expect(call).toHaveBeenCalledWith("space.list");
    expect(lines[0]).toMatch(/sp-1\s+#6366f1 Work · claude: work/);
    expect(lines[1]).toMatch(/Pro$/);

    const empty = run(["spaces", "ls"], []);
    await empty.done;
    expect(empty.lines).toEqual(["No spaces."]);
  });

  it("adds and edits with flags, mapping --account none to null", async () => {
    const add = run(["space", "add", "Work", "--color", "#6366f1", "--account", "work"], work);
    await add.done;
    expect(add.call).toHaveBeenCalledWith("space.add", { name: "Work", color: "#6366f1", account: "work" });
    expect(add.lines[0]).toMatch(/^Created space sp-1/);

    const edit = run(["space", "edit", "Work", "--name", "Job", "--account", "none"], work);
    await edit.done;
    expect(edit.call).toHaveBeenCalledWith("space.update", { target: "Work", name: "Job", account: null });
  });

  it("removes and moves", async () => {
    const rm = run(["space", "rm", "Work"], { ok: true, moved: 2 });
    await rm.done;
    expect(rm.lines).toEqual(["Removed space Work; 2 workspace(s) moved to No space"]);

    const quiet = run(["space", "remove", "Work"], { ok: true, moved: 0 });
    await quiet.done;
    expect(quiet.lines).toEqual(["Removed space Work"]);

    const mv = run(["space", "move", "boss", "Work"], [ws("boss"), ws("kid")]);
    await mv.done;
    expect(mv.call).toHaveBeenCalledWith("space.move", { workspace: "boss", space: "Work" });
    expect(mv.lines).toEqual(["Moved boss, kid to Work"]);

    const none = run(["space", "mv", "boss", "none"], []);
    await none.done;
    expect(none.call).toHaveBeenCalledWith("space.move", { workspace: "boss", space: null });
    expect(none.lines).toEqual(["boss is already there"]);
  });

  it.each([
    [["space", "add"]],
    [["space", "edit", "Work"]],
    [["space", "edit", "Work", "--bogus", "x"]],
    [["space", "add", "Work", "--color"]],
    [["space", "rm"]],
    [["space", "move", "boss"]],
    [["space", "frob"]],
  ])("rejects %j with usage", async (argv) => {
    await expect(run(argv).done).rejects.toThrow(/Usage: nakhoda space|Unexpected argument/);
  });
});
