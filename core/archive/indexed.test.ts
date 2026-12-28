import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { writeZip, type SyntheticEntry } from "../../adapters/memory/zip";
import type { FileStorage } from "../asset/repository";
import { createArchiveCache, openArchive, toArchivePath, type ArchiveReader, type ArchiveSource } from "./index";
import { encodeIndex, readFence, readHeader } from "./index-format";
import { buildView, directoryTable } from "./reader";
import type { ListQuery, TableView } from "./views";
import { locateDirectory } from "./zip/directory";

const FIXTURES = new URL("../../scripts/fixtures/zip/data/", import.meta.url);
const text = (s: string) => new TextEncoder().encode(s);

function counting(inner: FileStorage, options: { etags?: boolean } = {}) {
  const reads: { key: string; offset?: number; length?: number }[] = [];
  const heads: string[] = [];
  const storage: FileStorage = {
    put: (...a) => inner.put(...a),
    digest: (b, n) => inner.digest(b, n),
    head: async (k) => {
      heads.push(k);
      const head = await inner.head(k);
      return head && options.etags === false ? { ...head, etag: undefined } : head;
    },
    delete: (k) => inner.delete(k),
    list: (p, o) => inner.list(p, o),
    get: async (key, range) => {
      reads.push({ key, ...range });
      const file = await inner.get(key, range);
      return file && options.etags === false ? { ...file, etag: undefined } : file;
    },
  };
  return { storage, reads, heads };
}

async function put(storage: FileStorage, key: string, bytes: Uint8Array) {
  await storage.put(key, new Blob([bytes as BlobPart]).stream(), "application/octet-stream", bytes.byteLength);
}

async function indexBytes(storage: FileStorage, source: ArchiveSource): Promise<Uint8Array> {
  const located = await locateDirectory(storage, source.key, source.size);
  if (!located.ok) throw new Error(located.reason);
  const read = await directoryTable(storage, source, located.directory);
  if (!read.ok) throw new Error(read.reason);
  const bytes = encodeIndex({ ...read, directory: located.directory, sourceSize: source.size });
  if (!bytes) throw new Error("index did not encode");
  return bytes;
}

async function harness(bytes: Uint8Array, filename = "a.zip", options: { etags?: boolean } = {}) {
  const memory = new MemoryFileStorage();
  const { storage, reads, heads } = counting(memory, options);
  const source: ArchiveSource = { key: `assets/x/${filename}`, size: bytes.byteLength, filename, index: `assets/x/${filename}.idx` };
  await put(memory, source.key, bytes);
  await put(memory, source.index!, await indexBytes(memory, source));
  const archives = createArchiveCache();
  const open = async (): Promise<ArchiveReader> => {
    const opened = await openArchive({ storage, archives }, source);
    if (!opened.ok) throw new Error(opened.reason);
    return opened.reader;
  };
  const indexReads = () => reads.filter((r) => r.key === source.index).length;
  const distrusted = () => archives.distrusted(`${source.key}#${source.size}#${source.filename}#${source.index}`);
  return { memory, storage, reads, heads, source, archives, open, indexReads, distrusted };
}

async function views(bytes: Uint8Array, filename: string): Promise<{ memory: TableView; indexed: TableView }> {
  const h = await harness(bytes, filename);
  const memory = await buildView(h.storage, { ...h.source, index: undefined }, () => {});
  const indexed = await buildView(h.storage, h.source, () => {});
  if (!memory.ok || !indexed.ok) throw new Error("fixture did not open");
  expect(indexed.view.from).toBe("index");
  return { memory: memory.view, indexed: indexed.view };
}

async function walk(view: TableView, query: Omit<ListQuery, "after">, after = "") {
  const pages = [];
  for (;;) {
    const page = await view.list({ ...query, after });
    pages.push(page);
    if (page.next === undefined) return pages;
    after = page.next;
  }
}

async function bodyOf(reader: ArchiveReader, path: string): Promise<string> {
  const read = await reader.open(toArchivePath(path)!);
  if (!read.ok) throw new Error(read.reason);
  return new TextDecoder().decode(await new Response(read.file.body).arrayBuffer());
}

