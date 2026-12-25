// The index of a zip is written before the row that uses it. When that row is
// never written, the sweep has to remove both objects (ADR-017 §5).
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test } from "vitest";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { writeZip } from "../../adapters/memory/zip";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { SqlMetadataStore, SqlProjectStore, SqlStorageUsageStore, SqlVersionStore } from "../../adapters/sql/stores";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import { NO_ARCHIVE_SETTINGS } from "../asset/archive-settings";
import type { AtomicWrites, PresignedUrlGenerator } from "../asset/repository";
import { completeUploadSession } from "../asset/usecase/complete-upload-session";
import { uploadAsset } from "../asset/usecase/upload";
import { completeVersionUpload, isVersionUploadSession } from "../asset/usecase/complete-version-upload";
import { createUploadSession } from "../asset/usecase/create-upload-session";
import { SubrequestBudget } from "../cleanup/usecase";
import { KeyValueUploadSessionStore } from "../kv/stores";
import type { SqlClient } from "../sql/port";
import { BLOB_GRACE_MS } from "./model";
import { previousVersion } from "./previous-version.testing";
import { sweepBlobs } from "./usecase";

const SCOPES = ["project:p1"];
const TTL = 3600;
const LATER = 3 * BLOB_GRACE_MS;
/** Its directory is larger than what a reader fetches with the end of the file, so it gets an index. */
const ZIP = writeZip(Array.from({ length: 1_000 }, (_, i) => ({ name: `${"n".repeat(1_100)}/${i}.json`, data: new TextEncoder().encode("{}") })));
const SHA = createHash("sha256").update(ZIP).digest("hex");

let sql: SqlClient;
let refs: SqlBlobRefStore;
let writes: SqlAtomicWrites;
let metadata: SqlMetadataStore;
let versions: SqlVersionStore;
let storage: MemoryFileStorage;
let sessions: KeyValueUploadSessionStore;

const presigned: PresignedUrlGenerator = {
  generatePutUrl: async (key) => ({ url: key, headers: {} }),
  createMultipartUpload: async () => "mp",
  generateUploadPartUrl: async (key) => key,
  completeMultipartUpload: async () => {},
  abortMultipartUpload: async () => {},
};

beforeEach(async () => {
  sql = createSqliteClient();
  await new SqlProjectStore(sql).save({ id: "p1", name: "P", ownerId: "u1", createdAt: 0, updatedAt: 0 });
  refs = new SqlBlobRefStore(sql);
  writes = new SqlAtomicWrites(sql);
  metadata = new SqlMetadataStore(sql);
  versions = new SqlVersionStore(sql);
  storage = new MemoryFileStorage();
  sessions = new KeyValueUploadSessionStore(new MemoryKeyValue());
});

/** A session whose zip has been uploaded, for a new asset or a version of `assetId`. */
async function uploaded(assetId?: string) {
  const { uploadId } = await createUploadSession(sessions, presigned, { filename: "site.ZIP", contentType: "application/zip", size: ZIP.byteLength, sha256: SHA }, TTL,
    { projectId: "p1", blobRefs: refs, blobScope: "w1", ...(assetId && { assetId }) });
  const root = assetId ? `assets/${assetId}/v/${uploadId}` : `assets/${uploadId}`;
  await storage.put(`${root}/site.ZIP`, new Blob([ZIP as BlobPart]).stream(), "application/zip", ZIP.byteLength);
  return { id: uploadId, original: `${root}/site.ZIP`, index: `${root}/_archive/container.v1` };
}

async function complete(id: string, failing?: Partial<AtomicWrites>) {
  const session = (await sessions.find(id))!;
  const writer = Object.assign(Object.create(writes) as AtomicWrites, failing);
  if (!isVersionUploadSession(session)) {
    return completeUploadSession(sessions, writer, metadata, storage, presigned, session, TTL, "https://serve.example", undefined,
      { projectId: "p1", usageScopes: SCOPES, blobRefs: refs, blobStorage: true });
  }
  return completeVersionUpload({
    sessions, versions, writes: writer, storage, presignedUrls: presigned, baseUrl: "https://serve.example", archiveSettings: NO_ARCHIVE_SETTINGS,
    blobRefs: refs, blobStorage: true, storageUsage: new SqlStorageUsageStore(sql),
  }, session, (await metadata.find(session.assetId))!, { usageScopes: SCOPES, blobScope: "w1" });
}

