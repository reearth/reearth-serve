import { beforeEach, describe, expect, test } from "vitest";
import type { SqlClient } from "../../core/sql/port";

/**
 * What the repositories rely on from every `SqlClient` off Cloudflare. D1 gives
 * the same answers, except that it refuses to bind a bigint and returns a blob
 * as an array of numbers.
 */
export function sqlClientContract(create: () => SqlClient | Promise<SqlClient>): void {
  describe("SqlClient contract", () => {
    let sql: SqlClient;
    let parent: string;
    let child: string;
    beforeEach(async () => {
      sql = await create();
      const id = crypto.randomUUID().replaceAll("-", "");
      parent = `parent_${id}`;
      child = `child_${id}`;
      await sql.batch([
        { sql: `CREATE TABLE ${parent} (id TEXT PRIMARY KEY, n INTEGER, data BLOB)` },
        { sql: `CREATE TABLE ${child} (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES ${parent}(id))` },
      ]);
    });
    const insert = (id: string, n: number | null = 0) => ({
      sql: `INSERT INTO ${parent} (id, n) VALUES (?1, ?2)`, args: [id, n],
    });
    const ids = async () => (await sql.execute(`SELECT id FROM ${parent} ORDER BY id`)).rows.map((row) => row.id);

    test("rowsAffected counts written rows, and is zero for a read that follows a write", async () => {
      expect(await sql.execute(`INSERT INTO ${parent} (id, n) VALUES ('a', 1), ('b', 2)`))
        .toEqual({ rows: [], rowsAffected: 2 });
      expect(await sql.execute(`SELECT id, n FROM ${parent} ORDER BY id`))
        .toEqual({ rows: [{ id: "a", n: 1 }, { id: "b", n: 2 }], rowsAffected: 0 });
      expect((await sql.execute(`UPDATE ${parent} SET n = 9 WHERE id = ?`, ["missing"])).rowsAffected).toBe(0);
      expect((await sql.execute(`DELETE FROM ${parent}`)).rowsAffected).toBe(2);
    });

    test("RETURNING gives both the rows and their count", async () => {
      expect(await sql.execute(`INSERT INTO ${parent} (id, n) VALUES ('a', 1), ('b', 2) RETURNING id, n`))
        .toEqual({ rows: [{ id: "a", n: 1 }, { id: "b", n: 2 }], rowsAffected: 2 });
      expect(await sql.execute(`DELETE FROM ${parent} WHERE id = 'missing' RETURNING id`))
        .toEqual({ rows: [], rowsAffected: 0 });
    });

    test("a batch reports each statement on its own", async () => {
      const results = await sql.batch([
        insert("a", 1),
        { sql: `SELECT COUNT(*) AS c FROM ${parent}` },
        { sql: `UPDATE ${parent} SET n = n + 1 RETURNING n` },
      ]);
      expect(results).toEqual([
        { rows: [], rowsAffected: 1 },
        { rows: [{ c: 1 }], rowsAffected: 0 },
        { rows: [{ n: 2 }], rowsAffected: 1 },
      ]);
      expect(await sql.batch([])).toEqual([]);
    });

    test("a failing statement discards the whole batch, before and after it", async () => {
      await sql.execute(insert("dup").sql, insert("dup").args);
      await expect(sql.batch([insert("before"), insert("dup"), insert("after")])).rejects.toThrow(/UNIQUE constraint failed/);
      expect(await ids()).toEqual(["dup"]);
      await sql.execute(insert("later").sql, insert("later").args);
      expect(await ids()).toEqual(["dup", "later"]);
    });

    test("foreign keys are enforced, alone and in a batch", async () => {
      const orphan = { sql: `INSERT INTO ${child} (id, parent_id) VALUES ('c', 'missing')` };
      await expect(sql.execute(orphan.sql)).rejects.toThrow(/FOREIGN KEY constraint failed/);
      await expect(sql.batch([insert("a"), orphan])).rejects.toThrow(/FOREIGN KEY constraint failed/);
      expect(await ids()).toEqual([]);

      await sql.batch([insert("a"), { sql: `INSERT INTO ${child} (id, parent_id) VALUES ('c', 'a')` }]);
      await expect(sql.execute(`DELETE FROM ${parent} WHERE id = 'a'`)).rejects.toThrow(/FOREIGN KEY constraint failed/);
    });

    test("parameters bind by position, numbered or not", async () => {
      expect((await sql.execute("SELECT ?2 AS second, ?1 AS first, ?2 AS again", ["x", "y"])).rows)
        .toEqual([{ second: "y", first: "x", again: "y" }]);
      expect((await sql.execute("SELECT ? AS first, ? AS second", ["x", "y"])).rows)
        .toEqual([{ first: "x", second: "y" }]);
    });

    test("values keep their type", async () => {
      const { rows } = await sql.execute(
        "SELECT ?1 AS yes, ?2 AS no, ?3 AS missing, ?4 AS text, ?5 AS half, typeof(?3) AS missing_type",
        [true, false, null, "é\u{1F600}'", 0.5],
      );
      expect(rows).toEqual([{
        yes: 1, no: 0, missing: null, text: "é\u{1F600}'", half: 0.5, missing_type: "null",
      }]);
    });

    test("a whole number is stored as an integer in an INTEGER column", async () => {
      await sql.execute(insert("a", 1_700_000_000_000).sql, insert("a", 1_700_000_000_000).args);
      expect((await sql.execute(`SELECT n, typeof(n) AS type FROM ${parent}`)).rows)
        .toEqual([{ n: 1_700_000_000_000, type: "integer" }]);
    });

    test("integers are exact up to 2^53, and beyond it refused rather than rounded", async () => {
      const max = Number.MAX_SAFE_INTEGER;
      await sql.execute(`INSERT INTO ${parent} (id, n) VALUES ('safe', ?1), ('big', ?2)`, [max, 2n ** 62n + 1n]);
      expect((await sql.execute(`SELECT n FROM ${parent} WHERE id = 'safe'`)).rows).toEqual([{ n: max }]);
      expect((await sql.execute(`SELECT CAST(n AS TEXT) AS n FROM ${parent} WHERE id = 'big'`)).rows)
        .toEqual([{ n: String(2n ** 62n + 1n) }]);
      await expect(sql.execute(`SELECT n FROM ${parent} WHERE id = 'big'`)).rejects.toThrow(RangeError);
    });

    test("blobs come back as the bytes that went in", async () => {
      const bytes = new Uint8Array([0, 1, 254, 255]);
      const view = new Uint8Array([9, ...bytes, 9]).subarray(1, 5);
      await sql.execute(
        `INSERT INTO ${parent} (id, data) VALUES ('buffer', ?1), ('view', ?2), ('empty', ?3)`,
        [bytes.buffer, view, new Uint8Array()],
      );
      const { rows } = await sql.execute(`SELECT id, data, typeof(data) AS type FROM ${parent} ORDER BY id`);
      expect(rows.map(({ id, data, type }) => [id, data instanceof Uint8Array && [...data], type])).toEqual([
        ["buffer", [...bytes], "blob"],
        ["empty", [], "blob"],
        ["view", [...bytes], "blob"],
      ]);
    });
  });
}
