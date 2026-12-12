export type AgentEngine =
  | "claude"
  | `claude:${string}`
  | "agy"
  | "shell";

export type RuntimeBackend = "tmux" | "chat";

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
  /** tmux session name (e.g. jd-abc123) */
  externalRef?: string;
  /** Terminal title the agent set (Claude Code's session name), read from the tmux pane; absent until one is set. */
  title?: string;
  /** claude --resume session id */
  sessionId?: string;
  /** Set for a workspace imported from Herdr: its tmux session runs `hc attach <address>`. */
  herdr?: HerdrLink;
  account?: string;
  /** Parent workspace in the agent tree; null (or absent in pre-hierarchy state) for roots. */
  parentId?: string | null;
  /** false opts this child out of automatic status notes to its parent. */
  notifyParent?: boolean;
  /** true keeps this child alive (re-parented to null) when its parent is killed. */
  outliveParent?: boolean;
  /** Set when the agent runs in its own Nakhoda-managed git worktree. */
  worktree?: WorkspaceWorktree;
  /** Role template the workspace was launched from (see RoleTemplate). */
  templateSlug?: string;
  /** Space the workspace is grouped under; null (or absent) for "No space". Children share their root's space. */
  spaceId?: string | null;
  createdAt: number;
  updatedAt: number;
  usage: TokenUsage;
  messages: ChatMessage[];
  /** What set the current status (hook event, screen rule, runtime); see `nakhoda explain`. */
  statusSource?: StatusSource;
  /** Tool permission requests waiting on a decision from the web UI; never persisted across restarts. */
  pendingApprovals?: PendingApproval[];
}

/** A named group of workspaces (e.g. work vs personal), optionally pinning plain `claude` to an account. */
export interface Space {
  id: string;
  name: string;
  /** One of SPACE_COLORS. */
  color: string;
  /** Claude profile plain `claude` resolves to for workspaces created here; null uses the global default. */
  account: string | null;
  createdAt: number;
}

/** Palette offered for spaces; the daemon rejects any other color. */
export const SPACE_COLORS: readonly string[] = [
  "#6366f1",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#06b6d4",
  "#ec4899",
  "#84cc16",
  "#a855f7",
];

export interface AgentPersonality {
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
  personality: AgentPersonality;
  memoryPath: string;
  /** Role template the member was hired from; its body is injected into every turn. */
  templateSlug?: string;
  /** Skill names surfaced to the agent (names only; the engine discovers them itself). */
  skills?: string[];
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
  /** Run the job in its own git worktree (see WorkspaceWorktree). */
  worktree?: boolean;
  /** The worktree the job last ran in; a retry reuses it while it still exists. */
  worktreeInfo?: WorkspaceWorktree;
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
  lastStatus?: ScheduleRunStatus;
  /** Result excerpt of the last finished run (or the error message when it failed). */
  lastOutput?: string;
  nextRunAt?: number;
  /** Workspace reused by untargeted runs, so each fire does not create a new one. */
  runWorkspaceId?: string;
  /** Delivery channel ids notified when a run finishes. */
  deliver?: string[];
  /** Which outcomes are delivered; defaults to "always". */
  notifyOn?: ScheduleNotifyOn;
  lastFinishedAt?: number;
  lastError?: string;
  lastDelivery?: ScheduleDeliveryResult;
}

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  source: "skillshare" | "agents" | "gemini" | "nakhoda";
}

// Plain folder names (a leading "_" marks a skillshare tracked repo): skillshare expands * ? [ as globs,
// and a leading "-" would parse as a flag.
const SKILL_FOLDER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Whether a skill folder name can be passed to skillshare update/uninstall. */
export function isSkillFolderName(name: string): boolean {
  return SKILL_FOLDER_PATTERN.test(name);
}

/** Whether skills can be managed from the UI: skillshare's CLI, plus Nakhoda's own skills folder. */
export interface SkillManagerState {
  skillshare: boolean;
  /** Why skillshare actions are unavailable. */
  error?: string;
  /** Folder that holds Nakhoda's own skills (removable from the UI). */
  nakhodaSkillsDir: string;
}

/** Update state of one skillshare-installed skill, from `skillshare check`. */
export interface SkillUpdateStatus {
  name: string;
  /** skillshare's status, e.g. "up_to_date", "update_available", "modified". */
  status: string;
  message?: string;
}

export type SkillAction = "install" | "uninstall" | "update" | "sync" | "remove";

export interface SkillActionResult {
  action: SkillAction;
  /** One-line outcome for the UI. */
  message: string;
  /** Whether `skillshare sync` ran afterwards, so the change reached every target. */
  synced: boolean;
}

// ---- Role templates, shared memory and transcript search ----

