import { createSocket, type Socket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import { webhookWorld } from "../../adapters/memory/webhook-fixture";
import { deliverDue, type WebhookDeps } from "../../core/webhook/deliver";
import { resolvePublic, type AttemptOutcome } from "../../core/webhook/transport";
import { SystemAddressResolver } from "./webhook-transport";
import { WebhookWaker } from "./webhook-waker";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const OK: AttemptOutcome = { status: 200, retryAfter: null };
const WAKE = { kind: "webhook-wake" } as const;
const settled = async (ms = 100) => { await new Promise((resolve) => setTimeout(resolve, ms)); };
let dns: Socket | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  dns?.close();
  dns = undefined;
});

async function nodeWorld() {
  const w = await webhookWorld();
  const waker = new WebhookWaker((woken) => deliverDue(deps, { attempts: 1000, concurrency: 20 }, woken));
  const deps: WebhookDeps = { ...w.deps, wake: waker };
  return { w, waker, deps };
}

test("deliveries left by a crash are released while another project keeps a run going", async () => {
  const { w, waker } = await nodeWorld();
  await w.addProject("p1");
  await w.addProject("p2");
  await w.addEndpoint("p1", "https://slow.example.com/");
  await w.addEndpoint("p2", "https://healthy.example.com/");
  await w.addEvents("p2", 2);
  // What a sender that crashed leaves: held for a minute from the claim.
  await w.db.execute("UPDATE webhook_deliveries SET state = 'sending', attempts = 1, lease_token = 'gone', lease_until = ?1", [Date.now() + 100]);
  const held: (() => void)[] = [];
  w.transport.answer = ({ url }) => (url.includes("slow") ? new Promise((resolve) => { held.push(() => resolve(OK)); }) : OK);
  await w.addEvents("p1");
  await waker.send(WAKE);
  await settled(300);
  await w.addEvents("p2");
  // Two ticks of the cron, both after the lease has ended.
  for (let i = 0; i < 2; i++) {
    await waker.send(WAKE);
    await settled();
  }
  const during = await w.rows("SELECT state, COUNT(*) AS n FROM webhook_deliveries d WHERE project_id = 'p2' GROUP BY state ORDER BY state");
  held.forEach((done) => done());
  await settled(300);
  const after = await w.rows("SELECT state, COUNT(*) AS n FROM webhook_deliveries d WHERE project_id = 'p2' GROUP BY state ORDER BY state");
  expect(after).toEqual([{ state: "pending", n: 2 }, { state: "succeeded", n: 1 }]);
  expect(during).toEqual([{ state: "pending", n: 2 }, { state: "succeeded", n: 1 }]);
});

test("many wakes at any moment lose nothing, make no busy loop, and the run ends", async () => {
  const { w, waker, deps } = await nodeWorld();
  let claims = 0;
  const claim = deps.store.claim.bind(deps.store);
  deps.store.claim = (now, limit) => { claims++; return claim(now, limit); };
  for (let p = 0; p < 5; p++) {
    await w.addProject(`p${p}`);
    await w.addEndpoint(`p${p}`, `https://e${p}.example.com/`);
  }
  w.transport.answer = async () => { await settled(Math.random() * 10); return OK; };
  for (let i = 0; i < 100; i++) {
    await w.addEvents(`p${i % 5}`);
    await waker.send(WAKE);
    if (i % 7 === 0) await settled(Math.random() * 15);
  }
  await settled(1500);
  expect(await w.rows("SELECT state, COUNT(*) AS n FROM webhook_deliveries GROUP BY state")).toEqual([{ state: "succeeded", n: 100 }]);
  expect(claims).toBeLessThan(450);
  const idle = claims;
  await settled(300);
  expect(claims).toBe(idle);
});

