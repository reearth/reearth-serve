import type { FileStorage } from "../asset/repository";
import type { IndexFault } from "./cache";
import type { EntryContent } from "./content";
import { createPageCache } from "./page-cache";
import { INDEX_HEAD_BYTES, MAX_PAGE_BYTES, readFence, readHeader, readPage, type IndexFence, type IndexRejection, type PageRef } from "./index-format";
import type { Locator } from "./locator";
import type { ArchiveSource } from "./reader";
import { createSingleFlight } from "./single-flight";
import { parseRecord, readAll, readRecordBytes, readRecords, recordBatches, type CdRecord, type Directory } from "./zip/directory";
import { compare, entryAt, lowerBound, upperBound, listedPath, nameAt, toEntry, type EntryTable, type NameRules, type TableEntry } from "./table";

export interface ListQuery {
  prefix: string;
  delimiter: string;
  after: string;
  limit: number;
}

export interface ListResult {
  entries: TableEntry[];
  commonPrefixes: string[];
  next?: string;
}

export interface EntriesQuery {
  prefix: string;
  after: string;
}

/**
 * What both views answer, identically, except for where a page ends early
 * because its names are long. A listing is in UTF-8 byte order with
 * S3 ListObjectsV2 semantics: `after` is exclusive, a common prefix equal to
 * `after` was already returned, and `next` is the last key or common prefix
 * of a page when more remain.
 */
