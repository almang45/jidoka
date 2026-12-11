import type { NakhodaHarness } from "./harness.js";
import type { RouteResult } from "./knowledgeRoutes.js";
import { ValidationError } from "./runtime/engines.js";

/** A space id or name, or null for "No space"; anything else is rejected. */
export function parseSpaceRef(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new ValidationError("space must be a space id or name, or null");
  return value;
}

/** Like parseSpaceRef, but absent stays undefined so createWorkspace can tell "not given" apart. */
export function optionalSpaceRef(value: unknown): string | undefined {
  return parseSpaceRef(value) ?? undefined;
}

/**
 * REST routes for spaces and moving workspaces between them. Returns null when the path is not one
 * of ours. Errors are ValidationError (400) / NotFoundError (404), mapped by server.ts.
 */
export async function handleSpaceRoute(
  harness: NakhodaHarness,
  method: string,
  pathname: string,
  readBody: () => Promise<Record<string, unknown>>
): Promise<RouteResult | null> {
  if (pathname === "/api/spaces") {
    if (method === "GET") return { status: 200, data: harness.spaces.list() };
    if (method === "POST") return { status: 201, data: await harness.spaces.create(await readBody()) };
    return null;
  }

  const spaceMatch = /^\/api\/spaces\/([^/]+)$/.exec(pathname);
  if (spaceMatch) {
    const ref = decodeURIComponent(spaceMatch[1]);
    if (method === "PATCH") return { status: 200, data: await harness.spaces.update(ref, await readBody()) };
    if (method === "DELETE") return { status: 200, data: harness.spaces.remove(ref) };
    return null;
  }

  const moveMatch = /^\/api\/workspaces\/([^/]+)\/space$/.exec(pathname);
  if (moveMatch && method === "POST") {
    const body = await readBody();
    const moved = harness.moveWorkspaceToSpace(decodeURIComponent(moveMatch[1]), parseSpaceRef(body.space));
    return { status: 200, data: moved };
  }

  return null;
}

const NOT_HANDLED = Symbol("not-handled");

/** Control-socket counterparts used by `nakhoda space ...`; NOT_HANDLED lets server.ts fall through. */
export async function handleSpaceSocketCommand(
  harness: NakhodaHarness,
  cmd: string,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (cmd) {
    case "space.list":
      return harness.spaces.list();
    case "space.add":
      return harness.spaces.create(fieldsOf(args));
    case "space.update":
      return harness.spaces.update(requireRef(args.target), fieldsOf(args));
    case "space.rm":
      return harness.spaces.remove(requireRef(args.target));
    case "space.move":
      return harness.moveWorkspaceToSpace(requireRef(args.workspace), parseSpaceRef(args.space));
    default:
      return NOT_HANDLED;
  }
}

export function isSpaceCommandHandled(result: unknown): boolean {
  return result !== NOT_HANDLED;
}

function requireRef(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new ValidationError("Missing space or workspace name");
  return value;
}

/** Only the editable fields the CLI actually passed, so an update leaves the rest unchanged. */
function fieldsOf(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["name", "color", "account"]) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out;
}
