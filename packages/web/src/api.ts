import type {
  AgentEngine,
  ApprovalDecision,
  Checkpoint,
  FileDiff,
  WorkspaceChanges,
  CrewJob,
  CrewMember,
  DeliveryChannelsState,
  HerdrTerminalList,
  NakhodaSettings,
  MemoryFile,
  MemoryKind,
  OpsSnapshot,
  RoleTemplate,
  RollbackResult,
  RuntimeBackend,
  ScheduleNotifyOn,
  ScheduledPrompt,
  SkillActionResult,
  SkillEntry,
  SkillManagerState,
  SkillUpdateStatus,
  Space,
  StatusExplanation,
  TranscriptSearchHit,
  Workspace,
  WorkspaceRemovalResult,
} from "@nakhoda/shared";
import { UnauthorizedError, authHeaders, markAuthorized, markUnauthorized } from "./auth";

/** Fields editable via PATCH /api/schedules/:id; the daemon validates them like create. */
export interface SchedulePatch {
  name?: string;
  cron?: string;
  prompt?: string;
  engine?: AgentEngine;
  deliver?: string[];
  notifyOn?: ScheduleNotifyOn;
}

/** Editable space fields; account null falls back to the global default account. */
export interface SpaceFields {
  name: string;
  color: string;
  account: string | null;
}

export function getApiBase(): string {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    return "http://127.0.0.1:3210";
  }
  return "";
}

