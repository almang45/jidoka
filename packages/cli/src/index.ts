#!/usr/bin/env node
import net from "node:net";
import path from "node:path";
import type { ChildWaitResult, ReportResult, StatusExplanation, Workspace } from "@jidoka/shared";
import { resolveCliSocketPath } from "@jidoka/shared/paths";
import { runHook } from "./hook.js";

// Same resolver as the daemon's DataStore, so both agree on JIDOKA_DATA and the XDG rules.
const SOCKET_PATH = resolveCliSocketPath();
// Non-waiting commands answer quickly; `ops` refreshes kubectl/gcloud/gh and is the slowest.
const REQUEST_TIMEOUT_MS = 60_000;
// Same convention as timeout(1), so scripts can tell "children still running" from real failures.
const EXIT_WAIT_TIMED_OUT = 124;

/** Parents first, each followed by its subtree, so `list` reads as the agent tree. */
function treeOrder(list: Workspace[]): Array<{ ws: Workspace; depth: number }> {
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

function callSocket(
  cmd: string,
  args: Record<string, unknown> = {},
  opts: { wait?: boolean; timeoutMs?: number } = {}
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(SOCKET_PATH);
    let buf = "";
    let settled = false;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };

    // `send --wait` blocks for a whole agent turn, so only bounded commands get a timeout.
    const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const timer = opts.wait
      ? null
      : setTimeout(() => {
          settle(() =>
            reject(new Error(`Timed out after ${timeoutMs / 1000}s waiting for the daemon (${cmd})`))
          );
          conn.destroy();
        }, timeoutMs);

    conn.on("connect", () => {
      conn.write(`${JSON.stringify({ cmd, args })}\n`);
    });

    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx < 0) return;
      const line = buf.slice(0, idx);
      conn.end();
      settle(() => {
        try {
          const parsed = JSON.parse(line) as { ok: boolean; data?: unknown; error?: string };
          if (parsed.ok) resolve(parsed.data);
          else reject(new Error(parsed.error || "Unknown daemon error"));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });

    conn.on("error", (err) => {
      settle(() =>
        reject(
          new Error(
            `Cannot connect to Jidoka daemon at ${SOCKET_PATH} (${err.message}). Is the daemon running?`
          )
        )
      );
    });

    conn.on("close", () => {
      settle(() => reject(new Error(`Jidoka daemon closed the connection without a response (${cmd})`)));
    });
  });
}

