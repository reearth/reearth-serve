import { chunksOf } from "./chunks";

export const GZIP_HEADER_BYTES = 10;
export const GZIP_TRAILER_BYTES = 8;

const OS_UNKNOWN = 0xff;

/** Browsers stop at the first gzip member without an error (ADR-018 Measurement 1), so a body must never hold two. */
export function gzipMember(rawDeflate: ReadableStream<Uint8Array>, crc32: number, size: number): ReadableStream<Uint8Array> {
  const header = new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, OS_UNKNOWN]);
  const trailer = new Uint8Array(GZIP_TRAILER_BYTES);
  const view = new DataView(trailer.buffer);
  view.setUint32(0, crc32 >>> 0, true);
  view.setUint32(4, size % 0x1_0000_0000, true);
  const raw = chunksOf(rawDeflate);
  return new ReadableStream<Uint8Array>(
    {
      start: (controller) => controller.enqueue(header),
      async pull(controller) {
        const chunk = await raw.next();
        if (chunk) return controller.enqueue(chunk);
        controller.enqueue(trailer);
        controller.close();
      },
      cancel: (reason) => raw.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}
