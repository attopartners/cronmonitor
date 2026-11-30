// Readers. Each returns a domain snapshot plus the readSet it was read as:
// every row loaded at its version, and every key looked up and not found.
import type { CheckSnapshot } from "../domain/ping";
import type { SourceSnapshot } from "../domain/sync";
import type { TickSnapshot, Unresolved } from "../domain/tick";
import { type Attempt, type Check, type Incident, type Reporter, type Source, type SourceRow, sourceScope } from "../domain/types";
import type { ReadSet } from "./commit";
import { ATTEMPT_COLUMNS, CHECK_COLUMNS, INCIDENT_COLUMNS, REPORTER_COLUMNS, SOURCE_COLUMNS, fromRow } from "./rows";

type Row = Record<string, unknown>;
const toCheck = (r: Row) => fromRow<Check>(CHECK_COLUMNS, r);
const toAttempt = (r: Row) => fromRow<Attempt>(ATTEMPT_COLUMNS, r);
const toIncident = (r: Row) => fromRow<Incident>(INCIDENT_COLUMNS, r);

export const checkEntry = (c: Check) => ({ t: "check" as const, k: c.key, v: c.version });
export const incidentEntry = (i: Incident) => ({ t: "incident" as const, k: i.id, v: i.version });

/** The snapshot a ping on `key` reads (plan 1.8). */
export async function loadCheckSnapshot(
  db: D1Database,
  key: string,
  attemptId: string,
  jid: string | null,
): Promise<{ snap: CheckSnapshot; readSet: ReadSet }> {
  const [checkRes, attemptRes, jidRes, openRes] = await db.batch([
    db.prepare("SELECT * FROM checks WHERE key = ?1").bind(key),
    db.prepare("SELECT * FROM attempts WHERE check_key = ?1 AND attempt_id = ?2").bind(key, attemptId),
    db.prepare("SELECT * FROM attempts WHERE check_key = ?1 AND jid = ?2 AND finished_at IS NULL AND attempt_id <> ?3").bind(key, jid, attemptId),
    db.prepare("SELECT * FROM incidents WHERE check_key = ?1 AND closed_at IS NULL").bind(key),
  ]);
  const check = (checkRes!.results[0] as Row | undefined) ? toCheck(checkRes!.results[0] as Row) : null;
  const open = (openRes!.results as Row[]).map(toIncident);
  const snap: CheckSnapshot = {
    check,
    attempt: attemptRes!.results[0] ? toAttempt(attemptRes!.results[0] as Row) : null,
    sameJid: jid === null ? [] : (jidRes!.results as Row[]).map(toAttempt),
    open,
  };
  // Attempts are covered by the check's version: every attempt write bumps it.
  const readSet: ReadSet = [check ? checkEntry(check) : { t: "check-", k: key }, ...open.map(incidentEntry)];
  return { snap, readSet };
}

/** The snapshot a sync of one source reads: the whole source (plan 1.9). */
export async function loadSourceSnapshot(
  db: D1Database,
  cluster: string,
  namespace: string,
  source: Source,
  listedJobKeys: string[],
): Promise<{ snap: SourceSnapshot; readSet: ReadSet }> {
  const scope = sourceScope(cluster, namespace, source);
  const [srcRes, checksRes, removedRes, checkIncRes] = await db.batch([
    db.prepare("SELECT * FROM sources WHERE cluster = ?1 AND namespace = ?2 AND source = ?3").bind(cluster, namespace, source),
    db.prepare("SELECT * FROM checks WHERE cluster = ?1 AND namespace = ?2 AND source = ?3").bind(cluster, namespace, source),
    db.prepare("SELECT * FROM incidents WHERE scope = ?1 AND kind = 'schedule_removed' AND closed_at IS NULL").bind(scope),
    db.prepare(
      `SELECT i.* FROM incidents i JOIN checks c ON c.key = i.check_key
       WHERE c.cluster = ?1 AND c.namespace = ?2 AND c.source = ?3 AND i.closed_at IS NULL`,
    ).bind(cluster, namespace, source),
  ]);
  const src = srcRes!.results[0] ? fromRow<SourceRow>(SOURCE_COLUMNS, srcRes!.results[0] as Row) : null;
  const checks = (checksRes!.results as Row[]).map(toCheck);
  const removed = removedRes!.results[0] ? toIncident(removedRes!.results[0] as Row) : null;
  const checkIncidents = (checkIncRes!.results as Row[]).map(toIncident);
  const have = new Set(checks.map((c) => c.jobKey));
  const readSet: ReadSet = [
    src ? { t: "source", c: cluster, n: namespace, s: source, v: src.version } : { t: "source-", c: cluster, n: namespace, s: source },
    ...checks.map(checkEntry),
    ...listedJobKeys.filter((k) => !have.has(k)).map((k) => ({ t: "check-" as const, k: `${scope}/${k}` })),
    removed ? incidentEntry(removed) : { t: "open-", k: `${scope}|schedule_removed|` },
    ...checkIncidents.map(incidentEntry),
  ];
  return { snap: { source: src, checks, removed, checkIncidents }, readSet };
}

/**
 * Checks the tick evaluates: not retired, not missing, not unregistered
 * (spec §7). Paused ones are included so an expired pause can resume.
 */
export async function loadTickChecks(db: D1Database): Promise<Check[]> {
  const res = await db
    .prepare("SELECT * FROM checks WHERE retired_at IS NULL AND missing_since IS NULL AND schedule_kind IS NOT NULL")
    .all<Row>();
  return res.results.map(toCheck);
}

