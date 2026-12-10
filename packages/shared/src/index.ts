export type AgentEngine =
  | "claude"
  | `claude:${string}`
  | "agy"
  | "hermes"
  | "shell";

export type RuntimeBackend = "tmux" | "herdr" | "chat";

export type WorkspaceStatus = "idle" | "working" | "blocked" | "done" | "error";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  costUsd: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  toolName?: string;
  toolInput?: string;
  toolOutput?: string;
  timestamp: number;
  fromWorkspace?: string;
  usage?: TokenUsage;
}

export interface Workspace {
  id: string;
  name: string;
  engine: AgentEngine;
  backend: RuntimeBackend;
  cwd: string;
  status: WorkspaceStatus;
  activity: string;
  unread: number;
  needsAttention: boolean;
  pinned?: boolean;
  crewId?: string;
  jobId?: string;
  /** tmux session name (e.g. jidoka-abc) or hc address (e.g. t1) */
  externalRef?: string;
  /** claude --resume session id */
  sessionId?: string;
  account?: string;
  createdAt: number;
  updatedAt: number;
  usage: TokenUsage;
  messages: ChatMessage[];
}

export interface CrewPersonality {
  verbosity: number; // 1-5
  formality: number; // 1-5
  warmth: number; // 1-5
  directness: number; // 1-5
  humor: number; // 1-5
}

export interface CrewMember {
  id: string;
  name: string;
  role: string;
  avatarColor: string;
  engine: AgentEngine;
  defaultCwd: string;
  personality: CrewPersonality;
  memoryPath: string;
  archived?: boolean;
  createdAt: number;
  usage: TokenUsage;
}

export type JobStatus = "todo" | "in_progress" | "review" | "done" | "failed";

export interface CrewJob {
  id: string;
  title: string;
  instructions: string;
  crewId: string;
  cwd: string;
  status: JobStatus;
  workspaceId?: string;
  feedback?: string;
  resultSummary?: string;
  createdAt: number;
  updatedAt: number;
  usage: TokenUsage;
}

export interface ScheduledPrompt {
  id: string;
  name: string;
  cron: string; // 5-field cron expression
  prompt: string;
  targetWorkspaceId?: string;
  targetCrewId?: string;
  engine: AgentEngine;
  cwd: string;
  enabled: boolean;
  lastRunAt?: number;
  lastStatus?: "ok" | "error";
  lastOutput?: string;
  nextRunAt?: number;
  /** Workspace reused by untargeted runs, so each fire does not create a new one. */
  runWorkspaceId?: string;
}

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  source: "skillshare" | "agents" | "gemini" | "jidoka";
}

export interface AccountUsageWindow {
  h5: number | null;
  d7: number | null;
  h5Reset: number | null;
  d7Reset: number | null;
  updated: number | null;
  cap: number;
}

export interface AccountGuardState {
  accounts: Record<string, AccountUsageWindow>;
  activeAccount: string;
  availableAccounts: string[];
  migrationAvailable: boolean;
}

export interface InfraState {
  kubeContext: string | null;
  kubeNamespace: string | null;
  kubeIsProd: boolean;
  gcloudConfig: string | null;
  gcloudProject: string | null;
  gcloudIsProd: boolean;
  isProd: boolean;
  availableContexts: string[];
  availableGcloudConfigs: string[];
}

export interface AndonState {
  lamp: "red" | "yellow" | "green";
  blockedCount: number;
  workingCount: number;
  totalCount: number;
  bridgeDir: string;
}

export interface WorktreeItem {
  path: string;
  head: string;
  branch: string | null;
  detached: boolean;
  prunable: boolean;
  dirty: number;
  ahead: number;
  behind: number;
  upstream: boolean;
  isMain: boolean;
  pr?: {
    number: number;
    state: string;
    isDraft: boolean;
    url: string;
    ci: "pass" | "fail" | "pending" | null;
  };
}

export interface WorktreeRepo {
  path: string;
  name: string;
  group: string;
  account: string | null;
  worktrees: WorktreeItem[];
}

export interface BgJobItem {
  key: string;
  account: string;
  id: string;
  short: string;
  state: string;
  detail: string;
  result: string | null;
  name: string;
  intent: string;
  cwd: string;
  tokens: number;
  updated: number;
  created: number;
}

/** A launchd job (macOS) or systemd user unit (Linux) matching the configured bot prefixes. */
export interface LaunchdBotItem {
  label: string;
  name: string;
  schedule: string;
  state: string;
  runs: number;
  exit: string | null;
  pid: string | null;
  okToday: boolean;
  attemptsToday: number;
  lastLog?: string;
}

export interface OpsSnapshot {
  accountGuard: AccountGuardState;
  infra: InfraState;
  andon: AndonState;
  bgJobs: BgJobItem[];
  bots: LaunchdBotItem[];
  /** Why bots cannot be listed on this host (unsupported platform, no systemd user manager, ...). */
  botsUnavailableReason?: string | null;
  worktrees: WorktreeRepo[];
  tools: {
    tmux: boolean;
    herdr: boolean;
    claude: boolean;
    agy: boolean;
    hermes: boolean;
  };
}

export interface NotificationToast {
  id: string;
  title: string;
  body: string;
  level: "info" | "success" | "warning" | "error";
  workspaceId?: string;
  timestamp: number;
}

export type ServerEvent =
  | { type: "snapshot"; workspaces: Workspace[]; crew: CrewMember[]; jobs: CrewJob[]; schedules: ScheduledPrompt[]; ops: OpsSnapshot }
  | { type: "workspace_updated"; workspace: Workspace }
  | { type: "workspace_removed"; id: string }
  | { type: "crew_updated"; crew: CrewMember[] }
  | { type: "jobs_updated"; jobs: CrewJob[] }
  | { type: "schedules_updated"; schedules: ScheduledPrompt[] }
  | { type: "ops_updated"; ops: OpsSnapshot }
  | { type: "toast"; toast: NotificationToast };
