import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createArchiveCache, type Built } from "./cache";
import type { TableView } from "./views";

const built = (bytes = 1): Built => ({ ok: true, view: {} as TableView, bytes });

const SILENCE_MS = 50;
const never = () => new Promise<never>(() => {});
const after = (ms: number, result: () => Built) => async () => {
  await new Promise((r) => setTimeout(r, ms));
  return result();
};

/** A Worker request that ended: its promises never settle and its timers never fire. */
function endRequest() {
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now);
}

describe("requests that share a build", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  test.each([
    ["succeeds", () => built(), "fulfilled"],
    ["fails", () => { throw new Error("storage down"); }, "rejected"],
  ] as const)("start one build, and all get its answer when it %s after far longer than the wait", async (_, result, status) => {
    const archives = createArchiveCache({ silenceMs: SILENCE_MS });
    const build = vi.fn(after(SILENCE_MS * 100, result));
    const all = Promise.allSettled(Array.from({ length: 20 }, () => archives.load("a", build)));
    await vi.advanceTimersByTimeAsync(SILENCE_MS * 101);
    expect((await all).map((r) => r.status)).toEqual(Array(20).fill(status));
    expect(build).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("notice a request that ends while they already wait", async () => {
    const archives = createArchiveCache({ silenceMs: SILENCE_MS });
    const ticking = vi.spyOn(globalThis, "setInterval");
    void archives.load("a", never);
    const waiting = archives.load("a", async () => built());
    await vi.advanceTimersByTimeAsync(SILENCE_MS * 5);
    expect(await Promise.race([waiting, "waiting"])).toBe("waiting");
    clearInterval(ticking.mock.results[0].value);
    await vi.advanceTimersByTimeAsync(SILENCE_MS * 2);
    expect(await Promise.race([waiting, "waiting"])).toMatchObject({ ok: true });
    ticking.mockRestore();
  });

  test("are led by one of them when the request that built has ended", async () => {
    const archives = createArchiveCache({ silenceMs: SILENCE_MS });
    void archives.load("a", never);
    endRequest();
    const build = vi.fn(after(SILENCE_MS * 10, () => built()));
    const all = Promise.all(Array.from({ length: 10 }, () => archives.load("a", build)));
    await vi.advanceTimersByTimeAsync(SILENCE_MS * 12);
    expect((await all).every((b) => b.ok)).toBe(true);
    expect(build).toHaveBeenCalledTimes(1);
  });

  test("wait no longer after many ended requests than after one", async () => {
    const archives = createArchiveCache({ silenceMs: SILENCE_MS });
    for (let i = 0; i < 20; i++) {
      void archives.load("a", never);
      await vi.advanceTimersByTimeAsync(SILENCE_MS * 2);
      endRequest();
    }
    const last = archives.load("a", async () => built());
    await vi.advanceTimersByTimeAsync(SILENCE_MS * 1.5);
    expect(await Promise.race([last, "waiting"])).toMatchObject({ ok: true });
  });

  test("do not take over because the event loop was busy", async () => {
    const archives = createArchiveCache({ silenceMs: SILENCE_MS });
    const build = vi.fn(after(SILENCE_MS * 4, () => built()));
    const all = Promise.all([archives.load("a", build), archives.load("a", build)]);
    await vi.advanceTimersByTimeAsync(SILENCE_MS);
    vi.setSystemTime(Date.now() + SILENCE_MS * 50);
    await vi.advanceTimersByTimeAsync(SILENCE_MS * 5);
    await all;
    expect(build).toHaveBeenCalledTimes(1);
  });

  test("keep the newer result when a build that was led again lands late", async () => {
    const archives = createArchiveCache({ silenceMs: SILENCE_MS });
    let refuse!: () => void;
    const late = archives.load("a", () => new Promise<Built>((resolve) => (refuse = () => resolve({ ok: false, reason: "corrupt" }))));
    endRequest();
    const next = archives.load("a", async () => built());
    await vi.advanceTimersByTimeAsync(SILENCE_MS * 1.5);
    expect((await next).ok).toBe(true);
    refuse();
    await late;
    expect((await archives.load("a", never)).ok).toBe(true);
  });
});

describe("createArchiveCache", () => {
  test("a failed build fails the requests that shared it and is not kept", async () => {
    const archives = createArchiveCache();
    let fail: (e: Error) => void = () => {};
    const first = archives.load("a", () => new Promise((_, reject) => (fail = reject)));
    const second = archives.load("a", async () => built());
    const settled = Promise.allSettled([first, second]);
    fail(new Error("storage down"));
    expect((await settled).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect((await archives.load("a", async () => built())).ok).toBe(true);
  });

  test("the least recently used view leaves when the total passes the limit", async () => {
    const archives = createArchiveCache({ maxBytes: 10 });
    await archives.load("a", async () => built(5));
    await archives.load("b", async () => built(5));
    await archives.load("a", async () => built(5));
    await archives.load("c", async () => built(5));
    const rebuild = vi.fn(async () => built(5));
    await archives.load("a", rebuild);
    expect(rebuild).not.toHaveBeenCalled();
    await archives.load("b", rebuild);
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  test("evicting a key forgets its refusal too", async () => {
    const archives = createArchiveCache();
    await archives.load("a", async () => ({ ok: false, reason: "corrupt" }));
    expect(await archives.load("a", async () => built())).toEqual({ ok: false, reason: "corrupt" });
    archives.evict("a");
    expect((await archives.load("a", async () => built())).ok).toBe(true);
  });
});
