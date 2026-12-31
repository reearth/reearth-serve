import { createHash } from "node:crypto";
import { MemoryKeyValue } from "../../../adapters/memory/memory-kv";
import { createSqliteClient } from "../../../adapters/memory/sqlite-node";
import { SqlAtomicWrites } from "../../../adapters/sql/writes";
import { SqlBlobRefStore } from "../../../adapters/sql/blob-refs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MemoryFileStorage } from "../../../adapters/memory/storage";
import { writeZip, type SyntheticEntry } from "../../../adapters/memory/zip";
import type { FileStorage } from "../repository";
import type { AtomicWrites, MetadataStore, PresignedUrlGenerator, UploadSessionStore } from "../repository";
import { createArchiveCache, openArchive, toArchivePath } from "../../archive";
import { BLOB_GRACE_MS, blobIndexKey, newBlobRef } from "../../blob/model";
import type { BlobRefStore } from "../../blob/repository";
import { sweepBlobs } from "../../blob/usecase";
import { SubrequestBudget } from "../../cleanup/usecase";
import { archiveSource, assetLayouts } from "../layout";
import type { AssetMetadata } from "../model";
import { completeUploadSession } from "./complete-upload-session";
import { finaliseArchive } from "./finalise-archive";
import { containerIndexKey } from "./shared";
import { uploadAsset } from "./upload";
import { uploadVersion } from "./upload-version";

const notApplied = { applied: async () => false };
const unusedLedger = { find: async () => null } as unknown as BlobRefStore;
const text = (s: string) => new TextEncoder().encode(s);
const ROOT = "assets/a1";
const FILENAME = "site.zip";

function manyEntries(count = 10_000): SyntheticEntry[] {
  return Array.from({ length: count }, (_, i) => ({ name: `tiles/${String(i).padStart(8, "0")}/${"n".repeat(64)}.json`, data: text(`{"i":${i}}`) }));
}

