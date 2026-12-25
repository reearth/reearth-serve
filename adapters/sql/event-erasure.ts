import type { ErasureEntry, ErasureSubject } from "../../core/event/archive";
import type { ErasureStore } from "../../core/event/erasure";
import type { SqlClient, SqlStatement } from "../../core/sql/port";
import { hasExporter } from "./event-retention";

type Subject<K extends ErasureSubject["kind"]> = Extract<ErasureSubject, { kind: K }>;

/** `created_by` of a storage credential cannot be null. */
export const ERASED_USER = "erased";

const BATCH = 1_000;
/** Per call and table, so one call stays within what a Worker request may do. */
const MAX_BATCHES = 100;

/** Entries checked in one batch, and about how long their JSON may be. D1 takes 2 MB for one value. */
const CHECK_BATCH = 200;
const CHECK_CHARS = 500_000;

/** One pass over each table for all project entries, since deliveries have no index on the project. */
const projectRowsLeft = (table: string, column: string) => `
  WITH asked AS (
    SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.subject.projectId') AS project_id, json_extract(value, '$.requestedAt') AS until
      FROM json_each(?1) WHERE json_extract(value, '$.subject.kind') = 'project'
  )
  SELECT asked.id FROM asked
    JOIN (SELECT project_id, MIN(${column}) AS first FROM ${table} WHERE project_id IN (SELECT project_id FROM asked) GROUP BY project_id) held
      ON held.project_id = asked.project_id AND held.first <= asked.until`;

/** `field` is a list in the entries of persons. */
const personRowsLeft = (field: string, table: string, on: string) => `
  SELECT DISTINCT json_extract(e.value, '$.id') AS id
    FROM json_each(?1) e, json_each(e.value, '$.subject.${field}') k JOIN ${table} t ON ${on}
   WHERE json_extract(e.value, '$.subject.kind') = 'person'`;

/**
 * Each answers the IDs of entries that `work` below still finds rows for. Rows
 * found through a restored actor need no query: that actor is a row itself.
 */
const WITH_WORK = [
  projectRowsLeft("webhook_deliveries", "created_at"),
  projectRowsLeft("events", "timestamp"),
  projectRowsLeft("event_actors", "created_at"),
  personRowsLeft("actorIds", "event_actors", "t.id = k.value"),
  personRowsLeft("siteHosts", "site_hosts",
    "t.hostname = json_extract(k.value, '$.hostname') AND t.created_at = json_extract(k.value, '$.createdAt') AND t.created_by IS NOT NULL"),
  personRowsLeft("credentialIds", "compat_credentials", `t.id = k.value AND t.created_by <> '${ERASED_USER}'`),
  personRowsLeft("credentialIds", "compat_access_keys", `t.access_key_id = k.value AND t.created_by <> '${ERASED_USER}'`),
];

type Work = { table: string; where: string; args: (string | number)[]; change: string };

export class SqlEventErasure implements ErasureStore {
  constructor(private readonly db: SqlClient) {}

  hasExporter(): Promise<boolean> {
    return hasExporter(this.db);
  }

  async findPerson(userId: string): Promise<Subject<"person"> | null> {
    const [actors, hosts, credentials] = await this.db.batch([
      { sql: "SELECT id FROM event_actors WHERE user_id = ?1", args: [userId] },
      { sql: "SELECT hostname, created_at FROM site_hosts WHERE created_by = ?1", args: [userId] },
      {
        sql: `SELECT id FROM compat_credentials WHERE created_by = ?1 AND created_by <> ?2
              UNION ALL SELECT access_key_id FROM compat_access_keys WHERE created_by = ?1 AND created_by <> ?2`,
        args: [userId, ERASED_USER],
      },
    ]);
    if (actors.rows.length + hosts.rows.length + credentials.rows.length === 0) return null;
    return {
      kind: "person",
      actorIds: actors.rows.map((row) => row.id as string),
      siteHosts: hosts.rows.map((row) => ({ hostname: row.hostname as string, createdAt: row.created_at as number })),
      credentialIds: credentials.rows.map((row) => row.id as string),
    };
  }

