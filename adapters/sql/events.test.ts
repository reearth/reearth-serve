import { beforeEach, describe, expect, test } from "vitest";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../memory/sqlite-node";
import type { Row, SqlClient } from "../../core/sql/port";
import { MAX_OPEN_DELIVERIES_PER_PROJECT } from "../../core/webhook/model";
import { EVENT_TYPES, isEventFilter, matchesFilter } from "../../core/event/model";
import { eventReads } from "./event-reads-fixture";
import { EventRecorder, ENDPOINT_WANTS_EVENT_SQL } from "./events";
import { activeVersionChanged, assetAccessChanged, assetCreated, assetDeleted, assetStatusChanged, eventContentType, siteHostTaken } from "./event-drafts";

let db: SqlClient;
beforeEach(() => { db = createSqliteClient(":memory:", [DOMAIN_MIGRATIONS]); });

const all = async (sql: string): Promise<Row[]> => (await db.execute(sql)).rows;

const insertAsset = (id: string, projectId: string | null) => ({
  sql: `INSERT OR REPLACE INTO assets (id, filename, content_type, size, created_at, expires_at, status, project_id)
        VALUES (?1, 'secret-name.zip', 'application/zip', 10, 1, 2, 'pending', ?2)`,
  args: [id, projectId],
});

async function addEndpoint(id: string, projectId: string, events: string[], enabled = 1): Promise<void> {
  await db.execute(
    "INSERT INTO webhook_endpoints (id, project_id, url, events, enabled, secret, created_at, updated_at) VALUES (?1, ?2, 'https://x.test', ?3, ?4, 's', 1, 1)",
    [id, projectId, JSON.stringify(events), enabled],
  );
}

