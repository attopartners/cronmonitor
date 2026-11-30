// The minute tick (spec §7, plan 2.4). Every write goes through the fenced
// commit with one try: a check that lost a race is simply evaluated again on
// the next tick.
import { decideIncidentReminders, decideReporterTick, decideTick } from "../domain/tick";
import { addSeconds } from "../domain/time";
import { type Incident, type Reporter, type Source, isEmptyDecision } from "../domain/types";
import { RaceExhausted, StaleRead, commit } from "../store/commit";
import { incidentEntry, loadReporter, loadTickChecks, loadTickSnapshots, toIncident } from "../store/load";
import { REPORTER_COLUMNS, fromRow } from "../store/rows";
import { applyRetire } from "../store/source";
import { RETIRE_AFTER_SECONDS } from "../domain/sync";

export interface TickStats {
  checks: number;
  committed: number;
  lostRaces: number;
  errors: number;
}

async function tryCommit(fn: () => Promise<unknown>, stats: TickStats): Promise<void> {
  try {
    await fn();
    stats.committed++;
  } catch (err) {
    if (err instanceof StaleRead || err instanceof RaceExhausted) stats.lostRaces++;
    else throw err;
  }
}

export async function evaluate(db: D1Database, now: string): Promise<TickStats> {
  const stats: TickStats = { checks: 0, committed: 0, lostRaces: 0, errors: 0 };

  // Reporters: stale after 10 minutes without a report.
  const reporters = (await db.prepare("SELECT * FROM reporters").all()).results.map((r) => fromRow<Reporter>(REPORTER_COLUMNS, r));
  const stale = new Set<string>();
  const reporterVersions = new Map<string, number>();
  const lastReports = new Map<string, string | null>();
  for (const r of reporters) {
    const { reporter, quiet, readSet } = await loadReporter(db, r.cluster);
    if (!reporter) continue;
    const d = decideReporterTick(reporter, quiet, now);
    if (!isEmptyDecision(d)) await tryCommit(() => commit(db, readSet, d, now), stats);
    reporterVersions.set(r.cluster, reporter.version + (isEmptyDecision(d) ? 0 : 1));
    lastReports.set(r.cluster, reporter.lastReportAt);
    if (reporter.staleSince !== null || d.reporters.some((x) => x.staleSince !== null)) stale.add(r.cluster);
  }

  // Checks: a handful of queries for all of them, then a commit only where something changed.
  const checks = await loadTickChecks(db);
  stats.checks = checks.length;
  for (const { snap, readSet } of await loadTickSnapshots(db, checks, stale, reporterVersions, lastReports)) {
    try {
      const d = decideTick(snap, now);
      if (!isEmptyDecision(d)) await tryCommit(() => commit(db, readSet, d, now), stats);
    } catch (err) {
      // One bad check mustn't stop the tick for every other one.
      stats.errors++;
      console.error(JSON.stringify({ event: "tick_check_failed", check: snap.check.key, error: String((err as Error)?.stack ?? err) }));
    }
  }

  // Sources with checks missing for 7 days: retire them.
  const due = await db
    .prepare("SELECT DISTINCT cluster, namespace, source FROM checks WHERE retired_at IS NULL AND missing_since <= ?1")
    .bind(addSeconds(now, -RETIRE_AFTER_SECONDS))
    .all<{ cluster: string; namespace: string; source: Source }>();
  // Plus sources whose schedule_removed is still open with nothing left
  // missing: the last missing check was retired from the dashboard.
  const orphaned = await db
    .prepare(
      `SELECT i.cluster, i.namespace, substr(i.scope, length(i.cluster) + length(i.namespace) + 3) AS source
       FROM incidents i WHERE i.kind = 'schedule_removed' AND i.closed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM checks c WHERE c.cluster = i.cluster AND c.namespace = i.namespace
                         AND i.scope = c.cluster || '/' || c.namespace || '/' || c.source
                         AND c.missing_since IS NOT NULL AND c.retired_at IS NULL)`,
    )
    .all<{ cluster: string; namespace: string; source: Source }>();
  for (const s of [...due.results, ...orphaned.results]) await tryCommit(() => applyRetire(db, s.cluster, s.namespace, s.source, now), stats);

  // Reminders for source- and cluster-level incidents.
  const sourceLevel = (await db.prepare("SELECT * FROM incidents WHERE check_key IS NULL AND closed_at IS NULL").all()).results.map(toIncident);
  for (const i of sourceLevel) {
    const d = decideIncidentReminders([i], now);
    if (!isEmptyDecision(d)) await tryCommit(() => commit(db, [incidentEntry(i as Incident)], d, now), stats);
  }

  await prune(db, now);
  await db.prepare("INSERT INTO meta (key, value) VALUES ('last_tick_at', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(now).run();
  return stats;
}

/** Spec §5: attempts after 30 days, syncs after 7, closed incidents (and their alerts) after 90. */
export async function prune(db: D1Database, now: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM attempts WHERE started_at < ?1").bind(addSeconds(now, -30 * 86400)),
    db.prepare("DELETE FROM syncs WHERE received_at < ?1").bind(addSeconds(now, -7 * 86400)),
    db.prepare("DELETE FROM alerts WHERE incident_id IN (SELECT id FROM incidents WHERE closed_at < ?1)").bind(addSeconds(now, -90 * 86400)),
    db.prepare("DELETE FROM incidents WHERE closed_at < ?1").bind(addSeconds(now, -90 * 86400)),
    db.prepare("DELETE FROM audit WHERE at < ?1").bind(addSeconds(now, -365 * 86400)),
  ]);
}
