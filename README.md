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
  - **Tmux** (`tmux -L jidoka`) persistent sessions & horizontal/vertical splits rendered interactively in the browser via `xterm.js`.
  - **Herdr Core (`hc`)** live terminal discovery & attachment.
  - **Structured Chat Stream** (`claude -p --output-format stream-json --verbose` with `--resume`, tool call accordions, token & cost tracking).
- **Cmux-Style Workspace UI**: Vertical sidebar with live status dots (`working`, `blocked`, `done`, `idle`, `error`), orange notification rings, unread counters, side-by-side Split View, and keyboard shortcuts (`Alt+U` jump to urgent, `Alt+↑/↓` navigate).
- **Crew Mode & Kanban Board**: Hire specialized AI crew members with persistent Markdown memory, dispatch sub-agent jobs, and Approve or Send Back with feedback.
- **Hermes-Style Cron & Skills**: 5-field cron scheduled prompts plus unified discovery of installed skills (`~/.config/skillshare/skills`, `~/.agents/skills`, `~/.gemini/config/skills`).
- **Built-In Factory Floor Ops**:
  - **Andon Bridge**: Atomically mirrors live agent status to `~/.cache/claude-andon/sessions/jidoka-*.json` and drives the top-bar lamp.
  - **Account Guard**: Tracks 5h / 7d usage limits across auto-discovered `~/.claude-*` profiles via `session-migrate` state files.
  - **Infra Chip**: Live `kubectl` context/namespace + `gcloud` project indicator that flashes **red** on prod (`prod`/`prd`/`production`, excluding `nonprod`/`preprod`), with one-click switcher.
  - **Ops Drawer**: Git `.claude/worktrees` board, Claude background jobs, and macOS `launchd` bots.
- **Inter-Agent Control Socket & CLI**: Unix domain socket (`~/.local/share/jidoka/jidoka.sock`, mode `0600`) so every agent can spawn, message, read, and coordinate sibling agents.

## Quick Start

```bash
pnpm install
pnpm build
pnpm start
```

Open **http://127.0.0.1:3210** (or bind to your Tailscale address with `--bind 100.x.y.z:3210`).

## Native Desktop Apps (macOS, Windows, Linux — Tauri v2)

Jidoka includes a **Tauri v2** desktop shell (`src-tauri/`) that bundles the compiled daemon as a sidecar, adds a native system tray, OS notifications, and GitHub Releases auto-updating (`latest.json`):

- **Automated Multi-OS Releases**: Push a version tag (`git tag v0.1.0 && git push origin v0.1.0`) or trigger **Actions → Release Multi-OS Desktop Apps (Tauri v2)** to build:
  - **macOS**: `.dmg` & `.app` (Apple Silicon)
  - **Windows**: `.msi` & `.exe` (NSIS)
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

See [AGENTS.md](AGENTS.md) for architecture details and agent development conventions.
