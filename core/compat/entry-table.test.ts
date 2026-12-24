import { describe, expect, test, vi } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { writeZip, type SyntheticEntry } from "../../adapters/memory/zip";
import { zipEntryName } from "./entry-names";
import { buildEntryTable, TABLE_LIMITS, type NamingRule, type TableLimits } from "./entry-table";
import { readTable } from "./entry-table-format";
import type { FolderKey } from "./model";

const FOLDER = "assets/ab/cd/" as FolderKey;
const KEY = "assets/a1/original";
const text = (s: string) => new TextEncoder().encode(s);
const bytesOf = (...bytes: number[]) => Uint8Array.from(bytes);

type Shape = string | { raw: Uint8Array };
const entryOf = (shape: Shape, i: number): SyntheticEntry =>
  typeof shape === "string" ? { name: shape, data: text(`body ${i}`) } : { name: "", rawName: shape.raw, data: text(`body ${i}`) };

async function stored(zip: Uint8Array) {
  const storage = new MemoryFileStorage();
  await storage.put(KEY, new Blob([zip as Uint8Array<ArrayBuffer>]).stream(), "application/zip", zip.byteLength);
  return storage;
}

async function build(zip: Uint8Array, over: Partial<NamingRule> = {}, limits?: TableLimits) {
  const storage = await stored(zip);
  const rule: NamingRule = { folder: FOLDER, objectName: "site.zip", strip: "skip-top", ...over };
  const built = await buildEntryTable(storage, KEY, zip.byteLength, rule, limits);
  const identity = { ...rule, size: zip.byteLength, etag: (await storage.head(KEY))!.etag ?? null };
  return { built, identity };
}

async function tableOf(zip: Uint8Array, over: Partial<NamingRule> = {}) {
  const { built, identity } = await build(zip, over);
  if (!built.ok) throw new Error(built.reason);
  const table = readTable(built.bytes, identity);
  if (!table) throw new Error("the table does not read back");
  return { table, bytes: built.bytes, identity };
}

async function namesOf(shapes: Shape[], over: Partial<NamingRule> = {}): Promise<string[]> {
  const { table } = await tableOf(writeZip(shapes.map(entryOf)), over);
  return (await table.list({ prefix: "", delimiter: "", after: "", limit: 1000 })).entries.map((e) => e.path);
}

const SJIS_TOKYO = [0x93, 0x8c, 0x8b, 0x9e];

test("a table gives every entry past a path, by path", async () => {
  const { table } = await tableOf(writeZip(["b.txt", "a.txt", "c.txt"].map(entryOf)));
  const pathsAfter = async (after: string) => {
    const paths: string[] = [];
    for await (const entries of table.entries({ prefix: "", after })) paths.push(...entries.map((e) => e.path));
    return paths;
  };
  const all = await pathsAfter("");
  expect(all.map((path) => path.split("/").pop())).toEqual(["a.txt", "b.txt", "c.txt"]);
  expect(await pathsAfter(all[0])).toEqual(all.slice(1));
  expect(await pathsAfter(all[2])).toEqual([]);
});

