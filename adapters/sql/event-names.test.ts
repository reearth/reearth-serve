import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { insertEvents } from "../memory/event-fixture";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../memory/sqlite-node";

test("event names change once and pending tests keep their spelling until senders upgrade", async () => {
  const db = createSqliteClient();
  const names = ["asset.access.changed", "asset.active_version.changed", "asset.access.changed.extra"];
  const current = ["asset.access_changed", "asset.active_version_changed", names[2]];
  await insertEvents(db, names.map((type, i) => ({ type, id: String(i), at: 1 })));
  for (const kind of ["event", "replay", "test"]) {
    await db.execute(`INSERT INTO webhook_deliveries
      (id, endpoint_id, project_id, event_id, event_type, kind, state, attempts, next_attempt_at, created_at, updated_at)
      SELECT ?1 || id, ?1, project_id, id, type, ?1, 'pending', 1, 2, 1, 1 FROM events`, [kind]);
  }
  const filters = [
    "asset.*", "asset.access.*", "asset.access.changed.extra", "asset.access_changed", "asset.active_version.changed",
    "asset.active_version.*", "asset.access.changed", "asset.*", "asset.active_version.changed.extra",
  ];
  await db.execute(`INSERT INTO webhook_endpoints (id, project_id, url, events, secret, created_at, updated_at)
    VALUES ('wh', 'p1', 'https://x.test', ?1, 's', 1, 1)`, [JSON.stringify(filters)]);
  const subscriptions = async () => JSON.parse(String((await db.execute("SELECT events FROM webhook_endpoints WHERE id = 'wh'")).rows[0].events));
  const types = async (kind: string) => (await db.execute(
    "SELECT event_type FROM webhook_deliveries WHERE kind = ?1 AND attempts = 1 AND state = 'pending' ORDER BY id", [kind],
  )).rows.map(row => row.event_type);
  const apply = (sql: string) => db.batch(sql.trim().split(/;\s*$/m).filter(Boolean).map(sql => ({ sql })));
  const migration = readFileSync(join(DOMAIN_MIGRATIONS.dir, "0024_event_names.sql"), "utf8");
  for (let i = 0; i < 2; i++) {
    const changes = await apply(migration);
    if (i === 1) expect(changes.map(r => r.rowsAffected)).toEqual([0, 0]);
    expect((await db.execute("SELECT type FROM events ORDER BY seq")).rows.map(row => row.type)).toEqual(current);
    expect(await types("event")).toEqual(current);
    expect(await types("replay")).toEqual(current);
    expect(await types("test")).toEqual(names);
    expect(await subscriptions()).toEqual(filters);
  }

  const adr = readFileSync(new URL("../../docs/adr/007-webhooks-and-event-log.md", import.meta.url), "utf8");
  const repeat = adr.split("```sql\n")[1].split("```")[0];
  const singles = ["asset.access.*", names[0], "asset.active_version.*", names[1], names[2]];
  for (const [i, value] of singles.entries()) {
    await db.execute(`INSERT INTO webhook_endpoints (id, project_id, url, events, secret, created_at, updated_at)
      SELECT ?1, project_id, url, ?2, secret, 1, 1 FROM webhook_endpoints WHERE id = 'wh'`, [String(i), JSON.stringify([value])]);
  }
  await db.execute("UPDATE events SET type = ?1 WHERE id = '0'", [names[0]]);
  await db.execute("UPDATE webhook_deliveries SET event_type = ?1 WHERE event_id = '1'", [names[1]]);
  for (let i = 0; i < 2; i++) {
    const changes = await apply(repeat);
    expect(changes.map(r => r.rowsAffected)).toEqual(i === 0 ? [1, 4, 5] : [0, 0, 0]);
    const { rows } = await db.execute("SELECT events FROM webhook_endpoints WHERE id <> 'wh' ORDER BY id");
    expect(rows.map(row => JSON.parse(String(row.events)))).toEqual([[current[0]], [current[0]], [current[1]], [current[1]], [names[2]]]);
    expect((await db.execute("SELECT type FROM events ORDER BY seq")).rows.map(row => row.type)).toEqual(current);
    for (const kind of ["event", "replay", "test"]) expect(await types(kind)).toEqual(current);
    expect(await subscriptions()).toEqual(["asset.*", current[0], names[2], current[1], "asset.*", "asset.active_version.changed.extra"]);
  }
});
