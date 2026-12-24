import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { webhookWorld, type WebhookWorld } from "../../adapters/memory/webhook-fixture";
import { WebhookWaker } from "../../runtime/node/webhook-waker";
import { deliverDue } from "./deliver";
import type { AttemptOutcome } from "./transport";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const START = Date.UTC(2026, 11, 24);
const OK: AttemptOutcome = { status: 200, retryAfter: null };
const turn = () => new Promise((resolve) => setImmediate(resolve));
let w: WebhookWorld;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  w = await webhookWorld();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Runs senders on a simulated clock for `seconds`. The host name says how long a receiver takes: `<name>-<ms>.example.com`. */
async function simulate(seconds: number, senders: { concurrency: number }[], onStep: () => Promise<void> = async () => {}): Promise<Map<string, number>> {
  const waiting: { at: number; done: () => void }[] = [];
  const served = new Map<string, number>();
  w.transport.answer = ({ url }) => new Promise((resolve) => {
    const host = new URL(url).hostname.split(".")[0];
    const done = () => { served.set(host, (served.get(host) ?? 0) + 1); resolve(OK); };
    waiting.push({ at: Date.now() + Number(host.split("-").at(-1)), done });
  });
  let running = senders.length;
  const runs = senders.map(({ concurrency }) => deliverDue(w.deps, { attempts: 1e6, concurrency }).finally(() => { running--; }));
  while (running > 0 && Date.now() < START + seconds * 1000) {
    for (let i = 0; i < 40; i++) await turn();
    await onStep();
    waiting.sort((a, b) => a.at - b.at);
    const next = waiting.shift();
    if (!next) continue;
    vi.setSystemTime(Math.max(Date.now(), next.at));
    next.done();
  }
  const counted = new Map(served);
  await w.db.execute("DELETE FROM webhook_deliveries WHERE state = 'pending'");
  while (running > 0) {
    waiting.splice(0).forEach(({ done }) => done());
    await turn();
  }
  await Promise.all(runs);
  return counted;
}

async function endpoint(project: string, host: string, type: "asset.created" | "asset.deleted", slow = false) {
  const { endpointId } = await w.addEndpoint(project, `https://${host}.example.com/`, [type]);
  if (slow) await w.db.execute("UPDATE webhook_endpoints SET slow_at = ?2 WHERE id = ?1", [endpointId, START]);
  return endpointId;
}

describe("a project with traffic of its own keeps its turn", () => {
  test.each([[false], [true]])("its slow webhook, next to 30 slow projects, with a busy webhook beside it: %s", async (busy) => {
    for (let i = 0; i < 30; i++) {
      await w.addProject(`other${i}`);
      await endpoint(`other${i}`, `o${i}-14000`, "asset.deleted", true);
      await w.addEvents(`other${i}`, 12, "asset.deleted");
    }
    await w.addProject("p");
    await endpoint("p", "cold-14000", "asset.deleted", true);
    await w.addEvents("p", 12, "asset.deleted");
    if (busy) {
      await endpoint("p", "busy-500", "asset.created");
      await w.addEvents("p", 600, "asset.created");
    }
    const served = await simulate(120, [{ concurrency: 20 }]);
    const others = [...served].filter(([host]) => host.startsWith("o")).reduce((sum, [, n]) => sum + n, 0) / 30;
    expect(served.get("cold-14000") ?? 0, `others got ${others.toFixed(1)} on average, busy ${served.get("busy-500")}`).toBeGreaterThanOrEqual(2);
  }, 120_000);

  test.each([[0, 20], [3, 20], [0, 5], [3, 5]])("its quick webhook, with %i slow ones beside it and busy projects around, concurrency %i", async (slow, concurrency) => {
    for (let i = 0; i < 10; i++) {
      await w.addProject(`other${i}`);
      await endpoint(`other${i}`, `o${i}-500`, "asset.created");
      await w.addEvents(`other${i}`, 60, "asset.created");
    }
    await w.addProject("p");
    for (let i = 0; i < slow; i++) await endpoint("p", `slow${i}-14000`, "asset.deleted", true);
    if (slow) await w.addEvents("p", 20, "asset.deleted");
    await endpoint("p", "mine-500", "asset.created");
    await w.addEvents("p", 30, "asset.created");
    const served = await simulate(12, [{ concurrency }]);
    const others = [...served].filter(([host]) => host.startsWith("o")).reduce((sum, [, n]) => sum + n, 0) / 10;
    expect(served.get("mine-500") ?? 0, `others got ${others.toFixed(1)} on average`).toBeGreaterThanOrEqual(5);
  }, 120_000);
});

