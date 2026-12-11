import crypto from "node:crypto";
import type { ApprovalDecision, PendingApproval } from "@nakhoda/shared";

export type ApprovalOutcome =
  | { kind: "decided"; decision: ApprovalDecision }
  /** Nobody decided in time: Claude falls back to its own terminal prompt. */
  | { kind: "timeout" }
  /** The hook process went away (Claude interrupted, session killed) or the daemon is stopping. */
  | { kind: "cancelled" };

const DEFAULT_TIMEOUT_SEC = 60;
const MIN_TIMEOUT_SEC = 5;
const MAX_TIMEOUT_SEC = 600;
// Claude serializes permission dialogs; more than this in flight means a runaway or hostile caller.
export const MAX_PENDING_PER_WORKSPACE = 8;

/** NAKHODA_APPROVAL_TIMEOUT_SEC (5-600, default 60): how long the web UI gets before Claude asks in the terminal. */
export function approvalTimeoutMs(): number {
  const configured = Number(process.env.NAKHODA_APPROVAL_TIMEOUT_SEC);
  const sec =
    Number.isInteger(configured) && configured >= MIN_TIMEOUT_SEC && configured <= MAX_TIMEOUT_SEC
      ? configured
      : DEFAULT_TIMEOUT_SEC;
  return sec * 1000;
}

/**
 * What "Always allow" remembers: for Bash the exact command (allowing all of Bash is too broad), else the tool.
 * The command arrives trimmed for display, so Bash is keyed on the CLI's hash of the full command; without
 * that hash the command cannot be identified exactly and null means "never remember, never match".
 */
export function approvalKey(
  toolName: string,
  input: Record<string, unknown> | undefined,
  commandSha256?: string
): string | null {
  if (toolName !== "Bash") return toolName;
  return typeof input?.command === "string" && commandSha256 ? `Bash\u0000sha256:${commandSha256}` : null;
}

interface PendingEntry {
  workspaceId: string;
  approval: PendingApproval;
  settle: (outcome: ApprovalOutcome) => void;
}

export class ApprovalBroker {
  private readonly pending = new Map<string, PendingEntry>();
  // Keyed by workspace; the inner map is per Claude session so a new session starts with nothing allowed.
  private readonly alwaysAllowed = new Map<string, { sessionId: string; keys: Set<string> }>();

  constructor(private readonly timeoutMs: number = approvalTimeoutMs()) {}

  get timeout(): number {
    return this.timeoutMs;
  }

  pendingFor(workspaceId: string): PendingApproval[] {
    return [...this.pending.values()].filter((e) => e.workspaceId === workspaceId).map((e) => e.approval);
  }

  /**
   * Registers a request and resolves when it is decided, times out, or `signal` aborts.
   * Returns null when the workspace already has too many requests in flight.
   */
  request(
    workspaceId: string,
    details: { toolName: string; inputSummary: string },
    signal?: AbortSignal
  ): { approval: PendingApproval; outcome: Promise<ApprovalOutcome> } | null {
    if (this.pendingFor(workspaceId).length >= MAX_PENDING_PER_WORKSPACE) return null;
    const now = Date.now();
    const approval: PendingApproval = {
      id: `ap-${crypto.randomBytes(8).toString("hex")}`,
      toolName: details.toolName,
      inputSummary: details.inputSummary,
      createdAt: now,
      expiresAt: now + this.timeoutMs,
    };
    const outcome = new Promise<ApprovalOutcome>((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const onAbort = (): void => settle({ kind: "cancelled" });
      const settle = (result: ApprovalOutcome): void => {
        if (!this.pending.has(approval.id)) return;
        this.pending.delete(approval.id);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      this.pending.set(approval.id, { workspaceId, approval, settle });
      timer = setTimeout(() => settle({ kind: "timeout" }), this.timeoutMs);
      if (signal?.aborted) settle({ kind: "cancelled" });
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
    return { approval, outcome };
  }

  /** Applies a UI decision; false when the request is unknown, already settled, or belongs to another workspace. */
  decide(workspaceId: string, approvalId: string, decision: ApprovalDecision): boolean {
    const entry = this.pending.get(approvalId);
    if (!entry || entry.workspaceId !== workspaceId) return false;
    entry.settle({ kind: "decided", decision });
    return true;
  }

  isAlwaysAllowed(workspaceId: string, sessionId: string | undefined, key: string | null): boolean {
    if (!sessionId || key === null) return false;
    const entry = this.alwaysAllowed.get(workspaceId);
    return entry?.sessionId === sessionId && entry.keys.has(key);
  }

  /** Session-scoped: without a Claude session id there is nothing safe to scope to, so nothing is remembered. */
  rememberAlwaysAllow(workspaceId: string, sessionId: string | undefined, key: string | null): void {
    if (!sessionId || key === null) return;
    let entry = this.alwaysAllowed.get(workspaceId);
    if (entry?.sessionId !== sessionId) {
      entry = { sessionId, keys: new Set() };
      this.alwaysAllowed.set(workspaceId, entry);
    }
    entry.keys.add(key);
  }

  /** Drops session-scoped grants, e.g. on SessionStart/SessionEnd or workspace removal. */
  forgetSession(workspaceId: string): void {
    this.alwaysAllowed.delete(workspaceId);
  }

  cancelWorkspace(workspaceId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.workspaceId === workspaceId) entry.settle({ kind: "cancelled" });
    }
  }

  cancelAll(): void {
    for (const entry of [...this.pending.values()]) entry.settle({ kind: "cancelled" });
  }
}