async function allPaths(reader: ArchiveReader): Promise<string[]> {
  const out: string[] = [];
  let after: string | undefined;
  do {
    const page = await reader.list({ after, limit: 1000 });
    out.push(...page.entries.map((e) => e.path));
    after = page.next;
  } while (after !== undefined);
  return out;
}

const nested: SyntheticEntry[] = Array.from({ length: 1100 }, (_, i) => ({
  name: i % 50 === 0 ? `root${i}.txt` : `a${i % 5}/b${i % 13}/${i % 3 ? "c/" : ""}f${String(i).padStart(5, "0")}.txt`,
  data: text(`entry ${i}`),
}));

const archives: [string, Uint8Array][] = [
  ...readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".zip"))
    .map((f) => [f, new Uint8Array(readFileSync(new URL(f, FIXTURES)))] as [string, Uint8Array]),
  ["nested.zip", writeZip(nested)],
];

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe("IndexedView answers exactly what MemoryView answers", () => {
  test.each(archives)("%s", async (filename, bytes) => {
    const { memory, indexed } = await views(bytes, filename);
    expect(indexed.rootPrefix).toBe(memory.rootPrefix);
    expect(indexed.entryCount).toBe(memory.entryCount);
    expect(indexed.etag).toBe(memory.etag);

    const paths = (await walk(memory, { prefix: "", delimiter: "", limit: 10_000 })).flatMap((p) => p.entries.map((e) => e.path));
    for (const path of paths) {
      expect(await indexed.find(path)).toEqual(await memory.find(path));
      expect(await indexed.find(`${path}~`)).toBeNull();
    }
    for (const miss of ["", "!", "zzzz", "a0/", "\u{10FFFF}"]) expect(await indexed.find(miss)).toEqual(await memory.find(miss));

    const prefixes = new Set([""]);
    for (const path of paths) {
      const segments = path.split("/");
      for (let n = 1; n < segments.length; n++) prefixes.add(`${segments.slice(0, n).join("/")}/`);
      prefixes.add(path.slice(0, 1));
    }
    for (const prefix of prefixes) {
      for (const delimiter of ["/", ""]) {
        for (const limit of [1, 7, 256, 1000]) {
          if (limit === 1 && prefix === "" && paths.length > 300) continue;
          expect(await walk(indexed, { prefix, delimiter, limit }), JSON.stringify({ prefix, delimiter, limit })).toEqual(
            await walk(memory, { prefix, delimiter, limit }),
          );
        }
      }
    }

    const boundaries = paths.length > 300 ? paths.filter((_, i) => i % 256 <= 1 || i % 256 >= 254 || i % 37 === 0) : paths;
    for (const after of boundaries) {
      for (const delimiter of ["/", ""]) {
        for (const limit of [1, 7, 256]) {
          const query = { prefix: "", delimiter, after, limit };
          expect(await indexed.list(query), JSON.stringify(query)).toEqual(await memory.list(query));
        }
      }
    }
  });
});

describe("storage reads with an index", () => {
  test("a cold find and open costs a HEAD of the original beside the index head, one page and the entry; a warm one costs the entry", async () => {
    const h = await harness(writeZip(nested));
    const path = "a1/b1/c/f00001.txt";
    expect(await bodyOf(await h.open(), path)).toBe("entry 1");
    expect(h.heads).toEqual([h.source.key]);
    expect(h.reads.map((r) => r.key)).toEqual([h.source.index, h.source.index, h.source.key]);

    h.reads.length = 0;
    h.heads.length = 0;
    expect(await bodyOf(await h.open(), path)).toBe("entry 1");
    expect(h.heads).toEqual([]);
    expect(h.reads.map((r) => r.key)).toEqual([h.source.key]);
  });

  test("a page read left behind by an ended request does not hold up another lookup on the same page", async () => {
    const h = await harness(writeZip(nested));
    const reader = await h.open();
    const get = h.storage.get;
    h.storage.get = () => new Promise(() => {});
    const ticking = vi.spyOn(globalThis, "setInterval");
    void reader.stat(toArchivePath("a1/b1/c/f00001.txt")!);
    await Promise.resolve();
    clearInterval(ticking.mock.results[0].value);
    ticking.mockRestore();
    h.storage.get = get;
    expect((await reader.stat(toArchivePath("a1/b1/c/f00001.txt")!))?.path).toBe("a1/b1/c/f00001.txt");
  });

  test("a fence past the first 64 KiB costs one more read, once", async () => {
    const page = (k: number, j: number) => `${String(k).padStart(4, "0")}/${j === 0 ? "0".repeat(4000) : `${String(j).padStart(3, "0")}x`}`;
    const names = Array.from({ length: 20 * 256 }, (_, i) => page(Math.floor(i / 256), i % 256));
    const h = await harness(writeZip(names.map((name) => ({ name, data: new Uint8Array(0) }))));
    const reader = await h.open();
    const last = names[names.length - 1];
    expect((await reader.stat(toArchivePath(last)!))?.path).toBe(last);
    expect(h.indexReads()).toBe(3);
  });
});

