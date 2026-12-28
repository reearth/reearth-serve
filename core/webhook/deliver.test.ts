import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { deliverDue } from "./deliver";
import { DELIVERY_LEASE_MS, MAX_IN_FLIGHT_PER_ENDPOINT, RETRY_DELAYS_MS } from "./model";
import { secretBox, USER, webhookWorld, type Sent, type WebhookWorld, webhookHousekeeping } from "../../adapters/memory/webhook-fixture";
import { webhookUpkeep } from "./housekeeping";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const START = Date.UTC(2026, 11, 24);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BUDGET = { attempts: 1000, concurrency: 5 };
const HOOK = "https://hooks.example.com/a?token=1";

let w: WebhookWorld;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  w = await webhookWorld();
  await w.addProject("p1");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const deliveries = () => w.rows("SELECT * FROM webhook_deliveries ORDER BY created_at, rowid");
const endpoints = () => w.rows("SELECT * FROM webhook_endpoints ORDER BY created_at, rowid");
const eventsOf = (type: string) => w.rows(`SELECT * FROM events WHERE type = '${type}'`);

function signedWith(sent: Sent, secret: string): boolean {
  const mac = createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64"))
    .update(`${sent.headers["webhook-id"]}.${sent.headers["webhook-timestamp"]}.${sent.body}`).digest("base64");
  return sent.headers["webhook-signature"].split(" ").includes(`v1,${mac}`);
}

