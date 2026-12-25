import { crc32, type CdRecord } from "./zip/directory";
import { classifyName, decodeLegacy, decodeShiftJis, entryPath, normalize, RootDetector, type LegacyEncoding } from "./names";

export interface NameRules {
  legacy: LegacyEncoding;
  rootPrefix: string;
}

export interface TableEntry {
  path: string;
  size: number;
  compressedSize: number;
  crc32: number;
  method: number;
  flags: number;
  localHeaderOffset: number;
  cdNameLength: number;
  cdExtraLength: number;
  cdNameCrc: number;
}

export interface Survey {
  rules: NameRules;
  /** Records that may become entries, duplicates included. */
  entries: number;
  /** No less than the UTF-8 bytes of every entry's path. */
  nameBytes: number;
}

export function createSurvey(filename: string) {
  let allShiftJis = true;
  let entries = 0;
  const roots: Record<LegacyEncoding, RootDetector> = { shift_jis: new RootDetector(), cp437: new RootDetector() };
  const nameBytes: Record<LegacyEncoding, number> = { shift_jis: 0, cp437: 0 };
  const observe = (encoding: LegacyEncoding, record: CdRecord, normalized: string) => {
    roots[encoding].observe(normalized);
    if (!record.directory) nameBytes[encoding] += utf8Length(normalized);
  };
  return {
    observe(record: CdRecord): void {
      if (!record.directory) entries++;
      const name = classifyName(record.rawName, record.flags, record.unicodePath);
      if (name.kind === "utf8") {
        const normalized = normalize(name.name);
        observe("shift_jis", record, normalized);
        observe("cp437", record, normalized);
        return;
      }
      const shiftJis = allShiftJis ? decodeShiftJis(name.raw) : null;
      if (shiftJis === null) allShiftJis = false;
      else observe("shift_jis", record, normalize(shiftJis));
      observe("cp437", record, normalize(decodeLegacy(name.raw, "cp437")));
    },
    result(): Survey {
      const legacy: LegacyEncoding = allShiftJis ? "shift_jis" : "cp437";
      return { rules: { legacy, rootPrefix: roots[legacy].result(filename) }, entries, nameBytes: nameBytes[legacy] };
    },
  };
}

function utf8Length(text: string): number {
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) continue;
    // A surrogate pair is two units and four bytes; every other unit up to U+FFFF is two or three.
    bytes += unit < 0x800 || (unit >= 0xd800 && unit < 0xe000) ? 1 : 2;
  }
  return bytes;
}

export function listedPath(record: CdRecord, rules: NameRules): string | null {
  if (record.directory) return null;
  const name = classifyName(record.rawName, record.flags, record.unicodePath);
  return entryPath(normalize(name.kind === "utf8" ? name.name : decodeLegacy(name.raw, rules.legacy)), rules.rootPrefix);
}

export function toEntry(path: string, record: CdRecord): TableEntry {
  return {
    path,
    size: record.size,
    compressedSize: record.compressedSize,
    crc32: record.crc32,
    method: record.method,
    flags: record.flags,
    localHeaderOffset: record.localHeaderOffset,
    cdNameLength: record.rawName.byteLength,
    cdExtraLength: record.extraLength,
    cdNameCrc: crc32(record.rawName),
  };
}

export interface EntryTable {
  count: number;
  records: DataView;
  names: Uint8Array;
}

export const RECORD = 52;
export const NAME_OFFSET = 0;
const CD_EXTRA_LENGTH = 4;
const METHOD = 6;
const FLAGS = 8;
const CD_NAME_LENGTH = 10;
const CRC32 = 12;
const COMPRESSED_SIZE = 16;
const SIZE = 24;
const LOCAL_HEADER_OFFSET = 32;
const CD_INDEX = 40;
export const NAME_LENGTH = 44;
const CD_NAME_CRC = 48;
const encoder = new TextEncoder();
// Names are decoded already, so a byte order mark still in one is part of it.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function tableBytes(survey: Survey): number {
  return survey.entries * RECORD + survey.nameBytes;
}

