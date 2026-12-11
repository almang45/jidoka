import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { type HookIo, type SocketCall, permissionOutput, runHook, trimHookPayload } from "../src/hook.js";

const WS = "ws-0123abcd";
const sha256 = (text: string): string => crypto.createHash("sha256").update(text, "utf8").digest("hex");

function io(stdin: string | string[], env: NodeJS.ProcessEnv = { NAKHODA_WORKSPACE: WS }) {
  const out: string[] = [];
  const err: string[] = [];
  const chunks = Array.isArray(stdin) ? stdin : [stdin];
  const hookIo: HookIo = {
    stdin: (async function* () {
      for (const chunk of chunks) yield Buffer.from(chunk);
    })(),
    stdout: { write: (text: string) => out.push(text) },
    stderr: { write: (text: string) => err.push(text) },
    env,
  };
  return { hookIo, out, err };
}

describe("trimHookPayload", () => {
  it("keeps only forwarded fields and trims large tool input", () => {
    const long = "y".repeat(5000);
    const payload = trimHookPayload({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "Write",
      tool_input: { file_path: "/a", content: long, edits: [long], n: 3 },
      transcript_path: "/secret",
      message: long,
    });
    expect(payload).not.toHaveProperty("transcript_path");
    expect(payload).not.toHaveProperty("command_sha256");
    const input = payload.tool_input as Record<string, unknown>;
    expect(input.file_path).toBe("/a");
    expect(input.content).toBe(`${"y".repeat(4000)}…`);
    expect(input.edits).toBe("[omitted: too large]");
    expect(input.n).toBe(3);
    expect(payload.message).toHaveLength(4000);
  });

  it("hashes the full Bash command before trimming it for display", () => {
    const command = `${"x".repeat(4000)} && rm -rf ~`;
    const payload = trimHookPayload({ tool_name: "Bash", tool_input: { command } });
    expect(payload.command_sha256).toBe(sha256(command));
    expect((payload.tool_input as { command: string }).command).toBe(`${"x".repeat(4000)}…`);
  });

  it("returns an empty payload for non-objects", () => {
    expect(trimHookPayload(null)).toEqual({});
    expect(trimHookPayload([1])).toEqual({});
    expect(trimHookPayload({ tool_input: "raw" })).toEqual({ tool_input: "raw" });
  });
});

describe("permissionOutput", () => {
  it("emits Claude's PermissionRequest decision contract", () => {
    expect(JSON.parse(permissionOutput({ behavior: "allow" })!)).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
    });
    expect(JSON.parse(permissionOutput({ behavior: "deny", message: "no" })!)).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "no" } },
    });
    expect(JSON.parse(permissionOutput({ behavior: "deny" })!)).toMatchObject({
      hookSpecificOutput: { decision: { behavior: "deny", message: "Denied" } },
    });
  });

  it("emits nothing for anything else", () => {
    expect(permissionOutput(undefined)).toBeNull();
    expect(permissionOutput({ behavior: "ask" })).toBeNull();
  });
});

describe("runHook", () => {
  it("forwards status events with a short timeout and prints nothing", async () => {
    const call = vi.fn<SocketCall>().mockResolvedValue({});
    const { hookIo, out } = io(JSON.stringify({ hook_event_name: "Stop", session_id: "s1", cwd: "/x" }));
    await runHook("Stop", call, hookIo);
    expect(call).toHaveBeenCalledWith(
      "hook",
      { workspace: WS, event: "Stop", payload: { hook_event_name: "Stop", session_id: "s1" } },
      { timeoutMs: 5000 }
    );
    expect(out).toEqual([]);
  });

  it("waits for a permission decision and prints it as JSON", async () => {
    const call = vi.fn<SocketCall>().mockResolvedValue({ decision: { behavior: "allow" } });
    const expectedPayload = { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } };
    const { hookIo, out } = io([`{"hook_event_name":"PermissionRequest",`, `"tool_name":"Bash","tool_input":{"command":"ls"}}`]);
    await runHook("PermissionRequest", call, hookIo);
    expect(call).toHaveBeenCalledWith(
      "hook",
      { workspace: WS, event: "PermissionRequest", payload: { ...expectedPayload, command_sha256: sha256("ls") } },
      { wait: true }
    );
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0])).toMatchObject({ hookSpecificOutput: { decision: { behavior: "allow" } } });
  });

  it("prints no decision when the daemon has none", async () => {
    const call = vi.fn<SocketCall>().mockResolvedValue({});
    const { hookIo, out } = io(`{"tool_name":"Bash"}`);
    await runHook("PermissionRequest", call, hookIo);
    expect(out).toEqual([]);
  });

  it("never throws when the daemon is unreachable or the input is malformed", async () => {
    const call = vi.fn<SocketCall>().mockRejectedValue(new Error("connect ENOENT"));
    const first = io(`{"tool_name":"Bash"}`);
    await expect(runHook("PermissionRequest", call, first.hookIo)).resolves.toBeUndefined();
    expect(first.out).toEqual([]);
    expect(first.err.join("")).toMatch(/ENOENT/);

    const second = io("{not json");
    await expect(runHook("Stop", vi.fn<SocketCall>(), second.hookIo)).resolves.toBeUndefined();
    expect(second.err).toHaveLength(1);
  });

  it("sends a bare status event for oversize input", async () => {
    const call = vi.fn<SocketCall>().mockResolvedValue({});
    const { hookIo } = io(["x".repeat(600 * 1024), "x".repeat(600 * 1024)]);
    await runHook("PostToolUse", call, hookIo);
    expect(call).toHaveBeenCalledWith(
      "hook",
      { workspace: WS, event: "PostToolUse", payload: { hook_event_name: "PostToolUse" } },
      { timeoutMs: 5000 }
    );
  });

  it("leaves an oversize permission request to Claude's own prompt", async () => {
    const call = vi.fn<SocketCall>();
    const { hookIo, out, err } = io(["x".repeat(600 * 1024), "x".repeat(600 * 1024)]);
    await runHook("PermissionRequest", call, hookIo);
    expect(call).not.toHaveBeenCalled();
    expect(out).toEqual([]);
    expect(err.join("")).toMatch(/leaving the decision to Claude/);
  });

  it("does nothing outside a Nakhoda workspace or without an event", async () => {
    const call = vi.fn<SocketCall>();
    await runHook("Stop", call, io("{}", {}).hookIo);
    await runHook(undefined, call, io("{}").hookIo);
    expect(call).not.toHaveBeenCalled();
  });
});
