import { FENCE_RECORD, MAX_ETAG, readEntryFence, type EntryFence, type FenceShape, type IndexRejection } from "./index-format";
import { crc32 } from "./zip/directory";

/**
 * Container index v2 (`SRVCIDX2`), one immutable object that the extractor
 * writes for a tar, a tar.gz or a pack:
 *
 *   [header, 160 B][root prefix][entry fence][entry pages][segment fence][segment pages][windows]
 *
 * Entry fence and pages are those of v1. An entry's offset counts in the
 * logical stream: the tar, or a pack's entries back to back. Segments cut that
 * stream into parts that each decode on their own. A tar has none.
 */
const MAGIC = new TextEncoder().encode("SRVCIDX2");
const VERSION = 2;
export const HEADER_V2 = 160;
const PAGE_ENTRIES = 256;
const FORMATS: Record<number, IndexedFormat> = { 2: "tar", 3: "tar.gz", 4: "pack" };
/** The fence is held as long as the archive is open. */
export const MAX_FENCE_END = 16 * 1024 * 1024;

const H_VERSION = 8;
const H_FORMAT = 10;
const H_PAGE_ENTRIES = 12;
const H_ROOT_LENGTH = 14;
const H_COUNT = 16;
const H_PAGE_COUNT = 20;
const H_RECORDS_SEEN = 24;
const H_SOURCE_SIZE = 32;
const H_LOGICAL_SIZE = 40;
const H_DATA_SIZE = 48;
const H_SEGMENT_FENCE = 56;
const H_FENCE_END = 64;
const H_FENCE_CRC = 72;
const H_ETAG_LENGTH = 76;
const H_ETAG = 80;
const H_SEGMENT_COUNT = 124;
const H_SEGMENT_FENCE_CRC = 128;
const H_ZEROS = 132;
const H_CRC = 156;

export const PAGE_SEGMENTS = 512;
export const SEGMENT_RECORD = 48;
export const SEGMENT_FENCE_RECORD = 24;
export const MAX_SEGMENTS = 8_388_608;
export const MAX_SEGMENT_LENGTH = 32 * 1024 * 1024;
const MAX_WINDOW = 32 * 1024;
const MEMBER_ENDS = 1;

const decoder = new TextDecoder();

export type IndexedFormat = "tar" | "tar.gz" | "pack";

export interface HeaderV2 extends FenceShape {
  format: IndexedFormat;
  recordsSeen: number;
  logicalSize: number;
  dataSize: number;
  segmentFence: number;
  segmentFenceCrc: number;
  segmentCount: number;
}

export interface ExpectationV2 {
  sourceSize: number;
  /** As the storage gives it. */
  sourceEtag: string | undefined;
  objectSize: number;
}

