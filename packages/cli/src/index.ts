#!/usr/bin/env node
import "./legacyEnv.js";
import net from "node:net";
import path from "node:path";
import type { ScheduledPrompt, Space, StatusExplanation, Workspace, WorkspaceRemovalResult } from "@nakhoda/shared";
import { runKnowledgeCommand } from "./knowledge.js";
import { formatSpaceGroups, runSpaceCommand } from "./spaceCommands.js";
import { resolveCliSocketPath } from "@nakhoda/shared/paths";
import { runHook } from "./hook.js";
import { runReport, runWait } from "./hierarchyCommands.js";
import { GIT_COMMANDS, reportRemoval, reportWorktree, requestTimeoutMs, runGitCommand } from "./gitCommands.js";

// Same resolver as the daemon's DataStore, so both agree on NAKHODA_DATA and the XDG rules.
const SOCKET_PATH = resolveCliSocketPath();
// Non-waiting commands answer quickly; `ops` refreshes kubectl/gcloud/gh and is the slowest.
const REQUEST_TIMEOUT_MS = 60_000;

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
    const timeoutMs = opts.timeoutMs ?? requestTimeoutMs(cmd, REQUEST_TIMEOUT_MS);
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
            `Cannot connect to Nakhoda daemon at ${SOCKET_PATH} (${err.message}). Is the daemon running?`
          )
        )
      );
    });

    conn.on("close", () => {
      settle(() => reject(new Error(`Nakhoda daemon closed the connection without a response (${cmd})`)));
    });
  });
}

function usage(): void {
  console.log(`⚓ nakhoda — unified agent harness CLI

Usage:
  nakhoda list
  nakhoda new [--name NAME] [--template SLUG] [--engine claude|claude:<profile>|agy|shell] [--backend tmux|chat] [--cwd DIR] [--worktree]
             [--space SPACE] [--parent TARGET | --no-parent] [--no-notify] [--outlive-parent] [prompt]
                            inside a workspace the new agent is its child (and joins its space) unless --no-parent
  nakhoda space [list] | add <name> [--color #hex] [--account NAME] | edit <space> [--name N] [--color #hex] [--account NAME|none]
  nakhoda space rm <space> | move <workspace> <space|none>
                            group workspaces; a space's account pins plain \`claude\` for workspaces created in it
  nakhoda report <message>   send a message to this workspace's parent, tagged [from <name>]
  nakhoda wait --children any|all [--timeout SEC] [target]
                            block until any/all children are done, errored or exited (exit 124 on timeout)
  nakhoda send <target> [--wait] <message>
  nakhoda read <target> [--screen] [-n N]
  nakhoda explain <target>   why a workspace has its status (hook event or screen rule, and when)
  nakhoda interrupt <target>
  nakhoda kill <target>
  nakhoda notify <message>
  nakhoda crew
  nakhoda job add <title> <instructions> [--crew ID] [--worktree]
  nakhoda checkpoint <target> [label]     snapshot the workspace's files (HEAD/index/stash untouched)
  nakhoda checkpoints <target>            list checkpoints
  nakhoda rollback <target> <id> [--force]  restore files to a checkpoint (saves a pre-rollback one first)
  nakhoda changes <target>                uncommitted changes in the workspace's repo, against HEAD
  nakhoda diff <target> [path...]         unified diff of changed files (all of them without a path)
  nakhoda schedule list
  nakhoda schedule pause|resume|run <id|name>
  nakhoda ops
  nakhoda template list | show <slug>
  nakhoda memory show [MEMORY|USER] | edit-path [MEMORY|USER] | append <MEMORY|USER> <text>
  nakhoda search <query> [-n N]
  nakhoda login-url          print the Web UI login URL (contains the API token)
  nakhoda hook <event>       internal: Claude Code hook entry point (reads hook JSON on stdin)
`);
}

function formatTime(ms: number | undefined): string {
  return ms ? new Date(ms).toLocaleString() : "-";
}

function printSchedule(s: ScheduledPrompt): void {
  const state = s.enabled ? "active" : "paused";
  const last = s.lastStatus ? `${s.lastStatus} @ ${formatTime(s.lastFinishedAt ?? s.lastRunAt)}` : "never run";
  const deliver = s.deliver?.length ? ` -> ${s.deliver.join(",")} (${s.notifyOn ?? "always"})` : "";
  console.log(`${s.id.padEnd(16)} ${state.padEnd(7)} ${s.cron.padEnd(16)} ${s.name}${deliver}`);
  console.log(`${"".padEnd(16)} last: ${last}; next: ${formatTime(s.nextRunAt)}`);
  if (s.lastError) console.log(`${"".padEnd(16)} error: ${s.lastError}`);
}

