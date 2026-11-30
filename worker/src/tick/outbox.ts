// The outbox (spec §8, plan 2.5). Alerts are rows written in the incident's
// own batch; this sends them, grouped per (cluster, namespace), once a tick.
//
// Delivery protocol:
//  1. Claim: claimed_until = now + 2 min with a fresh token, only where the
//     alert is unsent and unclaimed (or the claim expired). Two overlapping
//     ticks can't both claim one alert.
//  2. Send one Slack post per group.
//  3. Record, per alert, in one fenced batch on the incident row: sent_at,
//     the incident's alert_sent_at, and a recovery alert if the incident has
//     meanwhile closed (domain/delivery.ts). A lost race re-reads and retries.
// A failed post is retried with backoff for 24 h, then marked dead.
import { BACKOFF_SECONDS, DEAD_AFTER_SECONDS, decideDelivered } from "../domain/delivery";
import { addSeconds, ms } from "../domain/time";
import type { AlertKind } from "../domain/types";
import { transact } from "../store/commit";
import { incidentEntry, toCheck, toIncident } from "../store/load";
import { type AlertItem, post, render } from "./slack";

export const CLAIM_SECONDS = 120;

export interface OutboxResult {
  sent: number;
  failed: number;
  dropped: number;
  dead: number;
}

interface Claimed {
  id: string;
  kind: AlertKind;
  incident_id: string;
  cluster: string;
  namespace: string | null;
  created_at: string;
  send_attempts: number;
}

