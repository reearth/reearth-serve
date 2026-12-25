import { workerData } from "node:worker_threads";
import type { ImageTask } from "./generator";

const PAGE_BYTES = 65_536;
const MEMORY_SECTION = 5;
const HEADER_BYTES = 8;
/** For the encoded file, and for tables of the codec. */
const FIXED_BYTES = 64 * 1024 * 1024;
/** Measured: the hungriest decoder holds an image about five times, at 4 bytes per pixel. */
const BYTES_PER_PIXEL = 24;

/**
 * Compiles a codec whose memory cannot grow past what the largest image that is let through takes.
 *
 * The limits of a worker thread cover its JavaScript heap and not WebAssembly
 * memory, so the limit is written into the module itself.
 */
export function compileCodec(wasm: Uint8Array): WebAssembly.Module {
  const { source, maxPixels } = workerData as ImageTask;
  const bytes = FIXED_BYTES + source.byteLength + maxPixels * BYTES_PER_PIXEL;
  return new WebAssembly.Module(withMemoryLimit(wasm, Math.ceil(bytes / PAGE_BYTES)));
}

export function withMemoryLimit(wasm: Uint8Array, maxPages: number): Uint8Array<ArrayBuffer> {
  for (let at = HEADER_BYTES; at < wasm.length; ) {
    const size = readUint(wasm, at + 1);
    const end = size.end + size.value;
    if (wasm[at] === MEMORY_SECTION) {
      const count = readUint(wasm, size.end);
      const flags = wasm[count.end];
      const min = readUint(wasm, count.end + 1);
      if (count.value !== 1 || flags > 1) throw new Error("the codec declares its memory in an unknown way");
      const max = flags === 1 ? Math.min(readUint(wasm, min.end).value, maxPages) : maxPages;
      const body = [1, 1, ...uint(min.value), ...uint(max)];
      return Uint8Array.from([...wasm.subarray(0, at), MEMORY_SECTION, ...uint(body.length), ...body, ...wasm.subarray(end)]);
    }
    at = end;
  }
  throw new Error("the codec does not declare its memory");
}

/** Unsigned LEB128, the integers of the WebAssembly binary format. */
function readUint(bytes: Uint8Array, at: number): { value: number; end: number } {
  let value = 0;
  for (let shift = 0; ; shift += 7) {
    const byte = bytes[at++];
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return { value, end: at };
  }
}

function uint(value: number): number[] {
  return value < 0x80 ? [value] : [(value % 0x80) | 0x80, ...uint(Math.floor(value / 0x80))];
}
