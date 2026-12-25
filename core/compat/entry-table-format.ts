import type { FolderKey, StripRule } from "./model";
import { compare, crc32, type ListQuery, type ListResult, type TableEntry, type TableView } from "../archive";

/**
 * Entry table v1 (`SRVMNTE1`), one immutable object beside the version:
 *
 *   [header, 32 B][identity, JSON][name heap][records, 48 B each]
 *
 * A name is a UTF-8 path inside the mounted folder. Records are in the byte
 * order of their names, each name once. The CRC-32 covers every byte after
 * it. A reader holds the same bytes.
 */
const MAGIC = new TextEncoder().encode("SRVMNTE1");
const HEADER_BYTES = 32;
export const RECORD_BYTES = 48;

const H_CRC = 8;
const H_IDENTITY_LENGTH = 12;
const H_COUNT = 16;
const H_NAMES_LENGTH = 20;
const H_DATA_END = 24;

const NAME_OFFSET = 0;
const NAME_LENGTH = 4;
const METHOD = 8;
const FLAGS = 10;
const CD_NAME_LENGTH = 12;
const CD_EXTRA_LENGTH = 14;
const CRC32 = 16;
const CD_NAME_CRC = 20;
const COMPRESSED_SIZE = 24;
const SIZE = 32;
const LOCAL_HEADER_OFFSET = 40;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** All that a table is a function of. A stored table for anything else is not used. */
export type TableIdentity = { folder: FolderKey; objectName: string; strip: StripRule; size: number; etag: string | null };

export type RecordFields = Omit<TableEntry, "path">;

type Table = { bytes: Uint8Array; view: DataView; names: number; namesLength: number; records: number; count: number; dataEnd: number };

function identityBytes({ folder, objectName, strip, size, etag }: TableIdentity): Uint8Array {
  return encoder.encode(JSON.stringify({ folder, objectName, strip, size, etag }));
}

/** Holds at most `files` records and `nameBytes` of names, both allocated here. */
export function createTableWriter(
  { identity, dataEnd, files, nameBytes }: { identity: TableIdentity; dataEnd: number; files: number; nameBytes: number },
) {
  const id = identityBytes(identity);
  const namesAt = HEADER_BYTES + id.byteLength;
  const out = new Uint8Array(namesAt + nameBytes + files * RECORD_BYTES);
  const records = new DataView(new ArrayBuffer(files * RECORD_BYTES));
  let count = 0;
  let heap = 0;

  const nameOf = (i: number) => {
    const at = namesAt + records.getUint32(i * RECORD_BYTES + NAME_OFFSET, true);
    return out.subarray(at, at + records.getUint32(i * RECORD_BYTES + NAME_LENGTH, true));
  };

  return {
    add(name: Uint8Array, entry: RecordFields): void {
      if (count === files || heap + name.byteLength > nameBytes) throw new Error("the central directory changed between two reads");
      out.set(name, namesAt + heap);
      const at = count++ * RECORD_BYTES;
      records.setUint32(at + NAME_OFFSET, heap, true);
      records.setUint32(at + NAME_LENGTH, name.byteLength, true);
      records.setUint16(at + METHOD, entry.method, true);
      records.setUint16(at + FLAGS, entry.flags, true);
      records.setUint16(at + CD_NAME_LENGTH, entry.cdNameLength, true);
      records.setUint16(at + CD_EXTRA_LENGTH, entry.cdExtraLength, true);
      records.setUint32(at + CRC32, entry.crc32, true);
      records.setUint32(at + CD_NAME_CRC, entry.cdNameCrc, true);
      records.setFloat64(at + COMPRESSED_SIZE, entry.compressedSize, true);
      records.setFloat64(at + SIZE, entry.size, true);
      records.setFloat64(at + LOCAL_HEADER_OFFSET, entry.localHeaderOffset, true);
      heap += name.byteLength;
    },
    /** Of several entries with one name, the last added stays. */
    finish(): Uint8Array {
      const order = new Uint32Array(count).map((_, i) => i);
      order.sort((a, b) => compare(nameOf(a), nameOf(b)) || a - b);
      const recordsAt = namesAt + heap;
      let kept = 0;
      for (let k = 0; k < count; k++) {
        if (k + 1 < count && compare(nameOf(order[k]), nameOf(order[k + 1])) === 0) continue;
        out.set(new Uint8Array(records.buffer, order[k] * RECORD_BYTES, RECORD_BYTES), recordsAt + kept++ * RECORD_BYTES);
      }
      const bytes = out.subarray(0, recordsAt + kept * RECORD_BYTES);
      const header = new DataView(out.buffer);
      out.set(MAGIC, 0);
      out.set(id, HEADER_BYTES);
      header.setUint32(H_IDENTITY_LENGTH, id.byteLength, true);
      header.setUint32(H_COUNT, kept, true);
      header.setUint32(H_NAMES_LENGTH, heap, true);
      header.setFloat64(H_DATA_END, dataEnd, true);
      header.setUint32(H_CRC, crc32(bytes.subarray(H_IDENTITY_LENGTH)), true);
      return bytes;
    },
  };
}

