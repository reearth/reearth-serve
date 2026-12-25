import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MAX_FENCE_END } from "./index-format";
import { HEADER_V2, MAX_SEGMENT_LENGTH, MAX_SEGMENTS, readHeaderV2, readSegmentFence, readSegmentPage, segmentFenceEnd, type HeaderV2 } from "./index-v2";
import { listing, readEntry, storedIndexed } from "./testing/harness";
import { encodeIndexV2, indexedTar, indexedTarGz, packed, type IndexedArchive, type IndexFields, type TarFile } from "./testing/tar-index";

const data = (bytes: number, seed = 1) => {
  let x = seed;
  return Buffer.from(Array.from({ length: bytes }, () => 97 + ((x = (Math.imul(x, 1103515245) + 12345) >>> 0) >>> 16) % 20));
};
const files: TarFile[] = [
  { name: "a.txt", data: data(300) },
  { name: "big.gml", data: data(200_000, 2) },
  ...Array.from({ length: 300 }, (_, i) => ({ name: `n/${String(i).padStart(3, "0")}`, data: data(20, i) })),
];
const tar = indexedTar(files);
const gz = indexedTarGz(files, { segmentBytes: 1 });
const ORIGINAL = Buffer.from("opaque to this reader");
const pack = packed(files, ORIGINAL, 50_000);

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (warn = vi.spyOn(console, "warn").mockImplementation(() => {})));
afterEach(() => warn.mockRestore());

/** The header of an index, changed and given its checksum again, read for an object of any size. */
function header(archive: IndexedArchive, change: (h: DataView) => void, objectSize?: number, sourceEtag = '"e"') {
  const bytes = encodeIndexV2({ ...archive.fields, etag: "e", header: change });
  return readHeaderV2(bytes, { sourceSize: archive.original.byteLength, sourceEtag, objectSize: objectSize ?? bytes.byteLength });
}
const f64 = (at: number, value: number) => (h: DataView) => h.setFloat64(at, value, true);
const u32 = (at: number, value: number) => (h: DataView) => h.setUint32(at, value, true);
const u16 = (at: number, value: number) => (h: DataView) => h.setUint16(at, value, true);
const u8 = (at: number, value: number) => (h: DataView) => h.setUint8(at, value);
const both = (...changes: ((h: DataView) => void)[]) => (h: DataView) => changes.forEach((c) => c(h));

