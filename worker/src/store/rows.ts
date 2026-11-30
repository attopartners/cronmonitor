// Mapping between D1 rows (snake_case) and domain objects (camelCase).
import type { Attempt, Check, Incident, Reporter, SourceRow } from "../domain/types";

type Kind = "plain" | "bool" | "json";
type ColumnMap<T> = readonly (readonly [keyof T & string, string, Kind?])[];

export const CHECK_COLUMNS: ColumnMap<Check> = [
  ["key", "key"], ["cluster", "cluster"], ["namespace", "namespace"], ["source", "source"], ["jobKey", "job_key"],
  ["scheduleKind", "schedule_kind"], ["schedule", "schedule"], ["timeZone", "time_zone"], ["scheduleLabel", "schedule_label"],
  ["jobClass", "job_class"], ["intervalSeconds", "interval_seconds"], ["sourceMaxRuntimeSeconds", "source_max_runtime_seconds"],
  ["gemGraceSeconds", "gem_grace_seconds"], ["gemMaxRuntimeSeconds", "gem_max_runtime_seconds"],
  ["sourcePaused", "source_paused", "bool"], ["sourceNextDueAt", "source_next_due_at"], ["sourceInfo", "source_info", "json"],
  ["lastScheduledAt", "last_scheduled_at"], ["lastBootSyncAt", "last_boot_sync_at"], ["missingSince", "missing_since"],
  ["pausedUntil", "paused_until"], ["graceOverrideSeconds", "grace_override_seconds"], ["runtimeOverrideSeconds", "runtime_override_seconds"],
  ["nextDueAt", "next_due_at"], ["evalFrom", "eval_from"], ["lastStartAt", "last_start_at"], ["lastSuccessAt", "last_success_at"],
  ["latestAttemptId", "latest_attempt_id"], ["latestStartedAt", "latest_started_at"], ["latestOutcome", "latest_outcome"],
  ["lastError", "last_error"], ["version", "version"], ["lastTransition", "last_transition"], ["firstSeenAt", "first_seen_at"],
  ["lastSyncedAt", "last_synced_at"], ["retiredAt", "retired_at"],
];

export const ATTEMPT_COLUMNS: ColumnMap<Attempt> = [
  ["checkKey", "check_key"], ["attemptId", "attempt_id"], ["jid", "jid"], ["occurrence", "occurrence"],
  ["startedAt", "started_at"], ["finishedAt", "finished_at"], ["outcome", "outcome"], ["final", "final", "bool"], ["error", "error"],
];

export const INCIDENT_COLUMNS: ColumnMap<Incident> = [
  ["id", "id"], ["checkKey", "check_key"], ["cluster", "cluster"], ["namespace", "namespace"], ["scope", "scope"],
  ["kind", "kind"], ["subject", "subject"], ["incidentKey", "incident_key"], ["openedAt", "opened_at"],
  ["alertSentAt", "alert_sent_at"], ["lastReminderAt", "last_reminder_at"], ["closedAt", "closed_at"],
  ["closeReason", "close_reason"], ["detail", "detail", "json"], ["version", "version"],
];

export const SOURCE_COLUMNS: ColumnMap<SourceRow> = [
  ["cluster", "cluster"], ["namespace", "namespace"], ["source", "source"], ["version", "version"],
  ["lastSyncAt", "last_sync_at"], ["lastRevision", "last_revision"], ["lastHostname", "last_hostname"],
];

export const REPORTER_COLUMNS: ColumnMap<Reporter> = [
  ["cluster", "cluster"], ["version", "version"], ["lastReportAt", "last_report_at"],
  ["staleSince", "stale_since"], ["lastCounts", "last_counts", "json"],
  ["lastSkipped", "last_skipped", "json"],
];

export function fromRow<T>(cols: ColumnMap<T>, row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [field, column, kind] of cols) {
    const v = row[column] ?? null;
    if (kind === "bool") out[field] = v === null ? null : v === 1 || v === true;
    else if (kind === "json") out[field] = v === null ? null : JSON.parse(v as string);
    else out[field] = v;
  }
  return out as T;
}

export function toValues<T>(cols: ColumnMap<T>, obj: T): unknown[] {
  return cols.map(([field, , kind]) => {
    const v = (obj as Record<string, unknown>)[field] ?? null;
    if (kind === "bool") return v === null ? null : v ? 1 : 0;
    if (kind === "json") return v === null ? null : JSON.stringify(v);
    return v;
  });
}

export const columnNames = <T>(cols: ColumnMap<T>) => cols.map(([, c]) => c);
