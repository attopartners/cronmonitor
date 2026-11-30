import { beforeEach, describe, expect, it } from "vitest";
import { decidePing } from "../src/domain/ping";
import { StaleRead, commit } from "../src/store/commit";
import { loadCheckSnapshot } from "../src/store/load";
import { applyPing } from "../src/store/ping";
import { applySync } from "../src/store/source";
import { evaluate } from "../src/tick/evaluate";
import { flushOutbox } from "../src/tick/outbox";
import { clock, count, db, reset } from "./db";
import { KEY, job, payload } from "./world";

const T = (hhmm: string, day = "2026-12-01") => `${day}T${hhmm}:00.000Z`;
const K = KEY("send_digest");
const HOOK = "https://hooks.slack.test/x";

/** A fake Slack: records posts, answers with `status`, optionally runs `during` mid-request. */
function slack(status = 200, during?: () => Promise<void>) {
  const posts: { text: string; blocks: { text?: { text: string } }[] }[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    posts.push(JSON.parse(init.body as string));
    if (during) await during();
    return new Response(status === 200 ? "ok" : "boom", { status });
  }) as typeof fetch;
  return { posts, fetchFn };
}

const flush = (now: string, fetchFn: typeof fetch, extra = {}) => flushOutbox(db(), { webhook: HOOK, baseUrl: "https://cron.atto.dev", now, fetchFn, ...extra });
const start = (at: string, id = "a1", occurrence = T("07:00")) =>
  ({ check: K, event: "start", attemptId: id, jid: null, occurrence, at, nextDueAt: T("07:00", "2026-12-02"), final: null, error: null }) as const;

beforeEach(async () => {
  await reset();
});

