import type { FileStorage } from "../../asset/repository";

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CD_SIGNATURE = 0x02014b50;
const EOCD_SIZE = 22;
const ZIP64_LOCATOR_SIZE = 20;
const ZIP64_EOCD_SIZE = 56;
const CD_RECORD_SIZE = 46;
const EOCD_SEARCH = 65 * 1024;
const ZIP64_EXTRA = 0x0001;
const UNICODE_PATH_EXTRA = 0x7075;
const TAIL_BYTES = 1 << 20;
const RECORD_READ_BYTES = 4096;

export type DirectoryRefusal = "missing" | "not-zip" | "multi-disk" | "encoded-original" | "corrupt" | "too-large";

export interface Directory {
  offset: number;
  size: number;
  /** The low 16 bits of the entry count the end record claims, all Go's archive/zip checks. */
  recordedCount16: number;
  /** Bytes in front of the archive proper; added to every recorded offset. */
  baseOffset: number;
  etag: string | undefined;
  bytesFromTail: Uint8Array | null;
}

export interface CdRecord {
  index: number;
  /** Where the record starts, counted from the start of the central directory. */
  directoryOffset: number;
  rawName: Uint8Array;
  /** The Info-ZIP Unicode Path name, present only when its CRC matches `rawName`. */
  unicodePath: Uint8Array | null;
  directory: boolean;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
  extraLength: number;
}

type Located = { ok: true; directory: Directory } | { ok: false; reason: DirectoryRefusal };

export async function locateDirectory(storage: FileStorage, key: string, size: number): Promise<Located> {
  if (size < EOCD_SIZE) return { ok: false, reason: "not-zip" };
  const tailStart = Math.max(0, size - TAIL_BYTES);
  const read = await readRange(storage, key, tailStart, size - tailStart);
  if (!read.ok) return read;
  const { bytes: tail, etag } = read;
  const view = viewOf(tail);

  const eocd = findEocd(view);
  if (eocd < 0) return { ok: false, reason: "not-zip" };
  let disk = view.getUint16(eocd + 4, true);
  let cdDisk = view.getUint16(eocd + 6, true);
  let recordedCount16 = view.getUint16(eocd + 10, true);
  let cdSize = view.getUint32(eocd + 12, true);
  let cdOffset = view.getUint32(eocd + 16, true);
  let end = tailStart + eocd;

  const locator = zip64Locator(view, eocd, { recordedCount16, cdSize, cdOffset });
  if (locator !== null) {
    const record = await readZip64Eocd(storage, key, size, tail, tailStart, locator);
    if (!record.ok) return record;
    disk = record.view.getUint32(16, true);
    cdDisk = record.view.getUint32(20, true);
    recordedCount16 = record.view.getUint16(32, true);
    cdSize = getUint64(record.view, 40);
    cdOffset = getUint64(record.view, 48);
    end = locator;
  }
  if (disk !== 0 || cdDisk !== 0) return { ok: false, reason: "multi-disk" };

  const recordAt = async (at: number) =>
    parseRecord(at >= tailStart ? tail.subarray(at - tailStart) : (await readRecordBytes(storage, key, at, size)).bytes, 0, 0);

  let baseOffset = end - cdSize - cdOffset;
  if (baseOffset < 0) return { ok: false, reason: "corrupt" };
  // Go trusts a record sitting at the recorded offset over the offset the sizes imply.
  if (baseOffset > 0 && (await recordAt(cdOffset))) baseOffset = 0;
  const offset = baseOffset + cdOffset;
  // Go ignores the recorded size and reads on while records follow, so an
  // archive with more of them than it admits to has two readings.
  if (offset + cdSize < size && (await recordAt(offset + cdSize))) return { ok: false, reason: "corrupt" };
  const bytesFromTail = offset >= tailStart ? tail.subarray(offset - tailStart, offset - tailStart + cdSize) : null;
  return { ok: true, directory: { offset, size: cdSize, recordedCount16, baseOffset, etag, bytesFromTail } };
}

/**
 * Go's archive/zip rule, so the listing and the extractor agree on which end
 * record counts: the last signature in the final 65 KiB, and none at all when
 * that one's comment runs past the end of the file.
 */
