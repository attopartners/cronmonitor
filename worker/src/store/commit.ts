// The one commit primitive every writer uses (plan 1.8).
//
// A decision is computed from rows the writer read. commit() writes it in one
// D1 batch whose first statement asserts that every one of those rows is still
// at the version it was read at, and that every key read as absent is still
// absent. If not, the CHECK on fence_asserts fails, the statement errors, and
// D1 rolls the whole batch back (test/store-rollback.test.ts). Every write
// bumps the versions of the rows it touches, so a writer that read before
// another's commit is always rejected, in either order.
//
// Behind that, as defence in depth: check upserts are conditional on the read
// version and stamp a per-commit token into last_transition, and every other
// statement of a check-scoped commit is conditional on that token (spec §7.5).
// Attempt upserts may only close or promote an existing row.

import { type Decision, isEmptyDecision } from "../domain/types";
import {
  ATTEMPT_COLUMNS,
  CHECK_COLUMNS,
  INCIDENT_COLUMNS,
  REPORTER_COLUMNS,
  SOURCE_COLUMNS,
  columnNames,
  toValues,
} from "./rows";

/** A row the decision was computed from, or a key that was read as absent. */
export type ReadEntry =
  | { t: "check"; k: string; v: number }
  | { t: "check-"; k: string }
  | { t: "incident"; k: string; v: number }
  | { t: "open-"; k: string } // no open incident with this incident_key
  | { t: "source"; c: string; n: string; s: string; v: number }
  | { t: "source-"; c: string; n: string; s: string }
  | { t: "reporter"; k: string; v: number }
  | { t: "reporter-"; k: string };

export type ReadSet = ReadEntry[];

/** The fence was violated: another writer committed first. Re-read and recompute. */
export class StaleRead extends Error {
  constructor(cause: unknown) {
    super("stale read: another writer committed first", { cause });
  }
}

const FENCE_SQL = `
INSERT INTO fence_asserts (ok)
SELECT (
  SELECT count(*) FROM json_each(?1) r WHERE CASE r.value ->> '$.t'
    WHEN 'check' THEN EXISTS (SELECT 1 FROM checks WHERE key = r.value ->> '$.k' AND version = r.value ->> '$.v')
    WHEN 'check-' THEN NOT EXISTS (SELECT 1 FROM checks WHERE key = r.value ->> '$.k')
    WHEN 'incident' THEN EXISTS (SELECT 1 FROM incidents WHERE id = r.value ->> '$.k' AND version = r.value ->> '$.v')
    WHEN 'open-' THEN NOT EXISTS (SELECT 1 FROM incidents WHERE incident_key = r.value ->> '$.k' AND closed_at IS NULL)
    WHEN 'source' THEN EXISTS (SELECT 1 FROM sources WHERE cluster = r.value ->> '$.c' AND namespace = r.value ->> '$.n'
                                 AND source = r.value ->> '$.s' AND version = r.value ->> '$.v')
    WHEN 'source-' THEN NOT EXISTS (SELECT 1 FROM sources WHERE cluster = r.value ->> '$.c' AND namespace = r.value ->> '$.n'
                                      AND source = r.value ->> '$.s')
    WHEN 'reporter' THEN EXISTS (SELECT 1 FROM reporters WHERE cluster = r.value ->> '$.k' AND version = r.value ->> '$.v')
    WHEN 'reporter-' THEN NOT EXISTS (SELECT 1 FROM reporters WHERE cluster = r.value ->> '$.k')
    ELSE 0 END
) = ?2`;

export function fenceStatement(db: D1Database, readSet: ReadSet): D1PreparedStatement {
  return db.prepare(FENCE_SQL).bind(JSON.stringify(readSet), readSet.length);
}

const placeholders = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `?${i + from}`).join(", ");

