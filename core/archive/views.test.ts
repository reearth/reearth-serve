import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { buildView, type ArchiveSource } from "./reader";
import { writeZip } from "../../adapters/memory/zip";
import { scanView, type ListQuery, type TableView } from "./views";
import { locateDirectory, readRecords } from "./zip/directory";

const FIXTURES = new URL("../../scripts/fixtures/zip/data/", import.meta.url);

async function bothViews(bytes: Uint8Array, filename: string): Promise<[TableView, TableView]> {
  const storage = new MemoryFileStorage();
  const source: ArchiveSource = { key: filename, size: bytes.byteLength, filename };
  await storage.put(source.key, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
  const memory = await buildView(storage, source, () => {});
  const scan = await buildView(storage, source, () => {}, 0);
  if (!memory.ok || !scan.ok) throw new Error("fixture did not open");
  return [memory.view, scan.view];
}

async function walk(view: TableView, query: Omit<ListQuery, "after">) {
  const pages = [];
  let after = "";
  for (;;) {
    const page = await view.list({ ...query, after });
    pages.push(page);
    if (page.next === undefined) return pages;
    after = page.next;
  }
}

const QUERIES: Omit<ListQuery, "after">[] = [
  { prefix: "", delimiter: "", limit: 1 },
  { prefix: "", delimiter: "", limit: 1000 },
  { prefix: "", delimiter: "/", limit: 1 },
  { prefix: "", delimiter: "/", limit: 3 },
  { prefix: "a/", delimiter: "/", limit: 2 },
  { prefix: "d00", delimiter: "/", limit: 2 },
  { prefix: "日本語/", delimiter: "/", limit: 1 },
];

const archives: [string, Uint8Array][] = [
  ...readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".zip"))
    .map((f) => [f, new Uint8Array(readFileSync(new URL(f, FIXTURES)))] as [string, Uint8Array]),
  [
    "nested.zip",
    writeZip(
      Array.from({ length: 300 }, (_, i) => ({
        name: `d${String(i % 7).padStart(3, "0")}/${i % 3 ? "x/" : ""}f${String(i).padStart(5, "0")}.txt`,
        data: new Uint8Array([i & 0xff]),
      })),
    ),
  ],
];

async function every(view: TableView, query: { prefix: string; after: string }) {
  const entries = [];
  for await (const batch of view.entries(query)) entries.push(...batch);
  return entries.sort((a, b) => (a.path < b.path ? -1 : 1));
}

describe("ScanView answers exactly what MemoryView answers", () => {
  test.each(archives)("%s", async (filename, bytes) => {
    const [memory, scan] = await bothViews(bytes, filename);
    expect(scan.rootPrefix).toBe(memory.rootPrefix);
    for (const query of QUERIES) {
      expect(await walk(scan, query)).toEqual(await walk(memory, query));
    }
    for (const query of [{ prefix: "", after: "" }, { prefix: "d00", after: "" }, { prefix: "", after: "b" }]) {
      expect(await every(scan, query)).toEqual(await every(memory, query));
    }
    const first = (await memory.list({ prefix: "", delimiter: "", after: "", limit: 1 })).entries[0];
    if (first) expect(await scan.find(first.path)).toEqual(await memory.find(first.path));
    expect(await scan.find("no/such/entry")).toBeNull();
  });
});

async function walkFrom(view: TableView, query: Omit<ListQuery, "after">, after: string) {
  const pages = [];
  for (;;) {
    const page = await view.list({ ...query, after });
    pages.push(page);
    if (page.next === undefined) return pages;
    after = page.next;
  }
}

test("ScanView matches MemoryView over random names, delimiters, limits and starting keys", async () => {
  let seed = 12345;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const alphabet = ["a", "b", "/", ".", "-", "｡", "😀", "é", "z", "0"];
  const names = new Set<string>();
  while (names.size < 300) {
    const name = Array.from({ length: 1 + random(6) }, () => alphabet[random(alphabet.length)]).join("");
    if (name.split("/").every((s) => s !== "" && s !== "." && s !== "..")) names.add(name);
  }
  const list = [...names];
  const [memory, scan] = await bothViews(writeZip(list.map((name, i) => ({ name, data: new Uint8Array([i & 0xff]) }))), "fuzz.zip");
  const pick = () => Array.from(list[random(list.length)]);
  for (let t = 0; t < 400; t++) {
    const query = {
      prefix: random(3) === 0 ? "" : pick().slice(0, 1 + random(2)).join(""),
      delimiter: ["", "/", ".", "😀"][random(4)],
      limit: [3, 7, 50][random(3)],
    };
    const after = random(2) ? "" : pick().slice(0, 1 + random(4)).join("");
    expect(await walkFrom(scan, query, after), JSON.stringify({ ...query, after })).toEqual(await walkFrom(memory, query, after));
  }
}, 60_000);

