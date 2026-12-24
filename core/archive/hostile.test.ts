import { crc32 } from "node:zlib";
import { describe, expect, test } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { createArchiveCache, openArchive, type ArchiveSource } from "./index";
import { buildView } from "./reader";

const enc = new TextEncoder();

interface RawEntry {
  name: Uint8Array;
  data?: Uint8Array;
  extra?: Uint8Array;
}

function zipRaw(entries: RawEntry[], options: { comment?: Uint8Array; recordedCount?: number } = {}): Uint8Array {
  const comment = options.comment ?? new Uint8Array(0);
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = e.data ?? new Uint8Array(0);
    const local = new Uint8Array(30 + e.name.byteLength + data.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(18, data.byteLength, true);
    lv.setUint32(22, data.byteLength, true);
    lv.setUint16(26, e.name.byteLength, true);
    local.set(e.name, 30);
    local.set(data, 30 + e.name.byteLength);
    locals.push(local);

    const extra = e.extra ?? new Uint8Array(0);
    const central = new Uint8Array(46 + e.name.byteLength + extra.byteLength);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(20, data.byteLength, true);
    cv.setUint32(24, data.byteLength, true);
    cv.setUint16(28, e.name.byteLength, true);
    cv.setUint16(30, extra.byteLength, true);
    cv.setUint32(42, offset, true);
    central.set(e.name, 46);
    central.set(extra, 46 + e.name.byteLength);
    centrals.push(central);
    offset += local.byteLength;
  }
  const cdSize = centrals.reduce((n, c) => n + c.byteLength, 0);
  const eocd = new Uint8Array(22 + comment.byteLength);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, options.recordedCount ?? entries.length, true);
  ev.setUint16(10, options.recordedCount ?? entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, comment.byteLength, true);
  eocd.set(comment, 22);
  return concat([...locals, ...centrals, eocd]);
}

