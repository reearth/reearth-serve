import { beforeEach, describe, expect, test, vi } from "vitest";
import { DAY, exporterFixture, idsOf, insertActor, insertDelivery, insertEvents, liveIds } from "../../adapters/memory/event-fixture";
import { buildEventLog } from "../../adapters/events";
import { SqlEventErasure } from "../../adapters/sql/event-erasure";
import { SqlEventRetention } from "../../adapters/sql/event-retention";
import { SqlEventStore } from "../../adapters/sql/event-store";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import type { SqlClient } from "../sql/port";
import type { ArchivedEvent } from "./archive";
import { erase } from "./erasure";
import { runExporter, type ExporterDeps } from "./export";
import { CursorAheadOfLog, followFromNow, listEvents } from "./list";
import { decodeEventCursor } from "./cursor";
import { webhookUpkeep } from "../webhook/housekeeping";
import { parseEventRetention } from "./settings";
import { handleEventSchedule } from "./scheduled";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const NOW = Date.parse("2026-06-15T00:00:00Z");
const archived = (id: string, project: string): ArchivedEvent => ({
  seq: 1, id, type: "asset.deleted", schema_version: 1, project_id: project, asset_id: null, timestamp: NOW - 90 * DAY,
  actor_type: "system", actor_id: null, data: "{}",
});

let f: ReturnType<typeof exporterFixture>;
beforeEach(() => { f = exporterFixture(NOW); });

async function runFor(deps: ExporterDeps, days: number) {
  for (let i = 0; i < days * 24; i++) {
    await runExporter(deps);
    f.clock.now += DAY / 24;
  }
}

describe("webhooks switched off while a delivery was open", () => {
  test("an event past the whole period still goes", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const db = createSqliteClient();
    const at = Date.now() - 2000 * DAY;
    await insertEvents(db, [{ id: "old", at }]);
    await insertDelivery(db, "old", "pending", "p1", at);
    await handleEventSchedule({ eventLog: buildEventLog(db, parseEventRetention({}), null), webhooks: null }, { attempts: 1, concurrency: 1 });
    expect(await liveIds(db)).toEqual([]);
  });

  test.each(["pending", "sending"] as const)("the day of an event with a %s delivery is exported once the schedule has ended it", async (state) => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    await insertEvents(f.db, [{ id: "e1", at: NOW - 40 * DAY }]);
    await insertDelivery(f.db, "e1", state, "p1", NOW - 40 * DAY);
    await f.db.execute("UPDATE webhook_deliveries SET lease_until = 1 WHERE state = 'sending'");
    await webhookUpkeep(buildEventLog(f.db, parseEventRetention({}), null).deliveries);
    vi.useRealTimers();
    await runFor(f.deps, 60);
    expect(idsOf(f.deps.archive.rows)).toEqual(["e1"]);
  });
});

/** An invocation of a Worker that may make `limit` calls to D1 and R2, and gets an error for each one after that. */
function limited(limit: number) {
  let calls = 0;
  let highest = 0;
  const spend = (count: number) => {
    calls += count;
    highest = Math.max(highest, calls);
    if (calls > limit) throw new Error("Too many subrequests");
  };
  const db: SqlClient = {
    execute: async (sql, args) => { spend(1); return f.db.execute(sql, args); },
    batch: async (statements) => { spend(1); return f.db.batch(statements); },
  };
  const memory = f.deps.list;
  const list = {
    put: async (entry: Parameters<typeof memory.put>[0]) => { spend(1); return memory.put(entry); },
    remove: async (id: string) => { spend(1); return memory.remove(id); },
    // `BucketErasureList.list`: one page of keys, then one read for each.
    list: async () => { spend(1 + memory.entries.size); return memory.list(); },
  };
  const deps: ExporterDeps = { ...f.deps, list, store: new SqlEventRetention(db), erasures: new SqlEventErasure(db) };
  return { deps, begin: () => { calls = 0; }, highest: () => highest };
}

describe.each([[20, 200], [2_000, 10_000]])("with %i project erasures in the last 35 days, and %i calls for each run", (count, limit) => {
  test("the erasure still reaches the warehouse, and a day is still exported", async () => {
    for (let i = 0; i < count; i++) {
      await f.deps.list.put({ id: `x${i}`, requestedAt: NOW, subject: { kind: "project", projectId: `gone${i}` }, lastChangeAt: NOW });
    }
    f.deps.archive.rows = [archived("erased", "gone0")];
    await insertEvents(f.db, [{ id: "live", at: NOW - 40 * DAY }]);
    const { deps, begin, highest } = limited(limit);
    for (let i = 0; i < 100; i++) {
      begin();
      await runExporter(deps).catch(() => {});
      f.clock.now += 30 * 60_000;
    }
    expect({ inWarehouse: idsOf(f.deps.archive.rows), highest: highest() <= limit }, `highest ${highest()}`).toEqual({ inWarehouse: ["live"], highest: true });
  });
});

test("a follower is told when a restore has set the log back behind its cursor", async () => {
  const store = new SqlEventStore(f.db);
  await insertEvents(f.db, Array.from({ length: 10 }, (_, i) => ({ id: `e${i}`, at: NOW + i })));
  const { cursor } = await followFromNow(store, "p1");
  await f.db.execute("DELETE FROM events WHERE seq > 5");
  await f.db.execute("UPDATE sqlite_sequence SET seq = 5 WHERE name = 'events'");
  await insertEvents(f.db, [{ id: "after-restore", at: NOW + 20 }]);
  const from = (at: string) => listEvents(store, { projectId: "p1", order: "asc", limit: 50, fromSeq: decodeEventCursor(at, "asc")! });
  await expect(from(cursor!)).rejects.toThrow(CursorAheadOfLog);
  const again = await followFromNow(store, "p1");
  await insertEvents(f.db, [{ id: "next", at: NOW + 21 }]);
  expect((await from(again.cursor!)).events.map((event) => event.id)).toEqual(["next"]);
});

test("a project's erasure leaves the actor of a person in another project", async () => {
  await insertActor(f.db, "act_1", "p1", "u1", NOW - DAY);
  await insertActor(f.db, "act_2", "p2", "u1", NOW - DAY);
  await erase({ store: f.deps.erasures, list: null }, { projectId: "p1" }, NOW);
  expect((await f.db.execute("SELECT id FROM event_actors")).rows).toEqual([{ id: "act_2" }]);
});

test.each(["auth0|a'b", 'x" OR 1=1 --', "%", "_", "ユーザー😀", " u1", "a\\b", "[\"u1\"]"])("a person whose ID is %j is erased alone", async (user) => {
  await insertActor(f.db, "act_1", "p1", user, NOW - DAY);
  await insertActor(f.db, "act_2", "p1", "u1", NOW - DAY);
  expect(await erase({ store: f.deps.erasures, list: f.deps.list }, { userId: user }, NOW)).toEqual({ changed: 1, complete: true });
  expect((await f.db.execute("SELECT id FROM event_actors")).rows).toEqual([{ id: "act_2" }]);
});