function upsertSql(table: string, cols: string[], conflict: string[], update: string[], extra = ""): string {
  const set = update.map((c) => `${c} = excluded.${c}`).join(", ");
  return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders(cols.length)})
          ON CONFLICT (${conflict.join(", ")}) DO UPDATE SET ${set}${extra}`;
}

const CHECK_COLS = columnNames(CHECK_COLUMNS);
const CHECK_UPDATE = CHECK_COLS.filter((c) => c !== "key" && c !== "version" && c !== "first_seen_at");
const ATTEMPT_COLS = columnNames(ATTEMPT_COLUMNS);
const INCIDENT_COLS = columnNames(INCIDENT_COLUMNS);
const SOURCE_COLS = columnNames(SOURCE_COLUMNS);
const REPORTER_COLS = columnNames(REPORTER_COLUMNS);

/** Commit `d` if nothing in `readSet` changed; throws StaleRead otherwise. */
export async function commit(
  db: D1Database,
  readSet: ReadSet,
  d: Decision,
  now: string,
  extra: D1PreparedStatement[] = [],
): Promise<void> {
  const token = crypto.randomUUID();
  const stmts: D1PreparedStatement[] = [fenceStatement(db, readSet)];

  // Token guard for check-scoped commits (defence in depth, §7.5).
  const anchor = d.checks[0]?.key ?? null;
  const guard = anchor === null ? "1" : `EXISTS (SELECT 1 FROM checks WHERE key = '${anchor.replaceAll("'", "''")}' AND last_transition = '${token}')`;

  for (const c of d.checks) {
    const values = toValues(CHECK_COLUMNS, { ...c, lastTransition: token });
    const versionIdx = CHECK_COLS.indexOf("version") + 1;
    stmts.push(
      db.prepare(
        upsertSql("checks", CHECK_COLS, ["key"], CHECK_UPDATE, `, version = checks.version + 1 WHERE checks.version = ?${versionIdx}`),
      ).bind(...values),
    );
  }

  for (const a of d.attempts) {
    // Only close (start → terminal) or promote (non-final → final failure) an existing row.
    stmts.push(
      db.prepare(
        `INSERT INTO attempts (${ATTEMPT_COLS.join(", ")}) SELECT ${placeholders(ATTEMPT_COLS.length)} WHERE ${guard}
         ON CONFLICT (check_key, attempt_id) DO UPDATE SET
           finished_at = excluded.finished_at, outcome = excluded.outcome, final = excluded.final, error = excluded.error
         WHERE attempts.finished_at IS NULL
            OR (attempts.outcome = 'failure' AND attempts.final = 0 AND excluded.outcome = 'failure' AND excluded.final = 1)`,
      ).bind(...toValues(ATTEMPT_COLUMNS, a)),
    );
  }

  for (const i of d.incidents) {
    stmts.push(
      db.prepare(
        `INSERT INTO incidents (${INCIDENT_COLS.join(", ")}) SELECT ${placeholders(INCIDENT_COLS.length)} WHERE ${guard}
         ON CONFLICT (id) DO UPDATE SET ${INCIDENT_COLS.filter((c) => c !== "id" && c !== "version").map((c) => `${c} = excluded.${c}`).join(", ")},
           version = incidents.version + 1`,
      ).bind(...toValues(INCIDENT_COLUMNS, i)),
    );
    if (i.closedAt !== null) {
      // An opening alert or reminder still unsent (and not being sent) is dropped:
      // an incident that opened and closed before its alert went out sends nothing.
      stmts.push(
        db.prepare(
          `UPDATE alerts SET dropped_at = ?2 WHERE incident_id = ?1 AND kind <> 'recovery' AND sent_at IS NULL
             AND dropped_at IS NULL AND dead_at IS NULL AND (claimed_until IS NULL OR claimed_until < ?2) AND ${guard}`,
        ).bind(i.id, now),
      );
    }
  }

  for (const a of d.alerts) {
    stmts.push(
      db.prepare(
        `INSERT INTO alerts (id, incident_id, kind, cluster, namespace, created_at, next_attempt_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${guard}`,
      ).bind(crypto.randomUUID(), a.incidentId, a.kind, a.cluster, a.namespace, now, a.notBefore),
    );
  }

  for (const s of d.sources)
    stmts.push(
      db.prepare(
        upsertSql("sources", SOURCE_COLS, ["cluster", "namespace", "source"], ["last_sync_at", "last_revision", "last_hostname"], ", version = sources.version + 1"),
      ).bind(...toValues(SOURCE_COLUMNS, s)),
    );

  for (const r of d.reporters)
    stmts.push(
      db.prepare(
        upsertSql("reporters", REPORTER_COLS, ["cluster"], ["last_report_at", "stale_since", "last_counts", "last_skipped"], ", version = reporters.version + 1"),
      ).bind(...toValues(REPORTER_COLUMNS, r)),
    );

  for (const s of d.syncs)
    stmts.push(
      db.prepare(
        `INSERT INTO syncs (cluster, namespace, source, received_at, revision, hostname, boot, job_keys) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      ).bind(s.cluster, s.namespace, s.source, s.receivedAt, s.revision, s.hostname, s.boot ? 1 : 0, JSON.stringify(s.jobKeys)),
    );

  stmts.push(...extra);
  stmts.push(db.prepare("DELETE FROM fence_asserts"));

  try {
    await db.batch(stmts);
  } catch (err) {
    if (isConflict(err)) throw new StaleRead(err);
    throw err;
  }
}

/** A fence failure, or a unique index (one open incident, one alert per kind) hit by a racing writer. */
export function isConflict(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? err);
  return /CHECK constraint failed: ok = 1|CHECK constraint failed: fence_asserts|UNIQUE constraint failed: (incidents\.incident_key|alerts\.incident_id)/.test(msg);
}

/** Thrown when a writer lost the race on every retry; ingest answers 503. */
export class RaceExhausted extends Error {}

/**
 * Read, decide and commit, re-reading on a lost race (plan 1.8: ingest 3×).
 * `step` reads a snapshot and returns the readSet and the decision; an empty
 * decision commits nothing.
 */
export async function transact(
  db: D1Database,
  step: () => Promise<{ readSet: ReadSet; decision: Decision; now: string; extra?: D1PreparedStatement[] }>,
  tries = 3,
): Promise<Decision> {
  let last: unknown;
  for (let n = 0; n < tries; n++) {
    const { readSet, decision, now, extra = [] } = await step();
    if (isEmptyDecision(decision) && extra.length === 0) return decision;
    try {
      await commit(db, readSet, decision, now, extra);
      return decision;
    } catch (err) {
      if (!(err instanceof StaleRead)) throw err;
      last = err;
    }
  }
  throw new RaceExhausted("lost the race on every retry", { cause: last });
}

