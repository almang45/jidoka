import type {
  ChildOutcome,
  ChildWaitEntry,
  ChildWaitMode,
  ChildWaitResult,
  ReportResult,
  ServerEvent,
  Workspace,
  WorkspaceStatus,
} from "@nakhoda/shared";
import { ChatBusyError } from "./runtime/chatRunner.js";
import { ValidationError } from "./runtime/engines.js";
import { errorMessage, logEvent } from "./log.js";

export const DEFAULT_MAX_CHILDREN = 10;
/** Levels in one tree, root included: root + 3 generations of sub-agents. */
export const DEFAULT_MAX_TREE_DEPTH = 4;
// Hooks and chat turns can flap (done -> working -> done) within a second; only a settled state is worth a parent turn.
export const NOTE_DEBOUNCE_MS = 1500;
// A parent stuck mid-turn must not accumulate unbounded notes in daemon memory.
const MAX_QUEUED_NOTES = 50;
const MAX_REPORT_CHARS = 16 * 1024;
const MAX_NOTE_DETAIL_CHARS = 120;
const MAX_WAIT_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

type NotableStatus = Extract<WorkspaceStatus, "blocked" | "done" | "error">;
const NOTABLE: ReadonlySet<WorkspaceStatus> = new Set<WorkspaceStatus>(["blocked", "done", "error"]);

/** A shell parent would run a note as a command, so only agent engines receive notes and reports. */
function acceptsNotes(parent: Workspace): boolean {
  return parent.engine !== "shell";
}

function isNotable(status: WorkspaceStatus): status is NotableStatus {
  return NOTABLE.has(status);
}

export class HierarchyError extends ValidationError {}

/** The waiting client went away; nobody is left to receive the result. */
export class WaitAbortedError extends Error {
  constructor() {
    super("wait cancelled: client disconnected");
    this.name = "WaitAbortedError";
  }
}

function positiveIntEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= min) return value;
  logEvent("warn", "hierarchy", "invalid_config", { name, value: raw, fallback });
  return fallback;
}

export function maxChildrenPerParent(): number {
  return positiveIntEnv("NAKHODA_MAX_CHILDREN", DEFAULT_MAX_CHILDREN, 1);
}

export function maxTreeDepth(): number {
  return positiveIntEnv("NAKHODA_MAX_TREE_DEPTH", DEFAULT_MAX_TREE_DEPTH, 2);
}

export function parseWaitMode(value: unknown): ChildWaitMode {
  if (value === undefined || value === null || value === "") return "all";
  if (value === "any" || value === "all") return value;
  throw new ValidationError("children must be one of any, all");
}

/** Seconds from the client, as milliseconds; undefined waits forever. */
export function parseWaitTimeout(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const seconds = typeof value === "number" ? value : Number(value);
  const ms = Math.round(seconds * 1000);
  if (!Number.isFinite(seconds) || ms <= 0 || ms > MAX_WAIT_TIMEOUT_MS) {
    throw new ValidationError(`timeout must be a number of seconds in (0, ${MAX_WAIT_TIMEOUT_MS / 1000}]`);
  }
  return ms;
}

function indexById(list: readonly Workspace[]): Map<string, Workspace> {
  return new Map(list.map((w) => [w.id, w]));
}

export function childrenOf(parentId: string, list: readonly Workspace[]): Workspace[] {
  return list.filter((w) => w.parentId === parentId);
}

/** Ancestor ids nearest-first; throws on a cycle so a corrupt tree never loops forever. */
export function ancestorIds(ws: Workspace, list: readonly Workspace[]): string[] {
  const byId = indexById(list);
  const seen = new Set<string>([ws.id]);
  const out: string[] = [];
  let cur = ws;
  while (cur.parentId) {
    const parent = byId.get(cur.parentId);
    if (!parent) break;
    if (seen.has(parent.id)) throw new HierarchyError(`Cycle in agent tree at ${parent.id}`);
    seen.add(parent.id);
    out.push(parent.id);
    cur = parent;
  }
  return out;
}

export interface HierarchyRepairReport {
  defaulted: number;
  detached: string[];
}

/**
 * Brings persisted state up to the tree invariants: absent parentId becomes null, and links to
 * missing workspaces, self-links and cycles are cut (the node becomes a root) so walks terminate.
 */
