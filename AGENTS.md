# AGENTS.md — Nakhoda Agent Harness

This file documents the architecture, build commands, conventions, and inter-agent CLI for AI coding agents working on or running inside **Nakhoda**.

## Overview

**Nakhoda** (Malay/Indonesian for *ship's captain*; called Jidoka up to 0.2) is a unified AI agent harness inspired by [`havban/awak`](https://github.com/havban/awak), combining:

- **Claude CLI** (`claude` and multi-profile `claude:<profile>` via `CLAUDE_CONFIG_DIR`)
- **Antigravity CLI** (`agy`)
- **Tmux** (`tmux -L nakhoda` persistent sessions & split panes) — the only terminal runtime
- **Native orchestration** (cron scheduled prompts, persistent crew memory, skills index)
- **Cmux-style UI** (vertical status sidebar, orange notification rings, side-by-side split view, interactive `xterm.js` streamed from tmux control mode over WebSocket)
- **Ops Telemetry** (Account Guard 5h/7d usage, Infra Chip for `kubectl`/`gcloud` with prod guard, Andon Bridge to `~/.cache/claude-andon/sessions/`, Worktree Board, Background Jobs, Bots via launchd on macOS / systemd user units on Linux)

Supported platforms: **macOS and Linux only** (Windows is permanently out of scope). Requires **tmux >= 3.2**.

Nakhoda is **tmux-only**. It never shells out to the Hermes Agent binary, and runs Herdr's `hc` only for the explicit **Import from Herdr** action (`packages/daemon/src/herdr.ts`: `hc ls --json` to list live terminals, then a normal tmux workspace whose command is `<abs hc> attach <address>`, with the address validated against `^[A-Za-z0-9_-]{1,32}$`; the Herdr terminal itself is never modified). The `skillshare` CLI runs only from the Skills panel's explicit actions (`ops/skillManager.ts`: always `-g --json`, stdin closed, one process at a time, sources rejected when they start with `-`, names restricted to folder names because skillshare expands globs); features inspired by them are implemented natively on tmux (more in follow-up PRs). Engines: `claude`, `claude:<profile>`, `agy`, `shell`. Backends: `tmux`, `chat`. State persisted by older versions is migrated on load by `packages/daemon/src/stateMigration.ts`: `herdr` workspaces are removed and logged once as a `warn` event listing ids/names, and on every start any leftover `jdh-*` herdr viewer session on the tmux socket (0.2 used the `jidoka` one) is killed best-effort (logged, never fatal). The 0.2 → 0.3 rename (Jidoka → Nakhoda) is adopted on first start; see README "Upgrading from Jidoka": never drop these compat paths (`JIDOKA_*` env, legacy data dir, `jidoka` tmux socket while it has sessions, `refs/jidoka/checkpoints`, `.jidoka/worktrees`, `X-Jidoka-Signature`) without a release note, and never put a `jidoka` binary on agents' PATH except the legacy-session link (it would shadow the unrelated jidoka.sh CLI).

## Repository Structure

```
nakhoda/
├── assets/logo.png              # 512x512 app icon / logo
├── .github/workflows/           # CI (build/typecheck) & Tauri v2 multi-OS release matrix
├── src-tauri/                   # Tauri v2 native desktop shell (macOS, Linux) + tray + updater
├── packages/
│   ├── shared/                  # @nakhoda/shared — TypeScript protocol & domain types
│   ├── daemon/                  # @nakhoda/daemon — HTTP/WS server, Unix control socket, runtimes, ops, crew, scheduler
│   │   └── src/
│   │       ├── runtime/         # engines.ts, tmux.ts, tmuxControl.ts + controlProtocol.ts, chatRunner.ts
│   │       ├── agentStatus/     # Claude hooks (settings file, payload validation, status mapping), screen rules, approvals
│   │       ├── ops/             # index.ts (Account Guard, Infra, Andon, Worktrees, BgJobs), bots.ts (launchd/systemd), skills.ts (discovery), skillManager.ts (skillshare CLI actions)
│   │       ├── git/             # gitExec.ts (execFile wrapper), worktree.ts (.nakhoda/worktrees), checkpoints.ts (refs/nakhoda/checkpoints, rollback), workspaceGit.ts, repoLock.ts (per-repo mutex), sshAuthSock.ts (NAKHODA_SSH_AUTH_SOCK)
│   │       ├── harness.ts       # Core state machine & event emitter
│   │       ├── scheduler.ts     # 5-field cron prompt scheduler
│   │       ├── scheduleEdit.ts  # PATCH /api/schedules/:id validation (all fields checked before any is applied)
│   │       ├── scheduleRuns.ts  # Tracks one in-flight run per schedule until it finishes (chat turn end, tmux quiet, timeout)
│   │       ├── delivery/        # channels.ts (env + 0600 channels.json), format.ts, transport.ts (retry/backoff), index.ts
│   │       ├── server.ts        # REST API, static web app, /ws/events, /ws/terminal/:id, Unix socket
│   │       ├── stateMigration.ts # One-shot removal of legacy herdr state + viewer sessions
│   │       ├── legacyEnv.ts     # Imported first: adopts JIDOKA_* env vars as NAKHODA_* (0.2 → 0.3 rename)
│   │       ├── legacyDataDir.ts # Moves the 0.2 data dir to its nakhoda path (symlink left behind), rewrites stored paths
│   │       ├── templates.ts     # Role templates (frontmatter parse/validate, CRUD, default seeds)
│   │       ├── memory.ts        # MEMORY.md / USER.md with byte caps and serialized appends
│   │       ├── agentContext.ts  # Context assembly + tmux context files
│   │       ├── transcripts.ts   # Transcript snapshots (ANSI strip, caps) and ranked search
│   │       ├── knowledgeRoutes.ts # REST + socket handlers for templates, memory, search
│   │       ├── spaces.ts        # Spaces: validation, load normalization (children follow their root), SpaceService CRUD/move
│   │       ├── spaceRoutes.ts   # REST + socket handlers for spaces
│   │       └── store.ts         # Persistent JSON state & memory files (data dir, see README)
│   ├── cli/                     # @nakhoda/cli — `nakhoda` CLI client talking over the Unix control socket
│   └── web/                     # @nakhoda/web — React 19 + Vite + Tailwind v4 + xterm.js PWA
└── AGENTS.md
```

## Build & Development Commands

```bash
# Install workspace dependencies
pnpm install

# Full production build (shared -> web -> daemon -> cli)
pnpm build

# Typecheck all packages
pnpm typecheck

# Start the daemon (serves Web UI + API + WS + Unix control socket)
pnpm start
# Or bind to a custom address (e.g. localhost + Tailscale):
node packages/daemon/dist/index.js --bind 127.0.0.1:3210
```

## Inter-Agent CLI (`nakhoda`)

Every agent launched by Nakhoda receives `NAKHODA_SOCKET`, `NAKHODA_WORKSPACE`, and `NAKHODA_URL` in its environment so it can coordinate with sibling workspaces:

```bash
nakhoda list
nakhoda new --name reviewer --engine claude --backend tmux --cwd /path/to/repo
nakhoda send reviewer --wait "Review the diff in src/"
nakhoda read reviewer --screen
nakhoda explain reviewer   # status + source (hook event or screen rule) + timestamp
nakhoda interrupt reviewer
nakhoda notify "Build and tests passed"
nakhoda new --name tests "Run the suite"   # inside a workspace: becomes a child (--parent X / --no-parent)
nakhoda report "Suite green"               # child -> parent, tagged [from tests]
nakhoda wait --children all --timeout 600  # daemon-side waiter; exit 124 on timeout
nakhoda crew
nakhoda job add "Fix auth bug" "Verify token refresh flow" --crew crew-concierge
nakhoda ops
nakhoda new --name fixer --worktree        # own git worktree at <repo>/.nakhoda/worktrees/fixer, branch nakhoda/fixer
nakhoda checkpoint "$NAKHODA_WORKSPACE" "before risky change"
nakhoda checkpoints "$NAKHODA_WORKSPACE"
nakhoda rollback "$NAKHODA_WORKSPACE" 3     # refuses while working unless --force; saves a pre-rollback checkpoint
nakhoda changes "$NAKHODA_WORKSPACE"        # uncommitted changes against HEAD
nakhoda diff "$NAKHODA_WORKSPACE" src/a.ts  # unified diff; every changed file without a path
nakhoda schedule list
nakhoda schedule pause|resume|run <id|name>
nakhoda login-url   # Web UI login URL (contains the API token)
nakhoda new --template reviewer --backend tmux
nakhoda new --space Work "Triage the inbox"  # a child joins its parent's space; a different --space is an error
nakhoda space [list] | add <name> [--color #hex] [--account NAME] | edit <space> [...] | rm <space> | move <ws> <space|none>
nakhoda template list | show <slug>
nakhoda memory show [MEMORY|USER] | edit-path [MEMORY|USER] | append <MEMORY|USER> "<fact>"
nakhoda search "<query>" [-n N]
```

Child agents additionally get `NAKHODA_PARENT`. The parent/child tree lives in `packages/daemon/src/hierarchy.ts` (`AgentHierarchy`): it validates parents (exists, no cycles, `NAKHODA_MAX_TREE_DEPTH` default 4 levels, `NAKHODA_MAX_CHILDREN` default 10), turns `workspace_updated`/`workspace_removed` events into debounced `[from <child>] status: …` notes (opt-out `--no-notify`; never to `shell` parents; held after the parent is interrupted until its next turn ends), owns `wait --children` waiters (aborted on socket disconnect) and the cascade kill (`--outlive-parent` children re-parent to null). It never detects status itself. Persisted `parentId` is normalized on load (absent/dangling/cyclic → `null`).

Every agent Nakhoda launches receives a context built by `packages/daemon/src/agentContext.ts`: harness/CLI notes, its role template body (`templates.ts`, `<data dir>/templates/<slug>.md`), skill names, crew persona and crew memory, then `MEMORY.md` and `USER.md` (`memory.ts`, 8 KB each). Record durable facts with `nakhoda memory append` rather than editing those files wholesale. Transcripts (`transcripts.ts`) are snapshotted to `<data dir>/transcripts/` and searched with `nakhoda search`. REST routes for these live in `knowledgeRoutes.ts`.

`NAKHODA_URL` is the HTTP API; it requires `Authorization: Bearer <token>` (token in `$NAKHODA_DATA/token`). Prefer the CLI/socket for agent coordination.

## Configuration & Privacy Rules

- **Keep the repository company-agnostic**: never commit real internal company names, personal usernames, private repo URLs, ticket keys, tokens, or credentials in code, tests, or docs. Use generic placeholders (`acme`, `example.com`, `PROJ-123`).
- **Local configuration** lives outside the repo in `~/.config/nakhoda/config.json` or environment variables:
  - `NAKHODA_DATA`: state/socket directory (default `~/.local/share/nakhoda`; on Linux `$XDG_DATA_HOME/nakhoda` with the socket in `$XDG_RUNTIME_DIR/nakhoda/` when set). Path rules live in `packages/shared/src/paths.ts`, shared by daemon and CLI.
  - `NAKHODA_ACCOUNTS`: comma-separated Claude profile names (default: auto-discovers `~/.claude-*`). The default account for plain `claude` is a setting, not an env var: `settings.defaultClaudeAccount` in `state.json` (`packages/daemon/src/settings.ts`), resolved once in `createWorkspace` so the workspace records the account it runs on; `settings.workdirs` holds the registered launch folders (normalized in `settings.ts`, existence checked only for newly added ones); a space's `account` replaces it for workspaces created in that space (`settingsForSpace` in `spaces.ts`)
  - `NAKHODA_WORKTREE_ROOTS`: colon-separated directories to scan for `.claude/worktrees`
  - `NAKHODA_BOT_PREFIXES`: comma-separated launchd label (macOS) or systemd user unit (Linux) prefixes
  - `NAKHODA_MAX_CHECKPOINTS`: checkpoint refs kept per workspace (default 20)
  - Checkpoint commits honour the repo's `commit.gpgsign`/signing config; run the daemon with the signing agent reachable (e.g. `SSH_AUTH_SOCK`). Signing failures fail the checkpoint, never fall back to unsigned.
  - `NAKHODA_SSH_AUTH_SOCK`: absolute path to an SSH agent unix socket (e.g. 1Password's) that only the daemon's git commands use as `SSH_AUTH_SOCK` (`git/sshAuthSock.ts`, read once at startup; invalid values are logged and ignored, never fatal). It is stripped from agent envs; agents keep their inherited `SSH_AUTH_SOCK`.
  - `NAKHODA_TMUX_SOCKET`: dedicated tmux socket name (default `nakhoda`)
  - `NAKHODA_TOKEN`: pin the HTTP/WS bearer token instead of `$NAKHODA_DATA/token` (32-256 chars of `[A-Za-z0-9._~-]`)
  - `NAKHODA_ALLOWED_ORIGINS`: comma-separated extra browser origins allowed for CORS and WebSocket upgrades
  - `NAKHODA_TELEGRAM_BOT_TOKEN`/`NAKHODA_TELEGRAM_CHAT_ID`, `NAKHODA_SLACK_WEBHOOK_URL`, `NAKHODA_NTFY_URL`(+`_TOKEN`), `NAKHODA_WEBHOOK_URL`(+`_SECRET`): schedule delivery channels; more in `$NAKHODA_DATA/channels.json` (must be `0600`)
  - `NAKHODA_SCHEDULE_TIMEOUT_MS`: when a schedule run is reported as `timeout` (default 30 min)
  - `NAKHODA_USE_API_KEY=1`: opt-in to keep `ANTHROPIC_API_KEY` in spawned Claude processes (stripped by default to prevent accidental API billing; delivery channel env vars such as `NAKHODA_TELEGRAM_BOT_TOKEN` are always stripped)
  - `NAKHODA_CLAUDE_HOOKS=0`: disable Claude Code hooks (status falls back to screen rules, no web approvals)
  - `NAKHODA_HOOK_COMMAND`: absolute path to the `nakhoda` CLI used by hooks (default: `NAKHODA_CLI_PATH`, then the CLI built next to the daemon, else `nakhoda` on PATH)
  - `NAKHODA_CLI_PATH`: set by the desktop shell to the bundled `nakhoda-cli` sidecar; must be an absolute path to an executable file. The daemon relinks `$NAKHODA_DATA/bin/nakhoda` to it on every start, uses that stable link as the hook command (falling back to the sidecar path only if linking fails) and prepends that dir to agents' PATH
  - `NAKHODA_APPROVAL_TIMEOUT_SEC`: how long a permission request waits for the Web UI before Claude asks in the terminal (5-600, default 60)
- **Security invariants** (do not regress): no `Access-Control-Allow-Origin: *`; every `/api/*` route except `/api/health` goes through the bearer check in `packages/daemon/src/auth.ts`; WebSocket upgrades check Origin and the `token.<value>` subprotocol; request bodies are capped at 1 MiB and engine/backend values are validated (`parseEngine`/`parseBackend`); agent markdown is sanitized with DOMPurify before rendering; never log the token. Delivery channel secrets (bot tokens, webhook/topic URLs) stay in memory only: never persisted to `state.json`, never logged, never returned by the API (`maskChannel` only), and outbound URLs must be https (http only to loopback for ntfy/webhook).
- **Agent status**: Claude engines report through hooks (`nakhoda hook <event>` → control socket `hook` command, validated in `agentStatus/hookPayload.ts`); other engines use the data-driven table in `agentStatus/screenRules.ts`. Every status change goes through `AgentStatusService.transition()` (or `runtimeTransition()` for runtime-set statuses, whose caller broadcasts), which records `statusSource` and notifies once per transition into `blocked`/`done`. Never write to the user's `~/.claude*` settings: hooks live in `$NAKHODA_DATA/hooks/claude-settings.json` passed via `--settings`. Permission approvals never auto-allow; a timeout or disconnect returns no decision so Claude prompts in the terminal.
- **Zero native C++ addons, no PTY in the daemon**: terminals are tmux sessions. `runtime/tmuxControl.ts` attaches one `tmux -C attach-session` control client per terminal WebSocket over plain pipes and `runtime/controlProtocol.ts` parses its protocol (`%output` octal escapes decoded to bytes then a streaming UTF-8 decoder; `%begin/%end/%error` replies correlated in order; `%exit`, `%session-changed`, `%window-pane-changed`, `%pause` with `pause-after` flow control). Input is `send-keys -H` (raw bytes, chunked), resize is `refresh-client -C WxH`, and a reload replays `capture-pane -e -J` plus cursor/terminal modes. Closing a WebSocket or stopping the daemon detaches only; never kill sessions from the terminal path. Chat workspaces (`claude -p` stream-json) have no terminal.
