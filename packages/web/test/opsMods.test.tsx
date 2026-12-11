import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuiltinModId, OpsSnapshot } from "@nakhoda/shared";

vi.mock("../src/api", () => ({ api: { refreshOps: vi.fn(), updateSettings: vi.fn() } }));

const { TopOpsBar } = await import("../src/components/TopOpsBar");
const { OpsDrawer } = await import("../src/components/OpsDrawer");

afterEach(cleanup);

const usage = { h5: 1, d7: 1, h5Reset: null, d7Reset: null, updated: null, cap: 90 };
const snapshot = (disabledMods: BuiltinModId[]): OpsSnapshot =>
  ({
    accountGuard: { accounts: { personal: usage }, activeAccount: "personal", availableAccounts: ["personal"], migrationAvailable: false, defaultAccount: null },
    andon: { lamp: "green", workingCount: 0, blockedCount: 0 },
    bgJobs: [],
    bots: [],
    worktrees: [],
    infra: { kubeContext: "prod-cluster", isProd: false, availableContexts: [], availableGcloudConfigs: [] },
    tools: { tmux: true, claude: true, agy: false },
    disabledMods,
  }) as unknown as OpsSnapshot;

const bar = (ops: OpsSnapshot) =>
  render(
    <TopOpsBar ops={ops} splitMode={false} onToggleSplit={vi.fn()} opsDrawerOpen={false} onToggleOpsDrawer={vi.fn()} onOpsUpdated={vi.fn()} onOpenSettings={vi.fn()} />
  );

describe("mods switched off", () => {
  it("top bar hides the lamp, the infra chip and, with every drawer mod off, the Ops button", () => {
    bar(snapshot([]));
    expect(screen.getByText("All clear")).toBeTruthy();
    expect(screen.getByText("prod-cluster")).toBeTruthy();
    expect(screen.getByText("Ops")).toBeTruthy();
    cleanup();
    bar(snapshot(["andon", "infra", "bgJobs", "bots", "worktrees"]));
    expect(screen.queryByText("All clear")).toBeNull();
    expect(screen.queryByText("prod-cluster")).toBeNull();
    expect(screen.queryByText("Ops")).toBeNull();
  });

  it("drawer shows only the tabs still on, and says so when none are", () => {
    render(<OpsDrawer ops={snapshot(["worktrees"])} onClose={vi.fn()} onRefresh={vi.fn()} onSpawnWorkspace={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /Worktrees/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Bg Jobs/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Bots/ })).toBeTruthy();
    cleanup();
    render(
      <OpsDrawer ops={snapshot(["worktrees", "bgJobs", "bots", "andon"])} onClose={vi.fn()} onRefresh={vi.fn()} onSpawnWorkspace={vi.fn()} />
    );
    expect(screen.getByText(/Every Ops mod is off/)).toBeTruthy();
    expect(screen.getByText("Andon bridge off")).toBeTruthy();
  });
});
