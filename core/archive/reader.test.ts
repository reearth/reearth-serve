import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import type { FileStorage } from "../asset/repository";
import { createArchiveCache, openArchive, toArchivePath, type ArchiveReader, type ArchiveSource } from "./index";
import { buildView } from "./reader";
import { writeZip, type SyntheticEntry } from "../../adapters/memory/zip";

const FIXTURES = new URL("../../scripts/fixtures/zip/data/", import.meta.url);

interface Golden {
  archive: string;
  entries: { path: string; size: number; crc32: string }[];
}

function goldens(): Golden[] {
  return readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".golden.json"))
    .map((f) => JSON.parse(readFileSync(new URL(f, FIXTURES), "utf8")) as Golden);
}

function counting(inner: FileStorage) {
  const reads: { offset?: number; length?: number }[] = [];
  const storage: FileStorage = {
    put: (...a) => inner.put(...a),
    digest: (b, n) => inner.digest(b, n),
    head: (k) => inner.head(k),
    delete: (k) => inner.delete(k),
    list: (p, o) => inner.list(p, o),
    get: (key, range) => {
      reads.push({ ...range });
      return inner.get(key, range);
    },
  };
  return { storage, reads };
}

async function put(storage: FileStorage, key: string, bytes: Uint8Array, contentEncoding?: string) {
  await storage.put(key, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength, contentEncoding ? { contentEncoding } : undefined);
}

async function stored(bytes: Uint8Array, filename = "a.zip") {
  const memory = new MemoryFileStorage();
  const { storage, reads } = counting(memory);
  const source: ArchiveSource = { key: `assets/x/${filename}`, size: bytes.byteLength, filename };
  await put(storage, source.key, bytes);
  return { storage, reads, source, archives: createArchiveCache() };
}

async function open(deps: { storage: FileStorage; archives: ReturnType<typeof createArchiveCache> }, source: ArchiveSource): Promise<ArchiveReader> {
  const opened = await openArchive(deps, source);
  if (!opened.ok) throw new Error(`open refused: ${opened.reason}`);
  return opened.reader;
}

async function listAll(reader: ArchiveReader, limit: number, prefix?: string) {
  const out = [];
  let after: string | undefined;
  for (;;) {
    const page = await reader.list({ prefix, after, limit });
    out.push(...page.entries);
    if (page.next === undefined) return out;
    after = page.next;
  }
}

const hex = (n: number) => n.toString(16).padStart(8, "0");
const many = (n: number, name = (i: number) => `d${String(Math.floor(i / 1000)).padStart(3, "0")}/f${String(i).padStart(6, "0")}.txt`): SyntheticEntry[] =>
  Array.from({ length: n }, (_, i) => ({ name: name(i), data: new TextEncoder().encode(String(i)) }));

describe("openArchive lists every fixture as its golden list says", () => {
  test.each(goldens().map((g) => [g.archive, g] as const))("%s", async (archive, golden) => {
    const bytes = new Uint8Array(readFileSync(new URL(archive, FIXTURES)));
    const deps = await stored(bytes, archive);
    const reader = await open(deps, deps.source);
    const listed = (await listAll(reader, 2)).map((e) => ({ path: e.path, size: e.size, crc32: hex(e.crc32) }));
    expect(listed).toEqual(golden.entries);
  });

  test("a single root folder named after the archive is stripped and reported", async () => {
    const deps = await stored(new Uint8Array(readFileSync(new URL("site.zip", FIXTURES))), "site.zip");
    expect((await open(deps, deps.source)).rootPrefix).toBe("site/");
  });

  test("stat answers an entry's size, CRC-32 and content type, and null for a path no entry has", async () => {
    const deps = await stored(new Uint8Array(readFileSync(new URL("deflate.zip", FIXTURES))), "deflate.zip");
    const reader = await open(deps, deps.source);
    expect(await reader.stat(toArchivePath("dir/b.geojson")!)).toMatchObject({
      path: "dir/b.geojson",
      size: 42,
      contentType: "application/geo+json",
      readable: true,
    });
    expect(await reader.stat(toArchivePath("dir/missing.txt")!)).toBeNull();
  });
});