async function scheduleCommand(sub: string | undefined, target: string | undefined): Promise<void> {
  if (sub === "list" || sub === "ls" || sub === undefined) {
    const list = (await callSocket("schedule.list")) as ScheduledPrompt[];
    if (list.length === 0) console.log("No schedules.");
    for (const s of list) printSchedule(s);
    return;
  }
  if (sub !== "pause" && sub !== "resume" && sub !== "run") {
    throw new Error(`Unknown schedule subcommand: ${sub} (expected list, pause, resume or run)`);
  }
  if (!target) throw new Error(`Missing <id|name> for schedule ${sub}`);
  const sched = (await callSocket(`schedule.${sub}`, { target })) as ScheduledPrompt;
  const verb = { pause: "Paused", resume: "Resumed", run: "Started run of" }[sub];
  console.log(`${verb} ${sched.id} (${sched.name})`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    return;
  }

  const fromWorkspace = process.env.NAKHODA_WORKSPACE;

  if (cmd === "list" || cmd === "ls") {
    const [list, spaces] = (await Promise.all([callSocket("list"), callSocket("space.list")])) as [Workspace[], Space[]];
    if (list.length === 0) {
      console.log("No active workspaces.");
      return;
    }
    for (const line of formatSpaceGroups(list, spaces)) console.log(line);
    return;
  }

  if (cmd === "new") {
    let name: string | undefined;
    // Unset lets the daemon use the template's engine, falling back to claude.
    let engine: string | undefined;
    let templateSlug: string | undefined;
    let backend: string | undefined;
    let cwd = process.cwd();
    let parent: string | undefined;
    let noParent = false;
    let notify = true;
    let outliveParent = false;
    let worktree = false;
    let space: string | undefined;
    const rest: string[] = [];

    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--name" && argv[i + 1]) name = argv[++i];
      else if (a === "--engine" && argv[i + 1]) engine = argv[++i];
      else if (a === "--template" && argv[i + 1]) templateSlug = argv[++i];
      else if (a === "--backend" && argv[i + 1]) backend = argv[++i];
      else if (a === "--terminal") backend = "tmux";
      else if (a === "--cwd" && argv[i + 1]) cwd = path.resolve(argv[++i]);
      else if (a === "--parent" && argv[i + 1]) parent = argv[++i];
      else if (a === "--no-parent") noParent = true;
      else if (a === "--no-notify") notify = false;
      else if (a === "--outlive-parent") outliveParent = true;
      else if (a === "--worktree") worktree = true;
      else if (a === "--space" && argv[i + 1]) space = argv[++i];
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
      worktree,
      templateSlug,
      space,
    })) as Workspace;
    const parentNote = ws.parentId ? ` child of ${ws.parentId}` : "";
    console.log(`Created ${ws.id} (${ws.name}) [${ws.engine} / ${ws.backend}]${parentNote}`);
    reportWorktree(ws, console);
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

  const consoleIo = { log: (line: string) => console.log(line), error: (line: string) => console.error(line) };

  if (cmd === "report") {
    await runReport(argv.slice(1), fromWorkspace, callSocket, consoleIo);
    return;
  }

  if (cmd === "wait") {
    const code = await runWait(argv.slice(1), fromWorkspace, callSocket, consoleIo);
    if (code !== 0) process.exit(code);
    return;
  }

  if (cmd === "interrupt") {
    await callSocket("interrupt", { target: argv[1] });
    console.log(`Interrupted ${argv[1]}`);
    return;
  }

  if (cmd === "kill") {
    const res = (await callSocket("kill", { target: argv[1] })) as WorkspaceRemovalResult;
    console.log(`Removed ${argv[1]}`);
    reportRemoval(res, console);
    return;
  }

  if (GIT_COMMANDS.has(cmd)) {
    await runGitCommand(argv, (c, args) => callSocket(c, args), console);
    return;
  }

  if (cmd === "notify") {
    const message = argv.slice(1).join(" ").trim();
    await callSocket("notify", { title: "Nakhoda CLI", message, fromWorkspace });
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
    let worktree = false;
    for (let i = 4; i < argv.length; i++) {
      if (argv[i] === "--crew" && argv[i + 1]) crewId = argv[++i];
      else if (argv[i] === "--worktree") worktree = true;
    }
    const job = await callSocket("job.add", {
      title,
      instructions,
      crewId,
      cwd: process.cwd(),
      worktree,
    });
    console.log(JSON.stringify(job, null, 2));
    return;
  }

  if (await runKnowledgeCommand(argv, callSocket)) return;
  if (await runSpaceCommand(argv, callSocket, consoleIo)) return;
  if (cmd === "schedule") {
    await scheduleCommand(argv[1], argv[2]);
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
