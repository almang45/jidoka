import type { CrewJob, CrewMember, ScheduledPrompt, Workspace } from "@jidoka/shared";
import { logEvent } from "./log.js";

// Values Jidoka no longer supports; kept as plain strings because the shared types no longer allow them.
const LEGACY_HERDR_BACKEND = "herdr";
const LEGACY_HERMES_ENGINE = "hermes";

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
  removedHermesWorkspaces: RemovedRecord[];
  removedHermesCrew: RemovedRecord[];
  removedHermesJobs: RemovedRecord[];
  removedHermesSchedules: RemovedRecord[];
  /** Crew memory files are user-authored notes, so they stay on disk for manual recovery. */
  keptMemoryFiles: string[];
}

export function migrationChanged(report: LegacyMigrationReport): boolean {
  return (
    report.removedHerdrWorkspaces.length > 0 ||
    report.removedHermesWorkspaces.length > 0 ||
    report.removedHermesCrew.length > 0 ||
    report.removedHermesJobs.length > 0 ||
    report.removedHermesSchedules.length > 0
  );
}

/** Returns the items to keep and appends the dropped ones to `removed`. */
function partition<T>(items: T[], drop: (item: T) => boolean, removed: T[]): T[] {
  return items.filter((item) => {
    if (!drop(item)) return true;
    removed.push(item);
    return false;
  });
}

/**
 * Rewrites state persisted before Jidoka went tmux-only, in place.
 * herdr terminals cannot be reattached and the Hermes engine no longer exists, so their records
 * are dropped outright rather than left half-working; every removal is logged with ids and names.
 */
export function migrateLegacyState(state: LegacyStateInput): LegacyMigrationReport {
  const isHermes = (engine: string): boolean => engine === LEGACY_HERMES_ENGINE;

  const herdrWorkspaces: Workspace[] = [];
  state.workspaces = partition(state.workspaces, (w) => (w.backend as string) === LEGACY_HERDR_BACKEND, herdrWorkspaces);
  const hermesWorkspaces: Workspace[] = [];
  state.workspaces = partition(state.workspaces, (w) => isHermes(w.engine), hermesWorkspaces);
  const hermesCrew: CrewMember[] = [];
  state.crew = partition(state.crew, (c) => isHermes(c.engine), hermesCrew);
  const removedCrewIds = new Set(hermesCrew.map((c) => c.id));
  const hermesJobs: CrewJob[] = [];
  state.jobs = partition(state.jobs, (j) => removedCrewIds.has(j.crewId), hermesJobs);
  const hermesSchedules: ScheduledPrompt[] = [];
  state.schedules = partition(state.schedules, (s) => isHermes(s.engine), hermesSchedules);

  const named = (r: { id: string; name: string }): RemovedRecord => ({ id: r.id, name: r.name });
  const report: LegacyMigrationReport = {
    removedHerdrWorkspaces: herdrWorkspaces.map(named),
    removedHermesWorkspaces: hermesWorkspaces.map(named),
    removedHermesCrew: hermesCrew.map(named),
    removedHermesJobs: hermesJobs.map((j) => ({ id: j.id, name: j.title })),
    removedHermesSchedules: hermesSchedules.map(named),
    keptMemoryFiles: hermesCrew.map((c) => c.memoryPath).filter(Boolean),
  };

  if (report.removedHerdrWorkspaces.length > 0) {
    logEvent("warn", "store", "legacy_herdr_workspaces_removed", {
      count: report.removedHerdrWorkspaces.length,
      workspaces: report.removedHerdrWorkspaces,
    });
  }
  const hermesRemoved =
    report.removedHermesWorkspaces.length +
    report.removedHermesCrew.length +
    report.removedHermesJobs.length +
    report.removedHermesSchedules.length;
  if (hermesRemoved > 0) {
    logEvent("warn", "store", "legacy_hermes_records_removed", {
      count: hermesRemoved,
      workspaces: report.removedHermesWorkspaces,
      crew: report.removedHermesCrew,
      jobs: report.removedHermesJobs,
      schedules: report.removedHermesSchedules,
      memoryFilesLeftInPlace: report.keptMemoryFiles,
    });
  }
  return report;
}