function findEocd(view: DataView): number {
  const lowest = Math.max(0, view.byteLength - EOCD_SEARCH);
  for (let i = view.byteLength - EOCD_SIZE; i >= lowest; i--) {
    if (view.getUint32(i, true) !== EOCD_SIGNATURE) continue;
    return i + EOCD_SIZE + view.getUint16(i + 20, true) <= view.byteLength ? i : -1;
  }
  return -1;
}

/**
 * Where the Zip64 end record is, or null when Go's archive/zip would not look
 * for one. Its size test is against 0xffff, not 0xffffffff, and the extractor
 * inherits that.
 */
function zip64Locator(
  view: DataView,
  eocd: number,
  plain: { recordedCount16: number; cdSize: number; cdOffset: number },
): number | null {
  if (plain.recordedCount16 !== 0xffff && plain.cdSize !== 0xffff && plain.cdOffset !== 0xffffffff) return null;
  const at = eocd - ZIP64_LOCATOR_SIZE;
  if (at < 0 || view.getUint32(at, true) !== ZIP64_LOCATOR_SIGNATURE) return null;
  if (view.getUint32(at + 4, true) !== 0 || view.getUint32(at + 16, true) !== 1) return null;
  return getUint64(view, at + 8);
}

async function readZip64Eocd(
  storage: FileStorage,
  key: string,
  size: number,
  tail: Uint8Array,
  tailStart: number,
  position: number,
): Promise<{ ok: true; view: DataView } | { ok: false; reason: DirectoryRefusal }> {
  if (position + ZIP64_EOCD_SIZE > size) return { ok: false, reason: "corrupt" };
  let bytes: Uint8Array;
  if (position >= tailStart) {
    bytes = tail.subarray(position - tailStart, position - tailStart + ZIP64_EOCD_SIZE);
  } else {
    const read = await readRange(storage, key, position, ZIP64_EOCD_SIZE);
    if (!read.ok) return read;
    bytes = read.bytes;
  }
  if (bytes.byteLength < ZIP64_EOCD_SIZE) return { ok: false, reason: "corrupt" };
  const view = viewOf(bytes);
  return view.getUint32(0, true) === ZIP64_EOCD_SIGNATURE ? { ok: true, view } : { ok: false, reason: "corrupt" };
}

/** The bytes of the one central directory record at `at`, short when `end` cuts it off. */
export async function readRecordBytes(
  storage: FileStorage,
  key: string,
  at: number,
  end: number,
): Promise<{ bytes: Uint8Array; etag: string | undefined }> {
  let length = Math.min(RECORD_READ_BYTES, end - at);
  for (;;) {
    const file = length > 0 ? await storage.get(key, { offset: at, length }) : null;
    if (!file) return { bytes: new Uint8Array(0), etag: undefined };
    const bytes = await readAll(file.body, length);
    const needed = bytes.byteLength < CD_RECORD_SIZE ? 0 : Math.min(recordLength(viewOf(bytes), 0), end - at);
    if (needed <= bytes.byteLength || length >= needed) return { bytes, etag: file.etag };
    length = needed;
  }
}

export type RecordsRead = { ok: true; count: number } | { ok: false; reason: "missing" | "changed" | "corrupt" };

/** One pass over every record, holding at most a chunk of the directory unless the tail read already brought it. */
export async function readRecords(
  storage: FileStorage,
  key: string,
  directory: Directory,
  onRecord: (record: CdRecord) => void,
): Promise<RecordsRead> {
  const parser = createDirectoryParser(directory, onRecord);
  if (directory.bytesFromTail) {
    parser.push(directory.bytesFromTail);
  } else {
    const opened = await streamDirectory(storage, key, directory);
    if (!opened.ok) return opened;
    for await (const chunk of chunks(opened.body)) {
      if (!parser.push(chunk)) break;
    }
  }
  return outcome(parser.end());
}

/** The same pass at the pace of its caller: the records of each chunk as storage hands it over. */
export async function* recordBatches(
  storage: FileStorage,
  key: string,
  directory: Directory,
): AsyncGenerator<CdRecord[], RecordsRead> {
  const opened = await streamDirectory(storage, key, directory);
  if (!opened.ok) return opened;
  let batch: CdRecord[] = [];
  const parser = createDirectoryParser(directory, (record) => batch.push(record));
  for await (const chunk of chunks(opened.body)) {
    const intact = parser.push(chunk);
    yield batch;
    batch = [];
    if (!intact) break;
  }
  return outcome(parser.end());
}