  async withWork(entries: readonly ErasureEntry[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (const batch of checkBatches(entries)) {
      const args = [`[${batch.join(",")}]`];
      const results = await this.db.batch(WITH_WORK.map((sql) => ({ sql, args })));
      for (const { rows } of results) for (const row of rows) found.add(row.id as string);
    }
    return found;
  }

  async apply(entry: ErasureEntry): Promise<{ changed: number; complete: boolean }> {
    return entry.subject.kind === "person" ? this.applyPerson(entry) : this.applyProject(entry);
  }

  /** One batch: the actor rows say which user the other tables have to forget, so they go last and together. */
  private async applyPerson(entry: ErasureEntry): Promise<{ changed: number; complete: boolean }> {
    const statements = work(entry).map(({ where, args, change }): SqlStatement => ({ sql: `${change} WHERE ${where}`, args }));
    const results = await this.db.batch(statements);
    return { changed: results.reduce((sum, result) => sum + result.rowsAffected, 0), complete: true };
  }

  private async applyProject(entry: ErasureEntry): Promise<{ changed: number; complete: boolean }> {
    let changed = 0;
    for (const { table, where, args } of work(entry)) {
      let deleted = BATCH;
      for (let i = 0; deleted === BATCH; i++) {
        if (i === MAX_BATCHES) return { changed, complete: false };
        const result = await this.db.execute(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ${BATCH})`, args);
        deleted = result.rowsAffected;
        changed += deleted;
      }
    }
    return { changed, complete: true };
  }
}

/** The rows an entry still has to change, in the order they have to go. */
function work({ subject, requestedAt }: ErasureEntry): Work[] {
  if (subject.kind === "project") return projectWork(subject, requestedAt);
  return personWork(subject, requestedAt);
}

/** Up to the time of the request, so a project that is still in use keeps what it writes afterwards. */
function projectWork({ projectId }: Subject<"project">, requestedAt: number): Work[] {
  const upTo = (table: string, column: string): Work => ({
    table, where: `project_id = ?1 AND ${column} <= ?2`, args: [projectId, requestedAt], change: `DELETE FROM ${table}`,
  });
  return [upTo("webhook_deliveries", "created_at"), upTo("events", "timestamp"), upTo("event_actors", "created_at")];
}

/**
 * A restored database has the erased `event_actors` rows again, and they name
 * the user. That finds every other row of that user, also one that was gone
 * when the request was made. The row keys cover a row with no actor beside it.
 */
function personWork({ actorIds, siteHosts, credentialIds }: Subject<"person">, requestedAt: number): Work[] {
  const actors = JSON.stringify(actorIds);
  const byRestoredUser = "(created_at <= ?3 AND created_by IN (SELECT user_id FROM event_actors WHERE id IN (SELECT value FROM json_each(?1))))";
  return [
    {
      table: "site_hosts", change: "UPDATE site_hosts SET created_by = NULL",
      where: `created_by IS NOT NULL AND (${byRestoredUser} OR (hostname, created_at) IN
                (SELECT json_extract(value, '$.hostname'), json_extract(value, '$.createdAt') FROM json_each(?2)))`,
      args: [actors, JSON.stringify(siteHosts), requestedAt],
    },
    ...([["compat_credentials", "id"], ["compat_access_keys", "access_key_id"]] as const).map(([table, id]) => ({
      table, change: `UPDATE ${table} SET created_by = '${ERASED_USER}'`,
      where: `created_by <> '${ERASED_USER}' AND (${byRestoredUser} OR ${id} IN (SELECT value FROM json_each(?2)))`,
      args: [actors, JSON.stringify(credentialIds), requestedAt],
    })),
    { table: "event_actors", change: "DELETE FROM event_actors", where: "id IN (SELECT value FROM json_each(?1))", args: [actors] },
  ];
}

function checkBatches(entries: readonly ErasureEntry[]): string[][] {
  const batches: string[][] = [];
  let chars = 0;
  for (const json of entries.map((entry) => JSON.stringify(entry))) {
    const last = batches.at(-1);
    if (last && last.length < CHECK_BATCH && chars + json.length <= CHECK_CHARS) {
      last.push(json);
      chars += json.length;
    } else {
      batches.push([json]);
      chars = json.length;
    }
  }
  return batches;
}
