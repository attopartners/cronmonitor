import { Transition, canAlert, nextOccurrenceAfter } from "./rules";
import { type Iso, maxIso } from "./time";
import {
  type Attempt,
  type Check,
  type Decision,
  type Incident,
  SOURCES,
  type Source,
  emptyDecision,
} from "./types";

export interface PingEvent {
  check: string;
  event: "start" | "success" | "failure";
  attemptId: string;
  jid: string | null;
  occurrence: Iso | null;
  at: Iso;
  nextDueAt: Iso | null;
  /** Failure only. */
  final: boolean | null;
  error: string | null;
}

/** Everything a ping reads, which is also its readSet. */
export interface CheckSnapshot {
  /** null: the check doesn't exist yet (read as absent). */
  check: Check | null;
  /** The attempt this ping is about, or null if absent. */
  attempt: Attempt | null;
  /** Other unfinished attempts of the check with this ping's jid. */
  sameJid: Attempt[];
  /** Every open incident of the check. */
  open: Incident[];
}

/** Parse `cluster/namespace/source/job` (the job key may itself contain '/'). */
export function parseCheckKey(key: string): { cluster: string; namespace: string; source: Source; jobKey: string } | null {
  const parts = key.split("/");
  if (parts.length < 4) return null;
  const [cluster, namespace, source] = parts as [string, string, string];
  const jobKey = parts.slice(3).join("/");
  if (!cluster || !namespace || !jobKey || !SOURCES.includes(source as Source)) return null;
  return { cluster, namespace, source: source as Source, jobKey };
}

/** A check created by a ping before any sync: schedule unknown, never evaluated (spec §6.2). */
export function unregisteredCheck(key: string, now: Iso): Check {
  const p = parseCheckKey(key);
  if (!p) throw new RangeError(`bad check key: ${key}`);
  return {
    key, ...p,
    scheduleKind: null, schedule: null, timeZone: "UTC", scheduleLabel: null, jobClass: null,
    intervalSeconds: null, sourceMaxRuntimeSeconds: null, gemGraceSeconds: null, gemMaxRuntimeSeconds: null,
    sourcePaused: false, sourceNextDueAt: null, sourceInfo: null, lastScheduledAt: null, lastBootSyncAt: null,
    missingSince: null, pausedUntil: null, graceOverrideSeconds: null, runtimeOverrideSeconds: null,
    nextDueAt: null, evalFrom: null, lastStartAt: null, lastSuccessAt: null,
    latestAttemptId: null, latestStartedAt: null, latestOutcome: null, lastError: null,
    version: 0, lastTransition: null, firstSeenAt: now, lastSyncedAt: null, retiredAt: null,
  };
}

/**
 * The occurrence `occurrence` has been started (by an attempt, or for k8s by
 * the controller scheduling it): it no longer counts as late (spec §6.2, §10).
 * Only that occurrence or an earlier one's late incidents close (codex2#4).
 */
/**
 * Whether a run serving `occurrence` (started at `startedAt`) answers a late
 * incident. A late incident that counts several missed occurrences closes only
 * for its latest one or later, so a backlogged run for the first doesn't hide
 * the rest. Interval-kind subjects are the worker's own estimate of the due
 * time, which the scheduler's occurrence can precede, so its start time counts.
 */
export function answersLate(i: Incident, check: Check, occurrence: Iso, startedAt: Iso | null): boolean {
  if (i.kind !== "late") return false;
  const through = typeof i.detail?.lastMissed === "string" ? i.detail.lastMissed : i.subject;
  const served = check.scheduleKind === "interval" && startedAt !== null && startedAt > occurrence ? startedAt : occurrence;
  return through <= served;
}

export function satisfy(t: Transition, occurrence: Iso, payloadNextDue: Iso | null, startedAt: Iso | null = null): void {
  let c = t.check;
  if (payloadNextDue !== null && (c.sourceNextDueAt === null || payloadNextDue > c.sourceNextDueAt))
    c = { ...c, sourceNextDueAt: payloadNextDue };
  if (c.scheduleKind === "cron" && c.nextDueAt !== null && occurrence >= c.nextDueAt) {
    const next = payloadNextDue !== null && payloadNextDue > occurrence ? payloadNextDue : nextOccurrenceAfter(c, occurrence);
    c = { ...c, nextDueAt: next };
  }
  t.check = c;
  t.close((i) => answersLate(i, t.check, occurrence, startedAt), "recovered");
}

function summarise(c: Check, a: Attempt): Check {
  if (a.startedAt === null || (c.latestStartedAt !== null && a.startedAt < c.latestStartedAt)) return c;
  return {
    ...c,
    latestAttemptId: a.attemptId,
    latestStartedAt: a.startedAt,
    latestOutcome: a.outcome,
    lastError: a.outcome === "failure" ? a.error : c.lastError,
  };
}

