import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MemoryMemberStore, MemoryProjectStore } from "../../adapters/memory/site-fixture";
import { webhookWorld, type WebhookWorld } from "../../adapters/memory/webhook-fixture";
import type { Role } from "../../shared/api";
import { SimpleAuthorizer } from "../auth/permissions";
import type { AppEnv } from "../types";
import { deliverDue } from "./deliver";
import { registerProjectWebhookRoutes } from "./handler";
import { webhookUpkeep } from "./housekeeping";

const START = Date.UTC(2026, 11, 24);
const MINUTE = 60_000;
const HOOK = "https://hooks.example.com/";
const BUDGET = { attempts: 1000, concurrency: 5 };

let w: WebhookWorld;
let app: Hono<AppEnv>;
let on: boolean;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  on = true;
  w = await webhookWorld();
  const projects = new MemoryProjectStore();
  const members = new MemoryMemberStore();
  for (const [id, workspaceId] of [["p1", "ws1"], ["p2", "ws1"], ["p3", "ws2"]]) {
    await w.addProject(id);
    await projects.save({ id, name: id, createdAt: 1, updatedAt: 1, ownerId: "nobody", workspaceId });
  }
  for (const role of ["viewer", "editor", "admin", "owner"] as Role[]) {
    await members.save({ workspaceId: "ws1", userId: role, role, createdAt: 1, updatedAt: 1 });
  }
  await members.save({ workspaceId: "ws2", userId: "stranger", role: "owner", createdAt: 1, updatedAt: 1 });

  const routes = new Hono<AppEnv>();
  registerProjectWebhookRoutes(routes, () => (on ? w.service : null));
  app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const id = c.req.header("X-User");
    c.set("user", id ? { id, sub: id } : null);
    c.set("sessionId", null);
    c.set("projects", projects);
    c.set("tenancy", { authorizer: new SimpleAuthorizer(), members } as unknown as AppEnv["Variables"]["tenancy"]);
    await next();
  });
  app.route("/projects", routes);
});
afterEach(() => vi.useRealTimers());

type Json = Record<string, any>;

