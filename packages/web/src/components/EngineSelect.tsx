import { useState } from "react";
import type { AgentEngine } from "@nakhoda/shared";

export interface EngineChoiceOptions {
  /** Claude profiles discovered by the daemon (~/.claude-<name>, NAKHODA_ACCOUNTS or config.json). */
  accounts: string[];
  /** Profile plain `claude` resolves to (settings); shown in its label. */
  defaultAccount?: string | null;
  agy?: boolean;
  shell?: boolean;
  shellLabel?: string;
}

export interface EngineChoice {
  value: AgentEngine;
  label: string;
}

export function engineLabel(engine: AgentEngine, shellLabel = "Raw Shell", defaultAccount?: string | null): string {
  if (engine.startsWith("claude:")) return `Claude (${engine.slice("claude:".length)})`;
  switch (engine) {
    case "claude":
      return defaultAccount ? `Claude (default: ${defaultAccount})` : "Claude (default account)";
    case "agy":
      return "Antigravity CLI (agy)";
    case "shell":
      return shellLabel;
    default:
      return engine;
  }
}

/**
 * Engine a new form starts on: the default account's profile, else the first discovered one. Plain
 * `claude` only when no profile exists, since it then is the only way to run Claude.
 */
export function preferredEngine(accounts: string[], defaultAccount?: string | null): AgentEngine {
  if (defaultAccount && accounts.includes(defaultAccount)) return `claude:${defaultAccount}`;
  return accounts.length > 0 ? `claude:${accounts[0]}` : "claude";
}

/**
 * Engine state for a "new …" form that follows preferredEngine until the user picks one; accounts load
 * after the first render, so a fixed initial value would go stale. Plain `claude` (from a template)
 * counts as no pick.
 */
export function useEngineChoice(
  accounts: string[],
  defaultAccount?: string | null
): [AgentEngine, (engine: AgentEngine | null) => void] {
  const [picked, setPicked] = useState<AgentEngine | null>(null);
  const pick = (engine: AgentEngine | null) => setPicked(engine === "claude" ? null : engine);
  return [picked ?? preferredEngine(accounts, defaultAccount), pick];
}

export function engineChoices(opts: EngineChoiceOptions, current?: AgentEngine): EngineChoice[] {
  // Every discovered profile is listed by name, so plain `claude` would only duplicate one of them.
  const values: AgentEngine[] =
    opts.accounts.length > 0 ? opts.accounts.map((acc): AgentEngine => `claude:${acc}`) : ["claude"];
  if (opts.agy !== false) values.push("agy");
  if (opts.shell) values.push("shell");
  // Keep a saved engine selectable even when its profile is no longer discovered.
  if (current && !values.includes(current)) values.unshift(current);
  return values.map((value) => ({ value, label: engineLabel(value, opts.shellLabel, opts.defaultAccount) }));
}

interface Props extends EngineChoiceOptions {
  value: AgentEngine;
  onChange: (engine: AgentEngine) => void;
  className?: string;
  id?: string;
  ariaLabel?: string;
}

export function EngineSelect({ value, onChange, className, id, ariaLabel, ...opts }: Readonly<Props>) {
  return (
    <select
      id={id}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(e.target.value as AgentEngine)}
      className={className}
    >
      {engineChoices(opts, value).map((c) => (
        <option key={c.value} value={c.value}>
          {c.label}
        </option>
      ))}
    </select>
  );
}