test("ScanView matches MemoryView once it holds more candidates than it keeps", async () => {
  const names = Array.from({ length: 3000 }, (_, i) => `${["b", "a", "c"][i % 3]}/${(i * 7919) % 3000}${i % 5 ? "/x" : ""}.t`);
  const [memory, scan] = await bothViews(writeZip(names.map((name, i) => ({ name, data: new Uint8Array([i & 0xff]) }))), "many.zip");
  for (const query of [{ prefix: "", delimiter: "", limit: 3 }, { prefix: "a/", delimiter: "/", limit: 5 }, { prefix: "", delimiter: "/", limit: 1 }]) {
    for (const after of ["", "a/1", "b/2999.t", "c/"]) {
      expect(await scan.list({ ...query, after })).toEqual(await memory.list({ ...query, after }));
    }
  }
});

describe("entries", () => {
  async function counted(bytes: Uint8Array, filename = "a.zip") {
    const storage = new MemoryFileStorage();
    await storage.put(filename, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
    const built = await buildView(storage, { key: filename, size: bytes.byteLength, filename }, () => {}, 0);
    if (!built.ok) throw new Error(built.reason);
    const get = vi.spyOn(storage, "get");
    return { view: built.view, get, storage };
  }

  const longNames = (count: number) => Array.from({ length: count }, (_, i) => `${String(i).padStart(6, "0")}${"x".repeat(60_000)}`);
  const twice = (names: string[]) => writeZip([1, 2].flatMap((size) => names.map((name) => ({ name, data: new Uint8Array(size) }))));

  test("a scan of more entries than a page holds reads the directory once", async () => {
    const names = Array.from({ length: 25_000 }, (_, i) => `f/${String((i * 7919) % 25_000).padStart(6, "0")}`);
    const { view, get } = await counted(writeZip(names.map((name) => ({ name, data: new Uint8Array(0) }))));
    expect((await every(view, { prefix: "", after: "" })).map((e) => e.path)).toEqual([...names].sort());
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("a scan answers the last of equal paths, once, in the same pass", async () => {
    const zip = writeZip([1, 2, 3].flatMap((size) => ["a", "b", "c"].map((name) => ({ name, data: new Uint8Array(size) }))));
    const { view, get } = await counted(zip);
    expect((await every(view, { prefix: "", after: "" })).map((e) => [e.path, e.size])).toEqual([["a", 3], ["b", 3], ["c", 3]]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("paths that share a hash are all answered, and a replaced one among them is not", async () => {
    const storage = new MemoryFileStorage();
    const names = ["a", "b", "a", "c"];
    const bytes = writeZip(names.map((name, i) => ({ name, data: new Uint8Array(i) })));
    await storage.put("a.zip", new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
    const located = await locateDirectory(storage, "a.zip", bytes.byteLength);
    if (!located.ok) throw new Error(located.reason);
    const offsets: number[] = [];
    await readRecords(storage, "a.zip", located.directory, (record) => offsets.unshift(record.directoryOffset));
    const directory = { ...located.directory, bytesFromTail: null };
    const view = scanView(storage, "a.zip", directory, { legacy: "cp437", rootPrefix: "" }, 4, { bytes: 0, shadowed: 3, longestPath: 1, candidates: () => offsets }, () => {});
    expect((await every(view, { prefix: "", after: "" })).map((e) => [e.path, e.size])).toEqual([["a", 2], ["b", 1], ["c", 3]]);
    expect((await every(view, { prefix: "b", after: "" })).map((e) => e.path)).toEqual(["b"]);
  });

  test("more replaced entries than a scan holds take a few passes more, not one each", async () => {
    const names = longNames(340);
    const { view, get } = await counted(twice(names));
    expect(await view.listable()).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    get.mockClear();
    const entries = await every(view, { prefix: "", after: "" });
    expect(entries.map((e) => e.path)).toEqual(names);
    expect(entries.every((e) => e.size === 2)).toBe(true);
    expect(get.mock.calls.length).toBeGreaterThan(1);
    expect(get.mock.calls.length).toBeLessThanOrEqual(4);
  }, 60_000);

  test("so many replaced entries that a scan needs more than four passes are refused after one", async () => {
    const names = longNames(360);
    const { view, get } = await counted(twice(names));
    expect(await Promise.all([view.listable(), view.listable()])).toEqual([false, false]);
    expect(await view.listable()).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
    get.mockClear();
    await expect(every(view, { prefix: "", after: "" })).rejects.toThrow(/too many reads/);
    expect(get).toHaveBeenCalledTimes(4);
    expect(await view.find(names[7])).toMatchObject({ size: 2 });
    expect((await view.list({ prefix: "", delimiter: "", after: "", limit: 2 })).entries.map((e) => [e.path, e.size])).toEqual([[names[0], 2], [names[1], 2]]);
  }, 60_000);

  test("many replaced entries that never wait at once are listed in one pass", async () => {
    const zip = writeZip(longNames(300).flatMap((name) => [1, 2].map((size) => ({ name, data: new Uint8Array(size) }))));
    const { view, get } = await counted(zip);
    expect(await view.listable()).toBe(true);
    get.mockClear();
    expect((await every(view, { prefix: "", after: "" })).every((e) => e.size === 2)).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
  }, 60_000);

  test("a count left behind by an ended request does not hold up the next listing", async () => {
    const { view, get } = await counted(twice(longNames(270)));
    get.mockImplementationOnce(() => new Promise(() => {}));
    const ticking = vi.spyOn(globalThis, "setInterval");
    void view.listable();
    await Promise.resolve();
    clearInterval(ticking.mock.results[0].value);
    ticking.mockRestore();
    expect(await view.listable()).toBe(true);
  }, 60_000);

  test("a failed count is not kept as an answer", async () => {
    const { view, get } = await counted(twice(longNames(270)));
    get.mockRejectedValueOnce(new Error("storage is down"));
    await expect(view.listable()).rejects.toThrow("storage is down");
    expect(await view.listable()).toBe(true);
  }, 60_000);

  function withComment(zip: Uint8Array): Uint8Array {
    const out = new Uint8Array(zip.byteLength + 0xffff);
    out.set(zip);
    new DataView(out.buffer).setUint16(zip.byteLength - 2, 0xffff, true);
    return out;
  }
  const plain = (count: number, commentPadding = 0) =>
    writeZip(Array.from({ length: count }, (_, i) => ({ name: `dir/${String(i).padStart(7, "0")}.txt`, data: new Uint8Array(0), commentPadding })));

  test.each([
    ["with many entries", () => plain(60_000), 60_000],
    ["with a comment of 65,535 bytes", () => withComment(plain(60_000)), 60_000],
    ["with a comment on each entry", () => plain(20_000, 500), 20_000],
    ["in the 64-bit form", () => plain(70_000), 70_000],
  ])("a zip %s is listed in one pass", async (_, zip, count) => {
    const { view, get } = await counted(zip());
    expect(await view.listable()).toBe(true);
    expect(await every(view, { prefix: "", after: "" })).toHaveLength(count);
    expect(get).toHaveBeenCalledTimes(1);
  }, 60_000);

  test("a few long names among many short ones do not add passes", async () => {
    const long = Array.from({ length: 139 }, (_, i) => `l${String(i).padStart(6, "0")}${"x".repeat(60_000)}`);
    const short = Array.from({ length: 6000 }, (_, i) => `s${String(i).padStart(6, "0")}`);
    const sized = (names: string[], size: number) => names.map((name) => ({ name, data: new Uint8Array(size) }));
    const { view, get } = await counted(writeZip([...sized(long, 1), ...sized(short, 1), ...sized(short, 2), ...sized(long, 2)]));
    const entries = await every(view, { prefix: "", after: "" });
    expect(entries.map((e) => e.path)).toEqual([...long, ...short]);
    expect(entries.every((e) => e.size === 2)).toBe(true);
    expect(get.mock.calls.length).toBeLessThanOrEqual(3);
  }, 60_000);

  test("a scan of an archive replaced since it was opened fails", async () => {
    const { view, storage } = await counted(writeZip([{ name: "old", data: new Uint8Array(1) }]));
    const other = writeZip([{ name: "new", data: new Uint8Array(1) }]);
    await storage.put("a.zip", new Blob([other as BlobPart]).stream(), "application/zip", other.byteLength);
    await expect(every(view, { prefix: "", after: "" })).rejects.toThrow(/changed/);
  });
});

test.each(["d/", "matches-nothing/"])("a scan under %s that its caller leaves ends its read of the directory", async (prefix) => {
  const bytes = writeZip(Array.from({ length: 5000 }, (_, i) => ({ name: `d/${String(i).padStart(6, "0")}.txt`, data: new Uint8Array([1]) })));
  const inner = new MemoryFileStorage();
  await inner.put("a.zip", new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
  let pieces = 0;
  let cancelled = false;
  let scanning = false;
  const get = inner.get.bind(inner);
  inner.get = async (...args) => {
    const file = await get(...args);
    if (!file || !scanning) return file;
    const content = new Uint8Array(await new Response(file.body).arrayBuffer());
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(content.slice(pieces * 4096, ++pieces * 4096));
        if (pieces * 4096 >= content.byteLength) controller.close();
      },
      cancel: () => void (cancelled = true),
    }, { highWaterMark: 0 });
    return { ...file, body };
  };
  const onStale = vi.fn();
  const scan = await buildView(inner, { key: "a.zip", size: bytes.byteLength, filename: "a.zip" }, onStale, 0);
  if (!scan.ok) throw new Error(scan.reason);
  scanning = true;
  const batches = scan.view.entries({ prefix, after: "" })[Symbol.asyncIterator]();
  await batches.next();
  await batches.return?.();
  expect({ pieces, cancelled }).toEqual({ pieces: 1, cancelled: true });
  expect(onStale).not.toHaveBeenCalled();
});
