import { beforeEach, describe, expect, it } from "vitest";
import { applyReport } from "../src/api/report";
import { applyPing } from "../src/store/ping";
import { applySync } from "../src/store/source";
import { evaluate } from "../src/tick/evaluate";
import { clock, count, db, reset } from "./db";
import { KEY, job, payload } from "./world";

const T = (hhmm: string, day = "2026-12-01") => `${day}T${hhmm}:00.000Z`;

beforeEach(reset);

describe("tick evaluate", () => {
  it("tick: end to end — late, reminder, retire, reporter quiet, prune", async () => {
    await applySync(db(), payload([job("a"), job("b")]), clock(T("06:00")));
    await applyReport(db(), { cluster: "attopartners", cronjobs: [], jobs: [] }, clock(T("06:00")));
    await evaluate(db(), T("08:01"));
    expect(await count("incidents", "kind = 'late'")).toBe(2);
    expect(await count("incidents", "kind = 'reporter_quiet'")).toBe(1);
    await applySync(db(), payload([job("a")]), clock(T("08:02")));
    await evaluate(db(), T("08:03", "2026-12-09"));
    expect(await count("checks", "retired_at IS NOT NULL")).toBe(1);
    expect(await count("incidents", "kind = 'schedule_removed' AND close_reason = 'retired'")).toBe(1);
    expect(await db().prepare("SELECT value FROM meta WHERE key = 'last_tick_at'").first("value")).toBe(T("08:03", "2026-12-09"));
    await applyPing(db(), { check: KEY("a"), event: "start", attemptId: "old", jid: null, occurrence: T("07:00"), at: T("07:00"), nextDueAt: null, final: null, error: null }, clock(T("07:00")));
    await evaluate(db(), T("08:00", "2027-01-05"));
    expect(await count("attempts")).toBe(0);
  });

  it("tick: retiring the last missing check from the dashboard closes schedule_removed silently", async () => {
    const { decideCheckAction } = await import("../src/domain/actions");
    const { loadCheckSnapshot } = await import("../src/store/load");
    const { commit } = await import("../src/store/commit");
    await applySync(db(), payload([job("a"), job("b")]), clock(T("06:00")));
    await applySync(db(), payload([job("a")]), clock(T("06:01")));
    await evaluate(db(), T("06:30"));
    const { snap, readSet } = await loadCheckSnapshot(db(), KEY("b"), "", null);
    await commit(db(), readSet, decideCheckAction(snap, { action: "retire" }, T("07:00")), T("07:00"));
    // A sync in the same minute, before the tick, mustn't call it "back in the schedule".
    await applySync(db(), payload([job("a")]), clock(T("07:00")));
    await evaluate(db(), T("07:01"));
    const [removed] = await db().prepare("SELECT close_reason FROM incidents WHERE kind = 'schedule_removed'").all<{ close_reason: string }>().then((r) => r.results);
    expect(removed!.close_reason).toBe("retired");
    expect(await count("alerts", "kind = 'recovery'")).toBe(0);
  });

  it("tick: dashboard-retired last check with no further sync: the tick closes it", async () => {
    const { decideCheckAction } = await import("../src/domain/actions");
    const { loadCheckSnapshot } = await import("../src/store/load");
    const { commit } = await import("../src/store/commit");
    await applySync(db(), payload([job("a"), job("b")], { namespace: "gone" }), clock(T("06:00")));
    await applySync(db(), payload([], { namespace: "gone" }), clock(T("06:01")));
    for (const k of ["a", "b"]) {
      const { snap, readSet } = await loadCheckSnapshot(db(), KEY(k, "sidekiq_cron", "gone"), "", null);
      await commit(db(), readSet, decideCheckAction(snap, { action: "retire" }, T("07:00")), T("07:00"));
    }
    await evaluate(db(), T("07:01"));
    expect(await count("incidents", "kind = 'schedule_removed' AND close_reason = 'retired'")).toBe(1);
  });

  it("tick: 500 checks under budget", async () => {
    // 50 namespaces × 10 jobs, with a month of attempts on half of them.
    for (let n = 0; n < 50; n++) {
      const ns = `ns${n}`;
      await applySync(db(), payload(Array.from({ length: 10 }, (_, i) => job(`job${i}`, { nextDueAt: T("07:00", "2026-12-02") })), { namespace: ns }), clock(T("06:00")));
    }
    const stmts = [];
    for (let n = 0; n < 25; n++)
      for (let d = 0; d < 30; d++)
        for (let i = 0; i < 10; i++) {
          const at = new Date(Date.parse(T("07:00", "2026-11-01")) + d * 86400_000).toISOString();
          stmts.push(
            db().prepare("INSERT INTO attempts (check_key, attempt_id, occurrence, started_at, finished_at, outcome) VALUES (?1, ?2, ?3, ?3, ?3, 'success')")
              .bind(KEY(`job${i}`, "sidekiq_cron", `ns${n}`), `a${d}`, at),
          );
        }
    for (let i = 0; i < stmts.length; i += 500) await db().batch(stmts.slice(i, i + 500));
    expect(await count("checks")).toBe(500);
    expect(await count("attempts")).toBe(7500);

    // A quiet minute: nothing due.
    const t0 = performance.now();
    const quiet = await evaluate(db(), T("12:00"));
    const quietMs = performance.now() - t0;
    expect(quiet.checks).toBe(500);
    expect(quiet.committed).toBe(0);
    expect(quietMs).toBeLessThan(1000);

    // The plan's budget is for evaluation. A minute where every check goes late
    // commits 500 times; report it, and keep it well inside the 15-minute
    // cron-trigger wall limit.
    const t1 = performance.now();
    const loud = await evaluate(db(), T("08:01", "2026-12-02"));
    const loudMs = performance.now() - t1;
    expect(loud.committed).toBe(500);
    console.log(`tick bench: quiet ${quietMs.toFixed(0)} ms, all-late ${loudMs.toFixed(0)} ms`);
    expect(loudMs).toBeLessThan(10_000);
    // Seeding 7,500 attempts plus the 10 s budget above can't fit vitest's 5 s
    // default on a slow builder (Workers Builds took 5.3 s).
  }, 30_000);
});
