// Adoption of presigned uploads after the fact (ADR-017 §4), against the real SQL ledger and row writes, the KV session store
// and the in-memory object store: what a project upload looks like with and
// without a blob to adopt.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import { SqlMetadataStore, SqlProjectStore, SqlStorageUsageStore } from "../../adapters/sql/stores";
import { KeyValueUploadSessionStore } from "../kv/stores";
import type { PresignedUrlGenerator } from "../asset/repository";
import type { AssetMetadata } from "../asset/model";
import { createUploadSession } from "../asset/usecase/create-upload-session";
import { completeUploadSession } from "../asset/usecase/complete-upload-session";
import { uploadAsset } from "../asset/usecase/upload";

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const bytes = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);
const SCOPES = ["project:p1", "workspace:w1"];
const BASE = "https://serve.example";

let refs: SqlBlobRefStore;
let writes: SqlAtomicWrites;
let metadata: SqlMetadataStore;
let usage: SqlStorageUsageStore;
let storage: MemoryFileStorage;
let sessions: KeyValueUploadSessionStore;

const presigned: PresignedUrlGenerator = {
  generatePutUrl: async (key) => ({ url: `https://store.example/${key}`, headers: {} }),
  createMultipartUpload: async () => "mp",
  generateUploadPartUrl: async (key, _id, n) => `https://store.example/${key}?part=${n}`,
  completeMultipartUpload: async () => {},
  abortMultipartUpload: async () => {},
};

beforeEach(async () => {
  const sql = createSqliteClient();
  await new SqlProjectStore(sql).save({ id: "p1", name: "P", ownerId: "u1", createdAt: 0, updatedAt: 0 });
  refs = new SqlBlobRefStore(sql);
  writes = new SqlAtomicWrites(sql);
  metadata = new SqlMetadataStore(sql);
  usage = new SqlStorageUsageStore(sql);
  storage = new MemoryFileStorage();
  sessions = new KeyValueUploadSessionStore(new MemoryKeyValue());
});

/** A project upload through a single-PUT session: create, the client's PUT, complete. */
async function sessionUpload(body: Uint8Array<ArrayBuffer>, filename = "data.txt") {
  const created = await createUploadSession(sessions, presigned, {
    filename, contentType: "text/plain", size: body.byteLength, sha256: sha256(body), contentEncoding: "identity",
  }, 3600, { projectId: "p1", blobScope: "w1", blobRefs: refs });
  const key = new URL((created as { url: string }).url).pathname.slice(1);
  await storage.put(key, new Blob([body]).stream(), "text/plain", body.byteLength, { sha256: sha256(body) });
  const result = await completeUploadSession(sessions, writes, metadata, storage, presigned, (await sessions.find(created.uploadId))!, 3600, BASE, undefined, {
    projectId: "p1", usageScopes: SCOPES, blobRefs: refs, blobStorage: true,
  });
  return { created, result: result!, key };
}

/** The bytes enter the blob layer through a direct upload in the same workspace. */
const hold = (body: Uint8Array<ArrayBuffer>) =>
  uploadAsset(writes, storage, { name: "held.txt", type: "text/plain", body: new Blob([body]).stream(), size: body.byteLength, sha256: sha256(body) },
    3600, BASE, { projectId: "p1", usageScopes: SCOPES, access: "unset", blob: { refs, scope: "w1" } });

function withoutIdentity(asset: AssetMetadata) {
  const { id: _i, createdAt: _c, blobKey: _b, ...rest } = asset;
  return rest;
}

