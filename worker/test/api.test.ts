import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { count, getCheck, reset } from "./db";

const URL_ = "https://cron.atto.dev/api/v1";
const post = (path: string, body: unknown, token: string | null = "test-secret", raw?: string) =>
  SELF.fetch(`${URL_}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: raw ?? JSON.stringify(body),
  });

// Times near the real clock: the API refuses times far in the future.
const BASE = Math.floor(Date.now() / 3600_000) * 3600_000;
const NOW = (s: number) => new Date(BASE + s * 1000).toISOString();
const FUT = (days: number) => new Date(BASE + days * 86400_000).toISOString();

const K = "attopartners/example-app/sidekiq_cron/send_digest";
const sync = {
  cluster: "attopartners", namespace: "example-app", source: "sidekiq_cron", revision: "r1", hostname: "example-app-sidekiq-1", boot: true,
  jobs: [{ key: "send_digest", class: "DigestJob", schedule_kind: "cron", schedule: "0 7 * * 1-5", time_zone: "Europe/London",
           schedule_label: "0 7 * * 1-5 Europe/London", interval_seconds: 86400, next_due_at: FUT(1), paused: false }],
};

beforeEach(reset);
afterEach(() => vi.restoreAllMocks());

describe("ingest auth", () => {
  it("auth: 401 without bearer", async () => {
    expect((await post("/sync", sync, null)).status).toBe(401);
    expect((await post("/sync", sync, "wrong")).status).toBe(401);
    expect(await count("checks")).toBe(0);
  });

  it("auth: next secret accepted", async () => {
    // CRONMONITOR_SECRET_NEXT isn't bound in the test config; exercise the middleware directly.
    const { bearerAuth } = await import("../src/api/auth");
    const { Hono } = await import("hono");
    const app = new Hono<{ Bindings: { CRONMONITOR_SECRET?: string; CRONMONITOR_SECRET_NEXT?: string } }>();
    app.use("*", bearerAuth() as never);
    app.post("/x", (c) => c.text("ok"));
    const env = { CRONMONITOR_SECRET: "old", CRONMONITOR_SECRET_NEXT: "new" };
    const call = (t: string) => app.request("/x", { method: "POST", headers: { authorization: `Bearer ${t}` } }, env);
    expect((await call("new")).status).toBe(200);
    expect((await call("old")).status).toBe(200);
    expect((await call("other")).status).toBe(401);
    expect((await app.request("/x", { method: "POST", headers: { authorization: "Bearer x" } }, {})).status).toBe(401);
  });

  it("auth: timing-safe compare used", async () => {
    const spy = vi.spyOn(crypto.subtle, "timingSafeEqual");
    const { safeEqual } = await import("../src/api/auth");
    expect(await safeEqual("test-secret", "test-secret")).toBe(true);
    expect(await safeEqual("test-secret", "test-secreT")).toBe(false);
    expect(await safeEqual("short", "a much longer secret")).toBe(false);
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

describe("ingest validation", () => {
  it("validate: 400 names the field path", async () => {
    const bad = { ...sync, jobs: [{ ...sync.jobs[0], schedule_kind: "weekly" }] };
    const res = await post("/sync", bad);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ path: "$.jobs[0].schedule_kind" });
    const r2 = await post("/ping", { check: K, event: "failure", attempt_id: "a", at: "2026-12-01T07:00:00Z" });
    expect(await r2.json()).toMatchObject({ path: "$.final" });
    expect((await post("/ping", {}, "test-secret", "{not json")).status).toBe(400);
    expect((await post("/sync", { ...sync, source: "k8s" })).status).toBe(400);
    const r3 = await post("/ping", { check: K, event: "start", attempt_id: "a", at: new Date(Date.now() + 3 * 86400_000).toISOString() });
    expect(await r3.json()).toMatchObject({ path: "$.at", error: "$.at: too far in the future" });
    expect((await post("/ping", { check: "a b/ns/sidekiq_cron/x", event: "start", attempt_id: "a", at: NOW(0) })).status).toBe(400);
  });

  it("validate: body over 1 MiB refused", async () => {
    const res = await post("/sync", null, "test-secret", JSON.stringify({ ...sync, pad: "x".repeat(1024 * 1024) }));
    expect(res.status).toBe(413);
  });
});

describe("e2e", () => {
  it("e2e through SELF.fetch and real D1: sync → ping start → success", async () => {
    expect((await post("/sync", sync)).status).toBe(200);
    expect((await getCheck(K)).nextDueAt).toBe(FUT(1));
    const start = { check: K, event: "start", attempt_id: "a1", jid: "j1", occurrence: FUT(1), at: NOW(2), next_due_at: FUT(2) };
    expect((await post("/ping", start)).status).toBe(200);
    expect((await post("/ping", start)).status).toBe(200); // retried delivery: inert
    expect((await post("/ping", { check: K, event: "success", attempt_id: "a1", at: NOW(180) })).status).toBe(200);
    const c = await getCheck(K);
    expect(c.nextDueAt).toBe(FUT(2));
    expect(c.lastSuccessAt).toBe(NOW(180));
    expect(c.latestOutcome).toBe("success");
    expect(await count("attempts")).toBe(1);
  });
});

describe("sync: unsupported", () => {
  it("sync: unsupported is accepted and stored; a long value is refused", async () => {
    expect((await post("/sync", { ...sync, unsupported: "sidekiq-cron 1.13.0" })).status).toBe(200);
    expect((await getCheck(K)).sourceInfo).toEqual({ unsupported: "sidekiq-cron 1.13.0" });
    expect((await post("/sync", { ...sync, unsupported: "x".repeat(201) })).status).toBe(400);
  });
});
