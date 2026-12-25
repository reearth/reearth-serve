import type { FileStorage } from "../asset/repository";
import type { IndexFault } from "./cache";
import { createSingleFlight } from "./single-flight";
import { INDEX_HEAD_BYTES, MAX_PAGE_BYTES, readFence, readHeader, readPage, type IndexFence, type IndexRejection } from "./index-format";
import type { ArchiveSource } from "./reader";
import type { Locator } from "./locator";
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
 * What both views answer, identically, except that a page of the scan view
 * may end early when its names are long. A listing is in UTF-8 byte order with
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
  find(path: string): Promise<TableEntry | null>;
  list(query: ListQuery): Promise<ListResult>;
  /**
   * Every entry under `prefix` and past `after`, once each, in whichever order
   * the view reads fastest: by path from the table, as in the directory from a
   * scan, which takes one pass where `list` takes one per page.
   */
  entries(query: EntriesQuery): AsyncIterable<TableEntry[]>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

const MAX_CANDIDATE_READS = 8;
const PAGE_NAME_BYTES = 8 * 1024 * 1024;
const ENTRIES_PAGE = 10_000;
const HELD_ENTRY_BYTES = 16 * 1024 * 1024;
const ENTRY_OVERHEAD = 200;

async function* entriesByPath(list: TableView["list"], { prefix, after }: EntriesQuery): AsyncGenerator<TableEntry[]> {
  for (;;) {
    const page = await list({ prefix, delimiter: "", after, limit: ENTRIES_PAGE });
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
}

function sortedView(sorted: SortedEntries, fields: Pick<TableView, "entryCount" | "etag" | "dataEnd" | "rootPrefix" | "from">): TableView {
  const list = (query: ListQuery) => listIn(sorted, query);
  return { ...fields, find: (path) => findIn(sorted, path), list, entries: (query) => entriesByPath(list, query) };
}

async function findIn(sorted: SortedEntries, path: string): Promise<TableEntry | null> {
  const key = encoder.encode(path);
  const i = await sorted.lowerBound(key);
  if (i >= sorted.count) return null;
  const { table, start } = await sorted.tableAt(i);
  return compare(nameAt(table, i - start), key) === 0 ? entryAt(table, i - start) : null;
}

async function listIn(sorted: SortedEntries, query: ListQuery): Promise<ListResult> {
  const prefix = encoder.encode(query.prefix);
  const delimiter = encoder.encode(query.delimiter);
  const result: ListResult = { entries: [], commonPrefixes: [] };
  let i = await sorted.lowerBound(prefix);
  if (query.after) i = Math.max(i, await sorted.upperBound(encoder.encode(query.after)));
  let last = "";
  while (i < sorted.count) {
    const { table, start } = await sorted.tableAt(i);
    const name = nameAt(table, i - start);
    if (!startsWith(name, prefix)) break;
    const split = delimiter.byteLength > 0 ? indexOf(name, delimiter, prefix.byteLength) : -1;
    const common = split >= 0 ? name.subarray(0, split + delimiter.byteLength) : null;
    if (common) {
      i = await sorted.lowerBound(successor(common));
      const value = decoder.decode(common);
      if (value === query.after) continue;
      if (result.entries.length + result.commonPrefixes.length === query.limit) return { ...result, next: last };
      result.commonPrefixes.push(value);
      last = value;
      continue;
    }
    if (result.entries.length + result.commonPrefixes.length === query.limit) return { ...result, next: last };
    const entry = entryAt(table, i++ - start);
    result.entries.push(entry);
    last = entry.path;
  }
  return result;
}

export function memoryView(table: EntryTable, entryCount: number, rootPrefix: string, directory: Pick<Directory, "offset" | "etag">): TableView {
  const whole = { table, start: 0 };
  return sortedView(
    {
      count: table.count,
      tableAt: async () => whole,
      lowerBound: async (key) => lowerBound(table, key),
      upperBound: async (key) => upperBound(table, key),
    },
    { entryCount, etag: directory.etag, dataEnd: directory.offset, rootPrefix, from: "directory" },
  );
}

const PAGE_SILENCE_MS = 2_000;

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
  return { ok: true, view: indexedView(storage, key, opened.fence, opened.etag), bytes: opened.fence.header.fenceEnd + MAX_PAGE_BYTES };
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
  const { fenceEnd } = head.header;
  const opened = (bytes: Uint8Array) => {
    const fence = readFence(bytes, head.header, objectSize);
    return fence.ok ? { ...fence, etag: original.etag } : fence;
  };
  if (fenceEnd <= first.bytes.byteLength) return opened(first.bytes);
  if (first.bytes.byteLength < INDEX_HEAD_BYTES) return { ok: false, reason: "truncated" };
  const rest = await readObject(storage, key, first.bytes.byteLength, fenceEnd - first.bytes.byteLength);
  if (!rest) return { ok: false, reason: "missing" };
  const bytes = new Uint8Array(first.bytes.byteLength + rest.bytes.byteLength);
  bytes.set(first.bytes);
  bytes.set(rest.bytes, first.bytes.byteLength);
  return opened(bytes);
}

