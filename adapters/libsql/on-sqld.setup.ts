/**
 * Runs suites written for the local SQLite client against sqld: here,
 * `createSqliteClient` gives an emptied and migrated remote database. Opening the
 * same file twice keeps what is in it, as an upgrade in place does.
 */
import { vi } from "vitest";
import type { SqlClient } from "../../core/sql/port";
import { DOMAIN_MIGRATIONS, type MigrationSource } from "../sql/ledger";
import { openLibsqlClient } from "./migrate";
import { dropEverything, testConfig } from "./test-database";

let lastFile: string | undefined;
/** One at a time: a fixture that opens a database need not wait for it, or use it. */
let lastOpen: Promise<unknown> = Promise.resolve();

function open(path: string, sources: MigrationSource[]): Promise<SqlClient> {
  const file = path === ":memory:" ? undefined : path;
  const reopened = file !== undefined && file === lastFile;
  lastFile = file;
  const opened = lastOpen.catch(() => {}).then(async () => {
    if (!reopened) await dropEverything();
    return openLibsqlClient(testConfig, sources);
  });
  lastOpen = opened;
  return opened;
}

/** Runs calls in the order they were made, because some fixtures do not wait for their writes. */
class OrderedClient implements SqlClient {
  readonly #opened: Promise<SqlClient>;
  #last: Promise<unknown>;

  constructor(path: string, sources: MigrationSource[]) {
    this.#opened = open(path, sources);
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
  createSqliteClient: (path = ":memory:", sources: MigrationSource[] = [DOMAIN_MIGRATIONS]) => new OrderedClient(path, sources),
}));
