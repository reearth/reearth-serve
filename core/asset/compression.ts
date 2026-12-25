import { isCompressiblePath } from "@reearth/compressible";
import { allOf, chunksOf, inflate } from "../archive";

const MIN_SIZE = 1024; // 1KB

// A client that asks for gzip compresses the whole file before it sends it.
// Above this it streams the file from disk as it is, so the object must not be
// labelled gzip.
const MAX_COMPRESSED_UPLOAD_BYTES = 1024 ** 3;

/**
 * Whether the client gzips a file it uploads with a session. A stated encoding
 * describes the bytes its declared hash names, like a direct upload's
 * `Content-Encoding`. Without one the server decides and tells the client.
 */
export function gzippedByClient({ filename, size, contentEncoding }: { filename: string; size: number; contentEncoding?: string }): boolean {
  if (contentEncoding !== undefined) return contentEncoding === "gzip";
  return size <= MAX_COMPRESSED_UPLOAD_BYTES && shouldCompress(filename, size);
}

/**
 * The most that a file of `size` bytes may take once it is stored. One that
 * does not compress grows a little under gzip, by less than a seventh with
 * zlib's least effective settings, and the header takes room.
 */
export function largestStoredSize(size: number, gzipped: boolean): number {
  return gzipped ? size + Math.ceil(size / 7) + 1024 : size;
}

export function shouldCompress(filename: string, size: number): boolean {
  if (size < MIN_SIZE) return false;
  return isCompressiblePath(filename);
}

