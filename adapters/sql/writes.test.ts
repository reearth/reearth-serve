// The composite writes, against a real SQLite engine: they must land as one
// unit, so a failing statement leaves none of the other rows behind (ADR-012 §3).
import { afterEach, describe, expect, test, vi } from "vitest";
import { createSqliteClient } from "../memory/sqlite-node";
import { SqlAtomicWrites } from "./writes";
import { SqlCleanupPendingStore, SqlJobStore, SqlMetadataStore, SqlProjectStore, SqlStorageUsageStore, SqlVersionStore } from "./stores";
import { SqlSiteHostStore } from "./site-hosts";
import type { SiteHost } from "../../core/site/repository";
import type { AssetMetadata } from "../../core/asset/model";
import type { AssetVersion } from "../../core/asset/model";
import type { Job } from "../../core/job/model";
import { SqlCompatStore } from "./compat";
import { WriteOutcomeUnknown } from "../libsql/client";
import { HoldLost, NotCurrent, ProjectGone } from "../../core/asset/repository";
import type { CompatPublish, LeaseToken } from "../../core/compat/repository";
import type { BucketName, CredentialId, ObjectKey, UploadId } from "../../core/compat/model";
import type { SqlClient } from "../../core/sql/port";

async function recordOf(sql: SqlClient, objectRef: string) {
  const row = (await sql.execute("SELECT generation, md5, crc32c FROM compat_hashes WHERE object_ref = ?1", [objectRef])).rows[0];
  if (!row) return null;
  const hashes = row.md5 === null ? null : { md5: new Uint8Array(row.md5 as Uint8Array), crc32c: Number(row.crc32c) };
  return { generation: Number(row.generation), hashes };
}

async function fixture() {
  const sql = createSqliteClient();
  await new SqlProjectStore(sql).save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
  return {
    sql,
    hosts: new SqlSiteHostStore(sql),
    writes: new SqlAtomicWrites(sql),
    assets: new SqlMetadataStore(sql),
    versions: new SqlVersionStore(sql),
    jobs: new SqlJobStore(sql),
    usage: new SqlStorageUsageStore(sql),
    pending: new SqlCleanupPendingStore(sql),
  };
}

const asset: AssetMetadata = {
  id: "a1",
  filename: "data.zip",
  contentType: "application/zip",
  size: 500,
  createdAt: 1000,
  expiresAt: 0,
  projectId: "p1",
  type: "archive",
  status: "pending",
  archiveFormat: "zip",
  jobId: "a1",
};

const job: Job = {
  id: "a1",
  assetId: "a1",
  type: "archive-extraction",
  status: "pending",
  createdAt: 1000,
  updatedAt: 1000,
  projectId: "p1",
};

const version: AssetVersion = {
  id: "v1",
  assetId: "a1",
  version: 0,
  filename: "data.zip",
  contentType: "application/zip",
  size: 500,
  createdAt: 1000,
};

describe("SqlAtomicWrites.createAsset", () => {
  test("writes the asset, its job and every usage counter", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset, job, usageScopes: ["project:p1", "workspace:ws1"] });

    expect((await f.assets.find("a1"))?.jobId).toBe("a1");
    expect((await f.jobs.find("a1"))?.status).toBe("pending");
    expect(await f.usage.get("project:p1")).toMatchObject({ totalSize: 500, assetCount: 1 });
    expect(await f.usage.get("workspace:ws1")).toMatchObject({ totalSize: 500, assetCount: 1 });
  });

  test("writes nothing but the asset when there is no job and no project", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset: { ...asset, jobId: undefined, projectId: undefined } });
    expect(await f.assets.find("a1")).not.toBeNull();
    expect(await f.jobs.find("a1")).toBeNull();
  });

  test("writes nothing when the asset's project is gone", async () => {
    const f = await fixture();
    const inGoneProject = { asset: { ...asset, projectId: "gone" }, job, usageScopes: ["project:gone", "workspace:ws1"] };
    await expect(f.writes.createAsset(inGoneProject)).rejects.toBeInstanceOf(ProjectGone);
    expect(await f.assets.find("a1")).toBeNull();
    expect(await f.jobs.find("a1")).toBeNull();
    expect(await f.usage.get("project:gone")).toBeNull();
    expect(await f.usage.get("workspace:ws1")).toBeNull();
  });

  test("matches what MetadataStore.save writes for the same asset", async () => {
    const viaBatch = await fixture();
    const viaStore = await fixture();
    await viaBatch.writes.createAsset({ asset });
    await viaStore.assets.save(asset, 3600);
    expect(await viaBatch.assets.find("a1")).toEqual(await viaStore.assets.find("a1"));
  });

  test("creates the asset with the access mode it carries, and a later save keeps it", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset: { ...asset, access: "restricted" } });
    expect((await f.assets.find("a1"))?.access).toBe("restricted");
    await f.assets.save({ ...asset, status: "ready" }, 3600);
    expect((await f.assets.find("a1"))?.access).toBe("restricted");
  });
});