describe("listing semantics", () => {
  const names = ["a/1.txt", "a/b/2.txt", "a/b/3.txt", "a/c/4.txt", "a/z.txt", "b.txt", "c/5.txt"];

  test("delimiter rolls entries up into common prefixes, and `after` resumes past a returned prefix", async () => {
    const deps = await stored(writeZip(names.map((name) => ({ name, data: new Uint8Array(1) }))));
    const reader = await open(deps, deps.source);

    const pages = [];
    let after: string | undefined;
    do {
      const page = await reader.list({ prefix: "a/", delimiter: "/", after, limit: 2 });
      pages.push({ entries: page.entries.map((e) => e.path), prefixes: page.commonPrefixes, next: page.next });
      after = page.next;
    } while (after !== undefined);

    expect(pages).toEqual([
      { entries: ["a/1.txt"], prefixes: ["a/b/"], next: "a/b/" },
      { entries: ["a/z.txt"], prefixes: ["a/c/"], next: undefined },
    ]);
  });

  test("without a delimiter, `after` is an exclusive lower bound and the prefix filters", async () => {
    const deps = await stored(writeZip(names.map((name) => ({ name, data: new Uint8Array(1) }))));
    const reader = await open(deps, deps.source);
    const page = await reader.list({ after: "a/b/2.txt", limit: 3 });
    expect(page.entries.map((e) => e.path)).toEqual(["a/b/3.txt", "a/c/4.txt", "a/z.txt"]);
    expect(page.next).toBe("a/z.txt");
    expect((await listAll(reader, 10, "a/b/")).map((e) => e.path)).toEqual(["a/b/2.txt", "a/b/3.txt"]);
  });

  test("order is UTF-8 byte order, the order ListObjectsV2 promises", async () => {
    const deps = await stored(writeZip(["\u{1F600}.txt", "Ａ.txt", "Z.txt", "a.txt"].map((name) => ({ name, data: new Uint8Array(1) }))));
    const reader = await open(deps, deps.source);
    expect((await listAll(reader, 10)).map((e) => e.path)).toEqual(["Z.txt", "a.txt", "Ａ.txt", "\u{1F600}.txt"]);
  });
});

async function streamed(bytes: Uint8Array) {
  const deps = await stored(bytes);
  const stale = vi.fn();
  const built = await buildView(deps.storage, deps.source, stale, 0);
  if (!built.ok) throw new Error(`build refused: ${built.reason}`);
  return { ...deps, stale, view: built.view };
}

describe("storage reads", () => {
  test("a Zip64 archive of 70,000 entries lists every entry in two cold reads and none warm", async () => {
    const deps = await stored(writeZip(many(70_000)));
    const reader = await open(deps, deps.source);
    expect(deps.reads).toHaveLength(2);
    expect(reader.entryCount).toBe(70_000);

    const entries = await listAll(reader, 10_000);
    expect(entries).toHaveLength(70_000);
    expect(entries[entries.length - 1].path).toBe("d069/f069999.txt");

    deps.reads.length = 0;
    await listAll(await open(deps, deps.source), 10_000);
    expect(deps.reads).toHaveLength(0);
  });

  test("concurrent cold opens of one archive share a single central directory read", async () => {
    const deps = await stored(writeZip(many(10)));
    await Promise.all([open(deps, deps.source), open(deps, deps.source), open(deps, deps.source)]);
    expect(deps.reads).toHaveLength(1);
  });

  test("long comments in a directory above 32 MiB do not stop its few entries from being held", async () => {
    const entries = many(520).map((e) => ({ ...e, commentPadding: 0xffff }));
    const deps = await stored(writeZip(entries));
    const reader = await open(deps, deps.source);
    deps.reads.length = 0;

    expect((await listAll(reader, 1000)).map((e) => e.path)).toEqual(entries.map((e) => e.name));
    expect(deps.reads).toHaveLength(0);
  });

  test("an entry table above 32 MiB is streamed instead of held, and lists and finds the same", async () => {
    const entries = many(520, (i) => `${String(i).padStart(6, "0")}${"x".repeat(65_000)}`);
    const deps = await stored(writeZip(entries));
    const reader = await open(deps, deps.source);
    deps.reads.length = 0;

    const page = await reader.list({ limit: 2 });
    expect(page.entries.map((e) => e.path)).toEqual([entries[0].name, entries[1].name]);
    expect(await reader.stat(toArchivePath(entries[7].name)!)).toMatchObject({ path: entries[7].name });
    expect(deps.reads.length).toBeGreaterThan(0);

    deps.reads.length = 0;
    await open(deps, deps.source);
    expect(deps.reads).toHaveLength(0);
  }, 60_000);

  test("a page of long names ends early, and the pages together list every entry", async () => {
    const entries = many(300, (i) => `${String(i).padStart(6, "0")}${"x".repeat(60_000)}`);
    const { view } = await streamed(writeZip(entries));
    const first = await view.list({ prefix: "", delimiter: "", after: "", limit: 1000 });
    expect(first.entries.length).toBeLessThan(300);
    const rest = await view.list({ prefix: "", delimiter: "", after: first.next!, limit: 1000 });
    const last = await view.list({ prefix: "", delimiter: "", after: rest.next!, limit: 1000 });
    expect([first, rest, last].flatMap((p) => p.entries).map((e) => e.path)).toEqual(entries.map((e) => e.name));
    expect(last.next).toBeUndefined();
  }, 60_000);

  test("a streamed directory answers a lookup with one small read, and a miss with none", async () => {
    const { view, reads } = await streamed(writeZip(many(3000)));
    reads.length = 0;
    expect(await view.find("d002/f002999.txt")).toMatchObject({ path: "d002/f002999.txt", size: 4 });
    expect(reads).toHaveLength(1);
    expect(reads[0].length).toBeLessThanOrEqual(4096);
    reads.length = 0;
    for (const missing of ["index.html", "404.html", "_headers", "_redirects"]) expect(await view.find(missing)).toBeNull();
    expect(reads).toHaveLength(0);
  });

  test("a central directory above 128 MiB is refused after the tail read, and only once", async () => {
    const reads: number[] = [];
    const size = 200 * 1024 * 1024;
    const storage = new MemoryFileStorage();
    storage.get = async (_key, range) => {
      reads.push(range!.length);
      const tail = new Uint8Array(range!.length);
      const view = new DataView(tail.buffer);
      view.setUint32(tail.byteLength - 22, 0x06054b50, true);
      view.setUint16(tail.byteLength - 22 + 10, 1, true);
      view.setUint32(tail.byteLength - 22 + 12, size - 22, true);
      return { body: new Blob([tail]).stream(), size, contentType: "application/zip" };
    };
    const deps = { storage, archives: createArchiveCache() };
    const source = { key: "big.zip", size, filename: "big.zip" };
    expect(await openArchive(deps, source)).toEqual({ ok: false, reason: "too-large" });
    expect(await openArchive(deps, source)).toEqual({ ok: false, reason: "too-large" });
    expect(reads).toEqual([1 << 20]);
  });
});

