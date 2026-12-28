// The original of an upload session in the ledger (ADR-017 §5): reserved
// before the client gets a URL, used up by one completion, removed by the
// sweep when no row uses it.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { SqlMetadataStore, SqlProjectStore, SqlStorageUsageStore } from "../../adapters/sql/stores";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import type { PresignedUrlGenerator } from "../asset/repository";
import { completeUploadSession } from "../asset/usecase/complete-upload-session";
import { createUploadSession } from "../asset/usecase/create-upload-session";
import { uploadAsset } from "../asset/usecase/upload";
import { SubrequestBudget } from "../cleanup/usecase";
import { KeyValueUploadSessionStore } from "../kv/stores";
import { BLOB_GRACE_MS } from "./model";
import { previousVersion } from "./previous-version.testing";
import { sweepBlobs } from "./usecase";

const SCOPES = ["project:p1", "workspace:w1"];
const BODY = "the client's bytes";
const SHA = createHash("sha256").update(BODY).digest("hex");
const HOUR_SECONDS = 3600;

let refs: SqlBlobRefStore;
let previous: ReturnType<typeof previousVersion>;
let writes: SqlAtomicWrites;
let metadata: SqlMetadataStore;
let usage: SqlStorageUsageStore;
let storage: MemoryFileStorage;
let sessions: KeyValueUploadSessionStore;
let presigned: PresignedUrlGenerator;

beforeEach(async () => {
  const sql = createSqliteClient();
  await new SqlProjectStore(sql).save({ id: "p1", name: "P", ownerId: "u1", createdAt: 0, updatedAt: 0 });
  refs = new SqlBlobRefStore(sql);
  writes = new SqlAtomicWrites(sql);
  metadata = new SqlMetadataStore(sql);
  usage = new SqlStorageUsageStore(sql);
  storage = new MemoryFileStorage();
  sessions = new KeyValueUploadSessionStore(new MemoryKeyValue());
  presigned = {
    generatePutUrl: vi.fn(async (key: string) => ({ url: key, headers: {} })),
    createMultipartUpload: async () => "mp",
    generateUploadPartUrl: vi.fn(async (key: string) => key),
    completeMultipartUpload: async (key) => { await put(key); },
    abortMultipartUpload: async () => {},
  };
  previous = previousVersion({ sql, storage, sessions, presigned });
});

const put = (key: string, body = BODY) => storage.put(key, new Blob([body]).stream(), "text/plain", body.length);

async function create(options: { reserved?: boolean; partCount?: number; sha256?: string; size?: number } = {}) {
  const { uploadId } = await createUploadSession(sessions, presigned, {
    filename: "f.txt", contentType: "text/plain", size: options.size ?? BODY.length, contentEncoding: "identity",
    ...(options.partCount && { partCount: options.partCount }), ...(options.sha256 && { sha256: options.sha256 }),
  }, HOUR_SECONDS, { projectId: "p1", blobScope: "w1", ...(options.reserved !== false && { blobRefs: refs }) });
  return { id: uploadId, key: `assets/${uploadId}/f.txt` };
}

const complete = async (id: string, writer: Pick<SqlAtomicWrites, "createAsset"> = writes, multipart = false) => {
  const session = await sessions.find(id);
  return session && completeUploadSession(sessions, writer as SqlAtomicWrites, metadata, storage, presigned, session, HOUR_SECONDS, "https://serve.example",
    multipart ? [{ partNumber: 1, etag: "e" }] : undefined, { projectId: "p1", usageScopes: SCOPES, blobRefs: refs, blobStorage: true });
};

const sweep = (now: number) => sweepBlobs({ blobRefs: refs, storage, cache: new MemoryKeyValue() }, new SubrequestBudget(1000), now);
const deleteAsset = async (id: string) =>
  writes.deleteAsset({ asset: (await metadata.find(id))!, usageScopes: SCOPES, cleanupPrefix: `assets/${id}/` });

/** The writes of a completion that waits just before its row write until `release` is called. */
function stalledWrites() {
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  let arrive = () => {};
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  const createAsset: SqlAtomicWrites["createAsset"] = async (input) => {
    arrive();
    await released;
    return writes.createAsset(input);
  };
  return { writer: { createAsset }, reached, release };
}

