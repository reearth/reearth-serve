/** How often a range asks R2, and that a wrong expectation of the object never shows in the answer. */
import { gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import type { AssetMetadata } from "../../core/asset/model";
import { ASSET_ID, fixture, SINGLE_FILE_ID, VERSION_ID } from "../memory/fixture";
import { accessToken, bearer, compatFixture, keyFor, onApi } from "../memory/gcs-fixture";
import type { MemoryFileStorage } from "../memory/storage";
import { R2FileStorage } from "./storage";

const TEXT = "0123456789abcdefghijklmnopqrstuvwxyz";
const SIZE = TEXT.length;
const FILE = `/files/${SINGLE_FILE_ID}/data.bin`;
const ENTRY = `/files/${ASSET_ID}/photo.png`;

const BLOB = "blobs/w1/0/one";

/** Reads as R2 does: it throws for a range that starts at or past the end, and shortens one that ends after it. */
function readAsR2(storage: MemoryFileStorage, bodies: ReadableStream[] = []) {
  const read = storage.get.bind(storage);
  const describe = (file: { size: number; etag?: string; contentType?: string; contentEncoding?: string }) =>
    ({ size: file.size, httpEtag: file.etag, httpMetadata: { contentType: file.contentType, contentEncoding: file.contentEncoding } });
  const reads = vi.fn(async (key: string, options?: { range?: { offset: number; length: number } }) => {
    if (!options) {
      const file = await storage.head(key);
      return file && describe(file);
    }
    const { range } = options;
    if (range && range.length < 0) throw new RangeError(`Invalid range. Length (${range.length}) must be greater than or equal to 0.`);
    const file = await read(key, range);
    if (file && range && range.offset >= file.size) throw new Error("get: The requested range is not satisfiable (10039)");
    if (file) bodies.push(file.body);
    return file && { body: file.body, ...describe(file) };
  });
  const r2 = new R2FileStorage({ get: reads, head: (key: string) => reads(key) } as unknown as R2Bucket);
  storage.get = (key, range) => r2.get(key, range);
  return reads;
}

async function stored({ row = {}, entry = TEXT, contentEncoding }: { row?: Partial<AssetMetadata>; entry?: string | Uint8Array<ArrayBuffer>; contentEncoding?: string } = {}) {
  const { app, metadata, storage } = await fixture();
  for (const key of [`assets/${SINGLE_FILE_ID}/data.bin`, BLOB]) await storage.put(key, new Blob([TEXT]).stream(), "text/plain", SIZE);
  metadata.assets.set(SINGLE_FILE_ID, { id: SINGLE_FILE_ID, filename: "data.bin", contentType: "text/plain", size: SIZE, createdAt: 0, expiresAt: 0, ...row });
  await storage.put(`assets/${ASSET_ID}/v/${VERSION_ID}/files/photo.png`, new Blob([entry]).stream(), "image/png", entry.length, { contentEncoding });
  const bodies: ReadableStream[] = [];
  const reads = readAsR2(storage, bodies);
  const get = async (path: string, headers: Record<string, string>) => {
    reads.mockClear();
    bodies.length = 0;
    const res = await app.request(path, { headers });
    return { status: res.status, contentRange: res.headers.get("Content-Range"), length: res.headers.get("Content-Length"), body: await res.text(), reads: reads.mock.calls.length, etag: res.headers.get("ETag") };
  };
  /** Whether each body the store gave for the last request was read to its end or cancelled. */
  const allClosed = async () => {
    for (const body of bodies) if (!body.locked && !(await body.getReader().read()).done) return false;
    return true;
  };
  return { get, reads, allClosed };
}

const partOf = (first: number, last: number) => ({
  status: 206, contentRange: `bytes ${first}-${last}/${SIZE}`, length: String(last - first + 1), body: TEXT.slice(first, last + 1),
});
const PARTS = [
  ["bytes=3-9", partOf(3, 9)],
  ["bytes=0-", partOf(0, SIZE - 1)],
  ["bytes=30-9999", partOf(30, SIZE - 1)],
  ["bytes=5-", partOf(5, SIZE - 1)],
  ["bytes=-5", partOf(SIZE - 5, SIZE - 1)],
] as const;
const WITHOUT_A_SIZE = 3;
const PAST_THE_END = { status: 416, contentRange: `bytes */${SIZE}`, body: "" };
const WHOLE = { status: 200, contentRange: null, length: String(SIZE), body: TEXT };

describe("a range asks the store once", () => {
  test.each(PARTS)("%s of an uploaded file", async (range, part) => {
    const { get } = await stored();
    expect(await get(FILE, { Range: range })).toMatchObject({ ...part, reads: 1 });
  });

  test.each(PARTS.slice(0, WITHOUT_A_SIZE))("%s of an extracted file, whose size no row tells", async (range, part) => {
    const { get } = await stored();
    expect(await get(ENTRY, { Range: range })).toMatchObject({ ...part, reads: 1 });
  });

  test("with the current ETag in If-Range, and past the end of a file whose size the row tells", async () => {
    const { get } = await stored();
    for (const path of [FILE, ENTRY]) {
      const { etag } = await get(path, {});
      expect(await get(path, { Range: "bytes=3-9", "If-Range": etag! })).toMatchObject({ ...partOf(3, 9), reads: 1 });
    }
    expect(await get(FILE, { Range: `bytes=${SIZE}-` })).toMatchObject({ ...PAST_THE_END, reads: 1 });
  });

  test("whatever If-Range says, of a file whose row keeps a tag of its own", async () => {
    const { get } = await stored({ row: { blobKey: BLOB, storeEtag: '"own"' } });
    expect(await get(FILE, { Range: "bytes=3-9", "If-Range": '"own"' })).toMatchObject({ ...partOf(3, 9), etag: '"own"', reads: 1 });
    expect(await get(FILE, { Range: "bytes=3-9", "If-Range": '"old"' })).toMatchObject({ ...WHOLE, etag: '"own"', reads: 1 });
  });

  test("of an object behind the storage API", async () => {
    const f = await compatFixture();
    const auth = bearer(await accessToken(f, await keyFor(f, "editor")));
    await onApi(f, "/media/a.bin", { method: "PUT", headers: { ...auth, "Content-Length": String(SIZE) }, body: TEXT });
    const reads = readAsR2(f.storage);
    const res = await onApi(f, "/media/a.bin", { headers: { ...auth, Range: "bytes=3-9" } });
    expect([res.status, res.headers.get("Content-Range"), await res.text()]).toEqual([206, `bytes 3-9/${SIZE}`, TEXT.slice(3, 10)]);
    expect(reads).toHaveBeenCalledTimes(1);
  });
});

describe("the object decides", () => {
  // Where the last bytes of what the row describes lie past the end, R2 has to tell the size before they can be found.
  test.each([[8, 2], [32, 2], [SIZE + 1, 2], [5000, 3], [0, 2], [-4, 2], [undefined, 2]])("when the row says that its size is %s, in %i reads at most", async (size, most) => {
    const { get } = await stored({ row: { size } as Partial<AssetMetadata> });
    for (const [range, answer] of [...PARTS, [`bytes=${SIZE}-`, PAST_THE_END], ["bytes=100-120", PAST_THE_END]] as const) {
      const { reads, ...got } = await get(FILE, { Range: range });
      expect(got, range).toMatchObject(answer);
      expect(reads, range).toBeLessThanOrEqual(most);
    }
  });

  test.each(PARTS.slice(WITHOUT_A_SIZE))("when %s of an extracted file needs its size", async (range, part) => {
    const { get } = await stored();
    expect(await get(ENTRY, { Range: range })).toMatchObject({ ...part, reads: 2 });
  });

  test("when a range starts past the end of an extracted file", async () => {
    const { get } = await stored();
    expect(await get(ENTRY, { Range: "bytes=100-120" })).toMatchObject({ ...PAST_THE_END, reads: 2 });
  });

  test("when If-Range names another one, of which the client gets all", async () => {
    const { get, allClosed } = await stored();
    for (const path of [FILE, ENTRY]) {
      expect(await get(path, { Range: "bytes=3-9", "If-Range": '"old"' })).toMatchObject({ ...WHOLE, reads: 2 });
      expect(await allClosed(), "the part that was not used").toBe(true);
    }
  });

  test("when If-Range names the upload that was there before", async () => {
    const { get } = await stored({ row: { storeEtag: '"old"' } });
    const { etag } = await get(FILE, {});
    expect(await get(FILE, { Range: "bytes=3-9", "If-Range": '"old"' })).toMatchObject({ ...WHOLE, etag, reads: 2 });
  });

  test("when it is gzip under a name that is not compressed as a rule", async () => {
    const { get } = await stored({ entry: new Uint8Array(gzipSync(TEXT)), contentEncoding: "gzip" });
    expect(await get(ENTRY, { Range: "bytes=3-9" })).toMatchObject({ status: 200, contentRange: null, body: TEXT, reads: 2 });
  });
});

test("a store that fails is asked for the bytes once", async () => {
  const { get, reads } = await stored();
  for (const path of [FILE, ENTRY]) {
    reads.mockRejectedValueOnce(new Error("get: We encountered an internal error. Please try again. (10001)"));
    expect(await get(path, { Range: "bytes=3-9" })).toMatchObject({ status: 500, reads: 2 });
  }
  expect(reads.mock.calls.at(-1)![1], "the second call asks for the size only").toBeUndefined();
});

test("a file with a name that is compressed as a rule is not asked for a part that would be of no use", async () => {
  const { app, storage } = await fixture();
  const reads = readAsR2(storage);
  const res = await app.request(`/files/${ASSET_ID}/assets/app.js`, { headers: { Range: "bytes=0-4" } });
  expect(res.status).toBe(200);
  expect(reads).toHaveBeenCalledTimes(1);
});