describe("a delivery", () => {
  test.each([
    ["asset.access.changed", "asset.access_changed", { from: "public", to: "restricted" }],
    ["asset.active_version.changed", "asset.active_version_changed", { from: null, to: "0000000000000001" }],
  ] as const)("a pending %s test and its retry carry the complete sample", async (old, type, change) => {
    const owner = await w.addEndpoint("p1", HOOK);
    await w.service.test(owner, "asset.created");
    await w.db.execute("UPDATE webhook_deliveries SET event_type = ?1", [old]);
    w.transport.answer = () => ({ status: 500, retryAfter: null });
    await deliverDue(w.deps, BUDGET);
    const [row] = await deliveries();
    vi.setSystemTime(Number(row.next_attempt_at));
    await deliverDue(w.deps, BUDGET);
    expect(w.transport.sent).toHaveLength(2);
    for (const sent of w.transport.sent) {
      expect(sent.headers["webhook-id"]).toBe(row.id);
      expect(JSON.parse(sent.body)).toMatchObject({ type, test: true, data: { assetId: "0000000000000000", ...change } });
    }
  });

  test("carries the event, signed, and succeeds on any 2xx", async () => {
    const { secret } = await w.addEndpoint("p1", HOOK);
    const [eventId] = await w.addEvents("p1");
    w.transport.answer = () => ({ status: 204, retryAfter: null });
    expect(await deliverDue(w.deps, BUDGET)).toEqual({ attempted: 1 });

    const [sent] = w.transport.sent;
    const [row] = await deliveries();
    expect(sent.url).toBe(HOOK);
    expect(sent.headers["webhook-id"]).toBe(row.id);
    expect(sent.headers["webhook-timestamp"]).toBe(String(START / 1000));
    expect(signedWith(sent, secret)).toBe(true);
    const [actor] = await w.rows("SELECT id FROM event_actors");
    expect(JSON.parse(sent.body)).toEqual({
      id: eventId, type: "asset.created", schemaVersion: 1, timestamp: "2026-12-24T00:00:00.000Z", projectId: "p1",
      actor: { type: "user", id: actor.id }, data: { assetId: "asset-1" },
    });
    expect(row).toMatchObject({ state: "succeeded", attempts: 1, http_status: 204, error: null, lease_token: null });
    expect(await deliverDue(w.deps, BUDGET)).toEqual({ attempted: 0 });
  });

  test("is tried five times with growing delays, keeps its ID, and is signed again each time", async () => {
    const { secret } = await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1");
    w.transport.answer = () => ({ status: 500, retryAfter: null });
    await deliverDue(w.deps, BUDGET);
    for (const delay of RETRY_DELAYS_MS) {
      const [{ next_attempt_at: next }] = await deliveries();
      expect(Number(next) - Date.now()).toBeGreaterThanOrEqual(delay);
      expect(Number(next) - Date.now()).toBeLessThanOrEqual(delay * 1.2);
      const wake = w.wakes[w.wakes.length - 1]!;
      expect(wake * 1000).toBeGreaterThan(Number(next) - Date.now());
      expect(wake * 1000).toBeLessThanOrEqual(Number(next) - Date.now() + 2000);
      later(delay - 1);
      expect(await deliverDue(w.deps, BUDGET)).toEqual({ attempted: 0 });
      vi.setSystemTime(Number(next));
      expect(await deliverDue(w.deps, BUDGET)).toEqual({ attempted: 1 });
    }
    expect(w.transport.sent).toHaveLength(5);
    expect(new Set(w.transport.sent.map((s) => s.headers["webhook-id"])).size).toBe(1);
    expect(new Set(w.transport.sent.map((s) => s.body)).size).toBe(1);
    expect(new Set(w.transport.sent.map((s) => s.headers["webhook-timestamp"])).size).toBe(5);
    expect(w.transport.sent.every((s) => signedWith(s, secret))).toBe(true);
    expect(await deliveries()).toMatchObject([{ state: "dead", attempts: 5, http_status: 500, error: "http_status" }]);
    later(30 * DAY);
    expect(await deliverDue(w.deps, BUDGET)).toEqual({ attempted: 0 });
  });

  test.each<[string, string | null, number, number]>([
    ["seconds", "600", 10 * MINUTE, 10 * MINUTE],
    ["an HTTP date", new Date(START + 2 * HOUR).toUTCString(), 2 * HOUR, 2 * HOUR],
    ["more than the cap", "999999999", 6 * HOUR, 6 * HOUR],
    ["shorter than the delay", "1", MINUTE, 1.2 * MINUTE],
    ["a date in the past", new Date(START - DAY).toUTCString(), MINUTE, 1.2 * MINUTE],
    ["nonsense", "soon", MINUTE, 1.2 * MINUTE],
    ["a negative number", "-5", MINUTE, 1.2 * MINUTE],
  ])("Retry-After as %s", async (_what, retryAfter, least, most) => {
    await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1");
    w.transport.answer = () => ({ status: 429, retryAfter });
    await deliverDue(w.deps, BUDGET);
    const [{ next_attempt_at: next }] = await deliveries();
    expect(Number(next) - START).toBeGreaterThanOrEqual(least);
    expect(Number(next) - START).toBeLessThanOrEqual(most);
  });

  test("records why it failed, and no duration when nothing was sent", async () => {
    await w.addEndpoint("p1", HOOK);
    for (const [outcome, expected] of [
      [{ status: 302, retryAfter: null }, { error: "redirect", http_status: 302, duration_ms: 0 }],
      [{ status: 404, retryAfter: null }, { error: "http_status", http_status: 404, duration_ms: 0 }],
      [{ error: "tls" as const }, { error: "tls", http_status: null, duration_ms: 0 }],
      [{ error: "refused_address" as const }, { error: "refused_address", http_status: null, duration_ms: null }],
      [{ error: "dns" as const }, { error: "dns", http_status: null, duration_ms: null }],
    ] as const) {
      await w.addEvents("p1");
      w.transport.answer = () => outcome;
      await deliverDue(w.deps, BUDGET);
      const rows = await deliveries();
      expect(rows[rows.length - 1]).toMatchObject({ state: "pending", ...expected });
      later(1);
    }
  });

  test("checks the URL again at every attempt", async () => {
    await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1");
    await deliverDue({ ...w.deps, policy: async () => null }, BUDGET);
    expect(await deliveries()).toMatchObject([{ state: "pending", error: "refused_url" }]);
    expect(w.transport.sent).toEqual([]);
  });

  test("ends when its event is gone", async () => {
    await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1");
    await w.db.execute("DELETE FROM events");
    await deliverDue(w.deps, BUDGET);
    expect(await deliveries()).toMatchObject([{ state: "dead", error: "event_missing" }]);
    expect(await endpoints()).toMatchObject([{ consecutive_failures: 0 }]);
  });

  test("fails without harm to the endpoint, or to other deliveries, when its secret cannot be read", async () => {
    await w.addEndpoint("p1", HOOK);
    await w.addEndpoint("p1", "https://other.example.com/");
    await w.db.execute("UPDATE webhook_endpoints SET secret = 'damaged' WHERE url = ?1", [HOOK]);
    await w.addEvents("p1");
    await deliverDue(w.deps, BUDGET);
    expect((await deliveries()).map((d) => d.error).sort()).toEqual([null, "secret_unavailable"]);
    expect(w.transport.sent.map((s) => s.url)).toEqual(["https://other.example.com/"]);
    expect((await endpoints()).map((e) => e.consecutive_failures)).toEqual([0, 0]);
  });

  test("is not sent for a deleted project, and housekeeping removes it", async () => {
    await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1");
    await w.db.execute("DELETE FROM projects");
    expect(await deliverDue(w.deps, BUDGET)).toEqual({ attempted: 0 });
    await webhookHousekeeping(w.deps);
    expect([await deliveries(), await endpoints()]).toEqual([[], []]);
  });
});