export function getWsBase(): string {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    return "ws://127.0.0.1:3210";
  }
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${window.location.host}`;
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${getApiBase()}${url}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(),
    },
  });
  if (res.status === 401) {
    markUnauthorized();
    throw new UnauthorizedError();
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error((body as { error?: string }).error || res.statusText);
  }
  return res.json() as Promise<T>;
}

export const api = {
  /** Resolves when the stored token is accepted; flips the global auth state otherwise. */
  checkAuth: async () => {
    await req<{ ok: boolean }>("/api/auth/check");
    markAuthorized();
  },

  listHerdrTerminals: () => req<HerdrTerminalList>("/api/herdr/terminals"),

  importHerdrTerminal: (address: string) =>
    req<Workspace>("/api/herdr/import", { method: "POST", body: JSON.stringify({ address }) }),

  createWorkspace: (payload: {
    name?: string;
    engine?: AgentEngine;
    backend?: RuntimeBackend;
    cwd?: string;
    prompt?: string;
    crewId?: string;
    worktree?: boolean;
    templateSlug?: string;
    /** Space id; omitted for "No space". */
    space?: string;
  }) =>
    req<Workspace>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  deleteWorkspace: (id: string) =>
    req<WorkspaceRemovalResult>(`/api/workspaces/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listCheckpoints: (id: string) =>
    req<Checkpoint[]>(`/api/workspaces/${encodeURIComponent(id)}/checkpoints`),

  createCheckpoint: (id: string, label?: string) =>
    req<Checkpoint>(`/api/workspaces/${encodeURIComponent(id)}/checkpoints`, {
      method: "POST",
      body: JSON.stringify({ label }),
    }),

  getChanges: (id: string) =>
    req<WorkspaceChanges>(`/api/workspaces/${encodeURIComponent(id)}/changes`),

  getFileDiff: (id: string, path: string) =>
    req<FileDiff>(`/api/workspaces/${encodeURIComponent(id)}/diff?path=${encodeURIComponent(path)}`),

  rollback: (id: string, checkpoint: number, force = false) =>
    req<RollbackResult>(`/api/workspaces/${encodeURIComponent(id)}/rollback`, {
      method: "POST",
      body: JSON.stringify({ checkpoint, force }),
    }),

  sendMessage: (id: string, text: string) =>
    req<{ workspace: Workspace }>(`/api/workspaces/${encodeURIComponent(id)}/send`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),

  interruptWorkspace: (id: string) =>
    req<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}/interrupt`, {
      method: "POST",
    }),

  markRead: (id: string) =>
    req<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}/mark-read`, {
      method: "POST",
    }),

  explainWorkspace: (id: string) =>
    req<StatusExplanation>(`/api/workspaces/${encodeURIComponent(id)}/explain`),

  decideApproval: (workspaceId: string, approvalId: string, decision: ApprovalDecision) =>
    req<{ ok: boolean }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/approvals/${encodeURIComponent(approvalId)}`,
      { method: "POST", body: JSON.stringify({ decision }) }
    ),

  splitTmux: (id: string, direction: "h" | "v") =>
    req<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}/split`, {
      method: "POST",
      body: JSON.stringify({ direction }),
    }),

  hireCrew: (payload: {
    name: string;
    role?: string;
    engine?: AgentEngine;
    templateSlug?: string;
    defaultCwd?: string;
    avatarColor?: string;
    personality?: Record<string, number>;
  }) =>
    req<CrewMember>("/api/crew", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  listTemplates: () => req<RoleTemplate[]>("/api/templates"),

  getMemory: () => req<{ memory: MemoryFile; user: MemoryFile }>("/api/memory"),

  saveMemory: (kind: MemoryKind, content: string) =>
    req<MemoryFile>(`/api/memory/${kind}`, {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),

  searchTranscripts: (query: string, n = 20) =>
    req<TranscriptSearchHit[]>(`/api/search?q=${encodeURIComponent(query)}&n=${n}`),

  getCrewMemory: (id: string) =>
    req<{ path: string; content: string }>(
      `/api/crew/${encodeURIComponent(id)}/memory`
    ),

  saveCrewMemory: (id: string, content: string) =>
    req<{ ok: boolean }>(`/api/crew/${encodeURIComponent(id)}/memory`, {
      method: "POST",
      body: JSON.stringify({ content }),
    }),

  addJob: (payload: {
    title: string;
    instructions: string;
    crewId: string;
    cwd?: string;
    worktree?: boolean;
  }) =>
    req<CrewJob>("/api/jobs", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  startJob: (id: string) =>
    req<CrewJob>(`/api/jobs/${encodeURIComponent(id)}/start`, {
      method: "POST",
    }),

  reviewJob: (id: string, decision: "approve" | "send_back", feedback?: string) =>
    req<CrewJob>(`/api/jobs/${encodeURIComponent(id)}/review`, {
      method: "POST",
      body: JSON.stringify({ decision, feedback }),
    }),

  addSchedule: (payload: {
    name: string;
    cron: string;
    prompt: string;
    engine: AgentEngine;
    cwd?: string;
    deliver?: string[];
    notifyOn?: ScheduleNotifyOn;
  }) =>
    req<ScheduledPrompt>("/api/schedules", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  pauseSchedule: (id: string) =>
    req<ScheduledPrompt>(`/api/schedules/${encodeURIComponent(id)}/pause`, { method: "POST" }),

  resumeSchedule: (id: string) =>
    req<ScheduledPrompt>(`/api/schedules/${encodeURIComponent(id)}/resume`, { method: "POST" }),

  runScheduleNow: (id: string) =>
    req<ScheduledPrompt>(`/api/schedules/${encodeURIComponent(id)}/run`, {
      method: "POST",
    }),

  updateSchedule: (id: string, payload: SchedulePatch) =>
    req<ScheduledPrompt>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  getChannels: (reload = false) =>
    req<DeliveryChannelsState>(`/api/channels${reload ? "?reload=1" : ""}`),

  testChannel: (id: string) =>
    req<{ ok: boolean; attempts: number }>(`/api/channels/${encodeURIComponent(id)}/test`, {
      method: "POST",
    }),

  deleteSchedule: (id: string) =>
    req<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  getSkills: () => req<SkillEntry[]>("/api/skills"),

  getSkillManager: () => req<SkillManagerState>("/api/skills/manager"),

  checkSkillUpdates: () => req<SkillUpdateStatus[]>("/api/skills/check", { method: "POST" }),

  installSkill: (source: string) =>
    req<SkillActionResult>("/api/skills/install", { method: "POST", body: JSON.stringify({ source }) }),

  /** Omit name to update every skill skillshare can update. */
  updateSkills: (name?: string) =>
    req<SkillActionResult>("/api/skills/update", { method: "POST", body: JSON.stringify(name ? { name } : {}) }),

  syncSkills: () => req<SkillActionResult>("/api/skills/sync", { method: "POST" }),

  removeSkill: (name: string) =>
    req<SkillActionResult>("/api/skills/remove", { method: "POST", body: JSON.stringify({ name }) }),

  createSpace: (payload: SpaceFields) =>
    req<Space>("/api/spaces", { method: "POST", body: JSON.stringify(payload) }),

  updateSpace: (id: string, patch: Partial<SpaceFields>) =>
    req<Space>(`/api/spaces/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),

  deleteSpace: (id: string) =>
    req<{ ok: true; moved: number }>(`/api/spaces/${encodeURIComponent(id)}`, { method: "DELETE" }),

  /** Moves a root workspace and its children; null means "No space". */
  moveWorkspaceToSpace: (workspaceId: string, spaceId: string | null) =>
    req<Workspace[]>(`/api/workspaces/${encodeURIComponent(workspaceId)}/space`, {
      method: "POST",
      body: JSON.stringify({ space: spaceId }),
    }),

  getSettings: () => req<NakhodaSettings>("/api/settings"),

  updateSettings: (patch: Partial<NakhodaSettings>) =>
    req<NakhodaSettings>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }),

  refreshOps: (force = false) =>
    req<OpsSnapshot>(`/api/ops${force ? "?refresh=1" : ""}`),

  switchKubeContext: (context: string) =>
    req<OpsSnapshot>("/api/ops/kube-context", {
      method: "POST",
      body: JSON.stringify({ context }),
    }),

  switchGcloudConfig: (config: string) =>
    req<OpsSnapshot>("/api/ops/gcloud-config", {
      method: "POST",
      body: JSON.stringify({ config }),
    }),
};
