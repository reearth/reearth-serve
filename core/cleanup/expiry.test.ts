// An asset that expires while its owner extends it, against the real rows.
import { expect, test, vi } from "vitest";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { SqlCleanupPendingStore, SqlJobStore, SqlMetadataStore, SqlProjectStore } from "../../adapters/sql/stores";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import { cleanupExpiredAssets } from "./usecase";

test("an asset extended just before its rows would go keeps its bytes", async () => {
  const sql = createSqliteClient();
  const [metadata, storage, writes] = [new SqlMetadataStore(sql), new MemoryFileStorage(), new SqlAtomicWrites(sql)];
  await storage.put("assets/a1/f", new Blob(["x"]).stream(), "text/plain", 1);
  await writes.createAsset({ asset: { id: "a1", filename: "f", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 2 } });
  const remove = writes.deleteAsset.bind(writes);
  vi.spyOn(writes, "deleteAsset").mockImplementationOnce(async (input) => {
    await metadata.update("a1", { expiresAt: Date.now() + 3_600_000 });
    return remove(input);
  });

  const result = await cleanupExpiredAssets(metadata, storage, new SqlJobStore(sql), { writes, projects: new SqlProjectStore(sql), pendingCleanup: new SqlCleanupPendingStore(sql) });

  expect(result.deletedAssets).toEqual([]);
  expect(await metadata.find("a1")).not.toBeNull();
  expect(await storage.head("assets/a1/f")).not.toBeNull();
});