async function call(method: string, path: string, body?: unknown, user: string | null = "admin"): Promise<{ status: number; body: Json; text: string; headers: Headers }> {
  const res = await app.request(`/projects/${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(user ? { "X-User": user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, body: text.startsWith("{") ? JSON.parse(text) as Json : {}, headers: res.headers };
}

const create = async (project = "p1", body: object = { url: HOOK, events: ["asset.*"] }) => {
  const made = await call("POST", `${project}/webhooks`, body);
  expect(made.status, made.text).toBe(201);
  return made.body as { webhook: { id: string }; secret: string };
};

const ROUTES: [string, string, unknown][] = [
  ["GET", "", undefined], ["POST", "", { url: HOOK, events: ["*"] }],
  ["GET", "/:wh", undefined], ["PATCH", "/:wh", { enabled: false }], ["DELETE", "/:wh", undefined],
  ["POST", "/:wh/rotate-secret", undefined], ["POST", "/:wh/test", { type: "asset.created" }],
  ["GET", "/:wh/deliveries", undefined], ["POST", "/:wh/replay", { eventIds: ["evt_1"] }],
];

describe.each(ROUTES)("%s webhooks%s", (method, path, body) => {
  test("is refused without the permission, for each kind of caller, and changes nothing", async () => {
    const { webhook } = await create();
    const at = (project: string) => `${project}/webhooks${path.replace(":wh", webhook.id)}`;
    const before = await w.rows("SELECT * FROM webhook_endpoints");
    const events = await w.rows("SELECT id FROM events");
    for (const [user, status] of [[null, 401], ["viewer", 403], ["editor", 403], ["stranger", 404]] as const) {
      expect((await call(method, at("p1"), body, user)).status, String(user)).toBe(status);
      expect((await call(method, at("p1"), method === "GET" ? undefined : { nonsense: true }, user)).status, `${user}, bad body`).toBe(status);
    }
    expect((await call(method, at("missing"), body)).status).toBe(404);
    if (path) expect((await call(method, at("p2"), body)).status, "an endpoint of another project").toBe(404);
    expect(await w.rows("SELECT * FROM webhook_endpoints")).toEqual(before);
    expect(await w.rows("SELECT id FROM events")).toEqual(events);
    expect(await w.rows("SELECT id FROM webhook_deliveries")).toEqual([]);
  });

  test("answers 501 while webhooks are off, and an unknown webhook is 404", async () => {
    if (path) expect((await call(method, `p1/webhooks${path.replace(":wh", "wh_none")}`, body)).status).toBe(404);
    on = false;
    for (const user of [null, "admin"]) {
      expect(await call(method, `p1/webhooks${path.replace(":wh", "wh_1")}`, body, user))
        .toMatchObject({ status: 501, body: { code: "webhooks_unavailable" } });
    }
  });
});

test("the secret is answered on create and rotate only, and is not stored in the clear", async () => {
  const { webhook, secret } = await create();
  const rotated = await call("POST", `p1/webhooks/${webhook.id}/rotate-secret`);
  expect(rotated.status).toBe(200);
  expect(rotated.headers.get("cache-control")).toBe("no-store");
  expect(rotated.body.webhook.previousSecretUntil).toBe(START + 24 * 60 * MINUTE);
  const secrets = [secret, rotated.body.secret as string];
  expect(secrets[0]).toMatch(/^whsec_/);
  expect(secrets[1]).not.toBe(secrets[0]);

  const others = [
    await call("GET", "p1/webhooks"), await call("GET", `p1/webhooks/${webhook.id}`), await call("PATCH", `p1/webhooks/${webhook.id}`, { description: "x" }),
    await call("POST", `p1/webhooks/${webhook.id}/test`, { type: "asset.created" }), await call("GET", `p1/webhooks/${webhook.id}/deliveries`),
  ].map((r) => r.text).join() + JSON.stringify([await w.rows("SELECT * FROM webhook_endpoints"), await w.rows("SELECT * FROM events")]);
  for (const s of secrets) expect(others).not.toContain(s.slice("whsec_".length));
  const stored = await w.rows("SELECT secret, previous_secret FROM webhook_endpoints");
  const answers = (await call("GET", "p1/webhooks")).text;
  for (const sealed of Object.values(stored[0])) expect(answers).not.toContain(sealed);
});

test("a webhook with many invalid events names the first 20 fields in order", async () => {
  const { status, body, headers } = await call("POST", "p1/webhooks", { url: HOOK, events: Array(21).fill(null) }, "owner");
  expect(status).toBe(400);
  expect(headers.get("Content-Type")).toBe("application/problem+json");
  expect(body).toMatchObject({ status: 400, code: "invalid_request" });
  expect(body.errors).toEqual(Array.from({ length: 20 }, (_, i) => ({
    field: `events.${i}`, code: "invalid_type", detail: expect.any(String),
  })));
});

test.each<[string, object]>([
  ["no url", { events: ["*"] }], ["no events", { url: HOOK }], ["an empty list of events", { url: HOOK, events: [] }],
  ["an unknown event", { url: HOOK, events: ["asset.exploded"] }], ["http", { url: "http://hooks.example.com/", events: ["*"] }],
  ["an IP address", { url: "https://10.0.0.1/", events: ["*"] }], ["this server", { url: "https://serve.example.com/", events: ["*"] }],
  ["a long description", { url: HOOK, events: ["*"], description: "a".repeat(501) }],
])("a webhook with %s is refused, on create and on update", async (_what, body) => {
  expect((await call("POST", "p1/webhooks", body)).status).toBe(400);
  expect(await w.rows("SELECT id FROM webhook_endpoints")).toEqual([]);
  const { webhook } = await create();
  if ("url" in body && "events" in body) {
    expect((await call("PATCH", `p1/webhooks/${webhook.id}`, body)).status).toBe(400);
    expect((await call("GET", `p1/webhooks/${webhook.id}`)).body.webhook.url).toBe(HOOK);
  }
});

test.each([
  [null, "http://hooks.example.com/", "url must be https on the default port, with a public host name that is not this server's own"],
  ["refused_address", "https://new.example.com/", "The host of url has no address, or one that webhooks may not be sent to"],
] as const)("a refused URL gives the same reason on create and update (%s)", async (problem, url, detail) => {
  const { webhook } = await create();
  w.transport.problem = problem;
  const created = await call("POST", "p1/webhooks", { url, events: ["*"] });
  const updated = await call("PATCH", `p1/webhooks/${webhook.id}`, { url });
  for (const res of [created, updated]) {
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ title: "Bad Request", status: 400, code: "webhook_url_refused", detail });
  }
  expect((await call("PATCH", `p1/webhooks/${webhook.id}`, { description: "no new URL, so no check" })).status).toBe(200);
});

test("a failed lookup of the host answers 503 on create and update, and stores nothing", async () => {
  const { webhook } = await create();
  w.transport.problem = "dns";
  const url = "https://new.example.com/";
  for (const res of [await call("POST", "p1/webhooks", { url, events: ["*"] }), await call("PATCH", `p1/webhooks/${webhook.id}`, { url })]) {
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      title: "Service Unavailable", status: 503, code: "host_lookup_failed", detail: "Looking up the host of url failed. Try again",
    });
  }
  expect((await call("GET", "p1/webhooks")).body.webhooks).toMatchObject([{ id: webhook.id, url: HOOK }]);
});

test("a project has at most 20 webhooks, also when they are created at once", async () => {
  const made = await Promise.all(Array.from({ length: 25 }, () => call("POST", "p1/webhooks", { url: HOOK, events: ["*"] })));
  expect(made.map((r) => r.status).sort()).toEqual([...new Array(20).fill(201), ...new Array(5).fill(409)]);
  for (const r of made) if (r.status === 409) expect(r.body.code).toBe("limit_reached");
  expect(await w.rows("SELECT id FROM events WHERE type = 'webhook.created'")).toHaveLength(20);
  expect((await call("POST", "p2/webhooks", { url: HOOK, events: ["*"] })).status).toBe(201);
});

test("a project or webhook deleted while one is created answers that it is gone, not that the project is full", async () => {
  const body = { url: HOOK, events: ["*"] };
  vi.spyOn(w.transport, "checkAddress").mockImplementationOnce(async () => {
    await w.db.execute("DELETE FROM projects WHERE id = 'p1'");
    return null;
  });
  expect(await call("POST", "p1/webhooks", body)).toMatchObject({ status: 404, body: { code: "project_not_found", detail: "Project not found" } });

  const store = w.deps.store.create.bind(w.deps.store);
  vi.spyOn(w.deps.store, "create").mockImplementationOnce(async (...args) => {
    const made = await store(...args);
    await w.deps.store.delete("p2", args[0].id, args[1]);
    return made;
  });
  expect(await call("POST", "p2/webhooks", body)).toMatchObject({ status: 404, body: { code: "webhook_not_found", detail: "Webhook not found" } });
  expect(await w.rows("SELECT id FROM webhook_endpoints")).toEqual([]);
});

test("each change is one event that names fields, and a change to the same values is none", async () => {
  const { webhook } = await create("p1", { url: HOOK, events: ["asset.deleted"], description: "private note" });
  const path = `p1/webhooks/${webhook.id}`;
  expect((await call("PATCH", path, { url: HOOK, events: ["asset.deleted"], description: "private note", enabled: true })).status).toBe(200);
  expect((await call("PATCH", path, { url: "https://new.example.com/x", enabled: false })).body.webhook)
    .toMatchObject({ url: "https://new.example.com/x", enabled: false, disabledReason: "manual", description: "private note" });
  expect((await call("PATCH", path, { enabled: true, description: null })).body.webhook).toMatchObject({ enabled: true, disabledReason: null, description: null });
  await call("POST", `${path}/rotate-secret`);
  expect((await call("DELETE", path)).status).toBe(204);
  expect((await call("DELETE", path)).status).toBe(404);

  const log = await w.rows("SELECT type, data, actor_type FROM events ORDER BY seq");
  expect(log.map((e) => [e.type, (JSON.parse(String(e.data)) as Json).fields])).toEqual([
    ["webhook.created", undefined], ["webhook.updated", ["url", "enabled"]], ["webhook.updated", ["description", "enabled"]],
    ["webhook.updated", ["secret"]], ["webhook.deleted", undefined],
  ]);
  expect(new Set(log.map((e) => e.actor_type))).toEqual(new Set(["user"]));
  expect(JSON.stringify(log)).not.toMatch(/example\.com|private/);
});

test("turning a webhook off ends what it is owed, and turning it on clears its failures", async () => {
  const { webhook } = await create();
  w.transport.answer = () => ({ status: 500, retryAfter: null });
  await w.addEvents("p1", 2);
  await deliverDue(w.deps, BUDGET);
  expect((await call("PATCH", `p1/webhooks/${webhook.id}`, { enabled: false })).body.webhook.consecutiveFailures).toBe(2);
  const { deliveries } = (await call("GET", `p1/webhooks/${webhook.id}/deliveries`)).body;
  expect(deliveries).toMatchObject([1, 2].map(() => ({ status: "failed", error: "endpoint_disabled", nextAttemptAt: null })));
  expect((await call("PATCH", `p1/webhooks/${webhook.id}`, { enabled: true })).body.webhook).toMatchObject({ consecutiveFailures: 0, failingSince: null });
});

test("deleting a webhook deletes its deliveries and no others", async () => {
  const { webhook } = await create();
  const other = await create();
  await w.addEvents("p1", 3);
  await call("DELETE", `p1/webhooks/${webhook.id}`);
  await webhookUpkeep(w.deps.store);
  const rows = await w.rows("SELECT DISTINCT endpoint_id FROM webhook_deliveries");
  expect(rows).toEqual([{ endpoint_id: other.webhook.id }]);
});

test.each(["asset.access.changed", "asset.active_version.changed", "asset.access.*", "asset.active_version.*"])(
  "creating and updating a webhook reject %s as an unknown filter", async (filter) => {
    const { webhook } = await create();
    const events = ["asset.created", filter];
    const made = await call("POST", "p1/webhooks", { url: HOOK, events });
    const changed = await call("PATCH", `p1/webhooks/${webhook.id}`, { events });
    expect([made.status, changed.status]).toEqual([400, 400]);
    for (const result of [made, changed]) {
      expect(result.body).toMatchObject({
        code: "invalid_request", errors: [{ field: "events.1", detail: expect.stringContaining("not an event type") }],
      });
    }
  },
);

test("subscription filters round-trip as written and test events use current types", async () => {
  const events = ["asset.access_changed", "asset.active_version_changed"];
  const { webhook } = await create("p1", { url: HOOK, events });
  const path = `p1/webhooks/${webhook.id}`;
  expect((await call("GET", path)).body.webhook.events).toEqual(events);
  expect((await call("POST", path + "/test", { type: "asset.access.changed" })).status).toBe(400);
  expect((await call("POST", path + "/test", { type: "asset.access_changed" })).status).toBe(202);
});

test("a test event is sent, marked, and never logged", async () => {
  const { webhook } = await create();
  const sent = await call("POST", `p1/webhooks/${webhook.id}/test`, { type: "asset.version.created" });
  expect(sent.status).toBe(202);
  expect(sent.body.delivery).toMatchObject({ kind: "test", status: "pending", attempts: 0 });
  await deliverDue(w.deps, BUDGET);
  expect(JSON.parse(w.transport.sent[0].body)).toMatchObject({
    id: sent.body.delivery.eventId, type: "asset.version.created", projectId: "p1", test: true, timestamp: "2026-12-24T00:00:00.000Z",
  });
  expect(await w.rows("SELECT id FROM events WHERE type LIKE 'asset.%'")).toEqual([]);
  expect((await call("POST", `p1/webhooks/${webhook.id}/test`, { type: "nope" })).status).toBe(400);
});

describe("deliveries", () => {
  test("are listed newest first, in pages, and by status", async () => {
    const { webhook } = await create();
    const path = `p1/webhooks/${webhook.id}/deliveries`;
    await w.addEvents("p1", 5);
    w.transport.answer = ({ headers }) => ({ status: headers["webhook-id"] < "whd_8" ? 200 : 500, retryAfter: null });
    await deliverDue(w.deps, BUDGET);
    await w.db.execute("UPDATE webhook_deliveries SET state = 'dead' WHERE http_status = 500");
    vi.setSystemTime(START + 1);
    await w.addEvents("p1", 2);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page: Json = (await call("GET", `${path}?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)).body;
      seen.push(...page.deliveries.map((d: Json) => d.id as string));
      cursor = page.cursor;
    } while (cursor);
    const all = await w.rows("SELECT id, state FROM webhook_deliveries ORDER BY created_at DESC, id DESC");
    expect(seen).toEqual(all.map((r) => r.id));
    for (const [status, state] of [["pending", "pending"], ["succeeded", "succeeded"], ["failed", "dead"]]) {
      const listed = (await call("GET", `${path}?status=${status}`)).body.deliveries.map((d: Json) => d.id);
      expect(listed, status).toEqual(all.filter((r) => r.state === state).map((r) => r.id));
    }
    expect((await call("GET", `${path}?status=dead`)).status).toBe(400);
    for (const limit of ["-1", "0", "x"]) {
      expect(await call("GET", `${path}?limit=${limit}`)).toMatchObject({
        status: 400, body: { code: "invalid_request", errors: [{ field: "limit" }] },
      });
    }
  });
});

