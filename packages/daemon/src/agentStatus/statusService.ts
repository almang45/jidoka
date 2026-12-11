import type {
  NotificationToast,
  StatusExplanation,
  StatusSource,
  Workspace,
  WorkspaceStatus,
} from "@nakhoda/shared";
import { errorMessage, logEvent } from "../log.js";
import { ValidationError, isClaudeEngine } from "../runtime/engines.js";
import type { TmuxSessionInfo } from "../runtime/tmux.js";
import { ApprovalBroker, approvalKey } from "./approvals.js";
import { prepareClaudeHooks } from "./claudeHooks.js";
import { type HookEvent, parseHookRequest, summarizeToolInput } from "./hookPayload.js";
import { evaluateScreenRules } from "./screenRules.js";
import { mapHookEvent, type StatusChange } from "./statusMapping.js";

/** What `nakhoda hook PermissionRequest` prints back to Claude; an empty object means "no decision". */
export interface HookReply {
  decision?: { behavior: "allow" } | { behavior: "deny"; message: string };
}

export interface AgentStatusDeps {
  findWorkspace: (id: string) => Workspace | undefined;
  /** Broadcast the workspace and schedule a state save. */
  publish: (ws: Workspace) => void;
  notify: (title: string, body: string, level: NotificationToast["level"], workspaceId: string) => void;
}

// A pane must be quiet this long before its screen is judged, so rules never see a half-drawn frame.
export const SCREEN_QUIET_MS = 2000;
// A hook-driven pane this quiet while working/blocked most likely missed its Stop hook; re-judge the screen.
export const HOOK_STALE_MS = 5 * 60 * 1000;
const DENY_MESSAGE = "Denied by the user from the Nakhoda web UI.";

/**
 * Owns how a workspace's status is derived: Claude Code hooks first, screen rules for engines without
 * hooks, plus web-UI permission approvals. Every status change goes through transition(), which is
 * where notifications fire, once per transition into "blocked" or "done".
 */
export class AgentStatusService {
  readonly approvals: ApprovalBroker;
  private settingsPath: string | null = null;
  private viewerProbe: () => boolean = () => false;
  // Workspace id -> when its last hook arrived.
  private readonly lastHookAt = new Map<string, number>();
  private readonly screenJudgedAt = new Map<string, number>();

  constructor(
    private readonly deps: AgentStatusDeps,
    approvals?: ApprovalBroker
  ) {
    this.approvals = approvals ?? new ApprovalBroker();
  }

  /** Writes the hook settings file; failures only disable hooks, they never stop the daemon. */
  async prepare(dataDir: string): Promise<void> {
    try {
      this.settingsPath = await prepareClaudeHooks(dataDir, this.approvals.timeout);
    } catch (err) {
      this.settingsPath = null;
      logEvent("error", "hooks", "claude_hooks_setup_failed", { error: errorMessage(err) });
    }
  }

  /** Path for `claude --settings`, or null when hooks are off. */
  get claudeSettingsPath(): string | null {
    return this.settingsPath;
  }

  /** The server tells us whether any web UI is connected; with none, approvals go straight to the terminal. */
  setViewerProbe(probe: () => boolean): void {
    this.viewerProbe = probe;
  }

  /** Hook-driven once a hook has actually arrived, so a Claude without hook support still gets screen rules. */
  usesHooks(ws: Workspace): boolean {
    return isClaudeEngine(ws.engine) && (this.lastHookAt.has(ws.id) || ws.statusSource?.kind === "hook");
  }

  transition(ws: Workspace, change: StatusChange, source: StatusSource): void {
    this.apply(ws, change, source);
    this.deps.publish(ws);
  }

  /**
   * A status set by the runtime itself (send, interrupt, session gone, chat process). The caller
   * broadcasts, so this does not publish, but it still clears attention and fires transition effects.
   */
  runtimeTransition(ws: Workspace, change: StatusChange, detail: string): void {
    this.apply(ws, change, { kind: "runtime", detail, at: Date.now() });
  }

  private apply(ws: Workspace, change: StatusChange, source: StatusSource): void {
    const previous = ws.status;
    ws.status = change.status;
    ws.activity = change.activity;
    ws.statusSource = source;
    ws.updatedAt = source.at;
    if (previous !== change.status) {
      logEvent("info", "status", "transition", {
        workspaceId: ws.id,
        from: previous,
        to: change.status,
        source: source.kind === "hook" ? `hook:${source.event}` : source.kind === "screen" ? source.rule : "runtime",
      });
      this.onTransition(ws, previous, change);
    }
  }

