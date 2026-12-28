import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import { ASSET_ID, SINGLE_FILE_ID, VERSION_ID } from "../../../adapters/memory/fixture";
import { siteFixture } from "../../../adapters/memory/site-fixture";
import type { MemoryFileStorage } from "../../../adapters/memory/storage";
import { writeZip } from "../../../adapters/memory/zip";
import { toArchivePath } from "../../archive";
import type { AssetMetadata } from "../model";
import { entryLines, filterNdjsonByPrefix } from "./list-files";

const FIXTURES = new URL("../../../scripts/fixtures/zip/data/", import.meta.url);
const zipBytes = (name: string) => new Uint8Array(readFileSync(new URL(name, FIXTURES)));
const golden = (name: string) =>
  (JSON.parse(readFileSync(new URL(name.replace(/\.zip$/, ".golden.json"), FIXTURES), "utf8")) as { entries: { path: string; size: number; crc32: string }[] }).entries;

async function put(storage: MemoryFileStorage, key: string, bytes: Uint8Array) {
  await storage.put(key, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
}

type Listed = Awaited<ReturnType<typeof siteFixture>>;

async function listing(f: Listed, query = "") {
  const res = await f.app.request(`/api/v1/assets/${ASSET_ID}/files${query}`, { headers: f.auth });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toContain("application/x-ndjson");
  return (await res.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

describe("GET /api/v1/assets/:id/files for a single file", () => {
  const original = gzipSync("first");
  const replacement = gzipSync("other");
  const sha256 = createHash("sha256").update(original).digest("hex");
  const md5 = (bytes: Buffer) => createHash("md5").update(bytes).digest("hex");
  const entry = { path: "data.txt", size: original.length, contentType: "text/plain", contentEncoding: "gzip" };
  const key = `assets/${SINGLE_FILE_ID}/${entry.path}`;
  const verified = { ...entry, hash: `md5:${md5(original)}`, sha256, integrity: "verified" };

  async function upload(row: Partial<AssetMetadata> = {}) {
    const f = await siteFixture();
    const store = (path: string, bytes: Buffer<ArrayBuffer>) =>
      f.storage.put(path, new Blob([bytes]).stream(), entry.contentType, bytes.length, { contentEncoding: "gzip" });
    await store(row.blobKey ?? key, original);
    f.metadata.assets.set(SINGLE_FILE_ID, {
      ...f.metadata.assets.get(SINGLE_FILE_ID)!, filename: entry.path, size: entry.size,
      contentType: entry.contentType, contentEncoding: "gzip", sha256, integrity: "verified",
      storeEtag: (await f.storage.head(key))?.etag, ...row,
    });
    const line = async () => {
      const res = await f.app.request(`/api/v1/assets/${SINGLE_FILE_ID}/files`, { headers: f.auth });
      expect(res.status).toBe(200);
      return res.text();
    };
    return { line, store, storage: f.storage };
  }

  test.each<[string, Partial<AssetMetadata>]>([
    ["a verified upload", { integrity: "verified" }],
    ["a pending upload", { integrity: "pending" }],
    ["a tag that differs only in case", { storeEtag: `"${md5(replacement).toUpperCase()}"` }],
  ])("a replaced file lists the current MD5 without SHA-256 or integrity for %s", async (_, row) => {
    const f = await upload(row);
    await f.store(key, replacement);
    expect(await f.line()).toBe(JSON.stringify({ ...entry, hash: `md5:${md5(replacement)}` }) + "\n");
  });

  test("an unchanged file keeps its verified hash", async () => {
    const f = await upload();
    expect(await f.line()).toBe(JSON.stringify(verified) + "\n");
  });

  test("a file without a recorded tag keeps its verified hash", async () => {
    const f = await upload({ storeEtag: undefined });
    expect(await f.line()).toBe(JSON.stringify(verified) + "\n");
  });

  test("a file moved to a blob keeps its upload tag and verified hash", async () => {
    const f = await upload({ blobKey: `blobs/w1/${sha256}/one`, storeEtag: '"multipart-2"' });
    expect(await f.line()).toBe(JSON.stringify({ ...verified, hash: "md5:multipart-2" }) + "\n");
  });

  test("a pending file keeps its declared hash", async () => {
    const f = await upload({ integrity: "pending" });
    expect(await f.line()).toBe(JSON.stringify({ ...verified, integrity: "pending" }) + "\n");
  });

  test("a missing object lists the recorded hash without an MD5", async () => {
    const f = await upload();
    await f.storage.delete(key);
    expect(await f.line()).toBe(JSON.stringify({ ...entry, sha256, integrity: "verified" }) + "\n");
  });
});

async function unextracted(name: string) {
  const f = await siteFixture();
  const bytes = zipBytes(name);
  const version = f.versions.versions.get(VERSION_ID)!;
  f.versions.versions.set(VERSION_ID, { ...version, filename: name, size: bytes.byteLength, status: "pending", archiveFormat: "zip" });
  await put(f.storage, `assets/${ASSET_ID}/v/${VERSION_ID}/${name}`, bytes);
  return f;
}

describe("GET /api/v1/assets/:id/files on a zip nobody extracted", () => {
  test("lists every entry from the original's central directory, with crc32 hashes", async () => {
    const f = await unextracted("deflate.zip");
    const expected = golden("deflate.zip").map((e) => expect.objectContaining({ path: e.path, size: e.size, hash: `crc32:${e.crc32}` }));
    expect(await listing(f)).toEqual(expected);
  });

  test("filters by prefix", async () => {
    const f = await unextracted("deflate.zip");
    expect((await listing(f, "?prefix=dir/sub/")).map((e) => e.path)).toEqual(["dir/sub/c.bin"]);
  });

  test("gives each entry the content type its extracted copy would get", async () => {
    const f = await unextracted("deflate.zip");
    expect(await listing(f, "?prefix=dir/b")).toEqual([expect.objectContaining({ contentType: "application/geo+json" })]);
  });

  test("answers 404 for the ID of a version", async () => {
    const f = await unextracted("deflate.zip");
    const res = await f.app.request(`/api/v1/assets/${VERSION_ID}/files`, { headers: f.auth });
    expect(res.status).toBe(404);
  });

  test("lists the active version, not the first one", async () => {
    const f = await unextracted("deflate.zip");
    const v2 = "v2zipversion0001";
    const bytes = zipBytes("store.zip");
    f.versions.versions.set(v2, { ...f.versions.versions.get(VERSION_ID)!, id: v2, version: 2, filename: "store.zip", size: bytes.byteLength });
    await put(f.storage, `assets/${ASSET_ID}/v/${v2}/store.zip`, bytes);
    expect((await listing(f)).map((e) => e.path)).toEqual(golden("store.zip").map((e) => e.path));
  });

  test("does not list an earlier upload's files in place of a zip it cannot read", async () => {
    const f = await unextracted("deflate.zip");
    await put(f.storage, `assets/${ASSET_ID}/v/${VERSION_ID}/deflate.zip`, new TextEncoder().encode("not a zip"));
    const line = `${JSON.stringify({ path: "first-only.txt", size: 1, contentType: "text/plain" })}\n`;
    await put(f.storage, `assets/${ASSET_ID}/_archive/_manifest.jsonl`, new TextEncoder().encode(line));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await listing(f)).toEqual([]);
    warn.mockRestore();
  });

  test("answers an empty listing, and says why in the log, when the original is not a zip", async () => {
    const f = await unextracted("deflate.zip");
    await put(f.storage, `assets/${ASSET_ID}/v/${VERSION_ID}/deflate.zip`, new Uint8Array(zipBytes("deflate.zip").byteLength));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await listing(f)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("(not-zip)"));
    warn.mockRestore();
  });
});

test("a zip with too many replaced entries lists nothing until it is extracted, and still serves them", async () => {
  const f = await unextracted("deflate.zip");
  const names = Array.from({ length: 700 }, (_, i) => `${String(i).padStart(6, "0")}${"x".repeat(60_000)}`);
  const bytes = writeZip([1, 2].flatMap((size) => names.map((name) => ({ name, data: new Uint8Array(size) }))));
  f.versions.versions.set(VERSION_ID, { ...f.versions.versions.get(VERSION_ID)!, size: bytes.byteLength });
  await put(f.storage, `assets/${ASSET_ID}/v/${VERSION_ID}/deflate.zip`, bytes);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await listing(f)).toEqual([]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("too many replaced entries"));
  warn.mockRestore();
  const served = await f.app.request(`/files/${ASSET_ID}/${names[3]}`, { headers: f.auth });
  expect([served.status, (await served.arrayBuffer()).byteLength]).toEqual([200, 2]);
}, 60_000);