describe("senders", () => {
  test("two processes at once send every attempt exactly once", async () => {
    vi.useRealTimers();
    const dir = mkdtempSync(join(tmpdir(), "webhooks-"));
    try {
      const path = join(dir, "db.sqlite");
      const one = await webhookWorld({ db: createSqliteClient(path) });
      const two = await webhookWorld({ db: createSqliteClient(path) });
      for (const project of ["p1", "p2", "p3", "p4"]) {
        await one.addProject(project);
        await one.addEndpoint(project, HOOK);
        await one.addEvents(project, 10);
      }
      for (const { transport } of [one, two]) {
        transport.answer = async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return { status: 500, retryAfter: null };
        };
      }
      await Promise.all([one, two, one, two].map(({ deps }) => deliverDue(deps, BUDGET)));

      const ids = [...one.transport.sent, ...two.transport.sent].map((s) => s.headers["webhook-id"]);
      expect(ids).toHaveLength(40);
      expect(new Set(ids).size).toBe(40);
      expect(one.transport.sent.length).toBeGreaterThan(0);
      expect(two.transport.sent.length).toBeGreaterThan(0);
      expect(await one.rows("SELECT DISTINCT state, attempts FROM webhook_deliveries")).toEqual([{ state: "pending", attempts: 1 }]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("a claim that finds the row taken gets nothing", async () => {
    await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1");
    expect(await w.deps.store.claim(Date.now(), 10)).toHaveLength(1);
    expect(await w.deps.store.claim(Date.now(), 10)).toEqual([]);
  });

  test("endpoints that never answer hold a few slots each, and another project is still served", async () => {
    await w.addProject("p2");
    await w.addEndpoint("p1", "https://stuck.example.com/");
    await w.addEvents("p1", 200);
    later(MINUTE);
    await w.addEndpoint("p2", HOOK);
    await w.addEvents("p2", 20);

    let release = () => {};
    const stuck = new Promise<void>((resolve) => { release = resolve; });
    w.transport.answer = async ({ url }) => {
      if (url.includes("stuck")) await stuck;
      return { status: 200, retryAfter: null };
    };
    const run = deliverDue(w.deps, { attempts: 40, concurrency: 3 });
    const served = () => w.transport.sent.filter((s) => s.url === HOOK).length;
    await vi.waitFor(() => expect(served()).toBe(20), 20_000);
    expect(w.transport.sent.length - served()).toBe(MAX_IN_FLIGHT_PER_ENDPOINT);
    release();
    await run;
  }, 30_000);

  test("many stuck endpoints with old backlogs take turns with a new one", async () => {
    for (let i = 0; i < 10; i++) await w.addEndpoint("p1", `https://stuck.example.com/${i}`);
    await w.addEvents("p1", 20);
    later(MINUTE);
    await w.addProject("p2");
    await w.addEndpoint("p2", HOOK);
    await w.addEvents("p2", 1);
    later(1);
    w.transport.answer = () => { later(1); return { status: 200, retryAfter: null }; };
    await deliverDue(w.deps, { attempts: 11, concurrency: 1 });
    expect(new Set(w.transport.sent.map((s) => s.url)).size).toBe(11);
  });

  test("a sender that vanished has used its attempt; the fifth one is the last", async () => {
    await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1");
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await w.deps.store.claim(Date.now(), 1)).toMatchObject([{ attempts: attempt }]);
      later(DELIVERY_LEASE_MS - 1);
      await deliverDue(w.deps, BUDGET);
      expect(await deliveries()).toMatchObject([{ state: "sending" }]);
      later(1);
      await deliverDue(w.deps, BUDGET);
      const [row] = await deliveries();
      expect(row).toMatchObject({ state: attempt < 5 ? "pending" : "dead", attempts: attempt, error: "lease_expired" });
      if (attempt < 5) {
        expect(row.next_attempt_at).toBe(Date.now() + RETRY_DELAYS_MS[attempt - 1]);
        expect(w.wakes[w.wakes.length - 1]).toBe(RETRY_DELAYS_MS[attempt - 1] / 1000 + 1);
        vi.setSystemTime(Number(row.next_attempt_at));
      }
    }
    expect(w.transport.sent).toEqual([]);
  });

  test("a result that arrives after the lease ran out changes nothing", async () => {
    await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1");
    const [late] = await w.deps.store.claim(Date.now(), 1);
    later(DELIVERY_LEASE_MS);
    await deliverDue(w.deps, BUDGET);
    const before = [await deliveries(), await endpoints()];
    const failed = { result: "failed", error: "http_status", httpStatus: 410, durationMs: 1, retryAt: null, countsAgainstEndpoint: true, gone: true } as const;
    await w.deps.store.settle(late, HOOK, failed, Date.now());
    await w.deps.store.settle(late, HOOK, { result: "succeeded", httpStatus: 200, durationMs: 1 }, Date.now());
    expect([await deliveries(), await endpoints()]).toEqual(before);
  });

  test("a spent budget asks for another run", async () => {
    await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1", 5);
    w.wakes.length = 0;
    expect(await deliverDue(w.deps, { attempts: 3, concurrency: 2 })).toEqual({ attempted: 3 });
    expect(w.wakes).toEqual([undefined]);
    expect(await deliverDue(w.deps, { attempts: 3, concurrency: 2 })).toEqual({ attempted: 2 });
  });

  test("a wake that fails, or an unexpected error, stops neither the run nor the other deliveries", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1", 2);
    let calls = 0;
    w.transport.answer = () => {
      if (++calls === 1) throw new Error("bug");
      return { status: 500, retryAfter: null };
    };
    w.deps.wake.send = async () => { throw new Error("queue down"); };
    await deliverDue(w.deps, BUDGET);
    expect((await deliveries()).map((d) => d.state).sort()).toEqual(["pending", "sending"]);
    expect(JSON.stringify([...errors.mock.calls, ...warnings.mock.calls])).not.toContain("token=1");
  });
});