export function normalizeHierarchy(workspaces: Workspace[]): HierarchyRepairReport {
  const report: HierarchyRepairReport = { defaulted: 0, detached: [] };
  const byId = indexById(workspaces);
  for (const ws of workspaces) {
    if (ws.parentId === undefined) {
      ws.parentId = null;
      report.defaulted++;
    } else if (ws.parentId !== null && (ws.parentId === ws.id || !byId.has(ws.parentId))) {
      ws.parentId = null;
      report.detached.push(ws.id);
    }
  }
  for (const ws of workspaces) {
    const seen = new Set<string>([ws.id]);
    let cur = ws;
    while (cur.parentId) {
      const parent = byId.get(cur.parentId);
      if (!parent) break;
      if (parent.id === ws.id) {
        // ws closes a cycle; cutting here leaves every other member reachable from ws.
        ws.parentId = null;
        report.detached.push(ws.id);
        break;
      }
      // A cycle above ws (not through it) is cut when one of its own members is visited.
      if (seen.has(parent.id)) break;
      seen.add(parent.id);
      cur = parent;
    }
  }
  if (report.detached.length > 0) {
    logEvent("warn", "hierarchy", "tree_repaired", {
      detached: report.detached,
      action: "invalid or cyclic parent links reset to null",
    });
  }
  return report;
}

/** Short note appended to every agent's system prompt so agents know the tree commands exist. */
export function hierarchyPromptNote(ws: Pick<Workspace, "parentId">): string {
  const base =
    "Sub-agents: `nakhoda new` run here creates a child of this workspace (killed with it unless --outlive-parent). " +
    "Children's blocked/done/error/exit arrive as `[from <child>]` notes; `nakhoda wait --children any|all [--timeout SEC]` blocks until they finish.";
  return ws.parentId
    ? `${base} You are a child agent: send progress and results to your parent with \`nakhoda report <message>\`.`
    : base;
}

export interface HierarchyHost {
  workspaces(): Workspace[];
  findWorkspace(idOrName: string): Workspace | undefined;
  /** Regular send path; rejects with ChatBusyError while the parent is mid-turn. */
  deliver(parentId: string, text: string, fromName?: string): Promise<void>;
  /** Persist and broadcast a workspace whose tree fields changed. */
  touch(ws: Workspace): void;
}

interface QueuedNote {
  text: string;
  fromName: string;
}

interface Waiter {
  parentId: string;
  mode: ChildWaitMode;
  children: Map<string, { name: string; status: WorkspaceStatus }>;
  finish: (result: ChildWaitResult | Error) => void;
}

/**
 * Owns the parent/child relation between workspaces: validation, automatic status notes to
 * parents, `report` delivery, `wait --children` waiters and cascade removal. It never detects
 * status itself; it reacts to the harness's workspace_updated/workspace_removed events.
 */
export class AgentHierarchy {
  private readonly lastStatus = new Map<string, WorkspaceStatus>();
  private readonly lastNotified = new Map<string, NotableStatus>();
  private readonly pendingNotes = new Map<string, { status: NotableStatus; timer: NodeJS.Timeout }>();
  private readonly outbox = new Map<string, QueuedNote[]>();
  private readonly liveness = new Map<string, boolean>();
  private readonly dying = new Set<string>();
  /** Parents the user interrupted: their notes are held so a note cannot restart what the user just stopped. */
  private readonly heldAfterInterrupt = new Set<string>();
  private readonly waiters = new Set<Waiter>();

  constructor(
    private readonly host: HierarchyHost,
    private readonly debounceMs = NOTE_DEBOUNCE_MS
  ) {}

  /** Record current statuses so state loaded from disk is not mistaken for fresh transitions. */
  baseline(): void {
    for (const ws of this.host.workspaces()) this.lastStatus.set(ws.id, ws.status);
  }

  stop(): void {
    for (const { timer } of this.pendingNotes.values()) clearTimeout(timer);
    this.pendingNotes.clear();
    for (const waiter of [...this.waiters]) waiter.finish(new Error("Nakhoda daemon is stopping"));
  }

  pendingWaiterCount(): number {
    return this.waiters.size;
  }

  onEvent(event: ServerEvent): void {
    if (event.type === "workspace_updated") {
      const prevStatus = this.lastStatus.get(event.workspace.id);
      this.observeStatus(event.workspace);
      this.flushOutbox(event.workspace, prevStatus);
      this.evaluateWaiters();
    } else if (event.type === "workspace_removed") {
      this.forget(event.id);
      this.evaluateWaiters();
    }
  }

  // ---- Tree validation ----

