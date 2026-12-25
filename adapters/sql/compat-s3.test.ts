import { describe, expect, test } from "vitest";
import type { KeyId } from "../../core/auth/key-ring";
import { parseKeyRing } from "../../core/auth/key-ring";
import { resealAccessKeys, secretBox, type AccessKey } from "../../core/compat/access-key";
import type { BucketName, CredentialId } from "../../core/compat/model";
import type { CompatStore } from "../../core/compat/repository";
import type { ProjectStore } from "../../core/project/repository";
import { MemoryCompatStore } from "../memory/compat";
import { testKeyRing } from "../memory/key-ring";
import { MemoryProjectStore } from "../memory/site-fixture";
import { createSqliteClient } from "../memory/sqlite-node";
import { SqlCompatStore } from "./compat";
import { SqlProjectStore } from "./stores";

const media = "media" as BucketName;

function accessKey(over: Partial<AccessKey> = {}): AccessKey {
  return {
    id: "SERVEA" as CredentialId, projectId: "p1", bucket: media, role: "editor",
    secret: { keyRingId: "old" as KeyId, bytes: Uint8Array.of(1, 2, 255) },
    label: "cms", createdBy: "u1", createdAt: 10, revokedAt: null, ...over,
  };
}

type Made = { store: CompatStore; projects: ProjectStore };

function sql(): Made {
  const db = createSqliteClient();
  return { store: new SqlCompatStore(db), projects: new SqlProjectStore(db) };
}

function memory(): Made {
  const store = new MemoryCompatStore();
  return { store, projects: new MemoryProjectStore(() => false, (project) => store.dropProject(project)) };
}

async function withBucket(made: Made): Promise<Made> {
  await made.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1" });
  await made.store.insertBucket({ name: media, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted" });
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
});
