import type { Iso } from "./time";

export type ScheduleKind = "cron" | "interval" | "manual";
export type Source = "sidekiq_cron" | "sidekiq_scheduler" | "solid_queue" | "k8s";
export const SOURCES: readonly Source[] = ["sidekiq_cron", "sidekiq_scheduler", "solid_queue", "k8s"];

export type Outcome = "running" | "success" | "failure" | "abandoned" | "unknown";
export type IncidentKind =
  | "late"
  | "stuck"
  | "failing"
  | "unknown_outcome"
  | "schedule_removed"
  | "reporter_quiet";
export type CloseReason = "recovered" | "finished" | "retired" | "dismissed";
export type AlertKind = "open" | "reminder" | "recovery";

/** Extra facts a source reports that only the dashboard shows. */
export interface SourceInfo {
  warnings?: string[];
  lastSuccessfulTime?: Iso | null;
  /** The gem's scheduler is outside its tested range ("sidekiq-cron 1.13.0"): runs aren't reported, only the schedule. */
  unsupported?: string;
}

/** One row of `checks` (spec §5). */
export interface Check {
  key: string;
  cluster: string;
  namespace: string;
  source: Source;
  jobKey: string;
  /** null: 'unregistered', created by a ping before any sync. Never evaluated. */
  scheduleKind: ScheduleKind | null;
  schedule: string | null;
  timeZone: string;
  scheduleLabel: string | null;
  jobClass: string | null;
  intervalSeconds: number | null;
  sourceMaxRuntimeSeconds: number | null;
  gemGraceSeconds: number | null;
  gemMaxRuntimeSeconds: number | null;
  sourcePaused: boolean;
  sourceNextDueAt: Iso | null;
  sourceInfo: SourceInfo | null;
  lastScheduledAt: Iso | null;
  lastBootSyncAt: Iso | null;
  missingSince: Iso | null;
  pausedUntil: Iso | "forever" | null;
  graceOverrideSeconds: number | null;
  runtimeOverrideSeconds: number | null;
  nextDueAt: Iso | null;
  evalFrom: Iso | null;
  lastStartAt: Iso | null;
  lastSuccessAt: Iso | null;
  latestAttemptId: string | null;
  latestStartedAt: Iso | null;
  latestOutcome: Outcome | null;
  lastError: string | null;
  version: number;
  lastTransition: string | null;
  firstSeenAt: Iso;
  lastSyncedAt: Iso | null;
  retiredAt: Iso | null;
}

/** One row of `attempts`. */
export interface Attempt {
  checkKey: string;
  attemptId: string;
  jid: string | null;
  /** The occurrence served; `startedAt` stands in when the sender didn't know it. */
  occurrence: Iso | null;
  startedAt: Iso | null;
  finishedAt: Iso | null;
  outcome: Outcome;
  final: boolean | null;
  error: string | null;
}

/** One row of `incidents`. */
export interface Incident {
  id: string;
  checkKey: string | null;
  cluster: string;
  namespace: string | null;
  scope: string;
  kind: IncidentKind;
  subject: string;
  incidentKey: string;
  openedAt: Iso;
  alertSentAt: Iso | null;
  lastReminderAt: Iso | null;
  closedAt: Iso | null;
  closeReason: CloseReason | null;
  detail: Record<string, unknown> | null;
  version: number;
}

/** One row of `sources`: the fence for a whole (cluster, namespace, source). */
export interface SourceRow {
  cluster: string;
  namespace: string;
  source: Source;
  version: number;
  lastSyncAt: Iso | null;
  lastRevision: string | null;
  lastHostname: string | null;
}

/** One row of `reporters`: per-cluster k8s reporter health. */
export interface Reporter {
  cluster: string;
  version: number;
  lastReportAt: Iso | null;
  staleSince: Iso | null;
  lastCounts: Record<string, number> | null;
  /** Jobs the latest report skipped as malformed (shown on /health). */
  lastSkipped?: SkippedJob[] | null;
}

/** A Job a report carried that failed validation: skipped, not fatal to the report. */
export interface SkippedJob {
  namespace: string | null;
  name: string | null;
  path: string;
  error: string;
}

export const incidentKey = (scope: string, kind: IncidentKind, subject: string): string =>
  `${scope}|${kind}|${subject}`;

export const checkKey = (cluster: string, namespace: string, source: string, jobKey: string): string =>
  `${cluster}/${namespace}/${source}/${jobKey}`;

export const sourceScope = (cluster: string, namespace: string, source: string): string =>
  `${cluster}/${namespace}/${source}`;

/** Kinds whose closure sends a "recovered" message if their alert went out. */
export const RECOVERY_MESSAGE_REASONS: readonly CloseReason[] = ["recovered", "finished"];

/** A new alert to put in the outbox. */
export interface NewAlert {
  incidentId: string;
  kind: AlertKind;
  cluster: string;
  namespace: string | null;
  /** Not sent before this time: the 10-minute schedule_removed hold. */
  notBefore: Iso;
}

/**
 * What a rule decided. Storage applies it in one fenced batch (plan 1.8):
 * `reads` is the readSet the decision was computed from.
 */
export interface Decision {
  /** Checks to write, as full rows; storage bumps their version. */
  checks: Check[];
  /** Attempts to write. Storage only lets a write close or promote an existing row (§7.5). */
  attempts: Attempt[];
  /** Incidents to insert (new id) or update; storage bumps their version. */
  incidents: Incident[];
  alerts: NewAlert[];
  sources: SourceRow[];
  reporters: Reporter[];
  syncs: SyncLog[];
}

/** One row of the `syncs` log. */
export interface SyncLog {
  cluster: string;
  namespace: string;
  source: Source;
  receivedAt: Iso;
  revision: string | null;
  hostname: string | null;
  boot: boolean;
  jobKeys: string[];
}

export const emptyDecision = (): Decision => ({
  checks: [],
  attempts: [],
  incidents: [],
  alerts: [],
  sources: [],
  reporters: [],
  syncs: [],
});

export const isEmptyDecision = (d: Decision): boolean =>
  d.checks.length + d.attempts.length + d.incidents.length + d.alerts.length +
    d.sources.length + d.reporters.length + d.syncs.length === 0;

/** Merge b into a, replacing rows a already holds with b's later version of them. */
export function mergeDecisions(a: Decision, b: Decision): Decision {
  const byKey = <T>(xs: T[], ys: T[], key: (x: T) => string) => {
    const m = new Map<string, T>();
    for (const x of [...xs, ...ys]) m.set(key(x), x);
    return [...m.values()];
  };
  return {
    checks: byKey(a.checks, b.checks, (c) => c.key),
    attempts: byKey(a.attempts, b.attempts, (x) => `${x.checkKey}\u0000${x.attemptId}`),
    incidents: byKey(a.incidents, b.incidents, (i) => i.id),
    // Reminders repeat; an opening or recovery alert exists once per incident.
    alerts: [...a.alerts, ...b.alerts].filter(
      (x, i, all) => x.kind === "reminder" || all.findIndex((y) => y.incidentId === x.incidentId && y.kind === x.kind) === i,
    ),
    sources: byKey(a.sources, b.sources, (s) => `${s.cluster}/${s.namespace}/${s.source}`),
    reporters: byKey(a.reporters, b.reporters, (r) => r.cluster),
    syncs: [...a.syncs, ...b.syncs],
  };
}
