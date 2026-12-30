import { describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileEntry } from "../shared/api";
import { isUnchanged } from "./sync-compare";
import { crc32 } from "./zip";

const content = new TextEncoder().encode("local bytes");
const sha = createHash("sha256").update(content).digest("hex");
const md5 = `md5:${createHash("md5").update(content).digest("hex")}`;

async function localFile(): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "cli-sync-")), "f.bin");
  await writeFile(path, content);
  return path;
}

const base: FileEntry = { path: "f.bin", size: content.byteLength, contentType: "application/octet-stream" };

describe("isUnchanged", () => {
  test("a missing local file is changed", async () => {
    expect(await isUnchanged({ ...base, sha256: sha, integrity: "verified" }, "/nonexistent/f.bin")).toBe(false);
  });

  test("a verified SHA-256 decides, over a stale ETag", async () => {
    const path = await localFile();
    expect(await isUnchanged({ ...base, sha256: sha, integrity: "verified", hash: "md5:stale" }, path)).toBe(true);
    expect(await isUnchanged({ ...base, sha256: "0".repeat(64), integrity: "verified", hash: md5 }, path)).toBe(false);
  });

  test("a verified entry without SHA-256 can still match by MD5", async () => {
    expect(await isUnchanged({ ...base, integrity: "verified", hash: md5 }, await localFile())).toBe(true);
  });

  test("a size mismatch is changed without hashing", async () => {
    const path = await localFile();
    expect(await isUnchanged({ ...base, size: 999, sha256: sha, integrity: "verified" }, path)).toBe(false);
  });

  test("a pending hash, or a gzip-stored one, falls back to the MD5", async () => {
    const path = await localFile();
    expect(await isUnchanged({ ...base, sha256: "0".repeat(64), integrity: "pending", hash: md5 }, path)).toBe(true);
    expect(await isUnchanged({ ...base, sha256: "0".repeat(64), integrity: "verified", contentEncoding: "gzip", hash: md5 }, path)).toBe(true);
  });

  test("a gzip signature is ambiguous until a verified digest distinguishes the stored bytes", async () => {
    const path = await localFile();
    const tile = gzipSync(content);
    await writeFile(path, tile);
    const digest = createHash("sha256").update(tile).digest("hex");
    for (const hash of [`md5:${createHash("md5").update(tile).digest("hex")}`, `crc32:${crc32(tile).toString(16).padStart(8, "0")}`]) {
      const file = { ...base, hash, contentEncoding: "gzip", size: tile.length };
      expect(await isUnchanged({ ...file, sha256: digest, integrity: "verified" }, path)).toBe(false);
      expect(await isUnchanged({ ...file, sha256: sha, integrity: "verified" }, path)).toBe(true);
      expect(await isUnchanged({ ...file, sha256: sha, integrity: "pending" }, path)).toBe(false);
      expect(await isUnchanged({ ...file, integrity: "verified" }, path)).toBe(false);
    }
  });

  test("a zip entry listed in place compares by CRC-32 and size", async () => {
    const path = await localFile();
    const hash = `crc32:${crc32(content).toString(16).padStart(8, "0")}`;
    expect(await isUnchanged({ ...base, hash }, path)).toBe(true);
    expect(await isUnchanged({ ...base, hash, size: 1 }, path)).toBe(false);
    expect(await isUnchanged({ ...base, hash: "crc32:00000000" }, path)).toBe(false);
  });

  test("a multipart tag from an older server leaves the decision to verified SHA-256", async () => {
    const path = await localFile();
    const entry = { ...base, hash: `${md5}-2` };
    expect(await isUnchanged(entry, path)).toBe(false);
    expect(await isUnchanged({ ...entry, sha256: sha, integrity: "verified" }, path)).toBe(true);
  });

  test("an unknown hash scheme requires a download", async () => {
    const path = await localFile();
    expect(await isUnchanged({ ...base, hash: "blake3:abc" }, path)).toBe(false);
    expect(await isUnchanged({ ...base, hash: "blake3:abc", size: 1 }, path)).toBe(false);
  });

  test("a matching size needs a comparable hash", async () => {
    const path = await localFile();
    expect(await isUnchanged(base, path)).toBe(false);
    expect(await isUnchanged({ ...base, sha256: sha, integrity: "pending" }, path)).toBe(false);
    expect(await isUnchanged({ ...base, sha256: sha, integrity: "verified", contentEncoding: "gzip" }, path)).toBe(false);
    expect(await isUnchanged({ ...base, size: 1 }, path)).toBe(false);
  });
});
