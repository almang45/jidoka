import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Space, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    createSpace: vi.fn(async (f: { name: string; color: string; account: string | null }) => ({ id: "sp-9", createdAt: 0, ...f })),
    updateSpace: vi.fn(async (id: string, f: Partial<Space>) => ({ id, createdAt: 0, ...f })),
    deleteSpace: vi.fn(async () => ({ ok: true, moved: 1 })),
  },
}));
vi.mock("../src/components/ApprovalPrompt", () => ({ ApprovalPrompt: () => <div>approval</div> }));

const { api } = await import("../src/api");
const { SpaceBar } = await import("../src/components/SpaceBar");
const { SpaceDialog } = await import("../src/components/SpaceDialog");
const { WorkspaceList, statusDotClass } = await import("../src/components/WorkspaceList");
const { flattenWorkspaceTree } = await import("../src/workspaceTree");

const work: Space = { id: "sp-1", name: "Work", color: "#6366f1", account: "work", createdAt: 0 };
const pro: Space = { id: "sp-2", name: "Pro", color: "#10b981", account: null, createdAt: 0 };

const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
  ({
    id,
    name: id,
    status: "idle",
    activity: "Ready",
    backend: "tmux",
    needsAttention: false,
    unread: 0,
    parentId: null,
    spaceId: null,
    ...over,
  }) as Workspace;

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("SpaceBar", () => {
  const list = [ws("a", { spaceId: "sp-1", status: "blocked" }), ws("b", { spaceId: "sp-2" }), ws("c")];

  it("shows All, each space with counts, No space when used, and filters on click", () => {
    const onFilter = vi.fn();
    const onEdit = vi.fn();
    render(<SpaceBar spaces={[work, pro]} workspaces={list} filter="all" onFilter={onFilter} onEdit={onEdit} />);
    const bar = screen.getByLabelText("Spaces");
    expect(within(bar).getAllByRole("button", { pressed: true })).toHaveLength(1);
    expect(screen.getByTitle("Work (Alt+1)").textContent).toContain("1");
    expect(screen.getAllByLabelText("1 need you")).toHaveLength(2);
    fireEvent.click(screen.getByTitle("Pro (Alt+2)"));
    expect(onFilter).toHaveBeenCalledWith("sp-2");
    fireEvent.click(screen.getByTitle("No space"));
    expect(onFilter).toHaveBeenCalledWith("none");
    expect(screen.queryByLabelText(/Edit space/)).toBeNull();
    fireEvent.click(screen.getByLabelText("New space"));
    expect(onEdit).toHaveBeenCalledWith(null);
  });

  it("offers editing the active space and hides No space when nothing is unassigned", () => {
    const onEdit = vi.fn();
    render(<SpaceBar spaces={[work]} workspaces={[list[0]]} filter="sp-1" onFilter={vi.fn()} onEdit={onEdit} />);
    expect(screen.queryByTitle("No space")).toBeNull();
    fireEvent.click(screen.getByLabelText("Edit space Work"));
    expect(onEdit).toHaveBeenCalledWith(work);
  });
});

