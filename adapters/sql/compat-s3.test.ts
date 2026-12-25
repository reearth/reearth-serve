import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { KeyId } from "../../core/auth/key-ring";
import { parseKeyRing } from "../../core/auth/key-ring";
import { resealAccessKeys, secretBox, type AccessKey } from "../../core/compat/access-key";
import type { BucketName, CredentialId, ObjectKey, UploadId, UploadSession } from "../../core/compat/model";
import { initialHashState } from "../../core/compat/hash";
import type { Sealed, UploadPart } from "../../core/compat/parts";
import type { CompatStore } from "../../core/compat/repository";
import type { ProjectStore } from "../../core/project/repository";
import { MemoryCompatStore } from "../memory/compat";
import { testKeyRing } from "../memory/key-ring";
import { MemoryProjectStore } from "../memory/site-fixture";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../memory/sqlite-node";
import { SqlCompatStore } from "./compat";
import { SqlProjectStore } from "./stores";

const media = "media" as BucketName;
const id = "up1" as UploadId;
const NOW = 1000;
const atMost = (parts: number) => ({ parts, bytes: 1000 });

function accessKey(over: Partial<AccessKey> = {}): AccessKey {
  return {
    id: "SERVEA" as CredentialId, projectId: "p1", bucket: media, role: "editor",
    secret: { keyRingId: "old" as KeyId, bytes: Uint8Array.of(1, 2, 255) },
    label: "cms", createdBy: "u1", createdAt: 10, revokedAt: null, ...over,
  };
}

function session(over: Partial<UploadSession> = {}): UploadSession {
  return {
    id, protocol: "s3", bucket: media, key: "big.bin" as ObjectKey, credentialId: "SERVEA" as CredentialId,
    meta: { contentType: "a/b", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null },
    expiresAt: 5000, revision: 0,
    phase: { state: "open", received: 0, total: null, hashState: initialHashState, parts: [] },
    ...over,
  };
}

function part(partNumber: number, over: Partial<UploadPart> = {}): UploadPart {
  return {
    partNumber, stagedKey: `compat-staging/up1/${partNumber}`, size: 5, md5: new Uint8Array(16).fill(partNumber), checksum: null,
    restrictedSource: false, uploadedAt: NOW, ...over,
  };
}

const sealed = (over: Partial<Sealed> = {}): Sealed => ({
  state: "committing", size: 10, hashState: null, parts: [], owner: { token: "t1", since: NOW },
  owners: [{ assetId: "a1", versionId: "v1" }], overwritingAssetId: null, ...over,
});

type Made = { store: CompatStore; projects: ProjectStore; queued(): Promise<string[]> };

function sql(): Made {
  const db = createSqliteClient();
  return {
    store: new SqlCompatStore(db), projects: new SqlProjectStore(db),
    queued: async () => (await db.execute("SELECT prefix FROM cleanup_pending ORDER BY prefix")).rows.map((r) => String(r.prefix)),
  };
}

function memory(): Made {
  const queued: string[] = [];
  const store = new MemoryCompatStore(undefined, undefined, (prefix) => queued.push(prefix));
  return { store, projects: new MemoryProjectStore(() => false, (project) => store.dropProject(project)), queued: async () => queued.sort() };
}

