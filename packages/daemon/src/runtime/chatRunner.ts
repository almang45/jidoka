import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { ChatMessage, Workspace } from "@nakhoda/shared";
import { buildAgentEnv, claudeSettingsArgs, isClaudeEngine } from "./engines.js";

export interface ChatTurnCallbacks {
  onMessage: (msg: ChatMessage) => void;
  onUpdateWorkspace: (patch: Partial<Workspace>) => void;
  onComplete: (finalText: string) => void;
  /** The turn was stopped by a signal (user interrupt, shutdown); partialText may be empty. */
  onInterrupted: (partialText: string) => void;
  onError: (err: string) => void;
}

/** A second turn on a workspace would race the first for sessionId, messages and status. */
export class ChatBusyError extends Error {
  constructor(readonly workspaceId: string) {
    super(`Workspace ${workspaceId} is already running a turn; wait for it to finish or interrupt it`);
    this.name = "ChatBusyError";
  }
}

const MAX_STDERR_CHARS = 64 * 1024;

interface ActiveTurn {
  child: ChildProcess;
  interrupted: boolean;
}

function signalTurn(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // Turns run in their own process group so a signal reaches the whole tree (shell pipelines,
  // tool subprocesses), not just the direct child, which may ignore it while waiting.
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (err) {
      // ESRCH: the group is already gone; fall through to the direct child just in case.
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
  }
  child.kill(signal);
}

export class ChatRunner {
  private active = new Map<string, ActiveTurn>();

  isRunning(workspaceId: string): boolean {
    return this.active.has(workspaceId);
  }

  interrupt(workspaceId: string): boolean {
    const turn = this.active.get(workspaceId);
    if (!turn) return false;
    turn.interrupted = true;
    signalTurn(turn.child, "SIGINT");
    return true;
  }

  /** Terminate every running turn; used on daemon shutdown so agents are not orphaned. */
  killAll(): void {
    for (const turn of this.active.values()) {
      turn.interrupted = true;
      signalTurn(turn.child, "SIGTERM");
    }
  }

  runTurn(
    workspace: Workspace,
    prompt: string,
    opts: {
      socketPath: string;
      serverUrl: string;
      systemPrompt?: string;
      /** Nakhoda hook settings for `claude --settings`; absent when hooks are off. */
      claudeSettingsPath?: string | null;
      /** Directory with the bundled `nakhoda` CLI, put first on the agent's PATH. */
      cliBinDir?: string;
    },
    cb: ChatTurnCallbacks
  ): void {
    if (this.active.has(workspace.id)) throw new ChatBusyError(workspace.id);

    const env = buildAgentEnv({
      engine: workspace.engine,
      workspaceId: workspace.id,
      parentId: workspace.parentId,
      socketPath: opts.socketPath,
      serverUrl: opts.serverUrl,
      cliBinDir: opts.cliBinDir,
    });

    let bin = "claude";
    let args: string[] = [];

    if (isClaudeEngine(workspace.engine)) {
      bin = "claude";
      args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
      if (workspace.sessionId) {
        args.push("--resume", workspace.sessionId);
      }
      if (opts.systemPrompt) {
        args.push("--append-system-prompt", opts.systemPrompt);
      }
      args.push(...claudeSettingsArgs(opts.claudeSettingsPath));
    } else if (workspace.engine === "agy") {
      bin = "agy";
      args = ["-p", prompt];
    } else {
      bin = process.env.SHELL || "/bin/zsh";
      args = ["-lc", prompt];
    }

    cb.onUpdateWorkspace({
      status: "working",
      activity: `Running ${bin}…`,
      needsAttention: false,
      updatedAt: Date.now(),
    });

    const child = spawn(bin, args, {
      cwd: workspace.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group, so signalTurn reaches the whole tree.
      detached: true,
    });
    const turn: ActiveTurn = { child, interrupted: false };
    this.active.set(workspace.id, turn);
    // Only clear our own entry: a late event must never evict a newer turn.
    const release = (): void => {
      if (this.active.get(workspace.id) === turn) this.active.delete(workspace.id);
    };
    let settled = false;
    const parseStreamJson = isClaudeEngine(workspace.engine);

    let buffer = "";
    let fullReply = "";
    let stderrText = "";

    const assistantMsgId = crypto.randomUUID();
    let emittedAssistant = false;

    const appendPlainLine = (line: string): void => {
      fullReply += (fullReply ? "\n" : "") + line;
      emittedAssistant = true;
      cb.onMessage({
        id: assistantMsgId,
        role: "assistant",
        content: fullReply,
        timestamp: Date.now(),
      });
    };

    const handleLine = (line: string): void => {
      // Only Claude speaks stream-json; other engines may print JSON that is real output.
      if (!parseStreamJson) {
        appendPlainLine(line);
        return;
      }
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line) as Record<string, unknown>;
      } catch {
        appendPlainLine(line);
        return;
      }
      if (evt.session_id && typeof evt.session_id === "string") {
        cb.onUpdateWorkspace({ sessionId: evt.session_id });
      }

