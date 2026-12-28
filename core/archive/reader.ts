import type { StoredFile } from "../asset/model";
import type { FileStorage } from "../asset/repository";
import { ifRangeHolds } from "../file/caching";
import { resolveRange, type RangeRequest, type ResolvedRange } from "../file/stream";
import type { ArchiveFormat } from "../../shared/api";
import type { ArchiveCache, ArchiveRefusal, Built, IndexFault } from "./cache";
import type { EntryContent } from "./content";
import { contentTypeOf } from "./content-type";
import { createLocatorBuilder } from "./locator";
import { createSurvey, createTableBuilder, listedPath, tableBytes, type EntryTable, type NameRules, type Survey, type TableEntry } from "./table";
import { openIndexedTar } from "./indexed-tar";
import { scanTar } from "./tar/scan";
import { gzipMember, GZIP_HEADER_BYTES, GZIP_TRAILER_BYTES } from "./transmux";
import { IndexUnusable, memoryView, openIndexedView, scanView, type TableView } from "./views";
import { locateDirectory, readAll, readRecords, type Directory, type DirectoryRefusal, type RecordsRead } from "./zip/directory";
import { readEntryBytes, type ArchiveObject } from "./zip/entry";

const MIB = 1024 * 1024;
/** Held as a sorted table up to this size, and as a locator above it. A Worker isolate has 128 MiB for everything. */
export const MEMORY_TABLE_LIMIT = 32 * MIB;
/** Kept between the two passes of a build up to this size, and read twice above it. */
const HELD_DIRECTORY_LIMIT = 8 * MIB;
export const MAX_DIRECTORY = 128 * MIB;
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
  index?: string;
  /** Last instant at which an upload URL can replace the original. */
  replaceableUntil?: number;
  /** The tag the archive is known by, and its index was built under, when the object at `key` is another copy of it. */
  etag?: string;
  /** The original's format, a zip when absent. */
  format?: ArchiveFormat | "tar.xz" | "tar.zst" | "7z";
  /** The repacked archive, when the index describes one. */
  pack?: string;
}

export interface ArchiveDeps {
  storage: FileStorage;
  archives: ArchiveCache;
}

export type OpenRefusal = ArchiveRefusal;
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

export type ArchiveOpenFailure = "not-found" | "unsupported-method" | "encrypted" | "corrupt" | "changed";

export type ArchiveOpenResult =
  | { ok: true; file: StoredFile; originalSize: number }
  | { ok: false; reason: ArchiveOpenFailure }
  /** The range starts past the entry. `file` describes the entry, for the headers of a 304 or a 416, and has no bytes. */
  | { ok: false; reason: "unsatisfiable"; file: StoredFile; originalSize: number };

export interface ArchiveReader {
  /** The lone root folder stripped from every path, "" when none. */
  readonly rootPrefix: string;
  /** Records in the central directory, directories and duplicates included. */
  readonly entryCount: number;
  /** The original's ETag, when the store has one. */
  readonly etag: string | undefined;
  stat(path: ArchivePath): Promise<ArchiveEntryInfo | null>;
  list(query: ArchiveListQuery): Promise<ArchiveListPage>;
  /** Every entry under `prefix` and past `after`, once each and in no promised order, for a caller that wants them all. */
  entries(prefix: string, after?: string): AsyncIterable<ArchiveEntryInfo[]>;
  /** False for a zip whose directory `entries` would read too many times. Its entries can still be opened, and `list` answers page by page. */
  listable(): Promise<boolean>;
  /** `ifRange` is the request's `If-Range`. An entry that is decoded to be served has no strong ETag for it to match. */
  open(path: ArchivePath, options?: { range?: RangeRequest | null; ifRange?: string }): Promise<ArchiveOpenResult>;
}

/**
 * A warm entry read checks the tag on its range response. Directory-only reads
 * check the original while an upload URL may still replace it.
 * A cold one with a container index reads the index head and then a page per
 * lookup. Without one a tar is read whole, and a zip costs one tail read, plus
 * one central directory read when the directory lies outside the last MiB, or
 * two when it is over 8 MiB.
 * It never reads extracted objects or the manifest.
 */