/** Sized once from the survey and sorted in place, so building a table never needs a second one's worth of memory. */
export function createTableBuilder(survey: Survey) {
  const records = new DataView(new ArrayBuffer(survey.entries * RECORD));
  const names = new Uint8Array(survey.nameBytes);
  let count = 0;
  let heap = 0;
  return {
    add(record: CdRecord): void {
      const path = listedPath(record, survey.rules);
      if (path === null) return;
      const { read, written } = encoder.encodeInto(path, names.subarray(heap));
      if (count === survey.entries || read < path.length) throw new Error("the central directory changed between two reads");
      writeRecord(records, count, heap, written, record);
      heap += written;
      count++;
    },
    build(): EntryTable {
      const kept = sortKeepingLast(records, names, count);
      return { count: kept, records: new DataView(records.buffer, 0, kept * RECORD), names: names.subarray(0, heap) };
    },
  };
}

/** Sort records by path, keep the last of equal paths, and return how many were kept. */
export function sortKeepingLast(records: DataView, names: Uint8Array, count: number): number {
  const offsets = new Uint32Array(count);
  const lengths = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    offsets[i] = records.getUint32(i * RECORD + NAME_OFFSET, true);
    lengths[i] = records.getUint32(i * RECORD + NAME_LENGTH, true);
  }
  const compareNames = (a: number, b: number) => compareBytes(names, offsets[a], lengths[a], names, offsets[b], lengths[b]);
  const order = new Uint32Array(count).map((_, i) => i);
  order.sort((a, b) => compareNames(a, b) || a - b);

  const dropped: number[] = [];
  let kept = 0;
  for (let k = 0; k < count; k++) {
    if (k + 1 < count && compareNames(order[k], order[k + 1]) === 0) dropped.push(order[k]);
    else order[kept++] = order[k];
  }
  order.set(dropped, kept);
  permute(new Uint8Array(records.buffer), order);
  return kept;
}

/** Move record `order[k]` to place `k`, following each cycle once. Overwrites `order`. */
function permute(bytes: Uint8Array, order: Uint32Array): void {
  const spare = new Uint8Array(RECORD);
  for (let start = 0; start < order.length; start++) {
    if (order[start] === start) continue;
    spare.set(bytes.subarray(start * RECORD, (start + 1) * RECORD));
    let to = start;
    for (let from = order[to]; from !== start; from = order[to]) {
      bytes.copyWithin(to * RECORD, from * RECORD, (from + 1) * RECORD);
      order[to] = to;
      to = from;
    }
    bytes.set(spare, to * RECORD);
    order[to] = to;
  }
}

type RecordFields = Pick<
  CdRecord,
  "index" | "rawName" | "extraLength" | "flags" | "method" | "crc32" | "compressedSize" | "size" | "localHeaderOffset"
>;

export function writeRecord(records: DataView, i: number, nameOffset: number, nameLength: number, record: RecordFields): void {
  const at = i * RECORD;
  records.setUint32(at + NAME_OFFSET, nameOffset, true);
  records.setUint32(at + NAME_LENGTH, nameLength, true);
  records.setUint16(at + METHOD, record.method, true);
  records.setUint16(at + FLAGS, record.flags, true);
  records.setUint16(at + CD_NAME_LENGTH, record.rawName.byteLength, true);
  records.setUint32(at + CRC32, record.crc32, true);
  records.setFloat64(at + COMPRESSED_SIZE, record.compressedSize, true);
  records.setFloat64(at + SIZE, record.size, true);
  records.setFloat64(at + LOCAL_HEADER_OFFSET, record.localHeaderOffset, true);
  records.setUint32(at + CD_INDEX, record.index, true);
  records.setUint16(at + CD_EXTRA_LENGTH, record.extraLength, true);
  records.setUint32(at + CD_NAME_CRC, crc32(record.rawName), true);
}

