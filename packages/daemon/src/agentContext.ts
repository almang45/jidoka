import fs from "node:fs/promises";
import path from "node:path";
import type { AgentEngine, CrewMember, RoleTemplate } from "@jidoka/shared";
import { isClaudeEngine } from "./runtime/engines.js";
import { MEMORY_LIMIT_BYTES, truncateUtf8 } from "./memory.js";
import { errorCode } from "./log.js";

/** Crew memory files are free-form and unbounded on disk; only their head is injected. */
export const CREW_MEMORY_INJECT_BYTES = 4 * 1024;
/** Hard ceiling on the whole context, well under argv and tmux message limits once in a file. */
export const MAX_CONTEXT_BYTES = 48 * 1024;

export interface AgentContextInput {
  workspace: { id: string; name: string };
  sharedMemory: string;
  userProfile: string;
  template?: Pick<RoleTemplate, "name" | "body" | "skills"> | null;
  crew?: Pick<CrewMember, "name" | "role" | "personality" | "skills"> | null;
  crewMemory?: string;
  /** Sub-agent instructions (`jidoka report`, `wait --children`) from the agent hierarchy. */
  hierarchyNote?: string;
}

function section(tag: string, content: string): string {
  const trimmed = content.trim();
  return trimmed ? `<${tag}>\n${trimmed}\n</${tag}>` : "";
}

/**
 * Builds the context every Jidoka-launched agent receives: harness identity and CLI, role template,
 * skills, crew persona and memory, then the shared MEMORY.md and USER.md. Memory sections are
 * wrapped in tags so agents can tell curated notes apart from instructions.
 */
export function assembleAgentContext(input: AgentContextInput): string {
  const parts: string[] = [
    `You are running inside Jidoka Harness (workspace "${input.workspace.name}", id "${input.workspace.id}"). ` +
      "You can orchestrate other agents with the `jidoka` CLI: list, new, send (add --wait to block for the reply), " +
      "read, interrupt, kill, notify, report, wait, crew, job add, ops, search (past transcripts), template list.",
    "Persistent memory: record durable shared facts with `jidoka memory append MEMORY \"<fact>\"` and facts " +
      `about the user with \`jidoka memory append USER "<fact>"\`. Keep entries short; each file is capped at ${MEMORY_LIMIT_BYTES} bytes.`,
  ];
  if (input.hierarchyNote) parts.push(input.hierarchyNote);

  if (input.template) {
    parts.push(`## Role: ${input.template.name}\n\n${input.template.body.trim()}`.trimEnd());
  }

  const skills = [...new Set([...(input.template?.skills ?? []), ...(input.crew?.skills ?? [])])];
  if (skills.length > 0) {
    parts.push(
      `Skills relevant to this role: ${skills.join(", ")}. Discover and load them yourself when they apply.`
    );
  }

  if (input.crew) {
    const p = input.crew.personality;
    parts.push(
      `You are crew member ${input.crew.name}. Role: ${input.crew.role}. ` +
        `Style sliders (1-5): verbosity=${p.verbosity}, formality=${p.formality}, warmth=${p.warmth}, directness=${p.directness}, humor=${p.humor}.`
    );
    const mem = section("crew-memory", truncateUtf8(input.crewMemory ?? "", CREW_MEMORY_INJECT_BYTES));
    if (mem) parts.push(`Your persistent crew memory:\n${mem}`);
  }

  const shared = section("shared-memory", truncateUtf8(input.sharedMemory, MEMORY_LIMIT_BYTES));
  if (shared) parts.push(`Shared memory (MEMORY.md):\n${shared}`);
  const user = section("user-profile", truncateUtf8(input.userProfile, MEMORY_LIMIT_BYTES));
  if (user) parts.push(`User profile (USER.md):\n${user}`);

  return truncateUtf8(parts.join("\n\n"), MAX_CONTEXT_BYTES);
}

/** agy has no system-prompt flag, so its context travels in front of the first prompt. */
export function prependContext(context: string, prompt: string): string {
  return `${context}\n\n---\n\n${prompt}`;
}

/**
 * tmux refuses commands over ~16 KiB, so context reaches tmux sessions through a 0600 file.
 * Claude reads it via a tiny sh wrapper; TUI engines get a one-line pointer to it instead,
 * because multi-line text typed into a TUI would submit at the first newline.
 */
export class ContextFiles {
  constructor(readonly dir: string) {}

  pathFor(workspaceId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(workspaceId)) throw new Error(`Unsafe workspace id for context file: ${workspaceId}`);
    return path.join(this.dir, `${workspaceId}.md`);
  }

  async write(workspaceId: string, context: string): Promise<string> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = this.pathFor(workspaceId);
    const tmp = `${file}.tmp.${process.pid}`;
    await fs.writeFile(tmp, context, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, file);
    return file;
  }

  async remove(workspaceId: string): Promise<void> {
    try {
      await fs.unlink(this.pathFor(workspaceId));
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
    }
  }
}

/** Wraps a Claude command so it appends the context file as its system prompt; other engines are unchanged. */
export function withContextFile(engine: AgentEngine, command: string[], contextFile: string): string[] {
  if (!isClaudeEngine(engine)) return command;
  return [
    "/bin/sh",
    "-c",
    'f=$1; shift; exec "$@" --append-system-prompt "$(cat -- "$f")"',
    "jidoka-context",
    contextFile,
    ...command,
  ];
}

export function contextPointer(contextFile: string): string {
  return `[jidoka] Before you start, read your role, memory and user profile from ${contextFile} and follow it.`;
}
