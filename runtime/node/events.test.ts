import { SignJWT, type JWTVerifyGetKey } from "jose";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import type { EventPayload } from "../../core/event/model";
import type { SqlClient } from "../../core/sql/port";
import type { WebhookRequest } from "../../core/webhook/transport";
import { runCron } from "./cron";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const ISSUER = "https://issuer.example.test/";
const TOKEN_SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 9).toString("base64") } });
const ERASURE = "the-secret-of-the-erasure-route-0";

const token = (sub: string) => new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject(sub).setExpirationTime("1h").sign(TOKEN_SECRET);

let runtime: NodeRuntime;
let sent: { url: string; request: WebhookRequest }[];
let answer: number;

function start(env: Record<string, string> = {}) {
  runtime = buildNodeRuntime({ BASE_URL: "https://serve.example.test", OIDC_ISSUER_URL: ISSUER, EVENT_ERASURE_SECRET: ERASURE, ...env });
  runtime.deps.auth = { issuer: ISSUER, jwks: (async () => TOKEN_SECRET) as unknown as JWTVerifyGetKey };
  sent = [];
  answer = 204;
  if (runtime.deps.webhooks) {
    runtime.deps.webhooks.transport = {
      checkAddress: async () => null,
      send: async ({ url }, request) => { sent.push({ url, request }); return { status: answer, retryAfter: null }; },
    };
  }
}

