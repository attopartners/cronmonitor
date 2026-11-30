import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

// The concurrency design (plan 1.8) rests on one D1 property: when any
// statement in db.batch() fails, every statement in that batch is rolled
// back, including the ones that ran before it. These tests pin that down.
// Re-run against the deployed D1 at Phase 5.3.

const db = () => env.DB;

beforeEach(async () => {
  await db().exec("CREATE TABLE IF NOT EXISTS rb_probe (id INTEGER PRIMARY KEY, v TEXT)");
  await db().exec("DELETE FROM rb_probe");
  await db().exec("DELETE FROM fence_asserts");
});

const assertStmt = (ok: boolean) =>
  db().prepare("INSERT INTO fence_asserts(ok) SELECT ?1").bind(ok ? 1 : 0);

const count = async (table: string) =>
  (await db().prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

describe("store", () => {
  it("store: batch with a failing assertion rolls back every statement", async () => {
    await db().prepare("INSERT INTO rb_probe (id, v) VALUES (1, 'before')").run();

    // A write *before* the failing assertion, one after it, and an update of a
    // pre-existing row: none may survive.
    await expect(
      db().batch([
        db().prepare("INSERT INTO rb_probe (id, v) VALUES (2, 'ahead')"),
        db().prepare("UPDATE rb_probe SET v = 'changed' WHERE id = 1"),
        assertStmt(false),
        db().prepare("INSERT INTO rb_probe (id, v) VALUES (3, 'behind')"),
      ]),
    ).rejects.toThrow(/CHECK constraint failed/);

    const rows = await db().prepare("SELECT id, v FROM rb_probe ORDER BY id").all();
    expect(rows.results).toEqual([{ id: 1, v: "before" }]);
    expect(await count("fence_asserts")).toBe(0);
  });

  it("store: failing assertion as the first statement writes nothing", async () => {
    await expect(
      db().batch([
        assertStmt(false),
        db().prepare("INSERT INTO rb_probe (id, v) VALUES (1, 'x')"),
        db().prepare("DELETE FROM fence_asserts"),
      ]),
    ).rejects.toThrow(/CHECK constraint failed/);
    expect(await count("rb_probe")).toBe(0);
  });

  it("store: passing assertion commits the batch and leaves fence_asserts empty", async () => {
    await db().batch([
      assertStmt(true),
      db().prepare("INSERT INTO rb_probe (id, v) VALUES (1, 'x')"),
      db().prepare("DELETE FROM fence_asserts"),
    ]);
    expect(await count("rb_probe")).toBe(1);
    expect(await count("fence_asserts")).toBe(0);
  });

  it("store: readSet passed as one JSON parameter through json_each", async () => {
    await db().batch([
      db().prepare("INSERT INTO rb_probe (id, v) VALUES (1, 'a')"),
      db().prepare("INSERT INTO rb_probe (id, v) VALUES (2, 'b')"),
    ]);
    // 300 entries: far past D1's per-statement bound-parameter limit if each
    // were its own parameter.
    const readSet = Array.from({ length: 300 }, (_, i) => ({ id: (i % 2) + 1, v: i % 2 ? "b" : "a" }));
    const fence = (rs: unknown[]) =>
      db()
        .prepare(
          `INSERT INTO fence_asserts(ok)
           SELECT (SELECT count(*) FROM json_each(?1) j
                   JOIN rb_probe p ON p.id = j.value ->> '$.id' AND p.v = j.value ->> '$.v') = ?2`,
        )
        .bind(JSON.stringify(rs), rs.length);

    await db().batch([fence(readSet), db().prepare("DELETE FROM fence_asserts")]);

    await db().prepare("UPDATE rb_probe SET v = 'z' WHERE id = 2").run();
    await expect(
      db().batch([fence(readSet), db().prepare("INSERT INTO rb_probe (id, v) VALUES (9, 'no')")]),
    ).rejects.toThrow(/CHECK constraint failed/);
    expect(await count("rb_probe")).toBe(2);
  });
});