/**
 * Tick snapshots for many checks at once, with a fixed number of queries.
 * Attempts are read only through the partial index of unresolved ones and by
 * (check_key, occurrence) lookups: never a scan of all attempts (plan 2.4).
 */
export async function loadTickSnapshots(
  db: D1Database,
  checks: Check[],
  staleClusters: Set<string>,
  /** Reporter row versions by cluster: a k8s check's evaluation depends on its staleness. */
  reporterVersions: Map<string, number> = new Map(),
  reporterLastReportAt: Map<string, string | null> = new Map(),
): Promise<{ snap: TickSnapshot; readSet: ReadSet }[]> {
  if (checks.length === 0) return [];
  const keys = JSON.stringify(checks.map((c) => c.key));
  const scheduled = JSON.stringify(
    checks.filter((c) => c.source === "k8s" && c.lastScheduledAt).map((c) => [c.key, c.lastScheduledAt]),
  );
  const [openRes, candRes, seenRes] = await db.batch([
    db.prepare("SELECT i.* FROM incidents i JOIN json_each(?1) k ON i.check_key = k.value WHERE i.closed_at IS NULL").bind(keys),
    // Occurrences with an unfinished or non-final attempt (partial index), then
    // whether any attempt of each resolved it, and its first start.
    db.prepare(
      `WITH cand AS (
         SELECT DISTINCT a.check_key, a.occurrence FROM attempts a JOIN json_each(?1) k ON a.check_key = k.value
         WHERE a.outcome = 'running' OR (a.outcome = 'failure' AND a.final = 0))
       SELECT c.check_key, c.occurrence, min(a.started_at) AS first_started_at,
              max(a.outcome = 'success' OR (a.outcome = 'failure' AND a.final = 1)) AS resolved
       FROM cand c JOIN attempts a ON a.check_key = c.check_key AND a.occurrence = c.occurrence
       GROUP BY c.check_key, c.occurrence`,
    ).bind(keys),
    db.prepare(
      `SELECT s.value ->> '$[0]' AS check_key FROM json_each(?1) s
       WHERE EXISTS (SELECT 1 FROM attempts a WHERE a.check_key = s.value ->> '$[0]' AND a.occurrence = s.value ->> '$[1]')`,
    ).bind(scheduled),
  ]);

  const open = new Map<string, Incident[]>();
  for (const r of openRes!.results as Row[]) {
    const i = toIncident(r);
    open.set(i.checkKey!, [...(open.get(i.checkKey!) ?? []), i]);
  }
  const unresolved = new Map<string, Unresolved[]>();
  for (const r of candRes!.results as Row[]) {
    if (r.resolved) continue;
    const k = r.check_key as string;
    unresolved.set(k, [...(unresolved.get(k) ?? []), { occurrence: r.occurrence as string, firstStartedAt: r.first_started_at as string }]);
  }
  const seen = new Set((seenRes!.results as Row[]).map((r) => r.check_key as string));

  // Closed stuck / unknown_outcome incidents for the candidate subjects: never reopened.
  const candidateKeys: string[] = [];
  for (const c of checks) {
    for (const u of unresolved.get(c.key) ?? []) candidateKeys.push(`${c.key}|stuck|${u.occurrence}`);
    if (c.lastScheduledAt) candidateKeys.push(`${c.key}|unknown_outcome|${c.lastScheduledAt}`);
  }
  const closedRes = candidateKeys.length
    ? await db
        .prepare("SELECT DISTINCT incident_key FROM incidents JOIN json_each(?1) k ON incident_key = k.value WHERE closed_at IS NOT NULL")
        .bind(JSON.stringify(candidateKeys))
        .all<Row>()
    : { results: [] as Row[] };
  const closed = new Set(closedRes.results.map((r) => r.incident_key as string));

  return checks.map((check) => {
    const o = open.get(check.key) ?? [];
    return {
      snap: {
        check,
        open: o,
        unresolved: unresolved.get(check.key) ?? [],
        scheduledSeen: seen.has(check.key),
        closedKeys: closed,
        stale: check.source === "k8s" && staleClusters.has(check.cluster),
        reporterLastReportAt: check.source === "k8s" ? (reporterLastReportAt.get(check.cluster) ?? null) : undefined,
      },
      readSet: [
        checkEntry(check),
        ...o.map(incidentEntry),
        ...(check.source === "k8s" && reporterVersions.has(check.cluster)
          ? [{ t: "reporter" as const, k: check.cluster, v: reporterVersions.get(check.cluster)! }]
          : []),
      ],
    };
  });
}

export async function loadReporter(db: D1Database, cluster: string): Promise<{ reporter: Reporter | null; quiet: Incident | null; readSet: ReadSet }> {
  const [rRes, qRes] = await db.batch([
    db.prepare("SELECT * FROM reporters WHERE cluster = ?1").bind(cluster),
    db.prepare("SELECT * FROM incidents WHERE scope = ?1 AND kind = 'reporter_quiet' AND closed_at IS NULL").bind(cluster),
  ]);
  const reporter = rRes!.results[0] ? fromRow<Reporter>(REPORTER_COLUMNS, rRes!.results[0] as Row) : null;
  const quiet = qRes!.results[0] ? toIncident(qRes!.results[0] as Row) : null;
  return {
    reporter,
    quiet,
    readSet: [
      reporter ? { t: "reporter", k: cluster, v: reporter.version } : { t: "reporter-", k: cluster },
      quiet ? incidentEntry(quiet) : { t: "open-", k: `${cluster}|reporter_quiet|` },
    ],
  };
}

export { toAttempt, toCheck, toIncident };
