import { beforeEach, describe, expect, it } from "vitest";
import { decidePing } from "../src/domain/ping";
import { decideTick } from "../src/domain/tick";
import { StaleRead, commit } from "../src/store/commit";
import { loadCheckSnapshot, loadTickChecks, loadTickSnapshots } from "../src/store/load";
import { applyPing } from "../src/store/ping";
import { applySync } from "../src/store/source";
import { clock, count, db, getCheck, incidents, reset } from "./db";
import { KEY, job, payload } from "./world";

const T = (hhmm: string, day = "2026-12-01") => `${day}T${hhmm}:00.000Z`;
const K = KEY("send_digest");
const ev = (e: Partial<Parameters<typeof decidePing>[1]>) =>
  ({ check: K, event: "start", attemptId: "a1", jid: null, occurrence: T("07:00"), at: T("07:00"), nextDueAt: null, final: null, error: null, ...e }) as Parameters<typeof decidePing>[1];

beforeEach(async () => {
  await reset();
  await applySync(db(), payload([job("send_digest")], { boot: true }), clock(T("06:00")));
});

describe("store", () => {
  it("store: sync, ping and tick round-trip through D1", async () => {
    await applyPing(db(), ev({}), clock(T("07:00")));
    await applyPing(db(), ev({ event: "success", at: T("07:03") }), clock(T("07:03")));
    const c = await getCheck(K);
    expect(c.lastSuccessAt).toBe(T("07:03"));
    expect(c.latestOutcome).toBe("success");
    expect(c.version).toBe(2);
    expect(await count("fence_asserts")).toBe(0);
  });

  it("codex1#3: interleaved writers: the loser writes nothing", async () => {
    await applyPing(db(), ev({}), clock(T("07:00")));
    // Both read the same version: the tick at 13:01 would open stuck; the ping would succeed it.
    const checks = await loadTickChecks(db());
    const [tickRead] = await loadTickSnapshots(db(), checks, new Set());
    const pingRead = await loadCheckSnapshot(db(), K, "a1", null);
    const tickDecision = decideTick(tickRead!.snap, T("13:01"));
    expect(tickDecision.incidents.map((i) => i.kind)).toEqual(["stuck"]);
    const pingDecision = decidePing(pingRead.snap, ev({ event: "success", at: T("13:01") }), T("13:01"));

    await commit(db(), pingRead.readSet, pingDecision, T("13:01"));
    await expect(commit(db(), tickRead!.readSet, tickDecision, T("13:01"))).rejects.toBeInstanceOf(StaleRead);
    expect(await count("incidents")).toBe(0);
    expect(await count("alerts")).toBe(0);
    expect((await getCheck(K)).latestOutcome).toBe("success");

    // The other order: the tick wins, the ping's stale decision writes nothing, and its retry applies cleanly.
    await applyPing(db(), ev({ attemptId: "a2", occurrence: T("07:00", "2026-12-02"), at: T("07:00", "2026-12-02") }), clock(T("07:00", "2026-12-02")));
    const tick2 = (await loadTickSnapshots(db(), await loadTickChecks(db()), new Set()))[0]!;
    const ping2 = await loadCheckSnapshot(db(), K, "a2", null);
    await commit(db(), tick2.readSet, decideTick(tick2.snap, T("13:01", "2026-12-02")), T("13:01", "2026-12-02"));
    const stalePing = decidePing(ping2.snap, ev({ event: "success", attemptId: "a2", at: T("13:02", "2026-12-02") }), T("13:02", "2026-12-02"));
    await expect(commit(db(), ping2.readSet, stalePing, T("13:02", "2026-12-02"))).rejects.toBeInstanceOf(StaleRead);
    expect(await count("attempts", "attempt_id = 'a2' AND outcome = 'running'")).toBe(1);
    await applyPing(db(), ev({ event: "success", attemptId: "a2", at: T("13:02", "2026-12-02") }), clock(T("13:02", "2026-12-02")));
    const stuck = await incidents("kind = 'stuck'");
    expect(stuck).toHaveLength(1);
    expect(stuck[0]!.closeReason).toBe("recovered");
  });

  it("codex2#2: promotion twice gives one alert", async () => {
    await applyPing(db(), ev({}), clock(T("07:00")));
    await applyPing(db(), ev({ event: "failure", final: false, error: "boom", at: T("07:01") }), clock(T("07:01")));
    // Two death-handler deliveries read the same state and both decide to promote.
    const promote = ev({ event: "failure", final: true, error: "boom", at: T("09:00", "2026-12-20") });
    const r1 = await loadCheckSnapshot(db(), K, "a1", null);
    const r2 = await loadCheckSnapshot(db(), K, "a1", null);
    await commit(db(), r1.readSet, decidePing(r1.snap, promote, T("09:00", "2026-12-20")), T("09:00", "2026-12-20"));
    await expect(commit(db(), r2.readSet, decidePing(r2.snap, promote, T("09:00", "2026-12-20")), T("09:00", "2026-12-20"))).rejects.toBeInstanceOf(StaleRead);
    // And a third, read afterwards, is inert.
    await applyPing(db(), promote, clock(T("09:01", "2026-12-20")));
    expect(await count("attempts", "final = 1")).toBe(1);
    expect(await count("incidents", "kind = 'failing'")).toBe(1);
    expect(await count("alerts", "kind = 'open'")).toBe(1);
  });

  it("store: retired check not loaded for tick", async () => {
    await applySync(db(), payload([job("other")]), clock(T("06:01")));
    await db().prepare("UPDATE checks SET retired_at = ?1 WHERE key = ?2").bind(T("06:02"), KEY("send_digest")).run();
    await applyPing(db(), ev({ check: KEY("unregistered") }), clock(T("06:03")));
    const keys = (await loadTickChecks(db())).map((c) => c.key);
    // send_digest is retired and the unregistered check is skipped; only other is evaluated.
    expect(keys).toEqual([KEY("other")]);
    await db().prepare("UPDATE checks SET retired_at = NULL, missing_since = ?1 WHERE key = ?2").bind(T("06:04"), KEY("send_digest")).run();
    expect((await loadTickChecks(db())).map((c) => c.key)).toEqual([KEY("other")]); // missing is skipped too
    await applySync(db(), payload([job("other"), job("send_digest")]), clock(T("06:05")));
    expect((await loadTickChecks(db())).map((c) => c.key).sort()).toEqual([KEY("other"), KEY("send_digest")]);
  });

  it("store: attempt upserts can only close or promote (defence in depth)", async () => {
    await applyPing(db(), ev({}), clock(T("07:00")));
    await applyPing(db(), ev({ event: "success", at: T("07:01") }), clock(T("07:01")));
    const { snap, readSet } = await loadCheckSnapshot(db(), K, "a1", null);
    // A buggy decision trying to reopen the attempt, with a valid fence.
    await commit(db(), readSet, { checks: [snap.check!], attempts: [{ ...snap.attempt!, finishedAt: null, outcome: "running" }], incidents: [], alerts: [], sources: [], reporters: [], syncs: [] }, T("07:02"));
    expect(await count("attempts", "outcome = 'success'")).toBe(1);
  });

  it("store: closing an incident drops its unsent opening alert", async () => {
    await (async () => {
      const [t] = await loadTickSnapshots(db(), await loadTickChecks(db()), new Set());
      await commit(db(), t!.readSet, decideTick(t!.snap, T("08:01")), T("08:01"));
    })();
    expect(await count("alerts", "kind = 'open' AND dropped_at IS NULL")).toBe(1);
    await applyPing(db(), ev({ at: T("08:02") }), clock(T("08:02")));
    expect(await count("alerts", "kind = 'open' AND dropped_at IS NOT NULL")).toBe(1);
    expect(await count("alerts", "kind = 'recovery'")).toBe(0);
  });
});