      if (evt.type === "assistant" && evt.message && typeof evt.message === "object") {
        const message = evt.message as { content?: Array<Record<string, unknown>> };
        for (const block of message.content ?? []) {
          if (block.type === "text" && typeof block.text === "string") {
            fullReply = block.text;
            emittedAssistant = true;
            cb.onMessage({
              id: assistantMsgId,
              role: "assistant",
              content: fullReply,
              timestamp: Date.now(),
            });
          } else if (block.type === "tool_use") {
            const toolName = String(block.name ?? "tool");
            cb.onUpdateWorkspace({ activity: `Using ${toolName}…` });
            cb.onMessage({
              id: crypto.randomUUID(),
              role: "tool",
              toolName,
              toolInput: JSON.stringify(block.input ?? {}, null, 2),
              content: `Tool call: ${toolName}`,
              timestamp: Date.now(),
            });
          }
        }
      } else if (evt.type === "result") {
        const cost = Number(evt.total_cost_usd ?? 0);
        const usage = (evt.usage ?? {}) as Record<string, number>;
        if (typeof evt.result === "string" && evt.result && !emittedAssistant) {
          fullReply = evt.result;
          emittedAssistant = true;
          cb.onMessage({
            id: assistantMsgId,
            role: "assistant",
            content: fullReply,
            timestamp: Date.now(),
            usage: {
              inputTokens: Number(usage.input_tokens ?? 0),
              outputTokens: Number(usage.output_tokens ?? 0),
              cacheReadTokens: Number(usage.cache_read_input_tokens ?? 0),
              costUsd: cost,
            },
          });
        }
        cb.onUpdateWorkspace({
          usage: {
            inputTokens: workspace.usage.inputTokens + Number(usage.input_tokens ?? 0),
            outputTokens: workspace.usage.outputTokens + Number(usage.output_tokens ?? 0),
            cacheReadTokens:
              (workspace.usage.cacheReadTokens ?? 0) +
              Number(usage.cache_read_input_tokens ?? 0),
            costUsd: workspace.usage.costUsd + cost,
          },
        });
      }
    };

    const stdoutDecoder = new StringDecoder("utf8");
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += stdoutDecoder.write(chunk);
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) handleLine(line);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      // Only the tail is ever reported; keep memory bounded for chatty agents.
      stderrText = (stderrText + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS);
    });

    child.on("error", (err) => {
      release();
      if (settled) return;
      settled = true;
      cb.onUpdateWorkspace({
        status: "error",
        activity: `Failed to start ${bin}`,
        needsAttention: true,
        updatedAt: Date.now(),
      });
      cb.onError(`Could not spawn ${bin}: ${err.message}`);
    });

    child.on("close", (code, signal) => {
      release();
      if (settled) return;
      settled = true;
      buffer += stdoutDecoder.end();
      if (buffer.trim()) handleLine(buffer.trim());

      if (turn.interrupted || signal !== null) {
        cb.onUpdateWorkspace({
          status: "idle",
          activity: "Interrupted",
          needsAttention: false,
          updatedAt: Date.now(),
        });
        cb.onInterrupted(fullReply);
      } else if (code !== 0) {
        // Partial output does not make a failed run a success.
        const detail = stderrText.trim().slice(-2000);
        const msg = detail ? `${bin} exited with code ${code}: ${detail}` : `${bin} exited with code ${code}`;
        cb.onUpdateWorkspace({
          status: "error",
          activity: `Exited (${code})`,
          needsAttention: true,
          updatedAt: Date.now(),
        });
        cb.onError(msg);
      } else {
        cb.onUpdateWorkspace({
          status: "done",
          activity: "Ready",
          needsAttention: false,
          unread: workspace.unread + 1,
          updatedAt: Date.now(),
        });
        cb.onComplete(fullReply);
      }
    });
  }
}
