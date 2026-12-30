import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import { ASSET_ID, SINGLE_FILE_ID, VERSION_ID } from "../../../adapters/memory/fixture";
import { siteFixture } from "../../../adapters/memory/site-fixture";
import type { MemoryFileStorage } from "../../../adapters/memory/storage";
import { writeZip } from "../../../adapters/memory/zip";
import { toArchivePath } from "../../archive";
import { expectProblem } from "../../errors.testing";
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

const files = (f: Listed, query = "") => f.app.request(`/api/v1/assets/${ASSET_ID}/files${query}`, { headers: f.auth });

async function listing(f: Listed, query = "") {
  const res = await files(f, query);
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
    return { line, store, storage: f.storage, versions: f.versions.versions };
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

  test("a multipart upload moved to a blob keeps its verified SHA-256 alone", async () => {
    const f = await upload({ blobKey: `blobs/w1/${sha256}/one`, storeEtag: `"${md5(original)}-2"` });
    expect(JSON.parse(await f.line())).toEqual({ ...entry, sha256, integrity: "verified" });
  });

  test("a file moved to a blob keeps the hash of its upload tag", async () => {
    const f = await upload({ blobKey: `blobs/w1/${sha256}/one`, storeEtag: `"${md5(original)}"` });
    vi.spyOn(f.storage, "head").mockResolvedValue({ size: original.length, etag: `"${md5(replacement)}-2"` });
    expect(JSON.parse(await f.line())).toEqual(verified);
  });

  test("a later version lists the hash of its own bytes", async () => {
    const f = await upload();
    const { sha256: _, integrity: __, ...row } = f.versions.get(VERSION_ID)!;
    f.versions.set(VERSION_ID, {
      ...row, assetId: SINGLE_FILE_ID, filename: entry.path, size: replacement.length, contentType: entry.contentType,
      contentEncoding: "gzip", type: undefined, status: undefined, archiveFormat: undefined,
    });
    await f.store(`assets/${SINGLE_FILE_ID}/v/${VERSION_ID}/${entry.path}`, replacement);
    expect(JSON.parse(await f.line())).toEqual({ ...entry, size: replacement.length, hash: `md5:${md5(replacement)}` });
  });

  const hex = "0123456789abcdef".repeat(2);
  test.each([hex, `"${hex}"`, hex.toUpperCase(), `"${hex.toUpperCase()}"`])("lists a lowercase MD5 candidate for %s", async etag => {
    const f = await upload({ storeEtag: etag });
    vi.spyOn(f.storage, "head").mockResolvedValue({ size: original.length, etag });
    expect(JSON.parse(await f.line())).toEqual({ ...verified, hash: `md5:${hex}` });
  });

  test.each([
    "", '""', `W/"${hex}"`, `"${hex}-2"`, `${hex}-1`, hex.slice(1), hex + "0", "g" + hex.slice(1),
    `"${hex}`, `${hex}"`, `"${hex.slice(0, 8)}"${hex.slice(8)}"`, ` ${hex}`,
  ])("omits hash for tag %j without changing integrity", async etag => {
    const f = await upload({ storeEtag: etag });
    vi.spyOn(f.storage, "head").mockResolvedValue({ size: original.length, etag });
    expect(JSON.parse(await f.line())).toEqual({ ...entry, sha256, integrity: "verified" });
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

  test("an empty zip and an unmatched prefix both have a list", async () => {
    const f = await unextracted("deflate.zip");
    expect(await listing(f, "?prefix=absent")).toEqual([]);
    const empty = writeZip([]);
    const version = f.versions.versions.get(VERSION_ID)!;
    f.versions.versions.set(VERSION_ID, { ...version, size: empty.length });
    await put(f.storage, `assets/${ASSET_ID}/v/${VERSION_ID}/deflate.zip`, empty);
    expect(await listing(f)).toEqual([]);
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
    await expectProblem(await files(f), 409, "files_not_ready");
    warn.mockRestore();
  });

  test("reports a pending extraction for a damaged zip", async () => {
    const f = await unextracted("deflate.zip");
    await put(f.storage, `assets/${ASSET_ID}/v/${VERSION_ID}/deflate.zip`, new Uint8Array(zipBytes("deflate.zip").byteLength));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expectProblem(await files(f), 409, "files_not_ready");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("(not-zip)"));
    warn.mockRestore();
  });
});

