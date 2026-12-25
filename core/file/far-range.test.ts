import { gzipSync } from "node:zlib";
import { beforeAll, describe, expect, test } from "vitest";
import { ASSET_ID, fixture, VERSION_ID } from "../../adapters/memory/fixture";
import { MAX_DECODED_BEFORE_RANGE } from "./handler";

const SIZE = MAX_DECODED_BEFORE_RANGE + 1000;
const FIRST_TOO_FAR = MAX_DECODED_BEFORE_RANGE + 1;

describe("a range that starts far into a file", { timeout: 30_000 }, () => {
  const data = Buffer.alloc(SIZE, "0123456789");
  let gzip: Uint8Array<ArrayBuffer>;
  beforeAll(() => {
    gzip = new Uint8Array(gzipSync(data, { level: 1 }));
  }, 30_000);

  async function stored(as: "gzip" | "plain") {
    const { app, storage } = await fixture();
    const body = as === "gzip" ? gzip : new Uint8Array(data);
    await storage.put(
      `assets/${ASSET_ID}/v/${VERSION_ID}/files/data.json`, new Blob([body]).stream(), "application/json", body.byteLength,
      as === "gzip" ? { contentEncoding: "gzip", originalSize: SIZE } : undefined,
    );
    return (headers: Record<string, string>, method = "GET") => app.request(`/files/${ASSET_ID}/data.json`, { method, headers });
  }
  const bytes = async (res: Response) => Buffer.from(await res.arrayBuffer());

  test("is 206 up to the bound", async () => {
    const get = await stored("gzip");
    const res = await get({ Range: `bytes=${MAX_DECODED_BEFORE_RANGE}-${MAX_DECODED_BEFORE_RANGE + 9}` });
    expect([res.status, res.headers.get("Content-Range")]).toEqual([206, `bytes ${MAX_DECODED_BEFORE_RANGE}-${MAX_DECODED_BEFORE_RANGE + 9}/${SIZE}`]);
    expect((await bytes(res)).equals(data.subarray(MAX_DECODED_BEFORE_RANGE, MAX_DECODED_BEFORE_RANGE + 10))).toBe(true);
  });

  test.each([`bytes=${FIRST_TOO_FAR}-`, "bytes=-10"])("past it, %s on a gzip-stored file is the whole file with 200", async (range) => {
    const get = await stored("gzip");
    const res = await get({ Range: range });
    expect([res.status, res.headers.get("Content-Range"), res.headers.get("Content-Length")]).toEqual([200, null, String(SIZE)]);
    expect((await bytes(res)).equals(data)).toBe(true);
  });

  test("a client that takes gzip gets that file as stored, under the ETag of the stored bytes", async () => {
    const get = await stored("gzip");
    const plain = await get({ "Accept-Encoding": "gzip" });
    const headers = { "Accept-Encoding": "gzip", Range: "bytes=-10" };
    const res = await get(headers);
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toEqual(Object.fromEntries(plain.headers));
    expect((await bytes(res)).equals(gzip)).toBe(true);
    expect((await get({ ...headers, "If-None-Match": plain.headers.get("ETag")! })).status).toBe(304);
  });

  test.each(["gzip;q=0", "identity, GZIP; q=0.0", "br"])("a client that sends Accept-Encoding: %s gets it decoded", async (acceptEncoding) => {
    const get = await stored("gzip");
    for (const range of [{ Range: "bytes=-10" }, undefined]) {
      const res = await get({ "Accept-Encoding": acceptEncoding, ...range });
      expect([res.status, res.headers.get("Content-Encoding"), res.headers.get("Content-Length")]).toEqual([200, null, String(SIZE)]);
      await res.body!.cancel();
    }
  });

  test.each(["br, gzip;q=0.5", "GZIP"])("a client that sends Accept-Encoding: %s gets it as stored", async (acceptEncoding) => {
    const res = await (await stored("gzip"))({ "Accept-Encoding": acceptEncoding, Range: "bytes=-10" });
    expect([res.status, res.headers.get("Content-Encoding"), res.headers.get("Content-Length")]).toEqual([200, "gzip", String(gzip.byteLength)]);
    await res.body!.cancel();
  });

  test("HEAD says the same as GET, and a range past the end is still 416", async () => {
    const get = await stored("gzip");
    const head = await get({ Range: "bytes=-10" }, "HEAD");
    expect([head.status, head.headers.get("Content-Range"), head.headers.get("Content-Length")]).toEqual([200, null, String(SIZE)]);
    expect((await get({ Range: `bytes=${SIZE}-` })).status).toBe(416);
  });

  test("on a file stored as it is, it is 206", async () => {
    const get = await stored("plain");
    const res = await get({ Range: "bytes=-10", "Accept-Encoding": "gzip" });
    expect([res.status, res.headers.get("Content-Range")]).toEqual([206, `bytes ${SIZE - 10}-${SIZE - 1}/${SIZE}`]);
    expect((await bytes(res)).equals(data.subarray(-10))).toBe(true);
  });
});