describe("GET /api/v1/assets/:id/files when the active version cannot be listed in place", () => {
  async function overFirstUpload(activeName: string, activeBytes: Uint8Array, archiveFormat: "zip" | "tar.gz") {
    const f = await unextracted("deflate.zip");
    const asset = f.metadata.assets.get(ASSET_ID)!;
    f.metadata.assets.set(ASSET_ID, { ...asset, filename: "store.zip", size: zipBytes("store.zip").byteLength, archiveFormat: "zip" });
    await put(f.storage, `assets/${ASSET_ID}/store.zip`, zipBytes("store.zip"));
    const version = f.versions.versions.get(VERSION_ID)!;
    f.versions.versions.set(VERSION_ID, { ...version, filename: activeName, size: activeBytes.byteLength, archiveFormat });
    await put(f.storage, `assets/${ASSET_ID}/v/${VERSION_ID}/${activeName}`, activeBytes);
    return f;
  }

  test("a corrupt zip lists nothing, not the first upload's files", async () => {
    const f = await overFirstUpload("broken.zip", new Uint8Array(400), "zip");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await listing(f)).toEqual([]);
    warn.mockRestore();
  });

  test("a tar.gz with no manifest lists nothing, not the first upload's files", async () => {
    const f = await overFirstUpload("data.tar.gz", new Uint8Array(400), "tar.gz");
    expect(await listing(f)).toEqual([]);
  });

  test("a manifest the extractor wrote under the asset's own prefix still answers", async () => {
    const f = await overFirstUpload("data.tar.gz", new Uint8Array(400), "tar.gz");
    const manifest = '{"path":"x.txt","size":1,"contentType":"text/plain; charset=utf-8","hash":"md5:00112233445566778899aabbccddeeff"}\n';
    await f.storage.put(`assets/${ASSET_ID}/_archive/_manifest.jsonl`, new Blob([manifest]).stream(), "application/x-ndjson", manifest.length);
    expect((await listing(f)).map((e) => e.path)).toEqual(["x.txt"]);
  });
});

