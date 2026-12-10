import { useCallback, useMemo, useState } from "react";
import type { AgentEngine, DeliveryChannelInfo, ScheduleNotifyOn, ScheduledPrompt } from "@jidoka/shared";
import { api, type SchedulePatch } from "../api";

const PATCH_KEYS = ["name", "cron", "prompt", "engine", "deliver", "notifyOn"] as const;

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Optimistic schedule edits: the patch shows immediately, is replaced by the server's normalized
 * values on success, rolled back on failure, and dropped once the pushed schedule list agrees.
 */
export function useScheduleEdits(schedules: ScheduledPrompt[]) {
  const [overlays, setOverlays] = useState<Record<string, Partial<ScheduledPrompt>>>({});

  const [seenSchedules, setSeenSchedules] = useState(schedules);
  // Prune during render when the pushed list changes (React's "adjust state on prop change" pattern).
  if (seenSchedules !== schedules) {
    setSeenSchedules(schedules);
    const pending = Object.entries(overlays).filter(([id, overlay]) => {
      const live = schedules.find((s) => s.id === id);
      return live && !Object.entries(overlay).every(([k, v]) => sameValue(live[k as keyof ScheduledPrompt], v));
    });
    if (pending.length !== Object.keys(overlays).length) setOverlays(Object.fromEntries(pending));
  }

  const view = useMemo(
    () => schedules.map((s) => (overlays[s.id] ? { ...s, ...overlays[s.id] } : s)),
    [schedules, overlays]
  );

  const submit = useCallback(async (id: string, patch: SchedulePatch): Promise<void> => {
    setOverlays((cur) => ({ ...cur, [id]: { ...cur[id], ...patch } }));
    try {
      const saved = await api.updateSchedule(id, patch);
      const confirmed: Partial<ScheduledPrompt> = {};
      for (const key of PATCH_KEYS) if (key in patch) Object.assign(confirmed, { [key]: saved[key] });
      setOverlays((cur) => ({ ...cur, [id]: confirmed }));
    } catch (err) {
      setOverlays((cur) => Object.fromEntries(Object.entries(cur).filter(([key]) => key !== id)));
      throw err;
    }
  }, []);

  return { view, submit };
}

interface EditorProps {
  schedule: ScheduledPrompt;
  channels: DeliveryChannelInfo[];
  onSubmit: (patch: SchedulePatch) => Promise<void>;
  onClose: () => void;
}

const ENGINES: AgentEngine[] = ["claude", "agy", "shell"];

/** Sends only changed fields so the server validates exactly what the user touched. */
export function ScheduleEditor({ schedule, channels, onSubmit, onClose }: EditorProps) {
  const [name, setName] = useState(schedule.name);
  const [cron, setCron] = useState(schedule.cron);
  const [prompt, setPrompt] = useState(schedule.prompt);
  const [engine, setEngine] = useState<AgentEngine>(schedule.engine);
  const [deliver, setDeliver] = useState<string[]>(schedule.deliver ?? []);
  const [notifyOn, setNotifyOn] = useState<ScheduleNotifyOn>(schedule.notifyOn ?? "always");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const engineOptions = ENGINES.includes(schedule.engine) ? ENGINES : [schedule.engine, ...ENGINES];
  // Keep ids that are no longer configured visible so saving does not silently drop them.
  const channelIds = [...new Set([...channels.map((c) => c.id), ...(schedule.deliver ?? [])])];

  const save = async () => {
    const draft: SchedulePatch = { name, cron, prompt, engine, deliver, notifyOn };
    const original: SchedulePatch = {
      name: schedule.name,
      cron: schedule.cron,
      prompt: schedule.prompt,
      engine: schedule.engine,
      deliver: schedule.deliver ?? [],
      notifyOn: schedule.notifyOn ?? "always",
    };
    const patch = Object.fromEntries(
      PATCH_KEYS.filter((k) => !sameValue(draft[k], original[k])).map((k) => [k, draft[k]])
    ) as SchedulePatch;
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSubmit(patch);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const input = "rounded border border-slate-700 bg-black/40 px-2 py-1 text-slate-100";
  return (
    <div className="space-y-2 rounded border border-indigo-500/30 bg-black/20 p-2 text-[11px]">
      <div className="grid grid-cols-2 gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" className={input} />
        <input value={cron} onChange={(e) => setCron(e.target.value)} aria-label="Cron" className={`${input} font-mono`} />
      </div>
      <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} aria-label="Prompt" rows={2} className={`${input} w-full`} />
      <div className="flex flex-wrap items-center gap-3 text-slate-400">
        <select value={engine} onChange={(e) => setEngine(e.target.value as AgentEngine)} aria-label="Engine" className={input}>
          {engineOptions.map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
        <span>Deliver:</span>
        {channelIds.length === 0 && <span className="text-slate-500">no channels configured</span>}
        {channelIds.map((id) => (
          <label key={id} className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={deliver.includes(id)}
              onChange={() => setDeliver((cur) => (cur.includes(id) ? cur.filter((c) => c !== id) : [...cur, id]))}
            />
            <span className="font-mono text-slate-200">{id}</span>
          </label>
        ))}
        <select value={notifyOn} onChange={(e) => setNotifyOn(e.target.value as ScheduleNotifyOn)} aria-label="Notify on" className={input}>
          <option value="always">always</option>
          <option value="success">on success</option>
          <option value="failure">on failure</option>
        </select>
      </div>
      {error && <div className="rounded bg-rose-500/10 px-2 py-1 text-rose-300">{error}</div>}
      <div className="flex justify-end gap-2">
        <button onClick={onClose} className="rounded px-2 py-0.5 text-slate-400 hover:bg-slate-800">
          Cancel
        </button>
        <button
          onClick={() => void save()}
          disabled={saving}
          className="rounded bg-indigo-600 px-2 py-0.5 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}
