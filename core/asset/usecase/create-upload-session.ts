import type { MultipartUploadResult, PresignedUploadResult, UploadSession } from "../model";
import type { PresignedPut, PresignedPutOptions, PresignedUrlGenerator, UploadSessionStore } from "../repository";
import { gzippedByClient, largestStoredSize } from "../compression";
import { generateId, storageKey, versionStorageKey } from "./shared";
import { storedMediaType } from "../../file/media-type";
import type { BlobRefStore } from "../../blob/repository";

// Upload window: scale with declared size so multi-GB archives uploaded over
// slow links don't have their presigned URLs (and the KV session that the
// complete call needs) expire mid-transfer. 2 MiB/s is a deliberately
// conservative floor; the cap keeps capability URLs from living for days.
// R2 itself allows presigned expiry up to 7 days.
/**
 * How long the URL of a single upload lives, and the least for one in parts.
 * It does not grow with the declared size: until it is over, the URL can bring
 * back a file that was completed and deleted. S3 and R2 take at most 5 GB in one request.
 */
export const SINGLE_UPLOAD_EXPIRY_SECONDS = 3600; // 1 hour
/** For the last bytes of a transfer that began before its link expired. */
export const LINK_GRACE_MS = 60 * 60 * 1000;
/**
 * How much longer than its URLs a session is kept: until the sweep is due to
 * take its key. `endExpiredUploads` needs the ID of a multipart upload until then.
 */
export const SESSION_KEPT_SECONDS = 25 * 3600;
/** No URL of a session outlives this. */
const MAX_UPLOAD_EXPIRY_SECONDS = 24 * 3600; // 24 hours
const ASSUMED_UPLOAD_BYTES_PER_SECOND = 2 * 1024 * 1024;

export function uploadExpirySeconds(size: number): number {
  return Math.min(
    MAX_UPLOAD_EXPIRY_SECONDS,
    Math.max(SINGLE_UPLOAD_EXPIRY_SECONDS, Math.ceil(size / ASSUMED_UPLOAD_BYTES_PER_SECOND)),
  );
}

export async function createUploadSession(
  sessions: UploadSessionStore,
  presignedUrls: PresignedUrlGenerator,
  params: {
    filename: string; contentType?: string; size: number; partCount?: number; sha256?: string;
    /**
     * The encoding the client states it will upload (ADR-017 P5). Honoured as
     * given; omitted, the server decides (`gzippedByClient`).
     */
    contentEncoding?: "gzip" | "identity";
  },
  _ttlSeconds: number,
  options?: {
    sessionId?: string | null; projectId?: string | null; skipExtraction?: boolean;
    /**
     * The upload's blob scope (`blobScope`), when it declared a hash: the
     * scope in which completion may adopt an identical blob (ADR-017 §4).
     * It never changes where the bytes are uploaded.
     */
    blobScope?: string | null;
    /** The ledger the session's key is reserved in (ADR-017 §5). Without it the session has no reservation. */
    blobRefs?: BlobRefStore;
    /** The scopes under whose quotas the session holds room until it ends (ADR-004). */
    usageScopes?: string[];
    /** The most that the session can hold under those quotas. The upload stores no more, so its URLs live no longer than that much takes. */
    room?: number | null;
    /** The asset the upload adds a version to. Omitted, completing the session creates an asset. */
    assetId?: string;
  },
): Promise<PresignedUploadResult | MultipartUploadResult> {
  const id = generateId();
  const now = Date.now();
  const inParts = (params.partCount ?? 1) > 1;
  const urlExpirySeconds = inParts ? uploadExpirySeconds(Math.min(params.size, options?.room ?? params.size)) : SINGLE_UPLOAD_EXPIRY_SECONDS;
  const contentType = storedMediaType(params.contentType);
  const compress = gzippedByClient(params);
  const sha256 = params.sha256?.toLowerCase();
  const expiresAt = now + urlExpirySeconds * 1000;

  // Every session uploads to its own classic key, declared or not, whatever
  // the scope holds (ADR-017 §4). The URL handed to the client names the key,
  // so a key chosen by what the scope holds would tell the client whether
  // those bytes are already stored. Deduplication happens after the bytes are
  // confirmed (core/blob/adoption.ts), out of the client's sight.
  return startSession(sessions, presignedUrls, {
    id, now, expiresAt, urlExpirySeconds, contentType, compress, sha256,
    key: options?.assetId ? versionStorageKey(options.assetId, id, params.filename) : storageKey(id, params.filename),
    blobScope: sha256 ? options?.blobScope ?? undefined : undefined,
    filename: params.filename, size: params.size, partCount: params.partCount,
  }, options);
}

