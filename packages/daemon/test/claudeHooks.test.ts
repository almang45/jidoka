import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOOK_SETTINGS_DIR,
  HOOK_SETTINGS_FILE,
  buildHookSettings,
  prepareClaudeHooks,
  shellQuote,
} from "../src/agentStatus/claudeHooks.js";
import { HOOK_EVENTS } from "../src/agentStatus/hookPayload.js";
import { engineCommand } from "../src/runtime/engines.js";

describe("claude hook settings", () => {
  let dir: string;

  beforeEach(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // realpath: the CLI override is resolved through symlinks (macOS /var -> /private/var).
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nakhoda-hooks-")));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("shell-quotes paths with quotes and spaces", () => {
    expect(shellQuote("/a b/it's")).toBe(`'/a b/it'\\''s'`);
  });

  it("registers every event, with a longer timeout for approvals", () => {
    const settings = buildHookSettings("'/bin/nakhoda'", 60_000);
    expect(Object.keys(settings.hooks).sort()).toEqual([...HOOK_EVENTS].sort());
    expect(settings.hooks.Stop[0]).toEqual({ hooks: [{ type: "command", command: "'/bin/nakhoda' hook Stop", timeout: 10 }] });
    expect(settings.hooks.PermissionRequest[0].matcher).toBe("*");
    expect(settings.hooks.PermissionRequest[0].hooks[0].timeout).toBe(75);
  });

  it("writes an owner-only settings file in the data dir", async () => {
    const cli = path.join(dir, "nakhoda");
    await fs.writeFile(cli, "#!/bin/sh\n", { mode: 0o700 });
    vi.stubEnv("NAKHODA_HOOK_COMMAND", cli);

    const file = await prepareClaudeHooks(dir, 60_000);

    expect(file).toBe(path.join(dir, HOOK_SETTINGS_DIR, HOOK_SETTINGS_FILE));
    expect((await fs.stat(path.dirname(file!))).mode & 0o777).toBe(0o700);
    // Mode and content come from one open handle, so both describe the same file.
    const handle = await fs.open(file!, "r");
    let text: string;
    try {
      expect((await handle.stat()).mode & 0o777).toBe(0o600);
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
    const parsed = JSON.parse(text) as { hooks: Record<string, unknown> };
    expect(JSON.stringify(parsed.hooks.SessionStart)).toContain(`'${cli}' hook SessionStart`);
  });

  it("is disabled by NAKHODA_CLAUDE_HOOKS=0 or an unusable override", async () => {
    vi.stubEnv("NAKHODA_CLAUDE_HOOKS", "0");
    await expect(prepareClaudeHooks(dir, 60_000)).resolves.toBeNull();
    vi.stubEnv("NAKHODA_CLAUDE_HOOKS", "");
    vi.stubEnv("NAKHODA_HOOK_COMMAND", "relative/nakhoda");
    await expect(prepareClaudeHooks(dir, 60_000)).resolves.toBeNull();
  });

  it("passes --settings to claude engines only", () => {
    const opts = { claudeSettingsPath: "/data/hooks/claude-settings.json" };
    expect(engineCommand("claude", opts)).toEqual(["claude", "--settings", opts.claudeSettingsPath]);
    expect(engineCommand("claude:work", opts).slice(-3)).toEqual(["claude", "--settings", opts.claudeSettingsPath]);
    expect(engineCommand("agy", opts)).toEqual(["agy"]);
    expect(engineCommand("claude")).toEqual(["claude"]);
  });
});