describe("the header", () => {
  test("is read as it was written, whatever quotes or weakness mark storage puts on the etag", () => {
    for (const etag of ['"e"', "e", 'W/"e"']) expect(header(gz, () => {}, undefined, etag).ok).toBe(true);
    expect([tar, gz, pack].map((a) => header(a, () => {})).map((r) => r.ok && r.header.format)).toEqual(["tar", "tar.gz", "pack"]);
  });

  test("that is short, not one, of another version or damaged", () => {
    const bytes = encodeIndexV2({ ...tar.fields, etag: "e" });
    const expected = { sourceSize: tar.original.byteLength, sourceEtag: "e", objectSize: bytes.byteLength };
    expect(readHeaderV2(bytes.subarray(0, HEADER_V2 - 1), expected)).toEqual({ ok: false, reason: "truncated" });
    expect(header(tar, u8(7, 0x31))).toEqual({ ok: false, reason: "magic" });
    expect(header(tar, u16(8, 3))).toEqual({ ok: false, reason: "version" });
    bytes[40] ^= 1;
    expect(readHeaderV2(bytes, expected)).toEqual({ ok: false, reason: "header-crc" });
  });

  test.each<[string, IndexedArchive, (h: DataView) => void]>([
    ["format 0", tar, u8(10, 0)],
    ["format 1, a zip's", tar, u8(10, 1)],
    ["format 5", tar, u8(10, 5)],
    ["another page size", tar, u16(12, 255)],
    ["more pages than its entries fill", tar, u32(20, 3)],
    ["fewer pages than its entries fill", tar, u32(20, 1)],
    ["more entries than records", tar, both(u32(16, 303), f64(24, 302))],
    ["a record count that is no whole number", tar, f64(24, 302.5)],
    ["a negative size", tar, f64(32, -1)],
    ["a negative logical size", gz, f64(40, -1)],
    ["a size that is no number", tar, f64(32, NaN)],
    ["a logical size that is infinite", gz, f64(40, Infinity)],
    ["a data size past what a number counts", pack, f64(48, 2 ** 53)],
    ["a fence that ends before it starts", tar, f64(64, HEADER_V2)],
    ["a segment fence before the entry pages", gz, f64(56, HEADER_V2)],
    ["a tar with segments", tar, u32(124, 1)],
    ["a tar whose stream is not the original", tar, f64(40, tar.original.byteLength - 1)],
    ["a tar whose data is not the original", tar, f64(48, tar.original.byteLength - 1)],
    ["a tar.gz whose data is not the original", gz, f64(48, gz.original.byteLength - 1)],
    ["no segments for a stream", gz, u32(124, 0)],
    ["segments for no stream", gz, f64(40, 0)],
    ["bytes set in the reserved part", tar, u8(132, 1)],
    ["bytes set at the end of the reserved part", tar, u8(155, 1)],
    ["an etag longer than its field", tar, u8(76, 45)],
  ])("with %s", (_, archive, change) => {
    expect(header(archive, change)).toEqual({ ok: false, reason: "format" });
  });

  test("of another original", () => {
    expect(header(pack, f64(32, 5))).toEqual({ ok: false, reason: "size" });
    expect(header(tar, () => {}, undefined, '"other"')).toEqual({ ok: false, reason: "etag" });
    expect(header(tar, u8(76, 0), undefined, "")).toEqual({ ok: false, reason: "etag" });
  });

  test("of an index that is cut short or goes on", () => {
    const size = (a: IndexedArchive) => encodeIndexV2({ ...a.fields, etag: "e" }).byteLength;
    for (const [archive, by] of [[tar, -1], [tar, 1], [pack, -1], [pack, 1]] as const) {
      expect(header(archive, () => {}, size(archive) + by)).toEqual({ ok: false, reason: "truncated" });
    }
    const windows = gz.fields.segments.reduce((n, s) => n + s.window.byteLength, 0);
    expect(header(gz, () => {}, size(gz) - windows).ok).toBe(true);
    expect(header(gz, () => {}, size(gz) - windows - 1)).toEqual({ ok: false, reason: "truncated" });
  });

  test("limits: a fence of 16 MiB, and 8,388,608 segments", () => {
    const fenceEnd = (end: number) => header(gz, both(f64(64, end), f64(56, end)), 2 ** 40);
    expect(fenceEnd(MAX_FENCE_END).ok).toBe(true);
    expect(fenceEnd(MAX_FENCE_END + 1)).toEqual({ ok: false, reason: "format" });
    const segments = (count: number) => header(gz, u32(124, count), 2 ** 40);
    expect(segments(MAX_SEGMENTS).ok).toBe(true);
    expect(segments(MAX_SEGMENTS + 1)).toEqual({ ok: false, reason: "format" });
  });
});

/** The segment fence and first page of an index whose fields are changed before they are written. */
function segments(archive: IndexedArchive, change: (f: IndexFields) => void) {
  const fields = { ...archive.fields, etag: "e", segments: archive.fields.segments.map((s) => ({ ...s })) };
  change(fields);
  const bytes = encodeIndexV2(fields);
  const read = readHeaderV2(bytes, { sourceSize: fields.sourceSize, sourceEtag: "e", objectSize: bytes.byteLength });
  if (!read.ok) throw new Error(read.reason);
  const h: HeaderV2 = read.header;
  const pages = readSegmentFence(bytes.slice(h.segmentFence, segmentFenceEnd(h)), h);
  if (!pages) return "fence";
  const [page] = pages;
  return readSegmentPage(bytes.slice(page.offset, page.offset + page.length), page, h, bytes.byteLength) ? "read" : "page";
}

