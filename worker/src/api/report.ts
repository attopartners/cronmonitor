// POST /api/v1/report (spec §6.3, §10; plan 2.3).
//
// The reporter sends one complete snapshot of its cluster every 60 s:
//
//   { cluster, complete: true, counts: { cronjobs, jobs },
//     cronjobs: [{ namespace, name, schedule, time_zone, suspend, active_deadline_seconds,
//                  last_schedule_time, last_successful_time, warnings }],
//     jobs: [{ namespace, cronjob, uid, name, scheduled_at, start_time, completion_time,
//              status: running | success | failure, reason }] }
//
// The worker treats it as authoritative for the whole cluster: a k8s
// namespace it holds for this cluster that the report doesn't mention gets an
// empty sync (a refinement of spec §6.1: the worker infers it, so a reporter
// restart loses nothing). That inference needs a complete snapshot, so a
// report without `complete: true` and matching counts is refused with 422 and
// does not refresh the reporter's health (Gate 2 #2).
//
// Order, per spec §7.4: syncs, then Jobs (attempts), then lastScheduleTime,
// then reporter health (which clears staleness and closes reporter_quiet).
import type { Context } from "hono";
import type { Env } from "../env";
import type { PingEvent } from "../domain/ping";
import { classify, intervalSeconds, isValidCron, isValidTimeZone, nextOccurrence } from "../domain/schedule";
import { type SyncJob, type SyncPayload, decideSync } from "../domain/sync";
import { decideReporterBack } from "../domain/tick";
import { type Iso, addSeconds } from "../domain/time";
import { type Check, type Decision, type SkippedJob, checkKey, emptyDecision, mergeDecisions } from "../domain/types";
import { RaceExhausted, transact } from "../store/commit";
import { applyCheckEvents } from "../store/fold";
import { loadReporter, loadSourceSnapshot } from "../store/load";
import { readJson } from "./auth";
import { Invalid, arr, bool, int, name, obj, reqStr, str, time } from "./validate";

export interface ReportCronJob {
  namespace: string;
  name: string;
  schedule: string;
  timeZone: string;
  suspend: boolean;
  activeDeadlineSeconds: number | null;
  lastScheduleTime: Iso | null;
  lastSuccessfulTime: Iso | null;
  warnings: string[];
}

export interface ReportJob {
  namespace: string;
  cronjob: string;
  uid: string;
  name: string;
  scheduledAt: Iso | null;
  startTime: Iso | null;
  completionTime: Iso | null;
  status: "running" | "success" | "failure";
  reason: string | null;
}

export interface Report {
  cluster: string;
  cronjobs: ReportCronJob[];
  jobs: ReportJob[];
  /** Jobs that failed validation and were left out (not fatal: one bad Job mustn't blind the cluster). */
  skipped?: SkippedJob[];
}

/** Jobs older than this are not replayed: attempts are pruned after 30 days. */
export const JOB_REPLAY_DAYS = 29;

/** 422 for a structurally valid but incomplete snapshot. */
export class Incomplete extends Error {}

const STATUSES = ["running", "success", "failure"] as const;

