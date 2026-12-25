import { crc32, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { FileStorage } from "../../asset/repository";
import { openArchive } from "../index";
import { listing, pacedStorage, readEntry, stored } from "../testing/harness";
import { concat, END, gzipOf, padded, pax, tarHeader, tarOf, type TarFile } from "../testing/tar-index";
import { SCAN_LIMITS, scanTar, type ScanLimits } from "./scan";

const MIB = 1024 * 1024;
const files: TarFile[] = [{ name: "site/a.txt", data: Buffer.from("first") }, { name: "site/b/c.txt", data: Buffer.alloc(70_000, "c") }, { name: "site/a.txt", data: Buffer.from("second") }];
const TAR = tarOf(files);
const GZ = gzipOf(TAR);
const tarSource = { filename: "site.tar", format: "tar" } as const;
const gzSource = { filename: "site.tar.gz", format: "tar.gz" } as const;

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (warn = vi.spyOn(console, "warn").mockImplementation(() => {})));
afterEach(() => warn.mockRestore());

async function scan(format: "tar" | "tar.gz", bytes: Uint8Array, limits: Partial<ScanLimits> = {}) {
  const { storage, put } = pacedStorage();
  await put("k", bytes);
  return scanTar(storage, { key: "k", size: bytes.byteLength, filename: `x.${format}`, format }, { ...SCAN_LIMITS, ...limits });
}

describe.each([[tarSource, TAR], [gzSource, GZ]] as const)("$filename", (source, original) => {
  test("lists what extraction keeps: the last of two equal paths, without the root folder", async () => {
    const reader = await (await stored(source, { original })).reader();
    expect(reader.rootPrefix).toBe("site/");
    expect(reader.entryCount).toBe(3);
    expect((await listing(reader)).map((e) => [e.path, e.size])).toEqual([["a.txt", 6], ["b/c.txt", 70_000]]);
    expect((await readEntry(reader, "a.txt")).bytes.toString()).toBe("second");
  });

  test("another filename for the same original has its own root folder and its own cache entry", async () => {
    const h = await stored(source, { original });
    await h.reader();
    const other = await openArchive(h.deps, { ...h.source, filename: `other.${source.format}` });
    expect(other.ok && (await listing(other.reader)).map((e) => e.path)).toEqual(["site/a.txt", "site/b/c.txt"]);
  });

  test("a warm open reads nothing, and a refusal is remembered", async () => {
    const h = await stored(source, { original });
    await h.reader();
    const reads = h.reads.length;
    await h.reader();
    expect(h.reads).toHaveLength(reads);

    const bad = await stored(source, { original: Buffer.alloc(2000, "no archive") });
    expect(await bad.open()).toMatchObject({ ok: false });
    expect(await bad.open()).toMatchObject({ ok: false });
    expect(bad.reads).toHaveLength(1);
  });

  test("an original that storage holds encoded, replaced or not at all is not read", async () => {
    const h = await stored(source, { original });
    await h.put(h.source.key, original, "gzip");
    expect(await h.open()).toEqual({ ok: false, reason: "encoded-original" });
    const shorter = await stored(source, { original });
    await shorter.put(shorter.source.key, original.subarray(1));
    expect(await shorter.open()).toEqual({ ok: false, reason: "missing" });
    await shorter.storage.delete(shorter.source.key);
    expect(await shorter.open()).toEqual({ ok: false, reason: "missing" });
  });

  test("an original replaced under an open reader is noticed", async () => {
    const h = await stored(source, { original });
    const reader = await h.reader();
    const other = original.slice();
    other[original.byteLength - 1] ^= 1;
    await h.put(h.source.key, other);
    await expect(readEntry(reader, "b/c.txt")).rejects.toThrow("changed");
  });
});

test("an empty original is no archive", async () => {
  expect(await scan("tar", new Uint8Array(0))).toEqual({ ok: false, reason: "corrupt" });
});

test.each(["tar.xz", "tar.zst", "7z"] as const)("a %s without an index is not looked into", async (format) => {
  const h = await stored({ filename: `x.${format}`, format }, { original: TAR });
  expect(await h.open()).toEqual({ ok: false, reason: "not-indexed" });
  expect(h.reads).toHaveLength(0);
});

describe("a gzip file that decoders take differently", () => {
  const withHeader = (flags: number, ...more: Uint8Array[]) => concat(Uint8Array.of(0x1f, 0x8b, 8, flags, 0, 0, 0, 0, 0, 255), ...more, GZ.subarray(10));
  const text = (length: number) => concat(new Uint8Array(length).fill(0x61), new Uint8Array(1));
  const headerChecksum = new Uint8Array(Uint16Array.of(crc32(Uint8Array.of(0x1f, 0x8b, 8, 2, 0, 0, 0, 0, 0, 255)) & 0xffff).buffer);
  const changed = (fromEnd: number) => {
    const bytes = GZ.slice();
    bytes[bytes.byteLength - fromEnd] ^= 1;
    return bytes;
  };

  test.each<[string, Uint8Array]>([
    ["an extra field", withHeader(4, Uint8Array.of(3, 0, 1, 2, 3))],
    ["an empty extra field", withHeader(4, new Uint8Array(2))],
    ["a name of 511 bytes", withHeader(8, text(511))],
    ["a comment", withHeader(16, text(5))],
    ["all three", withHeader(28, Uint8Array.of(1, 0, 9), text(4), text(5))],
  ])("is read with %s", async (_, bytes) => {
    expect(await scan("tar.gz", bytes)).toMatchObject({ ok: true });
  });

  test.each<[string, Uint8Array]>([
    ["a name of 512 bytes", withHeader(8, text(512))],
    ["a comment of 512 bytes", withHeader(16, text(512))],
    ["a header checksum, though it is right", withHeader(2, headerChecksum)],
    ["a reserved flag", withHeader(32)],
    ["another method", concat(Uint8Array.of(0x1f, 0x8b, 7), GZ.subarray(3))],
    ["a second member", concat(gzipSync(TAR.subarray(0, 5000)), gzipSync(TAR.subarray(5000)))],
    ["a second member past the tar's end", concat(GZ, gzipSync(Buffer.from("more")))],
    ["bytes after its end", concat(GZ, Buffer.from("more"))],
    ["a wrong CRC-32", changed(8)],
    ["a wrong length", changed(4)],
    ["its last bytes missing", GZ.subarray(0, -3)],
    ["a tar without its end marker", gzipOf(TAR.subarray(0, -END.byteLength))],
  ])("is refused with %s", async (_, bytes) => {
    expect(await scan("tar.gz", bytes)).toMatchObject({ ok: false, reason: expect.stringMatching(/^(corrupt|ambiguous)$/) });
  });
});

