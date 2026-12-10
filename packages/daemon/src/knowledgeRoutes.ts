import type { AgentEngine } from "@jidoka/shared";
import type { JidokaHarness } from "./harness.js";
import { ValidationError, parseEngine } from "./runtime/engines.js";
import { TemplateNotFoundError, assertTemplateSlug, type TemplateInput } from "./templates.js";
import { errorMessage, logEvent } from "./log.js";
import { parseMemoryKind } from "./memory.js";
import { parseSearchLimit, validateSearchQuery } from "./transcripts.js";

export interface RouteResult {
  status: number;
  data: unknown;
}

/** 404-mapped by the HTTP layer; kept separate from ValidationError (400). */
export class NotFoundError extends Error {}

/** Unexpected failure in these routes: details go to the log, the client gets a constant message. */
export class InternalRouteError extends Error {
  constructor() {
    super("Internal server error");
    this.name = "InternalRouteError";
  }
}

function isClientError(err: unknown): boolean {
  return err instanceof ValidationError || err instanceof NotFoundError || err instanceof TemplateNotFoundError;
}

function templateInput(body: Record<string, unknown>): TemplateInput {
  return {
    name: body.name,
    description: body.description,
    engine: body.engine,
    skills: body.skills,
    personality: body.personality,
    body: body.body,
  };
}

/** Absent means "let the template (or the default) decide". */
export function optionalEngine(value: unknown): AgentEngine | undefined {
  return value === undefined || value === null || value === "" ? undefined : parseEngine(value);
}

export function optionalTemplateSlug(value: unknown): string | undefined {
  return value === undefined || value === null || value === "" ? undefined : assertTemplateSlug(value);
}

/**
 * REST routes for role templates, MEMORY.md/USER.md, transcript search and crew un-archiving.
 * Returns null when the path is not one of ours, so server.ts can keep matching.
 * Callers have already passed the bearer/Origin checks.
 */
export async function handleKnowledgeRoute(
  harness: JidokaHarness,
  method: string,
  url: URL,
  readBody: () => Promise<Record<string, unknown>>,
  /** The caller's own client-facing errors (e.g. 413 from readBody), forwarded untouched. */
  isCallerError: (err: unknown) => boolean = () => false
): Promise<RouteResult | null> {
  try {
    return await routeKnowledge(harness, method, url, readBody);
  } catch (err) {
    if (isClientError(err) || isCallerError(err)) throw err;
    // fs errors embed absolute paths under the data dir; keep them out of HTTP responses.
    logEvent("error", "http", "knowledge_route_failed", { method, path: url.pathname, error: errorMessage(err) });
    throw new InternalRouteError();
  }
}

async function routeKnowledge(
  harness: JidokaHarness,
  method: string,
  url: URL,
  readBody: () => Promise<Record<string, unknown>>
): Promise<RouteResult | null> {
  const pathname = url.pathname;

  if (pathname === "/api/templates") {
    if (method === "GET") return { status: 200, data: await harness.templates.list() };
    if (method === "POST") {
      const body = await readBody();
      const slug = assertTemplateSlug(body.slug);
      return { status: 201, data: await harness.templates.save(slug, templateInput(body), { create: true }) };
    }
  }

  const templateMatch = /^\/api\/templates\/([^/]+)$/.exec(pathname);
  if (templateMatch) {
    const slug = assertTemplateSlug(decodeURIComponent(templateMatch[1]));
    if (method === "GET") {
      const t = await harness.templates.get(slug);
      if (!t) throw new NotFoundError(`Template not found: ${slug}`);
      return { status: 200, data: t };
    }
    if (method === "PUT") {
      return { status: 200, data: await harness.templates.save(slug, templateInput(await readBody()), { create: false }) };
    }
    if (method === "DELETE") {
      await harness.templates.remove(slug);
      return { status: 200, data: { ok: true } };
    }
  }

  if (pathname === "/api/memory" && method === "GET") {
    const [memory, user] = await Promise.all([harness.memory.read("MEMORY"), harness.memory.read("USER")]);
    return { status: 200, data: { memory, user } };
  }

  const memoryMatch = /^\/api\/memory\/([^/]+)(\/append)?$/.exec(pathname);
  if (memoryMatch) {
    const kind = parseMemoryKind(decodeURIComponent(memoryMatch[1]));
    const append = Boolean(memoryMatch[2]);
    if (!append && method === "GET") return { status: 200, data: await harness.memory.read(kind) };
    if (!append && method === "PUT") {
      return { status: 200, data: await harness.memory.write(kind, (await readBody()).content) };
    }
    if (append && method === "POST") {
      return { status: 200, data: await harness.memory.append(kind, (await readBody()).text, "http") };
    }
  }

  if (pathname === "/api/search" && method === "GET") {
    const query = validateSearchQuery(url.searchParams.get("q"));
    const limit = parseSearchLimit(url.searchParams.get("n"));
    return { status: 200, data: await harness.searchTranscripts(query, limit) };
  }

  const unarchiveMatch = /^\/api\/crew\/([^/]+)\/unarchive$/.exec(pathname);
  if (unarchiveMatch && method === "POST") {
    const crewId = decodeURIComponent(unarchiveMatch[1]);
    const body = await readBody();
    const member = harness.unarchiveCrew(crewId, optionalEngine(body.engine));
    if (!member) throw new NotFoundError("Crew member not found");
    return { status: 200, data: member };
  }

  return null;
}

const NOT_HANDLED = Symbol("not-handled");

/** Control-socket counterparts used by the `jidoka` CLI; NOT_HANDLED lets server.ts fall through. */
export async function handleKnowledgeSocketCommand(
  harness: JidokaHarness,
  cmd: string,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (cmd) {
    case "template.list":
      return harness.templates.list();
    case "template.show":
      return harness.templates.require(assertTemplateSlug(args.slug));
    case "memory.show":
      return harness.memory.read(parseMemoryKind(args.kind ?? "MEMORY"));
    case "memory.path": {
      const kind = parseMemoryKind(args.kind ?? "MEMORY");
      // Ensures the file exists so `$EDITOR "$(jidoka memory edit-path)"` opens real content.
      await harness.memory.read(kind);
      return { path: harness.memory.pathFor(kind) };
    }
    case "memory.append": {
      const source = typeof args.fromWorkspace === "string" ? args.fromWorkspace : "cli";
      return harness.memory.append(parseMemoryKind(args.kind), args.text, source);
    }
    case "search":
      return harness.searchTranscripts(validateSearchQuery(args.query), parseSearchLimit(args.n));
    default:
      return NOT_HANDLED;
  }
}

export function isHandled(result: unknown): boolean {
  return result !== NOT_HANDLED;
}
