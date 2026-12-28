// The blob ledger (ADR-017 §3, §5; migration 0013) against a real SQLite
// engine: the store's transitions, and the reference counts that ride inside
// the asset and version writes.
import { describe, expect, test, vi } from "vitest";
import { createSqliteClient } from "../memory/sqlite-node";
import { SqlBlobRefStore } from "./blob-refs";
import { SqlAtomicWrites } from "./writes";
import { SqlMetadataStore, SqlProjectStore, SqlStorageUsageStore, SqlVersionStore } from "./stores";
import { BLOB_GRACE_MS, type BlobRefKey } from "../../core/blob/model";
import type { OriginalSource } from "../../core/asset/repository";
import { SINGLE_UPLOAD_EXPIRY_SECONDS } from "../../core/asset/usecase/create-upload-session";
import type { AssetMetadata, AssetVersion } from "../../core/asset/model";

const SHA = "ab".repeat(32);
const REF = ref("one");

function ref(copy: string, sha256 = SHA, scope = "w1"): BlobRefKey {
  return { key: `blobs/${scope}/${sha256}/${copy}`, scope, sha256 };
}

async function fixture() {
  const sql = createSqliteClient();
  await new SqlProjectStore(sql).save({ id: "p1", name: "P", ownerId: "u1", createdAt: 0, updatedAt: 0 });
  return {
    sql,
    refs: new SqlBlobRefStore(sql),
    writes: new SqlAtomicWrites(sql),
    assets: new SqlMetadataStore(sql),
    versions: new SqlVersionStore(sql),
    usage: new SqlStorageUsageStore(sql),
  };
}

function asset(id: string, blobKey?: string): AssetMetadata {
  return {
    id, filename: "data.bin", contentType: "application/octet-stream", size: 100, createdAt: 1, expiresAt: 0,
    projectId: "p1", sha256: SHA, integrity: "verified", ...(blobKey && { blobKey }),
  };
}