describe("limits", () => {
  /** A stored object made as it is read, `blocks` 512-byte blocks long. */
  const endless = (block: Uint8Array, blocks: number): FileStorage => {
    const many = concat(...Array.from({ length: 256 }, () => block));
    const size = blocks * 512;
    const file = { size, contentType: "", etag: '"x"' };
    let left = size;
    const pull = (c: ReadableStreamDefaultController<Uint8Array>) => {
      if (left === 0) return c.close();
      const next = many.slice(0, left);
      left -= next.byteLength;
      c.enqueue(next);
    };
    return { head: async () => file, get: async () => ({ ...file, body: new ReadableStream({ pull }) }) } as unknown as FileStorage;
  };
  const unread = new Proxy({}, { get: () => () => { throw new Error("storage was read"); } }) as FileStorage;

  test("the stored size, known before any read", async () => {
    for (const [format, most] of [["tar", 128 * MIB], ["tar.gz", 32 * MIB]] as const) {
      const source = { key: "k", filename: "x", format };
      expect(await scanTar(unread, { ...source, size: most + 1 })).toEqual({ ok: false, reason: "too-large" });
      await expect(scanTar(unread, { ...source, size: most })).rejects.toThrow("storage was read");
    }
  });

  test("100,000 entries", async () => {
    const header = tarHeader({ name: "a" });
    for (const [entries, ok] of [[100_000, true], [100_001, false]] as const) {
      const built = await scanTar(endless(header, entries), { key: "k", size: entries * 512, filename: "x.tar", format: "tar" });
      expect(built).toMatchObject(ok ? { ok } : { ok, reason: "too-large" });
    }
  }, 30_000);

  test("what a tar.gz decodes to", async () => {
    const decoded = concat(tarHeader(files[0]), padded(files[0].data!), new Uint8Array(9 * 512));
    expect(await scan("tar.gz", gzipOf(decoded), { maxDecodedBytes: decoded.byteLength })).toMatchObject({ ok: true });
    expect(await scan("tar.gz", gzipOf(decoded), { maxDecodedBytes: decoded.byteLength - 1 })).toEqual({ ok: false, reason: "too-large" });
    expect(SCAN_LIMITS).toMatchObject({ maxBytes: 128 * MIB, maxDecodedBytes: 64 * MIB });
  });

  test("the table that is held", async () => {
    const long = tarOf(Array.from({ length: 2000 }, (_, i) => ({ name: `${"n".repeat(80)}${i}` })));
    const built = await scan("tar", long);
    if (!built.ok) throw new Error(built.reason);
    expect(await scan("tar", long, { maxTableBytes: 2000 * 52 + 2000 * 84 })).toMatchObject({ ok: true });
    expect(await scan("tar", long, { maxTableBytes: 2000 * 52 + 2000 * 80 })).toEqual({ ok: false, reason: "too-large" });
    expect(SCAN_LIMITS.maxTableBytes).toBe(32 * MIB);
  });
});

test("long names are listed in batches that stay small", async () => {
  const name = (i: number) => `${String(i).padStart(4, "0")}${"/n".repeat(3_900)}`;
  const many = concat(
    ...Array.from({ length: 600 }, (_, i) => [pax({ path: name(i) }), tarHeader({ name: "short", data: Buffer.alloc(0) })]).flat(),
    END,
  );
  const reader = await (await stored(gzSource, { original: gzipOf(many) })).reader();
  const paths: string[] = [];
  for await (const batch of reader.entries("")) {
    const batchBytes = batch.reduce((sum, e) => sum + e.path.length, 0);
    expect(batchBytes).toBeLessThan(MIB + 8_000);
    paths.push(...batch.map((e) => e.path));
  }
  expect(paths.every((path, i) => path === name(i))).toBe(true);
  expect(paths).toHaveLength(600);
});

test("a tar.gz filled with empty deflate blocks waits for its index", async () => {
  const withEmptyBlocks = (bytes: number) => {
    const gz = gzipOf(TAR);
    const empty = Buffer.alloc(bytes - (bytes % 5));
    for (let at = 3; at < empty.length; at += 5) empty.writeUInt16LE(0xffff, at);
    // After the 10 bytes of the gzip header, which gzipOf writes without a filename.
    return concat(gz.subarray(0, 10), empty, gz.subarray(10));
  };
  expect(await scan("tar.gz", withEmptyBlocks(MIB))).toMatchObject({ ok: true });
  expect(await scan("tar.gz", withEmptyBlocks(9 * MIB))).toEqual({ ok: false, reason: "too-large" });
});
