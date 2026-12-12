import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/api", () => ({
  api: {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
  },
}));

const { api } = await import("../src/api");
const { WorkdirInput, workdirSuggestions } = await import("../src/components/WorkdirInput");

afterEach(cleanup);
beforeEach(() => {
  vi.mocked(api.getSettings).mockReset().mockResolvedValue({ defaultClaudeAccount: null, workdirs: ["/repo/a"], disabledMods: [] });
  vi.mocked(api.updateSettings).mockReset();
});

const options = () => [...document.querySelectorAll("datalist option")].map((o) => o.getAttribute("value"));

describe("workdirSuggestions", () => {
  it("lists registered folders first and drops duplicates and blanks", () => {
    expect(workdirSuggestions(["/b", "/a"], ["/a", "", "/c"])).toEqual(["/b", "/a", "/c"]);
  });
});

describe("WorkdirInput", () => {
  it("suggests registered and recent folders and shows a registered one as bookmarked", async () => {
    render(<WorkdirInput value="/repo/a/" onChange={vi.fn()} recent={["/home/x"]} />);
    await waitFor(() => expect(options()).toEqual(["/repo/a", "/home/x"]));
    expect(screen.getByRole("button", { name: "Remove from registered folders" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("registers the typed folder and shows it as the daemon stored it", async () => {
    vi.mocked(api.updateSettings).mockResolvedValue({ defaultClaudeAccount: null, workdirs: ["/repo/a", "/Users/me/b"], disabledMods: [] });
    const onChange = vi.fn();
    render(<WorkdirInput value="~/b" onChange={onChange} />);
    await waitFor(() => expect(options()).toEqual(["/repo/a"]));
    fireEvent.click(screen.getByRole("button", { name: "Register this folder" }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ workdirs: ["/repo/a", "~/b"] }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("/Users/me/b"));
  });

  it("removes a registered folder", async () => {
    vi.mocked(api.updateSettings).mockResolvedValue({ defaultClaudeAccount: null, workdirs: [], disabledMods: [] });
    render(<WorkdirInput value="/repo/a" onChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove from registered folders" }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ workdirs: [] }));
    await waitFor(() => expect(options()).toEqual([]));
  });

  it("shows why a folder could not be registered", async () => {
    vi.mocked(api.updateSettings).mockRejectedValue(new Error("Workdir /nope is not accessible"));
    render(<WorkdirInput value="/nope" onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Register this folder" }));
    expect(await screen.findByText("Workdir /nope is not accessible")).toBeTruthy();
  });

  it("disables registering an empty value and reports a failed load", async () => {
    vi.mocked(api.getSettings).mockRejectedValue(new Error("offline"));
    render(<WorkdirInput value="  " onChange={vi.fn()} />);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Register this folder" }).disabled).toBe(true);
    expect(await screen.findByText(/Could not load registered folders: offline/)).toBeTruthy();
  });
});