function version(id: string, assetId: string, blobKey?: string): AssetVersion {
  return {
    id, assetId, version: 0, filename: "data.bin", contentType: "application/octet-stream", size: 40, createdAt: 2,
    sha256: SHA, integrity: "verified", ...(blobKey && { blobKey }),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** An asset row whose upload wrote the blob `ref`. */
async function store(f: Fixture, id: string, blob = REF, usageScopes?: string[]) {
  await f.refs.reserve(blob, 1);
  await f.writes.createAsset({ asset: { ...asset(id, blob.key), sha256: blob.sha256 }, usageScopes, original: { kind: "written", ref: blob } });
}

let copies = 0;
/** What an upload that shares REF passes to its row write. */
async function shared(f: Fixture): Promise<OriginalSource> {
  const reservation = ref(`unused-${copies++}`);
  await f.refs.reserve(reservation, 1);
  return { kind: "shared", ref: REF, reservation: reservation.key };
}

const remove = (f: Fixture, id: string) => f.writes.deleteAsset({ asset: asset(id), cleanupPrefix: `assets/${id}/` });

describe("blob_key on rows", () => {
  test("is read back on assets and versions, and absent for the classic layout", async () => {
    const f = await fixture();
    await store(f, "a1");
    await f.writes.createAsset({ asset: asset("a2") });
    await f.writes.createVersion({ version: version("v1", "a1", REF.key), original: await shared(f) });
    await f.writes.createVersion({ version: version("v2", "a1") });

    expect((await f.assets.find("a1"))?.blobKey).toBe(REF.key);
    expect(await f.assets.find("a2")).not.toHaveProperty("blobKey");
    expect((await f.versions.find("v1"))?.blobKey).toBe(REF.key);
    expect(await f.versions.find("v2")).not.toHaveProperty("blobKey");
  });

  test("never moves once written, whatever a later upsert carries", async () => {
    const f = await fixture();
    await store(f, "a1");
    const { blobKey: _drop, ...copy } = (await f.assets.find("a1"))!;
    await f.writes.saveJob({
      job: { id: "j", assetId: "a1", type: "archive-extraction", status: "completed", createdAt: 1, updatedAt: 2 },
      asset: { ...copy, status: "ready" },
    });
    await f.assets.save({ ...copy, blobKey: "blobs/w1/elsewhere" }, 0);
    expect((await f.assets.find("a1"))?.blobKey).toBe(REF.key);
  });
});

describe("reference counts in the row writes", () => {
  test("each row holding the key is one reference; usage stays per row", async () => {
    const f = await fixture();
    const scopes = ["project:p1", "workspace:w1"];
    await store(f, "a1", REF, scopes);
    await f.writes.createVersion({ version: version("v1", "a1", REF.key), usageScopes: scopes, original: await shared(f) });
    await f.writes.createVersion({ version: version("v2", "a1", REF.key), usageScopes: scopes, original: await shared(f) });

    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 3, state: "ready" });
    // Charged as three copies (ADR-017 §4), not one blob.
    expect((await f.usage.get("workspace:w1"))?.totalSize).toBe(100 + 40 + 40);
  });

  test("deleting one of two versions sharing a blob keeps the blob referenced", async () => {
    const f = await fixture();
    await store(f, "a0");
    await f.writes.createAsset({ asset: asset("a1") });
    for (const id of ["v1", "v2"]) {
      await f.writes.createVersion({ version: version(id, "a1", REF.key), usageScopes: ["project:p1"], original: await shared(f) });
    }
    await remove(f, "a0");

    expect(await f.writes.deleteVersion({ version: (await f.versions.find("v1"))!, usageScopes: ["project:p1"] })).toBe(true);
    const after = await f.refs.find(REF.key);
    expect(after).toMatchObject({ refCount: 1, state: "ready" });
    expect(after?.zeroSince).toBeUndefined();
    expect((await f.usage.get("project:p1"))?.totalSize).toBe(40);

    // A repeated delete is a no-op: no double decrement of either counter.
    expect(await f.writes.deleteVersion({ version: { ...version("v1", "a1", REF.key), version: 1 }, usageScopes: ["project:p1"] })).toBe(false);
    expect((await f.refs.find(REF.key))?.refCount).toBe(1);
    expect((await f.usage.get("project:p1"))?.totalSize).toBe(40);

    await f.writes.deleteVersion({ version: (await f.versions.find("v2"))!, usageScopes: ["project:p1"] });
    const zero = await f.refs.find(REF.key);
    expect(zero?.refCount).toBe(0);
    expect(zero?.zeroSince).toBeGreaterThan(0);
  });

  test("the work of deleting an asset grows in line with its versions", async () => {
    const f = await fixture();
    const cpu = async (work: () => Promise<unknown>) => {
      const before = process.cpuUsage();
      await work();
      const { user, system } = process.cpuUsage(before);
      return user + system;
    };
    const versions = 5000;
    await f.writes.createAsset({ asset: asset("a1") });
    const numbers = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)";
    const writing = await cpu(async () => {
      await f.sql.execute(`INSERT INTO asset_versions (id, asset_id, version, filename, content_type, size, created_at, blob_key)
        ${numbers} SELECT 'v' || i, 'a1', i, 'f', 't', 1, 1, 'blobs/w1/' || i FROM n`, [versions]);
      await f.sql.execute(`INSERT INTO blob_refs (key, ref_count, state, created_at, updated_at)
        ${numbers} SELECT 'blobs/w1/' || i, 1, 'ready', 1, 1 FROM n`, [versions]);
    });
    const deleting = await cpu(() => remove(f, "a1"));

    const { rows } = await f.sql.execute("SELECT COUNT(*) AS released FROM blob_refs WHERE key LIKE 'blobs/%' AND ref_count = 0 AND zero_since > 0");
    expect(rows[0].released).toBe(versions);
    // About 2 when each version is visited once, over 200 when each blob is counted over every version.
    expect(deleting / writing).toBeLessThan(10);
  }, 60_000);

  test("deleting an asset releases its own reference and every version's, counted from the rows", async () => {
    const f = await fixture();
    const other = ref("two", "cd".repeat(32));
    await store(f, "a1");
    await f.writes.createVersion({ version: version("v1", "a1", REF.key), original: await shared(f) });
    await f.refs.reserve(other, 1);
    await f.writes.createVersion({ version: version("v2", "a1", other.key), original: { kind: "written", ref: other } });
    // Another asset in the scope holds the same bytes.
    await f.writes.createAsset({ asset: asset("b1", REF.key), original: await shared(f) });

    await remove(f, "a1");

    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 1 });
    expect((await f.refs.find(REF.key))?.zeroSince).toBeUndefined();
    expect(await f.refs.find(other.key)).toMatchObject({ refCount: 0 });
    expect((await f.refs.find(other.key))?.zeroSince).toBeGreaterThan(0);

    // Repeating the delete changes nothing.
    await remove(f, "a1");
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 1 });
  });
});

