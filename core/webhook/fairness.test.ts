import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { webhookWorld, USER, type WebhookWorld } from "../../adapters/memory/webhook-fixture";
import type { AttemptOutcome } from "./transport";
import { deliverDue } from "./deliver";
import { webhookUpkeep } from "./housekeeping";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const START = Date.UTC(2026, 11, 24);
const HOUR = 60 * 60_000;
const OK: AttemptOutcome = { status: 200, retryAfter: null };
let w: WebhookWorld;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  w = await webhookWorld();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Deliveries a healthy receiver (50 ms) gets in one simulated minute, next to receivers that take 14 s. 60 are due. */
async function served(slow: { project: string; endpoints: number }[], healthyProject: string, concurrency: number): Promise<number> {
  for (const project of new Set([...slow.map((s) => s.project), healthyProject])) await w.addProject(project);
  for (const { project, endpoints } of slow) {
    for (let i = 0; i < endpoints; i++) await w.addEndpoint(project, `https://slow${i}.example.com/`, ["asset.deleted"]);
    await w.addEvents(project, 60, "asset.deleted");
  }
  await w.addEndpoint(healthyProject, "https://healthy.example.com/", ["asset.created"]);
  await w.addEvents(healthyProject, 60, "asset.created");
  const waiting: { at: number; done: () => void }[] = [];
  let healthy = 0;
  w.transport.answer = ({ url }) => new Promise((resolve) => {
    const isHealthy = url.includes("healthy");
    waiting.push({ at: Date.now() + (isHealthy ? 50 : 14_000), done: () => { if (isHealthy) healthy++; resolve(OK); } });
  });
  let running = true;
  const run = deliverDue(w.deps, { attempts: 100_000, concurrency }).finally(() => { running = false; });
  while (running && Date.now() < START + 60_000) {
    for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
    waiting.sort((a, b) => a.at - b.at);
    const next = waiting.shift();
    if (!next) continue;
    vi.setSystemTime(Math.max(Date.now(), next.at));
    next.done();
  }
  const count = healthy;
  await w.db.execute("DELETE FROM webhook_deliveries WHERE state = 'pending'");
  while (running) {
    waiting.splice(0).forEach(({ done }) => done());
    await new Promise((resolve) => setImmediate(resolve));
  }
  await run;
  return count;
}

test.each([[1, 60], [3, 30], [4, 30], [8, 30]])("a project's own healthy webhook next to %i slow ones", async (endpoints, least) => {
  const count = await served([{ project: "p1", endpoints }], "p1", 20);
  expect(count).toBeGreaterThanOrEqual(least);
}, 60_000);

test.each([[10, 20], [20, 20], [5, 5]])("a healthy project next to %i projects with one slow webhook, concurrency %i", async (projects, concurrency) => {
  const slow = Array.from({ length: projects }, (_, i) => ({ project: `slow-${i}`, endpoints: 1 }));
  const count = await served(slow, "good", concurrency);
  expect(count).toBeGreaterThan(30);
}, 60_000);

test("quick answers in between do not make a slow webhook quick again", async () => {
  await w.addProject("p1");
  await w.addEndpoint("p1", "https://a.example.com/");
  let took = 14_000;
  w.transport.answer = () => { vi.setSystemTime(Date.now() + took); return OK; };
  const claimedAsSlow = async () => {
    await w.addEvents("p1");
    const claimed = await w.deps.store.claim(Date.now(), 1);
    await w.db.execute("UPDATE webhook_deliveries SET state = 'pending', lease_token = NULL, lease_until = NULL WHERE state = 'sending'");
    await deliverDue(w.deps, { attempts: 10, concurrency: 1 });
    return claimed.map(({ slow }) => slow);
  };
  expect(await claimedAsSlow()).toEqual([false]);
  took = 50;
  expect(await claimedAsSlow()).toEqual([true]);
  expect(await claimedAsSlow()).toEqual([true]);
  vi.setSystemTime(Date.now() + HOUR);
  expect(await claimedAsSlow()).toEqual([false]);
});