export function parseReport(v: unknown): Report {
  const o = obj(v, "$");
  const cluster = name(o, "cluster", "$");
  if (o.complete !== true) throw new Incomplete("report is not marked complete");
  if (typeof o.counts !== "object" || o.counts === null) throw new Incomplete("report has no counts");
  const counts = obj(o.counts, "$.counts");
  const cronjobs = arr(o, "cronjobs", "$", 10_000).map((x, i): ReportCronJob => {
    const p = `$.cronjobs[${i}]`;
    const c = obj(x, p);
    const tz = str(c, "time_zone", p, { optional: true, max: 64 }) || "UTC";
    if (!isValidTimeZone(tz)) throw new Invalid(`${p}.time_zone`, "unknown time zone");
    const warnings = c.warnings === undefined ? [] : arr(c, "warnings", p, 20).map((w, j) => {
      if (typeof w !== "string") throw new Invalid(`${p}.warnings[${j}]`, "expected a string");
      return w.slice(0, 300);
    });
    return {
      namespace: name(c, "namespace", p),
      name: name(c, "name", p),
      schedule: reqStr(c, "schedule", p, 200),
      timeZone: tz,
      suspend: bool(c, "suspend", p, false),
      activeDeadlineSeconds: int(c, "active_deadline_seconds", p),
      lastScheduleTime: time(c, "last_schedule_time", p, true),
      lastSuccessfulTime: time(c, "last_successful_time", p, true),
      warnings,
    };
  });
  // A Job that fails validation is skipped and recorded, not fatal: refusing the
  // report would leave every check on the cluster unwatched for one odd Job
  // (a hand-made Job's Unix-seconds name suffix read as minutes did exactly that).
  const rawJobs = arr(o, "jobs", "$", 50_000);
  const jobs: ReportJob[] = [];
  const skipped: SkippedJob[] = [];
  rawJobs.forEach((x, i) => {
    const p = `$.jobs[${i}]`;
    try {
      const j = obj(x, p);
      const status = reqStr(j, "status", p) as ReportJob["status"];
      if (!STATUSES.includes(status)) throw new Invalid(`${p}.status`, `expected one of ${STATUSES.join(", ")}`);
      jobs.push({
        namespace: name(j, "namespace", p),
        cronjob: name(j, "cronjob", p),
        uid: reqStr(j, "uid", p, 64),
        name: reqStr(j, "name", p, 253),
        scheduledAt: time(j, "scheduled_at", p, true),
        startTime: time(j, "start_time", p, true),
        completionTime: time(j, "completion_time", p, true),
        status,
        reason: str(j, "reason", p, { optional: true, max: 300 }),
      });
    } catch (err) {
      if (!(err instanceof Invalid)) throw err;
      const j = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
      const label = (v: unknown) => (typeof v === "string" ? v.slice(0, 253) : null);
      if (skipped.length < 50) skipped.push({ namespace: label(j.namespace), name: label(j.name), path: err.path, error: err.message.slice(0, 300) });
    }
  });
  const seen = new Set<string>();
  cronjobs.forEach((cj, i) => {
    const k = `${cj.namespace}/${cj.name}`;
    if (seen.has(k)) throw new Invalid(`$.cronjobs[${i}]`, "duplicate CronJob");
    seen.add(k);
  });
  // Counts are checked against what was sent, skipped Jobs included: the snapshot is complete.
  if (counts.cronjobs !== cronjobs.length || counts.jobs !== rawJobs.length)
    throw new Incomplete(`counts don't match: ${JSON.stringify(counts)} vs ${cronjobs.length} cronjobs, ${rawJobs.length} jobs`);
  return { cluster, cronjobs, jobs, skipped };
}

/** A CronJob as a sync job; the worker parses k8s schedules itself (spec §7.3). */
export function cronJobToSyncJob(cj: ReportCronJob, now: Iso): SyncJob {
  const valid = isValidCron(cj.schedule, cj.timeZone);
  const kind = valid ? classify(cj.schedule, cj.timeZone, now) : "manual";
  const next = kind === "cron" ? nextOccurrence(cj.schedule, cj.timeZone, now) : null;
  const warnings = valid ? cj.warnings : [...cj.warnings, `schedule "${cj.schedule}" could not be parsed; treated as manual`];
  return {
    key: cj.name,
    jobClass: null,
    scheduleKind: kind,
    schedule: cj.schedule,
    timeZone: cj.timeZone,
    scheduleLabel: cj.timeZone === "UTC" ? cj.schedule : `${cj.schedule} ${cj.timeZone}`,
    intervalSeconds: kind === "cron" ? intervalSeconds(cj.schedule, cj.timeZone, now) : null,
    nextDueAt: next,
    paused: cj.suspend,
    gemGraceSeconds: null,
    gemMaxRuntimeSeconds: null,
    sourceMaxRuntimeSeconds: cj.activeDeadlineSeconds,
    info: { warnings, lastSuccessfulTime: cj.lastSuccessfulTime },
    lastScheduledAt: null,
  };
}

