import type { AssetMetadata, UploadPart, UploadSession } from "../model";
import { detectArchiveFormat } from "../model";
import { NO_ARCHIVE_SETTINGS, type ArchiveSettings } from "../archive-settings";
import { ProjectGone, type AtomicWrites, type BlobAdoption, type FileStorage, type MetadataStore, type OriginalSource, type PresignedUrlGenerator, type StorageUsageStore, type UploadSessionStore } from "../repository";
import type { Job } from "../../job/model";
import { assetRoot, storageKey } from "./shared";
import { closeUpload, endUpload, openUpload } from "./end-upload";
import { finaliseArchive } from "./finalise-archive";
import type { ArchiveCache } from "../../archive";
import { DeclaredSizeExceededError } from "../integrity";
import { siteUrlFor } from "../../site/url";
import { enqueueThumbnail } from "../../thumbnail/queue";
import type { ThumbnailMessage } from "../../thumbnail/queue";
import type { JobQueue } from "../../queue/port";
import type { ExtractionMessage } from "../../extraction/handler";
import { failureClassOf } from "../../job/failure-class";
import { storedMediaType } from "../../file/media-type";
import { newVerificationJob, verificationMessage, type VerificationMessage } from "../../integrity/verification";
import type { BlobRefStore } from "../../blob/repository";
import { findAdoption, writeWithAdoption } from "../../blob/adoption";
import { originalKey } from "../../blob/model";
import { dropCompletedSession, earlierRefusal, inspectUpload, rememberRefusal, uploadedObject } from "./session-object";

export function assetUploadResult(asset: AssetMetadata, baseUrl: string, siteHostSuffix?: string) {
  const url = `${baseUrl}/files/${asset.id}/${encodeURIComponent(asset.filename)}`;
  const siteUrl = siteUrlFor({ assetId: asset.id, baseUrl, siteHostSuffix, archive: asset.type === "archive" });
  return { asset, url, ...(siteUrl && { siteUrl }) };
}