describe("the names gcs-unzip gives the entries of site.zip", () => {
  test.each<[string, Shape[], string[]]>([
    ["files at the root", ["a.txt", "b/c.txt"], ["site/a.txt", "site/b/c.txt"]],
    ["one top folder named like the archive", ["site/", "site/a.txt", "site/b/c.txt"], ["site/a.txt", "site/b/c.txt"]],
    ["one top folder with another name", ["other/a.txt"], ["site/other/a.txt"]],
    ["a file beside the top folder", ["site/a.txt", "readme.md"], ["site/readme.md", "site/site/a.txt"]],
    ["__MACOSX beside the top folder", ["site/a.txt", "__MACOSX/site/._a.txt"], ["site/a.txt"]],
    [".DS_Store beside the top folder", ["site/a.txt", ".DS_Store"], ["site/a.txt"]],
    ["Thumbs.db beside the top folder", ["site/a.txt", "Thumbs.db"], ["site/a.txt"]],
    ["metadata deep inside", ["a/.DS_Store", "a/Thumbs.db", "a/__MACOSX", "a/__MACOSX/b", "a/b"], ["site/a/b"]],
    ["names that only look like metadata", ["thumbs.db", ".DS_Store/x", "__macosx/x"], ["site/.DS_Store/x", "site/__macosx/x", "site/thumbs.db"]],
    ["an empty sibling directory", ["site/a.txt", "empty/"], ["site/a.txt"]],
    ["the top folder in another case", ["Site/a.txt"], ["site/Site/a.txt"]],
    ["a top folder whose name only starts alike", ["site2/a.txt"], ["site/site2/a.txt"]],
    ["the top folder twice", ["site/site/a.txt"], ["site/site/a.txt"]],
    ["./ prefixes", ["./site/a.txt"], ["site/site/a.txt"]],
    ["doubled and leading slashes", ["/a.txt", "b//c.txt"], ["site/a.txt", "site/b/c.txt"]],
    ["backslashes", ["site\\a.txt", "site\\b\\c.txt"], ["site/a.txt", "site/b/c.txt"]],
    ["a Shift-JIS name", [{ raw: bytesOf(...SJIS_TOKYO, 0x2f, 0x61) }], ["site/東京/a"]],
    ["a Shift-JIS trail byte that is a backslash", [{ raw: bytesOf(0x95, 0x5c, 0x2e, 0x74) }], ["site/表.t"]],
    ["a UTF-8 name in NFD", ["か\u3099.txt"], ["site/か\u3099.txt"]],
    [".. inside the folder", ["b/../a.txt", "../site/b.txt"], ["site/a.txt", "site/b.txt"]],
    [".. to a sibling of the folder", ["../up.txt", "x/../../site2/a.txt", "ok.txt"], ["site/ok.txt"]],
    [".. out of the folder", ["../../evil.txt", "ok.txt"], ["site/ok.txt"]],
    ["a file named like the archive's folder", ["site"], ["site"]],
    ["no entries", [], []],
  ])("%s", async (_, shapes, names) => {
    expect(await namesOf(shapes)).toEqual(names);
  });

  test("the name loses its last extension only, and an archive that names no folder has no entries", async () => {
    expect(await namesOf(["a.txt"], { objectName: "site.v1.zip" })).toEqual(["site.v1/a.txt"]);
    for (const objectName of [".zip", "..zip", "...zip"]) expect(await namesOf(["a.txt", "/../b.txt"], { objectName })).toEqual([]);
  });

  test("without skip-top the top folder stays", async () => {
    expect(await namesOf(["site/a.txt"], { strip: "none" })).toEqual(["site/site/a.txt"]);
  });

  test("a later entry wins, also when only cleaning makes the names equal", async () => {
    const { table } = await tableOf(writeZip([{ name: "a.txt", data: text("first") }, { name: "x/../a.txt", data: text("the last") }]));
    expect(table.entryCount).toBe(1);
    expect(await table.find("site/a.txt")).toMatchObject({ size: 8 });
  });

  test("matching is byte for byte", async () => {
    const { table } = await tableOf(writeZip([{ name: "Ａ.txt", data: text("x") }]));
    expect(await table.find("site/Ａ.txt")).not.toBeNull();
    for (const other of ["site/A.txt", "site/ａ.txt", "site/Ａ.TXT", "Ａ.txt", ""]) expect(await table.find(other)).toBeNull();
  });

  test("names no object key may hold are left out: a line break, over 1,024 bytes, the original's own", async () => {
    const long = "n".repeat(1024 - FOLDER.length - "site/".length);
    expect(await namesOf([long, `${long}n`, "a\nb", "../site.zip", "ok"])).toEqual([`site/${long}`, "site/ok"]);
  });

  test("names no XML listing can carry are left out", async () => {
    expect(await namesOf(["a\u0000", "b\u0001x", "c\u001f", "d\ufffe", "e\uffff", "f\tx", "g\u007f"])).toEqual(["site/f\tx", "site/g\u007f"]);
  });

  test("Shift-JIS decodes as golang.org/x/text does, whatever the bytes", () => {
    expect(zipEntryName(bytesOf(0x80, 0xa0, 0xfd, 0xb1))).toBe("\u0080\ufffd\ufffdｱ");
    expect(zipEntryName(bytesOf(0x81))).toBe("\ufffd");
    expect(zipEntryName(bytesOf(0x81, 0x20))).toBe("\ufffd ");
    expect(zipEntryName(bytesOf(0xf0, 0x40, 0x41))).toBe("\ufffdA");
    expect(zipEntryName(text("\ufeffa"))).toBe("\ufeffa");
  });
});

