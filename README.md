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

## Native Desktop Apps (macOS + Linux — Tauri v2)

Jidoka includes a **Tauri v2** desktop shell (`src-tauri/`) that bundles the compiled daemon as a sidecar, adds a native system tray, OS notifications, and signed auto-updates from GitHub Releases (`latest.json`).

Desktop releases cover:

- **macOS 12+**: universal `.dmg` / `.app` (Apple Silicon + Intel).
- **Linux x86_64 and aarch64**: `.AppImage` and `.deb`. These are built in CI but **not yet smoke-tested on real hardware**.

Windows is not supported: terminals and agent sessions run on tmux (>= 3.2, control mode), which Windows lacks, and there is no ConPTY path.

**Linux install notes**

- `.deb`: `sudo apt install ./Jidoka_<version>_amd64.deb` (or `_arm64.deb`). It declares `tmux (>= 3.2)` as a dependency, so apt pulls it in.
- `.AppImage`: `chmod +x Jidoka_<version>_*.AppImage && ./Jidoka_<version>_*.AppImage`. It needs FUSE 2: install `libfuse2t64` on Ubuntu 24.04+ (`libfuse2` on older releases), or run it with `--appimage-extract-and-run`. Install `tmux` 3.2 or newer yourself (`tmux -V`), because the AppImage cannot pull in system packages. In-app updates apply to the AppImage.
- Both need the WebKitGTK 4.1 runtime (`libwebkit2gtk-4.1-0`), which ships with current GNOME/KDE desktops.

### Release configuration

| Name | Kind | Required | Purpose |
| --- | --- | --- | --- |
| `TAURI_UPDATER_PUBKEY` | Actions **variable** | Yes | Updater public key (contents of the `.pub` file), injected into `plugins.updater.pubkey` at build time |
| `TAURI_SIGNING_PRIVATE_KEY` | Actions **secret** | Yes | Updater private key used to sign the update bundle |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Actions secret | If the key has a password | Password for the private key |
| `APPLE_CERTIFICATE` | Actions secret | No | Base64 of the Developer ID Application `.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | Actions secret | With `APPLE_CERTIFICATE` | `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | Actions secret | No | e.g. `Developer ID Application: <Name> (<TEAMID>)` |
| `APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID` | Actions secrets | No (all three together) | Notarization (Apple ID, app-specific password, team ID) |

The release workflow fails fast if the updater variable or secret is missing. Apple signing is optional: **unsigned or un-notarized builds are blocked by Gatekeeper** on first launch (right-click → Open, or `xattr -dr com.apple.quarantine /Applications/Jidoka.app`).

Generate the updater key pair once and keep the private key out of the repo:

```bash
pnpm dlx @tauri-apps/cli@2.13.0 signer generate -w ~/.tauri/jidoka.key
# (equivalent to `pnpm tauri signer generate -w ~/.tauri/jidoka.key` once @tauri-apps/cli is a devDependency)
gh variable set TAURI_UPDATER_PUBKEY < ~/.tauri/jidoka.key.pub
gh secret set TAURI_SIGNING_PRIVATE_KEY < ~/.tauri/jidoka.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD   # only if you set a password
```

Losing the private key means existing installs can no longer auto-update; back it up in your password manager.

### Cutting a release

1. Bump `version` in `src-tauri/tauri.conf.json` (and `src-tauri/Cargo.toml`) and merge to `main`.
2. Tag and push: `git tag v0.2.0 && git push origin v0.2.0` (the tag must equal `v` + the app version), or run **Actions → Release Desktop Apps (macOS + Linux, Tauri v2)** manually.
3. The workflow creates **one draft** release. Each build job (macOS universal, Linux x86_64, Linux aarch64) uploads its bundles and `.sig` updater signatures to it. A final job then builds `latest.json` once from those signatures. It requires `darwin-aarch64`, `darwin-x86_64`, `linux-x86_64` and `linux-aarch64`, plus `linux-*-deb` entries when the `.deb` signatures exist, and fails if any required platform is missing. If it fails, re-run the failed build job, then the assemble job.
4. Review the draft and publish it. Installed apps only see the update once the release is published.

### Local desktop dev

Requires Rust, Bun and the Tauri CLI (on Linux, also the WebKitGTK 4.1 / appindicator dev packages listed in `.github/workflows/release.yml`). The committed config has an empty updater `pubkey`, so local builds start fine but update checks fail verification by design.

```bash
pnpm build
bun build --compile packages/daemon/dist/index.js --outfile src-tauri/binaries/jidoka-daemon-$(rustc -vV | awk '/host:/{print $2}')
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

## License

[MIT](LICENSE) © Alfonsus Manggala N Subiakto
