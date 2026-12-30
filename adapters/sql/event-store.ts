import type { EventActor, EventData, EventRecord, EventType } from "../../core/event/model";
import { currentEventName, STORED_EVENT_TYPES, matchesFilter } from "../../core/event/model";
import type { EventQuery, EventStore } from "../../core/event/repository";
import type { Row, SqlClient, SqlStatement, SqlValue } from "../../core/sql/port";
import { queryAll, queryFirst } from "./helpers";

const COLUMNS = "seq, id, type, schema_version, project_id, timestamp, actor_type, actor_id, data";

export class SqlEventStore implements EventStore {
  constructor(private readonly db: SqlClient) {}

  async list(query: EventQuery): Promise<EventRecord[]> {
    const { sql, args } = eventListStatement(query);
    return (await queryAll(this.db, sql, args)).map(toEvent);
  }

  async findMany(projectId: string, ids: readonly string[]): Promise<EventRecord[]> {
    if (ids.length === 0) return [];
    const rows = await queryAll(
      this.db, `SELECT ${COLUMNS} FROM events WHERE id IN (SELECT value FROM json_each(?1)) AND +project_id = ?2`, [JSON.stringify(ids), projectId],
    );
    return rows.map(toEvent);
  }

  async latestSeq(projectId: string): Promise<number> {
    const row = await queryFirst(this.db, "SELECT MAX(seq) AS seq FROM events WHERE project_id = ?1", [projectId]);
    return (row?.seq as number | null) ?? 0;
  }

  async lastSeq(): Promise<number> {
    const row = await queryFirst(this.db, "SELECT seq FROM sqlite_sequence WHERE name = 'events'", []);
    return (row?.seq as number | undefined) ?? 0;
  }

  async usersOf(projectId: string, actorIds: readonly string[]): Promise<Map<string, string>> {
    if (actorIds.length === 0) return new Map();
    const rows = await queryAll(
      this.db, "SELECT id, user_id FROM event_actors WHERE id IN (SELECT value FROM json_each(?1)) AND +project_id = ?2",
      [JSON.stringify(actorIds), projectId],
    );
    return new Map(rows.map((row) => [row.id as string, row.user_id as string]));
  }
}

/** The unary `+` keeps SQLite from choosing the project index where another one finds fewer rows. */
export function eventListStatement(query: EventQuery): Required<SqlStatement> {
  const args: SqlValue[] = [];
  const bind = (value: SqlValue) => `?${args.push(value)}`;
  const where = [`${query.assetId === undefined ? "" : "+"}project_id = ${bind(query.projectId)}`];
  if (query.assetId !== undefined) where.push(`asset_id = ${bind(query.assetId)}`);
  if (query.type !== undefined && query.type !== "*") {
    const filter = query.type;
    const types = STORED_EVENT_TYPES.filter((type) => matchesFilter(filter, type));
    where.push(`type IN (SELECT value FROM json_each(${bind(JSON.stringify(types))}))`);
  }
  if (query.after !== undefined) where.push(`timestamp >= ${bind(query.after)}`);
  if (query.before !== undefined) where.push(`timestamp < ${bind(query.before)}`);
  if (query.fromSeq !== undefined) where.push(`seq ${query.order === "asc" ? ">" : "<"} ${bind(query.fromSeq)}`);
  const direction = query.order === "asc" ? "ASC" : "DESC";
  return { sql: `SELECT ${COLUMNS} FROM events WHERE ${where.join(" AND ")} ORDER BY seq ${direction} LIMIT ${bind(query.limit)}`, args };
}

export function toEvent(row: Row): EventRecord {
  return {
    seq: row.seq as number,
    id: row.id as string,
    type: currentEventName(String(row.type)) as EventType,
    schemaVersion: row.schema_version as number,
    projectId: row.project_id as string,
    timestamp: row.timestamp as number,
    actor: { type: row.actor_type, id: row.actor_id } as EventActor,
    data: JSON.parse(row.data as string) as EventData[EventType],
  };
}
