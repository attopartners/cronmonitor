import { closeIncident, nextOccurrenceAfter, openIncident, rebase } from "./rules";
import { type Iso, addSeconds, ms } from "./time";
import {
  type Check,
  type Decision,
  type Incident,
  type ScheduleKind,
  type Source,
  type SourceInfo,
  type SourceRow,
  checkKey,
  emptyDecision,
  sourceScope,
} from "./types";

/** One job in a sync, after the API layer has validated and normalised it. */
export interface SyncJob {
  key: string;
  jobClass: string | null;
  scheduleKind: ScheduleKind;
  schedule: string | null;
  timeZone: string;
  scheduleLabel: string | null;
  intervalSeconds: number | null;
  nextDueAt: Iso | null;
  paused: boolean;
  gemGraceSeconds: number | null;
  gemMaxRuntimeSeconds: number | null;
  sourceMaxRuntimeSeconds: number | null;
  info: SourceInfo | null;
  /** k8s lastScheduleTime. */
  lastScheduledAt: Iso | null;
}

export interface SyncPayload {
  cluster: string;
  namespace: string;
  source: Source;
  revision: string | null;
  hostname: string | null;
  boot: boolean;
  /** The gem's scheduler is outside its tested range: it syncs but reports no runs (spec §9.2). */
  unsupported: string | null;
  jobs: SyncJob[];
}

/** Everything a sync reads, which is also its readSet (plan 1.9). */
export interface SourceSnapshot {
  source: SourceRow | null;
  /** Every check of this (cluster, namespace, source), retired ones included. */
  checks: Check[];
  /** The open schedule_removed incident for this source, if any. */
  removed: Incident | null;
  /** Open check-level incidents of the source's checks (closed when a check retires). */
  checkIncidents?: Incident[];
}

/** The schedule_removed alert is held this long, so rolling deploys stay quiet (spec §6.1). */
export const REMOVAL_HOLD_SECONDS = 10 * 60;
/** Checks missing this long are retired. */
export const RETIRE_AFTER_SECONDS = 7 * 24 * 3600;

const scheduleChanged = (c: Check, j: SyncJob) =>
  c.scheduleKind !== j.scheduleKind || c.schedule !== j.schedule || c.timeZone !== j.timeZone;

function newCheck(p: SyncPayload, j: SyncJob, now: Iso): Check {
  return {
    key: checkKey(p.cluster, p.namespace, p.source, j.key),
    cluster: p.cluster,
    namespace: p.namespace,
    source: p.source,
    jobKey: j.key,
    scheduleKind: null,
    schedule: null,
    timeZone: "UTC",
    scheduleLabel: null,
    jobClass: null,
    intervalSeconds: null,
    sourceMaxRuntimeSeconds: null,
    gemGraceSeconds: null,
    gemMaxRuntimeSeconds: null,
    sourcePaused: false,
    sourceNextDueAt: null,
    sourceInfo: null,
    lastScheduledAt: null,
    lastBootSyncAt: null,
    missingSince: null,
    pausedUntil: null,
    graceOverrideSeconds: null,
    runtimeOverrideSeconds: null,
    nextDueAt: null,
    evalFrom: now,
    lastStartAt: null,
    lastSuccessAt: null,
    latestAttemptId: null,
    latestStartedAt: null,
    latestOutcome: null,
    lastError: null,
    version: 0,
    lastTransition: null,
    firstSeenAt: now,
    lastSyncedAt: null,
    retiredAt: null,
  };
}

/** Apply one listed job to its check (spec §6.1). Writes source fields only. */
function applyJob(existing: Check | undefined, p: SyncPayload, j: SyncJob, now: Iso): Check {
  const before = existing ?? newCheck(p, j, now);
  const wasUnregistered = existing !== undefined && existing.scheduleKind === null;
  const changed = existing === undefined || wasUnregistered || scheduleChanged(before, j);
  const returning = existing !== undefined && (existing.missingSince !== null || existing.retiredAt !== null);
  const unpaused = existing !== undefined && existing.sourcePaused && !j.paused;

  let c: Check = {
    ...before,
    scheduleKind: j.scheduleKind,
    schedule: j.schedule,
    timeZone: j.timeZone,
    scheduleLabel: j.scheduleLabel,
    jobClass: j.jobClass,
    intervalSeconds: j.intervalSeconds,
    sourceMaxRuntimeSeconds: j.sourceMaxRuntimeSeconds,
    gemGraceSeconds: j.gemGraceSeconds,
    gemMaxRuntimeSeconds: j.gemMaxRuntimeSeconds,
    sourcePaused: j.paused,
    sourceNextDueAt: j.nextDueAt ?? before.sourceNextDueAt,
    sourceInfo: p.unsupported ? { ...(j.info ?? {}), unsupported: p.unsupported } : j.info,
    lastScheduledAt: j.lastScheduledAt ?? before.lastScheduledAt,
    lastBootSyncAt: p.boot ? now : before.lastBootSyncAt,
    lastSyncedAt: now,
    missingSince: null,
    retiredAt: null,
  };

  // next_due_at never skips an unmet occurrence: it is set only when the check
  // has none or its schedule changed. A redeploy at 07:05 keeps 07:00 due.
  if (j.scheduleKind !== "cron") c.nextDueAt = null;
  else if (changed || c.nextDueAt === null) c.nextDueAt = j.nextDueAt ?? nextOccurrenceAfter(c, now);

  if (returning || unpaused) c = rebase(c, now);
  return c;
}