test("a zip with too many replaced entries waits for extraction to list, and still serves them", async () => {
  const f = await unextracted("deflate.zip");
  const names = Array.from({ length: 700 }, (_, i) => `${String(i).padStart(6, "0")}${"x".repeat(60_000)}`);
  const bytes = writeZip([1, 2].flatMap((size) => names.map((name) => ({ name, data: new Uint8Array(size) }))));
  f.versions.versions.set(VERSION_ID, { ...f.versions.versions.get(VERSION_ID)!, size: bytes.byteLength });
  await put(f.storage, `assets/${ASSET_ID}/v/${VERSION_ID}/deflate.zip`, bytes);
  await put(f.storage, `assets/${ASSET_ID}/v/${VERSION_ID}/_archive/_manifest.jsonl`, new Uint8Array());
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expectProblem(await files(f), 409, "files_not_ready");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("too many replaced entries"));
  warn.mockRestore();
  const served = await f.app.request(`/files/${ASSET_ID}/${names[3]}`, { headers: f.auth });
  expect([served.status, (await served.arrayBuffer()).byteLength]).toEqual([200, 2]);
}, 60_000);

describe("GET /api/v1/assets/:id/files for the served version", () => {
  test("a missing in-place zip checks the manifest without reopening the zip", async () => {
    const f = await unextracted("deflate.zip");
    const root = `assets/${ASSET_ID}/v/${VERSION_ID}`;
    await f.storage.delete(`${root}/deflate.zip`);
    const get = vi.spyOn(f.storage, "get");
    await expectProblem(await files(f), 409, "files_not_ready");
    expect(get.mock.calls.map(([key]) => key)).toEqual([`${root}/deflate.zip`, `${root}/_archive/_manifest.jsonl`]);
  });

  test("a skipped tar has no readable list even while the first upload is pending", async () => {
    const f = await siteFixture();
    f.metadata.assets.get(ASSET_ID)!.status = "pending";
    const version = f.versions.versions.get(VERSION_ID)!;
    f.versions.versions.set(VERSION_ID, { ...version, archiveFormat: "tar", status: undefined, fileCount: undefined });
    await expectProblem(await files(f), 409, "files_not_readable");
  });

  test("the active version supplies the whole list while a newer upload waits", async () => {
    const f = await unextracted("deflate.zip");
    f.metadata.assets.get(ASSET_ID)!.activeVersionId = VERSION_ID;
    const version = f.versions.versions.get(VERSION_ID)!;
    version.status = "ready";
    f.versions.versions.set("newer", { ...version, id: "newer", version: 2, archiveFormat: "tar", status: "pending" });
    expect((await listing(f)).map(e => e.path)).toEqual(golden("deflate.zip").map(e => e.path));
  });

  test("an unavailable list stays hidden before any storage read", async () => {
    const f = await siteFixture();
    const get = vi.spyOn(f.storage, "get");
    const read = (id: string) => f.app.request(`/api/v1/assets/${id}/files`);
    const hidden = await read(ASSET_ID);
    const missing = await read("a123456789abcdef");
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).toBe(await missing.text());
    expect(get).not.toHaveBeenCalled();
  });

  test.each(["manifest", "original"])("a store failure reading the %s is a server error", async part => {
    const f = await unextracted("deflate.zip");
    const get = vi.spyOn(f.storage, "get");
    if (part === "manifest") f.versions.versions.get(VERSION_ID)!.status = "ready";
    get.mockRejectedValueOnce(new Error("store unavailable"));
    const res = await files(f);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "internal_error", detail: "Internal server error." });
  });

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

  test("a corrupt zip waits for its own extraction", async () => {
    const f = await overFirstUpload("broken.zip", new Uint8Array(400), "zip");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expectProblem(await files(f), 409, "files_not_ready");
    warn.mockRestore();
  });

  test("a tar.gz waits for its own manifest", async () => {
    const f = await overFirstUpload("data.tar.gz", new Uint8Array(400), "tar.gz");
    await expectProblem(await files(f), 409, "files_not_ready");
  });

  test("a manifest the extractor wrote under the asset's own prefix still answers", async () => {
    const f = await overFirstUpload("data.tar.gz", new Uint8Array(400), "tar.gz");
    await f.storage.deleteMany((await f.storage.list(`assets/${ASSET_ID}/v/${VERSION_ID}/files/`)).keys);
    const manifest = '{"path":"x.txt","size":1,"contentType":"text/plain; charset=utf-8","hash":"md5:00112233445566778899aabbccddeeff"}\n';
    await f.storage.put(`assets/${ASSET_ID}/_archive/_manifest.jsonl`, new Blob([manifest]).stream(), "application/x-ndjson", manifest.length);
    expect((await listing(f)).map((e) => e.path)).toEqual(["x.txt"]);
  });
});

