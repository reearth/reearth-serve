import type { SqlClient } from "../../core/sql/port";
import {
  APPLIED_SQL, CREATE_LEDGER_SQL, HAS_LEDGER_SQL, HAS_TABLES_SQL,
  pendingMigrations, readMigrations, recordMigration,
  type LedgerState, type Migration, type MigrationSource,
} from "../sql/ledger";
import { LibsqlClient } from "./client";
import type { LibsqlConfig } from "./config";
import { splitStatements } from "./split";

const MIGRATION_TIMEOUT_MS = 120_000;

/** Connects, checks that the server enforces foreign keys as D1 does, and applies what is pending. */
export async function openLibsqlClient(config: LibsqlConfig, sources: MigrationSource[]): Promise<LibsqlClient> {
  const migrator = new LibsqlClient(config, MIGRATION_TIMEOUT_MS);
  const { rows } = await migrator.execute("SELECT foreign_keys FROM pragma_foreign_keys");
  if (rows[0]?.foreign_keys !== 1) throw new Error("the database server does not enforce foreign keys by default");
  await migrate(migrator, readMigrations(sources));
  return new LibsqlClient(config);
}

/**
 * Everything pending is one atomic batch that also writes the ledger rows, so
 * of several instances starting at once one commits and the others fail on the
 * ledger's primary key. A failed batch is therefore followed by a second look:
 * a shorter list means that another instance, or a write of ours whose answer
 * was lost, got there first.
 */
async function migrate(db: SqlClient, migrations: Migration[]): Promise<void> {
  let state = await ledgerState(db);
  let pending = findPending(migrations, state);
  while (pending.length > 0) {
    try {
      await db.batch([
        ...(state.applied === null ? [{ sql: CREATE_LEDGER_SQL }] : []),
        ...pending.flatMap((migration) => [
          recordMigration(migration),
          ...splitStatements(migration.sql).map((sql) => ({ sql })),
        ]),
      ]);
      return;
    } catch (e) {
      state = await ledgerState(db);
      const left = findPending(migrations, state);
      if (left.length >= pending.length) throw e;
      pending = left;
    }
  }
}

function findPending(migrations: Migration[], state: LedgerState): Migration[] {
  return pendingMigrations(migrations, state, "Point DATABASE_URL at an empty database");
}

async function ledgerState(db: SqlClient): Promise<LedgerState> {
  // One batch, so that an instance migrating right now cannot show its tables without its ledger.
  const [ledger, tables] = await db.batch([{ sql: HAS_LEDGER_SQL }, { sql: HAS_TABLES_SQL }]);
  const applied = ledger.rows.length > 0 ? (await db.execute(APPLIED_SQL)).rows : null;
  return {
    applied: applied && applied.map((row) => ({
      set_name: String(row.set_name), name: String(row.name), sha256: String(row.sha256),
    })),
    hasTables: tables.rows.length > 0,
  };
}
