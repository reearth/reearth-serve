import { afterEach, expect, test, vi } from "vitest";
import { deliverDue } from "../../core/webhook/deliver";
import { DohAddressResolver } from "../doh/addresses";
import { webhookWorld } from "../memory/webhook-fixture";
import { CloudflareWebhookTransport } from "./webhook-transport";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

afterEach(() => { vi.unstubAllGlobals(); });

/** `fetch` as Workers documents it: a seventh connection waits until one of six is free. Names under `stuck` are looked up for 3 seconds. */
function sixConnections() {
  let open = 0;
  const queue: (() => void)[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    if (open === 6) await new Promise<void>((resolve) => queue.push(resolve));
    else open++;
    try {
      const url = new URL(input);
      if (url.hostname !== "dns.example") return new Response("ok");
      const stuck = url.searchParams.get("name")!.includes("stuck");
      await new Promise((resolve) => setTimeout(resolve, stuck ? 3_000 : 20));
      return Response.json(stuck ? { Status: 2 } : { Status: 0, Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "8.8.8.8" }] : [] });
    } finally {
      const next = queue.shift();
      if (next) next(); else open--;
    }
  });
}

test.each([[0], [2], [4]])("a quick webhook stays quick next to %i webhooks of other projects whose names take 3 seconds to look up", async (stuck) => {
  sixConnections();
  const w = await webhookWorld();
  for (let i = 0; i < stuck; i++) {
    await w.addProject(`other${i}`);
    const { endpointId } = await w.addEndpoint(`other${i}`, `https://stuck${i}.example.com/`);
    await w.db.execute("UPDATE webhook_endpoints SET slow_at = ?2 WHERE id = ?1", [endpointId, Date.now()]);
    await w.addEvents(`other${i}`);
  }
  await w.addProject("mine");
  const { endpointId } = await w.addEndpoint("mine", "https://quick.example.com/");
  await w.addEvents("mine");
  await w.db.execute("UPDATE webhook_endpoints SET last_claimed_at = 1 WHERE id = ?1", [endpointId]);
  const transport = new CloudflareWebhookTransport(new DohAddressResolver("https://dns.example/"), new Set());
  await deliverDue({ ...w.deps, transport }, { attempts: 100, concurrency: 5 });
  const { rows } = await w.db.execute("SELECT d.state, w.slow_at IS NOT NULL AS slow FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id = d.endpoint_id WHERE w.id = ?1", [endpointId]);
  expect(rows).toEqual([{ state: "succeeded", slow: 0 }]);
}, 30_000);
