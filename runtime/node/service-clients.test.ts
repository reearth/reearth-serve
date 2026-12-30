import { withDetail } from "../../core/errors.testing";
import { SignJWT, type JWTVerifyGetKey } from "jose";
import { afterEach, describe, expect, test, vi } from "vitest";
import { admitOnly } from "../../core/tenancy/admitted";
import { createApp } from "../../core/app";
import { BearerCredential, type ServiceClient } from "../../core/auth/types";
import { buildNodeRuntime } from "./deps";

const ISSUER = "https://issuer.example.test/";
const ORIGIN = "https://serve.example.test";
const TOKEN_SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const CLIENT_ID = "svc-a";
const SUBJECT = "svc-a@clients";
const tokenOf = (claims: { sub: string; azp?: string }) =>
  new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setAudience("serve").setExpirationTime("1h").sign(TOKEN_SECRET);

afterEach(() => vi.unstubAllGlobals());

const SECRET_KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 9).toString("base64") } });
const MODES = {
  local: {},
  cerbos: { CERBOS_ENDPOINT: "http://pdp.example.test" },
  external: { EXTERNAL_DIRECTORY_URL: "https://directory.example.test" },
  admitted: { EXTERNAL_DIRECTORY_URL: "https://directory.example.test", ADMITTED_WORKSPACES: "ws1" },
};
type Mode = keyof typeof MODES;

/** What the deployment asked another service. The decision service allows everything, and the directory is down. */
function stubServices() {
  const asked: { url: string; principal?: { id: string; roles: string[] } }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ url, principal: body?.principal });
    if (!url.startsWith(MODES.cerbos.CERBOS_ENDPOINT)) return new Response(null, { status: 500 });
    return Response.json({ results: [{ actions: { [body.resources[0].actions[0]]: "EFFECT_ALLOW" } }] });
  });
  return asked;
}