describe("a listing reads the pages of an index together", () => {
  const many = (nameLength = 0, pages = 40) => Array.from({ length: pages * 256 }, (_, i) => `${i % 2 ? "b" : "a"}/${String(i).padStart(5, "0")}${"n".repeat(nameLength)}`);
  const opened = async (names: string[]) => {
    const h = await harness(writeZip(names.map((name) => ({ name, data: new Uint8Array(0) }))));
    const reader = await h.open();
    h.reads.length = 0;
    return { ...h, reader };
  };
  const every = async (reader: ArchiveReader, prefix = "") => {
    const paths: string[] = [];
    for await (const batch of reader.entries(prefix)) paths.push(...batch.map((e) => e.path));
    return paths;
  };

  test("one read when they are small, and none for the pages past the prefix", async () => {
    const names = many(0, 16);
    const whole = await opened(names);
    expect(await every(whole.reader)).toEqual([...names].sort());
    expect(whole.indexReads()).toBe(1);

    const part = await opened(names);
    expect(await every(part.reader, "a/")).toHaveLength(names.length / 2);
    expect(part.indexReads()).toBe(1);
    expect(part.reads[0].length).toBeLessThan(whole.reads[0].length! * 0.6);
  });

  test("at most 256 KiB in one read, and each page once", async () => {
    const names = many(300);
    const h = await opened(names);
    expect(await every(h.reader)).toEqual([...names].sort());
    expect(Math.max(...h.reads.map((r) => r.length!))).toBeLessThanOrEqual(256 * 1024);
    const inOrder = [...h.reads].sort((a, b) => a.offset! - b.offset!);
    for (let i = 1; i < inOrder.length; i++) expect(inOrder[i].offset).toBe(inOrder[i - 1].offset! + inOrder[i - 1].length!);
    expect(h.indexReads()).toBeLessThanOrEqual(20);
  });

  test("listings under way together do not make each other read a page again", async () => {
    const folders = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, "0")}/`);
    const names = folders.flatMap((folder) => Array.from({ length: 6 * 256 }, (_, i) => `${folder}${String(i).padStart(4, "0")}${"n".repeat(300)}`));
    const read = async (listings: (list: (prefix: string) => Promise<unknown>) => Promise<unknown>) => {
      const h = await opened(names);
      await listings((prefix) => h.reader.list({ prefix, limit: 6 * 256 }));
      return h.reads.reduce((sum, r) => sum + r.length!, 0);
    };
    const together = await read((list) => Promise.all(folders.map(list)));
    const inTurn = await read(async (list) => { for (const folder of folders) await list(folder); });
    const page = inTurn / (folders.length * 6);
    // Each list looks for its start in the last page of the folder before, which is still held when they go in turn.
    expect(together - inTurn).toBeLessThan((folders.length + 2) * page);
  });

  test("a listing with a delimiter reads one page at a time", async () => {
    const h = await opened(many());
    expect((await h.reader.list({ delimiter: "/" })).commonPrefixes).toEqual(["a/", "b/"]);
    const one = await opened(many());
    await one.reader.stat(toArchivePath("b/09999")!);
    expect(Math.max(...h.reads.map((r) => r.length!))).toBeLessThan(one.reads[0].length! * 1.5);
  });

  test("a page of a listing reads at most one page more than its limit needs, however large the pages, and a lookup one", async () => {
    const large = await opened(many(300));
    await large.reader.list({ limit: 10 * 256 });
    const total = large.reads.reduce((sum, r) => sum + r.length!, 0);
    large.reads.length = 0;
    await large.reader.stat(toArchivePath(`b/09999${"n".repeat(300)}`)!);
    expect(total).toBeLessThan(large.reads[0].length! * 11.5);

    const h = await opened(many());
    await h.reader.list({ limit: 1000 });
    expect(h.indexReads()).toBe(1);
    const listed = h.reads[0].length!;
    h.reads.length = 0;
    await h.reader.stat(toArchivePath("b/09999")!);
    expect(h.indexReads()).toBe(1);
    expect(listed).toBeLessThan(h.reads[0].length! * 5.5);
  });

  test("a damaged page ends the use of the index only when the listing gets there", async () => {
    const names = many();
    const h = await opened(names);
    const index = new Uint8Array(await new Response((await h.memory.get(h.source.index!))!.body).arrayBuffer());
    index[index.byteLength - 1] ^= 0x01;
    await put(h.memory, h.source.index!, index);
    expect((await h.reader.list({ limit: 10_000 })).entries.map((e) => e.path)).toEqual([...names].sort().slice(0, 10_000));
    expect((await every(h.reader)).sort()).toEqual([...names].sort());
    expect(h.distrusted()).toBe(true);
  });
});

describe("an index that does not match falls back to the central directory", () => {
  const entries = [{ name: "x.txt", data: text("aaaa") }, { name: "y.txt", data: text("bb") }];

  test("a missing index object", async () => {
    const h = await harness(writeZip(nested));
    await h.memory.delete(h.source.index!);
    const reader = await h.open();
    expect(await bodyOf(reader, "root50.txt")).toBe("entry 50");
    expect(await allPaths(reader)).toHaveLength(1100);
    h.reads.length = 0;
    await h.open();
    expect(h.indexReads()).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(h.source.index!));
  });

  test("garbage where the index should be", async () => {
    const h = await harness(writeZip(nested));
    await put(h.memory, h.source.index!, new Uint8Array(5000).map((_, i) => (i * 7) & 0xff));
    const reader = await h.open();
    expect(await bodyOf(reader, "root50.txt")).toBe("entry 50");
    expect(await allPaths(reader)).toHaveLength(1100);
    h.reads.length = 0;
    await h.open();
    expect(h.indexReads()).toBe(0);
  });

  test("an index for another zip of the same size, caught by its etag on open", async () => {
    const h = await harness(writeZip(entries));
    const other = writeZip([{ name: "x.txt", data: text("AAAA") }, { name: "y.txt", data: text("BB") }]);
    expect(other.byteLength).toBe(h.source.size);
    await put(h.memory, h.source.key, other);

    expect(await bodyOf(await h.open(), "x.txt")).toBe("AAAA");
    const reader = await h.open();
    const fresh = await openArchive({ storage: h.storage, archives: createArchiveCache() }, { ...h.source, index: undefined });
    if (!fresh.ok) throw new Error(fresh.reason);
    expect(await reader.list({})).toEqual(await fresh.reader.list({}));
    expect(await bodyOf(reader, "y.txt")).toBe("BB");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("not used (etag)"));
    h.reads.length = 0;
    await h.open();
    expect(h.indexReads()).toBe(0);
  });

  test("a store without etags never uses the index", async () => {
    const h = await harness(writeZip(entries), "a.zip", { etags: false });
    const other = writeZip([{ name: "y.txt", data: text("BB") }, { name: "x.txt", data: text("AAAA") }]);
    expect(other.byteLength).toBe(h.source.size);
    await put(h.memory, h.source.key, other);

    expect(await bodyOf(await h.open(), "x.txt")).toBe("AAAA");
    const reader = await h.open();
    expect(await bodyOf(reader, "y.txt")).toBe("BB");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("not used (etag)"));
    h.reads.length = 0;
    await h.open();
    expect(h.indexReads()).toBe(0);
  });

  test("a page that fails its CRC-32", async () => {
    const h = await harness(writeZip(nested));
    const index = new Uint8Array(await new Response((await h.memory.get(h.source.index!))!.body).arrayBuffer());
    const original = await h.memory.head(h.source.key);
    const head = readHeader(index, { sourceSize: h.source.size, sourceEtag: original?.etag, objectSize: index.byteLength });
    if (!head.ok) throw new Error(head.reason);
    const fence = readFence(index, head.header, index.byteLength);
    if (!fence.ok) throw new Error(fence.reason);
    index[fence.fence.pages[2].offset + 9] ^= 0x01;
    await put(h.memory, h.source.index!, index);

    const reader = await h.open();
    expect(await bodyOf(reader, "root0.txt")).toBe("entry 0");
    expect(await allPaths(reader)).toEqual(nested.map((e) => e.name).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    h.reads.length = 0;
    const next = await h.open();
    expect(await bodyOf(next, "root0.txt")).toBe("entry 0");
    expect(h.indexReads()).toBe(0);
    expect(h.distrusted()).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("CRC-32"));
  });
});

test("a listing whose index fails part way goes on from the central directory, with every entry once", async () => {
  const names = Array.from({ length: 12_000 }, (_, i) => `f${String(i).padStart(5, "0")}`);
  const h = await harness(writeZip(names.map((name) => ({ name, data: new Uint8Array(0) }))));
  const listed: string[] = [];
  for await (const batch of (await h.open()).entries("f")) {
    listed.push(...batch.map((e) => e.path));
    await h.memory.delete(h.source.index!);
  }
  expect(h.distrusted()).toBe(true);
  expect(listed).toEqual(names);
});

test("a listing whose index fails part way fails when the central directory takes too many reads to list", async () => {
  const names = Array.from({ length: 3600 }, (_, i) => `${String(i).padStart(6, "0")}${"x".repeat(6000)}`);
  const h = await harness(writeZip([1, 2].flatMap((size) => names.map((name) => ({ name, data: new Uint8Array(size) })))));
  const reader = await h.open();
  expect(await reader.listable()).toBe(true);
  const listed: string[] = [];
  const list = async () => {
    for await (const batch of reader.entries("")) {
      listed.push(...batch.map((e) => e.path));
      await h.memory.delete(h.source.index!);
    }
  };
  await expect(list()).rejects.toThrow(/not listable/);
  expect(listed.length).toBeGreaterThan(0);
  expect(listed.length).toBeLessThan(names.length);
  expect(await (await h.open()).listable()).toBe(false);
}, 60_000);

test("rows that share an archive each read by their own index", async () => {
  const h = await harness(writeZip([{ name: "a.txt", data: new Uint8Array(1) }]));
  const other = { ...h.source, index: `${h.source.index}2` };
  await h.memory.put(other.index, (await h.memory.get(h.source.index!))!.body as ReadableStream<Uint8Array>, "application/octet-stream", (await h.memory.head(h.source.index!))!.size);
  await h.open();
  await h.memory.delete(h.source.index!);
  const opened = await openArchive({ storage: h.storage, archives: h.archives }, other);
  if (!opened.ok) throw new Error(opened.reason);
  expect((await opened.reader.list({})).entries.map((e) => e.path)).toEqual(["a.txt"]);
  expect(h.distrusted()).toBe(false);
});

test("an index with a page too large to hold is not used", async () => {
  const names = Array.from({ length: 100 }, (_, i) => ({ name: `${"n".repeat(30_000)}${i}`, data: new Uint8Array(1) }));
  const h = await harness(writeZip(names));
  const built = await buildView(h.storage, h.source, () => {});
  expect(built.ok && built.view.from).toBe("directory");
});

test("requests that want the same page at once share one read of it", async () => {
  const h = await harness(writeZip(Array.from({ length: 600 }, (_, i) => `f${String(i).padStart(4, "0")}.txt`).map((name) => ({ name, data: new Uint8Array(1) }))));
  const reader = await h.open();
  const before = h.indexReads();
  await Promise.all(Array.from({ length: 8 }, () => reader.stat(toArchivePath("f0000.txt")!)));
  expect(h.indexReads() - before).toBe(1);
});

test("a page stays in memory until newer ones need its room", async () => {
  const pageOf = (length: number) => Array.from({ length: 4 * 256 }, (_, i) => ({ name: `${String(i).padStart(4, "0")}${"n".repeat(length)}`, data: new Uint8Array(0) }));
  const visit = async (length: number) => {
    const entries = pageOf(length);
    const h = await harness(writeZip(entries));
    const reader = await h.open();
    const before = h.indexReads();
    for (const p of [0, 1, 2, 3, 0]) await reader.stat(toArchivePath(entries[p * 256].name)!);
    return h.indexReads() - before;
  };
  expect(await visit(100)).toBe(4);
  expect(await visit(4000)).toBe(5);
});

describe("a page that storage fails to deliver", () => {
  const MINUTE_MS = 60_000;
  const entries = Array.from({ length: 600 }, (_, i) => ({ name: `f${String(i).padStart(4, "0")}.txt`, data: text(`${i}`) }));
  const path = toArchivePath("f0300.txt")!;
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => void vi.useRealTimers());

  async function afterFailedRead() {
    const h = await harness(writeZip(entries));
    const reader = await h.open();
    const get = h.storage.get;
    h.storage.get = async (key, range) => {
      if (key === h.source.index) throw new Error("connection reset");
      return get(key, range);
    };
    expect((await reader.stat(path))?.path).toBe(path);
    h.storage.get = get;
    h.reads.length = 0;
    const cacheKey = `${h.source.key}#${h.source.size}#${h.source.filename}#${h.source.index}`;
    /** Looks an entry up without a view in memory, and says how often that read the index. */
    const coldLookup = async () => {
      h.archives.evict(cacheKey);
      const before = h.indexReads();
      expect((await (await h.open()).stat(path))?.path).toBe(path);
      return h.indexReads() - before;
    };
    return { h, reader, cacheKey, coldLookup };
  }

  test("sets the index aside for a minute, not until a restart", async () => {
    const { coldLookup } = await afterFailedRead();
    expect(await coldLookup()).toBe(0);
    vi.advanceTimersByTime(MINUTE_MS - 1);
    expect(await coldLookup()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(await coldLookup()).toBeGreaterThan(0);
  });

  test("does not shorten the distrust of an index that turns out to be damaged", async () => {
    const { h, reader, coldLookup } = await afterFailedRead();
    await h.memory.put(h.source.index!, new Blob([new Uint8Array(1 << 20)]).stream(), "application/octet-stream", 1 << 20);
    expect((await reader.stat(path))?.path).toBe(path);
    vi.advanceTimersByTime(10 * MINUTE_MS);
    expect(await coldLookup()).toBe(0);
  });

  test("does not lift the distrust of a damaged index", async () => {
    const { h, cacheKey, coldLookup } = await afterFailedRead();
    h.archives.distrust(cacheKey, "damaged");
    h.archives.distrust(cacheKey, "unread");
    vi.advanceTimersByTime(10 * MINUTE_MS);
    expect(await coldLookup()).toBe(0);
  });
});

