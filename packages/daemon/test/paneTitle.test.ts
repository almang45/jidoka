import { describe, expect, it } from "vitest";
import type { Workspace } from "@nakhoda/shared";
import { applyPaneTitles, cleanPaneTitle } from "../src/runtime/paneTitle.js";

const hosts = new Set(["box.local", "box", "localhost"]);

describe("cleanPaneTitle", () => {
  it.each([
    ["✳ Orchestrator plugin for alm-plugins", "Orchestrator plugin for alm-plugins"],
    ["⠂ Fix the build", "Fix the build"],
    ["Plain title", "Plain title"],
    ["  ✳  ", null],
    ["box", null],
    ["BOX.local", null],
    ["✳ Claude Code", null],
    ["", null],
    [undefined, null],
    ["a\u0007b\u001b", "ab"],
  ] as const)("%j -> %j", (raw, expected) => {
    expect(cleanPaneTitle(raw, hosts)).toBe(expected);
  });

  it("caps the length", () => {
    expect(cleanPaneTitle("x".repeat(500), hosts)).toHaveLength(120);
  });

  it("treats the real host name as a placeholder by default", async () => {
    const os = await import("node:os");
    expect(cleanPaneTitle(os.hostname())).toBeNull();
  });
});

describe("applyPaneTitles", () => {
  const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
    ({ id, name: id, backend: "tmux", externalRef: `jd-${id}`, ...over }) as Workspace;

  it("sets changed titles on tmux workspaces and reports only those", () => {
    const a = ws("a");
    const b = ws("b", { title: "Same" });
    const c = ws("c", { title: "Kept" });
    const chat = ws("d", { backend: "chat" });
    const changed = applyPaneTitles(
      [a, b, c, chat],
      [
        { name: "jd-a", title: "✳ New session" },
        { name: "jd-b", title: "Same" },
        { name: "jd-c", title: "box" },
        { name: "jd-d", title: "Ignored" },
      ],
      hosts
    );
    expect(changed).toEqual([a]);
    expect(a.title).toBe("New session");
    expect(c.title).toBe("Kept");
    expect(chat.title).toBeUndefined();
  });

  it("keeps a raw shell's own name but titles a Herdr import of an agent", () => {
    const shell = ws("s", { engine: "shell" });
    const herdrShell = ws("z", { engine: "shell", herdr: { address: "t5", shell: true } });
    const herdr = ws("h", { engine: "shell", herdr: { address: "t2t" } });
    const changed = applyPaneTitles(
      [shell, herdrShell, herdr],
      [
        { name: "jd-s", title: "me@box: ~/repo" },
        { name: "jd-z", title: "me@box: ~/repo" },
        { name: "jd-h", title: "✳ Orchestrator plugin" },
      ],
      hosts
    );
    expect(changed).toEqual([herdr]);
    expect(shell.title).toBeUndefined();
    expect(herdrShell.title).toBeUndefined();
    expect(herdr.title).toBe("Orchestrator plugin");
  });

  it("skips workspaces without a live session", () => {
    const a = ws("a");
    expect(applyPaneTitles([a, ws("x", { externalRef: undefined })], [], hosts)).toEqual([]);
  });
});