describe("completeUploadSession with adoption", () => {
  test("usage counters, the response and the row's fields move identically with and without adoption", async () => {
    const body = bytes("the same bytes, counted twice");

    const before = await usage.get("workspace:w1");
    const plain = await sessionUpload(body);
    const afterPlain = await usage.get("workspace:w1");

    const held = await hold(body);

    const beforeAdopted = await usage.get("workspace:w1");
    const adopted = await sessionUpload(body);
    const afterAdopted = await usage.get("workspace:w1");

    const delta = (a: typeof before, b: typeof before) => ({
      totalSize: (b?.totalSize ?? 0) - (a?.totalSize ?? 0), assetCount: (b?.assetCount ?? 0) - (a?.assetCount ?? 0),
    });
    expect(delta(beforeAdopted, afterAdopted)).toEqual(delta(before, afterPlain));
    expect(delta(before, afterPlain)).toEqual({ totalSize: body.byteLength, assetCount: 1 });

    expect(Object.keys(adopted.result).sort()).toEqual(Object.keys(plain.result).sort());
    expect(withoutIdentity(adopted.result.asset)).toEqual(withoutIdentity(plain.result.asset));
    expect(withoutIdentity((await metadata.find(adopted.created.uploadId))!))
      .toEqual(withoutIdentity((await metadata.find(plain.created.uploadId))!));

    // Only where the bytes live differs.
    const blob = held.asset.blobKey!;
    expect(await metadata.find(plain.created.uploadId)).not.toHaveProperty("blobKey");
    expect((await metadata.find(adopted.created.uploadId))?.blobKey).toBe(blob);
    expect(await refs.find(blob)).toMatchObject({ refCount: 2 });
    expect(await refs.find(adopted.key)).toMatchObject({ state: "retired", refCount: 0 });
    expect(await refs.find(plain.key)).toBeNull();
  });

  test("adoption leaves the classic object to the sweep", async () => {
    const body = bytes("no inline delete");
    await hold(body);
    const del = vi.spyOn(storage, "delete");
    const { key } = await sessionUpload(body);
    expect(del).not.toHaveBeenCalled();
    expect(await storage.head(key)).not.toBeNull();
  });

  test("a completion makes the same store calls with and without a blob to adopt", async () => {
    const body = bytes("counted calls");
    const head = vi.spyOn(storage, "head");
    await sessionUpload(body);
    const without = head.mock.calls.length;
    await hold(body);
    head.mockClear();
    const { result } = await sessionUpload(body);
    expect(result.asset.blobKey).toBeDefined();
    expect(head).toHaveBeenCalledTimes(without);
  });

  test("a blob whose object is missing is not adopted: the upload keeps its own bytes, and the next one does not find the blob", async () => {
    const body = bytes("lost by the store");
    const held = await hold(body);
    await storage.delete(held.asset.blobKey!);
    const { created, key } = await sessionUpload(body);
    expect(await metadata.find(created.uploadId)).not.toHaveProperty("blobKey");
    expect(await refs.find(key)).toBeNull();
    expect(await storage.head(key)).not.toBeNull();
    expect(await refs.findReusable("w1", sha256(body))).toBeNull();
  });

  test("a blob that stops being shared between the lookup and the write is not adopted", async () => {
    const body = bytes("raced");
    const held = await hold(body);
    const find = refs.findReusable.bind(refs);
    vi.spyOn(refs, "findReusable").mockImplementationOnce(async (scope, sha) => {
      const found = await find(scope, sha);
      await refs.stopReuse(held.asset.blobKey!, Date.now());
      return found;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { created, key } = await sessionUpload(body);
    warn.mockRestore();
    expect(await metadata.find(created.uploadId)).not.toHaveProperty("blobKey");
    expect(await refs.find(key)).toBeNull();
    expect(await refs.find(held.asset.blobKey!)).toMatchObject({ refCount: 1 });
  });

  test("a store-reported mismatch is still 422 and leaves the object to the sweep, whatever the scope holds", async () => {
    const body = bytes("held");
    const held = await hold(body);
    const created = await createUploadSession(sessions, presigned, {
      filename: "x.txt", contentType: "text/plain", size: body.byteLength, sha256: sha256(body),
    }, 3600, { projectId: "p1", blobScope: "w1", blobRefs: refs });
    const key = new URL((created as { url: string }).url).pathname.slice(1);
    // The store kept other bytes (and their hash) than the ones declared.
    await storage.put(key, new Blob(["oops"]).stream(), "text/plain", 4);
    await expect(completeUploadSession(sessions, writes, metadata, storage, presigned, (await sessions.find(created.uploadId))!, 3600, BASE, undefined, {
      projectId: "p1", usageScopes: SCOPES, blobRefs: refs, blobStorage: true,
    })).rejects.toMatchObject({ name: "ChecksumMismatchError" });
    expect(await metadata.find(created.uploadId)).toBeNull();
    expect(await refs.find(key)).toMatchObject({ state: "cancelled" });
    expect(await refs.find(held.asset.blobKey!)).toMatchObject({ refCount: 1 });
  });
});
