import { beforeEach, describe, expect, test, vi } from "vitest";
import { DAY, exporterFixture, idsOf, insertActor, insertDelivery, insertEvents, liveIds } from "../../adapters/memory/event-fixture";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import type { ArchivedEvent } from "./archive";
import { erase, oldestUnfinishedErasure } from "./erasure";
import { runExporter } from "./export";
import type { SqlClient } from "../sql/port";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const NOW = Date.parse("2026-03-01T00:00:00Z");
const BEFORE = NOW - 20 * DAY;
const MINUTE = 60_000;
const ALICE = "auth0|alice@example.test";

type Fixture = ReturnType<typeof exporterFixture>;
let f: Fixture;
beforeEach(() => { f = exporterFixture(NOW); });

async function claimHost(db: SqlClient, hostname: string, by: string | null, at = BEFORE): Promise<void> {
  await db.execute("INSERT INTO site_hosts (hostname, asset_id, project_id, kind, created_at, created_by) VALUES (?1, 'a1', 'p1', 'subdomain', ?2, ?3)", [hostname, at, by]);
}

async function issueCredential(db: SqlClient, id: string, by: string, at = BEFORE): Promise<void> {
  await db.execute(
    "INSERT INTO compat_credentials (id, project_id, bucket, role, client_email, public_jwk, created_by, created_at) VALUES (?1, 'p1', 'b', 'editor', ?1, '{}', ?2, ?3)", [id, by, at],
  );
}

async function issueAccessKey(db: SqlClient, id: string, by: string, at = BEFORE): Promise<void> {
  await db.execute(
    "INSERT INTO compat_access_keys (access_key_id, project_id, bucket, role, secret, key_ring_id, created_by, created_at) VALUES (?1, 'p1', 'b', 'editor', x'00', 'k', ?2, ?3)",
    [id, by, at],
  );
}

const creators = async (db: SqlClient) => ({
  hosts: Object.fromEntries((await db.execute("SELECT hostname, created_by FROM site_hosts")).rows.map((r) => [r.hostname, r.created_by])),
  credentials: Object.fromEntries((await db.execute("SELECT id, created_by FROM compat_credentials UNION ALL SELECT access_key_id, created_by FROM compat_access_keys")).rows.map((r) => [r.id, r.created_by])),
  actors: (await db.execute("SELECT id FROM event_actors ORDER BY id")).rows.map((r) => r.id),
});

async function seedPeople(db: SqlClient): Promise<void> {
  await insertActor(db, "act_alice_p1", "p1", ALICE, BEFORE);
  await insertActor(db, "act_alice_p2", "p2", ALICE, BEFORE);
  await insertActor(db, "act_bob", "p1", "bob", BEFORE);
  await claimHost(db, "alice.test", ALICE);
  await claimHost(db, "bob.test", "bob");
  await claimHost(db, "nobody.test", null);
  await issueCredential(db, "c-alice", ALICE);
  await issueCredential(db, "c-bob", "bob");
  await issueAccessKey(db, "k-alice", ALICE);
  await issueAccessKey(db, "k-bob", "bob");
  await insertEvents(db, [{ id: "e1", at: NOW - DAY, actor: { type: "user", id: "act_alice_p1" } }]);
}

const PEOPLE_AFTER = {
  hosts: { "alice.test": null, "bob.test": "bob", "nobody.test": null },
  credentials: { "c-alice": "erased", "c-bob": "bob", "k-alice": "erased", "k-bob": "bob" },
  actors: ["act_bob"],
};

/** Four runs a day. */
async function runFor(fx: Fixture, days: number): Promise<void> {
  const end = fx.clock.now + days * DAY;
  while (fx.clock.now < end) {
    await runExporter(fx.deps);
    fx.clock.now += 6 * 60 * MINUTE;
  }
}

/** A restore puts the whole database back to what `before` made of it. */
async function restore(fx: Fixture, before: (db: SqlClient) => Promise<void>): Promise<void> {
  for (const table of ["events", "event_actors", "event_exports", "event_tasks", "site_hosts", "compat_credentials", "compat_access_keys", "webhook_deliveries"]) {
    await fx.db.execute(`DELETE FROM ${table}`);
  }
  await before(fx.db);
}

