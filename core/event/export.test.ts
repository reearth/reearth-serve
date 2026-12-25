import { beforeEach, describe, expect, test, vi } from "vitest";
import { DAY, exporterFixture, idsOf, insertActor, insertDelivery, insertEvents, liveIds } from "../../adapters/memory/event-fixture";
import type { NextRun } from "../../adapters/memory/event-archive";
import { runExporter, type ExporterDeps } from "./export";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const MINUTE = 60_000;
const D0 = Date.parse("2026-01-10T00:00:00Z");
/** The first moment the day of D0 is due: it ended 30 days ago. */
const DUE = D0 + 31 * DAY;

type Fixture = ReturnType<typeof exporterFixture>;
let f: Fixture;
beforeEach(() => { f = exporterFixture(DUE); });

const days = async (fx: Fixture = f) => (await fx.db.execute("SELECT day, state, attempts, last_error FROM event_exports ORDER BY day")).rows;

async function ticks(fx: Fixture, count: number, step = 10 * MINUTE): Promise<void> {
  for (let i = 0; i < count; i++) {
    await runExporter(fx.deps);
    fx.clock.now += step;
  }
}

const exportsOf = (fx: Fixture) => fx.deps.archive.started.filter((task) => task.kind === "export");

describe("exporting a day", () => {
  test("a day is due 30 days after it ended, not before", async () => {
    await insertEvents(f.db, [{ id: "first", at: D0 }, { id: "last", at: D0 + DAY - 1 }, { id: "next-day", at: D0 + DAY }]);
    f.clock.now = DUE - 1;
    await ticks(f, 1, 0);
    await ticks(f, 6, 0);
    expect(exportsOf(f)).toEqual([]);

    f.clock.now = DUE;
    await ticks(f, 3);
    expect(idsOf(f.deps.archive.rows)).toEqual(["first", "last"]);
    expect(await liveIds(f.db)).toEqual(["next-day"]);
    expect(await days()).toEqual([{ day: "2026-01-10", state: "done", attempts: 0, last_error: null }]);
    expect(f.deps.staging.files.size).toBe(0);
  });

  test("the warehouse gets the live columns as they are", async () => {
    await insertEvents(f.db, [{ id: "e1", at: D0 + 5, actor: { type: "user", id: "act_1" } }]);
    const { rows } = await f.db.execute("SELECT * FROM events");
    await ticks(f, 5);
    expect(f.deps.archive.rows).toEqual(rows);
  });

  test("an event that arrives late for an exported day is exported too, and the others are not added again", async () => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }]);
    await ticks(f, 5);
    await insertEvents(f.db, [{ id: "late", at: D0 + 1 }]);
    await ticks(f, 5);
    expect(idsOf(f.deps.archive.rows)).toEqual(["e1", "late"]);
    expect(await liveIds(f.db)).toEqual([]);
    expect((await days())[0].state).toBe("done");
  });

  test("an event that arrives between staging and the delete stays live until its own export", async () => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }]);
    while (exportsOf(f).length === 0) await ticks(f, 1);
    await insertEvents(f.db, [{ id: "late", at: D0 + 1 }]);
    await runExporter({ ...f.deps, archive: { ...f.deps.archive, status: (id) => f.deps.archive.status(id), start: async () => { throw new Error("off"); } } });
    expect(await liveIds(f.db)).toEqual(["late"]);
    await ticks(f, 5);
    expect(idsOf(f.deps.archive.rows)).toEqual(["e1", "late"]);
  });

  test("an event with an open delivery stays until the delivery ends", async () => {
    await insertEvents(f.db, ["open", "sending", "dead", "free"].map((id) => ({ id, at: D0 })));
    await insertDelivery(f.db, "open", "pending");
    await insertDelivery(f.db, "sending", "sending");
    await insertDelivery(f.db, "dead", "dead");
    await ticks(f, 8);
    expect(await liveIds(f.db)).toEqual(["open", "sending"]);
    expect(idsOf(f.deps.archive.rows)).toEqual(["dead", "free"]);
    const runs = exportsOf(f).length;
    await ticks(f, 3);
    expect(exportsOf(f)).toHaveLength(runs);

    await f.db.execute("UPDATE webhook_deliveries SET state = 'succeeded'");
    f.clock.now += DAY;
    await ticks(f, 6);
    expect(await liveIds(f.db)).toEqual([]);
    expect(idsOf(f.deps.archive.rows)).toEqual(["dead", "free", "open", "sending"]);
  });

  test("a delivery opened after staging, by a replay, keeps its event live", async () => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }]);
    while (exportsOf(f).length === 0) await ticks(f, 1);
    await insertDelivery(f.db, "e1", "pending");
    await ticks(f, 1);
    expect(await liveIds(f.db)).toEqual(["e1"]);
  });

  test("a day too large for one run takes several", async () => {
    await insertEvents(f.db, Array.from({ length: 20 }, (_, i) => ({ id: `e${i}`, at: D0 + (i % 3) })));
    const deps = { ...f.deps, limits: { partRows: 3, parts: 3 } };
    for (let i = 0; i < 10; i++) {
      await runExporter(deps);
      f.clock.now += 10 * MINUTE;
    }
    expect(exportsOf(f).map((task) => task.kind === "export" && task.manifest.rows)).toEqual([9, 9, 2]);
    expect(await liveIds(f.db)).toEqual([]);
    expect(f.deps.archive.rows).toHaveLength(20);
    expect(new Set(idsOf(f.deps.archive.rows)).size).toBe(20);
  });
});

