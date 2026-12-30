import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify, type ParseArgsOptionsConfig } from "node:util";
import type { Row } from "../core/sql/port";

export type Database =
  | { kind: "sqlite"; file: string }
  | { kind: "d1"; name: string; remote: boolean; persistTo?: string; config?: string };

/** Runs one statement and returns its rows. */
export type Run = (sql: string) => Promise<Row[]>;

export class UsageError extends Error {}

export function databaseArgs<const T extends ParseArgsOptionsConfig>(argv: string[], options: T) {
  let values, tokens;
  try {
    ({ values, tokens } = parseArgs({
      args: argv,
      tokens: true,
      options: {
        sqlite: { type: "string" }, d1: { type: "string" },
        local: { type: "boolean" }, remote: { type: "boolean" }, "persist-to": { type: "string" }, config: { type: "string" },
        ...options,
      },
    }));
  } catch (e) {
    throw new UsageError((e as Error).message, { cause: e });
  }
  // Only the last value would count, and the others would look handled.
  const names = tokens.flatMap((token) => (token.kind === "option" ? [token.name] : []));
  const repeated = names.find((name, i) => names.indexOf(name) !== i);
  if (repeated) throw new UsageError(`--${repeated} is given twice`);
  return values;
}

export function databaseFrom(values: {
  sqlite?: string; d1?: string; local?: boolean; remote?: boolean; "persist-to"?: string; config?: string;
}): Database {
  const { sqlite, d1, local, remote, "persist-to": persistTo, config } = values;
  if ((sqlite === undefined) === (d1 === undefined)) throw new UsageError("Name one of --sqlite <file> and --d1 <name>");
  if (sqlite !== undefined) {
    if (local || remote || persistTo !== undefined || config !== undefined) {
      throw new UsageError("--local, --remote, --persist-to and --config go with --d1");
    }
    return { kind: "sqlite", file: sqlite };
  }
  if (!d1 || d1.startsWith("-")) throw new UsageError("--d1 is not a database name");
  if (Boolean(local) === Boolean(remote)) throw new UsageError("--d1 needs one of --local and --remote");
  if (remote && persistTo !== undefined) throw new UsageError("--persist-to goes with --local");
  return { kind: "d1", name: d1, remote: Boolean(remote), persistTo, config };
}

// wrangler takes no bound parameters.
export const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;

export async function openDatabase(database: Database, writable: boolean): Promise<Run> {
  return database.kind === "sqlite" ? sqliteRun(database.file, writable) : d1Run(database);
}

async function sqliteRun(file: string, writable: boolean): Promise<Run> {
  // Opening a missing file would create an empty database.
  if (!existsSync(file)) throw new Error(`There is no database file ${JSON.stringify(file)}`);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: !writable });
  // The server may be writing.
  db.exec("PRAGMA busy_timeout = 5000");
  return async (sql) => db.prepare(sql).all() as Row[];
}

function d1Run({ name, remote, persistTo, config }: Extract<Database, { kind: "d1" }>): Run {
  const wrangler = fileURLToPath(new URL("../node_modules/.bin/wrangler", import.meta.url));
  return async (sql) => {
    const args = [
      "d1", "execute", name, remote ? "--remote" : "--local", "--json", "--yes",
      ...(persistTo === undefined ? [] : [`--persist-to=${persistTo}`]),
      ...(config === undefined ? [] : [`--config=${config}`]),
      `--command=${sql}`,
    ];
    let stdout: string;
    try {
      ({ stdout } = await promisify(execFile)(wrangler, args, { maxBuffer: 64 * 1024 * 1024 }));
    } catch (e) {
      const { stdout: out = "", stderr = "" } = e as { stdout?: string; stderr?: string };
      throw new Error(`wrangler failed:\n${out}${stderr}`.trimEnd());
    }
    const [result] = JSON.parse(stdout) as { success: boolean; results: Row[] }[];
    if (!result?.success) throw new Error("wrangler reported that the statement failed");
    return result.results;
  };
}

// Keep control characters out of terminal output.
export const text = (value: string | null) => (value === null ? "none" : JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?"));