describe("staleness", () => {
  test("a new size for the same key opens the new archive, not the cached one", async () => {
    const deps = await stored(writeZip(many(3)));
    expect(await listAll(await open(deps, deps.source), 10)).toHaveLength(3);

    const bigger = writeZip(many(5));
    await put(deps.storage, deps.source.key, bigger);
    expect(await listAll(await open(deps, { ...deps.source, size: bigger.byteLength }), 10)).toHaveLength(5);
  });

  test("a streamed central directory that changed under the same size is reported stale by a listing and by a lookup", async () => {
    const { view, storage, source, stale } = await streamed(writeZip(many(5, (i) => `old/${i}`)));
    await put(storage, source.key, writeZip(many(5, (i) => `new/${i}`)));

    await expect(view.list({ prefix: "", delimiter: "", after: "", limit: 1 })).rejects.toThrow(/changed/);
    await expect(view.find("old/1")).rejects.toThrow(/changed/);
    expect(stale).toHaveBeenCalledTimes(2);
  });
});

describe("refusals", () => {
  test.each([
    ["not-zip", () => new TextEncoder().encode("this is a text file named .zip, not an archive")],
    ["not-zip", () => writeZip(many(3)).slice(0, -10)],
    ["multi-disk", () => {
      const bytes = writeZip(many(3));
      new DataView(bytes.buffer).setUint16(bytes.byteLength - 22 + 4, 1, true);
      return bytes;
    }],
    ["corrupt", () => {
      const bytes = writeZip(many(3));
      const view = new DataView(bytes.buffer);
      view.setUint32(bytes.byteLength - 22 + 12, view.getUint32(bytes.byteLength - 22 + 12, true) - 1, true);
      return bytes;
    }],
  ])("%s", async (reason, make) => {
    const deps = await stored(make());
    expect(await openArchive(deps, deps.source)).toEqual({ ok: false, reason });
  });

  test("missing original", async () => {
    const deps = await stored(writeZip(many(1)));
    expect(await openArchive(deps, { ...deps.source, key: "assets/x/gone.zip" })).toEqual({ ok: false, reason: "missing" });
  });

  test("an original stored with a content encoding", async () => {
    const memory = new MemoryFileStorage();
    const bytes = writeZip(many(1));
    await put(memory, "k.zip", bytes, "gzip");
    expect(await openArchive({ storage: memory, archives: createArchiveCache() }, { key: "k.zip", size: bytes.byteLength, filename: "k.zip" }))
      .toEqual({ ok: false, reason: "encoded-original" });
  });

  test("a refusal is remembered for a minute, then the original is looked at again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const good = writeZip(many(3));
      const bad = good.slice();
      bad.fill(0, bad.byteLength - 22);
      const deps = await stored(bad);
      expect(await openArchive(deps, deps.source)).toEqual({ ok: false, reason: "not-zip" });
      await put(deps.storage, deps.source.key, good);
      deps.reads.length = 0;
      expect(await openArchive(deps, deps.source)).toEqual({ ok: false, reason: "not-zip" });
      expect(deps.reads).toHaveLength(0);
      vi.advanceTimersByTime(60_000);
      expect((await openArchive(deps, deps.source)).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a missing original is not remembered: the archive opens once its bytes exist", async () => {
    const deps = await stored(writeZip(many(1)));
    const later = { ...deps.source, key: "assets/x/later.zip" };
    expect(await openArchive(deps, later)).toEqual({ ok: false, reason: "missing" });
    await put(deps.storage, later.key, writeZip(many(1)));
    expect((await openArchive(deps, later)).ok).toBe(true);
  });
});

test("toArchivePath accepts only paths an entry can carry", () => {
  expect(toArchivePath("a/b.txt")).toBe("a/b.txt");
  for (const bad of ["", "/a", "a/", "a//b", "./a", "a/../b", "a\\b"]) expect(toArchivePath(bad)).toBeNull();
});
