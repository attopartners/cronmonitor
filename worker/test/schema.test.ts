import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

const insertIncident = (id: string, closedAt: string | null) =>
  env.DB.prepare(
    `INSERT INTO incidents (id, check_key, cluster, namespace, scope, kind, subject, incident_key, opened_at, closed_at)
     VALUES (?1, 'c/n/s/j', 'c', 'n', 'c/n/s/j', 'late', '2026-12-01T07:00:00Z',
             'c/n/s/j|late|2026-12-01T07:00:00Z', '2026-12-01T08:00:00Z', ?2)`,
  ).bind(id, closedAt);

beforeEach(async () => {
  await env.DB.exec("DELETE FROM incidents; DELETE FROM alerts");
});

describe("schema", () => {
  it("schema: duplicate open incident_key rejected", async () => {
    await insertIncident("a", null).run();
    await expect(insertIncident("b", null).run()).rejects.toThrow(/UNIQUE constraint failed/);
  });

  it("selfcheck#c: duplicate open incident rejected, though subject-like columns may repeat once closed", async () => {
    // A unique index over a nullable subject would let duplicates in (SQLite
    // treats NULLs as distinct); incident_key is NOT NULL with a partial index.
    const cols = await env.DB.prepare("SELECT name, \"notnull\" FROM pragma_table_info('incidents') WHERE name IN ('incident_key', 'subject')").all<{ name: string; notnull: number }>();
    expect(cols.results.every((c) => c.notnull === 1)).toBe(true);
    await insertIncident("a", null).run();
    await expect(insertIncident("b", null).run()).rejects.toThrow(/UNIQUE constraint failed/);
  });

  it("schema: same key allowed once closed", async () => {
    await insertIncident("a", "2026-12-01T09:00:00Z").run();
    await insertIncident("b", "2026-12-01T10:00:00Z").run();
    await insertIncident("c", null).run();
    const { n } = (await env.DB.prepare("SELECT count(*) AS n FROM incidents").first<{ n: number }>())!;
    expect(n).toBe(3);
  });

  it("schema: one opening and one recovery alert per incident, reminders repeat", async () => {
    const alert = (id: string, kind: string) =>
      env.DB.prepare(
        `INSERT INTO alerts (id, incident_id, kind, cluster, created_at, next_attempt_at)
         VALUES (?1, 'i', ?2, 'c', 't', 't')`,
      ).bind(id, kind);
    await alert("1", "open").run();
    await alert("2", "reminder").run();
    await alert("3", "reminder").run();
    await alert("4", "recovery").run();
    await expect(alert("5", "recovery").run()).rejects.toThrow(/UNIQUE constraint failed/);
    await expect(alert("6", "open").run()).rejects.toThrow(/UNIQUE constraint failed/);
  });
});