describe("creating a session", () => {
  test.each([["single", undefined], ["multipart", 2]])("records the key before anyone has a URL for it (%s)", async (_kind, partCount) => {
    vi.spyOn(refs, "reserve").mockRejectedValueOnce(new Error("no ledger"));
    const save = vi.spyOn(sessions, "save");
    await expect(create({ partCount })).rejects.toThrow("no ledger");
    expect(save).not.toHaveBeenCalled();

    const { key } = await create({ partCount });
    expect(await refs.find(key)).toMatchObject({ state: "uploading" });
  });

  test("an object no completion claimed is removed a day after its URL has expired, not before", async () => {
    const size = 10 * HOUR_SECONDS * 2 * 1024 * 1024; // a ten-hour upload window
    const { key } = await create({ size, partCount: 2 });
    const lifetime = vi.mocked(presigned.generateUploadPartUrl).mock.calls[0][3] * 1000;
    expect(lifetime).toBe(10 * HOUR_SECONDS * 1000);
    await put(key);
    const now = Date.now();
    await sweep(now + lifetime + BLOB_GRACE_MS - 10_000);
    expect(await storage.head(key)).not.toBeNull();
    await sweep(now + lifetime + BLOB_GRACE_MS + 10_000);
    expect(await storage.head(key)).toBeNull();
    expect(await refs.find(key)).toBeNull();
  });
});

describe("completing a session", () => {
  test("a completion that runs after the sweep took the object is refused, and what it stored is removed", async () => {
    const { id, key } = await create({ partCount: 2 });
    await sweep(Date.now() + 3 * BLOB_GRACE_MS);
    expect(await complete(id, writes, true)).toBeNull();
    expect(await metadata.find(id)).toBeNull();
    await sweep(Date.now() + 3 * BLOB_GRACE_MS);
    expect(await storage.head(key)).toBeNull();
  });

  test("two completions at once: the same answer, one asset, counted once", async () => {
    const { id, key } = await create();
    await put(key);
    const stalled = stalledWrites();
    const slow = complete(id, stalled.writer);
    await stalled.reached;
    const fast = await complete(id);
    stalled.release();
    expect((await slow)?.asset.id).toBe(id);
    expect(Object.keys((await slow)!).sort()).toEqual(Object.keys(fast!).sort());
    expect(await usage.get("project:p1")).toMatchObject({ totalSize: BODY.length, assetCount: 1 });
  });

  test("two completions that both adopt a blob take one reference", async () => {
    const { asset: held } = await uploadAsset(writes, storage, {
      name: "h", type: "text/plain", body: new Blob([BODY]).stream(), size: BODY.length, sha256: SHA,
    }, HOUR_SECONDS, "https://serve.example", { projectId: "p1", usageScopes: SCOPES, access: "unset", blob: { refs, scope: "w1" } });
    const { id, key } = await create({ sha256: SHA });
    await put(key);
    const stalled = stalledWrites();
    const slow = complete(id, stalled.writer);
    await stalled.reached;
    await complete(id);
    stalled.release();
    await slow;
    expect((await metadata.find(id))?.blobKey).toBe(held.blobKey);
    expect(await refs.find(held.blobKey!)).toMatchObject({ refCount: 2 });
    expect(await usage.get("project:p1")).toMatchObject({ assetCount: 2 });
  });

  test("a completion that stalls until the asset was deleted brings no row back", async () => {
    const { id, key } = await create();
    await put(key);
    const stalled = stalledWrites();
    const slow = complete(id, stalled.writer);
    await stalled.reached;
    await complete(id);
    await deleteAsset(id);
    await storage.delete(key);
    stalled.release();
    expect(await slow).toBeNull();
    expect(await metadata.find(id)).toBeNull();
    expect(await usage.get("project:p1")).toMatchObject({ totalSize: 0, assetCount: 0 });
  });

  test("a completion that saw the right bytes is refused once another found wrong ones, which the sweep deletes", async () => {
    const { id, key } = await create({ sha256: SHA });
    await put(key);
    const stalled = stalledWrites();
    const slow = complete(id, stalled.writer);
    await stalled.reached;
    await put(key, "other bytes");
    await expect(complete(id)).rejects.toMatchObject({ name: "ChecksumMismatchError" });
    stalled.release();
    expect(await slow).toBeNull();
    expect(await metadata.find(id)).toBeNull();
    await sweep(Date.now() + 2 * BLOB_GRACE_MS);
    expect(await storage.head(key)).toBeNull();
  });

  test("a multipart upload is not finished once its session has expired: nothing would remove the object", async () => {
    const { id, key } = await create({ partCount: 2 });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + BLOB_GRACE_MS);
    vi.spyOn(sessions, "find").mockResolvedValue({ id, filename: "f.txt", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: Date.now(), s3UploadId: "mp" });
    expect(await complete(id, writes, true)).toBeNull();
    clock.mockRestore();
    expect(await storage.head(key)).toBeNull();
  });

  // As sessions were before originals were reserved.
  test("a session without a reservation still completes, and only once", async () => {
    const { id, key } = await create({ reserved: false });
    expect(await refs.find(key)).toBeNull();
    await put(key);
    const stalled = stalledWrites();
    const slow = complete(id, stalled.writer);
    await stalled.reached;
    expect((await complete(id))?.asset.id).toBe(id);
    stalled.release();
    expect((await slow)?.asset.id).toBe(id);
    expect(await usage.get("project:p1")).toMatchObject({ totalSize: BODY.length, assetCount: 1 });
  });

  test("a session without a reservation cannot adopt a blob for an asset that was deleted", async () => {
    await uploadAsset(writes, storage, {
      name: "h", type: "text/plain", body: new Blob([BODY]).stream(), size: BODY.length, sha256: SHA,
    }, HOUR_SECONDS, "https://serve.example", { projectId: "p1", usageScopes: SCOPES, access: "unset", blob: { refs, scope: "w1" } });
    const { id, key } = await create({ reserved: false, sha256: SHA });
    await storage.put(key, new Blob([BODY]).stream(), "text/plain", BODY.length, { sha256: SHA });
    const stalled = stalledWrites();
    const slow = complete(id, stalled.writer);
    await stalled.reached;
    const blobKey = (await complete(id))?.asset.blobKey;
    expect(await refs.find(blobKey!)).toMatchObject({ refCount: 2 });
    await deleteAsset(id);
    stalled.release();
    expect(await slow).toBeNull();
    expect(await metadata.find(id)).toBeNull();
    expect(await refs.find(blobKey!)).toMatchObject({ refCount: 1 });
    expect(await usage.get("project:p1")).toMatchObject({ totalSize: BODY.length, assetCount: 1 });
  });

  test.each([[true], [false]])("a row write that fails leaves the session for the client's retry (reserved: %s)", async (reserved) => {
    const { id, key } = await create({ reserved });
    await put(key);
    await expect(complete(id, { createAsset: async () => { throw new Error("D1 timeout"); } })).rejects.toThrow("D1 timeout");
    expect((await complete(id))?.asset.id).toBe(id);
  });
});

