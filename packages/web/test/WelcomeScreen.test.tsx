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

  it("falls back to the default when the picked profile is no longer discovered", async () => {
    const onCreate = vi.fn(async () => undefined);
    const { rerender } = render(<WelcomeScreen accounts={["personal", "work"]} onCreate={onCreate} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "work" } });
    rerender(<WelcomeScreen accounts={["personal"]} onCreate={onCreate} />);
    expect(screen.getByRole<HTMLSelectElement>("combobox").value).toBe("");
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

  it("names the default account on the default choice", () => {
    render(<WelcomeScreen accounts={["personal"]} defaultAccount="personal" onCreate={vi.fn()} />);
    expect(screen.getByRole("option", { name: "default (personal)" })).toBeTruthy();
  });

  it("shows a failed launch instead of dropping it", async () => {
    render(<WelcomeScreen accounts={[]} onCreate={vi.fn(async () => Promise.reject(new Error("tmux missing")))} />);
    fireEvent.click(screen.getByRole("button", { name: "+ Claude Tmux" }));
    expect(await screen.findByText("tmux missing")).toBeTruthy();
  });
});