export interface TableView {
  readonly entryCount: number;
  readonly etag: string | undefined;
  readonly dataEnd: number;
  readonly rootPrefix: string;
  readonly from: "directory" | "index";
  /** Where entries have their data, when they are not the records of a zip. */
  readonly content?: EntryContent;
  find(path: string): Promise<TableEntry | null>;
  list(query: ListQuery): Promise<ListResult>;
  /**
   * Every entry under `prefix` and past `after`, once each, in whichever order
   * the view reads fastest: by path from the table, as in the directory from a
   * scan, which takes one pass where `list` takes one per page.
   */
  entries(query: EntriesQuery): AsyncIterable<TableEntry[]>;
  /** Whether `entries` stays within the passes it may take, asked before anything is answered. */
  listable(): Promise<boolean>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

const MAX_CANDIDATE_READS = 8;
const PAGE_NAME_BYTES = 8 * 1024 * 1024;
const ENTRIES_PAGE = 10_000;
/** A batch of entries is held several times over: as names, as entries and as what its reader makes of it. */
const ENTRIES_NAME_BYTES = 1024 * 1024;
const HELD_ENTRY_BYTES = 16 * 1024 * 1024;
const ENTRY_OVERHEAD = 200;
const heldCost = (pathLength: number) => pathLength * 2 + ENTRY_OVERHEAD;
/** What `entries` reads of a directory at most. More is needed only when very many records are replaced by later ones. */
const MAX_LISTING_PASSES = 4;
const PASS_SILENCE_MS = 2_000;
/**
 * What a listing reads of an index at once, and holds until it has gone through
 * it. While the next run is read, every listing under way may hold twice this,
 * as read and as pages, and the page it is on. A page larger than this is read
 * alone and held whole.
 */
const INDEX_RUN_BYTES = MAX_PAGE_BYTES / 8;

async function* entriesByPath(sorted: SortedEntries, { prefix, after }: EntriesQuery): AsyncGenerator<TableEntry[]> {
  for (;;) {
    const page = await listIn(sorted, { prefix, delimiter: "", after, limit: ENTRIES_PAGE }, ENTRIES_NAME_BYTES);
    yield page.entries;
    if (page.next === undefined) return;
    after = page.next;
  }
}

interface SortedEntries {
  readonly count: number;
  tableAt(i: number): Promise<{ table: EntryTable; start: number }>;
  lowerBound(key: Uint8Array): Promise<number>;
  upperBound(key: Uint8Array): Promise<number>;
  /** For one walk through up to `limit` of the entries under `prefix`. May leave out the entries past the prefix. */
  ahead(prefix: Uint8Array, limit: number): SortedEntries;
}

type ViewFields = Pick<TableView, "entryCount" | "etag" | "dataEnd" | "rootPrefix" | "from" | "content">;

function sortedView(sorted: SortedEntries, fields: ViewFields): TableView {
  return {
    ...fields,
    find: (path) => findIn(sorted, path),
    list: (query) => listIn(sorted, query, PAGE_NAME_BYTES),
    entries: (query) => entriesByPath(sorted, query),
    listable: async () => true,
  };
}

async function findIn(sorted: SortedEntries, path: string): Promise<TableEntry | null> {
  const key = encoder.encode(path);
  const i = await sorted.lowerBound(key);
  if (i >= sorted.count) return null;
  const { table, start } = await sorted.tableAt(i);
  return compare(nameAt(table, i - start), key) === 0 ? entryAt(table, i - start) : null;
}

async function listIn(all: SortedEntries, query: ListQuery, maxNameBytes: number): Promise<ListResult> {
  const prefix = encoder.encode(query.prefix);
  const delimiter = encoder.encode(query.delimiter);
  const result: ListResult = { entries: [], commonPrefixes: [] };
  const after = encoder.encode(query.after);
  // With a delimiter the next key may lie anywhere past the ones it folds away.
  const sorted = query.delimiter ? all : all.ahead(prefix, query.limit);
  let i = query.after && compare(after, prefix) >= 0 ? await sorted.upperBound(after) : await sorted.lowerBound(prefix);
  let at: Awaited<ReturnType<SortedEntries["tableAt"]>> | null = null;
  let last = "";
  let nameBytes = 0;
  const full = () => result.entries.length + result.commonPrefixes.length === query.limit || nameBytes >= maxNameBytes;
  while (i < sorted.count) {
    if (!at || i >= at.start + at.table.count) at = await sorted.tableAt(i);
    const { table, start } = at;
    const name = nameAt(table, i - start);
    if (!startsWith(name, prefix)) break;
    const split = delimiter.byteLength > 0 ? indexOf(name, delimiter, prefix.byteLength) : -1;
    const common = split >= 0 ? name.subarray(0, split + delimiter.byteLength) : null;
    if (common) {
      i = await sorted.lowerBound(successor(common));
      const value = decoder.decode(common);
      if (value === query.after) continue;
      if (full()) return { ...result, next: last };
      result.commonPrefixes.push(value);
      nameBytes += common.byteLength;
      last = value;
      continue;
    }
    if (full()) return { ...result, next: last };
    nameBytes += name.byteLength;
    const entry = entryAt(table, i++ - start);
    result.entries.push(entry);
    last = entry.path;
  }
  return result;
}

export function memoryView(
  table: EntryTable,
  entryCount: number,
  rootPrefix: string,
  directory: Pick<Directory, "offset" | "etag">,
  content?: EntryContent,
): TableView {
  const whole = { table, start: 0 };
  const sorted: SortedEntries = {
    count: table.count,
    tableAt: async () => whole,
    lowerBound: async (key) => lowerBound(table, key),
    upperBound: async (key) => upperBound(table, key),
    ahead: () => sorted,
  };
  return sortedView(
    sorted,
    { entryCount, etag: directory.etag, dataEnd: directory.offset, rootPrefix, from: "directory", ...(content && { content }) },
  );
}

export class IndexUnusable extends Error {
  constructor(
    message: string,
    readonly fault: IndexFault,
  ) {
    super(message);
  }
}

export type IndexedOpen = { ok: true; view: TableView; bytes: number } | { ok: false; reason: IndexRejection | "missing" | "unreadable" };

export async function openIndexedView(storage: FileStorage, key: string, source: Pick<ArchiveSource, "key" | "size" | "etag">): Promise<IndexedOpen> {
  let opened: Awaited<ReturnType<typeof readIndexHead>>;
  try {
    opened = await readIndexHead(storage, key, source);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (!opened.ok) return opened;
  const { header, rootPrefix, pages } = opened.fence;
  const fields = { entryCount: header.directoryRecordCount, etag: opened.etag, dataEnd: header.directory.offset, rootPrefix };
  return { ok: true, view: indexedView(storage, key, { ...header, pages }, fields), bytes: header.fenceEnd + MAX_PAGE_BYTES };
}

async function readIndexHead(
  storage: FileStorage,
  key: string,
  source: Pick<ArchiveSource, "key" | "size" | "etag">,
): Promise<{ ok: true; fence: IndexFence; etag: string | undefined } | { ok: false; reason: IndexRejection | "missing" }> {
  const [original, first] = await Promise.all([storage.head(source.key), readObject(storage, key, 0, INDEX_HEAD_BYTES)]);
  if (!first) return { ok: false, reason: "missing" };
  if (!original || original.size !== source.size) return { ok: false, reason: "size" };
  const { objectSize } = first;
  const head = readHeader(first.bytes, { sourceSize: source.size, sourceEtag: source.etag ?? original.etag, objectSize });
  if (!head.ok) return head;
  const upToFence = await readUpTo(storage, key, first.bytes, head.header.fenceEnd);
  if (!upToFence.ok) return upToFence;
  const fence = readFence(upToFence.bytes, head.header, objectSize);
  return fence.ok ? { ...fence, etag: original.etag } : fence;
}

/** The object's bytes up to `end`, given its first ones: read with INDEX_HEAD_BYTES, so fewer than that is all of it. */
export async function readUpTo(
  storage: FileStorage,
  key: string,
  first: Uint8Array,
  end: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: "truncated" | "missing" }> {
  if (end <= first.byteLength) return { ok: true, bytes: first };
  if (first.byteLength < INDEX_HEAD_BYTES) return { ok: false, reason: "truncated" };
  const rest = await readObject(storage, key, first.byteLength, end - first.byteLength);
  if (!rest) return { ok: false, reason: "missing" };
  const bytes = new Uint8Array(first.byteLength + rest.bytes.byteLength);
  bytes.set(first);
  bytes.set(rest.bytes, first.byteLength);
  return { ok: true, bytes };
}

export async function readObject(storage: FileStorage, key: string, offset: number, length: number): Promise<{ bytes: Uint8Array; objectSize: number } | null> {
  const file = await storage.get(key, { offset, length });
  return file && { bytes: await readAll(file.body, length), objectSize: file.range?.totalSize ?? file.size };
}

/** An index's entry pages as a view. `accepts` holds the checks of one index version beyond those every page gets. */
export function indexedView(
  storage: FileStorage,
  key: string,
  { pages, count, pageEntries }: { pages: PageRef[]; count: number; pageEntries: number },
  fields: Omit<ViewFields, "from">,
  accepts: (table: EntryTable) => boolean = () => true,
): TableView {
  const load = async (p: number, last: number): Promise<[EntryTable, ...EntryTable[]]> => {
    const { offset } = pages[p];
    const endOf = (page: PageRef) => page.offset + page.length - offset;
    let end = p + 1;
    while (end <= last && endOf(pages[end]) <= INDEX_RUN_BYTES) end++;
    const tables: EntryTable[] = [];
    try {
      const read = await readObject(storage, key, offset, endOf(pages[end - 1]));
      for (const page of read ? pages.slice(p, end) : []) {
        // Copied, or one page still held would hold the bytes of all of them.
        const bytes = end === p + 1 ? read!.bytes : read!.bytes.slice(page.offset - offset, endOf(page));
        const table = readPage(bytes, page, fields.dataEnd);
        // A bad page past the first is refused when its turn comes.
        if (!table || !accepts(table)) break;
        tables.push(table);
      }
    } catch (e) {
      throw new IndexUnusable(`index ${key} page ${p} is unreadable: ${e instanceof Error ? e.message : String(e)}`, "unread");
    }
    const [first, ...rest] = tables;
    if (!first) throw new IndexUnusable(`index ${key} page ${p} is missing or fails its CRC-32 or its structure checks`, "damaged");
    return [first, ...rest];
  };
  const page = createPageCache({ load, bytesOf: (p) => pages[p].length, maxBytes: MAX_PAGE_BYTES });
  const pageOf = (key: Uint8Array): number => {
    let lo = 0;
    let hi = pages.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compare(pages[mid].firstName, key) > 0) hi = mid;
      else lo = mid + 1;
    }
    return Math.max(0, lo - 1);
  };
  const reading = (count: number, tableOf: (p: number) => Promise<EntryTable>): SortedEntries => {
    const bound = (search: (table: EntryTable, key: Uint8Array) => number) => async (key: Uint8Array) => {
      if (pages.length === 0) return 0;
      const p = pageOf(key);
      return p * pageEntries + search(await tableOf(p), key);
    };
    return {
      count,
      tableAt: async (i) => {
        const p = Math.floor(i / pageEntries);
        return { table: await tableOf(p), start: p * pageEntries };
      },
      lowerBound: bound(lowerBound),
      upperBound: bound(upperBound),
      ahead: (prefix, limit) => {
        const last = prefix.byteLength > 0 ? pageOf(successor(prefix)) : pages.length - 1;
        let end: number | undefined;
        let run: { from: number; tables: EntryTable[] } = { from: 0, tables: [] };
        return reading(Math.min(count, (last + 1) * pageEntries), async (p) => {
          end ??= Math.min(last, p + Math.ceil(limit / pageEntries));
          if (!run.tables[p - run.from]) {
            // Let go before the next is read, not after.
            run = { from: p, tables: [] };
            run.tables = await page(p, end);
          }
          return run.tables[p - run.from];
        });
      },
    };
  };

