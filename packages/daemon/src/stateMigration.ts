import type { CrewMember, ScheduledPrompt, Workspace } from "@jidoka/shared";
import { logEvent } from "./log.js";

// Values Jidoka no longer supports; kept as plain strings because the shared types no longer allow them.
const LEGACY_HERDR_BACKEND = "herdr";
const LEGACY_HERMES_ENGINE = "hermes";

export interface LegacyStateInput {
  workspaces: Workspace[];
  crew: CrewMember[];
  schedules: ScheduledPrompt[];
}

export interface LegacyMigrationReport {
  removedHerdrWorkspaces: { id: string; name: string }[];
  convertedWorkspaces: string[];
  disabledCrew: string[];
  disabledSchedules: string[];
}

export function migrationChanged(report: LegacyMigrationReport): boolean {
  return (
    report.removedHerdrWorkspaces.length > 0 ||
    report.convertedWorkspaces.length > 0 ||
    report.disabledCrew.length > 0 ||
    report.disabledSchedules.length > 0
  );
}

/**
 * Rewrites state persisted before Jidoka went tmux-only, in place.
 * herdr terminals lived outside Jidoka and cannot be reattached, so their workspaces are dropped;
 * Hermes records are kept (user data) but moved to the shell engine, and crew/schedules are
 * disabled so nothing runs a different engine than the user configured without them noticing.
 */
export function migrateLegacyState(state: LegacyStateInput): LegacyMigrationReport {
  const report: LegacyMigrationReport = {
    removedHerdrWorkspaces: [],
    convertedWorkspaces: [],
    disabledCrew: [],
    disabledSchedules: [],
  };

  state.workspaces = state.workspaces.filter((w) => {
    if ((w.backend as string) !== LEGACY_HERDR_BACKEND) return true;
    report.removedHerdrWorkspaces.push({ id: w.id, name: w.name });
    return false;
  });

  for (const w of state.workspaces) {
    if ((w.engine as string) !== LEGACY_HERMES_ENGINE) continue;
    w.engine = "shell";
    w.activity = "Engine migrated from hermes to shell";
    report.convertedWorkspaces.push(w.id);
  }

  for (const c of state.crew) {
    if ((c.engine as string) !== LEGACY_HERMES_ENGINE) continue;
    c.engine = "shell";
    c.archived = true;
    report.disabledCrew.push(c.id);
  }

  for (const s of state.schedules) {
    if ((s.engine as string) !== LEGACY_HERMES_ENGINE) continue;
    s.engine = "shell";
    s.enabled = false;
    report.disabledSchedules.push(s.id);
  }

  if (report.removedHerdrWorkspaces.length > 0) {
    logEvent("warn", "store", "legacy_herdr_workspaces_removed", {
      count: report.removedHerdrWorkspaces.length,
      workspaces: report.removedHerdrWorkspaces,
    });
  }
  if (report.convertedWorkspaces.length > 0 || report.disabledCrew.length > 0 || report.disabledSchedules.length > 0) {
    logEvent("warn", "store", "legacy_hermes_engine_migrated", {
      convertedWorkspaces: report.convertedWorkspaces,
      disabledCrew: report.disabledCrew,
      disabledSchedules: report.disabledSchedules,
      action: "engine set to shell; crew archived and schedules disabled until reviewed",
    });
  }
  return report;
}
