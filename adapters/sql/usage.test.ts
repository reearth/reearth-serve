import { beforeEach, describe, expect, test, vi } from "vitest";
import { createSqliteClient, type NodeSqlClient } from "../memory/sqlite-node";
import { SqlMetadataStore, SqlProjectStore, SqlStorageUsageStore, SqlVersionStore, SqlWorkspaceStore } from "./stores";
import { SqlAtomicWrites } from "./writes";
import { SqlUsageLedger } from "./usage";
import { NO_QUOTAS, QuotaExceeded, type StorageQuotas } from "../../core/usage/quota";
import { reconcileUsage, SCOPES_PER_TICK } from "../../core/usage/reconcile";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import { HoldLost } from "../../core/asset/repository";
import type { BucketName, ObjectKey, UploadId } from "../../core/compat/model";
import type { CompatPublish } from "../../core/compat/repository";
import type { AssetMetadata, AssetVersion } from "../../core/asset/model";

const DAY = 86_400_000;

let sql: NodeSqlClient;
let usage: SqlStorageUsageStore;
let ledger: SqlUsageLedger;
beforeEach(() => {
  sql = createSqliteClient();
  usage = new SqlStorageUsageStore(sql);
  ledger = new SqlUsageLedger(sql);
  vi.spyOn(console, "log").mockImplementation(() => {});
  return () => { vi.restoreAllMocks(); };
});

const asset = (id: string, size: number, projectId?: string): AssetMetadata =>
  ({ id, filename: "f.bin", contentType: "application/octet-stream", size, createdAt: 1, expiresAt: 0, ...(projectId && { projectId }) });
const version = (id: string, assetId: string, size: number): AssetVersion =>
  ({ id, assetId, version: 1, filename: "f.bin", contentType: "application/octet-stream", size, createdAt: 1 });

const writesWith = (quotas: Partial<StorageQuotas> = {}) => new SqlAtomicWrites(sql, undefined, { quotas: { ...NO_QUOTAS, ...quotas } });
const project = (id: string, workspaceId?: string) =>
  new SqlProjectStore(sql).save({ id, name: "P", createdAt: 1, updatedAt: 1, ownerId: "u1", ...(workspaceId && { workspaceId }) });
const setCounter = (scope: string, size: number, assets: number) =>
  sql.execute("INSERT OR REPLACE INTO storage_usage (scope, total_size, asset_count, updated_at) VALUES (?1, ?2, ?3, 1)", [scope, size, assets]);

