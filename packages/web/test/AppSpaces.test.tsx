import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerEvent, Space, Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  getWsBase: () => "ws://test",
  api: {
    checkAuth: vi.fn(async () => undefined),
    markRead: vi.fn(async () => ({ ok: true })),
    listTemplates: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] })),
    createWorkspace: vi.fn(async (p: { space?: string }) => ({ id: "ws-new", name: "new", spaceId: p.space ?? null })),
    moveWorkspaceToSpace: vi.fn(async () => []),
    createSpace: vi.fn(),
    updateSpace: vi.fn(),
    deleteSpace: vi.fn(),
  },
}));
vi.mock("../src/auth", () => ({
  UnauthorizedError: class extends Error {},
  getToken: () => "t",
  markUnauthorized: vi.fn(),
  useAuthState: () => "ok",
  wsProtocols: () => [],
}));
vi.mock("../src/osNotify", () => ({
  maybeOsNotify: vi.fn(),
  requestOsNotifyPermissionOnFirstGesture: () => () => undefined,
}));
vi.mock("../src/components/TopOpsBar", () => ({ TopOpsBar: () => null }));
vi.mock("../src/components/OpsDrawer", () => ({ OpsDrawer: () => null }));
vi.mock("../src/components/CrewBoard", () => ({ CrewBoard: () => null }));
vi.mock("../src/components/SchedulesSkillsView", () => ({ SchedulesSkillsView: () => null }));
vi.mock("../src/components/MemoryView", () => ({ MemoryView: () => null }));
vi.mock("../src/components/HerdrImportDialog", () => ({ HerdrImportDialog: () => null }));
vi.mock("../src/components/TerminalPane", () => ({
  TerminalPane: ({ workspace }: { workspace: Workspace }) => <div data-testid="pane">{workspace.name}</div>,
}));
vi.mock("../src/components/ChatPane", () => ({ ChatPane: () => null }));
vi.mock("../src/components/WelcomeScreen", () => ({
  WelcomeScreen: ({ onCreate }: { onCreate: (e: string, b: string) => Promise<void> }) => (
    <button onClick={() => void onCreate("claude", "tmux")}>welcome-create</button>
  ),
}));

const { api } = await import("../src/api");
const { App } = await import("../src/App");

class FakeSocket {
  static last: FakeSocket | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    FakeSocket.last = this;
  }
  close() {
    this.onclose = null;
  }
  emit(event: ServerEvent) {
    act(() => this.onmessage?.({ data: JSON.stringify(event) }));
  }
}

const work: Space = { id: "sp-1", name: "Work", color: "#6366f1", account: null, createdAt: 0 };
const pro: Space = { id: "sp-2", name: "Pro", color: "#10b981", account: "personal", createdAt: 0 };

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

function snapshot(workspaces: Workspace[], spaces: Space[]): ServerEvent {
  return { type: "snapshot", workspaces, spaces, crew: [], jobs: [], schedules: [], ops: null as never };
}