export async function completeUploadSession(
  sessions: UploadSessionStore,
  writes: AtomicWrites,
  metadata: MetadataStore,
  storage: FileStorage,
  presignedUrls: PresignedUrlGenerator | null,
  session: UploadSession,
  ttlSeconds: number,
  baseUrl: string,
  parts: UploadPart[] | undefined,
  options: {
    sessionId?: string | null; projectId?: string | null;
    extractionQueue?: JobQueue<ExtractionMessage> | null; verificationQueue?: JobQueue<VerificationMessage> | null;
    thumbnailQueue?: JobQueue<ThumbnailMessage> | null;
    skipExtraction?: boolean; usageScopes?: string[]; siteHostSuffix?: string; archives?: ArchiveCache; archiveSettings?: ArchiveSettings;
    /** The ledger: this session's reservation (ADR-017 §5), and blobs to adopt (§4). */
    blobRefs: BlobRefStore;
    /** `BLOB_STORAGE_ENABLED`. Off: no adoption, and no hash that a job would have to confirm. */
    blobStorage?: boolean;
    storageUsage?: Pick<StorageUsageStore, "admit">;
    /** Takes the removal of the completed session. Without it, the answer waits. */
    afterAnswer?: (work: Promise<void>) => void;
  },
) {
  const { id } = session;

  // An anonymous upload is completed by the anonymous session that started it.
  // The caller of a project's upload was authorized for the project.
  if (session.sessionId && session.sessionId !== options.sessionId) return null;

  // Every session uploads to the asset's own key (ADR-017 §4).
  const key = storageKey(id, session.filename);
  const archiveFormat = detectArchiveFormat(session.filename, options.archiveSettings ?? NO_ARCHIVE_SETTINGS);

  // The session outlives a completed call when its KV delete failed or has not
  // propagated yet, or when the row write committed but reported an error.
  // Writing again would count usage twice and reset the asset and its job.
  const alreadyCompleted = async () => {
    const existing = await metadata.find(id);
    if (!existing) return null;
    await dropCompletedSession({ sessions, afterAnswer: options.afterAnswer }, id);
    return { created: false, ...assetUploadResult(existing, baseUrl, options.siteHostSuffix) };
  };
  const completed = await alreadyCompleted();
  if (completed) return completed;
  const refused = earlierRefusal(session);
  if (refused) throw refused;

  const { blobRefs } = options;
  const ending = { sessions, blobRefs, storage, presignedUrls };
  // A session from before reservations existed has nothing to use up. There the
  // insert refuses a second completion, and the record that a delete leaves of
  // the key refuses one after the asset is gone.
  const reserved = session.reserved === true;
  // After a failure: what another completion wrote, null when no retry can succeed, or the error again.
  const recover = async (e: unknown) => {
    // Whether the ledger still lets this upload become an asset. Read before the
    // row: one write uses up the reservation and adds the row, and may land between the reads.
    const claimable = (await blobRefs.find(key))?.state === (reserved ? "uploading" : undefined);
    const faster = await alreadyCompleted();
    if (faster) return faster;
    if (!(e instanceof ProjectGone) && claimable) throw e;
    // No retry can succeed. The project is gone, or the key is and there is no
    // asset: the sweep took its reservation, or another completion used it and
    // its asset has been deleted since. The object may be there all the same.
    await endUpload(ending, openUpload(session));
    return null;
  };

  let head: Awaited<ReturnType<typeof uploadedObject>>;
  try {
    head = await uploadedObject(storage, presignedUrls, session, key, parts);
  } catch (e) {
    return recover(e);
  }
  if (!head) return null;

  const { integrity, refusal } = await inspectUpload(storage, session, key, head, options.blobStorage === true);
  if (refusal) {
    // The bytes are not kept and the session is spent (ADR-017 §2).
    // Closing the upload first stops any other completion of this session; if
    // one was faster, the object is its asset's. When the store fails here, the
    // upload keeps its room for a retry or the cleanup.
    const closed = await closeUpload(ending, openUpload(session));
    const faster = await alreadyCompleted();
    if (faster) return faster;
    if (closed) await rememberRefusal(sessions, session, refusal);
    throw refusal;
  }

  // Before the index of a zip is written, which nothing would remove if the client gave up after a refusal.
  try {
    await options.storageUsage?.admit(options.usageScopes ?? [], head.size, key);
  } catch (e) {
    return recover(e);
  }

  const finalised = await finaliseArchive(
    { storage, archives: options.archives },
    { root: assetRoot(id), key, filename: session.filename, size: head.size, archiveFormat },
  );
  const now = Date.now();
  const contentEncoding = head.contentEncoding;

  // projectId is bound at createUploadSession time (after membership check)
  // and re-verified by the handler before we get here; use the session's copy
  // so client headers can't retarget an anon session to a different project.
  const projectId = session.projectId ?? options.projectId ?? null;

  const asset: AssetMetadata = {
    id,
    filename: session.filename,
    contentType: storedMediaType(session.contentType),
    size: head.size,
    createdAt: session.createdAt,
    expiresAt: projectId ? 0 : now + ttlSeconds * 1000,
    ...integrity,
    ...(head.etag && { storeEtag: head.etag }),
    ...(contentEncoding && { contentEncoding }),
    ...(contentEncoding && session.size && { originalSize: session.size }),
    ...(archiveFormat && {
      type: "archive" as const,
      ...(!session.skipExtraction && { status: "pending" as const }),
      archiveFormat,
    }),
    ...(options.sessionId && { sessionId: options.sessionId }),
    ...(projectId && { projectId }),
    ...finalised,
  };

  // Create extraction job for archives (unless skipped)
  let job: Job | undefined;
  if (archiveFormat && !session.skipExtraction) {
    job = {
      id,
      assetId: id,
      type: "archive-extraction",
      status: "pending",
      failureClass: failureClassOf("archive-extraction", archiveFormat),
      createdAt: now,
      updatedAt: now,
      ...(options.sessionId && { sessionId: options.sessionId }),
      ...(projectId && { projectId }),
    };
    asset.jobId = id;
  }

  // A row whose hash the store did not vouch for is confirmed by a job that
  // hashes the stored object (ADR-017 §2). It runs alongside extraction: a
  // pending upload is servable, and a rejected one is deleted with whatever
  // extraction wrote.
  const verificationJob = asset.integrity === "pending" ? newVerificationJob(asset, now) : undefined;

  // A declared hash the store confirmed may already be held by the scope: the
  // row then references that blob instead of the object just uploaded, which
  // is retired (ADR-017 §4, core/blob/adoption.ts). The lookup runs for every
  // confirmed declared upload, so the request does the same work either way;
  // an unconfirmed one is adopted, if at all, when its verification matches.
  const adoption = options.blobStorage && session.sha256 && asset.integrity === "verified" && asset.sha256 === session.sha256
    ? await findAdoption({ blobRefs, storage }, session.blobScope, asset, session.sha256, now)
    : null;

  // Job row, asset row and storage-usage counters in one atomic write (ADR-012 §3).
  // On failure the uploaded object, its reservation and the session are all
  // kept, so the client's retry of `complete` succeeds without re-uploading.
  // The sweep takes the object of a client that never retries.
  //
  // With an adoption the blob reference and the classic object's retirement
  // ride in the same write; if the blob cannot be shared any more, the write is
  // made again without them and the row keeps its own key.
  //
  let adopted: BlobAdoption | null;
  try {
    adopted = await writeWithAdoption(blobRefs, adoption, async (a) => {
      const original: OriginalSource = a ? { kind: "adopted", ...a, reserved } : { kind: reserved ? "classic" : "unreserved", key };
      await writes.createAsset({
        asset: a ? { ...asset, blobKey: a.ref.key } : asset,
        job, verificationJob, usageScopes: options.usageScopes, original,
      });
    });
  } catch (e) {
    return recover(e);
  }
  if (adopted) asset.blobKey = adopted.ref.key;
  // Readers of the bytes from here on go through the row (`originalKey`).
  const objectKey = originalKey(asset);

  // Enqueue only after the rows are committed: the consumer reads them.
  if (job && archiveFormat && options.extractionQueue) {
    try {
      await options.extractionQueue.send({
        jobId: id,
        assetId: id,
        archiveKey: objectKey,
        archiveFilename: session.filename,
        archiveFormat,
      });
    } catch (e) {
      console.error("Failed to enqueue extraction:", e);
    }
  }

  // A failed enqueue leaves the job pending; the cleanup cron re-sends it.
  if (verificationJob && options.verificationQueue) {
    try {
      await options.verificationQueue.send(verificationMessage(verificationJob, asset));
    } catch (e) {
      console.error("Failed to enqueue integrity verification:", e);
    }
  }

  await enqueueThumbnail(options.thumbnailQueue ?? null, {
    assetId: id,
    sourceKey: objectKey,
    contentType: asset.contentType,
    size: asset.size,
  });
  await dropCompletedSession({ sessions, afterAnswer: options.afterAnswer }, id);

  return { created: true, ...assetUploadResult(asset, baseUrl, options.siteHostSuffix) };
}