describe("many requests that find the index unusable at once", () => {
  async function broken(corrupt: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
    const entries = Array.from({ length: 600 }, (_, i) => ({ name: `f${String(i).padStart(4, "0")}.txt`, data: text(`${i}`) }));
    const bytes = writeZip(entries);
    const h = await harness(bytes);
    await h.open();
    await corrupt(h);
    const get = h.storage.get;
    h.storage.get = async (key, range) => {
      const file = await get(key, range);
      await new Promise((r) => setTimeout(r, 5));
      return file;
    };
    h.reads.length = 0;
    const directoryReads = () => h.reads.filter((r) => r.key === h.source.key && r.offset! + r.length! === bytes.byteLength).length;
    return { h, directoryReads };
  }

  test("share one read of the central directory when a page fails", async () => {
    const { h, directoryReads } = await broken((h) => h.memory.delete(h.source.index!));
    const infos = await Promise.all(Array.from({ length: 20 }, async () => (await h.open()).stat(toArchivePath("f0001.txt")!)));
    expect(infos.map((i) => i?.path)).toEqual(Array(20).fill("f0001.txt"));
    expect(directoryReads()).toBe(1);
  });

  test("share one read of the central directory when storage fails to deliver a page", async () => {
    const { h, directoryReads } = await broken(async (h) => {
      const get = h.storage.get;
      h.storage.get = async (key, range) => {
        if (key === h.source.index) throw new Error("connection reset");
        return get(key, range);
      };
    });
    const infos = await Promise.all(Array.from({ length: 20 }, async () => (await h.open()).stat(toArchivePath("f0001.txt")!)));
    expect(infos.map((i) => i?.path)).toEqual(Array(20).fill("f0001.txt"));
    expect(directoryReads()).toBe(1);
  });

  test("do not each read the central directory when an entry contradicts it", async () => {
    const { h, directoryReads } = await broken(async (h) => {
      const zip = new Uint8Array(await new Response((await h.memory.get(h.source.key))!.body).arrayBuffer());
      zip[0] ^= 0xff;
      vi.spyOn(h.memory, "get").mockImplementation(async (key, range) => {
        const file = await MemoryFileStorage.prototype.get.call(h.memory, key, range);
        if (key !== h.source.key || !file || !range || !("offset" in range)) return file;
        const part = zip.slice(range.offset, range.offset + range.length!);
        return { ...file, body: new Blob([part]).stream() };
      });
    });
    const reasons = await Promise.all(Array.from({ length: 20 }, async () => {
      const read = await (await h.open()).open(toArchivePath("f0000.txt")!);
      return read.ok ? "ok" : read.reason;
    }));
    expect(new Set(reasons).has("ok")).toBe(false);
    expect(directoryReads()).toBeLessThanOrEqual(2);
  });
});

