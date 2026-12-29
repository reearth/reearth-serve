import { withDetail } from "../errors.testing";
import { Hono } from "hono";
import { beforeEach, describe, expect, test } from "vitest";
import { insertActor, insertEvents, liveIds } from "../../adapters/memory/event-fixture";
import { MemoryMemberStore, MemoryProjectStore, PROJECT_ID, USER, WORKSPACE_ID } from "../../adapters/memory/site-fixture";
import { memberTenancy } from "../../adapters/memory/fixture";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { SqlEventErasure } from "../../adapters/sql/event-erasure";
import { SqlEventRetention } from "../../adapters/sql/event-retention";
import { SqlEventStore } from "../../adapters/sql/event-store";
import type { EventListResponse } from "../../shared/events";
import { eventListResponseSchema } from "../../shared/events";
import type { SqlClient } from "../sql/port";
import type { AppEnv } from "../types";
import { registerInternalEventRoutes, registerProjectEventRoutes } from "./handler";
import { encodeEventCursor } from "./cursor";
import { parseErasureSecret } from "./operator-auth";

let db: SqlClient;
beforeEach(() => { db = createSqliteClient(); });

const AT = Date.parse("2026-05-01T00:00:00Z");

async function client(user: string | null = USER, role: "admin" | "editor" = "admin") {
  const projects = new MemoryProjectStore();
  const members = new MemoryMemberStore();
  for (const id of [PROJECT_ID, "p2"]) {
    await projects.save({ id, name: "P", createdAt: 0, updatedAt: 0, ownerId: "x", workspaceId: id === "p2" ? "ws2" : WORKSPACE_ID });
  }
  await members.save({ workspaceId: WORKSPACE_ID, userId: USER, role, createdAt: 0, updatedAt: 0 });
  await members.save({ workspaceId: "ws2", userId: "u2", role: "admin", createdAt: 0, updatedAt: 0 });
  const tenancy = await memberTenancy(members).enter(user ? { claims: { sub: user } } as never : null);
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("user", user ? { id: user } as never : null);
    c.set("tenancy", tenancy.scope);
    c.set("projects", projects);
    await next();
  });
  registerProjectEventRoutes(app, () => new SqlEventStore(db));
  const get = (query: Record<string, string> = {}, project = PROJECT_ID) => app.request(`/${project}/events?${new URLSearchParams(query)}`);
  const list = async (query: Record<string, string> = {}, project = PROJECT_ID) => {
    const res = await get(query, project);
    expect(res.status).toBe(200);
    return eventListResponseSchema.parse(await res.json()) as EventListResponse;
  };
  return { get, list };
}

const ids = (page: EventListResponse) => page.events.map((event) => event.id);

describe("who may read the log", () => {
  test("401 without a user, 404 for a project of others, 403 below admin", async () => {
    expect((await (await client(null)).get()).status).toBe(401);
    expect((await (await client()).get({}, "p2")).status).toBe(404);
    expect((await (await client()).get({}, "missing")).status).toBe(404);
    expect((await (await client(USER, "editor")).get()).status).toBe(403);
  });
});

