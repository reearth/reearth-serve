import type { StoredFile } from "../../core/asset/model";
import type { FileStorage, PutResult } from "../../core/asset/repository";
import { bytesToHex, ChecksumMismatchError } from "../../core/asset/integrity";
import { ORIGINAL_SIZE, readOriginalSize } from "../../core/asset/original-size";

/** Each piece costs processor time whatever its size, and a body read as it arrives comes 4 KiB at a time. */
const PIECE_BYTES = 256 * 1024;

/** Workers-only, so the DOM types do not have it. `value` holds fewer than `minimum` bytes only at the end. */
type PieceReader = ReadableStreamBYOBReader & { readAtLeast(minimum: number, view: Uint8Array): Promise<ReadableStreamReadResult<Uint8Array>> };

/**
 * Reads `body` in pieces of `length` bytes, fewer only at its end and none
 * after it. Not with a pipe: one into a native stream notices a cancel only
 * when it writes, so a source that waits for its next bytes would stay open.
 */
function piecesOf(body: ReadableStream<Uint8Array>) {
  try {
    const reader = body.getReader({ mode: "byob" }) as PieceReader;
    return { reader, next: async (length: number) => (await reader.readAtLeast(length, new Uint8Array(length))).value ?? new Uint8Array(0) };
  } catch {
    // Not a byte stream, or locked. A locked body throws below.
  }
  const reader = body.getReader();
  let rest: Uint8Array = new Uint8Array(0);
  const next = async (length: number) => {
    const piece = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      if (rest.length === 0) {
        const { done, value } = await reader.read();
        if (done) break;
        rest = value;
      }
      const part = rest.subarray(0, length - filled);
      piece.set(part, filled);
      filled += part.length;
      rest = rest.subarray(part.length);
    }
    return piece.subarray(0, filled);
  };
  return { reader, next };
}

export class R2FileStorage implements FileStorage {
  constructor(private bucket: R2Bucket) {}

  /**
   * Integrity (ADR-017 §2). A declared SHA-256 is handed to R2, which hashes
   * what it receives and refuses the write on a mismatch — nothing is stored.
   * Without one, each piece is written to a `DigestStream` on its way to R2
   * and the digest is returned once the put has committed.
   */
  async put(key: string, body: ReadableStream<Uint8Array>, contentType: string, size: number, options?: { contentEncoding?: string; sha256?: string; originalSize?: number }): Promise<PutResult> {
    const { readable, writable } = new FixedLengthStream(size);
    const httpMetadata = {
      contentType,
      ...(options?.contentEncoding && { contentEncoding: options.contentEncoding }),
    };
    const customMetadata = options?.originalSize === undefined ? undefined : { [ORIGINAL_SIZE]: String(options.originalSize) };

    if (options?.sha256) {
      const expected = options.sha256.toLowerCase();
      body.pipeTo(writable).catch(() => {}); // errors propagate through readable
      try {
        await this.bucket.put(key, readable, { httpMetadata, customMetadata, sha256: expected });
      } catch (e) {
        if (isChecksumError(e)) throw new ChecksumMismatchError(expected);
        throw e;
      }
      return { sha256: expected };
    }

    // Hash in line rather than with `tee()`: a tee lets the fast branch (the
    // digest) run ahead and the slow one (R2) buffer the difference, which for
    // a 100 MB body is most of the Worker's memory. One loop keeps R2's
    // backpressure on all of it.
    // `crypto.DigestStream` is Workers-only; the project's `crypto` type is the
    // DOM one, which does not know it.
    const { DigestStream: Digest } = crypto as unknown as { DigestStream: typeof DigestStream };
    const digest = new Digest("SHA-256");
    const { reader, next } = piecesOf(body);
    const hashing = digest.getWriter();
    const storing = writable.getWriter();
    const copy = async () => {
      let left = size;
      for (;;) {
        // R2 may store the object once it has the declared bytes. So the last
        // piece asks for one byte more, and is not written when that comes.
        const piece = await next(left > PIECE_BYTES ? PIECE_BYTES : left + 1);
        if (piece.byteLength === 0) break;
        if (piece.byteLength > left) throw new Error(`body exceeds declared Content-Length ${size}`);
        await hashing.write(piece);
        await storing.write(piece);
        left -= piece.byteLength;
      }
      await hashing.close();
      await storing.close();
    };
    const stop = (reason: unknown) => {
      reader.cancel(reason).catch(() => {});
      storing.abort(reason).catch(() => {});
    };
    copy().catch(stop).finally(() => reader.releaseLock()); // errors propagate through readable
    try {
      await this.bucket.put(key, readable, { httpMetadata, customMetadata });
    } catch (e) {
      stop(e);
      throw e;
    }
    return { sha256: bytesToHex(await digest.digest) };
  }

