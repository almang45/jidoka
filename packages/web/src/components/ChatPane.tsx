import { useEffect, useRef, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import type { Workspace } from "@nakhoda/shared";
import {
  Bot,
  Send,
  Square,
  Trash2,
  Wrench,
  Coins,
  FolderOpen,
} from "lucide-react";
import { api } from "../api";
import { ChangesPanel } from "./ChangesPanel";
import { CheckpointsButton } from "./CheckpointsButton";

interface Props {
  workspace: Workspace;
  onDelete?: () => void;
}

export function ChatPane({ workspace, onDelete }: Props) {
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // The daemon runs one turn per workspace and answers 409 to a second send.
  const running = workspace.backend === "chat" && workspace.status === "working";
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [workspace.messages.length]);

  const handleSend = async () => {
    const text = input.trim();
    if (!text || sending || running) return;
    setSending(true);
    setSendError(null);
    setInput("");
    try {
      await api.sendMessage(workspace.id, text);
    } catch (err) {
      // Give the text back so a refused send (e.g. turn still running) is not lost.
      setInput(text);
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex h-full flex-col bg-[#0b0e14]">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#0e121a] px-4 py-2.5 text-xs">
        <div className="flex items-center gap-2.5 min-w-0">
          <Bot className="h-4 w-4 text-indigo-400 shrink-0" />
          <span className="font-semibold text-slate-100 truncate">{workspace.name}</span>
          <span className="rounded-full bg-indigo-500/15 border border-indigo-500/30 px-2 py-0.5 text-[10px] font-medium text-indigo-300">
            {workspace.engine}
          </span>
          <span className="hidden sm:flex items-center gap-1 text-slate-500 font-mono text-[11px] truncate">
            <FolderOpen className="h-3 w-3" /> {workspace.cwd}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <ChangesPanel workspace={workspace} />
          <CheckpointsButton workspace={workspace} />
          <span className="flex items-center gap-1 rounded bg-slate-800/80 px-2 py-0.5 text-[11px] text-slate-300 font-mono">
            <Coins className="h-3 w-3 text-emerald-400" />
            {(workspace.usage.inputTokens + workspace.usage.outputTokens).toLocaleString()} tok
            {workspace.usage.costUsd > 0 ? ` · $${workspace.usage.costUsd.toFixed(4)}` : ""}
          </span>
          {workspace.status === "working" && (
            <button
              onClick={() => api.interruptWorkspace(workspace.id)}
              className="flex items-center gap-1 rounded bg-rose-500/20 border border-rose-500/40 px-2 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/30"
            >
              <Square className="h-3 w-3" /> Stop
            </button>
          )}
          {onDelete && (
            <button
              onClick={onDelete}
              title="Close workspace"
              className="rounded p-1 text-slate-400 hover:bg-rose-500/20 hover:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Transcript */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3">
        {workspace.messages.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center text-center text-slate-500">
            <Bot className="h-10 w-10 mb-3 text-slate-700" />
            <p className="text-sm font-medium text-slate-300">
              {workspace.name} ({workspace.engine})
            </p>
            <p className="text-xs text-slate-500 mt-1 max-w-sm">
              Send a prompt below. This agent has access to the <code className="text-indigo-300">nakhoda</code> CLI to spawn and talk to sibling agents.
            </p>
          </div>
        )}

        {workspace.messages.map((m) => {
          if (m.role === "tool") {
            return (
              <details
                key={m.id}
                className="rounded-lg border border-slate-800 bg-slate-900/60 px-3 py-2 text-xs"
              >
                <summary className="flex cursor-pointer items-center gap-2 text-slate-300 font-mono">
                  <Wrench className="h-3.5 w-3.5 text-amber-400" />
                  <span>{m.toolName || "tool"}</span>
                </summary>
                {m.toolInput && (
                  <pre className="mt-2 overflow-x-auto rounded bg-black/50 p-2 text-[11px] text-slate-400">
                    {m.toolInput}
                  </pre>
                )}
              </details>
            );
          }

          const isUser = m.role === "user";
          const isSystem = m.role === "system";
          // Agent output is untrusted (it echoes repo files, web pages, tool results): sanitize before injecting.
          const html = isUser
            ? null
            : DOMPurify.sanitize(marked.parse(m.content, { async: false }), {
                USE_PROFILES: { html: true },
              });

          return (
            <div
              key={m.id}
              className={`flex ${isUser ? "justify-end" : "justify-start"}`}
            >
              <div
                className={`max-w-[85%] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed ${
                  isUser
                    ? "bg-indigo-600/90 text-white"
                    : isSystem
                      ? "bg-rose-500/10 border border-rose-500/30 text-rose-200 font-mono text-xs"
                      : "bg-[#121722] border border-slate-800/90 text-slate-200"
                }`}
              >
                {isUser ? (
                  <div className="whitespace-pre-wrap">{m.content}</div>
                ) : (
                  <div
                    className="prose prose-invert prose-sm max-w-none [&_pre]:bg-black/60 [&_pre]:p-2.5 [&_pre]:rounded-lg [&_code]:text-indigo-300"
                    dangerouslySetInnerHTML={{ __html: html || "" }}
                  />
                )}
              </div>
            </div>
          );
        })}
        <div ref={endRef} />
      </div>

      {/* Composer */}
      <div className="border-t border-slate-800/80 bg-[#0e121a] p-3">
        {sendError && (
          <div role="alert" className="mb-2 rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
            {sendError}
          </div>
        )}
        <div className="flex items-end gap-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            rows={2}
            placeholder={
              running
                ? `${workspace.name} is working… (Stop it or wait to send)`
                : `Message ${workspace.name}… (Enter to send, Shift+Enter newline)`
            }
            className="flex-1 resize-none rounded-lg border border-slate-700/80 bg-[#090b10] px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
          />
          <button
            onClick={handleSend}
            disabled={sending || running || !input.trim()}
            title={running ? "Wait for the current turn to finish or press Stop" : undefined}
            className="flex h-10 items-center gap-1.5 rounded-lg bg-indigo-600 px-4 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" />
            Send
          </button>
        </div>
      </div>
    </div>
  );
}