const unavailable = async () => { throw new Error("database unavailable"); };
const DOWN = { createAsset: unavailable, createVersion: unavailable } as unknown as Partial<AtomicWrites>;

/** Two cleanup runs: the second takes what the first one found. */
async function sweepTwice(now: number) {
  for (const at of [now, now + 60_000]) await sweepBlobs({ blobRefs: refs, storage, cache: new MemoryKeyValue() }, new SubrequestBudget(1000), at);
}

const stored = async () => (await storage.list("assets/")).keys.sort();
const records = async () => (await sql.execute("SELECT key FROM blob_refs")).rows;

describe.each(["asset", "version"])("a zip whose %s was never written", (kind) => {
  let before: string[];
  let upload: Awaited<ReturnType<typeof uploaded>>;

  beforeEach(async () => {
    let assetId: string | undefined;
    if (kind === "version") {
      assetId = (await uploaded()).id;
      await complete(assetId);
    }
    before = await stored();
    upload = await uploaded(assetId);
    await expect(complete(upload.id, DOWN)).rejects.toThrow("database unavailable");
    expect(await storage.head(upload.index)).not.toBeNull();
  });

  test("leaves neither the zip nor its index", async () => {
    await sweepTwice(Date.now() + LATER);
    expect(await stored()).toEqual(before);
    expect(await records()).toEqual([]);
  });

  test("leaves no index when the client's next attempt is refused", async () => {
    const large = ZIP.byteLength + 1;
    await storage.put(upload.original, new Blob([new Uint8Array(large)]).stream(), "application/zip", large);
    await expect(complete(upload.id)).rejects.toMatchObject({ name: "DeclaredSizeExceededError" });
    await sweepTwice(Date.now() + LATER);
    expect(await stored()).toEqual(before);
    expect(await records()).toEqual([]);
  });

  test("keeps both until the upload can no longer be completed", async () => {
    await sweepTwice(Date.now());
    expect(await stored()).toEqual([...before, upload.original, upload.index].sort());
  });

  test("keeps both when the client completes it again", async () => {
    await complete(upload.id);
    await sweepTwice(Date.now() + LATER);
    expect(await stored()).toEqual([...before, upload.original, upload.index].sort());
    expect(await records()).toEqual([]);
  });

  test("leaves nothing of a completion that comes after the first cleanup run", async () => {
    const at = Date.now() + LATER;
    await sweepBlobs({ blobRefs: refs, storage, cache: new MemoryKeyValue() }, new SubrequestBudget(1000), at);
    await storage.put(upload.original, new Blob([ZIP as BlobPart]).stream(), "application/zip", ZIP.byteLength);
    expect(await complete(upload.id)).toBeNull();
    await sweepTwice(at + LATER);
    expect(await stored()).toEqual(before);
    expect(await records()).toEqual([]);
  });
});

test("a zip that gave way to an identical blob keeps the index its asset reads", async () => {
  await uploadAsset(writes, storage, { name: "held.zip", type: "application/zip", body: new Blob([ZIP as BlobPart]).stream(), size: ZIP.byteLength, sha256: SHA },
    TTL, "https://serve.example", { projectId: "p1", usageScopes: SCOPES, access: "unset", blob: { refs, scope: "w1" } });
  const { id, index, original } = await uploaded();
  await complete(id);
  expect(await metadata.find(id)).toMatchObject({ blobKey: expect.stringContaining(SHA), container: { index } });
  await sweepTwice(Date.now() + LATER);
  expect(await stored()).toEqual([index]);
  expect(await storage.head(original)).toBeNull();
});

test("an asset written by a release that does not know the ledger keeps its zip and the index", async () => {
  const { id, index, original } = await uploaded();
  await expect(complete(id, DOWN)).rejects.toThrow("database unavailable");
  await previousVersion({ sql, storage, sessions, presigned }).completeSession(id, SCOPES);
  await sweepTwice(Date.now() + LATER);
  expect(await stored()).toEqual([original, index].sort());
});

test("a reservation whose time has not come leaves no record of an index", async () => {
  const { id, original } = await uploaded();
  await expect(complete(id, DOWN)).rejects.toThrow("database unavailable");
  expect(await refs.markDeleting([original], Date.now(), Date.now())).toEqual([]);
  expect(await records()).toEqual([{ key: original }]);
});