/** A name server on this machine. `answer` gives the response code and the records, or nothing at all. */
async function nameServer(answer: (name: string, type: number) => { rcode: number; records: { type: number; data: Buffer }[] } | null) {
  const asked: string[] = [];
  const socket = createSocket("udp4");
  dns = socket;
  socket.on("message", (query, from) => {
    const labels: string[] = [];
    let at = 12;
    while (query[at] !== 0) {
      labels.push(query.subarray(at + 1, at + 1 + query[at]).toString());
      at += 1 + query[at];
    }
    const type = query.readUInt16BE(at + 1);
    asked.push(`${labels.join(".")} ${type}`);
    const reply = answer(labels.join("."), type);
    if (!reply) return;
    const header = Buffer.from(query.subarray(0, 12));
    header.writeUInt16BE(0x8180 | reply.rcode, 2);
    header.writeUInt16BE(reply.records.length, 6);
    header.writeUInt32BE(0, 8);
    const records = reply.records.map(({ type: recordType, data }) => {
      const head = Buffer.alloc(12);
      head.writeUInt16BE(0xc00c, 0);
      head.writeUInt16BE(recordType, 2);
      head.writeUInt16BE(1, 4);
      head.writeUInt32BE(1, 6);
      head.writeUInt16BE(data.length, 10);
      return Buffer.concat([head, data]);
    });
    socket.send(Buffer.concat([header, query.subarray(12, at + 5), ...records]), from.port, from.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const server = `127.0.0.1:${(socket.address() as AddressInfo).port}`;
  const { resolve4, resolve6 } = Resolver.prototype as Record<"resolve4" | "resolve6", (name: string) => Promise<string[]>>;
  vi.spyOn(Resolver.prototype, "resolve4").mockImplementation(function (this: Resolver, name: string) {
    this.setServers([server]);
    return resolve4.call(this, name);
  } as never);
  vi.spyOn(Resolver.prototype, "resolve6").mockImplementation(function (this: Resolver, name: string) { return resolve6.call(this, name); } as never);
  return asked;
}

const check = (name: string, ms = 5000) => resolvePublic(new SystemAddressResolver(new Set()), new Set(), name, AbortSignal.timeout(ms));

test("the resolver of Node: answers, absent names, failures, mixed answers", async () => {
  const v4 = (...bytes: number[]) => ({ type: 1, data: Buffer.from(bytes) });
  const asked = await nameServer((name, type) => {
    if (name === "absent.example.com") return { rcode: 3, records: [] };
    if (name === "broken.example.com") return { rcode: 2, records: [] };
    if (name === "half.example.com") return type === 1 ? { rcode: 0, records: [v4(8, 8, 8, 8)] } : { rcode: 2, records: [] };
    if (name === "mixed.example.com") return { rcode: 0, records: type === 1 ? [v4(8, 8, 8, 8), v4(10, 0, 0, 1)] : [] };
    return { rcode: 0, records: type === 1 ? [v4(8, 8, 8, 8)] : [] };
  });
  expect(await check("good.example.com")).toEqual({ addresses: ["8.8.8.8"] });
  expect(await check("absent.example.com")).toEqual({ error: "refused_address" });
  expect(await check("mixed.example.com")).toEqual({ error: "refused_address" });
  expect(await check("broken.example.com")).toEqual({ error: "dns" });
  expect(await check("half.example.com")).toEqual({ error: "dns" });
  // No search domain is added.
  expect(asked.every((line) => /^[a-z]+\.example\.com (1|28)$/.test(line))).toBe(true);
}, 30_000);

test("a name server that never answers is given up at the time limit, and holds no thread", async () => {
  await nameServer(() => null);
  const cancel = vi.spyOn(Resolver.prototype, "cancel");
  const startedAt = Date.now();
  const lookups = Array.from({ length: 50 }, () => check("silent.example.com", 700));
  const threadWork = Date.now();
  await crypto.subtle.digest("SHA-256", new Uint8Array(10));
  const { stat } = await import("node:fs/promises");
  await stat(".");
  const waited = Date.now() - threadWork;
  expect(await Promise.all(lookups)).toEqual(Array(50).fill({ error: "dns" }));
  expect(waited).toBeLessThan(400);
  expect(Date.now() - startedAt).toBeLessThan(3000);
  expect(cancel).toHaveBeenCalledTimes(50);
}, 20_000);

test("/etc/hosts counts only for a host the operator allows", async () => {
  const asked = await nameServer(() => ({ rcode: 3, records: [] }));
  const signal = AbortSignal.timeout(5000);
  expect(await new SystemAddressResolver(new Set(["localhost"])).resolve("localhost", signal)).toContain("127.0.0.1");
  expect(asked).toEqual([]);
});
