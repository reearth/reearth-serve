import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { secretBox, webhookWorld, USER, type WebhookWorld, webhookHousekeeping } from "../../adapters/memory/webhook-fixture";
import { DohAddressResolver } from "../../adapters/doh/addresses";
import { WebhookService } from "./service";
import { resolvePublic, type AttemptOutcome } from "./transport";
import { deliverDue } from "./deliver";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const START = Date.UTC(2026, 11, 24);
const HOUR = 60 * 60_000;
const OK: AttemptOutcome = { status: 200, retryAfter: null };
let w: WebhookWorld;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  w = await webhookWorld();
  await w.addProject("p1");
  await w.addProject("p2");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("rotating a secret whose key is gone brings the endpoint back", async () => {
  const { endpointId } = await w.addEndpoint("p1", "https://a.example.com/");
  const deps = { ...w.deps, secrets: secretBox(2) };
  await new WebhookService(deps).rotateSecret("p1", endpointId, USER);
  await w.addEvents("p1");
  await deliverDue(deps, { attempts: 10, concurrency: 5 });
  expect(await w.rows("SELECT state, error FROM webhook_deliveries")).toEqual([{ state: "succeeded", error: null }]);
});

test("a 410 from the old URL does not disable an endpoint that has moved", async () => {
  const { endpointId } = await w.addEndpoint("p1", "https://old.example.com/");
  await w.addEvents("p1");
  w.transport.answer = async () => {
    await w.service.update("p1", endpointId, { url: "https://new.example.com/" }, USER);
    return { status: 410, retryAfter: null };
  };
  await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
  expect(await w.rows("SELECT url, enabled FROM webhook_endpoints")).toEqual([{ url: "https://new.example.com/", enabled: 1 }]);
});

test("a new URL starts with a clean failure count", async () => {
  const { endpointId } = await w.addEndpoint("p1", "https://old.example.com/");
  await w.db.execute("UPDATE webhook_endpoints SET consecutive_failures = 49, failing_since = ?1", [START - 25 * HOUR]);
  await w.service.update("p1", endpointId, { url: "https://new.example.com/" }, USER);
  await w.addEvents("p1");
  w.transport.answer = () => ({ status: 500, retryAfter: null });
  await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
  expect(await w.rows("SELECT enabled, disabled_reason FROM webhook_endpoints")).toEqual([{ enabled: 1, disabled_reason: null }]);
});

test("a DNS resolver of Serve's own that is down does not count against endpoints", async () => {
  await w.addEndpoint("p1", "https://a.example.com/");
  await w.addEvents("p1");
  vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
  w.transport.send = async (target) => {
    const found = await resolvePublic(new DohAddressResolver("https://dns.example/"), new Set(), target.hostname, AbortSignal.timeout(1000));
    return "error" in found ? found : OK;
  };
  await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
  vi.unstubAllGlobals();
  expect(await w.rows("SELECT consecutive_failures FROM webhook_endpoints")).toEqual([{ consecutive_failures: 0 }]);
});

/** A simulated clock: hostile receivers hold a request for 14 s, the healthy one for 50 ms. */
async function served(hostileEndpoints: number, concurrency: number, minutes: number): Promise<number> {
  for (let i = 0; i < hostileEndpoints; i++) await w.addEndpoint("p1", `https://slow${i}.example.com/`);
  await w.addEvents("p1", 60);
  await w.addEndpoint("p2", "https://healthy.example.com/");
  await w.addEvents("p2", 60 * minutes);
  const waiting: { at: number; done: () => void }[] = [];
  let healthy = 0;
  w.transport.answer = ({ url }) => new Promise((resolve) => {
    const isHealthy = url.includes("healthy");
    waiting.push({ at: Date.now() + (isHealthy ? 50 : 14_000), done: () => { if (isHealthy) healthy++; resolve(OK); } });
  });
  const end = START + minutes * 60_000;
  let running = true;
  const run = deliverDue(w.deps, { attempts: 100_000, concurrency }).finally(() => { running = false; });
  while (running && Date.now() < end) {
    for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
    waiting.sort((a, b) => a.at - b.at);
    const next = waiting.shift();
    if (!next) continue;
    vi.setSystemTime(Math.max(Date.now(), next.at));
    next.done();
  }
  const count = healthy;
  w.transport.answer = () => OK;
  while (running) {
    waiting.splice(0).forEach(({ done }) => done());
    await new Promise((resolve) => setImmediate(resolve));
  }
  await run;
  return count;
}

