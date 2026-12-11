import { describe, expect, it } from "vitest";
import { SCREEN_RULES, engineFamily, evaluateScreenRules, screenTail } from "../src/agentStatus/screenRules.js";

describe("screen rules", () => {
  it("has unique rule ids", () => {
    const ids = SCREEN_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("maps engines to rule families", () => {
    expect(engineFamily("claude")).toBe("claude");
    expect(engineFamily("claude:work")).toBe("claude");
    expect(engineFamily("agy")).toBe("agy");
    expect(engineFamily("shell")).toBe("shell");
  });

  it("keeps the bottom non-empty lines with escape sequences removed", () => {
    const capture = `${Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")}\n\u001b[1mbold\u001b[0m   \n\n\n`;
    const tail = screenTail(capture);
    expect(tail).toHaveLength(15);
    expect(tail[tail.length - 1]).toBe("bold");
  });

  it.each([
    ["claude", "Bash command\n  rm -rf dist\nDo you want to proceed?\n❯ 1. Yes", "claude", "blocked", "claude:permission-prompt"],
    ["claude", " ❯ No, exit\n   Yes, I trust this folder\n enter to confirm · esc to cancel", "claude", "blocked", "claude:trust-dialog"],
    ["claude", "✻ Thinking… (esc to interrupt)", "claude", "working", "claude:spinner"],
    ["claude", "⎿ API Error: 529 overloaded", "claude", "error", "claude:api-error"],
    ["claude", "● Done. All tests pass.\n> ", "claude", "done", "claude:quiet"],
    ["agy", "Apply this change? (y/n)", "agy", "blocked", "agy:confirmation"],
    ["agy", "Generating… (esc to cancel)", "agy", "working", "agy:spinner"],
    ["agy", "RESOURCE_EXHAUSTED: quota", "agy", "error", "agy:api-error"],
    ["agy", "All done", "agy", "done", "agy:quiet"],
    ["shell", "Proceed with install? [y/N]", "apt", "blocked", "shell:input-prompt"],
    ["shell", "[sudo] password for user: ", "sudo", "blocked", "shell:input-prompt"],
    ["shell", "Compiling…", "make", "working", "shell:foreground-process"],
    ["shell", "~/src $", "zsh", "idle", "shell:prompt"],
    ["shell", "~/src $", "-bash", "idle", "shell:prompt"],
    ["shell", "", "", "idle", "shell:quiet"],
  ] as const)("%s %j (fg %s) -> %s via %s", (engine, screen, fg, status, rule) => {
    expect(evaluateScreenRules(engine, screen, fg)).toMatchObject({ status, rule });
  });

  it("only checks the last line for shell input prompts, so old output does not block", () => {
    expect(evaluateScreenRules("shell", "Password: \nok\n~ $", "zsh").rule).toBe("shell:prompt");
  });

  it("accepts a custom rule table", () => {
    const rules = [
      { id: "x:custom", engines: ["agy"] as const, status: "blocked" as const, description: "custom", screen: { pattern: /HALT/, scope: "tail" as const } },
    ];
    expect(evaluateScreenRules("agy", "HALT", "agy", rules).rule).toBe("x:custom");
  });
});
