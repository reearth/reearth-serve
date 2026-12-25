import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { USER, webhookWorld, type WebhookWorld } from "../../adapters/memory/webhook-fixture";
import { deliverDue } from "./deliver";
import { webhookUpkeep } from "./housekeeping";
import { DELIVERY_LEASE_MS, LEFT_OUT_PERIOD_MS, MAX_OPEN_DELIVERIES_PER_PROJECT } from "./model";

const HOOK = "https://hooks.example.com/";
const BUDGET = { attempts: 1000, concurrency: 5 };

let w: WebhookWorld;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  w = await webhookWorld();
  await w.addProject("p1");
});
afterEach(() => { vi.useRealTimers(); });
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const states = () => w.rows("SELECT state, error, COUNT(*) AS n FROM webhook_deliveries GROUP BY 1, 2 ORDER BY 1, 2");

/** Pending deliveries, made directly: as many as a busy webhook has. */
async function owe(endpointId: string, count: number, projectId = "p1") {
  await w.db.execute(
    `INSERT INTO webhook_deliveries (id, endpoint_id, project_id, event_id, event_type, kind, state, next_attempt_at, created_at, updated_at)
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?4)
     SELECT 'whd_' || ?1 || i, ?1, ?2, 'evt_' || i, 'asset.updated', 'event', 'pending', ?3, ?3, ?3 FROM n`,
    [endpointId, projectId, Date.now(), count],
  );
}