describe("a table", () => {
  const zip = writeZip(["b", "a", "é", "\u{1f600}", "\ufffd", "a/b"].map(entryOf));

  test("is in UTF-8 byte order and pages after any name", async () => {
    const { table } = await tableOf(zip);
    const first = await table.list({ prefix: "", delimiter: "", after: "", limit: 4 });
    expect(first.entries.map((e) => e.path)).toEqual(["site/a", "site/a/b", "site/b", "site/é"]);
    const second = await table.list({ prefix: "", delimiter: "", after: "site/é", limit: 4 });
    expect(second.entries.map((e) => e.path)).toEqual(["site/\ufffd", "site/\u{1f600}"]);
    expect(second.next).toBeUndefined();
    expect((await table.list({ prefix: "", delimiter: "", after: "site/a0", limit: 1 })).entries[0].path).toBe("site/b");
  });

  test("is the same bytes from every builder", async () => {
    const [one, two] = await Promise.all([tableOf(zip), tableOf(zip)]);
    expect(one.bytes).toEqual(two.bytes);
  });

  test("reads back only for the archive and the rule it was built from", async () => {
    const { bytes, identity } = await tableOf(zip);
    for (const other of [
      { size: identity.size + 1 }, { etag: '"other"' }, { etag: null }, { strip: "none" as const }, { objectName: "x.zip" },
      { folder: "assets/ab/ce/" as FolderKey },
    ]) expect(readTable(bytes, { ...identity, ...other })).toBeNull();
  });

  test("does not read back with any byte changed or cut off", async () => {
    const { bytes, identity } = await tableOf(zip);
    for (let i = 0; i < bytes.byteLength; i++) {
      const damaged = bytes.slice();
      damaged[i] ^= 0x01;
      expect(readTable(damaged, identity), `byte ${i}`).toBeNull();
    }
    for (const length of [0, 7, 31, 32, bytes.byteLength - 1]) expect(readTable(bytes.slice(0, length), identity)).toBeNull();
    expect(readTable(new Uint8Array([...bytes, 0]), identity)).toBeNull();
  });
});

describe("limits", () => {
  const zip = writeZip(["a", "b", "c"].map(entryOf));

  test("an archive at a limit builds and one over it is too-large, with no partial table", async () => {
    expect((await build(zip, {}, { ...TABLE_LIMITS, maxEntries: 3 })).built.ok).toBe(true);
    for (const limits of [{ maxEntries: 2 }, { maxDirectoryBytes: 100 }, { maxTableBytes: 3 * 48 + 17 }]) {
      expect((await build(zip, {}, { ...TABLE_LIMITS, ...limits })).built).toEqual({ ok: false, reason: "too-large" });
    }
  });

  test("100,000 entries build and 100,001 do not", async () => {
    const many = Array.from({ length: 100_001 }, (_, i) => ({ name: `f${i}`, data: new Uint8Array(0) }));
    expect((await build(writeZip(many))).built).toEqual({ ok: false, reason: "too-large" });
    const { table } = await tableOf(writeZip(many.slice(1)));
    expect(table.entryCount).toBe(100_000);
  }, 120_000);

  test("a directory over its limit is refused before it is read", async () => {
    const storage = await stored(writeZip(Array.from({ length: 30_000 }, (_, i) => ({ name: `${"d".repeat(60)}${i}`, data: new Uint8Array(0) }))));
    const { size } = (await storage.head(KEY))!;
    const get = vi.spyOn(storage, "get");
    const rule = { folder: FOLDER, objectName: "site.zip", strip: "none" as const };
    expect(await buildEntryTable(storage, KEY, size, rule, { ...TABLE_LIMITS, maxDirectoryBytes: 1 << 20 })).toEqual({ ok: false, reason: "too-large" });
    expect(get.mock.calls.every(([, range]) => range !== undefined && range.length <= 1 << 20)).toBe(true);
  });
});

describe("hostile and broken directories", () => {
  test.each<[string, Uint8Array]>([
    ["no zip at all", text("hello")],
    ["an empty object", new Uint8Array(0)],
    ["a cut archive", writeZip(["a"].map(entryOf)).slice(0, -30)],
  ])("%s has no table", async (_, bytes) => {
    expect((await build(bytes)).built.ok).toBe(false);
  });

  test("an entry whose declared size no reader can hold is left out, and the others stay", async () => {
    const zip = (zip64Size: bigint) => writeZip([{ name: "big", data: text("x"), zip64Size }, entryOf("small", 1)]);
    const paths = async (size: bigint) =>
      (await (await tableOf(zip(size))).table.list({ prefix: "", delimiter: "", after: "", limit: 10 })).entries.map((e) => e.path);
    expect(await paths(2n ** 53n - 1n)).toEqual(["site/big", "site/small"]);
    expect(await paths(2n ** 53n)).toEqual(["site/small"]);
    expect(await paths(2n ** 64n - 1n)).toEqual(["site/small"]);
  });

  test("an archive named with a backslash has no entries, since none could be read", async () => {
    expect(await namesOf(["x.txt"], { objectName: "a\\b.zip" })).toEqual([]);
  });

  test("random damage in the directory either fails or gives a table that is well formed", async () => {
    const zip = writeZip(["a", "b/c", "site/d", "../e"].map(entryOf));
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let trial = 0; trial < 500; trial++) {
      const bad = zip.slice();
      for (let k = 0; k <= rnd(3); k++) bad[bad.byteLength - 1 - rnd(230)] = rnd(256);
      const { built, identity } = await build(bad);
      if (!built.ok) continue;
      const table = readTable(built.bytes, identity);
      expect(table).not.toBeNull();
      const { entries } = await table!.list({ prefix: "", delimiter: "", after: "", limit: 100 });
      for (const { path } of entries) expect(path.split("/")).not.toContain("..");
    }
  }, 30_000);
});
