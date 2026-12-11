import crypto from "node:crypto";
import { SPACE_COLORS, type NakhodaSettings, type Space, type Workspace } from "@nakhoda/shared";
import { CLAUDE_PROFILE_PATTERN, ValidationError } from "./runtime/engines.js";
import { NotFoundError } from "./knowledgeRoutes.js";
import { logEvent } from "./log.js";

export const MAX_SPACES = 32;
const MAX_NAME_LENGTH = 40;
const SPACE_KEYS = new Set(["name", "color", "account"]);
// Control and bidi-override characters would let a name spoof the sidebar or the CLI listing.
const UNSAFE_NAME_CHARS = /[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

export interface SpaceInput {
  name?: string;
  color?: string;
  account?: string | null;
}

export function parseSpaceName(value: unknown): string {
  if (typeof value !== "string") throw new ValidationError("Space name must be a string");
  const name = value.trim();
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) {
    throw new ValidationError(`Space name must be 1-${MAX_NAME_LENGTH} characters`);
  }
  if (UNSAFE_NAME_CHARS.test(name)) throw new ValidationError("Space name must not contain control characters");
  return name;
}

function parseSpaceColor(value: unknown): string {
  const color = typeof value === "string" ? value.toLowerCase() : "";
  if (!SPACE_COLORS.includes(color)) {
    throw new ValidationError(`Space color must be one of ${SPACE_COLORS.join(", ")}`);
  }
  return color;
}

function parseSpaceAccount(value: unknown, accounts: string[]): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !CLAUDE_PROFILE_PATTERN.test(value)) {
    throw new ValidationError("Space account must be a profile name ([A-Za-z0-9_-], max 64) or null");
  }
  if (!accounts.includes(value)) {
    const known = accounts.length > 0 ? accounts.join(", ") : "none detected";
    throw new ValidationError(`Unknown Claude account "${value}" (detected: ${known})`);
  }
  return value;
}

/** Validates a create/PATCH body; every field is checked before any is applied. */
export function parseSpaceInput(body: Record<string, unknown>, accounts: string[]): SpaceInput {
  const unknownKeys = Object.keys(body).filter((k) => !SPACE_KEYS.has(k));
  if (unknownKeys.length > 0) throw new ValidationError(`Unknown space field: ${unknownKeys.join(", ")}`);
  const input: SpaceInput = {};
  if ("name" in body) input.name = parseSpaceName(body.name);
  if ("color" in body) input.color = parseSpaceColor(body.color);
  if ("account" in body) input.account = parseSpaceAccount(body.account, accounts);
  return input;
}

function isPersistedSpace(raw: unknown): raw is Space {
  if (typeof raw !== "object" || raw === null) return false;
  const s = raw as Record<string, unknown>;
  try {
    parseSpaceName(s.name);
  } catch {
    return false;
  }
  return (
    typeof s.id === "string" &&
    s.id.length > 0 &&
    typeof s.color === "string" &&
    SPACE_COLORS.includes(s.color) &&
    (s.account === null || (typeof s.account === "string" && CLAUDE_PROFILE_PATTERN.test(s.account))) &&
    typeof s.createdAt === "number"
  );
}

/** Spaces read from state.json: invalid or duplicate entries are dropped (and logged) rather than failing startup. */
export function normalizeSpaces(raw: unknown): Space[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    logEvent("warn", "spaces", "invalid_spaces_dropped", { type: typeof raw });
    return [];
  }
  const spaces: Space[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  let dropped = 0;
  for (const entry of raw) {
    if (!isPersistedSpace(entry) || ids.has(entry.id) || names.has(entry.name.toLowerCase()) || spaces.length >= MAX_SPACES) {
      dropped++;
      continue;
    }
    ids.add(entry.id);
    names.add(entry.name.toLowerCase());
    spaces.push({ id: entry.id, name: entry.name, color: entry.color, account: entry.account, createdAt: entry.createdAt });
  }
  if (dropped > 0) logEvent("warn", "spaces", "invalid_spaces_dropped", { count: dropped });
  return spaces;
}

/**
 * Clears dangling space ids and makes every child share its root's space, so a tree is never split
 * across sidebar groups. Expects parentIds already normalized (no cycles). Returns how many changed.
 */
export function normalizeWorkspaceSpaces(workspaces: Workspace[], spaces: Space[]): number {
  const spaceIds = new Set(spaces.map((s) => s.id));
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  let changed = 0;
  for (const ws of workspaces) {
    if (ws.spaceId && !spaceIds.has(ws.spaceId)) {
      ws.spaceId = null;
      changed++;
    }
  }
  for (const ws of workspaces) {
    const want = rootOf(ws, byId).spaceId ?? null;
    if ((ws.spaceId ?? null) !== want) {
      ws.spaceId = want;
      changed++;
    }
  }
  return changed;
}