/** An etag without its quotes and weakness mark, as an index stores it. */
export function bareEtag(etag: string | undefined): string {
  return (etag ?? "").replace(/^W\//, "").replace(/^"|"$/g, "");
}

export function readHeaderV2(bytes: Uint8Array, expect: ExpectationV2): { ok: true; header: HeaderV2 } | { ok: false; reason: IndexRejection } {
  if (bytes.byteLength < HEADER_V2) return { ok: false, reason: "truncated" };
  if (MAGIC.some((b, i) => bytes[i] !== b)) return { ok: false, reason: "magic" };
  const view = new DataView(bytes.buffer, bytes.byteOffset, HEADER_V2);
  if (view.getUint16(H_VERSION, true) !== VERSION) return { ok: false, reason: "version" };
  if (view.getUint32(H_CRC, true) !== crc32(bytes.subarray(0, H_CRC))) return { ok: false, reason: "header-crc" };

  const etagLength = view.getUint8(H_ETAG_LENGTH);
  const header: HeaderV2 = {
    format: FORMATS[view.getUint8(H_FORMAT)],
    count: view.getUint32(H_COUNT, true),
    pageEntries: view.getUint16(H_PAGE_ENTRIES, true),
    pageCount: view.getUint32(H_PAGE_COUNT, true),
    rootPrefixLength: view.getUint16(H_ROOT_LENGTH, true),
    fenceEnd: view.getFloat64(H_FENCE_END, true),
    fenceCrc: view.getUint32(H_FENCE_CRC, true),
    recordsSeen: view.getFloat64(H_RECORDS_SEEN, true),
    logicalSize: view.getFloat64(H_LOGICAL_SIZE, true),
    dataSize: view.getFloat64(H_DATA_SIZE, true),
    segmentFence: view.getFloat64(H_SEGMENT_FENCE, true),
    segmentFenceCrc: view.getUint32(H_SEGMENT_FENCE_CRC, true),
    segmentCount: view.getUint32(H_SEGMENT_COUNT, true),
  };
  const sourceSize = view.getFloat64(H_SOURCE_SIZE, true);
  const zeros = bytes.subarray(H_ZEROS, H_CRC).every((b) => b === 0);
  if (!header.format || !zeros || etagLength > MAX_ETAG || !consistent(header, sourceSize)) return { ok: false, reason: "format" };
  const records = segmentPagesEnd(header);
  if (records > expect.objectSize || (header.format !== "tar.gz" && records !== expect.objectSize)) return { ok: false, reason: "truncated" };
  if (sourceSize !== expect.sourceSize) return { ok: false, reason: "size" };
  const etag = decoder.decode(bytes.subarray(H_ETAG, H_ETAG + etagLength));
  if (etag === "" || etag !== bareEtag(expect.sourceEtag)) return { ok: false, reason: "etag" };
  return { ok: true, header };
}

function consistent(h: HeaderV2, sourceSize: number): boolean {
  const sizes = [h.fenceEnd, h.recordsSeen, h.logicalSize, h.dataSize, h.segmentFence, sourceSize];
  if (!sizes.every((n) => Number.isSafeInteger(n) && n >= 0)) return false;
  if (h.pageEntries !== PAGE_ENTRIES || h.pageCount !== Math.ceil(h.count / PAGE_ENTRIES) || h.recordsSeen < h.count) return false;
  if (h.fenceEnd < HEADER_V2 + h.rootPrefixLength + h.pageCount * FENCE_RECORD || h.fenceEnd > MAX_FENCE_END || h.segmentFence < h.fenceEnd) return false;
  if (h.format === "tar") return h.segmentCount === 0 && h.logicalSize === sourceSize && h.dataSize === sourceSize;
  if (h.segmentCount > MAX_SEGMENTS || (h.segmentCount === 0) !== (h.logicalSize === 0)) return false;
  return h.format === "pack" || h.dataSize === sourceSize;
}

export function readFenceV2(bytes: Uint8Array, header: HeaderV2): { ok: true; fence: EntryFence } | { ok: false; reason: IndexRejection } {
  return readEntryFence(bytes, HEADER_V2, header, header.segmentFence);
}

export function segmentPageCount(header: HeaderV2): number {
  return Math.ceil(header.segmentCount / PAGE_SEGMENTS);
}

export function segmentFenceEnd(header: HeaderV2): number {
  return header.segmentFence + segmentPageCount(header) * SEGMENT_FENCE_RECORD;
}

/** Windows start here, or nothing when the index has none. */
function segmentPagesEnd(header: HeaderV2): number {
  return segmentFenceEnd(header) + header.segmentCount * SEGMENT_RECORD;
}

export interface SegmentPageRef {
  offset: number;
  length: number;
  crc32: number;
  count: number;
  /** The logical range of its segments. */
  logical: number;
  logicalEnd: number;
}

export function readSegmentFence(bytes: Uint8Array, header: HeaderV2): SegmentPageRef[] | null {
  const pageCount = segmentPageCount(header);
  if (bytes.byteLength !== pageCount * SEGMENT_FENCE_RECORD || crc32(bytes) !== header.segmentFenceCrc) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pages: SegmentPageRef[] = [];
  let offset = segmentFenceEnd(header);
  for (let p = 0; p < pageCount; p++) {
    const at = p * SEGMENT_FENCE_RECORD;
    const count = Math.min(PAGE_SEGMENTS, header.segmentCount - p * PAGE_SEGMENTS);
    const page: SegmentPageRef = {
      offset: view.getFloat64(at, true),
      logical: view.getFloat64(at + 8, true),
      length: view.getUint32(at + 16, true),
      crc32: view.getUint32(at + 20, true),
      count,
      logicalEnd: p + 1 < pageCount ? view.getFloat64(at + SEGMENT_FENCE_RECORD + 8, true) : header.logicalSize,
    };
    if (page.offset !== offset || page.length !== count * SEGMENT_RECORD) return null;
    if ((p === 0 && page.logical !== 0) || !Number.isSafeInteger(page.logicalEnd) || page.logicalEnd <= page.logical) return null;
    pages.push(page);
    offset += page.length;
  }
  return pages;
}

export interface WindowRef {
  offset: number;
  length: number;
  crc32: number;
}

export interface Segment {
  logical: number;
  length: number;
  crc32: number;
  data: { offset: number; length: number };
  /** Bits of the first data byte that belong to what comes before. */
  bit: number;
  /** What its data may refer back to, or null when it refers to nothing before it. */
  window: WindowRef | null;
  endsMember: boolean;
}

export function readSegmentPage(bytes: Uint8Array, page: SegmentPageRef, header: HeaderV2, objectSize: number): Segment[] | null {
  if (bytes.byteLength !== page.length || crc32(bytes) !== page.crc32) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const windows = segmentPagesEnd(header);
  const segments: Segment[] = [];
  let logical = page.logical;
  let dataBit = 0;
  for (let at = 0; at < bytes.byteLength; at += SEGMENT_RECORD) {
    const windowLength = view.getUint16(at + 40, true);
    const flags = view.getUint8(at + 43);
    const segment: Segment = {
      logical: view.getFloat64(at, true),
      length: view.getUint32(at + 28, true),
      crc32: view.getUint32(at + 32, true),
      data: { offset: view.getFloat64(at + 8, true), length: view.getUint32(at + 24, true) },
      bit: view.getUint8(at + 42),
      window: windowLength === 0 ? null : { offset: view.getFloat64(at + 16, true), length: windowLength, crc32: view.getUint32(at + 36, true) },
      endsMember: flags === MEMBER_ENDS,
    };
    const { data, window, bit } = segment;
    if (segment.logical !== logical || segment.length === 0 || segment.length > MAX_SEGMENT_LENGTH) return null;
    if (!Number.isSafeInteger(data.offset) || data.length === 0 || data.offset + data.length > header.dataSize) return null;
    if (bit > 7 || data.offset * 8 + bit < dataBit || flags > MEMBER_ENDS || view.getUint32(at + 44, true) !== 0) return null;
    if (header.format === "pack" && (bit > 0 || window)) return null;
    if (window && (window.length > MAX_WINDOW || !Number.isSafeInteger(window.offset) || window.offset < windows || window.offset + window.length > objectSize)) return null;
    segments.push(segment);
    logical += segment.length;
    // Two segments may share a byte, so the next one starts in the last byte of this one at the earliest.
    dataBit = (data.offset + data.length - 1) * 8 + 1;
  }
  return logical === page.logicalEnd ? segments : null;
}