describe("a run that goes wrong", () => {
  test.each<[NextRun, string]>([
    ["fails", "task_failed"], ["killed-before-commit", "task_lost"], ["killed-after-commit", "task_lost"], ["loses-a-row", "not_confirmed"],
  ])("%s: nothing is deleted, and the next attempt completes the day", async (behaviour, error) => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }, { id: "e2", at: D0 }]);
    f.clock.now = DUE - 1;
    await ticks(f, 4, 0);
    f.clock.now = DUE;
    f.deps.archive.next = behaviour;
    await ticks(f, 2, 1);
    expect(await liveIds(f.db)).toEqual(["e1", "e2"]);
    expect(await days()).toMatchObject([{ state: "pending", attempts: 1, last_error: error }]);
    f.clock.now += 10 * MINUTE;
    await ticks(f, 2);
    expect(await liveIds(f.db)).toEqual([]);
    expect(idsOf(f.deps.archive.rows)).toEqual(["e1", "e2"]);
  });

  test("the delay grows to a day and the attempts never end", async () => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }]);
    f.clock.now = DUE - 1;
    await ticks(f, 4, 0);
    f.clock.now = DUE;
    const starts: number[] = [];
    f.deps.archive.start = async (_id, task) => { if (task.kind === "export") starts.push(f.clock.now); throw new Error("no capacity"); };
    const nextAttempt = async () => (await f.db.execute("SELECT next_attempt_at AS at FROM event_exports")).rows[0]?.at as number | undefined;
    for (let i = 0; i < 40; i++) {
      await runExporter(f.deps);
      f.clock.now = Math.max(f.clock.now, await nextAttempt() ?? 0);
    }
    const gaps = starts.slice(1).map((at, i) => (at - starts[i]) / MINUTE);
    expect(gaps.slice(0, 9)).toEqual([10, 20, 40, 80, 160, 320, 640, 1280, 1440]);
    expect(gaps.slice(8).every((gap) => gap === 1440)).toBe(true);
    expect(starts.length).toBeGreaterThan(15);
    expect(await liveIds(f.db)).toEqual(["e1"]);
  });

  test("a task that never ends is given up when its lease ends, and no second task starts before that", async () => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }]);
    f.clock.now = DUE - 1;
    await ticks(f, 4, 0);
    f.clock.now = DUE;
    f.deps.archive.next = "hangs";
    await ticks(f, 6);
    const started = f.deps.archive.started.length;
    expect(await days()).toMatchObject([{ state: "running" }]);
    f.deps.archive.kill();
    await ticks(f, 4);
    expect(f.deps.archive.started.length).toBeGreaterThan(started);
    expect(await liveIds(f.db)).toEqual([]);
  });

  test("rows that are in the warehouse twice are repaired before the live rows go", async () => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }]);
    const { rows } = await f.db.execute("SELECT * FROM events");
    f.deps.archive.rows = [rows[0], rows[0]] as never;
    await ticks(f, 5);
    expect(idsOf(f.deps.archive.rows)).toEqual(["e1"]);
    expect(await liveIds(f.db)).toEqual([]);
  });

  test.each(["part-0000.ndjson", "manifest.json"])("staging that lost %s after the check deletes nothing and starts over", async (name) => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }]);
    while (exportsOf(f).length === 0) await ticks(f, 1);
    for (const file of f.deps.staging.files.keys()) if (file.endsWith(name)) f.deps.staging.files.delete(file);
    await ticks(f, 1);
    expect(await liveIds(f.db)).toEqual(["e1"]);
    expect(await days()).toMatchObject([{ state: "pending", last_error: "staging_gone" }]);
    await ticks(f, 4);
    expect(await liveIds(f.db)).toEqual([]);
    expect(idsOf(f.deps.archive.rows)).toEqual(["e1"]);
  });

  test("a staged file that is not the one the warehouse checked deletes nothing", async () => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }, { id: "e2", at: D0 }]);
    while (exportsOf(f).length === 0) await ticks(f, 1);
    for (const file of f.deps.staging.files.keys()) if (file.includes("part-")) f.deps.staging.files.set(file, `${JSON.stringify({ id: "e2" })}\n`);
    await ticks(f, 1);
    expect(await liveIds(f.db)).toEqual(["e1", "e2"]);
  });

  test("two runs at once: the second does nothing", async () => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }]);
    expect(await Promise.all([runExporter(f.deps), runExporter(f.deps)])).toEqual(["ran", "locked"]);
  });
});

