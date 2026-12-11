import { useState } from "react";
import type { AgentEngine, RuntimeBackend } from "@nakhoda/shared";

interface Props {
  /** Claude profiles the daemon discovered. */
  accounts: string[];
  /** Profile plain `claude` resolves to (settings); shown on the "default" choice. */
  defaultAccount?: string | null;
  onCreate: (engine: AgentEngine, backend: RuntimeBackend) => Promise<void>;
  /** Opens the Herdr import dialog; the button is hidden when absent. */
  onImportHerdr?: () => void;
}

interface Launcher {
  label: string;
  engine: AgentEngine;
  backend: RuntimeBackend;
  hint: string;
  claude: boolean;
}

export function welcomeLaunchers(account: string): Launcher[] {
  // "" keeps plain `claude`, which uses the daemon's default account.
  const claudeEngine: AgentEngine = account ? `claude:${account}` : "claude";
  return [
    {
      label: "Claude Tmux",
      engine: claudeEngine,
      backend: "tmux",
      hint: "Interactive Claude Code in a tmux session: status hooks, web permission approvals, attachable from a terminal",
      claude: true,
    },
    {
      label: "Claude Chat",
      engine: claudeEngine,
      backend: "chat",
      hint: "Headless `claude -p` per message, shown in the web chat: no terminal, and tools that need permission are refused",
      claude: true,
    },
    { label: "Antigravity (agy)", engine: "agy", backend: "tmux", hint: "Antigravity CLI in a tmux session", claude: false },
    { label: "Tmux Shell", engine: "shell", backend: "tmux", hint: "Your login shell in a tmux session", claude: false },
  ];
}

export function WelcomeScreen({ accounts, defaultAccount = null, onCreate, onImportHerdr }: Readonly<Props>) {
  const [picked, setPicked] = useState("");
  // Unpicked, or a profile that dropped out of discovery: the default account, else the first profile ("" without any).
  const fallback = defaultAccount && accounts.includes(defaultAccount) ? defaultAccount : (accounts[0] ?? "");
  const account = accounts.includes(picked) ? picked : fallback;
  const [error, setError] = useState<string | null>(null);

  const launch = async (engine: AgentEngine, backend: RuntimeBackend) => {
    setError(null);
    try {
      await onCreate(engine, backend);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex h-full flex-col items-center justify-center bg-[#0b0e14] p-6 text-center">
      <div className="mb-4 flex h-16 w-16 items-center justify-center overflow-hidden rounded-2xl border border-slate-700/80 shadow-lg">
        <img src="/icon-192.png" alt="Nakhoda" className="h-full w-full object-cover" />
      </div>
      <h2 className="text-base font-semibold text-slate-100">Welcome to Nakhoda</h2>
      <p className="mt-1 max-w-md text-xs text-slate-400 leading-relaxed">
        Unified AI Agent Harness running Claude CLI and Antigravity CLI on tmux, with split panes, Crew
        Kanban, scheduled prompts, and Andon ops telemetry.
      </p>
      {accounts.length > 0 && (
        <label className="mt-5 flex items-center gap-2 text-xs text-slate-400">
          Claude account
          <select
            value={account}
            onChange={(e) => setPicked(e.target.value)}
            className="rounded border border-slate-700 bg-black/40 px-2 py-1 text-slate-100"
          >
            {accounts.map((acc) => (
              <option key={acc} value={acc}>
                {acc === defaultAccount ? `${acc} (default)` : acc}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="mt-5 flex flex-wrap justify-center gap-2">
        {welcomeLaunchers(account).map((l) => (
          <button
            key={l.label}
            title={l.hint}
            onClick={() => void launch(l.engine, l.backend)}
            className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 hover:border-indigo-500 hover:bg-slate-800"
          >
            + {l.label}
            {l.claude && account ? ` (${account})` : ""}
          </button>
        ))}
        {onImportHerdr && (
          <button
            onClick={onImportHerdr}
            title="Reattach a live Herdr (hc) terminal in a tmux workspace"
            className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 hover:border-indigo-500 hover:bg-slate-800"
          >
            Import from Herdr…
          </button>
        )}
      </div>
      {error && <p className="mt-3 text-xs text-rose-400">{error}</p>}
    </div>
  );
}
