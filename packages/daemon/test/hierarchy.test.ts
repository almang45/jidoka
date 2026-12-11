import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace, WorkspaceStatus } from "@nakhoda/shared";
import type { MockChatRunner } from "./runtimeMocks.js";

vi.mock("../src/runtime/tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/tmux.js")>()),
  TmuxBackend: (await import("./runtimeMocks.js")).MockTmuxBackend,
}));
vi.mock("../src/runtime/chatRunner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/chatRunner.js")>()),
  ChatRunner: (await import("./runtimeMocks.js")).MockChatRunner,
}));
vi.mock("../src/ops/index.js", async () => ({
  OpsManager: (await import("./runtimeMocks.js")).MockOpsManager,
}));

const { NakhodaHarness } = await import("../src/harness.js");
const {
  HierarchyError,
  NOTE_DEBOUNCE_MS,
  WaitAbortedError,
  ancestorIds,
  normalizeHierarchy,
  parseWaitMode,
  parseWaitTimeout,
} = await import("../src/hierarchy.js");
const { ValidationError } = await import("../src/runtime/engines.js");

type Harness = InstanceType<typeof NakhodaHarness>;

function bare(id: string, parentId?: string | null): Workspace {
  return {
    id,
    name: id,
    engine: "shell",
    backend: "tmux",
    cwd: "/",
    status: "idle",
    activity: "",
    unread: 0,
    needsAttention: false,
    createdAt: 0,
    updatedAt: 0,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages: [],
    ...(parentId === undefined ? {} : { parentId }),
  };
}

