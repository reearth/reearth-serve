import { entryPath, normalize, RootDetector } from "../names";
import { NAME_LENGTH, NAME_OFFSET, RECORD, sortKeepingLast, writeRecord, type EntryTable } from "../table";
import type { TarEntry } from "./parser";

const INITIAL_ENTRIES = 256;
const INITIAL_NAME_BYTES = 16 * 1024;
const NO_BYTES = new Uint8Array(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * A table for a tar, whose size is not known before its end. Neither is the
 * root folder to strip, so names keep theirs until `build`.
 */
export function createTarTable(maxBytes: number) {
  const root = new RootDetector();
  let records = new DataView(new ArrayBuffer(INITIAL_ENTRIES * RECORD));
  let names = new Uint8Array(INITIAL_NAME_BYTES);
  let seen = 0;
  let count = 0;
  let heap = 0;

  return {
    /** False when the entry does not fit in `maxBytes`. */
    add(entry: TarEntry): boolean {
      const index = seen++;
      const path = normalize(entry.name);
      root.observe(path);
      if (entry.directory) return true;
      const name = encoder.encode(path);
      const recordsNeeded = (count + 1) * RECORD;
      if (recordsNeeded + heap + name.byteLength > maxBytes) return false;
      if (recordsNeeded > records.byteLength) records = new DataView(grown(new Uint8Array(records.buffer), recordsNeeded, maxBytes).buffer);
      if (heap + name.byteLength > names.byteLength) names = grown(names, heap + name.byteLength, maxBytes);
      names.set(name, heap);
      writeRecord(records, count++, heap, name.byteLength, {
        index,
        rawName: NO_BYTES,
        extraLength: 0,
        flags: 0,
        method: 0,
        crc32: entry.crc32,
        compressedSize: entry.size,
        size: entry.size,
        localHeaderOffset: entry.offset,
      });
      heap += name.byteLength;
      return true;
    },
    build(filename: string): { table: EntryTable; rootPrefix: string; bytes: number } {
      const rootPrefix = root.result(filename);
      const rootBytes = encoder.encode(rootPrefix).byteLength;
      let kept = 0;
      for (let i = 0; i < count; i++) {
        const at = i * RECORD;
        const nameOffset = records.getUint32(at + NAME_OFFSET, true);
        const nameLength = records.getUint32(at + NAME_LENGTH, true);
        const full = decoder.decode(names.subarray(nameOffset, nameOffset + nameLength));
        const path = entryPath(full, rootPrefix);
        if (path === null) continue;
        const stripped = path.length < full.length ? rootBytes : 0;
        new Uint8Array(records.buffer).copyWithin(kept * RECORD, at, at + RECORD);
        records.setUint32(kept * RECORD + NAME_OFFSET, nameOffset + stripped, true);
        records.setUint32(kept * RECORD + NAME_LENGTH, nameLength - stripped, true);
        kept++;
      }
      const sorted = sortKeepingLast(records, names, kept);
      const table = { count: sorted, records: new DataView(records.buffer, 0, sorted * RECORD), names: names.subarray(0, heap) };
      return { table, rootPrefix, bytes: records.byteLength + names.byteLength };
    },
  };
}

function grown(bytes: Uint8Array, needed: number, maxBytes: number): Uint8Array<ArrayBuffer> {
  const larger = new Uint8Array(Math.max(needed, Math.min(bytes.byteLength * 2, maxBytes)));
  larger.set(bytes);
  return larger;
}
