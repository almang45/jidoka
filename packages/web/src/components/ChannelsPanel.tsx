import { useState } from "react";
import type { DeliveryChannelType, DeliveryChannelsState } from "@nakhoda/shared";
import { RefreshCw, Send } from "lucide-react";
import { api } from "../api";

interface Props {
  state: DeliveryChannelsState | null;
  loadError: string | null;
  onReload: () => void;
}

const TYPES: Array<{ type: DeliveryChannelType; label: string; env: string }> = [
  { type: "telegram", label: "Telegram", env: "NAKHODA_TELEGRAM_BOT_TOKEN + NAKHODA_TELEGRAM_CHAT_ID" },
  { type: "slack", label: "Slack", env: "NAKHODA_SLACK_WEBHOOK_URL" },
  { type: "ntfy", label: "ntfy", env: "NAKHODA_NTFY_URL (+ NAKHODA_NTFY_TOKEN)" },
  { type: "webhook", label: "Webhook", env: "NAKHODA_WEBHOOK_URL (+ NAKHODA_WEBHOOK_SECRET)" },
];

type TestResult = { ok: true } | { ok: false; error: string };

/** Shows which delivery channels are configured (masked targets only) and lets the user test-send. */
export function ChannelsPanel({ state, loadError, onReload }: Props) {
  const [testing, setTesting] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, TestResult>>({});

  const handleTest = async (id: string) => {
    setTesting(id);
    try {
      await api.testChannel(id);
      setResults((r) => ({ ...r, [id]: { ok: true } }));
    } catch (err) {
      setResults((r) => ({ ...r, [id]: { ok: false, error: err instanceof Error ? err.message : String(err) } }));
    } finally {
      setTesting(null);
    }
  };

  const channels = state?.channels ?? [];

  return (
    <div className="flex flex-col rounded-xl border border-slate-800 bg-[#0e131d] p-4">
      <div className="mb-1 flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Send className="h-4 w-4 text-sky-400" /> Delivery Channels
        </h2>
        <button
          onClick={onReload}
          title="Re-read env and channels.json"
          className="flex items-center gap-1 rounded px-2 py-0.5 text-[10px] text-slate-400 hover:bg-slate-800 hover:text-slate-200"
        >
          <RefreshCw className="h-3 w-3" /> Reload
        </button>
      </div>
      <p className="mb-3 text-xs text-slate-400">
        Schedule results are sent here when a run finishes. Secrets come only from env vars or{" "}
        <code className="text-slate-300">{state?.configPath ?? "channels.json"}</code> (mode 0600) and are never shown.
      </p>

      {loadError && <div className="mb-2 rounded bg-rose-500/10 px-2 py-1 text-[11px] text-rose-300">{loadError}</div>}
      {state?.errors.map((e) => (
        <div key={e} className="mb-2 rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-300">
          {e}
        </div>
      ))}

      <div className="space-y-1.5 text-xs">
        {channels.map((ch) => {
          const result = results[ch.id];
          return (
            <div key={ch.id} className="rounded-lg border border-slate-800 bg-[#121826] p-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="font-mono font-semibold text-slate-100">{ch.id}</span>
                  <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-300">{ch.type}</span>
                  <span className="truncate font-mono text-[10px] text-slate-500">{ch.target}</span>
                  <span className="text-[10px] text-slate-500">({ch.source})</span>
                </div>
                <button
                  onClick={() => void handleTest(ch.id)}
                  disabled={testing !== null}
                  className="shrink-0 rounded border border-sky-500/30 bg-sky-600/20 px-2 py-0.5 text-[10px] text-sky-300 hover:bg-sky-600/30 disabled:opacity-50"
                >
                  {testing === ch.id ? "Sending…" : "Test"}
                </button>
              </div>
              {result && (
                <div className={`mt-1 text-[10px] ${result.ok ? "text-emerald-400" : "text-rose-400"}`}>
                  {result.ok ? "Test message delivered." : result.error}
                </div>
              )}
            </div>
          );
        })}
        {TYPES.filter((t) => !channels.some((c) => c.type === t.type)).map((t) => (
          <div key={t.type} className="rounded-lg border border-dashed border-slate-800 p-2.5 text-[11px] text-slate-500">
            <span className="font-semibold text-slate-400">{t.label}</span> not configured — set{" "}
            <code className="text-slate-400">{t.env}</code> or add it to channels.json.
          </div>
        ))}
      </div>
    </div>
  );
}