export async function flushOutbox(
  db: D1Database,
  opts: {
    webhook: string | undefined;
    baseUrl: string;
    now: string;
    fetchFn?: typeof fetch;
    recordNow?: () => string;
    /** Test seam: runs between the record step's read and its commit. */
    afterRecordRead?: () => Promise<void>;
  },
): Promise<OutboxResult> {
  const { now } = opts;
  const out: OutboxResult = { sent: 0, failed: 0, dropped: 0, dead: 0 };
  if (!opts.webhook) return out; // nothing to send to; alerts wait

  // 1. Claim. An alert whose earlier claim expired with its token still set
  // was claimed, maybe posted, and never recorded (the tick died, or the
  // record step failed): it may already be in Slack.
  const token = crypto.randomUUID();
  const maybeSent = new Set(
    (
      await db
        .prepare("SELECT id FROM alerts WHERE sent_at IS NULL AND claim_token IS NOT NULL AND claimed_until < ?1 AND dropped_at IS NULL AND dead_at IS NULL")
        .bind(now)
        .all<{ id: string }>()
    ).results.map((r) => r.id),
  );
  await db
    .prepare(
      `UPDATE alerts SET claimed_until = ?1, claim_token = ?2
       WHERE sent_at IS NULL AND dropped_at IS NULL AND dead_at IS NULL AND next_attempt_at <= ?3
         AND (claimed_until IS NULL OR claimed_until < ?3)`,
    )
    .bind(addSeconds(now, CLAIM_SECONDS), token, now)
    .run();
  const claimed = (await db.prepare("SELECT * FROM alerts WHERE claim_token = ?1 ORDER BY created_at").bind(token).all<Claimed>()).results;
  if (claimed.length === 0) return out;

  const ids = JSON.stringify([...new Set(claimed.map((a) => a.incident_id))]);
  const [incRes, checkRes] = await db.batch([
    db.prepare("SELECT i.* FROM incidents i JOIN json_each(?1) k ON i.id = k.value").bind(ids),
    db.prepare("SELECT c.* FROM checks c WHERE c.key IN (SELECT i.check_key FROM incidents i JOIN json_each(?1) k ON i.id = k.value)").bind(ids),
  ]);
  const incidents = new Map((incRes!.results as Record<string, unknown>[]).map(toIncident).map((i) => [i.id, i]));
  const checks = new Map((checkRes!.results as Record<string, unknown>[]).map(toCheck).map((c) => [c.key, c]));

  // Opening alerts and reminders of incidents that closed before we sent them
  // are dropped, unless an earlier attempt may have posted the opening alert:
  // then it is recorded as sent, which queues the recovery it is owed.
  const groups = new Map<string, { cluster: string; namespace: string | null; items: (AlertItem & { row: Claimed })[] }>();
  for (const a of claimed) {
    const incident = incidents.get(a.incident_id);
    if (incident && a.kind === "open" && incident.closedAt !== null && maybeSent.has(a.id)) {
      if (await record(db, a.id, incident.id, a.kind, token, now, opts)) out.sent++;
      continue;
    }
    if (!incident || (a.kind !== "recovery" && incident.closedAt !== null)) {
      await db.prepare("UPDATE alerts SET dropped_at = ?2, claimed_until = NULL, claim_token = NULL WHERE id = ?1 AND claim_token = ?3").bind(a.id, now, token).run();
      out.dropped++;
      continue;
    }
    const g = `${a.cluster}\u0000${a.namespace ?? ""}`;
    if (!groups.has(g)) groups.set(g, { cluster: a.cluster, namespace: a.namespace, items: [] });
    groups.get(g)!.items.push({ id: a.id, kind: a.kind, incident, check: incident.checkKey ? (checks.get(incident.checkKey) ?? null) : null, row: a });
  }

  for (const g of groups.values()) {
    // 2. Send.
    let error: string | null = null;
    try {
      await post(opts.webhook, render(g.cluster, g.namespace, g.items, opts.baseUrl, now), opts.fetchFn);
    } catch (err) {
      error = String((err as Error)?.message ?? err).slice(0, 500);
    }

    for (const item of g.items) {
      if (error === null) {
        // 3. Record, fenced on the incident row. A failure here is logged and
        // left for the next tick: the claim token stays set, so the alert is
        // treated as maybe-sent when it is claimed again.
        if (await record(db, item.id, item.incident.id, item.kind, token, now, opts)) out.sent++;
        else out.failed++;
      } else {
        const failures = item.row.send_attempts + 1;
        const dead = ms(now) - ms(item.row.created_at) >= DEAD_AFTER_SECONDS * 1000;
        const delay = BACKOFF_SECONDS[Math.min(failures, BACKOFF_SECONDS.length) - 1]!;
        await db
          .prepare(
            `UPDATE alerts SET send_attempts = ?2, last_error = ?3, next_attempt_at = ?4, dead_at = ?5,
               claimed_until = NULL, claim_token = NULL WHERE id = ?1 AND claim_token = ?6`,
          )
          .bind(item.id, failures, error, addSeconds(now, delay), dead ? now : null, token)
          .run();
        if (dead) out.dead++;
        else out.failed++;
      }
    }
  }
  return out;
}

type Opts = Parameters<typeof flushOutbox>[1];

/** Step 3: record one delivered alert. Returns false (and logs) if it couldn't. */
async function record(db: D1Database, alertId: string, incidentId: string, kind: AlertKind, token: string, now: string, opts: Opts): Promise<boolean> {
  try {
    await transact(db, async () => {
      const row = await db.prepare("SELECT * FROM incidents WHERE id = ?1").bind(incidentId).first();
      const incident = toIncident(row!);
      await opts.afterRecordRead?.();
      const t = opts.recordNow?.() ?? now;
      return {
        readSet: [incidentEntry(incident)],
        decision: decideDelivered(incident, kind, t),
        now: t,
        extra: [
          db.prepare("UPDATE alerts SET sent_at = ?2, claimed_until = NULL, claim_token = NULL WHERE id = ?1 AND claim_token = ?3").bind(alertId, t, token),
        ],
      };
    });
    return true;
  } catch (err) {
    console.error(JSON.stringify({ event: "outbox_record_failed", alertId, error: String((err as Error)?.message ?? err) }));
    return false;
  }
}
