import { type Context, Hono } from "hono";
import type { Env } from "../env";
import { RaceExhausted } from "../store/commit";
import { applyPing } from "../store/ping";
import { applySync } from "../store/source";
import { bearerAuth, readJson } from "./auth";
import { handleReport } from "./report";
import { Invalid, parsePing, parseSync } from "./validate";

export const now = () => new Date().toISOString();

export const api = new Hono<{ Bindings: Env }>();
api.use("*", bearerAuth());

/** Parse, apply, and map failures: 400 with the field path, 503 when the race was lost every time. */
async function ingest<T>(c: Context<{ Bindings: Env }>, parse: (v: unknown) => T, apply: (v: T) => Promise<unknown>) {
  const body = await readJson(c.req.raw);
  if (!body.ok) return c.json({ error: body.error }, body.status);
  let value: T;
  try {
    value = parse(body.value);
  } catch (err) {
    if (err instanceof Invalid) return c.json({ error: err.message, path: err.path }, 400);
    throw err;
  }
  try {
    await apply(value);
  } catch (err) {
    if (err instanceof RaceExhausted) return c.json({ error: "busy, retry" }, 503, { "retry-after": "1" });
    throw err;
  }
  return c.json({ ok: true });
}

api.post("/sync", (c) => ingest(c, parseSync, (p) => applySync(c.env.DB, p, now)));
api.post("/ping", (c) => ingest(c, parsePing, (e) => applyPing(c.env.DB, e, now)));
api.post("/report", (c) => handleReport(c));
