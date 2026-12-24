import { LibsqlClient } from "./client";
import { parseLibsqlConfig, type LibsqlConfig } from "./config";

function readTestConfig(): LibsqlConfig {
  const config = parseLibsqlConfig({
    DATABASE_URL: process.env.LIBSQL_TEST_URL,
    DATABASE_AUTH_TOKEN: process.env.LIBSQL_TEST_AUTH_TOKEN,
  });
  if (!config) throw new Error("set LIBSQL_TEST_URL, or run npm run test:libsql");
  return config;
}

/** The throwaway server that `scripts/test-libsql.sh` starts. */
export const testConfig = readTestConfig();
export const testDatabase = new LibsqlClient(testConfig);

export async function tables(): Promise<string[]> {
  const { rows } = await testDatabase.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
  );
  return rows.map(({ name }) => String(name));
}

/** The tables reference each other, so the check waits for the commit, when all are gone. */
export async function dropEverything(): Promise<void> {
  await testDatabase.batch([
    { sql: "PRAGMA defer_foreign_keys = ON" },
    ...(await tables()).map((name) => ({ sql: `DROP TABLE "${name}"` })),
  ]);
}
