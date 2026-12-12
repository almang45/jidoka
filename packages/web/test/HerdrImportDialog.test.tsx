import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HerdrTerminal, HerdrTerminalList } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    listHerdrTerminals: vi.fn(),
    importHerdrTerminal: vi.fn(),
  },
}));

const { api } = await import("../src/api");
const { HerdrImportDialog } = await import("../src/components/HerdrImportDialog");

const terminal = (over: Partial<HerdrTerminal>): HerdrTerminal => ({
  address: "a1",
  name: null,
  title: null,
  agent: "claude-code",
  cwd: null,
  status: null,
  where: null,
  importedAs: null,
  ...over,
});

const listOf = (...terminals: HerdrTerminal[]): HerdrTerminalList => ({ available: true, terminals });

function renderDialog() {
  const onClose = vi.fn();
  const onOpenWorkspace = vi.fn();
  render(<HerdrImportDialog onClose={onClose} onOpenWorkspace={onOpenWorkspace} />);
  return { onClose, onOpenWorkspace };
}

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

describe("HerdrImportDialog", () => {
  it("lists live terminals with their details", async () => {
    vi.mocked(api.listHerdrTerminals).mockResolvedValue(
      listOf(terminal({ address: "a1", name: "api", status: "working", cwd: "/repo" }), terminal({ address: "b2", where: "main / 2", agent: "bash" }))
    );
    renderDialog();
    expect(await screen.findByText("claude-code · working · /repo")).toBeTruthy();
    expect(screen.getByText("main / 2")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Import" })).toHaveLength(2);
  });

  it("leads with the session title and keeps the location beside it", async () => {
    vi.mocked(api.listHerdrTerminals).mockResolvedValue(
      listOf(terminal({ address: "t2t", title: "Orchestrator plugin", where: "GDN / 2", status: "done" }))
    );
    renderDialog();
    expect(await screen.findByText("Orchestrator plugin")).toBeTruthy();
    expect(screen.getByText("GDN / 2 · claude-code · done")).toBeTruthy();
  });

  it("keeps a name given in Herdr over the program's title", async () => {
    vi.mocked(api.listHerdrTerminals).mockResolvedValue(
      listOf(terminal({ address: "t2t", name: "api", title: "Orchestrator plugin", where: "GDN / 2" }))
    );
    renderDialog();
    expect(await screen.findByText("api")).toBeTruthy();
    expect(screen.queryByText("Orchestrator plugin")).toBeNull();
  });

  it("imports a terminal, opens the new workspace and closes", async () => {
    vi.mocked(api.listHerdrTerminals).mockResolvedValue(listOf(terminal({ address: "a1", name: "api" })));
    vi.mocked(api.importHerdrTerminal).mockResolvedValue({ id: "ws-9" } as Awaited<ReturnType<typeof api.importHerdrTerminal>>);
    const { onClose, onOpenWorkspace } = renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    await waitFor(() => expect(onOpenWorkspace).toHaveBeenCalledWith("ws-9"));
    expect(api.importHerdrTerminal).toHaveBeenCalledWith("a1");
    expect(onClose).toHaveBeenCalled();
  });

  it("opens the workspace of an already imported terminal", async () => {
    vi.mocked(api.listHerdrTerminals).mockResolvedValue(listOf(terminal({ importedAs: "ws-1" })));
    const { onClose, onOpenWorkspace } = renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    expect(onOpenWorkspace).toHaveBeenCalledWith("ws-1");
    expect(onClose).toHaveBeenCalled();
    expect(api.importHerdrTerminal).not.toHaveBeenCalled();
  });

  it("says why when hc is unavailable, and when nothing is live", async () => {
    vi.mocked(api.listHerdrTerminals)
      .mockResolvedValueOnce({ available: false, error: "hc not found on PATH", terminals: [] })
      .mockResolvedValueOnce(listOf());
    renderDialog();
    expect(await screen.findByText("hc not found on PATH")).toBeTruthy();
    fireEvent.click(screen.getByTitle("Refresh"));
    expect(await screen.findByText("No live Herdr terminals.")).toBeTruthy();
  });

  it("shows list and import failures", async () => {
    vi.mocked(api.listHerdrTerminals)
      .mockRejectedValueOnce(new Error("daemon down"))
      .mockRejectedValueOnce("boom")
      .mockResolvedValueOnce(listOf(terminal({})));
    vi.mocked(api.importHerdrTerminal).mockRejectedValue(new Error("terminal a1 is gone"));
    const { onClose } = renderDialog();
    expect(await screen.findByText("daemon down")).toBeTruthy();
    fireEvent.click(screen.getByTitle("Refresh"));
    expect(await screen.findByText("boom")).toBeTruthy();
    fireEvent.click(screen.getByTitle("Refresh"));
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    expect(await screen.findByText("terminal a1 is gone")).toBeTruthy();
    fireEvent.click(screen.getByTitle("Close"));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
