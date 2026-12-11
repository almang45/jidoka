import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EngineSelect, engineChoices, engineLabel } from "../src/components/EngineSelect";

afterEach(cleanup);

describe("engineLabel", () => {
  it.each([
    ["claude", "Claude (default account)"],
    ["claude:alm", "Claude (alm)"],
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
  it("lists claude, every profile, then agy; shell only when asked", () => {
    expect(engineChoices({ accounts: ["alm", "gdn"] }).map((c) => c.value)).toEqual([
      "claude",
      "claude:alm",
      "claude:gdn",
      "agy",
    ]);
    expect(engineChoices({ accounts: [], shell: true, agy: false }).map((c) => c.value)).toEqual(["claude", "shell"]);
  });

  it("keeps a saved engine whose profile is no longer discovered", () => {
    expect(engineChoices({ accounts: ["alm"] }, "claude:old")[0]).toEqual({
      value: "claude:old",
      label: "Claude (old)",
    });
  });
});

describe("EngineSelect", () => {
  it("renders the choices and reports the picked engine", () => {
    const onChange = vi.fn();
    render(<EngineSelect value="claude" onChange={onChange} accounts={["alm"]} shell ariaLabel="Engine" />);
    const select = screen.getByLabelText("Engine");
    expect([...select.querySelectorAll("option")].map((o) => o.textContent)).toEqual([
      "Claude (default account)",
      "Claude (alm)",
      "Antigravity CLI (agy)",
      "Raw Shell",
    ]);
    fireEvent.change(select, { target: { value: "claude:alm" } });
    expect(onChange).toHaveBeenCalledWith("claude:alm");
  });
});
