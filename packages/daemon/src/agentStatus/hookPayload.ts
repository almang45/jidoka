import { ValidationError } from "../runtime/engines.js";

/** Claude Code hook events Nakhoda registers; anything else is rejected as a forged or misrouted call. */
export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Notification",
  "Stop",
  "SessionEnd",
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];

const HOOK_EVENT_SET: ReadonlySet<string> = new Set(HOOK_EVENTS);

/** Upper bound for one serialized hook payload; the CLI trims tool_input before it gets near this. */
export const MAX_HOOK_PAYLOAD_BYTES = 256 * 1024;

const WORKSPACE_ID_PATTERN = /^ws-[0-9a-f]{8}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
// Built-in tools are PascalCase; MCP tools are mcp__<server>__<tool>.
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const KEYWORD_PATTERN = /^[a-z_]{1,64}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const MAX_MESSAGE_CHARS = 2000;

/** A hook call after validation: only the fields Nakhoda acts on, all bounded and typed. */
export interface HookEvent {
  workspaceId: string;
  event: HookEventName;
  sessionId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  /** SHA-256 (hex) of the full, untrimmed tool_input.command, computed by the CLI before it trims. */
  commandSha256?: string;
  /** Notification hook: permission_prompt, idle_prompt, auth_success, elicitation_dialog, ... */
  notificationType?: string;
  message?: string;
  /** SessionStart source (startup, resume, clear, compact) or SessionEnd reason. */
  trigger?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(
  payload: Record<string, unknown>,
  key: string,
  pattern: RegExp
): string | undefined {
  const value = payload[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new ValidationError(`hook payload field ${key} is invalid`);
  }
  return value;
}

export function isHookEventName(value: unknown): value is HookEventName {
  return typeof value === "string" && HOOK_EVENT_SET.has(value);
}

/**
 * Validates a `hook` control-socket request. Throws ValidationError on anything unexpected;
 * workspace existence is checked by the caller, which owns the workspace list.
 */
export function parseHookRequest(args: Record<string, unknown>): HookEvent {
  const { workspace, event, payload } = args;
  if (typeof workspace !== "string" || !WORKSPACE_ID_PATTERN.test(workspace)) {
    throw new ValidationError("hook workspace id is invalid");
  }
  if (!isHookEventName(event)) {
    throw new ValidationError(`unsupported hook event: ${typeof event === "string" ? event.slice(0, 64) : typeof event}`);
  }
  if (!isRecord(payload)) throw new ValidationError("hook payload must be a JSON object");
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_HOOK_PAYLOAD_BYTES) {
    throw new ValidationError(`hook payload exceeds ${MAX_HOOK_PAYLOAD_BYTES} bytes`);
  }
  // Claude names the event in the payload too; a mismatch means the settings file was tampered with.
  if (payload.hook_event_name !== undefined && payload.hook_event_name !== event) {
    throw new ValidationError("hook_event_name does not match the hook event");
  }

  const toolInput = payload.tool_input;
  if (toolInput !== undefined && !isRecord(toolInput)) {
    throw new ValidationError("hook payload field tool_input must be an object");
  }
  const message = payload.message;
  if (message !== undefined && typeof message !== "string") {
    throw new ValidationError("hook payload field message must be a string");
  }

  return {
    workspaceId: workspace,
    event,
    sessionId: optionalString(payload, "session_id", SESSION_ID_PATTERN),
    toolName: optionalString(payload, "tool_name", TOOL_NAME_PATTERN),
    toolInput,
    commandSha256: optionalString(payload, "command_sha256", SHA256_HEX_PATTERN),
    notificationType: optionalString(payload, "notification_type", KEYWORD_PATTERN),
    message: typeof message === "string" ? sanitizeText(message, MAX_MESSAGE_CHARS) : undefined,
    trigger:
      optionalString(payload, "source", KEYWORD_PATTERN) ?? optionalString(payload, "reason", KEYWORD_PATTERN),
  };
}

// C0/C1 controls (incl. ESC, so no ANSI sequences) and bidi overrides that could disguise text in the UI.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/** Strips control and bidi-override characters and caps the length; output is plain text. */
export function sanitizeText(text: string, maxChars: number): string {
  const cleaned = text.replace(UNSAFE_CHARS, "");
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

const MAX_SUMMARY_CHARS = 1000;
// The one field that tells a reviewer what the call does, per well-known tool.
const PRIMARY_FIELD: Record<string, string> = {
  Bash: "command",
  Edit: "file_path",
  MultiEdit: "file_path",
  Write: "file_path",
  Read: "file_path",
  NotebookEdit: "notebook_path",
  WebFetch: "url",
  WebSearch: "query",
  Glob: "pattern",
  Grep: "pattern",
};

/** Human-readable, sanitized one-glance summary of a tool call for the approval card. */
export function summarizeToolInput(toolName: string, input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  const primary = PRIMARY_FIELD[toolName];
  const value = primary ? input[primary] : undefined;
  if (typeof value === "string") return sanitizeText(value, MAX_SUMMARY_CHARS);
  // Parsed from JSON on the control socket, so it always serializes back.
  return sanitizeText(JSON.stringify(input), MAX_SUMMARY_CHARS);
}
