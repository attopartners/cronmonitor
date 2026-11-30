import type { MiddlewareHandler } from "hono";
import type { Env } from "../env";

const enc = new TextEncoder();

/**
 * Constant-time string comparison. Both sides are hashed first, so the
 * comparison is always between equal-length buffers and the secret's length
 * doesn't leak either; then the Workers runtime's timingSafeEqual compares them.
 */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

/**
 * Ingest auth (spec §4.3): `Authorization: Bearer <secret>`, accepted against
 * CRONMONITOR_SECRET or, during a rotation, CRONMONITOR_SECRET_NEXT. With no
 * secret configured every request is refused.
 */
export function bearerAuth(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (!m) return c.json({ error: "unauthorized" }, 401);
    const token = m[1]!.trim();
    const secrets = [c.env.CRONMONITOR_SECRET, c.env.CRONMONITOR_SECRET_NEXT].filter((s): s is string => !!s && s.length > 0);
    let ok = false;
    for (const s of secrets) if (await safeEqual(token, s)) ok = true; // no early exit
    if (!ok) return c.json({ error: "unauthorized" }, 401);
    await next();
  };
}

/** Request bodies over this are refused with 413 (plan 2.1). */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Read a JSON body of at most MAX_BODY_BYTES. */
export async function readJson(req: Request): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return { ok: false, status: 413, error: "body too large" };
  const reader = req.body?.getReader();
  if (!reader) return { ok: false, status: 400, error: "empty body" };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return { ok: false, status: 413, error: "body too large" };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const ch of chunks) {
    buf.set(ch, off);
    off += ch.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    return { ok: false, status: 400, error: "invalid JSON" };
  }
}
