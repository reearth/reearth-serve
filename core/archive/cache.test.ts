import { describe, expect, test, vi } from "vitest";
import { createArchiveCache, type Built } from "./cache";
import type { TableView } from "./views";

const built = (bytes = 1): Built => ({ ok: true, view: {} as TableView, bytes });

describe("createArchiveCache", () => {
  test("a build that never settles holds a later request up only for the wait, and does not stay in the way", async () => {
    vi.useFakeTimers();
    try {
      const archives = createArchiveCache({ silenceMs: 50 });
      void archives.load("a", () => new Promise(() => {}));
      const second = archives.load("a", async () => built());
      await vi.advanceTimersByTimeAsync(100);
      expect((await second).ok).toBe(true);

      const unused = vi.fn(async () => built());
      expect((await archives.load("a", unused)).ok).toBe(true);
      expect(unused).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a slow build that keeps reporting is never started twice, however many wait on it", async () => {
    vi.useFakeTimers();
    try {
      const archives = createArchiveCache({ silenceMs: 50 });
      let builds = 0;
      const slow = async (alive: () => void) => {
        builds++;
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 40));
          alive();
        }
        return built();
      };
      const all = Promise.all(Array.from({ length: 10 }, () => archives.load("a", slow)));
      await vi.advanceTimersByTimeAsync(900);
      expect((await all).every((b) => b.ok)).toBe(true);
      expect(builds).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("when a build goes silent one waiter takes over and the rest wait on it", async () => {
    vi.useFakeTimers();
    try {
      const archives = createArchiveCache({ silenceMs: 50 });
      void archives.load("a", () => new Promise(() => {}));
      let builds = 0;
      const next = async () => {
        builds++;
        await new Promise((r) => setTimeout(r, 30));
        return built();
      };
      const all = Promise.all(Array.from({ length: 10 }, () => archives.load("a", next)));
      await vi.advanceTimersByTimeAsync(200);
      expect((await all).every((b) => b.ok)).toBe(true);
      expect(builds).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a build that was taken over neither replaces the newer result nor fails the requests that wait", async () => {
    vi.useFakeTimers();
    try {
      const archives = createArchiveCache({ silenceMs: 50 });
      let refuse!: () => void;
      const late = archives.load("a", () => new Promise((resolve) => (refuse = () => resolve({ ok: false, reason: "corrupt" }))));
      let fail!: (e: Error) => void;
      void late;
      await vi.advanceTimersByTimeAsync(60);
      const second = archives.load("a", () => new Promise((_, reject) => (fail = reject)));
      await vi.advanceTimersByTimeAsync(101);
      const third = archives.load("a", async () => {
        await new Promise((r) => setTimeout(r, 20));
        return built();
      });
      fail(new Error("storage went away"));
      await vi.advanceTimersByTimeAsync(100);
      expect((await second).ok).toBe(true);
      expect((await third).ok).toBe(true);
      refuse();
      await late;
      expect((await archives.load("a", () => Promise.reject(new Error("rebuilt")))).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a build that was taken over stops at its next report", async () => {
    vi.useFakeTimers();
    try {
      const archives = createArchiveCache({ silenceMs: 50 });
      let wentOn = false;
      const first = archives.load("a", async (alive) => {
        await new Promise((r) => setTimeout(r, 200));
        alive();
        wentOn = true;
        return built();
      });
      await vi.advanceTimersByTimeAsync(60);
      const second = archives.load("a", async () => built());
      await vi.advanceTimersByTimeAsync(200);
      expect((await first).ok).toBe(true);
      expect((await second).ok).toBe(true);
      expect(wentOn).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("requests that end mid-build leave the next one a short wait, however many there were", async () => {
    vi.useFakeTimers();
    try {
      const archives = createArchiveCache({ silenceMs: 50 });
      const abandoned = () => new Promise<never>(() => {});
      for (let i = 0; i < 20; i++) {
        void archives.load("a", abandoned);
        await vi.advanceTimersByTimeAsync(220);
        // The timers of a request end with it. Clearing them also rewinds the clock.
        const now = Date.now();
        vi.clearAllTimers();
        vi.setSystemTime(now);
      }
      let answered = false;
      void archives.load("a", async () => built()).then(() => (answered = true));
      await vi.advanceTimersByTimeAsync(220);
      expect(answered).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a request whose own build hangs is answered by the build that took over", async () => {
    vi.useFakeTimers();
    try {
      const archives = createArchiveCache({ silenceMs: 50 });
      const first = archives.load("a", () => new Promise<never>(() => {}));
      await vi.advanceTimersByTimeAsync(60);
      expect((await archives.load("a", async () => built())).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(20);
      expect((await first).ok).toBe(true);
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
