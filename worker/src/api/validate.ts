// Hand-written guards for the ingest payloads. Each returns the normalised
// domain value or a 400 error naming the offending field path.
import type { PingEvent } from "../domain/ping";
import { parseCheckKey } from "../domain/ping";
import { isValidTimeZone } from "../domain/schedule";
import type { SyncJob, SyncPayload } from "../domain/sync";
import { iso } from "../domain/time";
import type { ScheduleKind, Source } from "../domain/types";

export class Invalid extends Error {
  constructor(public readonly path: string, message: string) {
    super(`${path}: ${message}`);
  }
}

export type Obj = Record<string, unknown>;

export function obj(v: unknown, path: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Invalid(path, "expected an object");
  return v as Obj;
}

export function str(o: Obj, k: string, path: string, opts: { max?: number; optional?: boolean } = {}): string | null {
  const v = o[k];
  if (v === undefined || v === null) {
    if (opts.optional) return null;
    throw new Invalid(`${path}.${k}`, "required");
  }
  if (typeof v !== "string") throw new Invalid(`${path}.${k}`, "expected a string");
  if (!opts.optional && v.length === 0) throw new Invalid(`${path}.${k}`, "must not be empty");
  if (v.length > (opts.max ?? 500)) throw new Invalid(`${path}.${k}`, `longer than ${opts.max ?? 500}`);
  return v;
}

export const reqStr = (o: Obj, k: string, path: string, max?: number): string => str(o, k, path, { max })!;

/** How far ahead of the worker's clock a time may be. Further ones would stick (a due time never reached). */
export const DAY = 86400;
export const NEXT_DUE_AHEAD = 400 * DAY;

export function time(o: Obj, k: string, path: string, optional = false, maxAheadSeconds = DAY, nowMs = Date.now()): string | null {
  const v = str(o, k, path, { optional, max: 64 });
  if (v === null) return null;
  let t: string;
  try {
    t = iso(v);
  } catch {
    throw new Invalid(`${path}.${k}`, "not an ISO 8601 time");
  }
  if (Date.parse(t) > nowMs + maxAheadSeconds * 1000) throw new Invalid(`${path}.${k}`, "too far in the future");
  return t;
}

export function int(o: Obj, k: string, path: string, optional = true): number | null {
  const v = o[k];
  if (v === undefined || v === null) {
    if (optional) return null;
    throw new Invalid(`${path}.${k}`, "required");
  }
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 10 * 365 * 86400) throw new Invalid(`${path}.${k}`, "expected a non-negative integer");
  return v;
}

export function bool(o: Obj, k: string, path: string, dflt: boolean): boolean {
  const v = o[k];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "boolean") throw new Invalid(`${path}.${k}`, "expected a boolean");
  return v;
}

export function arr(o: Obj, k: string, path: string, max = 5000): unknown[] {
  const v = o[k];
  if (!Array.isArray(v)) throw new Invalid(`${path}.${k}`, "expected an array");
  if (v.length > max) throw new Invalid(`${path}.${k}`, `more than ${max} items`);
  return v;
}

const NAME = /^[a-z0-9]([a-z0-9._-]{0,251}[a-z0-9])?$/i;
export function name(o: Obj, k: string, path: string): string {
  const v = reqStr(o, k, path, 253);
  if (!NAME.test(v)) throw new Invalid(`${path}.${k}`, "not a valid name");
  return v;
}

const GEM_SOURCES: readonly Source[] = ["sidekiq_cron", "sidekiq_scheduler", "solid_queue"];
const KINDS: readonly ScheduleKind[] = ["cron", "interval", "manual"];

