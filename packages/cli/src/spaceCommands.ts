import type { Space, Workspace } from "@nakhoda/shared";
import { formatTreeLines } from "./hierarchyCommands.js";

type SocketCall = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface CommandIo {
  log: (line: string) => void;
}

const SPACE_USAGE =
  "Usage: nakhoda space [list] | add <name> [--color #hex] [--account NAME] | " +
  "edit <space> [--name NAME] [--color #hex] [--account NAME|none] | rm <space> | move <workspace> <space|none>";

/** `nakhoda list`: tree lines grouped under one header per space, "No space" last; flat when there are no spaces. */
export function formatSpaceGroups(list: Workspace[], spaces: Space[]): string[] {
  if (spaces.length === 0) return formatTreeLines(list);
  const known = new Set(spaces.map((s) => s.id));
  const groups: Array<{ title: string; members: Workspace[] }> = spaces.map((s) => ({
    title: `${s.name}${s.account ? ` (claude: ${s.account})` : ""}`,
    members: list.filter((w) => w.spaceId === s.id),
  }));
  groups.push({ title: "No space", members: list.filter((w) => !w.spaceId || !known.has(w.spaceId)) });
  const lines: string[] = [];
  for (const g of groups) {
    if (g.members.length === 0) continue;
    if (lines.length > 0) lines.push("");
    lines.push(`[${g.title}]`, ...formatTreeLines(g.members));
  }
  return lines;
}

/** Flag values for add/edit; "none" (or "") for --account clears it back to the global default. */
function parseFlags(argv: string[]): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!["--name", "--color", "--account"].includes(flag) || value === undefined) {
      throw new Error(`Unexpected argument: ${flag}\n${SPACE_USAGE}`);
    }
    const key = flag.slice(2);
    fields[key] = key === "account" && value === "none" ? null : value;
    i++;
  }
  return fields;
}

function describeSpace(s: Space): string {
  return `${s.id.padEnd(12)} ${s.color} ${s.name}${s.account ? ` · claude: ${s.account}` : ""}`;
}

/** Handles `nakhoda space ...`; returns false for any other command. */
export async function runSpaceCommand(argv: string[], call: SocketCall, io: CommandIo): Promise<boolean> {
  if (argv[0] !== "space" && argv[0] !== "spaces") return false;
  const sub = argv[1] ?? "list";

  if (sub === "list" || sub === "ls") {
    const spaces = (await call("space.list")) as Space[];
    if (spaces.length === 0) io.log("No spaces.");
    for (const s of spaces) io.log(describeSpace(s));
    return true;
  }
  if (sub === "add") {
    const name = argv[2];
    if (!name) throw new Error(SPACE_USAGE);
    const space = (await call("space.add", { name, ...parseFlags(argv.slice(3)) })) as Space;
    io.log(`Created space ${describeSpace(space)}`);
    return true;
  }
  if (sub === "edit") {
    const target = argv[2];
    const fields = parseFlags(argv.slice(3));
    if (!target || Object.keys(fields).length === 0) throw new Error(SPACE_USAGE);
    const space = (await call("space.update", { target, ...fields })) as Space;
    io.log(`Updated space ${describeSpace(space)}`);
    return true;
  }
  if (sub === "rm" || sub === "remove") {
    const target = argv[2];
    if (!target) throw new Error(SPACE_USAGE);
    const res = (await call("space.rm", { target })) as { moved: number };
    io.log(`Removed space ${target}${res.moved > 0 ? `; ${res.moved} workspace(s) moved to No space` : ""}`);
    return true;
  }
  if (sub === "move" || sub === "mv") {
    const [workspace, target] = [argv[2], argv[3]];
    if (!workspace || !target) throw new Error(SPACE_USAGE);
    const space = target === "none" ? null : target;
    const moved = (await call("space.move", { workspace, space })) as Workspace[];
    io.log(moved.length === 0 ? `${workspace} is already there` : `Moved ${moved.map((w) => w.name).join(", ")} to ${space ?? "No space"}`);
    return true;
  }
  throw new Error(SPACE_USAGE);
}