describe("SqlAtomicWrites.createVersion", () => {
  test("returns the assigned version number and adds its size, not an asset, to the counters", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset });
    const first = await f.writes.createVersion({ version, job, usageScopes: ["project:p1"] });
    const second = await f.writes.createVersion({ version: { ...version, id: "v2" } });

    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect((await f.jobs.find("a1"))?.status).toBe("pending");
    expect(await f.usage.get("project:p1")).toMatchObject({ totalSize: 500, assetCount: 0 });
  });

  test("writes nothing when the version's asset is gone", async () => {
    const f = await fixture();
    await expect(f.writes.createVersion({
      version, job, verificationJob: { ...job, id: "verify" }, usageScopes: ["project:p1", "workspace:ws1"],
    })).rejects.toThrow("the asset no longer exists");
    expect(await f.versions.find("v1")).toBeNull();
    expect([await f.jobs.find("a1"), await f.jobs.find("verify")]).toEqual([null, null]);
    expect(await f.usage.get("project:p1")).toBeNull();
    expect(await f.usage.get("workspace:ws1")).toBeNull();
  });

  test("a failing statement rolls the whole batch back", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset });
    await f.writes.createVersion({ version, usageScopes: ["project:p1"] });

    // Same version id: the INSERT violates the primary key, so the job row and
    // the usage increment queued alongside it must not survive either.
    await expect(
      f.writes.createVersion({
        version,
        job: { ...job, id: "should-not-exist" },
        usageScopes: ["project:p1"],
      }),
    ).rejects.toThrow();

    expect(await f.jobs.find("should-not-exist")).toBeNull();
    expect(await f.usage.get("project:p1")).toMatchObject({ totalSize: 500, assetCount: 0 });
    expect(await f.versions.count("a1")).toBe(1);
  });
});