class Stopped extends Error {}

/** Every call to a store, the archive, staging or the list counts. After `limit` of them the process is gone. */
function stopAfter(deps: ExporterDeps, limit: number): { deps: ExporterDeps; calls: () => number } {
  let calls = 0;
  const wrap = <T extends object>(target: T): T => new Proxy(target, {
    get(obj, name) {
      const value = Reflect.get(obj, name, obj) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (calls >= limit) throw new Stopped();
        const result: unknown = await value.apply(obj, args);
        if (++calls >= limit) throw new Stopped();
        return result;
      };
    },
  });
  return {
    deps: { ...deps, store: wrap(deps.store), erasures: wrap(deps.erasures), archive: wrap(deps.archive), staging: wrap(deps.staging), list: wrap(deps.list) },
    calls: () => calls,
  };
}

describe("a crash at any step", () => {
  const seed = async (fx: Fixture) => {
    await insertEvents(fx.db, [
      { id: "a1", at: D0 }, { id: "a2", at: D0 + DAY - 1 }, { id: "b1", at: D0 + DAY }, { id: "gone", project: "erased", at: D0 },
      { id: "young", at: D0 + 20 * DAY },
    ]);
    await fx.deps.list.put({ id: "x", requestedAt: DUE, subject: { kind: "project", projectId: "erased" }, lastChangeAt: null });
  };

  async function runUntilDone(fx: Fixture, limit: number): Promise<number> {
    const limited = stopAfter(fx.deps, limit);
    try {
      for (let i = 0; i < 8; i++) {
        await runExporter(limited.deps);
        fx.clock.now += 10 * MINUTE;
      }
    } catch (e) {
      if (!(e instanceof Stopped)) throw e;
    }
    return limited.calls();
  }

  test("loses nothing, adds nothing twice, and the next runs finish the work", async () => {
    const whole = exporterFixture(DUE + DAY);
    await seed(whole);
    const steps = await runUntilDone(whole, Infinity);
    expect(steps).toBeGreaterThan(80);

    for (let limit = 1; limit <= steps; limit++) {
      const fx = exporterFixture(DUE + DAY);
      await seed(fx);
      await runUntilDone(fx, limit);
      const live = await liveIds(fx.db);
      const kept = [...new Set([...live, ...idsOf(fx.deps.archive.rows)])].filter((id) => id !== "gone").sort();
      expect(kept, `after step ${limit}`).toEqual(["a1", "a2", "b1", "young"]);

      for (let i = 0; i < 30 && (await days(fx)).filter((day) => day.state === "done").length < 2; i++) await ticks(fx, 1);
      expect(await liveIds(fx.db), `live, stopped at ${limit}`).toEqual(["young"]);
      expect(idsOf(fx.deps.archive.rows), `warehouse, stopped at ${limit}`).toEqual(["a1", "a2", "b1"]);
      expect((await days(fx)).map((day) => day.state), `days, stopped at ${limit}`).toEqual(["done", "done"]);
    }
  }, 60_000);
});

