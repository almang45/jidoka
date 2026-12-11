import { useState } from "react";
import type { ApprovalDecision, PendingApproval } from "@nakhoda/shared";
import { ShieldAlert } from "lucide-react";
import { api } from "../api";

/**
 * Allow / Always allow / Deny for a Claude tool permission request. Tool name and input come from
 * the agent, so they are rendered strictly as React text (escaped), never as HTML or markdown.
 */
export function ApprovalPrompt({ workspaceId, approval }: { workspaceId: string; approval: PendingApproval }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = async (decision: ApprovalDecision) => {
    setBusy(true);
    setError(null);
    try {
      await api.decideApproval(workspaceId, approval.id, decision);
    } catch (err) {
      // Usually "already decided or timed out": Claude then asks in the terminal instead.
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div className="mt-1 rounded-lg border border-orange-500/50 bg-orange-500/10 p-2 text-[11px]">
      <div className="flex items-center gap-1.5 font-semibold text-orange-200">
        <ShieldAlert className="h-3 w-3 shrink-0" />
        <span className="truncate">Allow {approval.toolName}?</span>
      </div>
      {approval.inputSummary && (
        <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-black/40 p-1.5 font-mono text-[10px] text-slate-200">
          {approval.inputSummary}
        </pre>
      )}
      <div className="mt-1.5 flex gap-1">
        <button
          disabled={busy}
          onClick={() => void decide("allow")}
          className="flex-1 rounded bg-emerald-600 px-1.5 py-1 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
        >
          Allow
        </button>
        <button
          disabled={busy}
          onClick={() => void decide("always")}
          title="Allow this tool (for Bash: this exact command) for the rest of this Claude session"
          className="flex-1 rounded bg-slate-700 px-1.5 py-1 font-medium text-slate-100 hover:bg-slate-600 disabled:opacity-50"
        >
          Always
        </button>
        <button
          disabled={busy}
          onClick={() => void decide("deny")}
          className="flex-1 rounded bg-rose-600 px-1.5 py-1 font-medium text-white hover:bg-rose-500 disabled:opacity-50"
        >
          Deny
        </button>
      </div>
      {error && <p className="mt-1 text-[10px] text-rose-300">{error}</p>}
    </div>
  );
}