export async function openArchive(deps: ArchiveDeps, source: ArchiveSource, use: "metadata" | "entry" = "metadata"): Promise<OpenResult> {
  // A directory last seen before expiry cannot establish which upload won.
  const settled = source.replaceableUntil !== undefined && Date.now() >= source.replaceableUntil;
  const cacheKey = cacheKeyOf(source) + (settled ? "#settled" : "");
  const evict = () => deps.archives.evict(cacheKey);
  const current = use === "metadata" && source.replaceableUntil !== undefined && !settled
    ? await deps.storage.head(source.key) : undefined;
  if (current === null) {
    evict();
    return { ok: false, reason: "missing" };
  }
  const tagged = !current || !!current.etag;
  if (!tagged) evict();
  const trusted = {
    ...source, size: current?.size ?? source.size,
    index: tagged && !deps.archives.distrusted(cacheKey) ? source.index : undefined,
  };
  let builtThisRequest = false;
  const load = () => deps.archives.load(cacheKey, async () => {
    builtThisRequest = true;
    const storage = deps.archives.storage ?? deps.storage;
    const build = (input: ArchiveSource) => isZip(input) ? buildView(storage, input, evict) : buildTarView(storage, input);
    const result = await build(trusted);
    if (result.ok || current || source.replaceableUntil === undefined) return result;
    const head = await storage.head(source.key);
    return head && head.size !== source.size ? build({ ...trusted, size: head.size }) : result;
  });
  let built = await load();
  if (current?.etag && !builtThisRequest && (!built.ok || built.view.etag !== current.etag)) {
    evict();
    built = await load();
  }
  if (!settled && source.replaceableUntil !== undefined && (!built.ok || !built.view.etag)) evict();
  if (!built.ok) return built;
  const archive: ArchiveObject = { storage: deps.storage, key: source.key, dataEnd: built.view.dataEnd, etag: built.view.etag };
  const reader = readerOver(built.view, archive, source.etag ?? built.view.etag, { builtThisRequest, evict });
  if (built.view.from !== "index") return { ok: true, reader };
  return {
    ok: true,
    reader: fallingBack(reader, isZip(source), (reason, fault) => {
      console.warn(`archive: index ${source.index} for ${source.key} distrusted (${reason})`);
      // An index of another format may be written again under the same name, so it gets another chance.
      deps.archives.distrust(cacheKey, isZip(source) ? fault : "unread");
      return openArchive(deps, source, use);
    }),
  };
}

function isZip({ format }: ArchiveSource): boolean {
  return format === undefined || format === "zip";
}

/**
 * Rows that share a blob share its key, but the filename decides the root
 * prefix, and with it the index. An index that arrives makes a new key, so an
 * archive refused for want of one is looked at afresh.
 */
function cacheKeyOf(source: ArchiveSource): string {
  if (isZip(source)) return `${source.key}#${source.size}#${source.filename}#${source.index ?? ""}`;
  return JSON.stringify([source.key, source.size, source.filename, source.format, source.index, source.pack]);
}

async function buildTarView(storage: FileStorage, source: ArchiveSource): Promise<Built> {
  const { key, size, filename, format, index, pack, etag } = source;
  if (index) {
    const indexed = await openIndexedTar(storage, { key, size, format: format!, index, pack, etag });
    if (indexed.ok) return indexed;
    console.warn(`archive: index ${index} for ${key} not used (${indexed.reason})`);
  }
  if (format !== "tar" && format !== "tar.gz") return { ok: false, reason: "not-indexed" };
  return scanTar(storage, { key, size, filename, format });
}

/**
 * A zip answers from its directory as soon as a read of its index fails. For
 * other formats that is often no answer, so the request fails instead.
 */
function fallingBack(indexed: ArchiveReader, afterFailedRead: boolean, reopen: (reason: string, fault: IndexFault) => Promise<OpenResult>): ArchiveReader {
  const givesUp = (e: unknown): e is IndexUnusable => e instanceof IndexUnusable && (afterFailedRead || e.fault !== "unread");
  const guarded = async <T, F = T>(answer: () => Promise<T>, fallback: (reader: ArchiveReader) => Promise<F>): Promise<T | F> => {
    try {
      return await answer();
    } catch (e) {
      if (!givesUp(e)) throw e;
      const opened = await reopen(e.message, e.fault);
      if (!opened.ok) throw new Error(`archive is not readable from its central directory (${opened.reason})`);
      return fallback(opened.reader);
    }
  };
  return {
    rootPrefix: indexed.rootPrefix,
    entryCount: indexed.entryCount,
    etag: indexed.etag,
    stat: (path) => guarded(() => indexed.stat(path), (reader) => reader.stat(path)),
    list: (query) => guarded(() => indexed.list(query), (reader) => reader.list(query)),
    async *entries(prefix, after = "") {
      let reached = after;
      const batches = indexed.entries(prefix, after)[Symbol.asyncIterator]();
      for (;;) {
        const next = await guarded(() => batches.next(), async (reader) => {
          if (!(await reader.listable())) throw new Error("archive is not listable from its central directory");
          return reader.entries(prefix, reached);
        });
        if (Symbol.asyncIterator in next) return yield* next;
        if (next.done) return;
        yield next.value;
        // An index lists by path, so the entries still to come are the ones past the last of these.
        reached = next.value.at(-1)?.path ?? reached;
      }
    },
    listable: () => guarded(() => indexed.listable(), (reader) => reader.listable()),
    async open(path, options) {
      let reason: string;
      let fault: IndexFault = "damaged";
      try {
        const read = await indexed.open(path, options);
        if (read.ok || (read.reason !== "changed" && read.reason !== "corrupt")) return read;
        reason = `entry read for ${path} was ${read.reason}`;
      } catch (e) {
        if (!givesUp(e)) throw e;
        reason = e.message;
        fault = e.fault;
      }
      const reopened = await reopen(reason, fault);
      return reopened.ok ? reopened.reader.open(path, options) : { ok: false, reason: "changed" };
    },
  };
}

