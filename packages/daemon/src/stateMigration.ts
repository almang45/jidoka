import type { CrewJob, CrewMember, ScheduledPrompt, Workspace } from "@nakhoda/shared";
import { errorMessage, logEvent } from "./log.js";

// A value Nakhoda no longer supports; kept as a plain string because the shared types no longer allow it.
const LEGACY_HERDR_BACKEND = "herdr";
// The removed herdr backend ran `hc attach` in sessions named `jdh-<address>` on Nakhoda's own tmux socket.
const LEGACY_HERDR_VIEWER_PREFIX = "jdh-";

export interface LegacyStateInput {
  workspaces: Workspace[];
  crew: CrewMember[];
  jobs: CrewJob[];
  schedules: ScheduledPrompt[];
}

export interface RemovedRecord {
  id: string;
  name: string;
}

export interface LegacyMigrationReport {
  removedHerdrWorkspaces: RemovedRecord[];
}

export function migrationChanged(report: LegacyMigrationReport): boolean {
  return report.removedHerdrWorkspaces.length > 0;
}

/**
 * Rewrites state persisted before Nakhoda went tmux-only, in place.
 * herdr terminals cannot be reattached, so their workspaces are dropped outright rather than left
 * half-working; every removal is logged with ids and names.
 */
export function migrateLegacyState(state: LegacyStateInput): LegacyMigrationReport {
  const removed: Workspace[] = [];
  state.workspaces = state.workspaces.filter((w) => {
    if ((w.backend as string) !== LEGACY_HERDR_BACKEND) return true;
    removed.push(w);
    return false;
  });

  const report: LegacyMigrationReport = {
    removedHerdrWorkspaces: removed.map((w) => ({ id: w.id, name: w.name })),
  };
  if (report.removedHerdrWorkspaces.length > 0) {
    logEvent("warn", "store", "legacy_herdr_workspaces_removed", {
      count: report.removedHerdrWorkspaces.length,
      workspaces: report.removedHerdrWorkspaces,
    });
  }
  return report;
}

/** The slice of TmuxBackend the viewer sweep needs. */
export interface TmuxSessionControl {
  listSessions(): Promise<Array<{ name: string }>>;
  killSession(sessionName: string): Promise<void>;
}

/**
 * Kills leftover herdr viewer sessions on the nakhoda tmux socket; returns the names it killed.
 * Matched by prefix on every start rather than from the one-shot migration report, so a sweep
 * interrupted by a crash is retried. Best-effort: failures are logged, never thrown.
 */
export async function killLegacyHerdrViewerSessions(
  tmux: TmuxSessionControl,
  workspaces: Workspace[]
): Promise<string[]> {
  try {
    // Never kill a session a current workspace points at, however it happens to be named.
    const inUse = new Set(workspaces.map((w) => w.externalRef).filter(Boolean));
    const stale = (await tmux.listSessions())
      .map((s) => s.name)
      .filter((name) => name.startsWith(LEGACY_HERDR_VIEWER_PREFIX) && !inUse.has(name));
    for (const name of stale) await tmux.killSession(name);
    if (stale.length > 0) {
      logEvent("warn", "store", "legacy_herdr_viewer_sessions_killed", { count: stale.length, sessions: stale });
    }
    return stale;
  } catch (err) {
    logEvent("warn", "store", "legacy_herdr_viewer_sweep_failed", { error: errorMessage(err) });
    return [];
  }
}
