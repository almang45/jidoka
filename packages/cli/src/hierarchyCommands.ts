import type { ChildWaitResult, ReportResult, Workspace } from "@nakhoda/shared";

/** Same convention as timeout(1), so scripts can tell "children still running" from real failures. */
export const EXIT_WAIT_TIMED_OUT = 124;

const WAIT_USAGE = "Usage: nakhoda wait --children any|all [--timeout SEC] [target]";

export type SocketCall = (
  cmd: string,
  args?: Record<string, unknown>,
  opts?: { wait?: boolean; timeoutMs?: number }
) => Promise<unknown>;

export interface CommandIo {
  log: (line: string) => void;
  error: (line: string) => void;
}

/** Parents first, each followed by its subtree, so `list` reads as the agent tree. */
export function treeOrder(list: Workspace[]): Array<{ ws: Workspace; depth: number }> {
  const ids = new Set(list.map((w) => w.id));
  const out: Array<{ ws: Workspace; depth: number }> = [];
  const seen = new Set<string>();
  const visit = (ws: Workspace, depth: number): void => {
    if (seen.has(ws.id)) return;
    seen.add(ws.id);
    out.push({ ws, depth });
    for (const child of list.filter((w) => w.parentId === ws.id)) visit(child, depth + 1);
  };
  for (const ws of list) if (!ws.parentId || !ids.has(ws.parentId)) visit(ws, 0);
  // Anything unreachable from a root (a cycle) is still listed rather than hidden.
  for (const ws of list) visit(ws, 0);
  return out;
}

export function formatTreeLines(list: Workspace[]): string[] {
  return treeOrder(list).map(({ ws: w, depth }) => {
    const branch = depth > 0 ? `${"  ".repeat(depth - 1)}└ ` : "";
    return `${w.id.padEnd(14)} ${w.status.padEnd(9)} ${w.engine.padEnd(12)} ${w.backend.padEnd(6)} ${branch}${w.name} — ${w.activity}`;
  });
}

export async function runReport(
  argv: string[],
  fromWorkspace: string | undefined,
  call: SocketCall,
  io: CommandIo
): Promise<void> {
  const message = argv.join(" ").trim();
  if (!message) throw new Error("Missing <message>");
  if (!fromWorkspace) throw new Error("nakhoda report must run inside a Nakhoda workspace (NAKHODA_WORKSPACE is unset)");
  const res = (await call("report", { message, fromWorkspace })) as ReportResult;
  io.log(res.queued ? `Queued for ${res.parentId} (parent is mid-turn or was interrupted)` : `Reported to ${res.parentId}`);
}

export interface WaitArgs {
  children: "any" | "all";
  timeout?: number;
  target?: string;
}

export function parseWaitArgs(argv: string[]): WaitArgs {
  let children: string | undefined;
  let timeout: number | undefined;
  let target: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--children" && argv[i + 1]) children = argv[++i];
    else if (a === "--timeout" && argv[i + 1]) timeout = Number(argv[++i]);
    else if (a.startsWith("-")) throw new Error(`Unknown option: ${a}`);
    else target = a;
  }
  if (children !== "any" && children !== "all") throw new Error(WAIT_USAGE);
  // Infinity/NaN serialize to null in JSON, which the daemon reads as "no timeout": reject them here.
  if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) {
    throw new Error(`${WAIT_USAGE} (--timeout must be a finite positive number of seconds)`);
  }
  return { children, timeout, target };
}

/** Returns the process exit code: 0, or EXIT_WAIT_TIMED_OUT when children were still running. */
export async function runWait(
  argv: string[],
  fromWorkspace: string | undefined,
  call: SocketCall,
  io: CommandIo
): Promise<number> {
  const { children, timeout, target } = parseWaitArgs(argv);
  const res = (await call("wait", { children, timeout, target, fromWorkspace }, { wait: true })) as ChildWaitResult;
  if (res.children.length === 0) io.log(`${res.parentId} has no children.`);
  for (const c of res.children) {
    io.log(`${c.id.padEnd(14)} ${(c.outcome ?? "pending").padEnd(8)} ${c.status.padEnd(9)} ${c.name}`);
  }
  if (res.timedOut) {
    io.error(`Timed out waiting for ${children} children of ${res.parentId}`);
    return EXIT_WAIT_TIMED_OUT;
  }
  return 0;
}