if (import.meta.vitest) {
  const { test, expect, vi } = import.meta.vitest;
  const { NotGzipError } = await import("../compression");
  const { ChecksumMismatchError } = await import("../integrity");

  type CreateAssetInput = Parameters<AtomicWrites["createAsset"]>[0];

  function mockWrites() {
    const calls: CreateAssetInput[] = [];
    const writes: AtomicWrites = {
      createAsset: vi.fn(async (input: CreateAssetInput) => { calls.push(input); return { generation: null }; }),
      createVersion: vi.fn(async () => { throw new Error("not used"); }),
      deleteVersion: vi.fn(async () => { throw new Error("not used"); }),
      saveJob: vi.fn(async () => { throw new Error("not used"); }),
      saveVerified: vi.fn(async () => { throw new Error("not used"); }),
      editUserMeta: vi.fn(async () => { throw new Error("not used"); }),
      deleteAsset: vi.fn(async () => { throw new Error("not used"); }),
      deleteExpiredAssets: vi.fn(async () => { throw new Error("not used"); }),
    };
    return { writes, calls };
  }

  // Holds nothing and refuses nothing; the real one is in core/blob/sessions.test.ts.
  const blobRefs = {
    giveUp: vi.fn(async () => {}), cancel: vi.fn(async () => true), find: vi.fn(async () => null), findReusable: vi.fn(async () => null),
  } as unknown as BlobRefStore;

  const noAssets: MetadataStore = {
    save: vi.fn(), find: vi.fn(async () => null), update: vi.fn(), updateExtraction: vi.fn(), delete: vi.fn(), list: vi.fn(),
    findProtection: vi.fn(async () => null), setProtection: vi.fn(), setAccessIfStill: vi.fn(async () => false),
  };

  function mockStorage(headResult: { size: number; contentEncoding?: string; sha256?: string } | null = null): FileStorage {
    return {
      put: vi.fn(async () => ({ sha256: "" })),
      digest: vi.fn(async () => ({ sha256: "" })),
      get: vi.fn(async () => null),
      head: vi.fn(async () => headResult),
      delete: vi.fn(async () => {}),
      list: vi.fn(async () => ({ keys: [], cursor: undefined })),
    };
  }

  function mockSessions(): UploadSessionStore {
    const store = new Map<string, UploadSession>();
    return {
      save: vi.fn(async (session: UploadSession, _ttl: number) => { store.set(session.id, session); }),
      find: vi.fn(async (id: string) => store.get(id) ?? null),
      delete: vi.fn(async (id: string) => { store.delete(id); }),
    };
  }

  function mockPresignedUrls(): PresignedUrlGenerator {
    return {
      generatePutUrl: vi.fn(async (key: string, _ct: string, _exp: number) => ({ url: `https://r2.example.com/${key}?signed=true`, headers: {} })),
      createMultipartUpload: vi.fn(async () => "mp-upload-id"),
      generateUploadPartUrl: vi.fn(async (key: string, _uid: string, part: number, _exp: number) => `https://r2.example.com/${key}?partNumber=${part}`),
      completeMultipartUpload: vi.fn(async () => {}),
      abortMultipartUpload: vi.fn(async () => {}),
    };
  }


  test("completeUploadSession finalizes single upload when file exists", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const st = mockStorage({ size: 100 });
    const presigned = mockPresignedUrls();

    const { createUploadSession } = await import("./create-upload-session");
    const session = await createUploadSession(
      sessions, presigned,
      { filename: "data.bin", contentType: "application/octet-stream", size: 100 },
      3600,
    );

    const result = await completeUploadSession(sessions, writes, noAssets, st, presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs });

    expect(result).not.toBeNull();
    expect(result!.asset.id).toBe(session.uploadId);
    expect(result!.asset.filename).toBe("data.bin");
    expect(result!.url).toContain("/files/");
    expect(result!.asset.type).toBeUndefined();
    expect(writes.createAsset).toHaveBeenCalledOnce();
    expect(sessions.delete).toHaveBeenCalledOnce();
    expect(presigned.completeMultipartUpload).not.toHaveBeenCalled();
    expect(calls[0].job).toBeUndefined();
  });

  // Storage whose object appears only once the multipart upload is completed.
  function multipartFixture() {
    let completed = false;
    const st = mockStorage();
    st.head = vi.fn(async () => (completed ? { size: 1000 } : null));
    const presigned = mockPresignedUrls();
    presigned.completeMultipartUpload = vi.fn(async () => {
      if (completed) throw new Error("NoSuchUpload");
      completed = true;
    });
    return { st, presigned };
  }

  test("completeUploadSession finalizes multipart upload with parts", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const { st, presigned } = multipartFixture();

    const { createUploadSession } = await import("./create-upload-session");
    const session = await createUploadSession(
      sessions, presigned,
      { filename: "huge.tar", contentType: "application/x-tar", size: 10_000_000_000, partCount: 2 },
      3600,
    );

    const parts = [
      { partNumber: 1, etag: '"etag1"' },
      { partNumber: 2, etag: '"etag2"' },
    ];

    const result = await completeUploadSession(sessions, writes, noAssets, st, presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", parts, { blobRefs });

    expect(result).not.toBeNull();
    expect(result!.asset.filename).toBe("huge.tar");
    expect(result!.asset.type).toBe("archive");
    expect(result!.asset.status).toBe("pending");
    expect(result!.asset.archiveFormat).toBe("tar");
    expect(result!.asset.jobId).toBeDefined();
    expect(presigned.completeMultipartUpload).toHaveBeenCalledOnce();
    expect(writes.createAsset).toHaveBeenCalledOnce();
    expect(calls[0].job).toBeDefined();
  });

  test("completeUploadSession returns null for multipart without parts", async () => {
    const sessions = mockSessions();
    const { writes } = mockWrites();
    const { st, presigned } = multipartFixture();

    const { createUploadSession } = await import("./create-upload-session");
    const session = await createUploadSession(
      sessions, presigned,
      { filename: "huge.tar", contentType: "application/x-tar", size: 10_000_000_000, partCount: 2 },
      3600,
    );

    const result = await completeUploadSession(sessions, writes, noAssets, st, presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs });
    expect(result).toBeNull();
  });

  test("completeUploadSession returns null if file not uploaded", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const st = mockStorage(); // head returns null
    const presigned = mockPresignedUrls();

    const { createUploadSession } = await import("./create-upload-session");
    const session = await createUploadSession(
      sessions, presigned,
      { filename: "pending.bin", contentType: "application/octet-stream", size: 50 },
      3600,
    );

    const result = await completeUploadSession(sessions, writes, noAssets, st, presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs });
    expect(result).toBeNull();
  });

  test("a failed metadata write keeps the object and session so a retry succeeds", async () => {
    const sessions = mockSessions();
    const { writes } = mockWrites();
    const { st, presigned } = multipartFixture();
    vi.mocked(writes.createAsset).mockRejectedValueOnce(new Error("D1 timeout"));

    const { createUploadSession } = await import("./create-upload-session");
    const session = await createUploadSession(
      sessions, presigned,
      { filename: "huge.tar", contentType: "application/x-tar", size: 10_000_000_000, partCount: 2 },
      3600,
    );
    const parts = [{ partNumber: 1, etag: '"e1"' }, { partNumber: 2, etag: '"e2"' }];

    await expect(
      completeUploadSession(sessions, writes, noAssets, st, presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", parts, { blobRefs }),
    ).rejects.toThrow("D1 timeout");
    expect(st.delete).not.toHaveBeenCalled();

    const retry = await completeUploadSession(sessions, writes, noAssets, st, presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", parts, { blobRefs });
    expect(retry?.asset.id).toBe(session.uploadId);
    expect(presigned.completeMultipartUpload).toHaveBeenCalledOnce();
    expect(sessions.delete).toHaveBeenCalledOnce();
  });

  test("a repeated complete after the asset exists returns it without writing again", async () => {
    const sessions = mockSessions();
    const { writes } = mockWrites();
    const st = mockStorage({ size: 100 });
    const presigned = mockPresignedUrls();

    const { createUploadSession } = await import("./create-upload-session");
    const session = await createUploadSession(
      sessions, presigned, { filename: "data.bin", contentType: "application/octet-stream", size: 100 }, 3600,
    );
    const existing = {
      id: session.uploadId, filename: "data.bin", contentType: "application/octet-stream",
      size: 100, createdAt: 1, expiresAt: 0, status: "ready" as const,
    };
    const metadata: MetadataStore = { ...noAssets, find: vi.fn(async () => existing) };

    const result = await completeUploadSession(sessions, writes, metadata, st, presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs });
    expect(result?.asset).toBe(existing);
    expect(writes.createAsset).not.toHaveBeenCalled();
    expect(sessions.delete).toHaveBeenCalledOnce();
  });

  // --- ADR-017 §2: integrity at completion ---

  const DECLARED = "d".repeat(64);

  async function singleSession(sessions: UploadSessionStore, presigned: PresignedUrlGenerator, sha256?: string) {
    const { createUploadSession } = await import("./create-upload-session");
    return createUploadSession(
      sessions, presigned,
      { filename: "data.bin", contentType: "application/octet-stream", size: 100, ...(sha256 && { sha256 }) },
      3600,
    );
  }

  test("a single PUT whose store reports the declared hash is verified", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const presigned = mockPresignedUrls();
    const session = await singleSession(sessions, presigned, DECLARED);

    await completeUploadSession(sessions, writes, noAssets, mockStorage({ size: 100, sha256: DECLARED }), presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs });

    expect(calls[0].asset.sha256).toBe(DECLARED);
    expect(calls[0].asset.integrity).toBe("verified");
  });

  test("a declared single PUT the store kept no hash for is recorded pending", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const presigned = mockPresignedUrls();
    const session = await singleSession(sessions, presigned, DECLARED);

    await completeUploadSession(sessions, writes, noAssets, mockStorage({ size: 100 }), presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs, blobStorage: true });

    expect(calls[0].asset.sha256).toBe(DECLARED);
    expect(calls[0].asset.integrity).toBe("pending");
  });

  test("a store hash that differs from the declared one closes the upload and writes no row", async () => {
    const sessions = mockSessions();
    const { writes } = mockWrites();
    const presigned = mockPresignedUrls();
    const st = mockStorage({ size: 100, sha256: "e".repeat(64) });
    const session = await singleSession(sessions, presigned, DECLARED);

    await expect(
      completeUploadSession(sessions, writes, noAssets, st, presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs }),
    ).rejects.toBeInstanceOf(ChecksumMismatchError);
    expect(blobRefs.cancel).toHaveBeenCalledWith(`assets/${session.uploadId}/data.bin`, session.uploadId, expect.any(Number));
    expect(st.delete).not.toHaveBeenCalled();
    expect(writes.createAsset).not.toHaveBeenCalled();
  });

  test("an undeclared single PUT records the store's hash when it has one, pending otherwise", async () => {
    const presigned = mockPresignedUrls();

    const withHash = mockWrites();
    let sessions = mockSessions();
    let session = await singleSession(sessions, presigned);
    await completeUploadSession(sessions, withHash.writes, noAssets, mockStorage({ size: 100, sha256: "f".repeat(64) }), presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs });
    expect(withHash.calls[0].asset).toMatchObject({ sha256: "f".repeat(64), integrity: "verified" });

    const without = mockWrites();
    sessions = mockSessions();
    session = await singleSession(sessions, presigned);
    await completeUploadSession(sessions, without.writes, noAssets, mockStorage({ size: 100 }), presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs, blobStorage: true });
    expect(without.calls[0].asset.sha256).toBeUndefined();
    expect(without.calls[0].asset.integrity).toBe("pending");
  });

  // --- ADR-017 §2, P1b: the verification job ---

  function mockQueue<T>() {
    const sent: T[] = [];
    return { sent, queue: { send: vi.fn(async (m: T) => { sent.push(m); }) } };
  }

  test("a verified upload gets no verification job", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const presigned = mockPresignedUrls();
    const { sent, queue } = mockQueue<VerificationMessage>();
    const session = await singleSession(sessions, presigned, DECLARED);

    await completeUploadSession(sessions, writes, noAssets, mockStorage({ size: 100, sha256: DECLARED }), presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs, blobStorage: true, verificationQueue: queue });

    expect(calls[0].verificationJob).toBeUndefined();
    expect(sent).toEqual([]);
  });

  test("a pending upload gets a verification job, written with the asset and enqueued after it", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const presigned = mockPresignedUrls();
    const { sent, queue } = mockQueue<VerificationMessage>();
    const session = await singleSession(sessions, presigned);

    await completeUploadSession(sessions, writes, noAssets, mockStorage({ size: 100 }), presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs, blobStorage: true, verificationQueue: queue, sessionId: "s1" });

    const job = calls[0].verificationJob!;
    expect(job).toMatchObject({ assetId: session.uploadId, type: "integrity-verification", status: "pending", sessionId: "s1" });
    expect(job.id).not.toBe(session.uploadId);
    expect(calls[0].asset.jobId).toBeUndefined();
    expect(sent).toEqual([{ kind: "integrity-verification", jobId: job.id, assetId: session.uploadId, objectKey: `assets/${session.uploadId}/data.bin` }]);
  });

  test("a pending archive gets both jobs, and the asset's jobId stays the extraction's", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const { st, presigned } = multipartFixture();
    const verification = mockQueue<VerificationMessage>();
    const extraction = mockQueue<ExtractionMessage>();

    const { createUploadSession } = await import("./create-upload-session");
    const session = await createUploadSession(
      sessions, presigned,
      { filename: "huge.zip", contentType: "application/zip", size: 10_000_000_000, partCount: 2, sha256: DECLARED },
      3600,
    );
    await completeUploadSession(sessions, writes, noAssets, st, presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com",
      [{ partNumber: 1, etag: '"e1"' }, { partNumber: 2, etag: '"e2"' }],
      { blobRefs, blobStorage: true, verificationQueue: verification.queue, extractionQueue: extraction.queue });

    expect(calls[0].job?.type).toBe("archive-extraction");
    expect(calls[0].verificationJob?.type).toBe("integrity-verification");
    expect(calls[0].asset.jobId).toBe(session.uploadId);
    expect(extraction.sent).toHaveLength(1);
    expect(verification.sent).toHaveLength(1);
  });

  test("a failed verification enqueue still completes the upload", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const presigned = mockPresignedUrls();
    const session = await singleSession(sessions, presigned);
    const queue = { send: vi.fn(async () => { throw new Error("queue down"); }) };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await completeUploadSession(sessions, writes, noAssets, mockStorage({ size: 100 }), presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com", undefined, { blobRefs, blobStorage: true, verificationQueue: queue });

    expect(result?.asset.integrity).toBe("pending");
    expect(calls[0].verificationJob).toBeDefined();
    err.mockRestore();
  });

  test("a declared multipart upload is recorded pending, whatever the store reports", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const { st, presigned } = multipartFixture();
    st.head = vi.fn(async () => ({ size: 1000, sha256: "0".repeat(64) }));

    const { createUploadSession } = await import("./create-upload-session");
    const session = await createUploadSession(
      sessions, presigned,
      { filename: "huge.tar", contentType: "application/x-tar", size: 10_000_000_000, partCount: 2, sha256: DECLARED },
      3600,
    );
    await completeUploadSession(sessions, writes, noAssets, st, presigned, (await sessions.find(session.uploadId))!, 3600, "https://example.com",
      [{ partNumber: 1, etag: '"e1"' }, { partNumber: 2, etag: '"e2"' }], { blobRefs, blobStorage: true });

    expect(calls[0].asset).toMatchObject({ sha256: DECLARED, integrity: "pending" });
  });
}
