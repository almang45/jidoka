import { useEffect, useState, type KeyboardEvent } from "react";
import type { ISearchOptions } from "@xterm/addon-search";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { isValidRegex } from "../terminalSearch";

/** The slice of xterm's SearchAddon the bar drives; a fake stands in for it in tests. */
export interface SearchTarget {
  findNext(term: string, options?: ISearchOptions): boolean;
  findPrevious(term: string, options?: ISearchOptions): boolean;
  clearDecorations(): void;
  onDidChangeResults(listener: (r: { resultIndex: number; resultCount: number }) => void): { dispose(): void };
}

interface Props {
  getTarget: () => SearchTarget | null;
  onClose: () => void;
}

const DECORATIONS: ISearchOptions["decorations"] = {
  matchBackground: "#854d0e",
  activeMatchBackground: "#f59e0b",
  matchOverviewRuler: "#a16207",
  activeMatchColorOverviewRuler: "#f59e0b",
};

function resultLabel(query: string, invalid: boolean, results: { resultIndex: number; resultCount: number } | null): string {
  if (!query) return "";
  if (invalid) return "Invalid regex";
  if (!results || results.resultCount === 0) return "No results";
  // resultIndex is -1 when the active match is past the addon's highlight limit.
  return results.resultIndex >= 0 ? `${results.resultIndex + 1} of ${results.resultCount}` : `${results.resultCount}+`;
}

const toggleClass = (on: boolean) =>
  `rounded px-1.5 py-0.5 font-mono text-[11px] ${on ? "bg-indigo-500/30 text-indigo-200" : "text-slate-400 hover:bg-slate-700"}`;

/** Find-in-terminal over xterm's scrollback; Enter / Shift+Enter step through matches, Escape closes. */
export function TerminalSearchBar({ getTarget, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [results, setResults] = useState<{ resultIndex: number; resultCount: number } | null>(null);

  useEffect(() => {
    const target = getTarget();
    if (!target) return;
    const sub = target.onDidChangeResults((r) => setResults(r));
    return () => {
      sub.dispose();
      target.clearDecorations();
    };
  }, [getTarget]);

  const search = (term: string, backwards: boolean, opts: { caseSensitive: boolean; regex: boolean }, incremental = false) => {
    const target = getTarget();
    if (!target) return;
    if (!term) {
      target.clearDecorations();
      setResults(null);
      setInvalid(false);
      return;
    }
    if (opts.regex && !isValidRegex(term)) {
      target.clearDecorations();
      setInvalid(true);
      return;
    }
    setInvalid(false);
    const options: ISearchOptions = { ...opts, incremental, decorations: DECORATIONS };
    if (backwards) target.findPrevious(term, options);
    else target.findNext(term, options);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "Enter") {
      e.preventDefault();
      search(query, e.shiftKey, { caseSensitive, regex });
    }
  };

  const toggle = (next: { caseSensitive: boolean; regex: boolean }) => {
    setCaseSensitive(next.caseSensitive);
    setRegex(next.regex);
    search(query, false, next, true);
  };

  return (
    <div
      role="search"
      className="flex items-center gap-1.5 border-b border-slate-800/80 bg-[#111622] px-3 py-1.5 text-xs"
    >
      <input
        autoFocus
        aria-label="Find in terminal"
        placeholder="Find in terminal"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          search(e.target.value, false, { caseSensitive, regex }, true);
        }}
        onKeyDown={onKeyDown}
        className={`w-56 rounded border bg-slate-900 px-2 py-1 text-slate-100 outline-none ${
          invalid ? "border-rose-500/70" : "border-slate-700 focus:border-indigo-500"
        }`}
      />
      <button
        type="button"
        aria-pressed={caseSensitive}
        title="Match case"
        onClick={() => toggle({ caseSensitive: !caseSensitive, regex })}
        className={toggleClass(caseSensitive)}
      >
        Aa
      </button>
      <button
        type="button"
        aria-pressed={regex}
        title="Regular expression"
        onClick={() => toggle({ caseSensitive, regex: !regex })}
        className={toggleClass(regex)}
      >
        .*
      </button>
      <span aria-live="polite" className={`min-w-20 text-[11px] ${invalid ? "text-rose-300" : "text-slate-400"}`}>
        {resultLabel(query, invalid, results)}
      </span>
      <button
        type="button"
        title="Previous match (Shift+Enter)"
        aria-label="Previous match"
        onClick={() => search(query, true, { caseSensitive, regex })}
        className="rounded p-0.5 text-slate-300 hover:bg-slate-700"
      >
        <ChevronUp className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title="Next match (Enter)"
        aria-label="Next match"
        onClick={() => search(query, false, { caseSensitive, regex })}
        className="rounded p-0.5 text-slate-300 hover:bg-slate-700"
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title="Close (Escape)"
        aria-label="Close find"
        onClick={onClose}
        className="ml-auto rounded p-0.5 text-slate-400 hover:bg-slate-700"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