function asZip64(base: Uint8Array, recordedCount: bigint): Uint8Array {
  const eocdAt = base.byteLength - 22;
  const bv = new DataView(base.buffer, base.byteOffset, base.byteLength);
  const head = base.subarray(0, eocdAt);
  const record = new DataView(new ArrayBuffer(56));
  record.setUint32(0, 0x06064b50, true);
  record.setBigUint64(4, 44n, true);
  record.setBigUint64(24, recordedCount, true);
  record.setBigUint64(32, recordedCount, true);
  record.setBigUint64(40, BigInt(bv.getUint32(eocdAt + 12, true)), true);
  record.setBigUint64(48, BigInt(bv.getUint32(eocdAt + 16, true)), true);
  const locator = new DataView(new ArrayBuffer(20));
  locator.setUint32(0, 0x07064b50, true);
  locator.setBigUint64(8, BigInt(head.byteLength), true);
  locator.setUint32(16, 1, true);
  const eocd = base.slice(eocdAt);
  const ev = new DataView(eocd.buffer);
  ev.setUint16(8, 0xffff, true);
  ev.setUint16(10, 0xffff, true);
  ev.setUint32(12, 0xffffffff, true);
  ev.setUint32(16, 0xffffffff, true);
  return concat([head, new Uint8Array(record.buffer), new Uint8Array(locator.buffer), eocd]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

async function stored(bytes: Uint8Array) {
  const storage = new MemoryFileStorage();
  const source: ArchiveSource = { key: "assets/x/a.zip", size: bytes.byteLength, filename: "a.zip" };
  await storage.put(source.key, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
  return { storage, source };
}

async function open(bytes: Uint8Array) {
  const { storage, source } = await stored(bytes);
  return openArchive({ storage, archives: createArchiveCache() }, source);
}

async function listNames(bytes: Uint8Array): Promise<string[]> {
  const opened = await open(bytes);
  if (!opened.ok) throw new Error(`refused: ${opened.reason}`);
  return (await opened.reader.list({ limit: 10_000 })).entries.map((e) => e.path);
}

const fakeEocd = () => {
  const fake = new Uint8Array(22);
  new DataView(fake.buffer).setUint32(0, 0x06054b50, true);
  return fake;
};

describe("hostile end records answer what Go's archive/zip answers", () => {
  test("an archive comment ending in an empty EOCD lists nothing, as the extractor extracts nothing", async () => {
    const bytes = zipRaw([{ name: enc.encode("a.txt"), data: enc.encode("hello") }], { comment: fakeEocd() });
    expect(await listNames(bytes)).toEqual([]);
  });

  test("a last EOCD whose comment runs past the end of the file is not a zip", async () => {
    const truncated = new Uint8Array(30);
    const tv = new DataView(truncated.buffer);
    tv.setUint32(0, 0x06054b50, true);
    tv.setUint16(20, 100, true);
    const bytes = zipRaw([{ name: enc.encode("a.txt"), data: enc.encode("hello") }], { comment: truncated });
    expect(await open(bytes)).toEqual({ ok: false, reason: "not-zip" });
  });

  test("65,536 records after the ones the end record admits to are refused, though the count agrees modulo 65,536", async () => {
    const entries = Array.from({ length: 65_537 }, (_, i) => ({ name: enc.encode(i === 0 ? "a.txt" : "b.txt") }));
    const bytes = zipRaw(entries, { recordedCount: 1 });
    const end = new DataView(bytes.buffer, bytes.byteLength - 22);
    const recordBytes = 46 + 5;
    end.setUint32(12, recordBytes, true);
    expect(await open(bytes)).toEqual({ ok: false, reason: "corrupt" });
  }, 30_000);

  test("a name keeps every byte order mark but its first, and paging through such names ends", async () => {
    const mark = "\ufeff";
    const names = [`${mark}a`, "b", "c", `${mark}d/x`];
    const opened = await open(zipRaw(names.map((name) => ({ name: enc.encode(`${mark}${name}`) }))));
    if (!opened.ok) throw new Error(opened.reason);
    const seen: string[] = [];
    let after: string | undefined;
    do {
      const page = await opened.reader.list({ limit: 1, after });
      seen.push(...page.entries.map((e) => e.path));
      after = page.next;
    } while (after !== undefined && seen.length < 10);
    expect(new Set(seen)).toEqual(new Set(names));
    expect(seen).toHaveLength(4);
    const folders = await opened.reader.list({ limit: 10, delimiter: "/" });
    expect(folders.commonPrefixes).toEqual([`${mark}d/`]);
  });

  test("an EOCD whose entry count disagrees with the directory is refused as corrupt", async () => {
    const bytes = zipRaw(
      [
        { name: enc.encode("a.txt"), data: enc.encode("1") },
        { name: enc.encode("b.txt"), data: enc.encode("2") },
      ],
      { recordedCount: 5 },
    );
    expect(await open(bytes)).toEqual({ ok: false, reason: "corrupt" });
  });

  test.each([2n ** 40n, 2n ** 60n, 30_000_000n])("a zip64 record claiming %s entries over one record is refused, not thrown", async (claim) => {
    const bytes = asZip64(zipRaw([{ name: enc.encode("a.txt"), data: enc.encode("1") }]), claim);
    expect(await open(bytes)).toEqual({ ok: false, reason: "corrupt" });
  });

  test("a count that only agrees modulo 65,536 opens, reports the records it holds, and sizes nothing from the claim", async () => {
    const bytes = asZip64(zipRaw([{ name: enc.encode("a.txt"), data: enc.encode("1") }]), 65_537n);
    const original = globalThis.ArrayBuffer;
    let largest = 0;
    globalThis.ArrayBuffer = new Proxy(original, {
      construct(target, args) {
        largest = Math.max(largest, Number(args[0] ?? 0));
        return Reflect.construct(target, args);
      },
    });
    let opened;
    try {
      opened = await open(bytes);
    } finally {
      globalThis.ArrayBuffer = original;
    }
    if (!opened.ok) throw new Error(`refused: ${opened.reason}`);
    expect(opened.reader.entryCount).toBe(1);
    expect(largest).toBeLessThan(1 << 20);
  });
});

describe("a name whose UTF-8 form outgrows 65,535 bytes (25,000 half-width katakana, 3 bytes each)", () => {
  const bytes = () => zipRaw([{ name: new Uint8Array(25_000).fill(0xb0) }, { name: enc.encode("ok.txt") }]);

  test("is listed", async () => {
    const names = await listNames(bytes());
    expect(names.map((n) => n.length).sort((a, b) => a - b)).toEqual([6, 25_000]);
  });

  test("is listed the same by the scan view and the memory view", async () => {
    const { storage, source } = await stored(bytes());
    const memory = await buildView(storage, source, () => {});
    const scan = await buildView(storage, source, () => {}, 0);
    if (!memory.ok || !scan.ok) throw new Error("refused");
    const list = async (built: typeof memory) =>
      built.ok ? (await built.view.list({ prefix: "", delimiter: "", after: "", limit: 10_000 })).entries.map((e) => e.path) : [];
    const listed = await list(memory);
    expect(await list(scan)).toEqual(listed);
    const long = listed.find((p) => p.length === 25_000)!;
    expect((await memory.view.find(long))?.path).toBe(long);
    expect((await scan.view.find(long))?.path).toBe(long);
  });
});

describe("a record that repeats its Unicode Path field", () => {
  const pathField = (crc: number, path: string, version = 1) => {
    const body = enc.encode(path);
    const field = new Uint8Array(9 + body.byteLength);
    const view = new DataView(field.buffer);
    view.setUint16(0, 0x7075, true);
    view.setUint16(2, 5 + body.byteLength, true);
    view.setUint8(4, version);
    view.setUint32(5, crc, true);
    field.set(body, 9);
    return field;
  };
  const LONGEST = 0xffff;

  test("is named by the last field whose CRC matches its raw name", async () => {
    const name = new Uint8Array([0xff, 0xfe, 0x31]);
    const extra = concat([pathField(crc32(name), "first.txt"), pathField(crc32(name), "last.txt"), pathField(crc32(name) ^ 1, "other.txt")]);
    expect(await listNames(zipRaw([{ name, extra }]))).toEqual(["last.txt"]);
  });

  // The cost is compared with that of the same entries whose fields, all but
  // the last, are of a version that is ignored. The two differ only in how often
  // a name could be checksummed, so the speed of the machine cancels out.
  test("costs one checksum of its name, however many fields it holds", async () => {
    const paths = ["0.txt", "1.txt"];
    const archive = (field: Uint8Array) => zipRaw(paths.map((path, i) => {
      const name = new Uint8Array(LONGEST).fill(0xe0 + i);
      const last = pathField(crc32(name), path);
      return { name, extra: concat([...Array.from({ length: 1000 }, () => field), last]) };
    }));
    const cost = async (bytes: Uint8Array) => {
      const before = process.cpuUsage();
      expect(await listNames(bytes)).toEqual(paths);
      const { user, system } = process.cpuUsage(before);
      return user + system;
    };

    const once = archive(pathField(0, "", 2));
    const repeated = archive(pathField(0, ""));
    const ratios: number[] = [];
    while (ratios.length < 3 && !ratios.some((r) => r <= 10)) {
      const baseline = await cost(once);
      ratios.push((await cost(repeated)) / baseline);
    }
    expect(Math.min(...ratios)).toBeLessThanOrEqual(10);
  }, 120_000);
});
