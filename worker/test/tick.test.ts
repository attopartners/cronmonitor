import { describe, expect, it } from "vitest";
import { KEY, World, job, payload } from "./world";

const T = (hhmm: string, day = "2026-12-01") => `${day}T${hhmm}:00.000Z`;
const K = KEY("send_digest");

function nightly(patch = {}): World {
  const w = new World();
  w.sync(payload([job("send_digest", patch)], { boot: true }), T("06:00"));
  return w;
}

describe("tick rules", () => {
  it("tick: cron check goes late after grace, once, and waits on the next occurrence", () => {
    const w = nightly();
    w.tick(T("08:00")); // exactly at grace: not yet
    expect(w.open("late")).toHaveLength(0);
    w.tick(T("08:01"));
    expect(w.open("late")).toHaveLength(1);
    expect(w.check(K).nextDueAt).toBe(T("07:00", "2026-12-02"));
    w.tick(T("08:02"));
    expect(w.open("late")).toHaveLength(1);
    expect(w.alerts).toHaveLength(1);
  });

  it("tick: two missed occurrences are grouped", () => {
    const w = nightly();
    w.tick(T("08:01"));
    w.deliver(T("08:01"));
    w.tick(T("08:01", "2026-12-02"));
    const late = w.open("late");
    expect(late).toHaveLength(1);
    expect(late[0]!.detail).toMatchObject({ missed: 2, due: T("07:00"), lastMissed: T("07:00", "2026-12-02") });
    expect(w.alerts.filter((a) => a.kind === "open")).toHaveLength(1);
    // A run for the latest occurrence closes it, with one recovery.
    w.ping({ check: K, event: "start", attemptId: "a", occurrence: T("07:00", "2026-12-03"), at: T("07:00", "2026-12-03") });
    expect(w.open("late")).toHaveLength(0);
    // The second tick fell exactly 24 h after the alert, so a reminder went too.
    expect(w.alerts.map((a) => a.kind)).toEqual(["open", "reminder", "recovery"]);
  });

  it("selfcheck#a: retry-forever job goes stuck", () => {
    const w = nightly();
    // Every attempt raises with retries left (never final).
    let at = Date.parse(T("07:00"));
    for (let n = 0; n < 8; n++) {
      const t = new Date(at).toISOString();
      w.ping({ check: K, event: "start", attemptId: `a${n}`, occurrence: T("07:00"), at: t, nextDueAt: T("07:00", "2026-12-02") });
      w.ping({ check: K, event: "failure", attemptId: `a${n}`, at: t, final: false, error: "boom" });
      at += (n + 1) ** 4 * 1000 + 15_000; // Sidekiq-style backoff
    }
    w.tick(T("12:59"));
    expect(w.open("stuck")).toHaveLength(0);
    w.tick(T("13:01")); // first start + 6 h
    const [stuck] = w.open("stuck");
    expect(stuck!.subject).toBe(T("07:00"));
    // It closes as finished when the dead set finally makes it final.
    w.deliver(T("13:01"));
    w.ping({ check: K, event: "failure", attemptId: "a7", at: T("09:00", "2026-12-22"), final: true, error: "boom" });
    expect(w.open("stuck")).toHaveLength(0);
    expect(w.open("failing")).toHaveLength(1);
    // The failing alert is the message: no "recovered" for the stuck incident.
    expect(w.alerts.filter((a) => a.kind === "recovery")).toHaveLength(0);
  });

  it("tick: a dismissed stuck incident is not reopened", () => {
    const w = nightly();
    w.ping({ check: K, event: "start", attemptId: "a", occurrence: T("07:00"), at: T("07:00") });
    w.tick(T("13:01"));
    const [stuck] = w.open("stuck");
    w.apply({ checks: [], attempts: [], incidents: [{ ...stuck!, closedAt: T("13:05"), closeReason: "dismissed" }], alerts: [], sources: [], reporters: [], syncs: [] }, T("13:05"));
    w.tick(T("13:06"));
    expect(w.open("stuck")).toHaveLength(0);
  });

  it("codereview#4: `every` restart doesn't go late", () => {
    const w = new World();
    const every = job("poll", { scheduleKind: "interval", schedule: "3600", intervalSeconds: 3600, nextDueAt: null });
    w.sync(payload([every], { source: "sidekiq_scheduler", boot: true }), T("06:00"));
    const P = KEY("poll", "sidekiq_scheduler");
    w.ping({ check: P, event: "start", attemptId: "a", at: T("06:00") });
    // Restarted at 06:50: Rufus counts from process start, so the next run is 07:50.
    w.sync(payload([every], { source: "sidekiq_scheduler", boot: true }), T("06:50"));
    w.tick(T("07:20")); // 06:00 + 1 h + 15 min grace would be late; from the boot it isn't
    expect(w.open("late")).toHaveLength(0);
    w.tick(T("08:06"));
    expect(w.open("late")).toHaveLength(1);
    expect(w.open("late")[0]!.subject).toBe(T("07:50"));
  });

  it("codereview#5: resume of a gem cron check sends nothing stale", () => {
    const w = nightly();
    w.checks.set(K, { ...w.check(K), pausedUntil: T("06:00", "2026-12-04") });
    w.tick(T("08:01")); // paused: nothing
    expect(w.open()).toHaveLength(0);
    // The source kept syncing its freshest next-due while paused.
    w.sync(payload([job("send_digest", { nextDueAt: T("07:00", "2026-12-04") })]), T("05:00", "2026-12-04"));
    w.tick(T("06:01", "2026-12-04")); // pause expired
    const c = w.check(K);
    expect(c.pausedUntil).toBeNull();
    expect(c.nextDueAt).toBe(T("07:00", "2026-12-04"));
    expect(w.open()).toHaveLength(0);
  });

  it("tick: resume after 3 days sends nothing stale", () => {
    const w = new World();
    w.sync(payload([job("nightly", { schedule: "0 3 * * *", nextDueAt: T("03:00", "2026-12-02") })], { source: "k8s", namespace: "rds-backup" }), T("06:00"));
    const R = KEY("nightly", "k8s", "rds-backup");
    w.checks.set(R, { ...w.check(R), pausedUntil: "forever" });
    w.tick(T("06:00", "2026-12-04"));
    // Resumed from the dashboard (which re-bases the same way the tick does).
    w.checks.set(R, { ...w.check(R), pausedUntil: T("12:00", "2026-12-04") });
    w.tick(T("12:01", "2026-12-04"));
    expect(w.check(R).nextDueAt).toBe(T("03:00", "2026-12-05"));
    w.tick(T("12:30", "2026-12-04"));
    expect(w.open()).toHaveLength(0);
  });

  it("tick: pause suppresses reminders but keeps the incident open", () => {
    const w = nightly();
    w.tick(T("08:01"));
    w.deliver(T("08:01"));
    w.checks.set(K, { ...w.check(K), pausedUntil: "forever" });
    w.tick(T("08:02", "2026-12-02"));
    expect(w.alerts.filter((a) => a.kind === "reminder")).toHaveLength(0);
    expect(w.open("late")).toHaveLength(1);
    w.checks.set(K, { ...w.check(K), pausedUntil: null });
    w.tick(T("08:03", "2026-12-02"));
    expect(w.alerts.filter((a) => a.kind === "reminder")).toHaveLength(1);
    w.tick(T("09:00", "2026-12-02"));
    expect(w.alerts.filter((a) => a.kind === "reminder")).toHaveLength(1);
  });

  it("codereview#9: reporter outage: one alert, k8s checks not evaluated while stale", () => {
    const w = new World();
    w.sync(payload([job("nightly", { schedule: "0 3 * * *", nextDueAt: T("03:00", "2026-12-02") })], { source: "k8s", namespace: "rds-backup" }), T("06:00"));
    w.reporters.set("attopartners", { cluster: "attopartners", version: 0, lastReportAt: T("06:00"), staleSince: null, lastCounts: null });
    w.reporterTick("attopartners", T("06:09"));
    expect(w.open("reporter_quiet")).toHaveLength(0);
    w.reporterTick("attopartners", T("06:10"));
    w.reporterTick("attopartners", T("06:11"));
    expect(w.open("reporter_quiet")).toHaveLength(1);
    expect(w.alerts).toHaveLength(1);
    // While stale, the 03:00 run going unseen raises nothing.
    w.tick(T("05:00", "2026-12-02"), { stale: true });
    expect(w.open("late")).toHaveLength(0);
    // Replay crediting Jobs on the first report back is task 2.3.
  });

  it("tick: k8s occurrence scheduled but never seen → unknown_outcome, closed when the Job turns up", () => {
    const w = new World();
    w.sync(payload([job("nightly", { schedule: "0 3 * * *", nextDueAt: T("03:00", "2026-12-02"), lastScheduledAt: T("03:00", "2026-12-02") })], { source: "k8s", namespace: "rds-backup" }), T("06:00"));
    const R = KEY("nightly", "k8s", "rds-backup");
    w.tick(T("09:01", "2026-12-02")); // 03:00 + 6 h
    expect(w.open("unknown_outcome").map((i) => i.subject)).toEqual([T("03:00", "2026-12-02")]);
    w.ping({ check: R, event: "success", attemptId: "uid-1", occurrence: T("03:00", "2026-12-02"), at: T("03:20", "2026-12-02") }, T("09:02", "2026-12-02"));
    expect(w.open("unknown_outcome")).toHaveLength(0);
  });

  it("tick: manual kind is never late, but still goes stuck", () => {
    const w = new World();
    w.sync(payload([job("backup", { scheduleKind: "manual", schedule: "0 5 31 2 *", intervalSeconds: null, nextDueAt: null })], { source: "k8s", namespace: "rds-backup" }), T("06:00"));
    const R = KEY("backup", "k8s", "rds-backup");
    w.tick(T("06:00", "2027-06-01"));
    expect(w.open()).toHaveLength(0);
    w.ping({ check: R, event: "start", attemptId: "u", occurrence: T("10:00", "2027-06-01"), at: T("10:00", "2027-06-01") });
    w.tick(T("11:01", "2027-06-01"));
    expect(w.open("stuck")).toHaveLength(1);
  });

  it("tick: a backlogged run for the first missed occurrence doesn't hide the second", async () => {
    const w = nightly();
    w.tick(T("08:01"));
    w.deliver(T("08:01"));
    w.tick(T("08:01", "2026-12-02")); // 2 Dec missed too
    // 1 Dec's run finally starts on 2 Dec.
    w.ping({ check: K, event: "start", attemptId: "late1", occurrence: T("07:00"), at: T("09:00", "2026-12-02") });
    expect(w.open("late")).toHaveLength(1);
    w.ping({ check: K, event: "start", attemptId: "late2", occurrence: T("07:00", "2026-12-02"), at: T("09:05", "2026-12-02") });
    expect(w.open("late")).toHaveLength(0);
  });

  it("tick: an interval-kind late incident closes on the run that answers it", () => {
    const w = new World();
    const every = job("poll", { scheduleKind: "interval", schedule: "3600", intervalSeconds: 3600, nextDueAt: null });
    w.sync(payload([every], { source: "sidekiq_scheduler", boot: true }), "2026-12-01T00:00:05.000Z");
    const P = KEY("poll", "sidekiq_scheduler");
    w.tick(T("01:16"));
    expect(w.open("late")[0]!.subject).toBe("2026-12-01T01:00:05.000Z");
    // Rufus's occurrence (01:00:00) precedes the worker's estimate; the start time answers it.
    w.ping({ check: P, event: "start", attemptId: "a", occurrence: T("01:00"), at: T("01:17") });
    expect(w.open("late")).toHaveLength(0);
  });

  it("tick: retiring a missing check closes its open incidents", () => {
    const w = nightly();
    w.tick(T("08:01"));
    expect(w.open("late")).toHaveLength(1);
    w.sync(payload([]), T("09:00"));
    w.retire("attopartners", "example-app", "sidekiq_cron", T("09:00", "2026-12-08"));
    expect(w.open()).toHaveLength(0);
    expect([...w.incidents.values()].find((i) => i.kind === "late")!.closeReason).toBe("retired");
  });
});
