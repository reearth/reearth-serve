import { describe, expect, test } from "vitest";
import { concat, END, padded, pax, tarHeader, tarOf, type TarFile } from "../testing/tar-index";
import { createTarParser, type TarEntry } from "./parser";

const MIB = 1024 * 1024;
const utf8 = new TextEncoder();
const LIMITS = { maxBytes: 8 * MIB, maxEntries: 100 };
const file = (name: string, data = "data"): TarFile => ({ name, data: utf8.encode(data) });
const member = (f: TarFile, fields?: Parameters<typeof tarHeader>[1]) => concat(tarHeader(f, fields), padded(f.data ?? new Uint8Array(0)));
const gnuName = (name: string | Uint8Array, type = "L") => {
  const data = typeof name === "string" ? utf8.encode(name) : name;
  return member({ name: "././@LongLink", data, type });
};
const A = member(file("a"));
const patched = (at: number, byte: number) => {
  const block = A.slice();
  block[at] = byte;
  return block;
};

function parse(tar: Uint8Array, { limits = LIMITS, piece = 700 } = {}) {
  const entries: TarEntry[] = [];
  const parser = createTarParser(limits, (e) => entries.push(e));
  for (let at = 0; at < tar.byteLength && parser.push(tar.subarray(at, at + piece)); ) at += piece;
  return { outcome: parser.end(), names: entries.map((e) => e.name), entries };
}

const refusedAs = (reason: string) => ({ ok: false, reason });

describe("what every reader agrees on", () => {
  test.each<[string, Uint8Array, string[]]>([
    ["a file before the end marker", concat(A, END), ["a"]],
    ["one that stops between entries", A, ["a"]],
    ["one zero block and no more", concat(A, new Uint8Array(512)), ["a"]],
    ["anything past the end marker", concat(A, END, utf8.encode("left over")), ["a"]],
    ["a v7 header", concat(member(file("a"), { 257: new Uint8Array(8) }), END), ["a"]],
    ["a GNU header", concat(member(file("a"), { 257: "ustar  \0" }), END), ["a"]],
    ["a ustar prefix", concat(member(file("a"), { 345: "dir" }), END), ["dir/a"]],
    ["a PAX path", concat(pax({ path: "long/名" }), A, END), ["long/名"]],
    ["a PAX size over that of the header", concat(pax({ size: "4" }), member(file("a"), { 124: "00000000000\0" }), END), ["a"]],
    ["a GNU long name, with and without its NUL", concat(gnuName("one\0"), A, gnuName("two"), A, END), ["one", "two"]],
    ["a long link name", concat(gnuName("target\0", "K"), member({ name: "l", type: "2" }), END), ["l"]],
    ["a global header, an entry of its own", concat(pax({ comment: "x" }, "g"), A, END), ["PaxHeaders/x", "a"]],
    ["base-256 numbers", concat(member(file("a"), { 124: Uint8Array.of(0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4) }), END), ["a"]],
  ])("%s", (_, tar, names) => {
    for (const piece of [1, 511, 512, 700, tar.byteLength]) {
      const read = parse(tar, { piece });
      expect(read.outcome.ok).toBe(true);
      expect(read.names).toEqual(names);
    }
  });

  test("says whether the end marker was there, and how long the tar was", () => {
    expect(parse(concat(A, END)).outcome).toEqual({ ok: true, entries: 1, bytes: 2048, closed: true });
    expect(parse(A).outcome).toEqual({ ok: true, entries: 1, bytes: 1024, closed: false });
  });
});