/** Pings for one Job, given what is already stored for its attempt (spec §10 rule 1). */
export function jobPings(cluster: string, j: ReportJob, stored: { finished: boolean } | undefined): PingEvent[] {
  if (stored?.finished) return [];
  const check = checkKey(cluster, j.namespace, "k8s", j.cronjob);
  const occurrence = j.scheduledAt;
  const base = { check, attemptId: j.uid, jid: j.name, occurrence, nextDueAt: null, final: null, error: null };
  const startAt = j.startTime ?? j.scheduledAt ?? j.completionTime;
  if (!startAt) return [];
  const out: PingEvent[] = [];
  if (!stored) out.push({ ...base, event: "start", at: startAt });
  const endAt = j.completionTime ?? startAt;
  if (j.status === "success") out.push({ ...base, event: "success", at: endAt });
  if (j.status === "failure") out.push({ ...base, event: "failure", at: endAt, final: true, error: j.reason ?? "Failed" });
  return out;
}

/**
 * Only lastSyncedAt / the source row changed: a steady-state report, nothing
 * to commit. k8s freshness is the reporter's last_report_at, not the check's
 * last_synced_at, which records the last report that changed something.
 */
function isNoop(before: Check[], d: Decision): boolean {
  if (d.incidents.length || d.alerts.length) return false;
  const old = new Map(before.map((c) => [c.key, c]));
  return d.checks.every((c) => {
    const b = old.get(c.key);
    return b !== undefined && JSON.stringify({ ...b, lastSyncedAt: null }) === JSON.stringify({ ...c, lastSyncedAt: null });
  });
}

