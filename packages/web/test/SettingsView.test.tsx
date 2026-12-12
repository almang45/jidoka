import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NakhodaSettings, OpsSnapshot } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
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
    render(<SettingsView ops={null} />);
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
    render(<SettingsView ops={null} />);
    fireEvent.change(await screen.findByLabelText("Folder to register"), { target: { value: "/x" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/is not accessible/);
    expect(screen.getByLabelText<HTMLInputElement>("Folder to register").value).toBe("/x");
  });

  it("switches a mod off", async () => {
    render(<SettingsView ops={null} />);
    const infra = await screen.findByRole("switch", { name: /Infra chip/ });
    expect((infra as HTMLInputElement).checked).toBe(true);
    fireEvent.click(infra);
    await waitFor(() => expect(api.updateSettings).toHaveBeenLastCalledWith({ disabledMods: ["infra"] }));
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>("switch", { name: /Infra chip/ }).checked).toBe(false));
  });

  it("sets and clears the default Claude account", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(settings({ defaultClaudeAccount: "personal" }));
    render(<SettingsView ops={ops(["personal", "work"])} />);
    const select = await screen.findByLabelText<HTMLSelectElement>("Default Claude account");
    expect(select.value).toBe("personal");
    fireEvent.change(select, { target: { value: "work" } });
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ defaultClaudeAccount: "work" }));
    await waitFor(() => expect(select.value).toBe("work"));
    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(api.updateSettings).toHaveBeenLastCalledWith({ defaultClaudeAccount: null }));
  });

  it("keeps an undetected default visible so it can be cleared", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(settings({ defaultClaudeAccount: "gone" }));
    render(<SettingsView ops={ops([])} />);
    const select = await screen.findByLabelText<HTMLSelectElement>("Default Claude account");
    expect(select.value).toBe("gone");
    expect(screen.getByRole("option", { name: "gone (not detected)" })).toBeTruthy();
  });

  it("blocks a second change until the first is saved, so it cannot undo it", async () => {
    let finish: (value: NakhodaSettings) => void = () => undefined;
    vi.mocked(api.updateSettings).mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    render(<SettingsView ops={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove /a" }));
    const removeB = screen.getByRole<HTMLButtonElement>("button", { name: "Remove /b" });
    expect(removeB.disabled).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("switch", { name: /Infra chip/ }).disabled).toBe(true);
    finish(settings({ workdirs: ["/b"] }));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Remove /b" }).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Remove /b" }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenLastCalledWith({ workdirs: [] }));
  });

  it("explains updates in the browser and offers a check on desktop", async () => {
    const { unmount } = render(<SettingsView ops={null} />);
    expect(screen.getByText(/Updates install through the desktop app/)).toBeTruthy();
    unmount();
    vi.mocked(updater.isDesktop).mockReturnValue(true);
    vi.mocked(updater.desktopVersion).mockResolvedValue("0.3.0");
    render(<SettingsView ops={null} />);
    const section = (await screen.findByText("0.3.0")).closest("section")!;
    fireEvent.click(within(section).getByRole("button", { name: /Check for updates/ }));
    expect(updater.requestUpdateCheck).toHaveBeenCalledOnce();
  });

  it("reports a settings load failure", async () => {
    vi.mocked(api.getSettings).mockRejectedValue(new Error("offline"));
    render(<SettingsView ops={null} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not load settings: offline/);
  });
});
