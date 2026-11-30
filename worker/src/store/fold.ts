// Several events on one check, folded into one fenced commit: a report's Jobs
// for a CronJob and its lastScheduleTime (plan 2.3). One read and one write
// per changed check, however many Jobs it has.
import { type CheckSnapshot, type PingEvent, decidePing, decideScheduled } from "../domain/ping";
import type { Iso } from "../domain/time";
import { type Attempt, type Decision, type Incident, emptyDecision, isEmptyDecision, mergeDecisions } from "../domain/types";
import { transact } from "./commit";
import { checkEntry, incidentEntry, toAttempt, toCheck, toIncident } from "./load";

type Row = Record<string, unknown>;

/** Apply `d` to an in-memory snapshot, so the next event sees its result. */
function advance(s: CheckSnapshot, attempts: Map<string, Attempt>, d: Decision): CheckSnapshot {
  for (const a of d.attempts) attempts.set(a.attemptId, a);
  const byId = new Map(s.open.map((i) => [i.id, i]));
  for (const i of d.incidents) byId.set(i.id, i);
  return { ...s, check: d.checks[0] ?? s.check, open: [...byId.values()].filter((i) => i.closedAt === null) };
}

export function foldCheckEvents(
  base: { check: CheckSnapshot["check"]; open: Incident[]; attempts: Map<string, Attempt> },
  events: PingEvent[],
  scheduledAt: Iso | null,
  now: Iso,
): Decision {
  const attempts = new Map(base.attempts);
  let snap: CheckSnapshot = { check: base.check, attempt: null, sameJid: [], open: base.open };
  let out = emptyDecision();
  for (const e of events) {
    const attempt = attempts.get(e.attemptId) ?? null;
    const sameJid = e.jid === null ? [] : [...attempts.values()].filter((a) => a.jid === e.jid && a.finishedAt === null && a.attemptId !== e.attemptId);
    const d = decidePing({ ...snap, attempt, sameJid }, e, now);
    if (isEmptyDecision(d)) continue;
    snap = advance(snap, attempts, d);
    out = mergeDecisions(out, d);
  }
  if (scheduledAt !== null && snap.check && (snap.check.lastScheduledAt ?? "") < scheduledAt) {
    const d = decideScheduled(snap, scheduledAt, now);
    snap = advance(snap, attempts, d);
    out = mergeDecisions(out, d);
  }
  // An incident opened and closed inside this fold never had its alert sent.
  const closedHere = new Set(out.incidents.filter((i) => i.closedAt !== null).map((i) => i.id));
  out.alerts = out.alerts.filter((a) => a.kind === "recovery" || !closedHere.has(a.incidentId));
  // Storage fences on the versions read, so every row keeps the version it was read at.
  if (base.check && out.checks.length) out.checks = [{ ...out.checks[out.checks.length - 1]!, version: base.check.version }];
  const readVersion = new Map(base.open.map((i) => [i.id, i.version]));
  out.incidents = out.incidents.map((i) => ({ ...i, version: readVersion.get(i.id) ?? 0 }));
  return out;
}

export function applyCheckEvents(db: D1Database, key: string, events: PingEvent[], scheduledAt: Iso | null, now: () => string): Promise<Decision> {
  const ids = JSON.stringify([...new Set(events.map((e) => e.attemptId))]);
  return transact(db, async () => {
    const [c, a, o] = await db.batch([
      db.prepare("SELECT * FROM checks WHERE key = ?1").bind(key),
      db.prepare("SELECT a.* FROM attempts a JOIN json_each(?2) k ON a.attempt_id = k.value WHERE a.check_key = ?1").bind(key, ids),
      db.prepare("SELECT * FROM incidents WHERE check_key = ?1 AND closed_at IS NULL").bind(key),
    ]);
    const check = c!.results[0] ? toCheck(c!.results[0] as Row) : null;
    const open = (o!.results as Row[]).map(toIncident);
    const attempts = new Map((a!.results as Row[]).map(toAttempt).map((x) => [x.attemptId, x]));
    const t = now();
    return {
      readSet: [check ? checkEntry(check) : { t: "check-" as const, k: key }, ...open.map(incidentEntry)],
      decision: foldCheckEvents({ check, open, attempts }, events, scheduledAt, t),
      now: t,
    };
  });
}
