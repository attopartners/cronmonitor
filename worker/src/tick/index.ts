import type { Env } from "../env";
import { evaluate } from "./evaluate";
import { flushOutbox } from "./outbox";

/**
 * The cron trigger, every minute: evaluate, flush the outbox, then ping the
 * watchdog (spec §13, decision 5). The watchdog is pinged only after the
 * flush, so a tick that dies before then goes quiet and healthchecks.io alerts.
 */
export async function runScheduled(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, now = new Date().toISOString(), fetchFn: typeof fetch = fetch) {
  const stats = await evaluate(env.DB, now);
  const outbox = await flushOutbox(env.DB, { webhook: env.SLACK_WEBHOOK_URL, baseUrl: env.BASE_URL ?? "https://cron.atto.dev", now, fetchFn });
  console.log(JSON.stringify({ event: "tick", now, ...stats, outbox }));
  if (env.WATCHDOG_URL) ctx.waitUntil(pingWatchdog(env.DB, env.WATCHDOG_URL, now, fetchFn));
  return { stats, outbox };
}

/** Never throws: a failed watchdog ping is logged and recorded for the health page. */
export async function pingWatchdog(db: D1Database, url: string, now: string, fetchFn: typeof fetch = fetch): Promise<void> {
  let status: string;
  try {
    const res = await fetchFn(url, { method: "GET", signal: AbortSignal.timeout(10_000) });
    status = res.ok ? "ok" : `HTTP ${res.status}`;
  } catch (err) {
    status = `error: ${String((err as Error)?.message ?? err).slice(0, 200)}`;
  }
  if (status !== "ok") console.warn(JSON.stringify({ event: "watchdog_failed", status }));
  try {
    await db
      .prepare("INSERT INTO meta (key, value) VALUES ('watchdog', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify({ at: now, status }))
      .run();
  } catch (err) {
    console.warn(JSON.stringify({ event: "watchdog_record_failed", error: String(err) }));
  }
}
