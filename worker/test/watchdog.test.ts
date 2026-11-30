import { describe, expect, it } from "vitest";
import { runScheduled } from "../src/tick";
import { db, reset } from "./db";
import { env } from "cloudflare:test";

describe("watchdog", () => {
  it("watchdog: pinged after flush", async () => {
    await reset();
    // A late check, so the tick has an alert to flush before the watchdog.
    const { applySync } = await import("../src/store/source");
    const { job, payload } = await import("./world");
    await applySync(db(), payload([job("send_digest")]), () => "2026-12-01T06:00:00.000Z");
    const order: string[] = [];
    const waits: Promise<unknown>[] = [];
    const fetchFn = (async (url: string) => {
      order.push(String(url));
      return new Response("ok");
    }) as typeof fetch;
    await runScheduled({ ...env, SLACK_WEBHOOK_URL: "https://hooks.slack.test/x", WATCHDOG_URL: "https://hc-ping.test/uuid" }, { waitUntil: (p) => waits.push(p) }, "2026-12-01T08:01:00.000Z", fetchFn);
    await Promise.all(waits);
    expect(order).toEqual(["https://hooks.slack.test/x", "https://hc-ping.test/uuid"]);
    expect(JSON.parse((await db().prepare("SELECT value FROM meta WHERE key = 'watchdog'").first<{ value: string }>())!.value).status).toBe("ok");
  });

  it("watchdog: skipped when unset", async () => {
    const waits: Promise<unknown>[] = [];
    await runScheduled({ ...env, WATCHDOG_URL: undefined }, { waitUntil: (p) => waits.push(p) }, "2026-12-01T08:00:00.000Z");
    expect(waits).toHaveLength(0);
  });

  it("watchdog: tick survives fetch error", async () => {
    const waits: Promise<unknown>[] = [];
    const fetchFn = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    await runScheduled({ ...env, WATCHDOG_URL: "https://hc-ping.test/uuid" }, { waitUntil: (p) => waits.push(p) }, "2026-12-01T08:01:00.000Z", fetchFn);
    await expect(Promise.all(waits)).resolves.toBeDefined();
    expect((await db().prepare("SELECT value FROM meta WHERE key = 'watchdog'").first<{ value: string }>())!.value).toContain("network down");
  });
});