describe("replay", () => {
  test.each(["access", "active_version"])("a %s change keeps its ID and type on delivery and replay", async (field) => {
    const current = `asset.${field}_changed`;
    const { webhook } = await create();
    const path = `p1/webhooks/${webhook.id}`;
    const [id] = await w.addEvents("p1");
    await w.db.execute("UPDATE events SET type = ?1 WHERE id = ?2", [current, id]);
    await w.db.execute("UPDATE webhook_deliveries SET event_type = ?1", [current]);
    const replay = await call("POST", path + "/replay", { eventIds: [id] });
    expect(replay.body.deliveries).toMatchObject([{ eventType: current, kind: "replay" }]);
    expect((await call("GET", path + "/deliveries")).body.deliveries.map((d: Json) => d.eventType))
      .toEqual([current, current]);
    await deliverDue(w.deps, BUDGET);
    expect(w.transport.sent.map(sent => JSON.parse(sent.body))).toMatchObject([
      { id, type: current }, { id, type: current },
    ]);
  });

  test("makes new deliveries with new IDs, numbered in order, of this project's events only", async () => {
    const { webhook } = await create();
    const path = `p1/webhooks/${webhook.id}/replay`;
    const [first, second] = await w.addEvents("p1", 2);
    const [foreign] = await w.addEvents("p3", 1);
    await deliverDue(w.deps, BUDGET);

    const one = await call("POST", path, { eventIds: [second, first, foreign, "evt_none", first] });
    expect(one.status).toBe(202);
    expect(one.body.deliveries.map((d: Json) => [d.eventId, d.kind, d.replay])).toEqual([[first, "replay", 1], [second, "replay", 1]]);
    expect((await call("POST", path, { eventIds: [first] })).body.deliveries).toMatchObject([{ eventId: first, replay: 2 }]);
    expect((await call("POST", path, { eventIds: [foreign] })).body.deliveries).toEqual([]);

    await deliverDue(w.deps, BUDGET);
    const ofFirst = w.transport.sent.filter((s) => s.body.includes(first));
    expect(ofFirst).toHaveLength(3);
    expect(new Set(ofFirst.map((s) => s.headers["webhook-id"])).size).toBe(3);
    expect(new Set(ofFirst.map((s) => s.body)).size).toBe(1);
  });

  test("by filter takes events whose newest delivery failed, since a time, and goes on where it stopped", async () => {
    const { webhook } = await create();
    const other = await create();
    const path = `p1/webhooks/${webhook.id}/replay`;
    const old = await w.addEvents("p1", 1);
    vi.setSystemTime(START + MINUTE);
    const recent = await w.addEvents("p1", 2);
    const [fine] = await w.addEvents("p1", 1);
    await w.db.execute("UPDATE webhook_deliveries SET state = CASE WHEN event_id = ?1 THEN 'succeeded' ELSE 'dead' END", [fine]);

    const since = await call("POST", path, { filter: { status: "failed", after: START + MINUTE } });
    expect(since.body.deliveries.map((d: Json) => d.eventId)).toEqual(recent);
    expect((await call("POST", path, { filter: { status: "failed" } })).body.deliveries.map((d: Json) => d.eventId)).toEqual(old);
    expect((await call("POST", path, { filter: { status: "failed" } })).body.deliveries).toEqual([]);
    expect(await w.rows(`SELECT id FROM webhook_deliveries WHERE endpoint_id = '${other.webhook.id}' AND kind = 'replay'`)).toEqual([]);
  });

  test("and test share one limit per project and minute, held by the database", async () => {
    const { webhook } = await create();
    const elsewhere = await create("p2");
    const ids = await w.addEvents("p1", 120);
    const path = `p1/webhooks/${webhook.id}`;
    expect((await call("POST", `${path}/replay`, { eventIds: ids.slice(0, 101) })).status).toBe(400);
    expect((await call("POST", `${path}/replay`, { eventIds: ids.slice(0, 99) })).body.deliveries).toHaveLength(99);
    const replay = await call("POST", `${path}/replay`, { eventIds: ids.slice(0, 2) });
    expect(replay.status).toBe(429);
    const last = await Promise.all([1, 2, 3].map(() => call("POST", `${path}/test`, { type: "asset.created" })));
    expect(last.map((r) => r.status).sort()).toEqual([202, 429, 429]);
    for (const r of [replay, ...last.filter((r) => r.status === 429)]) {
      expect(r.body.code).toBe("rate_limited");
      expect(r.headers.get("retry-after")).toBe("60");
    }
    expect(await w.rows("SELECT id FROM webhook_deliveries WHERE kind <> 'event'")).toHaveLength(100);
    expect((await call("POST", `p2/webhooks/${elsewhere.webhook.id}/test`, { type: "asset.created" })).status).toBe(202);
    vi.setSystemTime(START + MINUTE);
    expect((await call("POST", `${path}/test`, { type: "asset.created" })).status).toBe(202);
  });

  test("and test to a disabled webhook are refused", async () => {
    const { webhook } = await create();
    const [id] = await w.addEvents("p1");
    const path = `p1/webhooks/${webhook.id}`;
    await call("PATCH", path, { enabled: false });
    const disabled = { status: 409, body: { code: "webhook_disabled" } };
    expect(await call("POST", `${path}/replay`, { eventIds: [id] })).toMatchObject(disabled);
    expect(await call("POST", `${path}/test`, { type: "asset.created" })).toMatchObject(disabled);
    expect(await w.rows("SELECT id FROM webhook_deliveries WHERE kind <> 'event'")).toEqual([]);
  });

  test.each([["replay", { filter: { status: "failed" } }], ["test", { type: "asset.created" }]])(
    "and test answer that a webhook deleted meanwhile is gone, not that it is disabled (%s)", async (action, body) => {
      const { webhook } = await create();
      const path = `p1/webhooks/${webhook.id}`;
      const find = w.service.find.bind(w.service);
      vi.spyOn(w.service, "find").mockImplementationOnce(async (projectId, id) => {
        const found = await find(projectId, id);
        expect((await call("DELETE", path)).status).toBe(204);
        return found;
      });
      expect(await call("POST", `${path}/${action}`, body)).toMatchObject({ status: 404, body: { code: "webhook_not_found", detail: "Webhook not found" } });
      expect(await w.rows("SELECT id FROM webhook_deliveries")).toEqual([]);
    });

  test.each([{}, { eventIds: [] }, { eventIds: ["a"], filter: { status: "failed" } }, { filter: { status: "succeeded" } }, { filter: {} }])(
    "with %j is a bad request", async (body) => {
      const { webhook } = await create();
      expect((await call("POST", `p1/webhooks/${webhook.id}/replay`, body)).status).toBe(400);
    });
});