export async function buildView(
  storage: FileStorage,
  source: ArchiveSource,
  onStale: () => void,
  memoryLimit = MEMORY_TABLE_LIMIT,
): Promise<Built> {
  if (source.index) {
    const indexed = await openIndexedView(storage, source.index, source);
    if (indexed.ok) return indexed;
    console.warn(`archive: index ${source.index} for ${source.key} not used (${indexed.reason})`);
  }

  const located = await locateDirectory(storage, source.key, source.size);
  if (!located.ok) return located;
  if (located.directory.size > MAX_DIRECTORY) return { ok: false, reason: "too-large" };
  const directory = await holdDirectory(storage, source.key, located.directory);
  if (!directory) return { ok: false, reason: "missing" };

  const surveyed = await surveyDirectory(storage, source, directory);
  if (!surveyed.ok) return surveyed;
  const { plan } = surveyed;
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

  const read = await directoryTable(storage, source, directory, surveyed);
  if (!read.ok) return read;
  return { ok: true, view: memoryView(read.table, read.directoryRecordCount, rules.rootPrefix, directory), bytes: tableBytes(plan) };
}

type Refusal = { ok: false; reason: DirectoryRefusal };
type Surveyed = { ok: true; plan: Survey; count: number };

/** The first pass of every read of a directory: how its names decode, and how much its table will take. */
export async function surveyDirectory(
  storage: FileStorage,
  source: ArchiveSource,
  directory: Directory,
): Promise<Surveyed | Refusal> {
  const survey = createSurvey(source.filename);
  const read = await readRecords(storage, source.key, directory, survey.observe);
  return read.ok ? { ok: true, plan: survey.result(), count: read.count } : refusal(read);
}

export async function directoryTable(
  storage: FileStorage,
  source: ArchiveSource,
  directory: Directory,
  known?: Surveyed,
): Promise<{ ok: true; table: EntryTable; rules: NameRules; directoryRecordCount: number } | Refusal> {
  const surveyed = known ?? (await surveyDirectory(storage, source, directory));
  if (!surveyed.ok) return surveyed;
  const builder = createTableBuilder(surveyed.plan);
  const read = await readRecords(storage, source.key, directory, builder.add);
  if (!read.ok) return refusal(read);
  return { ok: true, table: builder.build(), rules: surveyed.plan.rules, directoryRecordCount: read.count };
}

/** An original replaced under the read is as good as gone for this view, and like a missing one is looked at afresh next time. */
function refusal(read: Extract<RecordsRead, { ok: false }>): Refusal {
  return { ok: false, reason: read.reason === "changed" ? "missing" : read.reason };
}

export async function holdDirectory(storage: FileStorage, key: string, directory: Directory): Promise<Directory | null> {
  if (directory.bytesFromTail || directory.size > HELD_DIRECTORY_LIMIT) return directory;
  const file = await storage.get(key, { offset: directory.offset, length: directory.size });
  return file && { ...directory, bytesFromTail: await readAll(file.body, directory.size) };
}