describe("where a new row may take its bytes from (ADR-017 §5)", () => {
  test("a ready blob takes one more reference, from an asset or a version", async () => {
    const f = await fixture();
    await store(f, "a1", REF, ["project:p1"]);
    await f.writes.createAsset({ asset: asset("a2", REF.key), original: await shared(f), usageScopes: ["project:p1"] });
    await f.writes.createVersion({ version: version("v1", "a1", REF.key), original: await shared(f), usageScopes: ["project:p1"] });

    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 3, state: "ready" });
    // Usage is per row, as if each held its own copy.
    expect(await f.usage.get("project:p1")).toMatchObject({ totalSize: 240, assetCount: 2 });
  });

  test("a ready blob whose last row went away is still ready, whenever that was", async () => {
    const f = await fixture();
    await store(f, "a1");
    await remove(f, "a1");
    await f.sql.execute("UPDATE blob_refs SET zero_since = 1");
    await f.writes.createAsset({ asset: asset("a2", REF.key), original: await shared(f) });
    const row = await f.refs.find(REF.key);
    expect(row).toMatchObject({ refCount: 1, state: "ready" });
    expect(row?.zeroSince).toBeUndefined();
  });

  test("a classic key's reservation is used up by its row, and never becomes content others can find", async () => {
    const f = await fixture();
    const key = "assets/a1/data.bin";
    await f.refs.reserve({ key, rowId: "a1" }, 1);
    await f.writes.createAsset({ asset: asset("a1"), original: { kind: "classic", key } });
    expect(await f.refs.find(key)).toBeNull();
    expect(await f.refs.findReusable("w1", SHA)).toBeNull();
  });

  test("sharing uses up the upload's own reservation, and is refused without one", async () => {
    const f = await fixture();
    await store(f, "a1");
    const original = await shared(f);
    await f.writes.createAsset({ asset: asset("a2", REF.key), original });
    expect((await f.sql.execute("SELECT key, state FROM blob_refs WHERE key <> ?1", [REF.key])).rows).toMatchObject([{ state: "retired" }]);
    await expect(f.writes.createAsset({ asset: asset("a3", REF.key), original })).rejects.toThrow();
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 2 });
  });

  const CLASSIC = { key: "assets/a2/data.bin", since: 7 };
  const sources: [string, OriginalSource, string][] = [
    ["classic", { kind: "classic", key: CLASSIC.key }, CLASSIC.key],
    ["written", { kind: "written", ref: REF }, REF.key],
    ["shared", { kind: "shared", ref: REF, reservation: ref("mine").key }, REF.key],
    ["adopted", { kind: "adopted", reserved: false, ref: REF, retire: CLASSIC }, REF.key],
  ];
  const sweep = async (f: Fixture, key: string) => { expect(await f.refs.markDeleting([key], Number.MAX_SAFE_INTEGER, 1)).toEqual([key]); };
  const refused: [string, (f: Fixture, key: string) => Promise<void>][] = [
    ["no record", async () => {}],
    ["a record a sweep has taken", async (f, key) => {
      await f.refs.reserve(key === REF.key ? REF : { key, rowId: "a2" }, 1);
      await sweep(f, key);
    }],
    ["a retired record", async (f, key) => { await f.refs.giveUp([key], "a2", 1); }],
  ];
  const wrongState: typeof refused = [
    ["another upload's reservation", async (f) => { await f.refs.reserve(REF, 1); }],
    ["a blob that is not shared any more", async (f) => { await store(f, "a0"); await f.refs.stopReuse(REF.key, 1); }],
  ];
  const used: typeof refused = [["a reservation used up already", async (f) => { await store(f, "a0"); }]];

  for (const [kind, original, key] of sources) {
    const cases = [...refused, ...(kind === "shared" || kind === "adopted" ? wrongState : []), ...(kind === "written" ? used : [])];
    for (const [name, setup] of cases) {
      test(`${kind}: ${name} fails the whole batch`, async () => {
        const f = await fixture();
        await f.writes.createAsset({ asset: asset("holder") });
        await f.refs.reserve(ref("mine"), 1);
        await setup(f, key);
        const before = (await f.sql.execute("SELECT * FROM blob_refs")).rows;

        const row = kind === "classic" ? asset("a2") : asset("a2", REF.key);
        await expect(f.writes.createAsset({ asset: row, original, usageScopes: ["project:p1"] })).rejects.toThrow();
        await expect(f.writes.createVersion({ version: version("v2", "holder", row.blobKey), original, usageScopes: ["project:p1"] })).rejects.toThrow();

        expect(await f.assets.find("a2")).toBeNull();
        expect(await f.versions.find("v2")).toBeNull();
        expect((await f.sql.execute("SELECT * FROM blob_refs")).rows).toEqual(before);
        expect(await f.usage.get("project:p1")).toBeNull();
      });
    }
  }

  test("adopting: the classic object is retired in the same write, from when its last URL expires", async () => {
    const f = await fixture();
    await store(f, "a1");
    await f.refs.reserve({ key: CLASSIC.key, rowId: "a2" }, 1);
    await f.writes.createAsset({ asset: asset("a2", REF.key), original: { kind: "adopted", reserved: true, ref: REF, retire: CLASSIC } });
    expect(await f.refs.find(CLASSIC.key)).toMatchObject({ state: "retired", refCount: 0, zeroSince: 7 });
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 2 });
  });

  test("adopting: a session whose reservation is gone fails, and takes no reference", async () => {
    const f = await fixture();
    await store(f, "a1");
    await expect(f.writes.createAsset({ asset: asset("a2", REF.key), original: { kind: "adopted", reserved: true, ref: REF, retire: CLASSIC } }))
      .rejects.toThrow();
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 1 });
    expect(await f.refs.find(CLASSIC.key)).toBeNull();
  });
});

