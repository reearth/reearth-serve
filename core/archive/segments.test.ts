import { deflateRawSync, gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import type { RangeRequest } from "../file/stream";
import { toArchivePath, type ArchiveReader } from "./index";
import { listing, readEntry, stored, storedIndexed } from "./testing/harness";
import { indexedTarGz, packed, tarOf, type SegmentFields, type TarFile } from "./testing/tar-index";

const MIB = 1024 * 1024;
let seed = 1;
const random = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
/** Text of a few letters, so that deflate uses codes and matches. */
const text = (bytes: number) => Buffer.from(Array.from({ length: Math.ceil(bytes / 8) }, () => (random() >>> 8).toString(36).padEnd(7).slice(0, 7) + "\n").join("")).subarray(0, bytes);
const range = (first: number, last: number) => ({ kind: "from", first, last }) as const;

const files: TarFile[] = [
  { name: "a.txt", data: text(300) },
  { name: "big.gml", data: text(600_000) },
  { name: "empty.txt" },
  { name: "z.txt", data: text(900) },
];

describe("a tar.gz read through its segments", () => {
  const tarGz = { filename: "x.tar.gz", format: "tar.gz" } as const;

  test.each([
    ["one member", Infinity, 8],
    ["members of 100 kB", 100_001, 8],
    ["members of one byte more than a window", 32 * 1024 + 1, 1],
  ])("in %s, with a segment at every block", async (_, memberBytes, bitOffsets) => {
    // Less memory gives shorter blocks, so enough of them that they start at every bit of a byte.
    const archive = indexedTarGz(files, { memberBytes, deflate: (data) => new Uint8Array(deflateRawSync(data, { memLevel: 6 })) });
    const { segments } = archive.fields;
    expect(new Set(segments.map((s) => s.bit)).size).toBeGreaterThanOrEqual(bitOffsets);
    const h = await storedIndexed(tarGz, archive);
    const reader = await h.reader();
    for (const { name, data = Buffer.alloc(0) } of files) expect((await readEntry(reader, name)).bytes.equals(data), name).toBe(true);

    // Every segment on its own: the ranges start and end inside, at and past its ends.
    const big = files[1].data!;
    const start = archive.fields.entries.find((e) => e.path === "big.gml")!.offset;
    for (const s of segments) {
      const first = Math.max(0, s.logical - start);
      const last = Math.min(big.byteLength, s.logical + s.length - start) - 1;
      if (last < first) continue;
      expect((await readEntry(reader, "big.gml", range(first, last))).bytes.equals(big.subarray(first, last + 1)), `bit ${s.bit} at ${s.logical}`).toBe(true);
      expect((await readEntry(reader, "big.gml", range(last, last + 1))).bytes.equals(big.subarray(last, last + 2))).toBe(true);
    }
  }, 30_000);

  test("a member whose last blocks are empty has no segment that ends it", async () => {
    const archive = indexedTarGz(files, { memberBytes: 300_000 });
    for (const s of archive.fields.segments) s.flags = 0;
    const reader = await (await storedIndexed(tarGz, archive)).reader();
    expect((await readEntry(reader, "big.gml")).bytes.equals(files[1].data!)).toBe(true);
  });

  test("a range reads and decodes only the segments it needs", async () => {
    const archive = indexedTarGz(files, { segmentBytes: 50_000 });
    const h = await storedIndexed(tarGz, archive);
    const reader = await h.reader();
    await readEntry(reader, "big.gml", range(300_000, 300_009));
    const data = h.reads.filter((r) => r.key === h.source.key);
    expect(data).toHaveLength(1);
    expect(data[0].length).toBeLessThan(archive.original.byteLength / 4);
  });
});

describe("a pack", () => {
  const source = { filename: "x.7z", format: "7z" } as const;
  const large: TarFile[] = [{ name: "a.txt", data: text(300) }, { name: "large.bin", data: text(2 * MIB + 5) }, { name: "none" }, { name: "y.txt", data: text(70) }, { name: "z.txt", data: text(400) }];
  const archive = packed(large, Buffer.from("7z\xbc\xaf, opaque to this reader", "latin1"));

  test("gives an entry of whole segments as one gzip member, and ranges of it decoded", async () => {
    const reader = await (await storedIndexed(source, archive)).reader();
    const data = large[1].data!;
    const whole = await readEntry(reader, "large.bin");
    expect(whole.file).toMatchObject({ contentEncoding: "gzip", size: whole.bytes.byteLength });
    expect(gunzipSync(whole.bytes).equals(data)).toBe(true);
    for (const [first, last] of [[0, 0], [MIB - 1, MIB], [5, 2 * MIB], [2 * MIB, 2 * MIB + 4]]) {
      const part = await readEntry(reader, "large.bin", range(first, last));
      expect(part.file.contentEncoding).toBeUndefined();
      expect(part.bytes.equals(data.subarray(first, last + 1))).toBe(true);
    }
    for (const i of [2, 3, 4]) {
      const { file, bytes } = await readEntry(reader, large[i].name);
      expect(file.contentEncoding).toBeUndefined();
      expect(bytes.equals(large[i].data ?? Buffer.alloc(0))).toBe(true);
    }
  });

  test.each([
    ["is missing", (h: Harness) => h.storage.delete(h.source.pack!)],
    ["has another size", (h: Harness) => h.put(h.source.pack!, archive.pack!.subarray(1))],
  ])("that %s is not used", async (_, change) => {
    const h = await storedIndexed(source, archive);
    await change(h);
    expect(await h.open()).toEqual({ ok: false, reason: "not-indexed" });
  });

  test("replaced under an open reader is noticed", async () => {
    const h = await storedIndexed(source, archive);
    const reader = await h.reader();
    await h.put(h.source.pack!, archive.pack!.map((b) => b ^ 1));
    expect(await reader.open(toArchivePath("a.txt")!)).toEqual({ ok: false, reason: "changed" });
  });

  test.each(["index", "pack"] as const)("fails only the request whose read of the %s failed", { timeout: 20_000 }, async (part) => {
    // Enough entries that their pages lie past the index's first read.
    const many = [...large, ...Array.from({ length: 4_000 }, (_, i) => ({ name: `n/${"x".repeat(700)}${i}` }))];
    const indexed = packed(many, Buffer.from("7z"));
    let failed = 0;
    for (let nth = 0; ; nth++) {
      const h = await storedIndexed(source, indexed);
      const { get } = h.storage;
      let left = nth;
      let down = false;
      h.storage.get = async (key, at) => {
        if (key === h.source[part] && left-- === 0) {
          down = true;
          throw new Error("storage is down");
        }
        return get(key, at);
      };
      const read = async () => (await readEntry(await h.reader(), "large.bin", range(MIB, MIB + 9))).bytes;
      const first = await read().catch((e: Error) => e);
      if (!down) break;
      failed++;
      expect(first).toBeInstanceOf(Error);
      expect((first as Error).message).toContain("storage is down");
      expect((await read()).equals(large[1].data!.subarray(MIB, MIB + 10))).toBe(true);
    }
    expect(failed).toBeGreaterThanOrEqual(part === "index" ? 2 : 1);
  });

  test("that holds nothing lists nothing", async () => {
    const reader = await (await storedIndexed(source, packed([{ name: "none" }], Buffer.from("7z")))).reader();
    expect(await listing(reader)).toEqual([{ path: "none", size: 0, crc32: "00000000" }]);
    expect((await readEntry(reader, "none")).bytes.byteLength).toBe(0);
  });
});

type Harness = Awaited<ReturnType<typeof storedIndexed>>;

describe("a body with damaged data fails, and never ends as if it were whole", () => {
  const damage = (bytes: Uint8Array, at: number) => bytes.map((b, i) => (i === at ? b ^ 0x10 : b));

  test.each([0.1, 0.3, 0.6, 0.95])("a tar.gz damaged at %d", { timeout: 20_000 }, async (where) => {
    const archive = indexedTarGz(files, { segmentBytes: 50_000 });
    const h = await storedIndexed({ filename: "x.tar.gz", format: "tar.gz" }, archive);
    // Same etag, other bytes: what a store that lost data would give.
    const damaged = damage(archive.original, Math.floor(archive.original.byteLength * where));
    const reader = await h.reader();
    const get = h.storage.get;
    h.deps.storage.get = async (key, r) => {
      const file = await get(key, r);
      if (key !== h.source.key || !file || !r) return file;
      await file.body.cancel();
      return { ...file, body: new Blob([damaged.slice(r.offset, r.offset + r.length)]).stream() };
    };
    await expect(readEntry(reader, "big.gml")).rejects.toThrow();
  });

  test.each<[string, (s: SegmentFields) => void]>([
    ["CRC-32", (s) => void (s.crc32 ^= 1)],
    ["start", (s) => void ((s.data += 1), (s.dataLength -= 1))],
    ["window", (s) => void (s.window[100] ^= 1)],
  ])("a segment with another %s than its data has", async (_, change) => {
    const h = await storedIndexed({ filename: "x.tar.gz", format: "tar.gz" }, indexedTarGz(files, { segmentBytes: 100_000 }), (f) => change(f.segments[3]));
    await expect(readEntry(await h.reader(), "big.gml")).rejects.toThrow();
  });
});

describe("a client that leaves", () => {
  const large: TarFile[] = [{ name: "large.gml", data: text(3 * MIB) }];
  const tarGz = indexedTarGz(large, { segmentBytes: MIB / 2 });
  const cases: [string, () => Promise<Harness>][] = [
    ["tar.gz with an index", () => storedIndexed({ filename: "x.tar.gz", format: "tar.gz" }, tarGz)],
    ["tar.gz without one", async () => {
      const h = await storedIndexed({ filename: "x.tar.gz", format: "tar.gz" }, tarGz);
      delete h.source.index;
      return h;
    }],
    ["pack", () => storedIndexed({ filename: "x.7z", format: "7z" }, packed(large, tarOf(large)))],
  ];

  test.each(cases)("stops the storage read of a %s", async (name, make) => {
    const h = await make();
    const reader = await h.reader();
    const before = h.reads.length;
    const opened = await reader.open(toArchivePath("large.gml")!, name === "pack" ? { range: range(1, 2 * MIB) } : {});
    if (!opened.ok) throw new Error(opened.reason);
    const body = opened.file.body.getReader();
    await body.read();
    await body.cancel();
    await new Promise((r) => setTimeout(r, 30));
    const reads = h.reads.slice(before).filter((r) => r.length > 100_000);
    expect(reads).toHaveLength(1);
    expect(reads[0].canceled).toBe(true);
    const { given } = reads[0];
    expect(given).toBeLessThan(reads[0].length / 2);
    await new Promise((r) => setTimeout(r, 30));
    expect(reads[0].given).toBe(given);
  });

  test("before the first byte stops it as well", async () => {
    const h = await cases[0][1]();
    const opened = await (await h.reader()).open(toArchivePath("large.gml")!);
    if (!opened.ok) throw new Error(opened.reason);
    await opened.file.body.cancel();
    expect(h.reads.at(-1)).toMatchObject({ canceled: true, given: 0 });
  });
});

describe("If-Range", () => {
  // Two small entries share a segment of a pack. One alone would fill it and be sent as gzip.
  const large: TarFile[] = [{ name: "a.txt", data: text(300) }, { name: "b.txt", data: text(70) }, { name: "large.bin", data: text(MIB + 5) }];
  const PART = range(5, 9);

  async function resumed(reader: ArchiveReader, path: string, ifRange: string, at: RangeRequest = PART) {
    const read = await reader.open(toArchivePath(path)!, { range: at, ifRange });
    if (!read.ok) return { reason: read.reason };
    const { contentEncoding, range: part } = read.file;
    return { part: part !== undefined, contentEncoding, bytes: Buffer.from(await new Response(read.file.body).arrayBuffer()) };
  }

  test.each(["tar", "tar.gz", "tar.gz with an index", "7z"])("keeps the range of an entry in a %s that is sent as it is, under its own tag only", async (kind) => {
    const h = kind === "tar" ? await stored({ filename: "x.tar", format: "tar" }, { original: tarOf(large) })
      : kind === "tar.gz" ? await stored({ filename: "x.tar.gz", format: "tar.gz" }, { original: new Uint8Array(gzipSync(tarOf(large))) })
      : kind === "7z" ? await storedIndexed({ filename: "x.7z", format: "7z" }, packed(large, Buffer.from("7z")))
      : await storedIndexed({ filename: "x.tar.gz", format: "tar.gz" }, indexedTarGz(large));
    const reader = await h.reader();
    const data = large[0].data!;
    const { etag } = (await readEntry(reader, "a.txt")).file;
    expect(etag).toMatch(/^"/);
    expect(await resumed(reader, "a.txt", etag!)).toMatchObject({ part: true, bytes: data.subarray(5, 10) });
    expect(await resumed(reader, "a.txt", '"other"')).toMatchObject({ part: false, bytes: data });
    expect(await resumed(reader, "a.txt", '"other"', range(300, 301))).toMatchObject({ part: false, bytes: data });
    expect(await resumed(reader, "a.txt", etag!, range(300, 301))).toEqual({ reason: "unsatisfiable" });
  });

  test("gives an entry that is sent as gzip whole, whichever tag it names", async () => {
    const reader = await (await storedIndexed({ filename: "x.7z", format: "7z" }, packed(large, Buffer.from("7z")))).reader();
    const { etag } = (await readEntry(reader, "large.bin")).file;
    const partEtag = (await readEntry(reader, "large.bin", PART)).file.etag!;
    for (const tag of [etag!, partEtag, '"other"']) {
      for (const at of [PART, range(MIB + 5, MIB + 6)]) {
        const read = await resumed(reader, "large.bin", tag, at);
        expect(read).toMatchObject({ part: false, contentEncoding: "gzip" });
        expect(gunzipSync(read.bytes!).equals(large[2].data!)).toBe(true);
      }
    }
  });
});

describe("an archive whose bytes were moved to another key", () => {
  const source = { filename: "x.tar.gz", format: "tar.gz" } as const;
  const uploaded = '"tag-of-the-upload"';

  test.each([
    ["the upload", "tag-of-the-upload", true],
    ["the copy", undefined, true],
    ["another archive", "somebody-else", false],
  ])("reads through an index that was built from %s", async (_, builtFrom, used) => {
    const h = await storedIndexed(source, indexedTarGz(files), (fields) => {
      if (builtFrom) fields.etag = builtFrom;
    });
    h.source.etag = uploaded;
    const reader = await h.reader();
    const { file, bytes } = await readEntry(reader, "a.txt");
    expect(bytes.equals(files[0].data!)).toBe(true);
    expect(file.etag).toMatch(/^"tag-of-the-upload-/);
    const wholeReads = h.reads.filter((r) => r.key === h.source.key && r.length === h.source.size);
    expect(wholeReads.length === 0).toBe(used);
  });
});
