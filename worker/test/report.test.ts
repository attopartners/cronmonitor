import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Incomplete, type Report, applyReport, parseReport } from "../src/api/report";
import { decideReporterTick } from "../src/domain/tick";
import { commit } from "../src/store/commit";
import { loadReporter, loadTickChecks, loadTickSnapshots } from "../src/store/load";
import { decideTick } from "../src/domain/tick";
import { clock, count, db, getCheck, incidents, reset } from "./db";

const T = (hhmm: string, day = "2026-12-01") => `${day}T${hhmm}:00.000Z`;
const R = "attopartners/rds-backup/k8s/rds-backup-nightly";

const cronjob = (patch: Partial<Report["cronjobs"][0]> = {}): Report["cronjobs"][0] => ({
  namespace: "rds-backup", name: "rds-backup-nightly", schedule: "0 3 * * *", timeZone: "UTC", suspend: false,
  activeDeadlineSeconds: null, lastScheduleTime: null, lastSuccessfulTime: null, warnings: [], ...patch,
});
const jobObj = (patch: Partial<Report["jobs"][0]> = {}): Report["jobs"][0] => ({
  namespace: "rds-backup", cronjob: "rds-backup-nightly", uid: "uid-1", name: "rds-backup-nightly-29410560",
  scheduledAt: T("03:00", "2026-12-02"), startTime: T("03:00", "2026-12-02"), completionTime: null, status: "running", reason: null, ...patch,
});
const report = (cronjobs = [cronjob()], jobs: Report["jobs"] = []): Report => ({ cluster: "attopartners", cronjobs, jobs });

async function tick(now: string) {
  const { reporter, quiet, readSet } = await loadReporter(db(), "attopartners");
  if (reporter) await commit(db(), readSet, decideReporterTick(reporter, quiet, now), now);
  const rep = (await loadReporter(db(), "attopartners")).reporter;
  const stale = new Set(rep?.staleSince ? ["attopartners"] : []);
  const lastReports = new Map([["attopartners", rep?.lastReportAt ?? null]]);
  for (const { snap, readSet: rs } of await loadTickSnapshots(db(), await loadTickChecks(db()), stale, new Map(), lastReports)) {
    const d = decideTick(snap, now);
    if (d.checks.length) await commit(db(), rs, d, now);
  }
}

beforeEach(reset);