describe("outbox", () => {
  it("outbox: 12 late in one ns → one post", async () => {
    await applySync(db(), payload(Array.from({ length: 12 }, (_, i) => job(`job${i}`))), clock(T("06:00")));
    await applySync(db(), payload([job("x")], { namespace: "another-app" }), clock(T("06:00")));
    await evaluate(db(), T("08:01"));
    const s = slack();
    const r = await flush(T("08:01"), s.fetchFn);
    expect(r.sent).toBe(13);
    expect(s.posts).toHaveLength(2);
    const bally = s.posts.find((p) => p.text.includes("example-app"))!;
    expect(bally.text).toBe("attopartners/example-app: 12 scheduled-job problems");
    expect(JSON.stringify(bally.blocks)).toContain("job11");
    expect(await count("incidents", "alert_sent_at IS NOT NULL")).toBe(13);
    expect((await flush(T("08:02"), s.fetchFn)).sent).toBe(0);
  });

  it("outbox: a late alert on an unsupported scheduler version gives the likely cause", async () => {
    await applySync(db(), payload([job("send_digest")], { unsupported: "sidekiq-cron 2.4.0" }), clock(T("06:00")));
    await applySync(db(), payload([job("other")], { namespace: "other-app" }), clock(T("06:00")));
    await evaluate(db(), T("08:01"));
    const s = slack();
    await flush(T("08:01"), s.fetchFn);
    const text = (p: (typeof s.posts)[0]) => JSON.stringify(p.blocks);
    const flagged = s.posts.find((p) => text(p).includes("send_digest"))!;
    expect(text(flagged)).toContain("Likely cause: sidekiq-cron 2.4.0 is outside the gem's tested range; runs aren't being reported.");
    expect(text(s.posts.find((p) => text(p).includes("other"))!)).not.toContain("Likely cause");
  });

  it("outbox: open+close before send → silent", async () => {
    await applySync(db(), payload([job("send_digest")]), clock(T("06:00")));
    await evaluate(db(), T("08:01"));
    await applyPing(db(), start(T("08:01")), clock(T("08:01")));
    const s = slack();
    await flush(T("08:01"), s.fetchFn);
    expect(s.posts).toHaveLength(0);
    expect(await count("alerts", "dropped_at IS NOT NULL")).toBe(1);
  });

  it("outbox: Slack 500 retried then dead after 24h", async () => {
    await applySync(db(), payload([job("send_digest")]), clock(T("06:00")));
    await evaluate(db(), T("08:01"));
    const s = slack(500);
    expect((await flush(T("08:01"), s.fetchFn)).failed).toBe(1);
    expect((await flush(T("08:01"), s.fetchFn)).failed).toBe(0); // not due again until 08:02
    expect((await flush(T("08:02"), s.fetchFn)).failed).toBe(1);
    const row = await db().prepare("SELECT send_attempts, next_attempt_at, last_error FROM alerts").first<{ send_attempts: number; next_attempt_at: string; last_error: string }>();
    expect(row).toMatchObject({ send_attempts: 2, next_attempt_at: T("08:04") });
    expect(row!.last_error).toContain("Slack 500");
    // Retried every 15 minutes after that; marked dead on the first failure past 24 h.
    let deadAt: string | null = null;
    for (let t = Date.parse(T("08:04")); t < Date.parse(T("09:00", "2026-12-02")) && !deadAt; t += 60_000) {
      const now = new Date(t).toISOString();
      if ((await flush(now, s.fetchFn)).dead) deadAt = now;
    }
    expect(deadAt! >= T("08:01", "2026-12-02") && deadAt! < T("08:20", "2026-12-02")).toBe(true);
    expect(await count("alerts", "dead_at IS NOT NULL")).toBe(1);
    expect((await flush(T("09:00", "2026-12-02"), slack().fetchFn)).sent).toBe(0);
    // Minute-by-minute flushes over a day: slow on CI runners, so a longer limit.
  }, 30_000);

  it("gate2#3: success ping lands while Slack POST in flight → exactly one recovery after 200", async () => {
    await applySync(db(), payload([job("send_digest")]), clock(T("06:00")));
    await evaluate(db(), T("08:01"));
    const success = { ...start(T("08:01")), event: "success" as const };
    const s = slack(200, async () => {
      await applyPing(db(), success, clock(T("08:01")));
    });
    await flush(T("08:01"), s.fetchFn);
    // The closure couldn't drop the claimed alert; recording saw the closure and queued the recovery.
    expect(await count("alerts", "kind = 'recovery'")).toBe(1);
    const s2 = slack();
    await flush(T("08:02"), s2.fetchFn);
    expect(s2.posts).toHaveLength(1);
    expect(s2.posts[0]!.text).toBe("attopartners/example-app: recovered");
    expect(await count("alerts", "kind = 'recovery'")).toBe(1);
  });

  it("gate2r2#2: closure reads, delivery records, closure commits → closure rejected, recomputed, one recovery", async () => {
    await applySync(db(), payload([job("send_digest")]), clock(T("06:00")));
    await evaluate(db(), T("08:01"));
    const closureRead = await loadCheckSnapshot(db(), K, "a1", null);
    const closure = decidePing(closureRead.snap, start(T("08:01")), T("08:01"));
    expect(closure.alerts).toHaveLength(0); // read before delivery: no recovery
    await flush(T("08:01"), slack().fetchFn);
    await expect(commit(db(), closureRead.readSet, closure, T("08:01"))).rejects.toBeInstanceOf(StaleRead);
    await applyPing(db(), start(T("08:01")), clock(T("08:02")));
    expect(await count("alerts", "kind = 'recovery'")).toBe(1);
  });

  it("gate2r2#2: delivery reads, closure commits, delivery records → one recovery", async () => {
    await applySync(db(), payload([job("send_digest")]), clock(T("06:00")));
    await evaluate(db(), T("08:01"));
    let once = false;
    await flush(T("08:01"), slack().fetchFn, {
      afterRecordRead: async () => {
        if (once) return;
        once = true;
        await applyPing(db(), start(T("08:01")), clock(T("08:01")));
      },
    });
    expect(await count("incidents", "closed_at IS NOT NULL AND alert_sent_at IS NOT NULL")).toBe(1);
    expect(await count("alerts", "kind = 'recovery'")).toBe(1);
    expect(await count("alerts", "kind = 'open' AND sent_at IS NOT NULL")).toBe(1);
  });

  it("gate2#3: overlapping ticks send once", async () => {
    await applySync(db(), payload([job("send_digest")]), clock(T("06:00")));
    await evaluate(db(), T("08:01"));
    const inner = slack();
    const outer = slack(200, async () => {
      await flush(T("08:01"), inner.fetchFn); // a second tick starts mid-POST
    });
    await flush(T("08:01"), outer.fetchFn);
    expect(outer.posts.length + inner.posts.length).toBe(1);
    // After the claim expires a lost tick's alert is sent again only if still unsent.
    await flush(T("08:05"), inner.fetchFn);
    expect(outer.posts.length + inner.posts.length).toBe(1);
  });

  it("outbox: schedule_removed alert is held 10 minutes", async () => {
    await applySync(db(), payload([job("a"), job("b")]), clock(T("06:00")));
    await applySync(db(), payload([job("a")], { revision: "rev2" }), clock(T("06:00")));
    const s = slack();
    await flush(T("06:09"), s.fetchFn);
    expect(s.posts).toHaveLength(0);
    await flush(T("06:10"), s.fetchFn);
    expect(JSON.stringify(s.posts[0])).toContain("removed from the schedule in revision `rev2`");
  });

  it("outbox: a record step that fails after Slack's 200 still ends in one recovery", async () => {
    await applySync(db(), payload([job("send_digest")]), clock(T("06:00")));
    await evaluate(db(), T("08:01"));
    // Recording fails (D1 error) after the post went out; the tick carries on.
    const r = await flush(T("08:01"), slack().fetchFn, { afterRecordRead: async () => { throw new Error("D1 down"); } });
    expect(r.sent).toBe(0);
    // The incident closes before the claim expires: closure sees no alert sent.
    await applyPing(db(), start(T("08:02")), clock(T("08:02")));
    expect(await count("alerts", "kind = 'recovery'")).toBe(0);
    // Next claim after expiry: the alert may have been posted, so it is recorded, not dropped.
    const s = slack();
    await flush(T("08:04"), s.fetchFn);
    expect(await count("alerts", "kind = 'open' AND sent_at IS NOT NULL AND dropped_at IS NULL")).toBe(1);
    expect(await count("alerts", "kind = 'recovery'")).toBe(1);
    await flush(T("08:05"), s.fetchFn);
    expect(s.posts.map((p) => p.text)).toEqual(["attopartners/example-app: recovered"]);
  });
});
