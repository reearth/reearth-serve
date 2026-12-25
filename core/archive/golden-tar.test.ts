import { existsSync, readdirSync, readFileSync } from "node:fs";
import { crc32, gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ArchiveSource } from "./index";
import { listing, readEntry, stored, type Archived } from "./testing/harness";

const DATA = new URL("../../scripts/fixtures/tar/data/", import.meta.url);
const names = readdirSync(DATA).filter((f) => /\.(tar|tar\.gz)$/.test(f));
const read = (name: string) => (existsSync(new URL(name, DATA)) ? new Uint8Array(readFileSync(new URL(name, DATA))) : undefined);
const golden = (name: string) => JSON.parse(readFileSync(new URL(`${name}.golden.json`, DATA), "utf8")).entries;
const source = (name: string): Pick<ArchiveSource, "filename" | "format"> => ({ filename: name, format: name.endsWith(".gz") ? "tar.gz" : "tar" });
const hex = (bytes: Uint8Array) => crc32(bytes).toString(16).padStart(8, "0");

/** What the scan refuses, and only an index can answer. */
const NEEDS_INDEX = ["members.tar.gz", "sparse.tar", "sparse.tar.gz"];

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (warn = vi.spyOn(console, "warn").mockImplementation(() => {})));
afterEach(() => warn.mockRestore());

async function checkAll(name: string, archived: Archived) {
  const h = await stored(source(name), archived);
  const reader = await h.reader();
  expect(await listing(reader)).toEqual(golden(name));
  for (const [i, { path, size, crc32: crc }] of golden(name).entries()) {
    const { file, bytes } = await readEntry(reader, path);
    const data = file.contentEncoding === "gzip" ? gunzipSync(bytes) : bytes;
    expect([path, data.byteLength, hex(data)]).toEqual([path, size, crc]);
    expect(bytes.byteLength).toBe(file.size);
    if (size < 3 || i % 25 > 5) continue;
    const part = await readEntry(reader, path, { kind: "from", first: size >> 1, last: size - 2 });
    expect(part.file.range).toEqual({ offset: size >> 1, length: size - 1 - (size >> 1), totalSize: size });
    expect(part.bytes.equals(data.subarray(size >> 1, size - 1))).toBe(true);
    expect((await readEntry(reader, path, { kind: "suffix", length: 1 })).bytes[0]).toBe(data[size - 1]);
  }
  return { h, reader };
}

describe.each(names)("%s", { timeout: 30_000 }, (name) => {
  test("reads through its index as the extractor stores it", async () => {
    await checkAll(name, { original: read(name)!, index: read(`${name}.index`), pack: read(`${name}.pack`) });
    expect(warn).not.toHaveBeenCalled();
  });

  test("reads without an index the same way, or not at all", async () => {
    const original = read(name)!;
    if (NEEDS_INDEX.includes(name)) expect(await (await stored(source(name), { original })).open()).toMatchObject({ ok: false });
    else await checkAll(name, { original });
  });
});

test("only an entry of whole pack segments goes out as gzip, and parts of it as they are", async () => {
  const name = "sparse.tar.gz";
  const h = await stored(source(name), { original: read(name)!, index: read(`${name}.index`), pack: read(`${name}.pack`) });
  const reader = await h.reader();
  const whole = await readEntry(reader, "large.gml");
  expect(whole.file.contentEncoding).toBe("gzip");
  const part = await readEntry(reader, "large.gml", { kind: "from", first: 0, last: 9 });
  expect(part.file.contentEncoding).toBeUndefined();
  expect(part.file.etag).toBe(`W/${whole.file.etag}`);
  const small = await readEntry(reader, "before.txt");
  expect(small.file.contentEncoding).toBeUndefined();
  expect((await readEntry(reader, "before.txt", { kind: "from", first: 0, last: 1 })).file.etag).toBe(small.file.etag);
});