test("a sender with one slot still serves a slow webhook", async () => {
  await w.addProject("p1");
  const { endpointId } = await w.addEndpoint("p1", "https://a.example.com/");
  await w.addEvents("p1");
  await w.db.execute("UPDATE webhook_endpoints SET slow_at = ?2 WHERE id = ?1", [endpointId, Date.now()]);
  expect(await deliverDue(w.deps, { attempts: 1, concurrency: 1 })).toEqual({ attempted: 1 });
});

test("a URL that is changed away and back is judged by its own answers only", async () => {
  await w.addProject("p1");
  const { endpointId } = await w.addEndpoint("p1", "https://a.example.com/");
  await w.addEvents("p1");
  w.transport.answer = async () => {
    await w.service.update("p1", endpointId, { url: "https://b.example.com/" }, USER);
    await w.service.update("p1", endpointId, { url: "https://a.example.com/" }, USER);
    return { status: 500, retryAfter: null };
  };
  await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
  expect(await w.rows("SELECT consecutive_failures AS n, enabled FROM webhook_endpoints")).toEqual([{ n: 1, enabled: 1 }]);
});

test("a 410 on the last attempt ends the delivery and disables only the URL that said it", async () => {
  await w.addProject("p1");
  for (const moved of [false, true]) {
    const { endpointId } = await w.addEndpoint("p1", "https://a.example.com/");
    const [event] = await w.addEvents("p1");
    await w.db.execute("UPDATE webhook_deliveries SET attempts = 4 WHERE event_id = ?1", [event]);
    w.transport.answer = async () => {
      if (moved) await w.service.update("p1", endpointId, { url: "https://b.example.com/" }, USER);
      return { status: 410, retryAfter: null };
    };
    await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
    const [row] = (await w.db.execute("SELECT state, attempts, http_status FROM webhook_deliveries WHERE event_id = ?1 AND endpoint_id = ?2", [event, endpointId])).rows;
    expect(row).toEqual({ state: "dead", attempts: 5, http_status: 410 });
    expect((await w.service.find("p1", endpointId))?.enabled).toBe(moved);
    expect(await w.rows("SELECT COUNT(*) AS n FROM events WHERE type = 'webhook.disabled'")).toEqual([{ n: 1 }]);
  }
});

test("a 410 in flight while the endpoint is turned off by hand leaves nothing owed", async () => {
  await w.addProject("p1");
  const { endpointId } = await w.addEndpoint("p1", "https://a.example.com/");
  await w.addEvents("p1", 3);
  w.transport.answer = async () => {
    await w.service.update("p1", endpointId, { enabled: false }, USER);
    return { status: 410, retryAfter: null };
  };
  await deliverDue(w.deps, { attempts: 10, concurrency: 1 });
  expect(w.transport.sent).toHaveLength(1);
  await webhookUpkeep(w.deps.store);
  expect(await w.rows("SELECT DISTINCT state FROM webhook_deliveries")).toEqual([{ state: "dead" }]);
  expect(await w.service.find("p1", endpointId)).toMatchObject({ enabled: false, disabledReason: "manual" });
});

test("control: a name that does not exist still counts, and a lookup that fails is tried five times", async () => {
  await w.addProject("p1");
  await w.addEndpoint("p1", "https://a.example.com/");
  await w.addEvents("p1");
  w.transport.answer = () => ({ error: "refused_address" });
  await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
  expect(await w.rows("SELECT consecutive_failures AS n FROM webhook_endpoints")).toEqual([{ n: 1 }]);
  w.transport.answer = () => ({ error: "dns" });
  for (let i = 0; i < 6; i++) {
    vi.setSystemTime(Date.now() + 3 * HOUR);
    await deliverDue(w.deps, { attempts: 10, concurrency: 1 });
  }
  expect(await w.rows("SELECT consecutive_failures AS n FROM webhook_endpoints")).toEqual([{ n: 1 }]);
  expect(await w.rows("SELECT state, attempts, error, duration_ms FROM webhook_deliveries")).toEqual([{ state: "dead", attempts: 5, error: "dns", duration_ms: null }]);
});
