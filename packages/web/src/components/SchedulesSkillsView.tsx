import { useCallback, useEffect, useState } from "react";
import type {
  AgentEngine,
  DeliveryChannelsState,
  ScheduleNotifyOn,
  ScheduledPrompt,
  SkillEntry,
} from "@jidoka/shared";
import { BookOpen, Clock, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { api } from "../api";
import { ChannelsPanel } from "./ChannelsPanel";
import { EngineSelect, engineLabel } from "./EngineSelect";
import { ScheduleEditor, useScheduleEdits } from "./ScheduleEditor";

interface Props {
  schedules: ScheduledPrompt[];
  accounts: string[];
  defaultAccount: string | null;
}

const STATUS_STYLE: Record<NonNullable<ScheduledPrompt["lastStatus"]>, string> = {
  running: "bg-sky-500/15 text-sky-300",
  ok: "bg-emerald-500/15 text-emerald-300",
  error: "bg-rose-500/15 text-rose-300",
  timeout: "bg-amber-500/15 text-amber-300",
};

const formatTime = (ms: number | undefined): string => (ms ? new Date(ms).toLocaleString() : "—");

function ScheduleRunInfo({ s }: { s: ScheduledPrompt }) {
  return (
    <div className="space-y-0.5 text-[10px] text-slate-500">
      <div className="flex flex-wrap items-center gap-2">
        {s.lastStatus ? (
          <span className={`rounded px-1.5 py-0.5 ${STATUS_STYLE[s.lastStatus]}`}>{s.lastStatus}</span>
        ) : (
          <span>never run</span>
        )}
        {s.lastRunAt && <span>started {formatTime(s.lastRunAt)}</span>}
        {s.lastFinishedAt && <span>finished {formatTime(s.lastFinishedAt)}</span>}
        <span>next {s.enabled ? formatTime(s.nextRunAt) : "paused"}</span>
        {s.deliver?.length ? (
          <span className="text-sky-400">
            → {s.deliver.join(", ")} ({s.notifyOn ?? "always"})
          </span>
        ) : null}
      </div>
      {s.lastError && <div className="text-rose-400">error: {s.lastError}</div>}
      {s.lastDelivery?.failed.map((f) => (
        <div key={f.channel} className="text-amber-400">
          delivery to {f.channel} failed: {f.error}
        </div>
      ))}
    </div>
  );
}

export function SchedulesSkillsView({ schedules, accounts, defaultAccount }: Props) {
  const [skills, setSkills] = useState<SkillEntry[]>([]);
  const [name, setName] = useState("");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [prompt, setPrompt] = useState("");
  const [engine, setEngine] = useState<AgentEngine>("claude");
  const [deliver, setDeliver] = useState<string[]>([]);
  const [notifyOn, setNotifyOn] = useState<ScheduleNotifyOn>("always");
  const [channels, setChannels] = useState<DeliveryChannelsState | null>(null);
  const [channelsError, setChannelsError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const { view: shownSchedules, submit: submitEdit } = useScheduleEdits(schedules);

  useEffect(() => {
    api
      .getSkills()
      .then(setSkills)
      .catch((err: unknown) => console.warn("[skills] load failed", err));
  }, []);

  const loadChannels = useCallback((reload: boolean) => {
    api
      .getChannels(reload)
      .then((state) => {
        setChannels(state);
        setChannelsError(null);
      })
      .catch((err: unknown) => setChannelsError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(() => loadChannels(false), [loadChannels]);

  const run = async (fn: () => Promise<unknown>) => {
    try {
      setActionError(null);
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAdd = () =>
    run(async () => {
      if (!name.trim() || !prompt.trim()) return;
      await api.addSchedule({
        name: name.trim(),
        cron: cron.trim(),
        prompt: prompt.trim(),
        engine,
        deliver: deliver.length ? deliver : undefined,
        notifyOn: deliver.length ? notifyOn : undefined,
      });
      setName("");
      setPrompt("");
    });

  const toggleDeliver = (id: string) =>
    setDeliver((cur) => (cur.includes(id) ? cur.filter((c) => c !== id) : [...cur, id]));

  return (
    <div className="grid h-full grid-cols-1 gap-5 overflow-y-auto bg-[#0b0e14] p-5 lg:grid-cols-2">
      {/* Left: Scheduled Prompts */}
      <div className="flex flex-col rounded-xl border border-slate-800 bg-[#0e131d] p-4">
        <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-2 mb-1">
          <Clock className="h-4 w-4 text-indigo-400" /> Scheduled Prompts
        </h2>
        <p className="text-xs text-slate-400 mb-4">
          Automatically dispatch recurring prompts to Claude or Antigravity on a cron schedule.
        </p>

        <div className="rounded-lg border border-slate-800 bg-[#121826] p-3 space-y-2 mb-4 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Schedule name (e.g. Morning PR Triage)"
              className="rounded border border-slate-700 bg-black/40 px-2.5 py-1.5 text-slate-100"
            />
            <input
              value={cron}
              onChange={(e) => setCron(e.target.value)}
              placeholder="0 9 * * 1-5"
              className="rounded border border-slate-700 bg-black/40 px-2.5 py-1.5 font-mono text-slate-100"
            />
          </div>
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Prompt to execute on schedule…"
            rows={2}
            className="w-full rounded border border-slate-700 bg-black/40 px-2.5 py-1.5 text-slate-100"
          />
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
            <span>Deliver to:</span>
            {(channels?.channels ?? []).length === 0 && <span className="text-slate-500">no channels configured</span>}
            {(channels?.channels ?? []).map((ch) => (
              <label key={ch.id} className="flex items-center gap-1">
                <input type="checkbox" checked={deliver.includes(ch.id)} onChange={() => toggleDeliver(ch.id)} />
                <span className="font-mono text-slate-200">{ch.id}</span>
              </label>
            ))}
            {deliver.length > 0 && (
              <select
                value={notifyOn}
                onChange={(e) => setNotifyOn(e.target.value as ScheduleNotifyOn)}
                className="rounded border border-slate-700 bg-black/40 px-1.5 py-0.5 text-slate-200"
              >
                <option value="always">always</option>
                <option value="success">on success</option>
                <option value="failure">on failure</option>
              </select>
            )}
          </div>
          <div className="flex items-center justify-between gap-2">
            <EngineSelect
              defaultAccount={defaultAccount}
              value={engine}
              onChange={setEngine}
              accounts={accounts}
              shell
              shellLabel="Shell command"
              ariaLabel="Engine"
              className="rounded border border-slate-700 bg-black/40 px-2.5 py-1.5 text-slate-200"
            />
            <button
              onClick={() => void handleAdd()}
              className="flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" /> Add Schedule
            </button>
          </div>
        </div>

        {actionError && (
          <div className="mb-2 rounded bg-rose-500/10 px-2 py-1 text-[11px] text-rose-300">{actionError}</div>
        )}

        <div className="space-y-2 overflow-y-auto">
          {shownSchedules.length === 0 ? (
            <div className="text-center text-xs text-slate-500 py-8">
              No scheduled prompts yet.
            </div>
          ) : (
            shownSchedules.map((s) => (
              <div
                key={s.id}
                className="rounded-lg border border-slate-800 bg-[#121826] p-3 text-xs space-y-1.5"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-slate-100">{s.name}</span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                      {s.cron}
                    </span>
                    <span className="text-[10px] text-slate-400">{engineLabel(s.engine, "Shell command")}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => void run(() => api.runScheduleNow(s.id))}
                      disabled={s.lastStatus === "running"}
                      title="Run now"
                      className="rounded bg-emerald-600/20 border border-emerald-500/30 px-2 py-0.5 text-[10px] text-emerald-300 hover:bg-emerald-600/30 flex items-center gap-1 disabled:opacity-50"
                    >
                      <Play className="h-2.5 w-2.5" /> Run
                    </button>
                    <button
                      onClick={() => void run(() => (s.enabled ? api.pauseSchedule(s.id) : api.resumeSchedule(s.id)))}
                      title={s.enabled ? "Pause" : "Resume"}
                      className={`rounded px-2 py-0.5 text-[10px] ${
                        s.enabled
                          ? "bg-indigo-500/20 text-indigo-300"
                          : "bg-slate-800 text-slate-500"
                      }`}
                    >
                      {s.enabled ? "On" : "Paused"}
                    </button>
                    <button
                      onClick={() => setEditingId(editingId === s.id ? null : s.id)}
                      title="Edit"
                      className="text-slate-500 hover:text-indigo-300"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      onClick={() => void run(() => api.deleteSchedule(s.id))}
                      className="text-slate-500 hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <p className="text-[11px] text-slate-400 line-clamp-2">{s.prompt}</p>
                <ScheduleRunInfo s={s} />
                {editingId === s.id && (
                  <ScheduleEditor
                    schedule={s}
                    channels={channels?.channels ?? []}
                    accounts={accounts}
                    defaultAccount={defaultAccount}
                    onSubmit={(patch) => submitEdit(s.id, patch)}
                    onClose={() => setEditingId(null)}
                  />
                )}
              </div>
            ))
          )}
        </div>
      </div>

      <div className="flex flex-col gap-5">
        <ChannelsPanel state={channels} loadError={channelsError} onReload={() => loadChannels(true)} />

        {/* Right: Skills Library */}
        <div className="flex flex-col rounded-xl border border-slate-800 bg-[#0e131d] p-4">
          <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-2 mb-1">
            <BookOpen className="h-4 w-4 text-emerald-400" /> Installed Skills (Skillshare + Agents)
          </h2>
          <p className="text-xs text-slate-400 mb-4">
            Unified index from <code className="text-slate-300">~/.config/skillshare/skills</code>,{" "}
            <code className="text-slate-300">~/.agents/skills</code>, and{" "}
            <code className="text-slate-300">~/.gemini/config/skills</code>.
          </p>

          <div className="space-y-2 overflow-y-auto">
            {skills.length === 0 ? (
              <div className="text-center text-xs text-slate-500 py-8">
                No skills discovered yet.
              </div>
            ) : (
              skills.map((sk) => (
                <div
                  key={sk.path}
                  className="rounded-lg border border-slate-800 bg-[#121826] p-3 text-xs"
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-semibold text-slate-100 font-mono">{sk.name}</span>
                    <span className="rounded bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300">
                      {sk.source}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 line-clamp-2">{sk.description}</p>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
