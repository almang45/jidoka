import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileDiff, Workspace, WorkspaceChanges } from "@nakhoda/shared";
import type { SearchTarget } from "../src/components/TerminalSearchBar";

const changes: WorkspaceChanges = {
  isRepo: true,
  branch: "main",
  head: "abc1234",
  truncated: true,
  files: [
    { path: "src/a.ts", status: "modified", additions: 1, deletions: 1, binary: false },
    { path: "logo.png", status: "untracked", additions: null, deletions: 0, binary: true },
    { path: "huge.log", status: "untracked", additions: null, deletions: 0, binary: false },
  ],
};
const diffs: Record<string, FileDiff> = {
  "src/a.ts": {
    path: "src/a.ts",
    status: "modified",
    diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n",
    binary: false,
    truncated: true,
  },
  "logo.png": { path: "logo.png", status: "untracked", diff: "", binary: true, truncated: false },
};

vi.mock("../src/api", () => ({
  api: {
    getChanges: vi.fn(async () => changes),
    getFileDiff: vi.fn(async (_id: string, file: string) => {
      const d = diffs[file];
      if (!d) throw new Error(`No uncommitted change to ${file}`);
      return d;
    }),
  },
}));

const { api } = await import("../src/api");
const { parseDiffLines } = await import("../src/diffView");
const { findKeyHandler, isFindShortcut, isMacPlatform, isValidRegex } = await import("../src/terminalSearch");
const { TerminalSearchBar } = await import("../src/components/TerminalSearchBar");
const { ChangesPanel } = await import("../src/components/ChangesPanel");

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("parseDiffLines", () => {
  it("classifies and numbers lines from hunk headers", () => {
    const lines = parseDiffLines(diffs["src/a.ts"].diff + "\\ No newline at end of file\n");
    expect(lines.map((l) => [l.kind, l.oldNo, l.newNo])).toEqual([
      ["meta", null, null],
      ["meta", null, null],
      ["meta", null, null],
      ["hunk", null, null],
      ["context", 1, 1],
      ["del", 2, null],
      ["add", null, 2],
      ["note", null, null],
    ]);
    expect(lines.map((l) => l.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("returns nothing for an empty diff and resets on a new file header", () => {
    expect(parseDiffLines("")).toEqual([]);
    const two = parseDiffLines("@@ -5 +5 @@\n+x\ndiff --git a/b b/b\n--- a/b\n");
    expect(two.map((l) => l.kind)).toEqual(["hunk", "add", "meta", "meta"]);
    expect(two[1].newNo).toBe(5);
  });
});

describe("find shortcut", () => {
  const key = (over: Partial<KeyboardEvent>) =>
    ({ key: "f", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...over }) as KeyboardEvent;

  it("is Cmd+F on macOS and Ctrl+Shift+F elsewhere", () => {
    expect(isFindShortcut(key({ metaKey: true }), true)).toBe(true);
    expect(isFindShortcut(key({ ctrlKey: true }), true)).toBe(false);
    expect(isFindShortcut(key({ ctrlKey: true, shiftKey: true, key: "F" }), false)).toBe(true);
    expect(isFindShortcut(key({ ctrlKey: true }), false)).toBe(false);
    expect(isFindShortcut(key({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(isFindShortcut(key({ metaKey: true, key: "g" }), true)).toBe(false);
  });

  it("opens find and stops the browser's own find bar, passing other keys to the shell", () => {
    const openFind = vi.fn();
    const handler = findKeyHandler(true, openFind);
    const find = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    expect(handler(find)).toBe(false);
    expect(find.defaultPrevented).toBe(true);
    expect(openFind).toHaveBeenCalledOnce();

    const release = new KeyboardEvent("keyup", { key: "f", metaKey: true, cancelable: true });
    const typing = new KeyboardEvent("keydown", { key: "f", cancelable: true });
    expect(handler(release)).toBe(true);
    expect(handler(typing)).toBe(true);
    expect(typing.defaultPrevented).toBe(false);
    expect(openFind).toHaveBeenCalledOnce();
  });

  it("detects the platform and validates patterns", () => {
    expect(isMacPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)")).toBe(true);
    expect(isMacPlatform("Mozilla/5.0 (X11; Linux x86_64)")).toBe(false);
    expect(isValidRegex("a.+b")).toBe(true);
    expect(isValidRegex("a(")).toBe(false);
  });
});

function fakeTarget() {
  let listener: ((r: { resultIndex: number; resultCount: number }) => void) | null = null;
  const target = {
    findNext: vi.fn(() => true),
    findPrevious: vi.fn(() => true),
    clearDecorations: vi.fn(),
    onDidChangeResults: vi.fn((l: (r: { resultIndex: number; resultCount: number }) => void) => {
      listener = l;
      return { dispose: () => (listener = null) };
    }),
  } satisfies SearchTarget;
  return { target, emit: (resultIndex: number, resultCount: number) => listener?.({ resultIndex, resultCount }) };
}

describe("TerminalSearchBar", () => {
  it("searches incrementally, steps with Enter / Shift+Enter and shows the count", async () => {
    const { target, emit } = fakeTarget();
    const onClose = vi.fn();
    render(<TerminalSearchBar getTarget={() => target} onClose={onClose} />);
    const input = screen.getByLabelText("Find in terminal");

    fireEvent.change(input, { target: { value: "err" } });
    expect(target.findNext).toHaveBeenLastCalledWith("err", expect.objectContaining({ incremental: true, caseSensitive: false }));
    expect(screen.getByText("No results")).toBeTruthy();
    emit(2, 5);
    await waitFor(() => expect(screen.getByText("3 of 5")).toBeTruthy());
    emit(-1, 2000);
    await waitFor(() => expect(screen.getByText("2000+")).toBeTruthy());

    fireEvent.keyDown(input, { key: "Enter" });
    expect(target.findNext).toHaveBeenLastCalledWith("err", expect.objectContaining({ incremental: false }));
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(target.findPrevious).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText("Previous match"));
    fireEvent.click(screen.getByLabelText("Next match"));
    expect(target.findPrevious).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTitle("Match case"));
    expect(target.findNext).toHaveBeenLastCalledWith("err", expect.objectContaining({ caseSensitive: true }));

    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("flags an invalid regex instead of searching and clears on empty input", () => {
    const { target } = fakeTarget();
    render(<TerminalSearchBar getTarget={() => target} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTitle("Regular expression"));
    fireEvent.change(screen.getByLabelText("Find in terminal"), { target: { value: "a(" } });
    expect(screen.getByText("Invalid regex")).toBeTruthy();
    expect(target.findNext).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Find in terminal"), { target: { value: "" } });
    expect(target.clearDecorations).toHaveBeenCalled();
  });

  it("clears highlights on unmount and tolerates a missing terminal", () => {
    const { target } = fakeTarget();
    const { unmount } = render(<TerminalSearchBar getTarget={() => target} onClose={vi.fn()} />);
    unmount();
    expect(target.clearDecorations).toHaveBeenCalled();
    render(<TerminalSearchBar getTarget={() => null} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Find in terminal"), { target: { value: "x" } });
  });
});

const workspace = { id: "ws-1", name: "agent", cwd: "/repo" } as Workspace;

describe("ChangesPanel", () => {
  it("lists changed files and shows the first file's diff", async () => {
    render(<ChangesPanel workspace={workspace} />);
    fireEvent.click(screen.getByTitle("Uncommitted changes in this workspace's repository"));
    await waitFor(() => expect(screen.getByText("+new")).toBeTruthy());
    expect(screen.getByText(/main @ abc1234 vs HEAD/)).toBeTruthy();
    expect(screen.getByText("Diff truncated.")).toBeTruthy();
    expect(screen.getByText("More files changed than listed.")).toBeTruthy();
    expect(screen.getByText("bin")).toBeTruthy();
    expect(screen.getByText("large")).toBeTruthy();

    fireEvent.click(screen.getByTitle("untracked: logo.png"));
    await waitFor(() => expect(screen.getByText("Binary file: no text diff.")).toBeTruthy());

    fireEvent.click(screen.getByLabelText("Refresh changes"));
    await waitFor(() => expect(api.getChanges).toHaveBeenCalledTimes(2));
    expect(api.getFileDiff).toHaveBeenLastCalledWith("ws-1", "logo.png");

    fireEvent.click(screen.getByLabelText("Close changes"));
    expect(screen.queryByLabelText("Changes")).toBeNull();
  });

  it("says when the workspace is not a repository or is clean", async () => {
    vi.mocked(api.getChanges).mockResolvedValueOnce({ ...changes, isRepo: false, files: [] });
    render(<ChangesPanel workspace={workspace} />);
    fireEvent.click(screen.getByTitle("Uncommitted changes in this workspace's repository"));
    await waitFor(() => expect(screen.getByText("/repo is not inside a git repository.")).toBeTruthy());

    vi.mocked(api.getChanges).mockResolvedValueOnce({ ...changes, files: [], truncated: false, head: null, branch: null });
    fireEvent.click(screen.getByLabelText("Refresh changes"));
    await waitFor(() => expect(screen.getByText("No uncommitted changes.")).toBeTruthy());
    expect(screen.getByText(/detached \(no commits\)/)).toBeTruthy();
  });

  it("shows load and diff errors", async () => {
    vi.mocked(api.getChanges).mockRejectedValueOnce(new Error("daemon down"));
    render(<ChangesPanel workspace={workspace} />);
    fireEvent.click(screen.getByTitle("Uncommitted changes in this workspace's repository"));
    await waitFor(() => expect(screen.getByText("daemon down")).toBeTruthy());

    vi.mocked(api.getChanges).mockResolvedValueOnce({ ...changes, files: [{ path: "gone.txt", status: "deleted", additions: 0, deletions: 1, binary: false }] });
    fireEvent.click(screen.getByLabelText("Refresh changes"));
    await waitFor(() => expect(screen.getByText("No uncommitted change to gone.txt")).toBeTruthy());
    expect(screen.getByText("Select a file.")).toBeTruthy();
  });

  it("keeps the diff of the file picked last when an earlier request answers later", async () => {
    let answerSlow: (d: FileDiff) => void = () => undefined;
    vi.mocked(api.getFileDiff).mockImplementationOnce(
      () => new Promise<FileDiff>((resolve) => (answerSlow = resolve))
    );
    render(<ChangesPanel workspace={workspace} />);
    fireEvent.click(screen.getByTitle("Uncommitted changes in this workspace's repository"));
    await waitFor(() => expect(api.getFileDiff).toHaveBeenCalledWith("ws-1", "src/a.ts"));

    fireEvent.click(screen.getByTitle("untracked: logo.png"));
    await waitFor(() => expect(screen.getByText("Binary file: no text diff.")).toBeTruthy());
    answerSlow(diffs["src/a.ts"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText("Binary file: no text diff.")).toBeTruthy();
    expect(screen.queryByText("+new")).toBeNull();

    // A click made while Refresh is loading the list is the selection Refresh keeps.
    let answerList: (c: WorkspaceChanges) => void = () => undefined;
    vi.mocked(api.getChanges).mockImplementationOnce(() => new Promise<WorkspaceChanges>((resolve) => (answerList = resolve)));
    fireEvent.click(screen.getByLabelText("Refresh changes"));
    fireEvent.click(screen.getByTitle("modified: src/a.ts"));
    await waitFor(() => expect(screen.getByText("+new")).toBeTruthy());
    answerList(changes);
    await waitFor(() => expect(api.getFileDiff).toHaveBeenLastCalledWith("ws-1", "src/a.ts"));
    expect(screen.getByText("+new")).toBeTruthy();
  });

  it("explains an empty diff body", async () => {
    vi.mocked(api.getFileDiff).mockResolvedValueOnce({ path: "src/a.ts", status: "modified", diff: "", binary: false, truncated: true });
    render(<ChangesPanel workspace={workspace} />);
    fireEvent.click(screen.getByTitle("Uncommitted changes in this workspace's repository"));
    await waitFor(() => expect(screen.getByText(/Too large to show here/)).toBeTruthy());
  });
});
