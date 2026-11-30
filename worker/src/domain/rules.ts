import { isValidCron, isValidTimeZone, nextOccurrence } from "./schedule";
import { type Iso, addSeconds, ms } from "./time";
import {
  type Check,
  type Decision,
  emptyDecision,
  type CloseReason,
  type Incident,
  type IncidentKind,
  type NewAlert,
  RECOVERY_MESSAGE_REASONS,
  incidentKey,
} from "./types";

/** Paused from the dashboard (until a time, or forever) or by the source. */
export function isPaused(check: Check, now: Iso): boolean {
  if (check.sourcePaused) return true;
  if (check.pausedUntil === "forever") return true;
  return check.pausedUntil !== null && check.pausedUntil > now;
}

/** Whether new alerts may open for this check at all (spec §8: paused checks produce nothing). */
export function canAlert(check: Check, now: Iso): boolean {
  return check.retiredAt === null && check.missingSince === null && !isPaused(check, now);
}

/**
 * The first occurrence of the check's schedule strictly after `after`.
 * k8s schedules (and gem schedules written as plain cron) are parsed here. A
 * gem schedule croner can't read (Fugit's natural language) steps by the
 * check's interval from its current next_due_at instead.
 */
export function nextOccurrenceAfter(check: Check, after: Iso): Iso | null {
  if (check.scheduleKind !== "cron" || !check.schedule) return null;
  const parsed = parseSchedule(check.schedule, check.timeZone, check.source === "k8s");
  return parsed ? nextOccurrence(parsed.expr, parsed.timeZone, after) : null;
}

/**
 * k8s schedules are strict 5-field cron. Gem schedules are what Fugit
 * accepts: 5 or 6 fields (seconds first) and an optional trailing time zone,
 * as in "0 7 * * * Europe/London". Anything else (Fugit's natural language)
 * returns null: the worker then waits for the gem's next_due_at rather than
 * guessing, because stepping by the smallest gap invents occurrences.
 */
export function parseSchedule(
  schedule: string,
  timeZone: string,
  strict: boolean,
): { expr: string; timeZone: string } | null {
  if (strict) return isValidCron(schedule, timeZone) ? { expr: schedule, timeZone } : null;
  const fields = schedule.trim().split(/\s+/);
  let zone = timeZone;
  if (fields.length === 6 || fields.length === 7) {
    const last = fields[fields.length - 1]!;
    if (/[A-Za-z]+\/[A-Za-z_]+|^UTC$|^Etc\//.test(last) && isValidTimeZone(last)) {
      zone = last;
      fields.pop();
    }
  }
  const expr = fields.join(" ");
  if (fields.length !== 5 && fields.length !== 6) return null;
  return isValidCron(expr, zone, fields.length === 6) ? { expr, timeZone: zone } : null;
}

/**
 * Re-base a check that comes back into evaluation (resume, un-miss, un-stale,
 * un-retire; spec §7.4) so that it sends nothing stale: an overdue next_due_at
 * becomes the source's freshest next-due if that is still ahead, otherwise the
 * next occurrence after now. Interval kind counts from now.
 */
export function rebase(check: Check, now: Iso): Check {
  if (check.scheduleKind === "interval") return { ...check, evalFrom: now };
  if (check.scheduleKind !== "cron") return check;
  if (check.nextDueAt !== null && check.nextDueAt >= now) return check;
  const fromSource = check.sourceNextDueAt !== null && check.sourceNextDueAt > now ? check.sourceNextDueAt : null;
  return { ...check, nextDueAt: fromSource ?? nextOccurrenceAfter(check, now) };
}

/** Incident kinds that are grouped per check: a second open one sends no headline of its own. */
const GROUPED_KINDS: readonly IncidentKind[] = ["late", "stuck", "failing", "unknown_outcome"];

export interface Opened {
  incident: Incident;
  alert: NewAlert | null;
}

export interface OpenArgs {
  check?: Check | null;
  cluster: string;
  namespace: string | null;
  scope: string;
  kind: IncidentKind;
  subject: string;
  now: Iso;
  detail?: Record<string, unknown> | null;
  /** Hold the opening alert until this time (schedule_removed: 10 minutes). */
  notBefore?: Iso;
  /** Other open incidents on the same check: a same-kind one means this one is grouped under it. */
  siblings?: Incident[];
}