function readerOver(view: TableView, archive: ArchiveObject, archiveEtag: string | undefined, cached: { builtThisRequest: boolean; evict: () => void }): ArchiveReader {
  const stale = (): ArchiveOpenResult => {
    cached.evict();
    return { ok: false, reason: "changed" };
  };
  return {
    rootPrefix: view.rootPrefix,
    entryCount: view.entryCount,
    etag: archiveEtag,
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
    async *entries(prefix, after = "") {
      for await (const entries of view.entries({ prefix, after })) yield entries.map(toInfo);
    },
    listable: () => view.listable(),
    async open(path, options) {
      const entry = await view.find(path);
      if (!entry) return { ok: false, reason: "not-found" };
      const info = toInfo(entry);
      if (!info.readable) return { ok: false, reason: info.unreadableReason === "encrypted" ? "encrypted" : "unsupported-method" };
      if (!sizesAgree(entry)) return { ok: false, reason: "corrupt" };
      const etag = entryEtag(archiveEtag, entry);
      const servedAsStored = entry.size === 0 || (view.content ? !(await mayBeGzip(view.content, entry, options)) : entry.method === STORED);
      const ranged = ifRangeHolds(options?.ifRange, servedAsStored ? etag : undefined);
      const part = resolveRange((ranged && options?.range) || null, entry.size);
      if (view.content) {
        const read = await openContent(view.content, entry, part, { contentType: info.contentType, etag });
        return read ?? stale();
      }
      const describe = (body: ReadableStream<Uint8Array>): StoredFile => servedAsStored
        ? { body, size: entry.size, contentType: info.contentType, etag }
        : {
            body,
            size: GZIP_HEADER_BYTES + entry.compressedSize + GZIP_TRAILER_BYTES,
            contentType: info.contentType,
            contentEncoding: "gzip",
            etag,
          };
      if (part.kind === "unsatisfiable") {
        return { ok: false, reason: "unsatisfiable", file: describe(new Blob([]).stream()), originalSize: entry.size };
      }
      if (entry.size === 0) return { ok: true, file: describe(new Blob([]).stream()), originalSize: 0 };

      const range = entry.method === STORED && part.kind === "part" ? { offset: part.offset, length: part.length } : null;
      const read = await readEntryBytes(archive, entry, range ?? undefined);
      if (!read.ok) {
        if (read.reason === "corrupt" || (read.reason === "mismatch" && cached.builtThisRequest)) return { ok: false, reason: "corrupt" };
        return stale();
      }

      const file = entry.method === STORED
        ? { ...describe(read.body), ...(range && { range: { ...range, totalSize: entry.size } }) }
        : describe(gzipMember(read.body, entry.crc32, entry.size));
      return { ok: true, file, originalSize: entry.size };
    },
  };
}

/** Looked up only for a request that depends on it. */
async function mayBeGzip(content: EntryContent, entry: TableEntry, options: { ifRange?: string } | undefined): Promise<boolean> {
  return options?.ifRange !== undefined && content.sentAsGzip(entry);
}

/** Null when the data is gone or replaced. */
async function openContent(
  content: EntryContent,
  entry: TableEntry,
  part: ResolvedRange,
  { contentType, etag }: { contentType: string; etag: string },
): Promise<ArchiveOpenResult | null> {
  const { size } = entry;
  if (part.kind === "unsatisfiable" || size === 0) {
    const file = { body: new Blob([]).stream(), size, contentType, etag };
    return part.kind === "unsatisfiable" ? { ok: false, reason: "unsatisfiable", file, originalSize: size } : { ok: true, file, originalSize: size };
  }
  const span = part.kind === "part" ? { offset: part.offset, length: part.length } : null;
  const read = await content.open(entry, span);
  if (!read.ok) return null;
  const { body, gzipBytes, partOfGzip } = read;
  if (gzipBytes !== undefined) return { ok: true, file: { body, size: gzipBytes, contentType, contentEncoding: "gzip", etag }, originalSize: size };
  // The whole entry goes out as gzip under this etag, so its decoded bytes only match it weakly.
  const decodedEtag = partOfGzip ? `W/${etag}` : etag;
  return { ok: true, file: { body, size, contentType, etag: decodedEtag, ...(span && { range: { ...span, totalSize: size } }) }, originalSize: size };
}

/** How much more than twice its size a deflate entry may take up. Blocks that decode to nothing cost as much to read as any others. */
const MAX_DEFLATE_WASTE = 1024 * 1024;

/** A stored entry's bytes are its data, and deflate never encodes a non-empty entry in zero bytes. */
function sizesAgree(entry: TableEntry): boolean {
  if (entry.method === STORED) return entry.compressedSize === entry.size;
  if (entry.compressedSize > 2 * entry.size + MAX_DEFLATE_WASTE) return false;
  return entry.compressedSize > 0 || entry.size === 0;
}

function entryEtag(archiveEtag: string | undefined, entry: TableEntry): string {
  const crc = entry.crc32.toString(16).padStart(8, "0");
  const original = archiveEtag?.replace(/^W\//, "").replace(/"/g, "");
  return original ? `"${original}-${crc}"` : `"${crc}-${entry.size.toString(16)}"`;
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
