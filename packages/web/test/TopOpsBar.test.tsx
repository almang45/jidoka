import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpsSnapshot } from "@nakhoda/shared";

vi.mock("../src/api", () => ({ api: { refreshOps: vi.fn(async () => ({})) } }));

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

const openAccounts = (snapshot: OpsSnapshot, onOpenSettings = vi.fn()) => {
  render(
    <TopOpsBar
      ops={snapshot}
      splitMode={false}
      onToggleSplit={vi.fn()}
      opsDrawerOpen={false}
      onToggleOpsDrawer={vi.fn()}
      onOpsUpdated={vi.fn()}
      onOpenSettings={onOpenSettings}
    />
  );
  fireEvent.click(screen.getByText(/^(personal|accounts)$/, { selector: "button *" }).closest<HTMLButtonElement>("button")!);
};

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("Account Guard popup", () => {
  it("shows the default account and sends changes to Settings", () => {
    const onOpenSettings = vi.fn();
    openAccounts(ops("personal"), onOpenSettings);
    expect(screen.getByText("Claude (personal) · default")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change in Settings" }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it("says inherit without a default", () => {
    openAccounts(ops(null));
    expect(screen.getByText("inherit")).toBeTruthy();
  });
});

describe("EngineSelect with a default account", () => {
  it("names the default on plain claude", () => {
    render(<EngineSelect value="claude" onChange={vi.fn()} accounts={["personal"]} defaultAccount="personal" ariaLabel="Engine" />);
    expect(screen.getByRole("option", { name: "Claude (default: personal)" })).toBeTruthy();
  });
});