  /**
   * Hash a body without storing it (ADR-017 §4). The length check mirrors
   * `FixedLengthStream`'s in `put`, with the wording the upload routes map to
   * 400.
   */
  async digest(body: ReadableStream<Uint8Array>, size: number): Promise<PutResult> {
    const { DigestStream: Digest } = crypto as unknown as { DigestStream: typeof DigestStream };
    const digest = new Digest("SHA-256");
    const writer = digest.getWriter();
    const reader = body.getReader();
    let read = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
      if (read > size) {
        await reader.cancel().catch(() => {});
        throw new Error(`body exceeds declared Content-Length ${size}`);
      }
      await writer.write(value);
    }
    if (read !== size) throw new Error(`body shorter than declared Content-Length ${size} (got ${read})`);
    await writer.close();
    return { sha256: bytesToHex(await digest.digest) };
  }

  async get(key: string, range?: { offset: number; length: number }): Promise<StoredFile | null> {
    const options: R2GetOptions = range
      ? { range: { offset: range.offset, length: range.length } }
      : {};

    const obj = await this.bucket.get(key, options).catch(async (e: unknown) => {
      // R2 throws for a range without a byte of the object in it. The text of
      // that error is not the same everywhere, so the size decides.
      if (!range) throw e;
      const found = await this.bucket.head(key).catch(() => { throw e; });
      if (!found || range.length === 0 || range.offset >= found.size) return found;
      throw e;
    });
    if (!obj) return null;

    const result: StoredFile = {
      body: "body" in obj ? obj.body : new Blob([]).stream(),
      size: obj.size,
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
      contentEncoding: obj.httpMetadata?.contentEncoding,
      originalSize: readOriginalSize(obj.customMetadata?.[ORIGINAL_SIZE]),
      etag: obj.httpEtag,
    };

    if (range) {
      const offset = Math.min(range.offset, obj.size);
      result.range = {
        offset,
        length: "body" in obj ? Math.min(range.length, obj.size - offset) : 0,
        totalSize: obj.size,
      };
    }

    return result;
  }

  async head(key: string): Promise<{ size: number; contentEncoding?: string; etag?: string; sha256?: string; uploadedAt?: number } | null> {
    const obj = await this.bucket.head(key);
    if (!obj) return null;
    // R2 keeps a SHA-256 only when the upload supplied one (binding `sha256`
    // option, or an S3 `x-amz-checksum-sha256` header).
    const sha256 = obj.checksums?.sha256;
    return {
      size: obj.size,
      contentEncoding: obj.httpMetadata?.contentEncoding,
      etag: obj.httpEtag,
      uploadedAt: obj.uploaded.getTime(),
      ...(sha256 && { sha256: bytesToHex(sha256) }),
    };
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key);
  }

  async deleteMany(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    // R2Bucket.delete accepts up to 1000 keys per call; chunk to be safe.
    const CHUNK = 1000;
    for (let i = 0; i < keys.length; i += CHUNK) {
      await this.bucket.delete(keys.slice(i, i + CHUNK));
    }
  }

  async list(prefix: string, options?: { limit?: number; cursor?: string }): Promise<{ keys: string[]; cursor?: string }> {
    const result = await this.bucket.list({
      prefix,
      limit: options?.limit ?? 1000,
      cursor: options?.cursor,
    });
    return {
      keys: result.objects.map((obj) => obj.key),
      cursor: result.truncated ? result.cursor : undefined,
    };
  }
}

/**
 * R2 reports a digest mismatch as a thrown error whose message names the
 * checksum ("The SHA-256 checksum you specified did not match what we
 * received", code 10037). The wording is not a stable API, so the match is
 * loose; anything else is rethrown untouched.
 */
function isChecksumError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /sha-?256|checksum|digest|10037/i.test(msg);
}
