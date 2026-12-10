import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import type { ChatMessage, Workspace } from "@jidoka/shared";
import { buildAgentEnv, isClaudeEngine } from "./engines.js";

export interface ChatTurnCallbacks {
  onMessage: (msg: ChatMessage) => void;
  onUpdateWorkspace: (patch: Partial<Workspace>) => void;
  onComplete: (finalText: string) => void;
  onError: (err: string) => void;
}

export class ChatRunner {
  private active = new Map<string, ChildProcess>();

  isRunning(workspaceId: string): boolean {
    return this.active.has(workspaceId);
  }

  interrupt(workspaceId: string): boolean {
    const proc = this.active.get(workspaceId);
    if (!proc) return false;
    proc.kill("SIGINT");
    return true;
  }

  /** Terminate every running turn; used on daemon shutdown so agents are not orphaned. */
  killAll(): void {
    for (const proc of this.active.values()) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
    }
  }

  runTurn(
    workspace: Workspace,
    prompt: string,
    opts: {
      socketPath: string;
      serverUrl: string;
      systemPrompt?: string;
    },
    cb: ChatTurnCallbacks
  ): void {
    const env = buildAgentEnv({
      engine: workspace.engine,
      workspaceId: workspace.id,
      socketPath: opts.socketPath,
      serverUrl: opts.serverUrl,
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
    } else if (workspace.engine === "agy") {
      bin = "agy";
      args = ["-p", prompt];
    } else if (workspace.engine === "hermes") {
      bin = "hermes";
      args = ["chat", "-q", prompt];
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
    });
    this.active.set(workspace.id, child);

    let buffer = "";
    let fullReply = "";
    let stderrText = "";

    const assistantMsgId = crypto.randomUUID();
    let emittedAssistant = false;

    const handleStreamJson = (line: string) => {
      try {
        const evt = JSON.parse(line) as Record<string, unknown>;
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
      } catch {
        // Non-JSON stdout (e.g. agy / hermes / shell)
        fullReply += (fullReply ? "\n" : "") + line;
        emittedAssistant = true;
        cb.onMessage({
          id: assistantMsgId,
          role: "assistant",
          content: fullReply,
          timestamp: Date.now(),
        });
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) handleStreamJson(line);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      this.active.delete(workspace.id);
      cb.onUpdateWorkspace({
        status: "error",
        activity: `Failed to start ${bin}`,
        needsAttention: true,
        updatedAt: Date.now(),
      });
      cb.onError(`Could not spawn ${bin}: ${err.message}`);
    });

    child.on("close", (code) => {
      this.active.delete(workspace.id);
      if (buffer.trim()) handleStreamJson(buffer.trim());

      if (code !== 0 && !emittedAssistant) {
        const msg = stderrText.trim() || `${bin} exited with code ${code}`;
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
