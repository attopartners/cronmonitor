import { beforeEach, describe, expect, it } from "vitest";
import { decidePing } from "../src/domain/ping";
import { decideSync } from "../src/domain/sync";
import { decideTick } from "../src/domain/tick";
import { StaleRead, commit } from "../src/store/commit";
import { loadCheckSnapshot, loadSourceSnapshot, loadTickChecks, loadTickSnapshots } from "../src/store/load";
import { applyPing } from "../src/store/ping";
import { applySync } from "../src/store/source";
import { clock, count, db, getCheck, incidents, reset } from "./db";
import { KEY, job, payload } from "./world";

const T = (hhmm: string, day = "2026-12-01") => `${day}T${hhmm}:00.000Z`;
const K = KEY("send_digest");
const NS = ["attopartners", "example-app", "sidekiq_cron"] as const;
const readSource = (p: ReturnType<typeof payload>) => loadSourceSnapshot(db(), ...NS, p.jobs.map((j) => j.key));

beforeEach(async () => {
  await reset();
  await applySync(db(), payload([job("send_digest"), job("other")], { boot: true }), clock(T("06:00")));
});

describe("source-level sync fence", () => {
  it("gate2#1: interleaved full and empty syncs → exactly one snapshot", async () => {
    const full = payload([job("send_digest"), job("other")], { hostname: "old" });
    const empty = payload([], { hostname: "new", revision: "rev2" });
    const rFull = await readSource(full);
    const rEmpty = await readSource(empty);
    await commit(db(), rEmpty.readSet, decideSync(rEmpty.snap, empty, T("06:10")), T("06:10"));
    await expect(commit(db(), rFull.readSet, decideSync(rFull.snap, full, T("06:10")), T("06:10"))).rejects.toBeInstanceOf(StaleRead);
    // The empty snapshot stands whole: both missing, one removal incident, one sync logged.
    expect(await count("checks", "missing_since IS NOT NULL")).toBe(2);
    expect(await count("incidents", "kind = 'schedule_removed' AND closed_at IS NULL")).toBe(1);
    expect(await count("syncs")).toBe(2);
    // The full sync's retry recomputes from it: both return, the incident closes silently.
    await applySync(db(), full, clock(T("06:11")));
    expect(await count("checks", "missing_since IS NOT NULL")).toBe(0);
    expect(await count("incidents", "closed_at IS NULL")).toBe(0);
    expect(await count("alerts", "dropped_at IS NULL")).toBe(0);
  });

  it("gate2#1: sync commits, then ping → ping retries onto the post-sync state", async () => {
    const pingRead = await loadCheckSnapshot(db(), K, "a1", null);
    await applySync(db(), payload([job("send_digest", { schedule: "0 8 * * *", nextDueAt: T("08:00") }), job("other")]), clock(T("06:30")));
    const e = { check: K, event: "start" as const, attemptId: "a1", jid: null, occurrence: T("08:00"), at: T("08:00"), nextDueAt: T("08:00", "2026-12-02"), final: null, error: null };
    await expect(commit(db(), pingRead.readSet, decidePing(pingRead.snap, e, T("08:00")), T("08:00"))).rejects.toBeInstanceOf(StaleRead);
    // Nothing of the stale ping landed, and the sync's schedule change survives.
    expect(await count("attempts")).toBe(0);
    expect((await getCheck(K)).schedule).toBe("0 8 * * *");
    await applyPing(db(), e, clock(T("08:00")));
    const c = await getCheck(K);
    expect(c.schedule).toBe("0 8 * * *");
    expect(c.nextDueAt).toBe(T("08:00", "2026-12-02"));
    expect(await count("attempts")).toBe(1);
  });

  it("gate2r2#1: sync reads, ping commits start for N, sync commits → sync rejected, recomputed, next_due_at stays N+1, no late", async () => {
    const redeploy = payload([job("send_digest", { nextDueAt: T("07:00", "2026-12-02") }), job("other")], { boot: true });
    const syncRead = await readSource(redeploy);
    await applyPing(db(), { check: K, event: "start", attemptId: "a1", jid: null, occurrence: T("07:00"), at: T("07:00"), nextDueAt: T("07:00", "2026-12-02"), final: null, error: null }, clock(T("07:00")));
    // The sync's decision, computed before the start, would write next_due_at back to 07:00.
    const stale = decideSync(syncRead.snap, redeploy, T("07:01"));
    expect(stale.checks.find((c) => c.key === K)!.nextDueAt).toBe(T("07:00"));
    await expect(commit(db(), syncRead.readSet, stale, T("07:01"))).rejects.toBeInstanceOf(StaleRead);
    await applySync(db(), redeploy, clock(T("07:01")));
    expect((await getCheck(K)).nextDueAt).toBe(T("07:00", "2026-12-02"));
    for (const { snap, readSet } of await loadTickSnapshots(db(), await loadTickChecks(db()), new Set())) {
      const d = decideTick(snap, T("08:30"));
      if (d.checks.length) await commit(db(), readSet, d, T("08:30"));
    }
    expect(await incidents("kind = 'late' AND check_key = '" + K + "'")).toHaveLength(0);
  });

  it("gate2#1: two syncs racing → at most one schedule_removed", async () => {
    const without = payload([job("other")], { revision: "rev2" });
    const a = await readSource(without);
    const b = await readSource(without);
    await commit(db(), a.readSet, decideSync(a.snap, without, T("06:10")), T("06:10"));
    await expect(commit(db(), b.readSet, decideSync(b.snap, without, T("06:10")), T("06:10"))).rejects.toBeInstanceOf(StaleRead);
    await applySync(db(), without, clock(T("06:11")));
    expect(await count("incidents", "kind = 'schedule_removed'")).toBe(1);
    expect(await count("alerts", "kind = 'open'")).toBe(1);
  });
});
