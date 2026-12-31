import type { StoredFile } from "../../core/asset/model";
import type { FileStorage, PutResult } from "../../core/asset/repository";
import { bytesToHex, ChecksumMismatchError } from "../../core/asset/integrity";
import { ORIGINAL_SIZE, readOriginalSize } from "../../core/asset/original-size";

/** Each piece costs processor time whatever its size, and a body read as it arrives comes 4 KiB at a time. */
const PIECE_BYTES = 256 * 1024;

/** Workers-only: `value` holds `minimum` bytes, or fewer at the end of the stream. The project's stream types are the DOM ones. */
type PieceReader = ReadableStreamBYOBReader & { readAtLeast(minimum: number, view: Uint8Array): Promise<ReadableStreamReadResult<Uint8Array>> };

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
    // a 100 MB body is most of the Worker's memory. One pipe keeps R2's
    // backpressure on all of it.
    // `crypto.DigestStream` is Workers-only; the project's `crypto` type is the
    // DOM one, which does not know it.
    const { DigestStream: Digest } = crypto as unknown as { DigestStream: typeof DigestStream };
    const digest = new Digest("SHA-256");
    const digestWriter = digest.getWriter();
    // Only a byte stream can be read in pieces of a chosen size, and not every
    // body is one.
    const reader = body.pipeThrough(new IdentityTransformStream()).getReader({ mode: "byob" }) as PieceReader;
    let left = size;
    const hashing = new ReadableStream<Uint8Array>({
      async pull(controller) {
        // R2 may store the object once it has the declared bytes, so the last
        // piece asks for one more and is held back when it comes. Each piece has
        // its own buffer, which nothing fills again while R2 reads it.
        const length = left > PIECE_BYTES ? PIECE_BYTES : left + 1;
        const { done, value } = await reader.readAtLeast(length, new Uint8Array(length));
        if (done) {
          await digestWriter.close();
          controller.close();
          return;
        }
        if (value.byteLength > left) {
          await reader.cancel().catch(() => {});
          throw new Error(`body exceeds declared Content-Length ${size}`);
        }
        left -= value.byteLength;
        await digestWriter.write(value);
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    }, { highWaterMark: 0 });
    hashing.pipeTo(writable).catch(() => {}); // errors propagate through readable
    await this.bucket.put(key, readable, { httpMetadata, customMetadata });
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

    const obj = await this.bucket.get(key, options).catch((e: unknown) => {
      if (range && isRangeError(e)) return this.bucket.head(key);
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

/**
 * R2 throws for a range that starts at or past the end of the object, and its
 * binding ends the message with the code in parentheses:
 * https://developers.cloudflare.com/r2/api/error-codes/
 */
function isRangeError(e: unknown): boolean {
  return e instanceof Error && e.message.endsWith("(10039)");
}