const sidebar = () => screen.getByLabelText("Spaces").parentElement as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("App spaces", () => {
  it("groups the sidebar, filters by chip and Alt+digit, and remembers the filter", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), ws("b", { spaceId: "sp-2" }), ws("c")], [work, pro]));
    expect(screen.getByRole("region", { name: "Work" })).toBeTruthy();
    expect(screen.getByText("Alt+U urgent · Alt+↑↓ nav · Alt+0-9 space")).toBeTruthy();

    fireEvent.click(screen.getByTitle("Pro (Alt+2)"));
    expect(screen.queryByRole("region")).toBeNull();
    expect(within(sidebar()).queryByText("a")).toBeNull();
    expect(screen.getByTestId("pane").textContent).toBe("b");
    expect(window.localStorage.getItem("nakhoda.spaceFilter")).toBe("sp-2");

    fireEvent.keyDown(window, { altKey: true, code: "Digit1", key: "¡" });
    expect(screen.getByTestId("pane").textContent).toBe("a");
    fireEvent.keyDown(window, { altKey: true, code: "Digit9", key: "ª" });
    expect(screen.getByTestId("pane").textContent).toBe("a");
    fireEvent.keyDown(window, { altKey: true, code: "Digit0", key: "º" });
    expect(screen.getByRole("region", { name: "No space" })).toBeTruthy();
  });

  it("steps through workspaces with Alt+Up/Down in the grouped order shown", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), ws("b"), ws("c", { spaceId: "sp-1" })], [work, pro]));
    expect(screen.getByTestId("pane").textContent).toBe("a");
    fireEvent.keyDown(window, { altKey: true, key: "ArrowDown" });
    expect(screen.getByTestId("pane").textContent).toBe("c");
    fireEvent.keyDown(window, { altKey: true, key: "ArrowDown" });
    expect(screen.getByTestId("pane").textContent).toBe("b");
    fireEvent.keyDown(window, { altKey: true, key: "ArrowDown" });
    expect(screen.getByTestId("pane").textContent).toBe("a");
  });

  it("jumps to urgent work in another space with Alt+U", () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-1");
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" }), ws("b", { spaceId: "sp-2", status: "blocked" })], [work, pro]));
    expect(screen.getByTestId("pane").textContent).toBe("a");
    fireEvent.keyDown(window, { altKey: true, key: "u" });
    expect(screen.getByTestId("pane").textContent).toBe("b");
    expect(screen.getByTitle("Pro (Alt+2)").getAttribute("aria-pressed")).toBe("true");
    expect(api.markRead).toHaveBeenCalledWith("b");
  });

  it("falls back to All when the viewed space is deleted elsewhere", () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-2");
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" })], [work, pro]));
    expect(screen.getByText("Nothing in this space yet.", { exact: false })).toBeTruthy();
    FakeSocket.last?.emit({ type: "spaces_updated", spaces: [work] });
    expect(screen.getByTitle("All (Alt+0)").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("pane").textContent).toBe("a");
  });

  it("creates workspaces in the viewed space by default", async () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-2");
    render(<App />);
    FakeSocket.last?.emit(snapshot([], [work, pro]));
    fireEvent.click(screen.getByText("welcome-create"));
    await waitFor(() => expect(api.createWorkspace).toHaveBeenCalledWith({ engine: "claude", backend: "tmux", space: "sp-2" }));

    fireEvent.click(screen.getByTitle("New Agent or Terminal"));
    const select = screen.getByLabelText<HTMLSelectElement>("Space");
    expect(select.value).toBe("sp-2");
    expect(screen.getByText("Pro (claude: personal)")).toBeTruthy();
    fireEvent.change(select, { target: { value: "sp-1" } });
    fireEvent.click(screen.getByText("Launch"));
    await waitFor(() => expect(api.createWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ space: "sp-1" })));
    await waitFor(() => expect(screen.getByTitle("Work (Alt+1)").getAttribute("aria-pressed")).toBe("true"));
  });

  it("opens the Settings page from the sidebar", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([], [work]));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(await screen.findByText("Working directories")).toBeTruthy();
  });

  it("Escape goes back from Settings to the workspaces", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([], [work]));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull());
  });

  it("closes the launch form with Escape", async () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([], [work]));
    fireEvent.click(screen.getByTitle("New Agent or Terminal"));
    expect(screen.getByText("Launch Agent / Terminal")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText("Launch Agent / Terminal")).toBeNull());
  });

  it("labels a workspace with the session title its agent set, keeping the name on hover", () => {
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("GDN / 2 (t2t)", { title: "Orchestrator plugin" })], [work]));
    const label = within(sidebar()).getByText("Orchestrator plugin");
    expect(label.getAttribute("title")).toBe("GDN / 2 (t2t)");
  });

  it("moves a workspace from the context menu and toasts a failure", async () => {
    vi.mocked(api.moveWorkspaceToSpace).mockRejectedValueOnce(new Error("child agent"));
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a")], [work]));
    fireEvent.contextMenu(within(sidebar()).getByText("a"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Work" }));
    expect(api.moveWorkspaceToSpace).toHaveBeenCalledWith("a", "sp-1");
    expect(await screen.findByText("Could not move workspace")).toBeTruthy();
  });

  it("opens the space dialog for new and existing spaces", () => {
    window.localStorage.setItem("nakhoda.spaceFilter", "sp-1");
    render(<App />);
    FakeSocket.last?.emit(snapshot([ws("a", { spaceId: "sp-1" })], [work]));
    fireEvent.click(screen.getByLabelText("Edit space Work"));
    expect(screen.getByRole("dialog", { name: "Edit space" })).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Close"));
    fireEvent.click(screen.getByLabelText("New space"));
    expect(screen.getByRole("dialog", { name: "New space" })).toBeTruthy();
  });
});
