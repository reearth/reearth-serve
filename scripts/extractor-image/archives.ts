/** Makes the archives the extractor image is tested with, using the programs people make them with. */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { crc32 } from "node:zlib";

const MIB = 1024 * 1024;

export type Format = "zip" | "tar" | "tar.gz" | "tar.bz2" | "tar.xz" | "tar.zst" | "7z";
/** The path of each file to the SHA-256 of its content. */
export type Tree = Map<string, string>;

const MAKERS: Record<Format, (out: string) => [string, string[]]> = {
  zip: (out) => ["zip", ["-qr", out, "."]],
  tar: (out) => ["tar", ["-cf", out, "a", "b"]],
  "tar.gz": (out) => ["tar", ["-czf", out, "a", "b"]],
  "tar.bz2": (out) => ["tar", ["-cjf", out, "a", "b"]],
  "tar.xz": (out) => ["tar", ["-cJf", out, "a", "b"]],
  "tar.zst": (out) => ["tar", ["--zstd", "-cf", out, "a", "b"]],
  "7z": (out) => ["7z", ["a", "-bso0", "-bsp0", out, "."]],
};
export const FORMATS = Object.keys(MAKERS) as Format[];

const run = (program: string, args: string[], cwd: string) => void execFileSync(program, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** Two top folders, so that none is stripped. One file is larger than an upload part and does not compress. */
export function makeTree(dir: string): Tree {
  const files: Record<string, Uint8Array> = {
    "a/index.html": Buffer.from("<!doctype html><title>a</title>\n".repeat(50)),
    "a/empty.txt": new Uint8Array(),
    "a/book.epub": Buffer.from("not a real book\n"),
    "a/deep/er/日本語 と space.txt": Buffer.from("こんにちは\n".repeat(200)),
    "b/random.bin": randomBytes(12 * MIB),
    "b/text.json": Buffer.from(JSON.stringify(Array.from({ length: 200_000 }, (_, i) => ({ i, name: `entry ${i}` })))),
  };
  for (let i = 0; i < 150; i++) files[`b/many/${i}.txt`] = Buffer.from(`file ${i}\n`);
  for (const [name, data] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), data);
  }
  return new Map(Object.entries(files).map(([name, data]) => [name, sha256(data)]));
}

export function makeArchive(format: Format, tree: string, out: string): void {
  const [program, args] = MAKERS[format](out);
  run(program, args, tree);
}

/** Files whose data is a quarter random, so that it neither compresses to nothing nor takes long. */
export function makeLargeTree(dir: string, bytes: number, names = ["a/large.bin"]): Tree {
  const tree: Tree = new Map();
  for (const name of names) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    const hash = createHash("sha256");
    const file = openSync(path.join(dir, name), "w");
    const block = Buffer.alloc(MIB, "the same words again and again, ");
    for (let written = 0; written < bytes; written += block.byteLength) {
      for (let at = 0; at < block.byteLength; at += 64 * 1024) randomBytes(16 * 1024).copy(block, at);
      hash.update(block);
      writeSync(file, block);
    }
    closeSync(file);
    tree.set(name, hash.digest("hex"));
  }
  return tree;
}

/** The code for an LZMA2 dictionary size, as the xz and 7z formats store it: sizes are 2 or 3 times a power of two. */
export const DICTIONARY = { "1.5 GiB": 37, "2 GiB": 38 } as const;

/**
 * An archive in LZMA2 that names the given dictionary size, a 7z in one block
 * for each file and a tar.xz in one block. An encoder with such a dictionary
 * needs more memory than the machine that runs this has, so the archive is made
 * with a small one and its header rewritten. A decoder has to provide the size
 * that the header names either way.
 */
export function makeWithDictionary(format: "tar.xz" | "7z", dictionary: keyof typeof DICTIONARY, tree: string, out: string, blocks = 1): void {
  const code = DICTIONARY[dictionary];
  if (format === "tar.xz") {
    const tar = `${out}.tar`;
    run("tar", ["-cf", tar, "a"], tree);
    run("sh", ["-c", 'xz -T1 -1 -c "$1" > "$2" && rm "$1"', "sh", tar, out], tree);
    patch(out, (bytes) => {
      const [start, size] = [12, (bytes[12] + 1) * 4];
      if (bytes[start + 2] !== 0x21 || bytes[start + 3] !== 1) throw new Error("the first filter of the xz block is not LZMA2");
      bytes[start + 4] = code;
      bytes.writeUInt32LE(crc32(bytes.subarray(start, start + size - 4)), start + size - 4);
    });
    return;
  }
  run("7z", ["a", "-bso0", "-bsp0", "-mx=1", "-m0=lzma2", "-mmt=1", "-mhc=off", "-ms=off", out, "a"], tree);
  patch(out, (bytes) => {
    const [offset, size] = [32 + Number(bytes.readBigUInt64LE(12)), Number(bytes.readBigUInt64LE(20))];
    const header = bytes.subarray(offset, offset + size);
    const coder = Buffer.from([0x21, 0x21, 1]);
    let found = 0;
    for (let at = header.indexOf(coder); at >= 0; at = header.indexOf(coder, at + 1), found++) header[at + coder.byteLength] = code;
    if (found !== blocks) throw new Error(`the 7z header holds ${found} LZMA2 coders, not ${blocks}`);
    bytes.writeUInt32LE(crc32(header), 28);
    bytes.writeUInt32LE(crc32(bytes.subarray(12, 32)), 8);
  });
}

/** Has the format's own program check the whole archive, so that a rewritten header is known to be valid. */
export function checkWithItsProgram(format: "tar.xz" | "7z", file: string): void {
  if (format === "tar.xz") run("xz", ["-t", file], path.dirname(file));
  else run("7z", ["t", "-bso0", "-bsp0", file], path.dirname(file));
}

function patch(file: string, change: (bytes: Buffer) => void): void {
  const bytes = readFileSync(file);
  change(bytes);
  writeFileSync(file, bytes);
}
