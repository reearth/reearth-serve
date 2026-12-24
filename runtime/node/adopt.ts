/**
 * Prepares a copy of a D1 database, in SQLITE_PATH or DATABASE_URL, for the Node
 * runtime. It runs once, by hand, before the first start:
 *   node adopt.mjs
 */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { LibsqlClient } from "../../adapters/libsql/client";
import { parseLibsqlConfig } from "../../adapters/libsql/config";
import { NodeSqlClient } from "../../adapters/memory/sqlite-node";
import { DOMAIN_MIGRATIONS, readMigrations } from "../../adapters/sql/ledger";
import type { SqlClient } from "../../core/sql/port";
import { adoptD1Copy } from "./adoption";

function openCopy(): SqlClient {
  const remote = parseLibsqlConfig(process.env);
  if (remote) return new LibsqlClient(remote);
  const path = process.env.SQLITE_PATH;
  if (!path || !existsSync(path)) throw new Error("set SQLITE_PATH to the file, or DATABASE_URL to the server, that holds the copy");
  return new NodeSqlClient(new DatabaseSync(path));
}

try {
  const files = await adoptD1Copy(openCopy(), new NodeSqlClient(new DatabaseSync(":memory:")), readMigrations([DOMAIN_MIGRATIONS]));
  console.log(`Recorded ${files.length} migrations, up to ${files.at(-1)}. Serve can start on this database.`);
} catch (e) {
  console.error(`Nothing was changed: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 1;
}
