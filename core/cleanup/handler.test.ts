import { expect, test, vi } from "vitest";
import { fixture } from "../../adapters/memory/fixture";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { SqlCompatStore } from "../../adapters/sql/compat";
import { SqlUsageLedger } from "../../adapters/sql/usage";
import { SqlCleanupPendingStore, SqlJobStore } from "../../adapters/sql/stores";
import { handleScheduled } from "./handler";

test("a delete left to the cleanup is finished within a few ticks while a thousand uploads expire", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const sql = createSqliteClient();
  const pendingCleanup = new SqlCleanupPendingStore(sql);
  const { deps } = await fixture({ compat: new SqlCompatStore(sql), pendingCleanup, blobRefs: new SqlBlobRefStore(sql), jobs: new SqlJobStore(sql), usageLedger: new SqlUsageLedger(sql) });
  await sql.execute(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
     INSERT INTO compat_uploads (id, bucket, key, credential_id, meta, expires_at, revision, phase, protocol)
     SELECT 'u' || i, 'media', 'k', 'c1', '{}', i, 1, '{"state":"committed","result":{}}', 's3' FROM n`, [],
  );
  const sessions = async () => Number((await sql.execute("SELECT COUNT(*) AS n FROM compat_uploads", [])).rows[0].n);
  vi.useFakeTimers({ toFake: ["Date"] });
  const tick = async () => { vi.setSystemTime(Date.now() + 600_000); await handleScheduled(deps); };
  try {
    await tick();
    await tick();
    await pendingCleanup.add("assets/deleted/");
    await tick();
    expect((await pendingCleanup.list(2000)).map((row) => row.prefix)).not.toContain("assets/deleted/");
    while (await sessions() > 0) await tick();
    expect(await pendingCleanup.list(2000)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});
