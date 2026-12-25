import type { FileStorage } from "../asset/repository";
import { segmentContent, tarContent, type EntryContent, type SegmentLookup } from "./content";
import { INDEX_HEAD_BYTES, MAX_PAGE_BYTES } from "./index-format";
import {
  PAGE_SEGMENTS, readFenceV2, readHeaderV2, readSegmentFence, readSegmentPage, segmentFenceEnd, type HeaderV2, type Segment, type SegmentPageRef,
} from "./index-v2";
import { createPageCache } from "./page-cache";
import { holdsPlainData } from "./table";
import { indexedView, IndexUnusable, readObject, readUpTo, type IndexedOpen } from "./views";
import { crc32 } from "./zip/directory";

const SEGMENT_PAGES_HELD = 4;
/** What one parsed segment or page reference takes, roughly. */
const HELD_RECORD_BYTES = 256;

export interface IndexedTarSource {
  key: string;
  size: number;
  format: string;
  index: string;
  pack?: string;
  /** Another tag the archive is known by: the index was built from this object, or from the copy with that tag. */
  etag?: string;
}

/** Throws when a read fails: often nothing but the index can answer for the archive. */
export async function openIndexedTar(storage: FileStorage, source: IndexedTarSource): Promise<IndexedOpen> {
  const [original, pack, first] = await Promise.all([
    storage.head(source.key),
    source.pack ? storage.head(source.pack) : null,
    readObject(storage, source.index, 0, INDEX_HEAD_BYTES),
  ]);
  if (!first) return { ok: false, reason: "missing" };
  if (!original || original.size !== source.size) return { ok: false, reason: "size" };
  const { objectSize } = first;
  const headUnder = (sourceEtag: string | undefined) => readHeaderV2(first.bytes, { sourceSize: source.size, sourceEtag, objectSize });
  let head = headUnder(original.etag);
  if (!head.ok && head.reason === "etag" && source.etag) head = headUnder(source.etag);
  if (!head.ok) return head;
  const { header } = head;
  const packed = header.format === "pack";
  if (packed && (!source.pack || pack?.size !== header.dataSize)) return { ok: false, reason: "pack" };
  if (!packed && header.format !== source.format) return { ok: false, reason: "format" };

  const upToFence = await readUpTo(storage, source.index, first.bytes, header.fenceEnd);
  if (!upToFence.ok) return upToFence;
  const read = readFenceV2(upToFence.bytes, header);
  if (!read.ok) return read;
  const { rootPrefix, pages } = read.fence;

  const data = packed ? { storage, key: source.pack!, size: header.dataSize, etag: pack!.etag } : { storage, key: source.key, size: source.size, etag: original.etag };
  let content: EntryContent;
  let segmentPages: SegmentPageRef[] = [];
  if (header.format === "tar") {
    content = tarContent(data);
  } else {
    const fence = await readPart(storage, source.index, upToFence.bytes, header.segmentFence, segmentFenceEnd(header));
    const checked = fence && readSegmentFence(fence, header);
    if (!checked) return { ok: false, reason: "segment-fence" };
    segmentPages = checked;
    content = segmentContent(data, segmentLookup(storage, source.index, objectSize, header, segmentPages), packed);
  }

  const fields = { entryCount: header.recordsSeen, etag: original.etag, dataEnd: header.logicalSize, rootPrefix, content };
  const segmentsHeld = Math.min(header.segmentCount, SEGMENT_PAGES_HELD * PAGE_SEGMENTS);
  return {
    ok: true,
    view: indexedView(storage, source.index, { ...header, pages }, fields, holdsPlainData),
    bytes: header.fenceEnd + MAX_PAGE_BYTES + (segmentPages.length + segmentsHeld) * HELD_RECORD_BYTES,
  };
}

/** Bytes [start, end) of an object whose first bytes are already here. */
async function readPart(storage: FileStorage, key: string, first: Uint8Array, start: number, end: number): Promise<Uint8Array | null> {
  if (end <= first.byteLength) return first.subarray(start, end);
  if (start === end) return new Uint8Array(0);
  const read = await readObject(storage, key, start, end - start);
  return read && read.bytes;
}

function segmentLookup(storage: FileStorage, key: string, objectSize: number, header: HeaderV2, pages: SegmentPageRef[]): SegmentLookup {
  const part = async (what: string, offset: number, length: number): Promise<Uint8Array> => {
    let read: Awaited<ReturnType<typeof readObject>>;
    try {
      read = await readObject(storage, key, offset, length);
    } catch (e) {
      throw new IndexUnusable(`index ${key} ${what} is unreadable: ${e instanceof Error ? e.message : String(e)}`, "unread");
    }
    if (!read || read.bytes.byteLength !== length) throw new IndexUnusable(`index ${key} ${what} is missing`, "damaged");
    return read.bytes;
  };
  const page = createPageCache<Segment[]>({
    load: async (p) => {
      const segments = readSegmentPage(await part(`segment page ${p}`, pages[p].offset, pages[p].length), pages[p], header, objectSize);
      if (!segments) throw new IndexUnusable(`index ${key} segment page ${p} fails its CRC-32 or its structure checks`, "damaged");
      return [segments];
    },
    bytesOf: () => 1,
    maxBytes: SEGMENT_PAGES_HELD,
  });
  return {
    async at(logical) {
      const p = lastAtMost(pages, logical);
      const [segments] = await page(p);
      const i = lastAtMost(segments, logical);
      return { segment: segments[i], index: p * PAGE_SEGMENTS + i };
    },
    async *from(index) {
      for (let i = index; i < header.segmentCount; i++) yield (await page(Math.floor(i / PAGE_SEGMENTS)))[0][i % PAGE_SEGMENTS];
    },
    async window(segment) {
      if (!segment.window) return new Uint8Array(0);
      const { offset, length, crc32: expected } = segment.window;
      const window = await part(`window at ${offset}`, offset, length);
      if (crc32(window) !== expected) throw new IndexUnusable(`index ${key} window at ${offset} fails its CRC-32`, "damaged");
      return window;
    },
  };
}

/** The last item that starts at or before `logical`. The first one starts at 0. */
function lastAtMost(items: { logical: number }[], logical: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid].logical <= logical) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}