describe("SqlAtomicWrites with a compat publish", () => {
  const media = "media" as BucketName;
  const key = "j.zip" as ObjectKey;
  const hashes = { md5: new Uint8Array(16).fill(7), crc32c: 42 };

  const NOW = 1_700_000_000_000;
  const seed = NOW * 1000;
  afterEach(() => { vi.useRealTimers(); });

  async function leased() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const f = await fixture();
    const compat = new SqlCompatStore(f.sql);
    await compat.insertBucket({ name: media, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
    const claim = await compat.claim(media, key, "object", 1000, 0);
    if (claim.kind !== "claimed") throw new Error(claim.kind);
    await f.writes.createAsset({ asset: { ...asset, jobId: undefined, activeVersionId: "pinned" } });
    await compat.bind(media, key, claim.token, asset.id);
    await compat.lease(media, key, "lease-1" as LeaseToken, 1000, 0);
    await compat.createUpload({
      id: "up1" as UploadId, protocol: "gcs", bucket: media, key, credentialId: "c1" as CredentialId,
      meta: { contentType: "application/zip", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null },
      expiresAt: 10_000, revision: 3, phase: { state: "failed", error: { code: "busy" } },
    }, 0);
    const publish = (revision: number, token: string, reclaim: string[] = []): CompatPublish => ({
      upload: { id: "up1" as UploadId, revision },
      hold: { kind: "lease", bucket: media, key, token, assetId: asset.id },
      record: { objectRef: "v9", hashes },
      result: {
        bucket: media, key, size: 500, contentType: "application/zip", contentEncoding: null, metageneration: 1, etag: "v9",
        created: new Date(1000), updated: new Date(1000), hashes, userMeta: {},
      },
      reclaim,
    });
    const write = (p: CompatPublish) =>
      f.writes.createVersion({ version: { ...version, id: "v9" }, job: { ...job, id: "j9", versionId: "v9" }, usageScopes: ["project:p1"], publish: p });
    return { f, compat, publish, write };
  }

  test("a publish that queues a prefix again gives it a later time, so an earlier delete does not take it out", async () => {
    const { f, publish, write } = await leased();
    await f.pending.add("assets/earlier/");
    const [{ createdAt }] = await f.pending.list(1);
    await write(publish(3, "lease-1", ["assets/earlier/"]));
    await f.pending.remove(["assets/earlier/"], createdAt);
    expect(await f.pending.list(10)).toMatchObject([{ prefix: "assets/earlier/" }]);
  });

  test.each([
    ["the session moved on", 2, "lease-1"],
    ["the lease was taken over", 3, "lease-2"],
  ])("R5: a publish whose %s writes no row", async (_, revision, token) => {
    const { f, compat, publish, write } = await leased();
    await expect(write(publish(revision, token, ["assets/earlier/"]))).rejects.toBeInstanceOf(HoldLost);

    expect(await f.versions.find("v9")).toBeNull();
    expect(await f.jobs.find("j9")).toBeNull();
    expect(await f.usage.get("project:p1")).toBeNull();
    expect((await f.assets.find(asset.id))?.activeVersionId).toBe("pinned");
    expect([await recordOf(f.sql, "v9"), await recordOf(f.sql, asset.id)]).toEqual([null, null]);
    expect(await compat.findUpload("up1" as UploadId)).toMatchObject({ revision: 3, phase: { state: "failed" } });
    expect((await compat.records(media, [{ objectRef: "probe", assetId: "x" }])).get("probe")?.generation).toBe(seed + 1);
    expect(await f.pending.list(10)).toEqual([]);
  });

  test("R5: a publish that holds writes every row, at the bucket's next generation", async () => {
    const { f, compat, publish, write } = await leased();
    expect((await compat.records(media, [{ objectRef: "observed", assetId: "x" }])).get("observed")?.generation).toBe(seed + 1);
    const written = await write(publish(3, "lease-1", ["assets/earlier/", "assets/a1/v/earlier/"]));

    expect(written).toMatchObject({ id: "v9", version: 1, generation: seed + 3 });
    expect(await recordOf(f.sql, asset.id)).toEqual({ generation: seed + 2, hashes: null });
    expect(await f.jobs.find("j9")).not.toBeNull();
    expect(await f.usage.get("project:p1")).toMatchObject({ totalSize: 500 });
    expect((await f.assets.find(asset.id))?.activeVersionId ?? null).toBeNull();
    expect(await recordOf(f.sql, "v9")).toEqual({ generation: seed + 3, hashes });
    expect(await compat.findUpload("up1" as UploadId)).toMatchObject({
      revision: 4, phase: { state: "committed", result: { etag: "v9", generation: seed + 3, hashes } },
    });
    expect((await f.pending.list(10)).map((p) => p.prefix).sort()).toEqual(["assets/a1/v/earlier/", "assets/earlier/"]);
  });

  test("a publish first records the asset's older unrecorded versions, oldest first, below its own generation", async () => {
    const { f, compat, publish, write } = await leased();
    await f.writes.createVersion({ version: { ...version, id: "v8", createdAt: 9_999_999_999_999 } });
    const written = await write(publish(3, "lease-1"));

    expect(written).toMatchObject({ id: "v9", version: 2, generation: seed + 3 });
    expect(await compat.findUpload("up1" as UploadId)).toMatchObject({ phase: { state: "committed", result: { generation: seed + 3 } } });
    expect([await recordOf(f.sql, asset.id), await recordOf(f.sql, "v8")])
      .toEqual([{ generation: seed + 1, hashes: null }, { generation: seed + 2, hashes: null }]);
  });
});

describe("SqlAtomicWrites.saveJob", () => {
  test("writes the job and the asset that mirrors it", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset, job });

    await f.writes.saveJob({
      job: { ...job, status: "completed", fileCount: 12 },
      asset: { ...asset, status: "ready", fileCount: 12 },
    });

    expect(await f.jobs.find("a1")).toMatchObject({ status: "completed", fileCount: 12 });
    expect(await f.assets.find("a1")).toMatchObject({ status: "ready", fileCount: 12 });
  });

  test("does not re-create an asset deleted after the mirror was read", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset, job });
    await f.assets.setProtection("a1", { access: "restricted" });
    const read = (await f.assets.find("a1"))!;

    await f.writes.deleteAsset({ asset: read, cleanupPrefix: "assets/a1/" });
    await f.writes.saveJob({
      job: { ...job, status: "completed" },
      asset: { ...read, status: "ready", fileCount: 12 },
    });

    expect(await f.assets.find("a1")).toBeNull();
  });

  test("keeps fields edited after the mirror was read", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset, job });
    const read = (await f.assets.find("a1"))!;

    await f.assets.update("a1", { description: "edited", userMeta: { k: "v" } });
    await f.writes.saveJob({ job: { ...job, status: "running" }, asset: { ...read, status: "extracting" } });

    expect(await f.assets.find("a1")).toMatchObject({ status: "extracting", description: "edited", userMeta: { k: "v" } });
  });

  test("a job status update keeps the container record on the asset and the version, and the version's own entity tag", async () => {
    const f = await fixture();
    const container = { index: "assets/a1/_archive/container.v1", directory: { offset: 10, size: 20 }, rootPrefix: "" };
    const versionContainer = { ...container, index: "assets/a1/v/v1/_archive/container.v1" };
    await f.writes.createAsset({ asset: { ...asset, container } });
    await f.writes.createVersion({ version: { ...version, container: versionContainer, storeEtag: '"tag-2"' } });

    const storedAsset = (await f.assets.find("a1"))!;
    const storedVersion = (await f.versions.find("v1"))!;
    await f.writes.saveJob({
      job: { ...job, status: "completed", fileCount: 3 },
      asset: { ...storedAsset, status: "ready", fileCount: 3 },
      version: { ...storedVersion, status: "ready", fileCount: 3 },
    });

    expect((await f.assets.find("a1"))?.container).toEqual(container);
    expect(await f.versions.find("v1")).toMatchObject({ container: versionContainer, storeEtag: '"tag-2"' });
  });

  test.each([
    ["has another status", { status: "completed" as const }],
    ["was written again", { updatedAt: job.updatedAt + 1 }],
  ])("writes nothing when the job %s than the one that was seen", async (_, change) => {
    const f = await fixture();
    const now = { ...job, ...change };
    await f.writes.createAsset({ asset: { ...asset, status: "extracting" }, job: now });
    await f.writes.createVersion({ version });

    expect(await f.writes.saveJob({
      job: { ...job, status: "failed" }, asset: { ...asset, status: "failed" }, version: { ...version, status: "failed" }, seen: job,
    })).toBe(false);

    expect((await f.jobs.find("a1"))?.status).toBe(now.status);
    expect((await f.assets.find("a1"))?.status).toBe("extracting");
    expect((await f.versions.find("v1"))?.status).not.toBe("failed");
  });

  test("writes all rows over the state that was seen, and does not bring a deleted job back", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset, job });
    const write = () => f.writes.saveJob({ job: { ...job, status: "completed" }, asset: { ...asset, status: "ready" }, seen: job });
    expect(await write()).toBe(true);
    expect((await f.jobs.find("a1"))?.status).toBe("completed");
    expect((await f.assets.find("a1"))?.status).toBe("ready");
    await f.jobs.delete("a1");
    expect(await write()).toBe(false);
    expect(await f.jobs.find("a1")).toBeNull();
  });

  test("writes a first job only while there is none, and leaves the asset alone otherwise", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset: { ...asset, status: "ready" } });
    const write = (status: "pending" | "failed") => f.writes.saveJob({ job: { ...job, status }, asset: { ...asset, status }, seen: null });
    expect(await write("pending")).toBe(true);
    expect(await write("failed")).toBe(false);
    expect((await f.jobs.find("a1"))?.status).toBe("pending");
    expect((await f.assets.find("a1"))?.status).toBe("pending");
  });

  test.each([["a first job", null], ["a job that was seen", job]])("with needsOriginal writes %s only while the asset has its original file", async (_, seen) => {
    const f = await fixture();
    const write = () => f.writes.saveJob({ job: { ...job, status: "failed" }, asset: { ...asset, status: "failed" }, seen, needsOriginal: true });
    if (seen) await f.jobs.save(seen);
    expect(await write()).toBe(false);
    expect((await f.jobs.find("a1"))?.status).toBe(seen?.status);

    await f.writes.createAsset({ asset });
    // The second is how a release without the column leaves a row whose original is gone.
    for (const gone of ["original_deleted_at = 1", "original_deleted_at = NULL, integrity = 'verified', sha256 = NULL"]) {
      await f.sql.execute(`UPDATE assets SET ${gone} WHERE id = 'a1'`);
      expect(await write(), gone).toBe(false);
      expect((await f.assets.find("a1"))?.status).not.toBe("failed");
    }

    await f.sql.execute("UPDATE assets SET integrity = NULL WHERE id = 'a1'");
    expect(await write()).toBe(true);
    expect((await f.jobs.find("a1"))?.status).toBe("failed");
    expect((await f.assets.find("a1"))?.status).toBe("failed");
  });

  test("writes the job alone when the asset is gone", async () => {
    const f = await fixture();
    await f.writes.saveJob({ job: { ...job, status: "failed" } });
    expect((await f.jobs.find("a1"))?.status).toBe("failed");
    expect(await f.assets.find("a1")).toBeNull();
  });
});

