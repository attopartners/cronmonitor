/** @jsxImportSource hono/jsx */
// The dashboard (spec §12, plan 2.8). Every route here is behind the Access
// middleware (2.7). Every action is a POST, refused unless same-origin, and is
// written to `audit` in the same fenced batch as its change.
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { type CheckAction, decideCheckAction } from "../domain/actions";
import { closeIncident } from "../domain/rules";
import { emptyDecision } from "../domain/types";
import type { Env } from "../env";
import { RaceExhausted, transact } from "../store/commit";
import { incidentEntry, loadCheckSnapshot, toIncident } from "../store/load";
import { post as slackPost } from "../tick/slack";
import { accessMiddleware } from "./access";
import { checkPage, health, overview } from "./data";
import { CheckPage, HealthPage, Overview, checkHref } from "./pages";

type Web = { Bindings: Env; Variables: { actor: string } };
export const web = new Hono<Web>();
const now = () => new Date().toISOString();

/**
 * Cross-site POSTs are refused: the Origin header must name this host. Access
 * cookies are SameSite=Lax by default, so this is the second lock, not the first.
 */
export function sameOrigin(): MiddlewareHandler<Web> {
  return async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origin = c.req.header("origin");
      if (!origin || origin !== new URL(c.req.url).origin) return c.text("Forbidden: cross-origin request", 403);
    }
    await next();
  };
}

web.use("*", accessMiddleware());
web.use("*", sameOrigin());

web.get("/", async (c) => {
  const data = await overview(c.env.DB);
  return c.html(<Overview {...data} now={now()} ns={c.req.query("ns") ?? null} />);
});

web.get("/checks/:key{.+}", async (c) => {
  const data = await checkPage(c.env.DB, c.req.param("key"));
  if (!data) return c.text("No such check", 404);
  return c.html(<CheckPage {...data} now={now()} />);
});

web.get("/health", async (c) => {
  const data = await health(c.env.DB, now());
  return c.html(<HealthPage {...data} now={now()} flash={c.req.query("flash") ?? null} />);
});

const audit = (db: D1Database, at: string, email: string, action: string, checkKey: string | null, detail: unknown) =>
  db.prepare("INSERT INTO audit (at, email, action, check_key, detail) VALUES (?1, ?2, ?3, ?4, ?5)").bind(at, email, action, checkKey, JSON.stringify(detail));

const seconds = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 && n <= 365 * 86400 ? n : null;
};

async function checkAction(c: Context<Web>, key: string, a: CheckAction) {
  try {
    await transact(c.env.DB, async () => {
      const { snap, readSet } = await loadCheckSnapshot(c.env.DB, key, "", null);
      const t = now();
      const decision = decideCheckAction(snap, a, t);
      const extra = snap.check ? [audit(c.env.DB, t, c.get("actor"), a.action, key, a)] : [];
      return { readSet, decision, now: t, extra };
    });
  } catch (err) {
    if (err instanceof RaceExhausted) return c.text("The check changed while saving; try again.", 503);
    throw err;
  }
  return c.redirect(checkHref(key), 303);
}

web.post("/checks/:key{.+}/pause", async (c) => {
  const body = await c.req.parseBody();
  // Empty means "until resumed"; anything else must be a valid duration, so a
  // typo can't pause a check forever.
  const raw = typeof body.seconds === "string" ? body.seconds.trim() : "";
  const secs = seconds(raw);
  if (raw !== "" && secs === null) return c.text("Invalid pause duration", 400);
  return checkAction(c, c.req.param("key"), { action: "pause", seconds: secs });
});
web.post("/checks/:key{.+}/resume", (c) => checkAction(c, c.req.param("key"), { action: "resume" }));
web.post("/checks/:key{.+}/retire", (c) => checkAction(c, c.req.param("key"), { action: "retire" }));
web.post("/checks/:key{.+}/overrides", async (c) => {
  const body = await c.req.parseBody();
  return checkAction(c, c.req.param("key"), {
    action: "overrides",
    graceSeconds: seconds(body.grace),
    runtimeSeconds: seconds(body.runtime),
  });
});

web.post("/incidents/:id/dismiss", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT * FROM incidents WHERE id = ?1").bind(id).first();
  if (!row) return c.text("No such incident", 404);
  const incident = toIncident(row);
  if (incident.checkKey) return checkAction(c, incident.checkKey, { action: "dismiss", incidentId: id });
  // Source- or cluster-level: the incident row is its own fence.
  try {
  await transact(c.env.DB, async () => {
    const fresh = toIncident((await c.env.DB.prepare("SELECT * FROM incidents WHERE id = ?1").bind(id).first())!);
    const t = now();
    const d = emptyDecision();
    if (fresh.closedAt === null) d.incidents.push(closeIncident(fresh, "dismissed", t).incident);
    return { readSet: [incidentEntry(fresh)], decision: d, now: t, extra: d.incidents.length ? [audit(c.env.DB, t, c.get("actor"), "dismiss", null, { incidentId: id, scope: fresh.scope })] : [] };
  });
  } catch (err) {
    if (err instanceof RaceExhausted) return c.text("The incident changed while saving; try again.", 503);
    throw err;
  }
  return c.redirect("/", 303);
});

web.post("/slack-test", async (c) => {
  const t = now();
  let flash: string;
  if (!c.env.SLACK_WEBHOOK_URL) flash = "SLACK_WEBHOOK_URL is not set.";
  else {
    try {
      await slackPost(c.env.SLACK_WEBHOOK_URL, { text: `cronmonitor test message from ${c.get("actor")} at ${t}` });
      flash = "Test message sent.";
    } catch (err) {
      flash = `Slack refused: ${String((err as Error).message).slice(0, 200)}`;
    }
  }
  await audit(c.env.DB, t, c.get("actor"), "slack_test", null, { result: flash }).run();
  return c.redirect(`/health?flash=${encodeURIComponent(flash)}`, 303);
});
