# AGENTS.md — Jidoka Agent Harness

This file documents the architecture, build commands, conventions, and inter-agent CLI for AI coding agents working on or running inside **Jidoka**.

## Overview

**Jidoka** (*automation with a human touch*) is a unified AI agent factory harness inspired by [`havban/awak`](https://github.com/havban/awak), combining:

- **Claude CLI** (`claude` and multi-profile `claude:<profile>` via `CLAUDE_CONFIG_DIR`)
- **Antigravity CLI** (`agy`)
- **Hermes Agent** (`hermes` + cron scheduled prompts + persistent memory + skills index)
- **Herdr Core (`hc`)** (live terminal discovery & attachment)
- **Tmux** (`tmux -L jidoka` persistent sessions & split panes)
- **Cmux-style UI** (vertical status sidebar, orange notification rings, side-by-side split view, interactive `xterm.js` over WebSocket PTY)
- **Ops Telemetry** (Account Guard 5h/7d usage, Infra Chip for `kubectl`/`gcloud` with prod guard, Andon Bridge to `~/.cache/claude-andon/sessions/`, Worktree Board, Background Jobs, Launchd Bots)

## Repository Structure

```
jidoka/
├── assets/logo.png              # 512x512 app icon / logo
├── .github/workflows/           # CI (build/typecheck) & Tauri v2 multi-OS release matrix
├── src-tauri/                   # Tauri v2 native desktop shell (macOS, Windows, Linux) + tray + updater
├── packages/
│   ├── shared/                  # @jidoka/shared — TypeScript protocol & domain types
│   ├── daemon/                  # @jidoka/daemon — HTTP/WS server, Unix control socket, runtimes, ops, crew, scheduler
│   │   └── src/
│   │       ├── runtime/         # engines.ts, tmux.ts, herdr.ts, ptyBridge.ts, chatRunner.ts
│   │       ├── ops/             # index.ts (Account Guard, Infra, Andon, Worktrees, BgJobs, Bots), skills.ts
│   │       ├── harness.ts       # Core state machine & event emitter
│   │       ├── scheduler.ts     # 5-field cron prompt scheduler
│   │       ├── server.ts        # REST API, static web app, /ws/events, /ws/terminal/:id, Unix socket
│   │       └── store.ts         # Persistent JSON state & memory files (~/.local/share/jidoka)
│   ├── cli/                     # @jidoka/cli — `jidoka` CLI client talking over ~/.local/share/jidoka/jidoka.sock
│   └── web/                     # @jidoka/web — React 19 + Vite + Tailwind v4 + xterm.js PWA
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

## Inter-Agent CLI (`jidoka`)

Every agent launched by Jidoka receives `JIDOKA_SOCKET`, `JIDOKA_WORKSPACE`, and `JIDOKA_URL` in its environment so it can coordinate with sibling workspaces:

```bash
jidoka list
jidoka new --name reviewer --engine claude --backend tmux --cwd /path/to/repo
jidoka send reviewer --wait "Review the diff in src/"
jidoka read reviewer --screen
jidoka interrupt reviewer
jidoka notify "Build and tests passed"
jidoka crew
jidoka job add "Fix auth bug" "Verify token refresh flow" --crew crew-concierge
jidoka ops
```

## Configuration & Privacy Rules

- **Keep the repository company-agnostic**: never commit real internal company names, personal usernames, private repo URLs, ticket keys, tokens, or credentials in code, tests, or docs. Use generic placeholders (`acme`, `example.com`, `PROJ-123`).
- **Local configuration** lives outside the repo in `~/.config/jidoka/config.json` or environment variables:
  - `JIDOKA_DATA`: state/socket directory (default `~/.local/share/jidoka`)
  - `JIDOKA_ACCOUNTS`: comma-separated Claude profile names (default: auto-discovers `~/.claude-*`)
  - `JIDOKA_WORKTREE_ROOTS`: colon-separated directories to scan for `.claude/worktrees`
  - `JIDOKA_BOT_PREFIXES`: comma-separated launchd label prefixes
  - `JIDOKA_TMUX_SOCKET`: dedicated tmux socket name (default `jidoka`)
  - `JIDOKA_USE_API_KEY=1`: opt-in to keep `ANTHROPIC_API_KEY` in spawned Claude processes (stripped by default to prevent accidental API billing)
- **Zero native C++ addons**: `ptyBridge.ts` uses an inline Python 3 `pty.fork` + `termios` bridge so `jidoka` runs across modern Node.js versions (including Node 24/26+) without `node-gyp` compilation.