describe("rows that are written once", () => {
  test("a create never replaces an asset, nor counts it again", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset: asset("a1"), usageScopes: ["project:p1"] });
    await expect(f.writes.createAsset({ asset: { ...asset("a1"), filename: "other.bin" }, usageScopes: ["project:p1"] })).rejects.toThrow();
    expect((await f.assets.find("a1"))?.filename).toBe("data.bin");
    expect(await f.usage.get("project:p1")).toMatchObject({ totalSize: 100, assetCount: 1 });
  });

  test("a version is refused when its asset is gone", async () => {
    const f = await fixture();
    await store(f, "a1");
    await expect(f.writes.createVersion({ version: version("v1", "gone", REF.key), original: await shared(f), usageScopes: ["project:p1"] })).rejects.toThrow();
    expect(await f.versions.find("v1")).toBeNull();
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 1 });
  });
});

describe("deleting rows with classic originals", () => {
  test("an asset's classic object is retired, no earlier than the last URL for it expires", async () => {
    const f = await fixture();
    const createdAt = Date.now();
    await f.writes.createAsset({ asset: { ...asset("a1"), createdAt } });
    await f.writes.deleteAsset({ asset: { ...asset("a1"), createdAt }, cleanupPrefix: "assets/a1/" });
    const row = await f.refs.find("assets/a1/data.bin");
    expect(row).toMatchObject({ state: "retired" });
    expect(row!.zeroSince).toBe(createdAt + SINGLE_UPLOAD_EXPIRY_SECONDS * 1000);
  });

  test("an asset deleted after its URL expired is retired from the delete on", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset: asset("a1") });
    const deletedAt = Date.now();
    await remove(f, "a1");
    expect((await f.refs.find("assets/a1/data.bin"))!.zeroSince).toBeGreaterThanOrEqual(deletedAt);
  });

  test("the versions of a deleted asset are retired until their last URL expires, and nobody else's", async () => {
    const f = await fixture();
    const lifetime = SINGLE_UPLOAD_EXPIRY_SECONDS * 1000;
    const recent = Date.now() - 1000;
    const add = (id: string, assetId: string, createdAt: number, over: Partial<AssetVersion> = {}, original?: OriginalSource) =>
      f.writes.createVersion({ version: { ...version(id, assetId), createdAt, ...over }, original });
    await store(f, "a1");
    await f.writes.createAsset({ asset: asset("b1") });
    await add("v1", "a1", recent);
    await add("v2", "a1", recent - 5000, { filename: "it's 100%.bin" });
    await add("v3", "a1", recent - lifetime);
    await add("old", "a1", recent - lifetime - BLOB_GRACE_MS);
    await add("blob", "a1", recent, { blobKey: REF.key }, await shared(f));
    await add("w1", "b1", recent);

    const deletedAt = vi.spyOn(Date, "now").mockReturnValue(recent + 1000);
    await remove(f, "a1");
    deletedAt.mockRestore();
    const { rows } = await f.sql.execute("SELECT key, zero_since FROM blob_refs WHERE key LIKE 'assets/%/v/%' ORDER BY key");
    expect(rows).toEqual([
      { key: "assets/a1/v/v1/data.bin", zero_since: recent + lifetime },
      { key: "assets/a1/v/v2/it's 100%.bin", zero_since: recent - 5000 + lifetime },
      // Its URL has expired; a write that began before may still be under way.
      { key: "assets/a1/v/v3/data.bin", zero_since: recent + 1000 },
    ]);
  });

  test("a delete that finds no asset retires nothing", async () => {
    const f = await fixture();
    await remove(f, "a1");
    expect(await f.refs.find("assets/a1/data.bin")).toBeNull();
  });

  test("a version's prefix is queued for cleanup in the write that deletes it", async () => {
    const f = await fixture();
    const prefix = "assets/a1/v/v1/";
    const queued = async () => (await f.sql.execute("SELECT prefix FROM cleanup_pending")).rows.map((r) => r.prefix);
    await f.writes.createAsset({ asset: asset("a1") });
    await f.writes.createVersion({ version: version("v1", "a1") });
    expect(await f.writes.deleteVersion({ version: { ...version("v1", "a1"), version: 1 }, cleanupPrefixes: [prefix] })).toBe(true);
    expect(await queued()).toEqual([prefix]);
  });

  test("a delete for expiry spares an asset that was extended", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset: { ...asset("a1"), expiresAt: 5000 }, usageScopes: ["project:p1"] });
    const expire = () => f.writes.deleteAsset({ asset: asset("a1"), usageScopes: ["project:p1"], cleanupPrefix: "assets/a1/", ifExpiredAt: 1000 });
    await expect(expire()).rejects.toThrow();
    expect(await f.assets.find("a1")).not.toBeNull();
    expect((await f.sql.execute("SELECT * FROM cleanup_pending")).rows).toEqual([]);
    expect(await f.usage.get("project:p1")).toMatchObject({ assetCount: 1 });
    await f.assets.update("a1", { expiresAt: 900 });
    await expire();
    expect(await f.assets.find("a1")).toBeNull();
  });
});

