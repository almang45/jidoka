<p align="center">
  <img src="assets/logo.png" width="120" alt="Jidoka">
</p>

<h1 align="center">Jidoka</h1>

<p align="center">
  <strong>Unified AI Agent Factory Harness</strong> — automation with a human touch.<br/>
  Combining <strong>Claude CLI</strong>, <strong>Antigravity CLI</strong>, <strong>Hermes Agent</strong>, <strong>Herdr Core (<code>hc</code>)</strong>, <strong>Tmux</strong>, and <strong>Cmux</strong> in one daemon, Web/PWA UI, and inter-agent CLI.
</p>

---

Inspired by [`havban/awak`](https://github.com/havban/awak) and the Japanese lean manufacturing principle of *Jidoka* (stopping the line and lighting the andon when human judgment is needed).

## Features

- **Multi-Engine Agent Launcher**: Run **Claude CLI** (including auto-discovered multi-account `~/.claude-*` profiles), **Antigravity CLI (`agy`)**, **Hermes Agent (`hermes`)**, or raw shells. Strips `ANTHROPIC_API_KEY` by default so Claude stays on your plan unless `JIDOKA_USE_API_KEY=1`.
- **Multi-Backend Multiplexer**:
  - **Tmux** (`tmux -L jidoka`) persistent sessions & horizontal/vertical splits, streamed to `xterm.js` through a tmux control-mode client (`tmux -C`). Sessions survive page reloads and daemon restarts.
  - **Herdr Core (`hc`)** live terminal discovery & attachment (`hc attach` runs inside a jidoka tmux session).
  - **Structured Chat Stream** (`claude -p --output-format stream-json --verbose` with `--resume`, tool call accordions, token & cost tracking).
- **Cmux-Style Workspace UI**: Vertical sidebar with live status dots (`working`, `blocked`, `done`, `idle`, `error`), orange notification rings, unread counters, side-by-side Split View, and keyboard shortcuts (`Alt+U` jump to urgent, `Alt+↑/↓` navigate).
- **Crew Mode & Kanban Board**: Hire specialized AI crew members with persistent Markdown memory, dispatch sub-agent jobs, and Approve or Send Back with feedback.
- **Hermes-Style Cron & Skills**: 5-field cron scheduled prompts plus unified discovery of installed skills (`~/.config/skillshare/skills`, `~/.agents/skills`, `~/.gemini/config/skills`).
- **Built-In Factory Floor Ops**:
  - **Andon Bridge**: Atomically mirrors live agent status to `~/.cache/claude-andon/sessions/jidoka-*.json` and drives the top-bar lamp.
  - **Account Guard**: Tracks 5h / 7d usage limits across auto-discovered `~/.claude-*` profiles via `session-migrate` state files.
  - **Infra Chip**: Live `kubectl` context/namespace + `gcloud` project indicator that flashes **red** on prod (`prod`/`prd`/`production`, excluding `nonprod`/`preprod`), with one-click switcher.
  - **Ops Drawer**: Git `.claude/worktrees` board, Claude background jobs, and bots (`launchd` jobs on macOS, systemd user units on Linux).
- **Inter-Agent Control Socket & CLI**: Unix domain socket (mode `0600`, see [Data & socket paths](#data--socket-paths)) so every agent can spawn, message, read, and coordinate sibling agents.

## Quick Start

Requirements: **macOS or Linux** (Windows is not supported), Node.js >= 20, and **tmux >= 3.2** on `PATH` (every terminal workspace is a tmux session).

```bash
pnpm install
pnpm build
pnpm start
```

The daemon prints a one-time login URL (Jupyter-style). Open it to authenticate the Web UI:

```text
   JIDOKA_LOGIN_URL=http://127.0.0.1:3210/?token=<hex>
```

Lost it? Run `node packages/cli/dist/index.js login-url` on the daemon host. You can also bind to a
Tailscale address with `--bind 100.x.y.z:3210`; every API and terminal request still requires the token.

## Native Desktop Apps (macOS, Linux — Tauri v2)

Jidoka includes a **Tauri v2** desktop shell (`src-tauri/`) that bundles the compiled daemon as a sidecar, adds a native system tray, OS notifications, and GitHub Releases auto-updating (`latest.json`):

- **Automated Multi-OS Releases**: Push a version tag (`git tag v0.1.0 && git push origin v0.1.0`) or trigger **Actions → Release Multi-OS Desktop Apps (Tauri v2)** to build:
  - **macOS**: `.dmg` & `.app` (Apple Silicon)
  - **Linux**: `.AppImage` & `.deb`
- **Local Desktop Dev** (requires Rust + Bun + Tauri CLI):
  ```bash
  pnpm build
  bun build --compile packages/daemon/dist/index.js --outfile src-tauri/binaries/jidoka-daemon-$(rustc -vV | awk '/host:/{print $2}')
  pnpm tauri:dev
  ```

## Inter-Agent CLI

```bash
node packages/cli/dist/index.js list
node packages/cli/dist/index.js new --name reviewer --engine claude --backend tmux --cwd ~/repo
node packages/cli/dist/index.js send reviewer --wait "Review the diff in src/"
node packages/cli/dist/index.js read reviewer --screen
node packages/cli/dist/index.js notify "Build & tests passed"
node packages/cli/dist/index.js job add "Fix auth bug" "Check token refresh" --crew crew-concierge
node packages/cli/dist/index.js ops
```

## Configuration

Optional `~/.config/jidoka/config.json`:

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
| Data dir (state, token, memory) | `~/.local/share/jidoka` | `$XDG_DATA_HOME/jidoka` (default `~/.local/share/jidoka`) |
| Control socket | `<data dir>/jidoka.sock` | `$XDG_RUNTIME_DIR/jidoka/jidoka.sock` (dir mode `0700`) when set, else `<data dir>/jidoka.sock` |

`JIDOKA_DATA` (or `--data`) overrides the data dir and keeps the socket inside it, so isolated
instances never share a socket. The CLI resolves the socket the same way, after `JIDOKA_SOCKET`
(which the daemon sets for every agent it spawns).

### Terminals (tmux control mode)

Every terminal workspace is a tmux session on the `JIDOKA_TMUX_SOCKET` server (default `jidoka`).
Each browser terminal attaches a `tmux -C` control client over plain pipes — no PTY helper, no native
addon. On connect the daemon replays the pane with `capture-pane` (last 1000 lines plus cursor and
terminal modes), then streams `%output`; keystrokes go in as `send-keys -H` byte batches and resizes
as `refresh-client -C`. Closing the tab or stopping the daemon only detaches the control client.

Limitations: only the active pane of the active window is rendered (splits work; the view follows the
focused pane), and tmux copy mode is not drawn in the browser — use xterm's own scrollback.

### Security

The daemon can spawn shells and agents, so the HTTP/WebSocket surface is locked down:

- **Bearer token** on every `/api/*` route (`Authorization: Bearer <token>`) except `GET /api/health`,
  which only returns `{"ok":true}`. WebSockets (`/ws/events`, `/ws/terminal/:id`) carry the token in
  `Sec-WebSocket-Protocol: jidoka.v1, token.<token>` so it never lands in URLs or access logs.
- The token lives in `$JIDOKA_DATA/token` (mode `0600`) and is generated on first start.
  `JIDOKA_TOKEN` overrides it (32-256 chars of `[A-Za-z0-9._~-]`; the daemon refuses weaker values).
- The Web UI reads `?token=` from the login URL once, keeps it in `sessionStorage` (cleared when the
  tab closes), and strips it from the address bar. A `401` shows an "Unauthorized" screen.
- **Origin allowlist** for CORS and WebSocket upgrades (no wildcard): the daemon's own origins, the
  Vite dev server (`http://127.0.0.1:5173`, `http://localhost:5173`) and Tauri
  (`tauri://localhost`). Add more with
  `JIDOKA_ALLOWED_ORIGINS=https://jidoka.example.ts.net,http://myhost:3210`.
- Binding a non-loopback address logs a `non_loopback_bind` warning. Auth rejections are logged to
  stderr as JSON lines (`event: "auth_rejected"`, reason, path, origin — never the token).
- The CLI uses the `0600` Unix control socket, which is its trust boundary; it needs no token.

See [AGENTS.md](AGENTS.md) for architecture details and agent development conventions.