async function start(mode: Mode, role: ServiceClient["role"], ownerId = `service:${CLIENT_ID}`) {
  const asked = stubServices();
  const entry = { sub: SUBJECT, workspaces: mode === "admitted" ? ["ws1", "ws2"] : ["ws1"], role };
  const { deps } = buildNodeRuntime({
    BASE_URL: ORIGIN, OIDC_ISSUER_URL: ISSUER, OIDC_AUDIENCE: "serve", DELIVERY_TOKEN_KEYS: SECRET_KEYS,
    SERVICE_CLIENTS: JSON.stringify({ [CLIENT_ID]: entry }), ...MODES[mode],
  });
  deps.auth.jwks = (async () => TOKEN_SECRET) as unknown as JWTVerifyGetKey;
  const client: ServiceClient = { id: CLIENT_ID, ...entry };
  const list = (clients: ServiceClient[]) => { deps.auth.serviceClients = new Map(clients.map((c) => [c.id, c])); };

  const row = { createdAt: 0, updatedAt: 0, ownerId };
  await deps.projects.save({ id: "p1", name: "Mine", workspaceId: "ws1", ...row });
  await deps.projects.save({ id: "p2", name: "Other", workspaceId: "ws2", ...row });
  await deps.projects.save({ id: "p3", name: "Nobody's", ...row });
  for (const projectId of ["p1", "p2", "p3"]) {
    const asset = { filename: "a.txt", contentType: "text/plain", size: 1, createdAt: 0, expiresAt: 0, type: "file" as const, status: "ready" as const };
    await deps.metadata.save({ ...asset, id: `asset-${projectId}`, projectId }, 3600);
    await deps.metadata.setProtection(`asset-${projectId}`, { access: "restricted" });
    await deps.storage.put(`assets/asset-${projectId}/a.txt`, new Response("a").body!, "text/plain", 1);
    await deps.jobs.save({ id: `job-${projectId}`, projectId, assetId: `asset-${projectId}`, type: "archive-extraction", status: "completed", createdAt: 0, updatedAt: 0 });
  }

  const program = await tokenOf({ sub: SUBJECT, azp: CLIENT_ID });
  const call = async (method: string, path: string, body?: string | object, headers: Record<string, string> = {}) => {
    const res = await createApp(deps).request(`${ORIGIN}${path}`, {
      method,
      body: typeof body === "string" ? body : body && JSON.stringify(body),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${program}`, ...headers },
    });
    const text = await res.text();
    return { status: res.status, body: res.headers.get("Content-Type")?.includes("json") ? JSON.parse(text) : text };
  };
  const upload = (projectId: string) => call("POST", "/api/v1/assets", "b", { "X-Project-Id": projectId, "X-Filename": "b.txt", "Content-Length": "1" });
  return { deps, asked, call, upload, list, client };
}

const idsOf = (rows: { id: string }[]) => rows.map((row) => row.id);

test("a creator sees only projects, assets and jobs in admitted workspaces", async () => {
  const { deps, call } = await start("local", "viewer", "owner");
  const { admin } = (await deps.tenancy.enter(null)).scope;
  for (const workspaceId of ["ws1", "ws2"]) {
    await admin!.workspaces.create({ id: workspaceId, name: workspaceId, createdAt: 0, updatedAt: 0 }, "owner");
  }
  const headers = { Authorization: `Bearer ${await tokenOf({ sub: "owner" })}` };
  const get = (path: string) => call("GET", `/api/v1/${path}`, undefined, headers);
  await deps.projects.save({ id: "p4", name: "Newest", ownerId: "owner", workspaceId: "ws1", createdAt: 1, updatedAt: 1 });
  for (const limited of [false, true]) {
    if (limited) deps.tenancy = admitOnly(deps.tenancy, new Set(["ws1"]));
    expect((await get("projects/p3")).status).toBe(limited ? 404 : 200);
    expect(idsOf((await get("projects")).body.projects)).toEqual(limited ? ["p4", "p1"] : ["p4", "p3", "p2", "p1"]);
    const first = (await get("projects?limit=1")).body;
    expect(idsOf(first.projects)).toEqual(["p4"]);
    const next = (await get("projects?cursor=" + encodeURIComponent(first.cursor))).body;
    expect(idsOf(next.projects)).toEqual(limited ? ["p1"] : ["p3", "p2", "p1"]);
    expect(next).not.toHaveProperty("cursor");
    for (const [path, prefix] of [["assets", "asset-"], ["jobs", "job-"]]) {
      const { body } = await get(path);
      expect(idsOf(body[path]).sort()).toEqual((limited ? ["p1"] : ["p1", "p2", "p3"]).map((id) => prefix + id));
    }
  }
});

const MODE_NAMES = Object.keys(MODES) as Mode[];

describe.each(MODE_NAMES)("a program with the %s setting", (mode) => {
  test("a viewer reads its workspace's projects and assets, and writes nothing", async () => {
    const { call, upload } = await start(mode, "viewer");
    expect(idsOf((await call("GET", "/api/v1/projects?workspaceId=ws1")).body.projects)).toEqual(["p1"]);
    expect(idsOf((await call("GET", "/api/v1/assets")).body.assets)).toEqual(["asset-p1"]);
    expect(idsOf((await call("GET", "/api/v1/assets?workspaceId=ws1")).body.assets)).toEqual(["asset-p1"]);
    expect(idsOf((await call("GET", "/api/v1/jobs")).body.jobs)).toEqual(["job-p1"]);
    expect((await call("GET", "/files/asset-p1/a.txt"))).toEqual({ status: 200, body: "a" });
    expect((await upload("p1")).status).toBe(404);
    expect((await call("PATCH", "/api/v1/assets/asset-p1", { description: "d" })).status).toBe(404);
    expect((await call("DELETE", "/api/v1/assets/asset-p1")).status).toBe(404);
  });

  test("an editor also writes and deletes assets, but does not delete or administer the project", async () => {
    const { call, upload } = await start(mode, "editor");
    const made = await upload("p1");
    expect(made.status).toBe(201);
    expect((await call("DELETE", `/api/v1/assets/${made.body.asset.id}`)).status).toBe(204);
    expect((await call("DELETE", "/api/v1/projects/p1")).status).toBe(404);
    expect((await call("GET", "/api/v1/projects/p1/events")).status).toBe(403);
    expect((await call("GET", "/api/v1/projects/p1/compat/credentials")).status).toBe(403);
  });

  test("another workspace, and a project that is in none, read as missing", async () => {
    const { call, upload } = await start(mode, "editor");
    for (const id of ["p2", "p3"]) {
      expect((await call("GET", `/api/v1/projects/${id}`)).status, id).toBe(404);
      expect((await upload(id)).status, id).toBe(404);
      expect((await call("GET", `/api/v1/assets/asset-${id}`)).status, id).toBe(404);
      expect((await call("GET", `/files/asset-${id}/a.txt`)).status, id).toBe(404);
    }
    for (const query of ["", "?cursor=" + btoa("1:p")]) {
      expect(await call("GET", "/api/v1/projects" + query)).toEqual({ status: 200, body: { projects: [] } });
    }
    expect((await call("GET", "/api/v1/assets?workspaceId=ws2")).status).toBe(404);
  });

  test("workspaces and their members are neither shown nor changed", async () => {
    const { call, asked } = await start(mode, "editor");
    expect((await call("GET", "/api/v1/workspaces/ws1")).status).toBe(404);
    for (const query of ["", "?cursor=" + btoa("1:a"), "?cursor=!"]) {
      expect((await call("GET", "/api/v1/workspaces/ws1/members" + query)).status).toBe(404);
    }
    expect(asked).toEqual([]);
    const refused = { status: 405, body: withDetail("A service client cannot manage workspaces or members") };
    expect(await call("POST", "/api/v1/workspaces", { name: "W" })).toEqual(refused);
    expect(await call("DELETE", "/api/v1/workspaces/ws1")).toEqual(refused);
    expect(await call("POST", "/api/v1/workspaces/ws1/members", { userId: "u", role: "viewer" })).toEqual(refused);
    expect((await call("POST", "/api/v1/projects", { name: "P" })).status).toBe(400);
    expect((await call("POST", "/api/v1/projects", { name: "P", workspaceId: "ws1" })).status).toBe(403);
  });

  test("only the decision service is asked, and it sees the program by name with its role", async () => {
    const { call, upload, asked } = await start(mode, "editor");
    expect((await call("GET", "/api/v1/me")).status).toBe(200);
    expect((await call("GET", "/api/v1/assets/asset-p1")).status).toBe(200);
    expect((await upload("p1")).status).toBe(201);
    if (mode !== "cerbos") return expect(asked).toEqual([]);
    expect(asked.length).toBeGreaterThan(0);
    for (const { url, principal } of asked) {
      expect(url).toBe("http://pdp.example.test/api/check/resources");
      expect(principal).toEqual({ id: `service:${CLIENT_ID}`, roles: ["editor"] });
    }
  });
});

test("a program sees itself, with no workspace", async () => {
  const { call } = await start("local", "viewer");
  expect(await call("GET", "/api/v1/me")).toEqual({ status: 200, body: { user: { sub: SUBJECT }, workspaces: [] } });
});

test("a program that is taken off the list, or moved to another workspace, has lost its rights at the next request", async () => {
  const { call, upload, list, client } = await start("local", "editor");
  expect((await call("GET", "/api/v1/projects/p1")).status).toBe(200);
  for (const clients of [[], [{ ...client, workspaces: ["ws2"] }]]) {
    list(clients);
    expect((await call("GET", "/api/v1/projects/p1")).status).toBe(404);
    expect((await call("GET", "/files/asset-p1/a.txt")).status).toBe(404);
    expect((await upload("p1")).status).toBe(404);
  }
});

test("off the list, a program's token has what somebody gave its subject as a person, and on the list it has not", async () => {
  const { deps, upload, list, client } = await start("local", "viewer");
  const person = { kind: "user" as const, sub: SUBJECT, credential: new BearerCredential("unused") };
  const { admin } = (await deps.tenancy.enter(person)).scope;
  const row = { createdAt: 0, updatedAt: 0 };
  await admin!.workspaces.create({ id: "ws1", name: "W", ...row }, "owner");
  const owner = { workspaceId: "ws1", userId: "owner", role: "owner" as const, ...row };
  await admin!.members.insert({ ...owner, userId: SUBJECT, role: "editor" }, owner);
  expect((await upload("p1")).status).toBe(404);
  list([]);
  expect((await upload("p1")).status).toBe(201);
  list([client]);
  expect((await upload("p1")).status).toBe(404);
});

test("an event names the program that caused it, under an id no compatibility credential can have", async () => {
  const { deps, upload } = await start("local", "editor");
  const assetId = (await upload("p1")).body.asset.id;
  const events = await deps.eventLog.store.list({ projectId: "p1", assetId, order: "asc", limit: 10 });
  expect(events.length).toBeGreaterThan(0);
  for (const { type, actor } of events) expect(actor, type).toEqual({ type: "service", id: "client:svc-a" });
});

test("a delivery token that a program mints lasts an hour at most", async () => {
  const { call } = await start("local", "viewer");
  const mint = (body: object) => call("POST", "/api/v1/assets/asset-p1/signed-urls", body);
  expect((await mint({})).status).toBe(200);
  expect((await mint({ expiresIn: 3600 })).status).toBe(200);
  expect(await mint({ expiresIn: 3601 })).toMatchObject({
    status: 400, body: { status: 400, code: "invalid_request", errors: [{ field: "expiresIn", detail: "a service client's delivery token lasts at most 3600 seconds" }] },
  });
});
