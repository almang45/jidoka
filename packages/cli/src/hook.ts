/**
 * `nakhoda hook <event>`: the command Nakhoda's Claude Code settings register for every hook event.
 * Reads the hook JSON from stdin and forwards a trimmed copy to the daemon. It must never break
 * Claude: every failure is reported on stderr and the process exits 0 with no decision.
 */
import crypto from "node:crypto";

export interface HookIo {
  stdin: AsyncIterable<Buffer | string>;
  stdout: { write: (text: string) => unknown };
  stderr: { write: (text: string) => unknown };
  env: NodeJS.ProcessEnv;
}

export type SocketCall = (
  cmd: string,
  args: Record<string, unknown>,
  opts: { wait?: boolean; timeoutMs?: number }
) => Promise<unknown>;

// Claude hook payloads carry whole file contents for Write/Edit; only a summary is ever needed.
const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_FIELD_CHARS = 4000;
// Status hooks are fire-and-forget; Claude's own hook timeout (10s) is the outer bound.
const STATUS_TIMEOUT_MS = 5000;
const FORWARDED_FIELDS = [
  "hook_event_name",
  "session_id",
  "tool_name",
  "tool_input",
  "notification_type",
  "message",
  "source",
  "reason",
] as const;

async function readStdin(stdin: AsyncIterable<Buffer | string>): Promise<{ text: string; oversize: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_STDIN_BYTES) return { text: "", oversize: true };
    chunks.push(buf);
  }
  return { text: Buffer.concat(chunks).toString("utf8"), oversize: false };
}

function trimToolInput(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const trimmed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === "string") {
      trimmed[key] = value.length > MAX_FIELD_CHARS ? `${value.slice(0, MAX_FIELD_CHARS)}…` : value;
    } else {
      trimmed[key] = JSON.stringify(value ?? null).length > MAX_FIELD_CHARS ? "[omitted: too large]" : value;
    }
  }
  return trimmed;
}

/** Keeps only the fields the daemon acts on, with large tool inputs cut down. */
export function trimHookPayload(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const payload: Record<string, unknown> = {};
  for (const field of FORWARDED_FIELDS) {
    if (source[field] !== undefined) payload[field] = source[field];
  }
  const command = (payload.tool_input as { command?: unknown } | undefined)?.command;
  // "Always allow" keys on this hash, so it must cover the full command, not the trimmed display copy.
  if (typeof command === "string") {
    payload.command_sha256 = crypto.createHash("sha256").update(command, "utf8").digest("hex");
  }
  if (payload.tool_input !== undefined) payload.tool_input = trimToolInput(payload.tool_input);
  if (typeof payload.message === "string" && payload.message.length > MAX_FIELD_CHARS) {
    payload.message = payload.message.slice(0, MAX_FIELD_CHARS);
  }
  return payload;
}

/** Claude's PermissionRequest output contract: hookSpecificOutput.decision = {behavior: allow|deny}. */
export function permissionOutput(decision: unknown): string | null {
  if (typeof decision !== "object" || decision === null) return null;
  const { behavior, message } = decision as { behavior?: unknown; message?: unknown };
  if (behavior === "allow") {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior } } });
  }
  if (behavior === "deny") {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior, message: typeof message === "string" ? message : "Denied" },
      },
    });
  }
  return null;
}

const defaultIo: HookIo = {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
};

export async function runHook(event: string | undefined, call: SocketCall, io: HookIo = defaultIo): Promise<void> {
  const workspace = io.env.NAKHODA_WORKSPACE;
  // Outside a Nakhoda workspace (e.g. a user copied the settings) there is nothing to report to.
  if (!workspace || !event) return;
  try {
    const { text, oversize } = await readStdin(io.stdin);
    const isApproval = event === "PermissionRequest";
    // An unreadable approval request would show the user an empty card; let Claude ask in the terminal.
    if (oversize && isApproval) {
      io.stderr.write(`nakhoda hook ${event}: input exceeds ${MAX_STDIN_BYTES} bytes, leaving the decision to Claude\n`);
      return;
    }
    let payload: Record<string, unknown> = { hook_event_name: event };
    if (!oversize && text.trim()) payload = trimHookPayload(JSON.parse(text));
    const reply = (await call(
      "hook",
      { workspace, event, payload },
      // The daemon bounds the approval wait itself (NAKHODA_APPROVAL_TIMEOUT_SEC).
      isApproval ? { wait: true } : { timeoutMs: STATUS_TIMEOUT_MS }
    )) as { decision?: unknown } | null;
    if (isApproval) {
      const output = permissionOutput(reply?.decision);
      if (output) io.stdout.write(`${output}\n`);
    }
  } catch (err) {
    // Exit 0 regardless: a non-zero hook exit could block the tool call or the user's prompt.
    io.stderr.write(`nakhoda hook ${event}: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}
