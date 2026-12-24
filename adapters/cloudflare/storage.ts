import type { StoredFile } from "../../core/asset/model";
import type { FileStorage } from "../../core/asset/repository";
import { ORIGINAL_SIZE, readOriginalSize } from "../original-size";

export class R2FileStorage implements FileStorage {
  constructor(private bucket: R2Bucket) {}

  async put(key: string, body: ReadableStream<Uint8Array>, contentType: string, size: number, options?: { contentEncoding?: string; originalSize?: number }): Promise<void> {
    const { readable, writable } = new FixedLengthStream(size);
    body.pipeTo(writable).catch(() => {}); // errors propagate through readable
    await this.bucket.put(key, readable, {
      httpMetadata: {
        contentType,
        ...(options?.contentEncoding && { contentEncoding: options.contentEncoding }),
      },
      ...(options?.originalSize !== undefined && { customMetadata: { [ORIGINAL_SIZE]: String(options.originalSize) } }),
    });
  }

  async get(key: string, range?: { offset: number; length: number }): Promise<StoredFile | null> {
    const options: R2GetOptions = range
      ? { range: { offset: range.offset, length: range.length } }
      : {};

    const obj = await this.bucket.get(key, options);
    if (!obj) return null;

    const result: StoredFile = {
      body: obj.body,
      size: obj.size,
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
      contentEncoding: obj.httpMetadata?.contentEncoding,
      originalSize: readOriginalSize(obj.customMetadata?.[ORIGINAL_SIZE]),
      etag: obj.httpEtag,
    };

    if (range) {
      result.range = {
        offset: range.offset,
        length: range.length,
        totalSize: obj.size,
      };
    }

    return result;
  }

  async head(key: string): Promise<{ size: number; contentEncoding?: string; etag?: string } | null> {
    const obj = await this.bucket.head(key);
    if (!obj) return null;
    return { size: obj.size, contentEncoding: obj.httpMetadata?.contentEncoding, etag: obj.httpEtag };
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