describe("segments", () => {
  test("are read as they were written", () => {
    expect(segments(gz, () => {})).toBe("read");
    expect(segments(pack, () => {})).toBe("read");
  });

  const at = (archive: IndexedArchive, i: number) => archive.fields.segments.at(i)!;
  test.each<[string, IndexedArchive, (f: IndexFields) => void]>([
    ["a gap in the stream", gz, (f) => f.segments[1].logical++],
    ["a length of 0", gz, (f) => {
      const { length } = f.segments[1];
      f.segments[1].length = 0;
      for (const s of f.segments.slice(2)) s.logical -= length;
      f.segments.at(-1)!.length += length;
    }],
    ["lengths that do not reach the end", gz, (f) => f.segments.at(-1)!.length--],
    ["lengths that pass the end", gz, (f) => f.segments.at(-1)!.length++],
    ["no data", gz, (f) => (f.segments[1].dataLength = 0)],
    ["data past the original", gz, (f) => (f.segments.at(-1)!.dataLength = gz.original.byteLength - at(gz, -1).data + 1)],
    ["data at no whole byte", gz, (f) => (f.segments.at(-1)!.data += 0.5)],
    ["data before that of the segment before it", gz, (f) => (f.segments[2].data = at(gz, 1).data)],
    ["a bit past the byte", gz, (f) => (f.segments[2].bit = 8)],
    ["a flag nobody knows", gz, (f) => (f.segments[2].flags = 2)],
    ["bytes set in the reserved part", gz, (f) => (f.segments[2].reserved = 1)],
    ["a window over 32 KiB", gz, (f) => (f.segments[1].windowLength = 32 * 1024 + 1)],
    ["a window before the windows", gz, (f) => (f.segments[1].windowOffset = HEADER_V2)],
    ["a window past the index", gz, (f) => (f.segments.at(-1)!.windowOffset = 2 ** 40)],
    ["a window at no whole byte", gz, (f) => (f.segments[2].windowOffset = encodeIndexV2(f).byteLength - 40_000.5)],
    ["a bit offset in a pack", pack, (f) => (f.segments[1].bit = 1)],
    ["a window in a pack", pack, (f) => (f.segments[1].windowLength = 1)],
  ])("with %s", (_, archive, change) => {
    expect(segments(archive, change)).toBe("page");
  });

  test("limits: a segment of 32 MiB", () => {
    const one = (length: number) => segments(indexedTarGz([{ name: "a" }]), (f) => {
      f.segments = [{ ...f.segments[0], length }];
      f.logicalSize = length;
    });
    expect(one(MAX_SEGMENT_LENGTH)).toBe("read");
    expect(one(MAX_SEGMENT_LENGTH + 1)).toBe("page");
  });

  test.each<[string, (f: DataView) => void]>([
    ["a page elsewhere", (f) => f.setFloat64(0, f.getFloat64(0, true) + 1, true)],
    ["a page of another length", (f) => f.setUint32(16, f.getUint32(16, true) + 48, true)],
    ["a stream that does not start at 0", (f) => f.setFloat64(8, 1, true)],
  ])("a fence with %s", (_, segmentFence) => {
    expect(segments(gz, (f) => (f.segmentFence = segmentFence))).toBe("fence");
  });

  test("a fence whose pages do not follow each other", () => {
    const many = Array.from({ length: 600 }, (_, i) => ({ ...gz.fields.segments[0], logical: i, length: 1, data: i, dataLength: 1, window: Buffer.alloc(0) }));
    const fenced = (second?: number) => segments(gz, (f) => Object.assign(f, {
      segments: many, logicalSize: 600, segmentFence: (v: DataView) => second !== undefined && v.setFloat64(24 + 8, second, true),
    }));
    expect(fenced()).toBe("read");
    for (const second of [0, -1, NaN, 600, 512.5]) expect(fenced(second)).toBe("fence");
    expect(fenced(513)).toBe("page");
  });

  test("a fence or a page that fails its CRC-32", () => {
    const bytes = encodeIndexV2({ ...gz.fields, etag: "e" });
    const read = readHeaderV2(bytes, { sourceSize: gz.original.byteLength, sourceEtag: "e", objectSize: bytes.byteLength });
    if (!read.ok) throw new Error(read.reason);
    const fence = bytes.slice(read.header.segmentFence, segmentFenceEnd(read.header));
    const [page] = readSegmentFence(fence, read.header)!;
    const records = bytes.slice(page.offset, page.offset + page.length);
    records[32] ^= 1;
    expect(readSegmentPage(records, page, read.header, bytes.byteLength)).toBeNull();
    expect(readSegmentPage(records.subarray(48), page, read.header, bytes.byteLength)).toBeNull();
    expect(readSegmentFence(fence.subarray(24), read.header)).toBeNull();
    fence[20] ^= 1;
    expect(readSegmentFence(fence, read.header)).toBeNull();
  });
});

