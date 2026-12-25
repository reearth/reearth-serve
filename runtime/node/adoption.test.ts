import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { createSqliteClient, DOMAIN_MIGRATIONS, NODE_MIGRATIONS, NodeSqlClient } from "../../adapters/memory/sqlite-node";
import { HAS_LEDGER_SQL, readMigrations } from "../../adapters/sql/ledger";
import { adoptD1Copy, loadD1Export } from "./adoption";

const migrations = readMigrations([DOMAIN_MIGRATIONS]);
const empty = () => new NodeSqlClient(new DatabaseSync(":memory:"));

/** What an export of a D1 database holds after `count` migrations. */
function d1Copy(count = migrations.length): { file: DatabaseSync; db: NodeSqlClient } {
  const file = new DatabaseSync(":memory:");
  file.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
  file.exec("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID");
  for (const { file: name, sql } of migrations.slice(0, count)) {
    file.exec(sql);
    file.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
  }
  return { file, db: new NodeSqlClient(file) };
}

describe("adoptD1Copy", () => {
  test.each([migrations.length, 3])("records the %i migrations of a copy", async (count) => {
    const { db } = d1Copy(count);
    const names = migrations.slice(0, count).map(({ file }) => file);
    expect(await adoptD1Copy(db, empty(), migrations)).toEqual(names);

    const { rows } = await db.execute("SELECT set_name, name, sha256 FROM _serve_migrations ORDER BY name");
    expect(rows).toEqual(migrations.slice(0, count).map(({ file, sha256 }) => ({ set_name: "domain", name: file, sha256 })));
  });

  test.each<[string, (file: DatabaseSync) => void, RegExp]>([
    ["has another column", (file) => file.exec("ALTER TABLE assets ADD COLUMN extra TEXT"), /schema is not what.*table assets/],
    ["misses an index", (file) => {
      const { name } = file.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL LIMIT 1").get() as { name: string };
      file.exec(`DROP INDEX ${name}`);
    }, /schema is not what.*index/],
    ["has a table of its own", (file) => file.exec("CREATE TABLE notes (id TEXT)"), /schema is not what.*table notes/],
    ["skipped a migration", (file) => file.exec("DELETE FROM d1_migrations WHERE id = 2"), /not the first ones/],
    ["is newer than this version", (file) => file.exec("INSERT INTO d1_migrations (name) VALUES ('9999_future.sql')"), /not the first ones/],
    ["has no migration applied", (file) => file.exec("DELETE FROM d1_migrations"), /no migration applied/],
    ["does not come from D1", (file) => file.exec("DROP TABLE d1_migrations"), /not a copy of a D1 database/],
  ])("refuses a database that %s, and writes nothing", async (_, change, reason) => {
    const { file, db } = d1Copy();
    change(file);
    await expect(adoptD1Copy(db, empty(), migrations)).rejects.toThrow(reason);
    expect((await db.execute(HAS_LEDGER_SQL)).rows).toEqual([]);
  });

  test("an export fills an empty database, and nothing else", async () => {
    const insert = (n: number) => `INSERT INTO "notes" ("id","text") VALUES(${n},'a; b ''${n}''');`;
    const rows = Array.from({ length: 1201 }, (_, n) => insert(n));
    const exported = ["PRAGMA defer_foreign_keys=TRUE;", "CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT);", ...rows].join("\n");
    const db = empty();
    await loadD1Export(db, exported);
    expect((await db.execute("SELECT COUNT(*) AS n, MAX(text) AS last FROM notes")).rows).toEqual([{ n: 1201, last: "a; b '999'" }]);
    await expect(loadD1Export(db, exported)).rejects.toThrow("not empty");
  });

  test("refuses a database that Serve migrates already", async () => {
    const db = createSqliteClient(":memory:", [DOMAIN_MIGRATIONS, NODE_MIGRATIONS]);
    await expect(adoptD1Copy(db, empty(), migrations)).rejects.toThrow(/already has a migration ledger/);
  });
});
