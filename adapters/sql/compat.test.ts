import { describe, expect, test } from "vitest";
import { createSqliteClient } from "../memory/sqlite-node";
import { MemoryCompatStore } from "../memory/compat";
import { MemoryProjectStore } from "../memory/site-fixture";
import { SqlCompatStore } from "./compat";
import { SqlAtomicWrites } from "./writes";
import { SqlMetadataStore, SqlProjectStore } from "./stores";
import { BUCKET_QUOTA, BucketQuotaReached, OPEN_UPLOADS_PER_CREDENTIAL } from "../../core/compat/repository";
import type { BindingKey, ClaimToken, CompatStore, LeaseToken } from "../../core/compat/repository";
import type {
  BucketName, CompatBucket, CompatCredential, CredentialId, FolderKey, ObjectKey, UploadId, UploadPhase, UploadSession,
} from "../../core/compat/model";
import type { AssetMetadata } from "../../core/asset/model";
import { createHasher, initialHashState } from "../../core/compat/hash";

const media = "media" as BucketName;
const key = "assets/aa/bb/photo.jpg" as ObjectKey;
const folder = "assets/aa/bb/" as FolderKey;

function bucket(over: Partial<CompatBucket> = {}): CompatBucket {
  return { name: media, projectId: "p1", mount: { prefix: "assets/", depth: 2, strip: "skip-top" }, createdAt: 1000, defaultObjectAccess: "restricted", upstream: null, ...over };
}

function credential(over: Partial<CompatCredential> = {}): CompatCredential {
  return {
    id: "c1" as CredentialId,
    projectId: "p1",
    bucket: media,
    role: "editor",
    clientEmail: "c1@storage.example.test",
    publicJwk: { kty: "RSA", n: "abc", e: "AQAB", alg: "RS256" },
    label: "cms",
    createdBy: "u1",
    createdAt: 1000,
    revokedAt: null,
    ...over,
  };
}

async function sqlWithProjects() {
  const sql = createSqliteClient();
  const projects = new SqlProjectStore(sql);
  for (const id of ["p1", "p2"]) await projects.save({ id, name: id, createdAt: 0, updatedAt: 0, ownerId: "u1" });
  return sql;
}

async function claimed(s: CompatStore, k: BindingKey, now: number, staleBefore = 0): Promise<ClaimToken> {
  const result = await s.claim(media, k, k.endsWith("/") ? "folder" : "object", now, staleBefore);
  if (result.kind !== "claimed") throw new Error(`expected a claim, got ${result.kind}`);
  return result.token;
}

function upload(over: Partial<UploadSession> = {}): UploadSession {
  return {
    id: "up1" as UploadId, protocol: "gcs",
    bucket: media,
    key,
    credentialId: "c1" as CredentialId,
    meta: { contentType: "image/jpeg", contentEncoding: null, userMeta: { a: "b" }, ifGenerationMatch: 0, access: null },
    expiresAt: 5000,
    revision: 0,
    phase: { state: "open", received: 0, total: null, hashState: initialHashState, parts: [] },
    ...over,
  };
}

test.each([
  ["SqlProjectStore", async () => {
    const sql = await sqlWithProjects();
    return { s: new SqlCompatStore(sql), projects: new SqlProjectStore(sql) };
  }],
  ["MemoryProjectStore", async () => {
    const s = new MemoryCompatStore();
    return { s, projects: new MemoryProjectStore(() => false, (id) => s.dropProject(id)) };
  }],
])("(%s) deleting a project removes its buckets, bindings, uploads and credentials, and frees the names", async (_, make) => {
  const { s, projects } = await make();
  const other = "other" as BucketName;
  await s.insertBucket(bucket());
  await s.insertBucket(bucket({ name: other, projectId: "p2" }));
  await s.insertCredential(credential());
  await s.insertCredential(credential({ id: "c2" as CredentialId, clientEmail: "c2@x", projectId: "p2", bucket: other }));
  await s.bind(media, key, await claimed(s, key, 1000), "a1");
  await s.claim(other, key, "object", 1000, 0);
  await s.createUpload(upload(), 0);
  await s.createUpload(upload({ id: "up2" as UploadId, bucket: other }), 0);

  expect(await projects.delete("p1")).toBe("deleted");

  expect(await s.listBuckets("p1")).toEqual([]);
  expect(await s.listCredentials("p1")).toEqual([]);
  expect(await s.findBinding(media, key)).toBeNull();
  expect(await s.findUpload("up1" as UploadId)).toBeNull();
  expect(await s.insertBucket(bucket({ projectId: "p2" }))).toBe(true);
  expect(await s.findBinding(media, key)).toBeNull();
  expect(await s.listBuckets("p2")).toHaveLength(2);
  expect(await s.listCredentials("p2")).toHaveLength(1);
  expect(await s.claim(other, key, "object", 1000, 0)).toEqual({ kind: "busy" });
  expect(await s.findUpload("up2" as UploadId)).not.toBeNull();
});