function rootOf(ws: Workspace, byId: Map<string, Workspace>): Workspace {
  let cur = ws;
  const seen = new Set<string>([ws.id]);
  while (cur.parentId) {
    const parent = byId.get(cur.parentId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    cur = parent;
  }
  return cur;
}

/** The space part of Herdr's "<space> / <tab>" location label, when it makes a valid space name. */
export function herdrSpaceName(where: string | null): string | null {
  const head = where?.split(" / ")[0];
  if (!head) return null;
  try {
    return parseSpaceName(head);
  } catch {
    return null;
  }
}

/** Settings as seen by a workspace created in `space`: its account replaces the global default. */
export function settingsForSpace<T extends Pick<NakhodaSettings, "defaultClaudeAccount">>(settings: T, space: Space | null): T {
  return space?.account ? { ...settings, defaultClaudeAccount: space.account } : settings;
}

export interface SpaceStoreState {
  spaces: Space[];
  workspaces: Workspace[];
}

export interface SpaceServiceDeps {
  state: () => SpaceStoreState;
  save: () => void;
  accounts: () => Promise<string[]>;
  emitSpaces: (spaces: Space[]) => void;
  emitWorkspace: (ws: Workspace) => void;
}

/** CRUD for spaces and moving workspace trees between them; persistence and broadcast go through deps. */
export class SpaceService {
  constructor(private readonly deps: SpaceServiceDeps) {}

  list(): Space[] {
    return this.deps.state().spaces;
  }

  /** Looks a space up by id, then by case-insensitive name. */
  find(ref: string): Space | undefined {
    const spaces = this.list();
    const lower = ref.toLowerCase();
    return spaces.find((s) => s.id === ref) ?? spaces.find((s) => s.name.toLowerCase() === lower);
  }

  require(ref: string): Space {
    const space = this.find(ref);
    if (!space) throw new NotFoundError(`Unknown space: ${ref}`);
    return space;
  }

  /** undefined/null/"" means "No space". */
  resolveOptional(ref: string | null | undefined): Space | null {
    return ref ? this.require(ref) : null;
  }

  async create(body: Record<string, unknown>): Promise<Space> {
    if (!("name" in body)) throw new ValidationError("Space name is required");
    const input = parseSpaceInput(body, await this.deps.accounts());
    return this.add(input.name ?? "", input.color, input.account ?? null);
  }

  async update(ref: string, body: Record<string, unknown>): Promise<Space> {
    const space = this.require(ref);
    const accounts = await this.deps.accounts();
    // Keeping an account whose profile has since disappeared must not block renaming or recolouring.
    const allowed = space.account && !accounts.includes(space.account) ? [...accounts, space.account] : accounts;
    const input = parseSpaceInput(body, allowed);
    if (input.name !== undefined) this.assertNameFree(input.name, space.id);
    if (input.name !== undefined) space.name = input.name;
    if (input.color !== undefined) space.color = input.color;
    if (input.account !== undefined) space.account = input.account;
    this.changed();
    logEvent("info", "spaces", "space_updated", { id: space.id, fields: Object.keys(input) });
    return space;
  }

  /** Deletes the space; its workspaces stay alive under "No space". */
  remove(ref: string): { ok: true; moved: number } {
    const space = this.require(ref);
    const state = this.deps.state();
    state.spaces = state.spaces.filter((s) => s.id !== space.id);
    const moved = state.workspaces.filter((w) => w.spaceId === space.id);
    for (const ws of moved) {
      ws.spaceId = null;
      this.deps.emitWorkspace(ws);
    }
    this.changed();
    logEvent("info", "spaces", "space_removed", { id: space.id, moved: moved.length });
    return { ok: true, moved: moved.length };
  }

  /** Moves a root workspace and its whole subtree; children cannot leave their parent's space. */
  move(workspace: Workspace, spaceRef: string | null): Workspace[] {
    if (workspace.parentId) {
      throw new ValidationError(`"${workspace.name}" is a child agent; move its root workspace instead`);
    }
    const space = this.resolveOptional(spaceRef);
    const target = space?.id ?? null;
    const moved = this.subtree(workspace).filter((w) => (w.spaceId ?? null) !== target);
    for (const ws of moved) {
      ws.spaceId = target;
      ws.updatedAt = Date.now();
      this.deps.emitWorkspace(ws);
    }
    if (moved.length > 0) this.deps.save();
    return moved;
  }

  /** Space for an import labelled `name`, created on first use; null when none fits or the cap is reached. */
  ensureNamed(name: string | null): Space | null {
    if (!name) return null;
    const existing = this.find(name);
    if (existing) return existing;
    if (this.list().length >= MAX_SPACES) {
      logEvent("warn", "spaces", "space_cap_reached", { max: MAX_SPACES });
      return null;
    }
    return this.add(name, undefined, null);
  }

  private add(name: string, color: string | undefined, account: string | null): Space {
    this.assertNameFree(name);
    const state = this.deps.state();
    if (state.spaces.length >= MAX_SPACES) throw new ValidationError(`At most ${MAX_SPACES} spaces`);
    const space: Space = {
      id: `sp-${crypto.randomBytes(4).toString("hex")}`,
      name,
      color: color ?? this.nextColor(),
      account,
      createdAt: Date.now(),
    };
    state.spaces = [...state.spaces, space];
    this.changed();
    logEvent("info", "spaces", "space_created", { id: space.id });
    return space;
  }

  private assertNameFree(name: string, exceptId?: string): void {
    const clash = this.list().find((s) => s.id !== exceptId && s.name.toLowerCase() === name.toLowerCase());
    if (clash) throw new ValidationError(`A space named "${clash.name}" already exists`);
  }

  /** First palette color not in use yet, cycling once all are taken. */
  private nextColor(): string {
    const used = new Set(this.list().map((s) => s.color));
    return SPACE_COLORS.find((c) => !used.has(c)) ?? SPACE_COLORS[this.list().length % SPACE_COLORS.length];
  }

  private subtree(root: Workspace): Workspace[] {
    const all = this.deps.state().workspaces;
    const out: Workspace[] = [root];
    const seen = new Set<string>([root.id]);
    // out doubles as the BFS queue: each visited workspace appends its unseen children.
    for (let i = 0; i < out.length; i++) {
      for (const child of all.filter((w) => w.parentId === out[i].id && !seen.has(w.id))) {
        seen.add(child.id);
        out.push(child);
      }
    }
    return out;
  }

  private changed(): void {
    this.deps.save();
    this.deps.emitSpaces(this.list());
  }
}