describe("ending a webhook", () => {
  test.each(["delete", "disable"] as const)("%s changes no delivery itself, and nothing owed is sent before or after the schedule ends it", async (how) => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await owe(endpointId, 1200);
    const other = await w.addEndpoint("p1", "https://other.example.com/");
    await w.addEvents("p1", 60);
    later(1);
    const changed = await w.db.execute("SELECT total_changes() AS n");
    if (how === "delete") await w.service.delete("p1", endpointId, USER);
    else await w.service.update("p1", endpointId, { enabled: false }, USER);
    const { rows: [{ n }] } = await w.db.execute("SELECT total_changes() AS n");
    expect(Number(n) - Number(changed.rows[0].n)).toBeLessThan(10);

    await deliverDue(w.deps, BUDGET);
    expect(new Set(w.transport.sent.map(({ url }) => url))).toEqual(new Set(["https://other.example.com/"]));
    await webhookUpkeep(w.deps.store);
    later(DELIVERY_LEASE_MS);
    await deliverDue(w.deps, BUDGET);
    expect(w.transport.sent).toHaveLength(60);
    expect(await w.rows(`SELECT DISTINCT state, error FROM webhook_deliveries WHERE endpoint_id = '${endpointId}'`))
      .toEqual(how === "delete" ? [] : [{ state: "dead", error: "endpoint_disabled" }]);
    expect(await w.rows(`SELECT DISTINCT state FROM webhook_deliveries WHERE endpoint_id = '${other.endpointId}'`)).toEqual([{ state: "succeeded" }]);
  });

  test.each(["delete", "disable", "disable and enable again"])("%s between the claim and the request stops that request", async (how) => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1", 1);
    const { store } = w.deps;
    const claim = store.claim.bind(store);
    vi.spyOn(store, "claim").mockImplementation(async (...args) => {
      const claimed = await claim(...args);
      if (claimed.length === 0) return claimed;
      if (how === "delete") await w.service.delete("p1", endpointId, USER);
      else await w.service.update("p1", endpointId, { enabled: false }, USER);
      if (how.endsWith("again")) await w.service.update("p1", endpointId, { enabled: true }, USER);
      return claimed;
    });
    await deliverDue(w.deps, BUDGET);
    later(DELIVERY_LEASE_MS);
    await deliverDue(w.deps, BUDGET);
    expect(w.transport.sent).toEqual([]);
    await webhookUpkeep(store);
    expect(await states()).toEqual(how === "delete" ? [] : [{ state: "dead", error: "endpoint_disabled", n: 1 }]);
  });

  test("enabled again before the schedule ran, it gets new events and none that it was owed before", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await owe(endpointId, 1200);
    later(1);
    await w.service.update("p1", endpointId, { enabled: false }, USER);
    await w.service.update("p1", endpointId, { enabled: true }, USER);
    const log = await w.service.listDeliveries("p1", endpointId, { status: "failed", limit: 5 });
    expect(log).toMatchObject({ deliveries: Array.from({ length: 5 }, () => ({ state: "dead", error: "endpoint_disabled" })) });
    expect(await w.service.listDeliveries("p1", endpointId, { status: "pending", limit: 5 })).toMatchObject({ deliveries: [] });

    later(1);
    const [event] = await w.addEvents("p1", 1);
    await deliverDue(w.deps, BUDGET);
    expect(w.transport.sent.map(({ body }) => (JSON.parse(body) as { id: string }).id)).toEqual([event]);
    expect(await webhookUpkeep(w.deps.store)).toEqual({ expired: 1200, deleted: 0 });
    expect(await states()).toEqual([{ state: "dead", error: "endpoint_disabled", n: 1200 }, { state: "succeeded", error: null, n: 1 }]);
    expect(await w.rows("SELECT ended_before FROM webhook_endpoints")).toEqual([{ ended_before: null }]);
  });

  test("an event that commits while the webhook is being disabled is not sent, also after it is enabled again", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    later(20);
    await w.addEvents("p1", 3);
    later(-20);
    await w.service.update("p1", endpointId, { enabled: false }, USER);
    await w.service.update("p1", endpointId, { enabled: true }, USER);
    later(1000);
    await deliverDue(w.deps, BUDGET);
    expect(w.transport.sent).toEqual([]);
    await webhookUpkeep(w.deps.store);
    expect(await states()).toEqual([{ state: "dead", error: "endpoint_disabled", n: 3 }]);
  });

  test("the same holds when the webhook is disabled because it answers 410", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1", 1);
    w.transport.answer = async () => {
      later(20);
      await w.addEvents("p1", 3);
      later(-20);
      return { status: 410, retryAfter: null };
    };
    await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
    await w.service.update("p1", endpointId, { enabled: true }, USER);
    later(1000);
    await deliverDue(w.deps, BUDGET);
    expect(w.transport.sent).toHaveLength(1);
  });

  test("a second disabling with an earlier clock does not bring back what the first one ended", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    later(20);
    await w.service.update("p1", endpointId, { enabled: false }, USER);
    const ended = await w.rows("SELECT ended_before FROM webhook_endpoints");
    later(-20);
    await w.service.update("p1", endpointId, { enabled: true }, USER);
    await w.service.update("p1", endpointId, { enabled: false }, USER);
    expect(await w.rows("SELECT ended_before FROM webhook_endpoints")).toEqual(ended);
  });

  test("the schedule does not forget the disabling while a sender still holds a delivery", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1", 1);
    const [claimed] = await w.deps.store.claim(Date.now(), 1);
    await w.service.update("p1", endpointId, { enabled: false }, USER);
    await webhookUpkeep(w.deps.store);
    await w.service.update("p1", endpointId, { enabled: true }, USER);
    expect(await w.deps.store.outbound(claimed, Date.now())).toBeNull();
    later(DELIVERY_LEASE_MS);
    await deliverDue(w.deps, BUDGET);
    expect(w.transport.sent).toEqual([]);
  });

  test("a replay of what failed includes deliveries that the schedule has not ended yet", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1", 3);
    const since = Date.now();
    await w.service.update("p1", endpointId, { enabled: false }, USER);
    await w.service.update("p1", endpointId, { enabled: true }, USER);
    later(1);
    expect(await w.service.replay({ projectId: "p1", endpointId }, { failedSince: since })).toMatchObject({ ok: true });
    await deliverDue(w.deps, BUDGET);
    expect(w.transport.sent).toHaveLength(3);
  });

  test("what deleted webhooks were owed goes before their ended deliveries, so another project gets room again", async () => {
    await w.addProject("p2");
    const [x, y] = [await w.addEndpoint("p1", HOOK), await w.addEndpoint("p2", HOOK)];
    // The schedule goes by endpoint ID, so the long log belongs to the first one.
    const [log, owed] = x.endpointId < y.endpointId ? [x, y] : [y, x];
    await owe(log.endpointId, 60_000, log.projectId);
    await w.db.execute("UPDATE webhook_deliveries SET state = 'succeeded'");
    await owe(owed.endpointId, MAX_OPEN_DELIVERIES_PER_PROJECT, owed.projectId);
    for (const { projectId, endpointId } of [log, owed]) await w.service.delete(projectId, endpointId, USER);
    await webhookUpkeep(w.deps.store);
    expect(await states()).toEqual([{ state: "succeeded", error: null, n: 20_000 }]);
  });

  test("the schedule lets other work run between its batches", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await owe(endpointId, 5000);
    await w.service.delete("p1", endpointId, USER);
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 0);
    expect(await webhookUpkeep(w.deps.store)).toEqual({ expired: 0, deleted: 5000 });
    clearInterval(timer);
    expect(turns).toBeGreaterThan(5);
  });
});

