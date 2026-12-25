import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DAY, exporterFixture, idsOf, insertActor, insertDelivery, insertEvents } from "../../adapters/memory/event-fixture";
import { webhookWorld } from "../../adapters/memory/webhook-fixture";
import { eventContentType } from "../../adapters/sql/event-drafts";
import { EventRecorder } from "../../adapters/sql/events";
import { SqlEventErasure } from "../../adapters/sql/event-erasure";
import { SqlEventStore } from "../../adapters/sql/event-store";
import { recordingStores } from "../../adapters/sql/recording-stores";
import type { AssetMetadata } from "../asset/model";
import { deliverDue } from "../webhook/deliver";
import { webhookUpkeep } from "../webhook/housekeeping";
import type { SqlClient } from "../sql/port";
import type { ArchivedEvent, ErasureEntry } from "./archive";
import { decodeEventCursor } from "./cursor";
import { erase } from "./erasure";
import { runExporter } from "./export";
import { followFromNow, listEvents } from "./list";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const NOW = Date.parse("2026-06-15T00:00:00Z");
let f: ReturnType<typeof exporterFixture>;
beforeEach(() => { f = exporterFixture(NOW); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const inWarehouse = (id: string, project: string): ArchivedEvent => ({
  seq: 1, id, type: "asset.deleted", schema_version: 1, project_id: project, asset_id: null, timestamp: NOW - 90 * DAY,
  actor_type: "system", actor_id: null, data: "{}",
});
const from = (store: SqlEventStore, cursor: string) => listEvents(store, { projectId: "p1", order: "asc", limit: 50, fromSeq: decodeEventCursor(cursor, "asc")! });

test("a follower goes on when the newest events, or all, were exported or erased", async () => {
  const store = new SqlEventStore(f.db);
  await insertEvents(f.db, Array.from({ length: 10 }, (_, i) => ({ id: `e${i}`, at: NOW + i })));
  const { cursor } = await followFromNow(store, "p1");
  for (const where of ["seq > 5", "1 = 1"]) {
    await f.db.execute(`DELETE FROM events WHERE ${where}`);
    expect(await from(store, cursor!)).toEqual({ events: [], cursor });
  }
  await insertEvents(f.db, [{ id: "next", at: NOW + 20 }]);
  expect((await from(store, cursor!)).events.map(({ id }) => id)).toEqual(["next"]);
});

test.each(["while a finished task is settled", "while the task starts", "while the task runs"])("an erasure asked for %s is done by the next runs", async (when) => {
  const ask = async (project: string) => {
    await erase({ store: f.deps.erasures, list: f.deps.list }, { projectId: project }, f.clock.now);
    await f.deps.store.requestTask("erase");
  };
  f.deps.archive.rows = [inWarehouse("a", "first"), inWarehouse("b", "second")];
  await ask("first");
  let asked = false;
  const once = async () => { if (!asked) { asked = true; await ask("second"); } };
  const list = Object.create(f.deps.list) as typeof f.deps.list;
  let lists = 0;
  list.list = async () => {
    const found = await f.deps.list.list();
    lists++;
    if (when === "while the task starts" && lists === 1) await once();
    if (when === "while a finished task is settled" && lists === 2) await once();
    return found;
  };
  for (let i = 0; i < 6; i++) {
    await runExporter({ ...f.deps, list });
    if (when === "while the task runs") await once();
    f.clock.now += 10 * 60_000;
  }
  expect(asked).toBe(true);
  expect(idsOf(f.deps.archive.rows)).toEqual([]);
});

test("the one query for many entries finds what applying each of them changes", async () => {
  let seed = 7;
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let round = 0; round < 60; round++) {
    const { db, deps } = exporterFixture(NOW);
    for (let i = 0; i < 5; i++) {
      await insertEvents(db, [{ id: `e${i}`, project: `p${random(4)}`, at: random(10) }]);
      await insertDelivery(db, `x${i}`, "dead", `p${random(4)}`, random(10));
      await insertActor(db, `act_${i}`, `q${i}`, `u${random(3)}`, random(10));
      await db.execute("INSERT INTO site_hosts (hostname, project_id, kind, created_by, created_at) VALUES (?1, 'q', 'custom', ?2, ?3)",
        [`h${i}`, random(3) ? `u${random(3)}` : null, random(10)]);
    }
    const entries: ErasureEntry[] = Array.from({ length: 8 }, (_, i) => ({
      id: `entry${i}`, requestedAt: random(10), lastChangeAt: null,
      subject: i % 2 ? { kind: "project", projectId: `p${random(5)}` } : {
        kind: "person", actorIds: [`act_${random(8)}`], credentialIds: [], siteHosts: [{ hostname: `h${random(6)}`, createdAt: random(10) }],
      },
    }));
    for (const entry of entries) {
      const open = await deps.erasures.withWork(entries);
      const { changed } = await deps.erasures.apply(entry);
      expect(open.has(entry.id), JSON.stringify(entry)).toBe(changed > 0);
    }
  }
}, 60_000);

test("two updates at once record each change once, and an update of nothing records nothing", async () => {
  const stores = recordingStores(f.db, new EventRecorder(f.db, { webhooks: false }));
  await f.db.execute("INSERT INTO projects (id, name, created_at, updated_at, owner_id) VALUES ('p1', 'P', 1, 1, 'u1')");
  await stores.writes.createAsset({ asset: { id: "a1", filename: "f", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 0, projectId: "p1" } as AssetMetadata });
  await Promise.all([stores.metadata.update("a1", { description: "x" }), stores.metadata.update("a1", { description: "x", expiresAt: 5 }), stores.metadata.update("gone", { description: "x" })]);
  const { rows } = await f.db.execute("SELECT data FROM events WHERE type = 'asset.updated' ORDER BY seq");
  expect(rows.map(({ data }) => JSON.parse(String(data)).fields)).toEqual([["description"], ["expiresAt"]]);
});

test("only a type of the list is recorded, whatever its case and parameters", () => {
  expect(eventContentType(" Text/CSV ; name=yamada.csv")).toBe("text/csv");
  for (const typed of ["text/yamada", "text/csv yamada", "text/csv,yamada", "application/vnd.yamada+json", "yamada", "", ";text/csv", "text/csv\u0000", "constructor", "__proto__", "TEXT/CſV"]) {
    expect(eventContentType(typed), typed).toBeNull();
  }
});

test("the weekly end of a row whose lease is over wins against a sender that reports after it", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const w = await webhookWorld();
  await w.addProject("p1");
  await w.addEndpoint("p1", "https://a.example.com/");
  await w.addEvents("p1");
  await w.db.execute("UPDATE webhook_deliveries SET created_at = ?1", [NOW - 8 * DAY]);
  w.transport.answer = async () => {
    vi.setSystemTime(NOW + 61_000);
    await webhookUpkeep(w.deps.store);
    return { status: 200, retryAfter: null };
  };
  await deliverDue(w.deps, { attempts: 1, concurrency: 1 });
  expect(await w.rows("SELECT state, error, lease_token FROM webhook_deliveries")).toEqual([{ state: "dead", error: "expired", lease_token: null }]);
});

