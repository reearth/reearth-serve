// Rows and sessions written before migrations 0012 and 0013 keep working on a
// database that is upgraded in place (ADR-017 §3, §5).
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../../adapters/memory/sqlite-node";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { SqlCleanupPendingStore, SqlMetadataStore, SqlVersionStore } from "../../adapters/sql/stores";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import { deleteAsset } from "../../core/asset/usecase/delete";
import { deleteVersion } from "../../core/asset/usecase/delete-version";
import { BLOB_GRACE_MS, originalKey } from "../../core/blob/model";
import { sweepBlobs } from "../../core/blob/usecase";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import type { SqlClient } from "../../core/sql/port";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "serve-upgrade-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A database file with every migration before 0012, `seed`ed, then opened by the current code. */
async function upgraded(seed: (sql: SqlClient) => Promise<unknown>) {
  const old = join(dir, "migrations");
  const files = readdirSync(DOMAIN_MIGRATIONS.dir).filter((f) => f.endsWith(".sql") && f < "0012");
  for (const f of files) cpSync(join(DOMAIN_MIGRATIONS.dir, f), join(old, f));
  const path = join(dir, "serve.db");
  const before = createSqliteClient(path, [{ set: "domain", dir: old }]);
  await seed(before);

  const sql = createSqliteClient(path);
  return {
    sql, storage: new MemoryFileStorage(), refs: new SqlBlobRefStore(sql), writes: new SqlAtomicWrites(sql),
    metadata: new SqlMetadataStore(sql), versions: new SqlVersionStore(sql), pendingCleanup: new SqlCleanupPendingStore(sql),
  };
}

test("an asset and its versions are read, swept around and deleted as before", async () => {
  const f = await upgraded((sql) => sql.batch([
    { sql: "INSERT INTO assets (id, filename, content_type, size, created_at, expires_at) VALUES ('a1', 'f.bin', 't', 3, 1, 0)" },
    { sql: "INSERT INTO asset_versions (id, asset_id, version, filename, content_type, size, created_at) VALUES ('v1', 'a1', 1, 'f.bin', 't', 3, 1)" },
    { sql: "INSERT INTO asset_versions (id, asset_id, version, filename, content_type, size, created_at) VALUES ('v2', 'a1', 2, 'f.bin', 't', 3, 1)" },
  ]));
  const asset = (await f.metadata.find("a1"))!;
  const versions = (await f.versions.findByAssetId("a1")).items;
  const keys = [originalKey(asset), ...versions.map(originalKey)].sort();
  expect(keys).toEqual(["assets/a1/f.bin", "assets/a1/v/v1/f.bin", "assets/a1/v/v2/f.bin"]);
  for (const key of keys) await f.storage.put(key, new Blob(["old"]).stream(), "t", 3);

  const later = Date.now() + 100 * BLOB_GRACE_MS;
  const sweep = () => sweepBlobs({ blobRefs: f.refs, storage: f.storage, cache: new MemoryKeyValue() }, new SubrequestBudget(1000), later);
  await sweep();
  expect((await f.storage.list("assets/")).keys.sort()).toEqual(keys);

  await deleteVersion(f.versions, f.metadata, f.writes, "a1", "v1", { storage: f.storage, pendingCleanup: f.pendingCleanup });
  expect((await f.storage.list("assets/")).keys.sort()).toEqual(["assets/a1/f.bin", "assets/a1/v/v2/f.bin"]);
  await deleteAsset(f.writes, f.storage, asset, { pendingCleanup: f.pendingCleanup });
  await sweep();
  expect(f.storage.size).toBe(0);
  expect((await f.sql.execute("SELECT * FROM blob_refs")).rows).toEqual([]);
});
