import { createHash } from "node:crypto";
import type { StoredFile } from "../../core/asset/model";
import type { FileStorage, PutResult } from "../../core/asset/repository";
import { ChecksumMismatchError } from "../../core/asset/integrity";

type Entry = {
  data: Uint8Array;
  contentType: string;
  contentEncoding?: string;
  originalSize?: number;
  etag: string;
  sha256: string;
  uploadedAt: number;
};

/**
 * Map-backed `FileStorage` (ADR-012 §1).
 *
 * What the Node runtime uses when no object store is configured, and the
 * fixture that lets the e2e suite run with no cloud credentials at all.
 * Everything lives in the process heap, so it dies with the process and is only
 * appropriate for local runs and tests.
 *
 * It enforces the declared size the way R2's `FixedLengthStream` does: a body
 * that does not deliver exactly `size` bytes is a client error, and the upload
 * route turns the thrown message into a 400.
 *
 * Integrity (ADR-017 §2): Node has no store-side checksum, so the body is
 * hashed in-process. A declared SHA-256 that does not match throws
 * `ChecksumMismatchError` before anything is stored, the same contract as R2's
 * `put(key, body, { sha256 })`.
 *
 * Total bytes held are capped at `capacityBytes`, checked against the declared
 * size before any byte is read, so one large Content-Length cannot exhaust the
 * heap and cumulative uploads cannot grow it without bound.
 */
export class MemoryFileStorage implements FileStorage {
  private readonly objects = new Map<string, Entry>();
  private usedBytes = 0;

  constructor(private readonly capacityBytes = DEFAULT_CAPACITY_BYTES) {}

  async put(
    key: string,
    body: ReadableStream<Uint8Array>,
    contentType: string,
    size: number,
    options?: { contentEncoding?: string; sha256?: string; originalSize?: number },
  ): Promise<PutResult> {
    if (this.usedBytes + size > this.capacityBytes) {
      await body.cancel().catch(() => {});
      throw new Error(`upload of ${size} bytes exceeds storage capacity (${this.usedBytes}/${this.capacityBytes} bytes used)`);
    }
    // Reserve before reading so concurrent uploads cannot overcommit together.
    this.usedBytes += size;
    let data: Uint8Array;
    try {
      data = await collect(body, size);
    } catch (e) {
      this.usedBytes -= size;
      throw e;
    }
    const sha256 = createHash("sha256").update(data).digest("hex");
    if (options?.sha256 && options.sha256.toLowerCase() !== sha256) {
      this.usedBytes -= size;
      throw new ChecksumMismatchError(options.sha256.toLowerCase(), sha256);
    }
    this.release(key);
    this.objects.set(key, {
      data,
      contentType,
      contentEncoding: options?.contentEncoding,
      originalSize: options?.originalSize,
      etag: `"${md5(data)}"`,
      sha256,
      uploadedAt: Date.now(),
    });
    return { sha256 };
  }

  /** Hash a body without storing it (ADR-017 §4), with `put`'s length check. */
  async digest(body: ReadableStream<Uint8Array>, size: number): Promise<PutResult> {
    const hash = createHash("sha256");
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
      hash.update(value);
    }
    if (read !== size) throw new Error(`body shorter than declared Content-Length ${size} (got ${read})`);
    return { sha256: hash.digest("hex") };
  }

  async get(key: string, range?: { offset: number; length: number }): Promise<StoredFile | null> {
    const entry = this.objects.get(key);
    if (!entry) return null;

    if (!range) {
      return {
        body: toStream(entry.data),
        size: entry.data.byteLength,
        contentType: entry.contentType,
        contentEncoding: entry.contentEncoding,
        originalSize: entry.originalSize,
        etag: entry.etag,
      };
    }

    const offset = Math.min(range.offset, entry.data.byteLength);
    const length = Math.min(range.length, entry.data.byteLength - offset);
    return {
      body: toStream(entry.data.subarray(offset, offset + length)),
      // R2 reports the object's full size on a ranged get; `range.totalSize`
      // carries the same number and `core/file/handler.ts` reads both.
      size: entry.data.byteLength,
      contentType: entry.contentType,
      contentEncoding: entry.contentEncoding,
      originalSize: entry.originalSize,
      etag: entry.etag,
      range: { offset, length, totalSize: entry.data.byteLength },
    };
  }

  async head(key: string): Promise<{ size: number; contentEncoding?: string; etag?: string; sha256?: string; uploadedAt?: number } | null> {
    const entry = this.objects.get(key);
    if (!entry) return null;
    return { size: entry.data.byteLength, contentEncoding: entry.contentEncoding, etag: entry.etag, sha256: entry.sha256, uploadedAt: entry.uploadedAt };
  }

  /** Backdate an object's write time, so a test can age it past a grace period. For tests only. */
  setUploadedAt(key: string, uploadedAt: number): void {
    const entry = this.objects.get(key);
    if (entry) entry.uploadedAt = uploadedAt;
  }

  /** Give an object the tag of a multipart upload, which is not the MD5 of its bytes. For tests only. */
  setMultipartEtag(key: string, parts: number): void {
    const entry = this.objects.get(key);
    if (entry) entry.etag = `"${md5(entry.data)}-${parts}"`;
  }

  async delete(key: string): Promise<void> {
    this.release(key);
  }

  async deleteMany(keys: string[]): Promise<void> {
    for (const key of keys) this.release(key);
  }

  private release(key: string): void {
    const entry = this.objects.get(key);
    if (!entry) return;
    this.usedBytes -= entry.data.byteLength;
    this.objects.delete(key);
  }

  async list(prefix: string, options?: { limit?: number; cursor?: string }): Promise<{ keys: string[]; cursor?: string }> {
    const limit = options?.limit ?? 1000;
    const after = options?.cursor;
    const matching = [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort()
      .filter((key) => (after === undefined ? true : key > after));
    const page = matching.slice(0, limit);
    return {
      keys: page,
      cursor: matching.length > limit ? page[page.length - 1] : undefined,
    };
  }

  /** Number of stored objects. For assertions only. */
  get size(): number {
    return this.objects.size;
  }
}

const DEFAULT_CAPACITY_BYTES = 1024 * 1024 * 1024;

async function collect(body: ReadableStream<Uint8Array>, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let written = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (written + value.byteLength > size) {
      await reader.cancel().catch(() => {});
      throw new Error(`body exceeds declared Content-Length ${size}`);
    }
    out.set(value, written);
    written += value.byteLength;
  }
  if (written !== size) {
    throw new Error(`body shorter than declared Content-Length ${size} (got ${written})`);
  }
  return out;
}

function toStream(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
}

/**
 * R2 reports the object's MD5 as its ETag for a single-part upload, and the CLI
 * compares `md5:<etag>` against a locally computed digest to decide whether a
 * file is unchanged. Anything else here would make every sync look dirty.
 */
function md5(data: Uint8Array): string {
  return createHash("md5").update(data).digest("hex");
}