/** A reusable agent role stored as `<dataDir>/templates/<slug>.md` (frontmatter + instructions body). */
export interface RoleTemplate {
  slug: string;
  name: string;
  description: string;
  engine: AgentEngine;
  skills: string[];
  personality?: Partial<AgentPersonality>;
  /** Role instructions (markdown body after the frontmatter). */
  body: string;
  updatedAt: number;
}

/** MEMORY.md holds shared facts, USER.md the user profile; both are injected into every agent. */
export type MemoryKind = "MEMORY" | "USER";

export interface MemoryFile {
  kind: MemoryKind;
  path: string;
  content: string;
  bytes: number;
  limitBytes: number;
}

export interface TranscriptSearchHit {
  workspaceId: string;
  name: string;
  source: "chat" | "tmux";
  /** True while the workspace still exists (the hit can be opened). */
  live: boolean;
  updatedAt: number;
  score: number;
  snippets: string[];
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
  /** Profile plain `claude` launches with; null inherits the daemon's own CLAUDE_CONFIG_DIR. */
  defaultAccount: string | null;
}

/**
 * Built-in ops extras that can be switched off in Settings. Off means the daemon stops polling or writing
 * for it and the UI hides it; the account guard is not listed because engine pickers depend on it.
 */
export const BUILTIN_MODS = ["andon", "infra", "bgJobs", "bots", "worktrees"] as const;
export type BuiltinModId = (typeof BUILTIN_MODS)[number];

/** User settings persisted in state.json. */
export interface NakhodaSettings {
  /**
   * Claude profile (~/.claude-<name>) that plain `claude` resolves to when a workspace is created.
   * null keeps plain `claude`, which inherits the daemon's CLAUDE_CONFIG_DIR (else ~/.claude).
   */
  defaultClaudeAccount: string | null;
  /** Registered working directories offered in launch forms; absolute paths, in the user's order. */
  workdirs: string[];
  /** Built-in mods switched off; every other one is on. */
  disabledMods: BuiltinModId[];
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
  /** Created by Nakhoda under <repo>/.nakhoda/worktrees. */
  nakhoda?: boolean;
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
  /** Built-in mods switched off in Settings; their fields above hold empty values. */
  disabledMods: BuiltinModId[];
  tools: {
    tmux: boolean;
    claude: boolean;
    agy: boolean;
  };
}

export interface NotificationToast {
  id: string;
  title: string;
  body: string;
  level: "info" | "success" | "warning" | "error";
  workspaceId?: string;
  timestamp: number;
  /** Also raise a native OS notification (browser Notification API / Tauri notification plugin). */
  osNotify?: boolean;
}

export type ServerEvent =
  | {
      type: "snapshot";
      workspaces: Workspace[];
      spaces: Space[];
      crew: CrewMember[];
      jobs: CrewJob[];
      schedules: ScheduledPrompt[];
      ops: OpsSnapshot;
    }
  | { type: "spaces_updated"; spaces: Space[] }
  | { type: "workspace_updated"; workspace: Workspace }
  | { type: "workspace_removed"; id: string }
  | { type: "crew_updated"; crew: CrewMember[] }
  | { type: "jobs_updated"; jobs: CrewJob[] }
  | { type: "schedules_updated"; schedules: ScheduledPrompt[] }
  | { type: "ops_updated"; ops: OpsSnapshot }
  | { type: "toast"; toast: NotificationToast };

// ---- Agent status sources, explain and permission approvals ----

/** Where a workspace status came from: a Claude Code hook, a screen rule (engines without hooks) or the runtime. */
export type StatusSource =
  | { kind: "hook"; event: string; detail?: string; at: number }
  | { kind: "screen"; rule: string; detail?: string; at: number }
  | { kind: "runtime"; detail: string; at: number };

/** A tool permission request held by a Claude PermissionRequest hook until the user decides or it times out. */
export interface PendingApproval {
  id: string;
  toolName: string;
  /** Plain-text, control-character-free summary of the tool input; render as text, never as HTML. */
  inputSummary: string;
  createdAt: number;
  expiresAt: number;
}

/** "always" allows the same tool (Bash: the same command) for the rest of the Claude session. */
export type ApprovalDecision = "allow" | "always" | "deny";

export interface StatusExplanation {
  workspaceId: string;
  name: string;
  engine: AgentEngine;
  backend: RuntimeBackend;
  status: WorkspaceStatus;
  activity: string;
  source: StatusSource | null;
  /** True when the engine reports state through Claude Code hooks rather than screen rules. */
  hooksEnabled: boolean;
  pendingApprovals: PendingApproval[];
}

// ---- Agent hierarchy (parent/child workspaces, `nakhoda report` / `nakhoda wait --children`) ----

/** A child counts as settled once it is done, errored, or its process/workspace is gone. */
export type ChildOutcome = "done" | "error" | "exited";

export type ChildWaitMode = "any" | "all";

