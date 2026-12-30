import { describe, expect, test } from "vitest";
import { fixture } from "./memory/fixture";
import { MemoryProjectStore } from "./memory/site-fixture";
import { createSqliteClient } from "./memory/sqlite-node";
import { SqlAtomicWrites } from "./sql/writes";
import { SqlMetadataStore, SqlProjectStore, SqlVersionStore } from "./sql/stores";
import { SqlCompatStore } from "./sql/compat";
import { checkExpiryChange } from "../core/asset/usecase";
import type { AssetMetadata, AssetVersion } from "../core/asset/model";
import type { AtomicWrites, MetadataStore, VersionStore } from "../core/asset/repository";
import type { CompatPublish, CompatStore } from "../core/compat/repository";
import type { BucketName, CredentialId, ObjectKey, UploadId } from "../core/compat/model";

type Stores = { writes: AtomicWrites; metadata: MetadataStore; versions: VersionStore; compat: CompatStore };

const project = { id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1" };

const stores: [string, () => Promise<Stores>][] = [
  ["memory", async () => {
    const projects = new MemoryProjectStore();
    await projects.save(project);
    const f = await fixture({ projects });
    return { writes: f.deps.writes, metadata: f.deps.metadata, versions: f.deps.versions, compat: f.deps.compat };
  }],
  ["sql", async () => {
    const sql = createSqliteClient();
    await new SqlProjectStore(sql).save(project);
    return { writes: new SqlAtomicWrites(sql), metadata: new SqlMetadataStore(sql), versions: new SqlVersionStore(sql), compat: new SqlCompatStore(sql) };
  }],
];

const base: AssetMetadata = {
  id: "c0ffee00c0ffee00",
  filename: "data.zip",
  contentType: "application/zip",
  size: 10,
  createdAt: 1000,
  expiresAt: 0,
  projectId: "p1",
  type: "archive",
  status: "pending",
  archiveFormat: "zip",
};

const version: AssetVersion = {
  id: "v1", assetId: base.id, version: 0, filename: "data.zip", contentType: "application/zip", size: 10, createdAt: 2000,
};

const media = "media" as BucketName;
const key = "assets/c0/data.zip" as ObjectKey;

async function claimedPublish(s: Stores): Promise<CompatPublish> {
  await s.compat.insertBucket({ name: media, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  const claim = await s.compat.claim(media, key, "object", 1000, 0);
  if (claim.kind !== "claimed") throw new Error(claim.kind);
  await s.compat.createUpload({
    id: "up1" as UploadId, protocol: "gcs", bucket: media, key, credentialId: "c1" as CredentialId,
    meta: { contentType: "application/zip", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null },
    expiresAt: 10_000, revision: 1, phase: { state: "failed", error: { code: "busy" } },
  }, 0);
  const hashes = { md5: new Uint8Array(16), crc32c: 0 };
  return {
    upload: { id: "up1" as UploadId, revision: 1 },
    hold: { kind: "claim", bucket: media, key, token: claim.token, assetId: base.id },
    record: { objectRef: base.id, hashes },
    result: {
      bucket: media, key, size: 10, contentType: "application/zip", contentEncoding: null, metageneration: 1, etag: base.id,
      created: new Date(1000), updated: new Date(1000), hashes, userMeta: {},
    },
    reclaim: [],
  };
}

describe.each(stores)("an asset created restricted is never observable as public (%s)", (_, open) => {
  const accessOf = async (s: Stores) => (await s.metadata.find(base.id))?.access;

  test("through creation, a compat publish, job-status saves and a new version", async () => {
    const s = await open();
    await s.writes.createAsset({ asset: { ...base, access: "restricted" }, publish: await claimedPublish(s) });
    expect(await accessOf(s)).toBe("restricted");

    await s.metadata.save({ ...base, status: "ready" }, 0);
    expect(await accessOf(s)).toBe("restricted");

    const stale: AssetMetadata = { ...base, status: "ready", access: "public" };
    await s.metadata.save(stale, 0);
    expect(await accessOf(s)).toBe("restricted");

    await s.writes.createVersion({ version });
    await s.metadata.update(base.id, { activeVersionId: null });
    expect(await accessOf(s)).toBe("restricted");
  });

  test("created restricted without a compat publish", async () => {
    const s = await open();
    await s.writes.createAsset({ asset: { ...base, access: "restricted" } });
    expect(await accessOf(s)).toBe("restricted");
  });

  test("a create of an id that already exists keeps the mode the row has", async () => {
    const s = await open();
    await s.writes.createAsset({ asset: base });
    await s.metadata.setProtection(base.id, { access: "restricted" });
    await s.writes.createAsset({ asset: base }).catch(() => {});
    expect(await accessOf(s)).toBe("restricted");
    await s.writes.createAsset({ asset: { ...base, access: "public" } }).catch(() => {});
    expect(await accessOf(s)).toBe("restricted");
  });

  test("an asset created with no mode reads public, as a REST upload always has", async () => {
    const s = await open();
    await s.writes.createAsset({ asset: base });
    expect(await accessOf(s) ?? "public").toBe("public");
  });
});

test.each(stores)("null restores the unset asset and version fields (%s)", async (_, open) => {
  const { writes, metadata, versions } = await open();
  await writes.createAsset({ asset: base });
  await writes.createVersion({ version });
  const originalAsset = await metadata.find(base.id);
  const originalVersion = await versions.find(version.id);
  const userMeta = { key: "value" };
  await metadata.update(base.id, { description: "text", userMeta });
  await versions.update(version.id, { userMeta });
  expect(await metadata.find(base.id)).toMatchObject({ description: "text", userMeta });
  expect(await versions.find(version.id)).toMatchObject({ userMeta });

  await metadata.update(base.id, { description: null, userMeta: null });
  expect(await metadata.find(base.id)).toEqual(originalAsset);
  expect(await versions.find(version.id)).toMatchObject({ userMeta });
  await versions.update(version.id, { userMeta: null });
  expect(await versions.find(version.id)).toEqual(originalVersion);
});

describe.each(stores)("an update of the expiry (%s)", (_, open) => {
  const at = 5000;
  const cases = [undefined, "p1"].flatMap((projectId) =>
    [-1, 0, 1, at].flatMap((stored) => [-1, 0, 1, at - 1, at, at + 1].map((expiresAt) => ({ projectId, stored, expiresAt }))));

  test("with `checkExpiry` is written exactly when the rule allows it for the row as it is", async () => {
    const s = await open();
    for (const [i, { projectId, stored, expiresAt }] of cases.entries()) {
      const asset = { ...base, id: `a${i}`, projectId, expiresAt: stored, description: "old" };
      await s.writes.createAsset({ asset });
      const allowed = checkExpiryChange(asset, expiresAt).ok;
      const label = `${stored} to ${expiresAt}, project ${projectId}`;
      expect(await s.metadata.update(asset.id, { expiresAt, description: "new" }, { checkExpiry: true }), label).toBe(allowed);
      const { expiresAt: end, description } = (await s.metadata.find(asset.id))!;
      expect({ end, description }, label).toEqual(allowed ? { end: expiresAt, description: "new" } : { end: stored, description: "old" });
    }
  });

  test("with `checkExpiry` stands or falls with the other fields of the patch", async () => {
    const s = await open();
    await s.writes.createAsset({ asset: { ...base, projectId: undefined, expiresAt: at } });
    const update = (expiresAt: number, description: string) =>
      s.metadata.update(base.id, { activeVersionId: description, expiresAt, description }, { checkExpiry: true });
    expect(await update(at - 1, "sooner")).toBe(true);
    expect(await update(at, "later")).toBe(false);
    expect(await s.metadata.find(base.id)).toMatchObject({ activeVersionId: "sooner", expiresAt: at - 1, description: "sooner" });
  });

  test("with `checkExpiry` leaves a patch without an expiry alone", async () => {
    const s = await open();
    await s.writes.createAsset({ asset: { ...base, projectId: undefined, expiresAt: at } });
    expect(await s.metadata.update(base.id, { description: "new" }, { checkExpiry: true })).toBe(true);
    expect(await s.metadata.find(base.id)).toMatchObject({ expiresAt: at, description: "new" });
  });

  test("without it can move later", async () => {
    const s = await open();
    await s.writes.createAsset({ asset: { ...base, projectId: undefined, expiresAt: at } });
    expect(await s.metadata.update(base.id, { expiresAt: at + 1 })).toBe(true);
    expect((await s.metadata.find(base.id))!.expiresAt).toBe(at + 1);
  });

  test("says that an asset is gone", async () => {
    const s = await open();
    expect(await s.metadata.update(base.id, { expiresAt: at })).toBe(false);
    expect(await s.metadata.update(base.id, { expiresAt: at }, { checkExpiry: true })).toBe(false);
  });
});

test.each(stores)("an update without fields writes nothing and answers true, whether or not the asset exists (%s)", async (_, open) => {
  const s = await open();
  await s.writes.createAsset({ asset: base });
  const before = await s.metadata.find(base.id);
  for (const patch of [{}, { description: undefined }]) {
    expect(await s.metadata.update(base.id, patch)).toBe(true);
    expect(await s.metadata.update("gone", patch)).toBe(true);
  }
  expect(await s.metadata.find(base.id)).toEqual(before);
  expect(await s.metadata.find("gone")).toBeNull();
});
