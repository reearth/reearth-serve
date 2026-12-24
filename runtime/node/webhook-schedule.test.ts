import { afterEach, expect, test, vi } from "vitest";
import { webhookWorld } from "../../adapters/memory/webhook-fixture";
import { deliverDue, type WebhookDeps } from "../../core/webhook/deliver";
import { WebhookService } from "../../core/webhook/service";
import type { AttemptOutcome } from "../../core/webhook/transport";
import { runCron } from "./cron";
import { buildNodeRuntime } from "./deps";
import { WebhookWaker } from "./webhook-waker";

const OK: AttemptOutcome = { status: 200, retryAfter: null };
const settled = async () => { for (let i = 0; i < 50; i++) await new Promise((resolve) => setTimeout(resolve, 2)); };
afterEach(() => vi.restoreAllMocks());

test("an event is sent at once while another project's receiver holds a request open", async () => {
  const w = await webhookWorld();
  await w.addProject("p1");
  await w.addProject("p2");
  await w.addEndpoint("p1", "https://slow.example.com/");
  await w.addEndpoint("p2", "https://healthy.example.com/");
  let release = () => {};
  w.transport.answer = ({ url }) => (url.includes("slow") ? new Promise((resolve) => { release = () => resolve(OK); }) : OK);
  const waker = new WebhookWaker((woken) => deliverDue(deps, { attempts: 1000, concurrency: 20 }, woken));
  const deps: WebhookDeps = { ...w.deps, wake: waker };
  await w.addEvents("p1");
  await waker.send({ kind: "webhook-wake" });
  await settled();
  await w.addEvents("p2");
  await waker.send({ kind: "webhook-wake" });
  await settled();
  const urls = w.transport.sent.map((s) => s.url);
  release();
  await settled();
  expect(w.transport.sent.map((s) => s.url)).toContain("https://healthy.example.com/");
  expect(urls).toContain("https://healthy.example.com/");
});

test("a slow receiver does not keep the cron from its other work", async () => {
  const runtime = buildNodeRuntime({
    BASE_URL: "http://localhost:3000", SQLITE_PATH: ":memory:", INTERNAL_API_SECRET: "x".repeat(32),
    WEBHOOK_SECRET_KEYS: JSON.stringify({ active: "k", keys: { k: Buffer.alloc(32, 1).toString("base64") } }),
  });
  const webhooks = runtime.deps.webhooks!;
  let release = () => {};
  let sent = 0;
  webhooks.transport = {
    checkAddress: async () => null,
    send: () => { sent++; return new Promise((resolve) => { release = () => resolve(OK); }); },
  };
  await runtime.deps.projects.save({ id: "p1", name: "P", createdAt: 1, updatedAt: 1, ownerId: "u1" });
  const service = new WebhookService(webhooks);
  const made = await service.create("p1", { url: "https://slow.example.com/", events: ["asset.created"], description: null }, { type: "system" });
  if (!made.ok) throw new Error(made.reason);
  await service.test({ projectId: "p1", endpointId: made.value.endpoint.id }, "asset.created");

  await runCron(runtime);
  await settled();
  expect(sent).toBe(1);
  release();
});
