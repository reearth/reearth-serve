import { inflate } from "./inflate";
import type { Segment } from "./index-v2";
import { ObjectBytes, type StoredObject } from "./object-bytes";
import { resumePoint } from "./resume";
import type { TableEntry } from "./table";
import { gzipMember, GZIP_HEADER_BYTES, GZIP_TRAILER_BYTES } from "./transmux";
import { crc32 } from "./zip/directory";

export interface Span {
  offset: number;
  length: number;
}

export type ContentRead =
  /**
   * `gzipBytes` is set when the body is the whole entry as one gzip member of
   * that many bytes, `partOfGzip` when it is a decoded part of such an entry.
   */
  | { ok: true; body: ReadableStream<Uint8Array>; gzipBytes?: number; partOfGzip?: boolean }
  | { ok: false; reason: "missing" | "changed" };

/** How the data of an archive's entries is read. */
export interface EntryContent {
  /** `span` is null for the whole entry, which is never empty. */
  open(entry: TableEntry, span: Span | null): Promise<ContentRead>;
  /** Whether the whole entry, which is not empty, is sent as gzip. */
  sentAsGzip(entry: TableEntry): Promise<boolean>;
}

/** Small enough that a client that leaves stops the decoder soon. */
const PIECE = 64 * 1024;
const WINDOW = 32 * 1024;
const NO_BYTES = new Uint8Array(0);
const FINAL_BLOCK = Uint8Array.of(3, 0);

/** A tar as it is: an entry's data is a range of it. */
export function tarContent(tar: StoredObject): EntryContent {
  return {
    sentAsGzip: async () => false,
    async open(entry, span) {
      const { start, length } = logicalRange(entry, span);
      const opened = await ObjectBytes.open(tar, start, start + length);
      if (!opened.ok) return opened;
      const chunks = piecesOf(opened.bytes, Infinity);
      // Without an etag nothing else shows that the original was replaced.
      const whole = !span && !tar.etag;
      return { ok: true, body: bodyOf(whole ? verified(chunks, entry.size, entry.crc32) : chunks, opened.bytes) };
    },
  };
}

/** A tar.gz without an index, decoded from its start for every read. */
export function gunzippedContent(gzip: StoredObject): EntryContent {
  return {
    sentAsGzip: async () => false,
    async open(entry, span) {
      const { start, length } = logicalRange(entry, span);
      const opened = await ObjectBytes.open(gzip, 0, gzip.size);
      if (!opened.ok) return opened;
      const data = cut(inflate(piecesOf(opened.bytes, PIECE), { format: "gzip", toEnd: true }), start, length);
      return { ok: true, body: bodyOf(span ? data : verified(data, entry.size, entry.crc32), opened.bytes) };
    },
  };
}

export interface SegmentLookup {
  /** The segment that holds this byte of the logical stream. */
  at(logical: number): Promise<{ segment: Segment; index: number }>;
  from(index: number): AsyncGenerator<Segment>;
  window(segment: Segment): Promise<Uint8Array>;
}

/** The segments of a tar.gz or a pack: only those a read needs are decoded. */
export function segmentContent(data: StoredObject, segments: SegmentLookup, packed: boolean): EntryContent {
  const madeOfSegments = async ({ localHeaderOffset: start, size }: TableEntry): Promise<boolean> => {
    const { segment: first } = await segments.at(start);
    const { segment: last } = await segments.at(start + size - 1);
    return first.logical === start && last.logical + last.length === start + size;
  };
  const sentAsGzip = async (entry: TableEntry) => packed && (await madeOfSegments(entry));
  return {
    sentAsGzip,
    async open(entry, span) {
      const { start, length } = logicalRange(entry, span);
      const { segment: first, index } = await segments.at(start);
      const { segment: last } = await segments.at(start + length - 1);
      const dataEnd = last.data.offset + last.data.length;
      const gzipWhenWhole = await sentAsGzip(entry);
      const window = await segments.window(first);
      const opened = await ObjectBytes.open(data, first.data.offset, dataEnd);
      if (!opened.ok) return opened;
      const { bytes } = opened;

      if (gzipWhenWhole && !span) {
        const raw = dataEnd - first.data.offset + FINAL_BLOCK.byteLength;
        const body = gzipMember(bodyOf(piecesOf(bytes, Infinity, FINAL_BLOCK), bytes), entry.crc32, entry.size);
        return { ok: true, body, gzipBytes: GZIP_HEADER_BYTES + raw + GZIP_TRAILER_BYTES };
      }
      const decoded = cut(decodeSegments(bytes, segments.from(index), window, packed), start - first.logical, length);
      return { ok: true, body: bodyOf(span ? decoded : verified(decoded, entry.size, entry.crc32), bytes), partOfGzip: gzipWhenWhole };
    },
  };
}

