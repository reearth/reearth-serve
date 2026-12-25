import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { webhookWorld, USER, type WebhookWorld } from "../../adapters/memory/webhook-fixture";
import { WebhookWaker } from "../../runtime/node/webhook-waker";
import { deliverDue } from "./deliver";
import type { AttemptOutcome } from "./transport";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const START = Date.UTC(2026, 11, 24);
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

function randomFrom(start: number) {
  let seed = start;
  return (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
}

test("from any state a claim keeps every limit and passes over no speed of a project that has room", async () => {
  const random = randomFrom(11);
  for (let round = 0; round < 400; round++) {
    await w.db.batch(["webhook_deliveries", "webhook_endpoints", "projects"].map((table) => ({ sql: `DELETE FROM ${table}` })));
    const endpoints: { id: string; project: string; slow: boolean; busy: number; due: number }[] = [];
    const statements: { sql: string; args: (string | number | null)[] }[] = [];
    for (let p = 0; p < 1 + random(4); p++) {
      statements.push({ sql: "INSERT INTO projects (id, name, created_at, updated_at, owner_id) VALUES (?1, 'P', 1, 1, 'u')", args: [`p${p}`] });
      let quick = 0;
      let slowly = 0;
      for (let e = 0; e < 1 + random(6); e++) {
        const slow = random(2) === 0;
        const room = Math.min(2, 4 - quick - slowly, slow ? 3 - slowly : 4);
        const one = { id: `w${p}_${e}`, project: `p${p}`, slow, busy: random(room + 1), due: random(4) };
        if (slow) slowly += one.busy; else quick += one.busy;
        endpoints.push(one);
        statements.push({
          sql: `INSERT INTO webhook_endpoints (id, project_id, url, events, secret, slow_at, last_claimed_at, created_at, updated_at)
                VALUES (?1, ?2, 'https://a.example.com/', '["*"]', 's', ?3, ?4, 1, 1)`,
          args: [one.id, one.project, slow ? START : null, random(3) ? random(50) : null],
        });
        for (let d = 0; d < one.busy + one.due; d++) {
          const sending = d < one.busy;
          statements.push({
            sql: `INSERT INTO webhook_deliveries (id, endpoint_id, project_id, event_id, event_type, kind, state, lease_token, lease_until, next_attempt_at, created_at, updated_at)
                  VALUES (?1, ?2, ?3, ?1, 'asset.created', 'event', ?4, ?5, ?6, 0, 1, 1)`,
            args: [`${one.id}_${d}`, one.id, one.project, sending ? "sending" : "pending", sending ? "other" : null, sending ? START + 60_000 : null],
          });
        }
      }
    }
    await w.db.batch(statements);
    const limit = 1 + random(20);
    const slowLimit = random(limit + 1);
    const claimed = await w.deps.store.claim(START, limit, slowLimit);
    const taken = (ones: typeof endpoints) => claimed.filter((c) => ones.some(({ id }) => id === c.endpointId)).length;
    const busy = (ones: typeof endpoints) => ones.reduce((sum, one) => sum + one.busy, 0);
    const state = JSON.stringify({ round, limit, slowLimit, endpoints, claimed: claimed.map((c) => c.endpointId) });
    expect(claimed.length, state).toBeLessThanOrEqual(limit);
    expect(claimed.filter((c) => c.slow).length, state).toBeLessThanOrEqual(slowLimit);
    for (const one of endpoints) expect(one.busy + taken([one]), state).toBeLessThanOrEqual(2);
    for (const project of new Set(endpoints.map((e) => e.project))) {
      const own = endpoints.filter((e) => e.project === project);
      const [slow, quick] = [own.filter((e) => e.slow), own.filter((e) => !e.slow)];
      expect(busy(own) + taken(own), state).toBeLessThanOrEqual(4);
      expect(busy(slow) + taken(slow), state).toBeLessThanOrEqual(3);
      // Room in the project and in the claim, and nothing of this speed in flight: one has to go.
      if (claimed.length < limit && busy(own) < 4 && busy(quick) === 0 && quick.some((e) => e.due > 0)) expect(taken(quick), state).toBeGreaterThan(0);
      if (claimed.length < limit && claimed.filter((c) => c.slow).length < slowLimit && busy(own) < 4 && busy(slow) === 0 && slow.some((e) => e.due > 0)) {
        expect(taken(slow), state).toBeGreaterThan(0);
      }
    }
  }
}, 120_000);

test("a webhook is not passed over for as long as others make new ones", async () => {
  await w.addProject("mine");
  const mine = await w.addEndpoint("mine", "https://mine.example.com/");
  await w.addEvents("mine", 5);
  await w.db.execute("UPDATE webhook_endpoints SET last_claimed_at = ?1", [START - 60_000]);
  for (let p = 0; p < 5; p++) await w.addProject(`other${p}`);
  let rounds = 0;
  for (; rounds < 30; rounds++) {
    for (let p = 0; p < 5; p++) {
      const { endpointId } = await w.addEndpoint(`other${p}`, "https://other.example.com/", ["asset.created"]);
      await w.addEvents(`other${p}`);
      await w.db.execute("DELETE FROM webhook_endpoints WHERE project_id = ?1 AND id <> ?2", [`other${p}`, endpointId]);
      await w.db.execute("DELETE FROM webhook_deliveries WHERE project_id = ?1 AND endpoint_id <> ?2", [`other${p}`, endpointId]);
    }
    vi.setSystemTime(Date.now() + 1_900);
    const claimed = await w.deps.store.claim(Date.now(), 5);
    if (claimed.some((c) => c.endpointId === mine.endpointId)) break;
    await w.db.execute("DELETE FROM webhook_deliveries WHERE state = 'sending'");
  }
  expect(rounds).toBeLessThan(30);
});

test("a receiver that changes its webhook's URL during each attempt is still found to be slow", async () => {
  await w.addProject("p");
  const { endpointId } = await w.addEndpoint("p", "https://a.example.com/0", ["asset.created"]);
  await w.addEvents("p", 10);
  let n = 0;
  const slow: number[] = [];
  w.transport.answer = async () => {
    await w.service.update("p", endpointId, { url: `https://a.example.com/${++n}` }, USER);
    vi.setSystemTime(Date.now() + 14_000);
    return OK;
  };
  for (let i = 0; i < 10; i++) {
    await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
    slow.push(Number((await w.rows("SELECT slow_at IS NOT NULL AS slow FROM webhook_endpoints"))[0].slow));
  }
  expect(n).toBe(10);
  expect(slow.at(-1)).toBe(1);
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

test("a failed query is reported once every attempt has ended, and their results are saved", async () => {
  await w.addProject("p");
  await w.addEndpoint("p", "https://a.example.com/");
  await w.addEvents("p", 2);
  const open: (() => void)[] = [];
  w.transport.answer = () => new Promise((resolve) => open.push(() => resolve(OK)));
  const claim = w.deps.store.claim.bind(w.deps.store);
  let calls = 0;
  vi.spyOn(w.deps.store, "claim").mockImplementation((...args) => (++calls === 2 ? Promise.reject(new Error("busy")) : claim(...args)));
  let ended: unknown = null;
  const run = deliverDue(w.deps, { attempts: 10, concurrency: 5 }).catch((e: Error) => { ended = e.message; });
  await vi.waitFor(() => expect(open).toHaveLength(2));
  open[0]();
  await vi.waitFor(() => expect(calls).toBe(2));
  await tick();
  expect(ended).toBeNull();
  open[1]();
  await run;
  expect(ended).toBe("busy");
  expect(await w.rows("SELECT DISTINCT state FROM webhook_deliveries")).toEqual([{ state: "succeeded" }]);
});

test("a wake that comes while a failed run waits for its last attempts is not lost", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await w.addProject("p");
  await w.addEndpoint("p", "https://slow.example.com/", ["asset.deleted"]);
  await w.addEndpoint("p", "https://quick.example.com/", ["asset.created"]);
  await w.addEvents("p", 2, "asset.deleted");
  const open: (() => void)[] = [];
  w.transport.answer = ({ url }) => (url.includes("quick") ? OK : new Promise((resolve) => open.push(() => resolve(OK))));
  const claim = w.deps.store.claim.bind(w.deps.store);
  let calls = 0;
  vi.spyOn(w.deps.store, "claim").mockImplementation((...args) => (++calls === 2 ? Promise.reject(new Error("busy")) : claim(...args)));
  const waker = new WebhookWaker((woken) => deliverDue(w.deps, { attempts: 100, concurrency: 5 }, woken));
  await waker.send({ kind: "webhook-wake" });
  await vi.waitFor(() => expect(open).toHaveLength(2));
  open[0]();
  await vi.waitFor(() => expect(calls).toBe(2));
  await w.addEvents("p", 1, "asset.created");
  await waker.send({ kind: "webhook-wake" });
  await tick();
  open[1]();
  await vi.waitFor(async () => expect(await w.rows("SELECT state FROM webhook_deliveries WHERE event_type = 'asset.created'")).toEqual([{ state: "succeeded" }]), { timeout: 3_000 });
}, 20_000);