describe("SqlAtomicWrites.deleteAsset", () => {
  test.each(["stale version", "lost reply", "write error"])("a conditional delete reports a %s without another read", async (failure) => {
    const { sql, writes, assets } = await fixture();
    await writes.createAsset({ asset });
    const error = failure === "lost reply" ? new WriteOutcomeUnknown("timeout") : new Error("write failed");
    const batch = sql.batch.bind(sql);
    if (failure === "stale version") await writes.createVersion({ version });
    else vi.spyOn(sql, "batch").mockImplementationOnce(async (steps) => {
      if (failure === "lost reply") await batch(steps);
      else await writes.createVersion({ version });
      throw error;
    });
    const read = vi.spyOn(sql, "execute");
    const result = writes.deleteAsset({ asset, ifCurrent: asset.id });
    if (failure === "stale version") await expect(result).rejects.toBeInstanceOf(NotCurrent);
    else await expect(result).rejects.toBe(error);
    expect(read).not.toHaveBeenCalled();
    expect(!!await assets.find(asset.id)).toBe(failure !== "lost reply");
  });

  test("removes rows, decrements usage by asset plus versions, and queues the prefix", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset, usageScopes: ["project:p1"] });
    await f.writes.createVersion({ version: { ...version, size: 300 }, usageScopes: ["project:p1"] });

    await f.writes.deleteAsset({ asset, usageScopes: ["project:p1"], cleanupPrefix: "assets/a1/" });

    expect(await f.assets.find("a1")).toBeNull();
    expect((await f.versions.findByAssetId("a1")).items).toEqual([]);
    expect(await f.usage.get("project:p1")).toMatchObject({ totalSize: 0 });
    expect((await f.pending.list(10)).map((p) => p.prefix)).toEqual(["assets/a1/"]);
  });

  test("a repeated delete does not decrement usage again", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset: { ...asset, id: "a2" }, usageScopes: ["project:p1"] });
    await f.writes.createAsset({ asset, usageScopes: ["project:p1"] });

    await f.writes.deleteAsset({ asset, usageScopes: ["project:p1"], cleanupPrefix: "assets/a1/" });
    await f.writes.deleteAsset({ asset, usageScopes: ["project:p1"], cleanupPrefix: "assets/a1/" });

    expect(await f.usage.get("project:p1")).toMatchObject({ totalSize: 500, assetCount: 1 });
  });

  function siteHost(over: Partial<SiteHost>): SiteHost {
    return {
      hostname: "map.serve.example.test", assetId: "a1", projectId: "p1", kind: "subdomain",
      verifiedAt: null, disabledAt: null, previews: false, releasedAt: null, createdAt: 1000,
      createdBy: "u1", verificationToken: null, certificateStatus: null, ...over,
    };
  }

  test("releases the asset's active site hosts in the same write and returns them", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset });
    await f.writes.createAsset({ asset: { ...asset, id: "a2", jobId: undefined } });
    await f.hosts.insert(siteHost({}));
    await f.hosts.insert(siteHost({ hostname: "maps.example.com", kind: "custom", verifiedAt: 1500 }));
    await f.hosts.insert(siteHost({ hostname: "old.serve.example.test" }));
    await f.hosts.release(siteHost({ hostname: "old.serve.example.test" }), 100);
    await f.hosts.insert(siteHost({ hostname: "other.serve.example.test", assetId: "a2" }));

    const { releasedSiteHosts } = await f.writes.deleteAsset({ asset, cleanupPrefix: "assets/a1/", releasedAt: 9000 });

    expect(releasedSiteHosts.map((h) => h.hostname).sort()).toEqual(["map.serve.example.test", "maps.example.com"]);
    expect(releasedSiteHosts.find((h) => h.kind === "custom")).toMatchObject({ verifiedAt: 1500, releasedAt: 9000, assetId: null });
    expect(await f.hosts.find("map.serve.example.test")).toMatchObject({ releasedAt: 9000, assetId: null });
    expect(await f.hosts.purgeCustomDomainsBefore(10000, 100)).toEqual(["maps.example.com"]);
    expect(await f.hosts.find("map.serve.example.test")).toMatchObject({ projectId: "p1", releasedAt: 9000 });
    expect((await f.hosts.find("old.serve.example.test"))?.releasedAt).toBe(100);
    expect(await f.hosts.find("other.serve.example.test")).toMatchObject({ releasedAt: null, assetId: "a2" });
  });

  // compliance#258 REL-11: the release used to commit on its own first.
  test("a failed delete leaves the asset's site hosts serving it", async () => {
    const f = await fixture();
    await f.writes.createAsset({ asset, usageScopes: ["project:p1"] });
    await f.hosts.insert(siteHost({}));
    await f.sql.execute(
      "CREATE TRIGGER fail_asset_delete BEFORE DELETE ON assets BEGIN SELECT RAISE(ABORT, 'D1 down'); END",
    );

    await expect(
      f.writes.deleteAsset({ asset, usageScopes: ["project:p1"], cleanupPrefix: "assets/a1/" }),
    ).rejects.toThrow();

    expect(await f.assets.find("a1")).not.toBeNull();
    expect(await f.hosts.find("map.serve.example.test")).toMatchObject({ releasedAt: null, assetId: "a1" });
    expect(await f.usage.get("project:p1")).toMatchObject({ totalSize: 500, assetCount: 1 });
    expect(await f.pending.list(10)).toEqual([]);
  });
});