  /** Resolves and validates the parent for a workspace about to be created. */
  resolveParent(ref: string): Workspace {
    const list = this.host.workspaces();
    const parent = this.host.findWorkspace(ref);
    if (!parent) throw new HierarchyError(`Parent workspace not found: ${ref}`);
    if (this.dying.has(parent.id)) throw new HierarchyError(`Parent ${parent.name} is being removed`);
    const levels = ancestorIds(parent, list).length + 2;
    const maxDepth = maxTreeDepth();
    if (levels > maxDepth) {
      throw new HierarchyError(
        `A child of ${parent.name} would make the agent tree ${levels} levels deep (max ${maxDepth}, NAKHODA_MAX_TREE_DEPTH)`
      );
    }
    const maxChildren = maxChildrenPerParent();
    if (childrenOf(parent.id, list).length >= maxChildren) {
      throw new HierarchyError(`${parent.name} already has ${maxChildren} children (max, NAKHODA_MAX_CHILDREN)`);
    }
    return parent;
  }

  // ---- Notes to parents ----

  async report(childRef: string, message: string): Promise<ReportResult> {
    const child = this.host.findWorkspace(childRef);
    if (!child) throw new ValidationError(`Workspace not found: ${childRef}`);
    const text = message.trim();
    if (!text) throw new ValidationError("Missing report message");
    if (text.length > MAX_REPORT_CHARS) throw new ValidationError(`Report exceeds ${MAX_REPORT_CHARS} characters`);
    const parent = child.parentId ? this.byId(child.parentId) : undefined;
    if (!parent) throw new ValidationError(`${child.name} has no parent to report to`);
    if (!acceptsNotes(parent)) {
      throw new ValidationError(
        `${parent.name} is a plain shell; reports would be typed as shell commands. Use \`nakhoda notify\` instead`
      );
    }
    // An explicit report ignores --no-notify: that flag only silences automatic notes.
    const queued = await this.deliverTo(parent.id, { text, fromName: child.name });
    logEvent("info", "hierarchy", "report_sent", { childId: child.id, parentId: parent.id, queued });
    return { parentId: parent.id, queued };
  }

  private observeStatus(ws: Workspace): void {
    const prev = this.lastStatus.get(ws.id);
    this.lastStatus.set(ws.id, ws.status);
    if (prev === undefined || prev === ws.status) return;
    if (!isNotable(ws.status)) {
      // Leaving a notable state re-arms the note for the next time the child gets there.
      this.cancelPendingNote(ws.id);
      this.lastNotified.delete(ws.id);
      return;
    }
    if (!ws.parentId || ws.notifyParent === false) return;
    this.cancelPendingNote(ws.id);
    const status = ws.status;
    const timer = setTimeout(() => this.firePendingNote(ws.id, status), this.debounceMs);
    this.pendingNotes.set(ws.id, { status, timer });
  }

  private cancelPendingNote(id: string): void {
    const pending = this.pendingNotes.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingNotes.delete(id);
  }

  private firePendingNote(id: string, status: NotableStatus): void {
    this.pendingNotes.delete(id);
    const ws = this.byId(id);
    if (ws?.status !== status || this.lastNotified.get(id) === status) return;
    this.lastNotified.set(id, status);
    const detail = ws.activity ? ` · ${ws.activity.slice(0, MAX_NOTE_DETAIL_CHARS)}` : "";
    this.sendAutomaticNote(ws, `status: ${status}${detail}`);
  }

  private noteExited(ws: Workspace, reason: string): void {
    this.cancelPendingNote(ws.id);
    this.sendAutomaticNote(ws, `status: exited · ${reason}`);
  }

  private sendAutomaticNote(child: Workspace, text: string): void {
    const parentId = child.parentId;
    if (!parentId || child.notifyParent === false || this.dying.has(parentId)) return;
    const parent = this.byId(parentId);
    if (!parent) return;
    if (!acceptsNotes(parent)) {
      logEvent("debug", "hierarchy", "parent_note_skipped", { childId: child.id, parentId, reason: "shell parent" });
      return;
    }
    this.deliverTo(parentId, { text, fromName: child.name }).then(
      (queued) => logEvent("info", "hierarchy", "parent_note_sent", { childId: child.id, parentId, text, queued }),
      (err: unknown) =>
        logEvent("warn", "hierarchy", "parent_note_failed", { childId: child.id, parentId, error: errorMessage(err) })
    );
  }

  /** Resolves true when the note was queued because the parent is mid-turn. */
  private async deliverTo(parentId: string, note: QueuedNote): Promise<boolean> {
    // Keep order: once anything is queued (or held) for this parent, later notes wait behind it.
    if (this.outbox.has(parentId) || this.heldAfterInterrupt.has(parentId)) {
      this.enqueue(parentId, [note]);
      return true;
    }
    try {
      await this.host.deliver(parentId, note.text, note.fromName);
      return false;
    } catch (err) {
      if (!(err instanceof ChatBusyError)) throw err;
      this.enqueue(parentId, [note]);
      return true;
    }
  }