describe("agent hierarchy", () => {
  let dir: string;
  let harness: Harness;
  let saves: Array<Promise<void>>;

  const chat = (): MockChatRunner => harness.chat as unknown as MockChatRunner;
  const sentTo = (ws: Workspace): string[] =>
    vi
      .mocked(harness.tmux.sendText)
      .mock.calls.filter(([ref]) => ref === ws.externalRef)
      .map(([, text]) => text);
  /** What step 2's hook-driven status detection does: mutate, then publish workspace_updated. */
  const setStatus = (ws: Workspace, status: WorkspaceStatus, activity = ws.activity): void => {
    ws.status = status;
    ws.activity = activity;
    harness.emit({ type: "workspace_updated", workspace: ws });
  };
  const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS);
  };
  const session = (name: string) => ({ name, windows: 1, attached: false, activity: 0, cwd: "/", currentCommand: "" });

  const newHarness = async (): Promise<Harness> => {
    const h = new NakhodaHarness({ dataDir: dir, serverUrl: "http://127.0.0.1:0" });
    await h.store.init();
    const flush = h.store.flush.bind(h.store);
    vi.spyOn(h.store, "flush").mockImplementation(() => {
      const p = flush();
      saves.push(p);
      return p;
    });
    return h;
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-tree-"));
    saves = [];
    harness = await newHarness();
  });

  afterEach(async () => {
    harness.stop();
    vi.useRealTimers();
    await Promise.allSettled(saves);
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe("tree validation", () => {
    it("links a child to its parent by id or name and exposes it to the agent", async () => {
      const parent = await harness.createWorkspace({ engine: "shell", name: "boss" });
      const child = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "kid", parent: "BOSS" });

      expect(parent.parentId).toBeNull();
      expect(child).toMatchObject({ parentId: parent.id });
      expect(child.notifyParent).toBeUndefined();
      const opts = vi.mocked(harness.tmux.createSession).mock.calls[1][0];
      expect(opts.sessionEnv).toMatchObject({ NAKHODA_PARENT: parent.id, NAKHODA_WORKSPACE: child.id });
      // Claude reads its context (which carries the tree note) through the --append-system-prompt wrapper.
      expect(opts.command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
      expect(await fs.readFile(opts.command[4], "utf8")).toContain("nakhoda report");
      expect(vi.mocked(harness.tmux.createSession).mock.calls[0][0].sessionEnv).not.toHaveProperty("NAKHODA_PARENT");
    });

    it("documents report and wait in the chat system prompt", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", name: "boss" });
      const child = await harness.createWorkspace({ engine: "claude", name: "kid", parent: parent.id });
      await harness.sendMessage(child.id, "go");
      const prompt = chat().turns.at(-1)?.opts.systemPrompt ?? "";
      expect(prompt).toContain("nakhoda wait --children");
      expect(prompt).toContain("nakhoda report <message>");
    });

    it("rejects a missing parent without creating anything", async () => {
      await expect(harness.createWorkspace({ engine: "shell", parent: "ghost" })).rejects.toBeInstanceOf(HierarchyError);
      expect(harness.store.getState().workspaces).toEqual([]);
      expect(harness.tmux.createSession).not.toHaveBeenCalled();
    });

    it("caps tree depth", async () => {
      vi.stubEnv("NAKHODA_MAX_TREE_DEPTH", "3");
      const a = await harness.createWorkspace({ engine: "shell", name: "a" });
      const b = await harness.createWorkspace({ engine: "shell", name: "b", parent: a.id });
      const c = await harness.createWorkspace({ engine: "shell", name: "c", parent: b.id });
      await expect(harness.createWorkspace({ engine: "shell", parent: c.id })).rejects.toThrow(/4 levels deep \(max 3/);
    });

    it("caps children per parent, including a slot taken while the session was starting", async () => {
      vi.stubEnv("NAKHODA_MAX_CHILDREN", "1");
      const p = await harness.createWorkspace({ engine: "shell", name: "p" });
      const results = await Promise.allSettled([
        harness.createWorkspace({ engine: "shell", parent: p.id }),
        harness.createWorkspace({ engine: "shell", parent: p.id }),
      ]);
      // Context-file writes make the finishing order nondeterministic: exactly one of the two wins.
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect(String(rejected[0].reason)).toMatch(/already has 1 children/);
      expect(harness.store.getState().workspaces.filter((w) => w.parentId === p.id)).toHaveLength(1);
      // The loser's freshly created session is cleaned up rather than leaked.
      expect(harness.tmux.killSession).toHaveBeenCalledTimes(1);
    });

    it("falls back to the default for invalid limits", async () => {
      vi.stubEnv("NAKHODA_MAX_CHILDREN", "zero");
      const p = await harness.createWorkspace({ engine: "shell" });
      await expect(harness.createWorkspace({ engine: "shell", parent: p.id })).resolves.toMatchObject({ parentId: p.id });
    });

    it("detects cycles instead of walking forever", () => {
      const list = [bare("a", "c"), bare("b", "a"), bare("c", "b")];
      expect(() => ancestorIds(list[0], list)).toThrow(/Cycle/);
      expect(ancestorIds(bare("x", "a"), [bare("a", null)])).toEqual(["a"]);
    });

    it("normalizes persisted trees: absent → null, dangling/self/cyclic links cut", () => {
      const list = [
        bare("legacy"),
        bare("dangling", "gone"),
        bare("self", "self"),
        bare("a", "c"),
        bare("b", "a"),
        bare("c", "b"),
        bare("leaf", "b"),
      ];
      const report = normalizeHierarchy(list);
      expect(report.defaulted).toBe(1);
      expect(report.detached).toEqual(["dangling", "self", "a"]);
      expect(list.map((w) => w.parentId)).toEqual([null, null, null, null, "a", "b", "b"]);
      for (const w of list) expect(() => ancestorIds(w, list)).not.toThrow();
    });

    it("migrates state saved before parentId existed", async () => {
      const ws = await harness.createWorkspace({ engine: "shell" });
      delete (ws as Partial<Workspace>).parentId;
      await harness.store.flush();
      harness.stop();
      harness = await newHarness();
      expect(harness.findWorkspace(ws.id)?.parentId).toBeNull();
      const persisted = JSON.parse(await fs.readFile(path.join(dir, "state.json"), "utf8")) as { workspaces: Workspace[] };
      expect(persisted.workspaces[0].parentId).toBeNull();
    });

    it("validates wait arguments", () => {
      expect(parseWaitMode(undefined)).toBe("all");
      expect(parseWaitMode("any")).toBe("any");
      expect(() => parseWaitMode("some")).toThrow(ValidationError);
      expect(parseWaitTimeout(undefined)).toBeUndefined();
      expect(parseWaitTimeout("1.5")).toBe(1500);
      expect(() => parseWaitTimeout(0)).toThrow(ValidationError);
      expect(() => parseWaitTimeout("soon")).toThrow(ValidationError);
    });
  });

  describe("notes to the parent", () => {
    let parent: Workspace;
    let child: Workspace;

    beforeEach(async () => {
      // Notes are typed into the parent's terminal, so the parent must be an agent, not a shell.
      parent = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "boss" });
      child = await harness.createWorkspace({ engine: "shell", name: "kid", parent: parent.id });
    });

    it("sends one tagged note per settled transition", async () => {
      setStatus(child, "working");
      setStatus(child, "done", "Ready");
      setStatus(child, "done", "still ready");
      await settle();
      expect(sentTo(parent)).toEqual(["[from kid] status: done · still ready"]);
      expect(parent.messages.at(-1)).toMatchObject({ fromWorkspace: "kid" });

      // Leaving and re-entering a state is a new transition.
      setStatus(child, "working");
      setStatus(child, "error", "boom");
      await settle();
      expect(sentTo(parent)).toEqual(["[from kid] status: done · still ready", "[from kid] status: error · boom"]);
    });

    it("debounces flapping states down to the settled one", async () => {
      setStatus(child, "done");
      await vi.advanceTimersByTimeAsync(NOTE_DEBOUNCE_MS / 2);
      setStatus(child, "working");
      setStatus(child, "blocked", "needs approval");
      await settle();
      expect(sentTo(parent)).toEqual(["[from kid] status: blocked · needs approval"]);
    });

    it("drops a pending note when the child moves on before it settles", async () => {
      setStatus(child, "done");
      setStatus(child, "working");
      await settle();
      expect(sentTo(parent)).toEqual([]);
    });

    it("ignores statuses loaded from disk", async () => {
      child.status = "done";
      await harness.store.flush();
      harness.stop();
      harness = await newHarness();
      await harness.init();
      const reloaded = harness.findWorkspace(child.id)!;
      harness.emit({ type: "workspace_updated", workspace: reloaded });
      await settle();
      expect(harness.tmux.sendText).not.toHaveBeenCalled();
    });

    it("respects --no-notify for automatic notes but not for explicit reports", async () => {
      const quiet = await harness.createWorkspace({ engine: "shell", name: "quiet", parent: parent.id, notifyParent: false });
      expect(quiet.notifyParent).toBe(false);
      setStatus(quiet, "done");
      await settle();
      expect(sentTo(parent)).toEqual([]);

      await expect(harness.hierarchy.report(quiet.id, "  found it  ")).resolves.toEqual({ parentId: parent.id, queued: false });
      expect(sentTo(parent)).toEqual(["[from quiet] found it"]);
    });

    it("rejects reports without a parent or message", async () => {
      await expect(harness.hierarchy.report(parent.id, "hi")).rejects.toThrow(/no parent/);
      await expect(harness.hierarchy.report(child.id, "   ")).rejects.toThrow(/Missing report/);
      await expect(harness.hierarchy.report("ghost", "hi")).rejects.toThrow(/not found/);
    });

    it("notes a child whose tmux session ended", async () => {
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([session(parent.externalRef!), session(child.externalRef!)]);
      // init() reloads state from disk, so persist first and use the reloaded objects.
      await harness.store.flush();
      await harness.init();
      const boss = harness.findWorkspace(parent.id)!;
      const wait = harness.hierarchy.waitChildren(boss.id, "all");
      vi.mocked(harness.tmux.listSessions).mockResolvedValue([session(boss.externalRef!)]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sentTo(boss)).toEqual(["[from kid] status: exited · session ended"]);
      await expect(wait).resolves.toMatchObject({ children: [expect.objectContaining({ outcome: "exited" })] });
    });

    it("notes a child whose session is already gone at the first poll after it started", async () => {
      const live = [session(parent.externalRef!), session(child.externalRef!)];
      vi.mocked(harness.tmux.listSessions).mockResolvedValue(live);
      await harness.store.flush();
      await harness.init();
      const boss = harness.findWorkspace(parent.id)!;
      const late = await harness.createWorkspace({ engine: "shell", name: "late", parent: boss.id });
      const wait = harness.hierarchy.waitChildren(boss.id, "any");
      // The daemon has never seen "late" in a poll; its session dies before the first one.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sentTo(boss)).toEqual(["[from late] status: exited · session ended"]);
      await expect(wait).resolves.toMatchObject({
        children: expect.arrayContaining([expect.objectContaining({ id: late.id, outcome: "exited" })]),
      });
    });

    it("never types notes or reports into a shell parent", async () => {
      const sh = await harness.createWorkspace({ engine: "shell", name: "sh" });
      const kid = await harness.createWorkspace({ engine: "shell", name: "shkid", parent: sh.id });
      setStatus(kid, "done");
      await settle();
      await harness.removeWorkspace(kid.id);
      expect(sentTo(sh)).toEqual([]);
      const kid2 = await harness.createWorkspace({ engine: "shell", name: "shkid2", parent: sh.id });
      await expect(harness.hierarchy.report(kid2.id, "hi")).rejects.toThrow(/plain shell/);
      expect(sentTo(sh)).toEqual([]);
      // wait --children still works for a shell parent; it needs no delivery.
      setStatus(kid2, "done");
      await expect(harness.hierarchy.waitChildren(sh.id, "all")).resolves.toMatchObject({ timedOut: false });
    });
  });

  describe("busy chat parent", () => {
    it("queues notes while the parent is mid-turn and delivers them as one message", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      const b = await harness.createWorkspace({ engine: "shell", name: "b", parent: parent.id });
      await harness.sendMessage(parent.id, "plan");
      const turns = chat().turns.length;

      await expect(harness.hierarchy.report(a.id, "half way")).resolves.toMatchObject({ queued: true });
      setStatus(b, "done", "Ready");
      await settle();
      expect(chat().turns).toHaveLength(turns);

      const turn = chat().turns.at(-1)!;
      // The real runner frees the slot before publishing "done"; the mock frees it in onComplete.
      turn.cb.onComplete("ok");
      turn.cb.onUpdateWorkspace({ status: "done", activity: "Ready" });
      // Delivery builds the agent context from disk first, so wait for the turn rather than one tick.
      await vi.waitFor(() => expect(chat().turns).toHaveLength(turns + 1));
      expect(chat().turns.at(-1)?.prompt).toBe("[from a] half way\n[from b] status: done · Ready");
    });

    it("holds queued notes after an interrupt until the next turn the user starts has ended", async () => {
      const parent = await harness.createWorkspace({ engine: "claude", name: "boss" });
      const a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      await harness.sendMessage(parent.id, "plan");
      await expect(harness.hierarchy.report(a.id, "half way")).resolves.toMatchObject({ queued: true });

      await harness.interruptWorkspace(parent.id);
      chat().turns.at(-1)!.cb.onInterrupted("");
      await vi.advanceTimersByTimeAsync(0);
      expect(chat().turns.map((t) => t.prompt)).toEqual(["plan"]);
      // Still held: a new report while idle must not start a turn either.
      await expect(harness.hierarchy.report(a.id, "more")).resolves.toMatchObject({ queued: true });
      expect(chat().turns).toHaveLength(1);

      await harness.sendMessage(parent.id, "resume");
      const turn = chat().turns.at(-1)!;
      expect(turn.prompt).toBe("resume");
      turn.cb.onComplete("ok");
      turn.cb.onUpdateWorkspace({ status: "done", activity: "Ready" });
      await vi.waitFor(() => expect(chat().turns.at(-1)?.prompt).toBe("[from a] half way\n[from a] more"));
    });
  });

  describe("wait --children", () => {
    let parent: Workspace;
    let a: Workspace;
    let b: Workspace;

    beforeEach(async () => {
      parent = await harness.createWorkspace({ engine: "shell", name: "boss" });
      a = await harness.createWorkspace({ engine: "shell", name: "a", parent: parent.id });
      b = await harness.createWorkspace({ engine: "shell", name: "b", parent: parent.id });
    });

    it("any resolves on the first settled child", async () => {
      const wait = harness.hierarchy.waitChildren(parent.name, "any");
      expect(harness.hierarchy.pendingWaiterCount()).toBe(1);
      setStatus(a, "working");
      setStatus(b, "error");
      const res = await wait;
      expect(res).toMatchObject({ parentId: parent.id, mode: "any", timedOut: false });
      expect(res.children.map((c) => [c.name, c.outcome])).toEqual([
        ["b", "error"],
        ["a", null],
      ]);
      expect(harness.hierarchy.pendingWaiterCount()).toBe(0);
    });

    it("all waits for every child, counting removal as exited", async () => {
      let settled = false;
      const wait = harness.hierarchy.waitChildren(parent.id, "all").then((r) => {
        settled = true;
        return r;
      });
      setStatus(a, "done");
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await harness.removeWorkspace(b.id);
      const res = await wait;
      expect(Object.fromEntries(res.children.map((c) => [c.name, c.outcome]))).toEqual({ a: "done", b: "exited" });
    });

    it("resolves at once when already satisfied or childless", async () => {
      setStatus(a, "done");
      await expect(harness.hierarchy.waitChildren(parent.id, "any")).resolves.toMatchObject({ timedOut: false });
      await expect(harness.hierarchy.waitChildren(a.id, "all")).resolves.toMatchObject({ children: [] });
      expect(harness.hierarchy.pendingWaiterCount()).toBe(0);
    });

    it("times out with a partial summary", async () => {
      const wait = harness.hierarchy.waitChildren(parent.id, "all", { timeoutMs: 5_000 });
      setStatus(a, "done");
      await vi.advanceTimersByTimeAsync(5_000);
      const res = await wait;
      expect(res.timedOut).toBe(true);
      expect(res.children.find((c) => c.id === a.id)?.outcome).toBe("done");
      expect(res.children.find((c) => c.id === b.id)?.outcome).toBeNull();
      expect(harness.hierarchy.pendingWaiterCount()).toBe(0);
    });

    it("is cleaned up when the client disconnects", async () => {
      const disconnect = new AbortController();
      const wait = harness.hierarchy.waitChildren(parent.id, "all", { timeoutMs: 60_000, signal: disconnect.signal });
      disconnect.abort();
      await expect(wait).rejects.toBeInstanceOf(WaitAbortedError);
      expect(harness.hierarchy.pendingWaiterCount()).toBe(0);
      // A later status change must not touch the dead waiter.
      setStatus(a, "done");
      setStatus(b, "done");
      await expect(harness.hierarchy.waitChildren(parent.id, "any", { signal: disconnect.signal })).rejects.toBeInstanceOf(
        WaitAbortedError
      );
    });

    it("fails when the parent itself is removed, and on daemon stop", async () => {
      const outlive = await harness.createWorkspace({ engine: "shell", parent: parent.id, outliveParent: true });
      const wait = harness.hierarchy.waitChildren(parent.id, "all");
      // Observe the rejection before removal awaits git cleanup, so it never counts as unhandled.
      const failed = expect(wait).rejects.toThrow(/was removed while waiting/);
      await harness.removeWorkspace(parent.id);
      await failed;
      expect(outlive.parentId).toBeNull();

      const other = harness.hierarchy.waitChildren(outlive.id, "all");
      await expect(other).resolves.toMatchObject({ children: [] });
      const root = await harness.createWorkspace({ engine: "shell" });
      await harness.createWorkspace({ engine: "shell", parent: root.id });
      const pending = harness.hierarchy.waitChildren(root.id, "all");
      harness.stop();
      await expect(pending).rejects.toThrow(/stopping/);
    });

    it("fails the parent's wait when it is killed, even though its children go first", async () => {
      const wait = harness.hierarchy.waitChildren(parent.id, "all");
      // Observe the rejection before removal awaits git cleanup, so it never counts as unhandled.
      const failed = expect(wait).rejects.toThrow(/was removed while waiting/);
      await harness.removeWorkspace(parent.id);
      await failed;
    });

    it("rejects an unknown target", async () => {
      await expect(harness.hierarchy.waitChildren("ghost", "any")).rejects.toThrow(/not found/);
    });
  });

  describe("cascade lifecycle", () => {
    it("kills descendants depth-first, re-parents --outlive-parent children and notes only surviving parents", async () => {
      const top = await harness.createWorkspace({ engine: "claude", backend: "tmux", name: "top" });
      const mid = await harness.createWorkspace({ engine: "shell", name: "mid", parent: top.id });
      const leaf = await harness.createWorkspace({ engine: "shell", name: "leaf", parent: mid.id });
      const keeper = await harness.createWorkspace({ engine: "shell", name: "keeper", parent: mid.id, outliveParent: true });
      const keeperKid = await harness.createWorkspace({ engine: "shell", name: "kk", parent: keeper.id });

      await harness.removeWorkspace("mid");

      const ids = harness.store.getState().workspaces.map((w) => w.id);
      expect(ids).not.toContain(mid.id);
      expect(ids).not.toContain(leaf.id);
      expect(ids).toEqual(expect.arrayContaining([top.id, keeper.id, keeperKid.id]));
      expect(keeper.parentId).toBeNull();
      expect(keeperKid.parentId).toBe(keeper.id);
      expect(vi.mocked(harness.tmux.killSession).mock.calls.map(([ref]) => ref)).toEqual([leaf.externalRef, mid.externalRef]);
      expect(sentTo(top)).toEqual(["[from mid] status: exited · killed"]);
      expect(String(vi.mocked(process.stderr.write).mock.calls.map(([l]) => l).join(""))).toContain('"event":"orphan_reparented"');
    });

    it("keeps going when one removal fails and reports it", async () => {
      const top = await harness.createWorkspace({ engine: "shell", name: "top" });
      const kid = await harness.createWorkspace({ engine: "shell", name: "kid", parent: top.id });
      vi.mocked(harness.tmux.killSession).mockRejectedValueOnce(new Error("tmux gone"));
      await expect(harness.removeWorkspace(top.id)).rejects.toThrow(/kid: tmux gone/);
      expect(harness.findWorkspace(top.id)).toBeUndefined();
      expect(harness.findWorkspace(kid.id)).toBe(kid);
      // Once the cascade is over the survivor's parent link is dangling; a new parent check must not use it.
      await expect(harness.createWorkspace({ engine: "shell", parent: top.id })).rejects.toThrow(/not found/);
    });
  });
});