  return sortedView(reading(count, async (p) => (await page(p))[0]), { ...fields, from: "index" });
}

export function scanView(
  storage: FileStorage,
  key: string,
  directory: Directory,
  rules: NameRules,
  entryCount: number,
  locator: Locator,
  onStale: () => void,
): TableView {
  const changed = () => {
    onStale();
    return new Error(`archive ${key} changed after its central directory was read`);
  };
  const pass = async (visit: (path: string, record: CdRecord) => void): Promise<void> => {
    const read = await readRecords(storage, key, directory, (record) => {
      const path = listedPath(record, rules);
      if (path !== null) visit(path, record);
    });
    if (!read.ok) throw changed();
  };

  const scanFor = async (path: string): Promise<TableEntry | null> => {
    let found: TableEntry | null = null;
    await pass((p, record) => {
      if (p === path) found = toEntry(p, record);
    });
    return found;
  };

  const batches = async function* (): AsyncGenerator<CdRecord[]> {
    const read = yield* recordBatches(storage, key, directory);
    if (!read.ok) throw changed();
  };

  /** A pass is the last one when what waits fits the limit, and settles at least half of the limit when it does not. */
  const fewPasses = async (): Promise<boolean> => {
    if (locator.shadowed * heldCost(locator.longestPath) <= HELD_ENTRY_BYTES) return true;
    const waiting = new Map<number, number>();
    let held = 0;
    let fits = true;
    let total = 0;
    await pass((path, { directoryOffset }) => {
      const last = lastCandidate(locator, path);
      if (last === null || last < directoryOffset) throw changed();
      if (last > directoryOffset) {
        const cost = heldCost(path.length);
        total += cost;
        if (!fits) return;
        waiting.set(last, (waiting.get(last) ?? 0) + cost);
        held += cost;
        if (held <= HELD_ENTRY_BYTES) return;
        fits = false;
        waiting.clear();
      } else if (fits) {
        held -= waiting.get(last) ?? 0;
        waiting.delete(last);
      }
    });
    return fits || 1 + Math.ceil((total - HELD_ENTRY_BYTES) / (HELD_ENTRY_BYTES / 2)) <= MAX_LISTING_PASSES;
  };
  let listable: boolean | null = null;
  const checks = createSingleFlight<"listable", boolean>(PASS_SILENCE_MS);

  return {
    entryCount,
    etag: directory.etag,
    dataEnd: directory.offset,
    rootPrefix: rules.rootPrefix,
    from: "directory",
    async find(path) {
      let reads = 0;
      for (const at of locator.candidates(path)) {
        if (++reads > MAX_CANDIDATE_READS) return scanFor(path);
        const { bytes, etag } = await readRecordBytes(storage, key, directory.offset + at, directory.offset + directory.size);
        const record = parseRecord(bytes, at, directory.baseOffset);
        if (!record || (directory.etag && etag && etag !== directory.etag)) throw changed();
        if (listedPath(record, rules) === path) return toEntry(path, record);
      }
      return null;
    },
    async list(query) {
      const after = query.after ? encoder.encode(query.after) : null;
      const items = new Map<string, { key: Uint8Array; entry: TableEntry | null }>();
      let ceiling: Uint8Array | null = null;
      let more = false;
      let held = 0;
      const pageOf = () => {
        const sorted = [...items.entries()].sort(([, a], [, b]) => compare(a.key, b.key));
        let bytes = 0;
        let end = 0;
        while (end < sorted.length && end < query.limit && (end === 0 || bytes < PAGE_NAME_BYTES)) bytes += sorted[end++][1].key.byteLength;
        return sorted.slice(0, end);
      };
      const prune = () => {
        const kept = pageOf();
        items.clear();
        held = 0;
        for (const [k, v] of kept) {
          items.set(k, v);
          held += v.key.byteLength;
        }
        ceiling = kept[kept.length - 1][1].key;
        more = true;
      };

      await pass((path, record) => {
        if (!path.startsWith(query.prefix)) return;
        if (after && compare(encoder.encode(path), after) <= 0) return;
        const split = query.delimiter ? path.indexOf(query.delimiter, query.prefix.length) : -1;
        const common = split >= 0 ? path.slice(0, split + query.delimiter.length) : null;
        if (common !== null && common === query.after) return;
        const id = common ?? path;
        const key = encoder.encode(id);
        if (ceiling && compare(key, ceiling) > 0) {
          more = true;
          return;
        }
        if (!items.has(id)) held += key.byteLength;
        items.set(id, { key, entry: common === null ? toEntry(path, record) : null });
        if (items.size > query.limit * 2 + 1024 || held > PAGE_NAME_BYTES * 2) prune();
      });

      const page = pageOf();
      if (page.length < items.size) more = true;
      const result: ListResult = { entries: [], commonPrefixes: [] };
      for (const [id, { entry }] of page) {
        if (entry) result.entries.push(entry);
        else result.commonPrefixes.push(id);
      }
      if (more && page.length > 0) result.next = page[page.length - 1][0];
      return result;
    },
    async *entries({ prefix, after }) {
      const floor = after ? encoder.encode(after) : null;
      const wanted = (path: string) => path.startsWith(prefix) && (!floor || compare(encoder.encode(path), floor) > 0);
      let settled = -1;
      for (let passes = 0; settled < directory.size; passes++) {
        if (passes === MAX_LISTING_PASSES) throw new Error(`archive ${key} takes too many reads of its central directory to list`);
        const undecided = createUndecided(directory.size);
        for await (const records of batches()) {
          const ready: TableEntry[] = [];
          for (const record of records) {
            const path = listedPath(record, rules);
            if (path === null) continue;
            const last = lastCandidate(locator, path);
            if (last === null || last < record.directoryOffset) throw changed();
            if (last <= settled || last > undecided.bound()) continue;
            const entry = wanted(path) ? toEntry(path, record) : null;
            if (last > record.directoryOffset) {
              if (entry) undecided.hold(last, entry);
              continue;
            }
            for (const other of undecided.settle(last, path)) ready.push(other);
            if (entry) ready.push(entry);
          }
          yield ready;
        }
        settled = undecided.bound();
      }
    },
    listable: () => checks.run("listable", { known: () => listable, work: fewPasses, keep: (value) => void (listable = value) }),
  };
}