test("an extracted archive's manifest still answers first, byte for byte", async () => {
  const f = await unextracted("deflate.zip");
  const manifest = JSON.stringify({
    path: "a.txt", size: 6600, contentType: "text/plain; charset=utf-8",
    hash: "md5:00112233445566778899aabbccddeeff", sha256: "a".repeat(64), integrity: "verified",
  }) + "\n";
  await f.storage.put(`assets/${ASSET_ID}/v/${VERSION_ID}/_archive/_manifest.jsonl`, new Blob([manifest]).stream(), "application/x-ndjson", manifest.length);
  const res = await f.app.request(`/api/v1/assets/${ASSET_ID}/files`, { headers: f.auth });
  expect(await res.text()).toBe(manifest);
});

test("a listing that fails part way breaks off, and does not end as a complete one", async () => {
  const body = new Response(entryLines({
    async *entries() {
      yield [{ path: toArchivePath("a.txt")!, size: 1, crc32: 0, contentType: "text/plain", readable: true }];
      throw new Error("archive is not listable from its central directory");
    },
  }, "")).body!.getReader();
  expect(new TextDecoder().decode((await body.read()).value)).toContain('"path":"a.txt"');
  await expect(body.read()).rejects.toThrow("not listable");
});

test("a client that leaves part way ends the read of the archive", async () => {
  let ended = false;
  const lines = entryLines({
    async *entries() {
      try {
        for (;;) yield [{ path: toArchivePath("a.txt")!, size: 1, crc32: 0, contentType: "text/plain", readable: true }];
      } finally {
        ended = true;
      }
    },
  }, "").getReader();
  expect((await lines.read()).done).toBe(false);
  expect(ended).toBe(false);
  await lines.cancel();
  expect(ended).toBe(true);
});

describe("the filter of a stored list", () => {
  const line = (path: string) => JSON.stringify({ path, size: 1, contentType: "text/plain" });
  const [a, b, c, d] = [line("dir/a.txt"), line("other/dir/b.txt"), line("dir/日本.txt"), line("dir/d.txt")];
  const broken = '{"path":"dir/broken';
  const noPath = '{"size":1}';
  const stored = [a, "", b, broken, noPath, c, d].join("\n");
  const inBlocksOf = (text: string, size: number) =>
    Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

  async function filtered(blocks: string[], prefix: string, onPath?: (path: string) => void) {
    const pieces: string[] = [];
    const source = new ReadableStream<string>({
      start(controller) {
        for (const block of blocks) controller.enqueue(block);
        controller.close();
      },
    });
    await source.pipeThrough(filterNdjsonByPrefix(prefix, onPath)).pipeTo(new WritableStream({ write: (piece) => void pieces.push(piece) }));
    return pieces;
  }

  test.each([
    ["everything as stored, broken lines too, without the empty ones", "", false, [a, b, broken, noPath, c, d], []],
    ["the readable lines under a prefix", "dir/", false, [a, c, d], []],
    ["the readable lines, when somebody asks for the paths", "", true, [a, b, c, d], ["dir/a.txt", "other/dir/b.txt", "dir/日本.txt", "dir/d.txt"]],
    ["both a prefix and the paths under it", "dir/", true, [a, c, d], ["dir/a.txt", "dir/日本.txt", "dir/d.txt"]],
    ["nothing, for a prefix that no path has", "none/", true, [], []],
  ])("gives %s, wherever the blocks end", async (_, prefix, asks, lines, paths) => {
    const want = lines.map((l) => `${l}\n`).join("");
    for (const text of [stored, `${stored}\n`]) {
      for (let size = 1; size <= text.length; size++) {
        const told: string[] = [];
        const pieces = await filtered(inBlocksOf(text, size), prefix, asks ? (path) => told.push(path) : undefined);
        expect([size, pieces.join(""), told]).toEqual([size, want, paths]);
      }
    }
  });

  test("hands on the lines of a block as one piece, and no empty piece", async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `${line(`dir/${i}`)}\n`).join("");
    expect(await filtered([lines, `${b}\n`, lines], "dir/")).toEqual([lines, lines]);
    expect(await filtered([lines, lines], "")).toEqual([lines, lines]);
  });

  test("a client that leaves part way ends the read of the stored list", async () => {
    const cancel = vi.fn();
    const source = new ReadableStream<string>({ pull: (controller) => controller.enqueue(`${a}\n`), cancel });
    const reader = source.pipeThrough(filterNdjsonByPrefix("")).getReader();
    expect((await reader.read()).value).toBe(`${a}\n`);
    await reader.cancel("left");
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith("left"));
  });
});
