import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillEntry, SkillManagerState } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    getSkills: vi.fn(),
    getSkillManager: vi.fn(),
    checkSkillUpdates: vi.fn(),
    installSkill: vi.fn(),
    updateSkills: vi.fn(),
    syncSkills: vi.fn(),
    removeSkill: vi.fn(),
  },
}));

const { api } = await import("../src/api");
const { SkillsPanel, canRemove, skillFolder } = await import("../src/components/SkillsPanel");

const SKILLS: SkillEntry[] = [
  { name: "pdf", description: "PDF tools", path: "/h/.config/skillshare/skills/pdf-tools/SKILL.md", source: "skillshare" },
  { name: "ask", description: "Ask git-ai", path: "/h/.agents/skills/ask/SKILL.md", source: "agents" },
  { name: "mine", description: "Local", path: "/data/skills/mine/SKILL.md", source: "nakhoda" },
];
const READY: SkillManagerState = { skillshare: true, nakhodaSkillsDir: "/data/skills" };

const card = (name: string): HTMLElement => screen.getByText(name, { selector: "span.font-mono" }).closest("div.rounded-lg") as HTMLElement;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.getSkills).mockResolvedValue(SKILLS);
  vi.mocked(api.getSkillManager).mockResolvedValue(READY);
});
afterEach(cleanup);

describe("skill helpers", () => {
  it("names skillshare skills by folder and allows removal only for owned sources", () => {
    expect(skillFolder(SKILLS[0])).toBe("pdf-tools");
    expect(skillFolder({ ...SKILLS[0], path: "SKILL.md" })).toBe("pdf");
    expect(SKILLS.map(canRemove)).toEqual([true, false, true]);
    expect(canRemove({ ...SKILLS[0], path: "/h/.config/skillshare/skills/_team/SKILL.md" })).toBe(true);
    expect(canRemove({ ...SKILLS[0], path: "/h/.config/skillshare/skills/my skill/SKILL.md" })).toBe(false);
  });
});

