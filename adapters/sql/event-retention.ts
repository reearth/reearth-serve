import type { ArchivedEvent } from "../../core/event/archive";
import { TASK_PERIOD_MS, type ActiveDay, type ActiveTask, type ExportStatus, type ExportStore, type PagePosition, type TaskName } from "../../core/event/export";
import type { EventExpiryStore } from "../../core/event/retention";
import type { Row, SqlClient, SqlValue } from "../../core/sql/port";
import { queryAll, queryFirst } from "./helpers";

const DAY_MS = 86_400_000;

/** The sender still needs the event of a delivery that has not ended. */
const NO_OPEN_DELIVERY =
  "NOT EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.event_id = e.id AND d.state IN ('pending', 'sending'))";

const DAY_OF_EXPORT = "unixepoch(event_exports.day) * 1000";

export class SqlEventRetention implements ExportStore, EventExpiryStore {
  constructor(private readonly db: SqlClient) {}

  hasExporter(): Promise<boolean> {
    return hasExporter(this.db);
  }

  deleteEventsBefore(before: number, limit: number): Promise<number> {
    return this.change(
      `DELETE FROM events WHERE seq IN (
         SELECT e.seq FROM events e WHERE e.timestamp < ?1 AND ${NO_OPEN_DELIVERY} ORDER BY e.timestamp LIMIT ?2)`,
      [before, limit],
    );
  }

  deleteActorsUnusedSince(before: number, limit: number): Promise<number> {
    return this.change(
      "DELETE FROM event_actors WHERE id IN (SELECT id FROM event_actors WHERE last_used_at < ?1 ORDER BY last_used_at LIMIT ?2)", [before, limit],
    );
  }

  async lock(token: string, now: number, until: number): Promise<boolean> {
    return await this.change(
      `INSERT INTO event_tasks (name, lease_token, lease_until) VALUES ('lease', ?1, ?3)
       ON CONFLICT (name) DO UPDATE SET lease_token = excluded.lease_token, lease_until = excluded.lease_until
        WHERE event_tasks.lease_token IS NULL OR event_tasks.lease_until <= ?2`,
      [token, now, until],
    ) > 0;
  }

  async unlock(token: string): Promise<void> {
    await this.change("UPDATE event_tasks SET lease_token = NULL, lease_until = NULL WHERE name = 'lease' AND lease_token = ?1", [token]);
  }

  async openDays(before: number, now: number): Promise<void> {
    await this.change(
      `INSERT INTO event_exports (day, state, next_attempt_at, updated_at)
       WITH RECURSIVE days(n) AS (
         SELECT MIN(timestamp) / ${DAY_MS} FROM events WHERE timestamp < ?1
         UNION ALL
         SELECT (SELECT MIN(timestamp) FROM events WHERE timestamp >= (n + 1) * ${DAY_MS} AND timestamp < ?1) / ${DAY_MS}
           FROM days WHERE n IS NOT NULL)
       SELECT date(n * 86400, 'unixepoch'), 'pending', ?2, ?2 FROM days WHERE n IS NOT NULL
       ON CONFLICT (day) DO UPDATE SET state = 'pending', attempts = 0, next_attempt_at = excluded.next_attempt_at,
                                       last_error = NULL, updated_at = excluded.updated_at
        WHERE event_exports.state = 'done'`,
      [before, now],
    );
  }

  async activeDay(): Promise<ActiveDay | null> {
    return toDay(await queryFirst(this.db, "SELECT * FROM event_exports WHERE state IN ('running', 'confirmed') ORDER BY day LIMIT 1"));
  }

  async claimDay(token: string, now: number, until: number): Promise<ActiveDay | null> {
    const { rows } = await this.db.execute(
      `UPDATE event_exports SET state = 'running', lease_token = ?1, lease_until = ?3, attempts = attempts + 1, updated_at = ?2
        WHERE state = 'pending'
          AND day = (SELECT day FROM event_exports WHERE state = 'pending' AND next_attempt_at <= ?2 ORDER BY day LIMIT 1)
       RETURNING *`,
      [token, now, until],
    );
    return toDay(rows[0] ?? null);
  }

  async confirmDay(token: string, now: number): Promise<boolean> {
    return await this.change("UPDATE event_exports SET state = 'confirmed', updated_at = ?2 WHERE lease_token = ?1 AND state = 'running'", [token, now]) > 0;
  }

  async closeDay(token: string, now: number): Promise<boolean> {
    return await this.change(
      `UPDATE event_exports SET state = 'done', lease_token = NULL, lease_until = NULL, attempts = 0, last_error = NULL, updated_at = ?2
        WHERE lease_token = ?1 AND state IN ('running', 'confirmed')
          AND NOT EXISTS (SELECT 1 FROM events WHERE timestamp >= ${DAY_OF_EXPORT} AND timestamp < ${DAY_OF_EXPORT} + ${DAY_MS})`,
      [token, now],
    ) > 0;
  }

  async reopenDay(token: string, next: { now: number; nextAttemptAt: number; attempts: number; error: string | null }): Promise<void> {
    await this.change(
      `UPDATE event_exports SET state = 'pending', lease_token = NULL, lease_until = NULL, attempts = ?2, next_attempt_at = ?3, last_error = ?4, updated_at = ?5
        WHERE lease_token = ?1 AND state IN ('running', 'confirmed')`,
      [token, next.attempts, next.nextAttemptAt, next.error, next.now],
    );
  }

