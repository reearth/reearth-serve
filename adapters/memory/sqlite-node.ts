/**
 * `SqlClient` over Node's built-in SQLite (`node:sqlite`).
 *
 * It never runs inside the Worker bundle: `node:sqlite` is not available there.
 *
 * Node 22 hides `node:sqlite` behind `--experimental-sqlite`; the vitest config
 * passes that flag so the same code runs on Node 22 (CI) and Node 24+ (local).
 */
import { DatabaseSync } from "node:sqlite";
import type { Row, SqlClient, SqlResult, SqlStatement, SqlValue } from "../../core/sql/port";
import {
  APPLIED_SQL, CREATE_LEDGER_SQL, DOMAIN_MIGRATIONS, HAS_LEDGER_SQL, HAS_TABLES_SQL,
  pendingMigrations, readMigrations, recordMigration, type LedgerState, type MigrationSource,
} from "../sql/ledger";

export {
  DOMAIN_MIGRATIONS, MigrationDrift, NODE_MIGRATIONS, UnledgeredDatabase, type MigrationSource,
} from "../sql/ledger";

// node:sqlite binds anonymous and numbered (`?1`) parameters positionally, but
// only accepts null / number / bigint / string / Uint8Array values.
type BindValue = null | number | bigint | string | Uint8Array;

function toBindValue(value: SqlValue | undefined): BindValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return value;
}

// Statements that produce rows must go through `all()`; everything else through
// `run()`, which is the only call that reports `changes`.
const READ_ONLY = /^\s*(?:SELECT|WITH|PRAGMA|VALUES)\b/i;
const RETURNING = /\bRETURNING\b/i;

export class NodeSqlClient implements SqlClient {
  constructor(private db: DatabaseSync) {}

  async execute(sql: string, args?: SqlValue[]): Promise<SqlResult> {
    return this.executeSync(sql, args);
  }

  async batch(statements: SqlStatement[]): Promise<SqlResult[]> {
    if (statements.length === 0) return [];
    // Unlike D1, node:sqlite has real transactions — use one so a failing
    // statement rolls the earlier ones back, matching D1's atomic batch().
    this.db.exec("BEGIN");
    try {
      const results = statements.map((s) => this.executeSync(s.sql, s.args));
      this.db.exec("COMMIT");
      return results;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  private executeSync(sql: string, args?: SqlValue[]): SqlResult {
    const stmt = this.db.prepare(sql);
    const bound = (args ?? []).map(toBindValue);
    if (READ_ONLY.test(sql)) {
      // D1 reports meta.changes = 0 for reads; sqlite's changes() is sticky.
      return { rows: stmt.all(...bound) as Row[], rowsAffected: 0 };
    }
    if (RETURNING.test(sql)) {
      const rows = stmt.all(...bound) as Row[];
      return { rows, rowsAffected: this.changes() };
    }
    const info = stmt.run(...bound);
    return { rows: [], rowsAffected: Number(info.changes) };
  }

  private changes(): number {
    const row = this.db.prepare("SELECT changes() AS c").get() as { c: number } | undefined;
    return Number(row?.c ?? 0);
  }
}

function applyMigrations(db: DatabaseSync, sources: MigrationSource[]): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const applied = db.prepare(HAS_LEDGER_SQL).get() ? (db.prepare(APPLIED_SQL).all() as LedgerState["applied"]) : null;
    const hasTables = db.prepare(HAS_TABLES_SQL).get() !== undefined;
    const pending = pendingMigrations(
      readMigrations(sources),
      { applied, hasTables },
      "Delete it (or point SQLITE_PATH at a new file)",
    );
    if (applied === null) db.exec(CREATE_LEDGER_SQL);
    for (const migration of pending) {
      db.exec(migration.sql);
      const { sql, args } = recordMigration(migration);
      db.prepare(sql).run(...args.map(toBindValue));
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/**
 * Defaults to the domain schema only, so a test that wants `SqlKeyValue` or
 * `SqlJobQueue` asks for `NODE_MIGRATIONS` explicitly.
 */
export function createSqliteClient(
  path = ":memory:",
  migrations: MigrationSource[] = [DOMAIN_MIGRATIONS],
): NodeSqlClient {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  applyMigrations(db, migrations);
  return new NodeSqlClient(db);
}