  private enqueue(parentId: string, notes: QueuedNote[], front = false): void {
    const queue = this.outbox.get(parentId) ?? [];
    if (front) queue.unshift(...notes);
    else queue.push(...notes);
    const dropped = queue.length - MAX_QUEUED_NOTES;
    if (dropped > 0) {
      queue.splice(0, dropped);
      logEvent("warn", "hierarchy", "parent_notes_dropped", { parentId, dropped });
    }
    this.outbox.set(parentId, queue);
  }

  /**
   * Called before the user (or an agent) interrupts a workspace. Rule: notes for it are held until a
   * new turn starts by other means (status enters "working"); they then go out when that turn ends.
   */
  holdNotesAfterInterrupt(parentId: string): void {
    if (this.heldAfterInterrupt.has(parentId)) return;
    this.heldAfterInterrupt.add(parentId);
    logEvent("debug", "hierarchy", "parent_notes_held", { parentId, reason: "interrupted" });
  }

  /** Queued notes go out as one message, so a burst of child updates costs the parent one turn. */
  private flushOutbox(parent: Workspace, prevStatus?: WorkspaceStatus): void {
    if (this.heldAfterInterrupt.has(parent.id)) {
      // Only a fresh transition into working lifts the hold; the interrupt's own "working" echoes must not.
      if (parent.status !== "working" || prevStatus === "working") return;
      this.heldAfterInterrupt.delete(parent.id);
      logEvent("debug", "hierarchy", "parent_notes_released", { parentId: parent.id });
    }
    const queue = this.outbox.get(parent.id);
    if (!queue || parent.status === "working") return;
    if (!acceptsNotes(parent)) {
      this.outbox.delete(parent.id);
      logEvent("info", "hierarchy", "parent_notes_dropped", { parentId: parent.id, dropped: queue.length, reason: "shell parent" });
      return;
    }
    this.outbox.delete(parent.id);
    const [first] = queue;
    const delivery =
      queue.length === 1
        ? this.host.deliver(parent.id, first.text, first.fromName)
        : this.host.deliver(parent.id, queue.map((n) => `[from ${n.fromName}] ${n.text}`).join("\n"));
    delivery.then(
      () => logEvent("info", "hierarchy", "queued_notes_delivered", { parentId: parent.id, count: queue.length }),
      (err: unknown) => {
        if (err instanceof ChatBusyError) {
          this.enqueue(parent.id, queue, true);
          return;
        }
        logEvent("warn", "hierarchy", "queued_notes_failed", {
          parentId: parent.id,
          count: queue.length,
          error: errorMessage(err),
        });
      }
    );
  }

  /** The session exists now, so the next poll that misses it is an exit rather than a first observation. */
  markSessionStarted(id: string): void {
    this.liveness.set(id, true);
  }

  /** tmux sessions can die without Nakhoda removing the workspace; treat that as the child exiting. */
  observeTmuxLiveness(liveSessions: ReadonlySet<string>): void {
    let changed = false;
    for (const ws of this.host.workspaces()) {
      if (ws.backend !== "tmux" || !ws.externalRef) continue;
      const alive = liveSessions.has(ws.externalRef);
      const prev = this.liveness.get(ws.id);
      if (prev === alive) continue;
      this.liveness.set(ws.id, alive);
      changed = true;
      // Workspaces loaded from disk have no record yet: their first observation is a baseline, not an exit.
      if (prev === true && !alive) this.noteExited(ws, "session ended");
    }
    if (changed) this.evaluateWaiters();
  }

  // ---- wait --children ----

