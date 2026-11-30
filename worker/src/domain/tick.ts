import { Transition, closeIncident, isPaused, nextOccurrenceAfter, openIncident, rebase, reminderDue } from "./rules";
import { thresholds } from "./thresholds";
import { type Iso, addSeconds, maxIso, ms } from "./time";
import { type Check, type Decision, type Incident, type Reporter, emptyDecision, incidentKey } from "./types";

/** An occurrence with at least one attempt and no success or final failure yet. */
export interface Unresolved {
  occurrence: Iso;
  firstStartedAt: Iso;
}

/** Everything the tick reads for one check, which is also its readSet. */
export interface TickSnapshot {
  check: Check;
  /** Open incidents of the check. */
  open: Incident[];
  unresolved: Unresolved[];
  /** k8s: whether any attempt (Job) has been seen for `check.lastScheduledAt`. */
  scheduledSeen: boolean;
  /** Incident keys among this check's candidates that exist closed (dismissed, retired): never reopened. */
  closedKeys: Set<string>;
  /** The check's cluster reporter is stale (k8s only): not evaluated (spec §7.4). */
  stale: boolean;
  /** k8s only: when the cluster's reporter last reported. */
  reporterLastReportAt?: Iso | null;
}

/**
 * k8s evidence arrives only through reports. A deadline counts as missed only
 * once a report from after it has been applied: otherwise a reporter that died
 * a few minutes ago (not yet stale) would make every frequent CronJob late.
 */
function observedAfter(s: TickSnapshot, deadline: Iso): boolean {
  if (s.check.source !== "k8s") return true;
  return s.reporterLastReportAt != null && s.reporterLastReportAt > deadline;
}

/** Checks the tick evaluates at all (spec §7). Paused ones still get resume handling. */
export function evaluable(c: Check): boolean {
  return c.retiredAt === null && c.missingSince === null && c.scheduleKind !== null;
}

/**
 * The next occurrence a cron check waits on after a late one: the source's
 * freshest next-due if that is later, otherwise the next one after now (§7.1).
 */
function advance(c: Check, now: Iso): Iso | null {
  if (c.sourceNextDueAt !== null && c.nextDueAt !== null && c.sourceNextDueAt > c.nextDueAt) return c.sourceNextDueAt;
  return nextOccurrenceAfter(c, now);
}

/**
 * Mark an occurrence late. While a late incident is open for the check, a
 * further missed occurrence is counted on it ("still late, 2 occurrences
 * missed", §7.1) rather than opening another.
 */
function markLate(t: Transition, due: Iso, now: Iso): void {
  const open = t.live().find((i) => i.kind === "late");
  if (open) {
    const missed = typeof open.detail?.missed === "number" ? open.detail.missed : 1;
    t.update({ ...open, detail: { ...open.detail, missed: missed + 1, lastMissed: due } });
  } else {
    t.openFor("late", due, { due, missed: 1, lastMissed: due });
  }
}

