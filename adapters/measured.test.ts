import { describe, expect, test } from "vitest";
import { RequestTimes, WAITS, within, type WaitKind } from "../core/request-log/times";
import { fileStorageContract } from "./contract/file-storage";
import { sqlClientContract } from "./contract/sql-client";
import { measuredKeyValue, measuredQueue, measuredSql, measuredStorage } from "./measured";
import { MemoryFileStorage } from "./memory/storage";
import { MemoryKeyValue } from "./memory/memory-kv";
import { createSqliteClient } from "./memory/sqlite-node";

describe("a measured store keeps its contract", () => {
  fileStorageContract(() => measuredStorage(new MemoryFileStorage()));
  sqlClientContract(() => measuredSql(createSqliteClient()));
});

async function callsOf(work: () => Promise<unknown>): Promise<Partial<Record<WaitKind, number>>> {
  const times = new RequestTimes();
  await within(times, work);
  const seen = times.soFar();
  return Object.fromEntries(WAITS.filter((kind) => seen[kind].calls > 0).map((kind) => [kind, seen[kind].calls]));
}

const bytes = () => new Response("four").body!;

describe("what counts as one call", () => {
  const storage = measuredStorage(new MemoryFileStorage());
  const kv = measuredKeyValue(new MemoryKeyValue());
  const sql = measuredSql(createSqliteClient());

  test.each<[string, () => Promise<unknown>, Partial<Record<WaitKind, number>>]>([
    ["one statement", () => sql.execute("SELECT 1"), { db: 1 }],
    ["a batch", () => sql.batch([{ sql: "SELECT 1" }, { sql: "SELECT 2" }]), { db: 1 }],
    ["an empty batch", () => sql.batch([]), {}],
    ["each operation of the object store", async () => {
      await storage.put("a", bytes(), "text/plain", 4);
      await storage.get("a");
      await storage.head("a");
      await storage.list("");
      await storage.delete("a");
    }, { store: 5 }],
    ["a hash of a body that is not stored", () => storage.digest(bytes(), 4), {}],
    ["each operation of the key-value store", async () => {
      await kv.put("k", "v", { ttlSeconds: 60 });
      expect(await kv.get("k")).toBe("v");
      await kv.delete("k");
      expect(await kv.get("k")).toBeNull();
    }, { kv: 4 }],
  ])("%s", async (_name, work, calls) => {
    expect(await callsOf(work)).toEqual(calls);
  });

  test("a message, sent with its delay", async () => {
    const sent: unknown[] = [];
    const queue = measuredQueue<string>({ send: async (...args) => { sent.push(args); } });
    expect(await callsOf(() => queue.send("work", { delaySeconds: 3 }))).toEqual({ queue: 1 });
    expect(sent).toEqual([["work", { delaySeconds: 3 }]]);
  });
});

test("a store that cannot delete many at once still says so", () => {
  const { deleteMany: _none, ...single } = measuredStorage(new MemoryFileStorage());
  expect(measuredStorage(single).deleteMany).toBeUndefined();
});
