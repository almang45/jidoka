# Mods: user-installed extensions

Status: proposal · Target: 0.4 (phase 1), 0.5 (phases 2–3)

## Problem

The ops bar and drawer hardcode every extra in `OpsManager`: account guard, infra chip, andon lamp,
background jobs (Claude only), bots, worktrees. Each new integration means a daemon change, a shared type,
a UI component and a release. Some of the ones people want are specific to their own setup and should never
be in this repository:

- agy (Antigravity) sessions listed next to Claude background jobs
- a CI panel (Jenkins, GitHub Actions, …) with build status and re-run
- an issue-tracker ticket: start an agent from a ticket key, show the ticket of the current branch
- a worktree board, a skills panel, custom status chips

Mods let a user add these without forking Nakhoda, and let Nakhoda move its own extras onto the same
mechanism.

## Goals and non-goals

Goals:

- A mod is a folder outside the repo: a manifest, plus a provider program in any language.
- Mods add data (chips, panels, per-workspace info) and actions (buttons, CLI commands, "open a workspace
  running X").
- No third-party code runs in the daemon process or the web view.
- Mods can be scoped to Spaces, so work mods only appear in the work space.
- A broken mod degrades to an error badge; it never takes the daemon or the UI down.

Non-goals (for now):

- A marketplace, remote installs or auto-update of mods.
- Mods shipping their own JavaScript or HTML UI.
- Sandboxing provider programs: they run as the user, with the same trust as a shell script the user installs.

## Concepts

| Term | Meaning |
|---|---|
| Mod | `~/.config/nakhoda/mods/<id>/` holding `mod.json` and its files |
| Provider | A command the daemon runs to fetch data; prints one JSON document to stdout |
| Widget | A built-in renderer a provider's output targets: `chip`, `list`, `table`, `kv`, `log` |
| Slot | Where a widget or action appears: `opsbar`, `drawer`, `workspace.header`, `workspace.menu`, `welcome` |
| Action | A named argv template with typed params, run on click or from the CLI |

## Manifest

```json
{
  "id": "agy-sessions",
  "name": "Antigravity sessions",
  "version": "1.0.0",
  "nakhodaApi": 1,
  "spaces": ["*"],
  "env": ["AGY_HOME"],
  "providers": [
    {
      "id": "sessions",
      "run": ["./sessions.sh"],
      "every": "15s",
      "timeout": "10s",
      "widget": "list",
      "slot": "drawer",
      "title": "agy sessions"
    }
  ],
  "actions": [
    {
      "id": "attach",
      "label": "Attach",
      "scope": "item",
      "kind": "open-workspace",
      "run": ["agy", "attach", "{item.id}"],
      "workspace": { "name": "agy {item.short}", "backend": "tmux" }
    },
    {
      "id": "stop",
      "label": "Stop",
      "scope": "item",
      "run": ["agy", "stop", "{item.id}"],
      "confirm": "Stop agy session {item.short}?"
    }
  ]
}
```

Rules:

- `run` is an argv array, resolved relative to the mod folder; it is never passed to a shell.
- `{…}` placeholders are filled only from typed values: `item.*` from the provider's own output,
  `workspace.*` (`id`, `name`, `cwd`, `branch`), `space.*` and declared `params`. Each placeholder is
  substituted as a whole argv element, so it cannot inject flags. A value starting with `-` is refused
  unless the param sets `allowDash`.
- `params` declare `type` (`string`, `enum`, `int`), plus `pattern`, `maxLength` and `required`. For
  example a ticket key: `{"key": {"type": "string", "pattern": "^[A-Z][A-Z0-9]+-\\d+$"}}`.
- `env` lists the variables passed through from the daemon's environment. Every other variable is dropped
  except `PATH`, `HOME`, `LANG` and the `NAKHODA_*` context below.
- `spaces` holds space names or `*`. A mod outside the current space is hidden and its pollers pause.
- `nakhodaApi` gates schema changes. A mod declaring an unknown version is listed as incompatible, not loaded.

Context passed to every run: `NAKHODA_MOD_DIR`, `NAKHODA_SOCKET` (so providers can call `nakhoda …`),
`NAKHODA_SPACE`, `NAKHODA_ACCOUNT`, and for workspace-scoped runs `NAKHODA_WORKSPACE` and `NAKHODA_CWD`. The
API token is never passed; the control socket is already restricted to the user.

## Widget output

Each provider prints one JSON object. It is validated against the widget's schema; anything else becomes a
provider error.

```json
{ "widget": "list", "items": [
  { "id": "7f3a", "short": "7f3a", "title": "refactor auth", "status": "running",
    "detail": "12m · account work", "tone": "info", "link": "https://ci.example.com/job/42" }
] }
```

- `chip`: `{ "text", "tone": "ok|info|warn|danger", "tooltip" }`, for the ops bar (for example "CI ✗ 2").
- `list` / `table`: rows with `id`, then columns or `title`/`detail`/`status`/`tone`, and an optional `link`.
- `kv`: key/value pairs, used for a workspace's ticket summary.
- `log`: plain text tail, capped.

Rendering: text is rendered as text, never HTML. Links must be `https:` (or `http:` to localhost) and open
through the OS opener after a hover preview. Item `id` values feed action placeholders and are length-capped.

## Daemon: `ModManager`

- Discovery: scan the mods directory at start and on `nakhoda mod reload`. Validate each manifest; record
  invalid mods with the reason.
- Trust on first use: a mod stays disabled until the user enables it. Enabling pins a SHA-256 of
  `mod.json` plus every file named by a `run[0]` inside the mod folder. If the hash changes, the mod is
  disabled again until it is re-approved, so a silently edited script does not run.
- Scheduling: each poller runs on its own interval with jitter, one run in flight per provider. Failures
  back off exponentially (capped at 10 minutes). Runs in hidden spaces and with no connected client
  pause. A manual refresh bypasses the backoff.
- Limits: timeout (default 10 s, max 60 s), stdout cap 256 KiB, stderr kept in a 16 KiB ring per provider,
  and at most 4 concurrent mod processes.
- State: the last good result and the last error per provider are kept in memory. `mods_updated` events
  stream them, and the snapshot carries `mods`. Enabled state and pinned hashes live in `state.json`
  (`mods: { [id]: { enabled, hash } }`).
- Actions: validate params, substitute placeholders, then run. `open-workspace` actions create a workspace
  through the normal `createWorkspace` path (space, account, worktree options apply) with `run` as its
  command.
- Logging: structured `component: "mods"` events `mod_loaded`, `mod_invalid`, `mod_run`
  (duration, exit code, bytes) and `mod_action`. Output and argv values are never logged.

API:

- REST: `GET /api/mods`, `POST /api/mods/:id/enable|disable|refresh`, `POST /api/mods/:id/actions/:action`.
- Socket: `mod.list`, `mod.enable`, `mod.disable`, `mod.refresh`, `mod.run`.
- CLI: `nakhoda mod list | enable <id> | disable <id> | run <id> <action> [--param k=v] | logs <id> | new <id>`.
  `new` scaffolds a manifest and a provider script.

## Web

- The ops bar renders `opsbar` chips after the built-in chips. The drawer gets one collapsible section per
  `drawer` provider.
- `workspace.header` actions appear next to Changes and Checkpoints; `workspace.menu` actions appear in the
  workspace right-click menu (the same menu as "Move to space").
- A Mods page under Settings lists each mod with its state (enabled, disabled, invalid, changed since
  approval), last run, last error and stderr tail, plus enable/disable and re-approve buttons.

## Examples (all live outside this repo)

| Mod | Provider | Actions |
|---|---|---|
| agy sessions | `agy` session list → `list` in the drawer, with the bg-jobs chip count | attach (open workspace), stop (confirm) |
| CI panel | CI REST API with a token from the user's keychain/env → `table` plus a red/green `chip` | open build, re-run (confirm) |
| Ticket | Tracker API for the branch's ticket key → `kv` in `workspace.header` | "Start from ticket": param `key`, opens a Claude workspace with the ticket as its first prompt |
| Worktree board | `git worktree list` across configured roots → `table` | open workspace in worktree, prune (confirm) |

Credentials stay with the mod (keychain, `pass`, a dotfile it owns). Nakhoda never stores them and the
manifest cannot embed them: `env` only names variables.

## Built-ins on the same path

Phase 3 moves the extras in `OpsManager` (bg-jobs, bots, worktrees, infra, account guard, andon) to
bundled mods. These are in-process TypeScript providers behind the same `Provider` interface and widget
schema, enabled by default and not hash-pinned. `OpsSnapshot` fields stay populated from them for one
minor release, then are deprecated.

## Failure modes

| Failure | Behaviour |
|---|---|
| Invalid manifest | Mod listed as invalid with the reason; the others load |
| Provider exits non-zero, times out or prints invalid JSON | Last good data kept and marked stale with an error badge; backoff |
| Provider hangs or floods output | Killed at the timeout or the byte cap; counts as a failure |
| Script edited after approval | Hash mismatch: the mod is disabled and the UI asks to re-approve |
| Mod spawns too much work | Global concurrency cap; per-provider single flight |
| Daemon start with a bad mod | Mods load after the HTTP server is up; a mod error is never fatal |
| Need everything off fast | `NAKHODA_SAFE_MODE=1` (or `nakhoda mod disable --all`) starts with all user mods disabled |

Rollback: disable the mod or delete its folder. Pinned state for a missing mod is pruned on load. The
built-in migration keeps the old snapshot fields until the bundled mods have shipped for a release.

## Phases

1. **0.4:** manifest v1, `ModManager` (discovery, TOFU hashes, polling, limits), the `chip`/`list`/`table`
   widgets in `opsbar`/`drawer`, item actions with confirm, the CLI, and the Mods settings page. The first
   real mod is agy sessions; it is kept as an example under `examples/mods/`.
2. **0.5:** `workspace.header`/`workspace.menu` slots, `open-workspace` actions, params with
   validation, space scoping, `kv`/`log` widgets, and `nakhoda mod new`.
3. **0.5+:** bundled mods for the current `OpsManager` extras, deprecating the fixed `OpsSnapshot` fields.
   Event hooks (`on: ["workspace.status", "job.done"]`) let mods react, for example an andon bridge.

## Open questions

- Should event hooks (phase 3) be fire-and-forget commands, or long-lived providers reading NDJSON on stdin?
- Is per-file hash pinning enough, or should we pin the whole mod folder (slower, but it catches helper scripts)?
- Should mods be able to contribute a status rule for engines without hooks (screen-scrape patterns)?