function lastCandidate(locator: Locator, path: string): number | null {
  for (const offset of locator.candidates(path)) return offset;
  return null;
}

/**
 * Entries that a later record may replace: the locator knows a later one with
 * the same hash, which is either the same path again or, rarely, another path.
 * The last record with that hash settles all of them. When too many wait at
 * once, those settled furthest on are let go and `bound` comes down, and the
 * caller takes another pass for what lies past it. What stays is at least half
 * the limit in bytes, so the passes are few whatever the sizes of the names.
 */
function createUndecided(end: number) {
  const groups = new Map<number, Map<string, TableEntry>>();
  let bound = end;
  let held = 0;
  const release = (last: number): TableEntry[] => {
    const entries = [...(groups.get(last)?.values() ?? [])];
    groups.delete(last);
    for (const { path } of entries) held -= heldCost(path.length);
    return entries;
  };
  return {
    bound: () => bound,
    hold(last: number, entry: TableEntry): void {
      const group = groups.get(last) ?? new Map<string, TableEntry>();
      groups.set(last, group);
      if (!group.has(entry.path)) held += heldCost(entry.path.length);
      group.set(entry.path, entry);
      if (held <= HELD_ENTRY_BYTES || groups.size === 1) return;
      let kept = 0;
      for (const at of [...groups.keys()].sort((a, b) => a - b)) {
        if (kept >= HELD_ENTRY_BYTES / 2) {
          release(at);
          continue;
        }
        bound = at;
        for (const path of groups.get(at)!.keys()) kept += heldCost(path.length);
      }
    },
    /** The entries settled by the record at `last`, less the one its own path replaces. */
    settle: (last: number, path: string): TableEntry[] => release(last).filter((entry) => entry.path !== path),
  };
}

function startsWith(name: Uint8Array, prefix: Uint8Array): boolean {
  if (name.byteLength < prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i++) if (name[i] !== prefix[i]) return false;
  return true;
}

function indexOf(name: Uint8Array, needle: Uint8Array, from: number): number {
  outer: for (let i = from; i + needle.byteLength <= name.byteLength; i++) {
    for (let j = 0; j < needle.byteLength; j++) if (name[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** The smallest byte string greater than every string that starts with `prefix`. UTF-8 never holds 0xff, so the last byte can always be bumped. */
function successor(prefix: Uint8Array): Uint8Array {
  const next = prefix.slice();
  next[next.byteLength - 1]++;
  return next;
}