async function startSession(
  sessions: UploadSessionStore,
  presignedUrls: PresignedUrlGenerator,
  params: {
    id: string; now: number; expiresAt: number; urlExpirySeconds: number; contentType: string;
    compress: boolean; sha256: string | undefined; key: string; blobScope: string | undefined;
    filename: string; size: number; partCount?: number;
  },
  options?: { sessionId?: string | null; projectId?: string | null; skipExtraction?: boolean; blobRefs?: BlobRefStore; usageScopes?: string[]; assetId?: string },
): Promise<PresignedUploadResult | MultipartUploadResult> {
  const { id, now, urlExpirySeconds, contentType, compress, sha256, key } = params;
  const encodingOpts = compress ? { contentEncoding: "gzip" as const } : undefined;
  const blobFields = {
    ...(params.blobScope && { blobScope: params.blobScope }),
    ...(options?.blobRefs && { reserved: true as const }),
  };
  // Recorded before any URL leaves the server, so whatever a client writes has
  // a ledger row. Called once every URL is signed: their lifetime is counted
  // from then, and the grace period of an unused reservation from its end.
  // When it fails no URL is handed out, so what the session took is given back.
  const begin = async (session: UploadSession) => {
    const { blobRefs, usageScopes = [] } = options ?? {};
    try {
      await blobRefs?.reserve({ key, rowId: id }, Date.now() + urlExpirySeconds * 1000,
        { usageScopes, bytes: largestStoredSize(params.size, compress), exact: !compress });
      try {
        await sessions.save(session, urlExpirySeconds + SESSION_KEPT_SECONDS);
      } catch (e) {
        await blobRefs?.giveUp([key], id, Date.now()).catch((error) => console.error(`Failed to give up the key of upload ${id}, left for the sweep:`, error));
        throw e;
      }
    } catch (e) {
      if (session.s3UploadId) {
        await presignedUrls.abortMultipartUpload(key, session.s3UploadId)
          .catch((error) => console.error(`Failed to abort the multipart upload of ${id}:`, error));
      }
      throw e;
    }
  };

  // Multipart upload
  if (params.partCount && params.partCount > 1) {
    const s3UploadId = await presignedUrls.createMultipartUpload(key, contentType, encodingOpts);

    const partUrls = await Promise.all(
      Array.from({ length: params.partCount }, (_, i) =>
        presignedUrls.generateUploadPartUrl(key, s3UploadId, i + 1, urlExpirySeconds)
          .then((url) => ({ partNumber: i + 1, url })),
      ),
    );

    const session: UploadSession = {
      id,
      ...(options?.assetId && { assetId: options.assetId }),
      filename: params.filename,
      contentType,
      size: params.size,
      createdAt: now,
      expiresAt: params.expiresAt,
      s3UploadId,
      partCount: params.partCount,
      ...(compress && { contentEncoding: "gzip" }),
      // The store checks parts, not the whole object, so a multipart upload's
      // declared hash is recorded `pending` at completion and confirmed by
      // the verification job (ADR-017 §2).
      ...(sha256 && { sha256 }),
      ...(options?.sessionId && { sessionId: options.sessionId }),
      ...(options?.projectId && { projectId: options.projectId }),
      ...(options?.skipExtraction && { skipExtraction: true }),
      ...blobFields,
    };

    await begin(session);

    return {
      uploadId: id,
      parts: partUrls,
      ...(compress && { contentEncoding: "gzip" }),
      expiresAt: session.expiresAt,
    };
  }

  // The URL outlives the completion. The signed hash (ADR-017 §2) and
  // `createOnly` let a store refuse a later write.
  const put = await presignedUrls.generatePutUrl(key, contentType, urlExpirySeconds, {
    ...encodingOpts,
    ...(sha256 && { sha256 }),
    createOnly: true,
  });

  const session: UploadSession = {
    id,
    ...(options?.assetId && { assetId: options.assetId }),
    filename: params.filename,
    contentType,
    size: params.size,
    createdAt: now,
    expiresAt: params.expiresAt,
    ...(compress && { contentEncoding: "gzip" }),
    ...(options?.sessionId && { sessionId: options.sessionId }),
    ...(options?.projectId && { projectId: options.projectId }),
    ...(options?.skipExtraction && { skipExtraction: true }),
    ...(sha256 && { sha256 }),
    ...blobFields,
  };

  await begin(session);

  const headers: Record<string, string> = { "Content-Type": contentType, ...put.headers };
  if (compress) headers["Content-Encoding"] = "gzip";

  return {
    uploadId: id,
    url: put.url,
    method: "PUT",
    headers,
    ...(compress && { contentEncoding: "gzip" }),
    expiresAt: session.expiresAt,
  };
}