describe("refuses the whole archive over", () => {
  const paxBody = (body: string | Uint8Array) => concat(pax(typeof body === "string" ? utf8.encode(body) : body), A, END);
  test.each<[string, Uint8Array]>([
    ["a wrong checksum", concat(patched(0, 0x62), END)],
    ["a magic of neither kind", concat(member(file("a"), { 257: "ustar 00" }), END)],
    ["a STAR trailer", concat(member(file("a"), { 508: "tar\0" }), END)],
    ["digits past a NUL", concat(member(file("a"), { 124: "4\x003\0\0\0\0\0\0\0\0\0" }), END)],
    ["a size that is no number", concat(member(file("a"), { 124: "0000000004x\0" }), END)],
    ["a negative size", concat(member(file("a"), { 124: new Uint8Array(12).fill(0xff) }), END)],
    ["a size past int64", concat(member(file("a"), { 124: Uint8Array.of(0x80, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0) }), END)],
    ["a time past int64", concat(member(file("a"), { 136: Uint8Array.of(0x80, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0) }), END)],
    ["a mode that is no number", concat(member(file("a"), { 100: "rw-r--r-" }), END)],
    ["a device that is no number", concat(member(file("a"), { 329: "minor  \0" }), END)],
    ["GNU times that are no numbers", concat(member(file("a"), { 257: "ustar  \0", 345: "dir" }), END)],
    ["a name that is no UTF-8", concat(member(file("a"), { 0: Uint8Array.of(0xff, 0x61) }), END)],
    ["a prefix that is no UTF-8", concat(member(file("a"), { 345: Uint8Array.of(0xff) }), END)],
    ["a sparse file", concat(member({ ...file("a"), type: "S" }), END)],
    ["a contiguous file", concat(member({ ...file("a"), type: "7" }), END)],
    ["a type nobody knows", concat(member({ ...file("a"), type: "Z" }), END)],
    ["a directory with data", concat(member({ ...file("a/"), type: "5" }), END)],
    ["an old directory with data", concat(member({ ...file("a/"), type: "\0" }), END)],
    ["a link with data", concat(member({ ...file("a"), type: "1" }), END)],
    ["an entry past a lone zero block", concat(new Uint8Array(512), A, END)],
    ["data that stops early", A.subarray(0, 514)],
    ["padding that stops early", A.subarray(0, 600)],
    ["a header that stops early", concat(A, A.subarray(0, 100))],
    ["a PAX header for nothing", concat(pax({ path: "b" }), END)],
    ["a PAX header at the end", pax({ path: "b" })],
    ["two PAX headers", concat(pax({ path: "b" }), pax({ path: "c" }), A, END)],
    ["two long names", concat(gnuName("b"), gnuName("c"), A, END)],
    ["two long links", concat(gnuName("b", "K"), gnuName("c", "K"), A, END)],
    ["a long name and a PAX path", concat(gnuName("b"), pax({ path: "c" }), A, END)],
    ["an empty long name", concat(gnuName(new Uint8Array(0)), A, END)],
    ["a long name with more past its NUL", concat(gnuName("b\0c"), A, END)],
    ["a global path", concat(pax({ path: "b" }, "g"), A, END)],
    ["a global size", concat(pax({ size: "1" }, "g"), A, END)],
    ["a global header between a name and its entry", concat(gnuName("b"), pax({ comment: "x" }, "g"), A, END)],
    ["a PAX path that is no UTF-8", concat(pax(concat(utf8.encode("9 path="), Uint8Array.of(0xff), utf8.encode("\n"))), A, END)],
    ["an empty PAX path", concat(pax({ path: "" }), A, END)],
    ["a NUL in a PAX path", concat(pax({ path: "b\0c" }), A, END)],
    ["a PAX record given twice", paxBody("9 path=b\n9 path=c\n")],
    ["a PAX sparse map", concat(pax({ "GNU.sparse.major": "1" }), A, END)],
    ["a PAX size that is no number", concat(pax({ size: "+4" }), A, END)],
    ["a negative PAX size", concat(pax({ size: "-4" }), A, END)],
    ["a PAX time that is no number", concat(pax({ mtime: "now" }), A, END)],
    ["a PAX owner that is no number", concat(pax({ uid: "root" }), A, END)],
    ["a PAX length past its header", paxBody("99 path=b\n")],
    ["a PAX length short of its record", paxBody("8 path=b\n")],
    ["a PAX length of 0", paxBody("0 path=b\n")],
    ["a PAX length with a zero before it", paxBody("010 path=b\n")],
    ["a PAX length that is no number", paxBody("+9 path=b\n")],
    ["a PAX length of nothing but digits", paxBody("999999999999")],
    ["a PAX record without a key", paxBody("5 =b\n")],
    ["a PAX record without an equals sign", paxBody("7 path\n")],
    ["a PAX record without its newline", paxBody("9 path=b ")],
  ])("%s", (_, tar) => {
    expect(parse(tar).outcome).toEqual(refusedAs("ambiguous"));
  });
});

describe("limits", () => {
  const two = concat(A, member(file("b")), END);

  test("the length of the tar", () => {
    expect(parse(two, { limits: { ...LIMITS, maxBytes: two.byteLength } }).outcome.ok).toBe(true);
    expect(parse(two, { limits: { ...LIMITS, maxBytes: two.byteLength - 1 } }).outcome).toEqual(refusedAs("too-large"));
  });

  test("a size past that length is refused at its header, before any data", () => {
    for (const header of [tarHeader({ name: "a" }, { 124: "00040000001\0" }), concat(pax({ size: String(8 * MIB + 1) }), tarHeader({ name: "a" }))]) {
      expect(parse(header).outcome).toEqual(refusedAs("too-large"));
    }
  });

  test("the entries, global headers and folders included", () => {
    const tar = concat(A, pax({ comment: "x" }, "g"), member({ name: "d/", type: "5" }), END);
    expect(parse(tar, { limits: { ...LIMITS, maxEntries: 3 } }).outcome).toMatchObject({ ok: true, entries: 3 });
    expect(parse(tar, { limits: { ...LIMITS, maxEntries: 2 } }).outcome).toEqual(refusedAs("too-large"));
    const globals = concat(pax({ comment: "x" }, "g"), pax({ comment: "y" }, "g"), END);
    expect(parse(globals, { limits: { ...LIMITS, maxEntries: 1 } }).outcome).toEqual(refusedAs("too-large"));
  });

  test("a PAX header or a long name of 1 MiB", () => {
    const comment = (total: number) => pax({ comment: "x".repeat(total - "1048576 comment=\n".length) });
    expect(parse(concat(comment(MIB), A, END), { piece: 64 * 1024 }).outcome.ok).toBe(true);
    expect(parse(concat(comment(MIB + 1), A, END), { piece: 64 * 1024 }).outcome).toEqual(refusedAs("ambiguous"));
    expect(parse(concat(gnuName(new Uint8Array(MIB + 1).fill(0x61)), A, END), { piece: 64 * 1024 }).outcome).toEqual(refusedAs("ambiguous"));
  });
});

test("a refused archive takes no more input", () => {
  const parser = createTarParser(LIMITS, () => {});
  expect(parser.push(new Uint8Array(512).fill(1))).toBe(false);
  expect(parser.push(tarOf([file("a")]))).toBe(false);
  expect(parser.end()).toEqual(refusedAs("ambiguous"));
});