describe("EventRecorder", () => {
  test("a create and its event land together, under a random actor ID", async () => {
    const recorder = new EventRecorder(db, { webhooks: false }).as({ type: "user", userId: "sub|alice@example.test" });
    await recorder.batch([insertAsset("a1", "p1"), assetCreated("a1", 'application/zip; name="alice.zip"')]);
    await recorder.batch([assetStatusChanged("a1", "ready"), { sql: "UPDATE assets SET status = 'ready' WHERE id = 'a1'" }]);

    const events = await all("SELECT * FROM events ORDER BY seq");
    expect(events.map((e) => [e.type, e.project_id, e.asset_id, e.actor_type])).toEqual([
      ["asset.created", "p1", "a1", "user"], ["asset.status_changed", "p1", "a1", "user"],
    ]);
    expect(JSON.parse(events[0].data as string)).toEqual({ assetId: "a1", size: 10, contentType: "application/zip", status: "pending" });
    expect(JSON.parse(events[1].data as string)).toEqual({ assetId: "a1", from: "pending", to: "ready" });
    expect(events[0].id).toMatch(/^evt_[0-9a-f]{32}$/);
    const actors = await all("SELECT * FROM event_actors");
    expect(actors).toHaveLength(1);
    expect(events.map((e) => e.actor_id)).toEqual([actors[0].id, actors[0].id]);
    expect(JSON.stringify(events)).not.toMatch(/alice|secret-name/);
  });

  test("a failed write leaves no event, and a failed event leaves no write", async () => {
    const recorder = new EventRecorder(db, { webhooks: false });
    await expect(recorder.batch([insertAsset("a1", "p1"), assetCreated("a1", "text/plain"), { sql: "INSERT INTO nowhere VALUES (1)" }])).rejects.toThrow();
    await expect(recorder.batch([insertAsset("a1", "p1"), { ...assetCreated("a1", "text/plain"), data: "NULL" }])).rejects.toThrow();
    expect(await all("SELECT * FROM events")).toEqual([]);
    expect(await all("SELECT * FROM assets")).toEqual([]);
  });

  test("no row, no change, a second create and a demo asset record nothing", async () => {
    const recorder = new EventRecorder(db, { webhooks: false }).as({ type: "user", userId: "u1" });
    await recorder.batch([assetDeleted("missing")]);
    await recorder.batch([insertAsset("demo", null), assetCreated("demo", "text/plain")]);
    await recorder.batch([insertAsset("a1", "p1"), assetCreated("a1", "text/plain")]);
    await recorder.batch([insertAsset("a1", "p1"), assetCreated("a1", "text/plain")]);
    await recorder.batch([assetStatusChanged("a1", "pending")]);
    expect((await all("SELECT type FROM events")).map((e) => e.type)).toEqual(["asset.created"]);
    expect(await all("SELECT project_id FROM event_actors")).toEqual([{ project_id: "p1" }]);
  });

  test("each enabled endpoint of the project that wants the event is owed one delivery, and the sender is woken", async () => {
    await addEndpoint("all", "p1", ["*"]);
    await addEndpoint("prefix", "p1", ["asset.*"]);
    await addEndpoint("other-type", "p1", ["site_host.*", "asset.deleted"]);
    await addEndpoint("off", "p1", ["*"], 0);
    await addEndpoint("other-project", "p2", ["*"]);
    let wakes = 0;
    const recorder = new EventRecorder(db, { webhooks: true, wake: async () => { wakes++; } });
    await recorder.batch([insertAsset("a1", "p1"), assetCreated("a1", "text/plain")]);
    const rows = await all("SELECT d.*, e.id AS eid FROM webhook_deliveries d JOIN events e ON e.id = d.event_id ORDER BY endpoint_id");
    expect(rows.map((r) => [r.endpoint_id, r.state, r.kind, r.replay, r.attempts])).toEqual([
      ["all", "pending", "event", 0, 0], ["prefix", "pending", "event", 0, 0],
    ]);
    expect(wakes).toBe(1);
    await recorder.batch([insertAsset("a2", "p3"), assetCreated("a2", "text/plain")]);
    expect(wakes).toBe(1);
  });

  test("a project that is owed too many: several events of one write count in one row from the first of them, and nobody is woken", async () => {
    await addEndpoint("all", "p1", ["*"]);
    await db.execute(
      `INSERT INTO webhook_deliveries (id, endpoint_id, project_id, event_id, event_type, kind, replay, state, attempts, next_attempt_at, created_at, updated_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       SELECT 'owed' || i, 'all', 'p1', 'e' || i, 'asset.created', 'event', 0, 'pending', 0, 1, 1, 1 FROM n`,
      [MAX_OPEN_DELIVERIES_PER_PROJECT],
    );
    let wakes = 0;
    const recorder = new EventRecorder(db, { webhooks: true, wake: async () => { wakes++; } });
    const one = assetCreated("a1", "text/plain");
    await recorder.batch([insertAsset("a1", "p1"), insertAsset("a2", "p1"), insertAsset("a3", "p1"), { ...one, from: "FROM assets a WHERE (a.project_id = 'p1' OR a.id = ?1)" }]);
    const [first] = await all("SELECT id FROM events ORDER BY seq");
    expect(await all("SELECT event_id, state, error, left_out FROM webhook_deliveries WHERE id NOT LIKE 'owed%'"))
      .toEqual([{ event_id: first.id, state: "dead", error: "project_limit", left_out: 3 }]);
    expect(wakes).toBe(0);
  });

  test("a write reads its own events, and not the whole log", async () => {
    expect(await eventReads(db)).toEqual(["SEARCH", "SEARCH"]);
  });

  test("a wake that fails does not fail the write", async () => {
    await addEndpoint("all", "p1", ["*"]);
    const recorder = new EventRecorder(db, { webhooks: true, wake: async () => { throw new Error("queue down"); } });
    await recorder.batch([insertAsset("a1", "p1"), assetCreated("a1", "text/plain")]);
    expect(await all("SELECT state FROM webhook_deliveries")).toEqual([{ state: "pending" }]);
  });

  test("results line up with the plain statements, with events on and off", async () => {
    for (const recorder of [new EventRecorder(db, { webhooks: true }), EventRecorder.off(db)]) {
      const results = await recorder.batch([
        insertAsset("a1", "p1"), assetCreated("a1", "text/plain"), { sql: "SELECT id FROM assets" },
      ]);
      expect(results).toHaveLength(2);
      expect(results[1].rows).toEqual([{ id: "a1" }]);
    }
    expect(await all("SELECT id FROM events")).toHaveLength(1);
  });
});