async function counters(): Promise<Record<string, [number, number]>> {
  const { rows } = await sql.execute("SELECT scope, total_size, asset_count FROM storage_usage ORDER BY scope");
  return Object.fromEntries(rows.map((r) => [r.scope, [r.total_size, r.asset_count]])) as Record<string, [number, number]>;
}
const count = async (table: string) => Number((await sql.execute(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n);

describe("quotas inside the write", () => {
  test("a create that ends exactly at the quota is kept, and one byte more rolls back every row", async () => {
    await project("p1", "w1");
    const writes = writesWith({ project: 100 });
    await writes.createAsset({ asset: asset("a1", 100, "p1"), usageScopes: ["project:p1", "workspace:w1"] });

    const job = { id: "a2", assetId: "a2", type: "archive-extraction" as const, status: "pending" as const, createdAt: 1, updatedAt: 1 };
    await expect(writes.createAsset({ asset: asset("a2", 1, "p1"), job, usageScopes: ["project:p1", "workspace:w1"] }))
      .rejects.toMatchObject({ name: "QuotaExceeded", kind: "project" });

    expect(await count("assets")).toBe(1);
    expect(await count("jobs")).toBe(0);
    expect(await counters()).toEqual({ "project:p1": [100, 1], "workspace:w1": [100, 1] });
  });

  test("a new version counts against the quota of its asset's scopes", async () => {
    await project("p1", "w1");
    const writes = writesWith({ workspace: 100 });
    await writes.createAsset({ asset: asset("a1", 60, "p1"), usageScopes: ["project:p1", "workspace:w1"] });
    await expect(writes.createVersion({ version: version("v1", "a1", 41), usageScopes: ["project:p1", "workspace:w1"] }))
      .rejects.toMatchObject({ name: "QuotaExceeded", kind: "workspace" });
    expect(await count("asset_versions")).toBe(0);
    expect((await counters())["workspace:w1"]).toEqual([60, 1]);
  });

  test("of many parallel creates only as many as fit are kept", async () => {
    const writes = writesWith({ anonymous: 100 });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => writes.createAsset({ asset: asset(`a${i}`, 30), usageScopes: ["anonymous"] })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(results.flatMap((r) => (r.status === "rejected" && !(r.reason instanceof QuotaExceeded) ? [r.reason] : []))).toEqual([]);
    expect(await counters()).toEqual({ anonymous: [90, 3] });
  });

  test("a scope over its quota can still shrink, and takes writes again once there is room", async () => {
    await writesWith().createAsset({ asset: asset("a1", 80), usageScopes: ["anonymous"] });
    await writesWith().createVersion({ version: version("v1", "a1", 70), usageScopes: ["anonymous"] });
    const writes = writesWith({ anonymous: 100 });
    await expect(writes.createAsset({ asset: asset("a2", 10), usageScopes: ["anonymous"] })).rejects.toBeInstanceOf(QuotaExceeded);

    expect(await writes.deleteVersion({ version: version("v1", "a1", 70), usageScopes: ["anonymous"] })).toBe(true);
    await writes.createAsset({ asset: asset("a2", 10), usageScopes: ["anonymous"] });
    expect(await counters()).toEqual({ anonymous: [90, 2] });
  });

  test("another failure is not reported as a quota while there is room", async () => {
    await sql.execute("CREATE TRIGGER broken BEFORE INSERT ON assets BEGIN SELECT RAISE(ABORT, 'disk fault'); END");
    await expect(writesWith({ anonymous: 100 }).createAsset({ asset: asset("a1", 10), usageScopes: ["anonymous"] })).rejects.toThrow("disk fault");
  });

  test("a create that applied but whose response was lost is not reported as a quota", async () => {
    const batch = sql.batch.bind(sql);
    vi.spyOn(sql, "batch").mockImplementationOnce(async (statements) => { await batch(statements); throw new Error("connection lost"); });
    await expect(writesWith({ anonymous: 100 }).createAsset({ asset: asset("a1", 60), usageScopes: ["anonymous"] })).rejects.toThrow("connection lost");
    expect(await count("assets")).toBe(1);
  });

  test("a publish that lost its hold says so, also in a scope that is over its quota", async () => {
    await writesWith().createAsset({ asset: asset("a1", 80), usageScopes: ["anonymous"] });
    const hashes = { md5: new Uint8Array(16), crc32c: 1 };
    const publish: CompatPublish = {
      upload: { id: "gone" as UploadId, revision: 1 },
      hold: { kind: "lease", bucket: "media" as BucketName, key: "f.bin" as ObjectKey, token: "gone", assetId: "a1" },
      record: { objectRef: "v1", hashes },
      result: {
        bucket: "media" as BucketName, key: "f.bin" as ObjectKey, size: 1, contentType: "text/plain", contentEncoding: null, metageneration: 1,
        etag: "v1", created: new Date(1), updated: new Date(1), hashes, userMeta: {},
      },
      reclaim: [],
    };
    await expect(writesWith({ anonymous: 50 }).createVersion({ version: version("v1", "a1", 1), usageScopes: ["anonymous"], publish }))
      .rejects.toBeInstanceOf(HoldLost);
    expect(await counters()).toEqual({ anonymous: [80, 1] });
  });

  test("sizes near 2^53 do not wrap past the quota", async () => {
    const writes = writesWith({ anonymous: Number.MAX_SAFE_INTEGER });
    await writes.createAsset({ asset: asset("a1", Number.MAX_SAFE_INTEGER - 1), usageScopes: ["anonymous"] });
    for (const size of [2, 100, Number.MAX_SAFE_INTEGER]) {
      await expect(writes.createAsset({ asset: asset("a2", size), usageScopes: ["anonymous"] }), String(size)).rejects.toBeInstanceOf(QuotaExceeded);
    }
    expect(await count("assets")).toBe(1);
  });

  test("the early check refuses only what cannot fit", async () => {
    await setCounter("project:p1", 90, 1);
    const limited = new SqlStorageUsageStore(sql, { ...NO_QUOTAS, project: 100 });
    await expect(limited.admit(["project:p1", "workspace:w1"], 10)).resolves.toBeUndefined();
    await expect(limited.admit(["project:p1", "workspace:w1"], 11)).rejects.toMatchObject({ kind: "project" });
    await expect(limited.admit(["project:new"], 101)).rejects.toMatchObject({ kind: "project" });
    await expect(usage.admit(["project:p1"], Number.MAX_SAFE_INTEGER)).resolves.toBeUndefined();
  });
});

describe("deleteVersion", () => {
  test("two concurrent deletes subtract once, and one of them reports nothing deleted", async () => {
    const writes = writesWith();
    await writes.createAsset({ asset: asset("a1", 10), usageScopes: ["anonymous"] });
    const saved = await writes.createVersion({ version: version("v1", "a1", 7), usageScopes: ["anonymous"] });
    const results = await Promise.all([1, 2].map(() => writes.deleteVersion({ version: saved, usageScopes: ["anonymous"] })));
    expect(results.sort()).toEqual([false, true]);
    expect(await counters()).toEqual({ anonymous: [10, 1] });
  });

  test("deleting the active version unpins it, and deleting another keeps the pin", async () => {
    const writes = writesWith();
    const assets = new SqlMetadataStore(sql);
    await writes.createAsset({ asset: asset("a1", 10) });
    await writes.createVersion({ version: version("v1", "a1", 1) });
    await writes.createVersion({ version: version("v2", "a1", 1) });
    await assets.update("a1", { activeVersionId: "v1" });

    await writes.deleteVersion({ version: version("v2", "a1", 1) });
    expect((await assets.find("a1"))?.activeVersionId).toBe("v1");
    await writes.deleteVersion({ version: version("v1", "a1", 1) });
    expect((await assets.find("a1"))?.activeVersionId ?? null).toBeNull();
  });

  test("a failure after the subtraction rolls it back with the row", async () => {
    const writes = writesWith();
    await writes.createAsset({ asset: asset("a1", 10), usageScopes: ["anonymous"] });
    await writes.createVersion({ version: version("v1", "a1", 7), usageScopes: ["anonymous"] });
    await sql.execute("CREATE TRIGGER broken BEFORE DELETE ON asset_versions BEGIN SELECT RAISE(ABORT, 'disk fault'); END");
    await expect(writes.deleteVersion({ version: version("v1", "a1", 7), usageScopes: ["anonymous"] })).rejects.toThrow("disk fault");
    expect(await counters()).toEqual({ anonymous: [17, 1] });
    expect(await new SqlVersionStore(sql).find("v1")).not.toBeNull();
  });
});

describe("reconciliation", () => {
  const tick = (now: number, budget = 700) => reconcileUsage(ledger, new SubrequestBudget(budget), now);

  async function rowsWithoutCounters() {
    await project("p1", "w1");
    await project("p2", "w1");
    await project("empty");
    const writes = writesWith();
    await writes.createAsset({ asset: asset("a1", 10, "p1") });
    await writes.createVersion({ version: version("v1", "a1", 5) });
    await writes.createAsset({ asset: asset("a2", 100, "p2") });
    await writes.createAsset({ asset: asset("a3", 1000) });
    await writes.createVersion({ version: version("v3", "a3", 1) });
  }

  test("fills in missing counters, corrects wrong ones and removes those whose scope is gone", async () => {
    await rowsWithoutCounters();
    await setCounter("project:p2", 7, 9);
    await setCounter("project:gone", 50, 1);
    await setCounter("workspace:gone", 50, 1);
    await setCounter("something-else", 3, 3);

    await tick(DAY);

    expect(await counters()).toEqual({
      "project:p1": [15, 1], "project:p2": [100, 1], "workspace:w1": [115, 2], anonymous: [1001, 1], "something-else": [3, 3],
    });
  });

  test("an empty local workspace keeps its counter, corrected to zero", async () => {
    await new SqlWorkspaceStore(sql).create({ id: "w9", name: "W", createdAt: 1, updatedAt: 1 }, "u1");
    await setCounter("workspace:w9", 50, 1);
    await tick(DAY);
    expect(await counters()).toEqual({ "workspace:w9": [0, 0] });
  });

  test("agrees with the counter after an asset's own upload is deleted as version 0", async () => {
    const writes = new SqlAtomicWrites(sql, undefined, { assignOriginals: true });
    await writes.createAsset({ asset: asset("a1", 10), usageScopes: ["anonymous"] });
    await writes.createVersion({ version: version("v1", "a1", 5), usageScopes: ["anonymous"] });
    const { rows: [{ id }] } = await sql.execute("SELECT original_version_id AS id FROM assets");
    expect(await writes.deleteVersion({ version: { ...version(String(id), "a1", 10), version: 0 }, usageScopes: ["anonymous"] })).toBe(true);
    expect(await counters()).toEqual({ anonymous: [5, 1] });
    await setCounter("anonymous", 99, 9);
    await tick(DAY);
    expect(await counters()).toEqual({ anonymous: [5, 1] });
  });

  test("a counter that was right keeps its updatedAt", async () => {
    await rowsWithoutCounters();
    await setCounter("project:p1", 15, 1);
    await tick(DAY);
    expect(await usage.get("project:p1")).toEqual({ totalSize: 15, assetCount: 1, updatedAt: 1 });
    expect(await usage.get("project:p2")).toEqual({ totalSize: 100, assetCount: 1, updatedAt: DAY });
  });

  test("uploads and deletes between the reads and the writes of a pass are not lost", async () => {
    await rowsWithoutCounters();
    const writes = writesWith();
    const scopes = ["project:p1", "workspace:w1"];
    let n = 0;
    const raced = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => async (...args: A) => {
      const id = `race${n++}`;
      await writes.createAsset({ asset: asset(id, 3, "p1"), usageScopes: scopes });
      const result = await run(...args);
      if (n % 2) await writes.deleteAsset({ asset: asset(id, 3, "p1"), usageScopes: scopes });
      return result;
    };
    sql.batch = raced(sql.batch.bind(sql));
    const quiet = new SqlAtomicWrites({ execute: sql.execute.bind(sql), batch: (s) => Object.getPrototypeOf(sql).batch.call(sql, s) });
    writes.createAsset = quiet.createAsset.bind(quiet);
    writes.deleteAsset = quiet.deleteAsset.bind(quiet);
    await tick(DAY);

    expect(n).toBeGreaterThan(3);
    const { rows } = await sql.execute("SELECT COUNT(*) AS n, SUM(size) AS size FROM assets WHERE project_id = 'p1'");
    expect((await counters())["project:p1"]).toEqual([Number(rows[0].size) + 5, rows[0].n]);
    expect((await counters())["workspace:w1"]).toEqual([Number(rows[0].size) + 105, Number(rows[0].n) + 1]);
  });

  test("a pass resumes where the budget stopped it, and a new one starts only after a day", async () => {
    for (let i = 0; i < SCOPES_PER_TICK + 20; i++) {
      await project(`p${i}`);
      await writesWith().createAsset({ asset: asset(`a${i}`, 1, `p${i}`) });
    }
    const spent = new SubrequestBudget(20);
    await reconcileUsage(ledger, spent, DAY);
    expect(spent.spent).toBeLessThanOrEqual(20);
    const first = await count("storage_usage");
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(20);

    await tick(DAY + 1);
    expect(await count("storage_usage")).toBe(first + SCOPES_PER_TICK);
    await tick(DAY + 2);
    expect(await count("storage_usage")).toBe(SCOPES_PER_TICK + 20);

    await setCounter("project:p0", 99, 9);
    await tick(DAY + 3);
    expect((await counters())["project:p0"]).toEqual([99, 9]);
    await tick(2 * DAY);
    expect((await counters())["project:p0"]).toEqual([1, 1]);
  });

  test("a scope that cannot be recounted does not block the ones after it, and an unreadable state restarts the pass", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await rowsWithoutCounters();
    await sql.execute("INSERT INTO maintenance_state (name, state, updated_at) VALUES ('storage-usage', '{\"after\":', 1)");
    const recount = ledger.recount.bind(ledger);
    vi.spyOn(ledger, "recount").mockImplementation(async (scope, now) => {
      if (scope === "project:p1") throw new Error("too slow");
      return recount(scope, now);
    });
    await tick(DAY);
    expect(Object.keys(await counters())).toEqual(["anonymous", "project:p2", "workspace:w1"]);
  });

  test("the log gives totals and the assets of deleted projects, and names nothing", async () => {
    await rowsWithoutCounters();
    await project("secret-gone-project");
    await writesWith().createAsset({ asset: asset("a4", 40, "secret-gone-project") });
    await writesWith().createVersion({ version: version("v4", "a4", 2) });
    await sql.execute("DELETE FROM projects WHERE id = 'secret-gone-project'");
    await setCounter("project:p2", 107, 1);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((line: string) => { lines.push(line); });
    await tick(DAY);
    expect(lines).toEqual([
      "Storage usage: checked 5 counters, corrected 4 (1131 bytes added, 7 removed), 0 failed; " +
      "1 assets (42 bytes) belong to projects that no longer exist",
    ]);
  });
});
