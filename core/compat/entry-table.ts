import type { FileStorage } from "../asset/repository";
import {
  CONTAINER_LIMITS, crc32, holdDirectory, locateDirectory, MEMORY_TABLE_LIMIT, readRecords, toArchivePath,
  type CdRecord, type OpenRefusal,
} from "../archive";
import { isMeta, mountedName, splitObjectName, stripsTop, underTop, zipEntryName } from "./entry-names";
import { createTableWriter, RECORD_BYTES, type TableIdentity } from "./entry-table-format";
import { parseObjectKey, type FolderKey, type StripRule } from "./model";
import { keyIn } from "./mount-rule";

/** What decides an archive's entry names, besides its bytes. */
export type NamingRule = { folder: FolderKey; objectName: string; strip: StripRule };

export type TableLimits = { maxEntries: number; maxDirectoryBytes: number; maxTableBytes: number };

/** ADR-018 §6's limits for a container index, and its limit for a table held in memory. */
export const TABLE_LIMITS: TableLimits = { ...CONTAINER_LIMITS, maxTableBytes: MEMORY_TABLE_LIMIT };

/** Characters XML 1.0 cannot hold, even escaped. One of them makes a client drop the whole S3 listing. */
const NOT_IN_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/;

const HEAD_BYTES = 64 * 1024;

/** No stored table is longer: its records and names, and a head that holds a folder and an object name. */
export const MAX_STORED_BYTES = TABLE_LIMITS.maxTableBytes + HEAD_BYTES;

export type TableBuild = { ok: true; bytes: Uint8Array } | { ok: false; reason: OpenRefusal };

const encoder = new TextEncoder();

/**
 * The entry table of the zip at `key` (ADR-019 §2). Two passes over a
 * directory whose size is bounded first: the counts of the first bound what
 * the second allocates. The bytes are a function of the archive and `rule`
 * alone, so concurrent builders store the same object.
 */
export async function buildEntryTable(
  storage: FileStorage, key: string, size: number, rule: NamingRule, limits: TableLimits = TABLE_LIMITS,
): Promise<TableBuild> {
  const located = await locateDirectory(storage, key, size);
  if (!located.ok) return located;
  if (located.directory.size > limits.maxDirectoryBytes) return { ok: false, reason: "too-large" };
  const directory = await holdDirectory(storage, key, located.directory);
  if (!directory) return { ok: false, reason: "missing" };

  const { archiveName } = splitObjectName(rule.objectName);
  let files = 0;
  let nameBytes = 0;
  let everyFileUnderTop = true;
  const surveyed = await readRecords(storage, key, directory, (record) => {
    const name = fileName(record);
    if (name === null) return;
    files++;
    everyFileUnderTop &&= underTop(name, archiveName);
    nameBytes += encoder.encode(mountedName(name, archiveName, false) ?? "").byteLength;
  });
  if (!surveyed.ok) return { ok: false, reason: surveyed.reason === "changed" ? "missing" : surveyed.reason };
  const identity: TableIdentity = { ...rule, size, etag: directory.etag ?? null };
  if (surveyed.count > limits.maxEntries || files * RECORD_BYTES + nameBytes > limits.maxTableBytes) {
    return { ok: false, reason: "too-large" };
  }

  // Dropping the top folder only shortens a name, so `nameBytes` still bounds them.
  const strip = stripsTop(rule.strip, everyFileUnderTop);
  const writer = createTableWriter({ identity, dataEnd: directory.offset, files, nameBytes });
  const read = await readRecords(storage, key, directory, (record) => {
    const raw = fileName(record);
    const name = raw === null ? null : mountedName(raw, archiveName, strip);
    if (name === null || name === rule.objectName || !parseObjectKey(keyIn(rule.folder, name)) || !toArchivePath(name) || NOT_IN_XML.test(name)) return;
    if (![record.size, record.compressedSize, record.localHeaderOffset].every(Number.isSafeInteger)) return;
    writer.add(encoder.encode(name), {
      size: record.size,
      compressedSize: record.compressedSize,
      crc32: record.crc32,
      method: record.method,
      flags: record.flags,
      localHeaderOffset: record.localHeaderOffset,
      cdNameLength: record.rawName.byteLength,
      cdExtraLength: record.extraLength,
      cdNameCrc: crc32(record.rawName),
    });
  });
  if (!read.ok) return { ok: false, reason: read.reason === "changed" ? "missing" : read.reason };
  return { ok: true, bytes: writer.finish() };
}

function fileName(record: CdRecord): string | null {
  if (record.directory) return null;
  const name = zipEntryName(record.rawName);
  return isMeta(name) ? null : name;
}