test("a long list of people is checked in parts that D1 takes as one value, and each is found", async () => {
  const actors = (n: number) => Array.from({ length: 300 }, (_, i) => `act_${String(n * 1000 + i).padStart(32, "0")}`);
  const entries: ErasureEntry[] = Array.from({ length: 200 }, (_, n) => ({
    id: `entry${n}`, requestedAt: NOW, lastChangeAt: null, subject: { kind: "person", actorIds: actors(n), siteHosts: [], credentialIds: [] },
  }));
  for (const n of [0, 99, 199]) await insertActor(f.db, actors(n)[299], `q${n}`, "u1", 1);
  const batch = vi.spyOn(f.db, "batch");
  expect(await f.deps.erasures.withWork(entries)).toEqual(new Set(["entry0", "entry99", "entry199"]));
  const longest = Math.max(...batch.mock.calls.flatMap(([statements]) => statements.flatMap(({ args = [] }) => args.map((arg) => String(arg).length))));
  expect(longest).toBeLessThan(2_000_000);
});

function randomFrom(start: number) {
  let seed = start;
  return (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
}

test("every erasure entry is checked once, in values below 2 MB", async () => {
  const random = randomFrom(5);
  for (let round = 0; round < 30; round++) {
    const entries: ErasureEntry[] = Array.from({ length: [0, 1, 199, 200, 201, 450][round % 6] }, (_, i) => ({
      id: `e${i}`, requestedAt: 1, lastChangeAt: null,
      subject: { kind: "person", actorIds: Array.from({ length: random(50) ? random(200) : 12_000 }, () => "あ".repeat(36)), siteHosts: [], credentialIds: [] },
    }));
    const seen: string[] = [];
    let largest = 0;
    const db = {
      batch: async (statements: { args?: unknown[] }[]) => {
        const value = String(statements[0].args![0]);
        const ids = (JSON.parse(value) as ErasureEntry[]).map(({ id }) => id);
        if (ids.length > 1) largest = Math.max(largest, Buffer.byteLength(value));
        seen.push(...ids);
        return [{ rows: ids.map((id) => ({ id })), rowsAffected: 0 }];
      },
    } as unknown as SqlClient;
    const found = await new SqlEventErasure(db).withWork(entries);
    expect(seen).toEqual(entries.map(({ id }) => id));
    expect(found.size).toBe(entries.length);
    expect(largest).toBeLessThan(2_000_000);
  }
}, 60_000);
