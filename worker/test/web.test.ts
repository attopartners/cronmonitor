import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { resetJwksCache } from "../src/web/access";
import { applySync } from "../src/store/source";
import { stripCells } from "../src/web/pages";
import type { Attempt, Incident } from "../src/domain/types";
import { clock, count, db, getCheck, reset } from "./db";
import { KEY, job, payload } from "./world";

const TEAM = "https://atto.cloudflareaccess.com";
const AUD = "aud-cronmonitor";
const HOST = "https://cron.atto.dev";
let privateKey: CryptoKey;

beforeEach(async () => {
  await reset();
  resetJwksCache();
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    if (url.includes("/cdn-cgi/access/certs")) return Response.json({ keys: [{ ...jwk, kid: "k", alg: "RS256", use: "sig" }] });
    return new Response("ok");
  });
});
afterEach(() => vi.restoreAllMocks());

const jwt = (aud = AUD, email = "staff@attopartners.com") =>
  new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(TEAM).setAudience(aud).setIssuedAt().setExpirationTime("1h").sign(privateKey);

async function call(path: string, init: RequestInit & { token?: string | null; envOver?: Record<string, unknown> } = {}) {
  const { token, envOver, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token) headers.set("cf-access-jwt-assertion", token);
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${HOST}${path}`, { ...rest, headers }), { ...env, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ...envOver } as never, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const K = KEY("send_digest");

describe("access", () => {
  it("access: missing JWT 403", async () => {
    expect((await call("/")).status).toBe(403);
    expect((await call("/", { token: await jwt() })).status).toBe(200);
  });
  it("access: wrong aud 403", async () => {
    expect((await call("/", { token: await jwt("someone-else") })).status).toBe(403);
  });
  it("access: wrong email domain 403", async () => {
    expect((await call("/", { token: await jwt(AUD, "x@attopartners.com.evil.io") })).status).toBe(403);
  });
  it("access: vars unset 403", async () => {
    expect((await call("/", { token: await jwt(), envOver: { ACCESS_AUD: "" } })).status).toBe(403);
    expect((await call("/health", { token: await jwt(), envOver: { ACCESS_TEAM_DOMAIN: undefined } })).status).toBe(403);
  });
  it("access: /api/v1 not gated", async () => {
    const res = await call("/api/v1/ping", { method: "POST", headers: { authorization: "Bearer test-secret" }, body: "{}" });
    expect(res.status).toBe(400); // reached validation: bearer auth, no Access
    expect((await call("/healthz")).status).toBe(200);
  });
});

describe("dashboard", () => {
  beforeEach(async () => {
    await applySync(db(), payload([job("send_digest")]), clock(new Date().toISOString()));
  });

  it("web: pages render", async () => {
    const token = await jwt();
    expect(await (await call("/", { token })).text()).toContain("send_digest");
    const page = await call(`/checks/${encodeURIComponent(K)}`, { token });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Stuck after");
    expect((await call(`/checks/${encodeURIComponent("nope/x/sidekiq_cron/y")}`, { token })).status).toBe(404);
  });

  it("web: pause writes audit row", async () => {
    const res = await call(`/checks/${encodeURIComponent(K)}/pause`, {
      method: "POST", token: await jwt(),
      headers: { origin: HOST, "content-type": "application/x-www-form-urlencoded" }, body: form({ seconds: "3600" }),
    });
    expect(res.status).toBe(303);
    expect((await getCheck(K)).pausedUntil).not.toBeNull();
    const row = await db().prepare("SELECT email, action, check_key FROM audit").first();
    expect(row).toEqual({ email: "staff@attopartners.com", action: "pause", check_key: K });
    // Resume, also audited.
    await call(`/checks/${encodeURIComponent(K)}/resume`, { method: "POST", token: await jwt(), headers: { origin: HOST } });
    expect((await getCheck(K)).pausedUntil).toBeNull();
    expect(await count("audit")).toBe(2);
  });

  it("web: cross-origin POST rejected", async () => {
    const token = await jwt();
    for (const origin of ["https://evil.example", null]) {
      const res = await call(`/checks/${encodeURIComponent(K)}/retire`, { method: "POST", token, headers: origin ? { origin } : {} });
      expect(res.status).toBe(403);
    }
    expect((await getCheck(K)).retiredAt).toBeNull();
    expect(await count("audit")).toBe(0);
  });

  it("web: dismiss closes an incident and audits it", async () => {
    await db().prepare(
      `INSERT INTO incidents (id, check_key, cluster, namespace, scope, kind, subject, incident_key, opened_at)
       VALUES ('i1', ?1, 'attopartners', 'example-app', ?1, 'stuck', 's', ?2, '2026-12-01T00:00:00.000Z')`,
    ).bind(K, `${K}|stuck|s`).run();
    const res = await call("/incidents/i1/dismiss", { method: "POST", token: await jwt(), headers: { origin: HOST } });
    expect(res.status).toBe(303);
    expect(await count("incidents", "close_reason = 'dismissed'")).toBe(1);
    expect(await count("audit", "action = 'dismiss'")).toBe(1);
  });

  it("web: an unsupported scheduler version shows instead of late", async () => {
    await applySync(db(), payload([job("send_digest")], { unsupported: "sidekiq-cron 1.13.0" }), clock(new Date().toISOString()));
    await db().prepare(
      `INSERT INTO incidents (id, check_key, cluster, namespace, scope, kind, subject, incident_key, opened_at)
       VALUES ('i1', ?1, 'attopartners', 'example-app', ?1, 'late', 's', ?2, '2026-12-01T00:00:00.000Z')`,
    ).bind(K, `${K}|late|s`).run();
    const token = await jwt();
    const list = await (await call("/", { token })).text();
    expect(list).toContain(">unsupported version<");
    expect(list).not.toContain(`class="s-late"`);
    const page = await (await call(`/checks/${encodeURIComponent(K)}`, { token })).text();
    expect(page).toContain("sidekiq-cron 1.13.0");
  });

  it("web: overview run strip shows the last 24 attempts, oldest first, then missed runs", async () => {
    const ins = db().prepare(
      `INSERT INTO attempts (check_key, attempt_id, occurrence, started_at, finished_at, outcome, final, error)
       VALUES (?1, ?2, ?3, ?3, ?3, ?4, ?5, NULL)`,
    );
    // 30 runs: the six oldest are failures and must fall outside the strip.
    await db().batch(Array.from({ length: 30 }, (_, n) => {
      const at = new Date(Date.UTC(2026, 10, 1, n)).toISOString();
      return n < 6 ? ins.bind(K, `a${n}`, at, "failure", 1) : ins.bind(K, `a${n}`, at, "success", null);
    }));
    await db().prepare(
      `INSERT INTO incidents (id, check_key, cluster, namespace, scope, kind, subject, incident_key, opened_at, detail)
       VALUES ('i1', ?1, 'attopartners', 'example-app', ?1, 'late', 's', ?2, '2026-12-01T00:00:00.000Z', '{"missed":2}')`,
    ).bind(K, `${K}|late|s`).run();
    const html = await (await call("/", { token: await jwt() })).text();
    expect(html).toContain('aria-label="Last 24 runs: 22 success, 2 missed"');
    expect(html).not.toContain('title="failure');
    // The two missed runs push the strip on: it starts at 08:00.
    expect(html.indexOf("success · 2026-11-01 08:00 UTC")).toBeGreaterThan(-1);
    expect(html).not.toContain("2026-11-01 07:00 UTC");
  });

  it("web: a late run that served a missed occurrence is not also shown as missed", () => {
    const run = (occurrence: string, outcome: Attempt["outcome"] = "success") =>
      ({ checkKey: K, attemptId: occurrence, jid: null, occurrence, startedAt: occurrence, finishedAt: occurrence, outcome, final: outcome === "failure" ? false : null, error: null }) as Attempt;
    const late = { kind: "late", subject: "2026-11-01T01:00:00.000Z", detail: { missed: 3, lastMissed: "2026-11-01T03:00:00.000Z" } } as unknown as Incident;
    // The first missed occurrence ran late (twice, a retry); two are still outstanding.
    const cells = stripCells([run("2026-11-01T00:00:00.000Z"), run("2026-11-01T01:00:00.000Z", "failure"), run("2026-11-01T01:00:00.000Z")], [late], 6);
    expect(cells.map((c) => c.kind)).toEqual(["none", "success", "failure", "success", "missed", "missed"]);
  });

  it("web: retries of one occurrence keep their order in the strip", async () => {
    const at = "2026-11-01T10:00:00.000Z";
    await db().batch([
      db().prepare(`INSERT INTO attempts (check_key, attempt_id, occurrence, started_at, finished_at, outcome, final) VALUES (?1, 'z-first', ?2, ?2, ?2, 'failure', 0)`).bind(K, at),
      db().prepare(`INSERT INTO attempts (check_key, attempt_id, occurrence, started_at, finished_at, outcome, final) VALUES (?1, 'a-retry', ?2, '2026-11-01T10:05:00.000Z', '2026-11-01T10:05:00.000Z', 'success', NULL)`).bind(K, at),
    ]);
    const token = await jwt();
    for (const path of ["/", `/checks/${encodeURIComponent(K)}`]) {
      const html = await (await call(path, { token })).text();
      expect(html.indexOf('title="failure (will retry)')).toBeLessThan(html.indexOf('title="success · 2026-11-01 10:00'));
      expect(html.indexOf('title="failure (will retry)')).toBeGreaterThan(-1);
    }
  });

  it("web: the stylesheet is sent unescaped", async () => {
    const html = await (await call("/", { token: await jwt() })).text();
    const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
    expect(css).toContain('"Geist Mono"');
    expect(css).toContain(".hero > div");
    expect(css).not.toMatch(/&(quot|gt|lt|amp|#39);/);
  });

  it("web: skipped Jobs shown on /health", async () => {
    await db().prepare(
      `INSERT INTO reporters (cluster, last_report_at, last_counts, last_skipped) VALUES ('attopartners', ?1, '{"cronjobs":1,"jobs":0,"skipped":1}', ?2)`,
    ).bind(new Date().toISOString(), JSON.stringify([{ namespace: "rds-backup", name: "rds-backup-archive-verify-1788252767", path: "$.jobs[0].scheduled_at", error: "$.jobs[0].scheduled_at: too far in the future" }])).run();
    const html = await (await call("/health", { token: await jwt() })).text();
    expect(html).toContain("Skipped Jobs");
    expect(html).toContain("rds-backup/rds-backup-archive-verify-1788252767");
    expect(html).toContain("too far in the future");
  });

  it("web: identity cross-check shown", async () => {
    const t = new Date().toISOString();
    await applySync(db(), payload([job("send_digest")], { hostname: "example-app-sidekiq-7d9f6c8b5-x2x9q" }), clock(t));
    await applySync(db(), payload([job("send_digest")], { hostname: "another-app-sidekiq-55c8d9f7b-abcde" }), clock(t));
    const html = await (await call("/health", { token: await jwt() })).text();
    expect(html).toContain("attopartners/example-app/sidekiq_cron");
    expect(html).toContain("another-app-sidekiq");
    expect(html).toContain("example-app-sidekiq");
  });
});
