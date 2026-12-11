import { useEffect, useState } from "react";
import type { MemoryFile, MemoryKind, RoleTemplate, TranscriptSearchHit } from "@nakhoda/shared";
import { Brain, Save, Search } from "lucide-react";
import { api } from "../api";

interface Props {
  onOpenWorkspace: (workspaceId: string) => void;
}

const encoder = new TextEncoder();

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function MemoryEditor({ file, onSaved }: { file: MemoryFile; onSaved: (f: MemoryFile) => void }) {
  const [text, setText] = useState(file.content);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const bytes = encoder.encode(text).length;
  const over = bytes > file.limitBytes;
  const dirty = text !== file.content;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      onSaved(await api.saveMemory(file.kind, text));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-col rounded-xl border border-slate-800 bg-[#101521] p-3">
      <div className="mb-2 flex items-center justify-between text-xs">
        <div>
          <span className="font-semibold text-slate-100">{file.kind}.md</span>
          <span className="ml-2 font-mono text-[10px] text-slate-500">{file.path}</span>
        </div>
        <span className={`font-mono text-[10px] ${over ? "text-rose-400" : "text-slate-400"}`}>
          {bytes}/{file.limitBytes} B
        </span>
      </div>
      {error && (
        <div role="alert" className="mb-2 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200">
          {error}
        </div>
      )}
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={14}
        className="min-h-0 flex-1 rounded-lg border border-slate-700 bg-black/50 p-3 font-mono text-xs text-slate-200"
      />
      <div className="mt-2 flex justify-end">
        <button
          onClick={() => void save()}
          disabled={!dirty || over || saving}
          className="flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-40"
        >
          <Save className="h-3.5 w-3.5" /> Save {file.kind}
        </button>
      </div>
    </div>
  );
}

export function MemoryView({ onOpenWorkspace }: Props) {
  const [files, setFiles] = useState<Record<MemoryKind, MemoryFile> | null>(null);
  const [templates, setTemplates] = useState<RoleTemplate[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<TranscriptSearchHit[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getMemory(), api.listTemplates()])
      .then(([mem, tpl]) => {
        if (cancelled) return;
        setFiles({ MEMORY: mem.memory, USER: mem.user });
        setTemplates(tpl);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const runSearch = async () => {
    if (!query.trim()) return;
    setSearchError(null);
    try {
      setHits(await api.searchTranscripts(query.trim()));
    } catch (err) {
      setSearchError(errorText(err));
    }
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-[#0b0e14] p-5 space-y-5">
      <div>
        <h1 className="flex items-center gap-2 text-lg font-semibold text-slate-100">
          <Brain className="h-5 w-5 text-indigo-400" /> Memory, Roles & Transcripts
        </h1>
        <p className="mt-0.5 text-xs text-slate-400">
          MEMORY.md and USER.md are injected into every agent Nakhoda launches, together with its role template.
        </p>
      </div>

      {loadError && (
        <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          Could not load memory: {loadError}
        </div>
      )}

      {files && (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {(["MEMORY", "USER"] as const).map((kind) => (
            <MemoryEditor
              key={`${kind}-${files[kind].bytes}`}
              file={files[kind]}
              onSaved={(f) => setFiles((prev) => (prev ? { ...prev, [f.kind]: f } : prev))}
            />
          ))}
        </div>
      )}

      <section>
        <h2 className="mb-2 text-sm font-semibold text-slate-200">Transcript search</h2>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch();
          }}
        >
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={256}
            placeholder="Search chat transcripts and tmux scrollback snapshots…"
            className="flex-1 rounded-lg border border-slate-700 bg-black/40 px-3 py-2 text-xs text-slate-100"
          />
          <button type="submit" className="flex items-center gap-1 rounded-lg bg-indigo-600 px-3 text-xs font-semibold text-white hover:bg-indigo-500">
            <Search className="h-3.5 w-3.5" /> Search
          </button>
        </form>
        {searchError && <p role="alert" className="mt-2 text-xs text-rose-300">{searchError}</p>}
        {hits && hits.length === 0 && <p className="mt-2 text-xs text-slate-500">No matches.</p>}
        <div className="mt-2 space-y-2">
          {hits?.map((h) => (
            <div key={h.workspaceId} className="rounded-lg border border-slate-800 bg-[#101521] p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-100">
                  {h.name}{" "}
                  <span className="font-mono text-[10px] text-slate-500">
                    {h.source} · {new Date(h.updatedAt).toLocaleString()} · score {h.score}
                  </span>
                </span>
                {h.live && (
                  <button onClick={() => onOpenWorkspace(h.workspaceId)} className="text-indigo-400 hover:underline">
                    Open →
                  </button>
                )}
              </div>
              {h.snippets.map((snip, i) => (
                <p key={i} className="mt-1 font-mono text-[11px] text-slate-400">{snip}</p>
              ))}
            </div>
          ))}
        </div>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-slate-200">Role templates</h2>
        <p className="mb-2 text-[11px] text-slate-500">
          Markdown files in the data dir&apos;s <code>templates/</code>; edit them there or via <code>/api/templates</code>.
        </p>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
          {templates.map((t) => (
            <div key={t.slug} className="rounded-lg border border-slate-800 bg-[#101521] p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-100">{t.name}</span>
                <span className="font-mono text-[10px] text-indigo-300">{t.engine}</span>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">{t.description}</p>
              {t.skills.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {t.skills.map((s) => (
                    <span key={s} className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">{s}</span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