async function readObject(storage: FileStorage, key: string, offset: number, length: number): Promise<{ bytes: Uint8Array; objectSize: number } | null> {
  const file = await storage.get(key, { offset, length });
  return file && { bytes: await readAll(file.body, length), objectSize: file.range?.totalSize ?? file.size };
}

function indexedView(storage: FileStorage, key: string, fence: IndexFence, etag: string | undefined): TableView {
  const { header, pages } = fence;
  const reads = createSingleFlight<number, EntryTable>(PAGE_SILENCE_MS);
  const loaded = new Map<number, EntryTable>();
  let held = 0;

  const forget = (p: number) => {
    if (loaded.delete(p)) held -= pages[p].length;
  };
  const load = async (p: number): Promise<EntryTable> => {
    let read: Awaited<ReturnType<typeof readObject>>;
    try {
      read = await readObject(storage, key, pages[p].offset, pages[p].length);
    } catch (e) {
      throw new IndexUnusable(`index ${key} page ${p} is unreadable: ${e instanceof Error ? e.message : String(e)}`, "unread");
    }
    const table = read && readPage(read.bytes, pages[p], header.directory.offset);
    if (!table) throw new IndexUnusable(`index ${key} page ${p} is missing or fails its CRC-32 or its structure checks`, "damaged");
    return table;
  };
  const known = (p: number): EntryTable | null => {
    const hit = loaded.get(p);
    if (!hit) return null;
    loaded.delete(p);
    loaded.set(p, hit);
    return hit;
  };
  const keep = (p: number, table: EntryTable) => {
    if (!loaded.has(p)) held += pages[p].length;
    loaded.set(p, table);
    for (const oldest of loaded.keys()) {
      if (held <= MAX_PAGE_BYTES || oldest === p) break;
      forget(oldest);
    }
  };
  const page = (p: number): Promise<EntryTable> =>
    reads.run(p, { known: () => known(p), work: () => load(p), keep: (table) => keep(p, table) });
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
  const bound = (search: (table: EntryTable, key: Uint8Array) => number) => async (key: Uint8Array) => {
    if (pages.length === 0) return 0;
    const p = pageOf(key);
    return p * header.pageEntries + search(await page(p), key);
  };

  return sortedView(
    {
      count: header.count,
      tableAt: async (i) => {
        const p = Math.floor(i / header.pageEntries);
        return { table: await page(p), start: p * header.pageEntries };
      },
      lowerBound: bound(lowerBound),
      upperBound: bound(upperBound),
    },
    { entryCount: header.directoryRecordCount, etag, dataEnd: header.directory.offset, rootPrefix: fence.rootPrefix, from: "index" },
  );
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
      while (settled < directory.size) {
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
  const cost = (path: string) => path.length * 2 + ENTRY_OVERHEAD;
  const release = (last: number): TableEntry[] => {
    const entries = [...(groups.get(last)?.values() ?? [])];
    groups.delete(last);
    for (const { path } of entries) held -= cost(path);
    return entries;
  };
  return {
    bound: () => bound,
    hold(last: number, entry: TableEntry): void {
      const group = groups.get(last) ?? new Map<string, TableEntry>();
      groups.set(last, group);
      if (!group.has(entry.path)) held += cost(entry.path);
      group.set(entry.path, entry);
      if (held <= HELD_ENTRY_BYTES || groups.size === 1) return;
      let kept = 0;
      for (const at of [...groups.keys()].sort((a, b) => a - b)) {
        if (kept >= HELD_ENTRY_BYTES / 2) {
          release(at);
          continue;
        }
        bound = at;
        for (const path of groups.get(at)!.keys()) kept += cost(path);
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
