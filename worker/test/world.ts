// An in-memory stand-in for storage, applying Decisions the way src/store
// does (version bumps, dropping an unsent opening alert when its incident
// closes), so the domain rules can be driven through whole sequences.
import { type SourceSnapshot, type SyncJob, type SyncPayload, decideRetire, decideSync } from "../src/domain/sync";
import { type PingEvent, decidePing } from "../src/domain/ping";
import { type Unresolved, decideReporterTick, decideTick } from "../src/domain/tick";
import type { Attempt, Check, Decision, Incident, NewAlert, Reporter, SourceRow } from "../src/domain/types";

export class FenceError extends Error {}

export interface StoredAlert extends NewAlert {
  sentAt: string | null;
  droppedAt: string | null;
}

export class World {
  checks = new Map<string, Check>();
  attempts = new Map<string, Attempt>();
  incidents = new Map<string, Incident>();
  alerts: StoredAlert[] = [];
  sources = new Map<string, SourceRow>();

  /**
   * Like the store's fence (plan 1.8): a row written from a stale read is
   * rejected, and nothing in the decision is applied.
   */
  apply(d: Decision, now: string): void {
    const stale = (stored: { version: number } | undefined, row: { version: number }) => stored !== undefined && stored.version !== row.version;
    for (const c of d.checks) if (stale(this.checks.get(c.key), c)) throw new FenceError(`check ${c.key}`);
    for (const i of d.incidents) if (stale(this.incidents.get(i.id), i)) throw new FenceError(`incident ${i.id}`);
    for (const s of d.sources) if (stale(this.sources.get(`${s.cluster}/${s.namespace}/${s.source}`), s)) throw new FenceError("source");
    for (const c of d.checks) this.checks.set(c.key, { ...c, version: (this.checks.get(c.key)?.version ?? -1) + 1 });
    for (const a of d.attempts) this.attempts.set(`${a.checkKey}|${a.attemptId}`, a);
    for (const i of d.incidents) {
      const prev = this.incidents.get(i.id);
      if (!prev && [...this.incidents.values()].some((o) => o.closedAt === null && o.incidentKey === i.incidentKey && i.closedAt === null))
        throw new Error(`UNIQUE constraint failed: one_open_incident ${i.incidentKey}`);
      this.incidents.set(i.id, { ...i, version: prev ? prev.version + 1 : 0 });
      if (i.closedAt !== null)
        for (const a of this.alerts)
          if (a.incidentId === i.id && a.kind !== "recovery" && a.sentAt === null && a.droppedAt === null) a.droppedAt = now;
    }
    for (const a of d.alerts) this.alerts.push({ ...a, sentAt: null, droppedAt: null });
    for (const s of d.sources) this.sources.set(`${s.cluster}/${s.namespace}/${s.source}`, { ...s, version: (this.sources.get(`${s.cluster}/${s.namespace}/${s.source}`)?.version ?? -1) + 1 });
  }

  sourceSnapshot(cluster: string, namespace: string, source: SyncPayload["source"]): SourceSnapshot {
    const scope = `${cluster}/${namespace}/${source}`;
    return {
      source: this.sources.get(scope) ?? null,
      checks: [...this.checks.values()].filter((c) => c.cluster === cluster && c.namespace === namespace && c.source === source),
      removed: [...this.incidents.values()].find((i) => i.scope === scope && i.kind === "schedule_removed" && i.closedAt === null) ?? null,
      checkIncidents: [...this.incidents.values()].filter((i) => i.closedAt === null && i.checkKey?.startsWith(`${scope}/`)),
    };
  }

  sync(p: SyncPayload, now: string): Decision {
    const d = decideSync(this.sourceSnapshot(p.cluster, p.namespace, p.source), p, now);
    this.apply(d, now);
    return d;
  }

  retire(cluster: string, namespace: string, source: SyncPayload["source"], now: string): Decision {
    const d = decideRetire(this.sourceSnapshot(cluster, namespace, source), now);
    this.apply(d, now);
    return d;
  }

  /** Simulate the outbox sending everything due: sets sent_at and the incident's alert_sent_at. */
  deliver(now: string): StoredAlert[] {
    const sent: StoredAlert[] = [];
    for (const a of this.alerts) {
      if (a.sentAt !== null || a.droppedAt !== null || a.notBefore > now) continue;
      a.sentAt = now;
      sent.push(a);
      const inc = this.incidents.get(a.incidentId)!;
      if (a.kind === "open") this.incidents.set(inc.id, { ...inc, alertSentAt: now, version: inc.version + 1 });
    }
    return sent;
  }

