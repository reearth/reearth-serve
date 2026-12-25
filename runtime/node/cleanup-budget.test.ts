// The cleanup cron under the subrequest budget of a Worker: what expiry adds to
// the sweep of stored originals is swept, whatever expiry itself used up.
import { expect, test } from "vitest";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { SqlMetadataStore } from "../../adapters/sql/stores";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { BLOB_GRACE_MS } from "../../core/blob/model";
import { handleScheduled } from "../../core/cleanup/handler";
import { buildNodeRuntime } from "./deps";

test("more expired assets and unfinished deletions than a run can take do not hold up the sweep", async () => {
  const { deps } = buildNodeRuntime({});
  const sql = createSqliteClient();
  Object.assign(deps, { metadata: new SqlMetadataStore(sql), writes: new SqlAtomicWrites(sql), blobRefs: new SqlBlobRefStore(sql) });
  deps.limits.subrequestBudget = 700;
  const backlog = async () => Number((await sql.execute("SELECT COUNT(*) AS n FROM blob_refs")).rows[0].n);

  const blob = { key: `blobs/w1/${"ab".repeat(32)}/one`, scope: "w1", sha256: "ab".repeat(32) };
  await deps.blobRefs.reserve(blob, 0);
  await deps.storage.put(blob.key, new Blob(["x"]).stream(), "text/plain", 1);
  const seen: number[] = [];
  for (let tick = 0; tick < 6; tick++) {
    for (let i = 0; i < 120; i++) {
      await deps.writes.createAsset({ asset: { id: `t${tick}x${i}`, filename: "f", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 2 } });
    }
    // Files of earlier deletions, which take whatever budget is left.
    for (let i = 0; i < 60; i++) await deps.pendingCleanup.add(`assets/gone${tick}x${i}/`);
    await handleScheduled(deps);
    if (tick === 0) expect(await deps.storage.head(blob.key)).toBeNull();
    seen.push(await backlog());
    // Every record is old enough by the next run.
    await sql.execute("UPDATE blob_refs SET zero_since = zero_since - ?1", [3 * BLOB_GRACE_MS]);
  }
  expect(seen.at(-1)).toBeGreaterThan(0);
  expect(seen.at(-1)).toBeLessThanOrEqual(seen[1]);
});