describe("SkillsPanel", () => {
  it("lists skills with actions only where Nakhoda can act", async () => {
    render(<SkillsPanel />);
    expect(await screen.findByText("PDF tools")).toBeTruthy();
    expect(within(card("pdf")).getByRole("button", { name: "Update" })).toBeTruthy();
    expect(within(card("ask")).queryByRole("button")).toBeNull();
    expect(within(card("mine")).queryByRole("button", { name: "Update" })).toBeNull();
    expect(within(card("mine")).getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(screen.getByText("/data/skills")).toBeTruthy();
  });

  it("adds a skill from a source and reloads", async () => {
    vi.mocked(api.installSkill).mockResolvedValue({ action: "install", message: "Installed xlsx", synced: true });
    render(<SkillsPanel />);
    const input = await screen.findByLabelText("Skill source");
    await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
    fireEvent.change(input, { target: { value: " anthropics/skills/skills/xlsx " } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Installed xlsx")).toBeTruthy();
    expect(api.installSkill).toHaveBeenCalledWith("anthropics/skills/skills/xlsx");
    expect((input as HTMLInputElement).value).toBe("");
    expect(api.getSkills).toHaveBeenCalledTimes(2);
  });

  it("keeps the source and shows skillshare's reason when an install fails", async () => {
    vi.mocked(api.installSkill).mockRejectedValue(new Error("skillshare install failed: source path does not exist"));
    render(<SkillsPanel />);
    const input = await screen.findByLabelText("Skill source");
    await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
    fireEvent.change(input, { target: { value: "~/nope" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(await screen.findByText("skillshare install failed: source path does not exist")).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe("~/nope");
  });

  it("checks updates, then updates one skill by its folder or all of them", async () => {
    vi.mocked(api.checkSkillUpdates).mockResolvedValue([{ name: "pdf-tools", status: "update_available", message: "abc → def" }]);
    vi.mocked(api.updateSkills).mockResolvedValue({ action: "update", message: "Updated 1 skill, skipped 0", synced: true });
    render(<SkillsPanel />);
    await screen.findByText("PDF tools");
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Check updates" }).disabled).toBe(false));

    fireEvent.click(screen.getByRole("button", { name: "Check updates" }));
    expect(await screen.findByText("1 update available")).toBeTruthy();
    expect(within(card("pdf")).getByText("update available").getAttribute("title")).toBe("abc → def");

    fireEvent.click(within(card("pdf")).getByRole("button", { name: "Update" }));
    await waitFor(() => expect(api.updateSkills).toHaveBeenCalledWith("pdf-tools"));
    expect(await screen.findByText("Updated 1 skill, skipped 0")).toBeTruthy();
    expect(within(card("pdf")).queryByText("update available")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Check updates" }));
    expect(await within(card("pdf")).findByText("update available")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Update all" }));
    await waitFor(() => expect(api.updateSkills).toHaveBeenLastCalledWith());
    await waitFor(() => expect(within(card("pdf")).queryByText("update available")).toBeNull());
  });

  it("reports an up-to-date check, a check failure and an unsynced change", async () => {
    vi.mocked(api.checkSkillUpdates).mockResolvedValueOnce([{ name: "pdf-tools", status: "up_to_date" }]).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(api.syncSkills).mockResolvedValue({ action: "sync", message: "Synced to 0 targets", synced: false });
    render(<SkillsPanel />);
    const check = await screen.findByRole("button", { name: "Check updates" });
    await waitFor(() => expect((check as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(check);
    expect(await screen.findByText("Everything is up to date")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check updates" }));
    expect(await screen.findByText("offline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    expect(await screen.findByText("Synced to 0 targets (not synced)")).toBeTruthy();
  });

  it("asks before removing, can be cancelled, and shows progress", async () => {
    let finish: (() => void) | undefined;
    vi.mocked(api.removeSkill).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ action: "remove", message: "Deleted /data/skills/mine", synced: false });
        })
    );
    render(<SkillsPanel />);
    await screen.findByText("Local");
    fireEvent.click(within(card("mine")).getByRole("button", { name: "Remove" }));
    fireEvent.click(within(card("mine")).getByRole("button", { name: "Cancel" }));
    expect(api.removeSkill).not.toHaveBeenCalled();
    fireEvent.click(within(card("mine")).getByRole("button", { name: "Remove" }));
    fireEvent.click(within(card("mine")).getByRole("button", { name: "Remove mine" }));
    expect(await within(card("mine")).findByRole("button", { name: "Removing…" })).toBeTruthy();
    finish?.();
    expect(await screen.findByText("Deleted /data/skills/mine")).toBeTruthy();
    expect(api.removeSkill).toHaveBeenCalledWith("mine");
  });

  it("offers no actions for skillshare folders it cannot name", async () => {
    vi.mocked(api.getSkills).mockResolvedValue([
      { name: "odd", description: "Odd folder", path: "/h/.config/skillshare/skills/odd@1/SKILL.md", source: "skillshare" },
    ]);
    render(<SkillsPanel />);
    await screen.findByText("Odd folder");
    expect(within(card("odd")).queryByRole("button")).toBeNull();
  });

  it("explains a missing skillshare and keeps Nakhoda's own skills removable", async () => {
    vi.mocked(api.getSkillManager).mockResolvedValue({ skillshare: false, error: "The skillshare CLI is not installed", nakhodaSkillsDir: "/data/skills" });
    render(<SkillsPanel />);
    expect(await screen.findByText(/The skillshare CLI is not installed/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Sync" }).disabled).toBe(true);
    expect(within(card("pdf")).getByRole<HTMLButtonElement>("button", { name: "Remove" }).disabled).toBe(true);
    expect(within(card("mine")).getByRole<HTMLButtonElement>("button", { name: "Remove" }).disabled).toBe(false);
  });

  it("shows load failures, including on a manual reload", async () => {
    vi.mocked(api.getSkills).mockRejectedValueOnce(new Error("daemon down")).mockResolvedValueOnce([]).mockRejectedValueOnce("still down");
    render(<SkillsPanel />);
    expect(await screen.findByText("daemon down")).toBeTruthy();
    fireEvent.click(screen.getByTitle("Reload list"));
    expect(await screen.findByText("No skills discovered yet.")).toBeTruthy();
    expect(screen.queryByText("daemon down")).toBeNull();
    fireEvent.click(screen.getByTitle("Reload list"));
    expect(await screen.findByText("still down")).toBeTruthy();
  });
});