describe("disabling", () => {
  test("410 disables the endpoint at once, ends what it is owed, and is an event", async () => {
    await w.addEndpoint("p1", HOOK, ["*"]);
    await w.addEndpoint("p1", "https://watcher.example.com/", ["webhook.disabled"]);
    await w.addEvents("p1", 3);
    w.transport.answer = ({ url }) => ({ status: url === HOOK ? 410 : 200, retryAfter: null });
    await deliverDue(w.deps, { attempts: 1, concurrency: 1 });

    expect(await endpoints()).toMatchObject([{ enabled: 0, disabled_reason: "gone" }, { enabled: 1 }]);
    const [event] = await eventsOf("webhook.disabled");
    expect(event).toMatchObject({ actor_type: "system", actor_id: null });
    expect(JSON.parse(String(event.data))).toEqual({ endpointId: (await endpoints())[0].id, reason: "gone" });
    expect((await deliveries()).filter((d) => d.error === "http_status")).toMatchObject([{ state: "dead", http_status: 410 }]);
    await webhookUpkeep(w.deps.store);
    expect((await w.rows("SELECT DISTINCT d.state FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id = d.endpoint_id WHERE w.enabled = 0"))).toEqual([{ state: "dead" }]);

    await deliverDue(w.deps, BUDGET);
    expect(w.transport.sent.map((s) => s.url)).toEqual([HOOK, "https://watcher.example.com/"]);
  });

  test("50 failures in a row disable it only once they span 24 hours, and one success starts over", async () => {
    await w.addEndpoint("p1", HOOK);
    w.transport.answer = () => ({ status: 500, retryAfter: null });
    const fail = async (count: number) => {
      await w.addEvents("p1", count);
      await deliverDue(w.deps, { attempts: count, concurrency: 1 });
      await w.db.execute("DELETE FROM webhook_deliveries");
    };
    await fail(60);
    expect(await endpoints()).toMatchObject([{ enabled: 1, consecutive_failures: 60, failing_since: START }]);

    w.transport.answer = () => ({ status: 200, retryAfter: null });
    await fail(1);
    expect(await endpoints()).toMatchObject([{ consecutive_failures: 0, failing_since: null }]);

    w.transport.answer = () => ({ status: 500, retryAfter: null });
    await fail(1);
    later(DAY);
    await fail(48);
    expect(await endpoints()).toMatchObject([{ enabled: 1, consecutive_failures: 49 }]);
    await fail(1);
    expect(await endpoints()).toMatchObject([{ enabled: 0, disabled_reason: "failures", consecutive_failures: 50 }]);
    expect(await eventsOf("webhook.disabled")).toHaveLength(1);
  });

  test("an attempt under way when the endpoint is disabled is its last", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1");
    w.transport.answer = async () => {
      await w.service.update("p1", endpointId, { enabled: false }, USER);
      return { status: 500, retryAfter: null };
    };
    await deliverDue(w.deps, BUDGET);
    expect(await deliveries()).toMatchObject([{ state: "dead", error: "endpoint_disabled", attempts: 1 }]);
  });

  test("a lost attempt of a disabled endpoint ends too", async () => {
    const { endpointId } = await w.addEndpoint("p1", HOOK);
    await w.addEvents("p1");
    await w.deps.store.claim(Date.now(), 1);
    await w.service.update("p1", endpointId, { enabled: false }, USER);
    later(DELIVERY_LEASE_MS);
    await deliverDue(w.deps, BUDGET);
    expect(await deliveries()).toMatchObject([{ state: "dead", error: "endpoint_disabled" }]);
  });
});