async function stored(entries: SyntheticEntry[], storage = new MemoryFileStorage()) {
  const bytes = writeZip(entries);
  await storage.put(`${ROOT}/${FILENAME}`, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
  return { storage, size: bytes.byteLength };
}

async function objectBytes(storage: FileStorage, key: string): Promise<Uint8Array | null> {
  const file = await storage.get(key);
  return file ? new Uint8Array(await new Response(file.body).arrayBuffer()) : null;
}

const input = (size: number, archiveFormat: "zip" | "tar" | null = "zip") => ({ root: ROOT, key: `${ROOT}/${FILENAME}`, filename: FILENAME, size, archiveFormat });

afterEach(() => vi.restoreAllMocks());

describe("finaliseArchive", { timeout: 60_000 }, () => {
  test("builds the index for a directory beyond the tail and records where it is", async () => {
    const { storage, size } = await stored(manyEntries());
    const result = await finaliseArchive({ storage }, input(size));
    expect(result.container).toMatchObject({ index: containerIndexKey(ROOT), rootPrefix: "" });
    expect(result.container && "directory" in result.container && result.container.directory.size).toBeGreaterThan(1024 * 1024);
    expect(await objectBytes(storage, containerIndexKey(ROOT))).not.toBeNull();
  });

  test("records small when the directory fits the tail read, and writes no index", async () => {
    const { storage, size } = await stored([{ name: "index.html", data: text("<p>hi</p>") }]);
    const result = await finaliseArchive({ storage }, input(size));
    expect(result.container).toMatchObject({ skipped: "small" });
    expect(await objectBytes(storage, containerIndexKey(ROOT))).toBeNull();
  });

  test("records too-large above the threshold, and writes no index", async () => {
    const { storage, size } = await stored(manyEntries());
    const result = await finaliseArchive({ storage, limits: { maxEntries: 100, maxDirectoryBytes: 20 * 1024 * 1024 } }, input(size));
    expect(result.container).toMatchObject({ skipped: "too-large" });
    expect(await objectBytes(storage, containerIndexKey(ROOT))).toBeNull();
  });

  test("a failing index put records no container and does not throw", async () => {
    const memory = new MemoryFileStorage();
    const { size } = await stored(manyEntries(), memory);
    const storage: FileStorage = {
      put: async (key, ...rest) => {
        if (key === containerIndexKey(ROOT)) throw new Error("injected put failure");
        return memory.put(key, ...rest);
      },
      digest: (b, n) => memory.digest(b, n),
      get: (k, r) => memory.get(k, r),
      head: (k) => memory.head(k),
      delete: (k) => memory.delete(k),
      list: (p, o) => memory.list(p, o),
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await finaliseArchive({ storage }, input(size));
    expect(result.container).toBeUndefined();
    expect(errors).toHaveBeenCalled();
  });

  test("a rerun writes identical index bytes and returns the same fields", async () => {
    const entries = [...manyEntries(), { name: "_redirects", data: text("/old /new 301\n") }];
    const { storage, size } = await stored(entries);
    const first = await finaliseArchive({ storage }, input(size));
    expect(first.container).toMatchObject({ index: containerIndexKey(ROOT) });
    const firstBytes = await objectBytes(storage, containerIndexKey(ROOT));
    const second = await finaliseArchive({ storage }, input(size));
    expect(second).toEqual(first);
    const secondBytes = await objectBytes(storage, containerIndexKey(ROOT));
    expect(Buffer.compare(Buffer.from(secondBytes!), Buffer.from(firstBytes!))).toBe(0);
  });

  test("parses _redirects in place into hosting", async () => {
    const { storage, size } = await stored([
      { name: "index.html", data: text("<p>hi</p>") },
      { name: "_redirects", data: text("/old /new 301\n") },
    ]);
    const result = await finaliseArchive({ storage }, input(size));
    expect(result.hosting?.redirects).toEqual([expect.objectContaining({ from: "/old", to: "/new", status: 301 })]);
  });

  test("records no hosting when neither control file exists", async () => {
    const { storage, size } = await stored([{ name: "index.html", data: text("<p>hi</p>") }]);
    expect((await finaliseArchive({ storage }, input(size))).hosting).toBeUndefined();
  });

  test("leaves a non-zip untouched", async () => {
    const storage = new MemoryFileStorage();
    const get = vi.spyOn(storage, "get");
    const put = vi.spyOn(storage, "put");
    expect(await finaliseArchive({ storage }, input(10, "tar"))).toEqual({});
    expect(await finaliseArchive({ storage }, input(10, null))).toEqual({});
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  test("a .zip that is not a zip yields nothing and logs nothing", async () => {
    const storage = new MemoryFileStorage();
    await storage.put(`${ROOT}/${FILENAME}`, new Blob([new Uint8Array(64)]).stream(), "application/zip", 64);
    const errors = vi.spyOn(console, "error");
    expect(await finaliseArchive({ storage }, input(64))).toEqual({});
    expect(errors).not.toHaveBeenCalled();
  });
});

const failing = {
  createAsset: async () => { throw new Error("D1 down"); },
} as unknown as AtomicWrites;

describe("upload paths", { timeout: 60_000 }, () => {
  const failingWrites: AtomicWrites = {
    createAsset: async () => { throw new Error("D1 down"); },
    createVersion: async () => { throw new Error("D1 down"); },
    saveJob: async () => true,
    saveVerified: async () => {},
    editUserMeta: async () => null,
    deleteVersion: async () => false,
    deleteAsset: async () => ({ deleted: false }) as never,
    deleteExpiredAssets: async () => [],
  };
  const zipBody = () => {
    const bytes = writeZip(manyEntries());
    return { body: new Blob([bytes as BlobPart]).stream(), size: bytes.byteLength };
  };

  test("uploadAsset writes container and hosting in the one row write", async () => {
    const storage = new MemoryFileStorage();
    const rows: unknown[] = [];
    const writes: AtomicWrites = { ...failingWrites, createAsset: async (i) => { rows.push(i.asset); return { generation: null }; } };
    const { body, size } = zipBody();
    const result = await uploadAsset(writes, storage, { name: FILENAME, type: "application/zip", body, size }, 60, "https://x", { access: "unset", written: notApplied });
    expect(rows).toHaveLength(1);
    expect(result.asset.container).toMatchObject({ index: containerIndexKey(`assets/${result.asset.id}`) });
  });

  test("a failed asset row write deletes the original and the index", async () => {
    const storage = new MemoryFileStorage();
    const { body, size } = zipBody();
    await expect(uploadAsset(failingWrites, storage, { name: FILENAME, type: "application/zip", body, size }, 60, "https://x", { access: "unset", written: notApplied })).rejects.toThrow("D1 down");
    expect((await storage.list("assets/")).keys).toEqual([]);
  });

  test("a row write that threw after it applied keeps the original and the index", async () => {
    const storage = new MemoryFileStorage();
    const { body, size } = zipBody();
    await expect(uploadAsset(failingWrites, storage, { name: FILENAME, type: "application/zip", body, size }, 60, "https://x", {
      id: "a9", written: { applied: async () => true }, access: "unset",
    })).rejects.toThrow("D1 down");
    expect((await storage.list("assets/")).keys.sort()).toEqual([containerIndexKey("assets/a9"), `assets/a9/${FILENAME}`].sort());
  });

  test("with the ledger, a failed row write gives up the original and the index of an asset and of a version", async () => {
    const storage = new MemoryFileStorage();
    const [refs, stored] = [new SqlBlobRefStore(createSqliteClient()), { name: FILENAME, type: "application/zip" }];
    const blob = { refs, scope: null };
    const metadata = { find: async () => ({ id: "a1" }) } as unknown as MetadataStore;
    await expect(uploadAsset(failingWrites, storage, { ...stored, ...zipBody() }, 60, "https://x", { id: "a9", access: "unset", blob })).rejects.toThrow("D1 down");
    await expect(uploadVersion(metadata, failingWrites, storage, "a1", { ...stored, ...zipBody() }, "https://x", { versionId: "v9", blob })).rejects.toThrow("D1 down");
    const { keys } = await storage.list("assets/");
    expect(keys).toHaveLength(4);
    for (const key of keys) expect(await refs.find(key)).toMatchObject({ state: "retired" });
  });

  test("a version upload records the index under the version root, and a failed write deletes both", async () => {
    const storage = new MemoryFileStorage();
    const asset = { id: "a1", filename: FILENAME, contentType: "application/zip", size: 1, createdAt: 1, expiresAt: 0 };
    const metadata = { find: async () => asset } as unknown as MetadataStore;
    let saved: { id: string; container?: unknown } | undefined;
    const writes: AtomicWrites = { ...failingWrites, createVersion: async (i) => { saved = i.version; return { ...i.version, generation: null }; } };
    const first = zipBody();
    await uploadVersion(metadata, writes, storage, "a1", { name: FILENAME, type: "application/zip", ...first }, "https://x", { written: notApplied });
    expect(saved?.container).toMatchObject({ index: containerIndexKey(`assets/a1/v/${saved!.id}`) });

    const empty = new MemoryFileStorage();
    const second = zipBody();
    await expect(uploadVersion(metadata, failingWrites, empty, "a1", { name: FILENAME, type: "application/zip", ...second }, "https://x", { written: notApplied })).rejects.toThrow("D1 down");
    expect((await empty.list("assets/")).keys).toEqual([]);
  });
});

describe("the index of a zip stored by hash", { timeout: 60_000 }, () => {
  async function world() {
    const sql = createSqliteClient();
    const storage = new MemoryFileStorage();
    const refs = new SqlBlobRefStore(sql);
    const writes = new SqlAtomicWrites(sql);
    const upload = async (id: string, name: string, bytes: Uint8Array, via: AtomicWrites = writes) =>
      (await uploadAsset(via, storage, {
        name, type: "application/zip", body: new Blob([bytes as BlobPart]).stream(), size: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      }, 60, "https://x", { id, access: "unset", blob: { refs, scope: "w1" } })).asset;
    const sweep = () => sweepBlobs({ blobRefs: refs, storage, cache: new MemoryKeyValue() }, new SubrequestBudget(1000), Date.now() + 3 * BLOB_GRACE_MS);
    const readable = async (asset: AssetMetadata, path: string) => {
      const get = vi.spyOn(storage, "get");
      const opened = await openArchive({ storage, archives: createArchiveCache() }, archiveSource(assetLayouts(asset, null)[0])!);
      if (!opened.ok) throw new Error(opened.reason);
      const read = await opened.reader.open(toArchivePath(path)!);
      if (!read.ok) throw new Error(read.reason);
      const answer = { text: await new Response(read.file.body).text(), viaIndex: get.mock.calls.some(([key]) => key === (asset.container as { index: string }).index) };
      get.mockRestore();
      return answer;
    };
    return { storage, refs, writes, upload, sweep, readable };
  }
  const inFolder = () => writeZip(manyEntries().map((e) => ({ ...e, name: `site/${e.name}` })));
  const leaf = `tiles/00004321/${"n".repeat(64)}.json`;

  test("is shared by its rows, made for each way the paths are cut, and deleted with it", async () => {
    const { storage, writes, upload, sweep, readable } = await world();
    const zip = inFolder();
    const [a, b, other] = [await upload("a1", "site.zip", zip), await upload("a2", "site.zip", zip), await upload("a3", "other.zip", zip)];
    expect(new Set([a, b, other].map((x) => x.blobKey)).size).toBe(1);
    expect(b.container).toEqual(a.container);
    expect(other.container).not.toEqual(a.container);
    expect((await storage.list("")).keys).toHaveLength(3);
    expect(await readable(b, leaf)).toEqual({ text: '{"i":4321}', viaIndex: true });
    expect(await readable(other, `site/${leaf}`)).toEqual({ text: '{"i":4321}', viaIndex: true });

    await writes.deleteAsset({ asset: a });
    await sweep();
    expect(await readable(b, leaf)).toEqual({ text: '{"i":4321}', viaIndex: true });
    await writes.deleteAsset({ asset: b });
    await writes.deleteAsset({ asset: other });
    await sweep();
    expect((await storage.list("")).keys).toEqual([]);
  });

  test("stays when an upload that would have shared the blob fails, and goes when the blob's own upload does", async () => {
    const { storage, upload, sweep, readable } = await world();
    const zip = inFolder();
    const kept = await upload("a1", "site.zip", zip);
    await expect(upload("a2", "site.zip", zip, failing)).rejects.toThrow("D1 down");
    await sweep();
    expect(await readable(kept, leaf)).toEqual({ text: '{"i":4321}', viaIndex: true });

    await expect(upload("a3", "site.zip", writeZip(manyEntries(9_999)), failing)).rejects.toThrow("D1 down");
    expect((await storage.list("")).keys).toHaveLength(4);
    await sweep();
    expect((await storage.list("")).keys).toHaveLength(2);
  });

  test("goes by the record of its blob when the objects are compared with the ledger", async () => {
    const { storage, refs, upload, sweep } = await world();
    const { blobKey } = await upload("a1", "site.zip", inFolder());
    const lost = blobIndexKey(newBlobRef("w1", "ab".repeat(32)).key, "");
    await storage.put(lost, new Blob(["x"]).stream(), "application/octet-stream", 1);
    expect((await sweep()).orphans).toEqual([lost]);
    expect((await storage.list("")).keys.sort()).toEqual([blobKey, blobIndexKey(blobKey!, "site/")].sort());
    expect(await refs.find(blobKey!)).toMatchObject({ state: "ready" });
  });
});

describe("presigned multipart completion", { timeout: 60_000 }, () => {
  test("records the container index before the row write", async () => {
    const storage = new MemoryFileStorage();
    const bytes = writeZip(manyEntries());
    const session = { id: "mp1", filename: FILENAME, contentType: "application/zip", size: bytes.byteLength, createdAt: 1, expiresAt: Date.now() + 60_000, s3UploadId: "u1" };
    const sessions = { find: async () => session, save: async () => {}, delete: async () => {} } as unknown as UploadSessionStore;
    const presigned = {
      completeMultipartUpload: async (key: string) => storage.put(key, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength),
    } as unknown as PresignedUrlGenerator;
    const metadata = { find: async () => null } as unknown as MetadataStore;
    const rows: AssetMetadata[] = [];
    const writes = { createAsset: async (i: { asset: AssetMetadata }) => { rows.push(i.asset); return { generation: null }; } } as unknown as AtomicWrites;

    const result = await completeUploadSession(sessions, writes, metadata, storage, presigned, session, 60, "https://x", [{ partNumber: 1, etag: "e" }], { blobRefs: unusedLedger });
    expect(result?.asset.container).toMatchObject({ index: containerIndexKey("assets/mp1") });
    expect(rows[0].container).toEqual(result?.asset.container);
  });

  test("a failed row write keeps the original and its index for the retry, which records identical bytes", async () => {
    const storage = new MemoryFileStorage();
    const bytes = writeZip(manyEntries());
    await storage.put(`assets/mp2/${FILENAME}`, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
    const session = { id: "mp2", filename: FILENAME, contentType: "application/zip", size: bytes.byteLength, createdAt: 1, expiresAt: 2, skipExtraction: true };
    const sessions = { find: async () => session, save: async () => {}, delete: async () => {} } as unknown as UploadSessionStore;
    const metadata = { find: async () => null } as unknown as MetadataStore;
    let attempts = 0;
    const writes = { createAsset: async () => { if (++attempts === 1) throw new Error("D1 down"); return { generation: null }; } } as unknown as AtomicWrites;
    const complete = () => completeUploadSession(sessions, writes, metadata, storage, null, session, 60, "https://x", undefined, { blobRefs: unusedLedger });

    await expect(complete()).rejects.toThrow("D1 down");
    const kept = await objectBytes(storage, containerIndexKey("assets/mp2"));
    expect(kept).not.toBeNull();

    const retry = await complete();
    expect(retry?.asset.container).toMatchObject({ index: containerIndexKey("assets/mp2") });
    expect(await objectBytes(storage, containerIndexKey("assets/mp2"))).toEqual(kept);
  });
});

describe("readers fall back to the central directory", { timeout: 60_000 }, () => {
  async function uploaded() {
    const storage = new MemoryFileStorage();
    const rows: AssetMetadata[] = [];
    const writes = { createAsset: async (i: { asset: AssetMetadata }) => { rows.push(i.asset); return { generation: null }; } } as unknown as AtomicWrites;
    const bytes = writeZip(manyEntries());
    await uploadAsset(writes, storage, { name: FILENAME, type: "application/zip", body: new Blob([bytes as BlobPart]).stream(), size: bytes.byteLength }, 60, "https://x", { access: "unset", written: notApplied });
    return { storage, asset: rows[0] };
  }

  async function readEntry(storage: FileStorage, asset: AssetMetadata, path: string): Promise<string> {
    const source = archiveSource(assetLayouts(asset, null)[0])!;
    const opened = await openArchive({ storage, archives: createArchiveCache() }, source);
    if (!opened.ok) throw new Error(opened.reason);
    const read = await opened.reader.open(toArchivePath(path)!);
    if (!read.ok) throw new Error(read.reason);
    return new Response(read.file.body).text();
  }

  const entry = `tiles/00004321/${"n".repeat(64)}.json`;

  test("the layout hands readers the index key from meta", async () => {
    const { asset } = await uploaded();
    expect(archiveSource(assetLayouts(asset, null)[0])?.index).toBe(containerIndexKey(`assets/${asset.id}`));
  });

  test("a missing index object still serves the entry", async () => {
    const { storage, asset } = await uploaded();
    await storage.delete(containerIndexKey(`assets/${asset.id}`));
    expect(await readEntry(storage, asset, entry)).toBe('{"i":4321}');
  });

  test("a garbage index object still serves the entry", async () => {
    const { storage, asset } = await uploaded();
    const garbage = text("SRVCIDX1 but not really an index at all");
    await storage.put(containerIndexKey(`assets/${asset.id}`), new Blob([garbage as BlobPart]).stream(), "application/octet-stream", garbage.byteLength);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await readEntry(storage, asset, entry)).toBe('{"i":4321}');
  });
});

test("finalising an archive whose blob is known already makes the same store calls", async () => {
  const storage = new MemoryFileStorage();
  const zip = writeZip(manyEntries());
  const key = "blobs/w1/hash/random";
  await storage.put(key, new Blob([new Uint8Array(zip)]).stream(), "application/zip", zip.byteLength);
  const calls: string[] = [];
  for (const method of ["head", "get", "put"] as const) {
    const real = storage[method].bind(storage) as (...args: unknown[]) => unknown;
    (storage as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => { calls.push(`${method} ${String(args[0])}`); return real(...args); };
  }
  const archives = createArchiveCache();
  const finalise = async () => {
    calls.length = 0;
    await finaliseArchive({ storage, archives }, { root: ROOT, key, filename: FILENAME, size: zip.byteLength, archiveFormat: "zip" });
    return [...calls];
  };
  const first = await finalise();
  const index = calls.find((call) => call.startsWith("put "))!.slice(4);
  // A reader has the archive in the cache.
  expect((await openArchive({ storage, archives }, { key, size: zip.byteLength, filename: FILENAME, index })).ok).toBe(true);
  expect(await finalise()).toEqual(first);
});
