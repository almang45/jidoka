import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WelcomeScreen, welcomeLaunchers } from "../src/components/WelcomeScreen";

afterEach(cleanup);

describe("welcomeLaunchers", () => {
  it("puts the picked account on both Claude launchers only", () => {
    expect(welcomeLaunchers("work").map((l) => [l.engine, l.backend])).toEqual([
      ["claude:work", "tmux"],
      ["claude:work", "chat"],
      ["agy", "tmux"],
      ["shell", "tmux"],
    ]);
    expect(welcomeLaunchers("")[0].engine).toBe("claude");
  });
});

describe("WelcomeScreen", () => {
  it("hides the account picker when no profiles are discovered", () => {
    render(<WelcomeScreen accounts={[]} onCreate={vi.fn()} />);
    expect(screen.queryByText("Claude account")).toBeNull();
  });

  it("launches with the picked account and explains Tmux vs Chat", async () => {
    const onCreate = vi.fn(async () => undefined);
    render(<WelcomeScreen accounts={["personal", "work"]} onCreate={onCreate} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "personal" } });
    const chat = screen.getByRole("button", { name: "+ Claude Chat (personal)" });
    expect(chat.getAttribute("title")).toMatch(/tools that need permission are refused/);
    fireEvent.click(chat);
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith("claude:personal", "chat"));
    fireEvent.click(screen.getByRole("button", { name: "+ Tmux Shell" }));
    await waitFor(() => expect(onCreate).toHaveBeenLastCalledWith("shell", "tmux"));
  });

  it("falls back to the default account when the picked profile is no longer discovered", async () => {
    const onCreate = vi.fn(async () => undefined);
    const { rerender } = render(<WelcomeScreen accounts={["personal", "work"]} defaultAccount="personal" onCreate={onCreate} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "work" } });
    rerender(<WelcomeScreen accounts={["personal"]} defaultAccount="personal" onCreate={onCreate} />);
    expect(screen.getByRole<HTMLSelectElement>("combobox").value).toBe("personal");
    fireEvent.click(screen.getByRole("button", { name: "+ Claude Tmux (personal)" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith("claude:personal", "tmux"));
  });

  it("starts on the first profile without a default, and on plain claude without any", async () => {
    const onCreate = vi.fn(async () => undefined);
    const { rerender } = render(<WelcomeScreen accounts={["personal", "work"]} onCreate={onCreate} />);
    expect(screen.getByRole<HTMLSelectElement>("combobox").value).toBe("personal");
    rerender(<WelcomeScreen accounts={[]} onCreate={onCreate} />);
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "+ Claude Tmux" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith("claude", "tmux"));
  });

  it("offers Herdr import only when wired", () => {
    const onImportHerdr = vi.fn();
    const { rerender } = render(<WelcomeScreen accounts={[]} onCreate={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Import from Herdr…" })).toBeNull();
    rerender(<WelcomeScreen accounts={[]} onCreate={vi.fn()} onImportHerdr={onImportHerdr} />);
    fireEvent.click(screen.getByRole("button", { name: "Import from Herdr…" }));
    expect(onImportHerdr).toHaveBeenCalledOnce();
  });

  it("marks the default account and offers no separate default choice", () => {
    render(<WelcomeScreen accounts={["personal", "work"]} defaultAccount="work" onCreate={vi.fn()} />);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["personal", "work (default)"]);
    expect(screen.getByRole<HTMLSelectElement>("combobox").value).toBe("work");
  });

  it("shows a failed launch instead of dropping it", async () => {
    render(<WelcomeScreen accounts={[]} onCreate={vi.fn(async () => Promise.reject(new Error("tmux missing")))} />);
    fireEvent.click(screen.getByRole("button", { name: "+ Claude Tmux" }));
    expect(await screen.findByText("tmux missing")).toBeTruthy();
  });
});
