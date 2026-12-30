import { beforeAll, describe, expect, test } from "vitest";
import { z } from "zod";
import { createSqliteClient, DOMAIN_MIGRATIONS, NODE_MIGRATIONS } from "../adapters/memory/sqlite-node";
import { buildNodeRuntime } from "../runtime/node/deps";
import { createApp } from "./app";
import { BearerCredential } from "./auth/types";
import { expectProblem } from "./errors.testing";
import { LEFT_OUT_PERIOD_MS } from "./webhook/model";

const db = createSqliteClient(":memory:", [DOMAIN_MIGRATIONS, NODE_MIGRATIONS]);
const { deps } = buildNodeRuntime({
  BASE_URL: "http://localhost",
  WEBHOOK_SECRET_KEYS: JSON.stringify({ active: "k", keys: { k: Buffer.alloc(32, 9).toString("base64") } }),
}, db);

function asUser(id: string) {
  return createApp({
    ...deps,
    tenancy: { enter: () => deps.tenancy.enter({ kind: "user", sub: id, credential: new BearerCredential("fixture") }) },
  });
}

const app = asUser("u");

beforeAll(async () => {
  await db.execute("INSERT INTO projects (id, name, owner_id, created_at, updated_at) VALUES ('p', 'P', 'u', 1, 1)");
  await db.execute(`INSERT INTO webhook_endpoints (id, project_id, url, events, secret, created_at, updated_at)
    VALUES ('w', 'p', 'https://example.test', '[]', 'fixture', 1, 1)`);
  for (const insert of [
    "assets(id, filename, content_type, size, created_at, expires_at, project_id) SELECT id, 'f', 'text/plain', 1, t, 0, 'p'",
    "jobs(id, asset_id, type, status, created_at, updated_at, project_id) SELECT id, 'i001', 'extract', 'completed', t, t, 'p'",
    "asset_versions(id, asset_id, version, filename, content_type, size, created_at) SELECT id, 'i001', n, 'f', 'text/plain', 1, t",
    `webhook_deliveries(id, endpoint_id, project_id, event_id, event_type, kind, state, next_attempt_at, created_at, updated_at)
      SELECT id, 'w', 'p', id, 'asset.created', 'test', 'pending', t, t, t`,
  ]) {
    await db.execute(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 250),
      data AS (SELECT n, printf('i%03d', n) id, 1000 + n / 13 t FROM seq) INSERT INTO ${insert} FROM data`);
  }
});

describe("pages with tied creation times", () => {
  const scoped = asUser("scoped");
  const member = asUser("member");
  const session = createApp(deps);
  const sessionId = "0123456789abcdef";

  beforeAll(async () => {
    const now = Date.now();
    await deps.sessions.save({ id: sessionId, createdAt: now, expiresAt: now + 3_600_000 }, 3600);
    await db.execute("INSERT INTO workspaces (id, name, created_at, updated_at) VALUES ('ws', 'WS', 1, 1)");
    await db.execute(`INSERT INTO members (workspace_id, user_id, role, created_at, updated_at)
      VALUES ('ws', 'scoped', 'viewer', 1, 1), ('ws', 'member', 'viewer', 1, 1)`);
    await db.execute(`INSERT INTO projects (id, name, owner_id, workspace_id, created_at, updated_at)
      VALUES ('q', 'Q', 'owner', 'ws', 1, 1), ('outside', 'Other', 'scoped', NULL, 1, 1)`);
    await db.execute(`INSERT INTO assets (id, filename, content_type, size, created_at, expires_at, project_id, session_id)
      VALUES ('q:1', 'f', 'text/plain', 1, 1, 0, 'q', NULL), ('q:2', 'f', 'text/plain', 1, 1, 0, 'q', NULL),
             ('s:1', 'f', 'text/plain', 1, 1, 0, NULL, ?1), ('s:2', 'f', 'text/plain', 1, 1, 0, NULL, ?1),
             ('other', 'f', 'text/plain', 1, 2, 0, 'outside', NULL)`, [sessionId]);
    await db.execute(`INSERT INTO jobs (id, asset_id, type, status, created_at, updated_at, project_id, session_id)
      SELECT id, id, 'extract', 'completed', created_at, created_at, project_id, session_id FROM assets
      WHERE project_id IN ('q', 'outside') OR session_id = ?1`, [sessionId]);
    await db.execute("UPDATE webhook_deliveries SET state = 'succeeded' WHERE id IN ('i003', 'i005')");
  });

  test.each([
    ...["assets", "jobs"].flatMap((name) => [
      { name, scope: "project", api: scoped, filter: "projectId=q", first: "q:2", last: "q:1" },
      { name, scope: "workspace", api: scoped, filter: "workspaceId=ws", first: "q:2", last: "q:1" },
      { name, scope: "member", api: member, filter: "", first: "q:2", last: "q:1" },
      { name, scope: "session", api: session, filter: "", first: "s:2", last: "s:1" },
    ]),
    { name: "deliveries", scope: "status", api: app, filter: "status=succeeded", first: "i005", last: "i003" },
  ])("$name by $scope", async ({ name, scope, api, filter, first, last }) => {
    const headers = scope === "session" ? { "X-Session-Id": sessionId } : undefined;
    const path = name === "deliveries" ? "projects/p/webhooks/w/deliveries" : name;
    const params = new URLSearchParams(filter);
    params.set("limit", "1");
    const get = () => api.request(`/api/v1/${path}?${params}`, { headers });
    const start = await get();
    expect(start.status).toBe(200);
    const body = await start.json();
    expect(body).toMatchObject({ [name]: [{ id: first }] });
    const { cursor } = z.object({ cursor: z.string() }).parse(body);
    params.set("cursor", cursor);
    const end = await get();
    expect(end.status).toBe(200);
    const page = await end.json();
    expect(page).toMatchObject({ [name]: [{ id: last }] });
    expect(page).not.toHaveProperty("cursor");
  });
});

describe.each([
  ["assets", "assets", "MTAxMTppMTUx"],
  ["versions", "assets/i001/versions", "MTUxOmkxNTE="],
  ["jobs", "jobs", "MTAxMTppMTUx"],
  ["deliveries", "projects/p/webhooks/w/deliveries", "MTAxMTppMTUx"],
])("%s", (name, path, previous) => {
  const get = (query: string) => app.request(`/api/v1/${path}?${query}`);

  test.each([
    ["text", "abc"], ["negative numbers", "-5"], ["zero", "0"], ["fractions", "1.9"],
    ["empty values", ""], ["leading zeros", "05"], ["larger values", "101"], ["repeated values", "1&limit=2"],
  ])("limit refuses %s", async (_, value) => {
    const body = await expectProblem(await get("limit=" + value), 400, "invalid_request", "limit");
    expect(body).toMatchObject({ errors: [{ detail: "Use an integer from 1 to 100." }] });
  });

  test("cursor accepts only a complete page position", async () => {
    for (const cursor of ["", "!", previous + " ", btoa("1:\xff"), btoa("\xef\xbb\xbf1:id"), btoa("1"), btoa("1.5:id"), btoa("-1:id"), btoa("+1:id"),
      btoa("01:id"), btoa("1:id").replace(/=+$/, ""), btoa("9007199254740992:id")]) {
      await expectProblem(await get(String(new URLSearchParams({ cursor }))), 400, "invalid_request", "cursor");
    }
  });

  test("cursor requires canonical padding bits", async () => {
    const canonical = btoa("1:id");
    const cursor = "MTppZB==";
    expect(atob(cursor)).toBe(atob(canonical));
    expect(cursor).toHaveLength(canonical.length);
    expect((await get("cursor=" + encodeURIComponent(canonical))).status).toBe(200);
    await expectProblem(await get("cursor=" + encodeURIComponent(cursor)), 400, "invalid_request", "cursor");
  });

  test("cursor accepts up to 2048 characters", async () => {
    const atLimit = btoa("1:" + "a".repeat(1534));
    const overLimit = btoa("1:" + "a".repeat(1535));
    expect(atLimit).toHaveLength(2048);
    expect((await get("cursor=" + encodeURIComponent(atLimit))).status).toBe(200);
    await expectProblem(await get("cursor=" + encodeURIComponent(overLimit)), 400, "invalid_request", "cursor");
  });

  test("a cursor can mark the start of the numbering", async () => {
    const res = await get("cursor=" + encodeURIComponent(btoa("0:id")));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ [name]: [] });
  });

  test("a saved cursor resumes the list and the last page omits it", async () => {
    const page = z.object({ cursor: z.string().optional() }).catchall(z.array(z.object({ id: z.string() })));
    const ids: string[] = [];
    const query = new URLSearchParams({ limit: "100" });
    for (const count of [100, 20, 100, 30]) {
      const res = await get(query.toString());
      expect(res.status).toBe(200);
      const body = page.parse(await res.json());
      expect(body[name]).toHaveLength(count);
      ids.push(...body[name].map(({ id }) => id));
      if (ids.length === 100) {
        expect(body.cursor).toBe(previous);
        query.delete("limit");
      } else {
        query.set("limit", "100");
      }
      if (ids.length === 250) expect(body).not.toHaveProperty("cursor");
      if (body.cursor) query.set("cursor", body.cursor);
    }
    expect(ids).toEqual(Array.from({ length: 250 }, (_, i) => "i" + String(250 - i).padStart(3, "0")));
  });
});

test("delivery cursors resume after a left-out delivery and a long ID", async () => {
  const endpoint = "wh_" + "a".repeat(32);
  const now = 1_780_000_000_000;
  const longId = "b".repeat(200);
  const id = `whd_left_out_${endpoint}_${Math.floor(now / LEFT_OUT_PERIOD_MS)}`;
  await db.execute(`INSERT INTO webhook_endpoints (id, project_id, url, events, secret, created_at, updated_at)
    VALUES (?1, 'p', 'https://example.test', '[]', 'fixture', 1, 1)`, [endpoint]);
  await db.execute(`INSERT INTO webhook_deliveries
    (id, endpoint_id, project_id, event_id, event_type, kind, state, next_attempt_at, error, left_out, created_at, updated_at)
    VALUES (?1, ?2, 'p', 'e3', 'asset.created', 'event', 'dead', ?3, 'project_limit', 1, ?3, ?3),
           (?4, ?2, 'p', 'e2', 'asset.created', 'event', 'succeeded', 2, NULL, 0, 2, 2),
           ('older', ?2, 'p', 'e1', 'asset.created', 'event', 'succeeded', 1, NULL, 0, 1, 1)`, [id, endpoint, now, longId]);

  const path = `/api/v1/projects/p/webhooks/${endpoint}/deliveries?limit=1`;
  const page = z.object({ deliveries: z.array(z.object({ id: z.string() })), cursor: z.string() });
  const first = page.parse(await (await app.request(path)).json());
  expect(first.deliveries).toEqual([{ id }]);
  expect(first.cursor).toHaveLength(92);
  const second = page.parse(await (await app.request(path + "&cursor=" + encodeURIComponent(first.cursor))).json());
  expect(second.deliveries).toEqual([{ id: longId }]);
  const last = await app.request(path + "&cursor=" + encodeURIComponent(second.cursor));
  expect(last.status).toBe(200);
  expect(await last.json()).toMatchObject({ deliveries: [{ id: "older" }] });
});

test("a query error treats hidden and absent resources alike", async () => {
  const other = asUser("other");
  for (const [hidden, missing, status] of [
    ["assets?projectId=p&", "assets?projectId=missing&", 400],
    ["jobs?projectId=p&", "jobs?projectId=missing&", 400],
    ["assets/i001/versions?", "assets/missing/versions?", 400],
    ["projects/p/webhooks/w/deliveries?", "projects/missing/webhooks/w/deliveries?", 404],
  ] as const) {
    const get = (path: string) => other.request("/api/v1/" + path + "limit=0");
    const a = await get(hidden);
    const b = await get(missing);
    expect([a.status, b.status]).toEqual([status, status]);
    expect(await a.text()).toBe(await b.text());
  }
});

describe("project pages", () => {
  const creator = asUser("creator");
  const path = "/api/v1/projects";
  const page = z.object({ projects: z.array(z.object({ id: z.string() })), cursor: z.string().optional() });
  const id = (n: number) => "project-" + String(n).padStart(3, "0");

  beforeAll(async () => {
    // Give the planner a choice so that an index cannot supply a missing tie-breaker by accident.
    await db.execute("CREATE INDEX by_workspace_time ON projects(workspace_id, created_at DESC)");
    await db.execute("CREATE INDEX by_owner_time ON projects(owner_id, created_at DESC)");
    await db.execute("INSERT INTO workspaces (id, name, created_at, updated_at) VALUES ('one', 'One', 1, 1), ('two', 'Two', 1, 1)");
    await db.execute(`INSERT INTO members (workspace_id, user_id, role, created_at, updated_at)
      VALUES ('one', 'creator', 'owner', 1, 1), ('two', 'other', 'owner', 1, 1), ('one', 'other', 'viewer', 1, 1)`);
    await db.execute(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 205)
      INSERT INTO projects (id, name, owner_id, workspace_id, created_at, updated_at)
      SELECT printf('project-%03d',n), 'P', 'creator', 'one', 1, 1 FROM seq`);
    await db.execute(`INSERT INTO projects (id, name, owner_id, workspace_id, created_at, updated_at)
      VALUES ('hidden', 'H', 'creator', 'two', 1, 1), ('mine', 'T', 'other', 'two', 1, 1)`);
  });

  test.each(["", "workspaceId=one"])("a page of 200 projects continues through tied creation times (%s)", async (scope) => {
    const params = new URLSearchParams(scope);
    const get = async () => page.parse(await (await creator.request(path + "?" + params)).json());
    const first = await get();
    expect(first.projects).toHaveLength(200);
    expect(first.cursor).toBe(btoa("1:" + id(6)));
    params.set("cursor", z.string().parse(first.cursor));
    const last = await get();
    expect(last.cursor).toBeUndefined();
    expect([...first.projects, ...last.projects].map(p => p.id)).toEqual(Array.from({ length: 205 }, (_, i) => id(205 - i)));
  });

  test.each([1, 7, 200])("each project appears once, newest first, at limit %i", async (limit) => {
    const ownerId = "owner-" + limit;
    const api = asUser(ownerId);
    const workspaceId = "ws-" + limit;
    const { admin } = (await deps.tenancy.enter(null)).scope;
    await admin!.workspaces.create({ id: workspaceId, name: "W", createdAt: 0, updatedAt: 0 }, ownerId);
    const rows = Array.from({ length: 250 }, (_, i) => ({ id: ownerId + "-" + id(i), createdAt: i % 13 }));
    for (const row of rows) await deps.projects.save({ ...row, name: "P", ownerId, workspaceId, updatedAt: 0 });
    const expected = rows.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).map(p => p.id);
    for (const scope of ["", "workspaceId=" + workspaceId]) {
      const params = new URLSearchParams(scope);
      params.set("limit", String(limit));
      for (let i = 0; i < rows.length; i += limit) {
        const res = await api.request(path + "?" + params);
        expect(res.status).toBe(200);
        const body = page.parse(await res.json());
        expect(body.projects.map(p => p.id)).toEqual(expected.slice(i, i + limit));
        if (i + limit < rows.length) params.set("cursor", z.string().parse(body.cursor));
        else expect(body.cursor).toBeUndefined();
      }
    }
  });

  test("the caller and current membership determine each page", async () => {
    const other = asUser("other");
    const first = page.parse(await (await creator.request(path + "?workspaceId=one&limit=1")).json());
    const cursor = new URLSearchParams({ cursor: z.string().parse(first.cursor) });
    const assets = await (await app.request("/api/v1/assets?limit=1")).json();
    const fromAssets = z.object({ cursor: z.string() }).parse(assets);
    for (const position of [cursor, new URLSearchParams({ cursor: btoa("2:x") }), new URLSearchParams(fromAssets)]) {
      expect(page.parse(await (await other.request(path + "?" + position)).json()).projects).toEqual([{ id: "mine" }]);
      const two = await other.request(path + "?workspaceId=two&" + position);
      expect(page.parse(await two.json()).projects).toEqual([{ id: "mine" }, { id: "hidden" }]);
    }
    const second = () => creator.request(path + "?workspaceId=one&" + cursor);
    expect((await second()).status).toBe(200);
    const owned = () => creator.request(path + "?" + cursor);
    expect(page.parse(await (await owned()).json()).projects).toHaveLength(200);
    await db.execute("DELETE FROM members WHERE workspace_id = 'one' AND user_id = 'creator'");
    expect(await (await owned()).json()).toEqual({ projects: [] });
    expect((await second()).status).toBe(404);
    await db.execute("INSERT INTO members (workspace_id, user_id, role, created_at, updated_at) VALUES ('one', 'creator', 'owner', 1, 1)");
    for (const suffix of ["", "&" + cursor, "&cursor=!"]) {
      const get = (ws: string) => creator.request(path + "?workspaceId=" + ws + suffix);
      const hidden = await get("two");
      expect(hidden.status).toBe(suffix === "&cursor=!" ? 400 : 404);
      const missing = await get("missing");
      expect(missing.status).toBe(hidden.status);
      expect(await missing.text()).toBe(await hidden.text());
    }
    const anonymous = createApp(deps);
    expect((await anonymous.request(path + "?" + cursor)).status).toBe(401);
    expect((await anonymous.request(path + "?cursor=!")).status).toBe(400);
  });

  test.each(["limit=0", "limit=201", "limit=", "limit=text", "cursor=!"])("rejects %s", async (query) => {
    const problem = await expectProblem(await creator.request(path + "?" + query), 400, "invalid_request", query.split("=")[0]);
    expect(problem).toMatchObject({ errors: [{ detail: query.startsWith("limit")
      ? "Use an integer from 1 to 200." : "Use the cursor from the previous page." }] });
  });
});