describe.each([
  ["SqlCompatStore", async (): Promise<CompatStore> => new SqlCompatStore(await sqlWithProjects())],
  ["MemoryCompatStore", async (): Promise<CompatStore> => new MemoryCompatStore()],
])("%s", (_, make) => {
  describe("buckets", () => {
    test("insert and find round-trip, and a taken name is refused in any project", async () => {
      const s = await make();
      expect(await s.insertBucket(bucket())).toBe(true);
      expect(await s.insertBucket(bucket({ projectId: "p2", mount: null }))).toBe(false);
      expect(await s.findBucket(media)).toEqual(bucket());
      expect(await s.listBuckets("p1")).toEqual([bucket()]);
      expect(await s.listBuckets("p2")).toEqual([]);
    });

    test("requests at once cannot pass a project's limit, a taken name is still told, and a deleted bucket makes room", async () => {
      const s = await make();
      const named = (i: number) => bucket({ name: `b-${i}` as BucketName });
      const made = await Promise.allSettled(Array.from({ length: BUCKET_QUOTA + 5 }, (_, i) => s.insertBucket(named(i))));
      expect(made.filter((r) => r.status === "fulfilled" && r.value)).toHaveLength(BUCKET_QUOTA);
      expect(made.filter((r) => r.status === "rejected" && r.reason instanceof BucketQuotaReached)).toHaveLength(5);
      const [{ name }] = await s.listBuckets("p1");
      expect(await s.insertBucket(bucket({ name }))).toBe(false);
      expect(await s.insertBucket(bucket({ projectId: "p2" }))).toBe(true);

      expect(await s.deleteBucket("p1", name, 1)).toBe("deleted");
      expect(await s.insertBucket(bucket({ name }))).toBe(true);
      await expect(s.insertBucket(bucket({ name: "late" as BucketName }))).rejects.toThrow(BucketQuotaReached);
    });

    test("changing a bucket's default answers the value it replaced, and another project's bucket is not found", async () => {
      const s = await make();
      await s.insertBucket(bucket());
      expect(await s.updateBucket("p1", media, { defaultObjectAccess: "public" }))
        .toMatchObject({ previous: { defaultObjectAccess: "restricted" }, bucket: { name: media, defaultObjectAccess: "public" } });
      expect(await s.updateBucket("p1", media, { defaultObjectAccess: "public" }))
        .toMatchObject({ previous: { defaultObjectAccess: "public" }, bucket: { defaultObjectAccess: "public" } });
      expect(await s.updateBucket("p2", media, { defaultObjectAccess: "restricted" })).toBeNull();
      expect(await s.findBucket(media)).toMatchObject({ defaultObjectAccess: "public" });
    });

    test("deleting an empty bucket revokes its credentials and drops its uploads", async () => {
      const s = await make();
      await s.insertBucket(bucket());
      await s.insertCredential(credential());
      await s.insertCredential(credential({ id: "c2" as CredentialId, clientEmail: "c2@x", revokedAt: 10 }));
      await s.createUpload(upload(), 0);
      expect(await s.deleteBucket("p1", media, 2000)).toBe("deleted");
      expect(await s.findBucket(media)).toBeNull();
      expect((await s.findCredential("c1" as CredentialId))?.revokedAt).toBe(2000);
      expect((await s.findCredential("c2" as CredentialId))?.revokedAt).toBe(10);
      expect(await s.findUpload("up1" as UploadId)).toBeNull();
    });

    test("a bucket that binds a key, or is claimed, is not deleted and nothing is revoked", async () => {
      const s = await make();
      await s.insertBucket(bucket());
      await s.insertCredential(credential());
      await s.claim(media, key, "object", 1000, 0);
      expect(await s.deleteBucket("p1", media, 2000)).toBe("not_empty");
      expect(await s.findBucket(media)).not.toBeNull();
      expect((await s.findCredential("c1" as CredentialId))?.revokedAt).toBeNull();
    });

    test("another project's bucket, or a missing one, is absent", async () => {
      const s = await make();
      await s.insertBucket(bucket());
      expect(await s.deleteBucket("p2", media, 2000)).toBe("absent");
      expect(await s.deleteBucket("p1", "nope" as BucketName, 2000)).toBe("absent");
      expect(await s.findBucket(media)).not.toBeNull();
    });
  });

  describe("claims and bindings", () => {
    test("a fresh claim wins, and a second writer is busy while it is fresh", async () => {
      const s = await make();
      expect(await s.claim(media, key, "object", 1000, 500)).toEqual({ kind: "claimed", token: expect.any(String) });
      expect(await s.claim(media, key, "object", 1100, 600)).toEqual({ kind: "busy" });
      expect(await s.findBinding(media, key)).toBeNull();
    });

    test("a stale claim is taken over, and the old holder can no longer bind or release it", async () => {
      const s = await make();
      const old = await claimed(s, key, 1000);
      const fresh = await claimed(s, key, 9000, 2000);
      expect(await s.bind(media, key, old, "old-asset")).toBe(false);
      await s.releaseClaim(media, key, old);
      expect(await s.bind(media, key, fresh, "new-asset")).toBe(true);
      expect(await s.findBinding(media, key)).toEqual({ kind: "object", bucket: media, key, assetId: "new-asset" });
    });

    test("claims in the same millisecond get distinct tokens, so a late release cannot free a newer claim", async () => {
      const s = await make();
      const first = await claimed(s, key, 1000);
      await s.releaseClaim(media, key, first);
      const second = await claimed(s, key, 1000);
      expect(second).not.toBe(first);
      await s.releaseClaim(media, key, first);
      expect(await s.claim(media, key, "object", 1000, 0)).toEqual({ kind: "busy" });
      expect(await s.bind(media, key, first, "stale-writer")).toBe(false);
      expect(await s.bind(media, key, second, "a1")).toBe(true);
    });

    test("bind is idempotent for the same asset and refuses another", async () => {
      const s = await make();
      const token = await claimed(s, folder, 1000);
      expect(await s.bind(media, folder, token, "a1")).toBe(true);
      expect(await s.bind(media, folder, token, "a1")).toBe(true);
      expect(await s.bind(media, folder, token, "a2")).toBe(false);
      expect(await s.findBinding(media, folder)).toEqual({ kind: "folder", bucket: media, key: folder, assetId: "a1" });
      await claimed(s, key, 1000);
      expect(await s.findBindings(media, [key, folder])).toEqual([{ kind: "folder", bucket: media, key: folder, assetId: "a1" }]);
      expect(await s.findBindings("other" as BucketName, [folder])).toEqual([]);
    });

    test("a bound key is reported as bound, never taken over however old", async () => {
      const s = await make();
      await s.bind(media, key, await claimed(s, key, 1000), "a1");
      expect(await s.claim(media, key, "object", 99_000, 98_000)).toEqual({
        kind: "bound", binding: { kind: "object", bucket: media, key, assetId: "a1" },
      });
    });

    test("releasing a claim frees the key; releasing a bound key does nothing", async () => {
      const s = await make();
      await s.releaseClaim(media, key, await claimed(s, key, 1000));
      const token = await claimed(s, key, 1100);
      await s.bind(media, key, token, "a1");
      await s.releaseClaim(media, key, token);
      expect(await s.findBinding(media, key)).not.toBeNull();
    });

    test("a binding is deleted only while it names the asset the caller found", async () => {
      const s = await make();
      await s.bind(media, key, await claimed(s, key, 1000), "a1");
      await s.deleteBinding(media, key, "a0");
      expect(await s.findBinding(media, key)).toMatchObject({ assetId: "a1" });
      await s.deleteBinding(media, key, "a1");
      expect(await s.findBinding(media, key)).toBeNull();
    });

    test("scan returns bound rows in byte order within the range, skipping claims", async () => {
      const s = await make();
      for (const [i, k] of ["b/2", "b/1", "a/1", "b/é", "c/1", "b/3"].entries()) {
        const token = await claimed(s, k as ObjectKey, 1000 + i);
        if (k !== "b/3") await s.bind(media, k as ObjectKey, token, `asset-${k}`);
      }
      const keys = (await s.scanBindings(media, "b/", "b0", 10)).map((b) => b.key);
      expect(keys).toEqual(["b/1", "b/2", "b/é"]);
      expect((await s.scanBindings(media, "", null, 2)).map((b) => b.key)).toEqual(["a/1", "b/1"]);
    });
  });

  test("records store the exact hash bytes, and a record stored first keeps its generation", async () => {
    const s = await make();
    await s.insertBucket(bucket());
    const md5 = new Uint8Array([0, 1, 2, 250, 255, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
    const generation = (await s.records(media, [{ objectRef: "v1", assetId: "a1" }])).get("v1")!.generation;
    const filled = await s.records(media, [{ objectRef: "v1", assetId: "a1", hashes: { md5, crc32c: 0xffffffff } }]);
    expect(filled.get("v1")).toEqual({ generation, hashes: { md5, crc32c: 0xffffffff } });
    const other = await s.records(media, [{ objectRef: "v1", assetId: "a1", hashes: { md5: new Uint8Array(16), crc32c: 1 } }]);
    expect(other.get("v1")).toEqual({ generation, hashes: { md5, crc32c: 0xffffffff } });
  });

  test("a bucket issues each missing record the next generation above its high mark, and none for a bucket that is gone", async () => {
    const s = await make();
    const seed = Date.now() * 1000;
    await s.insertBucket(bucket());
    const page = await s.records(media, ["v1", "v2", "v1", "v3"].map((objectRef) => ({ objectRef, assetId: "a1" })));
    const base = page.get("v1")!.generation;
    expect(base).toBeGreaterThan(seed);
    expect([...page.entries()].sort()).toEqual([["v1", { generation: base, hashes: null }], ["v2", { generation: base + 1, hashes: null }], ["v3", { generation: base + 2, hashes: null }]]);
    expect((await s.records(media, [{ objectRef: "v2", assetId: "a1" }, { objectRef: "v4", assetId: "a1" }])).get("v4")?.generation).toBe(base + 3);
    expect((await s.records("absent" as BucketName, [{ objectRef: "v9", assetId: "a9" }])).size).toBe(0);
  });

  test("concurrent first observers of one record agree on its generation", async () => {
    const s = await make();
    await s.insertBucket(bucket());
    const seen = await Promise.all([1, 2, 3, 4].map(() => s.records(media, [{ objectRef: "v1", assetId: "a1" }])));
    const generations = new Set(seen.map((m) => m.get("v1")!.generation));
    expect(generations.size).toBe(1);
    const [first] = generations;
    expect((await s.records(media, [{ objectRef: "v2", assetId: "a1" }])).get("v2")?.generation).toBe(first + 1);
  });

  describe("leases", () => {
    test("one holder at a time, taken over only once stale, and only on a bound key", async () => {
      const s = await make();
      const k = "k" as ObjectKey;
      const [a, b] = ["lease-a", "lease-b"] as LeaseToken[];
      expect(await s.lease(media, k, a, 1000, 0)).toBe(false);
      const token = await claimed(s, k, 1000);
      expect(await s.lease(media, k, a, 1000, 0)).toBe(false);
      await s.bind(media, k, token, "asset-1");
      expect(await s.lease(media, k, a, 1000, 0)).toBe(true);
      expect(await s.lease(media, k, b, 2000, 1000)).toBe(false);
      expect(await s.lease(media, k, b, 2000, 1001)).toBe(true);
      await s.releaseLease(media, k, a);
      expect(await s.lease(media, k, a, 2000, 0)).toBe(false);
      await s.releaseLease(media, k, b);
      expect(await s.lease(media, k, a, 2000, 0)).toBe(true);
    });
  });

  describe("holds", () => {
    test("the sweep drops stale claims and clears stale leases, and leaves fresh ones and bound keys", async () => {
      const s = await make();
      await claimed(s, "stale" as ObjectKey, 1000);
      await claimed(s, "fresh" as ObjectKey, 5000);
      const bound = await claimed(s, "bound" as ObjectKey, 1000);
      await s.bind(media, "bound" as ObjectKey, bound, "asset-1");
      await s.lease(media, "bound" as ObjectKey, "old" as LeaseToken, 1000, 0);
      expect(await s.sweepStaleHolds(2000)).toEqual({ claims: 1, leases: 1 });
      expect(await s.sweepStaleHolds(2000)).toEqual({ claims: 0, leases: 0 });
      expect(await s.claim(media, "fresh" as ObjectKey, "object", 5100, 2000)).toEqual({ kind: "busy" });
      expect(await s.findBinding(media, "bound" as ObjectKey)).toMatchObject({ assetId: "asset-1" });
      expect(await s.lease(media, "bound" as ObjectKey, "new" as LeaseToken, 5000, 4000)).toBe(true);
    });
  });

  describe("credentials", () => {
    test("insert, find by id and email, and list by project", async () => {
      const s = await make();
      await s.insertBucket(bucket());
      expect(await s.insertCredential(credential())).toBe(true);
      expect(await s.findCredential("c1" as CredentialId)).toEqual(credential());
      expect(await s.findCredentialByEmail("c1@storage.example.test")).toEqual(credential());
      expect(await s.listCredentials("p1")).toEqual([credential()]);
      expect(await s.listCredentials("p2")).toEqual([]);
    });

    test("a credential is not inserted for a missing bucket or another project's bucket", async () => {
      const s = await make();
      expect(await s.insertCredential(credential())).toBe(false);
      await s.insertBucket(bucket({ projectId: "p2" }));
      expect(await s.insertCredential(credential())).toBe(false);
      expect(await s.findCredential("c1" as CredentialId)).toBeNull();
    });

    test("a credential issued against a bucket deleted before the insert never exists, so a recreated bucket inherits nothing", async () => {
      const s = await make();
      await s.insertBucket(bucket());
      expect(await s.deleteBucket("p1", media, 2000)).toBe("deleted");
      expect(await s.insertCredential(credential())).toBe(false);
      await s.insertBucket(bucket());
      expect(await s.listCredentials("p1")).toEqual([]);
    });

    test("a role above editor is refused like the SQL CHECK", async () => {
      const s = await make();
      await s.insertBucket(bucket());
      for (const role of ["admin", "owner"]) {
        await expect(s.insertCredential(credential({ role: role as CompatCredential["role"] }))).rejects.toThrow(/CHECK/);
      }
      expect(await s.listCredentials("p1")).toEqual([]);
    });

    test("revoke keeps the first time and refuses another project's credential", async () => {
      const s = await make();
      await s.insertBucket(bucket());
      await s.insertCredential(credential());
      expect(await s.revokeCredential("p2", "c1" as CredentialId, 50)).toBe(false);
      expect(await s.revokeCredential("p1", "c1" as CredentialId, 100)).toBe(true);
      expect(await s.revokeCredential("p1", "c1" as CredentialId, 200)).toBe(true);
      expect((await s.findCredential("c1" as CredentialId))?.revokedAt).toBe(100);
      expect(await s.revokeCredential("p1", "nope" as CredentialId, 100)).toBe(false);
    });
  });

  describe("upload sessions", () => {
    test("updateUpload moves the session only from the revision it read", async () => {
      const s = await make();
      await s.createUpload(upload(), 0);
      expect(await s.findUpload("up1" as UploadId)).toEqual(upload());
      const hasher = createHasher();
      hasher.update(new Uint8Array(300).fill(7));
      const phase: UploadPhase = {
        state: "open", received: 300, total: 900, hashState: hasher.state(), parts: [{ key: "compat-staging/up1/0-a", size: 300 }],
      };
      expect(await s.updateUpload("up1" as UploadId, 0, phase)).toBe(true);
      expect(await s.updateUpload("up1" as UploadId, 0, phase)).toBe(false);
      expect(await s.updateUpload("gone" as UploadId, 1, phase)).toBe(false);
      expect(await s.findUpload("up1" as UploadId)).toEqual(upload({ revision: 1, phase }));
    });

    test("a committed session keeps the object it became, hashes and dates intact", async () => {
      const s = await make();
      await s.createUpload(upload(), 0);
      const result = {
        bucket: media, key, size: 300, contentType: "image/jpeg", contentEncoding: null, generation: 1_700_000_000_000_001,
        metageneration: 1, etag: "e1", created: new Date(1000), updated: new Date(2000),
        hashes: { md5: new Uint8Array(16).fill(9), crc32c: 0xdeadbeef }, userMeta: { a: "b" },
      };
      expect(await s.updateUpload("up1" as UploadId, 0, { state: "committed", result })).toBe(true);
      expect(await s.findUpload("up1" as UploadId)).toEqual(upload({ revision: 1, phase: { state: "committed", result } }));
    });

    test("delete removes a session, only from its revision", async () => {
      const s = await make();
      await s.createUpload(upload({ id: "early" as UploadId }), 0);
      await s.createUpload(upload({ id: "late" as UploadId }), 0);
      expect(await s.deleteUpload("early" as UploadId, 0)).toBe(true);
      expect(await s.deleteUpload("late" as UploadId, 3)).toBe(false);
      expect(await s.deleteUpload("late" as UploadId, 0)).toBe(true);
      expect([await s.findUpload("early" as UploadId), await s.findUpload("late" as UploadId)]).toEqual([null, null]);
    });

    test("the sweep takes expired sessions, oldest first, and leaves one that a commit still owns", async () => {
      const s = await make();
      await s.createUpload(upload({ id: "late" as UploadId, expiresAt: 3000 }), 0);
      await s.createUpload(upload({ id: "early" as UploadId, expiresAt: 2000 }), 0);
      await s.createUpload(upload({ id: "live" as UploadId, expiresAt: 9000 }), 0);
      const committing = (since: number | null) => ({
        state: "committing" as const, size: 0, hashState: null, parts: [], owners: [], overwritingAssetId: null, owner: since === null ? null : { token: "t", since },
      });
      await s.createUpload(upload({ id: "owned" as UploadId, expiresAt: 1000, phase: committing(4000) }), 0);
      await s.createUpload(upload({ id: "left" as UploadId, expiresAt: 1000, phase: committing(3999) }), 0);
      await s.createUpload(upload({ id: "released" as UploadId, expiresAt: 1001, phase: committing(null) }), 0);
      const ids = async () => {
        const all = ["owned", "left", "released", "early", "late", "live"];
        return (await Promise.all(all.map((id) => s.findUpload(id as UploadId)))).flatMap((u) => u ? [u.id as string] : []);
      };
      expect(await s.sweepUploads(5000, 4000, 2)).toBe(2);
      expect(await ids()).toEqual(["owned", "early", "late", "live"]);
      expect(await s.sweepUploads(5000, 4000, 1)).toBe(1);
      expect(await ids()).toEqual(["owned", "late", "live"]);
      expect(await s.sweepUploads(5000, 4000, 100)).toBe(1);
      expect(await s.sweepUploads(5000, 4000, 100)).toBe(0);
      expect(await ids()).toEqual(["owned", "live"]);
    });

    test("a credential's unfinished uploads are limited, however many begin at once", async () => {
      const s = await make();
      const begin = (id: string, over: Partial<UploadSession> = {}, now = 0) => s.createUpload(upload({ id: id as UploadId, expiresAt: 3000, ...over }), now);
      const made = await Promise.all(Array.from({ length: OPEN_UPLOADS_PER_CREDENTIAL + 5 }, (_, i) => begin(`u${i}`)));
      expect(made.filter(Boolean)).toHaveLength(OPEN_UPLOADS_PER_CREDENTIAL);
      expect(await s.findUpload(`u${made.indexOf(false)}` as UploadId)).toBeNull();
      expect(await begin("s3", { protocol: "s3" })).toBe(false);
      expect(await begin("other", { credentialId: "another" as CredentialId })).toBe(true);
      expect(await begin("after they expired", {}, 3000)).toBe(true);
      expect(await s.deleteUpload("after they expired" as UploadId, 0)).toBe(true);

      const [first, second] = made.flatMap((ok, i) => ok ? [`u${i}` as UploadId] : []);
      expect(await s.updateUpload(first, 0, { state: "committing", size: 0, hashState: null, parts: [], owners: [], overwritingAssetId: null, owner: null })).toBe(true);
      expect(await begin("while one commits")).toBe(false);
      expect(await s.updateUpload(first, 1, { state: "failed", error: { code: "invalid_part" } })).toBe(true);
      expect([await begin("one failed"), await begin("no more")]).toEqual([true, false]);
      expect(await s.deleteUpload(second, 0)).toBe(true);
      expect([await begin("one cancelled"), await begin("still no more")]).toEqual([true, false]);
    }, 60_000);
  });
});

describe("SqlAtomicWrites.deleteAsset", () => {
  test("drops the asset's bindings and hashes and leaves other assets' rows", async () => {
    const sql = await sqlWithProjects();
    const store = new SqlCompatStore(sql);
    const metadata = new SqlMetadataStore(sql);
    const asset: AssetMetadata = { id: "a1", filename: "f.zip", contentType: "application/zip", size: 3, createdAt: 0, expiresAt: 0, projectId: "p1" };
    await metadata.save(asset, 3600);
    const other = "assets/cc/dd/" as FolderKey;
    for (const [k, id] of [[key, "a1"], [other, "a2"]] as const) {
      await store.bind(media, k, await claimed(store, k, 1000), id);
    }
    await store.insertBucket(bucket());
    await store.records(media, [{ objectRef: "v1", assetId: "a1" }, { objectRef: "v2", assetId: "a2" }]);
    const recorded = async () => (await sql.execute("SELECT object_ref FROM compat_hashes ORDER BY object_ref")).rows.map((r) => r.object_ref);

    await new SqlAtomicWrites(sql).deleteAsset({ asset, cleanupPrefix: "assets/a1/" });

    expect(await store.findBinding(media, key)).toBeNull();
    expect(await store.findBinding(media, other)).not.toBeNull();
    expect(await recorded()).toEqual(["v2"]);
    expect(await metadata.find("a1")).toBeNull();
  });
});

describe("SqlCompatStore read cost", () => {
  test("recording refs that are all recorded already writes no row (R7-5)", async () => {
    const db = await sqlWithProjects();
    const s = new SqlCompatStore(db);
    await s.insertBucket(bucket());
    const refs = [{ objectRef: "v1", assetId: "a1" }, { objectRef: "v2", assetId: "a1" }];
    await s.records(media, refs);
    const real = db.batch.bind(db);
    const affected: number[] = [];
    db.batch = async (statements) => {
      const results = await real(statements);
      affected.push(...results.map((r) => r.rowsAffected));
      return results;
    };
    expect((await s.records(media, refs)).size).toBe(2);
    expect(affected.length).toBeGreaterThan(0);
    expect(affected.reduce((a, b) => a + b, 0)).toBe(0);
  });
});

describe("SqlCompatStore upload sessions stored before writes carried an access mode", () => {
  test("read as naming no ACL, and an unknown mode reads as restricted", async () => {
    const sql = createSqliteClient();
    const store = new SqlCompatStore(sql);
    await store.createUpload(upload(), 0);
    const { access: _, ...older } = upload().meta;
    await sql.execute("UPDATE compat_uploads SET meta = ?1 WHERE id = ?2", [JSON.stringify(older), "up1"]);
    expect((await store.findUpload("up1" as UploadId))?.meta.access).toBeNull();
    await sql.execute("UPDATE compat_uploads SET meta = ?1 WHERE id = ?2", [JSON.stringify({ ...older, access: "everyone" }), "up1"]);
    expect((await store.findUpload("up1" as UploadId))?.meta.access).toBe("restricted");
  });
});

describe("SqlCompatStore bucket default access", () => {
  test("a bucket written without one, as every bucket before it existed, reads restricted, and only the two modes are stored", async () => {
    const sql = createSqliteClient();
    const store = new SqlCompatStore(sql);
    await sql.execute(
      "INSERT INTO compat_buckets (name, project_id, mount_rule, created_at, last_generation) VALUES ('older', 'p1', NULL, 0, 1)", [],
    );
    expect(await store.findBucket("older" as BucketName)).toMatchObject({ defaultObjectAccess: "restricted" });
    await expect(sql.execute("UPDATE compat_buckets SET default_object_access = 'everyone' WHERE name = 'older'", [])).rejects.toThrow();
    await expect(sql.execute("UPDATE compat_buckets SET default_object_access = NULL WHERE name = 'older'", [])).rejects.toThrow();
    await sql.execute("UPDATE compat_buckets SET default_object_access = 'public' WHERE name = 'older'", []);
    expect(await store.listBuckets("p1")).toEqual([expect.objectContaining({ name: "older", defaultObjectAccess: "public" })]);
  });
});