describe("secrets over time", () => {
  test("both secrets sign for 24 hours after a rotation, then only the new one, and the old one is erased", async () => {
    const { endpointId, secret: old } = await w.addEndpoint("p1", HOOK);
    const { secret } = (await w.service.rotateSecret("p1", endpointId, USER))!;
    expect(secret).not.toBe(old);
    await w.addEvents("p1");
    await deliverDue(w.deps, BUDGET);
    expect([signedWith(w.transport.sent[0], old), signedWith(w.transport.sent[0], secret)]).toEqual([true, true]);

    later(DAY);
    await w.addEvents("p1");
    await deliverDue(w.deps, BUDGET);
    expect([signedWith(w.transport.sent[1], old), signedWith(w.transport.sent[1], secret)]).toEqual([false, true]);
    expect((await endpoints())[0].previous_secret).not.toBeNull();
    await webhookHousekeeping(w.deps);
    expect(await endpoints()).toMatchObject([{ previous_secret: null, previous_secret_until: null }]);
  });

  test("housekeeping seals every secret with the active key, so the old key can go", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { endpointId, secret: old } = await w.addEndpoint("p1", HOOK);
    const { secret } = (await w.service.rotateSecret("p1", endpointId, USER))!;
    expect(await webhookHousekeeping({ ...w.deps, secrets: secretBox(2, 1) })).toEqual({ expired: 0, deleted: 0, resealed: 2, unreadable: 0 });
    expect(await webhookHousekeeping({ ...w.deps, secrets: secretBox(2, 1) })).toEqual({ expired: 0, deleted: 0, resealed: 0, unreadable: 0 });
    await w.addEvents("p1");
    await deliverDue({ ...w.deps, secrets: secretBox(2) }, BUDGET);
    expect([signedWith(w.transport.sent[0], old), signedWith(w.transport.sent[0], secret)]).toEqual([true, true]);
    expect(await webhookHousekeeping({ ...w.deps, secrets: secretBox(3) })).toEqual({ expired: 0, deleted: 0, resealed: 0, unreadable: 2 });
    expect(warnings).toHaveBeenCalledTimes(1);
  });
});

test("housekeeping keeps deliveries for 30 days", async () => {
  await w.addEndpoint("p1", HOOK);
  await w.addEvents("p1");
  await w.db.execute(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1199)
    INSERT INTO webhook_deliveries (id, endpoint_id, project_id, event_id, event_type, kind, state, next_attempt_at, created_at, updated_at)
    SELECT 'whd_' || i, endpoint_id, project_id, 'evt_' || i, event_type, kind, CASE i % 2 WHEN 0 THEN 'dead' ELSE 'succeeded' END, 0, created_at, 0
      FROM n, webhook_deliveries WHERE state = 'pending'`);
  later(30 * DAY);
  expect((await webhookHousekeeping(w.deps)).deleted).toBe(0);
  later(1);
  expect((await webhookHousekeeping(w.deps)).deleted).toBe(1200);
  expect(await deliveries()).toEqual([]);
});
