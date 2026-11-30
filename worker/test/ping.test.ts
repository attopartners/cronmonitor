import { describe, expect, it } from "vitest";
import { KEY, World, job, payload } from "./world";

const T = (hhmm: string, day = "2026-12-01") => `${day}T${hhmm}:00.000Z`;
const K = KEY("send_digest");

/** A world with one nightly 07:00 check, synced at 06:00. */
function nightly(): World {
  const w = new World();
  w.sync(payload([job("send_digest")], { boot: true }), T("06:00"));
  return w;
}

describe("ping rules", () => {
  it("codereview#2: recovered after late → start → success", () => {
    const w = nightly();
    w.tick(T("08:01")); // 07:00 + 1 h grace
    expect(w.open("late")).toHaveLength(1);
    w.deliver(T("08:01"));
    w.ping({ check: K, event: "start", attemptId: "a1", occurrence: T("07:00"), at: T("08:30"), nextDueAt: T("07:00", "2026-12-02") });
    expect(w.open("late")).toHaveLength(0);
    w.ping({ check: K, event: "success", attemptId: "a1", at: T("08:35") });
    expect(w.alerts.map((a) => a.kind)).toEqual(["open", "recovery"]);
    expect(w.check(K).lastSuccessAt).toBe(T("08:35"));
  });

  it("codereview#7: late or duplicate start doesn't reopen", () => {
    const w = nightly();
    w.ping({ check: K, event: "start", attemptId: "a1", occurrence: T("07:00"), at: T("07:00"), nextDueAt: T("07:00", "2026-12-02") });
    w.ping({ check: K, event: "success", attemptId: "a1", at: T("07:05") });
    // The start arrives again (HTTP retry), after the success.
    const d = w.ping({ check: K, event: "start", attemptId: "a1", occurrence: T("07:00"), at: T("07:00") });
    expect(d.attempts).toHaveLength(0);
    expect(w.attempts.get(`${K}|a1`)!.outcome).toBe("success");
    expect(w.check(K).nextDueAt).toBe(T("07:00", "2026-12-02"));
  });

  it("ping: duplicate terminal delivery inert", () => {
    const w = nightly();
    w.ping({ check: K, event: "start", attemptId: "a1", occurrence: T("07:00"), at: T("07:00") });
    w.ping({ check: K, event: "failure", attemptId: "a1", at: T("07:01"), final: true, error: "boom" });
    expect(w.open("failing")).toHaveLength(1);
    const d1 = w.ping({ check: K, event: "failure", attemptId: "a1", at: T("07:01"), final: true, error: "boom" });
    const d2 = w.ping({ check: K, event: "success", attemptId: "a1", at: T("07:02") });
    expect([d1, d2].every((d) => d.checks.length + d.attempts.length + d.incidents.length + d.alerts.length === 0)).toBe(true);
    expect(w.alerts).toHaveLength(1);
  });

  it("codex1#6: Sidekiq retry is a new attempt", () => {
    const w = nightly();
    w.ping({ check: K, event: "start", attemptId: "a1", jid: "j1", occurrence: T("07:00"), at: T("07:00") });
    w.ping({ check: K, event: "failure", attemptId: "a1", jid: "j1", at: T("07:01"), final: false, error: "blip" });
    expect(w.open()).toHaveLength(0); // non-final: recorded only
    w.ping({ check: K, event: "start", attemptId: "a2", jid: "j1", occurrence: T("07:00"), at: T("07:02") });
    w.ping({ check: K, event: "success", attemptId: "a2", jid: "j1", at: T("07:03") });
    expect(w.attempts.get(`${K}|a1`)!.outcome).toBe("failure");
    expect(w.attempts.get(`${K}|a2`)!.outcome).toBe("success");
    expect(w.alerts).toHaveLength(0);
  });

  it("ping: a start with the jid of an unfinished attempt abandons it (dashboard only)", () => {
    const w = nightly();
    w.ping({ check: K, event: "start", attemptId: "a1", jid: "j1", occurrence: T("07:00"), at: T("07:00") });
    w.ping({ check: K, event: "start", attemptId: "a2", jid: "j1", occurrence: T("07:00"), at: T("07:30") });
    expect(w.attempts.get(`${K}|a1`)!.outcome).toBe("abandoned");
    expect(w.open()).toHaveLength(0);
  });

  it("codex2#2: death-handler promotion, delivered twice", () => {
    const w = nightly();
    w.ping({ check: K, event: "start", attemptId: "a1", occurrence: T("07:00"), at: T("07:00") });
    w.ping({ check: K, event: "failure", attemptId: "a1", at: T("07:01"), final: false, error: "boom" });
    expect(w.open("failing")).toHaveLength(0);
    w.ping({ check: K, event: "failure", attemptId: "a1", at: T("09:00", "2026-12-20"), final: true, error: "boom" });
    expect(w.attempts.get(`${K}|a1`)!.final).toBe(true);
    expect(w.open("failing")).toHaveLength(1);
    const again = w.ping({ check: K, event: "failure", attemptId: "a1", at: T("09:00", "2026-12-20"), final: true, error: "boom" });
    expect(again.incidents).toHaveLength(0);
    expect(w.alerts.filter((a) => a.kind === "open")).toHaveLength(1);
  });

  it("codex2#4: late recovery only for the same or a later occurrence", () => {
    const w = new World();
    w.sync(payload([job("hourly", { schedule: "0 * * * *", intervalSeconds: 3600, nextDueAt: T("01:00") })]), T("00:30"));
    const H = KEY("hourly");
    w.tick(T("01:16")); // grace 15 min: 01:00 is late
    expect(w.open("late")[0]!.subject).toBe(T("01:00"));
    // The 00:00 run (started before) finishes now: it must not close 01:00.
    w.ping({ check: H, event: "start", attemptId: "z", occurrence: T("00:00"), at: T("00:00") });
    w.ping({ check: H, event: "success", attemptId: "z", at: T("01:30") });
    expect(w.open("late")).toHaveLength(1);
    // A start for 02:00 does.
    w.ping({ check: H, event: "start", attemptId: "b", occurrence: T("02:00"), at: T("02:00") });
    expect(w.open("late")).toHaveLength(0);
  });

  it("selfcheck#b: failing closes only for the same or a later occurrence", () => {
    const w = new World();
    w.sync(payload([job("hourly", { schedule: "0 * * * *", intervalSeconds: 3600, nextDueAt: T("01:00") })]), T("00:30"));
    const H = KEY("hourly");
    w.ping({ check: H, event: "start", attemptId: "z", occurrence: T("00:00"), at: T("00:00") });
    w.ping({ check: H, event: "start", attemptId: "a", occurrence: T("01:00"), at: T("01:00") });
    w.ping({ check: H, event: "failure", attemptId: "a", at: T("01:01"), final: true, error: "x" });
    expect(w.open("failing")).toHaveLength(1);
    w.ping({ check: H, event: "success", attemptId: "z", at: T("01:30") }); // 00:00 finishing late
    expect(w.open("failing")).toHaveLength(1);
    w.ping({ check: H, event: "success", attemptId: "b", occurrence: T("02:00"), at: T("02:01") });
    expect(w.open("failing")).toHaveLength(0);
  });

  it("codex1#2: newer success doesn't hide an older hang or failure", () => {
    const w = new World();
    w.sync(payload([job("hourly", { schedule: "0 * * * *", intervalSeconds: 3600, nextDueAt: T("00:00") })]), T("00:00"));
    const H = KEY("hourly");
    w.ping({ check: H, event: "start", attemptId: "hung", occurrence: T("00:00"), at: T("00:00") });
    w.ping({ check: H, event: "start", attemptId: "ok", occurrence: T("01:00"), at: T("01:00") });
    w.ping({ check: H, event: "success", attemptId: "ok", at: T("01:01") });
    w.tick(T("01:02")); // runtime clamp(3600) = 1 h: 00:00 has been running 62 min
    expect(w.open("stuck").map((i) => i.subject)).toEqual([T("00:00")]);
    w.ping({ check: H, event: "success", attemptId: "ok2", occurrence: T("02:00"), at: T("02:01") });
    expect(w.open("stuck")).toHaveLength(1);
  });

  it("codereview#10: unregistered check from ping", () => {
    const w = new World();
    const U = KEY("mystery");
    w.ping({ check: U, event: "start", attemptId: "a", occurrence: T("07:00"), at: T("07:00") });
    const c = w.check(U);
    expect(c.scheduleKind).toBeNull();
    expect(c.lastStartAt).toBe(T("07:00"));
    // Never evaluated: no late, no stuck, even days later.
    w.tick(T("07:00", "2026-12-05"));
    expect(w.open()).toHaveLength(0);
  });

  it("ping: a paused check opens no failing incident", () => {
    const w = nightly();
    w.checks.set(K, { ...w.check(K), pausedUntil: "forever" });
    w.ping({ check: K, event: "failure", attemptId: "a", occurrence: T("07:00"), at: T("07:01"), final: true, error: "x" });
    expect(w.open()).toHaveLength(0);
  });

  it("ping: grouped failing gets its own alert when the headline closes first", () => {
    const w = new World();
    w.sync(payload([job("hourly", { schedule: "0 * * * *", intervalSeconds: 3600, nextDueAt: T("01:00") })]), T("00:30"));
    const H = KEY("hourly");
    w.ping({ check: H, event: "failure", attemptId: "a", occurrence: T("01:00"), at: T("01:01"), final: true, error: "x" });
    w.ping({ check: H, event: "failure", attemptId: "b", occurrence: T("02:00"), at: T("02:01"), final: true, error: "x" });
    expect(w.alerts.filter((a) => a.kind === "open")).toHaveLength(1);
    // Dismissing the headline (the dashboard uses the same Transition) promotes 02:00.
    const [head] = w.open("failing").filter((i) => i.subject === T("01:00"));
    w.apply({ checks: [], attempts: [], incidents: [{ ...head!, closedAt: T("03:00"), closeReason: "dismissed" }], alerts: [], sources: [], reporters: [], syncs: [] }, T("03:00"));
    // A later transition on the check notices the orphan.
    w.tick(T("03:01"));
    expect(w.alerts.filter((a) => a.kind === "open")).toHaveLength(2);
    expect(w.open("failing")[0]!.detail?.grouped).toBeUndefined();
  });
});
