import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import type { FileStorage } from "../asset/repository";
import { createArchiveCache, openArchive, toArchivePath } from "./index";
import { gzipMember } from "./transmux";
import type { TableEntry } from "./table";
import { crc32 } from "./zip/directory";
import { readEntryBytes } from "./zip/entry";

const FIXTURES = new URL("../../scripts/fixtures/zip/data/", import.meta.url);

interface Golden {
  archive: string;
  entries: { path: string; size: number; crc32: string }[];
}

const goldens = readdirSync(FIXTURES)
  .filter((f) => f.endsWith(".golden.json"))
  .map((f) => JSON.parse(readFileSync(new URL(f, FIXTURES), "utf8")) as Golden);

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const gunzip = (member: Uint8Array) => bytesOf(new Blob([member as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip")));

describe("gzipMember", () => {
  test("wraps raw deflate as one member that DecompressionStream reads to the end", async () => {
    const plain = new TextEncoder().encode("a".repeat(70_000) + "tail");
    const member = await bytesOf(gzipMember(new Blob([deflateRawSync(plain) as BlobPart]).stream(), crc32(plain), plain.byteLength));
    expect([...member.subarray(0, 4)]).toEqual([0x1f, 0x8b, 8, 0]);
    expect(await gunzip(member)).toEqual(plain);
  });

  test("a wrong trailer CRC fails the decode instead of passing silently", async () => {
    const plain = new TextEncoder().encode("checked by the client");
    const member = await bytesOf(gzipMember(new Blob([deflateRawSync(plain) as BlobPart]).stream(), crc32(plain) ^ 1, plain.byteLength));
    await expect(gunzip(member)).rejects.toThrow();
  });

  const counted = (failAt = Infinity) => {
    const source = { reads: 0, cancelled: undefined as unknown };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (++source.reads === failAt) return c.error(new Error("storage is down"));
          c.enqueue(new Uint8Array(1000));
        },
        cancel: (reason) => void (source.cancelled = reason),
      },
      { highWaterMark: 0 },
    );
    return { source, reader: gzipMember(body, 0, 0).getReader() };
  };

  test("reads its source at the pace of its reader, and cancels it when the reader leaves", async () => {
    const { source, reader } = counted();
    await reader.read();
    expect(source.reads).toBe(0);
    await reader.read();
    await new Promise((r) => setTimeout(r, 10));
    expect(source.reads).toBe(1);
    await reader.cancel("left");
    expect(source.cancelled).toBe("left");
  });

  test("fails when its source fails, without a trailer", async () => {
    const { reader } = counted(2);
    expect((await reader.read()).value?.byteLength).toBe(10);
    expect((await reader.read()).value?.byteLength).toBe(1000);
    await expect(reader.read()).rejects.toThrow("storage is down");
  });

  test("sends an entry in chunks as large as storage fills, not the 4 KiB it gives by itself", async () => {
    const plain = randomBytes(1_000_000);
    const raw = deflateRawSync(plain);
    const name = Buffer.from("a.json");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const object = Buffer.concat([local, name, raw]);
    let at = 0;
    const body = new ReadableStream({
      type: "bytes",
      autoAllocateChunkSize: 4096,
      pull(c) {
        const request = c.byobRequest!;
        const view = request.view!;
        const n = Math.min(view.byteLength, object.length - at);
        new Uint8Array(view.buffer, view.byteOffset, n).set(object.subarray(at, at + n));
        at += n;
        if (n === 0) c.close();
        request.respond(n);
      },
    }) as ReadableStream<Uint8Array>;
    const storage = { get: async () => ({ body }) } as unknown as FileStorage;
    const read = await readEntryBytes({ storage, key: "k", dataEnd: object.length, etag: undefined }, {
      localHeaderOffset: 0, compressedSize: raw.length, size: plain.length, crc32: crc32(plain), method: 8, cdNameLength: name.length, cdNameCrc: crc32(name),
    } as TableEntry);
    if (!read.ok) throw new Error(read.reason);
    const chunks: Uint8Array[] = [];
    const reader = gzipMember(read.body, crc32(plain), plain.length).getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value);
    expect(Buffer.from(await gunzip(Buffer.concat(chunks))).equals(plain)).toBe(true);
    expect(chunks.length).toBeLessThan(raw.length / (32 * 1024));
  });
});

describe("every deflate entry of every fixture round-trips through DecompressionStream", () => {
  for (const golden of goldens) {
    test(golden.archive, async () => {
      const bytes = new Uint8Array(readFileSync(new URL(golden.archive, FIXTURES)));
      const storage = new MemoryFileStorage();
      const key = `assets/x/${golden.archive}`;
      await storage.put(key, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
      const opened = await openArchive({ storage, archives: createArchiveCache() }, { key, size: bytes.byteLength, filename: golden.archive });
      if (!opened.ok) throw new Error(opened.reason);

      for (const entry of golden.entries) {
        const read = await opened.reader.open(toArchivePath(entry.path)!);
        if (!read.ok) throw new Error(`${entry.path}: ${read.reason}`);
        const body = await bytesOf(read.file.body);
        const plain = read.file.contentEncoding === "gzip" ? await gunzip(body) : body;
        if (read.file.contentEncoding === "gzip") expect(body.byteLength).toBe(read.file.size);
        expect({ path: entry.path, size: plain.byteLength, crc32: crc32(plain).toString(16).padStart(8, "0") }).toEqual(entry);
        expect(read.originalSize).toBe(entry.size);
      }
    });
  }
});