export function sliceTable(table: EntryTable, start: number, end: number): EntryTable {
  const count = end - start;
  const records = new DataView(table.records.buffer.slice(table.records.byteOffset + start * RECORD, table.records.byteOffset + end * RECORD));
  let heap = 0;
  for (let i = start; i < end; i++) heap += table.records.getUint32(i * RECORD + NAME_LENGTH, true);
  const names = new Uint8Array(heap);
  let at = 0;
  for (let k = 0; k < count; k++) {
    const name = nameAt(table, start + k);
    names.set(name, at);
    records.setUint32(k * RECORD + NAME_OFFSET, at, true);
    at += name.byteLength;
  }
  return { count, records, names };
}

export function wellFormed(table: EntryTable, dataEnd: number): boolean {
  const r = table.records;
  let heap = 0;
  for (let i = 0; i < table.count; i++) {
    const at = i * RECORD;
    if (r.getUint32(at + NAME_OFFSET, true) !== heap) return false;
    heap += r.getUint32(at + NAME_LENGTH, true);
    if (heap > table.names.byteLength) return false;
    if (i > 0 && compare(nameAt(table, i - 1), nameAt(table, i)) >= 0) return false;
    const offset = r.getFloat64(at + LOCAL_HEADER_OFFSET, true);
    const compressed = r.getFloat64(at + COMPRESSED_SIZE, true);
    const size = r.getFloat64(at + SIZE, true);
    if (![offset, compressed, size].every((n) => Number.isSafeInteger(n) && n >= 0) || offset + compressed > dataEnd) return false;
  }
  return heap === table.names.byteLength;
}

/** Whether every record says that an entry's data is stored as it is, which leaves the fields of a zip unused. */
export function holdsPlainData({ records: r, count }: EntryTable): boolean {
  for (let at = 0; at < count * RECORD; at += RECORD) {
    const zipFields = r.getUint16(at + CD_EXTRA_LENGTH, true) | r.getUint16(at + METHOD, true) | r.getUint16(at + FLAGS, true)
      | r.getUint16(at + CD_NAME_LENGTH, true) | r.getUint32(at + CD_NAME_CRC, true);
    if (zipFields !== 0 || r.getFloat64(at + COMPRESSED_SIZE, true) !== r.getFloat64(at + SIZE, true)) return false;
  }
  return true;
}

export function nameAt(table: EntryTable, i: number): Uint8Array {
  const at = i * RECORD;
  const offset = table.records.getUint32(at + NAME_OFFSET, true);
  return table.names.subarray(offset, offset + table.records.getUint32(at + NAME_LENGTH, true));
}

export function entryAt(table: EntryTable, i: number): TableEntry {
  const at = i * RECORD;
  const r = table.records;
  return {
    path: decoder.decode(nameAt(table, i)),
    method: r.getUint16(at + METHOD, true),
    flags: r.getUint16(at + FLAGS, true),
    cdNameLength: r.getUint16(at + CD_NAME_LENGTH, true),
    crc32: r.getUint32(at + CRC32, true),
    compressedSize: r.getFloat64(at + COMPRESSED_SIZE, true),
    size: r.getFloat64(at + SIZE, true),
    localHeaderOffset: r.getFloat64(at + LOCAL_HEADER_OFFSET, true),
    cdExtraLength: r.getUint16(at + CD_EXTRA_LENGTH, true),
    cdNameCrc: r.getUint32(at + CD_NAME_CRC, true),
  };
}

export function lowerBound(table: EntryTable, key: Uint8Array): number {
  return firstIndex(table, (name) => compare(name, key) >= 0);
}

export function upperBound(table: EntryTable, key: Uint8Array): number {
  return firstIndex(table, (name) => compare(name, key) > 0);
}

function firstIndex(table: EntryTable, reached: (name: Uint8Array) => boolean): number {
  let lo = 0;
  let hi = table.count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (reached(nameAt(table, mid))) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export function compare(a: Uint8Array, b: Uint8Array): number {
  return compareBytes(a, 0, a.byteLength, b, 0, b.byteLength);
}

function compareBytes(a: Uint8Array, aOffset: number, aLength: number, b: Uint8Array, bOffset: number, bLength: number): number {
  const n = Math.min(aLength, bLength);
  for (let i = 0; i < n; i++) {
    const d = a[aOffset + i] - b[bOffset + i];
    if (d !== 0) return d;
  }
  return aLength - bLength;
}
