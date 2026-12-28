import { beforeAll, describe, expect, test } from "vitest";
import { z } from "zod";
import { createSqliteClient } from "../adapters/memory/sqlite-node";
import { buildNodeRuntime } from "../runtime/node/deps";
import { createApp } from "./app";
import { expectProblem } from "./errors.testing";

const db = createSqliteClient();
const { deps } = buildNodeRuntime({
  BASE_URL: "http://localhost",
  WEBHOOK_SECRET_KEYS: JSON.stringify({ active: "k", keys: { k: Buffer.alloc(32, 9).toString("base64") } }),
}, db);

function asUser(id: string) {
  return createApp({
    ...deps,
    tenancy: { enter: async () => ({ ...await deps.tenancy.enter(null, { readAhead: false }), user: { id, sub: id } }) },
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
    for (const cursor of ["", "!", previous + " ", btoa("1:"), btoa("1"), btoa("1.5:id"), btoa("-1:id"),
      btoa("01:id"), btoa("1:id").replace(/=+$/, ""), btoa("9007199254740992:id"), btoa("1:" + "a".repeat(200))]) {
      await expectProblem(await get(String(new URLSearchParams({ cursor }))), 400, "invalid_request", "cursor");
    }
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
