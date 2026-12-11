import { describe, expect, it } from "vitest";
import {
  MAX_HOOK_PAYLOAD_BYTES,
  parseHookRequest,
  sanitizeText,
  summarizeToolInput,
} from "../src/agentStatus/hookPayload.js";
import { mapHookEvent } from "../src/agentStatus/statusMapping.js";
import { ValidationError } from "../src/runtime/engines.js";

const WS = "ws-0123abcd";

describe("parseHookRequest", () => {
  it("extracts the bounded fields Nakhoda acts on", () => {
    const evt = parseHookRequest({
      workspace: WS,
      event: "PreToolUse",
      payload: {
        hook_event_name: "PreToolUse",
        session_id: "abc-123",
        tool_name: "mcp__github__create_issue",
        tool_input: { title: "x" },
        command_sha256: "a".repeat(64),
        transcript_path: "/ignored",
      },
    });
    expect(evt).toEqual({
      workspaceId: WS,
      event: "PreToolUse",
      sessionId: "abc-123",
      toolName: "mcp__github__create_issue",
      toolInput: { title: "x" },
      commandSha256: "a".repeat(64),
      notificationType: undefined,
      message: undefined,
      trigger: undefined,
    });
  });

  it.each([
    ["bad workspace id", { workspace: "../etc", event: "Stop", payload: {} }],
    ["unknown event", { workspace: WS, event: "Exfiltrate", payload: {} }],
    ["non-object payload", { workspace: WS, event: "Stop", payload: [] }],
    ["mismatched hook_event_name", { workspace: WS, event: "Stop", payload: { hook_event_name: "PreToolUse" } }],
    ["bad tool name", { workspace: WS, event: "PreToolUse", payload: { tool_name: "<script>" } }],
    ["bad session id", { workspace: WS, event: "Stop", payload: { session_id: "a b" } }],
    ["array tool_input", { workspace: WS, event: "PreToolUse", payload: { tool_input: [1] } }],
    ["non-string message", { workspace: WS, event: "Notification", payload: { message: 1 } }],
    ["short command hash", { workspace: WS, event: "PermissionRequest", payload: { command_sha256: "abc" } }],
    ["uppercase command hash", { workspace: WS, event: "PermissionRequest", payload: { command_sha256: "A".repeat(64) } }],
    ["non-string command hash", { workspace: WS, event: "PermissionRequest", payload: { command_sha256: 1 } }],
    ["bad notification type", { workspace: WS, event: "Notification", payload: { notification_type: "X; rm" } }],
  ])("rejects %s", (_label, args) => {
    expect(() => parseHookRequest(args as Record<string, unknown>)).toThrow(ValidationError);
  });

  it("rejects payloads over the size cap", () => {
    const payload = { tool_input: { content: "x".repeat(MAX_HOOK_PAYLOAD_BYTES) } };
    expect(() => parseHookRequest({ workspace: WS, event: "PreToolUse", payload })).toThrow(/exceeds/);
  });

  it("sanitizes messages and reads source/reason as trigger", () => {
    const evt = parseHookRequest({
      workspace: WS,
      event: "SessionEnd",
      payload: { reason: "logout", message: "\u001b[31mhi\u202e" },
    });
    expect(evt.trigger).toBe("logout");
    expect(evt.message).toBe("[31mhi");
  });
});

describe("sanitizeText / summarizeToolInput", () => {
  it("strips control and bidi characters and caps length", () => {
    expect(sanitizeText("a\u0007b\u2066c\nd", 100)).toBe("abc\nd");
    expect(sanitizeText("abcdef", 4)).toBe("abc…");
  });

  it("uses the primary field of known tools and JSON otherwise", () => {
    expect(summarizeToolInput("Bash", { command: "rm -rf build", description: "clean" })).toBe("rm -rf build");
    expect(summarizeToolInput("Edit", { file_path: "/src/a.ts", old_string: "x" })).toBe("/src/a.ts");
    expect(summarizeToolInput("mcp__x__y", { a: 1 })).toBe('{"a":1}');
    expect(summarizeToolInput("Bash", undefined)).toBe("");
  });
});

describe("mapHookEvent", () => {
  const evt = (event: string, extra: Record<string, unknown> = {}) =>
    parseHookRequest({ workspace: WS, event, payload: extra });

  it.each([
    ["UserPromptSubmit", {}, "idle", "working"],
    ["PreToolUse", { tool_name: "Bash" }, "idle", "working"],
    ["PostToolUse", { tool_name: "Bash" }, "blocked", "working"],
    ["PermissionRequest", { tool_name: "Bash" }, "working", "blocked"],
    ["Notification", { notification_type: "permission_prompt" }, "working", "blocked"],
    ["Notification", { notification_type: "elicitation_dialog" }, "working", "blocked"],
    ["Notification", { notification_type: "idle_prompt" }, "idle", "idle"],
    ["Stop", {}, "working", "done"],
    ["SessionEnd", { reason: "exit" }, "working", "idle"],
    ["SessionStart", { source: "startup" }, "idle", "idle"],
  ] as const)("%s %j from %s -> %s", (event, payload, current, expected) => {
    expect(mapHookEvent(evt(event, payload), current)?.status).toBe(expected);
  });

  it("returns no change for informational events", () => {
    expect(mapHookEvent(evt("Notification", { notification_type: "auth_success" }), "idle")).toBeNull();
    // A finished turn keeps "done" so the unread ring survives idle reminders.
    expect(mapHookEvent(evt("Notification", { notification_type: "idle_prompt" }), "done")).toBeNull();
    // Chat turns fire SessionStart inside a running turn.
    expect(mapHookEvent(evt("SessionStart", { source: "startup" }), "working")).toBeNull();
    // `claude -p` ends its session after each chat turn; the finished turn stays "done".
    expect(mapHookEvent(evt("SessionEnd", { reason: "other" }), "done")).toBeNull();
  });
});