describe("listing", () => {
  test("an item is the event payload, with the user behind an actor that was not erased", async () => {
    await insertActor(db, "act_1", PROJECT_ID, "sub|1", AT);
    await insertEvents(db, [
      { id: "e1", at: AT, type: "asset.created", actor: { type: "user", id: "act_1" } },
      { id: "e2", at: AT, actor: { type: "user", id: "act_erased" } }, { id: "e3", at: AT },
      { id: "e4", at: AT, actor: { type: "service", id: "act_1" } },
    ]);
    const { events, cursor } = await (await client()).list();
    expect(events.map((event) => event.actor)).toEqual([
      { type: "service", id: "act_1" }, { type: "system", id: null }, { type: "user", id: "act_erased" }, { type: "user", id: "act_1", userId: "sub|1" },
    ]);
    expect(events[3]).toEqual({
      id: "e1", type: "asset.created", schemaVersion: 1, timestamp: "2026-05-01T00:00:00.000Z", projectId: PROJECT_ID,
      actor: { type: "user", id: "act_1", userId: "sub|1" }, data: { assetId: "a1" },
    });
    expect(cursor).toBeUndefined();
  });

  test.each(["access", "active_version"])("follows %s changes across pages", async (field) => {
    const current = `asset.${field}_changed`;
    await insertEvents(db, [
      { id: "first", type: current, at: AT }, { id: "other", type: "webhook.created", at: AT }, { id: "second", type: current, at: AT },
    ]);
    const { list } = await client();
    for (const type of [current, "asset.*"]) {
      const desc = { type, order: "desc", limit: "1" };
      const latest = await list(desc);
      expect(latest.events).toMatchObject([{ id: "second", type: current }]);
      expect(latest.cursor).toBeDefined();
      const earlier = await list({ ...desc, cursor: latest.cursor! });
      expect(earlier.events).toMatchObject([{ id: "first", type: current }]);
      expect(earlier.cursor).toBeUndefined();

      const query = { type, order: "asc", limit: "1" };
      const first = await list(query);
      expect(first.events).toMatchObject([{ id: "first", type: current }]);
      const next = await list({ ...query, cursor: first.cursor! });
      expect(next.events).toMatchObject([{ id: "second", type: current }]);
      expect(ids(await list({ ...query, cursor: next.cursor! }))).toEqual([]);
    }
  });

  test("filters by type, prefix, asset and time", async () => {
    await insertEvents(db, [
      { id: "e1", type: "asset.created", asset: "a1", at: AT }, { id: "e2", type: "asset.version.created", asset: "a2", at: AT + 1000 },
      { id: "e3", type: "asset.version.deleted", asset: "a1", at: AT + 2000 }, { id: "e4", type: "webhook.created", asset: null, at: AT + 3000 },
      { id: "x", project: "p2", asset: "a1", at: AT },
    ]);
    const { list } = await client();
    expect(ids(await list({ type: "asset.created" }))).toEqual(["e1"]);
    expect(ids(await list({ type: "asset.version.*" }))).toEqual(["e3", "e2"]);
    expect(ids(await list({ type: "*" }))).toEqual(["e4", "e3", "e2", "e1"]);
    expect(ids(await list({ assetId: "a1" }))).toEqual(["e3", "e1"]);
    expect(ids(await list({ assetId: "a1", type: "asset.version.*" }))).toEqual(["e3"]);
    expect(ids(await list({ after: "2026-05-01T00:00:01Z", before: "2026-05-01T09:00:03+09:00" }))).toEqual(["e3", "e2"]);
  });

  test("pages back through everything once, 50 at a time unless asked otherwise", async () => {
    await insertEvents(db, Array.from({ length: 120 }, (_, i) => ({ id: `e${i}`, at: AT })));
    const { list } = await client();
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await list(cursor ? { cursor } : {});
      seen.push(...ids(page));
      sizes.push(page.events.length);
      cursor = page.cursor;
    } while (cursor);
    expect(sizes).toEqual([50, 50, 20]);
    expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => `e${119 - i}`));
    expect((await list({ limit: "120" })).cursor).toBeUndefined();
  });

  test.each<Record<string, string>>([
    { limit: "0" }, { limit: "201" }, { limit: "-1" }, { limit: "ten" }, { limit: "1.5" }, { after: "yesterday" }, { before: "1767225600000" },
    { order: "up" }, { type: "nope.*" }, { type: "asset.%" }, { cursor: "" },
    { cursor: btoa("desc:-1") }, { cursor: btoa("desc:1 OR 1=1") }, { cursor: btoa("desc:9999999999999999") }, { cursor: encodeEventCursor("asc", 3) },
    { cursor: encodeEventCursor("desc", 3), order: "asc" },
  ])("%j is a 400", async (query) => {
    expect((await (await client()).get(query)).status).toBe(400);
  });

  test.each([
    ["type", "asset.access.changed", "Unknown event type"],
    ["type", "asset.access.*", "Unknown event type"],
    ["type", "asset.active_version.changed", "Unknown event type"],
    ["type", "asset.active_version.*", "Unknown event type"],
    ["type", "asset", "Unknown event type"],
    ["cursor", "latest", "cursor=latest needs order=asc"],
    ["cursor", "x", "Invalid cursor"],
  ])("reports the invalid field for %s=%s", async (field, value, detail) => {
    const res = await (await client()).get({ [field]: value });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "invalid_request", detail, errors: [{ field, code: "invalid_value", detail }],
    });
  });

  test("a follower ahead of a restored log must start again", async () => {
    const res = await (await client()).get({ cursor: encodeEventCursor("asc", 1), order: "asc" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(withDetail("The cursor is ahead of the log, which was restored to an earlier state. Start again without it", 400, "cursor_ahead"));
  });

  test("a cursor taken from another project, or made up, shows only the project of the route", async () => {
    await insertEvents(db, [{ id: "mine-1", at: AT }, { id: "theirs-1", project: "p2", at: AT }, { id: "theirs-2", project: "p2", at: AT }, { id: "mine-2", at: AT }]);
    const { cursor } = await (await client("u2")).list({ limit: "1" }, "p2");
    const { list } = await client();
    expect(ids(await list({ cursor: cursor! }))).toEqual(["mine-1"]);
    expect(ids(await list({ cursor: encodeEventCursor("desc", 1_000_000) }))).toEqual(["mine-2", "mine-1"]);
  });
});

