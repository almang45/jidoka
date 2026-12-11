import type { MemoryFile, RoleTemplate, TranscriptSearchHit } from "@nakhoda/shared";

type CallSocket = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

function printTemplate(t: RoleTemplate): void {
  console.log(`${t.name} (${t.slug}) [${t.engine}]`);
  if (t.description) console.log(t.description);
  if (t.skills.length > 0) console.log(`skills: ${t.skills.join(", ")}`);
  if (t.personality && Object.keys(t.personality).length > 0) {
    console.log(`personality: ${Object.entries(t.personality).map(([k, v]) => `${k}=${String(v)}`).join(" ")}`);
  }
  console.log(`\n${t.body}`);
}

async function templateCommand(argv: string[], call: CallSocket): Promise<void> {
  const sub = argv[1] ?? "list";
  if (sub === "list" || sub === "ls") {
    const list = (await call("template.list")) as RoleTemplate[];
    if (list.length === 0) {
      console.log("No templates.");
      return;
    }
    for (const t of list) {
      const skills = t.skills.length > 0 ? ` · skills: ${t.skills.join(", ")}` : "";
      console.log(`${t.slug.padEnd(20)} ${t.engine.padEnd(12)} ${t.name} — ${t.description}${skills}`);
    }
    return;
  }
  if (sub === "show") {
    if (!argv[2]) throw new Error("Usage: nakhoda template show <slug>");
    printTemplate((await call("template.show", { slug: argv[2] })) as RoleTemplate);
    return;
  }
  throw new Error("Usage: nakhoda template list | show <slug>");
}

async function memoryCommand(argv: string[], call: CallSocket): Promise<void> {
  const sub = argv[1] ?? "show";
  if (sub === "show") {
    const file = (await call("memory.show", { kind: argv[2] ?? "MEMORY" })) as MemoryFile;
    console.log(file.content);
    console.error(`(${file.path}: ${file.bytes}/${file.limitBytes} bytes)`);
    return;
  }
  if (sub === "edit-path" || sub === "path") {
    const { path } = (await call("memory.path", { kind: argv[2] ?? "MEMORY" })) as { path: string };
    console.log(path);
    return;
  }
  if (sub === "append") {
    const kind = argv[2];
    const text = argv.slice(3).join(" ").trim();
    if (!kind || !text) throw new Error("Usage: nakhoda memory append <MEMORY|USER> <text>");
    const file = (await call("memory.append", {
      kind,
      text,
      fromWorkspace: process.env.NAKHODA_WORKSPACE,
    })) as MemoryFile;
    console.log(`Appended to ${file.kind} (${file.bytes}/${file.limitBytes} bytes)`);
    return;
  }
  throw new Error("Usage: nakhoda memory show [MEMORY|USER] | edit-path [MEMORY|USER] | append <MEMORY|USER> <text>");
}

const SEARCH_USAGE = "Usage: nakhoda search <query> [-n N]";

/** NaN would serialize as null and silently become the daemon's default, so bad input fails here. */
export function parseLimitArg(value: string | undefined): number {
  if (value === undefined || !/^\d{1,6}$/.test(value) || Number(value) < 1) {
    throw new Error(`-n must be a positive integer. ${SEARCH_USAGE}`);
  }
  return Number(value);
}

async function searchCommand(argv: string[], call: CallSocket): Promise<void> {
  let n: number | undefined;
  const words: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "-n") n = parseLimitArg(argv[++i]);
    else words.push(argv[i]);
  }
  const query = words.join(" ").trim();
  if (!query) throw new Error(SEARCH_USAGE);
  const hits = (await call("search", { query, n })) as TranscriptSearchHit[];
  if (hits.length === 0) {
    console.log("No matches.");
    return;
  }
  for (const h of hits) {
    const state = h.live ? "live" : "archived";
    console.log(`${h.workspaceId} ${h.name} [${h.source}, ${state}] score=${h.score} ${new Date(h.updatedAt).toISOString()}`);
    for (const snippet of h.snippets) console.log(`  ${snippet}`);
    console.log("");
  }
}

/** Handles template/memory/search; false when argv is some other command. */
export async function runKnowledgeCommand(argv: string[], call: CallSocket): Promise<boolean> {
  switch (argv[0]) {
    case "template":
    case "templates":
      await templateCommand(argv, call);
      return true;
    case "memory":
      await memoryCommand(argv, call);
      return true;
    case "search":
      await searchCommand(argv, call);
      return true;
    default:
      return false;
  }
}
