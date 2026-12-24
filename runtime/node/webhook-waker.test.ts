import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { webhookWorld } from "../../adapters/memory/webhook-fixture";
import { deliverDue, type WebhookDeps } from "../../core/webhook/deliver";
import { WebhookWaker } from "./webhook-waker";

const WAKE = { kind: "webhook-wake" } as const;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("a failed attempt is repeated after a minute, with no cron", async () => {
  const w = await webhookWorld();
  await w.addProject("p1");
  await w.addEndpoint("p1", "https://hooks.example.com/");
  await w.addEvents("p1");
  let calls = 0;
  w.transport.answer = () => ({ status: ++calls === 1 ? 500 : 200, retryAfter: null });
  const waker = new WebhookWaker(() => deliverDue(deps, { attempts: 100, concurrency: 5 }));
  const deps: WebhookDeps = { ...w.deps, wake: waker };

  // Signing is real work that fake time does not wait for.
  const states = () => w.rows("SELECT state, attempts FROM webhook_deliveries");
  await waker.send(WAKE);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(async () => expect(await states()).toEqual([{ state: "pending", attempts: 1 }]));
  await vi.advanceTimersByTimeAsync(50_000);
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(25_000);
  await vi.waitFor(async () => expect(await states()).toEqual([{ state: "succeeded", attempts: 2 }]));
});

test("runs never overlap, and a wake during a run causes one more", async () => {
  let active = 0;
  let most = 0;
  let runs = 0;
  const waker = new WebhookWaker(async () => {
    runs++;
    most = Math.max(most, ++active);
    await new Promise((resolve) => setTimeout(resolve, 100));
    active--;
  });
  await waker.send(WAKE);
  await vi.advanceTimersByTimeAsync(10);
  for (let i = 0; i < 5; i++) await waker.send(WAKE);
  await vi.advanceTimersByTimeAsync(1000);
  expect([runs, most]).toEqual([2, 1]);
});

test("a run that fails does not stop the next one", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  let runs = 0;
  const waker = new WebhookWaker(async () => {
    if (++runs === 1) throw new Error("database is locked");
  });
  await waker.send(WAKE);
  await vi.advanceTimersByTimeAsync(1);
  await waker.send(WAKE);
  await vi.advanceTimersByTimeAsync(1);
  expect(runs).toBe(2);
  expect(errors).toHaveBeenCalledTimes(1);
});

test("a waiting timer does not keep the process alive", async () => {
  vi.useRealTimers();
  const unref = vi.spyOn(Object.getPrototypeOf(setTimeout(() => {}, 0)) as NodeJS.Timeout, "unref");
  await new WebhookWaker(async () => {}).send(WAKE, { delaySeconds: 60 });
  expect(unref).toHaveBeenCalledTimes(1);
});