describe("following", () => {
  test("from the start: every event once, in commit order, and always a cursor", async () => {
    const { list } = await client();
    const empty = await list({ order: "asc" });
    expect(empty).toEqual({ events: [], cursor: expect.any(String) });
    await insertEvents(db, [{ id: "e1", at: AT + 5 }, { id: "e2-late-clock", at: AT }, { id: "e3", at: AT + 9 }]);
    const first = await list({ order: "asc", limit: "2", cursor: empty.cursor! });
    expect(ids(first)).toEqual(["e1", "e2-late-clock"]);
    const second = await list({ order: "asc", limit: "2", cursor: first.cursor! });
    expect(ids(second)).toEqual(["e3"]);
    expect(await list({ order: "asc", cursor: second.cursor! })).toEqual({ events: [], cursor: second.cursor });
  });

  test("from now: nothing old, everything after", async () => {
    await insertEvents(db, [{ id: "old", at: AT }]);
    const { list } = await client();
    const now = await list({ order: "asc", cursor: "latest" });
    expect(now).toEqual({ events: [], cursor: expect.any(String) });
    await insertEvents(db, [{ id: "new", at: AT }]);
    expect(ids(await list({ order: "asc", cursor: now.cursor! }))).toEqual(["new"]);
  });

  test("a filter that matches nothing still moves the cursor on, and it never moves back", async () => {
    const { list } = await client();
    await insertEvents(db, [{ id: "e1", at: AT }, { id: "e2", at: AT }]);
    const page = await list({ order: "asc", type: "webhook.*" });
    expect(page).toEqual({ events: [], cursor: encodeEventCursor("asc", 2) });
    await db.execute("DELETE FROM events");
    expect((await list({ order: "asc", cursor: page.cursor! })).cursor).toBe(page.cursor);
    await insertEvents(db, [{ id: "w", type: "webhook.created", asset: null, at: AT }]);
    expect(ids(await list({ order: "asc", type: "webhook.*", cursor: page.cursor! }))).toEqual(["w"]);
  });
});

describe("the internal erasure route", () => {
  const SECRET = "the-secret-of-the-erasure-route-0";
  const post = (body: unknown, token: string | null = SECRET, erasureSecret: string | null = SECRET) => {
    const app = new Hono<AppEnv>();
    registerInternalEventRoutes(app, () => ({ erasure: new SqlEventErasure(db), erasureSecret }));
    const headers = { "Content-Type": "application/json", ...(token !== null && { Authorization: `Bearer ${token}` }) };
    return app.request("/erasures", { method: "POST", headers, body: JSON.stringify(body) });
  };

  test("needs its secret, looks at nothing before it, and lets nobody in without one", async () => {
    await insertEvents(db, [{ id: "e1", at: AT }]);
    for (const body of [{ projectId: "p1" }, { nonsense: 1 }]) {
      for (const token of [null, "", "wrong", `${SECRET}x`]) expect((await post(body, token)).status, `${token}`).toBe(401);
      for (const token of [null, SECRET, "null", ""]) expect((await post(body, token, null)).status, `${token}`).toBe(503);
    }
    expect(await liveIds(db)).toEqual(["e1"]);
  });

  test("the secret has 32 characters or more and is not the internal API's", () => {
    const other = "the-secret-of-the-internal-api-00";
    for (const value of [SECRET, `${SECRET}\n`]) expect(parseErasureSecret({ EVENT_ERASURE_SECRET: value })).toBe(SECRET);
    expect(parseErasureSecret({ EVENT_ERASURE_SECRET: SECRET, INTERNAL_API_SECRET: other })).toBe(SECRET);
    for (const env of [{}, { INTERNAL_API_SECRET: other }, { EVENT_ERASURE_SECRET: "" }, { EVENT_ERASURE_SECRET: "x".repeat(31) },
      { EVENT_ERASURE_SECRET: other, INTERNAL_API_SECRET: other }, { EVENT_ERASURE_SECRET: other, INTERNAL_API_SECRET: ` ${other}\n` },
      { EVENT_ERASURE_SECRET: `${other}\n`, INTERNAL_API_SECRET: other }, { EVENT_ERASURE_SECRET: null as never }]) expect(parseErasureSecret(env), JSON.stringify(env)).toBeNull();
  });

  test("erases in SQL when there is no warehouse", async () => {
    await insertEvents(db, [{ id: "e1", at: AT }, { id: "e2", project: "p2", at: AT }]);
    const res = await post({ projectId: "p1" });
    expect([res.status, await res.json()]).toEqual([200, { changed: 1, complete: true }]);
    expect(await liveIds(db)).toEqual(["e2"]);
  });

  test("409 once an exporter works on the database, and nothing changes", async () => {
    await insertEvents(db, [{ id: "e1", at: AT }]);
    await new SqlEventRetention(db).lock("t", 1, 2);
    await new SqlEventRetention(db).unlock("t");
    expect((await post({ projectId: "p1" })).status).toBe(409);
    expect(await liveIds(db)).toEqual(["e1"]);
  });

  test.each([{}, { userId: "" }, { projectId: "" }, { userId: "u", projectId: "p" }, { projectId: ["p1"] }, null])("%j is a 400", async (body) => {
    expect((await post(body)).status).toBe(400);
  });
});