describe("SpaceDialog", () => {
  it("creates a space with the picked color and account", async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<SpaceDialog space={null} accounts={["personal", "work"]} memberCount={0} onClose={onClose} onSaved={onSaved} />);
    const create = screen.getByRole<HTMLButtonElement>("button", { name: "Create space" });
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("e.g. Work"), { target: { value: "  Work " } });
    fireEvent.click(screen.getByLabelText("Color #ef4444"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "work" } });
    fireEvent.click(create);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.createSpace).toHaveBeenCalledWith({ name: "Work", color: "#ef4444", account: "work" });
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: "sp-9", name: "Work" }));
  });

  it("saves edits on Enter and keeps a stale account selectable", async () => {
    const onClose = vi.fn();
    render(
      <SpaceDialog space={{ ...work, account: "gone" }} accounts={["work"]} memberCount={0} onClose={onClose} onSaved={vi.fn()} />
    );
    expect(screen.getByText("gone (not detected)")).toBeTruthy();
    const name = screen.getByDisplayValue("Work");
    fireEvent.change(name, { target: { value: "Job" } });
    fireEvent.keyDown(name, { key: "Enter" });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.updateSpace).toHaveBeenCalledWith("sp-1", { name: "Job", color: "#6366f1", account: "gone" });
  });

  it("asks before deleting and says where the workspaces go", async () => {
    const onSaved = vi.fn();
    render(<SpaceDialog space={work} accounts={["work"]} memberCount={3} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole("button", { name: /Delete/ }));
    expect(api.deleteSpace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete (3 → No space)?" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(null));
    expect(api.deleteSpace).toHaveBeenCalledWith("sp-1");
  });

  it("shows the daemon's error and stays open", async () => {
    vi.mocked(api.createSpace).mockRejectedValueOnce(new Error('A space named "Work" already exists'));
    const onClose = vi.fn();
    render(<SpaceDialog space={null} accounts={[]} memberCount={0} onClose={onClose} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText("e.g. Work"), { target: { value: "Work" } });
    fireEvent.click(screen.getByRole("button", { name: "Create space" }));
    expect(await screen.findByText('A space named "Work" already exists')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("Close"));
    expect(onClose).toHaveBeenCalled();
  });
});

describe("WorkspaceList", () => {
  const list = [
    ws("boss", { spaceId: "sp-1", unread: 3 }),
    ws("kid", { spaceId: "sp-1", parentId: "boss", status: "working", backend: "chat" }),
    ws("loose", { status: "done", pendingApprovals: [{ id: "p1" } as never] }),
  ];
  const renderList = (props: Partial<Parameters<typeof WorkspaceList>[0]> = {}) => {
    const onSelect = vi.fn();
    const onMove = vi.fn();
    render(
      <WorkspaceList
        rows={flattenWorkspaceTree(list)}
        spaces={[work, pro]}
        grouped
        selectedId="boss"
        secondaryId="loose"
        onSelect={onSelect}
        onMove={onMove}
        {...props}
      />
    );
    return { onSelect, onMove };
  };

  it("groups rows under space headers and selects on click", () => {
    const { onSelect } = renderList();
    const workSection = screen.getByRole("region", { name: "Work" });
    expect(within(workSection).getByText("boss")).toBeTruthy();
    expect(within(workSection).getByText("1 child · 1 working")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "No space" })).getByText("loose")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Pro" })).toBeNull();
    expect(screen.getByText("approval")).toBeTruthy();
    fireEvent.click(screen.getByText("loose"), { shiftKey: true });
    expect(onSelect).toHaveBeenCalledWith(list[2], true);
  });

  it("moves a root workspace from its context menu", () => {
    const { onMove } = renderList({ grouped: false });
    expect(screen.queryByRole("region")).toBeNull();
    fireEvent.contextMenu(screen.getByText("boss"));
    const menu = screen.getByRole("menu", { name: "Move boss to space" });
    expect(within(menu).getByRole<HTMLButtonElement>("menuitem", { name: "Work" }).disabled).toBe(true);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "No space" }));
    expect(onMove).toHaveBeenCalledWith(list[0], null);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("explains that children follow their root, and closes on Escape or outside click", () => {
    const { onMove } = renderList();
    fireEvent.contextMenu(screen.getByText("kid"));
    expect(screen.getByText(/Child agents stay in their root/)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(screen.getByText("loose"));
    fireEvent.click(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onMove).not.toHaveBeenCalled();
  });

  it("has no move menu without spaces", () => {
    renderList({ spaces: [], grouped: false });
    fireEvent.contextMenu(screen.getByText("boss"));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("maps statuses to dot styles", () => {
    expect(statusDotClass(ws("x", { needsAttention: true }))).toMatch(/orange/);
    expect(statusDotClass(ws("x", { status: "working" }))).toMatch(/amber/);
    expect(statusDotClass(ws("x", { status: "done" }))).toMatch(/emerald/);
    expect(statusDotClass(ws("x", { status: "error" }))).toMatch(/rose/);
    expect(statusDotClass(ws("x"))).toMatch(/slate/);
  });
});
