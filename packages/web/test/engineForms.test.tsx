import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledPrompt } from "@jidoka/shared";

vi.mock("../src/api", () => ({
  api: {
    listTemplates: vi.fn(async () => []),
    addTeamMember: vi.fn(async () => ({})),
    getSkills: vi.fn(async () => []),
    getSkillManager: vi.fn(async () => ({ skillshare: false, jidokaSkillsDir: "/data/skills" })),
    getChannels: vi.fn(async () => ({ channels: [], configPath: "/x/channels.json", errors: [] })),
    addSchedule: vi.fn(async () => ({})),
    updateSchedule: vi.fn(async () => ({})),
  },
}));

const { api } = await import("../src/api");
const { TeamBoard } = await import("../src/components/TeamBoard");
const { SchedulesSkillsView } = await import("../src/components/SchedulesSkillsView");
const { ScheduleEditor } = await import("../src/components/ScheduleEditor");

const schedule: ScheduledPrompt = {
  id: "sched-1",
  name: "nightly",
  cron: "0 3 * * *",
  prompt: "p",
  engine: "claude:old",
  cwd: "/repo",
  enabled: true,
};

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("account choices in engine forms", () => {
  it("Add Member offers each profile and adds on the picked one", async () => {
    render(<TeamBoard members={[]} jobs={[]} onOpenWorkspace={vi.fn()} accounts={["personal", "work"]} defaultAccount={null} />);
    fireEvent.click(screen.getByRole("button", { name: /Add Member/ }));
    const engine = screen.getByLabelText("Engine");
    expect([...engine.querySelectorAll("option")].map((o) => o.getAttribute("value"))).toEqual([
      "claude",
      "claude:personal",
      "claude:work",
      "agy",
    ]);
    fireEvent.change(engine, { target: { value: "claude:work" } });
    fireEvent.change(screen.getByPlaceholderText(/Name/), { target: { value: "Budi" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Team Member" }));
    await waitFor(() => expect(api.addTeamMember).toHaveBeenCalledWith(expect.objectContaining({ name: "Budi", engine: "claude:work" })));
  });

  it("the schedule form adds on the picked profile", async () => {
    render(<SchedulesSkillsView schedules={[]} accounts={["personal"]} defaultAccount={null} />);
    fireEvent.change(screen.getByPlaceholderText(/Schedule name/), { target: { value: "triage" } });
    fireEvent.change(screen.getByPlaceholderText(/Prompt to execute/), { target: { value: "check PRs" } });
    fireEvent.change(screen.getByLabelText("Engine"), { target: { value: "claude:personal" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Schedule/ }));
    await waitFor(() =>
      expect(api.addSchedule).toHaveBeenCalledWith(expect.objectContaining({ name: "triage", engine: "claude:personal" }))
    );
  });

  it("the schedule editor keeps a vanished profile and sends a changed engine", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(<ScheduleEditor schedule={schedule} channels={[]} accounts={["personal"]} defaultAccount={null} onSubmit={onSubmit} onClose={vi.fn()} />);
    const engine = screen.getByLabelText("Engine");
    expect((engine as HTMLSelectElement).value).toBe("claude:old");
    fireEvent.change(engine, { target: { value: "claude:personal" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ engine: "claude:personal" }));
  });
});