/** The table in `bytes`, or null when it is damaged or was built for another identity. */
export function readTable(bytes: Uint8Array, identity: TableIdentity): TableView | null {
  if (bytes.byteLength < HEADER_BYTES || compare(bytes.subarray(0, MAGIC.byteLength), MAGIC) !== 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const names = HEADER_BYTES + view.getUint32(H_IDENTITY_LENGTH, true);
  const namesLength = view.getUint32(H_NAMES_LENGTH, true);
  const count = view.getUint32(H_COUNT, true);
  const table: Table = { bytes, view, names, namesLength, records: names + namesLength, count, dataEnd: view.getFloat64(H_DATA_END, true) };
  if (table.records + count * RECORD_BYTES !== bytes.byteLength) return null;
  if (crc32(bytes.subarray(H_IDENTITY_LENGTH)) !== view.getUint32(H_CRC, true)) return null;
  if (compare(bytes.subarray(HEADER_BYTES, names), identityBytes(identity)) !== 0) return null;
  return wellFormed(table, identity.size) ? tableView(table, identity.etag ?? undefined) : null;
}

/** Whether an entry's data lies inside the archive is `readEntryBytes`' check, so one bad entry does not cost the table. */
function wellFormed(table: Table, size: number): boolean {
  if (!(table.dataEnd >= 0 && table.dataEnd <= size)) return false;
  for (let i = 0; i < table.count; i++) {
    const at = recordAt(table, i);
    if (table.view.getUint32(at + NAME_OFFSET, true) + table.view.getUint32(at + NAME_LENGTH, true) > table.namesLength) return false;
    if (i > 0 && compare(nameAt(table, i - 1), nameAt(table, i)) >= 0) return false;
    if ([COMPRESSED_SIZE, SIZE, LOCAL_HEADER_OFFSET].some((field) => !isLength(table.view.getFloat64(at + field, true)))) return false;
  }
  return true;
}

const isLength = (n: number) => Number.isSafeInteger(n) && n >= 0;

const recordAt = (table: Table, i: number) => table.records + i * RECORD_BYTES;

function nameAt(table: Table, i: number): Uint8Array {
  const at = recordAt(table, i);
  const offset = table.names + table.view.getUint32(at + NAME_OFFSET, true);
  return table.bytes.subarray(offset, offset + table.view.getUint32(at + NAME_LENGTH, true));
}

function entryAt(table: Table, i: number): TableEntry {
  const at = recordAt(table, i);
  const { view } = table;
  return {
    path: decoder.decode(nameAt(table, i)),
    method: view.getUint16(at + METHOD, true),
    flags: view.getUint16(at + FLAGS, true),
    cdNameLength: view.getUint16(at + CD_NAME_LENGTH, true),
    cdExtraLength: view.getUint16(at + CD_EXTRA_LENGTH, true),
    crc32: view.getUint32(at + CRC32, true),
    cdNameCrc: view.getUint32(at + CD_NAME_CRC, true),
    compressedSize: view.getFloat64(at + COMPRESSED_SIZE, true),
    size: view.getFloat64(at + SIZE, true),
    localHeaderOffset: view.getFloat64(at + LOCAL_HEADER_OFFSET, true),
  };
}

/** The first record whose name is not below `name`. */
function lowerBound(table: Table, name: Uint8Array): number {
  let lo = 0;
  let hi = table.count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(nameAt(table, mid), name) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function tableView(table: Table, etag: string | undefined): TableView {
  const indexOf = (name: Uint8Array) => {
    const at = lowerBound(table, name);
    return { at, exact: at < table.count && compare(nameAt(table, at), name) === 0 };
  };
  return {
    entryCount: table.count,
    etag,
    dataEnd: table.dataEnd,
    rootPrefix: "",
    from: "directory",
    async find(path) {
      const { at, exact } = indexOf(encoder.encode(path));
      return exact ? entryAt(table, at) : null;
    },
    async list({ prefix, delimiter, after, limit }: ListQuery): Promise<ListResult> {
      if (prefix !== "" || delimiter !== "") throw new Error("an entry table lists by position only");
      const { at, exact } = indexOf(encoder.encode(after));
      const start = exact ? at + 1 : at;
      const end = Math.min(start + limit, table.count);
      const entries = Array.from({ length: end - start }, (_, i) => entryAt(table, start + i));
      return { entries, commonPrefixes: [], ...(end < table.count && { next: entries[entries.length - 1].path }) };
    },
    async *entries({ prefix, after }) {
      yield (await this.list({ prefix, delimiter: "", after, limit: table.count })).entries;
    },
    listable: async () => true,
  };
}
