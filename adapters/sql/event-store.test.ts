import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, test } from "vitest";
import { insertActor, insertDelivery, insertEvents, liveIds } from "../memory/event-fixture";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../memory/sqlite-node";
import { expireEvents } from "../../core/event/retention";
import { parseEventRetention } from "../../core/event/settings";
import type { EventQuery } from "../../core/event/repository";
import type { SqlClient } from "../../core/sql/port";
import { SqlEventRetention } from "./event-retention";
import { failOwedStatement } from "./webhooks";
import { eventListStatement, SqlEventStore } from "./event-store";

let db: SqlClient;
beforeEach(() => { db = createSqliteClient(); });

/** `SqlClient` answers no rows for EXPLAIN, so plans come from a connection of their own. */
const planner = new DatabaseSync(":memory:");
for (const file of readdirSync(DOMAIN_MIGRATIONS.dir).filter((name) => name.endsWith(".sql")).sort()) {
  planner.exec(readFileSync(join(DOMAIN_MIGRATIONS.dir, file), "utf8"));
}
function plan(sql: string): string[] {
  const details = planner.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail as string);
  expect(details).not.toEqual([]);
  return details;
}

describe("query plans", () => {
  test("ending old deliveries does not read finished ones", () => {
    const details = plan(failOwedStatement(1, 1, 1).sql).join("\n");
    expect(details).toContain("idx_webhook_deliveries_owed (created_at<?");
    expect(details).not.toContain("idx_webhook_deliveries_created");
    expect(details).toContain("idx_webhook_deliveries_sending");
  });

  const base: EventQuery = { projectId: "p1", order: "desc", limit: 50 };
  const queries: [string, Partial<EventQuery>, string][] = [
    ["no filter", {}, "idx_events_project (project_id=?"],
    ["exact type", { type: "asset.created" }, "idx_events_project (project_id=?"],
    ["type prefix", { type: "asset.version.*" }, "idx_events_project (project_id=?"],
    ["time range", { after: 1, before: 2 }, "idx_events_project (project_id=?"],
    ["cursor", { fromSeq: 5 }, "idx_events_project (project_id=? AND seq"],
    ["asset", { assetId: "a1" }, "idx_events_asset (asset_id=?"],
    ["asset with everything", { assetId: "a1", type: "asset.*", after: 1, before: 2, fromSeq: 5 }, "idx_events_asset (asset_id=? AND seq"],
  ];
  test.each(queries)("%s, in both orders: an index search with no sort", (_name, filter, index) => {
    for (const order of ["asc", "desc"] as const) {
      const details = plan(eventListStatement({ ...base, ...filter, order }).sql);
      expect(details.join("\n")).toContain(index);
      expect(details.filter((line) => /TEMP B-TREE FOR ORDER|^SCAN events/.test(line))).toEqual([]);
    }
  });

  test("the export reads a day in index order", async () => {
    const seen: string[] = [];
    const spy: SqlClient = { execute: async (sql, args) => { seen.push(...plan(sql)); return db.execute(sql, args); }, batch: (s) => db.batch(s) };
    const store = new SqlEventRetention(spy);
    await store.page("2026-01-01", { timestamp: 1, seq: 1 }, 10);
    await store.deleteExported("2026-01-01", ["e1"]);
    await store.deleteEventsBefore(1, 10);
    await store.deleteActorsUnusedSince(1, 10);
    await store.openDays(1, 1);
    expect(seen.filter((line) => /TEMP B-TREE FOR ORDER|^SCAN (e|events|d|event_actors)\b(?!.*USING)/.test(line))).toEqual([]);
  });
});

test("actor IDs and events are looked up inside one project only", async () => {
  await insertEvents(db, [{ id: "e1", at: 1 }, { id: "e2", project: "p2", at: 1 }]);
  await insertActor(db, "act_1", "p1", "u1", 1);
  await insertActor(db, "act_2", "p2", "u1", 1);
  const store = new SqlEventStore(db);
  expect((await store.findMany("p1", ["e1", "e2", "nope"])).map((event) => event.id)).toEqual(["e1"]);
  expect([...await store.usersOf("p1", ["act_1", "act_2", "nope"])]).toEqual([["act_1", "u1"]]);
  expect(await store.latestSeq("p3")).toBe(0);
});

describe("expiry without a warehouse", () => {
  const DAY = 24 * 60 * 60_000;
  const NOW = Date.parse("2032-01-01T00:00:00Z");
  const CUTOFF = NOW - 1855 * DAY;

  test("deletes events and actor IDs older than 30 days plus 5 years, and nothing younger", async () => {
    await insertEvents(db, [{ id: "old", at: CUTOFF - 1 }, { id: "edge", at: CUTOFF }, { id: "new", at: NOW }]);
    await insertActor(db, "act_old", "p1", "u1", CUTOFF - 1);
    await insertActor(db, "act_edge", "p1", "u2", CUTOFF);
    expect(await expireEvents(new SqlEventRetention(db), NOW, parseEventRetention({}))).toEqual({ events: 1, actors: 1 });
    expect(await liveIds(db)).toEqual(["edge", "new"]);
    expect((await db.execute("SELECT id FROM event_actors")).rows).toEqual([{ id: "act_edge" }]);
  });

  test("does nothing once an exporter works on the database", async () => {
    await insertEvents(db, [{ id: "old", at: 1 }]);
    const store = new SqlEventRetention(db);
    await store.lock("t", 1, 2);
    expect(await expireEvents(store, NOW, parseEventRetention({}))).toEqual({ events: 0, actors: 0 });
    expect(await liveIds(db)).toEqual(["old"]);
  });

  test("works through more than one batch, past events that a delivery still holds", async () => {
    const held = Array.from({ length: 600 }, (_, i) => `held-${String(i).padStart(4, "0")}`);
    await insertEvents(db, [...held.map((id) => ({ id, at: 1 })), ...Array.from({ length: 1_200 }, (_, i) => ({ id: `free-${i}`, at: 2 }))]);
    for (const [i, id] of held.entries()) await insertDelivery(db, id, i % 2 ? "pending" : "sending");
    expect((await expireEvents(new SqlEventRetention(db), NOW, parseEventRetention({}))).events).toBe(1_200);
    expect(await liveIds(db)).toEqual(held);
  });
});
