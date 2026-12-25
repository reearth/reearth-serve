import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { beforeAll, describe, expect, test } from "vitest";
import { ChecksumMismatchError, EMPTY_SHA256 } from "../../core/asset/integrity";
import type { FileStorage } from "../../core/asset/repository";
import { bytes, failingStream, readBytes, readText, streamOf } from "./bytes";

/** What every `FileStorage` adapter promises. `create` may return one shared store. */
export function fileStorageContract(create: () => FileStorage | Promise<FileStorage>): void {
  describe("FileStorage contract", () => {
    let storage: FileStorage;
    let n = 0;
    const run = crypto.randomUUID();
    const unique = () => `${run}/${n++}`;

    beforeAll(async () => {
      storage = await create();
    });

    async function store(key: string, text: string, type = "text/plain"): Promise<void> {
      await storage.put(key, streamOf(bytes(text)), type, bytes(text).byteLength);
    }

    async function listAll(prefix: string, limit?: number): Promise<string[][]> {
      const pages: string[][] = [];
      let cursor: string | undefined;
      do {
        const page = await storage.list(prefix, { limit, cursor });
        pages.push(page.keys);
        cursor = page.cursor;
      } while (cursor !== undefined);
      return pages;
    }

    test("a body in several chunks reads back whole, with its metadata", async () => {
      const key = unique();
      await storage.put(key, streamOf(bytes("hello "), bytes("world")), "text/plain", 11);
      const file = await storage.get(key);
      expect(file).toMatchObject({ size: 11, contentType: "text/plain", etag: expect.stringMatching(/^".+"$/) });
      expect(file!.contentEncoding).toBeUndefined();
      expect(file!.range).toBeUndefined();
      expect(await readText(file!.body)).toBe("hello world");
    });

    test("an empty object exists", async () => {
      const key = unique();
      await storage.put(key, streamOf(), "text/plain", 0);
      const file = await storage.get(key);
      expect(file!.size).toBe(0);
      expect(await readText(file!.body)).toBe("");
      expect(await storage.head(key)).toMatchObject({ size: 0 });
    });

    test("a missing key is null", async () => {
      const key = unique();
      expect(await storage.get(key)).toBeNull();
      expect(await storage.get(key, { offset: 0, length: 1 })).toBeNull();
      expect(await storage.get(key, { offset: 0, length: 0 })).toBeNull();
      expect(await storage.head(key)).toBeNull();
    });

    test("head reports size, encoding and an etag that follows the content", async () => {
      const [a, b] = [unique(), unique()];
      await storage.put(a, streamOf(bytes("hello")), "text/plain", 5, { contentEncoding: "gzip" });
      await store(b, "world");
      const head = await storage.head(a);
      expect(head).toMatchObject({ size: 5, contentEncoding: "gzip", etag: expect.any(String) });
      expect(Math.abs(head!.uploadedAt! - Date.now())).toBeLessThan(60_000);
      expect(head!.etag).not.toBe((await storage.head(b))!.etag);
    });

    test("the size before encoding comes back with the object, whole and in part, when it was given", async () => {
      const [sized, unsized] = [unique(), unique()];
      const stored = new Uint8Array(gzipSync("hello hello hello hello"));
      await storage.put(sized, streamOf(stored), "text/plain", stored.byteLength, { contentEncoding: "gzip", originalSize: 23 });
      await storage.put(unsized, streamOf(stored), "text/plain", stored.byteLength, { contentEncoding: "gzip" });
      for (const range of [undefined, { offset: 0, length: 3 }]) {
        const file = await storage.get(sized, range);
        expect(file).toMatchObject({ size: stored.byteLength, contentEncoding: "gzip", originalSize: 23 });
        await file!.body.cancel();
        const plain = await storage.get(unsized, range);
        expect(plain!.originalSize).toBeUndefined();
        await plain!.body.cancel();
      }
    });

    test("a declared SHA-256 and the size before encoding are kept together", async () => {
      const key = unique();
      const stored = new Uint8Array(gzipSync("hello hello hello hello"));
      const sha256 = createHash("sha256").update(stored).digest("hex");
      const options = { contentEncoding: "gzip", sha256, originalSize: 23 };
      expect(await storage.put(key, streamOf(stored), "text/plain", stored.byteLength, options)).toEqual({ sha256 });
      expect(await storage.head(key)).toMatchObject({ size: stored.byteLength, contentEncoding: "gzip", sha256 });
      const file = (await storage.get(key))!;
      expect(file).toMatchObject({ size: stored.byteLength, originalSize: 23 });
      await file.body.cancel();
    });

    test("put and digest answer the SHA-256 of the body", async () => {
      const key = unique();
      const sha256 = createHash("sha256").update("hello world").digest("hex");
      expect(await storage.put(key, streamOf(bytes("hello "), bytes("world")), "text/plain", 11)).toEqual({ sha256 });
      expect(await storage.digest((await storage.get(key))!.body, 11)).toEqual({ sha256 });
      expect(await storage.put(key, streamOf(), "text/plain", 0)).toEqual({ sha256: EMPTY_SHA256 });
      expect(await storage.digest(streamOf(), 0)).toEqual({ sha256: EMPTY_SHA256 });
      await expect(storage.digest(streamOf(bytes("hello")), 4)).rejects.toThrow("exceeds declared Content-Length");
      await expect(storage.digest(streamOf(bytes("hello")), 6)).rejects.toThrow("shorter than declared Content-Length");
    });

    test("a body that does not hash to its declared SHA-256 leaves the key as it was", async () => {
      const key = unique();
      const sha256 = createHash("sha256").update("hello").digest("hex");
      await expect(storage.put(key, streamOf(bytes("other")), "text/plain", 5, { sha256 })).rejects.toThrow(ChecksumMismatchError);
      await expect(storage.put(key, streamOf(), "text/plain", 0, { sha256 })).rejects.toThrow(ChecksumMismatchError);
      expect(await storage.head(key)).toBeNull();
      expect(await storage.put(key, streamOf(bytes("hello")), "text/plain", 5, { sha256: sha256.toUpperCase() })).toEqual({ sha256 });
      await expect(storage.put(key, streamOf(bytes("other")), "text/plain", 5, { sha256 })).rejects.toThrow(ChecksumMismatchError);
      expect(await readText((await storage.get(key))!.body)).toBe("hello");
      expect(await storage.head(key)).toMatchObject({ sha256 });
    });

    test("an encoded object comes back as stored, whole and in part", async () => {
      const key = unique();
      const stored = new Uint8Array(gzipSync("hello hello hello hello"));
      await storage.put(key, streamOf(stored), "text/plain", stored.byteLength, { contentEncoding: "gzip" });
      const whole = await storage.get(key);
      expect(whole!.contentEncoding).toBe("gzip");
      expect(whole!.size).toBe(stored.byteLength);
      expect(await readBytes(whole!.body)).toEqual(stored);
      const part = await storage.get(key, { offset: 2, length: 7 });
      expect(await readBytes(part!.body)).toEqual(stored.slice(2, 9));
    });

    test("writing a key again replaces the object", async () => {
      const key = unique();
      await store(key, "first version");
      await store(key, "{}", "application/json");
      const file = await storage.get(key);
      expect(file).toMatchObject({ size: 2, contentType: "application/json" });
      expect(await readText(file!.body)).toBe("{}");
    });

    test.each([
      { name: "inside the object", offset: 3, length: 4, text: "3456" },
      { name: "covering the object", offset: 0, length: 10, text: "0123456789" },
      { name: "running past the end", offset: 8, length: 100, text: "89" },
      { name: "open ended", offset: 8, length: Number.MAX_SAFE_INTEGER, text: "89" },
      { name: "of no bytes", offset: 4, length: 0, text: "" },
      { name: "starting at the end", offset: 10, length: 5, text: "" },
    ])("a range $name returns those bytes and the full size", async ({ offset, length, text }) => {
      const key = unique();
      await store(key, "0123456789");
      const file = await storage.get(key, { offset, length });
      expect(file).toMatchObject({ size: 10, contentType: "text/plain" });
      expect(file!.range).toEqual({ offset, length: text.length, totalSize: 10 });
      expect(await readText(file!.body)).toBe(text);
    });

    test("a range of an empty object is empty", async () => {
      const key = unique();
      await storage.put(key, streamOf(), "text/plain", 0);
      const file = await storage.get(key, { offset: 0, length: 5 });
      expect(file!.range).toEqual({ offset: 0, length: 0, totalSize: 0 });
      expect(await readText(file!.body)).toBe("");
    });

    test("a body can be cancelled unread and the object read again", async () => {
      const key = unique();
      await store(key, "0123456789");
      await (await storage.get(key))!.body.cancel();
      const again = await storage.get(key, { offset: 1, length: 2 });
      expect(await readText(again!.body)).toBe("12");
    });

    test.each([
      { name: "longer", size: 3 },
      { name: "shorter", size: 20 },
      { name: "not empty although declared so", size: 0 },
    ])("a body $name than declared is refused and stores nothing", async ({ size }) => {
      const key = unique();
      const body = streamOf(bytes("twelve"), bytes(" bytes"));
      await expect(storage.put(key, body, "text/plain", size)).rejects.toThrow("declared Content-Length");
      expect(await storage.head(key)).toBeNull();
    });

    test("a failing body rejects with its own error and keeps the previous object", async () => {
      const key = unique();
      await store(key, "previous");
      const error = new Error("the client went away");
      await expect(storage.put(key, failingStream(error, bytes("par")), "text/plain", 9)).rejects.toBe(error);
      const file = await storage.get(key);
      expect(await readText(file!.body)).toBe("previous");
    });

    test.each([
      "a b+c.txt",
      "100%25 & <more> 'quoted' \"twice\" (1)!*.txt",
      "q?x=1#frag;v=2",
      "日本語/ファイル🗺️.json",
      "%2e%2e/..hidden/a..b",
      "back\\slash",
    ])("the key %j is stored and listed literally", async (name) => {
      const prefix = `${unique()}/`;
      await store(prefix + name, name);
      const file = await storage.get(prefix + name);
      expect(await readText(file!.body)).toBe(name);
      expect(await listAll(prefix)).toEqual([[prefix + name]]);
      await storage.delete(prefix + name);
      expect(await storage.head(prefix + name)).toBeNull();
    });

    test("list pages through exactly the keys under a prefix, in order", async () => {
      const prefix = unique();
      for (const key of ["p/3", "p/1", "p/2 +", "p2/1", "q"]) await store(`${prefix}/${key}`, "x");
      expect(await listAll(`${prefix}/p/`, 2)).toEqual([[`${prefix}/p/1`, `${prefix}/p/2 +`], [`${prefix}/p/3`]]);
      expect(await listAll(`${prefix}/p/`, 3)).toHaveLength(1);
      expect(await listAll(`${prefix}/none/`)).toEqual([[]]);
    });

    test("delete removes one object, and a missing one is not an error", async () => {
      const [a, b] = [unique(), unique()];
      await store(a, "a");
      await store(b, "b");
      await storage.delete(a);
      await storage.delete(a);
      expect(await storage.head(a)).toBeNull();
      expect(await storage.head(b)).not.toBeNull();
    });

    test("deleteMany, where offered, removes the named objects and ignores missing ones", async () => {
      if (!storage.deleteMany) return;
      const prefix = `${unique()}/`;
      const keys = Array.from({ length: 20 }, (_, i) => `${prefix}${i}`);
      for (const key of keys) await store(key, "x");
      await storage.deleteMany([]);
      await storage.deleteMany([...keys.slice(1), `${prefix}missing`]);
      expect(await listAll(prefix)).toEqual([[keys[0]]]);
    });
  });
}