describe("a replaceable upload", () => {
  const zip = (name: string) => writeZip([{ name, data: text("one") }]);

  test.each([true, false])("a warm list follows a changed tag with index %s", async indexed => {
    const h = await harness(zip("a.txt"));
    if (!indexed) delete h.source.index;
    h.source.replaceableUntil = Date.now() + 60_000;
    expect(await allPaths(await h.open())).toEqual(["a.txt"]);
    h.reads.length = h.heads.length = 0;
    expect(await allPaths(await h.open())).toEqual(["a.txt"]);
    expect(h.heads).toEqual([h.source.key]);
    expect(h.reads).toEqual([]);
    await put(h.memory, h.source.key, zip("b.txt"));
    expect(await allPaths(await h.open())).toEqual(["b.txt"]);
    expect(await bodyOf(await h.open(), "b.txt")).toBe("one");
  });

  test("a tagless original does not reuse a directory or index", async () => {
    const h = await harness(zip("a.txt"), "a.zip", { etags: false });
    h.source.replaceableUntil = Date.now() + 60_000;
    expect(await allPaths(await h.open())).toEqual(["a.txt"]);
    await put(h.memory, h.source.key, zip("b.txt"));
    expect(await allPaths(await h.open())).toEqual(["b.txt"]);
  });

  test("a previously tagged directory is discarded if the store stops returning tags", async () => {
    const h = await harness(zip("a.txt"));
    h.source.replaceableUntil = Date.now() + 60_000;
    expect(await allPaths(await h.open())).toEqual(["a.txt"]);
    await put(h.memory, h.source.key, zip("b.txt"));
    h.storage.head = async () => ({ size: h.source.size });
    const get = h.storage.get;
    h.storage.get = async (key, range) => {
      const file = await get(key, range);
      return file && { ...file, etag: undefined };
    };
    expect(await allPaths(await h.open())).toEqual(["b.txt"]);
  });

  test("a replacement of another length survives expiry without reusing the upload size", async () => {
    const h = await harness(zip("a.txt"));
    h.source.replaceableUntil = Date.now() + 60_000;
    await h.open();
    await put(h.memory, h.source.key, zip("much-longer-name.txt"));
    expect(await allPaths(await h.open())).toEqual(["much-longer-name.txt"]);
    h.source.replaceableUntil = Date.now() - 1;
    expect(await allPaths(await h.open())).toEqual(["much-longer-name.txt"]);
  });

  test("a missing original cannot use the directory left by a prior read", async () => {
    const h = await harness(zip("a.txt"));
    h.source.replaceableUntil = Date.now() + 60_000;
    await h.open();
    await h.memory.delete(h.source.key);
    await expect(h.open()).rejects.toThrow("missing");
  });

  test("the first list after expiry discards a directory from before expiry", async () => {
    const h = await harness(zip("a.txt"));
    h.source.replaceableUntil = Date.now() + 60_000;
    expect(await allPaths(await h.open())).toEqual(["a.txt"]);
    await put(h.memory, h.source.key, zip("b.txt"));
    h.source.replaceableUntil = Date.now() - 1;
    expect(await allPaths(await h.open())).toEqual(["b.txt"]);
    h.reads.length = h.heads.length = 0;
    expect(await allPaths(await h.open())).toEqual(["b.txt"]);
    expect([h.reads, h.heads]).toEqual([[], []]);
  });
});
