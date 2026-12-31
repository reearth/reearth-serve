import type { AssetMetadata, UploadPart, UploadSession } from "../model";
import type { FileStorage, PresignedUrlGenerator, UploadSessionStore } from "../repository";
import { GZIP_SIGNATURE_LENGTH, largestStoredSize, NotGzipError, peek, startsLikeGzip } from "../compression";
import { ChecksumMismatchError, DeclaredSizeExceededError } from "../integrity";
import { SESSION_KEPT_SECONDS } from "./create-upload-session";

type Head = NonNullable<Awaited<ReturnType<FileStorage["head"]>>>;
type Refusal = DeclaredSizeExceededError | ChecksumMismatchError | NotGzipError;

/**
 * The object a session uploaded, or null when it is not there yet.
 *
 * A multipart upload is completed first, unless an earlier attempt did that
 * and then failed on the rows: the session survives such a failure so the
 * client can retry, and an UploadId cannot be completed twice. Two attempts
 * at once race for the same reason, so the loser looks for the object again
 * before it reports the store's error.
 */
export async function uploadedObject(
  storage: FileStorage, presignedUrls: PresignedUrlGenerator | null, session: UploadSession, key: string, parts?: UploadPart[],
): Promise<Head | null> {
  const head = await storage.head(key);
  if (head || !session.s3UploadId) return head;
  if (!parts || parts.length === 0 || !presignedUrls) return null;
  // Its reservation may be swept already, and nothing would remove the object.
  if (session.expiresAt <= Date.now()) return null;
  try {
    await presignedUrls.completeMultipartUpload(key, session.s3UploadId, parts);
  } catch (e) {
    const finished = await storage.head(key);
    if (!finished) throw e;
    return finished;
  }
  return storage.head(key);
}

/**
 * What the row of an uploaded object records about its hash, and `refusal`
 * when the object may not be kept. The bytes went straight to storage, so this
 * is the first look at them: they are not what the client declared (a store
 * that checks the hash would have refused the write), there are more of them
 * than it declared, or nothing could read them under their label.
 */
export async function inspectUpload(
  storage: FileStorage, session: UploadSession, key: string, head: Head, verifiable: boolean,
): Promise<{ integrity: Pick<AssetMetadata, "sha256" | "integrity">; refusal?: Refusal }> {
  const { mismatch, ...integrity } = sessionIntegrity(session, head, verifiable);
  const refusal = (exceedsDeclaredSize(session, head) ? new DeclaredSizeExceededError() : undefined)
    ?? mismatch
    ?? (head.contentEncoding === "gzip" && !(await holdsGzip(storage, key, head.size)) ? new NotGzipError() : undefined);
  return { integrity, ...(refusal && { refusal }) };
}

/** Why an earlier completion of this session refused its bytes. */
export function earlierRefusal({ refused, sha256 }: UploadSession): Refusal | undefined {
  switch (refused) {
    case "size": return new DeclaredSizeExceededError();
    case "hash": return new ChecksumMismatchError(sha256!);
    case "gzip": return new NotGzipError();
  }
}

/** So that a client that lost this answer gets it again, whatever it has stored under the URL since. */
export async function rememberRefusal(sessions: UploadSessionStore, session: UploadSession, refusal: Refusal): Promise<void> {
  const refused = refusal instanceof DeclaredSizeExceededError ? "size" : refusal instanceof ChecksumMismatchError ? "hash" : "gzip";
  const secondsLeft = Math.ceil((session.expiresAt - Date.now()) / 1000) + SESSION_KEPT_SECONDS;
  try {
    await sessions.save({ ...session, refused }, secondsLeft);
  } catch (e) {
    // The answer stands.
    console.error("Failed to record a refused upload:", e);
  }
}

/**
 * Removes the session of an upload whose row is written. One that stays, until
 * its time to live, does not make the upload open again. The reservation is used
 * up, so whoever completes it again gets the row that is there, or nothing once
 * it is deleted, and the ledger tells others that the upload is over.
 *
 * A session from before reservations has no such record. While it stays, its
 * upload counts as open, and files that an extractor reports after the asset
 * expired are not removed.
 */
export async function dropCompletedSession(
  { sessions, afterAnswer }: { sessions: UploadSessionStore; afterAnswer?: (work: Promise<void>) => void }, id: string,
): Promise<void> {
  const removal = remove();
  if (afterAnswer) afterAnswer(removal);
  else await removal;

  async function remove(): Promise<void> {
    try {
      await sessions.delete(id);
    } catch (e) {
      console.warn(`Could not remove the session of the completed upload ${id}, left to expire:`, e);
    }
  }
}

/** The declared size of an upload labelled gzip is that of the file before compression. */
function exceedsDeclaredSize(session: UploadSession, head: { size: number; contentEncoding?: string }): boolean {
  return head.size > largestStoredSize(session.size, head.contentEncoding === "gzip");
}

/**
 * The `sha256` / `integrity` a completed presigned upload is recorded with
 * (ADR-017 §2).
 *
 * - Single PUT, and the store reports a SHA-256 for the object: that hash is
 *   the store's own, so the row is `verified`. R2 keeps one when the PUT
 *   carried `x-amz-checksum-sha256`, which the session signed into the URL.
 *   If it differs from the declared one, the upload is refused (`mismatch`).
 * - Declared, but the store reports none (multipart, or a store that did not
 *   keep the checksum): the declared hash is recorded as `pending`.
 * - Neither: `pending` with no hash.
 *
 * With blob storage off there is no job to settle a `pending` row, so such an
 * upload is recorded with neither field, as before ADR-017. The backfill finds
 * it once blob storage is on.
 *
 * A `pending` row gets an `integrity-verification` job, which hashes the
 * stored object and settles the row (core/integrity/verification.ts).
 */
function sessionIntegrity(
  session: UploadSession,
  head: { sha256?: string },
  verifiable: boolean,
): Pick<AssetMetadata, "sha256" | "integrity"> & { mismatch?: ChecksumMismatchError } {
  // A multipart object's store-side checksum, if any, is composite (a hash of
  // part hashes), never the whole-object SHA-256.
  const storeHash = session.s3UploadId ? undefined : head.sha256?.toLowerCase();
  if (storeHash) {
    if (session.sha256 && session.sha256 !== storeHash) {
      return { mismatch: new ChecksumMismatchError(session.sha256, storeHash) };
    }
    return { sha256: storeHash, integrity: "verified" };
  }
  if (!verifiable) return {};
  if (session.sha256) return { sha256: session.sha256, integrity: "pending" };
  return { integrity: "pending" };
}

async function holdsGzip(storage: FileStorage, key: string, size: number): Promise<boolean> {
  if (size < GZIP_SIGNATURE_LENGTH) return false;
  const file = await storage.get(key, { offset: 0, length: GZIP_SIGNATURE_LENGTH });
  if (!file) throw new Error("the uploaded object disappeared while it was being checked");
  const { start, body } = await peek(file.body, GZIP_SIGNATURE_LENGTH);
  await body.cancel().catch(() => {});
  return startsLikeGzip(start);
}
