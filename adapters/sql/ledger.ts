/**
 * The migration ledger (ADR-020) of every database Serve migrates itself.
 * It decides what to apply; the adapter that owns the connection applies it.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SqlStatement } from "../../core/sql/port";

export type MigrationSet = "domain" | "node";

export type MigrationSource = { set: MigrationSet; dir: string };

export type Migration = { set: MigrationSet; file: string; sql: string; sha256: string };

/** What a database says about itself. `applied` is null when it has no ledger. */
export type LedgerState = {
  applied: { set_name: string; name: string; sha256: string }[] | null;
  hasTables: boolean;
};

export class MigrationDrift extends Error {
  constructor(readonly set: MigrationSet, readonly file: string) {
    super(`migration ${set}/${file} was edited after it was applied`);
    this.name = "MigrationDrift";
  }
}

export class UnledgeredDatabase extends Error {
  constructor(remedy: string) {
    super(
      "SQLite database has tables but no _serve_migrations ledger; it predates ADR-020 " +
        `and cannot be upgraded in place. ${remedy} and restart.`,
    );
    this.name = "UnledgeredDatabase";
  }
}

/** The domain schema every backend shares (D1 applies it via wrangler). */
export const DOMAIN_MIGRATIONS: MigrationSource = {
  set: "domain",
  dir: fileURLToPath(new URL("../cloudflare/migrations", import.meta.url)),
};

/**
 * Tables that only exist where Cloudflare KV and Queues do not: `kv` and
 * `queue_messages`. Kept out of the D1 migrations on purpose; see the
 * migration file's header.
 */
export const NODE_MIGRATIONS: MigrationSource = {
  set: "node",
  dir: fileURLToPath(new URL("./migrations", import.meta.url)),
};

export const HAS_LEDGER_SQL = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_serve_migrations'";
export const HAS_TABLES_SQL = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' LIMIT 1";
export const APPLIED_SQL = "SELECT set_name, name, sha256 FROM _serve_migrations";

/** Without IF NOT EXISTS, so of two instances creating it at once, one fails. */
export const CREATE_LEDGER_SQL = `CREATE TABLE _serve_migrations (
  set_name   TEXT NOT NULL,
  name       TEXT NOT NULL,
  sha256     TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (set_name, name)
)`;

export function recordMigration({ set, file, sha256 }: Migration): Required<SqlStatement> {
  return {
    sql: "INSERT INTO _serve_migrations (set_name, name, sha256, applied_at) VALUES (?, ?, ?, ?)",
    args: [set, file, sha256, Date.now()],
  };
}

export function readMigrations(sources: MigrationSource[]): Migration[] {
  return sources.flatMap(({ set, dir }) =>
    readdirSync(dir).filter((file) => file.endsWith(".sql")).sort().map((file) => {
      const bytes = readFileSync(join(dir, file));
      return { set, file, sql: bytes.toString("utf8"), sha256: createHash("sha256").update(bytes).digest("hex") };
    }),
  );
}

/** The migrations still to apply, in order. Refuses a database that is not what the files say. */
export function pendingMigrations(migrations: Migration[], state: LedgerState, remedy: string): Migration[] {
  if (state.applied === null) {
    if (state.hasTables) throw new UnledgeredDatabase(remedy);
    return migrations;
  }
  const applied = new Map(state.applied.map((row) => [`${row.set_name}/${row.name}`, row.sha256]));
  return migrations.filter(({ set, file, sha256 }) => {
    const recorded = applied.get(`${set}/${file}`);
    if (recorded !== undefined && recorded !== sha256) throw new MigrationDrift(set, file);
    return recorded === undefined;
  });
}
