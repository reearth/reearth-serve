#!/usr/bin/env tsx
// List, and with --revoke revoke, the service keys (ADR-019) of one workspace,
// or one key: those of the GCS API and those of the S3 API alike. The API that
// revokes a key needs an active workspace; this works on the database, so it
// also serves a workspace that has been deactivated. A database that lacks
// either table of keys is refused, with nothing changed.
//
//   npm run keys:revoke -- <database> (--workspace <id> | --key <id>) [--revoke]
//
// <database> is one of
//   --sqlite <file>                              the Node runtime's SQLITE_PATH
//   --d1 <name> --local [--persist-to <dir>]     wrangler's local D1
//   --d1 <name> --remote                         a deployed D1
// and --d1 takes --config <file>, a wrangler configuration with the database's id.
//
// Exit code: 0 done, 1 failed, 2 wrong arguments.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { databaseArgs, databaseFrom, openDatabase, quote, text, UsageError, type Database, type Run } from "./operator-database";

export type Target = { kind: "workspace" | "key"; id: string };

export type Command = { database: Database; target: Target; revoke: boolean };

export type ServiceKey = {
  protocol: string;
  id: string;
  label: string | null;
  role: string;
  bucket: string;
  projectId: string;
  projectName: string | null;
  workspaceId: string | null;
  revokedAt: number | null;
};

export function parseCommand(argv: string[]): Command {
  const values = databaseArgs(argv, {
    workspace: { type: "string" }, key: { type: "string" }, revoke: { type: "boolean" },
  });
  const { workspace, key, revoke = false } = values;
  if ((workspace === undefined) === (key === undefined)) throw new UsageError("Name one of --workspace <id> and --key <id>");
  const target: Target = workspace !== undefined ? { kind: "workspace", id: workspace } : { kind: "key", id: key! };
  // It becomes part of a statement, and no id has such a character.
  if (!target.id || /[\p{Cc}\s]/u.test(target.id)) throw new UsageError(`--${target.kind} is not an id`);

  return { database: databaseFrom(values), target, revoke };
}

const TABLES = [
  { protocol: "gcs", table: "compat_credentials", id: "id" },
  { protocol: "s3", table: "compat_access_keys", id: "access_key_id" },
];

const selected = ({ kind, id }: Target, idColumn: string) => kind === "key"
  ? `k.${idColumn} = ${quote(id)}`
  : `k.project_id IN (SELECT id FROM projects WHERE workspace_id = ${quote(id)})`;

export async function listKeys(run: Run, target: Target): Promise<ServiceKey[]> {
  const keys = TABLES.map(({ protocol, table, id }) =>
    `SELECT '${protocol}' AS protocol, k.${id} AS id, k.label, k.role, k.bucket, k.project_id, k.created_at, k.revoked_at, p.name AS project_name, p.workspace_id
       FROM ${table} AS k LEFT JOIN projects p ON p.id = k.project_id
       WHERE ${selected(target, id)}`);
  const rows = await run(`SELECT * FROM (${keys.join(" UNION ALL ")}) ORDER BY project_id, created_at, id`);
  return rows.map((row) => ({
    protocol: String(row.protocol),
    id: String(row.id),
    label: row.label as string | null,
    role: String(row.role),
    bucket: String(row.bucket),
    projectId: String(row.project_id),
    projectName: row.project_name as string | null,
    workspaceId: row.workspace_id as string | null,
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
  }));
}

/** Writes what the API's revoke writes. A key that is revoked already keeps its time. Returns the ids it revoked. */
export async function revokeKeys(run: Run, target: Target, now: number): Promise<string[]> {
  const revoked: string[] = [];
  for (const [i, { table, id }] of TABLES.entries()) {
    const rows = await run(
      `UPDATE ${table} AS k SET revoked_at = ${Math.trunc(now)} WHERE revoked_at IS NULL AND ${selected(target, id)} RETURNING ${id} AS id`,
    ).catch((e: Error) => {
      throw new Error(`Revoked ${revoked.length}, but the ${TABLES.slice(i).map((t) => t.protocol).join(" and ")} keys may still be active. Run it again. ${e.message}`);
    });
    revoked.push(...rows.map((row) => String(row.id)));
  }
  return revoked;
}

function describe(key: ServiceKey): string {
  const state = key.revokedAt === null ? "active" : `revoked ${new Date(key.revokedAt).toISOString()}`;
  return `  ${text(key.id)}  ${key.protocol}  ${state}  label ${text(key.label)}  role ${key.role}  bucket ${text(key.bucket)}  ` +
    `project ${text(key.projectId)} ${text(key.projectName)}  workspace ${text(key.workspaceId)}`;
}

/** For a selection without keys. Throws when its id is not in the database, which a mistyped one is not. */
async function nothingFor(run: Run, target: Target): Promise<string> {
  const name = `${target.kind} ${text(target.id)}`;
  if (target.kind === "key") throw new Error(`There is no ${name} in this database. Nothing was changed`);
  const [projects] = await run(`SELECT COUNT(*) AS n FROM projects WHERE workspace_id = ${quote(target.id)}`);
  if (Number(projects.n) === 0) throw new Error(`No project of ${name} is in this database. Check the id and the database. Nothing was changed`);
  return `The projects of ${name} have no service keys: ${Number(projects.n)} projects. Nothing was changed.`;
}

/** Returns the lines to print. Throws when the keys are not all known to be revoked after a revoke. */
export async function execute(run: Run, { target, revoke }: Pick<Command, "target" | "revoke">, now: number): Promise<string[]> {
  const before = await listKeys(run, target);
  const active = before.filter((key) => key.revokedAt === null).length;
  const name = `${target.kind} ${text(target.id)}`;
  if (before.length === 0) return [await nothingFor(run, target)];
  if (!revoke) {
    return [
      `Service keys of ${name}: ${before.length}, of which ${active} active`,
      ...before.map(describe),
      active === 0 ? "Nothing to revoke. Nothing was changed." : `--revoke would revoke ${active}. Nothing was changed.`,
    ];
  }
  const revoked = await revokeKeys(run, target, now);
  const after = await listKeys(run, target).catch((e: Error) => {
    throw new Error(`Revoked ${revoked.length}, but could not check the result. Run it again. ${e.message}`);
  });
  const left = after.filter((key) => key.revokedAt === null).length;
  if (left > 0) throw new Error(`Revoked ${revoked.length}, but ${left} of ${name} are active: a key was issued meanwhile. Run it again`);
  return [
    `Service keys of ${name}: ${after.length}`,
    ...after.map(describe),
    `Revoked now: ${revoked.length}. Revoked before: ${after.length - revoked.length}. Active: 0.`,
  ];
}

async function main(argv: string[]): Promise<number> {
  try {
    const command = parseCommand(argv);
    const run = await openDatabase(command.database, command.revoke);
    for (const line of await execute(run, command, Date.now())) console.log(line);
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    if (!(e instanceof UsageError)) return 1;
    console.error("Usage: npm run keys:revoke -- (--sqlite <file> | --d1 <name> (--local | --remote)) (--workspace <id> | --key <id>) [--revoke]");
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