describe("report", () => {
  it("report: a CronJob becomes a k8s check with the worker's own schedule maths", async () => {
    await applyReport(db(), report([cronjob({ activeDeadlineSeconds: 1800 }), cronjob({ name: "never", schedule: "0 5 31 2 *" })]), clock(T("12:00")));
    const c = await getCheck(R);
    expect(c.scheduleKind).toBe("cron");
    expect(c.nextDueAt).toBe(T("03:00", "2026-12-02"));
    expect(c.intervalSeconds).toBe(86400);
    expect(c.sourceMaxRuntimeSeconds).toBe(1800);
    expect((await getCheck("attopartners/rds-backup/k8s/never")).scheduleKind).toBe("manual");
  });

  it("codex1#4: no success synthesized from CronJob status", async () => {
    await applyReport(db(), report([cronjob({ lastScheduleTime: T("03:00"), lastSuccessfulTime: T("03:20") })]), clock(T("12:00")));
    const c = await getCheck(R);
    expect(c.lastSuccessAt).toBeNull();
    expect(c.latestOutcome).toBeNull();
    expect(c.sourceInfo).toMatchObject({ lastSuccessfulTime: T("03:20") });
    // 03:00 predates the check (first seen at 12:00), so it isn't even recorded.
    expect(c.lastScheduledAt).toBeNull();
    expect(await count("attempts")).toBe(0);
  });

  it("report: first report doesn't raise unknown_outcome for schedules from before monitoring", async () => {
    await applyReport(db(), report([cronjob({ lastScheduleTime: T("03:00"), lastSuccessfulTime: T("03:20") })]), clock(T("12:00")));
    await tick(T("12:01"));
    await tick(T("23:00"));
    // (The 11 hours with no report do make the reporter quiet; that's expected.)
    expect(await count("incidents", "kind = 'unknown_outcome'")).toBe(0);
  });

  it("report: lastScheduleTime satisfies its occurrence for lateness only", async () => {
    await applyReport(db(), report(), clock(T("12:00")));
    await applyReport(db(), report([cronjob({ lastScheduleTime: T("03:00", "2026-12-02") })]), clock(T("03:01", "2026-12-02")));
    expect((await getCheck(R)).nextDueAt).toBe(T("03:00", "2026-12-03"));
    await tick(T("05:00", "2026-12-02"));
    expect(await count("incidents", "kind = 'late'")).toBe(0);
  });

  it("report: a suspended CronJob is paused, not removed, and stays quiet", async () => {
    await applyReport(db(), report([cronjob({ lastScheduleTime: null })]), clock(T("12:00")));
    // Suspended from 12:00 on 1 Dec through 9 Dec: past the 7-day retirement.
    for (let day = 1; day <= 9; day++) {
      const d = `2026-12-${String(day + 1).padStart(2, "0")}`;
      await applyReport(db(), report([cronjob({ suspend: true })]), clock(T("05:00", d)));
      await tick(T("05:01", d));
    }
    const c = await getCheck(R);
    expect(c.sourcePaused).toBe(true);
    expect(c.missingSince).toBeNull();
    expect(c.retiredAt).toBeNull();
    expect(await count("incidents")).toBe(0);
    expect(await count("alerts")).toBe(0);
  });

  it("report: a resumed CronJob goes active with no alert and no backfill", async () => {
    await applyReport(db(), report(), clock(T("12:00")));
    await applyReport(db(), report([cronjob({ suspend: true })]), clock(T("13:00")));
    for (const d of ["2026-12-02", "2026-12-03", "2026-12-04"]) {
      await applyReport(db(), report([cronjob({ suspend: true })]), clock(T("05:00", d)));
      await tick(T("05:01", d));
    }
    // Resumed at 10:00 on 4 Dec; lastScheduleTime still says 1 Dec (03:00, before monitoring).
    await applyReport(db(), report([cronjob({ lastScheduleTime: T("03:00") })]), clock(T("10:00", "2026-12-04")));
    const c = await getCheck(R);
    expect(c.sourcePaused).toBe(false);
    // The next occurrence after the resume; 2, 3 and 4 Dec's 03:00 runs are not owed.
    expect(c.nextDueAt).toBe(T("03:00", "2026-12-05"));
    await tick(T("10:01", "2026-12-04"));
    // With no startingDeadlineSeconds, k8s fires the latest missed run (4 Dec 03:00) at once on resume.
    const catchUp = { uid: "uid-catchup", name: "rds-backup-nightly-29413620", scheduledAt: T("03:00", "2026-12-04"), startTime: T("10:00", "2026-12-04") };
    const fired = cronjob({ lastScheduleTime: T("03:00", "2026-12-04") });
    await applyReport(db(), report([fired], [jobObj(catchUp)]), clock(T("10:01", "2026-12-04")));
    await tick(T("10:02", "2026-12-04"));
    await applyReport(db(), report([fired], [jobObj({ ...catchUp, status: "success", completionTime: T("10:20", "2026-12-04") })]), clock(T("10:21", "2026-12-04")));
    await applyReport(db(), report([fired]), clock(T("23:00", "2026-12-04")));
    await tick(T("23:01", "2026-12-04"));
    expect(await count("attempts", "outcome = 'success'")).toBe(1);
    expect((await getCheck(R)).nextDueAt).toBe(T("03:00", "2026-12-05"));
    expect(await count("incidents")).toBe(0);
    expect(await count("alerts")).toBe(0);
    // It is watched again: the 5 Dec run is owed and goes late when it doesn't happen.
    await applyReport(db(), report([fired]), clock(T("05:00", "2026-12-05")));
    await tick(T("05:01", "2026-12-05"));
    expect(await count("incidents", "kind = 'late'")).toBe(1);
  });

  it("report: Jobs become attempts; outcome only from Job conditions", async () => {
    await applyReport(db(), report(), clock(T("12:00")));
    await applyReport(db(), report([cronjob()], [jobObj()]), clock(T("03:01", "2026-12-02")));
    expect(await count("attempts", "outcome = 'running'")).toBe(1);
    await applyReport(db(), report([cronjob()], [jobObj({ status: "failure", reason: "BackoffLimitExceeded", completionTime: T("03:10", "2026-12-02") })]), clock(T("03:11", "2026-12-02")));
    const [failing] = await incidents("kind = 'failing'");
    expect(failing!.subject).toBe(T("03:00", "2026-12-02"));
    expect(failing!.detail).toMatchObject({ error: "BackoffLimitExceeded" });
  });

  it("report: same Job twice is inert", async () => {
    await applyReport(db(), report(), clock(T("12:00")));
    const done = jobObj({ status: "success", completionTime: T("03:05", "2026-12-02") });
    await applyReport(db(), report([cronjob()], [done]), clock(T("03:06", "2026-12-02")));
    const v1 = (await getCheck(R)).version;
    await applyReport(db(), report([cronjob()], [done]), clock(T("03:07", "2026-12-02")));
    await applyReport(db(), report([cronjob()], [done]), clock(T("03:08", "2026-12-02")));
    expect((await getCheck(R)).version).toBe(v1);
    expect(await count("attempts")).toBe(1);
    // The 12:00 and 03:06 reports changed the check (its next due moved on a day);
    // the two after that are steady state and commit nothing.
    expect(await count("syncs")).toBe(2);
  });

  it("report: Jobs of CronJobs not in the report are ignored", async () => {
    await applyReport(db(), report([cronjob()], [jobObj({ cronjob: "staging-thing", uid: "x" })]), clock(T("12:00")));
    expect(await count("checks")).toBe(1);
    expect(await count("attempts")).toBe(0);
  });

  it("report: namespace removed → schedule_removed", async () => {
    await applyReport(db(), report([cronjob(), cronjob({ namespace: "shop", name: "nightly-import" })]), clock(T("12:00")));
    await applyReport(db(), report([cronjob()]), clock(T("12:01")));
    const [removed] = await incidents("kind = 'schedule_removed'");
    expect(removed!.scope).toBe("attopartners/shop/k8s");
    expect(removed!.detail).toMatchObject({ jobs: ["nightly-import"] });
  });

  it("report: reporter restart loses nothing", async () => {
    // The namespaces held come from D1, not from reporter memory: a fresh
    // reporter's first report still empties a namespace that vanished.
    await applyReport(db(), report([cronjob(), cronjob({ namespace: "shop", name: "nightly-import" })]), clock(T("12:00")));
    // ... reporter pod restarts; its first report no longer has shop.
    await applyReport(db(), report([cronjob()]), clock(T("12:05")));
    expect(await count("checks", "namespace = 'shop' AND missing_since IS NOT NULL")).toBe(1);
    expect((await getCheck(R)).missingSince).toBeNull();
  });

  it("report: a malformed Job is skipped and shown, not fatal (Unix-seconds suffix read as minutes)", async () => {
    // What the 0.1.0 reporter sent for rds-backup-archive-verify-1788252767, a Job made by hand
    // from its CronJob: the suffix is Unix seconds, read as minutes → the year 5370.
    const now = new Date().toISOString();
    const wire = {
      cluster: "attopartners", complete: true, counts: { cronjobs: 2, jobs: 2 },
      cronjobs: [
        { namespace: "rds-backup", name: "rds-backup-nightly", schedule: "0 3 * * *", time_zone: "UTC", suspend: false, warnings: [] },
        { namespace: "rds-backup", name: "rds-backup-archive-verify", schedule: "0 5 31 2 *", time_zone: "UTC", suspend: false, warnings: [] },
      ],
      jobs: [
        { namespace: "rds-backup", cronjob: "rds-backup-archive-verify", uid: "uid-hand", name: "rds-backup-archive-verify-1788252767",
          scheduled_at: new Date(1788252767 * 60_000).toISOString(), start_time: "2026-09-01T08:52:52Z", completion_time: null, status: "running", reason: null },
        { namespace: "rds-backup", cronjob: "rds-backup-nightly", uid: "uid-good", name: "rds-backup-nightly-1",
          scheduled_at: null, start_time: now, completion_time: null, status: "running", reason: null },
      ],
    };
    const res = await SELF.fetch("https://cron.atto.dev/api/v1/report", { method: "POST", headers: { authorization: "Bearer test-secret" }, body: JSON.stringify(wire) });
    expect(res.status).toBe(200);
    // The rest of the report applied: both checks exist.
    expect(await count("checks", "source = 'k8s'")).toBe(2);
    const rep = (await loadReporter(db(), "attopartners")).reporter!;
    expect(rep.lastCounts).toEqual({ cronjobs: 2, jobs: 1, skipped: 1 });
    expect(rep.lastSkipped).toEqual([
      { namespace: "rds-backup", name: "rds-backup-archive-verify-1788252767", path: "$.jobs[0].scheduled_at", error: "$.jobs[0].scheduled_at: too far in the future" },
    ]);
    // A later clean report clears the warning.
    const clean = { ...wire, counts: { cronjobs: 2, jobs: 1 }, jobs: [wire.jobs[1]] };
    await SELF.fetch("https://cron.atto.dev/api/v1/report", { method: "POST", headers: { authorization: "Bearer test-secret" }, body: JSON.stringify(clean) });
    expect((await loadReporter(db(), "attopartners")).reporter!.lastSkipped ?? null).toBeNull();
  });

  it("report: a skipped Job still counts toward the snapshot's counts", () => {
    const base = { cluster: "attopartners", complete: true, cronjobs: [], jobs: [{ namespace: "x", status: "bogus" }] };
    expect(parseReport({ ...base, counts: { cronjobs: 0, jobs: 1 } }).skipped).toHaveLength(1);
    expect(() => parseReport({ ...base, counts: { cronjobs: 0, jobs: 0 } })).toThrow(Incomplete);
  });

  it("gate2#2: report without complete:true rejected, health not advanced", async () => {
    await applyReport(db(), report(), clock(T("12:00")));
    const post = (body: unknown) =>
      SELF.fetch("https://cron.atto.dev/api/v1/report", { method: "POST", headers: { authorization: "Bearer test-secret" }, body: JSON.stringify(body) });
    const wire = { cluster: "attopartners", counts: { cronjobs: 0, jobs: 0 }, cronjobs: [], jobs: [] };
    expect((await post(wire)).status).toBe(422);
    expect((await post({ ...wire, complete: true, counts: { cronjobs: 3, jobs: 0 } })).status).toBe(422);
    expect((await loadReporter(db(), "attopartners")).reporter!.lastReportAt).toBe(T("12:00"));
    // Nothing was emptied either.
    expect(await count("checks", "missing_since IS NOT NULL")).toBe(0);
    expect((await post({ ...wire, complete: true })).status).toBe(200);
  });

  it("codereview#9: reporter outage: one alert, replay credits Jobs", async () => {
    await applyReport(db(), report(), clock(T("12:00")));
    await tick(T("12:11")); // 11 min quiet
    await tick(T("12:12"));
    expect(await count("incidents", "kind = 'reporter_quiet' AND closed_at IS NULL")).toBe(1);
    expect(await count("alerts")).toBe(1);
    // 03:00 runs during the outage; nothing goes late while stale.
    await tick(T("05:00", "2026-12-02"));
    expect(await count("incidents", "kind = 'late'")).toBe(0);
    // Back: the Job that ran is credited, the reporter recovers.
    await applyReport(
      db(),
      report([cronjob({ lastScheduleTime: T("03:00", "2026-12-02") })], [jobObj({ status: "success", completionTime: T("03:20", "2026-12-02") })]),
      clock(T("05:01", "2026-12-02")),
    );
    await tick(T("05:02", "2026-12-02"));
    expect(await count("incidents", "kind = 'late'")).toBe(0);
    expect(await count("incidents", "kind = 'reporter_quiet' AND closed_at IS NULL")).toBe(0);
    expect((await getCheck(R)).lastSuccessAt).toBe(T("03:20", "2026-12-02"));
    expect((await getCheck(R)).nextDueAt).toBe(T("03:00", "2026-12-03"));
  });

  it("report: old failed Jobs (before monitoring, or past attempt retention) aren't replayed", async () => {
    // k8s keeps the last failed Job indefinitely; one from before the check existed is history.
    const old = jobObj({ uid: "old", scheduledAt: T("03:00"), startTime: T("03:00"), status: "failure", reason: "BackoffLimitExceeded", completionTime: T("03:05") });
    await applyReport(db(), report([cronjob()], [old]), clock(T("12:00")));
    expect(await count("attempts")).toBe(0);
    // One recorded, then pruned after 30 days, isn't replayed as a new failure.
    const failed = jobObj({ uid: "f", status: "failure", reason: "DeadlineExceeded", completionTime: T("03:30", "2026-12-02") });
    await applyReport(db(), report([cronjob()], [failed]), clock(T("03:31", "2026-12-02")));
    await db().prepare("UPDATE incidents SET closed_at = ?1, close_reason = 'recovered'").bind(T("03:00", "2026-12-03")).run();
    await db().prepare("DELETE FROM attempts").run();
    await applyReport(db(), report([cronjob()], [failed]), clock(T("04:00", "2027-01-02")));
    expect(await count("incidents", "closed_at IS NULL")).toBe(0);
  });

  it("codereview#9: a reporter outage sends one alert, even for a */5 CronJob", async () => {
    const every5 = cronjob({ name: "poll", schedule: "*/5 * * * *" });
    await applyReport(db(), report([every5]), clock(T("10:00:30".slice(0, 5))));
    // Reporter dies after 10:00. The 10:05 occurrence's grace ends at 10:07,
    // but no report since then has shown whether it ran: not late.
    for (const m of ["10:07", "10:08", "10:09", "10:10", "10:11", "10:30"]) await tick(T(m));
    expect(await count("incidents", "kind = 'late'")).toBe(0);
    expect(await count("incidents", "kind = 'reporter_quiet'")).toBe(1);
    // With the reporter alive and no Job for 11:05, it does go late once a later report lands.
    await applyReport(db(), report([every5]), clock(T("11:00")));
    await applyReport(db(), report([every5]), clock(T("11:08")));
    await tick(T("11:08"));
    expect(await count("incidents", "kind = 'late'")).toBe(1);
  });
});