/**
 * Apply one ping to its attempt (spec §6.2, §7.5). Incident transitions fire
 * only when this ping changes the attempt row; a repeated delivery returns an
 * empty decision.
 */
export function decidePing(snap: CheckSnapshot, e: PingEvent, now: Iso): Decision {
  const created = snap.check === null;
  const check = snap.check ?? unregisteredCheck(e.check, now);
  const prev = snap.attempt;
  const occurrence = prev?.occurrence ?? e.occurrence ?? e.at;

  let next: Attempt | null = null;
  if (e.event === "start") {
    if (prev === null)
      next = { checkKey: check.key, attemptId: e.attemptId, jid: e.jid, occurrence, startedAt: e.at, finishedAt: null, outcome: "running", final: null, error: null };
  } else if (e.event === "success") {
    if (prev === null)
      next = { checkKey: check.key, attemptId: e.attemptId, jid: e.jid, occurrence, startedAt: e.at, finishedAt: e.at, outcome: "success", final: null, error: null };
    else if (prev.finishedAt === null) next = { ...prev, finishedAt: e.at, outcome: "success" };
  } else {
    const final = e.final === true;
    if (prev === null)
      next = { checkKey: check.key, attemptId: e.attemptId, jid: e.jid, occurrence, startedAt: e.at, finishedAt: e.at, outcome: "failure", final, error: e.error };
    else if (prev.finishedAt === null) next = { ...prev, finishedAt: e.at, outcome: "failure", final, error: e.error };
    else if (prev.outcome === "failure" && prev.final === false && final)
      next = { ...prev, final: true, error: e.error ?? prev.error }; // death-handler promotion
  }

  if (next === null) {
    // Nothing changed. A ping for an unknown check still registers it.
    if (!created) return emptyDecision();
    const d = emptyDecision();
    d.checks.push(check);
    return d;
  }

  const t = new Transition(check, snap.open, now);
  t.d.attempts.push(next);

  // A start abandons an older unfinished attempt with the same jid (dashboard only).
  if (prev === null && e.jid !== null)
    for (const old of snap.sameJid)
      if (old.attemptId !== next.attemptId && old.finishedAt === null)
        t.d.attempts.push({ ...old, finishedAt: e.at, outcome: "abandoned" });

  let c = t.check;
  if (prev === null) c = { ...c, lastStartAt: maxIso(c.lastStartAt, next.startedAt) };
  if (next.outcome === "success") c = { ...c, lastSuccessAt: maxIso(c.lastSuccessAt, e.at) };
  t.check = summarise(c, next);

  // Any attempt existing means its occurrence was started.
  if (prev === null) satisfy(t, occurrence, e.nextDueAt, next.startedAt);
  else if (e.nextDueAt !== null) satisfy(t, occurrence, e.nextDueAt, next.startedAt);

  // A Job (or gem attempt) seen for an occurrence settles its unknown outcome.
  // If it failed, the failing alert says so: no "outcome known" message too.
  const failedFinally = next.outcome === "failure" && next.final === true;
  t.close((i) => i.kind === "unknown_outcome" && i.subject === occurrence, "finished", failedFinally);

  if (next.outcome === "success") {
    // Resolves its occurrence: late and failing close for it or earlier ones;
    // stuck only for this occurrence, since an older one is still unresolved.
    t.close((i) => answersLate(i, t.check, occurrence, next.startedAt) || (i.kind === "failing" && i.subject <= occurrence), "recovered");
    t.close((i) => i.kind === "stuck" && i.subject === occurrence, "recovered");
  } else if (next.outcome === "failure" && next.final === true) {
    // Closed silently: the failing alert opened below is the message, not a "recovered".
    t.close((i) => i.kind === "stuck" && i.subject === occurrence, "finished", true);
    if (canAlert(t.check, now)) t.openFor("failing", occurrence, { error: next.error, attemptId: next.attemptId });
  }

  return t.finish();
}

/**
 * k8s lastScheduleTime = T: the controller scheduled occurrence T, which
 * satisfies it for lateness but never marks a success (spec §10 rule 2).
 */
export function decideScheduled(snap: Pick<CheckSnapshot, "check" | "open">, scheduledAt: Iso, now: Iso): Decision {
  const check = snap.check;
  if (check === null) return emptyDecision();
  const t = new Transition({ ...check, lastScheduledAt: maxIso(check.lastScheduledAt, scheduledAt) }, snap.open, now);
  satisfy(t, scheduledAt, null);
  return t.finish();
}
