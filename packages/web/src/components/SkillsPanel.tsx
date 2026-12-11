import { useCallback, useEffect, useState } from "react";
import { isSkillFolderName, type SkillActionResult, type SkillEntry, type SkillManagerState, type SkillUpdateStatus } from "@nakhoda/shared";
import { BookOpen, Download, RefreshCw, Trash2 } from "lucide-react";
import { api } from "../api";

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** skillshare names a skill by its folder, which may differ from the SKILL.md name shown. */
export const skillFolder = (skill: SkillEntry): string => skill.path.split("/").slice(-2, -1)[0] ?? skill.name;

/** Nakhoda can act on skillshare skills whose folder skillshare accepts by name, and on its own skills folder. */
export const canRemove = (skill: SkillEntry): boolean =>
  (skill.source === "skillshare" && isSkillFolderName(skillFolder(skill))) || skill.source === "nakhoda";

const STATUS_LABEL: Record<string, string> = {
  update_available: "update available",
  behind: "update available",
  modified: "edited locally",
};

const smallButton =
  "rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:border-indigo-500 disabled:opacity-40";

export function SkillsPanel() {
  const [skills, setSkills] = useState<SkillEntry[]>([]);
  const [manager, setManager] = useState<SkillManagerState | null>(null);
  const [updates, setUpdates] = useState<Record<string, SkillUpdateStatus>>({});
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const [list, state] = await Promise.all([api.getSkills(), api.getSkillManager()]);
    setSkills(list);
    setManager(state);
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getSkills(), api.getSkillManager()])
      .then(([list, state]) => {
        if (cancelled) return;
        setSkills(list);
        setManager(state);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** Runs one action at a time; the list is reloaded after every change, failed or not. */
  const forgetUpdates = (key: string) => {
    if (key === "update-all") setUpdates({});
    const folder = key.startsWith("update:") || key.startsWith("remove:") ? key.slice(key.indexOf(":") + 1) : null;
    if (folder) {
      setUpdates((prev) => {
        const next = { ...prev };
        delete next[folder];
        return next;
      });
    }
  };

  const act = async (key: string, fn: () => Promise<SkillActionResult>) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    setConfirming(null);
    try {
      const result = await fn();
      forgetUpdates(key);
      setNotice(result.synced || result.action === "remove" ? result.message : `${result.message} (not synced)`);
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      await reload().catch((err: unknown) => setError(errorText(err)));
      setBusy(null);
    }
  };

  const install = async () => {
    if (await act("install", () => api.installSkill(source.trim()))) setSource("");
  };

  const checkUpdates = async () => {
    setBusy("check");
    setError(null);
    setNotice(null);
    try {
      const statuses = await api.checkSkillUpdates();
      setUpdates(Object.fromEntries(statuses.map((s) => [s.name, s])));
      const pending = statuses.filter((s) => STATUS_LABEL[s.status] === "update available").length;
      setNotice(pending ? `${pending} update${pending === 1 ? "" : "s"} available` : "Everything is up to date");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const skillshare = manager?.skillshare ?? false;
  const locked = busy !== null;

  return (
    <div className="flex flex-col rounded-xl border border-slate-800 bg-[#0e131d] p-4">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <BookOpen className="h-4 w-4 text-emerald-400" /> Installed Skills (Skillshare + Agents)
        </h2>
        <div className="flex items-center gap-1.5">
          <button onClick={() => void act("sync", () => api.syncSkills())} disabled={!skillshare || locked} className={smallButton} title="Link skillshare's skills into every target (skillshare sync)">
            {busy === "sync" ? "Syncing…" : "Sync"}
          </button>
          <button onClick={() => void checkUpdates()} disabled={!skillshare || locked} className={smallButton} title="Compare installed skills with their sources (skillshare check)">
            {busy === "check" ? "Checking…" : "Check updates"}
          </button>
          <button onClick={() => void act("update-all", () => api.updateSkills())} disabled={!skillshare || locked} className={smallButton} title="Update every skill installed from a source, then sync">
            {busy === "update-all" ? "Updating…" : "Update all"}
          </button>
          <button
            onClick={() => {
              setError(null);
              void reload().catch((err: unknown) => setError(errorText(err)));
            }}
            disabled={locked}
            title="Reload list" className="text-slate-400 hover:text-white disabled:opacity-40">
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <p className="mb-3 text-xs text-slate-400">
        Unified index from <code className="text-slate-300">~/.config/skillshare/skills</code>,{" "}
        <code className="text-slate-300">~/.agents/skills</code>, <code className="text-slate-300">~/.gemini/config/skills</code>
        {manager ? (
          <>
            {" "}and <code className="text-slate-300">{manager.nakhodaSkillsDir}</code>
          </>
        ) : null}
        . Skills in <code className="text-slate-300">~/.agents</code> and <code className="text-slate-300">~/.gemini</code>{" "}
        belong to other tools and are read-only here.
      </p>

      <form
        className="mb-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void install();
        }}
      >
        <input
          value={source}
          onChange={(e) => setSource(e.target.value)}
          placeholder="owner/repo, owner/repo/path/to/skill, git URL or ~/local/path"
          aria-label="Skill source"
          disabled={!skillshare || locked}
          className="min-w-0 flex-1 rounded border border-slate-700 bg-black/40 px-2 py-1 text-xs text-slate-100 disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={!skillshare || locked || !source.trim()}
          className="flex items-center gap-1 rounded bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          <Download className="h-3.5 w-3.5" /> {busy === "install" ? "Installing…" : "Add"}
        </button>
      </form>

      {manager && !manager.skillshare && (
        <div className="mb-3 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-xs text-amber-200">
          {manager.error ?? "skillshare is unavailable"}: add, update and sync need it. Skills in{" "}
          <code>{manager.nakhodaSkillsDir}</code> can still be removed.
        </div>
      )}
      {notice && <div className="mb-3 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5 text-xs text-emerald-200">{notice}</div>}
      {error && <div className="mb-3 rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1.5 text-xs text-rose-300">{error}</div>}

      <div className="space-y-2 overflow-y-auto">
        {skills.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-500">No skills discovered yet.</div>
        ) : (
          skills.map((sk) => {
            const folder = skillFolder(sk);
            const managed = sk.source === "skillshare";
            const status = managed ? updates[folder] : undefined;
            const removing = busy === `remove:${folder}`;
            const statusLabel = status ? STATUS_LABEL[status.status] : undefined;
            return (
              <div key={sk.path} className="rounded-lg border border-slate-800 bg-[#121826] p-3 text-xs">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-slate-100">{sk.name}</span>
                  <div className="flex items-center gap-1.5">
                    {statusLabel && (
                      <span title={status?.message} className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                        {statusLabel}
                      </span>
                    )}
                    <span className="rounded border border-emerald-500/20 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300">
                      {sk.source}
                    </span>
                  </div>
                </div>
                <p className="line-clamp-2 text-[11px] text-slate-400">{sk.description}</p>
                {canRemove(sk) && (
                  <div className="mt-2 flex justify-end gap-1.5">
                    {managed && (
                      <button onClick={() => void act(`update:${folder}`, () => api.updateSkills(folder))} disabled={!skillshare || locked} className={smallButton}>
                        {busy === `update:${folder}` ? "Updating…" : "Update"}
                      </button>
                    )}
                    {confirming === sk.name ? (
                      <>
                        <button onClick={() => setConfirming(null)} disabled={locked} className={smallButton}>
                          Cancel
                        </button>
                        <button
                          onClick={() => void act(`remove:${folder}`, () => api.removeSkill(sk.name))}
                          disabled={locked}
                          className="rounded bg-rose-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
                        >
                          Remove {sk.name}
                        </button>
                      </>
                    ) : (
                      <button
                        onClick={() => setConfirming(sk.name)}
                        disabled={locked || (managed && !skillshare)}
                        title="Remove"
                        className={`${smallButton} flex items-center gap-1`}
                      >
                        <Trash2 className="h-3 w-3" /> {removing ? "Removing…" : "Remove"}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