describe("expiry, cleanup and the status line", () => {
  test("whole months older than 30 days plus 5 years leave the warehouse, and cleanup runs weekly", async () => {
    f.clock.now = Date.parse("2031-03-15T00:00:00Z");
    await ticks(f, 15 * 24, 60 * MINUTE);
    const cutoffs = f.deps.archive.started.flatMap((task) => (task.kind === "expire" ? [task.before] : []));
    // 30 + 1825 days before 2031-03-15 is 2026-02-14.
    expect(cutoffs[0]).toBe("2026-02-01");
    expect(cutoffs.length).toBeGreaterThanOrEqual(14);
    expect(f.deps.archive.started.filter((task) => task.kind === "cleanup")).toHaveLength(3);
  });

  test("an actor ID is dropped only when its last event is past the whole period", async () => {
    await insertActor(f.db, "act_old", "p1", "u1", f.clock.now - 1855 * DAY - 1);
    await insertActor(f.db, "act_new", "p1", "u2", f.clock.now - 1855 * DAY);
    await ticks(f, 1);
    expect((await f.db.execute("SELECT id FROM event_actors")).rows).toEqual([{ id: "act_new" }]);
  });

  test("each run logs ages and last successes, and nothing an event holds", async () => {
    await insertEvents(f.db, [{ id: "secret-event", asset: "secret-asset", project: "secret-project", at: D0 }]);
    await ticks(f, 1);
    expect(f.logs[0]).toEqual({
      event: "event_log_status", oldestLiveEventAgeMs: 31 * DAY, oldestUnfinishedErasureAgeMs: null, unfinishedDays: 0,
      lastSuccess: { export: DUE, erase: DUE, expire: null, cleanup: null },
    });
    await ticks(f, 6);
    expect(f.logs.at(-1)).toMatchObject({ oldestLiveEventAgeMs: null, unfinishedDays: 0, lastSuccess: { expire: expect.any(Number), cleanup: expect.any(Number) } });
    expect(JSON.stringify(f.logs)).not.toContain("secret");
  });

  test("a warehouse that cannot be asked fails the run but still logs the status", async () => {
    await insertEvents(f.db, [{ id: "e1", at: D0 }]);
    await ticks(f, 1);
    f.deps.archive.status = async () => { throw new Error("network"); };
    f.logs.length = 0;
    await expect(runExporter(f.deps)).rejects.toThrow("network");
    expect(f.logs).toMatchObject([{ event: "event_log_status" }]);
    expect(await runExporter(f.deps).catch(() => "unlocked")).toBe("unlocked");
  });
});