describe("an index that cannot be used", () => {
  const tarSource = { filename: "x.tar", format: "tar" } as const;
  const gzSource = { filename: "x.tar.gz", format: "tar.gz" } as const;
  const sevenZip = { filename: "x.7z", format: "7z" } as const;
  const whole = files.map((f) => [f.name, f.data!.byteLength]).sort(([a], [b]) => (a < b ? -1 : 1));
  type Case = [string, (f: IndexFields) => void];

  const onOpen: Case[] = [
    ["another etag", (f) => (f.etag = "0".repeat(32))],
    ["a damaged header", (f) => (f.header = u8(155, 1))],
    ["entry pages that overlap", (f) => (f.entryFence = (v) => v.setFloat64(20, v.getFloat64(0, true), true))],
    ["an entry page too short for its records", (f) => (f.entryFence = u32(8, 256 * 52 - 1))],
    ["an entry page of 4 GiB", (f) => (f.entryFence = u32(8, 0xffffffff))],
    ["a first name past the fence", (f) => (f.entryFence = u32(16, 0xffffffff))],
    ["a first name shorter than its page's", (f) => (f.entryFence = u32(16, 1))],
  ];
  const onRead: Case[] = [
    ["an entry past the stream", (f) => (f.entries[1].offset = f.logicalSize)],
    ["an entry at a negative offset", (f) => (f.entries[1].offset = -1)],
    ["an entry of a negative size", (f) => (f.entries[1].size = -1)],
    ["an entry of a size that is no number", (f) => (f.entries[1].size = NaN)],
    ["a name past its page", (f) => (f.entryRecord = (r, i) => i === 1 && r.setUint32(44, 0xffffffff, true))],
    ["a name before its page", (f) => (f.entryRecord = (r, i) => i === 1 && r.setUint32(0, 0xffffffff, true))],
    ["an entry that says it is compressed", (f) => (f.entryRecord = (r, i) => i === 1 && r.setFloat64(16, 5, true))],
    ["an entry page that fails its CRC-32", (f) => (f.entryFence = u32(12, 1))],
    ["entries out of order", (f) => void ([f.entries[1], f.entries[2]] = [f.entries[2], f.entries[1]])],
  ];

  test.each([...onOpen, ...onRead])("%s: a tar is scanned", async (_, change) => {
    const reader = await (await storedIndexed(tarSource, tar, change)).reader();
    expect((await listing(reader)).map((e) => [e.path, e.size])).toEqual(whole);
    expect((await readEntry(reader, "big.gml")).bytes.equals(files[1].data!)).toBe(true);
    expect(warn).toHaveBeenCalled();
  });

  test.each(onOpen)("%s: another format is refused", async (_, change) => {
    expect(await (await storedIndexed(sevenZip, pack, change)).open()).toEqual({ ok: false, reason: "not-indexed" });
  });

  test.each(onRead)("%s: another format fails the read, and is refused from then on", async (_, change) => {
    const h = await storedIndexed(sevenZip, pack, change);
    const reader = await h.reader();
    await expect(listing(reader)).rejects.toThrow("not-indexed");
    expect(await h.open()).toEqual({ ok: false, reason: "not-indexed" });
  });

  test.each<Case>([
    ["a segment page out of step", (f) => f.segments[1].logical++],
    ["a segment fence out of step", (f) => (f.segmentFence = f64(8, 1))],
    ["a window that fails its CRC-32", (f) => f.segments.forEach((s) => (s.windowCrc = 1))],
  ])("%s: a tar.gz is scanned", async (_, change) => {
    const h = await storedIndexed(gzSource, gz, change);
    expect((await readEntry(await h.reader(), "big.gml", { kind: "suffix", length: 9 })).bytes.equals(files[1].data!.subarray(-9))).toBe(true);
    expect((await readEntry(await h.reader(), "big.gml")).bytes.equals(files[1].data!)).toBe(true);
    expect(warn).toHaveBeenCalled();
  });

  test("one of another format than the original, or none at all", async () => {
    expect(await (await storedIndexed(sevenZip, tar)).open()).toEqual({ ok: false, reason: "not-indexed" });
    const h = await storedIndexed(tarSource, tar);
    await h.storage.delete(h.source.index!);
    expect(await listing(await h.reader())).toHaveLength(files.length);
  });

  test("is not read again for the next request", async () => {
    const h = await storedIndexed(tarSource, tar, (f) => (f.entryFence = u32(12, 1)));
    await listing(await h.reader());
    const reads = h.reads.length;
    await listing(await h.reader());
    expect(h.reads).toHaveLength(reads);
  });
});