describe("a project that is owed too many deliveries", () => {
  test("its events are recorded without deliveries, and one log row for each webhook and hour counts them", async () => {
    const a = await w.addEndpoint("p1", HOOK);
    const b = await w.addEndpoint("p1", "https://b.example.com/");
    await w.addProject("p2");
    const elsewhere = await w.addEndpoint("p2", "https://c.example.com/");
    await owe(a.endpointId, MAX_OPEN_DELIVERIES_PER_PROJECT - 1);
    const [last] = await w.addEvents("p1", 1);
    const first = (await w.addEvents("p1", 30))[0];
    await w.addEvents("p2", 1);

    expect(await w.rows("SELECT COUNT(*) AS n FROM events WHERE type = 'asset.created' AND project_id = 'p1'")).toEqual([{ n: 31 }]);
    expect(await w.rows(`SELECT endpoint_id FROM webhook_deliveries WHERE event_id = '${last}'`)).toHaveLength(2);
    for (const { endpointId } of [a, b]) {
      const log = await w.service.listDeliveries("p1", endpointId, { status: "failed", limit: 10 });
      expect(log).toMatchObject({ deliveries: [{ eventId: first, state: "dead", error: "project_limit", leftOut: 30, attempts: 0 }] });
    }
    expect(await w.rows(`SELECT state FROM webhook_deliveries WHERE endpoint_id = '${elsewhere.endpointId}'`)).toEqual([{ state: "pending" }]);

    later(LEFT_OUT_PERIOD_MS);
    await w.addEvents("p1", 2);
    expect(await w.rows("SELECT left_out AS n FROM webhook_deliveries WHERE left_out > 0 ORDER BY created_at, endpoint_id")).toEqual([{ n: 30 }, { n: 30 }, { n: 2 }, { n: 2 }]);
  });

  test("deliveries are made again once it is owed fewer, and a webhook that did not want the event has no log row", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await w.addEndpoint("p1", "https://b.example.com/", ["site_host.*"]);
    await owe(endpointId, MAX_OPEN_DELIVERIES_PER_PROJECT);
    await w.addEvents("p1", 1);
    expect(await w.rows("SELECT endpoint_id FROM webhook_deliveries WHERE left_out > 0")).toEqual([{ endpoint_id: endpointId }]);
    await w.db.execute("DELETE FROM webhook_deliveries WHERE id = (SELECT id FROM webhook_deliveries WHERE state = 'pending' LIMIT 1)");
    const [event] = await w.addEvents("p1", 1);
    expect(await w.rows(`SELECT state FROM webhook_deliveries WHERE event_id = '${event}'`)).toEqual([{ state: "pending" }]);
  });

  test("deleting the webhook does not make room before its deliveries are gone", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await owe(endpointId, MAX_OPEN_DELIVERIES_PER_PROJECT);
    await w.service.delete("p1", endpointId, USER);
    await w.addEndpoint("p1", HOOK);
    const [refused] = await w.addEvents("p1", 1);
    await webhookUpkeep(w.deps.store);
    const [made] = await w.addEvents("p1", 1);
    expect(await w.rows("SELECT event_id, state FROM webhook_deliveries ORDER BY created_at, state")).toEqual([
      { event_id: refused, state: "dead" }, { event_id: made, state: "pending" },
    ]);
  });
});
