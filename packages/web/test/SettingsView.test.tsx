import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NakhodaSettings, OpsSnapshot } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    refreshOps: vi.fn(async () => ({ refreshed: true })),
  },
}));
vi.mock("../src/updater", () => ({
  isDesktop: vi.fn(() => false),
  desktopVersion: vi.fn(async () => null),
  requestUpdateCheck: vi.fn(async () => undefined),
}));

const { api } = await import("../src/api");
const updater = await import("../src/updater");
const { SettingsView } = await import("../src/components/SettingsView");

const settings = (over: Partial<NakhodaSettings> = {}): NakhodaSettings => ({
  defaultClaudeAccount: null,
  workdirs: ["/a", "/b"],
  disabledMods: [],
  ...over,
});

const ops = (accounts: string[], defaultAccount: string | null = null) =>
  ({ accountGuard: { availableAccounts: accounts, defaultAccount } }) as unknown as OpsSnapshot;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getSettings).mockResolvedValue(settings());
  vi.mocked(api.updateSettings).mockImplementation(async (patch) => settings(patch));
  vi.mocked(updater.isDesktop).mockReturnValue(false);
});
afterEach(cleanup);

describe("SettingsView", () => {
  it("lists, reorders, removes and adds working directories", async () => {
    render(<SettingsView ops={null} onOpsUpdated={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Move /b up" }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenLastCalledWith({ workdirs: ["/b", "/a"] }));
    fireEvent.click(screen.getByRole("button", { name: "Remove /a" }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenLastCalledWith({ workdirs: ["/b"] }));
    fireEvent.change(screen.getByLabelText("Folder to register"), { target: { value: "~/c" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenLastCalledWith({ workdirs: ["/b", "~/c"] }));
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("Folder to register").value).toBe(""));
  });

  it("keeps the typed folder and shows the daemon's reason when adding fails", async () => {
    vi.mocked(api.updateSettings).mockRejectedValue(new Error("Workdir /x is not accessible"));
    render(<SettingsView ops={null} onOpsUpdated={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Folder to register"), { target: { value: "/x" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/is not accessible/);
    expect(screen.getByLabelText<HTMLInputElement>("Folder to register").value).toBe("/x");
  });

  it("switches a mod off and refreshes ops", async () => {
    const onOpsUpdated = vi.fn();
    render(<SettingsView ops={null} onOpsUpdated={onOpsUpdated} />);
    const infra = await screen.findByRole("switch", { name: /Infra chip/ });
    expect((infra as HTMLInputElement).checked).toBe(true);
    fireEvent.click(infra);
    await waitFor(() => expect(api.updateSettings).toHaveBeenLastCalledWith({ disabledMods: ["infra"] }));
    await waitFor(() => expect(onOpsUpdated).toHaveBeenCalledWith({ refreshed: true }));
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>("switch", { name: /Infra chip/ }).checked).toBe(false));
  });

  it("sets the default Claude account", async () => {
    const onOpsUpdated = vi.fn();
    render(<SettingsView ops={ops(["personal", "work"], "personal")} onOpsUpdated={onOpsUpdated} />);
    const select = screen.getByLabelText<HTMLSelectElement>("Default Claude account");
    expect(select.value).toBe("personal");
    fireEvent.change(select, { target: { value: "work" } });
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ defaultClaudeAccount: "work" }));
    await waitFor(() => expect(onOpsUpdated).toHaveBeenCalled());
  });

  it("explains updates in the browser and offers a check on desktop", async () => {
    const { unmount } = render(<SettingsView ops={null} onOpsUpdated={vi.fn()} />);
    expect(screen.getByText(/Updates install through the desktop app/)).toBeTruthy();
    unmount();
    vi.mocked(updater.isDesktop).mockReturnValue(true);
    vi.mocked(updater.desktopVersion).mockResolvedValue("0.3.0");
    render(<SettingsView ops={null} onOpsUpdated={vi.fn()} />);
    const section = (await screen.findByText("0.3.0")).closest("section")!;
    fireEvent.click(within(section).getByRole("button", { name: /Check for updates/ }));
    expect(updater.requestUpdateCheck).toHaveBeenCalledOnce();
  });

  it("reports a settings load failure", async () => {
    vi.mocked(api.getSettings).mockRejectedValue(new Error("offline"));
    render(<SettingsView ops={null} onOpsUpdated={vi.fn()} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not load settings: offline/);
  });
});
