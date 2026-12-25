import { beforeEach, expect, test, vi } from "vitest";
import type { RequestLimits } from "./port";
import { takeAll } from "./usecase";
import { buildNodeRuntime } from "../../runtime/node/deps";

const A = { key: "a", limit: 1, windowMs: 1000 };
const B = { key: "b", limit: 1, windowMs: 1000 };
let limits: RequestLimits;
beforeEach(() => {
  limits = buildNodeRuntime({}).deps.requestLimits;
  vi.spyOn(console, "error").mockImplementation(() => {});
  return () => { vi.restoreAllMocks(); };
});

test("a count that throws gives back the ones before it and is still an error", async () => {
  const take = limits.take.bind(limits);
  vi.spyOn(limits, "take").mockImplementation(async (rule, now) => {
    if (rule === B) throw new Error("database is locked");
    return take(rule, now);
  });
  await expect(takeAll(limits, [A, B], 0)).rejects.toThrow("database is locked");
  expect(await take(A, 1)).toMatchObject({ ok: true });
});

test("one refund that fails does not keep the others from being given back", async () => {
  const taken = await takeAll(limits, [A, B], 0);
  if (!taken.ok) throw new Error("refused");
  vi.spyOn(limits, "refund").mockRejectedValueOnce(new Error("database is locked"));
  await expect(taken.refund()).rejects.toThrow("database is locked");
  expect((await limits.take(A, 1)).ok).toBe(false);
  expect((await limits.take(B, 1)).ok).toBe(true);
});

test("a refusal stays a refusal when giving back fails", async () => {
  await limits.take(B, 0);
  vi.spyOn(limits, "refund").mockRejectedValue(new Error("database is locked"));
  expect(await takeAll(limits, [A, B], 0)).toEqual({ ok: false, retryAfterSeconds: 1 });
});

test("a refund changes only the window it was taken in, and never goes below zero", async () => {
  const rule = { ...A, limit: 2 };
  const first = await limits.take(rule, 0);
  if (!first.ok) throw new Error("refused");
  await limits.take(rule, 1000);
  await limits.take(rule, 1001);
  await limits.refund(first.grant);
  expect((await limits.take(rule, 1002)).ok).toBe(false);

  const other = await limits.take(B, 0);
  if (!other.ok) throw new Error("refused");
  for (let i = 0; i < 3; i++) await limits.refund(other.grant);
  expect((await limits.take(B, 0)).ok).toBe(true);
  expect((await limits.take(B, 0)).ok).toBe(false);
});