  waitChildren(
    parentRef: string,
    mode: ChildWaitMode,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<ChildWaitResult> {
    const parent = this.host.findWorkspace(parentRef);
    if (!parent) return Promise.reject(new ValidationError(`Workspace not found: ${parentRef}`));
    if (this.dying.has(parent.id)) return Promise.reject(new HierarchyError(`${parent.name} is being removed`));
    if (opts.signal?.aborted) return Promise.reject(new WaitAbortedError());

    // The set is fixed at call time so "all" has a stable meaning while children keep spawning.
    const children = new Map(
      childrenOf(parent.id, this.host.workspaces()).map((c) => [c.id, { name: c.name, status: c.status }])
    );

    return new Promise<ChildWaitResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = (): void => {
        logEvent("info", "hierarchy", "wait_aborted", { parentId: parent.id });
        waiter.finish(new WaitAbortedError());
      };
      const waiter: Waiter = {
        parentId: parent.id,
        mode,
        children,
        finish: (result) => {
          // Exactly-once: whichever of satisfied/timeout/abort/parent-removed comes first wins.
          if (!this.waiters.delete(waiter)) return;
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
          if (result instanceof Error) reject(result);
          else resolve(result);
        },
      };

      if (this.isSatisfied(waiter)) {
        resolve(this.summarize(waiter, false));
        return;
      }
      this.waiters.add(waiter);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts.timeoutMs !== undefined) {
        timer = setTimeout(() => waiter.finish(this.summarize(waiter, true)), opts.timeoutMs);
      }
    });
  }

  private outcomeOf(id: string): ChildOutcome | null {
    const ws = this.byId(id);
    if (!ws || this.liveness.get(id) === false) return "exited";
    if (ws.status === "done" || ws.status === "error") return ws.status;
    return null;
  }

  private isSatisfied(waiter: Waiter): boolean {
    if (waiter.children.size === 0) return true;
    const outcomes = [...waiter.children.keys()].map((id) => this.outcomeOf(id));
    return waiter.mode === "any" ? outcomes.some((o) => o !== null) : outcomes.every((o) => o !== null);
  }

  private summarize(waiter: Waiter, timedOut: boolean): ChildWaitResult {
    const entries: ChildWaitEntry[] = [...waiter.children].map(([id, snap]) => {
      const ws = this.byId(id);
      return { id, name: ws?.name ?? snap.name, status: ws?.status ?? snap.status, outcome: this.outcomeOf(id) };
    });
    return { parentId: waiter.parentId, mode: waiter.mode, timedOut, children: entries };
  }

  private evaluateWaiters(): void {
    for (const waiter of [...this.waiters]) {
      // A dying parent fails first: its children vanish before it does and must not read as "all exited".
      if (this.dying.has(waiter.parentId) || !this.byId(waiter.parentId)) {
        waiter.finish(new Error(`Parent workspace ${waiter.parentId} was removed while waiting`));
      } else if (this.isSatisfied(waiter)) {
        waiter.finish(this.summarize(waiter, false));
      }
    }
  }

  // ---- Lifecycle ----

  /**
   * Removes ws and, depth-first, every descendant not started with --outlive-parent; those are
   * re-parented to null instead. Exit notes to parents removed in the same cascade are skipped.
   */
  async removeTree(root: Workspace, removeOne: (ws: Workspace) => Promise<void>): Promise<void> {
    const doomed: Workspace[] = [];
    const visited = new Set<string>();
    const visit = (ws: Workspace): void => {
      visited.add(ws.id);
      for (const child of childrenOf(ws.id, this.host.workspaces())) {
        if (visited.has(child.id)) continue;
        if (child.outliveParent) this.orphan(child);
        else visit(child);
      }
      doomed.push(ws);
    };
    visit(root);
    for (const ws of doomed) this.dying.add(ws.id);
    this.evaluateWaiters();

    const failures: string[] = [];
    try {
      for (const ws of doomed) {
        try {
          await removeOne(ws);
          if (ws.id !== root.id) {
            logEvent("info", "hierarchy", "child_removed_with_parent", { workspaceId: ws.id, rootId: root.id });
          }
          this.noteExited(ws, "killed");
        } catch (err) {
          failures.push(`${ws.name}: ${errorMessage(err)}`);
          logEvent("error", "hierarchy", "cascade_remove_failed", { workspaceId: ws.id, error: errorMessage(err) });
        }
      }
    } finally {
      for (const ws of doomed) this.dying.delete(ws.id);
    }
    if (failures.length > 0) throw new Error(`Failed to remove ${failures.join("; ")}`);
  }

  private orphan(child: Workspace): void {
    const formerParentId = child.parentId;
    child.parentId = null;
    logEvent("info", "hierarchy", "orphan_reparented", { workspaceId: child.id, name: child.name, formerParentId });
    this.host.touch(child);
  }

  private forget(id: string): void {
    this.cancelPendingNote(id);
    this.lastStatus.delete(id);
    this.lastNotified.delete(id);
    this.liveness.delete(id);
    this.heldAfterInterrupt.delete(id);
    const queued = this.outbox.get(id);
    if (queued) {
      this.outbox.delete(id);
      logEvent("warn", "hierarchy", "parent_notes_dropped", { parentId: id, dropped: queued.length, reason: "removed" });
    }
  }

  private byId(id: string): Workspace | undefined {
    return this.host.workspaces().find((w) => w.id === id);
  }
}