if (import.meta.vitest) {
  const { test, expect, vi } = import.meta.vitest;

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
      generatePutUrl: vi.fn(async (key: string, _ct: string, _exp: number, opts?: PresignedPutOptions): Promise<PresignedPut> => ({
        url: `https://r2.example.com/${key}?signed=true`,
        headers: {
          ...(opts?.sha256 && { "x-amz-checksum-sha256": `b64(${opts.sha256})` }),
          ...(opts?.createOnly && { "If-None-Match": "*" }),
        },
      })),
      createMultipartUpload: vi.fn(async (_key: string, _ct: string, _opts?: { contentEncoding?: string }) => "mp-upload-id-123"),
      generateUploadPartUrl: vi.fn(async (key: string, _uid: string, part: number, _exp: number) => `https://r2.example.com/${key}?partNumber=${part}&signed=true`),
      completeMultipartUpload: vi.fn(async () => {}),
      abortMultipartUpload: vi.fn(async () => {}),
    };
  }

  test("upload session body rejects filenames that escape the asset prefix", async () => {
    const { createUploadSessionBodySchema } = await import("../../../shared/api");
    for (const filename of ["../victim/data.geojson", "a/b.txt", "a\\b.txt", "..", ".", "", "x\u0000.txt"]) {
      expect(createUploadSessionBodySchema.safeParse({ filename, size: 1 }).success, filename).toBe(false);
    }
    expect(createUploadSessionBodySchema.safeParse({ filename: "my file..v2.json", size: 1 }).success).toBe(true);
  });

  test("upload session body caps contentType at 256 characters", async () => {
    const { createUploadSessionBodySchema } = await import("../../../shared/api");
    const at = (length: number) => ({ filename: "a.txt", size: 1, contentType: "text/plain;a=" + "b".repeat(length - "text/plain;a=".length) });
    expect(createUploadSessionBodySchema.safeParse(at(256)).success).toBe(true);
    expect(createUploadSessionBodySchema.safeParse(at(257)).success).toBe(false);
  });

  test("createUploadSession returns presigned URL for single upload", async () => {
    const sessions = mockSessions();
    const presigned = mockPresignedUrls();

    const result = await createUploadSession(
      sessions, presigned,
      { filename: "big.zip", contentType: "application/zip", size: 1_000_000_000 },
      3600,
    );

    expect("url" in result).toBe(true);
    const single = result as PresignedUploadResult;
    expect(single.uploadId).toBeTypeOf("string");
    expect(single.url).toContain("signed=true");
    expect(single.method).toBe("PUT");
    expect(single.contentEncoding).toBeUndefined(); // zip is not compressible
    expect(sessions.save).toHaveBeenCalledOnce();
  });

  test("createUploadSession returns contentEncoding for compressible file", async () => {
    const sessions = mockSessions();
    const presigned = mockPresignedUrls();

    const result = await createUploadSession(
      sessions, presigned,
      { filename: "data.json", contentType: "application/json", size: 5000 },
      3600,
    );

    expect("url" in result).toBe(true);
    const single = result as PresignedUploadResult;
    expect(single.contentEncoding).toBe("gzip");
    expect(single.headers["Content-Encoding"]).toBe("gzip");
  });

  test("createUploadSession returns part URLs for multipart upload", async () => {
    const sessions = mockSessions();
    const presigned = mockPresignedUrls();

    const result = await createUploadSession(
      sessions, presigned,
      { filename: "huge.tar", contentType: "application/x-tar", size: 10_000_000_000, partCount: 3 },
      3600,
    );

    expect("parts" in result).toBe(true);
    const multi = result as MultipartUploadResult;
    expect(multi.parts).toHaveLength(3);
    expect(multi.contentEncoding).toBeUndefined(); // tar is not compressible
  });

  test("createUploadSession signs, returns and stores only the normalized Content-Type", async () => {
    const cases: Array<[string | undefined, string]> = [
      ["text/plain;x=,text/html", "application/octet-stream"],
      ["text/plain\r\nX-Injected: 1", "application/octet-stream"],
      ["text/plain\0text/html", "application/octet-stream"],
      ["", "application/octet-stream"],
      [undefined, "application/octet-stream"],
      ["TEXT/PLAIN; Charset=UTF-8; x=y", "text/plain; charset=utf-8"],
    ];
    for (const [contentType, stored] of cases) {
      const sessions = mockSessions();
      const presigned = mockPresignedUrls();
      const single = await createUploadSession(
        sessions, presigned, { filename: "a.bin", contentType, size: 10 }, 3600,
      ) as PresignedUploadResult;
      expect(presigned.generatePutUrl, JSON.stringify(contentType)).toHaveBeenCalledWith(expect.any(String), stored, expect.any(Number), { createOnly: true });
      expect(single.headers["Content-Type"], JSON.stringify(contentType)).toBe(stored);
      expect((await sessions.find(single.uploadId))?.contentType, JSON.stringify(contentType)).toBe(stored);

      const multi = await createUploadSession(
        sessions, presigned, { filename: "a.bin", contentType, size: 10, partCount: 2 }, 3600,
      ) as MultipartUploadResult;
      expect(presigned.createMultipartUpload, JSON.stringify(contentType)).toHaveBeenLastCalledWith(expect.any(String), stored, undefined);
      expect((await sessions.find(multi.uploadId))?.contentType, JSON.stringify(contentType)).toBe(stored);
    }
  });

  test("createUploadSession multipart with compressible file", async () => {
    const sessions = mockSessions();
    const presigned = mockPresignedUrls();

    const result = await createUploadSession(
      sessions, presigned,
      { filename: "big.geojson", contentType: "application/geo+json", size: 500_000_000, partCount: 3 },
      3600,
    );

    expect("parts" in result).toBe(true);
    const multi = result as MultipartUploadResult;
    expect(multi.contentEncoding).toBe("gzip");
    expect(presigned.createMultipartUpload).toHaveBeenCalledWith(
      expect.any(String), "application/geo+json", { contentEncoding: "gzip" },
    );
  });

  test("createUploadSession signs a declared sha256 into a single PUT and tells the client the header", async () => {
    const sessions = mockSessions();
    const presigned = mockPresignedUrls();
    const declared = "AB".repeat(32);

    const result = await createUploadSession(
      sessions, presigned,
      { filename: "big.zip", contentType: "application/zip", size: 1000, sha256: declared },
      3600,
    ) as PresignedUploadResult;

    expect(vi.mocked(presigned.generatePutUrl).mock.calls[0][3]).toEqual({ sha256: declared.toLowerCase(), createOnly: true });
    // Without either of them the store refuses the signature.
    expect(result.headers).toMatchObject({ "x-amz-checksum-sha256": `b64(${declared.toLowerCase()})`, "If-None-Match": "*" });
    const saved = vi.mocked(sessions.save).mock.calls[0][0];
    expect(saved.sha256).toBe(declared.toLowerCase());
  });

  test("createUploadSession records a declared sha256 on a multipart session", async () => {
    const sessions = mockSessions();
    const presigned = mockPresignedUrls();

    await createUploadSession(
      sessions, presigned,
      { filename: "huge.tar", contentType: "application/x-tar", size: 10_000_000_000, partCount: 3, sha256: "c".repeat(64) },
      3600,
    );

    expect(vi.mocked(sessions.save).mock.calls[0][0].sha256).toBe("c".repeat(64));
  });

  test("a stated encoding overrides the server's decision, both ways", async () => {
    const presigned = mockPresignedUrls();
    // A compressible name the server would gzip, stated identity.
    const plain = await createUploadSession(
      mockSessions(), presigned,
      { filename: "big.geojson", contentType: "application/geo+json", size: 5000, contentEncoding: "identity" },
      3600,
    ) as PresignedUploadResult;
    expect(plain.contentEncoding).toBeUndefined();
    expect(plain.headers["Content-Encoding"]).toBeUndefined();
    expect(vi.mocked(presigned.generatePutUrl).mock.calls[0][3]).toEqual({ createOnly: true });

    // A name the server would not gzip, stated gzip.
    const sessions = mockSessions();
    const gz = await createUploadSession(
      sessions, presigned,
      { filename: "photo.png", contentType: "image/png", size: 5000, partCount: 2, contentEncoding: "gzip" },
      3600,
    ) as MultipartUploadResult;
    expect(gz.contentEncoding).toBe("gzip");
    expect(presigned.createMultipartUpload).toHaveBeenCalledWith(expect.any(String), "image/png", { contentEncoding: "gzip" });
    expect(vi.mocked(sessions.save).mock.calls[0][0].contentEncoding).toBe("gzip");
  });

  test("a declared session uploads to its own classic key and only records the scope for adoption", async () => {
    // Whatever the scope holds, the URL names `assets/{id}/{filename}`: the
    // key never depends on the ledger, so it cannot tell the client anything.
    for (const partCount of [undefined, 3]) {
      const sessions = mockSessions();
      const presigned = mockPresignedUrls();
      const result = await createUploadSession(
        sessions, presigned,
        { filename: "data.json", contentType: "application/json", size: 5000, partCount, sha256: "d".repeat(64), contentEncoding: "gzip" },
        3600, { blobScope: "ws1" },
      );
      const urls = "url" in result ? [result.url] : result.parts.map((p) => p.url);
      expect(urls.length).toBe(partCount ?? 1);
      for (const url of urls) expect(url).toContain(`/assets/${result.uploadId}/data.json`);
      const saved = vi.mocked(sessions.save).mock.calls[0][0];
      expect(saved).toMatchObject({ sha256: "d".repeat(64), blobScope: "ws1" });
      expect(saved).not.toHaveProperty("blobKey");
    }
  });

  test("an undeclared session records no scope", async () => {
    const sessions = mockSessions();
    await createUploadSession(sessions, mockPresignedUrls(), { filename: "a.bin", contentType: "", size: 10 }, 3600, { blobScope: "ws1" });
    expect(vi.mocked(sessions.save).mock.calls[0][0]).not.toHaveProperty("blobScope");
  });

  test("upload session body accepts only gzip or identity as contentEncoding", async () => {
    const { createUploadSessionBodySchema } = await import("../../../shared/api");
    for (const contentEncoding of ["gzip", "identity"]) {
      expect(createUploadSessionBodySchema.safeParse({ filename: "a", size: 1, contentEncoding }).success).toBe(true);
    }
    for (const contentEncoding of ["br", "deflate", "GZIP", ""]) {
      expect(createUploadSessionBodySchema.safeParse({ filename: "a", size: 1, contentEncoding }).success, contentEncoding).toBe(false);
    }
  });

  test("upload session body accepts only a hex sha256", async () => {
    const { createUploadSessionBodySchema } = await import("../../../shared/api");
    expect(createUploadSessionBodySchema.safeParse({ filename: "a", size: 1, sha256: "A".repeat(64) }).success).toBe(true);
    expect(createUploadSessionBodySchema.safeParse({ filename: "a", size: 1, sha256: "g".repeat(64) }).success).toBe(false);
    expect(createUploadSessionBodySchema.safeParse({ filename: "a", size: 1, sha256: "a".repeat(63) }).success).toBe(false);
  });
}