async function withBucket(made: Made): Promise<Made> {
  await made.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1" });
  await made.store.insertBucket({ name: media, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  return made;
}

describe.each([["SqlCompatStore", sql], ["MemoryCompatStore", memory]])("%s", (_, make) => {
  describe("access keys", () => {
    test("round-trip, listed by project, and never inserted for a bucket the project does not own", async () => {
      const { accessKeys } = (await withBucket(make())).store;
      expect(await accessKeys.insert(accessKey())).toBe(true);
      expect(await accessKeys.find("SERVEA" as CredentialId)).toEqual(accessKey());
      expect(await accessKeys.find("SERVEB" as CredentialId)).toBeNull();
      expect(await accessKeys.list("p1")).toEqual([accessKey()]);
      expect(await accessKeys.list("p2")).toEqual([]);
      expect(await accessKeys.insert(accessKey({ id: "SERVEB" as CredentialId, projectId: "p2" }))).toBe(false);
      expect(await accessKeys.insert(accessKey({ id: "SERVEB" as CredentialId, bucket: "gone" as BucketName }))).toBe(false);
    });

    test("revoking keeps the first time and refuses another project", async () => {
      const { accessKeys } = (await withBucket(make())).store;
      await accessKeys.insert(accessKey());
      expect(await accessKeys.revoke("p2", "SERVEA" as CredentialId, 20)).toBe(false);
      expect(await accessKeys.revoke("p1", "SERVEA" as CredentialId, 20)).toBe(true);
      expect(await accessKeys.revoke("p1", "SERVEA" as CredentialId, 30)).toBe(true);
      expect((await accessKeys.find("SERVEA" as CredentialId))?.revokedAt).toBe(20);
    });

    test("a secret is resealed only from the ring key it was read under, and a revoked key is not offered", async () => {
      const { accessKeys } = (await withBucket(make())).store;
      await accessKeys.insert(accessKey());
      await accessKeys.insert(accessKey({ id: "SERVEB" as CredentialId, revokedAt: 5 }));
      const next = { keyRingId: "new" as KeyId, bytes: Uint8Array.of(9) };
      expect((await accessKeys.sealedUnderOther("new" as KeyId, "", 10)).map((k) => k.id)).toEqual(["SERVEA"]);
      expect(await accessKeys.reseal("SERVEA" as CredentialId, "other" as KeyId, next)).toBe(false);
      expect(await accessKeys.reseal("SERVEA" as CredentialId, "old" as KeyId, next)).toBe(true);
      expect((await accessKeys.find("SERVEA" as CredentialId))?.secret).toEqual(next);
      expect(await accessKeys.sealedUnderOther("new" as KeyId, "", 10)).toEqual([]);
    });

    test.each(["", "SERVEB030", "SERVEZ"])("a run from %j reseals every key past a page of unreadable ones, and a second run has none left", async (start) => {
      const { accessKeys } = (await withBucket(make())).store;
      const ring = (active: string, ...kids: string[]) => secretBox(parseKeyRing("COMPAT_SECRET_KEYS", testKeyRing(active, ...kids)));
      const n = (i: number) => String(i).padStart(3, "0");
      for (let i = 0; i < 60; i++) await accessKeys.insert(accessKey({ id: `SERVEB${n(i)}` as CredentialId }));
      const readable = ["SERVEA000", "SERVEC000", "SERVEC001"] as CredentialId[];
      for (const id of readable) {
        const key = accessKey({ id });
        await accessKeys.insert({ ...key, secret: await ring("old").seal("hush", key) });
      }
      const box = ring("new", "old");
      expect(await resealAccessKeys(accessKeys, box, start)).toEqual({ resealed: 3, unreadable: 60 });
      for (const id of readable) {
        const key = (await accessKeys.find(id))!;
        expect([key.secret.keyRingId, await box.open(key.secret, key)]).toEqual(["new", "hush"]);
      }
      expect(await resealAccessKeys(accessKeys, box)).toEqual({ resealed: 0, unreadable: 60 });
    });

    test("one run reseals at most 50 keys, and the next runs finish", async () => {
      const { accessKeys } = (await withBucket(make())).store;
      const old = secretBox(parseKeyRing("COMPAT_SECRET_KEYS", testKeyRing("old")));
      for (let i = 0; i < 70; i++) {
        const key = accessKey({ id: `SERVE${i}` as CredentialId });
        await accessKeys.insert({ ...key, secret: await old.seal("hush", key) });
      }
      const box = secretBox(parseKeyRing("COMPAT_SECRET_KEYS", testKeyRing("new", "old")));
      expect((await resealAccessKeys(accessKeys, box)).resealed).toBe(50);
      expect((await resealAccessKeys(accessKeys, box)).resealed).toBe(20);
    });

    test("deleting the bucket revokes its keys, and deleting the project removes them", async () => {
      const { store, projects } = await withBucket(make());
      await store.accessKeys.insert(accessKey());
      expect(await store.deleteBucket("p2", media, 40)).toBe("absent");
      expect((await store.accessKeys.find("SERVEA" as CredentialId))?.revokedAt).toBeNull();
      expect(await store.deleteBucket("p1", media, 50)).toBe("deleted");
      expect((await store.accessKeys.find("SERVEA" as CredentialId))?.revokedAt).toBe(50);
      expect(await projects.delete("p1")).toBe("deleted");
      expect(await store.accessKeys.find("SERVEA" as CredentialId)).toBeNull();
    });
  });

  describe("upload parts", () => {
    test("arrive in any order, list in part order a page at a time, and a part sent again replaces the first", async () => {
      const { store } = await withBucket(make());
      await store.createUpload(session(), 0);
      const checksum = { algorithm: "crc32", value: "y/Q5Jg==" } as const;
      expect(await store.parts.put(id, part(3), NOW, atMost(10))).toEqual({ kind: "stored", replaced: null });
      expect(await store.parts.put(id, part(1, { checksum, restrictedSource: true }), NOW, atMost(10))).toEqual({ kind: "stored", replaced: null });
      expect(await store.parts.put(id, part(3, { stagedKey: "again", size: 7 }), NOW, atMost(10)))
        .toEqual({ kind: "stored", replaced: "compat-staging/up1/3" });
      expect(await store.parts.list(id, 0, 10))
        .toEqual([part(1, { checksum, restrictedSource: true }), part(3, { stagedKey: "again", size: 7 })]);
      expect((await store.parts.list(id, 0, 1)).map((p) => p.partNumber)).toEqual([1]);
      expect((await store.parts.list(id, 1, 10)).map((p) => p.partNumber)).toEqual([3]);
      expect((await store.findUpload(id))?.revision).toBe(0);
    });

    test("a full upload refuses a new part number and still takes one it holds", async () => {
      const { store } = await withBucket(make());
      await store.createUpload(session(), 0);
      await store.parts.put(id, part(1), NOW, atMost(1));
      expect(await store.parts.put(id, part(2), NOW, atMost(1))).toEqual({ kind: "full" });
      expect(await store.parts.put(id, part(1, { stagedKey: "again" }), NOW, atMost(1))).toMatchObject({ kind: "stored" });
    });

    test("a part that takes the upload past its bytes is refused, and one sent again counts once", async () => {
      const { store } = await withBucket(make());
      await store.createUpload(session(), 0);
      const put = (n: number, size: number, at = "") => store.parts.put(id, part(n, { size, stagedKey: `${n}${at}` }), NOW, { parts: 2, bytes: 10 });
      expect(await store.parts.bytesBeside(id, 1)).toBe(0);
      expect((await put(1, 6)).kind).toBe("stored");
      expect(await put(2, 5)).toEqual({ kind: "too_large" });
      expect((await put(2, 4)).kind).toBe("stored");
      expect(await put(3, 1)).toEqual({ kind: "full" });
      expect(await put(1, 7, "again")).toEqual({ kind: "too_large" });
      expect(await put(1, 5, "again")).toEqual({ kind: "stored", replaced: "1" });
      expect([await store.parts.bytesBeside(id, 1), await store.parts.bytesBeside(id, 2), await store.parts.bytesBeside(id, 9)]).toEqual([4, 5, 9]);
    });

    test("no part is stored for a session that is missing, expired, sealed, or of the other protocol", async () => {
      const { store } = await withBucket(make());
      expect(await store.parts.put(id, part(1), NOW, atMost(10))).toEqual({ kind: "closed" });
      await store.createUpload(session(), 0);
      await store.createUpload(session({ id: "gcs" as UploadId, protocol: "gcs" }), 0);
      expect(await store.parts.put(id, part(1), 5000, atMost(10))).toEqual({ kind: "closed" });
      expect((await store.parts.put("gcs" as UploadId, part(1), NOW, atMost(10))).kind).not.toBe("stored");
      await store.updateUpload(id, 0, sealed());
      expect(await store.parts.put(id, part(1), NOW, atMost(10))).toEqual({ kind: "closed" });
      expect(await store.parts.list(id, 0, 10)).toEqual([]);
    });

    test("sealing needs every named part still stored, drops the others, and happens once", async () => {
      const { store } = await withBucket(make());
      await store.createUpload(session(), 0);
      for (const n of [1, 2, 3]) await store.parts.put(id, part(n), NOW, atMost(10));
      const keys = [part(1).stagedKey, part(3).stagedKey];
      expect(await store.parts.seal(id, 0, sealed(), [...keys, "replaced"])).toBe(false);
      expect(await store.parts.seal(id, 4, sealed(), keys)).toBe(false);
      expect((await store.parts.list(id, 0, 10)).length).toBe(3);
      expect(await store.parts.seal(id, 0, sealed(), keys)).toBe(true);
      expect(await store.findUpload(id)).toMatchObject({ revision: 1, protocol: "s3", phase: sealed() });
      expect((await store.parts.list(id, 0, 10)).map((p) => p.partNumber)).toEqual([1, 3]);
      expect(await store.parts.seal(id, 1, sealed({ owner: { token: "t2", since: NOW } }), keys)).toBe(false);
      expect((await store.parts.list(id, 0, 10)).length).toBe(2);
    });

    test("go with their session", async () => {
      const { store } = await withBucket(make());
      await store.createUpload(session(), 0);
      await store.parts.put(id, part(1), NOW, atMost(10));
      expect(await store.deleteUpload(id, 7)).toBe(false);
      expect((await store.parts.list(id, 0, 10)).length).toBe(1);
      expect(await store.deleteUpload(id, 0)).toBe(true);
      expect(await store.parts.list(id, 0, 10)).toEqual([]);
    });

    test.each<[string, (made: Made) => Promise<unknown>]>([
      ["bucket", ({ store }) => store.deleteBucket("p1", media, 50)],
      ["project", ({ projects }) => projects.delete("p1")],
    ])("deleting the %s drops them and queues what the uploads left in storage", async (_, remove) => {
      const made = await withBucket(make());
      const { store, queued } = made;
      await store.createUpload(session(), 0);
      await store.createUpload(session({ id: "up2" as UploadId, revision: 1, phase: sealed({ overwritingAssetId: "live" }) }), 0);
      await store.parts.put(id, part(1), NOW, atMost(10));
      await remove(made);
      expect(await store.parts.list(id, 0, 10)).toEqual([]);
      expect(await store.findUpload(id)).toBeNull();
      expect(await queued()).toEqual(["assets/a1/", "assets/live/v/v1/", "compat-staging/up1/", "compat-staging/up2/"]);
    });

    test("a session that ends queues what it left, from its own revision only", async () => {
      const { store, queued } = await withBucket(make());
      const owners = Array.from({ length: 300 }, (_, i) => ({ assetId: `a${i}`, versionId: `v${i}` }));
      await store.createUpload(session({ phase: sealed({ owners, overwritingAssetId: "live" }) }), NOW);
      expect(await store.deleteUpload(id, 1)).toBe(false);
      expect(await queued()).toEqual([]);
      expect(await store.deleteUpload(id, 0)).toBe(true);
      expect(await queued()).toEqual([
        "compat-staging/up1/", ...owners.flatMap((o) => [`assets/${o.assetId}/`, `assets/live/v/${o.versionId}/`]),
      ].sort());
    });

    test("a phase and the prefixes it gives up are written together, or not at all", async () => {
      const { store, queued } = await withBucket(make());
      await store.createUpload(session(), NOW);
      const failed = { state: "failed", error: { code: "bad_digest" } } as const;
      expect(await store.updateUpload(id, 1, failed, ["assets/x/"])).toBe(false);
      expect(await queued()).toEqual([]);
      expect(await store.updateUpload(id, 0, failed, ["assets/x/", "assets/y/"])).toBe(true);
      expect(await queued()).toEqual(["assets/x/", "assets/y/"]);
      expect(await store.findUpload(id)).toMatchObject({ revision: 1, phase: failed });
    });

    test("a bucket that stays keeps its uploads and queues nothing", async () => {
      const { store, queued } = await withBucket(make());
      await store.createUpload(session(), 0);
      await store.claim(media, "k" as ObjectKey, "object", NOW, 0);
      expect(await store.deleteBucket("p1", media, 50)).toBe("not_empty");
      expect(await store.findUpload(id)).not.toBeNull();
      expect(await queued()).toEqual([]);
    });
  });
});

test("a session stored before the S3 front end reads as a GCS session after the upgrade, and still advances", async () => {
  const dir = mkdtempSync(join(tmpdir(), "compat-s3-"));
  try {
    const before = join(dir, "migrations");
    cpSync(DOMAIN_MIGRATIONS.dir, before, { recursive: true });
    rmSync(join(before, "0018_compat_s3.sql"));
    const file = join(dir, "serve.db");
    const { id, bucket, key, credentialId, meta, expiresAt, revision, phase } = session();
    await createSqliteClient(file, [{ set: "domain", dir: before }]).execute(
      `INSERT INTO compat_uploads (id, bucket, key, credential_id, meta, expires_at, revision, phase) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      [id, bucket, key, credentialId, JSON.stringify(meta), expiresAt, revision, JSON.stringify(phase)],
    );
    const store = new SqlCompatStore(createSqliteClient(file));
    expect(await store.findUpload(id)).toEqual(session({ protocol: "gcs" }));
    expect(await store.updateUpload(id, 0, sealed({ hashState: initialHashState }))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