describe("erasing a person", () => {
  test("removes the link to them and nothing else, and again changes nothing", async () => {
    await seedPeople(f.db);
    const deps = { store: f.deps.erasures, list: null };
    expect(await erase(deps, { userId: ALICE }, NOW)).toEqual({ changed: 5, complete: true });
    expect(await creators(f.db)).toEqual(PEOPLE_AFTER);
    expect(await liveIds(f.db)).toEqual(["e1"]);
    expect(await erase(deps, { userId: ALICE }, NOW)).toEqual({ changed: 0, complete: true });
    expect(await erase(deps, { userId: "stranger" }, NOW)).toEqual({ changed: 0, complete: true });
  });

  test("the list never holds the user ID", async () => {
    await seedPeople(f.db);
    await erase({ store: f.deps.erasures, list: f.deps.list }, { userId: ALICE }, NOW);
    const text = [...f.deps.list.entries.values()].join();
    expect(text).toContain("act_alice_p1");
    expect(text).not.toMatch(/auth0|alice@/);
  });

  test("a list that cannot be written stops the erasure before it changes anything", async () => {
    await seedPeople(f.db);
    const before = await creators(f.db);
    f.deps.list.put = async () => { throw new Error("bucket down"); };
    await expect(erase({ store: f.deps.erasures, list: f.deps.list }, { userId: ALICE }, NOW)).rejects.toThrow("bucket down");
    expect(await creators(f.db)).toEqual(before);
  });

  test("a restore brings the rows back for at most a day, including a row that was gone at the time of the request", async () => {
    await seedPeople(f.db);
    await erase({ store: f.deps.erasures, list: f.deps.list }, { userId: ALICE }, NOW);
    await runFor(f, 2);
    await restore(f, async (db) => {
      await seedPeople(db);
      await claimHost(db, "purged-before-request.test", ALICE);
    });
    await runFor(f, 1);
    expect(await creators(f.db)).toEqual({ ...PEOPLE_AFTER, hosts: { ...PEOPLE_AFTER.hosts, "purged-before-request.test": null } });
  });

  test("a restore to before the person had an actor ID is covered by the row keys", async () => {
    await claimHost(f.db, "old.test", ALICE);
    await issueCredential(f.db, "c-old", ALICE);
    expect((await erase({ store: f.deps.erasures, list: f.deps.list }, { userId: ALICE }, NOW)).changed).toBe(2);
    await restore(f, async (db) => {
      await claimHost(db, "old.test", ALICE);
      await issueCredential(db, "c-old", ALICE);
    });
    await runFor(f, 1);
    expect(await creators(f.db)).toEqual({ hosts: { "old.test": null }, credentials: { "c-old": "erased" }, actors: [] });
  });

  test("what the person does after the request, and a hostname somebody else claims later, stay as they are", async () => {
    await seedPeople(f.db);
    await erase({ store: f.deps.erasures, list: f.deps.list }, { userId: ALICE }, NOW);
    await f.db.execute("DELETE FROM site_hosts WHERE hostname = 'alice.test'");
    await claimHost(f.db, "alice.test", "carol", NOW + 1);
    await claimHost(f.db, "back.test", ALICE, NOW + 1);
    await insertActor(f.db, "act_alice_new", "p1", ALICE, NOW + 1);
    await runFor(f, 2);
    expect(await creators(f.db)).toMatchObject({ hosts: { "alice.test": "carol", "back.test": ALICE }, actors: ["act_alice_new", "act_bob"] });
  });
});