/**
 * A sync declares the full job list of one source (spec §6.1). Listed jobs are
 * upserted; listed-before-but-omitted jobs go missing and open (or extend) the
 * source's schedule_removed incident; returning jobs clear it.
 */
export function decideSync(snap: SourceSnapshot, p: SyncPayload, now: Iso): Decision {
  const d = emptyDecision();
  const scope = sourceScope(p.cluster, p.namespace, p.source);
  const byJob = new Map(snap.checks.map((c) => [c.jobKey, c]));
  const listed = new Set(p.jobs.map((j) => j.key));

  for (const j of p.jobs) d.checks.push(applyJob(byJob.get(j.key), p, j, now));

  const newlyMissing: Check[] = [];
  for (const c of snap.checks) {
    if (listed.has(c.jobKey)) continue;
    // Retired and already-missing checks stay as they are. Unregistered checks
    // were never listed, so they can't have been removed.
    if (c.retiredAt !== null || c.missingSince !== null || c.scheduleKind === null) continue;
    const missing = { ...c, missingSince: now };
    d.checks.push(missing);
    newlyMissing.push(missing);
  }

  const stillMissing = snap.checks
    .filter((c) => !listed.has(c.jobKey) && c.missingSince !== null && c.retiredAt === null)
    .map((c) => c.jobKey);
  const missingNow = [...stillMissing, ...newlyMissing.map((c) => c.jobKey)].sort();

  if (snap.removed) {
    if (missingNow.length === 0) {
      // Everything came back: close. Silent if the alert was still on hold.
      // If nothing came back in this sync, the last missing check was retired
      // from the dashboard: close as retired, with no "back" message.
      const returned = p.jobs.some((j) => {
        const c = byJob.get(j.key);
        return c !== undefined && (c.missingSince !== null || c.retiredAt !== null);
      });
      const { incident, alert } = closeIncident(snap.removed, returned ? "recovered" : "retired", now);
      d.incidents.push(incident);
      if (alert) d.alerts.push(alert);
    } else if (newlyMissing.length > 0 || missingNow.length !== jobsOf(snap.removed).length) {
      d.incidents.push({
        ...snap.removed,
        detail: { ...snap.removed.detail, jobs: missingNow, revision: p.revision, hostname: p.hostname },
      });
    }
  } else if (newlyMissing.length > 0) {
    const { incident, alert } = openIncident({
      cluster: p.cluster,
      namespace: p.namespace,
      scope,
      kind: "schedule_removed",
      subject: "",
      now,
      notBefore: addSeconds(now, REMOVAL_HOLD_SECONDS),
      detail: { jobs: missingNow, revision: p.revision, hostname: p.hostname, retireAt: addSeconds(now, RETIRE_AFTER_SECONDS) },
    });
    d.incidents.push(incident);
    if (alert) d.alerts.push(alert);
  }

  d.sources.push({
    cluster: p.cluster,
    namespace: p.namespace,
    source: p.source,
    version: snap.source?.version ?? 0,
    lastSyncAt: now,
    lastRevision: p.revision,
    lastHostname: p.hostname,
  });
  d.syncs.push({
    cluster: p.cluster,
    namespace: p.namespace,
    source: p.source,
    receivedAt: now,
    revision: p.revision,
    hostname: p.hostname,
    boot: p.boot,
    jobKeys: p.jobs.map((j) => j.key),
  });
  return d;
}

const jobsOf = (i: Incident): string[] => (Array.isArray(i.detail?.jobs) ? (i.detail.jobs as string[]) : []);

/**
 * Tick-side source rule: checks missing for 7 days are retired, and once none
 * is left missing the schedule_removed incident closes as `retired`, with no
 * message (spec §6.1).
 */
export function decideRetire(snap: SourceSnapshot, now: Iso): Decision {
  const d = emptyDecision();
  const cutoff = ms(now) - RETIRE_AFTER_SECONDS * 1000;
  let remaining = 0;
  for (const c of snap.checks) {
    if (c.missingSince === null || c.retiredAt !== null) continue;
    if (ms(c.missingSince) <= cutoff) {
      d.checks.push({ ...c, retiredAt: now });
      for (const i of snap.checkIncidents ?? [])
        if (i.checkKey === c.key && i.closedAt === null) d.incidents.push(closeIncident(i, "retired", now).incident);
    } else remaining++;
  }
  // Also closes when the last missing check was retired from the dashboard.
  if (remaining === 0 && snap.removed) {
    d.incidents.push(closeIncident(snap.removed, "retired", now).incident);
  }
  return d;
}
