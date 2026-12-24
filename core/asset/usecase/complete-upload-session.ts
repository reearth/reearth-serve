import type { AssetMetadata, AssetUploadResult, UploadPart, UploadSession } from "../model";
import { detectArchiveFormat } from "../model";
import { ProjectGone, type AtomicWrites, type FileStorage, type MetadataStore, type PresignedUrlGenerator, type UploadSessionStore } from "../repository";
import type { Job } from "../../job/model";
import { assetRoot, dropUnwrittenBytes, storageKey } from "./shared";
import { finaliseArchive, writtenKeys } from "./finalise-archive";
import type { ArchiveCache } from "../../archive";
import { siteUrlFor } from "../../site/url";
import { enqueueThumbnail } from "../../thumbnail/queue";
import type { ThumbnailMessage } from "../../thumbnail/queue";
import type { JobQueue } from "../../queue/port";
import type { ExtractionMessage } from "../../extraction/handler";
import { failureClassOf } from "../../job/failure-class";
import { storedMediaType } from "../../file/media-type";
import { GZIP_SIGNATURE_LENGTH, NotGzipError, peek, startsLikeGzip } from "../compression";

export async function completeUploadSession(
  sessions: UploadSessionStore,
  writes: AtomicWrites,
  metadata: MetadataStore,
  storage: FileStorage,
  presignedUrls: PresignedUrlGenerator | null,
  id: string,
  ttlSeconds: number,
  baseUrl: string,
  parts?: UploadPart[],
  options?: { sessionId?: string | null; projectId?: string | null; extractionQueue?: JobQueue<ExtractionMessage> | null; thumbnailQueue?: JobQueue<ThumbnailMessage> | null; skipExtraction?: boolean; usageScopes?: string[]; siteHostSuffix?: string; archives?: ArchiveCache },
): Promise<AssetUploadResult | null> {
  const session = await sessions.find(id);
  if (!session) return null;

  // Verify session ownership
  if (session.sessionId && options?.sessionId && session.sessionId !== options.sessionId) return null;

  const key = storageKey(id, session.filename);
  const url = `${baseUrl}/files/${id}/${encodeURIComponent(session.filename)}`;
  const archiveFormat = detectArchiveFormat(session.filename);
  const siteUrl = siteUrlFor({ assetId: id, baseUrl, siteHostSuffix: options?.siteHostSuffix, archive: Boolean(archiveFormat) });

  // The session outlives a completed call when its KV delete has not
  // propagated yet, or when the row write committed but reported an error.
  // Writing again would count usage twice and reset the asset and its job.
  const existing = await metadata.find(id);
  if (existing) {
    await sessions.delete(id);
    return { asset: existing, url, ...(siteUrl && { siteUrl }) };
  }

  // Complete the multipart upload unless a previous attempt already did and
  // then failed on the metadata write: the session survives that failure so
  // the client can retry, and the completed UploadId cannot be completed twice.
  let head = await storage.head(key);
  if (!head && session.s3UploadId) {
    if (!parts || parts.length === 0) return null;
    if (!presignedUrls) return null;
    await presignedUrls.completeMultipartUpload(key, session.s3UploadId, parts);
    head = await storage.head(key);
  }
  if (!head) return null;

  // The bytes went straight to storage, so this is the first look at them.
  // Nothing can read a mislabelled object, and a multipart upload cannot be
  // completed twice, so the client starts over with a new session.
  if (head.contentEncoding === "gzip" && !(await holdsGzip(storage, key, head.size))) {
    await sessions.delete(id);
    // The upload URL still works, so another call may have stored and completed better bytes meanwhile.
    const replaced = (await storage.head(key))?.etag !== head.etag || (await metadata.find(id));
    if (!replaced) await storage.delete(key);
    throw new NotGzipError();
  }

  const finalised = await finaliseArchive(
    { storage, archives: options?.archives },
    { root: assetRoot(id), filename: session.filename, size: head.size, archiveFormat },
  );
  const now = Date.now();

  // projectId is bound at createUploadSession time (after membership check)
  // and re-verified by the handler before we get here; use the session's copy
  // so client headers can't retarget an anon session to a different project.
  const projectId = session.projectId ?? options?.projectId ?? null;

  const asset: AssetMetadata = {
    id,
    filename: session.filename,
    contentType: storedMediaType(session.contentType),
    size: head.size,
    createdAt: session.createdAt,
    expiresAt: projectId ? 0 : now + ttlSeconds * 1000,
    ...(head.contentEncoding && { contentEncoding: head.contentEncoding }),
    ...(head.contentEncoding && session.size && { originalSize: session.size }),
    ...(archiveFormat && {
      type: "archive" as const,
      ...(!session.skipExtraction && { status: "pending" as const }),
      archiveFormat,
    }),
    ...(options?.sessionId && { sessionId: options.sessionId }),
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
      ...(options?.sessionId && { sessionId: options.sessionId }),
      ...(projectId && { projectId }),
    };
    asset.jobId = id;
  }

  // Job row, asset row and storage-usage counters in one atomic write (ADR-012 §3).
  // On failure the uploaded object and the session are both kept, so the
  // client's retry of `complete` succeeds without re-uploading. Deleting the
  // object here would destroy the only copy of a multi-GB upload, and would
  // leave rows pointing at nothing when the batch committed but reported an error.
  // ponytail: an upload whose client never retries leaves an object with no
  // row; sweep keys with no asset row from cron if that ever shows up in R2 usage.
  // Once the project is gone no retry can succeed, so then both are deleted.
  try {
    await writes.createAsset({ asset, job, usageScopes: options?.usageScopes });
  } catch (e) {
    if (!(e instanceof ProjectGone)) throw e;
    await dropUnwrittenBytes(storage, [key, ...writtenKeys(finalised)], e);
    await sessions.delete(id);
    return null;
  }

  // Enqueue only after the rows are committed: the consumer reads them.
  if (job && archiveFormat && options?.extractionQueue) {
    try {
      await options.extractionQueue.send({
        jobId: id,
        assetId: id,
        archiveKey: key,
        archiveFilename: session.filename,
        archiveFormat,
      });
    } catch (e) {
      console.error("Failed to enqueue extraction:", e);
    }
  }

  await enqueueThumbnail(options?.thumbnailQueue ?? null, {
    assetId: id,
    sourceKey: key,
    contentType: asset.contentType,
    size: asset.size,
  });
  await sessions.delete(id);

  return { asset, url, ...(siteUrl && { siteUrl }) };
}

