import { useEffect, useState, type ReactNode } from "react";
import { BUILTIN_MODS, type BuiltinModId, type NakhodaSettings, type OpsSnapshot } from "@nakhoda/shared";
import { ArrowDown, ArrowUp, Download, Plus, Trash2 } from "lucide-react";
import { api } from "../api";
import { desktopVersion, isDesktop, requestUpdateCheck } from "../updater";

interface Props {
  ops: OpsSnapshot | null;
  onOpsUpdated: (ops: OpsSnapshot) => void;
}

export const MOD_INFO: Record<BuiltinModId, { name: string; description: string }> = {
  andon: {
    name: "Andon bridge",
    description: "Top-bar lamp and status files in ~/.cache/claude-andon/sessions for external lamps. Off removes the files.",
  },
  infra: {
    name: "Infra chip",
    description: "kubectl context / namespace and gcloud project in the top bar, red on prod. Off stops polling kubectl and gcloud.",
  },
  bgJobs: { name: "Background jobs", description: "Claude background jobs in the top bar and the Ops drawer." },
  bots: { name: "Bots", description: "launchd jobs (macOS) or systemd user units (Linux) in the Ops drawer." },
  worktrees: {
    name: "Worktrees board",
    description: ".claude/worktrees and .nakhoda/worktrees repos in the Ops drawer.",
  },
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function Section({ title, description, children }: Readonly<{ title: string; description?: string; children: ReactNode }>) {
  return (
    <section className="rounded-xl border border-slate-800 bg-[#0e121a] p-4">
      <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
      {description && <p className="mt-0.5 text-[11px] text-slate-400">{description}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

function UpdatesSection() {
  const desktop = isDesktop();
  const [version, setVersion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    desktopVersion().then(setVersion, (err: unknown) => setError(`Could not read the app version: ${errorText(err)}`));
  }, []);

  const check = () => {
    setError(null);
    requestUpdateCheck().catch((err: unknown) => setError(`Could not start the update check: ${errorText(err)}`));
  };

  return (
    <Section title="App & updates">
      {desktop ? (
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="text-slate-300">
            Nakhoda <span className="font-mono">{version ?? "…"}</span>
            <span className="block text-[11px] text-slate-500">
              Checked on launch and every six hours; also in the app menu and the tray.
            </span>
          </span>
          <button
            type="button"
            onClick={check}
            className="flex shrink-0 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-500"
          >
            <Download className="h-3.5 w-3.5" /> Check for updates
          </button>
        </div>
      ) : (
        <p className="text-xs text-slate-400">
          Updates install through the desktop app. In the browser, update the daemon you run (pull and rebuild, or a new
          release).
        </p>
      )}
      {error && <p className="mt-2 text-[11px] text-rose-300">{error}</p>}
    </Section>
  );
}

function AccountSection({ ops, onOpsUpdated }: Readonly<Props>) {
  const accounts = ops?.accountGuard.availableAccounts ?? [];
  const current = ops?.accountGuard.defaultAccount ?? "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const change = async (account: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.updateSettings({ defaultClaudeAccount: account || null });
      onOpsUpdated(await api.refreshOps());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title="Claude account"
      description="New workspaces, crew members and schedules start on this profile. A space's own account wins inside that space."
    >
      {accounts.length === 0 ? (
        <p className="text-xs text-slate-400">
          No ~/.claude-&lt;name&gt; profiles found; Claude runs on the daemon&apos;s CLAUDE_CONFIG_DIR.
        </p>
      ) : (
        <select
          aria-label="Default Claude account"
          value={current}
          disabled={busy}
          onChange={(e) => void change(e.target.value)}
          className="w-full rounded-lg border border-slate-700 bg-black/40 px-2.5 py-2 text-xs text-slate-100"
        >
          <option value="">None (daemon&apos;s CLAUDE_CONFIG_DIR)</option>
          {accounts.map((acc) => (
            <option key={acc} value={acc}>
              {acc}
            </option>
          ))}
        </select>
      )}
      {error && <p className="mt-2 text-[11px] text-rose-300">{error}</p>}
    </Section>
  );
}

function WorkdirsSection({
  workdirs,
  save,
}: Readonly<{ workdirs: string[]; save: (patch: Partial<NakhodaSettings>) => Promise<boolean> }>) {
  const [draft, setDraft] = useState("");

  const move = (index: number, delta: number) => {
    const next = [...workdirs];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item);
    void save({ workdirs: next });
  };

  const add = async () => {
    const dir = draft.trim();
    if (!dir) return;
    if (await save({ workdirs: [...workdirs, dir] })) setDraft("");
  };

  return (
    <Section
      title="Working directories"
      description="Offered first in the Launch and Hire Crew forms, in this order. Any other path can still be typed there."
    >
      {workdirs.length === 0 ? (
        <p className="mb-2 text-xs text-slate-500">No registered folders yet.</p>
      ) : (
        <ul className="mb-2 space-y-1">
          {workdirs.map((dir, i) => (
            <li key={dir} className="flex items-center gap-1.5 rounded-lg bg-black/30 px-2.5 py-1.5 text-xs">
              <span className="min-w-0 flex-1 truncate font-mono text-slate-200" title={dir}>
                {dir}
              </span>
              <button
                type="button"
                aria-label={`Move ${dir} up`}
                disabled={i === 0}
                onClick={() => move(i, -1)}
                className="p-1 text-slate-400 hover:text-slate-100 disabled:opacity-30"
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label={`Move ${dir} down`}
                disabled={i === workdirs.length - 1}
                onClick={() => move(i, 1)}
                className="p-1 text-slate-400 hover:text-slate-100 disabled:opacity-30"
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label={`Remove ${dir}`}
                onClick={() => void save({ workdirs: workdirs.filter((d) => d !== dir) })}
                className="p-1 text-slate-400 hover:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="/absolute/path or ~/path"
          aria-label="Folder to register"
          className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-black/40 px-3 py-1.5 font-mono text-xs text-slate-100"
        />
        <button
          type="submit"
          disabled={!draft.trim()}
          className="flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 text-xs text-slate-200 hover:border-indigo-500 disabled:opacity-40"
        >
          <Plus className="h-3.5 w-3.5" /> Add
        </button>
      </form>
    </Section>
  );
}

function ModsSection({
  disabled,
  save,
}: Readonly<{ disabled: BuiltinModId[]; save: (patch: Partial<NakhodaSettings>) => Promise<boolean> }>) {
  const toggle = (id: BuiltinModId, on: boolean) => {
    const next = on ? disabled.filter((d) => d !== id) : [...disabled, id];
    void save({ disabledMods: next });
  };

  return (
    <Section title="Mods" description="Built-in extras of the top bar and the Ops drawer. A mod that is off is not polled.">
      <ul className="space-y-1">
        {BUILTIN_MODS.map((id) => {
          const on = !disabled.includes(id);
          return (
            <li key={id}>
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 hover:bg-black/30">
                <input
                  type="checkbox"
                  role="switch"
                  checked={on}
                  onChange={(e) => toggle(id, e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-xs">
                  <span className="font-medium text-slate-100">{MOD_INFO[id].name}</span>
                  <span className="block text-[11px] text-slate-500">{MOD_INFO[id].description}</span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      <p className="mt-3 rounded-lg border border-dashed border-slate-700 px-3 py-2 text-[11px] text-slate-500">
        Your own mods (a folder with a manifest and a provider script, kept outside this repo) are planned for 0.4; see
        docs/design/mods.md.
      </p>
    </Section>
  );
}

/** Settings page: app updates, default Claude account, registered working directories and mods. */
export function SettingsView({ ops, onOpsUpdated }: Readonly<Props>) {
  const [settings, setSettings] = useState<NakhodaSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getSettings().then(setSettings, (err: unknown) => setError(`Could not load settings: ${errorText(err)}`));
  }, []);

  /** Sends one change; the daemon validates it, and the page shows what it stored. */
  const save = async (patch: Partial<NakhodaSettings>): Promise<boolean> => {
    setError(null);
    try {
      setSettings(await api.updateSettings(patch));
      if (patch.disabledMods) onOpsUpdated(await api.refreshOps());
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-[#0b0e14] p-6">
      <div className="mx-auto max-w-2xl space-y-4">
        <h2 className="text-base font-semibold text-slate-100">Settings</h2>
        {error && (
          <div role="alert" className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {error}
          </div>
        )}
        <UpdatesSection />
        <AccountSection ops={ops} onOpsUpdated={onOpsUpdated} />
        {settings && (
          <>
            <WorkdirsSection workdirs={settings.workdirs} save={save} />
            <ModsSection disabled={settings.disabledMods} save={save} />
          </>
        )}
      </div>
    </div>
  );
}
