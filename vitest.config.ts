import { defineConfig } from "vitest/config";

export default defineConfig({
  define: {
    "import.meta.vitest": "undefined",
  },
  test: {
    // The repository layer is tested against `node:sqlite`
    // (adapters/memory/sqlite-node.ts). Node 22 — the version CI runs — only
    // exposes that module behind a flag; Node 24+ accepts the flag as a no-op,
    // so one setting covers both.
    execArgv: ["--experimental-sqlite"],
    projects: [
      {
        test: {
          name: "unit",
          includeSource: ["core/**/*.ts", "adapters/**/*.ts", "runtime/**/*.ts"],
          exclude: ["e2e/**", "node_modules/**", "**/*.integration.test.ts"],
        },
      },
      {
        test: {
          name: "s3",
          include: ["adapters/s3/**/*.integration.test.ts", "runtime/node/**/*.integration.test.ts"],
          testTimeout: 30000,
          hookTimeout: 10000,
        },
      },
      {
        test: {
          name: "libsql",
          // The SQL suites, and the runtime's blob suites, run here again with
          // the setup file putting sqld in place of the local SQLite client.
          include: ["adapters/libsql/**/*.integration.test.ts", "adapters/sql/**/*.test.ts", "runtime/node/blob-*.test.ts"],
          setupFiles: ["adapters/libsql/on-sqld.setup.ts"],
          // They share one database.
          fileParallelism: false,
          testTimeout: 30000,
          hookTimeout: 10000,
        },
      },
      {
        test: {
          name: "docker",
          include: ["adapters/docker/**/*.integration.test.ts"],
          testTimeout: 120000,
          hookTimeout: 60000,
        },
      },
      {
        test: {
          name: "e2e",
          include: ["e2e/**/*.test.ts"],
          exclude: ["e2e/directory*.test.ts"],
          testTimeout: 15000,
          hookTimeout: 10000,
        },
      },
      {
        test: {
          // Needs a directory and its fixture file, so it fails without one instead of skipping.
          name: "directory",
          include: ["e2e/directory*.test.ts"],
          testTimeout: 15000,
        },
      },
    ],
  },
});
