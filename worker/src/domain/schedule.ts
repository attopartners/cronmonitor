import { Cron } from "croner";
import { type Iso, iso } from "./time";
import type { ScheduleKind } from "./types";

/** A cron expression with no occurrence in this many days is manual-only (spec §7.3). */
export const MANUAL_HORIZON_DAYS = 366;

function cron(expr: string, timeZone: string | null | undefined, seconds = false): Cron {
  // k8s CronJobs use 5-field expressions with vixie-style OR of day-of-month
  // and day-of-week, which is croner's default. A CronJob with no timeZone
  // runs in the controller's zone, which on EKS is UTC.
  return new Cron(expr, { timezone: timeZone || "UTC", paused: true, mode: seconds ? "6-part" : "5-part" });
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function isValidCron(expr: string, timeZone?: string | null, seconds = false): boolean {
  if (timeZone && !isValidTimeZone(timeZone)) return false;
  try {
    cron(expr, timeZone, seconds);
    return true;
  } catch {
    return false;
  }
}

/** The first occurrence strictly after `after`, or null if there is none. */
export function nextOccurrence(expr: string, timeZone: string | null, after: Iso): Iso | null {
  const next = cron(expr, timeZone, expr.trim().split(/\s+/).length === 6).nextRun(new Date(after));
  return next ? iso(next) : null;
}

/** The latest occurrence at or before `at`, or null. */
export function previousOccurrence(expr: string, timeZone: string | null, at: Iso): Iso | null {
  // previousRuns looks strictly before its reference, so start one millisecond later.
  const ref = new Date(Date.parse(at) + 1);
  const [prev] = cron(expr, timeZone).previousRuns(1, ref);
  return prev ? iso(prev) : null;
}

/**
 * The smallest gap, in seconds, among the next five occurrences after `from`
 * (spec §7.2). null when the expression has fewer than two upcoming occurrences.
 */
export function intervalSeconds(expr: string, timeZone: string | null, from: Iso): number | null {
  const runs = cron(expr, timeZone).nextRuns(5, new Date(from));
  if (runs.length < 2) return null;
  let smallest = Infinity;
  for (let i = 1; i < runs.length; i++) smallest = Math.min(smallest, (runs[i]!.getTime() - runs[i - 1]!.getTime()) / 1000);
  return smallest;
}

/** 'manual' when there is no occurrence within MANUAL_HORIZON_DAYS of `now`. */
export function classify(expr: string, timeZone: string | null, now: Iso): Exclude<ScheduleKind, "interval"> {
  const next = nextOccurrence(expr, timeZone, now);
  if (next === null) return "manual";
  return Date.parse(next) - Date.parse(now) > MANUAL_HORIZON_DAYS * 86400_000 ? "manual" : "cron";
}