  ping(e: Partial<PingEvent> & Pick<PingEvent, "check" | "event" | "attemptId" | "at">, now = e.at): Decision {
    const ev: PingEvent = { jid: null, occurrence: null, nextDueAt: null, final: null, error: null, ...e };
    const d = decidePing(
      {
        check: this.checks.get(ev.check) ?? null,
        attempt: this.attempts.get(`${ev.check}|${ev.attemptId}`) ?? null,
        sameJid: ev.jid === null ? [] : [...this.attempts.values()].filter((a) => a.checkKey === ev.check && a.jid === ev.jid && a.finishedAt === null),
        open: this.openFor(ev.check),
      },
      ev,
      now,
    );
    this.apply(d, now);
    return d;
  }

  openFor(key: string): Incident[] {
    return [...this.incidents.values()].filter((i) => i.checkKey === key && i.closedAt === null);
  }

  unresolved(key: string): Unresolved[] {
    const byOcc = new Map<string, Attempt[]>();
    for (const a of this.attempts.values()) if (a.checkKey === key) byOcc.set(a.occurrence!, [...(byOcc.get(a.occurrence!) ?? []), a]);
    const out: Unresolved[] = [];
    for (const [occurrence, as] of byOcc) {
      if (as.some((a) => a.outcome === "success" || (a.outcome === "failure" && a.final === true))) continue;
      out.push({ occurrence, firstStartedAt: as.map((a) => a.startedAt!).sort()[0]! });
    }
    return out;
  }

  tick(now: string, opts: { stale?: boolean; lastReportAt?: string } = {}): Decision[] {
    const ds: Decision[] = [];
    for (const c of [...this.checks.values()]) {
      const d = decideTick(
        {
          check: c,
          open: this.openFor(c.key),
          unresolved: this.unresolved(c.key),
          scheduledSeen: [...this.attempts.values()].some((a) => a.checkKey === c.key && a.occurrence === c.lastScheduledAt),
          closedKeys: new Set([...this.incidents.values()].filter((i) => i.checkKey === c.key && i.closedAt !== null).map((i) => i.incidentKey)),
          stale: (c.source === "k8s" && opts.stale) ?? false,
          // k8s: a reporter that reported just now, unless the test says otherwise.
          reporterLastReportAt: c.source === "k8s" ? (opts.lastReportAt ?? now) : undefined,
        },
        now,
      );
      this.apply(d, now);
      ds.push(d);
    }
    return ds;
  }

  reporters = new Map<string, Reporter>();
  reporterTick(cluster: string, now: string): Decision {
    const r = this.reporters.get(cluster)!;
    const quiet = this.open("reporter_quiet").find((i) => i.cluster === cluster) ?? null;
    const d = decideReporterTick(r, quiet, now);
    for (const x of d.reporters) this.reporters.set(x.cluster, x);
    this.apply(d, now);
    return d;
  }

  check(key: string): Check {
    const c = this.checks.get(key);
    if (!c) throw new Error(`no check ${key}`);
    return c;
  }

  open(kind?: string): Incident[] {
    return [...this.incidents.values()].filter((i) => i.closedAt === null && (!kind || i.kind === kind));
  }
}

export function job(key: string, patch: Partial<SyncJob> = {}): SyncJob {
  return {
    key,
    jobClass: "DigestJob",
    scheduleKind: "cron",
    schedule: "0 7 * * *",
    timeZone: "UTC",
    scheduleLabel: "0 7 * * *",
    intervalSeconds: 86400,
    nextDueAt: "2026-12-01T07:00:00.000Z",
    paused: false,
    gemGraceSeconds: null,
    gemMaxRuntimeSeconds: null,
    sourceMaxRuntimeSeconds: null,
    info: null,
    lastScheduledAt: null,
    ...patch,
  };
}

export function payload(jobs: SyncJob[], patch: Partial<SyncPayload> = {}): SyncPayload {
  return {
    cluster: "attopartners",
    namespace: "example-app",
    source: "sidekiq_cron",
    revision: "rev1",
    hostname: "example-app-sidekiq-abc",
    boot: false,
    unsupported: null,
    jobs,
    ...patch,
  };
}

export const KEY = (job: string, source = "sidekiq_cron", ns = "example-app") => `attopartners/${ns}/${source}/${job}`;