describe("a URL that outlives its asset", () => {
  test("bytes put after the asset was deleted are removed once the URL can no longer be used", async () => {
    const { id, key } = await create();
    await put(key);
    await complete(id);
    await deleteAsset(id);
    await storage.delete(key);
    await put(key);
    const now = Date.now();
    await sweep(now + BLOB_GRACE_MS + 10_000);
    expect(await storage.head(key)).not.toBeNull();
    await sweep(now + 2 * BLOB_GRACE_MS + 10_000);
    expect(await storage.head(key)).toBeNull();
    expect(await refs.find(key)).toBeNull();
  });
});

// The release before ADR-017 knows no ledger. It serves next to this one while
// a deploy rolls out, and again after a rollback (ADR-017, Rollout).
describe("rows the ledger was not told of", () => {
  const LATER = 3 * BLOB_GRACE_MS;

  test("a session the previous release completed keeps its object, and its reservation is dropped", async () => {
    const { id, key } = await create();
    await put(key);
    await previous.completeSession(id, SCOPES);
    expect(await refs.find(key)).toMatchObject({ state: "uploading" });

    await sweep(Date.now() + LATER);

    expect(await metadata.find(id)).not.toBeNull();
    expect(await storage.head(key)).not.toBeNull();
    expect(await refs.find(key)).toBeNull();
  });

  test("an asset the previous release completed and this one deletes is removed as any other", async () => {
    const { id, key } = await create();
    await put(key);
    await previous.completeSession(id, SCOPES);
    await deleteAsset(id);
    await put(key);
    await sweep(Date.now() + LATER);
    expect(await storage.head(key)).toBeNull();
    expect(await refs.find(key)).toBeNull();
  });

  test("a file that was refused is kept if the previous release completes the session after all", async () => {
    const { id, key } = await create({ sha256: SHA });
    await put(key, "other bytes");
    const cancel = refs.cancel.bind(refs);
    vi.spyOn(refs, "cancel").mockImplementationOnce(async (...args) => {
      const cancelled = await cancel(...args);
      // Read by the other release before the upload was closed, written after.
      vi.spyOn(metadata, "find").mockResolvedValueOnce(null);
      await previous.completeSession(id, SCOPES);
      return cancelled;
    });
    await expect(complete(id)).rejects.toMatchObject({ name: "ChecksumMismatchError" });
    await sweep(Date.now() + LATER);
    expect(await metadata.find(id)).not.toBeNull();
    expect(await storage.head(key)).not.toBeNull();
    expect(await refs.find(key)).toBeNull();
  });
});