function usage(): void {
  console.log(`⚓ jidoka — unified agent harness CLI

Usage:
  jidoka list
  jidoka new [--name NAME] [--engine claude|claude:<profile>|agy|shell] [--backend tmux|chat] [--cwd DIR]
             [--parent TARGET | --no-parent] [--no-notify] [--outlive-parent] [prompt]
                            inside a workspace the new agent is its child unless --no-parent
  jidoka report <message>   send a message to this workspace's parent, tagged [from <name>]
  jidoka wait --children any|all [--timeout SEC] [target]
                            block until any/all children are done, errored or exited (exit 124 on timeout)
  jidoka send <target> [--wait] <message>
  jidoka read <target> [--screen] [-n N]
  jidoka explain <target>   why a workspace has its status (hook event or screen rule, and when)
  jidoka interrupt <target>
  jidoka kill <target>
  jidoka notify <message>
  jidoka crew
  jidoka job add <title> <instructions> [--crew ID]
  jidoka ops
  jidoka login-url          print the Web UI login URL (contains the API token)
  jidoka hook <event>       internal: Claude Code hook entry point (reads hook JSON on stdin)
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    return;
  }

  const fromWorkspace = process.env.JIDOKA_WORKSPACE;

  if (cmd === "list" || cmd === "ls") {
    const list = (await callSocket("list")) as Workspace[];
    if (list.length === 0) {
      console.log("No active workspaces.");
      return;
    }
    for (const { ws: w, depth } of treeOrder(list)) {
      const branch = depth > 0 ? `${"  ".repeat(depth - 1)}└ ` : "";
      console.log(
        `${w.id.padEnd(14)} ${w.status.padEnd(9)} ${w.engine.padEnd(12)} ${w.backend.padEnd(6)} ${branch}${w.name} — ${w.activity}`
      );
    }
    return;
  }

  if (cmd === "new") {
    let name: string | undefined;
    let engine = "claude";
    let backend: string | undefined;
    let cwd = process.cwd();
    let parent: string | undefined;
    let noParent = false;
    let notify = true;
    let outliveParent = false;
    const rest: string[] = [];

    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--name" && argv[i + 1]) name = argv[++i];
      else if (a === "--engine" && argv[i + 1]) engine = argv[++i];
      else if (a === "--backend" && argv[i + 1]) backend = argv[++i];
      else if (a === "--terminal") backend = "tmux";
      else if (a === "--cwd" && argv[i + 1]) cwd = path.resolve(argv[++i]);
      else if (a === "--parent" && argv[i + 1]) parent = argv[++i];
      else if (a === "--no-parent") noParent = true;
      else if (a === "--no-notify") notify = false;
      else if (a === "--outlive-parent") outliveParent = true;
      else rest.push(a);
    }
    if (parent && noParent) throw new Error("--parent and --no-parent are mutually exclusive");
    // Agents spawning agents build a tree by default; the env var is what marks "inside a workspace".
    if (!parent && !noParent) parent = fromWorkspace || undefined;

    const prompt = rest.join(" ").trim() || undefined;
    const ws = (await callSocket("new", {
      name,
      engine,
      backend,
      cwd,
      prompt,
      parent,
      notify,
      outliveParent,
    })) as Workspace;
    const parentNote = ws.parentId ? ` child of ${ws.parentId}` : "";
    console.log(`Created ${ws.id} (${ws.name}) [${ws.engine} / ${ws.backend}]${parentNote}`);
    return;
  }

  if (cmd === "send") {
    const target = argv[1];
    if (!target) throw new Error("Missing <target>");
    let wait = false;
    const parts: string[] = [];
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === "--wait") wait = true;
      else parts.push(argv[i]);
    }
    const text = parts.join(" ").trim();
    if (!text) throw new Error("Missing <message>");
    const res = (await callSocket(
      "send",
      { target, text, wait, fromWorkspace },
      { wait }
    )) as { reply?: string };
    if (res.reply) console.log(res.reply);
    else console.log(`Sent to ${target}`);
    return;
  }

  if (cmd === "read") {
    const target = argv[1];
    if (!target) throw new Error("Missing <target>");
    let screen = false;
    let n = 5;
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === "--screen") screen = true;
      else if (argv[i] === "-n" && argv[i + 1]) n = Number(argv[++i]);
    }
    const res = (await callSocket("read", { target, screen, n })) as {
      screen?: string;
      messages?: Array<{ role: string; content: string }>;
    };
    if (res.screen !== undefined) {
      console.log(res.screen);
    } else {
      for (const m of res.messages ?? []) {
        console.log(`[${m.role}] ${m.content}\n`);
      }
    }
    return;
  }

  if (cmd === "hook") {
    await runHook(argv[1], callSocket);
    return;
  }

  if (cmd === "explain") {
    const target = argv[1];
    if (!target) throw new Error("Missing <target>");
    const info = (await callSocket("explain", { target })) as StatusExplanation;
    console.log(`${info.name} (${info.workspaceId}) [${info.engine} / ${info.backend}]`);
    console.log(`status:   ${info.status} — ${info.activity}`);
    const src = info.source;
    if (!src) {
      console.log("source:   none recorded yet");
    } else {
      const what =
        src.kind === "hook" ? `hook ${src.event}` : src.kind === "screen" ? `screen rule ${src.rule}` : "runtime";
      console.log(`source:   ${what}${src.detail ? ` (${src.detail})` : ""}`);
      console.log(`since:    ${new Date(src.at).toISOString()}`);
    }
    console.log(`tracking: ${info.hooksEnabled ? "Claude Code hooks" : "screen rules"}`);
    for (const ap of info.pendingApprovals) {
      console.log(`pending:  ${ap.toolName}: ${ap.inputSummary} (expires ${new Date(ap.expiresAt).toISOString()})`);
    }
    return;
  }

  if (cmd === "report") {
    const message = argv.slice(1).join(" ").trim();
    if (!message) throw new Error("Missing <message>");
    if (!fromWorkspace) throw new Error("jidoka report must run inside a Jidoka workspace (JIDOKA_WORKSPACE is unset)");
    const res = (await callSocket("report", { message, fromWorkspace })) as ReportResult;
    console.log(res.queued ? `Queued for ${res.parentId} (parent is mid-turn or was interrupted)` : `Reported to ${res.parentId}`);
    return;
  }

  if (cmd === "wait") {
    let children: string | undefined;
    let timeout: number | undefined;
    let target: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--children" && argv[i + 1]) children = argv[++i];
      else if (a === "--timeout" && argv[i + 1]) timeout = Number(argv[++i]);
      else if (a.startsWith("-")) throw new Error(`Unknown option: ${a}`);
      else target = a;
    }
    if (children !== "any" && children !== "all") throw new Error("Usage: jidoka wait --children any|all [--timeout SEC] [target]");
    // Infinity/NaN serialize to null in JSON, which the daemon reads as "no timeout": reject them here.
    if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) {
      throw new Error("Usage: jidoka wait --children any|all [--timeout SEC] [target] (--timeout must be a finite positive number of seconds)");
    }
    const res = (await callSocket(
      "wait",
      { children, timeout, target, fromWorkspace },
      { wait: true }
    )) as ChildWaitResult;
    if (res.children.length === 0) console.log(`${res.parentId} has no children.`);
    for (const c of res.children) {
      console.log(`${c.id.padEnd(14)} ${(c.outcome ?? "pending").padEnd(8)} ${c.status.padEnd(9)} ${c.name}`);
    }
    if (res.timedOut) {
      console.error(`Timed out waiting for ${children} children of ${res.parentId}`);
      process.exit(EXIT_WAIT_TIMED_OUT);
    }
    return;
  }

  if (cmd === "interrupt") {
    await callSocket("interrupt", { target: argv[1] });
    console.log(`Interrupted ${argv[1]}`);
    return;
  }

  if (cmd === "kill") {
    await callSocket("kill", { target: argv[1] });
    console.log(`Removed ${argv[1]}`);
    return;
  }

  if (cmd === "notify") {
    const message = argv.slice(1).join(" ").trim();
    await callSocket("notify", { title: "Jidoka CLI", message, fromWorkspace });
    console.log("Notified.");
    return;
  }

  if (cmd === "crew") {
    const data = await callSocket("crew");
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === "job" && argv[1] === "add") {
    const title = argv[2];
    const instructions = argv[3] || "";
    let crewId: string | undefined;
    for (let i = 4; i < argv.length; i++) {
      if (argv[i] === "--crew" && argv[i + 1]) crewId = argv[++i];
    }
    const job = await callSocket("job.add", {
      title,
      instructions,
      crewId,
      cwd: process.cwd(),
    });
    console.log(JSON.stringify(job, null, 2));
    return;
  }

  if (cmd === "login-url") {
    const { url } = (await callSocket("login-url")) as { url: string };
    console.log(url);
    return;
  }

  if (cmd === "ops") {
    const ops = await callSocket("ops");
    console.log(JSON.stringify(ops, null, 2));
    return;
  }

  usage();
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
