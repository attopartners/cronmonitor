import { describe, expect, it } from "vitest";
import { KEY, World, job, payload } from "./world";

const T = (hhmm: string, day = "2026-12-01") => `${day}T${hhmm}:00.000Z`;

describe("sync rules", () => {
  it("sync: new check takes next_due_at from the payload; boot sets last_boot_sync_at", () => {
    const w = new World();
    w.sync(payload([job("send_digest")], { boot: true }), T("06:00"));
    const c = w.check(KEY("send_digest"));
    expect(c.nextDueAt).toBe(T("07:00"));
    expect(c.lastBootSyncAt).toBe(T("06:00"));
    expect(c.lastSyncedAt).toBe(T("06:00"));
  });

  it("sync: redeploy at 07:05 keeps 07:00 due", () => {
    const w = new World();
    w.sync(payload([job("send_digest")]), T("06:00"));
    w.sync(payload([job("send_digest", { nextDueAt: T("07:00", "2026-12-02") })], { boot: true }), T("07:05"));
    const c = w.check(KEY("send_digest"));
    expect(c.nextDueAt).toBe(T("07:00"));
    expect(c.sourceNextDueAt).toBe(T("07:00", "2026-12-02"));
  });

  it("sync: a schedule change resets next_due_at", () => {
    const w = new World();
    w.sync(payload([job("send_digest")]), T("06:00"));
    w.sync(payload([job("send_digest", { schedule: "0 8 * * *", nextDueAt: T("08:00") })]), T("06:30"));
    expect(w.check(KEY("send_digest")).nextDueAt).toBe(T("08:00"));
  });

  it("sync: interval kind stores no due time", () => {
    const w = new World();
    w.sync(payload([job("poll", { scheduleKind: "interval", schedule: "300", intervalSeconds: 300, nextDueAt: null })], { source: "sidekiq_scheduler", boot: true }), T("06:00"));
    const c = w.check(KEY("poll", "sidekiq_scheduler"));
    expect(c.nextDueAt).toBeNull();
    expect(c.scheduleKind).toBe("interval");
  });

  it("sync: dashboard pause survives sync", () => {
    const w = new World();
    w.sync(payload([job("send_digest")]), T("06:00"));
    const c = w.check(KEY("send_digest"));
    w.checks.set(c.key, { ...c, pausedUntil: "forever", graceOverrideSeconds: 600, runtimeOverrideSeconds: 1200 });
    w.sync(payload([job("send_digest", { gemGraceSeconds: 30 })]), T("06:30"));
    const after = w.check(KEY("send_digest"));
    expect(after.pausedUntil).toBe("forever");
    expect(after.graceOverrideSeconds).toBe(600);
    expect(after.runtimeOverrideSeconds).toBe(1200);
    expect(after.gemGraceSeconds).toBe(30);
  });

  it("sync: disabled job syncs as source_paused; re-enabling re-bases next_due_at", () => {
    const w = new World();
    w.sync(payload([job("send_digest", { paused: true })]), T("06:00"));
    expect(w.check(KEY("send_digest")).sourcePaused).toBe(true);
    // Re-enabled two days later: the stale 07:00 on 1 Dec is replaced by the source's next.
    w.sync(payload([job("send_digest", { nextDueAt: T("07:00", "2026-12-04") })]), T("09:00", "2026-12-03"));
    const c = w.check(KEY("send_digest"));
    expect(c.sourcePaused).toBe(false);
    expect(c.nextDueAt).toBe(T("07:00", "2026-12-04"));
  });

  it("sync: an unsupported scheduler version is recorded on its checks, and cleared by a supported sync", () => {
    const w = new World();
    w.sync(payload([job("send_digest")], { unsupported: "sidekiq-cron 1.13.0" }), T("06:00"));
    expect(w.check(KEY("send_digest")).sourceInfo).toEqual({ unsupported: "sidekiq-cron 1.13.0" });
    w.sync(payload([job("send_digest")]), T("06:30"));
    expect(w.check(KEY("send_digest")).sourceInfo).toBeNull();
  });

  it("codex1#1: deleted schedule alerts once", () => {
    const w = new World();
    w.sync(payload([job("a"), job("b")]), T("06:00"));
    w.sync(payload([job("a")], { revision: "rev2" }), T("06:10"));
    expect(w.check(KEY("b")).missingSince).toBe(T("06:10"));
    const [inc] = w.open("schedule_removed");
    expect(inc!.detail).toMatchObject({ jobs: ["b"], revision: "rev2" });
    // Held for 10 minutes, then sent once.
    expect(w.deliver(T("06:19"))).toHaveLength(0);
    expect(w.deliver(T("06:20"))).toHaveLength(1);
    // Later syncs that still omit it change nothing and alert nothing.
    w.sync(payload([job("a")], { revision: "rev2" }), T("06:40"));
    w.sync(payload([job("a")], { revision: "rev2" }), T("07:10"));
    expect(w.open("schedule_removed")).toHaveLength(1);
    expect(w.alerts).toHaveLength(1);
    expect(w.deliver(T("08:00"))).toHaveLength(0);
  });

  it("sync: a job that comes back after the alert closes with a recovery message", () => {
    const w = new World();
    w.sync(payload([job("a"), job("b")]), T("06:00"));
    w.sync(payload([job("a")]), T("06:10"));
    w.deliver(T("06:21"));
    w.sync(payload([job("a"), job("b", { nextDueAt: T("07:00", "2026-12-02") })]), T("08:00"));
    expect(w.open("schedule_removed")).toHaveLength(0);
    expect(w.alerts.map((a) => a.kind)).toEqual(["open", "recovery"]);
    // It resumes from now: the missed 07:00 is not owed.
    const b = w.check(KEY("b"));
    expect(b.missingSince).toBeNull();
    expect(b.nextDueAt).toBe(T("07:00", "2026-12-02"));
  });

  it("sync: rolling deploy flap is silent", () => {
    const w = new World();
    w.sync(payload([job("a"), job("b")], { hostname: "old" }), T("06:00"));
    w.sync(payload([job("a")], { hostname: "new", revision: "rev2" }), T("06:01"));
    w.sync(payload([job("a"), job("b")], { hostname: "old" }), T("06:02"));
    w.sync(payload([job("a")], { hostname: "new", revision: "rev2" }), T("06:03"));
    w.sync(payload([job("a"), job("b")], { hostname: "new", revision: "rev3" }), T("06:05"));
    expect(w.open()).toHaveLength(0);
    expect(w.deliver(T("07:00"))).toHaveLength(0);
  });

  it("codereview#3: removed job; empty namespace", () => {
    const w = new World();
    w.sync(payload([job("a"), job("b")]), T("06:00"));
    // The whole schedule file is deleted: an empty sync counts.
    w.sync(payload([], { revision: "rev2" }), T("06:10"));
    expect(w.check(KEY("a")).missingSince).toBe(T("06:10"));
    expect(w.check(KEY("b")).missingSince).toBe(T("06:10"));
    expect(w.open("schedule_removed")[0]!.detail).toMatchObject({ jobs: ["a", "b"] });
    expect(w.deliver(T("06:20"))).toHaveLength(1);
    // Six days on, nothing retires yet; at seven days both retire and the incident closes silently.
    w.retire("attopartners", "example-app", "sidekiq_cron", T("06:10", "2026-12-07"));
    expect(w.check(KEY("a")).retiredAt).toBeNull();
    w.retire("attopartners", "example-app", "sidekiq_cron", T("06:10", "2026-12-08"));
    expect(w.check(KEY("a")).retiredAt).toBe(T("06:10", "2026-12-08"));
    expect(w.check(KEY("b")).retiredAt).toBe(T("06:10", "2026-12-08"));
    const closed = [...w.incidents.values()].find((i) => i.kind === "schedule_removed")!;
    expect(closed.closeReason).toBe("retired");
    expect(w.alerts.map((a) => a.kind)).toEqual(["open"]);
  });

  it("sync: retired jobs that reappear are un-retired", () => {
    const w = new World();
    w.sync(payload([job("a")]), T("06:00"));
    w.sync(payload([]), T("06:10"));
    w.retire("attopartners", "example-app", "sidekiq_cron", T("07:00", "2026-12-09"));
    expect(w.check(KEY("a")).retiredAt).not.toBeNull();
    w.sync(payload([job("a", { nextDueAt: T("07:00", "2026-12-10") })]), T("08:00", "2026-12-09"));
    const a = w.check(KEY("a"));
    expect(a.retiredAt).toBeNull();
    expect(a.missingSince).toBeNull();
    expect(a.nextDueAt).toBe(T("07:00", "2026-12-10"));
    // A later removal is a new incident.
    w.sync(payload([]), T("09:00", "2026-12-09"));
    expect(w.open("schedule_removed")).toHaveLength(1);
  });

  it("codereview#10: unregistered check from ping is filled in by a later sync", () => {
    const w = new World();
    const key = KEY("send_digest");
    // As created by a ping for an unknown check (decidePing, 1.6).
    w.checks.set(key, { ...unregistered(key) });
    w.sync(payload([job("send_digest")]), T("06:00"));
    const c = w.check(key);
    expect(c.scheduleKind).toBe("cron");
    expect(c.nextDueAt).toBe(T("07:00"));
    expect(c.firstSeenAt).toBe(T("04:00"));
    // An unregistered check left out of a sync is not "removed".
    w.checks.set(KEY("other"), { ...unregistered(KEY("other")) });
    w.sync(payload([job("send_digest")]), T("06:30"));
    expect(w.open("schedule_removed")).toHaveLength(0);
  });
});

function unregistered(key: string) {
  const [cluster, namespace, source, jobKey] = key.split("/") as [string, string, "sidekiq_cron", string];
  return {
    key, cluster, namespace, source, jobKey,
    scheduleKind: null, schedule: null, timeZone: "UTC", scheduleLabel: null, jobClass: null,
    intervalSeconds: null, sourceMaxRuntimeSeconds: null, gemGraceSeconds: null, gemMaxRuntimeSeconds: null,
    sourcePaused: false, sourceNextDueAt: null, sourceInfo: null, lastScheduledAt: null, lastBootSyncAt: null,
    missingSince: null, pausedUntil: null, graceOverrideSeconds: null, runtimeOverrideSeconds: null,
    nextDueAt: null, evalFrom: null, lastStartAt: "2026-12-01T04:00:00.000Z", lastSuccessAt: null,
    latestAttemptId: null, latestStartedAt: null, latestOutcome: null, lastError: null,
    version: 0, lastTransition: null, firstSeenAt: "2026-12-01T04:00:00.000Z", lastSyncedAt: null, retiredAt: null,
  } as const;
}
