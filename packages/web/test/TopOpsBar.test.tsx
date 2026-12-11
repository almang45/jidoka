import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpsSnapshot } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    updateSettings: vi.fn(async () => ({ defaultClaudeAccount: "work" })),
    refreshOps: vi.fn(async () => ({})),
  },
}));

const { api } = await import("../src/api");
const { TopOpsBar } = await import("../src/components/TopOpsBar");
const { EngineSelect } = await import("../src/components/EngineSelect");

const usage = { h5: 10, d7: 20, h5Reset: null, d7Reset: null, updated: null, cap: 90 };

function ops(defaultAccount: string | null, availableAccounts = ["personal", "work"]): OpsSnapshot {
  return {
    accountGuard: {
      accounts: { personal: usage, work: usage },
      activeAccount: "personal",
      availableAccounts,
      migrationAvailable: false,
      defaultAccount,
    },
    andon: { lamp: "green", workingCount: 0, blockedCount: 0 },
    bgJobs: [],
    infra: null,
    tools: { tmux: true, claude: true, agy: false },
  } as unknown as OpsSnapshot;
}

const renderBar = (snapshot: OpsSnapshot, onOpsUpdated = vi.fn()) => {
  render(
    <TopOpsBar
      ops={snapshot}
      splitMode={false}
      onToggleSplit={vi.fn()}
      opsDrawerOpen={false}
      onToggleOpsDrawer={vi.fn()}
      onOpsUpdated={onOpsUpdated}
    />
  );
  fireEvent.click(screen.getByText(/^(personal|accounts)$/, { selector: "button *" }).closest<HTMLButtonElement>("button")!);
  return screen.getByLabelText<HTMLSelectElement>(/Default account for plain/);
};

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("default Claude account picker", () => {
  it("shows the current default and marks it", () => {
    const select = renderBar(ops("personal"));
    expect(select.value).toBe("personal");
    expect(screen.getByText("Claude (personal) · default")).toBeTruthy();
  });

  it("saves a new default and pushes the refreshed ops", async () => {
    const onOpsUpdated = vi.fn();
    const fresh = ops("work");
    vi.mocked(api.refreshOps).mockResolvedValueOnce(fresh);
    const select = renderBar(ops(null), onOpsUpdated);
    expect(select.value).toBe("");
    fireEvent.change(select, { target: { value: "work" } });
    await waitFor(() => expect(onOpsUpdated).toHaveBeenCalledWith(fresh));
    expect(api.updateSettings).toHaveBeenCalledWith({ defaultClaudeAccount: "work" });

    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(api.updateSettings).toHaveBeenLastCalledWith({ defaultClaudeAccount: null }));
  });

  it("keeps an undetected default visible so it can be cleared", async () => {
    const select = renderBar(ops("gone"));
    expect(select.value).toBe("gone");
    expect(screen.getByRole("option", { name: "gone (not detected)" })).toBeTruthy();
    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ defaultClaudeAccount: null }));
  });

  it("still offers the picker when no profile is discovered but a default is set", () => {
    const select = renderBar(ops("gone", []));
    expect(select.value).toBe("gone");
  });

  it("shows a rejected save", async () => {
    vi.mocked(api.updateSettings).mockRejectedValueOnce(new Error('Unknown Claude account "work"'));
    const select = renderBar(ops(null));
    fireEvent.change(select, { target: { value: "work" } });
    expect(await screen.findByText('Unknown Claude account "work"')).toBeTruthy();
  });
});

describe("EngineSelect with a default account", () => {
  it("names the default on plain claude", () => {
    render(<EngineSelect value="claude" onChange={vi.fn()} accounts={["personal"]} defaultAccount="personal" ariaLabel="Engine" />);
    expect(screen.getByRole("option", { name: "Claude (default: personal)" })).toBeTruthy();
  });
});
