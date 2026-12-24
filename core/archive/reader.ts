import type { FileStorage } from "../asset/repository";
import type { ArchiveCache, Built } from "./cache";
import { contentTypeOf } from "./content-type";
import { createLocatorBuilder } from "./locator";
import { createSurvey, createTableBuilder, listedPath, tableBytes, type TableEntry } from "./table";
import { memoryView, scanView, type TableView } from "./views";
import { locateDirectory, readAll, readRecords, type Directory, type DirectoryRefusal, type RecordsRead } from "./zip/directory";

const MIB = 1024 * 1024;
/** Held as a sorted table up to this size, and as a locator above it. A Worker isolate has 128 MiB for everything. */
const MEMORY_TABLE_LIMIT = 32 * MIB;
/** Kept between the two passes of a build up to this size, and read twice above it. */
const HELD_DIRECTORY_LIMIT = 8 * MIB;
const MAX_DIRECTORY = 128 * MIB;
const DEFAULT_LIMIT = 1000;
const MAX_LIMIT = 10_000;
const STORED = 0;
const DEFLATE = 8;
const ENCRYPTED = 0x1;

/**
 * A path inside an archive as Serve exposes it: UTF-8, `/`-separated, no
 * leading slash, no `.` or `..` segments, root prefix already stripped. The
 * same string the extractor uses after `files/`.
 */
export type ArchivePath = string & { readonly __brand: "ArchivePath" };

export function toArchivePath(raw: string): ArchivePath | null {
  if (raw === "" || raw.includes("\\")) return null;
  const segments = raw.split("/");
  return segments.every((s) => s !== "" && s !== "." && s !== "..") ? (raw as ArchivePath) : null;
}

export interface ArchiveSource {
  key: string;
  size: number;
  /** The uploaded filename, which decides whether a lone root folder is stripped. */
  filename: string;
}

export interface ArchiveDeps {
  storage: FileStorage;
  archives: ArchiveCache;
}

export type OpenRefusal = DirectoryRefusal;
export type OpenResult = { ok: true; reader: ArchiveReader } | { ok: false; reason: OpenRefusal };

export interface ArchiveEntryInfo {
  path: ArchivePath;
  size: number;
  crc32: number;
  contentType: string;
  /** False for an entry Serve lists but cannot decode: an encrypted one, or a method other than store and deflate. */
  readable: boolean;
  unreadableReason?: "method" | "encrypted";
}

export interface ArchiveListQuery {
  prefix?: string;
  delimiter?: string;
  /** Exclusive: a key or common prefix from a previous page's `next`, or any key. */
  after?: string;
  /** 1 to 10,000; 1,000 when absent. */
  limit?: number;
}

export interface ArchiveListPage {
  entries: ArchiveEntryInfo[];
  commonPrefixes: string[];
  next?: string;
}

export interface ArchiveReader {
  /** The lone root folder stripped from every path, "" when none. */
  readonly rootPrefix: string;
  /** Records in the central directory, directories and duplicates included. */
  readonly entryCount: number;
  stat(path: ArchivePath): Promise<ArchiveEntryInfo | null>;
  list(query: ArchiveListQuery): Promise<ArchiveListPage>;
  /** Every entry under `prefix`, once each and in no promised order, for a caller that wants them all. */
  entries(prefix: string): AsyncIterable<ArchiveEntryInfo[]>;
}

/**
 * Open a zip original for in-place reads. A warm open costs no storage reads.
 * A cold one costs one tail read, plus one central directory read when the
 * directory lies outside the last MiB, or two when it is over 8 MiB. It never
 * reads extracted objects or the manifest.
 */
export async function openArchive(deps: ArchiveDeps, source: ArchiveSource): Promise<OpenResult> {
  const cacheKey = `${source.key}#${source.size}`;
  const built = await deps.archives.load(cacheKey, () =>
    buildView(deps.storage, source, () => deps.archives.evict(cacheKey)),
  );
  if (!built.ok) return built;
  return { ok: true, reader: readerOver(built.view) };
}

export async function buildView(
  storage: FileStorage,
  source: ArchiveSource,
  onStale: () => void,
  memoryLimit = MEMORY_TABLE_LIMIT,
): Promise<Built> {
  const located = await locateDirectory(storage, source.key, source.size);
  if (!located.ok) return located;
  if (located.directory.size > MAX_DIRECTORY) return { ok: false, reason: "too-large" };
  const directory = await holdDirectory(storage, source.key, located.directory);
  if (!directory) return { ok: false, reason: "missing" };

  const survey = createSurvey(source.filename);
  const surveyed = await readRecords(storage, source.key, directory, survey.observe);
  if (!surveyed.ok) return refusal(surveyed);
  const plan = survey.result();
  const { rules } = plan;

  if (tableBytes(plan) > memoryLimit) {
    const builder = createLocatorBuilder(plan.entries);
    const read = await readRecords(storage, source.key, directory, (record) => {
      const path = listedPath(record, rules);
      if (path !== null) builder.add(path, record.directoryOffset);
    });
    if (!read.ok) return refusal(read);
    const locator = builder.build();
    const streamed = { ...directory, bytesFromTail: null };
    return { ok: true, view: scanView(storage, source.key, streamed, rules, read.count, locator, onStale), bytes: locator.bytes };
  }

  const builder = createTableBuilder(plan);
  const read = await readRecords(storage, source.key, directory, builder.add);
  if (!read.ok) return refusal(read);
  return { ok: true, view: memoryView(builder.build(), read.count, rules.rootPrefix), bytes: tableBytes(plan) };
}

/** An original replaced under the read is as good as gone for this view, and like a missing one is looked at afresh next time. */
function refusal(read: Extract<RecordsRead, { ok: false }>): Built {
  return { ok: false, reason: read.reason === "changed" ? "missing" : read.reason };
}

async function holdDirectory(storage: FileStorage, key: string, directory: Directory): Promise<Directory | null> {
  if (directory.bytesFromTail || directory.size > HELD_DIRECTORY_LIMIT) return directory;
  const file = await storage.get(key, { offset: directory.offset, length: directory.size });
  return file && { ...directory, bytesFromTail: await readAll(file.body, directory.size) };
}

function readerOver(view: TableView): ArchiveReader {
  return {
    rootPrefix: view.rootPrefix,
    entryCount: view.entryCount,
    async stat(path) {
      const entry = await view.find(path);
      return entry && toInfo(entry);
    },
    async list(query) {
      const page = await view.list({
        prefix: query.prefix ?? "",
        delimiter: query.delimiter ?? "",
        after: query.after ?? "",
        limit: Math.min(Math.max(Math.trunc(query.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT),
      });
      return { entries: page.entries.map(toInfo), commonPrefixes: page.commonPrefixes, ...(page.next !== undefined && { next: page.next }) };
    },
    async *entries(prefix) {
      for await (const entries of view.entries({ prefix, after: "" })) yield entries.map(toInfo);
    },
  };
}

function toInfo(entry: TableEntry): ArchiveEntryInfo {
  const info: ArchiveEntryInfo = {
    path: entry.path as ArchivePath,
    size: entry.size,
    crc32: entry.crc32,
    contentType: contentTypeOf(entry.path),
    readable: true,
  };
  if (entry.flags & ENCRYPTED) return { ...info, readable: false, unreadableReason: "encrypted" };
  if (entry.method !== STORED && entry.method !== DEFLATE) return { ...info, readable: false, unreadableReason: "method" };
  return info;
}
