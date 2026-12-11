import type { WorkspaceStatus } from "@nakhoda/shared";
import type { HookEvent } from "./hookPayload.js";

export interface StatusChange {
  status: WorkspaceStatus;
  activity: string;
  /** Short, human-readable reason stored with the status source (shown by `nakhoda explain`). */
  detail?: string;
}

// Notification types that mean Claude is waiting on the human, not on itself.
const BLOCKING_NOTIFICATIONS: ReadonlySet<string> = new Set(["permission_prompt", "elicitation_dialog"]);

/**
 * Maps a validated Claude Code hook event onto a workspace status; null means "no status change"
 * (the event is informational for that state).
 */
export function mapHookEvent(evt: HookEvent, current: WorkspaceStatus): StatusChange | null {
  switch (evt.event) {
    case "SessionStart":
      // Chat turns (`claude -p`) start a session inside an already-running turn; don't flicker to idle.
      if (current === "working") return null;
      return { status: "idle", activity: "Session started", detail: evt.trigger };
    case "UserPromptSubmit":
      return { status: "working", activity: "Prompt submitted" };
    case "PreToolUse":
      return { status: "working", activity: `Using ${evt.toolName ?? "tool"}…`, detail: evt.toolName };
    case "PostToolUse":
      return { status: "working", activity: `Used ${evt.toolName ?? "tool"}`, detail: evt.toolName };
    case "PermissionRequest":
      return {
        status: "blocked",
        activity: `Needs approval: ${evt.toolName ?? "tool"}`,
        detail: evt.toolName,
      };
    case "Notification":
      if (evt.notificationType && BLOCKING_NOTIFICATIONS.has(evt.notificationType)) {
        return { status: "blocked", activity: "Needs you", detail: evt.message ?? evt.notificationType };
      }
      // idle_prompt fires after a finished turn sat unanswered; keep "done" so the ring stays until read.
      if (evt.notificationType === "idle_prompt" && current !== "done") {
        return { status: "idle", activity: "Waiting for input", detail: evt.notificationType };
      }
      return null;
    case "Stop":
      return { status: "done", activity: "Turn finished" };
    case "SessionEnd":
      // `claude -p` ends its session after every chat turn; keep "done" so the finished turn stays unread.
      if (current === "done") return null;
      return { status: "idle", activity: "Session ended", detail: evt.trigger };
    default:
      return null;
  }
}
