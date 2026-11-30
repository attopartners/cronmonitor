import { RECOVERY_MESSAGE_REASONS, type AlertKind, type Decision, type Incident, emptyDecision } from "./types";
import type { Iso } from "./time";

/**
 * An alert was delivered (plan 2.5, step 3). For an opening alert this sets
 * the incident's alert_sent_at, and if the incident has meanwhile closed with
 * a reason that needs a message, queues its recovery. The incident row is the
 * shared fence with closure: whichever of the two commits second is rejected
 * and recomputes from the other's result, so every sent opening alert gets
 * exactly one recovery and an unsent one gets none.
 */
export function decideDelivered(incident: Incident, kind: AlertKind, now: Iso): Decision {
  const d = emptyDecision();
  if (kind !== "open" || incident.alertSentAt !== null) return d;
  d.incidents.push({ ...incident, alertSentAt: now });
  if (incident.closedAt !== null && incident.closeReason !== null && RECOVERY_MESSAGE_REASONS.includes(incident.closeReason))
    d.alerts.push({ incidentId: incident.id, kind: "recovery", cluster: incident.cluster, namespace: incident.namespace, notBefore: now });
  return d;
}

/** Retry delays after a failed post: 1, 2, 5, 15 min, then every 15 min until 24 h, then dead. */
export const BACKOFF_SECONDS = [60, 120, 300, 900];
export const DEAD_AFTER_SECONDS = 24 * 3600;
export const backoffSeconds = (failures: number): number => BACKOFF_SECONDS[Math.min(failures, BACKOFF_SECONDS.length) - 1] ?? 60;
