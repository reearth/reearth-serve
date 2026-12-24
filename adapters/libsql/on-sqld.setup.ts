/**
 * Runs suites written for the local SQLite client against sqld: here,
 * `createSqliteClient` gives an emptied and migrated remote database.
 */
import { vi } from "vitest";
import type { SqlClient } from "../../core/sql/port";
import { DOMAIN_MIGRATIONS, type MigrationSource } from "../sql/ledger";
import { openLibsqlClient } from "./migrate";
import { dropEverything, testConfig } from "./test-database";

/** Runs calls in the order they were made, because some fixtures do not wait for their writes. */
class OrderedClient implements SqlClient {
  readonly #opened: Promise<SqlClient>;
  #last: Promise<unknown>;

  constructor(sources: MigrationSource[]) {
    this.#opened = dropEverything().then(() => openLibsqlClient(testConfig, sources));
    this.#last = this.#opened;
  }

  execute(...args: Parameters<SqlClient["execute"]>) {
    return this.#next((db) => db.execute(...args));
  }

  batch(...args: Parameters<SqlClient["batch"]>) {
    return this.#next((db) => db.batch(...args));
  }

  #next<T>(run: (db: SqlClient) => Promise<T>): Promise<T> {
    const result = this.#last.catch(() => {}).then(async () => run(await this.#opened));
    this.#last = result;
    return result;
  }
}

vi.mock("../memory/sqlite-node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory/sqlite-node")>()),
  createSqliteClient: (_path?: string, sources: MigrationSource[] = [DOMAIN_MIGRATIONS]) => new OrderedClient(sources),
}));
