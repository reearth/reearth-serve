import { describe, expect, test, vi } from "vitest";
import { createArchiveCache, type Built } from "./cache";
import type { TableView } from "./views";

const built = (bytes = 1): Built => ({ ok: true, view: {} as TableView, bytes });

describe("createArchiveCache", () => {
  test("a build that never settles holds a later request up only for the wait, and does not stay in the way", async () => {
    vi.useFakeTimers();
    try {
      const archives = createArchiveCache({ waitMs: 50 });
      void archives.load("a", () => new Promise(() => {}));
      const second = archives.load("a", async () => built());
      await vi.advanceTimersByTimeAsync(50);
      expect((await second).ok).toBe(true);

      const unused = vi.fn(async () => built());
      expect((await archives.load("a", unused)).ok).toBe(true);
      expect(unused).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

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