export function openIncident(a: OpenArgs): Opened {
  const grouped =
    GROUPED_KINDS.includes(a.kind) && (a.siblings ?? []).some((s) => s.kind === a.kind && s.closedAt === null);
  const incident: Incident = {
    id: crypto.randomUUID(),
    checkKey: a.check?.key ?? null,
    cluster: a.cluster,
    namespace: a.namespace,
    scope: a.scope,
    kind: a.kind,
    subject: a.subject,
    incidentKey: incidentKey(a.scope, a.kind, a.subject),
    openedAt: a.now,
    alertSentAt: null,
    lastReminderAt: null,
    closedAt: null,
    closeReason: null,
    detail: grouped ? { ...(a.detail ?? {}), grouped: true } : (a.detail ?? null),
    version: 0,
  };
  const alert: NewAlert | null = grouped
    ? null
    : { incidentId: incident.id, kind: "open", cluster: a.cluster, namespace: a.namespace, notBefore: a.notBefore ?? a.now };
  return { incident, alert };
}

/**
 * Close an incident. A recovery message is queued only when the opening alert
 * was already sent and the reason calls for one (spec §7.1). An incident whose
 * opening alert is still unsent closes silently, and storage drops that alert.
 */
export function closeIncident(incident: Incident, reason: CloseReason, now: Iso, silent = false): Opened {
  const closed: Incident = { ...incident, closedAt: now, closeReason: reason };
  const alert: NewAlert | null =
    !silent && incident.alertSentAt !== null && RECOVERY_MESSAGE_REASONS.includes(reason)
      ? { incidentId: incident.id, kind: "recovery", cluster: incident.cluster, namespace: incident.namespace, notBefore: now }
      : null;
  return { incident: closed, alert };
}

export const isGrouped = (i: Incident): boolean => i.detail?.grouped === true;

export const REMINDER_SECONDS = 24 * 3600;

/** A reminder is due 24 h after the opening alert or the last reminder. */
export function reminderDue(incident: Incident, now: Iso): boolean {
  if (incident.closedAt !== null || incident.alertSentAt === null) return false;
  const last = incident.lastReminderAt ?? incident.alertSentAt;
  return ms(now) - ms(last) >= REMINDER_SECONDS * 1000;
}

/** Collects one transition: the check as it evolves, plus incident and alert changes. */
export class Transition {
  readonly d = emptyDecision();
  private readonly closed = new Set<string>();
  changed = false;
  constructor(public check: Check, private open: Incident[], private readonly now: Iso) {}

  /** Open incidents not closed by this transition. */
  live(): Incident[] {
    return this.open.filter((i) => !this.closed.has(i.id));
  }

  update(incident: Incident): void {
    this.open = this.open.map((i) => (i.id === incident.id ? incident : i));
    this.d.incidents = [...this.d.incidents.filter((i) => i.id !== incident.id), incident];
  }

  alert(a: NewAlert): void {
    this.d.alerts.push(a);
  }

  /** `silent`: no recovery message, because another alert in this transition says what happened. */
  close(pred: (i: Incident) => boolean, reason: CloseReason, silent = false): void {
    for (const i of this.open) {
      if (i.closedAt !== null || this.closed.has(i.id) || !pred(i)) continue;
      const { incident, alert } = closeIncident(i, reason, this.now, silent);
      this.closed.add(i.id);
      this.d.incidents = [...this.d.incidents.filter((x) => x.id !== i.id), incident];
      if (alert) this.d.alerts.push(alert);
    }
  }

  openFor(kind: IncidentKind, subject: string, detail: Record<string, unknown> | null): void {
    const live = this.live();
    if (live.some((i) => i.kind === kind && i.subject === subject)) return;
    const { incident, alert } = openIncident({
      check: this.check,
      cluster: this.check.cluster,
      namespace: this.check.namespace,
      scope: this.check.key,
      kind,
      subject,
      now: this.now,
      detail,
      siblings: live,
    });
    this.open = [...this.open, incident];
    this.d.incidents.push(incident);
    if (alert) this.d.alerts.push(alert);
  }

  finish(): Decision {
    this.promoteOrphans();
    this.d.checks.push(this.check);
    return this.d;
  }

  /**
   * A grouped incident has no alert of its own. If the incident heading its
   * group (same kind, not grouped) is gone, the oldest open grouped one takes
   * over and gets an opening alert, so it can't stay open silently.
   */
  promoteOrphans(): void {
    const live = this.live();
    for (const kind of new Set(live.filter(isGrouped).map((i) => i.kind))) {
      const sameKind = live.filter((i) => i.kind === kind);
      if (sameKind.some((i) => !isGrouped(i))) continue;
      const heir = [...sameKind].sort((a, b) => (a.openedAt + a.subject < b.openedAt + b.subject ? -1 : 1))[0]!;
      const { grouped: _g, ...rest } = heir.detail ?? {};
      this.update({ ...heir, detail: rest });
      this.alert({ incidentId: heir.id, kind: "open", cluster: heir.cluster, namespace: heir.namespace, notBefore: this.now });
    }
  }
}

