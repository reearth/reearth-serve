/**
 * The bytes of a direct upload through the Worker (ADR-017 §2 to §4): where
 * they go, and whether they are written at all.
 *
 * Shared by the first upload (`uploadAsset`) and a new version
 * (`uploadVersion`), which differ only in the row they write afterwards.
 *
 * - A key reserved for this upload: `storage.put`. The store verifies a
 *   declared hash and writes nothing on a mismatch.
 * - The scope already holds the declared bytes: the body is still read to its
 *   end and hashed, a mismatch is still `ChecksumMismatchError`, but nothing is
 *   written. What this saves is a second copy in storage, never the transfer
 *   (ADR-017 §4).
 * - An empty body is an upload of zero bytes and nothing else. With a declared
 *   hash other than the empty-string SHA-256 it is a mismatch (422), decided
 *   before the ledger is consulted: there is no way to ask for stored bytes by
 *   hash alone.
 *
 * Runtime-agnostic (ADR-012): hashing goes through `FileStorage.digest`.
 */
import { bodyMatchingLabel } from "../asset/compression";
import type { FileStorage } from "../asset/repository";
import { ChecksumMismatchError, EMPTY_SHA256 } from "../asset/integrity";
import type { ClassicKey } from "./model";
import type { BlobRefStore } from "./repository";
import { abandonUpload, BlobUnavailableError, giveUpKeys, placeDirectUpload, placementKey, type BlobContext, type Placement } from "./usecase";

export interface DirectUploadBody {
  body: ReadableStream<Uint8Array>;
  /** Content-Length: the number of bytes `body` must deliver. */
  size: number;
  contentType: string;
  contentEncoding?: string;
  /** Declared SHA-256 of `body`, lowercase hex. */
  sha256?: string;
}

export interface StoredDirectUpload {
  /** Storage key of the bytes. */
  key: string;
  /** What the row write must check; absent when the caller keeps no ledger. */
  placement?: Placement;
  /** SHA-256 of the stored bytes. */
  sha256: string;
  /** Size of the stored bytes. */
  size: number;
}

export async function storeDirectUpload(
  storage: FileStorage,
  blob: BlobContext | undefined,
  file: DirectUploadBody,
  classic: ClassicKey,
  now = Date.now(),
): Promise<StoredDirectUpload> {
  const declared = file.sha256;
  // Before the ledger is looked at, so the answer does not depend on it either.
  const body = await bodyMatchingLabel(file.body, file.contentEncoding);

  // Zero bytes hash to the empty-string SHA-256 and to nothing else. The
  // answer does not depend on what the scope holds, so the ledger is not
  // looked at: a hash-only request is just a wrong declaration.
  if (file.size === 0 && declared && declared !== EMPTY_SHA256) {
    await body.cancel().catch(() => {});
    throw new ChecksumMismatchError(declared, EMPTY_SHA256);
  }

  const placement = blob && await placeDirectUpload(blob, declared, classic, now);

  if (blob && placement?.kind === "shared") {
    try {
      const { sha256 } = await storage.digest(body, file.size);
      if (sha256 !== placement.ref.sha256) throw new ChecksumMismatchError(placement.ref.sha256, sha256);
    } catch (e) {
      // What a refused `put` costs: a round trip to the store, then to the
      // ledger. Without them a wrong body would be refused sooner when the
      // scope holds the declared bytes, and tell so to someone who only has
      // their hash.
      await storage.head(placement.ref.key).catch(() => null);
      await giveUpKeys(blob.refs, [placement.reservation], classic.rowId);
      throw e;
    }
    return confirmShared(storage, blob.refs, placement);
  }

  // Declared or not, the store hands back the hash of what it stored, so the
  // row is `verified` either way (ADR-017 §2). A declared mismatch throws
  // here, before any row exists and with nothing stored.
  const key = placement ? placementKey(placement) : classic.key;
  const stored = await storage.put(key, body, file.contentType, file.size, {
    ...(file.contentEncoding && { contentEncoding: file.contentEncoding }),
    ...(declared && { sha256: declared }),
  }).catch(async (e: unknown) => {
    // The object may still land, and a slow upload's reservation may be swept by now.
    throw blob && placement ? await abandonUpload(blob.refs, placement, [], classic.rowId, e) : e;
  });
  return { key, ...(placement && { placement }), sha256: stored.sha256, size: file.size };
}

/**
 * The finalisation of an upload whose bytes the scope already held: a `head`
 * of the blob where a fresh upload has its `put`.
 *
 * It takes the place of the `put`'s commit, so the store is called as often in
 * both cases, and it confirms the object is there before a row is written to
 * point at it. A missing object means the ledger is wrong: the upload is
 * refused rather than recorded, and the blob is not offered again, so that
 * uploading once more stores the bytes.
 *
 * The time is not the same: a new body also waits for the store to take it.
 * Whoever may upload in a scope can thus tell whether it holds the bytes of a
 * hash, which must change before anyone may upload in a scope without reading
 * all of it (ADR-017 §4).
 */
async function confirmShared(
  storage: FileStorage,
  refs: BlobRefStore,
  placement: Extract<Placement, { kind: "shared" }>,
): Promise<StoredDirectUpload> {
  const { key, sha256 } = placement.ref;
  const head = await storage.head(key);
  if (!head) {
    await refs.stopReuse(key, Date.now());
    throw new BlobUnavailableError(key);
  }
  return { key, placement, sha256, size: head.size };
}