  private onTransition(ws: Workspace, previous: WorkspaceStatus, change: StatusChange): void {
    if (change.status === "blocked") {
      ws.needsAttention = true;
      this.deps.notify(`${ws.name} needs you`, change.detail ?? change.activity, "warning", ws.id);
      return;
    }
    if (previous === "blocked") ws.needsAttention = false;
    // Chat turns already announce completion from the runner; a second toast would be noise.
    if (change.status === "done" && ws.backend !== "chat") {
      ws.unread += 1;
      this.deps.notify(`${ws.name} finished`, change.activity, "success", ws.id);
    }
  }

  async handleHook(args: Record<string, unknown>, signal?: AbortSignal): Promise<HookReply> {
    const evt = parseHookRequest(args);
    const ws = this.deps.findWorkspace(evt.workspaceId);
    // findWorkspace also matches names; a hook must name the workspace by its exact id.
    if (!ws || ws.id !== evt.workspaceId) throw new ValidationError(`unknown workspace: ${evt.workspaceId}`);
    this.lastHookAt.set(ws.id, Date.now());
    if (evt.event === "SessionEnd") this.approvals.forgetSession(ws.id);

    const change = mapHookEvent(evt, ws.status);
    const source: StatusSource = {
      kind: "hook",
      event: evt.event,
      detail: change?.detail ?? evt.toolName,
      at: Date.now(),
    };
    if (evt.event === "PermissionRequest" && change) return this.awaitApproval(ws, evt, change, source, signal);
    // Informational events leave the status and its recorded source untouched.
    if (change) this.transition(ws, change, source);
    return {};
  }

  private async awaitApproval(
    ws: Workspace,
    evt: HookEvent,
    blocked: StatusChange,
    source: StatusSource,
    signal?: AbortSignal
  ): Promise<HookReply> {
    const toolName = evt.toolName ?? "tool";
    const key = approvalKey(toolName, evt.toolInput, evt.commandSha256);
    if (this.approvals.isAlwaysAllowed(ws.id, evt.sessionId, key)) {
      this.transition(ws, { status: "working", activity: `Allowed ${toolName} (always allow)` }, {
        ...source,
        detail: "session always-allow",
      });
      return { decision: { behavior: "allow" } };
    }
    if (!this.viewerProbe()) {
      this.transition(ws, blocked, { ...source, detail: `${toolName}: no web UI connected, answer in the terminal` });
      return {};
    }
    const request = this.approvals.request(
      ws.id,
      { toolName, inputSummary: summarizeToolInput(toolName, evt.toolInput) },
      signal
    );
    if (!request) {
      logEvent("warn", "approvals", "too_many_pending", { workspaceId: ws.id });
      this.transition(ws, blocked, { ...source, detail: `${toolName}: too many pending approvals` });
      return {};
    }
    ws.pendingApprovals = this.approvals.pendingFor(ws.id);
    this.transition(ws, blocked, source);
    logEvent("info", "approvals", "requested", { workspaceId: ws.id, approvalId: request.approval.id, tool: toolName });

    const outcome = await request.outcome;
    const live = this.deps.findWorkspace(ws.id) === ws;
    const remaining = this.approvals.pendingFor(ws.id);
    ws.pendingApprovals = remaining.length > 0 ? remaining : undefined;
    logEvent("info", "approvals", "settled", {
      workspaceId: ws.id,
      approvalId: request.approval.id,
      outcome: outcome.kind === "decided" ? outcome.decision : outcome.kind,
    });

    const at = Date.now();
    if (outcome.kind === "decided") {
      if (outcome.decision === "always") {
        if (key === null) {
          logEvent("warn", "approvals", "always_not_remembered", { workspaceId: ws.id, tool: toolName, reason: "no command hash" });
        }
        this.approvals.rememberAlwaysAllow(ws.id, evt.sessionId, key);
      }
      const allowed = outcome.decision !== "deny";
      if (live) {
        const verdict = `${allowed ? "Allowed" : "Denied"} ${toolName} from the web UI`;
        // Other requests still wait on the user, so the workspace stays blocked on the next one.
        const change: StatusChange =
          remaining.length > 0
            ? { status: "blocked", activity: `Needs approval: ${remaining[0].toolName}`, detail: verdict }
            : { status: "working", activity: verdict };
        this.transition(ws, change, { kind: "hook", event: "PermissionRequest", detail: `decision: ${outcome.decision}`, at });
      }
      return allowed ? { decision: { behavior: "allow" } } : { decision: { behavior: "deny", message: DENY_MESSAGE } };
    }
    if (live) {
      if (outcome.kind === "timeout") {
        // Claude now shows its own prompt, so the workspace is still blocked; never auto-allow.
        this.transition(ws, { status: "blocked", activity: `Approval timed out: answer ${toolName} in the terminal` }, {
          kind: "hook",
          event: "PermissionRequest",
          detail: "web approval timed out",
          at,
        });
      } else {
        this.deps.publish(ws);
      }
    }
    return {};
  }

