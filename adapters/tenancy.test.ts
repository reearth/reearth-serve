import { afterEach, expect, test, vi } from "vitest";
import { authorizeWorkspace } from "../core/auth/access";
import { BearerCredential } from "../core/auth/types";
import type { SqlClient } from "../core/sql/port";
import { accessToken, bearer, keyFor, onApi } from "./memory/gcs-fixture";
import { s3Fixture } from "./memory/s3-fixture";
import { siteFixture, MemoryProjectStore } from "./memory/site-fixture";
import { MemoryKeyValue } from "./memory/memory-kv";
import { buildTenancy, parseTenancyConfig, serviceAuthorizer } from "./tenancy";

afterEach(() => vi.unstubAllGlobals());

test("a deployment that changes its issuer or directory looks every user up again", async () => {
  let users = 0;
  vi.stubGlobal("fetch", async () => Response.json({ id: `user-${++users}` }));
  const kv = new MemoryKeyValue();
  const idUnder = async (issuer: string, directory: string) => {
    const config = parseTenancyConfig({ OIDC_ISSUER_URL: issuer, OIDC_AUDIENCE: "serve", EXTERNAL_DIRECTORY_URL: directory });
    const { user } = await buildTenancy(config, { kv, sql: {} as SqlClient })
      .enter({ kind: "user", sub: "idp|alice", credential: new BearerCredential("t") });
    return user?.id;
  };
  expect(await idUnder("https://idp-1.test/", "https://dir-1.test")).toBe("user-1");
  expect(await idUnder("https://idp-1.test/", "https://dir-1.test")).toBe("user-1");
  expect(await idUnder("https://idp-2.test/", "https://dir-1.test")).toBe("user-2");
  expect(await idUnder("https://idp-1.test/", "https://dir-2.test")).toBe("user-3");
});

const directory = { OIDC_ISSUER_URL: "https://idp.test/", OIDC_AUDIENCE: "serve", EXTERNAL_DIRECTORY_URL: "https://dir.test" };

test.each([
  { admitted: "ws1", visible: ["ws1"] },
  { admitted: undefined, visible: ["ws1", "ws2"] },
])("the directory is asked for permission only in $visible", async ({ admitted, visible }) => {
  const ids = ["ws1", "ws2"];
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/users/me")) return Response.json({ id: "me" });
    if (url.includes("/workspaces?")) return Response.json(ids.map((id) => ({ id, name: id, alias: id, members: [{ user_id: "me", role: "owner" }] })));
    asked.push(JSON.parse(String(init.body)).workspace_alias);
    return Response.json({ allowed: true });
  });
  const config = parseTenancyConfig({ ...directory, ADMITTED_WORKSPACES: admitted });
  const tenancy = buildTenancy(config, { kv: new MemoryKeyValue(), sql: {} as SqlClient });
  const { scope, user } = await tenancy.enter({ kind: "user", sub: "caller", credential: new BearerCredential("t") });
  expect((await scope.workspaces.findMany(ids)).map((w) => w.id)).toEqual(visible);
  expect((await scope.members.listForCaller()).map((m) => m.workspaceId)).toEqual(visible);
  const ctx = { ...scope, user, projects: new MemoryProjectStore(), sessionId: null };
  for (const id of ids) {
    expect((await scope.workspaces.find(id))?.id).toBe(visible.includes(id) ? id : undefined);
    expect((await scope.members.list(id, { limit: 200 })).members).toHaveLength(visible.includes(id) ? 1 : 0);
    const decision = await authorizeWorkspace(ctx, id, "read");
    expect(decision.ok).toBe(visible.includes(id));
  }
  expect(asked).toEqual(visible);
});

test("GCS and S3 keys stop working when their workspace leaves the list", async () => {
  const f = await s3Fixture();
  const key = await keyFor(f);
  const headers = bearer(await accessToken(f, key));
  for (const ADMITTED_WORKSPACES of ["ws1", "ws2"]) {
    f.deps.serviceAuthorizer = serviceAuthorizer(parseTenancyConfig({ ...directory, ADMITTED_WORKSPACES }));
    const status = ADMITTED_WORKSPACES === "ws1" ? 200 : 403;
    const gcs = await onApi(f, "/storage/v1/b/media/o", { headers });
    const s3 = await f.send("GET", "/media?list-type=2");
    expect([gcs.status, s3.status]).toEqual([status, status]);
  }
  const fresh = bearer(await accessToken(f, key));
  expect((await onApi(f, "/storage/v1/b/media/o", { headers: fresh })).status).toBe(403);
});

test("a directory returns its complete member snapshot once", async () => {
  const members = Array.from({ length: 205 }, (_, i) => ({ user_id: String(i), role: "reader" }));
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/users/me")) return Response.json({ id: "0" });
    if (url.includes("/workspaces?")) return Response.json([{ id: "w", name: "W", alias: "w", members }]);
    return Response.json({ allowed: true });
  });
  const tenancy = buildTenancy(parseTenancyConfig(directory), { kv: new MemoryKeyValue(), sql: {} as SqlClient });
  const { app, auth } = await siteFixture({ deps: { tenancy } });
  const path = "/api/v1/workspaces/w/members?limit=1";
  const get = (suffix: string) => app.request(path + suffix, { headers: auth });
  const res = await get("");
  expect(res.status).toBe(200);
  const first = await res.json() as { members: { userId: string }[] };
  expect(first.members.map(m => m.userId)).toEqual(members.map(m => m.user_id));
  expect(first).not.toHaveProperty("cursor");
  expect(await (await get("&cursor=" + btoa("1:a"))).json()).toEqual({ members: [] });
});
