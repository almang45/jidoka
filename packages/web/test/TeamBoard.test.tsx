import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamJob, TeamMember } from "@jidoka/shared";

vi.mock("../src/api", () => ({
  api: {
    listTemplates: vi.fn(async () => [{ slug: "reviewer", name: "Reviewer", description: "Reviews code" }]),
    addTeamMember: vi.fn(async () => ({})),
    addJob: vi.fn(async () => ({})),
    startJob: vi.fn(async () => ({})),
    reviewJob: vi.fn(async () => ({})),
    getMemberMemory: vi.fn(async () => ({ path: "/m/lead.md", content: "remember this" })),
    saveMemberMemory: vi.fn(async () => ({ ok: true })),
  },
}));

const { api } = await import("../src/api");
const { TeamBoard } = await import("../src/components/TeamBoard");

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const lead = {
  id: "member-lead",
  name: "Lead",
  role: "Coordinator",
  avatarColor: "#6366f1",
  engine: "claude",
  defaultCwd: "/repo",
  memoryPath: "/m/lead.md",
  createdAt: 0,
  usage,
} as unknown as TeamMember;

const job = (id: string, status: TeamJob["status"], over: Partial<TeamJob> = {}): TeamJob => ({
    id,
    title: `Job ${id}`,
    instructions: `Do ${id}`,
    memberId: lead.id,
    cwd: "/repo",
    status,
    createdAt: 0,
    updatedAt: 0,
    usage,
  ...over,
});

const onOpenWorkspace = vi.fn();
const renderBoard = (jobs: TeamJob[] = []) =>
  render(<TeamBoard members={[lead]} jobs={jobs} onOpenWorkspace={onOpenWorkspace} accounts={[]} defaultAccount={null} />);

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("TeamBoard", () => {
  it("places jobs in their columns and opens a job's workspace", () => {
    renderBoard([job("a", "todo"), job("b", "done", { resultSummary: "Shipped", workspaceId: "ws-9" })]);
    expect(screen.getByText("Queued")).toBeTruthy();
    expect(screen.getByText("Job a")).toBeTruthy();
    expect(screen.getByText("Shipped")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Open chat/ }));
    expect(onOpenWorkspace).toHaveBeenCalledWith("ws-9");
  });

  it("approves, sends back with feedback and retries jobs", async () => {
    renderBoard([job("r", "review"), job("f", "failed")]);
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await waitFor(() => expect(api.reviewJob).toHaveBeenCalledWith("r", "approve"));

    fireEvent.click(screen.getByRole("button", { name: /Send Back/ }));
    const send = screen.getByRole("button", { name: "Send Feedback" });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("What should be fixed?"), { target: { value: " tests fail " } });
    fireEvent.click(send);
    await waitFor(() => expect(api.reviewJob).toHaveBeenCalledWith("r", "send_back", "tests fail"));
    await waitFor(() => expect(screen.queryByPlaceholderText("What should be fixed?")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
    await waitFor(() => expect(api.startJob).toHaveBeenCalledWith("f"));
  });

  it("shows a job action error and dismisses it", async () => {
    vi.mocked(api.startJob).mockRejectedValueOnce(new Error("member busy"));
    renderBoard([job("f", "failed")]);
    fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
    await waitFor(() => expect(screen.getByText("member busy")).toBeTruthy());
    fireEvent.click(screen.getByTitle("Dismiss"));
    expect(screen.queryByText("member busy")).toBeNull();
  });

  it("adds a member from a template and reports failures", async () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: /Add Member/ }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Reviewer/ })).toBeTruthy());
    fireEvent.change(screen.getByPlaceholderText(/Name \(e.g./), { target: { value: " Sari " } });
    fireEvent.change(screen.getByDisplayValue("No role template"), { target: { value: "reviewer" } });
    fireEvent.change(screen.getByPlaceholderText("Default workspace folder (optional)"), { target: { value: "/work" } });

    vi.mocked(api.addTeamMember).mockRejectedValueOnce(new Error("name taken"));
    fireEvent.click(screen.getByRole("button", { name: "Add Team Member" }));
    await waitFor(() => expect(screen.getByText("name taken")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Add Team Member" }));
    await waitFor(() =>
      expect(api.addTeamMember).toHaveBeenLastCalledWith(
        expect.objectContaining({ name: "Sari", templateSlug: "reviewer", defaultCwd: "/work", role: undefined })
      )
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Add Team Member" })).toBeNull());
  });

  it("reports a template load failure", async () => {
    vi.mocked(api.listTemplates).mockRejectedValueOnce(new Error("offline"));
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: /Add Member/ }));
    await waitFor(() => expect(screen.getByText("Could not load role templates: offline")).toBeTruthy());
  });

  it("dispatches a job to a member, in a worktree when asked", async () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: /New Job/ }));
    fireEvent.change(screen.getByPlaceholderText("Job title"), { target: { value: "Fix auth" } });
    fireEvent.change(screen.getByPlaceholderText(/Detailed instructions/), { target: { value: "Check refresh" } });
    fireEvent.click(screen.getByRole("checkbox"));

    vi.mocked(api.addJob).mockRejectedValueOnce(new Error("no such member"));
    fireEvent.click(screen.getByRole("button", { name: "Dispatch Job" }));
    await waitFor(() => expect(screen.getByText("no such member")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Dispatch Job" }));
    await waitFor(() =>
      expect(api.addJob).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Fix auth", instructions: "Check refresh", memberId: "member-lead", worktree: true })
      )
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Dispatch Job" })).toBeNull());
  });

  it("loads, edits and saves a member's memory", async () => {
    renderBoard();
    fireEvent.click(screen.getByTitle("Edit Member Memory"));
    const text = await screen.findByDisplayValue("remember this");
    fireEvent.change(text, { target: { value: "updated" } });

    vi.mocked(api.saveMemberMemory).mockRejectedValueOnce(new Error("disk full"));
    fireEvent.click(screen.getByRole("button", { name: "Save Memory" }));
    await waitFor(() => expect(screen.getByText(/disk full/)).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Save Memory" }));
    await waitFor(() => expect(api.saveMemberMemory).toHaveBeenLastCalledWith("member-lead", "updated"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save Memory" })).toBeNull());
  });

  it("blocks saving when memory could not be loaded", async () => {
    vi.mocked(api.getMemberMemory).mockRejectedValueOnce(new Error("unreadable"));
    renderBoard();
    fireEvent.click(screen.getByTitle("Edit Member Memory"));
    await waitFor(() => expect(screen.getByText(/unreadable/)).toBeTruthy());
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save Memory" }).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Save Memory" })).toBeNull();
  });
});
