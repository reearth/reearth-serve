import { isCompressiblePath } from "@reearth/compressible";

const MIN_SIZE = 1024; // 1KB

export function shouldCompress(filename: string, size: number): boolean {
  if (size < MIN_SIZE) return false;
  return isCompressiblePath(filename);
}

export function decompressStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return stream.pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);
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
  const { test, expect } = import.meta.vitest;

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
}