test("a zip switches to its manifest when extraction finishes", async () => {
  const f = await unextracted("deflate.zip");
  const manifest = JSON.stringify({
    path: "a.txt", size: 6600, contentType: "text/plain; charset=utf-8",
    hash: "md5:00112233445566778899aabbccddeeff", sha256: "a".repeat(64), integrity: "verified",
  }) + "\n";
  await f.storage.put(`assets/${ASSET_ID}/v/${VERSION_ID}/_archive/_manifest.jsonl`, new Blob([manifest]).stream(), "application/x-ndjson", manifest.length);
  expect(await listing(f)).toHaveLength(golden("deflate.zip").length);
  f.versions.versions.get(VERSION_ID)!.status = "ready";
  expect(await (await files(f)).text()).toBe(manifest);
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
  const stored = [a, "", b, c, d].join("\n");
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
    ["all nonempty lines", "", false, [a, b, c, d], []],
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

  test.each(["", "dir/", "none/"])("an incomplete entry breaks the list with prefix %s", async prefix => {
    await expect(filtered([a, "\n", broken], prefix)).rejects.toThrow("Invalid file list entry");
    await expect(filtered([a, "\n", noPath, "\n", b], prefix, vi.fn())).rejects.toThrow("Invalid file list entry");
  });

  test("only an unfiltered block passes a damaged line through to the client", async () => {
    const block = [a, broken, b, ""].join("\n");
    expect(await filtered([block], "")).toEqual([block]);
    await expect(filtered([block], "dir/")).rejects.toThrow("Invalid file list entry");
    await expect(filtered([block], "", vi.fn())).rejects.toThrow("Invalid file list entry");
    await expect(filtered(['{"path":"partial"}'], "")).rejects.toThrow("Invalid file list entry");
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

describe("a cached zip while the upload URL is valid", () => {
  const key = `assets/${ASSET_ID}/site.zip`;
  const make = (name: string, body: string, flags = 0, method = 0) => writeZip([
    { name, data: new TextEncoder().encode(body), flags, method },
    { name: "pad", data: new Uint8Array(4 - body.length) },
  ]);

  async function cached(bytes: Uint8Array) {
    const f = await siteFixture();
    f.versions.versions.delete(VERSION_ID);
    await put(f.storage, key, bytes);
    Object.assign(f.metadata.assets.get(ASSET_ID)!, {
      size: bytes.length, createdAt: Date.now(), storeEtag: (await f.storage.head(key))!.etag,
      archiveFormat: "zip", status: "extracting", fileCount: undefined,
    });
    await listing(f);
    return f;
  }

  test.each([
    ["empty", make("a.txt", "")],
    ["encrypted", make("a.txt", "old", 1)],
    ["unsupported method", make("a.txt", "old", 0, 12)],
    ["missing", make("b.txt", "old")],
    ["range past the end", make("a.txt", "a")],
  ] as const)("checks an answer without bytes once for %s", async (kind, before) => {
    const f = await cached(before);
    await put(f.storage, key, make("a.txt", "abcd"));
    const head = vi.spyOn(f.storage, "head");
    const range = kind === "range past the end";
    const res = await f.app.request(`/files/${ASSET_ID}/a.txt`, { headers: range ? { Range: "bytes=2-3" } : {} });
    expect(res.status).toBe(range ? 206 : 200);
    expect(await res.text()).toBe(range ? "cd" : "abcd");
    expect(head.mock.calls.filter(([k]) => k === key)).toHaveLength(1);
  });

  test("a reload shared with an earlier zip cannot answer for a newer tag", async () => {
    const f = await cached(make("c.txt", "old"));
    function gate() {
      let open!: () => void;
      const opened = new Promise<void>(resolve => { open = resolve; });
      return { open, opened };
    }
    const checking = gate(), resume = gate();
    const head = f.storage.head.bind(f.storage);
    const heads = vi.spyOn(f.storage, "head").mockImplementationOnce(async name => {
      checking.open();
      await resume.opened;
      return head(name);
    });
    const first = files(f);
    await checking.opened;

    await put(f.storage, key, make("b.txt", "mid"));
    const captured = gate(), release = gate();
    const get = f.storage.get.bind(f.storage);
    const reads = vi.spyOn(f.storage, "get").mockImplementationOnce(async (...args) => {
      const file = await get(...args);
      captured.open();
      await release.opened;
      return file;
    });
    const second = listing(f);
    await captured.opened;

    await put(f.storage, key, make("c.txt", "new"));
    const load = f.deps.archives.load.bind(f.deps.archives);
    vi.spyOn(f.deps.archives, "load").mockImplementationOnce((...args) => {
      const joined = load(...args);
      release.open();
      return joined;
    });
    resume.open();
    const res = await first;
    expect((await second).map(e => e.path)).toEqual(["b.txt", "pad"]);
    expect(res.status).toBe(500);
    await expectProblem(res, 500, "internal_error");
    expect((await listing(f)).map(e => e.path)).toEqual(["c.txt", "pad"]);
    expect(heads).toHaveBeenCalledTimes(2);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  test("a directory redirect shares the tag check for the missing name", async () => {
    const f = await cached(make("docs/index.html", "home"));
    const head = vi.spyOn(f.storage, "head");
    expect((await f.app.request(`/files/${ASSET_ID}/docs`)).status).toBe(301);
    expect(head.mock.calls.filter(([k]) => k === key)).toHaveLength(1);
  });

  test.each(["direct", "shared blob", "expired", "no completion tag"])("a warm %s list needs no head", async kind => {
    const bytes = make("a.txt", "a");
    const f = await cached(bytes);
    const asset = f.metadata.assets.get(ASSET_ID)!;
    if (kind === "expired") asset.createdAt = Date.now() - 24 * 60 * 60 * 1000;
    if (kind === "shared blob") {
      asset.blobKey = "blobs/ws/hash/copy";
      await put(f.storage, asset.blobKey, bytes);
    }
    if (kind === "direct" || kind === "no completion tag") {
      delete asset.storeEtag;
      asset.integrity = kind === "direct" ? "verified" : "pending";
    }
    await listing(f);
    const head = vi.spyOn(f.storage, "head");
    const get = vi.spyOn(f.storage, "get");
    expect(await listing(f)).toHaveLength(2);
    expect(head).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  test("an empty file with an unchanged tag answers after one check", async () => {
    const f = await cached(make("a.txt", ""));
    const head = vi.spyOn(f.storage, "head");
    const res = await f.app.request(`/files/${ASSET_ID}/a.txt`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(head.mock.calls.filter(([k]) => k === key)).toHaveLength(1);
  });

  test("a longer replacement that cannot be opened at the recorded size has no list or entry", async () => {
    const f = await cached(make("a.txt", "old"));
    await put(f.storage, key, make("longer.txt", "abcd"));
    await expectProblem(await files(f), 409, "files_not_ready");
    expect((await f.app.request(`/files/${ASSET_ID}/longer.txt`)).status).toBe(404);
  });

  test("a refused archive stays closed during a directory lookup", async () => {
    const f = await cached(make("a.txt", "old"));
    await put(f.storage, key, new Uint8Array(make("a.txt", "old").length));
    await expectProblem(await files(f), 409, "files_not_ready");
    const head = vi.spyOn(f.storage, "head");
    const get = vi.spyOn(f.storage, "get");
    expect((await f.app.request(`/files/${ASSET_ID}/directory`)).status).toBe(404);
    expect(head.mock.calls.filter(([k]) => k === key)).toEqual([]);
    expect(get.mock.calls.filter(([k]) => k === key)).toEqual([]);
  });
});
