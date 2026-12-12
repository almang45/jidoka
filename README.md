<p align="center">
  <img src="assets/logo.png" width="120" alt="Nakhoda">
</p>

<h1 align="center">Nakhoda</h1>

<p align="center">
  <strong>Unified AI Agent Harness</strong> — you captain, your agents crew.<br/>
  Running <strong>Claude CLI</strong> and <strong>Antigravity CLI</strong> on <strong>Tmux</strong> with a <strong>Cmux</strong>-style UI, in one daemon, Web/PWA UI, and inter-agent CLI.
</p>

---

Inspired by [`havban/awak`](https://github.com/havban/awak). *Nakhoda* is Malay/Indonesian for a ship's captain, and *awak* its crew: your agents do the work, and Nakhoda calls you to the deck when a human decision is needed. (Called *Jidoka* up to 0.2; see [Upgrading from Jidoka](#upgrading-from-jidoka-02).)

Nakhoda is **tmux-only**: tmux is its single terminal runtime and it does not shell out to the Herdr (`hc`) or Hermes Agent binaries. Features inspired by those tools (terminal discovery, persistent agent memory, scheduled prompts, skills) are implemented natively on top of tmux, with more landing in follow-up releases. When upgrading, saved herdr workspaces are removed on first start and their leftover viewer sessions on the `jidoka` tmux socket are killed; both are logged as warnings.

## Features

- **Multi-Engine Agent Launcher**: Run **Claude CLI** (including auto-discovered multi-account `~/.claude-*` profiles, offered as "Claude (<profile>)" wherever an engine is picked: welcome screen, New Workspace, Hire Crew, schedules; new forms start on the default account, and plain "Claude (default account)" is only offered when no profile is discovered), **Antigravity CLI (`agy`)**, or raw shells. **Claude Tmux** is the interactive Claude Code TUI in tmux (status hooks, web permission approvals, attachable); **Claude Chat** runs headless `claude -p` per message in the web chat, so tools that need permission are refused. Strips `ANTHROPIC_API_KEY` by default so Claude stays on your plan unless `NAKHODA_USE_API_KEY=1`.
- **Multi-Backend Multiplexer**:
  - **Tmux** (`tmux -L nakhoda`) persistent sessions & horizontal/vertical splits, streamed to `xterm.js` through a tmux control-mode client (`tmux -C`). Sessions survive page reloads and daemon restarts.
  - **Structured Chat Stream** (`claude -p --output-format stream-json --verbose` with `--resume`, tool call accordions, token & cost tracking).
- **Cmux-Style Workspace UI**: Vertical sidebar with live status dots (`working`, `blocked`, `done`, `idle`, `error`), orange notification rings, unread counters, side-by-side Split View, rows labeled with the session name the agent sets as its terminal title (Claude Code's session title, also through Herdr; the workspace name stays on hover), and keyboard shortcuts (`Alt+U` jump to urgent, `Alt+↑/↓` navigate).
- **Spaces**: Group workspaces (e.g. Work / Personal) as chips above the sidebar list: `All` shows one section per space, a space chip shows only its workspaces, and each chip counts its workspaces and marks the ones that need you. `Alt+0` is All, `Alt+1`…`Alt+9` the spaces in order; `Alt+U` jumps to urgent work in any space. A space can pin plain `claude` to an account (its workspaces start on `claude:<account>`, overriding the global default). Right-click a workspace to move it (with its children); children always live in their root's space. Deleting a space moves its workspaces to *No space*. Herdr imports land in a space named after their Herdr space, created on first use. See [Spaces](#spaces).
- **Registered working directories**: the Launch and Hire Crew forms suggest registered folders, then the folders of existing workspaces, and still take any typed path. The bookmark button beside the field registers or removes the typed folder (`settings.workdirs` in `state.json`, via `PATCH /api/settings {"workdirs": [...]}`; absolute paths or `~/…`, at most 50, each must exist when added). Esc closes the Launch form.
- **Settings page** (sidebar, or **Settings…** / ⌘, in the macOS app menu and the tray): app version and **Check for updates** (desktop), the default Claude account, registered working directories (add, reorder, remove), and **Mods**: switch the built-in Andon bridge, Infra chip, Background jobs, Bots and Worktrees board on or off (`settings.disabledMods`; a mod that is off is not polled, and the Andon bridge removes its files). User-installed mods are planned for 0.4 (`docs/design/mods.md`).
- **Updates**: the desktop app checks on launch and every six hours, and on **Check for Updates…** in the macOS app menu (Nakhoda → Check for Updates…), the tray menu or the Settings page.
- **Crew Mode & Kanban Board**: Hire specialized AI crew members with persistent Markdown memory, dispatch sub-agent jobs, and Approve or Send Back with feedback.
- **Find in terminal & Changes view**: ⌘F (Ctrl+Shift+F on Linux) searches the terminal's scrollback with match case and regex toggles; the Changes drawer shows a workspace's uncommitted files and their diffs.
- **Git Worktrees, Checkpoints & Rollback**: Launch any workspace or crew job in its own `git worktree` (`<repo>/.nakhoda/worktrees/<slug>` on branch `nakhoda/<slug>`), snapshot its files on job start or on demand, and roll back with an automatic "pre-rollback" checkpoint. See [Worktrees & checkpoints](#worktrees--checkpoints).
- **Role Templates, Shared Memory & Transcript Search**: Reusable roles in `<data dir>/templates/<slug>.md` (frontmatter: `name`, `description`, `engine`, `skills`, `personality`; body = role instructions; `reviewer`, `implementer` and `researcher` are seeded into an empty dir). `MEMORY.md` (shared facts) and `USER.md` (user profile), 8 KB each, are injected into every agent Nakhoda launches together with the role and crew memory. Chat history and tmux scrollback are snapshotted into `<data dir>/transcripts/` and searchable from the **Memory & Search** view or `nakhoda search`. See [Role templates, memory & transcripts](#role-templates-memory--transcripts).
- **Import from Herdr**: Reattach live Herdr terminals (`hc ls`) as tmux workspaces running `hc attach <address>`, from the welcome screen or the Launch dialog (`GET /api/herdr/terminals`, `POST /api/herdr/import {address}`). Detaching (ctrl+\\) or deleting the workspace leaves the Herdr terminal running. Herdr workspace records from 0.1.x are dropped when 0.2+ first starts; import the terminals again from here.
- **Scheduled Prompts & Skills**: 5-field cron scheduled prompts (pause/resume, run now, last run status) with result delivery to Telegram, Slack, ntfy or a generic webhook, plus unified discovery of installed skills (`~/.config/skillshare/skills`, `~/.agents/skills`, `~/.gemini/config/skills`, `<data dir>/skills`). With the [skillshare](https://github.com/runkids/skillshare) CLI on PATH the Skills panel can add (`owner/repo`, git URL or local path), check, update, remove and sync skillshare skills; every change runs `skillshare sync` so all targets see it. Skills in `<data dir>/skills` can be removed; `~/.agents` and `~/.gemini` skills belong to other tools and stay read-only.
- **Built-In Ops**:
  - **Andon Bridge**: Atomically mirrors live agent status to `~/.cache/claude-andon/sessions/nakhoda-*.json` and drives the top-bar lamp.
  - **Account Guard**: Tracks 5h / 7d usage limits across auto-discovered `~/.claude-*` profiles via `session-migrate` state files. Its panel shows the **default account**, which is set on the Settings page: each workspace created on plain `claude` is pinned to `claude:<default>` at creation. Crew members and schedules saved with plain `claude` keep it and use whichever default is current when each job or run creates its workspace (persisted in `state.json` as `settings.defaultClaudeAccount`; `GET`/`PATCH /api/settings`). With no default, plain `claude` inherits the daemon's `CLAUDE_CONFIG_DIR`, which for an app launched from the Dock means `~/.claude`.
  - **Infra Chip**: Live `kubectl` context/namespace + `gcloud` project indicator that flashes **red** on prod (`prod`/`prd`/`production`, excluding `nonprod`/`preprod`), with one-click switcher.
  - **Ops Drawer**: Git `.claude/worktrees` + Nakhoda `.nakhoda/worktrees` board, Claude background jobs, and bots (`launchd` jobs on macOS, systemd user units on Linux).
- **Inter-Agent Control Socket & CLI**: Unix domain socket (mode `0600`, see [Data & socket paths](#data--socket-paths)) so every agent can spawn, message, read, and coordinate sibling agents.
- **Parent/Child Agents**: agents spawned from inside a workspace become its children (nested in the sidebar with a status summary on the parent). Children `report` to their parent, the parent gets a tagged note when a child is blocked/done/errored/exits, `wait --children any|all` blocks daemon-side, and killing a parent kills its subtree.

## Quick Start

Requirements: **macOS or Linux** (Windows is not supported), Node.js >= 20, and **tmux >= 3.2** on `PATH` (every terminal workspace is a tmux session).

```bash
pnpm install
pnpm build
pnpm start
```

The daemon prints a one-time login URL (Jupyter-style). Open it to authenticate the Web UI:

```text
   NAKHODA_LOGIN_URL=http://127.0.0.1:3210/?token=<hex>
```

Lost it? Run `node packages/cli/dist/index.js login-url` on the daemon host. You can also bind to a
Tailscale address with `--bind 100.x.y.z:3210`; every API and terminal request still requires the token.

## Native Desktop Apps (macOS + Linux — Tauri v2)

Nakhoda includes a **Tauri v2** desktop shell (`src-tauri/`) that bundles the compiled daemon and the `nakhoda` CLI as sidecars, adds a native system tray, OS notifications, and signed auto-updates from GitHub Releases (`latest.json`). The app checks on launch, every six hours and from the tray's **Check for Updates…**; when a release is newer it offers **Download & restart**, which verifies the signature, installs, stops the daemon sidecar and relaunches. Agents keep running because their tmux sessions outlive the daemon. **Later** hides that version until you check from the tray. Builds without an updater `pubkey` never check (the tray item is disabled). Installs older than the first release with this banner (v0.2.0) must be updated by hand once.

Desktop releases cover:

- **macOS 12+**: universal `.dmg` / `.app` (Apple Silicon + Intel).
- **Linux**: x86_64 `.AppImage` and `.deb`; aarch64 `.deb` only (linuxdeploy's patchelf pass breaks the bun-compiled sidecars on aarch64). These are built in CI but **not yet smoke-tested on real hardware**.

Windows is not supported: terminals and agent sessions run on tmux (>= 3.2, control mode), which Windows lacks, and there is no ConPTY path.

**Linux install notes**

- `.deb`: `sudo apt install ./Nakhoda_<version>_amd64.deb` (or `_arm64.deb`). It declares `tmux (>= 3.2)` as a dependency, so apt pulls it in.
- `.AppImage`: `chmod +x Nakhoda_<version>_*.AppImage && ./Nakhoda_<version>_*.AppImage`. It needs FUSE 2: install `libfuse2t64` on Ubuntu 24.04+ (`libfuse2` on older releases), or run it with `--appimage-extract-and-run`. Install `tmux` 3.2 or newer yourself (`tmux -V`), because the AppImage cannot pull in system packages. In-app updates apply to the AppImage.
- Both need the WebKitGTK 4.1 runtime (`libwebkit2gtk-4.1-0`), which ships with current GNOME/KDE desktops.

### Cutting a release

1. Bump `version` in `src-tauri/tauri.conf.json` (and `src-tauri/Cargo.toml`) and merge to `main`.
2. Tag and push: `git tag v0.2.0 && git push origin v0.2.0` (the tag must equal `v` + the app version), or run **Actions → Release Desktop Apps (macOS + Linux, Tauri v2)** manually.
3. The workflow creates **one draft** release. Each build job (macOS universal, Linux x86_64, Linux aarch64) uploads its bundles and `.sig` updater signatures to it. A final job then builds `latest.json` once from those signatures. It requires `darwin-aarch64`, `darwin-x86_64`, `linux-x86_64` and `linux-aarch64-deb`, plus `linux-x86_64-deb` when that `.deb` signature exists, and fails if any required platform is missing. If it fails, re-run the failed build job, then the assemble job.
4. Review the draft and publish it. Installed apps only see the update once the release is published.

### Local desktop dev

Requires Rust, Bun and the Tauri CLI (on Linux, also the WebKitGTK 4.1 / appindicator dev packages listed in `.github/workflows/release.yml`). The committed config has an empty updater `pubkey`, so local builds start fine and the updater stays off.

```bash
pnpm build
bun build --compile packages/daemon/dist/index.js --outfile src-tauri/binaries/nakhoda-daemon-$(rustc -vV | awk '/host:/{print $2}')
bun build --compile packages/cli/dist/index.js --outfile src-tauri/binaries/nakhoda-cli-$(rustc -vV | awk '/host:/{print $2}')
pnpm tauri:dev
# Local `tauri build` without the updater private key: skip updater artifacts
pnpm tauri:build --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

## Inter-Agent CLI

```bash
node packages/cli/dist/index.js list
node packages/cli/dist/index.js new --name reviewer --engine claude --backend tmux --cwd ~/repo
node packages/cli/dist/index.js send reviewer --wait "Review the diff in src/"
node packages/cli/dist/index.js read reviewer --screen
node packages/cli/dist/index.js explain reviewer   # status, its source (hook event / screen rule) and since when
node packages/cli/dist/index.js notify "Build & tests passed"
node packages/cli/dist/index.js job add "Fix auth bug" "Check token refresh" --crew crew-concierge
node packages/cli/dist/index.js ops
node packages/cli/dist/index.js new --name fixer --worktree --cwd ~/repo   # isolated git worktree
node packages/cli/dist/index.js checkpoint fixer "before refactor"
node packages/cli/dist/index.js checkpoints fixer
node packages/cli/dist/index.js rollback fixer 1            # --force to interrupt a working agent
node packages/cli/dist/index.js new --template reviewer --backend tmux --cwd ~/repo
node packages/cli/dist/index.js template list            # or: template show reviewer
node packages/cli/dist/index.js memory append USER "Prefers terse answers"
node packages/cli/dist/index.js memory edit-path MEMORY  # e.g. $EDITOR "$(nakhoda memory edit-path)"
node packages/cli/dist/index.js search "flaky integration test" -n 5
node packages/cli/dist/index.js schedule list
node packages/cli/dist/index.js schedule pause|resume|run <id|name>
```

### Spaces

```bash
node packages/cli/dist/index.js space add Work --account work --color '#6366f1'   # colors: the 8 in SPACE_COLORS
node packages/cli/dist/index.js space                         # list
node packages/cli/dist/index.js new --space Work --engine claude --backend tmux   # runs as claude:work
node packages/cli/dist/index.js space move reviewer Personal  # moves reviewer and its children; "none" = No space
node packages/cli/dist/index.js space edit Work --name Job --account none
node packages/cli/dist/index.js space rm Job                  # its workspaces move to No space
node packages/cli/dist/index.js list                          # grouped by space
```

Spaces are stored in `state.json` (`spaces`, at most 32; each workspace has `spaceId`). REST: `GET`/`POST /api/spaces`, `PATCH`/`DELETE /api/spaces/<id|name>`, `POST /api/workspaces/<id>/space {space: <id|name>|null}`; `POST /api/workspaces` takes `space`. Changes are pushed to clients as `spaces_updated` events. On load, dangling space ids are cleared and children are moved to their root's space.

### Agent trees

```bash
nakhoda new --name tests --engine claude "Run the test suite"   # inside a workspace: child of it
nakhoda new --parent lead --no-notify --outlive-parent ...       # explicit parent, no auto notes, survives the parent
nakhoda report "Tests pass on main"                              # child -> parent, delivered as "[from tests] ..."
nakhoda wait --children all --timeout 600                        # exit 124 on timeout, summary on stdout
```

- `nakhoda new` inside a workspace (`NAKHODA_WORKSPACE` set) creates a child of it; `--parent <target>` picks one
  explicitly and `--no-parent` opts out. Trees are capped at `NAKHODA_MAX_TREE_DEPTH` levels (default 4, root
  included) and `NAKHODA_MAX_CHILDREN` children per parent (default 10).
- When a child settles in `blocked`, `done` or `error` (debounced 1.5 s, once per transition) or exits (killed or
  tmux session ended), its parent receives one `[from <child>] status: …` note through the normal send path. Notes
  to a chat parent that is mid-turn are queued and delivered together when its turn ends. After a parent is
  interrupted, its notes are held until a new turn is started by other means (e.g. you send it a message) and go
  out when that turn ends, so a note never restarts what you just stopped. `--no-notify` silences these automatic
  notes; `nakhoda report` is always delivered. A `shell` parent never receives notes (they would run as commands):
  automatic notes are skipped and `nakhoda report` to it fails; `wait --children` still works.
- `nakhoda wait --children any|all [--timeout SEC] [target]` waits on the children that exist when it starts
  (default target: the calling workspace) until any/all are `done`, `error` or exited. It is a daemon-side waiter
  woken by status events, removed when the CLI disconnects. It fails if the parent is killed while waiting.
  `--timeout` must be a finite positive number of seconds.
- Killing a workspace kills its descendants depth-first; children started with `--outlive-parent` are re-parented
  to the root (`parentId: null`) and logged as `orphan_reparented`.
- Child agents get `NAKHODA_PARENT`; every agent's context (below) includes a short note about `report`/`wait`.


## Role templates, memory & transcripts

**Templates** live in `<data dir>/templates/<slug>.md` (slug `[a-z0-9][a-z0-9-]{0,47}`, file ≤ 16 KiB, body ≤ 12 KiB):

```markdown
---
name: "Reviewer"
description: "Careful code reviewer"
engine: "claude"            # claude | claude:<profile> | agy | shell
skills: ["code-review", "security-review"]
personality: { verbosity: 2, directness: 5 }
---
Role instructions…
```

The frontmatter is a strict YAML subset (scalars, quoted strings, `[flow, lists]`, `- block` lists, `{flow: maps}`); unknown keys are rejected. CRUD: `GET/POST /api/templates`, `GET/PUT/DELETE /api/templates/<slug>`. Launch with `nakhoda new --template <slug>` (or the template picker in the UI) or hire crew from a template (crew accept `claude`, `claude:<profile>` and `agy`; a `shell` template is for workspaces only); crew cards show the role's skills, which are named in the agent's context (Claude discovers the skills itself).

**Memory**: `<data dir>/memory/MEMORY.md` and `USER.md`, 8 KB each (enforced on write and on injection). Agents add entries with `nakhoda memory append <MEMORY|USER> <text>` (one bullet, ≤ 1 KiB, refused when the file is full). REST: `GET /api/memory`, `GET/PUT /api/memory/<MEMORY|USER>`, `POST /api/memory/<kind>/append`.

**Context injection**: Claude gets the assembled context (harness/CLI notes, role body, skills, crew persona + crew memory, MEMORY.md, USER.md; ≤ 48 KiB) via `--append-system-prompt`. Chat turns pass it directly; tmux sessions read it from a `0600` file in `<data dir>/context/` because tmux rejects commands over ~16 KiB. `agy` has no system-prompt flag: chat turns prepend the context to every prompt (`agy -p` is stateless), tmux sessions get a one-line pointer to the context file in front of the initial prompt. Shell workspaces get no injection (their prompt is a command). The context file is rebuilt from current memory whenever a tmux session is (re)created, not on every attach.

**Transcripts**: on kill, a tmux workspace's whole scrollback (`capture-pane -J -S -`) is saved to `<data dir>/transcripts/<workspace-id>.txt` (ANSI stripped, newest 256 KiB, oldest files pruned beyond 300), plus a throttled snapshot every ~2 min while a session produces output, so sessions that exit on their own still leave a transcript. Chat history is saved on removal and searched live from state until then. `GET /api/search?q=…&n=N` / `nakhoda search` rank by distinct query words matched, then exact phrase, then frequency, newest first on ties.

## Configuration

Optional `~/.config/nakhoda/config.json`:

```json
{
  "accounts": ["personal", "work"],
  "worktreeRoots": ["/path/to/Workspaces"],
  "botPrefixes": ["actions.runner."]
}
```

### Data & socket paths

| | macOS | Linux |
|---|---|---|
| Data dir (state, token, memory) | `~/.local/share/nakhoda` | `$XDG_DATA_HOME/nakhoda` (default `~/.local/share/nakhoda`) |
| Control socket | `<data dir>/nakhoda.sock` | `$XDG_RUNTIME_DIR/nakhoda/nakhoda.sock` (dir mode `0700`) when set, else `<data dir>/nakhoda.sock` |

`NAKHODA_DATA` (or `--data`) overrides the data dir and keeps the socket inside it, so isolated
instances never share a socket. The CLI resolves the socket the same way, after `NAKHODA_SOCKET`
(which the daemon sets for every agent it spawns).

### Schedule delivery channels

When a scheduled run finishes, Nakhoda can send `<schedule name> — <status>` plus a result excerpt
(chat: the final assistant reply; tmux: the last 40 screen lines once the pane goes quiet) to the
channels listed in the schedule's `deliver` array, filtered by `notifyOn` (`success`, `failure` or
`always`, the default). Runs still going after `NAKHODA_SCHEDULE_TIMEOUT_MS` (default 30 min) are
reported as `timeout`. A run that is still in progress refuses a second fire (HTTP 409); a skipped
cron fire still advances `nextRunAt`. Deleting a schedule cancels its in-flight run without delivery.

Secrets come only from env vars or `<data dir>/channels.json`. They are never written to
`state.json`, never logged, and the API only returns masked targets. The channel env vars below are
always stripped from agent processes (independent of `NAKHODA_USE_API_KEY`).

| Channel id (env) | Variables |
|---|---|
| `telegram` | `NAKHODA_TELEGRAM_BOT_TOKEN`, `NAKHODA_TELEGRAM_CHAT_ID` (Bot API `sendMessage`, MarkdownV2) |
| `slack` | `NAKHODA_SLACK_WEBHOOK_URL` (incoming webhook) |
| `ntfy` | `NAKHODA_NTFY_URL` (topic URL), optional `NAKHODA_NTFY_TOKEN` |
| `webhook` | `NAKHODA_WEBHOOK_URL`, optional `NAKHODA_WEBHOOK_SECRET` (HMAC-SHA256 in `X-Nakhoda-Signature: sha256=<hex>`) |

For more (or named) channels, create `channels.json` with mode `0600`. The daemon refuses to load it
if it is group/world-accessible, a symlink, or owned by another user. Env channels win on an id clash.

```json
{
  "channels": [
    { "id": "ops-tg", "type": "telegram", "botToken": "<token>", "chatId": "-1001234567890" },
    { "id": "team", "type": "slack", "webhookUrl": "https://hooks.slack.com/services/..." },
    { "id": "phone", "type": "ntfy", "topicUrl": "https://ntfy.sh/<topic>", "token": "<optional>" },
    { "id": "ci", "type": "webhook", "url": "https://hooks.example.com/nakhoda", "secret": "<optional>" }
  ]
}
```

URLs must be https; plain http is allowed only for ntfy/webhook on localhost. Each send times out after
10 s and is retried up to 3 times with jittered exponential backoff on network errors, 408, 429
(honouring `Retry-After`) and 5xx. Messages are truncated to each platform's limit. The Schedules view
has a Channels panel (reload + test-send) and deliver checkboxes. The API offers `GET /api/channels[?reload=1]`,
`POST /api/channels/:id/test`, `PATCH /api/schedules/:id` (any of `name`, `cron`, `prompt`, `engine`,
`deliver`, `notifyOn`; validated like create, all-or-nothing; also the pencil button in the UI), and
`POST /api/schedules/:id/{pause,resume,run}`.

### Terminals (tmux control mode)

Every terminal workspace is a tmux session on the `NAKHODA_TMUX_SOCKET` server (default `nakhoda`).
Each browser terminal attaches a `tmux -C` control client over plain pipes — no PTY helper, no native
addon. On connect the daemon replays the pane with `capture-pane` (last 1000 lines plus cursor and
terminal modes), then streams `%output`; keystrokes go in as `send-keys -H` byte batches and resizes
as `refresh-client -C`. Closing the tab or stopping the daemon only detaches the control client.

Limitations: only the active pane of the active window is rendered (splits work; the view follows the
focused pane), and tmux copy mode is not drawn in the browser — use xterm's own scrollback.

### Agent status (hooks and screen rules)

A workspace is `working`, `blocked` (needs you), `done`, `idle` or `error`. Where that comes from:

- **Claude (`claude`, `claude:<profile>`, tmux and chat)** — Claude Code hooks. On start the daemon writes
  its own settings file, `<data dir>/hooks/claude-settings.json` (dir `0700`, file `0600`), and launches
  Claude with `--settings <that file>`. Claude merges it with your settings, so your `~/.claude*` files
  are never read or changed and your own hooks keep running. Each registered event (`SessionStart`,
  `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest`, `Notification`, `Stop`,
  `SessionEnd`) runs `nakhoda hook <event>`, which forwards a trimmed copy of the hook JSON to the
  control socket. The daemon validates it (256 KiB cap, event allowlist, field patterns, the workspace
  must exist) and maps it: prompt/tool events → `working`, `PermissionRequest` and permission/elicitation
  notifications → `blocked`, `Stop` → `done`, `SessionEnd` → `idle`. The hook always exits `0`, so a
  stopped daemon never blocks Claude. If a hook-driven pane sits in `working`/`blocked` with no hook
  and no output for 5 minutes (a missed `Stop`, say) and no Web UI approval is pending, the screen
  rules re-judge it once; hooks take over again with the next event.
  The hook command is `NAKHODA_HOOK_COMMAND` (absolute path to the `nakhoda` CLI) if set, else the
  desktop app's bundled `nakhoda-cli` sidecar (`NAKHODA_CLI_PATH`, set by the Tauri shell), else the CLI
  built next to the daemon, else `nakhoda` on `PATH`. In the desktop app the daemon (re)links
  `<data dir>/bin/nakhoda` to the current sidecar on every start, points hooks at that link (the
  sidecar's own path changes with AppImage mounts and app moves/updates, which would break running
  Claude sessions) and puts that dir first on agents' `PATH`, so agents can run `nakhoda …` without a
  separate install; with none of these, or with `NAKHODA_CLAUDE_HOOKS=0`,
  Claude falls back to screen rules.
- **Everything else (`agy`, `shell`)** — screen rules (`packages/daemon/src/agentStatus/screenRules.ts`).
  Every 3 s the daemon checks tmux panes; once one has been quiet for 2 s after new output, the bottom
  15 lines of the visible screen and the foreground process are matched against a per-engine rule
  table (confirmation prompts → `blocked`, API errors → `error`, spinners → `working`, shell at its
  prompt → `idle`, otherwise a finished agent turn → `done`).

Moving into `blocked` or `done` raises one notification per transition (in-app toast, plus a native
notification through the Notification API / Tauri when the window is not focused).
`nakhoda explain <target>` and `GET /api/workspaces/:id/explain` show the status, the hook event or
screen rule that set it, and when.

### Permission approvals

For hook-driven Claude sessions, a `PermissionRequest` hook waits for a decision from the Web UI, which
shows **Allow / Always / Deny** with the tool name and an input summary on the workspace card.

- Security model: the decision travels hook → `0600` control socket → daemon ← bearer-token
  `POST /api/workspaces/:id/approvals/:approvalId`. Anyone who can reach either already controls your
  agents, so approvals add no new trust boundary. Tool input is shown as plain text: control and bidi
  characters are stripped, it is truncated, and React renders it escaped (never as HTML/markdown).
- Nothing is ever auto-allowed. With no Web UI connected the hook returns at once; after
  `NAKHODA_APPROVAL_TIMEOUT_SEC` (default 60, 5-600) it gives up; if the hook process dies (interrupt)
  the request is cancelled. In all three cases the hook returns no decision and Claude shows its
  own terminal prompt.
- **Always** is session-scoped and in-memory: it allows the same tool (for `Bash`, the exact same
  command) until that Claude session ends or the daemon restarts. Hook input is trimmed for display
  (4000 chars per field), so for `Bash` the CLI also sends a SHA-256 of the full command and Always
  matches on that hash; a `Bash` request without the hash is never remembered. A `PermissionRequest`
  whose hook input exceeds 1 MiB is not forwarded at all: Claude asks in the terminal. Deny returns a deny decision with a
  message, and Claude continues without running the tool.

### Worktrees & checkpoints

- **Worktree mode** (`nakhoda new --worktree`, `job add --worktree`, the "Isolated git worktree" checkbox in
  the launch and job dialogs): the working directory must be inside a git repo with at least one commit.
  Nakhoda runs `git worktree add -b nakhoda/<slug> <repo>/.nakhoda/worktrees/<slug> HEAD` (slug from the
  workspace name; `-2`, `-3`… on collision) and starts the agent there. `<repo>` is always the main
  worktree, even when launched from inside a linked worktree (the new branch still starts from that
  worktree's HEAD), so removing one Nakhoda worktree never deletes another nested in it. `.nakhoda/` is added
  to the repo's `.git/info/exclude`; tracked `.gitignore` files are never edited.
- **Checkpoints** (`nakhoda checkpoint <target> [label]`, Checkpoints button in the workspace header, and
  automatically when a crew job starts) snapshot the work tree — tracked and untracked files, ignored files
  excluded — through a temporary `GIT_INDEX_FILE` + `write-tree` + `commit-tree`, stored as
  `refs/nakhoda/checkpoints/<workspace-id>/<n>`. HEAD, the branch, the index and the stash are never touched.
  Only the newest `NAKHODA_MAX_CHECKPOINTS` (default 20) per workspace are kept. Untracked nested git
  repositories are left out of the snapshot (logged as a warning).
- **Signing**: checkpoint commits follow the repo's own git config — `user.name`/`user.email` and, when
  `commit.gpgsign` is true, signing via `gpg.format` and `user.signingkey`. The daemon therefore needs access to
  your signing agent (e.g. `SSH_AUTH_SOCK` for SSH or 1Password signing, a running `gpg-agent` for GPG) in the
  environment it was started from. If signing fails, the checkpoint fails and no ref is written; Nakhoda never
  falls back to an unsigned commit. A manual checkpoint or the pre-rollback checkpoint failing aborts that
  operation; a failed job-start checkpoint does not block the job but shows a warning.
- **`NAKHODA_SSH_AUTH_SOCK`**: a daemon started by launchd or the desktop app inherits the system SSH agent,
  not e.g. 1Password's, so SSH-signed checkpoints fail. Set `NAKHODA_SSH_AUTH_SOCK` to the agent socket and
  the daemon's own git commands (only those) run with `SSH_AUTH_SOCK` pointing at it; agents keep the
  `SSH_AUTH_SOCK` they inherit. It must be an absolute path to an existing unix socket, checked at startup;
  an invalid value is logged (`ssh_auth_sock_ignored`) and ignored. 1Password examples:

  ```bash
  # macOS (launchd / desktop app): run once per login session, then restart the daemon
  launchctl setenv NAKHODA_SSH_AUTH_SOCK "$HOME/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"
  # Linux (systemd user unit: Environment=NAKHODA_SSH_AUTH_SOCK=%h/.1password/agent.sock)
  export NAKHODA_SSH_AUTH_SOCK="$HOME/.1password/agent.sock"
  ```
- **Rollback** (`nakhoda rollback <target> <n> [--force]`, or the UI with a confirmation dialog) refuses while
  the agent is working unless forced (then it interrupts the agent first), saves the current state as a
  `pre-rollback` checkpoint, deletes files added since checkpoint `n` and restores its files. HEAD and the
  branch stay where they are; undo by rolling back to the pre-rollback checkpoint. Files of checkpoint `n`
  that are ignored now but exist on disk are force-included in the pre-rollback checkpoint before they are
  overwritten. Nested repositories, and paths where a directory or ignored file outside the snapshot is in the
  way, are never deleted or overwritten; they are left as they are and listed in the result. The pre-rollback
  checkpoint and checkpoint `n` are never pruned by the rollback itself.
- **Changes** (`nakhoda changes <target>`, `nakhoda diff <target> [path...]`, or the Changes button in the
  workspace header) lists the uncommitted changes in the workspace's repository (staged, unstaged and
  untracked) against HEAD, with a per-file diff. Repo-configured external diff and textconv programs are never
  run, only paths git reports as changed are served, untracked symlinks show their target, and diffs are capped
  at 512 KiB (untracked files over 256 KiB are listed without content).
- **Retries**: retrying a worktree job reuses the job's previous worktree (and its work in progress) while git
  still lists it; only if it is gone is a new one created.
- **Cleanup**: removing a workspace removes its worktree only when `git status` is clean (the `nakhoda/<slug>`
  branch is deleted too if it gained no commits). A dirty worktree and its checkpoints are kept and a warning
  is shown. Checkpoint refs of other removed workspaces are deleted.

### Security

The daemon can spawn shells and agents, so the HTTP/WebSocket surface is locked down:

- **Bearer token** on every `/api/*` route (`Authorization: Bearer <token>`) except `GET /api/health`,
  which only returns `{"ok":true}`. WebSockets (`/ws/events`, `/ws/terminal/:id`) carry the token in
  `Sec-WebSocket-Protocol: nakhoda.v1, token.<token>` so it never lands in URLs or access logs.
- The token lives in `$NAKHODA_DATA/token` (mode `0600`) and is generated on first start.
  `NAKHODA_TOKEN` overrides it (32-256 chars of `[A-Za-z0-9._~-]`; the daemon refuses weaker values).
- The Web UI reads `?token=` from the login URL once, keeps it in `sessionStorage` (cleared when the
  tab closes), and strips it from the address bar. A `401` shows an "Unauthorized" screen.
- **Origin allowlist** for CORS and WebSocket upgrades (no wildcard): the daemon's own origins, the
  Vite dev server (`http://127.0.0.1:5173`, `http://localhost:5173`) and Tauri
  (`tauri://localhost`). Add more with
  `NAKHODA_ALLOWED_ORIGINS=https://nakhoda.example.ts.net,http://myhost:3210`.
- Binding a non-loopback address logs a `non_loopback_bind` warning. Auth rejections are logged to
  stderr as JSON lines (`event: "auth_rejected"`, reason, path, origin — never the token).
- The CLI uses the `0600` Unix control socket, which is its trust boundary; it needs no token.

See [AGENTS.md](AGENTS.md) for architecture details and agent development conventions.

## Upgrading from Jidoka (0.2)

The project was renamed from Jidoka to Nakhoda in 0.3 (jidoka.sh is an unrelated agent tool with its own `jidoka` CLI). The first start of 0.3 adopts a 0.2 install; every step is logged as a `warn` event:

- **Environment**: every `JIDOKA_*` variable is read as its `NAKHODA_*` name (the `NAKHODA_*` one wins when both are set) and removed from the environment, so agents never see it. Rename them at your convenience.
- **Data dir**: `~/.local/share/jidoka` (or `$XDG_DATA_HOME/jidoka`) is moved to `…/nakhoda` and replaced by a symlink to it; absolute paths stored in `state.json` are rewritten. If both dirs exist nothing is moved or merged. A pinned `--data` / `NAKHODA_DATA` dir keeps its path. Its control socket is now `nakhoda.sock`.
- **Config**: `~/.config/nakhoda/config.json` is read, else `~/.config/jidoka/config.json`.
- **tmux**: while the `jidoka` tmux server still has sessions, the daemon keeps using it so running agents stay attached, and keeps `<data dir>/bin/jidoka` linked for their Claude hooks. Once they have all ended, the next start moves to the `nakhoda` socket and removes that link. A pinned `NAKHODA_TMUX_SOCKET` always wins.
- **Checkpoints**: a workspace's `refs/jidoka/checkpoints/…` refs move to `refs/nakhoda/checkpoints/…` in one ref transaction the first time its checkpoints are used.
- **Worktrees**: existing `<repo>/.jidoka/worktrees/<slug>` worktrees on `jidoka/<slug>` branches keep working and are still cleaned up and listed; new ones use `.nakhoda/` and `nakhoda/<slug>`.
- **Webhooks**: signed deliveries carry both `X-Nakhoda-Signature` and the old `X-Jidoka-Signature` for now.
- **Andon bridge**: leftover `jidoka-*.json` lamp files are removed.
- **Desktop app**: the bundle id is now `dev.almang45.nakhoda`, so it installs as a new app; delete `Jidoka.app` (or the `jidoka` package) by hand.

## License

[MIT](LICENSE) © Alfonsus Manggala N Subiakto
