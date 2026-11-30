// Read models for the dashboard pages.
import { thresholds } from "../domain/thresholds";
import type { Attempt, Check, Incident, Reporter } from "../domain/types";
import { toAttempt, toCheck, toIncident } from "../store/load";
import { REPORTER_COLUMNS, fromRow } from "../store/rows";

export type CheckState = "ok" | "late" | "stuck" | "failing" | "unknown" | "unsupported" | "paused" | "missing" | "retired" | "unregistered";

export function stateOf(c: Check, open: Incident[], now: string): CheckState {
  if (c.retiredAt) return "retired";
  if (c.missingSince) return "missing";
  if (c.scheduleKind === null) return "unregistered";
  const paused = c.sourcePaused || c.pausedUntil === "forever" || (c.pausedUntil !== null && c.pausedUntil > now);
  // No runs are reported, so late/stuck/unknown would only say "no pings" (spec §9.2).
  if (c.sourceInfo?.unsupported) return paused ? "paused" : "unsupported";
  for (const k of ["failing", "stuck", "late", "unknown_outcome"] as const)
    if (open.some((i) => i.kind === k)) return k === "unknown_outcome" ? "unknown" : k;
  if (paused) return "paused";
  return "ok";
}

/** How many recent attempts the overview's run strip shows per check. */
export const STRIP_RUNS = 24;

/** The newest attempts per check, the strip's window. Retries share an occurrence, so order within it too. */
const STRIP_SQL = (where: string) =>
  `SELECT a.* FROM checks c JOIN attempts a ON a.rowid IN (
     SELECT rowid FROM attempts WHERE check_key = c.key
     ORDER BY occurrence DESC, started_at DESC, attempt_id DESC LIMIT ?1)
   ${where} ORDER BY a.check_key, a.occurrence, a.started_at, a.attempt_id`;

export async function overview(db: D1Database) {
  const [checks, open, recent] = await db.batch([
    db.prepare("SELECT * FROM checks ORDER BY cluster, namespace, source, job_key"),
    db.prepare("SELECT * FROM incidents WHERE closed_at IS NULL ORDER BY opened_at DESC"),
    // Driven from checks so each lookup is a short walk of attempts_by_occurrence,
    // never a scan of the 30 days of attempts kept.
    db.prepare(STRIP_SQL("")).bind(STRIP_RUNS),
  ]);
  const runs: Record<string, Attempt[]> = {};
  for (const a of (recent!.results as Record<string, unknown>[]).map(toAttempt)) (runs[a.checkKey] ??= []).push(a);
  return {
    checks: (checks!.results as Record<string, unknown>[]).map(toCheck),
    open: (open!.results as Record<string, unknown>[]).map(toIncident),
    runs,
  };
}

export async function checkPage(db: D1Database, key: string) {
  const [c, attempts, incidents, strip] = await db.batch([
    db.prepare("SELECT * FROM checks WHERE key = ?1").bind(key),
    db.prepare("SELECT * FROM attempts WHERE check_key = ?1 ORDER BY started_at DESC LIMIT 50").bind(key),
    db.prepare("SELECT * FROM incidents WHERE check_key = ?1 ORDER BY closed_at IS NOT NULL, opened_at DESC LIMIT 50").bind(key),
    db.prepare(STRIP_SQL("WHERE c.key = ?2")).bind(STRIP_RUNS, key),
  ]);
  const row = c!.results[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  const check = toCheck(row);
  return {
    check,
    thresholds: thresholds(check),
    attempts: (attempts!.results as Record<string, unknown>[]).map(toAttempt) as Attempt[],
    incidents: (incidents!.results as Record<string, unknown>[]).map(toIncident),
    runs: (strip!.results as Record<string, unknown>[]).map(toAttempt) as Attempt[],
  };
}

/** "example-app-sidekiq-7d9f6c8b5-x2x9q" → "example-app-sidekiq": the pod's Deployment. */
export function deploymentPrefix(hostname: string): string {
  const parts = hostname.split("-");
  return parts.length > 2 ? parts.slice(0, -2).join("-") : hostname;
}

export interface IdentityWarning {
  scope: string;
  prefixes: string[];
}

export async function health(db: D1Database, now: string) {
  const hourAgo = new Date(Date.parse(now) - 3600_000).toISOString();
  const [meta, reporters, dead, syncs, warned] = await db.batch([
    db.prepare("SELECT key, value FROM meta"),
    db.prepare("SELECT * FROM reporters ORDER BY cluster"),
    db.prepare(
      `SELECT a.id, a.kind, a.cluster, a.namespace, a.dead_at, a.last_error, i.kind AS incident_kind, i.scope
       FROM alerts a JOIN incidents i ON i.id = a.incident_id WHERE a.dead_at IS NOT NULL ORDER BY a.dead_at DESC LIMIT 100`,
    ),
    db.prepare(
      "SELECT DISTINCT cluster, namespace, source, hostname FROM syncs WHERE received_at >= ?1 AND source <> 'k8s' AND hostname IS NOT NULL",
    ).bind(hourAgo),
    db.prepare("SELECT key, source_info FROM checks WHERE source_info LIKE '%\"warnings\":[\"%' AND retired_at IS NULL"),
  ]);
  const m = new Map((meta!.results as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  const byScope = new Map<string, Set<string>>();
  for (const r of syncs!.results as { cluster: string; namespace: string; source: string; hostname: string }[]) {
    const scope = `${r.cluster}/${r.namespace}/${r.source}`;
    if (!byScope.has(scope)) byScope.set(scope, new Set());
    byScope.get(scope)!.add(deploymentPrefix(r.hostname));
  }
  const identity: IdentityWarning[] = [...byScope]
    .filter(([, p]) => p.size > 1)
    .map(([scope, p]) => ({ scope, prefixes: [...p].sort() }));
  return {
    lastTickAt: m.get("last_tick_at") ?? null,
    watchdog: m.has("watchdog") ? (JSON.parse(m.get("watchdog")!) as { at: string; status: string }) : null,
    reporters: (reporters!.results as Record<string, unknown>[]).map((r) => fromRow<Reporter>(REPORTER_COLUMNS, r)),
    dead: dead!.results as { id: string; kind: string; cluster: string; namespace: string | null; dead_at: string; last_error: string | null; incident_kind: string; scope: string }[],
    identity,
    historyWarnings: (warned!.results as { key: string; source_info: string }[]).map((r) => ({
      key: r.key,
      warnings: (JSON.parse(r.source_info).warnings ?? []) as string[],
    })),
  };
}