  async page(day: string, after: PagePosition | null, limit: number): Promise<ArchivedEvent[]> {
    const start = Date.parse(day);
    const rows = await queryAll(
      this.db,
      `SELECT e.seq, e.id, e.type, e.schema_version, e.project_id, e.asset_id, e.timestamp, e.actor_type, e.actor_id, e.data
         FROM events e WHERE (e.timestamp, e.seq) > (?1, ?2) AND e.timestamp < ?3 AND ${NO_OPEN_DELIVERY}
        ORDER BY e.timestamp, e.seq LIMIT ?4`,
      [after?.timestamp ?? start, after?.seq ?? -1, start + DAY_MS, limit],
    );
    return rows as ArchivedEvent[];
  }

  deleteExported(day: string, ids: readonly string[]): Promise<number> {
    const start = Date.parse(day);
    return this.change(
      `DELETE FROM events WHERE seq IN (
         SELECT e.seq FROM events e
          WHERE e.id IN (SELECT value FROM json_each(?1)) AND +e.timestamp >= ?2 AND +e.timestamp < ?3 AND ${NO_OPEN_DELIVERY})`,
      [JSON.stringify(ids), start, start + DAY_MS],
    );
  }

  async activeTask(): Promise<ActiveTask | null> {
    return toTask(await queryFirst(this.db, "SELECT * FROM event_tasks WHERE name <> 'lease' AND lease_token IS NOT NULL ORDER BY name LIMIT 1"));
  }

  async claimTask(name: TaskName, token: string, now: number, until: number): Promise<ActiveTask | null> {
    const { rows } = await this.db.execute(
      `INSERT INTO event_tasks (name, lease_token, lease_until, attempts, next_attempt_at) VALUES (?1, ?2, ?4, 1, ?3)
       ON CONFLICT (name) DO UPDATE SET lease_token = excluded.lease_token, lease_until = excluded.lease_until, attempts = attempts + 1, next_attempt_at = ?3
        WHERE event_tasks.lease_token IS NULL AND event_tasks.next_attempt_at <= ?3
       RETURNING *`,
      [name, token, now, until],
    );
    return toTask(rows[0] ?? null);
  }

  async finishTask(token: string, now: number, nextAttemptAt: number): Promise<void> {
    await this.change(
      `UPDATE event_tasks SET lease_token = NULL, lease_until = NULL, attempts = 0, next_attempt_at = CASE next_attempt_at WHEN 0 THEN 0 ELSE ?3 END, last_success_at = ?2
        WHERE lease_token = ?1`,
      [token, now, nextAttemptAt],
    );
  }

  async failTask(token: string, nextAttemptAt: number): Promise<void> {
    await this.change("UPDATE event_tasks SET lease_token = NULL, lease_until = NULL, next_attempt_at = ?2 WHERE lease_token = ?1", [token, nextAttemptAt]);
  }

  /** Makes the task due. A run that is under way may have started before what it is asked for, so another follows it. */
  async requestTask(name: TaskName): Promise<void> {
    await this.change("INSERT INTO event_tasks (name) VALUES (?1) ON CONFLICT (name) DO UPDATE SET next_attempt_at = 0", [name]);
  }

  async markCaughtUp(now: number): Promise<void> {
    await this.change(
      `INSERT INTO event_tasks (name, last_success_at) SELECT 'export', ?1 WHERE NOT EXISTS (SELECT 1 FROM event_exports WHERE state <> 'done')
       ON CONFLICT (name) DO UPDATE SET last_success_at = excluded.last_success_at`,
      [now],
    );
  }

  async status(): Promise<ExportStatus> {
    const [oldest, unfinished, tasks] = await this.db.batch([
      { sql: "SELECT MIN(timestamp) AS at FROM events" },
      { sql: "SELECT COUNT(*) AS n FROM event_exports WHERE state <> 'done'" },
      { sql: "SELECT name, last_success_at FROM event_tasks" },
    ]);
    const successes = new Map(tasks.rows.map((row) => [row.name as string, row.last_success_at as number | null]));
    const success = (name: TaskName | "export") => successes.get(name) ?? null;
    return {
      oldestLiveEventAt: oldest.rows[0].at as number | null,
      unfinishedDays: unfinished.rows[0].n as number,
      lastSuccess: { export: success("export"), erase: success("erase"), expire: success("expire"), cleanup: success("cleanup") },
    };
  }

  private async change(sql: string, args: SqlValue[]): Promise<number> {
    return (await this.db.execute(sql, args)).rowsAffected;
  }
}

/** The exporter's first act is to take its lease, which leaves a row for good. */
export async function hasExporter(db: SqlClient): Promise<boolean> {
  return await queryFirst(db, "SELECT 1 FROM event_tasks LIMIT 1") !== null;
}

function toDay(row: Row | null): ActiveDay | null {
  if (!row) return null;
  return {
    day: row.day as string, state: row.state as ActiveDay["state"],
    token: row.lease_token as string, until: row.lease_until as number, attempts: row.attempts as number,
  };
}

function toTask(row: Row | null): ActiveTask | null {
  if (!row || !Object.hasOwn(TASK_PERIOD_MS, row.name as string)) return null;
  return {
    name: row.name as TaskName, token: row.lease_token as string, until: row.lease_until as number, attempts: row.attempts as number,
  };
}
