import type { ArchivedEvent } from "../../core/event/archive";
import { STAGING_LIMITS, type ExporterDeps } from "../../core/event/export";
import { parseEventRetention } from "../../core/event/settings";
import type { SqlClient } from "../../core/sql/port";
import { SqlEventErasure } from "../sql/event-erasure";
import { SqlEventRetention } from "../sql/event-retention";
import { MemoryErasureList, MemoryEventArchive, MemoryExportStaging } from "./event-archive";
import { createSqliteClient } from "./sqlite-node";

export const DAY = 24 * 60 * 60_000;

export type EventSeed = {
  id: string; project?: string; asset?: string | null; type?: string; at: number; actor?: { type: string; id: string | null };
};

export async function insertEvents(db: SqlClient, seeds: EventSeed[]): Promise<void> {
  await db.batch(seeds.map((e) => ({
    sql: `INSERT INTO events (id, type, schema_version, project_id, asset_id, timestamp, actor_type, actor_id, data)
          VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, ?7, json_object('assetId', ?4))`,
    args: [e.id, e.type ?? "asset.deleted", e.project ?? "p1", e.asset === undefined ? "a1" : e.asset, e.at, e.actor?.type ?? "system", e.actor?.id ?? null],
  })));
}

export async function insertDelivery(db: SqlClient, eventId: string, state: string, project = "p1", at = 0): Promise<void> {
  await db.execute(
    `INSERT INTO webhook_deliveries (id, endpoint_id, project_id, event_id, event_type, kind, state, next_attempt_at, created_at, updated_at)
     VALUES ('whd_' || ?1, 'wh_1', ?3, ?1, 'asset.deleted', 'event', ?2, 0, ?4, ?4)`, [eventId, state, project, at],
  );
}

export async function insertActor(db: SqlClient, id: string, project: string, user: string, usedAt: number): Promise<void> {
  await db.execute("INSERT INTO event_actors (id, project_id, user_id, created_at, last_used_at) VALUES (?1, ?2, ?3, ?4, ?4)", [id, project, user, usedAt]);
}

export async function liveIds(db: SqlClient): Promise<string[]> {
  return (await db.execute("SELECT id FROM events ORDER BY id")).rows.map((row) => row.id as string);
}

export const idsOf = (rows: ArchivedEvent[]) => rows.map((row) => row.id).sort();

/** The exporter over real SQLite, with a warehouse, staging and erasure list in memory and a clock that is set by hand. */
export function exporterFixture(start: number) {
  const db = createSqliteClient();
  const clock = { now: start };
  const staging = new MemoryExportStaging();
  const logs: Record<string, unknown>[] = [];
  const deps = {
    store: new SqlEventRetention(db), erasures: new SqlEventErasure(db), staging,
    archive: new MemoryEventArchive(staging), list: new MemoryErasureList(),
    settings: parseEventRetention({}), limits: STAGING_LIMITS, now: () => clock.now, log: (entry) => { logs.push(entry); },
  } satisfies ExporterDeps;
  return { db, clock, logs, deps };
}
