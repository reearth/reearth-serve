import { isCompressiblePath } from "@reearth/compressible";
import { chunksOf, inflate } from "../archive";

const MIN_SIZE = 1024; // 1KB

export function shouldCompress(filename: string, size: number): boolean {
  if (size < MIN_SIZE) return false;
  return isCompressiblePath(filename);
}

/** Decodes no further ahead than the reader has asked for. The source ends with a reader that leaves, and with data that does not decode. */
export function decompressStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const source = stream.getReader();
  const chunks = inflate(chunksOf(source), { format: "gzip", toEnd: true });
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
        await source.cancel(reason);
        await chunks.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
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
}
