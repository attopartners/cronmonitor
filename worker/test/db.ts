import { env } from "cloudflare:test";
import type { Check, Incident } from "../src/domain/types";
import { CHECK_COLUMNS, INCIDENT_COLUMNS, fromRow } from "../src/store/rows";

export const db = () => env.DB;

const TABLES = ["checks", "attempts", "incidents", "alerts", "syncs", "sources", "reporters", "meta", "audit", "fence_asserts"];
export async function reset(): Promise<void> {
  await db().batch(TABLES.map((t) => db().prepare(`DELETE FROM ${t}`)));
}

export async function getCheck(key: string): Promise<Check> {
  const r = await db().prepare("SELECT * FROM checks WHERE key = ?1").bind(key).first();
  if (!r) throw new Error(`no check ${key}`);
  return fromRow<Check>(CHECK_COLUMNS, r);
}

export async function incidents(where = "1"): Promise<Incident[]> {
  const r = await db().prepare(`SELECT * FROM incidents WHERE ${where} ORDER BY opened_at, subject`).all();
  return r.results.map((x) => fromRow<Incident>(INCIDENT_COLUMNS, x));
}

export async function count(table: string, where = "1"): Promise<number> {
  return (await db().prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).first<{ n: number }>())!.n;
}

export const clock = (t: string) => () => t;