test("each matching subscription gets one delivery even when several filters match", async () => {
  await addEndpoint("all", "p1", ["*", "asset.*"]);
  await addEndpoint("access", "p1", ["asset.access.changed", "asset.access.*", "asset.access_changed"]);
  await addEndpoint("active", "p1", ["asset.active_version.*"]);
  const recorder = new EventRecorder(db, { webhooks: true });
  await recorder.batch([insertAsset("a1", "p1"), assetAccessChanged("a1", "restricted"), activeVersionChanged("a1", "v1")]);
  expect((await all("SELECT endpoint_id, event_type FROM webhook_deliveries ORDER BY endpoint_id, event_type"))
    .map(row => [row.endpoint_id, row.event_type])).toEqual([
    ["access", "asset.access_changed"], ["active", "asset.active_version_changed"],
    ["all", "asset.access_changed"], ["all", "asset.active_version_changed"],
  ]);
});

test.each(["access", "active_version"])("SQL and local filters match both %s names", async (field) => {
  const old = `asset.${field}.changed`;
  const current = `asset.${field}_changed`;
  for (const filter of [old, current, `asset.${field}.*`]) {
    expect(isEventFilter(filter)).toBe(true);
    for (const type of [old, current, "asset.created"]) {
      const { rows } = await db.execute(
        `SELECT ${ENDPOINT_WANTS_EVENT_SQL} AS wants FROM (SELECT ?1 AS type) e, (SELECT ?2 AS events) w`, [type, JSON.stringify([filter])],
      );
      expect(matchesFilter(filter, type)).toBe(type !== "asset.created");
      expect(Boolean(rows[0].wants)).toBe(type !== "asset.created");
    }
  }
});

test("the SQL filter and the TypeScript filter agree on every type", async () => {
  const filters = ["*", "asset.*", "asset.version.*", "site_host.*", "webhook.*", "asset.created", "webhook.deleted"];
  for (const filter of filters) {
    expect(isEventFilter(filter), filter).toBe(true);
    for (const type of EVENT_TYPES) {
      const { rows } = await db.execute(
        `SELECT ${ENDPOINT_WANTS_EVENT_SQL} AS wants FROM (SELECT ?1 AS type) e, (SELECT ?2 AS events) w`, [type, JSON.stringify([filter])],
      );
      expect(Boolean(rows[0].wants), `${filter} ${type}`).toBe(matchesFilter(filter, type));
    }
  }
  for (const bad of ["", "asset", "asset.", ".*", "asset*", "nope.*", "asset.ver.*", "asset.*.*"]) expect(isEventFilter(bad), bad).toBe(false);
});

test("a name taken from a project is released in that project's log only", async () => {
  await db.execute(`INSERT INTO site_hosts (hostname, asset_id, project_id, kind, verified_at, previews, created_at)
    VALUES ('a.test', 'a1', 'p1', 'custom', NULL, 0, 1)`);
  const recorder = new EventRecorder(db, { webhooks: false });
  const seen = { hostname: "a.test", assetId: "a1", projectId: "p1", createdAt: 1, verifiedAt: null, releasedAt: null };
  for (const other of [{ projectId: "p2" }, { assetId: "a2" }, { assetId: null }, { createdAt: 2 }, { verifiedAt: 3 }, { releasedAt: 3 }]) {
    await recorder.batch([siteHostTaken({ ...seen, ...other })]);
  }
  expect(await all("SELECT * FROM events")).toEqual([]);
  await recorder.batch([siteHostTaken(seen)]);
  expect(await all("SELECT type, project_id FROM events")).toEqual([{ type: "site_host.released", project_id: "p1" }]);
  await db.execute("UPDATE site_hosts SET asset_id = NULL");
  await recorder.batch([siteHostTaken({ ...seen, assetId: null })]);
  expect(await all("SELECT type FROM events")).toHaveLength(2);
});

test("eventContentType keeps the media type alone", () => {
  expect(eventContentType('Text/Plain; name="alice.txt"')).toBe("text/plain");
  expect(eventContentType("application/vnd.ogc.wms+xml")).toBe("application/vnd.ogc.wms+xml");
  for (const bad of ["", "alice@example.test", "alice/file.zip", "text/yamada.taro-1980-01-01", "image/", "text/a b"]) expect(eventContentType(bad), bad).toBeNull();
});