export async function applyReport(db: D1Database, r: Report, now: () => string): Promise<void> {
  const at = now();

  // 1. One source-fenced sync per namespace, including an empty one for each
  //    namespace we hold that the report no longer mentions.
  const byNs = new Map<string, ReportCronJob[]>();
  for (const cj of r.cronjobs) byNs.set(cj.namespace, [...(byNs.get(cj.namespace) ?? []), cj]);
  const held = await db
    .prepare("SELECT DISTINCT namespace FROM checks WHERE cluster = ?1 AND source = 'k8s' AND retired_at IS NULL AND missing_since IS NULL")
    .bind(r.cluster)
    .all<{ namespace: string }>();
  for (const { namespace } of held.results) if (!byNs.has(namespace)) byNs.set(namespace, []);

  for (const [namespace, cjs] of byNs) {
    const p: SyncPayload = {
      cluster: r.cluster, namespace, source: "k8s", revision: null, hostname: `cronmonitor-reporter/${r.cluster}`, boot: false, unsupported: null,
      jobs: cjs.map((cj) => cronJobToSyncJob(cj, at)),
    };
    await transact(db, async () => {
      const { snap, readSet } = await loadSourceSnapshot(db, r.cluster, namespace, "k8s", p.jobs.map((j) => j.key));
      const d = decideSync(snap, p, now());
      return { readSet, decision: isNoop(snap.checks, d) ? emptyDecision() : d, now: now() };
    });
  }

  // 2 and 3. Per check, one fenced commit: its Jobs → attempts (finished ones
  // skipped without a round trip), then lastScheduleTime, which satisfies
  // occurrence T for lateness only (spec §10 rule 2).
  //
  // Only Jobs of reported CronJobs count (a Job whose CronJob was filtered out,
  // staging or ignored, must not create an unregistered check), and only Jobs
  // from after the check was first seen and inside the attempt retention:
  // k8s keeps the last failed Job indefinitely, and replaying one whose attempt
  // was pruned, or that predates monitoring, would raise a false failure.
  const keys = r.cronjobs.map((cj) => checkKey(r.cluster, cj.namespace, "k8s", cj.name));
  const known = new Map<string, { firstSeenAt: string; lastScheduledAt: string | null }>();
  if (keys.length) {
    const res = await db
      .prepare("SELECT c.key, c.first_seen_at, c.last_scheduled_at FROM checks c JOIN json_each(?1) k ON c.key = k.value")
      .bind(JSON.stringify(keys))
      .all<{ key: string; first_seen_at: string; last_scheduled_at: string | null }>();
    for (const x of res.results) known.set(x.key, { firstSeenAt: x.first_seen_at, lastScheduledAt: x.last_scheduled_at });
  }
  const stored = new Map<string, { finished: boolean }>();
  if (r.jobs.length) {
    const res = await db
      .prepare(
        `SELECT a.attempt_id, a.finished_at IS NOT NULL AS finished FROM attempts a
         JOIN json_each(?1) j ON a.check_key = j.value ->> '$[0]' AND a.attempt_id = j.value ->> '$[1]'`,
      )
      .bind(JSON.stringify(r.jobs.map((j) => [checkKey(r.cluster, j.namespace, "k8s", j.cronjob), j.uid])))
      .all<{ attempt_id: string; finished: number }>();
    for (const row of res.results) stored.set(row.attempt_id, { finished: row.finished === 1 });
  }
  const retention = addSeconds(at, -JOB_REPLAY_DAYS * 86400);
  const events = new Map<string, PingEvent[]>();
  for (const j of r.jobs) {
    const key = checkKey(r.cluster, j.namespace, "k8s", j.cronjob);
    const k = known.get(key);
    if (!k) continue;
    const when = j.scheduledAt ?? j.startTime ?? j.completionTime;
    if (!when || when < k.firstSeenAt || when < retention) continue;
    const pings = jobPings(r.cluster, j, stored.get(j.uid));
    if (pings.length) events.set(key, [...(events.get(key) ?? []), ...pings]);
  }
  for (const cj of r.cronjobs) {
    const key = checkKey(r.cluster, cj.namespace, "k8s", cj.name);
    const k = known.get(key);
    if (!k) continue;
    // Like Jobs, a schedule from before the check was first seen is history:
    // applying it would open unknown_outcome for an occurrence never watched.
    const sched =
      cj.lastScheduleTime !== null && cj.lastScheduleTime >= k.firstSeenAt && (k.lastScheduledAt ?? "") < cj.lastScheduleTime
        ? cj.lastScheduleTime
        : null;
    const evs = (events.get(key) ?? []).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    if (evs.length === 0 && sched === null) continue;
    await applyCheckEvents(db, key, evs, sched, now);
  }

  // 4. Reporter health last: clear staleness and close reporter_quiet.
  await transact(db, async () => {
    const { reporter: rep, quiet, readSet } = await loadReporter(db, r.cluster);
    const t = now();
    const base = rep ?? { cluster: r.cluster, version: 0, lastReportAt: null, staleSince: null, lastCounts: null };
    const skipped = r.skipped ?? [];
    const lastCounts: Record<string, number> = { cronjobs: r.cronjobs.length, jobs: r.jobs.length };
    if (skipped.length) lastCounts.skipped = skipped.length;
    const fresh = { ...base, lastReportAt: t, lastCounts, lastSkipped: skipped.length ? skipped : null };
    const back = decideReporterBack(fresh, quiet, t);
    const d = mergeDecisions({ ...emptyDecision(), reporters: [fresh] }, back);
    return { readSet, decision: d, now: t };
  });
}

export async function handleReport(c: Context<{ Bindings: Env }>) {
  const body = await readJson(c.req.raw);
  if (!body.ok) return c.json({ error: body.error }, body.status);
  let r: Report;
  try {
    r = parseReport(body.value);
  } catch (err) {
    if (err instanceof Incomplete) return c.json({ error: err.message }, 422);
    if (err instanceof Invalid) return c.json({ error: err.message, path: err.path }, 400);
    throw err;
  }
  if (r.skipped?.length)
    console.warn(JSON.stringify({ event: "report_jobs_skipped", cluster: r.cluster, count: r.skipped.length, jobs: r.skipped.slice(0, 10) }));
  try {
    await applyReport(c.env.DB, r, () => new Date().toISOString());
  } catch (err) {
    if (err instanceof RaceExhausted) return c.json({ error: "busy, retry" }, 503, { "retry-after": "5" });
    throw err;
  }
  return c.json({ ok: true });
}
