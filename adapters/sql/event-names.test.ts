import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { insertEvents } from "../memory/event-fixture";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../memory/sqlite-node";

test("0024 leaves test deliveries and filters for 0025, which also converts later writes", async () => {
  const db = createSqliteClient();
  const oldAccess = "asset.access.changed";
  const oldActive = "asset.active_version.changed";
  const access = "asset.access_changed";
  const active = "asset.active_version_changed";
  const similar = "asset.access.changed.extra";
  const subscriptions = [
    { before: ["asset.access.*"], after: [access] },
    { before: [oldAccess], after: [access] },
    { before: ["asset.active_version.*"], after: [active] },
    { before: [oldActive], after: [active] },
    { before: [oldAccess, active, active, access, "*"], after: [access, active, active, "*"] },
    { before: [similar, access, access], after: [similar, access, access] },
    {
      before: ["asset.*", access, access, similar, oldActive, "asset.active_version.*", oldAccess, "asset.*", "asset.active_version.changed.extra"],
      after: ["asset.*", access, similar, active, "asset.*", "asset.active_version.changed.extra"],
    },
  ];
  for (const [i, { before }] of subscriptions.entries()) {
    await db.execute(`INSERT INTO webhook_endpoints (id, project_id, url, events, description, secret, created_at, updated_at)
      VALUES (?1, 'p1', 'https://x.test', ?2, ?3, 's', 10, 20)`, [String(i), JSON.stringify(before), oldAccess]);
  }

  async function seed(at: number) {
    await insertEvents(db, [oldAccess, oldActive, similar, access, active].map((type, i) => ({
      type, id: `e${at + i}`, at: at + i, asset: `a${i}`,
    })));
    for (const kind of ["event", "replay", "test"]) {
      await db.execute(`INSERT INTO webhook_deliveries
        (id, endpoint_id, project_id, event_id, event_type, kind, replay, state, attempts, next_attempt_at,
         lease_token, lease_until, http_status, created_at, updated_at)
        SELECT ?1 || id || state, endpoint, project_id, CASE WHEN ?1 = 'test' THEN 'test-' || id ELSE id END,
               type, ?1, ?1 = 'replay', state, attempts, timestamp + 60,
               CASE WHEN state = 'sending' THEN 'lease' END, CASE WHEN state = 'sending' THEN ?2 END,
               status, timestamp + 1, timestamp + 2
          FROM events CROSS JOIN (
            SELECT 'pending' AS state, '0' AS endpoint, 2 AS attempts, 503 AS status
            UNION ALL SELECT 'sending', '1', 3, NULL
            UNION ALL SELECT 'succeeded', '2', 1, 200
            UNION ALL SELECT 'dead', '3', 5, 500
          ) WHERE timestamp >= ?3`, [kind, Date.now() + 60_000, at]);
    }
  }

  async function snapshot() {
    const [events, deliveries, endpoints] = await db.batch([
      { sql: "SELECT * FROM events ORDER BY seq" },
      { sql: "SELECT * FROM webhook_deliveries ORDER BY id" },
      { sql: "SELECT * FROM webhook_endpoints ORDER BY id" },
    ]);
    return { events: events.rows, deliveries: deliveries.rows, endpoints: endpoints.rows };
  }

  const renamed = (name: unknown) => name === oldAccess ? access : name === oldActive ? active : name;
  async function verify(sql: string, finishRename: boolean) {
    const expected = await snapshot();
    for (const row of expected.events) row.type = renamed(row.type);
    for (const row of expected.deliveries) {
      if (finishRename || row.kind !== "test") row.event_type = renamed(row.event_type);
    }
    if (finishRename) {
      for (const row of expected.endpoints) row.events = JSON.stringify(subscriptions[Number(row.id)].after);
    }
    const statements = sql.trim().split(/;\s*$/m).filter(Boolean).map(sql => ({ sql }));
    const writes = finishRename ? [2, 32, 6] : [2, 16];
    for (const counts of [writes, writes.map(() => 0)]) {
      const changes = await db.batch(statements);
      expect(await snapshot()).toEqual(expected);
      expect(changes.map(r => r.rowsAffected)).toEqual(counts);
    }
  }

  await seed(100);
  await verify(readFileSync(join(DOMAIN_MIGRATIONS.dir, "0024_event_names.sql"), "utf8"), false);
  await seed(200);
  await verify(readFileSync(join(DOMAIN_MIGRATIONS.dir, "0025_finish_event_names.sql"), "utf8"), true);
});
