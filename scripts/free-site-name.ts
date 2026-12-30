#!/usr/bin/env tsx
// Show a released subdomain and its project. Only --free with a matching
// project ID makes the name available to other projects.
//
// npm run site-names:free -- <database> --name <full host> [--free --project <id>]
// Use --sqlite <file> or --d1 <database> with --local or --remote.
// Exit codes are 0 for success, 1 for refusal or failure and 2 for invalid arguments.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { validateCustomHostname } from "../core/site/custom";
import { databaseArgs, databaseFrom, openDatabase, quote, text, UsageError, type Run } from "./operator-database";

export function parseCommand(argv: string[]) {
  const values = databaseArgs(argv, {
    name: { type: "string" }, project: { type: "string" }, free: { type: "boolean" },
  });
  const { name, project, free = false } = values;
  const [domain, port, extra] = (name ?? "").split(":");
  const host = validateCustomHostname(domain);
  if (!name || !host.ok || host.hostname !== domain || extra !== undefined ||
      (port !== undefined && (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535))) {
    throw new UsageError("--name must be a full lowercase hostname, optionally with a port");
  }
  if (free && !project) throw new UsageError("--free requires --project <id>");
  if (project !== undefined && (!project || /[\p{Cc}\s]/u.test(project))) throw new UsageError("--project is not an id");
  return { database: databaseFrom(values), name, project, free };
}

export async function execute(run: Run, { name, project, free }: ReturnType<typeof parseCommand>): Promise<string[]> {
  const [row] = await run(
    `SELECT h.kind, h.project_id, h.created_at, h.released_at, p.name AS project_name
       FROM site_hosts h LEFT JOIN projects p ON p.id = h.project_id
       WHERE h.hostname = ${quote(name)}`);
  if (!row) throw new Error(`No site host named ${name}`);
  if (row.kind !== "subdomain") {
    throw new Error("This command cannot free custom domains. Verified domains have a 30-day wait after release.");
  }
  if (row.released_at === null) throw new Error(`${name} is in use. Release the name first.`);
  const released = Number(row.released_at);
  if (!Number.isSafeInteger(released)) throw new Error("Invalid release time");
  const owner = row.project_name === null ? "deleted" : text(String(row.project_name));
  const summary = `${name}  project ${text(String(row.project_id))} ${owner}  released ${new Date(released).toISOString()}`;
  if (!free) return [summary, "Nothing changed. To free this name, add --free --project <id>."];
  if (!project || project !== row.project_id) throw new Error("The project does not match. Check the name again.");
  const created = Number(row.created_at);
  if (!Number.isSafeInteger(created)) throw new Error("Invalid claim time");
  const removed = await run(
    `DELETE FROM site_hosts WHERE hostname = ${quote(name)} AND kind = 'subdomain'
       AND project_id = ${quote(project)} AND created_at = ${created} AND released_at = ${released}
       RETURNING hostname`);
  if (!removed.length) throw new Error("The name changed. Nothing was freed. Check the name again.");
  return [summary, `Freed ${name}. The host can answer 410 for up to a minute.`];
}

async function main(argv: string[]): Promise<number> {
  try {
    const command = parseCommand(argv);
    const run = await openDatabase(command.database, command.free);
    for (const line of await execute(run, command)) console.log(line);
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    if (!(e instanceof UsageError)) return 1;
    console.error("Usage: npm run site-names:free -- (--sqlite <file> | --d1 <name> (--local | --remote)) --name <full host> [--free --project <id>]");
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