/** Decodes no further ahead than the reader has asked for. The source ends with a reader that leaves, and with data that does not decode. */
export function decompressStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const source = chunksOf(stream);
  const chunks = inflate(allOf(source), { format: "gzip", toEnd: true });
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await chunks.next().catch((e: unknown) => {
          source.cancel(e).catch(() => {});
          throw e;
        });
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel(reason) {
        try {
          await source.cancel(reason);
        } finally {
          await chunks.return(undefined);
        }
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Waits for the first `length` bytes, or for the end of a shorter stream.
 * `body` still delivers every byte. Rejects when the stream fails before that.
 *
 * `body` is a branch of a tee because Workers moves its bytes without running
 * JavaScript for each chunk, and can still pipe it into a `FixedLengthStream`.
 */
export async function peek(
  stream: ReadableStream<Uint8Array>,
  length: number,
): Promise<{ start: Uint8Array; body: ReadableStream<Uint8Array> }> {
  const [front, body] = stream.tee();
  const reader = front.getReader();
  const start: number[] = [];
  while (start.length < length) {
    const { done, value } = await reader.read();
    if (done) break;
    start.push(...value.subarray(0, length - start.length));
  }
  // Settles only once `body` ends too, so nothing waits for it.
  reader.cancel().catch(() => {});
  return { start: Uint8Array.from(start), body };
}

/** Reads and decodes up to the first byte, while the caller can still choose its status. Null when that fails. */
export async function startDecompressing(stream: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array> | null> {
  try {
    return (await peek(decompressStream(stream), 1)).body;
  } catch (e) {
    console.error("Failed to read and decode a stored file labelled gzip:", e);
    return null;
  }
}

/** The two identification bytes and the only defined compression method (RFC 1952 §2.3.1). */
const GZIP_SIGNATURE = [0x1f, 0x8b, 0x08];
export const GZIP_SIGNATURE_LENGTH = GZIP_SIGNATURE.length;

export function startsLikeGzip(bytes: Uint8Array): boolean {
  return GZIP_SIGNATURE.every((byte, i) => bytes[i] === byte);
}

export class NotGzipError extends Error {
  constructor() {
    super("Content-Encoding is gzip, but the content is not gzip data");
  }
}

/**
 * The body to store under this `Content-Encoding`. Delivery decodes a file
 * labelled gzip, so one that is not gzip could be stored but never read.
 */
export async function bodyMatchingLabel(
  body: ReadableStream<Uint8Array>,
  contentEncoding: string | undefined,
): Promise<ReadableStream<Uint8Array>> {
  if (contentEncoding !== "gzip") return body;
  const peeked = await peek(body, GZIP_SIGNATURE_LENGTH);
  if (startsLikeGzip(peeked.start)) return peeked.body;
  await peeked.body.cancel().catch(() => {});
  throw new NotGzipError();
}

if (import.meta.vitest) {
  const { test, expect, vi } = import.meta.vitest;

  test("shouldCompress returns true for large JSON", () => {
    expect(shouldCompress("data.json", 2000)).toBe(true);
  });

  test("shouldCompress returns true for GeoJSON", () => {
    expect(shouldCompress("map.geojson", 5000)).toBe(true);
  });

  test("shouldCompress returns true for GML", () => {
    expect(shouldCompress("data.gml", 2000)).toBe(true);
  });

  test("shouldCompress returns true for CSV", () => {
    expect(shouldCompress("data.csv", 10000)).toBe(true);
  });

  test("shouldCompress returns true for MVT", () => {
    expect(shouldCompress("tile.mvt", 5000)).toBe(true);
  });

  test("shouldCompress returns true for glTF binary", () => {
    expect(shouldCompress("model.glb", 50000)).toBe(true);
  });

  test("shouldCompress returns true for 3D Tiles b3dm", () => {
    expect(shouldCompress("0.b3dm", 50000)).toBe(true);
  });

  test("shouldCompress returns true for Cesium terrain", () => {
    expect(shouldCompress("0.terrain", 50000)).toBe(true);
  });

  test("shouldCompress returns false for small file", () => {
    expect(shouldCompress("tiny.json", 100)).toBe(false);
  });

  test("shouldCompress returns false for PNG", () => {
    expect(shouldCompress("image.png", 50000)).toBe(false);
  });

  test("shouldCompress returns false for ZIP", () => {
    expect(shouldCompress("archive.zip", 50000)).toBe(false);
  });

  test("shouldCompress returns false for JPEG", () => {
    expect(shouldCompress("photo.jpg", 50000)).toBe(false);
  });

  test("decompressStream decompresses gzip data", async () => {
    const original = new TextEncoder().encode("hello ".repeat(200));

    const compressedStream = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(original); c.close(); },
    }).pipeThrough(new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);

    const decompressed = decompressStream(compressedStream);

    const reader = decompressed.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }

    const result = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }

    expect(result).toEqual(original);
  });

  const gzipped = (text: string) =>
    new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).bytes();

  test.each([
    ["a wrong header", (b: Uint8Array) => b.fill(0, 0, 2)],
    ["damaged data", (b: Uint8Array) => b.fill(0xff, 12, 40)],
    ["a wrong checksum", (b: Uint8Array) => b.fill(0, b.length - 8, b.length - 4)],
    ["a wrong size", (b: Uint8Array) => b.fill(0xff, b.length - 4)],
    ["bytes after the end", (b: Uint8Array) => Uint8Array.from([...b, 1, 2, 3])],
  ])("decompressStream fails on %s and cancels a source that is still open", async (_, spoil) => {
    const data = spoil(await gzipped(Array.from({ length: 500 }, (_, i) => i * 7919).join()));
    let canceled = false;
    const open = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(data), cancel: () => void (canceled = true) });
    await expect(new Response(decompressStream(open)).bytes()).rejects.toThrow();
    expect(canceled).toBe(true);
  });

  test.each([
    ["bytes after the end", (b: Uint8Array) => Uint8Array.from([...b, 1, 2, 3])],
    ["a wrong checksum", (b: Uint8Array) => b.fill(0, b.length - 8, b.length - 4)],
  ])("startDecompressing gives null for a small file with %s", async (_, spoil) => {
    expect(await startDecompressing(new Blob([spoil(await gzipped("small ".repeat(500))) as BlobPart]).stream())).toBeNull();
  });

  test("startDecompressing gives null for a stored gzip file that takes up far more than its data, after a part of it", async () => {
    const small = await gzipped("small ".repeat(500));
    const HEADER = 10;
    // Stored blocks of no data, put before the blocks of the file.
    const emptyBlocks = new Uint8Array(5 * 13_000).map((_, i) => (i % 5 > 2 ? 0xff : 0));
    let given = 0;
    const source = new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(small.slice(0, HEADER)),
      pull(c) {
        if (given < 16 * 1024 * 1024) {
          given += emptyBlocks.byteLength;
          return c.enqueue(emptyBlocks.slice());
        }
        c.enqueue(small.slice(HEADER));
        c.close();
      },
    });
    expect(await startDecompressing(source)).toBeNull();
    expect(given).toBeLessThan(3 * 1024 * 1024);
  });

  test("a reader that leaves ends the decoding even when the source cannot be cancelled", async () => {
    const aborted: boolean[] = [];
    const Decoder = DecompressionStream;
    vi.stubGlobal("DecompressionStream", class {
      constructor(format: CompressionFormat) {
        const { readable, writable } = new Decoder(format);
        const to = writable.getWriter();
        return { readable, writable: new WritableStream({ write: (c) => to.write(c), close: () => to.close(), abort: (e) => { aborted.push(true); return to.abort(e); } }) };
      }
    });
    try {
      const data = await gzipped(Array.from({ length: 50_000 }, (_, i) => i * 7919).join());
      const source = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(data), cancel: () => Promise.reject(new Error("storage is down")) });
      const reader = decompressStream(source).getReader();
      await reader.read();
      await expect(reader.cancel()).rejects.toThrow("storage is down");
      await vi.waitFor(() => expect(aborted).toEqual([true]));
    } finally {
      vi.unstubAllGlobals();
    }
  });
}
