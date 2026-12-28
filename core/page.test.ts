import { beforeAll, describe, expect, test } from "vitest";
import { createSqliteClient } from "../adapters/memory/sqlite-node";
import { buildNodeRuntime } from "../runtime/node/deps";
import { createApp } from "./app";
import { expectProblem } from "./errors.testing";

const db = createSqliteClient();
const { deps } = buildNodeRuntime({
  BASE_URL: "http://localhost",
  WEBHOOK_SECRET_KEYS: JSON.stringify({ active: "k", keys: { k: Buffer.alloc(32, 9).toString("base64") } }),
}, db);
const app = createApp({
  ...deps,
  tenancy: { enter: async () => ({ ...await deps.tenancy.enter(null, { readAhead: false }), user: { id: "u", sub: "u" } }) },
});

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
      btoa("01:id"), btoa("9007199254740992:id"), btoa("1:" + "a".repeat(200))]) {
      await expectProblem(await get(String(new URLSearchParams({ cursor }))), 400, "invalid_request", "cursor");
    }
  });

  test("a saved cursor resumes the list and the last page omits it", async () => {
    const first = await (await get("limit=100")).json();
    expect(first[name]).toHaveLength(100);
    expect(first.cursor).toBe(previous);
    const next = await (await get("cursor=" + encodeURIComponent(previous))).json();
    expect(next[name]).toHaveLength(20);
    expect(next[name][0].id).toBe("i150");
    const last = await (await get("limit=100&cursor=" + encodeURIComponent(next.cursor))).json();
    expect(last[name]).toHaveLength(100);
    const end = await (await get("limit=100&cursor=" + encodeURIComponent(last.cursor))).json();
    expect(end[name]).toHaveLength(30);
    expect(end).not.toHaveProperty("cursor");
  });
});
