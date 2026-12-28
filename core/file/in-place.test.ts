import { deflateRawSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import { ASSET_ID, fixture, protect, VERSION_ID } from "../../adapters/memory/fixture";
import { writeZip, type SyntheticEntry } from "../../adapters/memory/zip";
import { parseRedirects } from "../site/rules";

const ZIP = "site.zip";
const ORIGINAL = `assets/${ASSET_ID}/v/${VERSION_ID}/${ZIP}`;
const text = (s: string) => new TextEncoder().encode(s);
const DEFLATED = "deflated geojson ".repeat(200);
const STORED = new Uint8Array(4000).map((_, i) => (i * 7) & 0xff);

function deflated(name: string, data: string): SyntheticEntry {
  const bytes = text(data);
  return { name, data: bytes, method: 8, compressed: new Uint8Array(deflateRawSync(bytes)) };
}

const SITE: SyntheticEntry[] = [
  { name: "index.html", data: text("<!doctype html><title>in place</title>") },
  { name: "404.html", data: text("<!doctype html><title>gone</title>") },
  { name: "docs/index.html", data: text("<!doctype html><title>docs</title>") },
  deflated("dir/a.geojson", DEFLATED),
  { name: "tile.bin", data: STORED },
  { name: "secret.txt", data: text("x"), flags: 1 },
  { name: "b.bz2", data: text("y"), method: 12, compressed: text("BZh") },
];

type Status = "pending" | "extracted" | "ready" | "failed" | undefined;

function arrived(entries: SyntheticEntry[] = SITE, status: Status = "pending") {
  return arrivedBytes(writeZip(entries), status);
}

async function arrivedBytes(bytes: Uint8Array, status: Status = "pending") {
  const f = await fixture();
  const version = f.versions.versions.get(VERSION_ID)!;
  const row = status === "extracted" ? { status: "ready" as const, fileCount: 1 } : { status, fileCount: undefined };
  f.versions.versions.set(VERSION_ID, { ...version, ...row, size: bytes.byteLength, archiveFormat: "zip" });
  await f.storage.delete(ORIGINAL);
  await f.storage.put(ORIGINAL, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
  const replace = async (next: Uint8Array) => {
    await f.storage.put(ORIGINAL, new Blob([next as BlobPart]).stream(), "application/zip", next.byteLength);
  };
  const get = (path: string, headers?: Record<string, string>) => f.app.request(`/files/${ASSET_ID}/${path}`, { headers });
  return { ...f, bytes, get, replace };
}

async function gunzip(res: Response): Promise<string> {
  const body = await res.arrayBuffer();
  return new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

describe("serving a zip entry in place, before extraction", () => {
  test("a stored entry comes back with its length", async () => {
    const f = await arrived();
    const res = await f.get("index.html");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Content-Length")).toBe(String(SITE[0].data.byteLength));
    expect(await res.text()).toBe("<!doctype html><title>in place</title>");
  });

  test("a deflate entry is passed through as one gzip member to a client that accepts gzip", async () => {
    const f = await arrived();
    const res = await f.get("dir/a.geojson", { "Accept-Encoding": "gzip" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    expect(res.headers.get("Vary")).toBe("Accept-Encoding");
    expect(await gunzip(res)).toBe(DEFLATED);
  });

  describe("a deflate entry with blocks that hold no data", () => {
    const MIB = 1024 * 1024;
    const emptyBlocks = (bytes: number) => Buffer.alloc(bytes - (bytes % 5), Buffer.from([0, 0, 0, 0xff, 0xff]));
    const data = new Uint8Array(8 * MIB).map((_, i) => (i * i) >> 7);
    const entry = (compressed: Buffer): SyntheticEntry => ({ name: "d.txt", data, method: 8, compressed: new Uint8Array(compressed) });
    const falseSize = entry(Buffer.concat([emptyBlocks(16 * MIB), deflateRawSync(text("far less than the entry says"))]));
    const wasteFirst = entry(Buffer.concat([emptyBlocks(8 * MIB), deflateRawSync(data)]));

    /** How much of what storage gives is read, the directory of the zip included. */
    function countReads(storage: Awaited<ReturnType<typeof arrived>>["storage"]) {
      const read = { bytes: 0 };
      const get = storage.get.bind(storage);
      vi.spyOn(storage, "get").mockImplementation(async (...args) => {
        const file = await get(...args);
        if (!file) return file;
        const bytes = new Uint8Array(await new Response(file.body).arrayBuffer());
        let at = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (at >= bytes.byteLength) return controller.close();
            const piece = bytes.slice(at, at + 64 * 1024);
            at += piece.byteLength;
            read.bytes += piece.byteLength;
            controller.enqueue(piece);
          },
        }, { highWaterMark: 0 });
        return { ...file, body };
      });
      return read;
    }

    test.each([["whose size is false", falseSize], ["that come before all of its data", wasteFirst]])("%s is damaged to every read that decodes it, after a small part of it", async (_, damaged) => {
      const f = await arrived([damaged]);
      const read = countReads(f.storage);
      const requests = [
        () => f.get("d.txt"),
        () => f.get("d.txt", { Range: "bytes=0-0" }),
        () => f.app.request(`/files/${ASSET_ID}/d.txt`, { method: "HEAD" }),
      ];
      for (const request of requests) {
        read.bytes = 0;
        expect((await request()).status).toBe(502);
        expect(read.bytes).toBeGreaterThan(MIB);
        expect(read.bytes).toBeLessThan(4 * MIB);
      }
    });

    test("that come later end the response before its length", async () => {
      const block = (part: Uint8Array) => Buffer.concat([Buffer.from([0, part.length & 0xff, part.length >> 8, ~part.length & 0xff, (~part.length >> 8) & 0xff]), part]);
      const start = [block(data.subarray(0, 60_000)), block(data.subarray(60_000, 120_000))];
      const f = await arrived([entry(Buffer.concat([...start, emptyBlocks(8 * MIB), deflateRawSync(data.subarray(120_000))]))]);
      const first = await f.get("d.txt", { Range: "bytes=0-9" });
      expect(first.status).toBe(206);
      expect(new Uint8Array(await first.arrayBuffer())).toEqual(data.slice(0, 10));
      const whole = await f.get("d.txt");
      expect(whole.status).toBe(200);
      expect(whole.headers.get("Content-Length")).toBe(String(data.byteLength));
      await expect(whole.arrayBuffer()).rejects.toThrow();
    });
  });

  test("a deflate entry is decoded for a client without gzip, with the entry's size", async () => {
    const f = await arrived();
    const res = await f.get("dir/a.geojson");
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(res.headers.get("Content-Length")).toBe(String(DEFLATED.length));
    expect(res.headers.get("ETag")).toMatch(/^W\//);
    expect(await res.text()).toBe(DEFLATED);
  });

  test("a Range on a stored entry is 206 with exactly those bytes, from one storage read when warm", async () => {
    const f = await arrived();
    await f.get("tile.bin");
    const get = vi.spyOn(f.storage, "get");
    const res = await f.get("tile.bin", { Range: "bytes=1000-1999" });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 1000-1999/4000");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(STORED.subarray(1000, 2000));
    expect(get.mock.calls.filter(([key]) => key === ORIGINAL)).toHaveLength(1);
  });

  test("a Range on a deflate entry is 206 with the decoded bytes", async () => {
    const f = await arrived();
    const res = await f.get("dir/a.geojson", { Range: "bytes=10-29", "Accept-Encoding": "gzip" });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(res.headers.get("Content-Range")).toBe(`bytes 10-29/${DEFLATED.length}`);
    expect(await res.text()).toBe(DEFLATED.slice(10, 30));
  });

  test("a suffix Range returns the last bytes of a stored and of a deflate entry", async () => {
    const f = await arrived();
    const stored = await f.get("tile.bin", { Range: "bytes=-100" });
    expect(stored.status).toBe(206);
    expect(stored.headers.get("Content-Range")).toBe("bytes 3900-3999/4000");
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(STORED.subarray(3900));
    const deflated = await f.get("dir/a.geojson", { Range: "bytes=-5" });
    expect(deflated.status).toBe(206);
    expect(await deflated.text()).toBe(DEFLATED.slice(-5));
  });

  test("If-None-Match with the returned ETag is 304 with no body", async () => {
    const f = await arrived();
    const etag = (await f.get("tile.bin")).headers.get("ETag")!;
    const res = await f.get("tile.bin", { "If-None-Match": etag });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe("");
  });

  test("a version URL is revalidated while the entry is read in place, and immutable once it is extracted", async () => {
    const f = await arrived([{ name: "clip.mov", data: STORED }]);
    // Recent enough that the version cannot share the asset's own prefix.
    const createdAt = Date.UTC(2026, 11, 1);
    f.versions.versions.set(VERSION_ID, { ...f.versions.versions.get(VERSION_ID)!, createdAt });
    const pinned = (path = "clip.mov") => f.app.request(`/files/${VERSION_ID}/${path}`);
    const early = await pinned();
    expect(early.status).toBe(200);
    expect(early.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
    expect((await pinned(ZIP)).headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");

    await f.storage.put(`assets/${ASSET_ID}/v/${VERSION_ID}/files/clip.mov`, new Blob([STORED]).stream(), "video/quicktime", STORED.byteLength);
    const version = f.versions.versions.get(VERSION_ID)!;
    f.versions.versions.set(VERSION_ID, { ...version, status: "ready", fileCount: 1 });
    const extracted = await pinned();
    expect(extracted.headers.get("Content-Type")).toBe("video/quicktime");
    expect(extracted.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
  });

  test("an encrypted entry and an unsupported method answer 501", async () => {
    const f = await arrived();
    expect((await f.get("secret.txt")).status).toBe(501);
    expect((await f.get("b.bz2")).status).toBe(501);
  });

  test("a local header that contradicts the central directory answers 502", async () => {
    const entries = [{ name: "a.txt", data: text("x") }];
    const f = await arrived(entries);
    const broken = f.bytes.slice();
    broken[30] = "b".charCodeAt(0);
    await f.replace(broken);
    expect((await f.get("a.txt")).status).toBe(502);
  });

  test("an original replaced after its directory was cached is re-read and served", async () => {
    const f = await arrived([{ name: "a.txt", data: text("aaaa") }, { name: "b.txt", data: text("bb") }]);
    expect(await (await f.get("b.txt")).text()).toBe("bb");
    await f.replace(writeZip([{ name: "b.txt", data: text("BB") }, { name: "a.txt", data: text("AAAA") }]));
    const res = await f.get("b.txt");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("BB");
  });

  test("the directory index, the redirect probe and 404.html come from the central directory", async () => {
    const f = await arrived();
    expect(await (await f.app.request(`/files/${ASSET_ID}/`)).text()).toBe("<!doctype html><title>in place</title>");
    expect(await (await f.get("docs/")).text()).toBe("<!doctype html><title>docs</title>");
    const redirect = await f.app.request(`http://localhost/files/${ASSET_ID}/docs`);
    expect(redirect.status).toBe(301);
    expect(redirect.headers.get("Location")).toBe(`/files/${ASSET_ID}/docs/`);
    const missing = await f.get("nope.js");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("<!doctype html><title>gone</title>");
  });

  test("the SPA fallback serves the in-place index.html", async () => {
    const f = await arrived();
    f.metadata.assets.set(ASSET_ID, { ...f.metadata.assets.get(ASSET_ID)!, spa: true });
    const res = await f.get("map/harbor");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<!doctype html><title>in place</title>");
  });

  test("_headers and _redirects apply from the original and are never served", async () => {
    const f = await arrived([
      ...SITE,
      { name: "_headers", data: text("/index.html\n  X-Frame-Options: DENY\n") },
      { name: "_redirects", data: text("/old /index.html 301\n") },
    ]);
    expect((await f.get("index.html")).headers.get("X-Frame-Options")).toBe("DENY");
    expect((await f.get("old")).status).toBe(301);
    expect((await f.get("_headers")).status).toBe(404);
  });

  test("_headers still apply on the first request after the original is rewritten", async () => {
    const headers = { name: "_headers", data: text("/index.html\n  X-Frame-Options: DENY\n") };
    const f = await arrived([{ name: "index.html", data: text("one") }, headers]);
    expect((await f.get("index.html")).headers.get("X-Frame-Options")).toBe("DENY");
    await f.replace(writeZip([{ name: "index.html", data: text("two") }, headers]));
    const res = await f.get("index.html");
    expect(await res.text()).toBe("two");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });

  test("a protected asset is challenged before the original is read", async () => {
    const f = await arrived();
    await protect(f.metadata, ASSET_ID, "hunter2");
    const get = vi.spyOn(f.storage, "get");
    expect((await f.get("index.html")).status).toBe(401);
    expect(get).not.toHaveBeenCalled();
    const ok = await f.get("index.html", { Authorization: `Basic ${btoa("x:hunter2")}` });
    expect(ok.status).toBe(200);
  });
});

describe("a zip uploaded over an earlier upload", () => {
  const FIRST = `assets/${ASSET_ID}`;
  const redirects = (rules: string) => ({ headers: [], redirects: parseRedirects(rules).rules, warnings: [] });

  test.each(["pending", "failed", undefined] as const)("answers 404 for a path it lacks, not the first upload's file, when its status is %s", async (status) => {
    const f = await arrived(SITE.filter((e) => e.name !== "404.html"), status);
    f.metadata.assets.set(ASSET_ID, { ...f.metadata.assets.get(ASSET_ID)!, type: undefined, filename: "first.txt", contentType: "text/plain" });
    await f.storage.put(`${FIRST}/first.txt`, new Blob([text("first") as BlobPart]).stream(), "text/plain", 5);
    expect(await (await f.get("index.html")).text()).toContain("in place");
    expect(await (await f.get("index.html?thumb=md")).text()).toContain("in place");
    for (const path of ["missing.txt", "first.txt", "missing/"]) expect((await f.get(path)).status, path).toBe(404);
  });

  test("does not take the first upload's rules", async () => {
    const f = await arrived([...SITE, { name: "_redirects", data: text("/new /index.html 302\n") }]);
    f.metadata.assets.set(ASSET_ID, { ...f.metadata.assets.get(ASSET_ID)!, hosting: redirects("/old /index.html 301") });
    expect((await f.get("old")).status).toBe(404);
    expect((await f.get("new")).status).toBe(302);
  });
});

describe("a zip uploaded with extraction skipped", () => {
  test("is read in place, rules included, without probing an extracted tree first", async () => {
    const f = await arrived([...SITE, { name: "_headers", data: text("/index.html\n  X-Frame-Options: DENY\n") }], undefined);
    await f.get("index.html");
    const get = vi.spyOn(f.storage, "get");
    const res = await f.get("index.html");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(get.mock.calls.map(([key]) => key)).toEqual([ORIGINAL]);
  });
});

describe("an archive that finished extraction", () => {
  test("serves the extracted object, not the in-place entry", async () => {
    const f = await arrived([{ name: "index.html", data: text("from the original") }], "extracted");
    const res = await f.get("index.html");
    expect(await res.text()).not.toBe("from the original");
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{32}"$/);
  });

  test("answers 404 for an entry the extractor did not write, without reading the original", async () => {
    const f = await arrived(SITE, "extracted");
    const get = vi.spyOn(f.storage, "get");
    for (const path of ["secret.txt", "b.bz2", "tile.bin", "nope.js"]) {
      expect((await f.get(path)).status, path).toBe(404);
    }
    expect(get.mock.calls.filter(([key]) => key === ORIGINAL)).toEqual([]);
  });
});

describe("a failed extraction", () => {
  test("still serves entries in place", async () => {
    const f = await arrived(SITE, "failed");
    expect(await (await f.get("index.html")).text()).toBe("<!doctype html><title>in place</title>");
  });

  test("of a zip left ready by its failure class still serves entries in place", async () => {
    const f = await arrived(SITE, "ready");
    expect(await (await f.get("index.html")).text()).toBe("<!doctype html><title>in place</title>");
    expect(await (await f.get("tile.bin")).arrayBuffer()).toEqual(STORED.buffer);
  });
});

describe("an entry whose central directory claims do not fit the original", () => {
  const CD_SIGNATURE = 0x02014b50;
  const PLAIN = text("hello, hostile zip!");

  function patchCompressedSize(bytes: Uint8Array, compressedSize: number): Uint8Array {
    const out = bytes.slice();
    const view = new DataView(out.buffer);
    for (let i = 0; i + 4 <= out.byteLength; i++) {
      if (view.getUint32(i, true) === CD_SIGNATURE) {
        view.setUint32(i + 20, compressedSize, true);
        return out;
      }
    }
    throw new Error("no central directory record");
  }

  test.each([
    ["a stored entry claiming 20 bytes more than it has", [{ name: "a.txt", data: PLAIN }], PLAIN.byteLength + 20],
    ["a stored entry claiming 5 bytes fewer than it has", [{ name: "a.txt", data: PLAIN }], PLAIN.byteLength - 5],
    ["a deflate entry claiming data past the end of the file", [deflated("a.txt", "abc ".repeat(40))], 0x10000],
  ])("%s answers 502 before any body", async (_, entries, compressedSize) => {
    const f = await arrivedBytes(patchCompressedSize(writeZip(entries), compressedSize));
    const res = await f.get("a.txt", { "Accept-Encoding": "gzip" });
    expect(res.status).toBe(502);
    expect(res.headers.get("Content-Type")).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ error: expect.any(String) });
  });
});

test("a deflate entry that decodes past its recorded size fails instead of sending more than its Content-Length", async () => {
  const get = async (decoded: string) => {
    const f = await arrivedBytes(writeZip([{ ...deflated("a.txt", decoded), data: text("abc a") }]));
    return f.get("a.txt");
  };
  expect((await get("abc ".repeat(40))).status).toBe(502);
  const long = await get("abc ".repeat(40_000));
  expect(long.headers.get("Content-Length")).toBe("5");
  await expect(long.text()).rejects.toThrow();
});

describe("a Range an in-place entry cannot satisfy", () => {
  const BIG = new Uint8Array(3 << 20).map((_, i) => (i * 13) & 0xff);

  test.each([
    ["starts at the end", `bytes=${BIG.byteLength}-`],
    ["starts past the end", `bytes=${BIG.byteLength + 10}-${BIG.byteLength + 20}`],
    ["is an empty suffix", "bytes=-0"],
  ])("%s answers 416 with the entry size, never reading the entry or rebuilding the directory", async (_, range) => {
    const f = await arrived([{ name: "big.bin", data: BIG }]);
    await (await f.get("big.bin", { Range: "bytes=0-9" })).arrayBuffer();
    const get = vi.spyOn(f.storage, "get");
    for (let i = 0; i < 3; i++) {
      const res = await f.get("big.bin", { Range: range });
      expect(res.status).toBe(416);
      expect(res.headers.get("Content-Range")).toBe(`bytes */${BIG.byteLength}`);
      expect(await res.text()).toBe("");
    }
    expect(get).not.toHaveBeenCalled();
    const ok = await f.get("big.bin", { Range: "bytes=0-9" });
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(BIG.subarray(0, 10));
    expect(get.mock.calls).toHaveLength(1);
  });

  test("an inverted range is ignored, as it is on an extracted file", async () => {
    const f = await arrived([{ name: "big.bin", data: BIG }]);
    const res = await f.get("big.bin", { Range: "bytes=2000000-100" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe(String(BIG.byteLength));
  });

  test.each(["big.bin", "dir/a.geojson"])("on %s, If-None-Match is answered first, and the 416 carries the entry's headers", async (path) => {
    const f = await arrived([{ name: "big.bin", data: BIG }, deflated("dir/a.geojson", DEFLATED)]);
    const past = `bytes=${BIG.byteLength + 10}-`;
    const refused = await f.get(path, { Range: past });
    expect(refused.status).toBe(416);
    expect(refused.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
    expect(refused.headers.get("Content-Disposition")).toContain("filename=");
    const etag = refused.headers.get("ETag")!;
    expect(etag).toBeTruthy();
    for (const tag of [etag, "*"]) {
      expect((await f.get(path, { Range: past, "If-None-Match": tag })).status).toBe(304);
    }
  });

  test("on a stored entry, If-Range gets the range with the current ETag only", async () => {
    const f = await arrived([...SITE, { name: "empty.bin", data: new Uint8Array() }, { ...deflated("empty.json", ""), data: new Uint8Array() }]);
    const etag = (await f.get("tile.bin")).headers.get("ETag")!;
    const part = await f.get("tile.bin", { Range: "bytes=1000-1999", "If-Range": etag });
    expect([part.status, part.headers.get("Content-Range")]).toEqual([206, "bytes 1000-1999/4000"]);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(STORED.subarray(1000, 2000));
    expect((await f.get("tile.bin", { Range: "bytes=4000-", "If-Range": etag })).status).toBe(416);
    for (const ifRange of ['"0000"', `W/${etag}`, new Date().toUTCString()]) {
      for (const range of ["bytes=1000-1999", "bytes=4000-"]) {
        const whole = await f.get("tile.bin", { Range: range, "If-Range": ifRange });
        expect([whole.status, whole.headers.get("Content-Range"), whole.headers.get("Content-Length")]).toEqual([200, null, "4000"]);
        expect(new Uint8Array(await whole.arrayBuffer())).toEqual(STORED);
      }
    }
    for (const path of ["empty.bin", "empty.json"]) {
      const empty = (await f.get(path)).headers.get("ETag")!;
      expect((await f.get(path, { Range: "bytes=0-", "If-Range": empty })).status).toBe(416);
      expect((await f.get(path, { Range: "bytes=0-", "If-Range": '"0000"' })).status).toBe(200);
    }
  });

  // Decoded bytes have only a weak ETag, which `If-Range` cannot use (RFC 9110 §13.1.5).
  test.each(["bytes=0-9", "bytes=999999-"])("on a deflate entry, %s with If-Range is answered whole", async (range) => {
    const f = await arrived();
    const headers = { Range: range, "If-Range": '"any"' };
    const decoded = await f.get("dir/a.geojson", headers);
    expect([decoded.status, await decoded.text()]).toEqual([200, DEFLATED]);
    const stored = await f.get("dir/a.geojson", { ...headers, "Accept-Encoding": "gzip" });
    expect([stored.status, await gunzip(stored)]).toEqual([200, DEFLATED]);
  });

  test("a Range on a path the SPA fallback answers is 206 of the index, as it is once extracted", async () => {
    const f = await arrived();
    const asset = f.metadata.assets.get(ASSET_ID)!;
    f.metadata.assets.set(ASSET_ID, { ...asset, spa: true });
    const res = await f.get("about", { Range: "bytes=0-8" });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe("<!doctype");
  });

  test("a deflate entry answers 416 past its decoded size", async () => {
    const f = await arrived();
    const res = await f.get("dir/a.geojson", { Range: `bytes=${DEFLATED.length}-` });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe(`bytes */${DEFLATED.length}`);
  });
});