  decide(workspaceId: string, approvalId: string, decision: unknown): boolean {
    if (decision !== "allow" && decision !== "always" && decision !== "deny") {
      throw new ValidationError("decision must be one of allow, always, deny");
    }
    return this.approvals.decide(workspaceId, approvalId, decision);
  }

  /**
   * Screen-rule fallback for tmux panes without hooks: judge each pane once per burst of output,
   * after it has been quiet for SCREEN_QUIET_MS. Hook-driven panes are judged only when stale.
   */
  async pollScreens(
    workspaces: readonly Workspace[],
    sessions: readonly TmuxSessionInfo[],
    capture: (sessionName: string) => Promise<string>,
    now = Date.now()
  ): Promise<void> {
    const byName = new Map(sessions.map((s) => [s.name, s]));
    for (const ws of workspaces) {
      if (ws.backend !== "tmux" || !ws.externalRef) continue;
      const live = byName.get(ws.externalRef);
      if (!live || live.activity <= 0 || now - live.activity < SCREEN_QUIET_MS) continue;
      const hookDriven = this.usesHooks(ws);
      if (hookDriven && !this.isHookStale(ws, live.activity, now)) continue;
      if (this.screenJudgedAt.get(ws.id) === live.activity) continue;

      let screen: string;
      try {
        screen = await capture(ws.externalRef);
      } catch (err) {
        logEvent("warn", "status", "screen_capture_failed", { workspaceId: ws.id, error: errorMessage(err) });
        continue;
      }
      this.screenJudgedAt.set(ws.id, live.activity);
      const match = evaluateScreenRules(ws.engine, screen, live.currentCommand);
      let status = match.status;
      // "done" means a turn ended; a pane that was never working (fresh, or already idle) stays as it was.
      if (status === "done" && ws.status !== "working" && ws.status !== "blocked") status = ws.status;
      if (status === ws.status && ws.statusSource?.kind === "screen" && ws.statusSource.rule === match.rule) continue;
      // A stale hook pane whose screen agrees keeps its hook source; only a missed transition is corrected.
      if (hookDriven && status === ws.status) continue;
      if (hookDriven) {
        logEvent("warn", "status", "hook_stale_fallback", { workspaceId: ws.id, from: ws.status, to: status, rule: match.rule });
      }
      this.transition(ws, { status, activity: screenActivity(ws, status, match.detail), detail: match.detail }, {
        kind: "screen",
        rule: match.rule,
        detail: match.detail,
        at: now,
      });
    }
  }

  /** No hook and no pane output for HOOK_STALE_MS while working/blocked, with no web approval in flight. */
  private isHookStale(ws: Workspace, paneActivity: number, now: number): boolean {
    if (ws.status !== "working" && ws.status !== "blocked") return false;
    if (this.approvals.pendingFor(ws.id).length > 0) return false;
    const hookAt = Math.max(this.lastHookAt.get(ws.id) ?? 0, ws.statusSource?.kind === "hook" ? ws.statusSource.at : 0);
    return now - hookAt >= HOOK_STALE_MS && now - paneActivity >= HOOK_STALE_MS;
  }

  explain(ws: Workspace): StatusExplanation {
    return {
      workspaceId: ws.id,
      name: ws.name,
      engine: ws.engine,
      backend: ws.backend,
      status: ws.status,
      activity: ws.activity,
      source: ws.statusSource ?? null,
      hooksEnabled: this.usesHooks(ws),
      pendingApprovals: this.approvals.pendingFor(ws.id),
    };
  }

  /** Cancels approvals and drops per-workspace memory; called when a workspace is removed. */
  forget(workspaceId: string): void {
    this.approvals.cancelWorkspace(workspaceId);
    this.approvals.forgetSession(workspaceId);
    this.lastHookAt.delete(workspaceId);
    this.screenJudgedAt.delete(workspaceId);
  }

  stop(): void {
    this.approvals.cancelAll();
  }
}

const SCREEN_ACTIVITY: Record<Exclude<WorkspaceStatus, "blocked" | "error">, string> = {
  working: "Working",
  done: "Turn finished",
  idle: "Waiting for input",
};

/** Keeps the runtime's activity text, except where it would contradict the new status (e.g. "Needs you"). */
function screenActivity(ws: Workspace, status: WorkspaceStatus, detail: string): string {
  if (status === "blocked") return `Needs you: ${detail}`;
  if (status === "error") return `Error: ${detail}`;
  return ws.status === "blocked" ? SCREEN_ACTIVITY[status] : ws.activity;
}