function syncJob(v: unknown, path: string): SyncJob {
  const o = obj(v, path);
  const key = reqStr(o, "key", path, 200);
  if (key.includes("|")) throw new Invalid(`${path}.key`, "must not contain '|'");
  const kind = reqStr(o, "schedule_kind", path) as ScheduleKind;
  if (!KINDS.includes(kind)) throw new Invalid(`${path}.schedule_kind`, `expected one of ${KINDS.join(", ")}`);
  const tz = str(o, "time_zone", path, { optional: true, max: 64 }) || "UTC";
  if (!isValidTimeZone(tz)) throw new Invalid(`${path}.time_zone`, "unknown time zone");
  const interval = int(o, "interval_seconds", path);
  if (kind === "interval" && !interval) throw new Invalid(`${path}.interval_seconds`, "required for interval kind");
  return {
    key,
    jobClass: str(o, "class", path, { optional: true, max: 200 }),
    scheduleKind: kind,
    schedule: str(o, "schedule", path, { optional: true, max: 200 }),
    timeZone: tz,
    scheduleLabel: str(o, "schedule_label", path, { optional: true, max: 200 }),
    intervalSeconds: interval,
    nextDueAt: time(o, "next_due_at", path, true, NEXT_DUE_AHEAD),
    paused: bool(o, "paused", path, false),
    gemGraceSeconds: int(o, "grace_seconds", path),
    gemMaxRuntimeSeconds: int(o, "max_runtime_seconds", path),
    sourceMaxRuntimeSeconds: null,
    info: null,
    lastScheduledAt: null,
  };
}

/** POST /api/v1/sync (spec §6.1): gem sources only; k8s arrives through /report. */
export function parseSync(v: unknown): SyncPayload {
  const o = obj(v, "$");
  const source = reqStr(o, "source", "$") as Source;
  if (!GEM_SOURCES.includes(source)) throw new Invalid("$.source", `expected one of ${GEM_SOURCES.join(", ")}`);
  const jobs = arr(o, "jobs", "$").map((j, i) => syncJob(j, `$.jobs[${i}]`));
  const seen = new Set<string>();
  jobs.forEach((j, i) => {
    if (seen.has(j.key)) throw new Invalid(`$.jobs[${i}].key`, "duplicate key");
    seen.add(j.key);
  });
  return {
    cluster: name(o, "cluster", "$"),
    namespace: name(o, "namespace", "$"),
    source,
    revision: str(o, "revision", "$", { optional: true, max: 200 }),
    hostname: str(o, "hostname", "$", { optional: true, max: 253 }),
    boot: bool(o, "boot", "$", false),
    unsupported: str(o, "unsupported", "$", { optional: true, max: 200 }) || null,
    jobs,
  };
}

const EVENTS = ["start", "success", "failure"] as const;

/** POST /api/v1/ping (spec §6.2). */
export function parsePing(v: unknown): PingEvent {
  const o = obj(v, "$");
  const check = reqStr(o, "check", "$", 700);
  const parsed = parseCheckKey(check);
  if (!parsed || parsed.source === "k8s" || check.includes("|") || !NAME.test(parsed.cluster) || !NAME.test(parsed.namespace))
    throw new Invalid("$.check", "expected cluster/namespace/source/job");
  const event = reqStr(o, "event", "$") as PingEvent["event"];
  if (!EVENTS.includes(event)) throw new Invalid("$.event", `expected one of ${EVENTS.join(", ")}`);
  const final = o.final;
  if (final !== undefined && final !== null && typeof final !== "boolean") throw new Invalid("$.final", "expected a boolean");
  if (event === "failure" && typeof final !== "boolean") throw new Invalid("$.final", "required for failure");
  const error = str(o, "error", "$", { optional: true, max: 100_000 });
  return {
    check,
    event,
    attemptId: reqStr(o, "attempt_id", "$", 100),
    jid: str(o, "jid", "$", { optional: true, max: 100 }),
    occurrence: time(o, "occurrence", "$", true),
    at: time(o, "at", "$")!,
    nextDueAt: time(o, "next_due_at", "$", true, NEXT_DUE_AHEAD),
    final: event === "failure" ? (final as boolean) : null,
    error: error === null ? null : error.slice(0, 2000),
  };
}