/** One tick for one check (spec §7.1, §7.4). Returns an empty decision when nothing changes. */
export function decideTick(s: TickSnapshot, now: Iso): Decision {
  if (!evaluable(s.check)) return emptyDecision();
  const t = new Transition(s.check, s.open, now);
  let changed = false;

  // A dashboard pause that has run out: resume, re-based so nothing stale is sent.
  const pu = t.check.pausedUntil;
  if (pu !== null && pu !== "forever" && pu <= now) {
    t.check = rebase({ ...t.check, pausedUntil: null }, now);
    changed = true;
  }
  if (isPaused(t.check, now) || s.stale) return changed ? t.finish() : emptyDecision();

  const c0 = t.check;
  const th = thresholds(c0);
  const before = t.d.incidents.length + t.d.alerts.length;

  // late
  if (th.graceSeconds !== null) {
    if (
      c0.scheduleKind === "cron" && c0.nextDueAt !== null && now > addSeconds(c0.nextDueAt, th.graceSeconds) &&
      observedAfter(s, addSeconds(c0.nextDueAt, th.graceSeconds))
    ) {
      markLate(t, c0.nextDueAt, now);
      t.check = { ...t.check, nextDueAt: advance(c0, now) };
      changed = true;
    } else if (c0.scheduleKind === "interval" && c0.intervalSeconds) {
      const base = maxIso(c0.lastStartAt, c0.lastBootSyncAt, c0.evalFrom) ?? c0.firstSeenAt;
      const due = addSeconds(base, c0.intervalSeconds);
      if (now > addSeconds(due, th.graceSeconds)) {
        markLate(t, due, now);
        t.check = { ...t.check, evalFrom: due };
        changed = true;
      }
    }
  }

  // stuck: per occurrence, from its first attempt, while unresolved (self-check a).
  for (const u of s.unresolved) {
    if (ms(now) <= ms(u.firstStartedAt) + th.maxRuntimeSeconds * 1000) continue;
    if (s.closedKeys.has(incidentKey(c0.key, "stuck", u.occurrence))) continue;
    t.openFor("stuck", u.occurrence, { firstStartedAt: u.firstStartedAt });
  }

  // unknown_outcome: k8s scheduled an occurrence, but no Job was seen for it (§10 rule 3).
  const sched = c0.lastScheduledAt;
  if (
    c0.source === "k8s" && sched !== null && sched >= c0.firstSeenAt && !s.scheduledSeen &&
    ms(now) > ms(sched) + th.maxRuntimeSeconds * 1000 &&
    observedAfter(s, addSeconds(sched, th.maxRuntimeSeconds)) &&
    !s.closedKeys.has(incidentKey(c0.key, "unknown_outcome", sched))
  ) {
    t.openFor("unknown_outcome", sched, null);
  }

  // Reminders every 24 h for open incidents whose alert went out.
  for (const i of t.live()) {
    if (!reminderDue(i, now)) continue;
    t.update({ ...i, lastReminderAt: now });
    t.alert({ incidentId: i.id, kind: "reminder", cluster: i.cluster, namespace: i.namespace, notBefore: now });
  }

  t.promoteOrphans();
  if (t.d.incidents.length + t.d.alerts.length > before) changed = true;
  return changed ? t.finish() : emptyDecision();
}

/** No report from a cluster's reporter for this long makes it stale (spec §7.4). */
export const REPORTER_QUIET_SECONDS = 10 * 60;

/**
 * Tick for one cluster reporter: goes stale (and opens reporter_quiet) after
 * 10 minutes without a report. Recovery happens in the report itself (2.3).
 */
export function decideReporterTick(r: Reporter, quiet: Incident | null, now: Iso): Decision {
  const d = emptyDecision();
  if (r.staleSince === null && r.lastReportAt !== null && ms(now) - ms(r.lastReportAt) >= REPORTER_QUIET_SECONDS * 1000) {
    d.reporters.push({ ...r, staleSince: now });
    if (!quiet) {
      const { incident, alert } = openIncident({
        cluster: r.cluster, namespace: null, scope: r.cluster, kind: "reporter_quiet", subject: "", now,
        detail: { lastReportAt: r.lastReportAt },
      });
      d.incidents.push(incident);
      if (alert) d.alerts.push(alert);
    }
  }
  return d;
}

/** A report arrived: clear staleness and close reporter_quiet (after the report's Jobs are applied). */
export function decideReporterBack(r: Reporter, quiet: Incident | null, now: Iso): Decision {
  const d = emptyDecision();
  if (r.staleSince !== null) d.reporters.push({ ...r, staleSince: null });
  if (quiet) {
    const { incident, alert } = closeIncident(quiet, "recovered", now);
    d.incidents.push(incident);
    if (alert) d.alerts.push(alert);
  }
  return d;
}

/** Reminders for source- and cluster-level incidents (schedule_removed, reporter_quiet). */
export function decideIncidentReminders(open: Incident[], now: Iso): Decision {
  const d = emptyDecision();
  for (const i of open) {
    if (i.checkKey !== null || !reminderDue(i, now)) continue;
    d.incidents.push({ ...i, lastReminderAt: now });
    d.alerts.push({ incidentId: i.id, kind: "reminder", cluster: i.cluster, namespace: i.namespace, notBefore: now });
  }
  return d;
}
