import { useEffect, useState } from "react";
import type { AgentEngine, ScheduledPrompt, SkillEntry } from "@jidoka/shared";
import { BookOpen, Clock, Play, Plus, Trash2 } from "lucide-react";
import { api } from "../api";

interface Props {
  schedules: ScheduledPrompt[];
}

export function SchedulesSkillsView({ schedules }: Props) {
  const [skills, setSkills] = useState<SkillEntry[]>([]);
  const [name, setName] = useState("");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [prompt, setPrompt] = useState("");
  const [engine, setEngine] = useState<AgentEngine>("claude");

  useEffect(() => {
    api.getSkills().then(setSkills).catch(() => {});
  }, []);

  const handleAdd = async () => {
    if (!name.trim() || !prompt.trim()) return;
    await api.addSchedule({ name: name.trim(), cron: cron.trim(), prompt: prompt.trim(), engine });
    setName("");
    setPrompt("");
  };

  return (
    <div className="grid h-full grid-cols-1 gap-5 overflow-y-auto bg-[#0b0e14] p-5 lg:grid-cols-2">
      {/* Left: Hermes-style Scheduled Prompts */}
      <div className="flex flex-col rounded-xl border border-slate-800 bg-[#0e131d] p-4">
        <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-2 mb-1">
          <Clock className="h-4 w-4 text-indigo-400" /> Scheduled Prompts (Hermes Cron)
        </h2>
        <p className="text-xs text-slate-400 mb-4">
          Automatically dispatch recurring prompts to Claude, Antigravity, or Hermes on a cron schedule.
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
          <div className="flex items-center justify-between gap-2">
            <select
              value={engine}
              onChange={(e) => setEngine(e.target.value as AgentEngine)}
              className="rounded border border-slate-700 bg-black/40 px-2.5 py-1.5 text-slate-200"
            >
              <option value="claude">Claude CLI</option>
              <option value="agy">Antigravity CLI (agy)</option>
              <option value="hermes">Hermes Agent</option>
            </select>
            <button
              onClick={handleAdd}
              className="flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" /> Add Schedule
            </button>
          </div>
        </div>

        <div className="space-y-2 overflow-y-auto">
          {schedules.length === 0 ? (
            <div className="text-center text-xs text-slate-500 py-8">
              No scheduled prompts yet.
            </div>
          ) : (
            schedules.map((s) => (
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
                    <span className="text-[10px] text-slate-400">{s.engine}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => api.runScheduleNow(s.id)}
                      title="Run now"
                      className="rounded bg-emerald-600/20 border border-emerald-500/30 px-2 py-0.5 text-[10px] text-emerald-300 hover:bg-emerald-600/30 flex items-center gap-1"
                    >
                      <Play className="h-2.5 w-2.5" /> Run
                    </button>
                    <button
                      onClick={() => api.toggleSchedule(s.id, !s.enabled)}
                      className={`rounded px-2 py-0.5 text-[10px] ${
                        s.enabled
                          ? "bg-indigo-500/20 text-indigo-300"
                          : "bg-slate-800 text-slate-500"
                      }`}
                    >
                      {s.enabled ? "On" : "Paused"}
                    </button>
                    <button
                      onClick={() => api.deleteSchedule(s.id)}
                      className="text-slate-500 hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <p className="text-[11px] text-slate-400 line-clamp-2">{s.prompt}</p>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Right: Skillshare & Hermes Skills Library */}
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
  );
}
