/**
 * Prepares a copy of a D1 database, in SQLITE_PATH or DATABASE_URL, for the Node
 * runtime. It runs once, by hand, before the first start:
 *   node adopt.mjs             for a database that holds the copy
 *   node adopt.mjs export.sql  for an empty one, which it fills from the export
 */
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { LibsqlClient } from "../../adapters/libsql/client";
import { parseLibsqlConfig } from "../../adapters/libsql/config";
import { NodeSqlClient } from "../../adapters/memory/sqlite-node";
import { DOMAIN_MIGRATIONS, readMigrations } from "../../adapters/sql/ledger";
import type { SqlClient } from "../../core/sql/port";
import { adoptD1Copy, loadD1Export } from "./adoption";

/** One request may insert many rows. */
const LOAD_TIMEOUT_MS = 120_000;

function openDatabase(mayBeNew: boolean): SqlClient {
  const remote = parseLibsqlConfig(process.env);
  if (remote) return new LibsqlClient(remote, LOAD_TIMEOUT_MS);
  const path = process.env.SQLITE_PATH;
  if (!path || !(mayBeNew || existsSync(path))) throw new Error("set SQLITE_PATH to the file, or DATABASE_URL to the server, that holds the copy");
  return new NodeSqlClient(new DatabaseSync(path));
}

const [exported] = process.argv.slice(2);
try {
  const db = openDatabase(exported !== undefined);
  if (exported !== undefined) await loadD1Export(db, readFileSync(exported, "utf8"));
  const files = await adoptD1Copy(db, new NodeSqlClient(new DatabaseSync(":memory:")), readMigrations([DOMAIN_MIGRATIONS]));
  console.log(`Recorded ${files.length} migrations, up to ${files.at(-1)}. Serve can start on this database.`);
} catch (e) {
  console.error(`${exported === undefined ? "Nothing was changed" : "Not ready"}: ${e instanceof Error ? e.message : e}`);
  if (exported !== undefined) console.error("Unless it was not empty before, delete the database and start again with an empty one.");
  process.exitCode = 1;
}
