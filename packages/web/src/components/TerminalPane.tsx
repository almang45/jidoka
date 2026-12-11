import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import type { Workspace } from "@nakhoda/shared";
import { Columns2, Rows2, Search, Square, Terminal as TerminalIcon, Trash2 } from "lucide-react";
import { api, getWsBase } from "../api";
import { wsProtocols } from "../auth";
import { findKeyHandler, isMacPlatform } from "../terminalSearch";
import { ChangesPanel } from "./ChangesPanel";
import { CheckpointsButton } from "./CheckpointsButton";
import { TerminalSearchBar } from "./TerminalSearchBar";
import { workspaceLabel } from "../workspaceTree";

const IS_MAC = typeof navigator !== "undefined" && isMacPlatform(navigator.userAgent);
// Matches kept highlighted; past it the count reads "N+".
const SEARCH_HIGHLIGHT_LIMIT = 2000;

interface Props {
  workspace: Workspace;
  onDelete?: () => void;
}

export function TerminalPane({ workspace, onDelete }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);

  const getSearch = useCallback(() => searchRef.current, []);
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    termRef.current?.focus();
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.25,
      cursorBlink: true,
      theme: {
        background: "#0b0e14",
        foreground: "#e2e8f0",
        cursor: "#818cf8",
        selectionBackground: "rgba(99, 102, 241, 0.35)",
        black: "#1e293b",
        red: "#f87171",
        green: "#34d399",
        yellow: "#fbbf24",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#f1f5f9",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon({ highlightLimit: SEARCH_HIGHLIGHT_LIMIT });
    term.loadAddon(search);
    termRef.current = term;
    searchRef.current = search;
    term.attachCustomKeyEventHandler(findKeyHandler(IS_MAC, () => setSearchOpen(true)));
    term.open(el);
    fit.fit();

    const ws = new WebSocket(
      `${getWsBase()}/ws/terminal/${encodeURIComponent(workspace.id)}`,
      wsProtocols()
    );

    ws.onopen = () => {
      fit.fit();
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data as string) as {
          type: string;
          data?: string;
          code?: number;
          signal?: string;
          reason?: string;
          message?: string;
        };
        if (msg.type === "output" && msg.data) {
          term.write(msg.data);
        } else if (msg.type === "exit") {
          const how = msg.reason ?? (msg.signal ? `exited with signal ${msg.signal}` : `exited with code ${msg.code ?? 0}`);
          term.writeln(`\r\n\x1b[90m[${how}]\x1b[0m`);
        } else if (msg.type === "error") {
          term.writeln(`\r\n\x1b[31m[terminal error: ${msg.message ?? "unknown"}]\x1b[0m`);
        }
      } catch {
        // ignore
      }
    };

    const disp = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    });

    const ro = new ResizeObserver(() => {
      fit.fit();
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      disp.dispose();
      ws.close();
      termRef.current = null;
      searchRef.current = null;
      term.dispose();
    };
  }, [workspace.id]);

  return (
    <div className="flex h-full flex-col bg-[#0b0e14]">
      <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#0e121a] px-3 py-2 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <TerminalIcon className="h-3.5 w-3.5 text-indigo-400 shrink-0" />
          <span className="font-medium text-slate-100 truncate" title={workspace.title ? workspace.name : undefined}>
            {workspaceLabel(workspace)}
          </span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-slate-300">
            {workspace.backend}
          </span>
          <span className="text-slate-500 truncate font-mono text-[11px]">{workspace.cwd}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => setSearchOpen((v) => !v)}
            title={`Find in terminal (${IS_MAC ? "⌘F" : "Ctrl+Shift+F"})`}
            aria-pressed={searchOpen}
            className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
          >
            <Search className="h-3 w-3" /> Find
          </button>
          <ChangesPanel workspace={workspace} />
          <CheckpointsButton workspace={workspace} />
          {workspace.backend === "tmux" && (
            <>
              <button
                onClick={() => api.splitTmux(workspace.id, "h")}
                title="Split tmux horizontally (the view follows the focused pane)"
                className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
              >
                <Columns2 className="h-3 w-3" /> Split H
              </button>
              <button
                onClick={() => api.splitTmux(workspace.id, "v")}
                title="Split tmux vertically (the view follows the focused pane)"
                className="flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/70 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
              >
                <Rows2 className="h-3 w-3" /> Split V
              </button>
            </>
          )}
          <button
            onClick={() => api.interruptWorkspace(workspace.id)}
            title="Send Ctrl+C"
            className="flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-300 hover:bg-amber-500/20"
          >
            <Square className="h-3 w-3" /> Ctrl+C
          </button>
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
      {searchOpen && <TerminalSearchBar getTarget={getSearch} onClose={closeSearch} />}
      <div ref={containerRef} className="flex-1 min-h-0 p-2" />
    </div>
  );
}