describe("adopting a blob for an existing asset row (ADR-017 §4)", () => {
  const job = (id: string) => ({ id, assetId: "a2", type: "integrity-verification" as const, status: "completed" as const, createdAt: 1, updatedAt: 1 });
  const retire = { key: "assets/a2/data.bin", since: 7 };
  const adopt = { ref: REF, retire };

  test("switches blob_key, takes the reference and retires the classic object in the job's write", async () => {
    const f = await fixture();
    await store(f, "a1", REF, ["project:p1"]);
    await f.writes.createAsset({ asset: { ...asset("a2"), integrity: "pending" }, usageScopes: ["project:p1"] });
    const usage = await f.usage.get("project:p1");

    await f.writes.saveVerified({ job: job("j1"), assetId: "a2", sha256: SHA, adopt });

    expect(await f.assets.find("a2")).toMatchObject({ blobKey: REF.key, integrity: "verified" });
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 2, state: "ready" });
    expect(await f.refs.find(retire.key)).toMatchObject({ state: "retired", refCount: 0, zeroSince: 7 });
    expect(await f.usage.get("project:p1")).toEqual(usage);

    // A repeat (or a stale copy of the row) changes nothing: blob_key only ever moves once.
    await f.writes.saveVerified({ job: job("j1"), assetId: "a2", sha256: SHA, adopt });
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 2 });
    await f.writes.saveJob({ job: job("j2"), asset: asset("a2") });
    expect((await f.assets.find("a2"))?.blobKey).toBe(REF.key);
  });

  test("a blob that is not ready fails the whole write: no job, no switch, nothing retired", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset: { ...asset("a2"), integrity: "pending" } });
    await expect(f.writes.saveVerified({ job: job("j1"), assetId: "a2", sha256: SHA, adopt })).rejects.toThrow();
    expect(await f.assets.find("a2")).toMatchObject({ integrity: "pending" });
    expect(await f.assets.find("a2")).not.toHaveProperty("blobKey");
    expect(await f.refs.find(retire.key)).toBeNull();
    expect(await f.refs.find(REF.key)).toBeNull();
  });

  test("a row whose hash is not the blob's is left alone", async () => {
    const f = await fixture();
    await store(f, "a1");
    await f.writes.createAsset({ asset: { ...asset("a2"), sha256: "cd".repeat(32) } });
    await f.writes.saveVerified({ job: job("j1"), assetId: "a2", sha256: "cd".repeat(32), adopt });
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 1 });
    expect(await f.refs.find(retire.key)).toBeNull();
    expect(await f.assets.find("a2")).not.toHaveProperty("blobKey");
  });
});