test("four senders at once keep every limit, and all is sent", async () => {
  const ids = new Map<string, boolean>();
  for (let p = 0; p < 6; p++) {
    await w.addProject(`p${p}`);
    for (let e = 0; e < 5; e++) {
      const slow = (p + e) % 2 === 0;
      ids.set(await endpoint(`p${p}`, `h${p}${e}-${slow ? 3000 + e * 700 : 100 + e * 90}`, "asset.created", slow), slow);
    }
    await w.addEvents(`p${p}`, 12);
  }
  const worst = { endpoint: 0, project: 0, slow: 0 };
  const served = await simulate(3600, Array.from({ length: 4 }, () => ({ concurrency: 7 })), async () => {
    const rows = await w.rows("SELECT endpoint_id AS e, project_id AS p FROM webhook_deliveries WHERE state = 'sending'");
    const most = (keys: unknown[]) => Math.max(0, ...keys.map((k) => keys.filter((other) => other === k).length));
    worst.endpoint = Math.max(worst.endpoint, most(rows.map((r) => r.e)));
    worst.project = Math.max(worst.project, most(rows.map((r) => r.p)));
    worst.slow = Math.max(worst.slow, most(rows.filter((r) => ids.get(String(r.e))).map((r) => r.p)));
  });
  expect(worst).toEqual({ endpoint: 2, project: 4, slow: 3 });
  expect([...served.values()].reduce((a, b) => a + b, 0)).toBe(6 * 5 * 12);
}, 120_000);

const slowAt = async (id: string) => (await w.db.execute("SELECT slow_at FROM webhook_endpoints WHERE id = ?1", [id])).rows[0].slow_at;

test("a name server that never answers makes a webhook slow, and does not count as its failure", async () => {
  await w.addProject("p");
  const id = await endpoint("p", "a-0", "asset.created");
  await w.addEvents("p");
  w.transport.answer = () => { vi.setSystemTime(Date.now() + 15_000); return { error: "dns" }; };
  await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
  expect(await w.rows("SELECT consecutive_failures AS n FROM webhook_endpoints")).toEqual([{ n: 0 }]);
  expect(await slowAt(id)).toBe(START + 15_000);
});

test("a result is saved together with the mark of a slow webhook", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await w.addProject("p");
  const id = await endpoint("p", "a-0", "asset.created");
  await w.addEvents("p");
  w.transport.answer = () => { vi.setSystemTime(Date.now() + 3_000); return OK; };
  await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
  expect(await w.rows("SELECT state FROM webhook_deliveries")).toEqual([{ state: "succeeded" }]);
  expect(await slowAt(id)).toBe(START + 3_000);
});

test("one failed claim does not let a second run go beside the first", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (let p = 0; p < 12; p++) {
    await w.addProject(`p${p}`);
    await endpoint(`p${p}`, `h${p}-0`, "asset.created");
    await w.addEvents(`p${p}`, 4);
  }
  const open: (() => void)[] = [];
  let most = 0;
  w.transport.answer = () => new Promise((resolve) => {
    open.push(() => resolve(OK));
    most = Math.max(most, open.length);
  });
  const claim = w.deps.store.claim.bind(w.deps.store);
  let calls = 0;
  vi.spyOn(w.deps.store, "claim").mockImplementation((...args) => (++calls === 2 ? Promise.reject(new Error("database is busy")) : claim(...args)));
  const waker = new WebhookWaker((woken) => deliverDue(w.deps, { attempts: 100, concurrency: 5 }, woken));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  await waker.send({ kind: "webhook-wake" });
  await vi.waitFor(() => expect(open).toHaveLength(5), { timeout: 10_000 });
  open.shift()!();
  await vi.waitFor(() => expect(calls).toBe(2), { timeout: 10_000 });
  await settle();
  await waker.send({ kind: "webhook-wake" });
  await vi.waitFor(() => expect(open.length).toBeGreaterThan(4), { timeout: 10_000 }).catch(() => {});
  await settle();
  const seen = most;
  w.transport.answer = () => OK;
  open.splice(0).forEach((done) => done());
  await settle();
  expect(seen).toBeLessThanOrEqual(5);
}, 60_000);