test("with one slow endpoint a healthy project gets its events in a minute", async () => {
  const count = await served(1, 20, 1);
  expect(count).toBe(60);
}, 60_000);

test("one project's 20 slow endpoints do not hold back another project", async () => {
  const count = await served(20, 20, 1);
  expect(count).toBeGreaterThan(30);
}, 60_000);

test("housekeeping tells the operator the old key is still needed while a previous secret uses it", async () => {
  const { endpointId } = await w.addEndpoint("p1", "https://a.example.com/");
  await w.service.rotateSecret("p1", endpointId, USER);
  const secrets = secretBox(2, 1);
  expect(await webhookHousekeeping({ store: w.deps.store, secrets })).toMatchObject({ resealed: 2 });
  await w.addEvents("p1");
  await deliverDue({ ...w.deps, secrets: secretBox(2) }, { attempts: 1, concurrency: 1 });
  expect(w.transport.sent[0].headers["webhook-signature"].split(" ")).toHaveLength(2);
});

test("five senders at once, with random results, make each attempt once and lose nothing", async () => {
  for (let i = 0; i < 4; i++) await w.addEndpoint("p1", `https://e${i}.example.com/`);
  await w.addEvents("p1", 25);
  w.transport.answer = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return Math.random() < 0.5 ? OK : { status: 500, retryAfter: null };
  };
  for (let round = 0; round < 6; round++) {
    await Promise.all(Array.from({ length: 5 }, () => deliverDue(w.deps, { attempts: 1000, concurrency: 5 })));
    vi.setSystemTime(Date.now() + 3 * HOUR);
  }
  const rows = await w.rows("SELECT id, state, attempts FROM webhook_deliveries");
  expect(rows).toHaveLength(100);
  for (const row of rows) {
    expect(["succeeded", "dead"]).toContain(row.state);
    expect(w.transport.sent.filter((s) => s.headers["webhook-id"] === row.id)).toHaveLength(Number(row.attempts));
  }
});

test("an endpoint deleted, disabled or whose project is deleted in flight gets nothing more", async () => {
  for (const end of ["delete", "disable", "project"]) {
    const { endpointId } = await w.addEndpoint("p1", `https://${end}.example.com/`);
    await w.addEvents("p1", 3);
    const before = w.transport.sent.length;
    w.transport.answer = async () => {
      if (end === "delete") await w.service.delete("p1", endpointId, USER);
      if (end === "disable") await w.service.update("p1", endpointId, { enabled: false }, USER);
      if (end === "project") await w.db.execute("DELETE FROM projects WHERE id = 'p1'");
      return { status: 500, retryAfter: null };
    };
    await deliverDue(w.deps, { attempts: 100, concurrency: 1 });
    vi.setSystemTime(Date.now() + 3 * HOUR);
    await deliverDue(w.deps, { attempts: 100, concurrency: 1 });
    expect(w.transport.sent.length - before, end).toBe(1);
  }
});

test("webhooks that listen to webhook.* do not feed each other", async () => {
  await w.addEndpoint("p1", "https://a.example.com/", ["webhook.*"]);
  await w.addEndpoint("p1", "https://b.example.com/", ["*"]);
  w.transport.answer = () => ({ status: 410, retryAfter: null });
  await deliverDue(w.deps, { attempts: 1000, concurrency: 5 });
  vi.setSystemTime(Date.now() + 24 * HOUR);
  await deliverDue(w.deps, { attempts: 1000, concurrency: 5 });
  expect(w.transport.sent.length).toBeLessThanOrEqual(6);
  expect(await w.rows("SELECT COUNT(*) AS n FROM events WHERE type = 'webhook.disabled'")).toEqual([{ n: 2 }]);
});

test("a delivery still owed after a week ends, and its event can go", async () => {
  await w.addEndpoint("p1", "https://a.example.com/");
  await w.addEvents("p1");
  vi.setSystemTime(START + 7 * 24 * HOUR);
  expect(await webhookHousekeeping(w.deps)).toMatchObject({ expired: 0 });
  vi.setSystemTime(START + 7 * 24 * HOUR + 1);
  expect(await webhookHousekeeping(w.deps)).toMatchObject({ expired: 1 });
  expect(await w.rows("SELECT state, error FROM webhook_deliveries")).toEqual([{ state: "dead", error: "expired" }]);
});