async function streamDirectory(
  storage: FileStorage,
  key: string,
  directory: Directory,
): Promise<{ ok: true; body: ReadableStream<Uint8Array> } | { ok: false; reason: "missing" | "changed" }> {
  const file = await storage.get(key, { offset: directory.offset, length: directory.size });
  if (!file) return { ok: false, reason: "missing" };
  if (directory.etag && file.etag && file.etag !== directory.etag) {
    await file.body.cancel();
    return { ok: false, reason: "changed" };
  }
  return { ok: true, body: file.body };
}

function outcome(count: number | null): RecordsRead {
  return count === null ? { ok: false, reason: "corrupt" } : { ok: true, count };
}

type RangeRead = { ok: true; bytes: Uint8Array; etag: string | undefined } | { ok: false; reason: DirectoryRefusal };

async function readRange(storage: FileStorage, key: string, offset: number, length: number): Promise<RangeRead> {
  const file = await storage.get(key, { offset, length });
  if (!file) return { ok: false, reason: "missing" };
  if (file.contentEncoding) {
    await file.body.cancel();
    return { ok: false, reason: "encoded-original" };
  }
  return { ok: true, bytes: await readAll(file.body, length), etag: file.etag };
}

export async function readAll(body: ReadableStream<Uint8Array>, expected: number): Promise<Uint8Array> {
  const out = new Uint8Array(expected);
  let filled = 0;
  for await (const chunk of chunks(body)) {
    if (filled + chunk.byteLength > expected) throw new Error("storage returned more bytes than requested");
    out.set(chunk, filled);
    filled += chunk.byteLength;
  }
  return filled === expected ? out : out.subarray(0, filled);
}

export async function* chunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let ended = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        ended = true;
        return;
      }
      yield value;
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function getUint64(view: DataView, at: number): number {
  return view.getUint32(at, true) + view.getUint32(at + 4, true) * 0x1_0000_0000;
}

