import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { buildReport, config, occurrenceOf, pollOnce } from "../reporter.mjs";

const fixture = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url))).items;
const RULE = { skipTolerations: [{ key: "attopartners.net/environment", value: "staging" }] };
const report = () => buildReport("attopartners", fixture("cronjobs"), fixture("jobs"), RULE);
const names = (r) => r.cronjobs.map((c) => `${c.namespace}/${c.name}`);

describe("fixture → payload", () => {
  it("staging skipped", () => {
    assert.ok(!names(report()).includes("shop-stg/import"));
    assert.ok(names(report()).includes("shop/import"));
    assert.ok(!report().jobs.some((j) => j.uid === "uid-staging"));
    // With no rule (another cluster's config), nothing is skipped as staging.
    assert.ok(names(buildReport("other-cluster", fixture("cronjobs"), [], { skipTolerations: [] })).includes("shop-stg/import"));
  });

  // The worker pauses it; left out, it would read as removed.
  it("suspended reported as suspend: true", () => {
    const { cronjobs } = report();
    const paused = cronjobs.find((c) => c.namespace === "billing" && c.name === "paused");
    assert.equal(paused?.suspend, true);
    assert.ok(cronjobs.filter((c) => c !== paused).every((c) => c.suspend === false));
  });

  it("ignored skipped", () => {
    assert.ok(!names(report()).includes("billing/ignored"));
  });

  it("occurrence from annotation", () => {
    const j = report().jobs.find((x) => x.uid === "uid-annotated");
    assert.equal(j.scheduled_at, "2026-12-01T03:00:00.000Z");
    assert.equal(j.status, "success");
    assert.equal(j.completion_time, "2026-12-01T03:20:00.000Z");
  });

  it("occurrence from name suffix", () => {
    const j = report().jobs.find((x) => x.uid === "uid-suffix");
    assert.equal(j.scheduled_at, new Date(29933460 * 60_000).toISOString());
    assert.equal(j.scheduled_at, "2026-11-30T03:00:00.000Z");
    assert.equal(j.status, "failure");
    assert.equal(j.reason, "BackoffLimitExceeded");
  });

  it("a hand-made Job whose suffix is Unix seconds has no occurrence (not one in the year 5370)", () => {
    const job = { metadata: { name: "verify-1788252767", creationTimestamp: "2026-09-01T08:52:47Z" } };
    assert.equal(occurrenceOf(job, "verify"), null);
    // The controller's own suffix (minutes) is at or before creation, so it stands.
    const ctl = { metadata: { name: "verify-29933460", creationTimestamp: "2026-11-30T03:00:01Z" } };
    assert.equal(occurrenceOf(ctl, "verify"), "2026-11-30T03:00:00.000Z");
  });

  it("a Job with neither condition is running; Jobs not owned by a CronJob are left out", () => {
    const r = report();
    assert.equal(r.jobs.find((x) => x.uid === "uid-running").status, "running");
    assert.ok(!r.jobs.some((x) => x.uid === "uid-adhoc"));
  });

  it("0 5 31 2 * passes through", () => {
    const c = report().cronjobs.find((x) => x.name === "rds-backup-manual");
    assert.equal(c.schedule, "0 5 31 2 *");
    assert.equal(c.time_zone, "UTC");
  });

  it("history-limit warning", () => {
    const r = report();
    assert.match(r.cronjobs.find((x) => x.namespace === "shop").warnings[0], /successfulJobsHistoryLimit is 0/);
    assert.deepEqual(r.cronjobs.find((x) => x.name === "rds-backup-nightly").warnings, []);
  });

  it("report is marked complete with matching counts", () => {
    const r = report();
    assert.equal(r.complete, true);
    assert.deepEqual(r.counts, { cronjobs: r.cronjobs.length, jobs: r.jobs.length });
    assert.equal(r.cronjobs.find((x) => x.name === "rds-backup-nightly").active_deadline_seconds, 7200);
    assert.equal(r.cronjobs.find((x) => x.namespace === "shop").time_zone, "Europe/London");
  });
});

/** A fake API server: pages per path, an optional failing page, and a recording ingest. */
function fakeApi({ failCronjobs = false, failJobsPage2 = false } = {}) {
  const posted = [];
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/api/v1/report") {
      posted.push(JSON.parse(init.body));
      return new Response("{}", { status: 200 });
    }
    if (u.pathname === "/apis/batch/v1/cronjobs") {
      if (failCronjobs) return new Response("boom", { status: 500 });
      return Response.json({ items: fixture("cronjobs"), metadata: {} });
    }
    if (u.pathname === "/apis/batch/v1/jobs") {
      const all = fixture("jobs");
      if (!u.searchParams.get("continue")) return Response.json({ items: all.slice(0, 2), metadata: { continue: "page2" } });
      if (failJobsPage2) return new Response("expired", { status: 410 });
      return Response.json({ items: all.slice(2), metadata: {} });
    }
    return new Response("?", { status: 404 });
  };
  return { posted, fetchFn };
}

const cfg = { ...config({ CRONMONITOR_CLUSTER: "attopartners", CRONMONITOR_SECRET: "s", STAGING_RULE: JSON.stringify(RULE), KUBE_API_URL: "https://k8s" }) };

describe("config", () => {
  it("interval is clamped; junk falls back to 60 s", () => {
    assert.equal(config({ INTERVAL_SECONDS: "abc" }).intervalMs, 60_000);
    assert.equal(config({ INTERVAL_SECONDS: "0" }).intervalMs, 10_000);
    assert.equal(config({}).intervalMs, 60_000);
  });
});

describe("poll", () => {
  it("paginates, posts one complete report, then writes the liveness marker", async () => {
    const api = fakeApi();
    const marks = [];
    await pollOnce(cfg, api.fetchFn, { readToken: async () => "tok\n", mark: async (p) => marks.push(p) });
    assert.equal(api.posted.length, 1);
    assert.equal(api.posted[0].counts.jobs, 3);
    assert.deepEqual(marks, ["/var/run/cronmonitor/last-success"]);
  });

  it("gate2#2: page 2 of Jobs fails after page 1 succeeded → nothing posted, marker untouched", async () => {
    const api = fakeApi({ failJobsPage2: true });
    const marks = [];
    await assert.rejects(pollOnce(cfg, api.fetchFn, { readToken: async () => "tok", mark: async (p) => marks.push(p) }), /HTTP 410/);
    assert.equal(api.posted.length, 0);
    assert.equal(marks.length, 0);
  });

  it("gate2#2: CronJob list 500 → nothing posted", async () => {
    const api = fakeApi({ failCronjobs: true });
    const marks = [];
    await assert.rejects(pollOnce(cfg, api.fetchFn, { readToken: async () => "tok", mark: async (p) => marks.push(p) }), /HTTP 500/);
    assert.equal(api.posted.length, 0);
    assert.equal(marks.length, 0);
  });

  it("a refused report leaves the marker untouched", async () => {
    const api = fakeApi();
    const marks = [];
    const fetchFn = async (url, init) => (String(url).endsWith("/api/v1/report") ? new Response("busy", { status: 503 }) : api.fetchFn(url, init));
    await assert.rejects(pollOnce(cfg, fetchFn, { readToken: async () => "tok", mark: async (p) => marks.push(p) }), /HTTP 503/);
    assert.equal(marks.length, 0);
  });
});

describe("contract", () => {
  it("report matches the golden file the worker's parser is tested against", () => {
    const golden = JSON.parse(readFileSync(new URL("./fixtures/report.golden.json", import.meta.url)));
    assert.deepEqual(report(), golden);
  });
});