describe("SqlBlobRefStore", () => {
  test("a key is reserved once", async () => {
    const { refs } = await fixture();
    await refs.reserve(REF, 1000);
    expect(await refs.find(REF.key)).toMatchObject({ ...REF, refCount: 0, state: "uploading", zeroSince: 1000 });
    await expect(refs.reserve(REF, 2000)).rejects.toThrow();
    expect((await refs.find(REF.key))?.zeroSince).toBe(1000);
  });

  test.each([
    ["a blob key", REF],
    ["a classic key", { key: "assets/a1/data.bin", rowId: "a1" }],
  ])("a reservation of %s that reaches the database again after the sweep does not bring the key back", async (_, object) => {
    const f = await fixture();
    const execute = vi.spyOn(f.sql, "execute");
    await f.refs.reserve(object, Date.now());
    const [sql, args] = execute.mock.lastCall!;

    const later = Date.now() + 2 * BLOB_GRACE_MS;
    f.sql["db"].function("unixepoch", () => Math.floor(later / 1000));
    expect(await f.refs.markDeleting([object.key], later - BLOB_GRACE_MS, later)).toEqual([object.key]);
    await f.refs.finishDeleting([object.key], [], later);
    await f.sql.execute(sql, args);
    expect(await f.refs.find(object.key)).toBeNull();
  });

  test("a deleted version does not come back when its reservation and its row write are executed again", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset: asset("a1") });
    const classic = { key: "assets/a1/v/v1/data.bin", rowId: "v1" };
    await f.refs.reserve(classic, Date.now());
    await f.writes.createVersion({ version: version("v1", "a1"), original: { kind: "classic", key: classic.key } });
    expect(await f.writes.deleteVersion({ version: { ...version("v1", "a1"), version: 1 } })).toBe(true);
    await expect(f.refs.reserve(classic, Date.now())).rejects.toThrow();
    await expect(f.writes.createVersion({ version: version("v1", "a1"), original: { kind: "classic", key: classic.key } })).rejects.toThrow();
    expect(await f.versions.find("v1")).toBeNull();
    expect(await f.refs.find(classic.key)).toMatchObject({ state: "retired" });
  });

  test("a deleted duplicate does not come back when its upload's writes are executed again", async () => {
    const f = await fixture();
    await store(f, "a1");
    const original = await shared(f);
    if (original.kind !== "shared") throw new Error(original.kind);
    await f.writes.createAsset({ asset: asset("a2", REF.key), original });
    await remove(f, "a2");

    await expect(f.refs.reserve(ref(original.reservation.split("/").at(-1)!), Date.now())).rejects.toThrow();
    await expect(f.writes.createAsset({ asset: asset("a2", REF.key), original })).rejects.toThrow();
    expect(await f.assets.find("a2")).toBeNull();
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 1 });
  });

  test("a reservation that reaches the database too late is an error for its upload", async () => {
    const f = await fixture();
    f.sql["db"].function("unixepoch", () => Math.floor((Date.now() + BLOB_GRACE_MS) / 1000));
    await expect(f.refs.reserve(REF, Date.now())).rejects.toThrow("too late");
  });

  test("a classic key is not reserved again once its row exists", async () => {
    const f = await fixture();
    const asAsset = { key: "assets/a1/data.bin", rowId: "a1" };
    const asVersion = { key: "assets/a1/v/v1/data.bin", rowId: "v1" };
    await f.writes.createAsset({ asset: asset("a1") });
    await f.writes.createVersion({ version: version("v1", "a1") });
    for (const classic of [asAsset, asVersion]) {
      await expect(f.refs.reserve(classic, 1)).rejects.toThrow();
      expect(await f.refs.find(classic.key)).toBeNull();
    }
  });

  test("findReusable finds a referenced blob by scope and hash, and nothing else", async () => {
    const f = await fixture();
    await f.refs.reserve(ref("reserved"), 1);
    expect(await f.refs.findReusable("w1", SHA)).toBeNull();
    await store(f, "a1");
    expect(await f.refs.findReusable("w1", SHA)).toEqual(REF);
    expect(await f.refs.findReusable("w2", SHA)).toBeNull();
    expect(await f.refs.findReusable("w1", "cd".repeat(32))).toBeNull();
    await remove(f, "a1");
    expect(await f.refs.findReusable("w1", SHA)).toBeNull();
  });

  test("stopReuse: the content is not found any more, and the rows keep their reference", async () => {
    const f = await fixture();
    await store(f, "a1");
    await f.refs.stopReuse(REF.key, 5);
    expect(await f.refs.findReusable(REF.scope, REF.sha256)).toBeNull();
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 1, state: "ready" });
  });

  test("giveUp ends a reservation, and does nothing once the row exists", async () => {
    const f = await fixture();
    await f.refs.reserve(REF, 1);
    await f.refs.giveUp([REF.key, "assets/a1/index"], "a1", 50);
    expect(await f.refs.find(REF.key)).toMatchObject({ state: "retired" });
    expect(await f.refs.find("assets/a1/index")).toMatchObject({ state: "retired", zeroSince: 50 });
    await expect(f.writes.createAsset({ asset: asset("a1", REF.key), original: { kind: "written", ref: REF } })).rejects.toThrow();

    await store(f, "a2", ref("two"));
    await f.refs.giveUp([ref("two").key, "assets/a2/index"], "a2", 50);
    expect(await f.refs.find(ref("two").key)).toMatchObject({ state: "ready", refCount: 1 });
    expect(await f.refs.find("assets/a2/index")).toBeNull();
  });

  test("giveUp does not shorten the wait for a URL that is still valid", async () => {
    const { refs } = await fixture();
    await refs.reserve({ key: "assets/a1/f", rowId: "a1" }, 9000);
    await refs.giveUp(["assets/a1/f"], "a1", 50);
    expect(await refs.find("assets/a1/f")).toMatchObject({ state: "retired", zeroSince: 9000 });
  });

  test("markDeleting takes only what nothing references, once it is old enough, and only once", async () => {
    const f = await fixture();
    await f.refs.reserve(REF, 1000);
    expect(await f.refs.markDeleting([REF.key], 999, 3000)).toEqual([]);
    expect(await f.refs.markDeleting([REF.key], 1000, 3000)).toEqual([REF.key]);
    expect(await f.refs.markDeleting([REF.key], 1000, 3000)).toEqual([]);
    await f.refs.finishDeleting([REF.key], [], 1);
    expect(await f.refs.find(REF.key)).toBeNull();

    await store(f, "a1", ref("two"));
    expect(await f.refs.markDeleting([ref("two").key], Number.MAX_SAFE_INTEGER, 3000)).toEqual([]);
  });

  test("a count that is wrong costs storage, not bytes: a key a row names is never taken", async () => {
    const f = await fixture();
    const other = ref("two");
    await store(f, "a1");
    await f.refs.reserve(other, 1);
    await f.writes.createVersion({ version: version("v1", "a1", other.key), original: { kind: "written", ref: other } });
    await f.sql.execute("UPDATE blob_refs SET ref_count = 0, zero_since = 1");
    for (const { key } of [REF, other]) expect(await f.refs.markDeleting([key], Number.MAX_SAFE_INTEGER, 1)).toEqual([]);
    // Corrected, so that the sweep does not come back to it, and one release later it goes.
    expect(await f.refs.find(REF.key)).toMatchObject({ refCount: 1, state: "ready" });
    expect(await f.refs.find(REF.key)).not.toHaveProperty("zeroSince");
    expect(await f.refs.listSweepable(Number.MAX_SAFE_INTEGER, 10)).toEqual([]);

    await f.sql.execute("UPDATE blob_refs SET ref_count = 1");
    await f.sql.execute("DELETE FROM asset_versions");
    expect(await f.refs.markDeleting([other.key], Number.MAX_SAFE_INTEGER, 1)).toEqual([]);
  });

  test("finishDeleting drops only a row that is being deleted", async () => {
    const f = await fixture();
    await store(f, "a1");
    await f.refs.finishDeleting([REF.key], [], 1);
    expect(await f.refs.find(REF.key)).not.toBeNull();
  });

  test("a classic key that an asset or a version uses is never taken, and its record is dropped", async () => {
    const f = await fixture();
    await f.assets.save(asset("a1"), 0);
    await f.versions.save(version("v1", "a1"));
    for (const [key, rowId] of [["assets/a1/data.bin", "x"], ["assets/a1/v/v1/data.bin", "y"]]) {
      await f.refs.reserve({ key, rowId }, 1);
      expect(await f.refs.markDeleting([key], 0, 1)).toEqual([]);
      expect(await f.refs.find(key)).toMatchObject({ state: "uploading" });
      expect(await f.refs.markDeleting([key], 1, 1)).toEqual([]);
      expect(await f.refs.find(key)).toBeNull();

      await f.refs.reserve({ key, rowId }, 1);
      await f.refs.cancel(key, rowId, 1);
      expect(await f.refs.markDeleting([key], 1, 1)).toEqual([]);
      expect(await f.refs.find(key)).toBeNull();

      await f.refs.giveUp([key], "x", 1);
      expect(await f.refs.find(key)).toMatchObject({ state: "retired" });
      expect(await f.refs.markDeleting([key], 1, 1)).toEqual([]);
      expect(await f.refs.find(key)).toBeNull();
    }
  });

  test("listResent: deleted originals whose link was still valid at the delete and is over now, until they are settled", async () => {
    const f = await fixture();
    await store(f, "with-blob");
    for (const id of ["live", "first-gone"]) await f.assets.save(asset(id), 0);
    for (const id of ["v-live", "v-blob"]) await f.versions.save(version(id, "live"));
    await f.sql.execute("UPDATE asset_versions SET blob_key = ?1 WHERE id = 'v-blob'", [REF.key]);
    await f.sql.execute("UPDATE assets SET original_deleted_at = 1 WHERE id = 'first-gone'");
    const closed = async (key: string, since: number, givenUpAt: number) => {
      await f.refs.reserve({ key, rowId: "x" }, since);
      await f.refs.giveUp([key], "x", givenUpAt);
    };
    const due = [
      "assets/gone/it's 100%.bin", "assets/gone/v", "assets/live/v/v-gone/data.bin", "assets/live/other.bin", "assets/first-gone/data.bin",
      "assets/live/v/v-live/other.bin", "assets/gone/v/v-live/data.bin",
    ];
    const listed = async (before: number) => (await f.refs.listResent(before, 10)).sort();
    for (const [i, key] of due.entries()) await closed(key, 1000 + i, 900);
    for (const key of ["assets/live/data.bin", "assets/live/v/v-live/data.bin", "assets/live/v/v-blob/data.bin", "assets/with-blob/data.bin", "blobs/p_p1/x"]) {
      await closed(key, 1000, 900);
    }
    await f.assets.save(asset("counted"), 0);
    await f.sql.execute("UPDATE assets SET blob_key = 'assets/counted/kept.bin' WHERE id = 'counted'");
    await closed("assets/counted/kept.bin", 1000, 900);
    await f.versions.save(version("v-counted", "live"));
    await f.sql.execute("UPDATE asset_versions SET blob_key = 'assets/live/v/kept.bin' WHERE id = 'v-counted'");
    await closed("assets/live/v/kept.bin", 1000, 900);
    await closed("assets/used/data.bin", 1000, 900);
    await f.sql.execute("UPDATE blob_refs SET ref_count = 1 WHERE key = 'assets/used/data.bin'");
    await closed("assets/over/data.bin", 1000, 1000);
    await closed("assets/later/data.bin", 2001, 900);
    await f.refs.reserve({ key: "assets/open/data.bin", rowId: "y" }, 1000);
    await f.refs.reserve({ key: "assets/cancelled/data.bin", rowId: "y" }, 1000);
    await f.refs.cancel("assets/cancelled/data.bin", "y", 900);

    expect(await listed(2000)).toEqual([...due].sort());
    expect(await listed(1001)).toEqual(due.slice(0, 2).sort());
    expect(await f.refs.listResent(2000, 3)).toHaveLength(3);
    await f.refs.resentDeleted(due.slice(0, 4), 2000);
    expect(await listed(2000)).toEqual(due.slice(4).sort());
    expect(await f.refs.find(due[0]!)).toMatchObject({ state: "retired", zeroSince: 1000 });
  });

  test("a classic key that no row resolves to is taken: other names, other ids, and rows that use a blob", async () => {
    const f = await fixture();
    await store(f, "a1");
    await f.assets.save(asset("a2"), 0);
    await f.versions.save(version("v2", "a2"));
    await f.sql.execute("UPDATE asset_versions SET blob_key = ?1 WHERE id = 'v2'", [REF.key]);
    for (const key of [
      "assets/a1/data.bin", "assets/a2/v/v2/data.bin", "assets/a2/other.bin", "assets/a3/data.bin",
      "assets/a2/v/v9/data.bin", "assets/a1/v/v2/data.bin", "assets/a2/_archive/container.v1",
    ]) {
      await f.refs.reserve({ key, rowId: "x" }, 1);
      expect(await f.refs.markDeleting([key], 1, 1), key).toEqual([key]);
    }
  });

  test("a key given up while a sweep deletes its object is swept once more: a late write may have landed", async () => {
    const f = await fixture();
    await f.refs.reserve({ key: "assets/a1/data.bin", rowId: "a1" }, 1);
    expect(await f.refs.markDeleting(["assets/a1/data.bin"], 1, 1)).toEqual(["assets/a1/data.bin"]);
    await f.refs.giveUp(["assets/a1/data.bin"], "a1", 5);
    await f.refs.finishDeleting(["assets/a1/data.bin"], [], 5);
    expect(await f.refs.listSweepable(5, 10)).toEqual([{ key: "assets/a1/data.bin", state: "retired" }]);
  });

  test("listSweepable: what markDeleting would accept, plus what a sweep left unfinished", async () => {
    const f = await fixture();
    await f.refs.reserve(ref("old"), 1000);
    await f.refs.reserve(ref("young"), 9000);
    await f.refs.reserve(ref("locked"), 9000);
    await f.refs.markDeleting([ref("locked").key], 9000, 9000);
    await f.refs.giveUp(["assets/a2/data.bin"], "a2", 1000);
    await store(f, "a1", ref("held"));
    expect(await f.refs.listSweepable(5000, 10)).toEqual([
      { key: ref("locked").key, state: "deleting" }, { key: "assets/a2/data.bin", state: "retired" }, { key: ref("old").key, state: "uploading" },
    ]);
  });

  test("known: recorded in the ledger, or named by a row the ledger does not know of", async () => {
    const f = await fixture();
    await f.refs.reserve(REF, 1000);
    await f.writes.createAsset({ asset: asset("a1", "blobs/w1/x/asset") });
    await f.writes.createVersion({ version: version("v1", "a1", "blobs/w1/x/version") });
    expect(await f.refs.known([REF.key, "blobs/w1/x/asset", "blobs/w1/x/version", "blobs/w1/none"]))
      .toEqual(new Set([REF.key, "blobs/w1/x/asset", "blobs/w1/x/version"]));
    expect(await f.refs.known([])).toEqual(new Set());
  });
});