describe("erasing a project", () => {
  const archived = (id: string, project: string, timestamp: number): ArchivedEvent => ({
    seq: 1, id, type: "asset.deleted", schema_version: 1, project_id: project, asset_id: null, timestamp, actor_type: "system", actor_id: null, data: "{}",
  });

  async function seedProject(db: SqlClient): Promise<void> {
    await insertEvents(db, [{ id: "e1", at: NOW - DAY }, { id: "e2", at: NOW - 40 * DAY }, { id: "other", project: "p2", at: NOW - DAY }]);
    await insertDelivery(db, "e1", "pending");
    await insertDelivery(db, "other", "pending", "p2");
    await insertActor(db, "act_1", "p1", "u1", BEFORE);
    await insertActor(db, "act_2", "p2", "u1", BEFORE);
  }

  const projectsLeft = async (db: SqlClient) => Promise.all(["events", "webhook_deliveries", "event_actors"].map(
    async (table) => (await db.execute(`SELECT DISTINCT project_id FROM ${table}`)).rows.map((row) => row.project_id),
  ));

  test("without a warehouse: its events, deliveries and actors go, other projects stay", async () => {
    await seedProject(f.db);
    expect(await erase({ store: f.deps.erasures, list: null }, { projectId: "p1" }, NOW)).toEqual({ changed: 4, complete: true });
    expect(await projectsLeft(f.db)).toEqual([["p2"], ["p2"], ["p2"]]);
    expect(await erase({ store: f.deps.erasures, list: null }, { projectId: "p1" }, NOW)).toEqual({ changed: 0, complete: true });
  });

  test("more rows than one batch all go", async () => {
    await insertEvents(f.db, Array.from({ length: 2_500 }, (_, i) => ({ id: `e${i}`, at: NOW })));
    expect(await erase({ store: f.deps.erasures, list: null }, { projectId: "p1" }, NOW)).toEqual({ changed: 2_500, complete: true });
  });

  test("with a warehouse: both stores, and again after a restore whose rows were exported meanwhile", async () => {
    await seedProject(f.db);
    f.deps.archive.rows = [archived("old", "p1", NOW - 90 * DAY), archived("old-2", "p2", NOW - 90 * DAY)];
    await erase({ store: f.deps.erasures, list: f.deps.list }, { projectId: "p1" }, NOW);
    await f.deps.store.requestTask("erase");
    await runFor(f, 1);
    expect(idsOf(f.deps.archive.rows)).toEqual(["old-2"]);

    await restore(f, seedProject);
    f.deps.archive.rows.push(archived("e2", "p1", NOW - 40 * DAY));
    await runFor(f, 2);
    expect(await projectsLeft(f.db)).toEqual([["p2"], ["p2"], ["p2"]]);
    expect(idsOf(f.deps.archive.rows)).toEqual(["old-2"]);
  });

  test("an erasure asked for while another is under way does not wait for the next day", async () => {
    const { store } = f.deps;
    await store.claimTask("erase", "first", NOW, NOW + MINUTE);
    await store.requestTask("erase");
    expect(await store.claimTask("erase", "second", NOW, NOW + MINUTE)).toBeNull();
    await store.finishTask("first", NOW, NOW + DAY);
    expect(await store.claimTask("erase", "second", NOW, NOW + MINUTE)).not.toBeNull();
    await store.finishTask("second", NOW, NOW + DAY);
    expect(await store.claimTask("erase", "third", NOW, NOW + MINUTE)).toBeNull();
  });

  test("a project still in use keeps what it writes after the request", async () => {
    await erase({ store: f.deps.erasures, list: f.deps.list }, { projectId: "p1" }, NOW);
    await insertEvents(f.db, [{ id: "later", at: NOW + 1 }]);
    await runFor(f, 3);
    expect(await liveIds(f.db)).toEqual(["later"]);
  });
});

describe("how long the list keeps an entry", () => {
  const request = () => erase({ store: f.deps.erasures, list: f.deps.list }, { projectId: "p1" }, NOW);
  const eventAt = (id: string) => insertEvents(f.db, [{ id, at: NOW - DAY }]);

  test("35 days after the last change, not after the request", async () => {
    await eventAt("e1");
    await request();
    await runFor(f, 34);
    expect(f.deps.list.entries.size).toBe(1);
    await eventAt("restored");
    await runFor(f, 34);
    expect(await liveIds(f.db)).toEqual([]);
    expect(f.deps.list.entries.size).toBe(1);
    await runFor(f, 3);
    expect(f.deps.list.entries.size).toBe(0);
  });

  test("an erasure whose warehouse run keeps failing is never forgotten, and its age shows", async () => {
    await request();
    f.deps.archive.start = async () => { throw new Error("no capacity"); };
    await runFor(f, 60);
    expect(f.deps.list.entries.size).toBe(1);
    expect(await oldestUnfinishedErasure(f.deps.list)).toBe(NOW);
    expect(f.logs.filter((entry) => entry.event === "event_log_status").at(-1)?.oldestUnfinishedErasureAgeMs).toBeGreaterThan(59 * DAY);
  });

  test("a run whose end is lost starts the 35 days again", async () => {
    await request();
    await runFor(f, 34);
    const start = f.deps.archive.start.bind(f.deps.archive);
    let killed = 0;
    f.deps.archive.start = async (id, task) => {
      if (task.kind === "erase" && killed++ === 0) f.deps.archive.next = "killed-after-commit";
      return start(id, task);
    };
    await runFor(f, 10);
    expect(killed).toBeGreaterThan(1);
    expect(f.deps.list.entries.size).toBe(1);
  });

  test("an entry that cannot be read keeps the erasure task from succeeding", async () => {
    f.deps.list.unreadable = 1;
    await runFor(f, 2);
    expect((await f.deps.store.status()).lastSuccess.erase).toBeNull();
  });
});

test("the schema has no other column that names who made a site host or a credential", async () => {
  const { rows } = await createSqliteClient().execute(
    `SELECT m.name AS tbl, c.name AS col FROM sqlite_master m JOIN pragma_table_info(m.name) c
      WHERE m.type = 'table' AND (c.name LIKE '%created_by%' OR c.name LIKE '%user_id%' OR c.name LIKE '%owner%') ORDER BY 1, 2`,
  );
  expect(rows.map((row) => `${row.tbl}.${row.col}`)).toEqual([
    "compat_access_keys.created_by", "compat_credentials.created_by", "event_actors.user_id", "members.user_id", "projects.owner_id", "site_hosts.created_by",
  ]);
});
