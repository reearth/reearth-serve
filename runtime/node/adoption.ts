import { CREATE_LEDGER_SQL, HAS_LEDGER_SQL, recordMigration, type Migration } from "../../adapters/sql/ledger";
import { splitStatements } from "../../adapters/libsql/split";
import type { SqlClient } from "../../core/sql/port";

/** Tables of the tools around a D1 database, and of SQLite itself. */
const SCHEMA_SQL = `SELECT type, name, sql FROM sqlite_master
  WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name <> 'd1_migrations'`;

/**
 * Records in the ledger (ADR-020) which migrations a database copied from D1
 * already has, so that Serve can start on it.
 *
 * Wrangler's own table says which files were applied, and the schema has to
 * confirm it: it must be exactly what those files make of an empty database.
 * Anything else is refused, and nothing is written.
 *
 * @param empty A database without any table, to build the expected schema in.
 * @returns the files that were recorded.
 */
export async function adoptD1Copy(db: SqlClient, empty: SqlClient, migrations: Migration[]): Promise<string[]> {
  if ((await db.execute(HAS_LEDGER_SQL)).rows.length > 0) throw new Error("the database already has a migration ledger");
  const hasTable = await db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'");
  if (hasTable.rows.length === 0) throw new Error("the database has no d1_migrations table, so it is not a copy of a D1 database");

  const { rows } = await db.execute("SELECT name FROM d1_migrations ORDER BY name");
  const names = rows.map((row) => String(row.name));
  const applied = migrations.slice(0, names.length);
  if (names.length === 0) throw new Error("the D1 database had no migration applied");
  if (applied.map(({ file }) => file).join("\n") !== names.join("\n")) {
    throw new Error("the migrations applied to the D1 database are not the first ones of this version of Serve");
  }

  for (const { sql } of applied) await empty.batch(splitStatements(sql).map((statement) => ({ sql: statement })));
  const [actual, expected] = [await schemaOf(db), await schemaOf(empty)];
  const different = [...new Set([...actual.keys(), ...expected.keys()])].filter((name) => actual.get(name) !== expected.get(name));
  if (different.length > 0) throw new Error(`the schema is not what the applied migrations make: ${different.sort().join(", ")}`);

  await db.batch([{ sql: CREATE_LEDGER_SQL }, ...applied.map(recordMigration)]);
  return names;
}

const LOAD_STATEMENTS = 500;
const LOAD_LENGTH = 1024 * 1024;

/** Fills an empty database from what `wrangler d1 export` wrote. After a failure it holds a part, and has to be emptied. */
export async function loadD1Export(db: SqlClient, sql: string): Promise<void> {
  const { rows } = await db.execute(SCHEMA_SQL);
  if (rows.length > 0) throw new Error("the database is not empty");
  let batch: { sql: string }[] = [];
  let length = 0;
  for (const statement of splitStatements(sql)) {
    if (batch.length === LOAD_STATEMENTS || length + statement.length > LOAD_LENGTH) {
      await db.batch(batch);
      [batch, length] = [[], 0];
    }
    batch.push({ sql: statement });
    length += statement.length;
  }
  await db.batch(batch);
}

async function schemaOf(db: SqlClient): Promise<Map<string, string>> {
  const { rows } = await db.execute(SCHEMA_SQL);
  return new Map(rows.map((row) => [`${row.type} ${row.name}`, String(row.sql).replace(/\s+/g, " ").trim()]));
}
