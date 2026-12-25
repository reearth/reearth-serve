import { SignJWT, type JWTVerifyGetKey } from "jose";
import { expect, test, vi } from "vitest";
import { insertEvents } from "../../adapters/memory/event-fixture";
import { createApp } from "../../core/app";
import { runCron } from "./cron";
import { buildNodeRuntime } from "./deps";

const ISSUER = "https://issuer.example.test/";
const TOKEN_SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 9).toString("base64") } });
const INTERNAL = "the-secret-of-the-internal-api-00";
const ERASURE = "the-secret-of-the-erasure-route-0";
const token = (sub: string, secret = TOKEN_SECRET) =>
  new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject(sub).setExpirationTime("1h").sign(secret);

function start(env: Record<string, string> = {}) {
  const runtime = buildNodeRuntime({ BASE_URL: "https://serve.example.test", OIDC_ISSUER_URL: ISSUER, INTERNAL_API_SECRET: INTERNAL, EVENT_ERASURE_SECRET: ERASURE, ...env });
  runtime.deps.auth = { issuer: ISSUER, jwks: (async () => TOKEN_SECRET) as unknown as JWTVerifyGetKey };
  if (runtime.deps.webhooks) runtime.deps.webhooks.transport = { checkAddress: async () => null, send: async () => ({ status: 204, retryAfter: null }) };
  const call = async (bearer: string | null, method: string, path: string, body?: unknown) => {
    const res = await createApp(runtime.deps).request(`https://serve.example.test${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...(bearer && { Authorization: `Bearer ${bearer}` }) },
    });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null };
  };
  const project = async (owner: string) => {
    const { workspace } = (await call(await token(owner), "POST", "/api/v1/workspaces", { name: "W" })).body;
    return (await call(await token(owner), "POST", "/api/v1/projects", { name: "P", workspaceId: workspace.id })).body.project.id as string;
  };
  return { runtime, call, project };
}

test("nobody but an admin of the project reads its events, and no refusal says more than the last", async () => {
  const { call, project } = start();
  const mine = await project("owner");
  const path = `/api/v1/projects/${mine}/events`;
  expect((await call(await token("owner"), "GET", path)).status).toBe(200);
  expect((await call(null, "GET", path)).status).toBe(401);
  expect((await call(INTERNAL, "GET", path)).status).toBe(401);
  expect((await call(await token("owner", new TextEncoder().encode("another-secret-that-is-long-enough")), "GET", path)).status).toBe(401);
  const stranger = await call(await token("stranger"), "GET", path);
  const absent = await call(await token("stranger"), "GET", "/api/v1/projects/0000000000000000/events");
  expect([stranger.status, stranger.text]).toEqual([absent.status, absent.text]);
  // A cursor and a type that are wrong are not looked at before the project is.
  expect((await call(await token("stranger"), "GET", `${path}?cursor=%21&type=nope`)).text).toBe(absent.text);
});

test("the erasure route takes its own secret only, and that secret opens nothing else", async () => {
  const { call } = start();
  for (const bearer of [null, "wrong", INTERNAL, await token("owner")]) {
    for (const body of [{ userId: "u" }, { nonsense: 1 }]) {
      expect((await call(bearer, "POST", "/api/internal/events/erasures", body)).status).toBe(401);
    }
  }
  expect((await call(ERASURE, "POST", "/api/internal/events/erasures", { userId: "u", projectId: "p" })).status).toBe(400);
  expect((await call(ERASURE, "GET", "/api/internal/assets/none/exists")).status).toBe(401);
  expect((await call(INTERNAL, "GET", "/api/internal/assets/none/exists")).status).toBe(404);
});

test("without a secret of its own the erasure route is closed, also to the internal secret", async () => {
  for (const secret of ["", "too-short", INTERNAL]) {
    const { call } = start({ EVENT_ERASURE_SECRET: secret });
    for (const bearer of [null, INTERNAL, secret]) {
      expect((await call(bearer, "POST", "/api/internal/events/erasures", { userId: "u" })).status, `${secret}, ${bearer}`).toBe(503);
    }
  }
});

test("a deleted project's webhooks go also when webhooks are switched off", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const on = start({ WEBHOOK_SECRET_KEYS: KEYS });
  const id = await on.project("owner");
  const created = await on.call(await token("owner"), "POST", `/api/v1/projects/${id}/webhooks`, {
    url: "https://hooks.example.com/yamada", events: ["*"], description: "for Yamada",
  });
  expect(created.status).toBe(201);
  const { deps } = on.runtime;
  deps.webhooks = null;
  expect((await on.call(await token("owner"), "DELETE", `/api/v1/projects/${id}`)).status).toBeLessThan(300);
  expect((await on.call(ERASURE, "POST", "/api/internal/events/erasures", { projectId: id })).body.complete).toBe(true);
  await runCron(on.runtime);
  const sql = (deps.eventLog.store as unknown as { db: Parameters<typeof insertEvents>[0] }).db;
  expect((await sql.execute("SELECT url, description FROM webhook_endpoints")).rows).toEqual([]);
});
