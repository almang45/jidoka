import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EngineSelect, engineChoices, engineLabel, preferredEngine, useEngineChoice } from "../src/components/EngineSelect";

afterEach(cleanup);

describe("engineLabel", () => {
  it.each([
    ["claude", "Claude (default account)"],
    ["claude:personal", "Claude (personal)"],
    ["agy", "Antigravity CLI (agy)"],
    ["shell", "Raw Shell"],
  ] as const)("labels %s", (engine, label) => {
    expect(engineLabel(engine)).toBe(label);
  });

  it("uses a custom shell label", () => {
    expect(engineLabel("shell", "Shell command")).toBe("Shell command");
  });
});

describe("engineChoices", () => {
  it("lists every profile (plain claude only without one), then agy; shell only when asked", () => {
    expect(engineChoices({ accounts: ["personal", "work"] }).map((c) => c.value)).toEqual([
      "claude:personal",
      "claude:work",
      "agy",
    ]);
    expect(engineChoices({ accounts: [], shell: true, agy: false }).map((c) => c.value)).toEqual(["claude", "shell"]);
  });

  it("keeps a saved engine whose profile is no longer discovered", () => {
    expect(engineChoices({ accounts: ["personal"] }, "claude:old")[0]).toEqual({
      value: "claude:old",
      label: "Claude (old)",
    });
  });
});

describe("preferredEngine", () => {
  it("starts on the default account, else the first profile, else plain claude", () => {
    expect(preferredEngine(["personal", "work"], "work")).toBe("claude:work");
    expect(preferredEngine(["personal", "work"], null)).toBe("claude:personal");
    expect(preferredEngine(["personal"], "gone")).toBe("claude:personal");
    expect(preferredEngine([], null)).toBe("claude");
  });
});

describe("useEngineChoice", () => {
  it("follows the accounts until the user picks, and treats plain claude as no pick", () => {
    const { result, rerender } = renderHook(({ accounts }) => useEngineChoice(accounts, null), {
      initialProps: { accounts: [] as string[] },
    });
    expect(result.current[0]).toBe("claude");
    rerender({ accounts: ["personal"] });
    expect(result.current[0]).toBe("claude:personal");
    act(() => result.current[1]("agy"));
    expect(result.current[0]).toBe("agy");
    act(() => result.current[1]("claude"));
    expect(result.current[0]).toBe("claude:personal");
  });
});

describe("EngineSelect", () => {
  it("offers plain claude without a discovered profile", () => {
    render(<EngineSelect value="claude" onChange={vi.fn()} accounts={[]} ariaLabel="Engine" />);
    expect([...screen.getByLabelText("Engine").querySelectorAll("option")].map((o) => o.textContent)).toEqual([
      "Claude (default account)",
      "Antigravity CLI (agy)",
    ]);
  });

  it("hides plain claude once profiles exist", () => {
    render(<EngineSelect value="claude:personal" onChange={vi.fn()} accounts={["personal", "work"]} ariaLabel="Engine" />);
    expect([...screen.getByLabelText("Engine").querySelectorAll("option")].map((o) => o.textContent)).toEqual([
      "Claude (personal)",
      "Claude (work)",
      "Antigravity CLI (agy)",
    ]);
  });

  it("keeps a saved plain claude selectable and reports the picked engine", () => {
    const onChange = vi.fn();
    render(<EngineSelect value="claude" onChange={onChange} accounts={["personal"]} shell ariaLabel="Engine" />);
    const select = screen.getByLabelText("Engine");
    expect([...select.querySelectorAll("option")].map((o) => o.textContent)).toEqual([
      "Claude (default account)",
      "Claude (personal)",
      "Antigravity CLI (agy)",
      "Raw Shell",
    ]);
    fireEvent.change(select, { target: { value: "claude:personal" } });
    expect(onChange).toHaveBeenCalledWith("claude:personal");
  });
});