async function holdsGzip(storage: FileStorage, key: string, size: number): Promise<boolean> {
  if (size < GZIP_SIGNATURE_LENGTH) return false;
  const file = await storage.get(key, { offset: 0, length: GZIP_SIGNATURE_LENGTH });
  if (!file) throw new Error("the uploaded object disappeared while it was being checked");
  const { start, body } = await peek(file.body, GZIP_SIGNATURE_LENGTH);
  await body.cancel().catch(() => {});
  return startsLikeGzip(start);
}

if (import.meta.vitest) {
  const { test, expect, vi } = import.meta.vitest;

  type CreateAssetInput = Parameters<AtomicWrites["createAsset"]>[0];

  function mockWrites() {
    const calls: CreateAssetInput[] = [];
    const writes: AtomicWrites = {
      createAsset: vi.fn(async (input: CreateAssetInput) => { calls.push(input); return { generation: null }; }),
      createVersion: vi.fn(async () => { throw new Error("not used"); }),
      saveJob: vi.fn(async () => { throw new Error("not used"); }),
      deleteAsset: vi.fn(async () => { throw new Error("not used"); }),
    };
    return { writes, calls };
  }

  const noAssets: MetadataStore = {
    save: vi.fn(), find: vi.fn(async () => null), update: vi.fn(), updateExtraction: vi.fn(), delete: vi.fn(), list: vi.fn(),
    findProtection: vi.fn(async () => null), setProtection: vi.fn(), setAccessIfStill: vi.fn(async () => false),
  };

  function mockStorage(headResult: { size: number; contentEncoding?: string } | null = null): FileStorage {
    return {
      put: vi.fn(async () => {}),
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
      generatePutUrl: vi.fn(async (key: string, _ct: string, _exp: number) => `https://r2.example.com/${key}?signed=true`),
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

    const result = await completeUploadSession(sessions, writes, noAssets, st, presigned, session.uploadId, 3600, "https://example.com");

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

    const result = await completeUploadSession(sessions, writes, noAssets, st, presigned, session.uploadId, 3600, "https://example.com", parts);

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

    const result = await completeUploadSession(sessions, writes, noAssets, st, presigned, session.uploadId, 3600, "https://example.com");
    expect(result).toBeNull();
  });

  test("completeUploadSession returns null if session not found", async () => {
    const sessions = mockSessions();
    const { writes, calls } = mockWrites();
    const st = mockStorage();

    const result = await completeUploadSession(sessions, writes, noAssets, st, null, "nonexistent", 3600, "https://example.com");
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

    const result = await completeUploadSession(sessions, writes, noAssets, st, presigned, session.uploadId, 3600, "https://example.com");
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
      completeUploadSession(sessions, writes, noAssets, st, presigned, session.uploadId, 3600, "https://example.com", parts),
    ).rejects.toThrow("D1 timeout");
    expect(st.delete).not.toHaveBeenCalled();

    const retry = await completeUploadSession(sessions, writes, noAssets, st, presigned, session.uploadId, 3600, "https://example.com", parts);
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

    const result = await completeUploadSession(sessions, writes, metadata, st, presigned, session.uploadId, 3600, "https://example.com");
    expect(result?.asset).toBe(existing);
    expect(writes.createAsset).not.toHaveBeenCalled();
    expect(sessions.delete).toHaveBeenCalledOnce();
  });
}