async function call(user: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const raw = typeof body === "string";
  const res = await createApp(runtime.deps).request(`https://serve.example.test${path}`, {
    method, body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    headers: { ...(user && { Authorization: `Bearer ${await token(user)}` }), ...(!raw && { "Content-Type": "application/json" }), ...headers },
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function newProject() {
  const { workspace } = (await call("owner", "POST", "/api/v1/workspaces", { name: "W" })).body;
  return (await call("owner", "POST", "/api/v1/projects", { name: "P", workspaceId: workspace.id })).body.project.id as string;
}

async function upload(project: string) {
  const res = await call("owner", "POST", "/api/v1/assets", "hello", {
    "Content-Type": "text/plain", "Content-Length": "5", "X-Filename": "private-name.txt", "X-Project-Id": project,
  });
  expect(res.status).toBe(201);
  return res.body.asset.id as string;
}

const eventsOf = async (project: string, query = "") =>
  (await call("owner", "GET", `/api/v1/projects/${project}/events${query}`)).body as { events: (EventPayload & { actor: { userId?: string } })[]; cursor?: string };

describe("the event log over HTTP", () => {
  beforeEach(() => start());

  test("a signed-in caller is the actor of what they change, by a random ID", async () => {
    const project = await newProject();
    const asset = await upload(project);
    await call("owner", "PATCH", `/api/v1/assets/${asset}`, { access: "restricted", description: "private words" });
    await call("owner", "DELETE", `/api/v1/assets/${asset}`);

    const { events } = await eventsOf(project, "?order=asc");
    expect(events.map(({ type }) => type)).toEqual(expect.arrayContaining(["asset.created", "asset.access.changed", "asset.updated", "asset.deleted"]));
    expect(events[0].type).toBe("asset.created");
    expect(events.at(-1)?.type).toBe("asset.deleted");
    for (const { actor } of events) expect(actor).toEqual({ type: "user", id: expect.stringMatching(/^act_/), userId: "owner" });
    expect(JSON.stringify(events)).not.toMatch(/private/);
  });

  test("erasing the person removes the link and keeps the events", async () => {
    const project = await newProject();
    await upload(project);
    expect((await call(null, "POST", "/api/internal/events/erasures", { userId: "owner" })).status).toBe(401);
    const erased = await call(null, "POST", "/api/internal/events/erasures", { userId: "owner" }, { Authorization: `Bearer ${ERASURE}` });
    expect(erased).toEqual({ status: 200, body: { changed: 1, complete: true } });
    const { events } = await eventsOf(project);
    expect(events).toHaveLength(1);
    expect(events[0].actor).toEqual({ type: "user", id: expect.stringMatching(/^act_/) });
  });

  test("webhooks answer 501 and owe nothing until a key is set", async () => {
    const project = await newProject();
    await upload(project);
    expect((await call("owner", "GET", `/api/v1/projects/${project}/webhooks`)).status).toBe(501);
    expect(runtime.deps.webhooks).toBeNull();
    await runCron(runtime);
  });
});

test.each<Record<string, string>>([
  { WEBHOOK_SECRET_KEYS: "not json" },
  { WEBHOOK_SECRET_KEYS: KEYS, WEBHOOK_ALLOWED_INTERNAL_HOSTS: "receiver.internal" },
])("with a webhook setting that cannot be used, files are stored and delivered and webhooks are off: %j", async (env) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  start(env);
  expect(log.mock.calls.flat().join("\n")).not.toMatch(/not json|receiver/);
  log.mockRestore();
  const project = await newProject();
  const { db } = runtime.deps.eventLog.store as unknown as { db: SqlClient };
  await db.execute(`INSERT INTO webhook_endpoints (id, project_id, url, events, secret, created_at, updated_at)
    VALUES ('wh_1', ?1, 'https://hooks.example.com/', '["*"]', 's', 1, 1)`, [project]);
  const asset = await upload(project);
  const file = await createApp(runtime.deps).request(`https://serve.example.test/files/${asset}`);
  expect([file.status, await file.text()]).toEqual([200, "hello"]);
  expect((await call("owner", "GET", `/api/v1/projects/${project}/webhooks`)).status).toBe(501);
  expect((await eventsOf(project)).events).toHaveLength(1);
  expect((await db.execute("SELECT * FROM webhook_deliveries")).rows).toEqual([]);
});

describe("webhooks over HTTP", () => {
  beforeEach(() => start({ WEBHOOK_SECRET_KEYS: KEYS }));

  async function withWebhook(events = ["asset.*"]) {
    const project = await newProject();
    const created = await call("owner", "POST", `/api/v1/projects/${project}/webhooks`, { url: "https://hooks.example.com/serve", events });
    expect(created.status).toBe(201);
    return { project, webhook: created.body.webhook.id as string };
  }

  test("an upload reaches the receiver at once, without the user behind the actor", async () => {
    const { project, webhook } = await withWebhook();
    const asset = await upload(project);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const payload = JSON.parse(sent[0].request.body) as EventPayload;
    expect(payload).toMatchObject({ type: "asset.created", projectId: project, data: { assetId: asset } });
    expect(payload.actor).toEqual({ type: "user", id: expect.stringMatching(/^act_/) });
    await vi.waitFor(async () => {
      const { deliveries } = (await call("owner", "GET", `/api/v1/projects/${project}/webhooks/${webhook}/deliveries`)).body;
      expect(deliveries).toMatchObject([{ eventId: payload.id, status: "succeeded", httpStatus: 204, attempts: 1 }]);
    });
  });

  test("the schedule sends what a restart left behind", async () => {
    const { project } = await withWebhook();
    const deliver = runtime.deps.webhooks!;
    const release = vi.spyOn(deliver.store, "claim").mockResolvedValue([]);
    await upload(project);
    await vi.waitFor(() => expect(release).toHaveBeenCalled());
    expect(sent).toHaveLength(0);
    release.mockRestore();
    await runCron(runtime);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  test("a receiver that answers 410 turns the webhook off", async () => {
    answer = 410;
    const { project, webhook } = await withWebhook();
    await upload(project);
    await vi.waitFor(async () => {
      const { body } = await call("owner", "GET", `/api/v1/projects/${project}/webhooks/${webhook}`);
      expect(body.webhook).toMatchObject({ enabled: false, disabledReason: "gone" });
    });
    expect((await eventsOf(project, "?type=webhook.disabled")).events).toMatchObject([
      { actor: { type: "system", id: null }, data: { endpointId: webhook, reason: "gone" } },
    ]);
  });
});