function logicalRange(entry: TableEntry, span: Span | null): { start: number; length: number } {
  return span ? { start: entry.localHeaderOffset + span.offset, length: span.length } : { start: entry.localHeaderOffset, length: entry.size };
}

async function* piecesOf(bytes: ObjectBytes, max: number, after = NO_BYTES): AsyncGenerator<Uint8Array> {
  for (let piece = await bytes.next(max); piece; piece = await bytes.next(max)) yield piece;
  if (after.byteLength > 0) yield after;
}

async function* decodeSegments(bytes: ObjectBytes, segments: AsyncGenerator<Segment>, firstWindow: Uint8Array, packed: boolean): AsyncGenerator<Uint8Array> {
  const recent = createRecent(firstWindow);
  for await (const segment of segments) {
    const window = segment.window ? recent.last(segment.window.length) : NO_BYTES;
    if (segment.window && crc32(window) !== segment.window.crc32) throw new Error(`the segment at ${segment.logical} does not continue the one before it`);
    const toEnd = packed || segment.endsMember;
    const decoded = drop(inflate(segmentInput(bytes, segment, window, packed), { format: "deflate-raw", toEnd }), window.byteLength);
    for await (const chunk of verified(decoded, segment.length, segment.crc32, toEnd)) {
      if (!packed) recent.push(chunk);
      yield chunk;
    }
  }
}

async function* segmentInput(bytes: ObjectBytes, { data, bit }: Segment, window: Uint8Array, packed: boolean): AsyncGenerator<Uint8Array> {
  await bytes.seek(data.offset);
  let left = data.length;
  let shared = 0;
  if (bit > 0) {
    shared = (await bytes.next(1))![0];
    left--;
  }
  if (bit > 0 || window.byteLength > 0) yield resumePoint(window, bit, shared);
  while (left > 0) {
    const piece = await bytes.next(Math.min(left, PIECE));
    if (!piece) throw new Error("a segment runs past its data");
    left -= piece.byteLength;
    yield piece;
  }
  if (packed) yield FINAL_BLOCK;
}

/** The end of what was decoded, which the next segment of a member may refer back to. */
function createRecent(start: Uint8Array) {
  let held = [start];
  let total = start.byteLength;
  return {
    push(chunk: Uint8Array): void {
      held.push(chunk.slice(-WINDOW));
      total += held[held.length - 1].byteLength;
      while (total - held[0].byteLength >= WINDOW) total -= held.shift()!.byteLength;
    },
    last(length: number): Uint8Array {
      const all = new Uint8Array(total);
      let at = 0;
      for (const part of held) {
        all.set(part, at);
        at += part.byteLength;
      }
      held = [all];
      return all.subarray(Math.max(0, total - length));
    },
  };
}

async function* drop(chunks: AsyncGenerator<Uint8Array>, count: number): AsyncGenerator<Uint8Array> {
  for await (const chunk of chunks) {
    const dropped = Math.min(count, chunk.byteLength);
    count -= dropped;
    if (dropped < chunk.byteLength) yield chunk.subarray(dropped);
  }
}

async function* cut(chunks: AsyncGenerator<Uint8Array>, skip: number, length: number): AsyncGenerator<Uint8Array> {
  let left = length;
  for await (const chunk of drop(chunks, skip)) {
    const part = chunk.subarray(0, left);
    left -= part.byteLength;
    yield part;
    if (left === 0) return;
  }
  throw new Error(`the data ended ${left} bytes short`);
}

/**
 * The same chunks, the last of them only once length and CRC-32 are right, so
 * that a body with wrong bytes never looks complete. `alone` says that nothing
 * may follow them.
 */
async function* verified(chunks: AsyncGenerator<Uint8Array>, length: number, crc: number, alone = false): AsyncGenerator<Uint8Array> {
  let left = length;
  let actual = 0;
  for await (const chunk of chunks) {
    if (chunk.byteLength > left) throw new Error(`the data is longer than its ${length} bytes`);
    actual = crc32(chunk, actual);
    left -= chunk.byteLength;
    if (left === 0) {
      if (actual !== crc) throw new Error("the data does not match its CRC-32");
      if (alone && !(await chunks.next()).done) throw new Error(`the data is longer than its ${length} bytes`);
      yield chunk;
      return;
    }
    yield chunk;
  }
  throw new Error(`the data ended ${left} bytes short`);
}

/** Reads and decodes at the pace of its reader. A reader that leaves ends the storage read at once. */
function bodyOf(chunks: AsyncGenerator<Uint8Array>, bytes: ObjectBytes): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await chunks.next();
          if (!done) return controller.enqueue(value);
        } catch (e) {
          bytes.cancel();
          throw e;
        }
        bytes.cancel();
        controller.close();
      },
      cancel() {
        bytes.cancel();
        chunks.return(undefined).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}