export function createDirectoryParser(directory: Directory, onRecord: (record: CdRecord) => void) {
  let carry = new Uint8Array(0);
  let consumed = 0;
  let index = 0;
  let corrupt = false;

  const parse = (buffer: Uint8Array): number => {
    const view = viewOf(buffer);
    let at = 0;
    while (consumed < directory.size && buffer.byteLength - at >= CD_RECORD_SIZE) {
      if (view.getUint32(at, true) !== CD_SIGNATURE) {
        corrupt = true;
        return at;
      }
      const total = recordLength(view, at);
      if (buffer.byteLength - at < total) break;
      const record = readRecord(view, buffer, at, index, consumed, directory.baseOffset);
      if (!record) {
        corrupt = true;
        return at;
      }
      onRecord(record);
      index++;
      at += total;
      consumed += total;
    }
    return at;
  };

  return {
    push(chunk: Uint8Array): boolean {
      if (corrupt) return false;
      let buffer = chunk;
      if (carry.byteLength > 0) {
        buffer = new Uint8Array(carry.byteLength + chunk.byteLength);
        buffer.set(carry);
        buffer.set(chunk, carry.byteLength);
      }
      carry = buffer.slice(parse(buffer));
      return !corrupt;
    },
    end(): number | null {
      if (corrupt || consumed !== directory.size || carry.byteLength > 0) return null;
      return index % 0x10000 === directory.recordedCount16 ? index : null;
    },
  };
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function recordLength(view: DataView, at: number): number {
  return CD_RECORD_SIZE + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
}

/** The record at the start of `bytes`, or null when it is cut off or Go's archive/zip would reject it. */
export function parseRecord(bytes: Uint8Array, directoryOffset: number, baseOffset: number): CdRecord | null {
  if (bytes.byteLength < CD_RECORD_SIZE) return null;
  const view = viewOf(bytes);
  if (view.getUint32(0, true) !== CD_SIGNATURE || recordLength(view, 0) > bytes.byteLength) return null;
  return readRecord(view, bytes, 0, 0, directoryOffset, baseOffset);
}

function readRecord(
  view: DataView,
  buffer: Uint8Array,
  at: number,
  index: number,
  directoryOffset: number,
  baseOffset: number,
): CdRecord | null {
  const nameLength = view.getUint16(at + 28, true);
  const extraLength = view.getUint16(at + 30, true);
  const madeBy = view.getUint16(at + 4, true) >> 8;
  const externalAttrs = view.getUint32(at + 38, true);
  let compressedSize = view.getUint32(at + 20, true);
  let size = view.getUint32(at + 24, true);
  let localHeaderOffset = view.getUint32(at + 42, true);
  const rawName = buffer.subarray(at + CD_RECORD_SIZE, at + CD_RECORD_SIZE + nameLength);
  let unicodePath: Uint8Array | null = null;
  let nameCrc: number | null = null;

  let needs = {
    size: size === 0xffffffff,
    compressedSize: compressedSize === 0xffffffff,
    localHeaderOffset: localHeaderOffset === 0xffffffff,
  };

  let extra = at + CD_RECORD_SIZE + nameLength;
  const extraEnd = extra + extraLength;
  while (extra + 4 <= extraEnd) {
    const id = view.getUint16(extra, true);
    const length = view.getUint16(extra + 2, true);
    const body = extra + 4;
    if (body + length > extraEnd) break;
    if (id === ZIP64_EXTRA) {
      const wanted = Number(needs.size) + Number(needs.compressedSize) + Number(needs.localHeaderOffset);
      if (length < wanted * 8) return null;
      let field = body;
      const next = (): number => {
        const value = getUint64(view, field);
        field += 8;
        return value;
      };
      if (needs.size) size = next();
      if (needs.compressedSize) compressedSize = next();
      if (needs.localHeaderOffset) localHeaderOffset = next();
      needs = { size: false, compressedSize: false, localHeaderOffset: false };
    } else if (id === UNICODE_PATH_EXTRA && length >= 5 && view.getUint8(body) === 1) {
      nameCrc ??= crc32(rawName);
      if (view.getUint32(body + 1, true) === nameCrc) unicodePath = buffer.subarray(body + 5, body + length);
    }
    extra = body + length;
  }
  if (needs.compressedSize || needs.localHeaderOffset) return null;

  return {
    index,
    directoryOffset,
    rawName,
    unicodePath,
    directory: isDirectory(rawName, madeBy, externalAttrs),
    flags: view.getUint16(at + 8, true),
    method: view.getUint16(at + 10, true),
    crc32: view.getUint32(at + 16, true),
    compressedSize,
    size,
    localHeaderOffset: localHeaderOffset + baseOffset,
    extraLength,
  };
}

const CREATOR_FAT = 0;
const CREATOR_UNIX = 3;
const CREATOR_NTFS = 11;
const CREATOR_VFAT = 14;
const CREATOR_MACOS = 19;

/** Go's zip.FileHeader.Mode().IsDir(), which the extractor uses to skip entries. */
function isDirectory(rawName: Uint8Array, madeBy: number, externalAttrs: number): boolean {
  if (rawName[rawName.byteLength - 1] === 0x2f) return true;
  if (madeBy === CREATOR_UNIX || madeBy === CREATOR_MACOS) return ((externalAttrs >>> 16) & 0xf000) === 0x4000;
  if (madeBy === CREATOR_FAT || madeBy === CREATOR_NTFS || madeBy === CREATOR_VFAT) return (externalAttrs & 0x10) !== 0;
  return false;
}

const CRC32_SLICE8_TABLES = (() => {
  const tables = new Uint32Array(8 * 256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tables[n] = c >>> 0;
  }
  for (let n = 0; n < 256; n++) {
    for (let t = 1; t < 8; t++) tables[t * 256 + n] = (tables[(t - 1) * 256 + n] >>> 8) ^ tables[tables[(t - 1) * 256 + n] & 0xff];
  }
  return tables;
})();

/** `previous` is the CRC-32 of the bytes that come before these. */
export function crc32(bytes: Uint8Array, previous = 0): number {
  const t = CRC32_SLICE8_TABLES;
  let c = previous ^ 0xffffffff;
  let i = 0;
  const n = bytes.length;
  for (; i + 8 <= n; i += 8) {
    const lo = (c ^ (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24))) >>> 0;
    c = t[1792 + (lo & 0xff)] ^ t[1536 + ((lo >>> 8) & 0xff)] ^ t[1280 + ((lo >>> 16) & 0xff)] ^ t[1024 + (lo >>> 24)]
      ^ t[768 + bytes[i + 4]] ^ t[512 + bytes[i + 5]] ^ t[256 + bytes[i + 6]] ^ t[bytes[i + 7]];
  }
  for (; i < n; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