export interface ChildWaitEntry {
  id: string;
  name: string;
  status: WorkspaceStatus;
  outcome: ChildOutcome | null;
}

export interface ChildWaitResult {
  parentId: string;
  mode: ChildWaitMode;
  timedOut: boolean;
  children: ChildWaitEntry[];
}

export interface ReportResult {
  parentId: string;
  /** true when the parent was mid-turn and the report will be delivered when it is free. */
  queued: boolean;
}

// ---- Step 4: per-workspace git worktrees, checkpoints and rollback ----

export interface WorkspaceWorktree {
  /** Top level of the checkout the worktree was branched from. */
  repoRoot: string;
  /** <repoRoot>/.nakhoda/worktrees/<slug> */
  path: string;
  /** nakhoda/<slug> */
  branch: string;
  /** HEAD commit the branch started from. */
  baseCommit: string;
}

/** A snapshot of a workspace's files stored under refs/nakhoda/checkpoints/<workspaceId>/<id>. */
export interface Checkpoint {
  id: number;
  ref: string;
  commit: string;
  tree: string;
  label: string;
  createdAt: number;
}

export interface RollbackResult {
  restored: Checkpoint;
  /** Snapshot of the state just before the rollback, so the rollback itself can be undone. */
  preRollback: Checkpoint;
  deletedFiles: number;
  /** Paths left as they were because restoring them would destroy data outside the snapshot (nested repos, ignored files). */
  skippedPaths?: string[];
}

export type ChangeStatus = "added" | "modified" | "deleted" | "untracked" | "conflicted" | "typechange";

export interface ChangedFile {
  /** Repo-relative, forward slashes. */
  path: string;
  status: ChangeStatus;
  /** Null for binary files and untracked files too large or gone before they could be counted. */
  additions: number | null;
  deletions: number | null;
  /** Git (or the NUL sniff, for untracked files) sees binary content; null counts alone do not mean binary. */
  binary: boolean;
}

/** Working tree (staged and unstaged) compared with HEAD. */
export interface WorkspaceChanges {
  isRepo: boolean;
  branch: string | null;
  /** Short HEAD sha; null before the first commit. */
  head: string | null;
  files: ChangedFile[];
  /** More files changed than the list holds. */
  truncated: boolean;
}

export interface FileDiff {
  path: string;
  status: ChangeStatus;
  /** Unified diff; empty for binary files. */
  diff: string;
  binary: boolean;
  truncated: boolean;
}

export interface WorkspaceRemovalResult {
  ok: true;
  /** Set when cleanup left something behind (e.g. a dirty worktree that was kept). */
  warning?: string;
}

// ---- Scheduled prompt delivery (Telegram / Slack / ntfy / webhook) ----

export type DeliveryChannelType = "telegram" | "slack" | "ntfy" | "webhook";

export type ScheduleNotifyOn = "success" | "failure" | "always";

/** "running" until the run finishes; "timeout" counts as a failure for notifyOn. */
export type ScheduleRunStatus = "running" | "ok" | "error" | "timeout";

/** Public view of a configured channel: never carries tokens or full webhook URLs. */
export interface DeliveryChannelInfo {
  id: string;
  type: DeliveryChannelType;
  source: "env" | "file";
  /** Masked destination, e.g. "chat ••••1234" or "https://hooks.example.com/••••". */
  target: string;
}

export interface DeliveryChannelsState {
  channels: DeliveryChannelInfo[];
  /** Path of the optional 0600 channels file. */
  configPath: string;
  /** Problems found while loading channel config; never contain secret values. */
  errors: string[];
}

export interface ScheduleDeliveryResult {
  at: number;
  delivered: string[];
  failed: Array<{ channel: string; error: string }>;
}

// ---- Herdr import (live `hc` terminals reattached in a tmux workspace) ----

export interface HerdrLink {
  /** hc terminal address, e.g. "t2p". */
  address: string;
  /** hc saw a plain shell there: its prompt titles ("user@host: ~/dir") are not session names. */
  shell?: boolean;
}

/** A live Herdr terminal as listed by `hc ls --json`. */
export interface HerdrTerminal {
  address: string;
  name: string | null;
  /** Session name the program set as its terminal title (Claude Code's session title); null when unset. */
  title: string | null;
  /** Program hc detected, e.g. "claude-code" or "bash". */
  agent: string;
  cwd: string | null;
  /** hc's agent status, e.g. "working" or "done"; null for plain programs. */
  status: string | null;
  /** hc's "<space> / <tab>" location label. */
  where: string | null;
  /** Workspace already attached to this terminal, if any. */
  importedAs: string | null;
}

export interface HerdrTerminalList {
  available: boolean;
  /** Why the list is empty when hc is missing or failed. */
  error?: string;
  terminals: HerdrTerminal[];
}
